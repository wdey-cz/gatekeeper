import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { StoryStep } from '../browser/gateway';
import type { GatekeeperConfig } from '../config';
import { suppliedToken } from '../execution/supplied';
import { RegistryStore } from '../publish/registry';
import type { WorkingCase } from '../publish/workspace';
import { applicationKnowledge, promptProjectContext } from '../../projects/context';
import type { DataRequired, ExecutionStoryService, StoryView } from './executionStory';
import { plainIdName, plainIdentifier, sharedValueGroups } from './executionStoryRun';
import { PlaywrightExecutionStore, processAlive } from './playwrightExecutionStore';
import { PlaywrightPlanOutput } from './schema';
import { Cancelled, PLAN_STEPS, StepFailure, safeMessage, stepStage, validateOutput, type PlanProgress, type PlaywrightPlanService } from './service';
import { ExecuteError } from './store';
import { parsePlanCases } from './playwrightGenerate';

/**
 * ExecutionPlaywrightPlanService (V2 Playwright workflow, Stage 2): "Save Plan" for one saved execution story.
 *
 * Everything the planner sees is assembled here from backend-owned sources: the saved execution story, the approved cases of the run (read
 * from the review workspace, never from a request) and the verified ADO IDs of the publication registry. Test data reaches the planner by
 * name, description and supplied status only; a supplied value never enters a prompt, `plan.md`, a log line or the state file (a value that
 * somehow appears in text is replaced by its data name). The guarded, read-only browser discovery is the run-level planner's own, shared through
 * `PlaywrightPlanService.discover`. The model's output is untrusted: it is validated against the approved cases, and the backend renders
 * `plan.md` itself, printing the original approved text verbatim. Only after that does the store write `plan.md` and the state, atomically.
 *
 * Only this service starts a planning operation, only through the store, so a second one for the same execution story is refused.
 */

export interface StoryIds { storyId: number; runId: string; executionId: string }

export interface ExecutionPlanDeps {
  now?: () => Date;
  /**
   * Which job of the story is queued or running (conservative: any run of the story): 'plan' (Save Plan), 'execute' (Execute) or false. A plain `true`
   * means a planning job. Save Plan and Execute exclude each other while either runs.
   */
  jobActive?: (storyId: number, runId: string) => boolean | 'plan' | 'execute';
  registry?: Pick<RegistryStore, 'read'>;
  /**
   * The backend's readiness for Execute (the orchestrator's check: story saved, plan verified, sign-in configured). Absent: Execute is not available.
   * It can only narrow what the store allows: Execute is never ready unless the plan verifies and nothing is running.
   */
  executeCheck?: (ids: StoryIds) => { ready: boolean; note: string | null };
}

/** The refusal while a Save Plan or an Execute job of the story is queued or running: Save Plan and Execute exclude each other. */
export const activeJobMessage = (kind: 'plan' | 'execute'): string => (kind === 'execute' ? 'An Execute job for this story is still queued or running.' : 'A planning job for this story is still queued or running.');

export type RecoveryState = 'none' | 'will-recover' | 'blocked';

export interface ExecutionPlanView {
  status: string;
  revision: number;
  planSaved: boolean;
  /** SHA-256 and time of the saved plan; the text is `planMarkdown`, present only while it still matches its hash. */
  planSha256: string | null;
  planSavedAt: string | null;
  planMarkdown: string | null;
  testsGenerated: boolean;
  stale: boolean;
  busy: { operation: string; startedAt: string } | null;
  recovery: { state: RecoveryState; reason: string | null };
  canSavePlan: boolean;
  /** The plan exists, matches its hash and is not stale. */
  planVerified: boolean;
  /** Whether Execute may start, decided by the backend. The UI enables Execute only from this value. */
  executeReady: boolean;
  executeNote: string | null;
  lastError: { stage: string; message: string; at: string } | null;
  problems: string[];
}

export interface SavePlanResult {
  status: 'succeeded' | 'failed' | 'cancelled';
  failure: { kind: string; message: string } | null;
}

const MIN_REDACT = 4;

/** Replaces every supplied value of four or more characters by its data name. Shorter values cannot be matched reliably and are not replaced. */
export function redactValues(text: string, values: ReadonlyArray<{ name: string; value: string }>): string {
  let out = text;
  for (const v of [...values].filter((x) => x.value.length >= MIN_REDACT).sort((a, b) => b.value.length - a.value.length)) out = out.split(v.value).join(`<${v.name}>`);
  return out;
}

function deepRedact<T>(value: T, values: ReadonlyArray<{ name: string; value: string }>): T {
  if (typeof value === 'string') return redactValues(value, values) as unknown as T;
  if (Array.isArray(value)) return value.map((v) => deepRedact(v, values)) as unknown as T;
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, deepRedact(v, values)])) as T;
  return value;
}

const oneLine = (s: string): string => s.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
/** The original text, unchanged apart from line endings; continuation lines are indented so they stay inside their list item. */
const verbatim = (s: string): string => s.replace(/\r\n?/g, '\n').replace(/\n/g, '\n   ');
const cell = (s: string, max = 160): string => oneLine(s).replace(/\|/g, '/').slice(0, max);

/** Stable ID of an original expected result: the local case and its 1-based step number. */
export const expectedResultId = (caseId: string, step: number): string => `${caseId}.S${step}`;

/** Checks beyond the run-level validation: expected results are all referenced, and data names belong to the execution story. Pure. */
export function validateStoryPlan(o: PlaywrightPlanOutput, cases: readonly WorkingCase[], dataNames: ReadonlySet<string>): string[] {
  const issues: string[] = [];
  for (const c of cases) {
    const planned = o.cases.find((p) => p.localCaseId === c.localCaseId);
    if (!planned) continue; // reported by the run-level validation
    const refs = new Set(planned.steps.map((s) => s.sourceStep).filter((n): n is number => n !== null));
    c.case.steps.forEach((step, i) => {
      if (step.expectedResult.trim() && !refs.has(i + 1)) issues.push(`${expectedResultId(c.localCaseId, i + 1)} has an expected result but no planned step references case step ${i + 1}`);
    });
    for (const n of planned.dataNeeds) if (!dataNames.has(n.trim().toLowerCase())) issues.push(`${c.localCaseId}: "${safeMessage(n, 60)}" is not test data of the execution story`);
  }
  return issues.slice(0, 20);
}

export interface RenderContext {
  storyId: number; runId: string; executionId: string; environment: string; project: string;
  cases: readonly WorkingCase[];
  adoIds: ReadonlyMap<string, number>;
  story: Pick<StoryView, 'execution_story'>;
}

/** The plan text, rendered by the backend. Deterministic. The original approved text is printed verbatim; the model contributes only its own sections. */
export function renderExecutionPlan(o: PlaywrightPlanOutput, c: RenderContext): string {
  const L: string[] = [];
  const list = (items: readonly string[]): void => { for (const i of items) L.push(`- ${oneLine(i)}`); };
  const ids = c.cases.map((x) => x.localCaseId);
  L.push(
    `# Playwright test plan: story ${c.storyId}`, '',
    `- Project: ${oneLine(c.project)}`, `- Execution story: ${c.executionId}`, `- Generation run: ${c.runId}`, `- Environment: ${c.environment}`, `- Approved cases planned: ${ids.join(', ')}`, '',
    '## Planner summary', '', oneLine(o.summary), '',
    '## Traceability: execution story instructions and approved test cases', '', '| Instruction | Test cases | Requirements |', '| --- | --- | --- |',
  );
  for (const i of c.story.execution_story.instructions) L.push(`| ${i.order}. ${cell(i.instruction)} | ${i.test_case_ids.join(', ')} | ${i.requirement_ids.join(', ') || '-'} |`);
  L.push('');
  c.cases.forEach((wc, idx) => {
    const k = wc.case;
    const p = o.cases.find((x) => x.localCaseId === wc.localCaseId);
    if (!p) return;
    const ado = c.adoIds.get(wc.localCaseId);
    L.push(
      `## Scenario ${idx + 1}: ${wc.localCaseId} ${oneLine(k.title)}`, '',
      `- Local test case ID: ${wc.localCaseId}`, `- ADO test case ID: ${ado === undefined ? 'not published' : ado}`,
      `- Application (planner): ${oneLine(p.application)}`, `- Starting point (planner): ${oneLine(p.startingPoint)}`, '',
      '### Objective (original)', '', k.objective.replace(/\r\n?/g, '\n'), '',
      '### Preconditions (original)', '',
    );
    if (k.preconditions.length) for (const pre of k.preconditions) L.push(`- ${verbatim(pre)}`); else L.push('- None stated.');
    L.push('', '### Steps and expected results (original)', '');
    k.steps.forEach((s, i) => {
      L.push(`${i + 1}. ${verbatim(s.action)}`);
      if (s.expectedResult.trim()) L.push(`   - Expected [${expectedResultId(wc.localCaseId, i + 1)}]: ${verbatim(s.expectedResult)}`);
    });
    L.push('', '### Planned automation steps (planner)', '');
    for (const s of p.steps) {
      L.push(`${s.order}. ${oneLine(s.action)}${s.sourceStep !== null ? ` (case step ${s.sourceStep})` : ''}`);
      if (s.locatorHint) L.push(`   - Locator hint: ${oneLine(s.locatorHint)}`);
    }
    L.push('', '### Expected-result coverage', '', '| Expected result | Planned steps |', '| --- | --- |');
    k.steps.forEach((s, i) => {
      if (!s.expectedResult.trim()) return;
      const by = p.steps.filter((x) => x.sourceStep === i + 1).map((x) => x.order);
      L.push(`| ${expectedResultId(wc.localCaseId, i + 1)} | ${by.join(', ') || '-'} |`);
    });
    L.push('', '### Test data (names only)', ''); if (p.dataNeeds.length) list(p.dataNeeds); else L.push('- None.'); L.push('');
    L.push('### Observed in the application (planner)', ''); if (p.observations.length) list(p.observations); else L.push('- Nothing specific recorded.'); L.push('');
    if (p.risks.length) { L.push('### Risks (planner)', ''); list(p.risks); L.push(''); }
    if (p.limitations.length) { L.push('### Limitations (planner)', ''); list(p.limitations); L.push(''); }
  });
  if (o.explorationNotes.length) { L.push('## Exploration notes (planner)', ''); list(o.explorationNotes); L.push(''); }
  return L.join('\n');
}

export class ExecutionPlaywrightPlanService {
  readonly store: PlaywrightExecutionStore;
  private readonly now: () => Date;
  private readonly registry: Pick<RegistryStore, 'read'>;

  constructor(
    private readonly config: GatekeeperConfig,
    private readonly stories: Pick<ExecutionStoryService, 'read' | 'approvedCases' | 'environment'>,
    private readonly planner: Pick<PlaywrightPlanService, 'discover'>,
    private readonly deps: ExecutionPlanDeps = {},
  ) {
    this.now = deps.now ?? (() => new Date());
    this.store = new PlaywrightExecutionStore(config, { now: this.now });
    this.registry = deps.registry ?? new RegistryStore(config.artifactRoot, this.now, config.project);
  }

  private activeJob(ids: StoryIds): 'plan' | 'execute' | null {
    const r = this.deps.jobActive?.(ids.storyId, ids.runId) ?? false;
    return r === 'execute' ? 'execute' : r ? 'plan' : null;
  }
  private jobActive(ids: StoryIds): boolean { return this.activeJob(ids) !== null; }

  /** Whether a recorded operation is provably orphaned. Reads only. */
  private recovery(ids: StoryIds, busy: { pid: number } | null): { state: RecoveryState; reason: string | null } {
    if (!busy) return { state: 'none', reason: null };
    const active = this.activeJob(ids);
    if (active) return { state: 'blocked', reason: activeJobMessage(active) };
    if (busy.pid !== process.pid && processAlive(busy.pid)) return { state: 'blocked', reason: 'The operation belongs to another running process and is not abandoned from here.' };
    return { state: 'will-recover', reason: 'An earlier planning attempt was interrupted. Saving the plan again recovers it.' };
  }

  private executeReadiness(ids: StoryIds, v: ReturnType<PlaywrightExecutionStore['read']>, recovery: RecoveryState): { executeReady: boolean; executeNote: string | null } {
    if (!this.deps.executeCheck) return { executeReady: false, executeNote: 'Execute is not available in this Workspace.' };
    if (!v.planSaved) return { executeReady: false, executeNote: 'Save the plan first.' };
    if (v.stale) return { executeReady: false, executeNote: 'The execution story changed after the plan was saved; save a new plan.' };
    const active = this.activeJob(ids);
    if (active) return { executeReady: false, executeNote: activeJobMessage(active) };
    if (v.busy || v.interrupted || recovery !== 'none') return { executeReady: false, executeNote: 'An operation is running or was interrupted for this execution story.' };
    if (!v.canExecute) return { executeReady: false, executeNote: v.problems[0] ?? 'The saved plan is not valid; save a new plan.' };
    try { const c = this.deps.executeCheck(ids); return { executeReady: c.ready, executeNote: c.ready ? null : c.note ?? 'Execute is not available.' }; } catch { return { executeReady: false, executeNote: 'Whether Execute is available could not be checked.' }; }
  }

  /** The state the UI renders. The run must have been verified by the caller (the route does it first). Reads only. */
  view(ids: StoryIds): ExecutionPlanView {
    const v = this.store.read(ids);
    const recovery = this.recovery(ids, v.state?.busy ?? null);
    let planMarkdown: string | null = null;
    if (v.planSaved && v.problems.length === 0) { try { planMarkdown = this.store.readPlan(ids); } catch { planMarkdown = null; } }
    return {
      status: v.status, revision: v.revision, planSaved: v.planSaved, planSha256: v.state?.plan?.sha256 ?? null, planSavedAt: v.state?.plan?.savedAt ?? null, planMarkdown,
      testsGenerated: v.testsGenerated, stale: v.stale, busy: v.busy ? { operation: v.busy.operation, startedAt: v.busy.startedAt } : null, recovery,
      canSavePlan: (v.canSavePlan || (recovery.state === 'will-recover' && v.problems.length === 0)) && !this.jobActive(ids),
      planVerified: v.canExecute,
      ...this.executeReadiness(ids, v, recovery.state),
      lastError: v.state?.lastError ?? null, problems: v.problems,
    };
  }

  /**
   * Everything that can be refused before a job starts, then the recovery of an orphaned operation. Writes only when it recovers one.
   * An operation is recovered only when it is provably orphaned; otherwise the reason is reported and nothing changes.
   */
  async prepare(ids: StoryIds): Promise<void> {
    const story = this.stories.read(ids.storyId, ids.runId, ids.executionId); // verifies the run and the saved story
    if (story.status !== 'complete') throw new ExecuteError('invalid-state', 'The execution story is not saved yet. Enter the missing test data first.');
    if (story.clarifications?.status.stale) throw new ExecuteError('invalid-state', story.clarifications.status.reason ?? 'Review answers changed after the execution story was made; create it again.');
    if (this.stories.approvedCases(ids.storyId, ids.runId).length === 0) throw new ExecuteError('invalid-state', 'There are no approved test cases in this run.');
    const active = this.activeJob(ids);
    if (active) throw new ExecuteError('invalid-state', activeJobMessage(active));
    const before = this.store.read(ids);
    if (before.busy || before.interrupted) {
      const r = this.recovery(ids, before.state?.busy ?? null);
      if (r.state === 'blocked') throw new ExecuteError('invalid-state', r.reason ?? 'The earlier operation cannot be recovered.');
      await this.store.abandonOrphaned(ids, before.revision, 'The earlier planning attempt was interrupted before it finished.', { jobActive: this.jobActive(ids) });
    }
    const v = this.store.read(ids);
    if (!v.canSavePlan) {
      throw new ExecuteError('invalid-state', v.busy ? `${v.busy.operation === 'plan' ? 'A planning' : 'An Execute'} operation is already running for this execution story.`
        : 'The execution story file is missing.');
    }
  }

  /**
   * Saves a plan.md that a person edited (owner decision 2026-12-14: plan.md is the authority). Nothing is generated or run. The text must still
   * name every approved case with its expected-result IDs, exactly as the generator and the run require, so a plan that lost a case or an
   * expected result is refused and nothing is written. The store writes the file atomically, records its hash and clears the generated tests.
   */
  async saveEditedPlan(input: StoryIds & { markdown: string; expectedRevision: number }): Promise<{ revision: number }> {
    const ids: StoryIds = { storyId: input.storyId, runId: input.runId, executionId: input.executionId };
    const story = this.stories.read(ids.storyId, ids.runId, ids.executionId);
    if (story.status !== 'complete') throw new ExecuteError('invalid-state', 'The execution story is not saved yet.');
    const active = this.activeJob(ids);
    if (active) throw new ExecuteError('invalid-state', activeJobMessage(active));
    const v = this.store.read(ids);
    if (v.busy || v.interrupted) throw new ExecuteError('invalid-state', 'Another operation is running or was interrupted for this execution story.');
    if (!v.planSaved) throw new ExecuteError('invalid-state', 'There is no saved plan to edit. Save a plan first.');
    if (v.revision !== input.expectedRevision) throw new ExecuteError('invalid-state', 'The plan changed since it was read; reload and try again.');
    const cases = this.stories.approvedCases(ids.storyId, ids.runId);
    if (cases.length === 0) throw new ExecuteError('invalid-state', 'There are no approved test cases in this run.');
    if (typeof input.markdown !== 'string' || input.markdown.trim() === '') throw new ExecuteError('invalid-input', 'The plan is empty.');
    const planCases = parsePlanCases(input.markdown);
    const missing = cases.filter((c) => !planCases.some((p) => p.caseId === c.localCaseId)).map((c) => c.localCaseId);
    const extra = planCases.filter((p) => !cases.some((c) => c.localCaseId === p.caseId)).map((p) => p.caseId);
    if (missing.length || extra.length || planCases.length !== cases.length) {
      throw new ExecuteError('invalid-input', `The plan must describe exactly the approved cases${missing.length ? `; missing: ${missing.slice(0, 6).join(', ')}` : ''}${extra.length ? `; not approved: ${extra.slice(0, 6).join(', ')}` : ''}.`);
    }
    for (const c of cases) {
      const expected = c.case.steps.flatMap((st, i) => (st.expectedResult.trim() ? [expectedResultId(c.localCaseId, i + 1)] : []));
      const p = planCases.find((x) => x.caseId === c.localCaseId);
      if (!p || expected.length !== p.expectedIds.length || expected.some((id, i) => id !== p.expectedIds[i])) {
        throw new ExecuteError('invalid-input', `The expected results of ${c.localCaseId} must stay as they are in the approved case (${expected.join(', ') || 'none'}).`);
      }
    }
    const { token } = await this.store.begin(ids, 'plan', v.revision);
    try {
      const next = await this.store.completePlan(ids, token, input.markdown);
      return { revision: next.revision };
    } catch (error) {
      try { await this.store.fail(ids, token, 'plan', 'Saving the edited plan', error instanceof Error ? error.message : 'failed'); } catch { /* the state already moved on */ }
      throw error;
    }
  }

  /** The Save Plan job body. Never throws for an operational failure: it records the failure in the state and returns it. */
  async savePlan(input: StoryIds & { actor: string; progress: PlanProgress }): Promise<SavePlanResult> {
    const { progress } = input;
    const ids: StoryIds = { storyId: input.storyId, runId: input.runId, executionId: input.executionId };
    let values: Array<{ name: string; value: string }> = [];
    const say = (m: string, level: 'info' | 'warn' | 'error' = 'info'): void => progress.log(redactValues(`[Planner] ${m}`, values), level);
    const stage = (n: string): void => progress.stage(n);
    let token: string | null = null;
    let lastStage = 'Preparing inputs';
    let sessionDir: string | null = null;
    const abortCheck = (): void => { if (progress.signal?.aborted) throw new Cancelled(); };
    try {
      say('Preparing execution inputs');
      stage('Playwright plan: preparing inputs');
      const began = await this.store.begin(ids, 'plan', this.store.read(ids).revision);
      token = began.token;
      abortCheck();

      lastStage = 'Reading the execution story';
      say('Reading execution story');
      const story = this.stories.read(ids.storyId, ids.runId, ids.executionId);
      if (story.status !== 'complete') throw new StepFailure('story', 'The execution story is not saved yet.');
      if (story.clarifications?.status.stale) throw new StepFailure('stale', story.clarifications.status.reason ?? 'Review answers changed after the execution story was made; create it again.');
      values = story.test_data_required.filter((d) => d.status === 'supplied' && d.value).map((d) => ({ name: d.name, value: d.value as string }));
      const environment = story.execution_story.environment;
      if (environment !== this.stories.environment()) throw new StepFailure('environment', 'The execution story names an environment that cannot be planned against.');

      lastStage = 'Mapping approved test cases';
      say('Mapping approved test cases');
      stage('Playwright plan: mapping approved test cases');
      const cases = this.stories.approvedCases(ids.storyId, ids.runId);
      const approved = cases.map((c) => c.localCaseId);
      const covered = story.test_cases_covered.map((c) => c.test_case_id);
      const missing = approved.filter((id) => !covered.includes(id));
      const extra = covered.filter((id) => !approved.includes(id));
      if (cases.length === 0) throw new StepFailure('cases', 'There are no approved test cases in this run.');
      if (missing.length || extra.length) throw new StepFailure('cases', 'The approved test cases changed since the execution story was created; create the execution story again.', [...missing.map((m) => `${m} is approved but not covered by the story`), ...extra.map((m) => `${m} is covered by the story but not approved`)]);
      const adoIds = this.adoIds(ids, approved, say);
      say(`${cases.length} approved case(s), ${story.execution_story.instructions.length} instruction(s), ${adoIds.size} published ADO test case(s)`);
      abortCheck();

      const project = this.config.project;
      const caseIds = approved;
      // Supplied identifiers reach the session only as gateway tokens. The values stay here and in the gateway; a credential is never offered.
      const items = story.test_data_required.filter((d) => d.kind === 'identifier' && d.status === 'supplied' && d.value);
      const plainOf = new Map<string, { label: string; id: string }>();
      for (const d of items) { const p = plainIdentifier(d.value as string, `${d.name} ${d.description}`); if (p) plainOf.set(d.name, p); }
      const individual = [...items.map((d) => ({ name: d.name, value: d.value as string })), ...[...plainOf].map(([name, p]) => ({ name: plainIdName(name), value: p.id }))];
      const shared = sharedValueGroups(individual);
      const gatewayValues = [...shared.map((g) => ({ name: g.token, value: g.value })), ...individual];
      const sharedFor = (name: string): Record<string, unknown> => {
        const canonical = shared.find((g) => g.names.includes(name));
        const plain = plainOf.has(name) ? shared.find((g) => g.names.includes(plainIdName(name))) : undefined;
        return { ...(canonical ? { sharedToken: suppliedToken(canonical.token), sameRecordAs: canonical.names.filter((n) => n !== name) } : {}), ...(plain ? { sharedPlainIdToken: suppliedToken(plain.token) } : {}) };
      };
      const explorationSteps: StoryStep[] = story.execution_story.instructions.map((i) => ({ order: i.order, dataRefs: [...i.data_refs, ...i.data_refs.filter((n) => plainOf.has(n)).map(plainIdName), ...shared.filter((g) => g.names.some((n) => i.data_refs.includes(n) || i.data_refs.filter((m) => plainOf.has(m)).map(plainIdName).includes(n))).map((g) => g.token)] }));
      const testData = story.test_data_required.map((d: DataRequired) => ({
        name: d.name, descriptions: [d.description], kind: d.kind, valueSupplied: d.status === 'supplied', neededByCases: d.test_case_ids.filter((id) => approved.includes(id)),
        // A token the session types into a field; the gateway substitutes the value. Null when no value is supplied: it must not be invented.
        token: d.kind === 'identifier' && d.status === 'supplied' && d.value ? suppliedToken(d.name) : null,
        ...(plainOf.has(d.name) ? { plainIdToken: suppliedToken(plainIdName(d.name)), plainIdLabel: plainOf.get(d.name)!.label } : {}), ...sharedFor(d.name),
      }));
      const approvedCases = cases.map((c) => {
        const k = c.case;
        return { localCaseId: c.localCaseId, title: k.title, objective: k.objective, product: k.product, functionalArea: k.functionalArea, priority: k.priority, category: k.category, preconditions: k.preconditions, steps: k.steps, requirementIds: k.requirementIds, scenarioIds: k.scenarioIds, executionFeasibility: k.executionFeasibility, feasibilityNotes: k.feasibilityNotes, blockers: k.blockers };
      });
      const executionStory = {
        title: story.execution_story.title, summary: story.execution_story.summary,
        instructions: story.execution_story.instructions.map((i) => ({ order: i.order, instruction: i.instruction, expected_result: i.expected_result, test_case_ids: i.test_case_ids, requirement_ids: i.requirement_ids, data_refs: i.data_refs })),
        casesCovered: story.test_cases_covered,
      };

      sessionDir = mkdtempSync(path.join(os.tmpdir(), 'gatekeeper-pwplan-session-'));
      const wrapped: PlanProgress = { ...(progress.signal ? { signal: progress.signal } : {}), stage, log: (m, l) => say(m, l) };
      const messages: Record<number, string> = { 2: 'Starting the browser for exploration (guarded)', 3: 'Signing in (automated)', 4: 'Exploring the application interactively (synthetic environment; supplied data by token; no destructive actions)' };
      const session = await this.planner.discover({
        storyId: ids.storyId, runId: ids.runId, environment, cases, caseIds, attemptKey: token, sessionDir, progress: wrapped,
        exploration: { supplied: gatewayValues, steps: explorationSteps },
        hooks: {
          step: (n) => { abortCheck(); lastStage = messages[n] ?? PLAN_STEPS[n - 1] ?? lastStage; say(lastStage); stage(stepStage(n, PLAN_STEPS[n - 1] ?? '')); },
        },
        blocks: (applications) => deepRedact({
          context: { storyId: ids.storyId, generationRunId: ids.runId, executionId: ids.executionId, environment, browser: project.browserChannel, exploration: 'interactive', applications },
          approvedCases, testData, project: promptProjectContext(project, 'planning'), applicationKnowledge: applicationKnowledge(project), executionStory, clarifications: story.clarifications?.context ?? null,
        }, values),
      });

      lastStage = 'Validating the plan';
      say('Validating the plan');
      stage('Playwright plan: validating the plan');
      abortCheck();
      const parsed = PlaywrightPlanOutput.safeParse(session.structured);
      if (!parsed.success) throw new StepFailure('invalid-output', 'The planner output does not match the plan schema, so no plan was saved.', parsed.error.issues.slice(0, 20).map((i) => safeMessage(`${i.path.join('.') || 'output'}: ${i.message}`, 160)));
      const issues = [
        ...validateOutput(parsed.data, { storyId: ids.storyId, runId: ids.runId, environment, caseIds, stepCounts: new Map(cases.map((x) => [x.localCaseId, x.case.steps.length])), applications: project.applications.map((a) => a.id) }),
        ...validateStoryPlan(parsed.data, cases, new Set(story.test_data_required.map((d) => d.name.trim().toLowerCase()))),
      ];
      if (issues.length) throw new StepFailure('invalid-output', 'The planner output was refused, so no plan was saved.', issues.slice(0, 20));
      const markdown = redactValues(renderExecutionPlan(parsed.data, { storyId: ids.storyId, runId: ids.runId, executionId: ids.executionId, environment, project: project.displayName, cases, adoIds, story }), values);

      lastStage = 'Saving the plan';
      say('Saving the plan');
      stage('Playwright plan: saving the plan');
      abortCheck();
      await this.store.completePlan(ids, token, markdown);
      say('Plan saved successfully');
      return { status: 'succeeded', failure: null };
    } catch (error) {
      const cancelled = error instanceof Cancelled || progress.signal?.aborted === true;
      const failure = cancelled ? { kind: 'cancelled', message: 'cancelled' }
        : error instanceof StepFailure ? { kind: error.kind, message: [error.message, ...error.issues.slice(0, 3)].join(' | ') }
        : error instanceof ExecuteError ? { kind: error.code, message: error.message }
        : { kind: 'internal', message: error instanceof Error ? error.message : String(error) };
      const message = safeMessage(redactValues(failure.message, values));
      say(cancelled ? 'Planning cancelled' : `Planning failed: ${message}`, cancelled ? 'warn' : 'error');
      if (token) { try { await this.store.fail(ids, token, 'plan', lastStage, message); } catch { /* the state already moved on; nothing else to record */ } }
      return { status: cancelled ? 'cancelled' : 'failed', failure: { kind: failure.kind, message } };
    } finally {
      if (sessionDir) { try { rmSync(sessionDir, { recursive: true, force: true }); } catch { /* ignore */ } }
    }
  }

  /**
   * Verified ADO test case IDs, from the publication registry of the story: a case counts only with exactly one entry of this generation run that
   * is published, verified and has an ADO ID (the rule of the result publication). Publication stays optional; anything else is "not published".
   */
  private adoIds(ids: StoryIds, approved: readonly string[], say: (m: string, level?: 'info' | 'warn' | 'error') => void): Map<string, number> {
    const out = new Map<string, number>();
    let entries: ReturnType<RegistryStore['read']>['entries'];
    try { entries = this.registry.read(ids.storyId).entries.filter((e) => e.generationRunId === ids.runId); } catch {
      say('The publication registry could not be read; cases are shown as not published.', 'warn');
      return out;
    }
    for (const id of approved) {
      const e = entries.filter((x) => x.localCaseId === id && x.adoTestCaseId !== null);
      if (e.length === 1 && e[0].status === 'published' && e[0].verification === 'verified') out.set(id, e[0].adoTestCaseId as number);
    }
    return out;
  }
}
