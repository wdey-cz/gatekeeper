import { existsSync, readdirSync } from 'node:fs';
import { z } from 'zod';
import { checkRecordProject, ProjectBindingError } from '../../projects/context';
import { scrubCredentials } from '../browser/gateway';
import type { GatekeeperConfig } from '../config';
import { ExecutionEngine } from '../execution/engine';
import { ResultPublicationService } from '../execution/resultPublication';
import { ATTEMPT_ID, type Attempt, type CaseResult } from '../execution/results';
import { EXECUTION_ID, ExecutionPlan } from '../execution/schema';
import { ExecutionPlanService, type ExecutionKey } from '../execution/service';
import { RegistryStore, type RegistryEntry } from '../publish/registry';
import { assumptionNotesReader, readAssumptionContext } from '../publish/assumptions';
import { assumptionAnswerText, type AssumptionNote } from '../review/derive';
import { listRuns, readRunView, type RunView } from '../publish/runs';
import { assertRunId, assertStoryId, readJsonIfExists, StoreError, within } from '../publish/store';
import { WorkspaceService, type FindingRecord, type Workspace } from '../publish/workspace';
import { readRunSnapshot } from '../resources/snapshot';
import type { SnapshotEntry } from '../resources/schema';
import { listPublications, readPublicationRecord } from '../server/views';
import { coverageRulesOf } from '../validation/testDesign';
import {
  REPORT_MODEL_VERSION, summarize, type AnalysisPart, type CoveragePart, type DesignCasePart, type ExecutedCasePart, type ExecutionPart, type FindingPart,
  type PublicationPart, type ReportModel, type ResourceEntryPart, type ResourcesPart, type ResultPublicationPart, type RuntimeRow, type Section, type StageLine, type StoryPart,
} from './model';

/**
 * Milestone 5: deterministic collection of the report model for one project, story and generation run, and
 * optionally one execution plan and attempt. Only existing validated readers are used (readRunView, the
 * workspace, registry, publication listing, resource snapshot, execution plan, results, evidence index,
 * amendments and result-publication records). Nothing is written, repaired, re-hashed or recomputed, and no
 * Azure DevOps, Claude or browser request is made.
 */

export type ReportErrorCode = 'not-found' | 'invalid-input' | 'invalid-state';
export class ReportError extends StoreError {
  constructor(readonly code: ReportErrorCode, message: string) { super(message); this.name = 'ReportError'; }
}

export interface ReportScope { storyId: number; runId: string; executionId?: string | null; attemptId?: string | null }

export interface CollectInput { config: GatekeeperConfig; scope: ReportScope; reportId: string; generatedAt: string; product: { name: string; description: string; version: string } }

/** coverage.json is written from the CoverageMatrix interface; this checks its shape before use (it is not recomputed). */
const CoverageRecord = z.object({
  schemaVersion: z.string(),
  rootId: z.number().int(),
  targets: z.array(z.object({
    targetId: z.string(), kind: z.string(), text: z.string(), status: z.string().nullable(), reason: z.string().nullable(),
    generatedCaseIds: z.array(z.string()), confirmedCaseIds: z.array(z.string()), assumptionCaseIds: z.array(z.string()), blockedCaseIds: z.array(z.string()),
    existingTestCaseIds: z.array(z.number().int()), reviewStatus: z.string().nullable(), reviewComment: z.string().nullable(),
  }).passthrough()),
  totals: z.record(z.string(), z.number()),
  note: z.string(),
}).passthrough();

/** The planner session record fields the runtime appendix uses (planner/session-NNN.json). */
const PlannerSession = z.object({ runtime: z.object({ model: z.string().nullable().optional(), costUsd: z.number().nullable().optional(), durationMs: z.number().nullable().optional() }).passthrough() }).passthrough();
const Runtime = z.object({ model: z.string().nullable().optional(), durationMs: z.number().nullable().optional(), cliReportedCostUsd: z.number().nullable().optional() }).passthrough();

const unavailable = (state: 'not-performed' | 'not-available' | 'invalid', note: string) => ({ state, note }) as const;
const short = (e: unknown): string => (e instanceof Error ? (e.name === 'ZodError' ? 'does not match its schema' : e.message.split('\n')[0].slice(0, 240)) : 'unreadable');
const isoDate = (s: string | null | undefined) => (s ? s : null);
const durationOf = (start: string | null, end: string | null): number | null => {
  const a = start ? Date.parse(start) : NaN; const b = end ? Date.parse(end) : NaN;
  return Number.isFinite(a) && Number.isFinite(b) && b >= a ? b - a : null;
};

/**
 * Free text from artifacts: credentials, tokens, e-mail addresses and authentication parameters are removed
 * with the existing gateway scrubber, and recorded test data values (planned data and test design data) are
 * replaced by their names, so record-level values are not exported in a portable report.
 */
/**
 * Text cleaner for every free-text field: control characters removed, recorded test data values replaced by
 * their name, credentials, e-mail addresses and local paths scrubbed. Identifiers the report states anyway
 * (the story ID) are kept, so a data item that merely names the story does not blank it out everywhere.
 */
function makeCleaner(dataValues: Array<{ name: string; value: string }>, keep: readonly string[] = []) {
  const values = dataValues.filter((d) => d.value.trim().length >= 3 && !/^<[^<>]+>$/.test(d.value.trim()) && !keep.includes(d.value.trim())).sort((a, b) => b.value.length - a.value.length);
  return (text: string | null | undefined): string => {
    if (!text) return '';
    let s = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
    for (const d of values) s = s.split(d.value).join(`<test data: ${d.name}>`);
    return scrubLocalPaths(scrubCredentials(s));
  };
}

/** Absolute local paths (drive, UNC and user-profile paths) never reach a report; URLs are left intact. */
export function scrubLocalPaths(text: string): string {
  return text
    .replace(/(?<![A-Za-z0-9])[A-Za-z]:[\\/][^\s"'<>|]*/g, '<local path>')
    .replace(/(?<![:\w/])\\\\[A-Za-z0-9._$-]+\\[^\s"'<>|]*/g, '<local path>')
    .replace(/(?<![:\w/.])\/(?:home|Users|root|tmp|var\/folders)\/[^\s"'<>|]*/g, '<local path>');
}

const resourceEntry = (e: SnapshotEntry): ResourceEntryPart => {
  const s = e.source;
  const source = s.kind === 'manual-instruction' ? 'Manual instruction (reviewed)'
    : s.kind === 'project-knowledge' ? `Registered project knowledge reference ${s.path} (sha256 ${s.sha256.slice(0, 12)})`
      : s.kind === 'ado-suite' ? `Azure DevOps test suite ${s.suiteId} of plan ${s.planId}, ${s.cases.length} case(s), retrieved ${s.retrievedAt}`
        : s.kind === 'reference-link' ? 'Reference link (listed only, never fetched)'
          : `External document (${s.format}), read with ${s.reader}`;
  return { resourceId: e.resourceId, type: e.type, title: e.title, revision: e.revision, stages: [...e.stages], source, contentSha256: e.contentSha256 };
};

function publicationLabel(e: RegistryEntry | undefined, ws: Workspace | null, id: string): { label: string; adoTestCaseId: number | null } {
  if (e) {
    const label = e.status === 'published' ? `published (${e.verification})` : e.status === 'failed' ? 'publication failed' : 'publication in progress';
    return { label, adoTestCaseId: e.adoTestCaseId };
  }
  const wc = ws?.cases.find((c) => c.localCaseId === id);
  if (wc?.publication) return { label: `recorded in workspace: ${wc.publication.status}`, adoTestCaseId: wc.publication.adoTestCaseId };
  return { label: 'not published', adoTestCaseId: null };
}

export function collectReport(input: CollectInput): ReportModel {
  const { config, scope } = input;
  const project = config.project;
  const root = config.artifactRoot;
  assertStoryId(scope.storyId);
  if (typeof scope.runId !== 'string') throw new ReportError('invalid-input', 'A generation run must be selected.');
  try { assertRunId(scope.runId); } catch { throw new ReportError('invalid-input', `Invalid run ID ${scope.runId}.`); }
  if (scope.executionId != null && !EXECUTION_ID.test(scope.executionId)) throw new ReportError('invalid-input', `Invalid execution ID ${scope.executionId}.`);
  if (scope.attemptId != null && !ATTEMPT_ID.test(scope.attemptId)) throw new ReportError('invalid-input', `Invalid attempt ID ${scope.attemptId}.`);
  if (scope.attemptId != null && scope.executionId == null) throw new ReportError('invalid-input', 'An attempt can only be selected together with its execution plan.');
  if (!listRuns(root, scope.storyId).some((r) => r.runId === scope.runId)) throw new ReportError('not-found', `Story ${scope.storyId} has no run ${scope.runId}.`);

  const issues: string[] = [];
  let run: RunView;
  try { run = readRunView(root, scope.storyId, scope.runId); } catch (e) { throw new ReportError('invalid-state', `Run ${scope.runId} cannot be read: ${short(e)}`); }
  try { checkRecordProject(project, (run.manifest as Record<string, unknown>).gatekeeperProject, `Run ${scope.runId}`); } catch (e) {
    if (e instanceof ProjectBindingError) throw new ReportError('invalid-state', e.message);
    throw e;
  }
  issues.push(...run.problems);

  const workspaces = new WorkspaceService(config);
  const registry = new RegistryStore(root, undefined, project);
  const plans = new ExecutionPlanService(config, workspaces, registry);
  const engine = new ExecutionEngine(config, plans, workspaces);

  let ws: Workspace | null = null;
  let wsProblem: string | null = null;
  try { ws = workspaces.read(scope.storyId, scope.runId); } catch (e) { wsProblem = `The review workspace cannot be used: ${short(e)}`; issues.push(wsProblem); }
  let regEntries: RegistryEntry[] = [];
  try { regEntries = registry.read(scope.storyId).entries.filter((e) => e.generationRunId === scope.runId); } catch (e) { issues.push(`The publication registry cannot be read: ${short(e)}`); }

  // ---------------------------------------------------------------- execution scope (validated first: a bad selection is an error)
  let planDoc: ExecutionPlan | null = null;
  let attempts: Attempt[] = [];
  let selected: Attempt | null = null;
  const k: ExecutionKey | null = scope.executionId ? { storyId: scope.storyId, runId: scope.runId, executionId: scope.executionId } : null;
  const allPlans = (() => { try { return plans.list(scope.storyId, scope.runId); } catch (e) { issues.push(`The execution plans of this run cannot be listed: ${short(e)}`); return []; } })();
  if (k) {
    if (!allPlans.some((p) => p.executionId === k.executionId)) throw new ReportError('not-found', `Run ${scope.runId} has no execution plan ${k.executionId}.`);
    try { planDoc = plans.read(k).plan; } catch (e) { throw new ReportError('invalid-state', `Execution plan ${k.executionId} cannot be read: ${short(e)}`); }
    if (planDoc.storyId !== scope.storyId || planDoc.generationRunId !== scope.runId) throw new ReportError('invalid-state', `Execution plan ${k.executionId} names a different story or run.`);
    try {
      const res = engine.results(k);
      if (res.executionId !== k.executionId || res.storyId !== scope.storyId || res.generationRunId !== scope.runId) throw new Error('The execution results name a different execution, story or run.');
      attempts = res.attempts;
    } catch (e) { throw new ReportError('invalid-state', `The execution results of ${k.executionId} cannot be used: ${short(e)}`); }
    if (scope.attemptId) {
      selected = attempts.find((a) => a.attemptId === scope.attemptId) ?? null;
      if (!selected) throw new ReportError('not-found', `Execution plan ${k.executionId} has no attempt ${scope.attemptId}.`);
    }
  }

  // Recorded test data values are referenced by name only (see makeCleaner).
  const dataValues: Array<{ name: string; value: string }> = [];
  for (const c of run.design?.testCases ?? []) for (const d of c.testData) if (d.value) dataValues.push({ name: d.name, value: d.value });
  for (const c of ws?.cases ?? []) for (const d of c.case.testData) if (d.value) dataValues.push({ name: d.name, value: d.value });
  for (const e of planDoc?.cases ?? []) for (const d of e.requiredData) if (d.value) dataValues.push({ name: d.name, value: d.value });
  const clean = makeCleaner(dataValues, [String(scope.storyId)]);
  const cleanAll = (xs: readonly string[]) => xs.map(clean).filter(Boolean);

  // ---------------------------------------------------------------- story and analysis
  const rootItem = run.dossier?.items.find((i) => i.id === scope.storyId) ?? null;
  const story: Section<{ value: StoryPart }> = rootItem ? {
    state: 'available',
    value: {
      id: rootItem.id, title: rootItem.title ? clean(rootItem.title) : null, type: rootItem.type, state: rootItem.state, revision: rootItem.rev, product: rootItem.product,
      functionalArea: rootItem.functionalArea, description: rootItem.description ? clean(rootItem.description.text) : null,
      acceptanceCriteria: rootItem.acceptanceCriteria ? clean(rootItem.acceptanceCriteria.text) : null,
      related: (run.dossier?.items ?? []).filter((i) => i.id !== scope.storyId && i.role !== 'root').map((i) => ({ id: i.id, type: i.type, title: i.title ? clean(i.title) : null, relationship: `${i.role}${i.discoveryPath ? ` (${clean(i.discoveryPath)})` : ''}` })),
    },
  } : unavailable(run.tampered.includes('fetch') ? 'invalid' : 'not-available', run.tampered.includes('fetch') ? 'The discovery record does not match its manifest hash and was withheld.' : 'No discovery record is available for this run.');

  const a = run.analysis;
  const analysis: Section<{ value: AnalysisPart }> = a ? {
    state: 'available',
    value: {
      valid: run.analysisValid, summary: clean(a.summary), businessObjective: clean(a.businessObjective.text),
      requirements: a.requirements.map((r) => ({ id: r.localId, text: clean(r.text), classification: r.classification, scope: r.scope, scenarioIds: r.scenarioIds })),
      scenarios: a.scenarios.map((s) => ({ id: s.scenarioId, title: clean(s.title), steps: s.steps.map((x) => `${x.keyword} ${clean(x.text)}`) })),
      assumptions: a.assumptions.map((x) => clean(x.text)), unknowns: a.unknowns.map((x) => clean(x.text)), conflicts: a.conflicts.map((x) => clean(x.description)),
      outOfScope: a.outOfScope.map((x) => clean(x.text)),
      existingCoverage: a.existingCoverage.map((x) => ({ testCaseId: x.testCaseId, title: clean(x.title), relationship: clean(x.relationship), assessment: clean(x.assessment) })),
      retrievalNotes: cleanAll(a.retrievalNotes),
    },
  } : unavailable(run.tampered.includes('plan') ? 'invalid' : 'not-available', run.tampered.includes('plan') ? 'The analysis record does not match its manifest hash and was withheld.' : run.problems.some((p) => p.includes('plan')) ? 'The analysis record does not match its schema.' : 'No requirement analysis is recorded for this run.');

  // ---------------------------------------------------------------- coverage (as recorded; never recomputed)
  const isGenerate = (run.manifest as Record<string, unknown>).stage === 'generate';
  let coverage: Section<{ value: CoveragePart }>;
  if (run.coverage === null || run.coverage === undefined) {
    coverage = run.tampered.includes('test_generation') ? unavailable('invalid', 'The coverage record does not match its manifest hash and was withheld.')
      : unavailable(isGenerate ? 'not-available' : 'not-performed', isGenerate ? 'No coverage record is available for this run.' : 'Not performed: this is an analysis-only run (no test design).');
  } else {
    const c = CoverageRecord.safeParse(run.coverage);
    if (!c.success) { coverage = unavailable('invalid', 'The coverage record does not match its expected structure.'); issues.push('coverage.json does not match its expected structure.'); }
    else coverage = {
      state: 'available',
      value: {
        rulesVersion: coverageRulesOf(run.manifest), totals: c.data.totals, note: clean(c.data.note),
        rows: c.data.targets.map((t) => ({ targetId: t.targetId, kind: t.kind, text: clean(t.text), status: t.status, reason: t.reason ? clean(t.reason) : null, generatedCaseIds: t.generatedCaseIds, confirmedCaseIds: t.confirmedCaseIds, assumptionCaseIds: t.assumptionCaseIds, blockedCaseIds: t.blockedCaseIds, existingTestCaseIds: t.existingTestCaseIds, reviewStatus: t.reviewStatus, reviewComment: t.reviewComment ? clean(t.reviewComment) : null })),
      },
    };
  }

  // ---------------------------------------------------------------- supplementary resources (frozen snapshot, never the current collection)
  const snap = readRunSnapshot(root, scope.storyId, scope.runId);
  if (snap.problem) issues.push(`Resource snapshot: ${snap.problem}`);
  const ctx = planDoc?.resourceContext ?? null;
  const knowledge: ResourcesPart['knowledge'] = [];
  const pack = (run.manifest as Record<string, any>).stages?.generate?.sourcePack;
  if (pack && typeof pack.sha256 === 'string') knowledge.push({ label: 'Generation source pack', reference: `version ${String(pack.schemaVersion ?? '?')}, sha256 ${pack.sha256.slice(0, 12)}` });
  if (planDoc) {
    const execKnowledgeSha = planDoc.planner.inputs.playwrightDocSha256;
    const registered = project.knowledge.execution.find((x) => x.sha256 === execKnowledgeSha);
    if (execKnowledgeSha) knowledge.push({ label: 'Registered execution knowledge (planning input)', reference: `${registered ? registered.path : 'file no longer registered with this content'}, sha256 ${execKnowledgeSha.slice(0, 12)}` });
    if (planDoc.planner.inputs.automationInventorySha256) knowledge.push({ label: 'Automation inventory (planning input)', reference: `sha256 ${planDoc.planner.inputs.automationInventorySha256.slice(0, 12)}` });
  }
  const resources: ResourcesPart = {
    run: snap.snapshot ? { digest: snap.snapshot.digest, entries: snap.snapshot.resources.map(resourceEntry), excluded: snap.snapshot.excluded.map((x) => ({ resourceId: x.resourceId, revision: x.revision, reason: clean(x.reason) })) } : null,
    runNote: snap.snapshot ? 'Frozen when the run started; each session of the run received exactly these revisions. Resource content is not reproduced.' : snap.problem ? 'The resource snapshot could not be used.' : 'The run used no supplementary resources.',
    plan: ctx ? { digest: ctx.digest, inherited: (ctx.inherited?.resources ?? []).map(resourceEntry), additional: (ctx.additional?.resources ?? []).map(resourceEntry) } : null,
    knowledge,
  };

  // ---------------------------------------------------------------- design, workspace and review
  const executedOutcome = new Map((selected?.cases ?? []).map((c) => [c.localCaseId, c.outcome]));
  let design: Section<{ value: { cases: DesignCasePart[]; notes: string[]; workspace: { revision: number; counts: Record<string, number> } | null; workspaceNote: string } }>;
  if (run.design) {
    const generated = run.design.testCases;
    const ids = [...new Set([...generated.map((c) => c.localCaseId), ...(ws?.cases.map((c) => c.localCaseId) ?? [])])].sort();
    // Each assumption with its Review answer (the publication wording). If the Review record cannot be read, the assumptions are listed as written.
    let notesOf: ((localCaseId: string, deps: readonly string[]) => AssumptionNote[]) | null = null;
    if ([...generated, ...(ws?.cases.map((c) => c.case) ?? [])].some((c) => c.assumptionDependencies.length > 0)) {
      try {
        const ctx = readAssumptionContext(config, workspaces, scope.storyId, scope.runId);
        notesOf = assumptionNotesReader(() => ctx);
      } catch (e) { issues.push(`The assumption answers recorded in Review cannot be read, so assumptions are listed without answers: ${short(e)}`); }
    }
    const assumptionLines = (id: string, deps: string[]): string[] => (notesOf ? notesOf(id, deps).map((n) => `${clean(n.text).trim()} (Answer: ${clean(assumptionAnswerText(n)).trim()})`) : cleanAll(deps));
    const cases: DesignCasePart[] = ids.map((id) => {
      const wc = ws?.cases.find((c) => c.localCaseId === id) ?? null;
      const tc = wc?.case ?? generated.find((c) => c.localCaseId === id)!;
      const reg = regEntries.find((e) => e.localCaseId === id);
      const pub = publicationLabel(reg, ws, id);
      const presented = !wc ? 'Generated design (no review workspace)'
        : wc.origin === 'manual' ? `Manual case, review workspace revision ${wc.revision}`
          : wc.contentHash === wc.originalContentHash ? `Review workspace revision ${wc.revision} (content as generated)` : `Review workspace revision ${wc.revision} (edited after generation)`;
      return {
        localCaseId: id, title: clean(tc.title), objective: clean(tc.objective), disposition: tc.disposition, existingTestCaseIds: tc.existingTestCaseIds, requirementIds: tc.requirementIds, scenarioIds: tc.scenarioIds,
        priority: tc.priority, preconditions: cleanAll(tc.preconditions),
        testData: tc.testData.map((d) => ({ name: clean(d.name), description: clean(d.description), source: d.source, value: d.value && /^<[^<>]+>$/.test(d.value.trim()) ? d.value : null })),
        steps: tc.steps.map((s) => ({ action: clean(s.action), expected: clean(s.expectedResult) })), assumptions: assumptionLines(id, tc.assumptionDependencies), blockers: cleanAll(tc.blockers), feasibilityNotes: clean(tc.feasibilityNotes),
        presented, reviewState: wc ? wc.state : 'Not reviewed', approvedRevision: wc?.approval?.caseRevision ?? null, publication: pub.label, adoTestCaseId: pub.adoTestCaseId ?? (tc.existingTestCaseIds[0] ?? null),
        executionOutcome: executedOutcome.get(id) ?? null,
      };
    });
    const counts: Record<string, number> = {};
    for (const c of ws?.cases ?? []) counts[c.state] = (counts[c.state] ?? 0) + 1;
    design = { state: 'available', value: { cases, notes: cleanAll(run.design.notes), workspace: ws ? { revision: ws.revision, counts } : null, workspaceNote: ws ? `Review workspace revision ${ws.revision}, created from the generated design of this run.` : wsProblem ?? 'No review workspace exists for this run: no case has been reviewed or approved.' } };
  } else {
    design = run.tampered.includes('test_generation') ? unavailable('invalid', 'The test design record does not match its manifest hash and was withheld.')
      : run.problems.some((p) => p.includes('test_generation')) ? unavailable('invalid', 'The test design record does not match its schema.')
        : unavailable('not-performed', isGenerate ? 'No test design is recorded for this run.' : 'Not performed: this is an analysis-only run.');
  }

  const decision = (f: FindingRecord | undefined): string => {
    if (!ws) return 'No review workspace (no human decision recorded)';
    if (!f) return 'Not imported into the review workspace';
    if (!f.resolution) return f.resolutionHistory.length ? 'Unresolved (an earlier decision was revoked)' : 'Unresolved';
    return `${f.resolution.kind} on ${f.resolution.at.slice(0, 10)}${f.resolution.rationale ? `: ${clean(f.resolution.rationale)}` : ''}`;
  };
  let review: Section<{ value: { status: string; summary: string; findings: FindingPart[]; residualLimitations: string[]; workspaceFindings: FindingPart[] } }>;
  if (run.review) {
    const rv = run.review;
    const findings: FindingPart[] = rv.findings.map((f) => ({ id: f.findingId, severity: f.severity, kind: f.kind, cases: f.testCaseIds, targets: f.targetIds, description: clean(f.description), correction: f.correction ? clean(f.correction) : null, decision: decision(ws?.findings.find((x) => x.findingId === f.findingId)) }));
    const extra: FindingPart[] = (ws?.findings ?? []).filter((x) => !rv.findings.some((f) => f.findingId === x.findingId)).map((x) => ({ id: x.findingId, severity: x.severity, kind: x.kind, cases: x.testCaseIds, targets: [], description: clean(x.description), correction: x.correction ? clean(x.correction) : null, decision: decision(x) }));
    review = { state: 'available', value: { status: run.reviewStatus ?? 'unknown', summary: clean(rv.summary), findings, residualLimitations: cleanAll(rv.residualLimitations), workspaceFindings: extra } };
  } else {
    review = !isGenerate ? unavailable('not-performed', 'Not performed: this is an analysis-only run.')
      : run.tampered.includes('test_generation') ? unavailable('invalid', 'The review record does not match its manifest hash and was withheld.')
        : unavailable('not-available', `No valid independent review is recorded (review status: ${run.reviewStatus ?? 'not run'}).`);
  }

  // ---------------------------------------------------------------- test case publication (records of this run only)
  let publications: Section<{ value: PublicationPart[] }>;
  try {
    const list = listPublications(root, scope.storyId, project);
    const unassignable = list.filter((p) => p.generationRunId === null).length;
    if (unassignable) issues.push(`${unassignable} publication record(s) of this story are invalid and cannot be associated with a run; they are not shown.`);
    const mine = list.filter((p) => p.generationRunId === scope.runId).sort((x, y) => String(x.createdAt).localeCompare(String(y.createdAt)) || x.publicationId.localeCompare(y.publicationId));
    const parts = mine.map((p): PublicationPart => {
      const rec = readPublicationRecord(root, scope.storyId, p.publicationId, project);
      const plan = rec?.plan ?? null;
      const results = rec?.results ?? null;
      const dest = plan?.destination as unknown as { organization?: string; project?: string; planId?: number; planName?: string; suite?: { id: number; path: string } | null; proposedSuite?: { name: string } | null } | undefined;
      const status = !p.valid ? 'invalid' : p.status === 'preview' ? 'preview (not approved, not applied)' : p.status === 'approved' ? 'approved, not applied' : `applied: ${p.status}`;
      return {
        publicationId: p.publicationId, status, valid: p.valid, issues: p.issues, createdAt: p.createdAt, blockers: p.blockers,
        destination: dest ? `${dest.organization ?? '?'} / ${dest.project ?? '?'} · test plan ${dest.planId ?? '?'}${dest.planName ? ` (${dest.planName})` : ''}` : 'not recorded',
        suite: results ? `${results.suite.id ?? '—'} ${results.suite.path ?? ''} (${results.suite.status}, as applied)`.trim() : dest?.suite ? `${dest.suite.id} ${dest.suite.path} (proposed)` : dest?.proposedSuite ? `new suite "${dest.proposedSuite.name}" (proposed)` : 'not recorded',
        configurations: plan?.configurations.ids ?? [],
        cases: (plan?.cases ?? []).map((c) => {
          const r = results?.cases.find((x) => x.localCaseId === c.localCaseId);
          const link = r?.ops.link ? `${r.ops.link.status}${r.ops.link.verified ? ' (verified)' : ''}` : `planned: ${c.relationship.status}`;
          return { localCaseId: c.localCaseId, action: c.action, disposition: c.disposition, adoTestCaseIds: r?.adoTestCaseIds.length ? r.adoTestCaseIds : c.adoTestCaseIds, outcome: r ? r.outcome : p.status === 'approved' ? 'approved, not applied' : 'proposed (not applied)', verification: r ? r.verification : 'not applied', testPointIds: r?.testPointIds ?? [], link };
        }),
      };
    });
    publications = parts.length ? { state: 'available', value: parts } : unavailable('not-performed', 'Not published: no publication record exists for this generation run.');
  } catch (e) { publications = unavailable('invalid', `The publication records cannot be read: ${short(e)}`); issues.push(`Publication records: ${short(e)}`); }

  // ---------------------------------------------------------------- execution
  let execution: Section<{ value: ExecutionPart }>;
  const otherPlans = allPlans.filter((p) => p.executionId !== scope.executionId).map((p) => ({ executionId: p.executionId, revision: p.revision, environment: p.environment, cases: p.cases }));
  if (!k || !planDoc) {
    execution = allPlans.length
      ? unavailable('not-available', `Not selected: ${allPlans.length} execution plan(s) exist for this run (${allPlans.map((p) => p.executionId).join(', ')}); none was selected for this report, so no execution data is included.`)
      : unavailable('not-performed', 'Not executed: no execution plan exists for this generation run.');
  } else {
    const plan = planDoc;
    const evidence = (() => { try { return engine.evidenceIndex(k).items; } catch (e) { issues.push(`Evidence index: ${short(e)}`); return []; } })();
    const amendments = (() => { try { return plans.amendments(k).records; } catch (e) { issues.push(`Amendments: ${short(e)}`); return []; } })();
    // The plan revision the selected attempt ran against (write-once revision record), for its side effects.
    let attemptPlan: ExecutionPlan | null = null;
    let planRevisionNote = '';
    if (selected) {
      if (selected.planRevision === plan.revision) { attemptPlan = plan; planRevisionNote = `Plan revision ${plan.revision} is the current revision.`; }
      else {
        const f = within(plans.dir(k), 'revisions', `execution-plan.r${String(selected.planRevision).padStart(4, '0')}.json`);
        const raw = existsSync(f) ? readJsonIfExists(f) : null;
        const p = raw ? ExecutionPlan.safeParse(raw) : null;
        if (p?.success && p.data.revision === selected.planRevision) { attemptPlan = p.data; planRevisionNote = `Case content of plan revision ${selected.planRevision} is taken from its write-once revision record; the current plan is revision ${plan.revision}.`; }
        else planRevisionNote = `Only the identity of plan revision ${selected.planRevision} is available (sha256 ${selected.planSha256.slice(0, 12)}); its entry content is not reproduced. The current plan is revision ${plan.revision}.`;
      }
    }
    const caseOf = (c: CaseResult): ExecutedCasePart => {
      const entry = attemptPlan?.cases.find((x) => x.localCaseId === c.localCaseId) ?? null;
      return {
        localCaseId: c.localCaseId, title: clean(c.title), outcome: c.outcome, adoTestCaseIds: c.ado.testCaseIds, testPointIds: c.ado.testPointIds, configurationIds: c.ado.configurationIds,
        testCaseRevision: c.testCaseRevision, entryRevision: c.entryRevision, startedAt: c.startedAt, endedAt: c.endedAt, durationMs: c.durationMs, reasons: cleanAll(c.reasons),
        steps: c.steps.map((s) => ({ actionId: s.actionId, kind: s.kind, description: clean(s.description), status: s.status, write: s.write, note: clean(s.note), evidenceIds: s.evidenceIds })),
        assertions: c.assertions.map((x) => ({ assertionId: x.assertionId, description: clean(x.description), expected: clean(x.expected), method: x.method, status: x.status, reportedStatus: x.reportedStatus, actual: clean(x.actual), evidenceIds: x.evidenceIds, note: clean(x.note) })),
        testData: c.testData.map((d) => ({ name: clean(d.name), found: d.found })),
        writes: Object.entries(c.writes).map(([actionId, state]) => ({ actionId, state })).sort((x, y) => x.actionId.localeCompare(y.actionId)),
        sideEffects: entry ? cleanAll(entry.sideEffects) : [], sideEffectsSource: entry ? `plan revision ${attemptPlan!.revision}` : 'not available for this plan revision',
        amendmentIds: c.amendmentIds,
        failure: c.failure ? { assertionId: c.failure.assertionId, expected: clean(c.failure.expected), actual: clean(c.failure.actual) } : null,
        limitations: cleanAll(c.limitations), errors: cleanAll(c.errors),
        session: c.session ? { model: c.session.model, costUsd: c.session.costUsd, turns: c.session.turns, gatewayCalls: c.session.gatewayCalls, denials: c.session.denials.length } : null,
      };
    };
    execution = {
      state: 'available',
      value: {
        executionId: plan.executionId, planRevision: plan.revision, environment: plan.environment, browser: plan.browserChannel,
        applications: [...new Set(plan.cases.map((c) => String(c.application)))].sort(), plannedCases: plan.cases.length,
        history: attempts.map((x) => ({
          attemptId: x.attemptId, retryOf: x.retryOf, status: x.status, startedAt: x.startedAt, endedAt: isoDate(x.endedAt), durationMs: durationOf(x.startedAt, x.endedAt), planRevision: x.planRevision,
          cases: x.cases.length, counts: { ...x.counts }, outcomes: x.cases.map((c) => ({ localCaseId: c.localCaseId, outcome: c.outcome })), selected: x.attemptId === selected?.attemptId,
        })),
        selected: selected ? {
          attemptId: selected.attemptId, retryOf: selected.retryOf, status: selected.status, startedAt: selected.startedAt, endedAt: selected.endedAt, durationMs: durationOf(selected.startedAt, selected.endedAt),
          planRevision: selected.planRevision, planRevisionNote, environment: selected.environment, browser: `${selected.browser.channel}${selected.browser.version ? ` ${selected.browser.version}` : ''}`,
          counts: { ...selected.counts }, cases: selected.cases.map(caseOf), blockers: cleanAll(selected.blockers), error: selected.error ? clean(selected.error) : null, note: clean(selected.note),
          usage: { ...selected.usage },
          supplied: (selected.suppliedData ?? []).map((x) => ({ name: clean(x.name), kind: x.kind, masked: clean(x.masked), localCaseIds: [...x.localCaseIds] })),
          evidence: evidence.filter((e) => e.attemptId === selected!.attemptId).map((e) => ({ evidenceId: e.evidenceId, type: e.type, actionId: e.actionId, assertionIds: e.assertionIds, note: clean(e.note) })),
        } : null,
        amendments: amendments.map((x) => ({ amendmentId: x.amendmentId, localCaseId: x.localCaseId, status: `${x.state}${x.decision ? ` (plan revision ${x.decision.planRevision})` : ''}`, summary: `${x.proposal.kind}: ${clean(x.proposal.description)}` })),
        otherPlans,
      },
    };
  }

  // ---------------------------------------------------------------- ADO result publication (recorded records only; no fresh read)
  let resultPublications: Section<{ value: ResultPublicationPart[]; note: string }>;
  if (!k || !selected) resultPublications = unavailable('not-available', k ? 'No attempt selected.' : 'No execution attempt selected.');
  else {
    try {
      const recs = new ResultPublicationService({ config, plans, engine, registry, workspaces }).records(k).records.filter((r) => r.attemptId === selected!.attemptId);
      resultPublications = recs.length ? {
        state: 'available', note: 'Recorded at the time of publication; not freshly verified against the current Azure DevOps state.',
        value: recs.map((r) => ({
          publicationId: r.publicationId, attemptId: r.attemptId, status: r.status, startedAt: r.startedAt, endedAt: r.endedAt, overrideNewer: r.overrideNewer,
          destination: `${r.destination.organization} / ${r.destination.project} · test plan ${r.destination.planId} (${r.destination.planName})`,
          items: r.items.map((i) => ({ localCaseId: i.localCaseId, executionOutcome: i.executionOutcome, adoTestCaseId: i.adoTestCaseId, testPointId: i.testPointId, configurationId: i.configurationId, previousOutcome: i.previousOutcome, proposedOutcome: i.proposedOutcome, observedOutcome: i.observedOutcome, testRunId: i.testRunId, testResultId: i.testResultId, status: i.status, reason: i.reason ? clean(i.reason) : i.error ? clean(i.error) : null })),
        })),
      } : unavailable('not-performed', `Not published: no ADO result publication record exists for attempt ${selected.attemptId}. A local execution outcome is not an Azure DevOps result.`);
    } catch (e) { resultPublications = unavailable('invalid', `The result publication records cannot be read: ${short(e)}`); issues.push(`Result publications: ${short(e)}`); }
  }

  // ---------------------------------------------------------------- limitations (recorded observations only)
  const limitations: ReportModel['limitations'] = [];
  const add = (category: string, items: string[]) => { const u = [...new Set(items.filter(Boolean))]; if (u.length) limitations.push({ category, items: u }); };
  if (analysis.state === 'available') { add('Open questions in the requirement analysis', analysis.value.unknowns); add('Requirement conflicts', analysis.value.conflicts); add('Retrieval limitations', analysis.value.retrievalNotes); }
  if (coverage.state === 'available') add('Coverage gaps (as recorded)', coverage.value.rows.filter((r) => r.status !== 'covered').map((r) => `${r.targetId} ${r.status ?? 'unassessed'}${r.reason ? `: ${r.reason}` : ''}`));
  if (design.state === 'available') {
    add('Test design blockers', design.value.cases.flatMap((c) => c.blockers.map((b) => `${c.localCaseId}: ${b}`)));
    add('Assumption-dependent cases', design.value.cases.filter((c) => c.assumptions.length).map((c) => `${c.localCaseId}: ${c.assumptions.join('; ')}`));
  }
  if (review.state === 'available') {
    add('Residual review limitations', review.value.residualLimitations);
    add('Unresolved major review findings', [...review.value.findings, ...review.value.workspaceFindings].filter((f) => f.severity === 'major' && f.decision.startsWith('Unresolved')).map((f) => `${f.id}: ${f.description}`));
  }
  if (publications.state === 'available') add('Publication issues', publications.value.flatMap((p) => [...p.issues.map((i) => `${p.publicationId}: ${i}`), ...(p.blockers ? [`${p.publicationId}: ${p.blockers} recorded blocker(s)`] : []), ...p.cases.filter((c) => c.outcome === 'failed').map((c) => `${p.publicationId} ${c.localCaseId}: failed`)]));
  if (execution.state === 'available' && execution.value.selected) {
    const s = execution.value.selected;
    add('Execution blockers', [...s.blockers, ...(s.error ? [s.error] : []), ...s.cases.filter((c) => c.outcome === 'Blocked').flatMap((c) => c.reasons.map((r) => `${c.localCaseId}: ${r}`))]);
    add('Failed, not executed and not automatable cases (recorded reasons)', s.cases.filter((c) => !['Passed', 'Blocked'].includes(c.outcome)).flatMap((c) => c.reasons.map((r) => `${c.localCaseId} (${c.outcome}): ${r}`)));
    add('Assertion and execution limitations', s.cases.flatMap((c) => [...c.limitations.map((l) => `${c.localCaseId}: ${l}`), ...c.assertions.filter((x) => x.status !== 'verified').map((x) => `${c.localCaseId} ${x.assertionId} ${x.status}${x.note ? `: ${x.note}` : ''}`), ...c.errors.map((x) => `${c.localCaseId} error: ${x}`)]));
  }
  if (resultPublications.state === 'available') add('Result publication issues', resultPublications.value.flatMap((r) => r.items.filter((i) => !['published-verified', 'already-matching', 'skipped'].includes(i.status)).map((i) => `${r.publicationId} ${i.localCaseId}: ${i.status}${i.reason ? ` (${i.reason})` : ''}`)));

  // ---------------------------------------------------------------- runtime and cost (as recorded; never estimated)
  const m = run.manifest as Record<string, any>;
  const rows: RuntimeRow[] = [];
  const rt = (stage: string, raw: unknown, source: string) => {
    const r = Runtime.safeParse(raw);
    if (r.success) rows.push({ stage, model: r.data.model ?? null, durationMs: r.data.durationMs ?? null, sessions: 1, costUsd: r.data.cliReportedCostUsd ?? null, source });
  };
  void rt;
  // The run store records time, tokens and LLM calls per stage (all attempts, failed ones included); the CLI no longer reports a cost per run.
  for (const [stage, label] of [['fetch', 'Fetching the story'], ['plan', 'Requirement analysis'], ['library_analysis', 'Referring to existing resources'], ['traceability', 'Requirement targets'], ['test_generation', 'Test design and independent review']] as const) {
    const st = run.record.stages[stage];
    if (st.attempts.length) rows.push({ stage: label, model: null, durationMs: st.executionMs, sessions: st.llmCalls.llmCalls ?? st.attempts.length, costUsd: null, source: 'run record' });
  }
  if (k) {
    const dir = within(plans.dir(k), 'planner');
    const files = existsSync(dir) ? readdirSync(dir).filter((f) => /^session-\d{3}\.json$/.test(f)).sort() : [];
    for (const f of files) {
      const p = PlannerSession.safeParse(readJsonIfExists(within(dir, f)));
      if (p.success) rows.push({ stage: `Execution planning (${f.replace('.json', '')})`, model: p.data.runtime.model ?? null, durationMs: p.data.runtime.durationMs ?? null, sessions: 1, costUsd: p.data.runtime.costUsd ?? null, source: 'planner session record' });
    }
    for (const x of attempts) rows.push({ stage: `Execution ${x.attemptId}${x.attemptId === selected?.attemptId ? ' (selected)' : ''}`, model: x.cases.find((c) => c.session?.model)?.session?.model ?? null, durationMs: x.usage.elapsedMs, sessions: x.usage.sessions, costUsd: x.usage.costUsd, source: 'execution results' });
  }
  const total: number | null = null;

  // ---------------------------------------------------------------- stages
  const wsState = design.state === 'available' && design.value.workspace ? `revision ${design.value.workspace.revision}` : null;
  const stages: StageLine[] = [
    { stage: 'Requirement analysis', status: analysis.state === 'available' ? (analysis.value.valid ? 'Completed' : 'Recorded, not valid') : label(analysis.state), detail: analysis.state === 'available' ? `${analysis.value.requirements.length} requirements, ${analysis.value.scenarios.length} scenarios` : analysis.note },
    { stage: 'Test design', status: design.state === 'available' ? 'Completed' : label(design.state), detail: design.state === 'available' ? `${design.value.cases.length} cases` : design.note },
    { stage: 'Independent review', status: review.state === 'available' ? `Completed (${review.value.status})` : label(review.state), detail: review.state === 'available' ? `${review.value.findings.length} findings` : review.note },
    { stage: 'Human review', status: wsState ? 'In review workspace' : 'Not performed', detail: wsState ? `workspace ${wsState}` : (design.state === 'available' ? design.value.workspaceNote : '—') },
    { stage: 'Test case publication', status: publications.state === 'available' ? `${publications.value.length} record(s)` : label(publications.state), detail: publications.state === 'available' ? publications.value.map((p) => `${p.publicationId}: ${p.status}`).join('; ') : publications.note },
    { stage: 'Execution', status: execution.state === 'available' ? (execution.value.selected ? `Attempt ${execution.value.selected.attemptId} selected` : 'Plan selected, no attempt selected') : label(execution.state), detail: execution.state === 'available' ? `plan ${execution.value.executionId}, ${execution.value.history.length} attempt(s)` : execution.note },
    { stage: 'ADO result publication', status: resultPublications.state === 'available' ? `${resultPublications.value.length} record(s)` : label(resultPublications.state), detail: resultPublications.state === 'available' ? resultPublications.value.map((r) => `${r.publicationId}: ${r.status}`).join('; ') : resultPublications.note },
  ];

  const base: Omit<ReportModel, 'summary'> = {
    modelVersion: REPORT_MODEL_VERSION, reportId: input.reportId, generatedAt: input.generatedAt, product: input.product, project: { id: project.id, name: project.displayName },
    scope: { storyId: scope.storyId, runId: scope.runId, executionId: k?.executionId ?? null, attemptId: selected?.attemptId ?? null, environment: planDoc?.environment ?? null, application: rootItem?.product ?? a?.product ?? null },
    stages, story, analysis, coverage, resources, design, review, publications, execution, resultPublications, limitations, runtime: { rows, recordedRunTotalUsd: total }, issues: cleanAll(issues),
  };
  return { ...base, summary: summarize(base) };
}

function label(state: string): string {
  return state === 'not-performed' ? 'Not performed' : state === 'invalid' ? 'Invalid record' : 'Not available';
}
