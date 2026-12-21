// Manual test cases are first-class: they are stored, reviewed and approved like generated cases and reach approvedCases(), the Planner and the
// Generator through the same path. Synthetic runs with fake Claude only: no Azure DevOps, no real Claude, no browser, no network.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { loadConfig } from '../config';
import { ExecutionStoryService, type ExecutionPlanFile } from '../execute/executionStory';
import { featureCaseFacts } from '../execute/gherkin';
import { ExecutionPlaywrightGenerateService, parsePlanCases, testTitle } from '../execute/playwrightGenerate';
import { ExecutionPlaywrightPlanService, expectedResultId, renderPlanSkeleton } from '../execute/playwrightPlan';
import { PlaywrightExecutionStore } from '../execute/playwrightExecutionStore';
import type { DiscoveryInput, PlanProgress } from '../execute/service';
import { loadRun } from '../publish/runs';
import { existingCasesOf } from '../publish/reusedSteps';
import { WorkspaceError, WorkspaceService, type WorkingCase } from '../publish/workspace';
import { SecretBox } from '../review/secrets';
import { ReviewService } from '../review/service';
import type { Dossier } from '../schemas/dossier';
import { TestCase } from '../schemas/testDesign';
import { testCase, validDesign, validReview } from './fixtures/design';
import { outcome, scripted } from './fixtures/fakeClaude';
import { ACTOR, newRepo, RUN_A, STORY, writeRun } from './fixtures/publishFakes';
import { TEST_TARGET_ENV } from './fixtures/target';

const EXEC = 'ES20260101T000000Z-abcdef';
const IDS = { storyId: STORY, runId: RUN_A, executionId: EXEC };
const real = loadConfig(TEST_TARGET_ENV, process.cwd());
const MANUAL_TITLE = 'Manual: widget text after language switch';
const OTHER_STEPS = [{ action: 'Open the settings page', expectedResult: 'The settings page opens.' }, { action: 'Change the theme', expectedResult: 'The theme changes.' }];
const manualContent = (extra: Record<string, unknown> = {}) => {
  const { localCaseId: _id, ...base } = testCase(1) as Record<string, unknown>;
  return {
    ...base, title: MANUAL_TITLE, objective: 'The widget shows readable text in the new language.', priority: 3, preconditions: ['The tester is signed in.'],
    steps: [{ action: 'Switch the UI language', expectedResult: 'The language changes.' }, { action: 'Open the widget page', expectedResult: 'The widget shows plain readable text.' }],
    disposition: 'new', existingTestCaseIds: [], dispositionRationale: 'Manual case added by the reviewer.', ...extra,
  };
};

async function setup() {
  const repo = newRepo();
  const config = { ...repo.config, execution: real.execution };
  writeRun(config, RUN_A, { design: validDesign() as never, review: validReview([]) });
  const workspaces = new WorkspaceService(config);
  await workspaces.init(STORY, RUN_A, ACTOR);
  const approve = async (id: string): Promise<void> => {
    let w = workspaces.require(STORY, RUN_A);
    const c = w.cases.find((x) => x.localCaseId === id)!;
    await workspaces.markReady(STORY, RUN_A, { actor: ACTOR, expectedRevision: w.revision, localCaseId: id, expectedCaseRevision: c.revision });
    w = workspaces.require(STORY, RUN_A);
    await workspaces.approveCase(STORY, RUN_A, { actor: ACTOR, expectedRevision: w.revision, localCaseId: id, expectedCaseRevision: c.revision, expectedContentHash: c.contentHash });
  };
  const add = async (content: unknown = manualContent()): Promise<WorkingCase> => {
    const w = workspaces.require(STORY, RUN_A);
    return (await workspaces.addManualCase(STORY, RUN_A, { actor: ACTOR, expectedRevision: w.revision, content })).case;
  };
  const keyFile = path.join(config.artifactRoot, '..', 'manual-test-key', 'review.key');
  const review = new ReviewService(config, { now: () => new Date('2026-03-01T00:00:00.000Z'), assertRunUsable: (s, r) => { loadRun(config.artifactRoot, s, r); }, readWorkspace: (s, r) => workspaces.read(s, r), secrets: new SecretBox(() => keyFile) });
  const now = () => new Date('2026-12-13T10:00:00.000Z');
  const stories = new ExecutionStoryService(config, review, workspaces, { now, executable: 'unused', run: async () => { throw new Error('no Claude here'); } });
  return { config, workspaces, approve, add, review, stories, now };
}
type Setup = Awaited<ReturnType<typeof setup>>;
const stored = (s: Setup, id: string): WorkingCase => s.workspaces.require(STORY, RUN_A).cases.find((c) => c.localCaseId === id)!;

describe('Manual cases: stored, validated and reviewed like every other case', () => {
  it('adds the case as a Draft with origin "manual" and the next free ID, and leaves every generated case unchanged', async () => {
    const s = await setup();
    const before = JSON.stringify(s.workspaces.require(STORY, RUN_A).cases);
    const ids = s.workspaces.require(STORY, RUN_A).cases.map((c) => c.localCaseId);
    const added = await s.add();
    assert.equal(added.origin, 'manual');
    assert.equal(added.state, 'Draft');
    assert.equal(added.approval, null);
    assert.equal(added.originalContentHash, null);
    assert.equal(added.localCaseId, `TC-${String(Math.max(...ids.map((i) => Number(i.slice(3)))) + 1).padStart(3, '0')}`);
    assert.ok(!ids.includes(added.localCaseId));
    assert.equal(added.case.status, 'Not Executed');
    const after = s.workspaces.require(STORY, RUN_A).cases.filter((c) => c.origin === 'generated');
    assert.equal(JSON.stringify(after), before, 'the generated (imported) cases are byte-identical');
    assert.ok(after.every((c) => c.originalContentHash !== null));
  });

  it('never reuses an ID: two manual cases get different IDs, and an ID sent in the content is ignored', async () => {
    const s = await setup();
    const taken = s.workspaces.require(STORY, RUN_A).cases.map((c) => c.localCaseId);
    const first = await s.add();
    const second = await s.add(manualContent({ localCaseId: taken[0], title: 'Manual: a second case', steps: OTHER_STEPS }));
    assert.notEqual(first.localCaseId, second.localCaseId);
    assert.ok(!taken.includes(second.localCaseId), 'the ID of an existing case in the content does not overwrite it');
    const all = s.workspaces.require(STORY, RUN_A).cases.map((c) => c.localCaseId);
    assert.equal(new Set(all).size, all.length, 'every case ID is unique');
    assert.equal(stored(s, taken[0]).origin, 'generated');
  });

  it('refuses a manual case whose steps duplicate another case (the existing duplicate rule)', async () => {
    const s = await setup();
    await s.add();
    await assert.rejects(s.add(), (e: unknown) => e instanceof WorkspaceError && /Duplicate case/.test((e as Error).message));
  });

  it('keeps the traceability and source rules for manual cases: no requirement link, no source reference, an unknown ID and an unretrieved or absent reference are all refused', async () => {
    const s = await setup();
    const count = s.workspaces.require(STORY, RUN_A).cases.length;
    const ref = (testCase(1) as { sourceRefs: Array<Record<string, unknown>> }).sourceRefs[0];
    const refused = async (extra: Record<string, unknown>, pattern: RegExp, what: string) => {
      await assert.rejects(s.add(manualContent(extra)), (e: unknown) => e instanceof WorkspaceError && e.code === 'validation-failed' && pattern.test((e as Error).message), what);
    };
    await refused({ requirementIds: [], scenarioIds: [] }, /not linked to any requirement or scenario ID/, 'no requirement or scenario link');
    await refused({ sourceRefs: [] }, /no source reference/, 'no source reference');
    await refused({ requirementIds: ['REQ-999'], scenarioIds: [] }, /Unknown requirement ID REQ-999/, 'a requirement that does not exist');
    await refused({ requirementIds: [], scenarioIds: ['SCN-99'] }, /Unknown scenario ID SCN-99/, 'a scenario that does not exist');
    await refused({ sourceRefs: [{ ...ref, workItemId: 999999 }] }, /was not retrieved in this run/, 'a work item the run did not retrieve');
    await refused({ sourceRefs: [{ ...ref, field: 'System.NoSuchField' }] }, /is not present on retrieved work item/, 'a field that is not on the work item');
    assert.equal(s.workspaces.require(STORY, RUN_A).cases.length, count, 'nothing was stored');
    assert.equal((await s.add()).origin, 'manual', 'the same content with its real links and reference is accepted');
  });

  it('refuses an incomplete case: no title, no steps, a step without an action, a wrong priority', async () => {
    const s = await setup();
    const count = s.workspaces.require(STORY, RUN_A).cases.length;
    const bad: Array<[string, Record<string, unknown>]> = [
      ['title', { title: '' }], ['steps', { steps: [] }], ['action', { steps: [{ action: '', expectedResult: 'Something' }] }], ['priority', { priority: 9 }],
    ];
    for (const [what, extra] of bad) {
      await assert.rejects(s.add(manualContent(extra)), (e: unknown) => e instanceof WorkspaceError, `${what} is refused`);
    }
    assert.equal(s.workspaces.require(STORY, RUN_A).cases.length, count, 'nothing was stored');
  });

  it('persists: a new service instance reads the same case, with its approval, and the run artifacts are untouched', async () => {
    const s = await setup();
    const runDir = path.join(s.config.artifactRoot, String(STORY), RUN_A);
    const names = (d: string): string[] => readdirSync(d).filter((n) => n !== 'workspace' && statSync(path.join(d, n)).isFile()).sort();
    const filesBefore = names(runDir).map((n) => [n, readFileSync(path.join(runDir, n), 'utf8').length].join(':'));
    assert.ok(filesBefore.length > 0, 'the run has original files to compare');
    const added = await s.add();
    await s.approve(added.localCaseId);
    const reread = new WorkspaceService(s.config).require(STORY, RUN_A).cases.find((c) => c.localCaseId === added.localCaseId)!;
    assert.equal(reread.origin, 'manual');
    assert.equal(reread.state, 'Approved');
    assert.equal(reread.case.title, MANUAL_TITLE);
    assert.equal(reread.approval?.contentHash, reread.contentHash);
    assert.equal(names(runDir).map((n) => [n, readFileSync(path.join(runDir, n), 'utf8').length].join(':')).join(), filesBefore.join(), 'the original run files are unchanged');
  });

  it('needs the same decision as any case: a Draft cannot be approved directly, and an edit withdraws the approval', async () => {
    const s = await setup();
    const added = await s.add();
    const w = s.workspaces.require(STORY, RUN_A);
    await assert.rejects(s.workspaces.approveCase(STORY, RUN_A, { actor: ACTOR, expectedRevision: w.revision, localCaseId: added.localCaseId, expectedCaseRevision: added.revision, expectedContentHash: added.contentHash }), (e: unknown) => e instanceof WorkspaceError && /mark it ready/.test((e as Error).message));
    await s.approve(added.localCaseId);
    assert.equal(stored(s, added.localCaseId).state, 'Approved');
    const w2 = s.workspaces.require(STORY, RUN_A);
    const c = stored(s, added.localCaseId);
    await s.workspaces.editCase(STORY, RUN_A, { actor: ACTOR, expectedRevision: w2.revision, localCaseId: c.localCaseId, expectedCaseRevision: c.revision, content: { ...c.case, title: `${c.case.title} v2` } });
    assert.equal(stored(s, added.localCaseId).approval, null, 'the edit withdrew the approval');
    assert.equal(stored(s, added.localCaseId).origin, 'manual');
  });

  it('is rejected and restored with the existing exclude and restore, back to Draft', async () => {
    const s = await setup();
    const added = await s.add();
    let w = s.workspaces.require(STORY, RUN_A);
    await s.workspaces.excludeCase(STORY, RUN_A, { actor: ACTOR, expectedRevision: w.revision, localCaseId: added.localCaseId, reason: 'Not needed for this release.' });
    assert.equal(stored(s, added.localCaseId).state, 'Excluded');
    w = s.workspaces.require(STORY, RUN_A);
    await s.workspaces.restoreCase(STORY, RUN_A, { actor: ACTOR, expectedRevision: w.revision, localCaseId: added.localCaseId });
    assert.equal(stored(s, added.localCaseId).state, 'Draft');
  });
});

describe('Manual cases: an approved manual case enters the pipeline exactly like an approved generated case', () => {
  it('approvedCases() returns it, beside the approved generated cases, and a draft or rejected manual case is not returned', async () => {
    const s = await setup();
    await s.approve('TC-001'); await s.approve('TC-002');
    const draft = await s.add(manualContent({ title: 'Manual: a draft that stays a draft', steps: OTHER_STEPS }));
    const approvedOne = await s.add();
    await s.approve(approvedOne.localCaseId);
    const got = s.stories.approvedCases(STORY, RUN_A);
    assert.deepEqual(got.map((c) => c.localCaseId), ['TC-001', 'TC-002', approvedOne.localCaseId]);
    assert.ok(!got.some((c) => c.localCaseId === draft.localCaseId), 'a draft is not approved');
    const manual = got.find((c) => c.localCaseId === approvedOne.localCaseId)!;
    assert.equal(manual.origin, 'manual');
    assert.deepEqual(manual.case.steps.map((x) => x.action), ['Switch the UI language', 'Open the widget page']);
    assert.deepEqual(got.slice(0, 2), s.workspaces.require(STORY, RUN_A).cases.filter((c) => ['TC-001', 'TC-002'].includes(c.localCaseId)), 'the generated cases are returned as stored');
  });

  it('gives it the same expected-result IDs, feature facts and plan section as any approved case (what the Planner and Generator read)', async () => {
    const s = await setup();
    await s.approve('TC-001');
    const added = await s.add();
    await s.approve(added.localCaseId);
    const cases = s.stories.approvedCases(STORY, RUN_A);
    const m = cases.find((c) => c.localCaseId === added.localCaseId)!;
    assert.deepEqual(featureCaseFacts([m])[0].expectedResultIds, [expectedResultId(m.localCaseId, 1), expectedResultId(m.localCaseId, 2)]);
    const skeleton = renderPlanSkeleton({ storyId: STORY, runId: RUN_A, executionId: EXEC, environment: 'devtest', project: 'Synthetic', cases, adoIds: new Map() });
    assert.match(skeleton, new RegExp(`## Scenario \\d+: ${added.localCaseId}`));
    assert.ok(skeleton.includes('Switch the UI language') && skeleton.includes(`${added.localCaseId}.S2`), 'the original steps and expected-result IDs are printed');
  });

  it('flows through the real Planner and Generator services: planned, generated, validated and stored with the generated cases', async () => {
    const s = await setup();
    await s.approve('TC-001'); await s.approve('TC-002');
    const added = await s.add();
    await s.approve(added.localCaseId);
    const ids = ['TC-001', 'TC-002', added.localCaseId];
    const dir = path.join(s.config.artifactRoot, String(STORY), RUN_A, 'execute', EXEC);
    mkdirSync(dir, { recursive: true });
    const story: ExecutionPlanFile = {
      tokens_used: null, time_taken: 1000,
      execution_story: { environment: 'devtest', title: 'Widget checks', summary: 'Checks the widget for the approved cases.', instructions: [{ order: 1, instruction: 'Open the widget page', expected_result: 'The widget opens', test_case_ids: ids, requirement_ids: [], data_refs: [] }] },
      test_cases_covered: ids.map((id) => ({ test_case_id: id, title: `Case ${id}`, requirement_ids: [], instruction_orders: [1] })),
      test_data_required: [],
    };
    writeFileSync(path.join(dir, 'execution_plan.json'), `${JSON.stringify(story, null, 2)}\n`);
    const seen: DiscoveryInput[] = [];
    const planOf = () => ({
      schemaVersion: '1.0', storyId: STORY, generationRunId: RUN_A, environment: 'devtest', summary: 'Synthetic plan.',
      cases: ids.map((id) => ({ localCaseId: id, application: 'orion', startingPoint: 'Orion landing page', preconditions: ['Signed in.'], steps: [
        { order: 1, action: 'Open the page', expected: 'one', sourceStep: 1, locatorHint: null }, { order: 2, action: 'Read the content', expected: 'two', sourceStep: 2, locatorHint: null },
      ], dataNeeds: [], observations: [], risks: [], limitations: [] })), explorationNotes: [],
    });
    const planner = { discover: async (input: DiscoveryInput) => { seen.push(input); return { ok: true, structured: planOf() } as never; } };
    const progress: PlanProgress = { stage: () => undefined, log: () => undefined };
    const planService = new ExecutionPlaywrightPlanService(s.config, s.stories, planner as never, { now: s.now, registry: { read: () => ({ entries: [{ generationRunId: RUN_A, localCaseId: 'TC-001', adoTestCaseId: 12345, status: 'published', verification: 'verified' }] }) } as never });
    const saved = await planService.savePlan({ ...IDS, actor: ACTOR, progress });
    assert.equal(saved.status, 'succeeded', JSON.stringify(saved.failure));
    assert.ok(JSON.stringify(seen).includes(MANUAL_TITLE) || JSON.stringify(seen).includes(added.localCaseId), 'the Planner session was given the manual case');

    const planText = readFileSync(path.join(dir, 'plan.md'), 'utf8');
    const plan = parsePlanCases(planText);
    assert.deepEqual(plan.map((p) => p.caseId), ids, 'the saved plan names every approved case once, the manual one included');
    const manualPlan = plan.find((p) => p.caseId === added.localCaseId)!;
    assert.equal(manualPlan.adoId, null, 'a manual case has no Azure DevOps ID');
    assert.deepEqual(manualPlan.expectedIds, [expectedResultId(added.localCaseId, 1), expectedResultId(added.localCaseId, 2)]);

    const verify = (c: string, e: string) => `    await gk.verify(page, '${c}', '${e}', async () => { await expect(page.locator('main')).toBeVisible(); });`;
    const tests = plan.map((p) => `  test(${JSON.stringify(testTitle(p.caseId, p.adoId, 'widget'))}, async ({ page }) => {\n    await page.goto(process.env.GK_URL_ORION ?? '');\n${p.expectedIds.map((e) => verify(p.caseId, e)).join('\n')}\n  });`);
    const content = `import { test, expect } from '@playwright/test';\nimport { gk } from 'gatekeeper-gk';\n\ntest.describe('widgets', () => {\n${tests.join('\n')}\n});\n`;
    const store = new PlaywrightExecutionStore(s.config, { now: s.now });
    const files = [{ path: 'widgets.spec.ts', content }];
    const reply = outcome({
      schemaVersion: '1.0', storyId: STORY, generationRunId: RUN_A, planRevision: 1, planSha256: store.readState(IDS)!.plan!.sha256, files,
      tests: plan.map((p) => ({ file: 'widgets.spec.ts', name: testTitle(p.caseId, p.adoId, 'widget'), caseIds: [p.caseId], dataNames: [] })), notes: [],
    });
    const sc = scripted(reply);
    const gen = new ExecutionPlaywrightGenerateService(s.config, s.stories, { now: s.now, executable: 'unused', run: sc.run as never });
    const r = await gen.generate({ ...IDS, actor: ACTOR, progress });
    assert.equal(r.status, 'succeeded', JSON.stringify(r));
    assert.ok(sc.requests[0].prompt.includes(added.localCaseId) && sc.requests[0].prompt.includes('Switch the UI language'), 'the Generator session was given the manual case');
    const st = store.readState(IDS)!;
    assert.equal(st.status, 'generated');
    assert.deepEqual(st.tests!.files[0].caseIds, ids, 'the stored tests cover the manual case too');
    assert.equal(r.unmappedCases.length, 0);
    assert.ok(readFileSync(path.join(dir, 'tests', 'widgets.spec.ts'), 'utf8').includes(`'${added.localCaseId}', '${added.localCaseId}.S2'`), 'a verify for the manual case\'s second expected result is stored');
  });

  it('works beside a reuse case and an approved generated case: each keeps its own steps and IDs', () => {
    const config = { ...loadConfig(TEST_TARGET_ENV, process.cwd()), artifactRoot: mkdtempSync(path.join(os.tmpdir(), 'gk-manual-')) };
    const mk = (n: number, origin: 'generated' | 'manual', extra: Record<string, unknown> = {}): WorkingCase => ({
      localCaseId: `TC-${String(n).padStart(3, '0')}`, origin, case: TestCase.parse(testCase(n, extra)), revision: 2, contentHash: 'h'.repeat(64), originalContentHash: origin === 'manual' ? null : 'h'.repeat(64),
      state: 'Approved', approval: { by: 'Reviewer Example', at: '2026-01-01T00:00:00.000Z', caseRevision: 2, contentHash: 'h'.repeat(64), note: null },
      exclusion: null, publication: null, updatedAt: '2026-01-01T00:00:00.000Z', updatedBy: 'Reviewer Example',
    });
    const existing = existingCasesOf({ items: [{ id: 1004, type: 'Test Case', title: 'Existing 1004', notes: [], steps: [{ stepId: 2, type: 'ActionStep', action: 'Open the page', expectedResult: 'The page opens.' }] }] } as unknown as Dossier);
    const cases = [mk(1, 'generated'), mk(2, 'generated', { disposition: 'reuse', existingTestCaseIds: [1004], steps: [] }), mk(3, 'manual', { title: MANUAL_TITLE })];
    const svc = new ExecutionStoryService(config, { executeInputs: () => ({}) } as never, { read: () => ({ cases }) } as never, { existingCases: () => existing });
    const got = svc.approvedCases(STORY, RUN_A);
    assert.deepEqual(got.map((c) => c.localCaseId), ['TC-001', 'TC-002', 'TC-003']);
    assert.deepEqual(got[1].case.steps.map((x) => x.action), ['Open the page'], 'the reuse case still gets the steps of its existing case');
    assert.deepEqual(got[2].case.steps, cases[2].case.steps, 'the manual case keeps its own steps');
    assert.equal(got[2].origin, 'manual');
    assert.deepEqual(got[0], cases[0]);
  });
});
