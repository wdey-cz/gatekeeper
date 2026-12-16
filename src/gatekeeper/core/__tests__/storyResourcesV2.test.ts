/**
 * GateKeeper V2 story resources (owner-approved 2026-12-12): the three resource types of the Generate & Plan screen.
 * Wiki pages (application knowledge, retrieved read-only), existing suites (test cases with steps, retrieved read-only) and
 * manual instructions, each with its own lifecycle checks, explicit selection per run, frozen snapshots and its own prompt
 * rules. Synthetic data and mocked Azure DevOps only.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { AdoClient } from '../../../utils/ado/adoClient';
import { TestManagementService } from '../../../utils/ado/testManagement';
import { FAKE_PAT } from '../../../utils/ado/__tests__/fakeAdo';
import { loadConfig, type GatekeeperConfig } from '../config';
import { generateForStory } from '../pipeline';
import { hashOf } from '../publish/store';
import { SuiteProvider } from '../resources/adoSuite';
import { DocumentSourceError, parseWikiReference, WikiProvider } from '../resources/externalDocument';
import { resolveReferenceResources, type ResolveDeps } from '../resources/library/resolve';
import { ReferenceLibraryService } from '../resources/library/store';
import { RUN_ONLY_NUMERIC_IDS_ALLOWED, RunOnlyResourceStore } from '../resources/runonly/store';
import {
  buildLibrarySnapshot, readRunSnapshot, resourcePromptBlock, SUITE_RESOURCE_RULES, V2_INSTRUCTION_RULES, V2_SUITE_RULES, V2_WIKI_RULES,
} from '../resources/snapshot';
import { validDesign, validReview } from './fixtures/design';
import { outcome, scripted as scriptedBase } from './fixtures/fakeClaude';
import { newRepo, PublishFake, STORY, type Json, adaptScript, runManifest, ROOT_OF, stageData } from './fixtures/publishFakes';
import { CASE, seedSuite, SUITE } from './fixtures/suites';
import { validAnalysis } from './fixtures/synthetic';
import { TEST_PLAN, TEST_TARGET, TEST_TARGET_ENV } from './fixtures/target';

/** Scripts are written in the order analysis (with Azure DevOps tools), design, review; the pipeline's fetch and plan sessions share the first outcome (see adaptLegacyScript). */
const scripted = (...o: Parameters<typeof scriptedBase>) => adaptScript(scriptedBase(...o));
const AUTHOR = 'qa.author';
const OTHER = 'someone.else';
const T0 = Date.parse('2026-12-12T10:00:00.000Z');
const real = loadConfig(TEST_TARGET_ENV, process.cwd());
const ALL = ['analysis', 'generation', 'review'] as const;
const WIKI_ID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const WIKI_NAME = 'ExampleProject.wiki';
const WIKI_URL = `https://dev.azure.com/${TEST_TARGET.organization}/${TEST_TARGET.project}/_wiki/wikis/${WIKI_NAME}/12/Patient-setup`;
const block = (prompt: string, label: string): Json | null => {
  const m = new RegExp(`<<<SM1_${label}_BEGIN>>>\\n([\\s\\S]*?)\\n<<<SM1_${label}_END>>>`).exec(prompt);
  return m ? JSON.parse(m[1]) : null;
};

/** Synthetic Azure DevOps Wiki REST: one wiki with two pages. Read-only (GET) is asserted on every request. */
class WikiFake {
  readonly pages = new Map<number, { id: number; path: string; content: string; eTag: string }>([
    [12, { id: 12, path: '/Guides/Patient setup', content: '# Patient setup\n\nCreate a synthetic member with an open care gap before testing the registry.\n\nThe registry hides members without a primary provider.', eTag: '"rev-1"' }],
    [13, { id: 13, path: '/Guides/Secret', content: 'Use password=Hunter2Hunter2 to sign in.', eTag: '"rev-1"' }],
  ]);
  readonly requests: URL[] = [];
  fetch = async (input: unknown, init?: RequestInit): Promise<Response> => {
    const u = new URL(String(input));
    this.requests.push(u);
    assert.equal(init?.method, 'GET', 'Wiki access is read-only');
    const p = decodeURIComponent(u.pathname);
    const body = (status: number, v: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json', ...headers } });
    let m: RegExpExecArray | null;
    if ((m = /^\/ExampleOrg\/ExampleProject\/_apis\/wiki\/wikis\/([^/]+)$/.exec(p))) return m[1] === WIKI_NAME || m[1] === WIKI_ID ? body(200, { id: WIKI_ID, name: WIKI_NAME, type: 'projectWiki' }) : body(404, { message: 'not found' });
    if ((m = /^\/ExampleOrg\/ExampleProject\/_apis\/wiki\/wikis\/([^/]+)\/pages\/(\d+)$/.exec(p))) {
      const pg = this.pages.get(Number(m[2]));
      return pg ? body(200, { id: pg.id, path: pg.path, content: pg.content, isParentPage: false }, { etag: pg.eTag }) : body(404, { message: 'not found' });
    }
    return body(404, { message: 'unexpected request' });
  };
}

function setup(o: { wikiProvider?: boolean } = {}) {
  const repo = newRepo();
  const config: GatekeeperConfig = {
    ...repo.config, skillPath: real.skillPath,
    generation: { ...repo.config.generation, generateSkillPath: real.generation.generateSkillPath, reviewSkillPath: real.generation.reviewSkillPath }, execution: real.execution,
  };
  const now = () => new Date(T0);
  const runOnly = new RunOnlyResourceStore(config, { now });
  const fake = new PublishFake();
  seedSuite(fake);
  fake.plan.id = TEST_TARGET.planId;
  for (const s of fake.suites) s.plan = { ...s.plan, id: TEST_TARGET.planId };
  const tm = { organization: TEST_TARGET.organization, project: TEST_TARGET.project, planId: TEST_TARGET.planId, expectedPlanName: TEST_TARGET.planName, pat: FAKE_PAT, allowWrites: false };
  const client = new AdoClient({ organization: TEST_TARGET.organization, project: TEST_TARGET.project, pat: FAKE_PAT }, { fetch: fake.fetch as typeof fetch, sleep: async () => {} });
  const suites = new SuiteProvider({ tm: new TestManagementService(client, tm), client, configured: tm, target: config.target, now });
  const wikiFake = new WikiFake();
  const wikiClient = new AdoClient({ organization: TEST_TARGET.organization, project: TEST_TARGET.project, pat: FAKE_PAT }, { fetch: wikiFake.fetch as typeof fetch, sleep: async () => {}, maxReadRetries: 0 });
  const wiki = new WikiProvider({ client: wikiClient, configured: { organization: TEST_TARGET.organization, project: TEST_TARGET.project }, target: config.target, now });
  const deps: ResolveDeps = {
    config, library: new ReferenceLibraryService(config, { now }), runOnly, now,
    suiteProvider: async () => suites, ...(o.wikiProvider === false ? {} : { wikiProvider: () => wiki }),
  };
  return { config, runOnly, fake, suites, wiki, wikiFake, deps };
}
type Env = ReturnType<typeof setup>;
const wikiOpts = { storyId: 0, allowTicketValues: RUN_ONLY_NUMERIC_IDS_ALLOWED, allowLarge: true }; // as the run-only routes do
const suiteOpts = { storyId: 0, allowTicketValues: false };

/** The Workspace's two steps for a Wiki page: preview (nothing stored), then save of exactly the previewed content. */
async function addWiki(e: Env, url = WIKI_URL): Promise<string> {
  const ref = parseWikiReference({ url }, e.config.target);
  const p = await e.wiki.retrieve(ref, wikiOpts);
  assert.equal(p.storable, true);
  const content = await e.wiki.retrieveForSave(ref, p.previewSha256!, wikiOpts);
  return (await e.runOnly.add(STORY, AUTHOR, { type: 'wiki', content, url })).id;
}
async function addSuite(e: Env, cases = [CASE.clean, CASE.second]): Promise<string> {
  const p = await e.suites.retrieve(SUITE, cases, suiteOpts);
  const content = await e.suites.retrieveForSave(SUITE, cases, p.retrievalSha256!, suiteOpts);
  return (await e.runOnly.add(STORY, AUTHOR, { type: 'ado-suite', content, title: 'Closest registry suite' })).id;
}
const addInstruction = async (e: Env, body = 'Focus on duplicate member identifiers and use synthetic members only.'): Promise<string> =>
  (await e.runOnly.add(STORY, AUTHOR, { type: 'instruction', title: 'QA focus', body })).id;
const ids = (r: { entries: Array<{ resourceId: string }> }): string[] => r.entries.map((x) => x.resourceId);

describe('V2 Wiki links: validation, retrieval and storage', () => {
  it('accepts only Wiki page links of the configured organization and project; anything else is refused before any request', () => {
    const t = setup().config.target;
    assert.deepEqual(parseWikiReference({ url: WIKI_URL }, t), { wiki: WIKI_NAME, page: { id: 12 } });
    assert.deepEqual(parseWikiReference({ url: `https://dev.azure.com/${t.organization}/${t.project}/_wiki/wikis/${WIKI_NAME}?pagePath=%2FGuides%2FPatient%20setup` }, t), { wiki: WIKI_NAME, page: { path: '/Guides/Patient setup' } });
    for (const bad of [
      'https://docs.example.com/wiki/page', // arbitrary host: never fetched
      'http://dev.azure.com/ExampleOrg/ExampleProject/_wiki/wikis/x/12', // not https
      'https://dev.azure.com/OtherOrg/ExampleProject/_wiki/wikis/x/12', // other organization
      'https://dev.azure.com/ExampleOrg/OtherProject/_wiki/wikis/x/12', // other project
      'https://dev.azure.com/ExampleOrg/ExampleProject/_workitems/edit/12', // not a Wiki page
      'https://user:pw@dev.azure.com/ExampleOrg/ExampleProject/_wiki/wikis/x/12', // credentials
      'not a url',
    ]) assert.throws(() => parseWikiReference({ url: bad }, t), DocumentSourceError, bad);
  });

  it('retrieves the page read-only, keeps title, link, page identity, version and hash, and needs acceptance before use', async () => {
    const e = setup();
    const id = await addWiki(e);
    assert.ok(e.wikiFake.requests.every((u) => u.hostname === 'dev.azure.com' && u.pathname.includes('/_apis/wiki/')), 'only the Wiki REST API is read; the link itself is never fetched');
    const v = e.runOnly.view(STORY, AUTHOR).resources.find((r) => r.id === id)!;
    assert.equal(v.type, 'wiki');
    assert.equal(v.status, 'pending');
    assert.equal(v.name, 'Patient setup');
    assert.equal(v.detail.wikiName, WIKI_NAME);
    assert.equal(v.detail.pageId, 12);
    assert.equal(v.detail.version, 'rev-1');
    assert.equal(v.detail.url, WIKI_URL);
    assert.match(String(v.detail.contentKey), /^[0-9a-f]{64}$/);
    assert.match(String(v.detail.text), /open care gap/);
    assert.deepEqual(ids(await resolveReferenceResources(e.deps, STORY, [...ALL], { library: false, runOnly: [id] })), [], 'pending: not used');
    await e.runOnly.accept(STORY, OTHER, id);
    assert.deepEqual(ids(await resolveReferenceResources(e.deps, STORY, [...ALL], { library: false, runOnly: [id] })), [id]);
    await assert.rejects(addWiki(e), /already attached/, 'the same page twice is refused');
  });

  it('refuses a page that fails the content checks, and content that changed after the preview', async () => {
    const e = setup();
    const secret = await e.wiki.retrieve({ wiki: WIKI_NAME, page: { id: 13 } }, wikiOpts);
    assert.equal(secret.storable, false);
    assert.equal(secret.text, null, 'withheld content is never shown');
    const ref = parseWikiReference({ url: WIKI_URL }, e.config.target);
    const p = await e.wiki.retrieve(ref, wikiOpts);
    e.wikiFake.pages.get(12)!.content += '\n\nEdited after the preview.';
    await assert.rejects(e.wiki.retrieveForSave(ref, p.previewSha256!, wikiOpts), (x: unknown) => x instanceof DocumentSourceError && x.code === 'changed');
    assert.deepEqual(e.runOnly.view(STORY, AUTHOR).resources, [], 'nothing was stored');
  });
});

describe('V2 existing suites: test cases with steps and expected results', () => {
  it('stores the suite with its cases, steps and expected results, and keeps the suite-to-case relationship', async () => {
    const e = setup();
    const id = await addSuite(e);
    const v = e.runOnly.view(STORY, AUTHOR).resources.find((r) => r.id === id)!;
    assert.equal(v.type, 'ado-suite');
    assert.equal(v.detail.suiteId, SUITE);
    assert.equal(v.detail.planId, TEST_TARGET.planId);
    assert.deepEqual(v.detail.caseIds, [CASE.clean, CASE.second]);
    await e.runOnly.accept(STORY, OTHER, id);
    const r = await resolveReferenceResources(e.deps, STORY, [...ALL], { library: false, runOnly: [id] });
    const entry = r.entries[0];
    assert.equal(entry.source.kind, 'ado-suite');
    assert.ok(entry.source.kind === 'ado-suite' && entry.source.suiteId === SUITE && entry.source.cases.map((c) => c.testCaseId).join() === `${CASE.clean},${CASE.second}`);
    assert.match(entry.text, /Expected/i, 'expected results are part of the frozen text');
  });

  it('reports an incomplete retrieval by case and never stores it as complete', async () => {
    const e = setup();
    const p = await e.suites.retrieve(SUITE, [CASE.clean, CASE.shared], suiteOpts);
    assert.equal(p.storable, false);
    assert.equal(p.retrievalSha256, null);
    assert.match(JSON.stringify(p.problems), new RegExp(String(CASE.shared)), 'the unavailable case is named');
    await assert.rejects(e.suites.retrieveForSave(SUITE, [CASE.clean, CASE.shared], 'a'.repeat(64), suiteOpts));
    assert.deepEqual(e.runOnly.view(STORY, AUTHOR).resources, []);
  });
});

describe('V2 manual instructions and review', () => {
  it('stores an instruction pending, and acceptance or rejection is recorded and decides use', async () => {
    const e = setup();
    const a = await addInstruction(e);
    const b = await addInstruction(e, 'Exclude billing scenarios from this story.');
    await e.runOnly.accept(STORY, OTHER, a);
    await e.runOnly.reject(STORY, OTHER, b);
    const view = e.runOnly.view(STORY, AUTHOR).resources;
    assert.deepEqual(view.map((r) => [r.id, r.status, r.reviewedBy]), [[a, 'accepted', OTHER], [b, 'rejected', OTHER]]);
    const r = await resolveReferenceResources(e.deps, STORY, [...ALL], { library: false, runOnly: [a, b] });
    assert.deepEqual(ids(r), [a]);
    assert.match(r.excluded.find((x) => x.resourceId === b)!.reason, /Rejected/);
  });
});

describe('V2 explicit selection, snapshots and integrity', () => {
  it('uses only the selected resources; unselected ones are not part of the run, and an unusable selection is reported', async () => {
    const e = setup();
    const wiki = await addWiki(e);
    const suite = await addSuite(e);
    const ins = await addInstruction(e);
    const other = await addInstruction(e, 'An accepted instruction that nobody selected.');
    for (const id of [wiki, suite, ins, other]) await e.runOnly.accept(STORY, OTHER, id);
    await e.runOnly.retire(STORY, OTHER, other);
    const r = await resolveReferenceResources(e.deps, STORY, [...ALL], { library: false, runOnly: [wiki, ins] });
    assert.deepEqual(ids(r).sort(), [ins, wiki].sort());
    assert.deepEqual(r.excluded, [], 'the unselected suite is neither used nor listed');
    const retired = await resolveReferenceResources(e.deps, STORY, [...ALL], { library: false, runOnly: [other] });
    assert.deepEqual(ids(retired), []);
    assert.match(retired.excluded[0].reason, /retired, deleted or does not exist/);
    assert.equal((await resolveReferenceResources(e.deps, STORY, [...ALL], { library: false, runOnly: true })).entries.length, 3, 'true keeps the earlier meaning: every accepted resource');
  });

  it('freezes the selected content with source identity and hashes; the snapshot verifies and later changes never alter it', async () => {
    const e = setup();
    const wiki = await addWiki(e);
    await e.runOnly.accept(STORY, OTHER, wiki);
    const r = await resolveReferenceResources(e.deps, STORY, [...ALL], { library: false, runOnly: [wiki] });
    const snap = buildLibrarySnapshot(e.config.project, STORY, '20261212T100000Z-aaaaaa', '2026-12-12T10:00:00.000Z', [...ALL], r)!;
    assert.equal(snap.digest, hashOf(snap.resources));
    const entry = snap.resources[0];
    assert.equal(entry.scope, 'run-only');
    assert.equal(entry.review.binding.contentSha256, entry.contentSha256);
    assert.ok(entry.source.kind === 'external-document' && entry.source.source.kind === 'ado-wiki' && entry.source.source.pageId === 12 && entry.source.source.version === 'rev-1');
    const frozen = JSON.stringify(snap);
    e.wikiFake.pages.get(12)!.content += '\n\nA later edit.';
    await e.runOnly.retire(STORY, OTHER, wiki);
    assert.equal(JSON.stringify(snap), frozen);
  });

  it('a Wiki page that changed in Azure DevOps, or cannot be re-checked, is excluded and never substituted', async () => {
    const e = setup();
    const wiki = await addWiki(e);
    await e.runOnly.accept(STORY, OTHER, wiki);
    e.wikiFake.pages.get(12)!.content += '\n\nChanged after acceptance.';
    const changed = await resolveReferenceResources(e.deps, STORY, [...ALL], { library: false, runOnly: [wiki] });
    assert.deepEqual(ids(changed), []);
    assert.match(changed.excluded[0].reason, /changed in Azure DevOps after it was accepted/);
    const offline = setup({ wikiProvider: false });
    const w2 = await addWiki(offline);
    await offline.runOnly.accept(STORY, OTHER, w2);
    const r2 = await resolveReferenceResources(offline.deps, STORY, [...ALL], { library: false, runOnly: [w2] });
    assert.deepEqual(ids(r2), []);
    assert.match(r2.excluded[0].reason, /could not be re-checked/);
  });
});

describe('V2 resource types reach generation with their own purpose', () => {
  it('each type gets its own rules; prompts without V2 resources are unchanged', async () => {
    const e = setup();
    const wiki = await addWiki(e);
    const suite = await addSuite(e);
    const ins = await addInstruction(e);
    for (const id of [wiki, suite, ins]) await e.runOnly.accept(STORY, OTHER, id);
    const all = await resolveReferenceResources(e.deps, STORY, [...ALL], { library: false, runOnly: [wiki, suite, ins] });
    const rules = (entries: typeof all.entries): string[] => JSON.parse(/<<<SM1_SUPPLEMENTARY_RESOURCES_BEGIN>>>\n([\s\S]*?)\n<<<SM1_SUPPLEMENTARY_RESOURCES_END>>>/.exec(resourcePromptBlock(entries).join('\n'))![1]).rules;
    const has = (list: string[], set: readonly string[]): boolean => set.every((x) => list.includes(x));
    const onlyWiki = rules(all.entries.filter((x) => x.resourceId === wiki));
    assert.ok(has(onlyWiki, V2_WIKI_RULES) && !has(onlyWiki, V2_SUITE_RULES) && !has(onlyWiki, V2_INSTRUCTION_RULES), 'a Wiki page is application knowledge, not test cases');
    const onlySuite = rules(all.entries.filter((x) => x.resourceId === suite));
    assert.ok(has(onlySuite, V2_SUITE_RULES) && has(onlySuite, SUITE_RESOURCE_RULES.slice(0, 2)) && !has(onlySuite, V2_WIKI_RULES), 'a suite is reusable test knowledge and never existing coverage');
    const onlyIns = rules(all.entries.filter((x) => x.resourceId === ins));
    assert.ok(has(onlyIns, V2_INSTRUCTION_RULES) && !has(onlyIns, V2_SUITE_RULES));
    // V1 per-story entries (no scope) keep their historical rules exactly.
    const v1 = all.entries.filter((x) => x.resourceId === suite).map(({ scope: _s, ...rest }) => rest);
    assert.ok(!has(rules(v1), V2_SUITE_RULES));
  });

  it('generation receives the selected Wiki, suite and instruction, and cannot turn a suite case into existing coverage', async () => {
    const e = setup();
    const wiki = await addWiki(e);
    const suite = await addSuite(e);
    const ins = await addInstruction(e);
    const unselected = await addInstruction(e, 'Unselected guidance that must not reach any session.');
    for (const id of [wiki, suite, ins, unselected]) await e.runOnly.accept(STORY, OTHER, id);
    const libraryResources = await resolveReferenceResources(e.deps, STORY, [...ALL], { library: false, runOnly: [wiki, suite, ins] });
    // A first design that claims to extend a case from the suite resource: the backend refuses it (a suite case is not
    // backend-verified existing coverage), so the run repairs instead of reusing it.
    const reuse = validDesign();
    (reuse.testCases as Json[]).find((c) => c.disposition === 'extend')!.existingTestCaseIds = [CASE.clean];
    const s = scripted(outcome(validAnalysis(), { ado: true }), outcome(reuse), outcome(validDesign()), outcome(validReview()));
    const r = await generateForStory({ storyId: STORY, source: 'id', project: TEST_TARGET.project }, e.config, 'generate', { run: s.run, executable: 'unused', plan: TEST_PLAN, libraryResources });
    assert.equal(s.requests.length, 4, 'analysis, generation, repair, review');
    for (const q of s.requests) assert.ok(!q.prompt.includes('must not reach any session'));
    const g = block(s.requests[1].prompt, 'SUPPLEMENTARY_RESOURCES')!;
    const byId = (id: string) => g.resources.find((x: Json) => x.resourceId === id);
    assert.equal(byId(wiki).type, 'external-document');
    assert.match(byId(wiki).source, /Azure DevOps Wiki .* page \/Guides\/Patient setup/);
    assert.equal(byId(suite).type, 'ado-suite');
    assert.match(byId(suite).source, new RegExp(`test suite ${SUITE}.*${CASE.clean}`));
    assert.equal(byId(ins).type, 'manual-instruction');
    assert.ok(V2_WIKI_RULES.every((x) => g.rules.includes(x)) && V2_SUITE_RULES.every((x) => g.rules.includes(x)) && V2_INSTRUCTION_RULES.every((x) => g.rules.includes(x)));
    assert.deepEqual(block(s.requests[3].prompt, 'SUPPLEMENTARY_RESOURCES'), g, 'the independent review sees the same evidence');
    const manifest = runManifest(ROOT_OF(r.artifactDir!), STORY, path.basename(r.artifactDir!));
    const snap = readRunSnapshot(e.config.artifactRoot, STORY, path.basename(r.artifactDir!));
    assert.equal(snap.problem, null);
    assert.deepEqual(snap.snapshot!.resources.map((x) => x.resourceId).sort(), [ins, suite, wiki].sort());
  });
});

describe('V2 story resources: numeric test identifiers, protections kept, available on add (owner decision 2026-12-12)', () => {
  it('a Wiki page with six-or-more-digit test identifiers is retrieved, stored whole and reaches the run unchanged', async () => {
    const e = setup();
    assert.equal(e.config.generation.allowTicketValues, false, 'the setting stays off');
    e.wikiFake.pages.get(12)!.content = '# Test data\n\nUse member 45012378 and appointment 9988776655 for the registry checks.';
    const id = await addWiki(e);
    const v = e.runOnly.view(STORY, AUTHOR).resources.find((r) => r.id === id)!;
    assert.match(String(v.detail.text), /member 45012378 and appointment 9988776655/, 'the original text is kept, no placeholder');
    await e.runOnly.accept(STORY, OTHER, id);
    const r = await resolveReferenceResources(e.deps, STORY, [...ALL], { library: false, runOnly: [id] });
    assert.deepEqual(ids(r), [id]);
    assert.match(r.entries[0].text, /45012378.*9988776655/s);
    assert.match(resourcePromptBlock(r.entries).join('\n'), /45012378/, 'the identifiers reach the generation context');
  });

  it('a manual instruction with numeric test identifiers is stored and used; credentials and personal data are still refused', async () => {
    const e = setup();
    const ok = (await e.runOnly.add(STORY, AUTHOR, { type: 'instruction', title: 'Use visit 7001234', body: 'Use the existing appointment 1234567890 and member 450123.' }, { available: true })).id;
    const r = await resolveReferenceResources(e.deps, STORY, [...ALL], { library: false, runOnly: [ok] });
    assert.equal(r.entries[0].text, 'Use the existing appointment 1234567890 and member 450123.');
    for (const body of ['Sign in with password=Hunter2Hunter2.', 'Mail the results to jane.doe@example.com.', 'The member SSN is 123-45-6789.', 'Call 555-123-4567 for access.']) {
      await assert.rejects(e.runOnly.add(STORY, AUTHOR, { type: 'instruction', title: 'Bad', body }, { available: true }), /credential|e-mail|SSN|phone/, body);
    }
    const secret = await e.wiki.retrieve({ wiki: WIKI_NAME, page: { id: 13 } }, wikiOpts);
    assert.equal(secret.storable, false, 'a Wiki page with a credential is still refused');
    await assert.rejects(e.runOnly.add(STORY, AUTHOR, { type: 'instruction', title: 'Bad', body: 'password=Hunter2Hunter2' }), (x: unknown) => !String((x as Error).message).includes('Hunter2'), 'refusals never repeat the value');
    const audit = readFileSync(path.join(e.config.artifactRoot, String(STORY), 'run-only-resources', 'audit.jsonl'), 'utf8');
    assert.ok(!audit.includes('1234567890') && !audit.includes('Hunter2'), 'the audit holds hashes and IDs only, never content');
  });

  it('the project library and suites keep numeric identifiers too (no numeric rule anywhere)', async () => {
    const e = setup();
    const lib = await e.deps.library.addInstruction({ actor: AUTHOR, expectedRevision: 0, title: 'Library rule', body: 'Use member 45012378 for the check' });
    assert.ok(lib.entryId);
    const p = await e.suites.retrieve(SUITE, [CASE.identifier], suiteOpts);
    assert.equal(p.storable, true);
    assert.match(p.text ?? '', /visit 1234567/);
  });

  it('identifiers reach generation, survive validation and repair, and stay in the stored cases', async () => {
    const e = setup();
    e.wikiFake.pages.get(12)!.content = '# Test data\n\nUse patient MRN 450123 with appointment 1234567890.';
    const wiki = await addWiki(e);
    await e.runOnly.accept(STORY, OTHER, wiki);
    const libraryResources = await resolveReferenceResources(e.deps, STORY, [...ALL], { library: false, runOnly: [wiki] });
    const withIds = () => {
      const d = validDesign();
      const c = (d.testCases as Json[]).find((x) => x.disposition === 'new')!;
      c.steps[0].action = 'Open appointment 1234567890 for patient MRN 450123';
      c.steps[0].expectedResult = 'Appointment 1234567890 is shown for MRN 450123.';
      c.testData = [{ name: 'Appointment', description: 'From the Wiki page', value: '1234567890', source: 'synthetic', sensitive: false }];
      return d;
    };
    // The first design has an unrelated error (an unknown existing case), so the run repairs; the identifiers are not the issue.
    const first = withIds();
    (first.testCases as Json[]).find((x) => x.disposition === 'extend')!.existingTestCaseIds = [987654];
    const s = scripted(outcome(validAnalysis(), { ado: true }), outcome(first), outcome(withIds()), outcome(validReview()));
    const r = await generateForStory({ storyId: STORY, source: 'id', project: TEST_TARGET.project }, e.config, 'generate', { run: s.run, executable: 'unused', plan: TEST_PLAN, libraryResources });
    assert.equal(e.config.generation.allowTicketValues, false, 'the setting is off');
    assert.equal(s.requests.length, 4, 'analysis, generation, one repair, review');
    assert.match(block(s.requests[1].prompt, 'SUPPLEMENTARY_RESOURCES')!.resources[0].text, /MRN 450123 with appointment 1234567890/, 'unchanged in the generation context');
    assert.match(s.requests[1].appendSystemPrompt ?? '', /keep their exact values and never replace them with placeholders/);
    const repair = s.requests[2].prompt;
    assert.match(repair, /987654/, 'the repair is about the real problem');
    assert.doesNotMatch(repair, /record identifier/i, 'repair never asks to remove identifiers');
    const stored = stageData(r.artifactDir!, 'test_generation').design;
    const text = JSON.stringify(stored);
    assert.match(text, /Open appointment 1234567890 for patient MRN 450123/);
    assert.match(text, /Appointment 1234567890 is shown for MRN 450123/);
  });

  it('available on add: usable at once, recorded as added and accepted by the same person, with hashes in the audit', async () => {
    const e = setup();
    const id = (await e.runOnly.add(STORY, AUTHOR, { type: 'instruction', title: 'QA focus', body: 'Focus on negative scenarios.' }, { available: true })).id;
    const v = e.runOnly.view(STORY, AUTHOR).resources[0];
    assert.deepEqual([v.status, v.submittedBy, v.reviewedBy, v.reviewedAt === v.submittedAt], ['accepted', AUTHOR, AUTHOR, true]);
    const audit = readFileSync(path.join(e.config.artifactRoot, String(STORY), 'run-only-resources', 'audit.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual([audit.length, audit[0].action, audit[0].details.availableOnAdd], [1, 'add', true]);
    const r = await resolveReferenceResources(e.deps, STORY, [...ALL], { library: false, runOnly: [id] });
    const snap = buildLibrarySnapshot(e.config.project, STORY, '20261212T110000Z-bbbbbb', '2026-12-12T11:00:00.000Z', [...ALL], r)!;
    assert.deepEqual(snap.resources.map((x) => [x.resourceId, x.review.by, x.contentSha256 === audit[0].details.contentSha256]), [[id, AUTHOR, true]]);
    const revised = await e.runOnly.revise(STORY, AUTHOR, id, { type: 'instruction', title: 'QA focus', body: 'Focus on boundary scenarios.' }, { available: true });
    assert.equal(e.runOnly.view(STORY, AUTHOR).resources[0].status, 'accepted');
    assert.equal(revised.revision, 2);
    assert.equal(snap.resources[0].text, 'Focus on negative scenarios.', 'the earlier snapshot is unchanged');
    const pending = (await e.runOnly.add(STORY, AUTHOR, { type: 'instruction', title: 'Default', body: 'Without the option a resource still starts pending.' })).id;
    assert.equal(e.runOnly.view(STORY, AUTHOR).resources.find((x) => x.id === pending)!.status, 'pending');
  });
});
