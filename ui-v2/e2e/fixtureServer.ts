// Fixture server for the V2 UI tests (npm run sm1:ui2:test). Fully synthetic and offline: a temporary artifact root with
// one synthetic run, a fake Claude runtime that answers at once, and the real Workspace routes serving ui-v2/dist. No live
// Azure DevOps, no Claude CLI, no browser, no subscription usage. Loopback only.
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import type { RunProcessOptions, RunProcessResult } from '../../src/gatekeeper/core/runtime/process';
import os from 'node:os';
import http from 'node:http';
import path from 'node:path';
import { loadEnvironmentBrowserConfig } from '../../src/gatekeeper/core/browser/config';
import type { McpHttpClient } from '../../src/gatekeeper/core/browser/mcpClient';
import { loadConfig, type GatekeeperConfig } from '../../src/gatekeeper/core/config';
import express from 'express';
import { sandboxContext } from '../../src/gatekeeper/__tests__/fixtures/sandbox/policy';
import { realProjectRegistry } from '../../src/gatekeeper/projects/registry';
import type { ClaudeRunOutcome, ClaudeRunRequest } from '../../src/gatekeeper/core/runtime/claude';
import { assumptionRunOptions, validDesign, validReview } from '../../src/gatekeeper/core/__tests__/fixtures/design';
import { TEST_ENVIRONMENTS } from '../../src/gatekeeper/core/__tests__/fixtures/environments';
import { act, executionDesign, pcase, readAction } from '../../src/gatekeeper/core/__tests__/fixtures/execution';
import { outcome } from '../../src/gatekeeper/core/__tests__/fixtures/fakeClaude';
import { ACTOR, newRepo, RUN_A, RUN_B, STORY, writeRun } from '../../src/gatekeeper/core/__tests__/fixtures/publishFakes';
import { validAnalysis } from '../../src/gatekeeper/core/__tests__/fixtures/synthetic';
import { TEST_PLAN, TEST_TARGET_ENV } from '../../src/gatekeeper/core/__tests__/fixtures/target';
import { createApp } from '../../src/gatekeeper/core/server/app';
import { WorkspaceService } from '../../src/gatekeeper/core/publish/workspace';
import { SOURCE_REPO_ROOT } from '../../src/gatekeeper/identity';

export const E2E_TOKEN = 'e2e-session-token-0123456789abcdefghijklmnop';
const port = Number(process.env.SM1_E2E_PORT ?? 5320);
// Review values are encrypted with a per-user key file under %LOCALAPPDATA%; the fixture uses a temporary one, never the real key.
process.env.LOCALAPPDATA = mkdtempSync(path.join(os.tmpdir(), 'gk-e2e-localappdata-'));

const repo = newRepo({ SM1_AUTHORIZED_REVIEWERS: ACTOR });
const real = loadConfig(TEST_TARGET_ENV, SOURCE_REPO_ROOT);
const config = { ...repo.config, skillPath: real.skillPath, generation: { ...repo.config.generation, generateSkillPath: real.generation.generateSkillPath, reviewSkillPath: real.generation.reviewSkillPath }, execution: real.execution };

// The tests edit a library file on disk to show the "changed outside Gatekeeper" state; they read this location.
mkdirSync(path.join(SOURCE_REPO_ROOT, 'test-results'), { recursive: true });
writeFileSync(path.join(SOURCE_REPO_ROOT, 'test-results', 'ui2-fixture-root.txt'), repo.root);

// TC-001 and TC-002 need an existing VCC ID and a login (TC-001 also a password): execution-blocking test data. 'Widget record' (a placeholder
// the steps never use) is not a blocker.
const needsData = (): ReturnType<typeof executionDesign> => {
  const design = executionDesign() as { testCases: Array<{ localCaseId: string; testData: unknown[] }> };
  const td = (name: string, description: string, value: string | null) => ({ name, description, value, source: 'placeholder', sensitive: value !== null });
  const vcc = td('Existing VCC ID', 'An existing VCC record', null);
  const login = td('Login ID', 'The sign-in account', '<login id>');
  design.testCases.find((c) => c.localCaseId === 'TC-001')!.testData = [vcc, login, td('Login password', 'The sign-in password', '<password>')];
  design.testCases.find((c) => c.localCaseId === 'TC-002')!.testData = [vcc, login];
  // Existing-record prerequisite: a precondition says the record exists and the case lists it. Two variants of one kind of record.
  const rec = (name: string, description: string) => ({ name, description, value: `<${name.toLowerCase()}>`, source: 'placeholder', sensitive: false });
  const byId = (id: string) => (design as unknown as { testCases: Array<{ localCaseId: string; testData: unknown[]; preconditions: string[] }> }).testCases.find((c) => c.localCaseId === id)!;
  for (const [id, item] of [['TC-001', rec('Review with highlighted evidence', 'A review whose condition card has highlighted evidence')], ['TC-002', rec('Review with highlighted evidence', 'A review whose condition card has highlighted evidence')], ['TC-003', rec('Review with an edited highlight', 'A review whose highlighted evidence was edited')]] as const) {
    byId(id).preconditions.push('A review exists with highlighted evidence on a condition card.');
    byId(id).testData.push(item);
  }
  return design as ReturnType<typeof executionDesign>;
};
// A duplicate finding (the comparison with existing Azure DevOps cases) is a publication concern: it must not block approval or appear in Review.
const duplicate = { findingId: 'RV-05', kind: 'duplicate', severity: 'major', testCaseIds: ['TC-001', 'TC-002'], targetIds: [], existingTestCaseIds: [], sourceRefs: [], description: 'The existing-coverage comparison was not finished.', correction: null };
const partlyChecked = { findingId: 'RV-07', kind: 'missing-requirement', severity: 'minor', testCaseIds: [], targetIds: ['REQ-003'], existingTestCaseIds: [], sourceRefs: [], description: 'REQ-003 is only partly checked.', correction: null };
const dataGap = { findingId: 'RV-06', kind: 'non-observable', severity: 'minor', testCaseIds: ['TC-001', 'TC-002'], targetIds: [], existingTestCaseIds: [], sourceRefs: [], description: 'The existing VCC ID that TC-001 and TC-002 open has not been supplied.', correction: null };
writeRun(config, RUN_A, { design: needsData(), review: validReview([duplicate, dataGap, partlyChecked]), mutateDossier: (d) => { const root = (d as { items: Array<{ description: { raw: string; text: string } }> }).items[0]; root.description.text = `${root.description.text} Environment: devtest Visit ID: 3095351`; } });
// A second, newer complete run (a run whose independent review failed is a failed run and is never offered to Review).
writeRun(config, RUN_B);
// A third run whose independent review failed: a failed run, shown on Generate with a retry and never offered to Review.
writeRun(config, '20260103T000000Z-cccccc', { review: null });
// An older complete run for answering assumptions under Requirement coverage (ui-v2/e2e/review.spec.ts): one assumption no case depends on,
// one shared by TC-001 and TC-004, one only TC-001 repeats, and TC-005 with a dependency that matches no assumption. Older than run A, so no
// other test's "newest run" changes.
writeRun(config, '20251231T000000Z-dddddd', assumptionRunOptions());

/** Answers every session at once, by stage, unless the test holds it (see /__e2e/hold). The planner names the cases it was asked to plan. */
let hold = false;
async function fakeClaude(req: ClaudeRunRequest): Promise<ClaudeRunOutcome> {
  while (hold) await new Promise((resolve) => setTimeout(resolve, 50));
  return answer(req);
}
function answer(req: ClaudeRunRequest): Promise<ClaudeRunOutcome> {
  const stage = req.session?.stage;
  if (stage === 'ExecutionPlanning') {
    const m = /approved test cases of story (\d+), generation run ([0-9TZ]+-[0-9a-f]{6}): ([^.]+)\./.exec(req.appendSystemPrompt);
    const ids = (m?.[3] ?? '').split(',').map((x) => x.trim()).filter(Boolean);
    return Promise.resolve(outcome({ schemaVersion: '1.0', storyId: Number(m?.[1] ?? STORY), generationRunId: m?.[2] ?? RUN_A, environment: 'devtest', cases: ids.map((id) => pcase(id, { actions: [act(), readAction()] })), notes: ['synthetic e2e planner'] }));
  }
  if (stage === 'PlaywrightPlanning') {
    // The guarded read-only planner session: the fixture answers at once, with real-looking tool progress and a plan for the cases it was asked to plan.
    const m = /approved test cases of story (\d+), generation run ([0-9TZ]+-[0-9a-f]{6}): ([^.]+)\./.exec(req.appendSystemPrompt);
    const ids = (m?.[3] ?? '').split(',').map((x) => x.trim()).filter(Boolean);
    for (let i = 0; i < 3; i += 1) req.onProgress?.({ kind: 'tool', detail: i === 0 ? 'mcp__playwright__browser_snapshot' : 'mcp__playwright__browser_navigate' });
    const step = { order: 1, action: 'Open the registry from the main navigation', expected: 'The registry list is shown', sourceStep: 1, locatorHint: 'link "Registry"' };
    return Promise.resolve(outcome({ schemaVersion: '1.0', storyId: Number(m?.[1] ?? STORY), generationRunId: m?.[2] ?? RUN_A, environment: 'devtest', summary: 'Synthetic e2e plan.', cases: ids.map((id) => ({ localCaseId: id, application: 'orion', startingPoint: 'Orion landing page', preconditions: ['The tester is signed in.'], steps: [step], dataNeeds: [], observations: ['The registry opens from the left navigation.'], risks: [], limitations: [] })), explorationNotes: [] }));
  }
  if (stage === 'PlaywrightGeneration') {
    // The tool-less generator: two specs for TC-001 (one case, two tests), one test that covers no approved case, and nothing for TC-002.
    const m = /approved plan \(revision (\d+)\) for exactly these approved test cases of story (\d+), generation run ([0-9TZ]+-[0-9a-f]{6}): /.exec(req.appendSystemPrompt);
    const h = /planSha256 "([0-9a-f]{64})"/.exec(req.appendSystemPrompt)?.[1] ?? '';
    req.onProgress?.({ kind: 'tool', detail: 'StructuredOutput' });
    const spec = (titles: string[]) => `import { test, expect } from '@playwright/test';\n\ntest.describe('Registry', () => {\n${titles.map((t) => `  test('${t}', async ({ page }) => {\n    await page.goto(process.env.GK_URL_ORION ?? '');\n    await expect(page.getByRole('link', { name: 'Registry' })).toBeVisible();\n  });`).join('\n')}\n});\n`;
    return Promise.resolve(outcome({
      schemaVersion: '1.0', storyId: Number(m?.[2] ?? STORY), generationRunId: m?.[3] ?? RUN_A, planRevision: Number(m?.[1] ?? 1), planSha256: h,
      files: [{ path: 'orion/registry.spec.ts', content: spec(['Scenario 1: opens the registry', 'Scenario 1b: filters the registry']) }, { path: 'orion/extra.spec.ts', content: spec(['Scenario 9: extra check']) }],
      tests: [
        { file: 'orion/registry.spec.ts', name: 'Scenario 1: opens the registry', caseIds: ['TC-001'], dataNames: [] },
        { file: 'orion/registry.spec.ts', name: 'Scenario 1b: filters the registry', caseIds: ['TC-001'], dataNames: [] },
        { file: 'orion/extra.spec.ts', name: 'Scenario 9: extra check', caseIds: [], dataNames: [] },
      ],
      notes: ['TC-002 was not automated in this synthetic generation.'],
    }));
  }
  if (stage === 'TestGeneration' || stage === 'TestRepair') return Promise.resolve(outcome(validDesign()));
  if (stage === 'TestReview') return Promise.resolve(outcome(validReview()));
  return Promise.resolve(outcome(validAnalysis(), { ado: true }));
}

// A fake Playwright runner (no Edge, no Playwright process): writes the JSON report and screenshots the real runner would, from the cwd it is given.
const ONE_PIXEL_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
async function fakePlaywrightRunner(o: RunProcessOptions): Promise<RunProcessResult> {
  const tests: Array<{ file: string; title: string; status: 'passed' | 'failed'; error?: string }> = [
    { file: 'orion/registry.spec.ts', title: 'Scenario 1: opens the registry', status: 'passed' },
    { file: 'orion/registry.spec.ts', title: 'Scenario 1b: filters the registry', status: 'failed', error: 'Error: expect(locator).toBeVisible() failed: element not found' },
    { file: 'orion/extra.spec.ts', title: 'Scenario 9: extra check', status: 'passed' },
  ];
  const out = path.join(o.cwd, 'out');
  mkdirSync(out, { recursive: true });
  const specs = tests.map((t, i) => {
    const attachments: Array<{ name: string; path: string; contentType: string }> = [];
    for (const kind of t.status === 'failed' ? ['final', 'failure'] : ['final']) {
      const file = path.join(out, `t${i}-${kind}.png`);
      writeFileSync(file, ONE_PIXEL_PNG);
      attachments.push({ name: `gk-${kind}`, path: file, contentType: 'image/png' });
    }
    return { title: t.title, file: t.file, tests: [{ annotations: [], results: [{ status: t.status, duration: 40 + i, errors: t.error ? [{ message: t.error }] : [], attachments }] }] };
  });
  writeFileSync(o.env.GK_REPORT_FILE ?? '', JSON.stringify({ suites: [{ title: 'all', file: 'all', specs, suites: [] }] }));
  return { exitCode: 1, signal: null, stdout: '1 failed', stderr: '', timedOut: false, aborted: null, durationMs: 120, spawnError: null };
}

async function approveRunCases(): Promise<void> {
  const ws = new WorkspaceService(config);
  await ws.init(STORY, RUN_A, ACTOR);
  for (const id of ['TC-001', 'TC-002']) {
    let w = ws.require(STORY, RUN_A);
    const c = w.cases.find((x) => x.localCaseId === id)!;
    if (c.state !== 'ReadyForApproval') { await ws.markReady(STORY, RUN_A, { actor: ACTOR, expectedRevision: w.revision, localCaseId: id, expectedCaseRevision: c.revision }); w = ws.require(STORY, RUN_A); }
    await ws.approveCase(STORY, RUN_A, { actor: ACTOR, expectedRevision: w.revision, localCaseId: id, expectedCaseRevision: c.revision, expectedContentHash: c.contentHash });
  }
}

// The planner and the execution engine share these browser test doubles: no Edge, no Playwright MCP server and no Claude CLI start in the tests.
const fixtureBrowser = loadEnvironmentBrowserConfig('devtest', { DEVTEST_ORION: 'https://devtest.example.com/orion/queue', DEVTEST_COMPASS: 'https://devtest.example.com/compass/ui/main', SM1_BROWSER_PROFILE_DIR: mkdtempSync(path.join(os.tmpdir(), 'gk-e2e-profile-')), SM1_BROWSER_AUTH_WAIT_MS: '30000' }, repo.root, TEST_ENVIRONMENTS);
// The fake browser reports the page it was last sent to, so each application's sign-in check sees its own application.
let fakeUrl = 'https://devtest.example.com/orion/queue';
const fakeClient = {
  connect: async () => {}, close: async () => {},
  listTools: async () => ['browser_navigate', 'browser_tabs', 'browser_snapshot'].map((name) => ({ name, description: name, inputSchema: { type: 'object' } })),
  callTool: async (name: string, args: Record<string, unknown> = {}) => { if (name === 'browser_navigate') fakeUrl = String(args.url); const text = name === 'browser_tabs' ? `### Result\n- 0: (current) [App](${fakeUrl})` : 'ok'; return { isError: false, content: [{ type: 'text', text }], text }; },
} as unknown as McpHttpClient;

// P.2: the synthetic, test-only sandbox project is served beside SM1 (project selector tests): the same story ID 1001 with its own run in its
// own artifact root. A second Workspace on the next port serves the sandbox without its Azure DevOps settings, so there it is unavailable.
const sandboxProject = sandboxContext();
const withRealSkills = (c: GatekeeperConfig, r: GatekeeperConfig): GatekeeperConfig => ({ ...c, skillPath: r.skillPath, generation: { ...c.generation, generateSkillPath: r.generation.generateSkillPath, reviewSkillPath: r.generation.reviewSkillPath }, execution: r.execution });
const sandboxConfig = withRealSkills(loadConfig({ ...TEST_TARGET_ENV, SM1_AUTHORIZED_REVIEWERS: ACTOR, SM1_TIMEOUT_MS: '60000' }, repo.root, sandboxProject), loadConfig(TEST_TARGET_ENV, SOURCE_REPO_ROOT, sandboxProject));
writeRun(sandboxConfig, '20260105T000000Z-eeeeee');
const secrets = { token: E2E_TOKEN, csrf: 'e2e-csrf-0123456789abcdefghijklmnopqrstuvwxyz' };
const staticDir = path.join(SOURCE_REPO_ROOT, 'ui-v2', 'dist');
const unavailableRepo = newRepo({ SM1_AUTHORIZED_REVIEWERS: ACTOR });
const { app: unavailableApp } = createApp({
  repoRoot: unavailableRepo.root, secrets, allowedHosts: () => [`127.0.0.1:${port + 1}`, `localhost:${port + 1}`], config: withRealSkills(unavailableRepo.config, real),
  projects: [{ project: sandboxProject }], runClaude: fakeClaude, actor: ACTOR, claudeExecutable: 'unused', staticDir,
});
// P.3: a third Workspace on port + 2 serves the real registered products (SM1, Nova, Cozeva, UDP) with a synthetic shared Azure DevOps
// configuration (one organization, the ADO projects Portfolio and Sandbox), for the real product selector. Nothing reaches Azure DevOps.
const SHARED_ADO = { ADO_ORG: 'Vatica', ADO_PROJECT: '', ADO_PLAN_ID: '', ADO_PLAN_NAME: '', ADO_PROJECTS: 'Portfolio,Sandbox' };
const productsRepo = newRepo({ SM1_AUTHORIZED_REVIEWERS: ACTOR, ...SHARED_ADO });
// The shared ADO settings as a person's .env has them (no PAT: nothing can reach Azure DevOps).
writeFileSync(path.join(productsRepo.root, '.env'), 'ADO_ORG=Vatica\nADO_PROJECTS=Portfolio,Sandbox\n');
const realRegistry = realProjectRegistry();
const { app: productsApp } = createApp({
  repoRoot: productsRepo.root, secrets, allowedHosts: () => [`127.0.0.1:${port + 2}`, `localhost:${port + 2}`], config: withRealSkills(productsRepo.config, real),
  projects: realRegistry.list().filter((p) => p.id !== 'sm1').map((project) => ({ project, config: withRealSkills(loadConfig({ ...TEST_TARGET_ENV, ...SHARED_ADO, SM1_AUTHORIZED_REVIEWERS: ACTOR }, productsRepo.root, project), loadConfig({ ...TEST_TARGET_ENV, ...SHARED_ADO }, SOURCE_REPO_ROOT, project)) })),
  projectOrder: realRegistry.ids(), runClaude: fakeClaude, actor: ACTOR, claudeExecutable: 'unused', staticDir,
});

const { app } = createApp({
  repoRoot: repo.root, secrets,
  allowedHosts: () => [`127.0.0.1:${port}`, `localhost:${port}`], config, runClaude: fakeClaude, analysisPlan: TEST_PLAN,
  projects: [{ project: sandboxProject, config: sandboxConfig }],
  actor: ACTOR, claudeExecutable: 'unused',
  playwrightRunner: { runner: fakePlaywrightRunner, playwrightCli: () => 'fake-playwright-cli.js', testTimeoutMs: 5000 },
  executionEngine: { edgeVersion: () => '158.0.0.0', browserConfig: () => fixtureBrowser, environmentPolicy: TEST_ENVIRONMENTS, lockProfile: () => () => {}, sleep: () => new Promise((resolve) => setTimeout(resolve, 5)), startServer: async () => ({ url: 'http://127.0.0.1:1/mcp', port: 1, pid: 1, stderrTail: () => '', stop: async () => 'killed' as const }), client: () => fakeClient },
  staticDir,
});
// Test-only switch (loopback fixture): while on, every Claude session waits, so a job stays running (P.2 activity tests).
const outer = express();
outer.post('/__e2e/hold/:state', (req, res) => { hold = req.params.state === 'on'; res.json({ hold }); });
outer.use(app);
http.createServer(unavailableApp).listen(port + 1, '127.0.0.1');
http.createServer(productsApp).listen(port + 2, '127.0.0.1');
void approveRunCases().then(() => http.createServer(outer).listen(port, '127.0.0.1', () => console.log(`V2 e2e fixture server on http://127.0.0.1:${port}/ (story ${STORY})`)));
