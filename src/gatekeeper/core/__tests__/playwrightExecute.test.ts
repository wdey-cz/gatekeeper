// V2 Playwright workflow, Stage 6: the Execute orchestration (generate -> run -> report), readiness, refusals, failure behaviour and report retry.
// The store and the report service are real (temporary folders, fake PDF renderer); the generator, the runner and the stories are fakes.
// No Claude, no Azure DevOps, no Edge, no Devtest, no network.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { defaultProjectContext } from '../../projects/registry';
import { ExecutionPlaywrightExecuteService } from '../execute/playwrightExecute';
import { PlaywrightExecutionStore } from '../execute/playwrightExecutionStore';
import { REPORT_HTML, REPORT_PDF } from '../execute/playwrightReport';
import { ExecutionPlaywrightReportService } from '../execute/playwrightReportService';
import { PlaywrightResults, REQUESTS_NOTE } from '../execute/playwrightResults';
import { ExecuteError } from '../execute/store';
import type { ExecutionGenerateResult } from '../execute/playwrightGenerate';
import type { ExecutionRunResult } from '../execute/playwrightRun';

const STORY = 1001;
const RUN = '20260101T000000Z-aaaaaa';
const EXEC = 'ES20260101T000000Z-abcdef';
const IDS = { storyId: STORY, runId: RUN, executionId: EXEC };
const sha = (b: Buffer | string): string => createHash('sha256').update(b).digest('hex');
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const FAKE_PDF = Buffer.from('%PDF-1.7 fake renderer output\n%%EOF\n');
const TYPED = 'Pat Typed Name';

const PLAN = `# Playwright test plan: story 1001

## Scenario 1: TC-001 Highlight the text
- Local test case ID: TC-001
- ADO test case ID: 12345

### Objective (original)

Check the highlight.

### Steps and expected results (original)

1. Open the page
   - Expected [TC-001.S1]: Page shows the title

## Scenario 2: TC-002 Failing case
- Local test case ID: TC-002
- ADO test case ID: not published

### Objective (original)

Fail on purpose.

### Steps and expected results (original)

1. Look
   - Expected [TC-002.S1]: Heading reads Alpha
`;

const entry = (file: string, kind: 'verify' | 'final' | 'failure', testId: string, er: string | null) => ({ file, sha256: sha(PNG), bytes: PNG.length, kind, testId, expectedResultId: er });
const tst = (testId: string, caseId: string, status: string, extra: object = {}) => ({
  testId, file: `${caseId}.spec.ts`, title: `${caseId} | ADO not published | t`, caseId, adoTestCaseId: null, status, durationMs: 50, error: null, blockedReason: null,
  selections: { matched: 0, notMatched: 0 }, blockedHosts: [], externalPassiveHosts: [], ...extra,
});
const er = (id: string, status: string, extra: object = {}) => ({ id, caseId: id.split('.')[0], testId: null, status, reason: null, message: null, evidence: null, durationMs: 5, ...extra });

function resultsFor(planSha: string, over: Record<string, unknown> = {}): PlaywrightResults {
  return PlaywrightResults.parse({
    schemaVersion: 'gatekeeper-playwright-results/1.0', project: 'sm1', storyId: STORY, runId: RUN, executionId: EXEC, status: 'completed', planSha256: planSha, environment: 'devtest',
    startedAt: '2026-12-14T10:00:00.000Z', endedAt: new Date().toISOString(), durationMs: 60000, startedBy: 'alice-operator', acknowledgedName: TYPED,
    runner: { exitCode: 1, timedOut: false, durationMs: 59000 }, signIn: { outcome: 'signed-in', required: true, waitedMs: 0 }, edgeVersion: '120.0.1',
    tests: [tst('T001', 'TC-001', 'passed'), tst('T002', 'TC-002', 'failed', { error: 'boom' })],
    expectedResults: [
      er('TC-001.S1', 'passed', { testId: 'T001', evidence: 'T001-verify-1-TC-001.S1.png' }),
      er('TC-002.S1', 'failed', { testId: 'T002', message: 'expect(locator).toHaveText(expected) failed', evidence: 'T002-verify-1-TC-002.S1.png' }),
    ],
    casesWithoutTests: [],
    requests: { note: REQUESTS_NOTE, observed: 0, referencingSuppliedData: 0, notReferencing: 0, items: [] },
    totals: { tests: 2, testsPassed: 1, testsFailed: 1, testsOther: 0, expectedResults: 2, passed: 1, failed: 1, notVerified: 0 },
    evidence: [entry('T001-verify-1-TC-001.S1.png', 'verify', 'T001', 'TC-001.S1'), entry('T002-verify-1-TC-002.S1.png', 'verify', 'T002', 'TC-002.S1')],
    notes: [], ...over,
  });
}
const cancelledResults = (planSha: string): PlaywrightResults => resultsFor(planSha, {
  status: 'cancelled', tests: [tst('T001', 'TC-001', 'notRun'), tst('T002', 'TC-002', 'notRun')],
  expectedResults: [er('TC-001.S1', 'not-verified', { reason: 'cancelled', durationMs: null }), er('TC-002.S1', 'not-verified', { reason: 'cancelled', durationMs: null })],
  totals: { tests: 2, testsPassed: 0, testsFailed: 0, testsOther: 2, expectedResults: 2, passed: 0, failed: 0, notVerified: 2 }, evidence: [],
});

type RunMode = 'completed' | 'cancelled' | 'failed' | 'refuse';
type GenMode = 'generated' | 'reused' | 'failed' | 'cancelled' | 'refuse';

async function setup(o: { signIn?: boolean; story?: 'complete' | 'needs-data'; render?: () => Promise<Buffer>; jobActive?: () => boolean | 'plan' | 'execute'; staleClarifications?: string } = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'gk-pwexec-'));
  const dir = path.join(root, String(STORY), RUN, 'execute', EXEC);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'execution_plan.json'), '{"execution_story":"synthetic"}\n');
  const config = { artifactRoot: root, project: defaultProjectContext(), repoRoot: process.cwd() } as never;
  const store = new PlaywrightExecutionStore(config);
  const t = await store.begin(IDS, 'plan', 0);
  await store.completePlan(IDS, t.token, PLAN);
  const planSha = sha(PLAN);
  const calls: string[] = [];
  const mode = { gen: 'generated' as GenMode, run: 'completed' as RunMode, aborted: false };
  const generator = {
    generate: async () => {
      calls.push('generate');
      if (mode.gen === 'refuse') throw new ExecuteError('invalid-state', 'The saved plan is no longer valid.');
      if (mode.gen === 'failed') return { status: 'failed', failure: { kind: 'validation', message: 'The generated tests did not validate.' }, issues: ['TC-002 has no verify'], files: null, unmappedCases: [], notes: [] } satisfies ExecutionGenerateResult;
      if (mode.gen === 'cancelled') return { status: 'cancelled', failure: null, issues: [], files: null, unmappedCases: [], notes: [] } satisfies ExecutionGenerateResult;
      let files = store.reusableTests(IDS);
      let status: ExecutionGenerateResult['status'] = 'reused';
      if (!files) {
        const b = await store.begin(IDS, 'generate', store.read(IDS).revision);
        await store.completeGeneration(IDS, b.token, [{ name: 'a.spec.ts', content: "import { test } from '@playwright/test';\n", caseIds: ['TC-001'] }]);
        files = store.reusableTests(IDS);
        status = 'succeeded';
      }
      if (mode.aborted) progressState.abort.abort();
      return { status, failure: null, issues: [], files, unmappedCases: [{ localCaseId: 'TC-002', title: 'Failing case', reason: 'no-generated-test' as const, detail: null }], notes: [] } satisfies ExecutionGenerateResult;
    },
  };
  const runInputs: Array<Record<string, unknown>> = [];
  const runner = {
    run: async (input: Record<string, unknown>): Promise<ExecutionRunResult> => {
      calls.push('run');
      runInputs.push(input);
      if (mode.run === 'refuse') throw new ExecuteError('invalid-state', 'Another operation is running or was interrupted for this execution story.');
      const b = await store.begin(IDS, 'run', store.read(IDS).revision);
      if (mode.run === 'failed') { await store.fail(IDS, b.token, 'run', 'Sign-in', 'Automated sign-in stopped.'); return { status: 'failed', failure: { kind: 'sign-in', message: 'Automated sign-in stopped.' }, totals: null }; }
      const savedPlan = store.readState(IDS)!.plan!.sha256; // the plan as saved now (a later Save Plan changes it)
      const r = mode.run === 'cancelled' ? cancelledResults(savedPlan) : resultsFor(savedPlan);
      await store.completeRun(IDS, b.token, { results: JSON.stringify(r), evidence: r.evidence.map((e) => ({ name: e.file, bytes: PNG })), cancelled: mode.run === 'cancelled' });
      return { status: mode.run === 'cancelled' ? 'cancelled' : 'completed', failure: null, totals: r.totals };
    },
  };
  const rendered: string[] = [];
  const reporter = new ExecutionPlaywrightReportService(config, { render: o.render ?? (async () => { rendered.push('pdf'); return FAKE_PDF; }), product: { name: 'Gatekeeper', description: 'Agentic QA', version: '0.1.0' } });
  const stories = { read: () => ({ status: o.story ?? 'complete', execution_story: { environment: 'devtest' }, ...(o.staleClarifications ? { clarifications: { context: null, status: { items: 1, gapIds: ['GAP-A-01'], stale: true, changedGapIds: ['GAP-A-01'], reason: o.staleClarifications } } } : {}) }) as never };
  const signIn = o.signIn ?? true;
  const service = new ExecutionPlaywrightExecuteService(config, stories, generator as never, runner as never, reporter, {
    browserConfig: () => ({ autoSignIn: signIn ? {} : null, autoSignInProblems: signIn ? [] : ['SSO_AUTO_SIGNIN must be true', 'SSO_PASSWORD is not set'] }) as never,
    ...(o.jobActive ? { jobActive: o.jobActive } : {}),
  });
  const logs: Array<{ m: string; level: string }> = [];
  const progressState = { abort: new AbortController() };
  const progress = () => ({ signal: progressState.abort.signal, stage: () => undefined, log: (m: string, level = 'info') => { logs.push({ m, level }); } });
  const run = (typedName = TYPED) => service.execute({ ...IDS, actor: 'alice-operator', typedName, progress: progress() });
  return { root, dir, store, service, reporter, calls, mode, logs, run, runInputs, planSha, rendered, progressState };
}
const files = (dir: string): string[] => readdirSync(dir).sort();
const hash = (dir: string, n: string): string => sha(readFileSync(path.join(dir, n)));
async function rejects(p: Promise<unknown> | (() => unknown), code: string, text?: RegExp): Promise<void> {
  const fn = typeof p === 'function' ? async () => p() : () => p;
  await assert.rejects(fn, (e: unknown) => e instanceof ExecuteError && e.code === code && (!text || text.test(e.message)));
}

describe('Execute readiness and refusals', () => {
  it('is ready only for a complete story, a verified current plan, nothing running and a configured automated sign-in', async () => {
    const e = await setup();
    assert.deepEqual(e.service.readiness(IDS), { ready: true, note: null });
    const noSignIn = await setup({ signIn: false });
    const r = noSignIn.service.readiness(IDS);
    assert.equal(r.ready, false);
    assert.match(r.note ?? '', /Automated sign-in is required and is not configured: SSO_AUTO_SIGNIN must be true; SSO_PASSWORD is not set/);
    assert.match(r.note ?? '', /no manual sign-in/);
    const needs = await setup({ story: 'needs-data' });
    assert.match(needs.service.readiness(IDS).note ?? '', /not saved yet/);
    const busy = await setup();
    await busy.store.begin(IDS, 'generate', busy.store.read(IDS).revision);
    assert.match(busy.service.readiness(IDS).note ?? '', /running or was interrupted/);
    const stale = await setup();
    writeFileSync(path.join(stale.dir, 'execution_plan.json'), '{"execution_story":"changed"}\n');
    assert.match(stale.service.readiness(IDS).note ?? '', /save a new plan/);
    const unsaved = await setup();
    const fresh = path.join(unsaved.root, String(STORY), RUN, 'execute', 'ES20260102T000000Z-abcdef');
    mkdirSync(fresh, { recursive: true });
    writeFileSync(path.join(fresh, 'execution_plan.json'), '{"execution_story":"x"}\n');
    assert.deepEqual(unsaved.service.readiness({ ...IDS, executionId: 'ES20260102T000000Z-abcdef' }), { ready: false, note: 'Save the plan first.' });
  });

  it('refuses a missing or overlong typed name and a not-ready story before anything starts', async () => {
    const e = await setup();
    await rejects(e.run('   '), 'invalid-input', /Type your name/);
    await rejects(e.run('x'.repeat(201)), 'invalid-input', /longer than 200/);
    const off = await setup({ signIn: false });
    await rejects(off.run(), 'invalid-state', /Automated sign-in is required/);
    assert.deepEqual([e.calls, off.calls], [[], []], 'no service was called');
    assert.deepEqual(files(e.dir).filter((n) => n !== 'plan.md' && n !== 'execution_plan.json' && n !== 'playwright-state.json'), []);
  });

  it('is not ready, and refuses to start, when Review answers changed after the execution story was made', async () => {
    const reason = 'Review answers changed after this execution story was made (GAP-A-01); make the execution story again.';
    const e = await setup({ staleClarifications: reason });
    assert.deepEqual(e.service.readiness(IDS), { ready: false, note: reason });
    await rejects(e.run(), 'invalid-state', /Review answers changed/);
    assert.deepEqual(e.calls, [], 'nothing was generated or run');
  });
});

describe('Execute orchestration', () => {
  it('generates, runs and reports in that order, ends with results and a current report, and passes the typed name only to the run', async () => {
    const e = await setup();
    const r = await e.run();
    assert.deepEqual(e.calls, ['generate', 'run']);
    assert.deepEqual([r.status, r.phase, r.generation, r.run, r.report.state, r.report.basis, r.failure], ['completed', 'report', 'succeeded', 'completed', 'generated', 'this-run', null]);
    assert.equal(e.runInputs[0].typedName, TYPED);
    assert.deepEqual(files(e.dir), ['playwright-evidence', 'execution_plan.json', REPORT_HTML, REPORT_PDF, 'plan.md', 'playwright-results.json', 'playwright-state.json', 'tests'].sort());
    assert.equal(e.reporter.status(IDS).state, 'fresh');
    const text = JSON.stringify([e.logs, r]);
    assert.ok(!text.includes(TYPED) && !text.includes('alice-operator'), 'neither the typed name nor the actor appears in the logs or the result');
    const order = e.logs.map((l) => l.m).filter((m) => /Step \d of 3/.test(m)).map((m) => m.match(/Step (\d)/)![1]);
    assert.deepEqual(order, ['1', '2', '3']);
    assert.ok(e.logs.some((l) => l.level === 'warn' && /TC-002/.test(l.m) && /no generated test/.test(l.m)));
  });

  it('reuses valid tests: a second Execute does not generate again but still runs and reports', async () => {
    const e = await setup();
    await e.run();
    const testsBefore = hash(e.dir, path.join('tests', 'a.spec.ts'));
    const r = await e.run();
    assert.equal(r.generation, 'reused');
    assert.equal(hash(e.dir, path.join('tests', 'a.spec.ts')), testsBefore);
    assert.deepEqual(e.calls, ['generate', 'run', 'generate', 'run']);
  });

  it('stops at a generation failure: no run, no report, and the reason is returned', async () => {
    const e = await setup();
    e.mode.gen = 'failed';
    const r = await e.run();
    assert.deepEqual([r.status, r.phase, r.generation, r.run, r.report.state], ['failed', 'generation', 'failed', null, 'skipped']);
    assert.match(r.failure?.message ?? '', /did not validate/);
    assert.deepEqual(e.calls, ['generate']);
    assert.deepEqual(files(e.dir).filter((n) => n.startsWith('playwright-report') || n === 'playwright-results.json'), []);
    assert.ok(e.logs.some((l) => l.level === 'error' && /TC-002 has no verify/.test(l.m)));
  });

  it('stops when generation is refused or cancelled, and when the job is cancelled before the run', async () => {
    const refused = await setup();
    refused.mode.gen = 'refuse';
    const a = await refused.run();
    assert.deepEqual([a.status, a.phase, a.run, refused.calls], ['failed', 'generation', null, ['generate']]);
    const cancelled = await setup();
    cancelled.mode.gen = 'cancelled';
    const b = await cancelled.run();
    assert.deepEqual([b.status, b.phase, b.run, cancelled.calls], ['cancelled', 'generation', null, ['generate']]);
    const before = await setup();
    before.mode.aborted = true;
    const c = await before.run();
    assert.deepEqual([c.status, c.generation, c.run, before.calls], ['cancelled', 'succeeded', null, ['generate']]);
    assert.deepEqual(files(before.dir).filter((n) => n.startsWith('playwright-report')), []);
  });

  it('after a cancelled run the partial results are stored and the report is still made', async () => {
    const e = await setup();
    e.mode.run = 'cancelled';
    const r = await e.run();
    assert.deepEqual([r.status, r.run, r.report.state, r.report.basis], ['cancelled', 'cancelled', 'generated', 'this-run']);
    const view = e.service.outcomes(IDS);
    assert.equal(view.run?.status, 'cancelled');
    assert.equal(view.run?.partial, true);
    assert.deepEqual(view.cases.map((c) => [c.caseId, c.outcome]), [['TC-001', 'Not Verified'], ['TC-002', 'Not Verified']]);
    assert.equal(view.report.state, 'fresh');
    assert.match(readFileSync(path.join(e.dir, REPORT_HTML), 'utf8'), /Cancelled run\./);
  });

  it('after a failed run with earlier results it keeps them, still attempts the report and says the report shows the earlier results', async () => {
    const e = await setup();
    await e.run();
    const results = hash(e.dir, 'playwright-results.json');
    const evidence = readdirSync(path.join(e.dir, 'playwright-evidence')).sort();
    e.mode.run = 'failed';
    await new Promise((r) => setTimeout(r, 20));
    const r = await e.run();
    assert.deepEqual([r.status, r.phase, r.run, r.report.state, r.report.basis], ['failed', 'report', 'failed', 'generated', 'earlier-run']);
    assert.match(r.failure?.message ?? '', /Automated sign-in stopped/);
    assert.equal(hash(e.dir, 'playwright-results.json'), results, 'the earlier results are preserved');
    assert.deepEqual(readdirSync(path.join(e.dir, 'playwright-evidence')).sort(), evidence);
    assert.ok(e.logs.some((l) => l.level === 'warn' && /stored no new results/.test(l.m)));
  });

  it('after a failed first run there are no results, so no report is made', async () => {
    const e = await setup();
    e.mode.run = 'failed';
    const r = await e.run();
    assert.deepEqual([r.status, r.report.state, e.rendered.length], ['failed', 'skipped', 0]);
    assert.deepEqual(files(e.dir).filter((n) => n.startsWith('playwright-report') || n === 'playwright-results.json'), []);
  });

  it('a run refused before it started produced nothing new, so no report is attempted and earlier results stay', async () => {
    const e = await setup();
    await e.run();
    const rendered = e.rendered.length;
    const results = hash(e.dir, 'playwright-results.json');
    e.mode.run = 'refuse';
    const r = await e.run();
    assert.deepEqual([r.status, r.phase, r.run, r.report.state, e.rendered.length], ['failed', 'run', null, 'skipped', rendered]);
    assert.equal(hash(e.dir, 'playwright-results.json'), results);
  });

  it('a report failure keeps the results, finishes with a warning, and generating the report again starts no test', async () => {
    let fail = true;
    const e = await setup({ render: async () => { if (fail) throw new Error('renderer down'); return FAKE_PDF; } });
    const r = await e.run();
    assert.deepEqual([r.status, r.run, r.report.state], ['completed', 'completed', 'failed']);
    assert.match(r.report.message ?? '', /renderer down/);
    assert.ok(e.logs.some((l) => l.level === 'warn' && /Generate report/.test(l.m)));
    assert.deepEqual(files(e.dir).filter((n) => n.startsWith('playwright-report')), []);
    const view = e.service.outcomes(IDS);
    assert.equal(view.available, true, 'the results are there');
    assert.equal(view.report.state, 'none');
    const results = hash(e.dir, 'playwright-results.json');
    const calls = e.calls.length;
    fail = false;
    assert.equal((await e.service.generateReport(IDS)).state, 'fresh');
    assert.equal(e.calls.length, calls, 'neither the generator nor the runner was called');
    assert.equal(hash(e.dir, 'playwright-results.json'), results);
    assert.equal(e.service.outcomes(IDS).report.state, 'fresh');
  });
});

describe('Execute results view', () => {
  it('shows nothing before a run, then the backend-derived case outcomes that match the report', async () => {
    const e = await setup();
    const none = e.service.outcomes(IDS);
    assert.deepEqual([none.available, none.problem, none.cases, none.report.state], [false, null, [], 'none']);
    await e.run();
    const v = e.service.outcomes(IDS);
    assert.deepEqual(v.cases.map((c) => [c.caseId, c.adoTestCaseId, c.title, c.outcome]), [['TC-001', '12345', 'Highlight the text', 'Passed'], ['TC-002', 'not published', 'Failing case', 'Failed']]);
    assert.deepEqual(v.counts?.cases, { Passed: 1, Failed: 1, Blocked: 0, 'Not Verified': 0 });
    assert.equal(v.forCurrentPlan, true);
    assert.equal(v.report.state, 'fresh');
    assert.ok(v.requests?.note.startsWith('Requests are recorded only.'));
    const html = readFileSync(path.join(e.dir, REPORT_HTML), 'utf8');
    for (const c of v.cases) assert.ok(html.includes(`<td class="mono">${c.caseId}</td><td>${c.adoTestCaseId}</td><td>${c.title}</td><td><span class="badge`) && html.includes(`>${c.outcome}</span>`));
    assert.ok(!JSON.stringify(v).includes(TYPED) && !JSON.stringify(v).includes('alice-operator'));
  });

  it('does not show tampered results or results of an earlier plan as current', async () => {
    const e = await setup();
    await e.run();
    writeFileSync(path.join(e.dir, 'playwright-results.json'), '{"tampered":true}');
    const bad = e.service.outcomes(IDS);
    assert.equal(bad.available, false);
    assert.match(bad.problem ?? '', /hash|do not verify/);
    assert.deepEqual(bad.cases, []);
    const old = await setup();
    await old.run();
    writeFileSync(path.join(old.dir, 'execution_plan.json'), '{"execution_story":"changed"}\n');
    const t = await old.store.begin(IDS, 'plan', old.store.read(IDS).revision);
    await old.store.completePlan(IDS, t.token, `${PLAN}\n`);
    const v = old.service.outcomes(IDS);
    assert.deepEqual([v.available, v.forCurrentPlan], [true, false]);
    assert.match(v.problem ?? '', /earlier plan/);
    assert.equal(v.report.state, 'stale');
  });

  it('serves a report file only while it is current', async () => {
    const e = await setup();
    assert.throws(() => e.service.reportFile(IDS, 'pdf'), (x: unknown) => x instanceof ExecuteError && x.code === 'not-found');
    await e.run();
    const f = e.service.reportFile(IDS, 'pdf');
    assert.deepEqual([f.name, f.type, f.bytes.equals(FAKE_PDF)], ['playwright-report.pdf', 'application/pdf', true]);
    assert.equal(e.service.reportFile(IDS, 'html').type, 'text/html; charset=utf-8');
    e.mode.run = 'completed';
    writeFileSync(path.join(e.dir, REPORT_PDF), Buffer.from('%PDF-1.7 replaced\n'));
    assert.throws(() => e.service.reportFile(IDS, 'pdf'), ExecuteError);
    assert.equal(existsSync(path.join(e.dir, REPORT_HTML)), true);
  });
});

describe('Execute and Save Plan exclude each other; results of an earlier plan', () => {
  it('refuses to start while a Save Plan or an Execute job of the story is queued or running, but the job itself still runs', async () => {
    let active: boolean | 'plan' | 'execute' = false;
    const e = await setup({ jobActive: () => active });
    assert.doesNotThrow(() => e.service.preflight(IDS, TYPED));
    active = 'plan';
    await rejects(() => e.service.preflight(IDS, TYPED), 'invalid-state', /A planning job for this story is still queued or running/);
    active = 'execute';
    await rejects(() => e.service.preflight(IDS, TYPED), 'invalid-state', /An Execute job for this story is still queued or running/);
    const r = await e.run();
    assert.equal(r.status, 'completed', 'the job started earlier is not blocked by its own queue entry');
  });

  it('results of an earlier plan stay on disk but no report is offered, served or generated for them', async () => {
    const e = await setup();
    await e.run();
    assert.equal(e.service.reportStatus(IDS).state, 'fresh');
    const resultsBefore = hash(e.dir, 'playwright-results.json');
    const evidenceBefore = readdirSync(path.join(e.dir, 'playwright-evidence')).sort();
    const t = await e.store.begin(IDS, 'plan', e.store.read(IDS).revision);
    await e.store.completePlan(IDS, t.token, `${PLAN}\n- A new locator was found.\n`);
    const st = e.service.reportStatus(IDS);
    assert.equal(st.state, 'stale');
    assert.match(st.reason ?? '', /earlier plan/);
    const v = e.service.outcomes(IDS);
    assert.deepEqual([v.available, v.forCurrentPlan, v.report.state], [true, false, 'stale']);
    assert.match(v.problem ?? '', /earlier plan/);
    assert.throws(() => e.service.reportFile(IDS, 'pdf'), (x: unknown) => x instanceof ExecuteError && /earlier plan/.test(x.message));
    assert.throws(() => e.service.reportFile(IDS, 'html'), ExecuteError);
    await assert.rejects(e.service.generateReport(IDS), ExecuteError);
    assert.equal(hash(e.dir, 'playwright-results.json'), resultsBefore, 'results are preserved');
    assert.deepEqual(readdirSync(path.join(e.dir, 'playwright-evidence')).sort(), evidenceBefore, 'evidence is preserved');
    assert.equal(existsSync(path.join(e.dir, REPORT_HTML)), true, 'the old report files are kept, only not offered');
    // Executing again for the new plan makes results and a report that belong to it.
    const r = await e.run();
    assert.equal(r.status, 'completed');
    assert.deepEqual([e.service.outcomes(IDS).forCurrentPlan, e.service.reportStatus(IDS).state], [true, 'fresh']);
  });
});
