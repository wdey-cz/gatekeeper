// QA workspace server for the Playwright UI tests (npm run sm1:ui:test). Fully synthetic and offline:
// temp artifact root with synthetic runs, an in-memory ADO REST fake, a fake guarded writer and a fake
// Claude runtime. No live Azure DevOps, no Claude CLI, no subscription usage. Loopback only.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { AdoClient } from '../../../../utils/ado/adoClient';
import type { TestManagementConfig } from '../../../../utils/ado/testManagementConfig';
import { FAKE_PAT } from '../../../../utils/ado/__tests__/fakeAdo';
import { loadConfig } from '../../config';
import type { ClaudeRunOutcome, ClaudeRunRequest } from '../../runtime/claude';
import { CANCELLED } from '../../runtime/process';
import { majorFinding, validDesign, validReview } from '../../__tests__/fixtures/design';
import { act, pcase, readAction } from '../../__tests__/fixtures/execution';
import { outcome } from '../../__tests__/fixtures/fakeClaude';
import { ACTOR, adoTargetsOf, FakeWriter, newRepo, PublishFake, RUN_A, RUN_B, selectTarget, sha, STORY, writeRun, type Json } from '../../__tests__/fixtures/publishFakes';
import { approvalRecord, planRecord, resultsRecord, writePublication } from '../../__tests__/fixtures/publications';
import { createApp } from '../app';
import { WorkspaceService } from '../../publish/workspace';
import { ResourceService } from '../../resources/service';
import { buildRunSnapshot, manifestResources, SNAPSHOT_FILE } from '../../resources/snapshot';
import { loadEnvironmentBrowserConfig } from '../../browser/config';
import { EXECUTION_TOOL_NAMES } from '../../browser/gateway';
import { McpHttpClient, type McpCallResult } from '../../browser/mcpClient';
import type { EngineDeps } from '../../execution/engine';
import { TEST_ENVIRONMENTS } from '../../__tests__/fixtures/environments';
import { TEST_PLAN, TEST_TARGET, TEST_TARGET_ENV } from '../../__tests__/fixtures/target';
import { SOURCE_REPO_ROOT } from '../../../identity';
import { sandboxContext } from '../../../__tests__/fixtures/sandbox/policy';
import { seedSuite } from '../../__tests__/fixtures/suites';
import { seedWiki } from '../../__tests__/fixtures/documents';
import { attempt, caseResult, rpSetup } from '../../__tests__/fixtures/resultPublication';

export const E2E_TOKEN = 'e2e-session-token-0123456789abcdefghijklmnop';
export const HOSTILE = '<img src=x onerror="window.__pwned=1"><script>window.__pwned=2</script>';
const port = Number(process.env.SM1_E2E_PORT ?? 5310);
// R.5: resolved from the installation root, not from this file's depth (it moved with the server).
const repoRoot = SOURCE_REPO_ROOT;

const repo = newRepo({ SM1_AUTHORIZED_REVIEWERS: ACTOR });
const real = loadConfig(TEST_TARGET_ENV, repoRoot);
// R.8B-B2: the configured target names the fake's plan (500), as a real configuration names its plan once; only
// suite resources read the target's plan ID, and they refuse a target that differs from the ADO configuration.
const config = { ...repo.config, target: { ...repo.config.target, planId: 500 }, skillPath: real.skillPath, generation: { ...repo.config.generation, generateSkillPath: real.generation.generateSkillPath, reviewSkillPath: real.generation.reviewSkillPath }, execution: real.execution };

// An older complete run and a newer incomplete one (exit code 3) with a major finding and hostile ticket markup.
writeRun(config, RUN_A);
// RUN_B's cases are Compass cases (the Execute tab test plans and executes them).
const compassDesign = validDesign();
for (const c of compassDesign.testCases as Json[]) c.product = 'Compass';
writeRun(config, RUN_B, {
  status: 'incomplete', review: validReview([majorFinding]), design: compassDesign,
  mutateDossier: (d: Json) => {
    const root = d.items.find((i: Json) => i.id === STORY);
    root.title = `Widgets show plain text ${HOSTILE}`;
    root.description = { raw: HOSTILE, text: `Story description with markup ${HOSTILE}` };
  },
});

// R.8B-A: synthetic recorded publications of RUN_A, for the Execute tab's run-scoped provenance section. RUN_B
// starts with none (the publish test later records one through the fake writer). Older stamps than any real
// preview, so the Publish tab's own flow (which opens the publication it creates) is unaffected.
{
  const at = (id: string, files: Parameters<typeof writePublication>[3]) => writePublication(config.artifactRoot, STORY, id, files);
  const preview = planRecord('P20260105T000000Z-a00001', { storyId: STORY, runId: RUN_A, suiteId: 503 });
  at(preview.publicationId, { plan: preview });
  const unapplied = planRecord('P20260106T000000Z-a00002', { storyId: STORY, runId: RUN_A, suiteId: 503 });
  at(unapplied.publicationId, { plan: unapplied, approval: approvalRecord(unapplied) });
  const historical = planRecord('P20260107T000000Z-a00003', { storyId: STORY, runId: RUN_A, planId: 600, suiteId: 777 });
  at(historical.publicationId, { plan: historical, approval: approvalRecord(historical), results: resultsRecord(historical, 'complete', { suiteId: 777, suitePath: 'Old Root > Suite 777' }) });
  const damaged = planRecord('P20260108T000000Z-a00004', { storyId: STORY, runId: RUN_A, suiteId: 503 });
  at(damaged.publicationId, { plan: damaged, approval: approvalRecord(damaged), results: { ...resultsRecord(damaged, 'complete'), status: 'done' } });
  at('P20260109T000000Z-a00005', { plan: '{ not json' });
}

const fake = new PublishFake();
// R.8B-B2: synthetic test cases in static suite 503 (Example Test Plan > Orion > Research Mode).
seedSuite(fake);
// R.8B-B3: one synthetic Wiki page (ExampleProject.wiki, page 12) of the configured project, served read-only.
seedWiki(fake);
const tmConfig: TestManagementConfig = { organization: 'ExampleOrg', project: 'ExampleProject', planId: 500, expectedPlanName: 'Example Test Plan', pat: FAKE_PAT, allowWrites: process.env.SM1_E2E_WRITES !== 'false' };
const client = new AdoClient({ organization: 'ExampleOrg', project: 'ExampleProject', pat: FAKE_PAT }, { fetch: fake.fetch as typeof fetch, sleep: async () => {} });
const writer = new FakeWriter(fake);

/**
 * Synthetic execution planner reply for the cases named in the planner's system prompt: the first case is
 * read-only, the second creates a synthetic record and cleans it up, any others are read-only.
 */
function plannerReply(req: ClaudeRunRequest): ClaudeRunOutcome {
  const m = /approved test cases of story (\d+), generation run ([0-9TZ]+-[0-9a-f]{6}): ([^.]+)\./.exec(req.appendSystemPrompt);
  const ids = (m?.[3] ?? '').split(',').map((x) => x.trim()).filter(Boolean);
  const cases = ids.map((id, i) => i === 1
    ? pcase(id, {
      actions: [act(), act({ kind: 'Create', description: 'Create a <synthetic note> on the location', persistentWrite: true, sideEffects: ['creates a note record'], dependsOn: [1] }),
        readAction({ dependsOn: [2] }), act({ sourceStep: null, kind: 'StateChange', description: 'Archive the <synthetic note>', persistentWrite: true, sideEffects: ['archives the note record'], isCleanup: true, dependsOn: [3] })],
      cleanupRequirements: ['Archive the created note.'], sideEffects: ['creates a note record', 'archives the note record'],
    })
    : pcase(id));
  return outcome({ schemaVersion: '1.0', storyId: Number(m?.[1] ?? STORY), generationRunId: m?.[2] ?? RUN_B, environment: 'devtest', cases, notes: ['synthetic e2e planner'] });
}

/** A Claude session that reports progress until it is cancelled (the UI tests cancel it). The execution planner answers at once. */
const fakeClaude = (req: ClaudeRunRequest): Promise<ClaudeRunOutcome> => req.session?.stage === 'ExecutionPlanning' ?Promise.resolve(plannerReply(req)) : new Promise((resolve) => {
  req.onProgress?.({ kind: 'started', detail: req.toolProfile ?? 'none' });
  req.onProgress?.({ kind: 'init', detail: 'model claude-fake' });
  let n = 0;
  const timer = setInterval(() => req.onProgress?.({ kind: 'tool', detail: `mcp__fake__wit_work_item (${++n})` }), 150);
  req.signal?.addEventListener('abort', () => { clearInterval(timer); resolve(outcome(null, { ok: false, kind: 'cancelled', message: CANCELLED })); }, { once: true });
});

/**
 * Fake browser and execution sessions for the Execute and Results tab tests: example hosts only, the real
 * gateway over loopback HTTP, and scripted reports (the second planned case fails, the others pass).
 */
const pageUrl = { v: 'about:blank' };
const browserCall = (n: string, a: Record<string, unknown> = {}): McpCallResult => {
  const ok = (t: string): McpCallResult => ({ isError: false, content: [{ type: 'text', text: t }], text: t });
  if (n === 'browser_navigate') pageUrl.v = String(a.url);
  if (n === 'browser_tabs') return ok(`- 0: (current) [App](${pageUrl.v})`);
  if (n === 'browser_snapshot') return ok(`- table "Locations" [ref=e6]\n- Page URL: ${pageUrl.v}`);
  return ok(`- Page URL: ${pageUrl.v}`);
};
let sessionNo = 0;
const executionEngine: EngineDeps = {
  browserConfig: () => loadEnvironmentBrowserConfig('devtest', { DEVTEST_ORION: 'https://devtest.example.com/orion/queue', DEVTEST_COMPASS: 'https://devtest.example.com/compass/ui/main', SM1_BROWSER_PROFILE_DIR: mkdtempSync(path.join(os.tmpdir(), 'sm1-e2e-profile-')) }, mkdtempSync(path.join(os.tmpdir(), 'sm1-e2e-repo-')), TEST_ENVIRONMENTS),
  environmentPolicy: TEST_ENVIRONMENTS, lockProfile: () => () => {}, sleep: async () => {},
  startServer: async (o) => { mkdirSync(o.outputDir, { recursive: true }); return { url: 'http://127.0.0.1:1/mcp', port: 1, pid: 1, stderrTail: () => '', stop: async () => 'killed' as const }; },
  client: () => ({ connect: async () => {}, close: async () => {}, listTools: async () => EXECUTION_TOOL_NAMES.map((name) => ({ name })), callTool: async (n: string, a?: Record<string, unknown>) => browserCall(n, a) }) as unknown as McpHttpClient,
  runSession: (async (_c: unknown, input: Json) => {
    const id = String(input.name).replace('execute-', '');
    const fail = ++sessionNo % 2 === 0;
    const c = new McpHttpClient(input.serverUrl, { timeoutMs: 5000 });
    await c.connect();
    const r = await c.callTool('browser_snapshot', { sm1ActionId: `${id}-A02`, target: 'e6' });
    await c.close();
    const ev = /\[SM1 evidence (EV-\d{3}-\d{4})\]/.exec(r.text)?.[1];
    return {
      name: input.name, ok: true, failure: null, model: 'claude-fake', claudeCodeVersion: 'fake', playwrightServerStatus: 'connected', exposedBrowserTools: [], toolCalls: [], guard: [], costUsd: 0.01, turns: 1, durationMs: 5,
      structured: { localCaseId: id, testData: [], actions: [], assertions: [{ assertionId: `${id}-V01`, status: fail ? 'contradicted' : 'verified', actual: fail ? 'An empty state message instead of the table' : 'A table with a header row', evidenceIds: ev ? [ev] : [], note: '' }], amendments: [], blockers: [], limitations: [], errors: [], reproduction: ['Opened the Navigator', 'Checked the table'], notes: '' },
    };
  }) as never,
};

const { app } = createApp({
  repoRoot: repo.root, secrets: { token: E2E_TOKEN, csrf: 'e2e-csrf-0123456789abcdefghijklmnopqrstuvwxyz' },
  allowedHosts: () => [`127.0.0.1:${port}`, `localhost:${port}`], config, tmConfig, client, runClaude: fakeClaude, analysisPlan: TEST_PLAN, writerFactory: () => writer,
  actor: ACTOR, claudeExecutable: 'unused', edgeVersion: () => '158.0.0.0', staticDir: path.join(repoRoot, 'ui', 'dist'), executionEngine,
  // Synthetic configuration provenance (Milestone R.2): one canonical, one legacy, one conflicting setting.
  configurationSources: { process: { GATEKEEPER_MODEL: 'e2e-model' }, dotenv: { SM1_UI_PORT: '5174', GATEKEEPER_BROWSER_HEADLESS: 'true', SM1_BROWSER_HEADLESS: 'false' }, dotenvPresent: true },
});
/**
 * R.8B-B1: synthetic supplementary resources for the story, through the real service: an accepted, selected design
 * note frozen into RUN_A (as the pipeline freezes resources at a run's start), an accepted, selected planning note
 * and a draft. RUN_B used none.
 */
async function seedResources(): Promise<void> {
  const ws = new WorkspaceService(config);
  const svc = new ResourceService(config, { authorize: (a, w, o) => ws.authorize(a, w, o) });
  const rev = () => svc.view(STORY).revision;
  const add = (title: string, stages: string[], text: string) => svc.add(STORY, { actor: ACTOR, expectedRevision: rev(), type: 'manual-instruction', title, stages, text });
  const acceptSelect = async (e: { resourceId: string; contentSha256: string }) => {
    await svc.accept(STORY, { actor: ACTOR, expectedRevision: rev(), resourceId: e.resourceId, expectedResourceRevision: 1, expectedContentSha256: e.contentSha256 });
    await svc.select(STORY, { actor: ACTOR, expectedRevision: rev(), resourceId: e.resourceId });
  };
  await acceptSelect(await add('Synthetic design note', ['generation', 'review'], 'Synthetic design note: describe boundary cases with placeholder values.'));
  const dir = path.join(config.artifactRoot, String(STORY), RUN_A);
  const snap = buildRunSnapshot(svc, config.project, STORY, RUN_A, '2026-01-01T00:00:00.000Z', ['analysis', 'generation', 'review'])!;
  const text = `${JSON.stringify(snap, null, 2)}\n`;
  writeFileSync(path.join(dir, SNAPSHOT_FILE), text);
  const m = JSON.parse(readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  m.files.push({ name: SNAPSHOT_FILE, sha256: sha(text) });
  m.supplementaryResources = manifestResources(snap);
  writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(m));
  await acceptSelect(await add('Synthetic planning note', ['execution-planning'], 'Synthetic planning note: prefer read-only navigation first.'));
  await add('Synthetic analysis draft', ['analysis'], 'Synthetic analysis draft awaiting review.');
}
void seedResources().then(() => http.createServer(app).listen(port, '127.0.0.1', () => console.log(`SM1 e2e fixture server on http://127.0.0.1:${port}/ (story ${STORY})`)));

// A second, test-only server exercises the generic Workspace with the sandbox profile. It is never
// registered in the real project registry and has no live integrations or application URL settings.
const sandboxPort = port + 1;
const sandboxBase = sandboxContext();
const sandboxProject = { ...sandboxBase, capabilities: sandboxBase.capabilities.filter((c) => c !== 'publish') };
const sandboxRoot = mkdtempSync(path.join(os.tmpdir(), 'gk-ui-sandbox-'));
const sandboxBaseConfig = loadConfig(TEST_TARGET_ENV, sandboxRoot, sandboxProject);
const sandboxRealConfig = loadConfig(TEST_TARGET_ENV, repoRoot, sandboxProject);
const sandboxConfig = {
  ...sandboxBaseConfig,
  skillPath: sandboxRealConfig.skillPath,
  generation: { ...sandboxBaseConfig.generation, generateSkillPath: sandboxRealConfig.generation.generateSkillPath, reviewSkillPath: sandboxRealConfig.generation.reviewSkillPath },
  execution: sandboxRealConfig.execution,
};
const sandboxApp = createApp({
  repoRoot: sandboxRoot, secrets: { token: E2E_TOKEN, csrf: 'sandbox-e2e-csrf-0123456789abcdefghijklmnopqrstuvwxyz' },
  allowedHosts: () => [`127.0.0.1:${sandboxPort}`, `localhost:${sandboxPort}`], config: sandboxConfig, project: sandboxProject,
  tmConfig: null, client: null, actor: ACTOR, runClaude: fakeClaude, analysisPlan: TEST_PLAN, claudeExecutable: 'unused',
  staticDir: path.join(repoRoot, 'ui', 'dist'),
});
http.createServer(sandboxApp.app).listen(sandboxPort, '127.0.0.1', () => console.log(`Sandbox e2e fixture server on http://127.0.0.1:${sandboxPort}/`));

// Milestone 4B.4: two further test-only servers over one isolated synthetic story with a seeded execution
// (X001 Blocked only; X002 Passed, Failed and NotAutomatable), registry mappings to fake test points and the
// in-memory ADO fake. port + 2 has writes enabled, port + 3 has them disabled. Separate from the main fixture,
// so its runs and tests are unchanged.
const resultPort = port + 2;
void rpSetup().then(async (e) => {
  // The run's publishing destination (plan 500) is chosen by a person in production; the fixture records it once.
  await selectTarget(adoTargetsOf(e.config, e.client, e.ws, e.registry), RUN_A);
  e.writeAttempts([
    attempt('X001', 'completed', [caseResult('TC-001', 'Blocked')]),
    attempt('X002', 'completed', [caseResult('TC-001', 'Passed'), caseResult('TC-002', 'Failed'), caseResult('TC-003', 'NotAutomatable')]),
  ]);
  for (const [p, allowWrites] of [[resultPort, true], [resultPort + 1, false]] as const) {
    const a = createApp({
      repoRoot: e.root, secrets: { token: E2E_TOKEN, csrf: `rp-e2e-csrf-${p}-0123456789abcdefghijklmnopqrstuvwxyz` },
      allowedHosts: () => [`127.0.0.1:${p}`, `localhost:${p}`], config: e.config, tmConfig: { ...e.tmConfig, allowWrites }, client: e.client,
      actor: ACTOR, runClaude: fakeClaude, analysisPlan: TEST_PLAN, claudeExecutable: 'unused', staticDir: path.join(repoRoot, 'ui', 'dist'),
    });
    http.createServer(a.app).listen(p, '127.0.0.1', () => console.log(`Result publication e2e fixture server on http://127.0.0.1:${p}/ (writes ${allowWrites ? 'enabled' : 'disabled'})`));
  }
});
