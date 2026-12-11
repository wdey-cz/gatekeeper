// Milestone R.8C: cross-resource integration qualification. All implemented resource sources in one story:
// manual instructions, registered project knowledge, an existing ADO test suite, uploaded TXT, Markdown, PDF, DOCX
// and XLSX files, and an Azure DevOps Wiki page. Shared lifecycle, stage applicability, limits, deterministic
// snapshots, shared generation / repair / review evidence, execution planning and resource-bound approvals.
// Synthetic content, the fake Azure DevOps REST layer behind the real AdoClient, temporary artifact roots and
// scripted fake Claude sessions only. Per-type behaviour stays in resources*.test.ts; this file covers coexistence.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { AdoClient } from '../../../utils/ado/adoClient';
import { TestManagementService } from '../../../utils/ado/testManagement';
import { FAKE_PAT } from '../../../utils/ado/__tests__/fakeAdo';
import { loadConfig, type GatekeeperConfig } from '../config';
import { bindingMismatch, currentBinding } from '../execution/derive';
import { ExecutionPlanService } from '../execution/service';
import { generateForStory } from '../pipeline';
import { RegistryStore } from '../publish/registry';
import { WorkspaceService } from '../publish/workspace';
import { SuiteProvider } from '../resources/adoSuite';
import { previewUpload, uploadForSave, WikiProvider } from '../resources/externalDocument';
import type { ExternalDocumentContent } from '../resources/schema';
import { ResourceError, ResourceService } from '../resources/service';
import {
  buildRunSnapshot, DOCUMENT_PLANNING_RULE, DOCUMENT_RESOURCE_RULES, manifestResources, readRunSnapshot, SNAPSHOT_FILE, SUITE_PLANNING_RULE, SUITE_RESOURCE_RULES,
} from '../resources/snapshot';
import { docx, para, pdf, seedWiki, SYNTHETIC_WIKI, xlsx } from './fixtures/documents';
import { validDesign, validReview } from './fixtures/design';
import { executionDesign, plannerOutput } from './fixtures/execution';
import { outcome, scripted } from './fixtures/fakeClaude';
import { ACTOR, newRepo, PublishFake, RUN_A, sha, STORY, writeRun, type Json } from './fixtures/publishFakes';
import { CASE, seedSuite, SUITE } from './fixtures/suites';
import { validAnalysis } from './fixtures/synthetic';
import { TEST_PLAN, TEST_TARGET, TEST_TARGET_ENV } from './fixtures/target';

const AUTHOR = 'qa.author';
const NOW = '2026-12-09T10:00:00.000Z';
const real = loadConfig(TEST_TARGET_ENV, process.cwd());
const DESIGN = ['generation', 'review'];

function setup() {
  const repo = newRepo({ SM1_AUTHORIZED_REVIEWERS: `${ACTOR},${AUTHOR}` });
  const config: GatekeeperConfig = {
    ...repo.config, skillPath: real.skillPath,
    generation: { ...repo.config.generation, generateSkillPath: real.generation.generateSkillPath, reviewSkillPath: real.generation.reviewSkillPath }, execution: real.execution,
  };
  // One fake Azure DevOps behind the real client: the synthetic suite of the target's plan and one Wiki page.
  const fake = new PublishFake();
  seedSuite(fake);
  fake.plan.id = TEST_TARGET.planId;
  for (const s of fake.suites) s.plan = { ...s.plan, id: TEST_TARGET.planId };
  const pages = seedWiki(fake);
  const tmConfig = { organization: TEST_TARGET.organization, project: TEST_TARGET.project, planId: TEST_TARGET.planId, expectedPlanName: TEST_TARGET.planName, pat: FAKE_PAT, allowWrites: false };
  const client = new AdoClient({ organization: TEST_TARGET.organization, project: TEST_TARGET.project, pat: FAKE_PAT }, { fetch: fake.fetch as typeof fetch, sleep: async () => {} });
  const now = () => new Date(NOW);
  const suites = new SuiteProvider({ tm: new TestManagementService(client, tmConfig), client, configured: tmConfig, target: config.target, now });
  const wiki = new WikiProvider({ client, configured: { organization: TEST_TARGET.organization, project: TEST_TARGET.project }, target: config.target, now });
  const ws = new WorkspaceService(config);
  const svc = new ResourceService(config, { authorize: (a, w, o) => ws.authorize(a, w, o) });
  return { config, fake, pages, suites, wiki, ws, svc };
}
type Env = ReturnType<typeof setup>;
const rev = (env: Env) => env.svc.view(STORY).revision;
const opts = (env: Env) => ({ storyId: STORY, allowTicketValues: env.config.generation.allowTicketValues, now: () => new Date(NOW) });
const entryOf = (env: Env, id: string) => env.svc.view(STORY).resources.find((r) => r.resourceId === id)!;
async function accept(env: Env, id: string): Promise<void> {
  const e = entryOf(env, id);
  await env.svc.accept(STORY, { actor: ACTOR, expectedRevision: rev(env), resourceId: id, expectedResourceRevision: e.currentRevision, expectedContentSha256: e.contentSha256 });
}
async function acceptAndSelect(env: Env, id: string): Promise<void> {
  await accept(env, id);
  await env.svc.select(STORY, { actor: ACTOR, expectedRevision: rev(env), resourceId: id });
}
async function upload(env: Env, name: string, bytes: Buffer): Promise<ExternalDocumentContent> {
  const p = await previewUpload(name, bytes, opts(env));
  assert.ok(p.storable, `${name}: ${JSON.stringify(p.problems)}`);
  return uploadForSave(name, bytes, p.previewSha256!, opts(env));
}
async function wikiPage(env: Env): Promise<ExternalDocumentContent> {
  const ref = { wiki: SYNTHETIC_WIKI.name, page: { id: 12 } };
  const p = await env.wiki.retrieve(ref, opts(env));
  assert.ok(p.storable);
  return env.wiki.retrieveForSave(ref, p.previewSha256!, opts(env));
}
const block = (prompt: string, label: string): Json | null => {
  const m = new RegExp(`<<<SM1_${label}_BEGIN>>>\\n([\\s\\S]*?)\\n<<<SM1_${label}_END>>>`).exec(prompt);
  return m ? JSON.parse(m[1]) : null;
};

interface Mixed { ids: Record<string, string>; analysis: string[]; design: string[]; planning: string[]; excluded: string[] }
/** Adds one resource of every implemented source, accepted and selected for representative stage combinations. */
async function mixedCollection(env: Env): Promise<Mixed> {
  const add = async (key: string, title: string, stages: string[], body: Record<string, unknown>) => {
    const e = await env.svc.add(STORY, { actor: AUTHOR, expectedRevision: rev(env), title, stages, ...body } as Parameters<ResourceService['add']>[1]);
    ids[key] = e.resourceId;
    return e.resourceId;
  };
  const ids: Record<string, string> = {};
  const knowledge = env.svc.view(STORY).availableKnowledge.find((k) => !k.builtInStages.includes('analysis'));
  assert.ok(knowledge, 'a registered knowledge file that is not built in for analysis');
  const sp = await env.suites.retrieve(SUITE, [CASE.clean], { storyId: STORY, allowTicketValues: false });
  const suite = await env.suites.retrieveForSave(SUITE, [CASE.clean], sp.retrievalSha256!, { storyId: STORY, allowTicketValues: false });
  await add('manual', 'Synthetic manual note', ['analysis', ...DESIGN], { type: 'manual-instruction', text: 'Synthetic note: the widget catalogue lists widgets by category.' });
  await add('knowledge', 'Synthetic knowledge reference', ['analysis'], { type: 'project-knowledge', knowledgePath: knowledge!.path });
  await add('suite', 'Synthetic research suite', [...DESIGN, 'execution-planning'], { type: 'ado-suite', suite });
  await add('txt', 'Synthetic text notes', ['analysis'], { type: 'external-document', document: await upload(env, 'notes.txt', Buffer.from('Synthetic text: an empty catalogue shows a placeholder.\n')) });
  await add('md', 'Synthetic markdown guide', DESIGN, { type: 'external-document', document: await upload(env, 'guide.md', Buffer.from('# Synthetic guide\n\nFilter widgets by category.\n')) });
  await add('pdf', 'Synthetic PDF procedure', DESIGN, { type: 'external-document', document: await upload(env, 'procedure.pdf', pdf(['Synthetic procedure page one', 'Synthetic procedure page two'])) });
  await add('docx', 'Synthetic Word notes', DESIGN, { type: 'external-document', document: await upload(env, 'notes.docx', docx(para('Synthetic Word heading', 'Heading1') + para('Synthetic Word paragraph about sorting.'))) });
  await add('xlsx', 'Synthetic workbook', ['execution-planning'], { type: 'external-document', document: await upload(env, 'data.xlsx', xlsx([{ name: 'Widgets', rows: '<row r="1"><c r="A1" t="inlineStr"><is><t>Synthetic widget</t></is></c><c r="B1"><v>3</v></c></row>' }])) });
  await add('wiki', 'Synthetic Wiki page', ['analysis', ...DESIGN], { type: 'external-document', document: await wikiPage(env) });
  for (const k of Object.keys(ids)) await acceptAndSelect(env, ids[k]);
  // Excluded on purpose: a draft, a rejected resource and an accepted but unselected one.
  const draft = await add('draft', 'Synthetic draft', ['analysis', ...DESIGN, 'execution-planning'], { type: 'manual-instruction', text: 'Synthetic draft text.' });
  const rejected = await add('rejected', 'Synthetic rejected', ['analysis', ...DESIGN, 'execution-planning'], { type: 'external-document', document: await upload(env, 'rejected.md', Buffer.from('Synthetic rejected text.\n')) });
  await env.svc.reject(STORY, { actor: ACTOR, expectedRevision: rev(env), resourceId: rejected, expectedResourceRevision: 1, reason: 'Not relevant to this story.' });
  const unselected = await add('unselected', 'Synthetic unselected', ['analysis', ...DESIGN, 'execution-planning'], { type: 'external-document', document: await upload(env, 'unselected.txt', Buffer.from('Synthetic unselected text.\n')) });
  await accept(env, unselected);
  const sorted = (keys: string[]) => keys.map((k) => ids[k]).sort((a, b) => a.localeCompare(b));
  return {
    ids, excluded: [draft, rejected, unselected],
    analysis: sorted(['manual', 'knowledge', 'txt', 'wiki']),
    design: sorted(['manual', 'suite', 'md', 'pdf', 'docx', 'wiki']),
    planning: sorted(['suite', 'xlsx']),
  };
}

describe('R.8C cross-resource integration qualification', () => {
  it('all implemented resource sources coexist: stages, exclusions, attribution, ordering, rules and the shared design evidence', async () => {
    const env = setup();
    const m = await mixedCollection(env);
    const view = env.svc.view(STORY);
    assert.deepEqual(new Set(view.resources.map((r) => r.type)), new Set(['manual-instruction', 'project-knowledge', 'ado-suite', 'external-document']));
    const formats = view.resources.filter((r) => r.content?.type === 'external-document' && r.selected).map((r) => (r.content as Json).document.format).sort();
    assert.deepEqual(formats, ['docx', 'markdown', 'markdown', 'pdf', 'txt', 'xlsx'], 'every approved format, plus the Wiki page (Markdown)');
    assert.deepEqual([view.stageTotals.analysis.selected, view.stageTotals.generation.selected, view.stageTotals.review.selected, view.stageTotals['execution-planning'].selected], [4, 6, 6, 2]);
    for (const s of ['analysis', 'generation', 'review', 'execution-planning'] as const) assert.ok(view.stageTotals[s].chars <= view.limits.maxStageChars, `${s} within the stage budget`);
    // Built-in knowledge is never duplicated by a reference, whatever else is in the collection.
    const builtIn = view.availableKnowledge.find((k) => k.builtInStages.includes('analysis'))!;
    await assert.rejects(env.svc.add(STORY, { actor: AUTHOR, expectedRevision: rev(env), type: 'project-knowledge', title: 'Duplicate', stages: ['analysis'], knowledgePath: builtIn.path }), /already built in/);

    // The first design claims an unknown existing case, so the bounded repair runs.
    const bad = validDesign();
    (bad.testCases as Json[]).find((c) => c.disposition === 'extend')!.existingTestCaseIds = [987654];
    const s = scripted(outcome(validAnalysis(), { ado: true }), outcome(bad), outcome(validDesign()), outcome(validReview()));
    const before = env.fake.requests.length;
    const r = await generateForStory({ storyId: STORY, source: 'id', project: TEST_TARGET.project }, env.config, 'generate', { run: s.run, executable: 'unused', plan: TEST_PLAN });
    assert.equal(env.fake.requests.length, before, 'no provider is contacted during a run');
    assert.equal(s.requests.length, 4, 'analysis, generation, one bounded repair, independent review');
    const [ana, gen, repair, review] = s.requests;
    assert.deepEqual(s.requests.map((q) => q.toolProfile), ['ado-read', 'none', 'none', 'none'], 'resources never change tools');
    const a = block(ana.prompt, 'SUPPLEMENTARY_RESOURCES')!;
    const g = block(gen.prompt, 'SUPPLEMENTARY_RESOURCES')!;
    assert.deepEqual(a.resources.map((x: Json) => x.resourceId), m.analysis, 'analysis: only its applicable resources, in resource-ID order');
    assert.deepEqual(g.resources.map((x: Json) => x.resourceId), m.design, 'design: only its applicable resources, in resource-ID order');
    assert.deepEqual(block(repair.prompt, 'SUPPLEMENTARY_RESOURCES'), g, 'repair uses the same evidence');
    assert.deepEqual(block(review.prompt, 'SUPPLEMENTARY_RESOURCES'), g, 'the independent review uses the same evidence');
    for (const x of m.excluded) assert.ok(!ana.prompt.includes(x) && !gen.prompt.includes(x), `${x} (draft, rejected or unselected) is excluded`);
    assert.ok(!gen.prompt.includes(m.ids.xlsx) && !gen.prompt.includes(m.ids.knowledge) && !gen.prompt.includes(m.ids.txt), 'stage applicability is enforced');
    // Source attribution per type, and type rules only where an entry of that type is present.
    const src = (b: Json, key: string) => b.resources.find((x: Json) => x.resourceId === m.ids[key]).source as string;
    assert.equal(src(a, 'manual'), 'manual instruction');
    assert.match(src(a, 'knowledge'), /^project knowledge file knowledge\//);
    assert.match(src(a, 'txt'), /^external document \(txt\) from uploaded file notes\.txt \(SHA-256 [0-9a-f]{12}…\)/);
    assert.match(src(a, 'wiki'), /^external document \(markdown\) from Azure DevOps Wiki ExampleProject\.wiki page \/Guides\/Widget catalogue \(page 12\)/);
    assert.match(src(g, 'suite'), /^existing Azure DevOps test suite \d+ \(test plan \d+\), test cases \d+ rev \d+/);
    for (const [k, f] of [['md', 'markdown'], ['pdf', 'pdf'], ['docx', 'docx']]) assert.match(src(g, k), new RegExp(`^external document \\(${f}\\) from uploaded file`));
    assert.ok(g.rules.includes(SUITE_RESOURCE_RULES[0]) && g.rules.includes(DOCUMENT_RESOURCE_RULES[0]));
    assert.ok(a.rules.includes(DOCUMENT_RESOURCE_RULES[0]) && !a.rules.includes(SUITE_RESOURCE_RULES[0]), 'suite rules only where a suite entry is present');
    assert.ok(g.resources.every((x: Json) => x.acceptedBy === 'an authorized reviewer'), 'reviewer identities never reach a prompt');

    // The run's frozen snapshot is deterministic and is never replaced by the current collection.
    const runId = path.basename(r.artifactDir!);
    const manifest = JSON.parse(readFileSync(path.join(r.artifactDir!, 'manifest.json'), 'utf8'));
    const snap = readRunSnapshot(env.config.artifactRoot, STORY, runId, manifest).snapshot!;
    assert.deepEqual(snap.resources.map((e) => e.resourceId), [...new Set([...m.analysis, ...m.design])].sort((x, y) => x.localeCompare(y)));
    assert.equal(manifest.supplementaryResources.digest, snap.digest);
    const again = buildRunSnapshot(env.svc, env.config.project, STORY, runId, snap.createdAt, snap.stagesRun)!;
    assert.equal(again.digest, snap.digest, 'the same collection freezes to the same digest');
    const r1 = readFileSync(path.join(env.svc.dir(STORY), 'revisions', `${m.ids.manual}.r0001.json`), 'utf8');
    await env.svc.edit(STORY, { actor: AUTHOR, expectedRevision: rev(env), resourceId: m.ids.manual, expectedResourceRevision: 1, title: 'Synthetic manual note', stages: ['analysis', ...DESIGN], text: 'Synthetic note, changed after the run began.' });
    await env.svc.retire(STORY, { actor: ACTOR, expectedRevision: rev(env), resourceId: m.ids.pdf, reason: 'Superseded synthetic procedure.' });
    assert.deepEqual(readRunSnapshot(env.config.artifactRoot, STORY, runId, manifest).snapshot, snap, 'a later change never alters the run');
    assert.equal(readFileSync(path.join(env.svc.dir(STORY), 'revisions', `${m.ids.manual}.r0001.json`), 'utf8'), r1, 'an accepted revision is immutable');
    assert.equal(entryOf(env, m.ids.manual).effective, false, 'the changed resource needs a new acceptance');
    assert.notEqual(buildRunSnapshot(env.svc, env.config.project, STORY, '20261209T100000Z-cccccc', snap.createdAt, snap.stagesRun)!.digest, snap.digest, 'a new run would freeze the current collection');
  });

  it('keeps the existing stage limits for mixed types: the ninth selection for a stage is refused, nothing is truncated', async () => {
    const env = setup();
    const m = await mixedCollection(env);
    const extra: string[] = [];
    for (const n of [1, 2, 3]) {
      const e = await env.svc.add(STORY, { actor: AUTHOR, expectedRevision: rev(env), type: 'external-document', title: `Synthetic extra ${n}`, stages: DESIGN, document: await upload(env, `extra-${n}.md`, Buffer.from(`Synthetic extra note ${n}.\n`)) });
      await accept(env, e.resourceId);
      extra.push(e.resourceId);
    }
    await env.svc.select(STORY, { actor: ACTOR, expectedRevision: rev(env), resourceId: extra[0] });
    await env.svc.select(STORY, { actor: ACTOR, expectedRevision: rev(env), resourceId: extra[1] });
    const at = env.svc.view(STORY);
    assert.equal(at.stageTotals.generation.selected, at.limits.maxSelectedPerStage, `${m.design.length} + 2 = the limit`);
    await assert.rejects(env.svc.select(STORY, { actor: ACTOR, expectedRevision: rev(env), resourceId: extra[2] }), (e: unknown) => e instanceof ResourceError && /at most 8 can be selected/.test(e.message));
    assert.equal(env.svc.view(STORY).revision, at.revision, 'a refused selection records nothing');
    assert.equal(entryOf(env, extra[2]).selected, false);
  });

  it('provider metadata cannot change silently after acceptance: a new page version is a new revision that needs review', async () => {
    const env = setup();
    const m = await mixedCollection(env);
    const accepted = entryOf(env, m.ids.wiki);
    env.pages[0].eTag = 'W/"rev-2"';
    const next = await wikiPage(env);
    assert.equal(next.source.kind === 'ado-wiki' && next.source.version, 'rev-2');
    await env.svc.edit(STORY, { actor: AUTHOR, expectedRevision: rev(env), resourceId: m.ids.wiki, expectedResourceRevision: 1, title: accepted.title, stages: accepted.stages, document: next });
    const after = entryOf(env, m.ids.wiki);
    assert.equal(after.currentRevision, 2);
    assert.equal(after.status, 'draft');
    assert.notEqual(after.contentSha256, accepted.contentSha256, 'the provenance is part of the content hash');
    assert.equal(after.effective, false, 'not effective until an authorized reviewer accepts revision 2');
    assert.equal(after.review, null);
  });

  it('execution planning freezes inherited and additional mixed resources, binds approvals to them and never turns them into actions', async () => {
    const env = setup();
    const m = await mixedCollection(env);
    writeRun(env.config, RUN_A, { design: executionDesign() });
    const dir = path.join(env.config.artifactRoot, String(STORY), RUN_A);
    const frozen = buildRunSnapshot(env.svc, env.config.project, STORY, RUN_A, '2026-01-01T00:00:00.000Z', ['analysis', 'generation', 'review'])!;
    const text = `${JSON.stringify(frozen, null, 2)}\n`;
    writeFileSync(path.join(dir, SNAPSHOT_FILE), text);
    const manifest: Json = JSON.parse(readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    manifest.files.push({ name: SNAPSHOT_FILE, sha256: sha(text) });
    manifest.supplementaryResources = manifestResources(frozen);
    writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
    await env.ws.init(STORY, RUN_A, ACTOR);
    for (const id of ['TC-001', 'TC-002', 'TC-003', 'TC-004', 'TC-005']) {
      let w = env.ws.require(STORY, RUN_A);
      const c = w.cases.find((x) => x.localCaseId === id)!;
      if (c.state !== 'ReadyForApproval') { await env.ws.markReady(STORY, RUN_A, { actor: ACTOR, expectedRevision: w.revision, localCaseId: id, expectedCaseRevision: c.revision }); w = env.ws.require(STORY, RUN_A); }
      await env.ws.approveCase(STORY, RUN_A, { actor: ACTOR, expectedRevision: w.revision, localCaseId: id, expectedCaseRevision: c.revision, expectedContentHash: c.contentHash });
    }
    const claude = scripted(outcome(plannerOutput()));
    const svc = new ExecutionPlanService(env.config, env.ws, new RegistryStore(env.config.artifactRoot), { run: claude.run, executable: 'unused' });
    const g = await svc.generate({ storyId: STORY, runId: RUN_A, environment: 'devtest', actor: ACTOR });
    const ctx = g.plan.resourceContext!;
    assert.deepEqual(ctx.inherited!.resources.map((e) => e.resourceId), frozen.resources.filter((e) => e.stages.includes('generation')).map((e) => e.resourceId), 'inherited: the run\'s frozen design evidence');
    const inherited = new Set(ctx.inherited!.resources.map((e) => e.resourceId));
    assert.ok(inherited.has(m.ids.suite), 'the suite is part of the inherited design evidence');
    assert.deepEqual(ctx.additional!.resources.map((e) => e.resourceId), m.planning.filter((id) => !inherited.has(id)), 'additional: accepted, selected planning resources not already inherited (no duplicate)');
    assert.deepEqual(ctx.additional!.resources.map((e) => e.resourceId), [m.ids.xlsx]);
    assert.equal(g.plan.planner.inputs.supplementaryResourcesSha256, ctx.digest);
    const b = block(claude.requests[0].prompt, 'SUPPLEMENTARY_RESOURCES')!;
    assert.ok(b.rules.includes(SUITE_PLANNING_RULE) && b.rules.includes(DOCUMENT_PLANNING_RULE), 'both type rules apply to a mixed context');
    assert.equal(claude.requests[0].toolProfile, 'none');
    for (const x of m.excluded) assert.ok(!claude.requests[0].prompt.includes(x));
    const key = { storyId: STORY, runId: RUN_A, executionId: g.executionId };
    const v = svc.read(key);
    assert.deepEqual(v.approvals.records, [], 'no resource approves anything');
    const approved = await svc.approveCase({ ...key, actor: ACTOR, expectedPlanRevision: v.plan.revision, localCaseId: 'TC-001', expectedEntryHash: v.hashes['TC-001'].entryHash });
    const rec = approved.approvals.records.find((x) => x.localCaseId === 'TC-001' && x.state === 'active')!;
    assert.equal(rec.binding.resourceContextSha256, ctx.digest);
    // Changing a planning resource after the plan exists changes neither the plan nor the approval binding.
    const xl = entryOf(env, m.ids.xlsx);
    await env.svc.edit(STORY, { actor: AUTHOR, expectedRevision: rev(env), resourceId: m.ids.xlsx, expectedResourceRevision: 1, title: xl.title, stages: xl.stages, document: await upload(env, 'data.xlsx', xlsx([{ name: 'Widgets', rows: '<row r="1"><c r="A1" t="inlineStr"><is><t>Changed synthetic widget</t></is></c></row>' }])) });
    const later = svc.read(key);
    assert.deepEqual(later.plan.resourceContext, ctx);
    assert.equal(bindingMismatch(rec.binding, currentBinding(later.plan, later.plan.cases.find((c) => c.localCaseId === 'TC-001')!, null)), null);
  });
});
