// Milestone 4B.2: execution engine, gateway, guard execution mode and sm1:execute. Synthetic data only:
// example hosts, a fake Playwright MCP browser, the real gateway over local HTTP, scripted fake execution
// sessions (no Claude subprocess, no subscription usage), no ADO.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { loadConfig, type Sm1Config } from '../config';
import type { BrowserSessionResult } from '../browser/agent';
import { loadEnvironmentBrowserConfig, type BrowserCheckConfig } from '../browser/config';
import { containsToken, controlEffect, EXECUTION_TOOL_NAMES, ExecutionGateway, ownershipTokens, recordContextText, scrubCredentials, serveGateway } from '../browser/gateway';
import { decide } from '../browser/guard/browserGuard';
import { McpHttpClient, type McpCallResult } from '../browser/mcpClient';
import { IDP_PATTERNS } from '../browser/observe';
import { executeCli, exitFor, parseExecuteArgs } from '../execution/cli';
import { ExecutionEngine, type EngineDeps } from '../execution/engine';
import { ExecutionError, ExecutionPlanService, type ExecutionView } from '../execution/service';
import { RegistryStore } from '../publish/registry';
import { readAudit } from '../publish/store';
import { WorkspaceError, WorkspaceService } from '../publish/workspace';
import { maskValue, resolveSupplied, suppliedToken } from '../execution/supplied';
import { TEST_ENVIRONMENTS } from './fixtures/environments';
import { act, check, executionDesign, pcase, plannerCases, plannerOutput, readAction } from './fixtures/execution';
import { outcome, scripted } from './fixtures/fakeClaude';
import { ACTOR, newRepo, RUN_A, STORY, writeRun, type Json } from './fixtures/publishFakes';
import { TEST_TARGET_ENV } from './fixtures/target';

const ORION = 'https://devtest.example.com/orion/queue';
const COMPASS = 'https://devtest.example.com/compass/ui/main';
const IDP = 'https://login.idp.example/authorize?client_id=1&state=secret-state';
const real = loadConfig(TEST_TARGET_ENV, process.cwd());

// ------------------------------------------------------------------ fake Playwright MCP browser

class ExecBrowser {
  url = 'about:blank';
  signedIn = true;
  /** Whether typing the test account's password on the sign-in page signs in (false: the page stays, as for a rejected password). */
  signInWorks = true;
  passwordTyped = 0;
  private resume = COMPASS;
  outputDir = '';
  clicks: string[] = [];
  typed: string[] = [];
  timeoutRefs = new Set<string>();
  elements: Record<string, string> = {
    e1: '- link "Locations" [ref=e1]', e2: '- button "Save" [ref=e2]', e3: '- searchbox "Search locations" [ref=e3]', e4: '- button "Delete" [ref=e4]',
    e5: '- textbox "Password" [ref=e5]', e6: '- table "Locations" [ref=e6]', e7: '- button "Sign out" [ref=e7]',
  };
  expire(): void { this.signedIn = false; this.resume = this.url; this.url = IDP; }
  private page(): string { return `### Page\n- Page URL: ${this.url}\n- Page Title: ${this.url.includes('idp') ? 'Sign in' : 'App'}`; }
  call(name: string, args: Record<string, unknown>): McpCallResult {
    const ok = (t: string, isError = false): McpCallResult => ({ isError, content: [{ type: 'text', text: t }], text: t });
    switch (name) {
      case 'browser_navigate': if (this.signedIn) this.url = String(args.url); else { this.resume = String(args.url); this.url = IDP; } return ok(this.page());
      case 'browser_tabs':
        return ok(`### Result\n- 0: (current) [App](${this.url})`);
      case 'browser_snapshot': {
        if (args.target !== undefined) { const el = this.elements[String(args.target)]; return el ? ok(`${el}\n${this.page()}`) : ok(`Error: Ref ${String(args.target)} not found in the current page snapshot. Try capturing new snapshot.`, true); }
        return ok(`${this.page()}\n### Snapshot\n- main [ref=e0]:\n  - table "Locations" [ref=e6]\n  - text: contact qa.person@example.org token eyJabcdefghij.klmnopqrstu.vwxyz123456`);
      }
      case 'browser_click':
        if (this.timeoutRefs.has(String(args.target))) return ok('TimeoutError: Timeout 10000ms exceeded.', true);
        this.clicks.push(String(args.target));
        return ok(this.page());
      case 'browser_type':
        if (this.url.includes('idp')) { this.passwordTyped += 1; if (this.signInWorks) { this.signedIn = true; this.url = this.resume; } return ok(this.page()); }
        this.typed.push(String(args.text)); return ok(this.page());
      case 'browser_find': return this.url.includes('idp') && args.regex === IDP_PATTERNS.passwordField ? ok('Found 1 match\n- textbox "Password" [ref=e11]') : ok('No matches found.');
      case 'browser_console_messages': return ok('Total messages: 0 (Errors: 0, Warnings: 0)');
      case 'browser_take_screenshot': mkdirSync(this.outputDir, { recursive: true }); writeFileSync(path.join(this.outputDir, String(args.filename)), Buffer.from([0x89, 0x50, 0x4e, 0x47])); return ok('Took the viewport screenshot.');
      default: return ok(this.page());
    }
  }
}

const TOOL_LIST = [...EXECUTION_TOOL_NAMES, 'browser_find', 'browser_evaluate', 'browser_run_code_unsafe'].map((name) => ({ name, description: name, inputSchema: { type: 'object', properties: { target: { type: 'string' }, filename: { type: 'string' } }, required: ['filename'] } }));

// ------------------------------------------------------------------ fake execution sessions (real gateway over HTTP)

type Agent = (c: McpHttpClient, b: ExecBrowser, input: Json) => Promise<Json | null>;
const EVIDENCE = /\[SM1 evidence (EV-\d{3}-\d{4})\]/;
const evidenceOf = (r: McpCallResult): string => { const m = EVIDENCE.exec(r.text); assert.ok(m, `no evidence in: ${r.text}`); return m[1]; };
const report = (id: string, o: Json = {}): Json => ({ localCaseId: id, testData: [], actions: [], assertions: [], amendments: [], blockers: [], limitations: [], errors: [], reproduction: ['Opened the page', 'Checked the table'], notes: '', ...o });
const verified = (assertionId: string, ev: string, actual = 'A table with a header row is shown'): Json => ({ assertionId, status: 'verified', actual, evidenceIds: [ev], note: '' });

function sessions(browser: ExecBrowser, agents: Record<string, Agent>, cost = 0.1) {
  const inputs: Json[] = [];
  const runSession = (async (_cfg: BrowserCheckConfig, input: Json): Promise<BrowserSessionResult> => {
    inputs.push(input);
    const c = new McpHttpClient(input.serverUrl, { timeoutMs: 10_000 });
    await c.connect();
    let structured: Json | null = null;
    try { structured = await (agents[String(input.name).replace('execute-', '')] ?? (async () => null))(c, browser, input); } finally { await c.close().catch(() => {}); }
    return { name: input.name, ok: structured !== null, failure: structured ? null : 'agent-error: no result', structured, model: 'claude-test', claudeCodeVersion: 't', playwrightServerStatus: 'connected', exposedBrowserTools: input.tools, toolCalls: [], guard: [], costUsd: cost, turns: 2, durationMs: 10 };
  }) as unknown as EngineDeps['runSession'];
  return { runSession, inputs };
}

// ------------------------------------------------------------------ plan fixtures

interface Env { config: Sm1Config; ws: WorkspaceService; svc: ExecutionPlanService; bcfg: BrowserCheckConfig; root: string }

async function setup(cases: Json[] = plannerCases(), env: Record<string, string> = {}): Promise<Env & { key: { storyId: number; runId: string; executionId: string }; view: ExecutionView }> {
  const repo = newRepo(env);
  const config: Sm1Config = { ...repo.config, execution: real.execution };
  writeRun(config, RUN_A, { design: executionDesign() });
  const ws = new WorkspaceService(config);
  await ws.init(STORY, RUN_A, ACTOR);
  for (const id of ['TC-001', 'TC-002', 'TC-003', 'TC-004', 'TC-005']) {
    let w = ws.require(STORY, RUN_A);
    const c = w.cases.find((x) => x.localCaseId === id)!;
    if (c.state !== 'ReadyForApproval') { await ws.markReady(STORY, RUN_A, { actor: ACTOR, expectedRevision: w.revision, localCaseId: id, expectedCaseRevision: c.revision }); w = ws.require(STORY, RUN_A); }
    await ws.approveCase(STORY, RUN_A, { actor: ACTOR, expectedRevision: w.revision, localCaseId: id, expectedCaseRevision: c.revision, expectedContentHash: c.contentHash });
  }
  const svc = new ExecutionPlanService(config, ws, new RegistryStore(config.artifactRoot), { run: scripted(outcome(plannerOutput(cases))).run, executable: 'unused' });
  const r = await svc.generate({ storyId: STORY, runId: RUN_A, environment: 'devtest', actor: ACTOR });
  const key = { storyId: STORY, runId: RUN_A, executionId: r.executionId };
  const profile = mkdtempSync(path.join(os.tmpdir(), 'sm1-exec-profile-'));
  const bcfg = loadEnvironmentBrowserConfig('devtest', { DEVTEST_ORION: ORION, DEVTEST_COMPASS: COMPASS, SSO_EMAIL: 'qa.account@example.org', SSO_PASSWORD: 'Zq7!synthetic-pass-9', SSO_AUTO_SIGNIN: 'true', SM1_BROWSER_PROFILE_DIR: profile, SM1_BROWSER_AUTH_WAIT_MS: '30000' }, repo.root, TEST_ENVIRONMENTS);
  return { config, ws, svc, bcfg, root: repo.root, key, view: svc.read(key) };
}

const rev = (v: ExecutionView, key: Json) => ({ ...key, actor: ACTOR, expectedPlanRevision: v.plan.revision }) as { storyId: number; runId: string; executionId: string; actor: string; expectedPlanRevision: number };
async function approveReadOnly(e: Env & { key: Json; view: ExecutionView }, ids: string[]): Promise<ExecutionView> {
  const r = await e.svc.approveReadOnly({ ...rev(e.view, e.key), cases: ids.map((id) => ({ localCaseId: id, expectedEntryHash: e.view.hashes[id].entryHash })) });
  assert.deepEqual(r.approved, ids, JSON.stringify(r.skipped));
  return r.view;
}
async function approveWrites(e: Env & { key: Json }, v: ExecutionView): Promise<ExecutionView> {
  const d = structuredClone(v.drafts['TC-002']);
  d.requiredData[0].source = 'confirmed-synthetic';
  d.dataConfirmations = { 'Test note': 'Generated text created by the QA setup script.' };
  v = await e.svc.editEntry({ ...rev(v, e.key), localCaseId: 'TC-002', expectedEntryRevision: v.plan.cases.find((c) => c.localCaseId === 'TC-002')!.revision, draft: d });
  for (const [actionId, fx] of [['TC-002-A02', ['creates a note record']], ['TC-002-A04', ['archives the note record']]] as const) {
    v = await e.svc.approveAction({ ...rev(v, e.key), localCaseId: 'TC-002', actionId, expectedActionHash: v.hashes['TC-002'].actions[actionId], acknowledgedSideEffects: [...fx] });
  }
  return e.svc.approveCase({ ...rev(v, e.key), localCaseId: 'TC-002', expectedEntryHash: v.hashes['TC-002'].entryHash });
}

function engineFor(e: Env, browser: ExecBrowser, agents: Record<string, Agent>, o: { cost?: number; deps?: Partial<EngineDeps> } = {}) {
  let clock = Date.parse('2026-12-07T10:00:00.000Z');
  let starts = 0;
  const lines: string[] = [];
  const s = sessions(browser, agents, o.cost);
  const engine = new ExecutionEngine(e.config, e.svc, e.ws, {
    now: () => new Date(clock), sleep: async (ms) => { clock += ms; await new Promise((r) => setImmediate(r)); }, out: (l) => lines.push(l),
    edgeVersion: () => '158.0.0.0', browserConfig: () => e.bcfg, environmentPolicy: TEST_ENVIRONMENTS, lockProfile: () => () => {},
    startServer: async (opts) => { starts += 1; browser.outputDir = opts.outputDir; mkdirSync(opts.outputDir, { recursive: true }); return { url: 'http://127.0.0.1:1/mcp', port: 1, pid: 1, stderrTail: () => '', stop: async () => 'killed' as const }; },
    client: () => ({ connect: async () => {}, close: async () => {}, listTools: async () => TOOL_LIST, callTool: async (n: string, a: Record<string, unknown> = {}) => { clock += 50; return browser.call(n, a); } }) as unknown as McpHttpClient,
    runSession: s.runSession, ...o.deps,
  });
  return { engine, inputs: s.inputs, lines, starts: () => starts };
}

const execDir = (e: Env, key: Json) => path.join(e.config.artifactRoot, String(STORY), RUN_A, 'executions', String(key.executionId));

// ------------------------------------------------------------------ tests

describe('execution engine', () => {
  it('executes approved cases one by one behind the gateway and derives Passed and Failed from stored evidence', async () => {
    const e = await setup();
    await approveReadOnly(e, ['TC-001', 'TC-004']);
    const browser = new ExecBrowser();
    const { engine, inputs, lines, starts } = engineFor(e, browser, {
      'TC-001': async (c) => {
        // The gateway refuses calls without an approved action, unapproved writes, other environments and credential fields.
        assert.match((await c.callTool('browser_snapshot', { depth: 2 })).text, /sm1ActionId must name/);
        assert.match((await c.callTool('browser_click', { sm1ActionId: 'TC-001-A02', element: 'Save', target: 'e2' })).text, /may save or change application data/);
        assert.match((await c.callTool('browser_navigate', { sm1ActionId: 'TC-001-A01', url: 'https://qastage.example.com/compass/ui/main' })).text, /cross-environment navigation/);
        assert.match((await c.callTool('browser_navigate', { sm1ActionId: 'TC-001-A01', url: 'https://devtest.example.com.evil.example/compass' })).text, /limited to the approved Devtest application routes/);
        assert.match((await c.callTool('browser_click', { sm1ActionId: 'TC-001-A01', element: 'Delete', target: 'e4' })).text, /deletes or discards/);
        assert.match((await c.callTool('browser_click', { sm1ActionId: 'TC-001-A01', element: 'Sign out', target: 'e7' })).text, /session controls/);
        assert.match((await c.callTool('browser_type', { sm1ActionId: 'TC-001-A02', element: 'Search', target: 'e3', text: 'x' })).text, /need an approved TransientInput/);
        assert.match((await c.callTool('browser_take_screenshot', { sm1ActionId: 'TC-001-A02', filename: 'x.png' })).text, /writing files is not allowed/);
        await c.callTool('browser_click', { sm1ActionId: 'TC-001-A01', element: 'Locations link', target: 'e1' });
        const snap = await c.callTool('browser_snapshot', { sm1ActionId: 'TC-001-A02', depth: 3 });
        assert.doesNotMatch(snap.text, /qa\.person@example\.org|eyJabcdefghij/, 'e-mail addresses and tokens are scrubbed');
        const shot = await c.callTool('browser_take_screenshot', { sm1ActionId: 'TC-001-A02' });
        const shotId = /evidence (EV-\d{3}-\d{4})/.exec(shot.text)![1];
        return report('TC-001', {
          testData: [{ name: 'Location', found: true, whySuitable: 'An active location with several rows of counts', localReference: 'first row of the Navigator table sorted by name' }],
          actions: [{ actionId: 'TC-001-A01', status: 'done', note: '', evidenceIds: [] }, { actionId: 'TC-001-A02', status: 'done', note: '', evidenceIds: [evidenceOf(snap)] }],
          assertions: [verified('TC-001-V01', evidenceOf(snap)), { ...verified('TC-001-V01', shotId) }].slice(0, 1),
        });
      },
      'TC-004': async (c) => {
        await c.callTool('browser_navigate', { sm1ActionId: 'TC-004-A01', url: ORION });
        const snap = await c.callTool('browser_snapshot', { sm1ActionId: 'TC-004-A02', target: 'e6' });
        return report('TC-004', { assertions: [{ assertionId: 'TC-004-V01', status: 'contradicted', actual: 'No table is shown; an empty state message appears', evidenceIds: [evidenceOf(snap)], note: '' }] });
      },
    });
    const a = await engine.execute({ ...e.key, actor: ACTOR });

    assert.equal(starts(), 1, 'one Playwright MCP server per run');
    assert.equal(inputs.length, 2, 'a fresh session per case');
    assert.notEqual(inputs[0].sessionDir, inputs[1].sessionDir);
    for (const i of inputs) {
      assert.ok((i.tools as string[]).every((t) => t.startsWith('mcp__playwright__browser_')), 'browser tools only: no ADO tools');
      assert.ok((i.withheldTools as string[]).includes('mcp__playwright__browser_evaluate'));
      assert.equal(i.policyExtra.mode, 'execution');
      assert.equal(i.session.stage, 'TestExecution', 'trusted job-stage metadata (R.3)');
      assert.equal(i.session.caseId, String(i.name).replace('execute-', ''));
      assert.match(i.serverUrl, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/, 'the session talks to the local gateway, not Playwright MCP');
      assert.doesNotMatch(JSON.stringify(i), /mcp__claude_ai_|ADO_PAT|qa\.account@example\.org/);
      // Milestone R.4: the generic execute skill reads the project and the trusted synthetic-data flag from CONTEXT.
      assert.match(String(i.prompt), /"project": ?"SM1"/);
      assert.match(String(i.prompt), /"syntheticData": ?true/);
    }
    assert.deepEqual(inputs[0].policyExtra.actionIds, ['TC-001-A01', 'TC-001-A02']);
    assert.deepEqual(inputs[0].policyExtra.inputActionIds, [], 'read-only actions may not type');

    const by = Object.fromEntries(a.cases.map((c) => [c.localCaseId, c]));
    assert.equal(by['TC-001'].outcome, 'Passed');
    assert.equal(by['TC-004'].outcome, 'Failed');
    for (const id of ['TC-002', 'TC-003', 'TC-005']) assert.equal(by[id].outcome, 'NotExecuted', id);
    assert.match(by['TC-002'].reasons[0], /Not approved/);
    assert.deepEqual(a.counts, { Passed: 1, Failed: 1, Blocked: 0, NotAutomatable: 0, NotExecuted: 3 });
    assert.equal(exitFor(a), 4);
    assert.equal(a.status, 'completed');
    assert.ok(by['TC-001'].session!.denials.length >= 7, 'refused calls are recorded');
    assert.equal(by['TC-004'].failure?.assertionId, 'TC-004-V01');
    assert.equal(by['TC-004'].failure?.safelyReproducible, true);
    assert.match(by['TC-004'].failure!.note, /no defect was created/);
    assert.deepEqual(by['TC-001'].testData[0].localReference, 'first row of the Navigator table sorted by name');
    assert.equal(a.auth.length, 2, 'an authentication pre-check per application');
    assert.equal(a.relationships.executionId, e.key.executionId);
    assert.ok(lines.some((l) => /TC-004 Failed/.test(l)));

    // Artifacts: results, evidence (persisted and hashed), events, summary, manifest, Playwright run record.
    const dir = execDir(e, e.key);
    for (const f of ['execution-results.json', 'evidence-index.json', 'execution-events.jsonl', 'execution-summary.md', 'manifest.json', 'audit.jsonl']) assert.ok(existsSync(path.join(dir, f)), f);
    const idx = engine.evidenceIndex(e.key);
    assert.ok(idx.items.length >= 3);
    const snapItem = idx.items.find((x) => x.evidenceId === by['TC-001'].assertions[0].evidenceIds[0])!;
    assert.deepEqual(snapItem.assertionIds, ['TC-001-V01']);
    assert.ok(existsSync(path.join(dir, snapItem.path)));
    assert.doesNotMatch(readFileSync(path.join(dir, snapItem.path), 'utf8'), /qa\.person@example\.org/);
    assert.ok(idx.items.some((x) => x.type === 'screenshot'));
    assert.equal(engine.evidence(e.key, snapItem.evidenceId).item.evidenceId, snapItem.evidenceId);
    assert.throws(() => engine.evidence(e.key, 'EV-001-9999'), /does not exist/);
    const events = readFileSync(path.join(dir, 'execution-events.jsonl'), 'utf8');
    assert.match(events, /"decision":"deny"/);
    assert.doesNotMatch(events, /qa\.account@example\.org|secret-state|eyJabc/);
    assert.match(readFileSync(path.join(dir, 'execution-summary.md'), 'utf8'), /\| TC-004 \| Failed \|/);
    const manifest = JSON.parse(readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    assert.ok(manifest.files.some((f: Json) => f.file === 'execution-results.json'));
    assert.equal(manifest.attempts[0].attemptId, 'X001');
    const pw = path.join(e.root, a.relationships.playwrightArtifactDir, 'manifest.json');
    assert.ok(existsSync(pw));
    assert.equal(JSON.parse(readFileSync(pw, 'utf8')).relationships.executionId, e.key.executionId);
    assert.ok(!existsSync(browser.outputDir), 'raw Playwright MCP output is deleted');
    assert.equal(readAudit(path.join(dir, 'audit.jsonl')).chainValid, true);
    assert.ok(readAudit(path.join(dir, 'audit.jsonl')).entries.some((x) => x.action === 'execution-finished'));
    // The plan and its approvals are unchanged by execution.
    assert.equal(e.svc.read(e.key).evaluation.cases['TC-001'].status, 'Approved');
  });

  it('counts claims without gateway evidence as not verified and backend-only assertions as NotAutomatable', async () => {
    const cases = plannerCases();
    cases[3] = pcase('TC-004', { application: 'orion', actions: [act({ target: { application: 'orion', area: 'Banner', element: 'System Health link' } }), readAction()], assertions: [check({ method: 'other', expected: 'The audit table row is written in the database', oracle: 'Step 2' })] });
    const e = await setup(cases);
    await approveReadOnly(e, ['TC-001', 'TC-004']);
    const { engine } = engineFor(e, new ExecBrowser(), {
      'TC-001': async () => report('TC-001', { assertions: [verified('TC-001-V01', 'EV-001-0999')] }),
      'TC-004': async (c) => { const s = await c.callTool('browser_snapshot', { sm1ActionId: 'TC-004-A02', target: 'e6' }); return report('TC-004', { assertions: [verified('TC-004-V01', evidenceOf(s), 'A confirmation banner')] }); },
    });
    const a = await engine.execute({ ...e.key, actor: ACTOR, caseIds: ['TC-001', 'TC-004'] });
    const [c1, c4] = a.cases;
    assert.equal(c1.outcome, 'Blocked');
    assert.equal(c1.assertions[0].status, 'not-verified');
    assert.equal(c1.assertions[0].reportedStatus, 'verified');
    assert.match(c1.assertions[0].note, /without evidence stored by the gateway/);
    assert.equal(c4.outcome, 'NotAutomatable');
    assert.match(c4.assertions[0].note, /backend check/);
    assert.deepEqual(a.selection, ['TC-001', 'TC-004']);
    assert.equal(exitFor(a), 3);
  });

  it('signs in automatically when the session expired mid-case, never asks a person, and blocks the case (one attempt) when authentication is not restored', async () => {
    const e = await setup();
    await approveReadOnly(e, ['TC-001', 'TC-004']);
    const browser = new ExecBrowser();
    const { engine } = engineFor(e, browser, {
      'TC-001': async (c, b) => {
        b.expire();
        const r = await c.callTool('browser_snapshot', { sm1ActionId: 'TC-001-A02', depth: 2 });
        assert.match(r.text, /restored automatically/);
        assert.doesNotMatch(r.text, /secret-state|Sign in/, 'sign-in page content is withheld');
        const s = await c.callTool('browser_snapshot', { sm1ActionId: 'TC-001-A02', target: 'e6' });
        return report('TC-001', { assertions: [verified('TC-001-V01', evidenceOf(s))] });
      },
      'TC-004': async (c, b) => {
        b.signInWorks = false;
        b.expire();
        const r = await c.callTool('browser_snapshot', { sm1ActionId: 'TC-004-A02', depth: 2 });
        assert.match(r.text, /could not be restored/);
        return report('TC-004', { blockers: ['Authentication was not restored.'] });
      },
    });
    const a = await engine.execute({ ...e.key, actor: ACTOR, caseIds: ['TC-001', 'TC-004'] });
    assert.equal(a.cases[0].outcome, 'Passed');
    assert.equal(a.cases[0].session?.authInterruptions, 1);
    assert.equal(a.cases[1].outcome, 'Blocked');
    assert.match(a.cases[1].reasons[0], /Authentication could not be restored.*not a product defect/);
    assert.ok(a.auth.some((x) => x.autoSignIn === 'blocked' && x.autoSignInReason === 'rejected'), 'a password that did not sign in blocks without a second attempt');
    assert.ok(a.auth.every((x) => x.manualStep === false), 'no manual sign-in step is ever recorded');
    assert.equal(browser.passwordTyped, 2, 'one automated attempt per case: TC-001 and TC-004');
    assert.equal(a.blockers.filter((b) => b.startsWith('ACTION:')).length, 0, 'no sign-in prompt for a person');
  });

  it('refuses stale references, never replays an uncertain write, blocks dependent cases and refuses an automatic retry', async () => {
    const cases = plannerCases();
    cases[0] = { ...cases[0], dependsOnCases: ['TC-002'] };
    const e = await setup(cases);
    let v = await approveReadOnly(e, ['TC-001']);
    v = await approveWrites(e, v);
    assert.equal(v.evaluation.cases['TC-002'].status, 'Approved');
    const browser = new ExecBrowser();
    browser.timeoutRefs.add('e2');
    const { engine, inputs } = engineFor(e, browser, {
      'TC-002': async (c) => {
        assert.match((await c.callTool('browser_click', { sm1ActionId: 'TC-002-A02', element: 'old ref', target: 'e9' })).text, /stale or unknown/);
        assert.match((await c.callTool('browser_click', { sm1ActionId: 'TC-002-A02', element: 'Save', target: 'e2' })).text, /Timeout/);
        assert.match((await c.callTool('browser_click', { sm1ActionId: 'TC-002-A02', element: 'Save', target: 'e2' })).text, /not repeated/);
        return report('TC-002', { actions: [{ actionId: 'TC-002-A02', status: 'uncertain', note: 'Save timed out', evidenceIds: [] }] });
      },
    });
    const a = await engine.execute({ ...e.key, actor: ACTOR, caseIds: ['TC-001', 'TC-002'] });
    assert.equal(inputs[0].name, 'execute-TC-002', 'prerequisites run first');
    assert.deepEqual(inputs[0].policyExtra.inputActionIds, ['TC-002-A02', 'TC-002-A04']);
    const by = Object.fromEntries(a.cases.map((c) => [c.localCaseId, c]));
    assert.equal(by['TC-002'].outcome, 'Blocked');
    assert.deepEqual(by['TC-002'].writes, { 'TC-002-A02': 'uncertain' });
    assert.match(by['TC-002'].reasons[0], /uncertain.*not repeated/);
    assert.equal(by['TC-002'].session?.staleReferences, 1);
    assert.equal(by['TC-002'].steps.find((s) => s.actionId === 'TC-002-A02')?.write, 'uncertain');
    assert.equal(by['TC-001'].outcome, 'Blocked');
    assert.match(by['TC-001'].reasons[0], /Prerequisite TC-002 was Blocked/);
    assert.equal(inputs.length, 1, 'the dependent case did not start a session');
    assert.equal(browser.clicks.length, 0, 'the timed-out write was never replayed');
    await assert.rejects(engine.execute({ ...e.key, actor: ACTOR, retryOf: a.attemptId }), /uncertain result/);
  });

  it('records amendment proposals (never performed) and cancels safely: the remaining cases are NotExecuted', async () => {
    const e = await setup();
    await approveReadOnly(e, ['TC-001', 'TC-004']);
    const controller = new AbortController();
    const { engine, inputs } = engineFor(e, new ExecBrowser(), {
      'TC-001': async () => {
        controller.abort();
        return report('TC-001', { amendments: [{ kind: 'Update', description: 'Save the location label', target: { application: 'compass', area: 'Navigator', element: 'Save' }, inputAndScope: 'label of the selected synthetic location', sideEffects: ['changes the label'], persistentWrite: true, reason: 'Step 2 expects a saved label.' }] });
      },
    });
    const a = await engine.execute({ ...e.key, actor: ACTOR, caseIds: ['TC-001', 'TC-004'], signal: controller.signal });
    assert.equal(a.status, 'cancelled');
    assert.equal(a.cases[0].outcome, 'Blocked');
    assert.deepEqual(a.cases[0].amendmentIds, ['XM-0001']);
    assert.equal(a.cases[1].outcome, 'NotExecuted');
    assert.match(a.cases[1].reasons[0], /cancelled before this case started/);
    assert.equal(inputs.length, 1);
    const am = e.svc.amendments(e.key).records[0];
    assert.equal(am.state, 'proposed');
    assert.equal(am.attemptId, a.attemptId);
    assert.equal(e.svc.read(e.key).plan.revision, e.view.plan.revision, 'the plan is not amended automatically');
  });

  it('blocks without Edge or with a busy profile, refuses plans with nothing approved, and bounds the run budget', async () => {
    const e = await setup();
    await assert.rejects(engineFor(e, new ExecBrowser(), {}).engine.execute({ ...e.key, actor: ACTOR }), (err: unknown) => err instanceof ExecutionError && err.code === 'invalid-state' && /No approved case/.test(err.message));
    await approveReadOnly(e, ['TC-001', 'TC-004']);
    const noEdge = await engineFor(e, new ExecBrowser(), {}, { deps: { edgeVersion: () => null } }).engine.execute({ ...e.key, actor: ACTOR, caseIds: ['TC-001'] });
    assert.equal(noEdge.status, 'blocked');
    assert.match(noEdge.cases[0].reasons[0], /Microsoft Edge is not installed.*no fallback/);
    const busy = await engineFor(e, new ExecBrowser(), {}, { deps: { lockProfile: () => { throw new Error('in use by process 42'); } } }).engine.execute({ ...e.key, actor: ACTOR, caseIds: ['TC-001'] });
    assert.equal(busy.status, 'blocked');
    assert.match(busy.cases[0].reasons[0], /profile in use/);
    // Automated sign-in is mandatory: without it nothing starts, the reason names the settings (never a value) and no manual sign-in is offered.
    const off = await engineFor(e, new ExecBrowser(), {}, { deps: { browserConfig: () => ({ ...e.bcfg, autoSignIn: null, autoSignInProblems: ['SSO_AUTO_SIGNIN must be true', 'SSO_PASSWORD is not set'] }) } }).engine.execute({ ...e.key, actor: ACTOR, caseIds: ['TC-001'] });
    assert.equal(off.status, 'blocked');
    assert.match(off.cases[0].reasons[0], /Automated sign-in is required.*SSO_AUTO_SIGNIN must be true; SSO_PASSWORD is not set.*no manual sign-in is offered/);
    assert.equal(off.auth.length, 0, 'no browser sign-in was attempted or waited for');
    const pass = async (c: McpHttpClient, id: string) => { const s = await c.callTool('browser_snapshot', { sm1ActionId: `${id}-A02`, target: 'e6' }); return report(id, { assertions: [verified(`${id}-V01`, evidenceOf(s))] }); };
    const costly = await engineFor(e, new ExecBrowser(), { 'TC-001': (c) => pass(c, 'TC-001'), 'TC-004': (c) => pass(c, 'TC-004') }, { cost: 4.95 }).engine.execute({ ...e.key, actor: ACTOR, caseIds: ['TC-001', 'TC-004'] });
    assert.equal(costly.cases[0].outcome, 'Passed');
    assert.equal(costly.cases[1].outcome, 'NotExecuted');
    assert.match(costly.cases[1].reasons[0], /run budget/);
    assert.deepEqual(engineFor(e, new ExecBrowser(), {}).engine.results(e.key).attempts.map((x) => x.attemptId), ['X001', 'X002', 'X003', 'X004'], 'every attempt is kept');
  });
});

describe('sm1:execute command', () => {
  it('parses arguments strictly and maps outcomes to documented exit codes', async () => {
    assert.deepEqual(parseExecuteArgs(['1001', '--cases', 'TC-001,TC-002']).caseIds, ['TC-001', 'TC-002']);
    for (const bad of [[], ['abc'], ['1001', '--cases', 'x'], ['1001', '--run', '../x'], ['1001', '--bogus'], ['1001', '--retry', 'A1']]) assert.throws(() => parseExecuteArgs(bad));
    const out: string[] = [];
    const err: string[] = [];
    assert.equal(await executeCli(['abc'], { print: (l) => out.push(l), error: (l) => err.push(l) }), 64);
    const e = await setup();
    const cli = (args: string[]) => executeCli(args, { config: e.config, print: (l) => out.push(l), error: (l) => err.push(l), run: scripted().run, browserConfig: () => e.bcfg, environmentPolicy: TEST_ENVIRONMENTS, edgeVersion: () => null });
    assert.equal(await cli([String(STORY), '--list']), 0);
    assert.ok(out.some((l) => l.includes(e.key.executionId)));
    assert.equal(await cli([String(STORY)]), 2, 'no approved case: invalid');
    await approveReadOnly(e, ['TC-001']);
    // A second plan with an approved case makes the selection ambiguous.
    const svc2 = new ExecutionPlanService(e.config, e.ws, new RegistryStore(e.config.artifactRoot), { run: scripted(outcome(plannerOutput())).run, executable: 'unused' });
    const r2 = await svc2.generate({ storyId: STORY, runId: RUN_A, environment: 'devtest', actor: ACTOR });
    const v2 = svc2.read({ storyId: STORY, runId: RUN_A, executionId: r2.executionId });
    await svc2.approveCase({ storyId: STORY, runId: RUN_A, executionId: r2.executionId, actor: ACTOR, expectedPlanRevision: v2.plan.revision, localCaseId: 'TC-001', expectedEntryHash: v2.hashes['TC-001'].entryHash });
    err.length = 0;
    assert.equal(await cli([String(STORY)]), 64);
    assert.ok(err.some((l) => l.includes('--execution')));
    // An explicit choice runs; without Edge every case is Blocked (incomplete, exit 3).
    assert.equal(await cli([String(STORY), '--run', RUN_A, '--execution', e.key.executionId]), 3);
  });
});

describe('execution gateway and guard (execution mode)', () => {
  it('classifies controls by their real role and name, and scrubs credentials but keeps synthetic values', () => {
    const eff = (role: string, name: string) => controlEffect({ role, name, disabled: false });
    assert.equal(eff('button', 'Save'), 'persistent');
    assert.equal(eff('button', 'Assign to me'), 'persistent', 'persists without saying "Save"');
    assert.equal(eff('button', 'Delete note'), 'destructive');
    assert.equal(eff('button', 'Search'), 'transient');
    assert.equal(eff('searchbox', 'Find a member'), 'transient');
    assert.equal(eff('link', 'Reports'), 'navigational');
    assert.equal(eff('button', 'Cancel'), 'navigational');
    assert.equal(eff('checkbox', 'Show inactive'), 'unclear');
    assert.equal(eff('button', 'Sign out'), 'session');
    const s = scrubCredentials('Member Jane Synthetic, DOB 01/01/1970, mail a.b@example.org, Bearer abcdefghijklmnop1234, ?code=xyz&state=1', ['qa.account@example.org']);
    assert.match(s, /Jane Synthetic, DOB 01\/01\/1970/);
    assert.doesNotMatch(s, /a\.b@example\.org|abcdefghijklmnop1234|code=xyz/);
  });

  it('serves MCP over local HTTP with sm1ActionId required, no file names, and only execution tools', async () => {
    const browser = new ExecBrowser();
    browser.url = COMPASS;
    const gw = new ExecutionGateway({ callTool: async (n, a = {}) => browser.call(n, a), listTools: async () => TOOL_LIST }, {
      environment: TEST_ENVIRONMENTS.devtest, policy: TEST_ENVIRONMENTS, localCaseId: 'TC-001', maxCalls: 2, snapshotMaxDepth: 6, literals: [], timeoutMs: 1000,
      actions: [{ actionId: 'TC-001-A01', kind: 'Navigation', description: 'open', approved: true, destructiveApproved: false, isCleanup: false }, { actionId: 'TC-001-A02', kind: 'Read', description: 'read', approved: false, destructiveApproved: false, isCleanup: false }],
    }, { saveEvidence: () => 'EV-001-0001', onEvent: () => {}, authCheckpoint: async () => false, locateScreenshot: () => null });
    const served = await serveGateway(gw);
    try {
      const c = new McpHttpClient(served.url, { timeoutMs: 5000 });
      await c.connect();
      const tools = await c.listTools();
      assert.ok(tools.every((t) => (EXECUTION_TOOL_NAMES as readonly string[]).includes(t.name)), 'evaluate, run_code and find are not offered');
      const snap = tools.find((t) => t.name === 'browser_snapshot')!;
      const schema = snap.inputSchema as { properties: Record<string, unknown>; required: string[] };
      assert.ok(schema.required.includes('sm1ActionId'));
      assert.ok(!('filename' in schema.properties) && !schema.required.includes('filename'));
      assert.match((await c.callTool('browser_evaluate', { sm1ActionId: 'TC-001-A01', function: '() => document.cookie' })).text, /not available in test execution/);
      assert.match((await c.callTool('browser_snapshot', { sm1ActionId: 'TC-001-A02', depth: 2 })).text, /not approved for execution/);
      assert.match((await c.callTool('browser_tabs', { sm1ActionId: 'TC-001-A01', action: 'close', index: 0 })).text, /reserved for the orchestrator/);
      assert.match((await c.callTool('browser_snapshot', { sm1ActionId: 'TC-001-A01', depth: 2 })).text, /budget/, 'per-case call budget');
      await c.close();
    } finally { await served.close(); }
  });

  it('guard: every execution call names an approved action; typing only for input actions; no files', () => {
    const policy = { expiresAt: new Date(Date.now() + 60_000).toISOString(), logFile: '', allowedTools: EXECUTION_TOOL_NAMES.map((t) => `mcp__playwright__${t}`), allowedHosts: ['devtest.example.com'], maxCalls: 10, snapshotMaxDepth: 6, mode: 'execution' as const, actionIds: ['TC-001-A01', 'TC-001-A02'], inputActionIds: ['TC-001-A02'] };
    const d = (tool: string, input: Json, prior = 0) => decide(policy, `mcp__playwright__${tool}`, input, prior).decision;
    assert.equal(d('browser_click', { element: 'Reports', target: 'e1' }), 'deny', 'no sm1ActionId');
    assert.equal(d('browser_click', { sm1ActionId: 'TC-009-A01', element: 'Reports', target: 'e1' }), 'deny');
    assert.equal(d('browser_click', { sm1ActionId: 'TC-001-A01', element: 'Save', target: 'e2' }), 'allow', 'the gateway decides element effects');
    assert.equal(d('browser_click', { sm1ActionId: 'TC-001-A01', element: 'Sign out', target: 'e7' }), 'deny');
    assert.equal(d('browser_type', { sm1ActionId: 'TC-001-A01', target: 'e3', text: 'x' }), 'deny');
    assert.equal(d('browser_type', { sm1ActionId: 'TC-001-A02', target: 'e3', text: 'x' }), 'allow');
    assert.equal(d('browser_take_screenshot', { sm1ActionId: 'TC-001-A01', filename: 'a.png' }), 'deny');
    assert.equal(d('browser_navigate', { sm1ActionId: 'TC-001-A01', url: 'https://qastage.example.com/compass' }), 'deny');
    assert.equal(d('browser_evaluate', { sm1ActionId: 'TC-001-A01' }), 'deny');
    assert.equal(d('browser_snapshot', { sm1ActionId: 'TC-001-A01', depth: 2 }, 10), 'deny', 'budget');
  });
});

// ------------------------------------------------------------------ supplied test data values (one attempt; never stored in full)

describe('supplied test data values', () => {
  const CHART = 'https://devtest.example.com/orion/evidence-engine?reviewId=5549d692-b886-4968-ac37-e444c0d3ef2b';
  const CHART_ID = '3095351-e1119qa2';
  const item = (name: string): Json => ({ name, purpose: `${name} of the tester-owned synthetic chart copy`, source: 'to-be-provided', identifiability: 'possible', value: `<${name.toLowerCase()}>` });
  const casesWithChart = (): Json[] => plannerCases().map((c) => (c.localCaseId !== 'TC-004' ? c : {
    ...c, requiredData: [item('Chart URL'), item('Chart ID'), item('Other value')],
    actions: [
      act({ description: 'Open the chart copy by its review URL', target: { application: 'orion', area: 'Chart', element: 'page' }, dataRefs: ['Chart URL'] }),
      readAction({ description: 'Inspect the chart page title', target: { application: 'orion', area: 'Chart', element: 'title' } }),
    ],
  }));
  const STATEMENT = 'Created by the tester on synthetic Devtest data.';

  async function confirmedPlan() {
    const e = await setup(casesWithChart());
    let v = (await e.svc.confirmData({ ...rev(e.view, e.key), name: 'Chart URL', statement: STATEMENT })).view;
    v = (await e.svc.confirmData({ ...rev(v, e.key), name: 'Chart ID', statement: STATEMENT })).view;
    // 'Other value' stays unconfirmed, so TC-004 is still Blocked until it is confirmed too.
    v = (await e.svc.confirmData({ ...rev(v, e.key), name: 'Other value', statement: STATEMENT })).view;
    v = await e.svc.approveCase({ ...rev(v, e.key), localCaseId: 'TC-004', expectedEntryHash: v.hashes['TC-004'].entryHash });
    assert.equal(v.evaluation.cases['TC-004'].status, 'Approved');
    return { e, v };
  }

  it('substitutes a supplied value only in the calls of actions that use it, masks it everywhere and stores only a masked form and hash', async () => {
    const { e, v } = await confirmedPlan();
    const browser = new ExecBrowser();
    const { engine, inputs } = engineFor(e, browser, {
      'TC-004': async (c) => {
        assert.match((await c.callTool('browser_navigate', { sm1ActionId: 'TC-004-A02', url: suppliedToken('Chart URL') })).text, /TC-004-A02 does not use the test data "Chart URL"/);
        assert.match((await c.callTool('browser_navigate', { sm1ActionId: 'TC-004-A01', url: suppliedToken('Chart ID') })).text, /does not use the test data "Chart ID"/);
        assert.match((await c.callTool('browser_navigate', { sm1ActionId: 'TC-004-A01', url: suppliedToken('Unknown') })).text, /"Unknown" has no supplied value/);
        await c.callTool('browser_navigate', { sm1ActionId: 'TC-004-A01', url: '\\u003csupplied:Chart URL>' });
        assert.equal(browser.url, CHART, 'the escaped form is substituted too');
        browser.url = ORION;
        const nav = await c.callTool('browser_navigate', { sm1ActionId: 'TC-004-A01', url: suppliedToken('Chart URL') });
        assert.equal(browser.url, CHART, 'the gateway navigated to the supplied value');
        assert.ok(!nav.text.includes('5549d692') && nav.text.includes(suppliedToken('Chart URL')), `masked in the response: ${nav.text}`);
        const snap = await c.callTool('browser_snapshot', { sm1ActionId: 'TC-004-A02', target: 'e6' });
        assert.ok(!snap.text.includes('5549d692'));
        return report('TC-004', { assertions: [verified('TC-004-V01', evidenceOf(snap))] });
      },
    });
    const planBefore = e.svc.read(e.key);
    const a = await engine.execute({ ...e.key, actor: ACTOR, caseIds: ['TC-004'], supplied: [{ name: 'Chart URL', value: CHART }, { name: 'Chart ID', value: CHART_ID }] });
    assert.equal(a.cases[0].outcome, 'Passed', JSON.stringify(a.cases[0].reasons));

    // The session sees only the token; the guard allows exactly that token as a navigation URL.
    const prompt = String(inputs[0].prompt);
    // Prompt data escapes '<' as \\u003c (as for every placeholder); the gateway and the guard accept both forms.
    assert.ok(prompt.includes('\\u003csupplied:Chart URL>') && prompt.includes('suppliedForThisAttempt'));
    assert.ok(!prompt.includes('5549d692') && !prompt.includes(CHART_ID));
    assert.deepEqual(inputs[0].policyExtra.suppliedTokens, [suppliedToken('Chart URL'), suppliedToken('Chart ID')]);

    // Recorded masked with its hash; the plan, its approvals and their hashes are unchanged.
    assert.deepEqual(a.suppliedData?.map((x) => [x.name, x.kind, x.masked, x.by]), [['Chart URL', 'url', 'https://devtest.example.com/orion/evidence-engine?…', ACTOR], ['Chart ID', 'identifier', '30…a2', ACTOR]]);
    assert.match(a.suppliedData![0].sha256, /^[0-9a-f]{64}$/);
    const after = e.svc.read(e.key);
    assert.equal(after.plan.revision, planBefore.plan.revision);
    assert.equal(after.planSha256, planBefore.planSha256);
    const dir = execDir(e, e.key);
    const files = ['execution-results.json', 'execution-events.jsonl', 'audit.jsonl', 'execution-summary.md', 'evidence-index.json', 'execution-plan.json', 'execution-approvals.json'];
    const evidence = readdirOf(path.join(dir, 'evidence', a.attemptId)).map((f) => `evidence/${a.attemptId}/${f}`);
    for (const f of [...files, ...evidence]) {
      const t = readFileSync(path.join(dir, ...f.split('/')), 'utf8');
      assert.ok(!t.includes('5549d692') && !t.includes(CHART_ID), `${f} must not contain a supplied value`);
    }
    assert.equal(v.plan.cases.find((x) => x.localCaseId === 'TC-004')!.requiredData[0].value, '<chart url>');
  });

  it('Devtest owner declaration: an unconfirmed supplied item can receive a value, which stays masked, gateway-only and unrecorded; credentials still cannot', async () => {
    const cases = casesWithChart().map((c) => (c.localCaseId !== 'TC-004' ? c : { ...c, requiredData: [...(c.requiredData as Json[]), { name: 'Reviewer password', purpose: 'Sign in as the reviewer', source: 'to-be-provided', identifiability: 'likely', value: null }] }));
    const e = await setup(cases);
    // The password item keeps TC-004 blocked (credentials are never covered); plan the case without it for the supplied-value check.
    assert.equal(e.view.evaluation.cases['TC-004'].status, 'Blocked');
    assert.match(e.view.evaluation.cases['TC-004'].blockers.join(' '), /authentication material/);
    const e2 = await setup(casesWithChart());
    const entry = e2.view.plan.cases.find((x) => x.localCaseId === 'TC-004')!;
    assert.ok(entry.requiredData.every((d) => d.confirmation === null), 'nobody confirmed anything');
    assert.equal(entry.dataProtection.status, 'Cleared');
    const v = await e2.svc.approveCase({ ...rev(e2.view, e2.key), localCaseId: 'TC-004', expectedEntryHash: e2.view.hashes['TC-004'].entryHash });
    assert.equal(v.evaluation.cases['TC-004'].status, 'Approved');
    const browser = new ExecBrowser();
    const { engine, inputs } = engineFor(e2, browser, {
      'TC-004': async (c) => {
        const nav = await c.callTool('browser_navigate', { sm1ActionId: 'TC-004-A01', url: suppliedToken('Chart URL') });
        assert.equal(browser.url, CHART, 'the gateway substituted the value');
        assert.ok(!nav.text.includes('5549d692'), 'masked in the response');
        const snap = await c.callTool('browser_snapshot', { sm1ActionId: 'TC-004-A02', target: 'e6' });
        return report('TC-004', { assertions: [verified('TC-004-V01', evidenceOf(snap))] });
      },
    });
    const a = await engine.execute({ ...e2.key, actor: ACTOR, caseIds: ['TC-004'], supplied: [{ name: 'Chart URL', value: CHART }] });
    assert.equal(a.cases[0].outcome, 'Passed', JSON.stringify(a.cases[0].reasons));
    const prompt = String(inputs[0].prompt);
    assert.ok(prompt.includes('suppliedForThisAttempt') && !prompt.includes('5549d692'), 'the session sees only the token');
    assert.ok(/"confirmedSynthetic":\s*true/.test(prompt) && !/"confirmedSynthetic":\s*false/.test(prompt), 'the environment declaration is what makes the item synthetic');
    const dir = execDir(e2, e2.key);
    for (const f of ['execution-results.json', 'execution-events.jsonl', 'audit.jsonl', 'execution-summary.md', 'execution-plan.json', 'execution-approvals.json']) {
      assert.ok(!readFileSync(path.join(dir, f), 'utf8').includes('5549d692'), `${f} must not contain the value`);
    }
    assert.equal(a.suppliedData?.[0].masked, 'https://devtest.example.com/orion/evidence-engine?…');
    // A credential item is never suppliable, even in Devtest.
    const runnable = e.view.plan.cases.filter((x) => x.localCaseId === 'TC-004');
    assert.throws(() => resolveSupplied([{ name: 'Reviewer password', value: 'abc12345' }], runnable, TEST_ENVIRONMENTS.devtest, TEST_ENVIRONMENTS, [], true), /not confirmed-synthetic test data/);
  });

  it('accepts values only from an authorized reviewer, for confirmed items, on the approved routes, and never credentials', async () => {
    const { e } = await confirmedPlan();
    const { engine } = engineFor(e, new ExecBrowser(), {});
    await assert.rejects(engine.execute({ ...e.key, actor: 'someone.else', caseIds: ['TC-004'], supplied: [{ name: 'Chart URL', value: CHART }] }), (x: unknown) => x instanceof WorkspaceError && x.code === 'unauthorized');
    assert.equal(engine.results(e.key).attempts.length, 0, 'no attempt was started');
    assert.deepEqual(engine.checkSupplied(e.key, ACTOR, ['TC-004'], [{ name: 'Chart URL', value: CHART }]).map((x) => x.masked), ['https://devtest.example.com/orion/evidence-engine?…']);
    await assert.rejects(async () => engine.checkSupplied(e.key, ACTOR, ['TC-004'], [{ name: 'Location', value: 'x1' }]), (x: unknown) => x instanceof ExecutionError && /not confirmed-synthetic test data/.test(x.message));

    const runnable = e.svc.read(e.key).plan.cases.filter((x) => x.localCaseId === 'TC-004');
    const env = TEST_ENVIRONMENTS.devtest;
    const r = (value: string, name = 'Chart URL') => () => resolveSupplied([{ name, value }], runnable, env, TEST_ENVIRONMENTS, ['qa.account@example.org']);
    assert.throws(r('https://qastage.example.com/orion/evidence-engine?reviewId=1'), /approved Devtest application route \(found other-environment\)/);
    assert.throws(r('https://devtest.example.com.evil.example/orion'), /approved Devtest application route/);
    assert.throws(r('http://devtest.example.com/orion/x'), /must use https/);
    assert.throws(r('https://devtest.example.com/orion/x?code=abc'), /credential, token, e-mail address or sign-in parameter/);
    assert.throws(r('eyJabcdefghij.klmnopqrstu.vwxyz123456', 'Chart ID'), /credential, token/);
    assert.throws(r('qa.account@example.org', 'Chart ID'), /credential, token, e-mail/);
    assert.throws(r('two words', 'Chart ID'), /spaces/);
    assert.throws(r('x'.repeat(501), 'Chart ID'), /longer than 500/);
    assert.throws(() => resolveSupplied([{ name: 'Chart ID', value: 'a1' }, { name: 'Chart ID', value: 'a2' }], runnable, env, TEST_ENVIRONMENTS), /more than once/);
    for (const msg of [r('https://qastage.example.com/orion/secret-123'), r('two words', 'Chart ID')]) {
      try { msg(); } catch (x) { assert.ok(!(x as Error).message.includes('secret-123') && !(x as Error).message.includes('two words'), 'errors never repeat the value'); }
    }
    assert.deepEqual(resolveSupplied([{ name: 'Chart ID', value: ` ${CHART_ID} ` }, { name: 'Chart URL', value: '' }], runnable, env, TEST_ENVIRONMENTS).map((x) => [x.name, x.value, x.localCaseIds]), [['Chart ID', CHART_ID, ['TC-004']]]);
    assert.equal(maskValue('identifier', 'abc'), '…');
  });

  it('guard: a supplied token is allowed only as the whole navigation URL named by the trusted parent', () => {
    const policy = { expiresAt: new Date(Date.now() + 60_000).toISOString(), logFile: '', allowedTools: EXECUTION_TOOL_NAMES.map((t) => `mcp__playwright__${t}`), allowedHosts: ['devtest.example.com'], maxCalls: 10, snapshotMaxDepth: 6, mode: 'execution' as const, actionIds: ['TC-001-A01'], inputActionIds: [], suppliedTokens: [suppliedToken('Chart URL')] };
    const d = (input: Json) => decide(policy, 'mcp__playwright__browser_navigate', input, 0).decision;
    assert.equal(d({ sm1ActionId: 'TC-001-A01', url: suppliedToken('Chart URL') }), 'allow');
    assert.equal(d({ sm1ActionId: 'TC-001-A01', url: suppliedToken('Other') }), 'deny');
    assert.equal(d({ sm1ActionId: 'TC-001-A01', url: '\\u003csupplied:Chart URL>' }), 'allow', 'the escaped form from the prompt');
    assert.equal(d({ sm1ActionId: 'TC-001-A01', url: `https://evil.example/${suppliedToken('Chart URL')}` }), 'deny');
    assert.equal(d({ sm1ActionId: 'TC-009-A01', url: suppliedToken('Chart URL') }), 'deny', 'still needs an approved action');
    assert.equal(decide({ ...policy, suppliedTokens: undefined }, 'mcp__playwright__browser_navigate', { sm1ActionId: 'TC-001-A01', url: suppliedToken('Chart URL') }, 0).decision, 'deny', 'no token without the parent policy');
  });
});

describe('execution log (stage L1)', () => {
  const logOf = (e: Env, key: Json) => JSON.parse(readFileSync(path.join(execDir(e, key), 'execution_log.json'), 'utf8'));

  it('records every call before and after it runs, with before/after state for a data-changing action, and never the typed text or secrets', async () => {
    const e = await setup();
    let v = await approveReadOnly(e, ['TC-001']);
    v = await approveWrites(e, v);
    const browser = new ExecBrowser();
    const { engine } = engineFor(e, browser, {
      'TC-002': async (c) => {
        await c.callTool('browser_navigate', { sm1ActionId: 'TC-002-A01', url: ORION });
        await c.callTool('browser_type', { sm1ActionId: 'TC-002-A02', element: 'Search locations', target: 'e3', text: 'ab' });
        await c.callTool('browser_click', { sm1ActionId: 'TC-002-A02', element: 'Save', target: 'e2' });
        await c.callTool('browser_click', { sm1ActionId: 'TC-002-A99', element: 'Locations', target: 'e1' });
        await c.callTool('browser_click', { sm1ActionId: 'TC-002-A02', element: 'old ref', target: 'e9' });
        return report('TC-002');
      },
    });
    await engine.execute({ ...e.key, actor: ACTOR, caseIds: ['TC-002'] });
    const file = path.join(execDir(e, e.key), 'execution_log.json');
    const raw = readFileSync(file, 'utf8');
    const doc = JSON.parse(raw);
    assert.equal(doc.kind, 'gatekeeper-execution-log');
    assert.equal(doc.executionId, e.key.executionId);
    assert.equal(doc.project, 'sm1');
    assert.ok(doc.entries.length >= 4);
    assert.ok(doc.entries.every((x: Json) => x.status !== 'attempted'), 'every record is completed');
    assert.deepEqual(doc.entries.map((x: Json) => x.seq), doc.entries.map((_: unknown, i: number) => i + 1));
    const save = doc.entries.find((x: Json) => x.tool === 'browser_click' && x.target?.name === 'Save');
    assert.equal(save.status, 'succeeded');
    assert.equal(save.dataChange.classified, 'persistent');
    assert.equal(save.before.capture, 'captured');
    assert.equal(save.after.capture, 'captured');
    assert.match(save.before.evidenceId, /^EV-/);
    assert.equal(save.restoration.status, 'pending');
    assert.equal(save.recordId, null, 'a record ID is never invented');
    const denied = doc.entries.find((x: Json) => x.actionId === 'TC-002-A99');
    assert.equal(denied.status, 'denied');
    assert.equal(denied.dataChange.classified, 'none');
    const typed = doc.entries.find((x: Json) => x.tool === 'browser_type');
    assert.equal(typed.details.typed, true);
    assert.ok(!JSON.stringify(typed.details).includes('"ab"'), 'the typed text is never recorded');
    assert.ok(doc.entries.some((x: Json) => x.status === 'failed' || x.status === 'denied'), 'a stale reference is recorded');
    assert.ok(!raw.includes('qa.person@example.org') && !raw.includes('eyJabcdefghij'), 'page content and credentials never reach the log');
    // The log is separate from the existing events file, which keeps its own content.
    assert.ok(existsSync(path.join(execDir(e, e.key), 'execution-events.jsonl')));
    const view = engine.executionLog(e.key);
    assert.equal(view.problem, null);
    assert.equal(view.view!.cases.find((c) => c.localCaseId === 'TC-002')!.dataChanging, 1);
    assert.equal(view.view!.outstanding.length, 1);
    assert.equal(view.view!.allRestoredVerified, false);
    // Restoration is reported separately from the test outcome.
    assert.ok(!JSON.stringify(engine.results(e.key)).includes('restoration'), 'the test results carry no restoration status');
  });

  it('records read-only navigation as no data change and shows no outstanding changes', async () => {
    const e = await setup();
    await approveReadOnly(e, ['TC-001']);
    const browser = new ExecBrowser();
    const { engine } = engineFor(e, browser, {
      'TC-001': async (c) => { const r = await c.callTool('browser_snapshot', { sm1ActionId: 'TC-001-A01' }); evidenceOf(r); return report('TC-001'); },
    });
    await engine.execute({ ...e.key, actor: ACTOR, caseIds: ['TC-001'] });
    const log = engine.executionLog(e.key).view!;
    assert.ok(log.entries.length >= 1);
    assert.ok(log.entries.every((x) => x.dataChange.classified === 'none' && x.restoration.status === 'not_required'));
    assert.equal(log.outstanding.length, 0);
    assert.equal(log.cases[0].dataChanging, 0);
  });

  it('reports a damaged log and never repairs it, and never reads another execution’s log', async () => {
    const e = await setup();
    await approveReadOnly(e, ['TC-001']);
    const { engine } = engineFor(e, new ExecBrowser(), { 'TC-001': async () => report('TC-001') });
    assert.deepEqual(engine.executionLog(e.key), { view: null, problem: null }, 'no log before a run');
    await engine.execute({ ...e.key, actor: ACTOR, caseIds: ['TC-001'] });
    const file = path.join(execDir(e, e.key), 'execution_log.json');
    const doc = JSON.parse(readFileSync(file, 'utf8'));
    doc.executionId = 'E20260101T000000Z-aaaaaa';
    writeFileSync(file, JSON.stringify(doc));
    const r = engine.executionLog(e.key);
    assert.equal(r.view, null);
    assert.match(r.problem ?? '', /./);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).executionId, 'E20260101T000000Z-aaaaaa', 'the log was left unchanged');
  });
});


describe('Review test data in guided execution', () => {
  const VALUE = 'MRN: SEED-881841619 Visit ID: 975179093';
  const NAME = 'Review with AIEE-highlighted evidence';
  const OTHER = 'Review with multi-sentence AIEE highlight';
  const planCases = (): Json[] => plannerCases().map((c) => {
    if (c.localCaseId === 'TC-001') return { ...c, requiredData: [{ name: NAME, purpose: 'The prepared review to open', source: 'to-be-provided', identifiability: 'possible', value: '<review>' }],
      actions: [act({ kind: 'TransientInput', description: 'Search the queue for the prepared review', dataRefs: [NAME] }), readAction({ dependsOn: [1] })] };
    if (c.localCaseId === 'TC-004') return { ...c, requiredData: [{ name: OTHER, purpose: 'A review with a long highlight', source: 'existing-environment-data', identifiability: 'possible', value: '<review>' }] };
    return c;
  });
  const review = (o: { kind?: 'identifier' | 'secret'; value?: string | null; appliesTo?: string[]; unreadable?: boolean } = {}) => ({
    executeInputs: () => ({ testData: [{ dataId: 'TD-002', name: NAME, kind: o.kind ?? 'identifier' }] }),
    executionValues: (_s: number, _r: string, ids: readonly string[]) => ({
      items: ids.includes('TD-002') && o.value !== null && !o.unreadable ? [{ dataId: 'TD-002', value: o.value ?? VALUE, appliesTo: o.appliesTo ?? ['TC-001', 'TC-002', 'TC-003', 'TC-004', 'TC-005'] }] : [], missing: [], unreadable: o.unreadable ? ['TD-002'] : [],
    }),
  });
  const everyFile = (dir: string): string[] => readdirSync(dir, { recursive: true, withFileTypes: true }).filter((d) => d.isFile()).map((d) => path.join(d.parentPath, d.name));
  const agents: Record<string, Agent> = {
    'TC-001': async (c, b) => {
      const r = await c.callTool('browser_type', { sm1ActionId: 'TC-001-A01', element: 'Search locations', target: 'e3', text: suppliedToken(NAME) });
      assert.ok(!r.text.includes('881841619') && !r.text.includes('975179093'), 'masked in the response');
      assert.deepEqual(b.typed, [VALUE], 'the gateway typed the saved Review value');
      const snap = await c.callTool('browser_snapshot', { sm1ActionId: 'TC-001-A02', target: 'e6' });
      return report('TC-001', { assertions: [verified('TC-001-V01', evidenceOf(snap))] });
    },
    'TC-004': async () => report('TC-004'),
  };

  it('passes the composite MRN and Visit ID saved in Review to the agent only as a masked token, and reports the unmatched item', async () => {
    const e = await setup(planCases());
    await approveReadOnly(e, ['TC-001', 'TC-004']);
    const { engine, inputs, lines } = engineFor(e, new ExecBrowser(), agents, { deps: { reviewData: review() } });
    const a = await engine.execute({ ...e.key, actor: ACTOR, caseIds: ['TC-001', 'TC-004'] });
    assert.equal(a.cases.find((x) => x.localCaseId === 'TC-001')!.outcome, 'Passed', JSON.stringify(a.cases[0].reasons));
    const prompt = String(inputs.find((x) => x.name === 'execute-TC-001')!.prompt);
    assert.ok(prompt.includes(`supplied:${NAME}`) && prompt.includes('suppliedForThisAttempt'), 'the agent sees the token');
    assert.ok(!prompt.includes('881841619') && !prompt.includes('975179093'), 'never the value');
    const dir = execDir(e, e.key);
    for (const f of everyFile(dir)) assert.ok(!readFileSync(f, 'utf8').includes('975179093') && !readFileSync(f, 'utf8').includes('881841619'), `${path.relative(dir, f)} must not contain the value`);
    const audit = readAudit(path.join(dir, 'audit.jsonl')).entries.find((x) => x.action === 'execution-started')!;
    const d = audit.details as { suppliedData: Array<Record<string, unknown>>; reviewData: Array<Record<string, unknown>> };
    assert.deepEqual([d.suppliedData[0].origin, d.suppliedData[0].reviewDataId], ['review', 'TD-002']);
    assert.ok(d.reviewData.some((r) => r.localCaseId === 'TC-001' && r.state === 'supplied' && r.dataId === 'TD-002'));
    assert.ok(d.reviewData.some((r) => r.localCaseId === 'TC-004' && r.state === 'environment-search'), 'the unmatched item is reported, not hidden');
    assert.ok(lines.some((l) => /environment-search: TC-004 "Review with multi-sentence AIEE highlight"/.test(l)), 'and shown to the person running');
    assert.equal(a.suppliedData?.[0].masked, 'MR…93');
    assert.deepEqual(engine.reviewDataStatus(e.key)?.map((r) => [r.localCaseId, r.state]), [['TC-001', 'supplied'], ['TC-004', 'environment-search']]);
  });

  it('blocks a case whose Review value is a secret, unreadable or saved for other cases, and runs the others', async () => {
    const scenarios: Array<[Parameters<typeof review>[0], RegExp]> = [[{ kind: 'secret' }, /secret/], [{ unreadable: true }, /cannot be read/], [{ appliesTo: ['TC-009'] }, /not saved for TC-001/]];
    for (const [o, reason] of scenarios) {
      const e = await setup(planCases());
      await approveReadOnly(e, ['TC-001', 'TC-004']);
      const { engine, inputs } = engineFor(e, new ExecBrowser(), agents, { deps: { reviewData: review(o) } });
      const a = await engine.execute({ ...e.key, actor: ACTOR, caseIds: ['TC-001', 'TC-004'] });
      const c1 = a.cases.find((x) => x.localCaseId === 'TC-001')!;
      assert.equal(c1.outcome, 'Blocked');
      assert.match(c1.reasons.join(' '), reason);
      assert.deepEqual(inputs.map((x) => x.name), ['execute-TC-004'], 'the blocked case started no session');
    }
  });

  it('refuses an invalid Review value before anything runs, without repeating it', async () => {
    const e = await setup(planCases());
    await approveReadOnly(e, ['TC-001']);
    const bad = 'MRN: "SEED-881841619" <x>';
    const { engine } = engineFor(e, new ExecBrowser(), agents, { deps: { reviewData: review({ value: bad }) } });
    assert.throws(() => engine.checkSupplied(e.key, ACTOR, ['TC-001'], undefined), (err: Error) => /may contain only/.test(err.message) && !err.message.includes('881841619'));
    await assert.rejects(engine.execute({ ...e.key, actor: ACTOR, caseIds: ['TC-001'] }), (err: Error) => /may contain only/.test(err.message) && !err.message.includes('881841619'));
  });

  it('lets an explicit value of the run take precedence, and needs a strict authorized reviewer to use Review values', async () => {
    const e = await setup(planCases());
    await approveReadOnly(e, ['TC-001']);
    const { engine } = engineFor(e, new ExecBrowser(), { 'TC-001': async () => report('TC-001') }, { deps: { reviewData: review() } });
    assert.throws(() => engine.checkSupplied(e.key, 'someone-else', ['TC-001'], undefined), /authorized reviewer|not authorized/i);
    assert.deepEqual(engine.checkSupplied(e.key, ACTOR, ['TC-001'], undefined).map((x) => x.name), [NAME]);
    assert.deepEqual(engine.reviewDataStatus(e.key, ['TC-001'])?.map((r) => r.state), ['supplied']);
    assert.deepEqual(engine.checkSupplied(e.key, ACTOR, ['TC-001'], [{ name: NAME, value: 'OVERRIDE-1' }]).map((x) => [x.name, x.masked]), [[NAME, 'OV…-1']], 'the explicit value was used instead of Review and is masked');
  });

  it('uses no Review value without the Review dependency, and a Review that cannot be read is reported', async () => {
    const e = await setup(planCases());
    await approveReadOnly(e, ['TC-001']);
    const none = engineFor(e, new ExecBrowser(), agents);
    assert.deepEqual(none.engine.checkSupplied(e.key, ACTOR, ['TC-001'], undefined), []);
    const broken = engineFor(e, new ExecBrowser(), agents, { deps: { reviewData: { executeInputs: () => { throw new Error('the review record cannot be read'); }, executionValues: () => ({ items: [], missing: [], unreadable: [] }) } } });
    assert.equal(broken.engine.reviewDataStatus(e.key), null);
    assert.throws(() => broken.engine.checkSupplied(e.key, ACTOR, ['TC-001'], undefined), /could not be read/);
  });
});

function readdirOf(dir: string): string[] { return existsSync(dir) ? readdirSync(dir) : []; }

// ------------------------------------------------------------------ Execute story mode: ownership of the supplied test data

const STORY_PAGE = [
  '### Page', `- Page URL: ${ORION}`, '- Page Title: App', '### Snapshot',
  '- main [ref=e0]:',
  '  - row "Registry entry SEED-1" [ref=e20]:',
  '    - cell "Visit 975179093" [ref=e21]',
  '    - button "Save" [ref=e22]',
  '    - button "Delete" [ref=e23]',
  '    - checkbox "Flag" [ref=e24]',
  '    - textbox "Note" [ref=e25]',
  '    - button "Add evidence" [ref=e26]',
  '  - row "Registry entry 5555" [ref=e30]:',
  '    - cell "Visit 123456789" [ref=e31]',
  '    - button "Save" [ref=e32]',
  '    - button "Delete" [ref=e33]',
  '  - group "Details 975179093" [ref=e50]:',
  '    - button "Save details" [ref=e51]',
  '  - button "Save page" [ref=e40]',
  '  - searchbox "Search" [ref=e41]',
  '  - button "Open details" [ref=e42]',
  '  - text: Visit 975179093 is mentioned elsewhere on the page',
].join('\n');

class StoryBrowser {
  calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  page = STORY_PAGE;
  /** Page shown after a click on the "Add evidence" control (a new record with a new identifier). */
  afterAdd: string | null = null;
  call(name: string, args: Record<string, unknown>): McpCallResult {
    const ok = (t: string, isError = false): McpCallResult => ({ isError, content: [{ type: 'text', text: t }], text: t });
    if (name === 'browser_tabs') return ok(`### Result\n- 0: (current) [App](${ORION})`);
    if (name === 'browser_snapshot') {
      if (args.target !== undefined) { const line = this.page.split('\n').find((l) => l.includes(`[ref=${String(args.target)}]`)); return line ? ok(`${line.trim()}\n### Page\n- Page URL: ${ORION}`) : ok('Error: Ref not found in the current page snapshot.', true); }
      return ok(this.page);
    }
    this.calls.push({ name, args });
    if (name === 'browser_click' && args.target === 'e26' && this.afterAdd) this.page = this.afterAdd;
    return ok(`### Page\n- Page URL: ${ORION}\n- Page Title: App`);
  }
  performed(): string[] { return this.calls.map((c) => `${c.name}:${String(c.args.target ?? c.args.key ?? '')}`); }
}

function storyGateway(browser: StoryBrowser, supplied = [{ name: 'Visit', value: 'MRN: SEED-1 Visit ID: 975179093' }]) {
  return new ExecutionGateway({ callTool: async (n, a = {}) => browser.call(n, a), listTools: async () => TOOL_LIST }, {
    environment: TEST_ENVIRONMENTS.devtest, policy: TEST_ENVIRONMENTS, localCaseId: '-', actions: [], maxCalls: 100, snapshotMaxDepth: 6, literals: [], timeoutMs: 1000,
    supplied, story: { steps: [{ order: 1, dataRefs: ['Visit'] }, { order: 2, dataRefs: [] }] },
  }, { saveEvidence: () => 'EV-001-0001', onEvent: () => {}, authCheckpoint: async () => false, locateScreenshot: () => null });
}

describe('Execute story mode: the gateway allows writes only on records the supplied test data owns', () => {
  const click = (gw: ExecutionGateway, ref: string, extra: Record<string, unknown> = {}) => gw.call('browser_click', { sm1ActionId: 'STEP-1', target: ref, ...extra });

  it('ownership helpers: exact identifiers only, in the nearest record context only', () => {
    assert.deepEqual(ownershipTokens('MRN: SEED-1 Visit ID: 975179093').sort(), ['975179093', 'MRN: SEED-1 Visit ID: 975179093', 'SEED-1'].sort());
    assert.deepEqual(ownershipTokens('Active'), [], 'a short generic value identifies nothing');
    assert.deepEqual(ownershipTokens('42'), []);
    assert.ok(containsToken('Visit 975179093 here', '975179093'));
    assert.ok(!containsToken('Visit 9751790931 here', '975179093'), 'not a part of a longer number');
    assert.ok(!containsToken('seed-1', 'SEED-1'), 'case-sensitive, no similar names');
    const ctx = recordContextText(STORY_PAGE, 'e22')!;
    assert.match(ctx, /SEED-1/);
    assert.doesNotMatch(ctx, /5555|elsewhere/);
    assert.equal(recordContextText(STORY_PAGE, 'e40'), null, 'a control outside any record context has none');
    assert.equal(recordContextText(STORY_PAGE, 'e51'), null, 'a plain group is not a record context');
    assert.equal(recordContextText(STORY_PAGE, 'e999'), null);
  });

  it('allows create, edit, update and delete on the supplied record and refuses them on any other record', async () => {
    const b = new StoryBrowser();
    const gw = storyGateway(b);
    for (const ref of ['e22', 'e23', 'e24']) assert.equal((await click(gw, ref)).isError, false, `owned ${ref}`);
    for (const ref of ['e32', 'e33']) {
      const r = await click(gw, ref);
      assert.equal(r.isError, true, `other record ${ref}`);
      assert.match(r.text, /ownership of the target record could not be established/);
    }
    assert.deepEqual(b.performed(), ['browser_click:e22', 'browser_click:e23', 'browser_click:e24'], 'nothing was clicked on the other record');
  });

  it('fails closed: a value elsewhere on the page, a plain group, a control with no record context, a missing target and a missing snapshot are not ownership', async () => {
    const b = new StoryBrowser();
    const gw = storyGateway(b);
    for (const ref of ['e40', 'e51', 'e999']) assert.equal((await click(gw, ref)).isError, true, ref);
    const none = storyGateway(new StoryBrowser(), []);
    assert.equal((await click(none, 'e22')).isError, true, 'no supplied test data: nothing is owned');
    const broken = new StoryBrowser();
    const bg = storyGateway(broken);
    const real = broken.call.bind(broken);
    broken.call = (n, a) => (n === 'browser_snapshot' && a.target === undefined ? { isError: true, content: [], text: 'x' } : real(n, a));
    assert.equal((await click(bg, 'e22')).isError, true, 'the page snapshot could not be taken');
    assert.deepEqual(b.performed(), []);
    assert.deepEqual(broken.performed(), []);
  });

  it('never matches similar or partial text', async () => {
    const b = new StoryBrowser();
    b.page = STORY_PAGE.replace('SEED-1', 'seed-1').replace('975179093', '9751790931');
    assert.equal((await click(storyGateway(b), 'e22')).isError, true);
    assert.deepEqual(b.performed(), []);
  });

  it('allows read-only actions on any data: navigation, display, search, typing and snapshots', async () => {
    const b = new StoryBrowser();
    const gw = storyGateway(b);
    assert.equal((await click(gw, 'e42')).isError, false, 'a navigational control on a page with no supplied data');
    assert.equal((await gw.call('browser_type', { sm1ActionId: 'STEP-2', target: 'e41', text: 'abc' })).isError, false, 'typing in a search box');
    assert.equal((await gw.call('browser_type', { sm1ActionId: 'STEP-2', target: 'e41', text: 'abc', submit: true })).isError, false, 'a search that submits');
    assert.equal((await gw.call('browser_snapshot', { sm1ActionId: 'STEP-2', depth: 3 })).isError, false);
    assert.equal((await gw.call('browser_press_key', { sm1ActionId: 'STEP-2', key: 'ArrowDown' })).isError, false);
  });

  it('refuses Enter and a typed submit outside a search box on other data, and allows the submit on an owned record', async () => {
    const b = new StoryBrowser();
    b.page = STORY_PAGE.replace('    - textbox "Note" [ref=e25]', '    - textbox "Note" [ref=e25]').concat('\n  - textbox "Other note" [ref=e60]');
    const gw = storyGateway(b);
    assert.match((await gw.call('browser_press_key', { sm1ActionId: 'STEP-1', key: 'Enter' })).text, /Enter can submit a form/);
    assert.equal((await gw.call('browser_type', { sm1ActionId: 'STEP-1', target: 'e60', text: 'x', submit: true })).isError, true, 'a submit with no owned record context');
    assert.equal((await gw.call('browser_type', { sm1ActionId: 'STEP-1', target: 'e25', text: 'x', submit: true })).isError, false, 'a submit inside the supplied record');
    assert.equal((await gw.call('browser_type', { sm1ActionId: 'STEP-1', target: 'e60', text: 'x' })).isError, false, 'typing without submitting is not a write');
  });

  it('a step number is only a label: an unknown step is refused, and a known one grants nothing on other data', async () => {
    const gw = storyGateway(new StoryBrowser());
    assert.match((await gw.call('browser_click', { sm1ActionId: 'STEP-99', target: 'e22' })).text, /must name a step of the execution story/);
    assert.match((await gw.call('browser_click', { sm1ActionId: 'TC-001-A01', target: 'e22' })).text, /must name a step of the execution story/);
    assert.match((await click(gw, 'e32')).text, /ownership of the target record/);
  });

  it('a record created in this execution is owned only when its new identifier is observed', async () => {
    const b = new StoryBrowser();
    b.afterAdd = STORY_PAGE.replace('    - button "Add evidence" [ref=e26]', '    - button "Add evidence" [ref=e26]\n  - row "Evidence EV-77001" [ref=e70]:\n    - button "Save evidence" [ref=e71]');
    const gw = storyGateway(b);
    assert.equal((await click(gw, 'e71')).isError, true, 'before creation the record is not known');
    assert.equal((await click(gw, 'e26')).isError, false, 'adding inside the supplied record is allowed');
    assert.equal((await click(gw, 'e71')).isError, false, 'the created record, with its observed identifier, is now owned');
    // creation whose identifier is not observed leaves nothing owned
    const c = new StoryBrowser();
    c.afterAdd = STORY_PAGE.replace('    - button "Add evidence" [ref=e26]', '    - button "Add evidence" [ref=e26]\n  - row "Evidence entry" [ref=e70]:\n    - button "Save evidence" [ref=e71]');
    const g2 = storyGateway(c);
    assert.equal((await click(g2, 'e26')).isError, false);
    assert.equal((await click(g2, 'e71')).isError, true, 'no identifier observed: later writes are refused');
  });

  it('keeps the unrelated protections: credentials, session controls, withheld tools and the e-mail check', async () => {
    const b = new StoryBrowser();
    b.page = STORY_PAGE.concat('\n  - button "Sign out" [ref=e80]\n  - textbox "Password" [ref=e81]');
    const gw = storyGateway(b);
    assert.match((await click(gw, 'e80')).text, /session controls/);
    assert.match((await gw.call('browser_type', { sm1ActionId: 'STEP-1', target: 'e81', text: 'x' })).text, /credential fields/);
    assert.match((await gw.call('browser_evaluate', { sm1ActionId: 'STEP-1', function: '1' })).text, /not available/);
    assert.match((await gw.call('browser_navigate', { sm1ActionId: 'STEP-1', url: 'https://example.org/' })).text, /navigation is limited/);
  });

  it('the old plan mode is unchanged: no story option means an approved sm1ActionId is still required', async () => {
    const b = new StoryBrowser();
    const gw = new ExecutionGateway({ callTool: async (n, a = {}) => b.call(n, a), listTools: async () => TOOL_LIST }, {
      environment: TEST_ENVIRONMENTS.devtest, policy: TEST_ENVIRONMENTS, localCaseId: 'TC-001', actions: [{ actionId: 'TC-001-A01', kind: 'Read', description: 'read', approved: true, destructiveApproved: false, isCleanup: false }], maxCalls: 10, snapshotMaxDepth: 6, literals: [], timeoutMs: 1000,
    }, { saveEvidence: () => 'EV-001-0001', onEvent: () => {}, authCheckpoint: async () => false, locateScreenshot: () => null });
    assert.match((await gw.call('browser_click', { sm1ActionId: 'STEP-1', target: 'e22' })).text, /must name an action of TC-001 in the approved plan/);
    assert.match((await gw.call('browser_click', { sm1ActionId: 'TC-001-A01', target: 'e22' })).text, /may save or change application data|delete/);
    assert.deepEqual(b.performed(), []);
  });
});
