import { randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runBrowserSession, type BrowserSessionResult } from '../browser/agent';
import { waitForApplication, type AuthObservation } from '../browser/auth';
import { browserEnvSources, loadEnvironmentBrowserConfig, requireAutoSignIn, type AppTarget, type BrowserCheckConfig } from '../browser/config';
import { edgeVersion as installedEdgeVersion } from '../browser/edge';
import type { EnvironmentPolicy } from '../browser/environments';
import { EXECUTION_TOOL_NAMES, EXECUTION_WITHHELD_NAMES, ExecutionGateway, STORY_SELECT_TEXT_TOOL, serveGateway, storyStepId, type RunningGateway, type StoryStep } from '../browser/gateway';
import { McpHttpClient } from '../browser/mcpClient';
import { startEdgeSession, type EdgeSession, type EdgeSessionOptions } from './edgeSession';
import { lockProfile, startBrowserServer, type BrowserServerOptions, type RunningBrowserServer } from '../browser/mcpServer';
import type { GatekeeperConfig } from '../config';
import { hashOf, sha256 } from '../publish/store';
import { decisionOf, type WorkingCase, type WorkspaceService } from '../publish/workspace';
import { textProblems } from '../resources/checks';
import type { ReviewService } from '../review/service';
import { bindingOf, clarificationStatus, projectClarifications, type ClarificationContext, type ClarificationStatus } from '../review/clarifications';
import { executionKnowledge, knowledgeBinding, knowledgeStatus, type KnowledgeStatus } from './projectKnowledge';
import { referenceDataFor } from './referenceData';
import { BROWSER_TOOL_PREFIX, type ClaudeRunOutcome, type ClaudeRunRequest } from '../runtime/claude';
import { applicationKnowledge, applicationOf, environmentChoices, ProjectError, projectEnvironment, promptProjectContext } from '../../projects/context';
import { playwrightPlanPrompt, playwrightPlanSystemPrompt, type PlaywrightPlanBlocks } from './prompt';
import { EXECUTE_SCHEMA_VERSION, PlaywrightPlanOutput, playwrightPlanJsonSchema, type ExecuteState, type PlannerAttempt } from './schema';
import { ExecuteError, ExecuteStore } from './store';

/**
 * PlaywrightPlanService (Playwright Tests workflow, Stage E2): one planner attempt for one run.
 *
 * The attempt runs the existing guarded, read-only browser path: it locks the environment's Edge profile, starts the pinned Playwright MCP
 * server, checks sign-in with the trusted checkpoint (automated sign-in with the dedicated test account is mandatory; there is no manual
 * sign-in and MFA is never bypassed), and starts one discovery session with only the read-only discovery tools behind the browser guard. The session
 * returns structured JSON; the backend validates it against the approved cases and renders the plan text itself. The session writes no file.
 *
 * Only approved cases and test data names, descriptions and supplied status reach the session: never a value, a secret or a credential.
 * Everything is stored under `<run>/execute/`. A new attempt never replaces an earlier revision, and a failed attempt writes only its own
 * record. Stage E3 (saveEdit, approve, revoke) creates `plan.md` only on approval.
 */

export const PLAN_STEPS = [
  'Collecting the approved cases and test data names',
  'Starting the browser (guarded, read-only)',
  'Checking sign-in',
  'Exploring the application and planning (read-only browser session)',
  'Validating the plan',
  'Saving the plan revision',
] as const;
export const PLAN_STEP_COUNT = PLAN_STEPS.length;
/** The job stage text of step n: the Workspace reads the "n/6" from it, so it is the real step reached. */
export const stepStage = (n: number, name: string): string => `Playwright plan ${n}/${PLAN_STEP_COUNT}: ${name}`;

/** What the job gives the service: stage and log reporting, and cancellation. Matches the Workspace job context. */
export interface PlanProgress {
  signal?: AbortSignal;
  stage: (name: string) => void;
  log: (message: string, level?: 'info' | 'warn' | 'error') => void;
}

/** What a discovery needs from its caller: the attempt it belongs to, a session folder, the prompt blocks and the step and record hooks. */
export interface DiscoveryHooks {
  step: (n: number) => void;
  signIn?: (s: NonNullable<PlannerAttempt['signIn']>) => void;
  session?: (s: BrowserSessionResult) => void;
}
/**
 * Interactive exploration (the Playwright planner). The session no longer talks to the Playwright server directly: it talks to a local
 * ExecutionGateway in story mode, which holds the supplied test data values, substitutes them for <supplied:NAME> tokens, masks them in every
 * response, allows a change only on a record that the supplied data owns and refuses every control that deletes or discards data.
 */
export interface ExplorationInput {
  /** The supplied test data (name and value). Values stay in the backend; the session sees tokens only. */
  supplied: Array<{ name: string; value: string }>;
  /** The execution story's steps, as trace labels (STEP-n) with the data names each uses. */
  steps: StoryStep[];
}
export interface DiscoveryInput {
  storyId: number;
  runId: string;
  environment: string;
  cases: WorkingCase[];
  caseIds: string[];
  /** Names the temporary output folder. */
  attemptKey: string;
  sessionDir: string;
  progress: PlanProgress;
  hooks: DiscoveryHooks;
  /** Builds the prompt blocks once the applications to explore are known. */
  blocks: (applications: Array<{ id: string; label: string; url: string }>) => PlaywrightPlanBlocks;
  /** Absent: the read-only discovery the run-level planner always had. */
  exploration?: ExplorationInput;
}

export interface PlaywrightPlanDeps {
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  edgeVersion?: () => string | null;
  browserConfig?: (environment: string) => BrowserCheckConfig;
  environmentPolicy?: EnvironmentPolicy;
  startServer?: (opts: BrowserServerOptions) => Promise<RunningBrowserServer>;
  /** Starts Edge itself for the agent sign-in so it can be closed gracefully (the session survives only a graceful close). Absent with an injected `startServer`: the server then owns the browser, as before. */
  startEdge?: (opts: EdgeSessionOptions) => Promise<EdgeSession>;
  client?: (url: string) => McpHttpClient;
  lockProfile?: (profileDir: string) => () => void;
  runSession?: typeof runBrowserSession;
  /** Claude runner (the Workspace job's runner, or a fake in tests). */
  run?: (r: ClaudeRunRequest) => Promise<ClaudeRunOutcome>;
  executable?: string;
}

export interface PlanOutcome {
  status: 'succeeded' | 'failed' | 'cancelled';
  attemptId: string;
  planRevision: number | null;
  failure: { kind: string; message: string } | null;
}

export class StepFailure extends Error {
  constructor(readonly kind: string, message: string, readonly issues: string[] = []) { super(message); }
}
export class Cancelled extends Error {}

/** Removes absolute paths, e-mail addresses and long token-like strings from a message, and bounds it. */
export function safeMessage(text: string, max = 300): string {
  return text
    .replace(/[A-Za-z]:[\\/][^\s"')]*/g, '<path>')
    .replace(/(?:^|[\s(=])\/(?:Users|home|var|tmp|private|opt|etc)\/[^\s"')]*/g, ' <path>')
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '<email>')
    .replace(/\b[A-Za-z0-9_+/=-]{32,}\b/g, '<redacted>')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

const MAX_PLAN_CHARS = 200_000;

/** The typed acknowledgement: a person's name, one line, 1-200 characters. Never used as authentication. */
function ackName(raw: string, verb: string): string {
  const name = oneLine(raw);
  if (!name) throw new ExecuteError('invalid-input', `Type your name to confirm ${verb} the plan.`);
  if (name.length > 200) throw new ExecuteError('invalid-input', 'The name is longer than 200 characters.');
  return name;
}

const oneLine = (s: string): string => s.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();

/**
 * The Review answers that apply to a run-level plan's cases now, compared with the ones the plan was made with (its state's binding). A plan
 * made before they were used is stale once an answered clarification applies. Reads only.
 */
export function planClarifications(review: Pick<ReviewService, 'agentContext'>, state: ExecuteState): ClarificationStatus & { context: ClarificationContext } {
  const context = projectClarifications(review.agentContext(state.storyId, state.runId), state.cases.map((c) => c.localCaseId));
  return { ...clarificationStatus(state.clarifications, context, 'plan'), context };
}

/** Whether the project knowledge files are still the ones a run-level plan was made with. A plan without a binding is not stale for knowledge. */
export function planKnowledge(project: GatekeeperConfig['project'], state: ExecuteState): KnowledgeStatus {
  return knowledgeStatus(state.knowledge, knowledgeBinding(project), 'plan');
}

export class PlaywrightPlanService {
  private readonly store: ExecuteStore;
  private readonly now: () => Date;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly config: GatekeeperConfig, private readonly review: ReviewService, private readonly workspaces: Pick<WorkspaceService, 'read'>, private readonly deps: PlaywrightPlanDeps = {}) {
    this.store = new ExecuteStore(config);
    this.now = deps.now ?? (() => new Date());
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /** Checks everything that can be refused before a job starts: the environment, and that there are approved cases. Reads only. */
  preflight(storyId: number, runId: string, environment: string): { environment: string; cases: WorkingCase[] } {
    let env: string;
    try { env = projectEnvironment(this.config.project, environment); } catch (error) {
      if (error instanceof ProjectError) throw new ExecuteError('invalid-input', error.message);
      throw error;
    }
    if (!environmentChoices(this.config.project).find((c) => c.key === env)?.selectable) throw new ExecuteError('invalid-input', `Environment "${env}" cannot be planned against.`);
    this.review.executeInputs(storyId, runId); // verifies that the run exists and is usable by this project
    const ws = this.workspaces.read(storyId, runId);
    const cases = (ws?.cases ?? []).filter((c) => decisionOf(c) === 'approved');
    if (cases.length === 0) throw new ExecuteError('invalid-state', 'There are no approved test cases in this run. Approve cases in Review first.');
    const state = this.store.readState(storyId, runId);
    if (state?.status === 'approved') throw new ExecuteError('invalid-state', 'This run already has an approved plan. Revoke the approval first to plan again.');
    return { environment: env, cases };
  }

  // ------------------------------------------------------------------------------------------------ Stage E3: edit, approve, revoke

  /**
   * Saves an edited plan as a NEW revision (plan-rNNNN.md, write-once). If the plan was approved, the approval ends: `plan.md` is removed
   * (revisions are never changed) and the state returns to draft. `actor` is the authenticated Workspace identity.
   */
  async saveEdit(input: { storyId: number; runId: string; expectedRevision: number; markdown: string; actor: string }): Promise<{ planRevision: number; planSha256: string; approvalEnded: boolean }> {
    const { storyId, runId } = input;
    this.review.executeInputs(storyId, runId);
    const markdown = input.markdown.replace(/\r\n?/g, '\n');
    if (!markdown.trim()) throw new ExecuteError('invalid-input', 'The plan text is empty.');
    if (markdown.length > MAX_PLAN_CHARS) throw new ExecuteError('invalid-input', `The plan text is longer than ${MAX_PLAN_CHARS} characters.`);
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(markdown)) throw new ExecuteError('invalid-input', 'The plan text contains control characters.');
    const problems = textProblems(markdown, 0, false);
    if (problems.length) throw new ExecuteError('invalid-input', `The plan text appears to contain ${problems.join(', ')}; it was not saved.`);
    return this.store.mutate(storyId, runId, () => {
      const state = this.requireState(storyId, runId, input.expectedRevision);
      if (state.status === 'planning') throw new ExecuteError('invalid-state', 'A planner attempt is running; wait for it to finish before editing the plan.');
      if (state.planRevision === null) throw new ExecuteError('invalid-state', 'There is no plan to edit yet.');
      const missing = state.cases.map((c) => c.localCaseId).filter((id) => !markdown.includes(id));
      if (missing.length) throw new ExecuteError('invalid-input', `The plan must keep every planned case; missing: ${missing.join(', ')}.`);
      const at = this.now().toISOString();
      const revision = this.store.nextRevision(storyId, runId, state);
      const planSha256 = this.store.writeRevision(storyId, runId, revision, markdown);
      const approvalEnded = state.approved !== null;
      if (approvalEnded) this.store.removePlanMd(storyId, runId);
      const next: ExecuteState = { ...state, revision: state.revision + 1, status: 'draft', planRevision: revision, approved: null, updatedAt: at };
      this.store.writeState(next);
      this.store.appendAudit(storyId, runId, { at, actor: input.actor, action: 'plan-edited', workspaceRevision: next.revision, details: { planRevision: revision, planSha256, basedOn: state.planRevision, approvalEnded } });
      return { planRevision: revision, planSha256, approvalEnded };
    });
  }

  /**
   * Approves one plan revision. Any authenticated Workspace user may approve (no reviewer list). `actor` comes from the Workspace session;
   * `typedName` is only the person's acknowledgement. Writes `plan.md` atomically, then records the approval bound to the revision and its hash.
   */
  async approve(input: { storyId: number; runId: string; expectedRevision: number; planRevision: number; typedName: string; actor: string }): Promise<{ planRevision: number; planSha256: string }> {
    const { storyId, runId } = input;
    this.review.executeInputs(storyId, runId);
    const typedName = ackName(input.typedName, 'approving');
    return this.store.mutate(storyId, runId, () => {
      const state = this.requireState(storyId, runId, input.expectedRevision);
      if (state.status !== 'draft' || state.planRevision === null) throw new ExecuteError('invalid-state', 'Only a draft plan can be approved.');
      if (state.planRevision !== input.planRevision) throw new ExecuteError('invalid-state', `The newest plan is revision ${state.planRevision}, not ${input.planRevision}. Reload and review it.`);
      const text = this.store.readRevision(storyId, runId, state.planRevision);
      if (text === null) throw new ExecuteError('invalid-state', 'The plan revision file is missing; it is not repaired.');
      // The plan was written for specific approved case revisions: refuse if they changed since.
      const current = (this.workspaces.read(storyId, runId)?.cases ?? []).filter((c) => decisionOf(c) === 'approved').map((c) => `${c.localCaseId}:${c.revision}:${c.contentHash}`).sort();
      const bound = state.cases.map((c) => `${c.localCaseId}:${c.revision}:${c.contentHash}`).sort();
      if (current.length !== bound.length || current.some((v, i) => v !== bound[i])) throw new ExecuteError('invalid-state', 'The approved test cases changed after this plan was made. Plan again before approving.');
      const clar = planClarifications(this.review, state);
      if (clar.stale) throw new ExecuteError('invalid-state', clar.reason ?? 'Review answers changed after this plan was made. Plan again before approving.');
      const know = planKnowledge(this.config.project, state);
      if (know.stale) throw new ExecuteError('invalid-state', know.reason ?? 'Project knowledge changed after this plan was made. Plan again before approving.');
      const at = this.now().toISOString();
      const planSha256 = sha256(text);
      this.store.writePlanMd(storyId, runId, text);
      try {
        const next: ExecuteState = { ...state, revision: state.revision + 1, status: 'approved', approved: { planRevision: state.planRevision, planSha256, approvedBy: input.actor, acknowledgedName: typedName, approvedAt: at }, updatedAt: at };
        this.store.writeState(next);
        this.store.appendAudit(storyId, runId, { at, actor: input.actor, action: 'plan-approved', workspaceRevision: next.revision, details: { planRevision: state.planRevision, planSha256, acknowledgedName: typedName } });
      } catch (error) { this.store.removePlanMd(storyId, runId); throw error; }
      return { planRevision: state.planRevision, planSha256 };
    });
  }

  /** Ends an approval: removes `plan.md` (revisions stay) and returns to draft. Same identity model as approval. */
  async revoke(input: { storyId: number; runId: string; expectedRevision: number; typedName: string; actor: string }): Promise<void> {
    const { storyId, runId } = input;
    this.review.executeInputs(storyId, runId);
    const typedName = ackName(input.typedName, 'revoking');
    await this.store.mutate(storyId, runId, () => {
      const state = this.requireState(storyId, runId, input.expectedRevision);
      if (state.status !== 'approved' || !state.approved) throw new ExecuteError('invalid-state', 'This plan is not approved.');
      const at = this.now().toISOString();
      this.store.removePlanMd(storyId, runId);
      const next: ExecuteState = { ...state, revision: state.revision + 1, status: 'draft', approved: null, updatedAt: at };
      this.store.writeState(next);
      this.store.appendAudit(storyId, runId, { at, actor: input.actor, action: 'plan-approval-revoked', workspaceRevision: next.revision, details: { planRevision: state.approved.planRevision, planSha256: state.approved.planSha256, acknowledgedName: typedName } });
    });
  }

  private requireState(storyId: number, runId: string, expectedRevision: number): ExecuteState {
    const state = this.store.readState(storyId, runId);
    if (!state) throw new ExecuteError('not-found', 'No plan has been started for this run.');
    if (state.revision !== expectedRevision) throw new ExecuteError('invalid-state', `The plan changed since you loaded it (expected revision ${expectedRevision}, current ${state.revision}). Reload and try again.`);
    return state;
  }

  private browserConfig(environment: string): BrowserCheckConfig {
    const project = this.config.project;
    const policy = this.deps.environmentPolicy ?? project.environmentPolicy;
    return (this.deps.browserConfig ?? ((e: string) => loadEnvironmentBrowserConfig(e, browserEnvSources(this.config.repoRoot, process.env, project), this.config.repoRoot, policy, project)))(environment);
  }

  async plan(input: { storyId: number; runId: string; environment: string; actor: string; progress: PlanProgress }): Promise<PlanOutcome> {
    const { storyId, runId, progress } = input;
    const { environment, cases } = this.preflight(storyId, runId, input.environment);
    const project = this.config.project;
    const caseIds = cases.map((c) => c.localCaseId);
    const planner = this.review.executeInputs(storyId, runId);

    // ---- step 1: the inputs. Names, descriptions and supplied status only: never a value.
    const testData = planner.testData.filter((d) => d.caseIds.some((id) => caseIds.includes(id)))
      .map((d) => ({ name: d.name, descriptions: d.descriptions, kind: d.kind, valueSupplied: d.status === 'supplied', neededByCases: d.caseIds.filter((id) => caseIds.includes(id)) }));
    const approvedCases = cases.map((c) => {
      const k = c.case;
      return { localCaseId: c.localCaseId, title: k.title, objective: k.objective, product: k.product, functionalArea: k.functionalArea, priority: k.priority, category: k.category, preconditions: k.preconditions, steps: k.steps, requirementIds: k.requirementIds, scenarioIds: k.scenarioIds, executionFeasibility: k.executionFeasibility, feasibilityNotes: k.feasibilityNotes, blockers: k.blockers };
    });
    const bound = cases.map((c) => ({ localCaseId: c.localCaseId, revision: c.revision, contentHash: c.contentHash }));
    const dataDigest = hashOf(testData);
    // The Review answers that apply to these cases, frozen for this attempt: the planner receives exactly these and the plan binds their digest.
    const clarifications = projectClarifications(this.review.agentContext(storyId, runId), caseIds);
    const knowledge = executionKnowledge(project);
    const referenceData = referenceDataFor(this.config, storyId, runId, cases);

    const startedAt = this.now();
    const attemptId = await this.store.mutate(storyId, runId, () => {
      const state = this.store.readState(storyId, runId);
      if (state?.status === 'approved') throw new ExecuteError('invalid-state', 'This run already has an approved plan.');
      const at = startedAt.toISOString();
      // An attempt left "running" by a process that stopped is closed; nothing else about it is changed.
      for (const id of this.store.attemptIds(storyId, runId)) {
        const old = this.store.readAttempt(storyId, runId, id);
        if (old?.status === 'running') {
          this.store.writeAttempt({ ...old, status: 'interrupted', endedAt: at, durationMs: Math.max(0, startedAt.getTime() - Date.parse(old.startedAt)), failure: { step: old.stages.at(-1)?.step ?? null, kind: 'interrupted', message: 'The process stopped before this attempt finished.' } });
          this.store.appendAudit(storyId, runId, { at, actor: 'gatekeeper', action: 'attempt-interrupted', workspaceRevision: state?.revision ?? null, details: { attemptId: id } });
        }
      }
      const id = this.store.nextAttemptId(storyId, runId);
      this.store.writeAttempt(this.newAttempt(storyId, runId, id, environment, caseIds, at));
      const next: ExecuteState = state
        ? { ...state, revision: state.revision + 1, status: 'planning', environment, latestAttempt: id, updatedAt: at }
        : { schemaVersion: EXECUTE_SCHEMA_VERSION, ...(project.id ? { project: project.id } : {}), storyId, runId, revision: 1, status: 'planning', environment, planRevision: null, approved: null, cases: [], dataDigestSha256: null, latestGeneration: null, latestAttempt: id, createdAt: at, updatedAt: at };
      this.store.writeState(next);
      this.store.appendAudit(storyId, runId, { at, actor: input.actor, action: 'plan-requested', workspaceRevision: next.revision, details: { attemptId: id, environment, cases: caseIds } });
      return id;
    });

    let att = this.store.readAttempt(storyId, runId, attemptId)!;
    const persist = (): void => this.store.writeAttempt(att);
    const step = (n: number): void => {
      if (progress.signal?.aborted) throw new Cancelled();
      const name = PLAN_STEPS[n - 1];
      att = { ...att, stages: [...att.stages, { step: n, name, at: this.now().toISOString() }] };
      persist();
      progress.stage(stepStage(n, name));
    };

    const saved: { revision: number | null; sha: string | null } = { revision: null, sha: null };
    let failure: StepFailure | null = null;
    let cancelled = false;
    try {
      step(1);
      const session = await this.discover({
        storyId, runId, environment, cases, caseIds, attemptKey: attemptId, sessionDir: this.store.sessionDir(storyId, runId, attemptId), progress,
        hooks: { step, signIn: (s) => { att = { ...att, signIn: s }; persist(); }, session: (s) => { att = { ...att, session: summarize(s) }; persist(); } },
        blocks: (applications) => ({
          context: { storyId, generationRunId: runId, environment, browser: project.browserChannel, applications },
          approvedCases, testData, project: promptProjectContext(project, 'planning'),           applicationKnowledge: applicationKnowledge(project), clarifications, projectKnowledge: knowledge, referenceData,
        }),
      });

      // ---- step 5: validate before anything is stored.
      step(5);
      const parsed = PlaywrightPlanOutput.safeParse(session.structured);
      if (!parsed.success) throw new StepFailure('invalid-output', 'The planner output does not match the plan schema, so no revision was saved.', parsed.error.issues.slice(0, 20).map((i) => safeMessage(`${i.path.join('.') || 'output'}: ${i.message}`, 280)));
      const issues = validateOutput(parsed.data, { storyId, runId, environment, caseIds, stepCounts: new Map(cases.map((x) => [x.localCaseId, x.case.steps.length])), applications: project.applications.map((a) => a.id) });
      if (issues.length) throw new StepFailure('invalid-output', 'The planner output was refused, so no revision was saved.', issues);
      const markdown = renderPlan(parsed.data, { storyId, runId, environment, project: project.displayName, titles: new Map(cases.map((x) => [x.localCaseId, x.case.title])), order: caseIds });

      // ---- step 6: the immutable revision, then the state, the attempt record and the audit.
      step(6);
      await this.store.mutate(storyId, runId, () => {
        const state = this.store.readState(storyId, runId);
        const n = this.store.nextRevision(storyId, runId, state);
        saved.sha = this.store.writeRevision(storyId, runId, n, markdown);
        saved.revision = n;
      });
    } catch (error) {
      if (error instanceof Cancelled || progress.signal?.aborted) cancelled = true;
      else failure = error instanceof StepFailure ? error : new StepFailure('internal', safeMessage(error instanceof Error ? error.message : String(error)));
      if (failure && failure instanceof StepFailure && failure.issues.length) att = { ...att, issues: failure.issues };
    }

    const endedAt = this.now();
    const status: PlanOutcome['status'] = cancelled ? 'cancelled' : failure ? 'failed' : 'succeeded';
    const failed = failure as StepFailure | null;
    const final: PlannerAttempt = {
      ...att, status, endedAt: endedAt.toISOString(), durationMs: Math.max(0, endedAt.getTime() - startedAt.getTime()),
      planRevision: status === 'succeeded' ? saved.revision : null, planSha256: status === 'succeeded' ? saved.sha : null,
      failure: failed ? { step: att.stages.at(-1)?.step ?? null, kind: failed.kind, message: safeMessage(failed.message, 400) } : cancelled ? { step: att.stages.at(-1)?.step ?? null, kind: 'cancelled', message: 'The attempt was cancelled; the browser and the profile lock were released.' } : null,
    };
    await this.store.mutate(storyId, runId, () => {
      const at = endedAt.toISOString();
      const state = this.store.readState(storyId, runId);
      this.store.writeAttempt(final);
      if (state) {
        // A failed or cancelled attempt never touches an earlier revision: the plan stays what it was, or "failed" when there is none.
        const keep = state.planRevision !== null;
        const next: ExecuteState = status === 'succeeded'
          ? { ...state, revision: state.revision + 1, status: 'draft', environment, planRevision: saved.revision, approved: null, cases: bound, dataDigestSha256: dataDigest, clarifications: bindingOf(clarifications), knowledge: knowledgeBinding(project), latestAttempt: attemptId, updatedAt: at }
          : { ...state, revision: state.revision + 1, status: keep ? 'draft' : 'failed', latestAttempt: attemptId, updatedAt: at };
        this.store.writeState(next);
        this.store.appendAudit(storyId, runId, { at, actor: status === 'succeeded' ? input.actor : 'gatekeeper', action: status === 'succeeded' ? 'plan-saved' : status === 'cancelled' ? 'plan-cancelled' : 'plan-failed', workspaceRevision: next.revision, details: { attemptId, ...(status === 'succeeded' ? { planRevision: saved.revision, planSha256: saved.sha, cases: caseIds } : { kind: final.failure?.kind ?? null }) } });
      }
    });
    return { status, attemptId, planRevision: final.planRevision, failure: final.failure ? { kind: final.failure.kind, message: final.failure.message } : null };
  }

  /**
   * The guarded, read-only browser discovery of a planner attempt (steps 2-4), shared by the run-level planner and the execution-story planner:
   * the environment's Edge profile is locked, the pinned Playwright MCP server starts, the trusted checkpoint signs in (automated sign-in is
   * mandatory; no person is waited for) and one discovery session with only the read-only tools returns the structured plan. The profile lock,
   * the client, the server and the temporary output are always released. Behaviour is the one the run-level planner always had.
   */
  async discover(input: DiscoveryInput): Promise<BrowserSessionResult> {
    const { storyId, runId, environment, cases, caseIds, progress, hooks } = input;
    const project = this.config.project;
    let server: RunningBrowserServer | null = null;
    let client: McpHttpClient | null = null;
    let unlock: (() => void) | null = null;
    const outDir = path.join(os.tmpdir(), `gatekeeper-playwright-plan-${input.attemptKey}-${randomBytes(3).toString('hex')}`);
    try {
    // ---- step 2: the browser. Edge only, profile lock, local server.
    hooks.step(2);
    let bcfg: BrowserCheckConfig;
    try { bcfg = this.browserConfig(environment); } catch (error) { throw new StepFailure('configuration', `The browser settings for ${environment} are not usable: ${safeMessage((error as Error).message)}`); }
    try { requireAutoSignIn(bcfg); } catch (error) { throw new StepFailure('configuration', safeMessage((error as Error).message)); }
    const edge = project.browserChannel === 'msedge' ? (this.deps.edgeVersion ?? installedEdgeVersion)() : null;
    if (project.browserChannel === 'msedge' && !edge) throw new StepFailure('browser-missing', 'Microsoft Edge is not installed; it is mandatory (no fallback browser).');
    try { unlock = (this.deps.lockProfile ?? lockProfile)(bcfg.profileDir); } catch (error) { throw new StepFailure('profile-in-use', `The browser profile is in use: ${safeMessage((error as Error).message)}`); }
    try {
      server = await (this.deps.startServer ?? startBrowserServer)({
        version: bcfg.mcpVersion, browser: bcfg.browser, ...(project.legacyNamespace ? {} : { permittedChannels: project.policy.browser.channels }), profileDir: bcfg.profileDir, outputDir: outDir, headless: bcfg.headless,
        navigationTimeoutMs: bcfg.timeoutMs, actionTimeoutMs: 10_000,
        // Interactive exploration may select text through the gateway's own, verified tool; this capability is what its mouse drag needs.
        ...(input.exploration ? { capabilities: ['vision'] as const } : {}),
      });
      client = (this.deps.client ?? ((u: string) => new McpHttpClient(u, { timeoutMs: bcfg.timeoutMs + 15_000 })))(server.url);
      await client.connect();
    } catch (error) { throw new StepFailure('server-start', `The Playwright MCP server could not start: ${safeMessage((error as Error).message)}`); }
    const c = client;
    const tools = new Set((await c.listTools()).map((t) => t.name));
    const missing = ['browser_navigate', 'browser_tabs', 'browser_snapshot'].filter((t) => !tools.has(t));
    if (missing.length) throw new StepFailure('server-start', `Playwright MCP lacks required tools: ${missing.join(', ')}.`);

    // ---- step 3: sign-in. Automated sign-in is mandatory: only the trusted checkpoint types the test account's credentials; no person is waited for.
    hooks.step(3);
    const needed = [...new Set(cases.map((x) => applicationOf(project, x.case.product)))].filter((id) => Object.prototype.hasOwnProperty.call(bcfg.apps, id));
    if (needed.length === 0) throw new StepFailure('no-application', 'None of the approved cases names an application with an approved route in this environment.');
    let required = false; let manual = false; let waited = 0; let last: AuthObservation['outcome'] = 'authenticated';
    for (const id of needed) {
      const target: AppTarget = bcfg.apps[id];
      await c.callTool('browser_navigate', { url: target.url });
      const obs = await waitForApplication(c, target, {
        appHosts: bcfg.appHosts, allowManual: false, waitMs: bcfg.authWaitMs, ssoEmail: null, prefillSsoEmail: false, autoSignIn: bcfg.autoSignIn, identityProviderHosts: bcfg.identityProviderHosts,
        now: () => this.now().getTime(), sleep: this.sleep, emailState: { entered: false }, ...(progress.signal ? { signal: progress.signal } : {}),
        notify: {
          error: (m) => progress.log(`Sign-in error: ${safeMessage(m)}`, 'error'),
          info: (t, d) => progress.log(`${safeMessage(t)} (${safeMessage(d)})`),
          action: () => undefined, // never called: there is no manual sign-in step
        },
      });
      required = required || obs.signInRequired; manual = manual || obs.manualStep; waited += obs.durationMs; last = obs.outcome;
      if (obs.outcome !== 'authenticated') {
        hooks.signIn?.({ required, manualStep: manual, outcome: obs.outcome, waitedMs: waited });
        if (progress.signal?.aborted) throw new Cancelled();
        throw new StepFailure('sign-in', obs.autoSignIn === 'blocked' ? `Automated sign-in to ${target.label} stopped (${obs.autoSignInReason ?? 'unknown'}). The planning attempt is Blocked; nothing was retried.` : obs.outcome === 'timeout'
          ? `Automated sign-in to ${target.label} did not finish in time. The planning attempt is Blocked; nothing was retried.`
          : `Sign-in to ${target.label} did not complete (${obs.outcome}).`);
      }
      progress.stage(stepStage(3, `${target.label} is signed in`));
    }
    hooks.signIn?.({ required, manualStep: manual, outcome: last, waitedMs: waited });

    // ---- step 4: the planner session (read-only discovery tools behind the browser guard).
    hooks.step(4);
    const blocks = input.blocks(needed.map((id) => ({ id, label: bcfg.apps[id].label, url: bcfg.apps[id].url })));
    // The skill sits beside the execution planner's skill (the configuration resolves the skills folder; nothing new is configured).
    const skillPath = path.resolve(path.dirname(this.config.execution.planSkillPath), '..', 'gatekeeper-playwright-plan', 'SKILL.md');
    let gateway: RunningGateway | null = null;
    let serverUrl = server.url;
    let interactive: { maxToolCalls: number; tools: string[]; withheldTools: string[]; policyExtra: Record<string, unknown>; snapshotMaxDepth: number } | null = null;
    if (input.exploration) {
      const ex = input.exploration;
      const stepIds = ex.steps.map((x) => storyStepId(x.order));
      const maxCalls = Math.min(400, Math.max(bcfg.maxToolCalls, ex.steps.length * 12));
      const literals = [...(bcfg.ssoEmail ? [bcfg.ssoEmail] : []), ...(bcfg.autoSignIn ? [bcfg.autoSignIn.reveal()] : [])];
      const envPolicy = this.deps.environmentPolicy ?? project.environmentPolicy;
      const gw = new ExecutionGateway(c, {
        environment: bcfg.environmentPolicy, policy: envPolicy, localCaseId: `exploration-${input.attemptKey}`, actions: [], maxCalls, snapshotMaxDepth: 6, literals, timeoutMs: bcfg.timeoutMs + 10_000,
        supplied: ex.supplied, story: { steps: ex.steps, noDestructive: true, selectText: true },
      }, {
        // Exploration stores no evidence; the gateway only needs an identifier for what it observed.
        saveEvidence: () => 'EV-EXPLORATION',
        onEvent: (e) => { if (e.decision === 'deny' || e.decision === 'error') progress.log(`Refused by the gateway (${e.tool}${e.actionId ? `, ${e.actionId}` : ''}): ${safeMessage(e.reason, 200)}`, 'warn'); },
        authCheckpoint: async () => false,
        locateScreenshot: () => null,
      }, this.now);
      gateway = await serveGateway(gw);
      serverUrl = gateway.url;
      interactive = {
        maxToolCalls: maxCalls, snapshotMaxDepth: 6,
        // No screenshots for the planner: the plan records what the page offers, not images of it.
        tools: [...EXECUTION_TOOL_NAMES.filter((t) => t !== 'browser_take_screenshot'), STORY_SELECT_TEXT_TOOL].map((t) => BROWSER_TOOL_PREFIX + t),
        withheldTools: [...EXECUTION_WITHHELD_NAMES, 'browser_take_screenshot'].map((t) => BROWSER_TOOL_PREFIX + t),
        // No supplied token may be a navigation target: values are record identifiers or search values, never URLs.
        policyExtra: { mode: 'execution', actionIds: stepIds, inputActionIds: stepIds, suppliedTokens: [] },
      };
    }
    let session: BrowserSessionResult;
    try {
    session = await (this.deps.runSession ?? runBrowserSession)(bcfg, {
      name: 'playwright-plan', sessionDir: input.sessionDir, serverUrl,
      ...(interactive ?? {}),
      systemPrompt: playwrightPlanSystemPrompt(storyId, runId, environment, caseIds, project.displayName, input.exploration !== undefined),
      prompt: playwrightPlanPrompt(skillPath, storyId, blocks), schema: playwrightPlanJsonSchema(),
      ...(this.deps.run ? { run: this.deps.run } : {}), ...(this.deps.executable ? { executable: this.deps.executable } : {}),
      ...(progress.signal ? { signal: progress.signal } : {}),
      session: { stage: 'PlaywrightPlanning', storyId, runId, toolProfile: 'browser' },
    });
    } finally { try { await gateway?.close(); } catch { /* ignore */ } }
    hooks.session?.(session);
    if (progress.signal?.aborted) throw new Cancelled();
    if (!session.ok) throw new StepFailure('session', `The planner session failed: ${safeMessage(session.failure ?? 'unknown')}`);
    return session;
    } finally {
      // Always: the client, the server, the profile lock and the temporary output are released, on success, failure and cancellation.
      try { await client?.close(); } catch { /* ignore */ }
      if (server) { try { await (server as RunningBrowserServer).stop(); } catch { /* ignore */ } }
      try { unlock?.(); } catch { /* ignore */ }
      try { rmSync(outDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }

  /**
   * Steps 2 and 3 of a planner attempt for the standalone Planner agent: lock the environment's Edge profile, start the pinned Playwright MCP
   * server, sign in with the trusted checkpoint (automated sign-in is mandatory; credentials stay in this process), then stop the server and the
   * client so the profile is free for the agent's own browser, and call `use` while the profile lock is still held. The lock is always released.
   * The agent never sees credentials; it receives only the signed-in profile and the approved hosts.
   */
  async withSignedInProfile<T>(input: Pick<DiscoveryInput, 'environment' | 'cases' | 'attemptKey' | 'progress' | 'hooks'>, use: (browser: { bcfg: BrowserCheckConfig; startUrl: string; cdpEndpoint?: string }) => Promise<T>): Promise<T> {
    const { environment, cases, progress, hooks } = input;
    const project = this.config.project;
    let server: RunningBrowserServer | null = null;
    let client: McpHttpClient | null = null;
    let unlock: (() => void) | null = null;
    let edgeSession: EdgeSession | null = null;
    const outDir = path.join(os.tmpdir(), `gatekeeper-planner-agent-signin-${input.attemptKey}-${randomBytes(3).toString('hex')}`);
    try {
      hooks.step(2);
      let bcfg: BrowserCheckConfig;
      try { bcfg = this.browserConfig(environment); } catch (error) { throw new StepFailure('configuration', `The browser settings for ${environment} are not usable: ${safeMessage((error as Error).message)}`); }
      try { requireAutoSignIn(bcfg); } catch (error) { throw new StepFailure('configuration', safeMessage((error as Error).message)); }
      const edge = project.browserChannel === 'msedge' ? (this.deps.edgeVersion ?? installedEdgeVersion)() : null;
      if (project.browserChannel === 'msedge' && !edge) throw new StepFailure('browser-missing', 'Microsoft Edge is not installed; it is mandatory (no fallback browser).');
      try { unlock = (this.deps.lockProfile ?? lockProfile)(bcfg.profileDir); } catch (error) { throw new StepFailure('profile-in-use', `The browser profile is in use: ${safeMessage((error as Error).message)}`); }
      try {
        // Edge is started here and the MCP server only attaches to it, so Edge can be closed gracefully after the sign-in: when the server owns the browser it is
        // terminated, and a sign-in that lives in a session cookie is lost before the agent's own browser opens (the same approach as the Playwright run).
        const startEdge = this.deps.startEdge ?? (this.deps.startServer ? null : startEdgeSession);
        if (startEdge) edgeSession = await startEdge({ profileDir: bcfg.profileDir, headless: bcfg.headless });
        server = await (this.deps.startServer ?? startBrowserServer)({
          ...(edgeSession ? { cdpEndpoint: edgeSession.endpoint } : {}),
          version: bcfg.mcpVersion, browser: bcfg.browser, ...(project.legacyNamespace ? {} : { permittedChannels: project.policy.browser.channels }), profileDir: bcfg.profileDir, outputDir: outDir, headless: bcfg.headless,
          navigationTimeoutMs: bcfg.timeoutMs, actionTimeoutMs: 10_000,
        });
        client = (this.deps.client ?? ((u: string) => new McpHttpClient(u, { timeoutMs: bcfg.timeoutMs + 15_000 })))(server.url);
        await client.connect();
      } catch (error) { throw new StepFailure('server-start', `The Playwright MCP server could not start: ${safeMessage((error as Error).message)}`); }
      const c = client;

      hooks.step(3);
      const needed = [...new Set(cases.map((x) => applicationOf(project, x.case.product)))].filter((id) => Object.prototype.hasOwnProperty.call(bcfg.apps, id));
      if (needed.length === 0) throw new StepFailure('no-application', 'None of the approved cases names an application with an approved route in this environment.');
      let required = false; let manual = false; let waited = 0; let last: AuthObservation['outcome'] = 'authenticated';
      for (const id of needed) {
        const target: AppTarget = bcfg.apps[id];
        await c.callTool('browser_navigate', { url: target.url });
        const obs = await waitForApplication(c, target, {
          appHosts: bcfg.appHosts, allowManual: false, waitMs: bcfg.authWaitMs, ssoEmail: null, prefillSsoEmail: false, autoSignIn: bcfg.autoSignIn, identityProviderHosts: bcfg.identityProviderHosts,
          now: () => this.now().getTime(), sleep: this.sleep, emailState: { entered: false }, ...(progress.signal ? { signal: progress.signal } : {}),
          notify: { error: (m) => progress.log(`Sign-in error: ${safeMessage(m)}`, 'error'), info: (t, d) => progress.log(`${safeMessage(t)} (${safeMessage(d)})`), action: () => undefined },
        });
        required = required || obs.signInRequired; manual = manual || obs.manualStep; waited += obs.durationMs; last = obs.outcome;
        if (obs.outcome !== 'authenticated') {
          hooks.signIn?.({ required, manualStep: manual, outcome: obs.outcome, waitedMs: waited });
          if (progress.signal?.aborted) throw new Cancelled();
          throw new StepFailure('sign-in', obs.autoSignIn === 'blocked' ? `Automated sign-in to ${target.label} stopped (${obs.autoSignInReason ?? 'unknown'}). The planning attempt is Blocked; nothing was retried.` : obs.outcome === 'timeout'
            ? `Automated sign-in to ${target.label} did not finish in time. The planning attempt is Blocked; nothing was retried.`
            : `Sign-in to ${target.label} did not complete (${obs.outcome}).`);
        }
        progress.stage(stepStage(3, `${target.label} is signed in`));
      }
      hooks.signIn?.({ required, manualStep: manual, outcome: last, waitedMs: waited });

      // Free the profile for the agent's own browser; the lock stays with this process until the agent has finished.
      try { await client?.close(); } catch { /* ignore */ }
      client = null;
      if (server) { try { await (server as RunningBrowserServer).stop(); } catch { /* ignore */ } server = null; }
      hooks.step(4);
      // Edge stays open (signed in) while the agent runs: its browser attaches to this one, because a sign-in kept in a session cookie survives no restart. Edge is closed
      // gracefully afterwards, whatever the agent did.
      const live = edgeSession as EdgeSession | null;
      try {
        return await use({ bcfg, startUrl: bcfg.apps[needed[0]].url, ...(live ? { cdpEndpoint: live.endpoint } : {}) });
      } finally {
        if (live) {
          let how: string = 'failed';
          try { how = await live.stop(); } catch { /* the lock is released below */ }
          edgeSession = null;
          progress.log(how === 'graceful' ? 'The sign-in browser was closed gracefully.' : `The sign-in browser did not close gracefully (${how}).`, how === 'graceful' ? 'info' : 'warn');
        }
      }
    } finally {
      try { await client?.close(); } catch { /* ignore */ }
      if (server) { try { await (server as RunningBrowserServer).stop(); } catch { /* ignore */ } }
      if (edgeSession) { try { await (edgeSession as EdgeSession).stop(); } catch { /* ignore */ } }
      try { unlock?.(); } catch { /* ignore */ }
      try { rmSync(outDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }

  private newAttempt(storyId: number, runId: string, attemptId: string, environment: string, caseIds: string[], at: string): PlannerAttempt {
    return {
      schemaVersion: EXECUTE_SCHEMA_VERSION, ...(this.config.project.id ? { project: this.config.project.id } : {}), storyId, runId, attemptId, status: 'running', environment,
      startedAt: at, endedAt: null, durationMs: null, stages: [], signIn: null, session: null, cases: caseIds, planRevision: null, planSha256: null, failure: null, issues: [],
    };
  }
}

function summarize(s: BrowserSessionResult): NonNullable<PlannerAttempt['session']> {
  const counts = new Map<string, number>();
  for (const c of s.toolCalls) counts.set(c.tool, (counts.get(c.tool) ?? 0) + 1);
  return {
    ok: s.ok, model: s.model, costUsd: s.costUsd, turns: s.turns, toolCalls: s.toolCalls.length, toolErrors: s.toolCalls.filter((c) => c.isError).length,
    tools: [...counts].map(([tool, count]) => ({ tool: tool.slice(0, 100), count })).sort((a, b) => b.count - a.count).slice(0, 40),
    guardDenials: s.guard.filter((g) => g.decision !== 'allow').length, durationMs: s.durationMs,
  };
}

/** Checks the planner output against the approved cases and the project. Returns issue texts (no content from the output beyond identifiers). */
export function validateOutput(o: PlaywrightPlanOutput, e: { storyId: number; runId: string; environment: string; caseIds: string[]; stepCounts: Map<string, number>; applications: string[] }): string[] {
  const issues: string[] = [];
  if (o.storyId !== e.storyId) issues.push(`storyId ${o.storyId} is not ${e.storyId}`);
  if (o.generationRunId !== e.runId) issues.push('generationRunId is not this run');
  if (o.environment !== e.environment) issues.push(`environment ${o.environment} is not ${e.environment}`);
  const seen = new Set<string>();
  for (const c of o.cases) {
    if (seen.has(c.localCaseId)) issues.push(`${c.localCaseId} is planned more than once`);
    seen.add(c.localCaseId);
    if (!e.caseIds.includes(c.localCaseId)) issues.push(`${c.localCaseId} is not an approved case of this run`);
    if (!e.applications.includes(c.application) && c.application !== 'unknown') issues.push(`${c.localCaseId}: application "${safeMessage(c.application, 40)}" is not an application of this project`);
    c.steps.forEach((s, i) => {
      if (s.order !== i + 1) issues.push(`${c.localCaseId}: step order must be 1, 2, 3 … (step ${i + 1} has order ${s.order})`);
      if (s.sourceStep !== null && s.sourceStep > (e.stepCounts.get(c.localCaseId) ?? 0)) issues.push(`${c.localCaseId}: sourceStep ${s.sourceStep} does not exist in the approved case`);
    });
  }
  for (const id of e.caseIds) if (!seen.has(id)) issues.push(`${id} is approved but was not planned`);
  // Content checks (heuristic labels only, never the matched text).
  const labels = new Set<string>();
  const scan = (t: string | null): void => { if (t) for (const p of textProblems(t, 0, false)) labels.add(p); };
  scan(o.summary); o.explorationNotes.forEach(scan);
  for (const c of o.cases) {
    [c.startingPoint, ...c.preconditions, ...c.dataNeeds, ...c.observations, ...c.risks, ...c.limitations].forEach(scan);
    for (const s of c.steps) { scan(s.action); scan(s.expected); scan(s.locatorHint); }
  }
  if (labels.size) issues.push(`the plan text appears to contain ${[...labels].join(', ')}; it was not stored`);
  return issues.slice(0, 20);
}

/** The plan text, rendered by the backend from the validated output. Deterministic: the same output and context give the same text. */
export function renderPlan(o: PlaywrightPlanOutput, c: { storyId: number; runId: string; environment: string; project: string; titles: Map<string, string>; order: string[] }): string {
  const L: string[] = [];
  const list = (items: string[]): void => { for (const i of items) L.push(`- ${oneLine(i)}`); };
  L.push(`# Test plan: story ${c.storyId}`, '', `- Project: ${oneLine(c.project)}`, `- Generation run: ${c.runId}`, `- Environment: ${c.environment}`, `- Approved cases planned: ${c.order.join(', ')}`, '', '## Summary', '', oneLine(o.summary), '');
  c.order.forEach((id, i) => {
    const p = o.cases.find((x) => x.localCaseId === id);
    if (!p) return;
    L.push(`## Scenario ${i + 1}: ${id} ${oneLine(c.titles.get(id) ?? '')}`, '', `- Application: ${oneLine(p.application)}`, `- Starting point: ${oneLine(p.startingPoint)}`, '');
    L.push('### Preconditions', ''); if (p.preconditions.length) list(p.preconditions); else L.push('- None stated.'); L.push('');
    L.push('### Steps', '');
    for (const s of p.steps) {
      L.push(`${s.order}. ${oneLine(s.action)}${s.sourceStep !== null ? ` (case step ${s.sourceStep})` : ''}`);
      if (s.expected) L.push(`   - Expected: ${oneLine(s.expected)}`);
      if (s.locatorHint) L.push(`   - Locator hint: ${oneLine(s.locatorHint)}`);
    }
    L.push('', '### Test data needed (names only)', ''); if (p.dataNeeds.length) list(p.dataNeeds); else L.push('- None.'); L.push('');
    L.push('### Observed in the application', ''); if (p.observations.length) list(p.observations); else L.push('- Nothing specific recorded.'); L.push('');
    if (p.risks.length) { L.push('### Risks', ''); list(p.risks); L.push(''); }
    if (p.limitations.length) { L.push('### Limitations', ''); list(p.limitations); L.push(''); }
  });
  if (o.explorationNotes.length) { L.push('## Exploration notes', ''); list(o.explorationNotes); L.push(''); }
  return L.join('\n');
}
