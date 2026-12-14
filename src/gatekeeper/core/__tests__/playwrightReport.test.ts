// V2 Playwright workflow, Stage 5: the pure report model, the case-outcome derivation and the HTML. Synthetic data only: no browser, no
// process, no network, no Claude, no Azure DevOps.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildReportModel, CONFIRMED_BY, deriveCaseOutcome, makeReportCleaner, META_PDF, META_PLAN, META_RESULTS, parsePlanDetails, renderPlaywrightReportHtml, reportHeaderFooter,
  type ReportModel,
} from '../execute/playwrightReport';
import { PlaywrightResults, REQUESTS_NOTE } from '../execute/playwrightResults';

const SHA = 'a'.repeat(64);
const RSHA = 'b'.repeat(64);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(200, 7)]);

export const PLAN = `# Playwright test plan: story 1001

- Project: sm1

## Planner summary

A summary.

## Traceability: execution story instructions and approved test cases

| Instruction | Test cases | Requirements |
| --- | --- | --- |

## Scenario 1: TC-001 Highlight the text
- Local test case ID: TC-001
- ADO test case ID: 12345
- Application (planner): orion

### Objective (original)

Check the highlight.
Second objective line.

### Preconditions (original)

- None stated.

### Steps and expected results (original)

1. Open the page
   - Expected [TC-001.S1]: Page shows <b>Title</b>
2. Select the text
   with a second line
   - Expected [TC-001.S2]: The text is highlighted
   and stays highlighted

### Planned automation steps (planner)

1. Go

## Scenario 2: TC-002 Failing case
- Local test case ID: TC-002
- ADO test case ID: not published

### Objective (original)

Fail on purpose.

### Steps and expected results (original)

1. Look
   - Expected [TC-002.S1]: Heading reads Alpha

## Scenario 3: TC-003 Needs data
- Local test case ID: TC-003
- ADO test case ID: not published

### Objective (original)

Needs data.

### Steps and expected results (original)

1. Search
   - Expected [TC-003.S1]: Result is shown

## Scenario 4: TC-004 Times out
- Local test case ID: TC-004
- ADO test case ID: 777

### Objective (original)

Times out.

### Steps and expected results (original)

1. First
   - Expected [TC-004.S1]: First is shown
2. Second
   - Expected [TC-004.S2]: Second is shown

## Scenario 5: TC-005 No test
- Local test case ID: TC-005
- ADO test case ID: not published

### Objective (original)

No test.

### Steps and expected results (original)

1. Anything
   - Expected [TC-005.S1]: Something
`;

const ev = (file: string, kind: 'verify' | 'final' | 'failure', testId: string, er: string | null) => ({ file, sha256: RSHA, bytes: PNG.length, kind, testId, expectedResultId: er });
const T = (testId: string, caseId: string, status: PlaywrightResults['tests'][number]['status'], extra: Partial<PlaywrightResults['tests'][number]> = {}): PlaywrightResults['tests'][number] => ({
  testId, file: `${caseId}.spec.ts`, title: `${caseId} | ADO not published | t`, caseId, adoTestCaseId: null, status, durationMs: 100, error: null, blockedReason: null,
  selections: { matched: 0, notMatched: 0 }, blockedHosts: [], externalPassiveHosts: [], ...extra,
});
const E = (id: string, status: 'passed' | 'failed' | 'not-verified', over: Partial<PlaywrightResults['expectedResults'][number]> = {}): PlaywrightResults['expectedResults'][number] => ({
  id, caseId: id.split('.')[0], testId: null, status, reason: null, message: null, evidence: null, durationMs: 5, ...over,
});

export function makeResults(over: Partial<PlaywrightResults> = {}): PlaywrightResults {
  return PlaywrightResults.parse({
    schemaVersion: 'gatekeeper-playwright-results/1.0', project: 'sm1', storyId: 1001, runId: '20260101T000000Z-aaaaaa', executionId: 'ES20260101T000000Z-abcdef', status: 'completed',
    planSha256: SHA, environment: 'devtest', startedAt: '2026-12-14T10:00:00.000Z', endedAt: '2026-12-14T10:01:00.000Z', durationMs: 60000,
    startedBy: 'alice-operator', acknowledgedName: 'Pat Typed', runner: { exitCode: 1, timedOut: false, durationMs: 59000 }, signIn: { outcome: 'signed-in', required: true, waitedMs: 0 }, edgeVersion: '120.0.1',
    tests: [
      T('T001', 'TC-001', 'passed'), T('T002', 'TC-002', 'failed', { error: 'boom' }), T('T003', 'TC-003', 'blocked', { blockedReason: 'Needs data: ITEM' }), T('T004', 'TC-004', 'timedOut', { error: 'Test timeout of 30000ms exceeded.' }),
    ],
    expectedResults: [
      E('TC-001.S1', 'passed', { testId: 'T001', evidence: 'T001-verify-1-TC-001.S1.png' }), E('TC-001.S2', 'passed', { testId: 'T001', evidence: 'T001-verify-2-TC-001.S2.png' }),
      E('TC-002.S1', 'failed', { testId: 'T002', message: 'expect(locator).toHaveText(expected) failed', evidence: 'T002-verify-1-TC-002.S1.png' }),
      E('TC-003.S1', 'not-verified', { testId: 'T003', reason: 'data-not-supplied', durationMs: null }),
      E('TC-004.S1', 'passed', { testId: 'T004', evidence: 'T004-verify-1-TC-004.S1.png' }), E('TC-004.S2', 'not-verified', { testId: 'T004', reason: 'not-reached', durationMs: null }),
      E('TC-005.S1', 'not-verified', { reason: 'no-generated-test', durationMs: null }),
    ],
    casesWithoutTests: [{ caseId: 'TC-005', title: 'No test', reason: null }],
    requests: { note: REQUESTS_NOTE, observed: 2, referencingSuppliedData: 1, notReferencing: 1, items: [{ method: 'POST', host: 'devtest.example.com', path: '/api/x' }] },
    totals: { tests: 4, testsPassed: 1, testsFailed: 2, testsOther: 1, expectedResults: 7, passed: 3, failed: 1, notVerified: 3 },
    evidence: [
      ev('T001-verify-1-TC-001.S1.png', 'verify', 'T001', 'TC-001.S1'), ev('T001-verify-2-TC-001.S2.png', 'verify', 'T001', 'TC-001.S2'), ev('T001-final.png', 'final', 'T001', null),
      ev('T002-verify-1-TC-002.S1.png', 'verify', 'T002', 'TC-002.S1'), ev('T002-failure.png', 'failure', 'T002', null), ev('T002-final.png', 'final', 'T002', null),
      ev('T004-verify-1-TC-004.S1.png', 'verify', 'T004', 'TC-004.S1'),
    ],
    notes: [], ...over,
  });
}
const product = { name: 'Gatekeeper', description: 'Agentic QA', version: '0.1.0' };
const allPng = (_: string): Buffer | null => PNG;
function model(over: Partial<Parameters<typeof buildReportModel>[0]> = {}): ReportModel {
  return buildReportModel({ product, generatedAt: '2026-12-14T11:00:00.000Z', results: makeResults(), resultsSha256: RSHA, plan: parsePlanDetails(PLAN), readEvidence: allPng, ...over });
}
const html = (m: ReportModel, o: { pdfSha256?: string } = {}) => renderPlaywrightReportHtml(m, { logoDataUri: null, ...o });

describe('plan wording', () => {
  it('reads the cases, ADO IDs, objectives, steps and expected results back verbatim, including continuation lines', () => {
    const p = parsePlanDetails(PLAN);
    assert.deepEqual(p.map((c) => [c.caseId, c.title, c.adoId]), [['TC-001', 'Highlight the text', 12345], ['TC-002', 'Failing case', null], ['TC-003', 'Needs data', null], ['TC-004', 'Times out', 777], ['TC-005', 'No test', null]]);
    assert.equal(p[0].objective, 'Check the highlight.\nSecond objective line.');
    assert.deepEqual(p[0].steps.map((s) => [s.n, s.action, s.expectedId, s.expected]), [
      [1, 'Open the page', 'TC-001.S1', 'Page shows <b>Title</b>'],
      [2, 'Select the text\nwith a second line', 'TC-001.S2', 'The text is highlighted\nand stays highlighted'],
    ]);
  });
  it('does not take an expected line for another step as an expected result and leaves a step without one', () => {
    const p = parsePlanDetails('## Scenario 1: TC-001 t\n- ADO test case ID: not published\n\n### Steps and expected results (original)\n\n1. A\n   - Expected [TC-001.S9]: wrong id\n2. B\n');
    assert.deepEqual(p[0].steps.map((s) => [s.expectedId, s.action]), [[null, 'A\n- Expected [TC-001.S9]: wrong id'], [null, 'B']]);
  });
});

describe('case outcomes', () => {
  const o = (r: PlaywrightResults, id: string) => deriveCaseOutcome(r, id);
  it('derives Failed, Passed, Blocked and Not Verified with the proposed precedence', () => {
    const r = makeResults();
    assert.equal(o(r, 'TC-001').outcome, 'Passed');
    assert.equal(o(r, 'TC-002').outcome, 'Failed');
    assert.deepEqual(o(r, 'TC-003'), { outcome: 'Blocked', reasons: ['data-not-supplied'] });
    assert.deepEqual(o(r, 'TC-004'), { outcome: 'Blocked', reasons: ['not-reached', 'timed-out'] });
    assert.deepEqual(o(r, 'TC-005'), { outcome: 'Not Verified', reasons: ['no-generated-test'] });
  });
  it('a failed assertion wins over a blocked or timed-out test of the same case', () => {
    const r = makeResults({ tests: [T('T001', 'TC-001', 'timedOut')], expectedResults: [E('TC-001.S1', 'failed', { message: 'x' }), E('TC-001.S2', 'not-verified', { reason: 'earlier-failure' })] });
    assert.equal(o(r, 'TC-001').outcome, 'Failed');
  });
  it('an execution error without a failed assertion is Blocked, never Failed, even when every recorded assertion passed', () => {
    const r = makeResults({ tests: [T('T001', 'TC-001', 'failed', { error: 'locator not found' })], expectedResults: [E('TC-001.S1', 'passed'), E('TC-001.S2', 'passed')] });
    assert.deepEqual(o(r, 'TC-001'), { outcome: 'Blocked', reasons: ['execution-error'] });
  });
  it('Passed needs expected results, all passed, and every test passed', () => {
    assert.equal(o(makeResults({ tests: [T('T001', 'TC-001', 'passed')], expectedResults: [] }), 'TC-001').outcome, 'Not Verified');
    assert.deepEqual(o(makeResults({ tests: [T('T001', 'TC-001', 'passed')], expectedResults: [] }), 'TC-001').reasons, ['no-expected-results']);
    const two = makeResults({ tests: [T('T001', 'TC-001', 'passed'), T('T002', 'TC-001', 'skipped')], expectedResults: [E('TC-001.S1', 'passed')] });
    assert.equal(o(two, 'TC-001').outcome, 'Not Verified');
  });
  it('missing evidence, cancellation and tests that did not run are Not Verified with reasons, never Passed', () => {
    const noEv = makeResults({ tests: [T('T001', 'TC-001', 'passed')], expectedResults: [E('TC-001.S1', 'not-verified', { reason: 'no-evidence' })] });
    assert.deepEqual(o(noEv, 'TC-001'), { outcome: 'Not Verified', reasons: ['no-evidence'] });
    const cancelled = makeResults({ status: 'cancelled', tests: [T('T001', 'TC-001', 'notRun')], expectedResults: [E('TC-001.S1', 'not-verified', { reason: 'cancelled' })] });
    assert.deepEqual(o(cancelled, 'TC-001').reasons.sort(), ['cancelled', 'not-run']);
    assert.equal(o(cancelled, 'TC-001').outcome, 'Not Verified');
  });
  it('a case that finished before a cancellation keeps its Passed outcome', () => {
    const r = makeResults({ status: 'cancelled', tests: [T('T001', 'TC-001', 'passed')], expectedResults: [E('TC-001.S1', 'passed')] });
    assert.equal(o(r, 'TC-001').outcome, 'Passed');
  });
});

describe('report model', () => {
  it('keeps the original wording, local and ADO IDs and expected-result traceability', () => {
    const m = model();
    const c1 = m.cases[0];
    assert.deepEqual([c1.caseId, c1.adoLabel, c1.title, c1.objective], ['TC-001', '12345', 'Highlight the text', 'Check the highlight.\nSecond objective line.']);
    assert.deepEqual(c1.expectedResults.map((e) => [e.id, e.step, e.action, e.expected, e.status, e.evidence]), [
      ['TC-001.S1', 1, 'Open the page', 'Page shows <b>Title</b>', 'passed', 'T001-verify-1-TC-001.S1.png'],
      ['TC-001.S2', 2, 'Select the text\nwith a second line', 'The text is highlighted\nand stays highlighted', 'passed', 'T001-verify-2-TC-001.S2.png'],
    ]);
    assert.equal(c1.expectedResults[0].actual, 'The assertion was executed and succeeded.');
    assert.match(m.cases[1].expectedResults[0].actual, /^The assertion failed: expect\(locator\)\.toHaveText\(expected\) failed$/);
    assert.match(m.cases[2].expectedResults[0].actual, /required test data was not supplied/);
    assert.equal(m.cases[3].adoLabel, '777');
    assert.deepEqual(m.issues, []);
  });
  it('counts cases and expected results from the same rows the report shows, and calculates no score', () => {
    const m = model();
    assert.deepEqual(m.counts.cases, { Passed: 1, Failed: 1, Blocked: 2, 'Not Verified': 1 });
    assert.equal(m.cases.reduce((n, c) => n + c.expectedResults.length, 0), 7);
    const h = html(m);
    assert.ok(h.includes('No overall score is calculated.'));
    assert.ok(!/score|percent|%\s*pass/i.test(h.replace('No overall score is calculated.', '')));
  });
  it('reports an inconsistency between the saved plan and the results instead of hiding it', () => {
    const r = makeResults({ expectedResults: [...makeResults().expectedResults, E('TC-009.S1', 'passed')] });
    const m = model({ results: r });
    assert.ok(m.issues.some((i) => i.includes('TC-009')));
    assert.ok(model({ plan: parsePlanDetails(PLAN.replace('   - Expected [TC-005.S1]: Something\n', '')) }).issues.some((i) => i.includes('TC-005.S1') && i.includes('no expected result in the saved plan')));
    assert.ok(html(m).includes('Inconsistencies'));
  });
  it('marks a cancelled run and a partial run clearly', () => {
    const cancelled = model({ results: makeResults({ status: 'cancelled' }) });
    assert.equal(cancelled.partial, true);
    assert.match(html(cancelled), /Cancelled run\.<\/strong>[^]*partial/);
    assert.match(html(cancelled), /Cancelled \(partial\)/);
    const timedOut = model({ results: makeResults({ runner: { exitCode: null, timedOut: true, durationMs: 1 } }) });
    assert.match(html(timedOut), /Partial run\./);
    assert.equal(model().partial, false);
    assert.ok(!/Partial run\.|Cancelled run\./.test(html(model())));
  });
});

describe('HTML', () => {
  it('has the cases-without-tests section, the request-recording disclaimer, the confirmation line and the hashes', () => {
    const h = html(model());
    assert.match(h, /id="cases-without-tests">Cases without generated tests/);
    assert.match(h, /<td class="mono">TC-005<\/td><td>No test<\/td><td><span class="muted">Unknown \(the generator did not record why\)<\/span><\/td>/);
    assert.match(html(model({ results: makeResults({ casesWithoutTests: [{ caseId: 'TC-005', title: 'No test', reason: 'A step needs text selection.' }] }) })), /<td>No test<\/td><td>A step needs text selection\.<\/td>/);
    assert.ok(h.includes(REQUESTS_NOTE));
    assert.ok(h.includes(CONFIRMED_BY));
    assert.ok(h.includes(`<meta name="${META_RESULTS}" content="${RSHA}">`) && h.includes(`<meta name="${META_PLAN}" content="${SHA}">`));
    assert.ok(!h.includes(META_PDF), 'the PDF hash is added only to the stored copy');
    assert.ok(html(model(), { pdfSha256: 'c'.repeat(64) }).includes(`<meta name="${META_PDF}" content="${'c'.repeat(64)}">`));
    assert.match(html(model({ results: makeResults({ casesWithoutTests: [] }) })), /None\. Every approved case has at least one generated test\./);
  });
  it('never shows the typed name or the person who started the run', () => {
    const h = html(model());
    assert.ok(!h.includes('Pat Typed') && !h.includes('alice-operator'));
    assert.ok(!JSON.stringify([...Object.values(model())].map((v) => (v instanceof Map ? [...v] : v))).includes('Pat Typed'));
  });
  it('escapes every value and lets no markup, script or external resource through', () => {
    const plan = parsePlanDetails(PLAN.replace('Open the page', '<script>alert(1)</script><img src=x onerror=1>'));
    const h = html(model({ plan }));
    assert.ok(!h.includes('<script>alert') && !h.includes('<img src=x'));
    assert.ok(h.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
    assert.ok(!/<(script|link|iframe|object|embed)\b/i.test(h));
    assert.match(h, /Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'"/);
    assert.ok(!/(src|href)="https?:/i.test(h));
  });
  it('removes credentials, e-mail addresses, local paths and long hexadecimal strings from free text but keeps the stated hashes', () => {
    const dirty = 'mail me@example.com path C:\\Users\\bob\\x.txt hex ' + 'f'.repeat(40) + ' token Bearer abc.def.ghi-123456789 /home/bob/file';
    const clean = makeReportCleaner()(dirty);
    assert.ok(!/me@example\.com|C:\\Users|f{40}|\/home\/bob|abc\.def\.ghi/.test(clean), clean);
    const plan = parsePlanDetails(PLAN.replace('Fail on purpose.', dirty));
    const results = makeResults({ expectedResults: makeResults().expectedResults.map((e) => (e.id === 'TC-002.S1' ? { ...e, message: dirty } : e)), tests: makeResults().tests.map((t) => (t.testId === 'T002' ? { ...t, error: dirty } : t)) });
    const h = html(model({ plan, results }));
    assert.ok(!/me@example\.com|C:\\Users|f{40}|\/home\/bob|abc\.def\.ghi/.test(h));
    assert.ok(h.includes(SHA) && h.includes(RSHA));
  });
  it('prints the outcome of every case in both the summary table and its section', () => {
    const m = model();
    const h = html(m);
    for (const c of m.cases) {
      assert.ok(h.includes(`<td class="mono">${c.caseId}</td><td>${c.adoLabel}</td><td>${c.title}</td><td><span class="badge`));
      assert.ok(h.includes(`id="${c.caseId}"`));
    }
    assert.equal((h.match(/class="badge ok">Passed/g) ?? []).length >= 1, true);
    assert.match(h, /class="badge bad">Failed/);
    assert.match(h, /class="badge warn">Blocked/);
    assert.match(h, /class="badge neutral">Not Verified/);
  });
  it('builds a header and footer without scripts', () => {
    const { header, footer } = reportHeaderFooter(model());
    assert.ok(header.includes('Playwright Execution Report') && footer.includes('pageNumber') && !/script/i.test(header + footer));
  });
});

describe('screenshots', () => {
  it('embeds screenshots as data URIs, with the failure and final screenshots only for failed and blocked cases', () => {
    const m = model();
    assert.deepEqual([...m.evidence.images.keys()].sort(), ['T001-verify-1-TC-001.S1.png', 'T001-verify-2-TC-001.S2.png', 'T002-failure.png', 'T002-final.png', 'T002-verify-1-TC-002.S1.png', 'T004-verify-1-TC-004.S1.png']);
    assert.ok(!m.evidence.images.has('T001-final.png'), 'the final screenshot of a passed case is not embedded');
    assert.ok([...m.evidence.images.values()].every((u) => u.startsWith('data:image/png;base64,')));
    assert.deepEqual(m.evidence.omitted, []);
    assert.equal((html(m).match(/<img class="shot"/g) ?? []).length, 6);
  });
  it('keeps failed and blocked evidence first and omits the rest at the cap, saying exactly what was omitted', () => {
    const one = `data:image/png;base64,${PNG.toString('base64')}`.length;
    const m = model({ maxEmbeddedBytes: one * 3 + 10 });
    assert.equal(m.evidence.embedded, 3);
    assert.deepEqual([...m.evidence.images.keys()].sort(), ['T002-failure.png', 'T002-final.png', 'T002-verify-1-TC-002.S1.png']);
    assert.deepEqual(m.evidence.omitted.map((o) => [o.file, o.reason]), [['T004-verify-1-TC-004.S1.png', 'size-cap'], ['T001-verify-1-TC-001.S1.png', 'size-cap'], ['T001-verify-2-TC-001.S2.png', 'size-cap']]);
    assert.ok(m.evidence.embeddedBytes <= one * 3 + 10);
    const h = html(m);
    assert.match(h, /Screenshots not shown\./);
    assert.match(h, /T001-verify-1-TC-001\.S1\.png<\/span> not shown \(omitted: the report size limit was reached\)\. The file is kept\./);
  });
  it('a screenshot that cannot be read or is not a PNG is omitted and reported, never embedded', () => {
    const m = model({ readEvidence: (f) => (f === 'T001-verify-1-TC-001.S1.png' ? null : f === 'T002-final.png' ? Buffer.from('not a png at all') : PNG) });
    assert.deepEqual(m.evidence.omitted.map((o) => [o.file, o.reason]).sort(), [['T001-verify-1-TC-001.S1.png', 'unreadable'], ['T002-final.png', 'unreadable']]);
    assert.ok(!m.evidence.images.has('T002-final.png'));
    assert.match(html(m), /omitted: not readable/);
  });
  it('shows the default 60 MB limit in its notice', () => {
    const m = model({ readEvidence: (f) => (f.startsWith('T001') ? null : PNG) });
    assert.match(html(m), /60 MB report limit/);
  });
});
