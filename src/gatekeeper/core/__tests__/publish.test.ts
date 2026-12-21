// Milestone 3B: review workspace, publication planning, guarded MCP writes and resumable execution.
// Synthetic data only. ADO is an in-memory REST fake; MCP writes go through a fake writer, and the real
// guard hook script is exercised as a subprocess.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { AdoClient } from '../../../utils/ado/adoClient';
import { TestManagementService } from '../../../utils/ado/testManagement';
import type { TestManagementConfig } from '../../../utils/ado/testManagementConfig';
import { FAKE_PAT, FakeAdo, json, type RecordedRequest } from '../../../utils/ado/__tests__/fakeAdo';
import { harvestDossier } from '../ado/harvest';
import { parseTestSteps } from '../ado/steps';
import { ADO_TOOL_PREFIX, loadConfig, type Sm1Config } from '../config';
import { buildStepsXml, publicationMarker } from '../publish/adoFormat';
import { runPublishCli, runWorkspaceCli } from '../publish/cli';
import { PublicationExecutor } from '../publish/execute';
import { ClaudeMcpWriter, GUARD_SCRIPT, normalizeArgs, sameArgs, type McpOperation, type McpSessionResult, type McpWriter } from '../publish/mcpWriter';
import { LINK_TOOL, PublicationError, PublicationPlanner, publicationKeyOf, selectRun, WRITE_TOOL } from '../publish/plan';
import { RegistryStore } from '../publish/registry';
import { designReadiness } from '../publish/readiness';
import { listRuns, loadRun, readRunView, RunLoadError } from '../publish/runs';
import { hashOf, StaleRevisionError } from '../publish/store';
import { caseBlockingFindings, isPublicationOnlyFinding, WorkspaceError, WorkspaceService } from '../publish/workspace';
import { buildClaudeArgs, buildClaudeEnv, type ClaudeRunOutcome, type ClaudeRunRequest } from '../runtime/claude';
import { validateAnalysis } from '../validation/analysis';
import { assumptionRunOptions, majorFinding, testCase, validDesign, validReview } from './fixtures/design';
import { ReviewService } from '../review/service';
import { syntheticToolCalls, validAnalysis } from './fixtures/synthetic';

import { ACTOR, adoTargetsOf, FakeWriter, PublishFake, RUN_A, RUN_B, selectTarget, SELECTED_SUITE, sha, STORY, wiUrl, newRepo, writeRun, type Json } from './fixtures/publishFakes';

function harness(opts: { env?: Record<string, string>; allowWrites?: boolean; selectDestination?: boolean } = {}) {
  const { root, config } = newRepo(opts.env);
  const fake = new PublishFake();
  const tmConfig: TestManagementConfig = { organization: 'ExampleOrg', project: 'ExampleProject', planId: 500, expectedPlanName: 'Example Test Plan', pat: FAKE_PAT, allowWrites: opts.allowWrites ?? true };
  const client = new AdoClient({ organization: 'ExampleOrg', project: 'ExampleProject', pat: FAKE_PAT }, { fetch: fake.fetch as typeof fetch, sleep: async () => {} });
  const tm = new TestManagementService(client, tmConfig);
  const workspaces = new WorkspaceService(config);
  const registry = new RegistryStore(config.artifactRoot);
  const adoTargets = adoTargetsOf(config, client, workspaces, registry);
  const planner = new PublicationPlanner({ config, tmConfig, adoTargets, client, tm, workspaces, registry });
  if (opts.selectDestination !== false) {
    // Most tests are about planning and applying, not about choosing a destination: a run without a selection gets the
    // standard one (as a person would confirm it) just before its plan is built. The destination tests pass `selectDestination: false`.
    const build = planner.build.bind(planner);
    planner.build = async (input) => {
      const runId = input.runId ?? RUN_A;
      if (adoTargets.read(input.storyId, runId) === null) await selectTarget(adoTargets, runId, { storyId: input.storyId });
      return build(input);
    };
  }
  const writer = new FakeWriter(fake);
  const executor = new PublicationExecutor({ config, tmConfig, adoTargets, client, tm, workspaces, registry, planner, writer });
  return { root, config, fake, tmConfig, client, tm, workspaces, registry, adoTargets, planner, writer, executor };
}
type H = ReturnType<typeof harness>;

async function approve(h: H, runId: string, ids: string[]): Promise<void> {
  for (const id of ids) {
    let ws = h.workspaces.require(STORY, runId);
    let c = ws.cases.find((x) => x.localCaseId === id)!;
    if (c.state !== 'ReadyForApproval') await h.workspaces.markReady(STORY, runId, { actor: ACTOR, expectedRevision: ws.revision, localCaseId: id, expectedCaseRevision: c.revision });
    ws = h.workspaces.require(STORY, runId);
    c = ws.cases.find((x) => x.localCaseId === id)!;
    await h.workspaces.approveCase(STORY, runId, { actor: ACTOR, expectedRevision: ws.revision, localCaseId: id, expectedCaseRevision: c.revision, expectedContentHash: c.contentHash });
  }
}

async function ready(h: H, runId = RUN_A, approved = ['TC-001', 'TC-002', 'TC-003', 'TC-004', 'TC-005']): Promise<void> {
  writeRun(h.config, runId);
  await h.workspaces.init(STORY, runId, ACTOR);
  await approve(h, runId, approved);
  await selectTarget(h.adoTargets, runId);
}

const caseOf = (h: H, runId: string, id: string) => h.workspaces.require(STORY, runId).cases.find((c) => c.localCaseId === id)!;
const codes = (plan: { blockers: Array<{ code: string }> }): string[] => plan.blockers.map((b) => b.code);
const workItemWrites = (fake: PublishFake): RecordedRequest[] => fake.writes().filter((r) => r.path !== 'wit/wiql');

// ------------------------------------------------------------------ runs and workspace

describe('runs', () => {
  it('lists completed runs, loads them and refuses incomplete, failed or tampered runs', () => {
    const { config } = newRepo();
    const dir = writeRun(config, RUN_A, { status: 'incomplete' });
    writeRun(config, RUN_B, { stage: 'analyze' });
    const runs = listRuns(config.artifactRoot, STORY);
    assert.deepEqual(runs.map((r) => r.runId), [RUN_A], 'a run that has not completed every stage is not listed for Review');
    assert.deepEqual(listRuns(config.artifactRoot, STORY, { includeIncomplete: true }).map((r) => r.runId), [RUN_A, RUN_B]);
    assert.equal(loadRun(config.artifactRoot, STORY, RUN_A).status, 'incomplete', 'a complete pipeline with open findings can still be reviewed');
    assert.throws(() => loadRun(config.artifactRoot, STORY, RUN_B), /is not complete/);
    const out = path.join(dir, 'stages', 'test_generation', 'output.json');
    writeFileSync(out, readFileSync(out, 'utf8').replace('Synthetic case 1', 'Tampered'));
    assert.throws(() => loadRun(config.artifactRoot, STORY, RUN_A), (e: unknown) => e instanceof RunLoadError && /refusing to use run/.test((e as Error).message));
  });

  it('a run whose independent review failed is a failed run: not listed, not loadable', () => {
    const { config } = newRepo();
    writeRun(config, RUN_A, { review: null });
    assert.deepEqual(listRuns(config.artifactRoot, STORY), []);
    const all = listRuns(config.artifactRoot, STORY, { includeIncomplete: true });
    assert.equal(all[0].runStatus, 'failed');
    assert.throws(() => loadRun(config.artifactRoot, STORY, RUN_A), /is not complete/);
  });

  it('reports no cost estimate for a pipeline run: unreported values are null, never zero', () => {
    const { config } = newRepo();
    writeRun(config, RUN_A);
    assert.equal(listRuns(config.artifactRoot, STORY)[0].costUsd, null);
  });

  it('never selects a newer run automatically', async () => {
    const h = harness();
    writeRun(h.config, RUN_A);
    writeRun(h.config, RUN_B, { status: 'incomplete' });
    assert.throws(() => selectRun(h.config.artifactRoot, STORY, h.workspaces), (e: unknown) => e instanceof PublicationError && e.code === 'run-selection');
    await h.workspaces.init(STORY, RUN_A, ACTOR);
    await approve(h, RUN_A, ['TC-001']);
    assert.equal(selectRun(h.config.artifactRoot, STORY, h.workspaces), RUN_A, 'the run with approvals wins over the newer one');
    assert.equal(selectRun(h.config.artifactRoot, STORY, h.workspaces, RUN_B), RUN_B, 'an explicit --run wins');
  });
});

describe('review workspace', () => {
  it('creates a separate working copy and never modifies the original artifacts', async () => {
    const h = harness();
    const dir = writeRun(h.config, RUN_A);
    const before = readFileSync(path.join(dir, 'stages', 'test_generation', 'output.json'));
    const ws = await h.workspaces.init(STORY, RUN_A, ACTOR);
    assert.ok(ws.cases.every((c) => c.state === 'NeedsReview' && c.approval === null));
    const c = ws.cases[0];
    await h.workspaces.editCase(STORY, RUN_A, { actor: ACTOR, expectedRevision: ws.revision, localCaseId: c.localCaseId, expectedCaseRevision: c.revision, content: { ...c.case, title: 'Edited title for the widget text case' } });
    assert.deepEqual(readFileSync(path.join(dir, 'stages', 'test_generation', 'output.json')), before);
    assert.ok(existsSync(path.join(h.config.artifactRoot, String(STORY), 'workspaces', RUN_A, 'workspace.json')));
    const audit = h.workspaces.audit(STORY, RUN_A);
    assert.equal(audit.chainValid, true);
    assert.deepEqual(audit.entries.map((e) => e.action), ['workspace-created', 'case-edited']);
    await assert.rejects(h.workspaces.init(STORY, RUN_A, ACTOR), (e: unknown) => e instanceof WorkspaceError && e.code === 'exists');
  });

  it('rejects stale workspace and case revisions and invalid edits', async () => {
    const h = harness();
    writeRun(h.config, RUN_A);
    const ws = await h.workspaces.init(STORY, RUN_A, ACTOR);
    const c = ws.cases[0];
    await assert.rejects(h.workspaces.editCase(STORY, RUN_A, { actor: ACTOR, expectedRevision: ws.revision + 5, localCaseId: c.localCaseId, expectedCaseRevision: c.revision, content: c.case }), StaleRevisionError);
    await assert.rejects(h.workspaces.editCase(STORY, RUN_A, { actor: ACTOR, expectedRevision: ws.revision, localCaseId: c.localCaseId, expectedCaseRevision: c.revision + 1, content: { ...c.case, title: 'Changed again' } }), StaleRevisionError);
    await assert.rejects(h.workspaces.editCase(STORY, RUN_A, { actor: ACTOR, expectedRevision: ws.revision, localCaseId: c.localCaseId, expectedCaseRevision: c.revision, content: { ...c.case, status: 'Passed' } }), (e: unknown) => e instanceof WorkspaceError && /schema/.test((e as Error).message));
    await assert.rejects(h.workspaces.editCase(STORY, RUN_A, { actor: ACTOR, expectedRevision: ws.revision, localCaseId: c.localCaseId, expectedCaseRevision: c.revision, content: { ...c.case, sourceRefs: [{ workItemId: 999999, field: 'System.Description', section: null, commentId: null }] } }), (e: unknown) => e instanceof WorkspaceError);
    assert.equal(h.workspaces.require(STORY, RUN_A).revision, ws.revision, 'nothing was saved');
  });

  it('invalidates an approval when an approved case is edited', async () => {
    const h = harness();
    await ready(h, RUN_A, ['TC-001']);
    const ws = h.workspaces.require(STORY, RUN_A);
    const c = caseOf(h, RUN_A, 'TC-001');
    assert.equal(c.state, 'Approved');
    const r = await h.workspaces.editCase(STORY, RUN_A, { actor: ACTOR, expectedRevision: ws.revision, localCaseId: 'TC-001', expectedCaseRevision: c.revision, content: { ...c.case, title: 'Widget text is readable after the change' } });
    assert.equal(r.case.state, 'NeedsReview');
    assert.equal(r.case.approval, null);
    const last = h.workspaces.audit(STORY, RUN_A).entries.at(-1)!;
    assert.equal(last.details.approvalInvalidated, true);
  });

  it('approval binds the reviewed content hash and needs an explicit ready step', async () => {
    const h = harness();
    writeRun(h.config, RUN_A);
    const ws = await h.workspaces.init(STORY, RUN_A, ACTOR);
    const c = ws.cases[0];
    await assert.rejects(h.workspaces.approveCase(STORY, RUN_A, { actor: ACTOR, expectedRevision: ws.revision, localCaseId: c.localCaseId, expectedCaseRevision: c.revision, expectedContentHash: c.contentHash }), /mark it ready/);
    await h.workspaces.markReady(STORY, RUN_A, { actor: ACTOR, expectedRevision: ws.revision, localCaseId: c.localCaseId, expectedCaseRevision: c.revision });
    await assert.rejects(h.workspaces.approveCase(STORY, RUN_A, { actor: ACTOR, expectedRevision: ws.revision + 1, localCaseId: c.localCaseId, expectedCaseRevision: c.revision, expectedContentHash: 'f'.repeat(64) }), StaleRevisionError);
    await assert.rejects(h.workspaces.approveCase(STORY, RUN_A, { actor: 'someone.else', expectedRevision: ws.revision + 1, localCaseId: c.localCaseId, expectedCaseRevision: c.revision, expectedContentHash: c.contentHash }), (e: unknown) => e instanceof WorkspaceError && e.code === 'unauthorized');
  });

  it('blocks cases with unresolved major findings until a human resolves them', async () => {
    const h = harness();
    writeRun(h.config, RUN_A, { review: validReview([majorFinding]) });
    let ws = await h.workspaces.init(STORY, RUN_A, ACTOR);
    const tc4 = ws.cases.find((c) => c.localCaseId === 'TC-004')!;
    await assert.rejects(h.workspaces.markReady(STORY, RUN_A, { actor: ACTOR, expectedRevision: ws.revision, localCaseId: 'TC-004', expectedCaseRevision: tc4.revision }), /unresolved major finding RV-02/);
    await assert.rejects(h.workspaces.resolveFinding(STORY, RUN_A, { actor: ACTOR, expectedRevision: ws.revision, findingId: 'RV-02', kind: 'dismissed', rationale: 'short' }), /rationale/);
    await assert.rejects(h.workspaces.resolveFinding(STORY, RUN_A, { actor: ACTOR, expectedRevision: ws.revision, findingId: 'RV-02', kind: 'resolved-by-edit', rationale: 'The expected result was rewritten.' }), /unchanged since the finding/);
    await assert.rejects(h.workspaces.resolveFinding(STORY, RUN_A, { actor: ACTOR, expectedRevision: ws.revision, findingId: 'RV-02', kind: 'accepted', rationale: 'Accepting the risk for this case.' }), /global findings only/);
    await h.workspaces.resolveFinding(STORY, RUN_A, { actor: ACTOR, expectedRevision: ws.revision, findingId: 'RV-02', kind: 'pending-ai-review', rationale: '' });
    ws = h.workspaces.require(STORY, RUN_A);
    await assert.rejects(h.workspaces.markReady(STORY, RUN_A, { actor: ACTOR, expectedRevision: ws.revision, localCaseId: 'TC-004', expectedCaseRevision: tc4.revision }), /RV-02/, 'pending AI review still blocks');
    const f = (await h.workspaces.resolveFinding(STORY, RUN_A, { actor: ACTOR, expectedRevision: ws.revision, findingId: 'RV-02', kind: 'dismissed', rationale: 'Comment 501 states the rule explicitly.' }));
    assert.equal(f.resolution?.kind, 'dismissed');
    assert.equal(f.resolutionHistory.length, 2);
    assert.equal(typeof f.resolution?.reviewRevision, 'number');
    assert.deepEqual(Object.keys(f.resolution!.caseRevisions), ['TC-004']);
    ws = h.workspaces.require(STORY, RUN_A);
    await h.workspaces.markReady(STORY, RUN_A, { actor: ACTOR, expectedRevision: ws.revision, localCaseId: 'TC-004', expectedCaseRevision: tc4.revision });
  });

  it('a duplicate finding does not block approval, but still blocks the publication plan (publication-only treatment, Review stage R7)', async () => {
    const h = harness();
    const duplicate = { ...majorFinding, findingId: 'RV-07', kind: 'duplicate', testCaseIds: ['TC-001'], description: 'The comparison with existing cases was not finished.' };
    writeRun(h.config, RUN_A, { review: validReview([duplicate, majorFinding]) });
    await h.workspaces.init(STORY, RUN_A, ACTOR);
    await selectTarget(h.adoTargets, RUN_A);
    // Approval is not blocked by it ...
    await approve(h, RUN_A, ['TC-001']);
    assert.equal(caseOf(h, RUN_A, 'TC-001').state, 'Approved');
    assert.equal(h.workspaces.evaluate(h.workspaces.require(STORY, RUN_A)).readiness['TC-001'].ready, true);
    // ... but the finding is still unresolved data, and still blocking where publication asks.
    const ws = h.workspaces.require(STORY, RUN_A);
    assert.deepEqual(caseBlockingFindings(ws, 'TC-001').map((f) => f.findingId), ['RV-07'], 'the shared blocking list is unchanged');
    assert.equal(isPublicationOnlyFinding(ws.findings.find((f) => f.findingId === 'RV-07')!), true);
    assert.equal(isPublicationOnlyFinding(ws.findings.find((f) => f.findingId === 'RV-02')!), false, 'only duplicate findings are publication-only');
    const plan = await h.planner.build({ storyId: STORY, runId: RUN_A, request: { newSuiteName: 'Story specific suite' }, actor: ACTOR });
    assert.ok(codes(plan).includes('case-finding'), JSON.stringify(plan.blockers));
    assert.match(plan.blockers.find((b) => b.code === 'case-finding')!.message, /RV-07/);
    // A major finding of any other kind still blocks approval.
    const tc4 = ws.cases.find((c) => c.localCaseId === 'TC-004')!;
    await assert.rejects(h.workspaces.markReady(STORY, RUN_A, { actor: ACTOR, expectedRevision: ws.revision, localCaseId: 'TC-004', expectedCaseRevision: tc4.revision }), /unresolved major finding RV-02/);
    // Resolving it through the existing mechanism lets the plan through.
    await h.workspaces.resolveFinding(STORY, RUN_A, { actor: ACTOR, expectedRevision: ws.revision, findingId: 'RV-07', kind: 'dismissed', rationale: 'Checked against the existing suite by hand.' });
    const again = await h.planner.build({ storyId: STORY, runId: RUN_A, request: { newSuiteName: 'Story specific suite' }, actor: ACTOR });
    assert.ok(!codes(again).includes('case-finding'));
  });

  it('a run whose independent review failed or was invalid has no workspace: strict completion needs the design and the review', async () => {
    const h = harness();
    writeRun(h.config, RUN_A, { review: null });
    await assert.rejects(h.workspaces.init(STORY, RUN_A, ACTOR), (e: unknown) => e instanceof Error && /is not complete/.test(e.message));
    assert.equal(existsSync(path.join(h.config.artifactRoot, String(STORY), 'workspaces', RUN_A)), false);
  });

  it('adds manual cases as Draft and excludes cases with a reason', async () => {
    const h = harness();
    writeRun(h.config, RUN_A);
    let ws = await h.workspaces.init(STORY, RUN_A, ACTOR);
    const r = await h.workspaces.addManualCase(STORY, RUN_A, { actor: ACTOR, expectedRevision: ws.revision, content: testCase(9, { title: 'Manual: widget text in print preview' }) });
    assert.equal(r.case.localCaseId, 'TC-006');
    assert.equal(r.case.origin, 'manual');
    assert.equal(r.case.state, 'Draft');
    ws = h.workspaces.require(STORY, RUN_A);
    await assert.rejects(h.workspaces.excludeCase(STORY, RUN_A, { actor: ACTOR, expectedRevision: ws.revision, localCaseId: 'TC-005', reason: 'no' }), /reason/);
    await h.workspaces.excludeCase(STORY, RUN_A, { actor: ACTOR, expectedRevision: ws.revision, localCaseId: 'TC-005', reason: 'Depends on an unconfirmed size threshold.' });
    await approve(h, RUN_A, ['TC-001', 'TC-006']);
    const plan = await h.planner.build({ storyId: STORY, runId: RUN_A, request: { suite: 503 }, actor: ACTOR });
    assert.deepEqual(plan.cases.map((c) => c.localCaseId), ['TC-001', 'TC-006']);
    assert.deepEqual(plan.excluded.map((e) => e.localCaseId), ['TC-005']);
    assert.ok(plan.notIncluded.some((c) => c.localCaseId === 'TC-002'));
  });
});

// ------------------------------------------------------------------ planning

describe('publication plan', () => {
  it('is blocked when nothing is approved and writes nothing', async () => {
    const h = harness();
    writeRun(h.config, RUN_A);
    await h.workspaces.init(STORY, RUN_A, ACTOR);
    const plan = await h.planner.build({ storyId: STORY, runId: RUN_A, request: { suite: 503 }, actor: ACTOR });
    assert.ok(codes(plan).includes('nothing-to-publish'));
    assert.equal(workItemWrites(h.fake).length, 0);
    assert.throws(() => h.planner.approve({ storyId: STORY, publicationId: plan.publicationId, planSha256: hashOf(plan), actor: ACTOR }), (e: unknown) => e instanceof PublicationError && e.code === 'blocked');
  });

  it('reuses an existing static suite, learns conventions and previews extend before/after', async () => {
    const h = harness();
    await ready(h);
    const plan = await h.planner.build({ storyId: STORY, runId: RUN_A, request: { suite: 503 }, actor: ACTOR });
    assert.deepEqual(plan.blockers, []);
    assert.equal(plan.destination.mode, 'existing');
    assert.equal(plan.destination.suite?.id, 503);
    assert.deepEqual(plan.configurations, { source: 'inherited from suite 503', ids: [13] });
    assert.equal(plan.conventions.relationship.rel, 'System.LinkTypes.Hierarchy-Reverse');
    assert.equal(plan.conventions.relationship.source, 'observed', 'clear evidence wins over the default link type');
    const tc1 = plan.cases.find((c) => c.localCaseId === 'TC-001')!;
    assert.equal(tc1.action, 'create');
    const fields = Object.fromEntries((tc1.create!.input.fields as Array<{ name: string; value: unknown }>).map((f) => [f.name, f.value]));
    assert.equal(fields['Custom.Product'], 'Orion');
    assert.equal(fields['Custom.FunctionalArea'], 'Widgets');
    assert.equal(fields['System.AreaPath'], 'ExampleProject\\Example Area');
    assert.equal(fields['System.Tags'], tc1.marker);
    assert.equal(fields['Custom.TestCaseCategory'], undefined, 'unobserved picklist values are never guessed');
    assert.ok(plan.warnings.some((w) => /Custom.TestCaseCategory/.test(w)));
    assert.match(String(fields['System.Description']), new RegExp(plan.publicationId));
    const tc2 = plan.cases.find((c) => c.localCaseId === 'TC-002')!;
    assert.equal(tc2.action, 'extend');
    assert.equal(tc2.extend?.adoRev, 3);
    assert.equal(tc2.extend?.before[0].action, 'Open the widget page');
    assert.equal(tc2.extend?.after.length, 2);
    assert.deepEqual((tc2.extend?.input.updates as unknown[])[0], { op: 'Test', path: '/rev', value: 3 });
    assert.equal(tc2.relationship.status, 'present');
    assert.equal(tc2.suiteAssignment, 'already-present');
    assert.ok(existsSync(path.join(h.planner.dir(STORY, plan.publicationId), 'publication-plan.json')));
    assert.equal(workItemWrites(h.fake).length, 0, 'preview is read-only');
  });

  it('proposes a new static suite from the functional area when none matches', async () => {
    const h = harness();
    await ready(h, RUN_A, ['TC-001']);
    const plan = await h.planner.build({ storyId: STORY, runId: RUN_A, request: {}, actor: ACTOR });
    assert.equal(plan.destination.mode, 'new');
    assert.deepEqual(plan.destination.proposedSuite, { name: 'Widgets', parentId: 502, parentPath: 'Example Test Plan > Orion' });
    assert.equal(plan.writes.suiteCreation, true);
    assert.throws(() => h.planner.approve({ storyId: STORY, publicationId: plan.publicationId, planSha256: hashOf(plan), actor: ACTOR }), /approve-suite-creation/);
    const a = h.planner.approve({ storyId: STORY, publicationId: plan.publicationId, planSha256: hashOf(plan), actor: ACTOR, suiteCreation: true });
    assert.equal(a.approvedSuiteCreation, true);
  });

  it('rejects invalid destinations', async () => {
    const h = harness();
    await ready(h, RUN_A, ['TC-001']);
    for (const request of [{ suite: 504 }, { suite: 99999 }, { suite: 503, newSuiteName: 'X' }, { newSuiteName: 'Bad/Name', parentSuite: 504 }]) {
      const plan = await h.planner.build({ storyId: STORY, runId: RUN_A, request, actor: ACTOR });
      assert.ok(codes(plan).includes('destination'), JSON.stringify(request));
    }
  });

  it('requires an explicit reassessment when the story changed', async () => {
    const h = harness();
    await ready(h, RUN_A, ['TC-001']);
    h.fake.items.get(STORY)!.rev = 9;
    let plan = await h.planner.build({ storyId: STORY, runId: RUN_A, request: { suite: 503 }, actor: ACTOR });
    assert.ok(codes(plan).includes('story-changed'));
    const ws = h.workspaces.require(STORY, RUN_A);
    await h.workspaces.recordStoryReassessment(STORY, RUN_A, { actor: ACTOR, expectedRevision: ws.revision, toRevision: 9, rationale: 'Revision 9 only fixed a typo in the title.' });
    plan = await h.planner.build({ storyId: STORY, runId: RUN_A, request: { suite: 503 }, actor: ACTOR });
    assert.ok(!codes(plan).includes('story-changed'));
  });

  it('binds the approval to the exact plan file and authorized reviewers', async () => {
    const h = harness();
    await ready(h, RUN_A, ['TC-001']);
    const plan = await h.planner.build({ storyId: STORY, runId: RUN_A, request: { suite: 503 }, actor: ACTOR });
    assert.throws(() => h.planner.approve({ storyId: STORY, publicationId: plan.publicationId, planSha256: '0'.repeat(64), actor: ACTOR }), (e: unknown) => e instanceof PublicationError && e.code === 'stale');
    assert.throws(() => h.planner.approve({ storyId: STORY, publicationId: plan.publicationId, planSha256: hashOf(plan), actor: 'intruder' }), (e: unknown) => e instanceof WorkspaceError && e.code === 'unauthorized');
    assert.throws(() => h.planner.approve({ storyId: STORY, publicationId: plan.publicationId, planSha256: hashOf(plan), actor: ACTOR, extendIds: [1005] }), /not an extension target/);
    h.planner.approve({ storyId: STORY, publicationId: plan.publicationId, planSha256: hashOf(plan), actor: ACTOR });
    assert.throws(() => h.planner.approve({ storyId: STORY, publicationId: plan.publicationId, planSha256: hashOf(plan), actor: ACTOR }), /already approved/);
  });

  describe('local case references in outbound content (R.7B.4)', () => {
    it('blocks create and step-update content that names a local case, writes nothing and corrects nothing', async () => {
      const h = harness();
      const design = validDesign();
      const cs = design.testCases as Json[];
      cs[0].preconditions = ['Run TC-003 first.'];
      (cs[1].steps as Json[])[0].action = 'Open the widget page as in TC-001';
      cs[1].preconditions = ['After TC-004.'];
      writeRun(h.config, RUN_A, { design });
      await h.workspaces.init(STORY, RUN_A, ACTOR);
      await approve(h, RUN_A, ['TC-001', 'TC-002']);
      const plan = await h.planner.build({ storyId: STORY, runId: RUN_A, request: { suite: 503 }, actor: ACTOR });
      const local = plan.blockers.filter((b) => b.code === 'local-reference');
      assert.deepEqual(local.map((b) => b.localCaseId), ['TC-001', 'TC-002']);
      assert.match(local[0].message, /new case would publish local case reference\(s\) TC-003 in preconditions\[0\]/);
      assert.match(local[1].message, /step update would publish local case reference\(s\) TC-001 in steps\[0\]\.action/);
      assert.doesNotMatch(local[1].message, /TC-004/, 'extend publishes only the steps');
      assert.ok(plan.cases.find((c) => c.localCaseId === 'TC-002')!.notes.some((n) => /preconditions\[0\] \(TC-004\) are not published/.test(n)));
      assert.throws(() => h.planner.approve({ storyId: STORY, publicationId: plan.publicationId, planSha256: hashOf(plan), actor: ACTOR, extendIds: [1004] }), (e: unknown) => e instanceof PublicationError && e.code === 'blocked');
      assert.equal(workItemWrites(h.fake).length, 0);
      assert.deepEqual(caseOf(h, RUN_A, 'TC-001').case.preconditions, ['Run TC-003 first.'], 'nothing is corrected automatically');

      // A person corrects the case: the edit invalidates its approval, and only a new approval publishes it.
      const ws = h.workspaces.require(STORY, RUN_A);
      const c1 = caseOf(h, RUN_A, 'TC-001');
      const edited = await h.workspaces.editCase(STORY, RUN_A, { actor: ACTOR, expectedRevision: ws.revision, localCaseId: 'TC-001', expectedCaseRevision: c1.revision, content: { ...c1.case, preconditions: ['A widget of the other type exists.'] } });
      assert.equal(edited.case.approval, null);
      const unapproved = await h.planner.build({ storyId: STORY, runId: RUN_A, request: { suite: 503 }, actor: ACTOR });
      assert.ok(!unapproved.cases.some((c) => c.localCaseId === 'TC-001'), 'the corrected case is not published until it is approved again');
      await approve(h, RUN_A, ['TC-001']);
      const again = await h.planner.build({ storyId: STORY, runId: RUN_A, request: { suite: 503 }, actor: ACTOR });
      assert.deepEqual(again.blockers.filter((b) => b.code === 'local-reference').map((b) => b.localCaseId), ['TC-002']);
      assert.equal(workItemWrites(h.fake).length, 0);
    });

    it('reports existing reused content separately and treats reuse and linking as no content update', async () => {
      const h = harness();
      const design = validDesign();
      const cs = design.testCases as Json[];
      cs[1].disposition = 'reuse';
      cs[1].steps = [];
      cs[1].preconditions = ['Same setup as TC-001.'];
      writeRun(h.config, RUN_A, { design });
      await h.workspaces.init(STORY, RUN_A, ACTOR);
      await approve(h, RUN_A, ['TC-002']);
      const liveSteps = buildStepsXml([{ action: 'Repeat TC-009 first', expectedResult: 'The widget is shown.' }]);
      h.fake.items.get(1004)!.fields['Microsoft.VSTS.TCM.Steps'] = liveSteps;
      const plan = await h.planner.build({ storyId: STORY, runId: RUN_A, request: { suite: 503 }, actor: ACTOR });
      assert.ok(!codes(plan).includes('local-reference'), 'reuse writes no case content');
      const tc2 = plan.cases.find((c) => c.localCaseId === 'TC-002')!;
      assert.equal(tc2.action, 'reuse');
      assert.ok(plan.warnings.some((w) => /TC-002: existing test case 1004 already contains local-style case reference\(s\) TC-009/.test(w)));
      assert.ok(tc2.notes.some((n) => /local reference\(s\) TC-001; it is not published/.test(n)));
      assert.equal(tc2.relationship.status, 'present', 'the existing link is unaffected');
      assert.equal(h.fake.items.get(1004)!.fields['Microsoft.VSTS.TCM.Steps'], liveSteps, 'existing content is never corrected');
      assert.equal(workItemWrites(h.fake).length, 0);
    });
  });
});

// ------------------------------------------------------------------ execution

async function approvedPlan(h: H, opts: { request?: Json; extend?: number[]; suiteCreation?: boolean; runId?: string } = {}) {
  const plan = await h.planner.build({ storyId: STORY, runId: opts.runId ?? RUN_A, request: opts.request ?? { suite: 503 }, actor: ACTOR });
  assert.deepEqual(plan.blockers, []);
  h.planner.approve({ storyId: STORY, publicationId: plan.publicationId, planSha256: hashOf(plan), actor: ACTOR, extendIds: opts.extend, suiteCreation: opts.suiteCreation });
  return plan;
}

describe('publication execution', () => {
  it('refuses to write when writes are disabled, without --apply or without approval', async () => {
    const h = harness({ allowWrites: false });
    await ready(h, RUN_A, ['TC-001']);
    const plan = await h.planner.build({ storyId: STORY, runId: RUN_A, request: { suite: 503 }, actor: ACTOR });
    await assert.rejects(h.executor.apply({ storyId: STORY, publicationId: plan.publicationId, apply: true, confirmSuiteId: SELECTED_SUITE, actor: ACTOR }), (e: unknown) => e instanceof PublicationError && e.code === 'writes-disabled');
    const w = harness();
    await ready(w, RUN_A, ['TC-001']);
    const p2 = await w.planner.build({ storyId: STORY, runId: RUN_A, request: { suite: 503 }, actor: ACTOR });
    await assert.rejects(w.executor.apply({ storyId: STORY, publicationId: p2.publicationId, apply: false, confirmSuiteId: SELECTED_SUITE, actor: ACTOR }), /--apply/);
    await assert.rejects(w.executor.apply({ storyId: STORY, publicationId: p2.publicationId, apply: true, confirmSuiteId: SELECTED_SUITE, actor: ACTOR }), (e: unknown) => e instanceof PublicationError && e.code === 'unauthorized');
    assert.equal(workItemWrites(h.fake).length + workItemWrites(w.fake).length, 0);
    assert.equal(w.writer.sessions.length, 0);
  });

  it('follows a Related link convention learned from the story and verifies it by reading back', async () => {
    const h = harness();
    // A project whose cases relate to stories with System.LinkTypes.Related instead of parent/child.
    h.fake.items.get(STORY)!.relations = [{ rel: 'System.LinkTypes.Related', url: wiUrl(1004) }];
    h.fake.items.get(1004)!.relations = [{ rel: 'System.LinkTypes.Related', url: wiUrl(STORY) }];
    await ready(h, RUN_A, ['TC-001']);
    const plan = await approvedPlan(h);
    assert.equal(plan.conventions.relationship.rel, 'System.LinkTypes.Related');
    assert.deepEqual(plan.conventions.relationship.counts, { 'System.LinkTypes.Related': 1 });
    const r = await h.executor.apply({ storyId: STORY, publicationId: plan.publicationId, apply: true, confirmSuiteId: SELECTED_SUITE, actor: ACTOR });
    assert.equal(r.status, 'complete', JSON.stringify(r, null, 2));
    const links = h.writer.sessions.flat().filter((op) => op.tool === LINK_TOOL);
    assert.equal(links.length, 1);
    assert.equal((links[0].input as Json).linkType, 'related');
    const created = [...h.fake.items.keys()].filter((id) => id >= 7000);
    assert.equal(created.length, 1);
    assert.ok(h.fake.items.get(created[0])!.relations.some((x) => x.rel === 'System.LinkTypes.Related' && x.url.endsWith(`/${STORY}`)));
    assert.ok(!h.fake.items.get(created[0])!.relations.some((x) => x.rel.startsWith('System.LinkTypes.Hierarchy')), 'no parent link is added');
    assert.equal(r.cases[0].verification, 'verified');
  });

  it('links generated cases to the story by the default link type when no convention is observed', async () => {
    const h = harness();
    h.fake.items.get(STORY)!.relations = [];
    h.fake.items.get(1004)!.relations = [];
    await ready(h, RUN_A, ['TC-001']);
    const plan = await approvedPlan(h);
    assert.equal(plan.conventions.relationship.rel, 'System.LinkTypes.Related');
    assert.equal(plan.conventions.relationship.source, 'default');
    assert.ok(plan.warnings.some((w) => /linked with the default System\.LinkTypes\.Related \(SM1_DEFAULT_LINK_TYPE\)/.test(w)));
    assert.equal(plan.cases[0].relationship.status, 'required');
    const r = await h.executor.apply({ storyId: STORY, publicationId: plan.publicationId, apply: true, confirmSuiteId: SELECTED_SUITE, actor: ACTOR });
    assert.equal(r.status, 'complete', JSON.stringify(r, null, 2));
    const links = h.writer.sessions.flat().filter((op) => op.tool === LINK_TOOL);
    assert.deepEqual(links.map((op) => (op.input as Json).linkType), ['related']);
    const created = [...h.fake.items.keys()].filter((id) => id >= 7000);
    assert.ok(h.fake.items.get(created[0])!.relations.some((x) => x.rel === 'System.LinkTypes.Related' && x.url.endsWith(`/${STORY}`)));
  });

  it('re-links a published case when its link was removed and the link type changed, never trusting an earlier recorded link', async () => {
    const h = harness();
    h.fake.items.get(STORY)!.relations = [];
    h.fake.items.get(1004)!.relations = [];
    await ready(h, RUN_A, ['TC-001']);
    const first = await approvedPlan(h);
    assert.equal((await h.executor.apply({ storyId: STORY, publicationId: first.publicationId, apply: true, confirmSuiteId: SELECTED_SUITE, actor: ACTOR })).status, 'complete');
    const id = [...h.fake.items.keys()].filter((x) => x >= 7000)[0];
    // A person removes the story links in ADO, then SM1_DEFAULT_LINK_TYPE is changed to tests.
    h.fake.items.get(id)!.relations = h.fake.items.get(id)!.relations.filter((x) => !x.url.endsWith(`/${STORY}`));
    h.fake.items.get(STORY)!.relations = h.fake.items.get(STORY)!.relations.filter((x) => !x.url.endsWith(`/${id}`));
    const config = { ...h.config, publish: { ...h.config.publish, defaultLinkRel: 'Microsoft.VSTS.Common.TestedBy-Reverse' } };
    const planner = new PublicationPlanner({ config, tmConfig: h.tmConfig, adoTargets: h.adoTargets, client: h.client, tm: h.tm, workspaces: h.workspaces, registry: h.registry });
    const executor = new PublicationExecutor({ config, tmConfig: h.tmConfig, adoTargets: h.adoTargets, client: h.client, tm: h.tm, workspaces: h.workspaces, registry: h.registry, planner, writer: h.writer });
    const second = await approvedPlan({ ...h, planner, executor });
    const pc = second.cases.find((c) => c.localCaseId === 'TC-001')!;
    assert.equal(pc.action, 'already-published');
    assert.equal(second.conventions.relationship.rel, 'Microsoft.VSTS.Common.TestedBy-Reverse');
    assert.equal(pc.relationship.status, 'needs-approval', 'a missing link is not reported as present');
    const before = h.writer.sessions.length;
    const r = await executor.apply({ storyId: STORY, publicationId: second.publicationId, apply: true, confirmSuiteId: SELECTED_SUITE, actor: ACTOR });
    assert.equal(r.status, 'complete', JSON.stringify(r, null, 2));
    const links = h.writer.sessions.slice(before).flat().filter((op) => op.tool === LINK_TOOL);
    assert.deepEqual(links.map((op) => (op.input as Json).linkType), ['tests'], 'the link is created again, not copied from the earlier publication');
    assert.ok(h.fake.items.get(id)!.relations.some((x) => x.rel === 'Microsoft.VSTS.Common.TestedBy-Reverse' && x.url.endsWith(`/${STORY}`)));
    assert.match(r.cases.find((c) => c.localCaseId === 'TC-001')!.ops.link!.detail, /TestedBy-Reverse, verified on the case and on the story/);
  });

  it('uses the default for tied evidence only when it is one of the tied relations; none restores the blocker', async () => {
    const tie = (h: H): void => {
      h.fake.items.get(STORY)!.relations = [{ rel: 'System.LinkTypes.Related', url: wiUrl(1004) }];
      h.fake.items.get(1004)!.relations = [{ rel: 'System.LinkTypes.Hierarchy-Reverse', url: wiUrl(STORY) }];
    };
    const a = harness();
    tie(a);
    await ready(a, RUN_A, ['TC-001']);
    const pa = await a.planner.build({ storyId: STORY, runId: RUN_A, request: { suite: 503 }, actor: ACTOR });
    assert.equal(pa.conventions.relationship.rel, 'System.LinkTypes.Related');
    assert.equal(pa.conventions.relationship.source, 'default');
    assert.ok(!codes(pa).includes('relationship-unknown'));

    const b = harness({ env: { SM1_DEFAULT_LINK_TYPE: 'tests' } });
    tie(b);
    await ready(b, RUN_A, ['TC-001']);
    const pb = await b.planner.build({ storyId: STORY, runId: RUN_A, request: { suite: 503 }, actor: ACTOR });
    assert.equal(pb.conventions.relationship.rel, null);
    assert.ok(codes(pb).includes('relationship-unknown'));
    assert.ok(pb.warnings.some((w) => /not among the tied observed relationships/.test(w)));

    const c = harness({ env: { SM1_DEFAULT_LINK_TYPE: 'none' } });
    c.fake.items.get(STORY)!.relations = [];
    c.fake.items.get(1004)!.relations = [];
    await ready(c, RUN_A, ['TC-001']);
    const pc = await c.planner.build({ storyId: STORY, runId: RUN_A, request: { suite: 503 }, actor: ACTOR });
    assert.ok(codes(pc).includes('relationship-unknown'));
    assert.throws(() => harness({ env: { SM1_DEFAULT_LINK_TYPE: 'child' } }), /SM1_DEFAULT_LINK_TYPE must be one of related, parent, tests, none/);
  });

  it('publishes approved cases, extends only approved targets and persists the registry', async () => {
    const h = harness();
    await ready(h);
    const plan = await approvedPlan(h, { extend: [1004] });
    const r = await h.executor.apply({ storyId: STORY, publicationId: plan.publicationId, apply: true, confirmSuiteId: SELECTED_SUITE, actor: ACTOR });
    assert.equal(r.status, 'complete', JSON.stringify(r, null, 2));
    assert.ok(r.cases.every((c) => c.outcome === 'published' && c.verification === 'verified' && c.testPointIds.length > 0));
    const created = [...h.fake.items.keys()].filter((id) => id >= 7000);
    assert.equal(created.length, 4, 'TC-001, 003, 004 and 005 created; TC-002 extended 1004');
    for (const id of created) {
      const w = h.fake.items.get(id)!;
      assert.ok(w.relations.some((x) => x.rel === 'System.LinkTypes.Hierarchy-Reverse' && x.url.endsWith(`/${STORY}`)));
      assert.ok(h.fake.membership.get(503)!.includes(id));
    }
    assert.equal(parseTestSteps(String(h.fake.items.get(1004)!.fields['Microsoft.VSTS.TCM.Steps'])).steps.length, 2);
    const reg = h.registry.read(STORY);
    assert.equal(reg.entries.length, 5);
    for (const e of reg.entries) {
      assert.equal(e.status, 'published');
      assert.equal(e.verification, 'verified');
      assert.equal(e.suiteId, 503);
      assert.ok(e.adoTestCaseId);
      assert.ok(e.testPointIds.length > 0);
      assert.equal(e.publicationKey, publicationKeyOf(STORY, RUN_A, e.localCaseId));
      assert.ok(e.lastSyncedAdoRev);
    }
    assert.ok(h.workspaces.require(STORY, RUN_A).cases.every((c) => c.state === 'Published' && c.publication?.adoTestCaseId));
    assert.ok(!h.fake.requests.some((q) => q.method === 'DELETE'), 'never deletes');
    assert.ok(existsSync(h.executor.resultsFile(STORY, plan.publicationId)));
    // Ops actually sent through the writer match the approved plan exactly.
    const sent = h.writer.sessions.flat();
    for (const pc of plan.cases.filter((c) => c.create)) assert.ok(sent.some((o) => sameArgs(normalizeArgs(o.input), normalizeArgs(pc.create!.input))));
  });

  it('skips an unapproved extension and never modifies the existing case', async () => {
    const h = harness();
    await ready(h, RUN_A, ['TC-002']);
    const plan = await approvedPlan(h);
    const before = JSON.stringify(h.fake.items.get(1004));
    const r = await h.executor.apply({ storyId: STORY, publicationId: plan.publicationId, apply: true, confirmSuiteId: SELECTED_SUITE, actor: ACTOR });
    assert.equal(r.cases[0].outcome, 'skipped');
    assert.equal(JSON.stringify(h.fake.items.get(1004)), before);
    assert.equal(h.writer.sessions.length, 0);
  });

  it('does not overwrite an existing case that changed after the preview', async () => {
    const h = harness();
    await ready(h, RUN_A, ['TC-002']);
    const plan = await approvedPlan(h, { extend: [1004] });
    h.fake.items.get(1004)!.rev = 4;
    const r = await h.executor.apply({ storyId: STORY, publicationId: plan.publicationId, apply: true, confirmSuiteId: SELECTED_SUITE, actor: ACTOR });
    assert.equal(r.cases[0].outcome, 'failed');
    assert.match(r.cases[0].ops.extend!.detail, /changed since the preview/);
    assert.equal(parseTestSteps(String(h.fake.items.get(1004)!.fields['Microsoft.VSTS.TCM.Steps'])).steps.length, 1);
  });

  it('refuses stale case revisions after approval', async () => {
    const h = harness();
    await ready(h, RUN_A, ['TC-001']);
    const plan = await approvedPlan(h);
    const ws = h.workspaces.require(STORY, RUN_A);
    const c = caseOf(h, RUN_A, 'TC-001');
    await h.workspaces.editCase(STORY, RUN_A, { actor: ACTOR, expectedRevision: ws.revision, localCaseId: 'TC-001', expectedCaseRevision: c.revision, content: { ...c.case, title: 'Changed after approval' } });
    await assert.rejects(h.executor.apply({ storyId: STORY, publicationId: plan.publicationId, apply: true, confirmSuiteId: SELECTED_SUITE, actor: ACTOR }), (e: unknown) => e instanceof PublicationError && e.code === 'stale');
    assert.equal(h.writer.sessions.length, 0);
  });

  it('refuses when the story changed after the preview', async () => {
    const h = harness();
    await ready(h, RUN_A, ['TC-001']);
    const plan = await approvedPlan(h);
    h.fake.items.get(STORY)!.rev = 8;
    await assert.rejects(h.executor.apply({ storyId: STORY, publicationId: plan.publicationId, apply: true, confirmSuiteId: SELECTED_SUITE, actor: ACTOR }), /Story 1001 changed/);
  });

  it('publishes a story that lives in another project: the plan warns, every write names the destination project and the link is verified', async () => {
    const h = harness();
    h.fake.items.get(STORY)!.fields['System.TeamProject'] = 'SourceProject';
    await ready(h, RUN_A, ['TC-001']);
    const plan = await approvedPlan(h, { request: {}, suiteCreation: true });
    assert.ok(plan.warnings.some((w) => /The story is in project SourceProject; the destination plan is in project ExampleProject\. Links will cross projects\./.test(w)));
    assert.deepEqual(plan.blockers, [], 'a story in another project is a warning, not a blocker');
    assert.equal(plan.story.project, 'SourceProject');
    assert.equal(plan.destination.project, 'ExampleProject');
    const r = await h.executor.apply({ storyId: STORY, publicationId: plan.publicationId, apply: true, confirmSuiteId: SELECTED_SUITE, actor: ACTOR });
    assert.equal(r.status, 'complete', JSON.stringify(r.errors));
    assert.equal(r.cases[0].outcome, 'published');
    assert.equal(r.cases[0].verification, 'verified');
    // Every operation sent for writing names the destination project, never the story's.
    const sent = h.writer.sessions.flat();
    assert.ok(sent.length > 0);
    assert.ok(sent.every((o) => (o.input as Json).project === 'ExampleProject'), JSON.stringify(sent.map((o) => (o.input as Json).project)));
    // The new case is linked to the story and sits in the child suite created under the selected parent.
    const created = [...h.fake.items.keys()].filter((id) => id >= 7000);
    assert.equal(created.length, 1);
    assert.ok(h.fake.items.get(created[0])!.relations.some((x) => x.url.endsWith(`/${STORY}`)), 'linked to the story');
    const suite = h.fake.suites.find((s) => s.name === 'Widgets')!;
    assert.equal(suite.parentSuite?.id, 502);
    assert.ok(h.fake.membership.get(suite.id)!.includes(created[0]));
    assert.ok(!h.fake.requests.some((q) => q.method === 'DELETE'));
  });

  it('creates the approved new suite before the cases', async () => {
    const h = harness();
    await ready(h, RUN_A, ['TC-001']);
    const plan = await approvedPlan(h, { request: {}, suiteCreation: true });
    const r = await h.executor.apply({ storyId: STORY, publicationId: plan.publicationId, apply: true, confirmSuiteId: SELECTED_SUITE, actor: ACTOR });
    assert.equal(r.status, 'complete', JSON.stringify(r.errors));
    assert.equal(r.suite.created, true);
    const suite = h.fake.suites.find((s) => s.name === 'Widgets')!;
    assert.equal(suite.parentSuite?.id, 502);
    assert.equal(h.registry.read(STORY).suites[0].suiteId, suite.id);
    assert.equal(h.registry.read(STORY).entries[0].suiteId, suite.id);
  });

  it('records partial failures and resumes without creating duplicates', async () => {
    const h = harness();
    await ready(h, RUN_A, ['TC-001', 'TC-003', 'TC-004']);
    const plan = await approvedPlan(h);
    h.writer.failOps.add('create-TC-003');
    const r1 = await h.executor.apply({ storyId: STORY, publicationId: plan.publicationId, apply: true, confirmSuiteId: SELECTED_SUITE, actor: ACTOR });
    assert.equal(r1.status, 'partial');
    assert.equal(caseOf(h, RUN_A, 'TC-003').state, 'PublicationFailed');
    assert.equal(caseOf(h, RUN_A, 'TC-001').state, 'Published');
    assert.equal(h.registry.read(STORY).entries.find((e) => e.localCaseId === 'TC-003')?.ops.create?.status, 'failed');
    h.writer.failOps.clear();

    const resume = await approvedPlan(h);
    assert.deepEqual(resume.cases.map((c) => [c.localCaseId, c.action]), [['TC-003', 'create'], ['TC-001', 'already-published'], ['TC-004', 'already-published']]);
    const r2 = await h.executor.apply({ storyId: STORY, publicationId: resume.publicationId, apply: true, confirmSuiteId: SELECTED_SUITE, actor: ACTOR });
    assert.equal(r2.status, 'complete', JSON.stringify(r2, null, 2));
    assert.equal([...h.fake.items.keys()].filter((id) => id >= 7000).length, 3, 'exactly one work item per case');
    assert.deepEqual(h.writer.sessions.at(-2)!.map((o) => o.opId), ['create-TC-003'], 'the resume only retries the failed create');
  });

  it('reconciles a work item created before a crash by its marker', async () => {
    const h = harness();
    await ready(h, RUN_A, ['TC-001']);
    const plan = await approvedPlan(h);
    h.writer.loseOutcome.add('create-TC-001');
    const r1 = await h.executor.apply({ storyId: STORY, publicationId: plan.publicationId, apply: true, confirmSuiteId: SELECTED_SUITE, actor: ACTOR });
    assert.equal(r1.cases[0].ops.create?.status, 'done', 'found by marker even though the session reported nothing');
    // Simulate a lost registry entry: the marker still prevents a second create.
    writeFileSync(h.registry.file(STORY), JSON.stringify({ schemaVersion: '1.0', storyId: STORY, entries: [], suites: [], updatedAt: '2026-01-01T00:00:00Z' }));
    const ws = h.workspaces.require(STORY, RUN_A);
    const c = caseOf(h, RUN_A, 'TC-001');
    if (c.state === 'Published') {
      // Published cases are planned as already-published from the registry; without it the marker is used.
      const p2 = await h.planner.build({ storyId: STORY, runId: RUN_A, request: { suite: 503 }, actor: ACTOR });
      assert.equal(p2.cases.length, 0, `nothing new to publish (${ws.revision})`);
    }
    const hits = await h.planner.findMarkers([publicationMarker(STORY, publicationKeyOf(STORY, RUN_A, 'TC-001'))]);
    assert.equal([...hits.values()][0].length, 1);
    assert.equal([...h.fake.items.keys()].filter((id) => id >= 7000).length, 1);
  });

  it('adopts a marked work item from an interrupted attempt instead of creating another', async () => {
    const h = harness();
    await ready(h, RUN_A, ['TC-001']);
    const marker = publicationMarker(STORY, publicationKeyOf(STORY, RUN_A, 'TC-001'));
    const c = caseOf(h, RUN_A, 'TC-001');
    const id = h.fake.createWorkItem('Test Case', [{ name: 'System.Title', value: c.case.title }, { name: 'System.Tags', value: marker }, { name: 'Microsoft.VSTS.TCM.Steps', value: buildStepsXml(c.case.steps) }]);
    const plan = await approvedPlan(h);
    assert.equal(plan.cases[0].action, 'adopt');
    assert.deepEqual(plan.cases[0].adoTestCaseIds, [id]);
    const r = await h.executor.apply({ storyId: STORY, publicationId: plan.publicationId, apply: true, confirmSuiteId: SELECTED_SUITE, actor: ACTOR });
    assert.equal(r.status, 'complete', JSON.stringify(r, null, 2));
    assert.equal(h.writer.sessions.flat().filter((o) => o.opId.startsWith('create-')).length, 0);
  });

  it('prevents cross-run duplicates by content hash', async () => {
    const h = harness();
    await ready(h, RUN_A, ['TC-001']);
    const plan = await approvedPlan(h);
    await h.executor.apply({ storyId: STORY, publicationId: plan.publicationId, apply: true, confirmSuiteId: SELECTED_SUITE, actor: ACTOR });
    writeRun(h.config, RUN_B);
    await h.workspaces.init(STORY, RUN_B, ACTOR);
    await approve(h, RUN_B, ['TC-001']);
    const p2 = await h.planner.build({ storyId: STORY, runId: RUN_B, request: { suite: 503 }, actor: ACTOR });
    assert.equal(p2.cases[0].action, 'already-published');
    assert.match(p2.cases[0].notes.join(' '), /already published/);
  });
});

// ------------------------------------------------------------------ design readiness (R.7B.4)

describe('publishing destination selected for the run (plan and parent suite)', () => {
  const writesOf = (h: H): number => workItemWrites(h.fake).length;

  it('refuses to build a plan for a run with no selected destination, and writes nothing', async () => {
    const h = harness({ selectDestination: false });
    writeRun(h.config, RUN_A);
    await h.workspaces.init(STORY, RUN_A, ACTOR);
    await approve(h, RUN_A, ['TC-001']);
    await assert.rejects(h.planner.build({ storyId: STORY, runId: RUN_A, request: {}, actor: ACTOR }), (e: unknown) => (e as { code?: string }).code === 'not-selected');
    assert.equal(writesOf(h), 0);
  });

  it('records the selection in the plan and uses the selected suite as the parent of a new suite', async () => {
    const h = harness();
    await ready(h, RUN_A, ['TC-001']);
    const selection = h.adoTargets.require(STORY, RUN_A);
    const plan = await h.planner.build({ storyId: STORY, runId: RUN_A, request: { newSuiteName: 'Story specific suite' }, actor: ACTOR });
    assert.deepEqual(plan.blockers, []);
    assert.deepEqual(plan.adoTarget, { revision: selection.revision, contentSha256: selection.contentSha256, planId: 500, suiteId: SELECTED_SUITE, suitePath: selection.content.suitePath });
    assert.equal(plan.destination.mode, 'new');
    assert.equal(plan.destination.parentSuite?.id, SELECTED_SUITE);
    assert.equal(plan.destination.proposedSuite?.parentId, SELECTED_SUITE, 'the story-specific suite is created under the selected suite');
    assert.equal(plan.writes.suiteCreation, true);
    assert.equal(writesOf(h), 0, 'planning writes nothing');
  });

  it('blocks a suite or a parent outside the selected suite', async () => {
    const h = harness();
    await ready(h, RUN_A, ['TC-001']);
    const outside = await h.planner.build({ storyId: STORY, runId: RUN_A, request: { suite: 506 }, actor: ACTOR });
    assert.deepEqual(codes(outside), ['destination']);
    assert.match(outside.blockers[0].message, /outside the selected parent suite/);
    const parent = await h.planner.build({ storyId: STORY, runId: RUN_A, request: { newSuiteName: 'Elsewhere', parentSuite: 506 }, actor: ACTOR });
    assert.deepEqual(codes(parent), ['destination']);
    assert.match(parent.blockers[0].message, /new suite is created only under the selected suite/);
    const inside = await h.planner.build({ storyId: STORY, runId: RUN_A, request: { suite: 503 }, actor: ACTOR });
    assert.deepEqual(inside.blockers, []);
    const selected = await h.planner.build({ storyId: STORY, runId: RUN_A, request: { suite: SELECTED_SUITE }, actor: ACTOR });
    assert.deepEqual(selected.blockers, [], 'the selected suite itself is a valid target');
  });

  it('refuses the plan when the plan name changed in Azure DevOps after the selection', async () => {
    const h = harness();
    await ready(h, RUN_A, ['TC-001']);
    h.fake.plan.name = 'Renamed Plan';
    await assert.rejects(h.planner.build({ storyId: STORY, runId: RUN_A, request: { suite: 503 }, actor: ACTOR }), (e: unknown) => (e as { code?: string }).code === 'drift');
    assert.equal(writesOf(h), 0);
  });

  it('apply needs the typed ID of the selected suite and writes nothing without it', async () => {
    const h = harness();
    await ready(h, RUN_A, ['TC-001']);
    const plan = await approvedPlan(h);
    for (const wrong of [503, 506, 1, undefined as unknown as number]) {
      await assert.rejects(h.executor.apply({ storyId: STORY, publicationId: plan.publicationId, apply: true, confirmSuiteId: wrong, actor: ACTOR }), (e: unknown) => e instanceof PublicationError && /typed suite ID does not match/.test(e.message));
    }
    assert.equal(workItemWrites(h.fake).length, 0);
    assert.equal(h.writer.sessions.length, 0);
    const done = await h.executor.apply({ storyId: STORY, publicationId: plan.publicationId, apply: true, confirmSuiteId: SELECTED_SUITE, actor: ACTOR });
    assert.equal(done.status, 'complete');
  });

  it('refuses to apply when the selected destination changed after the preview, or its plan name drifted', async () => {
    const h = harness();
    await ready(h, RUN_A, ['TC-001']);
    const plan = await approvedPlan(h);
    // The person selects another suite of the same plan before anything was written: the approved plan is stale.
    await selectTarget(h.adoTargets, RUN_A, { suiteId: 503 });
    await assert.rejects(h.executor.apply({ storyId: STORY, publicationId: plan.publicationId, apply: true, confirmSuiteId: 503, actor: ACTOR }), (e: unknown) => e instanceof PublicationError && e.code === 'stale' && /destination of this run changed/.test(e.message));
    assert.equal(workItemWrites(h.fake).length, 0);
    // Back to the original selection: a new revision, so the old plan still does not match it.
    await selectTarget(h.adoTargets, RUN_A, { suiteId: SELECTED_SUITE });
    await assert.rejects(h.executor.apply({ storyId: STORY, publicationId: plan.publicationId, apply: true, confirmSuiteId: SELECTED_SUITE, actor: ACTOR }), (e: unknown) => e instanceof PublicationError && e.code === 'stale');
    // A new preview and approval binds to the current revision; a renamed plan then refuses the write.
    const fresh = await approvedPlan(h);
    h.fake.plan.name = 'Renamed Plan';
    await assert.rejects(h.executor.apply({ storyId: STORY, publicationId: fresh.publicationId, apply: true, confirmSuiteId: SELECTED_SUITE, actor: ACTOR }), (e: unknown) => (e as { code?: string }).code === 'drift');
    assert.equal(workItemWrites(h.fake).length, 0);
    assert.equal(h.writer.sessions.length, 0);
  });

  it('applies a historical plan that has no destination record when its suite lies inside the selected suite, and refuses one outside it', async () => {
    const h = harness();
    await ready(h, RUN_A, ['TC-001']);
    const plan = await h.planner.build({ storyId: STORY, runId: RUN_A, request: { suite: 503 }, actor: ACTOR });
    const file = path.join(h.planner.dir(STORY, plan.publicationId), 'publication-plan.json');
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Json;
    delete raw.adoTarget;
    writeFileSync(file, JSON.stringify(raw, null, 2));
    const { sha256 } = h.planner.readPlan(STORY, plan.publicationId);
    h.planner.approve({ storyId: STORY, publicationId: plan.publicationId, planSha256: sha256, actor: ACTOR });
    // The selection moves to the other application suite: the plan's suite is no longer inside it.
    await selectTarget(h.adoTargets, RUN_A, { suiteId: 506 });
    await assert.rejects(h.executor.apply({ storyId: STORY, publicationId: plan.publicationId, apply: true, confirmSuiteId: 506, actor: ACTOR }), (e: unknown) => e instanceof PublicationError && /not inside the selected suite/.test(e.message));
    assert.equal(workItemWrites(h.fake).length, 0);
    await selectTarget(h.adoTargets, RUN_A, { suiteId: SELECTED_SUITE });
    const done = await h.executor.apply({ storyId: STORY, publicationId: plan.publicationId, apply: true, confirmSuiteId: SELECTED_SUITE, actor: ACTOR });
    assert.equal(done.status, 'complete');
  });

  it('once a publication has written, the run keeps its destination', async () => {
    const h = harness();
    await ready(h, RUN_A, ['TC-001']);
    const plan = await approvedPlan(h);
    assert.equal((await h.executor.apply({ storyId: STORY, publicationId: plan.publicationId, apply: true, confirmSuiteId: SELECTED_SUITE, actor: ACTOR })).status, 'complete');
    await assert.rejects(selectTarget(h.adoTargets, RUN_A, { suiteId: 506 }), (e: unknown) => (e as { code?: string }).code === 'locked');
    assert.equal(h.adoTargets.require(STORY, RUN_A).content.suiteId, SELECTED_SUITE);
  });
});

describe('design readiness presentation (R.7B.4)', () => {
  const readiness = (h: H, runId = RUN_A) => {
    const view = readRunView(h.config.artifactRoot, STORY, runId);
    const ws = h.workspaces.read(STORY, runId);
    return designReadiness(view, ws, ws ? h.workspaces.evaluate(ws) : null, h.registry.read(STORY).entries);
  };

  it('keeps a complete pipeline complete while showing its blocked cases and that it is not ready', () => {
    const h = harness();
    const design = validDesign();
    (design.testCases as Json[])[3].blockers = ['The referenced data is not known to exist.'];
    (design.coverage as Json[]).find((c) => c.targetId === 'REQ-002')!.status = 'blocked';
    writeRun(h.config, RUN_A, { design });
    const before = readFileSync(path.join(h.config.artifactRoot, String(STORY), RUN_A, 'run.json'), 'utf8');
    const r = readiness(h);
    assert.equal(r.pipeline.status, 'complete');
    assert.equal(r.pipeline.complete, true);
    assert.deepEqual(r.cases.blocked, ['TC-004']);
    assert.equal(r.coverage.claims.blocked, 1);
    assert.ok(r.attention.some((a) => /1 blocked case: TC-004/.test(a)));
    assert.match(r.headline, /^Pipeline complete; design not reviewed yet \(no review workspace\), with \d+ items needing attention\. Not ready for publication\.$/);
    assert.equal(r.approval.state, 'no-workspace');
    assert.equal(readFileSync(path.join(h.config.artifactRoot, String(STORY), RUN_A, 'run.json'), 'utf8'), before, 'nothing is written');
  });

  it('shows unresolved review findings of a complete run', async () => {
    const h = harness();
    writeRun(h.config, RUN_A);
    assert.deepEqual([readiness(h).findings.source, readiness(h).findings.open, readiness(h).findings.minor], ['review', 1, 1]);
    await h.workspaces.init(STORY, RUN_A, ACTOR);
    const r = readiness(h);
    assert.equal(r.findings.source, 'workspace');
    assert.equal(r.findings.open, 1);
    assert.ok(r.attention.some((a) => /1 open review finding \(0 major, 1 minor, 0 info\)/.test(a)));
    assert.equal(r.pipeline.status, 'complete');
  });

  it('reports an incomplete pipeline as incomplete', () => {
    const h = harness();
    writeRun(h.config, RUN_A, { status: 'incomplete' });
    const r = readiness(h);
    assert.equal(r.pipeline.complete, false);
    assert.match(r.headline, /^Pipeline incomplete; /);
    assert.ok(r.attention[0].startsWith('The pipeline is incomplete'));
  });

  it('shows a valid design awaiting human approval', async () => {
    const h = harness();
    writeRun(h.config, RUN_A);
    await h.workspaces.init(STORY, RUN_A, ACTOR);
    const r = readiness(h);
    assert.equal(r.structure.valid, true);
    assert.deepEqual(r.approval, { state: 'none', approved: 0, active: 5 });
    assert.match(r.headline, /design awaiting human approval/);
    assert.equal(r.publication.state, 'not-ready');
    assert.ok(r.publication.reasons.includes('No case is approved.'));
  });

  it('does not present individually approved cases as a resolved design', async () => {
    const h = harness();
    await ready(h, RUN_A, ['TC-001', 'TC-002']);
    const r = readiness(h);
    assert.deepEqual(r.approval, { state: 'partial', approved: 2, active: 5 });
    assert.match(r.headline, /2 of 5 cases approved, with \d+ items? needing attention/);
    assert.ok(r.attention.some((a) => /open review finding/.test(a)));
    assert.ok(r.attention.some((a) => /assumption-dependent candidate: TC-005; they confirm no coverage/.test(a)));
    assert.equal(r.publication.state, 'approved-cases-available', 'approved cases can be previewed; the preview still decides');
  });

  it('reports current-rule coverage concerns of a historical design without calling it invalid', () => {
    const h = harness();
    const design = validDesign();
    (design.coverage as Json[]).find((c) => c.targetId === 'REQ-003')!.status = 'partial';
    writeRun(h.config, RUN_A, { design, coverageRules: 1 });
    const r = readiness(h);
    assert.equal(r.structure.coverageRules, 1, 'a run recorded under rules 1 is judged under rules 1');
    assert.equal(r.structure.valid, true);
    assert.deepEqual(r.coverage.concerns.map((c) => c.targetId), ['REQ-003']);
    assert.ok(r.attention.some((a) => /would not satisfy the current coverage rules \(version 2\); the design stays valid under rules version 1/.test(a)));
  });

  it('flags cases with local references and approved create content that the preview would block', async () => {
    const h = harness();
    const design = validDesign();
    (design.testCases as Json[])[0].preconditions = ['Run TC-003 first.'];
    writeRun(h.config, RUN_A, { design });
    await h.workspaces.init(STORY, RUN_A, ACTOR);
    await approve(h, RUN_A, ['TC-001']);
    const r = readiness(h);
    assert.deepEqual(r.cases.localReferences, ['TC-001']);
    assert.equal(r.publication.state, 'not-ready');
    assert.ok(r.publication.reasons.some((x) => /Approved case TC-001 would publish local case references/.test(x)));
  });
});

// ------------------------------------------------------------------ story link verification (R.7B.4)

describe('story link verification from both ends (R.7B.4)', () => {
  // The fixture convention: the case shows Hierarchy-Reverse to the story, the story Hierarchy-Forward.
  const CASE_SIDE = 'System.LinkTypes.Hierarchy-Reverse';
  const STORY_SIDE = 'System.LinkTypes.Hierarchy-Forward';
  const addRel = (h: H, from: number, rel: string, to: number): void => { h.fake.items.get(from)!.relations.push({ rel, url: wiUrl(to) }); };
  const linkWrites = (h: H): number => h.writer.sessions.flat().filter((op) => op.tool === LINK_TOOL).length;

  async function publishTc1(h: H, faultyLink?: (caseId: number, storyId: number) => void) {
    if (faultyLink) h.fake.link = (caseId: number, storyId: number) => faultyLink(caseId, storyId);
    await ready(h, RUN_A, ['TC-001']);
    const plan = await approvedPlan(h);
    const r = await h.executor.apply({ storyId: STORY, publicationId: plan.publicationId, apply: true, confirmSuiteId: SELECTED_SUITE, actor: ACTOR });
    const tc1 = r.cases.find((c) => c.localCaseId === 'TC-001')!;
    const entry = h.registry.read(STORY).entries.find((e) => e.localCaseId === 'TC-001')!;
    return { r, tc1, entry, id: tc1.adoTestCaseIds[0] };
  }

  it('records a link only when the case and the story both show it (correct reciprocal)', async () => {
    const h = harness();
    const { r, tc1, entry } = await publishTc1(h);
    assert.equal(r.status, 'complete', JSON.stringify(r.errors));
    assert.equal(tc1.ops.link?.status, 'done');
    assert.match(tc1.ops.link!.detail, /Hierarchy-Reverse, verified on the case and on the story/);
    assert.equal(entry.ops.link?.status, 'done');
  });

  it('reports a link the story does not show as unresolved, not linked, and does not write it again', async () => {
    // The R.7B.4 live pattern: the case side is reported, the story never shows the reciprocal.
    const h = harness();
    const { r, tc1, entry } = await publishTc1(h, (caseId, storyId) => addRel(h, caseId, CASE_SIDE, storyId));
    assert.equal(tc1.ops.link?.status, 'unverified');
    assert.match(tc1.ops.link!.detail, /story does not show the reciprocal System\.LinkTypes\.Hierarchy-Forward; unresolved, not recorded as linked/);
    assert.equal(tc1.verification, 'unverified');
    assert.equal(tc1.outcome, 'failed');
    assert.notEqual(r.status, 'complete');
    assert.equal(entry.ops.link?.status, 'unverified');
    assert.equal(linkWrites(h), 1, 'no blind retry');
  });

  it('treats a link that only the story shows as unresolved too', async () => {
    const h = harness();
    const { tc1 } = await publishTc1(h, (caseId, storyId) => addRel(h, storyId, STORY_SIDE, caseId));
    assert.equal(tc1.ops.link?.status, 'unverified');
    assert.match(tc1.ops.link!.detail, /the case does not show System\.LinkTypes\.Hierarchy-Reverse/);
  });

  for (const [name, fault] of [
    ['the wrong direction', (h: H, caseId: number, storyId: number) => { addRel(h, caseId, STORY_SIDE, storyId); addRel(h, storyId, CASE_SIDE, caseId); }],
    ['the wrong type (Related instead of Parent)', (h: H, caseId: number, storyId: number) => { addRel(h, caseId, 'System.LinkTypes.Related', storyId); addRel(h, storyId, 'System.LinkTypes.Related', caseId); }],
    ['the wrong story', (h: H, caseId: number) => { addRel(h, caseId, CASE_SIDE, 1005); addRel(h, 1005, STORY_SIDE, caseId); }],
  ] as const) {
    it(`rejects a link of ${name}`, async () => {
      const h = harness();
      const { tc1, entry } = await publishTc1(h, (caseId, storyId) => fault(h, caseId, storyId));
      assert.equal(tc1.ops.link?.status, 'failed');
      assert.match(tc1.ops.link!.detail, /was not found on the case or the story when read back/);
      assert.notEqual(entry.ops.link?.status, 'done');
    });
  }

  it('records an ambiguous read as unresolved without exposing the PAT or retrying the write', async () => {
    const h = harness();
    let failStoryReads = false;
    const route = h.fake.route.bind(h.fake);
    h.fake.route = (req: RecordedRequest) => (failStoryReads && req.method === 'GET' && req.path === `wit/workitems/${STORY}` ? json(500, { message: `server error for ${FAKE_PAT}` }) : route(req));
    const original = h.fake.link.bind(h.fake);
    const { r, tc1 } = await publishTc1(h, (caseId, storyId) => { original(caseId, storyId, CASE_SIDE); failStoryReads = true; });
    assert.equal(tc1.ops.link?.status, 'unverified');
    assert.match(tc1.ops.link!.detail, /could not be read/);
    assert.doesNotMatch(JSON.stringify(r), new RegExp(FAKE_PAT));
    assert.equal(linkWrites(h), 1);
  });

  it('verifies an existing link on both ends and never writes it again', async () => {
    const h = harness();
    await ready(h, RUN_A, ['TC-002']);
    const plan = await approvedPlan(h, { extend: [1004] });
    const r = await h.executor.apply({ storyId: STORY, publicationId: plan.publicationId, apply: true, confirmSuiteId: SELECTED_SUITE, actor: ACTOR });
    const tc2 = r.cases.find((c) => c.localCaseId === 'TC-002')!;
    assert.equal(tc2.ops.link?.status, 'skipped');
    assert.equal(tc2.ops.link?.verified, true);
    assert.match(tc2.ops.link!.detail, /verified on the case and on the story/);
    assert.equal(linkWrites(h), 0);
  });

  it('does not accept an existing link the preview saw on the story when the case no longer shows it', async () => {
    const h = harness();
    await ready(h, RUN_A, ['TC-002']);
    const plan = await approvedPlan(h, { extend: [1004] });
    assert.equal(plan.cases.find((c) => c.localCaseId === 'TC-002')!.relationship.status, 'present', 'the preview reads the story side');
    h.fake.items.get(1004)!.relations = [];
    const r = await h.executor.apply({ storyId: STORY, publicationId: plan.publicationId, apply: true, confirmSuiteId: SELECTED_SUITE, actor: ACTOR });
    const tc2 = r.cases.find((c) => c.localCaseId === 'TC-002')!;
    assert.equal(tc2.ops.link?.status, 'unverified');
    assert.equal(linkWrites(h), 0, 'an unresolved link is reported, not written over');
  });

  it('links an existing reused case only with its own link approval (link-only is separately authorized)', async () => {
    const setup = async () => {
      const h = harness();
      h.fake.items.get(STORY)!.relations = [];
      h.fake.items.get(1004)!.relations = [];
      const design = validDesign();
      (design.testCases as Json[])[1].disposition = 'reuse';
      (design.testCases as Json[])[1].steps = [];
      writeRun(h.config, RUN_A, { design });
      await h.workspaces.init(STORY, RUN_A, ACTOR);
      await approve(h, RUN_A, ['TC-002']);
      const plan = await h.planner.build({ storyId: STORY, runId: RUN_A, request: { suite: 503 }, actor: ACTOR });
      const pc = plan.cases.find((c) => c.localCaseId === 'TC-002')!;
      assert.equal(pc.action, 'reuse');
      assert.deepEqual([pc.relationship.status, pc.relationship.targets], ['needs-approval', [1004]]);
      return { h, plan };
    };
    const without = await setup();
    without.h.planner.approve({ storyId: STORY, publicationId: without.plan.publicationId, planSha256: hashOf(without.plan), actor: ACTOR });
    const r1 = await without.h.executor.apply({ storyId: STORY, publicationId: without.plan.publicationId, apply: true, confirmSuiteId: SELECTED_SUITE, actor: ACTOR });
    assert.match(r1.cases.find((c) => c.localCaseId === 'TC-002')!.ops.link!.detail, /linking existing case 1004 to the story was not approved/);
    assert.equal(linkWrites(without.h), 0, 'plan approval alone does not authorize linking a human-authored case');

    const withLink = await setup();
    withLink.h.planner.approve({ storyId: STORY, publicationId: withLink.plan.publicationId, planSha256: hashOf(withLink.plan), actor: ACTOR, reuseLinkIds: [1004] });
    const r2 = await withLink.h.executor.apply({ storyId: STORY, publicationId: withLink.plan.publicationId, apply: true, confirmSuiteId: SELECTED_SUITE, actor: ACTOR });
    const link = r2.cases.find((c) => c.localCaseId === 'TC-002')!.ops.link!;
    assert.equal(link.status, 'done');
    assert.match(link.detail, /verified on the case and on the story/);
    assert.equal(linkWrites(withLink.h), 1);
    assert.equal(withLink.h.fake.items.get(1004)!.fields['Microsoft.VSTS.TCM.Steps'], buildStepsXml([{ action: 'Open the widget page', expectedResult: 'The widget is shown.' }]), 'linking changes no case content');
  });

  it('does not trust an earlier recorded success that no longer matches the live state', async () => {
    const h = harness();
    const first = await publishTc1(h);
    assert.equal(first.entry.ops.link?.status, 'done');
    // Later, only the story's reciprocal disappears.
    h.fake.items.get(STORY)!.relations = h.fake.items.get(STORY)!.relations.filter((x) => !x.url.endsWith(`/${first.id}`));
    const second = await approvedPlan(h);
    const pc = second.cases.find((c) => c.localCaseId === 'TC-001')!;
    assert.equal(pc.action, 'already-published');
    assert.equal(pc.relationship.status, 'needs-approval', 'the preview sees the story side is missing');
    const r = await h.executor.apply({ storyId: STORY, publicationId: second.publicationId, apply: true, confirmSuiteId: SELECTED_SUITE, actor: ACTOR });
    assert.equal(r.cases.find((c) => c.localCaseId === 'TC-001')!.ops.link?.status, 'unverified');
    assert.equal(h.registry.read(STORY).entries.find((e) => e.localCaseId === 'TC-001')!.ops.link?.status, 'unverified', 'the earlier "done" is replaced by the live state');
    assert.equal(linkWrites(h), 1, 'only the first publication wrote a link');
  });
});

// ------------------------------------------------------------------ guard and write session

function runGuard(dir: string, payload: Json, env: Record<string, string>) {
  const r = spawnSync(process.execPath, [GUARD_SCRIPT], { input: JSON.stringify(payload), env: { PATH: process.env.PATH ?? '', ...env }, encoding: 'utf8' });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr, allowed: r.status === 0 && /"permissionDecision":"allow"/.test(r.stdout) };
}

describe('MCP write guard hook', () => {
  const tool = WRITE_TOOL;
  const op = { opId: 'create-TC-001', tool, input: { action: 'create', project: 'ExampleProject', workItemType: 'Test Case', fields: [{ name: 'System.Title', value: 'A' }] } };
  const setup = (expiresAt = new Date(Date.now() + 60_000).toISOString()) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'sm1-guard-'));
    const content = JSON.stringify({ expiresAt, tools: [tool], operations: [op] });
    const file = path.join(dir, 'authorization.json');
    writeFileSync(file, content);
    return { dir, file, env: { SM1_GUARD_AUTH_FILE: file, SM1_GUARD_AUTH_SHA256: sha(content) } };
  };

  it('allows an exact authorized call once and logs it', () => {
    const s = setup();
    const input = { ...op.input, id: null, fields: [{ name: 'System.Title', value: 'A' }] };
    assert.equal(runGuard(s.dir, { tool_name: tool, tool_input: input, tool_use_id: 't1' }, s.env).allowed, true);
    const again = runGuard(s.dir, { tool_name: tool, tool_input: input, tool_use_id: 't2' }, s.env);
    assert.equal(again.code, 2);
    assert.match(again.stderr, /already been used/);
    const log = readFileSync(path.join(s.dir, 'guard-log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(log.map((e) => e.decision), ['allow', 'deny']);
  });

  it('denies changed arguments, other tools, broad ToolSearch, tampering, expiry and missing configuration', () => {
    const s = setup();
    const deny = (payload: Json, env = s.env) => { const r = runGuard(s.dir, payload, env); assert.equal(r.code, 2, JSON.stringify(payload)); assert.equal(r.allowed, false); return r; };
    deny({ tool_name: tool, tool_input: { ...op.input, workItemType: 'Bug' } });
    deny({ tool_name: tool, tool_input: { ...op.input, fields: [{ name: 'System.Title', value: 'A' }, { name: 'System.State', value: 'Closed' }] } });
    deny({ tool_name: LINK_TOOL, tool_input: { action: 'unlink', id: 1, linkType: 'parent' } });
    deny({ tool_name: `${ADO_TOOL_PREFIX}wit_work_item`, tool_input: { action: 'get', id: 1 } });
    deny({ tool_name: 'Bash', tool_input: { command: 'echo hi' } });
    deny({ tool_name: 'ToolSearch', tool_input: { query: 'azure devops' } });
    deny({ tool_name: 'ToolSearch', tool_input: { query: `select:${tool},${LINK_TOOL}` } });
    assert.equal(runGuard(s.dir, { tool_name: 'ToolSearch', tool_input: { query: `select:${tool}` } }, s.env).code, 0);
    deny({ tool_name: tool, tool_input: op.input }, { ...s.env, SM1_GUARD_AUTH_SHA256: '0'.repeat(64) });
    deny({ tool_name: tool, tool_input: op.input }, {} as typeof s.env);
    const expired = setup(new Date(Date.now() - 1000).toISOString());
    deny({ tool_name: tool, tool_input: op.input }, expired.env);
    deny('not json' as unknown as Json);
  });

  it('TypeScript argument matching agrees with the guard', () => {
    assert.ok(sameArgs(normalizeArgs({ a: 1, b: null, c: [{ x: '2' }] }), normalizeArgs({ c: [{ x: 2 }], a: '1' })));
    assert.ok(!sameArgs(normalizeArgs({ a: 1 }), normalizeArgs({ a: 1, b: 2 })));
  });
});

describe('ClaudeMcpWriter', () => {
  const op = (id: string, extra: Json = {}): McpOperation => ({ opId: id, tool: WRITE_TOOL, input: { action: 'create', project: 'ExampleProject', workItemType: 'Test Case', fields: [{ name: 'System.Title', value: id }], ...extra }, purpose: 'test' });

  it('runs a separate write-scoped session with a pinned authorization file and no PAT', async () => {
    const { root, config } = newRepo();
    let seen: ClaudeRunRequest | null = null;
    const writer = new ClaudeMcpWriter(config, {
      executable: 'claude',
      run: async (req) => {
        seen = req;
        const auth = readFileSync(req.publish!.env.SM1_GUARD_AUTH_FILE, 'utf8');
        assert.equal(sha(auth), req.publish!.env.SM1_GUARD_AUTH_SHA256);
        writeFileSync(path.join(path.dirname(req.publish!.env.SM1_GUARD_AUTH_FILE), 'guard-log.jsonl'), `${JSON.stringify({ tool: WRITE_TOOL, decision: 'allow', reason: 'x', opId: 'op1' })}\n${JSON.stringify({ tool: 'Bash', decision: 'deny', reason: 'not authorized' })}\n`);
        return {
          ok: true, failure: null, init: null, result: null, stderrTail: '', args: [], process: { exitCode: 0, signal: null, timedOut: false, durationMs: 1 },
          toolCalls: [
            { toolUseId: 'a', name: WRITE_TOOL, input: { ...op('op1').input, id: null }, resultText: '{"id":7123,"rev":1}', isError: false },
            { toolUseId: 'b', name: WRITE_TOOL, input: op('rogue').input, resultText: 'denied', isError: true },
          ],
        } satisfies ClaudeRunOutcome;
      },
    });
    const r = await writer.execute(path.join(root, 'session'), [op('op1')]);
    assert.ok(seen);
    const req = seen as ClaudeRunRequest;
    assert.equal(req.toolProfile, 'ado-publish');
    assert.deepEqual(req.publish!.tools, [WRITE_TOOL]);
    assert.equal(req.session?.stage, 'TestPublication', 'trusted job-stage metadata (R.3)');
    assert.match(req.publish!.settingsJson, /PreToolUse/);
    assert.equal(r.outcomes[0].reportedWorkItemId, 7123);
    assert.equal(r.outcomes[0].allowed, true);
    assert.equal(r.unexpectedCalls.length, 1);
    assert.equal(r.guardDenials.length, 1);
    assert.equal(r.ok, false, 'unexpected calls make the session fail');
    const env = buildClaudeEnv({ ...req, baseEnv: { PATH: 'x', ADO_PAT: FAKE_PAT, MY_PAT: FAKE_PAT, HOME: 'h' } });
    assert.equal(env.ADO_PAT, undefined);
    assert.equal(env.MY_PAT, undefined);
    assert.equal(env.SM1_GUARD_AUTH_FILE, req.publish!.env.SM1_GUARD_AUTH_FILE);
    assert.ok(!JSON.stringify(req).includes(FAKE_PAT));
  });

  it('exposes write tools without pre-approving them and disallows every other ADO tool', () => {
    const args = buildClaudeArgs({ executable: 'claude', cwd: '.', prompt: '', appendSystemPrompt: '', jsonSchema: {}, model: 'sonnet', timeoutMs: 1000, maxBudgetUsd: 1, maxMcpOutputTokens: 10_000, toolProfile: 'ado-publish', publish: { tools: [WRITE_TOOL], settingsJson: '{}', env: {} } });
    const value = (flag: string) => args[args.indexOf(flag) + 1];
    assert.equal(value('--allowedTools'), 'ToolSearch');
    assert.ok(value('--disallowedTools').split(',').includes(LINK_TOOL));
    assert.ok(!value('--disallowedTools').split(',').includes(WRITE_TOOL));
    assert.equal(value('--permission-mode'), 'dontAsk');
    assert.throws(() => buildClaudeArgs({ executable: 'claude', cwd: '.', prompt: '', appendSystemPrompt: '', jsonSchema: {}, model: 'sonnet', timeoutMs: 1000, maxBudgetUsd: 1, maxMcpOutputTokens: 10_000, toolProfile: 'ado-publish', publish: { tools: ['Bash'], settingsJson: '{}', env: {} } }), /Unknown ADO tool/);
    assert.throws(() => buildClaudeEnv({ maxMcpOutputTokens: 1, toolProfile: 'ado-publish', publish: { tools: [WRITE_TOOL], settingsJson: '{}', env: { ADO_PAT: 'x' } } }), /Refusing/);
  });

  it('rejects oversized batches, duplicate IDs and the reserved delimiter', async () => {
    const { root, config } = newRepo({ SM1_PUBLISH_MAX_OPS_PER_SESSION: '2' });
    const writer = new ClaudeMcpWriter(config, { run: async () => { throw new Error('must not run'); } });
    await assert.rejects(writer.execute(path.join(root, 's1'), [op('a'), op('b'), op('c')]), /At most 2/);
    await assert.rejects(writer.execute(path.join(root, 's2'), [op('a'), op('a')]), /duplicate/);
    await assert.rejects(writer.execute(path.join(root, 's3'), [op('a', { workItemType: '<<<SM1_END>>>' })]), /reserved delimiter/);
  });
});

describe('ADO formats', () => {
  it('steps XML round-trips through the existing parser, including special characters', () => {
    const steps = [{ action: 'Open <Research> & "Notes"', expectedResult: '' }, { action: "Type 'a < b'", expectedResult: 'Shows a & b\non two lines' }];
    const xml = buildStepsXml(steps);
    assert.match(xml, /^<steps id="0" last="3"><step id="2" type="ActionStep">/);
    assert.match(xml, /<step id="3" type="ValidateStep">/);
    const parsed = parseTestSteps(xml).steps;
    assert.equal(parsed.length, 2);
    assert.equal(parsed[0].action, steps[0].action);
    assert.equal(parsed[1].action, steps[1].action);
    assert.equal(parsed[1].expectedResult.replace(/\s+/g, ' '), 'Shows a & b on two lines');
  });
});

// ------------------------------------------------------------------ CLI

describe('sm1:publish and sm1:workspace CLI', () => {
  const io = () => { const out: string[] = []; const err: string[] = []; return { out, err, io: { out: (t: string) => out.push(t), err: (t: string) => err.push(t) } }; };

  it('previews by default, reports blockers and never writes', async () => {
    const h = harness();
    writeRun(h.config, RUN_A);
    await h.workspaces.init(STORY, RUN_A, ACTOR);
    await selectTarget(h.adoTargets, RUN_A);
    const c = io();
    const code = await runPublishCli([String(STORY), '--suite', '503'], c.io, { config: h.config, tmConfig: h.tmConfig, client: h.client, writer: h.writer, workspaces: h.workspaces, actor: ACTOR });
    assert.equal(code, 8);
    assert.match(c.out.join(''), /Preview only: nothing was written/);
    assert.match(c.out.join(''), /BLOCKER \[nothing-to-publish\]/);
    assert.equal(workItemWrites(h.fake).length, 0);
  });

  it('refuses to preview a run whose publishing destination was never selected, and writes nothing', async () => {
    const h = harness({ selectDestination: false });
    writeRun(h.config, RUN_A);
    await h.workspaces.init(STORY, RUN_A, ACTOR);
    await approve(h, RUN_A, ['TC-001']);
    const c = io();
    const code = await runPublishCli([String(STORY), '--suite', '503'], c.io, { config: h.config, tmConfig: h.tmConfig, client: h.client, writer: h.writer, workspaces: h.workspaces, actor: ACTOR });
    assert.equal(code, 2);
    assert.match(c.err.join(''), /No Azure DevOps test plan and suite are selected for run/);
    assert.equal(workItemWrites(h.fake).length, 0);
    assert.equal(h.fake.writes().length, 0);
  });

  it('runs preview, approve and apply end to end with clear errors', async () => {
    const h = harness();
    await ready(h, RUN_A, ['TC-001']);
    const deps = { config: h.config, tmConfig: h.tmConfig, client: h.client, writer: h.writer, workspaces: h.workspaces, actor: ACTOR };
    const p = io();
    assert.equal(await runPublishCli([String(STORY), '--suite', '503', '--json'], p.io, deps), 0);
    const preview = JSON.parse(p.out.join(''));
    assert.ok(!p.out.join('').includes(FAKE_PAT));
    const id = preview.plan.publicationId;
    const a = io();
    assert.equal(await runPublishCli(['apply', String(STORY), '--publication', id, '--confirm-suite', String(SELECTED_SUITE)], a.io, deps), 2, '--apply is required');
    assert.equal(await runPublishCli(['apply', String(STORY), '--publication', id, '--apply'], a.io, deps), 64, 'the selected suite ID must be typed');
    assert.equal(await runPublishCli(['apply', String(STORY), '--publication', id, '--apply', '--confirm-suite', String(SELECTED_SUITE)], a.io, deps), 4, 'not approved');
    assert.equal(await runPublishCli(['approve', String(STORY), '--publication', id, '--plan-sha', preview.planSha256], a.io, deps), 0);
    const wrong = io();
    assert.equal(await runPublishCli([String(STORY), '--publication', id, '--apply', '--confirm-suite', '503'], wrong.io, deps), 2, 'a different suite ID than the selected one');
    assert.match(wrong.err.join(''), /typed suite ID does not match/);
    assert.equal(workItemWrites(h.fake).length, 0, 'nothing is written on a wrong confirmation');
    const r = io();
    assert.equal(await runPublishCli([String(STORY), '--publication', id, '--apply', '--confirm-suite', String(SELECTED_SUITE)], r.io, deps), 0, r.err.join(''));
    assert.match(r.out.join(''), /COMPLETE/);
    assert.equal(await runPublishCli(['status', String(STORY), '--publication', id], io().io, deps), 0);
  });

  it('workspace commands require expected revisions and report usage errors', async () => {
    const h = harness();
    writeRun(h.config, RUN_A);
    const deps = { config: h.config, workspaces: h.workspaces, actor: ACTOR };
    assert.equal(await runWorkspaceCli(['init', String(STORY), '--run', RUN_A], io().io, deps), 0);
    const s = io();
    assert.equal(await runWorkspaceCli(['show', String(STORY), '--run', RUN_A], s.io, deps), 0);
    assert.match(s.out.join(''), /TC-001  Synthetic case 1/);
    assert.equal(await runWorkspaceCli(['ready', String(STORY), '--run', RUN_A, '--case', 'TC-001', '--expected-case-revision', '1'], io().io, deps), 64);
    assert.equal(await runWorkspaceCli(['ready', String(STORY), '--run', RUN_A, '--case', 'TC-001', '--expected-case-revision', '1', '--expected-revision', '99'], io().io, deps), 7);
    assert.equal(await runWorkspaceCli(['ready', String(STORY), '--run', RUN_A, '--case', 'TC-001', '--expected-case-revision', '1', '--expected-revision', '1'], io().io, deps), 0);
    assert.equal(await runWorkspaceCli(['bogus', String(STORY), '--run', RUN_A], io().io, deps), 64);
  });
});

describe('review/approved.json mirrors the latest decision of every case', () => {
  const read = (h: H) => JSON.parse(readFileSync(path.join(h.config.artifactRoot, String(STORY), RUN_A, 'review', 'approved.json'), 'utf8')) as { schemaVersion: string; project?: string; workspaceRevision: number; cases: Array<{ localCaseId: string; status: string }> };
  const statuses = (h: H) => Object.fromEntries(read(h).cases.map((c) => [c.localCaseId, c.status]));
  const rev = (h: H) => h.workspaces.require(STORY, RUN_A).revision;

  it('lists every case on creation, follows approve, revoke, exclude, restore, edit and manual add, and keeps only the latest state', async () => {
    const h = harness();
    writeRun(h.config, RUN_A, { review: validReview([]) });
    await h.workspaces.init(STORY, RUN_A, ACTOR);
    const all = h.workspaces.require(STORY, RUN_A).cases.map((c) => c.localCaseId);
    assert.deepEqual(read(h).cases.map((c) => c.localCaseId), all, 'every case is included');
    assert.ok(read(h).cases.every((c) => c.status === 'pending'), 'nothing is approved on creation');
    assert.equal(read(h).workspaceRevision, rev(h));
    await approve(h, RUN_A, ['TC-001']);
    assert.equal(statuses(h)['TC-001'], 'approved');
    assert.equal(read(h).workspaceRevision, rev(h));
    await h.workspaces.revokeApproval(STORY, RUN_A, { actor: ACTOR, expectedRevision: rev(h), localCaseId: 'TC-001', reason: 'Changed my mind.' });
    assert.equal(statuses(h)['TC-001'], 'pending');
    await h.workspaces.excludeCase(STORY, RUN_A, { actor: ACTOR, expectedRevision: rev(h), localCaseId: 'TC-002', reason: 'Out of scope for this release.' });
    assert.equal(statuses(h)['TC-002'], 'rejected');
    await h.workspaces.restoreCase(STORY, RUN_A, { actor: ACTOR, expectedRevision: rev(h), localCaseId: 'TC-002' });
    assert.equal(statuses(h)['TC-002'], 'pending');
    // Editing an approved case withdraws its approval, and the mirror follows.
    await approve(h, RUN_A, ['TC-001']);
    const ws = h.workspaces.require(STORY, RUN_A);
    const c = ws.cases.find((x) => x.localCaseId === 'TC-001')!;
    await h.workspaces.editCase(STORY, RUN_A, { actor: ACTOR, expectedRevision: ws.revision, localCaseId: 'TC-001', expectedCaseRevision: c.revision, content: { ...c.case, title: `${c.case.title} (edited)` } });
    assert.equal(statuses(h)['TC-001'], 'pending');
    const added = await h.workspaces.addManualCase(STORY, RUN_A, { actor: ACTOR, expectedRevision: rev(h), content: { ...c.case, title: 'A manual case', steps: [{ action: 'Open the manual widget page', expectedResult: 'The manual widget page is shown.' }] } });
    assert.equal(statuses(h)[added.case.localCaseId], 'pending', 'a manual case is included');
    assert.equal(read(h).cases.length, all.length + 1);
    assert.equal(read(h).schemaVersion, '1.0');
    assert.ok(!('history' in read(h)), 'only the latest state is stored');
    // The workspace and its audit chain stay the authority.
    assert.equal(h.workspaces.audit(STORY, RUN_A).chainValid, true);
  });

  it('a failed write never fails the decision, and a later sync repairs the file from the workspace', async () => {
    const h = harness();
    writeRun(h.config, RUN_A, { review: validReview([]) });
    await h.workspaces.init(STORY, RUN_A, ACTOR);
    const dir = path.join(h.config.artifactRoot, String(STORY), RUN_A, 'review');
    rmSync(dir, { recursive: true, force: true });
    writeFileSync(dir, 'in the way'); // the review folder cannot be created
    await approve(h, RUN_A, ['TC-001']);
    assert.equal(h.workspaces.require(STORY, RUN_A).cases.find((c) => c.localCaseId === 'TC-001')!.state, 'Approved', 'the decision is saved');
    rmSync(dir, { force: true });
    await h.workspaces.syncDecisions(STORY, RUN_A, []);
    assert.equal(statuses(h)['TC-001'], 'approved');
    const before = readFileSync(path.join(dir, 'approved.json'), 'utf8');
    await h.workspaces.syncDecisions(STORY, RUN_A, []);
    assert.equal(readFileSync(path.join(dir, 'approved.json'), 'utf8'), before, 'an up-to-date file is not rewritten');
  });

  it('backfills an existing workspace from its approval records, and a run without a workspace is all pending and never overwritten', async () => {
    const h = harness();
    writeRun(h.config, RUN_A, { review: validReview([]) });
    await h.workspaces.syncDecisions(STORY, RUN_A, ['TC-002', 'TC-001']);
    assert.deepEqual(read(h).cases, [{ localCaseId: 'TC-001', status: 'pending' }, { localCaseId: 'TC-002', status: 'pending' }].map((c) => ({ ...c })));
    assert.equal(read(h).workspaceRevision, 0);
    await h.workspaces.init(STORY, RUN_A, ACTOR);
    await approve(h, RUN_A, ['TC-001']);
    rmSync(path.join(h.config.artifactRoot, String(STORY), RUN_A, 'review', 'approved.json'));
    await h.workspaces.syncDecisions(STORY, RUN_A, []);
    assert.equal(statuses(h)['TC-001'], 'approved', 'derived from the existing approval record');
  });
});

describe('simplified publication policy (V2)', () => {
  const duplicate = { ...majorFinding, findingId: 'RV-07', kind: 'duplicate', testCaseIds: ['TC-001'], description: 'The comparison with existing cases was not finished.' };
  const planOf = (h: H, extra: Json = {}) => h.planner.build({ storyId: STORY, runId: RUN_A, request: { suite: 503 }, actor: ACTOR, ...extra });

  it('reports unresolved findings as warnings, keeps them from blocking, and leaves the standard policy blocking', async () => {
    const h = harness();
    writeRun(h.config, RUN_A, { review: validReview([duplicate]) });
    await h.workspaces.init(STORY, RUN_A, ACTOR);
    await selectTarget(h.adoTargets, RUN_A);
    await approve(h, RUN_A, ['TC-001']);
    const standard = await planOf(h);
    assert.ok(codes(standard).includes('case-finding'), 'the standard policy is unchanged');
    assert.equal(standard.policy, undefined);
    assert.equal(standard.decisions, undefined);
    const plan = await planOf(h, { policy: 'simplified' });
    assert.deepEqual(plan.blockers, []);
    assert.equal(plan.policy, 'simplified');
    assert.ok(plan.warnings.some((w) => /RV-07/.test(w)), JSON.stringify(plan.warnings));
    h.planner.approve({ storyId: STORY, publicationId: plan.publicationId, planSha256: hashOf(plan), actor: ACTOR });
    const r = await h.executor.apply({ storyId: STORY, publicationId: plan.publicationId, apply: true, confirmSuiteId: SELECTED_SUITE, actor: ACTOR });
    assert.equal(r.status, 'complete', JSON.stringify(r.errors));
    assert.equal(r.cases[0].outcome, 'published');
  });

  it('a changed story is a warning at preview, and a story that changed after the preview does not stop apply', async () => {
    const h = harness();
    await ready(h, RUN_A, ['TC-001']);
    h.fake.items.get(STORY)!.rev = 9;
    assert.ok(codes(await planOf(h)).includes('story-changed'), 'standard: blocked');
    const plan = await planOf(h, { policy: 'simplified' });
    assert.deepEqual(plan.blockers, []);
    assert.ok(plan.warnings.some((w) => /revision 9/.test(w)));
    h.planner.approve({ storyId: STORY, publicationId: plan.publicationId, planSha256: hashOf(plan), actor: ACTOR });
    h.fake.items.get(STORY)!.rev = 10;
    const r = await h.executor.apply({ storyId: STORY, publicationId: plan.publicationId, apply: true, confirmSuiteId: SELECTED_SUITE, actor: ACTOR });
    assert.equal(r.cases[0].outcome, 'published', JSON.stringify(r));
  });

  it('an unreadable story is a warning; the link is not reported as created unless it is read back', async () => {
    const h = harness();
    await ready(h, RUN_A, ['TC-001']);
    const saved = h.fake.items.get(STORY)!;
    h.fake.items.delete(STORY);
    const plan = await planOf(h, { policy: 'simplified' });
    assert.deepEqual(plan.blockers, []);
    assert.equal(plan.story.liveRevision, null);
    assert.ok(plan.warnings.some((w) => /cannot be verified/.test(w)));
    h.planner.approve({ storyId: STORY, publicationId: plan.publicationId, planSha256: hashOf(plan), actor: ACTOR });
    const r = await h.executor.apply({ storyId: STORY, publicationId: plan.publicationId, apply: true, confirmSuiteId: SELECTED_SUITE, actor: ACTOR });
    const link = r.cases[0].ops.link;
    assert.ok(!link || link.status !== 'done', `the link must not be reported as created: ${JSON.stringify(link)}`);
    h.fake.items.set(STORY, saved);
  });

  it('an unknown relationship convention publishes the case without a link and says so', async () => {
    const h = harness({ env: { SM1_DEFAULT_LINK_TYPE: 'none' } });
    h.fake.items.get(STORY)!.relations = [];
    h.fake.items.get(1004)!.relations = [];
    await ready(h, RUN_A, ['TC-001']);
    assert.ok(codes(await planOf(h)).includes('relationship-unknown'), 'standard: blocked');
    const plan = await planOf(h, { policy: 'simplified' });
    assert.deepEqual(plan.blockers, []);
    assert.ok(plan.warnings.some((w) => /WITHOUT a link/.test(w)));
    h.planner.approve({ storyId: STORY, publicationId: plan.publicationId, planSha256: hashOf(plan), actor: ACTOR });
    const r = await h.executor.apply({ storyId: STORY, publicationId: plan.publicationId, apply: true, confirmSuiteId: SELECTED_SUITE, actor: ACTOR });
    assert.equal(r.cases[0].outcome, 'published', JSON.stringify(r));
    assert.equal(r.cases[0].ops.link?.status, 'skipped');
    assert.match(r.cases[0].ops.link!.detail, /No link to the story was created/);
    const created = [...h.fake.items.keys()].filter((id) => id >= 7000);
    assert.ok(!h.fake.items.get(created[0])!.relations.some((x) => x.url.endsWith(`/${STORY}`)), 'no link exists');
  });

  it('linking across projects is a decision recorded in the plan: the approval needs it, and changing it needs a new preview', async () => {
    const h = harness();
    h.fake.items.get(STORY)!.fields['System.TeamProject'] = 'SourceProject';
    await ready(h, RUN_A, ['TC-001']);
    const open = await planOf(h, { policy: 'simplified' });
    assert.deepEqual(open.decisions, { crossProjectLink: { required: true, confirmed: false } });
    assert.throws(() => h.planner.approve({ storyId: STORY, publicationId: open.publicationId, planSha256: hashOf(open), actor: ACTOR }), (e: unknown) => e instanceof PublicationError && e.code === 'blocked' && /decision/.test(e.message));
    const confirmed = await planOf(h, { policy: 'simplified', crossProjectLink: true });
    assert.deepEqual(confirmed.decisions, { crossProjectLink: { required: true, confirmed: true } });
    assert.notEqual(hashOf(open), hashOf(confirmed), 'the decision is part of the plan hash');
    h.planner.approve({ storyId: STORY, publicationId: confirmed.publicationId, planSha256: hashOf(confirmed), actor: ACTOR });
    const r = await h.executor.apply({ storyId: STORY, publicationId: confirmed.publicationId, apply: true, confirmSuiteId: SELECTED_SUITE, actor: ACTOR });
    assert.equal(r.cases[0].outcome, 'published', JSON.stringify(r));
    // A plan inside one project has no decision to make; the standard policy records none.
    const same = harness();
    await ready(same, RUN_A, ['TC-001']);
    assert.deepEqual((await planOf(same, { policy: 'simplified' })).decisions, { crossProjectLink: { required: false, confirmed: false } });
    assert.equal((await planOf(same)).decisions, undefined);
  });

  it('keeps technical blockers: an invalid approval and a destination outside the selected suite still block', async () => {
    const h = harness();
    await ready(h, RUN_A, ['TC-001']);
    const plan = await planOf(h, { policy: 'simplified', request: { suite: 99999 } });
    assert.ok(codes(plan).includes('destination'), JSON.stringify(plan.blockers));
    assert.throws(() => h.planner.approve({ storyId: STORY, publicationId: plan.publicationId, planSha256: hashOf(plan), actor: ACTOR }), (e: unknown) => e instanceof PublicationError && e.code === 'blocked');
    const empty = harness();
    writeRun(empty.config, RUN_A);
    await empty.workspaces.init(STORY, RUN_A, ACTOR);
    await selectTarget(empty.adoTargets, RUN_A);
    assert.ok((await planOf(empty, { policy: 'simplified' })).warnings.some((w) => /No approved case is ready/.test(w)), 'nothing to publish is now a warning (approve and apply refuse it)');
  });
});

describe('simplified publication policy: mandatory destination fields and the removed blockers', () => {
  const planOf = (h: H, extra: Json = {}) => h.planner.build({ storyId: STORY, runId: RUN_A, request: { suite: 503 }, actor: ACTOR, policy: 'simplified', ...extra });
  const requireTeam = (h: H): void => { h.fake.testCaseTypeFields.push({ referenceName: 'Custom.Team', name: 'Team', alwaysRequired: true, allowedValues: ['Alpha', 'Beta'] }); };
  const creating = (plan: Awaited<ReturnType<typeof planOf>>) => plan.cases.filter((c) => c.create);
  const valueOf = (c: { create: { input: Record<string, unknown> } | null }, name: string): unknown => (c.create!.input.fields as Array<{ name: string; value: unknown }>).find((f) => f.name === name)?.value;

  it('a mandatory field without a value is the only blocker, and is asked once for all new cases', async () => {
    const h = harness();
    requireTeam(h);
    await ready(h, RUN_A, ['TC-001', 'TC-002', 'TC-003']);
    const open = await planOf(h);
    assert.deepEqual(codes(open), ['mandatory-field-missing']);
    assert.equal(open.mandatoryFields!.length, 1);
    assert.deepEqual(open.mandatoryFields![0].allowedValues, ['Alpha', 'Beta']);
    const news = creating(open);
    assert.ok(news.length >= 2);
    assert.deepEqual(open.mandatoryFields![0].cases.sort(), news.map((c) => c.localCaseId).sort());
    assert.throws(() => h.planner.approve({ storyId: STORY, publicationId: open.publicationId, planSha256: hashOf(open), actor: ACTOR }), (e: unknown) => e instanceof PublicationError && e.code === 'blocked');
    // One value applies to every new case; it is part of the hash and the writes carry it.
    const filled = await planOf(h, { fieldValues: { 'Custom.Team': 'Alpha' } });
    assert.deepEqual(filled.blockers, []);
    assert.ok(creating(filled).every((c) => valueOf(c, 'Custom.Team') === 'Alpha'));
    assert.notEqual(hashOf(filled), hashOf(open));
    h.planner.approve({ storyId: STORY, publicationId: filled.publicationId, planSha256: hashOf(filled), actor: ACTOR });
    const r = await h.executor.apply({ storyId: STORY, publicationId: filled.publicationId, apply: true, confirmSuiteId: SELECTED_SUITE, actor: ACTOR });
    assert.ok(r.cases.filter((c) => c.ops.create).every((c) => c.outcome === 'published'), JSON.stringify(r.cases.map((c) => [c.localCaseId, c.outcome, c.messages, Object.entries(c.ops).map(([k, v]) => [k, v?.status, v?.detail])])));
    assert.ok(h.writer.sessions.flat().filter((o) => (o.input as Json).action === 'create').every((o) => JSON.stringify(o.input).includes('"Custom.Team"')));
  });

  it('refuses a value that is not allowed, ignores values for optional fields, and keeps a case-specific value unless replacing is chosen', async () => {
    const h = harness();
    requireTeam(h);
    await ready(h, RUN_A, ['TC-001']);
    const bad = await planOf(h, { fieldValues: { 'Custom.Team': 'Gamma' } });
    assert.deepEqual(codes(bad), ['mandatory-field-invalid']);
    const ignored = await planOf(h, { fieldValues: { 'Custom.Team': 'Beta', 'Custom.Other': 'x' } });
    assert.deepEqual(ignored.blockers, []);
    assert.ok(ignored.warnings.some((w) => /Custom\.Other were ignored/.test(w)));
    // Without a requirement on Team the product field the planner already set is kept, unless replacing is chosen.
    const h2 = harness();
    h2.fake.testCaseTypeFields.push({ referenceName: 'Microsoft.VSTS.Common.Priority', name: 'Priority', alwaysRequired: true, allowedValues: ['1', '2', '3', '4'] });
    await ready(h2, RUN_A, ['TC-001']);
    const kept = await planOf(h2, { fieldValues: { 'Microsoft.VSTS.Common.Priority': '4' } });
    const own = valueOf(creating(kept)[0], 'Microsoft.VSTS.Common.Priority');
    assert.notEqual(own, '4', 'the case keeps its own priority');
    const replaced = await planOf(h2, { fieldValues: { 'Microsoft.VSTS.Common.Priority': '4' }, replaceFieldValues: true });
    assert.equal(valueOf(creating(replaced)[0], 'Microsoft.VSTS.Common.Priority'), '4');
  });

  it('fields with a default, System fields and a failed field read do not block', async () => {
    const h = harness();
    h.fake.testCaseTypeFields.push({ referenceName: 'Custom.Team', name: 'Team', alwaysRequired: true, defaultValue: 'Alpha' }, { referenceName: 'System.Reason', alwaysRequired: true });
    await ready(h, RUN_A, ['TC-001']);
    assert.deepEqual((await planOf(h)).blockers, []);
    const g = harness();
    g.fake.on('GET', /wit\/workitemtypes/, () => json(500, { message: 'boom' }), 5);
    await ready(g, RUN_A, ['TC-001']);
    const plan = await planOf(g);
    assert.deepEqual(plan.blockers, []);
    assert.ok(plan.warnings.some((w) => /mandatory fields of the Test Case type .* could not be read/.test(w)));
  });

  it('the standard policy never reads or records mandatory fields', async () => {
    const h = harness();
    requireTeam(h);
    await ready(h, RUN_A, ['TC-001']);
    const plan = await h.planner.build({ storyId: STORY, runId: RUN_A, request: { suite: 503 }, actor: ACTOR });
    assert.equal(plan.mandatoryFields, undefined);
    assert.ok(!h.fake.requests.some((q) => /workitemtypes/.test(q.path)));
  });

  it('no approved case is a warning, and such a plan cannot be approved or applied', async () => {
    const h = harness();
    writeRun(h.config, RUN_A);
    await h.workspaces.init(STORY, RUN_A, ACTOR);
    await selectTarget(h.adoTargets, RUN_A);
    const plan = await planOf(h);
    assert.deepEqual(plan.blockers, []);
    assert.ok(plan.warnings.some((w) => /No approved case is ready/.test(w)));
    assert.equal(plan.cases.length, 0);
    assert.throws(() => h.planner.approve({ storyId: STORY, publicationId: plan.publicationId, planSha256: hashOf(plan), actor: ACTOR }), (e: unknown) => e instanceof PublicationError && /No approved case/.test(e.message));
  });
});

// ------------------------------------------------------------------ assumption answers recorded in Review

describe('publication: assumption answers recorded in Review', () => {
  const setupAnswers = async (approved: string[]) => {
    const h = harness();
    writeRun(h.config, RUN_A, assumptionRunOptions());
    await h.workspaces.init(STORY, RUN_A, ACTOR);
    await approve(h, RUN_A, approved);
    await selectTarget(h.adoTargets, RUN_A);
    const review = new ReviewService(h.config, { assertRunUsable: (s, r) => { h.workspaces.loadRun(s, r); }, readWorkspace: (s, r) => h.workspaces.read(s, r) });
    const answer = async (gapId: string, text: string) => review.answerGap(STORY, RUN_A, { actor: ACTOR, expectedRevision: review.view(STORY, RUN_A).gapsRevision, gapId, answer: text });
    const clear = async (gapId: string) => review.clearAnswer(STORY, RUN_A, { actor: ACTOR, expectedRevision: review.view(STORY, RUN_A).gapsRevision, gapId });
    const link = async (localCaseId: string, dependency: string, gapId: string) => review.linkAssumption(STORY, RUN_A, { actor: ACTOR, expectedRevision: review.view(STORY, RUN_A).gapsRevision, localCaseId, dependency, gapId });
    return { h, answer, clear, link };
  };
  const description = (plan: { cases: Array<{ localCaseId: string; create: { input: Record<string, unknown> } | null }> }, id: string): string =>
    String((plan.cases.find((c) => c.localCaseId === id)!.create!.input.fields as Array<{ name: string; value: unknown }>).find((f) => f.name === 'System.Description')!.value);

  it('writes each new case\'s own assumptions with the current answers, and leaves cases without assumptions and extensions unchanged', async () => {
    const { h, answer } = await setupAnswers(['TC-001', 'TC-002', 'TC-003', 'TC-005']);
    await answer('GAP-A-02', 'Yes, from the main navigation.');
    const plan = await h.planner.build({ storyId: STORY, runId: RUN_A, request: { suite: 503 }, actor: ACTOR });
    assert.deepEqual(plan.blockers, []);
    const tc1 = description(plan, 'TC-001');
    assert.match(tc1, /<p><b>Assumptions and clarifications:<\/b><\/p><ul><li><b>Assumption:<\/b> The widget page is reachable for a signed-in user\.<br><b>Answer:<\/b> Yes, from the main navigation\.<\/li>/);
    assert.match(tc1, /<b>Assumption:<\/b> {3}widgets RENDER {3}within two seconds\. <br><b>Answer:<\/b> Unanswered\./, 'the original wording is kept');
    assert.ok(!tc1.includes('Test data exists.') && !tc1.includes('Depends on assumptions'), 'only this case\'s assumptions');
    assert.match(description(plan, 'TC-005'), /<b>Assumption:<\/b> The size threshold for a large widget is not stated\.<br><b>Answer:<\/b> Unanswered\./, 'a case assumption is written like an analysis assumption');
    assert.ok(!description(plan, 'TC-003').includes('Assumption'), 'a case without assumptions has no such section');
    const byId = (id: string) => plan.cases.find((c) => c.localCaseId === id)!;
    assert.match(byId('TC-001').assumptionsSha256 ?? '', /^[0-9a-f]{64}$/);
    assert.equal(byId('TC-003').assumptionsSha256, undefined);
    const extend = byId('TC-002');
    assert.equal(extend.action, 'extend');
    assert.deepEqual((extend.extend!.input.updates as Array<{ path: string }>).map((u) => u.path), ['/rev', '/fields/Microsoft.VSTS.TCM.Steps'], 'an extension still replaces only the steps');
    assert.equal(extend.assumptionsSha256, undefined);
  });

  it('an answer added or cleared after the preview makes it stale; case approvals stay valid and nothing is written', async () => {
    const { h, answer, clear } = await setupAnswers(['TC-001']);
    const approvalOf = () => { const c = caseOf(h, RUN_A, 'TC-001'); return [c.state, c.revision, c.contentHash, c.approval?.contentHash]; };
    const before = approvalOf();
    let plan = await approvedPlan(h);
    const planFile = path.join(h.planner.dir(STORY, plan.publicationId), 'publication-plan.json');
    const stored = readFileSync(planFile, 'utf8');
    await answer('GAP-A-03', 'Within two seconds on the reference machine.');
    const apply = (id: string) => h.executor.apply({ storyId: STORY, publicationId: id, apply: true, confirmSuiteId: SELECTED_SUITE, actor: ACTOR });
    await assert.rejects(apply(plan.publicationId), (e: unknown) => e instanceof PublicationError && e.code === 'stale' && /Assumption answers recorded in Review changed after the preview for TC-001/.test(e.message));
    assert.equal(readFileSync(planFile, 'utf8'), stored, 'the stored preview is never rewritten');
    assert.deepEqual(approvalOf(), before, 'the test case approval is unchanged');
    plan = await approvedPlan(h);
    assert.match(description(plan, 'TC-001'), /Within two seconds on the reference machine\./);
    await clear('GAP-A-03');
    await assert.rejects(apply(plan.publicationId), (e: unknown) => e instanceof PublicationError && e.code === 'stale');
    assert.equal(workItemWrites(h.fake).length, 0);
    assert.equal(h.writer.sessions.length, 0);
    plan = await approvedPlan(h);
    assert.match(description(plan, 'TC-001'), /two seconds\. <br><b>Answer:<\/b> Unanswered\./, 'clearing restores the unanswered wording');
    const r = await apply(plan.publicationId);
    assert.equal(r.status, 'complete', JSON.stringify(r.errors));
    const id = r.cases[0].adoTestCaseIds[0];
    assert.equal(h.fake.items.get(id)!.fields['System.Description'], description(plan, 'TC-001'), 'exactly the approved description is written');
    assert.deepEqual(approvalOf().slice(1, 3), before.slice(1, 3));
    // A later answer is a local Review change only: nothing is written to Azure DevOps and the registry is unchanged.
    const writes = h.fake.writes().length;
    const registry = JSON.stringify(h.registry.read(STORY));
    await answer('GAP-A-02', 'Answered after publication.');
    assert.equal(h.fake.writes().length, writes);
    assert.equal(JSON.stringify(h.registry.read(STORY)), registry);
    assert.equal(h.fake.items.get(id)!.fields['System.Description'], description(plan, 'TC-001'));
  });

  it('an answer that names a local case ID blocks the new case, as case text does', async () => {
    const { h, answer } = await setupAnswers(['TC-001']);
    await answer('GAP-A-02', 'Reachable, as TC-004 already shows.');
    const plan = await h.planner.build({ storyId: STORY, runId: RUN_A, request: { suite: 503 }, actor: ACTOR });
    assert.ok(plan.blockers.some((b) => b.code === 'local-reference' && b.localCaseId === 'TC-001' && /assumption answer.*TC-004/.test(b.message)));
  });

  it('under the simplified (V2) policy a local reference in an answer is a warning like case text, but a changed answer still makes the preview stale', async () => {
    const { h, answer } = await setupAnswers(['TC-001']);
    await answer('GAP-A-02', 'Reachable, as TC-004 already shows.');
    let plan = await h.planner.build({ storyId: STORY, runId: RUN_A, request: { suite: 503 }, actor: ACTOR, policy: 'simplified' });
    assert.deepEqual(plan.blockers, []);
    assert.ok(plan.warnings.some((w) => /assumption answer.*TC-004/.test(w)));
    await answer('GAP-A-02', 'Reachable from the main navigation.');
    plan = await h.planner.build({ storyId: STORY, runId: RUN_A, request: { suite: 503 }, actor: ACTOR, policy: 'simplified' });
    assert.deepEqual(plan.blockers, []);
    h.planner.approve({ storyId: STORY, publicationId: plan.publicationId, planSha256: hashOf(plan), actor: ACTOR });
    await answer('GAP-A-03', 'Within two seconds.');
    await assert.rejects(h.executor.apply({ storyId: STORY, publicationId: plan.publicationId, apply: true, confirmSuiteId: SELECTED_SUITE, actor: ACTOR }), (e: unknown) => e instanceof PublicationError && e.code === 'stale');
    assert.equal(h.writer.sessions.length, 0);
  });
  it('a person\'s link decides which answer a new case\'s description carries, and linking after the preview makes it stale', async () => {
    const { h, answer, link } = await setupAnswers(['TC-005']);
    const dependency = 'The size threshold for a large widget is not stated.';
    await answer('GAP-A-01', 'The owner seeds the data.');
    const plan = await approvedPlan(h);
    assert.match(description(plan, 'TC-005'), /not stated\.<br><b>Answer:<\/b> Unanswered\./);
    await link('TC-005', dependency, 'GAP-A-01');
    await assert.rejects(h.executor.apply({ storyId: STORY, publicationId: plan.publicationId, apply: true, confirmSuiteId: SELECTED_SUITE, actor: ACTOR }), (e: unknown) => e instanceof PublicationError && e.code === 'stale');
    const again = await approvedPlan(h);
    assert.match(description(again, 'TC-005'), /<b>Assumption:<\/b> The size threshold for a large widget is not stated\.<br><b>Answer:<\/b> The owner seeds the data\./);
    assert.equal(h.writer.sessions.length, 0);
  });
});
