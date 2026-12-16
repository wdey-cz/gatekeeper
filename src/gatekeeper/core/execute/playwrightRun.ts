import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { waitForApplication, type AuthObservation } from '../browser/auth';
import { startEdgeSession, type EdgeSession, type EdgeSessionOptions } from './edgeSession';
import { browserEnvSources, loadEnvironmentBrowserConfig, requireAutoSignIn, type AppTarget, type BrowserCheckConfig } from '../browser/config';
import { edgeVersion as installedEdgeVersion } from '../browser/edge';
import type { EnvironmentPolicy } from '../browser/environments';
import { McpHttpClient } from '../browser/mcpClient';
import { lockProfile, startBrowserServer, type BrowserServerOptions, type RunningBrowserServer } from '../browser/mcpServer';
import type { GatekeeperConfig } from '../config';
import { buildPlaywrightTestEnv } from '../runtime/childEnv';
import { runProcess, type RunProcessOptions, type RunProcessResult } from '../runtime/process';
import { applicationOf, environmentChoices } from '../../projects/context';
import type { ExecutionStoryService } from './executionStory';
import { dataEnvName, urlEnvName } from './generate';
import { MAX_EVIDENCE_FILES, MAX_EVIDENCE_FILE_BYTES, type TestFileRecord } from './playwrightExecutionSchema';
import { PlaywrightExecutionStore } from './playwrightExecutionStore';
import { parsePlanCases, type PlanCase } from './playwrightGenerate';
import { AUTH_UNAVAILABLE_REASON, buildResults, containsValue, readReport, scanSpec, type PlaywrightResults, type ReportTest, type ScannedTest } from './playwrightResults';
import { expectedResultId, redactValues, type StoryIds } from './playwrightPlan';
import { scrubber } from './run';
import { DebugLog } from './debugLog';
import { configSource } from './shim';
import { safeMessage, type PlanProgress } from './service';
import { ExecuteError } from './store';

/**
 * ExecutionPlaywrightRunService (V2 Playwright workflow, Stage 4): runs the stored, validated tests of one execution story with Playwright, in
 * Microsoft Edge, against the synthetic Devtest environment, and stores the results and their screenshots with the story.
 *
 * Nothing here calls Claude and nothing writes to Azure DevOps. The specs run exactly as stored: they are copied into a temporary workspace with
 * only two import specifiers rewritten (`@playwright/test` to the run's browser module, `gatekeeper-gk` to the gk runtime), and are never edited,
 * retried or healed. Authentication is the environment's dedicated Edge profile, signed in automatically by the trusted checkpoint (no manual
 * step; automatic sign-in must be configured, otherwise the run is refused). Supplied test data values reach the runner only as `GK_TESTDATA_*`
 * environment variables and are scrubbed from everything that is stored or logged. Requests are recorded, never blocked, and no data isolation is
 * claimed.
 *
 * A run that fails (sign-in, runner, report) leaves the earlier results and the generated tests exactly as they were. A cancelled run stores
 * partial results with status `cancelled`.
 */

export const RUN_STEPS = [
  'Verifying the saved plan and the generated tests',
  'Collecting the supplied test data (names only are shown)',
  'Preparing the isolated workspace',
  'Checking the sign-in (automatic)',
  'Running the Playwright tests',
  'Collecting the results and the evidence',
  'Saving the results',
] as const;
export const RUN_STEP_COUNT = RUN_STEPS.length;
export const runStage = (n: number, name: string): string => `Playwright execution ${n}/${RUN_STEP_COUNT}: ${name}`;

export interface ExecutionRunDeps {
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  edgeVersion?: () => string | null;
  browserConfig?: (environment: string) => BrowserCheckConfig;
  environmentPolicy?: EnvironmentPolicy;
  startServer?: (opts: BrowserServerOptions) => Promise<RunningBrowserServer>;
  client?: (url: string) => McpHttpClient;
  lockProfile?: (profileDir: string) => () => void;
  /** Starts the run's own Edge (a fake in tests). The sign-in and the tests share this one browser. */
  startEdge?: (opts: EdgeSessionOptions) => Promise<EdgeSession>;
  /** Starts the Playwright runner process (a fake in tests). */
  runner?: (o: RunProcessOptions) => Promise<RunProcessResult>;
  /** Absolute path of the Playwright test CLI (resolved from the repository by default). */
  playwrightCli?: () => string;
  testTimeoutMs?: number;
  /** Folder for the temporary workspaces. Default: `<repo>/pipeline_artifacts/_gk-run` (git-ignored; Playwright cannot compile TypeScript under node_modules). */
  workspaceRoot?: string;
  /** Source of the workspace's `gk-test.ts` (tests only: a headless launcher instead of Edge). */
  glueSource?: string;
}

/**
 * The progress of the run that is executing now, kept in memory only so the Results tab can show the latest run while it is still going. It is never
 * stored: the saved results (written once, when the run ends) replace it, and a restart of the Workspace simply drops it.
 */
export interface LiveRun {
  startedAt: string;
  total: number;
  finished: Array<{ caseId: string; title: string; status: 'passed' | 'failed' | 'blocked' | 'notRun' }>;
}
const LIVE_RUNS = new Map<string, LiveRun>();
/** The signed-in Edge is kept for the next test unless the test timed out or was interrupted (then a fresh one is started). */
const keepsEdge = (status: string): boolean => status !== 'timedOut' && status !== 'interrupted';
const liveKey = (ids: { storyId: number; runId: string; executionId: string }): string => `${ids.storyId}/${ids.runId}/${ids.executionId}`;
/** A copy of the progress of the run executing now for this execution story, or null. */
export const liveRunOf = (ids: { storyId: number; runId: string; executionId: string }): LiveRun | null => { const l = LIVE_RUNS.get(liveKey(ids)); return l ? { ...l, finished: l.finished.map((f) => ({ ...f })) } : null; };

export interface ExecutionRunResult {
  status: 'completed' | 'cancelled' | 'failed';
  failure: { kind: string; message: string } | null;
  totals: PlaywrightResults['totals'] | null;
}

class Failure extends Error { constructor(readonly kind: string, message: string) { super(message); } }
class Cancelled extends Error {}

const oneLine = (s: string): string => s.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();

export const DEFAULT_GLUE = "import { createGkTest } from './gkTest';\n\nexport * from '@playwright/test';\nexport const test = createGkTest();\n";
const IMPORT = /(\bimport\s+(?:[^'"`;]*?\s+from\s+)?)(['"])([^'"\n]+)\2/g;

export interface PreparedGkWorkspace { specs: string[] }

/**
 * Writes the isolated workspace: the two runtime files copied unchanged, the glue, the config, and the specs with their two import specifiers
 * rewritten. Anything else imported refuses the whole preparation. Never reuses an existing folder.
 */
export function prepareGkWorkspace(input: { workspaceDir: string; specs: ReadonlyArray<{ file: string; source: string }>; testTimeoutMs: number; globalTimeoutMs: number; glueSource?: string; runtimeDir?: string }): PreparedGkWorkspace {
  const { workspaceDir } = input;
  if (existsSync(workspaceDir)) throw new ExecuteError('invalid-state', 'The workspace of this run already exists and is never reused.');
  const runtimeDir = input.runtimeDir ?? __dirname;
  mkdirSync(path.join(workspaceDir, 'specs'), { recursive: true });
  for (const name of ['gkRuntime.ts', 'gkTest.ts']) writeFileSync(path.join(workspaceDir, name), readFileSync(path.join(runtimeDir, name)), { flag: 'wx' });
  writeFileSync(path.join(workspaceDir, 'gk-test.ts'), input.glueSource ?? DEFAULT_GLUE, { encoding: 'utf8', flag: 'wx' });
  writeFileSync(path.join(workspaceDir, 'playwright.config.ts'), configSource({ testTimeoutMs: input.testTimeoutMs, globalTimeoutMs: input.globalTimeoutMs }), { encoding: 'utf8', flag: 'wx' });
  for (const f of input.specs) {
    if (f.file.includes('/') || f.file.includes('\\')) throw new ExecuteError('invalid-state', 'A test file name is not flat.');
    const out = f.source.replace(IMPORT, (_whole, head: string, quote: string, spec: string) => {
      if (spec === '@playwright/test') return `${head}${quote}../gk-test${quote}`;
      if (spec === 'gatekeeper-gk') return `${head}${quote}../gkRuntime${quote}`;
      throw new ExecuteError('invalid-state', `${f.file} imports a module other than @playwright/test and gatekeeper-gk.`);
    });
    writeFileSync(path.join(workspaceDir, 'specs', f.file), out, { encoding: 'utf8', flag: 'wx' });
  }
  return { specs: input.specs.map((s) => s.file) };
}

export class ExecutionPlaywrightRunService {
  readonly store: PlaywrightExecutionStore;
  private readonly now: () => Date;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(
    private readonly config: GatekeeperConfig,
    private readonly stories: Pick<ExecutionStoryService, 'read' | 'approvedCases' | 'environment'>,
    private readonly deps: ExecutionRunDeps = {},
  ) {
    this.now = deps.now ?? (() => new Date());
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.store = new PlaywrightExecutionStore(config, { now: this.now });
  }

  private browserConfig(environment: string): BrowserCheckConfig {
    const project = this.config.project;
    const policy = this.deps.environmentPolicy ?? project.environmentPolicy;
    return (this.deps.browserConfig ?? ((e: string) => loadEnvironmentBrowserConfig(e, browserEnvSources(this.config.repoRoot, process.env, project), this.config.repoRoot, policy, project)))(environment);
  }

  /**
   * Everything that can be refused before a job starts. Reads only: the saved plan and the generated tests must verify, the approved cases must still
   * be those of the plan, every test file must be readable, and the possible evidence must fit the limit.
   */
  preflight(ids: StoryIds): { planText: string; planSha: string; planCases: PlanCase[]; files: Array<{ record: TestFileRecord; source: string; tests: ScannedTest[] }>; revision: number } {
    const story = this.stories.read(ids.storyId, ids.runId, ids.executionId);
    if (story.status !== 'complete') throw new ExecuteError('invalid-state', 'The execution story is not saved yet.');
    const view = this.store.read(ids);
    if (view.busy || view.interrupted) throw new ExecuteError('invalid-state', 'Another operation is running or was interrupted for this execution story.');
    if (!view.canExecute) throw new ExecuteError('invalid-state', view.stale ? 'The execution story changed after the plan was saved; save a new plan.' : view.problems[0] ?? 'There is no valid saved plan to run.');
    const tests = this.store.reusableTests(ids);
    if (!tests) throw new ExecuteError('invalid-state', 'There are no valid generated tests for the saved plan. Generate the tests first.');
    const planText = this.store.readPlan(ids);
    const planCases = parsePlanCases(planText);
    const cases = this.stories.approvedCases(ids.storyId, ids.runId);
    const approved = cases.map((c) => c.localCaseId);
    if (cases.length === 0 || approved.length !== planCases.length || approved.some((id) => !planCases.some((p) => p.caseId === id))) throw new ExecuteError('invalid-state', 'The approved cases no longer match the saved plan; save a new plan.');
    for (const c of cases) {
      const expected = c.case.steps.flatMap((s, i) => (s.expectedResult.trim() ? [expectedResultId(c.localCaseId, i + 1)] : []));
      const p = planCases.find((x) => x.caseId === c.localCaseId);
      if (!p || expected.length !== p.expectedIds.length || expected.some((id, i) => id !== p.expectedIds[i])) throw new ExecuteError('invalid-state', `The expected results of ${c.localCaseId} no longer match the saved plan; save a new plan.`);
    }
    let evidenceMax = 0;
    const files = tests.map((record) => {
      const source = readFileSync(this.store.testPath(ids, record.path), 'utf8');
      const scanned = scanSpec(source);
      if (scanned.length === 0) throw new ExecuteError('invalid-state', `${record.path} has no readable test.`);
      for (const t of scanned) {
        if (!approved.includes(t.caseId)) throw new ExecuteError('invalid-state', `${record.path} names ${t.caseId}, which is not an approved case.`);
        evidenceMax += t.verifies.length + 2;
      }
      return { record, source, tests: scanned };
    });
    if (evidenceMax > MAX_EVIDENCE_FILES) throw new ExecuteError('invalid-state', `These tests could produce ${evidenceMax} screenshots, more than the limit of ${MAX_EVIDENCE_FILES}. Generate fewer verifications.`);
    return { planText, planSha: this.store.readState(ids)?.plan?.sha256 ?? '', planCases, files, revision: view.revision };
  }

  /** The Execute job body. Refuses (throws) only before anything starts; an operational failure is recorded in the state and returned. */
  async run(input: StoryIds & { actor: string; typedName: string; progress: PlanProgress }): Promise<ExecutionRunResult> {
    const { progress } = input;
    const ids: StoryIds = { storyId: input.storyId, runId: input.runId, executionId: input.executionId };
    const typedName = oneLine(input.typedName);
    if (!typedName) throw new ExecuteError('invalid-input', 'Type your name to confirm the run.');
    if (typedName.length > 200) throw new ExecuteError('invalid-input', 'The name is longer than 200 characters.');
    const pre = this.preflight(ids);
    const project = this.config.project;

    let secretValues: string[] = [];
    const dbg = new DebugLog(this.store.dir(ids), 'runner', (t) => redactValues(t, secretValues.map((value) => ({ name: 'data', value }))));
    const say = (m: string, level: 'info' | 'warn' | 'error' = 'info'): void => { dbg.write('log', m, level); progress.log(redactValues(`[Executor] ${m}`, secretValues.map((value) => ({ name: 'data', value }))), level); };
    const startedAt = this.now();
    const began = await this.store.begin(ids, 'run', pre.revision);
    const token = began.token;
    let n = 0;
    const step = (i: number): void => {
      if (progress.signal?.aborted) throw new Cancelled();
      n = i;
      progress.stage(runStage(i, RUN_STEPS[i - 1]));
      say(RUN_STEPS[i - 1]);
    };

    const workspaceRoot = this.deps.workspaceRoot ?? path.join(this.config.repoRoot, 'pipeline_artifacts', '_gk-run');
    const workspaceDir = path.join(workspaceRoot, `${startedAt.getTime().toString(36)}-${randomBytes(4).toString('hex')}`);
    const outDir = path.join(os.tmpdir(), `gatekeeper-playwright-run-${randomBytes(4).toString('hex')}`);
    let server: RunningBrowserServer | null = null;
    let client: McpHttpClient | null = null;
    let edgeSession: EdgeSession | null = null;
    let unlock: (() => void) | null = null;
    let cancelled = false;
    let failure: Failure | null = null;
    let signIn: PlaywrightResults['signIn'] = null;
    let runner: PlaywrightResults['runner'] = null;
    let report = new Map<string, ReportTest>();
    let blocked = new Map<string, string>();
    let edge: string | null = null;
    let reachedRunner = false;
    let current: { file: string; key: string } | null = null;
    // Reads the report of one test run and keeps only that test's entry, so a later test never changes an earlier result.
    const mergeReport = (file: string, key: string): ReportTest | null => {
      try { const entry = readReport(JSON.parse(readFileSync(file, 'utf8'))).get(key) ?? null; if (entry) report.set(key, entry); return entry; } catch { return null; }
    };
    let built: ReturnType<typeof buildResults> | null = null;

    try {
      step(1);
      const cases = this.stories.approvedCases(ids.storyId, ids.runId);
      const story = this.stories.read(ids.storyId, ids.runId, ids.executionId);
      const environment = story.execution_story.environment;
      if (environment !== this.stories.environment()) throw new Failure('environment', 'The execution story names an environment that cannot be run against.');
      if (!environmentChoices(project).find((c) => c.key === environment)?.selectable) throw new Failure('environment', `Environment "${environment}" cannot be run against.`);

      step(2);
      const dataEnv: Record<string, string> = {};
      const nameOfEnv = new Map<string, string>();
      for (const d of story.test_data_required) {
        const env = dataEnvName(d.name);
        nameOfEnv.set(env, d.name);
        if (d.status === 'supplied' && d.value) { dataEnv[env] = d.value; secretValues.push(d.value); }
      }
      const scrub = scrubber(secretValues);
      for (const f of pre.files) {
        for (const t of f.tests) {
          const missing = t.dataEnv.filter((e) => !(e in dataEnv));
          if (missing.length) blocked.set(`${f.record.path}::${t.title}`, `test data not supplied: ${missing.map((e) => nameOfEnv.get(e) ?? 'unknown data item').join(', ')}`);
        }
      }
      const runnable = pre.files.flatMap((f) => f.tests.filter((t) => !blocked.has(`${f.record.path}::${t.title}`)));
      say(`${pre.files.reduce((s, f) => s + f.tests.length, 0)} test(s), ${runnable.length} runnable, ${Object.keys(dataEnv).length} data item(s) supplied`);

      if (runnable.length > 0) {
        step(3);
        this.cleanOld(workspaceRoot);
        const globalMs = Math.min(60 * 60_000, Math.max(10 * 60_000, runnable.length * 3 * 60_000));
        try { prepareGkWorkspace({ workspaceDir, specs: pre.files.map((f) => ({ file: f.record.path, source: f.source })), testTimeoutMs: this.deps.testTimeoutMs ?? 120_000, globalTimeoutMs: globalMs, ...(this.deps.glueSource ? { glueSource: this.deps.glueSource } : {}) }); } catch (error) {
          throw new Failure('workspace', safeMessage(error instanceof Error ? error.message : String(error), 300));
        }
        let cli: string;
        try {
          const req = createRequire(path.join(workspaceDir, 'x.js'));
          if (!this.deps.playwrightCli) req.resolve('@playwright/test');
          cli = (this.deps.playwrightCli ?? (() => req.resolve('@playwright/test/cli')))();
        } catch { throw new Failure('playwright-missing', 'Playwright (@playwright/test) cannot be resolved from the run workspace. It must be installed in the repository.'); }

        step(4);
        const bcfg = this.browserConfig(environment);
        try { requireAutoSignIn(bcfg); } catch (error) { throw new Failure('configuration', safeMessage((error as Error).message, 300)); }
        edge = project.browserChannel === 'msedge' ? (this.deps.edgeVersion ?? installedEdgeVersion)() : null;
        if (project.browserChannel === 'msedge' && !edge) throw new Failure('browser-missing', 'Microsoft Edge is not installed; it is mandatory (no fallback browser).');
        try { unlock = (this.deps.lockProfile ?? lockProfile)(bcfg.profileDir); } catch (error) { throw new Failure('profile-in-use', `The browser profile is in use: ${safeMessage((error as Error).message, 200)}`); }
        const product = new Map(cases.map((c) => [c.localCaseId, c.case.product]));
        const allApps = Object.keys(bcfg.apps);
        if (allApps.length === 0) throw new Failure('no-application', 'No application of this environment has an approved address.');
        const plan = pre.files.flatMap((f) => f.tests.filter((t) => !blocked.has(`${f.record.path}::${t.title}`)).map((t) => ({ file: f.record.path, title: t.title, caseId: t.caseId, key: `${f.record.path}::${t.title}` })));
        LIVE_RUNS.set(liveKey(ids), { startedAt: startedAt.toISOString(), total: plan.length, finished: [] });
        const markLive = (t: { caseId: string; title: string }, status: LiveRun['finished'][number]['status']): void => { LIVE_RUNS.get(liveKey(ids))?.finished.push({ caseId: t.caseId, title: safeMessage(t.title, 200), status }); };
        const clientFor = this.deps.client ?? ((u: string) => new McpHttpClient(u, { timeoutMs: bcfg.timeoutMs + 15_000 }));
        const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const agg = { exitCode: 0 as number | null, timedOut: false, durationMs: 0 };
        let required = false; let manual = false; let waited = 0; let last: AuthObservation['outcome'] = 'authenticated';
        let ran = 0;
        let stopped: Failure | null = null;
        let lastFailure: Failure | null = null;
        const loopStart = this.now().getTime();

        step(5);
        reachedRunner = true;
        // Each test: a fresh Edge window on the persistent profile and a fresh sign-in server; the trusted checkpoint reuses a surviving session or signs in once,
        // then exactly one runner invocation. Client, server and Edge are all closed in `finally`.
        for (let i = 0; i < plan.length && !stopped; i += 1) {
          const t = plan[i];
          if (progress.signal?.aborted) throw new Cancelled();
          if (this.now().getTime() - loopStart > globalMs) { say('The run time limit was reached; the tests not yet run are Not Verified.', 'warn'); break; }
          say(`Test ${i + 1}/${plan.length}: ${t.caseId}`);
          current = { file: path.join(workspaceDir, `report-${i + 1}.json`), key: t.key };
          const blockRest = (message: string): void => {
            if (ran === 0) throw new Failure('sign-in', message);
            for (const rest of plan.slice(i)) { blocked.set(rest.key, AUTH_UNAVAILABLE_REASON); markLive(rest, 'blocked'); }
            say(`${message} No further sign-in was attempted; the remaining tests are Blocked.`, 'warn');
            stopped = new Failure('sign-in', message);
          };
          // A failure to start the browser or the sign-in server ends the run as a failure only when no test has a result yet; later it stops the loop and the earlier results stand.
          const cannotStart = (failure: Failure): void => {
            if (ran === 0) throw failure;
            stopped = lastFailure = failure;
            say(`${failure.message} The remaining tests are Not Verified and the earlier results are kept.`, 'warn');
          };
          let keepEdge = false; // the signed-in Edge stays open for the next test when this one ran to a normal result
          try {
            // One Edge window for the whole run while it stays open: the sign-in session lives in it, so later tests need no new sign-in. A closed or crashed Edge is replaced.
            if (edgeSession && edgeSession.exited()) { try { await (edgeSession as EdgeSession).stop(); } catch { /* ignore */ } edgeSession = null; }
            if (!edgeSession) try { edgeSession = await (this.deps.startEdge ?? startEdgeSession)({ profileDir: bcfg.profileDir, headless: bcfg.headless }); } catch (error) { cannotStart(new Failure('browser-start', `Microsoft Edge could not be started for ${t.caseId}: ${safeMessage(error instanceof Error ? error.message : String(error), 240)}`)); break; }
            try {
              server = await (this.deps.startServer ?? startBrowserServer)({
                cdpEndpoint: edgeSession.endpoint,
                version: bcfg.mcpVersion, browser: bcfg.browser, ...(project.legacyNamespace ? {} : { permittedChannels: project.policy.browser.channels }), profileDir: bcfg.profileDir, outputDir: outDir, headless: bcfg.headless,
                navigationTimeoutMs: bcfg.timeoutMs, actionTimeoutMs: 10_000,
              });
              client = clientFor(server.url);
              await client.connect();
            } catch (error) { cannotStart(new Failure('server-start', `The sign-in server could not start for ${t.caseId}: ${safeMessage((error as Error).message, 200)}`)); break; }
            const own = applicationOf(project, product.get(t.caseId) ?? null);
            const appIds = Object.prototype.hasOwnProperty.call(bcfg.apps, own) ? [own] : allApps;
            let signedIn = true;
            for (const id of appIds) {
              const target: AppTarget = bcfg.apps[id];
              await client.callTool('browser_navigate', { url: target.url });
              const obs = await waitForApplication(client, target, {
                appHosts: bcfg.appHosts, allowManual: false, waitMs: bcfg.authWaitMs, ssoEmail: null, prefillSsoEmail: false, autoSignIn: bcfg.autoSignIn, identityProviderHosts: bcfg.identityProviderHosts,
                now: () => this.now().getTime(), sleep: this.sleep, emailState: { entered: false }, ...(progress.signal ? { signal: progress.signal } : {}),
                notify: { error: (m) => say(`Sign-in error: ${safeMessage(m, 200)}`, 'error'), info: (title, d) => say(`${safeMessage(title, 100)} (${safeMessage(d, 200)})`), action: () => undefined },
              });
              required = required || obs.signInRequired; manual = manual || obs.manualStep; waited += obs.durationMs; last = obs.outcome;
              if (obs.outcome !== 'authenticated') {
                signIn = { outcome: obs.outcome, required, waitedMs: waited };
                if (progress.signal?.aborted) throw new Cancelled();
                blockRest(obs.autoSignIn === 'blocked' ? `Automated sign-in to ${target.label} stopped (${obs.autoSignInReason ?? 'unknown'}). Nothing was retried.` : obs.outcome === 'timeout' ? `Automated sign-in to ${target.label} did not finish in time. Nothing was retried.` : `Sign-in to ${target.label} did not complete (${obs.outcome}). Nothing was retried.`);
                signedIn = false;
                break;
              }
            }
            if (!signedIn) break;

            if (edgeSession.exited()) { lastFailure = new Failure('browser-closed', 'Microsoft Edge was closed before the test started.'); say(`Microsoft Edge was closed before ${t.caseId} started; it is Not Verified.`, 'warn'); continue; }
            const reportFile = current.file;
            const env = buildPlaywrightTestEnv(process.env, {
              data: dataEnv,
              urls: Object.fromEntries(Object.entries(bcfg.apps).map(([id, a]) => [urlEnvName(id), a.url])),
              control: { GK_PROFILE_DIR: bcfg.profileDir, GK_CDP_ENDPOINT: edgeSession.endpoint, GK_ALLOWED_HOSTS: JSON.stringify([...new Set([...bcfg.appHosts, ...bcfg.identityProviderHosts])]), GK_BLOCKED_TESTS: JSON.stringify([...blocked.keys()]), GK_REPORT_FILE: reportFile },
            });
            dbg.write('runner-command', { test: t.key, args: ['playwright', 'test', '--config', 'playwright.config.ts', '--output', `out/t${i + 1}`, escapeRe(t.file), '-g', `${escapeRe(t.title)}$`], timeoutMs: (this.deps.testTimeoutMs ?? 120_000) + 90_000 });
            const result = await (this.deps.runner ?? runProcess)({
              command: process.execPath, args: [cli, 'test', '--config', 'playwright.config.ts', '--output', `out/t${i + 1}`, escapeRe(t.file), '-g', `${escapeRe(t.title)}$`], cwd: workspaceDir, env, stdin: '',
              timeoutMs: (this.deps.testTimeoutMs ?? 120_000) + 90_000, maxStdoutBytes: 20 * 1024 * 1024, ...(progress.signal ? { signal: progress.signal } : {}),
            });
            agg.exitCode = agg.exitCode === 0 ? (result.exitCode ?? null) : agg.exitCode; agg.timedOut = agg.timedOut || result.timedOut; agg.durationMs += Math.max(0, Math.round(result.durationMs));
            dbg.write('runner-result', { test: t.key, exitCode: result.exitCode ?? null, timedOut: result.timedOut, aborted: result.aborted ?? false, spawnError: result.spawnError ?? null, durationMs: Math.round(result.durationMs), stdoutTail: scrub(result.stdout).slice(-20_000), stderrTail: scrub(result.stderr).slice(-8_000) }, result.exitCode === 0 ? 'info' : 'warn');
            for (const line of scrub(`${result.stdout}\n${result.stderr}`).split(/\r?\n/).map((l) => safeMessage(l, 300)).filter(Boolean).slice(-20)) say(`runner: ${line}`);
            if (result.aborted || progress.signal?.aborted) throw new Cancelled();
            if (result.spawnError) { stopped = lastFailure = new Failure('runner', `The Playwright runner could not start: ${safeMessage(result.spawnError, 200)}`); break; }
            if (result.timedOut) { markLive(t, 'notRun'); lastFailure = new Failure('timeout', 'The Playwright run exceeded its time limit and was stopped; no results were stored.'); say(`Test ${t.caseId} exceeded its time limit and was stopped; it is Not Verified.`, 'warn'); continue; }
            const entry = mergeReport(reportFile, t.key);
            if (!entry) { markLive(t, 'notRun'); lastFailure = new Failure('report', 'The Playwright report is missing or cannot be read, so no results were stored.'); say(`Test ${t.caseId} produced no readable report; it is Not Verified.`, 'warn'); continue; }
            if (entry.annotations.some((a) => a.type === 'gk-auth-unavailable')) { blockRest('The test browser was not signed in when the test started (the application opened a sign-in page). Nothing was retried.'); break; }
            // The reason, in the console, the moment the test ends: what the test reported (the first lines of its error), never a value (scrubbed).
            const reason = entry.status === 'passed' ? '' : safeMessage(scrub(String(entry.error ?? '').replace(/\u001b?\[\d+(?:;\d+)*m/g, '')), 600);
            say(`Test ${i + 1}/${plan.length} ${t.caseId} ${entry.status === 'passed' ? 'passed' : entry.status === 'timedOut' ? 'timed out' : entry.status}${reason ? `: ${reason}` : ''}; ${keepsEdge(entry.status) && i + 1 < plan.length ? 'the signed-in browser stays open for the next test.' : 'the browser is closed.'}`, entry.status === 'passed' ? 'info' : 'warn');
            markLive(t, entry.status === 'passed' ? 'passed' : entry.status === 'failed' || entry.status === 'timedOut' || entry.status === 'interrupted' ? 'failed' : 'notRun');
            ran += 1;
            keepEdge = keepsEdge(entry.status);
          } finally {
            try { await client?.close(); } catch { /* the server is stopped next */ }
            client = null;
            if (server) { try { await (server as RunningBrowserServer).stop(); } catch { /* ignore */ } server = null; }
            // Edge is closed completely after every test (gracefully, so the profile can keep a session; the kill is only a time-out fallback).
            if (edgeSession && (!keepEdge || stopped || i + 1 >= plan.length)) { try { await (edgeSession as EdgeSession).stop(); } catch { /* ignore */ } edgeSession = null; }
            await this.sleep(500);
          }
        }
        current = null;
        signIn = signIn ?? { outcome: last, required, waitedMs: waited };
        runner = { exitCode: agg.exitCode, timedOut: agg.timedOut, durationMs: agg.durationMs };
        // Earlier results are never discarded: a failure ends the run as a failure only when no test was reported at all.
        if (ran === 0) throw (stopped ?? lastFailure ?? new Failure('report', 'The Playwright report is missing or cannot be read, so no results were stored.'));
        if (stopped || lastFailure) say(`Some tests were not run to a result (${(stopped ?? lastFailure)!.message}); they are Blocked or Not Verified and the earlier results are kept.`, 'warn');
        step(6);
        if ([...report.values()].some((r) => r.annotations.some((a) => a.type === 'gk-session-expired'))) say('A session expired during a test; that test is Blocked, not failed.', 'warn');
      } else {
        step(3); step(6);
        say('No test can run (the data they need is not supplied); nothing was started.', 'warn');
      }

      step(7);
      built = this.build({ ids, pre, cases, environment, startedAt, status: 'completed', actor: input.actor, typedName, runner, signIn, edge, report, blocked, workspaceDir, scrub });
      if (containsValue(built.results, secretValues)) throw new Failure('data-in-results', 'A supplied value appeared in the results and nothing was stored.');
      const text = `${JSON.stringify(built.results, null, 2)}\n`;
      await this.store.completeRun(ids, token, { results: text, evidence: built.evidence });
      say(`Results saved: ${built.results.totals.testsPassed} test(s) passed, ${built.results.totals.testsFailed} failed, ${built.results.totals.testsOther} blocked or not run; of ${built.results.totals.expectedResults} expected result(s), ${built.results.totals.passed} passed, ${built.results.totals.failed} failed, ${built.results.totals.notVerified} not verified`);
      return { status: 'completed', failure: null, totals: built.results.totals };
    } catch (error) {
      if (error instanceof Cancelled || progress.signal?.aborted) cancelled = true;
      else failure = error instanceof Failure ? error : error instanceof ExecuteError ? new Failure(error.code, error.message) : new Failure('internal', safeMessage(error instanceof Error ? error.message : String(error), 300));
      dbg.write('failure', cancelled ? { cancelled: true } : { kind: failure?.kind ?? null, message: failure?.message ?? null }, cancelled ? 'warn' : 'error');
      const scrub = scrubber(secretValues);
      if (cancelled) {
        // Cancellation stores what exists: whatever the runner reported is kept, everything else is not verified.
        try {
          const cases = this.stories.approvedCases(ids.storyId, ids.runId);
          if (reachedRunner && current) mergeReport((current as { file: string }).file, (current as { key: string }).key);
          const b = this.build({ ids, pre, cases, environment: this.stories.read(ids.storyId, ids.runId, ids.executionId).execution_story.environment, startedAt, status: 'cancelled', actor: input.actor, typedName, runner, signIn, edge, report, blocked, workspaceDir, scrub });
          if (containsValue(b.results, secretValues)) throw new Failure('data-in-results', 'A supplied value appeared in the results.');
          await this.store.completeRun(ids, token, { results: `${JSON.stringify(b.results, null, 2)}\n`, evidence: b.evidence, cancelled: true });
          say('Run cancelled; partial results were stored and unfinished expected results are not verified.', 'warn');
          return { status: 'cancelled', failure: { kind: 'cancelled', message: 'cancelled' }, totals: b.results.totals };
        } catch (storeError) {
          const message = safeMessage(redactValues(storeError instanceof Error ? storeError.message : String(storeError), secretValues.map((value) => ({ name: 'data', value }))), 300);
          try { await this.store.fail(ids, token, 'run', RUN_STEPS[Math.max(0, n - 1)] ?? 'Starting', 'cancelled'); } catch { /* the state already moved on */ }
          say(`Run cancelled; partial results could not be stored: ${message}`, 'error');
          return { status: 'cancelled', failure: { kind: 'cancelled', message: 'cancelled' }, totals: null };
        }
      }
      const f = failure as Failure;
      const message = safeMessage(redactValues(f.message, secretValues.map((value) => ({ name: 'data', value }))), 300);
      say(`Run failed: ${message}`, 'error');
      try { await this.store.fail(ids, token, 'run', RUN_STEPS[Math.max(0, n - 1)] ?? 'Starting', message); } catch { /* the state already moved on */ }
      return { status: 'failed', failure: { kind: f.kind, message }, totals: null };
    } finally {
      try { await client?.close(); } catch { /* ignore */ }
      if (server) { try { await (server as RunningBrowserServer).stop(); } catch { /* ignore */ } }
      if (edgeSession) { try { await (edgeSession as EdgeSession).stop(); } catch { /* ignore */ } }
      try { unlock?.(); } catch { /* ignore */ }
      try { rmSync(outDir, { recursive: true, force: true }); } catch { /* ignore */ }
      try { rmSync(workspaceDir, { recursive: true, force: true }); } catch { /* ignore */ }
      secretValues = [];
      LIVE_RUNS.delete(liveKey(ids));
    }
  }

  private build(a: {
    ids: StoryIds; pre: ReturnType<ExecutionPlaywrightRunService['preflight']>; cases: ReturnType<ExecutionStoryService['approvedCases']>; environment: string; startedAt: Date; status: 'completed' | 'cancelled';
    actor: string; typedName: string; runner: PlaywrightResults['runner']; signIn: PlaywrightResults['signIn']; edge: string | null; report: Map<string, ReportTest>; blocked: Map<string, string>; workspaceDir: string; scrub: (s: string) => string;
  }): ReturnType<typeof buildResults> {
    const root = path.resolve(a.workspaceDir);
    return buildResults({
      meta: {
        project: this.config.project.id, storyId: a.ids.storyId, runId: a.ids.runId, executionId: a.ids.executionId, planSha256: a.pre.planSha, environment: a.environment,
        startedAt: a.startedAt.toISOString(), endedAt: this.now().toISOString(), actor: a.actor, typedName: a.typedName, status: a.status, runner: a.runner, signIn: a.signIn, edgeVersion: a.edge ? safeMessage(a.edge, 60) : null,
      },
      planCases: a.pre.planCases,
      approved: a.cases.map((c) => ({ localCaseId: c.localCaseId, title: c.case.title })),
      omitted: this.store.readState(a.ids)?.tests?.omitted ?? [],
      specs: a.pre.files.map((f) => ({ file: f.record.path, tests: f.tests })),
      report: a.report, blocked: a.blocked, scrub: a.scrub,
      readEvidence: (p) => {
        const abs = path.resolve(p);
        const rel = path.relative(root, abs);
        if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || !existsSync(abs)) return null;
        try { const st = statSync(abs); if (!st.isFile() || st.size > MAX_EVIDENCE_FILE_BYTES) return null; return readFileSync(abs); } catch { return null; }
      },
    });
  }

  /** Removes temporary workspaces that an interrupted run left behind (older than a day). Best effort. */
  private cleanOld(root: string): void {
    try {
      for (const name of readdirSync(root)) {
        const p = path.join(root, name);
        try { if (Date.now() - statSync(p).mtimeMs > 24 * 3600_000) rmSync(p, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    } catch { /* the folder does not exist yet */ }
  }
}
