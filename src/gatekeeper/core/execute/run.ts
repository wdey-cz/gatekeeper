import { createHash, randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { waitForApplication, type AuthObservation } from '../browser/auth';
import { browserEnvSources, loadEnvironmentBrowserConfig, requireAutoSignIn, type AppTarget, type BrowserCheckConfig } from '../browser/config';
import { edgeVersion as installedEdgeVersion } from '../browser/edge';
import type { EnvironmentPolicy } from '../browser/environments';
import { McpHttpClient } from '../browser/mcpClient';
import { lockProfile, startBrowserServer, type BrowserServerOptions, type RunningBrowserServer } from '../browser/mcpServer';
import type { GatekeeperConfig } from '../config';
import { sha256 } from '../publish/store';
import type { WorkspaceService } from '../publish/workspace';
import type { ReviewService } from '../review/service';
import { runProcess, type RunProcessOptions, type RunProcessResult } from '../runtime/process';
import { buildPlaywrightTestEnv } from '../runtime/childEnv';
import { applicationOf, environmentChoices } from '../../projects/context';
import { dataEnvName, PlaywrightGenerateService, urlEnvName } from './generate';
import { EXECUTE_SCHEMA_VERSION, type ExecuteState, type GenerationManifest, type RunRecord, type RunResults, type TestStatus } from './schema';
import type { PlanProgress } from './service';
import { ExecuteError, ExecuteStore } from './store';
import { prepareWorkspace } from './workspace';

/**
 * PlaywrightRunService (Playwright Tests workflow, Stage E5): runs one stored, validated generation with Playwright, in Microsoft Edge, against
 * one of the synthetic environments (Devtest or QAstage), and stores the results under the same run: `execute/runs/X001/`.
 *
 * Separate from generation. Nothing here calls Claude and nothing writes to Azure DevOps. Specs are never edited, retried or healed: they run
 * exactly as stored. Authentication is the environment's dedicated Edge profile, signed in automatically by the trusted checkpoint (no manual sign-in; the
 * profile lock is held for the whole run), never an exported cookie or token. Test data values are decrypted in memory only for the data items
 * the specs declare, go only into the runner's environment, and are scrubbed from everything that is stored.
 */

export const RUN_STEPS = [
  'Verifying the generation, the approved plan and the cases',
  'Collecting the supplied test data (names only are shown)',
  'Preparing the isolated workspace',
  'Checking the sign-in (automatic)',
  'Running the Playwright tests',
  'Collecting the results and the evidence',
  'Saving the results',
] as const;
export const RUN_STEP_COUNT = RUN_STEPS.length;
/** The job stage text of step n: the Workspace reads the "n/7" from it. */
export const runStage = (n: number, name: string): string => `Playwright run ${n}/${RUN_STEP_COUNT}: ${name}`;

export interface PlaywrightRunDeps {
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  edgeVersion?: () => string | null;
  browserConfig?: (environment: string) => BrowserCheckConfig;
  environmentPolicy?: EnvironmentPolicy;
  startServer?: (opts: BrowserServerOptions) => Promise<RunningBrowserServer>;
  client?: (url: string) => McpHttpClient;
  lockProfile?: (profileDir: string) => () => void;
  /** Starts the Playwright runner process (a fake in tests). */
  runner?: (o: RunProcessOptions) => Promise<RunProcessResult>;
  /** Absolute path of the Playwright test CLI (resolved from the repository by default). */
  playwrightCli?: () => string;
  /** The per-test timeout of the generated config. */
  testTimeoutMs?: number;
}

export interface RunOutcome {
  status: 'completed' | 'failed' | 'cancelled';
  executionRunId: string | null;
  failure: { kind: string; message: string } | null;
}

class Failure extends Error { constructor(readonly kind: string, message: string) { super(message); } }
class Cancelled extends Error {}

const oneLine = (s: string): string => s.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
/** Removes paths, e-mail addresses and long tokens. Supplied values are removed separately (`scrubber`). */
function safeMessage(s: string, max: number): string {
  return oneLine(s.replace(/\u001b\[[0-9;]*m/g, '')).replace(/[A-Za-z]:\\[^\s'"`]*/g, '<path>').replace(/\/(?:Users|home)\/[^\s'"`]*/g, '<path>').replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, '<email>').replace(/[A-Za-z0-9_\-+/=]{32,}/g, '<token>').slice(0, max);
}

/** Replaces every supplied value (4 characters or more; shorter ones would damage ordinary text) with a marker. */
export function scrubber(values: readonly string[]): (s: string) => string {
  const list = [...new Set(values.filter((v) => v.length >= 4))].sort((a, b) => b.length - a.length);
  return (s) => { let out = s; for (const v of list) out = out.split(v).join('<data>'); return out; };
}

/** Keeps a runner log readable and bounded; every line passes `safeMessage`. */
function logLines(s: string): string {
  return s.split(/\r?\n/).map((l) => safeMessage(l, 400)).filter(Boolean).slice(-600).join('\n');
}

// ------------------------------------------------------------------ the Playwright JSON report (only what is read)
const ReportTest = z.object({
  annotations: z.array(z.object({ type: z.string(), description: z.string().optional() }).passthrough()).optional(),
  results: z.array(z.object({
    status: z.string(), duration: z.number().optional(),
    errors: z.array(z.object({ message: z.string().optional() }).passthrough()).optional(),
    attachments: z.array(z.object({ name: z.string(), path: z.string().optional() }).passthrough()).optional(),
  }).passthrough()).optional(),
}).passthrough();
type ReportSuite = { specs?: Array<{ title: string; file: string; tests?: Array<z.infer<typeof ReportTest>> }>; suites?: ReportSuite[] };
const ReportSuite: z.ZodType<ReportSuite> = z.lazy(() => z.object({
  specs: z.array(z.object({ title: z.string(), file: z.string(), tests: z.array(ReportTest).optional() }).passthrough()).optional(),
  suites: z.array(ReportSuite).optional(),
}).passthrough());
const Report = z.object({ suites: z.array(ReportSuite).optional() }).passthrough();

export interface FoundTest { status: TestStatus; durationMs: number | null; error: string | null; blocked: string[]; passive: string[]; screenshots: Array<{ kind: 'final' | 'failure'; file: string }> }

const STATUS: Record<string, TestStatus> = { passed: 'passed', failed: 'failed', timedOut: 'timedOut', skipped: 'skipped', interrupted: 'interrupted' };

/** The tests of a Playwright JSON report, keyed by "<spec file>::<title>". */
export function walkReport(raw: unknown): Map<string, FoundTest> {
  const out = new Map<string, FoundTest>();
  const visit = (s: ReportSuite): void => {
    for (const spec of s.specs ?? []) {
      const t = spec.tests?.[0];
      const last = t?.results?.at(-1);
      if (!t || !last) continue;
      const ann = (type: string): string[] => [...new Set((t.annotations ?? []).filter((a) => a.type === type).map((a) => String(a.description ?? '').slice(0, 200)).filter(Boolean))];
      out.set(`${spec.file.split('\\').join('/')}::${spec.title}`, {
        status: STATUS[last.status] ?? 'interrupted', durationMs: typeof last.duration === 'number' ? Math.round(last.duration) : null,
        error: last.errors?.map((e) => e.message ?? '').find(Boolean) ?? null, blocked: ann('gk-blocked-host').slice(0, 20), passive: ann('gk-passive-host').slice(0, 20),
        screenshots: (last.attachments ?? []).flatMap((a) => (a.path && (a.name === 'gk-final' || a.name === 'gk-failure') ? [{ kind: a.name === 'gk-final' ? 'final' as const : 'failure' as const, file: a.path }] : [])),
      });
    }
    for (const c of s.suites ?? []) visit(c);
  };
  for (const s of Report.parse(raw).suites ?? []) visit(s);
  return out;
}

const within = (root: string, file: string): boolean => { const r = path.relative(root, file); return !!r && !r.startsWith('..') && !path.isAbsolute(r); };
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47]);

export class PlaywrightRunService {
  private readonly store: ExecuteStore;
  private readonly now: () => Date;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly generator: PlaywrightGenerateService;

  constructor(private readonly config: GatekeeperConfig, private readonly review: ReviewService, private readonly workspaces: Pick<WorkspaceService, 'read'>, private readonly deps: PlaywrightRunDeps = {}) {
    this.store = new ExecuteStore(config);
    this.now = deps.now ?? (() => new Date());
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.generator = new PlaywrightGenerateService(config, review, workspaces);
  }

  /**
   * Everything that can be refused before a job starts. Reads only. The generation must verify (manifest and every file hash), the plan must
   * still be the approved one the generation was made from, the approved cases must still be exactly those bound to it, and the environment must
   * be one a run is allowed against.
   */
  preflight(storyId: number, runId: string, generationId: string): { state: ExecuteState; manifest: GenerationManifest } {
    const { state } = this.generator.preflight(storyId, runId); // approved plan, plan.md hash, case hashes
    const { manifest, problem } = this.store.readGeneration(storyId, runId, generationId);
    if (!manifest) throw new ExecuteError('invalid-state', `Generation ${generationId} cannot be used: ${problem ?? 'it cannot be verified'}.`);
    if (manifest.plan.sha256 !== state.approved?.planSha256 || manifest.plan.revision !== state.approved.planRevision) throw new ExecuteError('invalid-state', `Generation ${generationId} was made from another plan than the approved one. Generate again.`);
    const a = manifest.cases.map((c) => `${c.localCaseId}:${c.revision}:${c.contentHash}`).sort();
    const b = state.cases.map((c) => `${c.localCaseId}:${c.revision}:${c.contentHash}`).sort();
    if (a.length !== b.length || a.some((v, i) => v !== b[i])) throw new ExecuteError('invalid-state', `The approved cases changed after generation ${generationId} was made. Generate again.`);
    if (!environmentChoices(this.config.project).find((c) => c.key === manifest.environment)?.selectable) throw new ExecuteError('invalid-input', `Environment "${manifest.environment}" cannot be run against.`);
    return { state, manifest };
  }

  private browserConfig(environment: string): BrowserCheckConfig {
    const project = this.config.project;
    const policy = this.deps.environmentPolicy ?? project.environmentPolicy;
    return (this.deps.browserConfig ?? ((e: string) => loadEnvironmentBrowserConfig(e, browserEnvSources(this.config.repoRoot, process.env, project), this.config.repoRoot, policy, project)))(environment);
  }

  async run(input: { storyId: number; runId: string; generationId: string; typedName: string; acknowledgeWrites: boolean; actor: string; progress: PlanProgress }): Promise<RunOutcome> {
    const { storyId, runId, progress } = input;
    const typedName = oneLine(input.typedName);
    if (!typedName) throw new ExecuteError('invalid-input', 'Type your name to confirm the run.');
    if (typedName.length > 200) throw new ExecuteError('invalid-input', 'The name is longer than 200 characters.');
    if (input.acknowledgeWrites !== true) throw new ExecuteError('invalid-input', 'Confirm that the tests may create or change synthetic data in the environment.');
    const pre = this.preflight(storyId, runId, input.generationId);
    const { manifest } = pre;
    const project = this.config.project;
    const environment = manifest.environment;
    const startedAt = this.now();
    const manifestSha = sha256(readFileSync(path.join(this.store.generationDir(storyId, runId, input.generationId), 'manifest.json'), 'utf8'));

    // The run record exists from the first step: a stopped process leaves an "interrupted" run, never a missing one.
    const xid = await this.store.mutate(storyId, runId, () => {
      const at = startedAt.toISOString();
      for (const id of this.store.runIds(storyId, runId)) {
        const old = this.store.readRunRecord(storyId, runId, id);
        if (old?.status === 'running') {
          this.store.writeRunRecord({ ...old, status: 'interrupted', endedAt: at, durationMs: Math.max(0, startedAt.getTime() - Date.parse(old.startedAt)), failure: { step: old.stages.at(-1)?.step ?? null, kind: 'interrupted', message: 'The process stopped before this run finished.' } });
          this.store.appendAudit(storyId, runId, { at, actor: 'gatekeeper', action: 'run-interrupted', workspaceRevision: pre.state.revision, details: { executionRunId: id } });
        }
      }
      const id = this.store.nextRunId(storyId, runId);
      mkdirSync(this.store.runDir(storyId, runId, id), { recursive: true });
      const state = this.store.readState(storyId, runId)!;
      const record: RunRecord = {
        schemaVersion: EXECUTE_SCHEMA_VERSION, ...(project.id ? { project: project.id } : {}), storyId, runId, executionRunId: id, status: 'running', generationId: input.generationId, manifestSha256: manifestSha,
        plan: manifest.plan, environment, startedBy: input.actor, acknowledgedName: typedName, acknowledgedWrites: true, startedAt: at, endedAt: null, durationMs: null,
        stages: [], signIn: null, data: [], runner: null, resultsSha256: null, failure: null,
      };
      this.store.writeRunRecord(record);
      const next: ExecuteState = { ...state, revision: state.revision + 1, latestRun: id, updatedAt: at };
      this.store.writeState(next);
      this.store.appendAudit(storyId, runId, { at, actor: input.actor, action: 'run-requested', workspaceRevision: next.revision, details: { executionRunId: id, generationId: input.generationId, manifestSha256: manifestSha, environment, acknowledgedName: typedName, acknowledgedWrites: true } });
      return id;
    });

    let rec = this.store.readRunRecord(storyId, runId, xid)!;
    const persist = (): void => this.store.writeRunRecord(rec);
    const step = (n: number): void => {
      if (progress.signal?.aborted) throw new Cancelled();
      const name = RUN_STEPS[n - 1];
      rec = { ...rec, stages: [...rec.stages, { step: n, name, at: this.now().toISOString() }] };
      persist();
      progress.stage(runStage(n, name));
    };
    const runDir = this.store.runDir(storyId, runId, xid);
    const workspaceDir = path.join(runDir, 'workspace');
    const outDir = path.join(os.tmpdir(), `gatekeeper-playwright-run-${xid}-${randomBytes(3).toString('hex')}`);
    let server: RunningBrowserServer | null = null;
    let client: McpHttpClient | null = null;
    let unlock: (() => void) | null = null;
    let failure: Failure | null = null;
    let cancelled = false;
    let secretValues: string[] = [];
    let resultsSha: string | null = null;

    try {
      step(1);
      step(2);
      // ---- the data the specs declare, by name; values only into the runner's environment, only for the cases they were saved for
      const inputs = this.review.executeInputs(storyId, runId);
      const names = [...new Set(manifest.tests.flatMap((t) => t.dataNames))];
      const byName = new Map<string, string[]>();
      for (const d of inputs.testData) byName.set(d.name, [...(byName.get(d.name) ?? []), d.dataId]);
      const envOf = new Map(names.map((n) => [n, dataEnvName(n)]));
      const dataState = new Map<string, RunRecord['data'][number]['state']>();
      const dataEnv: Record<string, string> = {};
      const wanted = names.flatMap((n) => (byName.get(n)?.length === 1 ? byName.get(n)! : []));
      const got = wanted.length ? this.review.executionValues(storyId, runId, wanted) : { items: [], missing: [], unreadable: [] };
      for (const n of names) {
        const ids = byName.get(n) ?? [];
        if (ids.length === 0) { dataState.set(n, 'missing'); continue; }
        if (ids.length > 1 || [...envOf].some(([k, v]) => v === envOf.get(n) && k !== n)) { dataState.set(n, 'ambiguous'); continue; }
        const item = got.items.find((i) => i.dataId === ids[0]);
        if (!item) { dataState.set(n, got.unreadable.includes(ids[0]) ? 'unreadable' : 'missing'); continue; }
        const forCases = manifest.tests.filter((t) => t.dataNames.includes(n)).flatMap((t) => t.caseIds);
        if (forCases.length && !forCases.some((c) => item.appliesTo.includes(c))) { dataState.set(n, 'not-for-the-cases'); continue; }
        dataState.set(n, 'supplied');
        dataEnv[envOf.get(n)!] = item.value;
        secretValues.push(item.value);
      }
      rec = { ...rec, data: names.map((n) => ({ name: n, state: dataState.get(n) ?? 'missing' })) };
      persist();
      const blockedReason = (t: GenerationManifest['tests'][number]): string | null => {
        const bad = t.dataNames.filter((n) => dataState.get(n) !== 'supplied');
        return bad.length ? `test data not available: ${bad.join(', ')}` : null;
      };
      const runnable = manifest.tests.filter((t) => !blockedReason(t));

      let found = new Map<string, FoundTest>();
      let runnerInfo: RunRecord['runner'] = null;
      const scrub = scrubber(secretValues);
      let logText = '';

      if (runnable.length > 0) {
        // ---- step 3: the isolated workspace
        step(3);
        const generationDir = this.store.generationDir(storyId, runId, input.generationId);
        const globalMs = Math.min(60 * 60_000, Math.max(10 * 60_000, runnable.length * 3 * 60_000));
        try { prepareWorkspace({ repoRoot: this.config.repoRoot, generationDir, workspaceDir, manifest, testTimeoutMs: this.deps.testTimeoutMs ?? 120_000, globalTimeoutMs: globalMs }); } catch (error) {
          throw new Failure('workspace', safeMessage(error instanceof Error ? error.message : String(error), 300));
        }
        let cli: string;
        try {
          const req = createRequire(path.join(workspaceDir, 'x.js'));
          // The real runner must be able to resolve Playwright from the run folder (it sits inside the repository); a test double supplies its own CLI.
          if (!this.deps.playwrightCli) req.resolve('@playwright/test');
          cli = (this.deps.playwrightCli ?? (() => req.resolve('@playwright/test/cli')))();
        } catch { throw new Failure('playwright-missing', 'Playwright (@playwright/test) cannot be resolved from the run folder. It must be installed in the repository.'); }

        // ---- step 4: Edge only, profile lock, the existing sign-in checkpoint. The browser server is stopped before the tests start.
        step(4);
        const bcfg = this.browserConfig(environment);
        try { requireAutoSignIn(bcfg); } catch (error) { throw new Failure('configuration', safeMessage((error as Error).message, 300)); }
        const edge = project.browserChannel === 'msedge' ? (this.deps.edgeVersion ?? installedEdgeVersion)() : null;
        if (project.browserChannel === 'msedge' && !edge) throw new Failure('browser-missing', 'Microsoft Edge is not installed; it is mandatory (no fallback browser).');
        try { unlock = (this.deps.lockProfile ?? lockProfile)(bcfg.profileDir); } catch (error) { throw new Failure('profile-in-use', `The browser profile is in use: ${safeMessage((error as Error).message, 200)}`); }
        try {
          server = await (this.deps.startServer ?? startBrowserServer)({
            version: bcfg.mcpVersion, browser: bcfg.browser, ...(project.legacyNamespace ? {} : { permittedChannels: project.policy.browser.channels }), profileDir: bcfg.profileDir, outputDir: outDir, headless: bcfg.headless,
            navigationTimeoutMs: bcfg.timeoutMs, actionTimeoutMs: 10_000,
          });
          client = (this.deps.client ?? ((u: string) => new McpHttpClient(u, { timeoutMs: bcfg.timeoutMs + 15_000 })))(server.url);
          await client.connect();
        } catch (error) { throw new Failure('server-start', `The sign-in check could not start: ${safeMessage((error as Error).message, 200)}`); }
        const caseProduct = new Map(this.workspaces.read(storyId, runId)?.cases.map((c) => [c.localCaseId, c.case.product]) ?? []);
        const runnableCases = new Set(runnable.flatMap((t) => t.caseIds));
        const needed = [...new Set([...runnableCases].map((id) => applicationOf(project, caseProduct.get(id) ?? null)))].filter((id) => Object.prototype.hasOwnProperty.call(bcfg.apps, id));
        const targets = needed.length ? needed : Object.keys(bcfg.apps);
        if (targets.length === 0) throw new Failure('no-application', 'No application of this environment has an approved address.');
        let required = false; let manual = false; let waited = 0; let last: AuthObservation['outcome'] = 'authenticated';
        for (const id of targets) {
          const target: AppTarget = bcfg.apps[id];
          await client.callTool('browser_navigate', { url: target.url });
          const obs = await waitForApplication(client, target, {
            appHosts: bcfg.appHosts, allowManual: false, waitMs: bcfg.authWaitMs, ssoEmail: null, prefillSsoEmail: false, autoSignIn: bcfg.autoSignIn, identityProviderHosts: bcfg.identityProviderHosts,
            now: () => this.now().getTime(), sleep: this.sleep, emailState: { entered: false }, ...(progress.signal ? { signal: progress.signal } : {}),
            notify: {
              error: (m) => progress.log(`Sign-in error: ${safeMessage(m, 200)}`, 'error'),
              info: (t, d) => progress.log(`${safeMessage(t, 100)} (${safeMessage(d, 200)})`),
              action: () => undefined, // never called: there is no manual sign-in step
            },
          });
          required = required || obs.signInRequired; manual = manual || obs.manualStep; waited += obs.durationMs; last = obs.outcome;
          if (obs.outcome !== 'authenticated') {
            rec = { ...rec, signIn: { required, manualStep: manual, outcome: obs.outcome, waitedMs: waited } };
            if (progress.signal?.aborted) throw new Cancelled();
            throw new Failure('sign-in', obs.autoSignIn === 'blocked' ? `Automated sign-in to ${target.label} stopped (${obs.autoSignInReason ?? 'unknown'}). The run is Blocked; nothing was retried.` : obs.outcome === 'timeout' ? `Automated sign-in to ${target.label} did not finish in time. The run is Blocked; nothing was retried.` : `Sign-in to ${target.label} did not complete (${obs.outcome}).`);
          }
        }
        rec = { ...rec, signIn: { required, manualStep: manual, outcome: last, waitedMs: waited } };
        persist();
        // The sign-in browser must be gone before the tests open the same profile.
        try { await client.close(); } catch { /* ignore */ }
        client = null;
        try { await server.stop(); } catch { /* ignore */ }
        server = null;
        await this.sleep(1000);

        // ---- step 5: the runner. Allowlisted environment; data values only here.
        step(5);
        const reportFile = path.join(workspaceDir, 'report.json');
        const blocked = manifest.tests.filter((t) => blockedReason(t)).map((t) => `${t.file}::${t.name}`);
        const env = buildPlaywrightTestEnv(process.env, {
          data: dataEnv,
          urls: Object.fromEntries(Object.entries(bcfg.apps).map(([id, a]) => [urlEnvName(id), a.url])),
          control: { GK_PROFILE_DIR: bcfg.profileDir, GK_ALLOWED_HOSTS: JSON.stringify([...new Set([...bcfg.appHosts, ...bcfg.identityProviderHosts])]), GK_BLOCKED_TESTS: JSON.stringify(blocked), GK_REPORT_FILE: reportFile },
        });
        const result = await (this.deps.runner ?? runProcess)({
          command: process.execPath, args: [cli, 'test', '--config', 'playwright.config.ts'], cwd: workspaceDir, env, stdin: '', timeoutMs: globalMs + 60_000, maxStdoutBytes: 20 * 1024 * 1024,
          ...(progress.signal ? { signal: progress.signal } : {}),
        });
        runnerInfo = { exitCode: result.exitCode, timedOut: result.timedOut, durationMs: result.durationMs };
        logText = scrub(logLines(`${result.stdout}\n${result.stderr}`));
        if (result.aborted || progress.signal?.aborted) throw new Cancelled();
        if (result.spawnError) throw new Failure('runner', `The Playwright runner could not start: ${safeMessage(result.spawnError, 200)}`);
        if (result.timedOut) throw new Failure('timeout', 'The Playwright run exceeded its time limit and was stopped; no results were stored.');

        // ---- step 6: the report. A missing or unreadable report is a failed run, never "all passed".
        step(6);
        try { found = walkReport(JSON.parse(readFileSync(reportFile, 'utf8'))); } catch { throw new Failure('report', 'The Playwright report is missing or cannot be read, so no results were stored.'); }
      } else {
        step(3); step(6);
      }

      // ---- step 7: evidence, derived outcomes, results
      step(7);
      const evidenceDir = path.join(runDir, 'evidence');
      const testsOut: RunResults['tests'] = [];
      for (const t of manifest.tests) {
        const reason = blockedReason(t);
        const f = found.get(`${t.file}::${t.name}`);
        const status: TestStatus = reason ? 'blocked' : f?.status ?? 'notRun';
        const evidence: RunResults['tests'][number]['evidence'] = [];
        for (const shot of f?.screenshots ?? []) {
          const abs = path.resolve(shot.file);
          if (!within(workspaceDir, abs) || !existsSync(abs)) continue;
          const bytes = readFileSync(abs);
          if (bytes.length < 8 || bytes.length > 8 * 1024 * 1024 || !bytes.subarray(0, 4).equals(PNG)) continue;
          const name = `${t.testId}-${shot.kind}.png`;
          mkdirSync(evidenceDir, { recursive: true });
          copyFileSync(abs, path.join(evidenceDir, name));
          evidence.push({ file: name, sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length });
        }
        const err = f?.error ? scrub(safeMessage(f.error, 400)) : null;
        testsOut.push({
          testId: t.testId, file: t.file, name: t.name, status, durationMs: f?.durationMs ?? null,
          error: status === 'passed' ? null : (err ?? reason ?? (status === 'notRun' ? 'The test did not appear in the Playwright report.' : null)),
          blockedHosts: (f?.blocked ?? []).map((h) => safeMessage(h, 200)), externalPassiveHosts: (f?.passive ?? []).map((h) => safeMessage(h, 200)), evidence, dataNames: t.dataNames, blockedReason: reason,
        });
      }
      const outcomeOf = (ids: string[]): RunResults['cases'][number]['outcome'] => {
        const rows = testsOut.filter((x) => ids.includes(x.testId));
        if (rows.length === 0) return 'NoGeneratedTest';
        if (rows.some((r) => r.status === 'failed' || r.status === 'timedOut')) return 'Failed';
        if (rows.every((r) => r.status === 'passed')) return 'Passed';
        return 'Blocked';
      };
      const cases: RunResults['cases'] = [...manifest.mapping.mapped.map((m) => ({ localCaseId: m.localCaseId, title: m.title, testIds: m.testIds })), ...manifest.mapping.unmappedCases.map((c) => ({ localCaseId: c.localCaseId, title: c.title, testIds: [] as string[] }))]
        .sort((a, b) => a.localCaseId.localeCompare(b.localCaseId)).map((c) => ({ ...c, outcome: outcomeOf(c.testIds) }));
      const count = (s: TestStatus[]): number => testsOut.filter((t) => s.includes(t.status)).length;
      const results: RunResults = {
        schemaVersion: EXECUTE_SCHEMA_VERSION, ...(project.id ? { project: project.id } : {}), storyId, runId, executionRunId: xid, generationId: input.generationId, manifestSha256: manifestSha, environment, createdAt: this.now().toISOString(),
        tests: testsOut, cases, totals: { tests: testsOut.length, passed: count(['passed']), failed: count(['failed', 'timedOut']), blocked: count(['blocked']), other: count(['skipped', 'interrupted', 'notRun']) },
      };
      const serialized = JSON.stringify(results);
      for (const v of secretValues) if (v.length >= 4 && serialized.includes(v)) throw new Failure('data-in-results', 'A supplied value appeared in the results and nothing was stored.');
      resultsSha = this.store.writeResults(storyId, runId, xid, results);
      if (logText) { mkdirSync(path.join(runDir, 'logs'), { recursive: true }); writeFileSync(path.join(runDir, 'logs', 'runner.log'), logText.slice(-100_000), { encoding: 'utf8', flag: 'wx' }); }
      rec = { ...rec, runner: runnerInfo };
    } catch (error) {
      if (error instanceof Cancelled || progress.signal?.aborted) cancelled = true;
      else failure = error instanceof Failure ? error : new Failure('internal', safeMessage(error instanceof Error ? error.message : String(error), 300));
    } finally {
      try { await client?.close(); } catch { /* ignore */ }
      if (server) { try { await (server as RunningBrowserServer).stop(); } catch { /* ignore */ } }
      try { unlock?.(); } catch { /* ignore */ }
      try { rmSync(outDir, { recursive: true, force: true }); } catch { /* ignore */ }
      // The workspace keeps the specs and the copied modules; the test output and the raw report are removed once harvested.
      try { rmSync(path.join(workspaceDir, 'out'), { recursive: true, force: true }); rmSync(path.join(workspaceDir, 'report.json'), { force: true }); } catch { /* ignore */ }
      secretValues = [];
    }

    const endedAt = this.now();
    const status: RunOutcome['status'] = cancelled ? 'cancelled' : failure ? 'failed' : 'completed';
    const failed = failure as Failure | null;
    const final: RunRecord = {
      ...rec, status, endedAt: endedAt.toISOString(), durationMs: Math.max(0, endedAt.getTime() - startedAt.getTime()), resultsSha256: resultsSha,
      failure: failed ? { step: rec.stages.at(-1)?.step ?? null, kind: failed.kind, message: safeMessage(failed.message, 400) } : cancelled ? { step: rec.stages.at(-1)?.step ?? null, kind: 'cancelled', message: 'The run was cancelled; the browser and the profile lock were released.' } : null,
    };
    await this.store.mutate(storyId, runId, () => {
      this.store.writeRunRecord(final);
      const state = this.store.readState(storyId, runId);
      this.store.appendAudit(storyId, runId, { at: endedAt.toISOString(), actor: status === 'completed' ? input.actor : 'gatekeeper', action: status === 'completed' ? 'run-completed' : status === 'cancelled' ? 'run-cancelled' : 'run-failed', workspaceRevision: state?.revision ?? null, details: { executionRunId: xid, resultsSha256: resultsSha, kind: final.failure?.kind ?? null } });
    });
    return { status, executionRunId: xid, failure: final.failure ? { kind: final.failure.kind, message: final.failure.message } : null };
  }
}
