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
import { PlaywrightExecutionStore } from '../execute/playwrightExecutionStore';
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

async function setup(o: { skipTc002?: boolean } = {}): Promise<Setup> {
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
  setStory(storyFile());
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
    assert.deepEqual(listing(s.dir), ['execution_plan.json', 'plan.md', 'playwright-state.json', 'tests']);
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

  it('keeps the local case ID and the ADO ID in each test title', async () => {
    const s = await setup();
    await generate(s, s.withRun(scripted(reply(s, both(s))).run as never));
    const text = readFileSync(path.join(s.dir, 'tests', 'widgets.spec.ts'), 'utf8');
    assert.ok(text.includes('TC-001 | ADO 12345 | widget'));
    assert.ok(text.includes('TC-002 | ADO not published | widget'));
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

describe('Generate: text selection through the gk contract', () => {
  const highlight = (s: Setup, extra: string): string => spec(s.plan, ['TC-001'], { body: () => extra });
  const selectOk = "    await gk.selectText(page, page.locator('article p').first(), 'Alpha beta gamma');\n";

  it('accepts a Highlight-style spec: selectText, then verify', async () => {
    const s = await setup();
    const r = check(s, highlight(s, selectOk));
    assert.deepEqual(r.issues, []);
    assert.ok(r.value);
  });

  it('refuses every alternative way to select text, with no fallback', async () => {
    const s = await setup();
    const alternatives: Array<[string, string]> = [
      ['page.mouse', "    await page.mouse.move(1, 2);\n"],
      ['keyboard', "    await page.keyboard.press('Shift+End');\n"],
      ['evaluate', "    await page.evaluate(() => window.getSelection());\n"],
      ['locator.selectText', "    await page.locator('p').selectText();\n"],
      ['triple click', "    await page.locator('p').click({ clickCount: 3 });\n"],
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
    assert.ok(check(s, highlight(s, "    await page.getByRole('button', { name: 'x' }).click({ clickCount: 2 });\n")).value === null, 'clickCount stays refused');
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
