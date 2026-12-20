import { expect, test, type Page, type Route } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

// Generate, test resources, pipeline states and Results (GateKeeper V2 visual design, 2026-12-12). Runs against the
// synthetic fixture server. Azure DevOps Wiki and suite reads, and stored execution results, do not exist in the offline
// fixture, so the tests that need them answer those few routes in the browser with synthetic data; the backend behaviour of
// the same routes is covered by src/gatekeeper/core/__tests__/storyResourcesV2.test.ts.
const TOKEN = 'e2e-session-token-0123456789abcdefghijklmnop';
const RUN_A = '20260101T000000Z-aaaaaa';
const SHOTS = path.join(process.cwd(), 'test-results', 'ui2-screens');
test.describe.configure({ mode: 'serial' });

async function signIn(page: Page) {
  await page.goto(`/auth?token=${TOKEN}`);
  await expect(page.getByRole('heading', { name: 'New test plan' })).toBeVisible();
}
const nav = (page: Page, name: string) => page.getByRole('navigation', { name: 'Workflow' }).getByRole('button', { name, exact: true }).click();
const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
const shot = async (page: Page, name: string) => { mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: true }); };
const checkStory = async (page: Page, story: string) => {
  await page.getByLabel('Story URL or ID').fill(story);
  await page.getByLabel('Story URL or ID').press('Enter');
  await expect(page.getByTestId('story-check')).toContainText(`#${story}`);
};

/** An in-browser stand-in for one story's resource store and the read-only Azure DevOps previews (synthetic data). */
function mockStoryResources(page: Page, story: number) {
  const rows: Array<Record<string, unknown>> = [];
  let next = 1;
  const view = () => ({ storyId: story, notice: 'synthetic', resources: rows });
  const add = (type: string, name: string, detail: Record<string, unknown>) => {
    rows.push({ id: `TMP-${String(next++).padStart(4, '0')}`, name, type, revision: 1, status: 'accepted', submittedBy: 'qa', submittedAt: '2026-12-12T10:00:00.000Z', reviewedBy: 'qa', reviewedAt: '2026-12-12T10:00:00.000Z', integrity: 'ok', detail, warnings: [] });
  };
  const posted: Array<{ url: string; body: any }> = [];
  void page.route(new RegExp(`/api/stories/${story}/run-only-resources(/.*)?$`), async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const body = req.postDataJSON?.() ?? null;
    if (req.method() !== 'GET') posted.push({ url: url.pathname, body });
    if (req.method() === 'GET') return json(route, view());
    if (url.pathname.endsWith('/wiki/preview')) {
      return json(route, { storable: true, problems: [], document: { name: 'Patient setup', format: 'markdown' }, source: { wikiName: 'Example.wiki', pagePath: '/Guides/Patient setup', pageId: 12, version: 'rev-1' }, notes: ['Child pages were not retrieved.'], text: 'Create a synthetic member with an open care gap, for example member 45012378.', chars: 78, previewSha256: 'a'.repeat(64) });
    }
    const m = /\/(TMP-\d{4})\/(accept|reject|retire)$/.exec(url.pathname);
    if (m) { const r = rows.find((x) => x.id === m[1])!; r.status = m[2] === 'accept' ? 'accepted' : m[2] === 'reject' ? 'rejected' : 'retired'; r.reviewedBy = 'qa'; return json(route, view()); }
    if (body?.type === 'wiki') add('wiki', 'Patient setup', { wikiName: 'Example.wiki', pagePath: '/Guides/Patient setup', pageId: 12, retrievedAt: '2026-12-12T10:00:00.000Z', text: 'Create a synthetic member with an open care gap, for example member 45012378.' });
    else if (body?.type === 'ado-suite') add('ado-suite', body.title ?? 'Registry regression', { planId: 50, planName: 'Example Test Plan', suiteId: 503, suiteName: 'Registry', suitePath: 'Example Test Plan > Registry', caseIds: body.caseIds, retrievedAt: '2026-12-12T10:00:00.000Z' });
    else if (body?.type === 'instruction') add('instruction', body.title, { body: body.body });
    return json(route, view(), 201);
  });
  const discovered: any[] = [];
  void page.route('**/api/library/suites/discover', (route) => { discovered.push(route.request().postDataJSON()); return route.request().postDataJSON().suite === 504 ? json(route, {
    source: { planId: 50, planName: 'Example Test Plan', suiteId: 504, suiteName: 'Big suite', suitePath: 'Example Test Plan > Big suite', suiteType: 'staticTestSuite' }, members: 12, described: 12, incomplete: null,
    cases: Array.from({ length: 12 }, (_, i) => ({ testCaseId: 620001 + i, revision: 1, title: `Big case ${i + 1}`, titleWithheld: null, state: 'Ready', eligible: true, reason: null })),
  }) : json(route, {
    source: { planId: 50, planName: 'Example Test Plan', suiteId: 503, suiteName: 'Registry', suitePath: 'Example Test Plan > Registry', suiteType: 'staticTestSuite' }, members: 3, described: 3, incomplete: null,
    cases: [
      { testCaseId: 610101, revision: 3, title: 'Open the registry', titleWithheld: null, state: 'Ready', eligible: true, reason: null },
      { testCaseId: 610102, revision: 2, title: 'Filter members by gap', titleWithheld: null, state: 'Ready', eligible: true, reason: null },
      { testCaseId: 610103, revision: 1, title: 'Uses shared steps', titleWithheld: null, state: 'Ready', eligible: true, reason: null },
    ],
  }); });
  const retrieved: number[][] = [];
  void page.route('**/api/library/suites/retrieve', (route) => {
    const ids: number[] = route.request().postDataJSON().caseIds;
    retrieved.push(ids);
    const incomplete = ids.includes(610103);
    return json(route, {
      storable: !incomplete, problems: incomplete ? [{ testCaseId: 610103, kind: 'incomplete', message: 'It uses shared steps, which are not retrieved.' }] : [],
      source: { planId: 50, planName: 'Example Test Plan', suiteId: 503, suiteName: 'Registry', suitePath: 'Example Test Plan > Registry', suiteType: 'staticTestSuite' },
      retrievalSha256: incomplete ? null : 'b'.repeat(64), chars: 300,
      cases: ids.map((id) => ({ testCaseId: id, revision: 1, title: `Case ${id}`, steps: 2, notes: [], complete: id !== 610103, text: id !== 610103 ? '1. Open the registry\n   Expected: The registry lists synthetic members.' : null })),
    });
  });
  return { rows, posted, discovered, retrieved };
}

test('Generate: layout, validation, the information note and the idle pipeline', async ({ page }) => {
  await signIn(page);
  await expect(page.getByRole('banner').getByRole('button', { name: 'References' })).toBeVisible();
  await expect(page.getByRole('banner').getByText('V2', { exact: true })).toBeVisible();
  await expect(page.getByRole('radiogroup', { name: 'ADO project' }).getByRole('radio')).toHaveCount(1);
  await expect(page.getByRole('radio', { name: 'ExampleProject' })).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByLabel('Project', { exact: true })).toHaveCount(0);
  const pipeline = page.getByTestId('pipeline');
  await expect(pipeline.locator('.plabel')).toHaveText(['Fetching ADO resources', 'Generating plan', 'Referring to existing resources in references', 'Generating test cases', 'Mapping requirements to test cases']);
  // Generating ends at mapped test cases: the execution plan is made later, in Execute.
  await expect(pipeline).not.toContainText('execution plan');
  await expect(page.getByTestId('pipeline-status')).toHaveText('Idle');
  await expect(pipeline).toContainText("Starts once the story checks out. You review everything before it's published.");
  // One primary action; no Analyze only and no footer message.
  await expect(page.getByRole('button', { name: 'Analyze only' })).toHaveCount(0);
  await expect(page.locator('.form-foot')).not.toContainText('Nothing is published until you approve it.');
  await expect(page.locator('.form-foot').getByRole('button')).toHaveText(['Generate test plan']);

  await page.getByLabel('Story URL or ID').fill('not a story');
  await expect(page.getByText(/Enter a story ID or a work item link/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Generate test plan' })).toBeDisabled();
  await page.getByLabel('Story URL or ID').fill('https://dev.azure.com/ExampleOrg/OtherProject/_workitems/edit/1001');
  await expect(page.getByText(/names the Azure DevOps project OtherProject, which is not configured/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Generate test plan' })).toBeDisabled();
  await expect(page.getByLabel('Add resource')).toBeDisabled();

  await page.getByRole('button', { name: 'About test resources' }).click();
  await expect(page.getByRole('note')).toHaveText('Help give more context by providing relevant references.');
  await checkStory(page, '1001');
  await expect(page.getByRole('button', { name: 'Generate test plan' })).toBeEnabled();
  await expect(page.getByLabel('Add resource').locator('option')).toHaveText(['+ Add resource', 'Wiki link', 'Existing test suite', 'Manual instruction']);
  await shot(page, 'generate-idle');
});

test('Review answers of an earlier run are used only when a person chooses that run, and the choice is sent with the request', async ({ page }) => {
  await signIn(page);
  await checkStory(page, '1001');
  const field = page.getByLabel('Review answers');
  await expect(field).toHaveValue('');
  await expect(field.locator('option').first()).toHaveText("Don't use earlier answers");
  await expect(page.getByTestId('answers-from-hint')).toHaveCount(0);
  const bodies: Array<Record<string, unknown>> = [];
  await page.route('**/api/jobs/generate', (route) => { bodies.push(route.request().postDataJSON()); return json(route, { error: 'Stopped by the test.' }, 409); });
  await page.getByRole('button', { name: 'Generate test plan' }).click();
  await expect.poll(() => bodies.length).toBe(1);
  expect(bodies[0]).not.toHaveProperty('clarificationsFrom');
  await field.selectOption(RUN_A);
  await expect(page.getByTestId('answers-from-hint')).toContainText(/answered clarification|no answered clarifications yet/);
  await shot(page, 'generate-review-answers');
  await page.getByRole('button', { name: 'Generate test plan' }).click();
  await expect.poll(() => bodies.length).toBe(2);
  expect(bodies[1].clarificationsFrom).toBe(RUN_A);
});

test('the story title appears from a read-only lookup even before any run exists, and its absence is never an error', async ({ page }) => {
  await signIn(page);
  let lookups = 0;
  await page.route('**/api/story/title', async (route) => {
    lookups += 1;
    const input = JSON.parse(route.request().postData() ?? '{}').input as string;
    await json(route, { title: input.endsWith('/4242') || input === '4242' ? 'Synthetic story title' : null, type: 'User Story' });
  });
  await checkStory(page, '4242');
  await expect(page.getByTestId('story-check')).toContainText('Synthetic story title');
  expect(lookups).toBeGreaterThan(0);
  // No title (the lookup is unavailable or the story is unreadable): the check line stays, with no error.
  await checkStory(page, '4243');
  await expect(page.getByTestId('story-check')).not.toContainText('Synthetic story title');
  await expect(page.getByText('Several Azure DevOps projects are configured')).toHaveCount(0);
});

test('test resources: a Wiki page, an existing suite and an instruction, each with its own input, available once added and explicitly selected', async ({ page }) => {
  await signIn(page);
  const store = mockStoryResources(page, 1003);
  await checkStory(page, '1003');

  // Wiki link: only Azure DevOps Wiki page links are accepted, then the retrieved content is previewed.
  await page.getByLabel('Add resource').selectOption('wiki');
  await page.getByLabel('Wiki page link').fill('https://docs.example.com/page');
  await expect(page.getByText('This is not an Azure DevOps Wiki page link.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Retrieve page' })).toBeDisabled();
  await page.getByLabel('Wiki page link').fill('https://dev.azure.com/ExampleOrg/ExampleProject/_wiki/wikis/Example.wiki/12/Patient-setup');
  await page.getByRole('button', { name: 'Retrieve page' }).click();
  await expect(page.getByTestId('wiki-preview')).toContainText('for example member 45012378.');
  await page.getByTestId('wiki-preview').getByRole('button', { name: 'Add resource', exact: true }).click();
  const wiki = page.locator('li[data-resource]').filter({ hasText: 'Patient setup' });
  await expect(wiki).toContainText('Wiki');
  await expect(wiki).toContainText('Example.wiki · /Guides/Patient setup');
  await expect(wiki).not.toContainText(/Not selected|Selected/);
  await expect(wiki.getByRole('checkbox')).toBeEnabled();
  expect(store.posted.find((p) => p.body?.type === 'wiki')!.body).toEqual({ type: 'wiki', url: 'https://dev.azure.com/ExampleOrg/ExampleProject/_wiki/wikis/Example.wiki/12/Patient-setup', expectedPreviewSha256: 'a'.repeat(64) });

  // Existing suite: plan and suite, choose cases, preview the retrieved steps; an incomplete retrieval cannot be stored.
  await page.getByLabel('Add resource').selectOption('suite');
  await page.getByLabel('Test plan ID').fill('50');
  await page.getByLabel('Suite ID').fill('503');
  await page.getByRole('button', { name: 'Find test cases' }).click();
  await expect(page.getByTestId('suite-cases')).toContainText('Example Test Plan > Registry');
  await page.getByRole('checkbox', { name: /610101/ }).check();
  await page.getByRole('checkbox', { name: /610103/ }).check();
  await page.getByRole('button', { name: 'Retrieve selected (2)' }).click();
  await expect(page.getByTestId('suite-preview')).toContainText('Test case 610103: It uses shared steps');
  await expect(page.getByTestId('suite-preview').getByRole('button', { name: 'Add resource', exact: true })).toBeDisabled();
  await page.getByRole('checkbox', { name: /610103/ }).uncheck();
  await page.getByRole('checkbox', { name: /610102/ }).check();
  await page.getByRole('button', { name: 'Retrieve selected (2)' }).click();
  await expect(page.getByTestId('suite-preview')).toContainText('Retrieved 2 test cases completely');
  await page.getByTestId('suite-preview').getByText('Case 610101').click();
  await expect(page.getByTestId('suite-preview')).toContainText('Expected: The registry lists synthetic members.');
  await page.getByTestId('suite-preview').getByRole('button', { name: 'Add resource', exact: true }).click();
  const suite = page.locator('li[data-resource]').filter({ hasText: 'Registry regression' });
  await expect(suite).toContainText('Existing suite');
  await expect(suite).toContainText('2 test cases');
  expect(store.posted.find((p) => p.body?.type === 'ado-suite')!.body).toEqual({ type: 'ado-suite', planId: 50, suite: 503, caseIds: [610101, 610102], expectedRetrievalSha256: 'b'.repeat(64) });

  // Manual instruction.
  await page.getByLabel('Add resource').selectOption('instruction');
  await page.getByLabel('Instruction title').fill('QA focus');
  await page.getByLabel('Instruction text').fill('Pay special attention to negative scenarios.');
  await page.getByRole('button', { name: 'Add resource', exact: true }).click();
  const ins = page.locator('li[data-resource]').filter({ hasText: 'QA focus' });
  await expect(ins).toContainText('Instruction');

  // No review step: no review buttons or pending messages; every added resource can be selected.
  await expect(page.getByTestId('test-resources').getByRole('button', { name: /^(Accept|Reject)$/ })).toHaveCount(0);
  await expect(page.getByTestId('test-resources')).not.toContainText(/\bpending\b|\breview\b|for review/i);
  for (const r of [wiki, suite, ins]) await expect(r.getByRole('checkbox')).toBeEnabled();
  await wiki.getByRole('checkbox').check();
  await expect(wiki.getByRole('checkbox')).toBeChecked();
  await expect(wiki).not.toContainText(/Not selected|Selected/);
  await shot(page, 'generate-resources');

  // Only the selected resource is sent with the run (the suite and the instruction were added but not selected).
  const sent = page.waitForRequest((r) => r.url().endsWith('/api/jobs/generate') && r.method() === 'POST');
  await page.getByRole('button', { name: 'Generate test plan' }).click();
  expect((await sent).postDataJSON().resources).toEqual({ runOnly: ['TMP-0001'] });
  // The offline fake Claude only answers for the fixture story, so this run ends without cases; only its end is awaited here.
  await expect(page.getByTestId('pipeline-status')).not.toHaveText(/^(Idle|Step)/, { timeout: 30000 });
});

test('pipeline: in-progress, failed and cancelled states come only from the job the backend reports', async ({ page }) => {
  await signIn(page);
  const stageLog = (stage: string) => [{ at: '2026-12-12T10:00:00.000Z', level: 'info', message: `Stage: ${stage}` }];
  let job: Record<string, any> = { jobId: 'J-test-0001', kind: 'generate', storyId: 1001, runId: null, state: 'running', stage: 'requirement analysis (read-only ADO session)', createdAt: '2026-12-12T10:00:00.000Z', elapsedMs: 10, error: null, result: null, logs: [] };
  await page.route('**/api/jobs/generate', (route) => json(route, job, 202));
  await page.route('**/api/jobs/J-test-0001', (route) => json(route, job));
  // The server overwrites the stage of a stopped job with its final state; the last announced stage stays in the log.
  await page.route('**/api/jobs/J-test-0001/cancel', (route) => { job = { ...job, state: 'cancelled', stage: 'cancelled', logs: stageLog('mapping requirements to test cases') }; return json(route, job); });
  await checkStory(page, '1001');
  await page.getByRole('button', { name: 'Generate test plan' }).click();
  const steps = page.locator('.pstep');
  await expect(page.getByTestId('pipeline-status')).toHaveText('Step 1 of 5');
  await expect(steps.nth(0)).toHaveAttribute('data-state', 'now');
  await expect(page.getByLabel('Story URL or ID')).toBeDisabled();
  await expect(page.getByText('Inputs are locked while the pipeline runs.')).toBeVisible();

  job = { ...job, stage: 'test design (tool-less session)' };
  await expect(page.getByTestId('pipeline-status')).toHaveText('Step 4 of 5');
  await expect(steps.nth(2)).toHaveAttribute('data-state', 'done');
  await expect(steps.nth(3)).toHaveAttribute('data-state', 'now');
  await expect(steps.nth(4)).toHaveAttribute('data-state', 'todo');
  await shot(page, 'generate-running');

  job = { ...job, stage: 'independent review (tool-less session)' };
  await expect(steps.nth(3)).toContainText('Independent review of the drafted cases');
  await expect(steps.nth(4)).toHaveAttribute('data-state', 'todo');

  // The mapping of requirements to test cases is its own stage: the cases are done and the mapping is in progress.
  job = { ...job, stage: 'mapping requirements to test cases' };
  await expect(page.getByTestId('pipeline-status')).toHaveText('Step 5 of 5');
  await expect(steps.nth(3)).toHaveAttribute('data-state', 'done');
  await expect(steps.nth(4)).toHaveAttribute('data-state', 'now');
  await expect(steps.nth(4)).toContainText('Linking each requirement to the test cases that cover it');

  // Cancelled while mapping: the cases stay done and the mapping row (not the first row) carries the warning.
  await page.getByRole('button', { name: 'Cancel run' }).click();
  await expect(page.getByTestId('pipeline-status')).toHaveText('Cancelled');
  await expect(steps.nth(3)).toHaveAttribute('data-state', 'done');
  await expect(steps.nth(4)).toHaveAttribute('data-state', 'warn');
  await expect(steps.nth(0)).toHaveAttribute('data-state', 'done');

  // Failed during test design: the server's stage is now "failed", the log says where it stopped.
  job = { ...job, state: 'running', stage: 'test design (tool-less session)', logs: [] };
  await page.getByRole('button', { name: 'Generate test plan' }).click();
  job = { ...job, state: 'failed', stage: 'failed', error: 'The design session returned malformed output.', logs: stageLog('test design (tool-less session)') };
  await expect(page.getByTestId('pipeline-status')).toHaveText('Failed');
  await expect(steps.nth(0)).toHaveAttribute('data-state', 'done');
  await expect(steps.nth(3)).toHaveAttribute('data-state', 'fail');
  await expect(steps.nth(4)).toHaveAttribute('data-state', 'todo');
  await expect(page.getByTestId('pipeline')).toContainText('The design session returned malformed output.');

  // Finished: the mapping row is done only when the backend says the record was written.
  for (const [traceability, state, text] of [['written', 'done', 'linked to the cases that cover it'], ['failed', 'warn', 'could not be recorded'], ['not-run', 'todo', 'Not run: there is no valid test design to map']] as const) {
    job = { ...job, state: 'completed', stage: 'completed', error: null, result: { status: 'complete', testCases: 5, traceability }, logs: [] };
    await page.getByRole('button', { name: 'Generate test plan' }).click();
    await expect(steps.nth(3)).toHaveAttribute('data-state', 'done');
    await expect(steps.nth(4)).toHaveAttribute('data-state', state);
    await expect(steps.nth(4)).toContainText(text);
    if (traceability !== 'written') await expect(page.getByTestId('pipeline-status')).not.toHaveText('Step 5 of 5');
  }
});

test('results: empty states, failed and blocked cases with errors and evidence, and the way back to the result', async ({ page }) => {
  await signIn(page);
  await nav(page, 'Results');
  await expect(page.getByTestId('results-empty')).toContainText('No execution results available yet.');

  const EX = 'EX-20261212T100000Z-aaaaaa';
  const list = { context: { eligible: [], environments: [] }, browser: { label: 'Microsoft Edge', installedVersion: null }, executions: [{ executionId: EX, createdAt: '2026-12-12T10:00:00.000Z', environment: 'devtest', cases: 3, activeApprovals: 3 }] };
  let failing = true;
  const caseOf = (id: string, outcome: string, extra: Record<string, unknown> = {}) => ({ localCaseId: id, title: `Synthetic case ${id}`, outcome, reasons: [], steps: [], assertions: [], errors: [], limitations: [], evidenceIds: [], failure: null, ...extra });
  await page.route(/\/api\/stories\/1001\/runs\/[^/]+\/executions$/, (route) => json(route, list));
  await page.route(/\/api\/stories\/1001\/runs\/[^/]+\/executions\/[^/]+$/, (route) => json(route, { plan: { executionId: EX, revision: 1, environment: 'devtest', cases: [], notes: [] }, evaluation: { cases: {}, counts: { total: 0, approved: 0, blocked: 0, excluded: 0, pending: 0, invalidated: 0, requiringWrites: 0 } }, hashes: {} }));
  await page.route(/\/executions\/[^/]+\/results$/, (route) => json(route, {
    evidence: [{ evidenceId: 'EV-0001', attemptId: 'X001', localCaseId: 'TC-001', actionId: 'A1', type: 'screenshot', note: 'Registry after filtering', at: '2026-12-12T10:01:00.000Z' }],
    readiness: { runnable: [], skipped: [], blockers: [] },
    results: { attempts: [{ attemptId: 'X001', status: 'completed', startedAt: '2026-12-12T10:00:00.000Z', environment: 'devtest', counts: failing ? { Passed: 1, Failed: 1, Blocked: 1 } : { Passed: 3 },
      cases: failing ? [
        caseOf('TC-001', 'Failed', { evidenceIds: ['EV-0001'], errors: ['Timed out waiting for the member list.'], failure: { assertionId: 'AS-1', expected: 'Members with an open gap are listed.', actual: 'The list is empty.', reproduction: ['Open the registry', 'Filter by open gap'], errors: [], limitations: [], evidenceIds: ['EV-0001'], note: '' } }),
        caseOf('TC-002', 'Blocked', { reasons: ['Sign-in did not complete before the timeout.'] }),
        caseOf('TC-003', 'Passed'),
      ] : [caseOf('TC-001', 'Passed'), caseOf('TC-002', 'Passed'), caseOf('TC-003', 'Passed')] }] },
  }));
  await page.getByRole('banner').getByRole('button', { name: 'History' }).click();
  await page.locator('tr', { hasText: RUN_A }).getByRole('button', { name: 'Execute' }).click();
  await nav(page, 'Results');
  const cards = page.getByTestId('failure');
  await expect(cards).toHaveCount(2);
  await expect(cards.nth(0)).toContainText('Failed');
  await expect(cards.nth(0)).toContainText('Members with an open gap are listed.');
  await expect(cards.nth(0)).toContainText('The list is empty.');
  await expect(cards.nth(0)).toContainText('Timed out waiting for the member list.');
  await expect(cards.nth(0).getByRole('link', { name: /Screenshot EV-0001/ })).toHaveAttribute('href', new RegExp(`/executions/${EX}/evidence/EV-0001\\?project=sm1$`));
  await expect(cards.nth(1)).toContainText('Blocked');
  await expect(cards.nth(1)).toContainText('Sign-in did not complete before the timeout.');
  await expect(page.getByText('TC-003')).toHaveCount(0);
  await shot(page, 'results');

  // Execute no longer shows execution results; Results has no link into it and still shows the stored results on its own.
  await expect(page.getByRole('button', { name: 'Open in Execute' })).toHaveCount(0);
  await nav(page, 'Execute');
  failing = false;
  await nav(page, 'Results');
  await expect(page.getByTestId('results-none')).toHaveText('No failures in this execution.');
});

test('existing suite: a Test Plans link instead of IDs, select all, and more than 10 cases saved as several resources', async ({ page }) => {
  await signIn(page);
  const store = mockStoryResources(page, 1004);
  await checkStory(page, '1004');
  await page.getByLabel('Add resource').selectOption('suite');
  // The link is read in the browser only: wrong project and missing IDs are refused; only the IDs are sent.
  await page.getByLabel('Suite link').fill('https://dev.azure.com/ExampleOrg/OtherProject/_testPlans/define?planId=50&suiteId=504');
  await expect(page.getByText('The link names the project OtherProject, but ExampleProject is selected.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Find test cases' })).toBeDisabled();
  await page.getByLabel('Suite link').fill('https://dev.azure.com/ExampleOrg/ExampleProject/_testPlans/define?planId=50');
  await expect(page.getByText('The link must contain both planId and suiteId.')).toBeVisible();
  await page.getByLabel('Suite link').fill('https://docs.example.com/suite?planId=50&suiteId=504');
  await expect(page.getByText('Only Azure DevOps links on https://dev.azure.com are accepted.')).toBeVisible();
  await page.getByLabel('Suite link').fill('https://dev.azure.com/ExampleOrg/ExampleProject/_testPlans/define?planId=50&suiteId=504');
  await expect(page.getByText('Plan 50, suite 504 from the link.')).toBeVisible();
  await page.getByRole('button', { name: 'Find test cases' }).click();
  await expect(page.getByTestId('suite-cases')).toContainText('Big suite');
  expect(store.discovered.at(-1)).toEqual({ planId: 50, suite: 504 });

  // Select all: 12 eligible cases become two resources (10 and 2), each retrieved and saved separately.
  await page.getByLabel('Select all test cases').check();
  await expect(page.getByRole('button', { name: 'Retrieve selected (12)' })).toBeEnabled();
  await expect(page.getByTestId('suite-cases')).toContainText('Saved as 2 resources of up to 10 cases.');
  await page.getByRole('button', { name: 'Retrieve selected (12)' }).click();
  await expect(page.getByTestId('suite-preview')).toContainText('Retrieved 12 test cases completely in 2 parts');
  expect(store.retrieved.map((x) => x.length)).toEqual([10, 2]);
  await page.getByRole('button', { name: 'Add resources (2)' }).click();
  await expect(page.locator('li[data-resource]').filter({ hasText: 'Big suite (part 1 of 2)' })).toBeVisible();
  await expect(page.locator('li[data-resource]').filter({ hasText: 'Big suite (part 2 of 2)' })).toBeVisible();
  const saved = store.posted.filter((p) => p.body?.type === 'ado-suite').map((p) => [p.body.caseIds.length, p.body.title, p.body.planId, p.body.suite]);
  expect(saved).toEqual([[10, 'Big suite (part 1 of 2)', 50, 504], [2, 'Big suite (part 2 of 2)', 50, 504]]);

  // IDs, when both are given, take precedence over the link.
  await page.getByLabel('Add resource').selectOption('suite');
  await page.getByLabel('Suite link').fill('https://dev.azure.com/ExampleOrg/ExampleProject/_testPlans/define?planId=50&suiteId=504');
  await page.getByLabel('Test plan ID').fill('50');
  await page.getByLabel('Suite ID').fill('503');
  await page.getByRole('button', { name: 'Find test cases' }).click();
  await expect(page.getByTestId('suite-cases')).toContainText('Registry');
  expect(store.discovered.at(-1)).toEqual({ planId: 50, suite: 503 });
  await page.getByLabel('Select all test cases').uncheck();
  await expect(page.getByRole('button', { name: 'Retrieve selected (0)' })).toBeDisabled();
});

test('several Azure DevOps projects: the "choose a project" text is not a warning, and the settings are read again for the chosen project', async ({ page }) => {
  const NEUTRAL = 'Several Azure DevOps projects are configured. Open a story with its full URL to see the project, test plan and write status that apply to it.';
  const asked: Array<string | undefined> = [];
  // The fixture server has one project; this answers /api/settings the way a two-project server does (the project-neutral
  // answer without a project header, the project's own answer with one). Everything else is the real fixture.
  await page.route('**/api/settings', async (route) => {
    let real: Record<string, unknown>;
    try { real = await (await route.fetch()).json(); } catch { await route.abort(); return; } // the page may already have moved on
    const project = route.request().headers()['x-gatekeeper-ado-project'];
    asked.push(project);
    await json(route, {
      ...real, multiProject: true, adoProjects: [{ project: 'ExampleProject' }, { project: 'Sandbox' }],
      ...(project ? { ado: { organization: 'ExampleOrg', project, patConfigured: true, writesEnabled: false }, adoError: null } : { ado: null, adoError: NEUTRAL }),
    });
  });
  await signIn(page);
  await expect(page.getByRole('radio', { name: 'ExampleProject' })).toHaveAttribute('aria-checked', 'true');
  // Nothing to choose yet beyond what the form already asks: no warning on Generate.
  await expect(page.getByText(NEUTRAL)).toHaveCount(0);
  // In Diagnostics it is shown as information, not as an error.
  await page.getByRole('banner').getByRole('button', { name: 'Diagnostics' }).click();
  await expect(page.getByRole('status').filter({ hasText: NEUTRAL })).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await nav(page, 'Generate');

  // Opening a story of a project reads the settings again for that project, so nothing project-neutral is left on screen.
  const reread = page.waitForRequest((r) => r.url().endsWith('/api/settings') && r.headers()['x-gatekeeper-ado-project'] === 'ExampleProject');
  await checkStory(page, '1001');
  await reread;
  expect(asked.at(-1)).toBe('ExampleProject');
  await expect(page.getByText(NEUTRAL)).toHaveCount(0);
  await page.getByRole('banner').getByRole('button', { name: 'Diagnostics' }).click();
  await expect(page.getByText(NEUTRAL)).toHaveCount(0);

  // The segmented control also reads them again for the project that was clicked.
  await nav(page, 'Generate');
  const second = page.waitForRequest((r) => r.url().endsWith('/api/settings') && r.headers()['x-gatekeeper-ado-project'] === 'Sandbox');
  await page.getByRole('radio', { name: 'Sandbox' }).click();
  await second;
});

// ---- B2: the Generate pipeline of a stored run: questions, answers, retry and failed runs.
const more = (page: Page, name: string) => page.getByRole('banner').getByRole('button', { name }).click();
const RUN_FAILED = '20260103T000000Z-cccccc';
const stage = (name: string, status: string, extra: Record<string, unknown> = {}) => ({ stage: name, status, attempts: 1, error: null, ...extra });
const view = (over: Record<string, unknown>) => ({ runId: 'R', storyId: 1001, status: 'needs_input', currentStage: 'library_analysis', failure: null, questions: [], canRetry: true, stages: [], ...over });

test('a failed run is shown with its failed stage and a retry, and Review never offers it', async ({ page }) => {
  await signIn(page);
  await checkStory(page, '1001');
  await expect(page.getByTestId('stopped-runs')).toContainText('it failed');
  await page.getByRole('button', { name: 'Continue that run' }).click();
  const steps = page.locator('.pstep');
  await expect(page.getByTestId('pipeline-status')).toHaveText('Failed');
  await expect(steps.nth(0)).toHaveAttribute('data-state', 'done');
  await expect(steps.nth(1)).toHaveAttribute('data-state', 'done');
  await expect(steps.nth(3)).toHaveAttribute('data-state', 'fail');
  await expect(page.getByTestId('pipeline')).toContainText('This run stopped while writing and reviewing the test cases');
  await expect(page.getByTestId('stopped-run')).toContainText('does not read the story again');
  await expect(page.getByTestId('stopped-run')).toContainText('not available in Review until the run completes');
  await expect(page.getByRole('button', { name: 'Retry' })).toBeEnabled();
  await expect(page.getByTestId('job-result')).toHaveCount(0);
  await more(page, 'History');
  await expect(page.locator('tr', { hasText: RUN_FAILED })).toHaveCount(0);
});

test('a run waiting for answers shows plain questions, sends the answers on retry and then offers Review', async ({ page }) => {
  await signIn(page);
  let state: Record<string, any> = view({ runId: RUN_FAILED, stages: [stage('fetch', 'completed'), stage('plan', 'completed'), stage('library_analysis', 'needs_input'), stage('traceability', 'pending'), stage('test_generation', 'pending')],
    questions: [{ questionId: 'Q-01', question: 'Should the widget text also appear in the print preview?', why: 'The story does not say whether printing is in scope.', possiblyAnsweredBy: [{ resourceId: 'INS-0001', title: 'Printing rules' }] }] });
  let sent: Record<string, any> | null = null;
  let job: Record<string, any> | null = null;
  await page.route(`**/api/stories/1001/runs/${RUN_FAILED}/pipeline`, (route) => json(route, state));
  await page.route(`**/api/stories/1001/runs/${RUN_FAILED}/pipeline/retry`, (route) => {
    sent = route.request().postDataJSON();
    job = { jobId: 'J-retry-0001', kind: 'generate', storyId: 1001, runId: RUN_FAILED, state: 'running', stage: 'requirement analysis (tool-less session)', createdAt: '2026-12-12T10:00:00.000Z', elapsedMs: 10, logs: [], result: null, error: null };
    return json(route, job, 202);
  });
  await page.route('**/api/jobs/J-retry-0001', (route) => json(route, job));
  await checkStory(page, '1001');
  await page.getByRole('button', { name: 'Continue that run' }).click();
  await expect(page.getByTestId('pipeline-status')).toHaveText('Needs your answers');
  await expect(page.locator('.pstep').nth(2)).toHaveAttribute('data-state', 'warn');
  const q = page.getByTestId('question-Q-01');
  await expect(q).toContainText('Should the widget text also appear in the print preview?');
  await expect(q).toContainText('Your references may help: Printing rules');
  await expect(page.getByTestId('stopped-run')).not.toContainText('Q-01'); // no internal IDs in the wording
  const go = page.getByRole('button', { name: 'Continue with these answers' });
  await expect(go).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Review test cases →' })).toHaveCount(0);
  await q.getByRole('textbox').fill('Yes, print preview is in scope.');
  await expect(go).toBeEnabled();
  await go.click();
  expect(sent).toEqual({ answers: [{ questionId: 'Q-01', answer: 'Yes, print preview is in scope.' }] });
  // The retry never reads the story again: the first row is done and the analysis is the step in progress.
  await expect(page.locator('.pstep').nth(0)).toHaveAttribute('data-state', 'done');
  await expect(page.locator('.pstep').nth(1)).toHaveAttribute('data-state', 'now');
  // Finished: the run is complete, the questions are gone and only now is Review offered.
  state = view({ status: 'completed', canRetry: false, currentStage: null, questions: [], stages: ['fetch', 'plan', 'library_analysis', 'traceability', 'test_generation'].map((n) => stage(n, 'completed')) });
  job = { ...(job as unknown as Record<string, any>), state: 'completed', stage: 'completed', result: { status: 'complete', testCases: 5, traceability: 'written' } };
  await expect(page.getByTestId('job-result')).toBeVisible();
  await expect(page.getByTestId('stopped-run')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Review test cases →' })).toBeVisible();
});

const headerSwitch = (page: Page, label: string) => page.locator('.lc-toggle').filter({ hasText: label });

test('the Large context switch in the header is stored for the Workspace and kept after a reload', async ({ page }) => {
  await signIn(page);
  const sw = page.getByRole('switch', { name: 'Large context' });
  await expect(sw).not.toBeChecked();
  await headerSwitch(page, 'Large context').click();
  await expect(sw).toBeChecked();
  await page.reload();
  await expect(page.getByRole('switch', { name: 'Large context' })).toBeChecked();
  await expect(headerSwitch(page, 'Large context')).toHaveAttribute('title', /Last changed by/);
  // Back to the default, so the other tests of this file see the configured mode.
  await headerSwitch(page, 'Large context').click();
  await expect(page.getByRole('switch', { name: 'Large context' })).not.toBeChecked();
});

test('Unlock budget shows the budget cap of each session on hover, and infinity for all while it is on', async ({ page }) => {
  await signIn(page);
  const sw = page.getByRole('switch', { name: 'Unlock budget' });
  const label = headerSwitch(page, 'Unlock budget');
  await expect(sw).not.toBeChecked();
  await expect(label).toHaveAttribute('title', /Analysis: \$\d[\s\S]*Review: \$\d[\s\S]*Publication: \$\d/);
  await label.click();
  await expect(sw).toBeChecked();
  await expect(label).toHaveAttribute('title', /Analysis: ∞\nTest design and repair: ∞\nReview: ∞\nPublication: ∞\nBrowser and agent sessions: ∞/);
  await page.reload();
  await expect(page.getByRole('switch', { name: 'Unlock budget' })).toBeChecked();
  // Back to the caps, so the other tests of this file run with them.
  await headerSwitch(page, 'Unlock budget').click();
  await expect(page.getByRole('switch', { name: 'Unlock budget' })).not.toBeChecked();
});
