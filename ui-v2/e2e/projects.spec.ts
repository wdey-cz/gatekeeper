import { expect, test, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

// P.2 project selector. Runs against ui-v2/e2e/fixtureServer.ts, which serves SM1 and the synthetic, test-only sandbox project (the same story
// 1001 in both, each with its own runs and artifact root), and on the next port a Workspace whose sandbox has no Azure DevOps settings, so there
// it is unavailable. Nothing here reaches Azure DevOps; the writes are the remembered project and one held sandbox generation.
const TOKEN = 'e2e-session-token-0123456789abcdefghijklmnop';
const PORT = Number(process.env.SM1_E2E_PORT ?? 5320);
const RUN_A = '20260101T000000Z-aaaaaa';
const SANDBOX_RUN = '20260105T000000Z-eeeeee';
const SHOTS = path.join(process.cwd(), 'test-results', 'p2-screenshots');
test.describe.configure({ mode: 'serial' });

async function signIn(page: Page, origin = '') {
  await page.goto(`${origin}/auth?token=${TOKEN}`);
  await expect(page.getByRole('img', { name: 'Gatekeeper' })).toBeVisible();
}
const selector = (page: Page) => page.getByRole('banner').getByRole('combobox', { name: 'Product' });
const nav = (page: Page, name: string) => page.getByRole('navigation', { name: 'Workflow' }).getByRole('button', { name, exact: true }).click();
const openSettings = async (page: Page) => { await page.getByRole('banner').getByRole('button', { name: 'Settings' }).click(); await expect(page.getByRole('heading', { name: 'Settings' })).toBeVisible(); };
const settingsProject = (page: Page) => page.locator('dl.facts > dd').first();
const shot = async (page: Page, name: string) => { mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: path.join(SHOTS, name) }); };
/** The Gatekeeper project every project request names (Workspace-wide requests name none and are left out). */
function projectHeaders(page: Page): Array<{ url: string; project: string | null }> {
  const seen: Array<{ url: string; project: string | null }> = [];
  page.on('request', (r) => {
    const u = new URL(r.url());
    if (u.pathname.startsWith('/api/') && !u.pathname.startsWith('/api/workspace/')) seen.push({ url: u.pathname, project: r.headers()['x-gatekeeper-project'] ?? null });
  });
  return seen;
}
const pickReviewStory = async (page: Page) => {
  await page.getByTestId('review-story-1001').getByRole('button', { name: 'Review' }).click();
  await expect(page.getByTestId('review-story')).toContainText('Story #1001');
};

test('the header lists the registered projects by name and shows the selected one; every request names it and the choice is remembered', async ({ page }) => {
  const seen = projectHeaders(page);
  await signIn(page);
  await expect(selector(page)).toHaveValue('sm1');
  await expect(selector(page).locator('option')).toHaveText(['SM1', 'Test Product']);
  await expect(page.getByRole('heading', { name: 'New test plan' })).toBeVisible();
  await page.waitForLoadState('networkidle');
  await shot(page, '1-selector-sm1.png');
  expect(seen.length).toBeGreaterThan(0);
  expect(seen.filter((r) => r.project !== 'sm1')).toEqual([]);

  const before = seen.length;
  const remembered = page.waitForResponse((r) => r.url().endsWith('/api/workspace/projects/selected') && r.request().method() === 'PUT');
  await selector(page).selectOption('sandbox');
  expect((await (await remembered).json()).rememberedProject).toBe('sandbox');
  // The layout and the open area stay; the content is the sandbox's.
  await expect(page.getByRole('heading', { name: 'New test plan' })).toBeVisible();
  await expect(page.getByText(/Project "sandbox" has no Azure DevOps configuration: set SANDBOX_ADO_ORG and SANDBOX_ADO_PROJECT/), 'its own ADO settings are named, never ADO_ORG').toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Workflow' }).getByRole('button')).toHaveText(['Generate', 'Review', 'Publish', 'Execute', 'Results']);
  await openSettings(page);
  await expect(settingsProject(page)).toHaveText('Test Product');
  await page.waitForLoadState('networkidle');
  const after = seen.slice(before);
  expect(after.length).toBeGreaterThan(0);
  expect(after.filter((r) => r.project !== 'sandbox')).toEqual([]);
  await shot(page, '2-sandbox-settings.png');
});

test('each project keeps its own story and run: switching back restores them, and the other project shows only its own', async ({ page }) => {
  await signIn(page);
  await nav(page, 'Review');
  await pickReviewStory(page);
  await page.getByRole('combobox', { name: 'Run' }).selectOption(RUN_A);
  await expect(page.getByTestId('current-story')).toHaveText(`Story #1001 · run ${RUN_A}`);

  await selector(page).selectOption('sandbox');
  await expect(page.getByTestId('current-story')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Choose a story to review' })).toBeVisible();
  await pickReviewStory(page);
  await expect(page.getByTestId('current-story')).toHaveText(`Story #1001 · run ${SANDBOX_RUN}`);
  await expect(page.getByTestId('review-run')).toContainText(SANDBOX_RUN);
  await expect(page.getByRole('combobox', { name: 'Run' }), 'one run in the sandbox, so no run chooser').toHaveCount(0);
  await shot(page, '3-sandbox-review.png');

  await selector(page).selectOption('sm1');
  await expect(page.getByTestId('current-story')).toHaveText(`Story #1001 · run ${RUN_A}`);
  await expect(page.getByTestId('review-run')).toContainText(RUN_A);
  await selector(page).selectOption('sandbox');
  await expect(page.getByTestId('current-story')).toHaveText(`Story #1001 · run ${SANDBOX_RUN}`);
});

test('a remembered run or story that is no longer valid is discarded when its project is selected again', async ({ page }) => {
  const sandboxOnly = (handler: Parameters<Page['route']>[1]): Parameters<Page['route']>[1] => (route, request) => (route.request().headers()['x-gatekeeper-project'] === 'sandbox' ? handler(route, request) : route.fallback());
  await signIn(page);
  await selector(page).selectOption('sandbox');
  await nav(page, 'Review');
  await pickReviewStory(page);
  await expect(page.getByTestId('current-story')).toHaveText(`Story #1001 · run ${SANDBOX_RUN}`);

  // The run no longer exists: the story is kept, the run is not.
  await selector(page).selectOption('sm1');
  await page.route('**/api/stories/1001/runs', sandboxOnly((route) => route.fulfill({ json: [] })));
  await selector(page).selectOption('sandbox');
  await expect(page.getByTestId('current-story')).toHaveText('Story #1001');
  await page.unroute('**/api/stories/1001/runs');

  // The story can no longer be resolved: it is discarded, without an error for something the person did not just do.
  await selector(page).selectOption('sm1');
  await page.route('**/api/story/resolve', sandboxOnly((route) => route.fulfill({ status: 404, json: { error: 'Synthetic: story 1001 is gone.' } })));
  await selector(page).selectOption('sandbox');
  await expect(page.getByRole('heading', { name: 'Choose a story to review' })).toBeVisible();
  await expect(page.getByTestId('current-story')).toHaveCount(0);
  await nav(page, 'Generate');
  await expect(page.getByLabel('Story URL or ID')).toHaveValue('');
  await expect(page.getByText('Synthetic: story 1001 is gone.')).toHaveCount(0);
});

test('a late answer for an earlier selection never replaces the current one (SM1 → Sandbox → SM1)', async ({ page }) => {
  let delayed = 0;
  await page.route('**/api/settings', async (route) => {
    if (route.request().headers()['x-gatekeeper-project'] !== 'sm1' || delayed > 0) return route.fallback();
    delayed += 1;
    const res = await route.fetch();
    const body = await res.json();
    await new Promise((resolve) => setTimeout(resolve, 2500));
    return route.fulfill({ response: res, json: { ...body, project: { ...body.project, displayName: 'STALE SM1 ANSWER' } } });
  });
  await signIn(page);
  await selector(page).selectOption('sandbox');
  await selector(page).selectOption('sm1');
  await openSettings(page);
  await expect(settingsProject(page)).toHaveText('SM1');
  await page.waitForTimeout(3500); // the first SM1 selection's answer has arrived by now
  expect(delayed).toBe(1);
  await expect(settingsProject(page)).toHaveText('SM1');
  await expect(page.getByText('STALE SM1 ANSWER')).toHaveCount(0);
});

test('switching during a running job: the job keeps its project, the activity names its owner, and progress polling follows the selection', async ({ page }) => {
  await signIn(page);
  await selector(page).selectOption('sandbox');
  const jobPolls: Array<string | null> = [];
  page.on('request', (r) => { if (/^\/api\/jobs\/J[^/]+$/.test(new URL(r.url()).pathname)) jobPolls.push(r.headers()['x-gatekeeper-project'] ?? null); });
  await page.request.post('/__e2e/hold/on');
  try {
    await page.getByLabel('Story URL or ID').fill('1001');
    await page.getByLabel('Story URL or ID').press('Enter');
    await expect(page.getByTestId('story-check')).toBeVisible();
    await page.getByRole('button', { name: 'Generate test plan' }).click();
    await expect(page.getByRole('button', { name: 'Cancel run' })).toBeVisible();
    const chip = page.getByTestId('workspace-activity');
    await expect(chip).toHaveText('Generating test cases in Test Product');

    await selector(page).selectOption('sm1');
    await expect(chip).toHaveText('Generating test cases in Test Product');
    await expect(page.getByRole('button', { name: 'Generate test plan' })).toBeVisible();
    await page.waitForTimeout(300);
    jobPolls.length = 0;
    await page.waitForTimeout(2000);
    expect(jobPolls, 'the sandbox job is no longer polled from SM1').toEqual([]);
    await shot(page, '4-activity-from-sm1.png');

    await selector(page).selectOption('sandbox');
    await expect(page.getByRole('button', { name: 'Cancel run' })).toBeVisible();
    await expect.poll(() => jobPolls.length).toBeGreaterThan(0);
    expect(jobPolls.filter((p) => p !== 'sandbox')).toEqual([]);
    await page.getByRole('button', { name: 'Cancel run' }).click();
  } finally {
    await page.request.post('/__e2e/hold/off');
  }
  await expect(page.getByTestId('workspace-activity')).toHaveCount(0, { timeout: 15000 });
});

test('each browser tab keeps its own project, and a reload keeps the tab\'s project', async ({ page, context }) => {
  await signIn(page);
  await selector(page).selectOption('sandbox');
  await expect(page.getByRole('heading', { name: 'New test plan' })).toBeVisible();
  const second = await context.newPage();
  const seen = projectHeaders(second);
  await second.goto('/');
  await expect(selector(second)).toHaveValue('sm1');
  await expect(second.getByRole('heading', { name: 'New test plan' })).toBeVisible();
  await second.waitForLoadState('networkidle');
  expect(seen.length).toBeGreaterThan(0);
  expect(seen.filter((r) => r.project !== 'sm1')).toEqual([]);
  await expect(selector(page)).toHaveValue('sandbox');
  await page.reload();
  await expect(selector(page)).toHaveValue('sandbox');
  await openSettings(page);
  await expect(settingsProject(page)).toHaveText('Test Product');
  await second.close();
});

test('an unavailable project shows why, the selector stays usable, and the other project keeps working', async ({ page }) => {
  const other = `http://127.0.0.1:${PORT + 1}`;
  await signIn(page, other);
  await expect(selector(page).locator('option')).toHaveText(['SM1', 'Test Product (unavailable)']);
  await selector(page).selectOption('sandbox');
  await expect(page.getByText(/Product Test Product is not available in this Workspace: .*SANDBOX_ADO_ORG/)).toBeVisible();
  await expect(selector(page)).toBeEnabled();
  await shot(page, '5-unavailable-sandbox.png');
  await selector(page).selectOption('sm1');
  await expect(page.getByRole('heading', { name: 'New test plan' })).toBeVisible();
  await expect(page.getByText(/is not available in this Workspace/)).toHaveCount(0);
});

// P.3: the real registered products, served by the fixture's third Workspace with a synthetic shared Azure DevOps configuration.
test('the real product selector lists only the company products; the ADO project is chosen separately, Portfolio by default, in every product', async ({ page }) => {
  const products = `http://127.0.0.1:${PORT + 2}`;
  await signIn(page, products);
  await expect(selector(page)).toHaveValue('sm1');
  await expect(selector(page).locator('option')).toHaveText(['SM1', 'Nova (execution not set up)', 'Cozeva (execution not set up)', 'UDP (execution not set up)']);
  const ado = page.getByRole('radiogroup', { name: 'ADO project' });
  await expect(ado.getByRole('radio')).toHaveText(['Portfolio', 'Sandbox']);
  await expect(ado.getByRole('radio', { name: 'Portfolio' })).toHaveAttribute('aria-checked', 'true');
  // The list, opened for the picture (a native drop-down is not drawn in a headless screenshot).
  await selector(page).evaluate((s: HTMLSelectElement) => { s.size = 4; });
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, '6-real-products.png'), clip: { x: 0, y: 0, width: 1440, height: 260 } });
  await page.getByTestId('project-select').evaluate((s: HTMLSelectElement) => { s.size = 0; });

  for (const [id, name] of [['nova', 'Nova'], ['cozeva', 'Cozeva'], ['udp', 'UDP']] as const) {
    await selector(page).selectOption(id);
    await expect(page.getByRole('heading', { name: 'New test plan' })).toBeVisible();
    await expect(ado.getByRole('radio')).toHaveText(['Portfolio', 'Sandbox']);
    await expect(ado.getByRole('radio', { name: 'Portfolio' }), `${name}: Portfolio is the default`).toHaveAttribute('aria-checked', 'true');
  }
  // Product UDP with ADO project Sandbox: neither choice decides the other.
  await ado.getByRole('radio', { name: 'Sandbox' }).click();
  await page.getByLabel('Story URL or ID').fill('1001');
  await page.getByLabel('Story URL or ID').press('Enter');
  await expect(page.getByTestId('story-check')).toContainText('#1001 · Sandbox');
  await expect(selector(page)).toHaveValue('udp');
  await shot(page, '7-udp-with-ado-sandbox.png');

  await selector(page).selectOption('nova');
  await openSettings(page);
  await expect(page.getByTestId('settings-product')).toHaveText('Nova');
  await expect(page.getByTestId('settings-ado-source')).toContainText('Shared by every product (ADO_ORG, ADO_PROJECTS (or ADO_PROJECT)) · organization Vatica');
  await expect(page.getByTestId('settings-ado-projects')).toHaveText('Portfolio (default), Sandbox');
  await expect(page.getByTestId('settings-onboarding')).toContainText('No execution environment is set up yet');
  await shot(page, '8-nova-settings.png');
});
