import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { GatekeeperConfig } from '../config';
import type { ExecutionStoryService } from './executionStory';
import { dataEnvName, urlEnvName } from './generate';
import { DebugLog } from './debugLog';
import type { HealerAgentRunner } from './healerAgent';
import { PlaywrightExecutionStore } from './playwrightExecutionStore';
import { parsePlanCases, validateExecutionGeneration } from './playwrightGenerate';
import { redactValues, type StoryIds } from './playwrightPlan';
import { scanSpec } from './playwrightResults';
import { GENERATION_OUTPUT_VERSION, PlaywrightGenerationOutput } from './schema';
import { Cancelled, safeMessage, type PlanProgress, type PlaywrightPlanService } from './service';
import { ExecuteError } from './store';
import { instructionValues } from './plannerAgent';
import type { HealerFailure } from './healerAgent';

/**
 * ExecutionPlaywrightHealService: the "Heal" step of the V2 Execute tab. It repairs the generated tests that failed in the last run with the
 * standalone Healer agent (healerAgent.ts) and stores the repaired files through the one store. It never runs a test (the Execute job that
 * follows does), never changes the plan, the approved cases, the data or any assertion on its own, and never stores anything that fails the same
 * validation as a generated set.
 *
 * What the backend checks after the agent (the agent's own rules are only a prompt):
 *   - exactly the same spec files, and exactly the same tests per case (no test added, dropped or moved to another case);
 *   - the whole generated set passes `validateExecutionGeneration` (the gk contract, forbidden constructs, plan order, expected-result coverage);
 *   - no file has fewer `expect(` or `gk.verify(` calls than before (a coarse guard against weakened tests; it cannot prove intent).
 * A failed or refused heal restores the earlier files and records them again, so the person can still run them. Not live-verified.
 */

export interface HealDeps {
  now?: () => Date;
  /** The Healer agent (the Workspace passes it only when GATEKEEPER_HEALER_AGENT is on). */
  healerAgent?: Pick<HealerAgentRunner, 'run'>;
  /** Signs the dedicated profile in (trusted checkpoint) and holds its lock while the agent runs. */
  signedIn?: Pick<PlaywrightPlanService, 'withSignedInProfile'>;
}

export interface HealStatus {
  /** Generated tests and stored results for the current plan exist: the button is shown (enabled only when `available`). */
  visible: boolean;
  /** The Healer agent is switched on (GATEKEEPER_HEALER_AGENT=on). */
  enabled: boolean;
  available: boolean;
  reason: string | null;
  failed: Array<{ caseId: string; title: string; file: string }>;
}

export interface HealResult {
  status: 'healed' | 'unchanged' | 'failed' | 'cancelled';
  failure: { kind: string; message: string } | null;
  issues: string[];
  /** Files whose content changed, by name. */
  changedFiles: string[];
  /** The agent's own report, trimmed and scrubbed. */
  report: string;
}

class HealFailure extends Error {
  constructor(readonly kind: string, message: string, readonly issues: string[] = []) { super(message); }
}

const ANSI = /\u001b?\[\d+(?:;\d+)*m/g;
const count = (text: string, re: RegExp): number => (text.match(re) ?? []).length;

/** The coarse "not weakened" comparison of one file. Returns the problem or null. Pure. */
export function weakenedBy(before: string, after: string): string | null {
  if (count(after, /(?<![\w$.])expect\s*\(/g) < count(before, /(?<![\w$.])expect\s*\(/g)) return 'it has fewer expect(...) assertions than before';
  if (count(after, /(?<![\w$.])gk\s*\.\s*verify\s*\(/g) < count(before, /(?<![\w$.])gk\s*\.\s*verify\s*\(/g)) return 'it has fewer gk.verify(...) calls than before';
  return null;
}

export class ExecutionPlaywrightHealService {
  readonly store: PlaywrightExecutionStore;
  private readonly now: () => Date;

  constructor(
    private readonly config: GatekeeperConfig,
    private readonly stories: Pick<ExecutionStoryService, 'read' | 'approvedCases' | 'environment'>,
    private readonly deps: HealDeps = {},
  ) {
    this.now = deps.now ?? (() => new Date());
    this.store = new PlaywrightExecutionStore(config, { now: this.now });
  }

  private failures(ids: StoryIds): HealerFailure[] {
    const text = this.store.readResults(ids);
    if (!text) return [];
    try {
      const r = JSON.parse(text) as { tests?: Array<{ testId: string; file: string; title: string; caseId: string; status: string; error?: string | null }> };
      return (r.tests ?? []).filter((t) => t.status === 'failed').map((t) => ({ testId: t.testId, file: t.file, title: t.title, caseId: t.caseId, error: safeMessage(String(t.error ?? '').replace(ANSI, ''), 1500) }));
    } catch { return []; }
  }

  /** Whether Heal is shown and whether it can start now. Reads only. */
  status(ids: StoryIds): HealStatus {
    const enabled = !!this.deps.healerAgent && !!this.deps.signedIn;
    const view = this.store.read(ids);
    const hasTests = !!this.store.reusableTests(ids);
    const hasResults = !!view.results && view.results.forCurrentPlan;
    const visible = hasTests && hasResults;
    const none = (reason: string, failed: HealStatus['failed'] = []): HealStatus => ({ enabled, visible, available: false, reason, failed });
    if (!enabled) return none('The Healer agent is off (GATEKEEPER_HEALER_AGENT).');
    if (view.busy || view.interrupted) return none('An operation is running or was interrupted for this execution story.');
    if (!view.canExecute) return none(view.stale ? 'The execution story changed after the plan was saved; save a new plan.' : view.problems[0] ?? 'There is no valid saved plan.');
    if (!hasTests) return none('There are no valid generated tests to repair.');
    if (!hasResults) return none('Run the tests first: there are no results for the current plan.');
    const failures = this.failures(ids);
    const failed = failures.map((f) => ({ caseId: f.caseId, title: f.title, file: f.file }));
    if (failures.length === 0) return none('No test failed in the last run.');
    return { enabled, visible, available: true, reason: null, failed };
  }

  /** Everything that can be refused before the job starts. Throws an ExecuteError. */
  preflight(ids: StoryIds): void {
    const s = this.status(ids);
    if (!s.available) throw new ExecuteError('invalid-state', s.reason ?? 'Heal is not available.');
  }

  /**
   * The Heal step. Refuses (throws) only before anything starts. After that a problem is returned, never thrown, and the earlier tests are
   * recorded again, so Execute can still run them.
   */
  async heal(input: StoryIds & { actor: string; progress: PlanProgress }): Promise<HealResult> {
    const { progress } = input;
    const ids: StoryIds = { storyId: input.storyId, runId: input.runId, executionId: input.executionId };
    this.preflight(ids);
    const healer = this.deps.healerAgent!;
    const signedIn = this.deps.signedIn!;
    let values: Array<{ name: string; value: string }> = [];
    const dbg = new DebugLog(this.store.dir(ids), 'healer', (t) => redactValues(t, values));
    const say = (m: string, level: 'info' | 'warn' | 'error' = 'info'): void => { dbg.write('log', m, level); progress.log(redactValues(`[Healer] ${m}`, values), level); };
    const stage = (n: string): void => progress.stage(n);
    const abortCheck = (): void => { if (progress.signal?.aborted) throw new Cancelled(); };
    const finish = (status: HealResult['status'], failure: HealResult['failure'], issues: string[], changedFiles: string[], report: string): HealResult => ({ status, failure, issues, changedFiles, report });

    // ---- the inputs, read and verified before the store is touched
    const view = this.store.read(ids);
    const state = view.state!;
    const records = this.store.reusableTests(ids)!;
    const omitted = state.tests?.omitted ?? [];
    const originals = records.map((r) => ({ name: r.path, content: readFileSync(path.join(this.store.testsDir(ids), r.path), 'utf8'), caseIds: r.caseIds ?? [] }));
    const failures = this.failures(ids);
    const planText = this.store.readPlan(ids);
    const planSha = state.plan!.sha256;
    const story = this.stories.read(ids.storyId, ids.runId, ids.executionId);
    if (story.status !== 'complete') throw new ExecuteError('invalid-state', 'The execution story is not saved.');
    values = story.test_data_required.filter((d) => d.status === 'supplied' && d.value).map((d) => ({ name: d.name, value: d.value as string }));
    const environment = story.execution_story.environment;
    if (environment !== this.stories.environment()) throw new ExecuteError('invalid-state', 'The execution story names an environment that cannot be used.');
    const allCases = this.stories.approvedCases(ids.storyId, ids.runId);
    const allPlanCases = parsePlanCases(planText);
    const planCases = allPlanCases.filter((p) => p.skipped === undefined);
    const cases = planCases.map((p) => allCases.find((c) => c.localCaseId === p.caseId)).filter((c): c is NonNullable<typeof c> => !!c);
    if (cases.length !== planCases.length) throw new ExecuteError('invalid-state', 'The approved cases no longer match the saved plan; save a new plan.');
    const testData = story.test_data_required.map((d) => ({ name: d.name, environmentVariable: dataEnvName(d.name) }));
    const extraEnvNames = [...testData.map((d) => d.environmentVariable), ...this.config.project.applications.map((a) => urlEnvName(a.id))];
    const nameOfEnv = new Map(testData.map((d) => [d.environmentVariable, d.name]));

    // ---- begin: the store records "generating"; the earlier files are restored on every failure below
    stage('Healing: preparing');
    const began = await this.store.begin(ids, 'generate', view.revision);
    const token = began.token;
    const restore = async (): Promise<void> => {
      try { await this.store.completeGeneration(ids, token, originals, omitted); } catch {
        try { await this.store.fail(ids, token, 'generate', 'Healing', 'The earlier tests could not be recorded again; generate the tests again.'); } catch { /* the state already moved on */ }
      }
    };
    try {
      abortCheck();
      say(`Repairing ${failures.length} failed test(s) in ${new Set(failures.map((f) => f.file)).size} file(s) with the Healer agent (Playwright Test MCP, guarded by hooks)`);
      const mcTrace = new DebugLog(this.store.dir(ids), 'healer_mc_debug', (t) => redactValues(t, values));
      const instructionText = state.instructions?.text ?? '';
      const attemptKey = token;
      const agentProgress: PlanProgress = { ...(progress.signal ? { signal: progress.signal } : {}), stage, log: (m, l) => say(m, l) };
      stage('Healing: repairing the tests with the Healer agent');
      const agent = await signedIn.withSignedInProfile({
        environment, cases, attemptKey, progress: agentProgress,
        hooks: { step: (n) => { abortCheck(); stage(`Healing: ${n === 2 ? 'starting the browser' : n === 3 ? 'checking sign-in' : 'repairing the tests with the Healer agent'}`); } },
      }, ({ bcfg, startUrl, cdpEndpoint }) => healer.run({
        bcfg, startUrl, ...(cdpEndpoint ? { cdpEndpoint } : {}), attemptDir: path.join(this.config.artifactRoot, '..', '.healer-agent', attemptKey), storyId: ids.storyId, runId: ids.runId, executionId: ids.executionId,
        files: originals.map((o) => ({ path: o.name, content: o.content })), failures: failures.map((f) => ({ ...f, error: redactValues(f.error, values) })),
        inputs: { 'story.json': { storyId: ids.storyId, generationRunId: ids.runId, executionId: ids.executionId, environment, testData: testData.map((d) => d.environmentVariable) }, ...(instructionText ? { 'instructions.json': { text: instructionText } } : {}) },
        textInputs: { 'plan.md': planText },
        suppliedData: values, suppliedValues: [...values.map((v) => v.value), ...(instructionText ? instructionValues(instructionText) : [])], ...(progress.signal ? { signal: progress.signal } : {}),
        onProgress: (e) => { if (e.kind !== 'tool') say(`Healer agent: ${e.detail}`); },
        trace: (e) => { if (e.kind === 'tool-call') mcTrace.write('tool-call', { seq: e.seq, name: e.name, input: e.input, result: e.resultText, isError: e.isError }, e.isError ? 'warn' : 'info'); else mcTrace.write('guard', { at: e.at, tool: e.tool, decision: e.decision, reason: e.reason }, e.decision === 'allow' ? 'info' : 'warn'); },
      }));
      abortCheck();
      say(`Healer agent finished (${agent.toolCalls} tool call(s); guard allowed ${agent.guard.allowed}, refused ${agent.guard.denied})`);
      for (const d of agent.guard.denials) say(`Refused by the guard: ${safeMessage(d, 200)}`, 'warn');
      const report = safeMessage(redactValues(agent.report, values), 1500);
      dbg.write('agent-output', { ok: agent.ok, failure: agent.failure, report: agent.report, files: agent.files }, agent.ok ? 'info' : 'error');
      if (!agent.ok) throw new HealFailure('agent', `The healer agent failed: ${safeMessage(`${agent.failure?.kind ?? 'error'}: ${agent.failure?.message ?? ''}`)}`);

      // ---- what the agent wrote is untrusted
      stage('Healing: validating the repaired tests');
      say('Validating the repaired tests');
      const before = new Map(originals.map((o) => [o.name, o]));
      const after = new Map(agent.files.map((f) => [f.path, f.content]));
      const issues: string[] = [];
      for (const name of before.keys()) if (!after.has(name)) issues.push(`${name}: the file was removed`);
      for (const name of after.keys()) if (!before.has(name)) issues.push(`${name}: a new file was added (Heal only repairs the existing files)`);
      for (const o of originals) {
        const next = after.get(o.name);
        if (next === undefined) continue;
        const sameCases = (list: string[]): string => [...list].sort().join(',');
        const now = scanSpec(next).map((t) => `${t.caseId}`);
        const was = scanSpec(o.content).map((t) => `${t.caseId}`);
        if (sameCases(now) !== sameCases(was)) issues.push(`${o.name}: the tests of the file changed (${was.join(', ') || 'none'} before, ${now.join(', ') || 'none'} after)`);
        const weak = weakenedBy(o.content, next);
        if (weak) issues.push(`${o.name}: ${weak}`);
      }
      if (issues.length) throw new HealFailure('refused', 'The repaired tests were refused; the earlier tests are kept.', issues);
      const tests = agent.files.flatMap((f) => scanSpec(f.content).map((t) => ({ file: f.path, name: t.title, caseIds: [t.caseId], dataNames: t.dataEnv.map((e) => nameOfEnv.get(e)).filter((n): n is string => typeof n === 'string') })));
      const parsed = PlaywrightGenerationOutput.safeParse({
        schemaVersion: GENERATION_OUTPUT_VERSION, storyId: ids.storyId, generationRunId: ids.runId, planRevision: 1, planSha256: planSha,
        files: agent.files, tests, notes: ['Repaired by the Healer agent; it did not run the tests.'], omissions: [],
      });
      if (!parsed.success) throw new HealFailure('invalid-output', 'The repaired tests do not match the required structure.', parsed.error.issues.slice(0, 10).map((i) => safeMessage(`${i.path.join('.')}: ${i.message}`, 300)));
      const valid = validateExecutionGeneration(parsed.data, {
        storyId: ids.storyId, runId: ids.runId, planRevision: 1, planSha256: planSha,
        cases: cases.map((c) => ({ localCaseId: c.localCaseId, title: c.case.title })), dataNames: story.test_data_required.map((d) => d.name), extraEnvNames,
        generationDir: this.config.repoRoot, allowedImports: [], planCases, values,
      });
      if (!valid.value) throw new HealFailure('invalid-output', 'The repaired tests were refused by validation; the earlier tests are kept.', valid.issues);
      abortCheck();

      const changed = originals.filter((o) => after.get(o.name) !== o.content).map((o) => o.name);
      if (changed.length === 0) {
        await restore();
        say('The Healer agent changed nothing. The tests are unchanged.', 'warn');
        return finish('unchanged', null, [], [], report);
      }
      stage('Healing: saving the repaired tests');
      if (this.store.readState(ids)?.plan?.sha256 !== planSha) throw new HealFailure('stale', 'The plan changed while the tests were being repaired; nothing was stored.');
      const byFile = new Map<string, string[]>();
      for (const t of valid.value.tests) byFile.set(t.file, [...(byFile.get(t.file) ?? []), ...t.caseIds]);
      await this.store.completeGeneration(ids, token, valid.value.files.map((f) => ({ ...f, caseIds: byFile.get(f.name) ?? before.get(f.name)?.caseIds ?? [] })), omitted);
      say(`Repaired ${changed.length} test file(s): ${changed.join(', ')}. Execute runs them next.`);
      return finish('healed', null, [], changed, report);
    } catch (error) {
      await restore();
      const cancelled = error instanceof Cancelled || progress.signal?.aborted === true;
      const failure = cancelled ? { kind: 'cancelled', message: 'cancelled' }
        : error instanceof HealFailure ? { kind: error.kind, message: error.message }
        : error instanceof ExecuteError ? { kind: error.code, message: error.message }
        : { kind: 'internal', message: error instanceof Error ? error.message : String(error) };
      const issues = error instanceof HealFailure ? error.issues.map((i) => safeMessage(redactValues(i, values), 300)) : [];
      say(cancelled ? 'Healing cancelled. The earlier tests are kept.' : `Healing failed: ${safeMessage(redactValues([failure.message, ...issues.slice(0, 3)].join(' | '), values), 400)}`, cancelled ? 'warn' : 'error');
      return finish(cancelled ? 'cancelled' : 'failed', failure, issues, [], '');
    }
  }
}
