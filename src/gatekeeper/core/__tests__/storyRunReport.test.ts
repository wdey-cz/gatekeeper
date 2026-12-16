// Execute story run, Stage 3: backend-derived outcomes and the HTML report. Pure functions and synthetic data only: no browser, no Claude, no network.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { chaptersOf, renderStoryRunPdf, renderStoryRunReport } from '../execute/storyRunReport';
import { countOutcomes, deriveStoryResults, isObservation, STORY_RESULT_SCHEMA, StoryRunResults, type DeriveInput, type StoryEvidenceItem } from '../execute/storyRunResults';

const ev = (n: number, step: number | null, type: StoryEvidenceItem['type'] = 'snapshot', note = 'snapshot on /orion'): StoryEvidenceItem => ({
  evidenceId: `EV-${String(n).padStart(4, '0')}`, stepOrder: step, type, path: `evidence/r/EV-${String(n).padStart(4, '0')}.txt`, sha256: 'a'.repeat(64), bytes: 10, at: '2026-12-14T10:00:00.000Z', note,
});
const instr = (order: number, cases: string[]) => ({ order, instruction: `Do step ${order}`, expected_result: `Result ${order}`, test_case_ids: cases, requirement_ids: [], data_refs: [] });
const story = (instructions = [instr(1, ['TC-001']), instr(2, ['TC-001', 'TC-002']), instr(3, ['TC-002'])]): DeriveInput['story'] => ({
  execution_story: { environment: 'devtest', title: 'T', summary: 'S', instructions },
  test_cases_covered: [{ test_case_id: 'TC-001', title: 'Case one', requirement_ids: [], instruction_orders: [1, 2] }, { test_case_id: 'TC-002', title: 'Case <two>', requirement_ids: [], instruction_orders: [2, 3] }],
});
const done = (step: number, status: 'done' | 'failed' | 'blocked' | 'skipped' = 'done', note = 'ok') => ({ step, status, note });
const derive = (o: Partial<DeriveInput>) => deriveStoryResults({ story: story(), report: { steps: [done(1), done(2), done(3)], summary: 'Fine.' }, evidence: [], denials: [], runStopped: null, scrub: (s) => s, ...o });
const outcomes = (r: ReturnType<typeof derive>) => r.steps.map((s) => s.outcome);

describe('story run outcomes are derived from gateway evidence, never from the agent alone', () => {
  it('Passed needs the agent done AND a stored observation AND no refusal', () => {
    const r = derive({ evidence: [ev(1, 1), ev(2, 2), ev(3, 3)] });
    assert.deepEqual(outcomes(r), ['Passed', 'Passed', 'Passed']);
    assert.deepEqual(r.testCases.map((c) => c.outcome), ['Passed', 'Passed']);
  });
  it('done without evidence is Not verified, never Passed; the case follows', () => {
    const r = derive({ evidence: [ev(1, 1), ev(3, 3)] });
    assert.deepEqual(outcomes(r), ['Passed', 'NotVerified', 'Passed']);
    assert.deepEqual(r.testCases.map((c) => c.outcome), ['NotVerified', 'NotVerified'], 'the shared step affects both cases');
  });
  it('the before-state of an interaction is not an observation', () => {
    assert.equal(isObservation(ev(1, 1, 'page-state', 'before-state of STEP-1 on /x')), false);
    assert.equal(isObservation(ev(1, 1, 'page-state', 'after-state of STEP-1 on /x')), true);
    const r = derive({ evidence: [ev(1, 1, 'page-state', 'before-state of STEP-1'), ev(2, 2), ev(3, 3)] });
    assert.equal(r.steps[0].outcome, 'NotVerified');
  });
  it('a refusal blocks the step even if the agent says done and evidence exists', () => {
    const r = derive({ evidence: [ev(1, 1), ev(2, 2), ev(3, 3)], denials: [{ actionId: 'STEP-2', reason: 'ownership of the target record could not be established' }] });
    assert.equal(r.steps[1].outcome, 'Blocked');
    assert.deepEqual(r.testCases.map((c) => c.outcome), ['Blocked', 'Blocked']);
    assert.match(r.steps[1].refusals[0], /ownership/);
  });
  it('Failed needs the agent failed AND evidence; failed without evidence is Not verified; Failed outranks Blocked', () => {
    assert.equal(derive({ report: { steps: [done(1), done(2, 'failed', 'no change'), done(3)], summary: '' }, evidence: [ev(1, 1), ev(2, 2), ev(3, 3)] }).steps[1].outcome, 'Failed');
    assert.equal(derive({ report: { steps: [done(1), done(2, 'failed'), done(3)], summary: '' }, evidence: [ev(1, 1), ev(3, 3)] }).steps[1].outcome, 'NotVerified');
    const r = derive({ report: { steps: [done(1, 'failed'), done(2, 'blocked'), done(3)], summary: '' }, evidence: [ev(1, 1), ev(2, 2), ev(3, 3)] });
    assert.deepEqual(r.testCases.map((c) => c.outcome), ['Failed', 'Blocked']);
  });
  it('an unreported step is Not executed, or Blocked when the run stopped; skipped is Not executed', () => {
    assert.deepEqual(outcomes(derive({ report: { steps: [done(1)], summary: '' }, evidence: [ev(1, 1)] })), ['Passed', 'NotExecuted', 'NotExecuted']);
    assert.deepEqual(outcomes(derive({ report: null, runStopped: 'Automated sign-in stopped.' })), ['Blocked', 'Blocked', 'Blocked']);
    assert.equal(derive({ report: { steps: [done(1, 'skipped'), done(2), done(3)], summary: '' }, evidence: [ev(2, 2), ev(3, 3)] }).steps[0].outcome, 'NotExecuted');
    assert.deepEqual(derive({ report: null }).testCases.map((c) => c.outcome), ['NotExecuted', 'NotExecuted']);
  });
  it('agent text is scrubbed and kept apart from the outcome; counts are exact', () => {
    const r = derive({ report: { steps: [done(1, 'done', 'secret-value here'), done(2), done(3)], summary: 'secret-value summary' }, evidence: [ev(1, 1)], scrub: (s) => s.replace('secret-value', '<masked>') });
    assert.equal(r.steps[0].agentNote, '<masked> here');
    assert.equal(r.agentSummary, '<masked> summary');
    assert.deepEqual(countOutcomes(r.steps), { Passed: 1, Failed: 0, Blocked: 0, NotVerified: 2, NotExecuted: 0 });
  });
});

const results = (over: Partial<StoryRunResults> = {}): StoryRunResults => StoryRunResults.parse({
  schemaVersion: STORY_RESULT_SCHEMA, storyId: 1001, runId: '20260101T000000Z-aaaaaa', executionId: 'ES20261214T100000Z-abc123', runKey: '20261214T100000000Z', status: 'failed',
  startedAt: '2026-12-14T10:00:00.000Z', endedAt: '2026-12-14T10:01:05.000Z', durationMs: 65000,
  tokens: { input: 1200, output: 800, thinking: null, cacheCreation: null, cacheRead: null, total: 2000 }, failure: { kind: 'steps-incomplete', message: 'Steps not reported as done: 2.' },
  ...derive({ evidence: [ev(1, 1), ev(2, 2), ev(3, 3)], report: { steps: [done(1), done(2, 'failed', 'Saved <b>nothing</b>'), done(3)], summary: 'Partly.' } }),
  evidence: [ev(1, 1), ev(2, 2), ev(3, 3)], restoration: 'not-implemented', ...over,
});

describe('the execution report', () => {
  it('has every required section, the exact figures, and escapes every value', () => {
    const html = renderStoryRunReport(results(), 'Registry <checks>');
    for (const must of ['Story ID', '1001', 'ES20261214T100000Z-abc123', '2026-12-14T10:00:00.000Z', '2026-12-14T10:01:05.000Z', '1 min 5 s', '1,200', '800', '2,000', 'Test case results', 'Chapter 1: TC-001', 'Chapter 2: Shared steps', 'Chapter 3: TC-002', 'Expected result', 'Result 2', 'Gateway evidence', 'EV-0002', 'Failure reasons and execution errors', 'Steps not reported as done', 'Restoration is not implemented']) assert.ok(html.includes(must), must);
    assert.ok(!html.includes('<b>nothing</b>') && html.includes('&lt;b&gt;nothing&lt;/b&gt;'), 'agent text is escaped');
    assert.ok(html.includes('Case &lt;two&gt;') && html.includes('Registry &lt;checks&gt;'));
    assert.ok(/Reported by the agent \(failed\)/.test(html));
    assert.equal(/<script|<a |<link|<img|\bhref=|\bsrc=/.test(html), false);
    assert.ok(html.includes("default-src 'none'"), 'a restrictive content policy is embedded');
  });
  it('shows "not reported" for tokens the provider did not report, never zero', () => {
    const html = renderStoryRunReport(results({ tokens: { input: null, output: null, thinking: null, cacheCreation: null, cacheRead: null, total: null } }), 'T');
    assert.equal((html.match(/not reported/g) ?? []).length >= 3, true);
    assert.ok(!/Total tokens<\/th><td>0/.test(html));
  });
  it('derives chapters from consecutive steps that serve the same test cases, in order', () => {
    const r = results();
    assert.deepEqual(chaptersOf(r).map((c) => [c.index, c.stepOrders]), [[1, [1]], [2, [2]], [3, [3]]]);
    const same = results({ ...derive({ story: story([instr(1, ['TC-001']), instr(2, ['TC-001']), instr(3, ['TC-002'])]) }) });
    assert.deepEqual(chaptersOf(same).map((c) => c.stepOrders), [[1, 2], [3]]);
  });
  it('the PDF is rendered from the same HTML with a header and footer, through the injected renderer', async () => {
    const seen: Array<{ html: string; header: string; footer: string }> = [];
    const pdf = await renderStoryRunPdf(async (i) => { seen.push(i); return Buffer.from('pdf'); }, 'HTML', results());
    assert.equal(pdf.toString(), 'pdf');
    assert.equal(seen[0].html, 'HTML');
    assert.match(seen[0].header, /Execution report/);
    assert.match(seen[0].footer, /pageNumber/);
  });
  it('a results record with an unknown field or a bad hash is refused', () => {
    assert.throws(() => StoryRunResults.parse({ ...results(), extra: 1 }));
    assert.throws(() => StoryRunResults.parse({ ...results(), evidence: [{ ...ev(1, 1), sha256: 'zz' }] }));
  });
});
