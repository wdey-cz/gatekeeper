import { readdirSync } from 'node:fs';
import { z } from 'zod';
import type { AdoClient, WorkItemModel } from '../../../utils/ado/adoClient';
import { isStaticSuite, type SuiteHierarchy, type TestManagementService } from '../../../utils/ado/testManagement';
import type { TestManagementConfig } from '../../../utils/ado/testManagementConfig';
import { parseTestSteps } from '../ado/steps';
import type { GatekeeperConfig } from '../config';
import { INVERSE_REL, MCP_LINK_TYPE, workItemIdFromUrl } from './adoFormat';
import { assumptionNotesReader, assumptionNotesSha256, readAssumptionContext } from './assumptions';
import type { AdoTargetSelection, AdoTargetService } from './adoTarget';
import type { McpOperation, McpOperationOutcome, McpWriter } from './mcpWriter';
import { assertWorkspaceMatchesPlan, LINK_TOOL, PlanCase, PublicationError, type PublicationApproval, type PublicationPlan, type PublicationPlanner } from './plan';
import { NOTHING_TO_PUBLISH, pendingDecisions, policyOf } from './policy';
import { OpState, RegistryStore, type RegistryEntry } from './registry';
import { readJsonIfExists, within, writeJsonAtomic } from './store';
import { blockingGlobalFindings, caseBlockingFindings, type WorkspaceService } from './workspace';

export type CaseOutcome = 'published' | 'failed' | 'skipped';

export interface CaseResult {
  localCaseId: string;
  action: PlanCase['action'];
  adoTestCaseIds: number[];
  outcome: CaseOutcome;
  ops: Record<string, OpState | undefined>;
  testPointIds: number[];
  verification: 'verified' | 'unverified' | 'pending';
  messages: string[];
}

export interface PublicationResults {
  schemaVersion: '1.0';
  publicationId: string;
  storyId: number;
  generationRunId: string;
  planSha256: string;
  attempts: Array<{ at: string; actor: string; mode: 'apply'; status: 'complete' | 'partial' | 'failed' }>;
  status: 'complete' | 'partial' | 'failed';
  suite: { id: number | null; path: string | null; created: boolean; status: string };
  cases: CaseResult[];
  securityFindings: string[];
  errors: string[];
  /** True when the user cancelled; confirmed operations are kept and nothing is undone. */
  cancelled: boolean;
  updatedAt: string;
}

/**
 * Runtime schema of publication-results.json, for read-only inspection (Milestone R.3). It mirrors
 * PublicationResults exactly (checked at compile time below); the executor keeps writing the interface type.
 */
export const PublicationResultsRecord = z.object({
  schemaVersion: z.literal('1.0'),
  publicationId: z.string(),
  storyId: z.number().int(),
  generationRunId: z.string(),
  planSha256: z.string(),
  attempts: z.array(z.object({ at: z.string(), actor: z.string(), mode: z.literal('apply'), status: z.enum(['complete', 'partial', 'failed']) })),
  status: z.enum(['complete', 'partial', 'failed']),
  suite: z.object({ id: z.number().int().nullable(), path: z.string().nullable(), created: z.boolean(), status: z.string() }),
  cases: z.array(z.object({
    localCaseId: z.string(),
    action: PlanCase.shape.action,
    adoTestCaseIds: z.array(z.number().int()),
    outcome: z.enum(['published', 'failed', 'skipped']),
    ops: z.record(z.string(), OpState.optional()),
    testPointIds: z.array(z.number().int()),
    verification: z.enum(['verified', 'unverified', 'pending']),
    messages: z.array(z.string()),
  })),
  securityFindings: z.array(z.string()),
  errors: z.array(z.string()),
  cancelled: z.boolean(),
  updatedAt: z.string(),
});
type ParsedResults = z.infer<typeof PublicationResultsRecord>;
const _resultsMatch: [PublicationResults] extends [ParsedResults] ? ([ParsedResults] extends [PublicationResults] ? true : never) : never = true;
void _resultsMatch;

/** Whether suite `id` is the selected suite or one of its descendants in the live hierarchy. */
function inSelectedScope(h: SuiteHierarchy, selectedId: number, id: number): boolean {
  const seen = new Set<number>();
  let cur = h.suites.find((s) => s.id === id);
  while (cur && !seen.has(cur.id)) {
    if (cur.id === selectedId) return true;
    seen.add(cur.id);
    const parentId: number | null = cur.parentId;
    cur = parentId === null ? undefined : h.suites.find((s) => s.id === parentId);
  }
  return false;
}

export interface ExecutorDeps {
  config: GatekeeperConfig;
  /** Bound to the run's selected plan (never read from the environment). */
  tmConfig: TestManagementConfig;
  /** The run's selected destination, re-verified live before every apply. */
  adoTargets: AdoTargetService;
  client: AdoClient;
  tm: TestManagementService;
  workspaces: WorkspaceService;
  registry: RegistryStore;
  planner: PublicationPlanner;
  writer: McpWriter;
  now?: () => Date;
}

const ws1 = (s: string): string => s.replace(/\s+/g, ' ').trim();
const stepsEqual = (xml: string, expected: Array<{ action: string; expectedResult: string }>): boolean => {
  const got = parseTestSteps(xml).steps;
  return got.length === expected.length && got.every((s, i) => ws1(s.action) === ws1(expected[i].action) && ws1(s.expectedResult) === ws1(expected[i].expectedResult));
};

/**
 * Executes an approved publication plan. Ordering: load approved revisions, validate the plan and its
 * approval, verify live state, recheck coverage, create the suite only if needed, create cases through
 * the guarded MCP session, apply approved extensions, link, assign to the suite (Milestone 3A REST
 * services), read test points, verify everything through REST and persist each operation immediately.
 * Resumable: completed operations are skipped and created cases are reconciled by marker. Never deletes.
 */
export class PublicationExecutor {
  private readonly now: () => Date;
  constructor(private readonly d: ExecutorDeps) { this.now = d.now ?? (() => new Date()); }

  resultsFile(storyId: number, publicationId: string): string { return within(this.d.planner.dir(storyId, publicationId), 'publication-results.json'); }
  readResults(storyId: number, publicationId: string): PublicationResults | null { return readJsonIfExists(this.resultsFile(storyId, publicationId)) as PublicationResults | null; }

  /** Checks every precondition without writing; throws PublicationError with the reason. */
  async preflight(storyId: number, publicationId: string, apply: boolean, confirmSuiteId: number | undefined): Promise<{ plan: PublicationPlan; planSha256: string; approval: PublicationApproval; selection: AdoTargetSelection }> {
    const { tmConfig, client, workspaces, planner } = this.d;
    if (!apply) throw new PublicationError('invalid', 'Publication writes need --apply. Without it only the preview runs.');
    if (!tmConfig.allowWrites) throw new PublicationError('writes-disabled', 'ADO_ALLOW_WRITES is not true; no publication write is possible.');
    const { plan, sha256 } = planner.readPlan(storyId, publicationId);
    const approval = planner.readApproval(storyId, publicationId);
    if (!approval) throw new PublicationError('unauthorized', `Publication ${publicationId} has not been approved. Review the plan and run sm1:publish approve.`);
    if (approval.planSha256 !== sha256) throw new PublicationError('stale', 'The plan file changed after it was approved; create and approve a new preview.');
    workspaces.authorize(approval.approvedBy, 'approve publications', { strict: true });
    if (plan.blockers.length) throw new PublicationError('blocked', `The plan has blockers: ${plan.blockers.map((b) => b.message).join(' | ')}`);
    const pending = pendingDecisions(plan);
    if (pending.length) throw new PublicationError('blocked', `The plan needs a decision: ${pending.join(' ')}`, { code: 'decision-required', decisions: pending });
    // The simplified policy (policy.ts) reports findings, content rules and a changed story as warnings of the plan.
    const simplified = policyOf(plan) === 'simplified';
    if (simplified && plan.cases.length === 0) throw new PublicationError('blocked', NOTHING_TO_PUBLISH, { code: 'nothing-to-publish' });
    if (tmConfig.planId !== plan.destination.planId || tmConfig.project.toLowerCase() !== plan.destination.project.toLowerCase()) {
      throw new PublicationError('invalid', `The plan targets ${plan.destination.project} plan ${plan.destination.planId}, but the configured plan is ${tmConfig.project} plan ${tmConfig.planId}.`);
    }
    // The run's selected destination: re-read from Azure DevOps (a changed plan name or suite path is refused), the
    // bound configuration must be exactly it, the plan must have been built against this very selection, and the
    // person must have typed the selected suite's ID.
    const selection = await this.d.adoTargets.verifyLive(storyId, plan.generationRunId);
    if (selection.content.planId !== tmConfig.planId || selection.content.planName !== tmConfig.expectedPlanName || selection.content.project.toLowerCase() !== tmConfig.project.toLowerCase() || selection.content.organization.toLowerCase() !== tmConfig.organization.toLowerCase()) {
      throw new PublicationError('invalid', 'The Azure DevOps configuration is not the one bound to the run\'s selected destination.');
    }
    if (plan.adoTarget && (plan.adoTarget.revision !== selection.revision || plan.adoTarget.contentSha256 !== selection.contentSha256)) {
      throw new PublicationError('stale', 'The publishing destination of this run changed after the plan was previewed. Create and approve a new preview.');
    }
    if (confirmSuiteId === undefined || !Number.isSafeInteger(confirmSuiteId) || confirmSuiteId !== selection.content.suiteId) {
      throw new PublicationError('invalid', 'The typed suite ID does not match the selected destination suite. Nothing was written.');
    }
    const ws = workspaces.require(storyId, plan.generationRunId);
    const problems = assertWorkspaceMatchesPlan(ws, plan);
    if (problems.length) throw new PublicationError('stale', `The approved case revisions changed: ${problems.join(' ')} Create a new preview.`, { problems });
    // The descriptions carry the assumption answers recorded in Review at preview time; a changed, added or cleared answer makes the preview
    // stale. This is an integrity check of the approved payload, so it applies under every publication policy.
    const bound = plan.cases.filter((pc) => pc.assumptionsSha256 !== undefined && ws.cases.find((c) => c.localCaseId === pc.localCaseId)?.state !== 'Published');
    if (bound.length) {
      let notesOf: ReturnType<typeof assumptionNotesReader>;
      try {
        const ctx = readAssumptionContext(this.d.config, workspaces, storyId, plan.generationRunId);
        notesOf = assumptionNotesReader(() => ctx);
      } catch (error) {
        throw new PublicationError('blocked', `The assumption answers recorded in Review cannot be read, so the planned descriptions cannot be checked: ${(error as Error).message}`);
      }
      const changed = bound.filter((pc) => assumptionNotesSha256(notesOf(pc.localCaseId, ws.cases.find((c) => c.localCaseId === pc.localCaseId)!.case.assumptionDependencies)) !== pc.assumptionsSha256).map((pc) => pc.localCaseId);
      if (changed.length) throw new PublicationError('stale', `Assumption answers recorded in Review changed after the preview for ${changed.join(', ')}, so the planned descriptions are out of date. Create and approve a new preview.`, { cases: changed });
    }
    if (!simplified) for (const f of blockingGlobalFindings(ws)) throw new PublicationError('blocked', `Global finding ${f.findingId} is unresolved.`);
    if (!simplified) for (const pc of plan.cases) for (const f of caseBlockingFindings(ws, pc.localCaseId)) {
      if (ws.cases.find((c) => c.localCaseId === pc.localCaseId)?.state !== 'Published') throw new PublicationError('blocked', `${pc.localCaseId} has unresolved major finding ${f.findingId}.`);
    }
    const evaluation = workspaces.evaluate(ws);
    if (!simplified) for (const pc of plan.cases) {
      const errors = (evaluation.caseIssues[pc.localCaseId] ?? []).filter((i) => i.severity === 'error');
      if (errors.length) throw new PublicationError('blocked', `${pc.localCaseId} no longer validates: ${errors.map((e) => e.message).join('; ')}`);
    }
    if (simplified) return { plan, planSha256: sha256, approval, selection };
    const story = await client.getWorkItemWithRelations(storyId);
    if (story.rev !== plan.story.liveRevision) {
      throw new PublicationError('stale', `Story ${storyId} changed since the preview (revision ${plan.story.liveRevision} -> ${story.rev}). Reassess the change and create a new preview.`);
    }
    return { plan, planSha256: sha256, approval, selection };
  }

  /** `confirmSuiteId` is the suite ID the person typed; it must be the run's selected suite. */
  async apply(input: { storyId: number; publicationId: string; apply: boolean; actor: string; confirmSuiteId: number; shouldStop?: () => boolean; onProgress?: (message: string) => void }): Promise<PublicationResults> {
    const { plan, planSha256, approval, selection } = await this.preflight(input.storyId, input.publicationId, input.apply, input.confirmSuiteId);
    const { tm, client, registry, workspaces, tmConfig } = this.d;
    const at = (): string => this.now().toISOString();
    const previous = this.readResults(input.storyId, input.publicationId);
    const results: PublicationResults = {
      schemaVersion: '1.0', publicationId: plan.publicationId, storyId: plan.storyId, generationRunId: plan.generationRunId, planSha256,
      attempts: [...(previous?.attempts ?? [])], status: 'failed',
      suite: previous?.suite ?? { id: plan.destination.suite?.id ?? null, path: plan.destination.suite?.path ?? null, created: false, status: plan.destination.mode === 'new' ? 'pending' : 'existing' },
      cases: [], securityFindings: [...(previous?.securityFindings ?? [])], errors: [], cancelled: false, updatedAt: at(),
    };
    const progress = (m: string): void => { input.onProgress?.(m); };
    // Cancellation is honoured only between write phases; a running write session always completes and is reconciled.
    const stopped = (phase: string): boolean => {
      if (results.cancelled) return true;
      if (!input.shouldStop?.()) { progress(phase); return false; }
      results.cancelled = true;
      results.errors.push(`Cancelled by the user before ${phase}. Operations already confirmed are kept and recorded; nothing was undone.`);
      return true;
    };
    const persist = (): void => { results.updatedAt = at(); writeJsonAtomic(this.resultsFile(plan.storyId, plan.publicationId), results); };
    const state = (status: OpState['status'], verified: boolean, detail: string): OpState => ({ status, at: at(), verified, detail, publicationId: plan.publicationId });

    // Live verification of the destination.
    await tm.verifyPlan();
    const hierarchy = await tm.getHierarchy();
    // Whatever the plan targets (an existing suite, or the parent of a new one) must lie inside the selected suite,
    // also for plans that were built before destinations were selected. Checked before any write.
    const planTarget = plan.destination.mode === 'existing' ? plan.destination.suite?.id : plan.destination.proposedSuite?.parentId;
    if (planTarget === undefined || !inSelectedScope(hierarchy, selection.content.suiteId, planTarget)) {
      throw new PublicationError('stale', `The plan's destination is not inside the selected suite ${selection.content.suiteId} (${selection.content.suitePath}). Nothing was written; create a new preview.`);
    }
    let suiteId: number | null = results.suite.id;
    let suitePath: string | null = results.suite.path;
    if (plan.destination.mode === 'existing') {
      const s = hierarchy.suites.find((x) => x.id === plan.destination.suite?.id);
      if (!s || !isStaticSuite(s.suiteType)) throw new PublicationError('stale', `Destination suite ${plan.destination.suite?.id} no longer exists as a static suite.`);
      suiteId = s.id; suitePath = s.path;
    } else if (stopped('creating the suite')) {
      results.attempts.push({ at: at(), actor: input.actor, mode: 'apply', status: 'failed' });
      persist();
      return results;
    } else {
      const proposed = plan.destination.proposedSuite!;
      if (!approval.approvedSuiteCreation) throw new PublicationError('unauthorized', 'Creating the new suite was not approved.');
      const r = await tm.createStaticSuite({ parent: proposed.parentId, name: proposed.name, configurationIds: plan.configurations.source === 'explicit' ? plan.configurations.ids : undefined }, { apply: true });
      await registry.recordSuite(plan.storyId, { publicationId: plan.publicationId, name: proposed.name, parentSuiteId: proposed.parentId, suiteId: r.suite?.id ?? null, path: r.suite?.path ?? null, status: r.status === 'created' ? 'created' : r.status === 'exists' ? 'exists' : r.status === 'unverified' ? 'unverified' : 'failed', at: at() });
      results.suite = { id: r.suite?.id ?? null, path: r.suite?.path ?? null, created: r.status === 'created' || results.suite.created, status: r.status };
      persist();
      if (!r.suite || (r.status !== 'created' && r.status !== 'exists')) {
        results.errors.push(`Suite creation ${r.status}: ${r.error?.message ?? 'not verified'}. No test case was created.`);
        results.attempts.push({ at: at(), actor: input.actor, mode: 'apply', status: 'failed' });
        persist();
        return results;
      }
      suiteId = r.suite.id; suitePath = r.suite.path;
    }

    const ws = workspaces.require(plan.storyId, plan.generationRunId);
    const entryFor = (pc: PlanCase): RegistryEntry => {
      const wc = ws.cases.find((c) => c.localCaseId === pc.localCaseId)!;
      return {
        publicationKey: pc.publicationKey, marker: pc.marker, storyId: plan.storyId, sourceRevision: plan.story.liveRevision, generationRunId: plan.generationRunId,
        localCaseId: pc.localCaseId, approvedRevision: wc.approval?.caseRevision ?? pc.caseRevision, contentHash: pc.contentHash, disposition: pc.disposition,
        adoTestCaseId: null, lastSyncedAdoRev: null, lastSyncedAt: null, planId: plan.destination.planId, rootSuiteId: plan.destination.rootSuiteId,
        suiteId, suitePath, configurationIds: plan.configurations.ids, testPointIds: [], ops: {}, status: 'in-progress', verification: 'pending',
        publicationIds: [plan.publicationId], createdAt: at(), updatedAt: at(),
      };
    };
    const upsert = (pc: PlanCase, update: (e: RegistryEntry) => void): Promise<RegistryEntry> => registry.upsert(plan.storyId, pc.publicationKey, () => entryFor(pc), (e) => {
      if (!e.publicationIds.includes(plan.publicationId)) e.publicationIds.push(plan.publicationId);
      e.suiteId = suiteId; e.suitePath = suitePath;
      update(e);
    });
    const caseResults = new Map<string, CaseResult>(plan.cases.map((pc) => [pc.localCaseId, {
      localCaseId: pc.localCaseId, action: pc.action, adoTestCaseIds: [...pc.adoTestCaseIds], outcome: 'failed', ops: {}, testPointIds: [], verification: 'pending', messages: [...pc.notes],
    }]));
    const sessionDir = (kind: string): string => {
      const base = within(this.d.planner.dir(plan.storyId, plan.publicationId), 'sessions');
      let n = 1;
      try { n = readdirSync(base).length + 1; } catch { /* first session */ }
      return within(base, `${String(n).padStart(3, '0')}-${kind}`);
    };
    const runOps = async (kind: string, ops: McpOperation[]): Promise<Map<string, McpOperationOutcome>> => {
      const out = new Map<string, McpOperationOutcome>();
      for (let i = 0; i < ops.length; i += this.d.config.publish.maxOpsPerSession) {
        const batch = ops.slice(i, i + this.d.config.publish.maxOpsPerSession);
        try {
          const r = await this.d.writer.execute(sessionDir(kind), batch);
          for (const o of r.outcomes) out.set(o.opId, o);
          if (r.unexpectedCalls.length) results.securityFindings.push(`${kind} session attempted unauthorized calls: ${r.unexpectedCalls.map((c) => c.tool).join(', ')} (denied).`);
          for (const dnl of r.guardDenials) results.securityFindings.push(`guard denied ${dnl.tool}: ${dnl.reason}`);
          if (r.failure) results.errors.push(`${kind} session: ${r.failure}`);
        } catch (error) {
          results.errors.push(`${kind} session could not run: ${(error as Error).message}`);
        }
        persist();
      }
      return out;
    };

    // Reconcile before writing: a marker or registry ID means the case already exists (resume safety).
    const reg = registry.read(plan.storyId);
    const createCases = plan.cases.filter((pc) => pc.action === 'create');
    const markerHits = await this.d.planner.findMarkers(createCases.map((pc) => pc.marker));
    const pendingCreates: PlanCase[] = [];
    for (const pc of createCases) {
      const cr = caseResults.get(pc.localCaseId)!;
      const known = reg.entries.find((e) => e.publicationKey === pc.publicationKey)?.adoTestCaseId ?? null;
      const hits = markerHits.get(pc.marker) ?? [];
      if (hits.length > 1) { cr.messages.push(`Several work items carry marker ${pc.marker} (${hits.join(', ')}); reconcile manually. Nothing was deleted.`); continue; }
      const id = known ?? hits[0] ?? null;
      if (id !== null) {
        cr.adoTestCaseIds = [id];
        cr.messages.push(`ADO ${id} already exists for this case (resumed); it is not created again.`);
        const e = await upsert(pc, (e) => { e.adoTestCaseId = id; e.ops.create = e.ops.create?.status === 'done' ? e.ops.create : state('done', false, 'reconciled by marker'); });
        cr.ops.create = e.ops.create;
      } else pendingCreates.push(pc);
    }

    // Create Test Cases through the guarded MCP session; mark pending first so a crash is recoverable.
    for (const pc of pendingCreates) await upsert(pc, (e) => { e.ops.create = state('pending', false, 'create requested'); });
    const createOps = pendingCreates.map((pc): McpOperation => ({ opId: `create-${pc.localCaseId}`, tool: pc.create!.tool, input: pc.create!.input, purpose: `Create Test Case ${pc.localCaseId}` }));
    const createOutcomes = createOps.length && !stopped('creating test cases') ? await runOps('create', createOps) : new Map<string, McpOperationOutcome>();
    const afterHits = pendingCreates.length ? await this.d.planner.findMarkers(pendingCreates.map((pc) => pc.marker)) : new Map<string, number[]>();
    for (const pc of pendingCreates) {
      const cr = caseResults.get(pc.localCaseId)!;
      const o = createOutcomes.get(`create-${pc.localCaseId}`);
      const hits = afterHits.get(pc.marker) ?? [];
      let op: OpState;
      if (hits.length === 1) { cr.adoTestCaseIds = [hits[0]]; op = state('done', false, `created ADO ${hits[0]}${o?.reportedWorkItemId && o.reportedWorkItemId !== hits[0] ? ` (tool reported ${o.reportedWorkItemId})` : ''}`); }
      else if (hits.length > 1) { cr.adoTestCaseIds = hits; op = state('failed', false, `several work items carry the marker: ${hits.join(', ')}; reconcile manually`); }
      else op = state('failed', false, o?.called ? (o.toolError ? `the tool reported an error: ${(o.resultText ?? '').slice(0, 300)}` : 'the tool call returned but no work item with the marker exists') : o && !o.allowed ? 'the call was not made or was denied' : 'the call was not made');
      cr.ops.create = op;
      await upsert(pc, (e) => { e.ops.create = op; if (hits.length === 1) e.adoTestCaseId = hits[0]; if (op.status === 'failed') e.status = 'failed'; });
    }

    // Extend: only separately approved targets, guarded by the revision observed in the preview.
    const extendCases = plan.cases.filter((pc) => pc.action === 'extend');
    const extendOps: McpOperation[] = [];
    for (const pc of extendCases) {
      const cr = caseResults.get(pc.localCaseId)!;
      const prior = reg.entries.find((e) => e.publicationKey === pc.publicationKey)?.ops.extend;
      if (prior?.status === 'done') { cr.ops.extend = prior; continue; }
      if (!approval.approvedExtendIds.includes(pc.extend!.adoTestCaseId)) {
        cr.outcome = 'skipped'; cr.ops.extend = state('skipped', false, 'modifying the existing case was not approved');
        await upsert(pc, (e) => { e.adoTestCaseId = pc.extend!.adoTestCaseId; e.ops.extend = cr.ops.extend; });
        continue;
      }
      const live = (await client.getWorkItemsBatch([pc.extend!.adoTestCaseId], ['System.Rev']))[0];
      if (!live || live.rev !== pc.extend!.adoRev) {
        cr.ops.extend = state('failed', false, `ADO ${pc.extend!.adoTestCaseId} changed since the preview (revision ${pc.extend!.adoRev} -> ${live?.rev ?? 'missing'}); not overwritten`);
        await upsert(pc, (e) => { e.adoTestCaseId = pc.extend!.adoTestCaseId; e.ops.extend = cr.ops.extend; e.status = 'failed'; });
        continue;
      }
      extendOps.push({ opId: `extend-${pc.localCaseId}`, tool: pc.extend!.tool, input: pc.extend!.input, purpose: `Replace the steps of existing Test Case ${pc.extend!.adoTestCaseId}` });
      await upsert(pc, (e) => { e.adoTestCaseId = pc.extend!.adoTestCaseId; e.ops.extend = state('pending', false, 'extend requested'); });
    }
    if (extendOps.length && !stopped('extending existing cases')) {
      await runOps('extend', extendOps);
      for (const op of extendOps) {
        const pc = plan.cases.find((c) => `extend-${c.localCaseId}` === op.opId)!;
        const cr = caseResults.get(pc.localCaseId)!;
        const w = (await client.getWorkItemsBatch([pc.extend!.adoTestCaseId], ['Microsoft.VSTS.TCM.Steps']))[0];
        const ok = Boolean(w) && (w.rev ?? 0) > pc.extend!.adoRev && stepsEqual(String(w.fields['Microsoft.VSTS.TCM.Steps'] ?? ''), pc.extend!.after);
        cr.ops.extend = state(ok ? 'done' : 'failed', ok, ok ? `steps replaced (revision ${w.rev})` : 'the steps were not replaced as approved (verified by reading back)');
        await upsert(pc, (e) => { e.ops.extend = cr.ops.extend; if (ok) { e.lastSyncedAdoRev = w.rev ?? null; e.lastSyncedAt = at(); } else e.status = 'failed'; });
      }
    } else if (extendOps.length) {
      for (const op of extendOps) {
        const pc = plan.cases.find((c) => `extend-${c.localCaseId}` === op.opId)!;
        const skipped = state('skipped', false, 'cancelled before this operation; the existing case was not modified');
        caseResults.get(pc.localCaseId)!.ops.extend = skipped;
        await upsert(pc, (e) => { e.ops.extend = skipped; });
      }
    }

    // Story links: required for new cases; for existing cases only when approved.
    const linkOps: McpOperation[] = [];
    const expectedRel = plan.conventions.relationship.rel;
    for (const pc of plan.cases) {
      const cr = caseResults.get(pc.localCaseId)!;
      if (cr.outcome === 'skipped' || cr.adoTestCaseIds.length === 0) continue;
      // No shortcut through the preview's story-side reading or an earlier publication's recorded link: it
      // may have been another link type, or the link may be gone. R.7B.4: the live check below reads both
      // ends; it decides, and it is idempotent on resume.
      const linkType = expectedRel ? MCP_LINK_TYPE[expectedRel] : undefined;
      // Cases SM1 created itself are linked as planned; human-authored cases need the separate link approval.
      const own = pc.action === 'create' || pc.action === 'adopt' || pc.action === 'already-published';
      const targets = pc.action === 'create' || pc.action === 'adopt' ? cr.adoTestCaseIds : pc.relationship.targets;
      for (const id of targets) {
        if (!linkType && policyOf(plan) === 'simplified') {
          // Simplified policy: published without a story link, reported as such and never as a created link.
          cr.ops.link = state('skipped', false, 'No link to the story was created: no story relationship convention is established.');
          continue;
        }
        if (!linkType) {
          cr.ops.link = pc.relationship.status === 'present' ? state('unverified', false, 'no verified relationship convention to check the link against') : state('failed', false, 'no verified relationship convention');
          continue;
        }
        const live = await this.linkState(id, plan.storyId, expectedRel!);
        if (live.state === 'verified') { cr.ops.link = state(pc.relationship.status === 'present' ? 'skipped' : 'done', true, `link present (${live.detail})`); continue; }
        // One end only, or an unreadable state: reported, never written over blindly and never recorded as linked.
        if (live.state === 'unresolved') { cr.ops.link = state('unverified', false, live.detail); continue; }
        if (!own && !approval.approvedReuseLinkIds.includes(id)) { cr.ops.link = state('skipped', false, `linking existing case ${id} to the story was not approved`); continue; }
        linkOps.push({ opId: `link-${pc.localCaseId}-${id}`, tool: LINK_TOOL, input: { action: 'link', id, linkToId: plan.storyId, linkType, project: tmConfig.project }, purpose: `Link Test Case ${id} to story ${plan.storyId} (${expectedRel})` });
      }
    }
    if (linkOps.length && !stopped('linking cases to the story')) {
      await runOps('link', linkOps);
      for (const op of linkOps) {
        const [, localCaseId, rawId] = /^link-(.+)-(\d+)$/.exec(op.opId)!;
        const cr = caseResults.get(localCaseId)!;
        // The write response is not evidence (R.7B.4: responses reported success without a new revision).
        const live = await this.linkState(Number(rawId), plan.storyId, expectedRel!);
        cr.ops.link = live.state === 'verified' ? state('done', true, `linked (${live.detail})`)
          : live.state === 'unresolved' ? state('unverified', false, live.detail)
            : state('failed', false, `the ${expectedRel} link to story ${plan.storyId} was not found on the case or the story when read back`);
      }
    }
    for (const pc of plan.cases) {
      const link = caseResults.get(pc.localCaseId)!.ops.link;
      if (link) await upsert(pc, (e) => { e.ops.link = link; });
    }

    // Suite assignment through the Milestone 3A service (idempotent; already-present cases are reported).
    const toAssign = plan.cases.filter((pc) => {
      const cr = caseResults.get(pc.localCaseId)!;
      return cr.outcome !== 'skipped' && cr.adoTestCaseIds.length > 0 && cr.ops.create?.status !== 'failed' && cr.ops.extend?.status !== 'failed';
    });
    const ids = [...new Set(toAssign.flatMap((pc) => caseResults.get(pc.localCaseId)!.adoTestCaseIds))];
    if (ids.length && suiteId !== null && !stopped('assigning cases to the suite')) {
      try {
        const r = await tm.addTestCases({ suite: suiteId, caseIds: ids, configurationIds: plan.configurations.source === 'explicit' ? plan.configurations.ids : undefined }, { apply: true });
        for (const pc of toAssign) {
          const cr = caseResults.get(pc.localCaseId)!;
          const rows = r.cases.filter((c) => cr.adoTestCaseIds.includes(c.id));
          const ok = rows.length === cr.adoTestCaseIds.length && rows.every((c) => c.status === 'added' || c.status === 'already-present');
          cr.ops.assign = state(ok ? 'done' : rows.some((c) => c.status === 'unverified') ? 'unverified' : 'failed', ok, rows.map((c) => `${c.id}: ${c.status}${c.reason ? ` (${c.reason})` : ''}`).join('; ') || 'not in result');
        }
        if (r.error) results.errors.push(`Suite assignment: ${r.error.message}`);
      } catch (error) {
        results.errors.push(`Suite assignment failed: ${client.redact((error as Error).message)}`);
        for (const pc of toAssign) caseResults.get(pc.localCaseId)!.ops.assign = state('failed', false, 'suite assignment request failed');
      }
    }

    // Test points and final verification through REST (reads only; also after a cancellation).
    progress('verifying through REST');
    for (const pc of plan.cases) {
      const cr = caseResults.get(pc.localCaseId)!;
      if (cr.outcome === 'skipped') { await upsert(pc, (e) => { e.ops.assign = cr.ops.assign ?? e.ops.assign; }); continue; }
      const messages: string[] = [];
      let verified = cr.adoTestCaseIds.length > 0;
      const points: number[] = [];
      for (const id of cr.adoTestCaseIds) {
        if (suiteId !== null && cr.ops.assign?.status === 'done') {
          try { points.push(...(await tm.getTestPoints({ suite: suiteId, caseId: id })).points.map((p) => p.pointId)); } catch (error) { messages.push(`test points of ${id} could not be read: ${client.redact((error as Error).message)}`); }
        }
        if (pc.action === 'create' || pc.action === 'adopt') {
          const problems = await this.verifyCreated(id, pc, plan, expectedRel);
          if (problems.length) { verified = false; messages.push(...problems.map((p) => `ADO ${id}: ${p}`)); }
        }
      }
      if (points.length === 0 && cr.ops.assign?.status === 'done') { verified = false; messages.push('no test point was found after assignment'); }
      cr.testPointIds = points;
      // R.7B.4: an unresolved link (one end only, or unreadable) is not success.
      // Simplified policy: an unresolved link is reported, but does not by itself fail a case that was created, assigned and verified.
      if (cr.ops.link?.status === 'unverified') { if (policyOf(plan) !== 'simplified') verified = false; messages.push(`story link unresolved: ${cr.ops.link.detail}`); }
      const opsOk = [cr.ops.create, cr.ops.extend, cr.ops.assign].every((o) => !o || o.status === 'done' || o.status === 'skipped')
        && cr.ops.assign?.status === 'done' && (!cr.ops.link || (cr.ops.link.status !== 'failed' && (cr.ops.link.status !== 'unverified' || policyOf(plan) === 'simplified')));
      cr.verification = verified ? 'verified' : 'unverified';
      cr.outcome = opsOk && verified ? 'published' : 'failed';
      cr.messages.push(...messages);
      const live = cr.adoTestCaseIds.length === 1 ? (await client.getWorkItemsBatch(cr.adoTestCaseIds, ['System.Rev']))[0] : undefined;
      await upsert(pc, (e) => {
        e.adoTestCaseId = cr.adoTestCaseIds.length === 1 ? cr.adoTestCaseIds[0] : e.adoTestCaseId;
        if (cr.ops.assign) e.ops.assign = cr.ops.assign;
        e.testPointIds = points;
        e.configurationIds = plan.configurations.ids;
        e.verification = cr.verification;
        e.status = cr.outcome === 'published' ? 'published' : 'failed';
        if (live?.rev !== undefined) { e.lastSyncedAdoRev = live.rev; e.lastSyncedAt = at(); }
      });
    }

    results.cases = [...caseResults.values()];
    const published = results.cases.filter((c) => c.outcome === 'published').length;
    const failed = results.cases.filter((c) => c.outcome === 'failed').length;
    results.status = failed === 0 && results.securityFindings.length === 0 ? 'complete' : published > 0 ? 'partial' : 'failed';
    results.attempts.push({ at: at(), actor: input.actor, mode: 'apply', status: results.status });
    persist();
    await workspaces.recordPublication(plan.storyId, plan.generationRunId, input.actor, results.cases.filter((c) => c.outcome !== 'skipped').map((c) => ({
      localCaseId: c.localCaseId, publicationId: plan.publicationId, adoTestCaseId: c.adoTestCaseIds.length === 1 ? c.adoTestCaseIds[0] : null,
      status: c.outcome === 'published' ? 'Published' as const : 'PublicationFailed' as const,
      detail: c.outcome === 'published' ? 'published and verified' : c.messages.concat(Object.values(c.ops).filter((o) => o && o.status !== 'done').map((o) => o!.detail)).join('; ').slice(0, 1000),
    })));
    return results;
  }

  /**
   * R.7B.4: the live state of one case-to-story link, read from both ends. It is verified only when the
   * case shows `rel` to exactly this story and the story shows the reciprocal relation to exactly this
   * case. One end only, an unknown reciprocal or a failed read is unresolved, never success. Links of
   * another type or direction, or to another work item, do not count.
   */
  private async linkState(caseId: number, storyId: number, rel: string): Promise<{ state: 'verified' | 'missing' | 'unresolved'; detail: string }> {
    const inverse = INVERSE_REL[rel];
    if (!inverse) return { state: 'unresolved', detail: `the reciprocal of ${rel} is unknown, so the link cannot be verified from both ends` };
    const has = (w: WorkItemModel, name: string, otherId: number): boolean => (w.relations ?? []).some((r) => r.rel === name && workItemIdFromUrl(r.url) === otherId);
    let caseSide: boolean;
    let storySide: boolean;
    try {
      caseSide = has(await this.d.client.getWorkItemWithRelations(caseId), rel, storyId);
      storySide = has(await this.d.client.getWorkItemWithRelations(storyId), inverse, caseId);
    } catch (error) {
      return { state: 'unresolved', detail: `the link between case ${caseId} and story ${storyId} could not be read: ${this.d.client.redact((error as Error).message)}` };
    }
    if (caseSide && storySide) return { state: 'verified', detail: `${rel}, verified on the case and on the story` };
    if (!caseSide && !storySide) return { state: 'missing', detail: `no ${rel} link between case ${caseId} and story ${storyId}` };
    return {
      state: 'unresolved',
      detail: caseSide
        ? `case ${caseId} shows ${rel} to story ${storyId}, but the story does not show the reciprocal ${inverse}; unresolved, not recorded as linked`
        : `story ${storyId} shows ${inverse} to case ${caseId}, but the case does not show ${rel}; unresolved, not recorded as linked`,
    };
  }

  /** Reads a created case back: type, title, marker, steps round-trip and the story relationship. */
  private async verifyCreated(id: number, pc: PlanCase, plan: PublicationPlan, rel: string | null): Promise<string[]> {
    const problems: string[] = [];
    let w: WorkItemModel;
    try { w = await this.d.client.getWorkItemWithRelations(id); } catch (error) { return [`could not be read back: ${this.d.client.redact((error as Error).message)}`]; }
    if (w.fields['System.WorkItemType'] !== 'Test Case') problems.push(`is a ${String(w.fields['System.WorkItemType'])}, not a Test Case`);
    if (ws1(String(w.fields['System.Title'] ?? '')) !== ws1(pc.title)) problems.push('title differs from the approved case');
    const tags = String(w.fields['System.Tags'] ?? '').split(';').map((t) => t.trim().toLowerCase());
    if (!tags.includes(pc.marker.toLowerCase())) problems.push(`marker tag ${pc.marker} is missing`);
    const ws = this.d.workspaces.require(plan.storyId, plan.generationRunId);
    const steps = ws.cases.find((c) => c.localCaseId === pc.localCaseId)?.case.steps ?? [];
    if (!stepsEqual(String(w.fields['Microsoft.VSTS.TCM.Steps'] ?? ''), steps)) problems.push('steps do not round-trip to the approved steps');
    if (rel && !(w.relations ?? []).some((r) => r.rel === rel && workItemIdFromUrl(r.url) === plan.storyId)) problems.push(`no ${rel} relation to story ${plan.storyId}`);
    return problems;
  }
}
