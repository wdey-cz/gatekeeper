import { expect, test, type Page } from '@playwright/test';

// Review story and run selection (Review redesign, Stage R2). Runs against ui-v2/e2e/fixtureServer.ts: synthetic story 1001 with two
// completed runs (A, B) and one failed run (c…), a fake Claude runtime and no external service. Nothing here writes.
const TOKEN = 'e2e-session-token-0123456789abcdefghijklmnop';
const RUN_A = '20260101T000000Z-aaaaaa';
const RUN_B = '20260102T000000Z-bbbbbb';
const RUN_FAILED = '20260103T000000Z-cccccc';
test.describe.configure({ mode: 'serial' });

// Earlier tests on the shared fixture server may have added runs, so the runs are read from the API and never assumed.
const completed = async (page: Page): Promise<string[]> => {
  const body = (await (await page.request.get('/api/review/stories')).json()) as { stories: Array<{ storyId: number; runs: Array<{ runId: string }> }> };
  return body.stories.find((s) => s.storyId === 1001)!.runs.map((r) => r.runId);
};

async function signIn(page: Page) {
  await page.goto(`/auth?token=${TOKEN}`);
  await expect(page.getByRole('img', { name: 'Gatekeeper' })).toBeVisible();
}
const nav = (page: Page, name: string) => page.getByRole('navigation', { name: 'Workflow' }).getByRole('button', { name, exact: true }).click();

test('Review opens on the stories that have a completed run, and never offers a failed run', async ({ page }) => {
  await signIn(page);
  await nav(page, 'Review');
  await expect(page.getByRole('heading', { name: 'Choose a story to review' })).toBeVisible();
  const row = page.getByTestId('review-story-1001');
  await expect(row).toBeVisible();
  await expect(page.getByTestId('review-stories').getByRole('row')).toHaveCount(2); // the header and story 1001
  const api = await page.request.get('/api/review/stories');
  const body = (await api.json()) as { stories: Array<{ storyId: number; runs: Array<{ runId: string }>; latest: { runId: string } }> };
  const ids = body.stories[0].runs.map((r) => r.runId);
  expect(ids).toEqual(expect.arrayContaining([RUN_B, RUN_A]));
  expect(ids).toEqual([...ids].sort().reverse()); // newest first
  expect(JSON.stringify(body)).not.toContain(RUN_FAILED);
});

test('choosing a story selects its newest completed run and names it', async ({ page }) => {
  await signIn(page);
  await nav(page, 'Review');
  await page.getByTestId('review-story-1001').getByRole('button', { name: 'Review' }).click();
  await expect(page.getByTestId('review-story')).toContainText('Story #1001');
  const ids = await completed(page);
  await expect(page.getByTestId('review-run')).toContainText(ids[0]);
  await expect(page.getByTestId('review-run')).toContainText('the newest completed run');
  await expect(page.getByTestId('review-counts')).toContainText('required test data');
  // The run selector lists the completed runs only.
  const options = await page.getByRole('combobox', { name: 'Run' }).locator('option').allTextContents();
  expect(options).toHaveLength(ids.length);
  expect(options.join(' ')).toContain(RUN_A);
  expect(options.join(' ')).not.toContain(RUN_FAILED);
});

test('another completed run can be chosen, and the choice is the run that is reviewed', async ({ page }) => {
  await signIn(page);
  await nav(page, 'Review');
  await page.getByTestId('review-story-1001').getByRole('button', { name: 'Review' }).click();
  const ids = await completed(page);
  await expect(page.getByTestId('review-run')).toContainText(ids[0]);
  await page.getByRole('combobox', { name: 'Run' }).selectOption(RUN_A);
  await expect(page.getByTestId('review-run')).toContainText(RUN_A);
  await expect(page.getByTestId('review-run')).toContainText('an older completed run');
  // The failed run is newer than run A: it is named, and said not to be reviewable.
  await expect(page.getByTestId('review-newer')).toContainText(RUN_FAILED);
  await expect(page.getByTestId('review-newer')).toContainText('cannot be reviewed');
  // The selection follows the story to the other phases.
  await nav(page, 'Execute');
  await nav(page, 'Review');
  await expect(page.getByTestId('review-run')).toContainText(RUN_A);
});

test('Choose another story returns to the list without changing anything', async ({ page }) => {
  await signIn(page);
  await nav(page, 'Review');
  await page.getByTestId('review-story-1001').getByRole('button', { name: 'Review' }).click();
  await expect(page.getByTestId('review-story')).toBeVisible();
  await page.getByRole('button', { name: 'Choose another story' }).click();
  await expect(page.getByRole('heading', { name: 'Choose a story to review' })).toBeVisible();
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.getByTestId('review-story')).toContainText('Story #1001');
  expect((await page.request.get('/api/stories/1001/runs/' + (await completed(page))[0] + '/review')).status()).toBe(200);
});

async function openCases(page: Page): Promise<void> {
  await signIn(page);
  await nav(page, 'Review');
  await page.getByTestId('review-story-1001').getByRole('button', { name: 'Review' }).click();
  await page.getByRole('combobox', { name: 'Run' }).selectOption(RUN_A);
  const start = page.getByRole('button', { name: 'Start review' });
  await expect(start.or(page.getByTestId('case-list'))).toBeVisible();
  if (await start.isVisible()) await start.click();
  await expect(page.locator('[data-testid=case-list] .item').first()).toBeVisible();
}

// ------------------------------------------------------------------------------------------------ Review support

const API = `/api/stories/1001/runs/${RUN_A}`;
type Data = { dataId: string; name: string; valueState: string; value: string | null; appliesTo: string[]; relatedCaseIds: string[] };
const reviewOf = async (page: Page) => (await (await page.request.get(`${API}/review`)).json()) as { gapsRevision: number; testData: Data[]; cases: Array<{ localCaseId: string; dataReadiness: string; missingDataIds: string[] }>; coverage: { summary: { total: number; covered: number; percent: number | null }; rows: Array<{ requirementId: string; status: string }> } };

async function openTab(page: Page, tab: RegExp | string): Promise<void> {
  await signIn(page);
  await nav(page, 'Review');
  await page.getByTestId('review-story-1001').getByRole('button', { name: 'Review' }).click();
  await page.getByRole('combobox', { name: 'Run' }).selectOption(RUN_A);
  await page.getByRole('navigation', { name: 'Review sections' }).getByRole('button', { name: tab }).click();
}

test('Review shows no required test data, readiness or gaps; Review has two sections', async ({ page }) => {
  await openCases(page);
  await expect(page.getByRole('navigation', { name: 'Review sections' }).getByRole('button')).toHaveText([/^Test cases \(\d+\)$/, 'Requirement coverage']);
  await expect(page.getByTestId('case-data')).toHaveCount(0);
  await expect(page.locator('[data-testid^=indicator-]')).toHaveCount(0);
  await expect(page.getByTestId('review-counts')).toHaveCount(0);
  await expect(page.getByRole('main')).not.toContainText(/Required test data|Required Test Data|Clarifications|GAP-[A-Z]-\d+/);
});

test('bulk actions act on ticked cases only, withdraw returns approved cases to a decision, and every decision is in the history', async ({ page }) => {
  await openCases(page);
  await expect(page.getByRole('button', { name: 'Approve selected (0)' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Withdraw selected (0)' })).toBeDisabled();
  // Earlier tests on the shared server may have decided some cases, so the case used here is one that still needs a decision.
  const pending = page.locator('[data-testid=case-list] .item', { hasText: 'Decide' });
  const id = ((await pending.first().locator('.mono').textContent()) ?? '').trim();
  expect(id).toMatch(/^TC-\d{3}$/);
  const others = await page.locator('[data-testid=case-list] .item', { hasText: 'Decide' }).count();
  await page.getByLabel(`Select ${id}`).check();
  await expect(page.getByRole('button', { name: 'Approve selected (1)' })).toBeEnabled();
  await page.getByRole('button', { name: 'Approve selected (1)' }).click();
  await expect(page.getByText(/^1 approved/)).toBeVisible();
  const row = page.locator('[data-testid=case-list] .item', { hasText: id });
  await expect(row).toContainText('Approved');
  await expect(page.locator('[data-testid=case-list] .item', { hasText: 'Decide' })).toHaveCount(others - 1); // nothing else was touched
  await page.getByLabel(`Select ${id}`).check();
  await expect(page.getByRole('button', { name: 'Withdraw selected (1)' })).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Approve selected (0)' })).toBeDisabled(); // an approved case is not approved again
  await page.getByRole('button', { name: 'Withdraw selected (1)' }).click();
  await expect(page.getByText(/^1 approval withdrawn/)).toBeVisible();
  await expect(row).toContainText('Decide');
  await row.locator('.itembtn').click();
  await page.getByTestId('decision-history').getByText(/Decision history/).click();
  const history = page.getByTestId('decision-history');
  await expect(history).toContainText('Approval withdrawn');
  await expect(history).toContainText('Approved by');
});

// ------------------------------------------------------------------------------------------------ Requirement coverage (read only)

test('Requirement coverage is read only; Covered, Not confirmed and Uncovered stay distinct, and the filters work', async ({ page }) => {
  await openTab(page, 'Requirement coverage');
  const cov = page.getByTestId('coverage');
  await expect(cov.getByRole('columnheader')).toHaveText(['Requirement ID', 'Description', 'Linked test cases', 'Coverage status']);
  await expect(page.getByTestId('coverage-pie')).toBeVisible();
  await expect(cov.getByText(/gap/i)).toHaveCount(0);
  const { summary, rows } = (await reviewOf(page)).coverage as { summary: { total: number; covered: number; notConfirmed: number; uncovered: number; percent: number | null }; rows: Array<{ requirementId: string; status: string }> };
  await expect(page.getByTestId('coverage-percent')).toHaveText(summary.percent === null ? 'No requirements in scope' : `${summary.percent}% covered`);
  await expect(page.getByTestId('coverage-counts')).toContainText(`${summary.covered} covered · ${summary.notConfirmed} not confirmed · ${summary.uncovered} uncovered`);
  await expect(cov.locator('tbody tr')).toHaveCount(rows.length);
  // Read only: nothing to type, answer, resolve or approve, and no findings panel.
  await expect(cov.getByRole('textbox')).toHaveCount(0);
  await expect(cov.getByRole('button', { name: /answer|resolve|approve|save/i })).toHaveCount(0);
  await expect(page.getByTestId('findings')).toHaveCount(0);
  const labels: Record<string, string> = { covered: 'Covered', 'not-confirmed': 'Not confirmed', uncovered: 'Uncovered', 'out-of-scope': 'Out of scope' };
  for (const r of rows) {
    const row = cov.locator(`tr[data-target="${r.requirementId}"]`);
    await expect(row).toHaveAttribute('data-status', r.status);
    await expect(row.locator('td').nth(3)).toContainText(labels[r.status]);
    if (r.status === 'not-confirmed') await expect(row.locator('td').nth(3)).not.toContainText('Uncovered'); // never presented as Uncovered
  }
  // Each filter shows exactly its own state.
  for (const [tab, status] of [['Uncovered', 'uncovered'], ['Not confirmed', 'not-confirmed']] as const) {
    await cov.getByRole('tab', { name: new RegExp(`^${tab}`) }).click();
    const expected = rows.filter((r) => r.status === status);
    await expect(cov.locator('tbody tr[data-target]')).toHaveCount(expected.length);
    for (const r of expected) await expect(cov.locator(`tr[data-target="${r.requirementId}"]`)).toBeVisible();
  }
  await cov.getByRole('tab', { name: /^All/ }).click();
  await expect(cov.locator('tbody tr')).toHaveCount(rows.length);
});

test('a duplicate finding is a publication concern: not shown in Review, and it did not block approving the cases it names', async ({ page }) => {
  await openCases(page);
  const r = (await (await page.request.get(`${API}/review`)).json()) as { publicationOnlyFindingIds: string[] };
  expect(r.publicationOnlyFindingIds).toEqual(['RV-05']);
  await expect(page.getByTestId('findings')).toHaveCount(0);
  await expect(page.getByRole('main')).not.toContainText('existing-coverage comparison');
  // The fixture approved TC-001 and TC-002 although the duplicate finding names them.
  const w = (await (await page.request.get(`${API}/workspace`)).json()) as { workspace: { cases: Array<{ localCaseId: string; state: string }>; findings: Array<{ findingId: string; resolution: unknown }> } };
  expect(w.workspace.cases.filter((c) => ['TC-001', 'TC-002'].includes(c.localCaseId)).map((c) => c.state)).toEqual(['Approved', 'Approved']);
  expect(w.workspace.findings.find((f) => f.findingId === 'RV-05')?.resolution).toBeNull(); // still unresolved, for Publish
});

// ------------------------------------------------------------------------------------------------ the whole flow

test('full flow: approve a case, see coverage, and Execute offers only approved cases', async ({ page }) => {
  const eligible = async () => ((await (await page.request.get(`${API}/executions`)).json()) as { context: { eligible: Array<{ localCaseId: string }> } }).context.eligible.map((e) => e.localCaseId).sort();
  // 1. Story and run.
  await openCases(page);

  // 2. Approve one case that still needs a decision.
  const pending = page.locator('[data-testid=case-list] .item', { hasText: 'Decide' });
  if ((await pending.count()) > 0) {
    const id = ((await pending.first().locator('.mono').textContent()) ?? '').trim();
    await page.getByLabel(`Select ${id}`).check();
    await page.getByRole('button', { name: 'Approve selected (1)' }).click();
    await expect(page.locator('[data-testid=case-list] .item', { hasText: id })).toContainText('Approved');
    expect(await eligible()).toContain(id);
  }

  // 3. Coverage is shown, read only.
  await page.getByRole('navigation', { name: 'Review sections' }).getByRole('button', { name: 'Requirement coverage' }).click();
  await expect(page.getByTestId('coverage-pie')).toBeVisible();

  // 4. Execute may use exactly the approved cases.
  await page.getByRole('navigation', { name: 'Review sections' }).getByRole('button', { name: /^Test cases/ }).click();
  const approvedInUi = await page.locator('[data-testid=case-list] .item', { hasText: 'Approved' }).locator('.mono').allTextContents();
  expect(await eligible()).toEqual(approvedInUi.map((x) => x.trim()).sort());
});

test('Test cases offers an Azure DevOps import export with its count, the cases left out, and the import file', async ({ page }) => {
  await openCases(page);
  const panel = page.getByTestId('export-ado-panel');
  await expect(panel).toBeVisible();
  await expect(page.getByTestId('export-count')).toContainText(/\d+ exportable · \d+ left out · \d+ not approved/);
  const base = `/api/stories/1001/runs/${RUN_A}/workspace`;
  const summary = (await (await page.request.get(`${base}/export`)).json()) as { included: string[]; skipped: Array<{ localCaseId: string; reason: string }> };
  await expect(page.getByTestId('export-ado')).toHaveCount(1);
  if (summary.included.length === 0) {
    await expect(page.getByTestId('export-ado')).toBeDisabled();
    expect((await page.request.get(`${base}/export.csv?profile=import`)).status()).toBe(409);
  } else {
    await expect(page.getByTestId('export-ado')).toBeEnabled();
    const [download] = await Promise.all([page.waitForEvent('download'), page.getByTestId('export-ado').click()]);
    expect(download.suggestedFilename()).toBe(`gatekeeper-1001-${RUN_A}-ado-import.csv`);
    const body = await (await page.request.get(`${base}/export.csv?profile=import`)).text();
    expect(body).toContain('ID,Work Item Type,Title,Test Step,Step Action,Step Expected,Area Path,Assigned To,State,Priority,Description');
    expect(body).toContain(',Design,');
  }
  if (summary.skipped.length > 0) {
    await panel.getByTestId('export-skipped').locator('summary').click();
    await expect(panel.getByTestId('export-skipped')).toContainText(summary.skipped[0].reason);
  }
  expect((await page.request.get(`${base}/export.csv?profile=bogus`)).status()).toBe(400);
});

