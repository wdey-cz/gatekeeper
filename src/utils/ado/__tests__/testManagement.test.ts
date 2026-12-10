import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { loadConfig as loadSm1Config } from '../../../gatekeeper/core/config';
import { AdoApiError, AdoClient, createRedactor, mapWithConcurrency, parseStepsXml, type AdoClientOptions } from '../adoClient';
import { TestManagementError, TestManagementService } from '../testManagement';
import { EXIT, parseArgs, runCli, UsageError } from '../testManagementCli';
import { loadTestManagementConfig, MissingPatError, requirePat, type TestManagementConfig } from '../testManagementConfig';
import { FAKE_PAT, FakeAdo, json } from './fakeAdo';

const USER = { kind: 'explicit-user-instruction' as const, note: 'test' };
const DRY = { apply: false };
const APPLY = { apply: true };

function setup(opts: { allowWrites?: boolean; client?: AdoClientOptions; planId?: number } = {}) {
  const fake = new FakeAdo();
  const config: TestManagementConfig = {
    organization: 'ExampleOrg', project: 'ExampleProject', planId: opts.planId ?? 500, expectedPlanName: 'Example Test Plan',
    pat: FAKE_PAT, allowWrites: opts.allowWrites ?? true,
  };
  const sleeps: number[] = [];
  const client = new AdoClient({ organization: 'ExampleOrg', project: 'ExampleProject', pat: FAKE_PAT }, {
    fetch: fake.fetch as typeof fetch, sleep: async (ms) => { sleeps.push(ms); }, timeoutMs: 2000, ...opts.client,
  });
  return { fake, config, client, sleeps, service: new TestManagementService(client, config) };
}

async function rejects(p: Promise<unknown>, check: (e: unknown) => boolean | void): Promise<unknown> {
  try { await p; } catch (e) { const ok = check(e); if (ok === false) throw e; return e; }
  throw new assert.AssertionError({ message: 'expected rejection' });
}
const code = (c: string) => (e: unknown) => e instanceof TestManagementError && e.code === c;

function cli(argv: string[], env: Record<string, string | undefined>, fake: FakeAdo) {
  const out: string[] = [];
  const err: string[] = [];
  const run = runCli(argv, { out: (t) => out.push(t), err: (t) => err.push(t) }, {
    env,
    createService: (config, pat) => new TestManagementService(new AdoClient({ organization: config.organization, project: config.project, pat }, { fetch: fake.fetch as typeof fetch, sleep: async () => {} }), config),
  });
  return run.then((exit) => ({ exit, out: out.join(''), err: err.join('') }));
}
const TARGET = { ADO_ORG: 'ExampleOrg', ADO_PROJECT: 'ExampleProject', ADO_PLAN_ID: '500', ADO_PLAN_NAME: 'Example Test Plan' };
const ENV = { ...TARGET, ADO_PAT: FAKE_PAT, ADO_ALLOW_WRITES: 'true' };

describe('configuration and credentials', () => {
  it('requires a PAT only for REST operations; SM1 configuration loads without one', async () => {
    const config = loadTestManagementConfig(TARGET);
    assert.deepEqual([config.organization, config.project, config.planId, config.expectedPlanName, config.allowWrites, config.pat], ['ExampleOrg', 'ExampleProject', 500, 'Example Test Plan', false, null]);
    assert.throws(() => requirePat(config), MissingPatError);
    assert.throws(() => new AdoClient({ organization: 'ExampleOrg', project: 'ExampleProject', pat: '' }), /PAT is required/);
    assert.ok(loadSm1Config(TARGET, process.cwd()).model, 'SM1 needs no ADO_PAT');
    const fake = new FakeAdo();
    const r = await cli(['list-suites'], { ...ENV, ADO_PAT: '' }, fake);
    assert.equal(r.exit, EXIT.auth);
    assert.match(r.err, /Error \[missing-pat\]: ADO_PAT is not set/);
    assert.equal(fake.requests.length, 0, 'no request is made without a PAT');
  });

  it('validates configuration values', () => {
    // No organization, project or plan is built in: every target key must come from the environment.
    assert.throws(() => loadTestManagementConfig({}), /ADO_ORG, ADO_PROJECT, ADO_PLAN_ID, ADO_PLAN_NAME are not set.*\.env\.example/);
    assert.throws(() => loadTestManagementConfig({ ...TARGET, ADO_PLAN_NAME: undefined }), /ADO_PLAN_NAME is not set/);
    assert.throws(() => loadTestManagementConfig({ ...TARGET, ADO_PLAN_ID: 'abc' }), /ADO_PLAN_ID/);
    assert.throws(() => loadTestManagementConfig({ ...TARGET, ADO_ALLOW_WRITES: 'yes' }), /ADO_ALLOW_WRITES/);
    assert.throws(() => loadTestManagementConfig({ ...TARGET, ADO_ORG: 'evil.com/x' }), /ADO_ORG/);
    assert.equal(loadTestManagementConfig({ ...TARGET, ADO_ALLOW_WRITES: 'TRUE' }).allowWrites, true);
    assert.equal(loadTestManagementConfig({ ...TARGET, ADO_PLAN_NAME: ' Other Plan ' }).expectedPlanName, 'Other Plan');
    assert.throws(() => loadTestManagementConfig({ ...TARGET, ADO_PLAN_NAME: '  ' }), /ADO_PLAN_NAME/);
  });

  it('reports authentication failures without retrying', async () => {
    const { fake, service } = setup();
    fake.on('GET', /^testplan\/plans\//, () => new Response('<html>Sign in</html>', { status: 401 }));
    const e = await rejects(service.verifyPlan(), (x) => x instanceof AdoApiError && x.kind === 'auth');
    assert.match((e as Error).message, /HTTP 401.*ADO_PAT is valid/);
    assert.equal(fake.requests.length, 1);
    const fake2 = new FakeAdo();
    fake2.on('GET', /^testplan\/plans\//, () => json(403, { message: 'Access denied' }));
    assert.equal((await cli(['list-suites'], ENV, fake2)).exit, EXIT.auth);
  });
});

describe('plan and suite hierarchy', () => {
  it('verifies the plan name and builds the full hierarchy', async () => {
    const { service } = setup();
    const h = await service.getHierarchy();
    assert.equal(h.plan.rootSuiteId, 501);
    const rm = h.suites.find((s) => s.id === 503)!;
    assert.equal(rm.path, 'Example Test Plan > Orion > Research Mode');
    assert.equal(rm.parentId, 502);
    assert.equal(rm.suiteType, 'staticTestSuite');
    assert.deepEqual(h.suites.find((s) => s.id === 502)!.childIds.sort(), [503, 504, 505]);
  });

  it('refuses a plan ID whose name does not match, and unknown plans or suites', async () => {
    const a = setup();
    a.fake.plan.name = 'Some Other Plan';
    await rejects(a.service.getHierarchy(), code('plan-mismatch'));
    const b = setup({ planId: 777 });
    await rejects(b.service.getHierarchy(), code('not-found'));
    const c = setup();
    await rejects(c.service.getTestPoints({ suite: 999, caseId: 1004 }), code('not-found'));
    await rejects(c.service.getTestPoints({ suite: 'Example Test Plan > Nope', caseId: 1004 }), code('not-found'));
    const fake = new FakeAdo();
    fake.plan.name = 'Wrong';
    assert.equal((await cli(['list-suites'], ENV, fake)).exit, EXIT.invalid);
  });

  it('resolves suites by complete path, case-insensitively', async () => {
    const { service } = setup();
    const r = await service.getTestPoints({ suite: 'example test plan > ORION > research mode', caseId: 1004 });
    assert.equal(r.suite.id, 503);
  });

  it('ignores suites that report another plan', async () => {
    const { fake, service } = setup();
    fake.suites.push({ id: 700, name: 'Intruder', suiteType: 'staticTestSuite', parentSuite: { id: 501 }, plan: { id: 999, name: 'x' }, inheritDefaultConfigurations: true, defaultConfigurations: [] });
    const h = await service.getHierarchy();
    assert.ok(!h.suites.some((s) => s.id === 700));
    assert.match(h.warnings.join(' '), /Suite 700 reports plan 999/);
  });

  it('follows continuation tokens across pages and refuses loops or excess pages', async () => {
    const a = setup();
    a.fake.suitePageSize = 2;
    const h = await a.service.getHierarchy();
    assert.equal(h.suites.length, 6);
    const pages = a.fake.requests.filter((r) => r.path.endsWith('/suites'));
    assert.deepEqual(pages.map((r) => r.query.get('continuationToken')), [null, '2', '4']);

    const b = setup();
    b.fake.on('GET', /\/suites$/, () => json(200, { value: [] }, { 'x-ms-continuationtoken': 'same' }), 5);
    await rejects(b.service.getHierarchy(), (e) => e instanceof AdoApiError && e.kind === 'pagination' && /repeated/.test(e.message));

    const c = setup({ client: { maxPages: 2 } });
    c.fake.suitePageSize = 2;
    await rejects(c.service.getHierarchy(), (e) => e instanceof AdoApiError && e.kind === 'pagination' && /exceeded 2 pages/.test(e.message));
  });
});

describe('capability 1: static suite creation', () => {
  it('previews, creates under an explicit parent with inherited configurations, and verifies', async () => {
    const { fake, service } = setup();
    const preview = await service.createStaticSuite({ parent: 506, name: 'Appointment Processing' }, DRY);
    assert.equal(preview.status, 'would-create');
    assert.equal(fake.writes().length, 0);
    const r = await service.createStaticSuite({ parent: 506, name: 'Appointment Processing' }, APPLY);
    assert.equal(r.status, 'created');
    assert.equal(r.verification?.verified, true);
    assert.equal(r.suite?.path, 'Example Test Plan > Compass > Appointment Processing');
    const post = fake.writes();
    assert.equal(post.length, 1);
    assert.deepEqual(post[0].body, { suiteType: 'staticTestSuite', name: 'Appointment Processing', parentSuite: { id: 506 }, inheritDefaultConfigurations: true });
    assert.ok(fake.requests.some((x) => x.method === 'GET' && x.path === `testplan/Plans/500/suites/${r.suite!.id}`), 'verified by a subsequent read');
  });

  it('uses explicit configurations only when valid', async () => {
    const { fake, service } = setup();
    const r = await service.createStaticSuite({ parent: 506, name: 'Configured', configurationIds: [13, 14] }, APPLY);
    assert.equal(r.status, 'created');
    assert.deepEqual((fake.writes()[0].body as { defaultConfigurations: unknown }).defaultConfigurations, [{ id: 13 }, { id: 14 }]);
    await rejects(service.createStaticSuite({ parent: 506, name: 'Bad config', configurationIds: [77] }, APPLY), code('invalid-input'));
    await rejects(service.createStaticSuite({ parent: 506, name: 'Inactive config', configurationIds: [15] }, APPLY), code('invalid-input'));
  });

  it('detects an existing suite and never creates a duplicate', async () => {
    const { fake, service } = setup();
    const r = await service.createStaticSuite({ parent: 'Example Test Plan > Orion', name: '  research MODE ' }, APPLY);
    assert.equal(r.status, 'exists');
    assert.equal(r.suite?.id, 503);
    assert.equal(fake.writes().length, 0);
    await rejects(service.createStaticSuite({ parent: 502, name: 'Research tab' }, APPLY), code('conflict'));
    assert.equal(fake.writes().length, 0);
  });

  it('rejects unsupported parent types and invalid names', async () => {
    const { fake, service } = setup();
    await rejects(service.createStaticSuite({ parent: 504, name: 'X' }, APPLY), code('unsupported-suite-type'));
    await rejects(service.createStaticSuite({ parent: 505, name: 'X' }, APPLY), code('unsupported-suite-type'));
    for (const bad of ['', '   ', 'a\u0007b', 'a > b', 'x'.repeat(257)]) await rejects(service.createStaticSuite({ parent: 506, name: bad }, APPLY), code('invalid-input'));
    assert.equal(fake.writes().length, 0);
  });

  it('refuses writes when ADO_ALLOW_WRITES is false, before any request', async () => {
    const { fake, service } = setup({ allowWrites: false });
    await rejects(service.createStaticSuite({ parent: 506, name: 'X' }, APPLY), code('writes-disabled'));
    assert.equal(fake.requests.length, 0);
    assert.equal((await service.createStaticSuite({ parent: 506, name: 'X' }, DRY)).status, 'would-create', 'dry runs still work');
    const r = await cli(['create-suite', '--parent', '506', '--name', 'X', '--apply'], { ...ENV, ADO_ALLOW_WRITES: 'false' }, new FakeAdo());
    assert.equal(r.exit, EXIT.writesDisabled);
  });

  it('reconciles an ambiguous create without re-sending it', async () => {
    const a = setup();
    a.fake.on('POST', /\/suites$/, (req, f) => { f.createSuite(req.body as never); throw new TypeError('socket hang up'); });
    const created = await a.service.createStaticSuite({ parent: 506, name: 'Lost Response' }, APPLY);
    assert.equal(created.status, 'created');
    assert.equal(created.reconciled, true);
    assert.equal(a.fake.writes().length, 1, 'the POST was not retried');

    const b = setup();
    b.fake.on('POST', /\/suites$/, () => json(503, { message: 'Service Unavailable' }));
    const failed = await b.service.createStaticSuite({ parent: 506, name: 'Never Made' }, APPLY);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.reconciled, true);
    assert.match(failed.error?.message ?? '', /Reconciliation read found 0 matching suites; the request was not retried/);
    assert.equal(b.fake.writes().length, 1);
  });

  it('reports a write that cannot be verified', async () => {
    const { fake, service } = setup();
    fake.on('GET', /\/suites\/\d+$/, (req) => json(200, { id: Number(req.path.split('/').pop()), name: 'Renamed by someone', suiteType: 'staticTestSuite', parentSuite: { id: 506 } }));
    const r = await service.createStaticSuite({ parent: 506, name: 'Mine' }, APPLY);
    assert.equal(r.status, 'unverified');
    assert.match(r.verification!.mismatches.join(' '), /name is "Renamed by someone"/);
    const r2 = await cli(['create-suite', '--parent', '506', '--name', 'Other', '--apply'], ENV, (() => {
      const f = new FakeAdo();
      f.on('GET', /\/suites\/6\d\d$/, () => json(404, { message: 'gone' }));
      return f;
    })());
    assert.equal(r2.exit, EXIT.notVerified);
  });
});

describe('capability 2: test case assignment', () => {
  it('adds only missing cases and reports already-present ones', async () => {
    const { fake, service } = setup();
    const preview = await service.addTestCases({ suite: 503, caseIds: [1004, 1005] }, DRY);
    assert.deepEqual(preview.cases.map((c) => [c.id, c.status]), [[1004, 'already-present'], [1005, 'would-add']]);
    assert.equal(fake.writes().length, 0);
    const r = await service.addTestCases({ suite: 503, caseIds: [1004, 1005, 1005] }, APPLY);
    assert.equal(r.status, 'complete');
    assert.deepEqual(r.cases.map((c) => [c.id, c.status]), [[1004, 'already-present'], [1005, 'added']]);
    assert.equal(r.configurationSource, 'suite-default');
    assert.deepEqual(r.configurationIds, [13]);
    const posts = fake.writes();
    assert.equal(posts.length, 1);
    assert.deepEqual(posts[0].body, [{ workItem: { id: 1005 }, pointAssignments: [{ configurationId: 13 }] }]);
    assert.equal(r.cases[1].pointAssignments.length, 1, 'resulting point assignments are returned');
    assert.match(r.notes.join(' '), /Duplicate IDs/);
    const again = await service.addTestCases({ suite: 503, caseIds: [1004, 1005] }, APPLY);
    assert.equal(again.status, 'nothing-to-do');
    assert.equal(fake.writes().length, 1, 'no second POST');
  });

  it('uses explicitly selected configurations for every added case', async () => {
    const { fake, service } = setup();
    const r = await service.addTestCases({ suite: 503, caseIds: [1006], configurationIds: [13, 14] }, APPLY);
    assert.equal(r.configurationSource, 'explicit');
    assert.deepEqual((fake.writes()[0].body as unknown[])[0], { workItem: { id: 1006 }, pointAssignments: [{ configurationId: 13 }, { configurationId: 14 }] });
    assert.equal(r.cases[0].pointAssignments.length, 2);
  });

  it('rejects non-Test-Case, missing and foreign work items without writing anything', async () => {
    const { fake, service } = setup();
    const r = await service.addTestCases({ suite: 503, caseIds: [1005, 2001, 9999, 3001] }, APPLY);
    assert.equal(r.status, 'rejected');
    assert.deepEqual(r.cases.map((c) => c.status), ['would-add', 'invalid', 'invalid', 'invalid']);
    assert.match(r.cases[1].reason!, /is a Bug, not a Test Case/);
    assert.match(r.cases[2].reason!, /not found/);
    assert.match(r.cases[3].reason!, /OtherProject/);
    assert.equal(fake.writes().length, 0);
    assert.equal((await cli(['add-cases', '--suite', '503', '--cases', '2001', '--apply'], ENV, new FakeAdo())).exit, EXIT.invalid);
  });

  it('refuses dynamic and requirement-based destination suites', async () => {
    const { fake, service } = setup();
    await rejects(service.addTestCases({ suite: 504, caseIds: [1005] }, APPLY), (e) => e instanceof TestManagementError && e.code === 'unsupported-suite-type' && /query-based/.test(e.message));
    await rejects(service.addTestCases({ suite: 505, caseIds: [1005] }, APPLY), (e) => e instanceof TestManagementError && /requirement/.test(e.message));
    assert.equal(fake.writes().length, 0);
  });

  it('accepts the PascalCase suite types returned by the live service', async () => {
    const { fake, service } = setup();
    // The live plan reports StaticTestSuite / DynamicTestSuite / RequirementTestSuite, not the documented camelCase.
    const pascal: Record<string, string> = { staticTestSuite: 'StaticTestSuite', dynamicTestSuite: 'DynamicTestSuite', requirementTestSuite: 'RequirementTestSuite' };
    for (const s of fake.suites) s.suiteType = pascal[s.suiteType] ?? s.suiteType;
    const added = await service.addTestCases({ suite: 503, caseIds: [1005] }, APPLY);
    assert.equal(added.status, 'complete');
    const created = await service.createStaticSuite({ parent: 506, name: 'Pascal Child' }, DRY);
    assert.equal(created.status, 'would-create');
    const existing = await service.createStaticSuite({ parent: 502, name: 'Research Mode' }, DRY);
    assert.equal(existing.status, 'exists');
    await rejects(service.addTestCases({ suite: 504, caseIds: [1005] }, APPLY), (e) => e instanceof TestManagementError && /query-based/.test(e.message));
    await rejects(service.createStaticSuite({ parent: 505, name: 'x' }, DRY), code('unsupported-suite-type'));
    assert.equal(fake.writes().length, 1);
  });

  it('reconciles an ambiguous add and reports unverified membership', async () => {
    const a = setup();
    a.fake.on('POST', /\/TestCase$/, (req, f) => { f.addCases(503, req.body as never); return new Response('not json', { status: 200 }); });
    const r = await a.service.addTestCases({ suite: 503, caseIds: [1005] }, APPLY);
    assert.equal(r.cases[0].status, 'added');
    assert.equal(r.cases[0].reconciled, true);
    assert.equal(a.fake.writes().length, 1);

    const b = setup();
    b.fake.on('POST', /\/TestCase$/, () => json(200, { value: [] }));
    const u = await b.service.addTestCases({ suite: 503, caseIds: [1005] }, APPLY);
    assert.equal(u.status, 'partial');
    assert.equal(u.cases[0].status, 'unverified');

    const c = setup();
    c.fake.on('POST', /\/TestCase$/, () => { throw new TypeError('ECONNRESET'); });
    const f = await c.service.addTestCases({ suite: 503, caseIds: [1005] }, APPLY);
    assert.equal(f.cases[0].status, 'failed');
    assert.match(f.cases[0].reason!, /ambiguous.*not retried/);
  });
});

describe('capability 3: test point outcomes', () => {
  it('lists points with configuration and outcome; identity details are reduced to display names', async () => {
    const { service } = setup();
    const r = await service.getTestPoints({ suite: 503, caseId: 1004 });
    assert.deepEqual(r.points.map((p) => [p.pointId, p.configurationId, p.configurationName, p.outcome]), [[8001, 13, 'Windows', 'unspecified'], [8002, 14, 'Mac', 'passed']]);
    assert.doesNotMatch(JSON.stringify(r), /@example\.com/);
  });

  it('requires an explicit selection when a case has several points', async () => {
    const { fake, service } = setup();
    const e = await rejects(service.updateOutcome({ suite: 503, caseId: 1004, outcome: 'Failed', authorization: USER }, APPLY), code('selection-required'));
    assert.equal(((e as TestManagementError).details.points as unknown[]).length, 2);
    assert.equal(fake.writes().length, 0);
    const r = await cli(['update-outcome', '--suite', '503', '--case', '1004', '--outcome', 'Failed', '--apply'], ENV, new FakeAdo());
    assert.equal(r.exit, EXIT.selectionRequired);
  });

  it('rejects ambiguous or mismatched selections and invented outcomes', async () => {
    const { fake, service } = setup();
    await rejects(service.updateOutcome({ suite: 503, caseId: 1004, outcome: 'Failed', pointId: 1004, authorization: USER }, APPLY), (e) => e instanceof TestManagementError && /not a test point ID/.test(e.message));
    await rejects(service.updateOutcome({ suite: 503, caseId: 1004, outcome: 'Failed', pointId: 8001, configurationId: 14, authorization: USER }, APPLY), code('invalid-input'));
    await rejects(service.updateOutcome({ suite: 503, caseId: 1004, outcome: 'Skipped', pointId: 8001, authorization: USER }, APPLY), code('invalid-input'));
    await rejects(service.updateOutcome({ suite: 503, caseId: 1004, outcome: 'Passed', pointId: 8001, authorization: { kind: 'execution-evidence', evidence: ' ' } }, APPLY), code('invalid-input'));
    await rejects(service.updateOutcome({ suite: 503, caseId: 1006, outcome: 'Passed', authorization: USER }, APPLY), code('not-found'));
    assert.equal(fake.writes().length, 0);
  });

  it('updates exactly one selected point and verifies by reading it back', async () => {
    const { fake, service } = setup();
    assert.equal((await service.updateOutcome({ suite: 503, caseId: 1004, outcome: 'Blocked', configurationId: 13, authorization: USER }, DRY)).status, 'would-update');
    assert.equal(fake.writes().length, 0);
    const r = await service.updateOutcome({ suite: 503, caseId: 1004, outcome: 'Blocked', configurationId: 13, authorization: USER }, APPLY);
    assert.equal(r.status, 'updated');
    assert.equal(r.observedOutcome, 'blocked');
    assert.deepEqual(fake.writes()[0].body, [{ id: 8001, results: { outcome: 'blocked' } }]);
    assert.equal(fake.points.find((p) => p.id === 8002)!.outcome, 'passed', 'other points untouched');
    const same = await service.updateOutcome({ suite: 503, caseId: 1004, outcome: 'passed', pointId: 8002, authorization: USER }, APPLY);
    assert.equal(same.status, 'unchanged');
    assert.equal(fake.writes().length, 1);
  });

  it('reconciles ambiguous outcome writes and reports verification failures', async () => {
    const a = setup();
    a.fake.on('PATCH', /TestPoint$/, (req, f) => { f.updatePoints(req.body as never); return json(502, { message: 'Bad gateway' }); });
    const ok = await a.service.updateOutcome({ suite: 503, caseId: 1004, outcome: 'Failed', pointId: 8001, authorization: USER }, APPLY);
    assert.equal(ok.status, 'updated');
    assert.equal(ok.reconciled, true);
    assert.equal(a.fake.writes().length, 1);

    const b = setup();
    b.fake.on('PATCH', /TestPoint$/, () => { throw new TypeError('network down'); });
    const failed = await b.service.updateOutcome({ suite: 503, caseId: 1004, outcome: 'Failed', pointId: 8001, authorization: USER }, APPLY);
    assert.equal(failed.status, 'failed');
    assert.equal(b.fake.writes().length, 1);

    const c = setup();
    c.fake.on('PATCH', /TestPoint$/, () => json(200, { value: [] }));
    const unverified = await c.service.updateOutcome({ suite: 503, caseId: 1004, outcome: 'Failed', pointId: 8001, authorization: USER }, APPLY);
    assert.equal(unverified.status, 'unverified');
    assert.match(unverified.error?.message ?? '', /reads back outcome "unspecified"/);
  });
});

describe('REST client robustness and redaction', () => {
  it('retries safe reads on network errors, 5xx and 429 (honoring Retry-After), but never writes', async () => {
    const a = setup();
    a.fake.on('GET', /^testplan\/plans\//, () => { throw new TypeError('ECONNRESET'); });
    a.fake.on('GET', /^testplan\/plans\//, () => json(429, { message: 'slow down' }, { 'retry-after': '2' }));
    assert.equal((await a.service.verifyPlan()).id, 500);
    assert.deepEqual(a.sleeps, [500, 2000]);

    const b = setup();
    b.fake.on('GET', /^testplan\/plans\//, () => json(500, { message: 'boom' }), 10);
    await rejects(b.service.verifyPlan(), (e) => e instanceof AdoApiError && e.kind === 'server' && e.details.attempts === 3);
    assert.equal(b.fake.requests.length, 3);

    const c = setup();
    c.fake.on('POST', /\/suites$/, () => json(500, { message: 'boom' }), 10);
    await c.service.createStaticSuite({ parent: 506, name: 'Once' }, APPLY);
    assert.equal(c.fake.writes().length, 1, 'writes are never retried');
  });

  it('times out hung requests', async () => {
    const hang: typeof fetch = (_input, init) => new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))));
    const client = new AdoClient({ organization: 'ExampleOrg', project: 'ExampleProject', pat: FAKE_PAT }, { fetch: hang, timeoutMs: 20, maxReadRetries: 1, sleep: async () => {} });
    await rejects(client.getPlan(500), (e) => e instanceof AdoApiError && e.kind === 'timeout' && e.details.attempts === 2);
    await rejects(client.createStaticSuite(500, { name: 'x', parentSuiteId: 1 }), (e) => e instanceof AdoApiError && e.kind === 'timeout' && e.details.ambiguous === true);
  });

  it('rejects unexpected response models', async () => {
    const { fake, client } = setup();
    fake.on('GET', /^testplan\/plans\//, () => json(200, { id: 'not-a-number' }), 3);
    await rejects(client.getPlan(500), (e) => e instanceof AdoApiError && e.kind === 'invalid-response');
  });

  it('never exposes the PAT in URLs, errors, JSON output or serialization', async () => {
    const { fake, client, service } = setup();
    await service.getHierarchy();
    for (const r of fake.requests) {
      assert.ok(!r.url.includes(FAKE_PAT), 'PAT not in URL');
      assert.equal(r.authorization, `Basic ${Buffer.from(`:${FAKE_PAT}`).toString('base64')}`);
    }
    assert.doesNotMatch(JSON.stringify(client), new RegExp(FAKE_PAT));
    const basic = Buffer.from(`:${FAKE_PAT}`).toString('base64');
    fake.on('POST', /\/suites$/, () => json(400, { message: `Invalid token ${FAKE_PAT}; header Authorization: Basic ${basic}` }));
    const r = await service.createStaticSuite({ parent: 506, name: 'Leak test' }, APPLY);
    assert.equal(r.status, 'failed');
    assert.ok(!JSON.stringify(r).includes(FAKE_PAT) && !JSON.stringify(r).includes(basic));
    const f2 = new FakeAdo();
    f2.on('GET', /^testplan\/plans\//, () => json(400, { message: `bad ${FAKE_PAT}` }));
    const out = await cli(['list-suites', '--json'], ENV, f2);
    assert.ok(!out.out.includes(FAKE_PAT) && !out.err.includes(FAKE_PAT));
  });

  it('redacts generic credential patterns', () => {
    const redact = createRedactor(['s3cr3t-value']);
    const text = redact('a s3cr3t-value b Bearer abcdefghijklmnop https://user:pw@dev.azure.com/x Authorization: Basic Zm9vOmJhcg== ' + 'a'.repeat(52));
    assert.doesNotMatch(text, /s3cr3t-value|abcdefghijklmnop|user:pw|Zm9vOmJhcg|a{52}/);
    assert.doesNotMatch(redact('{"Authorization": "tok3n-value-123"}'), /tok3n-value-123/);
    // Structured values (the outcome-source record) are not credentials and must stay valid JSON.
    const structured = JSON.stringify({ authorization: { kind: 'explicit-user-instruction', note: 'x' } }, null, 2);
    assert.equal(redact(structured), structured);
  });

  it('bounds concurrency', async () => {
    let active = 0;
    let peak = 0;
    const out = await mapWithConcurrency([1, 2, 3, 4, 5, 6], 2, async (n) => { active += 1; peak = Math.max(peak, active); await new Promise((r) => setTimeout(r, 5)); active -= 1; return n * 2; });
    assert.deepEqual(out, [2, 4, 6, 8, 10, 12]);
    assert.equal(peak, 2);
  });

  it('keeps the existing importTestCases API working', async () => {
    const { client } = setup();
    assert.deepEqual((await client.getSuites(500)).slice(0, 2), [{ id: 501, name: 'Example Test Plan' }, { id: 502, name: 'Orion' }]);
    assert.deepEqual(await client.getTestCaseIds(500, 503), [1004]);
    assert.deepEqual(await client.getTestCase(1004), { id: 1004, title: 'Verify widget text', steps: [{ action: 'Open', expected: 'Shown' }] });
    assert.deepEqual(parseStepsXml('<steps><step><parameterizedString>&lt;p&gt;A&lt;/p&gt;</parameterizedString><parameterizedString>B</parameterizedString></step></steps>'), [{ action: 'A', expected: 'B' }]);
  });
});

describe('CLI', () => {
  it('parses arguments strictly', () => {
    assert.throws(() => parseArgs(['delete-suite']), UsageError);
    assert.throws(() => parseArgs(['get-points', '--suite', '1', '--case', '2', '--apply']), /Unknown option "--apply"/);
    assert.throws(() => parseArgs(['create-suite', '--parent', '1']), /--name is required/);
    assert.throws(() => parseArgs(['create-suite', '--parent', '--name', 'x']), /needs a value/);
    assert.deepEqual(parseArgs(['add-cases', '--suite', '5', '--cases', '1,2', '--apply']).values, { '--suite': '5', '--cases': '1,2' });
  });

  it('prints human-readable and JSON output with meaningful exit codes', async () => {
    const human = await cli(['list-suites'], ENV, new FakeAdo());
    assert.equal(human.exit, EXIT.ok);
    assert.match(human.out, /503\s+staticTestSuite\s+502\s+Example Test Plan > Orion > Research Mode/);
    assert.match(human.out, /writes ENABLED \| dry run \/ read only/);
    const j = await cli(['get-points', '--suite', '503', '--case', '1004', '--json'], ENV, new FakeAdo());
    const parsed = JSON.parse(j.out);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.config.pat, 'configured');
    assert.equal(parsed.result.points.length, 2);
    const dry = await cli(['update-outcome', '--suite', '503', '--case', '1004', '--outcome', 'Passed', '--point', '8001'], ENV, new FakeAdo());
    assert.equal(dry.exit, EXIT.ok);
    assert.match(dry.out, /DRY RUN: nothing was written/);
    assert.match(dry.out, /Outcome source: explicit-user-instruction/, "the non-secret outcome source label is not redacted");
    // Every command's --json output must be valid JSON (regression: redaction once corrupted update-outcome).
    const jsonRuns: string[][] = [
      ['list-suites'], ['create-suite', '--parent', '506', '--name', 'New'], ['add-cases', '--suite', '503', '--cases', '1005'],
      ['get-points', '--suite', '503', '--case', '1004'], ['update-outcome', '--suite', '503', '--case', '1004', '--outcome', 'Passed', '--point', '8001'],
    ];
    for (const argv of jsonRuns) {
      const r = await cli([...argv, '--json'], ENV, new FakeAdo());
      const parsedRun = JSON.parse(r.out);
      assert.equal(parsedRun.ok, true, argv[0]);
      if (argv[0] === 'update-outcome') assert.equal(parsedRun.result.authorization.kind, 'explicit-user-instruction');
    }
    assert.equal((await cli(['add-cases', '--suite', '503', '--cases', 'abc'], ENV, new FakeAdo())).exit, EXIT.usage);
  });
});
