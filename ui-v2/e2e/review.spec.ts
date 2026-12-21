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
  // Gaps other than analysis assumptions are not shown in coverage; assumptions can be answered here (below).
  await expect(cov).not.toContainText(/GAP-[QUCFW]-\d+/);
  const { summary, rows } = (await reviewOf(page)).coverage as { summary: { total: number; covered: number; notConfirmed: number; uncovered: number; percent: number | null }; rows: Array<{ requirementId: string; status: string }> };
  await expect(page.getByTestId('coverage-percent')).toHaveText(summary.percent === null ? 'No requirements in scope' : `${summary.percent}% covered`);
  await expect(page.getByTestId('coverage-counts')).toContainText(`${summary.covered} covered · ${summary.notConfirmed} not confirmed · ${summary.uncovered} uncovered`);
  await expect(cov.locator('tbody tr')).toHaveCount(rows.length);
  // The coverage itself is read only: the only inputs and buttons are those of assumption answers, and there is no findings panel.
  await expect(cov.getByRole('textbox')).toHaveCount(await cov.locator('.assumption textarea').count());
  await expect(cov.getByRole('button', { name: /resolve|approve/i })).toHaveCount(0);
  await expect(cov.getByRole('button', { name: /answer|save/i })).toHaveCount(await cov.locator('.assumption').getByRole('button', { name: /answer|save/i }).count());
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


// ------------------------------------------------------------------------------------------------ assumptions answered under Requirement coverage

// Run D (fixture): GAP-A-01 no case depends on, GAP-A-02 shared by TC-001 and TC-004, GAP-A-03 only TC-001 repeats; TC-005 has a dependency that
// matches no assumption. Every test starts by clearing the answers through the API, so the tests do not depend on each other's state.
const RUN_D = '20251231T000000Z-dddddd';
const API_D = `/api/stories/1001/runs/${RUN_D}`;
const ORIGIN = `http://127.0.0.1:${process.env.SM1_E2E_PORT ?? 5320}`;
const LONG_ANSWER = `Confirmed with the product owner: ${'the signed-in reviewer reaches the widget page from the main navigation without any extra permission '.repeat(4)}ReallyLongUnbrokenIdentifierWithoutSpaces_${'x'.repeat(80)}.`;
type ReviewD = {
  gapsRevision: number; gaps: Array<{ gapId: string; kind: string; affectedCaseIds: string[]; answer: { text: string } | null }>;
  cases: Array<{ localCaseId: string; assumptions: Array<{ text: string; gapId: string | null; answered: boolean; linked: { gapId: string } | null }> }>;
  coverage: { rows: Array<{ requirementId: string; status: string; cases: Array<{ localCaseId: string }> }> };
};
const reviewD = async (page: Page) => (await (await page.request.get(`${API_D}/review`)).json()) as ReviewD;
const writeHeaders = async (page: Page) => { const s = (await (await page.request.get('/api/session')).json()) as { csrfHeader: string; csrfToken: string }; return { [s.csrfHeader]: s.csrfToken, Origin: ORIGIN }; };
/** Answers (or, with null, clears) an assumption through the API, as another person would. */
async function apiAnswer(page: Page, gapId: string, text: string | null): Promise<void> {
  const v = await reviewD(page);
  const headers = await writeHeaders(page);
  const r = text === null
    ? await page.request.delete(`${API_D}/review/gaps/${gapId}/answer`, { headers, data: { expectedRevision: v.gapsRevision } })
    : await page.request.post(`${API_D}/review/gaps/${gapId}/answer`, { headers, data: { expectedRevision: v.gapsRevision, answer: text } });
  expect(r.status(), await r.text()).toBe(200);
}
/** Removes a person's link of one case dependency through the API. */
async function apiUnlink(page: Page, localCaseId: string, dependency: string): Promise<void> {
  const v = await reviewD(page);
  const r = await page.request.delete(`${API_D}/review/assumption-links`, { headers: await writeHeaders(page), data: { expectedRevision: v.gapsRevision, localCaseId, dependency } });
  expect(r.status(), await r.text()).toBe(200);
}
const workspaceD = async (page: Page) => ((await (await page.request.get(`${API_D}/workspace`)).json()) as { workspace: { cases: Array<{ localCaseId: string; state: string; revision: number; contentHash: string }> } | null }).workspace;
const sections = (page: Page) => page.getByRole('navigation', { name: 'Review sections' });
const caseItem = (page: Page, id: string) => page.locator('[data-testid=case-list] .item', { hasText: id });
const selectCase = (page: Page, id: string) => caseItem(page, id).locator('.itembtn').click();
const shots = (page: Page, name: string) => page.screenshot({ path: `test-results/ui2-assumptions/${name}.png`, fullPage: true });

async function openD(page: Page, tab: 'Test cases' | 'Requirement coverage'): Promise<void> {
  await signIn(page);
  for (const g of (await reviewD(page)).gaps.filter((x) => x.kind === 'assumption' && x.answer)) await apiAnswer(page, g.gapId, null);
  for (const c of (await reviewD(page)).cases) for (const a of c.assumptions) if (a.linked) await apiUnlink(page, c.localCaseId, a.text);
  await nav(page, 'Review');
  await page.getByTestId('review-story-1001').getByRole('button', { name: 'Review' }).click();
  await page.getByRole('combobox', { name: 'Run' }).selectOption(RUN_D);
  const start = page.getByRole('button', { name: 'Start review' });
  await expect(start.or(page.getByTestId('case-list'))).toBeVisible();
  if (await start.isVisible()) await start.click();
  await expect(page.locator('[data-testid=case-list] .item').first()).toBeVisible();
  if (tab === 'Requirement coverage') await sections(page).getByRole('button', { name: 'Requirement coverage' }).click();
}
const rowStatuses = (page: Page) => page.getByTestId('coverage').locator('tbody tr[data-target]').evaluateAll((rs) => rs.map((r) => `${r.getAttribute('data-target')}:${r.getAttribute('data-status')}`));

test('assumptions appear under each requirement whose linked cases depend on them, Covered rows included, and the rest below the table', async ({ page }) => {
  await openD(page, 'Requirement coverage');
  const v = await reviewD(page);
  const cov = page.getByTestId('coverage');
  const gaps = v.gaps.filter((g) => g.kind === 'assumption');
  // As the backend resolved each case's dependencies (no links exist at this point, so by the same words).
  const casesOf = new Map(gaps.map((g) => [g.gapId, new Set(v.cases.filter((c) => c.assumptions.some((a) => a.gapId === g.gapId)).map((c) => c.localCaseId))]));
  const expectedOf = (r: ReviewD['coverage']['rows'][number]) => gaps.filter((g) => r.cases.some((c) => casesOf.get(g.gapId)!.has(c.localCaseId))).map((g) => g.gapId);
  for (const r of v.coverage.rows) {
    const row = cov.locator(`tr[data-target="${r.requirementId}"]`);
    await expect(row.locator('[data-gap]')).toHaveCount(expectedOf(r).length);
    for (const id of expectedOf(r)) await expect(row.getByTestId(`assumption-${id}`)).toContainText('Unanswered');
  }
  expect(await cov.locator('tbody [data-gap="GAP-A-02"]').count()).toBeGreaterThan(1); // shared by cases of several requirements
  const covered = v.coverage.rows.filter((r) => r.status === 'covered' && expectedOf(r).length > 0);
  expect(covered.length).toBeGreaterThan(0);
  await expect(cov.locator(`tr[data-target="${covered[0].requirementId}"]`).getByText('Assumptions affecting associated test cases')).toBeVisible();
  const unlinked = page.getByTestId('unlinked-assumptions');
  await expect(unlinked.getByRole('heading', { name: 'Assumptions not linked to a requirement' })).toBeVisible();
  await expect(unlinked.locator('[data-gap]')).toHaveCount(1);
  await expect(unlinked.getByTestId('assumption-GAP-A-01')).toContainText('Test data exists.');
  await expect(cov.getByText('Answering this assumption does not change requirement coverage or test case content.').first()).toBeVisible();
  // TC-005's dependency repeats no analysis assumption: it is a case assumption of its own, under TC-005's requirement, labelled as such.
  const d1 = cov.locator('tbody [data-gap="GAP-D-01"]');
  await expect(d1).toHaveCount(1);
  await expect(d1).toContainText('Case assumption: raised by the test cases, not in the requirement analysis');
  await shots(page, '1-coverage-unanswered');
});

test('saving an answer updates every place it is shown and removes only that assumption from the case warnings; approval and coverage are unchanged', async ({ page }) => {
  await openD(page, 'Test cases');
  if (!((await caseItem(page, 'TC-001').textContent()) ?? '').includes('Approved')) {
    await page.getByLabel('Select TC-001').check();
    await page.getByRole('button', { name: 'Approve selected (1)' }).click();
    await expect(caseItem(page, 'TC-001')).toContainText('Approved');
  }
  const wsBefore = (await workspaceD(page))!.cases.map((c) => [c.localCaseId, c.state, c.revision, c.contentHash]);
  await selectCase(page, 'TC-001');
  const warn = page.getByTestId('case-assumptions');
  await expect(warn.getByTestId('case-assumption')).toHaveCount(2);
  await sections(page).getByRole('button', { name: 'Requirement coverage' }).click();
  const cov = page.getByTestId('coverage');
  const statuses = await rowStatuses(page);
  const first = cov.locator('tbody [data-gap="GAP-A-02"]').first();
  await first.getByRole('textbox').fill(LONG_ANSWER);
  await first.getByRole('button', { name: 'Save answer' }).click();
  const all = cov.locator('[data-gap="GAP-A-02"]');
  for (let i = 0; i < (await all.count()); i += 1) {
    await expect(all.nth(i)).toHaveAttribute('data-answered', 'yes');
    await expect(all.nth(i)).toContainText('Answered');
    await expect(all.nth(i).getByTestId('assumption-answer')).toContainText('Confirmed with the product owner');
  }
  await expect(cov.locator('[data-gap="GAP-A-03"]').first()).toHaveAttribute('data-answered', 'no');
  expect(await rowStatuses(page)).toEqual(statuses);
  await shots(page, '2-coverage-answered-long');
  // Back to the test cases: the selection is kept, the answered assumption is no longer outstanding, the other one is.
  await sections(page).getByRole('button', { name: /^Test cases/ }).click();
  await expect(page.getByTestId('case-detail')).toContainText('TC-001');
  await expect(warn.getByTestId('case-assumption')).toHaveCount(1);
  await expect(warn).toContainText('widgets RENDER within two seconds.');
  await expect(warn).not.toContainText('reachable for a signed-in user');
  await shots(page, '3-case-one-outstanding');
  await selectCase(page, 'TC-004');
  await expect(page.getByTestId('case-assumptions')).toHaveCount(0); // its only assumption is answered
  await selectCase(page, 'TC-005');
  await expect(page.getByTestId('case-assumptions')).toContainText('The size threshold for a large widget is not stated.');
  await expect(page.getByTestId('case-assumptions').getByRole('button', { name: 'Answer under Requirement coverage' })).toBeVisible(); // a case assumption is answerable too
  await expect(caseItem(page, 'TC-001')).toContainText('Approved');
  expect((await workspaceD(page))!.cases.map((c) => [c.localCaseId, c.state, c.revision, c.contentHash])).toEqual(wsBefore);
});

test('an answer can be edited and cleared; clearing restores the warnings everywhere and keeps the approval', async ({ page }) => {
  await openD(page, 'Requirement coverage');
  const wsBefore = (await workspaceD(page))!.cases.map((c) => [c.localCaseId, c.state, c.revision, c.contentHash]);
  const cov = page.getByTestId('coverage');
  const statuses = await rowStatuses(page);
  const first = cov.locator('tbody [data-gap="GAP-A-02"]').first();
  await first.getByRole('textbox').fill('Reachable from the main navigation.');
  await first.getByRole('button', { name: 'Save answer' }).click();
  await expect(first).toHaveAttribute('data-answered', 'yes');
  // Edit under another requirement: every instance shows the new answer.
  const last = cov.locator('tbody [data-gap="GAP-A-02"]').last();
  await last.getByRole('button', { name: 'Edit answer' }).click();
  await expect(last.getByRole('textbox')).toHaveValue('Reachable from the main navigation.');
  await last.getByRole('textbox').fill('Reachable from the main navigation and from a direct link.');
  await last.getByRole('button', { name: 'Save answer' }).click();
  await expect(first.getByTestId('assumption-answer')).toContainText('and from a direct link.');
  await expect(cov.getByText('Reachable from the main navigation.', { exact: true })).toHaveCount(0);
  // Clearing needs a deliberate confirmation, then every instance is unanswered again.
  await last.getByRole('button', { name: 'Clear answer' }).click();
  await expect(last.getByTestId('confirm-clear')).toBeVisible();
  await shots(page, '4-confirm-clear');
  await last.getByRole('button', { name: 'Confirm clear' }).click();
  const all = cov.locator('[data-gap="GAP-A-02"]');
  for (let i = 0; i < (await all.count()); i += 1) await expect(all.nth(i)).toHaveAttribute('data-answered', 'no');
  expect(await rowStatuses(page)).toEqual(statuses);
  const gap = (await reviewD(page)).gaps.find((g) => g.gapId === 'GAP-A-02')!;
  expect(gap.answer).toBeNull();
  await sections(page).getByRole('button', { name: /^Test cases/ }).click();
  await selectCase(page, 'TC-004');
  await expect(page.getByTestId('case-assumptions')).toContainText('The widget page is reachable for a signed-in user.');
  await selectCase(page, 'TC-001');
  await expect(page.getByTestId('case-assumptions').getByTestId('case-assumption')).toHaveCount(2);
  expect((await workspaceD(page))!.cases.map((c) => [c.localCaseId, c.state, c.revision, c.contentHash])).toEqual(wsBefore);
});

test('a stale revision shows an error, reloads the latest answers and keeps the unsaved text; empty and over-long answers cannot be saved', async ({ page }) => {
  await openD(page, 'Requirement coverage');
  const cov = page.getByTestId('coverage');
  // Someone else answers another assumption after this page loaded.
  await apiAnswer(page, 'GAP-A-02', 'Answered in another window.');
  const ctl = cov.locator('tbody [data-gap="GAP-A-03"]').first();
  await ctl.getByRole('textbox').fill('My draft for the render time.');
  await ctl.getByRole('button', { name: 'Save answer' }).click();
  await expect(ctl.getByRole('alert')).toContainText('changed the assumption answers since this page loaded');
  await expect(ctl.getByRole('textbox')).toHaveValue('My draft for the render time.');
  await expect(cov.locator('tbody [data-gap="GAP-A-02"]').first().getByTestId('assumption-answer')).toContainText('Answered in another window.');
  await ctl.getByRole('button', { name: 'Save answer' }).click();
  await expect(ctl).toHaveAttribute('data-answered', 'yes');
  await expect(ctl.getByRole('alert')).toHaveCount(0);
  // Limits.
  const unlinked = page.getByTestId('unlinked-assumptions').getByTestId('assumption-GAP-A-01');
  const save = unlinked.getByRole('button', { name: 'Save answer' });
  await expect(save).toBeDisabled();
  await unlinked.getByRole('textbox').fill('   ');
  await expect(save).toBeDisabled();
  await unlinked.getByRole('textbox').fill('x'.repeat(1001));
  await expect(unlinked.getByTestId('answer-count')).toHaveText('1001 / 1000');
  await expect(save).toBeDisabled();
  await unlinked.getByRole('textbox').fill('x'.repeat(1000));
  await expect(save).toBeEnabled();
  await unlinked.getByRole('textbox').fill('');
  const v = await reviewD(page);
  const headers = await writeHeaders(page);
  for (const answer of ['', 'x'.repeat(1001)]) expect((await page.request.post(`${API_D}/review/gaps/GAP-A-01/answer`, { headers, data: { expectedRevision: v.gapsRevision, answer } })).status()).toBe(400);
});

test('"Answer under Requirement coverage" on a test case opens the assumption and puts the cursor in its answer', async ({ page }) => {
  await openD(page, 'Test cases');
  await selectCase(page, 'TC-004');
  await page.getByTestId('case-assumptions').getByRole('button', { name: 'Answer under Requirement coverage' }).click();
  await expect(sections(page).getByRole('button', { name: 'Requirement coverage' })).toHaveAttribute('aria-current', 'page');
  const focused = page.locator('[data-gap="GAP-A-02"] textarea:focus');
  await expect(focused).toHaveCount(1);
  await expect(focused).toBeInViewport();
  await shots(page, '5-navigated');
});

test('a dependency worded differently is linked to an assumption from the test case, moves under its requirement, and the link can be removed', async ({ page }) => {
  await openD(page, 'Test cases');
  await selectCase(page, 'TC-005');
  const warn = page.getByTestId('case-assumptions');
  await warn.getByRole('button', { name: 'Link to an assumption' }).click();
  const choose = warn.getByRole('combobox', { name: /Assumption for TC-005/ });
  const options = await choose.locator('option').allTextContents();
  expect(options.slice(1).every((o) => /^GAP-[AD]-\d+ · /.test(o))).toBe(true);
  expect(options.findIndex((o) => o.startsWith('GAP-A-')), 'analysis assumptions are offered first').toBe(1);
  await choose.selectOption('GAP-A-01');
  await shots(page, '6-link-choose');
  await warn.getByRole('button', { name: 'Link', exact: true }).click();
  await expect(warn).toContainText('Linked to GAP-A-01 by');
  const tc5 = (await reviewD(page)).cases.find((c) => c.localCaseId === 'TC-005')!.assumptions[0];
  expect([tc5.gapId, tc5.linked?.gapId]).toEqual(['GAP-A-01', 'GAP-A-01']);
  // Coverage: GAP-A-01 now sits under TC-005's requirement with the link shown; the replaced case assumption is gone and nothing is unlinked.
  await sections(page).getByRole('button', { name: 'Requirement coverage' }).click();
  const cov = page.getByTestId('coverage');
  const statuses = await rowStatuses(page);
  const a1 = cov.locator('tbody [data-gap="GAP-A-01"]');
  await expect(a1).toHaveCount(1);
  await expect(a1.getByTestId('assumption-links')).toContainText('TC-005 relies on it as');
  await expect(cov.locator('[data-gap="GAP-D-01"]')).toHaveCount(0);
  await expect(page.getByTestId('unlinked-assumptions')).toHaveCount(0);
  // Answering it there clears TC-005's warning.
  await a1.getByRole('textbox').fill('The owner seeds the widget data.');
  await a1.getByRole('button', { name: 'Save answer' }).click();
  await expect(a1).toHaveAttribute('data-answered', 'yes');
  await shots(page, '7-linked-answered');
  await sections(page).getByRole('button', { name: /^Test cases/ }).click();
  await expect(page.getByTestId('case-assumptions')).toHaveCount(0);
  // Removing the link (from the assumption) restores the case assumption and the warning.
  await sections(page).getByRole('button', { name: 'Requirement coverage' }).click();
  await cov.locator('tbody [data-gap="GAP-A-01"]').getByRole('button', { name: 'Remove link' }).click();
  await expect(cov.locator('tbody [data-gap="GAP-D-01"]')).toHaveCount(1);
  await expect(page.getByTestId('unlinked-assumptions').getByTestId('assumption-GAP-A-01')).toBeVisible();
  expect(await rowStatuses(page)).toEqual(statuses);
  await sections(page).getByRole('button', { name: /^Test cases/ }).click();
  await expect(page.getByTestId('case-assumptions')).toContainText('The size threshold for a large widget is not stated.');
});

// Add manual test case. Runs last in this file: it adds a case to run A of the shared fixture server (synthetic data, no external service).
test('a manual test case is created in Review, shown with a Manual badge, approved like any other case, and edited, rejected and restored', async ({ page }) => {
  await signIn(page);
  await nav(page, 'Review');
  await page.getByTestId('review-story-1001').getByRole('button', { name: 'Review' }).click();
  await page.getByRole('combobox', { name: 'Run' }).selectOption(RUN_A);
  const start = page.getByRole('button', { name: 'Start review' });
  await expect(start.or(page.getByTestId('case-list'))).toBeVisible();
  if (await start.isVisible()) await start.click();
  await expect(page.locator('[data-testid=case-list] .item').first()).toBeVisible();
  const items = page.locator('[data-testid=case-list] .item');
  const before = await items.count();
  const generatedBefore = JSON.stringify(((await (await page.request.get(`/api/stories/1001/runs/${RUN_A}/workspace`)).json()) as { workspace: { cases: unknown[] } }).workspace.cases);

  // The form opens and closes, and starts with the defaults.
  await page.getByTestId('add-manual').click();
  const form = page.getByTestId('manual-form');
  await expect(form).toBeVisible();
  await expect(form.getByLabel('Test case ID')).toHaveValue(/^TC-\d{3} \(assigned when saved\)$/);
  await expect(form.getByLabel('Priority')).toHaveValue('3');
  await expect(form.getByLabel('Category')).toHaveValue('positive');
  await expect(form.getByLabel('Product')).not.toHaveValue('');
  await expect(form.getByLabel('Step 1 action')).toBeVisible();
  await expect(form.getByTestId('test-data-editor')).toContainText('No test data');
  await form.getByRole('button', { name: 'Cancel' }).click();
  await expect(form).toHaveCount(0);
  await expect(items).toHaveCount(before);
  await page.getByTestId('add-manual').click();
  await expect(form).toBeVisible();

  // An empty form is not saved, and says why.
  await form.getByTestId('manual-save').click();
  await expect(form.getByTestId('manual-problems')).toContainText('Enter a title.');
  await expect(form.getByTestId('manual-problems')).toContainText('Describe what the test case verifies.');
  await expect(form.getByTestId('manual-problems')).toContainText('Step 1 needs an action.');
  await expect(form.getByTestId('manual-problems')).toContainText('Choose at least one requirement or scenario that this case covers.');
  await expect(form.getByTestId('manual-problems')).toContainText('Add at least one source reference and confirm it.');
  await expect(items).toHaveCount(before);

  // Steps can be added, edited, moved and removed.
  await form.getByLabel('Title', { exact: true }).fill('Widget language switch check');
  await form.getByLabel('Description').fill('The widget shows readable text after the language is switched.');
  await form.getByLabel('Preconditions').fill('The tester is signed in.');
  await form.getByLabel('Step 1 action').fill('Switch the UI language');
  await form.getByLabel('Step 1 expected result').fill('The language changes.');
  await form.getByRole('button', { name: 'Add step' }).click();
  await form.getByLabel('Step 2 action').fill('Open the widget page');
  await form.getByLabel('Step 2 expected result').fill('The widget shows plain readable text.');
  await form.getByRole('button', { name: 'Add step' }).click();
  await form.getByLabel('Step 3 action').fill('Take a note of the heading');
  await expect(form.getByTestId('expected-hint')).toContainText('Step 3 has no expected result');
  await expect(form.getByRole('button', { name: 'Move step 1 up' })).toBeDisabled();
  await expect(form.getByRole('button', { name: 'Move step 3 down' })).toBeDisabled();
  await form.getByRole('button', { name: 'Move step 3 up' }).click();
  await expect(form.getByLabel('Step 2 action')).toHaveValue('Take a note of the heading');
  await expect(form.getByLabel('Step 3 action')).toHaveValue('Open the widget page');
  await form.locator('.step-edit').nth(1).getByRole('button', { name: 'Remove step' }).click();
  await expect(form.locator('.step-edit')).toHaveCount(2);
  await expect(form.getByLabel('Step 2 action')).toHaveValue('Open the widget page');
  await form.getByRole('button', { name: 'Add test data' }).click();
  await form.getByLabel('Test data 1 name').fill('Widget record');
  await form.getByLabel('Test data 1 description').fill('A widget record that the case opens.');
  await form.getByLabel('Test data 1 kind').selectOption('placeholder');

  // The links come from this run's own requirements and scenarios, each with its ID and text; a source reference must be confirmed.
  const targets = form.getByTestId('manual-targets').getByRole('checkbox');
  expect(await targets.count()).toBeGreaterThan(0);
  await expect(form.getByTestId('manual-targets')).toContainText(/(REQ|SCN)-\d+/);
  await expect(form.getByRole('textbox', { name: 'Requirement IDs' })).toHaveCount(0); // no free-text ID can be typed
  await form.getByTestId('manual-save').click();
  await expect(form.getByTestId('manual-problems')).toContainText('Choose at least one requirement or scenario');
  await expect(form.getByTestId('manual-problems')).toContainText('Add at least one source reference and confirm it.');
  await targets.first().check();
  await expect(form.getByTestId('suggested-ref')).toContainText('System.Description');
  await expect(form.getByTestId('manual-ref')).toHaveCount(0); // the suggestion alone adds nothing
  await form.getByRole('button', { name: 'Add as a reference' }).click();
  await expect(form.getByLabel('Reference 1 field')).toHaveValue('System.Description');
  await form.getByTestId('manual-save').click();
  await expect(form.getByTestId('manual-problems')).toContainText('Confirm source reference 1');
  await expect(items).toHaveCount(before);

  // The server still refuses a reference that does not exist, and the form stays open with the reason.
  await form.getByLabel('Reference 1 field').fill('System.NoSuchField');
  await form.getByLabel('Confirm reference 1').check();
  await expect(form.getByTestId('manual-server-errors')).toContainText('is not present on retrieved work item');
  await form.getByTestId('manual-save').click();
  await expect(form).toBeVisible();
  await expect(items).toHaveCount(before);
  await form.getByLabel('Reference 1 field').fill('System.Description');
  await expect(form.getByLabel('Confirm reference 1')).not.toBeChecked(); // a change withdraws the confirmation
  await form.getByLabel('Reference 1 work item').fill('999999');
  await form.getByLabel('Confirm reference 1').check();
  await expect(form.getByTestId('manual-server-errors')).toContainText('was not retrieved in this run');
  await form.getByLabel('Reference 1 work item').fill('1001');
  await form.getByLabel('Confirm reference 1').check();
  await expect(form.getByTestId('manual-server-errors')).toHaveCount(0);

  // Saving adds a draft with a server-assigned ID, a Manual badge and no approval.
  await form.getByTestId('manual-save').click();
  await expect(form).toHaveCount(0);
  await expect(items).toHaveCount(before + 1);
  const row = items.filter({ hasText: 'Widget language switch check' });
  await expect(row.getByText('Manual', { exact: true })).toBeVisible();
  const detail = page.getByTestId('case-detail');
  await expect(detail).toContainText('Widget language switch check');
  await expect(detail.getByText('Manual', { exact: true })).toBeVisible();
  await expect(detail).toContainText('Switch the UI language');
  await expect(detail).toContainText('Widget record');
  await expect(detail).toContainText('Needs decision');
  const saved = (await (await page.request.get(`/api/stories/1001/runs/${RUN_A}/workspace`)).json()) as { workspace: { cases: Array<{ localCaseId: string; origin: string; state: string; case: { title: string; steps: unknown[]; requirementIds: string[]; scenarioIds: string[]; sourceRefs: unknown[] } }> } };
  const mine = saved.workspace.cases.find((c) => c.case.title === 'Widget language switch check')!;
  expect([mine.origin, mine.state, mine.case.steps.length]).toEqual(['manual', 'Draft', 2]);
  expect(mine.case.requirementIds.length + mine.case.scenarioIds.length).toBeGreaterThan(0);
  expect(mine.case.sourceRefs).toEqual([{ workItemId: 1001, field: 'System.Description', section: null, commentId: null }]);
  expect(JSON.stringify(saved.workspace.cases.filter((c) => c.localCaseId !== mine.localCaseId))).toBe(generatedBefore); // the other cases are unchanged

  // It is approved with the same button as every other case.
  await page.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(detail).toContainText('Approved');
  const approved = (await (await page.request.get(`/api/stories/1001/runs/${RUN_A}/workspace`)).json()) as { workspace: { cases: Array<{ localCaseId: string; state: string }> } };
  expect(approved.workspace.cases.find((c) => c.localCaseId === mine.localCaseId)!.state).toBe('Approved');

  // An edit withdraws the approval; the editor can reorder steps and edit the test data of a manual case.
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await expect(page.getByTestId('test-data-editor')).toBeVisible();
  await page.getByRole('button', { name: 'Move step 1 down' }).click();
  await expect(page.getByLabel('Step 1 action')).toHaveValue('Open the widget page');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.getByTestId('case-detail')).toContainText('Needs decision');

  // Reject and restore use the existing actions; nothing is deleted.
  await page.getByRole('button', { name: 'Reject', exact: true }).click();
  await page.getByLabel('Rejection reason').fill('Not needed for this release.');
  await page.getByRole('button', { name: 'Confirm rejection' }).click();
  await expect(page.getByTestId('case-detail')).toContainText('Rejected: Not needed for this release.');
  await page.getByRole('button', { name: 'Restore for review' }).click();
  await expect(page.getByTestId('case-detail')).toContainText('Needs decision');
  await expect(items).toHaveCount(before + 1);
});
