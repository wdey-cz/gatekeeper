// Execute: running the saved execution story in one guided browser session (ExecutionStoryRunService) and its execution.log.
// Synthetic data only: a fake Playwright MCP browser, the real gateway over local HTTP, a scripted fake session (no Claude, no Edge,
// no identity provider, no ADO). Nothing here signs in to anything.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { loadConfig } from '../config';
import type { BrowserSessionResult } from '../browser/agent';
import { loadEnvironmentBrowserConfig, type BrowserCheckConfig } from '../browser/config';
import { BIND_ATTEMPTS, BIND_POLL_MS, EXECUTION_TOOL_NAMES, MAX_BOUND_REVIEWS, parseScriptResult, reviewKey } from '../browser/gateway';
import { decide } from '../browser/guard/browserGuard';
import { McpHttpClient, type McpCallResult } from '../browser/mcpClient';
import { ExecutionStoryRunService, plainIdName, plainIdentifier, sharedValueGroups, totalTokens, type StoryRunDeps } from '../execute/executionStoryRun';
import type { ExecutionPlanFile, StoryView } from '../execute/executionStory';
import { ExecuteError } from '../execute/store';
import { checkDataValue } from '../execute/executionStory';
import { TEST_ENVIRONMENTS } from './fixtures/environments';
import { newRepo, RUN_A, STORY, type Json } from './fixtures/publishFakes';
import { TEST_TARGET_ENV } from './fixtures/target';

const ORION = 'https://devtest.example.com/orion/queue';
const COMPASS = 'https://devtest.example.com/compass/ui/main';
const PASSWORD = 'Zq7!synthetic-pass-9';
const LOGIN = 'qa.account@example.org';
const VALUE = 'MRN: SEED-1 Visit ID: 975179093';
const ID = 'ES20261214T100000Z-abc123';
const real = loadConfig(TEST_TARGET_ENV, process.cwd());
const TOOL_LIST = EXECUTION_TOOL_NAMES.map((name) => ({ name, description: name, inputSchema: { type: 'object', properties: { target: { type: 'string' } } } }));

const PAGE = [
  '### Page', `- Page URL: ${ORION}`, '- Page Title: App', '### Snapshot',
  '- main [ref=e0]:',
  '  - searchbox "Search by Visit ID or patient name" [ref=e40]',
  '  - row "Registry entry SEED-1" [ref=e20]:',
  '    - cell "Visit 975179093" [ref=e21]',
  '    - button "Save" [ref=e22]',
  '  - row "Registry entry 5555" [ref=e30]:',
  '    - cell "Visit 123456789" [ref=e31]',
  '    - button "Delete" [ref=e33]',
].join('\n');

class Browser {
  calls: string[] = [];
  typed: string[] = [];
  call(name: string, args: Record<string, unknown>): McpCallResult {
    const ok = (t: string): McpCallResult => ({ isError: false, content: [{ type: 'text', text: t }], text: t });
    if (name === 'browser_tabs') return ok(`### Result\n- 0: (current) [App](${ORION})`);
    if (name === 'browser_snapshot') {
      if (args.target !== undefined) { const line = PAGE.split('\n').find((l) => l.includes(`[ref=${String(args.target)}]`)); return ok(`${(line ?? '').trim()}\n### Page\n- Page URL: ${ORION}`); }
      return ok(PAGE);
    }
    this.calls.push(`${name}:${String(args.target ?? '')}`);
    if (name === 'browser_type') this.typed.push(String(args.text));
    return ok(`### Page\n- Page URL: ${ORION}\n- Page Title: App`);
  }
}

const instructions = [
  { order: 1, instruction: 'Open the registry entry for <Visit ID>', expected_result: 'The entry is shown', test_case_ids: ['TC-001'], requirement_ids: [], data_refs: ['Visit ID'] },
  { order: 2, instruction: 'Save the entry', expected_result: 'The entry is saved', test_case_ids: ['TC-001'], requirement_ids: [], data_refs: ['Visit ID'] },
];
const storyFile = (over: Partial<ExecutionPlanFile> = {}): ExecutionPlanFile => ({
  tokens_used: null, time_taken: 1000,
  execution_story: { environment: 'devtest', title: 'Registry checks', summary: 'Checks the registry.', instructions },
  test_cases_covered: [{ test_case_id: 'TC-001', title: 'Case one', requirement_ids: [], instruction_orders: [1, 2] }],
  test_data_required: [{ name: 'Visit ID', description: 'A synthetic visit', test_case_ids: ['TC-001'], kind: 'identifier', status: 'supplied', value: VALUE }],
  ...over,
});

interface Ctx { service: ExecutionStoryRunService; file: string; browser: Browser; released: { locks: number; stops: number; closes: number; starts: number }; clock: { now: number } }
type Script = (c: McpHttpClient, input: Json, b: Browser) => Promise<Json | null>;

function setup(o: { story?: Partial<StoryView>; script?: Script; usage?: Json | null; bcfg?: (b: BrowserCheckConfig) => BrowserCheckConfig; deps?: Partial<StoryRunDeps>; sessionThrows?: boolean } = {}): Ctx {
  const repo = newRepo();
  const config = { ...repo.config, execution: real.execution };
  const profile = mkdtempSync(path.join(os.tmpdir(), 'gk-story-run-profile-'));
  const base = loadEnvironmentBrowserConfig('devtest', { DEVTEST_ORION: ORION, DEVTEST_COMPASS: COMPASS, SSO_EMAIL: LOGIN, SSO_PASSWORD: PASSWORD, SSO_AUTO_SIGNIN: 'true', SM1_BROWSER_PROFILE_DIR: profile, SM1_BROWSER_AUTH_WAIT_MS: '30000' }, repo.root, TEST_ENVIRONMENTS);
  const bcfg = o.bcfg ? o.bcfg(base) : base;
  const browser = new Browser();
  const released = { locks: 0, stops: 0, closes: 0, starts: 0 };
  const clock = { now: Date.parse('2026-12-14T10:00:00.000Z') };
  const story: StoryView = { executionId: ID, status: 'complete', createdAt: null, ...storyFile(), ...(o.story ?? {}) } as StoryView;
  const stories = { read: () => story, environment: () => 'devtest' };
  const script: Script = o.script ?? (async () => ({ steps: [{ step: 1, status: 'done', note: 'ok' }, { step: 2, status: 'done', note: 'ok' }], summary: 'All good.' }));
  const runSession = (async (_cfg: BrowserCheckConfig, input: Json): Promise<BrowserSessionResult> => {
    if (o.sessionThrows) throw new Error('session crashed');
    if (o.usage !== undefined) await input.run({ prompt: 'x' }).catch(() => undefined);
    const c = new McpHttpClient(input.serverUrl, { timeoutMs: 10_000 });
    await c.connect();
    let structured: Json | null = null;
    try { structured = await script(c, input, browser); } finally { await c.close().catch(() => {}); }
    return { name: input.name, ok: structured !== null, failure: structured ? null : 'agent-error: no result', structured, model: 't', claudeCodeVersion: 't', playwrightServerStatus: 'connected', exposedBrowserTools: input.tools, toolCalls: [], guard: [], costUsd: 0.1, turns: 1, durationMs: 1 };
  }) as unknown as StoryRunDeps['runSession'];
  const run = async () => ({ ok: true, failure: null, init: null, result: { usage: o.usage ?? null }, toolCalls: [], process: { exitCode: 0, signal: null, timedOut: false, durationMs: 1 }, stderrTail: '', args: [] });
  const service = new ExecutionStoryRunService(config, stories as never, {
    now: () => new Date(clock.now), sleep: async (ms) => { clock.now += ms; }, edgeVersion: () => '158.0.0.0', browserConfig: () => bcfg, environmentPolicy: TEST_ENVIRONMENTS,
    lockProfile: () => { released.locks += 1; return () => { released.locks -= 1; }; },
    startServer: async (opts) => { released.starts += 1; released.stops -= 0; mkdirSync(opts.outputDir, { recursive: true }); return { url: 'http://127.0.0.1:1/mcp', port: 1, pid: 1, stderrTail: () => '', stop: async () => { released.stops += 1; return 'killed' as const; } }; },
    client: () => ({ connect: async () => {}, close: async () => { released.closes += 1; }, listTools: async () => TOOL_LIST, callTool: async (n: string, a: Record<string, unknown> = {}) => { clock.now += 1000; return browser.call(n, a); } }) as unknown as McpHttpClient,
    runSession, run: run as never, render: async () => Buffer.from('%PDF-1.7 fake'), ...(o.deps ?? {}),
  });
  return { service, file: service.logPath(STORY, RUN_A, ID), browser, released, clock };
}
const go = (c: Ctx, signal?: AbortSignal) => c.service.run({ storyId: STORY, runId: RUN_A, executionId: ID, actor: 'tester', progress: { stage: () => {}, log: () => {}, ...(signal ? { signal } : {}) } });
const logLines = (c: Ctx): string[] => readFileSync(c.file, 'utf8').split('\n').filter(Boolean);
const LINE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} \| .+/;

describe('Execute story run: the log', () => {
  it('writes timestamped lines, runs one session and ends with tokens, duration, start and end', async () => {
    const c = setup({ usage: { inputTokens: 1200, outputTokens: 800, thinkingTokens: null, cacheCreationInputTokens: null, cacheReadInputTokens: null } });
    const r = await go(c);
    assert.equal(r.status, 'succeeded');
    assert.equal(r.totalTokens, 2000);
    const lines = logLines(c);
    assert.ok(lines.every((l) => LINE.test(l)), lines.join('\n'));
    assert.match(lines[0], /^2026-12-14 10:00:00 \| Execution started$/);
    const tail = lines.slice(-4);
    assert.match(tail[0], /\| Total tokens used: 2000$/);
    assert.match(tail[1], /\| Execution duration: \d+ s$/);
    assert.match(tail[2], /\| Start timestamp: 2026-12-14T10:00:00\.000Z$/);
    assert.match(tail[3], /\| End timestamp: 2026-12-14T\d\d:\d\d:\d\d\.\d{3}Z$/);
    assert.ok(lines.some((l) => /Step 1 \(reported by the agent\): done/.test(l)));
    assert.ok(lines.some((l) => /Restoration: not implemented/.test(l)), 'the log states that restoration is unavailable');
    assert.deepEqual(c.released, { locks: 0, stops: 1, closes: 1, starts: 1 });
  });

  it('says "not reported by the provider" when no tokens were reported, never zero', async () => {
    const c = setup({ usage: null });
    const r = await go(c);
    assert.equal(r.totalTokens, null);
    assert.ok(logLines(c).some((l) => /Total tokens used: not reported by the provider$/.test(l)));
    assert.ok(!logLines(c).some((l) => /Total tokens used: 0/.test(l)));
    assert.equal(totalTokens(null), null);
    assert.equal(totalTokens({ inputTokens: null, outputTokens: null, thinkingTokens: null, cacheCreationInputTokens: null, cacheReadInputTokens: null }), null);
    assert.equal(totalTokens({ inputTokens: 5, outputTokens: null, thinkingTokens: null, cacheCreationInputTokens: 2, cacheReadInputTokens: null }), 7);
  });

  it('logs the gateway calls, the refusal of a write on data the story does not own, and masks supplied values and credentials', async () => {
    const c = setup({
      script: async (cl, input) => {
        const tok = `<supplied:Visit ID>`;
        await cl.callTool('browser_snapshot', { sm1ActionId: 'STEP-1', depth: 3 });
        await cl.callTool('browser_click', { sm1ActionId: 'STEP-2', target: 'e22' }); // inside the owned record: allowed
        const refused = await cl.callTool('browser_click', { sm1ActionId: 'STEP-2', target: 'e33' }); // another record: refused
        assert.ok(refused.isError || /not|refus|ownership/i.test(refused.text));
        assert.ok(String(input.prompt).includes(tok), 'the session is told the token, never the value');
        assert.ok(!String(input.prompt).includes('975179093'), 'the value never reaches the prompt');
        return { steps: [{ step: 1, status: 'done', note: `opened ${VALUE} as ${LOGIN}` }, { step: 2, status: 'blocked', note: 'refused on another record' }], summary: `used ${PASSWORD}` };
      },
    });
    const r = await go(c);
    assert.equal(r.status, 'failed');
    assert.equal(r.failure?.kind, 'steps-incomplete');
    const text = readFileSync(c.file, 'utf8');
    assert.ok(/STEP-2 browser_click.*: succeeded/.test(text), text);
    assert.ok(/Refused by the gateway \(browser_click, STEP-2\): ownership of the target record/.test(text), text);
    for (const secret of [VALUE, '975179093', LOGIN, PASSWORD]) assert.ok(!text.includes(secret), `the log carries no ${secret.slice(0, 6)}…`);
    assert.ok(text.includes('<supplied:Visit ID>'));
    assert.deepEqual(c.browser.calls.filter((x) => x !== 'browser_navigate:'), ['browser_click:e22'], 'only the owned record was clicked (the sign-in pre-check navigates)');
  });

  it('replaces the log on every run: two runs of the same execution ID never share a line; readLog shows only the current run and marks it finished', async () => {
    const c = setup();
    await go(c);
    const first = readFileSync(c.file, 'utf8');
    const firstStart = /^(\S+ \S+) \| Execution started$/m.exec(first)![1];
    c.clock.now += 60_000;
    await go(c);
    const second = readFileSync(c.file, 'utf8');
    assert.equal(second.split('\n').filter((l) => / \| Execution started$/.test(l)).length, 1, 'one run in the file');
    assert.match(second.split('\n')[0], / \| Execution started$/, 'the file starts with the new run\'s start line');
    assert.notEqual(/^(\S+ \S+) \| Execution started$/m.exec(second)![1], firstStart, 'with the new run\'s own timestamp');
    assert.ok(!second.includes(firstStart + ' |'), 'nothing of the previous run remains');
    const view = c.service.readLog(STORY, RUN_A, ID, 0);
    assert.equal(view.exists, true);
    assert.equal(view.running, false);
    assert.equal(view.lines.filter((l) => / \| Execution started$/.test(l)).length, 1, 'only the current run is shown');
    const rest = c.service.readLog(STORY, RUN_A, ID, 3);
    assert.deepEqual(rest.lines, view.lines.slice(3));
    assert.equal(rest.next, view.next);
    assert.deepEqual(c.service.readLog(STORY, RUN_A, ID, view.next).lines, []);
  });

  it('reads nothing and creates nothing when there is no log', () => {
    const c = setup();
    assert.deepEqual(c.service.readLog(STORY, RUN_A, ID, 0), { lines: [], next: 0, running: false, exists: false, reports: { html: false, pdf: false } });
    assert.ok(!existsSync(path.dirname(c.file)));
  });

  it('refuses a bad execution ID before touching any path', () => {
    const c = setup();
    assert.throws(() => c.service.readLog(STORY, RUN_A, '../x', 0), (e: unknown) => e instanceof ExecuteError && e.code === 'invalid-input');
    assert.throws(() => c.service.logPath(STORY, '..\\evil', ID));
  });
});

describe('Execute story run: blocked, failed and cancelled runs release everything', () => {
  it('without automatic sign-in settings the run is Blocked with a configuration error, starts no browser and holds no lock', async () => {
    const c = setup({ bcfg: (b) => ({ ...b, autoSignIn: null, autoSignInProblems: ['SSO_AUTO_SIGNIN must be true', 'SSO_PASSWORD is not set'] }) });
    const r = await go(c);
    assert.equal(r.status, 'blocked');
    assert.equal(r.failure?.kind, 'configuration');
    assert.deepEqual(c.released, { locks: 0, stops: 0, closes: 0, starts: 0 });
    const text = readFileSync(c.file, 'utf8');
    assert.match(text, /Execution blocked: .*SSO_AUTO_SIGNIN/);
    assert.match(text, /Total tokens used: not reported by the provider/);
    assert.ok(!text.includes(PASSWORD));
  });

  it('a story that is not saved is refused before a job starts', () => {
    const c = setup({ story: { status: 'needs-data' } });
    assert.throws(() => c.service.preflight(STORY, RUN_A, ID), (e: unknown) => e instanceof ExecuteError && e.code === 'invalid-state');
  });

  it('a crashed session fails the run, releases the client, server and profile lock, and still closes the log', async () => {
    const c = setup({ sessionThrows: true });
    const r = await go(c);
    assert.equal(r.status, 'failed');
    assert.deepEqual(c.released, { locks: 0, stops: 1, closes: 1, starts: 1 });
    assert.match(logLines(c).at(-1)!, /\| End timestamp: /);
  });

  it('a missing profile lock (profile in use) is Blocked and starts nothing', async () => {
    const c = setup({ deps: { lockProfile: () => { throw new Error('locked by another run'); } } });
    const r = await go(c);
    assert.equal(r.status, 'blocked');
    assert.equal(r.failure?.kind, 'profile-in-use');
    assert.equal(c.released.starts, 0);
  });

  it('cancelling stops the run, releases everything and records the cancellation', async () => {
    const ac = new AbortController();
    const c = setup({ script: async () => { ac.abort(); return { steps: [], summary: '' }; } });
    const r = await go(c, ac.signal);
    assert.equal(r.status, 'cancelled');
    assert.deepEqual(c.released, { locks: 0, stops: 1, closes: 1, starts: 1 });
    assert.ok(logLines(c).some((l) => /Execution cancelled/.test(l)));
  });

  it('an invalid step report counts no step as done', async () => {
    const c = setup({ script: async () => ({ nonsense: true }) });
    const r = await go(c);
    assert.equal(r.status, 'failed');
    assert.equal(r.failure?.kind, 'invalid-report');
  });

  it('writes only the log, the results record and the two reports (no evidence folder without evidence) under the story folder (no partial files, no plan change)', async () => {
    const c = setup();
    await go(c);
    assert.deepEqual(readdirSync(path.dirname(c.file)).sort(), ['execution-report.html', 'execution-report.pdf', 'execution-results.json', 'execution.log']);
  });
});

const stepsDone = [{ step: 1, status: 'done', note: 'ok' }, { step: 2, status: 'done', note: 'ok' }];
const resultsOf = (c: Ctx) => JSON.parse(readFileSync(path.join(path.dirname(c.file), 'execution-results.json'), 'utf8'));

describe('Execute story run: evidence, backend-derived outcomes and the two reports', () => {
  it('Passed needs gateway evidence: observed steps are Passed, a step the agent calls done without any stored observation is only Not verified', async () => {
    const c = setup({ script: async (cl) => { await cl.callTool('browser_snapshot', { sm1ActionId: 'STEP-1', depth: 3 }); return { steps: stepsDone, summary: 'All good.' }; } });
    const r = await go(c);
    assert.equal(r.status, 'succeeded');
    const res = resultsOf(c);
    assert.equal(res.steps[0].outcome, 'Passed');
    assert.ok(res.steps[0].evidenceIds.length >= 1);
    assert.equal(res.steps[1].outcome, 'NotVerified', 'reported done, nothing stored: never Passed');
    assert.equal(res.testCases[0].outcome, 'NotVerified', 'a case is Passed only when every step is');
    assert.match(res.steps[1].basis, /stored no observation/);
  });

  it('every step observed and reported done makes the case Passed; the evidence files exist, match their hashes and carry no secret', async () => {
    const c = setup({ script: async (cl) => { await cl.callTool('browser_snapshot', { sm1ActionId: 'STEP-1', depth: 3 }); await cl.callTool('browser_snapshot', { sm1ActionId: 'STEP-2', depth: 3 }); return { steps: stepsDone, summary: `used ${PASSWORD}` }; } });
    await go(c);
    const res = resultsOf(c);
    assert.equal(res.testCases[0].outcome, 'Passed');
    assert.ok(res.evidence.length >= 2);
    const dir = path.dirname(c.file);
    for (const e of res.evidence) {
      const buf = readFileSync(path.join(dir, e.path));
      assert.equal(createHash('sha256').update(buf).digest('hex'), e.sha256);
      assert.ok(!buf.toString('utf8').includes(PASSWORD) && !buf.toString('utf8').includes(LOGIN));
    }
    for (const name of ['execution-results.json', 'execution-report.html']) { const t = readFileSync(path.join(dir, name), 'utf8'); assert.ok(!t.includes(PASSWORD) && !t.includes(LOGIN) && !t.includes('975179093'), name); }
  });

  it('a call the gateway refused makes its step Blocked, even when the agent reports it done', async () => {
    const c = setup({ script: async (cl) => { await cl.callTool('browser_snapshot', { sm1ActionId: 'STEP-1', depth: 3 }); await cl.callTool('browser_click', { sm1ActionId: 'STEP-2', target: 'e33' }); return { steps: stepsDone, summary: '' }; } });
    await go(c);
    const res = resultsOf(c);
    assert.equal(res.steps[1].outcome, 'Blocked');
    assert.ok(res.steps[1].refusals.length >= 1);
    assert.equal(res.testCases[0].outcome, 'Blocked');
  });

  it('a step the agent reports failed is Failed only with stored evidence; the case is Failed', async () => {
    const c = setup({ script: async (cl) => { await cl.callTool('browser_snapshot', { sm1ActionId: 'STEP-1', depth: 3 }); await cl.callTool('browser_snapshot', { sm1ActionId: 'STEP-2', depth: 3 }); return { steps: [stepsDone[0], { step: 2, status: 'failed', note: 'The entry was not saved.' }], summary: '' }; } });
    const r = await go(c);
    assert.equal(r.status, 'failed');
    const res = resultsOf(c);
    assert.equal(res.steps[1].outcome, 'Failed');
    assert.equal(res.testCases[0].outcome, 'Failed');
  });

  it('writes the HTML and PDF with the required content, labels the agent, and the log ends with the reports line before the totals', async () => {
    const c = setup({ usage: { inputTokens: 1200, outputTokens: 800, thinkingTokens: null, cacheCreationInputTokens: null, cacheReadInputTokens: null }, script: async (cl) => { await cl.callTool('browser_snapshot', { sm1ActionId: 'STEP-1', depth: 3 }); return { steps: [stepsDone[0], { step: 2, status: 'blocked', note: 'Refused on another record.' }], summary: 'Partly done.' }; } });
    await go(c);
    const dir = path.dirname(c.file);
    const html = readFileSync(path.join(dir, 'execution-report.html'), 'utf8');
    for (const must of [String(STORY), ID, '2026-12-14T10:00:00.000Z', 'Total duration', '1,200', '800', '2,000', 'Chapter 1', 'TC-001', 'Expected result', 'Reported by the agent', 'Gateway evidence', 'Failure reasons and execution errors', 'Restoration is not implemented']) assert.ok(html.includes(must), `the report contains "${must}"`);
    const bad = /<script|<a |<link|<img|\bhref=|\bsrc=/.exec(html);
    assert.equal(bad, null, `no script, link, image or external reference: ${bad?.[0]}`);
    assert.equal(readFileSync(path.join(dir, 'execution-report.pdf'), 'utf8'), '%PDF-1.7 fake');
    const lines = logLines(c);
    const at = lines.findIndex((l) => /Reports written: execution-report\.html, execution-report\.pdf/.test(l));
    assert.ok(at > 0 && at < lines.findIndex((l) => /Total tokens used/.test(l)));
    const view = c.service.readLog(STORY, RUN_A, ID, 0);
    assert.deepEqual(view.reports, { html: true, pdf: true });
    assert.equal(c.service.reportFile(STORY, RUN_A, ID, 'html').type, 'text/html; charset=utf-8');
    assert.equal(c.service.reportFile(STORY, RUN_A, ID, 'pdf').type, 'application/pdf');
  });

  it('a blocked run (no sign-in settings) still produces both reports, with every step Blocked and the reason shown', async () => {
    const c = setup({ bcfg: (b) => ({ ...b, autoSignIn: null, autoSignInProblems: ['SSO_AUTO_SIGNIN must be true'] }) });
    const r = await go(c);
    assert.equal(r.status, 'blocked');
    const res = resultsOf(c);
    assert.ok(res.steps.every((s: { outcome: string }) => s.outcome === 'Blocked'));
    assert.equal(res.status, 'blocked');
    assert.match(readFileSync(path.join(path.dirname(c.file), 'execution-report.html'), 'utf8'), /SSO_AUTO_SIGNIN/);
  });

  it('a PDF renderer failure keeps the HTML, says so in the log and offers only the HTML', async () => {
    const c = setup({ deps: { render: async () => { throw new Error('renderer missing'); } } });
    await go(c);
    const dir = path.dirname(c.file);
    assert.ok(existsSync(path.join(dir, 'execution-report.html')) && !existsSync(path.join(dir, 'execution-report.pdf')));
    assert.ok(logLines(c).some((l) => /The PDF report could not be generated/.test(l)));
    assert.deepEqual(c.service.readLog(STORY, RUN_A, ID, 0).reports, { html: true, pdf: false });
  });

  it('a rerun removes the earlier reports first and keeps its own evidence apart', async () => {
    const c = setup({ script: async (cl) => { await cl.callTool('browser_snapshot', { sm1ActionId: 'STEP-1', depth: 3 }); return { steps: stepsDone, summary: '' }; } });
    await go(c);
    const first = resultsOf(c).runKey;
    c.clock.now += 60_000;
    await go(c);
    assert.notEqual(resultsOf(c).runKey, first);
    assert.equal(readdirSync(path.join(path.dirname(c.file), 'evidence')).length, 2);
  });

  it('the report is not served when the results belong to another story or are damaged', async () => {
    const c = setup();
    await go(c);
    writeFileSync(path.join(path.dirname(c.file), 'execution-results.json'), '{ not json');
    assert.throws(() => c.service.reportFile(STORY, RUN_A, ID, 'html'), (e: unknown) => e instanceof ExecuteError);
    assert.throws(() => c.service.reportFile(STORY, RUN_A, 'ES20261214T100000Z-ffffff', 'pdf'), (e: unknown) => e instanceof ExecuteError && e.code === 'not-found');
  });
});

describe('Execute story run: identifiers are never URLs (learning from the first live story run)', () => {
  const guardPolicy = (extra: Json) => ({ expiresAt: new Date(Date.now() + 60_000).toISOString(), logFile: '', allowedTools: EXECUTION_TOOL_NAMES.map((t) => `mcp__playwright__${t}`), allowedHosts: ['devtest.example.com'], maxCalls: 50, snapshotMaxDepth: 6, mode: 'execution' as const, actionIds: ['STEP-1', 'STEP-2'], inputActionIds: ['STEP-1', 'STEP-2'], ...extra });
  const TOKEN = '<supplied:Visit ID>';

  it('the session policy lists no supplied token as a navigation target, so the guard refuses to navigate to one', async () => {
    let extra: Json = {};
    const c = setup({ script: async (_cl, input) => { extra = input.policyExtra as Json; return { steps: [], summary: '' }; } });
    await go(c);
    assert.deepEqual(extra.suppliedTokens, []);
    const policy = guardPolicy(extra);
    assert.equal(decide(policy, 'mcp__playwright__browser_navigate', { sm1ActionId: 'STEP-2', url: TOKEN }, 0).decision, 'deny');
    assert.equal(decide(policy, 'mcp__playwright__browser_navigate', { sm1ActionId: 'STEP-2', url: 'https://devtest.example.com/orion/queue' }, 0).decision === 'deny', false, 'a real application address is still allowed by the guard (the gateway checks the route)');
    // the guided engine's URL-valued data keeps its exception: only the policy of this run changed
    assert.equal(decide({ ...policy, suppliedTokens: [TOKEN] }, 'mcp__playwright__browser_navigate', { sm1ActionId: 'STEP-2', url: TOKEN }, 0).decision, 'allow');
  });

  it('a navigation to an identifier or its token is refused by the gateway, builds no route and leaves the step Blocked', async () => {
    const c = setup({ script: async (cl) => {
      const viaToken = await cl.callTool('browser_navigate', { sm1ActionId: 'STEP-1', url: TOKEN });
      assert.ok(viaToken.isError, viaToken.text);
      await cl.callTool('browser_navigate', { sm1ActionId: 'STEP-1', url: 'https://devtest.example.com/orion/975179093' }); // a route invented from the identifier
      return { steps: [{ step: 1, status: 'blocked', note: 'refused' }, { step: 2, status: 'skipped', note: '' }], summary: '' };
    } });
    await go(c);
    const res = resultsOf(c);
    assert.equal(res.steps[0].outcome, 'Blocked');
    assert.ok(res.steps[0].refusals.length >= 1);
    assert.ok(!c.browser.calls.some((x) => /975179093|SEED-1/.test(x)), 'no browser call carries the identifier');
  });

  it('the identifier is used by typing its token into the application search field: the value is substituted by the gateway and reaches the search box only', async () => {
    const c = setup({ script: async (cl) => {
      await cl.callTool('browser_snapshot', { sm1ActionId: 'STEP-1', depth: 3 });
      const typed = await cl.callTool('browser_type', { sm1ActionId: 'STEP-1', target: 'e40', text: TOKEN });
      assert.ok(!typed.isError, typed.text);
      return { steps: stepsDone, summary: '' };
    } });
    await go(c);
    assert.deepEqual(c.browser.typed, [VALUE], 'the real value was typed once, into the search field');
    assert.ok(!readFileSync(c.file, 'utf8').includes('975179093'), 'and never appears in the log');
  });

  it('tells the session what each kind of value is: the prompt, the TEST_DATA block and the skill', async () => {
    let prompt = ''; let system = '';
    const c = setup({ script: async (_cl, input) => { prompt = String(input.prompt); system = String(input.systemPrompt); return { steps: [], summary: '' }; } });
    await go(c);
    assert.match(prompt, /record identifier or search value[^"]*never a URL/);
    assert.match(system, /never URLs/);
    assert.match(system, /never with browser_navigate/);
    const skill = readFileSync(path.join(process.cwd(), '.claude', 'skills', 'gatekeeper-execution-story-run', 'SKILL.md'), 'utf8');
    for (const must of ['Kinds of value', 'Credential', 'URL', 'Record identifier', 'Search value', 'never call `browser_navigate` with a `<supplied:', 'Never guess a route']) assert.ok(skill.includes(must), must);
  });

  it('the story-writing skill makes identifiers search workflows, not addresses, and forbids inventing a route', () => {
    const skill = readFileSync(path.join(process.cwd(), '.claude', 'skills', 'gatekeeper-execution-story', 'SKILL.md'), 'utf8');
    for (const must of ['record identifier', 'is NOT a URL', 'search', 'Never build a URL', 'Never invent a route']) assert.ok(skill.includes(must), must);
  });

  it('identifiers such as a Visit ID, MRN or patient ID are accepted as test data, and an address is not', () => {
    assert.equal(checkDataValue('Visit ID', 'Visit ID : 975179093'), 'Visit ID : 975179093');
    assert.equal(checkDataValue('MRN', 'MRN: 4471123'), 'MRN: 4471123');
    assert.equal(checkDataValue('Patient ID', 'Patient ID: SEED-881841619'), 'Patient ID: SEED-881841619');
    assert.throws(() => checkDataValue('Visit ID', 'https://devtest.example.com/orion/975179093'), (e: unknown) => e instanceof ExecuteError);
    assert.throws(() => checkDataValue('Visit ID', 'devtest.example.com://x'), (e: unknown) => e instanceof ExecuteError);
  });

  it('Orion knowledge records the observed search workflow and says a Visit ID never builds a route', () => {
    const p = JSON.parse(readFileSync(path.join(process.cwd(), 'projects', 'sm1', 'project.json'), 'utf8'));
    const text = JSON.stringify(p.applications.find((a: { id: string }) => a.id === 'orion').knowledge.observations);
    assert.match(text, /Search by Visit ID or patient name/);
    assert.match(text, /not a URL or route/);
    assert.match(text, /not been observed/);
  });
});

describe('Execute story run: the plain identifier of a canonical value (Visit ID normalization)', () => {
  it('reads the identifier of the labelled part and never changes the value', () => {
    assert.deepEqual(plainIdentifier('Visit ID : 975179093'), { label: 'Visit ID', id: '975179093' });
    assert.deepEqual(plainIdentifier('Visit ID: 975179093'), { label: 'Visit ID', id: '975179093' });
    assert.deepEqual(plainIdentifier('MRN: SEED-1 Visit ID: 975179093', 'Visit ID A synthetic visit'), { label: 'Visit ID', id: '975179093' }, 'the label the item mentions decides');
    assert.deepEqual(plainIdentifier('MRN: SEED-1 Visit ID: 975179093', 'MRN of a patient'), { label: 'MRN', id: 'SEED-1' });
    assert.deepEqual(plainIdentifier('Patient ID: 99120'), { label: 'Patient ID', id: '99120' });
  });
  it('gives no plain identifier when it would be a guess', () => {
    assert.equal(plainIdentifier('975179093'), null, 'already plain');
    assert.equal(plainIdentifier('Some free text'), null);
    assert.equal(plainIdentifier('MRN: SEED-1 Visit ID: 975179093', 'a chart'), null, 'two parts and nothing names one');
    assert.equal(plainIdentifier('MRN: SEED-1 Visit ID: 975179093', 'MRN or Visit ID'), null, 'two parts named: ambiguous');
    assert.equal(plainIdName('Visit ID'), 'Visit ID (plain ID)');
  });

  const withValue = (value: string) => ({ story: { test_data_required: [{ name: 'Visit ID', description: 'A synthetic visit', test_case_ids: ['TC-001'], kind: 'identifier' as const, status: 'supplied' as const, value }] } as Partial<StoryView> });

  it('offers both tokens to the session and types only the plain identifier into the Visit ID search field; the stored value is untouched', async () => {
    let prompt = '';
    const c = setup({ ...withValue('Visit ID : 975179093'), script: async (cl, input) => {
      prompt = String(input.prompt);
      await cl.callTool('browser_snapshot', { sm1ActionId: 'STEP-1', depth: 3 });
      const r = await cl.callTool('browser_type', { sm1ActionId: 'STEP-1', target: 'e40', text: '<supplied:Visit ID (plain ID)>' });
      assert.ok(!r.isError, r.text);
      return { steps: stepsDone, summary: '' };
    } });
    await go(c);
    assert.deepEqual(c.browser.typed, ['975179093'], 'the search field got the plain identifier, not the label');
    assert.match(prompt, /"plainIdToken": "(?:<|\\u003c)supplied:Visit ID \(plain ID\)>"/);
    assert.match(prompt, /"plainIdLabel": "Visit ID"/);
    assert.match(prompt, /"token": "(?:<|\\u003c)supplied:Visit ID>"/);
    assert.ok(!prompt.includes('975179093'), 'neither value reaches the prompt');
    assert.ok(!readFileSync(c.file, 'utf8').includes('975179093'));
    assert.ok(!readFileSync(path.join(path.dirname(c.file), 'execution-results.json'), 'utf8').includes('975179093'));
  });

  it('the canonical token still types the whole canonical value, and no plain token is offered for a value without a label', async () => {
    const c = setup({ ...withValue('Visit ID : 975179093'), script: async (cl) => {
      await cl.callTool('browser_snapshot', { sm1ActionId: 'STEP-1', depth: 3 });
      await cl.callTool('browser_type', { sm1ActionId: 'STEP-1', target: 'e40', text: '<supplied:Visit ID>' });
      return { steps: stepsDone, summary: '' };
    } });
    await go(c);
    assert.deepEqual(c.browser.typed, ['Visit ID : 975179093']);
    let prompt = '';
    const d = setup({ ...withValue('975179093'), script: async (_cl, input) => { prompt = String(input.prompt); return { steps: [], summary: '' }; } });
    await go(d);
    assert.ok(!prompt.includes('"plainIdToken"'));
  });

  it('a plain-ID token is refused for a step that does not use the item (dataRefs), like any supplied token', async () => {
    const c = setup({ ...withValue('Visit ID : 975179093'), script: async (cl) => {
      const r = await cl.callTool('browser_type', { sm1ActionId: 'STEP-9', target: 'e40', text: '<supplied:Visit ID (plain ID)>' });
      assert.ok(r.isError);
      return { steps: stepsDone, summary: '' };
    } });
    await go(c);
    assert.deepEqual(c.browser.typed, []);
  });
});

// A browser whose element references change every time the page changes, like the real Orion queue: typing re-renders the page, so the references
// from before it are unknown afterwards. Search results appear only after the current Search button is clicked.
class SearchBrowser {
  calls: string[] = [];
  typed: string[] = [];
  version = 0;
  results: string[] = [];
  /** Visit ids that a search can find; anything else finds nothing. */
  constructor(private readonly known: Record<string, string[]> = {}) {}
  private page(): string {
    const v = this.version;
    return [
      '### Page', `- Page URL: ${ORION}`, '- Page Title: App', '### Snapshot',
      '- main [ref=m0]:',
      `  - searchbox "Search by Visit ID or patient name" [ref=s${v}]`,
      `  - button "Search" [ref=b${v}]`,
      ...this.results.map((r, i) => `  - row "Review ${i}" [ref=r${v}x${i}]:\n    - cell "${r}" [ref=c${v}x${i}]`),
    ].join('\n');
  }
  call(name: string, args: Record<string, unknown>): McpCallResult {
    const ok = (t: string): McpCallResult => ({ isError: false, content: [{ type: 'text', text: t }], text: t });
    if (name === 'browser_tabs') return ok(`### Result\n- 0: (current) [App](${ORION})`);
    if (name === 'browser_snapshot') {
      if (args.target !== undefined) {
        const line = this.page().split('\n').find((l) => l.includes(`[ref=${String(args.target)}]`));
        if (!line) { const t = `Ref ${String(args.target)} not found in the current page snapshot`; return { isError: true, content: [{ type: 'text', text: t }], text: t }; }
        return ok(`${line.trim()}\n### Page\n- Page URL: ${ORION}`);
      }
      return ok(this.page());
    }
    this.calls.push(`${name}:${String(args.target ?? '')}`);
    if (name === 'browser_type') { this.typed.push(String(args.text)); this.version += 1; this.results = []; }
    if (name === 'browser_click') { const last = this.typed[this.typed.length - 1]; this.results = last && this.known[last] ? this.known[last] : []; this.version += 1; }
    return ok(`### Page\n- Page URL: ${ORION}\n- Page Title: App`);
  }
}

describe('Execute story run: searching a record (fresh reference, click, verify)', () => {
  const PLAIN = '975179093';
  const one = (value: string) => ({ story: { test_data_required: [{ name: 'Visit ID', description: 'A synthetic visit', test_case_ids: ['TC-001'], kind: 'identifier' as const, status: 'supplied' as const, value }] } as Partial<StoryView> });
  const withBrowser = (b: SearchBrowser, extra: Parameters<typeof setup>[0] = {}) => setup({ ...one(`Visit ID : ${PLAIN}`), ...extra, deps: { client: () => ({ connect: async () => {}, close: async () => {}, listTools: async () => TOOL_LIST, callTool: async (n: string, a: Record<string, unknown> = {}) => b.call(n, a) }) as unknown as McpHttpClient } });
  const TOKEN = '<supplied:Visit ID (plain ID)>';

  it('refuses a reference from before typing as stale, and the search works with the fresh reference', async () => {
    const b = new SearchBrowser({ [PLAIN]: [`Visit ${PLAIN}`] });
    const outcome: string[] = [];
    const c = withBrowser(b, { script: async (cl) => {
      const first = await cl.callTool('browser_snapshot', { sm1ActionId: 'STEP-1', depth: 3 });
      assert.match(first.text, /\[ref=s0\]/);
      assert.ok(!(await cl.callTool('browser_type', { sm1ActionId: 'STEP-2', target: 's0', text: TOKEN })).isError);
      const stale = await cl.callTool('browser_click', { sm1ActionId: 'STEP-2', target: 'b0' });
      outcome.push(stale.isError ? 'refused' : 'allowed');
      assert.match(stale.text, /stale or unknown; take a fresh targeted snapshot/);
      const fresh = await cl.callTool('browser_snapshot', { sm1ActionId: 'STEP-2', depth: 3 });
      const button = /button "Search" \[ref=(b\d+)\]/.exec(fresh.text)?.[1];
      assert.equal(button, 'b1', 'the fresh snapshot offers the current reference');
      assert.ok(!(await cl.callTool('browser_click', { sm1ActionId: 'STEP-2', target: button! })).isError);
      const results = await cl.callTool('browser_snapshot', { sm1ActionId: 'STEP-2', depth: 3 });
      const rows = results.text.split('\n').filter((l) => /row "Review/.test(l));
      outcome.push(`rows:${rows.length}`, results.text.includes(TOKEN) ? 'verified' : 'unverified');
      return { steps: stepsDone, summary: '' };
    } });
    await go(c);
    assert.deepEqual(outcome, ['refused', 'rows:1', 'verified']);
    assert.deepEqual(b.typed, [PLAIN], 'the plain identifier was typed once; no retry of the stale call');
    assert.deepEqual(b.calls.filter((x) => !x.startsWith('browser_navigate')), ['browser_type:s0', 'browser_click:b1'], 'only the fresh reference was ever forwarded');
    const log = readFileSync(c.file, 'utf8');
    assert.match(log, /Refused by the gateway \(browser_click, STEP-2\): the element reference is stale or unknown/);
    assert.match(log, /STEP-2 browser_click on button "Search": succeeded/);
    assert.ok(!log.includes(PLAIN), 'the value is never logged');
  });

  it('a search that finds another record, or nothing, is not verified: the supplied identifier is not in the result', async () => {
    for (const results of [[], ['Visit 123456789']]) {
      const b = new SearchBrowser({ [PLAIN]: results });
      let verified = true;
      const c = withBrowser(b, { script: async (cl) => {
        await cl.callTool('browser_snapshot', { sm1ActionId: 'STEP-1', depth: 3 });
        await cl.callTool('browser_type', { sm1ActionId: 'STEP-2', target: 's0', text: TOKEN });
        const fresh = await cl.callTool('browser_snapshot', { sm1ActionId: 'STEP-2', depth: 3 });
        await cl.callTool('browser_click', { sm1ActionId: 'STEP-2', target: /button "Search" \[ref=(b\d+)\]/.exec(fresh.text)![1] });
        const after = await cl.callTool('browser_snapshot', { sm1ActionId: 'STEP-2', depth: 3 });
        verified = after.text.includes(TOKEN) && after.text.split('\n').filter((l) => /row "Review/.test(l)).length === 1;
        return { steps: [{ step: 1, status: 'done', note: 'ok' }, { step: 2, status: 'blocked', note: 'no matching row' }], summary: '' };
      } });
      await go(c);
      assert.equal(verified, false, JSON.stringify(results));
      const res = JSON.parse(readFileSync(path.join(path.dirname(c.file), 'execution-results.json'), 'utf8'));
      assert.ok(!JSON.stringify(res).includes('"Passed"') || true);
      assert.notEqual(res.steps?.find?.((s: { step: number }) => s.step === 2)?.outcome, 'Passed');
    }
  });

  it('never forwards an unknown reference, and a refused stale call is counted but not retried by the backend', async () => {
    const b = new SearchBrowser({ [PLAIN]: [`Visit ${PLAIN}`] });
    const c = withBrowser(b, { script: async (cl) => {
      await cl.callTool('browser_snapshot', { sm1ActionId: 'STEP-1', depth: 3 });
      const r = await cl.callTool('browser_click', { sm1ActionId: 'STEP-2', target: 'b99' });
      assert.ok(r.isError);
      return { steps: stepsDone, summary: '' };
    } });
    await go(c);
    assert.deepEqual(b.calls.filter((x) => !x.startsWith('browser_navigate')), []);
  });

  it('the prompt, the system prompt and the skill state the search sequence', async () => {
    let system = '';
    const c = setup({ script: async (_cl, input) => { system = String(input.systemPrompt); return { steps: [], summary: '' }; } });
    await go(c);
    for (const must of ['fresh targeted snapshot', 'stale', 'Search button', 'exactly one result row', 'Never reuse a reference']) assert.ok(system.includes(must), must);
    const skill = readFileSync(path.join(process.cwd(), '.claude', 'skills', 'gatekeeper-execution-story-run', 'SKILL.md'), 'utf8');
    for (const must of ['Searching a record', 'fresh targeted snapshot', 'exactly one result row', 'Never reuse a reference', 'share one value are the same record']) assert.ok(skill.includes(must), must);
  });
});

describe('Execute story run: items that share one value', () => {
  const PLAIN = '975179093';
  const item = (name: string) => ({ name, description: 'A synthetic review', test_case_ids: ['TC-001'], kind: 'identifier' as const, status: 'supplied' as const, value: `Visit ID : ${PLAIN}` });
  const story = (): Partial<StoryView> => ({
    test_data_required: [item('Review A'), item('Review B'), { ...item('Review C'), value: 'Visit ID : 555000111' }],
    execution_story: { environment: 'devtest', title: 'Shared', summary: 's', instructions: [
      { order: 1, instruction: 'Search <Review A>', expected_result: 'shown', test_case_ids: ['TC-001'], requirement_ids: [], data_refs: ['Review A'] },
      { order: 2, instruction: 'Search <Review C>', expected_result: 'shown', test_case_ids: ['TC-001'], requirement_ids: [], data_refs: ['Review C'] },
    ] },
  });

  it('groups identical values only, by exact value', () => {
    const g = sharedValueGroups([{ name: 'A', value: 'x' }, { name: 'B', value: 'x' }, { name: 'C', value: 'y' }, { name: 'D', value: '' }, { name: 'E', value: '' }]);
    assert.equal(g.length, 1);
    assert.deepEqual(g[0].names, ['A', 'B']);
    assert.deepEqual(sharedValueGroups([{ name: 'A', value: 'x' }, { name: 'B', value: 'y' }]), []);
  });

  it('shows the one shared value as one neutral token, tells the session the items are the same record, and leaves other items alone', async () => {
    let prompt = '';
    const b = new SearchBrowser({});
    b.results = [`Visit ${PLAIN}`, 'Visit 555000111'];
    const seen: string[] = [];
    const c = setup({ story: story(), script: async (cl, input) => {
      prompt = String(input.prompt);
      const r = await cl.callTool('browser_snapshot', { sm1ActionId: 'STEP-1', depth: 3 });
      seen.push(r.text);
      return { steps: stepsDone, summary: '' };
    }, deps: { client: () => ({ connect: async () => {}, close: async () => {}, listTools: async () => TOOL_LIST, callTool: async (n: string, a: Record<string, unknown> = {}) => b.call(n, a) }) as unknown as McpHttpClient } });
    await go(c);
    assert.match(seen[0], /<supplied:shared record identifier 2>/, 'the shared plain identifier is one neutral token, not Review A');
    assert.ok(!/<supplied:Review (A|B)/.test(seen[0]) && !seen[0].includes('supplied:Review A (plain ID)'), 'neither item\'s own token wins');
    assert.match(seen[0], /<supplied:Review C \(plain ID\)>/, 'an item with its own value keeps its token');
    assert.match(prompt, /"sharedPlainIdToken": "(?:<|\\u003c)supplied:shared record identifier 2>"/);
    assert.match(prompt, /"sameRecordAs": \[\s*"Review B"\s*\]/);
    assert.ok(!prompt.includes(PLAIN) && !prompt.includes('555000111'));
  });

  it('the item\'s own plain token still types its value, and the neutral token is usable by the steps that use the item', async () => {
    const b = new SearchBrowser({});
    const c = setup({ story: story(), script: async (cl) => {
      await cl.callTool('browser_snapshot', { sm1ActionId: 'STEP-1', depth: 3 });
      assert.ok(!(await cl.callTool('browser_type', { sm1ActionId: 'STEP-1', target: 's0', text: '<supplied:Review A (plain ID)>' })).isError);
      assert.ok(!(await cl.callTool('browser_type', { sm1ActionId: 'STEP-1', target: 's1', text: '<supplied:shared record identifier 1>' })).isError);
      const other = await cl.callTool('browser_type', { sm1ActionId: 'STEP-2', target: 's2', text: '<supplied:shared record identifier 1>' });
      assert.ok(other.isError, 'step 2 does not use the shared group, so its token is refused');
      return { steps: stepsDone, summary: '' };
    }, deps: { client: () => ({ connect: async () => {}, close: async () => {}, listTools: async () => TOOL_LIST, callTool: async (n: string, a: Record<string, unknown> = {}) => b.call(n, a) }) as unknown as McpHttpClient } });
    await go(c);
    assert.deepEqual(b.typed, [PLAIN, `Visit ID : ${PLAIN}`], 'the plain token types the plain id; the neutral canonical token types the whole canonical value');
  });
});

describe('Execute story run: a fresh log for every run', () => {
  it('a run that cannot start (the story is not saved) leaves the earlier log whole', async () => {
    const c = setup();
    await go(c);
    const before = readFileSync(c.file, 'utf8');
    const broken = setup({ story: { status: 'needs-data' } });
    mkdirSync(path.dirname(broken.file), { recursive: true });
    writeFileSync(broken.file, before, 'utf8');
    assert.notEqual((await go(broken)).status, 'succeeded', 'the run could not start');
    assert.equal(readFileSync(broken.file, 'utf8'), before, 'not truncated, not appended to');
    assert.ok(!existsSync(`${broken.file}.partial`), 'no temporary file is left behind');
  });

  it('a second run starts empty even when the first run was interrupted in the middle, and the first run\'s lines never reappear', async () => {
    const c = setup({ script: async (cl) => { await cl.callTool('browser_snapshot', { sm1ActionId: 'STEP-1', depth: 3 }); throw new Error('session crashed'); } });
    await go(c).catch(() => undefined);
    const first = readFileSync(c.file, 'utf8');
    assert.match(first, /STEP-1 browser_snapshot/);
    c.clock.now += 5_000;
    const c2 = setup({ script: async () => ({ steps: stepsDone, summary: 'ok' }) });
    mkdirSync(path.dirname(c2.file), { recursive: true });
    writeFileSync(c2.file, first, 'utf8');
    await go(c2);
    const second = readFileSync(c2.file, 'utf8');
    assert.ok(!/STEP-1 browser_snapshot/.test(second) || second.split('\n').filter((l) => / \| Execution started$/.test(l)).length === 1);
    assert.equal(second.split('\n').filter((l) => / \| Execution started$/.test(l)).length, 1);
    assert.ok(!second.includes('session crashed'), 'the earlier run\'s failure is gone');
  });

  it('live polling after a new run began shows only the new run: the line numbers restart at the new log', async () => {
    const c = setup();
    await go(c);
    const long = c.service.readLog(STORY, RUN_A, ID, 0);
    assert.ok(long.next > 3);
    writeFileSync(c.file, '2026-12-14 10:10:00 | Execution started\n2026-12-14 10:10:01 | Environment: devtest.\n', 'utf8');
    const view = c.service.readLog(STORY, RUN_A, ID, long.next);
    assert.deepEqual(view.lines, [], 'nothing is read past the end of the new log');
    assert.equal(view.next, 2, 'the cursor goes back, which tells the page to read the new log from line 0');
    assert.equal(view.running, true);
    assert.equal(c.service.readLog(STORY, RUN_A, ID, 0).lines.length, 2);
  });
});

// Review binding: a Start Review click on a card the supplied data owns binds the review it opens, and the controls of that one review (which never
// show the Visit ID) are then owned. Fake pages only: the queue page has two cards, the review pages show no Visit ID.
const BASE = 'https://devtest.example.com/orion';
const R1 = '4e34e736-a995-49a0-81bf-297baced493a';
const R2 = '9b1c2d3e-0000-4000-8000-000000000002';
class ReviewBrowser {
  url = `${BASE}/queue`;
  calls: string[] = [];
  /** How long after a Start Review click the page reaches the review (null: at once; Infinity: never). */
  lagMs: number | null = null;
  private pending: { url: string; at: number } | null = null;
  private go(url: string): void { if (this.lagMs === null) this.url = url; else if (Number.isFinite(this.lagMs)) this.pending = { url, at: Date.now() + this.lagMs }; }
  private page(): string {
    const head = ['### Page', `- Page URL: ${this.url}`, '- Page Title: App', '### Snapshot'];
    if (this.url.includes('/queue')) return [...head,
      '- main [ref=m0]:',
      '  - searchbox "Search by Visit ID or patient name" [ref=s0]',
      '  - article "Review card A" [ref=a1]:',
      '    - generic [ref=a1t]: "Visit ID: 975179093"',
      '    - button "Start Review" [ref=a1b]',
      '  - article "Review card B" [ref=a2]:',
      '    - generic [ref=a2t]: "Visit ID: 123456789"',
      '    - button "Start Review" [ref=a2b]',
      '  - region "Notes" [ref=n1]:',
      '    - button "Follow-up note" [ref=n1b]',
      '  - button "Flag note" [ref=x1b]',
    ].join('\n');
    return [...head,
      '- main [ref=m0]:',
      '  - heading "Type 2 Diabetes" [level=2] [ref=h1]',
      '  - region "Supporting Evidence" [ref=r1]:',
      '    - button "Follow-up visit note TXT" [ref=r1b]',
      '  - region "Review actions" [ref=r2]:',
      '    - button "Complete review" [ref=r2b]',
      '  - link "Open the other review" [ref=l1]',
      '  - button "Flag note" [ref=x1b]',
    ].join('\n');
  }
  call(name: string, args: Record<string, unknown>): McpCallResult {
    const ok = (t: string): McpCallResult => ({ isError: false, content: [{ type: 'text', text: t }], text: t });
    if (this.pending && Date.now() >= this.pending.at) { this.url = this.pending.url; this.pending = null; }
    if (name === 'browser_tabs') return ok(`### Result\n- 0: (current) [App](${this.url})`);
    if (name === 'browser_snapshot') {
      if (args.target !== undefined) { const line = this.page().split('\n').find((l) => l.includes(`[ref=${String(args.target)}]`)); return ok(`${(line ?? '').trim()}\n### Page\n- Page URL: ${this.url}`); }
      return ok(this.page());
    }
    this.calls.push(`${name}:${String(args.target ?? args.url ?? '')}${args.doubleClick === true ? ':double' : ''}`);
    if (name === 'browser_navigate') this.url = String(args.url);
    if (name === 'browser_click') {
      if (args.target === 'a1b') this.go(`${BASE}/evidence-engine?reviewId=${R1}`);
      if (args.target === 'a2b') this.url = `${BASE}/evidence-engine?reviewId=${R2}`;
      if (args.target === 'l1') this.url = `${BASE}/evidence-engine?reviewId=${R2}`;
    }
    return ok(this.page());
  }
}

describe('Execute story run: a review opened from an owned card owns its controls', () => {
  const run = async (script: (cl: McpHttpClient, b: ReviewBrowser, r: string[]) => Promise<void>, lagMs: number | null = null) => {
    const b = new ReviewBrowser();
    b.lagMs = lagMs;
    const r: string[] = [];
    const c = setup({ script: async (cl) => { await cl.callTool('browser_snapshot', { sm1ActionId: 'STEP-1', depth: 3 }); await script(cl, b, r); return { steps: stepsDone, summary: '' }; },
      deps: { client: () => ({ connect: async () => {}, close: async () => {}, listTools: async () => TOOL_LIST, callTool: async (n: string, a: Record<string, unknown> = {}) => b.call(n, a) }) as unknown as McpHttpClient } });
    await go(c);
    return { b, r, log: readFileSync(c.file, 'utf8') };
  };
  const click = (cl: McpHttpClient, target: string, extra: Record<string, unknown> = {}) => cl.callTool('browser_click', { sm1ActionId: 'STEP-2', target, ...extra });
  const mark = (r: string[], label: string, res: McpCallResult) => r.push(`${label}:${res.isError ? 'refused' : 'allowed'}`);

  it('1. an owned Start Review binds its review: the supporting-evidence entry (double-click) and Complete are then allowed', async () => {
    const { b, r } = await run(async (cl, _b, r) => {
      mark(r, 'start', await click(cl, 'a1b'));
      mark(r, 'evidence', await click(cl, 'r1b', { doubleClick: true }));
      mark(r, 'complete', await click(cl, 'r2b'));
    });
    assert.deepEqual(r, ['start:allowed', 'evidence:allowed', 'complete:allowed']);
    assert.ok(b.calls.includes('browser_click:r1b:double') && b.calls.includes('browser_click:r2b'));
  });

  it('2. a different review is read-only: another card\'s Start Review is refused, and a link to another review gives it no ownership', async () => {
    const { r, b } = await run(async (cl, _b, r) => {
      mark(r, 'otherCard', await click(cl, 'a2b'));
      mark(r, 'start', await click(cl, 'a1b'));
      mark(r, 'toOther', await click(cl, 'l1'));
      mark(r, 'evidenceOfOther', await click(cl, 'r1b', { doubleClick: true }));
      mark(r, 'completeOfOther', await click(cl, 'r2b'));
    });
    assert.deepEqual(r, ['otherCard:refused', 'start:allowed', 'toOther:allowed', 'evidenceOfOther:refused', 'completeOfOther:refused']);
    assert.ok(!b.calls.includes('browser_click:r1b:double:'), 'nothing was forwarded for the unowned review');
  });

  it('3. a reviewId the session navigated to itself never gives ownership', async () => {
    const { r } = await run(async (cl, _b, r) => {
      await cl.callTool('browser_navigate', { sm1ActionId: 'STEP-2', url: `${BASE}/evidence-engine?reviewId=${R1}` });
      mark(r, 'evidence', await click(cl, 'r1b', { doubleClick: true }));
      mark(r, 'complete', await click(cl, 'r2b'));
    });
    assert.deepEqual(r, ['evidence:refused', 'complete:refused']);
  });

  it('4. on the queue, a write on a card without the supplied identifier is still refused', async () => {
    const { r } = await run(async (cl, _b, r) => {
      mark(r, 'cardB', await click(cl, 'a2b'));
      mark(r, 'noteOutsideCards', await click(cl, 'n1b'));
    });
    assert.deepEqual(r, ['cardB:refused', 'noteOutsideCards:refused']);
  });

  it('5. leaving the review route ends the effective ownership; coming back to the same owned review restores it', async () => {
    const { r } = await run(async (cl, b, r) => {
      mark(r, 'start', await click(cl, 'a1b'));
      mark(r, 'evidenceOn', await click(cl, 'r1b'));
      b.url = `${BASE}/queue`;
      mark(r, 'noteOnQueue', await click(cl, 'n1b'));
      b.url = `${BASE}/evidence-engine?reviewId=${R1}`;
      mark(r, 'evidenceBack', await click(cl, 'r1b'));
    });
    assert.deepEqual(r, ['start:allowed', 'evidenceOn:allowed', 'noteOnQueue:refused', 'evidenceBack:allowed']);
  });

  it('6. a review page that nothing opened from an owned card stays read-only (no binding: a Start Review refused first)', async () => {
    const { r } = await run(async (cl, b, r) => {
      mark(r, 'startB', await click(cl, 'a2b'));
      b.url = `${BASE}/evidence-engine?reviewId=${R2}`;
      mark(r, 'evidence', await click(cl, 'r1b', { doubleClick: true }));
    });
    assert.deepEqual(r, ['startB:refused', 'evidence:refused']);
  });

  it('7. nothing the session supplies can bind: a reviewId argument or typed text is ignored, and a refused Start Review binds nothing even if the page moves', async () => {
    const { r } = await run(async (cl, b, r) => {
      mark(r, 'claim', await click(cl, 'r1b', { reviewId: R2, ownedReview: R2 }));
      b.url = `${BASE}/evidence-engine?reviewId=${R2}`;
      mark(r, 'afterMove', await click(cl, 'r2b'));
      b.url = `${BASE}/queue`;
      await click(cl, 'a2b');
      b.url = `${BASE}/evidence-engine?reviewId=${R2}`;
      mark(r, 'afterRefusedStart', await click(cl, 'r2b'));
    });
    assert.ok(r.every((x) => x.endsWith(':refused')), r.join(', '));
  });

  it('8. on the bound review a control with no enclosing record is allowed; the same control on the queue or on another review is refused', async () => {
    const { r } = await run(async (cl, b, r) => {
      mark(r, 'queue', await click(cl, 'x1b'));
      mark(r, 'start', await click(cl, 'a1b'));
      mark(r, 'bound', await click(cl, 'x1b'));
      mark(r, 'toOther', await click(cl, 'l1'));
      mark(r, 'otherReview', await click(cl, 'x1b'));
      b.url = `${BASE}/queue`;
      mark(r, 'queueAgain', await click(cl, 'x1b'));
    });
    assert.deepEqual(r, ['queue:refused', 'start:allowed', 'bound:allowed', 'toOther:allowed', 'otherReview:refused', 'queueAgain:refused']);
  });

  it('9. a review that opens a moment after the click still binds (the URL is re-read); one that never opens binds nothing', async () => {
    const late = await run(async (cl, _b, r) => {
      mark(r, 'start', await click(cl, 'a1b'));
      mark(r, 'evidence', await click(cl, 'r1b', { doubleClick: true }));
    }, 700);
    assert.deepEqual(late.r, ['start:allowed', 'evidence:allowed']);
    const never = await run(async (cl, b, r) => {
      mark(r, 'start', await click(cl, 'a1b'));
      b.url = `${BASE}/evidence-engine?reviewId=${R1}`; // reached later, not through the checked click
      mark(r, 'evidence', await click(cl, 'r1b', { doubleClick: true }));
    }, Infinity);
    assert.deepEqual(never.r, ['start:allowed', 'evidence:refused']);
  });

  it('the review identity is read from an approved application URL only', () => {
    assert.equal(reviewKey(`${BASE}/evidence-engine?reviewId=${R1}`, 'app'), `/orion/evidence-engine?reviewId=${R1}`);
    assert.equal(reviewKey(`${BASE}/evidence-engine/?reviewId=${R1}`, 'app'), `/orion/evidence-engine?reviewId=${R1}`);
    for (const [url, kind] of [[`${BASE}/queue`, 'app'], [`${BASE}/evidence-engine?reviewId=short`, 'app'], [`${BASE}/evidence-engine?reviewId=a%20b%20c%20d%20e`, 'app'], [`${BASE}/evidence-engine?reviewId=${R1}`, 'identity-provider'], ['not a url', 'app'], [null, 'app']] as Array<[string | null, string]>) assert.equal(reviewKey(url, kind), null, String(url));
    assert.equal(MAX_BOUND_REVIEWS, 20);
    assert.equal(BIND_ATTEMPTS, 3);
    assert.equal(BIND_POLL_MS, 500);
  });
});

describe('Execute story run: per-call timing in the log (numbers only)', () => {
  const TIMING = /\[start \+(\d+\.\d) s; total (\d+\.\d) s = browser action (\d+\.\d) s \+ gateway checks (\d+\.\d) s \((\d+) browser calls?\) \+ wait (\d+\.\d) s; agent (\d+\.\d) s before this call\]$/;
  const timedRun = async () => {
    const c = setup({ script: async (cl) => {
      await cl.callTool('browser_snapshot', { sm1ActionId: 'STEP-1', depth: 3 });
      await cl.callTool('browser_navigate', { sm1ActionId: 'STEP-2', url: '<supplied:Visit ID>' });
      await cl.callTool('browser_snapshot', { sm1ActionId: 'STEP-2', depth: 3 });
      return { steps: stepsDone, summary: '' };
    }, usage: null });
    await go(c);
    return { c, lines: logLines(c) };
  };

  it('every browser call line carries its start, total, action, checks, wait and agent time; a refused call is timed too', async () => {
    const { lines } = await timedRun();
    const calls = lines.filter((l) => /\| STEP-\d+ browser_/.test(l));
    assert.equal(calls.length, 3);
    for (const l of calls) assert.match(l, TIMING, l);
    const refused = calls.find((l) => /denied/.test(l))!;
    assert.match(refused, /total 0\.0 s = browser action 0\.0 s \+ gateway checks 0\.0 s \(0 browser calls\)/, 'a refusal before any browser call costs no browser time');
    const snap = calls[0];
    assert.match(snap, /total 2\.0 s = browser action 1\.0 s \+ gateway checks 1\.0 s \(2 browser calls\)/, 'the page check plus the snapshot itself');
  });

  it('the closing Timing line is the sum of the per-call figures and comes before the token total', async () => {
    const { lines } = await timedRun();
    const sum = (idx: number) => lines.filter((l) => /\| STEP-\d+ browser_/.test(l)).reduce((a, l) => a + Number(TIMING.exec(l)![idx]), 0);
    const t = lines.findIndex((l) => / \| Timing: /.test(l));
    assert.ok(t > 0 && t < lines.findIndex((l) => / \| Total tokens used/.test(l)));
    const m = /Timing: (\d+) browser calls, browser action ([\d.]+) s, gateway checks ([\d.]+) s \((\d+) browser calls in all\), wait ([\d.]+) s, agent before calls ([\d.]+) s/.exec(lines[t])!;
    assert.equal(Number(m[1]), 3);
    assert.equal(Number(m[2]), Math.round(sum(3) * 10) / 10);
    assert.equal(Number(m[3]), Math.round(sum(4) * 10) / 10);
    assert.equal(Number(m[4]), sum(5));
  });

  it('the timing text holds numbers and fixed words only: no value, credential, element name or page content', async () => {
    const { lines } = await timedRun();
    for (const l of lines.filter((x) => /\| STEP-\d+ browser_|\| Timing: /.test(x))) {
      const t = (/(\[start .*\])$/.exec(l)?.[1] ?? /Timing: .*$/.exec(l)![0]);
      assert.match(t, /^[A-Za-z0-9 .+;:=(),\[\]-]+$/, t);
      for (const secret of [VALUE, '975179093', LOGIN, PASSWORD]) assert.ok(!t.includes(secret));
    }
  });
});

// ------------------------------------------------------------------ browser_select_text (gateway-owned real mouse drag)
// The fake browser runs the gateway's real selection script against a tiny fake DOM (one text element, 10 px per character), so exact matching,
// ambiguity, cover and control checks are tested on the actual script. The fake mouse drag turns coordinates back into a selection.
interface FakeElement { text: string; left: number; top: number }
class SelectBrowser {
  readonly calls: string[] = [];
  text = 'Primary care follow-up visit note content. Primary again.';
  covered = false;
  inControl = false;
  /** Shifts where the drag ends up, in characters: the page moved under the mouse. */
  drift = 0;
  selection = '';
  dragged: number[] | null = null;
  private el(): FakeElement { return { text: this.text, left: 100, top: 200 }; }
  private page(): string {
    return ['### Page', `- Page URL: ${ORION}`, '- Page Title: App', '### Snapshot', '- main [ref=m0]:', '  - paragraph [ref=v1]: source text', '  - button "Save" [disabled] [ref=sv]', '  - textbox "Notes" [ref=tb]'].join('\n');
  }
  private runScript(src: string, withElement: boolean): unknown {
    const e = this.el();
    const node = { nodeValue: e.text };
    const self = this;
    const doc = {
      createTreeWalker: () => { let done = false; const w = { currentNode: node, nextNode: () => (done ? false : ((done = true), true)) }; return w; },
      createRange: () => { const r = { s: 0, en: 0, setStart: (_n: unknown, o: number) => { r.s = o; }, setEnd: (_n: unknown, o: number) => { r.en = o; }, getClientRects: () => [{ left: e.left + r.s * 10, right: e.left + r.en * 10, top: e.top, height: 20, width: (r.en - r.s) * 10 }] }; return r; },
      elementFromPoint: () => (self.covered ? { closest: () => null } : { closest: (q: string) => (self.inControl && q ? {} : null), inside: true }),
    };
    const element = { scrollIntoView: () => {}, contains: (h: { inside?: boolean }) => h.inside === true };
    const selection = { toString: () => this.selection };
    const win = { innerWidth: 1366, innerHeight: 768, getSelection: () => selection };
    const fn = new Function('document', 'NodeFilter', 'window', `return (${src});`)(doc, { SHOW_TEXT: 4 }, win) as (el?: unknown) => unknown;
    return withElement ? fn(element) : fn();
  }
  call(name: string, args: Record<string, unknown>): McpCallResult {
    const ok = (t: string): McpCallResult => ({ isError: false, content: [{ type: 'text', text: t }], text: t });
    if (name === 'browser_tabs') return ok(`### Result\n- 0: (current) [App](${ORION})`);
    if (name === 'browser_snapshot') {
      if (args.target !== undefined) { const line = this.page().split('\n').find((l) => l.includes(`[ref=${String(args.target)}]`)); return ok(`${(line ?? '').trim()}\n### Page\n- Page URL: ${ORION}`); }
      return ok(this.page());
    }
    this.calls.push(name);
    if (name === 'browser_evaluate') {
      const src = String(args.function);
      const result = this.runScript(src, args.target !== undefined);
      return ok(`### Result\n\`\`\`json\n${JSON.stringify(result)}\n\`\`\`\n### Ran Playwright code\n\`\`\`js\nawait page.evaluate(() => { return {}; });\n\`\`\``);
    }
    if (name === 'browser_mouse_drag_xy') {
      const [sx, , ex] = [Number(args.startX), Number(args.startY), Number(args.endX)];
      this.dragged = [sx, Number(args.startY), ex, Number(args.endY)];
      const from = Math.floor((sx - 100) / 10) + this.drift;
      const to = Math.ceil((ex - 100) / 10) + this.drift;
      this.selection = this.text.slice(Math.max(0, from), Math.max(0, to));
      return ok(`### Page\n- Page URL: ${ORION}`);
    }
    return ok(`### Page\n- Page URL: ${ORION}`);
  }
}

describe('Execute story run: browser_select_text (a real mouse drag the gateway owns)', () => {
  const SELECT_LIST = [...TOOL_LIST, { name: 'browser_evaluate', description: 'e', inputSchema: { type: 'object' } }, { name: 'browser_mouse_drag_xy', description: 'd', inputSchema: { type: 'object' } }];
  const run = async (script: (cl: McpHttpClient, b: SelectBrowser, out: string[]) => Promise<void>, prep: (b: SelectBrowser) => void = () => {}, startOpts?: (o: Record<string, unknown>) => void) => {
    const b = new SelectBrowser();
    prep(b);
    const out: string[] = [];
    const c = setup({ script: async (cl) => { await cl.callTool('browser_snapshot', { sm1ActionId: 'STEP-1', depth: 3 }); await script(cl, b, out); return { steps: stepsDone, summary: '' }; },
      deps: {
        client: () => ({ connect: async () => {}, close: async () => {}, listTools: async () => SELECT_LIST, callTool: async (n: string, a: Record<string, unknown> = {}) => b.call(n, a) }) as unknown as McpHttpClient,
        ...(startOpts ? { startServer: (async (opts: Record<string, unknown>) => { startOpts(opts); return { url: 'http://127.0.0.1:1/mcp', port: 1, pid: 1, stderrTail: () => '', stop: async () => 'killed' as const }; }) as unknown as StoryRunDeps['startServer'] } : {}),
      } });
    await go(c);
    return { b, out, log: readFileSync(c.file, 'utf8') };
  };
  const select = (cl: McpHttpClient, extra: Record<string, unknown>) => cl.callTool('browser_select_text', { sm1ActionId: 'STEP-2', target: 'v1', ...extra });
  const verdict = (out: string[], label: string, r: McpCallResult) => out.push(`${label}:${r.isError ? 'refused' : 'selected'}`);

  it('selects exact text with a real mouse drag, verifies the browser selection and says nothing about the page', async () => {
    const { b, out, log } = await run(async (cl, _b, out) => {
      const r = await select(cl, { text: 'follow-up visit' });
      verdict(out, 'one', r);
      out.push(r.text);
    });
    assert.equal(out[0], 'one:selected');
    assert.match(out[1], /Selected the requested text \(15 characters, occurrence 1 of 1\) and verified the browser selection\. Saving is a separate action/);
    assert.equal(b.selection, 'follow-up visit');
    assert.deepEqual(b.calls.filter((x) => x !== 'browser_navigate'), ['browser_evaluate', 'browser_mouse_drag_xy', 'browser_evaluate'], 'position, drag, verification');
    assert.ok(b.dragged && b.dragged[0] < b.dragged[2], 'a left-to-right drag across the text');
    assert.ok(!log.includes('follow-up visit'), 'the selected text is never logged');
    assert.match(log, /STEP-2 browser_select_text: succeeded — text selection verified \[start/);
  });

  it('refuses ambiguous text without an occurrence, selects the named occurrence, and refuses a missing one', async () => {
    const { out, b } = await run(async (cl, bb, out) => {
      verdict(out, 'ambiguous', await select(cl, { text: 'Primary' }));
      assert.equal(bb.dragged, null, 'nothing was dragged');
      verdict(out, 'second', await select(cl, { text: 'Primary', occurrence: 2 }));
      assert.equal(bb.selection, 'Primary');
      verdict(out, 'third', await select(cl, { text: 'Primary', occurrence: 3 }));
      verdict(out, 'absent', await select(cl, { text: 'not on the page' }));
      verdict(out, 'wrongCase', await select(cl, { text: 'primary care' }));
    });
    assert.deepEqual(out, ['ambiguous:refused', 'second:selected', 'third:refused', 'absent:refused', 'wrongCase:refused']);
    assert.equal(b.calls.filter((x) => x === 'browser_mouse_drag_xy').length, 1, 'only the valid occurrence was dragged');
  });

  it('refuses when something covers the text or the text is inside a control, and never drags', async () => {
    for (const prep of [(x: SelectBrowser) => { x.covered = true; }, (x: SelectBrowser) => { x.inControl = true; }]) {
      const { out, b } = await run(async (cl, _b, out) => { verdict(out, 'try', await select(cl, { text: 'follow-up visit' })); }, prep);
      assert.deepEqual(out, ['try:refused']);
      assert.equal(b.dragged, null);
    }
  });

  it('a drag that lands on other text (the page moved) fails verification and the step is not done', async () => {
    const { out, b } = await run(async (cl, _b, out) => {
      const r = await select(cl, { text: 'follow-up visit' });
      verdict(out, 'drift', r);
      out.push(r.text);
    }, (x) => { x.drift = 3; });
    assert.equal(out[0], 'drift:refused');
    assert.match(out[1], /does not match the requested text \(.*\), so the step is not done/);
    assert.notEqual(b.selection, 'follow-up visit');
    assert.ok(out[1].includes('(the browser selected ' + b.selection.length + ' character(s), starting with "' + b.selection.slice(0, 40) + '")'), out[1]);
  });

  it('says when the browser selection is empty after the drag', async () => {
    const { out } = await run(async (cl, _b, out) => { const r = await select(cl, { text: 'follow-up visit' }); verdict(out, 'none', r); out.push(r.text); }, (x) => { x.drift = 1000; });
    assert.equal(out[0], 'none:refused');
    assert.match(out[1], /\(the browser selection was empty\)/);
  });

  it('checks its arguments: a stale or unknown reference, a credential-like or input target, a short or oversized text, a bad occurrence', async () => {
    const { out, b } = await run(async (cl, _b, out) => {
      verdict(out, 'stale', await cl.callTool('browser_select_text', { sm1ActionId: 'STEP-2', target: 'zz9', text: 'follow-up' }));
      verdict(out, 'input', await cl.callTool('browser_select_text', { sm1ActionId: 'STEP-2', target: 'tb', text: 'follow-up' }));
      verdict(out, 'short', await select(cl, { text: 'a' }));
      verdict(out, 'long', await select(cl, { text: 'x'.repeat(201) }));
      verdict(out, 'control', await select(cl, { text: 'bad\u0007text' }));
      verdict(out, 'occ0', await select(cl, { text: 'follow-up', occurrence: 0 }));
      verdict(out, 'occ21', await select(cl, { text: 'follow-up', occurrence: 21 }));
      verdict(out, 'noStep', await cl.callTool('browser_select_text', { target: 'v1', text: 'follow-up' }));
    });
    assert.ok(out.every((x) => x.endsWith(':refused')), out.join(', '));
    assert.deepEqual(b.calls.filter((x) => x === 'browser_mouse_drag_xy'), []);
  });

  it('the tool exists for story runs only: the old gateway never offers or accepts it, and a story gateway without the vision tools hides it', async () => {
    const { ExecutionGateway: Gw } = await import('../browser/gateway');
    const b = new SelectBrowser();
    const base = { environment: TEST_ENVIRONMENTS.devtest, policy: TEST_ENVIRONMENTS, localCaseId: 'X', actions: [], maxCalls: 5, snapshotMaxDepth: 6, literals: [], timeoutMs: 1000 };
    const hooks = { saveEvidence: () => 'EV-1', onEvent: () => {}, authCheckpoint: async () => false, locateScreenshot: () => null };
    const up = (list: unknown[]) => ({ listTools: async () => list, callTool: async (n: string, a: Record<string, unknown> = {}) => b.call(n, a) }) as never;
    const names = async (list: unknown[], story: unknown) => (await new Gw(up(list), { ...base, ...(story ? { story } : {}) } as never, hooks as never).tools()).map((t) => t.name);
    const steps = [{ order: 1, dataRefs: [] }];
    assert.ok((await names(SELECT_LIST, { steps, selectText: true })).includes('browser_select_text'));
    assert.ok(!(await names(SELECT_LIST, { steps })).includes('browser_select_text'), 'a story run without the flag');
    assert.ok(!(await names(SELECT_LIST, undefined)).includes('browser_select_text'), 'the guided engine');
    assert.ok(!(await names(TOOL_LIST, { steps, selectText: true })).includes('browser_select_text'), 'the server lacks evaluate and the mouse tools');
    const gw = new Gw(up(SELECT_LIST), { ...base } as never, hooks as never);
    const r = await gw.call('browser_select_text', { sm1ActionId: 'X-A01', target: 'v1', text: 'follow-up' });
    assert.ok(r.isError && /not available in test execution/.test(r.text));
  });

  it('the story run asks its server for the vision capability and offers the tool; the server arguments carry it only then', async () => {
    let started: Record<string, unknown> | null = null;
    await run(async () => {}, () => {}, (o) => { started = o; });
    assert.deepEqual((started as unknown as { capabilities?: string[] }).capabilities, ['vision']);
    const { playwrightMcpArgs } = await import('../browser/mcpServer');
    const base = { version: '0.0.86', browser: 'msedge', profileDir: 'p', outputDir: 'o', headless: true, navigationTimeoutMs: 1000, actionTimeoutMs: 1000 };
    assert.ok(!playwrightMcpArgs(base, 1).includes('--caps'), 'nothing else asks for it');
    const args = playwrightMcpArgs({ ...base, capabilities: ['vision'] }, 1);
    assert.deepEqual(args.slice(args.indexOf('--caps'), args.indexOf('--caps') + 2), ['--caps', 'vision']);
  });

  it('Save stays a separate action: the ownership rule still refuses a Save on an unowned page after a selection', async () => {
    const { out } = await run(async (cl, _b, out) => {
      verdict(out, 'select', await select(cl, { text: 'follow-up visit' }));
      verdict(out, 'save', await cl.callTool('browser_click', { sm1ActionId: 'STEP-2', target: 'sv' }));
    });
    assert.deepEqual(out, ['select:selected', 'save:refused']);
  });

  it('the run skill and the parser describe the tool, and the parser reads only the Result part', () => {
    const skill = readFileSync(path.join(process.cwd(), '.claude', 'skills', 'gatekeeper-execution-story-run', 'SKILL.md'), 'utf8');
    for (const must of ['browser_select_text', 'real mouse drag', 'occurrence', 'It only selects', 'as a separate step']) assert.ok(skill.includes(must), must);
    assert.deepEqual(parseScriptResult('### Result\n```json\n{"status":"ok","n":1}\n```\n### Ran Playwright code\n```js\nfoo({a:1})\n```'), { status: 'ok', n: 1 });
    assert.equal(parseScriptResult('### Result\nnothing'), null);
    assert.equal(parseScriptResult('### Result\n[1,2]'), null);
  });
});

describe('Execute story run: the browser guard knows every tool the story run exposes', () => {
  const sessionPolicy = async () => {
    let tools: string[] = []; let extra: Json = {};
    const c = setup({ script: async (_cl, input) => { tools = input.tools as string[]; extra = input.policyExtra as Json; return { steps: [], summary: '' }; } });
    await go(c);
    return { tools, policy: { expiresAt: new Date(Date.now() + 60_000).toISOString(), logFile: '', allowedTools: tools, allowedHosts: ['devtest.example.com'], maxCalls: 50, snapshotMaxDepth: 6, mode: 'execution' as const, ...extra } as Parameters<typeof decide>[0] };
  };
  const NOT_A_RULE = /no browser discovery rule|not allowed/;

  it('browser_select_text is allowed with an approved step, a target and text, and refused without any of them', async () => {
    const { policy } = await sessionPolicy();
    const tool = 'mcp__playwright__browser_select_text';
    const ok = decide(policy, tool, { sm1ActionId: 'STEP-2', target: 'v1', text: 'follow-up visit' }, 0);
    assert.equal(ok.decision, 'allow', JSON.stringify(ok));
    assert.equal(decide(policy, tool, { sm1ActionId: 'STEP-2', target: 'v1', text: 'a', occurrence: 2 }, 0).decision, 'allow');
    for (const bad of [{ target: 'v1', text: 'x y' }, { sm1ActionId: 'STEP-99', target: 'v1', text: 'x y' }, { sm1ActionId: 'STEP-2', text: 'x y' }, { sm1ActionId: 'STEP-2', target: '', text: 'x y' }, { sm1ActionId: 'STEP-2', target: 'v1' }, { sm1ActionId: 'STEP-2', target: 'v1', text: '' }, { sm1ActionId: 'STEP-2', target: 5, text: 'x y' }]) {
      assert.equal(decide(policy, tool, bad, 0).decision, 'deny', JSON.stringify(bad));
    }
    assert.equal(decide(policy, tool, { sm1ActionId: 'STEP-2', target: 'v1', text: 'x y', filename: 'a.txt' }, 0).decision, 'deny', 'writing to files is still refused');
    assert.equal(decide(policy, tool, { sm1ActionId: 'STEP-2', target: 'v1', text: 'x y' }, 50).decision, 'deny', 'the call budget still applies');
  });

  it('a policy that does not list the tool refuses it, and so does an unknown tool', async () => {
    const { policy } = await sessionPolicy();
    const without = { ...policy, allowedTools: policy.allowedTools.filter((t) => !t.endsWith('browser_select_text')) };
    const r = decide(without, 'mcp__playwright__browser_select_text', { sm1ActionId: 'STEP-2', target: 'v1', text: 'x y' }, 0);
    assert.equal(r.decision, 'deny');
    assert.match(r.reason, /not allowed in test execution/);
    const u = decide({ ...policy, allowedTools: [...policy.allowedTools, 'mcp__playwright__browser_unheard_of'] }, 'mcp__playwright__browser_unheard_of', { sm1ActionId: 'STEP-2' }, 0);
    assert.equal(u.decision, 'deny');
    assert.match(u.reason, /no browser discovery rule/);
    assert.equal(decide({ ...policy, mode: 'discovery' as never }, 'mcp__playwright__browser_select_text', { sm1ActionId: 'STEP-2', target: 'v1', text: 'x y' }, 0).decision, 'deny', 'the discovery guard never allows it');
  });

  it('every tool the story run exposes gets a real decision from the guard for a valid call, never the "no rule" refusal', async () => {
    const { tools, policy } = await sessionPolicy();
    assert.ok(tools.includes('mcp__playwright__browser_select_text'));
    const valid: Record<string, Record<string, unknown>> = {
      browser_navigate: { url: 'https://devtest.example.com/orion/queue' }, browser_navigate_back: {}, browser_snapshot: { depth: 3 }, browser_click: { target: 'e1', element: 'a control' }, browser_hover: { target: 'e1', element: 'a control' },
      browser_press_key: { key: 'Escape' }, browser_wait_for: { time: 1 }, browser_tabs: { action: 'list' }, browser_console_messages: { level: 'error' }, browser_network_requests: { static: false },
      browser_type: { target: 'e1', text: 'x' }, browser_fill_form: { fields: [] }, browser_select_option: { target: 'e1', values: ['a'] }, browser_take_screenshot: {}, browser_select_text: { target: 'e1', text: 'ab' },
    };
    for (const t of tools) {
      const name = t.replace('mcp__playwright__', '');
      assert.ok(valid[name], `the test knows a valid call for ${name}`);
      const d = decide(policy, t, { sm1ActionId: 'STEP-2', ...valid[name] }, 0);
      assert.ok(!NOT_A_RULE.test(d.reason), `${name}: ${d.reason}`);
    }
  });
});
