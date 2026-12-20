import { expect, test, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { docx, para } from '../../src/gatekeeper/core/__tests__/fixtures/documents';

// Runs against src/sm1/server/__tests__/e2eFixtureServer.ts: synthetic story 1001 with two runs, a mocked
// Azure DevOps and a fake Claude runtime. The tests share one server, so they run in order.
const TOKEN = 'e2e-session-token-0123456789abcdefghijklmnop';
const SANDBOX_PORT = Number(process.env.SM1_E2E_PORT ?? 5310) + 1;
const RUN_A = '20260101T000000Z-aaaaaa';
const RUN_B = '20260102T000000Z-bbbbbb';

test.describe.configure({ mode: 'serial' });

async function signIn(page: Page) {
  page.on('dialog', (d) => void d.accept('Reviewer decision recorded in the e2e test.'));
  await page.goto(`/auth?token=${TOKEN}`);
  // R.7B.6: the product is identified by the logo (its wordmark, with alt text) and the "Workspace" label.
  await expect(page.getByRole('img', { name: 'Gatekeeper' })).toBeVisible();
  await expect(page.getByTestId('brand')).toContainText('Workspace');
  await expect(page.getByTestId('project')).toHaveText('Project: SM1');
}
async function openStory(page: Page) {
  await signIn(page);
  await page.getByTestId('story-input').fill('1001');
  await page.getByRole('button', { name: 'Open story' }).click();
  await expect(page.getByTestId('selection')).toContainText('1001');
  await expect(page.getByTestId('run-select')).toHaveValue(RUN_B);
}
const tab = (page: Page, id: string) => page.getByTestId(`tab-${id}`).click();

test('refuses access without the session link', async ({ page }) => {
  const res = await page.goto('/');
  expect(res?.status()).toBe(401);
  await expect(page.getByText('This local workspace is protected')).toBeVisible();
  const api = await page.request.get('/api/settings');
  expect(api.status()).toBe(401);
});

test('shows Gatekeeper branding with the SM1 project (Milestone R.1)', async ({ page }) => {
  await signIn(page);
  await expect(page).toHaveTitle('Gatekeeper Workspace');
  await expect(page.getByTestId('project')).toHaveText('Project: SM1');
  await expect(page.getByTestId('project')).toHaveAttribute('title', 'Applications: Orion, Compass');
  await expect(page.getByText('SM1 QA Workspace')).toHaveCount(0);
  const settings = await (await page.request.get('/api/settings')).json();
  expect(settings.product).toEqual({ name: 'Gatekeeper', description: 'Agentic Quality Assurance Framework', version: '0.1.0' });
  expect(settings.project).toMatchObject({ id: 'sm1', displayName: 'SM1', applications: ['Orion', 'Compass'] });
  await expect(page.getByTestId('product-identity')).toHaveText('Agentic Quality Assurance Framework · v0.1.0');
});

test('shows the Cozeva Green theme and the primary logo from the built Workspace (R.7B.6)', async ({ page }) => {
  const logoResponse = page.waitForResponse((r) => /\/assets\/GateKeeper-[^/]+\.webp$/.test(new URL(r.url()).pathname));
  await signIn(page);
  const res = await logoResponse;
  expect(res.status()).toBe(200);
  expect(res.headers()['content-type']).toContain('image/webp');
  const logo = page.getByRole('img', { name: 'Gatekeeper' });
  await expect(logo).toHaveAttribute('src', /^\/assets\/GateKeeper-[^/]+\.webp$/);
  const geometry = await logo.evaluate((img: HTMLImageElement) => {
    const r = img.getBoundingClientRect();
    const box = img.parentElement!.getBoundingClientRect();
    return { complete: img.complete, natural: img.naturalWidth / img.naturalHeight, naturalWidth: img.naturalWidth, rendered: r.width / r.height, height: r.height, img: { top: r.top, left: r.left, width: r.width, height: r.height }, box: { top: box.top, bottom: box.bottom, left: box.left, right: box.right } };
  });
  expect(geometry.complete && geometry.naturalWidth > 0).toBe(true);
  expect(Math.abs(geometry.rendered - geometry.natural)).toBeLessThan(0.02); // not stretched
  expect(geometry.height).toBeGreaterThanOrEqual(30);
  expect(geometry.height).toBeLessThanOrEqual(64); // not oversized
  // The CSS crop removes only transparent padding: the drawn content (about 10-90% wide, 20.5-80% high
  // in the file) stays inside the visible box.
  const { img, box } = geometry;
  expect(box.top).toBeLessThanOrEqual(img.top + img.height * 0.205 + 0.5);
  expect(box.bottom).toBeGreaterThanOrEqual(img.top + img.height * 0.80 - 0.5);
  expect(box.left).toBeLessThanOrEqual(img.left + img.width * 0.103 + 0.5);
  expect(box.right).toBeGreaterThanOrEqual(img.left + img.width * 0.90 - 0.5);

  const theme = await page.evaluate(() => {
    const root = getComputedStyle(document.documentElement);
    const sample = (className: string) => {
      const el = document.createElement('span');
      el.className = className;
      el.textContent = 'x';
      document.body.append(el);
      const s = getComputedStyle(el);
      const out = { color: s.color, background: s.backgroundColor };
      el.remove();
      return out;
    };
    return {
      primary: root.getPropertyValue('--gk-primary').trim(), brand: root.getPropertyValue('--gk-brand').trim(), navy: root.getPropertyValue('--gk-navy').trim(),
      pageBackground: root.backgroundColor,
      headerBackground: getComputedStyle(document.querySelector('header.header')!).backgroundColor,
      ok: sample('badge badge-ok'), warn: sample('badge badge-warn'), bad: sample('badge badge-bad'), info: sample('badge badge-info'), neutral: sample('badge badge-neutral'),
    };
  });
  expect(theme).toMatchObject({ primary: '#4d7c0f', brand: '#73be02', navy: '#0d1b3a', pageBackground: 'rgb(245, 248, 240)', headerBackground: 'rgb(255, 255, 255)' });
  // Semantic statuses keep their own colors, distinct from each other and from the brand green.
  const tones = [theme.ok, theme.warn, theme.bad, theme.info, theme.neutral].map((t) => `${t.color}/${t.background}`);
  expect(new Set(tones).size).toBe(5);
  expect(theme.ok.color).not.toBe('rgb(77, 124, 15)');

  // A disabled primary control looks disabled, not like an enabled green button.
  const open = page.getByRole('button', { name: 'Open story' });
  await page.getByTestId('story-input').fill('');
  await expect(open).toBeDisabled();
  const disabledBg = await open.evaluate((b) => getComputedStyle(b).backgroundColor);
  await page.getByTestId('story-input').fill('1001');
  await expect(open).toBeEnabled();
  const enabledBg = await open.evaluate((b) => getComputedStyle(b).backgroundColor);
  expect(enabledBg).toBe('rgb(77, 124, 15)');
  expect(disabledBg).not.toBe(enabledBg);
});

test('renders sandbox project metadata dynamically and disables unsupported capabilities', async ({ page }) => {
  await page.goto(`http://127.0.0.1:${SANDBOX_PORT}/auth?token=${TOKEN}`);
  await expect(page.getByTestId('project')).toHaveText('Project: Test Product');
  const response = await page.request.get(`http://127.0.0.1:${SANDBOX_PORT}/api/settings`);
  expect(response.ok()).toBeTruthy();
  const settings = await response.json();
  expect(settings.project.registeredProjects).toEqual([{ id: 'sm1', displayName: 'SM1' }, { id: 'nova', displayName: 'Nova' }, { id: 'cozeva', displayName: 'Cozeva' }, { id: 'udp', displayName: 'UDP' }]);
  expect(settings.project.applicationDetails.map((a: { id: string }) => a.id)).toEqual(['catalog', 'orders']);
  expect(settings.project.environments.map((e: { id: string }) => e.id)).toEqual(['integration', 'preview', 'production']);
  expect(settings.project.browser).toMatchObject({ channel: 'chromium', required: true });
  expect(settings.project.capabilities.find((c: { name: string }) => c.name === 'publish').available).toBe(false);
  expect(JSON.stringify(settings.project)).not.toContain('.sandbox.test');
  await expect(page.getByTestId('tab-publish')).toBeDisabled();
  await expect(page.getByTestId('tab-execute')).toBeEnabled();
  const denied = await page.request.get(`http://127.0.0.1:${SANDBOX_PORT}/api/stories/1001/publications`);
  expect(denied.status()).toBe(403);
  expect((await denied.json()).code).toBe('capability-unavailable');
});

test('Settings show canonical configuration names, their sources and conflicts, never values (Milestone R.2)', async ({ page }) => {
  await signIn(page);
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  const c = page.getByTestId('configuration-sources');
  await expect(c).toContainText('GATEKEEPER_MODEL');
  await expect(c).toContainText('configured');
  await expect(c).toContainText('legacy alias SM1_UI_PORT');
  await expect(c).toContainText('Conflicting settings: GATEKEEPER_BROWSER_HEADLESS');
  await expect(c).toContainText('setting(s) use their defaults');
  await expect(c).not.toContainText('e2e-model');
  const settings = await (await page.request.get('/api/settings')).json();
  expect(JSON.stringify(settings.configuration)).not.toContain('e2e-model');
});

test('opens on Generate Test Cases; run detail and diagnostics live in Run Details (Stage 1)', async ({ page }) => {
  await openStory(page);
  // One primary tab replaces Overview, Analyze and Generate; the diagnostics are one secondary tab.
  await expect(page.getByRole('tab')).toHaveCount(7);
  await expect(page.getByTestId('tab-generate')).toHaveText('Generate Test Cases');
  await expect(page.getByTestId('tab-generate')).toHaveAttribute('aria-selected', 'true');
  for (const gone of ['overview', 'analyze']) await expect(page.getByTestId(`tab-${gone}`)).toHaveCount(0);
  await expect(page.getByTestId('generate-button')).toHaveText('Generate Test Cases');
  await expect(page.getByTestId('test-resources-generate')).toBeVisible();
  // A concise summary of the selected run, not the diagnostics.
  await expect(page.getByTestId('run-summary')).toContainText(RUN_B);
  await expect(page.getByTestId('run-summary-headline')).toBeVisible();
  await expect(page.getByTestId('runs')).toHaveCount(0);
  await expect(page.getByTestId('design-readiness')).toHaveCount(0);
  // Everything that used to be on Overview and Analyze is still reachable.
  await page.getByTestId('open-run-details').click();
  await expect(page.getByTestId('details')).toBeVisible();
  await expect(page.getByTestId('overview')).toBeVisible();
  // The analysis-only action stays here; the generation action is no longer duplicated.
  await expect(page.getByTestId('start-analysis')).toBeVisible();
  await expect(page.getByTestId('start-generation')).toHaveCount(0);
  await expect(page.getByTestId('design-readiness')).toBeVisible();
  await page.getByTestId('details-analysis').click();
  await expect(page.getByTestId('analyze')).toBeVisible();
  await expect(page.getByTestId('limits')).toBeVisible();
  // Opening a story and its views never starts Claude.
  expect(await (await page.request.get('/api/jobs')).json()).toEqual([]);
});

test('opens a story and its previous runs without starting Claude', async ({ page }) => {
  await openStory(page);
  await tab(page, 'details');
  const runs = page.getByTestId('runs');
  await expect(runs.locator('tbody tr')).toHaveCount(2);
  await expect(runs).toContainText(RUN_A);
  await expect(page.getByText('This run is incomplete (CLI exit code 3)')).toBeVisible();
  // R.7B.4: design readiness is presented beside, not instead of, the pipeline status.
  await expect(page.getByTestId('readiness-headline')).toContainText('Pipeline incomplete;');
  await expect(page.getByTestId('design-readiness')).toContainText('Human approval');
  const jobs = await (await page.request.get('/api/jobs')).json();
  expect(jobs).toEqual([]);
  await runs.locator('tbody tr', { hasText: RUN_A }).getByRole('button', { name: 'Open' }).click();
  await expect(page.getByTestId('run-select')).toHaveValue(RUN_A);
});

test('shows hostile ticket markup as inert text', async ({ page }) => {
  await openStory(page);
  await tab(page, 'details');
  await expect(page.getByTestId('overview')).toContainText('Widgets show plain text <img src=x onerror=');
  await page.getByTestId('details-analysis').click();
  await expect(page.getByText('Story description with markup <img src=x onerror="window.__pwned=1"><script>', { exact: false })).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)).toBeUndefined();
  expect(await page.locator('main img, main script').count()).toBe(0);
  await expect(page.getByTestId('limits')).toBeVisible();
});

test('creates the workspace, edits a case with validation and comparison, and approval is revoked by editing', async ({ page }) => {
  await openStory(page);
  await tab(page, 'generate');
  await page.getByTestId('create-workspace').click();
  const table = page.getByTestId('case-table');
  await expect(table.locator('tbody tr')).toHaveCount(5);

  await page.getByTestId('row-TC-001').getByRole('button', { name: 'TC-001' }).click();
  const editor = page.getByTestId('case-editor');
  await expect(editor).toBeVisible();
  await expect(editor.getByTestId('validation')).toContainText('Valid');

  // Immediate validation: an unknown requirement is an error and blocks saving.
  const req = editor.getByLabel('Requirement IDs');
  const original = await req.inputValue();
  await req.fill('REQ-999');
  await expect(editor.getByTestId('validation')).toContainText('validation error', { timeout: 5000 });
  await expect(editor.getByTestId('save-draft')).toBeDisabled();
  await req.fill(original);
  await expect(editor.getByTestId('validation')).toContainText('Valid');

  await editor.getByTestId('field-title').fill('Synthetic case 1 (reviewed)');
  await editor.getByTestId('add-step').click();
  const steps = editor.getByTestId('step');
  const n = await steps.count();
  await steps.nth(n - 1).getByPlaceholder('Action').fill('Reload the widget page');
  await steps.nth(n - 1).getByPlaceholder('Expected result (observable)').fill('The widget still shows plain readable text.');
  await editor.getByRole('button', { name: `Move step ${n} up` }).click();
  await expect(steps.nth(n - 2).getByPlaceholder('Action')).toHaveValue('Reload the widget page');
  await editor.getByRole('button', { name: 'Compare with original' }).click();
  await expect(editor.getByTestId('compare')).toContainText('title');
  await expect(editor.getByTestId('compare')).toContainText('steps');
  await expect(editor.getByTestId('validation')).toContainText('Valid');
  await editor.getByTestId('save-draft').click();
  await expect(page.getByTestId('row-TC-001')).toContainText('edited');

  await page.getByTestId('case-editor').getByTestId('approve').click();
  await expect(page.getByTestId('row-TC-001')).toContainText('Approved');
  await page.getByTestId('case-editor').getByTestId('field-title').fill('Synthetic case 1 (reviewed again)');
  await page.getByTestId('case-editor').getByTestId('save-draft').click();
  await expect(page.getByTestId('row-TC-001')).not.toContainText('Approved');
  await expect(page.getByTestId('decision-TC-001')).toContainText('—');
  await expect(page.getByTestId('row-approve-TC-001')).toBeVisible();
});

test('adds a manual case', async ({ page }) => {
  await openStory(page);
  await tab(page, 'generate');
  await page.getByTestId('add-manual').click();
  const editor = page.getByTestId('case-editor');
  await editor.getByTestId('field-title').fill('Manual: widget text after a language switch');
  await editor.getByLabel('Objective').fill('Verify the widget keeps plain text after the UI language changes.');
  await editor.getByLabel('Application').fill('Orion');
  await editor.getByPlaceholder('Action').first().fill('Switch the UI language and open the widget page');
  await editor.getByPlaceholder('Expected result (observable)').first().fill('The widget shows plain readable text in the new language.');
  await editor.getByLabel('Requirement IDs').fill('REQ-001');
  await editor.getByRole('button', { name: 'Add reference' }).click();
  await editor.getByLabel('Disposition rationale').fill('No existing case covers a language switch.');
  await expect(editor.getByTestId('validation')).toContainText('Valid', { timeout: 5000 });
  await editor.getByTestId('save-draft').click();
  await expect(page.getByTestId('row-TC-006')).toContainText('manual');
  await expect(page.getByTestId('decision-TC-006')).toContainText('—');
});

test('resolves a blocking finding by a recorded human decision, then approves eligible cases', async ({ page }) => {
  await openStory(page);
  await tab(page, 'review');
  await expect(page.getByTestId('global-findings')).toBeVisible();
  const finding = page.getByTestId('finding-RV-02');
  await expect(finding).toContainText('major');
  await expect(finding).toContainText('unresolved');
  await finding.getByLabel('Resolution for RV-02').selectOption('dismissed');
  await finding.getByLabel('Rationale for RV-02').fill('The expected result is stated in the acceptance criteria.');
  await finding.getByRole('button', { name: 'Record' }).click();
  await expect(page.getByTestId('finding-RV-02')).toContainText('dismissed');

  await tab(page, 'generate');
  await page.getByLabel('Select TC-003').check();
  await page.getByLabel('Select TC-004').check();
  await page.getByTestId('approve-selected').click();
  await expect(page.getByText('Approved: TC-003, TC-004')).toBeVisible();
  await tab(page, 'review');
  await page.getByTestId('approval-history').locator('summary').click();
  await expect(page.getByTestId('approval-history')).toContainText('Approved · TC-003');
});

test('recalculates coverage after rejecting a case', async ({ page }) => {
  await openStory(page);
  await tab(page, 'coverage');
  const row = page.getByTestId('coverage-table').locator('tbody tr').filter({ has: page.locator('td:nth-child(5)', { hasText: 'TC-005' }) }).first();
  const target = await row.getAttribute('data-testid');
  expect(target).toBeTruthy();
  await tab(page, 'generate');
  await page.getByTestId('row-TC-005').getByRole('button', { name: 'TC-005' }).click();
  await page.getByTestId('case-editor').getByTestId('exclude').click();
  await page.getByTestId('reject-form-reason').fill('Covered by an existing regression case.');
  await page.getByTestId('reject-form-confirm').click();
  await expect(page.getByTestId('row-TC-005')).toContainText('Rejected');
  await tab(page, 'coverage');
  const after = page.getByTestId(target!);
  await expect(after.locator('td:nth-child(9)')).toContainText('TC-005');
  await expect(after.locator('td:nth-child(5)')).not.toContainText('TC-005');
});

test('review decisions are exactly Approve and Reject: reason required, audited, restorable, with no third outcome', async ({ page }) => {
  await openStory(page);
  await tab(page, 'generate');
  const table = page.getByTestId('case-table');
  const cell = (id: string) => page.getByTestId(`decision-${id}`);

  // A case nobody has decided on shows no decision, and offers exactly the two decisions.
  await expect(cell('TC-002')).toContainText('—');
  await expect(page.getByTestId('row-approve-TC-002')).toBeVisible();
  await expect(page.getByTestId('row-exclude-TC-002')).toHaveText('Reject');
  await expect(table).not.toContainText('Pending');
  await expect(table).not.toContainText('Excluded');
  await expect(page.getByTestId('decision-filter').locator('option')).toHaveText(['All decisions', 'Approved', 'Rejected', 'No decision yet']);

  // Reject needs a reason of at least 10 characters (inline, not a browser prompt).
  await page.getByTestId('row-exclude-TC-002').click();
  const confirm = page.getByTestId('row-reject-form-TC-002-confirm');
  await expect(confirm).toBeDisabled();
  await page.getByTestId('row-reject-form-TC-002-reason').fill('too short');
  await expect(confirm).toBeDisabled();
  await page.getByTestId('row-reject-form-TC-002-reason').fill('Covered by an existing regression case.');
  await confirm.click();
  await expect(cell('TC-002')).toContainText('Rejected');
  await expect(page.getByTestId('row-restore-TC-002')).toBeVisible();
  await expect(page.getByTestId('row-approve-TC-002')).toHaveCount(0);
  await expect(page.getByTestId('decision-counts')).toContainText('rejected');

  // The decision filter, and the reviewer's reason in the case editor.
  await page.getByTestId('decision-filter').selectOption('rejected');
  await expect(page.getByTestId('row-TC-002')).toBeVisible();
  await expect(page.getByTestId('row-TC-003')).toHaveCount(0);
  await page.getByTestId('decision-filter').selectOption('none');
  await expect(page.getByTestId('row-TC-002')).toHaveCount(0);
  await page.getByTestId('decision-filter').selectOption('');
  await page.getByTestId('row-TC-002').getByRole('button', { name: 'TC-002' }).click();
  await expect(page.getByTestId('case-editor')).toContainText('Rejected by');
  await expect(page.getByTestId('case-editor')).toContainText('Covered by an existing regression case.');
  await page.getByTestId('case-editor').getByRole('button', { name: 'Close' }).click();

  // The decision is in the existing audit trail, under its friendly name; the Review tab shows who and why.
  await tab(page, 'review');
  await expect(page.getByTestId('review-decision-TC-002')).toContainText('Rejected');
  await expect(page.getByTestId('approval-status')).toContainText('Covered by an existing regression case.');
  await page.getByTestId('approval-history').locator('summary').click();
  await expect(page.getByTestId('approval-history')).toContainText('Rejected · TC-002');
  await expect(page.getByTestId('review')).not.toContainText('case-excluded');

  // Restoring undoes the rejection: the case has no decision again.
  await tab(page, 'generate');
  await page.getByTestId('row-restore-TC-002').click();
  await expect(cell('TC-002')).toContainText('—');
  await expect(cell('TC-002')).not.toContainText('Rejected');

  // Approve, then withdraw: withdrawing is an undo, not a third decision.
  await page.getByTestId('row-approve-TC-002').click();
  await expect(cell('TC-002')).toContainText('Approved');
  await page.getByTestId('row-TC-002').getByRole('button', { name: 'TC-002' }).click();
  await page.getByTestId('case-editor').getByTestId('revoke').click();
  await page.getByTestId('withdraw-form-reason').fill('Needs another look.');
  await page.getByTestId('withdraw-form-confirm').click();
  await expect(cell('TC-002')).not.toContainText('Approved');
  await page.getByTestId('case-editor').getByRole('button', { name: 'Close' }).click();

  // Bulk reject records one reason for every selected case; bulk approve is unchanged.
  await page.getByLabel('Select TC-006').check();
  await page.getByTestId('reject-selected').click();
  await page.getByTestId('reject-selected-form-reason').fill('Manual case is out of scope here.');
  await page.getByTestId('reject-selected-form-confirm').click();
  await expect(cell('TC-006')).toContainText('Rejected');
  await page.getByTestId('row-restore-TC-006').click();
  await expect(cell('TC-006')).toContainText('—');
});

test('shows requirement traceability, the reasoning of a case and an approved-cases CSV, all read-only', async ({ page }) => {
  await openStory(page);
  await tab(page, 'coverage');
  const trace = page.getByTestId('traceability');
  await expect(trace).toBeVisible();
  await expect(trace).toContainText('does not show whether any test was run or passed');
  await expect(trace).not.toContainText('Nothing was saved'); // the map is stored with the test cases (B1), so no computed-view notice
  await expect(page.getByTestId('trace-summary')).toContainText('Needs review');
  await expect(page.getByTestId('trace-REQ-003')).toContainText('Needs review');
  await expect(page.getByTestId('trace-REQ-003')).toContainText('inferred');
  await expect(page.getByTestId('trace-REQ-003')).toContainText('Only cases that depend on assumptions');
  await expect(page.getByTestId('trace-SCN-02')).toContainText('review finding');
  await expect(page.getByTestId('trace-REQ-001')).toContainText('Full');
  await expect(trace).toContainText('Rejected (still shown as mapped here)');

  // Reasoning stays out of the case table and opens on demand in the editor.
  await tab(page, 'generate');
  await expect(page.getByTestId('case-table')).not.toContainText('Depends on an assumption');
  await page.getByTestId('row-TC-005').getByRole('button', { name: 'TC-005' }).click();
  const reasoning = page.getByTestId('case-reasoning');
  await expect(reasoning).toBeVisible();
  await reasoning.locator('summary').click();
  await expect(reasoning).toContainText('Depends on an assumption');
  await expect(page.getByTestId('reasoning-REQ-003')).toContainText('Generator:');
  await page.getByTestId('case-editor').getByRole('button', { name: 'Close' }).click();

  // The export lists only approved, importable cases and leaves out a rejected one.
  await page.getByTestId('export').locator('summary').click();
  const link = page.getByTestId('export-csv');
  await expect(link).toContainText('approved case(s) as CSV');
  await expect(page.getByTestId('export')).toContainText('not been verified against a live import');
  const csv = await page.request.get((await link.getAttribute('href'))!);
  expect(csv.status()).toBe(200);
  expect(csv.headers()['content-disposition']).toContain('attachment');
  const text = await csv.text();
  expect(text).toContain('Work Item Type,Title,Test Step,Step Action,Step Expected,Priority');
  expect(text).toMatch(/^Test Case,.+,1,/m);
  expect(text).not.toContain('Large widget loads in normal time');
});

test('shows run-scoped recorded publication provenance in Execute, without a new tab (R.8B-A)', async ({ page }) => {
  await openStory(page);
  // Contributor concept (PR #1) integrated into the existing Execute tab: no Execution Design tab, no second selector.
  await expect(page.getByRole('tab')).toHaveCount(7);
  await expect(page.getByRole('tab', { name: 'Execution Design' })).toHaveCount(0);
  await tab(page, 'execute');
  const ex = page.getByTestId('execute');
  const prov = ex.getByTestId('exec-provenance');
  await expect(prov.getByTestId('prov-recorded-note')).toContainText('Recorded locally at publication time. Not verified against current Azure DevOps state.');
  await expect(ex.getByTestId('generate-plan')).toBeVisible();
  await expect(ex.getByTestId('exec-eligible')).toBeVisible();

  // RUN_B (selected) has no publication: the records of RUN_A are counted, never substituted.
  await expect(prov.getByTestId('prov-none')).toContainText(RUN_B);
  await expect(prov.getByTestId('prov-none')).toContainText('4 publication record(s) of other runs');
  await expect(prov.locator('[data-testid^="prov-P"]')).toHaveCount(0);
  await expect(prov.getByTestId('prov-unassignable')).toContainText('P20260109T000000Z-a00005');

  // The global run selection drives the section.
  await page.getByTestId('run-select').selectOption(RUN_A);
  await expect(prov.getByTestId('prov-table').locator('tbody tr')).toHaveCount(4);
  const row = (id: string) => prov.getByTestId(`prov-${id}`);
  await expect(row('P20260105T000000Z-a00001')).toContainText('preview');
  await expect(row('P20260105T000000Z-a00001')).toContainText('plan 500 · suite 503');
  await expect(row('P20260105T000000Z-a00001')).toContainText('nothing applied');
  await expect(row('P20260105T000000Z-a00001')).toContainText('2 planned, none published');
  await expect(row('P20260106T000000Z-a00002')).toContainText('approved');
  await expect(row('P20260106T000000Z-a00002')).toContainText('not applied');
  await expect(row('P20260106T000000Z-a00002')).toContainText('nothing applied');
  await expect(row('P20260107T000000Z-a00003')).toContainText('complete');
  await expect(row('P20260107T000000Z-a00003')).toContainText('suite 777 (Old Root > Suite 777)');
  await expect(row('P20260107T000000Z-a00003')).toContainText('2 published, 0 failed, 0 skipped');
  await expect(row('P20260108T000000Z-a00004')).toContainText('invalid');
  await expect(row('P20260108T000000Z-a00004')).toContainText('nothing applied');
  await expect(prov.getByTestId('prov-invalid-P20260108T000000Z-a00004')).toContainText('do not match results schema');
  await expect(prov.locator('.alert-bad').filter({ has: page.getByTestId('prov-invalid-P20260108T000000Z-a00004') })).toHaveCount(1);
  await expect(prov.getByTestId('prov-warning-plans')).toContainText('500, 600');
  await expect(prov.getByTestId('prov-warning-configured')).toContainText('Recorded plan 600 differs from the configured destination plan 500');
  await expect(prov.getByTestId('prov-warning-suites')).toContainText('503');
  await expect(prov.getByTestId('prov-warning-suites')).toContainText('777');
  await expect(prov.locator('.alert-warn').filter({ has: page.getByTestId('prov-warning-suites') })).toHaveCount(1);

  // Back to RUN_B: nothing of RUN_A stays on screen.
  await page.getByTestId('run-select').selectOption(RUN_B);
  await expect(prov.getByTestId('prov-none')).toContainText(RUN_B);
  await expect(prov.locator('[data-testid^="prov-P"]')).toHaveCount(0);
  await expect(prov.getByTestId('prov-warning-plans')).toHaveCount(0);
});

test('manages shared supplementary test resources in Generate Test Cases, apart from a run snapshot (R.8B-B1)', async ({ page }) => {
  await openStory(page);
  await expect(page.getByRole('tab')).toHaveCount(7);
  const open = async (testId: string) => {
    const s = page.getByTestId(testId);
    await s.locator('> summary').click();
    return s;
  };

  // Stage 1: the one shared Test resources section is in the primary tab.
  await tab(page, 'generate');
  const res = await open('test-resources-generate');
  await expect(res.getByTestId('res-row-SR-0001')).toContainText('Synthetic design note');
  await expect(res.getByTestId('res-status-SR-0001')).toContainText('selected');
  await expect(res.getByTestId('res-effective-SR-0001')).toContainText('yes');
  await expect(res.getByTestId('res-effective-SR-0003')).not.toContainText('yes');
  await expect(res.getByTestId('res-accept-SR-0003')).toBeEnabled();
  // A draft is never selectable as input.
  await expect(res.getByTestId('res-select-SR-0003')).toHaveCount(0);
  // Applicability is visible per resource.
  await expect(res.getByTestId('res-row-SR-0001')).toContainText('Generation, Independent review');
  await expect(res.getByTestId('res-row-SR-0002')).toContainText('Execution planning');
  // Built-in knowledge comes from the backend (project profile), not from the UI.
  expect(await res.getByTestId('res-builtin').locator('tbody tr').count()).toBeGreaterThanOrEqual(1);
  // Since R.8B-B3 no type is only planned; the note says what is read and when.
  await expect(res.getByTestId('res-planned')).not.toContainText('Planned, not yet available');
  await expect(res.getByTestId('res-planned')).toContainText('Links are never followed');
  // RUN_B (selected) used no resources; RUN_A has its frozen snapshot, which the current collection never replaces.
  await expect(res.getByTestId('res-snapshot-none')).toBeVisible();
  await page.getByTestId('run-select').selectOption(RUN_A);
  await expect(res.getByTestId('res-frozen-SR-0001')).toContainText('SR-0001 r1');
  await expect(res.getByTestId('res-frozen-SR-0002')).toHaveCount(0);
  await page.getByTestId('run-select').selectOption(RUN_B);

  // Add a draft, accept it, select and deselect it.
  await expect(res.getByTestId('res-row-SR-0002')).toContainText('Synthetic planning note');
  await res.getByTestId('res-add').click();
  const form = res.getByTestId('res-form');
  // Only the functional types are offered (ADO suites since R.8B-B2, external documents since R.8B-B3).
  await expect(form.getByTestId('res-type').locator('option')).toHaveText(['Manual instruction', 'Project knowledge reference', 'Existing ADO test suite', 'External document']);
  await form.getByTestId('res-title').fill('Synthetic UI note');
  await form.getByTestId('res-text').fill('Synthetic UI note: check the empty state with placeholder values.');
  await form.getByTestId('res-save').click();
  await expect(res.getByTestId('res-status-SR-0004')).toContainText('draft');
  await expect(res.getByTestId('res-effective-SR-0004')).not.toContainText('yes');
  await res.getByTestId('res-accept-SR-0004').click();
  await expect(res.getByTestId('res-status-SR-0004')).toContainText('accepted');
  await res.getByTestId('res-select-SR-0004').click();
  await expect(res.getByTestId('res-effective-SR-0004')).toContainText('yes');
  await res.getByTestId('res-deselect-SR-0004').click();
  await expect(res.getByTestId('res-effective-SR-0004')).not.toContainText('yes');
  // Editing an accepted resource creates a new revision that needs its own review.
  await res.getByTestId('res-edit-SR-0004').click();
  await expect(form).toContainText('creates revision 2');
  await form.getByTestId('res-text').fill('Synthetic UI note, revised: check the empty state with placeholder values.');
  await form.getByTestId('res-save').click();
  await expect(res.getByTestId('res-row-SR-0004')).toContainText('r2');
  await expect(res.getByTestId('res-status-SR-0004')).toContainText('draft');
  await expect(res.getByTestId('res-accept-SR-0004')).toHaveText('Accept r2');
  // A credential-like instruction is refused by the backend, never stored.
  await res.getByTestId('res-add').click();
  await form.getByTestId('res-title').fill('Bad note');
  await form.getByTestId('res-text').fill('Use password=Hunter2Hunter2 to sign in.');
  await form.getByTestId('res-save').click();
  await expect(form.getByRole('alert')).toContainText('Error');
  await expect(res.getByTestId('res-row-SR-0005')).toHaveCount(0);
  await form.getByRole('button', { name: 'Cancel' }).click();
  // A registered project knowledge reference: stages where the file is already built in cannot be chosen.
  await res.getByTestId('res-add').click();
  await form.getByTestId('res-type').selectOption('project-knowledge');
  const knowledge = form.getByTestId('res-knowledge');
  const value = await knowledge.locator('option', { hasText: 'built in for Execution planning' }).first().getAttribute('value');
  await knowledge.selectOption(value!);
  await expect(form.getByTestId('res-stage-execution-planning')).toBeDisabled();
  await form.getByTestId('res-title').fill('Synthetic knowledge reference');
  await form.getByTestId('res-save').click();
  await expect(res.getByTestId('res-row-SR-0005')).toContainText(value!);
  await expect(res.getByTestId('res-row-SR-0005')).toContainText('Project knowledge reference');
  await expect(res.getByTestId('res-status-SR-0005')).toContainText('draft');

  // Run Details no longer repeats the section; its analysis view points to the primary tab.
  await tab(page, 'details');
  await page.getByTestId('details-analysis').click();
  await expect(page.getByTestId('analyze')).toContainText('managed in the Generate Test Cases tab');
  await expect(page.getByTestId('test-resources-analyze')).toHaveCount(0);
  // Back in the primary tab the same collection is still there (the section remounts collapsed).
  await tab(page, 'generate');
  const again = page.getByTestId('test-resources-generate');
  if (!(await again.evaluate((d) => (d as HTMLDetailsElement).open))) await again.locator('> summary').click();
  await expect(again.getByTestId('res-row-SR-0004')).toContainText('Synthetic UI note');
  await again.getByTestId('res-retire-SR-0004').click();
  await expect(again.getByTestId('res-status-SR-0004')).toContainText('retired');
});

test('manages resources before any run exists and never shows resources of another story (R.8B-B1)', async ({ page }) => {
  await signIn(page);
  await page.getByTestId('story-input').fill('1002');
  await page.getByRole('button', { name: 'Open story' }).click();
  await expect(page.getByTestId('selection')).toContainText('1002');
  await expect(page.getByTestId('run-select')).toHaveValue('');
  await tab(page, 'generate');
  const res = page.getByTestId('test-resources-generate');
  await res.locator('> summary').click();
  await expect(res).toContainText('No resources for this story');
  await expect(res.getByTestId('res-snapshot')).toHaveCount(0);
  await res.getByTestId('res-add').click();
  await res.getByTestId('res-title').fill('Synthetic early note');
  await res.getByTestId('res-text').fill('Synthetic early note written before any run.');
  await res.getByTestId('res-save').click();
  await expect(res.getByTestId('res-row-SR-0001')).toContainText('Synthetic early note');
  // Switching the story replaces the collection; nothing of story 1002 stays on screen.
  await page.getByTestId('story-input').fill('1001');
  await page.getByRole('button', { name: 'Open story' }).click();
  await expect(page.getByTestId('selection')).toContainText('1001');
  await tab(page, 'generate');
  const other = page.getByTestId('test-resources-generate');
  if (!(await other.evaluate((d) => (d as HTMLDetailsElement).open))) await other.locator('> summary').click();
  await expect(other.getByTestId('res-row-SR-0001')).toContainText('Synthetic design note');
  await expect(other).not.toContainText('Synthetic early note');
});

test('shows inherited and additional resource context in Execute (R.8B-B1)', async ({ page }) => {
  await openStory(page);
  await tab(page, 'execute');
  const ctx = page.getByTestId('exec-resources');
  // The section is keyed by the selected run, so it remounts (collapsed) when the run changes.
  const expand = async () => { if (!(await ctx.evaluate((d) => (d as HTMLDetailsElement).open))) await ctx.locator('> summary').click(); };
  await expand();
  await expect(ctx.getByTestId('exec-res-inherited-none')).toBeVisible();
  await expect(ctx.getByTestId('exec-res-additional-SR-0002')).toContainText('Synthetic planning note');
  await page.getByTestId('run-select').selectOption(RUN_A);
  await expect(ctx.getByTestId('exec-res-inherited-SR-0001')).toContainText('SR-0001 r1');
  await expand();
  await expect(ctx.getByTestId('exec-res-additional-SR-0002')).toBeVisible();
  await expect(ctx.getByTestId('exec-res-additional-SR-0001')).toHaveCount(0);
  await page.getByTestId('run-select').selectOption(RUN_B);
  await expect(ctx.getByTestId('exec-res-inherited-SR-0001')).toHaveCount(0);
  await expand();
  await expect(ctx.getByTestId('exec-res-inherited-none')).toBeVisible();
});

test('adds an existing ADO test suite as a reviewed supplementary resource, never as coverage (R.8B-B2)', async ({ page }) => {
  await openStory(page);
  await expect(page.getByRole('tab')).toHaveCount(7);
  const open = async (testId: string) => {
    const s = page.getByTestId(testId);
    if (!(await s.evaluate((d) => (d as HTMLDetailsElement).open))) await s.locator('> summary').click();
    return s;
  };
  // The primary tab offers the functional type.
  await tab(page, 'generate');
  let res = await open('test-resources-generate');
  await res.getByTestId('res-add').click();
  await expect(res.getByTestId('res-type').locator('option', { hasText: 'Existing ADO test suite' })).toHaveCount(1);
  await res.getByRole('button', { name: 'Cancel' }).click();
  // R.8B-B3: external documents are a functional type now, so nothing is listed as planned.
  await expect(res.getByTestId('res-planned')).not.toContainText('Planned, not yet available');
  await expect(res.getByTestId('res-planned')).not.toContainText('test suite (');

  await tab(page, 'generate');
  res = await open('test-resources-generate');
  // RUN_A's frozen snapshot before anything changes.
  await page.getByTestId('run-select').selectOption(RUN_A);
  const frozenBefore = await res.getByTestId('res-frozen').innerText();
  await res.getByTestId('res-add').click();
  const form = res.getByTestId('res-form');
  await form.getByTestId('res-type').selectOption('ado-suite');
  const suite = form.getByTestId('res-suite-form');
  await expect(suite).toContainText('Not independently verified as coverage of this story.');
  // Nothing is looked up until the user asks; a draft cannot be saved without a reviewed retrieval.
  await expect(suite.getByTestId('res-suite-cases')).toHaveCount(0);
  await form.getByTestId('res-title').fill('Synthetic research mode suite');
  await expect(form.getByTestId('res-save')).toBeDisabled();
  // A URL is refused and never fetched; an unknown suite is reported.
  await suite.getByTestId('res-suite-plan').fill('500');
  await suite.getByTestId('res-suite-ref').fill('https://dev.azure.com/ExampleOrg/ExampleProject/_testPlans/define?planId=500&suiteId=503');
  await suite.getByTestId('res-suite-lookup').click();
  await expect(suite.getByRole('alert')).toContainText('Suite URLs are not supported');
  await suite.getByRole('alert').getByRole('button').click();
  await suite.getByTestId('res-suite-ref').fill('999');
  await suite.getByTestId('res-suite-lookup').click();
  await expect(suite.getByRole('alert')).toContainText('Error');
  await suite.getByRole('alert').getByRole('button').click();
  // Discovery describes the suite's cases (metadata only); a member Azure DevOps does not return cannot be chosen.
  await suite.getByTestId('res-suite-ref').fill('503');
  await suite.getByTestId('res-suite-lookup').click();
  await expect(suite.getByTestId('res-suite-source')).toContainText('Example Test Plan > Orion > Research Mode');
  await expect(suite.getByTestId('res-suite-case-610101')).toContainText('Open the synthetic widget catalogue');
  await expect(suite.getByTestId('res-suite-pick-610109')).toBeDisabled();
  await expect(suite.getByTestId('res-suite-case-610109')).toContainText('Not returned by Azure DevOps');
  // A retrieval with sensitive content is shown with its problem and cannot be saved.
  await suite.getByTestId('res-suite-pick-610105').check();
  await suite.getByTestId('res-suite-retrieve').click();
  await expect(suite.getByTestId('res-suite-unstorable')).toBeVisible();
  await expect(suite.getByTestId('res-suite-problems')).toContainText('possible e-mail address');
  await expect(suite.getByTestId('res-suite-preview')).not.toContainText('synthetic.person@example.com');
  await expect(form.getByTestId('res-save')).toBeDisabled();
  // Select the relevant cases and retrieve their full content explicitly.
  await suite.getByTestId('res-suite-pick-610105').uncheck();
  await expect(suite.getByTestId('res-suite-preview')).toHaveCount(0);
  await suite.getByTestId('res-suite-pick-610101').check();
  await suite.getByTestId('res-suite-pick-610102').check();
  await suite.getByTestId('res-suite-retrieve').click();
  const preview = suite.getByTestId('res-suite-preview');
  await expect(preview.getByTestId('res-suite-preview-610101')).toContainText('yes');
  await expect(preview.getByTestId('res-suite-preview-text')).toContainText('Expected result: The widget name is shown as plain text.');
  await expect(preview.getByTestId('res-suite-preview-text')).toContainText('other members of the suite were not included');
  await expect(preview).not.toContainText('window.injected');
  await form.getByTestId('res-stage-execution-planning').check();
  await form.getByTestId('res-save').click();
  // Saved as a draft: not effective and never accepted automatically.
  const row = res.locator('[data-testid^="res-row-"]', { hasText: 'Synthetic research mode suite' });
  await expect(row).toContainText('Existing ADO test suite');
  await expect(row).toContainText('Suite 503 (Example Test Plan > Orion > Research Mode) · 2 case(s)');
  const id = (await row.getAttribute('data-testid'))!.replace('res-row-', '');
  await expect(res.getByTestId(`res-status-${id}`)).toContainText('draft');
  await expect(res.getByTestId(`res-effective-${id}`)).not.toContainText('yes');
  const details = res.getByTestId(`res-suite-text-${id}`);
  await details.locator('> summary').click();
  await expect(details).toContainText('Retrieved from an existing Azure DevOps test suite as supplementary context.');
  await expect(details).toContainText('610101 rev 4, 610102 rev 4');
  // Accept and select through the existing reviewer controls.
  await res.getByTestId(`res-accept-${id}`).click();
  await expect(res.getByTestId(`res-status-${id}`)).toContainText('accepted');
  await res.getByTestId(`res-select-${id}`).click();
  await expect(res.getByTestId(`res-effective-${id}`)).toContainText('yes');
  // Editing the title only keeps the retrieved content; a refresh with unchanged content records nothing.
  await res.getByTestId(`res-edit-${id}`).click();
  await form.getByTestId('res-suite-refresh').check();
  await form.getByTestId('res-suite-lookup').click();
  await expect(form.getByTestId('res-suite-pick-610101')).toBeChecked();
  await form.getByTestId('res-suite-retrieve').click();
  await expect(form.getByTestId('res-suite-preview')).toBeVisible();
  await form.getByTestId('res-save').click();
  await expect(form.getByRole('alert')).toContainText('No change');
  // A refresh with another selection is a new revision that needs its own review.
  await form.getByTestId('res-suite-pick-610102').uncheck();
  await form.getByTestId('res-suite-retrieve').click();
  await expect(form.getByTestId('res-suite-preview-610101')).toBeVisible();
  await form.getByTestId('res-save').click();
  await expect(row).toContainText('r2');
  await expect(row).toContainText('1 case(s)');
  await expect(res.getByTestId(`res-status-${id}`)).toContainText('draft');
  await expect(res.getByTestId(`res-accept-${id}`)).toHaveText('Accept r2');
  await res.getByTestId(`res-accept-${id}`).click();
  await expect(res.getByTestId(`res-status-${id}`)).toContainText('accepted');
  // The run's frozen snapshot is unchanged by the current collection.
  await expect(res.getByTestId('res-frozen')).toHaveText(frozenBefore);
  await expect(res.getByTestId(`res-frozen-${id}`)).toHaveCount(0);

  // Execute: a new plan would use it as an additional planning resource, attributed as not verified coverage.
  await page.getByTestId('run-select').selectOption(RUN_B);
  await tab(page, 'execute');
  const ctx = await open('exec-resources');
  await expect(ctx.getByTestId(`exec-res-additional-${id}`)).toContainText('existing ADO test suite 503');
  await expect(ctx.getByTestId(`exec-res-additional-${id}`)).toContainText('not verified coverage');
  // Retire it so later tests plan without it.
  await tab(page, 'generate');
  res = await open('test-resources-generate');
  await res.getByTestId(`res-retire-${id}`).click();
  await expect(res.getByTestId(`res-status-${id}`)).toContainText('retired');
});

test('imports an uploaded document and an Azure DevOps Wiki page as reviewed supplementary resources (R.8B-B3)', async ({ page }) => {
  await openStory(page);
  await expect(page.getByRole('tab')).toHaveCount(7);
  const open = async (testId: string) => {
    const s = page.getByTestId(testId);
    if (!(await s.evaluate((d) => (d as HTMLDetailsElement).open))) await s.locator('> summary').click();
    return s;
  };
  await tab(page, 'generate');
  let res = await open('test-resources-generate');
  await page.getByTestId('run-select').selectOption(RUN_A);
  const frozenBefore = await res.getByTestId('res-frozen').innerText();
  // Unavailable providers are shown with their reason, never offered.
  await expect(res.getByTestId('res-doc-unavailable-sharepoint')).toContainText('no approved Microsoft authentication');
  await expect(res.getByTestId('res-doc-unavailable-onedrive')).toContainText('no approved Microsoft authentication');

  await res.getByTestId('res-add').click();
  const form = res.getByTestId('res-form');
  await form.getByTestId('res-type').selectOption('external-document');
  const doc = form.getByTestId('res-doc-form');
  await expect(doc).toContainText('Not verified as authoritative requirements or as coverage of this story.');
  await expect(doc.getByTestId('res-doc-source-sharepoint').locator('input')).toBeDisabled();
  await expect(doc.getByTestId('res-doc-source-onedrive').locator('input')).toBeDisabled();
  await expect(doc.getByTestId('res-doc-source-upload').locator('input')).toBeChecked();
  await form.getByTestId('res-title').fill('Synthetic widget guide (upload)');
  await expect(form.getByTestId('res-save')).toBeDisabled();
  // An unsupported format is refused with nothing stored.
  await doc.getByTestId('res-doc-file').setInputFiles({ name: 'widgets.csv', mimeType: 'text/plain', buffer: Buffer.from('a,b\n1,2\n') });
  await doc.getByTestId('res-doc-read').click();
  await expect(doc.getByRole('alert')).toContainText('files are supported');
  await doc.getByRole('alert').getByRole('button').click();
  // A synthetic DOCX: the whole document is read and shown, markup in its text stays text.
  const body = `${para('Synthetic widget guide', 'Heading1')}${para('The catalogue shows &lt;img src=x onerror="window.injected=1"&gt; as plain text.')}`
    + '<w:tbl><w:tr><w:tc>' + para('Category') + '</w:tc><w:tc>' + para('Count') + '</w:tc></w:tr><w:tr><w:tc>' + para('Gadgets') + '</w:tc><w:tc>' + para('3') + '</w:tc></w:tr></w:tbl>';
  await doc.getByTestId('res-doc-file').setInputFiles({ name: 'widget-guide.docx', mimeType: 'application/octet-stream', buffer: docx(body) });
  await doc.getByTestId('res-doc-read').click();
  const preview = doc.getByTestId('res-doc-preview');
  await expect(preview).toContainText('widget-guide.docx · Word (DOCX)');
  await expect(preview).toContainText('uploaded file widget-guide.docx');
  await expect(preview.getByTestId('res-doc-hash')).toHaveText(/^[0-9a-f]{12}$/);
  await expect(preview.getByTestId('res-doc-preview-text')).toContainText('# Synthetic widget guide');
  await expect(preview.getByTestId('res-doc-preview-text')).toContainText('| Category | Count |');
  await expect(preview.getByTestId('res-doc-preview-text')).toContainText('<img src=x onerror="window.injected=1">');
  expect(await page.evaluate(() => (window as unknown as { injected?: number }).injected)).toBeUndefined();
  await form.getByTestId('res-stage-execution-planning').check();
  await form.getByTestId('res-save').click();
  const row = res.locator('[data-testid^="res-row-"]', { hasText: 'Synthetic widget guide (upload)' });
  await expect(row).toContainText('External document');
  await expect(row).toContainText('Word (DOCX) · widget-guide.docx · uploaded file');
  const id = (await row.getAttribute('data-testid'))!.replace('res-row-', '');
  await expect(res.getByTestId(`res-status-${id}`)).toContainText('draft');
  await expect(res.getByTestId(`res-effective-${id}`)).not.toContainText('yes');
  const details = res.getByTestId(`res-doc-text-${id}`);
  await details.locator('> summary').click();
  await expect(details).toContainText('Imported from an external document as supplementary context.');
  await expect(details).toContainText('the whole document; nothing was selected, summarized or truncated');
  await res.getByTestId(`res-accept-${id}`).click();
  await expect(res.getByTestId(`res-status-${id}`)).toContainText('accepted');
  await res.getByTestId(`res-select-${id}`).click();
  await expect(res.getByTestId(`res-effective-${id}`)).toContainText('yes');

  // A Wiki page of the configured project: a link to another organization is refused and never fetched.
  await res.getByTestId('res-add').click();
  await form.getByTestId('res-type').selectOption('external-document');
  await doc.getByTestId('res-doc-source-ado-wiki').locator('input').check();
  await form.getByTestId('res-title').fill('Synthetic widget catalogue (Wiki)');
  await doc.getByTestId('res-doc-use-link').check();
  await doc.getByTestId('res-doc-link').fill('https://dev.azure.com/OtherOrg/ExampleProject/_wiki/wikis/ExampleProject.wiki/12/Widget-catalogue');
  await doc.getByTestId('res-doc-read').click();
  await expect(doc.getByRole('alert')).toContainText('another Azure DevOps organization or project');
  await doc.getByRole('alert').getByRole('button').click();
  await doc.getByTestId('res-doc-use-link').uncheck();
  await doc.getByTestId('res-doc-wiki').fill('ExampleProject.wiki');
  await doc.getByTestId('res-doc-page').fill('12');
  await doc.getByTestId('res-doc-read').click();
  await expect(doc.getByTestId('res-doc-preview')).toContainText('Azure DevOps Wiki ExampleProject.wiki, page 12 (/Guides/Widget catalogue)');
  await expect(doc.getByTestId('res-doc-notes')).toContainText('child pages; they are not included');
  await form.getByTestId('res-save').click();
  const wikiRow = res.locator('[data-testid^="res-row-"]', { hasText: 'Synthetic widget catalogue (Wiki)' });
  await expect(wikiRow).toContainText('Markdown · Widget catalogue · Wiki page 12');
  const wid = (await wikiRow.getAttribute('data-testid'))!.replace('res-row-', '');
  await expect(res.getByTestId(`res-status-${wid}`)).toContainText('draft');
  // An explicit refresh with unchanged content records nothing.
  await res.getByTestId(`res-edit-${wid}`).click();
  await form.getByTestId('res-doc-refresh').check();
  await expect(doc.getByTestId('res-doc-wiki')).toBeDisabled();
  await doc.getByTestId('res-doc-read').click();
  await expect(doc.getByTestId('res-doc-preview')).toBeVisible();
  await form.getByTestId('res-save').click();
  await expect(form.getByRole('alert')).toContainText('No change');
  await form.getByRole('button', { name: 'Cancel' }).click();
  // The run's frozen snapshot is unchanged by the current collection.
  await expect(res.getByTestId('res-frozen')).toHaveText(frozenBefore);

  // Execute: a new plan would use the accepted upload as an additional planning resource, attributed as not authoritative.
  await page.getByTestId('run-select').selectOption(RUN_B);
  await tab(page, 'execute');
  const ctx = await open('exec-resources');
  await expect(ctx.getByTestId(`exec-res-additional-${id}`)).toContainText('external document widget-guide.docx');
  await expect(ctx.getByTestId(`exec-res-additional-${id}`)).toContainText('not authoritative requirements or coverage');
  // Retire both so later tests plan without them.
  await tab(page, 'generate');
  res = await open('test-resources-generate');
  await res.getByTestId(`res-retire-${id}`).click();
  await expect(res.getByTestId(`res-status-${id}`)).toContainText('retired');
  await res.getByTestId(`res-retire-${wid}`).click();
  await expect(res.getByTestId(`res-status-${wid}`)).toContainText('retired');
});

test('previews and publishes approved cases to a static suite with explicit confirmation', async ({ page }) => {
  await openStory(page);
  await tab(page, 'publish');
  // Nothing can be previewed before a person chooses the publishing destination (plan ID and suite ID).
  const target = page.getByTestId('ado-target');
  await expect(target).toContainText('No test plan and suite are selected');
  await expect(page.getByTestId('preview')).toBeDisabled();
  await expect(page.getByTestId('load-suites')).toBeDisabled();
  await target.getByTestId('target-plan-id').fill('500');
  await target.getByTestId('target-suite-id').fill('502');
  await target.getByTestId('target-lookup').click();
  const found = target.getByTestId('target-preview');
  await expect(found).toContainText('Example Test Plan');
  await expect(found).toContainText('Example Test Plan > Orion');
  await expect(target.getByTestId('target-select')).toBeDisabled();
  await target.getByTestId('target-confirm').fill('Example Test Pla');
  await expect(target.getByTestId('target-select')).toBeDisabled();
  await target.getByTestId('target-confirm').fill('Example Test Plan');
  await target.getByTestId('target-select').click();
  await expect(target.getByTestId('target-plan')).toHaveText('Example Test Plan');
  await expect(target.getByTestId('target-suite')).toHaveText('Example Test Plan > Orion');
  await page.getByTestId('load-suites').click();
  await expect(page.getByTestId('suite-504')).toBeDisabled();
  await expect(page.getByTestId('suite-505')).toBeDisabled();
  await page.getByTestId('suite-503').check();
  await page.getByTestId('preview').click();
  const pub = page.getByTestId('publication');
  await expect(pub.getByTestId('preview-table')).toContainText('TC-003');
  await expect(pub).toContainText('Target suite ID');
  await expect(pub).toContainText('503');
  await pub.getByTestId('approve-plan').click();
  await expect(page.getByTestId('publication')).toContainText('Approved by');
  const confirm = page.getByTestId('confirm-box');
  await expect(confirm.getByTestId('publish-button')).toBeDisabled();
  const id = (await confirm.locator('label code').first().innerText()).trim();
  expect(id).toMatch(/^P\d{8}T\d{6}Z/);
  await expect(confirm).toContainText('Example Test Plan');
  await expect(confirm).toContainText('suite ID 502');
  await confirm.getByTestId('confirm-input').fill(id);
  await expect(confirm.getByTestId('publish-button')).toBeDisabled();
  await confirm.getByTestId('confirm-suite-input').fill('503');
  await expect(confirm.getByTestId('publish-button')).toBeDisabled();
  await confirm.getByTestId('confirm-suite-input').fill('502');
  await confirm.getByTestId('publish-button').click();
  await expect(page.getByTestId('publication-results')).toBeVisible({ timeout: 15000 });
  await expect(page.getByTestId('preview-table')).toContainText('published');
  await expect(page.getByTestId('preview-table')).toContainText('70');
});

test('plans, approves and executes approved cases on Devtest with Edge, and shows read-only results', async ({ page }) => {
  await openStory(page);
  await tab(page, 'execute');
  const ex = page.getByTestId('execute');
  await expect(ex.getByTestId('edge-indicator')).toContainText('Microsoft Edge (msedge)');
  await expect(ex.getByTestId('edge-indicator')).toContainText('158.0.0.0');
  const env = ex.getByTestId('exec-environment');
  await expect(env).toHaveValue('devtest');
  await expect(env.locator('option[value="qastage"]')).toBeEnabled();
  await expect(env.locator('option[value="qastage"]')).toContainText('not live-verified');
  await expect(env.locator('option[value="production"]')).toBeDisabled();
  const eligible = ex.getByTestId('exec-eligible');
  const ids = (await eligible.locator('tbody tr td.mono').allInnerTexts()).map((t) => t.trim());
  expect(ids.length).toBeGreaterThanOrEqual(2);
  await ex.getByTestId('generate-plan').click();
  const table = ex.getByTestId('exec-case-table');
  await expect(table).toBeVisible({ timeout: 15000 });
  await expect(table.locator('tbody tr')).toHaveCount(ids.length);
  await expect(ex.getByTestId('execute-button')).toBeDisabled();
  await expect(ex.getByTestId('exec-counts')).toContainText(`${ids.length} total`);
  await expect(ex.getByTestId('exec-counts')).toContainText('0 approved');
  await expect(ex.getByTestId(`exec-row-${ids[1]}`)).toContainText('PersistentWrite');

  // Bulk approval covers the read-only cases only.
  await ex.getByTestId('approve-read-only').click();
  await expect(ex.getByTestId(`exec-row-${ids[0]}`)).toContainText('Approved');
  await expect(ex.getByTestId(`exec-row-${ids[1]}`)).toContainText('Pending');

  // The write case needs each write and cleanup action approved with its exact side effects.
  await ex.getByTestId(`exec-open-${ids[1]}`).click();
  const detail = ex.getByTestId(`exec-detail-${ids[1]}`);
  await expect(detail.getByTestId('exec-approve-case')).toBeDisabled();
  const create = detail.getByTestId(`action-${ids[1]}-A02`);
  await expect(create.getByTestId(`approve-${ids[1]}-A02`)).toBeDisabled();
  await create.getByText('I accept: creates a note record').click();
  await create.getByTestId(`approve-${ids[1]}-A02`).click();
  await expect(create).toContainText('Approved');
  const cleanup = detail.getByTestId(`action-${ids[1]}-A04`);
  await cleanup.getByText('I accept: archives the note record').click();
  await cleanup.getByTestId(`approve-${ids[1]}-A04`).click();
  await expect(cleanup).toContainText('Approved');
  await detail.getByTestId('exec-approve-case').click();
  await expect(ex.getByTestId(`exec-row-${ids[1]}`)).toContainText('Approved');
  await expect(ex.getByTestId('exec-counts')).toContainText('2 approved');
  await expect(ex.getByTestId('exec-data-policy')).toContainText('version 2');
  const history = ex.getByTestId('exec-history');
  await history.locator('summary').click();
  await expect(history).toContainText('action-approved');

  // Execution: only approved cases run; outcomes come from the backend engine.
  const start = ex.getByTestId('execute-button');
  await expect(start).toBeEnabled();
  await start.click();
  const results = ex.getByTestId('exec-case-results');
  await expect(results.getByTestId(`result-row-${ids[0]}`)).toContainText('Passed', { timeout: 20000 });
  await expect(results.getByTestId(`result-row-${ids[1]}`)).toContainText('Failed');
  await expect(ex.getByTestId('outcome-counts')).toContainText('1 Passed');
  await expect(ex.getByTestId('attempt-status')).toContainText('X001');

  // Results tab: read-only, with an outcome filter and case details including evidence links.
  await tab(page, 'results');
  const rs = page.getByTestId('results-cases');
  await expect(rs.getByTestId(`result-row-${ids[0]}`)).toBeVisible({ timeout: 15000 });
  await rs.getByTestId('outcome-filter').selectOption('Failed');
  await expect(rs.getByTestId(`result-row-${ids[0]}`)).toHaveCount(0);
  await rs.getByTestId(`result-open-${ids[1]}`).click();
  const detail2 = rs.getByTestId(`result-detail-${ids[1]}`);
  await expect(detail2.getByTestId('failure-observation')).toContainText('no defect created');
  await expect(detail2.locator('a[href*="/evidence/EV-"]').first()).toBeVisible();
});

test('shows the publication applied for the selected run as recorded, not as live state (R.8B-A)', async ({ page }) => {
  await openStory(page);
  await tab(page, 'execute');
  const prov = page.getByTestId('exec-provenance');
  // The publish test above applied one publication of RUN_B through the fake writer.
  await expect(prov.getByTestId('prov-table').locator('tbody tr')).toHaveCount(1);
  const row = prov.locator('[data-testid^="prov-P"]');
  await expect(row).toContainText('complete');
  await expect(row).toContainText('approved');
  await expect(row).toContainText('suite 503');
  await expect(row).toContainText('published');
  await expect(prov.getByTestId('prov-recorded-note')).toContainText('not proof of what exists now');
  await expect(prov.getByTestId('prov-P20260107T000000Z-a00003')).toHaveCount(0);
  // Informational only: the per-case mappings and the plan controls are still the Execute tab's own.
  await expect(page.getByTestId('exec-eligible')).toBeVisible();
});

test('shows live job progress and cancels a running Claude job', async ({ page }) => {
  await openStory(page);
  await tab(page, 'details');
  await page.getByTestId('start-analysis').click();
  const panel = page.getByTestId('job-panel').first();
  await expect(panel).toContainText('running');
  await panel.locator('summary').click();
  await expect(panel).toContainText('tool call: mcp__fake__wit_work_item');
  await expect(page.getByTestId('start-analysis')).toBeDisabled();
  await panel.getByTestId('job-cancel').click();
  await page.getByTestId('jobs-toggle').click();
  await expect(page.getByTestId('jobs-drawer')).toContainText('cancelled', { timeout: 15000 });
});

test('R.8C qualification (Stage 1 layout): every tab and Settings render, resources stay shared, unavailable providers stay unavailable', async ({ page }) => {
  await signIn(page);
  await page.getByTestId('story-input').fill('1001');
  await page.getByRole('button', { name: 'Open story' }).click();
  await expect(page.getByTestId('selection')).toContainText('1001');
  await expect(page.getByRole('tab')).toHaveCount(7);
  for (const id of ['generate', 'review', 'coverage', 'publish', 'execute', 'results', 'details']) {
    await tab(page, id);
    // The tab's panel, or its documented empty state (for example no review workspace for this run); never an error.
    await expect(page.getByTestId(id).or(page.locator('main.main > .empty'))).toBeVisible();
    await expect(page.locator('main.main .alert-bad')).toHaveCount(0);
  }
  // One shared collection, in the primary tab; current resources apart from the run's frozen snapshot.
  await tab(page, 'generate');
  const g = page.getByTestId('test-resources-generate');
  if (!(await g.evaluate((d) => (d as HTMLDetailsElement).open))) await g.locator('> summary').click();
  await expect(g.locator('[data-testid^="res-row-"]').first()).toBeVisible(); // wait for the list to load before counting
  await expect(g.getByText('Current resources (used by new runs)')).toBeVisible();
  await expect(g.getByTestId('res-snapshot')).toBeVisible();
  await expect(g.getByTestId('res-doc-unavailable-sharepoint')).toContainText('Not available');
  await expect(g.getByTestId('res-doc-unavailable-onedrive')).toContainText('Not available');
  // Run Details holds the former Analyze view and does not repeat the section.
  await tab(page, 'details');
  await page.getByTestId('details-analysis').click();
  await expect(page.getByTestId('test-resources-analyze')).toHaveCount(0);
  // Recorded publication provenance remains in Execute and is run-scoped.
  await tab(page, 'execute');
  await expect(page.getByTestId('exec-provenance')).toBeVisible();
  await expect(page.getByTestId('exec-resources')).toBeVisible();
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await expect(page.getByTestId('settings')).toBeVisible();
  // One configured Azure DevOps project: the multi-project rows do not appear and the story opens exactly as before.
  await expect(page.getByTestId('settings')).not.toContainText('Test plan per project');
  await expect(page.getByRole('img', { name: 'Gatekeeper' })).toBeVisible();
});

// Milestone 4B.4: result publication, against the isolated result-publication fixture servers (port + 2 with
// writes enabled, port + 3 with writes disabled; one synthetic story and execution, a fake Azure DevOps).
const RESULT_PORT = Number(process.env.SM1_E2E_PORT ?? 5310) + 2;
async function openResults(page: Page, port: number) {
  page.on('dialog', (d) => void d.dismiss());
  await page.goto(`http://127.0.0.1:${port}/auth?token=${TOKEN}`);
  await page.getByTestId('story-input').fill('1001');
  await page.getByRole('button', { name: 'Open story' }).click();
  await expect(page.getByTestId('run-select')).toHaveValue(RUN_A);
  await tab(page, 'results');
  return page.getByTestId('result-publication');
}

test('result publication with writes disabled: the preview works, publication is not offered (4B.4)', async ({ page }) => {
  const rp = await openResults(page, RESULT_PORT + 1);
  await page.getByTestId('results-attempt-select').selectOption('X002');
  await expect(rp).toContainText('ADO writes are off');
  await rp.getByTestId('rp-preview').click();
  await expect(rp.getByTestId('rp-live-TC-001')).toContainText('would-update');
  await expect(rp.getByTestId('rp-confirm')).toHaveCount(0);
  await expect(rp.getByTestId('rp-apply')).toHaveCount(0);
});

test('publishes only the Passed and Failed results of a selected attempt after a read-only preview and typed confirmation (4B.4)', async ({ page }) => {
  const rp = await openResults(page, RESULT_PORT);
  // X001 (Blocked only): nothing to publish, Blocked is never written as Failed.
  await page.getByTestId('results-attempt-select').selectOption('X001');
  await expect(rp.getByTestId('rp-reason')).toContainText('no Passed or Failed');
  await expect(rp.getByTestId('rp-local-TC-001')).toContainText('skipped');
  await expect(rp.getByTestId('rp-preview')).toBeDisabled();

  // X002: Passed and Failed are eligible; NotAutomatable is skipped.
  await page.getByTestId('results-attempt-select').selectOption('X002');
  await expect(rp.getByTestId('rp-destination')).toContainText('test plan 500');
  await expect(rp.getByTestId('rp-counts')).toContainText('1 Passed · 1 Failed · 1 skipped');
  await expect(rp.getByTestId('rp-mappings')).toContainText('2 eligible result(s) mapped · 0 missing or invalid');
  await expect(rp.getByTestId('rp-existing')).toContainText('not published');
  await expect(rp.getByTestId('rp-local-TC-003')).toContainText('no write');

  await rp.getByTestId('rp-preview').click();
  const live = rp.getByTestId('rp-live');
  await expect(live.getByTestId('rp-live-TC-001')).toContainText('Unspecified');
  await expect(live.getByTestId('rp-live-TC-001')).toContainText('would-update');
  await expect(live.getByTestId('rp-live-TC-002')).toContainText('8101');
  await expect(live.getByTestId('rp-live-TC-002')).toContainText('would-update');
  await expect(live.getByTestId('rp-live-TC-003')).toContainText('skipped');
  const apply = rp.getByTestId('rp-apply');
  await expect(apply).toHaveText('Publish 2 results to ADO');
  await expect(apply).toBeDisabled();
  await rp.getByTestId('rp-confirm-input').fill('X001');
  await expect(apply).toBeDisabled();
  await rp.getByTestId('rp-confirm-input').fill('X002');
  await expect(apply).toBeEnabled();
  await apply.click();
  await expect(rp.getByTestId('rp-applied')).toContainText('RP-0001 complete: 2 published and verified');
  await expect(rp.getByTestId('rp-existing')).toContainText('RP-0001 complete');

  // Persisted: after a reload the record is listed and nothing is offered again.
  await page.reload();
  await page.getByTestId('story-input').fill('1001');
  await page.getByRole('button', { name: 'Open story' }).click();
  await tab(page, 'results');
  await page.getByTestId('results-attempt-select').selectOption('X002');
  await expect(rp.getByTestId('rp-existing')).toContainText('RP-0001 complete');
  await expect(rp.getByTestId('rp-local-TC-001')).toContainText('already-published');
  await rp.getByTestId('rp-preview').click();
  await expect(rp.getByTestId('rp-nothing')).toBeVisible();
  await expect(rp.getByTestId('rp-apply')).toHaveCount(0);
});

// Milestone 5: the QA report (PDF) in the Results tab, against the writes-disabled result-publication fixture
// server (port + 3). The report is rendered by the real local renderer; no Azure DevOps request is needed.
test('generates a QA report for an explicitly included attempt and downloads the PDF (Milestone 5)', async ({ page }) => {
  await openResults(page, RESULT_PORT + 1);
  const qa = page.getByTestId('qa-report');
  await page.getByTestId('results-attempt-select').selectOption('X002');
  // The scope starts with the generation run only; the selected attempt is included only on request.
  await expect(qa.getByTestId('report-scope-run')).toHaveText(RUN_A);
  await expect(qa.getByTestId('report-scope-execution')).toContainText('not included');
  await qa.getByTestId('report-include-attempt').check();
  await expect(qa.getByTestId('report-scope-execution')).toContainText('attempt X002');
  await qa.getByTestId('report-generate').click();
  const done = qa.getByTestId('report-generated');
  await expect(done).toContainText(/Gatekeeper-1001-aaaaaa-X002-\d{8}-\d{6}(-\d+)?\.pdf/, { timeout: 60_000 });
  await expect(qa.getByTestId('report-list')).toContainText('X002');
  const [download] = await Promise.all([page.waitForEvent('download'), qa.getByTestId('report-download-latest').click()]);
  expect(download.suggestedFilename()).toMatch(/^Gatekeeper-1001-aaaaaa-X002-\d{8}-\d{6}(-\d+)?\.pdf$/);
  const file = await download.path();
  expect(readFileSync(file).subarray(0, 5).toString('latin1')).toBe('%PDF-');
});
