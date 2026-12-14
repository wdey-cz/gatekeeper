import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { GatekeeperConfig } from '../config';
import { SOURCE_REPO_ROOT } from '../../identity';
import { runBrowserSession, type BrowserSessionResult } from '../browser/agent';
import { waitForApplication, type AuthObservation } from '../browser/auth';
import { edgeVersion as installedEdgeVersion } from '../browser/edge';
import { newRunId } from '../runtime/ids';
import { browserEnvSources, loadEnvironmentBrowserConfig, requireAutoSignIn, type AppTarget, type BrowserCheckConfig } from '../browser/config';
import { locateUrl, type EnvironmentPolicy } from '../browser/environments';
import { applicationKnowledge, browserLabel, browserName } from '../../projects/context';
import { EXECUTION_TOOL_NAMES, EXECUTION_WITHHELD_NAMES, ExecutionGateway, scrubCredentials, serveGateway, type EvidenceInput, type GatewayAction, type GatewayEvent } from '../browser/gateway';
import { McpHttpClient } from '../browser/mcpClient';
import { lockProfile, startBrowserServer, type BrowserServerOptions, type RunningBrowserServer } from '../browser/mcpServer';
import { parseTabs, safeLocation } from '../browser/observe';
import { appendAudit, fileSha256, readJsonIfExists, within, withLock, writeJsonAtomic } from '../publish/store';
import type { WorkspaceService } from '../publish/workspace';
import { BROWSER_TOOL_PREFIX, type ClaudeRunOutcome, type ClaudeRunRequest } from '../runtime/claude';
import { executionPrompt, executionSystemPrompt } from './prompt';
import {
  AgentReport, agentReportJsonSchema, ATTEMPT_ID, countOutcomes, deriveOutcome, EvidenceIndex, ExecutionResults, OUTCOMES,
  type Attempt, type CaseResult, type EvidenceItem, type FailureObservation, type Outcome,
} from './results';
import { EXECUTION_PLAN_SCHEMA_VERSION, type PlanCaseEntry } from './schema';
import { ExecutionError, type ExecutionKey, type ExecutionPlanService, type ExecutionView } from './service';
import { EXECUTION_LOG_FILE, ExecutionLogWriter, readExecutionLog, summarizeLog, type ExecutionLogView } from './executionLog';
import { policyCurrent, type CaseEvaluation } from './derive';
import { CONFIRMABLE_SOURCES, neverConfirmable, suppliedDataSynthetic } from './derive';
import { checkSuppliedNames, maskSupplied, planReviewData, resolveSupplied, SuppliedDataError, suppliedToken, type ReviewDataPlan, type ReviewDataRow, type ReviewItemMeta, type ReviewValues, type SuppliedInput, type SuppliedValue } from './supplied';

/**
 * Milestone 4B.2 execution engine. Runs the approved cases of one execution plan, sequentially, each in
 * a fresh browser-only Claude session behind the trusted execution gateway, with one Playwright MCP
 * server (Microsoft Edge, the environment's dedicated profile) per run. Outcomes are derived here from
 * the session report and the evidence the gateway stored. Nothing is written to Azure DevOps.
 *
 * Files, under executions/<executionId>/ next to the plan:
 *   execution-results.json   all attempts (atomic, rewritten after every case; earlier attempts kept)
 *   evidence-index.json      every evidence item (written before any result cites it)
 *   evidence/<attempt>/      sanitized evidence files
 *   execution-events.jsonl   gateway and engine events (no page content)
 *   execution-summary.md     human summary of the latest attempt
 *   logs/<attempt>/<case>/   guard policy and guard log of each session
 * Playwright browser artifacts: artifacts/playwright/<env>/<playwrightRunId>/ (screenshots, manifest).
 */

export interface EngineDeps {
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  out?: (line: string) => void;
  edgeVersion?: () => string | null;
  browserConfig?: (environment: string) => BrowserCheckConfig;
  /** Environment records (tests: example hosts); defaults to the owner-confirmed record. */
  environmentPolicy?: EnvironmentPolicy;
  startServer?: (opts: BrowserServerOptions) => Promise<RunningBrowserServer>;
  client?: (url: string) => McpHttpClient;
  lockProfile?: (profileDir: string) => () => void;
  runSession?: typeof runBrowserSession;
  /** Claude runner override (tests: fake sessions). */
  run?: (r: ClaudeRunRequest) => Promise<ClaudeRunOutcome>;
  /**
   * The Review test data of the run (the Review service). Values saved in Review reach the attempt only through the supplied-value mechanism
   * (masked token, gateway substitution). Without it, no Review value is used.
   */
  reviewData?: {
    executeInputs: (storyId: number, runId: string) => { testData: Array<{ dataId: string; name: string; kind: ReviewItemMeta['kind'] }> };
    executionValues: (storyId: number, runId: string, dataIds: readonly string[]) => ReviewValues;
  };
}

export interface ExecuteInput extends ExecutionKey {
  actor: string;
  caseIds?: string[];
  /** Explicit retry of cases from an earlier attempt (never automatic). */
  retryOf?: string;
  signal?: AbortSignal;
  /** Progress callback (the latest attempt state). */
  onUpdate?: (a: Attempt) => void;
  /**
   * Values for confirmed-synthetic test data, supplied by an authorized reviewer for this attempt only.
   * Validated here; held in memory; recorded masked with their SHA-256 (see supplied.ts).
   */
  supplied?: SuppliedInput[];
}

export interface Readiness {
  view: ExecutionView;
  selected: PlanCaseEntry[];
  runnable: PlanCaseEntry[];
  skipped: Array<{ localCaseId: string; outcome: Outcome; reason: string }>;
  blockers: string[];
}

const pad3 = (n: number) => String(n).padStart(3, '0');
const pad4 = (n: number) => String(n).padStart(4, '0');
const INPUT_KINDS = ['TransientInput', 'Create', 'Update', 'StateChange', 'Delete'];

export class ExecutionEngine {
  private readonly now: () => Date;
  private readonly sleep: (ms: number) => Promise<void>;
  constructor(private readonly config: GatekeeperConfig, private readonly plans: ExecutionPlanService, private readonly workspaces: WorkspaceService, private readonly deps: EngineDeps = {}) {
    this.now = deps.now ?? (() => new Date());
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  private file(k: ExecutionKey, ...parts: string[]): string { return within(this.plans.dir(k), ...parts); }

  results(k: ExecutionKey): ExecutionResults {
    const raw = readJsonIfExists(this.file(k, 'execution-results.json'));
    return raw ? ExecutionResults.parse(raw) : { schemaVersion: EXECUTION_PLAN_SCHEMA_VERSION, executionId: k.executionId, storyId: k.storyId, generationRunId: k.runId, attempts: [] };
  }

  /** The execution log as a display view, derived on read. Null when the execution has none (historical, or not yet run); a damaged log is reported, never repaired. */
  executionLog(k: ExecutionKey): { view: ExecutionLogView | null; problem: string | null } {
    const { doc, problem } = readExecutionLog(this.file(k, EXECUTION_LOG_FILE), { project: this.config.project.id, storyId: k.storyId, runId: k.runId, executionId: k.executionId });
    return { view: doc ? summarizeLog(doc) : null, problem };
  }

  evidenceIndex(k: ExecutionKey): EvidenceIndex {
    const raw = readJsonIfExists(this.file(k, 'evidence-index.json'));
    return raw ? EvidenceIndex.parse(raw) : { schemaVersion: EXECUTION_PLAN_SCHEMA_VERSION, executionId: k.executionId, items: [] };
  }

  /** One evidence file, by its indexed ID only (path containment and hash checked). */
  evidence(k: ExecutionKey, evidenceId: string): { item: EvidenceItem; file: string } {
    const item = this.evidenceIndex(k).items.find((x) => x.evidenceId === evidenceId);
    if (!item) throw new ExecutionError('not-found', `Evidence ${evidenceId} does not exist.`);
    const file = this.file(k, ...item.path.split('/'));
    if (!existsSync(file) || fileSha256(file) !== item.sha256) throw new ExecutionError('invalid-state', `Evidence ${evidenceId} is missing or was modified.`);
    return { item, file };
  }

  /**
   * Execution readiness: the plan must be under the current data policy, and each selected case approved
   * (entry, test case revision, environment, browser, data scope, actions and side effects all matching),
   * with every write, cleanup and destructive action explicitly approved by a still-authorized reviewer.
   */
  readiness(k: ExecutionKey, caseIds?: string[]): Readiness {
    const view = this.plans.read(k);
    const { plan, evaluation, approvals } = view;
    const blockers: string[] = [];
    const project = this.config.project;
    if (plan.project !== undefined && plan.project !== project.id) blockers.push(`The plan belongs to project ${plan.project}, not ${project.id}.`);
    if (!policyCurrent(plan, project.policy)) blockers.push('The plan was assessed under an earlier data policy; reassess its data policy and approve the cases again.');
    if (plan.browserChannel !== project.browserChannel) blockers.push(`The plan is not bound to ${browserName(project.browserChannel)}.`);
    const known = new Set(plan.cases.map((e) => e.localCaseId));
    const unknown = (caseIds ?? []).filter((id) => !known.has(id));
    if (unknown.length) throw new ExecutionError('invalid-input', `Not in execution plan ${plan.executionId}: ${unknown.join(', ')}.`);
    const selected = caseIds?.length ? plan.cases.filter((e) => caseIds.includes(e.localCaseId)) : plan.cases;
    const reviewers = (this.config.publish?.authorizedReviewers ?? []).map((r) => r.toLowerCase());
    const skipped: Readiness['skipped'] = [];
    const runnable: PlanCaseEntry[] = [];
    for (const e of selected) {
      const cev: CaseEvaluation = evaluation.cases[e.localCaseId];
      if (e.excluded) { skipped.push({ localCaseId: e.localCaseId, outcome: 'NotExecuted', reason: `Excluded from the plan: ${e.excluded.reason}` }); continue; }
      if (e.feasibility === 'NotAutomatable') { skipped.push({ localCaseId: e.localCaseId, outcome: 'NotAutomatable', reason: `Planned as not automatable: ${e.feasibilityExplanation}` }); continue; }
      if (blockers.length) { skipped.push({ localCaseId: e.localCaseId, outcome: 'NotExecuted', reason: blockers[0] }); continue; }
      if (cev.status !== 'Approved') { skipped.push({ localCaseId: e.localCaseId, outcome: 'NotExecuted', reason: `Not approved for execution (${cev.status}${cev.reasons.length ? `: ${cev.reasons.join(' ')}` : ''}).` }); continue; }
      const explicit = e.actions.filter((a) => a.requiresExplicitApproval);
      const notApproved = explicit.filter((a) => cev.actions[a.actionId]?.status !== 'Approved');
      if (notApproved.length) { skipped.push({ localCaseId: e.localCaseId, outcome: 'NotExecuted', reason: `Actions without their own approval: ${notApproved.map((a) => a.actionId).join(', ')}.` }); continue; }
      if (explicit.length) {
        const approvers = explicit.map((a) => approvals.records.find((r) => r.approvalId === cev.actions[a.actionId].approvalId)?.by ?? '');
        const unauthorized = approvers.filter((by) => !reviewers.includes(by.toLowerCase()));
        if (!reviewers.length || unauthorized.length) { skipped.push({ localCaseId: e.localCaseId, outcome: 'NotExecuted', reason: `Write actions must be approved by a current authorized reviewer (SM1_AUTHORIZED_REVIEWERS); not authorized now: ${[...new Set(unauthorized)].join(', ') || '(no reviewers configured)'}.` }); continue; }
      }
      runnable.push(e);
    }
    return { view, selected, runnable, skipped, blockers };
  }

  private browserConfig(environment: string): BrowserCheckConfig {
    const project = this.config.project;
    const policy = this.deps.environmentPolicy ?? project.environmentPolicy;
    return (this.deps.browserConfig ?? ((e: string) => loadEnvironmentBrowserConfig(e, browserEnvSources(this.config.repoRoot, process.env, project), this.config.repoRoot, policy, project)))(environment);
  }

  /** Validates supplied test data values (authorized reviewer, confirmed items, approved routes). Never repeats a value in an error. */
  private resolveSuppliedFor(actor: string, input: SuppliedInput[] | undefined, runnable: PlanCaseEntry[], env: BrowserCheckConfig['environmentPolicy'], policy: EnvironmentPolicy, literals: string[], declared = false): SuppliedValue[] {
    if (!input?.some((x) => x.value.trim() !== '')) return [];
    this.workspaces.authorize(actor, 'supply test data values for an execution attempt', { strict: true });
    try { return resolveSupplied(input, runnable, env, policy, literals, declared); } catch (error) {
      if (error instanceof SuppliedDataError) throw new ExecutionError('invalid-input', error.message);
      throw error;
    }
  }

  /**
   * Maps the planned data of these cases to the Review test data and returns what to supply, what to report and which cases cannot run. Values are
   * decrypted in memory for this call only. Reading Review never writes anything.
   */
  private reviewSupply(k: ExecutionKey, runnable: PlanCaseEntry[], explicit: ReadonlySet<string>): ReviewDataPlan {
    const rd = this.deps.reviewData;
    if (!rd || runnable.length === 0) return { rows: [], inputs: [], blocked: new Map() };
    try {
      const metas = rd.executeInputs(k.storyId, k.runId).testData.map((d) => ({ dataId: d.dataId, name: d.name, kind: d.kind }));
      return planReviewData(runnable, metas, (ids) => rd.executionValues(k.storyId, k.runId, ids), explicit);
    } catch (error) {
      throw new ExecutionError('invalid-state', `The Review test data of this run could not be read: ${scrubCredentials((error as Error).message, []).slice(0, 200)}`);
    }
  }

  /** The explicit values of the request plus the Review values for the cases that can use them, and the cases that remain runnable. */
  private withReview(k: ExecutionKey, runnable: PlanCaseEntry[], input: SuppliedInput[] | undefined): { plan: ReviewDataPlan; usable: PlanCaseEntry[]; supplied: SuppliedInput[] } {
    const explicit = (input ?? []).filter((x) => x.value.trim() !== '');
    const plan = this.reviewSupply(k, runnable, new Set(explicit.map((x) => x.name)));
    const usable = runnable.filter((e) => !plan.blocked.has(e.localCaseId));
    const fromReview = plan.inputs.filter((x) => x.cases.some((id) => usable.some((e) => e.localCaseId === id))).map(({ cases: _cases, ...x }) => x);
    return { plan, usable, supplied: [...explicit, ...fromReview] };
  }

  /** Read-only: how each planned data item of the cases ready to run relates to the Review test data (names and states, never values). Null when Review cannot be read. */
  reviewDataStatus(k: ExecutionKey, caseIds?: string[]): ReviewDataRow[] | null {
    try { return this.reviewSupply(k, this.readiness(k, caseIds).runnable, new Set()).rows; } catch { return null; }
  }

  /**
   * The checks execute() makes on supplied values (explicit ones and those saved in Review), for callers that start the attempt later (the Workspace
   * validates before it queues the job). Returns the masked records; values are not kept.
   */
  checkSupplied(k: ExecutionKey, actor: string, caseIds: string[] | undefined, input: SuppliedInput[] | undefined): Array<Pick<SuppliedValue, 'name' | 'kind' | 'masked' | 'localCaseIds'>> {
    if (!input?.some((x) => x.value.trim() !== '') && !this.deps.reviewData) return [];
    const ready = this.readiness(k, caseIds);
    const rv = this.withReview(k, ready.runnable, input);
    if (rv.supplied.length === 0) return [];
    // Reviewer and names first: they need no browser configuration.
    this.workspaces.authorize(actor, 'supply test data values for an execution attempt', { strict: true });
    const declared = suppliedDataSynthetic(this.config.project, ready.view.plan.environment);
    try { checkSuppliedNames(rv.supplied, rv.usable, declared); } catch (error) { if (error instanceof SuppliedDataError) throw new ExecutionError('invalid-input', error.message); throw error; }
    const bcfg = this.browserConfig(ready.view.plan.environment);
    const policy = this.deps.environmentPolicy ?? this.config.project.environmentPolicy;
    return this.resolveSuppliedFor(actor, rv.supplied, rv.usable, bcfg.environmentPolicy, policy, [...(bcfg.ssoEmail ? [bcfg.ssoEmail] : []), ...(bcfg.autoSignIn ? [bcfg.autoSignIn.reveal()] : [])], declared)
      .map((x) => ({ name: x.name, kind: x.kind, masked: x.masked, localCaseIds: x.localCaseIds }));
  }

  /** Runs one attempt. Throws ExecutionError('invalid-state') when nothing is runnable. */
  async execute(input: ExecuteInput): Promise<Attempt> {
    const k: ExecutionKey = { storyId: input.storyId, runId: input.runId, executionId: input.executionId };
    if (input.retryOf && !ATTEMPT_ID.test(input.retryOf)) throw new ExecutionError('invalid-input', `Invalid attempt ID ${input.retryOf}.`);
    let caseIds = input.caseIds;
    if (input.retryOf) {
      const prev = this.results(k).attempts.find((a) => a.attemptId === input.retryOf);
      if (!prev) throw new ExecutionError('not-found', `Attempt ${input.retryOf} does not exist.`);
      const retryable = prev.cases.filter((c) => c.outcome !== 'Passed' && (!caseIds?.length || caseIds.includes(c.localCaseId)));
      const uncertain = retryable.filter((c) => Object.values(c.writes).includes('uncertain'));
      if (uncertain.length) throw new ExecutionError('blocked', `Not retried automatically: ${uncertain.map((c) => c.localCaseId).join(', ')} had a data-changing interaction with an uncertain result. Reconcile the application state, then select the cases explicitly.`);
      caseIds = retryable.map((c) => c.localCaseId);
      if (!caseIds.length) throw new ExecutionError('invalid-state', `Attempt ${input.retryOf} has no case to retry.`);
    }
    const ready = this.readiness(k, caseIds);
    if (ready.blockers.length) throw new ExecutionError('invalid-state', ready.blockers.join(' '));
    if (!ready.runnable.length) throw new ExecutionError('invalid-state', `No approved case is ready to execute: ${ready.skipped.map((s) => `${s.localCaseId}: ${s.reason}`).join(' | ') || 'none selected'}`);
    const { plan, planSha256 } = ready.view;
    const project = this.config.project;
    const policy = this.deps.environmentPolicy ?? project.environmentPolicy;
    const bcfg = this.browserConfig(plan.environment);
    const env = bcfg.environmentPolicy;
    if (bcfg.environment !== plan.environment || env.key !== plan.environment) throw new ExecutionError('invalid-state', `Browser configuration is for ${bcfg.environment}, the plan for ${plan.environment}; environments are never switched silently.`);
    // The sign-in password (when automated sign-in is on) is also a scrub literal, so no response, event or stored text can carry it.
    const literals = [...(bcfg.ssoEmail ? [bcfg.ssoEmail] : []), ...(bcfg.autoSignIn ? [bcfg.autoSignIn.reveal()] : [])];
    const declared = suppliedDataSynthetic(project, plan.environment);
    // Values saved in Review join the explicit ones. A case whose Review value exists but cannot be used is Blocked with the reason, never run without it.
    const rv = this.withReview(k, ready.runnable, input.supplied);
    for (const e of ready.runnable) if (rv.plan.blocked.has(e.localCaseId)) ready.skipped.push({ localCaseId: e.localCaseId, outcome: 'Blocked', reason: rv.plan.blocked.get(e.localCaseId)! });
    ready.runnable = rv.usable;
    if (!ready.runnable.length) throw new ExecutionError('invalid-state', `No approved case is ready to execute: ${ready.skipped.map((s) => `${s.localCaseId}: ${s.reason}`).join(' | ')}`);
    const supplied = this.resolveSuppliedFor(input.actor, rv.supplied, ready.runnable, env, policy, literals, declared);
    const scrub = (s: string) => scrubCredentials(maskSupplied(s, supplied), literals);
    const out = (line: string) => this.deps.out?.(scrub(line));
    // The execution data-scope guardrail: policy text shipped with the code, resolved from the source repository root (never the working folder).
    const executionDataGuardrail = readFileSync(path.join(SOURCE_REPO_ROOT, 'src', 'gatekeeper', 'core', 'execution', 'EXECUTION_DATA_GUARDRAIL.md'), 'utf8');

    // ---------------------------------------------------------------- attempt record
    const t0 = this.now().getTime();
    const playwrightRunId = newRunId(this.now());
    const pwDir = path.join(bcfg.artifactRoot, plan.environment, playwrightRunId);
    const run = this.workspaces.loadRun(k.storyId, k.runId);
    const ws = this.workspaces.require(k.storyId, k.runId);
    const configurationIds = (e: PlanCaseEntry) => [...new Set(run.dossier.existingCoverage.filter((c) => e.ado.testCaseIds.includes(c.testCaseId)).flatMap((c) => c.suites.flatMap((s) => (s as { configurationIds?: number[] }).configurationIds ?? [])))];
    const requirementRefs = (e: PlanCaseEntry) => {
      const c = ws.cases.find((x) => x.localCaseId === e.localCaseId)?.case as { requirementIds?: string[]; scenarioIds?: string[] } | undefined;
      return [...(c?.requirementIds ?? []), ...(c?.scenarioIds ?? [])];
    };
    const caseBudget = bcfg.budgetUsd;
    const runBudget = Math.max(caseBudget, this.config.maxBudgetUsd);
    const runTimeoutMs = Math.max(bcfg.sessionTimeoutMs, this.config.timeoutMs);

    let attempt!: Attempt;
    await withLock(this.plans.dir(k), () => {
      const doc = this.results(k);
      // An attempt left "running" by an interrupted process is closed (the profile lock below guards live runs).
      for (const a of doc.attempts) if (a.status === 'running') Object.assign(a, { status: 'failed', endedAt: this.now().toISOString(), error: 'interrupted (the process ended before the attempt finished)', current: null });
      const selection = ready.selected.map((e) => e.localCaseId);
      attempt = {
        attemptId: `X${pad3(doc.attempts.length + 1)}`, retryOf: input.retryOf ?? null, status: 'running', startedAt: new Date(t0).toISOString(), endedAt: null, startedBy: input.actor,
        planRevision: plan.revision, planSha256, environment: plan.environment, environmentLiveValidated: env.liveValidated,
        browser: { channel: plan.browserChannel, version: null }, playwrightMcpVersion: bcfg.mcpVersion, selection,
        relationships: {
          storyId: k.storyId, generationRunId: k.runId, executionId: k.executionId, planRevision: plan.revision, playwrightRunId,
          playwrightArtifactDir: path.relative(this.config.repoRoot, pwDir).split(path.sep).join('/'), localCaseIds: selection,
          adoTestCaseIds: [...new Set(ready.selected.flatMap((e) => e.ado.testCaseIds))], testPointIds: [...new Set(ready.selected.flatMap((e) => e.ado.testPointIds))],
          configurationIds: [...new Set(ready.selected.flatMap(configurationIds))],
        },
        auth: [], bounds: { caseBudgetUsd: caseBudget, runBudgetUsd: runBudget, caseTimeoutMs: bcfg.sessionTimeoutMs, runTimeoutMs, caseToolCalls: bcfg.maxToolCalls },
        usage: { costUsd: 0, sessions: 0, gatewayCalls: 0, elapsedMs: 0, authWaitMs: 0 }, current: null, cases: [], counts: countOutcomes([]), blockers: [], error: null,
        note: 'Browser execution only. No Azure DevOps test run, result, outcome or defect was created or changed.',
        ...(supplied.length ? { suppliedData: supplied.map((x) => ({ name: x.name, kind: x.kind, masked: x.masked, sha256: x.sha256, localCaseIds: x.localCaseIds, by: input.actor, at: new Date(t0).toISOString() })) } : {}),
      };
      doc.attempts.push(attempt);
      writeJsonAtomic(this.file(k, 'execution-results.json'), ExecutionResults.parse(doc));
      appendAudit(this.file(k, 'audit.jsonl'), { at: attempt.startedAt, actor: input.actor, action: 'execution-started', workspaceRevision: plan.revision, details: { attemptId: attempt.attemptId, cases: selection, environment: plan.environment, retryOf: attempt.retryOf, planSha256, ...(supplied.length ? { suppliedData: supplied.map((x) => ({ name: x.name, kind: x.kind, masked: x.masked, sha256: x.sha256, ...(x.reviewDataId ? { origin: 'review', reviewDataId: x.reviewDataId } : {}) })) } : {}), ...(rv.plan.rows.length ? { reviewData: rv.plan.rows.map((r) => ({ localCaseId: r.localCaseId, name: r.name, dataId: r.dataId, state: r.state })) } : {}) } });
    });
    const attemptId = attempt.attemptId;
    const evDir = this.file(k, 'evidence', attemptId);
    const logDir = this.file(k, 'logs', attemptId);
    mkdirSync(evDir, { recursive: true });
    mkdirSync(logDir, { recursive: true });

    // The execution log (stage L1): written only by GateKeeper, from what the gateway saw. Records an earlier crashed attempt left open are closed first.
    const execLog = new ExecutionLogWriter(this.file(k, EXECUTION_LOG_FILE), { project: project.id, storyId: k.storyId, runId: k.runId, executionId: k.executionId }, scrub, this.now);
    execLog.closeOpen();

    const event = (e: Record<string, unknown>) => appendFileSync(this.file(k, 'execution-events.jsonl'), `${JSON.stringify({ at: this.now().toISOString(), attemptId, ...e })}\n`, 'utf8');
    if (rv.plan.rows.length) {
      event({ type: 'review-data', rows: rv.plan.rows.map((r) => ({ localCaseId: r.localCaseId, name: r.name, dataId: r.dataId, state: r.state, reason: scrub(r.reason) })) });
      for (const r of rv.plan.rows.filter((x) => x.state !== 'supplied' && x.state !== 'overridden')) out(`Test data ${r.state}: ${r.localCaseId} "${r.name}"${r.dataId ? ` (${r.dataId})` : ''}. ${r.reason}`);
    }
    const save = async () => {
      attempt.usage.elapsedMs = this.now().getTime() - t0;
      attempt.counts = countOutcomes(attempt.cases);
      await withLock(this.plans.dir(k), () => {
        const doc = this.results(k);
        doc.attempts = doc.attempts.map((a) => (a.attemptId === attemptId ? attempt : a));
        writeJsonAtomic(this.file(k, 'execution-results.json'), ExecutionResults.parse(doc));
        writeFileSync(this.file(k, 'execution-summary.md'), renderSummary(plan.executionId, k.storyId, attempt), 'utf8');
      });
      input.onUpdate?.(structuredClone(attempt));
    };
    const record = async (r: CaseResult) => {
      attempt.cases = [...attempt.cases.filter((c) => c.localCaseId !== r.localCaseId), r];
      event({ type: 'case-outcome', localCaseId: r.localCaseId, outcome: r.outcome, reasons: r.reasons.map(scrub) });
      out(`${r.localCaseId} ${r.outcome}${r.reasons.length ? `: ${r.reasons[0]}` : ''}`);
      await save();
    };
    const baseResult = (e: PlanCaseEntry, outcome: Outcome, reasons: string[]): CaseResult => ({
      localCaseId: e.localCaseId, title: e.title, entryRevision: e.revision, testCaseRevision: e.testCase.revision,
      ado: { testCaseIds: e.ado.testCaseIds, testPointIds: e.ado.testPointIds, configurationIds: configurationIds(e) }, requirementRefs: requirementRefs(e),
      outcome, reasons, startedAt: null, endedAt: null, durationMs: 0,
      steps: e.actions.map((a) => ({ actionId: a.actionId, ordinal: a.ordinal, kind: a.kind, description: a.description, status: 'not-reported', write: 'none', note: '', evidenceIds: [] })),
      assertions: e.assertions.map((v) => ({ assertionId: v.assertionId, description: v.description, expected: v.expected, method: v.method, status: 'not-verified', reportedStatus: null, actual: '', evidenceIds: [], note: '' })),
      testData: [], evidenceIds: [], writes: {}, amendmentIds: [], failure: null, limitations: [], errors: [], session: null,
    });

    // Cases that will not run in this attempt.
    for (const s of ready.skipped) await record(baseResult(ready.selected.find((e) => e.localCaseId === s.localCaseId)!, s.outcome, [s.reason]));

    // ---------------------------------------------------------------- evidence store (before any result cites it)
    let evSeq = this.evidenceIndex(k).items.filter((x) => x.attemptId === attemptId).length;
    const saveEvidence = (localCaseId: string) => (e: EvidenceInput): string => {
      const evidenceId = `EV-${attemptId.slice(1)}-${pad4(++evSeq)}`;
      const ext = e.type === 'screenshot' ? 'png' : 'txt';
      const rel = `evidence/${attemptId}/${evidenceId}.${ext}`;
      const target = this.file(k, ...rel.split('/'));
      if (e.type === 'screenshot' && e.sourceFile) {
        copyFileSync(e.sourceFile, target);
        mkdirSync(path.join(pwDir, 'screenshots'), { recursive: true });
        copyFileSync(e.sourceFile, path.join(pwDir, 'screenshots', `${evidenceId}.png`));
      } else writeFileSync(target, scrub(e.text ?? ''), { encoding: 'utf8', flag: 'wx' });
      const item: EvidenceItem = {
        evidenceId, executionId: k.executionId, attemptId, localCaseId, actionId: e.actionId, assertionIds: [], at: this.now().toISOString(), type: e.type, path: rel,
        sha256: fileSha256(target), bytes: statSync(target).size,
        sanitization: e.type === 'screenshot' ? 'image stored locally only (never sent to Claude); may show the signed-in user in the application header' : 'credentials, tokens, cookies, e-mail addresses and the SSO account removed; synthetic record values kept',
        note: scrub(e.note),
      };
      const idx = this.evidenceIndex(k);
      idx.items.push(item);
      writeJsonAtomic(this.file(k, 'evidence-index.json'), EvidenceIndex.parse(idx));
      return evidenceId;
    };

    // ---------------------------------------------------------------- browser
    // Microsoft Edge is an installed browser (SM1: mandatory); other channels are Playwright-managed.
    const edge = plan.browserChannel === 'msedge' ? (this.deps.edgeVersion ?? installedEdgeVersion)() : null;
    attempt.browser.version = edge;
    const finishBlocked = async (reason: string) => {
      for (const e of ready.runnable) if (!attempt.cases.some((c) => c.localCaseId === e.localCaseId)) await record(baseResult(e, 'Blocked', [reason]));
      attempt.blockers.push(reason);
      attempt.status = 'blocked';
    };
    let server: RunningBrowserServer | null = null;
    let client: McpHttpClient | null = null;
    let unlock: (() => void) | null = null;
    const mcpOut = path.join(os.tmpdir(), `sm1-playwright-${playwrightRunId}`);
    try {
      if (plan.browserChannel === 'msedge' && !edge) { await finishBlocked('Microsoft Edge is not installed; it is mandatory for SM1 execution (no fallback browser).'); return attempt; }
      // One authentication mode: the trusted checkpoint signs in automatically. Without it nothing starts and no manual sign-in is offered.
      try { requireAutoSignIn(bcfg); } catch (error) { await finishBlocked((error as Error).message); return attempt; }
      try { unlock = (this.deps.lockProfile ?? lockProfile)(bcfg.profileDir); } catch (error) { await finishBlocked(`Browser profile in use: ${(error as Error).message}`); return attempt; }
      try {
        server = await (this.deps.startServer ?? startBrowserServer)({
          version: bcfg.mcpVersion, browser: bcfg.browser, ...(project.legacyNamespace ? {} : { permittedChannels: project.policy.browser.channels }), profileDir: bcfg.profileDir, outputDir: mcpOut, headless: bcfg.headless,
          navigationTimeoutMs: bcfg.timeoutMs, actionTimeoutMs: 10_000,
        });
        client = (this.deps.client ?? ((u: string) => new McpHttpClient(u, { timeoutMs: bcfg.timeoutMs + 15_000 })))(server.url);
        await client.connect();
      } catch (error) { await finishBlocked(`The Playwright MCP server could not start: ${scrub((error as Error).message).slice(0, 300)}`); return attempt; }
      const c = client;
      const tools = new Set((await c.listTools()).map((t) => t.name));
      const missing = ['browser_navigate', 'browser_tabs', 'browser_snapshot'].filter((t) => !tools.has(t));
      if (missing.length) { await finishBlocked(`Playwright MCP lacks required tools: ${missing.join(', ')}.`); return attempt; }

      const emailState = { entered: false };
      // Automated sign-in: at most one attempt per case; a second sign-in need in the same case is not retried and the case stays Blocked.
      const autoUsed = new Set<string>();
      const app = (e: PlanCaseEntry): AppTarget | null => (Object.prototype.hasOwnProperty.call(bcfg.apps, e.application) ? bcfg.apps[e.application] : null);
      const authWait = async (target: AppTarget, why: string): Promise<AuthObservation> => {
        const w0 = this.now().getTime();
        const obs = await waitForApplication(c, target, {
          appHosts: bcfg.appHosts, allowManual: false, waitMs: bcfg.authWaitMs, ssoEmail: bcfg.ssoEmail, prefillSsoEmail: bcfg.prefillSsoEmail, autoSignIn: bcfg.autoSignIn, identityProviderHosts: bcfg.identityProviderHosts,
          now: () => this.now().getTime(), sleep: this.sleep, emailState, signal: input.signal,
          notify: {
            error: (m) => { event({ type: 'auth-error', app: target.key, message: scrub(m) }); out(`Sign-in error: ${m}`); },
            info: (t, d) => { event({ type: 'auth-info', app: target.key, message: scrub(`${t} (${d})`) }); out(`${t} (${d})`); },
            action: () => undefined, // never called: execution has no manual sign-in step

          },
        });
        attempt.usage.authWaitMs += this.now().getTime() - w0;
        attempt.blockers = attempt.blockers.filter((b) => !b.startsWith('ACTION:'));
        attempt.auth.push({ app: target.key, outcome: obs.outcome, signInRequired: obs.signInRequired, manualStep: obs.manualStep, ssoEmailEntered: obs.ssoEmailEntered, durationMs: obs.durationMs, note: why, autoSignIn: obs.autoSignIn, autoSignInReason: obs.autoSignInReason });
        event({ type: 'auth', app: target.key, outcome: obs.outcome, signInRequired: obs.signInRequired, reason: why, autoSignIn: obs.autoSignIn });
        return obs;
      };

      // Authentication pre-check per required application (SM1: a separate Compass sign-in is INFO, not a failure).
      const authOk = new Map<string, boolean>();
      for (const key of [...new Set(ready.runnable.map((e) => e.application))]) {
        const target = app(ready.runnable.find((e) => e.application === key)!);
        if (!target) { authOk.set(key, false); continue; }
        attempt.current = { localCaseId: '-', phase: `sign-in check (${target.label})`, actionId: null };
        await save();
        await c.callTool('browser_navigate', { url: target.url });
        const obs = await authWait(target, 'pre-check before the first case');
        authOk.set(key, obs.outcome === 'authenticated');
        if (obs.signInRequired && obs.outcome === 'authenticated') out(`INFO: ${target.label} needed its own sign-in; it was completed automatically and the session is reused.`);
      }

      // Dependency order: plan order, prerequisites first.
      const order: PlanCaseEntry[] = [];
      const visit = (e: PlanCaseEntry, seen: Set<string>) => {
        if (order.includes(e) || seen.has(e.localCaseId)) return;
        seen.add(e.localCaseId);
        for (const d of e.dependsOnCases) { const p = ready.runnable.find((x) => x.localCaseId === d); if (p) visit(p, seen); }
        order.push(e);
      };
      for (const e of ready.runnable) visit(e, new Set());

      const runSession = this.deps.runSession ?? runBrowserSession;
      for (const e of order) {
        if (input.signal?.aborted) { await record(baseResult(e, 'NotExecuted', ['The run was cancelled before this case started.'])); continue; }
        const elapsedActive = this.now().getTime() - t0 - attempt.usage.authWaitMs;
        const remainingUsd = runBudget - attempt.usage.costUsd;
        if (elapsedActive >= runTimeoutMs) { await record(baseResult(e, 'NotExecuted', [`The run time bound (${Math.round(runTimeoutMs / 60_000)} min, SM1_TIMEOUT_MS, excluding sign-in waits) was reached.`])); continue; }
        if (remainingUsd < Math.min(0.1, caseBudget)) { await record(baseResult(e, 'NotExecuted', [`The run budget ($${runBudget.toFixed(2)}, SM1_MAX_BUDGET_USD) was reached.`])); continue; }
        const failedDeps = e.dependsOnCases.map((d) => ({ d, r: attempt.cases.find((x) => x.localCaseId === d) })).filter((x) => x.r?.outcome !== 'Passed');
        if (failedDeps.length) { await record(baseResult(e, 'Blocked', failedDeps.map((x) => `Prerequisite ${x.d} ${x.r ? `was ${x.r.outcome}` : 'did not run in this attempt'}.`))); continue; }
        const target = app(e);
        if (!target) { await record(baseResult(e, 'Blocked', [`The application ${e.application} has no approved route.`])); continue; }
        if (!authOk.get(e.application)) { await record(baseResult(e, 'Blocked', [`${target.label} authentication was not completed (not a product defect).`])); continue; }

        const started = this.now();
        attempt.current = { localCaseId: e.localCaseId, phase: 'preparing', actionId: null };
        await save();
        event({ type: 'case-start', localCaseId: e.localCaseId });
        out(`${e.localCaseId} started: ${e.title}`);

        // Trusted start: the case's application landing page, in the plan's environment.
        await c.callTool('browser_navigate', { url: target.url });
        let here = parseTabs((await c.callTool('browser_tabs', { action: 'list' })).text).find((t) => t.current);
        let loc = locateUrl(here?.url ?? null, env, policy);
        if (loc.kind === 'identity-provider' || loc.kind === 'app-login') {
          const obs = await authWait(target, `session expired before ${e.localCaseId}`);
          if (obs.outcome !== 'authenticated') { await record({ ...baseResult(e, 'Blocked', ['Authentication expired and was not restored in time (not a product defect).']), startedAt: started.toISOString(), endedAt: this.now().toISOString() }); continue; }
          here = parseTabs((await c.callTool('browser_tabs', { action: 'list' })).text).find((t) => t.current);
          loc = locateUrl(here?.url ?? null, env, policy);
        }
        if (loc.kind !== 'app' || loc.environment !== plan.environment) {
          await record({ ...baseResult(e, 'Blocked', [`The browser is not on the approved ${env.label} application (found ${loc.kind}); environments are never switched silently.`]), startedAt: started.toISOString(), endedAt: this.now().toISOString() });
          continue;
        }

        const cev = ready.view.evaluation.cases[e.localCaseId];
        const actions: GatewayAction[] = e.actions.map((a) => ({
          actionId: a.actionId, kind: a.kind, description: a.description, isCleanup: a.isCleanup, dataRefs: a.dataRefs,
          approved: cev.actions[a.actionId]?.status === 'Approved', destructiveApproved: a.deniedByDefault && cev.actions[a.actionId]?.status === 'Approved',
        }));
        const caseSupplied = supplied.filter((x) => x.localCaseIds.includes(e.localCaseId));
        const gatewayEvents: GatewayEvent[] = [];
        const gateway = new ExecutionGateway(c, {
          environment: env, policy, localCaseId: e.localCaseId, actions, maxCalls: bcfg.maxToolCalls, snapshotMaxDepth: 6, literals, timeoutMs: bcfg.timeoutMs + 10_000,
          supplied: caseSupplied.map((x) => ({ name: x.name, value: x.value })),
        }, {
          saveEvidence: saveEvidence(e.localCaseId),
          onEvent: (ge) => {
            gatewayEvents.push(ge);
            event({ type: 'gateway', localCaseId: e.localCaseId, ...ge, reason: scrub(ge.reason) });
            if (ge.actionId && attempt.current?.actionId !== ge.actionId) { attempt.current = { localCaseId: e.localCaseId, phase: 'running', actionId: ge.actionId }; void save(); }
          },
          authCheckpoint: async (why) => { if (bcfg.autoSignIn) { if (autoUsed.has(e.localCaseId)) return false; autoUsed.add(e.localCaseId); } attempt.current = { localCaseId: e.localCaseId, phase: 'signing in', actionId: null }; await save(); return (await authWait(target, `${why} (${e.localCaseId})`)).outcome === 'authenticated'; },
          locateScreenshot: (name) => findFile(mcpOut, name),
          onAction: {
            begin: (i) => execLog.begin({ attemptId, localCaseId: e.localCaseId, ...i }),
            end: (handle, r) => execLog.end(handle, r),
          },
        }, this.now);
        const gw = await serveGateway(gateway);
        let session: BrowserSessionResult | null = null;
        let sessionError: string | null = null;
        try {
          attempt.current = { localCaseId: e.localCaseId, phase: 'running', actionId: null };
          await save();
          const wc = ws.cases.find((x) => x.localCaseId === e.localCaseId)!;
          const caseCfg: BrowserCheckConfig = { ...bcfg, budgetUsd: Math.min(caseBudget, Math.max(0.1, remainingUsd)) };
          const approvedIds = actions.filter((a) => a.approved).map((a) => a.actionId);
          session = await runSession(caseCfg, {
            name: `execute-${e.localCaseId}`,
            sessionDir: path.join(logDir, e.localCaseId),
            serverUrl: gw.url,
            systemPrompt: executionSystemPrompt(e.localCaseId, env.label, target.label, bcfg.maxToolCalls, browserLabel(plan.browserChannel), project.displayName),
            prompt: executionPrompt(this.config.execution.executeSkillPath, k.storyId, {
              context: {
                // Milestone R.4: the project and whether its trusted policy declares this environment synthetic (the generic skill reads both).
                project: project.displayName, syntheticData: project.policy.dataPolicy.syntheticEnvironments.includes(plan.environment),
                storyId: k.storyId, executionId: k.executionId, attemptId, planRevision: plan.revision, environment: env.label, environmentLiveValidated: env.liveValidated,
                application: target.label, applicationUrl: target.url, browser: browserLabel(plan.browserChannel), maxBrowserCalls: bcfg.maxToolCalls, startPage: safeLocation(here?.url ?? null),
              },
              testCase: { localCaseId: wc.localCaseId, revision: wc.revision, title: wc.case.title, preconditions: wc.case.preconditions, steps: wc.case.steps, requirementRefs: requirementRefs(e) },
              planEntry: sessionEntry(e, approvedIds, caseSupplied.map((x) => x.name), declared),
              applicationKnowledge: applicationKnowledge(project),
              executionDataGuardrail,
            }),
            schema: agentReportJsonSchema(),
            maxToolCalls: bcfg.maxToolCalls,
            tools: EXECUTION_TOOL_NAMES.map((t) => BROWSER_TOOL_PREFIX + t),
            withheldTools: EXECUTION_WITHHELD_NAMES.map((t) => BROWSER_TOOL_PREFIX + t),
            policyExtra: { mode: 'execution', actionIds: approvedIds, inputActionIds: actions.filter((a) => a.approved && INPUT_KINDS.includes(a.kind)).map((a) => a.actionId), suppliedTokens: caseSupplied.map((x) => suppliedToken(x.name)) },
            snapshotMaxDepth: 6,
            signal: input.signal,
            run: this.deps.run,
            session: { stage: 'TestExecution', storyId: k.storyId, runId: k.runId, executionId: k.executionId, caseId: e.localCaseId, attempt: attemptId },
          });
        } catch (error) {
          sessionError = scrub((error as Error).message).slice(0, 300);
        } finally {
          await gw.close();
          execLog.closeOpen({ attemptId, localCaseId: e.localCaseId });
        }
        attempt.usage.sessions += 1;
        attempt.usage.costUsd += session?.costUsd ?? 0;
        attempt.usage.gatewayCalls += gateway.state.calls;

        const parsed = AgentReport.safeParse(session?.structured);
        const report = parsed.success && parsed.data.localCaseId === e.localCaseId ? parsed.data : null;
        const failure = sessionError ?? session?.failure ?? (report ? null : parsed.success ? `the report names ${parsed.data.localCaseId}, not ${e.localCaseId}` : `invalid report (${parsed.error.issues.slice(0, 3).map((x) => `${x.path.join('.')}: ${x.message}`).join('; ')})`);
        const evidenceIds = new Set(gateway.state.evidenceIds);
        const d = deriveOutcome({ entry: e, report, sessionFailure: failure, evidenceIds, writes: gateway.state.writes, authFailed: gateway.state.authFailed, cancelled: Boolean(input.signal?.aborted) });

        execLog.linkAssertions(attemptId, e.localCaseId, d.assertions);

        // Amendment proposals (never performed): recorded for a person to accept or decline.
        const amendments = report?.amendments.length ? await this.plans.proposeAmendments(k, attemptId, e.localCaseId, report.amendments.map((p) => ({ ...p, description: scrub(p.description), inputAndScope: scrub(p.inputAndScope), reason: scrub(p.reason) }))) : [];

        // Assertion citations in the evidence index.
        if (d.assertions.some((a) => a.evidenceIds.length)) {
          await withLock(this.plans.dir(k), () => {
            const idx = this.evidenceIndex(k);
            for (const a of d.assertions) for (const id of a.evidenceIds) { const it = idx.items.find((x) => x.evidenceId === id); if (it && !it.assertionIds.includes(a.assertionId)) it.assertionIds.push(a.assertionId); }
            writeJsonAtomic(this.file(k, 'evidence-index.json'), EvidenceIndex.parse(idx));
          });
        }
        const failureObs: FailureObservation | null = d.outcome === 'Failed' ? (() => {
          const a = d.assertions.find((x) => x.status === 'contradicted')!;
          return {
            assertionId: a.assertionId, expected: a.expected, actual: scrub(a.actual), reproduction: (report?.reproduction ?? []).map(scrub), environment: env.label, application: target.label,
            requirementRefs: requirementRefs(e), evidenceIds: a.evidenceIds, limitations: (report?.limitations ?? []).map(scrub), errors: (report?.errors ?? []).map(scrub),
            safelyReproducible: Object.keys(gateway.state.writes).length === 0,
            note: 'Observation only: no defect was created. Data-changing steps are never replayed automatically.',
          };
        })() : null;
        const ended = this.now();
        await record({
          ...baseResult(e, d.outcome, d.reasons.map(scrub)),
          startedAt: started.toISOString(), endedAt: ended.toISOString(), durationMs: ended.getTime() - started.getTime(),
          steps: d.steps.map((s) => ({ ...s, note: scrub(s.note) })), assertions: d.assertions.map((a) => ({ ...a, actual: scrub(a.actual), note: scrub(a.note) })),
          testData: (report?.testData ?? []).map((t) => ({ name: t.name, found: t.found, whySuitable: scrub(t.whySuitable), localReference: scrub(t.localReference) })),
          evidenceIds: [...evidenceIds], writes: { ...gateway.state.writes }, amendmentIds: amendments.map((a) => a.amendmentId), failure: failureObs,
          limitations: (report?.limitations ?? []).map(scrub), errors: [...(report?.errors ?? []).map(scrub), ...(failure ? [failure] : [])],
          session: {
            ok: session?.ok ?? false, failure, model: session?.model ?? null, costUsd: session?.costUsd ?? null, turns: session?.turns ?? null,
            toolCalls: session?.toolCalls.length ?? 0, gatewayCalls: gateway.state.calls, denials: gateway.state.denials.map((x) => ({ ...x, reason: scrub(x.reason) })),
            authInterruptions: gateway.state.authInterruptions, staleReferences: gateway.state.staleReferences, boundaryViolations: gateway.state.boundaryViolations, reportValid: report !== null,
          },
        });
      }
      attempt.status = input.signal?.aborted ? 'cancelled' : 'completed';
    } catch (error) {
      attempt.status = 'failed';
      attempt.error = scrub((error as Error).message).slice(0, 500);
      for (const e of ready.runnable) if (!attempt.cases.some((x) => x.localCaseId === e.localCaseId)) attempt.cases.push(baseResult(e, 'NotExecuted', [`The run stopped: ${attempt.error}`]));
    } finally {
      try { await client?.close(); } catch { /* ignore */ }
      if (server) { try { await (server as RunningBrowserServer).stop(); } catch { /* ignore */ } }
      unlock?.();
      rmSync(mcpOut, { recursive: true, force: true });
      attempt.current = null;
      attempt.endedAt = this.now().toISOString();
      // Cases are listed in plan order.
      attempt.cases.sort((a, b) => ready.selected.findIndex((x) => x.localCaseId === a.localCaseId) - ready.selected.findIndex((x) => x.localCaseId === b.localCaseId));
      await save();
      mkdirSync(pwDir, { recursive: true });
      writeJsonAtomic(path.join(pwDir, 'manifest.json'), {
        kind: 'sm1-execution-browser-run', playwrightRunId, environment: plan.environment, browser: attempt.browser, playwrightMcpVersion: bcfg.mcpVersion,
        relationships: attempt.relationships, attemptId, status: attempt.status, counts: attempt.counts, startedAt: attempt.startedAt, endedAt: attempt.endedAt,
        screenshots: existsSync(path.join(pwDir, 'screenshots')) ? readdirSync(path.join(pwDir, 'screenshots')).sort() : [],
        note: 'Sanitized browser run record. Raw Playwright MCP output was kept in a temporary folder and deleted; the SM1 execution directory holds the evidence index.',
      });
      appendAudit(this.file(k, 'audit.jsonl'), { at: attempt.endedAt, actor: input.actor, action: 'execution-finished', workspaceRevision: plan.revision, details: { attemptId, status: attempt.status, counts: attempt.counts, costUsd: attempt.usage.costUsd, error: attempt.error } });
      this.plans.refreshManifest(k);
    }
    return attempt;
  }
}

/** How a session uses a supplied value (it never sees the value itself). */
const SUPPLIED_USAGE = 'An authorized reviewer supplied this value for this attempt. Write the value exactly as given (the <supplied:...> token), for example as the url of browser_navigate or the text of an input, in a call of an action that lists this data in dataRefs. The trusted gateway substitutes the real value; responses show the token instead of the value.';

/** The plan entry as an execution session sees it: approval state per action, no approval bookkeeping. */
function sessionEntry(e: PlanCaseEntry, approvedIds: string[], suppliedNames: string[] = [], declared = false) {
  return {
    localCaseId: e.localCaseId, application: e.application, functionalArea: e.functionalArea, preconditions: e.preconditions,
    requiredData: e.requiredData.map((d) => (suppliedNames.includes(d.name)
      ? { name: d.name, purpose: d.purpose, source: d.source, value: suppliedToken(d.name), confirmedSynthetic: true, suppliedForThisAttempt: true, usage: SUPPLIED_USAGE }
      : { name: d.name, purpose: d.purpose, source: d.source, value: d.value, confirmedSynthetic: d.confirmation !== null || (declared && CONFIRMABLE_SOURCES.includes(d.source) && !neverConfirmable(d)) })),
    actions: e.actions.map((a) => ({
      actionId: a.actionId, ordinal: a.ordinal, sourceStep: a.sourceStep, kind: a.kind, description: a.description, target: a.target, locatorStrategy: a.locatorStrategy,
      dataRefs: a.dataRefs, sideEffects: a.sideEffects, dependsOn: a.dependsOn, isCleanup: a.isCleanup, approved: approvedIds.includes(a.actionId),
    })),
    assertions: e.assertions.map((v) => ({ assertionId: v.assertionId, afterActionId: v.afterActionId, sourceStep: v.sourceStep, description: v.description, expected: v.expected, method: v.method, oracle: v.oracle })),
    dependsOnCases: e.dependsOnCases, cleanupRequirements: e.cleanupRequirements, sideEffects: e.sideEffects, limitations: e.limitations,
  };
}

function findFile(dir: string, name: string): string | null {
  if (!existsSync(dir)) return null;
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop()!;
    for (const ent of readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, ent.name);
      if (ent.isDirectory()) stack.push(p);
      else if (ent.name === name) return p;
    }
  }
  return null;
}

export function renderSummary(executionId: string, storyId: number, a: Attempt): string {
  const lines = [
    `# Execution ${executionId}, attempt ${a.attemptId}`, '',
    `Story ${storyId}, plan revision ${a.planRevision}, ${a.environment} (${a.environmentLiveValidated ? 'live-validated' : 'not live-validated'}), Microsoft Edge ${a.browser.version ?? '(not found)'}.`,
    `Status: ${a.status}. Started ${a.startedAt}${a.endedAt ? `, ended ${a.endedAt}` : ''}. Elapsed ${Math.round(a.usage.elapsedMs / 1000)} s (sign-in waits ${Math.round(a.usage.authWaitMs / 1000)} s). Claude usage $${a.usage.costUsd.toFixed(2)} in ${a.usage.sessions} session(s), ${a.usage.gatewayCalls} browser calls.`,
    '', `| Outcome | Count |`, `| --- | --- |`, ...OUTCOMES.map((o) => `| ${o} | ${a.counts[o]} |`), '',
    '| Case | Outcome | Assertions verified | Evidence | Reason |', '| --- | --- | --- | --- | --- |',
    ...a.cases.map((c) => `| ${c.localCaseId} | ${c.outcome} | ${c.assertions.filter((x) => x.status === 'verified').length}/${c.assertions.length} | ${c.evidenceIds.length} | ${(c.reasons[0] ?? '').replace(/\|/g, '/').replace(/\r?\n/g, ' ').slice(0, 200)} |`),
  ];
  if (a.blockers.length) lines.push('', '## Blockers', '', ...a.blockers.map((b) => `- ${b}`));
  if (a.error) lines.push('', `Error: ${a.error}`);
  lines.push('', a.note, '');
  return lines.join('\n');
}

