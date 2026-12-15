import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ZipArchive } from '../resources/documents/zip';
import type { DataRequired } from '../execute/executionStory';
import { buildFeatureFiles, FeatureSet, packageFeatureFiles, renderFeatureFile, renderFeatureTestData, validateFeatures, verifiedAdoIds, type FeatureCaseFacts } from '../execute/gherkin';

const cases: FeatureCaseFacts[] = [
  { localCaseId: 'TC-001', title: 'Open evidence', expectedResultIds: ['TC-001.S1', 'TC-001.S2'] },
  { localCaseId: 'TC-002', title: 'Extend highlight', expectedResultIds: ['TC-002.S1'] },
  { localCaseId: 'TC-003', title: 'Log updates', expectedResultIds: ['TC-003.S1'] },
];
const data: DataRequired[] = [
  { name: 'Visit ID', description: 'A synthetic visit', test_case_ids: ['TC-001', 'TC-002'], kind: 'identifier', status: 'supplied', value: 'MRN: SEED-1 Visit ID: 975179093' },
  { name: 'Second visit', description: 'Another synthetic visit', test_case_ids: ['TC-002'], kind: 'identifier', status: 'missing', value: null },
  { name: 'Account password', description: 'The sign-in password', test_case_ids: ['TC-003'], kind: 'credential', status: 'withheld', value: null },
];
const features = (): FeatureSet => FeatureSet.parse([
  {
    file: 'evidence-highlight-management', name: 'Evidence Highlight Management', description: 'Highlights on supporting evidence.',
    scenarios: [
      { case_id: 'TC-001', title: 'Open the evidence modal', status: 'covered', reason: null, given: ['a condition card has linked supporting evidence'], when: ['the user opens the evidence entry'],
        then: [{ text: 'the supporting evidence modal is shown', expected_result_ids: ['TC-001.S1'] }, { text: 'the highlight is visible', expected_result_ids: ['TC-001.S2'] }] },
      { case_id: 'TC-002', title: 'Extend an existing highlight', status: 'covered', reason: null, given: ['an evidence item has a highlight'], when: ['the user extends the highlight', 'saves it'],
        then: [{ text: 'the updated range is highlighted', expected_result_ids: ['TC-002.S1'] }] },
    ],
  },
  {
    file: 'observability', name: 'Observability', description: null,
    scenarios: [{ case_id: 'TC-003', title: 'Updates are logged', status: 'unresolved', reason: 'The logging tool is not reachable from the application.', given: [], when: [], then: [] }],
  },
]);
const ctx = { storyId: 177707, runId: '20261212T140246Z-ba2bcc', executionId: 'ES20261214T082247Z-6816d2', cases, adoIds: new Map([['TC-001', 205068]]), data };

describe('validateFeatures', () => {
  it('accepts a complete set: one scenario per case, every expected result once, an unresolved case with its reason', () => {
    assert.deepEqual(validateFeatures(features(), cases), []);
  });

  it('reports a missing case, a case in two scenarios, an unknown case and a repeated file name', () => {
    const f = features();
    f[1].scenarios = [{ ...f[0].scenarios[0], case_id: 'TC-002' }];
    assert.ok(validateFeatures(f, cases).some((i) => /TC-003 is not in any feature/.test(i)));
    const twice = features(); twice[1].scenarios = [{ ...twice[0].scenarios[0] }];
    assert.ok(validateFeatures(twice, cases).some((i) => /TC-001 is in 2 scenarios/.test(i)));
    const unknown = features(); unknown[1].scenarios[0].case_id = 'TC-009';
    assert.ok(validateFeatures(unknown, cases).some((i) => /TC-009 is not an approved case/.test(i)));
    const dup = features(); dup[1].file = dup[0].file;
    assert.ok(validateFeatures(dup, cases).some((i) => /appears more than once/.test(i)));
  });

  it('never lets an expected-result ID be omitted, duplicated or invented', () => {
    const omitted = features(); omitted[0].scenarios[0].then.pop();
    assert.ok(validateFeatures(omitted, cases).some((i) => /TC-001\.S2 is not covered/.test(i)));
    const dup = features(); dup[0].scenarios[0].then[1].expected_result_ids = ['TC-001.S1'];
    const issues = validateFeatures(dup, cases);
    assert.ok(issues.some((i) => /TC-001\.S1 appears 2 times/.test(i)) && issues.some((i) => /TC-001\.S2 is not covered/.test(i)));
    const invented = features(); invented[0].scenarios[0].then[0].expected_result_ids = ['TC-001.S1', 'TC-001.S9'];
    assert.ok(validateFeatures(invented, cases).some((i) => /TC-001\.S9 is not an expected result of this case/.test(i)));
    const borrowed = features(); borrowed[0].scenarios[0].then[0].expected_result_ids = ['TC-001.S1', 'TC-002.S1'];
    assert.ok(validateFeatures(borrowed, cases).some((i) => /TC-002\.S1 is not an expected result of this case/.test(i)));
  });

  it('requires a reason and no steps for an unresolved case, and a When and Then for a covered one', () => {
    const noReason = features(); noReason[1].scenarios[0].reason = null;
    assert.ok(validateFeatures(noReason, cases).some((i) => /TC-003 is unresolved without a reason/.test(i)));
    const steps = features(); steps[1].scenarios[0].when = ['x'];
    assert.ok(validateFeatures(steps, cases).some((i) => /unresolved but has steps/.test(i)));
    const noWhen = features(); noWhen[0].scenarios[0].when = [];
    assert.ok(validateFeatures(noWhen, cases).some((i) => /no When step/.test(i)));
    const noThen = features(); noThen[0].scenarios[1].then = [];
    assert.ok(validateFeatures(noThen, cases).some((i) => /no Then step/.test(i)));
  });

  it('refuses a supplied value or a credential-like text in the wording, and reports labels only', () => {
    const f = features(); f[0].scenarios[0].given = ['the visit MRN: SEED-1 Visit ID: 975179093 is open'];
    const issues = validateFeatures(f, cases, ['MRN: SEED-1 Visit ID: 975179093']);
    assert.ok(issues.some((i) => /supplied test data value appears/.test(i)));
    assert.ok(!issues.join(' ').includes('975179093'), 'the value is never repeated');
    const secret = features(); secret[0].scenarios[0].when = ['signs in with password=S3cret-Passw0rd-xyz'];
    assert.ok(validateFeatures(secret, cases).some((i) => /appears to contain/.test(i)));
    assert.ok(!validateFeatures(secret, cases).join(' ').includes('S3cret'));
  });

  it('keeps the schema strict: no extra fields and an unsafe file name is refused', () => {
    const base = JSON.parse(JSON.stringify(features()));
    base[0].extra = 1;
    assert.equal(FeatureSet.safeParse(base).success, false);
    const bad = JSON.parse(JSON.stringify(features())); bad[0].file = '../escape';
    assert.equal(FeatureSet.safeParse(bad).success, false);
  });
});

describe('rendering', () => {
  it('renders deterministic Gherkin with the case, ADO and expected-result traceability', () => {
    const text = renderFeatureFile(features()[0], cases, ctx.adoIds);
    assert.equal(text, renderFeatureFile(features()[0], cases, ctx.adoIds));
    assert.ok(text.endsWith('\n') && !text.includes('\r'));
    assert.match(text, /^@TC-001 @ADO-205068 @TC-002\nFeature: Evidence Highlight Management\n  Highlights on supporting evidence\.\n/);
    assert.match(text, /  @TC-001 @ADO-205068\n  Scenario: Open the evidence modal\n    # test case: TC-001; ADO test case ID: 205068\n    Given a condition card has linked supporting evidence\n    When the user opens the evidence entry\n    # expected-result: TC-001\.S1\n    Then the supporting evidence modal is shown\n    # expected-result: TC-001\.S2\n    And the highlight is visible\n/);
    assert.match(text, /  @TC-002\n  Scenario: Extend an existing highlight\n    # test case: TC-002; ADO test case ID: not published\n/);
    assert.match(text, /    When the user extends the highlight\n    And saves it\n/);
  });

  it('reports an unresolved case with its reason and the expected results it does not cover', () => {
    const text = renderFeatureFile(features()[1], cases, ctx.adoIds);
    assert.match(text, /  @TC-003 @unresolved\n  Scenario: Updates are logged\n/);
    assert.match(text, /# unresolved: The logging tool is not reachable from the application\.\n    # not covered: TC-003\.S1\n/);
    assert.ok(!/\n {4}(Given|When|Then)/.test(text));
  });

  it('never lets wording open a comment, a tag or a docstring', () => {
    const f = features(); f[0].scenarios[0].given = ['# a comment', '@tag line'];
    f[0].scenarios[0].when = ['says """ here'];
    const text = renderFeatureFile(f[0], cases, ctx.adoIds);
    assert.match(text, /Given a comment\n    And tag line\n    When says " here\n/);
  });

  it('maps test data to the scenario of its own case only, never shows a credential and flags what is missing', () => {
    const json = JSON.parse(renderFeatureTestData(features()[0], ctx));
    assert.equal(json.schemaVersion, 'gatekeeper-feature-test-data/1.0');
    assert.deepEqual(json.feature, { file: 'evidence-highlight-management.feature', name: 'Evidence Highlight Management' });
    const [one, two] = json.scenarios;
    assert.deepEqual([one.testCaseId, one.adoTestCaseId, one.expectedResultIds, one.ready, one.unavailable], ['TC-001', 205068, ['TC-001.S1', 'TC-001.S2'], true, []]);
    assert.deepEqual(one.data.map((x: { name: string }) => x.name), ['Visit ID'], 'data of another case is not borrowed');
    assert.equal(one.data[0].value, 'MRN: SEED-1 Visit ID: 975179093');
    assert.deepEqual([two.adoTestCaseId, two.ready, two.unavailable], [null, false, ['Second visit']]);
    assert.deepEqual(two.data.map((x: { name: string; value: string | null }) => [x.name, x.value]), [['Visit ID', 'MRN: SEED-1 Visit ID: 975179093'], ['Second visit', null]]);
    assert.ok(!('required' in one.data[0]) && !('optional' in one.data[0]), 'no optional-data flag');
    const second = JSON.parse(renderFeatureTestData(features()[1], ctx));
    assert.deepEqual([second.scenarios[0].scenarioStatus, second.scenarios[0].ready, second.scenarios[0].unavailable], ['unresolved', false, ['Account password']]);
    assert.deepEqual(second.scenarios[0].data, [{ name: 'Account password', kind: 'credential', status: 'withheld', value: null }]);
  });

  it('even a supplied credential value would never appear', () => {
    const withValue = data.map((d) => (d.kind === 'credential' ? { ...d, status: 'supplied' as const, value: 'Hunter2-should-never-show' } : d));
    const out = renderFeatureTestData(features()[1], { ...ctx, data: withValue });
    assert.ok(!out.includes('Hunter2'));
  });

  it('builds feature and test-data files in a fixed order with hashes', () => {
    const files = buildFeatureFiles(features(), ctx);
    assert.deepEqual(files.map((f) => f.path), ['features/evidence-highlight-management.feature', 'features/test-data/evidence-highlight-management.json', 'features/observability.feature', 'features/test-data/observability.json']);
    assert.ok(files.every((f) => /^[0-9a-f]{64}$/.test(f.sha256)));
    assert.deepEqual(buildFeatureFiles(features(), ctx), files);
  });
});

describe('packaging and registry mapping', () => {
  it('packs the files into a ZIP that the existing reader opens, byte for byte, and is deterministic', () => {
    const files = buildFeatureFiles(features(), ctx);
    const zip = packageFeatureFiles(files);
    assert.deepEqual(zip, packageFeatureFiles(files));
    const archive = new ZipArchive(zip);
    assert.deepEqual(archive.names(), files.map((f) => f.path));
    for (const f of files) assert.equal(archive.text(f.path), f.content);
  });

  it('refuses a name that is not the package shape, a duplicate and an empty package', () => {
    const f = { kind: 'feature' as const, content: 'x', sha256: '' };
    assert.throws(() => packageFeatureFiles([{ ...f, path: '../evil.feature' }]));
    assert.throws(() => packageFeatureFiles([{ ...f, path: 'features/ok.exe' }]));
    assert.throws(() => packageFeatureFiles([{ ...f, path: 'features/a.feature' }, { ...f, path: 'features/a.feature' }]));
    assert.throws(() => packageFeatureFiles([]));
  });

  it('takes an ADO ID only from one published and verified entry of this run', () => {
    const e = (over: Record<string, unknown>) => ({ generationRunId: 'R1', localCaseId: 'TC-001', adoTestCaseId: 1, status: 'published', verification: 'verified', ...over });
    assert.deepEqual([...verifiedAdoIds([e({})], 'R1', ['TC-001'])], [['TC-001', 1]]);
    assert.equal(verifiedAdoIds([e({ status: 'failed' })], 'R1', ['TC-001']).size, 0);
    assert.equal(verifiedAdoIds([e({}), e({ adoTestCaseId: 2 })], 'R1', ['TC-001']).size, 0, 'ambiguous is not used');
    assert.equal(verifiedAdoIds([e({ generationRunId: 'R2' })], 'R1', ['TC-001']).size, 0);
  });
});
