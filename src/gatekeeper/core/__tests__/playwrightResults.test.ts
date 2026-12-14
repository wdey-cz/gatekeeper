// V2 Playwright workflow, Stage 4: the results schema, the Playwright report reader, the spec scanner and the pure results builder.
// No browser, no process, no network.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { MAX_EVIDENCE_FILES } from '../execute/playwrightExecutionSchema';
import { buildResults, containsValue, isPng, parseResults, readReport, REQUESTS_NOTE, scanSpec, type BuildInput, type ReportTest, type ScannedTest } from '../execute/playwrightResults';
import type { PlanCase } from '../execute/playwrightGenerate';

const PLAN: PlanCase[] = [
  { caseId: 'TC-001', adoId: 12345, expectedIds: ['TC-001.S1', 'TC-001.S2'] },
  { caseId: 'TC-002', adoId: null, expectedIds: ['TC-002.S2'] },
  { caseId: 'TC-003', adoId: null, expectedIds: ['TC-003.S1'] },
];
const APPROVED = PLAN.map((p) => ({ localCaseId: p.caseId, title: `Case ${p.caseId}` }));
const SHA = 'a'.repeat(64);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9]);
const T1 = 'TC-001 | ADO 12345 | first';
const T2 = 'TC-002 | ADO not published | second';

const scanned = (title: string, caseId: string, ids: string[], dataEnv: string[] = []): ScannedTest => ({ title, caseId, adoText: title.includes('not published') ? 'not published' : '12345', verifies: ids.map((e) => ({ caseId, expectedId: e })), dataEnv });
const SPECS = [{ file: 'one.spec.ts', tests: [scanned(T1, 'TC-001', ['TC-001.S1', 'TC-001.S2'])] }, { file: 'two.spec.ts', tests: [scanned(T2, 'TC-002', ['TC-002.S2'])] }];
const ann = (type: string, v: unknown) => ({ type, description: JSON.stringify(v) });
const verify = (c: string, e: string, s: 'passed' | 'failed', f?: string, m?: string) => ann('gk-verify', { c, e, s, ...(f ? { f } : {}), ...(m ? { m } : {}), d: 3 });
const rt = (o: Partial<ReportTest> = {}): ReportTest => ({ status: 'passed', durationMs: 10, error: null, annotations: [], attachments: [], ...o });

function build(over: Partial<BuildInput> = {}, status: 'completed' | 'cancelled' = 'completed') {
  const files = new Map<string, Buffer>([['/ws/a.png', PNG], ['/ws/b.png', PNG], ['/ws/c.png', PNG], ['/ws/f.png', PNG], ['/ws/bad.png', Buffer.from('not a png at all')]]);
  const input: BuildInput = {
    meta: { project: 'sm1', storyId: 1001, runId: '20260101T000000Z-aaaaaa', executionId: 'ES20260101T000000Z-abcdef', planSha256: SHA, environment: 'devtest', startedAt: '2026-12-14T10:00:00.000Z', endedAt: '2026-12-14T10:01:00.000Z', actor: 'alice', typedName: 'Pat', status, runner: null, signIn: null, edgeVersion: null },
    planCases: PLAN, approved: APPROVED, specs: SPECS, report: new Map(), blocked: new Map(), readEvidence: (p) => files.get(p) ?? null, scrub: (s) => s.split('SECRET-1234').join('<data>'), ...over,
  };
  return buildResults(input);
}
const status = (r: ReturnType<typeof build>, id: string) => { const e = r.results.expectedResults.find((x) => x.id === id)!; return [e.status, e.reason]; };

describe('spec scanner', () => {
  it('reads titles, the case of each test, its verifies and the data variables it reads, from literals only', () => {
    const src = `import { test } from '@playwright/test';\ntest.describe('x', () => {\n  test("TC-001 | ADO 12345 | one", async ({ page }) => {\n    const a = process.env.GK_TESTDATA_ONE_ITEM;\n    await gk.verify(page, 'TC-001', 'TC-001.S1', async () => { await expect(x).toBe(1); });\n    await gk.verify(page, "TC-001", "TC-001.S2", () => {});\n  });\n  test('TC-002 | ADO not published | two', async () => { await gk.verify(page,'TC-002','TC-002.S2', () => {}); });\n  test(dynamicTitle, async () => {});\n});\n`;
    const t = scanSpec(src);
    assert.deepEqual(t.map((x) => [x.title, x.caseId, x.adoText]), [['TC-001 | ADO 12345 | one', 'TC-001', '12345'], ['TC-002 | ADO not published | two', 'TC-002', 'not published']]);
    assert.deepEqual(t[0].verifies.map((v) => v.expectedId), ['TC-001.S1', 'TC-001.S2']);
    assert.deepEqual(t[0].dataEnv, ['GK_TESTDATA_ONE_ITEM']);
    assert.deepEqual(t[1].dataEnv, []);
  });
  it('does not attribute a verify to a neighbouring test', () => {
    const src = "test('TC-001 | ADO not published | a', async () => { await gk.verify(page, 'TC-001', 'TC-001.S1', () => {}); });\ntest('TC-002 | ADO not published | b', async () => {});\n";
    assert.deepEqual(scanSpec(src).map((t) => t.verifies.length), [1, 0]);
  });
});

describe('Playwright report reader', () => {
  it('keys tests by file and title, merges test and attempt annotations without duplicates, and keeps only attachments with a path', () => {
    const a = { type: 'gk-selection', description: '{}' };
    const raw = { suites: [{ specs: [], suites: [{ specs: [{ title: 'T', file: 'a\\b.spec.ts', tests: [{ annotations: [a], results: [{ status: 'timedOut', duration: 12.6, errors: [{ message: 'boom' }], annotations: [a, { type: 'x', description: 'y' }], attachments: [{ name: 'gk-final', path: '/p.png' }, { name: 'inline' }] }] }] }] }] }] };
    const m = readReport(raw);
    const t = m.get('a/b.spec.ts::T')!;
    assert.deepEqual([t.status, t.durationMs, t.error], ['timedOut', 13, 'boom']);
    assert.deepEqual(t.annotations.map((x) => x.type), ['gk-selection', 'x']);
    assert.deepEqual(t.attachments, [{ name: 'gk-final', path: '/p.png' }]);
    assert.equal(readReport({}).size, 0);
    assert.throws(() => readReport({ suites: 5 }));
  });
});

describe('results builder', () => {
  it('passes an expected result only with an executed assertion and a stored PNG, fails it on a failed assertion, and keeps every other one not verified', () => {
    const report = new Map<string, ReportTest>([
      ['one.spec.ts::' + T1, rt({ annotations: [verify('TC-001', 'TC-001.S1', 'passed', 'v1'), verify('TC-001', 'TC-001.S2', 'passed', 'v2')], attachments: [{ name: 'v1', path: '/ws/a.png' }, { name: 'v2', path: '/ws/bad.png' }, { name: 'gk-final', path: '/ws/c.png' }] })],
      ['two.spec.ts::' + T2, rt({ status: 'failed', error: 'x', annotations: [verify('TC-002', 'TC-002.S2', 'failed', 'v1', 'expected y\nmore')], attachments: [{ name: 'v1', path: '/ws/b.png' }, { name: 'gk-failure', path: '/ws/f.png' }] })],
    ]);
    const r = build({ report });
    assert.deepEqual(status(r, 'TC-001.S1'), ['passed', null]);
    assert.deepEqual(status(r, 'TC-001.S2'), ['not-verified', 'no-evidence'], 'a screenshot that is not a PNG is not evidence');
    assert.deepEqual(status(r, 'TC-002.S2'), ['failed', null]);
    assert.equal(r.results.expectedResults.find((e) => e.id === 'TC-002.S2')!.message, 'expected y more');
    assert.deepEqual(status(r, 'TC-003.S1'), ['not-verified', 'no-generated-test']);
    assert.deepEqual(r.results.casesWithoutTests, [{ caseId: 'TC-003', title: 'Case TC-003', reason: null }], 'no recorded reason is reported as unknown (null), never invented');
    const why = build({ omitted: [{ caseId: 'TC-003', reason: 'Needs a save that changes data.' }, { caseId: 'TC-001', reason: 'ignored: it has a test' }] });
    assert.deepEqual(why.results.casesWithoutTests, [{ caseId: 'TC-003', title: 'Case TC-003', reason: 'Needs a save that changes data.' }]);
    assert.deepEqual(status(why, 'TC-003.S1'), ['not-verified', 'no-generated-test'], 'the outcome is unchanged by a reason');
    const old = { ...why.results, casesWithoutTests: [{ caseId: 'TC-003', title: 'Case TC-003' }] };
    assert.equal(parseResults(JSON.stringify(old))!.casesWithoutTests[0].reason, null, 'a results file written before reasons existed still reads, as unknown');
    assert.deepEqual(r.evidence.map((e) => e.name), ['T001-verify-1-TC-001.S1.png', 'T001-final.png', 'T002-verify-1-TC-002.S2.png', 'T002-failure.png']);
    assert.deepEqual(r.results.evidence.map((e) => e.file), r.evidence.map((e) => e.name));
    assert.deepEqual(r.results.totals, { tests: 2, testsPassed: 1, testsFailed: 1, testsOther: 0, expectedResults: 4, passed: 1, failed: 1, notVerified: 2 });
    assert.equal(parseResults(JSON.stringify(r.results))?.planSha256, SHA);
  });

  it('a test stopped because the browser was signed out, or whose session expired, is Blocked with a fixed reason, never data-not-supplied or a failure', () => {
    const a = build({ report: new Map([['one.spec.ts::' + T1, rt({ status: 'skipped', annotations: [{ type: 'gk-auth-unavailable', description: 'Anything the page said' }] })]]) });
    assert.equal(a.results.tests[0].status, 'blocked');
    assert.equal(a.results.tests[0].blockedReason, 'not signed in: the test browser was not authenticated, so the test was not run');
    assert.deepEqual(status(a, 'TC-001.S1'), ['not-verified', 'not-run']);
    const b = build({ report: new Map([['two.spec.ts::' + T2, rt({ status: 'failed', error: 'timeout', annotations: [{ type: 'gk-session-expired', description: 'x' }] })]]) });
    assert.equal(b.results.tests[1].status, 'blocked');
    assert.match(b.results.tests[1].blockedReason ?? '', /session expired/);
    assert.equal(b.results.totals.testsFailed, 0, 'an expired session is not an application failure');
    assert.deepEqual(status(b, 'TC-002.S2'), ['not-verified', 'not-run']);
    assert.ok(!JSON.stringify(a.results).includes('Anything the page said'), 'annotation text is never stored');
  });

  it('gives the right reason for every kind of missing verification', () => {
    const blocked = new Map([['one.spec.ts::' + T1, 'test data not supplied: X']]);
    const a = build({ blocked });
    assert.deepEqual(status(a, 'TC-001.S1'), ['not-verified', 'data-not-supplied']);
    assert.equal(a.results.tests[0].status, 'blocked');
    const b = build({ report: new Map([['one.spec.ts::' + T1, rt({ status: 'failed', annotations: [verify('TC-001', 'TC-001.S1', 'failed', undefined, 'no')] })]]) });
    assert.deepEqual(status(b, 'TC-001.S1'), ['failed', null]);
    assert.deepEqual(status(b, 'TC-001.S2'), ['not-verified', 'earlier-failure']);
    const c = build({ report: new Map([['one.spec.ts::' + T1, rt({ status: 'timedOut' })]]) });
    assert.deepEqual(status(c, 'TC-001.S1'), ['not-verified', 'not-reached']);
    const d = build();
    assert.deepEqual(status(d, 'TC-001.S1'), ['not-verified', 'not-run']);
    assert.match(d.results.tests[0].error ?? '', /did not appear/);
    const e = build({}, 'cancelled');
    assert.deepEqual(status(e, 'TC-001.S1'), ['not-verified', 'cancelled']);
    assert.equal(e.results.status, 'cancelled');
  });

  it('counts selections, aggregates and bounds the request records, and ignores malformed annotations', () => {
    const items = Array.from({ length: 60 }, (_, i) => ({ m: 'POST', h: 'h', p: `/p${i}` }));
    const report = new Map<string, ReportTest>([
      ['one.spec.ts::' + T1, rt({ annotations: [ann('gk-selection', { matched: true, expectedLength: 3, selectedLength: 3 }), ann('gk-selection', { matched: false, expectedLength: 3, selectedLength: 0 }), ann('gk-requests', { observed: 60, supplied: 10, notSupplied: 50, items }), { type: 'gk-verify', description: '{not json' }, ann('gk-verify', { c: 'TC-001', e: 'bad' }), { type: 'gk-blocked-host', description: 'evil.example' }] })],
      ['two.spec.ts::' + T2, rt({ annotations: [ann('gk-requests', { observed: 60, supplied: 0, notSupplied: 60, items })] })],
    ]);
    const r = build({ report });
    assert.deepEqual(r.results.tests[0].selections, { matched: 1, notMatched: 1 });
    assert.deepEqual(r.results.tests[0].blockedHosts, ['evil.example']);
    assert.deepEqual([r.results.requests.observed, r.results.requests.referencingSuppliedData, r.results.requests.notReferencing, r.results.requests.items.length], [120, 10, 110, 100]);
    assert.equal(r.results.requests.note, REQUESTS_NOTE);
    assert.deepEqual(status(r, 'TC-001.S1'), ['not-verified', 'not-reached']);
  });

  it('scrubs supplied values from errors, messages and titles, and containsValue detects any that remain', () => {
    const report = new Map<string, ReportTest>([['one.spec.ts::' + T1, rt({ status: 'failed', error: 'saw SECRET-1234 on the page', annotations: [verify('TC-001', 'TC-001.S1', 'failed', undefined, 'wanted SECRET-1234')] })]]);
    const r = build({ report });
    const text = JSON.stringify(r.results);
    assert.ok(!text.includes('SECRET-1234'));
    assert.match(r.results.tests[0].error ?? '', /<data>/);
    assert.equal(containsValue(r.results, ['SECRET-1234']), false);
    assert.equal(containsValue(r.results, ['first']), true, 'a value that does appear is found');
    assert.equal(containsValue(r.results, ['ab']), false, 'values shorter than four characters are not checked');
  });

  it('stops storing screenshots at the limit and says so, never marking the rest passed', () => {
    const many = Array.from({ length: MAX_EVIDENCE_FILES + 5 }, (_, i) => i);
    const files = new Map<string, Buffer>(many.map((i) => [`/ws/${i}.png`, PNG] as [string, Buffer]));
    const tests: ScannedTest[] = [scanned(T1, 'TC-001', ['TC-001.S1'])];
    const ann2 = many.map((i) => verify('TC-001', 'TC-001.S1', 'passed', `v${i}`));
    const report = new Map<string, ReportTest>([['one.spec.ts::' + T1, rt({ annotations: ann2, attachments: many.map((i) => ({ name: `v${i}`, path: `/ws/${i}.png` })) })]]);
    const r = build({ specs: [{ file: 'one.spec.ts', tests }], report, readEvidence: (p) => files.get(p) ?? null });
    assert.equal(r.results.evidence.length, MAX_EVIDENCE_FILES);
    assert.ok(r.results.notes.some((n) => /limit was reached/.test(n)));
  });

  it('isPng accepts only PNG signatures of a usable size', () => {
    assert.equal(isPng(PNG), true);
    assert.equal(isPng(Buffer.from([0x89, 0x50])), false);
    assert.equal(isPng(Buffer.from('GIF89a......')), false);
  });

  it('parseResults refuses unknown fields and a changed note', () => {
    const r = build();
    assert.ok(parseResults(JSON.stringify(r.results)));
    assert.equal(parseResults(JSON.stringify({ ...r.results, extra: 1 })), null);
    assert.equal(parseResults(JSON.stringify({ ...r.results, requests: { ...r.results.requests, note: 'x' } })), null);
    assert.equal(parseResults('{'), null);
  });
});
