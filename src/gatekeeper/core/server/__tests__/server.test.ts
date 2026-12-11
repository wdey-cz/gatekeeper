// Milestone 3C: QA workspace HTTP API. Synthetic data only: in-memory ADO REST fake, scripted fake Claude
// sessions and a fake guarded writer. No live ADO, no Claude subscription usage, no network beyond loopback.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { AdoClient } from '../../../../utils/ado/adoClient';
import type { TestManagementConfig } from '../../../../utils/ado/testManagementConfig';
import { FAKE_PAT, json, type RecordedRequest } from '../../../../utils/ado/__tests__/fakeAdo';
import type { ClaudeRunOutcome, ClaudeRunRequest } from '../../runtime/claude';
import { majorFinding, validDesign, validReview } from '../../__tests__/fixtures/design';
import { executionDesign, plannerOutput } from '../../__tests__/fixtures/execution';
import { outcome, scripted, slow } from '../../__tests__/fixtures/fakeClaude';
import { ACTOR, FakeWriter, PublishFake, RUN_A, RUN_B, SELECTED_SUITE, STORY, writeRun, type Json } from '../../__tests__/fixtures/publishFakes';
import { syntheticToolCalls, validAnalysis } from '../../__tests__/fixtures/synthetic';
import { CASE, seedSuite, SUITE } from '../../__tests__/fixtures/suites';
import { seedWiki, SYNTHETIC_WIKI } from '../../__tests__/fixtures/documents';
import { approvalRecord, planRecord, planShaOf, resultsRecord, writePublication } from '../../__tests__/fixtures/publications';
import { loadConfig } from '../../config';
import { createApp } from '../app';
import { writeTraceability } from '../../output/traceability';
import type { EngineDeps } from '../../execution/engine';
import { loadEnvironmentBrowserConfig } from '../../browser/config';
import { McpHttpClient, type McpCallResult } from '../../browser/mcpClient';
import { EXECUTION_TOOL_NAMES } from '../../browser/gateway';
import { TEST_ENVIRONMENTS } from '../../__tests__/fixtures/environments';
import { sanitizeLog } from '../jobs';
import { TEST_PLAN, TEST_TARGET, TEST_TARGET_ENV } from '../../__tests__/fixtures/target';
import type { ConfigSources } from '../../../env';
import type { ProjectContext } from '../../../projects/context';
import { defaultProjectContext } from '../../../projects/registry';
import { sandboxContext } from '../../../__tests__/fixtures/sandbox/policy';
import { attempt, caseResult, RP_ENV, rpSetup } from '../../__tests__/fixtures/resultPublication';
import { fakeRenderer, writeTwoAttempts } from '../../__tests__/fixtures/report';
import type { PdfRenderer } from '../../report/pdf';

const SECRETS = { token: 'session-token-0123456789abcdefghijklmnopqrstuv', csrf: 'csrf-token-0123456789abcdefghijklmnopqrstuvwxyz' };
const servers: http.Server[] = [];
after(() => { for (const s of servers) s.close(); });

interface Opts { fromEnv?: boolean; projectServices?: Parameters<typeof createApp>[0]['projectServices']; allowWrites?: boolean; pat?: boolean; run?: (r: ClaudeRunRequest) => Promise<ClaudeRunOutcome>; env?: Record<string, string>; actor?: string; staticDir?: string; executionEngine?: EngineDeps; configurationSources?: ConfigSources; project?: ProjectContext; root?: string; reportRenderer?: PdfRenderer }

async function start(opts: Opts = {}) {
  const root = opts.root ?? mkdtempSync(path.join(os.tmpdir(), 'sm1-server-'));
  const project = opts.project ?? defaultProjectContext();
  const projectEnv = { ...TEST_TARGET_ENV, SM1_AUTHORIZED_REVIEWERS: ACTOR, SM1_TIMEOUT_MS: '60000', ...opts.env };
  // Real runtime skill files (prompts) from this repository; artifacts stay in the temp directory.
  const baseConfig = loadConfig(projectEnv, root, project);
  const real = loadConfig(TEST_TARGET_ENV, process.cwd(), project);
  const config = { ...baseConfig, skillPath: real.skillPath, generation: { ...baseConfig.generation, generateSkillPath: real.generation.generateSkillPath, reviewSkillPath: real.generation.reviewSkillPath }, execution: real.execution };
  const fake = new PublishFake();
  const tmConfig: TestManagementConfig = { organization: 'ExampleOrg', project: 'ExampleProject', planId: 500, expectedPlanName: 'Example Test Plan', pat: opts.pat === false ? null : FAKE_PAT, allowWrites: opts.allowWrites ?? true };
  const client = opts.pat === false ? null : new AdoClient({ organization: 'ExampleOrg', project: 'ExampleProject', pat: FAKE_PAT }, { fetch: fake.fetch as typeof fetch, sleep: async () => {} });
  const writer = new FakeWriter(fake);
  const claude = opts.run ? { run: opts.run, requests: [] as ClaudeRunRequest[] } : scripted();
  let port = 0;
  const { app, jobs } = createApp({
    repoRoot: root, secrets: SECRETS, allowedHosts: () => [`127.0.0.1:${port}`, `localhost:${port}`], config, project, ...(opts.projectServices ? { projectServices: opts.projectServices } : opts.fromEnv ? {} : { tmConfig, client }),
    runClaude: claude.run, writerFactory: () => writer, actor: opts.actor ?? ACTOR, claudeExecutable: 'unused', analysisPlan: TEST_PLAN, staticDir: opts.staticDir, executionEngine: opts.executionEngine, reportRenderer: opts.reportRenderer,
    configurationSources: opts.configurationSources ?? { process: {}, dotenv: {}, dotenvPresent: false },
  });
  const server = http.createServer(app);
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as AddressInfo).port;
  const origin = `http://127.0.0.1:${port}`;

  /** Raw HTTP so Host, Origin and cookies can be set freely. */
  const raw = (method: string, p: string, body?: unknown, o: { adoProject?: string; auth?: boolean; csrf?: boolean; origin?: string | null; host?: string; project?: string } = {}) =>
    new Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string; json: any }>((resolve, reject) => {
      const headers: Record<string, string> = { Host: o.host ?? `127.0.0.1:${port}` };
      if (o.project !== undefined) headers['x-gatekeeper-project'] = o.project;
      if (o.adoProject !== undefined) headers['x-gatekeeper-ado-project'] = o.adoProject;
      if (o.auth !== false) headers.Cookie = `sm1_session=${SECRETS.token}`;
      if (method !== 'GET' && o.csrf !== false) headers['x-sm1-csrf'] = SECRETS.csrf;
      if (method !== 'GET' && o.origin !== null) headers.Origin = o.origin ?? origin;
      const data = body === undefined ? undefined : JSON.stringify(body);
      if (data) headers['Content-Type'] = 'application/json';
      const req = http.request({ host: '127.0.0.1', port, path: p, method, headers }, (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { text += c; });
        res.on('end', () => { let j: unknown = null; try { j = JSON.parse(text); } catch { /* not json */ } resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json: j }); });
      });
      req.on('error', reject);
      if (data) req.write(data);
      req.end();
    });
  const ok = async (method: string, p: string, body?: unknown) => {
    const r = await raw(method, p, body);
    assert.ok(r.status < 300, `${method} ${p} -> ${r.status} ${r.text}`);
    return r.json;
  };
  const waitJob = async (jobId: string, states = ['completed', 'incomplete', 'failed', 'cancelled']) => {
    for (let i = 0; i < 200; i += 1) {
      const j = await ok('GET', `/api/jobs/${jobId}`);
      if (states.includes(j.state)) return j;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`job ${jobId} did not reach ${states.join('/')}`);
  };
  return { root, config, fake, writer, claude, jobs, port, origin, raw, ok, waitJob };
}
type S = Awaited<ReturnType<typeof start>>;

const runBase = `/api/stories/${STORY}/runs/${RUN_A}`;

/** Selects the run's publishing destination through the routes, as a person would (preview, then confirm with the plan name). */
async function selectDestination(s: S, suiteId: number = SELECTED_SUITE) {
  const p = await s.ok('POST', `${runBase}/ado-target/preview`, { planId: 500, suiteId });
  const current = await s.ok('GET', `${runBase}/ado-target`);
  return s.ok('PUT', `${runBase}/ado-target`, { planId: 500, suiteId, previewSha256: p.previewSha256, typedPlanName: p.planName, expectedRevision: current.selection?.revision ?? 0 });
}
async function workspace(s: S, runId = RUN_A, opts: Parameters<typeof writeRun>[2] = {}) {
  writeRun(s.config, runId, opts);
  return s.ok('POST', `/api/stories/${STORY}/runs/${runId}/workspace`);
}
const caseOf = (v: Json, id: string) => v.workspace.cases.find((c: Json) => c.localCaseId === id);
async function approveCase(s: S, v: Json, id: string): Promise<Json> {
  const c = caseOf(v, id);
  return s.ok('POST', `${runBase}/workspace/cases/${id}/approve`, { expectedRevision: v.workspace.revision, expectedCaseRevision: c.revision, expectedContentHash: c.contentHash });
}
/** Collects every response body of a scenario for the credential checks. */
const everything = (...texts: string[]) => texts.join('\n');

// ------------------------------------------------------------------------------------------ security

describe('QA workspace server: session, CSRF and origin protection', () => {
  it('refuses requests without the session cookie, with a foreign Host, without CSRF or from another origin', async () => {
    const s = await start();
    assert.equal((await s.raw('GET', '/api/settings', undefined, { auth: false })).status, 401);
    assert.equal((await s.raw('GET', '/', undefined, { auth: false })).status, 401);
    assert.equal((await s.raw('GET', '/api/settings', undefined, { host: `attacker.example:${s.port}` })).status, 421, 'DNS rebinding: foreign Host header');
    assert.equal((await s.raw('POST', '/api/story/resolve', { input: '1001' }, { csrf: false })).status, 403, 'missing CSRF header');
    assert.equal((await s.raw('POST', '/api/story/resolve', { input: '1001' }, { origin: 'http://attacker.example' })).status, 403, 'cross-origin');
    assert.equal((await s.raw('POST', '/api/story/resolve', { input: '1001' }, { origin: null })).status, 403, 'missing Origin');
    assert.equal((await s.raw('OPTIONS', '/api/settings')).status, 405, 'no CORS preflight support');
    assert.equal((await s.raw('GET', '/auth?token=wrong', undefined, { auth: false })).status, 403);
    const login = await s.raw('GET', `/auth?token=${SECRETS.token}`, undefined, { auth: false });
    assert.equal(login.status, 303);
    assert.match(String(login.headers['set-cookie']), /sm1_session=.+; HttpOnly; SameSite=Strict; Path=\//);
    const okr = await s.raw('POST', '/api/story/resolve', { input: '1001' });
    assert.equal(okr.status, 200);
    assert.equal(okr.headers['access-control-allow-origin'], undefined, 'no CORS headers');
    assert.match(String(okr.headers['content-security-policy']), /script-src 'self'(;|$)/);
    assert.equal(okr.headers['x-frame-options'], 'DENY');
  });

  it('exposes no arbitrary shell, file, prompt or MCP endpoints and rejects unknown fields', async () => {
    const s = await start();
    for (const p of ['/api/shell', '/api/exec', '/api/files?path=.env', '/api/claude/prompt', '/api/mcp', '/api/fs/read']) {
      const r = await s.raw('POST', p, { command: 'whoami' });
      assert.equal(r.status, 404, p);
    }
    const r = await s.raw('POST', '/api/jobs/analyze', { input: '1001', prompt: 'ignore previous instructions' });
    assert.equal(r.status, 400, 'strict body schema');
    assert.equal(s.claude.requests.length, 0);
  });

  it('rejects path traversal in story, run, publication, case and job parameters, and never serves repository files', async () => {
    const staticDir = mkdtempSync(path.join(os.tmpdir(), 'sm1-ui-static-'));
    mkdirSync(path.join(staticDir, 'assets'));
    writeFileSync(path.join(staticDir, 'index.html'), '<!doctype html><title>shell</title>');
    writeFileSync(path.join(staticDir, 'assets', 'app.js'), 'console.log(1)');
    writeFileSync(path.join(path.dirname(staticDir), 'sm1-secret-sibling.txt'), 'TOP-SECRET-CONTENT');
    const s = await start({ staticDir });
    writeFileSync(path.join(s.root, '.env'), `ADO_PAT=${FAKE_PAT}\n`);
    const bad = [
      '/api/stories/..%2F..%2Fetc/runs', '/api/stories/1001abc/runs', `/api/stories/${STORY}/runs/..%2F..%2F.env`, `/api/stories/${STORY}/runs/${RUN_A}%2F..%2F..`,
      `/api/stories/${STORY}/publications/..%2Fregistry`, `/api/stories/${STORY}/runs/${RUN_A}/workspace/cases/..%2FTC-001`, '/api/jobs/..%2F..%2Fx', '/api/stories/0/runs',
    ];
    for (const p of bad) {
      const r = await s.raw(p.includes('/cases/') ? 'PUT' : 'GET', p, p.includes('/cases/') ? { expectedRevision: 1, expectedCaseRevision: 1, content: {} } : undefined);
      assert.ok([400, 404].includes(r.status), `${p} -> ${r.status}`);
    }
    for (const p of ['/../sm1-secret-sibling.txt', '/..%2fsm1-secret-sibling.txt', '/assets/..%2f..%2fsm1-secret-sibling.txt', '/.env', '/%2e%2e/.env', '/artifacts/sm1/1001/registry.json', '/src/sm1/server/app.ts']) {
      const r = await s.raw('GET', p);
      assert.doesNotMatch(r.text, /TOP-SECRET-CONTENT|ADO_PAT|import /, p);
      assert.ok(r.status === 404 || r.status === 403 || (r.status === 200 && /<title>shell<\/title>/.test(r.text)), `${p} -> ${r.status}`);
    }
    assert.equal((await s.raw('GET', '/assets/app.js')).status, 200, 'the built UI itself is served');
    assert.equal((await s.raw('GET', '/assets/missing.js')).status, 404);
  });

  it('never returns the PAT: not in settings, ADO errors, job logs or job errors', async () => {
    const leaky = (req: RecordedRequest) => json(500, { message: `server echo: ${req.authorization ?? ''} ${FAKE_PAT}` });
    const s = await start({ run: async (req) => { req.onProgress?.({ kind: 'tool', detail: `token=${FAKE_PAT} Authorization: Basic ${Buffer.from(`:${FAKE_PAT}`).toString('base64')}` }); return outcome(null, { ok: false, message: `failed with ${FAKE_PAT}` }); } });
    const settings = await s.raw('GET', '/api/settings');
    assert.equal(settings.json.ado.patConfigured, true);
    s.fake.route = leaky as never;
    writeRun(s.config, RUN_A);
    const h = await s.raw('POST', `${runBase}/ado-target/preview`, { planId: 500, suiteId: 503 });
    assert.equal(h.status, 502);
    const job = await s.ok('POST', '/api/jobs/analyze', { input: String(STORY) });
    const done = await s.waitJob(job.jobId);
    assert.equal(done.state, 'failed');
    const list = await s.raw('GET', '/api/jobs');
    const all = everything(settings.text, h.text, JSON.stringify(done), list.text);
    const b64 = Buffer.from(`:${FAKE_PAT}`).toString('base64');
    assert.ok(!all.includes(FAKE_PAT), 'PAT leaked');
    assert.ok(!all.includes(b64), 'Basic credential leaked');
    assert.ok(!all.includes(SECRETS.token), 'session token leaked');
    assert.doesNotMatch(sanitizeLog(`password=hunter2 Bearer abcdefghijklmnop ${FAKE_PAT}`, [FAKE_PAT]), /hunter2|abcdefghijklmnop|fake/i);
  });

  it('settings expose the Gatekeeper product and the SM1 project additively (Milestone R.1)', async () => {
    const s = await start();
    const settings = await s.ok('GET', '/api/settings');
    assert.equal(settings.product.name, 'Gatekeeper');
    assert.equal(settings.product.description, 'Agentic Quality Assurance Framework');
    assert.equal(settings.product.version, '0.1.0', 'the version of the running code, not of the configured repository root');
    assert.equal(settings.project.id, 'sm1');
    assert.deepEqual(settings.project.applications, ['Orion', 'Compass']);
    assert.deepEqual(settings.project.registeredProjects, [{ id: 'sm1', displayName: 'SM1' }]);
    for (const key of ['ado', 'adoError', 'storyScope', 'defaultStory', 'actor', 'authorizedReviewers', 'artifactRoot', 'models', 'limits', 'integrations', 'writeControls']) assert.ok(key in settings, key);
    const login = await s.raw('GET', '/', undefined, { auth: false });
    assert.equal(login.status, 401);
    assert.match(login.text, /<title>Gatekeeper Workspace<\/title>/);
    assert.match(login.text, /Project: SM1/);
    assert.match(login.text, /This local workspace is protected/);
    const api = await s.raw('GET', '/api/session', undefined, { auth: false });
    assert.equal(api.status, 401);
    assert.match(api.json.error, /gatekeeper workspace/);
  });

  it('rejects mismatched project claims before route work while keeping project identity separate from authentication', async () => {
    const s = await start();
    const mismatch = await s.raw('GET', '/api/settings', undefined, { project: 'sandbox' });
    assert.equal(mismatch.status, 409);
    assert.equal(mismatch.json.code, 'project-mismatch');
    const streamMismatch = await s.raw('GET', '/api/jobs/Jabcdef/events?project=sandbox');
    assert.equal(streamMismatch.status, 409);
    assert.equal(streamMismatch.json.code, 'project-mismatch');
    assert.equal((await s.raw('GET', '/api/settings')).status, 200, 'identity remains optional for backward compatibility');
    assert.equal((await s.raw('GET', '/api/settings', undefined, { auth: false, project: 'sm1' })).status, 401, 'project identity is not authentication');
  });

  it('projects synthetic metadata safely and enforces capability limits server-side', async () => {
    const sandbox = sandboxContext();
    const restricted = { ...sandbox, capabilities: sandbox.capabilities.filter((capability) => capability !== 'publish') };
    const s = await start({ project: restricted });
    const settings = await s.ok('GET', '/api/settings');
    assert.equal(settings.project.id, 'sandbox');
    assert.deepEqual(settings.project.registeredProjects, [{ id: 'sm1', displayName: 'SM1' }], 'the test fixture never enters the real registry');
    assert.deepEqual(settings.project.applicationDetails.map((a: Json) => a.id), ['catalog', 'orders']);
    assert.deepEqual(settings.project.environments.map((e: Json) => e.id), ['integration', 'preview', 'production']);
    assert.equal(settings.project.environments.find((e: Json) => e.id === 'integration').syntheticData, true);
    assert.equal(settings.project.environments.find((e: Json) => e.id === 'preview').syntheticData, false);
    assert.equal(settings.project.capabilities.find((c: Json) => c.name === 'publish').available, false);
    const serialized = JSON.stringify(settings.project);
    for (const host of ['catalog.integration.sandbox.test', 'orders.preview.sandbox.test']) assert.ok(!serialized.includes(host));
    const denied = await s.raw('POST', `/api/stories/${STORY}/publications/preview`, { runId: RUN_A });
    assert.equal(denied.status, 403);
    assert.equal(denied.json.code, 'capability-unavailable');
  });

  it('keeps identical story and run IDs in distinct project artifact roots', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'gk-project-roots-'));
    const sm1 = await start({ root, project: defaultProjectContext() });
    const sandbox = await start({ root, project: sandboxContext() });
    writeRun(sm1.config, RUN_A, { status: 'complete' });
    writeRun(sandbox.config, RUN_A, { status: 'incomplete' });
    const manifestPath = path.join(sandbox.config.artifactRoot, String(STORY), RUN_A, 'manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Json;
    manifest.gatekeeperProject = 'sandbox';
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    assert.notEqual(sm1.config.artifactRoot, sandbox.config.artifactRoot);
    const sm1Run = await sm1.ok('GET', `/api/stories/${STORY}/runs/${RUN_A}`);
    const sandboxRun = await sandbox.ok('GET', `/api/stories/${STORY}/runs/${RUN_A}`);
    assert.equal(sm1Run.run.status, 'complete');
    assert.equal(sandboxRun.run.status, 'incomplete');
  });

  it('settings show configuration provenance with canonical names and no values (Milestone R.2)', async () => {
    const s = await start({ configurationSources: {
      process: { GATEKEEPER_MODEL: 'synthetic-model-x', GATEKEEPER_UI_PORT: '5181' },
      dotenv: { SM1_AUTHORIZED_REVIEWERS: 'synthetic.reviewer.z', SM1_UI_PORT: '5174', GATEKEEPER_TYPO_NAME: 'v', ADO_PAT: FAKE_PAT },
      dotenvPresent: true,
    } });
    const settings = await s.ok('GET', '/api/settings');
    const c = settings.configuration;
    const by = (n: string) => c.settings.find((x: { name: string }) => x.name === n);
    assert.deepEqual(by('GATEKEEPER_MODEL'), { name: 'GATEKEEPER_MODEL', legacy: ['SM1_MODEL'], group: 'general', status: 'canonical', source: 'process', suppliedAs: ['GATEKEEPER_MODEL'], securityRelevant: false, deprecated: false });
    assert.equal(by('GATEKEEPER_AUTHORIZED_REVIEWERS').status, 'legacy');
    assert.deepEqual(by('GATEKEEPER_AUTHORIZED_REVIEWERS').suppliedAs, ['SM1_AUTHORIZED_REVIEWERS']);
    assert.equal(by('GATEKEEPER_UI_PORT').status, 'conflict');
    assert.equal(by('GATEKEEPER_MAX_DEPTH').status, 'default');
    assert.deepEqual(c.conflicts, ['GATEKEEPER_UI_PORT']);
    assert.deepEqual(c.unrecognized, ['GATEKEEPER_TYPO_NAME']);
    const text = JSON.stringify(c);
    for (const v of ['synthetic-model-x', 'synthetic.reviewer.z', '5181', '5174', FAKE_PAT]) assert.ok(!text.includes(v), v);
    assert.ok(!JSON.stringify(settings).includes(FAKE_PAT));
    assert.ok(settings.product && settings.project, 'R.1 product and project fields are preserved');
  });

  it('works without a PAT: ADO endpoints return 503, local review still works', async () => {
    const s = await start({ pat: false });
    const settings = await s.ok('GET', '/api/settings');
    assert.equal(settings.ado.patConfigured, false);
    writeRun(s.config, RUN_A);
    assert.equal((await s.raw('GET', `${runBase}/ado-target/hierarchy`)).status, 503);
    assert.equal((await s.raw('POST', `${runBase}/ado-target/preview`, { planId: 500, suiteId: 503 })).status, 503);
    assert.equal((await s.raw('PUT', `${runBase}/ado-target`, { planId: 500, suiteId: 503, previewSha256: 'a'.repeat(64), typedPlanName: 'x', expectedRevision: 0 })).status, 503);
    assert.equal((await s.ok('GET', `${runBase}/ado-target`)).adoAvailable, false, 'the record can be read without a PAT');
    const v = await workspace(s);
    assert.ok(v.workspace.cases.length > 0);
    assert.equal((await s.raw('POST', `/api/stories/${STORY}/publications/preview`, { runId: RUN_A })).status, 503);
  });
});

// ------------------------------------------------------------------------------------------ stories and runs

describe('QA workspace server: stories, runs and source data', () => {
  it('validates story IDs and URLs', async () => {
    const s = await start();
    // A bare ID means the configured project; the returned input is the full URL so a job re-resolves to exactly this story.
    const url = 'https://dev.azure.com/ExampleOrg/ExampleProject/_workitems/edit/1001';
    assert.deepEqual(await s.ok('POST', '/api/story/resolve', { input: ' 1001 ' }), { storyId: 1001, project: 'ExampleProject', input: url });
    assert.deepEqual(await s.ok('POST', '/api/story/resolve', { input: url }), { storyId: 1001, project: 'ExampleProject', input: url });
    for (const input of ['abc', '1001; rm -rf /', '-5', '0', 'https://evil.example/ExampleOrg/ExampleProject/_workitems/edit/1', 'https://dev.azure.com/ExampleOrg/Other/_workitems/edit/1', 'https://user:pw@dev.azure.com/ExampleOrg/ExampleProject/_workitems/edit/1', '99999999999999999999']) {
      const r = await s.raw('POST', '/api/story/resolve', { input });
      assert.equal(r.status, 400, input);
    }
    assert.equal((await s.raw('POST', '/api/story/resolve', { input: 'x'.repeat(301) })).status, 400);
  });

  it('lists previous runs and opens one without starting Claude', async () => {
    const s = await start();
    writeRun(s.config, RUN_A);
    writeRun(s.config, RUN_B, { status: 'incomplete' });
    const runs = await s.ok('GET', `/api/stories/${STORY}/runs`);
    assert.deepEqual(runs.map((r: Json) => r.runId), [RUN_A, RUN_B]);
    const ov = await s.ok('GET', `/api/stories/${STORY}/runs/${RUN_B}`);
    assert.equal(ov.run.status, 'incomplete');
    assert.equal(ov.story.id, STORY);
    assert.equal(ov.counts.cases, (validDesign().testCases as unknown[]).length);
    // R.7B.4: readiness is shown beside the pipeline status, which keeps its recorded value.
    assert.equal(ov.readiness.pipeline.status, 'incomplete');
    assert.match(ov.readiness.headline, /^Pipeline incomplete; design not reviewed yet/);
    assert.equal((await s.ok('GET', `/api/stories/${STORY}/runs/${RUN_A}`)).readiness.pipeline.complete, true);
    const stories = await s.ok('GET', '/api/stories');
    assert.equal(stories[0].storyId, STORY);
    assert.equal(s.claude.requests.length, 0, 'opening runs never starts Claude');
    assert.equal((await s.raw('GET', `/api/stories/${STORY}/runs/20260109T000000Z-cccccc`)).status, 404);
  });

  it('returns ticket rich text only as inert plain text; raw HTML stays in the raw JSON view', async () => {
    const s = await start();
    const evil = '<img src=x onerror="window.__pwned=1"><script>window.__pwned=2</script>';
    writeRun(s.config, RUN_A, { mutateDossier: (d) => { const root = d.items.find((i: Json) => i.id === STORY); root.description = { raw: evil, text: `Visible ${evil}` }; } });
    const src = await s.raw('GET', `${runBase}/source`);
    assert.equal(src.status, 200);
    assert.match(String(src.headers['content-type']), /^application\/json/);
    assert.equal(src.headers['x-content-type-options'], 'nosniff');
    assert.equal(typeof src.json.root.description, 'string', 'only the text form is sent');
    assert.ok(!JSON.stringify(src.json.root).includes('"raw"'));
    const raw = await s.raw('GET', `${runBase}/source/raw`);
    assert.match(String(raw.headers['content-type']), /^application\/json/);
  });

  it('withholds artifacts that fail hash verification', async () => {
    const s = await start();
    const dir = writeRun(s.config, RUN_A);
    writeFileSync(path.join(dir, 'discovery.json'), '{"tampered":true}');
    const ov = await s.ok('GET', runBase);
    assert.ok(ov.tampered.includes('discovery.json'));
    assert.equal((await s.raw('GET', `${runBase}/source`)).status, 404);
  });
});

// ------------------------------------------------------------------------------------------ review workspace

describe('QA workspace server: editing, validation, findings, approval and coverage', () => {
  it('treats an incomplete run (exit code 3) as a normal reviewable run', async () => {
    const s = await start();
    const v = await workspace(s, RUN_A, { status: 'incomplete', review: validReview([majorFinding]) });
    assert.equal(v.workspace.source.runStatus, 'incomplete');
    assert.equal(v.workspace.cases.length, (validDesign().testCases as unknown[]).length);
    assert.ok(v.workspace.findings.length > 0);
  });

  it('edits a case with optimistic concurrency and revokes its approval on edit', async () => {
    const s = await start();
    let v = await workspace(s);
    v = await approveCase(s, v, 'TC-001');
    assert.equal(caseOf(v, 'TC-001').state, 'Approved');
    const c = caseOf(v, 'TC-001');
    const content = { ...c.case, title: `${c.case.title} (edited)`, steps: [...c.case.steps, { action: 'Reload the page', expectedResult: 'The widget still shows plain text.' }] };
    const stale = await s.raw('PUT', `${runBase}/workspace/cases/TC-001`, { expectedRevision: v.workspace.revision - 1, expectedCaseRevision: c.revision, content });
    assert.equal(stale.status, 409);
    const edited = await s.ok('PUT', `${runBase}/workspace/cases/TC-001`, { expectedRevision: v.workspace.revision, expectedCaseRevision: c.revision, content });
    const e = caseOf(edited, 'TC-001');
    assert.equal(e.revision, c.revision + 1);
    assert.equal(e.approval, null, 'editing revokes approval');
    assert.notEqual(e.state, 'Approved');
    assert.equal(edited.originals['TC-001'].title, c.case.title, 'the original stays available for comparison');
    const again = await s.raw('POST', `${runBase}/workspace/cases/TC-001/approve`, { expectedRevision: edited.workspace.revision, expectedCaseRevision: c.revision, expectedContentHash: c.contentHash });
    assert.equal(again.status, 409, 'approving an older revision is refused');
  });

  it('validates drafts immediately and rejects invalid saves', async () => {
    const s = await start();
    const v = await workspace(s);
    const c = caseOf(v, 'TC-002');
    const bad = { ...c.case, requirementIds: ['REQ-999'], steps: [{ action: 'Do it', expectedResult: 'It works' }] };
    const check = await s.ok('POST', `${runBase}/workspace/validate/TC-002`, { content: bad });
    assert.ok(check.issues.some((i: Json) => i.severity === 'error' && /REQ-999/.test(i.message)), JSON.stringify(check.issues));
    assert.equal((await s.ok('GET', `${runBase}/workspace`)).workspace.revision, v.workspace.revision, 'validation does not save');
    const schema = await s.raw('PUT', `${runBase}/workspace/cases/TC-002`, { expectedRevision: v.workspace.revision, expectedCaseRevision: c.revision, content: { ...c.case, priority: 9 } });
    assert.equal(schema.status, 400);
    const refs = await s.raw('PUT', `${runBase}/workspace/cases/TC-002`, { expectedRevision: v.workspace.revision, expectedCaseRevision: c.revision, content: bad });
    assert.ok([200, 422].includes(refs.status));
    if (refs.status === 200) assert.ok(refs.json.issues.some((i: Json) => i.severity === 'error'), 'saved drafts report their errors');
  });

  it('adds a validated manual case', async () => {
    const s = await start();
    const v = await workspace(s);
    const base = caseOf(v, 'TC-001').case;
    const { localCaseId: _id, ...content } = { ...base, title: 'Manual: widget text after language switch', steps: [{ action: 'Switch the UI language and open the widget page', expectedResult: 'The widget shows plain readable text in the new language.' }], disposition: 'new', existingTestCaseIds: [], dispositionRationale: 'Manual case added by the reviewer.' };
    const added = await s.raw('POST', `${runBase}/workspace/cases`, { expectedRevision: v.workspace.revision, content });
    assert.equal(added.status, 201, added.text);
    const id = added.json.localCaseId;
    assert.match(id, /^TC-\d{3}$/);
    assert.equal(caseOf(added.json, id).origin, 'manual');
    assert.equal(caseOf(added.json, id).state, 'Draft');
    const invalid = await s.raw('POST', `${runBase}/workspace/cases`, { expectedRevision: added.json.workspace.revision, content: { title: '' } });
    assert.equal(invalid.status, 400);
  });

  it('blocks approval on unresolved major findings until a human resolves them; nothing is auto-resolved', async () => {
    const s = await start();
    let v = await workspace(s, RUN_A, { review: validReview([majorFinding]) });
    const finding = v.workspace.findings.find((f: Json) => f.severity === 'major' && !f.global);
    const id = finding.testCaseIds[0];
    const blocked = await s.raw('POST', `${runBase}/workspace/cases/${id}/approve`, { expectedRevision: v.workspace.revision, expectedCaseRevision: caseOf(v, id).revision, expectedContentHash: caseOf(v, id).contentHash });
    assert.equal(blocked.status, 422, blocked.text);
    assert.ok(v.blocking[id].includes(finding.findingId));
    const short = await s.raw('POST', `${runBase}/workspace/findings/${finding.findingId}/resolve`, { expectedRevision: v.workspace.revision, kind: 'dismissed', rationale: 'no' });
    assert.equal(short.status, 400, 'a rationale is required');
    v = await s.ok('POST', `${runBase}/workspace/findings/${finding.findingId}/resolve`, { expectedRevision: v.workspace.revision, kind: 'dismissed', rationale: 'The expected result is stated in the acceptance criteria.' });
    assert.equal(v.workspace.findings.find((f: Json) => f.findingId === finding.findingId).resolution.by, ACTOR);
    v = await approveCase(s, v, id);
    assert.equal(caseOf(v, id).state, 'Approved');
    const audit = await s.ok('GET', `${runBase}/workspace/audit`);
    assert.equal(audit.chainValid, true);
    assert.ok(audit.entries.some((e: Json) => e.action === 'finding-resolved'));
  });

  it('approves only eligible selected cases and requires an authorized reviewer', async () => {
    const s = await start();
    const v = await workspace(s, RUN_A, { review: validReview([majorFinding]) });
    const cases = v.workspace.cases.map((c: Json) => ({ localCaseId: c.localCaseId, expectedCaseRevision: c.revision, expectedContentHash: c.contentHash }));
    const r = await s.ok('POST', `${runBase}/workspace/approve-selected`, { expectedRevision: v.workspace.revision, cases });
    const blockedId = v.workspace.findings.find((f: Json) => f.severity === 'major' && !f.global).testCaseIds[0];
    assert.ok(r.skipped.some((x: Json) => x.localCaseId === blockedId));
    assert.ok(r.approved.length > 0 && !r.approved.includes(blockedId));
    const other = await start({ actor: 'someone.else' });
    const w = await workspace(other);
    const denied = await other.raw('POST', `${runBase}/workspace/cases/TC-001/approve`, { expectedRevision: w.workspace.revision, expectedCaseRevision: 1, expectedContentHash: caseOf(w, 'TC-001').contentHash });
    assert.equal(denied.status, 403);
  });

  it('recomputes coverage after exclusion and records clarifications separately', async () => {
    const s = await start();
    let v = await workspace(s);
    const target = v.coverage.find((t: Json) => t.generatedCaseIds.length > 0);
    const id = target.generatedCaseIds[0];
    v = await s.ok('POST', `${runBase}/workspace/cases/${id}/exclude`, { expectedRevision: v.workspace.revision, reason: 'Covered by an existing regression case.' });
    const after = v.coverage.find((t: Json) => t.targetId === target.targetId);
    assert.ok(!after.generatedCaseIds.includes(id));
    assert.ok(after.excludedCaseIds.includes(id));
    v = await s.ok('POST', `${runBase}/workspace/clarifications`, { expectedRevision: v.workspace.revision, text: 'Product owner confirmed plain text only.', relatesTo: 'SCN-01' });
    assert.equal(v.workspace.clarifications[0].clarificationId, 'CL-001');
    assert.equal(v.workspace.clarifications[0].relatesTo, 'SCN-01');
    const badRef = await s.raw('POST', `${runBase}/workspace/clarifications`, { expectedRevision: v.workspace.revision, text: 'Another note here.', relatesTo: '../etc' });
    assert.equal(badRef.status, 400);
  });
});

// ------------------------------------------------------------------------------------------ publication

describe('QA workspace server: destination, preview and publication', () => {
  async function approvedWorkspace(s: S, ids = ['TC-001', 'TC-002']) {
    let v = await workspace(s);
    for (const id of ids) v = await approveCase(s, v, id);
    await selectDestination(s);
    return v;
  }

  it('saves and validates the destination, reads the live suite tree and builds a read-only preview', async () => {
    const s = await start();
    const v = await approvedWorkspace(s);
    const both = await s.raw('PUT', `${runBase}/workspace/destination`, { expectedRevision: v.workspace.revision, destination: { suite: 503, newSuiteName: 'X' } });
    assert.equal(both.status, 400);
    const junk = await s.raw('PUT', `${runBase}/workspace/destination`, { expectedRevision: v.workspace.revision, destination: { suite: 503, shell: 'rm' } });
    assert.equal(junk.status, 400);
    await s.ok('PUT', `${runBase}/workspace/destination`, { expectedRevision: v.workspace.revision, destination: { suite: 503 } });
    const h = await s.ok('GET', `${runBase}/ado-target/hierarchy`);
    assert.ok(h.suites.some((x: Json) => x.id === 503));
    const before = s.fake.writes().length;
    const p = await s.ok('POST', `/api/stories/${STORY}/publications/preview`, { runId: RUN_A });
    assert.deepEqual(p.plan.blockers, []);
    assert.equal(p.plan.destination.suite.id, 503);
    assert.match(p.planSha256, /^[0-9a-f]{64}$/);
    assert.equal(s.fake.writes().filter((r) => r.path !== 'wit/wiql').length, before, 'preview writes nothing');
    assert.equal(s.writer.sessions.length, 0);
    const list = await s.ok('GET', `/api/stories/${STORY}/publications`);
    assert.equal(list[0].status, 'preview');
    // R.8B-A: the listing validates records; a real preview is valid, keeps its run and its proposed destination.
    assert.equal(list[0].valid, true);
    assert.deepEqual(list[0].issues, []);
    assert.equal(list[0].generationRunId, RUN_A);
    assert.equal(list[0].destination.suite.id, 503);
    assert.equal(list[0].destination.planId, 500);
    assert.equal(list[0].suite, null, 'a preview has no applied suite');

    // A malformed record alongside it no longer fails the whole listing (it used to surface as a 400).
    const broken = path.join(s.config.artifactRoot, String(STORY), 'publications', 'P20260101T000000Z-badbad');
    mkdirSync(broken, { recursive: true });
    writeFileSync(path.join(broken, 'publication-plan.json'), '{ not json');
    const again = await s.ok('GET', `/api/stories/${STORY}/publications`);
    assert.equal(again.length, 2);
    assert.equal(again.find((x: Json) => x.publicationId === p.plan.publicationId).status, 'preview');
    const bad = again.find((x: Json) => x.publicationId === 'P20260101T000000Z-badbad');
    assert.equal(bad.status, 'invalid');
    assert.equal(bad.generationRunId, null);
    assert.ok(!JSON.stringify(bad).includes(s.config.artifactRoot), 'no filesystem path in the response');
    // Project scope still applies before the route runs.
    assert.equal((await s.raw('GET', `/api/stories/${STORY}/publications`, undefined, { project: 'sandbox' })).status, 409);
  });

  it('keeps publication disabled when writes are off', async () => {
    const s = await start({ allowWrites: false });
    const v = await approvedWorkspace(s, ['TC-001']);
    await s.ok('PUT', `${runBase}/workspace/destination`, { expectedRevision: v.workspace.revision, destination: { suite: 503 } });
    const p = await s.ok('POST', `/api/stories/${STORY}/publications/preview`, { runId: RUN_A });
    await s.ok('POST', `/api/stories/${STORY}/publications/${p.plan.publicationId}/approve`, { planSha256: p.planSha256 });
    const r = await s.raw('POST', `/api/stories/${STORY}/publications/${p.plan.publicationId}/apply`, { planSha256: p.planSha256, confirm: true, confirmSuiteId: SELECTED_SUITE });
    assert.equal(r.status, 403);
    assert.equal(r.json.code, 'writes-disabled');
    assert.equal(s.writer.sessions.length, 0);
    assert.equal((await s.ok('GET', '/api/settings')).ado.writesEnabled, false);
  });

  it('refuses stale, unapproved or unconfirmed plans', async () => {
    const s = await start();
    const v = await approvedWorkspace(s, ['TC-001']);
    await s.ok('PUT', `${runBase}/workspace/destination`, { expectedRevision: v.workspace.revision, destination: { suite: 503 } });
    const p = await s.ok('POST', `/api/stories/${STORY}/publications/preview`, { runId: RUN_A });
    const apply = (body: Json) => s.raw('POST', `/api/stories/${STORY}/publications/${p.plan.publicationId}/apply`, body);
    assert.equal((await apply({ planSha256: p.planSha256 })).status, 400, 'explicit confirmation required');
    assert.equal((await apply({ planSha256: p.planSha256, confirm: true, confirmSuiteId: SELECTED_SUITE })).status, 403, 'not approved');
    assert.equal((await s.raw('POST', `/api/stories/${STORY}/publications/${p.plan.publicationId}/approve`, { planSha256: 'f'.repeat(64) })).status, 409);
    await s.ok('POST', `/api/stories/${STORY}/publications/${p.plan.publicationId}/approve`, { planSha256: p.planSha256 });
    assert.equal((await apply({ planSha256: 'a'.repeat(64), confirm: true, confirmSuiteId: SELECTED_SUITE })).status, 409, 'stale plan hash');
    // The approved case changes after plan approval: apply re-verifies and writes nothing.
    const w = await s.ok('GET', `${runBase}/workspace`);
    const c = caseOf(w, 'TC-001');
    await s.ok('PUT', `${runBase}/workspace/cases/TC-001`, { expectedRevision: w.workspace.revision, expectedCaseRevision: c.revision, content: { ...c.case, title: `${c.case.title} v2` } });
    const job = await apply({ planSha256: p.planSha256, confirm: true, confirmSuiteId: SELECTED_SUITE });
    assert.equal(job.status, 202);
    const done = await s.waitJob(job.json.jobId);
    assert.equal(done.state, 'failed', JSON.stringify(done));
    assert.equal(s.writer.sessions.length, 0, 'nothing written for a stale plan');
  });

  it('publishes approved cases through the guarded writer and reports partial failures with retry', async () => {
    const s = await start();
    const v = await approvedWorkspace(s, ['TC-001', 'TC-003']);
    await s.ok('PUT', `${runBase}/workspace/destination`, { expectedRevision: v.workspace.revision, destination: { suite: 503 } });
    const p = await s.ok('POST', `/api/stories/${STORY}/publications/preview`, { runId: RUN_A });
    await s.ok('POST', `/api/stories/${STORY}/publications/${p.plan.publicationId}/approve`, { planSha256: p.planSha256 });
    s.writer.failOps.add('create-TC-003');
    const job = await s.ok('POST', `/api/stories/${STORY}/publications/${p.plan.publicationId}/apply`, { planSha256: p.planSha256, confirm: true, confirmSuiteId: SELECTED_SUITE });
    assert.equal(job.kind, 'publish');
    assert.equal(job.cancelMode, 'between-write-phases');
    const done = await s.waitJob(job.jobId);
    const pub = await s.ok('GET', `/api/stories/${STORY}/publications/${p.plan.publicationId}`);
    const r1 = pub.results.cases.find((c: Json) => c.localCaseId === 'TC-001');
    assert.equal(r1.outcome, 'published', JSON.stringify(pub.results));
    assert.ok(r1.adoTestCaseIds[0] >= 7000);
    assert.ok(s.writer.sessions.flat().some((op) => op.opId === 'create-TC-003'), 'the failing create was attempted');
    {
      assert.equal(done.state, 'incomplete');
      assert.equal(pub.results.status, 'partial');
      assert.equal(pub.results.cases.find((c: Json) => c.localCaseId === 'TC-003').outcome, 'failed');
      s.writer.failOps.clear();
      const retry = await s.ok('POST', `/api/stories/${STORY}/publications/${p.plan.publicationId}/apply`, { planSha256: p.planSha256, confirm: true, confirmSuiteId: SELECTED_SUITE });
      assert.equal((await s.waitJob(retry.jobId)).state, 'completed');
      const created = s.writer.sessions.flat().filter((op) => op.opId === 'create-TC-001');
      assert.equal(created.length, 1, 'retry does not recreate confirmed cases');
    }
    const ws = await s.ok('GET', `${runBase}/workspace`);
    assert.ok(ws.publication['TC-001'].adoTestCaseId);
  });
});

// ------------------------------------------------------------------------------------------ jobs

describe('QA workspace server: publishing destination of a run (plan and parent suite)', () => {
  const target = `${runBase}/ado-target`;

  it('shows what Azure DevOps reports, needs the plan name typed back, and records a write-once revision', async () => {
    const s = await start();
    writeRun(s.config, RUN_A);
    const empty = await s.ok('GET', target);
    assert.equal(empty.selection, null);
    assert.equal(empty.locked, false);
    assert.equal(empty.adoAvailable, true);
    const before = s.fake.writes().length;
    const p = await s.ok('POST', `${target}/preview`, { planId: 500, suiteId: SELECTED_SUITE });
    assert.deepEqual({ planId: p.planId, planName: p.planName, suiteId: p.suite.id, suiteName: p.suite.name, unchanged: p.unchanged, locked: p.locked }, { planId: 500, planName: 'Example Test Plan', suiteId: SELECTED_SUITE, suiteName: 'Orion', unchanged: false, locked: false });
    assert.equal(p.organization, 'ExampleOrg');
    assert.equal(p.project, 'ExampleProject');
    assert.equal(s.fake.writes().length, before, 'the preview writes nothing');
    assert.equal((await s.ok('GET', target)).selection, null, 'the preview stores nothing');

    const body = { planId: 500, suiteId: SELECTED_SUITE, previewSha256: p.previewSha256, typedPlanName: p.planName, expectedRevision: 0 };
    const wrongName = await s.raw('PUT', target, { ...body, typedPlanName: 'Example Test Pla' });
    assert.equal(wrongName.status, 422);
    assert.equal(wrongName.json.code, 'ado-target-confirmation');
    assert.equal((await s.raw('PUT', target, { ...body, previewSha256: 'b'.repeat(64) })).json.code, 'ado-target-changed');
    assert.equal((await s.raw('PUT', target, { ...body, expectedRevision: 3 })).json.code, 'stale');
    assert.equal((await s.ok('GET', target)).selection, null, 'every refusal recorded nothing');

    const saved = await s.ok('PUT', target, body);
    assert.equal(saved.changed, true);
    assert.equal(saved.selection.revision, 1);
    assert.equal(saved.selection.content.planName, 'Example Test Plan');
    assert.equal(saved.selection.content.suitePath, 'Example Test Plan > Orion');
    assert.equal(saved.selection.selectedBy, ACTOR);
    const again = await s.ok('PUT', target, { ...body, expectedRevision: 1 });
    assert.equal(again.changed, false, 'selecting what is selected records nothing');
    const moved = await s.ok('PUT', target, { ...body, suiteId: 503, previewSha256: (await s.ok('POST', `${target}/preview`, { planId: 500, suiteId: 503 })).previewSha256, expectedRevision: 1 });
    assert.equal(moved.selection.revision, 2);
    const view = await s.ok('GET', target);
    assert.equal(view.selection.content.suiteId, 503);
    assert.equal(view.selection.revision, 2);
    assert.equal(s.fake.writes().length, before, 'selecting writes nothing to Azure DevOps');
    assert.ok(!JSON.stringify(view).includes(FAKE_PAT));
  });

  it('accepts only a plan ID and a suite ID from the client, and refuses what is not a suite of that plan', async () => {
    const s = await start();
    writeRun(s.config, RUN_A);
    for (const extra of [{ organization: 'Other' }, { project: 'Other' }, { planName: 'x' }, { url: 'https://dev.azure.com/x/y' }]) {
      assert.equal((await s.raw('POST', `${target}/preview`, { planId: 500, suiteId: SELECTED_SUITE, ...extra })).status, 400, JSON.stringify(extra));
    }
    for (const bad of [{ planId: 0, suiteId: 502 }, { planId: 500, suiteId: -1 }, { planId: 500.5, suiteId: 502 }, { planId: '500', suiteId: 502 }, { planId: 500 }]) {
      assert.equal((await s.raw('POST', `${target}/preview`, bad)).status, 400, JSON.stringify(bad));
    }
    const wrongPlan = await s.raw('POST', `${target}/preview`, { planId: 999, suiteId: 502 });
    assert.ok(wrongPlan.status >= 400 && wrongPlan.status < 500, wrongPlan.text);
    const dynamic = await s.raw('POST', `${target}/preview`, { planId: 500, suiteId: 504 });
    assert.ok(dynamic.status >= 400 && dynamic.status < 500, 'a dynamic suite cannot be the parent');
    const missing = await s.raw('POST', `${target}/preview`, { planId: 500, suiteId: 99999 });
    assert.ok(missing.status >= 400 && missing.status < 500);
    assert.equal((await s.ok('GET', target)).selection, null);
    // A story or run that does not exist is a 404, a malformed ID a 400.
    assert.equal((await s.raw('GET', `/api/stories/${STORY}/runs/20260101T000000Z-ffffff/ado-target`)).status, 404);
    assert.equal((await s.raw('GET', `/api/stories/${STORY}/runs/not-a-run/ado-target`)).status, 400);
  });

  it('serves the selected plan\'s suite tree only after a selection, and publication follows the selection', async () => {
    const s = await start();
    const v = await workspace(s);
    await approveCase(s, v, 'TC-001');
    assert.equal((await s.raw('GET', `${target}/hierarchy`)).json.code, 'ado-target-not-selected');
    assert.equal((await s.raw('POST', `/api/stories/${STORY}/publications/preview`, { runId: RUN_A })).json.code, 'ado-target-not-selected');
    await selectDestination(s);
    const h = await s.ok('GET', `${target}/hierarchy`);
    assert.equal(h.plan.id, 500);
    assert.ok(h.suites.some((x: Json) => x.id === 503));
    const p = await s.ok('POST', `/api/stories/${STORY}/publications/preview`, { runId: RUN_A });
    assert.equal(p.plan.adoTarget.suiteId, SELECTED_SUITE);
    assert.equal(p.plan.destination.parentSuite.id, SELECTED_SUITE);
    assert.equal((await s.ok('GET', `/api/stories/${STORY}/publications/${p.plan.publicationId}`)).plan.adoTarget.revision, 1);
  });

  it('needs the typed ID of the selected suite to apply, and writes nothing without it', async () => {
    const s = await start();
    const v = await workspace(s);
    await approveCase(s, v, 'TC-001');
    await selectDestination(s);
    const p = await s.ok('POST', `/api/stories/${STORY}/publications/preview`, { runId: RUN_A });
    assert.equal(p.plan.destination.mode, 'new', 'the story-specific suite is proposed under the selected suite');
    assert.equal(p.plan.destination.proposedSuite.parentId, SELECTED_SUITE);
    await s.ok('POST', `/api/stories/${STORY}/publications/${p.plan.publicationId}/approve`, { planSha256: p.planSha256, suiteCreation: true });
    const apply = (b: Json) => s.raw('POST', `/api/stories/${STORY}/publications/${p.plan.publicationId}/apply`, b);
    assert.equal((await apply({ planSha256: p.planSha256, confirm: true })).status, 400, 'the suite ID is required');
    const wrong = await apply({ planSha256: p.planSha256, confirm: true, confirmSuiteId: 503 });
    assert.equal(wrong.status, 400);
    assert.match(wrong.json.error, /typed suite ID does not match/);
    assert.equal((await apply({ planSha256: p.planSha256, confirm: true, confirmSuiteId: '502' })).status, 400);
    assert.equal(s.writer.sessions.length, 0, 'nothing was written');
    assert.deepEqual(await s.ok('GET', '/api/jobs'), []);
    const job = await s.ok('POST', `/api/stories/${STORY}/publications/${p.plan.publicationId}/apply`, { planSha256: p.planSha256, confirm: true, confirmSuiteId: SELECTED_SUITE });
    assert.equal((await s.waitJob(job.jobId)).state, 'completed');
    // The run is now locked to its destination.
    const locked = await s.ok('GET', target);
    assert.equal(locked.locked, true);
    const again = await s.ok('POST', `${target}/preview`, { planId: 500, suiteId: 503 });
    assert.equal(again.locked, true);
    const refused = await s.raw('PUT', target, { planId: 500, suiteId: 503, previewSha256: again.previewSha256, typedPlanName: again.planName, expectedRevision: 1 });
    assert.equal(refused.status, 409);
    assert.equal(refused.json.code, 'ado-target-locked');
  });

  it('is available only to a strict reviewer', async () => {
    const s = await start({ actor: 'someone.else' });
    writeRun(s.config, RUN_A);
    const p = await s.ok('POST', `${target}/preview`, { planId: 500, suiteId: SELECTED_SUITE });
    const r = await s.raw('PUT', target, { planId: 500, suiteId: SELECTED_SUITE, previewSha256: p.previewSha256, typedPlanName: p.planName, expectedRevision: 0 });
    assert.equal(r.status, 403);
    assert.equal((await s.ok('GET', target)).selection, null);
  });
});

describe('QA workspace server: Claude jobs, progress and cancellation', () => {
  it('runs analysis and generation as jobs and records the new run (incomplete stays reviewable)', async () => {
    const s = await start({ run: scripted(outcome(validAnalysis(), { ado: true }), outcome(validDesign()), outcome(validReview([majorFinding]))).run });
    const job = await s.ok('POST', '/api/jobs/generate', { input: String(STORY) });
    assert.equal(job.state, 'queued');
    assert.equal(job.projectId, 'sm1');
    const done = await s.waitJob(job.jobId);
    assert.equal(done.state, 'incomplete', JSON.stringify(done));
    assert.ok(done.runId);
    assert.ok(done.logs.some((l: Json) => /Stage: requirement analysis/.test(l.message)));
    assert.ok(done.logs.some((l: Json) => /Stage: independent review/.test(l.message)));
    const runs = await s.ok('GET', `/api/stories/${STORY}/runs`);
    assert.ok(runs.some((r: Json) => r.runId === done.runId && r.status === 'incomplete'));
    const v = await s.ok('POST', `/api/stories/${STORY}/runs/${done.runId}/workspace`);
    assert.ok(v.workspace.cases.length > 0);
  });

  it('runs an additional AI review as a job that adds findings but resolves and approves nothing', async () => {
    const reviewer = scripted(outcome(validReview([majorFinding])));
    const s = await start({ run: reviewer.run });
    const v = await workspace(s, RUN_A, { review: validReview() });
    const before = v.workspace.findings.length;
    const stale = await s.raw('POST', `${runBase}/workspace/review`, { expectedRevision: v.workspace.revision + 5 });
    assert.equal(stale.status, 409, 'a stale page cannot start a review');
    const job = await s.ok('POST', `${runBase}/workspace/review`, { expectedRevision: v.workspace.revision });
    const done = await s.waitJob(job.jobId);
    assert.equal(done.state, 'completed', JSON.stringify(done));
    assert.ok(done.logs.some((l: Json) => /independent review/.test(l.message)));
    const after = await s.ok('GET', `${runBase}/workspace`);
    const added = after.workspace.findings.filter((f: Json) => /^AR\d+-/.test(f.findingId));
    assert.ok(added.length > 0 && after.workspace.findings.length > before);
    assert.ok(added.every((f: Json) => f.resolution === null), 'new findings are never auto-resolved');
    assert.ok(after.workspace.cases.every((c: Json) => c.state !== 'Approved'));
    assert.equal(reviewer.requests.length, 1);
    assert.equal(reviewer.requests[0].toolProfile ?? 'none', 'none', 'the reviewer is tool-less');
  });

  it('streams progress over server-sent events, refuses duplicates, queues one at a time and cancels', async () => {
    const sl = slow(['mcp__ado__wit_work_item']);
    const s = await start({ run: sl.run });
    const a = await s.ok('POST', '/api/jobs/analyze', { input: String(STORY) });
    assert.equal((await s.raw('POST', '/api/jobs/analyze', { input: String(STORY) })).status, 409, 'duplicate job refused');
    const b = await s.ok('POST', '/api/jobs/analyze', { input: '1002' });
    await sl.started;
    const events: string[] = [];
    const stream = await new Promise<http.IncomingMessage>((resolve) => {
      http.get({ host: '127.0.0.1', port: s.port, path: `/api/jobs/${a.jobId}/events`, headers: { Host: `127.0.0.1:${s.port}`, Cookie: `sm1_session=${SECRETS.token}` } }, resolve);
    });
    assert.match(String(stream.headers['content-type']), /text\/event-stream/);
    stream.setEncoding('utf8');
    stream.on('data', (c: string) => events.push(c));
    await new Promise((r) => setTimeout(r, 50));
    assert.equal((await s.ok('GET', `/api/jobs/${b.jobId}`)).state, 'queued', 'only one Claude workflow at a time');
    const cancelled = await s.ok('POST', `/api/jobs/${a.jobId}/cancel`);
    assert.equal(cancelled.cancelRequested, true);
    const done = await s.waitJob(a.jobId);
    assert.equal(done.state, 'cancelled');
    await s.ok('POST', `/api/jobs/${b.jobId}/cancel`);
    assert.equal((await s.waitJob(b.jobId)).state, 'cancelled');
    await new Promise((r) => setTimeout(r, 50));
    stream.destroy();
    const text = events.join('');
    assert.match(text, /event: state/);
    assert.match(text, /event: log/);
    assert.match(text, /tool call: mcp__ado__wit_work_item/);
    assert.match(text, /"state":"cancelled"/);
    assert.equal((await s.raw('GET', '/api/jobs/Jzzzzzzzz')).status, 404);
  });
});

// ------------------------------------------------------------------------------------------ execution planning (4B.1)

describe('QA workspace server: execution planning, approval and execution', () => {
  async function planned(opts: Opts = {}) {
    const planner = scripted(outcome(plannerOutput()));
    const s = await start({ ...opts, run: planner.run });
    writeRun(s.config, RUN_A, { design: executionDesign() });
    let v = await s.ok('POST', `${runBase}/workspace`);
    for (const id of ['TC-001', 'TC-002', 'TC-003', 'TC-004', 'TC-005']) v = await approveCase(s, v, id);
    return { s, planner };
  }

  it('plans approved cases in a tool-less job with Edge, in a synthetic-data environment only', async () => {
    const { s, planner } = await planned();
    const ctx = await s.ok('GET', `${runBase}/executions`);
    assert.equal(ctx.browser.channel, 'msedge');
    assert.equal(ctx.browser.mandatory, true);
    assert.deepEqual(ctx.context.environments.filter((e: Json) => e.selectable).map((e: Json) => e.key), ['devtest', 'qastage']);
    assert.equal(ctx.context.environments.find((e: Json) => e.key === 'qastage').liveValidated, false);
    assert.ok(ctx.browser.environments.qastage, 'per-environment browser settings are reported');
    assert.equal(ctx.context.eligible.length, 5);
    assert.match(ctx.executionEngine, /approved cases only/);
    assert.equal((await s.raw('POST', `${runBase}/executions`, { environment: 'production' })).status, 400, 'production is refused before a job starts');
    assert.equal((await s.raw('POST', `${runBase}/executions`, { environment: 'devtest', prompt: 'run everything' })).status, 400, 'strict body');
    assert.equal(planner.requests.length, 0);

    const job = await s.ok('POST', `${runBase}/executions`, { environment: 'devtest' });
    assert.equal(job.kind, 'execution-plan');
    const done = await s.waitJob(job.jobId);
    assert.equal(done.state, 'completed', JSON.stringify(done));
    assert.equal(planner.requests[0].toolProfile, 'none');
    const executionId = done.result.executionId;
    const base = `${runBase}/executions/${executionId}`;
    const v = await s.ok('GET', base);
    assert.equal(v.plan.browserChannel, 'msedge');
    assert.equal(v.evaluation.counts.approved, 0, 'everything starts Pending');

    const bulk = await s.ok('POST', `${base}/approve-read-only`, { expectedPlanRevision: v.plan.revision, cases: v.plan.cases.map((c: Json) => ({ localCaseId: c.localCaseId, expectedEntryHash: v.hashes[c.localCaseId].entryHash })) });
    assert.deepEqual(bulk.approved, ['TC-001', 'TC-004']);
    const del = v.plan.cases.find((c: Json) => c.localCaseId === 'TC-005').actions[1];
    const denied = await s.raw('POST', `${base}/cases/TC-005/actions/${del.actionId}/approve`, { expectedPlanRevision: bulk.plan.revision, expectedActionHash: bulk.hashes['TC-005'].actions[del.actionId], acknowledgedSideEffects: del.sideEffects });
    assert.equal(denied.status, 400, "a destructive action needs the typed confirmation");
    assert.match(denied.text, /denied by default/);

    assert.equal((await s.raw('GET', `${runBase}/executions/..%2F..%2Fworkspace`)).status, 400);
    assert.equal((await s.raw('POST', `${base}/cases/TC-001/actions/TC-002-A01/approve`, {})).status, 400, 'an action of another case');
    assert.equal((await s.raw('POST', `${base}/cases/TC-001/launch`, {})).status, 404);
    assert.equal((await s.raw('POST', `${base}/execute`, {})).status, 404);
    assert.equal((await s.raw('POST', `${base}/run`, { prompt: 'run everything' })).status, 400, 'strict run body');
    assert.equal((await s.raw('POST', `${base}/run`, { retryOf: '../X001' })).status, 400);
    assert.equal((await s.raw('GET', `${base}/evidence/..%2F..%2Fexecution-plan.json`)).status, 400, 'evidence by indexed ID only');
    assert.equal((await s.raw('GET', `${base}/evidence/EV-001-0001`)).status, 404);
    assert.equal((await s.raw('POST', `${base}/reassess-data-policy`, { expectedPlanRevision: bulk.plan.revision })).status, 409, 'already under data policy 2');
    const results = await s.ok('GET', `${base}/results`);
    assert.deepEqual(results.results.attempts, []);
    assert.deepEqual(results.readiness.runnable, ['TC-001', 'TC-004']);
    const audit = await s.ok('GET', `${base}/audit`);
    assert.equal(audit.chainValid, true);
    assert.doesNotMatch(everything(JSON.stringify(ctx), JSON.stringify(v), JSON.stringify(audit)), new RegExp(FAKE_PAT));
  });

  it('executes approved cases in a job behind the gateway; results and evidence are read-only and sanitized', async () => {
    const pageUrl = { v: 'about:blank' };
    const call = (n: string, a: Record<string, unknown> = {}): McpCallResult => {
      const ok = (t: string): McpCallResult => ({ isError: false, content: [{ type: 'text', text: t }], text: t });
      if (n === 'browser_navigate') pageUrl.v = String(a.url);
      if (n === 'browser_tabs') return ok(`- 0: (current) [App](${pageUrl.v})`);
      if (n === 'browser_snapshot') return ok(`- table "Locations" [ref=e6]\n- Page URL: ${pageUrl.v}\nmail qa.person@example.org pat ${FAKE_PAT}`);
      return ok(`- Page URL: ${pageUrl.v}`);
    };
    const profile = mkdtempSync(path.join(os.tmpdir(), 'sm1-srv-profile-'));
    const sessions: Json[] = [];
    const { s } = await planned({
      executionEngine: {
        browserConfig: () => loadEnvironmentBrowserConfig('devtest', { DEVTEST_ORION: 'https://devtest.example.com/orion/queue', DEVTEST_COMPASS: 'https://devtest.example.com/compass/ui/main', SM1_BROWSER_PROFILE_DIR: profile }, mkdtempSync(path.join(os.tmpdir(), 'sm1-srv-repo-')), TEST_ENVIRONMENTS),
        environmentPolicy: TEST_ENVIRONMENTS, edgeVersion: () => '158.0.0.0', lockProfile: () => () => {}, sleep: async () => {},
        startServer: async (o) => { mkdirSync(o.outputDir, { recursive: true }); return { url: 'http://127.0.0.1:1/mcp', port: 1, pid: 1, stderrTail: () => '', stop: async () => 'killed' as const }; },
        client: () => ({ connect: async () => {}, close: async () => {}, listTools: async () => EXECUTION_TOOL_NAMES.map((name) => ({ name })), callTool: async (n: string, a?: Record<string, unknown>) => call(n, a) }) as unknown as McpHttpClient,
        runSession: (async (_c: unknown, input: Json) => {
          sessions.push(input);
          const id = String(input.name).replace('execute-', '');
          const c = new McpHttpClient(input.serverUrl, { timeoutMs: 5000 });
          await c.connect();
          const r = await c.callTool('browser_snapshot', { sm1ActionId: `${id}-A02`, target: 'e6' });
          await c.close();
          const ev = /\[SM1 evidence (EV-\d{3}-\d{4})\]/.exec(r.text)![1];
          return { name: input.name, ok: true, failure: null, model: 'claude-test', claudeCodeVersion: 't', playwrightServerStatus: 'connected', exposedBrowserTools: [], toolCalls: [], guard: [], costUsd: 0.1, turns: 1, durationMs: 1,
            structured: { localCaseId: id, testData: [], actions: [], assertions: [{ assertionId: `${id}-V01`, status: 'verified', actual: 'table shown', evidenceIds: [ev], note: '' }], amendments: [], blockers: [], limitations: [], errors: [], reproduction: [], notes: '' } };
        }) as never,
      },
    });
    const job = await s.ok('POST', `${runBase}/executions`, { environment: 'devtest' });
    const base = `${runBase}/executions/${(await s.waitJob(job.jobId)).result.executionId}`;
    let v = await s.ok('GET', base);
    assert.equal((await s.raw('POST', `${base}/run`, {})).status, 409, 'nothing approved: refused before a job starts');
    v = await s.ok('POST', `${base}/approve-read-only`, { expectedPlanRevision: v.plan.revision, cases: ['TC-001', 'TC-004'].map((id) => ({ localCaseId: id, expectedEntryHash: v.hashes[id].entryHash })) });
    const run = await s.ok('POST', `${base}/run`, {});
    assert.equal(run.kind, 'execution-run');
    const done = await s.waitJob(run.jobId);
    assert.equal(done.state, 'incomplete', JSON.stringify(done));
    assert.deepEqual(done.result.counts, { Passed: 2, Failed: 0, Blocked: 0, NotAutomatable: 0, NotExecuted: 3 });
    assert.equal(sessions.length, 2);
    const res = await s.ok('GET', `${base}/results`);
    const attempt = res.results.attempts[0];
    assert.equal(attempt.status, 'completed');
    const evId = attempt.cases.find((c: Json) => c.localCaseId === 'TC-001').assertions[0].evidenceIds[0];
    const evidence = await s.raw('GET', `${base}/evidence/${evId}`);
    assert.equal(evidence.status, 200);
    assert.match(String(evidence.headers['content-type']), /text\/plain/);
    assert.equal(evidence.headers['x-content-type-options'], 'nosniff');
    assert.doesNotMatch(evidence.text, /qa\.person@example\.org/);
    assert.doesNotMatch(everything(evidence.text, JSON.stringify(res)), new RegExp(FAKE_PAT));
    assert.equal(s.fake.requests.filter((r: RecordedRequest) => r.method !== 'GET').length, 0, 'no ADO writes');
  });

  it('refuses data confirmations and data-changing approvals without a reviewer allowlist', async () => {
    const { s } = await planned({ env: { SM1_AUTHORIZED_REVIEWERS: '' } });
    const done = await s.waitJob((await s.ok('POST', `${runBase}/executions`, { environment: 'devtest' })).jobId);
    const base = `${runBase}/executions/${done.result.executionId}`;
    const v = await s.ok('GET', base);
    const approve = (view: Json) => s.raw('POST', `${base}/cases/TC-002/actions/TC-002-A02/approve`, { expectedPlanRevision: view.plan.revision, expectedActionHash: view.hashes['TC-002'].actions['TC-002-A02'], acknowledgedSideEffects: ['creates a note record'] });
    assert.equal(v.evaluation.cases['TC-002'].status, 'Blocked', 'TC-002 is blocked until a person confirms its data is synthetic');
    const draft = { ...v.drafts['TC-002'], requiredData: v.drafts['TC-002'].requiredData.map((d: Json) => ({ ...d, source: 'confirmed-synthetic' })), dataConfirmations: { 'Test note': 'Generated text created by the QA setup script.' } };
    const entry = v.plan.cases.find((c: Json) => c.localCaseId === 'TC-002');
    const edit = await s.raw('PUT', `${base}/cases/TC-002`, { expectedPlanRevision: v.plan.revision, expectedEntryRevision: entry.revision, draft });
    assert.equal(edit.status, 403, 'confirming test data as synthetic needs an authorized reviewer');
    assert.match(edit.text, /confirm test data as synthetic/);
    assert.equal((await s.raw('POST', `${base}/confirm-data`, { expectedPlanRevision: v.plan.revision, name: 'Test note', statement: 'Generated text created by the QA setup script.' })).status, 403);
    assert.equal((await approve(v)).status, 403, 'write approvals need a configured reviewer allowlist');
    const r = await s.ok('POST', `${base}/cases/TC-001/approve`, { expectedPlanRevision: v.plan.revision, expectedEntryHash: v.hashes['TC-001'].entryHash });
    assert.equal(r.evaluation.cases['TC-001'].status, 'Approved', 'read-only cases do not need the allowlist');
  });

  it('confirms one test data item across the plan and validates supplied values before a run job is queued', async () => {
    const { s } = await planned();
    const done = await s.waitJob((await s.ok('POST', `${runBase}/executions`, { environment: 'devtest' })).jobId);
    const base = `${runBase}/executions/${done.result.executionId}`;
    let v = await s.ok('GET', base);
    const statement = 'Generated text created by the QA setup script.';
    assert.equal((await s.raw('POST', `${base}/confirm-data`, { expectedPlanRevision: v.plan.revision, name: 'Test note', statement, value: 'x' })).status, 400, 'strict body: no values');
    const r = await s.ok('POST', `${base}/confirm-data`, { expectedPlanRevision: v.plan.revision, name: 'Test note', statement });
    assert.deepEqual(r.confirmed.map((c: Json) => c.localCaseId), ['TC-002']);
    assert.equal(r.plan.revision, v.plan.revision + 1);
    assert.equal(r.evaluation.cases['TC-002'].status, 'Pending', 'confirmed, not approved');
    assert.equal((await s.raw('POST', `${base}/confirm-data`, { expectedPlanRevision: v.plan.revision, name: 'Test note', statement })).status, 409, 'stale plan revision');
    assert.equal((await s.raw('POST', `${base}/confirm-data`, { expectedPlanRevision: r.plan.revision, name: 'Unknown', statement })).status, 400);

    v = await s.ok('POST', `${base}/approve-read-only`, { expectedPlanRevision: r.plan.revision, cases: ['TC-001', 'TC-004'].map((id) => ({ localCaseId: id, expectedEntryHash: r.hashes[id].entryHash })) });
    const res = await s.ok('GET', `${base}/results`);
    assert.deepEqual(res.readiness.suppliable, [], 'only confirmed items of runnable cases can receive a value');
    assert.equal((await s.raw('POST', `${base}/run`, { supplied: [{ name: 'Test note', value: 'n1', extra: true }] })).status, 400, 'strict supplied items');
    const bad = await s.raw('POST', `${base}/run`, { supplied: [{ name: 'Test note', value: 'note-value-9' }] });
    assert.equal(bad.status, 400);
    assert.match(bad.text, /not confirmed-synthetic test data of an approved case in this attempt/);
    assert.ok(!bad.text.includes('note-value-9'), 'the error never repeats the value');
    const results = await s.ok('GET', `${base}/results`);
    assert.deepEqual(results.results.attempts, [], 'no attempt was started');
  });
});

// ------------------------------------------------------------------ Milestone R.8B-B1: supplementary resource routes

describe('R.8B-B1 supplementary resource routes', () => {
  it('serve one story-scoped collection through the service, with the existing session, CSRF, project and body checks', async () => {
    const s = await start();
    writeRun(s.config, RUN_A);
    const base = `/api/stories/${STORY}/resources`;
    const empty = await s.ok('GET', base);
    assert.equal(empty.revision, 0);
    assert.deepEqual(empty.resources, []);
    // R.8B-B2: existing ADO test suites are functional; external documents remain planned (listed, not offered).
    assert.deepEqual(empty.types, ['manual-instruction', 'project-knowledge', 'ado-suite', 'external-document']);
    assert.deepEqual(empty.plannedTypes, [], 'since R.8B-B3 no type is only planned');
    assert.ok(empty.builtInKnowledge.every((k: Json) => typeof k.path === 'string' && typeof k.sha256 === 'string' && !('absolute' in k)), 'metadata only, no absolute paths');
    const draft = { expectedRevision: 0, type: 'manual-instruction', title: 'Synthetic note', stages: ['generation', 'review'], text: 'Synthetic design note for the widget catalogue.' };

    assert.equal((await s.raw('POST', base, draft, { csrf: false })).status, 403, 'CSRF is required');
    assert.equal((await s.raw('POST', base, draft, { auth: false })).status, 401);
    assert.equal((await s.raw('GET', base, undefined, { project: 'sandbox' })).status, 409, 'project mismatch');
    assert.equal((await s.raw('POST', base, { ...draft, path: 'C:/x' })).status, 400, 'strict body');
    assert.equal((await s.raw('GET', '/api/stories/0/resources')).status, 400);
    assert.equal((await s.raw('POST', `${base}/R-1/select`, { expectedRevision: 0 })).status, 400, 'resource ID pattern');
    const secret = await s.raw('POST', base, { ...draft, text: 'password: hunter2secret' });
    assert.equal(secret.status, 400);
    assert.match(secret.json.error, /credential-like/);
    assert.equal((await s.raw('POST', base, { ...draft, type: 'project-knowledge', text: undefined, knowledgePath: '../../.env' })).status, 400, 'no arbitrary paths');

    const added = await s.raw('POST', base, draft);
    assert.equal(added.status, 201);
    const id = added.json.resourceId;
    const item = added.json.resources[0];
    assert.equal(item.status, 'draft');
    assert.equal(item.effective, false);
    assert.equal((await s.raw('POST', `${base}/${id}/unknown`, { expectedRevision: 1 })).status, 404);
    assert.equal((await s.raw('POST', `${base}/${id}/accept`, { expectedRevision: 0, expectedResourceRevision: 1, expectedContentSha256: item.contentSha256 })).status, 409, 'stale collection revision');
    assert.equal((await s.raw('POST', `${base}/${id}/select`, { expectedRevision: 1 })).status, 409, 'a draft cannot be selected');
    const accepted = await s.ok('POST', `${base}/${id}/accept`, { expectedRevision: 1, expectedResourceRevision: 1, expectedContentSha256: item.contentSha256 });
    assert.equal(accepted.resources[0].status, 'accepted');
    const selected = await s.ok('POST', `${base}/${id}/select`, { expectedRevision: 2 });
    assert.equal(selected.resources[0].effective, true);
    assert.equal(selected.stageTotals.generation.selected, 1);

    // A run's frozen view is separate from the current collection: this fixture run used none.
    const runView = await s.ok('GET', `/api/stories/${STORY}/runs/${RUN_A}/resources`);
    assert.equal(runView.recorded, false);
    assert.equal(runView.snapshot, null);
    assert.deepEqual(runView.planning.inherited, []);
    assert.deepEqual(runView.planning.additional, [], 'generation resources are not planning resources');

    const edited = await s.ok('PUT', `${base}/${id}`, { expectedRevision: 3, expectedResourceRevision: 1, title: 'Synthetic note', stages: ['generation', 'review', 'execution-planning'], text: 'Synthetic design note, revised.' });
    assert.equal(edited.resources[0].currentRevision, 2);
    assert.equal(edited.resources[0].status, 'draft');
    assert.equal(edited.resources[0].effective, false);
    const retired = await s.ok('POST', `${base}/${id}/retire`, { expectedRevision: 4, reason: 'Superseded by a newer note.' });
    assert.equal(retired.resources[0].status, 'retired');
    assert.ok(!JSON.stringify(retired).includes(FAKE_PAT));
  });

  it('accepting and rejecting are strict reviewer actions (no allowlist: refused)', async () => {
    const s = await start({ env: { SM1_AUTHORIZED_REVIEWERS: '' } });
    const base = `/api/stories/${STORY}/resources`;
    const added = await s.ok('POST', base, { expectedRevision: 0, type: 'manual-instruction', title: 'Synthetic note', stages: ['analysis'], text: 'Synthetic analysis note.' });
    const item = added.resources[0];
    const r = await s.raw('POST', `${base}/${item.resourceId}/accept`, { expectedRevision: 1, expectedResourceRevision: 1, expectedContentSha256: item.contentSha256 });
    assert.equal(r.status, 403);
    assert.match(r.json.error, /SM1_AUTHORIZED_REVIEWERS/);
    assert.equal((await s.raw('POST', `${base}/${item.resourceId}/reject`, { expectedRevision: 1, expectedResourceRevision: 1, reason: 'Not relevant to the story.' })).status, 403);
  });
});

describe('R.8B-B2 existing ADO test suite resource routes', () => {
  // The Workspace ADO settings and the framework target name the same plan (as when both come from one .env).
  const suiteServer = (o: Opts = {}) => start({ ...o, env: { ADO_PLAN_ID: '500', ...o.env } });

  it('look up, retrieve and save suite resources through the service, read-only and with the existing request checks', async () => {
    const s = await suiteServer();
    seedSuite(s.fake);
    const base = `/api/stories/${STORY}/resources`;
    assert.equal((await s.raw('POST', `${base}/ado-suite/discover`, { planId: 500, suite: SUITE }, { csrf: false })).status, 403, 'CSRF is required');
    assert.equal((await s.raw('POST', `${base}/ado-suite/discover`, { planId: 500, suite: SUITE }, { project: 'other' })).status, 409, 'project scope');
    assert.equal((await s.raw('POST', `${base}/ado-suite/discover`, { planId: 500, suite: SUITE, organization: 'OtherOrg' })).status, 400, 'no destination override');
    assert.equal((await s.raw('POST', `${base}/ado-suite/discover`, { planId: 500, suite: SUITE, planName: 'x' })).status, 400, 'no plan name from the client');
    const before = s.fake.requests.length;
    const url = await s.raw('POST', `${base}/ado-suite/discover`, { planId: 500, suite: 'https://dev.azure.com/ExampleOrg/ExampleProject/_testPlans/define?planId=500&suiteId=503' });
    assert.equal(url.status, 400);
    assert.equal(url.json.code, 'suite-invalid-reference');
    assert.equal(s.fake.requests.length, before, 'a pasted URL is never fetched');
    assert.equal((await s.raw('POST', `${base}/ado-suite/discover`, { planId: 500, suite: 504 })).status, 422, 'not a static suite');
    assert.equal((await s.raw('POST', `${base}/ado-suite/discover`, { planId: 500, suite: 999 })).status, 422, 'not in the configured plan');

    const d = await s.ok('POST', `${base}/ado-suite/discover`, { planId: 500, suite: String(SUITE) });
    assert.equal(d.source.planId, 500);
    assert.ok(d.cases.some((c: Json) => c.testCaseId === CASE.clean && c.eligible));
    const p = await s.ok('POST', `${base}/ado-suite/retrieve`, { planId: 500, suite: SUITE, caseIds: [CASE.clean] });
    assert.equal(p.storable, true);
    assert.equal('content' in p, false, 'the preview shows the rendered text only');
    assert.match(p.text, /Not independently verified as coverage of this story/);
    assert.equal((await s.raw('POST', `${base}/ado-suite/retrieve`, { planId: 500, suite: SUITE, caseIds: [1006] })).status, 409, 'membership is verified by the backend');

    const draft = { expectedRevision: 0, type: 'ado-suite', title: 'Synthetic research suite', stages: ['generation', 'review'] };
    assert.equal((await s.raw('POST', base, draft)).status, 400, 'a suite resource needs the reviewed preview');
    assert.equal((await s.raw('POST', base, { ...draft, type: 'manual-instruction', text: 'x', suite: { planId: 500, suite: SUITE, caseIds: [CASE.clean], expectedRetrievalSha256: p.retrievalSha256 } })).status, 400);
    assert.equal((await s.raw('POST', base, { ...draft, suite: { planId: 500, suite: SUITE, caseIds: [CASE.clean], expectedRetrievalSha256: p.retrievalSha256 }, content: { type: 'ado-suite' } })).status, 400, 'content is never taken from the body');
    const stale = await s.raw('POST', base, { ...draft, suite: { planId: 500, suite: SUITE, caseIds: [CASE.clean], expectedRetrievalSha256: 'a'.repeat(64) } });
    assert.equal(stale.status, 409);
    assert.equal(stale.json.code, 'suite-changed');
    const incomplete = await s.ok('POST', `${base}/ado-suite/retrieve`, { planId: 500, suite: SUITE, caseIds: [CASE.shared] });
    assert.equal(incomplete.storable, false);
    assert.equal((await s.raw('POST', base, { ...draft, suite: { planId: 500, suite: SUITE, caseIds: [CASE.shared], expectedRetrievalSha256: 'a'.repeat(64) } })).status, 422, 'an incomplete retrieval is never stored');
    const added = await s.ok('POST', base, { ...draft, suite: { planId: 500, suite: SUITE, caseIds: [CASE.clean], expectedRetrievalSha256: p.retrievalSha256 } });
    const item = added.resources.find((r: Json) => r.resourceId === added.resourceId);
    assert.equal(item.status, 'draft');
    assert.equal(item.content.type, 'ado-suite');
    // The save re-retrieves (identical content, checked by hash); only the recorded retrieval time differs from the preview.
    assert.equal(item.content.text, p.text.replace(/retrieved \S+Z\./, `retrieved ${item.content.retrievedAt}.`));

    // Refresh: unchanged content records nothing; changed content is a new revision that needs review.
    const edit = { expectedRevision: added.revision, expectedResourceRevision: 1, title: draft.title, stages: draft.stages };
    assert.equal((await s.raw('PUT', `${base}/${added.resourceId}`, { ...edit, suite: { caseIds: [CASE.clean], expectedRetrievalSha256: p.retrievalSha256 } })).status, 400, 'no change');
    s.fake.items.get(CASE.clean)!.fields['System.Title'] = 'Open the synthetic widget catalogue (revised)';
    const fresh = await s.ok('POST', `${base}/ado-suite/retrieve`, { planId: 500, suite: SUITE, caseIds: [CASE.clean] });
    const refreshed = await s.ok('PUT', `${base}/${added.resourceId}`, { ...edit, suite: { caseIds: [CASE.clean], expectedRetrievalSha256: fresh.retrievalSha256 } });
    assert.equal(refreshed.resources[0].currentRevision, 2);
    assert.equal(refreshed.resources[0].status, 'draft');
    const manual = await s.ok('POST', base, { expectedRevision: refreshed.revision, type: 'manual-instruction', title: 'Synthetic note', stages: ['analysis'], text: 'Synthetic note.' });
    assert.equal((await s.raw('PUT', `${base}/${manual.resourceId}`, { expectedRevision: manual.revision, expectedResourceRevision: 1, title: 'Synthetic note', stages: ['analysis'], suite: { caseIds: [CASE.clean], expectedRetrievalSha256: fresh.retrievalSha256 } })).status, 400, 'only a suite resource is refreshed');
    assert.deepEqual(s.fake.writes(), [], 'no Azure DevOps write of any kind');
  });

  it('names the plan by ID, validates it live, and refuses a missing plan ID or another plan', async () => {
    const s = await suiteServer();
    seedSuite(s.fake);
    const base = `/api/stories/${STORY}/resources`;
    assert.equal((await s.raw('POST', `${base}/ado-suite/discover`, { suite: SUITE })).status, 400, 'the plan ID is required');
    assert.equal((await s.raw('POST', `${base}/ado-suite/discover`, { planId: '500', suite: SUITE })).status, 400);
    assert.equal((await s.raw('POST', `${base}/ado-suite/discover`, { planId: 0, suite: SUITE })).status, 400);
    const other = await s.raw('POST', `${base}/ado-suite/discover`, { planId: 999, suite: SUITE });
    assert.ok(other.status >= 400 && other.status < 500, other.text);
    const d = await s.ok('POST', `${base}/ado-suite/discover`, { planId: 500, suite: SUITE });
    assert.equal(d.source.planId, 500);
    assert.equal(d.source.planName, 'Example Test Plan', 'the plan name is the one Azure DevOps reports');
    assert.deepEqual(s.fake.writes(), []);
  });

  it('report an unavailable provider and keep the reviewer allowlist for provider operations', async () => {
    const noPat = await suiteServer({ pat: false });
    assert.equal((await noPat.raw('POST', `/api/stories/${STORY}/resources/ado-suite/discover`, { planId: 500, suite: SUITE })).status, 503);
    const outsider = await suiteServer({ actor: 'someone.else' });
    seedSuite(outsider.fake);
    const r = await outsider.raw('POST', `/api/stories/${STORY}/resources/ado-suite/discover`, { planId: 500, suite: SUITE });
    assert.equal(r.status, 403);
    assert.equal(outsider.fake.requests.length, 0, 'nothing is requested for an unauthorized actor');
  });
});

describe('R.8B-B3 external document resource routes', () => {
  const base = `/api/stories/${STORY}/resources`;
  const NOTE = Buffer.from('# Synthetic widget guide\n\nThe synthetic widget catalogue lists widgets by category.\n');
  const b64 = (b: Buffer) => b.toString('base64');
  const draft = { type: 'external-document', title: 'Synthetic widget guide', stages: ['generation', 'review'] };

  it('preview and save an uploaded document through the service, with the existing request checks', async () => {
    const s = await start();
    const preview = `${base}/external-document/upload/preview`;
    const file = { name: 'widget-guide.md', dataBase64: b64(NOTE) };
    assert.equal((await s.raw('POST', preview, file, { csrf: false })).status, 403, 'CSRF is required');
    assert.equal((await s.raw('POST', preview, file, { origin: 'http://attacker.example' })).status, 403, 'cross-origin');
    assert.equal((await s.raw('POST', preview, file, { project: 'other' })).status, 409, 'project scope');
    assert.equal((await s.raw('POST', preview, { ...file, path: 'C:\\Users\\someone\\widget-guide.md' })).status, 400, 'no client path is accepted');
    assert.equal((await s.raw('POST', preview, { ...file, dataBase64: 'not base64!' })).status, 400);
    assert.equal((await s.raw('POST', preview, { ...file, dataBase64: 'A'.repeat(1_400_000) })).status, 400, 'the encoded size is bounded before decoding');
    const csv = await s.raw('POST', preview, { name: 'widgets.csv', dataBase64: b64(Buffer.from('a,b\n1,2\n')) });
    assert.equal(csv.status, 422);
    assert.equal(csv.json.code, 'document-unsupported');
    assert.equal((await s.raw('POST', preview, { name: 'widget-guide.pdf', dataBase64: b64(NOTE) })).status, 422, 'the extension is never trusted over the signature');

    const p = await s.ok('POST', preview, { ...file, name: 'C:\\fakepath\\widget-guide.md' });
    assert.equal(p.storable, true);
    assert.equal('content' in p, false, 'the preview shows the rendered text only');
    assert.equal(p.document.name, 'widget-guide.md', 'only the safe display name is kept');
    assert.equal(p.document.format, 'markdown');
    assert.match(p.text, /Not verified as authoritative requirements/);
    assert.ok(!JSON.stringify(p).includes('fakepath'));
    assert.equal(existsSync(path.join(s.config.artifactRoot, String(STORY))), false, 'a preview stores nothing');

    assert.equal((await s.raw('POST', base, { expectedRevision: 0, ...draft })).status, 400, 'a document resource needs the reviewed preview');
    assert.equal((await s.raw('POST', base, { expectedRevision: 0, ...draft, type: 'manual-instruction', text: 'x', document: { source: 'upload', ...file, expectedPreviewSha256: p.previewSha256 } })).status, 400);
    assert.equal((await s.raw('POST', base, { expectedRevision: 0, ...draft, document: { source: 'upload', ...file, expectedPreviewSha256: p.previewSha256 }, content: { type: 'external-document' } })).status, 400, 'content is never taken from the body');
    assert.equal((await s.raw('POST', base, { expectedRevision: 0, ...draft, document: { source: 'sharepoint', ...file, expectedPreviewSha256: p.previewSha256 } })).status, 400, 'no unavailable provider is accepted');
    const changed = await s.raw('POST', base, { expectedRevision: 0, ...draft, document: { source: 'upload', name: file.name, dataBase64: b64(Buffer.concat([NOTE, Buffer.from('Changed.\n')])), expectedPreviewSha256: p.previewSha256 } });
    assert.equal(changed.status, 409);
    assert.equal(changed.json.code, 'document-changed');

    const added = await s.ok('POST', base, { expectedRevision: 0, ...draft, document: { source: 'upload', ...file, expectedPreviewSha256: p.previewSha256 } });
    const item = added.resources.find((r: Json) => r.resourceId === added.resourceId);
    assert.equal(item.status, 'draft', 'nothing is accepted automatically');
    assert.equal(item.content.type, 'external-document');
    assert.equal(item.content.documentSource.kind, 'upload');
    assert.match(item.content.documentSource.fileSha256, /^[0-9a-f]{64}$/);
    assert.equal(item.content.text, p.text.replace(/imported \S+Z/, `imported ${item.content.documentSource.importedAt}`));
    assert.deepEqual(added.documentSources.map((d: Json) => [d.source, d.available]), [['upload', true], ['ado-wiki', true], ['sharepoint', false], ['onedrive', false]]);
    assert.match(added.documentSources[2].reason, /no approved Microsoft authentication/);

    // Replacing the upload: identical bytes record nothing; another file is a new revision that needs review.
    const edit = { expectedRevision: added.revision, expectedResourceRevision: 1, title: draft.title, stages: draft.stages };
    assert.equal((await s.raw('PUT', `${base}/${added.resourceId}`, { ...edit, document: { source: 'upload', ...file, expectedPreviewSha256: p.previewSha256 } })).status, 400, 'no change');
    const next = Buffer.concat([NOTE, Buffer.from('An empty catalogue shows a placeholder message.\n')]);
    const p2 = await s.ok('POST', preview, { name: 'widget-guide.md', dataBase64: b64(next) });
    const replaced = await s.ok('PUT', `${base}/${added.resourceId}`, { ...edit, document: { source: 'upload', name: 'widget-guide.md', dataBase64: b64(next), expectedPreviewSha256: p2.previewSha256 } });
    assert.equal(replaced.resources[0].currentRevision, 2);
    assert.equal(replaced.resources[0].status, 'draft');
    assert.equal((await s.raw('PUT', `${base}/${added.resourceId}`, { ...edit, expectedRevision: replaced.revision, expectedResourceRevision: 2, document: { source: 'ado-wiki', expectedPreviewSha256: p2.previewSha256 } })).status, 400, 'the source kind cannot change');
    assert.equal(s.fake.requests.length, 0, 'an upload contacts no provider');
  });

  it('retrieve, save and refresh one Azure DevOps Wiki page read-only; a link is an identifier, never fetched', async () => {
    const s = await start();
    const pages = seedWiki(s.fake);
    const retrieve = `${base}/external-document/wiki/retrieve`;
    assert.equal((await s.raw('POST', retrieve, { wiki: SYNTHETIC_WIKI.name, pageId: 12 }, { csrf: false })).status, 403);
    assert.equal((await s.raw('POST', retrieve, { wiki: SYNTHETIC_WIKI.name, pageId: 12, organization: 'OtherOrg' })).status, 400, 'no destination override');
    const before = s.fake.requests.length;
    const other = await s.raw('POST', retrieve, { url: `https://dev.azure.com/OtherOrg/ExampleProject/_wiki/wikis/${SYNTHETIC_WIKI.name}/12/Widget-catalogue` });
    assert.equal(other.status, 422);
    assert.equal(other.json.code, 'document-outside-project');
    const foreign = await s.raw('POST', retrieve, { url: 'https://contoso.sharepoint.com/sites/x/Shared%20Documents/guide.docx' });
    assert.equal(foreign.status, 400);
    assert.equal(foreign.json.code, 'document-invalid-reference');
    assert.equal((await s.raw('POST', retrieve, { url: `http://dev.azure.com/ExampleOrg/ExampleProject/_wiki/wikis/${SYNTHETIC_WIKI.name}/12` })).status, 400);
    assert.equal(s.fake.requests.length, before, 'a refused link is never fetched');
    assert.equal((await s.raw('POST', retrieve, { wiki: SYNTHETIC_WIKI.name, pageId: 99 })).status, 404);

    const mark = s.fake.requests.length;
    const byLink = await s.ok('POST', retrieve, { url: `https://dev.azure.com/ExampleOrg/ExampleProject/_wiki/wikis/${SYNTHETIC_WIKI.name}/12/Widget-catalogue` });
    assert.ok(s.fake.requests.slice(mark).every((r: RecordedRequest) => r.method === 'GET' && r.path.startsWith('wiki/wikis/')), 'only the wiki and the selected page are read');
    assert.ok(!s.fake.requests.some((r: RecordedRequest) => r.url.includes('Widget-catalogue')), 'the link itself is not requested');
    const p = await s.ok('POST', retrieve, { wiki: SYNTHETIC_WIKI.name, path: '/Guides/Widget catalogue' });
    assert.equal(p.previewSha256, byLink.previewSha256, 'a page ID and its path identify the same content');
    assert.equal(p.source.kind, 'ado-wiki');
    assert.equal(p.source.wikiId, SYNTHETIC_WIKI.id);
    assert.equal(p.source.pageId, 12);
    assert.equal(p.source.version, 'rev-1', 'the ETag is recorded as the page version');
    assert.ok(p.notes.some((n: string) => /child pages; they are not included/.test(n)));

    const added = await s.ok('POST', base, { expectedRevision: 0, ...draft, document: { source: 'ado-wiki', wiki: SYNTHETIC_WIKI.name, pageId: 12, expectedPreviewSha256: p.previewSha256 } });
    const item = added.resources.find((r: Json) => r.resourceId === added.resourceId);
    assert.equal(item.status, 'draft');
    assert.equal(item.content.documentSource.pagePath, '/Guides/Widget catalogue');

    const edit = { expectedRevision: added.revision, expectedResourceRevision: 1, title: draft.title, stages: draft.stages };
    assert.equal((await s.raw('PUT', `${base}/${added.resourceId}`, { ...edit, document: { source: 'ado-wiki', expectedPreviewSha256: p.previewSha256 } })).status, 400, 'an unchanged page records nothing');
    pages[0].content += 'Categories are sorted alphabetically.\n';
    pages[0].eTag = 'W/"rev-2"';
    const stale = await s.raw('PUT', `${base}/${added.resourceId}`, { ...edit, document: { source: 'ado-wiki', expectedPreviewSha256: p.previewSha256 } });
    assert.equal(stale.status, 409, 'a remote change is never stored without a new preview');
    assert.equal(stale.json.code, 'document-changed');
    const fresh = await s.ok('POST', retrieve, { wiki: item.content.documentSource.wikiId, pageId: item.content.documentSource.pageId });
    const refreshed = await s.ok('PUT', `${base}/${added.resourceId}`, { ...edit, document: { source: 'ado-wiki', expectedPreviewSha256: fresh.previewSha256 } });
    assert.equal(refreshed.resources[0].currentRevision, 2);
    assert.equal(refreshed.resources[0].status, 'draft');
    assert.equal(refreshed.resources[0].content.documentSource.version, 'rev-2');
    assert.deepEqual(s.fake.writes(), [], 'no Azure DevOps write of any kind');
    assert.ok(s.fake.requests.every((r: RecordedRequest) => r.authorization?.startsWith('Basic ')), 'only the existing client authenticates');
    assert.ok(!JSON.stringify(refreshed).includes(FAKE_PAT));
  });

  it('report the Wiki as unavailable without a PAT while uploads still work, and keep the reviewer allowlist', async () => {
    const noPat = await start({ pat: false });
    assert.equal((await noPat.raw('POST', `${base}/external-document/wiki/retrieve`, { wiki: SYNTHETIC_WIKI.name, pageId: 12 })).status, 503);
    const v = await noPat.ok('GET', base);
    assert.deepEqual(v.documentSources.map((d: Json) => [d.source, d.available]), [['upload', true], ['ado-wiki', false], ['sharepoint', false], ['onedrive', false]]);
    assert.equal((await noPat.ok('POST', `${base}/external-document/upload/preview`, { name: 'notes.txt', dataBase64: b64(Buffer.from('Synthetic note.\n')) })).storable, true);
    const outsider = await start({ actor: 'someone.else' });
    seedWiki(outsider.fake);
    assert.equal((await outsider.raw('POST', `${base}/external-document/wiki/retrieve`, { wiki: SYNTHETIC_WIKI.name, pageId: 12 })).status, 403);
    assert.equal((await outsider.raw('POST', `${base}/external-document/upload/preview`, { name: 'notes.txt', dataBase64: b64(Buffer.from('Synthetic note.\n')) })).status, 403);
    assert.equal(outsider.fake.requests.length, 0, 'nothing is requested for an unauthorized actor');
  });
});

describe('R.8C publication detail validation', () => {
  it('shows a valid publication in every lifecycle state with the listing validation, and refuses an invalid one with a sanitized 422', async () => {
    const s = await start();
    const root = s.config.artifactRoot;
    const url = (id: string) => `/api/stories/${STORY}/publications/${id}`;
    const p = (id: string, o: Partial<Parameters<typeof planRecord>[1]> = {}) => planRecord(id, { storyId: STORY, runId: RUN_A, ...o });
    const preview = p('P20260301T000000Z-a00001'); writePublication(root, STORY, preview.publicationId, { plan: preview });
    const approved = p('P20260302T000000Z-a00002'); writePublication(root, STORY, approved.publicationId, { plan: approved, approval: approvalRecord(approved) });
    const partial = p('P20260303T000000Z-a00003'); writePublication(root, STORY, partial.publicationId, { plan: partial, approval: approvalRecord(partial), results: resultsRecord(partial, 'partial') });
    const bad = [
      ['P20260304T000000Z-b00001', { plan: p('P20260304T000000Z-b00001'), approval: approvalRecord(p('P20260304T000000Z-b00001'), { planSha256: 'f'.repeat(64) }) }, /approval is bound to a different plan hash/],
      ['P20260304T000000Z-b00002', { plan: p('P20260304T000000Z-b00002'), approval: approvalRecord(p('P20260304T000000Z-b00002')), results: resultsRecord(p('P20260304T000000Z-b00002'), 'complete', { cases: ['TC-001', 'TC-099'] }) }, /cases that are not in the plan/],
      ['P20260304T000000Z-b00003', { plan: p('P20260304T000000Z-b00003'), approval: approvalRecord(p('P20260304T000000Z-b00003')), results: { ...resultsRecord(p('P20260304T000000Z-b00003'), 'complete'), status: 'done' } }, /results do not match results schema/],
      ['P20260304T000000Z-b00004', { plan: p('P20260304T000000Z-b00004', { storyId: STORY + 1 }) }, /different publication or story/],
      ['P20260304T000000Z-b00005', { plan: p('P20260304T000000Z-b00005', { runId: 'not-a-run' }) }, /invalid generation run/],
      ['P20260304T000000Z-b00006', { plan: '{ "schemaVersion": "1.0", ' }, /plan file is not valid JSON/],
      ['P20260304T000000Z-b00007', { plan: p('P20260304T000000Z-b00007', { project: 'sandbox' }) }, /another Gatekeeper project/],
      ['P20260304T000000Z-b00008', { plan: p('P20260304T000000Z-b00008'), results: resultsRecord(p('P20260304T000000Z-b00008'), 'complete') }, /results exist without an approval/],
    ] as const;
    for (const [id, files] of bad) writePublication(root, STORY, id, files as Parameters<typeof writePublication>[3]);
    const files = () => { const out: string[] = []; const walk = (d: string) => { for (const e of readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) walk(f); else out.push(`${f} ${readFileSync(f, 'utf8')}`); } }; walk(path.join(root, String(STORY))); return out.join('\n'); };
    const before = files();

    const v = await s.ok('GET', url(preview.publicationId));
    assert.equal(v.plan.publicationId, preview.publicationId);
    assert.equal(v.planSha256, planShaOf(preview));
    assert.equal(v.approval, null); assert.equal(v.results, null);
    const a = await s.ok('GET', url(approved.publicationId));
    assert.equal(a.approval.planSha256, a.planSha256); assert.equal(a.results, null, 'approved but not applied');
    const r = await s.ok('GET', url(partial.publicationId));
    assert.equal(r.results.status, 'partial'); assert.equal(r.results.planSha256, r.planSha256);

    for (const [id, , text] of bad) {
      const res = await s.raw('GET', url(id));
      assert.equal(res.status, 422, id);
      assert.equal(res.json.code, 'publication-invalid');
      assert.match(res.json.error, text);
      assert.match(res.json.error, /stored records were not changed/);
      assert.ok(!res.text.includes(root) && !res.text.includes(os.tmpdir()), 'no filesystem path');
      assert.doesNotMatch(res.text, /Unexpected token|SyntaxError|ZodError|"plan":/, 'no exception text and no record content');
    }
    assert.equal((await s.raw('GET', url('P20260309T000000Z-c00001'))).status, 404);
    assert.equal((await s.raw('GET', `/api/stories/${STORY}/publications/not-an-id`)).status, 400);
    assert.equal(files(), before, 'nothing was repaired or rewritten');
    // The listing reports the same records as invalid; the detail and the listing never disagree.
    const list = await s.ok('GET', `/api/stories/${STORY}/publications`);
    for (const [id] of bad) assert.equal(list.find((e: Json) => e.publicationId === id).valid, false);
    assert.equal(s.fake.requests.length, 0, 'reading a publication contacts nothing');
  });
});

// ------------------------------------------------------------------------------------------ Milestone 4B.4

describe('Milestone 4B.4 result publication routes', () => {
  async function seeded(o: Opts = {}) {
    const e = await rpSetup();
    e.writeAttempts([
      attempt('X001', 'completed', [caseResult('TC-001', 'Blocked')]),
      attempt('X002', 'completed', [caseResult('TC-001', 'Passed'), caseResult('TC-004', 'NotExecuted')]),
    ]);
    const s = await start({ ...o, root: e.root, env: { ...RP_ENV, ...o.env } });
    const base = (a: string) => `/api/stories/${STORY}/runs/${RUN_A}/executions/${e.key.executionId}/attempts/${a}/result-publication`;
    // A run that was published has recorded its plan; the person confirms that same plan as the run's destination
    // (through an authorized server when the server under test is not).
    if (o.actor) await selectDestination(await start({ root: e.root, env: { ...RP_ENV, ...o.env } }));
    else await selectDestination(s);
    return { e, s, base };
  }

  it('shows the local status without contacting Azure DevOps, and validates the attempt', async () => {
    const { s, base } = await seeded();
    const requestsBefore = s.fake.requests.length;
    const x1 = await s.ok('GET', base('X001'));
    assert.equal(x1.publishable, false);
    assert.match(x1.reason, /no Passed or Failed/);
    const x2 = await s.ok('GET', base('X002'));
    assert.equal(x2.publishable, true);
    assert.equal(x2.preview.live, false);
    assert.deepEqual([x2.writesEnabled, x2.adoAvailable, x2.actorAuthorized], [true, true, true]);
    assert.equal(s.fake.requests.length, requestsBefore, 'the local status contacts Azure DevOps not at all');
    assert.equal((await s.raw('GET', base('X1'))).status, 400);
    assert.equal((await s.raw('GET', base('X009'))).status, 404);
  });

  it('accepts no outcome, point, case or configuration from the client', async () => {
    const { s, base } = await seeded();
    assert.equal((await s.raw('POST', `${base('X002')}/preview`, { testPointIds: [8002] })).status, 400);
    const p = await s.ok('POST', `${base('X002')}/preview`, {});
    assert.equal(p.preview.live, true);
    for (const extra of [{ outcome: 'failed' }, { testPointId: 8002 }, { caseId: 1004 }, { configurationId: 14 }]) {
      assert.equal((await s.raw('POST', `${base('X002')}/apply`, { previewSha256: p.previewSha256, ...extra })).status, 400, JSON.stringify(extra));
    }
    assert.equal((await s.raw('POST', `${base('X002')}/apply`, {})).status, 400);
    assert.equal(s.fake.requests.filter((r) => r.method === 'PATCH').length, 0);
  });

  it('refuses a stale preview (409), a Blocked-only attempt (409) and disabled writes (403)', async () => {
    const { s, base } = await seeded();
    assert.equal((await s.raw('POST', `${base('X002')}/apply`, { previewSha256: 'a'.repeat(64) })).status, 409);
    const p1 = await s.ok('POST', `${base('X001')}/preview`, {});
    assert.equal((await s.raw('POST', `${base('X001')}/apply`, { previewSha256: p1.previewSha256 })).status, 409);
    const off = await seeded({ allowWrites: false });
    assert.equal((await off.s.ok('GET', off.base('X002'))).writesEnabled, false);
    const p2 = await off.s.ok('POST', `${off.base('X002')}/preview`, {});
    assert.equal((await off.s.raw('POST', `${off.base('X002')}/apply`, { previewSha256: p2.previewSha256 })).status, 403);
    for (const x of [s, off.s]) assert.equal(x.fake.requests.filter((r) => r.method === 'PATCH').length, 0);
  });

  it('refuses an unauthorized reviewer (403)', async () => {
    const { s, base } = await seeded({ actor: 'someone.else' });
    assert.equal((await s.ok('GET', base('X002'))).actorAuthorized, false);
    const p = await s.ok('POST', `${base('X002')}/preview`, {});
    assert.equal((await s.raw('POST', `${base('X002')}/apply`, { previewSha256: p.previewSha256 })).status, 403);
    assert.equal(s.fake.requests.filter((r) => r.method === 'PATCH').length, 0);
  });

  it('publishes the confirmed preview to the mapped point only, and lists the record afterwards', async () => {
    const { s, base } = await seeded();
    const p = await s.ok('POST', `${base('X002')}/preview`, {});
    const r = await s.ok('POST', `${base('X002')}/apply`, { previewSha256: p.previewSha256 });
    assert.equal(r.status, 'complete');
    const patches = s.fake.requests.filter((x) => x.method === 'PATCH');
    assert.deepEqual(patches.map((x) => x.body), [[{ id: 8001, results: { outcome: 'passed' } }]]);
    const st = await s.ok('GET', base('X002'));
    assert.equal(st.records.length, 1);
    assert.equal(st.preview.items.find((i: Json) => i.localCaseId === 'TC-001').status, 'already-published');
    assert.ok(!JSON.stringify(st).includes(FAKE_PAT));
  });
});

describe('Milestone 5 QA report routes', () => {
  async function seeded(o: Opts = {}) {
    const e = await rpSetup();
    writeTwoAttempts(e);
    const render = fakeRenderer();
    const s = await start({ ...o, root: e.root, env: { ...RP_ENV, ...o.env }, reportRenderer: render });
    const base = `/api/stories/${STORY}/runs/${RUN_A}/reports`;
    return { e, s, base, render };
  }

  it('generates, lists and downloads a report without Azure DevOps configuration or any ADO request', async () => {
    const { e, s, base } = await seeded({ pat: false });
    assert.deepEqual((await s.ok('GET', base)).reports, []);
    const g = await s.raw('POST', base, { executionId: e.key.executionId, attemptId: 'X002' });
    assert.equal(g.status, 201, g.text);
    const rep = g.json.report;
    assert.match(rep.reportId, /^Gatekeeper-1001-aaaaaa-X002-\d{8}-\d{6}$/);
    assert.equal(rep.attemptId, 'X002');
    assert.equal(rep.valid, true);
    assert.ok(!JSON.stringify(g.json).includes(e.root), 'no absolute path in the response');
    const list = (await s.ok('GET', base)).reports;
    assert.deepEqual(list.map((r: Json) => r.reportId), [rep.reportId]);
    const d = await s.raw('GET', `${base}/${rep.reportId}`);
    assert.equal(d.status, 200);
    assert.match(String(d.headers['content-type']), /^application\/pdf/);
    assert.equal(d.headers['content-disposition'], `attachment; filename="${rep.reportId}.pdf"`);
    assert.equal(d.headers['cache-control'], 'no-store');
    assert.ok(d.text.startsWith('%PDF-'));
    assert.equal(s.fake.requests.length, 0);
    assert.equal(s.claude.requests.length, 0);
  });

  it('accepts only an execution and attempt selection, and validates every identifier', async () => {
    const { e, s, base, render } = await seeded();
    assert.equal((await s.raw('POST', base, { attemptId: 'X002' })).status, 400);
    assert.equal((await s.raw('POST', base, { executionId: e.key.executionId, attemptId: 'X002', path: 'C:/x.pdf' })).status, 400);
    assert.equal((await s.raw('POST', base, { executionId: '../x' })).status, 400);
    assert.equal((await s.raw('POST', base, { executionId: e.key.executionId, attemptId: 'X009' })).status, 404);
    assert.equal((await s.raw('POST', base, { executionId: 'E20990101T000000Z-abcdef' })).status, 404);
    assert.equal((await s.raw('POST', `/api/stories/${STORY}/runs/20990101T000000Z-cccccc/reports`, {})).status, 404);
    assert.equal((await s.raw('GET', `${base}/..%2F..%2Fmanifest`)).status, 400);
    assert.equal((await s.raw('GET', `${base}/Gatekeeper-1001-aaaaaa-20990101-000000`)).status, 404);
    assert.equal(render.calls.length, 0, 'nothing was rendered for a refused request');
    assert.equal((await s.raw('POST', base, {}, { csrf: false })).status, 403);
  });

  it('never serves a report whose PDF no longer matches its record', async () => {
    const { s, base } = await seeded();
    const rep = (await s.ok('POST', base, {})).report;
    const dir = path.join(s.config.artifactRoot, String(STORY), RUN_A, 'reports');
    writeFileSync(path.join(dir, rep.file), 'changed');
    const listed = (await s.ok('GET', base)).reports[0];
    assert.equal(listed.valid, false);
    const d = await s.raw('GET', `${base}/${rep.reportId}`);
    assert.equal(d.status, 409);
    assert.equal(readFileSync(path.join(dir, rep.file), 'utf8'), 'changed', 'nothing is repaired');
  });
});

// ------------------------------------------------------------------------------------------ Stage 4 review experience

describe('Workspace without a configured test plan (plan chosen when publishing)', () => {
  const envFile = (...extra: string[]): string => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'sm1-noplan-'));
    writeFileSync(path.join(root, '.env'), ['ADO_ORG=ExampleOrg', 'ADO_PROJECT=ExampleProject', `ADO_PAT=${FAKE_PAT}`, ...extra].join('\n'));
    return root;
  };

  it('connects from the environment without a plan, shows none and reports the ignored plan settings by name', async () => {
    const s = await start({ root: envFile('ADO_PLAN_ID=50', 'ADO_PLAN_NAME=Example Test Plan'), fromEnv: true });
    const settings = await s.ok('GET', '/api/settings');
    assert.equal(settings.ado.organization, 'ExampleOrg');
    assert.equal(settings.ado.project, 'ExampleProject');
    assert.equal(settings.ado.planId, null);
    assert.equal(settings.ado.planName, null);
    assert.equal(settings.ado.patConfigured, true);
    assert.equal(settings.adoError, null);
    assert.equal(settings.adoWarnings.length, 1);
    assert.match(settings.adoWarnings[0], /ADO_PLAN_ID, ADO_PLAN_NAME are set but ignored/);
    assert.ok(!JSON.stringify(settings).includes('Example Test Plan'), 'the ignored plan name is not echoed');
  });

  it('refuses the features that need a test plan, and keeps the plan-free ones available', async () => {
    const s = await start({ root: envFile(), fromEnv: true });
    writeRun(s.config, RUN_A);
    const hierarchy = await s.raw('GET', `${runBase}/ado-target/hierarchy`);
    assert.equal(hierarchy.status, 409);
    assert.equal(hierarchy.json.code, 'ado-target-not-selected');
    assert.match(hierarchy.json.error, /No Azure DevOps test plan and suite are selected/);
    // A suite lookup names its plan by ID (validated live); without one nothing is requested.
    const suite = await s.raw('POST', `/api/stories/${STORY}/resources/ado-suite/discover`, { suite: 503 });
    assert.equal(suite.status, 400);
    assert.match(suite.json.error, /planId/);
    const sources = await s.ok('GET', `/api/stories/${STORY}/resources`);
    assert.equal(sources.documentSources.find((d: { source: string }) => d.source === 'ado-wiki').available, true, 'a wiki page needs no test plan');
  });

  it('reports no warning when no plan setting is present', async () => {
    const s = await start({ root: envFile(), fromEnv: true, env: { ADO_PLAN_ID: '', ADO_PLAN_NAME: '' } });
    assert.deepEqual((await s.ok('GET', '/api/settings')).adoWarnings, []);
  });
});

describe('Stage 4 review experience routes', () => {
  /** name -> bytes hash of every file below a folder, to prove the routes write nothing. */
  const treeHashes = (dir: string): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const f of readdirSync(dir, { recursive: true }) as string[]) {
      const p = path.join(dir, f);
      if (statSync(p).isFile()) out[f] = createHash('sha256').update(readFileSync(p)).digest('hex');
    }
    return out;
  };

  it('serves traceability from the stored record, or computes it in memory, and writes nothing', async () => {
    const s = await start();
    await workspace(s);
    const before = treeHashes(s.config.artifactRoot);
    const computed = await s.ok('GET', `${runBase}/workspace/traceability`);
    assert.equal(computed.source, 'computed');
    assert.match(computed.notes.join(' '), /no stored traceability/);
    assert.equal(computed.record.kind, 'requirement-traceability');
    assert.equal(computed.record.targets.length, 5);
    assert.ok(!JSON.stringify(computed).includes(s.config.artifactRoot), 'no filesystem path in the response');
    assert.deepEqual(treeHashes(s.config.artifactRoot), before, 'a computed view writes nothing');

    writeTraceability(s.config.artifactRoot, STORY, RUN_A);
    const stored = treeHashes(s.config.artifactRoot);
    const served = await s.ok('GET', `${runBase}/workspace/traceability`);
    assert.equal(served.source, 'stored');
    assert.deepEqual(served.notes, []);
    assert.equal(served.record.runId, RUN_A);
    assert.deepEqual(treeHashes(s.config.artifactRoot), stored);

    // A stored record that names another run, or inputs that no longer match, is not used.
    const file = path.join(s.config.artifactRoot, 'appendix', String(STORY), RUN_A, 'traceability.json');
    const rec = JSON.parse(readFileSync(file, 'utf8'));
    writeFileSync(file, JSON.stringify({ ...rec, inputs: { ...rec.inputs, testCases: { file: 'test-cases.json', sha256: '0'.repeat(64) } } }));
    const mismatch = await s.ok('GET', `${runBase}/workspace/traceability`);
    assert.equal(mismatch.source, 'computed');
    assert.match(mismatch.notes.join(' '), /does not match this run/);
    writeFileSync(file, '{ not json');
    const broken = await s.ok('GET', `${runBase}/workspace/traceability`);
    assert.equal(broken.source, 'computed');
    assert.match(broken.notes.join(' '), /could not be read safely/);
  });

  it('refuses traceability for a run whose artifacts fail their hashes, an unknown run and a bad ID', async () => {
    const s = await start();
    await workspace(s);
    writeFileSync(path.join(s.config.artifactRoot, String(STORY), RUN_A, 'test-cases.json'), '{"tampered":true}');
    const t = await s.raw('GET', `${runBase}/workspace/traceability`);
    assert.equal(t.status, 404);
    assert.equal((await s.raw('GET', `/api/stories/${STORY}/runs/20260101T000000Z-ffffff/workspace/traceability`)).status, 404);
    assert.equal((await s.raw('GET', `/api/stories/${STORY}/runs/..%2F..%2Fx/workspace/traceability`)).status, 400);
    assert.equal((await s.raw('POST', `${runBase}/workspace/traceability`, {})).status, 404, 'read-only: no write verb exists');
  });

  it('exports only approved, importable cases as CSV; a rejected case is absent and nothing is written', async () => {
    const s = await start();
    let v = await workspace(s);
    assert.equal((await s.raw('GET', `${runBase}/workspace/export.csv`)).status, 409, 'nothing approved yet');
    v = await approveCase(s, v, 'TC-001');
    v = await approveCase(s, v, 'TC-002');
    v = await approveCase(s, v, 'TC-003');
    v = await s.ok('POST', `${runBase}/workspace/cases/TC-003/exclude`, { expectedRevision: v.workspace.revision, reason: 'Does not apply to this release.' });
    assert.equal(caseOf(v, 'TC-003').approval, null, 'rejecting an approved case clears its approval');
    const before = treeHashes(s.config.artifactRoot);
    const summary = await s.ok('GET', `${runBase}/workspace/export`);
    assert.deepEqual(summary.included, ['TC-001']);
    assert.equal(summary.csv, undefined, 'the summary carries no file content');
    assert.equal(summary.skipped.length, 1);
    assert.equal(summary.skipped[0].localCaseId, 'TC-002', 'an extension of an existing ADO case is not exported');
    assert.equal(summary.notApproved, 3);
    const d = await s.raw('GET', `${runBase}/workspace/export.csv`);
    assert.equal(d.status, 200);
    assert.match(String(d.headers['content-type']), /^text\/csv/);
    assert.equal(d.headers['content-disposition'], `attachment; filename="gatekeeper-${STORY}-${RUN_A}-test-cases.csv"`);
    assert.equal(d.headers['cache-control'], 'no-store');
    assert.equal(d.headers['x-content-type-options'], 'nosniff');
    assert.ok(d.text.includes('Synthetic case 1'));
    assert.ok(!d.text.includes('Synthetic case 3') && !d.text.includes('Extend existing widget'));
    assert.ok(!d.text.includes(ACTOR) && !d.text.includes(s.config.artifactRoot) && !d.text.includes(FAKE_PAT));
    assert.deepEqual(treeHashes(s.config.artifactRoot), before, 'exporting writes nothing');
    assert.equal(s.fake.requests.length, 0, 'no ADO request');
    assert.equal(s.claude.requests.length, 0);
  });

  it('exports the edited content, and an edit withdraws the approval so the case drops out', async () => {
    const s = await start();
    let v = await workspace(s);
    v = await approveCase(s, v, 'TC-001');
    const c = caseOf(v, 'TC-001');
    const edited = await s.ok('PUT', `${runBase}/workspace/cases/TC-001`, { expectedRevision: v.workspace.revision, expectedCaseRevision: c.revision, content: { ...c.case, title: 'Edited by the reviewer' } });
    assert.equal(caseOf(edited, 'TC-001').approval, null);
    assert.equal((await s.raw('GET', `${runBase}/workspace/export.csv`)).status, 409, 'the edited case is no longer approved');
    const e = caseOf(edited, 'TC-001');
    const again = await approveCase(s, edited, 'TC-001');
    assert.equal(caseOf(again, 'TC-001').revision, e.revision);
    assert.match((await s.raw('GET', `${runBase}/workspace/export.csv`)).text, /Edited by the reviewer/);
  });

  it('keeps rejected cases out of the publication plan, and rejection stays audited and restorable', async () => {
    const s = await start();
    let v = await workspace(s);
    v = await approveCase(s, v, 'TC-001');
    v = await approveCase(s, v, 'TC-003');
    const reason = 'Out of scope for this release.';
    assert.equal((await s.raw('POST', `${runBase}/workspace/cases/TC-003/exclude`, { expectedRevision: v.workspace.revision, reason: 'short' })).status, 400, 'a reason is required');
    v = await s.ok('POST', `${runBase}/workspace/cases/TC-003/exclude`, { expectedRevision: v.workspace.revision, reason });
    assert.equal(caseOf(v, 'TC-003').state, 'Excluded');
    assert.equal(caseOf(v, 'TC-003').exclusion.reason, reason);
    await s.ok('PUT', `${runBase}/workspace/destination`, { expectedRevision: v.workspace.revision, destination: { suite: 503 } });
    await selectDestination(s);
    const p = await s.ok('POST', `/api/stories/${STORY}/publications/preview`, { runId: RUN_A });
    assert.ok(p.plan.excluded.some((x: Json) => x.localCaseId === 'TC-003'));
    assert.ok(!JSON.stringify(p.plan.cases).includes('TC-003'), 'a rejected case has no publication operation');
    const audit = await s.ok('GET', `${runBase}/workspace/audit`);
    const entry = audit.entries.find((e: Json) => e.action === 'case-excluded');
    assert.ok(entry, 'the rejection is in the existing audit trail');
    assert.equal(entry.actor, ACTOR);
    assert.equal(audit.chainValid, true);
    const ws = await s.ok('GET', `${runBase}/workspace`);
    const restored = await s.ok('POST', `${runBase}/workspace/cases/TC-003/restore`, { expectedRevision: ws.workspace.revision });
    assert.notEqual(caseOf(restored, 'TC-003').state, 'Excluded');
    assert.equal(caseOf(restored, 'TC-003').approval, null, 'a restored case has no decision');
  });
});

// ------------------------------------------------------------------------------------------ several Azure DevOps projects

describe('Workspace with several configured Azure DevOps projects', () => {
  // The dictionary form replaces the single-project keys, which the harness sets by default.
  const MULTI_ENV = { ADO_PROJECT: '', ADO_PLAN_ID: '', ADO_PLAN_NAME: '', ADO_PROJECTS: 'Alpha,Beta', ADO_PLAN_IDS: '{"Alpha":"501","Beta":"502"}', ADO_PLAN_NAMES: '{"Alpha":"Alpha Plan","Beta":"Beta Plan"}' };
  const services = () => Object.fromEntries([['Alpha', 501], ['Beta', 502]].map(([project, planId]) => [String(project).toLowerCase(), {
    tmConfig: { organization: 'ExampleOrg', project: String(project), planId: Number(planId), expectedPlanName: `${project} Plan`, pat: FAKE_PAT, allowWrites: false } as TestManagementConfig,
    client: new AdoClient({ organization: 'ExampleOrg', project: String(project), pat: FAKE_PAT }, { fetch: new PublishFake().fetch as typeof fetch, sleep: async () => {} }),
  }]));
  const startMulti = () => start({ env: MULTI_ENV, projectServices: services() });
  const urlOf = (project: string, id = STORY) => `https://dev.azure.com/ExampleOrg/${project}/_workitems/edit/${id}`;
  /** A stored run; `project` is what its manifest records as inputProject (undefined: a historical run that records none). */
  const record = (s: S, runId: string, project?: string): void => {
    const dir = writeRun(s.config, runId);
    if (project === undefined) return;
    const file = path.join(dir, 'manifest.json');
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), inputProject: project }));
  };
  const runsUrl = `/api/stories/${STORY}/runs`;

  it('lists every project, and reports the plan of the project the open story belongs to', async () => {
    const s = await startMulti();
    const neutral = await s.ok('GET', '/api/settings');
    assert.equal(neutral.multiProject, true);
    assert.deepEqual(neutral.adoProjects, [{ project: 'Alpha' }, { project: 'Beta' }]);
    assert.equal(neutral.ado, null);
    assert.match(neutral.adoError, /full URL/);
    for (const [project, planId] of [['Alpha', 501], ['Beta', 502]] as const) {
      const r = await s.raw('GET', '/api/settings', undefined, { adoProject: project });
      assert.equal(r.status, 200);
      assert.equal(r.json.ado.project, project);
      assert.equal(r.json.ado.planId, planId);
      assert.equal(r.json.ado.planName, `${project} Plan`);
      assert.equal(r.json.storyScope.project, project);
    }
    assert.equal((await s.raw('GET', '/api/settings', undefined, { adoProject: 'Gamma' })).json.code, 'ado-project-unconfigured');
    assert.ok(!everything(JSON.stringify(neutral)).includes(FAKE_PAT), 'the PAT never appears');
  });

  it('never guesses a project from a bare ID, and takes it from the URL', async () => {
    const s = await startMulti();
    const bare = await s.raw('POST', '/api/story/resolve', { input: String(STORY) });
    assert.equal(bare.status, 409);
    assert.equal(bare.json.code, 'ado-project-required');
    const beta = await s.raw('POST', '/api/story/resolve', { input: urlOf('beta') });
    assert.equal(beta.status, 200);
    assert.equal(beta.json.project, 'Beta', 'the configured spelling');
    assert.equal(beta.json.input, urlOf('Beta'));
    assert.equal((await s.raw('POST', '/api/story/resolve', { input: urlOf('Gamma') })).status, 400);
    assert.equal(s.fake.requests.length, 0);
  });

  it('uses the project recorded by the story\'s runs, and refuses a different selection', async () => {
    const s = await startMulti();
    record(s, RUN_A, 'Alpha');
    const bare = await s.raw('POST', '/api/story/resolve', { input: String(STORY) });
    assert.equal(bare.status, 200);
    assert.equal(bare.json.project, 'Alpha');
    assert.equal((await s.raw('POST', '/api/story/resolve', { input: urlOf('Beta') })).json.code, 'ado-project-mismatch');
    assert.equal((await s.raw('GET', runsUrl)).status, 200, 'the stored evidence settles the project');
    assert.equal((await s.raw('GET', runsUrl, undefined, { adoProject: 'Alpha' })).status, 200);
    const wrong = await s.raw('GET', runsUrl, undefined, { adoProject: 'Beta' });
    assert.equal(wrong.status, 409);
    assert.equal(wrong.json.code, 'ado-project-mismatch');
    assert.equal((await s.raw('GET', `${runsUrl}/${RUN_A}`, undefined, { adoProject: 'Beta' })).status, 409);
    assert.equal((await s.raw('GET', `${runsUrl}/${RUN_A}`)).status, 200);
  });

  it('requires an explicit selection for a historical run that records no project, and then accepts it', async () => {
    const s = await startMulti();
    record(s, RUN_A);
    const none = await s.raw('GET', runsUrl);
    assert.equal(none.status, 409);
    assert.equal(none.json.code, 'ado-project-required');
    assert.equal((await s.raw('POST', '/api/story/resolve', { input: String(STORY) })).json.code, 'ado-project-required');
    assert.equal((await s.raw('GET', runsUrl, undefined, { adoProject: 'Beta' })).status, 200);
  });

  it('refuses runs that disagree, and evidence that names an unconfigured project', async () => {
    const s = await startMulti();
    record(s, RUN_A, 'Alpha');
    record(s, RUN_B, 'Beta');
    const ambiguous = await s.raw('GET', runsUrl, undefined, { adoProject: 'Alpha' });
    assert.equal(ambiguous.status, 409);
    assert.equal(ambiguous.json.code, 'ado-project-ambiguous');
    const t = await startMulti();
    record(t, RUN_A, 'Gamma');
    assert.equal((await t.raw('GET', runsUrl)).json.code, 'ado-project-unconfigured');
  });

  it('refuses to start a job for another project than the one the story belongs to, before any session', async () => {
    const s = await startMulti();
    record(s, RUN_A, 'Alpha');
    for (const kind of ['analyze', 'generate']) {
      const r = await s.raw('POST', `/api/jobs/${kind}`, { input: urlOf('Beta') });
      assert.equal(r.status, 409);
      assert.equal(r.json.code, 'ado-project-mismatch');
      assert.equal((await s.raw('POST', `/api/jobs/${kind}`, { input: String(STORY) })).status, 400, 'creating a run needs the full URL');
    }
    assert.equal((await s.ok('GET', '/api/jobs')).length, 0);
    assert.equal(s.claude.requests.length, 0, 'no Claude session was started');
  });

  it('needs an explicit project for project-level reads and keeps one story-less route project-neutral', async () => {
    const s = await startMulti();
    assert.equal((await s.raw('GET', '/api/ado/hierarchy')).json.code, 'ado-project-required');
    assert.equal((await s.raw('GET', '/api/stories')).status, 200);
    assert.equal((await s.raw('GET', '/api/jobs')).status, 200);
    assert.equal((await s.raw('GET', '/api/stories/abc/runs')).status, 400);
  });

  it('fails a job whose root story reports another project than the selected one, and records no run', async () => {
    const reportedIn = (project: string) => syntheticToolCalls().map((c) => ({ ...c, resultText: (c.resultText ?? '').replace('"System.Id":1001,', `"System.Id":1001,"System.TeamProject":"${project}",`) }));
    const wrong = { ...outcome(validAnalysis(), { ado: true }), toolCalls: reportedIn('Beta') };
    const s = await start({ env: MULTI_ENV, projectServices: services(), run: scripted(wrong).run });
    const job = await s.ok('POST', '/api/jobs/analyze', { input: urlOf('Alpha') });
    const done = await s.waitJob(job.jobId);
    assert.equal(done.state, 'failed');
    assert.match(String(done.error), /belongs to project "Beta", not "Alpha"/);
    assert.equal(done.runId ?? null, null);
    assert.equal(existsSync(path.join(s.config.artifactRoot, String(STORY))), false, 'nothing was recorded for the story');
    assert.equal((await s.ok('GET', '/api/stories')).length, 0);
  });

  it('with one enabled project listed in ADO_PROJECTS, serves only that project and needs no selection', async () => {
    const env = { ADO_PROJECT: '', ADO_PLAN_ID: '', ADO_PLAN_NAME: '', ADO_PROJECTS: 'Alpha', ADO_PLAN_IDS: '{"Alpha":"501"}', ADO_PLAN_NAMES: '{"Alpha":"Alpha Plan"}' };
    const s = await start({ env, projectServices: { alpha: services().alpha } });
    const settings = await s.ok('GET', '/api/settings');
    assert.equal(settings.multiProject, false);
    assert.deepEqual(settings.adoProjects, [{ project: 'Alpha' }]);
    assert.equal((await s.raw('POST', '/api/story/resolve', { input: String(STORY) })).json.project, 'Alpha');
    assert.equal((await s.raw('POST', '/api/story/resolve', { input: urlOf('alpha') })).json.project, 'Alpha');
    const other = await s.raw('POST', '/api/story/resolve', { input: urlOf('Beta') });
    assert.equal(other.status, 400);
    assert.match(other.json.error, /Only the projects enabled in the configuration/);
    assert.equal((await s.raw('GET', runsUrl)).status, 200);
  });

  it('leaves a single configured project exactly as before: the selection header is ignored', async () => {
    const s = await start();
    assert.equal((await s.raw('GET', runsUrl, undefined, { adoProject: 'Anything' })).status, 200);
    const settings = await s.ok('GET', '/api/settings');
    assert.equal(settings.multiProject, false);
    assert.equal(settings.ado.project, 'ExampleProject');
    assert.equal((await s.raw('POST', '/api/story/resolve', { input: String(STORY) })).status, 200, 'a bare ID still means the one project');
  });
});
