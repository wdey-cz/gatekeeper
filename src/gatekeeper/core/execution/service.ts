import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import type { GatekeeperConfig } from '../config';
import { buildSourcePack } from '../generate/sourcePack';
import type { RegistryStore } from '../publish/registry';
import type { LoadedRun } from '../publish/runs';
import {
  appendAudit, assertRunId, assertStoryId, fileSha256, hashOf, readAudit, readJsonIfExists, sha256, StaleRevisionError, StoreError, within, withLock,
  writeJsonAtomic, writeJsonExclusive, type AuditEntry,
} from '../publish/store';
import type { WorkingCase, Workspace, WorkspaceService } from '../publish/workspace';
import { runClaude, type ClaudeRunOutcome, type ClaudeRunRequest } from '../runtime/claude';
import { resolveClaudeExecutable } from '../runtime/executable';
import { knownAdoIds } from '../validation/testDesign';
import type { PlanResourceContext } from '../resources/schema';
import { ResourceError, ResourceService } from '../resources/service';
import { buildPlanContext, planContextProblem, planningResourceBlock, requireRunSnapshot, RESOURCE_SYSTEM_LINE, SnapshotError, type LibraryResolution } from '../resources/snapshot';
import { applicationKnowledge, browserLabel, checkRecordProject, environmentChoices, ProjectBindingError, ProjectError, projectEnvironment, promptProjectContext, readKnowledge, type ProjectContext } from '../../projects/context';
import {
  actionHash, assessDataProtection, buildEntry, CONFIRMABLE_SOURCES, currentBinding, entryHash, evaluatePlan, KIND_RISK, neverConfirmable, placeholderEntry, policyCurrent, staleReason, type BuildContext, type PlanEvaluation,
} from './derive';
import { automationInventory, AVAILABLE_CAPABILITIES, UNAVAILABLE_CAPABILITIES } from './knowledge';
import { executionPlanPrompt, executionPlanSystemPrompt } from './prompt';
import {
  ActionKind, Amendments, EntryDraft, EXECUTION_ENGINE, EXECUTION_ID, EXECUTION_PLAN_SCHEMA_VERSION, ExecutionApprovals, ExecutionEnvironment, ExecutionPlan, NOT_AUTHORIZED_BY_EXECUTION_APPROVAL,
  plannerJsonSchema, PlannerOutput, READ_ONLY_KINDS, type Amendment, type AmendmentProposal, type ApprovalRecord, type ExecutionPlanIssue, type PlanCaseEntry, type PlannedAction, type PlannerCase,
} from './schema';

/**
 * Milestone 4B.1: execution plans and their approvals. Plans are produced by an isolated, tool-less
 * Claude session from stored artifacts, validated and post-processed deterministically, and stored under
 * the selected generation run:
 *
 *   <storyId>/<runId>/executions/<executionId>/execution-plan.json        current plan (atomic writes)
 *   <storyId>/<runId>/executions/<executionId>/revisions/execution-plan.rNNNN.json   every revision, write-once
 *   <storyId>/<runId>/executions/<executionId>/execution-approvals.json   approvals and their history
 *   <storyId>/<runId>/executions/<executionId>/manifest.json              file hashes and planner sessions
 *   <storyId>/<runId>/executions/<executionId>/audit.jsonl                hash-chained audit log
 *   <storyId>/<runId>/executions/<executionId>/planner/session-NNN.json   planner sessions (output and runtime)
 *
 * The original run artifacts and the review workspace are only read. Nothing is executed, no application
 * data is changed and nothing is written to Azure DevOps.
 */

export type ExecutionErrorCode = 'not-found' | 'invalid-input' | 'invalid-state' | 'blocked' | 'unauthorized' | 'planner-failed';
export class ExecutionError extends StoreError {
  constructor(readonly code: ExecutionErrorCode, message: string, readonly details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'ExecutionError';
  }
}

export const newExecutionId = (now: Date = new Date()): string => `E${now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z')}-${randomBytes(3).toString('hex')}`;
export function assertExecutionId(id: string): void { if (!EXECUTION_ID.test(id)) throw new StoreError(`Invalid execution ID: ${id}`); }

const MIN_RATIONALE = 10;
const MAX_STATEMENT = 500;
const pad4 = (n: number): string => String(n).padStart(4, '0');

/** Readable errors for the two common mistakes in a hand-edited draft, before the strict schema check. */
function draftShapeProblem(draft: unknown): string | null {
  if (!draft || typeof draft !== 'object' || Array.isArray(draft)) return null;
  const raw = draft as Record<string, unknown>;
  const example = '"dataConfirmations": { "<test data name>": "<who prepared it and how it is known to be synthetic>" }';
  if ('dataConfirmations' in raw && (raw.dataConfirmations === null || typeof raw.dataConfirmations !== 'object' || Array.isArray(raw.dataConfirmations))) {
    return `"dataConfirmations" must be an object that maps each test data name to your statement, for example ${example}.`;
  }
  const names = Array.isArray(raw.requiredData) ? raw.requiredData.map((d) => (d && typeof d === 'object' ? (d as { name?: unknown }).name : undefined)).filter((n): n is string => typeof n === 'string') : [];
  const misplaced = names.filter((n) => Object.prototype.hasOwnProperty.call(raw, n));
  if (misplaced.length) return `Put confirmation statements inside "dataConfirmations", not at the top level of the entry (${misplaced.map((n) => `"${n}"`).join(', ')}): ${example}.`;
  return null;
}

export interface ExecutionDeps {
  now?: () => Date;
  run?: (request: ClaudeRunRequest) => Promise<ClaudeRunOutcome>;
  executable?: string;
  executablePrefixArgs?: readonly string[];
}

export interface ExecutionKey { storyId: number; runId: string; executionId: string }
interface Ctx extends ExecutionKey { actor: string; expectedPlanRevision: number }

export interface ExecutionView {
  plan: ExecutionPlan;
  planSha256: string;
  approvals: ExecutionApprovals;
  evaluation: PlanEvaluation;
  /** Per case: the editable draft (Edit plan entry) and the hashes an approval must name. */
  drafts: Record<string, EntryDraft>;
  hashes: Record<string, { entryHash: string; actions: Record<string, string> }>;
  manifest: Record<string, unknown> | null;
}

/** Approved test case revisions eligible for planning (approval matches the current content). */
export function eligibleCases(ws: Workspace): { eligible: WorkingCase[]; notIncluded: Array<{ localCaseId: string; state: string; reason: string }> } {
  const eligible: WorkingCase[] = [];
  const notIncluded: Array<{ localCaseId: string; state: string; reason: string }> = [];
  for (const c of ws.cases) {
    const approved = ['Approved', 'Published'].includes(c.state) && c.approval && c.approval.contentHash === c.contentHash && c.approval.caseRevision === c.revision;
    if (approved) eligible.push(c);
    else notIncluded.push({ localCaseId: c.localCaseId, state: c.state, reason: c.state === 'Excluded' ? 'excluded from review' : 'not an approved test case revision' });
  }
  return { eligible, notIncluded };
}

export class ExecutionPlanService {
  private readonly now: () => Date;
  constructor(private readonly config: GatekeeperConfig, private readonly workspaces: WorkspaceService, private readonly registry: RegistryStore, private readonly deps: ExecutionDeps = {}) {
    this.now = deps.now ?? (() => new Date());
  }

  /** Milestone R.4: the project of this service (from its configuration); every plan it reads or writes belongs to it. */
  private get project(): ProjectContext { return this.config.project; }

  private parseEnvironment(raw: string): ExecutionEnvironment {
    try { return projectEnvironment(this.project, raw); } catch (error) { if (error instanceof ProjectError) throw new ExecutionError('invalid-input', error.message); throw error; }
  }

  root(storyId: number, runId: string): string { assertStoryId(storyId); assertRunId(runId); return within(this.config.artifactRoot, String(storyId), runId, 'executions'); }
  dir(k: ExecutionKey): string { assertExecutionId(k.executionId); return within(this.root(k.storyId, k.runId), k.executionId); }
  private file(k: ExecutionKey, name: string): string { return within(this.dir(k), name); }

  // ---------------------------------------------------------------- reading

  list(storyId: number, runId: string) {
    const root = this.root(storyId, runId);
    if (!existsSync(root)) return [];
    return readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory() && EXECUTION_ID.test(d.name)).map((d) => {
      const k = { storyId, runId, executionId: d.name };
      const plan = readJsonIfExists<Record<string, any>>(this.file(k, 'execution-plan.json'));
      const approvals = readJsonIfExists<Record<string, any>>(this.file(k, 'execution-approvals.json'));
      return {
        executionId: d.name, createdAt: plan?.createdAt ?? null, createdBy: plan?.createdBy ?? null, revision: plan?.revision ?? null, environment: plan?.environment ?? null,
        cases: Array.isArray(plan?.cases) ? plan!.cases.length : 0,
        activeApprovals: Array.isArray(approvals?.records) ? approvals!.records.filter((r: { state: string }) => r.state === 'active').length : 0,
      };
    }).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  }

  private readRaw(k: ExecutionKey): { plan: ExecutionPlan; approvals: ExecutionApprovals } {
    const raw = readJsonIfExists(this.file(k, 'execution-plan.json'));
    if (!raw) throw new ExecutionError('not-found', `Execution plan ${k.executionId} does not exist for story ${k.storyId} run ${k.runId}.`);
    const plan = ExecutionPlan.parse(raw);
    // Milestone R.4: a plan of another project, or an untagged plan outside the SM1 namespace, is never read.
    try { checkRecordProject(this.project, plan.project, `Execution plan ${k.executionId}`); } catch (error) { if (error instanceof ProjectBindingError) throw new ExecutionError('invalid-state', error.message); throw error; }
    const approvals = ExecutionApprovals.parse(readJsonIfExists(this.file(k, 'execution-approvals.json')) ?? { schemaVersion: EXECUTION_PLAN_SCHEMA_VERSION, executionId: k.executionId, updatedAt: plan.createdAt, records: [], history: [] });
    return { plan, approvals };
  }

  read(k: ExecutionKey): ExecutionView {
    const { plan, approvals } = this.readRaw(k);
    const ws = this.workspaces.read(k.storyId, k.runId);
    return this.view(k, plan, approvals, ws);
  }

  private view(k: ExecutionKey, plan: ExecutionPlan, approvals: ExecutionApprovals, ws: Workspace | null): ExecutionView {
    return {
      plan, planSha256: hashOf(plan), approvals, evaluation: evaluatePlan(plan, approvals, ws, this.project.policy),
      drafts: Object.fromEntries(plan.cases.map((e) => [e.localCaseId, draftOf(e)])),
      hashes: Object.fromEntries(plan.cases.map((e) => [e.localCaseId, { entryHash: entryHash(e), actions: Object.fromEntries(e.actions.map((a) => [a.actionId, actionHash(a)])) }])),
      manifest: readJsonIfExists(this.file(k, 'manifest.json')),
    };
  }

  audit(k: ExecutionKey): { entries: AuditEntry[]; chainValid: boolean } { return readAudit(this.file(k, 'audit.jsonl')); }

  /** What the Execute tab shows before planning: approved cases, their ADO mappings and the environment. */
  context(storyId: number, runId: string) {
    const ws = this.workspaces.read(storyId, runId);
    if (!ws) return { workspace: false, eligible: [], notIncluded: [], environments: environmentChoices(this.project), browserChannel: this.project.browserChannel };
    const run = this.workspaces.loadRun(storyId, runId);
    const { eligible, notIncluded } = eligibleCases(ws);
    return {
      workspace: true, workspaceRevision: ws.revision,
      eligible: eligible.map((c) => ({ localCaseId: c.localCaseId, title: c.case.title, revision: c.revision, state: c.state, product: c.case.product, approvedBy: c.approval?.by ?? null, ado: this.adoMapping(run, c) })),
      notIncluded, environments: environmentChoices(this.project), browserChannel: this.project.browserChannel,
    };
  }

  private adoMapping(run: LoadedRun, c: WorkingCase): PlanCaseEntry['ado'] {
    const e = this.registry.read(run.storyId).entries.find((x) => x.generationRunId === run.runId && x.localCaseId === c.localCaseId && x.adoTestCaseId !== null);
    if (e) return { testCaseIds: [e.adoTestCaseId!], testPointIds: e.testPointIds, suiteId: e.suiteId, suitePath: e.suitePath, source: `ado-registry (${e.status}, ${e.verification})` };
    if (c.case.disposition !== 'new' && c.case.existingTestCaseIds.length) {
      const cov = run.dossier.existingCoverage.filter((x) => c.case.existingTestCaseIds.includes(x.testCaseId));
      const suite = cov.flatMap((x) => x.suites)[0];
      return { testCaseIds: c.case.existingTestCaseIds, testPointIds: [...new Set(cov.flatMap((x) => x.suites.flatMap((s) => s.testPointIds)))], suiteId: suite?.suiteId ?? null, suitePath: null, source: `existing test case (${c.case.disposition}, from the dossier)` };
    }
    return { testCaseIds: [], testPointIds: [], suiteId: null, suitePath: null, source: 'not published' };
  }

  // ---------------------------------------------------------------- planning (Claude)

  /**
   * R.8B-B1: the resource context of a new plan: the generation run's frozen design evidence plus the
   * accepted, selected planning resources now. Resolved once; the plan keeps it for its lifetime.
   */
  private planResources(run: LoadedRun, cases: WorkingCase[], library?: LibraryResolution): PlanResourceContext | null {
    try {
      const inherited = requireRunSnapshot(this.config.artifactRoot, run.storyId, run.runId);
      const v1 = new ResourceService(this.config).resolve(run.storyId, ['execution-planning']);
      // Stage 4: library and run-only resources the caller asked for (already resolved and checked) join the V1 planning
      // resources. Large documents are chosen against the text of the cases being planned.
      const additional = library
        ? { collectionRevision: v1.collectionRevision, entries: [...v1.entries, ...library.entries], excluded: [...v1.excluded, ...library.excluded], libraryCollectionRevision: library.collectionRevision }
        : v1;
      return buildPlanContext(inherited, additional, library ? cases.map((c) => JSON.stringify(c.case)).join('\n') : undefined);
    } catch (error) {
      if (error instanceof SnapshotError || error instanceof ResourceError) throw new ExecutionError('invalid-state', error.message);
      throw error;
    }
  }

  private async planSession(run: LoadedRun, ws: Workspace, cases: WorkingCase[], environment: ExecutionEnvironment, signal?: AbortSignal, currentEntry?: unknown, onProgress?: ClaudeRunRequest['onProgress'], resources: PlanResourceContext | null = null) {
    const ex = this.config.execution;
    if (!existsSync(ex.playwrightDocPath)) throw new ExecutionError('invalid-state', `${path.relative(this.config.repoRoot, ex.playwrightDocPath)} is missing; execution planning needs the observed discovery results (Milestone 4A).`);
    const project = this.project;
    // Milestone R.8C: the execution knowledge is read like analysis knowledge, verified against the size and SHA-256
    // recorded when the project context was loaded. A changed, replaced or unregistered file is refused, never used.
    const registered = project.knowledge.execution.find((k) => path.resolve(k.absolute) === path.resolve(ex.playwrightDocPath));
    if (!registered) throw new ExecutionError('invalid-state', `${path.relative(this.config.repoRoot, ex.playwrightDocPath)} is not a registered execution knowledge file of project ${project.id}; execution planning uses only hash-verified project knowledge.`);
    let doc: string;
    try { doc = readKnowledge(registered); } catch (error) { if (error instanceof ProjectError) throw new ExecutionError('invalid-state', `${error.message} Execution planning was not started.`); throw error; }
    const g = this.config.generation;
    const inventory = automationInventory(this.config.repoRoot, { ...project.automation, ...(project.legacyNamespace ? {} : { urlSettingsHint: [...new Set(project.applications.flatMap((a) => Object.values(a.urlSettings)))].join(', ') }) });
    const pack = buildSourcePack(run.dossier, run.analysis, { maxFieldChars: g.maxFieldChars, maxPackChars: g.maxPackChars });
    const blocks = {
      context: { storyId: run.storyId, generationRunId: run.runId, environment, browser: browserLabel(project.browserChannel), storyRevision: ws.source.rootRevision, reassessedRevision: ws.storyReassessment?.toRevision ?? null },
      sourcePack: pack,
      approvedCases: cases.map((c) => ({ localCaseId: c.localCaseId, revision: c.revision, state: c.state, case: c.case })),
      adoMappings: cases.map((c) => ({ localCaseId: c.localCaseId, ...this.adoMapping(run, c) })),
      playwrightReference: doc,
      automationInventory: inventory,
      capabilities: { available: AVAILABLE_CAPABILITIES, unavailable: UNAVAILABLE_CAPABILITIES, actionKinds: ActionKind.options },
      applicationKnowledge: applicationKnowledge(project),
      currentEntry,
      project: promptProjectContext(project, 'planning'),
      ...(resources ? { supplementaryResources: planningResourceBlock(resources) } : {}),
    };
    const ids = cases.map((c) => c.localCaseId);
    const outcome = await (this.deps.run ?? runClaude)({
      executable: this.deps.executable ?? resolveClaudeExecutable(this.config.claudePath),
      executablePrefixArgs: this.deps.executablePrefixArgs,
      cwd: this.config.repoRoot,
      prompt: executionPlanPrompt(ex.planSkillPath, run.storyId, blocks),
      appendSystemPrompt: executionPlanSystemPrompt(run.storyId, run.runId, environment, ids, browserLabel(project.browserChannel), project.displayName) + (resources ? `\n${RESOURCE_SYSTEM_LINE}` : ''),
      jsonSchema: plannerJsonSchema(),
      model: this.config.model,
      timeoutMs: this.config.timeoutMs,
      maxBudgetUsd: g.generateBudgetUsd,
      maxMcpOutputTokens: this.config.maxMcpOutputTokens,
      // Isolated: no tools, no MCP servers (no browser tools, no ADO tools), only StructuredOutput.
      toolProfile: 'none',
      maxOutputTokens: g.maxOutputTokens,
      session: { stage: 'ExecutionPlanning', storyId: run.storyId, runId: run.runId, toolProfile: 'none' },
      signal,
      onProgress,
    });
    const inputs = {
      sourcePackSha256: hashOf(pack), approvedCasesSha256: hashOf(blocks.approvedCases), adoMappingsSha256: hashOf(blocks.adoMappings),
      playwrightDocSha256: sha256(doc), automationInventorySha256: hashOf(inventory), skillSha256: fileSha256(ex.planSkillPath),
      // R.8B-B1: only plans with supplementary resources record this input (earlier plans keep their six keys).
      ...(resources ? { supplementaryResourcesSha256: resources.digest } : {}),
    };
    if (!outcome.ok) return { outcome, output: null, issues: [`Planner session failed: ${outcome.failure?.kind ?? 'unknown'}: ${outcome.failure?.message ?? ''}`], inputs };
    const parsed = PlannerOutput.safeParse(outcome.result?.structuredOutput);
    if (!parsed.success) return { outcome, output: null, issues: parsed.error.issues.slice(0, 20).map((i) => `${i.path.join('.')}: ${i.message}`), inputs };
    const o = parsed.data;
    const issues: string[] = [];
    if (o.storyId !== run.storyId) issues.push(`storyId ${o.storyId} is not ${run.storyId}`);
    if (o.generationRunId !== run.runId) issues.push(`generationRunId ${o.generationRunId} is not ${run.runId}`);
    if (o.environment !== environment) issues.push(`environment ${o.environment} is not ${environment}`);
    return { outcome, output: issues.length ? null : o, issues, inputs };
  }

  private buildContext(run: LoadedRun, wc: WorkingCase, prior: PlanCaseEntry | null, origin: PlanCaseEntry['origin'], actor: string, at: string, knownCaseIds: Set<string>, human: boolean, environment: ExecutionEnvironment): BuildContext {
    const reg = this.registry.read(run.storyId);
    const knownIds = knownAdoIds(run.dossier);
    for (const e of reg.entries) { if (e.adoTestCaseId) knownIds.add(String(e.adoTestCaseId)); e.testPointIds.forEach((p) => knownIds.add(String(p))); if (e.suiteId) knownIds.add(String(e.suiteId)); }
    return { wc, ado: this.adoMapping(run, wc), prior, origin, actor, at, knownCaseIds, knownIds, allowTicketValues: this.config.generation.allowTicketValues, human, environment, project: this.project };
  }

  private dataPolicy(environment: ExecutionEnvironment, actor: string, at: string): NonNullable<ExecutionPlan['dataPolicy']> {
    const pol = this.project.policy;
    return { version: pol.dataPolicy.version, confirmation: pol.dataPolicy.confirmation, environment, environmentLiveValidated: this.project.environmentPolicy[environment]?.liveValidated ?? false, assessedAt: at, assessedBy: actor };
  }

  /**
   * Generates a new execution plan (new execution ID) from the approved test case revisions of one run.
   * Previous plans are kept untouched. Every case and action starts Pending.
   */
  /** The checks generate() makes before starting a planning session (environment, workspace, eligible selection); callers can run them up front. */
  preflight(input: { storyId: number; runId: string; environment: string; caseIds?: string[] }) {
    const environment = this.parseEnvironment(input.environment);
    const ws = this.workspaces.require(input.storyId, input.runId);
    const { eligible, notIncluded } = eligibleCases(ws);
    let selected = eligible;
    if (input.caseIds?.length) {
      const unknown = input.caseIds.filter((id) => !eligible.some((c) => c.localCaseId === id));
      if (unknown.length) throw new ExecutionError('invalid-input', `Only approved test case revisions can be planned; not eligible: ${unknown.join(', ')}.`);
      selected = eligible.filter((c) => input.caseIds!.includes(c.localCaseId));
      for (const c of eligible) if (!selected.includes(c)) notIncluded.push({ localCaseId: c.localCaseId, state: c.state, reason: 'not selected for this plan' });
    }
    if (selected.length === 0) throw new ExecutionError('invalid-state', 'No approved test case revision is available to plan. Approve cases in Review & Approval first.');
    return { environment, ws, selected, notIncluded };
  }

  async generate(input: { storyId: number; runId: string; environment: string; caseIds?: string[]; actor: string; signal?: AbortSignal; onProgress?: ClaudeRunRequest['onProgress']; libraryResources?: LibraryResolution }): Promise<{ executionId: string; plan: ExecutionPlan; outcome: ClaudeRunOutcome }> {
    const { environment, ws, selected, notIncluded } = this.preflight(input);
    const run = this.workspaces.loadRun(input.storyId, input.runId);
    const resourceContext = this.planResources(run, selected, input.libraryResources);
    const session = await this.planSession(run, ws, selected, environment, input.signal, undefined, input.onProgress, resourceContext);
    if (!session.output) throw new ExecutionError('planner-failed', `The execution planner did not return a valid plan: ${session.issues.join(' | ')}`, { failure: session.outcome.failure?.kind ?? null });

    const at = this.now().toISOString();
    const executionId = newExecutionId(this.now());
    const k = { storyId: input.storyId, runId: input.runId, executionId };
    const known = new Set(selected.map((c) => c.localCaseId));
    const issues: ExecutionPlanIssue[] = [];
    const seen = new Set<string>();
    for (const pc of session.output.cases) {
      if (!known.has(pc.localCaseId)) issues.push({ severity: 'warning', localCaseId: null, path: 'cases', message: `The planner returned ${pc.localCaseId}, which was not selected; it was ignored.` });
      else if (seen.has(pc.localCaseId)) issues.push({ severity: 'warning', localCaseId: pc.localCaseId, path: 'cases', message: `The planner returned ${pc.localCaseId} more than once; the first entry was kept.` });
      seen.add(pc.localCaseId);
    }
    const cases = selected.map((wc) => {
      const pc = session.output!.cases.find((x) => x.localCaseId === wc.localCaseId);
      const ctx = this.buildContext(run, wc, null, 'planner', input.actor, at, known, false, environment);
      const r = pc ? buildEntry(pc, ctx) : placeholderEntry(ctx, 'The planner returned no plan for this case; regenerate this entry.');
      issues.push(...r.issues);
      return r.entry;
    });
    const plan: ExecutionPlan = {
      schemaVersion: EXECUTION_PLAN_SCHEMA_VERSION, project: this.project.id, executionId, revision: 1, createdAt: at, createdBy: input.actor, updatedAt: at, storyId: input.storyId,
      sourceRevision: { analysed: ws.source.rootRevision, reassessed: ws.storyReassessment?.toRevision ?? null }, generationRunId: input.runId, workspaceRevision: ws.revision,
      environment, browserChannel: this.project.browserChannel as ExecutionPlan['browserChannel'], dataPolicy: this.dataPolicy(environment, input.actor, at),
      planner: {
        session: 'tool-less Claude CLI session (no browser, no ADO, no files)', model: session.outcome.init?.model ?? null, costUsd: session.outcome.result?.totalCostUsd ?? null,
        skill: path.relative(this.config.repoRoot, this.config.execution.planSkillPath).split(path.sep).join('/'), skillSha256: session.inputs.skillSha256, inputs: session.inputs,
      },
      cases, notIncluded, notes: session.output.notes, issues,
      scope: {
        executionEngine: EXECUTION_ENGINE,
        approvalsAuthorize: 'browser execution of the approved case revisions in this environment only',
        approvalsDoNotAuthorize: [...NOT_AUTHORIZED_BY_EXECUTION_APPROVAL],
      },
      ...(resourceContext ? { resourceContext } : {}),
    };
    const approvals: ExecutionApprovals = { schemaVersion: EXECUTION_PLAN_SCHEMA_VERSION, executionId, updatedAt: at, records: [], history: [] };
    await withLock(this.dir(k), () => {
      if (existsSync(this.file(k, 'execution-plan.json'))) throw new ExecutionError('invalid-state', `Execution ${executionId} already exists.`);
      this.recordSession(k, 1, 'initial', selected.map((c) => c.localCaseId), session.outcome, session.output, session.issues);
      this.persist(k, plan, approvals, ws, input.actor, 'execution-plan-created', { cases: cases.length, environment, notIncluded: notIncluded.length, issues: issues.length }, true);
    });
    return { executionId, plan: this.readRaw(k).plan, outcome: session.outcome };
  }

  /** Re-plans one entry from the current approved test case revision (a new plan revision; its approvals are invalidated). */
  async regenerateEntry(c: Ctx & { localCaseId: string; signal?: AbortSignal; onProgress?: ClaudeRunRequest['onProgress'] }): Promise<ExecutionView> {
    const { plan } = this.readRaw(c);
    if (plan.revision !== c.expectedPlanRevision) throw stale(c.expectedPlanRevision, plan.revision);
    const prior = this.entry(plan, c.localCaseId);
    if (prior.excluded) throw new ExecutionError('invalid-state', `${c.localCaseId} is excluded; restore it before regenerating.`);
    const ws = this.workspaces.require(c.storyId, c.runId);
    const wc = eligibleCases(ws).eligible.find((x) => x.localCaseId === c.localCaseId);
    if (!wc) throw new ExecutionError('invalid-state', `${c.localCaseId} is no longer an approved test case revision; it cannot be planned.`);
    const run = this.workspaces.loadRun(c.storyId, c.runId);
    // R.8B-B1: regeneration reuses the plan's frozen resource context (verified), never the current collection.
    const problem = plan.resourceContext ? planContextProblem(plan.resourceContext) : null;
    if (problem) throw new ExecutionError('invalid-state', `${problem} Create a new plan instead.`);
    const session = await this.planSession(run, ws, [wc], plan.environment, c.signal, draftOf(prior), c.onProgress, plan.resourceContext ?? null);
    const pc = session.output?.cases.find((x) => x.localCaseId === c.localCaseId) ?? null;
    if (!pc) throw new ExecutionError('planner-failed', `The execution planner did not return a valid entry for ${c.localCaseId}: ${session.issues.join(' | ') || 'no entry returned'}`);
    return this.mutate(c, 'entry-regenerated', (p, _a, at) => {
      const ctx = this.buildContext(run, wc, prior, 'regenerated', c.actor, at, new Set(p.cases.map((x) => x.localCaseId)), false, p.environment);
      const r = buildEntry(pc, ctx);
      this.replaceEntry(p, r.entry, r.issues);
      const n = this.sessionCount(c) + 1;
      this.recordSession(c, n, 'regenerate', [c.localCaseId], session.outcome, session.output, session.issues);
      return { localCaseId: c.localCaseId, entryRevision: r.entry.revision, testCaseRevision: wc.revision, session: n };
    });
  }

  // ---------------------------------------------------------------- human edits

  /** Saves an edited plan entry (validated and re-derived like planner output). Its approvals are invalidated. */
  async editEntry(c: Ctx & { localCaseId: string; expectedEntryRevision: number; draft: unknown }): Promise<ExecutionView> {
    const shape = draftShapeProblem(c.draft);
    if (shape) throw new ExecutionError('invalid-input', shape);
    const parsed = EntryDraft.safeParse(c.draft);
    if (!parsed.success) throw new ExecutionError('invalid-input', `The edited entry does not match the plan schema: ${parsed.error.issues.slice(0, 10).map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
    if (parsed.data.localCaseId !== c.localCaseId) throw new ExecutionError('invalid-input', 'The case ID of an entry cannot be changed.');
    return this.mutate(c, 'entry-edited', (plan, _a, at, ws) => {
      const prior = this.entry(plan, c.localCaseId);
      if (prior.revision !== c.expectedEntryRevision) throw stale(c.expectedEntryRevision, prior.revision);
      const wc = this.currentCase(prior, ws);
      const run = this.workspaces.loadRun(c.storyId, c.runId);
      const r = buildEntry(parsed.data, this.buildContext(run, wc, prior, 'edited', c.actor, at, new Set(plan.cases.map((x) => x.localCaseId)), true, plan.environment));
      const confirmErrors = r.issues.filter((i) => i.severity === 'error' && /confirmation statement/.test(i.message));
      if (confirmErrors.length) throw new ExecutionError('invalid-input', confirmErrors.map((i) => i.message).join(' '));
      // Confirming supplied or proposed data as synthetic clears a data-protection control: authorized reviewers only.
      const fresh = r.entry.requiredData.filter((d) => d.confirmation?.at === at);
      if (fresh.length) {
        this.workspaces.authorize(c.actor, 'confirm test data as synthetic', { strict: true });
        const refused = fresh.filter((d) => neverConfirmable(d));
        if (refused.length) throw new ExecutionError('invalid-input', `${refused.map((d) => `"${d.name}"`).join(', ')} is employee or authentication information, which can never be confirmed as synthetic test data.`);
      }
      if (entryHash(r.entry) === entryHash(prior)) throw new ExecutionError('invalid-input', `No change: the entry for ${c.localCaseId} is identical.`);
      this.replaceEntry(plan, r.entry, r.issues);
      return { localCaseId: c.localCaseId, entryRevision: r.entry.revision, errors: r.issues.filter((i) => i.severity === 'error').length, confirmedData: r.entry.requiredData.filter((d) => d.confirmation?.at === at).map((d) => d.name) };
    });
  }

  /** Records a human classification of an action (required for Unknown or contradictory classifications). */
  async assessAction(c: Ctx & { localCaseId: string; actionId: string; kind: string; rationale: string }): Promise<ExecutionView> {
    const kind = ActionKind.parse(c.kind);
    if (kind === 'Unknown') throw new ExecutionError('invalid-input', 'An assessment must choose a known action kind; Unknown cannot be approved.');
    const rationale = c.rationale.trim();
    if (rationale.length < MIN_RATIONALE) throw new ExecutionError('invalid-input', `Explain the assessment in at least ${MIN_RATIONALE} characters.`);
    return this.mutate(c, 'action-assessed', (plan, _a, at, ws) => {
      const prior = this.entry(plan, c.localCaseId);
      const action = prior.actions.find((a) => a.actionId === c.actionId);
      if (!action) throw new ExecutionError('not-found', `Action ${c.actionId} is not in ${c.localCaseId}.`);
      const wc = this.currentCase(prior, ws);
      const draft = draftOf(prior);
      const d = draft.actions.find((a) => a.actionId === c.actionId)!;
      d.kind = kind;
      d.persistentWrite = kind === 'Create' || kind === 'Update' || kind === 'StateChange' || kind === 'Delete';
      const run = this.workspaces.loadRun(c.storyId, c.runId);
      const r = buildEntry(draft, this.buildContext(run, wc, prior, 'assessed', c.actor, at, new Set(plan.cases.map((x) => x.localCaseId)), true, plan.environment));
      const assessed = r.entry.actions.find((a) => a.actionId === c.actionId)!;
      assessed.assessment = { by: c.actor, at, rationale, previousKind: action.kind };
      assessed.needsAssessment = false;
      this.replaceEntry(plan, r.entry, r.issues);
      return { localCaseId: c.localCaseId, actionId: c.actionId, from: action.kind, to: kind, rationale };
    });
  }

  async excludeCase(c: Ctx & { localCaseId: string; reason: string }): Promise<ExecutionView> {
    const reason = c.reason.trim();
    if (reason.length < MIN_RATIONALE) throw new ExecutionError('invalid-input', `Give a reason of at least ${MIN_RATIONALE} characters for excluding a case.`);
    return this.mutate(c, 'case-excluded', (plan, approvals, at) => {
      const e = this.entry(plan, c.localCaseId);
      if (e.excluded) throw new ExecutionError('invalid-state', `${c.localCaseId} is already excluded.`);
      e.excluded = { reason, by: c.actor, at };
      for (const r of approvals.records) if (r.state === 'active' && r.localCaseId === c.localCaseId) this.end(approvals, r, 'revoked', c.actor, at, `case excluded: ${reason}`, plan.revision);
      return { localCaseId: c.localCaseId, reason };
    });
  }

  async restoreCase(c: Ctx & { localCaseId: string }): Promise<ExecutionView> {
    return this.mutate(c, 'case-restored', (plan) => {
      const e = this.entry(plan, c.localCaseId);
      if (!e.excluded) throw new ExecutionError('invalid-state', `${c.localCaseId} is not excluded.`);
      e.excluded = null;
      return { localCaseId: c.localCaseId };
    });
  }

  // ---------------------------------------------------------------- data policy (Milestone 4B.2)

  /**
   * Re-assesses every entry's data scope under the current data policy (owner-confirmed synthetic data in
   * Devtest and QAstage). A new plan revision: entries whose assessment changes get a new entry revision,
   * and approvals given under the earlier policy are invalidated (with the reason). Nothing is approved:
   * cases that were blocked only by the earlier patient-data assumption become Pending, not Approved.
   */
  async reassessDataPolicy(c: Ctx): Promise<ExecutionView> {
    this.workspaces.authorize(c.actor, 'reassess the data policy of an execution plan');
    return this.mutate(c, 'data-policy-reassessed', (plan, _a, at, ws) => {
      if (policyCurrent(plan, this.project.policy)) throw new ExecutionError('invalid-state', `Execution ${plan.executionId} was already assessed under data policy ${this.project.policy.dataPolicy.version}.`);
      const before = plan.dataPolicy?.version ?? 'before version 2';
      const changes: Array<{ localCaseId: string; before: string; after: string; entryRevision: number }> = [];
      for (const e of plan.cases) {
        const product = ws.cases.find((x) => x.localCaseId === e.localCaseId)?.case.product ?? null;
        const next = assessDataProtection(e, product, plan.environment, this.config.generation.allowTicketValues, this.project);
        if (hashOf(next) === hashOf(e.dataProtection)) continue;
        changes.push({ localCaseId: e.localCaseId, before: e.dataProtection.status, after: next.status, entryRevision: e.revision + 1 });
        Object.assign(e, { dataProtection: next, revision: e.revision + 1, origin: 'reassessed', updatedAt: at, updatedBy: c.actor });
      }
      plan.dataPolicy = this.dataPolicy(plan.environment, c.actor, at);
      if (plan.scope.executionEngine !== EXECUTION_ENGINE) plan.scope.executionEngine = EXECUTION_ENGINE;
      return { from: before, to: this.project.policy.dataPolicy.version, environment: plan.environment, changes, note: 'Approvals given under the earlier policy are invalidated; nothing was approved automatically.' };
    });
  }

  /**
   * An authorized reviewer confirms one named item of supplied or proposed test data as synthetic, with a
   * statement, in every (or every selected) entry of the plan that lists it unconfirmed. One plan revision.
   * Each changed entry is re-derived like a human edit: its data protection is recomputed and its approvals
   * are invalidated. Nothing is approved. Credentials, employee information, ticket values and application
   * records are never confirmable, and an entry whose test case is stale is skipped.
   */
  async confirmData(c: Ctx & { name: string; statement: string; localCaseIds?: string[] }): Promise<{ view: ExecutionView; confirmed: Array<{ localCaseId: string; entryRevision: number; dataProtection: string }>; skipped: Array<{ localCaseId: string; reason: string }> }> {
    this.workspaces.authorize(c.actor, 'confirm test data as synthetic', { strict: true });
    const name = c.name.trim();
    const statement = c.statement.trim();
    if (!name) throw new ExecutionError('invalid-input', 'Name the test data to confirm.');
    if (statement.length < MIN_RATIONALE || statement.length > MAX_STATEMENT) throw new ExecutionError('invalid-input', `The confirmation statement must be ${MIN_RATIONALE}-${MAX_STATEMENT} characters: who prepared the data and how it is known to be synthetic.`);
    const confirmed: Array<{ localCaseId: string; entryRevision: number; dataProtection: string }> = [];
    const skipped: Array<{ localCaseId: string; reason: string }> = [];
    const view = await this.mutate(c, 'data-confirmed', (plan, _a, at, ws) => {
      const unknown = (c.localCaseIds ?? []).filter((id) => !plan.cases.some((e) => e.localCaseId === id));
      if (unknown.length) throw new ExecutionError('invalid-input', `Not in execution plan ${plan.executionId}: ${unknown.join(', ')}.`);
      const run = this.workspaces.loadRun(c.storyId, c.runId);
      const known = new Set(plan.cases.map((x) => x.localCaseId));
      for (const prior of plan.cases) {
        if (c.localCaseIds?.length && !c.localCaseIds.includes(prior.localCaseId)) continue;
        const item = prior.requiredData.find((d) => d.name === name);
        if (!item) continue;
        const skip = (reason: string) => skipped.push({ localCaseId: prior.localCaseId, reason });
        if (prior.excluded) { skip('excluded from the plan'); continue; }
        if (item.source === 'confirmed-synthetic' && item.confirmation) { skip(`already confirmed by ${item.confirmation.by}`); continue; }
        if (!CONFIRMABLE_SOURCES.includes(item.source)) { skip(`its source is ${item.source}, which is not supplied or proposed data`); continue; }
        if (neverConfirmable(item)) { skip('employee or authentication information can never be confirmed as synthetic'); continue; }
        const stale = staleReason(prior, ws);
        if (stale) { skip(stale); continue; }
        const wc = ws.cases.find((x) => x.localCaseId === prior.localCaseId)!;
        const draft = draftOf(prior);
        draft.requiredData = draft.requiredData.map((d) => (d.name === name ? { ...d, source: 'confirmed-synthetic' as const } : d));
        draft.dataConfirmations = { ...(draft.dataConfirmations ?? {}), [name]: statement };
        const r = buildEntry(draft, this.buildContext(run, wc, prior, 'edited', c.actor, at, known, true, plan.environment));
        this.replaceEntry(plan, r.entry, r.issues);
        confirmed.push({ localCaseId: prior.localCaseId, entryRevision: r.entry.revision, dataProtection: r.entry.dataProtection.status });
      }
      if (!confirmed.length) throw new ExecutionError('invalid-input', `No plan entry has unconfirmed test data named "${name}"${skipped.length ? ` (${skipped.map((s) => `${s.localCaseId}: ${s.reason}`).join('; ')})` : ''}.`);
      return { name, statement, confirmed, skipped, note: 'Nothing was approved; approvals of the changed entries are invalidated.' };
    });
    return { view, confirmed, skipped };
  }

  // ---------------------------------------------------------------- plan amendments (Milestone 4B.2)

  private amendmentsFile(k: ExecutionKey): string { return this.file(k, 'amendments.json'); }

  amendments(k: ExecutionKey): Amendments {
    return Amendments.parse(readJsonIfExists(this.amendmentsFile(k)) ?? { schemaVersion: EXECUTION_PLAN_SCHEMA_VERSION, executionId: k.executionId, records: [] });
  }

  /** Records amendment proposals from an execution attempt (trusted classification; the plan is unchanged). */
  async proposeAmendments(k: ExecutionKey, attemptId: string, localCaseId: string, proposals: AmendmentProposal[]): Promise<Amendment[]> {
    if (!proposals.length) return [];
    return withLock(this.dir(k), () => {
      const doc = this.amendments(k);
      const at = this.now().toISOString();
      const added = proposals.map((p) => {
        const kind = p.persistentWrite && READ_ONLY_KINDS.includes(p.kind) ? 'Unknown' : p.kind;
        const rec: Amendment = {
          amendmentId: `XM-${pad4(doc.records.length + 1)}`, attemptId, localCaseId, proposedAt: at, proposal: { ...p, kind },
          risk: KIND_RISK[kind],
          approvalRequired: kind === 'Delete' ? 'accept the amendment, then enable the Delete action (authorized reviewer, typed action ID and rationale) and re-approve the case'
            : kind === 'Unknown' ? 'accept the amendment, assess the action\'s effect, approve it and re-approve the case'
            : ['Create', 'Update', 'StateChange'].includes(kind) ? 'accept the amendment, approve the write action (authorized reviewer, acknowledging its side effects) and re-approve the case'
            : 'accept the amendment and re-approve the case',
          state: 'proposed', decision: null,
        };
        doc.records.push(rec);
        return rec;
      });
      writeJsonAtomic(this.amendmentsFile(k), Amendments.parse(doc));
      appendAudit(this.file(k, 'audit.jsonl'), { at, actor: 'execution-engine', action: 'amendments-proposed', workspaceRevision: this.readRaw(k).plan.revision, details: { attemptId, localCaseId, amendments: added.map((a) => ({ amendmentId: a.amendmentId, kind: a.proposal.kind, risk: a.risk })) } });
      return added;
    });
  }

  /** Accepts a proposal as a new plan action (Pending; its normal approval is still needed). */
  async acceptAmendment(c: Ctx & { amendmentId: string; note?: string }): Promise<ExecutionView> {
    const rec = this.amendments(c).records.find((r) => r.amendmentId === c.amendmentId);
    if (!rec) throw new ExecutionError('not-found', `Amendment ${c.amendmentId} does not exist.`);
    if (rec.state !== 'proposed') throw new ExecutionError('invalid-state', `Amendment ${c.amendmentId} is already ${rec.state}.`);
    this.workspaces.authorize(c.actor, 'accept plan amendments', { strict: rec.proposal.persistentWrite || rec.proposal.kind !== 'Navigation' && rec.proposal.kind !== 'Read' && rec.proposal.kind !== 'TransientInput' });
    let actionId: string | null = null;
    const view = await this.mutate(c, 'amendment-accepted', (plan, _a, at, ws) => {
      const prior = this.entry(plan, rec.localCaseId);
      if (prior.excluded) throw new ExecutionError('invalid-state', `${rec.localCaseId} is excluded.`);
      const wc = this.currentCase(prior, ws);
      const draft = draftOf(prior);
      const p = rec.proposal;
      draft.actions.push({
        sourceStep: null, kind: p.kind, description: p.description, target: p.target, locatorStrategy: null, dataRefs: [], sideEffects: p.sideEffects,
        persistentWrite: p.persistentWrite, capabilities: [], automation: 'Automatable', automationNote: `Plan amendment ${rec.amendmentId} (attempt ${rec.attemptId}): ${p.inputAndScope}`,
        dependsOn: [], isCleanup: false, classificationRationale: p.reason,
      } as unknown as (typeof draft.actions)[number]);
      const run = this.workspaces.loadRun(c.storyId, c.runId);
      const r = buildEntry(draft, this.buildContext(run, wc, prior, 'amended', c.actor, at, new Set(plan.cases.map((x) => x.localCaseId)), true, plan.environment));
      actionId = r.entry.actions[r.entry.actions.length - 1].actionId;
      this.replaceEntry(plan, r.entry, r.issues);
      return { amendmentId: rec.amendmentId, localCaseId: rec.localCaseId, actionId, kind: p.kind };
    });
    await withLock(this.dir(c), () => {
      const doc = this.amendments(c);
      const r = doc.records.find((x) => x.amendmentId === c.amendmentId)!;
      r.state = 'accepted';
      r.decision = { by: c.actor, at: this.now().toISOString(), note: c.note?.trim() || null, planRevision: view.plan.revision, actionId };
      writeJsonAtomic(this.amendmentsFile(c), Amendments.parse(doc));
    });
    return view;
  }

  /** Declines a proposal: the plan is unchanged and the case stays Blocked in that attempt. */
  async declineAmendment(c: Omit<Ctx, 'expectedPlanRevision'> & { amendmentId: string; note?: string }): Promise<Amendments> {
    return withLock(this.dir(c), () => {
      const doc = this.amendments(c);
      const r = doc.records.find((x) => x.amendmentId === c.amendmentId);
      if (!r) throw new ExecutionError('not-found', `Amendment ${c.amendmentId} does not exist.`);
      if (r.state !== 'proposed') throw new ExecutionError('invalid-state', `Amendment ${c.amendmentId} is already ${r.state}.`);
      const at = this.now().toISOString();
      const planRevision = this.readRaw(c).plan.revision;
      r.state = 'declined';
      r.decision = { by: c.actor, at, note: c.note?.trim() || null, planRevision, actionId: null };
      writeJsonAtomic(this.amendmentsFile(c), Amendments.parse(doc));
      appendAudit(this.file(c, 'audit.jsonl'), { at, actor: c.actor, action: 'amendment-declined', workspaceRevision: planRevision, details: { amendmentId: r.amendmentId, localCaseId: r.localCaseId } });
      return doc;
    });
  }

  // ---------------------------------------------------------------- approvals

  /**
   * Approves browser execution of one case: bound to the plan revision, entry, test case revision,
   * environment, data scope, intended actions and side effects. Write, cleanup and destructive actions
   * must be approved individually first. Does not authorize ADO result publication.
   */
  async approveCase(c: Ctx & { localCaseId: string; expectedEntryHash: string; note?: string }): Promise<ExecutionView> {
    return this.approvalChange(c, 'case-approved', (plan, approvals, ev, at) => {
      const e = this.entry(plan, c.localCaseId);
      this.workspaces.authorize(c.actor, 'approve browser execution of cases that change application data', { strict: !isReadOnly(e) });
      return { approvalId: this.approveOne(plan, approvals, ev, e, c, at), localCaseId: c.localCaseId };
    });
  }

  /** Approves several eligible read-only cases (no data changes, no explicit actions); others are skipped with the reason. */
  async approveReadOnly(c: Omit<Ctx, 'executionId'> & { executionId: string; cases: Array<{ localCaseId: string; expectedEntryHash: string }>; note?: string }): Promise<{ approved: string[]; skipped: Array<{ localCaseId: string; reason: string }>; view: ExecutionView }> {
    this.workspaces.authorize(c.actor, 'approve browser execution');
    const approved: string[] = [];
    const skipped: Array<{ localCaseId: string; reason: string }> = [];
    const view = await this.approvalChange(c, 'read-only-cases-approved', (plan, approvals, ev, at) => {
      for (const item of c.cases) {
        const e = plan.cases.find((x) => x.localCaseId === item.localCaseId);
        const cev = ev.cases[item.localCaseId];
        if (!e || !cev) { skipped.push({ localCaseId: item.localCaseId, reason: 'not in this plan' }); continue; }
        if (!cev.eligibleForReadOnlyApproval) { skipped.push({ localCaseId: item.localCaseId, reason: cev.status === 'Approved' ? 'already approved' : !isReadOnly(e) || cev.explicitPending.length ? 'not read-only: it changes application data or has cleanup actions, which need explicit approval' : cev.reasons.join(' ') || cev.status }); continue; }
        if (entryHash(e) !== item.expectedEntryHash) { skipped.push({ localCaseId: item.localCaseId, reason: 'changed since you loaded it' }); continue; }
        this.approveOne(plan, approvals, ev, e, { ...c, localCaseId: item.localCaseId, expectedEntryHash: item.expectedEntryHash }, at);
        approved.push(item.localCaseId);
      }
      return { approved, skipped };
    });
    return { approved, skipped, view };
  }

  /**
   * Explicit approval of one write, cleanup or destructive action, acknowledging exactly its side effects.
   * Delete actions are denied by default: they need an authorized reviewer, the action ID typed as
   * confirmation and a rationale. Nothing the planner says can enable them.
   */
  async approveAction(c: Ctx & { localCaseId: string; actionId: string; expectedActionHash: string; acknowledgedSideEffects: string[]; destructiveConfirmation?: string; rationale?: string; note?: string }): Promise<ExecutionView> {
    this.workspaces.authorize(c.actor, 'approve actions that change application data', { strict: true });
    return this.approvalChange(c, 'action-approved', (plan, approvals, ev, at) => {
      const e = this.entry(plan, c.localCaseId);
      const a = e.actions.find((x) => x.actionId === c.actionId);
      if (!a) throw new ExecutionError('not-found', `Action ${c.actionId} is not in ${c.localCaseId}.`);
      const cev = ev.cases[c.localCaseId];
      if (cev.status === 'Blocked') throw new ExecutionError('blocked', `${c.localCaseId} is blocked: ${cev.blockers.join(' | ')}`, { blockers: cev.blockers });
      if (cev.status === 'Excluded') throw new ExecutionError('invalid-state', `${c.localCaseId} is excluded.`);
      if (a.needsAssessment) throw new ExecutionError('blocked', `${c.actionId} needs a classification assessment first.`);
      if (!a.requiresExplicitApproval) throw new ExecutionError('invalid-input', `${c.actionId} (${a.kind}) changes no data; it is covered by the case approval.`);
      if (actionHash(a) !== c.expectedActionHash) throw new StaleRevisionError(`${c.actionId} differs from what you reviewed (hash mismatch).`, c.expectedActionHash, actionHash(a));
      if (cev.actions[a.actionId].status === 'Approved') throw new ExecutionError('invalid-state', `${c.actionId} is already approved.`);
      const ack = [...new Set(c.acknowledgedSideEffects.map((s) => s.trim()))].sort();
      if (JSON.stringify(ack) !== JSON.stringify([...a.sideEffects].sort())) throw new ExecutionError('invalid-input', `Acknowledge exactly the side effects of ${c.actionId}: ${a.sideEffects.map((s) => `"${s}"`).join(', ') || '(none listed: edit the entry to list them first)'}.`);
      if (a.sideEffects.length === 0) throw new ExecutionError('blocked', `${c.actionId} lists no side effects; edit the entry to list them before approving.`);
      let destructive: ApprovalRecord['destructive'] = null;
      if (a.deniedByDefault) {
        this.workspaces.authorize(c.actor, 'enable destructive actions', { strict: true });
        if (c.destructiveConfirmation !== a.actionId) throw new ExecutionError('invalid-input', `${c.actionId} deletes data and is denied by default. To enable it, type the action ID ${a.actionId} as confirmation.`);
        const rationale = c.rationale?.trim() ?? '';
        if (rationale.length < MIN_RATIONALE) throw new ExecutionError('invalid-input', `Explain in at least ${MIN_RATIONALE} characters why this destructive action is acceptable.`);
        destructive = { confirmation: c.destructiveConfirmation, rationale };
      }
      const rec = this.record(plan, approvals, e, a, c.actor, at, c.note, destructive);
      return { approvalId: rec.approvalId, localCaseId: c.localCaseId, actionId: a.actionId, kind: a.kind, sideEffects: a.sideEffects, destructive: Boolean(destructive) };
    });
  }

  /** Revokes the active approval of a case (and its actions) or of one action. */
  async revoke(c: Omit<Ctx, 'expectedPlanRevision'> & { localCaseId: string; actionId: string | null; reason: string }): Promise<ExecutionView> {
    const reason = c.reason.trim();
    if (reason.length < 3) throw new ExecutionError('invalid-input', 'Give a reason for revoking the approval.');
    const { plan } = this.readRaw(c);
    return this.approvalChange({ ...c, expectedPlanRevision: plan.revision }, 'approval-revoked', (p, approvals, _ev, at) => {
      const ended: string[] = [];
      for (const r of approvals.records) {
        if (r.state !== 'active' || r.localCaseId !== c.localCaseId) continue;
        if (c.actionId !== null && r.actionId !== c.actionId) continue;
        this.end(approvals, r, 'revoked', c.actor, at, reason, p.revision);
        ended.push(r.approvalId);
      }
      if (!ended.length) throw new ExecutionError('invalid-state', `No active approval for ${c.actionId ?? c.localCaseId}.`);
      return { localCaseId: c.localCaseId, actionId: c.actionId, revoked: ended, reason };
    });
  }

  // ---------------------------------------------------------------- internals

  private entry(plan: ExecutionPlan, localCaseId: string): PlanCaseEntry {
    const e = plan.cases.find((x) => x.localCaseId === localCaseId);
    if (!e) throw new ExecutionError('not-found', `${localCaseId} is not in execution plan ${plan.executionId}.`);
    return e;
  }

  /** The workspace case an edit applies to; a stale entry must be regenerated instead. */
  private currentCase(e: PlanCaseEntry, ws: Workspace): WorkingCase {
    const why = staleReason(e, ws);
    if (why) throw new ExecutionError('invalid-state', `${why} Regenerate the entry instead of editing it.`);
    return ws.cases.find((x) => x.localCaseId === e.localCaseId)!;
  }

  private replaceEntry(plan: ExecutionPlan, entry: PlanCaseEntry, issues: ExecutionPlanIssue[]): void {
    plan.cases = plan.cases.map((x) => (x.localCaseId === entry.localCaseId ? entry : x));
    plan.issues = [...plan.issues.filter((i) => i.localCaseId !== entry.localCaseId), ...issues];
  }

  private approveOne(plan: ExecutionPlan, approvals: ExecutionApprovals, ev: PlanEvaluation, e: PlanCaseEntry, c: { localCaseId: string; expectedEntryHash: string; actor: string; note?: string }, at: string): string {
    const cev = ev.cases[e.localCaseId];
    if (entryHash(e) !== c.expectedEntryHash) throw new StaleRevisionError(`The plan entry for ${e.localCaseId} differs from what you reviewed (hash mismatch).`, c.expectedEntryHash, entryHash(e));
    if (cev.status === 'Approved') throw new ExecutionError('invalid-state', `${e.localCaseId} is already approved.`);
    if (cev.status === 'Blocked') throw new ExecutionError('blocked', `${e.localCaseId} is blocked: ${cev.blockers.join(' | ')}`, { blockers: cev.blockers });
    if (cev.status === 'Excluded') throw new ExecutionError('invalid-state', `${e.localCaseId} is excluded.`);
    if (cev.explicitPending.length) throw new ExecutionError('blocked', `${e.localCaseId} has actions that need their own explicit approval first: ${cev.explicitPending.join(', ')}.`);
    return this.record(plan, approvals, e, null, c.actor, at, c.note, null).approvalId;
  }

  private record(plan: ExecutionPlan, approvals: ExecutionApprovals, e: PlanCaseEntry, a: PlannedAction | null, actor: string, at: string, note: string | undefined, destructive: ApprovalRecord['destructive']): ApprovalRecord {
    const rec: ApprovalRecord = {
      approvalId: `XA-${pad4(approvals.records.length + 1)}`, scope: a ? 'action' : 'case', localCaseId: e.localCaseId, actionId: a?.actionId ?? null, destructive,
      by: actor, at, note: note?.trim() || null, binding: currentBinding(plan, e, a), authorizes: 'browser-execution',
      doesNotAuthorize: [...NOT_AUTHORIZED_BY_EXECUTION_APPROVAL, 'test case publication (separate approval)'], state: 'active', ended: null,
    };
    approvals.records.push(rec);
    approvals.history.push({ at, by: actor, event: a ? 'action-approved' : 'case-approved', approvalId: rec.approvalId, localCaseId: e.localCaseId, actionId: rec.actionId, planRevision: plan.revision, detail: a ? `${a.kind}; side effects: ${a.sideEffects.join('; ') || 'none'}${destructive ? '; destructive action explicitly enabled' : ''}` : `${e.dataWrite.classification}; ${e.actions.length} actions` });
    return rec;
  }

  private end(approvals: ExecutionApprovals, r: ApprovalRecord, state: 'revoked' | 'invalidated', by: string, at: string, reason: string, planRevision: number): void {
    r.state = state;
    r.ended = { by, at, reason };
    approvals.history.push({ at, by, event: state === 'revoked' ? 'approval-revoked' : 'approval-invalidated', approvalId: r.approvalId, localCaseId: r.localCaseId, actionId: r.actionId, planRevision, detail: reason });
  }

  /** Marks approvals that no longer match as invalidated (persisted, with the reason) and refreshes the plan's status mirrors. */
  private reconcile(plan: ExecutionPlan, approvals: ExecutionApprovals, ws: Workspace | null, at: string): PlanEvaluation {
    let ev = evaluatePlan(plan, approvals, ws, this.project.policy);
    let changed = false;
    for (const cev of Object.values(ev.cases)) for (const inv of cev.invalidated) {
      const r = approvals.records.find((x) => x.approvalId === inv.approvalId);
      if (r && r.state === 'active') { this.end(approvals, r, 'invalidated', 'system', at, inv.reason, plan.revision); changed = true; }
    }
    if (changed) ev = evaluatePlan(plan, approvals, ws, this.project.policy);
    for (const e of plan.cases) {
      const cev = ev.cases[e.localCaseId];
      const rec = (id: string | null) => (id ? approvals.records.find((x) => x.approvalId === id) ?? null : null);
      e.approval = { status: cev.status, approvalId: cev.approvalId, at: rec(cev.approvalId)?.at ?? null };
      for (const a of e.actions) { const aev = cev.actions[a.actionId]; a.approval = { status: aev.status, approvalId: aev.approvalId, at: rec(aev.approvalId)?.at ?? null }; }
    }
    return ev;
  }

  /** Plan content change: new plan revision (snapshot kept), approvals reconciled, audited. */
  private async mutate(c: Ctx, action: string, fn: (plan: ExecutionPlan, approvals: ExecutionApprovals, at: string, ws: Workspace) => Record<string, unknown>): Promise<ExecutionView> {
    return withLock(this.dir(c), () => {
      const { plan, approvals } = this.readRaw(c);
      if (plan.revision !== c.expectedPlanRevision) throw stale(c.expectedPlanRevision, plan.revision);
      const ws = this.workspaces.require(c.storyId, c.runId);
      const at = this.now().toISOString();
      const details = fn(plan, approvals, at, ws);
      plan.revision += 1;
      plan.updatedAt = at;
      this.persist(c, plan, approvals, ws, c.actor, action, details, true);
      return this.view(c, plan, approvals, ws);
    });
  }

  /** Approval change: no new plan revision (approvals are stored separately); history and audit record it. */
  private async approvalChange<T extends Record<string, unknown>>(c: Ctx, action: string, fn: (plan: ExecutionPlan, approvals: ExecutionApprovals, ev: PlanEvaluation, at: string) => T): Promise<ExecutionView> {
    return withLock(this.dir(c), () => {
      const { plan, approvals } = this.readRaw(c);
      if (plan.revision !== c.expectedPlanRevision) throw stale(c.expectedPlanRevision, plan.revision);
      const ws = this.workspaces.require(c.storyId, c.runId);
      const at = this.now().toISOString();
      const ev = this.reconcile(plan, approvals, ws, at);
      const details = fn(plan, approvals, ev, at);
      this.persist(c, plan, approvals, ws, c.actor, action, details, false);
      return this.view(c, plan, approvals, ws);
    });
  }

  private persist(k: ExecutionKey, plan: ExecutionPlan, approvals: ExecutionApprovals, ws: Workspace | null, actor: string, action: string, details: Record<string, unknown>, newRevision: boolean): void {
    const at = this.now().toISOString();
    this.reconcile(plan, approvals, ws, at);
    approvals.updatedAt = at;
    ExecutionPlan.parse(plan);
    ExecutionApprovals.parse(approvals);
    if (newRevision) writeJsonExclusive(this.file(k, `revisions/execution-plan.r${pad4(plan.revision)}.json`), plan);
    writeJsonAtomic(this.file(k, 'execution-plan.json'), plan);
    writeJsonAtomic(this.file(k, 'execution-approvals.json'), approvals);
    appendAudit(this.file(k, 'audit.jsonl'), { at, actor, action, workspaceRevision: plan.revision, details: { ...details, planRevision: plan.revision, planSha256: hashOf(plan) } });
    this.writeManifest(k, plan);
  }

  private sessionCount(k: ExecutionKey): number {
    const d = this.file(k, 'planner');
    return existsSync(d) ? readdirSync(d).filter((f) => /^session-\d{3}\.json$/.test(f)).length : 0;
  }

  private recordSession(k: ExecutionKey, n: number, kind: 'initial' | 'regenerate', caseIds: string[], outcome: ClaudeRunOutcome, output: unknown, issues: string[]): void {
    writeJsonExclusive(this.file(k, `planner/session-${String(n).padStart(3, '0')}.json`), {
      kind, at: this.now().toISOString(), localCaseIds: caseIds,
      context: 'fresh headless Claude CLI session with no tools and no MCP servers (toolProfile none); input = stored artifacts, docs/playwright.md and the automation inventory',
      runtime: { ok: outcome.ok, failure: outcome.failure, model: outcome.init?.model ?? null, tools: outcome.init?.tools ?? null, mcpServers: outcome.init?.mcpServers ?? null, costUsd: outcome.result?.totalCostUsd ?? null, turns: outcome.result?.numTurns ?? null, durationMs: outcome.process.durationMs },
      issues, output,
    });
  }

  /** Rewrites manifest.json (after an execution attempt). */
  refreshManifest(k: ExecutionKey): void { this.writeManifest(k, this.readRaw(k).plan); }

  private writeManifest(k: ExecutionKey, plan: ExecutionPlan): void {
    const dir = this.dir(k);
    const entry = (name: string) => { const f = within(dir, name); return existsSync(f) ? { file: name, sha256: fileSha256(f) } : null; };
    const list = (sub: string) => (existsSync(within(dir, sub)) ? readdirSync(within(dir, sub)).sort().map((f) => entry(`${sub}/${f}`)).filter(Boolean) : []);
    writeJsonAtomic(within(dir, 'manifest.json'), {
      executionId: k.executionId, kind: 'sm1-execution-plan', storyId: k.storyId, generationRunId: k.runId, environment: plan.environment, browserChannel: plan.browserChannel,
      createdAt: plan.createdAt, updatedAt: plan.updatedAt, planRevision: plan.revision,
      files: ['execution-plan.json', 'execution-approvals.json', 'amendments.json', 'execution-results.json', 'evidence-index.json', 'execution-events.jsonl', 'execution_log.json', 'execution-summary.md', 'result-publications.json', 'audit.jsonl'].map(entry).filter(Boolean),
      revisions: list('revisions'), plannerSessions: list('planner'),
      attempts: (readJsonIfExists<{ attempts?: Array<{ attemptId: string; status: string; startedAt: string; endedAt: string | null; counts: unknown }> }>(within(dir, 'execution-results.json'))?.attempts ?? []).map((a) => ({ attemptId: a.attemptId, status: a.status, startedAt: a.startedAt, endedAt: a.endedAt, counts: a.counts })),
      evidenceDirs: existsSync(within(dir, 'evidence')) ? readdirSync(within(dir, 'evidence')).sort() : [],
      note: existsSync(within(dir, 'result-publications.json'))
        ? 'Execution plan and approvals. Executions of this plan are recorded under attempts/ (Milestone 4B.2). Execution never writes to Azure DevOps; outcomes of selected attempts were published only through owner-confirmed result publication (Milestone 4B.4, result-publications.json). No defect is ever created.'
        : 'Execution plan and approvals. Executions of this plan are recorded under attempts/ (Milestone 4B.2); no ADO test run, outcome or defect is ever created or changed.',
    });
  }
}

/** The SM1 environment choices (Milestone R.4: moved to the SM1 trusted policy; kept as a compatibility export). */

const stale = (expected: number, actual: number) => new StaleRevisionError(`The execution plan changed since you loaded it (expected revision ${expected}, current ${actual}). Reload and reapply your change.`, expected, actual);
const isReadOnly = (e: PlanCaseEntry): boolean => (e.dataWrite.classification === 'ReadOnly' || e.dataWrite.classification === 'TransientOnly') && !e.actions.some((a) => a.requiresExplicitApproval);

/** The editable form of an entry: planner fields with action and assertion identifiers. */
export function draftOf(e: PlanCaseEntry): EntryDraft & { actions: Array<EntryDraft['actions'][number] & { actionId: string }> } {
  const confirmations = Object.fromEntries(e.requiredData.filter((d) => d.confirmation).map((d) => [d.name, d.confirmation!.statement]));
  return {
    localCaseId: e.localCaseId, application: e.application, functionalArea: e.functionalArea, preconditions: e.preconditions,
    requiredData: e.requiredData.map(({ confirmation: _c, ...d }) => d), feasibility: e.feasibility, feasibilityExplanation: e.feasibilityExplanation,
    actions: e.actions.map((a) => ({
      actionId: a.actionId, sourceStep: a.sourceStep, kind: a.kind, description: a.description, target: a.target, locatorStrategy: a.locatorStrategy, dataRefs: a.dataRefs,
      sideEffects: a.sideEffects, persistentWrite: a.persistentWrite, capabilities: a.capabilities, automation: a.automation, automationNote: a.automationNote,
      dependsOn: a.dependsOn, isCleanup: a.isCleanup, classificationRationale: a.classificationRationale,
    })),
    assertions: e.assertions.map((v) => ({ assertionId: v.assertionId, sourceStep: v.sourceStep, afterAction: v.afterActionId ?? 1, description: v.description, expected: v.expected, method: v.method, oracle: v.oracle })),
    dependsOnCases: e.dependsOnCases, cleanupRequirements: e.cleanupRequirements, risk: e.risk, riskRationale: e.riskRationale, sideEffects: e.sideEffects,
    phiExposure: e.phiExposure, limitations: e.limitations, blockers: e.blockers,
    ...(Object.keys(confirmations).length ? { dataConfirmations: confirmations } : {}),
  };
}

export type { PlannerCase };
