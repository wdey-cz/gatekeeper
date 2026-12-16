// V2 Playwright workflow, Stage 4: running the stored tests of one execution story. Synthetic data only. Most tests use a fake Playwright runner
// and a fake browser; one test runs the REAL Playwright CLI against a local fixture in headless Chromium (no Edge, no Devtest, no network). No
// Azure DevOps and no Claude session is involved in running (Claude is used only to store the generated tests, through a fake).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { chromium } from '@playwright/test';
import { edgeArgs, readDebugPort, startEdgeSession } from '../execute/edgeSession';
import { playwrightMcpArgs } from '../browser/mcpServer';
import { buildPlaywrightTestEnv } from '../runtime/childEnv';
import { loadEnvironmentBrowserConfig } from '../browser/config';
import type { McpHttpClient } from '../browser/mcpClient';
import { IDP_PATTERNS } from '../browser/observe';
import { loadConfig } from '../config';
import { ExecutionStoryService, type ExecutionPlanFile } from '../execute/executionStory';
import { ExecutionPlaywrightGenerateService, parsePlanCases, testTitle } from '../execute/playwrightGenerate';
import { ExecutionPlaywrightPlanService } from '../execute/playwrightPlan';
import { parseResults, type PlaywrightResults } from '../execute/playwrightResults';
import { DEFAULT_GLUE, ExecutionPlaywrightRunService, prepareGkWorkspace, liveRunOf, RUN_STEP_COUNT } from '../execute/playwrightRun';
import type { DiscoveryInput, PlanProgress } from '../execute/service';
import { ExecuteError } from '../execute/store';
import { loadRun } from '../publish/runs';
import { WorkspaceService } from '../publish/workspace';
import { SecretBox } from '../review/secrets';
import { ReviewService } from '../review/service';
import type { RunProcessOptions, RunProcessResult } from '../runtime/process';
import { validDesign, validReview } from './fixtures/design';
import { TEST_ENVIRONMENTS } from './fixtures/environments';
import { outcome, scripted } from './fixtures/fakeClaude';
import { ACTOR, newRepo, RUN_A, STORY, writeRun } from './fixtures/publishFakes';
import { TEST_TARGET_ENV } from './fixtures/target';

const EXEC = 'ES20260101T000000Z-abcdef';
const IDS = { storyId: STORY, runId: RUN_A, executionId: EXEC };
const VALUE = 'VCC-4711-SECRETVALUE';
const ORION = 'https://devtest.example.com/orion/queue';
const COMPASS = 'https://devtest.example.com/compass/ui/main';
const IDP = 'https://login.idp.example/authorize?client_id=1&state=secret-state';
const AUTO_PASSWORD = 'Zq7!synthetic-pass-9';
const real = loadConfig(TEST_TARGET_ENV, process.cwd());
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const sha = (b: Buffer | string): string => createHash('sha256').update(b).digest('hex');

const storyFile = (): ExecutionPlanFile => ({
  tokens_used: null, time_taken: 1000,
  execution_story: {
    environment: 'devtest', title: 'Widget checks', summary: 'Checks the widget text for the approved cases.',
    instructions: [
      { order: 1, instruction: 'Open the widget record', expected_result: 'The widget opens', test_case_ids: ['TC-001', 'TC-002'], requirement_ids: ['REQ-001'], data_refs: ['Existing VCC ID'] },
      { order: 2, instruction: 'Look at the widget content', expected_result: 'Plain readable text is shown', test_case_ids: ['TC-001', 'TC-002'], requirement_ids: [], data_refs: [] },
    ],
  },
  test_cases_covered: [
    { test_case_id: 'TC-001', title: 'Synthetic case 1', requirement_ids: ['REQ-001'], instruction_orders: [1, 2] },
    { test_case_id: 'TC-002', title: 'Synthetic case 2', requirement_ids: ['REQ-001'], instruction_orders: [1, 2] },
  ],
  test_data_required: [
    { name: 'Existing VCC ID', description: 'An existing VCC record that the cases open', test_case_ids: ['TC-001', 'TC-002'], kind: 'identifier', status: 'supplied', value: VALUE },
    // Listed under a case that is not approved, so planning does not skip TC-002 (a case the story lists under an item without a value is skipped there). TC-002's generated test still reads it: the run blocks that test, the second line of defence.
    { name: 'Withheld item', description: 'A value that nobody supplied', test_case_ids: ['TC-009'], kind: 'credential', status: 'withheld', value: null },
  ],
});

const planOf = (ids: string[]) => ({
  schemaVersion: '1.0', storyId: STORY, generationRunId: RUN_A, environment: 'devtest', summary: 'Synthetic plan.',
  cases: ids.map((id) => ({
    localCaseId: id, application: 'orion', startingPoint: 'Orion landing page', preconditions: ['Signed in.'],
    steps: [{ order: 1, action: 'Open the widget page', expected: 'one', sourceStep: 1, locatorHint: null }, { order: 2, action: 'Read the widget content', expected: 'two', sourceStep: 2, locatorHint: null }],
    dataNeeds: ['Existing VCC ID'], observations: [], risks: [], limitations: [],
  })),
  explorationNotes: [],
});

type Plan = ReturnType<typeof parsePlanCases>;
const verifyLines = (c: string, ids: string[], check = "await expect(page.locator('#status')).toHaveText('ready');"): string => ids.map((e) => `    await gk.verify(page, '${c}', '${e}', async () => { ${check} });`).join('\n');
const specText = (title: string, body: string): string => `import { test, expect } from '@playwright/test';\nimport { gk } from 'gatekeeper-gk';\n\ntest(${JSON.stringify(title)}, async ({ page }) => {\n    await page.goto(process.env.GK_URL_ORION ?? '');\n${body}\n});\n`;

/** TC-001: one test verifying both expected results with the supplied data. TC-002: a test that needs the withheld item. */
function defaultSpecs(plan: Plan): Array<{ path: string; content: string }> {
  const p1 = plan.find((p) => p.caseId === 'TC-001')!;
  const p2 = plan.find((p) => p.caseId === 'TC-002')!;
  return [
    { path: 'widget-one.spec.ts', content: specText(testTitle('TC-001', p1.adoId, 'opens and reads'), `    const id = process.env.GK_TESTDATA_EXISTING_VCC_ID ?? '';\n    await page.getByRole('link', { name: id }).click();\n${verifyLines('TC-001', p1.expectedIds)}`) },
    { path: 'widget-two.spec.ts', content: specText(testTitle('TC-002', p2.adoId, 'needs the withheld item'), `    const x = process.env.GK_TESTDATA_WITHHELD_ITEM ?? '';\n    await page.getByRole('link', { name: x }).click();\n${verifyLines('TC-002', p2.expectedIds)}`) },
  ];
}

function fakeBrowser(o: { signIn?: 'needed' | 'rejected'; rejectAfter?: number } = {}) {
  const calls: string[] = [];
  const life = { locked: 0, unlocked: 0, started: 0, stopped: 0, closed: 0 };
  const edge = { started: 0, stopped: 0, endpoint: 'http://127.0.0.1:9333', closedByUser: false, startError: null as string | null, failStartAt: 0, failServerAt: 0, exitedAt: [] as number[], edgeOpts: [] as Array<Record<string, unknown>>, serverOpts: [] as Array<Record<string, unknown>>, order: [] as string[] };
  const state = { needSignIn: o.signIn !== undefined, rejects: o.signIn === 'rejected', signedIn: false, passwordTyped: 0 };
  const onIdp = (): boolean => state.needSignIn && !state.signedIn;
  const client = {
    // A new Edge starts signed out; a client attached to a running Edge sees that Edge's session.
    connect: async () => undefined, close: async () => { life.closed += 1; },
    listTools: async () => ['browser_navigate', 'browser_tabs', 'browser_snapshot', 'browser_find', 'browser_type'].map((name) => ({ name, description: name, inputSchema: { type: 'object' } })),
    callTool: async (name: string, args?: Record<string, unknown>) => {
      calls.push(name);
      let text = 'ok';
      if (name === 'browser_tabs') text = `### Result\n- 0: (current) [App](${onIdp() ? IDP : ORION})`;
      if (name === 'browser_find') text = onIdp() && args?.regex === IDP_PATTERNS.passwordField ? 'Found 1 match\n- textbox "Password" [ref=e11]' : 'No matches found.';
      if (name === 'browser_type' && onIdp()) { state.passwordTyped += 1; if (!state.rejects && !(o.rejectAfter !== undefined && state.passwordTyped > o.rejectAfter)) state.signedIn = true; }
      return { isError: false, content: [{ type: 'text', text }], text };
    },
  } as unknown as McpHttpClient;
  return {
    calls, life, state, edge,
    deps: {
      startEdge: async (o: Record<string, unknown>) => {
        if (edge.startError || edge.failStartAt === edge.started + 1) throw new Error(edge.startError ?? 'Edge is already running on this profile.');
        edge.started += 1; state.signedIn = false; const n = edge.started; edge.edgeOpts.push(o); edge.order.push('edge-start');
        return { endpoint: edge.endpoint, pid: 4242, exited: () => edge.closedByUser || edge.exitedAt.includes(n), stop: async () => { edge.stopped += 1; edge.order.push('edge-stop'); return 'graceful' as const; } };
      },
      edgeVersion: () => '158.0.0.0', environmentPolicy: TEST_ENVIRONMENTS,
      lockProfile: () => { life.locked += 1; return () => { life.unlocked += 1; }; },
      startServer: async (o: Record<string, unknown>) => { if (edge.failServerAt === life.started + 1) throw new Error('npx failed'); life.started += 1; edge.serverOpts.push(o); edge.order.push('mcp-start'); return { url: 'http://127.0.0.1:1/mcp', port: 1, pid: 1, stderrTail: () => '', stop: async () => { life.stopped += 1; edge.order.push('mcp-stop'); return 'killed' as const; } }; },
      client: () => client,
    },
  };
}

interface Setup {
  config: any; dir: string; stories: ExecutionStoryService; plan: Plan; planSha: string; logs: string[]; stages: string[];
  progress: (signal?: AbortSignal) => PlanProgress; bcfg: any; browser: ReturnType<typeof fakeBrowser>; wsRoot: string; store: ExecutionPlaywrightRunService['store'];
}

async function setup(o: { specs?: (plan: Plan) => Array<{ path: string; content: string }>; signIn?: 'needed' | 'rejected'; autoSignIn?: boolean; rejectAfter?: number } = {}): Promise<Setup> {
  const repo = newRepo();
  const config = { ...repo.config, execution: real.execution };
  const design = validDesign() as Record<string, any>;
  design.testCases[0].steps[0].expectedResult = 'The widget page opens.';
  writeRun(config, RUN_A, { design: design as never, review: validReview([]) });
  const workspaces = new WorkspaceService(config);
  await workspaces.init(STORY, RUN_A, ACTOR);
  for (const id of ['TC-001', 'TC-002']) {
    let w = workspaces.require(STORY, RUN_A);
    const c = w.cases.find((x) => x.localCaseId === id)!;
    await workspaces.markReady(STORY, RUN_A, { actor: ACTOR, expectedRevision: w.revision, localCaseId: id, expectedCaseRevision: c.revision });
    w = workspaces.require(STORY, RUN_A);
    await workspaces.approveCase(STORY, RUN_A, { actor: ACTOR, expectedRevision: w.revision, localCaseId: id, expectedCaseRevision: c.revision, expectedContentHash: c.contentHash });
  }
  const keyFile = path.join(config.artifactRoot, '..', 'pwrun-test-key', 'review.key');
  const review = new ReviewService(config, { now: () => new Date('2026-03-01T00:00:00.000Z'), assertRunUsable: (s, r) => { loadRun(config.artifactRoot, s, r); }, readWorkspace: (s, r) => workspaces.read(s, r), secrets: new SecretBox(() => keyFile) });
  const now = () => new Date('2026-12-13T10:00:00.000Z');
  const stories = new ExecutionStoryService(config, review, workspaces, { now, executable: 'unused', run: async () => { throw new Error('no Claude here'); } });
  const dir = path.join(config.artifactRoot, String(STORY), RUN_A, 'execute', EXEC);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'execution_plan.json'), `${JSON.stringify(storyFile(), null, 2)}\n`);
  const logs: string[] = [];
  const stages: string[] = [];
  const progress = (signal?: AbortSignal): PlanProgress => ({ ...(signal ? { signal } : {}), stage: (s) => stages.push(s), log: (m) => logs.push(m) });
  const planner = { discover: async (_: DiscoveryInput) => ({ ok: true, structured: planOf(['TC-001', 'TC-002']) }) as never };
  const planService = new ExecutionPlaywrightPlanService(config, stories, planner as never, { now, registry: { read: () => ({ entries: [{ generationRunId: RUN_A, localCaseId: 'TC-001', adoTestCaseId: 12345, status: 'published', verification: 'verified' }] }) } as never });
  const saved = await planService.savePlan({ ...IDS, actor: ACTOR, progress: progress() });
  assert.equal(saved.status, 'succeeded', JSON.stringify(saved.failure));
  const plan = parsePlanCases(readFileSync(path.join(dir, 'plan.md'), 'utf8'));
  const planSha = planService.store.readState(IDS)!.plan!.sha256;
  // the generated tests, stored through the real generation service with a fake session
  const files = (o.specs ?? defaultSpecs)(plan);
  const tests: unknown[] = [];
  for (const f of files) for (const m of f.content.matchAll(/\btest\(("(?:[^"\\]|\\.)*")/g)) { const name = JSON.parse(m[1]) as string; tests.push({ file: f.path, name, caseIds: [/^(TC-\d{3})/.exec(name)![1]], dataNames: [] }); }
  const gen = new ExecutionPlaywrightGenerateService(config, stories, { now, executable: 'unused', run: scripted(outcome({ schemaVersion: '1.0', storyId: STORY, generationRunId: RUN_A, planRevision: 1, planSha256: planSha, files, tests, notes: [] })).run as never });
  const g = await gen.generate({ ...IDS, actor: ACTOR, progress: progress() });
  assert.equal(g.status, 'succeeded', JSON.stringify(g));
  const profile = mkdtempSync(path.join(os.tmpdir(), 'gk-pwrun-profile-'));
  const bcfg = loadEnvironmentBrowserConfig('devtest', {
    DEVTEST_ORION: ORION, DEVTEST_COMPASS: COMPASS, SSO_EMAIL: 'qa.automation@example.org', ...(o.autoSignIn === false ? {} : { SSO_PASSWORD: AUTO_PASSWORD, SSO_AUTO_SIGNIN: 'true' }), SM1_BROWSER_PROFILE_DIR: profile, SM1_BROWSER_AUTH_WAIT_MS: '30000',
  }, repo.root, TEST_ENVIRONMENTS);
  const wsRoot = mkdtempSync(path.join(os.tmpdir(), 'gk-pwrun-ws-'));
  return { config, dir, stories, plan, planSha, logs, stages, progress, bcfg, browser: fakeBrowser({ ...(o.signIn ? { signIn: o.signIn } : {}), ...(o.rejectAfter !== undefined ? { rejectAfter: o.rejectAfter } : {}) }), wsRoot, store: gen.store };
}

// ---- the fake Playwright runner: writes the JSON report real Playwright would, from a description of what each test did
interface FakeTest { extra?: Array<{ type: string; description: string }>; status?: string; verifies?: Array<{ e: string; s: 'passed' | 'failed'; m?: string; png?: boolean }>; final?: boolean; failure?: boolean; error?: string; requests?: { observed: number; supplied: number; notSupplied: number; items: Array<{ m: string; h: string; p: string }> }; selections?: boolean[] }
interface FakeRun { /** The 1-based runner invocations that end without writing any report (a killed runner). */ noReportFor?: number[]; resultFor?: (n: number) => Partial<RunProcessResult> | undefined; calls: RunProcessOptions[]; tests: Record<string, FakeTest>; result?: Partial<RunProcessResult>; noReport?: boolean; onRun?: (o: RunProcessOptions) => void }

function fakeRunner(f: FakeRun) {
  return async (opts: RunProcessOptions): Promise<RunProcessResult> => {
    f.calls.push(opts);
    f.onRun?.(opts);
    const out = path.join(opts.cwd, 'out');
    mkdirSync(out, { recursive: true });
    const blockedKeys: string[] = JSON.parse(opts.env.GK_BLOCKED_TESTS ?? '[]');
    const specs: unknown[] = [];
    for (const file of readdirSync(path.join(opts.cwd, 'specs'))) {
      const src = readFileSync(path.join(opts.cwd, 'specs', file), 'utf8');
      const title = JSON.parse(/\btest\(("(?:[^"\\]|\\.)*")/.exec(src)![1]) as string;
      if (blockedKeys.includes(`${file}::${title}`)) continue;
      const c = title.slice(0, 6);
      const t = f.tests[c] ?? { verifies: [] };
      const annotations: Array<{ type: string; description: string }> = [];
      const attachments: Array<{ name: string; path: string }> = [];
      (t.verifies ?? []).forEach((v, i) => {
        let fname: string | undefined;
        if (v.png !== false) { fname = `gk-verify-${i + 1}`; const p = path.join(out, `${file}-${fname}.png`); writeFileSync(p, PNG); attachments.push({ name: fname, path: p }); }
        annotations.push({ type: 'gk-verify', description: JSON.stringify({ c, e: v.e, s: v.s, ...(v.m ? { m: v.m } : {}), ...(fname ? { f: fname } : {}), d: 5 }) });
      });
      for (const m of t.selections ?? []) annotations.push({ type: 'gk-selection', description: JSON.stringify({ matched: m, expectedLength: 5, selectedLength: m ? 5 : 0 }) });
      for (const a of t.extra ?? []) annotations.push(a);
      if (t.requests) annotations.push({ type: 'gk-requests', description: JSON.stringify(t.requests) });
      if (t.final !== false) { const p = path.join(out, `${file}-final.png`); writeFileSync(p, PNG); attachments.push({ name: 'gk-final', path: p }); }
      if (t.failure) { const p = path.join(out, `${file}-failure.png`); writeFileSync(p, PNG); attachments.push({ name: 'gk-failure', path: p }); }
      specs.push({ title, file, tests: [{ annotations: [], results: [{ status: t.status ?? 'passed', duration: 25, errors: t.error ? [{ message: t.error }] : [], annotations, attachments }] }] });
    }
    if (!f.noReport && !f.noReportFor?.includes(f.calls.length)) writeFileSync(opts.env.GK_REPORT_FILE ?? '', JSON.stringify({ suites: [{ title: 'x', file: 'x', specs, suites: [] }] }));
    return { exitCode: 0, signal: null, stdout: 'done', stderr: '', timedOut: false, aborted: null, durationMs: 90, spawnError: null, ...(f.result ?? f.resultFor?.(f.calls.length) ?? {}) };
  };
}

function service(s: Setup, f: FakeRun, extra: Record<string, unknown> = {}) {
  let clock = Date.parse('2026-12-13T13:00:00.000Z');
  return new ExecutionPlaywrightRunService(s.config, s.stories, {
    now: () => new Date(clock), sleep: async (ms: number) => { clock += ms; await new Promise((r) => setImmediate(r)); },
    ...s.browser.deps, browserConfig: () => s.bcfg, runner: fakeRunner(f), playwrightCli: () => 'fake-cli.js', testTimeoutMs: 5000, workspaceRoot: s.wsRoot, ...extra,
  } as never);
}
const go = (s: Setup, svc: ExecutionPlaywrightRunService, o: { signal?: AbortSignal; typedName?: string } = {}) => svc.run({ ...IDS, actor: 'alice', typedName: o.typedName ?? 'Pat Example', progress: s.progress(o.signal) });
const results = (s: Setup): PlaywrightResults => parseResults(readFileSync(path.join(s.dir, 'playwright-results.json'), 'utf8'))!;
const listing = (d: string): string[] => readdirSync(d).sort();
const allPass = (plan: Plan, c: string): FakeTest => ({ verifies: plan.find((p) => p.caseId === c)!.expectedIds.map((e) => ({ e, s: 'passed' as const })) });
const everything = (s: Setup): string => [s.logs.join('\n'), JSON.stringify(s.store.readState(IDS)), existsSync(path.join(s.dir, 'playwright-results.json')) ? readFileSync(path.join(s.dir, 'playwright-results.json'), 'utf8') : ''].join('\n');

describe('Run: the happy path', () => {
  it('runs the supplied-data test, blocks the test that needs the withheld item, and stores results, evidence and a small state', async () => {
    const s = await setup();
    const f: FakeRun = { calls: [], tests: { 'TC-001': { ...allPass(s.plan, 'TC-001'), selections: [true], requests: { observed: 2, supplied: 1, notSupplied: 1, items: [{ m: 'POST', h: 'devtest.example.com', p: '/api/x' }] } } } };
    const r = await go(s, service(s, f));
    assert.equal(r.status, 'completed', JSON.stringify(r));
    assert.equal(f.calls.length, 1);
    // the runner: one process, the Playwright CLI, the workspace as cwd, data only as GK_TESTDATA_*, addresses as GK_URL_*, no secret name
    const env = f.calls[0].env;
    assert.equal(env.GK_TESTDATA_EXISTING_VCC_ID, VALUE);
    assert.equal(env.GK_URL_ORION, ORION);
    assert.deepEqual(JSON.parse(env.GK_BLOCKED_TESTS!), [`widget-two.spec.ts::${testTitle('TC-002', null, 'needs the withheld item')}`]);
    assert.ok(!Object.keys(env).some((k) => /^(ADO_|SSO_)|TOKEN|API_KEY|_PAT$|^PAT$/i.test(k)) && !('GK_TESTDATA_WITHHELD_ITEM' in env));
    assert.deepEqual(f.calls[0].args.slice(1, 4), ['test', '--config', 'playwright.config.ts']);
    assert.deepEqual(f.calls[0].args.slice(4, 6), ['--output', 'out/t1'], 'each test has its own output folder');
    assert.ok(f.calls[0].args.includes('-g') && f.calls[0].args.at(-1)!.endsWith('$'), 'one test is selected by its escaped title');
    // lifecycle: lock and server released, workspace removed
    assert.deepEqual(s.browser.life, { locked: 1, unlocked: 1, started: 1, stopped: 1, closed: 1 });
    assert.deepEqual(readdirSync(s.wsRoot), []);
    // the artifacts are exactly the approved ones
    assert.deepEqual(listing(s.dir), ['debug', 'execution_plan.json', 'plan.md', 'playwright-evidence', 'playwright-results.json', 'playwright-state.json', 'tests']);
    const debugLog = readFileSync(path.join(s.dir, 'debug', 'runner.log'), 'utf8');
    for (const line of debugLog.trim().split('\n')) { const e = JSON.parse(line); assert.ok(typeof e.t === 'string' && typeof e.event === 'string'); }
    for (const m of ["runner-command","runner-result","Results saved"]) assert.ok(debugLog.includes(m), `debug log lacks ${m}`);
    assert.ok(!debugLog.includes(VALUE), 'a supplied value is never written to a debug log');
    assert.ok(listing(path.join(s.dir, 'debug')).includes('runner.log'));

    const st = s.store.readState(IDS)!;
    assert.equal(st.status, 'completed');
    assert.equal(st.busy, null);
    assert.deepEqual(Object.keys(st.results!).sort(), ['endedAt', 'sha256']);
    assert.equal(st.results!.sha256, sha(readFileSync(path.join(s.dir, 'playwright-results.json'))));
    assert.deepEqual(s.store.read(IDS).problems, []);
    // the results
    const res = results(s);
    assert.equal(res.status, 'completed');
    assert.equal(res.planSha256, s.planSha);
    assert.equal(res.acknowledgedName, 'Pat Example');
    assert.equal(res.signIn?.outcome, 'authenticated');
    assert.equal(res.edgeVersion, '158.0.0.0');
    const t1 = res.tests.find((t) => t.caseId === 'TC-001')!;
    assert.deepEqual([t1.status, t1.adoTestCaseId, t1.selections], ['passed', 12345, { matched: 1, notMatched: 0 }]);
    const t2 = res.tests.find((t) => t.caseId === 'TC-002')!;
    assert.deepEqual([t2.status, t2.adoTestCaseId], ['blocked', null]);
    assert.match(t2.blockedReason ?? '', /Withheld item/);
    const byId = new Map(res.expectedResults.map((e) => [e.id, e]));
    for (const id of s.plan.find((p) => p.caseId === 'TC-001')!.expectedIds) { const e = byId.get(id)!; assert.deepEqual([e.status, e.reason], ['passed', null]); assert.ok(e.evidence && existsSync(path.join(s.dir, 'playwright-evidence', e.evidence))); }
    for (const id of s.plan.find((p) => p.caseId === 'TC-002')!.expectedIds) assert.deepEqual([byId.get(id)!.status, byId.get(id)!.reason], ['not-verified', 'data-not-supplied']);
    assert.deepEqual([res.requests.observed, res.requests.referencingSuppliedData, res.requests.notReferencing], [2, 1, 1]);
    assert.deepEqual(res.requests.items, [{ method: 'POST', host: 'devtest.example.com', path: '/api/x' }]);
    assert.match(res.requests.note, /recorded only/);
    assert.deepEqual(res.evidence.map((e) => e.kind).sort(), ['final', 'verify', 'verify']);
    assert.ok(res.evidence.every((e) => e.sha256 === sha(readFileSync(path.join(s.dir, 'playwright-evidence', e.file)))));
    assert.deepEqual(res.casesWithoutTests, []);
    assert.deepEqual(res.totals, { tests: 2, testsPassed: 1, testsFailed: 0, testsOther: 1, expectedResults: 3, passed: 2, failed: 0, notVerified: 1 });
    // the supplied value and the password never appear anywhere that is stored or logged
    assert.ok(!everything(s).includes(VALUE) && !everything(s).includes(AUTO_PASSWORD));
    assert.ok(s.stages.some((x) => x === `Playwright execution ${RUN_STEP_COUNT}/${RUN_STEP_COUNT}: Saving the results`));
  });

  it('copies the stored specs with only their two imports rewritten, byte for byte otherwise, and never edits the stored tests', async () => {
    const s = await setup();
    const before = readdirSync(path.join(s.dir, 'tests')).map((n) => sha(readFileSync(path.join(s.dir, 'tests', n))));
    let seen = '';
    const f: FakeRun = { calls: [], tests: { 'TC-001': allPass(s.plan, 'TC-001') }, onRun: (o) => { seen = readFileSync(path.join(o.cwd, 'specs', 'widget-one.spec.ts'), 'utf8'); assert.ok(existsSync(path.join(o.cwd, 'gkRuntime.ts')) && existsSync(path.join(o.cwd, 'gkTest.ts')) && existsSync(path.join(o.cwd, 'gk-test.ts'))); } };
    await go(s, service(s, f));
    const original = readFileSync(path.join(s.dir, 'tests', 'widget-one.spec.ts'), 'utf8');
    assert.equal(seen, original.replace("from '@playwright/test'", "from '../gk-test'").replace("from 'gatekeeper-gk'", "from '../gkRuntime'"));
    assert.deepEqual(readdirSync(path.join(s.dir, 'tests')).map((n) => sha(readFileSync(path.join(s.dir, 'tests', n)))), before);
  });
});

describe('Run: expected-result facts', () => {
  it('keeps the progress of the run in memory while it executes, so the latest run can be shown, and drops it when the run ends', async () => {
    const s = await setup();
    const ids = s.plan.find((p) => p.caseId === 'TC-001')!.expectedIds;
    const seen: Array<ReturnType<typeof liveRunOf>> = [];
    const f: FakeRun = { calls: [], tests: { 'TC-001': { status: 'failed', failure: true, error: 'Error: it failed', verifies: [{ e: ids[0], s: 'failed' as const, m: 'x' }] } }, onRun: () => { seen.push(liveRunOf(IDS)); } } as never;
    assert.equal(liveRunOf(IDS), null, 'nothing before the run');
    assert.equal((await go(s, service(s, f))).status, 'completed');
    assert.ok(seen.length > 0 && seen.every((x) => x !== null), 'a live view exists while a test runs');
    assert.ok(seen[0]!.total >= 1);
    assert.deepEqual(seen[0]!.finished, [], 'the first test has not finished when it starts');
    const last = seen[seen.length - 1]!;
    assert.equal(last.finished.length, seen.length - 1, 'one more finished test for each test that started');
    assert.equal(liveRunOf(IDS), null, 'dropped when the run ends');
  });

  it('a failed verify is failed, and the later expected results of its test are not verified with earlier-failure', async () => {
    const s = await setup();
    const ids = s.plan.find((p) => p.caseId === 'TC-001')!.expectedIds;
    const f: FakeRun = { calls: [], tests: { 'TC-001': { status: 'failed', failure: true, error: `Error: expect(locator).toHaveText failed, the page showed ${VALUE}`, verifies: [{ e: ids[0], s: 'failed', m: `expected ready but saw ${VALUE}` }] } } };
    assert.equal((await go(s, service(s, f))).status, 'completed');
    const res = results(s);
    const [a, b] = ids.map((id) => res.expectedResults.find((e) => e.id === id)!);
    assert.deepEqual([a.status, a.reason, a.evidence !== null], ['failed', null, true]);
    assert.match(a.message ?? '', /expected ready/);
    assert.deepEqual([b.status, b.reason, b.evidence], ['not-verified', 'earlier-failure', null]);
    const t = res.tests.find((x) => x.caseId === 'TC-001')!;
    assert.equal(t.status, 'failed');
    assert.ok(res.evidence.some((e) => e.kind === 'failure'));
    assert.ok(!everything(s).includes(VALUE), 'the value was scrubbed from the error and the assertion message');
    assert.match(t.error ?? '', /<data>/);
  });

  it('never marks an expected result passed without a stored screenshot, and a test that stops early leaves the rest not-reached', async () => {
    const s = await setup();
    const ids = s.plan.find((p) => p.caseId === 'TC-001')!.expectedIds;
    const f: FakeRun = { calls: [], tests: { 'TC-001': { status: 'failed', error: 'timeout', verifies: [{ e: ids[0], s: 'passed', png: false }] } } };
    await go(s, service(s, f));
    const res = results(s);
    const [a, b] = ids.map((id) => res.expectedResults.find((e) => e.id === id)!);
    assert.deepEqual([a.status, a.reason], ['not-verified', 'no-evidence']);
    assert.deepEqual([b.status, b.reason], ['not-verified', 'not-reached']);
  });

  it('refuses a screenshot that is not a PNG or is outside the workspace', async () => {
    const s = await setup();
    const ids = s.plan.find((p) => p.caseId === 'TC-001')!.expectedIds;
    const outside = path.join(s.wsRoot, 'outside.png');
    writeFileSync(outside, PNG);
    const f: FakeRun = { calls: [], tests: { 'TC-001': allPass(s.plan, 'TC-001') } };
    const inner = fakeRunner(f);
    const svc = service(s, f, { runner: async (o: RunProcessOptions) => {
      const r = await inner(o);
      writeFileSync(path.join(o.cwd, 'out', 'junk.txt'), 'x');
      const rep = JSON.parse(readFileSync(o.env.GK_REPORT_FILE!, 'utf8'));
      const first = rep.suites[0].specs[0].tests[0].results[0];
      first.attachments = first.attachments.map((a: any, i: number) => (i === 0 ? { ...a, path: outside } : i === 1 ? { ...a, path: path.join(o.cwd, 'out', 'junk.txt') } : a));
      writeFileSync(o.env.GK_REPORT_FILE!, JSON.stringify(rep));
      return r;
    } });
    await go(s, svc);
    const res = results(s);
    assert.deepEqual(ids.map((id) => res.expectedResults.find((e) => e.id === id)!.status), ['not-verified', 'not-verified']);
    assert.ok(res.evidence.every((e) => e.kind !== 'verify'));
  });

  it('lists an approved case with no generated test and marks its expected results not verified', async () => {
    const s = await setup({ specs: (plan) => [defaultSpecs(plan)[0]] });
    const f: FakeRun = { calls: [], tests: { 'TC-001': allPass(s.plan, 'TC-001') } };
    await go(s, service(s, f));
    const res = results(s);
    assert.deepEqual(res.casesWithoutTests.map((c) => c.caseId), ['TC-002']);
    const e = res.expectedResults.filter((x) => x.caseId === 'TC-002');
    assert.ok(e.length > 0 && e.every((x) => x.status === 'not-verified' && x.reason === 'no-generated-test'));
  });
});

describe('Run: refusals and failures leave earlier results and tests untouched', () => {
  it('refuses a missing typed name, a busy story and a stale story before anything starts', async () => {
    const s = await setup();
    const f: FakeRun = { calls: [], tests: {} };
    const svc = service(s, f);
    await assert.rejects(() => go(s, svc, { typedName: '   ' }), /Type your name/);
    await assert.rejects(() => go(s, svc, { typedName: 'x'.repeat(201) }), /longer than 200/);
    assert.equal(f.calls.length, 0);
    assert.equal(s.store.readState(IDS)!.status, 'generated');
    const { token } = await s.store.begin(IDS, 'run', s.store.read(IDS).revision);
    await assert.rejects(() => go(s, svc), (e: unknown) => e instanceof ExecuteError && /Another operation|already running/.test(e.message));
    await s.store.fail(IDS, token, 'run', 'x', 'y');
    writeFileSync(path.join(s.dir, 'execution_plan.json'), `${JSON.stringify({ ...storyFile(), time_taken: 5 }, null, 2)}\n`);
    await assert.rejects(() => go(s, svc), /changed after the plan was saved|execution story/);
    assert.equal(f.calls.length, 0);
  });

  it('refuses when the generated tests are missing', async () => {
    const s = await setup();
    rmSync(path.join(s.dir, 'tests'), { recursive: true });
    await assert.rejects(() => go(s, service(s, { calls: [], tests: {} })), /is missing|Generate the tests/i);
  });

  it('a failed run (timeout, missing report, runner start) keeps the earlier results, evidence and tests, and records run-failed', async () => {
    const s = await setup();
    const ok: FakeRun = { calls: [], tests: { 'TC-001': allPass(s.plan, 'TC-001') } };
    assert.equal((await go(s, service(s, ok))).status, 'completed');
    const snapshot = () => ({ results: readFileSync(path.join(s.dir, 'playwright-results.json'), 'utf8'), evidence: listing(path.join(s.dir, 'playwright-evidence')), tests: readdirSync(path.join(s.dir, 'tests')).map((n) => sha(readFileSync(path.join(s.dir, 'tests', n)))) });
    const before = snapshot();
    const cases: Array<[string, FakeRun, RegExp]> = [
      ['timeout', { calls: [], tests: {}, result: { timedOut: true } }, /time limit/],
      ['report', { calls: [], tests: {}, noReport: true }, /report is missing/],
      ['spawn', { calls: [], tests: {}, result: { spawnError: 'ENOENT' } }, /could not start/],
    ];
    for (const [label, f, text] of cases) {
      const r = await go(s, service(s, f));
      assert.equal(r.status, 'failed', label);
      assert.match(r.failure!.message, text, label);
      assert.deepEqual(snapshot(), before, label);
      const st = s.store.readState(IDS)!;
      assert.deepEqual([st.status, st.busy], ['run-failed', null], label);
      assert.deepEqual(s.store.read(IDS).problems, [], label);
    }
    assert.equal(s.browser.life.locked, s.browser.life.unlocked);
    assert.deepEqual(readdirSync(s.wsRoot), []);
    // a later successful run replaces them
    assert.equal((await go(s, service(s, ok))).status, 'completed');
  });

  it('is Blocked, without retry, when automated sign-in is rejected or not configured, and stores no results', async () => {
    const rejected = await setup({ signIn: 'rejected' });
    const f1: FakeRun = { calls: [], tests: {} };
    const r1 = await go(rejected, service(rejected, f1));
    assert.equal(r1.status, 'failed');
    assert.equal(r1.failure!.kind, 'sign-in');
    assert.equal(f1.calls.length, 0);
    assert.equal(rejected.browser.state.passwordTyped, 1, 'one attempt only');
    assert.equal(existsSync(path.join(rejected.dir, 'playwright-results.json')), false);
    assert.deepEqual(rejected.browser.life, { locked: 1, unlocked: 1, started: 1, stopped: 1, closed: 1 });
    const off = await setup({ autoSignIn: false });
    const f2: FakeRun = { calls: [], tests: {} };
    const r2 = await go(off, service(off, f2));
    assert.equal(r2.failure!.kind, 'configuration');
    assert.equal(f2.calls.length, 0);
    assert.ok(!everything(rejected).includes(AUTO_PASSWORD));
  });

  it('signs in automatically when the session has expired, with the password only in the trusted checkpoint', async () => {
    const s = await setup({ signIn: 'needed' });
    const f: FakeRun = { calls: [], tests: { 'TC-001': allPass(s.plan, 'TC-001') } };
    assert.equal((await go(s, service(s, f))).status, 'completed');
    assert.equal(s.browser.state.passwordTyped, 1);
    assert.equal(results(s).signIn?.required, true);
    assert.ok(!Object.values(f.calls[0].env).some((v) => v === AUTO_PASSWORD), 'the password never reaches the runner');
    assert.ok(!everything(s).includes(AUTO_PASSWORD));
  });

  it('does not start anything when no test can run', async () => {
    const s = await setup({ specs: (plan) => [defaultSpecs(plan)[1]] });
    const f: FakeRun = { calls: [], tests: {} };
    const r = await go(s, service(s, f));
    assert.equal(r.status, 'completed');
    assert.equal(f.calls.length, 0);
    assert.equal(s.browser.life.started, 0);
    assert.ok(results(s).expectedResults.every((e) => e.status === 'not-verified'));
  });
});

const twoRunnable = (plan: Plan) => ['TC-001', 'TC-002'].map((c, i) => {
  const p = plan.find((x) => x.caseId === c)!;
  return { path: `two-${i + 1}.spec.ts`, content: specText(testTitle(c, p.adoId, 'plain'), `    await page.goto(process.env.GK_URL_ORION ?? '');\n${verifyLines(c, p.expectedIds)}`) };
});
const allOutcomesClear = (res: PlaywrightResults): void => {
  assert.ok(res.tests.every((t) => ['passed', 'failed', 'timedOut', 'blocked', 'notRun', 'skipped', 'interrupted'].includes(t.status)));
  assert.ok(res.expectedResults.every((e) => ['passed', 'failed', 'not-verified'].includes(e.status) && (e.status !== 'not-verified' || e.reason !== null)), 'every expected result has a clear outcome and a reason when not verified');
};

describe('Run: one Edge window per test on the persistent profile (Stage 7A.3)', () => {
  const both = (s: Setup): FakeRun => ({ calls: [], tests: { 'TC-001': allPass(s.plan, 'TC-001'), 'TC-002': allPass(s.plan, 'TC-002') } });

  it('starts Edge once and keeps it for the whole run, with a sign-in server and client per test, on the same profile, while the profile lock is held once for the whole run', async () => {
    const s = await setup({ specs: twoRunnable, signIn: 'needed' });
    const f = both(s);
    assert.equal((await go(s, service(s, f))).status, 'completed');
    assert.equal(f.calls.length, 2, 'one runner invocation per test');
    assert.deepEqual(s.browser.edge.order, ['edge-start', 'mcp-start', 'mcp-stop', 'mcp-start', 'mcp-stop', 'edge-stop'], 'one Edge for the run; each test gets its own server and client');
    assert.deepEqual([s.browser.edge.started, s.browser.edge.stopped, s.browser.life.started, s.browser.life.stopped, s.browser.life.closed], [1, 1, 2, 2, 2]);
    assert.deepEqual([s.browser.life.locked, s.browser.life.unlocked], [1, 1], 'the profile lock covers the whole execution');
    assert.equal(s.browser.edge.edgeOpts[0].profileDir, s.bcfg.profileDir);
    assert.equal(s.browser.edge.edgeOpts.length, 1, 'no second Edge, so no second sign-in');
    for (const o of s.browser.edge.serverOpts) assert.deepEqual([o.cdpEndpoint, o.isolated], [s.browser.edge.endpoint, undefined], 'attached to that test\'s Edge, not isolated');
    assert.equal(s.browser.state.passwordTyped, 1, 'the run signed in once; the second test found the session in the same Edge');
    assert.notEqual(f.calls[0].env.GK_REPORT_FILE, f.calls[1].env.GK_REPORT_FILE);
    assert.deepEqual([f.calls[0].args[5], f.calls[1].args[5]], ['out/t1', 'out/t2']);
    assert.ok(f.calls[0].args.at(-1)!.includes('TC-001') && f.calls[1].args.at(-1)!.includes('TC-002'));
    const res = results(s);
    assert.deepEqual(res.tests.map((t) => t.status), ['passed', 'passed']);
    allOutcomesClear(res);
    assert.ok(!Object.values(f.calls[0].env).some((v) => v === AUTO_PASSWORD));
  });

  it('does not sign in again when the application is already authenticated after the restart', async () => {
    const s = await setup({ specs: twoRunnable });
    const f = both(s);
    assert.equal((await go(s, service(s, f))).status, 'completed');
    assert.equal(s.browser.state.passwordTyped, 0, 'a surviving session is reused; the trusted checkpoint typed nothing');
    assert.equal(s.browser.edge.started, 1, 'one Edge for both tests');
  });

  it('keeps the earlier result when a later sign-in is rejected, stops further logins and marks the rest Blocked', async () => {
    const s = await setup({ specs: twoRunnable, signIn: 'needed', rejectAfter: 1 });
    // Edge is closed by the person after the first test, so the second test needs a new Edge and a new sign-in.
    const f: FakeRun = { ...both(s), onRun: () => { if (f.calls.length === 1) s.browser.edge.exitedAt.push(1); } };
    assert.equal((await go(s, service(s, f))).status, 'completed');
    assert.equal(f.calls.length, 1, 'the second test never ran');
    const res = results(s);
    assert.deepEqual(res.tests.map((t) => t.status), ['passed', 'blocked']);
    assert.match(res.tests[1].blockedReason ?? '', /not signed in/);
    assert.ok(res.expectedResults.filter((e) => e.caseId === 'TC-001').every((e) => e.status === 'passed'), 'earlier evidence and results are kept');
    assert.ok(res.expectedResults.filter((e) => e.caseId === 'TC-002').every((e) => e.status === 'not-verified'));
    assert.equal(s.browser.state.passwordTyped, 2, 'no login after the rejected one');
    assert.deepEqual([s.browser.edge.started, s.browser.edge.stopped, s.browser.life.stopped, s.browser.life.closed], [2, 2, 2, 2], 'the window of the failed sign-in is closed too');
    allOutcomesClear(res);
    assert.ok(s.logs.some((l) => /No further sign-in/.test(l)));
  });

  it('a test whose runner is killed by its time limit is Not Verified, its Edge is closed and the next test still runs', async () => {
    const s = await setup({ specs: twoRunnable });
    const f: FakeRun = { ...both(s), noReportFor: [1], resultFor: (n) => (n === 1 ? { timedOut: true, exitCode: null } : undefined) };
    assert.equal((await go(s, service(s, f))).status, 'completed');
    assert.equal(f.calls.length, 2);
    const res = results(s);
    assert.deepEqual(res.tests.map((t) => t.status), ['notRun', 'passed']);
    assert.ok(res.expectedResults.filter((e) => e.caseId === 'TC-001').every((e) => e.status === 'not-verified'));
    assert.deepEqual([s.browser.edge.started, s.browser.edge.stopped], [2, 2]);
    assert.equal(res.runner?.timedOut, true);
    allOutcomesClear(res);
  });

  it('a later Edge that cannot start keeps the earlier results and leaves the rest Not Verified, with nothing left open', async () => {
    const s = await setup({ specs: twoRunnable });
    s.browser.edge.failStartAt = 2;
    // Edge is gone after the first test, so the second test needs a new one, which cannot start.
    const f: FakeRun = { ...both(s), onRun: () => { if (f.calls.length === 1) s.browser.edge.exitedAt.push(1); } };
    assert.equal((await go(s, service(s, f))).status, 'completed');
    assert.equal(f.calls.length, 1);
    const res = results(s);
    assert.deepEqual(res.tests.map((t) => t.status), ['passed', 'notRun']);
    assert.ok(res.expectedResults.filter((e) => e.caseId === 'TC-002').every((e) => e.status === 'not-verified'));
    assert.deepEqual([s.browser.edge.started, s.browser.edge.stopped], [1, 1]);
    assert.ok(s.logs.some((l) => /could not be started for TC-002/.test(l)));
    allOutcomesClear(res);
  });

  it('a later sign-in server that cannot start still closes that test\'s Edge and keeps the earlier results', async () => {
    const s = await setup({ specs: twoRunnable });
    s.browser.edge.failServerAt = 2;
    const f = both(s);
    assert.equal((await go(s, service(s, f))).status, 'completed');
    assert.equal(f.calls.length, 1);
    assert.deepEqual([s.browser.edge.started, s.browser.edge.stopped], [1, 1], 'the one Edge is closed when the second test cannot start');
    assert.deepEqual(results(s).tests.map((t) => t.status), ['passed', 'notRun']);
  });

  it('an Edge that is gone before its test starts makes that test Not Verified, and the next test gets a new Edge', async () => {
    const s = await setup({ specs: twoRunnable });
    s.browser.edge.exitedAt = [1];
    const f = both(s);
    assert.equal((await go(s, service(s, f))).status, 'completed');
    assert.equal(f.calls.length, 1, 'the first test was not run in a dead browser');
    assert.deepEqual(results(s).tests.map((t) => t.status), ['notRun', 'passed']);
    assert.deepEqual([s.browser.edge.started, s.browser.edge.stopped], [2, 2]);
  });

  it('fails the run, as before, only when no test produced a result, and closes everything', async () => {
    const s = await setup({ specs: twoRunnable });
    const f: FakeRun = { calls: [], tests: {}, result: { spawnError: 'ENOENT' } };
    const r = await go(s, service(s, f));
    assert.equal(r.status, 'failed');
    assert.equal(r.failure!.kind, 'runner');
    assert.equal(existsSync(path.join(s.dir, 'playwright-results.json')), false);
    assert.equal(f.calls.length, 1, 'a runner that cannot start is not tried for every test');
    assert.deepEqual([s.browser.edge.started, s.browser.edge.stopped, s.browser.life.closed], [1, 1, 1]);
    assert.deepEqual([s.browser.life.locked, s.browser.life.unlocked], [1, 1]);
  });

  it('closes the client, the server and Edge of the running test when the run is cancelled, and keeps the finished test\'s result', async () => {
    const s = await setup({ specs: twoRunnable });
    const ctl = new AbortController();
    const f: FakeRun = { ...both(s), onRun: () => { if (f.calls.length === 2) ctl.abort(); } };
    const r = await go(s, service(s, f), { signal: ctl.signal });
    assert.equal(r.status, 'cancelled');
    assert.deepEqual([s.browser.life.closed, s.browser.life.stopped, s.browser.edge.started, s.browser.edge.stopped], [2, 2, 1, 1]);
    assert.deepEqual([s.browser.life.locked, s.browser.life.unlocked], [1, 1]);
    const res = results(s);
    assert.equal(res.status, 'cancelled');
    assert.equal(res.tests[0].status, 'passed', 'the finished test keeps its result');
    allOutcomesClear(res);
  });

  it('cancelled between two tests starts no further Edge and keeps the finished result', async () => {
    const s = await setup({ specs: twoRunnable });
    const ctl = new AbortController();
    const f: FakeRun = { ...both(s), onRun: () => { if (f.calls.length === 1) ctl.abort(); } };
    const r = await go(s, service(s, f), { signal: ctl.signal });
    assert.equal(r.status, 'cancelled');
    assert.equal(f.calls.length, 1);
    assert.deepEqual([s.browser.edge.started, s.browser.edge.stopped], [1, 1]);
    assert.equal(results(s).tests[0].status, 'passed');
  });
});

describe('Run: one shared browser and the authentication precondition (Stage 7A)', () => {
  it('signs in on the run Edge, detaches the sign-in server, then runs the tests against that same Edge, and stops Edge last', async () => {
    const s = await setup({ signIn: 'needed' });
    const f: FakeRun = { calls: [], tests: { 'TC-001': allPass(s.plan, 'TC-001') } };
    assert.equal((await go(s, service(s, f))).status, 'completed');
    assert.equal(s.browser.edge.serverOpts[0].cdpEndpoint, s.browser.edge.endpoint, 'the checkpoint attaches to the run Edge');
    assert.equal(f.calls[0].env.GK_CDP_ENDPOINT, s.browser.edge.endpoint, 'the tests get the same address');
    assert.deepEqual(s.browser.edge.order, ['edge-start', 'mcp-start', 'mcp-stop', 'edge-stop'], 'the sign-in server detaches before the tests; Edge stays until the end');
    assert.deepEqual(s.browser.edge, { ...s.browser.edge, started: 1, stopped: 1 });
    assert.equal(s.browser.state.passwordTyped, 1);
    assert.ok(!Object.values(f.calls[0].env).some((v) => v === AUTO_PASSWORD), 'no credential reaches the tests');
    assert.ok(!Object.keys(f.calls[0].env).some((k) => /PASSWORD|SSO_/i.test(k)));
  });

  it('stops Edge when the run fails, is cancelled, or Edge cannot start', async () => {
    const rejected = await setup({ signIn: 'rejected' });
    assert.equal((await go(rejected, service(rejected, { calls: [], tests: {} }))).failure!.kind, 'sign-in');
    assert.deepEqual([rejected.browser.edge.started, rejected.browser.edge.stopped], [1, 1]);
    const broken = await setup();
    broken.browser.edge.startError = 'Edge is already running on this profile.';
    const f: FakeRun = { calls: [], tests: {} };
    const r = await go(broken, service(broken, f));
    assert.equal(r.failure!.kind, 'browser-start');
    assert.equal(f.calls.length, 0);
    assert.equal(broken.browser.life.started, 0, 'no sign-in server starts without a browser');
    assert.deepEqual(broken.browser.life, { locked: 1, unlocked: 1, started: 0, stopped: 0, closed: 0 });
  });

  it('stops with a clear failure when Edge was closed between the sign-in and the tests', async () => {
    const s = await setup({ signIn: 'needed' });
    const f: FakeRun = { calls: [], tests: {} };
    const svc = service(s, f, { startEdge: async () => ({ endpoint: s.browser.edge.endpoint, pid: 1, exited: () => true, stop: async () => { s.browser.edge.stopped += 1; } }) });
    const r = await go(s, svc);
    assert.equal(r.failure!.kind, 'browser-closed');
    assert.equal(f.calls.length, 0);
    assert.equal(s.browser.edge.stopped, 1);
  });

  it('fails the whole run, with no results stored, when the test browser is found signed out', async () => {
    const s = await setup();
    const out = { type: 'gk-auth-unavailable', description: 'not signed in' };
    const f: FakeRun = { calls: [], tests: { 'TC-001': { status: 'skipped', extra: [out], final: false }, 'TC-002': { status: 'skipped', extra: [out], final: false } } };
    const r = await go(s, service(s, f));
    assert.equal(r.status, 'failed');
    assert.equal(r.failure!.kind, 'sign-in');
    assert.match(r.failure!.message, /not signed in/);
    assert.equal(existsSync(path.join(s.dir, 'playwright-results.json')), false);
    assert.equal(s.browser.edge.stopped, 1);
  });

  it('reports a session that expired during a test as Blocked, never as an application failure, and warns', async () => {
    const s = await setup({ specs: (plan) => [defaultSpecs(plan)[0]] });
    const f: FakeRun = { calls: [], tests: { 'TC-001': { status: 'failed', extra: [{ type: 'gk-session-expired', description: 'x' }], error: 'timeout', failure: true } } };
    assert.equal((await go(s, service(s, f))).status, 'completed');
    const t = results(s).tests[0];
    assert.equal(t.status, 'blocked');
    assert.match(t.blockedReason ?? '', /session expired/);
    assert.ok(results(s).expectedResults.every((e) => e.status === 'not-verified' && e.reason !== 'data-not-supplied'));
    assert.ok(s.logs.some((l) => /session expired/.test(l)));
  });
});

describe('Run: the shared-browser building blocks (Stage 7A)', () => {
  const mcp = { version: '0.0.86', browser: 'msedge', profileDir: 'C:/p', outputDir: 'C:/o', headless: false, navigationTimeoutMs: 1000, actionTimeoutMs: 1000 };
  it('attaches the sign-in server to the run browser by a loopback address, without a profile or a browser launch, and refuses any other address', () => {
    const a = playwrightMcpArgs({ ...mcp, cdpEndpoint: 'http://127.0.0.1:9333' }, 8000);
    assert.ok(a.includes('--cdp-endpoint') && a[a.indexOf('--cdp-endpoint') + 1] === 'http://127.0.0.1:9333');
    assert.ok(!a.includes('--user-data-dir') && !a.includes('--browser'));
    const b = playwrightMcpArgs(mcp, 8000);
    assert.ok(b.includes('--user-data-dir') && b.includes('--browser') && !b.includes('--cdp-endpoint'), 'without an address the launch is unchanged');
    for (const bad of ['http://localhost:9333', 'http://10.0.0.5:9333', 'https://127.0.0.1:9333', 'http://127.0.0.1:9333/x', 'ws://127.0.0.1:9333']) assert.throws(() => playwrightMcpArgs({ ...mcp, cdpEndpoint: bad }, 8000), /loopback/);
  });

  it('gives the tests the debugging address and nothing credential-like, and refuses a non-loopback address', () => {
    const env = buildPlaywrightTestEnv({ PATH: 'x', SSO_PASSWORD: 'p', SSO_EMAIL: 'e@example.org', ADO_PAT: 't' }, { control: { GK_CDP_ENDPOINT: 'http://127.0.0.1:9333' } });
    assert.equal(env.GK_CDP_ENDPOINT, 'http://127.0.0.1:9333');
    assert.ok(!('SSO_PASSWORD' in env) && !('SSO_EMAIL' in env) && !('ADO_PAT' in env));
    assert.throws(() => buildPlaywrightTestEnv({}, { control: { GK_CDP_ENDPOINT: 'http://example.com:9333' } }), /loopback/);
  });

  it('starts Edge on the dedicated profile with a loopback debugging port only, and reads its port from the profile', () => {
    const a = edgeArgs('C:/profile', false);
    assert.ok(a.includes('--remote-debugging-port=0') && a.includes('--remote-debugging-address=127.0.0.1') && a.includes('--user-data-dir=C:/profile'));
    assert.ok(!a.some((x) => /headless/.test(x)) && edgeArgs('C:/profile', true).includes('--headless=new'));
    const dir = mkdtempSync(path.join(os.tmpdir(), 'gk-edge-port-'));
    try {
      assert.equal(readDebugPort(dir), null);
      writeFileSync(path.join(dir, 'DevToolsActivePort'), '51234\n/devtools/browser/abc');
      assert.equal(readDebugPort(dir), 51234);
      writeFileSync(path.join(dir, 'DevToolsActivePort'), '80\n/x');
      assert.equal(readDebugPort(dir), null, 'a privileged or malformed port is not trusted');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('reports a start failure, and clears the browser, when Edge hands over to another instance and exits', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'gk-edge-fail-'));
    try {
      writeFileSync(path.join(dir, 'DevToolsActivePort'), '51234\n/stale');
      await assert.rejects(startEdgeSession({ profileDir: dir, headless: true, executable: process.execPath, prefixArgs: ['-e', 'process.exit(0)', '--'], readyTimeoutMs: 3000 }), /debugging address/);
      assert.equal(existsSync(path.join(dir, 'DevToolsActivePort')), false, 'a stale address file is never taken for the new browser');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('Run: cancellation', () => {
  it('stores partial results with status cancelled, marks unfinished expected results not verified, and releases everything', async () => {
    const s = await setup();
    const ac = new AbortController();
    const f: FakeRun = { calls: [], tests: {}, onRun: () => ac.abort(), result: { aborted: 'cancelled by the user' as never }, noReport: true };
    const r = await go(s, service(s, f), { signal: ac.signal });
    assert.equal(r.status, 'cancelled');
    const res = results(s);
    assert.equal(res.status, 'cancelled');
    assert.ok(res.expectedResults.every((e) => e.status === 'not-verified'));
    assert.ok(res.expectedResults.some((e) => e.reason === 'cancelled'));
    const st = s.store.readState(IDS)!;
    assert.deepEqual([st.status, st.lastError?.message, st.busy], ['run-failed', 'cancelled', null]);
    assert.deepEqual(s.browser.life, { locked: 1, unlocked: 1, started: 1, stopped: 1, closed: 1 });
    assert.deepEqual(readdirSync(s.wsRoot), []);
    assert.deepEqual(s.store.read(IDS).problems, []);
  });

  it('keeps what a cancelled run did report', async () => {
    const s = await setup();
    const ac = new AbortController();
    const ids = s.plan.find((p) => p.caseId === 'TC-001')!.expectedIds;
    const f: FakeRun = { calls: [], tests: { 'TC-001': { status: 'interrupted', verifies: [{ e: ids[0], s: 'passed' }] } }, onRun: () => ac.abort(), result: { aborted: 'cancelled by the user' as never } };
    const r = await go(s, service(s, f), { signal: ac.signal });
    assert.equal(r.status, 'cancelled');
    const res = results(s);
    assert.equal(res.expectedResults.find((e) => e.id === ids[0])!.status, 'passed');
    assert.equal(res.expectedResults.find((e) => e.id === ids[1])!.reason, 'cancelled');
  });

  it('cancelled before the runner starts is cancelled too, with nothing launched', async () => {
    const s = await setup();
    const ac = new AbortController();
    ac.abort();
    const f: FakeRun = { calls: [], tests: {} };
    const r = await go(s, service(s, f), { signal: ac.signal });
    assert.equal(r.status, 'cancelled');
    assert.equal(f.calls.length, 0);
    assert.equal(results(s).status, 'cancelled');
  });
});

describe('Run: the isolated workspace', () => {
  it('writes the runtime files unchanged, the glue, the config and rewritten specs, and refuses anything else', () => {
    const roots: string[] = [];
    const tmp = (): string => { const d = mkdtempSync(path.join(os.tmpdir(), 'gk-ws-')); roots.push(d); return path.join(d, 'ws'); };
    try {
      const ws = tmp();
      const spec = "import { test, expect } from '@playwright/test';\nimport { gk } from 'gatekeeper-gk';\ntest('x', async () => {});\n";
      prepareGkWorkspace({ workspaceDir: ws, specs: [{ file: 'a.spec.ts', source: spec }], testTimeoutMs: 5000, globalTimeoutMs: 20000 });
      assert.deepEqual(listing(ws), ['gkRuntime.ts', 'gkTest.ts', 'gk-test.ts', 'playwright.config.ts', 'specs'].sort());
      const src = path.join(process.cwd(), 'src', 'gatekeeper', 'core', 'execute');
      assert.equal(readFileSync(path.join(ws, 'gkRuntime.ts'), 'utf8'), readFileSync(path.join(src, 'gkRuntime.ts'), 'utf8'));
      assert.equal(readFileSync(path.join(ws, 'gkTest.ts'), 'utf8'), readFileSync(path.join(src, 'gkTest.ts'), 'utf8'));
      assert.equal(readFileSync(path.join(ws, 'gk-test.ts'), 'utf8'), DEFAULT_GLUE);
      assert.equal(readFileSync(path.join(ws, 'specs', 'a.spec.ts'), 'utf8'), "import { test, expect } from '../gk-test';\nimport { gk } from '../gkRuntime';\ntest('x', async () => {});\n");
      assert.throws(() => prepareGkWorkspace({ workspaceDir: ws, specs: [], testTimeoutMs: 5000, globalTimeoutMs: 20000 }), /never reused/);
      assert.throws(() => prepareGkWorkspace({ workspaceDir: tmp(), specs: [{ file: 'a.spec.ts', source: "import fs from 'node:fs';\n" }], testTimeoutMs: 5000, globalTimeoutMs: 20000 }), /imports a module other than/);
      assert.throws(() => prepareGkWorkspace({ workspaceDir: tmp(), specs: [{ file: 'x/a.spec.ts', source: '' }], testTimeoutMs: 5000, globalTimeoutMs: 20000 }), /not flat/);
    } finally { for (const d of roots) rmSync(d, { recursive: true, force: true }); }
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------
// The one test that runs the real Playwright CLI: a local fixture served inside a headless Chromium context, no Edge, no network.

const FIXTURE = `<!doctype html><html><head><meta charset="utf-8"><style>body{font:16px monospace;margin:20px}</style></head><body>
<p id="p1">Alpha beta gamma delta.</p><p id="status">ready</p><p id="sel"></p>
<script>document.addEventListener('selectionchange', function () { document.getElementById('sel').textContent = String(window.getSelection()); });
document.getElementById('status').addEventListener('click', function () { fetch('/api/x', { method: 'POST', body: 'x' }); });</script></body></html>`;
const HEADLESS_GLUE = `import { createGkTest } from './gkTest';

export * from '@playwright/test';
const page = ${JSON.stringify(FIXTURE)};
export const test = createGkTest({
  setup: async (context) => { await context.route('https://devtest.example.com/**', (route) => { const api = route.request().url().includes('/api/'); return route.fulfill({ status: 200, contentType: api ? 'application/json' : 'text/html', body: api ? '{}' : page }); }); },
});
`;

const SIGNED_OUT_GLUE = `import { createGkTest } from './gkTest';

export * from '@playwright/test';
export const test = createGkTest({
  setup: async (context) => { await context.route('https://devtest.example.com/**', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<title>Sign in</title><h1>Sign in</h1>' })); },
});
`;

describe('Run: a signed-out test browser (real headless Chromium, local fixture)', () => {
  it('never runs a test against the sign-in page: the run fails as a sign-in problem and stores no results', async () => {
    const base = path.join(process.cwd(), 'pipeline_artifacts', `_gk-run-test-so-${process.pid}`);
    const s = await setup();
    try {
      let clock = Date.parse('2026-12-13T13:00:00.000Z');
      const svc = new ExecutionPlaywrightRunService(s.config, s.stories, {
        now: () => new Date(clock), sleep: async (ms: number) => { clock += ms; await new Promise((r) => setImmediate(r)); },
        ...s.browser.deps, startEdge: (o: Parameters<typeof startEdgeSession>[0]) => startEdgeSession({ ...o, headless: true, executable: chromium.executablePath(), prefixArgs: ['--no-sandbox'] }),
        browserConfig: () => s.bcfg, testTimeoutMs: 60_000, workspaceRoot: base, glueSource: SIGNED_OUT_GLUE,
      } as never);
      const r = await go(s, svc);
      assert.equal(r.status, 'failed', JSON.stringify(r));
      assert.equal(r.failure!.kind, 'sign-in');
      assert.match(r.failure!.message, /not signed in/);
      assert.equal(existsSync(path.join(s.dir, 'playwright-results.json')), false);
      assert.deepEqual(s.browser.life, { locked: 1, unlocked: 1, started: 1, stopped: 1, closed: 1 });
    } finally { rmSync(base, { recursive: true, force: true }); }
  });
});

const EXPIRING_GLUE = `import { createGkTest } from './gkTest';

export * from '@playwright/test';
export const test = createGkTest({
  setup: async (context) => { await context.route('https://devtest.example.com/**', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: route.request().url().includes('/login') ? '<title>Sign in</title>' : '<title>App</title><p id="status">ready</p>' })); },
});
`;

// An application that keeps its sign-in per tab (session storage): only the tab the sign-in left open is signed in; a new tab is sent to the login page.
const TAB_PAGE = '<title>App</title><p id="status">ready</p><script>if (!sessionStorage.getItem("tok")) location.href = "/login";</script>';
const PER_TAB_GLUE = `import { createGkTest } from './gkTest';

export * from '@playwright/test';
export const test = createGkTest({
  setup: async (context) => { await context.route('https://devtest.example.com/**', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: route.request().url().includes('/login') ? '<title>Sign in</title>' : ${JSON.stringify(TAB_PAGE)} })); },
});
`;

describe('Run: the tests reuse the tab the sign-in left open (real headless Chromium, local fixture)', () => {
  const spec = (plan: Plan) => ['TC-001', 'TC-002'].map((c, i) => {
    const p = plan.find((x) => x.caseId === c)!;
    return { path: `per-tab-${i + 1}.spec.ts`, content: specText(testTitle(c, p.adoId, 'per tab'), `    await page.goto(process.env.GK_URL_ORION ?? '');\n${verifyLines(c, p.expectedIds, "await expect(page.locator('#status')).toHaveText('ready');")}`) };
  });
  const edgeWith = (signedInTab: boolean) => async (o: Parameters<typeof startEdgeSession>[0]) => {
    const edge = await startEdgeSession({ ...o, headless: true, executable: chromium.executablePath(), prefixArgs: ['--no-sandbox'] });
    if (signedInTab) {
      // What the trusted sign-in leaves behind: one tab on the application that holds the per-tab sign-in; the connection then ends, the tab stays.
      const b = await chromium.connectOverCDP(edge.endpoint);
      const ctx = b.contexts()[0];
      await ctx.route('https://devtest.example.com/**', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<title>App</title>' }));
      const tab = ctx.pages()[0] ?? await ctx.newPage();
      await tab.goto(`${ORION}`);
      await tab.evaluate(() => sessionStorage.setItem('tok', '1'));
      await b.close();
    }
    return edge;
  };
  it('runs every test in the signed-in tab and does not open or close tabs of its own', async () => {
    const base = path.join(process.cwd(), 'pipeline_artifacts', `_gk-run-test-tab-${process.pid}`);
    const s = await setup({ specs: spec });
    try {
      let clock = Date.parse('2026-12-13T13:00:00.000Z');
      const svc = new ExecutionPlaywrightRunService(s.config, s.stories, {
        now: () => new Date(clock), sleep: async (ms: number) => { clock += ms; await new Promise((r) => setImmediate(r)); },
        ...s.browser.deps, startEdge: edgeWith(true), browserConfig: () => s.bcfg, testTimeoutMs: 60_000, workspaceRoot: base, glueSource: PER_TAB_GLUE,
      } as never);
      const r = await go(s, svc);
      assert.equal(r.status, 'completed', JSON.stringify(r));
      const res = results(s);
      assert.deepEqual(res.tests.map((t) => t.status), ['passed', 'passed'], JSON.stringify(res.tests.map((t) => t.error)));
    } finally { rmSync(base, { recursive: true, force: true }); }
  });

  it('is Blocked as not signed in when the signed-in tab is gone, instead of opening a new tab that would not be signed in', async () => {
    const base = path.join(process.cwd(), 'pipeline_artifacts', `_gk-run-test-notab-${process.pid}`);
    const s = await setup({ specs: spec });
    try {
      let clock = Date.parse('2026-12-13T13:00:00.000Z');
      const svc = new ExecutionPlaywrightRunService(s.config, s.stories, {
        now: () => new Date(clock), sleep: async (ms: number) => { clock += ms; await new Promise((r) => setImmediate(r)); },
        ...s.browser.deps, startEdge: edgeWith(false), browserConfig: () => s.bcfg, testTimeoutMs: 60_000, workspaceRoot: base, glueSource: PER_TAB_GLUE,
      } as never);
      const r = await go(s, svc);
      assert.equal(r.status, 'failed', JSON.stringify(r));
      assert.equal(r.failure!.kind, 'sign-in');
      assert.equal(existsSync(path.join(s.dir, 'playwright-results.json')), false);
    } finally { rmSync(base, { recursive: true, force: true }); }
  });
});

describe('Run: a session that expires part-way (real headless Chromium, local fixture)', () => {
  it('marks the test that ended on a sign-in page and the tests after it Blocked, and stores results instead of calling them application failures', async () => {
    const base = path.join(process.cwd(), 'pipeline_artifacts', `_gk-run-test-ex-${process.pid}`);
    const s = await setup({
      specs: (plan) => ['TC-001', 'TC-002'].map((c, i) => {
        const p = plan.find((x) => x.caseId === c)!;
        return { path: `expiry-${i + 1}.spec.ts`, content: specText(testTitle(c, p.adoId, 'expires'), `    await page.goto(process.env.GK_URL_ORION ?? '');\n    await page.goto(new URL('/login', process.env.GK_URL_ORION ?? '').href);\n${verifyLines(c, p.expectedIds, 'expect(1).toBe(1);')}`) };
      }),
    });
    try {
      let clock = Date.parse('2026-12-13T13:00:00.000Z');
      const svc = new ExecutionPlaywrightRunService(s.config, s.stories, {
        now: () => new Date(clock), sleep: async (ms: number) => { clock += ms; await new Promise((r) => setImmediate(r)); },
        ...s.browser.deps, startEdge: (o: Parameters<typeof startEdgeSession>[0]) => startEdgeSession({ ...o, headless: true, executable: chromium.executablePath(), prefixArgs: ['--no-sandbox'] }),
        browserConfig: () => s.bcfg, testTimeoutMs: 60_000, workspaceRoot: base, glueSource: EXPIRING_GLUE,
      } as never);
      const r = await go(s, svc);
      assert.equal(r.status, 'completed', JSON.stringify(r));
      const res = results(s);
      assert.deepEqual(res.tests.map((t) => t.status), ['blocked', 'blocked']);
      assert.match(res.tests[0].blockedReason ?? '', /session expired/);
      assert.match(res.tests[1].blockedReason ?? '', /session expired/, 'the next test has its own fresh context and is judged on its own');
      assert.equal(res.totals.testsFailed, 0);
    } finally { rmSync(base, { recursive: true, force: true }); }
  });
});

describe('Run: the real Playwright CLI with the real gk runtime (headless Chromium, local fixture)', () => {
  it('selects text with a real drag, records verifies, fails honestly, and produces results with evidence', async () => {
    const base = path.join(process.cwd(), 'pipeline_artifacts', `_gk-run-test-${process.pid}`);
    const s = await setup({
      specs: (plan) => {
        const p1 = plan.find((p) => p.caseId === 'TC-001')!;
        const p2 = plan.find((p) => p.caseId === 'TC-002')!;
        return [
          { path: 'highlight.spec.ts', content: specText(testTitle('TC-001', p1.adoId, 'highlight'), `    await gk.selectText(page, page.locator('#p1'), 'beta gamma');\n    await gk.verify(page, 'TC-001', '${p1.expectedIds[0]}', async () => { await expect(page.locator('#sel')).toHaveText('beta gamma'); });\n    await page.locator('#status').click();\n    await gk.verify(page, 'TC-001', '${p1.expectedIds[1]}', async () => { await expect(page.locator('#status')).toHaveText('ready'); });`) },
          { path: 'failing.spec.ts', content: specText(testTitle('TC-002', p2.adoId, 'fails honestly'), `    await gk.verify(page, 'TC-002', '${p2.expectedIds[0]}', async () => { await expect(page.locator('#status')).toHaveText('not this', { timeout: 500 }); });`) },
        ];
      },
    });
    try {
      let clock = Date.parse('2026-12-13T13:00:00.000Z');
      const svc = new ExecutionPlaywrightRunService(s.config, s.stories, {
        now: () => new Date(clock), sleep: async (ms: number) => { clock += ms; await new Promise((r) => setImmediate(r)); },
        // The real shared-browser path: a real (headless Chromium) browser with a loopback debugging address stands in for Edge, and the generated runtime attaches to it.
        ...s.browser.deps, startEdge: (o: Parameters<typeof startEdgeSession>[0]) => startEdgeSession({ ...o, headless: true, executable: chromium.executablePath(), prefixArgs: ['--no-sandbox'] }),
        browserConfig: () => s.bcfg, testTimeoutMs: 30_000, workspaceRoot: base, glueSource: HEADLESS_GLUE,
      } as never);
      const r = await go(s, svc);
      assert.equal(r.status, 'completed', JSON.stringify(r));
      const res = results(s);
      const t1 = res.tests.find((t) => t.caseId === 'TC-001')!;
      assert.equal(t1.status, 'passed', JSON.stringify(t1));
      assert.deepEqual(t1.selections, { matched: 1, notMatched: 0 });
      const ids1 = s.plan.find((p) => p.caseId === 'TC-001')!.expectedIds;
      assert.deepEqual(ids1.map((id) => res.expectedResults.find((e) => e.id === id)!.status), ['passed', 'passed']);
      const t2 = res.tests.find((t) => t.caseId === 'TC-002')!;
      assert.equal(t2.status, 'failed');
      const id2 = s.plan.find((p) => p.caseId === 'TC-002')!.expectedIds[0];
      assert.equal(res.expectedResults.find((e) => e.id === id2)!.status, 'failed');
      assert.ok(res.requests.observed >= 1, 'the POST was recorded');
      assert.ok(res.requests.items.some((i) => i.method === 'POST' && i.path === '/api/x'));
      // evidence: PNG files with matching hashes; a final screenshot per test, a failure screenshot for the failed test, one per verify
      assert.deepEqual(res.evidence.map((e) => e.kind).sort(), ['failure', 'final', 'final', 'verify', 'verify', 'verify']);
      for (const e of res.evidence) { const b = readFileSync(path.join(s.dir, 'playwright-evidence', e.file)); assert.deepEqual([...b.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]); assert.equal(sha(b), e.sha256); }
      assert.deepEqual(s.store.read(IDS).problems, []);
      assert.ok(!everything(s).includes(VALUE));
      assert.deepEqual(readdirSync(base), [], 'the temporary workspace was removed');
    } finally { rmSync(base, { recursive: true, force: true }); }
  });
});
