import type { GatekeeperConfig } from '../config';
import { openRunStore, PipelineStoreError } from '../pipeline/runStore';
import { FetchData, PlanData, TestGenerationData } from '../pipeline/stageData';
import { StaleRevisionError, StoreError, appendAudit, assertRunId, assertStoryId, readAudit, readJsonIfExists, withLock, within, writeJsonAtomic } from '../publish/store';
import { decisionOf, isPublicationOnlyFinding, type DecisionStatus, type Workspace } from '../publish/workspace';
import { textProblems } from '../resources/checks';
import { CLASSIFIER_VERSION, caseIndicators, classifyGaps, contextIdLabels, deriveCoverage, deriveGaps, deriveTestData, gapsFromSnapshot, legacyDataNames, mergeAnalysis, mergeGaps, sameAssumption, type AssumptionGapRef, type AssumptionLinkRef, type CaseIndicator, type CoverageView, type DataView, type DerivedData, type DerivedGap, type GapView } from './derive';
import { Actor, DataFile, DATA_ID, GAP_ID, GAPS_SCHEMA_VERSION_WITH_ANALYSIS, GAPS_SCHEMA_VERSION_WITH_DATA, GAPS_SCHEMA_VERSION_WITH_LINKS, GapsFile, REVIEW_SCHEMA_VERSION, type GapRecord, type TestDataRecord } from './schema';
import { SecretBox, SecretError } from './secrets';

/**
 * ReviewService: the human side of reviewing one completed generation run (GateKeeper V2 Review redesign, Stage R1).
 *
 * It derives the gaps and the required test data from the run's verified stage outputs (read-only) and stores only a person's
 * answers, gap statuses and data readiness under `<run>/review/`. It never writes to a Generate artifact, never calls Claude or
 * Azure DevOps, and never approves, rejects or edits a test case: approvals stay in the review workspace.
 *
 * Every change needs the expected file revision, runs under the run's review lock, writes atomically and appends to a hash-chained
 * audit log. A damaged record is refused, never repaired.
 */

export type ReviewErrorCode = 'not-found' | 'invalid-input' | 'invalid-state';
export class ReviewError extends Error {
  constructor(readonly code: ReviewErrorCode, message: string) { super(message); }
}

export interface ReviewDeps {
  now?: () => Date;
  /** Verifies that the run is complete and usable by this Workspace's project (WorkspaceService.loadRun). Throws when it is not. */
  assertRunUsable: (storyId: number, runId: string) => void;
  /** The review workspace of the run, if one was started (read only). */
  readWorkspace: (storyId: number, runId: string) => Workspace | null;
  /** Encryption of supplied values. Defaults to the per-user key file (see secrets.ts); tests inject their own. */
  secrets?: SecretBox;
  /** Creates or repairs review/approved.json (the latest decision of every case) from the existing approval records. Optional; absent where no workspace exists. */
  syncDecisions?: (storyId: number, runId: string, caseIds: string[]) => Promise<void>;
}

export interface ReviewView {
  storyId: number;
  runId: string;
  /** Revision of gaps.json (gaps and required test data share it); 0 when the file does not exist yet. */
  gapsRevision: number;
  gaps: GapView[];
  cases: CaseIndicator[];
  testData: DataView[];
  /** Findings that concern publication (duplicate comparison with existing cases). They are not part of Review and do not block approval; Publish still enforces them. */
  publicationOnlyFindingIds: string[];
  /** Identifier labels the ticket text mentions (for example "Visit ID"): contextual guidance from the ticket, not a requirement stated by a test case. */
  contextIdLabels: Array<{ label: string; workItemIds: number[] }>;
  /** Notes recorded before Stage R7 in required-test-data.json (status, where to obtain the data, a note). Read only history: never used for readiness and never rewritten. */
  earlierNotes: EarlierNote[];
  /** The five-column requirement coverage, from the stored requirement-to-case map (nothing is recalculated). */
  coverage: CoverageView;
  /** `unresolved` is the number of required test data items still without a value (the story list reads it). */
  counts: { requiredData: number; suppliedData: number; unresolved: number; cases: number };
  /** Records that no longer match the run, or other things the person should know. Never silently dropped. */
  problems: string[];
}

/** Cases and test data as the Execute workflow sees them. No test data value is part of it. */
export interface ExecuteInputs {
  storyId: number;
  runId: string;
  cases: Array<{ localCaseId: string; title: string; decision: DecisionStatus; dataReadiness: CaseIndicator['dataReadiness'] }>;
  testData: Array<{ dataId: string; name: string; descriptions: string[]; kind: DataView['kind']; status: DataView['valueState']; caseIds: string[] }>;
}

export interface EarlierNote { dataId: string; name: string | null; status: string; actualSource: string | null; note: string | null; updatedBy: string; updatedAt: string }

interface RunData { contextLabels: Array<{ label: string; workItemIds: number[] }>; gaps: DerivedGap[]; data: DerivedData[]; design: import('../schemas/testDesign').TestDesign; analysis: import('../schemas/analysis').Analysis; requirementMap: unknown }

const MAX_ANSWER = 1000;
const SYSTEM_ACTOR = 'gatekeeper';
const clean = (s: string): string => s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ').trim();

export class ReviewService {
  private readonly now: () => Date;
  private readonly secrets: SecretBox;
  constructor(private readonly config: GatekeeperConfig, private readonly deps: ReviewDeps) { this.now = deps.now ?? (() => new Date()); this.secrets = deps.secrets ?? new SecretBox(); }

  dir(storyId: number, runId: string): string {
    assertStoryId(storyId);
    assertRunId(runId);
    return within(this.config.artifactRoot, String(storyId), runId, 'review');
  }
  private gapsPath(storyId: number, runId: string): string { return within(this.dir(storyId, runId), 'gaps.json'); }
  private auditPath(storyId: number, runId: string): string { return within(this.dir(storyId, runId), 'audit.jsonl'); }

  /** What the run itself says, verified through the run store. Reads only. */
  private runData(storyId: number, runId: string): RunData {
    try { this.deps.assertRunUsable(storyId, runId); } catch (error) {
      if (error instanceof StoreError || (error instanceof Error && 'code' in error)) throw error;
      throw new ReviewError('invalid-state', (error as Error).message);
    }
    try {
      const { store } = openRunStore(this.config.artifactRoot, storyId, runId);
      const generated = TestGenerationData.parse(store.readStageOutput(storyId, runId, 'test_generation').data);
      const plan = PlanData.parse(store.readStageOutput(storyId, runId, 'plan').data);
      const gaps = deriveGaps({ analysis: plan.analysis, design: generated.design, review: generated.review, designWarnings: generated.designWarnings, planAnswers: plan.answers });
      let contextLabels: RunData['contextLabels'] = [];
      try { contextLabels = contextIdLabels(FetchData.parse(store.readStageOutput(storyId, runId, 'fetch').data).dossier); } catch { /* the hint is optional */ }
      return { contextLabels, gaps, data: deriveTestData(generated.design), design: generated.design, analysis: plan.analysis, requirementMap: generated.requirementMap };
    } catch (error) {
      if (error instanceof PipelineStoreError) throw new ReviewError(error.code === 'not-found' ? 'not-found' : 'invalid-state', error.message);
      throw new ReviewError('invalid-state', `The run's stage outputs cannot be read: ${(error as Error).message}`);
    }
  }

  /**
   * Once a run has been classified, its gaps and data requirements are read from gaps.json (the original wording and the fixed data IDs);
   * before that, they are derived from the stage outputs, which never changes anything on disk.
   */
  private withSnapshot(run: RunData, file: GapsFile | null): RunData {
    if (!file?.derivedGaps || !file.dataRequirements) return run;
    return { ...run, gaps: gapsFromSnapshot(file.derivedGaps), data: file.dataRequirements.map((r) => ({ ...r })) };
  }

  /** The requirement(s) each gap is resolved by: the stored classification, or a fresh one when the run has not been classified yet. */
  private links(run: RunData, file: GapsFile | null): Map<string, string[]> {
    if (file?.derivedGaps) return new Map(file.derivedGaps.map((g) => [g.gapId, g.testDataIds]));
    return classifyGaps(run.gaps, run.data);
  }

  /**
   * Opens a run's Review: classifies every gap once and stores the result in gaps.json (schema 1.2), then returns the view. A run that is
   * already classified under the current rules is not analysed again. A new rule version only adds: it never removes a gap or a link,
   * never changes an original text, an answer or a supplied value, and never reuses or renumbers a data ID. Nothing is sent to an AI.
   */
  async open(storyId: number, runId: string): Promise<ReviewView> {
    const caseIds = this.runData(storyId, runId).design.testCases.map((c) => c.localCaseId);
    await this.deps.syncDecisions?.(storyId, runId, caseIds);
    const before = this.readGaps(storyId, runId);
    if (before?.classification?.version === CLASSIFIER_VERSION && before.derivedGaps && before.dataRequirements) return this.view(storyId, runId);
    const run = this.runData(storyId, runId);
    await withLock(this.dir(storyId, runId), () => {
      const existing = this.readGaps(storyId, runId);
      if (existing?.classification?.version === CLASSIFIER_VERSION && existing.derivedGaps && existing.dataRequirements) return;
      const at = this.now().toISOString();
      const file: GapsFile = existing ?? { schemaVersion: REVIEW_SCHEMA_VERSION, ...(this.config.project.id ? { project: this.config.project.id } : {}), storyId, runId, revision: 0, createdAt: at, updatedAt: at, gaps: [] };
      const merged = mergeAnalysis(file, run.gaps, run.data);
      const first = !file.classification;
      file.derivedGaps = merged.derivedGaps;
      file.dataRequirements = merged.dataRequirements;
      file.classification = { version: CLASSIFIER_VERSION, derivedAt: at };
      file.schemaVersion = file.assumptionLinks?.length ? GAPS_SCHEMA_VERSION_WITH_LINKS : GAPS_SCHEMA_VERSION_WITH_ANALYSIS;
      file.revision = (existing?.revision ?? 0) + 1;
      file.updatedAt = at;
      GapsFile.parse(file);
      writeJsonAtomic(this.gapsPath(storyId, runId), file);
      appendAudit(this.auditPath(storyId, runId), { at, actor: SYSTEM_ACTOR, action: 'gaps-classified', workspaceRevision: file.revision, details: { classifierVersion: CLASSIFIER_VERSION, first, gaps: merged.derivedGaps.length, testDataGaps: merged.derivedGaps.filter((g) => g['test-data'] === 1).length, requirements: merged.dataRequirements.length } });
    });
    return this.view(storyId, runId);
  }

  /**
   * The answered agent-context items (gaps that test data cannot resolve) as additional context for an agent. Read only and not called by any
   * workflow yet: an agent receives it only when a later, separately approved stage passes it into a prompt. The original wording and the
   * person's answer stay separate; nobody's name is included; the answers are untrusted data and carry no authority.
   */
  agentContext(storyId: number, runId: string): { storyId: number; runId: string; items: Array<{ gapId: string; kind: string; source: string; original: string; answer: string; answeredAt: string }>; untrusted: true } {
    const view = this.view(storyId, runId);
    const items = view.gaps.filter((g) => g.testData === 0 && g.answer !== null).map((g) => ({ gapId: g.gapId, kind: g.kind, source: g.origin.reference, original: g.text, answer: g.answer!.text, answeredAt: g.answer!.at }));
    return { storyId, runId, items, untrusted: true };
  }

  /**
   * What the Playwright Tests workflow (Execute) may show and later give a planner: every case with its decision, and the required test data
   * as names, descriptions and supplied status only. A value never leaves this method (not an identifier, not a secret, not its length).
   * Read only. The decision comes from the review workspace, which is the approval authority; with no workspace every case is pending.
   */
  executeInputs(storyId: number, runId: string): ExecuteInputs {
    const view = this.view(storyId, runId);
    const readiness = new Map(view.cases.map((c) => [c.localCaseId, c.dataReadiness]));
    const workspace = this.deps.readWorkspace(storyId, runId);
    const cases = workspace
      ? workspace.cases.map((c) => ({ localCaseId: c.localCaseId, title: c.case.title, decision: decisionOf(c), dataReadiness: readiness.get(c.localCaseId) ?? 'none' as const }))
      : this.runData(storyId, runId).design.testCases.map((c) => ({ localCaseId: c.localCaseId, title: c.title, decision: 'pending' as const, dataReadiness: readiness.get(c.localCaseId) ?? 'none' as const }));
    const testData = view.testData.map((d) => ({ dataId: d.dataId, name: d.name, descriptions: [...d.requiredCharacteristics], kind: d.kind, status: d.valueState, caseIds: [...d.relatedCaseIds] }));
    return { storyId, runId, cases, testData };
  }

  /**
   * Stage E5 (Playwright execution): the supplied values of the named data items, decrypted in memory for one backend consumer, the Playwright
   * run service. The result is never returned by an API, written to a file, put in a prompt or logged. Read only. An item that is not supplied is
   * listed as missing, one that cannot be decrypted on this machine as unreadable (by ID only, never a value). `appliesTo` lists the cases the
   * value was saved for.
   */
  executionValues(storyId: number, runId: string, dataIds: readonly string[]): { items: Array<{ dataId: string; name: string; kind: 'identifier' | 'secret'; value: string; appliesTo: string[] }>; missing: string[]; unreadable: string[] } {
    const gapsFile = this.readGaps(storyId, runId);
    const run = this.withSnapshot(this.runData(storyId, runId), gapsFile);
    const records = new Map((gapsFile?.testData ?? []).map((r) => [r.dataId, r]));
    const wanted = new Set(dataIds);
    const out: { items: Array<{ dataId: string; name: string; kind: 'identifier' | 'secret'; value: string; appliesTo: string[] }>; missing: string[]; unreadable: string[] } = { items: [], missing: [], unreadable: [] };
    for (const d of run.data) {
      if (!wanted.has(d.dataId)) continue;
      const r = records.get(d.dataId);
      if (!r?.value) { out.missing.push(d.dataId); continue; }
      try {
        out.items.push({ dataId: d.dataId, name: d.name, kind: d.kind, value: this.secrets.decrypt(r.value, this.aad(storyId, runId, d.dataId)), appliesTo: r.applyToAll ? run.design.testCases.map((c) => c.localCaseId) : [...r.caseIds] });
      } catch (error) {
        if (!(error instanceof SecretError)) throw error;
        out.unreadable.push(d.dataId);
      }
    }
    for (const id of wanted) if (!run.data.some((d) => d.dataId === id)) out.missing.push(id);
    return out;
  }

  private readGaps(storyId: number, runId: string): GapsFile | null { return this.readRecord(this.gapsPath(storyId, runId), GapsFile, storyId, runId, 'gaps.json'); }

  /**
   * The run's assumption gaps (analysis and case assumptions) with their current answers, and the links people made, for publication,
   * export and the QA report. Read only: it writes nothing and decrypts no test data value. Throws ReviewError when the run or its review
   * record cannot be read.
   */
  assumptionContext(storyId: number, runId: string): { gaps: AssumptionGapRef[]; links: AssumptionLinkRef[] } {
    const gapsFile = this.readGaps(storyId, runId);
    const run = this.withSnapshot(this.runData(storyId, runId), gapsFile);
    const gaps = mergeGaps(run.gaps, gapsFile, null).gaps.filter((g) => g.kind === 'assumption').map((g) => ({ gapId: g.gapId, kind: g.kind, text: g.text, answer: g.answer }));
    return { gaps, links: (gapsFile?.assumptionLinks ?? []).map((l) => ({ ...l })) };
  }

  private readRecord<T extends { storyId: number; runId: string; project?: string | undefined }>(file: string, schema: { safeParse: (v: unknown) => { success: true; data: T } | { success: false } }, storyId: number, runId: string, label: string): T | null {
    let raw: unknown;
    try { raw = readJsonIfExists(file); } catch { throw new ReviewError('invalid-state', `The review record ${label} cannot be read; it is not changed or repaired.`); }
    if (raw === null) return null;
    const parsed = schema.safeParse(raw);
    if (!parsed.success) throw new ReviewError('invalid-state', `The review record ${label} does not match its schema; it is not changed or repaired.`);
    const r = parsed.data;
    if (r.storyId !== storyId || r.runId !== runId || (r.project !== undefined && r.project !== this.config.project.id)) {
      throw new ReviewError('invalid-state', `The review record ${label} belongs to another story, run or project and is refused.`);
    }
    return r;
  }

  /** The earlier Review's records of this run, read only. A file that cannot be read is reported and left exactly as it is. */
  private earlier(storyId: number, runId: string, design: RunData['design'], problems: string[]): EarlierNote[] {
    let file: DataFile | null = null;
    try { file = this.readRecord(within(this.dir(storyId, runId), 'required-test-data.json'), DataFile, storyId, runId, 'required-test-data.json'); } catch (error) {
      if (!(error instanceof ReviewError)) throw error;
      problems.push(`${error.message} Its earlier test data notes are not shown.`);
    }
    const names = legacyDataNames(design);
    return (file?.items ?? []).map((i) => ({ dataId: i.dataId, name: names.get(i.dataId) ?? null, status: i.status, actualSource: i.actualSource, note: i.note, updatedBy: i.updatedBy, updatedAt: i.updatedAt }));
  }

  private aad(storyId: number, runId: string, dataId: string): string { return `${this.config.project.id}|${storyId}|${runId}|${dataId}`; }

  /** The review of one run: required test data, per-case readiness, coverage (and the stored gaps). Writes nothing and never returns a secret. */
  view(storyId: number, runId: string): ReviewView {
    const gapsFile = this.readGaps(storyId, runId);
    const run = this.withSnapshot(this.runData(storyId, runId), gapsFile);
    const workspace = this.deps.readWorkspace(storyId, runId);
    const merged = mergeGaps(run.gaps, gapsFile, workspace, this.links(run, gapsFile));
    const records = new Map((gapsFile?.testData ?? []).map((r) => [r.dataId, r]));
    const data = run.data.map((d): DataView => {
      const r = records.get(d.dataId) ?? null;
      let valueState: DataView['valueState'] = 'missing';
      let value: string | null = null;
      if (r?.value) {
        try {
          const plain = this.secrets.decrypt(r.value, this.aad(storyId, runId, d.dataId));
          valueState = 'supplied';
          value = d.kind === 'identifier' ? plain : null;
        } catch (error) {
          if (!(error instanceof SecretError)) throw error;
          valueState = 'unreadable';
        }
      }
      return { ...d, valueState, value, applyToAll: r?.applyToAll ?? false, appliesTo: valueState === 'supplied' ? r?.caseIds ?? [] : [], updatedBy: r?.updatedBy ?? null, updatedAt: r?.updatedAt ?? null };
    });
    const problems: string[] = [];
    if (merged.orphaned.length) problems.push(`Review records exist for gaps that are not in this run: ${merged.orphaned.join(', ')}. They are kept and ignored.`);
    const known = new Set(run.data.map((d) => d.dataId));
    const stale = [...records.keys()].filter((id) => !known.has(id));
    if (stale.length) problems.push(`Saved test data exists for items that are not required by this run: ${stale.join(', ')}. It is kept and ignored.`);
    if (data.some((d) => d.valueState === 'unreadable')) problems.push('A saved test data value cannot be read on this machine (the encryption key is not the one that saved it). Enter it again.');
    const earlierNotes = this.earlier(storyId, runId, run.design, problems);
    if (earlierNotes.length) problems.push(`This run has ${earlierNotes.length} earlier test data note${earlierNotes.length === 1 ? '' : 's'} (read only, shown under Required Test Data). They are history and do not count as supplied data.`);
    const supplied = data.filter((d) => d.valueState === 'supplied').length;
    return {
      storyId, runId, gapsRevision: gapsFile?.revision ?? 0,
      gaps: merged.gaps, cases: caseIndicators(run.design, data, merged.gaps, (workspace?.cases ?? []).map((c) => ({ localCaseId: c.localCaseId, assumptionDependencies: c.case.assumptionDependencies })), gapsFile?.assumptionLinks ?? []), testData: data, publicationOnlyFindingIds: (workspace?.findings ?? []).filter(isPublicationOnlyFinding).map((f) => f.findingId), contextIdLabels: run.contextLabels, earlierNotes, coverage: deriveCoverage(run.analysis, run.requirementMap, merged.gaps, { cases: run.design.testCases, hiddenFindingIds: (workspace?.findings ?? []).filter(isPublicationOnlyFinding).map((f) => f.findingId) }),
      counts: { requiredData: data.length, suppliedData: supplied, unresolved: data.length - supplied, cases: run.design.testCases.length },
      problems,
    };
  }

  audit(storyId: number, runId: string): { entries: ReturnType<typeof readAudit>['entries']; chainValid: boolean } {
    this.runData(storyId, runId);
    return readAudit(this.auditPath(storyId, runId));
  }

  // ------------------------------------------------------------------------------------------------ gaps

  async answerGap(storyId: number, runId: string, c: { actor: string; expectedRevision: number; gapId: string; answer: string }): Promise<ReviewView> {
    const text = this.checkedText(c.answer, 'An answer', MAX_ANSWER, true);
    return this.changeGaps(storyId, runId, c, 'gap-answered', (file, gap, at) => {
      const record = this.record(file, gap.gapId, at);
      const status: GapRecord['status'] = record.status === 'resolved' ? 'reopened' : 'answered';
      if (record.answer) record.answerHistory.push(record.answer);
      record.answer = { text, by: c.actor, at };
      this.setStatus(record, status, c.actor, at, record.status === 'resolved' ? 'The answer changed after the gap was resolved.' : null);
      return { gapId: gap.gapId, status, answerLength: text.length, replacedAnswer: record.answerHistory.length > 0 };
    });
  }

  /**
   * Removes the current answer of a gap: the answer moves to the answer history, the gap is open (unanswered) again, and the change is
   * recorded in the status history and the audit log. The gap itself, every earlier answer, the test cases, their approvals and the
   * requirement coverage are unchanged. A gap without an answer is refused.
   */
  async clearAnswer(storyId: number, runId: string, c: { actor: string; expectedRevision: number; gapId: string }): Promise<ReviewView> {
    return this.changeGaps(storyId, runId, c, 'gap-answer-cleared', (file, gap, at) => {
      const record = file.gaps.find((g) => g.gapId === gap.gapId);
      if (!record?.answer) throw new ReviewError('invalid-state', `${gap.gapId} has no answer to clear.`);
      const previous = record.status;
      record.answerHistory.push(record.answer);
      record.answer = null;
      this.setStatus(record, 'open', c.actor, at, 'The answer was cleared.');
      return { gapId: gap.gapId, status: 'open', previousStatus: previous, answersInHistory: record.answerHistory.length };
    });
  }

  async resolveGap(storyId: number, runId: string, c: { actor: string; expectedRevision: number; gapId: string; note?: string | null }): Promise<ReviewView> {
    const note = c.note ? this.checkedText(c.note, 'A note', 500, false) : null;
    return this.changeGaps(storyId, runId, c, 'gap-resolved', (file, gap, at) => {
      this.notFindingGap(gap, 'resolve');
      const record = this.record(file, gap.gapId, at);
      if (record.status === 'resolved') throw new ReviewError('invalid-state', `${gap.gapId} is already resolved.`);
      if (!record.answer) throw new ReviewError('invalid-state', `${gap.gapId} has no answer yet. Save an answer first; an answer is what is resolved.`);
      this.setStatus(record, 'resolved', c.actor, at, note);
      return { gapId: gap.gapId, status: 'resolved' };
    });
  }

  async reopenGap(storyId: number, runId: string, c: { actor: string; expectedRevision: number; gapId: string; reason: string }): Promise<ReviewView> {
    const reason = this.checkedText(c.reason, 'A reason', 500, true);
    return this.changeGaps(storyId, runId, c, 'gap-reopened', (file, gap, at) => {
      this.notFindingGap(gap, 'reopen');
      const record = this.record(file, gap.gapId, at);
      if (record.status !== 'resolved') throw new ReviewError('invalid-state', `${gap.gapId} is not resolved, so it cannot be reopened.`);
      this.setStatus(record, 'reopened', c.actor, at, reason);
      return { gapId: gap.gapId, status: 'reopened' };
    });
  }

  /** A finding is resolved in the review workspace (one resolution); here only its answer is recorded. */
  private notFindingGap(gap: DerivedGap, verb: string): void {
    if (gap.findingId !== null) throw new ReviewError('invalid-state', `${gap.gapId} is review finding ${gap.findingId}. Its resolution is recorded with the test cases, not here, so it cannot be ${verb === 'resolve' ? 'resolved' : 'reopened'} from this record.`);
  }

  private record(file: GapsFile, gapId: string, at: string): GapRecord {
    let r = file.gaps.find((g) => g.gapId === gapId);
    if (!r) { r = { gapId, status: 'open', answer: null, answerHistory: [], history: [], createdAt: at, updatedAt: at }; file.gaps.push(r); }
    return r;
  }
  private setStatus(r: GapRecord, status: GapRecord['status'], by: string, at: string, note: string | null): void {
    r.status = status;
    r.updatedAt = at;
    r.history.push({ status, by, at, note });
  }

  private async changeGaps(storyId: number, runId: string, c: { actor: string; expectedRevision: number; gapId: string }, action: string, fn: (file: GapsFile, gap: DerivedGap, at: string) => Record<string, unknown>): Promise<ReviewView> {
    this.checkActor(c.actor);
    if (!GAP_ID.test(c.gapId)) throw new ReviewError('invalid-input', 'Invalid gap ID.');
    const run = this.withSnapshot(this.runData(storyId, runId), this.readGaps(storyId, runId));
    const gap = run.gaps.find((g) => g.gapId === c.gapId);
    if (!gap) throw new ReviewError('not-found', `Gap ${c.gapId} is not in this run.`);
    return this.writeGaps(storyId, runId, c, action, (file, at) => fn(file, gap, at));
  }

  /** One revisioned, locked, atomic and audited change of gaps.json. A thrown error leaves the file as it was. */
  private async writeGaps(storyId: number, runId: string, c: { actor: string; expectedRevision: number }, action: string, fn: (file: GapsFile, at: string) => Record<string, unknown>): Promise<ReviewView> {
    await withLock(this.dir(storyId, runId), () => {
      const existing = this.readGaps(storyId, runId);
      const current = existing?.revision ?? 0;
      if (current !== c.expectedRevision) throw new StaleRevisionError(`The gaps changed since you loaded them (expected revision ${c.expectedRevision}, current ${current}). Reload and apply your change again.`, c.expectedRevision, current);
      const at = this.now().toISOString();
      const file: GapsFile = existing ?? { schemaVersion: REVIEW_SCHEMA_VERSION, ...(this.config.project.id ? { project: this.config.project.id } : {}), storyId, runId, revision: 0, createdAt: at, updatedAt: at, gaps: [] };
      const details = fn(file, at);
      file.revision = current + 1;
      file.updatedAt = at;
      GapsFile.parse(file);
      writeJsonAtomic(this.gapsPath(storyId, runId), file);
      appendAudit(this.auditPath(storyId, runId), { at, actor: c.actor, action, workspaceRevision: file.revision, details });
    });
    return this.view(storyId, runId);
  }

  // ------------------------------------------------------------------------------------------------ assumption links

  /** The case's current assumption dependency with these words (the review workspace's copy when one exists), or a refusal. */
  private dependencyOf(storyId: number, runId: string, run: RunData, localCaseId: string, dependency: string): string {
    if (!/^TC-\d{3}$/.test(localCaseId)) throw new ReviewError('invalid-input', 'Invalid test case ID.');
    const wc = this.deps.readWorkspace(storyId, runId)?.cases.find((c) => c.localCaseId === localCaseId);
    const deps = wc ? wc.case.assumptionDependencies : run.design.testCases.find((c) => c.localCaseId === localCaseId)?.assumptionDependencies;
    if (!deps) throw new ReviewError('not-found', `Test case ${localCaseId} is not in this run.`);
    const text = deps.find((d) => sameAssumption(d, dependency));
    if (text === undefined) throw new ReviewError('not-found', `${localCaseId} has no assumption dependency with these words.`);
    return text;
  }

  /**
   * Links one case's assumption dependency to an assumption gap of the run (an analysis assumption or a case assumption): from then on the
   * dependency is answered, shown and published with that gap. It replaces an earlier link of the same dependency. A person's decision,
   * stored in gaps.json and audited; it never changes the case, its approval or the requirement coverage. Nothing is matched automatically.
   */
  async linkAssumption(storyId: number, runId: string, c: { actor: string; expectedRevision: number; localCaseId: string; dependency: string; gapId: string }): Promise<ReviewView> {
    this.checkActor(c.actor);
    if (!GAP_ID.test(c.gapId)) throw new ReviewError('invalid-input', 'Invalid gap ID.');
    const run = this.withSnapshot(this.runData(storyId, runId), this.readGaps(storyId, runId));
    const gap = run.gaps.find((g) => g.gapId === c.gapId);
    if (!gap) throw new ReviewError('not-found', `Gap ${c.gapId} is not in this run.`);
    if (gap.kind !== 'assumption') throw new ReviewError('invalid-input', `${c.gapId} is not an assumption; a dependency can only be linked to an assumption.`);
    const text = this.dependencyOf(storyId, runId, run, c.localCaseId, c.dependency);
    return this.writeGaps(storyId, runId, c, 'assumption-linked', (file, at) => {
      const links = (file.assumptionLinks ?? []).filter((l) => !(l.localCaseId === c.localCaseId && sameAssumption(l.dependency, text)));
      const previous = (file.assumptionLinks ?? []).find((l) => l.localCaseId === c.localCaseId && sameAssumption(l.dependency, text))?.gapId ?? null;
      if (previous === c.gapId) throw new ReviewError('invalid-state', `This dependency of ${c.localCaseId} is already linked to ${c.gapId}.`);
      links.push({ localCaseId: c.localCaseId, dependency: text, gapId: c.gapId, by: c.actor, at });
      file.assumptionLinks = links;
      file.schemaVersion = GAPS_SCHEMA_VERSION_WITH_LINKS;
      return { localCaseId: c.localCaseId, gapId: c.gapId, previousGapId: previous };
    });
  }

  /** Removes a person's link of one case's assumption dependency; the dependency is matched by its words again. */
  async unlinkAssumption(storyId: number, runId: string, c: { actor: string; expectedRevision: number; localCaseId: string; dependency: string }): Promise<ReviewView> {
    this.checkActor(c.actor);
    if (!/^TC-\d{3}$/.test(c.localCaseId)) throw new ReviewError('invalid-input', 'Invalid test case ID.');
    return this.writeGaps(storyId, runId, c, 'assumption-unlinked', (file) => {
      const link = (file.assumptionLinks ?? []).find((l) => l.localCaseId === c.localCaseId && sameAssumption(l.dependency, c.dependency));
      if (!link) throw new ReviewError('invalid-state', `This dependency of ${c.localCaseId} has no link to remove.`);
      file.assumptionLinks = (file.assumptionLinks ?? []).filter((l) => l !== link);
      return { localCaseId: c.localCaseId, gapId: link.gapId };
    });
  }

  // ------------------------------------------------------------------------------------------------ required test data

  /**
   * Saves the value of one execution-blocking data item and the cases that receive it. The value is accepted as given (credentials
   * included), encrypted before it is written, and never appears in the audit entry, the response or an error. With no value, only the
   * case selection of an already saved value changes. Nothing here approves, rejects or edits a test case.
   */
  async supplyTestData(storyId: number, runId: string, c: { actor: string; expectedRevision: number; dataId: string; value?: string | null; applyToAll: boolean; caseIds?: string[] }): Promise<ReviewView> {
    this.checkActor(c.actor);
    if (!DATA_ID.test(c.dataId)) throw new ReviewError('invalid-input', 'Invalid test data ID.');
    const run = this.withSnapshot(this.runData(storyId, runId), this.readGaps(storyId, runId));
    const item = run.data.find((d) => d.dataId === c.dataId);
    if (!item) throw new ReviewError('not-found', `${c.dataId} is not required test data of this run.`);
    const caseIds = c.applyToAll ? [...item.relatedCaseIds] : [...new Set(c.caseIds ?? [])].sort();
    if (caseIds.length === 0) throw new ReviewError('invalid-input', 'Select at least one test case to receive this data.');
    const outside = caseIds.filter((id) => !item.relatedCaseIds.includes(id));
    if (outside.length) throw new ReviewError('invalid-input', `${outside.join(', ')} does not need ${c.dataId}, so it cannot receive it.`);
    const value = c.value ?? null;
    if (value !== null) {
      if (value.length === 0 || value.trim().length === 0) throw new ReviewError('invalid-input', 'Enter a value.');
      if (value.length > 500) throw new ReviewError('invalid-input', 'A value can have at most 500 characters.');
      if (/[\u0000-\u001f\u007f]/.test(value)) throw new ReviewError('invalid-input', 'A value cannot contain control characters or line breaks.');
      if (/^<[^<>]{1,120}>$/.test(value.trim())) throw new ReviewError('invalid-input', 'Enter the actual value, not a <placeholder>.');
    }
    await withLock(this.dir(storyId, runId), () => {
      const existing = this.readGaps(storyId, runId);
      const current = existing?.revision ?? 0;
      if (current !== c.expectedRevision) throw new StaleRevisionError(`The review changed since you loaded it (expected revision ${c.expectedRevision}, current ${current}). Reload and apply your change again.`, c.expectedRevision, current);
      const at = this.now().toISOString();
      const file: GapsFile = existing ?? { schemaVersion: REVIEW_SCHEMA_VERSION, ...(this.config.project.id ? { project: this.config.project.id } : {}), storyId, runId, revision: 0, createdAt: at, updatedAt: at, gaps: [] };
      const list = file.testData ?? [];
      let r = list.find((x) => x.dataId === c.dataId);
      const hadValue = r?.value != null;
      if (value === null && !hadValue) throw new ReviewError('invalid-input', 'Enter a value for this item.');
      const cipher = value === null ? (r as TestDataRecord).value : this.secrets.encrypt(value, this.aad(storyId, runId, c.dataId));
      if (!r) { r = { dataId: c.dataId, kind: item.kind, applyToAll: c.applyToAll, caseIds, value: cipher, setBy: c.actor, setAt: at, updatedBy: c.actor, updatedAt: at, history: [] }; list.push(r); }
      else Object.assign(r, { kind: item.kind, applyToAll: c.applyToAll, caseIds, value: cipher, updatedBy: c.actor, updatedAt: at, ...(value !== null ? { setBy: c.actor, setAt: at } : {}) });
      const action = value === null ? 'scope-changed' : hadValue ? 'value-replaced' : 'value-set';
      r.history.push({ action, caseIds, by: c.actor, at });
      file.testData = list;
      file.schemaVersion = file.assumptionLinks?.length ? GAPS_SCHEMA_VERSION_WITH_LINKS : file.classification ? GAPS_SCHEMA_VERSION_WITH_ANALYSIS : GAPS_SCHEMA_VERSION_WITH_DATA;
      file.revision = current + 1;
      file.updatedAt = at;
      GapsFile.parse(file);
      writeJsonAtomic(this.gapsPath(storyId, runId), file);
      // The audit records what happened to which item and cases, never the value (nor its length or a hash of it).
      appendAudit(this.auditPath(storyId, runId), { at, actor: c.actor, action: 'test-data-supplied', workspaceRevision: file.revision, details: { dataId: c.dataId, kind: item.kind, change: action, applyToAll: c.applyToAll, caseIds } });
    });
    return this.view(storyId, runId);
  }

  // ------------------------------------------------------------------------------------------------ checks

  private checkActor(actor: string): void {
    if (!Actor.safeParse(actor).success) throw new ReviewError('invalid-input', 'The signed-in user name is not valid for the review record.');
  }

  /** Cleans a person's text and refuses credential-like or personal content (heuristic labels only, never the value). */
  private checkedText(raw: string, what: string, max: number, required: boolean): string {
    const text = clean(raw);
    if (required && text.length === 0) throw new ReviewError('invalid-input', `${what} cannot be empty. If you do not know, say so.`);
    if (text.length > max) throw new ReviewError('invalid-input', `${what} can have at most ${max.toLocaleString('en-US')} characters.`);
    const problems = textProblems(text, 0, false);
    if (problems.length) throw new ReviewError('invalid-input', `${what} appears to contain ${problems.join(', ')}. Describe where to find it instead of writing it here.`);
    return text;
  }

}
