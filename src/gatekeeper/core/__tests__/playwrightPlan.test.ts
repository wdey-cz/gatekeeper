// V2 Playwright workflow, Stage 2: Save Plan for one saved execution story. Synthetic runs only, with fake Claude, a fake browser and fake jobs:
// no Azure DevOps, no real Claude, no Devtest browser, no network.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { loadEnvironmentBrowserConfig } from '../browser/config';
import type { McpHttpClient } from '../browser/mcpClient';
import { loadConfig } from '../config';
import { ExecutionStoryService, type ExecutionPlanFile } from '../execute/executionStory';
import { parsePlanCases } from '../execute/playwrightGenerate';
import { ExecutionPlaywrightPlanService, orderCasesByStory, redactValues, renderExecutionPlan, unavailableData, validateStoryPlan } from '../execute/playwrightPlan';
import { PlaywrightExecutionStore } from '../execute/playwrightExecutionStore';
import { FeatureSet, featureCaseFacts, renderFeatureFile } from '../execute/gherkin';
import { playwrightPlanPrompt } from '../execute/prompt';
import { PlaywrightPlanOutput, playwrightPlanJsonSchema } from '../execute/schema';
import { Cancelled, PlaywrightPlanService, StepFailure, type DiscoveryInput, type PlanProgress } from '../execute/service';
import { ExecuteError } from '../execute/store';
import { loadRun } from '../publish/runs';
import { WorkspaceService } from '../publish/workspace';
import { SecretBox } from '../review/secrets';
import { ReviewService } from '../review/service';
import { validDesign, validReview } from './fixtures/design';
import { TEST_ENVIRONMENTS } from './fixtures/environments';
import { outcome, scripted } from './fixtures/fakeClaude';
import { ACTOR, newRepo, RUN_A, STORY, writeRun } from './fixtures/publishFakes';
import { TEST_TARGET_ENV } from './fixtures/target';

const EXEC = 'ES20260101T000000Z-abcdef';
const IDS = { storyId: STORY, runId: RUN_A, executionId: EXEC };
const VALUE = 'VCC-4711-SECRETVALUE';
const real = loadConfig(TEST_TARGET_ENV, process.cwd());
const ORION = 'https://devtest.example.com/orion/queue';
const COMPASS = 'https://devtest.example.com/compass/ui/main';
const AUTO_PASSWORD = 'Zq7!synthetic-pass-9';

const storyFile = (over: Partial<ExecutionPlanFile> = {}): ExecutionPlanFile => ({
  tokens_used: null, time_taken: 1000,
  execution_story: {
    environment: 'devtest', title: 'Widget checks', summary: 'Checks the widget text for the approved cases.',
    instructions: [
      { order: 1, instruction: `Open the widget record ${VALUE}`, expected_result: 'The widget opens', test_case_ids: ['TC-001', 'TC-002'], requirement_ids: ['REQ-001'], data_refs: ['Existing VCC ID'] },
      { order: 2, instruction: 'Look at the widget content', expected_result: 'Plain readable text is shown', test_case_ids: ['TC-001', 'TC-002'], requirement_ids: [], data_refs: [] },
    ],
  },
  test_cases_covered: [
    { test_case_id: 'TC-001', title: 'Synthetic case 1', requirement_ids: ['REQ-001'], instruction_orders: [1, 2] },
    { test_case_id: 'TC-002', title: 'Synthetic case 2', requirement_ids: ['REQ-001'], instruction_orders: [1, 2] },
  ],
  test_data_required: [{ name: 'Existing VCC ID', description: 'An existing VCC record that the cases open', test_case_ids: ['TC-001', 'TC-002'], kind: 'identifier', status: 'supplied', value: VALUE }],
  ...over,
});

const planOf = (ids: string[], over: (c: Record<string, any>) => void = () => undefined, top: Record<string, unknown> = {}) => ({
  schemaVersion: '1.0', storyId: STORY, generationRunId: RUN_A, environment: 'devtest', summary: 'Synthetic plan.',
  cases: ids.map((id) => {
    const c: Record<string, any> = {
      localCaseId: id, application: 'orion', startingPoint: 'Orion landing page', preconditions: ['Signed in.'],
      steps: [
        { order: 1, action: 'Open the widget page', expected: 'MODEL WORDING ONE', sourceStep: 1, locatorHint: 'link "Widgets"' },
        { order: 2, action: 'Read the widget content', expected: 'MODEL WORDING TWO', sourceStep: 2, locatorHint: null },
      ],
      dataNeeds: ['Existing VCC ID'], observations: ['The widget list loads after a short delay.'], risks: [], limitations: [],
    };
    over(c);
    return c;
  }),
  explorationNotes: [], ...top,
});

interface Setup { config: ReturnType<typeof baseConfig>; service: ExecutionPlaywrightPlanService; store: PlaywrightExecutionStore; dir: string; runDir: string; logs: string[]; stages: string[]; progress: (signal?: AbortSignal) => PlanProgress; seen: { inputs: DiscoveryInput[]; blocks: string[] }; jobs: { active: boolean | 'plan' | 'execute' }; setStory: (f: ExecutionPlanFile) => void; approve: (id: string) => Promise<void>; sessionDirs: string[] }
const baseConfig = () => { const repo = newRepo(); return { ...repo.config, execution: real.execution }; };

async function setup(o: { discover?: (input: DiscoveryInput) => Promise<{ structured: unknown; ok?: boolean }>; registry?: unknown; story?: ExecutionPlanFile; design?: (d: Record<string, any>) => void; writeStory?: boolean; executeCheck?: (ids: unknown) => { ready: boolean; note: string | null } } = {}): Promise<Setup> {
  const config = baseConfig();
  const design = validDesign() as Record<string, any>;
  design.testCases[0].steps[0].action = `Open the record ${VALUE} in the registry`;
  o.design?.(design);
  writeRun(config, RUN_A, { design: design as never, review: validReview([]) });
  const workspaces = new WorkspaceService(config);
  await workspaces.init(STORY, RUN_A, ACTOR);
  const approve = async (id: string): Promise<void> => {
    let w = workspaces.require(STORY, RUN_A);
    const c = w.cases.find((x) => x.localCaseId === id)!;
    await workspaces.markReady(STORY, RUN_A, { actor: ACTOR, expectedRevision: w.revision, localCaseId: id, expectedCaseRevision: c.revision });
    w = workspaces.require(STORY, RUN_A);
    await workspaces.approveCase(STORY, RUN_A, { actor: ACTOR, expectedRevision: w.revision, localCaseId: id, expectedCaseRevision: c.revision, expectedContentHash: c.contentHash });
  };
  await approve('TC-001');
  await approve('TC-002');
  const keyFile = path.join(config.artifactRoot, '..', 'pwplan-test-key', 'review.key');
  const review = new ReviewService(config, { now: () => new Date('2026-03-01T00:00:00.000Z'), assertRunUsable: (s, r) => { loadRun(config.artifactRoot, s, r); }, readWorkspace: (s, r) => workspaces.read(s, r), secrets: new SecretBox(() => keyFile) });
  const stories = new ExecutionStoryService(config, review, workspaces, { now: () => new Date('2026-12-13T10:00:00.000Z'), executable: 'unused', run: async () => { throw new Error('no Claude here'); } });
  const runDir = path.join(config.artifactRoot, String(STORY), RUN_A);
  const dir = path.join(runDir, 'execute', EXEC);
  mkdirSync(dir, { recursive: true });
  const setStory = (f: ExecutionPlanFile): void => writeFileSync(path.join(dir, 'execution_plan.json'), `${JSON.stringify(f, null, 2)}\n`);
  if (o.writeStory !== false) setStory(o.story ?? storyFile());
  const seen = { inputs: [] as DiscoveryInput[], blocks: [] as string[] };
  const sessionDirs: string[] = [];
  const planner = {
    discover: async (input: DiscoveryInput) => {
      seen.inputs.push(input);
      sessionDirs.push(input.sessionDir);
      seen.blocks.push(JSON.stringify(input.blocks([{ id: 'orion', label: 'Orion', url: ORION }])));
      const fn: (i: DiscoveryInput) => Promise<{ structured: unknown; ok?: boolean }> = o.discover ?? (async () => ({ structured: planOf(['TC-001', 'TC-002']) }));
      const r = await fn(input);
      return { ok: r.ok ?? true, structured: r.structured } as never;
    },
  };
  const jobs: { active: boolean | 'plan' | 'execute' } = { active: false };
  const logs: string[] = [];
  const stages: string[] = [];
  const registry = o.registry ?? { read: () => ({ entries: [{ generationRunId: RUN_A, localCaseId: 'TC-001', adoTestCaseId: 12345, status: 'published', verification: 'verified' }] }) };
  const service = new ExecutionPlaywrightPlanService(config, stories, planner as never, { now: () => new Date('2026-12-13T10:00:00.000Z'), jobActive: () => jobs.active, registry: registry as never, ...(o.executeCheck ? { executeCheck: o.executeCheck as never } : {}) });
  return {
    config, service, store: service.store, dir, runDir, logs, stages, seen, jobs, setStory, approve, sessionDirs,
    progress: (signal?: AbortSignal): PlanProgress => ({ ...(signal ? { signal } : {}), stage: (s) => stages.push(s), log: (m) => logs.push(m) }),
  };
}
const save = (s: Setup, signal?: AbortSignal) => s.service.savePlan({ ...IDS, actor: ACTOR, progress: s.progress(signal) });
const listing = (d: string): string[] => readdirSync(d).sort();

describe('Save Plan: the happy path', () => {
  it('saves plan.md and the state only after validation, with matching hashes and exactly the approved artifacts', async () => {
    const s = await setup();
    const before = readFileSync(path.join(s.dir, 'execution_plan.json'), 'utf8');
    const r = await save(s);
    assert.equal(r.status, 'succeeded', JSON.stringify(r.failure));
    assert.deepEqual(listing(s.dir), ['debug', 'execution_plan.json', 'plan.md', 'playwright-state.json']);
    const debugLog = readFileSync(path.join(s.dir, 'debug', 'planner.log'), 'utf8');
    for (const line of debugLog.trim().split('\n')) { const e = JSON.parse(line); assert.ok(typeof e.t === 'string' && typeof e.event === 'string'); }
    for (const m of ["prompt-blocks","planner-output","Plan saved successfully"]) assert.ok(debugLog.includes(m), `debug log lacks ${m}`);
    assert.ok(!debugLog.includes(VALUE), 'a supplied value is never written to a debug log');
    assert.deepEqual(listing(path.join(s.dir, 'debug')), ['planner.log']);
    assert.equal(readFileSync(path.join(s.dir, 'execution_plan.json'), 'utf8'), before);
    const state = s.store.readState(IDS)!;
    assert.equal(state.status, 'plan-saved');
    assert.equal(state.busy, null);
    assert.equal(state.lastError, null);
    assert.equal(state.plan?.sha256, createHash('sha256').update(readFileSync(path.join(s.dir, 'plan.md'))).digest('hex'));
    const v = s.service.view(IDS);
    assert.deepEqual([v.status, v.planVerified, v.canSavePlan, v.stale, v.executeReady, v.problems], ['plan-saved', true, true, false, false, []]);
    assert.equal(v.planMarkdown, readFileSync(path.join(s.dir, 'plan.md'), 'utf8'));
    assert.match(v.executeNote ?? '', /not available/, 'without a backend readiness check Execute is never offered');
    // nothing of the run-level planner is created
    assert.deepEqual(listing(path.join(s.runDir, 'execute')), [EXEC]);
  });

  it('prints the original approved text verbatim, stable expected-result IDs, ADO IDs and the traceability table, and ignores the model wording', async () => {
    const s = await setup();
    await save(s);
    const md = readFileSync(path.join(s.dir, 'plan.md'), 'utf8');
    assert.match(md, /Expected \[TC-001\.S2\]: The widget shows plain readable text \(variant 1\) without markup tags\./);
    assert.match(md, /Expected \[TC-002\.S2\]: The widget shows plain readable text \(variant 2\) without markup tags\./);
    assert.doesNotMatch(md, /\[TC-001\.S1\]/, 'a step without an expected result has no expected-result ID');
    assert.match(md, /- Objective|### Objective \(original\)\n\nProve the widget shows readable text\./);
    assert.match(md, /- ADO test case ID: 12345/);
    assert.match(md, /- ADO test case ID: not published/);
    assert.match(md, /\| Instruction \| Test cases \| Requirements \|/);
    assert.match(md, /\| 2\. Look at the widget content \| TC-001, TC-002 \| - \|/);
    assert.match(md, /\| TC-001\.S2 \| 2 \|/, 'every expected result maps to a planned step');
    assert.doesNotMatch(md, /MODEL WORDING/);
    assert.match(md, /Locator hint: link "Widgets"/);
  });

  it('never lets a supplied value into a prompt, plan.md, a log line, a stage, the state or the discovery input', async () => {
    const s = await setup();
    await save(s);
    const md = readFileSync(path.join(s.dir, 'plan.md'), 'utf8');
    assert.ok(!md.includes(VALUE));
    assert.match(md, /Open the record <Existing VCC ID> in the registry/, 'a value in original text is replaced by its data name');
    assert.ok(s.seen.blocks.every((b) => !b.includes(VALUE)), 'the prompt blocks carry no value');
    assert.match(s.seen.blocks[0], /Existing VCC ID/);
    assert.match(s.seen.blocks[0], /"valueSupplied":true/);
    assert.ok(![...s.logs, ...s.stages].some((l) => l.includes(VALUE)));
    assert.ok(!readFileSync(path.join(s.dir, 'playwright-state.json'), 'utf8').includes(VALUE));
    assert.ok(!JSON.stringify(s.service.view(IDS)).includes(VALUE));
  });

  it('reports genuine [Planner] progress and removes the temporary session folder', async () => {
    const s = await setup();
    await save(s);
    const planner = s.logs.filter((l) => l.startsWith('[Planner] '));
    for (const m of ['Preparing execution inputs', 'Reading execution story', 'Mapping approved test cases', 'Validating the plan', 'Saving the plan', 'Plan saved successfully']) {
      assert.ok(planner.some((l) => l.includes(m)), `missing: ${m}`);
    }
    assert.ok(planner.some((l) => /2 approved case\(s\), 2 instruction\(s\), 1 published ADO test case\(s\)/.test(l)));
    assert.ok(s.logs.every((l) => l.startsWith('[Planner] ')));
    assert.equal(s.sessionDirs.length, 1);
    assert.equal(existsSync(s.sessionDirs[0]), false, 'the temporary session folder is removed');
  });

  it('shows a case as not published when the registry is unreadable, without failing the plan', async () => {
    const s = await setup({ registry: { read: () => { throw new Error('damaged'); } } });
    const r = await save(s);
    assert.equal(r.status, 'succeeded');
    assert.ok(s.logs.some((l) => /registry could not be read/.test(l)));
    assert.match(readFileSync(path.join(s.dir, 'plan.md'), 'utf8'), /ADO test case ID: not published/);
  });

  it('ignores registry entries that are not verified, ambiguous or of another run', async () => {
    const entry = (over: Record<string, unknown>) => ({ generationRunId: RUN_A, localCaseId: 'TC-001', adoTestCaseId: 111, status: 'published', verification: 'verified', ...over });
    for (const entries of [[entry({ verification: 'pending' })], [entry({ status: 'in-progress' })], [entry({}), entry({ adoTestCaseId: 222 })], [entry({ generationRunId: '20250101T000000Z-bbbbbb' })], [entry({ adoTestCaseId: null })]]) {
      const s = await setup({ registry: { read: () => ({ entries }) } });
      await save(s);
      assert.doesNotMatch(readFileSync(path.join(s.dir, 'plan.md'), 'utf8'), /ADO test case ID: \d+/);
    }
  });
});

describe('Save Plan: the order of the execution story', () => {
  const ins = (order: number, ...ids: string[]) => ({ order, test_case_ids: ids });
  const ids = (cs: Array<{ localCaseId: string }>) => cs.map((c) => c.localCaseId);
  const cases = ['TC-001', 'TC-002', 'TC-003', 'TC-004', 'TC-005'].map((localCaseId) => ({ localCaseId }));

  it('orders cases by the instruction that names only that case, ahead of the shared one', () => {
    const story = [ins(1, 'TC-001', 'TC-002', 'TC-003', 'TC-004', 'TC-005'), ins(2, 'TC-004'), ins(3, 'TC-002'), ins(4, 'TC-001'), ins(5, 'TC-005'), ins(6, 'TC-003')];
    assert.deepEqual(ids(orderCasesByStory(cases, story)), ['TC-004', 'TC-002', 'TC-001', 'TC-005', 'TC-003']);
  });

  it('keeps the approved order for equal places and for cases the story does not mention, and does not change its input', () => {
    const story = [ins(2, 'TC-003', 'TC-001'), ins(1, 'TC-005')];
    const before = ids(cases);
    assert.deepEqual(ids(orderCasesByStory(cases, story)), ['TC-005', 'TC-001', 'TC-003', 'TC-002', 'TC-004']);
    assert.deepEqual(ids(cases), before);
    assert.deepEqual(ids(orderCasesByStory(cases, [])), before);
  });

  it('the batches of the planner follow the story order across the batch boundary', () => {
    const many = Array.from({ length: 7 }, (_, i) => ({ localCaseId: 'TC-00' + (i + 1) }));
    const story = [ins(10, ...ids(many)), ins(2, 'TC-007'), ins(3, 'TC-006'), ins(4, 'TC-001')];
    const ordered = ids(orderCasesByStory(many, story));
    assert.deepEqual(ordered.slice(0, 3), ['TC-007', 'TC-006', 'TC-001']);
    assert.deepEqual(ordered.slice(3), ['TC-002', 'TC-003', 'TC-004', 'TC-005']);
  });
});

describe('Save Plan: failures leave no plan and can be retried', () => {
  const noPlan = (s: Setup): void => { assert.equal(existsSync(path.join(s.dir, 'plan.md')), false); assert.deepEqual(listing(s.dir).filter((n) => n !== 'debug'), ['execution_plan.json', 'playwright-state.json']); };

  it('a planner session failure records plan-failed with the sanitized reason, keeps Execute disabled and allows a retry', async () => {
    let n = 0;
    const s = await setup({ discover: async () => { n += 1; if (n === 1) throw new StepFailure('session', 'The planner session failed: boom at C:\\Users\\x\\y.ts for a@b.example'); return { structured: planOf(['TC-001', 'TC-002']) }; } });
    const r = await save(s);
    assert.equal(r.status, 'failed');
    assert.equal(r.failure?.kind, 'session');
    assert.doesNotMatch(r.failure?.message ?? '', /Users|a@b\.example/);
    noPlan(s);
    const v = s.service.view(IDS);
    assert.deepEqual([v.status, v.planVerified, v.canSavePlan, v.executeReady], ['plan-failed', false, true, false]);
    assert.match(v.lastError?.message ?? '', /planner session failed/);
    assert.ok(s.logs.some((l) => /^\[Planner\] Planning failed: /.test(l)));
    await s.service.prepare(IDS);
    assert.equal((await save(s)).status, 'succeeded');
    assert.equal(s.service.view(IDS).status, 'plan-saved');
    assert.equal(s.service.view(IDS).lastError, null);
  });

  it('refuses output that does not match the schema', async () => {
    const s = await setup({ discover: async () => ({ structured: { nonsense: true } }) });
    const r = await save(s);
    assert.equal(r.status, 'failed');
    assert.equal(r.failure?.kind, 'invalid-output');
    noPlan(s);
  });

  it('refuses a plan that omits an approved case', async () => {
    const s = await setup({ discover: async () => ({ structured: planOf(['TC-001']) }) });
    const r = await save(s);
    assert.equal(r.status, 'failed');
    assert.match(r.failure?.message ?? '', /TC-002 is approved but was not planned/);
    noPlan(s);
  });

  it('refuses a plan that does not reference an original step with an expected result', async () => {
    const s = await setup({ discover: async () => ({ structured: planOf(['TC-001', 'TC-002'], (c) => { c.steps[1].sourceStep = null; }) }) });
    const r = await save(s);
    assert.equal(r.status, 'failed');
    assert.match(r.failure?.message ?? '', /TC-001\.S2 has an expected result but no planned step references case step 2/);
    noPlan(s);
  });

  it('skips a case whose test data is not in the execution story and plans the others, instead of failing the plan', async () => {
    const s = await setup({ discover: async () => ({ structured: planOf(['TC-001', 'TC-002'], (c) => { if (c.localCaseId === 'TC-002') c.dataNeeds = ['Synthetic Provider Name and Credentials value']; }) }) });
    const r = await save(s);
    assert.equal(r.status, 'succeeded', JSON.stringify(r.failure));
    assert.equal(r.planned, 1);
    assert.equal(r.skipped?.length, 1);
    assert.equal(r.skipped?.[0].caseId, 'TC-002');
    assert.match(r.skipped?.[0].reason ?? '', /required test data unavailable: "Synthetic Provider Name and Credentials value" is not test data of the execution story/);
    const md = readFileSync(path.join(s.dir, 'plan.md'), 'utf8');
    assert.match(md, /- Approved cases planned: TC-001\n/);
    assert.match(md, /- Approved cases skipped: TC-002 \(required test data unavailable/);
    assert.match(md, /\| TC-002 \| Skipped — required test data unavailable \|/);
    assert.match(md, /\| TC-001 \| Planned \| - \|/);
    // The skipped case keeps its ID, status, reason and original wording, and has no automation steps.
    const sec = md.slice(md.indexOf('## Scenario 2: TC-002'));
    assert.match(sec, /- Status: Skipped — required test data unavailable/);
    assert.match(sec, /- Skip reason: required test data unavailable/);
    assert.match(sec, /Expected \[TC-002\.S2\]: The widget shows plain readable text \(variant 2\) without markup tags\./);
    assert.doesNotMatch(sec, /Planned automation steps/);
    // The plan still names every approved case, so save, generate and run keep working, and the state is a saved plan.
    assert.deepEqual(parsePlanCases(md).map((p) => [p.caseId, p.skipped !== undefined]), [['TC-001', false], ['TC-002', true]]);
    assert.equal(s.store.readState(IDS)!.status, 'plan-saved');
    assert.ok(s.logs.some((l) => /TC-002 skipped: required test data unavailable/.test(l)));
    assert.ok(s.logs.some((l) => /Cases: 1 case\(s\) planned, 1 skipped/.test(l)));
  });

  it('skips a case with ambiguous data, never guessing; an unsupplied item the planner names but the story does not list for the case is optional and stays planned', async () => {
    const story = storyFile({ test_data_required: [
      { name: 'Existing VCC ID', description: 'An existing VCC record', test_case_ids: ['TC-001'], kind: 'identifier', status: 'supplied', value: VALUE },
      { name: 'existing vcc id', description: 'The same name again', test_case_ids: ['TC-009'], kind: 'identifier', status: 'supplied', value: 'VCC-0002' },
      { name: 'Second record', description: 'Another record', test_case_ids: ['TC-009'], kind: 'identifier', status: 'missing', value: null },
    ] });
    const s = await setup({ story, discover: async () => ({ structured: planOf(['TC-001', 'TC-002'], (c) => { c.dataNeeds = c.localCaseId === 'TC-001' ? ['Existing VCC ID'] : ['Second record']; }) }) });
    const r = await save(s);
    assert.equal(r.status, 'succeeded', JSON.stringify(r.failure));
    assert.deepEqual(r.skipped?.map((x) => x.caseId), ['TC-001']);
    assert.match(r.skipped?.[0].reason ?? '', /matches more than one test data item/);
    assert.equal(r.planned, 1, 'TC-002 names an item without a value that the story does not list for it: optional, still planned');
  });

  it('skips a case the story lists under an item without a supplied value, whether or not the planner names it, and plans the others', async () => {
    const story = storyFile({ test_data_required: [
      { name: 'Existing VCC ID', description: 'An existing VCC record', test_case_ids: ['TC-001', 'TC-002'], kind: 'identifier', status: 'supplied', value: VALUE },
      { name: 'Provider login', description: 'A credential that is never collected', test_case_ids: ['TC-002'], kind: 'credential', status: 'withheld', value: null },
    ] });
    const s = await setup({ story });
    const r = await save(s);
    assert.equal(r.status, 'succeeded', JSON.stringify(r.failure));
    assert.deepEqual(r.skipped?.map((x) => x.caseId), ['TC-002']);
    assert.match(r.skipped?.[0].reason ?? '', /"Provider login" has no supplied value/);
    assert.equal(r.planned, 1);
    const md = readFileSync(path.join(s.dir, 'plan.md'), 'utf8');
    assert.match(md, /\| TC-002 \| Skipped — required test data unavailable \| required test data unavailable: "Provider login" has no supplied value \|/);
    assert.match(md, /Expected \[TC-002\.S2\]:/, 'the original wording is kept');
    assert.deepEqual(parsePlanCases(md).map((p) => [p.caseId, p.skipped !== undefined]), [['TC-001', false], ['TC-002', true]]);
  });

  it('unavailableData: required means listed by the story for the case; nothing is invented, and a supplied or unrelated item changes nothing', () => {
    const cases = [{ localCaseId: 'TC-001', case: { steps: [] } }, { localCaseId: 'TC-002', case: { steps: [] } }] as never;
    const item = (name: string, ids: string[], status: 'supplied' | 'missing' | 'withheld', value: string | null) => ({ name, description: 'd', test_case_ids: ids, kind: status === 'withheld' ? 'credential' : 'identifier', status, value });
    const out = PlaywrightPlanOutput.parse(planOf(['TC-001', 'TC-002'], (c) => { c.dataNeeds = ['Alpha']; }));
    const data = [item('Alpha', ['TC-001', 'TC-002'], 'supplied', 'a-1'), item('Beta', ['TC-002'], 'missing', null), item('Gamma', ['TC-009'], 'withheld', null)] as never;
    const r = unavailableData(out, cases, data);
    assert.equal(r.has('TC-001'), false, 'a supplied item, and an unsupplied item of another case, do not skip it');
    assert.match(r.get('TC-002') ?? '', /"Beta" has no supplied value/);
    assert.doesNotMatch(r.get('TC-002') ?? '', /Gamma|Alpha/);
    // The planner naming an unsupplied item that the story does not list for the case is optional data: not required, not skipped.
    const named = PlaywrightPlanOutput.parse(planOf(['TC-001'], (c) => { c.dataNeeds = ['Gamma']; }));
    assert.equal(unavailableData(named, [cases[0]], data).has('TC-001'), false);
  });

  it('the data names are compared without case, and an exactly named supplied item is not skipped', () => {
    const wc = { localCaseId: 'TC-001', case: { steps: [] } } as never;
    const data = [{ name: 'Existing VCC ID', description: 'd', test_case_ids: ['TC-001'], kind: 'identifier', status: 'supplied', value: 'v' }] as never;
    const out = PlaywrightPlanOutput.parse(planOf(['TC-001'], (c) => { c.dataNeeds = ['existing vcc id']; }));
    assert.equal(unavailableData(out, [wc], data).size, 0);
    const twice = [...(data as unknown as unknown[]), { name: 'existing vcc id', description: 'd', test_case_ids: ['TC-009'], kind: 'identifier', status: 'supplied', value: 'w' }] as never;
    assert.match(unavailableData(out, [wc], twice).get('TC-001') ?? '', /matches more than one test data item/);
  });

  it('fails with "No executable cases are available" when every case is skipped, and saves no plan', async () => {
    const s = await setup({ discover: async () => ({ structured: planOf(['TC-001', 'TC-002'], (c) => { c.dataNeeds = ['Invented data']; }) }) });
    const r = await save(s);
    assert.equal(r.status, 'failed');
    assert.equal(r.failure?.kind, 'no-executable-cases');
    assert.match(r.failure?.message ?? '', /No executable cases are available/);
    assert.match(r.failure?.message ?? '', /TC-001: required test data unavailable/);
    noPlan(s);
  });

  it('a skipped case does not hide other problems: a planned case with an unreferenced expected result still fails the plan', async () => {
    const s = await setup({ discover: async () => ({ structured: planOf(['TC-001', 'TC-002'], (c) => { if (c.localCaseId === 'TC-002') c.dataNeeds = ['Invented data']; else c.steps[1].sourceStep = null; }) }) });
    const r = await save(s);
    assert.equal(r.status, 'failed');
    assert.match(r.failure?.message ?? '', /TC-001\.S2 has an expected result but no planned step references case step 2/);
    noPlan(s);
  });

  it('replaces a supplied value that appears in model text by its data name instead of storing it', async () => {
    const s = await setup({ discover: async () => ({ structured: planOf(['TC-001', 'TC-002'], (c) => { c.observations = [`The record ${VALUE} is listed first.`]; }) }) });
    assert.equal((await save(s)).status, 'succeeded');
    const md = readFileSync(path.join(s.dir, 'plan.md'), 'utf8');
    assert.ok(!md.includes(VALUE));
    assert.match(md, /The record <Existing VCC ID> is listed first\./);
  });

  it('records sign-in blocked and browser unavailable failures with their causes', async () => {
    for (const [kind, message] of [['sign-in', 'Automated sign-in to Orion stopped (mfa). The planning attempt is Blocked; nothing was retried.'], ['browser-missing', 'Microsoft Edge is not installed; it is mandatory (no fallback browser).']] as const) {
      const s = await setup({ discover: async () => { throw new StepFailure(kind, message); } });
      const r = await save(s);
      assert.equal(r.status, 'failed');
      assert.equal(r.failure?.kind, kind);
      assert.equal(s.service.view(IDS).lastError?.message, message);
      noPlan(s);
    }
  });

  it('cancellation records plan-failed with the message "cancelled" and saves nothing', async () => {
    const ac = new AbortController();
    const s = await setup({ discover: async () => { ac.abort(); throw new Cancelled(); } });
    const r = await save(s, ac.signal);
    assert.equal(r.status, 'cancelled');
    const v = s.service.view(IDS);
    assert.equal(v.status, 'plan-failed');
    assert.equal(v.lastError?.message, 'cancelled');
    assert.equal(v.canSavePlan, true);
    noPlan(s);
    assert.ok(s.logs.some((l) => /Planning cancelled/.test(l)));
  });

  it('refuses when the approved cases changed since the execution story was created', async () => {
    const s = await setup();
    await s.approve('TC-003');
    const r = await save(s);
    assert.equal(r.status, 'failed');
    assert.match(r.failure?.message ?? '', /approved test cases changed/);
    noPlan(s);
  });
});

describe('Save Plan: preflight, recovery, concurrency and stale plans', () => {
  it('refuses an unknown or unsaved story and a run without approved cases', async () => {
    const s = await setup();
    await assert.rejects(s.service.prepare({ ...IDS, executionId: 'ES20260101T000000Z-ffffff' }), (e: unknown) => e instanceof ExecuteError && e.code === 'not-found');
    const none = await setup({ writeStory: false });
    await assert.rejects(none.service.prepare(IDS), (e: unknown) => e instanceof ExecuteError);
    assert.deepEqual(listing(none.dir), []);
  });

  it('allows Save Plan for a story that has no state yet, and reports the story-ready view', async () => {
    const s = await setup();
    await s.service.prepare(IDS);
    const v = s.service.view(IDS);
    assert.deepEqual([v.status, v.canSavePlan, v.planVerified, v.executeReady, v.planSaved], ['story-ready', true, false, false, false]);
    assert.deepEqual(listing(s.dir), ['execution_plan.json']);
  });

  it('recovers an operation that is provably orphaned: this process without a job, or a process that no longer exists', async () => {
    for (const dead of [false, true]) {
      const s = await setup();
      await s.store.begin(IDS, 'plan', 0); // recorded by this process; no job exists
      if (dead) {
        const f = path.join(s.dir, 'playwright-state.json');
        const st = JSON.parse(readFileSync(f, 'utf8'));
        st.busy.pid = spawnSync(process.execPath, ['-e', '0']).pid;
        writeFileSync(f, JSON.stringify(st));
      }
      const before = s.service.view(IDS);
      assert.equal(before.recovery.state, 'will-recover');
      assert.equal(before.canSavePlan, true);
      assert.equal(before.busy?.operation, 'plan');
      assert.ok(!JSON.stringify(before).match(/"pid"|"token"/));
      await s.service.prepare(IDS);
      const after = s.service.view(IDS);
      assert.deepEqual([after.status, after.recovery.state, after.lastError?.stage], ['plan-failed', 'none', 'interrupted']);
      assert.equal((await save(s)).status, 'succeeded');
    }
  });

  it('never recovers while a job is queued or running, nor an operation of another live process', async () => {
    const s = await setup();
    await s.store.begin(IDS, 'plan', 0);
    s.jobs.active = true;
    assert.equal(s.service.view(IDS).recovery.state, 'blocked');
    await assert.rejects(s.service.prepare(IDS), /still queued or running/);
    assert.equal(s.store.read(IDS).status, 'planning');
    s.jobs.active = false;
    const f = path.join(s.dir, 'playwright-state.json');
    const st = JSON.parse(readFileSync(f, 'utf8'));
    st.busy.pid = process.ppid; // the parent process: alive, and not this one
    writeFileSync(f, JSON.stringify(st));
    const v = s.service.view(IDS);
    assert.equal(v.recovery.state, 'blocked');
    assert.equal(v.canSavePlan, false);
    assert.match(v.recovery.reason ?? '', /another running process/);
    await assert.rejects(s.service.prepare(IDS), /another running process/);
    assert.equal(s.store.read(IDS).status, 'planning');
    assert.ok(s.store.read(IDS).busy);
  });

  it('refuses a second Save Plan while one is running and lets the first finish', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const s = await setup({ discover: async () => { await gate; return { structured: planOf(['TC-001', 'TC-002']) }; } });
    const first = save(s);
    for (let i = 0; i < 200 && s.seen.inputs.length === 0; i += 1) await new Promise((r) => setTimeout(r, 10));
    assert.equal(s.seen.inputs.length, 1, 'the first attempt reached discovery');
    const second = await save(s);
    assert.equal(second.status, 'failed');
    assert.match(second.failure?.message ?? '', /already running/);
    assert.equal(s.seen.inputs.length, 1, 'the second attempt never started a discovery');
    assert.equal(s.store.read(IDS).busy?.operation, 'plan', 'the second attempt did not touch the first one\'s operation');
    release();
    assert.equal((await first).status, 'succeeded');
    assert.equal(s.service.view(IDS).status, 'plan-saved');
  });

  it('Execute readiness comes from the backend check and can only narrow what the store allows', async () => {
    let calls = 0;
    const s = await setup({ executeCheck: () => { calls += 1; return { ready: true, note: null }; } });
    let v = s.service.view(IDS);
    assert.deepEqual([v.executeReady, v.executeNote, calls], [false, 'Save the plan first.', 0], 'nothing is checked before a plan is saved');
    await save(s);
    v = s.service.view(IDS);
    assert.deepEqual([v.executeReady, v.executeNote, calls], [true, null, 1]);
    s.setStory(storyFile({ execution_story: { ...storyFile().execution_story, summary: 'A changed summary.' } }));
    v = s.service.view(IDS);
    assert.deepEqual([v.executeReady, v.stale], [false, true], 'a stale plan is never ready, whatever the check says');
    assert.match(v.executeNote ?? '', /save a new plan/);
    assert.equal(calls, 1);
  });

  it('a check that says no explains why, and a check that throws leaves Execute disabled without leaking the error', async () => {
    const no = await setup({ executeCheck: () => ({ ready: false, note: 'Automated sign-in is required and is not configured.' }) });
    await save(no);
    assert.deepEqual([no.service.view(IDS).executeReady, no.service.view(IDS).executeNote], [false, 'Automated sign-in is required and is not configured.']);
    const bad = await setup({ executeCheck: () => { throw new Error('boom C:\\secret\\path'); } });
    await save(bad);
    const v = bad.service.view(IDS);
    assert.equal(v.executeReady, false);
    assert.ok(!(v.executeNote ?? '').includes('secret'));
  });

  it('Execute is not ready while an operation is recorded as running, even when the check says yes', async () => {
    const s = await setup({ executeCheck: () => ({ ready: true, note: null }) });
    await save(s);
    assert.equal(s.service.view(IDS).executeReady, true);
    await s.store.begin(IDS, 'generate', s.store.read(IDS).revision);
    const v = s.service.view(IDS);
    assert.deepEqual([v.executeReady, v.busy?.operation], [false, 'generate']);
  });

  it('a changed story makes the plan stale, disables Execute, never regenerates it and requires a new Save Plan', async () => {
    const s = await setup();
    await save(s);
    const planBefore = readFileSync(path.join(s.dir, 'plan.md'), 'utf8');
    s.setStory(storyFile({ execution_story: { ...storyFile().execution_story, summary: 'A changed summary.' } }));
    const v = s.service.view(IDS);
    assert.deepEqual([v.stale, v.planVerified, v.canSavePlan, v.executeReady], [true, false, true, false]);
    assert.equal(readFileSync(path.join(s.dir, 'plan.md'), 'utf8'), planBefore);
    await s.service.prepare(IDS);
    assert.equal((await save(s)).status, 'succeeded');
    const w = s.service.view(IDS);
    assert.deepEqual([w.stale, w.planVerified, w.canSavePlan], [false, true, true]);
  });

  it('accepts Save Plan when a valid plan already exists: it can be replaced', async () => {
    const s = await setup();
    await save(s);
    await s.service.prepare(IDS);
  });

  it('an edited plan.md is the plan: shown as verified with its new text, and never repaired', async () => {
    const s = await setup();
    await save(s);
    writeFileSync(path.join(s.dir, 'plan.md'), '# edited\n');
    const v = s.service.view(IDS);
    assert.equal(v.planVerified, true);
    assert.equal(v.planMarkdown, '# edited\n');
    assert.equal(readFileSync(path.join(s.dir, 'plan.md'), 'utf8'), '# edited\n');
  });

  it('saves an edited plan that still describes every approved case, clears the tests, and starts no job', async () => {
    const s = await setup();
    await save(s);
    const plan = readFileSync(path.join(s.dir, 'plan.md'), 'utf8');
    const edited = plan + '\nA note a person added.\n';
    const rev = s.service.view(IDS).revision;
    const r = await s.service.saveEditedPlan({ ...IDS, markdown: edited, expectedRevision: rev });
    assert.equal(r.revision > rev, true);
    assert.equal(readFileSync(path.join(s.dir, 'plan.md'), 'utf8'), edited);
    const v = s.service.view(IDS);
    assert.deepEqual([v.status, v.planVerified, v.testsGenerated, v.problems], ['plan-saved', true, false, []]);
  });

  it('refuses an edited plan that loses an approved case or an expected result, is stale, empty, or while a job runs; nothing is written', async () => {
    const s = await setup();
    await save(s);
    const p = path.join(s.dir, 'plan.md');
    const plan = readFileSync(p, 'utf8');
    const rev = s.service.view(IDS).revision;
    const bad = async (markdown: string, expectedRevision: number, re: RegExp): Promise<void> => {
      await assert.rejects(() => s.service.saveEditedPlan({ ...IDS, markdown, expectedRevision }), re);
      assert.equal(readFileSync(p, 'utf8'), plan, 'nothing was written');
    };
    await bad(plan.replace(/## Scenario 2: TC-002/, '## Scenario 2: TC-009'), rev, /exactly the approved cases/);
    await bad(plan.replace(/ {3}- Expected \[TC-001\.S\d+\]/, '   - Expected [TC-001.S9]'), rev, /expected results of TC-001/);
    await bad(plan, rev + 5, /changed since it was read/);
    await bad('   ', rev, /empty/);
    s.jobs.active = 'plan';
    await bad(plan, rev, /still queued or running/);
  });
});

describe('Save Plan: helpers', () => {
  it('redacts supplied values of four or more characters by data name, longest first', () => {
    const values = [{ name: 'A', value: 'abcd' }, { name: 'B', value: 'abcdef' }, { name: 'C', value: 'xy' }];
    assert.equal(redactValues('abcdef abcd xy', values), '<B> <A> xy');
  });

  it('validates data names case-insensitively and reports unreferenced expected results with their stable ID', () => {
    const wc = { localCaseId: 'TC-001', case: { steps: [{ action: 'a', expectedResult: '' }, { action: 'b', expectedResult: 'r' }] } } as never;
    const out = PlaywrightPlanOutput.parse(planOf(['TC-001'], (c) => { c.dataNeeds = ['existing vcc id']; c.steps = [{ order: 1, action: 'x', expected: null, sourceStep: 1, locatorHint: null }]; }));
    assert.deepEqual(validateStoryPlan(out, [wc]), ['TC-001.S2 has an expected result but no planned step references case step 2']);
    const ok = PlaywrightPlanOutput.parse(planOf(['TC-001'], (c) => { c.dataNeeds = ['existing vcc id']; }));
    assert.deepEqual(validateStoryPlan(ok, [wc]), []);
  });

  it('renders deterministically', async () => {
    const s = await setup();
    const out = PlaywrightPlanOutput.parse(planOf(['TC-001', 'TC-002']));
    const ws = new WorkspaceService(s.config).require(STORY, RUN_A).cases.filter((c) => ['TC-001', 'TC-002'].includes(c.localCaseId));
    const ctx = { storyId: STORY, runId: RUN_A, executionId: EXEC, environment: 'devtest', project: 'Project', cases: ws, adoIds: new Map<string, number>(), story: { execution_story: storyFile().execution_story } };
    assert.equal(renderExecutionPlan(out, ctx), renderExecutionPlan(out, ctx));
  });
});

describe('DOM observations in the plan', () => {
  const dom = {
    step: 1, uiState: 'evidence section visible', kind: 'observed', role: 'button', name: 'View additional evidence', text: null,
    parent: 'generic "Supporting Evidence (1)"', children: [], relationship: 'The heading and this button are siblings in the header row; the evidence card is in a different container',
    locatorHint: 'button "View additional evidence"', attributes: [],
  };
  const ctxOf = async (adoIds = new Map<string, number>([['TC-001', 205068]])) => {
    const s = await setup();
    const ws = new WorkspaceService(s.config).require(STORY, RUN_A).cases.filter((c) => ['TC-001', 'TC-002'].includes(c.localCaseId));
    return { storyId: STORY, runId: RUN_A, executionId: EXEC, environment: 'devtest', project: 'Project', cases: ws, adoIds, story: { execution_story: storyFile().execution_story } };
  };

  it('accepts a plan without observations (default empty) and requires them in the schema sent to the planner', () => {
    const out = PlaywrightPlanOutput.parse(planOf(['TC-001']));
    assert.deepEqual(out.cases[0].domObservations, []);
    const schema = JSON.stringify(playwrightPlanJsonSchema());
    assert.match(schema, /domObservations/);
    assert.match(schema, /"assumption"/);
  });

  it('refuses unknown fields, an unknown kind and oversize lists', () => {
    const bad = (mutate: (d: Record<string, any>) => void) => PlaywrightPlanOutput.safeParse(planOf(['TC-001'], (c) => { const d = { ...dom, attributes: [] } as Record<string, any>; mutate(d); c.domObservations = [d]; })).success;
    assert.equal(bad(() => undefined), true);
    assert.equal(bad((d) => { d.selector = 'div > span'; }), false, 'no free selector field');
    assert.equal(bad((d) => { d.kind = 'guess'; }), false);
    assert.equal(bad((d) => { d.attributes = Array.from({ length: 7 }, () => ({ name: 'a', value: 'b' })); }), false);
    assert.equal(PlaywrightPlanOutput.safeParse(planOf(['TC-001'], (c) => { c.domObservations = Array.from({ length: 31 }, () => dom); })).success, false);
  });

  it('renders a ### DOM Observations section in each Planned scenario, tied to the case, ADO ID, step and state, and keeps the parser contract', async () => {
    const ctx = await ctxOf();
    const out = PlaywrightPlanOutput.parse(planOf(['TC-001', 'TC-002'], (c) => { if (c.localCaseId === 'TC-001') c.domObservations = [dom, { ...dom, step: null, kind: 'assumption', role: 'article', name: null, parent: null, relationship: null, locatorHint: null, uiState: 'start', attributes: [{ name: 'data-testid', value: 'evidence-card' }] }]; }));
    const md = renderExecutionPlan(out, ctx);
    assert.equal((md.match(/^### DOM Observations$/gm) ?? []).length, 2, 'one section per planned scenario');
    const first = md.slice(md.indexOf('### DOM Observations'), md.indexOf('## Scenario 2'));
    assert.match(first, /\[TC-001 \| ADO 205068 \| step 1 \| state: evidence section visible\] Observed: button "View additional evidence"/);
    assert.match(first, /- Parent: generic "Supporting Evidence \(1\)"/);
    assert.match(first, /- Relationship: The heading and this button are siblings/);
    assert.match(first, /- Attributes: none visible in the snapshot/);
    assert.match(first, /\[TC-001 \| ADO 205068 \| start \| state: start\] Assumption \(not observed\): article/);
    assert.match(first, /- Attributes: data-testid="evidence-card"/);
    const second = md.slice(md.indexOf('### DOM Observations', md.indexOf('## Scenario 2')));
    assert.match(second, /- None recorded\. Not enough DOM information was observed for this scenario; locators must not be inferred from this plan\./);
    // the Generator's reader sees the same cases and expected-result IDs as without the section
    const parsed = parsePlanCases(md);
    assert.deepEqual(parsed.map((p) => p.caseId), ['TC-001', 'TC-002']);
    assert.equal(parsed[0].adoId, 205068);
    const plain = parsePlanCases(renderExecutionPlan(PlaywrightPlanOutput.parse(planOf(['TC-001', 'TC-002'])), ctx));
    assert.deepEqual(parsed.map((p) => p.expectedIds), plain.map((p) => p.expectedIds));
    assert.equal(renderExecutionPlan(out, ctx), md, 'deterministic');
  });

  it('prints no observation section for a skipped case', async () => {
    const ctx = await ctxOf();
    const out = PlaywrightPlanOutput.parse(planOf(['TC-002']));
    const md = renderExecutionPlan(out, { ...ctx, skipped: new Map([['TC-001', 'required test data unavailable']]) });
    const sc1 = md.slice(md.indexOf('## Scenario 1'), md.indexOf('## Scenario 2'));
    assert.ok(!sc1.includes('### DOM Observations'));
  });
});

describe('Save Plan: integration with the shared guarded discovery', () => {
  it('runs the real discovery with a fake browser and fake Claude, and puts the execution story, but no value, in the prompt', async () => {
    const config = baseConfig();
    const design = validDesign() as Record<string, any>;
    design.testCases[0].steps[0].action = `Open the record ${VALUE} in the registry`;
    writeRun(config, RUN_A, { design: design as never, review: validReview([]) });
    const workspaces = new WorkspaceService(config);
    await workspaces.init(STORY, RUN_A, ACTOR);
    for (const id of ['TC-001', 'TC-002']) {
      let w = workspaces.require(STORY, RUN_A);
      const c = w.cases.find((x) => x.localCaseId === id)!;
      await workspaces.markReady(STORY, RUN_A, { actor: ACTOR, expectedRevision: w.revision, localCaseId: id, expectedCaseRevision: c.revision });
      w = workspaces.require(STORY, RUN_A);
      await workspaces.approveCase(STORY, RUN_A, { actor: ACTOR, expectedRevision: w.revision, localCaseId: id, expectedCaseRevision: c.revision, expectedContentHash: c.contentHash });
    }
    const keyFile = path.join(config.artifactRoot, '..', 'pwplan-int-key', 'review.key');
    const review = new ReviewService(config, { now: () => new Date('2026-03-01T00:00:00.000Z'), assertRunUsable: (s, r) => { loadRun(config.artifactRoot, s, r); }, readWorkspace: (s, r) => workspaces.read(s, r), secrets: new SecretBox(() => keyFile) });
    const stories = new ExecutionStoryService(config, review, workspaces, { now: () => new Date('2026-12-13T10:00:00.000Z'), executable: 'unused', run: async () => { throw new Error('no Claude here'); } });
    const dir = path.join(config.artifactRoot, String(STORY), RUN_A, 'execute', EXEC);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'execution_plan.json'), JSON.stringify(storyFile()));
    const profile = mkdtempSync(path.join(os.tmpdir(), 'gk-pwplan-profile-'));
    const bcfg = loadEnvironmentBrowserConfig('devtest', { DEVTEST_ORION: ORION, DEVTEST_COMPASS: COMPASS, SSO_EMAIL: 'qa.automation@example.org', SSO_PASSWORD: AUTO_PASSWORD, SSO_AUTO_SIGNIN: 'true', SM1_BROWSER_PROFILE_DIR: profile, SM1_BROWSER_AUTH_WAIT_MS: '30000' }, path.dirname(config.artifactRoot), TEST_ENVIRONMENTS);
    const life = { locked: 0, unlocked: 0, started: 0, stopped: 0, closed: 0 };
    let serverCaps: unknown = 'not started';
    const client = {
      connect: async () => {}, close: async () => { life.closed += 1; },
      listTools: async () => ['browser_navigate', 'browser_tabs', 'browser_snapshot'].map((name) => ({ name, description: name, inputSchema: { type: 'object' } })),
      callTool: async (name: string) => { const text = name === 'browser_tabs' ? `### Result\n- 0: (current) [App](${ORION})` : 'ok'; return { isError: false, content: [{ type: 'text', text }], text }; },
    } as unknown as McpHttpClient;
    const sc = scripted(outcome(planOf(['TC-001', 'TC-002'])));
    let policyText = '';
    const planner = new PlaywrightPlanService(config, review, workspaces, {
      now: () => new Date('2026-12-13T10:00:00.000Z'), sleep: async () => {}, browserConfig: () => bcfg, executable: 'unused', run: async (r) => { policyText = readFileSync(r.browser!.env.SM1_BROWSER_GUARD_POLICY, 'utf8'); return sc.run(r); }, edgeVersion: () => '158.0.0.0', environmentPolicy: TEST_ENVIRONMENTS,
      lockProfile: () => { life.locked += 1; return () => { life.unlocked += 1; }; },
      startServer: async (o) => { life.started += 1; serverCaps = o.capabilities; return { url: 'http://127.0.0.1:1/mcp', port: 1, pid: 1, stderrTail: () => '', stop: async () => { life.stopped += 1; return 'killed' as const; } }; },
      client: () => client,
    });
    const svc = new ExecutionPlaywrightPlanService(config, stories, planner, { now: () => new Date('2026-12-13T10:00:00.000Z'), registry: { read: () => ({ entries: [] }) } as never });
    const logs: string[] = [];
    const r = await svc.savePlan({ ...IDS, actor: ACTOR, progress: { stage: () => undefined, log: (m) => logs.push(m) } });
    assert.equal(r.status, 'succeeded', JSON.stringify(r.failure));
    assert.equal(sc.requests.length, 1);
    assert.equal(sc.requests[0].toolProfile, 'browser');
    assert.match(sc.requests[0].prompt, /EXECUTION_STORY/);
    assert.match(sc.requests[0].prompt, /Existing VCC ID/);
    assert.ok(!sc.requests[0].prompt.includes(VALUE), 'the prompt carries no supplied value');
    assert.ok(!JSON.stringify(sc.requests[0]).includes(VALUE));
    // Interactive exploration: the session talks to the gateway (not the Playwright server), may type, fill and select, has no screenshots, and
    // types the supplied item only as its token.
    const browser = sc.requests[0].browser!;
    assert.ok(!browser.mcpConfigJson.includes('127.0.0.1:1/'), 'the session is never given the raw Playwright server');
    assert.match(browser.mcpConfigJson, /http:\/\/127\.0\.0\.1:\d+\/mcp/);
    for (const t of ['browser_type', 'browser_fill_form', 'browser_select_option', 'browser_click']) assert.ok(browser.tools.includes(`mcp__playwright__${t}`), t);
    assert.ok(!browser.tools.some((t) => /take_screenshot|evaluate|run_code|file_upload|browser_find/.test(t)), 'no screenshots, scripts, uploads or text search');
    assert.ok(browser.tools.includes('mcp__playwright__browser_select_text'), 'the gateway-owned, verified text selection tool is offered to the planner');
    assert.deepEqual(serverCaps, ['vision'], 'the server gets the capability its mouse drag needs');
    assert.ok(browser.disallowedTools.some((t) => /take_screenshot/.test(t)));
    assert.match(sc.requests[0].prompt, /"token":\s*"(?:<|\\u003c)supplied:Existing VCC ID>"/);
    const policy = JSON.parse(policyText) as { mode: string; actionIds: string[]; suppliedTokens: string[] };
    assert.equal(policy.mode, 'execution');
    assert.deepEqual(policy.actionIds, ['STEP-1', 'STEP-2']);
    assert.deepEqual(policy.suppliedTokens, [], 'a supplied token is never a navigation target');
    assert.ok(!policyText.includes(VALUE));
    assert.deepEqual(life, { locked: 1, unlocked: 1, started: 1, stopped: 1, closed: 1 });
    assert.deepEqual(listing(dir), ['debug', 'execution_plan.json', 'plan.md', 'playwright-state.json']);
    assert.ok(!readFileSync(path.join(dir, 'plan.md'), 'utf8').includes(VALUE));
    assert.ok(logs.every((l) => !l.includes(VALUE)));
  });
});

describe('the agent sign-in browser', () => {
  it('starts Edge itself, keeps it open for the agent to attach to and closes it gracefully afterwards', async () => {
    const config = baseConfig();
    const profile = mkdtempSync(path.join(os.tmpdir(), 'gk-pwplan-edge-'));
    const bcfg = loadEnvironmentBrowserConfig('devtest', { DEVTEST_ORION: ORION, DEVTEST_COMPASS: COMPASS, SSO_EMAIL: 'qa.automation@example.org', SSO_PASSWORD: AUTO_PASSWORD, SSO_AUTO_SIGNIN: 'true', SM1_BROWSER_PROFILE_DIR: profile, SM1_BROWSER_AUTH_WAIT_MS: '30000' }, path.dirname(config.artifactRoot), TEST_ENVIRONMENTS);
    const order: string[] = [];
    let cdp: unknown = 'none';
    const client = {
      connect: async () => {}, close: async () => { order.push('client-closed'); },
      callTool: async (name: string) => { const text = name === 'browser_tabs' ? `### Result\n- 0: (current) [App](${ORION})` : 'ok'; return { isError: false, content: [{ type: 'text', text }], text }; },
    } as unknown as McpHttpClient;
    const planner = new PlaywrightPlanService(config, {} as never, {} as never, {
      now: () => new Date('2026-12-13T10:00:00.000Z'), sleep: async () => {}, browserConfig: () => bcfg, executable: 'unused', edgeVersion: () => '158.0.0.0', environmentPolicy: TEST_ENVIRONMENTS,
      lockProfile: () => () => { order.push('unlocked'); },
      startEdge: async () => { order.push('edge-started'); return { endpoint: 'http://127.0.0.1:9222', pid: 1, exited: () => false, stop: async () => { order.push('edge-stopped'); return 'graceful' as const; } }; },
      startServer: async (o) => { cdp = o.cdpEndpoint; order.push('server-started'); return { url: 'http://127.0.0.1:1/mcp', port: 1, pid: 1, stderrTail: () => '', stop: async () => { order.push('server-stopped'); return 'killed' as const; } }; },
      client: () => client,
    });
    const logs: string[] = [];
    let seen: unknown = 'none';
    await planner.withSignedInProfile({ environment: 'devtest', cases: [{ case: { product: 'Orion' } } as never], attemptKey: 'k', progress: { stage: () => undefined, log: (m: string) => logs.push(m), signal: undefined } as never, hooks: { step: () => undefined } as never }, async (b) => { order.push('agent'); seen = b.cdpEndpoint; });
    assert.equal(cdp, 'http://127.0.0.1:9222', 'the server attaches to the Edge that was started');
    assert.deepEqual(order, ['edge-started', 'server-started', 'client-closed', 'server-stopped', 'agent', 'edge-stopped', 'unlocked']);
    assert.equal(seen, 'http://127.0.0.1:9222', 'the agent is given the signed-in Edge to attach to');
    assert.ok(logs.some((l) => /closed gracefully/.test(l)));
  });
});

describe('Save Plan: interactive exploration input', () => {
  it('hands the supplied identifier to the gateway and offers the session only its token', async () => {
    const s = await setup();
    await save(s);
    const ex = s.seen.inputs[0].exploration!;
    assert.deepEqual(ex.supplied, [{ name: 'Existing VCC ID', value: VALUE }]);
    assert.deepEqual(ex.steps.map((x) => [x.order, x.dataRefs]), [[1, ['Existing VCC ID']], [2, []]]);
    assert.match(s.seen.blocks[0], /"token":"<supplied:Existing VCC ID>"/);
    assert.match(s.seen.blocks[0], /"exploration":"interactive"/);
    assert.ok(s.seen.blocks.every((b) => !b.includes(VALUE)));
    assert.ok(![...s.logs, ...s.stages].some((l) => l.includes('read-only')), 'the console no longer calls exploration read-only');
  });

  it('invents nothing: a missing value has no token and reaches the gateway as nothing, and a credential is never offered', async () => {
    const story = storyFile({ test_data_required: [
      { name: 'Existing VCC ID', description: 'An existing VCC record', test_case_ids: ['TC-001', 'TC-002'], kind: 'identifier', status: 'missing', value: null },
      { name: 'Login password', description: 'The account password', test_case_ids: ['TC-001'], kind: 'credential', status: 'withheld', value: null },
    ] });
    const s = await setup({ story });
    await save(s);
    assert.deepEqual(s.seen.inputs[0].exploration!.supplied, []);
    assert.match(s.seen.blocks[0], /"name":"Existing VCC ID"[^}]*"token":null/);
    assert.doesNotMatch(s.seen.blocks[0], /<supplied:Login password>/);
  });
});

describe('Save Plan: Gherkin feature files for the planner', () => {
  const features = FeatureSet.parse([{
    file: 'widgets', name: 'Widgets', description: null,
    scenarios: ['TC-001', 'TC-002'].map((id) => ({ case_id: id, title: `Widget case ${id}`, status: 'covered', reason: null, given: ['the widget is available'], when: ['the user opens the widget'], then: [{ text: 'readable text is shown', expected_result_ids: [] }] })),
  }]);
  const blockOf = (s: Setup): { featureFiles?: Array<{ path: string; kind: string; sha256: string; content: string }> } => JSON.parse(s.seen.blocks[0]);

  it('gives the planner the same rendered feature text as the downloads, and the test-data mapping with tokens, never values', async () => {
    const s = await setup({ story: storyFile({ features }) });
    assert.equal((await save(s)).status, 'succeeded');
    const files = blockOf(s).featureFiles!;
    assert.deepEqual(files.map((f) => f.path), ['features/widgets.feature', 'features/test-data/widgets.json']);
    const facts = featureCaseFacts(new WorkspaceService(s.config).require(STORY, RUN_A).cases.filter((c) => ['TC-001', 'TC-002'].includes(c.localCaseId)));
    assert.equal(files[0].content, renderFeatureFile(features[0], facts, new Map([['TC-001', 12345]])), 'identical to the rendering of the downloads');
    assert.match(files[0].content, /Feature: Widgets/);
    assert.ok(files.every((f) => /^[0-9a-f]{64}$/.test(f.sha256)));
    const data = JSON.parse(files[1].content);
    assert.deepEqual(data.scenarios[0].data.map((d: { name: string; status: string; value: string | null }) => [d.name, d.status, d.value]), [['Existing VCC ID', 'supplied', '<supplied:Existing VCC ID>']]);
    assert.ok(s.seen.blocks.every((b) => !b.includes(VALUE)), 'no value reaches the session');
    assert.ok(s.logs.some((l) => /1 Gherkin feature file\(s\) given to the planner/.test(l)));
  });

  it('leaves the planner input unchanged for a story without features', async () => {
    const s = await setup();
    assert.equal((await save(s)).status, 'succeeded');
    assert.equal('featureFiles' in blockOf(s), false);
    assert.ok(!s.logs.some((l) => /Gherkin/.test(l)));
  });

  it('adds the FEATURE_FILES block to the prompt only when features exist, and says they are behaviour, not browser actions', () => {
    const base = { context: {}, approvedCases: [], testData: [], project: {}, applicationKnowledge: [] };
    const skill = path.resolve('.claude/skills/gatekeeper-playwright-plan/SKILL.md');
    const plain = playwrightPlanPrompt(skill, STORY, base);
    const withFeatures = playwrightPlanPrompt(skill, STORY, { ...base, featureFiles: [{ path: 'features/a.feature', content: 'Feature: A' }] });
    assert.ok(!/## Gherkin feature files of the execution story/.test(plain));
    assert.match(withFeatures, /## Gherkin feature files of the execution story[^\n]*WHAT must be tested as business behaviour and expected outcomes, not browser actions/);
    assert.match(withFeatures, /FEATURE_FILES/);
    assert.match(withFeatures, /Feature: A/);
  });

  it('tells the planner, in its skill, to read Gherkin as behaviour, keep the expected results and keep the DOM observations', () => {
    const skill = readFileSync(path.resolve('.claude/skills/gatekeeper-playwright-plan/SKILL.md'), 'utf8');
    assert.match(skill, /## When `FEATURE_FILES` is present/);
    assert.match(skill, /not prescribed browser actions/);
    assert.match(skill, /# expected-result: TC-001\.S2/);
    assert.match(skill, /Keep recording `domObservations`/);
    assert.match(skill, /the approved case wins/);
  });
});

describe('Save Plan: replacing a valid plan (Stage 6.2)', () => {
  const generateTests = async (s: Setup): Promise<void> => {
    const { token } = await s.store.begin(IDS, 'generate', s.store.read(IDS).revision);
    await s.store.completeGeneration(IDS, token, [{ name: 'a.spec.ts', content: "import { test } from '@playwright/test';\n", caseIds: ['TC-001'] }]);
  };

  it('explores again: the second Save Plan starts a fresh discovery that is not given the earlier plan, and replaces plan.md', async () => {
    let n = 0;
    const s = await setup({ discover: async () => { n += 1; return { structured: planOf(['TC-001', 'TC-002'], (c) => { c.steps[0].locatorHint = n === 1 ? 'link "Old locator"' : 'link "New locator"'; }) }; } });
    assert.equal((await save(s)).status, 'succeeded');
    const first = readFileSync(path.join(s.dir, 'plan.md'), 'utf8');
    assert.match(first, /Old locator/);
    await s.service.prepare(IDS);
    assert.equal((await save(s)).status, 'succeeded');
    assert.equal(n, 2, 'the planner explored again');
    const second = readFileSync(path.join(s.dir, 'plan.md'), 'utf8');
    assert.match(second, /New locator/);
    assert.doesNotMatch(second, /Old locator/);
    assert.ok(s.seen.blocks.every((b) => !b.includes('Old locator') && !b.includes(first.slice(0, 80))), 'the earlier plan and its locators are never offered to the planner');
    assert.equal(s.seen.inputs.length, 2);
    assert.deepEqual(s.service.view(IDS).problems, []);
  });

  it('invalidates the generated tests and requires regeneration; a failed new plan keeps the earlier plan and its tests', async () => {
    let fail = false;
    const s = await setup({ discover: async () => { if (fail) throw new StepFailure('session', 'The planner session failed: synthetic'); return { structured: planOf(['TC-001', 'TC-002']) }; } });
    await save(s);
    await generateTests(s);
    assert.equal(s.service.view(IDS).testsGenerated, true);
    const planBefore = readFileSync(path.join(s.dir, 'plan.md'), 'utf8');
    fail = true;
    await s.service.prepare(IDS);
    const r = await save(s);
    assert.equal(r.status, 'failed');
    const v = s.service.view(IDS);
    assert.deepEqual([v.status, v.testsGenerated, v.planVerified, v.problems], ['generated', true, true, []], 'the earlier plan and tests are still valid');
    assert.equal(v.lastError?.message.includes('synthetic'), true, 'the reason is kept');
    assert.equal(readFileSync(path.join(s.dir, 'plan.md'), 'utf8'), planBefore);
    assert.ok(existsSync(path.join(s.dir, 'tests', 'a.spec.ts')));
    fail = false;
    await s.service.prepare(IDS);
    assert.equal((await save(s)).status, 'succeeded');
    const w = s.service.view(IDS);
    assert.deepEqual([w.status, w.testsGenerated], ['plan-saved', false]);
    assert.ok(!existsSync(path.join(s.dir, 'tests')), 'the old tests are gone, regeneration is required');
  });

  it('Save Plan and Execute exclude each other, and the message says which job is running', async () => {
    const s = await setup({ executeCheck: () => ({ ready: true, note: null }) });
    await save(s);
    assert.equal(s.service.view(IDS).executeReady, true);
    s.jobs.active = 'execute';
    const v = s.service.view(IDS);
    assert.deepEqual([v.canSavePlan, v.executeReady, v.executeNote], [false, false, 'An Execute job for this story is still queued or running.']);
    await assert.rejects(s.service.prepare(IDS), /An Execute job for this story is still queued or running/);
    s.jobs.active = 'plan';
    const w = s.service.view(IDS);
    assert.deepEqual([w.canSavePlan, w.executeReady, w.executeNote], [false, false, 'A planning job for this story is still queued or running.']);
    await assert.rejects(s.service.prepare(IDS), /A planning job for this story is still queued or running/);
    s.jobs.active = true;
    await assert.rejects(s.service.prepare(IDS), /A planning job/);
    s.jobs.active = false;
    await s.service.prepare(IDS);
  });
});
