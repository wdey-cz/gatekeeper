import { expect, test, type Page, type Request } from '@playwright/test';

// Publish (GateKeeper V2), Stage 1: tab order, the editable destination project, the story's source project shown apart from it, the
// `x-gatekeeper-publish-project` header, and the temporary cross-project restriction. Runs against ui-v2/e2e/fixtureServer.ts (synthetic
// story 1001, no Azure DevOps, fake Claude). The Azure DevOps settings and the story's project are supplied by route mocks, so no
// external service is contacted and nothing is written. The server does not use the new header yet; these tests do not claim it does.
const TOKEN = 'e2e-session-token-0123456789abcdefghijklmnop';
test.describe.configure({ mode: 'serial' });

async function signIn(page: Page) {
  await page.goto(`/auth?token=${TOKEN}`);
  await expect(page.getByRole('img', { name: 'Gatekeeper' })).toBeVisible();
}
const nav = (page: Page, name: string) => page.getByRole('navigation', { name: 'Workflow' }).getByRole('button', { name, exact: true }).click();

/** Two configured projects and a story generated under the first; the destination lookup answers "available, nothing selected". */
async function mockAdo(page: Page, seen: Request[]) {
  await page.route('**/api/settings', async (route) => {
    const real = (await (await route.fetch()).json()) as Record<string, unknown>;
    await route.fulfill({ json: { ...real, ado: { organization: 'synthetic-org', project: 'Sandbox', patConfigured: true, writesEnabled: false }, adoError: null, adoProjects: [{ project: 'Sandbox' }, { project: 'Portfolio' }], multiProject: true, actorAuthorized: true } });
  });
  await page.route('**/api/story/resolve', (route) => route.fulfill({ json: { storyId: 1001, project: 'Sandbox', input: '1001' } }));
  await page.route('**/api/stories/1001/runs/*/ado-target', (route) => { seen.push(route.request()); return route.fulfill({ json: { selection: null, locked: false, lockedReason: null, adoAvailable: true, writesEnabled: false } }); });
  await page.route('**/api/stories/1001/publications', (route) => { seen.push(route.request()); return route.fulfill({ json: [] }); });
}

/** Opens story 1001 in Review (starting its review workspace when needed) so that Publish has a run to show. */
async function openPublish(page: Page) {
  await signIn(page);
  await nav(page, 'Review');
  await page.getByTestId('review-story-1001').getByRole('button', { name: 'Review' }).click();
  const start = page.getByRole('button', { name: 'Start review' });
  await expect(start.or(page.getByTestId('case-list'))).toBeVisible();
  if (await start.isVisible()) await start.click();
  await expect(page.getByTestId('case-list')).toBeVisible();
  await nav(page, 'Publish');
  await expect(page.getByTestId('publish-project')).toBeVisible();
}
const radio = (page: Page, name: string) => page.getByTestId('publish-project').getByRole('radio', { name, exact: true });

test('the workflow order is Generate, Review, Publish, Execute, Results', async ({ page }) => {
  await signIn(page);
  await expect(page.getByRole('navigation', { name: 'Workflow' }).getByRole('button')).toHaveText(['Generate', 'Review', 'Publish', 'Execute', 'Results']);
});

test('Publish offers the configured projects, defaults to the story\'s source project and shows it as source information', async ({ page }) => {
  const seen: Request[] = [];
  await mockAdo(page, seen);
  await openPublish(page);
  await expect(page.getByTestId('publish-project').getByRole('radio')).toHaveText(['Sandbox', 'Portfolio']);
  await expect(radio(page, 'Sandbox')).toHaveAttribute('aria-checked', 'true');
  await expect(radio(page, 'Portfolio')).toHaveAttribute('aria-checked', 'false');
  await expect(page.getByTestId('source-project')).toContainText('Source ADO project (where this story was generated): Sandbox');
  // Same project: no restriction notice, and the existing destination step is usable.
  await expect(page.getByText('Cross-project publishing is not supported yet')).toHaveCount(0);
  await page.getByLabel('Test plan ID').fill('11');
  await page.getByLabel('Parent suite ID').fill('22');
  await expect(page.getByRole('button', { name: 'Look up in Azure DevOps' })).toBeEnabled();
  // The destination is sent next to, not instead of, the source-project header, on publishing requests.
  const target = seen.find((r) => /\/ado-target$/.test(new URL(r.url()).pathname));
  expect(target).toBeTruthy();
  expect(target!.headers()['x-gatekeeper-publish-project']).toBe('Sandbox');
  expect(target!.headers()['x-gatekeeper-ado-project']).toBe('Sandbox');
});

test('choosing another destination project keeps Generate\'s project and the source project, and the whole workflow stays available', async ({ page }) => {
  const seen: Request[] = [];
  const posts: Array<{ path: string; publish: string | undefined; source: string | undefined }> = [];
  page.on('request', (r) => { if (r.method() !== 'GET') posts.push({ path: new URL(r.url()).pathname, publish: r.headers()['x-gatekeeper-publish-project'], source: r.headers()['x-gatekeeper-ado-project'] }); });
  await mockAdo(page, seen);
  await page.route('**/api/stories/1001/runs/*/ado-target/preview', (route) => route.fulfill({ json: { planId: 11, planName: 'Portfolio Plan', suite: { id: 22, path: 'Plan/Parent', type: 'staticTestSuite' }, warnings: [], unchanged: false, previewSha256: 'a'.repeat(64) } }));
  await openPublish(page);

  await radio(page, 'Portfolio').click();
  await expect(radio(page, 'Portfolio')).toHaveAttribute('aria-checked', 'true');
  await expect(radio(page, 'Sandbox')).toHaveAttribute('aria-checked', 'false');
  // The source project is provenance: it still says Sandbox. The note says where the cases will go; nothing is switched off.
  await expect(page.getByTestId('source-project')).toContainText('Sandbox');
  await expect(page.getByTestId('publish-project')).toContainText('published into Portfolio, not the story\'s source project (Sandbox)');
  await page.getByLabel('Test plan ID').fill('11');
  await page.getByLabel('Parent suite ID').fill('22');
  await expect(page.getByRole('button', { name: 'Look up in Azure DevOps' })).toBeEnabled();
  await page.getByRole('button', { name: 'Look up in Azure DevOps' }).click();
  await expect(page.getByTestId('target-preview')).toContainText('Portfolio Plan');
  // The lookup went out with the destination in the new header and the story's project in the existing one.
  const lookup = posts.find((p) => /ado-target\/preview$/.test(p.path));
  expect(lookup).toBeTruthy();
  expect(lookup!.publish).toBe('Portfolio');
  expect(lookup!.source).toBe('Sandbox');
  // Preview publication stays unavailable until a destination is saved: nothing was written.
  await expect(page.getByRole('button', { name: 'Preview publication' })).toBeDisabled();
  expect(posts.filter((p) => /\/(?:ado-target|publications|workspace\/destination)/.test(p.path) && !/ado-target\/preview$/.test(p.path))).toEqual([]);

  // Generate's own choice was not changed by Publish.
  await nav(page, 'Generate');
  await expect(page.getByRole('radiogroup', { name: /ADO project/ }).getByRole('radio', { name: 'Sandbox', exact: true })).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByRole('radiogroup', { name: /ADO project/ }).getByRole('radio', { name: 'Portfolio', exact: true })).toHaveAttribute('aria-checked', 'false');
});

test('a saved destination in another project is not used for the chosen project, and the choice follows it when the run is opened', async ({ page }) => {
  const seen: Request[] = [];
  await mockAdo(page, seen);
  const saved = { selection: { revision: 1, content: { organization: 'synthetic-org', project: 'Portfolio', planId: 11, planName: 'Portfolio Plan', suiteId: 22, suitePath: 'Plan/Parent' } }, locked: false, lockedReason: null, adoAvailable: true, writesEnabled: false };
  await page.route('**/api/stories/1001/runs/*/ado-target', (route) => { seen.push(route.request()); return route.fulfill({ json: saved }); });
  await openPublish(page);
  // The run's saved destination is in Portfolio, so the choice follows it once.
  await expect(radio(page, 'Portfolio')).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByTestId('target-plan')).toHaveText('Portfolio Plan');
  await expect(page.getByTestId('source-project')).toContainText('Sandbox');
  // Choosing Sandbox instead: the Portfolio destination is shown as not used, and a new lookup is offered.
  await radio(page, 'Sandbox').click();
  await expect(page.getByTestId('target').getByText('is in project Portfolio, not Sandbox')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Look up in Azure DevOps' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Preview publication' })).toBeDisabled();
});

test('the publication preview names the destination project, the child suite and the cases, and writes nothing', async ({ page }) => {
  const seen: Request[] = [];
  const writes: string[] = [];
  page.on('request', (r) => { if (r.method() !== 'GET' && /\/(?:publications|ado-target|workspace\/destination)/.test(r.url())) writes.push(`${r.method()} ${new URL(r.url()).pathname}`); });
  await mockAdo(page, seen);
  const saved = { selection: { revision: 1, contentSha256: 'b'.repeat(64), content: { organization: 'synthetic-org', project: 'Portfolio', planId: 11, planName: 'Portfolio Plan', suiteId: 22, suitePath: 'Portfolio Plan/Parent' } }, locked: false, lockedReason: null, adoAvailable: true, writesEnabled: false };
  await page.route('**/api/stories/1001/runs/*/ado-target', (route) => route.fulfill({ json: saved }));
  await page.route('**/api/stories/1001/publications', async (route) => {
    const chip = (await page.getByTestId('current-story').textContent()) ?? '';
    const runId = /run (\S+)/.exec(chip)?.[1] ?? '';
    return route.fulfill({ json: [{ publicationId: 'PUB-TEST', createdAt: null, generationRunId: runId, status: 'preview', valid: true, cases: 1, approved: false }] });
  });
  await page.route('**/api/stories/1001/publications/PUB-TEST', (route) => route.fulfill({ json: {
    planSha256: 'c'.repeat(64), approval: null, results: null,
    plan: {
      publicationId: 'PUB-TEST', storyId: 1001,
      destination: { planName: 'Portfolio Plan', planId: 11, parentSuite: { id: 22, path: 'Portfolio Plan/Parent' }, suite: null, proposedSuite: { name: '1001 - Show widget as readable text', parentPath: 'Portfolio Plan/Parent' } },
      cases: [{ localCaseId: 'TC-001', title: 'Widget text is readable', action: 'create', adoTestCaseIds: [], relationship: { status: 'required', rel: null }, suiteAssignment: 'new', notes: [], extend: null }],
      blockers: [], warnings: ['The story is in project Sandbox; the destination plan is in project Portfolio. Links will cross projects.'],
      writes: { suiteCreation: true, createWorkItems: 1, extendWorkItems: 0, links: 1, suiteAssignments: 1 },
      excluded: [], notIncluded: [{ localCaseId: 'TC-002', state: 'NeedsReview', reason: 'not approved' }],
    },
  } }));
  await openPublish(page);
  const plan = page.getByTestId('plan');
  await expect(plan).toBeVisible();
  await expect(page.getByTestId('plan-project')).toContainText('Destination ADO project Portfolio');
  await expect(plan).toContainText('Portfolio Plan/Parent/1001 - Show widget as readable text (new)');
  await expect(plan).toContainText('Will create 1');
  await expect(plan).toContainText('Links will cross projects');
  await expect(plan).toContainText('TC-001 Widget text is readable');
  await expect(plan).toContainText('Not published: TC-002 (not approved)');
  // Looking at a preview approves and publishes nothing: no write request was sent for the publication.
  await expect(page.getByTestId('confirm')).toHaveCount(0);
  expect(writes).toEqual([]);
});

// ---- Stage A: Publish opens on the stories that have approved test cases.
const RUN_1001 = '20260102T000000Z-bbbbbb';
const RUN_2002 = '20260201T000000Z-dddddd';
const caseOf = (id: string, title: string, state: string, approved: boolean) => ({
  localCaseId: id, origin: 'generated', revision: 1, contentHash: 'h'.repeat(8), state, approval: approved ? { by: 'someone', at: '2026-01-01T00:00:00Z' } : null, exclusion: state === 'Excluded' ? { reason: 'out of scope', by: 'someone', at: 'x' } : null, publication: null,
  case: { localCaseId: id, title, objective: `Objective of ${id}`, preconditions: ['A signed-in user'], steps: [{ action: `Do the first thing in ${id}`, expectedResult: `First result of ${id}` }, { action: `Do the second thing in ${id}`, expectedResult: `Second result of ${id}` }] },
});
const run = (runId: string, adoProject: string, approvedCases: number | null) => ({ runId, createdAt: null, finishedAt: '2026-01-02T00:00:00Z', adoProject, testCases: 3, approvedCases, status: 'completed' });

async function mockStories(page: Page, headers: Record<string, string | undefined>) {
  await mockAdo(page, []);
  await page.route('**/api/review/stories', (route) => route.fulfill({ json: { stories: [
    { storyId: 1001, title: 'Show widget as readable text', runs: [run(RUN_1001, 'Sandbox', 2)], latest: { runId: RUN_1001, testCases: 3, approvedCases: 2, unresolvedGaps: null, finishedAt: '2026-01-02T00:00:00Z', status: 'completed' } },
    { storyId: 2002, title: 'Portfolio story', runs: [run(RUN_2002, 'Portfolio', 1)], latest: { runId: RUN_2002, testCases: 2, approvedCases: 1, unresolvedGaps: null, finishedAt: '2026-02-01T00:00:00Z', status: 'completed' } },
    { storyId: 3003, title: 'Nothing approved yet', runs: [run('20260301T000000Z-eeeeee', 'Sandbox', 0)], latest: { runId: '20260301T000000Z-eeeeee', testCases: 2, approvedCases: 0, unresolvedGaps: null, finishedAt: null, status: 'completed' } },
    { storyId: 4004, title: 'No review workspace', runs: [run('20260401T000000Z-ffffff', 'Sandbox', null)], latest: { runId: '20260401T000000Z-ffffff', testCases: 2, approvedCases: null, unresolvedGaps: null, finishedAt: null, status: 'completed' } },
  ] } }));
  const workspace = (cases: unknown[]) => ({ workspace: { storyId: 0, runId: '', revision: 1, cases, findings: [], source: { reviewStatus: 'x' }, publicationDestination: null }, evaluation: { caseIssues: {}, globalIssues: [], readiness: {}, blockingGlobal: [], counts: {} }, coverage: [], blocking: {}, globalBlocking: [] });
  await page.route(`**/api/stories/1001/runs/${RUN_1001}/workspace`, (route) => { headers['1001'] = route.request().headers()['x-gatekeeper-ado-project']; return route.fulfill({ json: workspace([
    caseOf('TC-001', 'Widget text is readable', 'Approved', true), caseOf('TC-002', 'Pending case', 'NeedsReview', false), caseOf('TC-003', 'Rejected case', 'Excluded', false), caseOf('TC-004', 'Draft case', 'Draft', false), caseOf('TC-005', 'Second approved case', 'Approved', true),
  ]) }); });
  await page.route(`**/api/stories/2002/runs/${RUN_2002}/workspace`, (route) => { headers['2002'] = route.request().headers()['x-gatekeeper-ado-project']; return route.fulfill({ json: workspace([caseOf('TC-010', 'Portfolio approved case', 'Approved', true)]) }); });
}

test('Publish opens on the stories with approved cases, with no story open and without visiting Generate', async ({ page }) => {
  await mockStories(page, {});
  await signIn(page);
  await nav(page, 'Publish');
  await expect(page.getByTestId('publish-stories')).toBeVisible();
  await expect(page.getByText('Open a story first')).toHaveCount(0);
  // Only stories with at least one approved case are listed: not 0 approved, and not a run with no review workspace.
  await expect(page.getByTestId('publish-story-1001')).toBeVisible();
  await expect(page.getByTestId('publish-story-2002')).toBeVisible();
  await expect(page.getByTestId('publish-story-3003')).toHaveCount(0);
  await expect(page.getByTestId('publish-story-4004')).toHaveCount(0);
  await expect(page.getByTestId('approved-count-1001')).toHaveText('2 approved cases');
  await expect(page.getByTestId('approved-count-2002')).toHaveText('1 approved case');
  await expect(page.getByTestId('publish-story-1001')).toContainText('Show widget as readable text');
  // Nothing is loaded until a story is expanded.
  await expect(page.getByTestId('approved-cases')).toHaveCount(0);
});

test('expanding a story shows only its approved cases with steps and expected results, and stories of different projects open side by side', async ({ page }) => {
  const headers: Record<string, string | undefined> = {};
  await mockStories(page, headers);
  await signIn(page);
  await nav(page, 'Publish');
  await page.getByTestId('publish-story-1001').locator('summary').click();
  const first = page.getByTestId('publish-story-1001');
  await expect(first.getByTestId('approved-case-TC-001')).toBeVisible();
  await expect(first.getByTestId('approved-case-TC-005')).toBeVisible();
  for (const hidden of ['TC-002', 'TC-003', 'TC-004']) await expect(first.getByTestId(`approved-case-${hidden}`)).toHaveCount(0);
  await first.getByTestId('approved-case-TC-001').locator('summary').click();
  await expect(first.getByRole('table', { name: 'Steps of TC-001' })).toContainText('Do the second thing in TC-001');
  await expect(first.getByRole('table', { name: 'Steps of TC-001' })).toContainText('First result of TC-001');
  await expect(first).toContainText('A signed-in user');
  // A second story of another project opens without a project conflict: each read names that story's own project.
  await page.getByTestId('publish-story-2002').locator('summary').click();
  await expect(page.getByTestId('publish-story-2002').getByTestId('approved-case-TC-010')).toBeVisible();
  expect(headers['1001']).toBe('Sandbox');
  expect(headers['2002']).toBe('Portfolio');
});

test('choosing a story opens the publication steps for that story only, and Change story returns to the list', async ({ page }) => {
  const writes: string[] = [];
  page.on('request', (r) => { if (r.method() !== 'GET' && /\/(?:publications|ado-target|workspace\/destination)/.test(r.url())) writes.push(r.method()); });
  await mockStories(page, {});
  await signIn(page);
  await nav(page, 'Publish');
  await page.getByTestId('publish-story-1001').locator('summary').click();
  await page.getByTestId('publish-story-1001').getByRole('button', { name: 'Publish this story' }).click();
  await expect(page.getByTestId('current-story')).toContainText('Story #1001');
  await expect(page.getByTestId('publish-stories')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Change story' })).toBeVisible();
  await page.getByRole('button', { name: 'Change story' }).click();
  await expect(page.getByTestId('publish-stories')).toBeVisible();
  expect(writes).toEqual([]);
});

// ---- Stage B: parent suite by ID or link, any depth, with the full hierarchy shown.
const lookup = (path: string, extra: Record<string, unknown> = {}, id = 22, isRoot = false) => ({ organization: 'synthetic-org', project: 'Sandbox', planId: 11, planName: 'Regression Plan', planState: 'Active', suite: { id, name: path.split(' > ').at(-1), path, isRoot }, previewSha256: 'a'.repeat(64), unchanged: false, locked: false, lockedReason: null, warnings: [], ...extra });

async function openLookup(page: Page, reply: (body: unknown) => { status?: number; json: unknown }) {
  const bodies: Array<Record<string, unknown>> = [];
  await mockAdo(page, []);
  await page.route('**/api/stories/1001/runs/*/ado-target/preview', (route) => { bodies.push(route.request().postDataJSON()); const r = reply(route.request().postDataJSON()); return route.fulfill({ status: r.status ?? 200, json: r.json }); });
  await openPublish(page);
  return bodies;
}
const lookupButton = (page: Page) => page.getByRole('button', { name: 'Look up in Azure DevOps' });

test('a numeric suite ID needs the plan ID, and a grandchild suite shows its whole hierarchy and position', async ({ page }) => {
  const bodies = await openLookup(page, () => ({ json: lookup('Regression Plan > Area > Feature > Sub feature', {}, 44) }));
  await page.getByLabel('Parent suite ID or link').fill('44');
  await expect(lookupButton(page)).toBeDisabled();
  await expect(page.getByText('a suite ID alone does not say which plan it belongs to')).toBeVisible();
  await page.getByLabel('Test plan ID').fill('11');
  await expect(lookupButton(page)).toBeEnabled();
  await lookupButton(page).click();
  const preview = page.getByTestId('target-preview');
  await expect(preview).toContainText('test plan Regression Plan (ID 11)');
  await expect(preview).toContainText('parent suite Sub feature (ID 44)');
  await expect(preview.getByTestId('suite-breadcrumb').getByRole('listitem')).toHaveText(['Regression Plan', '› Area', '› Feature', '› Sub feature']);
  await expect(preview.getByTestId('suite-position')).toContainText('Level 3 below the plan\'s root suite');
  await expect(preview.getByTestId('suite-position')).toContainText('created directly under Sub feature');
  expect(bodies).toEqual([{ planId: 11, suiteId: 44 }]);
});

test('the root suite can be the parent', async ({ page }) => {
  await openLookup(page, () => ({ json: lookup('Regression Plan', {}, 10, true) }));
  await page.getByLabel('Test plan ID').fill('11');
  await page.getByLabel('Parent suite ID or link').fill('10');
  await lookupButton(page).click();
  await expect(page.getByTestId('suite-position')).toContainText('This is the root suite of the plan.');
  await expect(page.getByTestId('suite-breadcrumb').getByRole('listitem')).toHaveText(['Regression Plan']);
});

test('a full suite link supplies the plan and suite IDs for the chosen project only', async ({ page }) => {
  const bodies = await openLookup(page, () => ({ json: lookup('Regression Plan > Area') }));
  const input = page.getByLabel('Parent suite ID or link');
  await input.fill('https://dev.azure.com/synthetic-org/Sandbox/_testPlans/define?planId=11&suiteId=22');
  await expect(page.getByLabel('Test plan ID')).toBeDisabled();
  await expect(page.getByLabel('Test plan ID')).toHaveValue('11');
  await lookupButton(page).click();
  await expect(page.getByTestId('target-preview')).toContainText('parent suite Area (ID 22)');
  expect(bodies).toEqual([{ planId: 11, suiteId: 22 }]);
  // The older Test Management path is read the same way.
  await input.fill('https://dev.azure.com/synthetic-org/Sandbox/_testManagement?planId=12&suiteId=33');
  await expect(page.getByLabel('Test plan ID')).toHaveValue('12');
});

test('a link of another project or organization, or in an unsupported form, is refused and nothing is looked up', async ({ page }) => {
  const bodies = await openLookup(page, () => ({ json: lookup('Regression Plan') }));
  const input = page.getByLabel('Parent suite ID or link');
  const cases: Array<[string, RegExp]> = [
    ['https://dev.azure.com/synthetic-org/Portfolio/_testPlans/define?planId=11&suiteId=22', /names the project Portfolio, but Sandbox is selected/],
    ['https://dev.azure.com/other-org/Sandbox/_testPlans/define?planId=11&suiteId=22', /names the organization other-org/],
    ['https://dev.azure.com/synthetic-org/Sandbox/_workitems/edit/5', /not an Azure DevOps Test Plans link/],
    ['https://example.com/synthetic-org/Sandbox/_testPlans/define?planId=11&suiteId=22', /Only Azure DevOps links on https:\/\/dev\.azure\.com/],
    ['https://dev.azure.com/synthetic-org/Sandbox/_testPlans/define?planId=11', /must contain both planId and suiteId/],
    ['not a link', /not a link/],
  ];
  for (const [value, message] of cases) {
    await input.fill(value);
    await expect(page.getByRole('alert').filter({ hasText: message })).toBeVisible();
    await expect(lookupButton(page)).toBeDisabled();
  }
  expect(bodies).toEqual([]);
});

test('a parent that is not a static suite is refused by the lookup with its reason, and cannot be chosen', async ({ page }) => {
  await openLookup(page, () => ({ status: 422, json: { error: 'Suite 33 is a dynamicTestSuite suite; only a static suite can be a publishing destination.', code: 'unsupported-suite-type' } }));
  await page.getByLabel('Test plan ID').fill('11');
  await page.getByLabel('Parent suite ID or link').fill('33');
  await lookupButton(page).click();
  await expect(page.getByText('only a static suite can be a publishing destination')).toBeVisible();
  await expect(page.getByTestId('target-preview')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Use this destination' })).toHaveCount(0);
});

test('the saved parent suite hierarchy is shown where the new suite will be created', async ({ page }) => {
  await mockAdo(page, []);
  const saved = { selection: { revision: 1, contentSha256: 'b'.repeat(64), content: { organization: 'synthetic-org', project: 'Sandbox', planId: 11, planName: 'Regression Plan', suiteId: 44, suitePath: 'Regression Plan > Area > Feature' } }, locked: false, lockedReason: null, adoAvailable: true, writesEnabled: false };
  await page.route('**/api/stories/1001/runs/*/ado-target', (route) => route.fulfill({ json: saved }));
  await openPublish(page);
  await expect(page.getByTestId('suite-destination').getByRole('listitem')).toHaveText(['Regression Plan', '› Area', '› Feature']);
  await expect(page.getByTestId('suite-destination')).toContainText('created directly under the selected parent suite');
});

// ---- The suite tree and clickable parent selection.
const node = (id: number, name: string, parentId: number | null, depth: number, suiteType = 'staticTestSuite') => ({ id, name, parentId, suiteType, depth, canBeParent: suiteType === 'staticTestSuite' });
const TREE = { suites: [node(10, 'Regression Plan', null, 0), node(20, 'Area', 10, 1), node(30, 'Feature', 20, 2), node(31, 'Query based', 20, 2, 'dynamicTestSuite'), node(40, 'Sub feature', 30, 3), node(50, 'Other area', 10, 1)], total: 6, truncated: false };

test('the plan\'s suite tree is shown with the selected parent, and clicking a static suite looks that suite up', async ({ page }) => {
  const bodies = await openLookup(page, (b) => {
    const id = (b as { suiteId: number }).suiteId;
    const s = TREE.suites.find((x) => x.id === id)!;
    const path = id === 40 ? 'Regression Plan > Area > Feature > Sub feature' : id === 30 ? 'Regression Plan > Area > Feature' : 'Regression Plan';
    return { json: lookup(path, { tree: TREE }, s.id, id === 10) };
  });
  await page.getByLabel('Test plan ID').fill('11');
  await page.getByLabel('Parent suite ID or link').fill('30');
  await lookupButton(page).click();
  const tree = page.getByTestId('suite-tree');
  await expect(tree).toBeVisible();
  // Indented in hierarchy order; the selected parent and the suites above it are marked, and the new suite's place is under the parent.
  await expect(tree.getByRole('listitem')).toHaveCount(6);
  await expect(page.getByTestId('suite-node-30')).toContainText('selected parent');
  await expect(page.getByTestId('suite-node-30')).toHaveAttribute('aria-current', 'true');
  await expect(page.getByTestId('suite-node-20')).toContainText('above the parent');
  await expect(page.getByTestId('suite-node-10')).toContainText('above the parent');
  await expect(page.getByTestId('suite-node-30').getByTestId('new-suite-slot')).toContainText('new story-specific suite is created here');
  await expect(page.getByTestId('suite-node-40')).toHaveCSS('padding-left', '54px');
  // A query-based suite is shown but cannot be chosen.
  await expect(page.getByTestId('suite-node-31')).toContainText('query-based suite; cannot be the parent');
  await expect(page.getByTestId('suite-node-31').getByRole('button')).toHaveCount(0);
  // Clicking a static suite is the same lookup for that suite, in the same plan, and resets the confirmation.
  await page.getByLabel('Type the plan name to confirm').fill('Regression Plan');
  await page.getByTestId('suite-node-40').getByRole('button', { name: 'Sub feature' }).click();
  await expect(page.getByTestId('suite-node-40')).toContainText('selected parent');
  await expect(page.getByTestId('suite-node-30')).toContainText('above the parent');
  await expect(page.getByTestId('target-preview')).toContainText('parent suite Sub feature (ID 40)');
  await expect(page.getByLabel('Type the plan name to confirm')).toHaveValue('');
  await expect(page.getByLabel('Test plan ID')).toHaveValue('11');
  await expect(page.getByLabel('Parent suite ID or link')).toHaveValue('40');
  expect(bodies).toEqual([{ planId: 11, suiteId: 30 }, { planId: 11, suiteId: 40 }]);
  // The selected suite itself is not a button to click again.
  await expect(page.getByTestId('suite-node-40').getByRole('button', { name: 'Sub feature' })).toBeDisabled();
});

test('a very long suite list is shortened with a notice', async ({ page }) => {
  await openLookup(page, () => ({ json: lookup('Regression Plan', { tree: { ...TREE, total: 900, truncated: true } }, 10, true) }));
  await page.getByLabel('Test plan ID').fill('11');
  await page.getByLabel('Parent suite ID or link').fill('10');
  await lookupButton(page).click();
  await expect(page.getByTestId('suite-tree')).toContainText('This plan has 900 suites; only the first 6 are listed');
});

// ---- Simplified publication policy: warnings never block; mandatory destination fields and the cross-project link are asked once.
const SAVED_TARGET = { selection: { revision: 1, contentSha256: 'b'.repeat(64), content: { organization: 'synthetic-org', project: 'Portfolio', planId: 11, planName: 'Portfolio Plan', suiteId: 22, suitePath: 'Portfolio Plan/Parent' } }, locked: false, lockedReason: null, adoAvailable: true, writesEnabled: true };
const planOf = (id: string, extra: Record<string, unknown> = {}) => ({
  publicationId: id, storyId: 1001, policy: 'simplified',
  destination: { planName: 'Portfolio Plan', planId: 11, parentSuite: { id: 22, path: 'Portfolio Plan/Parent' }, suite: null, proposedSuite: { name: 'New suite', parentPath: 'Portfolio Plan/Parent' } },
  cases: [
    { localCaseId: 'TC-001', title: 'First case', action: 'create', adoTestCaseIds: [], relationship: { status: 'required', rel: null }, suiteAssignment: 'add', notes: [], extend: null },
    { localCaseId: 'TC-002', title: 'Second case', action: 'create', adoTestCaseIds: [], relationship: { status: 'unknown', rel: null }, suiteAssignment: 'add', notes: [], extend: null },
  ],
  blockers: [], warnings: ['TC-001 has unresolved major finding RV-01.'],
  writes: { suiteCreation: true, createWorkItems: 2, extendWorkItems: 0, links: 1, suiteAssignments: 2 },
  excluded: [], notIncluded: [], ...extra,
});
/** Serves a chain of plans: the first is shown at once and every preview request answers with the next one. */
async function servePlans(page: Page, plans: Array<Record<string, unknown>>, previews: Array<Record<string, unknown>>) {
  let shown = 1;
  await page.route('**/api/stories/1001/runs/*/ado-target', (route) => route.fulfill({ json: SAVED_TARGET }));
  await page.route('**/api/stories/1001/publications', async (route) => {
    const runId = /run (\S+)/.exec((await page.getByTestId('current-story').textContent()) ?? '')?.[1] ?? '';
    return route.fulfill({ json: plans.slice(0, shown).map((p) => ({ publicationId: p.publicationId, createdAt: null, generationRunId: runId, status: 'preview', valid: true, cases: 2, approved: false })) });
  });
  await page.route('**/api/stories/1001/publications/preview', (route) => { previews.push(route.request().postDataJSON() as Record<string, unknown>); shown = Math.min(plans.length, shown + 1); return route.fulfill({ json: { plan: plans[shown - 1], planSha256: 'd'.repeat(64) } }); });
  for (const p of plans) await page.route(`**/api/stories/1001/publications/${p.publicationId}`, (route) => route.fulfill({ json: { planSha256: String(p.publicationId).padEnd(64, '0'), approval: null, results: null, plan: p } }));
}

test('warnings do not block approval, and a case without a story link says so', async ({ page }) => {
  await mockAdo(page, []);
  await servePlans(page, [planOf('PUB-1')], []);
  await openPublish(page);
  const plan = page.getByTestId('plan');
  await expect(plan).toContainText('TC-001 has unresolved major finding RV-01.');
  await expect(plan).not.toContainText('Publication is blocked');
  await expect(plan).toContainText('no link will be created');
  await expect(page.getByRole('button', { name: /Approve/ }).first()).toBeVisible();
});

test('the plan\'s notes are kept but collapsed until opened', async ({ page }) => {
  await mockAdo(page, []);
  await servePlans(page, [planOf('PUB-1')], []);
  await openPublish(page);
  const notes = page.getByTestId('plan-notes');
  await expect(notes.getByText('Notes (1)')).toBeVisible();
  await expect(notes.getByText('TC-001 has unresolved major finding RV-01.')).toBeHidden();
  await notes.getByText('Notes (1)').click();
  await expect(notes.getByText('TC-001 has unresolved major finding RV-01.')).toBeVisible();
});

test('a missing mandatory field is asked once for all cases, and the new preview carries it', async ({ page }) => {
  const previews: Array<Record<string, unknown>> = [];
  await mockAdo(page, []);
  const field = { referenceName: 'Custom.Team', name: 'Team', allowedValues: ['Alpha', 'Beta'], cases: ['TC-001', 'TC-002'], value: null };
  await servePlans(page, [
    planOf('PUB-1', { blockers: [{ code: 'mandatory-field-missing', message: 'The mandatory field Team (Custom.Team) has no value for 2 case(s): TC-001, TC-002. Provide one value; it is applied to all of them.', localCaseId: null }], mandatoryFields: [field] }),
    planOf('PUB-2', { mandatoryFields: [{ ...field, value: 'Beta' }] }),
  ], previews);
  await openPublish(page);
  const plan = page.getByTestId('plan');
  await expect(plan).toContainText('Publication is blocked until this is resolved');
  await expect(page.getByTestId('mandatory-Custom.Team')).toContainText('needed by TC-001, TC-002');
  await expect(page.getByRole('button', { name: /^Approve/ })).toHaveCount(0);
  const update = page.getByRole('button', { name: 'Update preview' });
  await expect(update).toBeDisabled();
  await page.getByLabel('Team', { exact: true }).selectOption('Beta');
  await expect(update).toBeEnabled();
  await update.click();
  await expect(page.getByTestId('mandatory-fields')).toHaveCount(0);
  await expect(plan).not.toContainText('Publication is blocked');
  expect(previews).toHaveLength(1);
  expect(previews[0]).toMatchObject({ policy: 'simplified', fieldValues: { 'Custom.Team': 'Beta' } });
  expect(previews[0]).not.toHaveProperty('replaceFieldValues');
});

test('replacing existing values is an explicit choice', async ({ page }) => {
  const previews: Array<Record<string, unknown>> = [];
  await mockAdo(page, []);
  const field = { referenceName: 'Custom.Team', name: 'Team', allowedValues: [], cases: ['TC-001'], value: null };
  await servePlans(page, [
    planOf('PUB-1', { blockers: [{ code: 'mandatory-field-missing', message: 'missing Team', localCaseId: null }], mandatoryFields: [field] }),
    planOf('PUB-2'),
  ], previews);
  await openPublish(page);
  await page.getByLabel('Team', { exact: true }).fill('Gamma');
  await page.getByLabel('Also replace values the cases already have for these fields').check();
  await page.getByRole('button', { name: 'Update preview' }).click();
  await expect.poll(() => previews.length).toBe(1);
  expect(previews[0]).toMatchObject({ fieldValues: { 'Custom.Team': 'Gamma' }, replaceFieldValues: true });
});

test('linking across projects needs an explicit confirmation before the plan can be approved', async ({ page }) => {
  const previews: Array<Record<string, unknown>> = [];
  await mockAdo(page, []);
  await servePlans(page, [
    planOf('PUB-1', { decisions: { crossProjectLink: { required: true, confirmed: false } } }),
    planOf('PUB-2', { decisions: { crossProjectLink: { required: true, confirmed: true } } }),
  ], previews);
  await openPublish(page);
  const update = page.getByRole('button', { name: 'Update preview' });
  await expect(page.getByTestId('cross-project')).toBeVisible();
  await expect(page.getByRole('button', { name: /^Approve/ })).toHaveCount(0);
  await expect(update).toBeDisabled();
  await page.getByTestId('cross-project').getByRole('checkbox').check();
  await update.click();
  await expect(page.getByTestId('cross-project')).toHaveCount(0);
  expect(previews[0]).toMatchObject({ policy: 'simplified', crossProjectLink: true });
  await expect(page.getByRole('button', { name: /Approve/ }).first()).toBeVisible();
});

test('a plan with no approved case cannot be approved', async ({ page }) => {
  await mockAdo(page, []);
  await servePlans(page, [planOf('PUB-1', { cases: [], warnings: ['No approved case is ready for publication. Approve cases first.'] })], []);
  await openPublish(page);
  await expect(page.getByTestId('plan')).toContainText('nothing to approve');
  await expect(page.getByRole('button', { name: /^Approve/ })).toHaveCount(0);
});

// ---- The publishing dialog: it blocks while Azure DevOps is written and stays until Close is pressed.
test('publishing shows a blocking dialog with the stage, then the result, and stays until Close', async ({ page }) => {
  const job = (state: string, extra: Record<string, unknown> = {}) => ({ jobId: 'J-pub', kind: 'publish', storyId: 1001, runId: null, state, stage: 'linking cases to the story', createdAt: '2026-01-01T00:00:00Z', elapsedMs: 4000, error: null, result: null, ...extra });
  let polls = 0;
  await mockAdo(page, []);
  await page.route('**/api/settings', async (route) => {
    const real = (await (await route.fetch()).json()) as Record<string, unknown>;
    await route.fulfill({ json: { ...real, ado: { organization: 'synthetic-org', project: 'Sandbox', patConfigured: true, writesEnabled: true }, adoError: null, adoProjects: [{ project: 'Sandbox' }, { project: 'Portfolio' }], multiProject: true, actorAuthorized: true } });
  });
  const sha = 'PUB-1'.padEnd(64, '0');
  await servePlans(page, [planOf('PUB-1')], []);
  await page.route('**/api/stories/1001/publications/PUB-1', (route) => route.fulfill({ json: { planSha256: sha, approval: { approvedBy: 'Someone', approvedAt: '2026-01-01T00:00:00Z', planSha256: sha, approvedExtendIds: [], approvedReuseLinkIds: [], approvedSuiteCreation: true }, results: null, plan: planOf('PUB-1') } }));
  await page.route('**/api/stories/1001/publications/PUB-1/apply', (route) => route.fulfill({ status: 202, json: job('running') }));
  await page.route('**/api/jobs/J-pub', (route) => { polls += 1; return route.fulfill({ json: polls < 3 ? job('running') : job('failed', { error: 'Suite creation failed: HTTP 401', stage: 'done', result: { status: 'failed', cancelled: false, published: 0, failed: 0 } }) }); });
  await openPublish(page);
  await page.getByLabel('Type the publication ID').fill('PUB-1');
  await page.getByLabel('Type the parent suite ID').fill('22');
  await page.getByRole('button', { name: 'Publish approved cases' }).click();
  const dialog = page.getByTestId('publish-dialog');
  await expect(dialog).toBeVisible();
  await expect(page.getByTestId('publish-stage')).toHaveText('linking cases to the story');
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Close' })).toHaveCount(0);
  // The result replaces the progress and stays until Close.
  await expect(dialog).toContainText('Publication failed');
  await expect(dialog).toContainText('Suite creation failed: HTTP 401');
  await page.waitForTimeout(1500);
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Close' }).click();
  await expect(dialog).toHaveCount(0);
});
