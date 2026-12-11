import { existsSync } from 'node:fs';
import { z } from 'zod';
import { AdoApiError, type AdoClient } from '../../../utils/ado/adoClient';
import { resolveSuite, TestManagementError, type PointInfo, type TestManagementService } from '../../../utils/ado/testManagement';
import type { TestManagementConfig } from '../../../utils/ado/testManagementConfig';
import type { GatekeeperConfig } from '../config';
import type { RegistryStore } from '../publish/registry';
import { listRuns } from '../publish/runs';
import { appendAudit, hashOf, readJsonIfExists, StoreError, within, withLock, writeJsonAtomic } from '../publish/store';
import type { WorkspaceService } from '../publish/workspace';
import { ATTEMPT_ID, countOutcomes, type Attempt, type CaseResult, type Outcome } from './results';
import type { ExecutionKey, ExecutionPlanService } from './service';
import type { ExecutionEngine } from './engine';

/**
 * Milestone 4B.4: publication of execution outcomes to Azure DevOps test points.
 *
 * Deterministic and Claude-free. One explicitly selected, completed attempt is the only source: its
 * persisted final case outcomes are mapped Passed -> Passed and Failed -> Failed; every other outcome is
 * skipped and its test point is not touched. Each eligible result must resolve, through the publication
 * registry (the verified publication mapping), to exactly one test case and test point of the configured
 * plan, confirmed by a live read. The write is the existing Milestone 3A test point outcome update
 * (`TestManagementService.updateOutcome`: one explicit point, never retried, verified by reading it back).
 *
 * The preview is read-only and hash-bound. Applying needs an authorized reviewer, ADO_ALLOW_WRITES and the
 * unchanged preview hash. Results are recorded in result-publications.json next to the execution results;
 * the execution results themselves are never modified.
 */

export const RESULT_PUBLICATION_FILE = 'result-publications.json';
export const RESULT_PUBLICATION_SCHEMA_VERSION = '1.0';
export const PUBLICATION_RECORD_ID = /^RP-\d{4}$/;

/** The only outcomes that are ever written. Everything else is skipped. */
export const PUBLISHABLE: Partial<Record<Outcome, 'passed' | 'failed'>> = { Passed: 'passed', Failed: 'failed' };

export type ResultPublicationErrorCode = 'not-found' | 'invalid-input' | 'invalid-state' | 'stale' | 'blocked' | 'unauthorized' | 'writes-disabled' | 'nothing-to-publish';
export class ResultPublicationError extends StoreError {
  constructor(readonly code: ResultPublicationErrorCode, message: string) { super(message); this.name = 'ResultPublicationError'; }
}

// ------------------------------------------------------------------ records

const Destination = z.object({ organization: z.string(), project: z.string(), planId: z.number().int(), planName: z.string() }).strict();
export type Destination = z.infer<typeof Destination>;

export const RecordItemStatus = z.enum(['published-verified', 'already-matching', 'already-published', 'skipped', 'blocked', 'conflict-skipped', 'failed', 'unverified', 'not-attempted', 'pending']);
export type RecordItemStatus = z.infer<typeof RecordItemStatus>;

export const RecordItem = z.object({
  /** sha256 of execution, attempt, case, point and proposed outcome: the identity of one authorized operation. */
  operationKey: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
  localCaseId: z.string(),
  executionOutcome: z.string(),
  adoTestCaseId: z.number().int().nullable(),
  suiteId: z.number().int().nullable(),
  testPointId: z.number().int().nullable(),
  configurationId: z.number().int().nullable(),
  previousOutcome: z.string().nullable(),
  proposedOutcome: z.enum(['passed', 'failed']).nullable(),
  observedOutcome: z.string().nullable(),
  testRunId: z.number().int().nullable(),
  testResultId: z.number().int().nullable(),
  status: RecordItemStatus,
  reason: z.string().nullable(),
  error: z.string().nullable(),
}).strict();
export type RecordItem = z.infer<typeof RecordItem>;

export const PublicationRecord = z.object({
  publicationId: z.string().regex(PUBLICATION_RECORD_ID),
  attemptId: z.string().regex(ATTEMPT_ID),
  attemptEndedAt: z.string(),
  sourceResultSha256: z.string(),
  previewSha256: z.string(),
  actor: z.string(),
  startedAt: z.string(),
  endedAt: z.string().nullable(),
  destination: Destination,
  overrideNewer: z.boolean(),
  status: z.enum(['in-progress', 'complete', 'partial', 'failed']),
  items: z.array(RecordItem),
}).strict();
export type PublicationRecord = z.infer<typeof PublicationRecord>;

export const ResultPublications = z.object({
  schemaVersion: z.literal(RESULT_PUBLICATION_SCHEMA_VERSION),
  project: z.string(),
  executionId: z.string(),
  storyId: z.number().int(),
  generationRunId: z.string(),
  records: z.array(PublicationRecord),
}).strict();
export type ResultPublications = z.infer<typeof ResultPublications>;

// ------------------------------------------------------------------ preview

export type PreviewStatus = 'would-update' | 'already-matching' | 'already-published' | 'skipped' | 'blocked' | 'conflict';

export interface PreviewItem {
  localCaseId: string;
  title: string;
  executionOutcome: Outcome;
  status: PreviewStatus;
  adoTestCaseId: number | null;
  suiteId: number | null;
  suitePath: string | null;
  testPointId: number | null;
  configurationId: number | null;
  /** Live outcome read for the preview (null when not read: skipped or blocked before the read). */
  currentOutcome: string | null;
  proposedOutcome: 'passed' | 'failed' | null;
  reason: string | null;
  /** The publication that makes this an already-published or conflicting item. */
  prior: { executionId: string; attemptId: string; publicationId: string; status: RecordItemStatus } | null;
}

export interface Preview {
  schemaVersion: string;
  project: string;
  storyId: number;
  generationRunId: string;
  executionId: string;
  attemptId: string;
  attemptStatus: Attempt['status'];
  attemptEndedAt: string | null;
  sourceResultSha256: string;
  destination: Destination;
  /** False for the local view (no Azure DevOps read was made). */
  live: boolean;
  items: PreviewItem[];
  counts: { passed: number; failed: number; skipped: number; eligible: number; wouldUpdate: number; alreadyMatching: number; alreadyPublished: number; blocked: number; conflicts: number };
}

export interface ResultPublicationDeps {
  config: GatekeeperConfig;
  plans: ExecutionPlanService;
  engine: ExecutionEngine;
  registry: RegistryStore;
  workspaces: WorkspaceService;
  /** Azure DevOps access, resolved only for the live preview and apply (never for the local view). */
  ado?: (k: ExecutionKey) => { tmConfig: TestManagementConfig; client: AdoClient; tm: TestManagementService };
  /**
   * The run's selected publishing destination (local read, no Azure DevOps access). When given, the plan comes from it;
   * a run without one cannot publish. Without it the plan comes from the bound configuration (tests).
   */
  destination?: (k: ExecutionKey) => Destination;
  /** Re-reads the selected destination from Azure DevOps before a live preview or write; throws when it drifted. */
  verify?: (k: ExecutionKey) => Promise<unknown>;
  now?: () => Date;
}

const lc = (s: string | null | undefined): string => (s ?? '').trim().toLowerCase();
const pad4 = (n: number) => String(n).padStart(4, '0');
const VERIFIED: RecordItemStatus[] = ['published-verified', 'already-matching'];

export const operationKey = (executionId: string, attemptId: string, localCaseId: string, pointId: number, outcome: string): string =>
  hashOf({ executionId, attemptId, localCaseId, pointId, outcome });

export class ResultPublicationService {
  private readonly now: () => Date;
  constructor(private readonly deps: ResultPublicationDeps) { this.now = deps.now ?? (() => new Date()); }

  private file(k: ExecutionKey): string { return within(this.deps.plans.dir(k), RESULT_PUBLICATION_FILE); }

  /** The stored publication records of one execution (empty when none). */
  records(k: ExecutionKey): ResultPublications {
    const raw = readJsonIfExists(this.file(k));
    if (!raw) return { schemaVersion: RESULT_PUBLICATION_SCHEMA_VERSION, project: this.deps.config.project.id, executionId: k.executionId, storyId: k.storyId, generationRunId: k.runId, records: [] };
    const r = ResultPublications.parse(raw);
    if (r.executionId !== k.executionId || r.storyId !== k.storyId || r.generationRunId !== k.runId || r.project !== this.deps.config.project.id) {
      throw new ResultPublicationError('invalid-state', `${RESULT_PUBLICATION_FILE} names a different project, story, run or execution.`);
    }
    return r;
  }

  /** The selected attempt, from the trusted results reader. Throws when it is missing or inconsistent. */
  private attempt(k: ExecutionKey, attemptId: string): Attempt {
    if (!ATTEMPT_ID.test(attemptId)) throw new ResultPublicationError('invalid-input', `Invalid attempt ID ${attemptId}.`);
    this.deps.plans.read(k); // the plan must exist and belong to this project
    let results;
    try { results = this.deps.engine.results(k); } catch { throw new ResultPublicationError('invalid-state', 'The execution results cannot be read (damaged or unsupported record); nothing can be published.'); }
    if (results.executionId !== k.executionId || results.storyId !== k.storyId || results.generationRunId !== k.runId) throw new ResultPublicationError('invalid-state', 'The execution results name a different execution, story or run.');
    const a = results.attempts.find((x) => x.attemptId === attemptId);
    if (!a) throw new ResultPublicationError('not-found', `Attempt ${attemptId} does not exist for execution ${k.executionId}.`);
    if (JSON.stringify(countOutcomes(a.cases)) !== JSON.stringify(a.counts)) throw new ResultPublicationError('invalid-state', `Attempt ${attemptId}'s outcome counts do not match its case outcomes; it cannot be published.`);
    return a;
  }

  /** The plan comes from the plan-bound Azure DevOps configuration (never from the environment); its project must be the framework target's. */
  private destination(k: ExecutionKey): Destination {
    const t = this.deps.config.target;
    const c = this.deps.destination ? this.deps.destination(k) : this.adoAccess(k).tmConfig;
    if (lc(c.organization) !== lc(t.organization) || lc(c.project) !== lc(t.project)) {
      throw new ResultPublicationError('blocked', 'The Azure DevOps test management configuration does not match the configured framework target; nothing can be published.');
    }
    return { organization: c.organization, project: c.project, planId: c.planId, planName: 'planName' in c ? c.planName : c.expectedPlanName };
  }

  /** Every verified publication of the story's points, across all executions (for duplicates and conflicts). */
  private publishedPoints(storyId: number): Array<{ executionId: string; attemptId: string; attemptEndedAt: string; publicationId: string; item: RecordItem }> {
    const out: Array<{ executionId: string; attemptId: string; attemptEndedAt: string; publicationId: string; item: RecordItem }> = [];
    for (const run of listRuns(this.deps.config.artifactRoot, storyId)) {
      let plans: Array<{ executionId: string }>;
      try { plans = this.deps.plans.list(storyId, run.runId); } catch { continue; }
      for (const p of plans) {
        const k = { storyId, runId: run.runId, executionId: p.executionId };
        if (!existsSync(this.file(k))) continue;
        for (const r of this.records(k).records) {
          for (const item of r.items) if (VERIFIED.includes(item.status) && item.testPointId !== null) out.push({ executionId: k.executionId, attemptId: r.attemptId, attemptEndedAt: r.attemptEndedAt, publicationId: r.publicationId, item });
        }
      }
    }
    return out;
  }

  /**
   * Local part of the preview: eligibility, the registry mapping and earlier publications. No Azure DevOps
   * read. Items that pass every local check are 'would-update' until the live read refines them.
   */
  private localItems(k: ExecutionKey, a: Attempt): PreviewItem[] {
    const registry = this.deps.registry.read(k.storyId).entries.filter((e) => e.generationRunId === k.runId);
    const published = this.publishedPoints(k.storyId);
    const own = this.records(k).records.filter((r) => r.attemptId === a.attemptId);
    const dest = this.destination(k);
    return a.cases.map((c: CaseResult): PreviewItem => {
      const base: PreviewItem = {
        localCaseId: c.localCaseId, title: c.title, executionOutcome: c.outcome, status: 'skipped', adoTestCaseId: c.ado.testCaseIds[0] ?? null, suiteId: null, suitePath: null,
        testPointId: c.ado.testPointIds[0] ?? null, configurationId: null, currentOutcome: null, proposedOutcome: null, reason: null, prior: null,
      };
      const proposed = PUBLISHABLE[c.outcome] ?? null;
      if (!proposed) return { ...base, reason: `${c.outcome} is not published: only Passed and Failed results are written. The test point is not touched.` };
      const blocked = (reason: string): PreviewItem => ({ ...base, proposedOutcome: proposed, status: 'blocked', reason });
      if (c.ado.testCaseIds.length !== 1) return blocked(c.ado.testCaseIds.length ? `The result maps to ${c.ado.testCaseIds.length} test cases; exactly one is required (nothing is guessed).` : 'The result has no Azure DevOps test case mapping.');
      if (c.ado.testPointIds.length !== 1) return blocked(c.ado.testPointIds.length ? `The result maps to ${c.ado.testPointIds.length} test points; exactly one is required (nothing is guessed).` : 'The result has no Azure DevOps test point mapping.');
      const caseId = c.ado.testCaseIds[0];
      const pointId = c.ado.testPointIds[0];
      const entries = registry.filter((e) => e.localCaseId === c.localCaseId && e.adoTestCaseId !== null);
      if (entries.length !== 1) return blocked(entries.length ? 'The publication registry has several entries for this case.' : 'No verified Gatekeeper publication of this case: the publication registry has no entry for it, so the mapping cannot be confirmed.');
      const e = entries[0];
      if (e.status !== 'published' || e.verification !== 'verified') return blocked(`The case's publication is ${e.status} and ${e.verification}, not published and verified.`);
      if (e.adoTestCaseId !== caseId) return blocked(`The result maps to test case ${caseId}, but the publication registry records ${e.adoTestCaseId}.`);
      if (!e.testPointIds.includes(pointId)) return blocked(`Test point ${pointId} is not recorded for test case ${caseId} in the publication registry.`);
      if (e.planId !== dest.planId) return blocked(`The case was published to test plan ${e.planId}, not the configured plan ${dest.planId}.`);
      if (e.suiteId === null) return blocked('The publication registry records no suite for this case.');
      const item: PreviewItem = { ...base, suiteId: e.suiteId, suitePath: e.suitePath, proposedOutcome: proposed, status: 'would-update', configurationId: e.configurationIds.length === 1 ? e.configurationIds[0] : null };
      const mine = published.find((p) => p.executionId === k.executionId && p.attemptId === a.attemptId && p.item.testPointId === pointId);
      if (mine) return { ...item, status: 'already-published', reason: `Already published by ${mine.publicationId} (${mine.item.status}); a verified operation is not repeated.`, prior: { executionId: mine.executionId, attemptId: mine.attemptId, publicationId: mine.publicationId, status: mine.item.status } };
      const newer = published
        .filter((p) => p.item.testPointId === pointId && !(p.executionId === k.executionId && p.attemptId === a.attemptId) && a.endedAt !== null && p.attemptEndedAt > a.endedAt)
        .sort((x, y) => (x.attemptEndedAt < y.attemptEndedAt ? 1 : -1))[0];
      if (newer) return { ...item, status: 'conflict', reason: `A newer attempt (${newer.executionId} ${newer.attemptId}, ${newer.item.executionOutcome}) is already published to this point. Publishing this older attempt would overwrite it; this needs an explicit decision.`, prior: { executionId: newer.executionId, attemptId: newer.attemptId, publicationId: newer.publicationId, status: newer.item.status } };
      // 'pending' remains only when a publication was interrupted mid-write: its effect is unknown, like 'unverified'.
      const earlier = own.flatMap((r) => r.items.filter((x) => x.testPointId === pointId && (x.status === 'failed' || x.status === 'unverified' || x.status === 'pending')).map((x) => ({ r, x }))).pop();
      if (earlier) return { ...item, reason: `An earlier publication (${earlier.r.publicationId}) of this result ended ${earlier.x.status === 'pending' ? 'interrupted (pending)' : earlier.x.status}; it was not repeated automatically. Check the current outcome before publishing again.`, prior: { executionId: k.executionId, attemptId: a.attemptId, publicationId: earlier.r.publicationId, status: earlier.x.status } };
      return item;
    });
  }

  private summarize(k: ExecutionKey, a: Attempt, items: PreviewItem[], live: boolean): Preview {
    const n = (s: PreviewStatus) => items.filter((i) => i.status === s).length;
    return {
      schemaVersion: RESULT_PUBLICATION_SCHEMA_VERSION, project: this.deps.config.project.id, storyId: k.storyId, generationRunId: k.runId, executionId: k.executionId,
      attemptId: a.attemptId, attemptStatus: a.status, attemptEndedAt: a.endedAt, sourceResultSha256: hashOf(a), destination: this.destination(k), live, items,
      counts: {
        passed: a.counts.Passed, failed: a.counts.Failed, skipped: n('skipped'), eligible: items.filter((i) => i.proposedOutcome !== null).length,
        wouldUpdate: n('would-update'), alreadyMatching: n('already-matching'), alreadyPublished: n('already-published'), blocked: n('blocked'), conflicts: n('conflict'),
      },
    };
  }

  private requireCompleted(a: Attempt): void {
    if (a.status !== 'completed' || a.endedAt === null) throw new ResultPublicationError('invalid-state', `Attempt ${a.attemptId} is ${a.status}; only a completed attempt can be published.`);
  }

  /** Local view for the Results tab: eligibility, mappings and earlier publications, without contacting Azure DevOps. */
  status(k: ExecutionKey, attemptId: string): { preview: Preview; records: PublicationRecord[]; publishable: boolean; reason: string | null } {
    const a = this.attempt(k, attemptId);
    const preview = this.summarize(k, a, this.localItems(k, a), false);
    const records = this.records(k).records.filter((r) => r.attemptId === attemptId);
    const reason = a.status !== 'completed' || a.endedAt === null ? `Attempt ${a.attemptId} is ${a.status}; only a completed attempt can be published.`
      : preview.counts.eligible === 0 ? 'This attempt has no Passed or Failed results; nothing would be written to Azure DevOps.' : null;
    return { preview, records, publishable: reason === null, reason };
  }

  /** Read-only live preview: every eligible point is read from Azure DevOps; nothing is written or stored. */
  async preview(k: ExecutionKey, attemptId: string): Promise<{ preview: Preview; previewSha256: string }> {
    const a = this.attempt(k, attemptId);
    this.requireCompleted(a);
    const preview = await this.livePreview(k, a);
    return { preview, previewSha256: hashOf(preview) };
  }

  private adoAccess(k: ExecutionKey) {
    if (!this.deps.ado) throw new ResultPublicationError('blocked', 'Azure DevOps is not configured.');
    return this.deps.ado(k);
  }

  private async livePreview(k: ExecutionKey, a: Attempt): Promise<Preview> {
    const { tmConfig, tm } = this.adoAccess(k);
    const dest = this.destination(k);
    if (this.deps.verify) await this.deps.verify(k);
    if (lc(tmConfig.organization) !== lc(dest.organization) || lc(tmConfig.project) !== lc(dest.project) || tmConfig.planId !== dest.planId || tmConfig.expectedPlanName !== dest.planName) {
      throw new ResultPublicationError('blocked', 'The Azure DevOps test management configuration does not match the configured framework target; nothing can be published.');
    }
    const items = this.localItems(k, a);
    const live = items.filter((i) => i.status === 'would-update' || i.status === 'already-published' || i.status === 'conflict');
    if (live.length) {
      const hierarchy = await tm.getHierarchy(); // verifies the configured plan ID and its exact name
      for (const item of live) {
        let suite;
        try { suite = resolveSuite(hierarchy, item.suiteId!); } catch { Object.assign(item, { status: 'blocked', reason: `Suite ${item.suiteId} is not in the configured test plan ${dest.planId}.` }); continue; }
        item.suitePath = suite.path;
        let points: PointInfo[];
        try { points = (await tm.getTestPoints({ suite: suite.id, caseId: item.adoTestCaseId! })).points; } catch (e) {
          Object.assign(item, { status: 'blocked', reason: `The test points of case ${item.adoTestCaseId} could not be read: ${e instanceof TestManagementError || e instanceof AdoApiError ? e.message : 'read failed'}.` });
          continue;
        }
        const p = points.find((x) => x.pointId === item.testPointId);
        if (!p) { Object.assign(item, { status: 'blocked', reason: `Test point ${item.testPointId} does not belong to test case ${item.adoTestCaseId} in suite ${suite.id} (live read).` }); continue; }
        if (p.testCaseId !== null && p.testCaseId !== item.adoTestCaseId) { Object.assign(item, { status: 'blocked', reason: `Test point ${item.testPointId} belongs to test case ${p.testCaseId}, not ${item.adoTestCaseId}.` }); continue; }
        if (p.configurationId === null) { Object.assign(item, { status: 'blocked', reason: `Test point ${item.testPointId} reports no configuration; it is not guessed.` }); continue; }
        if (item.configurationId !== null && item.configurationId !== p.configurationId) { Object.assign(item, { status: 'blocked', reason: `Test point ${item.testPointId} has configuration ${p.configurationId}, but the publication recorded ${item.configurationId}.` }); continue; }
        item.configurationId = p.configurationId;
        item.currentOutcome = p.outcome;
        if (item.status === 'would-update' && lc(p.outcome) === item.proposedOutcome) { item.status = 'already-matching'; item.reason = `Azure DevOps already shows ${p.outcome}; no update is needed.`; }
      }
    }
    return this.summarize(k, a, items, true);
  }

  /**
   * Applies a previewed publication. Needs an authorized reviewer, ADO_ALLOW_WRITES and the preview hash the
   * person confirmed; the preview is recomputed from live reads and must be unchanged. Writes run one point
   * at a time; the first failed or unverified write stops the rest. Ambiguous writes are never repeated.
   */
  async apply(k: ExecutionKey, input: { attemptId: string; actor: string; previewSha256: string; overrideNewer?: boolean }): Promise<PublicationRecord> {
    this.deps.workspaces.authorize(input.actor, 'publish execution results to Azure DevOps', { strict: true });
    const { tmConfig, client, tm } = this.adoAccess(k);
    if (!tmConfig.allowWrites) throw new ResultPublicationError('writes-disabled', 'Azure DevOps writes are disabled (ADO_ALLOW_WRITES is not true). Nothing was written.');
    if (!/^[0-9a-f]{64}$/.test(input.previewSha256)) throw new ResultPublicationError('invalid-input', 'A preview hash is required.');
    return withLock(this.deps.plans.dir(k), async () => {
      const a = this.attempt(k, input.attemptId);
      this.requireCompleted(a);
      const preview = await this.livePreview(k, a);
      if (hashOf(preview) !== input.previewSha256) throw new ResultPublicationError('stale', 'The publication preview changed since it was confirmed (the result, mapping, earlier publications or the current Azure DevOps outcome differ). Preview again.');
      const toWrite = preview.items.filter((i) => i.status === 'would-update' || (i.status === 'conflict' && input.overrideNewer === true));
      if (preview.counts.eligible === 0) throw new ResultPublicationError('nothing-to-publish', `Attempt ${a.attemptId} has no Passed or Failed results; nothing was written.`);
      if (!toWrite.length && !preview.items.some((i) => i.status === 'already-matching')) throw new ResultPublicationError('nothing-to-publish', 'No result needs publishing; nothing was written.');

      const store = this.records(k);
      const plan = this.deps.plans.read(k).plan;
      const at = this.now().toISOString();
      const record: PublicationRecord = {
        publicationId: `RP-${pad4(store.records.length + 1)}`, attemptId: a.attemptId, attemptEndedAt: a.endedAt!, sourceResultSha256: preview.sourceResultSha256, previewSha256: input.previewSha256,
        actor: input.actor, startedAt: at, endedAt: null, destination: preview.destination, overrideNewer: input.overrideNewer === true, status: 'in-progress',
        items: preview.items.map((i) => ({
          operationKey: i.testPointId !== null && i.proposedOutcome ? operationKey(k.executionId, a.attemptId, i.localCaseId, i.testPointId, i.proposedOutcome) : null,
          localCaseId: i.localCaseId, executionOutcome: i.executionOutcome, adoTestCaseId: i.adoTestCaseId, suiteId: i.suiteId, testPointId: i.testPointId, configurationId: i.configurationId,
          previousOutcome: i.currentOutcome, proposedOutcome: i.proposedOutcome, observedOutcome: i.status === 'already-matching' ? i.currentOutcome : null, testRunId: null, testResultId: null,
          status: toWrite.includes(i) ? 'pending' : i.status === 'conflict' ? 'conflict-skipped' : i.status === 'would-update' ? 'not-attempted' : i.status, reason: i.reason, error: null,
        })),
      };
      store.records.push(record);
      const persist = () => { ResultPublications.parse(store); writeJsonAtomic(this.file(k), store); };
      persist();
      appendAudit(within(this.deps.plans.dir(k), 'audit.jsonl'), { at, actor: input.actor, action: 'result-publication-started', workspaceRevision: plan.revision, details: { publicationId: record.publicationId, attemptId: a.attemptId, previewSha256: input.previewSha256, points: toWrite.map((i) => i.testPointId) } });

      let stop = false;
      for (const item of record.items.filter((i) => i.status === 'pending')) {
        if (stop) { item.status = 'not-attempted'; item.reason = 'Not attempted: an earlier operation in this publication failed or could not be verified.'; persist(); continue; }
        try {
          const r = await tm.updateOutcome({
            suite: item.suiteId!, caseId: item.adoTestCaseId!, outcome: item.proposedOutcome!, pointId: item.testPointId!, configurationId: item.configurationId ?? undefined,
            authorization: { kind: 'execution-evidence', evidence: `${k.executionId}/${a.attemptId}/${item.localCaseId}` },
          }, { apply: true });
          item.observedOutcome = r.observedOutcome;
          item.status = r.status === 'updated' ? 'published-verified' : r.status === 'unchanged' ? 'already-matching' : r.status === 'failed' ? 'failed' : 'unverified';
          item.error = r.error ? r.error.message : null;
          if (item.status === 'published-verified') {
            try {
              const p = (await client.listTestPoints(tmConfig.planId, item.suiteId!, { testPointIds: [item.testPointId!] })).find((x) => x.id === item.testPointId);
              item.testRunId = p?.results?.lastTestRunId ?? null;
              item.testResultId = p?.results?.lastResultId ?? null;
            } catch { item.reason = 'Published and verified; the provider test run reference could not be read.'; }
          }
        } catch (e) {
          item.status = 'failed';
          item.error = e instanceof Error ? client.redact(e.message) : 'unexpected error';
        }
        if (item.status === 'failed' || item.status === 'unverified') stop = true;
        persist();
      }
      const written = record.items.filter((i) => i.operationKey !== null && i.status !== 'skipped' && i.status !== 'blocked');
      record.status = written.every((i) => VERIFIED.includes(i.status) || i.status === 'already-published' || i.status === 'conflict-skipped') ? 'complete'
        : written.some((i) => i.status === 'published-verified') ? 'partial' : 'failed';
      record.endedAt = this.now().toISOString();
      persist();
      const count = (s: RecordItemStatus) => record.items.filter((i) => i.status === s).length;
      appendAudit(within(this.deps.plans.dir(k), 'audit.jsonl'), { at: record.endedAt, actor: input.actor, action: 'result-publication-finished', workspaceRevision: plan.revision, details: { publicationId: record.publicationId, attemptId: a.attemptId, status: record.status, publishedVerified: count('published-verified'), alreadyMatching: count('already-matching'), failed: count('failed'), unverified: count('unverified'), notAttempted: count('not-attempted') } });
      this.deps.plans.refreshManifest(k);
      return record;
    });
  }
}
