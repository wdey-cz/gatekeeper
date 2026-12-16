// V2 Playwright workflow, Stage 5: the report service (store, verification, atomic HTML and PDF, freshness). Synthetic temp folders and a fake
// renderer; one test renders a real PDF with the local headless Chromium and reads it back with pdfjs. No Claude, no Azure DevOps, no Edge, no
// Devtest, no network.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { defaultProjectContext } from '../../projects/registry';
import { PlaywrightExecutionStore } from '../execute/playwrightExecutionStore';
import { META_PDF, META_RESULTS, REPORT_HTML, REPORT_PDF } from '../execute/playwrightReport';
import { ExecutionPlaywrightReportService } from '../execute/playwrightReportService';
import { PlaywrightResults, REQUESTS_NOTE } from '../execute/playwrightResults';
import { ExecuteError } from '../execute/store';
import type { PdfRenderer } from '../report/pdf';

const STORY = 1001;
const RUN = '20260101T000000Z-aaaaaa';
const EXEC = 'ES20260101T000000Z-abcdef';
const IDS = { storyId: STORY, runId: RUN, executionId: EXEC };
const sha = (b: Buffer | string): string => createHash('sha256').update(b).digest('hex');
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const FAKE_PDF = Buffer.from('%PDF-1.7 fake renderer output\n%%EOF\n');

const PLAN = `# Playwright test plan: story 1001

## Scenario 1: TC-001 Highlight the text
- Local test case ID: TC-001
- ADO test case ID: 12345

### Objective (original)

Check the highlight.

### Steps and expected results (original)

1. Open the page
   - Expected [TC-001.S1]: Page shows the title
2. Select the text
   - Expected [TC-001.S2]: The text is highlighted

## Scenario 2: TC-002 Failing case
- Local test case ID: TC-002
- ADO test case ID: not published

### Objective (original)

Fail on purpose.

### Steps and expected results (original)

1. Look
   - Expected [TC-002.S1]: Heading reads Alpha

## Scenario 3: TC-003 No test
- Local test case ID: TC-003
- ADO test case ID: not published

### Objective (original)

Nothing generated.

### Steps and expected results (original)

1. Anything
   - Expected [TC-003.S1]: Something
`;

const entry = (file: string, kind: 'verify' | 'final' | 'failure', testId: string, er: string | null) => ({ file, sha256: sha(PNG), bytes: PNG.length, kind, testId, expectedResultId: er });
const test = (testId: string, caseId: string, status: 'passed' | 'failed', extra: object = {}) => ({
  testId, file: `${caseId}.spec.ts`, title: `${caseId} | ADO not published | t`, caseId, adoTestCaseId: null, status, durationMs: 50, error: null, blockedReason: null,
  selections: { matched: 0, notMatched: 0 }, blockedHosts: [], externalPassiveHosts: [], ...extra,
});
const er = (id: string, status: string, extra: object = {}) => ({ id, caseId: id.split('.')[0], testId: null, status, reason: null, message: null, evidence: null, durationMs: 5, ...extra });

function resultsFor(planSha: string, over: Record<string, unknown> = {}): PlaywrightResults {
  return PlaywrightResults.parse({
    schemaVersion: 'gatekeeper-playwright-results/1.0', project: 'sm1', storyId: STORY, runId: RUN, executionId: EXEC, status: 'completed', planSha256: planSha, environment: 'devtest',
    startedAt: '2026-12-14T10:00:00.000Z', endedAt: '2026-12-14T10:01:00.000Z', durationMs: 60000, startedBy: 'alice-operator', acknowledgedName: 'Pat Typed',
    runner: { exitCode: 1, timedOut: false, durationMs: 59000 }, signIn: { outcome: 'signed-in', required: true, waitedMs: 0 }, edgeVersion: '120.0.1',
    tests: [test('T001', 'TC-001', 'passed'), test('T002', 'TC-002', 'failed', { error: 'boom' })],
    expectedResults: [
      er('TC-001.S1', 'passed', { testId: 'T001', evidence: 'T001-verify-1-TC-001.S1.png' }), er('TC-001.S2', 'passed', { testId: 'T001', evidence: 'T001-verify-2-TC-001.S2.png' }),
      er('TC-002.S1', 'failed', { testId: 'T002', message: 'expect(locator).toHaveText(expected) failed', evidence: 'T002-verify-1-TC-002.S1.png' }),
      er('TC-003.S1', 'not-verified', { reason: 'no-generated-test', durationMs: null }),
    ],
    casesWithoutTests: [{ caseId: 'TC-003', title: 'No test' }],
    requests: { note: REQUESTS_NOTE, observed: 1, referencingSuppliedData: 0, notReferencing: 1, items: [{ method: 'POST', host: 'devtest.example.com', path: '/api/x' }] },
    totals: { tests: 2, testsPassed: 1, testsFailed: 1, testsOther: 0, expectedResults: 4, passed: 2, failed: 1, notVerified: 1 },
    evidence: [entry('T001-verify-1-TC-001.S1.png', 'verify', 'T001', 'TC-001.S1'), entry('T001-verify-2-TC-001.S2.png', 'verify', 'T001', 'TC-001.S2'), entry('T002-verify-1-TC-002.S1.png', 'verify', 'T002', 'TC-002.S1'), entry('T002-failure.png', 'failure', 'T002', null)],
    notes: [], ...over,
  });
}
const evidenceFor = (r: PlaywrightResults) => r.evidence.map((e) => ({ name: e.file, bytes: PNG }));

async function ready(opts: { render?: PdfRenderer; results?: boolean; maxEmbeddedBytes?: number } = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'gk-pwreport-'));
  const dir = path.join(root, String(STORY), RUN, 'execute', EXEC);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'execution_plan.json'), '{"execution_story":"synthetic"}\n');
  const config = { artifactRoot: root, project: defaultProjectContext() };
  const store = new PlaywrightExecutionStore(config);
  let t = await store.begin(IDS, 'plan', 0);
  await store.completePlan(IDS, t.token, PLAN);
  t = await store.begin(IDS, 'generate', store.read(IDS).revision);
  await store.completeGeneration(IDS, t.token, [{ name: 'a.spec.ts', content: "import { test } from '@playwright/test';\n", caseIds: ['TC-001'] }]);
  const planSha = sha(PLAN);
  const calls: Array<{ html: string }> = [];
  const service = new ExecutionPlaywrightReportService(config, {
    render: opts.render ?? (async (i) => { calls.push({ html: i.html }); return FAKE_PDF; }), now: () => new Date('2026-12-14T11:00:00.000Z'),
    product: { name: 'Gatekeeper', description: 'Agentic QA', version: '0.1.0' }, maxEmbeddedBytes: opts.maxEmbeddedBytes,
  });
  const run = async (over: Record<string, unknown> = {}): Promise<PlaywrightResults> => {
    const r = resultsFor(planSha, over);
    const tok = await store.begin(IDS, 'run', store.read(IDS).revision);
    await store.completeRun(IDS, tok.token, { results: JSON.stringify(r), evidence: evidenceFor(r) });
    return r;
  };
  if (opts.results !== false) await run();
  return { root, dir, store, service, calls, run, planSha, config };
}
const files = (dir: string): string[] => readdirSync(dir).sort();
const bytesOf = (dir: string, names: string[]): string[] => names.map((n) => sha(readFileSync(path.join(dir, n))));
async function rejects(p: Promise<unknown>, text: RegExp): Promise<void> {
  await assert.rejects(p, (e: unknown) => e instanceof ExecuteError && text.test(e.message));
}

describe('Playwright report service', () => {
  it('writes only the two report files, records the results and PDF hashes, and serves them while fresh', async () => {
    const { service, dir } = await ready();
    assert.deepEqual(service.status(IDS), { state: 'none', reason: null, resultsSha256: null });
    const before = files(dir);
    const s = await service.generate(IDS);
    assert.equal(s.state, 'fresh');
    assert.deepEqual(files(dir), [...before, REPORT_HTML, REPORT_PDF].sort());
    const html = service.file(IDS, 'html').toString('utf8');
    const pdf = service.file(IDS, 'pdf');
    const results = readFileSync(path.join(dir, 'playwright-results.json'), 'utf8');
    assert.ok(html.includes(`<meta name="${META_RESULTS}" content="${sha(results)}">`));
    assert.ok(html.includes(`<meta name="${META_PDF}" content="${sha(pdf)}">`));
    assert.deepEqual(pdf, FAKE_PDF);
    assert.equal(s.resultsSha256, sha(results));
  });

  it('regeneration does not modify the results, the evidence, the tests, the plan or the state, and leaves no temporary or lock file', async () => {
    const { service, dir } = await ready();
    const names = ['playwright-results.json', 'playwright-state.json', 'plan.md', 'execution_plan.json'];
    const evidence = readdirSync(path.join(dir, 'playwright-evidence')).map((n) => path.join('playwright-evidence', n));
    const before = [bytesOf(dir, names), bytesOf(dir, evidence), bytesOf(dir, ['tests/a.spec.ts'])];
    await service.generate(IDS);
    const first = bytesOf(dir, [REPORT_HTML]);
    await service.generate(IDS);
    assert.deepEqual([bytesOf(dir, names), bytesOf(dir, evidence), bytesOf(dir, ['tests/a.spec.ts'])], before);
    assert.deepEqual(bytesOf(dir, [REPORT_HTML]), first, 'the same inputs give the same report');
    assert.deepEqual(files(dir).filter((n) => n.endsWith('.tmp') || n === '.lock' || n.includes('partial')), []);
    assert.deepEqual(files(dir), ['playwright-evidence', 'execution_plan.json', 'plan.md', REPORT_HTML, REPORT_PDF, 'playwright-results.json', 'playwright-state.json', 'tests'].sort());
  });

  it('renders the same HTML for the PDF and for the stored file, so outcomes agree, and embeds the unmodified logo once', async () => {
    const { service, dir, calls } = await ready();
    const logo = readFileSync(path.join(__dirname, '..', '..', '..', '..', 'ui', 'assets', 'GateKeeper.webp'));
    await service.generate(IDS);
    const stored = readFileSync(path.join(dir, REPORT_HTML), 'utf8');
    assert.equal(calls.length, 1);
    assert.equal(stored.replace(/<meta name="gk-pdf-sha256" content="[0-9a-f]{64}">/, ''), calls[0].html);
    assert.equal((stored.match(/data:image\/webp;base64,/g) ?? []).length, 1);
    assert.ok(stored.includes(logo.toString('base64')), 'the logo is embedded byte for byte');
    const rows = [...stored.matchAll(/<td class="mono">(TC-\d{3})<\/td><td>([^<]*)<\/td><td>[^<]*<\/td><td><span class="badge (\w+)">([^<]+)<\/span>/g)].map((m) => [m[1], m[4]]);
    assert.deepEqual(rows, [['TC-001', 'Passed'], ['TC-002', 'Failed'], ['TC-003', 'Not Verified']]);
  });

  it('refuses without results, with unverifiable results, or for an earlier plan, and writes nothing', async () => {
    const none = await ready({ results: false });
    await rejects(none.service.generate(IDS), /no recorded results/);
    assert.deepEqual(files(none.dir).filter((n) => n.startsWith('playwright-report')), []);

    const bad = await ready();
    writeFileSync(path.join(bad.dir, 'playwright-results.json'), '{"tampered":true}');
    await rejects(bad.service.generate(IDS), /hash|do not verify|does not match/);
    writeFileSync(path.join(bad.dir, 'playwright-results.json'), JSON.stringify(resultsFor(bad.planSha), null, 2));
    await rejects(bad.service.generate(IDS), /hash|do not verify|does not match/);
    assert.deepEqual(files(bad.dir).filter((n) => n.startsWith('playwright-report')), []);

    const ev = await ready();
    writeFileSync(path.join(ev.dir, 'playwright-evidence', 'T002-failure.png'), Buffer.from('changed'));
    await rejects(ev.service.generate(IDS), /T002-failure\.png|do not verify/);
    assert.deepEqual(files(ev.dir).filter((n) => n.startsWith('playwright-report')), []);

    const old = await ready();
    writeFileSync(path.join(old.dir, 'execution_plan.json'), '{"execution_story":"changed"}\n');
    const t = await old.store.begin(IDS, 'plan', old.store.read(IDS).revision);
    await old.store.completePlan(IDS, t.token, `${PLAN}\n`);
    await rejects(old.service.generate(IDS), /earlier plan/);
  });

  it('refuses while a run is in progress', async () => {
    const e = await ready();
    await e.store.begin(IDS, 'run', e.store.read(IDS).revision);
    await rejects(e.service.generate(IDS), /run operation is running/);
  });

  it('reports a report as stale after a new run, refuses to serve it and makes a current one on request', async () => {
    const e = await ready();
    await e.service.generate(IDS);
    await e.run({ endedAt: '2026-12-14T10:05:00.000Z' });
    const s = e.service.status(IDS);
    assert.equal(s.state, 'stale');
    assert.throws(() => e.service.file(IDS, 'pdf'), (x: unknown) => x instanceof ExecuteError && /earlier results/.test(x.message));
    assert.equal((await e.service.generate(IDS)).state, 'fresh');
    assert.ok(e.service.file(IDS, 'html').toString('utf8').includes(sha(readFileSync(path.join(e.dir, 'playwright-results.json')))));
  });

  it('refuses a changed, replaced or half-present report and never repairs it', async () => {
    const e = await ready();
    await e.service.generate(IDS);
    const html = path.join(e.dir, REPORT_HTML); const pdf = path.join(e.dir, REPORT_PDF);
    const good = [readFileSync(html), readFileSync(pdf)];
    writeFileSync(pdf, Buffer.from('%PDF-1.7 replaced\n'));
    assert.equal(e.service.status(IDS).state, 'invalid');
    assert.throws(() => e.service.file(IDS, 'pdf'), ExecuteError);
    assert.throws(() => e.service.file(IDS, 'html'), ExecuteError);
    assert.deepEqual(readFileSync(pdf), Buffer.from('%PDF-1.7 replaced\n'), 'not repaired by a read');
    writeFileSync(pdf, good[1]);
    writeFileSync(html, Buffer.from(good[0].toString('utf8').replace(/<meta name="gk-results-sha256" content="[0-9a-f]{64}">/, '')));
    assert.equal(e.service.status(IDS).state, 'invalid');
    writeFileSync(html, good[0]);
    assert.equal(e.service.status(IDS).state, 'fresh');
    rmSync(pdf);
    assert.equal(e.service.status(IDS).state, 'invalid');
    assert.match(e.service.status(IDS).reason ?? '', /Only one/);
    assert.throws(() => e.service.file(IDS, 'html'), ExecuteError);
  });

  it('serves nothing and raises not-found when no report exists', async () => {
    const e = await ready();
    assert.throws(() => e.service.file(IDS, 'html'), (x: unknown) => x instanceof ExecuteError && x.code === 'not-found');
    await assert.rejects(e.service.generate({ ...IDS, executionId: 'ES20260101T000000Z-ffffff' }), (x: unknown) => x instanceof ExecuteError && x.code === 'not-found');
  });

  it('stores nothing and keeps the earlier report when the renderer fails or returns no PDF', async () => {
    let mode: 'ok' | 'throw' | 'junk' = 'ok';
    const e = await ready({ render: async () => { if (mode === 'throw') throw new Error('renderer down'); return mode === 'junk' ? Buffer.from('not a pdf') : FAKE_PDF; } });
    await e.service.generate(IDS);
    const before = bytesOf(e.dir, [REPORT_HTML, REPORT_PDF]);
    mode = 'throw';
    await assert.rejects(e.service.generate(IDS), /renderer down/);
    mode = 'junk';
    await rejects(e.service.generate(IDS), /no valid PDF/);
    assert.deepEqual(bytesOf(e.dir, [REPORT_HTML, REPORT_PDF]), before);
    assert.equal(e.service.status(IDS).state, 'fresh');
    assert.deepEqual(files(e.dir).filter((n) => n.endsWith('.tmp')), []);
  });

  it('stores nothing when the results are replaced while the PDF is being rendered', async () => {
    const holder: { run?: () => Promise<unknown> } = {};
    const e = await ready({ render: async () => { await holder.run?.(); return FAKE_PDF; } });
    holder.run = () => e.run({ endedAt: '2026-12-14T10:09:00.000Z' });
    await rejects(e.service.generate(IDS), /changed while the report was being made/);
    assert.deepEqual(files(e.dir).filter((n) => n.startsWith('playwright-report')), []);
  });

  it('two concurrent generations both finish and leave one consistent, fresh pair', async () => {
    const e = await ready();
    const [a, b] = await Promise.all([e.service.generate(IDS), e.service.generate(IDS)]);
    assert.equal(a.state, 'fresh');
    assert.equal(b.state, 'fresh');
    assert.equal(e.service.status(IDS).state, 'fresh');
    assert.deepEqual(files(e.dir).filter((n) => n.endsWith('.tmp') || n === '.lock'), []);
  });

  it('keeps the typed name, the person who started the run, supplied-looking values and absolute paths out of both files', async () => {
    const e = await ready();
    await e.service.generate(IDS);
    const html = readFileSync(path.join(e.dir, REPORT_HTML), 'utf8');
    for (const secret of ['Pat Typed', 'alice-operator', e.root, 'C:\\Users']) assert.ok(!html.includes(secret), secret);
    assert.ok(html.includes('Run confirmed by the person starting it.'));
  });

  it('omits passed-case screenshots beyond the cap, says so, and never deletes an evidence file', async () => {
    const one = `data:image/png;base64,${PNG.toString('base64')}`.length;
    const e = await ready({ maxEmbeddedBytes: one * 2 + 5 });
    const before = readdirSync(path.join(e.dir, 'playwright-evidence')).sort();
    await e.service.generate(IDS);
    const html = readFileSync(path.join(e.dir, REPORT_HTML), 'utf8');
    assert.match(html, /Screenshots not shown\./);
    assert.equal((html.match(/<img class="shot"/g) ?? []).length, 2);
    assert.ok(html.includes('T001-verify-1-TC-001.S1.png') && /not shown \(omitted: the report size limit/.test(html));
    assert.deepEqual(readdirSync(path.join(e.dir, 'playwright-evidence')).sort(), before);
  });
});

async function pdfText(pdf: Buffer): Promise<string> {
  const lib = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const doc = await lib.getDocument({ data: new Uint8Array(pdf), disableFontFace: true, useSystemFonts: false, isOffscreenCanvasSupported: false, verbosity: 0 }).promise;
  let out = '';
  for (let n = 1; n <= doc.numPages; n += 1) {
    const c = await (await doc.getPage(n)).getTextContent();
    out += (c.items as Array<{ str?: string }>).map((i) => i.str ?? '').join(' ');
  }
  return out;
}

describe('Playwright report: real PDF (local headless Chromium)', () => {
  it('renders a valid PDF whose text carries the same case outcomes as the HTML', { timeout: 120_000 }, async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'gk-pwreport-pdf-'));
    const e = await (async () => {
      const dir = path.join(root, String(STORY), RUN, 'execute', EXEC);
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, 'execution_plan.json'), '{"execution_story":"synthetic"}\n');
      const config = { artifactRoot: root, project: defaultProjectContext() };
      const store = new PlaywrightExecutionStore(config);
      let t = await store.begin(IDS, 'plan', 0);
      await store.completePlan(IDS, t.token, PLAN);
      t = await store.begin(IDS, 'generate', store.read(IDS).revision);
      await store.completeGeneration(IDS, t.token, [{ name: 'a.spec.ts', content: "import { test } from '@playwright/test';\n" }]);
      const r = resultsFor(sha(PLAN));
      t = await store.begin(IDS, 'run', store.read(IDS).revision);
      await store.completeRun(IDS, t.token, { results: JSON.stringify(r), evidence: evidenceFor(r) });
      return { dir, service: new ExecutionPlaywrightReportService(config, { now: () => new Date('2026-12-14T11:00:00.000Z') }) };
    })();
    const s = await e.service.generate(IDS);
    assert.equal(s.state, 'fresh');
    const pdf = e.service.file(IDS, 'pdf');
    assert.equal(pdf.subarray(0, 5).toString('latin1'), '%PDF-');
    assert.match(pdf.subarray(-1024).toString('latin1'), /%%EOF\s*$/);
    const text = await pdfText(pdf);
    for (const needle of ['Playwright Execution Report', 'TC-001', 'TC-002', 'TC-003', 'Passed', 'Failed', 'Not Verified', 'Cases without generated tests', 'Recorded requests', 'Run confirmed by the person starting it.', 'Highlight the text', 'Page shows the title']) {
      assert.ok(text.includes(needle), `the PDF text carries "${needle}"`);
    }
    assert.ok(!/Pat Typed|alice-operator/.test(text));
    assert.ok(text.replace(/\s+/g, ' ').includes('Requests are recorded only.'));
    assert.equal(existsSync(path.join(e.dir, REPORT_HTML)), true);
  });
});
