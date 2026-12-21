import { expect, test, type Page } from '@playwright/test';

// Execute (GateKeeper V2): "Create Execution Story". Runs against ui-v2/e2e/fixtureServer.ts: synthetic story 1001, run A with TC-001 and TC-002
// approved, a fake Claude runtime and no browser. The fixture's fake Claude has no execution-story answer, so the real-backend test below
// exercises the refusal path; the success path uses browser route mocks (the backend flow is covered by server.test.ts and executionStory.test.ts).
const TOKEN = 'e2e-session-token-0123456789abcdefghijklmnop';
const RUN_A = '20260101T000000Z-aaaaaa';
const BASE = `/api/stories/1001/runs/${RUN_A}/execute/execution-stories`;
const ID = 'ES20261213T100000Z-abc123';
test.describe.configure({ mode: 'serial' });

async function signIn(page: Page) {
  await page.goto(`/auth?token=${TOKEN}`);
  await expect(page.getByRole('img', { name: 'Gatekeeper' })).toBeVisible();
}
const openExecute = async (page: Page) => {
  await page.getByRole('banner').getByRole('button', { name: 'History' }).click();
  await page.locator('tr', { hasText: RUN_A }).getByRole('button', { name: 'Execute' }).click();
  await expect(page.getByRole('heading', { name: /^Execute/ })).toBeVisible();
};

const openResults = async (page: Page) => {
  await page.getByRole('navigation', { name: 'Workflow' }).getByRole('button', { name: 'Results', exact: true }).click();
  await expect(page.getByTestId('pw-results')).toBeVisible();
};

const instructions = [
  { order: 1, instruction: 'Open the registry for <Visit ID>', expected_result: 'The registry list is shown', test_case_ids: ['TC-001'], requirement_ids: ['REQ-001'], data_refs: ['Visit ID'] },
  { order: 2, instruction: 'Sort the registry by date', expected_result: 'The rows are in date order', test_case_ids: ['TC-001'], requirement_ids: ['REQ-002'], data_refs: [] },
  { order: 3, instruction: 'Filter the registry by status', expected_result: 'Only matching rows are shown', test_case_ids: ['TC-001', 'TC-002'], requirement_ids: [], data_refs: [] },
];
const story = (supplied: boolean) => ({
  executionId: ID, status: supplied ? 'complete' : 'needs-data', createdAt: '2026-12-13T10:00:00.000Z',
  tokens_used: { input_tokens: 1200, output_tokens: 800, thinking_tokens: null, cache_creation_input_tokens: null, cache_read_input_tokens: null }, time_taken: 63000,
  execution_story: { environment: 'devtest', title: 'Registry checks', summary: 'Checks the registry for both approved cases.', instructions },
  test_cases_covered: [{ test_case_id: 'TC-001', title: 'Case one', requirement_ids: ['REQ-001'], instruction_orders: [1, 2, 3] }, { test_case_id: 'TC-002', title: 'Case two', requirement_ids: [], instruction_orders: [3] }],
  test_data_required: [
    { name: 'Visit ID', description: 'A synthetic visit to open', test_case_ids: ['TC-001'], kind: 'identifier', status: supplied ? 'supplied' : 'missing', value: supplied ? 'MRN: SEED-1 Visit ID: 975179093' : null },
    { name: 'Login password', description: 'The account password', test_case_ids: ['TC-002'], kind: 'credential', status: 'withheld', value: null },
  ],
});

test('the initial Execute screen has only the run information, the approved count, Choose another story and Create Execution Story', async ({ page }) => {
  await signIn(page);
  await openExecute(page);
  const main = page.getByRole('main');
  await expect(main).toContainText('#1001');
  await expect(main).toContainText(RUN_A);
  await expect(main).toContainText('Create execution story of approved test cases');
  await expect(page.getByTestId('approved-count')).toHaveText('2');
  await expect(main).toContainText('Approved test cases');
  await expect(page.getByRole('button', { name: 'Choose another story' })).toBeVisible();
  await expect(page.getByTestId('create-story')).toHaveText('Create Execution Story');
  await expect(page.getByTestId('create-story')).toBeEnabled();
  // None of the old workflow: no case list, test data, planner context, environment selector, plan, approval, run or Playwright panel.
  for (const id of ['approved-cases', 'test-data', 'supplied-data', 'planner-context', 'plan-create', 'plan-approve', 'run-step', 'playwright-tests', 'story-view', 'story-progress']) await expect(page.getByTestId(id)).toHaveCount(0);
  await expect(main.getByRole('combobox')).toHaveCount(0);
  await expect(main.getByRole('button', { name: /execution plan|Plan Execution|Generate Tests|Run Tests/i })).toHaveCount(0);
  await expect(main.locator('.step-no')).toHaveCount(0);
  await expect(main.locator('details')).toHaveCount(0);
  await expect(main).not.toContainText(/TC-001|TC-002/);
  await expect(main).not.toContainText(/classic workspace|GATEKEEPER_UI/);
});

test('Choose another story returns to the list and Cancel returns to the run', async ({ page }) => {
  await signIn(page);
  await openExecute(page);
  await page.getByRole('button', { name: 'Choose another story' }).click();
  await expect(page.getByRole('heading', { name: 'Choose a story to execute' })).toBeVisible();
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.getByTestId('create-story')).toBeVisible();
});

test('a story the backend refuses shows the reasons, saves nothing and sends no case, prompt or environment', async ({ page }) => {
  const bodies: unknown[] = [];
  page.on('request', (r) => { if (r.method() === 'POST' && r.url().endsWith('/execute/execution-stories')) bodies.push(r.postDataJSON()); });
  await signIn(page);
  await openExecute(page);
  await page.getByTestId('create-story').click();
  await expect(page.getByTestId('story-status')).toContainText('Creating the execution story failed. Nothing was saved.', { timeout: 20000 });
  await expect(page.getByTestId('story-issues')).toContainText('does not match the required structure');
  await expect(page.getByTestId('story-view')).toHaveCount(0);
  await expect(page.getByTestId('create-story')).toBeEnabled();
  expect(bodies).toEqual([{}]);
  const list = await (await page.request.get(BASE)).json();
  expect(list.stories).toEqual([]);
});

test('create shows real progress, then the story with its test case IDs, collects the missing data in Execute and saves it; credentials are never collected', async ({ page }) => {
  let polls = 0;
  let saved = false;
  let created = false;
  let put: unknown = null;
  await page.route(new RegExp(`${BASE}$`), (r) => {
    if (r.request().method() === 'POST') { created = true; return r.fulfill({ status: 202, json: { jobId: 'J-story', kind: 'execution-story', storyId: 1001, runId: RUN_A, state: 'running', stage: 'Execution story 3/5: Writing the execution story (tool-less session)', createdAt: '2026-12-13T10:00:00.000Z', elapsedMs: 4000, error: null, result: null, logs: [{ at: '2026-12-13T10:00:01.000Z', level: 'info', message: 'Stage: Execution story 1/5: Verifying the approved test cases' }] } }); }
    return r.fulfill({ json: { storyId: 1001, runId: RUN_A, approvedCases: 2, stories: created ? [{ executionId: ID, status: saved ? 'complete' : 'needs-data' }] : [] } });
  });
  await page.route('**/api/jobs/J-story', (r) => {
    polls += 1;
    return r.fulfill({ json: polls < 3
      ? { jobId: 'J-story', kind: 'execution-story', storyId: 1001, runId: RUN_A, state: 'running', stage: 'Execution story 3/5: Writing the execution story (tool-less session)', createdAt: '2026-12-13T10:00:00.000Z', elapsedMs: 708000, error: null, result: null, logs: [{ at: '2026-12-13T10:00:01.000Z', level: 'info', message: 'Stage: Execution story 3/5: Writing the execution story (tool-less session)' }] }
      : { jobId: 'J-story', kind: 'execution-story', storyId: 1001, runId: RUN_A, state: 'completed', stage: 'done', createdAt: '2026-12-13T10:00:00.000Z', elapsedMs: 63000, error: null, result: { executionId: ID, status: 'succeeded', storyState: 'needs-data' }, logs: [] } });
  });
  await page.route(new RegExp(`${BASE}/${ID}$`), (r) => r.fulfill({ json: story(saved) }));
  await page.route(new RegExp(`${BASE}/${ID}/data$`), (r) => { put = r.request().postDataJSON(); saved = true; return r.fulfill({ json: story(true) }); });
  await signIn(page);
  await openExecute(page);
  await page.getByTestId('create-story').click();
  // real progress: the backend's current step and elapsed time in minutes
  await expect(page.getByTestId('story-progress')).toContainText('Execution story 3/5: Writing the execution story');
  await expect(page.getByTestId('story-progress')).toContainText('11 min 48 s elapsed');
  // the generated story, with the test cases of every instruction
  const view = page.getByTestId('story-view');
  await expect(view).toBeVisible();
  await expect(view.getByRole('heading', { name: 'Registry checks' })).toBeVisible();
  await expect(view).toContainText('Not saved yet');
  await expect(page.getByTestId('story-tile-cases')).toContainText('2Approved test cases');
  await expect(view).toContainText('created in 1 min 3 s');
  await expect(view).toContainText('input 1,200, output 800');
  // the story is collapsed by default, with a compact summary: derived chapters = runs of consecutive instructions with the same test cases
  await expect(page.getByTestId('story-tile-chapters')).toContainText('2Chapters');
  await expect(page.getByTestId('story-tile-instructions')).toContainText('3Browser instructions');
  await expect(page.getByTestId('story-body').locator('summary').first()).toContainText('2 chapters · 3 browser instructions');
  await expect(page.getByTestId('story-body')).not.toHaveAttribute('open', '');
  await expect(page.getByTestId('story-instruction-1')).toBeHidden();
  // opening the story shows the chapters, still collapsed, each with its title, instruction count and test case count
  await page.getByTestId('story-body').locator('summary').first().click();
  const ch1 = page.getByTestId('story-chapter-1');
  const ch2 = page.getByTestId('story-chapter-2');
  await expect(ch1).toContainText('1. TC-001 · Case one');
  await expect(ch1).toContainText('2 instructions · 1 test case');
  await expect(ch2).toContainText('2. Shared steps · 2 test cases');
  await expect(ch2).toContainText('1 instruction · 2 test cases');
  await expect(page.getByTestId('story-instruction-1')).toBeHidden();
  // a chapter expands on its own and nothing else opens
  await ch1.locator('summary').click();
  await expect(page.getByTestId('story-instruction-1')).toBeVisible();
  await expect(page.getByTestId('story-instruction-2')).toBeVisible();
  await expect(page.getByTestId('story-instruction-3')).toBeHidden();
  await expect(page.getByTestId('story-instruction-1')).toContainText('Open the registry for <Visit ID>');
  await expect(page.getByTestId('story-instruction-1')).toContainText('Expected: The registry list is shown');
  await expect(page.getByTestId('story-instruction-1')).toContainText('TC-001');
  await expect(page.getByTestId('story-instruction-1')).toContainText('REQ-001');
  // Collapse all closes everything; Expand all opens every chapter with all content intact
  await page.getByTestId('story-collapse-all').click();
  await expect(page.getByTestId('story-instruction-1')).toBeHidden();
  await expect(page.getByTestId('story-body')).not.toHaveAttribute('open', '');
  await page.getByTestId('story-expand-all').click();
  for (const n of [1, 2, 3]) await expect(page.getByTestId(`story-instruction-${n}`)).toBeVisible();
  await expect(page.getByTestId('story-instruction-2')).toContainText('Expected: The rows are in date order');
  await expect(page.getByTestId('story-instruction-2')).toContainText('REQ-002');
  await expect(page.getByTestId('story-instruction-3')).toContainText('TC-001 TC-002');
  await expect(page.getByTestId('story-instructions').locator('li')).toHaveCount(3);
  // the test data stays outside the collapsible story
  await page.getByTestId('story-collapse-all').click();
  await expect(page.getByTestId('story-data')).toBeVisible();
  // missing data: one input; the credential has none
  const data = page.getByTestId('story-data');
  await expect(data).toContainText('The execution story is not saved yet');
  // credentials are not listed at all: nothing is asked for and sign-in is the browser's concern at execution time
  await expect(page.getByTestId('story-data-login-password')).toHaveCount(0);
  const save = page.getByTestId('save-story-data');
  await expect(save).toBeDisabled();
  await page.getByTestId('story-input-visit-id').fill('MRN: SEED-1 Visit ID: 975179093');
  await expect(save).toBeEnabled();
  await save.click();
  await expect(page.getByTestId('story-saved')).toContainText(`execute/${ID}/execution_plan.json`);
  await expect(view).toContainText('Saved');
  await expect(page.getByTestId('story-data-visit-id')).toContainText('MRN: SEED-1 Visit ID: 975179093');
  expect(put).toEqual({ values: [{ name: 'Visit ID', value: 'MRN: SEED-1 Visit ID: 975179093' }] });
});

test('reopening Execute shows the newest story; a refused value shows the backend message and nothing is saved', async ({ page }) => {
  let attempt = 0;
  await page.route(new RegExp(`${BASE}$`), (r) => r.fulfill({ json: { storyId: 1001, runId: RUN_A, approvedCases: 2, stories: [{ executionId: ID, status: 'needs-data' }] } }));
  await page.route(new RegExp(`${BASE}/${ID}$`), (r) => r.fulfill({ json: story(false) }));
  await page.route(new RegExp(`${BASE}/${ID}/data$`), (r) => { attempt += 1; return r.fulfill({ status: 400, json: { error: 'The value for "Visit ID" looks like a credential, token, e-mail address or sign-in parameter; such values are never stored.' } }); });
  await signIn(page);
  await openExecute(page);
  await expect(page.getByTestId('story-view')).toContainText('Registry checks');
  await page.getByTestId('story-input-visit-id').fill('password=hunter2hunter2');
  await page.getByTestId('save-story-data').click();
  await expect(page.getByTestId('story-data')).toContainText('looks like a credential');
  await expect(page.getByTestId('story-data')).not.toContainText('hunter2');
  expect(attempt).toBe(1);
  await expect(page.getByTestId('story-view')).toContainText('Not saved yet');
});

test('with no approved case the button is disabled and Review is offered', async ({ page }) => {
  await page.route(new RegExp(`${BASE}$`), (r) => r.fulfill({ json: { storyId: 1001, runId: RUN_A, approvedCases: 0, stories: [] } }));
  await signIn(page);
  await openExecute(page);
  await expect(page.getByTestId('approved-count')).toHaveText('0');
  await expect(page.getByTestId('create-story')).toBeDisabled();
  await expect(page.getByRole('main')).toContainText('There are no approved test cases in this run');
  await page.getByRole('button', { name: 'Go to Review' }).click();
  await expect(page.getByRole('heading', { name: /^Review/ }).first()).toBeVisible();
});

// ---------------------------------------------------------------------------------------------------------------- Save Plan (Playwright planner)

const PLAN_TEXT = '# Playwright test plan: story 1001\n\n## Scenario 1: TC-001 Case one\n\n- ADO test case ID: not published\n\n1. Open the registry\n   - Expected [TC-001.S2]: The registry list is shown\n';
const pwView = (over: Record<string, unknown> = {}) => ({
  status: 'story-ready', revision: 0, planSaved: false, planSha256: null, planSavedAt: null, planMarkdown: null, testsGenerated: false, stale: false, busy: null,
  recovery: { state: 'none', reason: null }, canSavePlan: true, planVerified: false, executeReady: false,
  executeNote: 'Save the plan first.', lastError: null, problems: [], instructions: null, planCounts: null, ...over,
});
const planJob = (state: string, messages: string[] = [], error: string | null = null) => ({
  jobId: 'J-plan', kind: 'execution-playwright-plan', storyId: 1001, runId: RUN_A, state, stage: 'Playwright plan 4/6: Exploring the application', createdAt: '2026-12-14T10:00:00.000Z', elapsedMs: 4000, error,
  logs: messages.map((message, n) => ({ at: `2026-12-14T10:00:0${n}.000Z`, level: 'info', message })), result: state === 'completed' ? { executionId: ID, status: 'succeeded' } : null,
});
const resultsView = (over: Record<string, unknown> = {}) => ({
  available: false, problem: null, forCurrentPlan: true, run: null, counts: null, cases: [], casesWithoutTests: [], requests: null,
  report: { state: 'none', reason: null, resultsSha256: null }, ...over,
});
const execJobView = (state: string, messages: string[] = [], over: Record<string, unknown> = {}) => ({
  jobId: 'J-exec', kind: 'execution-playwright-execute', storyId: 1001, runId: RUN_A, state, stage: 'Execute 2/3: Running the tests', createdAt: '2026-12-14T10:00:00.000Z', elapsedMs: 5000, error: null,
  logs: messages.map((message, n) => ({ at: `2026-12-14T10:00:0${n}.000Z`, level: 'info', message })), result: null, ...over,
});
const doneResults = (report: Record<string, unknown>) => resultsView({
  available: true, run: { status: 'completed', environment: 'devtest', startedAt: '2026-12-14T10:00:00.000Z', endedAt: '2026-12-14T10:02:00.000Z', durationMs: 120000, partial: false, partialReasons: [] },
  counts: { cases: { Passed: 1, Failed: 1, Blocked: 0, 'Not Verified': 0 }, expectedResults: { passed: 2, failed: 1, notVerified: 0 } },
  cases: [
    { caseId: 'TC-001', adoTestCaseId: 'not published', title: 'Case one', outcome: 'Passed', reasons: [], expectedResults: { passed: 2, failed: 0, notVerified: 0 } },
    { caseId: 'TC-002', adoTestCaseId: 'not published', title: 'Case two', outcome: 'Failed', reasons: ['Expected result TC-002.S1 failed.'], expectedResults: { passed: 0, failed: 1, notVerified: 0 } },
  ], report,
});
async function mockSavedStory(page: Page, view: () => unknown, extra: (page: Page) => Promise<void> = async () => undefined) {
  await page.route(new RegExp(`${BASE}$`), (r) => r.fulfill({ json: { storyId: 1001, runId: RUN_A, approvedCases: 2, stories: [{ executionId: ID, status: 'complete' }] } }));
  await page.route(new RegExp(`${BASE}/${ID}$`), (r) => r.fulfill({ json: story(true) }));
  await page.route(new RegExp(`${BASE}/${ID}/playwright$`), (r) => r.fulfill({ json: view() }));
  await page.route(new RegExp(`${BASE}/${ID}/playwright/results$`), (r) => r.fulfill({ json: resultsView() }));
  await extra(page);
}

test('a saved story shows Save Plan and one Execute that the backend keeps disabled; the old guided-agent Execute button and its log are gone', async ({ page }) => {
  let executeCalls = 0;
  await page.route(new RegExp(`${BASE}/${ID}/(execute|log)`), (r) => { executeCalls += 1; return r.fulfill({ status: 404, json: { error: 'gone' } }); });
  await mockSavedStory(page, () => pwView());
  await signIn(page);
  await openExecute(page);
  const panel = page.getByTestId('plan-panel');
  await expect(panel.getByTestId('plan-status')).toContainText('No plan has been saved');
  await expect(panel.getByTestId('save-plan')).toBeEnabled();
  await expect(panel.getByTestId('playwright-execute')).toBeDisabled();
  await expect(panel.getByTestId('execute-note')).toContainText('Save the plan first');
  await expect(page.getByTestId('run-execute')).toHaveCount(0);
  await expect(page.getByTestId('run-panel')).toHaveCount(0);
  await expect(page.getByTestId('run-log')).toHaveCount(0);
  await expect(page.getByRole('main').getByRole('button', { name: 'Execute', exact: true })).toHaveCount(1);
  expect(executeCalls, 'the old execute and log routes are never requested').toBe(0);
});

test('Save Plan sends only the (empty) instructions, shows the real planner console, ends in a saved and verified plan, and Execute stays disabled while the backend says it is not ready', async ({ page }) => {
  let phase: 'ready' | 'planning' | 'saved' = 'ready';
  let polls = 0;
  const bodies: unknown[] = [];
  const LINES = ['[Planner] Preparing execution inputs', '[Planner] Reading execution story', '[Planner] Mapping approved test cases', 'tool call: browser_snapshot', 'Refused by the gateway (browser_select_text, STEP-2): the text is part of a control (a button, link or field); nothing was selected', '[Planner] Validating the plan', '[Planner] Saving the plan', '[Planner] Plan saved successfully'];
  await mockSavedStory(page, () => (phase === 'ready' ? pwView() : phase === 'planning' ? pwView({ status: 'planning', busy: { operation: 'plan', startedAt: '2026-12-14T10:00:00.000Z' }, canSavePlan: false }) : pwView({ status: 'plan-saved', planSaved: true, planVerified: true, canSavePlan: false, planSha256: 'a'.repeat(64), planMarkdown: PLAN_TEXT })), async (p) => {
    await p.route(new RegExp(`${BASE}/${ID}/playwright/plan$`), (r) => { bodies.push(r.request().postDataJSON()); phase = 'planning'; return r.fulfill({ status: 202, json: planJob('running', LINES.slice(0, 2)) }); });
    await p.route('**/api/jobs/J-plan', (r) => { polls += 1; if (polls >= 3) phase = 'saved'; return r.fulfill({ json: polls < 3 ? planJob('running', LINES.slice(0, 4)) : planJob('completed', LINES) }); });
  });
  await signIn(page);
  await openExecute(page);
  await page.getByTestId('save-plan').click();
  const consoleBox = page.getByTestId('plan-console');
  await expect(consoleBox).toContainText('[Planner] Preparing execution inputs');
  await expect(page.getByTestId('save-plan')).toBeDisabled();
  await expect(page.getByTestId('playwright-execute')).toBeDisabled();
  await expect(page.getByTestId('plan-status')).toContainText('The plan is saved', { timeout: 20000 });
  await expect(page.getByTestId('plan-status')).toContainText('matches the execution story');
  await expect(consoleBox).toContainText('[Planner] Plan saved successfully');
  await expect(consoleBox).toContainText('tool call: browser_snapshot');
  await expect(consoleBox).toContainText('Refused by the gateway (browser_select_text, STEP-2): the text is part of a control');
  await expect(page.getByTestId('save-plan')).toBeDisabled();
  await expect(page.getByTestId('playwright-execute')).toBeDisabled();
  await page.getByTestId('plan-view').locator('summary').click();
  await expect(page.getByTestId('plan-view')).toContainText('Expected [TC-001.S2]: The registry list is shown');
  expect(bodies).toEqual([{ instructions: '' }]);
});

test('a failed planning job shows its cause, keeps Execute disabled and lets the person retry', async ({ page }) => {
  let phase: 'ready' | 'failed' = 'ready';
  await mockSavedStory(page, () => (phase === 'ready' ? pwView() : pwView({ status: 'plan-failed', lastError: { stage: 'Exploring the application', message: 'session: The planner session failed: the synthetic cause', at: '2026-12-14T10:00:09.000Z' } })), async (p) => {
    await p.route(new RegExp(`${BASE}/${ID}/playwright/plan$`), (r) => { phase = 'failed'; return r.fulfill({ status: 202, json: planJob('failed', ['[Planner] Preparing execution inputs', '[Planner] Planning failed: session: The planner session failed: the synthetic cause'], 'session: The planner session failed: the synthetic cause') }); });
    await p.route('**/api/jobs/J-plan', (r) => r.fulfill({ json: planJob('failed', ['[Planner] Preparing execution inputs', '[Planner] Planning failed: session: The planner session failed: the synthetic cause'], 'session: The planner session failed: the synthetic cause') }));
  });
  await signIn(page);
  await openExecute(page);
  await page.getByTestId('save-plan').click();
  await expect(page.getByTestId('plan-error')).toContainText('the synthetic cause');
  await expect(page.getByTestId('plan-console')).toContainText('[Planner] Planning failed');
  await expect(page.getByTestId('plan-status')).toContainText('Planning failed. No plan was saved.');
  await expect(page.getByTestId('playwright-execute')).toBeDisabled();
  await expect(page.getByTestId('save-plan')).toBeEnabled();
  await expect(page.getByTestId('plan-view')).toHaveCount(0);
});

test('a stale plan asks for a new plan, and an interrupted or blocked operation is explained', async ({ page }) => {
  let view: Record<string, unknown> = pwView({ status: 'plan-saved', planSaved: true, planVerified: false, stale: true, canSavePlan: true, planMarkdown: null });
  await mockSavedStory(page, () => view);
  await signIn(page);
  await openExecute(page);
  await expect(page.getByTestId('plan-stale')).toContainText('save a new plan');
  await expect(page.getByTestId('save-plan')).toBeEnabled();
  await expect(page.getByTestId('playwright-execute')).toBeDisabled();
  view = pwView({ status: 'planning', canSavePlan: true, busy: { operation: 'plan', startedAt: '2026-12-14T10:00:00.000Z' }, recovery: { state: 'will-recover', reason: 'An earlier planning attempt was interrupted. Saving the plan again recovers it.' } });
  await page.reload();
  await openExecute(page);
  await expect(page.getByTestId('plan-recovery')).toContainText('Saving the plan again recovers it');
  view = pwView({ status: 'planning', canSavePlan: false, busy: { operation: 'plan', startedAt: '2026-12-14T10:00:00.000Z' }, recovery: { state: 'blocked', reason: 'The operation belongs to another running process and is not abandoned from here.' } });
  await page.reload();
  await openExecute(page);
  await expect(page.getByTestId('plan-recovery')).toContainText('another running process');
  await expect(page.getByTestId('save-plan')).toBeDisabled();
});

test('damaged plan files are reported and Execute stays disabled', async ({ page }) => {
  await mockSavedStory(page, () => pwView({ status: 'plan-saved', planSaved: true, planVerified: false, canSavePlan: true, problems: ['plan.md does not match the saved plan hash.'] }));
  await signIn(page);
  await openExecute(page);
  await expect(page.getByTestId('plan-problems')).toContainText('plan.md does not match the saved plan hash.');
  await expect(page.getByTestId('playwright-execute')).toBeDisabled();
  await expect(page.getByTestId('plan-view')).toHaveCount(0);
});

// ---------------------------------------------------------------------------------------------------------------- Execute (generate, run, report)

const readyView = () => pwView({ status: 'plan-saved', planSaved: true, planVerified: true, canSavePlan: true, planSha256: 'a'.repeat(64), planMarkdown: PLAN_TEXT, planCounts: { cases: 2, planned: 1, skipped: 1 }, executeReady: true, executeNote: null });

test('Execute is enabled only when the backend says it is ready, asks for a typed name and sends only that name; the console, case outcomes and report links come from the backend', async ({ page }) => {
  let phase: 'ready' | 'running' | 'done' = 'ready';
  let polls = 0;
  const bodies: unknown[] = [];
  const LINES = ['[Execute] Step 1 of 3: Generating tests', '[Execute] Step 2 of 3: Running the tests', 'tool call: browser_snapshot', '[Execute] Step 3 of 3: Making the report', '[Execute] Finished'];
  await mockSavedStory(page, () => (phase === 'running' ? pwView({ status: 'running', busy: { operation: 'run', startedAt: '2026-12-14T10:00:00.000Z' }, canSavePlan: false, planSaved: true }) : readyView()), async (p) => {
    await p.route(new RegExp(`${BASE}/${ID}/playwright/results$`), (r) => r.fulfill({ json: phase === 'done' ? doneResults({ state: 'fresh', reason: null, resultsSha256: 'b'.repeat(64) }) : resultsView() }));
    await p.route(new RegExp(`${BASE}/${ID}/playwright/execute$`), (r) => { bodies.push(r.request().postDataJSON()); phase = 'running'; return r.fulfill({ status: 202, json: execJobView('running', LINES.slice(0, 1)) }); });
    await p.route('**/api/jobs/J-exec', (r) => { polls += 1; if (polls >= 3) phase = 'done'; return r.fulfill({ json: polls < 3 ? execJobView('running', LINES.slice(0, 3)) : execJobView('completed', LINES, { stage: 'Done', result: { executionId: ID, status: 'completed', phase: 'report', report: { state: 'generated', message: null, basis: 'this-run' } } }) }); });
  });
  await signIn(page);
  await openExecute(page);
  const exec = page.getByTestId('playwright-execute');
  await expect(exec).toBeEnabled();
  await expect(page.getByRole('main').getByRole('button', { name: 'Execute', exact: true })).toHaveCount(1);
  const counts = page.getByTestId('plan-counts');
  await expect(counts).toContainText('2Cases in story');
  await expect(counts).toContainText('1Planned');
  await expect(counts).toContainText('1Skipped or unresolved');
  await exec.click();
  await expect(page.getByTestId('execute-confirm-box')).toBeVisible();
  await expect(page.getByTestId('execute-confirm')).toBeDisabled();
  await page.getByTestId('execute-name').fill('  Synthetic Tester ');
  await page.getByTestId('execute-confirm').click();
  await expect(page.getByTestId('execute-console')).toContainText('[Execute] Step 1 of 3: Generating tests');
  await expect(exec).toBeDisabled();
  await expect(page.getByTestId('execute-cancel')).toBeVisible();
  await expect(page.getByTestId('execute-status')).toContainText('The execution finished', { timeout: 20000 });
  await expect(page.getByTestId('execute-console')).toContainText('[Execute] Finished');
  await expect(page.getByTestId('execute-console')).toContainText('tool call: browser_snapshot');
  // the results are not shown on Execute any more: a button leads to the Results tab
  await expect(page.getByTestId('pw-results')).toHaveCount(0);
  await page.getByTestId('view-results').click();
  await expect(page.getByTestId('pw-results')).toBeVisible();
  await expect(page.getByTestId('case-outcome-TC-001')).toContainText('Passed');
  await expect(page.getByTestId('case-outcome-TC-002')).toContainText('Failed');
  await expect(page.getByTestId('case-outcome-TC-002')).toContainText('Expected result TC-002.S1 failed.');
  await expect(page.getByTestId('results-counts')).toContainText('Passed');
  await expect(page.getByTestId('report-html')).toHaveAttribute('href', new RegExp(`${BASE}/${ID}/playwright-report\\.html\\?project=sm1$`));
  await expect(page.getByTestId('report-pdf')).toHaveAttribute('href', new RegExp(`${BASE}/${ID}/playwright-report\\.pdf\\?project=sm1$`));
  await expect(page.getByTestId('generate-report')).toHaveCount(0);
  expect(bodies).toEqual([{ typedName: 'Synthetic Tester' }]);
});

test('Cancel in the confirmation sends nothing', async ({ page }) => {
  let calls = 0;
  await mockSavedStory(page, readyView, async (p) => { await p.route(new RegExp(`${BASE}/${ID}/playwright/execute$`), (r) => { calls += 1; return r.fulfill({ status: 500, json: {} }); }); });
  await signIn(page);
  await openExecute(page);
  await page.getByTestId('playwright-execute').click();
  await page.getByTestId('execute-name').fill('x');
  await page.getByTestId('execute-confirm-cancel').click();
  await expect(page.getByTestId('execute-confirm-box')).toHaveCount(0);
  await expect(page.getByTestId('playwright-execute')).toBeEnabled();
  expect(calls).toBe(0);
});

test('a refused Execute shows the backend reason and starts no job', async ({ page }) => {
  await mockSavedStory(page, readyView, async (p) => { await p.route(new RegExp(`${BASE}/${ID}/playwright/execute$`), (r) => r.fulfill({ status: 409, json: { error: 'Automated sign-in is required and is not configured.' } })); });
  await signIn(page);
  await openExecute(page);
  await page.getByTestId('playwright-execute').click();
  await page.getByTestId('execute-name').fill('Synthetic Tester');
  await page.getByTestId('execute-confirm').click();
  await expect(page.getByRole('main')).toContainText('Automated sign-in is required');
  await expect(page.getByTestId('execute-progress')).toHaveCount(0);
});

test('when the report failed the results stay and Generate report makes it again without running a test', async ({ page }) => {
  let reportCalls = 0;
  let executeCalls = 0;
  let fresh = false;
  await mockSavedStory(page, readyView, async (p) => {
    await p.route(new RegExp(`${BASE}/${ID}/playwright/results$`), (r) => r.fulfill({ json: doneResults(fresh ? { state: 'fresh', reason: null, resultsSha256: 'b'.repeat(64) } : { state: 'none', reason: null, resultsSha256: null }) }));
    await p.route(new RegExp(`${BASE}/${ID}/playwright/report$`), (r) => { reportCalls += 1; fresh = true; return r.fulfill({ json: { state: 'fresh', reason: null, resultsSha256: 'b'.repeat(64) } }); });
    await p.route(new RegExp(`${BASE}/${ID}/playwright/execute$`), (r) => { executeCalls += 1; return r.fulfill({ status: 500, json: {} }); });
  });
  await signIn(page);
  await openExecute(page);
  await expect(page.getByTestId('pw-results')).toHaveCount(0);
  await openResults(page);
  await expect(page.getByTestId('case-outcome-TC-001')).toContainText('Passed');
  await expect(page.getByTestId('report-note')).toContainText('No report has been generated yet');
  await expect(page.getByTestId('report-html')).toHaveCount(0);
  await page.getByTestId('generate-report').click();
  await expect(page.getByTestId('report-html')).toBeVisible();
  await expect(page.getByTestId('report-pdf')).toBeVisible();
  expect(reportCalls).toBe(1);
  expect(executeCalls).toBe(0);
});

test('a cancelled execution says the results are partial and still offers the report', async ({ page }) => {
  await mockSavedStory(page, readyView, async (p) => {
    await p.route(new RegExp(`${BASE}/${ID}/playwright/results$`), (r) => r.fulfill({ json: { ...doneResults({ state: 'fresh', reason: null, resultsSha256: 'b'.repeat(64) }), run: { status: 'cancelled', environment: 'devtest', startedAt: '2026-12-14T10:00:00.000Z', endedAt: '2026-12-14T10:01:00.000Z', durationMs: 60000, partial: true, partialReasons: [] } } }));
  });
  await signIn(page);
  await openExecute(page);
  await openResults(page);
  await expect(page.getByTestId('results-cancelled')).toContainText('partial');
  await expect(page.getByTestId('report-html')).toBeVisible();
});

test('a failed execution shows its cause and keeps the report warning when only the report failed', async ({ page }) => {
  let phase: 'ready' | 'done' = 'ready';
  await mockSavedStory(page, readyView, async (p) => {
    await p.route(new RegExp(`${BASE}/${ID}/playwright/execute$`), (r) => { phase = 'done'; return r.fulfill({ status: 202, json: execJobView('completed', ['[Execute] Step 3 of 3: Making the report'], { result: { executionId: ID, status: 'completed', phase: 'report', report: { state: 'failed', message: 'the synthetic renderer failed', basis: 'this-run' } } }) }); });
    await p.route('**/api/jobs/J-exec', (r) => r.fulfill({ json: execJobView('completed', ['[Execute] Step 3 of 3: Making the report'], { result: { executionId: ID, status: 'completed', phase: 'report', report: { state: 'failed', message: 'the synthetic renderer failed', basis: 'this-run' } } }) }));
    await p.route(new RegExp(`${BASE}/${ID}/playwright/results$`), (r) => r.fulfill({ json: phase === 'done' ? doneResults({ state: 'none', reason: null, resultsSha256: null }) : resultsView() }));
  });
  await signIn(page);
  await openExecute(page);
  await page.getByTestId('playwright-execute').click();
  await page.getByTestId('execute-name').fill('Synthetic Tester');
  await page.getByTestId('execute-confirm').click();
  await expect(page.getByTestId('execute-report-warning')).toContainText('the synthetic renderer failed');
  await expect(page.getByTestId('execute-report-warning')).toContainText('no test is run again');
  await page.getByTestId('view-results').click();
  await expect(page.getByTestId('generate-report')).toBeVisible();
  await expect(page.getByTestId('case-outcome-TC-002')).toContainText('Failed');
});

// ---------------------------------------------------------------------------------------------------------------- Replacing a plan

test('Save Plan stays available for a valid plan, results of an earlier plan offer no report, and a failed new plan says the earlier plan is kept', async ({ page }) => {
  let view = readyView();
  await mockSavedStory(page, () => view, async (p) => {
    await p.route(new RegExp(`${BASE}/${ID}/playwright/results$`), (r) => r.fulfill({ json: { ...doneResults({ state: 'stale', reason: 'These results are for an earlier plan; no report is offered for them. Run Execute for the current plan.', resultsSha256: 'b'.repeat(64) }), forCurrentPlan: false, problem: 'These results are for an earlier plan. Run Execute again for the current plan.' } }));
  });
  await signIn(page);
  await openExecute(page);
  await expect(page.getByTestId('save-plan')).toBeEnabled();
  await expect(page.getByTestId('playwright-execute')).toBeEnabled();
  await openResults(page);
  await expect(page.getByTestId('results-problem')).toContainText('earlier plan');
  await expect(page.getByTestId('case-outcome-TC-001')).toContainText('Passed');
  await expect(page.getByTestId('report-earlier')).toContainText('earlier plan');
  await expect(page.getByTestId('report-html')).toHaveCount(0);
  await expect(page.getByTestId('report-pdf')).toHaveCount(0);
  await expect(page.getByTestId('generate-report')).toHaveCount(0);
  view = pwView({ status: 'generated', planSaved: true, planVerified: true, canSavePlan: true, testsGenerated: true, planSha256: 'a'.repeat(64), planMarkdown: PLAN_TEXT, executeReady: true, executeNote: null, lastError: { stage: 'Exploring the application', message: 'session: the synthetic cause', at: '2026-12-14T10:00:09.000Z' } });
  await page.reload();
  await openExecute(page);
  await expect(page.getByTestId('replan-error')).toContainText('the synthetic cause');
  await expect(page.getByTestId('replan-error')).toContainText('The earlier plan and its tests are kept');
  await expect(page.getByTestId('playwright-execute')).toBeEnabled();
});

test('plan.md can be edited: the warning is shown, only the text and the revision are sent, and a refusal stays visible', async ({ page }) => {
  let text = '# Plan\n\nExpected [TC-001.S2]: The registry list is shown\n';
  let revision = 4;
  const puts: unknown[] = [];
  let refuse = true;
  await mockSavedStory(page, () => pwView({ status: 'plan-saved', revision, planSaved: true, planVerified: true, executeReady: true, planMarkdown: text }), async (p) => {
    await p.route(new RegExp(`${BASE}/${ID}/playwright/plan$`), (r) => {
      if (r.request().method() !== 'PUT') return r.fallback();
      puts.push(r.request().postDataJSON());
      if (refuse) { refuse = false; return r.fulfill({ status: 400, json: { error: 'The plan must describe exactly the approved cases; missing: TC-002.' } }); }
      text = (puts[puts.length - 1] as { markdown: string }).markdown; revision += 1;
      return r.fulfill({ json: { revision } });
    });
  });
  await signIn(page);
  await openExecute(page);
  await page.getByTestId('plan-view').locator('summary').click();
  await page.getByTestId('plan-edit').click();
  await expect(page.getByTestId('plan-editor')).toContainText('Saving changes the plan. The tests are generated again on the next Execute.');
  await expect(page.getByTestId('plan-edit-save')).toBeDisabled(); // unchanged text
  const box = page.getByRole('textbox', { name: 'plan.md' });
  await box.fill(text + '\nA note.\n');
  await page.getByTestId('plan-edit-save').click();
  await expect(page.getByRole('main')).toContainText('missing: TC-002');
  await expect(page.getByTestId('plan-editor')).toBeVisible(); // the edit is kept after a refusal
  await page.getByTestId('plan-edit-save').click();
  await expect(page.getByTestId('plan-editor')).toHaveCount(0);
  await expect(page.getByTestId('plan-view')).toContainText('A note.');
  expect(puts).toEqual([{ markdown: '# Plan\n\nExpected [TC-001.S2]: The registry list is shown\n\nA note.\n', expectedRevision: 4 }, { markdown: '# Plan\n\nExpected [TC-001.S2]: The registry list is shown\n\nA note.\n', expectedRevision: 4 }]);
});

const FEATURE_TEXT = '@TC-001 @TC-002\nFeature: Registry\n\n  @TC-001\n  Scenario: Open the registry\n    # test case: TC-001; ADO test case ID: 205068\n    Given the registry is available\n    When the user opens the registry\n    # expected-result: TC-001.S2\n    Then the registry list is shown\n';
const featureStory = () => ({
  ...story(true),
  features: [
    {
      file: 'registry', name: 'Registry', description: 'Registry checks.',
      scenarios: [{ case_id: 'TC-001', title: 'Open the registry', status: 'covered', reason: null, given: ['the registry is available'], when: ['the user opens the registry'], then: [{ text: 'the registry list is shown', expected_result_ids: ['TC-001.S2'] }] }],
    },
    {
      file: 'observability', name: 'Observability', description: 'Logging of updates.',
      scenarios: [{ case_id: 'TC-002', title: 'Log updates', status: 'unresolved', reason: 'The logging tool is not reachable.', given: [], when: [], then: [] }],
    },
  ],
});
const featureData = (file: string) => (file === 'registry'
  ? { schemaVersion: 'gatekeeper-feature-test-data/1.0', feature: { file: 'registry.feature', name: 'Registry' },
    scenarios: [{ scenario: 'Open the registry', testCaseId: 'TC-001', adoTestCaseId: 205068, expectedResultIds: ['TC-001.S2'], scenarioStatus: 'covered', ready: true, unavailable: [], data: [{ name: 'Visit ID', kind: 'identifier', status: 'supplied', value: 'MRN: SEED-1 Visit ID: 975179093' }] }] }
  : { schemaVersion: 'gatekeeper-feature-test-data/1.0', feature: { file: 'observability.feature', name: 'Observability' },
    scenarios: [{ scenario: 'Log updates', testCaseId: 'TC-002', adoTestCaseId: null, expectedResultIds: ['TC-002.S1'], scenarioStatus: 'unresolved', ready: false, unavailable: ['Login password'], data: [{ name: 'Login password', kind: 'credential', status: 'withheld', value: null }] }] });

async function mockFeatures(page: Page, requested: string[]) {
  await mockSavedStory(page, () => pwView(), async (p) => {
    await p.route(new RegExp(`${BASE}/${ID}$`), (r) => r.fulfill({ json: featureStory() }));
    await p.route(new RegExp(`${BASE}/${ID}/features/(registry|observability)\\.feature$`), (r) => { requested.push(`${r.request().method()} feature ${/features\/(\w+)\.feature/.exec(r.request().url())![1]}`); return r.fulfill({ contentType: 'text/plain', body: FEATURE_TEXT }); });
    await p.route(new RegExp(`${BASE}/${ID}/features/test-data/(registry|observability)\\.json$`), (r) => { const file = /test-data\/(\w+)\.json/.exec(r.request().url())![1]; requested.push(`${r.request().method()} data ${file}`); return r.fulfill({ json: featureData(file) }); });
  });
}

test('feature files are one compact row each with counts and coverage, collapsed by default, and nothing is fetched until a row is opened', async ({ page }) => {
  const requested: string[] = [];
  await mockFeatures(page, requested);
  await signIn(page);
  await openExecute(page);
  const box = page.getByTestId('feature-files');
  await expect(box).toContainText('Feature files (Gherkin)');
  await expect(box).toContainText('2 features · 2 scenarios, one per approved test case');
  await expect(box).toContainText('Read-only');
  const table = page.getByTestId('feature-table');
  await expect(table.getByRole('columnheader')).toHaveText(['', 'Feature', 'File', 'Scenarios', 'Test cases', 'Coverage']);
  const reg = page.getByTestId('feature-row-registry');
  await expect(reg).toContainText('Registry');
  await expect(reg).toContainText('registry.feature');
  await expect(reg.getByRole('cell').nth(3)).toHaveText('1');
  await expect(reg.getByRole('cell').nth(4)).toHaveText('1');
  await expect(reg).toContainText('1 covered');
  await expect(reg).not.toContainText('unresolved');
  const obs = page.getByTestId('feature-row-observability');
  await expect(obs).toContainText('1 unresolved');
  await expect(obs).not.toContainText('covered');
  // collapsed: no detail, accessible state, nothing fetched
  await expect(page.getByTestId('feature-toggle-registry')).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByTestId('feature-registry')).toHaveCount(0);
  await expect(page.getByTestId('feature-observability')).toHaveCount(0);
  expect(requested).toEqual([]);
  // the ZIP link stays at the top, on the existing route
  await expect(page.getByTestId('feature-zip')).toHaveAttribute('href', `${BASE}/${ID}/features.zip?project=sm1`);
});

test('a feature row expands and collapses on its own, shows its scenarios with ADO IDs fetched on expand, the Gherkin and the data mapping, and downloads from the existing routes', async ({ page }) => {
  const requested: string[] = [];
  await mockFeatures(page, requested);
  await signIn(page);
  await openExecute(page);
  const toggle = page.getByTestId('feature-toggle-registry');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  const detail = page.getByTestId('feature-registry');
  await expect(detail).toBeVisible();
  await expect(detail).toContainText('Registry checks.');
  // the ADO ID comes from the mapping, fetched once on expand; the other feature is untouched
  const scenario = detail.getByTestId('feature-scenario-TC-001');
  await expect(scenario).toContainText('TC-001 · ADO 205068 · Open the registry');
  await expect(scenario).toContainText('covered');
  await expect(scenario).toContainText('expected results TC-001.S2');
  expect(requested).toEqual(['GET data registry']);
  await expect(page.getByTestId('feature-observability')).toHaveCount(0);
  await expect(page.getByTestId('feature-toggle-observability')).toHaveAttribute('aria-expanded', 'false');
  // downloads point at the existing read-only routes
  await expect(page.getByTestId('feature-download-registry')).toHaveAttribute('href', `${BASE}/${ID}/features/registry.feature?project=sm1`);
  await expect(page.getByTestId('feature-data-download-registry')).toHaveAttribute('href', `${BASE}/${ID}/features/test-data/registry.json?project=sm1`);
  // the existing collapsible sections: Gherkin is fetched when opened, the mapping reuses the data already loaded
  await detail.locator('summary', { hasText: 'Gherkin' }).click();
  await expect(detail.locator('pre')).toContainText('Feature: Registry');
  await expect(detail.locator('pre')).toContainText('# expected-result: TC-001.S2');
  await detail.locator('summary', { hasText: 'Test data mapping' }).click();
  await expect(detail.locator('table')).toContainText('Visit ID');
  await expect(detail.locator('table')).toContainText('supplied');
  expect(requested.sort()).toEqual(['GET data registry', 'GET feature registry']);
  // collapsing hides it again; reopening does not fetch the mapping a second time
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(detail).toHaveCount(0);
  await toggle.click();
  await expect(page.getByTestId('feature-scenario-TC-001')).toContainText('ADO 205068');
  expect(requested.filter((r) => r === 'GET data registry')).toHaveLength(1);
});

test('Expand all and Collapse all open and close every feature; an unresolved scenario shows its reason and no ADO ID', async ({ page }) => {
  const requested: string[] = [];
  await mockFeatures(page, requested);
  await signIn(page);
  await openExecute(page);
  await page.getByTestId('feature-expand-all').click();
  for (const file of ['registry', 'observability']) {
    await expect(page.getByTestId(`feature-toggle-${file}`)).toHaveAttribute('aria-expanded', 'true');
    await expect(page.getByTestId(`feature-${file}`)).toBeVisible();
  }
  const unresolved = page.getByTestId('feature-scenario-TC-002');
  await expect(unresolved).toContainText('TC-002 · ADO not published · Log updates');
  await expect(unresolved).toContainText('unresolved');
  await expect(unresolved).toContainText('The logging tool is not reachable.');
  await expect(unresolved).not.toContainText('expected results');
  expect(requested.sort()).toEqual(['GET data observability', 'GET data registry']);
  await page.getByTestId('feature-collapse-all').click();
  for (const file of ['registry', 'observability']) {
    await expect(page.getByTestId(`feature-toggle-${file}`)).toHaveAttribute('aria-expanded', 'false');
    await expect(page.getByTestId(`feature-${file}`)).toHaveCount(0);
  }
});

test('the feature section is read-only and never shows a supplied value; a failed mapping fetch is shown on the row', async ({ page }) => {
  const requested: string[] = [];
  await mockFeatures(page, requested);
  await signIn(page);
  await openExecute(page);
  await page.getByTestId('feature-expand-all').click();
  const box = page.getByTestId('feature-files');
  for (const d of await box.locator('summary', { hasText: 'Test data mapping' }).all()) await d.click();
  await expect(box).toContainText('Login password (credential)');
  await expect(box).toContainText('withheld');
  await expect(box).not.toContainText('975179093');
  await expect(box).not.toContainText('MRN: SEED-1');
  await expect(box.locator('textarea, input, [contenteditable]')).toHaveCount(0);
  await expect(box.getByRole('button', { name: /save|edit|delete/i })).toHaveCount(0);
});

test('when the mapping cannot be loaded the row says the ADO IDs are not available and keeps working', async ({ page }) => {
  await mockSavedStory(page, () => pwView(), async (p) => {
    await p.route(new RegExp(`${BASE}/${ID}$`), (r) => r.fulfill({ json: featureStory() }));
    await p.route(new RegExp(`${BASE}/${ID}/features/test-data/registry\\.json$`), (r) => r.fulfill({ status: 404, json: { error: 'No such feature test-data file.' } }));
  });
  await signIn(page);
  await openExecute(page);
  await page.getByTestId('feature-toggle-registry').click();
  const detail = page.getByTestId('feature-registry');
  await expect(detail).toContainText('The ADO test case IDs could not be loaded');
  await expect(detail.getByTestId('feature-scenario-TC-001')).toContainText('ADO not available');
  await expect(page.getByTestId('feature-download-registry')).toBeVisible();
});

test('a story without Gherkin features says so and offers no download', async ({ page }) => {
  await mockSavedStory(page, () => pwView());
  await signIn(page);
  await openExecute(page);
  await expect(page.getByTestId('feature-files-none')).toContainText('no Gherkin feature files');
  await expect(page.getByTestId('feature-files')).toHaveCount(0);
  await expect(page.getByTestId('feature-zip')).toHaveCount(0);
});

test('the section "Tell in your words how to run the test" sends the typed text exactly as written with Save Plan, and shows the plan\'s own text again', async ({ page }) => {
  const TEXT = 'Go to the queue, search visit ID 975179093, open "Supporting evidence" by double clicking one.\nThen click Adjust highlight and change the highlight.';
  const bodies: unknown[] = [];
  let saved = false;
  await mockSavedStory(page, () => (saved ? pwView({ status: 'plan-saved', instructions: TEXT }) : pwView()), async (p) => {
    await p.route(new RegExp(`${BASE}/${ID}/playwright/plan$`), (r) => { bodies.push(r.request().postDataJSON()); saved = true; return r.fulfill({ status: 202, json: planJob('completed', ['[Planner] Plan saved successfully']) }); });
    await p.route('**/api/jobs/J-plan', (r) => r.fulfill({ json: planJob('completed', ['[Planner] Plan saved successfully']) }));
  });
  await signIn(page);
  await openExecute(page);
  const box = page.getByTestId('explicit-instructions');
  await expect(page.getByTestId('explicit-instructions-section')).toContainText('Tell in your words how to run the test');
  await expect(box).toHaveValue('');
  expect(await box.getAttribute('maxlength'), 'there is no length limit').toBeNull();
  await box.fill(TEXT);
  await page.getByTestId('save-plan').click();
  await expect.poll(() => bodies.length).toBe(1);
  expect(bodies[0]).toEqual({ instructions: TEXT });
  await page.reload();
  await openExecute(page);
  await expect(page.getByTestId('explicit-instructions')).toHaveValue(TEXT);
});

test('Heal and run again is offered only when the backend says tests failed, explains itself, asks for the same typed name and sends only that name', async ({ page }) => {
  const bodies: unknown[] = [];
  let healCalls = 0;
  let offered = true;
  await mockSavedStory(page, () => readyView(), async (p) => {
    await p.route(new RegExp(`${BASE}/${ID}/playwright/heal$`), (r) => {
      if (r.request().method() === 'GET') return r.fulfill({ json: offered ? { enabled: true, visible: true, available: true, reason: null, failed: [{ caseId: 'TC-001', title: 'TC-001 | ADO 1 | t', file: 'a.spec.ts' }, { caseId: 'TC-004', title: 'TC-004 | ADO 2 | t', file: 'a.spec.ts' }] } : { enabled: true, visible: true, available: false, reason: 'No test failed in the last run.', failed: [] } });
      healCalls += 1; bodies.push(r.request().postDataJSON());
      return r.fulfill({ status: 202, json: execJobView('running', ['[Healer] Repairing 2 failed test(s) with the Healer agent']) });
    });
    await p.route('**/api/jobs/J-exec', (r) => r.fulfill({ json: execJobView('running', ['[Healer] Repairing 2 failed test(s) with the Healer agent']) }));
  });
  await signIn(page);
  await openExecute(page);
  const heal = page.getByTestId('playwright-heal');
  await expect(heal).toBeVisible();
  await expect(heal).toHaveText('Heal and Execute');
  await heal.click();
  await expect(page.getByTestId('execute-confirm-box')).toBeVisible();
  await expect(page.getByTestId('heal-confirm-text')).toContainText('2 failed test(s) (TC-001, TC-004)');
  await expect(page.getByTestId('execute-confirm')).toBeDisabled();
  await page.getByTestId('execute-name').fill(' Synthetic Tester ');
  await page.getByTestId('execute-confirm').click();
  await expect(page.getByTestId('execute-console')).toContainText('[Healer] Repairing 2 failed test(s)');
  expect(bodies).toEqual([{ typedName: 'Synthetic Tester' }]);
  expect(healCalls).toBe(1);
});

test('Heal and Execute is shown disabled with the reason when tests and results exist but nothing failed, and is hidden when they do not exist', async ({ page }) => {
  await mockSavedStory(page, () => readyView(), async (p) => {
    await p.route(new RegExp(`${BASE}/${ID}/playwright/heal$`), (r) => r.fulfill({ json: { enabled: true, visible: true, available: false, reason: 'No test failed in the last run.', failed: [] } }));
  });
  await signIn(page);
  await openExecute(page);
  await expect(page.getByTestId('playwright-execute')).toBeVisible();
  await expect(page.getByTestId('playwright-heal')).toBeDisabled();
  await expect(page.getByTestId('heal-note')).toContainText('No test failed in the last run.');
});

test('Heal and Execute is hidden when there are no generated tests or results', async ({ page }) => {
  await mockSavedStory(page, () => readyView(), async (p) => {
    await p.route(new RegExp(`${BASE}/${ID}/playwright/heal$`), (r) => r.fulfill({ json: { enabled: true, visible: false, available: false, reason: 'Run the tests first: there are no results for the current plan.', failed: [] } }));
  });
  await signIn(page);
  await openExecute(page);
  await expect(page.getByTestId('playwright-execute')).toBeVisible();
  await expect(page.getByTestId('playwright-heal')).toHaveCount(0);
});
