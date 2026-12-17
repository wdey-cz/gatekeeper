// V2 Playwright workflow, Stage 3: test generation for one saved execution story. Synthetic runs only, with fake Claude: no Azure DevOps, no real
// Claude, no browser, no network. Nothing generated here is executed.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { loadConfig } from '../config';
import { ExecutionStoryService, type ExecutionPlanFile } from '../execute/executionStory';
import { ExecutionPlaywrightGenerateService, dblclickIssues, matchClose, parsePlanCases, splitArgs, testTitle, validateExecutionGeneration, type ExecutionValidationContext } from '../execute/playwrightGenerate';
import { ExecutionPlaywrightPlanService } from '../execute/playwrightPlan';
import { ExecutionPlaywrightHealService, weakenedBy } from '../execute/playwrightHeal';
import { PlaywrightExecutionStore } from '../execute/playwrightExecutionStore';
import { dataEnvName } from '../execute/generate';
import { scanSpec } from '../execute/playwrightResults';
import { FeatureSet, featureCaseFacts, featureFilesBlock, renderFeatureFile } from '../execute/gherkin';
import { playwrightGeneratePrompt } from '../execute/prompt';
import { PlaywrightGenerationOutput } from '../execute/schema';
import { safeMessage, type DiscoveryInput, type PlanProgress } from '../execute/service';
import { loadRun } from '../publish/runs';
import { WorkspaceService } from '../publish/workspace';
import { SecretBox } from '../review/secrets';
import { ReviewService } from '../review/service';
import { validDesign, validReview } from './fixtures/design';
import { outcome, scripted, slow } from './fixtures/fakeClaude';
import { ACTOR, newRepo, RUN_A, STORY, writeRun } from './fixtures/publishFakes';
import { TEST_TARGET_ENV } from './fixtures/target';
import { TEST_ENVIRONMENTS } from './fixtures/environments';

void TEST_ENVIRONMENTS;
const EXEC = 'ES20260101T000000Z-abcdef';
const IDS = { storyId: STORY, runId: RUN_A, executionId: EXEC };
const VALUE = 'VCC-4711-SECRETVALUE';
const real = loadConfig(TEST_TARGET_ENV, process.cwd());
const PLAN_SHA = 'a'.repeat(64);

const storyFile = (): ExecutionPlanFile => ({
  tokens_used: null, time_taken: 1000,
  execution_story: {
    environment: 'devtest', title: 'Widget checks', summary: 'Checks the widget text for the approved cases.',
    instructions: [
      { order: 1, instruction: 'Open the widget record', expected_result: 'The widget opens', test_case_ids: ['TC-001', 'TC-002'], requirement_ids: ['REQ-001'], data_refs: ['Existing VCC ID'] },
      { order: 2, instruction: 'Look at the widget content', expected_result: 'Plain readable text is shown', test_case_ids: ['TC-001', 'TC-002'], requirement_ids: [], data_refs: [] },
    ],
  },
  test_cases_covered: [
    { test_case_id: 'TC-001', title: 'Synthetic case 1', requirement_ids: ['REQ-001'], instruction_orders: [1, 2] },
    { test_case_id: 'TC-002', title: 'Synthetic case 2', requirement_ids: ['REQ-001'], instruction_orders: [1, 2] },
  ],
  test_data_required: [{ name: 'Existing VCC ID', description: 'An existing VCC record that the cases open', test_case_ids: ['TC-001', 'TC-002'], kind: 'identifier', status: 'supplied', value: VALUE }],
});

const planOf = (ids: string[]) => ({
  schemaVersion: '1.0', storyId: STORY, generationRunId: RUN_A, environment: 'devtest', summary: 'Synthetic plan.',
  cases: ids.map((id) => ({
    localCaseId: id, application: 'orion', startingPoint: 'Orion landing page', preconditions: ['Signed in.'],
    steps: [
      { order: 1, action: 'Open the widget page', expected: 'one', sourceStep: 1, locatorHint: null },
      { order: 2, action: 'Read the widget content', expected: 'two', sourceStep: 2, locatorHint: null },
    ],
    dataNeeds: ['Existing VCC ID'], observations: [], risks: [], limitations: [],
  })),
  explorationNotes: [],
});

interface Setup {
  config: ReturnType<typeof newRepo>['config']; gen: ExecutionPlaywrightGenerateService; store: PlaywrightExecutionStore; dir: string; logs: string[];
  progress: (signal?: AbortSignal) => PlanProgress; plan: Array<{ caseId: string; adoId: number | null; expectedIds: string[] }>;
  savePlan: () => Promise<void>; setStory: (f: ExecutionPlanFile) => void; stories: ExecutionStoryService;
  withRun: (run: (r: never) => Promise<never>) => ExecutionPlaywrightGenerateService;
}

async function setup(o: { skipTc002?: boolean; features?: FeatureSet } = {}): Promise<Setup> {
  const repo = newRepo();
  const config = { ...repo.config, execution: real.execution };
  const design = validDesign() as Record<string, any>;
  design.testCases[0].steps[0].expectedResult = 'The widget page opens.'; // TC-001 has two expected results, TC-002 one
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
  const keyFile = path.join(config.artifactRoot, '..', 'pwgen-test-key', 'review.key');
  const review = new ReviewService(config, { now: () => new Date('2026-03-01T00:00:00.000Z'), assertRunUsable: (s, r) => { loadRun(config.artifactRoot, s, r); }, readWorkspace: (s, r) => workspaces.read(s, r), secrets: new SecretBox(() => keyFile) });
  const now = () => new Date('2026-12-13T10:00:00.000Z');
  const stories = new ExecutionStoryService(config, review, workspaces, { now, executable: 'unused', run: async () => { throw new Error('no Claude here'); } });
  const dir = path.join(config.artifactRoot, String(STORY), RUN_A, 'execute', EXEC);
  mkdirSync(dir, { recursive: true });
  const setStory = (f: ExecutionPlanFile): void => writeFileSync(path.join(dir, 'execution_plan.json'), `${JSON.stringify(f, null, 2)}\n`);
  setStory(o.features ? { ...storyFile(), features: o.features } : storyFile());
  const logs: string[] = [];
  const progress = (signal?: AbortSignal): PlanProgress => ({ ...(signal ? { signal } : {}), stage: () => undefined, log: (m) => logs.push(m) });
  const planner = { discover: async (_: DiscoveryInput) => { const p = planOf(['TC-001', 'TC-002']); if (o.skipTc002) (p.cases[1] as { dataNeeds: string[] }).dataNeeds = ['Unavailable thing']; return { ok: true, structured: p } as never; } };
  const planService = new ExecutionPlaywrightPlanService(config, stories, planner as never, { now, registry: { read: () => ({ entries: [{ generationRunId: RUN_A, localCaseId: 'TC-001', adoTestCaseId: 12345, status: 'published', verification: 'verified' }] }) } as never });
  const savePlan = async (): Promise<void> => { const r = await planService.savePlan({ ...IDS, actor: ACTOR, progress: progress() }); assert.equal(r.status, 'succeeded', JSON.stringify(r.failure)); };
  const mk = (run: (r: never) => Promise<never>) => new ExecutionPlaywrightGenerateService(config, stories, { now, executable: 'unused', run: run as never });
  const store = new PlaywrightExecutionStore(config, { now });
  await savePlan();
  const plan = parsePlanCases(readFileSync(path.join(dir, 'plan.md'), 'utf8'));
  return { config, gen: mk(async () => { throw new Error('unexpected Claude session'); }), store, dir, logs, progress, plan, savePlan, setStory, stories, withRun: mk };
}

// ---- spec builders --------------------------------------------------------------------------------------------------------------------------
type Plan = Setup['plan'];
const adoText = (p: Plan[number]): number | null => p.adoId;
const verifyLine = (c: string, e: string): string => `    await gk.verify(page, '${c}', '${e}', async () => { await expect(page.locator('main')).toBeVisible(); });`;
function spec(plan: Plan, ids: string[], opts: { skip?: (e: string) => boolean; body?: (c: string) => string } = {}): string {
  const tests = ids.map((id) => {
    const p = plan.find((x) => x.caseId === id)!;
    const lines = p.expectedIds.filter((e) => !opts.skip?.(e)).map((e) => verifyLine(id, e));
    return `  test(${JSON.stringify(testTitle(id, adoText(p), 'widget'))}, async ({ page }) => {\n    await page.goto(process.env.GK_URL_ORION ?? '');\n${opts.body?.(id) ?? ''}${lines.join('\n')}\n  });`;
  });
  return `import { test, expect } from '@playwright/test';\nimport { gk } from 'gatekeeper-gk';\n\ntest.describe('widgets', () => {\n${tests.join('\n')}\n});\n`;
}
function output(plan: Plan, files: Array<{ path: string; content: string }>, ids?: Array<{ file: string; caseId: string }>, planSha = '') {
  const tests: unknown[] = [];
  for (const f of files) {
    for (const m of f.content.matchAll(/\btest\(("(?:[^"\\]|\\.)*")/g)) {
      const name = JSON.parse(m[1]) as string;
      const caseId = /^(TC-\d{3})/.exec(name)?.[1] ?? 'TC-001';
      tests.push({ file: f.path, name, caseIds: [ids?.find((i) => i.file === f.path)?.caseId ?? caseId], dataNames: [] });
    }
  }
  void plan;
  return { schemaVersion: '1.0', storyId: STORY, generationRunId: RUN_A, planRevision: 1, planSha256: planSha, files, tests, notes: [] };
}
/** The generator's reply for the real saved plan: the plan hash comes from the state. */
const reply = (s: Setup, files: Array<{ path: string; content: string }>) => outcome(output(s.plan, files, undefined, s.store.readState(IDS)!.plan!.sha256));
const listing = (d: string): string[] => readdirSync(d).sort();
const generate = (s: Setup, svc: ExecutionPlaywrightGenerateService, signal?: AbortSignal) => svc.generate({ ...IDS, actor: ACTOR, progress: s.progress(signal) });
const allText = (s: Setup): string => `${s.logs.join('\n')}\n${JSON.stringify(s.store.readState(IDS))}\n${existsSync(path.join(s.dir, 'tests')) ? readdirSync(path.join(s.dir, 'tests')).map((f) => readFileSync(path.join(s.dir, 'tests', f), 'utf8')).join('\n') : ''}`;
const both = (s: Setup): Array<{ path: string; content: string }> => [{ path: 'widgets.spec.ts', content: spec(s.plan, ['TC-001', 'TC-002']) }];

describe('plan.md parsing', () => {
  it('reads case IDs, ADO IDs and expected-result IDs from the deterministic plan', async () => {
    const s = await setup();
    assert.deepEqual(s.plan.map((p) => p.caseId), ['TC-001', 'TC-002']);
    assert.equal(s.plan[0].adoId, 12345);
    assert.equal(s.plan[1].adoId, null);
    assert.ok(s.plan.every((p) => p.expectedIds.length > 0 && p.expectedIds.every((e) => e.startsWith(`${p.caseId}.S`))));
  });
  it('matches brackets across strings, template literals and comments, and fails closed', () => {
    assert.equal(matchClose("f(a, ')', `)`, /* ) */ b) // )\n", 1), 24);
    assert.equal(matchClose('f(a', 1), -1);
    assert.deepEqual(splitArgs("page, 'a,b', async () => { x(1, 2); }"), ['page', "'a,b'", 'async () => { x(1, 2); }']);
    assert.equal(splitArgs("page, 'unterminated"), null);
  });
});

describe('Generate: the happy path', () => {
  it('stores only validated spec files with hashes and per-file case IDs, from a tool-less session without any supplied value', async () => {
    const s = await setup();
    const sc = scripted(reply(s, both(s)));
    const before = readFileSync(path.join(s.dir, 'plan.md'), 'utf8');
    const r = await generate(s, s.withRun(sc.run as never));
    assert.equal(r.status, 'succeeded', JSON.stringify(r));
    assert.equal(sc.requests.length, 1);
    assert.equal(sc.requests[0].toolProfile, 'none');
    assert.deepEqual(listing(s.dir), ['debug', 'execution_plan.json', 'plan.md', 'playwright-state.json', 'tests']);
    const debugLog = readFileSync(path.join(s.dir, 'debug', 'generator.log'), 'utf8');
    for (const line of debugLog.trim().split('\n')) { const e = JSON.parse(line); assert.ok(typeof e.t === 'string' && typeof e.event === 'string'); }
    for (const m of ["\"event\":\"prompt\"","model-output","Validating the generated tests"]) assert.ok(debugLog.includes(m), `debug log lacks ${m}`);
    assert.ok(!debugLog.includes(VALUE), 'a supplied value is never written to a debug log');
    assert.ok(listing(path.join(s.dir, 'debug')).includes('generator.log'));

    assert.deepEqual(listing(path.join(s.dir, 'tests')), ['widgets.spec.ts']);
    assert.equal(readFileSync(path.join(s.dir, 'plan.md'), 'utf8'), before);
    const st = s.store.readState(IDS)!;
    assert.equal(st.status, 'generated');
    assert.equal(st.busy, null);
    assert.equal(st.tests!.planSha256, st.plan!.sha256);
    assert.deepEqual(st.tests!.files[0].caseIds, ['TC-001', 'TC-002']);
    assert.equal(s.store.read(IDS).problems.length, 0);
    assert.equal(r.unmappedCases.length, 0);
    assert.ok(!sc.requests[0].prompt.includes(VALUE) && !(sc.requests[0].appendSystemPrompt ?? '').includes(VALUE));
    assert.ok(!allText(s).includes(VALUE));
    assert.ok(sc.requests[0].prompt.includes('gatekeeper-gk') && sc.requests[0].prompt.includes('TC-001.S'));
  });

  describe('Gherkin feature files for the generator', () => {
    const features = FeatureSet.parse([{
      file: 'widgets', name: 'Widgets', description: null,
      scenarios: ['TC-001', 'TC-002'].map((id) => ({ case_id: id, title: `Widget case ${id}`, status: 'covered', reason: null, given: ['the widget is available'], when: ['the user opens the widget'], then: [{ text: 'readable text is shown', expected_result_ids: [] }] })),
    }]);

    it('gives the generator the same rendered feature text as the planner, with the data mapped to environment variables and no value', async () => {
      const s = await setup({ features });
      const sc = scripted(reply(s, both(s)));
      const r = await generate(s, s.withRun(sc.run as never));
      assert.equal(r.status, 'succeeded', JSON.stringify(r));
      const prompt = sc.requests[0].prompt;
      assert.match(prompt, /## Gherkin feature files of the execution story and their test-data mapping[^\n]*WHAT must be tested; the approved plan states HOW/);
      const block = /<<<SM1_FEATURE_FILES_BEGIN>>>([\s\S]*?)<<<SM1_FEATURE_FILES_END>>>/.exec(prompt);
      assert.ok(block, 'the FEATURE_FILES block is in the prompt');
      const files = JSON.parse(block![1]) as Array<{ path: string; kind: string; sha256: string; content: string }>;
      const facts = featureCaseFacts(new WorkspaceService(s.config).require(STORY, RUN_A).cases.filter((c) => ['TC-001', 'TC-002'].includes(c.localCaseId)));
      assert.equal(files[0].content, renderFeatureFile(features[0], facts, new Map([['TC-001', 12345]])), 'the ADO IDs are the plan\'s own');
      const data = JSON.parse(files[1].content);
      assert.deepEqual(data.scenarios[0].data.map((d: { name: string; value: string | null }) => [d.name, d.value]), [['Existing VCC ID', `process.env.${dataEnvName('Existing VCC ID')}`]]);
      assert.ok(!prompt.includes(VALUE) && !allText(s).includes(VALUE));
      assert.ok(s.logs.some((l) => /1 Gherkin feature file\(s\) given to the generator/.test(l)));
    });

    it('renders byte-identical feature files for the planner and the generator; only the stand-in for a data value differs', () => {
      const data = storyFile().test_data_required;
      const ctx = { features, storyId: STORY, runId: RUN_A, executionId: EXEC, cases: featureCaseFacts([{ localCaseId: 'TC-001', case: { title: 't', steps: [{ expectedResult: 'a' }] } }, { localCaseId: 'TC-002', case: { title: 't', steps: [{ expectedResult: 'b' }] } }]), adoIds: new Map([['TC-001', 12345]]), data };
      const planner = featureFilesBlock(ctx, (d) => `<supplied:${d.name}>`)!;
      const generator = featureFilesBlock(ctx, (d) => `process.env.${d.name}`)!;
      assert.deepEqual(planner.filter((f) => f.kind === 'feature'), generator.filter((f) => f.kind === 'feature'));
      assert.notEqual(planner[1].content, generator[1].content);
      assert.ok(!planner[1].content.includes(VALUE) && !generator[1].content.includes(VALUE));
    });

    it('leaves the generator prompt unchanged for a story without features', async () => {
      const s = await setup();
      const sc = scripted(reply(s, both(s)));
      assert.equal((await generate(s, s.withRun(sc.run as never))).status, 'succeeded');
      assert.ok(!/FEATURE_FILES|Gherkin feature files/.test(sc.requests[0].prompt.replace(/^[\s\S]*?## Context/, '## Context')), 'only the skill text may mention it');
      assert.ok(!s.logs.some((l) => /Gherkin/.test(l)));
      const blocks = { context: {}, plan: '', approvedCases: [], testData: [], automationInventory: {}, conventions: {}, project: {} };
      const skill = path.resolve('.claude/skills/gatekeeper-playwright-generate/SKILL.md');
      assert.ok(!playwrightGeneratePrompt(skill, STORY, blocks).includes('## Gherkin feature files of the execution story'));
      assert.match(playwrightGeneratePrompt(skill, STORY, { ...blocks, featureFiles: [] }), /## Gherkin feature files of the execution story/);
    });

    it('tells the generator, in its skill, what each source is for and to keep the ADO and expected-result traceability', () => {
      const skill = readFileSync(path.resolve('.claude/skills/gatekeeper-playwright-generate/SKILL.md'), 'utf8');
      assert.match(skill, /## When `FEATURE_FILES` is present/);
      assert.match(skill, /\*\*Gherkin says WHAT to test\.\*\*/);
      assert.match(skill, /\*\*The test-data mapping says WHICH data\.\*\*/);
      assert.match(skill, /\*\*`APPROVED_PLAN` says HOW\.\*\*/);
      assert.match(skill, /every one of them still needs its own `gk\.verify` with exactly that ID/);
      assert.match(skill, /ADO test case ID in every test title/);
      assert.match(skill, /do not invent a locator/);
    });
  });

  it('keeps the local case ID and the ADO ID in each test title', async () => {
    const s = await setup();
    await generate(s, s.withRun(scripted(reply(s, both(s))).run as never));
    const text = readFileSync(path.join(s.dir, 'tests', 'widgets.spec.ts'), 'utf8');
    assert.ok(text.includes('TC-001 | ADO 12345 | widget'));
    assert.ok(text.includes('TC-002 | ADO not published | widget'));
  });
});

describe('Generate: with the standalone Generator agent', () => {
  const now = () => new Date('2026-12-13T10:00:00.000Z');
  const agentResult = (s: Setup, over: Record<string, unknown> = {}) => {
    const files = both(s);
    return { ok: true, failure: null, files, tests: files.flatMap((f) => scanSpec(f.content).map((t) => ({ file: f.path, name: t.title, caseIds: [t.caseId], dataNames: [] as string[] }))), omissions: [], agentSha256: 'a'.repeat(64), model: 'sonnet', costUsd: 0.1, turns: 3, durationMs: 1000, toolCalls: 7, guard: { allowed: 7, denied: 1, denials: ['browser_type: typing may not submit'] }, batches: { total: 1, completed: 1, failed: null }, ...over };
  };
  const withAgent = (s: Setup, run: (req: any) => Promise<any>) => {
    const seen: { reqs: any[]; hooks: number[]; claude: number } = { reqs: [], hooks: [], claude: 0 };
    const signedIn = { withSignedInProfile: async (input: any, use: any) => { input.hooks.step(2); input.hooks.step(3); input.hooks.step(4); return use({ bcfg: { repoRoot: process.cwd() }, startUrl: 'https://devtest.example.com/orion/queue' }); } };
    const gen = new ExecutionPlaywrightGenerateService(s.config, s.stories, { now, executable: 'unused', run: (async () => { seen.claude++; throw new Error('the tool-less session must not run'); }) as never, generatorAgent: { run: async (req: any) => { seen.reqs.push(req); return run(req); } } as never, signedIn: signedIn as never });
    return { gen, seen };
  };

  it('stores the agent\'s files after the same validation, never starts the tool-less session, and gives the agent the supplied data only through suppliedData', async () => {
    const s = await setup();
    const { gen, seen } = withAgent(s, async (req) => {
      req.trace?.({ kind: 'tool-call', seq: 1, name: 'mcp__playwright-test__browser_type', input: { text: VALUE }, resultText: `snapshot ${VALUE}`, isError: false });
      req.trace?.({ kind: 'guard', at: 't', tool: 'mcp__playwright-test__browser_type', decision: 'deny', reason: 'typing may not submit' });
      return agentResult(s);
    });
    const r = await generate(s, gen);
    assert.equal(r.status, 'succeeded', JSON.stringify(r));
    assert.equal(seen.claude, 0, 'no fallback to the tool-less session');
    assert.deepEqual(listing(path.join(s.dir, 'tests')), ['widgets.spec.ts']);
    assert.deepEqual(s.store.readState(IDS)!.tests!.files[0].caseIds, ['TC-001', 'TC-002']);
    const req = seen.reqs[0];
    assert.deepEqual(req.caseIds, ['TC-001', 'TC-002']);
    assert.ok(String(req.textInputs['plan.md']).includes('## Scenario 1: TC-001'));
    assert.deepEqual(req.suppliedValues, [VALUE], 'the guard receives the value only to hash it');
    // Owner decision 2026-12-15: the agents may read the supplied test data (synthetic), through `suppliedData` only; every other input stays free of values.
    assert.deepEqual(req.suppliedData?.map((d: { value: string }) => d.value), [VALUE], 'the agent may read the supplied data, with its name');
    assert.ok(!JSON.stringify({ ...req, suppliedValues: undefined, suppliedData: undefined, trace: undefined }).includes(VALUE), 'no other input carries a value');
    assert.ok(JSON.stringify(req.inputs['conventions.json']).includes('gatekeeper-gk'));
    assert.ok(s.logs.some((l) => /Generator agent finished \(1 of 1 batch\(es\); 7 tool call\(s\); guard allowed 7, refused 1\)/.test(l)));
    // the debug logs: the backend log, and the agent's own trace in one file (tool calls and guard), without the value
    const mc = readFileSync(path.join(s.dir, 'debug', 'generator_mc_debug.log'), 'utf8');
    assert.deepEqual(mc.trim().split('\n').map((l) => JSON.parse(l).event), ['tool-call', 'guard']);
    assert.ok(!mc.includes(VALUE) && !readFileSync(path.join(s.dir, 'debug', 'generator.log'), 'utf8').includes(VALUE) && !allText(s).includes(VALUE));
  });

  it('gives the agent the person\'s instructions from the plan\'s state exactly as typed, and none when the plan had none', async () => {
    const TEXT = 'Search visit ID 975179093, open "Supporting evidence" by double clicking one.\n' + 'more words '.repeat(500);
    const withText = await setup();
    const file = path.join(withText.dir, 'playwright-state.json');
    const state = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    writeFileSync(file, JSON.stringify({ ...state, instructions: { text: TEXT, savedAt: '2026-12-13T09:00:00.000Z' } }, null, 2));
    const a = withAgent(withText, async () => agentResult(withText));
    assert.equal((await generate(withText, a.gen)).status, 'succeeded');
    assert.equal(a.seen.reqs[0].inputs['instructions.json'].text, TEXT);
    assert.ok(a.seen.reqs[0].suppliedValues.includes('975179093') && a.seen.reqs[0].suppliedValues.includes('Supporting evidence'));
    const without = await setup();
    const b = withAgent(without, async () => agentResult(without));
    assert.equal((await generate(without, b.gen)).status, 'succeeded');
    assert.ok(!('instructions.json' in b.seen.reqs[0].inputs));
  });

  it('reviews the agent\'s finished files with the same validation, so the agent can repair them once, and logs the repair', async () => {
    const s = await setup();
    const good = both(s);
    const computed = good.map((f) => ({ ...f, content: f.content.replace(/'(TC-001\.S\d+)'/, "['$1'][0]") }));
    assert.notDeepEqual(computed, good, 'the test file has a gk.verify to break');
    const testsOf = (files: Array<{ path: string; content: string }>) => files.flatMap((f) => scanSpec(f.content).map((t) => ({ file: f.path, name: t.title, caseIds: [t.caseId], dataNames: [] as string[] })));
    const reviewed: string[][] = [];
    const { gen } = withAgent(s, async (req) => {
      reviewed.push(req.review({ files: computed, tests: testsOf(computed), omissions: [] }));
      reviewed.push(req.review({ files: good, tests: testsOf(good), omissions: [] }));
      return agentResult(s, { repair: { issues: reviewed[0], applied: true, problem: null } });
    });
    const r = await generate(s, gen);
    assert.equal(r.status, 'succeeded', JSON.stringify(r));
    assert.ok(reviewed[0].some((i) => /gk\.verify needs the case ID and the expected-result ID as plain string literals/.test(i)), JSON.stringify(reviewed[0]));
    assert.deepEqual(reviewed[1], [], 'files the final validation accepts have no problems');
    assert.ok(s.logs.some((l) => /Validation found \d+ problem\(s\) in the agent's tests; it had one turn to fix them: its corrected files are validated now/.test(l)));
  });

  it('refuses the agent\'s files when validation fails and stores nothing, with no fallback', async () => {
    const s = await setup();
    const bad = [{ path: 'widgets.spec.ts', content: spec(s.plan, ['TC-001', 'TC-002']).replace("await page.goto(process.env.GK_URL_ORION ?? '');", "await page.goto('https://example.com/');") }];
    const { gen, seen } = withAgent(s, async () => agentResult(s, { files: bad, tests: bad.flatMap((f) => scanSpec(f.content).map((t) => ({ file: f.path, name: t.title, caseIds: [t.caseId], dataNames: [] }))) }));
    const r = await generate(s, gen);
    assert.equal(r.status, 'failed');
    assert.equal(r.failure!.kind, 'invalid-output');
    assert.equal(existsSync(path.join(s.dir, 'tests')), false);
    assert.equal(seen.claude, 0);
  });

  it('fails Generate when the agent fails, naming its reason, and never falls back', async () => {
    const s = await setup();
    const { gen, seen } = withAgent(s, async () => agentResult(s, { ok: false, failure: { kind: 'batch-failed', message: 'Batch 1 of 1 failed: no test and no omission reason for TC-002' } }));
    const r = await generate(s, gen);
    assert.equal(r.status, 'failed');
    assert.equal(r.failure!.kind, 'agent');
    assert.match(r.failure!.message, /batch-failed: Batch 1 of 1 failed/);
    assert.equal(seen.claude, 0);
    assert.equal(s.store.readState(IDS)!.status, 'generation-failed');
  });

  it('records the agent\'s omission reasons for cases it wrote no test for', async () => {
    const s = await setup();
    const files = [{ path: 'widgets.spec.ts', content: spec(s.plan, ['TC-001']) }];
    const { gen } = withAgent(s, async () => agentResult(s, { files, tests: files.flatMap((f) => scanSpec(f.content).map((t) => ({ file: f.path, name: t.title, caseIds: [t.caseId], dataNames: [] }))), omissions: [{ caseId: 'TC-002', reason: 'the result control was not observed' }] }));
    const r = await generate(s, gen);
    assert.equal(r.status, 'succeeded', JSON.stringify(r));
    assert.deepEqual(r.unmappedCases.map((c) => [c.localCaseId, c.detail]), [['TC-002', 'the result control was not observed']]);
  });

  it('uses the tool-less session when no agent is configured (the default is unchanged)', async () => {
    const s = await setup();
    const sc = scripted(reply(s, both(s)));
    const r = await generate(s, s.withRun(sc.run as never));
    assert.equal(r.status, 'succeeded');
    assert.equal(sc.requests.length, 1);
  });
});

describe('Generate: reuse', () => {
  it('reuses a valid set for the same plan hash without a session or a write', async () => {
    const s = await setup();
    await generate(s, s.withRun(scripted(reply(s, both(s))).run as never));
    const stateBefore = readFileSync(path.join(s.dir, 'playwright-state.json'), 'utf8');
    const filesBefore = listing(path.join(s.dir, 'tests'));
    const sc = scripted();
    const r = await generate(s, s.withRun(sc.run as never));
    assert.equal(r.status, 'reused');
    assert.equal(sc.requests.length, 0);
    assert.equal(readFileSync(path.join(s.dir, 'playwright-state.json'), 'utf8'), stateBefore);
    assert.deepEqual(listing(path.join(s.dir, 'tests')), filesBefore);
  });

  it('does not reuse a tampered file; the state reports the problem and generation is refused until the plan is saved again', async () => {
    const s = await setup();
    const first = await generate(s, s.withRun(scripted(reply(s, both(s))).run as never));
    assert.equal(first.status, 'succeeded', JSON.stringify(first));
    writeFileSync(path.join(s.dir, 'tests', 'widgets.spec.ts'), '// tampered\n');
    await assert.rejects(() => generate(s, s.withRun(scripted().run as never)), /does not match its recorded hash/);
  });

  it('refuses after the story changed and generates again after a new plan is saved', async () => {
    const s = await setup();
    await generate(s, s.withRun(scripted(reply(s, both(s))).run as never));
    const f = storyFile();
    f.execution_story.summary = 'Checks the widget text again, differently.';
    s.setStory(f);
    await assert.rejects(() => generate(s, s.withRun(scripted().run as never)), /changed after the plan was saved/);
    await s.savePlan();
    assert.equal(s.store.readState(IDS)!.tests, null);
    const r = await generate(s, s.withRun(scripted(reply(s, both(s))).run as never));
    assert.equal(r.status, 'succeeded', JSON.stringify(r));
  });
});

describe('Generate: expected-result coverage and unmapped cases', () => {
  it('refuses a case with tests whose expected result has no gk.verify, and stores nothing', async () => {
    const s = await setup();
    const firstId = s.plan[0].expectedIds[0];
    const r = await generate(s, s.withRun(scripted(reply(s, [{ path: 'widgets.spec.ts', content: spec(s.plan, ['TC-001'], { skip: (e) => e === firstId }) }])).run as never));
    assert.equal(r.status, 'failed');
    assert.ok(r.issues.some((i) => i.includes(firstId)), r.issues.join(' | '));
    assert.equal(existsSync(path.join(s.dir, 'tests')), false);
    assert.equal(s.store.readState(IDS)!.status, 'generation-failed');
  });

  it('a case the plan skipped for unavailable test data gets no test, is recorded as omitted with the plan\'s reason, and the others are generated', async () => {
    const s = await setup({ skipTc002: true });
    assert.deepEqual(parsePlanCases(readFileSync(path.join(s.dir, 'plan.md'), 'utf8')).map((p) => [p.caseId, p.skipped !== undefined]), [['TC-001', false], ['TC-002', true]]);
    let prompt = '';
    const run = scripted(reply(s, [{ path: 'widgets.spec.ts', content: spec(s.plan, ['TC-001']) }]));
    const r = await generate(s, s.withRun(((req: { prompt: string }) => { prompt = req.prompt; return run.run(req as never); }) as never));
    assert.equal(r.status, 'succeeded', JSON.stringify(r));
    assert.ok(!prompt.includes('"localCaseId":"TC-002"'), 'the skipped case is not given to the generator');
    const state = s.store.readState(IDS)!;
    assert.deepEqual(state.tests?.omitted?.map((x) => x.caseId), ['TC-002']);
    assert.match(state.tests?.omitted?.[0].reason ?? '', /^Skipped by the plan: required test data unavailable/);
    assert.deepEqual(s.gen.unmappedCases(IDS).map((c) => [c.localCaseId, /Skipped by the plan/.test(c.detail ?? '')]), [['TC-002', true]]);
  });

  it('lists an approved case without a generated test as unmapped (no-generated-test), never omitted silently', async () => {
    const s = await setup();
    const r = await generate(s, s.withRun(scripted(reply(s, [{ path: 'widgets.spec.ts', content: spec(s.plan, ['TC-001']) }])).run as never));
    assert.equal(r.status, 'succeeded', JSON.stringify(r));
    assert.deepEqual(r.unmappedCases.map((c) => [c.localCaseId, c.reason]), [['TC-002', 'no-generated-test']]);
    assert.deepEqual(s.gen.unmappedCases(IDS).map((c) => c.localCaseId), ['TC-002']);
    assert.ok(s.logs.some((l) => l.includes('no generated test') && l.includes('TC-002')));
  });

  it('refuses unknown IDs, an assertion-less callback, a verify outside its case and a missing verify', async () => {
    const s = await setup();
    const e1 = s.plan[0].expectedIds[0];
    const base = spec(s.plan, ['TC-001']);
    const bad = (content: string) => validateExecutionGeneration(PlaywrightGenerationOutput.parse(output(s.plan, [{ path: 'widgets.spec.ts', content }], undefined, PLAN_SHA)), ctxOf(s)).issues.join(' | ');
    assert.match(bad(base.replace(`'${e1}'`, "'TC-001.S99'")), /not an expected result of TC-001/);
    assert.match(bad(base.replace(`'TC-001', '${e1}'`, `'TC-009', '${e1}'`)), /not an approved case/);
    assert.match(bad(base.replace(/async \(\) => \{ await expect\([^;]*; \}/, 'async () => { return 1; }')), /must be a function that calls expect/);
    assert.match(bad(base.replace(/async \(\) => \{ await expect\([^;]*; \}/, 'async () => { /* expect( */ }')), /must be a function that calls expect/);
    assert.match(bad(base.replace(/\s*await gk\.verify[^\n]*/g, '')), /has no gk\.verify/);
    assert.match(bad(base.replace(`'${e1}'`, 'someVariable')), /plain string literals/);
    const other = spec(s.plan, ['TC-002']).replace("'TC-002', '", "'TC-001', '").replace(/'TC-001', '(TC-002\.S\d+)'/, `'TC-001', '${e1}'`);
    assert.match(bad(other), /not of TC-002|verifies an expected result of TC-001/);
  });
});

const ctxOf = (s: Setup): ExecutionValidationContext => ({
  storyId: STORY, runId: RUN_A, planRevision: 1, planSha256: PLAN_SHA, cases: s.plan.map((p) => ({ localCaseId: p.caseId, title: p.caseId })), dataNames: ['Existing VCC ID'],
  extraEnvNames: ['GK_URL_ORION', 'GK_TESTDATA_EXISTING_VCC_ID'], generationDir: '/', allowedImports: [], planCases: s.plan, values: [{ name: 'Existing VCC ID', value: VALUE }],
});
const check = (s: Setup, content: string, name = 'widgets.spec.ts') => validateExecutionGeneration(PlaywrightGenerationOutput.parse(output(s.plan, [{ path: name, content }], undefined, PLAN_SHA)), ctxOf(s));

describe('Generate: the tests are in the order of the plan', () => {
  it('accepts tests in plan order and puts the stored files in plan order', async () => {
    const s = await setup();
    const r = validateExecutionGeneration(PlaywrightGenerationOutput.parse(output(s.plan, [
      { path: 'second.spec.ts', content: spec(s.plan, ['TC-002']) }, { path: 'first.spec.ts', content: spec(s.plan, ['TC-001']) },
    ], undefined, PLAN_SHA)), ctxOf(s));
    assert.deepEqual(r.issues, []);
    assert.deepEqual(r.value?.files.map((f) => f.name), ['first.spec.ts', 'second.spec.ts']);
  });

  it('refuses a file whose tests run a later case before an earlier one, naming the cases', async () => {
    const s = await setup();
    const r = check(s, spec(s.plan, ['TC-002', 'TC-001']));
    assert.match(r.issues.join(' | '), /not in the order of the plan: TC-001 comes before TC-002/);
    assert.equal(r.value, null);
  });

  it('accepts the same file when its tests follow the plan', async () => {
    const s = await setup();
    assert.deepEqual(check(s, spec(s.plan, ['TC-001', 'TC-002'])).issues, []);
  });
});

describe('Generate: text selection through the gk contract', () => {
  const highlight = (s: Setup, extra: string): string => spec(s.plan, ['TC-001'], { body: () => extra });
  const selectOk = "    await gk.selectText(page, page.locator('article p').first(), 'Alpha beta gamma');\n";

  it('accepts a Highlight-style spec: selectText, then verify', async () => {
    const s = await setup();
    const r = check(s, highlight(s, selectOk));
    assert.deepEqual(r.issues, []);
    assert.ok(r.value);
  });

  it('refuses the scripting ways to select or change text, with no fallback', async () => {
    const s = await setup();
    const alternatives: Array<[string, string]> = [
      ['evaluate', "    await page.evaluate(() => window.getSelection());\n"],
      ['locator.selectText', "    await page.locator('p').selectText();\n"],
      ['dispatchEvent', "    await page.locator('p').dispatchEvent('mouseup');\n"],
      ['setSelectionRange', "    const x = 'setSelectionRange';\n"],
    ];
    for (const [label, code] of alternatives) {
      const r = check(s, highlight(s, code));
      assert.equal(r.value, null, `${label} must be refused`);
      assert.ok(r.issues.length > 0);
    }
  });

  it('allows a plain double click on any locator, but never with a position, delay or force', async () => {
    const s = await setup();
    const ok = [
      "    await page.getByRole('button', { name: 'Supporting evidence' }).dblclick();\n",
      "    await page.getByRole('listitem').filter({ hasText: 'Evidence 1' }).first().dblclick({ timeout: 5000 });\n",
      "    await page.getByTestId('evidence-entry').nth(2).dblclick();\n",
      "    await page.getByText('Evidence 1').dblclick();\n",
      "    const a = page.getByText('x');\n    await a.dblclick();\n",
      "    await page.getByLabel('Condition card')\n      .getByRole('link', { name: 'Evidence (3)' })\n      .dblclick();\n",
      "    const entry = page.getByRole('row', { name: 'Evidence' });\n    await entry.dblclick();\n",
      "    await page.locator('p').dblclick();\n",
      "    await page.getByRole('paragraph').dblclick();\n",
      "    await someLocator.dblclick();\n",
      "    await page.getByRole('button', { name: 'x' }).locator('span').dblclick();\n",
    ];
    for (const code of ok) {
      assert.deepEqual(dblclickIssues(code), [], code);
      const r = check(s, highlight(s, code + selectOk));
      assert.deepEqual(r.issues, [], code);
    }
    const refused = [
      "    await page.getByRole('button', { name: 'x' }).dblclick({ position: { x: 1, y: 1 } });\n",
      "    await page.getByRole('button', { name: 'x' }).dblclick({ delay: 100 });\n",
      "    await page.getByRole('button', { name: 'x' }).dblclick({ force: true });\n",
      "    await page.dblclick('p');\n",
    ];
    for (const code of refused) {
      assert.ok(dblclickIssues(code).length > 0, code);
      const r = check(s, highlight(s, code));
      assert.equal(r.value, null, code);
    }
  });

  it('allows ordinary keyboard, mouse, form, dialog and tab actions, which are not scripting', async () => {
    const s = await setup();
    const ok = [
      "    await page.getByRole('textbox', { name: 'Search' }).press('Enter');\n",
      "    await page.keyboard.press('Enter');\n",
      "    await page.keyboard.type('x');\n",
      "    await page.mouse.move(10, 20);\n    await page.mouse.down();\n    await page.mouse.move(200, 20);\n    await page.mouse.up();\n",
      "    await page.getByRole('button', { name: 'x' }).click({ clickCount: 2 });\n",
      "    page.once('dialog', (dialog) => dialog.accept());\n    await page.getByRole('button', { name: 'Remove' }).click();\n",
      "    await page.getByRole('combobox', { name: 'Status' }).selectOption('Open');\n",
      "    await page.getByLabel('Name').fill('x');\n    await page.getByRole('button', { name: 'Save' }).click();\n",
      "    const [popup] = await Promise.all([page.waitForEvent('popup'), page.getByRole('link', { name: 'Help' }).click()]);\n",
      "    await page.getByRole('row').first().dragTo(page.getByRole('row').last());\n",
      "    await page.getByLabel('Attachment').setInputFiles({ name: 'note.txt', mimeType: 'text/plain', buffer: Buffer.from('synthetic') });\n",
    ];
    for (const code of ok) {
      const r = check(s, highlight(s, code + selectOk));
      assert.deepEqual(r.issues, [], code);
      assert.ok(r.value, code);
    }
  });

  it('still refuses scripting, other addresses, other environment variables and dynamic loading', async () => {
    const s = await setup();
    const bad: Array<[string, string]> = [
      ['a URL', "    await page.goto('https://example.org/x');\n"],
      ['evaluate', "    await page.evaluate(() => document.title);\n"],
      ['an init script', "    await page.addInitScript(() => undefined);\n"],
      ['process access', "    const e = process.env;\n"],
      ['an unlisted variable', "    const e = process.env.HOME;\n"],
      ['dynamic loading', "    const m = require('fs');\n"],
      ['a fixed wait', "    await page.waitForTimeout(500);\n"],
      ['a disabled test', "    test.skip(true, 'x');\n"],
    ];
    for (const [label, code] of bad) {
      const r = check(s, highlight(s, code + selectOk));
      assert.equal(r.value, null, `${label} must stay refused`);
    }
  });

  it('shows a long file name in a refusal, shortened, so the message cleaner does not hide it', async () => {
    const s = await setup();
    const long = 'orion-highlight-evidence-modal-and-selection.spec.ts';
    const r = check(s, highlight(s, "    await page.locator('p').dblclick({ force: true });\n"), long);
    const issue = r.issues.find((x) => /dblclick/.test(x)) ?? '';
    assert.ok(issue.startsWith('orion-highli…'), issue);
    assert.ok(issue.includes('.spec.ts'), issue);
    assert.ok(!issue.includes(long), 'shortened');
    assert.doesNotMatch(safeMessage(issue), /redacted/);
  });

  it('requires the selection text to be a plain literal and no other gk functions', async () => {
    const s = await setup();
    assert.match(check(s, highlight(s, "    await gk.selectText(page, page.locator('p'), someText);\n")).issues.join(' '), /plain string literal/);
    assert.match(check(s, highlight(s, "    await gk.selectText(page, page.locator('p'), `a${1}`);\n")).issues.join(' '), /plain string literal/);
    assert.match(check(s, highlight(s, "    await gk.selectAll(page);\n")).issues.join(' '), /does not exist/);
    assert.match(check(s, highlight(s, "    await gk.selectText(page, page.locator('p'), '');\n")).issues.join(' '), /non-empty/);
  });
});

describe('Generate: the legacy rules still apply', () => {
  it('refuses URLs, other imports, unknown environment variables, values, credentials, fixed waits and non-flat file names', async () => {
    const s = await setup();
    const t = (extra: string) => check(s, spec(s.plan, ['TC-001'], { body: () => extra }));
    assert.equal(t("    await page.goto('https://example.test/');\n").value, null);
    assert.equal(t("    await page.waitForTimeout(500);\n").value, null);
    assert.equal(t("    const x = process.env.SOMETHING_ELSE;\n").value, null);
    assert.match(t("    const x = process.env.PASSWORD;\n").issues.join(' '), /not available to these tests/);
    assert.match(t(`    const v = '${VALUE}';\n`).issues.join(' '), /supplied value of test data/);
    assert.equal(check(s, "import { chromium } from 'playwright';\n" + spec(s.plan, ['TC-001'])).value, null);
    assert.match(check(s, spec(s.plan, ['TC-001']).replace("import { gk } from 'gatekeeper-gk';", "import gk from 'gatekeeper-gk';")).issues.join(' '), /import \{ gk \}/);
    assert.equal(check(s, spec(s.plan, ['TC-001']), 'orion/widgets.spec.ts').value, null);
    assert.equal(check(s, spec(s.plan, ['TC-001']).replace(' | ADO 12345 | ', ' | ADO 999 | ')).value, null);
    assert.equal(check(s, spec(s.plan, ['TC-001']).replace('TC-001 | ADO', 'Scenario 1 | ADO')).value, null);
  });
});

describe('Generate: failure paths', () => {
  it('records a failed session, invalid output and a stale plan without touching earlier tests', async () => {
    const s = await setup();
    const r1 = await generate(s, s.withRun(scripted(outcome(null, { ok: false, kind: 'timeout', message: 'timed out' })).run as never));
    assert.equal(r1.status, 'failed');
    assert.equal(s.store.readState(IDS)!.status, 'generation-failed');
    const r2 = await generate(s, s.withRun(scripted(outcome({ nonsense: true })).run as never));
    assert.equal(r2.status, 'failed');
    assert.equal(r2.failure!.kind, 'invalid-output');
    assert.equal(existsSync(path.join(s.dir, 'tests')), false);
    const r3 = await generate(s, s.withRun(scripted(reply(s, both(s))).run as never));
    assert.equal(r3.status, 'succeeded');
    const before = listing(path.join(s.dir, 'tests'));
    // a generation that fails later never removes the files of the earlier one only when it started from a reusable state; reuse keeps them
    const r4 = await generate(s, s.withRun(scripted().run as never));
    assert.equal(r4.status, 'reused');
    assert.deepEqual(listing(path.join(s.dir, 'tests')), before);
  });

  it('becomes generation-failed with "cancelled" when cancelled, and a second generate while one runs is refused', async () => {
    const s = await setup();
    const sl = slow();
    const ac = new AbortController();
    const first = generate(s, s.withRun(sl.run as never), ac.signal);
    await sl.started;
    await assert.rejects(() => generate(s, s.withRun(scripted().run as never)), /already running|running|interrupted/);
    ac.abort();
    const r = await first;
    assert.equal(r.status, 'cancelled');
    const st = s.store.readState(IDS)!;
    assert.equal(st.status, 'generation-failed');
    assert.equal(st.lastError?.message, 'cancelled');
    assert.equal(st.busy, null);
  });

  it('refuses a plan that no longer matches the approved cases before any session starts', async () => {
    const s = await setup();
    const p = path.join(s.dir, 'plan.md');
    const text = readFileSync(p, 'utf8');
    writeFileSync(p, text.replace(/## Scenario 2: TC-002/, '## Scenario 2: TC-009'));
    const r = await generate(s, s.withRun(scripted().run as never));
    assert.equal(r.status, 'failed');
    assert.equal(r.failure?.kind, 'plan-mismatch');
    assert.match(r.failure?.message ?? '', /no longer match the saved plan/);
  });

  it('never leaks the supplied value into a failure message or the log', async () => {
    const s = await setup();
    const r = await generate(s, s.withRun(scripted(reply(s, [{ path: 'widgets.spec.ts', content: spec(s.plan, ['TC-001'], { body: () => `    const v = '${VALUE}';\n` }) }])).run as never));
    assert.equal(r.status, 'failed');
    assert.ok(!allText(s).includes(VALUE));
    assert.ok(!JSON.stringify(r).includes(VALUE));
  });
});

describe('Generate: reasons for approved cases left without a test', () => {
  const withOmissions = (s: Setup, omissions: unknown[]) => validateExecutionGeneration(
    PlaywrightGenerationOutput.parse({ ...output(s.plan, [{ path: 'widgets.spec.ts', content: spec(s.plan, ['TC-001']) }], undefined, PLAN_SHA), omissions }), ctxOf(s));

  it('keeps the stated reason on the unmapped case, and reports none as null (unknown)', async () => {
    const s = await setup();
    const given = withOmissions(s, [{ caseId: 'TC-002', reason: 'A step needs a save that changes data.' }]);
    assert.deepEqual(given.issues, []);
    assert.deepEqual(given.value!.unmappedCases.map((c) => [c.localCaseId, c.detail]), [['TC-002', 'A step needs a save that changes data.']]);
    assert.deepEqual(given.value!.omissions, [{ caseId: 'TC-002', reason: 'A step needs a save that changes data.' }]);
    const none = withOmissions(s, []);
    assert.deepEqual(none.value!.unmappedCases.map((c) => [c.localCaseId, c.detail]), [['TC-002', null]]);
    assert.equal(PlaywrightGenerationOutput.parse({ ...output(s.plan, [{ path: 'widgets.spec.ts', content: spec(s.plan, ['TC-001']) }], undefined, PLAN_SHA) }).omissions.length, 0, 'older output without omissions still parses');
  });

  it('refuses a reason for an unknown case, a case that has a test, a duplicate, or one containing a supplied value', async () => {
    const s = await setup();
    for (const bad of [
      [{ caseId: 'TC-099', reason: 'x' }],
      [{ caseId: 'TC-001', reason: 'x' }],
      [{ caseId: 'TC-002', reason: 'x' }, { caseId: 'TC-002', reason: 'y' }],
    ]) {
      const r = withOmissions(s, bad);
      assert.equal(r.value, null, JSON.stringify(bad));
      assert.ok(r.issues.some((i) => i.startsWith('omissions:')), JSON.stringify(r.issues));
    }
  });
});

describe('Generate: existing highlights through gk.inspectSelection and gk.adjustSelection', () => {
  const body = (s: Setup, extra: string): string => spec(s.plan, ['TC-001'], { body: () => extra });
  const adjust = (opts: string) => `    const t = await gk.inspectSelection(page, page.locator('mark'));\n    await gk.adjustSelection(page, page.locator('#src'), page.locator('mark'), ${opts});\n`;

  it('accepts the two helpers with literal options, and a test may click Save after them', async () => {
    const s = await setup();
    for (const opts of ["{ edge: 'end', by: 5, unit: 'words' }", '{ edge: "start", by: -3, unit: "characters" }', "{ edge: 'end', by: 2000, unit: 'characters' }"]) {
      const r = check(s, body(s, adjust(opts) + "    await page.getByRole('button', { name: 'Save' }).click();\n"));
      assert.deepEqual(r.issues, [], opts);
    }
  });

  it('refuses a computed, zero, oversize, reordered or unknown option, a wrong argument count, and any other gk function', async () => {
    const s = await setup();
    const bad: Array<[string, RegExp]> = [
      [adjust("{ edge: 'end', by: n, unit: 'words' }"), /options must be exactly the literals/],
      [adjust("{ edge: 'end', by: 0, unit: 'words' }"), /non-zero amount/],
      [adjust("{ edge: 'end', by: 201, unit: 'words' }"), /at most 2000 characters or 200 words/],
      [adjust("{ edge: 'end', by: 2001, unit: 'characters' }"), /at most 2000 characters or 200 words/],
      [adjust("{ by: 2, edge: 'end', unit: 'words' }"), /options must be exactly the literals/],
      [adjust("{ edge: 'end', by: 2, unit: 'sentences' }"), /options must be exactly the literals/],
      ["    await gk.adjustSelection(page, page.locator('#src'), page.locator('mark'));\n", /needs exactly/],
      ["    await gk.inspectSelection(page);\n", /needs exactly \(page, highlightLocator\)/],
      ["    await gk.setSelection(page, 'x');\n", /does not exist/],
    ];
    for (const [code, re] of bad) {
      const r = check(s, body(s, code));
      assert.equal(r.value, null, code);
      assert.ok(r.issues.some((i) => re.test(i)), `${code} -> ${JSON.stringify(r.issues)}`);
    }
  });
});

describe('Heal: repairing the failed tests with the Healer agent', () => {
  const now = () => new Date('2026-12-13T10:00:00.000Z');
  const signedIn = { withSignedInProfile: async (input: any, use: any) => { input.hooks.step(2); input.hooks.step(3); input.hooks.step(4); return use({ bcfg: { repoRoot: process.cwd() }, startUrl: 'https://devtest.example.com/orion/queue' }); } };
  const agent = (files: Array<{ path: string; content: string }>, over: Record<string, unknown> = {}) => ({ ok: true, failure: null, files, report: 'Fixed the locator.', agentSha256: 'a'.repeat(64), model: 'haiku', costUsd: 0.1, turns: 3, durationMs: 1000, toolCalls: 5, guard: { allowed: 5, denied: 0, denials: [] }, ...over });
  /** A story whose tests were generated and run, with the stated outcome of each case. */
  async function ran(failed: string[] = ['TC-001', 'TC-002']) {
    const s = await setup();
    const files = [{ name: 'widgets.spec.ts', content: spec(s.plan, ['TC-001', 'TC-002']), caseIds: ['TC-001', 'TC-002'] }];
    const g = await s.store.begin(IDS, 'generate', s.store.read(IDS).revision);
    await s.store.completeGeneration(IDS, g.token, files, [{ caseId: 'TC-009', reason: 'Skipped by the plan: example' }]);
    const planSha = s.store.readState(IDS)!.plan!.sha256;
    const r = await s.store.begin(IDS, 'run', s.store.read(IDS).revision);
    const tests = ['TC-001', 'TC-002'].map((id, i) => ({ testId: `T00${i + 1}`, file: 'widgets.spec.ts', title: testTitle(id, s.plan.find((p) => p.caseId === id)!.adoId, 'widget'), caseId: id, status: failed.includes(id) ? 'failed' : 'passed', error: failed.includes(id) ? `[2mexpect( [22m failed strict mode violation with ${VALUE}` : null }));
    await s.store.completeRun(IDS, r.token, { results: JSON.stringify({ planSha256: planSha, endedAt: '2026-12-13T09:59:00.000Z', evidence: [], tests }), evidence: [] });
    const make = (run?: (req: any) => Promise<any>) => {
      const seen: any[] = [];
      const svc = new ExecutionPlaywrightHealService(s.config, s.stories, { now, ...(run ? { healerAgent: { run: async (req: any) => { seen.push(req); return run(req); } } as never, signedIn: signedIn as never } : {}) });
      return { svc, seen };
    };
    return { s, make, original: files[0].content };
  }
  const heal = (s: Setup, svc: ExecutionPlaywrightHealService, signal?: AbortSignal) => svc.heal({ ...IDS, actor: ACTOR, progress: s.progress(signal) });
  const fixed = (text: string) => text.split("page.locator('main')").join("page.getByRole('main')");

  it('is offered only when the Healer agent is on and a test failed in the last run for the current plan', async () => {
    const off = await ran();
    const a = off.make().svc.status(IDS);
    assert.deepEqual([a.enabled, a.visible, a.available], [false, true, false], 'shown (tests and results exist) but not available while the agent is off');
    assert.match(String(a.reason), /Healer agent is off/);
    assert.throws(() => off.make().svc.preflight(IDS), /Healer agent is off/);
    const green = await ran([]);
    const b = green.make(async () => agent([])).svc.status(IDS);
    assert.deepEqual([b.enabled, b.available, b.reason], [true, false, 'No test failed in the last run.']);
    const red = await ran(['TC-002']);
    const c = red.make(async () => agent([])).svc.status(IDS);
    assert.deepEqual([c.available, c.failed.map((f) => f.caseId)], [true, ['TC-002']]);
    const fresh = await setup();
    const d = new ExecutionPlaywrightHealService(fresh.config, fresh.stories, { now, healerAgent: { run: async () => agent([]) } as never, signedIn: signedIn as never }).status(IDS);
    assert.deepEqual([d.visible, d.available], [false, false], 'no tests and no results: not shown');
  });

  it('gives the agent the files, the scrubbed failures and the plan, stores the repaired files after validation and leaves the tests valid for the unchanged plan', async () => {
    const { s, make, original } = await ran();
    const { svc, seen } = make(async () => agent([{ path: 'widgets.spec.ts', content: fixed(original) }]));
    const r = await heal(s, svc);
    assert.equal(r.status, 'healed', JSON.stringify(r));
    assert.deepEqual(r.changedFiles, ['widgets.spec.ts']);
    const req = seen[0];
    assert.deepEqual(req.failures.map((f: any) => f.caseId), ['TC-001', 'TC-002']);
    assert.ok(!JSON.stringify(req.failures).includes(VALUE), 'the supplied value is scrubbed from the errors');
    assert.ok(!JSON.stringify(req.failures).includes('[2m'), 'terminal colour codes are removed');
    assert.equal(req.files[0].content, original);
    assert.ok(String(req.textInputs['plan.md']).includes('## Scenario 1: TC-001'));
    assert.ok(req.suppliedValues.includes(VALUE));
    assert.equal(readFileSync(path.join(s.dir, 'tests', 'widgets.spec.ts'), 'utf8'), fixed(original));
    const state = s.store.readState(IDS)!;
    assert.deepEqual([state.status, state.tests?.files[0].caseIds, state.tests?.omitted.map((o) => o.caseId)], ['generated', ['TC-001', 'TC-002'], ['TC-009']]);
    assert.ok(s.store.reusableTests(IDS), 'the repaired tests are reused by the next Execute');
    assert.ok(!allText(s).includes(VALUE) && !readFileSync(path.join(s.dir, 'debug', 'healer.log'), 'utf8').includes(VALUE));
  });

  it('refuses repaired files that drop an assertion, add or remove a file or change the tests, and keeps the earlier tests', async () => {
    const { s, make, original } = await ran();
    const cases: Array<[string, Array<{ path: string; content: string }>, RegExp]> = [
      ['a dropped assertion', [{ path: 'widgets.spec.ts', content: original.replace("await expect(page.locator('main')).toBeVisible();", 'await Promise.resolve();') }], /fewer expect\(/],
      ['a new file', [{ path: 'widgets.spec.ts', content: original }, { path: 'extra.spec.ts', content: spec(s.plan, ['TC-001']) }], /a new file was added/],
      ['a removed file', [], /the file was removed/],
      ['a dropped test', [{ path: 'widgets.spec.ts', content: spec(s.plan, ['TC-001']) }], /the tests of the file changed/],
      ['a forbidden construct', [{ path: 'widgets.spec.ts', content: fixed(original).replace("await page.goto(", "await page.waitForTimeout(500);\n    await page.goto(") }], /./],
    ];
    for (const [label, files, expected] of cases) {
      const { svc } = make(async () => agent(files));
      const r = await heal(s, svc);
      assert.equal(r.status, 'failed', label);
      assert.match([r.failure?.message, ...r.issues].join(' | '), expected, label);
      assert.equal(readFileSync(path.join(s.dir, 'tests', 'widgets.spec.ts'), 'utf8'), original, `${label}: the earlier tests are kept`);
      assert.ok(s.store.reusableTests(IDS), `${label}: the earlier tests are recorded again and can run`);
      assert.equal(s.store.readState(IDS)!.status, 'generated');
    }
  });

  it('records the earlier tests again after an agent failure, a cancellation and an unchanged result, and reports each', async () => {
    const { s, make, original } = await ran();
    const failed = await heal(s, make(async () => agent([], { ok: false, failure: { kind: 'timeout', message: 'took too long' } })).svc);
    assert.deepEqual([failed.status, failed.failure?.kind], ['failed', 'agent']);
    const same = await heal(s, make(async () => agent([{ path: 'widgets.spec.ts', content: original }])).svc);
    assert.equal(same.status, 'unchanged');
    const ctl = new AbortController();
    const cancelled = await heal(s, make(async () => { ctl.abort(); return agent([{ path: 'widgets.spec.ts', content: fixed(original) }]); }).svc, ctl.signal);
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(readFileSync(path.join(s.dir, 'tests', 'widgets.spec.ts'), 'utf8'), original);
    assert.ok(s.store.reusableTests(IDS));
  });

  it('refuses to start while an operation is recorded as running, and weakenedBy compares assertion counts only', async () => {
    const { s, make } = await ran();
    const g = await s.store.begin(IDS, 'run', s.store.read(IDS).revision);
    assert.match(String(make(async () => agent([])).svc.status(IDS).reason), /running|interrupted/);
    await assert.rejects(heal(s, make(async () => agent([])).svc), /./);
    await s.store.completeRun(IDS, g.token);
    assert.equal(weakenedBy('expect(a)\nexpect(b)', 'expect(a)'), 'it has fewer expect(...) assertions than before');
    assert.equal(weakenedBy("await gk.verify(p, 'TC-001', 'TC-001.S1', async () => { expect(a); })", "expect(a);"), 'it has fewer gk.verify(...) calls than before');
    assert.equal(weakenedBy('expect(a)', 'expect(b)\nexpect(c)'), null);
  });
});
