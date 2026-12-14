import { expect, test, type Page } from '@playwright/test';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

// Runs against ui-v2/e2e/fixtureServer.ts: synthetic story 1001 with one run, a fake Claude runtime and no external service.
// The tests share one server, so they run in order.
const TOKEN = 'e2e-session-token-0123456789abcdefghijklmnop';
const RUN_A = '20260101T000000Z-aaaaaa';
test.describe.configure({ mode: 'serial' });

async function signIn(page: Page, expanded = false) {
  // Sections start collapsed. Flow tests that read inside them open each section as it is rendered; the "collapsed by default" test does not.
  if (expanded) await page.addInitScript(() => {
    const openIn = (n: ParentNode) => n.querySelectorAll?.('details').forEach((d) => { (d as HTMLDetailsElement).open = true; });
    new MutationObserver((ms) => ms.forEach((m) => m.addedNodes.forEach((n) => { if (n instanceof HTMLDetailsElement) n.open = true; if (n instanceof Element) openIn(n); }))).observe(document, { childList: true, subtree: true });
  });
  await page.goto(`/auth?token=${TOKEN}`);
  await expect(page.getByRole('img', { name: 'Gatekeeper' })).toBeVisible();
}
const nav = (page: Page, name: string) => page.getByRole('navigation', { name: 'Workflow' }).getByRole('button', { name }).click();
const more = (page: Page, name: string) => page.getByRole('banner').getByRole('button', { name }).click();
const openReferences = async (page: Page) => { await more(page, 'References'); await expect(page.getByRole('heading', { name: 'References' })).toBeVisible(); };
const row = (page: Page, text: string) => page.locator('tr[data-resource]').filter({ hasText: text });
async function addInstruction(page: Page, title: string, body: string) {
  await page.getByRole('radio', { name: 'Instruction' }).check();
  await page.getByLabel('Title').fill(title);
  await page.getByRole('textbox', { name: 'Instruction' }).fill(body);
  await page.getByRole('button', { name: 'Add for review' }).click();
}

test('refuses access without the session link and lands on Generate, not on resources', async ({ page }) => {
  const res = await page.goto('/');
  expect(res?.status()).toBe(401);
  expect((await page.request.get('/api/settings')).status()).toBe(401);
  await signIn(page);
  await expect(page.getByRole('banner').locator('.project')).toHaveText('SM1');
  await expect(page.getByRole('heading', { name: 'New test plan' })).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Workflow' }).getByRole('button')).toHaveText(['Generate', 'Review', 'Execute', 'Failures', 'Publish']);
  await expect(page.getByRole('button', { name: 'Generate test plan' })).toBeDisabled();
});

test('project references: add, accept, reject with a reason, retire, link and document', async ({ page }) => {
  await signIn(page);
  await openReferences(page);
  await addInstruction(page, 'Boundary rule', 'Prefer synthetic widgets for boundary values.');
  const rule = row(page, 'Boundary rule');
  await expect(rule).toContainText('pending');
  await expect(rule).toContainText('not reviewed');
  await rule.getByRole('button', { name: 'Accept' }).click();
  await expect(rule).toContainText('accepted');
  await expect(rule).toContainText('available to runs');

  await addInstruction(page, 'Unwanted rule', 'A rule nobody wants.');
  const bad = row(page, 'Unwanted rule');
  await bad.getByRole('button', { name: 'Reject' }).click();
  await expect(bad.getByRole('button', { name: 'Confirm reject' })).toBeDisabled();
  await bad.getByLabel('Reason to reject').fill('Not relevant to this project.');
  await bad.getByRole('button', { name: 'Confirm reject' }).click();
  await expect(bad).toContainText('rejected');

  await page.getByRole('radio', { name: 'Reference link' }).check();
  await page.getByLabel('Name').fill('style_guide');
  await page.getByLabel('Address (https)').fill('http://insecure.example.com/x');
  await page.getByRole('button', { name: 'Add for review' }).click();
  await expect(page.getByRole('alert')).toBeVisible();
  await page.getByLabel('Address (https)').fill('https://docs.example.com/style');
  await page.getByRole('button', { name: 'Add for review' }).click();
  await expect(row(page, 'style_guide')).toContainText('pending');

  await page.getByRole('radio', { name: 'Document' }).check();
  await page.locator('input[type=file]').setInputFiles({ name: 'Notes.txt', mimeType: 'text/plain', buffer: Buffer.from('Synthetic boundary notes for the widget catalogue.\n') });
  await page.getByRole('button', { name: 'Preview (stores nothing)' }).click();
  await expect(page.getByText(/Check the preview, then add it/)).toBeVisible();
  await page.getByRole('button', { name: 'Add for review' }).click();
  await expect(row(page, 'Notes.txt')).toContainText('pending');

  await rule.getByRole('button', { name: 'Retire' }).click();
  await rule.getByLabel('Reason to retire').fill('Replaced by a newer rule.');
  await rule.getByRole('button', { name: 'Confirm retire' }).click();
  await expect(rule).toContainText('retired');
  await expect(rule).not.toContainText('available to runs');
});

test('a library file edited outside Gatekeeper is shown as changed and is not available', async ({ page }) => {
  await signIn(page);
  await openReferences(page);
  await addInstruction(page, 'Outside edit rule', 'Original wording of the rule.');
  await row(page, 'Outside edit rule').getByRole('button', { name: 'Accept' }).click();
  await expect(row(page, 'Outside edit rule')).toContainText('available to runs');
  const root = readFileSync(path.join(process.cwd(), 'test-results', 'ui2-fixture-root.txt'), 'utf8');
  const file = path.join(root, 'project_knowledge', 'sm1', 'instructions.md');
  writeFileSync(file, readFileSync(file, 'utf8').replace('Original wording', 'Altered wording'));
  await page.reload();
  await openReferences(page);
  const r = row(page, 'Outside edit rule');
  await expect(r).toContainText('Changed outside Gatekeeper');
  await expect(r).toContainText('not available');
});

// WORKFLOW_TESTS
const checkStory = async (page: Page, story = '1001') => {
  await page.getByLabel('Story URL or ID').fill(story);
  await page.getByLabel('Story URL or ID').press('Enter');
  await expect(page.getByTestId('story-check')).toContainText(`#${story}`);
};
const addStoryInstruction = async (page: Page, title: string, body: string) => {
  await page.getByLabel('Add resource').selectOption('instruction');
  await page.getByLabel('Instruction title').fill(title);
  await page.getByLabel('Instruction text').fill(body);
  await page.getByRole('button', { name: 'Add resource', exact: true }).click();
};
const storyRow = (page: Page, text: string) => page.locator('li[data-resource]').filter({ hasText: text });

test('story references are added from the Generate step and kept per story', async ({ page }) => {
  await signIn(page);
  await checkStory(page);
  await addStoryInstruction(page, 'Story note', 'Synthetic story note: locations are listed alphabetically.');
  const note = storyRow(page, 'Story note');
  // Available as soon as it is added: no review step, no pending state.
  await expect(note.getByRole('checkbox')).not.toBeChecked();
  await expect(note.getByRole('checkbox')).toBeEnabled();
  await expect(note.getByRole('button', { name: 'Accept' })).toHaveCount(0);
  await expect(note).not.toContainText('pending');
  await addStoryInstruction(page, 'Draft note', 'A note to throw away.');
  page.once('dialog', (d) => void d.accept());
  await storyRow(page, 'Draft note').getByRole('button', { name: 'Remove Draft note' }).click();
  await expect(storyRow(page, 'Draft note')).toHaveCount(0);
  await note.getByRole('button', { name: 'Remove Story note' }).click();
  await expect(storyRow(page, 'Story note')).toHaveCount(0);
  // Numeric test identifiers are legitimate in story instructions (real backend, SM1_ALLOW_TICKET_VALUES off).
  await addStoryInstruction(page, 'Planning story note', 'Use the existing appointment 1234567890 for member 4501237 in planning and generation.');
  await expect(storyRow(page, 'Planning story note').getByRole('checkbox')).toBeEnabled();
  await storyRow(page, 'Planning story note').getByText('Preview').click();
  await expect(storyRow(page, 'Planning story note')).toContainText('appointment 1234567890 for member 4501237');
  // Credentials are still refused.
  await addStoryInstruction(page, 'Secret note', 'Sign in with password=Hunter2Hunter2 first.');
  await expect(page.getByTestId('test-resources').getByRole('alert')).toContainText('credential');
  await expect(storyRow(page, 'Secret note')).toHaveCount(0);
  await page.getByRole('button', { name: 'Cancel' }).click();
  await storyRow(page, 'Planning story note').getByRole('checkbox').check();
  await expect(storyRow(page, 'Planning story note').getByRole('checkbox')).toBeChecked();
  await checkStory(page, '1002');
  await expect(page.getByText('No resources for this story yet.')).toBeVisible();
});

test('guided flow: Generate, Review, then Execute and Publish stay separate and nothing is written by moving between them', async ({ page }) => {
  // Every state-changing request of the flow, to prove what was (and was not) started.
  const posts: string[] = [];
  page.on('request', (r) => { if (r.method() !== 'GET') posts.push(`${r.method()} ${new URL(r.url()).pathname}`); });
  await signIn(page);
  await openReferences(page);
  await addInstruction(page, 'Run rule', 'Synthetic rule used by the generation and planning runs.');
  await row(page, 'Run rule').getByRole('button', { name: 'Accept' }).click();
  await expect(row(page, 'Run rule')).toContainText('available to runs');
  await nav(page, 'Generate');
  await checkStory(page);
  await page.getByRole('button', { name: 'Generate test plan' }).click();
  await expect(page.getByTestId('job-result')).toBeVisible({ timeout: 30000 });
  await expect(page.getByTestId('pipeline-status')).toHaveText('Ready for review');
  await expect(page.locator('.pstep').nth(3)).toHaveAttribute('data-state', 'done');
  await expect(page.locator('.pstep')).toHaveCount(5);
  // The real job announced the mapping stage and reported that the requirement-to-case record was written.
  await expect(page.locator('.pstep').nth(4)).toHaveAttribute('data-state', 'done');
  await expect(page.locator('.pstep').nth(4)).toContainText('Mapping requirements to test cases');
  await expect(page.getByTestId('pipeline')).not.toContainText('execution plan');
  await expect(page.getByTestId('job-result')).toContainText('test case');
  // Generating made test cases only: the run has no execution plan and no planner session was started.
  const runId = /run (\S+)/.exec((await page.getByTestId('current-story').textContent()) ?? '')?.[1] ?? '';
  expect(runId).toMatch(/^\d{8}T\d{6}Z-[0-9a-f]{6}$/);
  const plans = await page.request.get(`/api/stories/1001/runs/${runId}/executions`);
  expect(((await plans.json()) as { executions: unknown[] }).executions).toEqual([]);
  await page.getByRole('button', { name: 'Review test cases →' }).click();

  // A fresh run has no review workspace until the person starts it.
  await page.getByRole('button', { name: 'Start review' }).click();
  await expect(page.getByTestId('case-list')).toBeVisible();
  const items = page.locator('[data-testid=case-list] .item');
  expect(await items.count()).toBeGreaterThan(0);
  await items.first().locator('.itembtn').click();
  await expect(page.getByTestId('case-detail')).toContainText('Steps and expected results');

  // Rejecting needs a reason of at least ten characters.
  await page.getByRole('button', { name: 'Reject', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Confirm rejection' })).toBeDisabled();
  await page.getByLabel('Rejection reason').fill('Out of scope for this release.');
  await page.getByRole('button', { name: 'Confirm rejection' }).click();
  await expect(page.getByTestId('case-detail')).toContainText('Rejected: Out of scope for this release.');
  await page.getByRole('button', { name: 'Restore for review' }).click();
  await expect(page.getByTestId('case-detail')).toContainText('Needs decision');

  // Editing makes a new revision.
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await page.getByLabel('Title', { exact: true }).fill('Edited title for the review test');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.getByTestId('case-detail')).toContainText('Edited title for the review test');

  await page.getByRole('button', { name: /^Requirement coverage/ }).click();
  await expect(page.getByTestId('coverage')).toContainText('Requirement coverage');
  // Coverage is read only: no findings, answers or resolutions here. One row per requirement or scenario, from the stored map.
  await expect(page.getByTestId('coverage').getByTestId('findings')).toHaveCount(0);
  await expect(page.getByTestId('coverage').getByRole('columnheader')).toHaveText(['Requirement ID', 'Description', 'Linked test cases', 'Coverage status', 'Related gaps (gap status)']);
  expect(await page.getByTestId('coverage').locator('tbody tr').count()).toBeGreaterThan(0);

  // Publishing is not part of Review any more: no publish sub-tab and no publish action in this tab.
  await expect(page.getByRole('navigation', { name: 'Review sections' }).getByRole('button')).toHaveText([/^Required Test Data \((\d+|…)\)$/, /^Test cases \(\d+\)$/, 'Requirement coverage']);
  await expect(page.getByRole('main')).not.toContainText(/Publish to Azure DevOps|Publish approved cases/);

  // Execute: nothing is approved in Review, so there is nothing to build a story from; the button is disabled and nothing is started.
  await nav(page, 'Execute');
  await expect(page.getByRole('heading', { name: /^Execute/ })).toBeVisible();
  await expect(page.getByTestId('approved-count')).toHaveText('0 approved test cases');
  await expect(page.getByTestId('create-story')).toBeDisabled();
  await expect(page.getByRole('main')).toContainText('There are no approved test cases in this run');
  await expect(page.getByTestId('story-view')).toHaveCount(0);
  await expect(page.locator('main .step-no')).toHaveCount(0);

  // Publish is its own tab after Failures. It hosts the existing publication steps and only reads until a person confirms.
  await nav(page, 'Publish');
  await expect(page.getByRole('heading', { name: /^Publish/ }).first()).toBeVisible();
  // The fixture has no Azure DevOps connection, so publishing explains that instead of offering writes.
  await expect(page.getByText(/ADO_ORG, ADO_PROJECT are not set/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Publish approved cases' })).toHaveCount(0);
  // Nothing was planned, executed or published by moving between the tabs.
  expect(posts.filter((p) => /\/executions|publication|publish|\/run\b/i.test(p))).toEqual([]);

});

test('execute: the simplified screen shows the approved count and Create Execution Story, and starts nothing by itself', async ({ page }) => {
  const posts: string[] = [];
  page.on('request', (r) => { if (r.method() !== 'GET') posts.push(`${r.method()} ${new URL(r.url()).pathname}`); });
  await signIn(page, true);
  await more(page, 'History');
  await page.locator('tr', { hasText: RUN_A }).getByRole('button', { name: 'Execute' }).click();
  await expect(page.getByRole('heading', { name: /^Execute/ })).toBeVisible();
  await expect(page.getByTestId('approved-count')).toHaveText(/^\d+ approved test cases?$/);
  await expect(page.getByTestId('create-story')).toHaveText('Create Execution Story');
  // The old Execute sections are gone: no case list, test data, planner context, environment selector, plan, approval or run step.
  for (const id of ['approved-cases', 'test-data', 'planner-context', 'plan-create', 'plan-approve', 'run-step', 'execution-report']) await expect(page.getByTestId(id)).toHaveCount(0);
  await expect(page.getByRole('button', { name: /Create (another )?execution plan/ })).toHaveCount(0);
  await expect(page.locator('main .step-no')).toHaveCount(0);
  // Opening Execute created nothing and started no job (story lookups only read).
  expect(posts.filter((p) => !/\/api\/story\/(resolve|title)$/.test(p))).toEqual([]);
});

// ---- Review: bulk actions. It uses RUN_B (a second complete fixture run).
const RUN_B = '20260102T000000Z-bbbbbb';
async function openReview(page: Page, runId: string) {
  await more(page, 'History');
  await page.locator('tr', { hasText: runId }).getByRole('button', { name: 'Review', exact: true }).click();
  await expect(page.getByRole('heading', { name: /^Review/ })).toBeVisible();
  const start = page.getByRole('button', { name: 'Start review' });
  await expect(start.or(page.getByTestId('case-list'))).toBeVisible();
  if (await start.isVisible()) await start.click();
  await expect(page.getByTestId('case-list')).toBeVisible();
}
const pill = (page: Page, label: RegExp) => page.getByRole('tablist', { name: 'Filter test cases' }).getByRole('tab', { name: label });

test('review: select all, approve all and reject all (with a reason) never overwrite an earlier decision', async ({ page }) => {
  await signIn(page);
  await openReview(page, RUN_B);
  await expect(page.locator('[data-testid=case-list] .item').first()).toBeVisible(); // the list container can appear before its rows
  const total = await page.locator('[data-testid=case-list] .item').count();
  expect(total).toBeGreaterThanOrEqual(5);
  await expect(page.getByTestId('bulk-bar')).toContainText('Nothing selected');
  // Bulk actions act only on ticked cases: with nothing ticked they are disabled.
  await expect(page.getByRole('button', { name: 'Approve selected (0)' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Reject selected (0)' })).toBeDisabled();

  // One case is rejected on its own, as before.
  await page.locator('[data-testid=case-list] .item').first().locator('.itembtn').click();
  await page.getByRole('button', { name: 'Reject', exact: true }).click();
  await page.getByLabel('Rejection reason').fill('Out of scope for this release.');
  await page.getByRole('button', { name: 'Confirm rejection' }).click();
  await expect(pill(page, /^Rejected \(1\)$/)).toBeVisible();

  // Individual selection still works, and Reject selected acts on the selection only; it needs a reason of 10+ characters.
  await page.getByLabel('Select TC-002').check();
  await page.getByLabel('Select TC-003').check();
  await expect(page.getByTestId('bulk-scope')).toContainText('2 of ' + total + ' selected');
  const rejectAll = page.getByRole('button', { name: 'Reject selected (2)' });
  await expect(rejectAll).toBeDisabled();
  await page.getByLabel('Reason for rejecting').fill('too short');
  await expect(rejectAll).toBeDisabled();
  await page.getByLabel('Reason for rejecting').fill('Duplicates another case in the suite.');
  await rejectAll.click();
  await expect(page.getByText('2 rejected.')).toBeVisible();
  await expect(pill(page, /^Rejected \(3\)$/)).toBeVisible();
  await expect(pill(page, new RegExp(`^Needs decision \\(${total - 3}\\)$`))).toBeVisible();
  await expect(page.getByLabel('Select TC-002')).not.toBeChecked();

  // Select all ticks the whole list; Approve selected touches only the cases that still need a decision.
  const selectAll = page.getByLabel('Select all test cases');
  await selectAll.check();
  await expect(page.locator('[data-testid=case-list] input[type=checkbox]:checked')).toHaveCount(total);
  await expect(page.getByTestId('bulk-scope')).toContainText(`${total} of ${total} selected`);
  await expect(page.getByTestId('bulk-scope')).toContainText(`${total - 3} still need a decision`);
  await selectAll.uncheck();
  await expect(page.locator('[data-testid=case-list] input[type=checkbox]:checked')).toHaveCount(0);
  await selectAll.check();
  await page.getByRole('button', { name: `Approve selected (${total - 3})` }).click();
  const notice = page.getByText(/ approved/).filter({ hasText: 'left unchanged' });
  await expect(notice).toContainText('3 already decided (0 approved, 3 rejected) left unchanged.');
  const approved = Number(/^(\d+) approved/.exec((await notice.textContent()) ?? '')?.[1]);
  await expect(pill(page, new RegExp(`^Approved \\(${approved}\\)$`))).toBeVisible();
  await expect(pill(page, /^Rejected \(3\)$/)).toBeVisible(); // the rejections were not overwritten
  await expect(pill(page, new RegExp(`^Needs decision \\(${total - 3 - approved}\\)$`))).toBeVisible();
  await page.locator('[data-testid=case-list] .item').first().locator('.itembtn').click();
  await expect(page.getByTestId('case-detail')).toContainText('Rejected: Out of scope for this release.');
  await expect(page.getByLabel('Select all test cases')).not.toBeChecked();
});
