// Milestone R.8B-B2: existing Azure DevOps test suites as supplementary resources. References and configured-plan
// validation, selective retrieval and normalization, completeness and content checks, provider failures, the review
// lifecycle (bindings, refresh, immutability), and the analysis / generation / repair / review / planning integration.
// Synthetic data only: the in-memory fake ADO REST server, temporary artifact roots and scripted fake Claude sessions.
// No network, no subscription usage, no browser.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { AdoClient, type AdoClientOptions } from '../../../utils/ado/adoClient';
import { TestManagementService } from '../../../utils/ado/testManagement';
import type { TestManagementConfig } from '../../../utils/ado/testManagementConfig';
import { FAKE_PAT, json } from '../../../utils/ado/__tests__/fakeAdo';
import { loadConfig, type GatekeeperConfig } from '../config';
import { bindingMismatch, currentBinding } from '../execution/derive';
import { ExecutionPlanService } from '../execution/service';
import { generateForStory } from '../pipeline';
import { RegistryStore } from '../publish/registry';
import { hashOf } from '../publish/store';
import { WorkspaceError, WorkspaceService } from '../publish/workspace';
import { CASE_FIELDS, parseSuiteReference, renderSuiteText, SuiteProvider, SuiteSourceError } from '../resources/adoSuite';
import { textProblems } from '../resources/checks';
import { SUITE_LIMITS, type AdoSuiteContent } from '../resources/schema';
import { ResourceError, ResourceService } from '../resources/service';
import { readRunSnapshot, SUITE_PLANNING_RULE } from '../resources/snapshot';
import { validDesign, validReview } from './fixtures/design';
import { executionDesign, plannerOutput } from './fixtures/execution';
import { outcome, scripted } from './fixtures/fakeClaude';
import { ACTOR, newRepo, PublishFake, RUN_A, STORY, writeRun, type Json } from './fixtures/publishFakes';
import { CASE, seedSuite, SUITE, SUITE_PATH } from './fixtures/suites';
import { validAnalysis } from './fixtures/synthetic';
import { TEST_PLAN, TEST_TARGET, TEST_TARGET_ENV } from './fixtures/target';

const AUTHOR = 'qa.author';
const OTHER = 'someone.else';
const NOW = '2026-12-09T10:00:00.000Z';
const real = loadConfig(TEST_TARGET_ENV, process.cwd());

interface Env { config: GatekeeperConfig; fake: PublishFake; provider: SuiteProvider; ws: WorkspaceService; svc: ResourceService }
interface EnvOpts { allowTicketValues?: boolean; target?: Partial<GatekeeperConfig['target']>; configured?: Partial<TestManagementConfig>; client?: AdoClientOptions }

const PLAN = TEST_TARGET.planId;

/**
 * The fake ADO serves the synthetic test target's plan, and the Workspace ADO settings name the same plan as the
 * framework target, as when both come from the same ADO_* settings.
 */
function suiteEnv(o: EnvOpts = {}): Env {
  const repo = newRepo({ SM1_AUTHORIZED_REVIEWERS: `${ACTOR},${AUTHOR}`, ...(o.allowTicketValues ? { SM1_ALLOW_TICKET_VALUES: 'true' } : {}) });
  const config: GatekeeperConfig = {
    ...repo.config, target: { ...repo.config.target, ...o.target }, skillPath: real.skillPath,
    generation: { ...repo.config.generation, generateSkillPath: real.generation.generateSkillPath, reviewSkillPath: real.generation.reviewSkillPath }, execution: real.execution,
  };
  const fake = new PublishFake();
  seedSuite(fake);
  fake.plan.id = PLAN;
  for (const s of fake.suites) s.plan = { ...s.plan, id: PLAN };
  const tmConfig: TestManagementConfig = { organization: TEST_TARGET.organization, project: TEST_TARGET.project, planId: PLAN, expectedPlanName: TEST_TARGET.planName, pat: FAKE_PAT, allowWrites: false, ...o.configured };
  const client = new AdoClient({ organization: 'ExampleOrg', project: 'ExampleProject', pat: FAKE_PAT }, { fetch: fake.fetch as typeof fetch, sleep: async () => {}, ...o.client });
  const provider = new SuiteProvider({ tm: new TestManagementService(client, tmConfig), client, configured: tmConfig, target: config.target, now: () => new Date(NOW) });
  const ws = new WorkspaceService(config);
  return { config, fake, provider, ws, svc: new ResourceService(config, { authorize: (a, w, opt) => ws.authorize(a, w, opt) }) };
}
const opts = (env: Env) => ({ storyId: STORY, allowTicketValues: env.config.generation.allowTicketValues });
const rev = (env: Env): number => env.svc.view(STORY).revision;
const code = (c: string, re?: RegExp) => (x: unknown) => x instanceof SuiteSourceError && x.code === c && (!re || re.test(x.message));

async function retrieved(env: Env, ids: number[], suiteId = SUITE): Promise<AdoSuiteContent> {
  const p = await env.provider.retrieve(suiteId, ids, opts(env));
  assert.ok(p.storable, JSON.stringify(p.problems));
  return env.provider.retrieveForSave(suiteId, ids, p.retrievalSha256!, opts(env));
}
async function addSuite(env: Env, ids: number[], o: { stages?: string[]; title?: string } = {}) {
  return env.svc.add(STORY, { actor: AUTHOR, expectedRevision: rev(env), type: 'ado-suite', title: o.title ?? 'Synthetic research suite', stages: o.stages ?? ['generation', 'review'], suite: await retrieved(env, ids) });
}
async function accept(env: Env, resourceId: string): Promise<void> {
  const e = env.svc.view(STORY).resources.find((r) => r.resourceId === resourceId)!;
  await env.svc.accept(STORY, { actor: ACTOR, expectedRevision: rev(env), resourceId, expectedResourceRevision: e.currentRevision, expectedContentSha256: e.contentSha256 });
}
async function acceptAndSelect(env: Env, resourceId: string): Promise<void> {
  await accept(env, resourceId);
  await env.svc.select(STORY, { actor: ACTOR, expectedRevision: rev(env), resourceId });
}
const entryOf = (env: Env, id: string) => env.svc.view(STORY).resources.find((r) => r.resourceId === id)!;
const block = (prompt: string, label: string): string | null => {
  const m = new RegExp(`<<<SM1_${label}_BEGIN>>>\\n([\\s\\S]*?)\\n<<<SM1_${label}_END>>>`).exec(prompt);
  return m ? m[1] : null;
};

// ------------------------------------------------------------------ references and the configured plan

describe('R.8B-B2 suite references and configured-plan validation', () => {
  it('accepts numeric suite IDs only; URLs and other references are refused without any request', () => {
    const env = suiteEnv();
    assert.equal(parseSuiteReference('503'), 503);
    assert.equal(parseSuiteReference(' 503 '), 503);
    assert.equal(parseSuiteReference(503), 503);
    for (const bad of [
      'https://dev.azure.com/ExampleOrg/ExampleProject/_testPlans/define?planId=500&suiteId=503', 'https://user:secret@dev.azure.com/ExampleOrg',
      'dev.azure.com/ExampleOrg/ExampleProject', 'file:///C:/suite', '503abc', '0', '', '-1', '1.5', 'Research Mode',
    ]) assert.throws(() => parseSuiteReference(bad), code('invalid-reference'), bad);
    assert.throws(() => parseSuiteReference('https://dev.azure.com/x'), code('invalid-reference', /URLs are not supported.*Nothing was fetched/));
    assert.equal(env.fake.requests.length, 0, 'a reference is parsed, never fetched');
  });

  it('accepts only static suites of the configured plan, lists direct members only and never writes', async () => {
    const env = suiteEnv();
    const d = await env.provider.discover(SUITE, opts(env));
    assert.deepEqual(d.source, { provider: 'azure-devops', organization: 'ExampleOrg', project: 'ExampleProject', planId: PLAN, planName: 'Example Test Plan', suiteId: SUITE, suiteName: 'Research Mode', suitePath: SUITE_PATH, suiteType: 'static' });
    assert.equal(d.members, 10);
    assert.equal(d.incomplete, null);
    const byId = new Map(d.cases.map((c) => [c.testCaseId, c]));
    assert.deepEqual(byId.get(CASE.clean), { testCaseId: CASE.clean, revision: 4, title: 'Open the synthetic widget catalogue', titleWithheld: null, state: 'Ready', eligible: true, reason: null });
    assert.equal(byId.get(CASE.missing)!.eligible, false);
    assert.match(byId.get(CASE.missing)!.reason!, /Not returned by Azure DevOps/);

    await assert.rejects(env.provider.discover(504, opts(env)), code('unsupported-suite', /only static suites/));
    await assert.rejects(env.provider.discover(505, opts(env)), code('unsupported-suite'));
    await assert.rejects(env.provider.discover(999, opts(env)), code('outside-plan', /not a suite of the configured test plan 50 /));
    // A parent suite is not permission to ingest its children: suite 502 has no direct members.
    assert.equal((await env.provider.discover(502, opts(env))).members, 0);
    const foreign = await env.provider.discover(506, opts(env));
    assert.equal(foreign.cases[0].eligible, false);
    assert.match(foreign.cases[0].reason!, /different Azure DevOps project/);
    assert.deepEqual(env.fake.writes(), [], 'read-only');

    // Another plan name, plan, project or organization is refused; the configured destination is never switched.
    await assert.rejects(suiteEnv({ configured: { expectedPlanName: 'Another Plan' } }).provider.discover(SUITE, opts(env)), code('outside-plan'));
    await assert.rejects(suiteEnv({ configured: { planId: 501 } }).provider.discover(SUITE, opts(env)), code('not-found'));
    await assert.rejects(suiteEnv({ target: { project: 'OtherProject' } }).provider.discover(SUITE, opts(env)), code('outside-plan', /ambiguous/));
    await assert.rejects(suiteEnv({ target: { organization: 'OtherOrg' } }).provider.discover(SUITE, opts(env)), code('outside-plan', /ambiguous/));
  });

  it('describes a bounded number of members and says when discovery is incomplete', async () => {
    const env = suiteEnv();
    const many = Array.from({ length: SUITE_LIMITS.maxDescribedCases + 5 }, (_, i) => 700000 + i);
    env.fake.membership.set(SUITE, many);
    const d = await env.provider.discover(SUITE, opts(env));
    assert.equal(d.members, many.length);
    assert.equal(d.described, SUITE_LIMITS.maxDescribedCases);
    assert.match(d.incomplete!, /only the first 200/);
    assert.equal(env.fake.requests.filter((q) => q.path === 'wit/workitemsbatch').length, 1, 'one batch request');
  });
});

// ------------------------------------------------------------------ retrieval and normalization

describe('R.8B-B2 selective retrieval and normalization', () => {
  it('retrieves exactly the selected members, normalizes them deterministically and fetches nothing they reference', async () => {
    const env = suiteEnv();
    const r = await env.provider.retrieve(SUITE, [CASE.second, CASE.clean], opts(env));
    assert.equal(r.storable, true);
    assert.deepEqual(r.problems, []);
    const content = r.content!;
    assert.deepEqual(content.cases.map((c) => c.testCaseId), [CASE.clean, CASE.second], 'ascending order');
    const c = content.cases[0];
    assert.equal(c.revision, 4);
    assert.match(c.description, /Precondition: a synthetic widget exists\./);
    assert.match(c.description, /the guide/);
    assert.ok(!/example\.invalid|injected|<script|<img/.test(JSON.stringify(content)), 'scripts dropped, links reduced to text, no markup');
    assert.deepEqual(c.steps.map((s) => [s.kind, s.action, s.expectedResult]), [['action', 'Open the widget catalogue', ''], ['validate', 'Check the first widget', 'The widget name is shown as plain text.']]);
    assert.ok(c.notes.some((n) => /1 embedded image or attachment reference\(s\) were not retrieved/.test(n)));
    assert.equal(r.text, renderSuiteText(content));
    assert.ok(r.text!.startsWith('Retrieved from an existing Azure DevOps test suite as supplementary context. Not independently verified as coverage of this story.'));
    assert.match(r.text!, /2\. Validate: Check the first widget\n {3}Expected result: The widget name is shown as plain text\./);

    const reqs = env.fake.requests;
    assert.ok(reqs.every((q) => q.method === 'GET' || q.path === 'wit/workitemsbatch'), 'reads only');
    const batch = reqs.filter((q) => q.path === 'wit/workitemsbatch').at(-1)!;
    assert.deepEqual((batch.body as Json).ids, [CASE.clean, CASE.second]);
    assert.deepEqual((batch.body as Json).fields, [...CASE_FIELDS]);
    assert.ok(!reqs.some((q) => /attachments|example\.invalid|\$expand/.test(q.url)), 'images, links and relations are never fetched');

    const again = await env.provider.retrieve(SUITE, [CASE.clean, CASE.second], opts(env));
    assert.equal(again.retrievalSha256, r.retrievalSha256, 'deterministic');
    assert.equal(again.text, r.text);
  });

  it('verifies membership on the backend and bounds the selection', async () => {
    const env = suiteEnv();
    await assert.rejects(env.provider.retrieve(SUITE, [], opts(env)), code('selection'));
    await assert.rejects(env.provider.retrieve(SUITE, [CASE.clean, CASE.clean], opts(env)), code('selection'));
    await assert.rejects(env.provider.retrieve(SUITE, Array.from({ length: SUITE_LIMITS.maxCasesPerResource + 1 }, (_, i) => 610101 + i), opts(env)), code('limit'));
    await assert.rejects(env.provider.retrieve(SUITE, [1006], opts(env)), code('membership', /not direct members of suite 503/));
    await assert.rejects(env.provider.retrieve(506, [CASE.clean], opts(env)), code('membership'));
    // Membership changed between discovery and retrieval: reported, never taken from another suite.
    await env.provider.discover(SUITE, opts(env));
    env.fake.membership.set(SUITE, [CASE.second]);
    await assert.rejects(env.provider.retrieve(SUITE, [CASE.clean], opts(env)), code('membership', /no case is taken from another suite/));
  });

  it('refuses incomplete retrievals (shared steps, parameters, unreadable steps, missing cases) and stores none', async () => {
    const env = suiteEnv();
    const r = await env.provider.retrieve(SUITE, [CASE.clean, CASE.shared, CASE.params, CASE.malformed, CASE.missing], opts(env));
    assert.equal(r.storable, false);
    assert.equal(r.content, null);
    assert.equal(r.retrievalSha256, null);
    const msg = (id: number) => r.problems.filter((p) => p.testCaseId === id).map((p) => p.message).join(' ');
    assert.match(msg(CASE.shared), /shared steps, which are not expanded/);
    assert.match(msg(CASE.params), /test parameters, which are not resolved/);
    assert.match(msg(CASE.malformed), /steps could not be read/);
    assert.match(msg(CASE.missing), /Not returned by Azure DevOps/);
    assert.deepEqual(r.cases.map((c) => [c.testCaseId, c.complete]), [[CASE.clean, true], [CASE.shared, false], [CASE.params, false], [CASE.malformed, false], [CASE.missing, false]]);
    await assert.rejects(env.provider.retrieveForSave(SUITE, [CASE.shared], 'a'.repeat(64), opts(env)), code('incomplete'));
    // An empty case is complete: it is recorded as empty, never filled in.
    const empty = await env.provider.retrieve(SUITE, [CASE.empty], opts(env));
    assert.equal(empty.storable, true);
    assert.ok(empty.content!.cases[0].notes.includes('The case has no description and no steps.'));
    assert.match(empty.text!, /\(no steps recorded\)/);
  });

  it('applies the content checks to free text only, withholds failing cases and never echoes the value', async () => {
    const env = suiteEnv();
    const s = await env.provider.retrieve(SUITE, [CASE.clean, CASE.email], opts(env));
    assert.equal(s.storable, false);
    assert.deepEqual(s.problems.map((p) => [p.testCaseId, p.kind]), [[CASE.email, 'data']]);
    assert.match(s.problems[0].message, /Test case 610105 contains a possible e-mail address/);
    const withheld = s.cases.find((c) => c.testCaseId === CASE.email)!;
    assert.equal(withheld.text, null);
    assert.ok(!JSON.stringify(s).includes('synthetic.person@example.com'), 'never echoed');
    await assert.rejects(env.provider.retrieveForSave(SUITE, [CASE.email], 'a'.repeat(64), opts(env)), (x: unknown) => code('data')(x) && !(x as Error).message.includes('@example.com'));

    // A record identifier inside step text is refused under the ticket-value rule; allowed when ticket values are approved.
    assert.match((await env.provider.retrieve(SUITE, [CASE.identifier], opts(env))).problems[0].message, /record identifier/);
    const allowed = suiteEnv({ allowTicketValues: true });
    assert.equal((await allowed.provider.retrieve(SUITE, [CASE.identifier], opts(allowed))).storable, true);
    // Structural ADO identifiers are typed metadata: the six-digit case ID and revision appear in the rendered text,
    // which would fail the free-text check, while the case itself passes.
    const clean = await env.provider.retrieve(SUITE, [CASE.clean], opts(env));
    assert.equal(clean.storable, true);
    assert.ok(clean.text!.includes(`Test case ${CASE.clean} (revision 4)`));
    assert.ok(textProblems(clean.text!, STORY, false).length > 0, 'the rendered header is not passed through the free-text check');
  });

  it('maps provider failures to sanitized errors, retries only within the client bounds and leaves no resource state', async () => {
    const denied = suiteEnv();
    denied.fake.on('GET', /TestCase$/, () => json(401, { message: 'TF400813: synthetic server detail' }), 5);
    await assert.rejects(denied.provider.retrieve(SUITE, [CASE.clean], opts(denied)), (x: unknown) => code('denied')(x) && !/TF400813|fakepat/i.test((x as Error).message));
    assert.equal(denied.svc.read(STORY), null, 'nothing stored');

    const limited = suiteEnv();
    limited.fake.on('GET', /suites$/, () => json(429, {}), 10);
    await assert.rejects(limited.provider.discover(SUITE, opts(limited)), code('rate-limited'));
    assert.equal(limited.fake.requests.filter((q) => /suites$/.test(q.path)).length, 3, 'bounded: the client\'s two read retries');

    const invalid = suiteEnv();
    invalid.fake.on('POST', /workitemsbatch/, () => json(200, { value: 'not a list' }), 5);
    await assert.rejects(invalid.provider.retrieve(SUITE, [CASE.clean], opts(invalid)), code('provider', /unexpected or incomplete response/));

    const slow = suiteEnv({ client: { timeoutMs: 5, maxReadRetries: 0 } });
    // The fake fetch does not observe the abort signal, so it rejects as an aborted fetch does, after the client's timer.
    slow.fake.on('GET', /TestCase$/, () => new Promise<Response>((_, reject) => setTimeout(() => reject(new DOMException('The operation was aborted.', 'AbortError')), 60)), 1);
    await assert.rejects(slow.provider.retrieve(SUITE, [CASE.clean], opts(slow)), code('timeout'));
  });
});

// ------------------------------------------------------------------ review lifecycle

describe('R.8B-B2 suite resources in the existing review lifecycle', () => {
  it('stores exactly the reviewed retrieval as a draft; acceptance is strict and binds the revision, content and provenance', async () => {
    const env = suiteEnv();
    const e = await addSuite(env, [CASE.clean]);
    assert.equal(e.type, 'ado-suite');
    assert.equal(e.status, 'draft', 'never accepted automatically, even though the author is a reviewer');
    const v = entryOf(env, e.resourceId);
    const r1 = env.svc.revision(STORY, e, 1).revision!;
    const content = r1.content as AdoSuiteContent;
    assert.equal(r1.contentSha256, hashOf({ title: r1.title, content }), 'the hash covers the provider provenance and the normalized cases');
    assert.equal(content.source.suiteId, SUITE);
    assert.equal(content.retrievedAt, NOW);
    assert.equal((v.content as Json).text, renderSuiteText(content), 'the reviewer sees the exact text sessions would receive');
    assert.deepEqual(env.svc.resolve(STORY, ['generation']).entries, [], 'a draft is never used');

    const outsider = new ResourceService(env.config, { authorize: (a, w, o) => env.ws.authorize(a, w, o) });
    await assert.rejects(outsider.accept(STORY, { actor: OTHER, expectedRevision: rev(env), resourceId: e.resourceId, expectedResourceRevision: 1, expectedContentSha256: e.contentSha256 }), (x: unknown) => x instanceof WorkspaceError && x.code === 'unauthorized');
    await acceptAndSelect(env, e.resourceId);
    assert.deepEqual(entryOf(env, e.resourceId).review!.binding, { project: env.config.project.id, storyId: STORY, resourceId: e.resourceId, revision: 1, contentSha256: e.contentSha256, stages: ['generation', 'review'] });
    const [entry] = env.svc.resolve(STORY, ['generation']).entries;
    assert.equal(entry.text, renderSuiteText(content));
    assert.deepEqual(entry.source, { kind: 'ado-suite', organization: 'ExampleOrg', project: 'ExampleProject', planId: PLAN, suiteId: SUITE, suitePath: SUITE_PATH, retrievedAt: NOW, cases: [{ testCaseId: CASE.clean, revision: 4 }] });
  });

  it('a refresh is read-only and explicit: unchanged content records nothing; changed content is a new revision that needs review', async () => {
    const env = suiteEnv();
    const e = await addSuite(env, [CASE.clean]);
    await acceptAndSelect(env, e.resourceId);
    const r1 = env.svc.revision(STORY, e, 1).revision!;

    const same = await env.provider.retrieve(SUITE, [CASE.clean], opts(env));
    const sameContent = await env.provider.retrieveForSave(SUITE, [CASE.clean], same.retrievalSha256!, opts(env));
    await assert.rejects(env.svc.edit(STORY, { actor: AUTHOR, expectedRevision: rev(env), resourceId: e.resourceId, expectedResourceRevision: 1, title: e.title, stages: e.stages, suite: sameContent }), (x: unknown) => x instanceof ResourceError && /No change: the retrieved content/.test(x.message));
    assert.equal(entryOf(env, e.resourceId).currentRevision, 1);

    // The case changes in Azure DevOps: the earlier preview no longer matches, and a new retrieval is a new draft revision.
    const item = env.fake.items.get(CASE.clean)!;
    item.fields['System.Title'] = 'Open the synthetic widget catalogue (revised)';
    item.rev = 5;
    await assert.rejects(env.provider.retrieveForSave(SUITE, [CASE.clean], same.retrievalSha256!, opts(env)), code('changed', /review the new content/));
    await env.svc.edit(STORY, { actor: AUTHOR, expectedRevision: rev(env), resourceId: e.resourceId, expectedResourceRevision: 1, title: e.title, stages: e.stages, suite: await retrieved(env, [CASE.clean]) });
    const after = entryOf(env, e.resourceId);
    assert.deepEqual([after.currentRevision, after.status, after.review, after.selected, after.effective], [2, 'draft', null, true, false]);
    assert.deepEqual(env.svc.resolve(STORY, ['generation']).entries, []);
    assert.match(env.svc.resolve(STORY, ['generation']).excluded[0].reason, /Draft/);
    // Revision 1 (the accepted evidence of earlier runs) is unchanged and still verifies.
    assert.deepEqual(env.svc.revision(STORY, { ...after, contentSha256: r1.contentSha256, title: r1.title, stages: r1.stages }, 1), { revision: r1, problem: null });
    const r2 = env.svc.revision(STORY, after, 2).revision!.content as AdoSuiteContent;
    assert.deepEqual(r2.cases[0].revision, 5);

    // A title or stage change without a retrieval keeps the retrieved content (and its retrieval time).
    await accept(env, e.resourceId);
    await env.svc.edit(STORY, { actor: AUTHOR, expectedRevision: rev(env), resourceId: e.resourceId, expectedResourceRevision: 2, title: 'Renamed suite resource', stages: e.stages });
    const r3 = env.svc.revision(STORY, entryOf(env, e.resourceId), 3).revision!.content as AdoSuiteContent;
    assert.deepEqual(r3, r2);
    // A suite resource keeps its suite.
    await assert.rejects(env.svc.edit(STORY, { actor: AUTHOR, expectedRevision: rev(env), resourceId: e.resourceId, expectedResourceRevision: 3, title: 'Other', stages: e.stages, suite: { ...r2, source: { ...r2.source, suiteId: 506 } } }), /belongs to suite 503/);
  });

  it('refuses another destination, re-applies the content checks and keeps manual and knowledge resources working', async () => {
    const env = suiteEnv();
    const content = await retrieved(env, [CASE.clean]);
    const add = (suite: AdoSuiteContent) => env.svc.add(STORY, { actor: AUTHOR, expectedRevision: rev(env), type: 'ado-suite', title: 'Suite', stages: ['analysis'], suite });
    await assert.rejects(add({ ...content, source: { ...content.source, project: 'OtherProject' } }), (x: unknown) => x instanceof ResourceError && /not the configured Azure DevOps project/.test(x.message));
    await assert.rejects(add({ ...content, source: { ...content.source, organization: 'OtherOrg' } }), /not the configured Azure DevOps project/);
    // The plan is not configured, so the plan a suite came from is provenance, not a condition (the project is).
    const crafted = { ...content, cases: [{ ...content.cases[0], steps: [{ stepId: 2, kind: 'action' as const, action: 'Mail synthetic.person@example.com', expectedResult: '' }] }] };
    await assert.rejects(add(crafted), (x: unknown) => x instanceof ResourceError && /e-mail/.test(x.message) && !x.message.includes('synthetic.person@example.com'));
    await assert.rejects(env.svc.add(STORY, { actor: AUTHOR, expectedRevision: rev(env), type: 'ado-suite', title: 'No content', stages: ['analysis'] }), /complete retrieved test cases/);
    await assert.rejects(env.svc.add(STORY, { actor: AUTHOR, expectedRevision: rev(env), type: 'ado-suite', title: 'Text', stages: ['analysis'], text: 'x', suite: content }), /no text or knowledge file/);

    const suite = await add(content);
    await acceptAndSelect(env, suite.resourceId);
    const manual = await env.svc.add(STORY, { actor: AUTHOR, expectedRevision: rev(env), type: 'manual-instruction', title: 'Manual note', stages: ['analysis'], text: 'Synthetic manual note.' });
    await acceptAndSelect(env, manual.resourceId);
    assert.deepEqual(env.svc.resolve(STORY, ['analysis']).entries.map((x) => [x.resourceId, x.source.kind]), [[suite.resourceId, 'ado-suite'], [manual.resourceId, 'manual-instruction']]);
    // Isolation: another story has its own collection.
    assert.deepEqual(env.svc.view(STORY + 1).resources, []);
    // The configured destination changes later: the recorded resource is kept but no longer used.
    const moved = new ResourceService({ ...env.config, target: { ...env.config.target, project: 'OtherProject' } });
    assert.match(moved.view(STORY).resources.find((r) => r.resourceId === suite.resourceId)!.notEffectiveReason!, /not the configured Azure DevOps project/);
    assert.deepEqual(moved.resolve(STORY, ['analysis']).entries.map((x) => x.resourceId), [manual.resourceId]);
  });
});

// ------------------------------------------------------------------ lifecycle integration (fake Claude)

const input = { storyId: STORY, source: 'id' as const, project: TEST_TARGET.project };
const go = (env: Env, outs: ReturnType<typeof outcome>[]) => { const s = scripted(...outs); return generateForStory(input, env.config, 'generate', { run: s.run, executable: 'unused', plan: TEST_PLAN }).then((r) => ({ r, requests: s.requests })); };

describe('R.8B-B2 suite resources in analysis, generation, repair, review and planning', () => {
  it('only an accepted, selected suite resource reaches its stages; generation, repair and review share it; it never becomes coverage', async () => {
    const env = suiteEnv();
    const used = await addSuite(env, [CASE.clean, CASE.second], { stages: ['analysis', 'generation', 'review'] });
    await acceptAndSelect(env, used.resourceId);
    const draft = await addSuite(env, [CASE.empty], { title: 'Draft suite resource', stages: ['analysis', 'generation', 'review'] });
    const rejected = await addSuite(env, [CASE.second], { title: 'Rejected suite resource', stages: ['analysis', 'generation', 'review'] });
    await env.svc.reject(STORY, { actor: ACTOR, expectedRevision: rev(env), resourceId: rejected.resourceId, expectedResourceRevision: 1, reason: 'Not relevant to this story.' });
    const unselected = await addSuite(env, [CASE.clean], { title: 'Unselected suite resource', stages: ['analysis', 'generation', 'review'] });
    await accept(env, unselected.resourceId);
    const planningOnly = await addSuite(env, [CASE.empty], { title: 'Planning suite resource', stages: ['execution-planning'] });
    await acceptAndSelect(env, planningOnly.resourceId);

    // The design reuses a suite resource case: the existing coverage validation refuses it (it is not existing coverage), so the bounded repair runs.
    const bad = validDesign();
    (bad.testCases as Json[]).find((c) => c.disposition === 'extend')!.existingTestCaseIds = [CASE.clean];
    const { r, requests } = await go(env, [outcome(validAnalysis(), { ado: true }), outcome(bad), outcome(validDesign()), outcome(validReview())]);
    assert.equal(requests.length, 4, 'analysis, generation, one repair, review');
    const [ana, gen, repair, review] = requests;
    const ev = block(gen.prompt, 'SUPPLEMENTARY_RESOURCES')!;
    assert.ok(ev.includes(used.resourceId) && ev.includes('Filter by the synthetic category'));
    for (const other of [draft, rejected, unselected, planningOnly]) assert.ok(!ev.includes(other.resourceId), `${other.resourceId} is excluded`);
    assert.match(ev, /Never add a suite resource case to existing coverage/);
    assert.match(ev, /not verified coverage/);
    assert.equal(block(repair.prompt, 'SUPPLEMENTARY_RESOURCES'), ev, 'repair sees the same evidence');
    assert.equal(block(review.prompt, 'SUPPLEMENTARY_RESOURCES'), ev, 'the independent review sees the same evidence');
    assert.ok(block(ana.prompt, 'SUPPLEMENTARY_RESOURCES')!.includes(used.resourceId), 'analysis receives it too');
    assert.deepEqual(requests.map((q) => q.toolProfile), ['ado-read', 'none', 'none', 'none'], 'no tool changes, no live retrieval');
    assert.match(repair.prompt, new RegExp(`${CASE.clean} was not found`));

    const dir = r.artifactDir!;
    const dossier = JSON.parse(readFileSync(path.join(dir, 'discovery.json'), 'utf8'));
    assert.ok(!dossier.existingCoverage.some((x: Json) => x.testCaseId === CASE.clean), 'never merged into existing coverage');
    // The frozen snapshot reproduces exactly the text of the accepted revision.
    const m = JSON.parse(readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    const snap = readRunSnapshot(env.config.artifactRoot, STORY, path.basename(dir), m).snapshot!;
    const frozen = snap.resources.find((x) => x.resourceId === used.resourceId)!;
    const revisionFile = JSON.parse(readFileSync(path.join(env.svc.dir(STORY), 'revisions', `${used.resourceId}.r0001.json`), 'utf8'));
    assert.equal(frozen.text, renderSuiteText(revisionFile.content));
    // A later refresh does not change the run.
    env.fake.items.get(CASE.clean)!.fields['System.Title'] = 'Changed later';
    await env.svc.edit(STORY, { actor: AUTHOR, expectedRevision: rev(env), resourceId: used.resourceId, expectedResourceRevision: 1, title: used.title, stages: used.stages, suite: await retrieved(env, [CASE.clean, CASE.second]) });
    assert.deepEqual(readRunSnapshot(env.config.artifactRoot, STORY, path.basename(dir), m).snapshot, snap);
  });

  it('planning receives the frozen suite context with its rules; imported steps never become approved actions', async () => {
    const env = suiteEnv();
    writeRun(env.config, RUN_A, { design: executionDesign() });
    await env.ws.init(STORY, RUN_A, ACTOR);
    for (const id of ['TC-001', 'TC-002', 'TC-003', 'TC-004', 'TC-005']) {
      let w = env.ws.require(STORY, RUN_A);
      const c = w.cases.find((x) => x.localCaseId === id)!;
      if (c.state !== 'ReadyForApproval') { await env.ws.markReady(STORY, RUN_A, { actor: ACTOR, expectedRevision: w.revision, localCaseId: id, expectedCaseRevision: c.revision }); w = env.ws.require(STORY, RUN_A); }
      await env.ws.approveCase(STORY, RUN_A, { actor: ACTOR, expectedRevision: w.revision, localCaseId: id, expectedCaseRevision: c.revision, expectedContentHash: c.contentHash });
    }
    const planning = await addSuite(env, [CASE.second], { title: 'Planning suite resource', stages: ['execution-planning'] });
    await acceptAndSelect(env, planning.resourceId);
    const claude = scripted(outcome(plannerOutput()));
    const svc = new ExecutionPlanService(env.config, env.ws, new RegistryStore(env.config.artifactRoot), { run: claude.run, executable: 'unused' });
    const r = await svc.generate({ storyId: STORY, runId: RUN_A, environment: 'devtest', actor: ACTOR });
    const ctx = r.plan.resourceContext!;
    assert.equal(ctx.inherited, null);
    assert.deepEqual(ctx.additional!.resources.map((x) => [x.resourceId, x.source.kind]), [[planning.resourceId, 'ado-suite']]);
    assert.equal(r.plan.planner.inputs.supplementaryResourcesSha256, ctx.digest);
    const b = JSON.parse(block(claude.requests[0].prompt, 'SUPPLEMENTARY_RESOURCES')!.replace(/\\u003c/g, '<'));
    assert.ok(b.rules.includes(SUITE_PLANNING_RULE));
    assert.equal(claude.requests[0].toolProfile, 'none');
    const key = { storyId: STORY, runId: RUN_A, executionId: r.executionId };
    const view = svc.read(key);
    assert.deepEqual(view.approvals.records, [], 'nothing is approved by a resource');
    assert.ok(!JSON.stringify(view.plan.cases).includes('Filter by the synthetic category'), 'suite steps are not plan actions');
    const approved = await svc.approveCase({ ...key, actor: ACTOR, expectedPlanRevision: view.plan.revision, localCaseId: 'TC-001', expectedEntryHash: view.hashes['TC-001'].entryHash });
    const rec = approved.approvals.records.find((x) => x.localCaseId === 'TC-001' && x.state === 'active')!;
    assert.equal(rec.binding.resourceContextSha256, ctx.digest);
    // A later refresh of the suite resource never changes the plan or its approval.
    env.fake.items.get(CASE.second)!.fields['System.Title'] = 'Changed later';
    await env.svc.edit(STORY, { actor: AUTHOR, expectedRevision: rev(env), resourceId: planning.resourceId, expectedResourceRevision: 1, title: planning.title, stages: planning.stages, suite: await retrieved(env, [CASE.second]) });
    const later = svc.read(key);
    assert.deepEqual(later.plan.resourceContext, ctx);
    const entry = later.plan.cases.find((c) => c.localCaseId === 'TC-001')!;
    assert.equal(bindingMismatch(rec.binding, currentBinding(later.plan, entry, null)), null);
  });
});
