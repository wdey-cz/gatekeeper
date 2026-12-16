// Playwright Tests workflow (GateKeeper V2 Execute), Stage E1: the read-only view of a run's cases and test data, and the execute/ store
// that only reads. Synthetic runs only: no Azure DevOps, no Claude, no browser, no network.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { ExecuteError, ExecuteStore } from '../execute/store';
import { loadRun } from '../publish/runs';
import { withLock } from '../publish/store';
import { WorkspaceService } from '../publish/workspace';
import { SecretBox } from '../review/secrets';
import { ReviewService } from '../review/service';
import { validDesign, validReview } from './fixtures/design';
import { ACTOR, newRepo, RUN_A, STORY, writeRun } from './fixtures/publishFakes';

const SECRET = 'S3cret-Passw0rd-xyz';
const IDENT = 'VCC-4711';

const td = (name: string, description: string, value: string | null, sensitive: boolean) => ({ name, description, value, source: 'placeholder', sensitive });
const dataDesign = (): Record<string, any> => {
  const d = validDesign() as Record<string, any>;
  d.testCases[0].testData = [td('Existing VCC ID', 'An existing VCC record that the case opens', null, false), td('Login ID', 'The account used to sign in', '<login id>', true), td('Login password', 'The password of that account', '<password>', true)];
  d.testCases[1].testData = [td('Existing VCC ID', 'An existing VCC record that the case opens', null, false), td('Login ID', 'The account used to sign in', '<login id>', true)];
  return d;
};

const setup = () => {
  const { config } = newRepo();
  writeRun(config, RUN_A, { design: dataDesign(), review: validReview([]) });
  const workspaces = new WorkspaceService(config);
  const keyFile = path.join(config.artifactRoot, '..', 'execute-test-key', 'review.key');
  const service = new ReviewService(config, {
    now: () => new Date('2026-03-01T00:00:00.000Z'), assertRunUsable: (s, r) => { loadRun(config.artifactRoot, s, r); },
    readWorkspace: (s, r) => workspaces.read(s, r), secrets: new SecretBox(() => keyFile),
  });
  return { config, workspaces, service, store: new ExecuteStore(config), runDir: path.join(config.artifactRoot, String(STORY), RUN_A) };
};
const treeHash = (dir: string): string => {
  const h = createHash('sha256');
  const walk = (d: string): void => { for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) { const p = path.join(d, e.name); h.update(path.relative(dir, p)); if (e.isDirectory()) walk(p); else h.update(readFileSync(p)); } };
  walk(dir);
  return h.digest('hex');
};
const validState = (extra: Record<string, unknown> = {}) => ({
  schemaVersion: '1.0', storyId: STORY, runId: RUN_A, revision: 1, status: 'draft', environment: 'devtest', planRevision: 1, approved: null,
  cases: [], dataDigestSha256: null, latestGeneration: null, createdAt: '2026-03-01T00:00:00.000Z', updatedAt: '2026-03-01T00:00:00.000Z', ...extra,
});

describe('Execute workflow E1: cases and test data for the planner', () => {
  it('lists every case with its review decision, from the workspace', async () => {
    const { workspaces, service } = setup();
    assert.ok(service.executeInputs(STORY, RUN_A).cases.every((c) => c.decision === 'pending'), 'with no workspace every case is pending');
    await workspaces.init(STORY, RUN_A, ACTOR);
    let ws = workspaces.require(STORY, RUN_A);
    const first = ws.cases[0];
    await workspaces.markReady(STORY, RUN_A, { actor: ACTOR, expectedRevision: ws.revision, localCaseId: first.localCaseId, expectedCaseRevision: first.revision });
    ws = workspaces.require(STORY, RUN_A);
    await workspaces.approveCase(STORY, RUN_A, { actor: ACTOR, expectedRevision: ws.revision, localCaseId: first.localCaseId, expectedCaseRevision: first.revision, expectedContentHash: first.contentHash });
    ws = workspaces.require(STORY, RUN_A);
    const second = ws.cases[1];
    await workspaces.excludeCase(STORY, RUN_A, { actor: ACTOR, expectedRevision: ws.revision, localCaseId: second.localCaseId, reason: 'Out of scope for this release.' });
    const v = service.executeInputs(STORY, RUN_A);
    const by = (id: string) => v.cases.find((c) => c.localCaseId === id)!;
    assert.equal(by(first.localCaseId).decision, 'approved');
    assert.equal(by(second.localCaseId).decision, 'rejected');
    assert.ok(v.cases.filter((c) => c.decision === 'pending').length >= 1);
    assert.ok(v.cases.every((c) => c.title.length > 0));
  });

  it('gives test data names, descriptions and status only, and never a value, even after values are supplied', async () => {
    const { service } = setup();
    let v = service.executeInputs(STORY, RUN_A);
    assert.deepEqual(v.testData.map((d) => d.name), ['Existing VCC ID', 'Login ID', 'Login password']);
    assert.ok(v.testData.every((d) => d.status === 'missing'));
    assert.match(v.testData[0].descriptions.join(' '), /existing VCC record/);
    assert.deepEqual(v.testData[2].caseIds, ['TC-001']);
    const rev0 = service.view(STORY, RUN_A).gapsRevision;
    const idOf = (name: string) => service.view(STORY, RUN_A).testData.find((d) => d.name === name)!.dataId;
    await service.supplyTestData(STORY, RUN_A, { actor: ACTOR, expectedRevision: rev0, dataId: idOf('Existing VCC ID'), value: IDENT, applyToAll: true });
    await service.supplyTestData(STORY, RUN_A, { actor: ACTOR, expectedRevision: rev0 + 1, dataId: idOf('Login password'), value: SECRET, applyToAll: true });
    v = service.executeInputs(STORY, RUN_A);
    assert.equal(v.testData.find((d) => d.name === 'Existing VCC ID')!.status, 'supplied');
    assert.equal(v.testData.find((d) => d.name === 'Login password')!.status, 'supplied');
    assert.equal(v.testData.find((d) => d.name === 'Login ID')!.status, 'missing');
    const text = JSON.stringify(v);
    assert.ok(!text.includes(SECRET) && !text.includes(IDENT), 'no supplied value, secret or identifier, appears in the planner inputs');
    assert.ok(v.testData.every((d) => !('value' in d) && !('appliesTo' in d)));
  });

  it('reading writes nothing and creates no folder', () => {
    const { service, store, runDir } = setup();
    const before = treeHash(runDir);
    service.executeInputs(STORY, RUN_A);
    store.readState(STORY, RUN_A);
    assert.equal(treeHash(runDir), before);
    assert.ok(!existsSync(path.join(runDir, 'execute')), 'no execute folder until a later stage writes one');
  });
});

describe('Execute workflow E1: the execute/ store', () => {
  it('resolves the folder inside the run directory and refuses bad IDs', () => {
    const { config, store } = setup();
    assert.equal(store.dir(STORY, RUN_A), path.join(config.artifactRoot, String(STORY), RUN_A, 'execute'));
    assert.equal(store.statePath(STORY, RUN_A), path.join(config.artifactRoot, String(STORY), RUN_A, 'execute', 'state.json'));
    assert.throws(() => store.dir(STORY, '..\\evil'));
    assert.throws(() => store.dir(STORY, '../../x'));
    assert.throws(() => store.dir(0, RUN_A));
    assert.throws(() => store.dir(-5, RUN_A));
  });

  it('reads no state as null and a valid state as stored', () => {
    const { store, runDir } = setup();
    assert.equal(store.readState(STORY, RUN_A), null);
    mkdirSync(path.join(runDir, 'execute'));
    writeFileSync(path.join(runDir, 'execute', 'state.json'), `${JSON.stringify(validState())}\n`);
    const s = store.readState(STORY, RUN_A)!;
    assert.equal(s.status, 'draft');
    assert.equal(s.planRevision, 1);
  });

  it('refuses a damaged, foreign or unknown-field record and leaves it exactly as found', () => {
    const { store, runDir } = setup();
    const file = path.join(runDir, 'execute', 'state.json');
    mkdirSync(path.dirname(file), { recursive: true });
    for (const content of ['{ not json', JSON.stringify(validState({ status: 'launched' })), JSON.stringify(validState({ storyId: STORY + 1 })), JSON.stringify(validState({ runId: '20260101T000000Z-ffffff' })), JSON.stringify(validState({ project: 'other' })), JSON.stringify(validState({ value: 'x' }))]) {
      writeFileSync(file, content);
      assert.throws(() => store.readState(STORY, RUN_A), (e: unknown) => e instanceof ExecuteError && e.code === 'invalid-state');
      assert.equal(readFileSync(file, 'utf8'), content, 'never repaired');
    }
  });

  it('documents the lock helper: a .lock directory inside the protected folder, removed afterwards (E1 takes none)', async () => {
    const { config } = setup();
    const dir = path.join(config.artifactRoot, 'lock-probe');
    let during: boolean | null = null;
    await withLock(dir, () => { during = existsSync(path.join(dir, '.lock')); });
    assert.equal(during, true);
    assert.equal(existsSync(path.join(dir, '.lock')), false);
    assert.ok(existsSync(dir), 'the helper creates the folder it protects, so a read-only view must not call it');
  });
});

// ------------------------------------------------------------------------------------------------ Stage E2: the planner attempt

import os from 'node:os';
import { loadConfig } from '../config';
import { loadEnvironmentBrowserConfig } from '../browser/config';
import { IDP_PATTERNS } from '../browser/observe';

const AUTO_PASSWORD = 'Zq7!synthetic-pass-9';
import type { McpHttpClient } from '../browser/mcpClient';
import { PlaywrightPlanService, renderPlan, stepStage, validateOutput, type PlanProgress } from '../execute/service';
import { PlaywrightPlanOutput } from '../execute/schema';
import type { ClaudeRunOutcome, ClaudeRunRequest } from '../runtime/claude';
import { TEST_ENVIRONMENTS } from './fixtures/environments';
import { outcome, scripted, slow } from './fixtures/fakeClaude';
import { TEST_TARGET_ENV } from './fixtures/target';

const ORION = 'https://devtest.example.com/orion/queue';
const COMPASS = 'https://devtest.example.com/compass/ui/main';
const IDP = 'https://login.idp.example/authorize?client_id=1&state=secret-state';
const real = loadConfig(TEST_TARGET_ENV, process.cwd());

const planOf = (ids: string[], o: Record<string, unknown> = {}) => ({
  schemaVersion: '1.0', storyId: STORY, generationRunId: RUN_A, environment: 'devtest', summary: 'Synthetic plan.',
  cases: ids.map((id) => ({ localCaseId: id, application: 'orion', startingPoint: 'Orion landing page', preconditions: ['Signed in.'], steps: [{ order: 1, action: 'Open the registry', expected: 'The registry is shown', sourceStep: 1, locatorHint: 'link "Registry"' }], dataNeeds: ['Existing VCC ID'], observations: ['It opens from the left navigation.'], risks: [], limitations: [] })),
  explorationNotes: [], ...o,
});

/** A fake Playwright MCP client that records every call, and a fake server and profile lock that record their lifecycle. */
/** `needed`: the session is signed out, so the sign-in page shows until the test account's password is typed. `rejected`: typing it does not sign in. */
type SignInMode = 'needed' | 'rejected';
function fakeBrowser(o: { signIn?: SignInMode } = {}) {
  const calls: string[] = [];
  const life = { locked: 0, unlocked: 0, started: 0, stopped: 0, closed: 0 };
  const state = { needSignIn: o.signIn !== undefined, rejects: o.signIn === 'rejected', signedIn: false, passwordTyped: 0 };
  const onIdp = (): boolean => state.needSignIn && !state.signedIn;
  const client = {
    connect: async () => {}, close: async () => { life.closed += 1; },
    listTools: async () => ['browser_navigate', 'browser_tabs', 'browser_snapshot', 'browser_find', 'browser_type'].map((name) => ({ name, description: name, inputSchema: { type: 'object' } })),
    callTool: async (name: string, args?: Record<string, unknown>) => {
      calls.push(name);
      let text = 'ok';
      if (name === 'browser_tabs') text = `### Result\n- 0: (current) [App](${onIdp() ? IDP : ORION})`;
      if (name === 'browser_find') text = onIdp() && args?.regex === IDP_PATTERNS.passwordField ? 'Found 1 match\n- textbox "Password" [ref=e11]' : 'No matches found.';
      if (name === 'browser_type' && onIdp()) { state.passwordTyped += 1; if (!state.rejects) state.signedIn = true; }
      return { isError: false, content: [{ type: 'text', text }], text };
    },
  } as unknown as McpHttpClient;
  return {
    calls, life, state,
    deps: {
      edgeVersion: () => '158.0.0.0', environmentPolicy: TEST_ENVIRONMENTS,
      lockProfile: () => { life.locked += 1; return () => { life.unlocked += 1; }; },
      startServer: async () => { life.started += 1; return { url: 'http://127.0.0.1:1/mcp', port: 1, pid: 1, stderrTail: () => '', stop: async () => { life.stopped += 1; return 'killed' as const; } }; },
      client: () => client,
    },
  };
}

async function e2Setup(o: { run?: (r: ClaudeRunRequest) => Promise<ClaudeRunOutcome>; signIn?: SignInMode; approve?: string[]; extra?: Record<string, unknown> } = {}) {
  const repo = newRepo();
  const config = { ...repo.config, execution: real.execution };
  writeRun(config, RUN_A, { design: dataDesign(), review: validReview([]) });
  const workspaces = new WorkspaceService(config);
  await workspaces.init(STORY, RUN_A, ACTOR);
  for (const id of o.approve ?? ['TC-001', 'TC-002']) {
    let w = workspaces.require(STORY, RUN_A);
    const c = w.cases.find((x) => x.localCaseId === id)!;
    await workspaces.markReady(STORY, RUN_A, { actor: ACTOR, expectedRevision: w.revision, localCaseId: id, expectedCaseRevision: c.revision });
    w = workspaces.require(STORY, RUN_A);
    await workspaces.approveCase(STORY, RUN_A, { actor: ACTOR, expectedRevision: w.revision, localCaseId: id, expectedCaseRevision: c.revision, expectedContentHash: c.contentHash });
  }
  const keyFile = path.join(config.artifactRoot, '..', 'e2-test-key', 'review.key');
  const review = new ReviewService(config, { now: () => new Date('2026-03-01T00:00:00.000Z'), assertRunUsable: (s, r) => { loadRun(config.artifactRoot, s, r); }, readWorkspace: (s, r) => workspaces.read(s, r), secrets: new SecretBox(() => keyFile) });
  const profile = mkdtempSync(path.join(os.tmpdir(), 'gk-e2-profile-'));
  const bcfg = loadEnvironmentBrowserConfig('devtest', { DEVTEST_ORION: ORION, DEVTEST_COMPASS: COMPASS, SSO_EMAIL: 'qa.automation@example.org', SSO_PASSWORD: AUTO_PASSWORD, SSO_AUTO_SIGNIN: 'true', SM1_BROWSER_PROFILE_DIR: profile, SM1_BROWSER_AUTH_WAIT_MS: '30000' }, repo.root, TEST_ENVIRONMENTS);
  const browser = fakeBrowser({ ...(o.signIn ? { signIn: o.signIn } : {}) });
  let clock = Date.parse('2026-12-13T10:00:00.000Z');
  const sleeps: number[] = [];
  const deps = { now: () => new Date(clock), sleep: async (ms: number) => { sleeps.push(ms); clock += ms; await new Promise((r) => setImmediate(r)); }, browserConfig: () => bcfg, executable: 'unused', ...browser.deps, ...(o.run ? { run: o.run } : {}), ...(o.extra ?? {}) };
  const service = new PlaywrightPlanService(config, review, workspaces, deps);
  const logs: string[] = [];
  const stages: string[] = [];
  const progress = (signal?: AbortSignal): PlanProgress => ({ ...(signal ? { signal } : {}), stage: (s) => stages.push(s), log: (m) => logs.push(m) });
  const store = new ExecuteStore(config);
  return { config, review, workspaces, service, store, browser, logs, stages, progress, sleeps, bcfg, runDir: path.join(config.artifactRoot, String(STORY), RUN_A), tick: (ms: number) => { clock += ms; } };
}
const run = (s: Awaited<ReturnType<typeof e2Setup>>, signal?: AbortSignal, environment = 'devtest') => s.service.plan({ storyId: STORY, runId: RUN_A, environment, actor: ACTOR, progress: s.progress(signal) });

describe('Execute workflow E2: one planner attempt', () => {
  it('runs the guarded read-only session, validates the output and saves an immutable revision (no plan.md)', async () => {
    const sc = scripted(outcome(planOf(['TC-001', 'TC-002'])));
    const s = await e2Setup({ run: sc.run });
    const r = await run(s);
    assert.equal(r.status, 'succeeded', JSON.stringify(r.failure));
    assert.equal(r.attemptId, 'P001');
    assert.equal(r.planRevision, 1);
    // storage: only under execute/, revision text present, plan.md absent
    const dir = path.join(s.runDir, 'execute');
    assert.deepEqual(readdirSync(dir).sort(), ['audit.jsonl', 'planner', 'revisions', 'state.json']);
    assert.ok(!existsSync(path.join(dir, 'plan.md')), 'plan.md is created only after approval (Stage E3)');
    const text = readFileSync(path.join(dir, 'revisions', 'plan-r0001.md'), 'utf8');
    assert.match(text, /## Scenario 1: TC-001 /);
    assert.match(text, /## Scenario 2: TC-002 /);
    const state = s.store.readState(STORY, RUN_A)!;
    assert.equal(state.status, 'draft');
    assert.equal(state.planRevision, 1);
    assert.equal(state.approved, null);
    assert.deepEqual(state.cases.map((c) => c.localCaseId), ['TC-001', 'TC-002']);
    assert.match(state.dataDigestSha256 ?? '', /^[0-9a-f]{64}$/);
    // the sanitized attempt record
    const a = s.store.readAttempt(STORY, RUN_A, 'P001')!;
    assert.equal(a.status, 'succeeded');
    assert.deepEqual(a.stages.map((x) => x.step), [1, 2, 3, 4, 5, 6]);
    assert.equal(a.planRevision, 1);
    assert.equal(a.planSha256, createHash('sha256').update(text).digest('hex'));
    assert.equal(a.signIn?.required, false);
    assert.equal(a.session?.ok, true);
    assert.ok(!JSON.stringify(a).match(/[A-Za-z]:\\|\/Users\//), 'no absolute path in the record');
    // audit chain
    const audit = s.store.audit(STORY, RUN_A);
    assert.equal(audit.chainValid, true);
    assert.deepEqual(audit.entries.map((e) => e.action), ['plan-requested', 'plan-saved']);
    // progress is the real backend steps
    assert.deepEqual(s.stages.map((x) => /^Playwright plan (\d)\/6: /.exec(x)?.[1]), ['1', '2', '3', '3', '4', '5', '6'], 'the job reported each real step, with the sign-in result in step 3');
    // cleanup: lock, server and client released
    assert.deepEqual(s.browser.life, { locked: 1, unlocked: 1, started: 1, stopped: 1, closed: 1 });
  });

  it('gives the session the read-only browser profile only, and no test data value or secret', async () => {
    const sc = scripted(outcome(planOf(['TC-001', 'TC-002'])));
    const s = await e2Setup({ run: sc.run });
    const idOf = (name: string) => s.review.view(STORY, RUN_A).testData.find((d) => d.name === name)!.dataId;
    await s.review.supplyTestData(STORY, RUN_A, { actor: ACTOR, expectedRevision: 0, dataId: idOf('Existing VCC ID'), value: IDENT, applyToAll: true });
    await s.review.supplyTestData(STORY, RUN_A, { actor: ACTOR, expectedRevision: 1, dataId: idOf('Login password'), value: SECRET, applyToAll: true });
    assert.equal((await run(s)).status, 'succeeded');
    const req = sc.requests[0];
    assert.equal(req.toolProfile, 'browser');
    assert.equal(req.session?.stage, 'PlaywrightPlanning');
    const everything = JSON.stringify(req);
    assert.ok(!everything.includes(SECRET) && !everything.includes(IDENT), 'no supplied value reaches the session (prompt, system prompt or arguments)');
    assert.match(req.prompt, /Existing VCC ID/);
    assert.match(req.prompt, /"valueSupplied": true/);
    assert.ok(!req.prompt.includes('<password>'), 'the cases are sent without their test data values and placeholders');
    // read-only tools only: typing, forms and screenshots are withheld
    const tools = req.browser!.tools;
    assert.ok(tools.length > 0 && tools.every((t) => !/browser_(type|fill_form|select_option|file_upload|evaluate|run_code_unsafe|take_screenshot|drag|drop)$/.test(t)));
    for (const w of ['browser_type', 'browser_fill_form', 'browser_select_option', 'browser_evaluate']) assert.ok(req.browser!.disallowedTools.some((t) => t.endsWith(w)), `${w} is disallowed`);
    // the guard policy is written next to the attempt, with the approved hosts only
    const policy = JSON.parse(readFileSync(path.join(s.runDir, 'execute', 'planner', 'P001-session', 'guard-policy.json'), 'utf8'));
    assert.deepEqual(policy.allowedHosts, s.bcfg.appHosts);
    assert.ok(!policy.allowedTools.some((t: string) => t.endsWith('browser_type')));
    // nothing in the stored record or revision contains a value either
    const stored = [readFileSync(path.join(s.runDir, 'execute', 'revisions', 'plan-r0001.md'), 'utf8'), readFileSync(path.join(s.runDir, 'execute', 'planner', 'P001.json'), 'utf8'), readFileSync(path.join(s.runDir, 'execute', 'audit.jsonl'), 'utf8')].join('\n');
    assert.ok(!stored.includes(SECRET) && !stored.includes(IDENT));
  });

  it('signs in automatically with the test account (one password entry), never waits for or asks a person, and stores no password', async () => {
    const sc = scripted(outcome(planOf(['TC-001', 'TC-002'])));
    const s = await e2Setup({ run: sc.run, signIn: 'needed' });
    const r = await run(s);
    assert.equal(r.status, 'succeeded', JSON.stringify(r.failure));
    assert.ok(s.browser.calls.includes('browser_find'), 'the checkpoint looked at the sign-in page');
    assert.equal(s.browser.calls.filter((c) => c === 'browser_type').length, 1, 'the checkpoint entered the password once');
    assert.ok(!s.logs.some((l) => /ACTION REQUIRED/.test(l)), 'no person is asked to do anything');
    assert.ok(!s.stages.some((x) => /waiting for you/.test(x)));
    assert.ok(![...s.logs, ...s.stages].some((l) => l.includes(AUTO_PASSWORD)));
    const a = s.store.readAttempt(STORY, RUN_A, 'P001')!;
    assert.deepEqual([a.signIn?.required, a.signIn?.manualStep, a.signIn?.outcome], [true, false, 'authenticated']);
    assert.ok(!JSON.stringify(a).includes(AUTO_PASSWORD));
  });

  it('a rejected sign-in blocks that attempt (no retry, no manual fallback); a new run is a new attempt and succeeds', async () => {
    const sc = scripted(outcome(planOf(['TC-001', 'TC-002'])));
    const s = await e2Setup({ run: sc.run, signIn: 'rejected' });
    const first = await run(s);
    assert.equal(first.status, 'failed');
    assert.equal(first.failure?.kind, 'sign-in');
    assert.match(first.failure!.message, /Automated sign-in to .* stopped \(rejected\).*Blocked; nothing was retried/);
    assert.ok(!/Edge window|finish the sign-in/.test(first.failure!.message));
    assert.equal(s.browser.state.passwordTyped, 1, 'the password was entered once, not retried');
    assert.equal(s.store.readState(STORY, RUN_A)!.status, 'failed');
    assert.deepEqual(s.store.revisionNumbers(STORY, RUN_A), []);
    assert.deepEqual(s.browser.life, { locked: 1, unlocked: 1, started: 1, stopped: 1, closed: 1 }, 'released after a failed sign-in');
    assert.equal(sc.requests.length, 0, 'no planner session was started without a sign-in');
    s.browser.state.rejects = false;
    const second = await run(s);
    assert.equal(second.status, 'succeeded', JSON.stringify(second.failure));
    assert.equal(second.attemptId, 'P002');
    assert.equal(s.store.readAttempt(STORY, RUN_A, 'P001')!.status, 'failed');
    assert.equal(s.store.readState(STORY, RUN_A)!.status, 'draft');
  });

  it('refuses to start without automated sign-in configured: a clear configuration error naming settings only, no browser, no manual step', async () => {
    const sc = scripted(outcome(planOf(['TC-001', 'TC-002'])));
    const off = loadEnvironmentBrowserConfig('devtest', { DEVTEST_ORION: ORION, DEVTEST_COMPASS: COMPASS, SSO_PASSWORD: AUTO_PASSWORD, SM1_BROWSER_PROFILE_DIR: mkdtempSync(path.join(os.tmpdir(), 'gk-e2-off-')) }, process.cwd(), TEST_ENVIRONMENTS);
    const s = await e2Setup({ run: sc.run, extra: { browserConfig: () => off } });
    const r = await run(s);
    assert.equal(r.status, 'failed');
    assert.equal(r.failure?.kind, 'configuration');
    assert.match(r.failure!.message, /Automated sign-in is required.*SSO_AUTO_SIGNIN must be true.*SSO_EMAIL/);
    assert.ok(!r.failure!.message.includes(AUTO_PASSWORD));
    assert.equal(s.browser.life.started, 0, 'no browser server was started');
    assert.equal(sc.requests.length, 0);
  });


  it('a second attempt adds a new revision and never replaces an earlier one', async () => {
    const s = await e2Setup({ run: scripted(outcome(planOf(['TC-001', 'TC-002'])), outcome(planOf(['TC-001', 'TC-002'], { summary: 'A second look.' }))).run });
    assert.equal((await run(s)).planRevision, 1);
    const file1 = path.join(s.runDir, 'execute', 'revisions', 'plan-r0001.md');
    const before = readFileSync(file1, 'utf8');
    const r2 = await run(s);
    assert.equal(r2.planRevision, 2);
    assert.equal(r2.attemptId, 'P002');
    assert.equal(readFileSync(file1, 'utf8'), before, 'revision 1 is untouched');
    assert.match(readFileSync(path.join(s.runDir, 'execute', 'revisions', 'plan-r0002.md'), 'utf8'), /A second look\./);
    assert.deepEqual(s.store.revisionNumbers(STORY, RUN_A), [1, 2]);
    assert.equal(s.store.readState(STORY, RUN_A)!.planRevision, 2);
  });

  it('a failed attempt (invalid output) saves no revision and leaves the successful one and its state intact', async () => {
    const s = await e2Setup({ run: scripted(outcome(planOf(['TC-001', 'TC-002'])), outcome(planOf(['TC-001'])), outcome({ nonsense: true })).run });
    await run(s);
    const file1 = path.join(s.runDir, 'execute', 'revisions', 'plan-r0001.md');
    const before = readFileSync(file1, 'utf8');
    const stateBefore = s.store.readState(STORY, RUN_A)!;
    const bad = await run(s);
    assert.equal(bad.status, 'failed');
    assert.equal(bad.failure?.kind, 'invalid-output');
    const a = s.store.readAttempt(STORY, RUN_A, 'P002')!;
    assert.equal(a.status, 'failed');
    assert.ok(a.issues.some((i) => /TC-002 is approved but was not planned/.test(i)));
    assert.equal(a.planRevision, null);
    assert.deepEqual(s.store.revisionNumbers(STORY, RUN_A), [1]);
    assert.equal(readFileSync(file1, 'utf8'), before);
    const st = s.store.readState(STORY, RUN_A)!;
    assert.equal(st.status, 'draft', 'the earlier draft is still the plan');
    assert.equal(st.planRevision, 1);
    assert.deepEqual(st.cases, stateBefore.cases);
    // schema-invalid output is refused the same way
    const bad2 = await run(s);
    assert.equal(bad2.failure?.kind, 'invalid-output');
    assert.deepEqual(s.store.revisionNumbers(STORY, RUN_A), [1]);
    assert.equal(s.store.audit(STORY, RUN_A).chainValid, true);
    assert.deepEqual(s.browser.life.locked, s.browser.life.unlocked, 'every lock was released');
  });

  it('a planner session that fails records the failure without a revision, and everything is released', async () => {
    const s = await e2Setup({ run: scripted(outcome(null, { ok: false, kind: 'timeout', message: 'timed out' })).run });
    const r = await run(s);
    assert.equal(r.status, 'failed');
    assert.equal(r.failure?.kind, 'session');
    assert.equal(s.store.readState(STORY, RUN_A)!.status, 'failed');
    assert.deepEqual(s.browser.life, { locked: 1, unlocked: 1, started: 1, stopped: 1, closed: 1 });
    assert.ok(!existsSync(path.join(s.runDir, 'execute', 'plan.md')));
  });

  it('cancellation stops the session, releases the profile lock, the server and the client, and saves no revision', async () => {
    const sl = slow(['mcp__playwright__browser_snapshot']);
    const s = await e2Setup({ run: sl.run });
    const ac = new AbortController();
    const pending = run(s, ac.signal);
    await sl.started;
    ac.abort();
    const r = await pending;
    assert.equal(r.status, 'cancelled');
    assert.equal(r.failure?.kind, 'cancelled');
    assert.deepEqual(s.store.revisionNumbers(STORY, RUN_A), []);
    assert.equal(s.store.readAttempt(STORY, RUN_A, 'P001')!.status, 'cancelled');
    assert.deepEqual(s.browser.life, { locked: 1, unlocked: 1, started: 1, stopped: 1, closed: 1 });
    assert.equal(s.store.readState(STORY, RUN_A)!.status, 'failed');
  });

  it('releases everything when a step throws unexpectedly', async () => {
    const s = await e2Setup({ extra: { runSession: async () => { throw new Error('boom at C:\\Users\\x\\secret.txt for qa@example.org'); } } });
    const r = await run(s);
    assert.equal(r.status, 'failed');
    assert.equal(r.failure?.kind, 'internal');
    assert.ok(!/C:\\|qa@example/.test(r.failure!.message), 'paths and e-mail addresses are removed from stored messages');
    assert.deepEqual(s.browser.life, { locked: 1, unlocked: 1, started: 1, stopped: 1, closed: 1 });
  });

  it('refuses before starting when nothing is approved, the environment is not allowed, or the browser profile is in use', async () => {
    const none = await e2Setup({ approve: [] });
    await assert.rejects(() => run(none), (e: unknown) => e instanceof ExecuteError && /no approved test cases/.test(e.message));
    assert.ok(!existsSync(path.join(none.runDir, 'execute')), 'nothing is written when the request is refused');
    const s = await e2Setup({ run: scripted(outcome(planOf(['TC-001', 'TC-002']))).run });
    await assert.rejects(() => run(s, undefined, 'production'), (e: unknown) => e instanceof ExecuteError && e.code === 'invalid-input');
    await assert.rejects(() => run(s, undefined, 'staging'), (e: unknown) => e instanceof ExecuteError && e.code === 'invalid-input');
    const busy = await e2Setup({ extra: { lockProfile: () => { throw new Error('The browser profile is in use by process 1.'); } } });
    const r = await run(busy);
    assert.equal(r.failure?.kind, 'profile-in-use');
    assert.equal(busy.browser.life.started, 0, 'no server was started without the lock');
  });

  it('closes an attempt that a stopped process left running, without touching anything else of it', async () => {
    const s = await e2Setup({ run: scripted(outcome(planOf(['TC-001', 'TC-002']))).run });
    mkdirSync(path.join(s.runDir, 'execute', 'planner'), { recursive: true });
    const old = { schemaVersion: '1.0', storyId: STORY, runId: RUN_A, attemptId: 'P001', status: 'running', environment: 'devtest', startedAt: '2026-12-13T09:00:00.000Z', endedAt: null, durationMs: null, stages: [{ step: 2, name: 'x', at: '2026-12-13T09:00:01.000Z' }], signIn: null, session: null, cases: ['TC-001'], planRevision: null, planSha256: null, failure: null, issues: [] };
    writeFileSync(path.join(s.runDir, 'execute', 'planner', 'P001.json'), JSON.stringify(old));
    const r = await run(s);
    assert.equal(r.attemptId, 'P002');
    const a = s.store.readAttempt(STORY, RUN_A, 'P001')!;
    assert.equal(a.status, 'interrupted');
    assert.deepEqual(a.stages, old.stages);
    assert.equal(a.failure?.kind, 'interrupted');
    assert.deepEqual(s.store.audit(STORY, RUN_A).entries.map((e) => e.action), ['attempt-interrupted', 'plan-requested', 'plan-saved']);
  });
});

describe('Execute workflow E2: validation and rendering of the planner output', () => {
  const ctx = { storyId: STORY, runId: RUN_A, environment: 'devtest', caseIds: ['TC-001', 'TC-002'], stepCounts: new Map([['TC-001', 3], ['TC-002', 3]]), applications: ['orion', 'compass'] };
  const parse = (o: unknown) => PlaywrightPlanOutput.parse(o);

  it('accepts a complete plan and refuses missing, extra, duplicate and foreign cases', () => {
    assert.deepEqual(validateOutput(parse(planOf(['TC-001', 'TC-002'])), ctx), []);
    assert.ok(validateOutput(parse(planOf(['TC-001'])), ctx).some((i) => /TC-002 is approved but was not planned/.test(i)));
    assert.ok(validateOutput(parse(planOf(['TC-001', 'TC-002', 'TC-009'])), ctx).some((i) => /TC-009 is not an approved case/.test(i)));
    assert.ok(validateOutput(parse(planOf(['TC-001', 'TC-001', 'TC-002'])), ctx).some((i) => /planned more than once/.test(i)));
    assert.ok(validateOutput(parse(planOf(['TC-001', 'TC-002'], { storyId: STORY + 1 })), ctx).some((i) => /storyId/.test(i)));
    assert.ok(validateOutput(parse(planOf(['TC-001', 'TC-002'], { environment: 'qastage' })), ctx).some((i) => /environment qastage/.test(i)));
  });

  it('refuses a wrong step order, a source step that does not exist, an unknown application and credential-like text', () => {
    const p = planOf(['TC-001', 'TC-002']) as any;
    p.cases[0].steps[0].order = 2;
    p.cases[1].steps[0].sourceStep = 9;
    p.cases[1].application = 'billing';
    assert.ok(validateOutput(parse(p), ctx).some((i) => /step order must be 1/.test(i)));
    assert.ok(validateOutput(parse(p), ctx).some((i) => /sourceStep 9 does not exist/.test(i)));
    assert.ok(validateOutput(parse(p), ctx).some((i) => /not an application of this project/.test(i)));
    const q = planOf(['TC-001', 'TC-002']) as any;
    q.cases[0].observations = ['Sign in with password: hunter2hunter2 on the page'];
    const issues = validateOutput(parse(q), ctx);
    assert.ok(issues.some((i) => /appears to contain/.test(i)));
    assert.ok(!issues.join(' ').includes('hunter2'), 'the matched text is never repeated');
  });

  it('the schema is strict: unknown keys, a bad case ID and empty steps are refused', () => {
    assert.throws(() => parse({ ...planOf(['TC-001']), extra: 1 }));
    assert.throws(() => parse(planOf(['TC-1'])));
    const p = planOf(['TC-001']) as any; p.cases[0].steps = [];
    assert.throws(() => parse(p));
  });

  it('renders deterministically in approved order with titles from the approved cases, not from the model', () => {
    const out = parse(planOf(['TC-002', 'TC-001']));
    const c = { storyId: STORY, runId: RUN_A, environment: 'devtest', project: 'Test project', titles: new Map([['TC-001', 'First title'], ['TC-002', 'Second title']]), order: ['TC-001', 'TC-002'] };
    const a = renderPlan(out, c);
    assert.equal(a, renderPlan(out, c));
    assert.ok(a.indexOf('TC-001 First title') < a.indexOf('TC-002 Second title'));
    assert.match(a, /^# Test plan: story 1001$/m);
    assert.ok(!a.includes('plan.md'));
  });
});

// ------------------------------------------------------------------------------------------------ Stage E3: edit, approve, revoke

describe('Execute workflow E3: edit, approve and revoke the plan', () => {
  const planned = async () => {
    const s = await e2Setup({ run: scripted(outcome(planOf(['TC-001', 'TC-002']))).run });
    assert.equal((await run(s)).status, 'succeeded');
    const dir = path.join(s.runDir, 'execute');
    const rev = () => s.store.readState(STORY, RUN_A)!.revision;
    const text = () => readFileSync(path.join(dir, 'revisions', `plan-r${String(s.store.readState(STORY, RUN_A)!.planRevision).padStart(4, '0')}.md`), 'utf8');
    const edit = (markdown: string, expectedRevision = rev()) => s.service.saveEdit({ storyId: STORY, runId: RUN_A, expectedRevision, markdown, actor: 'alice' });
    const approve = (typedName = 'Alice Example', planRevision = s.store.readState(STORY, RUN_A)!.planRevision!, expectedRevision = rev()) => s.service.approve({ storyId: STORY, runId: RUN_A, expectedRevision, planRevision, typedName, actor: 'alice' });
    const revoke = (typedName = 'Alice Example', expectedRevision = rev()) => s.service.revoke({ storyId: STORY, runId: RUN_A, expectedRevision, typedName, actor: 'alice' });
    return { s, dir, rev, text, edit, approve, revoke, planMd: path.join(dir, 'plan.md') };
  };
  const rejects = async (p: Promise<unknown>, code: string, re?: RegExp) => assert.rejects(p, (e) => e instanceof ExecuteError && e.code === code && (!re || re.test(e.message)));

  it('an edit saves a new immutable revision, keeps the earlier one, and creates no plan.md', async () => {
    const t = await planned();
    const before = readFileSync(path.join(t.dir, 'revisions', 'plan-r0001.md'), 'utf8');
    const r = await t.edit(`${before}\n- Added by a person.\n`);
    assert.equal(r.planRevision, 2);
    assert.equal(r.approvalEnded, false);
    assert.equal(readFileSync(path.join(t.dir, 'revisions', 'plan-r0001.md'), 'utf8'), before);
    assert.match(readFileSync(path.join(t.dir, 'revisions', 'plan-r0002.md'), 'utf8'), /Added by a person/);
    assert.ok(!existsSync(t.planMd));
    const st = t.s.store.readState(STORY, RUN_A)!;
    assert.equal(st.status, 'draft');
    assert.equal(st.planRevision, 2);
    const a = t.s.store.audit(STORY, RUN_A);
    assert.equal(a.chainValid, true);
    assert.equal(a.entries.at(-1)!.action, 'plan-edited');
    assert.equal(a.entries.at(-1)!.actor, 'alice');
  });

  it('approval writes plan.md from the exact revision and records identity, typed name, time, revision and hash', async () => {
    const t = await planned();
    const r = await t.approve('A. Example');
    assert.equal(r.planRevision, 1);
    const rev1 = readFileSync(path.join(t.dir, 'revisions', 'plan-r0001.md'), 'utf8');
    assert.equal(readFileSync(t.planMd, 'utf8'), rev1);
    assert.equal(r.planSha256, createHash('sha256').update(rev1).digest('hex'));
    const st = t.s.store.readState(STORY, RUN_A)!;
    assert.equal(st.status, 'approved');
    assert.deepEqual({ ...st.approved!, approvedAt: 'x' }, { planRevision: 1, planSha256: r.planSha256, approvedBy: 'alice', acknowledgedName: 'A. Example', approvedAt: 'x' });
    assert.match(st.approved!.approvedAt, /^\d{4}-\d\d-\d\dT/);
    const last = t.s.store.audit(STORY, RUN_A).entries.at(-1)!;
    assert.equal(last.action, 'plan-approved');
    assert.equal(last.actor, 'alice');
    assert.equal((last.details as Record<string, unknown>).acknowledgedName, 'A. Example');
    assert.equal((last.details as Record<string, unknown>).planSha256, r.planSha256);
    assert.equal(t.s.store.audit(STORY, RUN_A).chainValid, true);
  });

  it('the typed name is only an acknowledgement: it must be present, may differ from the identity, and the identity is never taken from it', async () => {
    const t = await planned();
    await rejects(t.approve('   '), 'invalid-input', /Type your name/);
    await rejects(t.approve('x'.repeat(201)), 'invalid-input');
    assert.ok(!existsSync(t.planMd));
    await t.approve('Somebody Else');
    assert.equal(t.s.store.readState(STORY, RUN_A)!.approved!.approvedBy, 'alice');
  });

  it('editing an approved plan ends the approval: plan.md is removed, history is kept, a new draft revision exists', async () => {
    const t = await planned();
    await t.approve();
    const r = await t.edit(`${t.text()}\n- Changed.\n`);
    assert.equal(r.approvalEnded, true);
    assert.ok(!existsSync(t.planMd));
    const st = t.s.store.readState(STORY, RUN_A)!;
    assert.equal(st.status, 'draft');
    assert.equal(st.approved, null);
    assert.equal(st.planRevision, 2);
    assert.deepEqual(t.s.store.revisionNumbers(STORY, RUN_A), [1, 2]);
    const actions = t.s.store.audit(STORY, RUN_A).entries.map((e) => e.action);
    assert.deepEqual(actions, ['plan-requested', 'plan-saved', 'plan-approved', 'plan-edited']);
    // the approval binds the exact revision and hash: re-approving needs the new revision
    await rejects(t.approve('Alice', 1), 'invalid-state', /newest plan is revision 2/);
    await t.approve('Alice', 2);
    assert.match(readFileSync(t.planMd, 'utf8'), /Changed\./);
  });

  it('revoking removes plan.md, returns to draft, records who and when, and needs the typed name', async () => {
    const t = await planned();
    await rejects(t.revoke(), 'invalid-state', /not approved/);
    await t.approve();
    await rejects(t.revoke(' '), 'invalid-input', /Type your name/);
    assert.ok(existsSync(t.planMd));
    await t.revoke('Alice Example');
    assert.ok(!existsSync(t.planMd));
    const st = t.s.store.readState(STORY, RUN_A)!;
    assert.equal(st.status, 'draft');
    assert.equal(st.approved, null);
    assert.equal(st.planRevision, 1);
    const last = t.s.store.audit(STORY, RUN_A).entries.at(-1)!;
    assert.equal(last.action, 'plan-approval-revoked');
    assert.equal(last.actor, 'alice');
    assert.equal((last.details as Record<string, unknown>).planRevision, 1);
    assert.deepEqual(t.s.store.revisionNumbers(STORY, RUN_A), [1]);
  });

  it('every call states the revision it is based on; a stale one is refused and changes nothing', async () => {
    const t = await planned();
    const stale = t.rev();
    await t.edit(`${t.text()}\n- One.\n`);
    await rejects(t.edit('# Plan TC-001 TC-002', stale), 'invalid-state', /changed since you loaded it/);
    await rejects(t.approve('A', 2, stale), 'invalid-state', /changed since you loaded it/);
    assert.ok(!existsSync(t.planMd));
    assert.deepEqual(t.s.store.revisionNumbers(STORY, RUN_A), [1, 2]);
  });

  it('refuses an empty plan, one that drops a planned case, control characters, and credential-like or personal text', async () => {
    const t = await planned();
    await rejects(t.edit('  \n '), 'invalid-input', /empty/);
    await rejects(t.edit('# Plan\nOnly TC-001 here.'), 'invalid-input', /TC-002/);
    await rejects(t.edit(`${t.text()}\u0001`), 'invalid-input', /control/);
    await rejects(t.edit(`${t.text()}\nContact someone@example.com\n`), 'invalid-input', /appears to contain/);
    assert.deepEqual(t.s.store.revisionNumbers(STORY, RUN_A), [1]);
  });

  it('refuses to approve when the approved cases changed after the plan was made', async () => {
    const t = await planned();
    const st = t.s.store.readState(STORY, RUN_A)!;
    t.s.store.writeState({ ...st, cases: st.cases.map((c, i) => (i === 0 ? { ...c, contentHash: 'a'.repeat(64) } : c)) });
    await rejects(t.approve(), 'invalid-state', /changed after this plan was made/);
    assert.ok(!existsSync(t.planMd));
  });

  it('nothing to approve or edit before a plan exists, and nothing while an attempt is running', async () => {
    const t = await planned();
    const st = t.s.store.readState(STORY, RUN_A)!;
    t.s.store.writeState({ ...st, status: 'planning' });
    await rejects(t.edit(t.text()), 'invalid-state', /running/);
    await rejects(t.approve(), 'invalid-state', /Only a draft/);
    t.s.store.writeState({ ...st, status: 'failed', planRevision: null });
    await rejects(t.edit('TC-001 TC-002'), 'invalid-state', /no plan to edit/);
  });

  it('planning again is refused while a plan is approved, and works after the approval is revoked', async () => {
    const t = await planned();
    await t.approve();
    await rejects(Promise.resolve().then(() => t.s.service.preflight(STORY, RUN_A, 'devtest')), 'invalid-state', /Revoke the approval first/);
    await t.revoke();
    assert.doesNotThrow(() => t.s.service.preflight(STORY, RUN_A, 'devtest'));
  });

  it('plan.md and the approval hold no secret, value, path or prompt', async () => {
    const t = await planned();
    await t.approve();
    const all = [readFileSync(t.planMd, 'utf8'), readFileSync(path.join(t.dir, 'state.json'), 'utf8'), readFileSync(path.join(t.dir, 'audit.jsonl'), 'utf8')].join('\n');
    assert.ok(!all.includes(SECRET));
    assert.ok(!all.match(/[A-Za-z]:\\|\/Users\//));
  });
});

// ------------------------------------------------------------------------------------------------ Stage E4: generated Playwright specifications

import { PlaywrightGenerateService, dataEnvName, validateGeneration, urlEnvName, type GenerationContext } from '../execute/generate';
import { PlaywrightGenerationOutput } from '../execute/schema';

describe('Execute workflow E4: generating Playwright specifications from the approved plan', () => {
  const spec = (titles: string[], extra = '') => `import { test, expect } from '@playwright/test';\n\ntest.describe('Registry', () => {\n${titles.map((t) => `  test('${t}', async ({ page }) => {\n    await page.goto(process.env.GK_URL_ORION ?? '');\n    await expect(page.getByRole('link', { name: 'Registry' })).toBeVisible();${extra}\n  });`).join('\n')}\n});\n`;
  const goodOutput = (sha: string, o: Record<string, unknown> = {}) => ({
    schemaVersion: '1.0', storyId: STORY, generationRunId: RUN_A, planRevision: 1, planSha256: sha,
    files: [{ path: 'orion/registry.spec.ts', content: spec(['Scenario 1: opens the registry', 'Scenario 1b: filters the registry']) }, { path: 'orion/extra.spec.ts', content: spec(['Scenario 9: extra check']) }],
    tests: [
      { file: 'orion/registry.spec.ts', name: 'Scenario 1: opens the registry', caseIds: ['TC-001'], dataNames: [] },
      { file: 'orion/registry.spec.ts', name: 'Scenario 1b: filters the registry', caseIds: ['TC-001'], dataNames: [] },
      { file: 'orion/extra.spec.ts', name: 'Scenario 9: extra check', caseIds: [], dataNames: [] },
    ],
    notes: ['TC-002 was not automated.'], ...o,
  });

  /** An approved plan (E2 + E3 through the real services) and a generator service whose session is the `gen` function. */
  async function approvedRun(gen: { next: (req: ClaudeRunRequest, sha: string) => ClaudeRunOutcome | Promise<ClaudeRunOutcome> }) {
    const requests: ClaudeRunRequest[] = [];
    const s = await e2Setup({ run: scripted(outcome(planOf(['TC-001', 'TC-002']))).run });
    assert.equal((await run(s)).status, 'succeeded');
    const rev = s.store.readState(STORY, RUN_A)!.revision;
    const approved = await s.service.approve({ storyId: STORY, runId: RUN_A, expectedRevision: rev, planRevision: 1, typedName: 'Pat', actor: 'alice' });
    const generator = new PlaywrightGenerateService(s.config, s.review, s.workspaces, {
      now: () => new Date('2026-12-13T12:00:00.000Z'), executable: 'unused',
      run: async (req) => { requests.push(req); return gen.next(req, approved.planSha256); },
    });
    const dir = path.join(s.runDir, 'execute');
    const go = (signal?: AbortSignal) => generator.generate({ storyId: STORY, runId: RUN_A, actor: 'alice', progress: s.progress(signal) });
    const genDir = (id: string) => path.join(dir, 'generated', id);
    return { s, generator, requests, go, dir, genDir, sha: approved.planSha256 };
  }
  const gens = (dir: string) => (existsSync(path.join(dir, 'generated')) ? readdirSync(path.join(dir, 'generated')) : []);

  it('gives the run-level planner and generator the project knowledge files, binds their hashes, and refuses approval and generation once a file changed', async () => {
    const sc = scripted(outcome(planOf(['TC-001', 'TC-002'])));
    const s = await e2Setup({ run: sc.run });
    assert.equal((await run(s)).status, 'succeeded');
    const files = [...new Set([...s.config.project.knowledge.execution, ...s.config.project.knowledge.analysis].map((k) => k.path))];
    assert.ok(files.length > 0);
    assert.match(sc.requests[0].prompt, /PROJECT_KNOWLEDGE/);
    for (const f of files) assert.ok(sc.requests[0].prompt.includes(`"source": "${f}"`), f);
    assert.deepEqual(s.store.readState(STORY, RUN_A)!.knowledge!.files.map((f) => f.source), files);
    const k0 = s.config.project.knowledge.execution[0];
    const changed = { ...s.config, project: { ...s.config.project, knowledge: { ...s.config.project.knowledge, execution: [{ ...k0, sha256: 'f'.repeat(64) }, ...s.config.project.knowledge.execution.slice(1)] } } };
    const approve = (svc: PlaywrightPlanService) => svc.approve({ storyId: STORY, runId: RUN_A, expectedRevision: s.store.readState(STORY, RUN_A)!.revision, planRevision: 1, typedName: 'Pat', actor: 'alice' });
    await assert.rejects(approve(new PlaywrightPlanService(changed, s.review, s.workspaces)), (e) => e instanceof ExecuteError && e.message.includes('Project knowledge changed') && e.message.includes(k0.path));
    await approve(s.service);
    assert.equal(new PlaywrightGenerateService(s.config, s.review, s.workspaces).preflight(STORY, RUN_A).state.status, 'approved');
    assert.throws(() => new PlaywrightGenerateService(changed, s.review, s.workspaces).preflight(STORY, RUN_A), (e) => e instanceof ExecuteError && /Project knowledge changed/.test(e.message));
  });

  it('binds the Review answers that apply to the planned cases: planner and generator receive them, and a change refuses approval and generation', async () => {
    const sc = scripted(outcome(planOf(['TC-001', 'TC-002'])));
    const s = await e2Setup({ run: sc.run });
    const gapId = s.review.view(STORY, RUN_A).gaps.find((g) => g.affectedCaseIds.length === 0 || g.affectedCaseIds.includes('TC-001'))!.gapId;
    const answer = (text: string) => s.review.answerGap(STORY, RUN_A, { actor: ACTOR, expectedRevision: s.review.view(STORY, RUN_A).gapsRevision, gapId, answer: text });
    await answer('Confirmed by the owner.');
    assert.equal((await run(s)).status, 'succeeded');
    assert.ok(sc.requests[0].prompt.includes('Confirmed by the owner.'), 'the planner receives the answer');
    const st = s.store.readState(STORY, RUN_A)!;
    assert.deepEqual(st.clarifications!.items.map((i) => i.gapId), [gapId], 'the plan binds the digest, never the text');
    assert.ok(!JSON.stringify(st).includes('Confirmed by the owner.'));
    const approve = () => s.service.approve({ storyId: STORY, runId: RUN_A, expectedRevision: s.store.readState(STORY, RUN_A)!.revision, planRevision: 1, typedName: 'Pat', actor: 'alice' });
    await answer('Changed by the owner.');
    await assert.rejects(approve(), (e) => e instanceof ExecuteError && e.code === 'invalid-state' && e.message.includes(gapId));
    await answer('Confirmed by the owner.');
    const approved = await approve();
    const genRequests: ClaudeRunRequest[] = [];
    const generator = new PlaywrightGenerateService(s.config, s.review, s.workspaces, { now: () => new Date('2026-12-13T12:00:00.000Z'), executable: 'unused', run: async (req) => { genRequests.push(req); return outcome(goodOutput(approved.planSha256)); } });
    assert.equal((await generator.generate({ storyId: STORY, runId: RUN_A, actor: 'alice', progress: s.progress() })).status, 'succeeded');
    assert.ok(genRequests[0].prompt.includes('Confirmed by the owner.'), 'the generator receives the same answer');
    await answer('Changed by the owner.');
    assert.throws(() => generator.preflight(STORY, RUN_A), (e) => e instanceof ExecuteError && /Review answers changed/.test(e.message), 'generation and every run (which checks the same) are refused');
  });

  it('stores a verified generation with its files and the validated one-to-many mapping, and runs nothing', async () => {
    const t = await approvedRun({ next: (_r, sha) => outcome(goodOutput(sha)) });
    const browserCallsBefore = t.s.browser.calls.length;
    const lifeBefore = JSON.stringify(t.s.browser.life);
    const r = await t.go();
    assert.equal(r.status, 'succeeded', JSON.stringify(r));
    assert.equal(r.generationId, 'G001');
    assert.deepEqual(gens(t.dir), ['G001']);
    assert.deepEqual(readdirSync(t.genDir('G001')).sort(), ['manifest.json', 'orion']);
    const { manifest, problem } = t.s.store.readGeneration(STORY, RUN_A, 'G001');
    assert.equal(problem, null);
    const m = manifest!;
    assert.equal(m.plan.revision, 1);
    assert.equal(m.plan.sha256, t.sha);
    assert.deepEqual(m.cases.map((c) => c.localCaseId), ['TC-001', 'TC-002']);
    assert.deepEqual(m.tests.map((x) => [x.testId, x.file, x.caseIds, x.declared]), [
      ['T001', 'orion/registry.spec.ts', ['TC-001'], true], ['T002', 'orion/registry.spec.ts', ['TC-001'], true], ['T003', 'orion/extra.spec.ts', [], true],
    ]);
    assert.deepEqual(m.mapping.mapped, [{ localCaseId: 'TC-001', title: m.mapping.mapped[0].title, testIds: ['T001', 'T002'] }], 'one case, two tests');
    assert.deepEqual(m.mapping.unmappedCases.map((c) => c.localCaseId), ['TC-002'], 'a case with no test is reported, never covered');
    assert.deepEqual(m.mapping.unmappedTests, ['T003'], 'a test with no approved case is reported');
    assert.ok(m.mapping.mapped[0].title.length > 0 && m.mapping.mapped[0].title !== 'Scenario 1: opens the registry', 'titles come from the approved cases');
    for (const f of m.files) assert.equal(createHash('sha256').update(readFileSync(path.join(t.genDir('G001'), ...f.path.split('/')))).digest('hex'), f.sha256);
    const st = t.s.store.readState(STORY, RUN_A)!;
    assert.equal(st.latestGeneration, 'G001');
    assert.equal(st.status, 'approved', 'the approval is untouched');
    const audit = t.s.store.audit(STORY, RUN_A);
    assert.equal(audit.chainValid, true);
    assert.deepEqual(audit.entries.slice(-2).map((e) => e.action), ['generation-requested', 'generation-saved']);
    // the session: tool-less, a fresh PlaywrightGeneration descriptor, the approved plan in the prompt, no value or secret
    const req = t.requests[0];
    assert.equal(req.toolProfile, 'none');
    assert.equal(req.session?.stage, 'PlaywrightGeneration');
    assert.match(req.prompt, /APPROVED_PLAN/);
    assert.ok(!req.prompt.includes(SECRET) && !req.prompt.includes(IDENT));
    assert.deepEqual(t.s.stages.filter((x) => x.startsWith('Playwright generate')).map((x) => /generate (\d)\/5/.exec(x)![1]), ['1', '2', '3', '4', '5']);
    // nothing was copied into the repository's Playwright folders or executed
    assert.ok(!existsSync(path.join(t.s.config.repoRoot, 'src', 'features', 'orion', 'registry.spec.ts')));
    assert.ok(!existsSync(path.join(t.s.config.repoRoot, 'tests')));
    assert.equal(t.s.browser.calls.length, browserCallsBefore, 'generation makes no browser call');
    assert.equal(JSON.stringify(t.s.browser.life), lifeBefore, 'and starts no browser server or profile lock');
  });

  it('keeps earlier generations: a second generation is G002 and G001 is byte-for-byte unchanged', async () => {
    const t = await approvedRun({ next: (_r, sha) => outcome(goodOutput(sha)) });
    await t.go();
    const before = readFileSync(path.join(t.genDir('G001'), 'manifest.json'), 'utf8');
    const r2 = await t.go();
    assert.equal(r2.generationId, 'G002');
    assert.deepEqual(gens(t.dir), ['G001', 'G002']);
    assert.equal(readFileSync(path.join(t.genDir('G001'), 'manifest.json'), 'utf8'), before);
    assert.equal(t.s.store.readState(STORY, RUN_A)!.latestGeneration, 'G002');
    assert.equal(t.s.store.readGeneration(STORY, RUN_A, 'G001').problem, null);
  });

  it('verifies the plan hash and the case hashes first, and starts no session when they differ', async () => {
    const t = await approvedRun({ next: (_r, sha) => outcome(goodOutput(sha)) });
    // plan.md changed after approval
    const md = path.join(t.dir, 'plan.md');
    const original = readFileSync(md, 'utf8');
    writeFileSync(md, `${original}\n- tampered\n`);
    await assert.rejects(Promise.resolve().then(() => t.generator.preflight(STORY, RUN_A)), (e) => e instanceof ExecuteError && /does not match the approved plan hash/.test(e.message));
    await assert.rejects(t.go(), (e) => e instanceof ExecuteError);
    writeFileSync(md, original);
    // an approved case changed
    const st = t.s.store.readState(STORY, RUN_A)!;
    t.s.store.writeState({ ...st, cases: st.cases.map((c, i) => (i === 0 ? { ...c, contentHash: 'b'.repeat(64) } : c)) });
    await assert.rejects(Promise.resolve().then(() => t.generator.preflight(STORY, RUN_A)), (e) => e instanceof ExecuteError && /approved test cases changed/.test(e.message));
    t.s.store.writeState(st);
    // not approved
    await t.s.service.revoke({ storyId: STORY, runId: RUN_A, expectedRevision: st.revision, typedName: 'Pat', actor: 'alice' });
    await assert.rejects(Promise.resolve().then(() => t.generator.preflight(STORY, RUN_A)), (e) => e instanceof ExecuteError && /approved plan/.test(e.message));
    assert.equal(t.requests.length, 0, 'no session started');
    assert.deepEqual(gens(t.dir), []);
  });

  it('refuses output with an unknown case, a file it did not return, or a bad mapping, and leaves nothing behind', async () => {
    const bads: Array<[string, (sha: string) => unknown, RegExp]> = [
      ['an unknown case ID', (sha) => goodOutput(sha, { tests: [{ file: 'orion/registry.spec.ts', name: 'Scenario 1: opens the registry', caseIds: ['TC-009'], dataNames: [] }] }), /TC-009, which is not an approved case/],
      ['a file not returned', (sha) => goodOutput(sha, { tests: [{ file: 'orion/missing.spec.ts', name: 'x', caseIds: ['TC-001'], dataNames: [] }] }), /which was not returned/],
      ['a title not in the file', (sha) => goodOutput(sha, { tests: [{ file: 'orion/registry.spec.ts', name: 'Not a title', caseIds: ['TC-001'], dataNames: [] }] }), /is not a test title/],
      ['no test covering any case', (sha) => goodOutput(sha, { tests: [{ file: 'orion/registry.spec.ts', name: 'Scenario 1: opens the registry', caseIds: [], dataNames: [] }] }), /no generated test covers an approved case/],
      ['another plan hash', () => goodOutput('c'.repeat(64)), /not the approved plan hash/],
      ['a path outside the folder', (sha) => goodOutput(sha, { files: [{ path: '../escape.spec.ts', content: spec(['t']) }] }), /not an allowed spec path/],
      ['a malformed structure', () => ({ nonsense: true }), /does not match the required structure/],
    ];
    for (const [label, make, re] of bads) {
      const t = await approvedRun({ next: (_r, sha) => outcome(make(sha)) });
      const before = JSON.stringify(t.s.store.readState(STORY, RUN_A));
      const r = await t.go();
      assert.equal(r.status, 'failed', label);
      assert.equal(r.generationId, null, label);
      assert.match([r.failure?.message, ...r.issues].join(' | '), re, label);
      assert.deepEqual(gens(t.dir), [], `${label}: no generation folder and no staging folder`);
      assert.equal(JSON.stringify(t.s.store.readState(STORY, RUN_A)), before, `${label}: the state is unchanged`);
      assert.equal(t.s.store.audit(STORY, RUN_A).entries.at(-1)!.action, 'generation-failed', label);
      assert.equal(t.s.store.audit(STORY, RUN_A).chainValid, true);
    }
  });

  it('never infers a mapping from a file name or a title: such a test stays unmapped, and an undeclared test is kept as unmapped', async () => {
    const t = await approvedRun({ next: (_r, sha) => outcome(goodOutput(sha, {
      files: [{ path: 'orion/tc-002.spec.ts', content: spec(['TC-002: looks like case two', 'Scenario 3: forgotten by the generator']) }, { path: 'orion/registry.spec.ts', content: spec(['Scenario 1: opens the registry']) }],
      tests: [{ file: 'orion/tc-002.spec.ts', name: 'TC-002: looks like case two', caseIds: [], dataNames: [] }, { file: 'orion/registry.spec.ts', name: 'Scenario 1: opens the registry', caseIds: ['TC-001'], dataNames: [] }],
    })) });
    assert.equal((await t.go()).status, 'succeeded');
    const m = t.s.store.readGeneration(STORY, RUN_A, 'G001').manifest!;
    assert.deepEqual(m.mapping.unmappedCases.map((c) => c.localCaseId), ['TC-002']);
    assert.deepEqual(m.tests.map((x) => [x.name, x.caseIds, x.declared]), [['TC-002: looks like case two', [], true], ['Scenario 3: forgotten by the generator', [], false], ['Scenario 1: opens the registry', ['TC-001'], true]]);
    assert.deepEqual(m.mapping.unmappedTests, ['T001', 'T002']);
  });

  it('a plan changed while generating is refused and stores nothing', async () => {
    let t!: Awaited<ReturnType<typeof approvedRun>>;
    t = await approvedRun({ next: async (_r, sha) => {
      const st = t.s.store.readState(STORY, RUN_A)!;
      await t.s.service.saveEdit({ storyId: STORY, runId: RUN_A, expectedRevision: st.revision, markdown: `${readFileSync(path.join(t.dir, 'plan.md'), 'utf8')}\n- edited during generation\n`, actor: 'bob' });
      return outcome(goodOutput(sha));
    } });
    const r = await t.go();
    assert.equal(r.status, 'failed');
    assert.equal(r.failure?.kind, 'stale');
    assert.deepEqual(gens(t.dir), []);
  });

  it('cancellation and a failed session store nothing', async () => {
    const ac = new AbortController();
    const c = await approvedRun({ next: (_r, sha) => { ac.abort(); return outcome(goodOutput(sha)); } });
    const r = await c.go(ac.signal);
    assert.equal(r.status, 'cancelled');
    assert.deepEqual(gens(c.dir), []);
    const f = await approvedRun({ next: () => ({ ...outcome({}), ok: false, failure: { kind: 'timeout', message: 'timed out' } }) as ClaudeRunOutcome });
    const r2 = await f.go();
    assert.equal(r2.status, 'failed');
    assert.equal(r2.failure?.kind, 'session');
    assert.deepEqual(gens(f.dir), []);
  });

  it('an error while writing leaves no partial generation, and a damaged or extended generation is reported, never repaired', async () => {
    const t = await approvedRun({ next: (_r, sha) => outcome(goodOutput(sha)) });
    const manifest = (await (async () => { await t.go(); return t.s.store.readGeneration(STORY, RUN_A, 'G001').manifest!; })());
    // a write that fails half way: two files with the same path
    assert.throws(() => t.s.store.commitGeneration(STORY, RUN_A, 'G002', [{ path: 'a.spec.ts', content: 'x' }, { path: 'a.spec.ts', content: 'y' }], { ...manifest, generationId: 'G002' }));
    assert.deepEqual(gens(t.dir), ['G001'], 'no G002 and no staging folder');
    assert.throws(() => t.s.store.commitGeneration(STORY, RUN_A, 'G001', [{ path: 'a.spec.ts', content: 'x' }], manifest), /already exists/);
    // tampering is reported
    const file = path.join(t.genDir('G001'), 'orion', 'registry.spec.ts');
    const original = readFileSync(file, 'utf8');
    writeFileSync(file, `${original}// changed\n`);
    assert.match(t.s.store.readGeneration(STORY, RUN_A, 'G001').problem ?? '', /does not match its recorded hash/);
    assert.equal(readFileSync(file, 'utf8'), `${original}// changed\n`, 'not repaired');
    writeFileSync(file, original);
    writeFileSync(path.join(t.genDir('G001'), 'extra.txt'), 'x');
    assert.match(t.s.store.readGeneration(STORY, RUN_A, 'G001').problem ?? '', /does not list/);
  });

  it('clears a staging folder left by a stopped process before the next generation', async () => {
    const t = await approvedRun({ next: (_r, sha) => outcome(goodOutput(sha)) });
    mkdirSync(path.join(t.dir, 'generated', '.staging-dead'), { recursive: true });
    writeFileSync(path.join(t.dir, 'generated', '.staging-dead', 'orphan.spec.ts'), 'x');
    assert.deepEqual(t.s.store.generationIds(STORY, RUN_A), [], 'a staging folder is not a generation');
    assert.equal((await t.go()).generationId, 'G001');
    assert.deepEqual(gens(t.dir), ['G001']);
  });
});

describe('Execute workflow E4: validation of the generated files', () => {
  const ctx = (o: Partial<GenerationContext> = {}): GenerationContext => ({
    storyId: STORY, runId: RUN_A, planRevision: 1, planSha256: 'a'.repeat(64), cases: [{ localCaseId: 'TC-001', title: 'One' }, { localCaseId: 'TC-002', title: 'Two' }],
    dataNames: ['Existing VCC ID'], extraEnvNames: [dataEnvName('Existing VCC ID'), urlEnvName('orion')], generationDir: path.join(process.cwd(), 'g', 'G001'),
    allowedImports: [path.join(process.cwd(), 'src', 'pages', 'orion', 'LoginPage')], ...o,
  });
  const out = (content: string, o: Record<string, unknown> = {}) => PlaywrightGenerationOutput.parse({
    schemaVersion: '1.0', storyId: STORY, generationRunId: RUN_A, planRevision: 1, planSha256: 'a'.repeat(64), notes: [],
    files: [{ path: 'orion/a.spec.ts', content }], tests: [{ file: 'orion/a.spec.ts', name: 'Scenario 1: ok', caseIds: ['TC-001'], dataNames: [] }], ...o,
  });
  const body = (inner: string, head = "import { test, expect } from '@playwright/test';") => `${head}\ntest('Scenario 1: ok', async ({ page }) => {\n${inner}\n});\n`;
  const issuesOf = (content: string, o?: Record<string, unknown>, c?: Partial<GenerationContext>) => validateGeneration(out(content, o), ctx(c)).issues.join(' | ');

  it('accepts a spec that reads data and addresses from the named variables and imports an existing Page Object', () => {
    const login = body("  await page.goto(process.env.GK_URL_ORION ?? '');\n  const id = process.env.GK_TESTDATA_EXISTING_VCC_ID ?? '';\n  expect(id).not.toBe('');\n  new LoginPage(page);", "import { test, expect } from '@playwright/test';\nimport { LoginPage } from '../../src/pages/orion/LoginPage';");
    assert.deepEqual(validateGeneration(out(login), ctx({ generationDir: path.join(process.cwd(), 'g') })).issues, []);
  });

  it('names the environment variables deterministically', () => {
    assert.equal(dataEnvName('Existing VCC ID'), 'GK_TESTDATA_EXISTING_VCC_ID');
    assert.equal(dataEnvName('  login id  '), 'GK_TESTDATA_LOGIN_ID');
    assert.equal(urlEnvName('orion'), 'GK_URL_ORION');
  });

  it('refuses credentials, URLs, unknown environment variables, other imports, disabled tests and dynamic code', () => {
    const cases: Array<[string, string, RegExp]> = [
      ['a URL', body("  await page.goto('https://devtest.example.com/orion');"), /contains a URL/],
      ['an unknown variable', body('  const x = process.env.SECRET_TOKEN;'), /environment variable SECRET_TOKEN is not allowed/],
      ['the whole environment', body('  const e = { ...process.env };'), /process may only be used|read by name/],
      ['another package', body('  expect(1).toBe(1);', "import { test, expect } from '@playwright/test';\nimport fs from 'fs';"), /import of "fs" is not allowed/],
      ['a file that is not a Page Object', body('  expect(1).toBe(1);', "import { test, expect } from '@playwright/test';\nimport { x } from '../../src/secret';"), /not an existing Page Object/],
      ['require', body("  const x = require('fs');"), /dynamic loading/],
      ['test.skip', `import { test } from '@playwright/test';\ntest.skip('Scenario 1: ok', async () => {});\ntest('Scenario 1: ok', async () => {});\n`, /only, skip, fixme and fail are not allowed/],
      ['a fixed wait', body('  await page.waitForTimeout(500);'), /fixed waits/],
      ['eval', body('  eval("1");'), /dynamic code/],
      ['a credential', body("  const password = 'hunter2hunter2';"), /appears to contain/],
      ['an e-mail address', body("  const who = 'someone@example.com';"), /appears to contain/],
      ['a template literal title', `import { test } from '@playwright/test';\ntest(\`Scenario \${1}: ok\`, async () => {});\n`, /plain string literal/],
      ['no test at all', "import { test } from '@playwright/test';\n", /contains no test/],
    ];
    for (const [label, content, re] of cases) assert.match(issuesOf(content), re, label);
  });

  it('refuses duplicate files and titles, a bad data name, and too many characters', () => {
    const dup = out(body('  expect(1).toBe(1);'), { files: [{ path: 'orion/a.spec.ts', content: body('  expect(1).toBe(1);') }, { path: 'ORION/a.spec.ts'.toLowerCase(), content: body('  expect(1).toBe(1);') }] });
    assert.match(validateGeneration(dup, ctx()).issues.join(' | '), /more than once/);
    assert.match(issuesOf(body('  expect(1).toBe(1);'), { tests: [{ file: 'orion/a.spec.ts', name: 'Scenario 1: ok', caseIds: ['TC-001'], dataNames: ['Nope'] }] }), /not a data item/);
    assert.match(issuesOf(body('  expect(1).toBe(1);'), { tests: [{ file: 'orion/a.spec.ts', name: 'Scenario 1: ok', caseIds: ['TC-001', 'TC-001'], dataNames: [] }] }), /more than once/);
  });

  it('issues name identifiers and labels, never file content or values', () => {
    const issues = issuesOf(body("  const password = 'hunter2hunter2';"));
    assert.ok(!issues.includes('hunter2'));
  });
});

// ------------------------------------------------------------------------------------------------ Stage E5: Playwright execution

import { PlaywrightRunService, scrubber, walkReport } from '../execute/run';
import { prepareWorkspace } from '../execute/workspace';
import { buildPlaywrightTestEnv, ChildEnvError } from '../runtime/childEnv';
import type { RunProcessOptions, RunProcessResult } from '../runtime/process';
import { spawnSync } from 'node:child_process';

describe('Execute workflow E5: running a stored generation with Playwright', () => {
  const PNG1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
  const T_A = 'Scenario 1: opens the registry with data';
  const T_B = 'Scenario 1b: filters the registry';
  const T_C = 'Scenario 9: extra check';
  const specA = `import { test, expect } from '@playwright/test';\n\ntest.describe('Registry', () => {\n  test('${T_A}', async ({ page }) => {\n    await page.goto(process.env.GK_URL_ORION ?? '');\n    const id = process.env.GK_TESTDATA_EXISTING_VCC_ID ?? '';\n    const pw = process.env.GK_TESTDATA_LOGIN_PASSWORD ?? '';\n    expect(id.length + pw.length).toBeGreaterThan(0);\n  });\n  test('${T_B}', async ({ page }) => {\n    await expect(page.getByRole('link', { name: 'Registry' })).toBeVisible();\n  });\n});\n`;
  const specB = `import { test } from '@playwright/test';\n\ntest('${T_C}', async ({ page }) => {\n  await page.goto(process.env.GK_URL_ORION ?? '');\n});\n`;
  const genOutput = (sha: string) => ({
    schemaVersion: '1.0', storyId: STORY, generationRunId: RUN_A, planRevision: 1, planSha256: sha,
    files: [{ path: 'orion/registry.spec.ts', content: specA }, { path: 'orion/extra.spec.ts', content: specB }],
    tests: [
      { file: 'orion/registry.spec.ts', name: T_A, caseIds: ['TC-001'], dataNames: ['Existing VCC ID', 'Login password'] },
      { file: 'orion/registry.spec.ts', name: T_B, caseIds: ['TC-001'], dataNames: [] },
      { file: 'orion/extra.spec.ts', name: T_C, caseIds: [], dataNames: [] },
    ],
    notes: [],
  });

  interface Runner { calls: RunProcessOptions[]; statuses: Record<string, 'passed' | 'failed' | 'timedOut' | 'skipped'>; errors: Record<string, string>; noReport?: boolean; result?: Partial<RunProcessResult>; onRun?: (o: RunProcessOptions) => void; passiveHosts?: Record<string, string[]> }

  async function runSetup(o: { supply?: boolean; runner?: Partial<Runner>; signIn?: SignInMode } = {}) {
    const s = await e2Setup({ run: scripted(outcome(planOf(['TC-001', 'TC-002']))).run, ...(o.signIn ? { signIn: o.signIn } : {}) });
    const idOf = (name: string) => s.review.view(STORY, RUN_A).testData.find((d) => d.name === name)!.dataId;
    if (o.supply !== false) {
      await s.review.supplyTestData(STORY, RUN_A, { actor: ACTOR, expectedRevision: 0, dataId: idOf('Existing VCC ID'), value: IDENT, applyToAll: true });
      await s.review.supplyTestData(STORY, RUN_A, { actor: ACTOR, expectedRevision: 1, dataId: idOf('Login password'), value: SECRET, applyToAll: true });
    }
    assert.equal((await run(s)).status, 'succeeded');
    const rev = s.store.readState(STORY, RUN_A)!.revision;
    const approved = await s.service.approve({ storyId: STORY, runId: RUN_A, expectedRevision: rev, planRevision: 1, typedName: 'Pat', actor: 'alice' });
    const generator = new PlaywrightGenerateService(s.config, s.review, s.workspaces, { now: () => new Date('2026-12-13T12:00:00.000Z'), executable: 'unused', run: async () => outcome(genOutput(approved.planSha256)) });
    const g = await generator.generate({ storyId: STORY, runId: RUN_A, actor: 'alice', progress: s.progress() });
    assert.equal(g.status, 'succeeded', JSON.stringify(g));
    const r: Runner = { calls: [], statuses: { [T_A]: 'passed', [T_B]: 'passed', [T_C]: 'passed' }, errors: {}, ...(o.runner ?? {}) };
    const fake = async (opts: RunProcessOptions): Promise<RunProcessResult> => {
      r.calls.push(opts);
      r.onRun?.(opts);
      const out = path.join(opts.cwd, 'out');
      mkdirSync(out, { recursive: true });
      const defs = [{ file: 'orion/registry.spec.ts', title: T_A }, { file: 'orion/registry.spec.ts', title: T_B }, { file: 'orion/extra.spec.ts', title: T_C }];
      const blockedKeys: string[] = JSON.parse(opts.env.GK_BLOCKED_TESTS ?? '[]');
      const specs = defs.filter((d) => !blockedKeys.includes(`${d.file}::${d.title}`)).map((d, i) => {
        const status = r.statuses[d.title];
        const attachments: Array<{ name: string; path: string }> = [];
        for (const kind of status === 'failed' || status === 'timedOut' ? ['final', 'failure'] : ['final']) { const f = path.join(out, `x${i}-${kind}.png`); writeFileSync(f, PNG1); attachments.push({ name: `gk-${kind}`, path: f }); }
        return { title: d.title, file: d.file, tests: [{ annotations: [...(r.passiveHosts?.[d.title] ?? []).map((h) => ({ type: 'gk-passive-host', description: h })), ...(status === 'failed' ? [{ type: 'gk-blocked-host', description: 'evil.example.net' }] : [])], results: [{ status, duration: 25, errors: r.errors[d.title] ? [{ message: r.errors[d.title] }] : [], attachments }] }] };
      });
      if (!r.noReport) writeFileSync(opts.env.GK_REPORT_FILE ?? '', JSON.stringify({ suites: [{ title: 'x', file: 'x', specs: [], suites: [{ title: 'orion', file: 'orion/registry.spec.ts', specs, suites: [] }] }] }));
      return { exitCode: 1, signal: null, stdout: r.result?.stdout ?? 'done', stderr: r.result?.stderr ?? '', timedOut: false, aborted: null, durationMs: 90, spawnError: null, ...(r.result ?? {}) };
    };
    let clock = Date.parse('2026-12-13T13:00:00.000Z');
    const runner = new PlaywrightRunService(s.config, s.review, s.workspaces, { now: () => new Date(clock), sleep: async (ms: number) => { clock += ms; await new Promise((r) => setImmediate(r)); }, ...s.browser.deps, browserConfig: () => s.bcfg, runner: fake, playwrightCli: () => 'fake-cli.js', testTimeoutMs: 5000 });
    const go = (signal?: AbortSignal, o2: { typedName?: string; ack?: boolean; generationId?: string } = {}) => runner.run({ storyId: STORY, runId: RUN_A, generationId: o2.generationId ?? 'G001', typedName: o2.typedName ?? 'Pat Example', acknowledgeWrites: o2.ack ?? true, actor: 'alice', progress: s.progress(signal) });
    const xDir = (id = 'X001') => path.join(s.runDir, 'execute', 'runs', id);
    return { s, runner, go, r, xDir, approved };
  }
  const allFiles = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? allFiles(path.join(dir, e.name)) : [path.join(dir, e.name)])) : []);

  it('runs the stored generation: verified inputs, isolated workspace, data only in the runner environment, results derived per case', async () => {
    const t = await runSetup({ runner: { statuses: { [T_A]: 'passed', [T_B]: 'failed', [T_C]: 'passed' }, errors: { [T_B]: `expect(locator).toBeVisible() failed while the page showed ${SECRET} and someone@example.com` } } });
    const r = await t.go();
    assert.equal(r.status, 'completed', JSON.stringify(r));
    assert.equal(r.executionRunId, 'X001');
    const rec = t.s.store.readRunRecord(STORY, RUN_A, 'X001')!;
    assert.equal(rec.status, 'completed');
    assert.equal(rec.generationId, 'G001');
    assert.equal(rec.startedBy, 'alice');
    assert.equal(rec.acknowledgedName, 'Pat Example');
    assert.equal(rec.acknowledgedWrites, true);
    assert.deepEqual(rec.stages.map((x) => x.step), [1, 2, 3, 4, 5, 6, 7]);
    assert.deepEqual(rec.data, [{ name: 'Existing VCC ID', state: 'supplied' }, { name: 'Login password', state: 'supplied' }]);
    assert.equal(rec.signIn?.required, false);
    // results: write-once, hash in the run record, per test and per case, derived from the manifest mapping only
    const { results, problem } = t.s.store.readResults(STORY, RUN_A, 'X001');
    assert.equal(problem, null);
    assert.deepEqual(results!.tests.map((x) => [x.testId, x.status]), [['T001', 'passed'], ['T002', 'failed'], ['T003', 'passed']]);
    assert.deepEqual(results!.cases.map((c) => [c.localCaseId, c.outcome]), [['TC-001', 'Failed'], ['TC-002', 'NoGeneratedTest']], 'a case with no generated test is never a pass');
    assert.deepEqual(results!.totals, { tests: 3, passed: 2, failed: 1, blocked: 0, other: 0 });
    assert.deepEqual(results!.tests[1].blockedHosts, ['evil.example.net']);
    assert.equal(rec.resultsSha256, createHash('sha256').update(readFileSync(path.join(t.xDir(), 'results.json'), 'utf8')).digest('hex'));
    // evidence copied from the workspace output, verified PNGs
    assert.deepEqual(results!.tests[1].evidence.map((e) => e.file), ['T002-final.png', 'T002-failure.png']);
    assert.ok(existsSync(path.join(t.xDir(), 'evidence', 'T002-failure.png')));
    // the runner: one process, no shell, the Playwright CLI, the isolated workspace as cwd
    assert.equal(t.r.calls.length, 1);
    const call = t.r.calls[0];
    assert.deepEqual(call.args, ['fake-cli.js', 'test', '--config', 'playwright.config.ts']);
    assert.equal(call.cwd, path.join(t.xDir(), 'workspace'));
    // its environment: data and addresses by name, control variables, nothing else; no credential of the parent
    assert.equal(call.env.GK_TESTDATA_EXISTING_VCC_ID, IDENT);
    assert.equal(call.env.GK_TESTDATA_LOGIN_PASSWORD, SECRET);
    assert.equal(call.env.GK_URL_ORION, ORION);
    assert.ok(call.env.GK_PROFILE_DIR && JSON.parse(call.env.GK_ALLOWED_HOSTS ?? '[]').includes('devtest.example.com'));
    assert.ok(!('ADO_PAT' in call.env) && !('SM1_AUTHORIZED_REVIEWERS' in call.env) && !('PASSWORD' in call.env) && !('SSO_EMAIL' in call.env));
    // the sign-in browser was released before the tests, and everything is released at the end
    assert.deepEqual(t.s.browser.life, { locked: 2, unlocked: 2, started: 2, stopped: 2, closed: 2 }, 'the planner run and this run each took and released everything');
    // no value, secret, e-mail or absolute path in anything stored under the run
    for (const f of allFiles(t.xDir()).filter((x) => !x.endsWith('.png'))) {
      const text = readFileSync(f, 'utf8');
      assert.ok(!text.includes(SECRET) && !text.includes(IDENT), `${path.basename(f)} holds a supplied value`);
      assert.ok(!text.includes('someone@example.com'), `${path.basename(f)} holds an e-mail address`);
    }
    assert.match(results!.tests[1].error ?? '', /<data>/, 'the supplied value was replaced');
    assert.ok(!existsSync(path.join(t.xDir(), 'workspace', 'out')) && !existsSync(path.join(t.xDir(), 'workspace', 'report.json')), 'raw output removed once harvested');
    // state and audit
    assert.equal(t.s.store.readState(STORY, RUN_A)!.latestRun, 'X001');
    assert.equal(t.s.store.readState(STORY, RUN_A)!.status, 'approved');
    const audit = t.s.store.audit(STORY, RUN_A);
    assert.equal(audit.chainValid, true);
    assert.deepEqual(audit.entries.slice(-2).map((e) => e.action), ['run-requested', 'run-completed']);
    // generation untouched
    assert.equal(t.s.store.readGeneration(STORY, RUN_A, 'G001').problem, null);
  });

  it('the workspace holds the specs byte for byte except their imports, the shim and config, and nothing outside it is written', async () => {
    const t = await runSetup();
    await t.go();
    const ws = path.join(t.xDir(), 'workspace');
    assert.deepEqual(readdirSync(ws).sort(), ['gk-test.ts', 'playwright.config.ts', 'specs']);
    const copy = readFileSync(path.join(ws, 'specs', 'orion', 'registry.spec.ts'), 'utf8');
    assert.equal(copy, specA.replace("'@playwright/test'", "'../../gk-test'"));
    assert.match(readFileSync(path.join(ws, 'gk-test.ts'), 'utf8'), /launchPersistentContext\(profileDir, \{ channel: 'msedge'/);
    assert.match(readFileSync(path.join(ws, 'playwright.config.ts'), 'utf8'), /workers: 1,\n  retries: 0,/);
    assert.ok(!readFileSync(path.join(ws, 'gk-test.ts'), 'utf8').match(/https?:\/\//), 'the shim holds no URL');
    // nothing was copied into the repository's Playwright folders
    assert.ok(!existsSync(path.join(t.s.config.repoRoot, 'src', 'features', 'orion', 'registry.spec.ts')));
  });

  it('blocks tests whose data is not supplied, runs the rest, and starts nothing when none can run', async () => {
    const t = await runSetup({ supply: false });
    const r = await t.go();
    assert.equal(r.status, 'completed');
    const { results } = t.s.store.readResults(STORY, RUN_A, 'X001');
    assert.deepEqual(results!.tests.map((x) => [x.testId, x.status]), [['T001', 'blocked'], ['T002', 'passed'], ['T003', 'passed']]);
    assert.match(results!.tests[0].blockedReason ?? '', /test data not available: Existing VCC ID, Login password/);
    assert.equal(results!.cases[0].outcome, 'Blocked');
    assert.deepEqual(JSON.parse(t.r.calls[0].env.GK_BLOCKED_TESTS ?? '[]'), [`orion/registry.spec.ts::${T_A}`]);
    assert.ok(!('GK_TESTDATA_LOGIN_PASSWORD' in t.r.calls[0].env));
    assert.deepEqual(t.s.store.readRunRecord(STORY, RUN_A, 'X001')!.data.map((d) => d.state), ['missing', 'missing']);
  });

  it('a failed or missing report is a failed run with no results, never "all passed"', async () => {
    const t = await runSetup({ runner: { noReport: true } });
    const r = await t.go();
    assert.equal(r.status, 'failed');
    assert.equal(r.failure?.kind, 'report');
    assert.ok(!existsSync(path.join(t.xDir(), 'results.json')));
    assert.equal(t.s.store.readRunRecord(STORY, RUN_A, 'X001')!.status, 'failed');
    assert.equal(t.s.store.audit(STORY, RUN_A).entries.at(-1)!.action, 'run-failed');
    const timeout = await runSetup({ runner: { result: { timedOut: true } } });
    assert.equal((await timeout.go()).failure?.kind, 'timeout');
    const spawn = await runSetup({ runner: { result: { spawnError: 'ENOENT' } } });
    assert.equal((await spawn.go()).failure?.kind, 'runner');
  });

  it('cancellation and a sign-in that is not completed release everything and store no results', async () => {
    const ac = new AbortController();
    const t = await runSetup({ runner: { onRun: () => ac.abort(), result: { aborted: 'cancelled by the user' } } });
    const before = JSON.stringify(t.s.browser.life);
    const r = await t.go(ac.signal);
    assert.equal(r.status, 'cancelled');
    assert.ok(!existsSync(path.join(t.xDir(), 'results.json')));
    const life = t.s.browser.life;
    assert.equal(life.locked - JSON.parse(before).locked, life.unlocked - JSON.parse(before).unlocked);
    assert.equal(t.s.store.readRunRecord(STORY, RUN_A, 'X001')!.status, 'cancelled');
    const stuck = await runSetup();
    stuck.s.browser.state.needSignIn = true; stuck.s.browser.state.rejects = true;
    const r2 = await stuck.go();
    assert.equal(r2.status, 'failed');
    assert.equal(r2.failure?.kind, 'sign-in');
    assert.equal(stuck.r.calls.length, 0, 'no test started without a sign-in');
  });

  it('verifies the generation, the plan and the approved cases first, and needs a typed name and the write acknowledgement', async () => {
    const t = await runSetup();
    await assert.rejects(t.go(undefined, { typedName: '  ' }), (e) => e instanceof ExecuteError && /Type your name/.test(e.message));
    await assert.rejects(t.go(undefined, { ack: false }), (e) => e instanceof ExecuteError && /Confirm that the tests may create/.test(e.message));
    await assert.rejects(t.go(undefined, { generationId: 'G009' }), (e) => e instanceof ExecuteError);
    // a spec changed after generation
    const f = path.join(t.s.runDir, 'execute', 'generated', 'G001', 'orion', 'registry.spec.ts');
    const orig = readFileSync(f, 'utf8');
    writeFileSync(f, `${orig}// edited\n`);
    assert.throws(() => t.runner.preflight(STORY, RUN_A, 'G001'), /does not match its recorded hash/);
    writeFileSync(f, orig);
    // the approved cases changed
    const st = t.s.store.readState(STORY, RUN_A)!;
    t.s.store.writeState({ ...st, cases: st.cases.map((c, i) => (i === 0 ? { ...c, contentHash: 'd'.repeat(64) } : c)) });
    assert.throws(() => t.runner.preflight(STORY, RUN_A, 'G001'), /approved test cases changed/);
    t.s.store.writeState(st);
    // the plan is no longer approved
    await t.s.service.revoke({ storyId: STORY, runId: RUN_A, expectedRevision: st.revision, typedName: 'Pat', actor: 'alice' });
    assert.throws(() => t.runner.preflight(STORY, RUN_A, 'G001'), /approved plan/);
    assert.equal(t.r.calls.length, 0);
    assert.deepEqual(t.s.store.runIds(STORY, RUN_A), [], 'a refused run leaves no run folder');
  });

  it('a second run is X002 and earlier results are untouched; a run left running is closed as interrupted', async () => {
    const t = await runSetup();
    await t.go();
    const first = readFileSync(path.join(t.xDir('X001'), 'results.json'), 'utf8');
    const rec = t.s.store.readRunRecord(STORY, RUN_A, 'X001')!;
    t.s.store.writeRunRecord({ ...rec, status: 'running', endedAt: null, durationMs: null });
    const r2 = await t.go();
    assert.equal(r2.executionRunId, 'X002');
    assert.equal(readFileSync(path.join(t.xDir('X001'), 'results.json'), 'utf8'), first);
    assert.equal(t.s.store.readRunRecord(STORY, RUN_A, 'X001')!.status, 'interrupted');
    assert.deepEqual(t.s.store.runIds(STORY, RUN_A), ['X001', 'X002']);
    // a changed results file is reported, never repaired
    writeFileSync(path.join(t.xDir('X002'), 'results.json'), '{}');
    assert.match(t.s.store.readResults(STORY, RUN_A, 'X002').problem ?? '', /does not match the hash/);
  });

  it('the environment of the runner carries data and addresses only by their exact names', () => {
    const env = buildPlaywrightTestEnv({ PATH: 'p', ADO_PAT: 'x', ANTHROPIC_API_KEY: 'y', PASSWORD: 'z', SSO_EMAIL: 'a@b.c' }, { data: { GK_TESTDATA_LOGIN_PASSWORD: 'v' }, urls: { GK_URL_ORION: 'https://h' }, control: { GK_PROFILE_DIR: 'd' } });
    assert.equal(env.GK_TESTDATA_LOGIN_PASSWORD, 'v');
    assert.equal(env.PATH, 'p');
    for (const k of ['ADO_PAT', 'ANTHROPIC_API_KEY', 'PASSWORD', 'SSO_EMAIL']) assert.ok(!(k in env), k);
    for (const bad of [{ data: { PASSWORD: 'v' } }, { data: { GK_TESTDATA_: 'v' } }, { data: { gk_testdata_x: 'v' } }, { urls: { GK_TESTDATA_X: 'v' } }, { control: { ADO_PAT: 'v' } }, { control: { GK_URL_X: 'v' } }]) {
      assert.throws(() => buildPlaywrightTestEnv({}, bad as never), (e) => e instanceof ChildEnvError && !/v$/.test((e as Error).message));
    }
  });

  it('scrubs supplied values of four or more characters, leaves short ones alone, and reads the report by file and title', () => {
    const scrub = scrubber(['hunter2x', 'ab']);
    assert.equal(scrub('login hunter2x worked, ab stays'), 'login <data> worked, ab stays');
    const found = walkReport({ suites: [{ specs: [], suites: [{ specs: [{ title: 'T', file: 'a\\b.spec.ts', tests: [{ annotations: [{ type: 'gk-blocked-host', description: 'h.example' }], results: [{ status: 'failed', duration: 5, errors: [{ message: 'boom' }], attachments: [{ name: 'gk-final', path: 'x.png' }, { name: 'other', path: 'y.png' }] }] }] }] }] }] });
    assert.deepEqual([...found.keys()], ['a/b.spec.ts::T']);
    assert.deepEqual(found.get('a/b.spec.ts::T')!.blocked, ['h.example']);
    assert.equal(found.get('a/b.spec.ts::T')!.screenshots.length, 1);
  });
});

describe('Execute workflow E5: the isolated workspace', () => {
  const manifestOf = (files: Array<{ path: string }>) => ({ files: files.map((f) => ({ path: f.path, sha256: 'a'.repeat(64), bytes: 1 })) }) as never;
  const mk = () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'gk-e5-ws-'));
    mkdirSync(path.join(root, 'repo', 'src', 'pages', 'orion'), { recursive: true });
    mkdirSync(path.join(root, 'repo', 'src', 'support', 'helpers'), { recursive: true });
    mkdirSync(path.join(root, 'repo', 'src', 'secret'), { recursive: true });
    writeFileSync(path.join(root, 'repo', 'src', 'support', 'helpers', 'actions.ts'), "import { Page } from '@playwright/test';\nexport class Actions { constructor(p: Page) {} }\n");
    writeFileSync(path.join(root, 'repo', 'src', 'pages', 'orion', 'LoginPage.ts'), "import { Page } from '@playwright/test';\nimport { Actions } from '../../support/helpers/actions';\nexport class LoginPage { constructor(p: Page) { new Actions(p); } }\n");
    writeFileSync(path.join(root, 'repo', 'src', 'secret', 'x.ts'), 'export const x = 1;\n');
    mkdirSync(path.join(root, 'gen', 'orion'), { recursive: true });
    return { root, repo: path.join(root, 'repo'), gen: path.join(root, 'gen'), ws: path.join(root, 'ws') };
  };

  it('rewrites only the imports, copies the existing modules unchanged with their relative imports, and refuses anything else', () => {
    const d = mk();
    writeFileSync(path.join(d.gen, 'orion', 'a.spec.ts'), "import { test } from '@playwright/test';\nimport { LoginPage } from '../../repo/src/pages/orion/LoginPage';\ntest('t', async ({ page }) => { new LoginPage(page); });\n");
    const prepared = prepareWorkspace({ repoRoot: d.repo, generationDir: d.gen, workspaceDir: d.ws, manifest: manifestOf([{ path: 'orion/a.spec.ts' }]), testTimeoutMs: 1000, globalTimeoutMs: 5000 });
    assert.deepEqual(prepared.modules, ['src/pages/orion/LoginPage.ts', 'src/support/helpers/actions.ts']);
    const out = readFileSync(path.join(d.ws, 'specs', 'orion', 'a.spec.ts'), 'utf8');
    assert.match(out, /from '\.\.\/\.\.\/gk-test'/);
    assert.match(out, /from '\.\.\/\.\.\/repo\/src\/pages\/orion\/LoginPage'/);
    assert.equal(readFileSync(path.join(d.ws, 'repo', 'src', 'pages', 'orion', 'LoginPage.ts'), 'utf8'), readFileSync(path.join(d.repo, 'src', 'pages', 'orion', 'LoginPage.ts'), 'utf8'));
    assert.throws(() => prepareWorkspace({ repoRoot: d.repo, generationDir: d.gen, workspaceDir: d.ws, manifest: manifestOf([{ path: 'orion/a.spec.ts' }]), testTimeoutMs: 1, globalTimeoutMs: 1 }), /already exists/);
    // outside the allowed roots, a package, or a module that itself imports outside
    writeFileSync(path.join(d.gen, 'orion', 'b.spec.ts'), "import { x } from '../../repo/src/secret/x';\n");
    assert.throws(() => prepareWorkspace({ repoRoot: d.repo, generationDir: d.gen, workspaceDir: path.join(d.root, 'ws2'), manifest: manifestOf([{ path: 'orion/b.spec.ts' }]), testTimeoutMs: 1000, globalTimeoutMs: 5000 }), /not an existing Page Object or helper/);
    writeFileSync(path.join(d.gen, 'orion', 'c.spec.ts'), "import fs from 'fs';\n");
    assert.throws(() => prepareWorkspace({ repoRoot: d.repo, generationDir: d.gen, workspaceDir: path.join(d.root, 'ws3'), manifest: manifestOf([{ path: 'orion/c.spec.ts' }]), testTimeoutMs: 1000, globalTimeoutMs: 5000 }), /package other than @playwright\/test/);
    writeFileSync(path.join(d.repo, 'src', 'pages', 'orion', 'Bad.ts'), "import { x } from '../../secret/x';\n");
    writeFileSync(path.join(d.gen, 'orion', 'd.spec.ts'), "import { y } from '../../repo/src/pages/orion/Bad';\n");
    assert.throws(() => prepareWorkspace({ repoRoot: d.repo, generationDir: d.gen, workspaceDir: path.join(d.root, 'ws4'), manifest: manifestOf([{ path: 'orion/d.spec.ts' }]), testTimeoutMs: 1000, globalTimeoutMs: 5000 }), /outside the allowed/);
  });

  it('the real Playwright loads the workspace: imports, the shim and the config resolve, and the tests list without opening a browser', () => {
    // Inside the repository (git-ignored pipeline_artifacts) so @playwright/test resolves as it does in production; listing starts no browser.
    const base = path.join(process.cwd(), 'pipeline_artifacts', `_e5-spike-${process.pid}`);
    try {
      const gen = path.join(base, 'gen');
      mkdirSync(path.join(gen, 'orion'), { recursive: true });
      const rel = path.relative(path.join(gen, 'orion'), process.cwd()).split(path.sep).join('/');
      writeFileSync(path.join(gen, 'orion', 'a.spec.ts'), `import { test, expect } from '@playwright/test';\nimport { Actions } from '${rel}/src/support/helpers/actions';\ntest('Scenario 1: loads', async ({ page }) => { new Actions(page); await expect(page).toHaveURL(/./); });\ntest('Scenario 2: loads too', async ({ page }) => { await page.goto('about:blank'); });\n`);
      prepareWorkspace({ repoRoot: process.cwd(), generationDir: gen, workspaceDir: path.join(base, 'ws'), manifest: manifestOf([{ path: 'orion/a.spec.ts' }]), testTimeoutMs: 5000, globalTimeoutMs: 20000 });
      const cli = require.resolve('@playwright/test/cli');
      const r = spawnSync(process.execPath, [cli, 'test', '--list', '--config', 'playwright.config.ts'], { cwd: path.join(base, 'ws'), env: { ...process.env, GK_REPORT_FILE: path.join(base, 'ws', 'r.json'), GK_PROFILE_DIR: path.join(base, 'p'), GK_ALLOWED_HOSTS: '[]', GK_BLOCKED_TESTS: '[]' }, encoding: 'utf8', timeout: 60_000 });
      assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
      assert.match(r.stdout, /Scenario 1: loads/);
      assert.match(r.stdout, /Scenario 2: loads too/);
      assert.match(r.stdout, /Total: 2 tests in 1 file/);
    } finally { rmSync(base, { recursive: true, force: true }); }
  });
});
