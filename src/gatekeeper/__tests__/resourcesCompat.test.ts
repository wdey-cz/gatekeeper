// Milestone R.8B-B1: `gatekeeper doctor --artifacts` recognizes supplementary resource records, run snapshots and plan
// resource contexts. It only reads: nothing is repaired, re-resolved or re-hashed. Synthetic temporary trees built through
// the real services with scripted fake Claude sessions; no real artifacts, no Claude, no browser, no Azure DevOps.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { inspectArtifacts } from '../compatibility/inspect';
import { snapshotArtifacts } from '../compatibility/snapshot';
import type { Finding } from '../compatibility/report';
import { loadConfig, type GatekeeperConfig } from '../core/config';
import { ExecutionPlanService } from '../core/execution/service';
import { generateForStory } from '../core/pipeline';
import { RegistryStore } from '../core/publish/registry';
import { WorkspaceService } from '../core/publish/workspace';
import { ResourceService } from '../core/resources/service';
import { buildRunSnapshot, manifestResources, SNAPSHOT_FILE } from '../core/resources/snapshot';
import { validDesign, validReview } from '../core/__tests__/fixtures/design';
import { executionDesign, plannerOutput } from '../core/__tests__/fixtures/execution';
import { outcome, scripted } from '../core/__tests__/fixtures/fakeClaude';
import { ACTOR, newRepo, RUN_A, sha, STORY, writeRun } from '../core/__tests__/fixtures/publishFakes';
import { validAnalysis } from '../core/__tests__/fixtures/synthetic';
import { TEST_PLAN, TEST_TARGET, TEST_TARGET_ENV } from '../core/__tests__/fixtures/target';
import { CASE, seedSuite, SUITE } from '../core/__tests__/fixtures/suites';
import { PublishFake } from '../core/__tests__/fixtures/publishFakes';
import { SuiteProvider } from '../core/resources/adoSuite';
import { AdoClient } from '../../utils/ado/adoClient';
import { TestManagementService } from '../../utils/ado/testManagement';
import { FAKE_PAT } from '../../utils/ado/__tests__/fakeAdo';
import { previewUpload, uploadForSave } from '../core/resources/externalDocument';
import { docx, para } from '../core/__tests__/fixtures/documents';

type Json = Record<string, any>;
const real = loadConfig(TEST_TARGET_ENV, process.cwd());

function setup() {
  const repo = newRepo();
  const config: GatekeeperConfig = { ...repo.config, skillPath: real.skillPath, generation: { ...repo.config.generation, generateSkillPath: real.generation.generateSkillPath, reviewSkillPath: real.generation.reviewSkillPath }, execution: real.execution };
  const ws = new WorkspaceService(config);
  const svc = new ResourceService(config, { authorize: (a, w, o) => ws.authorize(a, w, o) });
  const inspect = () => inspectArtifacts({ repoRoot: repo.root, artifactRoot: config.artifactRoot, authorizedReviewers: [ACTOR], product: { name: 'Gatekeeper', version: 'test' }, storyId: STORY, now: () => new Date('2026-01-02T00:00:00.000Z') });
  const fingerprint = () => snapshotArtifacts(config.artifactRoot, 'sm1').aggregateSha256;
  return { root: repo.root, config, ws, svc, inspect, fingerprint };
}
type Env = ReturnType<typeof setup>;
const rev = (env: Env) => env.svc.view(STORY).revision;
async function effective(env: Env, title: string, text: string, stages: string[] = ['generation', 'review']): Promise<string> {
  const e = await env.svc.add(STORY, { actor: ACTOR, expectedRevision: rev(env), type: 'manual-instruction', title, stages, text });
  await env.svc.accept(STORY, { actor: ACTOR, expectedRevision: rev(env), resourceId: e.resourceId, expectedResourceRevision: 1, expectedContentSha256: e.contentSha256 });
  await env.svc.select(STORY, { actor: ACTOR, expectedRevision: rev(env), resourceId: e.resourceId });
  return e.resourceId;
}
const of = (findings: Finding[], type: string, check?: string) => findings.filter((f) => f.artifactType === type && (!check || f.check === check));
const statusOf = (findings: Finding[], type: string, check: string) => of(findings, type, check).map((f) => f.status);

describe('R.8B-B1 doctor --artifacts: supplementary resources', () => {
  it('recognizes resource collections, revisions, reviews and audit chains without changing anything', async () => {
    const env = setup();
    const id = await effective(env, 'Synthetic note', 'Synthetic design note for the widget catalogue.');
    await env.svc.edit(STORY, { actor: ACTOR, expectedRevision: rev(env), resourceId: id, expectedResourceRevision: 1, title: 'Synthetic note', stages: ['generation', 'review'], text: 'Synthetic design note, revised.' });
    await env.svc.add(STORY, { actor: ACTOR, expectedRevision: rev(env), type: 'manual-instruction', title: 'Draft', stages: ['analysis'], text: 'Synthetic draft.' });
    const before = env.fingerprint();
    const report = env.inspect();
    assert.equal(env.fingerprint(), before, 'the inspection wrote nothing');
    assert.deepEqual(statusOf(report.findings, 'resource-collection', 'resource collection'), ['PASS']);
    assert.match(of(report.findings, 'resource-collection', 'resource collection')[0].explanation, /2 resources \(0 accepted, 0 selected, 2 draft, 0 rejected, 0 retired\); 3 revision files verified/);
    const chains = report.findings.filter((f) => f.artifactType === 'audit-chain' && f.location.includes('resources'));
    assert.deepEqual(chains.map((f) => f.status), ['PASS']);
    assert.equal(report.findings.filter((f) => f.status === 'FAIL').length, 0);
    assert.equal(report.findings.some((f) => f.location.endsWith('resources') && f.artifactType === 'unrecognized'), false, 'the resources folder is recognized');
    assert.ok(!JSON.stringify(report).includes('Synthetic design note'), 'the report never contains resource text');
  });

  it('reports a changed revision, a broken review binding and an orphan revision file, and repairs none of them', async () => {
    const env = setup();
    const id = await effective(env, 'Synthetic note', 'Synthetic design note.');
    const dir = env.svc.dir(STORY);
    const r1 = path.join(dir, 'revisions', `${id}.r0001.json`);
    const j = JSON.parse(readFileSync(r1, 'utf8'));
    j.content.text = 'Changed after review.';
    writeFileSync(r1, JSON.stringify(j));
    writeFileSync(path.join(dir, 'revisions', `${id}.r0002.json`), JSON.stringify(j));
    const before = env.fingerprint();
    const report = env.inspect();
    assert.equal(env.fingerprint(), before);
    assert.deepEqual(statusOf(report.findings, 'resource-revision', 'identity and content hash'), ['FAIL']);
    assert.deepEqual(statusOf(report.findings, 'resource-revision', 'referenced revision'), ['WARNING']);
    assert.deepEqual(of(report.findings, 'resource-collection', 'resource collection'), [], 'no PASS summary for a damaged collection');

    const env2 = setup();
    await effective(env2, 'Synthetic note', 'Synthetic design note.');
    const cf = path.join(env2.svc.dir(STORY), 'collection.json');
    const c = JSON.parse(readFileSync(cf, 'utf8'));
    c.resources[0].review.binding.revision = 7;
    writeFileSync(cf, JSON.stringify(c));
    const report2 = env2.inspect();
    assert.deepEqual(statusOf(report2.findings, 'resource-collection', 'review binding'), ['FAIL']);
  });

  it('verifies run snapshots and plan resource contexts', async () => {
    const env = setup();
    await effective(env, 'Synthetic note', 'Synthetic design note.');
    const s = scripted(outcome(validAnalysis(), { ado: true }), outcome(validDesign()), outcome(validReview()));
    const r = await generateForStory({ storyId: STORY, source: 'id', project: TEST_TARGET.project }, env.config, 'generate', { run: s.run, executable: 'unused', plan: TEST_PLAN });
    const runId = path.basename(r.artifactDir!);
    const ok = env.inspect();
    assert.deepEqual(statusOf(ok.findings, 'resource-snapshot', 'resource snapshot'), ['PASS']);
    assert.match(of(ok.findings, 'resource-snapshot', 'resource snapshot')[0].explanation, /1 frozen resource for analysis, generation, review/);
    const snap = path.join(env.config.artifactRoot, String(STORY), runId, SNAPSHOT_FILE);
    writeFileSync(snap, readFileSync(snap, 'utf8').replace('Synthetic design note.', 'Other text.'));
    const bad = env.inspect();
    assert.ok(bad.findings.some((f) => f.artifactType === 'resource-snapshot' && f.status === 'FAIL' && f.check === 'manifest hash'), 'a changed snapshot fails its manifest hash');

    // Plan resource context: a fixture run with a frozen snapshot and one plan.
    const p = setup();
    await effective(p, 'Synthetic note', 'Synthetic design note.');
    writeRun(p.config, RUN_A, { design: executionDesign() });
    const dir = path.join(p.config.artifactRoot, String(STORY), RUN_A);
    const frozen = buildRunSnapshot(p.svc, p.config.project, STORY, RUN_A, '2026-01-01T00:00:00.000Z', ['analysis', 'generation', 'review'])!;
    const text = `${JSON.stringify(frozen, null, 2)}\n`;
    writeFileSync(path.join(dir, SNAPSHOT_FILE), text);
    const m: Json = JSON.parse(readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    m.files.push({ name: SNAPSHOT_FILE, sha256: sha(text) });
    m.supplementaryResources = manifestResources(frozen);
    writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(m));
    await p.ws.init(STORY, RUN_A, ACTOR);
    for (const id of ['TC-001', 'TC-002', 'TC-003', 'TC-004', 'TC-005']) {
      let w = p.ws.require(STORY, RUN_A);
      const c = w.cases.find((x) => x.localCaseId === id)!;
      if (c.state !== 'ReadyForApproval') { await p.ws.markReady(STORY, RUN_A, { actor: ACTOR, expectedRevision: w.revision, localCaseId: id, expectedCaseRevision: c.revision }); w = p.ws.require(STORY, RUN_A); }
      await p.ws.approveCase(STORY, RUN_A, { actor: ACTOR, expectedRevision: w.revision, localCaseId: id, expectedCaseRevision: c.revision, expectedContentHash: c.contentHash });
    }
    const plans = new ExecutionPlanService(p.config, p.ws, new RegistryStore(p.config.artifactRoot), { run: scripted(outcome(plannerOutput())).run, executable: 'unused' });
    const g = await plans.generate({ storyId: STORY, runId: RUN_A, environment: 'devtest', actor: ACTOR });
    assert.deepEqual(statusOf(p.inspect().findings, 'execution-plan', 'resource context'), ['PASS']);
    const pf = path.join(plans.dir({ storyId: STORY, runId: RUN_A, executionId: g.executionId }), 'execution-plan.json');
    const stored = JSON.parse(readFileSync(pf, 'utf8'));
    stored.resourceContext.inherited.resources[0].text = 'Changed.';
    writeFileSync(pf, JSON.stringify(stored));
    assert.deepEqual(statusOf(p.inspect().findings, 'execution-plan', 'resource context'), ['FAIL']);
  });
});

describe('R.8B-B2 doctor --artifacts: existing ADO test suite resources', () => {
  /** A suite resource retrieved from the fake ADO (the synthetic target's plan) through the real provider. */
  async function withSuite(env: Env): Promise<string> {
    const fake = new PublishFake();
    seedSuite(fake);
    fake.plan.id = TEST_TARGET.planId;
    for (const s of fake.suites) s.plan = { ...s.plan, id: TEST_TARGET.planId };
    const tmConfig = { organization: TEST_TARGET.organization, project: TEST_TARGET.project, planId: TEST_TARGET.planId, expectedPlanName: TEST_TARGET.planName, pat: FAKE_PAT, allowWrites: false };
    const client = new AdoClient({ organization: TEST_TARGET.organization, project: TEST_TARGET.project, pat: FAKE_PAT }, { fetch: fake.fetch as typeof fetch, sleep: async () => {} });
    const provider = new SuiteProvider({ tm: new TestManagementService(client, tmConfig), client, configured: tmConfig, target: env.config.target });
    const o = { storyId: STORY, allowTicketValues: false };
    const preview = await provider.retrieve(SUITE, [CASE.clean], o);
    const suite = await provider.retrieveForSave(SUITE, [CASE.clean], preview.retrievalSha256!, o);
    const e = await env.svc.add(STORY, { actor: ACTOR, expectedRevision: rev(env), type: 'ado-suite', title: 'Synthetic research suite', stages: ['generation', 'review'], suite });
    await env.svc.accept(STORY, { actor: ACTOR, expectedRevision: rev(env), resourceId: e.resourceId, expectedResourceRevision: 1, expectedContentSha256: e.contentSha256 });
    await env.svc.select(STORY, { actor: ACTOR, expectedRevision: rev(env), resourceId: e.resourceId });
    return e.resourceId;
  }

  it('verifies suite resources as recorded evidence, locally, and reports tampering without repairing it', async () => {
    const env = setup();
    const id = await withSuite(env);
    const s = scripted(outcome(validAnalysis(), { ado: true }), outcome(validDesign()), outcome(validReview()));
    await generateForStory({ storyId: STORY, source: 'id', project: TEST_TARGET.project }, env.config, 'generate', { run: s.run, executable: 'unused', plan: TEST_PLAN });
    const before = env.fingerprint();
    const report = env.inspect();
    assert.equal(env.fingerprint(), before, 'the inspection wrote nothing');
    assert.deepEqual(statusOf(report.findings, 'resource-collection', 'resource collection'), ['PASS']);
    assert.deepEqual(statusOf(report.findings, 'resource-collection', 'suite resource provenance'), ['INFO']);
    assert.match(of(report.findings, 'resource-collection', 'suite resource provenance')[0].explanation, /current Azure DevOps state is not inspected; a changed suite is not artifact corruption/);
    assert.deepEqual(statusOf(report.findings, 'resource-snapshot', 'resource snapshot'), ['PASS']);
    assert.equal(report.findings.filter((f) => f.status === 'FAIL').length, 0);
    assert.ok(!JSON.stringify(report).includes('widget catalogue'), 'the report never contains case content');

    const r1 = path.join(env.svc.dir(STORY), 'revisions', `${id}.r0001.json`);
    const j = JSON.parse(readFileSync(r1, 'utf8'));
    j.content.cases[0].steps[0].action = 'Changed after review.';
    writeFileSync(r1, JSON.stringify(j));
    const tampered = env.fingerprint();
    const bad = env.inspect();
    assert.equal(env.fingerprint(), tampered);
    assert.deepEqual(statusOf(bad.findings, 'resource-revision', 'identity and content hash'), ['FAIL']);
    j.content.source.suiteId = 'not a number';
    writeFileSync(r1, JSON.stringify(j));
    assert.deepEqual(statusOf(env.inspect().findings, 'resource-revision', 'recognized resource schema'), ['FAIL']);
  });
});

describe('R.8B-B3 doctor --artifacts: external document resources', () => {
  it('verifies document resources and their snapshots locally, never reading a document, and reports tampering without repairing it', async () => {
    const env = setup();
    const o = { storyId: STORY, allowTicketValues: false };
    const bytes = docx(para('Synthetic widget guide', 'Heading1') + para('The synthetic widget catalogue lists widgets by category.'));
    const preview = await previewUpload('widget-guide.docx', bytes, o);
    const document = await uploadForSave('widget-guide.docx', bytes, preview.previewSha256!, o);
    const e = await env.svc.add(STORY, { actor: ACTOR, expectedRevision: rev(env), type: 'external-document', title: 'Synthetic widget guide', stages: ['generation', 'review'], document });
    await env.svc.accept(STORY, { actor: ACTOR, expectedRevision: rev(env), resourceId: e.resourceId, expectedResourceRevision: 1, expectedContentSha256: e.contentSha256 });
    await env.svc.select(STORY, { actor: ACTOR, expectedRevision: rev(env), resourceId: e.resourceId });
    const s = scripted(outcome(validAnalysis(), { ado: true }), outcome(validDesign()), outcome(validReview()));
    await generateForStory({ storyId: STORY, source: 'id', project: TEST_TARGET.project }, env.config, 'generate', { run: s.run, executable: 'unused', plan: TEST_PLAN });

    const before = env.fingerprint();
    const report = env.inspect();
    assert.equal(env.fingerprint(), before, 'the inspection wrote nothing');
    assert.deepEqual(statusOf(report.findings, 'resource-collection', 'resource collection'), ['PASS']);
    assert.deepEqual(statusOf(report.findings, 'resource-collection', 'document resource provenance'), ['INFO']);
    assert.match(of(report.findings, 'resource-collection', 'document resource provenance')[0].explanation, /No document or provider is read or contacted; a document changed, moved or removed at its source is not artifact corruption/);
    assert.deepEqual(statusOf(report.findings, 'resource-snapshot', 'resource snapshot'), ['PASS']);
    assert.equal(report.findings.filter((f) => f.status === 'FAIL').length, 0);
    assert.ok(!JSON.stringify(report).includes('widget catalogue'), 'the report never contains document text');
    assert.equal(document.source.kind, 'upload');
    assert.ok(!JSON.stringify(report).includes(document.source.kind === 'upload' ? document.source.fileSha256 : ''), 'nor the file hash');

    const r1 = path.join(env.svc.dir(STORY), 'revisions', `${e.resourceId}.r0001.json`);
    const j = JSON.parse(readFileSync(r1, 'utf8'));
    j.content.text = j.content.text.replace('by category', 'by colour');
    writeFileSync(r1, JSON.stringify(j));
    const tampered = env.fingerprint();
    assert.deepEqual(statusOf(env.inspect().findings, 'resource-revision', 'identity and content hash'), ['FAIL']);
    assert.equal(env.fingerprint(), tampered, 'nothing is repaired');
    j.content.source.kind = 'sharepoint';
    writeFileSync(r1, JSON.stringify(j));
    assert.deepEqual(statusOf(env.inspect().findings, 'resource-revision', 'recognized resource schema'), ['FAIL'], 'an unapproved provider is not a recognized source');
  });
});
