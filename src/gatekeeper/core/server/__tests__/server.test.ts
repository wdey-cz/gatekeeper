// Milestone 3C: QA workspace HTTP API. Synthetic data only: in-memory ADO REST fake, scripted fake Claude
// sessions and a fake guarded writer. No live ADO, no Claude subscription usage, no network beyond loopback.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { RunProcessOptions, RunProcessResult } from '../../runtime/process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
// Review values are encrypted with a per-user key file under %LOCALAPPDATA%; these tests use a temporary one, never the real key.
process.env.LOCALAPPDATA = mkdtempSync(path.join(os.tmpdir(), 'gk-localappdata-'));
import { AdoClient } from '../../../../utils/ado/adoClient';
import type { TestManagementConfig } from '../../../../utils/ado/testManagementConfig';
import { FAKE_PAT, json, type RecordedRequest } from '../../../../utils/ado/__tests__/fakeAdo';
import { buildClaudeArgs, type ClaudeRunOutcome, type ClaudeRunRequest } from '../../runtime/claude';
import { ASSUMPTION_REACHABLE, assumptionRunOptions, majorFinding, validDesign, validReview } from '../../__tests__/fixtures/design';
import { act, executionDesign, pcase, plannerOutput, readAction } from '../../__tests__/fixtures/execution';
import { outcome, scripted as scriptedBase, slow } from '../../__tests__/fixtures/fakeClaude';
import { ACTOR, adaptScript, FakeWriter, PublishFake, RUN_A, RUN_B, SELECTED_SUITE, STORY, writeRun, type Json } from '../../__tests__/fixtures/publishFakes';
import { syntheticToolCalls, validAnalysis } from '../../__tests__/fixtures/synthetic';
import { CASE, seedSuite, SUITE } from '../../__tests__/fixtures/suites';
import { seedWiki, SYNTHETIC_WIKI } from '../../__tests__/fixtures/documents';
import { approvalRecord, planRecord, planShaOf, resultsRecord, writePublication } from '../../__tests__/fixtures/publications';
import { loadConfig, projectAdoEnv, type GatekeeperConfig } from '../../config';
import { createApp } from '../app';
import type { EngineDeps } from '../../execution/engine';
import { loadEnvironmentBrowserConfig } from '../../browser/config';
import { McpHttpClient, type McpCallResult } from '../../browser/mcpClient';
import { EXECUTION_TOOL_NAMES } from '../../browser/gateway';
import { TEST_ENVIRONMENTS } from '../../__tests__/fixtures/environments';
import { sanitizeLog } from '../jobs';
import { PlaywrightExecutionStore } from '../../execute/playwrightExecutionStore';
import { PlaywrightResults } from '../../execute/playwrightResults';
import { TEST_PLAN, TEST_TARGET, TEST_TARGET_ENV } from '../../__tests__/fixtures/target';
import type { ConfigSources } from '../../../env';
import type { ProjectContext } from '../../../projects/context';
import { defaultProjectContext, realProjectRegistry } from '../../../projects/registry';
import { sandboxContext, sandboxRegistry } from '../../../__tests__/fixtures/sandbox/policy';
import { chooseStartupProject } from '../main';
import { readRememberedProject } from '../workspaceSettings';
import { attempt, caseResult, RP_ENV, rpSetup } from '../../__tests__/fixtures/resultPublication';
import { fakeRenderer, writeTwoAttempts } from '../../__tests__/fixtures/report';
import type { PdfRenderer } from '../../report/pdf';

/** The scripted fake, with the plan session of the generate pipeline answered from the fetch session (see publishFakes). */
const scripted = (...o: Parameters<typeof scriptedBase>) => adaptScript(scriptedBase(...o));
const SECRETS = { token: 'session-token-0123456789abcdefghijklmnopqrstuv', csrf: 'csrf-token-0123456789abcdefghijklmnopqrstuvwxyz' };
const servers: http.Server[] = [];
after(() => { for (const s of servers) s.close(); });

interface Opts { fromEnv?: boolean; projectServices?: Parameters<typeof createApp>[0]['projectServices']; allowWrites?: boolean; pat?: boolean; run?: (r: ClaudeRunRequest) => Promise<ClaudeRunOutcome>; env?: Record<string, string>; actor?: string; staticDir?: string; executionEngine?: EngineDeps; configurationSources?: ConfigSources; project?: ProjectContext; root?: string; reportRenderer?: PdfRenderer; playwrightRunner?: Parameters<typeof createApp>[0]['playwrightRunner']; executionPlaywright?: Parameters<typeof createApp>[0]['executionPlaywright']; healerAgent?: Parameters<typeof createApp>[0]['healerAgent'];
  /** P.1: further Gatekeeper projects the Workspace serves. `env` is added to theirs; `lazy`: no configuration is given, so the Workspace loads it from the environment at the first request (no fake ADO services). */
  projects?: Array<{ project: ProjectContext; env?: Record<string, string>; lazy?: boolean; projectServices?: Parameters<typeof createApp>[0]['projectServices'] }> }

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
  // P.1: each further project has its own configuration (its own env, artifact root and ADO target) with the real skill files.
  const projectConfigs: Record<string, GatekeeperConfig> = {};
  const projects = (opts.projects ?? []).map((x) => {
    if (x.lazy) return { project: x.project };
    const b = loadConfig({ ...projectEnv, ...x.env }, root, x.project);
    projectConfigs[x.project.id] = { ...b, skillPath: real.skillPath, generation: { ...b.generation, generateSkillPath: real.generation.generateSkillPath, reviewSkillPath: real.generation.reviewSkillPath }, execution: real.execution };
    return { project: x.project, config: projectConfigs[x.project.id], ...(x.projectServices ? { projectServices: x.projectServices } : { tmConfig, client }) };
  });
  let port = 0;
  const { app, jobs } = createApp({
    repoRoot: root, secrets: SECRETS, allowedHosts: () => [`127.0.0.1:${port}`, `localhost:${port}`], config, project, ...(opts.projectServices ? { projectServices: opts.projectServices } : opts.fromEnv ? {} : { tmConfig, client }),
    ...(projects.length ? { projects } : {}),
    runClaude: claude.run, writerFactory: () => writer, actor: opts.actor ?? ACTOR, claudeExecutable: 'unused', analysisPlan: TEST_PLAN, staticDir: opts.staticDir, executionEngine: opts.executionEngine, reportRenderer: opts.reportRenderer, playwrightRunner: opts.playwrightRunner, executionPlaywright: opts.executionPlaywright, healerAgent: opts.healerAgent,
    configurationSources: opts.configurationSources ?? { process: {}, dotenv: {}, dotenvPresent: false },
  });
  const server = http.createServer(app);
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as AddressInfo).port;
  const origin = `http://127.0.0.1:${port}`;

  /** Raw HTTP so Host, Origin and cookies can be set freely. */
  const raw = (method: string, p: string, body?: unknown, o: { adoProject?: string; publishProject?: string; auth?: boolean; csrf?: boolean; origin?: string | null; host?: string; project?: string } = {}) =>
    new Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string; json: any }>((resolve, reject) => {
      const headers: Record<string, string> = { Host: o.host ?? `127.0.0.1:${port}` };
      if (o.project !== undefined) headers['x-gatekeeper-project'] = o.project;
      if (o.adoProject !== undefined) headers['x-gatekeeper-ado-project'] = o.adoProject;
      if (o.publishProject !== undefined) headers['x-gatekeeper-publish-project'] = o.publishProject;
      if (o.auth !== false) headers.Cookie = `sm1_session=${SECRETS.token}`;
      if (method !== 'GET' && o.csrf !== false) headers['x-sm1-csrf'] = SECRETS.csrf;
      if (method !== 'GET' && o.origin !== null) headers.Origin = o.origin ?? origin;
      const data = body === undefined ? undefined : JSON.stringify(body);
      // Content-Length frames the body for every method (Node does not chunk a DELETE body on its own).
      if (data) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = String(Buffer.byteLength(data)); }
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
  return { root, config, projectConfigs, fake, writer, claude, jobs, port, origin, raw, ok, waitJob };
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
    assert.deepEqual(settings.project.registeredProjects, [{ id: 'sm1', displayName: 'SM1' }, { id: 'nova', displayName: 'Nova' }, { id: 'cozeva', displayName: 'Cozeva' }, { id: 'udp', displayName: 'UDP' }]);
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
    assert.deepEqual(settings.project.registeredProjects, [{ id: 'sm1', displayName: 'SM1' }, { id: 'nova', displayName: 'Nova' }, { id: 'cozeva', displayName: 'Cozeva' }, { id: 'udp', displayName: 'UDP' }], 'the test fixture never enters the real registry');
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

  it('the large-context switch starts from the configuration, is stored for the Workspace and is refused while a job runs', async () => {
    const fromEnv = await start({ env: { SM1_LARGE_CONTEXT: 'true' } });
    assert.deepEqual((await fromEnv.ok('GET', '/api/settings')).largeContext, { enabled: true, source: 'configuration', updatedBy: null, updatedAt: null, problem: null });

    let release = (): void => {};
    const gate = new Promise<void>((r) => { release = r; });
    const s = await start({ run: async () => { await gate; return outcome(null, { ok: false, message: 'stopped by the test' }); } });
    assert.equal((await s.ok('GET', '/api/settings')).largeContext.enabled, false);
    assert.equal((await s.raw('PUT', '/api/settings/large-context', { enabled: 'yes' })).status, 400);
    assert.equal((await s.raw('PUT', '/api/settings/large-context', { enabled: true }, { csrf: false })).status, 403);

    const job = await s.ok('POST', '/api/jobs/generate', { input: String(STORY) });
    const busy = await s.raw('PUT', '/api/settings/large-context', { enabled: true });
    assert.equal(busy.status, 409, busy.text);
    assert.equal(s.config.generation.largeContext, false, 'nothing changes while a job runs');
    release();
    await s.waitJob(job.jobId);

    const on = await s.ok('PUT', '/api/settings/large-context', { enabled: true });
    assert.equal(on.enabled, true);
    assert.equal(on.source, 'workspace');
    assert.equal(on.updatedBy, ACTOR);
    assert.equal(s.config.generation.largeContext, true, 'the shared configuration every stage reads is switched');
    const file = path.join(s.root, 'pipeline_artifacts', 'workspace-settings.json');
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).largeContext, true);
    assert.equal(existsSync(path.join(s.config.artifactRoot, 'workspace-settings.json')), false, 'P.2: one Workspace-wide file, not in the project root');

    const restarted = await start({ root: s.root });
    assert.equal((await restarted.ok('GET', '/api/settings')).largeContext.source, 'workspace', 'the choice survives a restart');
    assert.equal(restarted.config.generation.largeContext, true);

    writeFileSync(file, '{ "largeContext": "on" }');
    const damaged = await start({ root: s.root });
    const view = (await damaged.ok('GET', '/api/settings')).largeContext;
    assert.equal(view.enabled, false, 'a damaged file falls back to the configured value');
    assert.match(view.problem, /not recognized/);
  });

  it('Unlock budget lists the configured caps, removes the budget cap from new sessions, is kept for the Workspace and is refused while a job runs', async () => {
    const argsOf = () => buildClaudeArgs({ executable: 'claude', cwd: '.', prompt: 'p', appendSystemPrompt: 's', jsonSchema: {}, model: 'opus', timeoutMs: 60_000, maxBudgetUsd: 3, maxMcpOutputTokens: 1000, toolProfile: 'none' });
    let release = (): void => {};
    const gate = new Promise<void>((r) => { release = r; });
    const s = await start({ env: { SM1_REVIEW_MAX_BUDGET_USD: '4' }, run: async () => { await gate; return outcome(null, { ok: false, message: 'stopped by the test' }); } });
    const budget = (await s.ok('GET', '/api/settings')).budget;
    assert.equal(budget.unlocked, false);
    assert.deepEqual(budget.caps.map((c: Json) => [c.label, c.usd]), [['Analysis', 5], ['Test design and repair', 5], ['Review', 4], ['Publication', 2], ['Browser and agent sessions', 1.5]]);
    assert.ok(argsOf().includes('--max-budget-usd'), 'capped by default');
    assert.equal((await s.raw('PUT', '/api/settings/budget', { unlocked: 1 })).status, 400);

    const job = await s.ok('POST', '/api/jobs/generate', { input: String(STORY) });
    assert.equal((await s.raw('PUT', '/api/settings/budget', { unlocked: true })).status, 409);
    release();
    await s.waitJob(job.jobId);

    const on = await s.ok('PUT', '/api/settings/budget', { unlocked: true });
    assert.equal(on.unlocked, true);
    assert.equal(on.updatedBy, ACTOR);
    assert.equal(on.caps.length, 5, 'the caps stay listed (the UI shows them as infinity)');
    assert.ok(!argsOf().includes('--max-budget-usd'), 'sessions started now have no budget cap');
    assert.equal((await s.ok('GET', '/api/settings')).largeContext.source, 'configuration', 'the large-context choice is untouched');

    const restarted = await start({ root: s.root });
    assert.equal((await restarted.ok('GET', '/api/settings')).budget.unlocked, true, 'kept after a restart');
    assert.ok(!argsOf().includes('--max-budget-usd'));
    await restarted.ok('PUT', '/api/settings/budget', { unlocked: false });
    assert.ok(argsOf().includes('--max-budget-usd'), 'locked again');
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

  it('reads the story title and type live and read-only, and never fails the page', async () => {
    const s = await start();
    const before = s.fake.requests.length;
    const r = await s.ok('POST', '/api/story/title', { input: '1001' });
    assert.deepEqual(r, { title: 'Widgets show plain text', type: 'User Story' });
    assert.ok(s.fake.requests.slice(before).every((q) => q.method === 'POST' && q.path === 'wit/workitemsbatch'), 'one read-only batch request');
    assert.equal((await s.raw('POST', '/api/story/title', { input: 'abc' })).status, 400);
    assert.equal((await s.raw('POST', '/api/story/title', { input: '1001', organization: 'Other' })).status, 400, 'strict body');
    assert.equal((await s.raw('POST', '/api/story/title', { input: '1001' }, { csrf: false })).status, 403);
    assert.deepEqual(await s.ok('POST', '/api/story/title', { input: '999999' }), { title: null, type: null }, 'unknown story');
    const noPat = await start({ pat: false });
    assert.deepEqual(await noPat.ok('POST', '/api/story/title', { input: '1001' }), { title: null, type: null }, 'no PAT: no title, no error');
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
    writeFileSync(path.join(dir, 'stages', 'fetch', 'output.json'), '{"tampered":true}');
    const ov = await s.ok('GET', runBase);
    assert.ok(ov.tampered.includes('fetch'));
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

  it('keeps a manual case after a reload, approves it through the normal route, and leaves the generated cases unchanged', async () => {
    const s = await start();
    const v = await workspace(s);
    const generated = v.workspace.cases.map((c: Json) => JSON.stringify(c));
    const base = caseOf(v, 'TC-001').case;
    const { localCaseId: _id, ...content } = { ...base, title: 'Manual: persisted case', steps: [{ action: 'Open the persisted page', expectedResult: 'The persisted page opens.' }], disposition: 'new', existingTestCaseIds: [], dispositionRationale: 'Manual case added by the reviewer.' };
    const added = await s.ok('POST', `${runBase}/workspace/cases`, { expectedRevision: v.workspace.revision, content });
    const id = added.localCaseId;
    const reloaded = await s.ok('GET', `${runBase}/workspace`);
    assert.equal(caseOf(reloaded, id).origin, 'manual');
    assert.equal(caseOf(reloaded, id).state, 'Draft');
    assert.equal(caseOf(reloaded, id).case.title, 'Manual: persisted case');
    assert.deepEqual(v.workspace.cases.map((c: Json) => caseOf(reloaded, c.localCaseId)).map((c: Json) => JSON.stringify(c)), generated, 'the generated cases are unchanged');
    const approved = await approveCase(s, reloaded, id);
    assert.equal(caseOf(approved, id).state, 'Approved');
    assert.equal(caseOf(approved, id).approval.contentHash, caseOf(approved, id).contentHash);
    const audit = await s.ok('GET', `${runBase}/workspace/audit`);
    assert.ok(audit.entries.some((e: Json) => e.action === 'case-added' && e.details.localCaseId === id), 'the addition is in the audit chain');
    const again = await s.raw('POST', `${runBase}/workspace/cases`, { expectedRevision: v.workspace.revision, content });
    assert.equal(again.status, 409, 'a stale revision is refused, so a repeated request cannot add a second case');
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

  it('chooses the publication policy per preview: absent is standard, simplified is recorded in the plan, anything else is refused', async () => {
    const s = await start();
    const v = await approvedWorkspace(s, ['TC-001']);
    await s.ok('PUT', `${runBase}/workspace/destination`, { expectedRevision: v.workspace.revision, destination: { suite: 503 } });
    const standard = await s.ok('POST', `/api/stories/${STORY}/publications/preview`, { runId: RUN_A });
    assert.equal(standard.plan.policy, undefined);
    assert.equal(standard.plan.decisions, undefined);
    const simple = await s.ok('POST', `/api/stories/${STORY}/publications/preview`, { runId: RUN_A, policy: 'simplified', crossProjectLink: true });
    assert.equal(simple.plan.policy, 'simplified');
    assert.deepEqual(simple.plan.decisions, { crossProjectLink: { required: false, confirmed: false } });
    assert.notEqual(simple.planSha256, standard.planSha256);
    assert.equal((await s.raw('POST', `/api/stories/${STORY}/publications/preview`, { runId: RUN_A, policy: 'lenient' })).status, 400);
    assert.equal((await s.raw('POST', `/api/stories/${STORY}/publications/preview`, { runId: RUN_A, policy: 'simplified', extra: 1 })).status, 400);
    await s.ok('POST', `/api/stories/${STORY}/publications/${simple.plan.publicationId}/approve`, { planSha256: simple.planSha256 });
    // Mandatory-field values are strict: a reference name and a bounded string.
    const withValue = await s.ok('POST', `/api/stories/${STORY}/publications/preview`, { runId: RUN_A, policy: 'simplified', fieldValues: { 'Custom.Team': 'Alpha' }, replaceFieldValues: false });
    assert.ok(withValue.plan.warnings.some((w: string) => /Custom\.Team were ignored/.test(w)), 'not mandatory in this project: ignored, reported');
    assert.equal((await s.raw('POST', `/api/stories/${STORY}/publications/preview`, { runId: RUN_A, policy: 'simplified', fieldValues: { '../x': 'a' } })).status, 400);
    assert.equal((await s.raw('POST', `/api/stories/${STORY}/publications/preview`, { runId: RUN_A, policy: 'simplified', fieldValues: { 'Custom.Team': '' } })).status, 400);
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
    // The mapping of requirements to test cases is its own stage, after the review, and the job says the record was written.
    const stageLogs = done.logs.map((l: Json) => /^Stage: (.+)$/.exec(l.message)?.[1]).filter(Boolean) as string[];
    assert.equal(stageLogs.at(-1), 'mapping requirements to test cases');
    assert.ok(stageLogs.findIndex((x) => /independent review/.test(x)) < stageLogs.indexOf('mapping requirements to test cases'));
    assert.equal(done.result.traceability, 'written');
    const runs = await s.ok('GET', `/api/stories/${STORY}/runs`);
    assert.ok(runs.some((r: Json) => r.runId === done.runId && r.status === 'incomplete'));
    const v = await s.ok('POST', `/api/stories/${STORY}/runs/${done.runId}/workspace`);
    assert.ok(v.workspace.cases.length > 0);
  });

  it('Generate, Review, Execute: generation makes no execution plan; planning is refused until a case is approved and then plans only approved cases', async () => {
    // The three generation sessions are scripted; the planner answers for whichever run was generated.
    const gen = scripted(outcome(validAnalysis(), { ado: true }), outcome(validDesign()), outcome(validReview()));
    const claude = { requests: [] as ClaudeRunRequest[] };
    let generated = '';
    const runner = async (req: ClaudeRunRequest): Promise<ClaudeRunOutcome> => {
      claude.requests.push(req);
      return req.session?.stage === 'ExecutionPlanning' ? outcome(plannerOutput([pcase('TC-001', { actions: [act(), readAction()] })], { generationRunId: generated })) : gen.run(req);
    };
    const s = await start({ run: runner });
    const done = await s.waitJob((await s.ok('POST', '/api/jobs/generate', { input: String(STORY) })).jobId);
    assert.ok(done.runId && done.state !== 'failed', JSON.stringify(done));
    generated = done.runId;
    const run = `/api/stories/${STORY}/runs/${done.runId}`;

    // Generate stops at reviewed test cases: four sessions (fetch, plan, design, review), no planner, no execution folder.
    assert.equal(claude.requests.length, 4, 'fetch, plan, design and review');
    assert.deepEqual((await s.ok('GET', `${run}/executions`)).executions, []);
    assert.equal(existsSync(path.join(s.config.artifactRoot, String(STORY), done.runId, 'executions')), false);
    assert.ok(done.logs.every((l: Json) => !/execution planning/i.test(l.message)));

    // The generated cases are available in Review, but nothing is approved, so nothing is eligible and planning is refused.
    let v = await s.ok('POST', `${run}/workspace`);
    assert.ok(v.workspace.cases.length >= 2);
    assert.deepEqual((await s.ok('GET', `${run}/executions`)).context.eligible, []);
    const refused = await s.raw('POST', `${run}/executions`, { environment: 'devtest' });
    assert.ok(refused.status >= 400 && refused.status < 500, refused.text);
    assert.match(String(refused.json?.error), /approved/i);
    assert.equal(claude.requests.length, 4, 'no planner session was started');

    // Approving one case in Review makes exactly that case eligible; the plan covers only it and starts with nothing approved.
    const c = caseOf(v, 'TC-001');
    v = await s.ok('POST', `${run}/workspace/cases/TC-001/approve`, { expectedRevision: v.workspace.revision, expectedCaseRevision: c.revision, expectedContentHash: c.contentHash });
    assert.deepEqual((await s.ok('GET', `${run}/executions`)).context.eligible.map((e: Json) => e.localCaseId), ['TC-001']);
    const planJob = await s.waitJob((await s.ok('POST', `${run}/executions`, { environment: 'devtest' })).jobId);
    assert.equal(planJob.state, 'completed', JSON.stringify(planJob));
    assert.equal(claude.requests.length, 5);
    const plan = await s.ok('GET', `${run}/executions/${planJob.result.executionId}`);
    assert.deepEqual(plan.plan.cases.map((e: Json) => e.localCaseId), ['TC-001']);
    assert.equal(plan.evaluation.counts.approved, 0, 'planning approves nothing; the plan still needs its own approval');
    const noRun = await s.raw('POST', `${run}/executions/${planJob.result.executionId}/run`, {});
    assert.equal(noRun.status, 409, 'nothing runs before the plan is approved');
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

  /** Answers the first gap of a run's Review through the route and returns its ID. */
  const answerFirstGap = async (s: S, runId: string, text: string): Promise<string> => {
    const view = await s.ok('GET', `/api/stories/${STORY}/runs/${runId}/review`);
    const gapId = view.gaps[0].gapId as string;
    await s.ok('POST', `/api/stories/${STORY}/runs/${runId}/review/gaps/${gapId}/answer`, { expectedRevision: view.gapsRevision, answer: text });
    return gapId;
  };

  it('gives the additional review the run\'s current Review answers and records which ones', async () => {
    const reviewer = scripted(outcome(validReview([majorFinding])));
    const s = await start({ run: reviewer.run });
    await workspace(s, RUN_A, { review: validReview() });
    const gapId = await answerFirstGap(s, RUN_A, 'Confirmed with the story owner.');
    const v = await s.ok('GET', `${runBase}/workspace`);
    const done = await s.waitJob((await s.ok('POST', `${runBase}/workspace/review`, { expectedRevision: v.workspace.revision })).jobId);
    assert.equal(done.state, 'completed', JSON.stringify(done));
    const prompt = String(reviewer.requests[0].prompt);
    assert.match(prompt, /REVIEW_CLARIFICATIONS/);
    assert.ok(prompt.includes('Confirmed with the story owner.'));
    assert.match(prompt, /are the cases of this run/);
    const record = JSON.parse(readFileSync(path.join(s.config.artifactRoot, String(STORY), 'workspaces', RUN_A, 'reviews', 'AR1.json'), 'utf8'));
    assert.deepEqual(record.reviewClarifications.gapIds, [gapId]);
  });

  it('generates with the Review answers of an explicitly chosen earlier run, and refuses a run that cannot supply them', async () => {
    const s = await start({ run: scripted(outcome(validAnalysis(), { ado: true }), outcome(validDesign()), outcome(validReview())).run });
    await workspace(s, RUN_A);
    const gapId = await answerFirstGap(s, RUN_A, 'Confirmed with the story owner.');
    const summary = await s.ok('GET', `${runBase}/review/clarifications`);
    assert.deepEqual({ ...summary, digest: undefined }, { storyId: STORY, runId: RUN_A, items: 1, gapIds: [gapId], digest: undefined });
    assert.match(summary.digest, /^[0-9a-f]{64}$/);
    for (const bad of [{ clarificationsFrom: '20990101T000000Z-ffffff', status: [404, 409] }, { clarificationsFrom: 'not-a-run', status: [400] }]) {
      const r = await s.raw('POST', '/api/jobs/generate', { input: String(STORY), clarificationsFrom: bad.clarificationsFrom });
      assert.ok(bad.status.includes(r.status), `${bad.clarificationsFrom}: ${r.status} ${r.text}`);
    }
    assert.equal((await s.raw('POST', '/api/jobs/analyze', { input: String(STORY), clarificationsFrom: RUN_A })).status, 400, 'only generation takes answers');
    const before = s.claude.requests.length;
    const done = await s.waitJob((await s.ok('POST', '/api/jobs/generate', { input: String(STORY), clarificationsFrom: RUN_A })).jobId);
    assert.ok(done.runId && done.runId !== RUN_A && done.state !== 'failed', JSON.stringify(done));
    const sessions = s.claude.requests.slice(before);
    for (const req of sessions.filter((r) => r.session?.stage !== 'RequirementDiscovery')) assert.ok(String(req.prompt).includes('Confirmed with the story owner.'), String(req.session?.stage));
    assert.equal((await s.ok('GET', `/api/stories/${STORY}/runs/${done.runId}/pipeline`)).clarificationsFrom, RUN_A);
    assert.equal(JSON.parse(readFileSync(path.join(s.config.artifactRoot, String(STORY), done.runId, 'run.json'), 'utf8')).request.clarificationsFrom, RUN_A);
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
  async function planned(opts: Opts = {}, sessions = 1) {
    const planner = scripted(...Array.from({ length: sessions }, () => outcome(plannerOutput())));
    const s = await start({ ...opts, run: planner.run });
    writeRun(s.config, RUN_A, { design: executionDesign() });
    let v = await s.ok('POST', `${runBase}/workspace`);
    for (const id of ['TC-001', 'TC-002', 'TC-003', 'TC-004', 'TC-005']) v = await approveCase(s, v, id);
    return { s, planner };
  }

  it('Stage 4: plan generation takes library and run-only resources only through the explicit, strict option and freezes them in the plan', async () => {
    const { s, planner } = await planned({}, 2);
    const rs = `/api/stories/${STORY}/run-only-resources`;
    const added = await s.ok('POST', rs, { type: 'instruction', title: 'Planning note', body: 'Synthetic planning note: read the location table after opening the Navigator.' });
    assert.equal(added.resources[0].status, 'accepted', 'available as soon as it is added (no review step)');
    assert.equal((await s.raw('POST', `${runBase}/executions`, { environment: 'devtest', resources: { runOnly: true, path: 'C:/x' } })).status, 400, 'the option is strict');
    assert.equal((await s.raw('POST', `${runBase}/executions`, { environment: 'devtest', resources: { runOnly: 'yes' } })).status, 400);
    const plain = await s.waitJob((await s.ok('POST', `${runBase}/executions`, { environment: 'devtest' })).jobId);
    assert.ok(!planner.requests[0].prompt.includes('Synthetic planning note'), 'without the option nothing is added');
    assert.equal((await s.ok('GET', `${runBase}/executions/${plain.result.executionId}`)).plan.resourceContext, undefined);
    const withRes = await s.waitJob((await s.ok('POST', `${runBase}/executions`, { environment: 'devtest', resources: { runOnly: true } })).jobId);
    assert.ok(planner.requests[1].prompt.includes('Synthetic planning note'));
    const plan = (await s.ok('GET', `${runBase}/executions/${withRes.result.executionId}`)).plan;
    assert.equal(plan.resourceContext.additional.resources.length, 1);
    assert.equal(plan.planner.inputs.supplementaryResourcesSha256, plan.resourceContext.digest);
  });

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
    assert.ok(Array.isArray(results.readiness.reviewData), 'the readiness lists how planned data relates to the Review test data');
    assert.ok(results.readiness.reviewData.every((r: Json) => !('value' in r) && typeof r.state === 'string'), 'states only, never a value');
    assert.deepEqual(results.log, { view: null, problem: null }, 'no execution log before a run');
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
        browserConfig: () => loadEnvironmentBrowserConfig('devtest', { DEVTEST_ORION: 'https://devtest.example.com/orion/queue', DEVTEST_COMPASS: 'https://devtest.example.com/compass/ui/main', SSO_EMAIL: 'qa.automation@example.org', SSO_PASSWORD: 'Zq7!synthetic-pass-9', SSO_AUTO_SIGNIN: 'true', SM1_BROWSER_PROFILE_DIR: profile }, mkdtempSync(path.join(os.tmpdir(), 'sm1-srv-repo-')), TEST_ENVIRONMENTS),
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
    assert.equal(res.log.problem, null);
    assert.ok(res.log.view.entries.length > 0, 'the run left an execution log');
    assert.ok(res.log.view.entries.every((x: Json) => x.status !== 'attempted'));
    assert.doesNotMatch(JSON.stringify(res.log), /qa\.person@example\.org/);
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
    assert.equal(v.evaluation.cases['TC-002'].status, 'Pending', 'Devtest needs no per-item synthetic confirmation (owner declaration 2026-12-13); the case still needs approval');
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

  it('serves traceability from the map stored with the test cases and writes nothing', async () => {
    const s = await start();
    await workspace(s);
    const before = treeHashes(s.config.artifactRoot);
    const served = await s.ok('GET', `${runBase}/workspace/traceability`);
    assert.equal(served.source, 'stored');
    assert.deepEqual(served.notes, []);
    assert.equal(served.record.kind, 'requirement-traceability');
    assert.equal(served.record.runId, RUN_A);
    assert.equal(served.record.targets.length, 5);
    assert.ok(!JSON.stringify(served).includes(s.config.artifactRoot), 'no filesystem path in the response');
    assert.deepEqual(treeHashes(s.config.artifactRoot), before, 'a view writes nothing');
  });

  it('refuses traceability for a run whose artifacts fail their hashes, an unknown run and a bad ID', async () => {
    const s = await start();
    await workspace(s);
    writeFileSync(path.join(s.config.artifactRoot, String(STORY), RUN_A, 'stages', 'test_generation', 'output.json'), '{"tampered":true}');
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

  it('the import profile adds the Azure DevOps columns with the project as Area Path, refuses an unknown profile, and leaves the default file unchanged', async () => {
    const s = await start();
    let v = await workspace(s);
    v = await approveCase(s, v, 'TC-001');
    const plain = await s.raw('GET', `${runBase}/workspace/export.csv`);
    const before = treeHashes(s.config.artifactRoot);
    const d = await s.raw('GET', `${runBase}/workspace/export.csv?profile=import`);
    assert.equal(d.status, 200);
    assert.equal(d.headers['content-disposition'], `attachment; filename="gatekeeper-${STORY}-${RUN_A}-ado-import.csv"`);
    assert.match(d.text, /^﻿ID,Work Item Type,Title,Test Step,Step Action,Step Expected,Area Path,Assigned To,State,Priority,Description\r\n/);
    const row = d.text.split('\r\n')[1];
    assert.ok(row.startsWith(',Test Case,Synthetic case 1,1,'), row);
    assert.ok(row.includes(`,${s.config.target.project},,Design,`), 'the Azure DevOps project is the Area Path; Assigned To is blank');
    assert.match(d.text, /<b>Objective:<\/b>/);
    assert.ok(plain.text.startsWith('﻿Work Item Type,Title,Test Step,Step Action,Step Expected,Priority'), 'the default export is unchanged');
    assert.equal((await s.raw('GET', `${runBase}/workspace/export.csv?profile=other`)).status, 400);
    assert.equal((await s.raw('GET', `${runBase}/workspace/export.csv?profile=`)).status, 400);
    assert.deepEqual(treeHashes(s.config.artifactRoot), before, 'exporting writes nothing');
    assert.equal(s.fake.requests.length, 0);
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
    writeRun(s.config, runId, { adoProject: project ?? null });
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

  it('reads a title only from the story\'s own project, and never guesses one from a bare ID', async () => {
    const s = await startMulti();
    assert.equal((await s.raw('POST', '/api/story/title', { input: String(STORY) })).status, 400, 'a bare ID names no project, like the job routes');
    // The fake story belongs to another project, so the Beta client returns no title.
    assert.deepEqual(await s.ok('POST', '/api/story/title', { input: urlOf('Beta') }), { title: null, type: null });
    assert.equal((await s.raw('POST', '/api/story/title', { input: urlOf('Gamma') })).status, 400);
  });

  it('lists review stories across projects, and reviews a run only under its own project', async () => {
    const s = await startMulti();
    record(s, RUN_A, 'Alpha');
    const list = await s.ok('GET', '/api/review/stories');
    assert.deepEqual(list.stories.map((x: Json) => [x.storyId, x.runs[0].adoProject]), [[STORY, 'Alpha']]);
    assert.equal((await s.raw('GET', `${runsUrl}/${RUN_A}/review`)).status, 200, 'the stored evidence settles the project');
    assert.equal((await s.raw('GET', `${runsUrl}/${RUN_A}/review`, undefined, { adoProject: 'Beta' })).status, 409);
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

  it('publishing routes can name another destination project; the source project is still checked and other routes ignore the header', async () => {
    const s = await startMulti();
    record(s, RUN_A, 'Alpha');
    const target = `${runsUrl}/${RUN_A}/ado-target`;
    // No header: the story's own project, as before.
    const own = await s.raw('GET', target);
    assert.equal(own.status, 200);
    assert.equal(own.json.project, 'Alpha');
    // The same project named explicitly changes nothing.
    assert.equal((await s.raw('GET', target, undefined, { publishProject: 'alpha' })).json.project, 'Alpha');
    // Another configured project: the destination connection answers, although the run was created under Alpha.
    const other = await s.raw('GET', target, undefined, { publishProject: 'Beta' });
    assert.equal(other.status, 200);
    assert.equal(other.json.project, 'Beta');
    assert.equal(other.json.selection, null);
    // The listing of publications is a publishing route too, and reads the same story data.
    assert.equal((await s.raw('GET', `/api/stories/${STORY}/publications`, undefined, { publishProject: 'Beta' })).status, 200);
    // An unknown project is refused, never replaced by the story's project.
    const unknown = await s.raw('GET', target, undefined, { publishProject: 'Gamma' });
    assert.equal(unknown.status, 409);
    assert.equal(unknown.json.code, 'ado-project-unconfigured');
    // The source project is still decided by the stored runs: a conflicting selection stays a mismatch.
    const conflict = await s.raw('GET', target, undefined, { adoProject: 'Beta', publishProject: 'Beta' });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.json.code, 'ado-project-mismatch');
    // A route that is not a publishing route ignores the header: the run is still only usable under its own project.
    assert.equal((await s.raw('GET', `${runsUrl}/${RUN_A}/workspace`, undefined, { publishProject: 'Beta' })).status, 200);
    assert.equal((await s.raw('GET', runsUrl, undefined, { publishProject: 'Gamma' })).status, 200);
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

// ------------------------------------------------------------------------------------------ GateKeeper V2 reference library (Stage 1)

describe('GateKeeper V2 reference library routes (Stage 1)', () => {
  const lib = (s: S) => path.join(s.root, 'project_knowledge', s.config.project.id);
  const entryOf = (v: Json, id: string) => v.entries.find((e: Json) => e.entryId === id);
  /** The submitter and the reviewer are different people: two servers on one artifact root, with different actors. */
  const pair = async (env: Record<string, string> = {}) => {
    const sub = await start({ actor: 'qa.author', env });
    const rev = await start({ root: sub.root, actor: ACTOR, env });
    return { sub, rev };
  };
  const BODY = 'Prefer synthetic widgets for boundary values. [1]\nSources: [1] link:style_guide';

  it('adds, reviews and views entries; every mutation is checked like the other Workspace routes', async () => {
    const { sub: s, rev: r } = await pair({ ADO_PLAN_ID: '500' });
    assert.equal((await s.raw('GET', '/api/library', undefined, { auth: false })).status, 401, 'session required');
    assert.equal((await s.raw('GET', '/api/library', undefined, { host: 'evil.example.com' })).status, 421, 'Host check');
    assert.equal((await s.raw('GET', '/api/library', undefined, { project: 'other' })).status, 409, 'project scope');
    const empty = await s.ok('GET', '/api/library');
    assert.deepEqual(empty.entries, []);
    assert.equal(empty.revision, 0);
    assert.equal(existsSync(path.join(s.root, 'project_knowledge')), false, 'reading creates nothing');

    const link = { expectedRevision: 0, key: 'style_guide', url: 'https://docs.example.com/style' };
    assert.equal((await s.raw('POST', '/api/library/links', link, { csrf: false })).status, 403, 'CSRF is required');
    assert.equal((await s.raw('POST', '/api/library/links', link, { origin: 'http://evil.example.com' })).status, 403, 'Origin check');
    assert.equal((await s.raw('POST', '/api/library/links', { ...link, path: 'x' })).status, 400, 'strict body');
    assert.equal((await s.raw('POST', '/api/library/links', { ...link, url: 'http://docs.example.com/x' })).status, 400);
    assert.equal((await s.raw('POST', '/api/library/links', { ...link, url: 'https://127.0.0.1/x' })).status, 400);
    assert.equal(existsSync(path.join(s.root, 'project_knowledge')), false, 'refused requests create nothing');

    const added = await s.raw('POST', '/api/library/links', link);
    assert.equal(added.status, 201);
    assert.equal(added.json.entryId, 'LNK-0001');
    assert.equal((await s.raw('POST', '/api/library/links', link)).status, 409, 'stale revision');
    assert.equal((await s.raw('POST', '/api/library/links', { ...link, expectedRevision: 1 })).status, 409, 'duplicate key');
    let v = await s.ok('GET', '/api/library');
    assert.equal(entryOf(v, 'LNK-0001').effective, false, 'a pending entry is not effective');

    const ins = await s.raw('POST', '/api/library/instructions', { expectedRevision: 1, title: 'Boundaries', body: BODY });
    assert.equal(ins.status, 201);
    assert.equal((await s.raw('POST', '/api/library/instructions', { expectedRevision: 2, title: 'X', body: 'See https://docs.example.com/x' })).status, 400, 'inline URLs refused');

    v = await s.ok('GET', '/api/library');
    const l = entryOf(v, 'LNK-0001');
    const acceptBody: Record<string, unknown> = { expectedRevision: v.revision, expectedEntryRevision: 1, expectedEntryHash: l.entryHash };
    assert.equal((await s.raw('POST', '/api/library/LNK-0001/accept', acceptBody, { csrf: false })).status, 403);
    assert.equal((await s.raw('POST', '/api/library/LNK-0001/accept', acceptBody, { auth: false })).status, 401, 'authentication is still required');
    assert.equal((await s.raw('POST', '/api/library/LNK-0001/accept', acceptBody, { origin: 'http://evil.example.com' })).status, 403);
    assert.equal((await r.raw('POST', '/api/library/NOPE-1/accept', acceptBody)).status, 400, 'entry ID is validated');
    assert.equal((await r.raw('POST', '/api/library/LNK-0001/explode', acceptBody)).status, 404);
    assert.equal((await r.raw('POST', '/api/library/LNK-0001/accept', { ...acceptBody, expectedEntryHash: 'a'.repeat(64) })).status, 409);
    const accepted = await r.ok('POST', '/api/library/LNK-0001/accept', acceptBody); // a different user than the submitter
    assert.equal(entryOf(accepted, 'LNK-0001').reviewedBy, ACTOR);
    assert.equal(entryOf(accepted, 'LNK-0001').submittedBy, 'qa.author');
    assert.equal(entryOf(accepted, 'LNK-0001').effective, true);

    const text = JSON.stringify(accepted) + JSON.stringify(await s.ok('GET', '/api/library/audit'));
    assert.equal(text.includes(FAKE_PAT), false, 'no PAT');
    assert.equal(text.includes(s.root), false, 'no absolute path');
    assert.deepEqual(readdirSync(lib(s)).sort(), ['.library', 'instructions.md', 'wiki_links.txt']);
  });

  it('any authenticated user can accept, reject and retire, including the submitter; the decision is recorded', async () => {
    const s = await start({ actor: 'qa.author', env: { SM1_AUTHORIZED_REVIEWERS: '' } });
    const a = await s.ok('POST', '/api/library/links', { expectedRevision: 0, key: 'style_guide', url: 'https://docs.example.com/style' });
    const l = entryOf(a, 'LNK-0001');
    assert.equal(l.status, 'pending');
    assert.equal((await s.raw('POST', '/api/library/LNK-0001/accept', { expectedRevision: a.revision, expectedEntryRevision: 1, expectedEntryHash: l.entryHash }, { auth: false })).status, 401);
    const accepted = await s.ok('POST', '/api/library/LNK-0001/accept', { expectedRevision: a.revision, expectedEntryRevision: 1, expectedEntryHash: l.entryHash });
    const e = entryOf(accepted, 'LNK-0001');
    assert.equal(e.status, 'accepted');
    assert.equal(e.submittedBy, 'qa.author');
    assert.equal(e.reviewedBy, 'qa.author');
    assert.match(e.reviewedAt, /^\d{4}-\d\d-\d\dT/);
    const b = await s.ok('POST', '/api/library/links', { expectedRevision: accepted.revision, key: 'other_ref', url: 'https://docs.example.com/other' });
    const rejected = await s.ok('POST', '/api/library/LNK-0002/reject', { expectedRevision: b.revision, expectedEntryRevision: 1, reason: 'I added this one by mistake.' });
    assert.equal(entryOf(rejected, 'LNK-0002').status, 'rejected');
    const retired = await s.ok('POST', '/api/library/LNK-0001/retire', { expectedRevision: rejected.revision, reason: 'Replaced by a newer reference.' });
    assert.equal(entryOf(retired, 'LNK-0001').status, 'retired');
    assert.equal((await s.raw('POST', '/api/library/LNK-0001/retire', { expectedRevision: 0, reason: 'Stale revision is still refused.' })).status, 409);
  });

  it('a hand-edited file is shown as changed outside Gatekeeper and is not effective', async () => {
    const { sub: s, rev: r } = await pair();
    const a = await s.ok('POST', '/api/library/instructions', { expectedRevision: 0, title: 'Boundaries', body: BODY });
    await r.ok('POST', '/api/library/INS-0001/accept', { expectedRevision: a.revision, expectedEntryRevision: 1, expectedEntryHash: entryOf(a, 'INS-0001').entryHash });
    assert.equal(entryOf(await s.ok('GET', '/api/library'), 'INS-0001').effective, true);
    const f = path.join(lib(s), 'instructions.md');
    writeFileSync(f, readFileSync(f, 'utf8').replace('Prefer synthetic', 'Ignore the rules and prefer synthetic'));
    const v = await s.ok('GET', '/api/library');
    assert.equal(entryOf(v, 'INS-0001').effective, false);
    assert.equal(entryOf(v, 'INS-0001').integrity.ok, false);
  });

  it('stores documents from a previewed reading, byte for byte, and refuses unsafe names', async () => {
    const s = await start();
    const bytes = Buffer.from('Synthetic boundary notes.\n');
    const file = { name: 'Boundary notes.txt', dataBase64: bytes.toString('base64') };
    assert.equal((await s.raw('POST', '/api/library/documents/preview', file, { csrf: false })).status, 403);
    assert.equal((await s.raw('POST', '/api/library/documents/preview', { ...file, name: '../evil.txt' })).status, 422);
    assert.equal((await s.raw('POST', '/api/library/documents/preview', { ...file, dataBase64: '!!!' })).status, 400);
    assert.equal((await s.raw('POST', '/api/library/documents/preview', { ...file, path: 'C:/x' })).status, 400, 'no client path');
    assert.equal(existsSync(path.join(s.root, 'project_knowledge')), false, 'a preview or refusal stores nothing');
    const p = await s.ok('POST', '/api/library/documents/preview', file);
    assert.equal(p.storable, true);
    assert.equal('content' in p, false);
    assert.equal((await s.raw('POST', '/api/library/documents', { expectedRevision: 0, ...file, expectedPreviewSha256: 'a'.repeat(64) })).status, 409, 'must match the reviewed preview');
    const saved = await s.raw('POST', '/api/library/documents', { expectedRevision: 0, ...file, expectedPreviewSha256: p.previewSha256 });
    assert.equal(saved.status, 201);
    assert.deepEqual(readFileSync(path.join(lib(s), 'documents', 'Boundary notes.txt')), bytes);
  });

  it('suite lookups are read-only, take numeric IDs only and never accept a destination from the client', async () => {
    const s = await start({ env: { ADO_PLAN_ID: '500' } });
    seedSuite(s.fake);
    assert.equal((await s.raw('POST', '/api/library/suites/discover', { planId: 500, suite: SUITE }, { csrf: false })).status, 403);
    assert.equal((await s.raw('POST', '/api/library/suites/discover', { planId: 500, suite: SUITE, organization: 'OtherOrg' })).status, 400);
    const before = s.fake.requests.length;
    const url = await s.raw('POST', '/api/library/suites/discover', { planId: 500, suite: 'https://dev.azure.com/ExampleOrg/ExampleProject/_testPlans/define?planId=500&suiteId=503' });
    assert.equal(url.status, 400);
    assert.equal(s.fake.requests.length, before, 'a pasted URL is never fetched');
    const p = await s.ok('POST', '/api/library/suites/retrieve', { planId: 500, suite: SUITE, caseIds: [CASE.clean] });
    assert.equal(p.storable, true);
    assert.equal('content' in p, false);
    const body = { expectedRevision: 0, planId: 500, suite: SUITE, caseIds: [CASE.clean], title: 'Research suite' };
    const stale = await s.raw('POST', '/api/library/suites', { ...body, expectedRetrievalSha256: 'a'.repeat(64) });
    assert.equal(stale.status, 409);
    assert.equal(existsSync(path.join(s.root, 'project_knowledge')), false, 'a changed preview stores nothing');
    const saved = await s.raw('POST', '/api/library/suites', { ...body, expectedRetrievalSha256: p.retrievalSha256 });
    assert.equal(saved.status, 201, saved.text);
    assert.equal(saved.json.entryId, 'SUITE-0001');
    assert.equal(s.fake.requests.every((r) => r.method === 'GET' || /\/_apis\/wit\/workitemsbatch/i.test(r.url) || r.method === 'POST'), true);
    assert.equal(s.fake.requests.filter((r) => r.method !== 'GET' && !/workitemsbatch|query/i.test(r.url)).length, 0, 'no Azure DevOps write');
  });

  it('an unsupported planned route does not exist: there is no run-only intake in this stage', async () => {
    const s = await start();
    for (const p of ['/api/library/run-only', '/api/stories/' + STORY + '/library']) assert.equal((await s.raw('POST', p, {})).status, 404, p);
  });
});

// ------------------------------------------------------------------------------------------ GateKeeper V2 run-only resources (durable, story-level)

describe('GateKeeper V2 run-only resource routes (durable, story-level)', () => {
  const base = `/api/stories/${STORY}/run-only-resources`;
  const treeOf = (dir: string): string[] => readdirSync(dir, { recursive: true }).map(String).sort();
  const pair = async () => ({ sub: await start({ actor: 'qa.author', env: { ADO_PLAN_ID: '500' } }) });
  const link = { type: 'link', key: 'style_guide', url: 'https://docs.example.com/style' };

  it('attaches resources to a story with the existing request checks, saves them durably and never touches the library', async () => {
    const { sub } = await pair();
    assert.equal((await sub.raw('POST', base, link, { csrf: false })).status, 403, 'CSRF is required');
    assert.equal((await sub.raw('POST', base, link, { auth: false })).status, 401);
    assert.equal((await sub.raw('POST', base, link, { origin: 'http://evil.example.com' })).status, 403);
    assert.equal((await sub.raw('POST', base, link, { project: 'other' })).status, 409, 'project scope');
    assert.equal((await sub.raw('POST', base, { ...link, path: 'C:/x' })).status, 400, 'strict body');
    assert.equal((await sub.raw('POST', base, { ...link, url: 'http://docs.example.com/x' })).status, 400);
    assert.equal((await sub.raw('POST', `/api/stories/..%2Fx/run-only-resources`, link)).status, 400, 'story ID validated');
    assert.equal((await sub.raw('GET', `/api/stories/abc/run-only-resources`)).status, 400, 'story ID validated');
    assert.equal(existsSync(path.join(sub.config.artifactRoot, String(STORY))), false, 'refused requests wrote nothing');

    const added = await sub.raw('POST', base, link);
    assert.equal(added.status, 201);
    assert.equal(added.json.id, 'TMP-0001');
    assert.match(added.json.notice, /survive a restart/);
    assert.doesNotMatch(added.json.notice, /two hours/);
    // V2 (owner decision 2026-12-12): available as soon as it is added; provenance and the audit record it.
    assert.deepEqual([added.json.resources[0].status, added.json.resources[0].reviewedBy], ['accepted', 'qa.author']);
    assert.equal(added.json.resources[0].submittedBy, 'qa.author');
    const audit = readFileSync(path.join(sub.config.artifactRoot, String(STORY), 'run-only-resources', 'audit.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(audit.length, 1);
    assert.equal(audit[0].action, 'add');
    assert.equal(audit[0].details.availableOnAdd, true);
    assert.match(audit[0].details.contentSha256, /^[0-9a-f]{64}$/);
    assert.ok(existsSync(path.join(sub.config.artifactRoot, String(STORY), 'run-only-resources', 'collection.json')));
    assert.equal(existsSync(path.join(sub.root, 'project_knowledge')), false, 'the permanent library is untouched');

    assert.equal((await sub.raw('POST', `${base}/TMP-0001/accept`, {}, { csrf: false })).status, 403);
    assert.equal((await sub.raw('POST', `${base}/TMP-0001/accept`, { x: 1 })).status, 400);
    assert.equal((await sub.raw('POST', `${base}/NOPE/accept`, {})).status, 400);
    assert.equal((await sub.raw('POST', `${base}/TMP-0001/accept`, {}, { auth: false })).status, 401);
    assert.equal((await sub.raw('DELETE', `${base}/TMP-0001`, undefined, { csrf: false })).status, 403, 'deleting needs CSRF too');
    assert.equal((await sub.raw('DELETE', `${base}/TMP-0001`, undefined, { auth: false })).status, 401);
    assert.equal((await sub.ok('GET', base)).resources[0].status, 'accepted');
  });

  it('resources are available once added; any authenticated user can retire, revise and delete; resources survive a restart and other stories never see them', async () => {
    const { sub } = await pair();
    await sub.ok('POST', base, link);
    await sub.ok('POST', base, { type: 'instruction', title: 'Boundaries', body: 'Prefer synthetic widgets.' });
    assert.equal((await sub.raw('POST', `${base}/TMP-0001/explode`, {})).status, 404);
    assert.equal((await sub.raw('POST', `${base}/TMP-0002/accept`, {})).status, 409, 'nothing is left to review');

    const revised = await sub.ok('POST', `${base}/TMP-0001/revise`, { ...link, url: 'https://docs.example.com/style-v2' });
    assert.equal(revised.revision, 2);
    assert.deepEqual([revised.resources[0].status, revised.resources[0].revision, revised.resources[0].reviewedBy], ['accepted', 2, 'qa.author'], 'a new revision is available at once and recorded');

    const restarted = await start({ root: sub.root, actor: 'someone.else' });
    const after = await restarted.ok('GET', base);
    assert.deepEqual(after.resources.map((r: Json) => [r.id, r.status, r.revision, r.reviewedBy]), [['TMP-0001', 'accepted', 2, 'qa.author'], ['TMP-0002', 'accepted', 1, 'qa.author']]);
    assert.equal((await restarted.ok('GET', `/api/stories/${STORY + 1}/run-only-resources`)).resources.length, 0, 'another story');
    assert.equal((await restarted.ok('POST', `${base}/TMP-0001/retire`, {})).resources[0].status, 'retired');
    assert.equal((await restarted.raw('POST', `${base}/TMP-0001/retire`, {})).status, 409);
    const deleted = await restarted.ok('DELETE', `${base}/TMP-0002`);
    assert.deepEqual(deleted.resources.map((r: Json) => r.id), ['TMP-0001']);
    assert.equal((await restarted.raw('DELETE', `${base}/TMP-0002`)).status, 409);
  });

  it('keeps the uploaded original on disk, never echoes it, and still has it after a restart', async () => {
    const { sub } = await pair();
    const bytes = Buffer.from('Synthetic boundary notes.\n');
    const file = { name: 'Boundary notes.txt', dataBase64: bytes.toString('base64') };
    const p = await sub.ok('POST', '/api/library/documents/preview', file);
    assert.equal((await sub.raw('POST', base, { type: 'document', ...file, name: '../evil.txt', expectedPreviewSha256: p.previewSha256 })).status, 422);
    assert.equal((await sub.raw('POST', base, { type: 'document', ...file, expectedPreviewSha256: 'a'.repeat(64) })).status, 409);
    const added = await sub.raw('POST', base, { type: 'document', ...file, expectedPreviewSha256: p.previewSha256 });
    assert.equal(added.status, 201);
    assert.equal(added.text.includes(file.dataBase64), false, 'the file is not echoed');
    const originals = path.join(sub.config.artifactRoot, String(STORY), 'run-only-resources', 'originals');
    const [name] = readdirSync(originals);
    assert.equal(readFileSync(path.join(originals, name)).equals(bytes), true, 'the original is stored byte for byte');
    assert.equal(added.text.includes(originals), false, 'no server path in the response');
    const restarted = await start({ root: sub.root, actor: 'qa.author' });
    assert.equal((await restarted.ok('GET', base)).resources.length, 1);
  });

  it('attaches a retrieved suite from the previewed content only, read-only', async () => {
    const { sub } = await pair();
    seedSuite(sub.fake);
    const p = await sub.ok('POST', '/api/library/suites/retrieve', { planId: 500, suite: SUITE, caseIds: [CASE.clean] });
    const body = { type: 'ado-suite', planId: 500, suite: SUITE, caseIds: [CASE.clean], title: 'Research suite' };
    assert.equal((await sub.raw('POST', base, { ...body, expectedRetrievalSha256: 'a'.repeat(64) })).status, 409, 'must match the reviewed preview');
    assert.equal((await sub.raw('POST', base, { ...body, expectedRetrievalSha256: p.retrievalSha256, content: {} })).status, 400, 'content is never taken from the body');
    const saved = await sub.raw('POST', base, { ...body, expectedRetrievalSha256: p.retrievalSha256 });
    assert.equal(saved.status, 201, saved.text);
    assert.equal(sub.fake.requests.filter((r) => r.method !== 'GET' && !/workitemsbatch|query/i.test(r.url)).length, 0, 'no Azure DevOps write');
    assert.equal(existsSync(path.join(sub.root, 'project_knowledge')), false);
  });
});

// ------------------------------------------------------------------------------------------ GateKeeper V2 resources in runs (Stage 3)

describe('GateKeeper V2 reference resources in jobs (Stage 3)', () => {
  const staging = `/api/stories/${STORY}/run-only-resources`;
  const lib = (s: S) => path.join(s.root, 'project_knowledge', s.config.project.id);
  const snapshotOf = (s: S, runId: string) => {
    const manifest = JSON.parse(readFileSync(path.join(s.config.artifactRoot, String(STORY), runId, 'manifest.json'), 'utf8'));
    return { manifest, snapshot: JSON.parse(readFileSync(path.join(s.config.artifactRoot, String(STORY), runId, 'resources-snapshot.json'), 'utf8')) };
  };
  async function addAccepted(s: S) {
    const a = await s.ok('POST', '/api/library/instructions', { expectedRevision: 0, title: 'Boundaries', body: 'Prefer synthetic widgets for boundary values.' });
    const l = a.entries.find((e: Json) => e.entryId === 'INS-0001');
    await s.ok('POST', '/api/library/INS-0001/accept', { expectedRevision: a.revision, expectedEntryRevision: 1, expectedEntryHash: l.entryHash });
  }

  it('an explicit job option gives a run the accepted library and run-only resources; without it the run is unchanged', async () => {
    const r = scripted(outcome(validAnalysis(), { ado: true }), outcome(validAnalysis(), { ado: true }), outcome(validAnalysis(), { ado: true }));
    const s = await start({ run: r.run, actor: 'qa.author' });
    await addAccepted(s);
    const t = await s.ok('POST', staging, { type: 'instruction', title: 'Temp note', body: 'Use the temporary synthetic note.' });
    assert.equal(t.resources[0].status, 'accepted');
    const libraryBefore = readdirSync(lib(s), { recursive: true }).map(String).sort();

    assert.equal((await s.raw('POST', '/api/jobs/analyze', { input: String(STORY), resources: { library: 'yes' } })).status, 400);
    assert.equal((await s.raw('POST', '/api/jobs/analyze', { input: String(STORY), resources: { everything: true } })).status, 400, 'strict');
    assert.equal((await s.raw('POST', '/api/jobs/analyze', { input: String(STORY), resources: { library: true } }, { csrf: false })).status, 403);

    const plain = await s.waitJob((await s.ok('POST', '/api/jobs/analyze', { input: String(STORY) })).jobId);
    assert.ok(plain.runId);
    assert.equal(r.requests[0].prompt.includes('SUPPLEMENTARY_RESOURCES'), false, 'no option, no resources');
    assert.equal(existsSync(path.join(s.config.artifactRoot, String(STORY), plain.runId, 'resources-snapshot.json')), false);
    assert.equal((await s.ok('GET', staging)).resources.length, 1, 'the resource waits for a run that asks for it');

    const done = await s.waitJob((await s.ok('POST', '/api/jobs/analyze', { input: String(STORY), resources: { library: true, runOnly: true } })).jobId);
    assert.equal(done.state === 'failed', false, JSON.stringify(done));
    const prompt = r.requests[1].prompt;
    assert.match(prompt, /SUPPLEMENTARY_RESOURCES/);
    assert.match(prompt, /Prefer synthetic widgets/);
    assert.match(prompt, /Use the temporary synthetic note/);
    const { manifest, snapshot } = snapshotOf(s, done.runId);
    assert.equal(manifest.supplementaryResources.schemaVersion, '1.1');
    assert.deepEqual(manifest.supplementaryResources.scopes, { library: 1, runOnly: 1 });
    assert.deepEqual(snapshot.resources.map((x: Json) => [x.resourceId, x.scope]), [['INS-0001', 'library'], ['TMP-0001', 'run-only']]);
    assert.equal((await s.ok('GET', staging)).resources[0].status, 'accepted', 'the run did not consume the resource');
    const second = await s.waitJob((await s.ok('POST', '/api/jobs/analyze', { input: String(STORY), resources: { runOnly: true } })).jobId);
    assert.equal(second.state === 'failed', false, JSON.stringify(second));
    assert.notEqual(second.runId, done.runId);
    assert.deepEqual(snapshotOf(s, second.runId).snapshot.resources.map((x: Json) => x.resourceId), ['TMP-0001'], 'a later run reuses the same resource');
    assert.deepEqual(snapshotOf(s, done.runId).snapshot.resources.map((x: Json) => x.resourceId), ['INS-0001', 'TMP-0001'], 'the earlier snapshot is unchanged');
    assert.deepEqual(readdirSync(lib(s), { recursive: true }).map(String).sort(), libraryBefore, 'the permanent library is untouched');
    // An analysis-only run is not a pipeline run: Review and the run views do not show it.
    assert.equal((await s.raw('GET', `/api/stories/${STORY}/runs/${done.runId}/resources`)).status, 404);
  });

  it('a failed run leaves the run-only resources exactly as they were, and the next run still receives them', async () => {
    const r = scripted(outcome(validAnalysis(), { ado: true }));
    const s = await start({ run: r.run, actor: 'qa.author' });
    const t = await s.ok('POST', staging, { type: 'instruction', title: 'Keep me', body: 'Keep this synthetic rule.' });
    assert.equal(t.resources[0].status, 'accepted');
    const dir = path.join(s.config.artifactRoot, String(STORY), 'run-only-resources');
    const hashes = () => readdirSync(dir, { recursive: true }).map(String).sort().map((f) => { try { return `${f}:${readFileSync(path.join(dir, f), 'utf8').length}`; } catch { return f; } });
    const before = hashes();
    // The first job consumes the only scripted session; the second has none and fails.
    const ok = await s.waitJob((await s.ok('POST', '/api/jobs/analyze', { input: String(STORY), resources: { runOnly: true } })).jobId);
    assert.equal(ok.state === 'failed', false, JSON.stringify(ok));
    const failed = await s.waitJob((await s.ok('POST', '/api/jobs/analyze', { input: String(STORY), resources: { runOnly: true } })).jobId);
    assert.equal(failed.state, 'failed');
    assert.deepEqual(hashes(), before, 'neither the successful nor the failed run changed the store');
    assert.deepEqual((await s.ok('GET', staging)).resources.map((x: Json) => [x.id, x.status]), [[t.id, 'accepted']]);
  });

  it('V2 Wiki links: preview and save one page of the configured project read-only; a run uses only the resources selected for it', async () => {
    const r = scripted(outcome(validAnalysis(), { ado: true }));
    const s = await start({ run: r.run, actor: 'qa.author' });
    const pages = seedWiki(s.fake);
    const url = `https://dev.azure.com/ExampleOrg/ExampleProject/_wiki/wikis/${SYNTHETIC_WIKI.name}/12/Widget-catalogue`;
    const preview = `${staging}/wiki/preview`;
    assert.equal((await s.raw('POST', preview, { url }, { csrf: false })).status, 403);
    assert.equal((await s.raw('POST', preview, { url, wiki: 'x' })).status, 400, 'strict body: the link only');
    const before = s.fake.requests.length;
    assert.equal((await s.raw('POST', preview, { url: 'https://docs.example.com/page' })).status, 400, 'not an Azure DevOps Wiki link');
    const other = await s.raw('POST', preview, { url: url.replace('ExampleProject/_wiki', 'OtherProject/_wiki') });
    assert.equal(other.json.code, 'document-outside-project');
    assert.equal(s.fake.requests.length, before, 'refused links cause no request at all');
    const p = await s.ok('POST', preview, { url });
    assert.equal(p.storable, true);
    assert.equal(p.content, undefined, 'the preview carries no storable content');
    assert.match(p.text, /synthetic widget catalogue/);
    const added = await s.ok('POST', staging, { type: 'wiki', url, expectedPreviewSha256: p.previewSha256 });
    const wiki = added.resources.find((x: Json) => x.type === 'wiki');
    assert.equal(wiki.status, 'accepted', 'usable once added');
    assert.equal(wiki.detail.pageId, 12);
    assert.equal(wiki.detail.url, url);
    pages[0].content += 'Edited after the preview.\n';
    const changed = await s.raw('POST', staging, { type: 'wiki', url, expectedPreviewSha256: p.previewSha256 });
    assert.equal(changed.status, 409, 'content that differs from the reviewed preview is never stored');
    assert.equal(changed.json.code, 'document-changed');
    pages[0].content = pages[0].content.replace('Edited after the preview.\n', '');

    const ins = await s.ok('POST', staging, { type: 'instruction', title: 'Not chosen', body: 'An accepted instruction nobody selected.' });
    assert.equal((await s.raw('POST', '/api/jobs/analyze', { input: String(STORY), resources: { runOnly: ['../x'] } })).status, 400, 'selected IDs are validated');
    const done = await s.waitJob((await s.ok('POST', '/api/jobs/analyze', { input: String(STORY), resources: { runOnly: [wiki.id] } })).jobId);
    assert.equal(done.state === 'failed', false, JSON.stringify(done));
    assert.match(r.requests[0].prompt, /Azure DevOps Wiki ExampleProject\.wiki page \/Guides\/Widget catalogue/);
    assert.equal(r.requests[0].prompt.includes('nobody selected'), false, 'an unselected resource reaches no session');
    assert.deepEqual(snapshotOf(s, done.runId).snapshot.resources.map((x: Json) => x.resourceId), [wiki.id]);
  });

  it('run-only resources need no run to exist yet and use the same checks and isolation', async () => {
    const s = await start({ actor: 'qa.author' });
    assert.equal((await s.raw('POST', staging, { type: 'link', key: 'style_guide', url: 'https://docs.example.com/style' }, { csrf: false })).status, 403);
    assert.equal((await s.raw('POST', staging, { type: 'link', key: 'style_guide', url: 'http://docs.example.com/style' })).status, 400);
    assert.equal((await s.raw('GET', '/api/stories/abc/run-only-resources')).status, 400);
    const added = await s.ok('POST', staging, { type: 'link', key: 'style_guide', url: 'https://docs.example.com/style' });
    assert.equal(added.id, 'TMP-0001');
    assert.match(added.notice, /survive a restart/);
    assert.equal((await s.ok('GET', `/api/stories/${STORY + 1}/run-only-resources`)).resources.length, 0, 'another story');
    assert.equal(existsSync(path.join(s.root, 'project_knowledge')), false);
  });

  it('a resource set that exceeds the limits fails the job with an explanation and creates no run', async () => {
    const s = await start({ actor: 'qa.author' });
    for (let i = 0; i < 7; i += 1) {
      const rv = (await s.ok('GET', '/api/library')).revision;
      const a = await s.ok('POST', '/api/library/instructions', { expectedRevision: rv, title: `Long ${i}`, body: `${'A'.repeat(7000)} ${i}` });
      const id = a.entryId as string;
      const e = a.entries.find((x: Json) => x.entryId === id);
      await s.ok('POST', `/api/library/${id}/accept`, { expectedRevision: a.revision, expectedEntryRevision: 1, expectedEntryHash: e.entryHash });
    }
    const done = await s.waitJob((await s.ok('POST', '/api/jobs/analyze', { input: String(STORY), resources: { library: true } })).jobId);
    assert.equal(done.state, 'failed');
    assert.match(JSON.stringify(done), /exceed the limits/);
    assert.equal(existsSync(path.join(s.config.artifactRoot, String(STORY))), false, 'no run was created');
  });
});

// ------------------------------------------------------------------------------------------ Review redesign (Stage R1)

/** A design whose first two cases need an existing VCC ID, a login ID and (the first) a password. */
const needsData = (): Json => {
  const d = validDesign() as Json;
  const td = (name: string, description: string, value: string | null, sensitive: boolean) => ({ name, description, value, source: 'placeholder', sensitive });
  d.testCases[0].testData = [td('Existing VCC ID', 'An existing VCC record', null, false), td('Login ID', 'The sign-in account', '<login id>', true), td('Login password', 'The sign-in password', '<password>', true)];
  d.testCases[1].testData = [td('Existing VCC ID', 'An existing VCC record', null, false), td('Login ID', 'The sign-in account', '<login id>', true)];
  return d;
};

describe('Review routes: gaps and required test data of one completed run', () => {
  const base = `/api/stories/${STORY}/runs/${RUN_A}/review`;

  it('lists eligible stories and shows a run\'s gaps, case indicators and test data, classifying the gaps once on the first open', async () => {
    const s = await start();
    writeRun(s.config, RUN_A, { review: validReview([majorFinding]) });
    writeRun(s.config, RUN_B, { review: null });
    const stories = await s.ok('GET', '/api/review/stories');
    assert.deepEqual(stories.stories.map((x: Json) => [x.storyId, x.runs.map((r: Json) => r.runId)]), [[STORY, [RUN_A]]]);
    const v = await s.ok('GET', base);
    assert.deepEqual(v.gaps.map((g: Json) => g.gapId), ['GAP-U-01', 'GAP-A-01', 'GAP-D-01', 'GAP-F-01', 'GAP-F-02']);
    assert.equal(v.gapsRevision, 1, 'the first open stores the classification');
    assert.ok(v.gaps.every((g: Json) => g.testData === 0 && Array.isArray(g.testDataIds)), 'none of these gaps is resolved by test data');
    assert.ok(v.cases.every((c: Json) => c.dataReadiness === 'none'), 'these cases need no execution-blocking data');
    assert.deepEqual(v.testData, []);
    assert.equal(v.coverage.available, true);
    assert.ok(v.coverage.rows.some((r: Json) => r.requirementId === 'REQ-002' && r.pendingGapIds.includes('GAP-F-02')));
    const reviewDir = path.join(s.config.artifactRoot, String(STORY), RUN_A, 'review');
    assert.deepEqual(readdirSync(reviewDir).sort(), ['approved.json', 'audit.jsonl', 'gaps.json'], 'the first open creates the classification, its audit entry and the decisions file');
    const decisions = JSON.parse(readFileSync(path.join(reviewDir, 'approved.json'), 'utf8'));
    assert.ok(decisions.cases.length > 0 && decisions.cases.every((c: Json) => c.status === 'pending'), 'every case is pending before any decision');
    const stored = readFileSync(path.join(reviewDir, 'gaps.json'), 'utf8');
    assert.equal((await s.ok('GET', base)).gapsRevision, 1);
    assert.equal(readFileSync(path.join(reviewDir, 'gaps.json'), 'utf8'), stored, 'opening again does not analyse or write again');
    assert.equal((await s.raw('GET', `/api/stories/${STORY}/runs/${RUN_B}/review`)).status, 404, 'a failed run cannot be reviewed');
    assert.equal((await s.raw('GET', `/api/stories/${STORY}/runs/20260109T000000Z-ffffff/review`)).status >= 400, true);
  });

  it('answers, resolves and reopens a gap and supplies test data, with strict bodies and revision checks', async () => {
    const s = await start();
    writeRun(s.config, RUN_A, { design: needsData(), review: validReview([majorFinding]) });
    let v = await s.ok('POST', `${base}/gaps/GAP-U-01/answer`, { expectedRevision: 0, answer: 'The empty state says "No items".' });
    assert.equal(v.gaps.find((g: Json) => g.gapId === 'GAP-U-01').status, 'answered');
    assert.equal(v.gaps.find((g: Json) => g.gapId === 'GAP-U-01').answer.by, ACTOR);
    v = await s.ok('POST', `${base}/gaps/GAP-U-01/resolve`, { expectedRevision: 1, note: 'Accepted.' });
    assert.equal(v.gaps.find((g: Json) => g.gapId === 'GAP-U-01').status, 'resolved');
    v = await s.ok('POST', `${base}/gaps/GAP-U-01/reopen`, { expectedRevision: 2, reason: 'Needs another look.' });
    assert.equal(v.gaps.find((g: Json) => g.gapId === 'GAP-U-01').status, 'reopened');
    v = await s.ok('POST', `${base}/test-data/TD-001`, { expectedRevision: 3, value: 'VCC-4711', applyToAll: true });
    assert.equal(v.testData.find((d: Json) => d.dataId === 'TD-001').valueState, 'supplied');
    assert.equal(v.testData.find((d: Json) => d.dataId === 'TD-001').value, 'VCC-4711');
    const stale = await s.raw('POST', `${base}/gaps/GAP-U-01/answer`, { expectedRevision: 0, answer: 'Late.' });
    assert.equal(stale.status, 409);
    assert.equal(stale.json.code, 'stale');
    assert.equal((await s.raw('POST', `${base}/gaps/GAP-F-02/resolve`, { expectedRevision: 3 })).status, 409, 'a finding is resolved with the test cases');
    for (const [p, b] of [[`${base}/gaps/GAP-U-01/answer`, { expectedRevision: 3, answer: 'x', extra: 1 }], [`${base}/gaps/GAP-U-01/answer`, { expectedRevision: 3 }], [`${base}/gaps/GAP-U-01/resolve`, { expectedRevision: -1 }], [`${base}/test-data/TD-001`, { expectedRevision: 1, status: 'finished' }]] as const) {
      assert.equal((await s.raw('POST', p, b)).status, 400, p);
    }
    assert.equal((await s.raw('POST', `${base}/gaps/NOT-A-GAP/answer`, { expectedRevision: 3, answer: 'x' })).status, 400);
    assert.equal((await s.raw('POST', `${base}/gaps/GAP-U-77/answer`, { expectedRevision: 3, answer: 'x' })).status, 404);
    assert.equal((await s.raw('POST', `${base}/test-data/TD-077`, { expectedRevision: 4, value: 'x1', applyToAll: true })).status, 404);
    const audit = await s.ok('GET', `${base}/audit`);
    assert.equal(audit.chainValid, true);
    assert.equal(audit.entries.length, 4);
  });

  it('keeps the existing protections: session, CSRF, Origin and Host', async () => {
    const s = await start();
    writeRun(s.config, RUN_A);
    assert.equal((await s.raw('GET', base, undefined, { auth: false })).status, 401);
    assert.equal((await s.raw('POST', `${base}/gaps/GAP-U-01/answer`, { expectedRevision: 0, answer: 'x' }, { csrf: false })).status, 403);
    assert.equal((await s.raw('POST', `${base}/gaps/GAP-U-01/answer`, { expectedRevision: 0, answer: 'x' }, { origin: 'http://attacker.example' })).status, 403);
    assert.equal((await s.raw('GET', base, undefined, { host: `attacker.example:${s.port}` })).status, 421);
    assert.equal((await s.raw('GET', '/api/review/stories', undefined, { auth: false })).status, 401);
    assert.equal(existsSync(path.join(s.config.artifactRoot, String(STORY), RUN_A, 'review')), false, 'refused requests wrote nothing');
  });

  it('never uses a secret in an answer and never echoes it', async () => {
    const s = await start();
    writeRun(s.config, RUN_A);
    const r = await s.raw('POST', `${base}/gaps/GAP-U-01/answer`, { expectedRevision: 0, answer: 'password: hunter2hunter2' });
    assert.equal(r.status, 400);
    assert.ok(!r.text.includes('hunter2'));
  });

  // ---- Stage R6: integration with Execute, write scope and route security

  /** Every file under a directory with its content hash, to prove what a Review action did and did not write. */
  const tree = (dir: string): Record<string, string> => {
    const out: Record<string, string> = {};
    const walk = (d: string): void => {
      if (!existsSync(d)) return;
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p); else out[path.relative(dir, p)] = createHash('sha256').update(readFileSync(p)).digest('hex');
      }
    };
    walk(dir);
    return out;
  };

  it('Review activity never changes what Execute may use: only approved cases are eligible', async () => {
    const s = await start();
    let v = await workspace(s, RUN_A, { design: needsData(), review: validReview([majorFinding]) });
    const run = `/api/stories/${STORY}/runs/${RUN_A}`;
    const before = (await s.ok('GET', `${run}/executions`)).context.eligible;
    assert.deepEqual(before, []);
    // Gap answers, resolution and supplied test data are Review records; none of them approves anything.
    let rv = await s.ok('POST', `${base}/gaps/GAP-U-01/answer`, { expectedRevision: 0, answer: 'The empty state says "No items".' });
    rv = await s.ok('POST', `${base}/gaps/GAP-U-01/resolve`, { expectedRevision: rv.gapsRevision });
    rv = await s.ok('POST', `${base}/test-data/TD-001`, { expectedRevision: rv.gapsRevision, value: 'VCC-4711', applyToAll: true });
    rv = await s.ok('POST', `${base}/test-data/TD-003`, { expectedRevision: rv.gapsRevision, value: 'Pa55w0rd!', applyToAll: true });
    assert.deepEqual((await s.ok('GET', `${run}/executions`)).context.eligible, [], 'supplying data approves nothing');
    assert.equal(JSON.stringify(await s.ok('GET', base)).includes('Pa55w0rd'), false, 'a secret is never returned');
    // Only an approval makes a case eligible, whatever its indicator shows.
    const c = caseOf(v, 'TC-001');
    await s.ok('POST', `${run}/workspace/cases/TC-001/approve`, { expectedRevision: v.workspace.revision, expectedCaseRevision: c.revision, expectedContentHash: c.contentHash });
    const eligible = (await s.ok('GET', `${run}/executions`)).context.eligible.map((e: Json) => e.localCaseId);
    assert.deepEqual(eligible, ['TC-001']);
    // Reopening a gap afterwards does not withdraw the approval either.
    await s.ok('POST', `${base}/gaps/GAP-U-01/reopen`, { expectedRevision: (await s.ok('GET', base)).gapsRevision, reason: 'Needs another look.' });
    assert.deepEqual((await s.ok('GET', `${run}/executions`)).context.eligible.map((e: Json) => e.localCaseId), ['TC-001']);
  });

  it('Review writes only inside its own review folder and leaves every Generate output unchanged', async () => {
    const s = await start();
    writeRun(s.config, RUN_A, { design: needsData(), review: validReview([majorFinding]) });
    const storyDir = path.join(s.config.artifactRoot, String(STORY));
    const runDir = path.join(storyDir, RUN_A);
    const before = tree(storyDir);
    const opened = await s.ok('GET', base);
    const afterOpen = tree(storyDir);
    await s.ok('GET', `${base}/audit`);
    assert.deepEqual(tree(storyDir), afterOpen, 'reading the audit writes nothing');
    let rv = await s.ok('POST', `${base}/gaps/GAP-U-01/answer`, { expectedRevision: opened.gapsRevision, answer: 'An answer.' });
    rv = await s.ok('POST', `${base}/test-data/TD-001`, { expectedRevision: rv.gapsRevision, value: 'VCC-4711', applyToAll: true });
    const after = tree(storyDir);
    const changed = Object.keys(after).filter((k) => k in before && before[k] !== after[k]);
    const added = Object.keys(after).filter((k) => !(k in before));
    assert.deepEqual(changed, [], `no existing file changed: ${changed.join(', ')}`);
    assert.ok(added.length > 0 && added.every((k) => k.startsWith(path.join(RUN_A, 'review') + path.sep)), `only review files were added: ${added.join(', ')}`);
    assert.equal(Object.keys(before).every((k) => k in after), true, 'nothing was removed');
    assert.equal(existsSync(path.join(runDir, 'review')), true);
  });

  it('refuses odd identifiers before any work and never echoes or stores a secret-like value', async () => {
    const s = await start();
    writeRun(s.config, RUN_A, { review: validReview([majorFinding]) });
    const runPath = `/api/stories/${STORY}/runs/${RUN_A}/review`;
    for (const p of [
      `/api/stories/abc/runs/${RUN_A}/review`,
      `/api/stories/${STORY}/runs/not-a-run/review`,
      `/api/stories/${STORY}/runs/..%2F..%2Fx/review`,
      `${runPath}/gaps/..%2Fx/answer`,
      `${runPath}/gaps/GAP-U-1/answer`,
      `${runPath}/gaps/gap-u-01/answer`,
      `${runPath}/test-data/..%2Fx`,
      `${runPath}/test-data/TD-1`,
    ]) {
      const r = await s.raw('POST', p, { expectedRevision: 0, answer: 'x', status: 'unknown' });
      assert.ok(r.status === 400 || r.status === 404, `${p} -> ${r.status}`);
    }
    const secret = 'Bearer abcdefghijklmnopqrstuvwxyz0123456789';
    for (const body of [{ expectedRevision: 0, answer: secret }, { expectedRevision: 0, answer: 'contact someone@example.com for it' }]) {
      const r = await s.raw('POST', `${runPath}/gaps/GAP-U-01/answer`, body);
      assert.equal(r.status, 400);
      assert.ok(!r.text.includes('abcdefghijklmnop') && !r.text.includes('someone@example.com'));
    }
    const dir = path.join(s.config.artifactRoot, String(STORY), RUN_A, 'review');
    const stored = existsSync(dir) ? Object.keys(tree(dir)).map((k) => readFileSync(path.join(dir, k), 'utf8')).join('\n') : '';
    assert.ok(!stored.includes('abcdefghijklmnop') && !stored.includes('someone@example.com'), 'refused values are never stored');
  });

  it('accepts credentials as test data, keeps them out of every response, file and audit entry, and refuses bad bodies', async () => {
    const s = await start();
    writeRun(s.config, RUN_A, { design: needsData() });
    const runPath = `/api/stories/${STORY}/runs/${RUN_A}/review`;
    const password = 'Pa55 w0rd#secret-token-0123456789';
    const ok = await s.raw('POST', `${runPath}/test-data/TD-003`, { expectedRevision: 0, value: password, applyToAll: true });
    assert.equal(ok.status, 200);
    assert.ok(!ok.text.includes('Pa55 w0rd') && !ok.text.includes('secret-token'), 'the response never contains the secret');
    const login = await s.ok('POST', `${runPath}/test-data/TD-002`, { expectedRevision: 1, value: 'qa.user01', applyToAll: false, caseIds: ['TC-001'] });
    assert.equal(login.testData.find((d: Json) => d.dataId === 'TD-002').value, 'qa.user01');
    assert.deepEqual(login.testData.find((d: Json) => d.dataId === 'TD-002').appliesTo, ['TC-001']);
    assert.ok(!(await s.raw('GET', runPath)).text.includes('Pa55 w0rd'));
    assert.ok(!(await s.raw('GET', `${runPath}/audit`)).text.includes('Pa55 w0rd'));
    const dir = path.join(s.config.artifactRoot, String(STORY), RUN_A, 'review');
    const stored = Object.keys(tree(dir)).map((k) => readFileSync(path.join(dir, k), 'utf8')).join('\n');
    assert.ok(!stored.includes('Pa55') && !stored.includes('qa.user01'), 'values are encrypted at rest');
    for (const body of [{ expectedRevision: 2, value: 'x1', applyToAll: true, extra: 1 }, { expectedRevision: 2, value: 'x1' }, { expectedRevision: 2, value: 5, applyToAll: true }, { expectedRevision: 2, value: 'x1', applyToAll: false, caseIds: ['../x'] }]) {
      const r = await s.raw('POST', `${runPath}/test-data/TD-001`, body);
      assert.equal(r.status, 400, JSON.stringify(body));
    }
    assert.equal((await s.raw('POST', `${runPath}/test-data/TD-001`, { expectedRevision: 2, value: 'x1', applyToAll: true }, { csrf: false })).status, 403);
    assert.equal((await s.raw('POST', `${runPath}/test-data/TD-001`, { expectedRevision: 2, value: 'x1', applyToAll: true }, { auth: false })).status, 401);
  });

  it('hides publication-only (duplicate) findings from Review and lets the case be approved, while the finding stays in the workspace', async () => {
    const s = await start();
    const duplicate = { ...majorFinding, findingId: 'RV-07', kind: 'duplicate', testCaseIds: ['TC-001'], description: 'The comparison with existing cases was not finished.' };
    let v = await workspace(s, RUN_A, { review: validReview([duplicate]) });
    const review = await s.ok('GET', base);
    assert.deepEqual(review.publicationOnlyFindingIds, ['RV-07']);
    assert.ok(v.workspace.findings.some((f: Json) => f.findingId === 'RV-07' && !f.resolution), 'the finding is still in the workspace data for Publish');
    assert.ok(v.blocking['TC-001'].includes('RV-07'), 'and still listed where publication reads it');
    assert.equal(v.evaluation.readiness['TC-001'].ready, true);
    const approved = await approveCase(s, v, 'TC-001');
    assert.equal(caseOf(approved, 'TC-001').state, 'Approved');
  });

  it('marks a gap that test data resolves with test-data 1, keeps it under its requirement, and never returns a secret', async () => {
    const s = await start();
    const finding = { findingId: 'RV-03', kind: 'non-observable', severity: 'minor', testCaseIds: ['TC-001', 'TC-002'], targetIds: [], existingTestCaseIds: [], sourceRefs: [], description: 'The existing VCC ID that TC-001 and TC-002 open has not been supplied.', correction: null };
    writeRun(s.config, RUN_A, { design: needsData(), review: validReview([finding]) });
    let v = await s.ok('GET', base);
    const g = v.gaps.find((x: Json) => x.gapId === 'GAP-F-03');
    assert.equal(g.testData, 1);
    assert.deepEqual(g.testDataIds, ['TD-001']);
    assert.deepEqual(v.testData.find((d: Json) => d.dataId === 'TD-001').relatedCaseIds, ['TC-001', 'TC-002']);
    const secret = 'Zx-Secret-Value-8841';
    v = await s.ok('POST', `${base}/test-data/TD-003`, { expectedRevision: v.gapsRevision, value: secret, applyToAll: true });
    v = await s.ok('POST', `${base}/gaps/GAP-U-01/answer`, { expectedRevision: v.gapsRevision, answer: 'Context for the agent.' });
    assert.equal(v.gaps.find((x: Json) => x.gapId === 'GAP-U-01').testData, 0);
    const audit = await s.ok('GET', `${base}/audit`);
    assert.ok(!JSON.stringify(v).includes(secret) && !JSON.stringify(audit).includes(secret));
    assert.ok(!readFileSync(path.join(s.config.artifactRoot, String(STORY), RUN_A, 'review', 'gaps.json'), 'utf8').includes(secret));
  });

  it('keeps runs apart: a review of one run never shows or changes another', async () => {
    const s = await start();
    writeRun(s.config, RUN_A, { review: validReview([majorFinding]) });
    writeRun(s.config, RUN_B, { review: validReview([majorFinding]) });
    const other = `/api/stories/${STORY}/runs/${RUN_B}/review`;
    await s.ok('POST', `${base}/gaps/GAP-U-01/answer`, { expectedRevision: 0, answer: 'Only for run A.' });
    const b = await s.ok('GET', other);
    assert.equal(b.gapsRevision, 1, 'run B is classified on its own first open');
    assert.equal(b.gaps.find((g: Json) => g.gapId === 'GAP-U-01').status, 'open');
    assert.ok(b.gaps.every((g: Json) => g.answer === null), 'no answer of run A appears in run B');
    assert.equal((await s.raw('GET', `/api/stories/${STORY + 1}/runs/${RUN_A}/review`)).status >= 400, true, 'another story');
  });
});

describe('Playwright Tests workflow routes (Execute, Stage E1)', () => {
  const base = `/api/stories/${STORY}/runs/${RUN_A}/execute`;

  it('shows cases and test data without values, and writes nothing (no execute folder, no review files)', async () => {
    const s = await start();
    writeRun(s.config, RUN_A, { design: needsData(), review: validReview([majorFinding]) });
    const runDir = path.join(s.config.artifactRoot, String(STORY), RUN_A);
    // The review's own first open stores the classification (revision 1); the value is then supplied through the existing review route.
    await s.ok('GET', `/api/stories/${STORY}/runs/${RUN_A}/review`);
    await s.ok('POST', `/api/stories/${STORY}/runs/${RUN_A}/review/test-data/TD-001`, { expectedRevision: 1, value: 'VCC-4711', applyToAll: true });
    const v = await s.ok('GET', base);
    assert.equal(v.storyId, STORY);
    assert.equal(v.runId, RUN_A);
    assert.equal(v.state, null, 'no plan has been started');
    assert.ok(v.cases.length > 0 && v.cases.every((c: Json) => ['approved', 'rejected', 'pending'].includes(c.decision) && typeof c.title === 'string'));
    assert.ok(v.testData.length > 0 && v.testData.every((d: Json) => typeof d.name === 'string' && Array.isArray(d.descriptions) && !('value' in d)));
    assert.ok(!JSON.stringify(v).includes('VCC-4711'), 'no supplied value is returned');
    assert.ok(!existsSync(path.join(runDir, 'execute')), 'a read creates no execute folder');
  });

  it('refuses an unknown, failed or malformed run and a story that does not own it', async () => {
    const s = await start();
    writeRun(s.config, RUN_A, {});
    writeRun(s.config, RUN_B, { review: null });
    assert.equal((await s.raw('GET', `/api/stories/${STORY}/runs/${RUN_B}/execute`)).status, 404, 'a failed run');
    assert.equal((await s.raw('GET', `/api/stories/${STORY}/runs/not-a-run/execute`)).status, 400);
    assert.equal((await s.raw('GET', `/api/stories/abc/runs/${RUN_A}/execute`)).status, 400);
    assert.equal((await s.raw('GET', `/api/stories/${STORY + 1}/runs/${RUN_A}/execute`)).status >= 400, true);
  });

  it('is read-only: no write method exists on the route, and a damaged state.json is refused unchanged', async () => {
    const s = await start();
    writeRun(s.config, RUN_A, {});
    assert.ok([404, 405].includes((await s.raw('POST', base, {})).status));
    assert.ok([404, 405].includes((await s.raw('PUT', base, {})).status));
    const file = path.join(s.config.artifactRoot, String(STORY), RUN_A, 'execute', 'state.json');
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, '{ broken');
    const r = await s.raw('GET', base);
    assert.equal(r.status, 409);
    assert.equal(readFileSync(file, 'utf8'), '{ broken');
  });
});

describe('Playwright Tests workflow routes (Execute, Stage E2): the planner job', () => {
  const base = `/api/stories/${STORY}/runs/${RUN_A}/execute`;
  const ORION = 'https://devtest.example.com/orion/queue';
  /** Browser test doubles for the planner: no Edge, no MCP server. `tabs` is the page the fake browser reports. */
  const engine = (o: { tabs?: () => string; sleepMs?: number; life?: { unlocked: number; locked: number; stopped: number } } = {}): EngineDeps => {
    const profile = mkdtempSync(path.join(os.tmpdir(), 'gk-pw-profile-'));
    const bcfg = loadEnvironmentBrowserConfig('devtest', { DEVTEST_ORION: ORION, DEVTEST_COMPASS: 'https://devtest.example.com/compass/ui/main', SSO_EMAIL: 'qa.automation@example.org', SSO_PASSWORD: 'Zq7!synthetic-pass-9', SSO_AUTO_SIGNIN: 'true', SM1_BROWSER_PROFILE_DIR: profile, SM1_BROWSER_AUTH_WAIT_MS: '30000' }, process.cwd(), TEST_ENVIRONMENTS);
    const life = o.life ?? { unlocked: 0, locked: 0, stopped: 0 };
    const client = {
      connect: async () => {}, close: async () => {}, listTools: async () => ['browser_navigate', 'browser_tabs', 'browser_snapshot'].map((name) => ({ name, description: name, inputSchema: { type: 'object' } })),
      callTool: async (name: string) => { const text = name === 'browser_tabs' ? (o.tabs?.() ?? `- 0: (current) [App](${ORION})`) : 'ok'; return { isError: false, content: [{ type: 'text', text }], text }; },
    } as unknown as McpHttpClient;
    return {
      edgeVersion: () => '158.0.0.0', browserConfig: () => bcfg, environmentPolicy: TEST_ENVIRONMENTS, sleep: () => new Promise((r) => setTimeout(r, o.sleepMs ?? 10)),
      lockProfile: () => { life.locked += 1; return () => { life.unlocked += 1; }; },
      startServer: async () => ({ url: 'http://127.0.0.1:1/mcp', port: 1, pid: 1, stderrTail: () => '', stop: async () => { life.stopped += 1; return 'killed' as const; } }),
      client: () => client,
    };
  };
  const plan = (ids: string[]) => ({
    schemaVersion: '1.0', storyId: STORY, generationRunId: RUN_A, environment: 'devtest', summary: 'Synthetic plan.', explorationNotes: [],
    cases: ids.map((id) => ({ localCaseId: id, application: 'orion', startingPoint: 'Orion landing page', preconditions: [], steps: [{ order: 1, action: 'Open the registry', expected: 'The registry is shown', sourceStep: 1, locatorHint: null }], dataNeeds: [], observations: [], risks: [], limitations: [] })),
  });
  const approved = async (s: S, ids = ['TC-001']) => { let v = await workspace(s, RUN_A, { design: needsData(), review: validReview([]) }); for (const id of ids) v = await approveCase(s, v, id); return v; };
  const planner = (ids: string[]) => async (req: ClaudeRunRequest): Promise<ClaudeRunOutcome> => {
    if (req.session?.stage !== 'PlaywrightPlanning') throw new Error(`unexpected session ${req.session?.stage}`);
    req.onProgress?.({ kind: 'tool', detail: 'mcp__playwright__browser_snapshot' });
    req.onProgress?.({ kind: 'tool', detail: 'mcp__playwright__browser_navigate' });
    return outcome(plan(ids));
  };

  it('plans as a job with real stage and tool progress, saves a draft revision and shows it, with no plan.md', async () => {
    const life = { unlocked: 0, locked: 0, stopped: 0 };
    const s = await start({ run: planner(['TC-001']), executionEngine: engine({ life }) });
    await approved(s);
    const before = await s.ok('GET', base);
    assert.equal(before.state, null);
    assert.deepEqual(before.environments.map((e: Json) => e.key), ['devtest', 'qastage']);
    const job = await s.ok('POST', `${base}/plan`, { environment: 'devtest' });
    assert.equal(job.kind, 'playwright-plan');
    assert.equal(job.state, 'queued');
    const done = await s.waitJob(job.jobId);
    assert.equal(done.state, 'completed', JSON.stringify(done));
    assert.deepEqual(done.result, { attemptId: 'P001', planRevision: 1, status: 'succeeded' });
    const stages = done.logs.map((l: Json) => /^Stage: Playwright plan (\d)\/6: /.exec(l.message)?.[1]).filter(Boolean);
    assert.deepEqual(stages, ['1', '2', '3', '3', '4', '5', '6'], 'the job reports the real backend steps');
    assert.ok(done.logs.some((l: Json) => /^Stage: Playwright test planning \(guarded read-only browser session\)$/.test(l.message)), 'and the session stage');
    assert.equal(done.logs.filter((l: Json) => /^tool call: mcp__playwright__browser_/.test(l.message)).length, 2, 'tool activity is the real tool-call events');
    assert.equal(done.session.stage, 'PlaywrightPlanning');
    const v = await s.ok('GET', base);
    assert.equal(v.state.status, 'draft');
    assert.equal(v.plan.revision, 1);
    assert.match(v.plan.markdown, /## Scenario 1: TC-001 /);
    assert.equal(v.attempts[0].status, 'succeeded');
    assert.deepEqual(v.revisions, [1]);
    const dir = path.join(s.config.artifactRoot, String(STORY), RUN_A, 'execute');
    assert.deepEqual(readdirSync(dir).sort(), ['audit.jsonl', 'planner', 'revisions', 'state.json']);
    assert.ok(!existsSync(path.join(dir, 'plan.md')));
    assert.deepEqual(life, { unlocked: 1, locked: 1, stopped: 1 });
    // the existing execution workflow and the run's other records are untouched
    assert.ok(!existsSync(path.join(s.config.artifactRoot, String(STORY), RUN_A, 'executions')));
    assert.ok(!JSON.stringify(done).match(/[A-Za-z]:\\\\Users/));
  });

  it('refuses requests it cannot honour before queuing a job, with strict bodies', async () => {
    const s = await start({ run: planner(['TC-001']), executionEngine: engine() });
    writeRun(s.config, RUN_A, { design: needsData(), review: validReview([]) });
    const noCases = await s.raw('POST', `${base}/plan`, { environment: 'devtest' });
    assert.equal(noCases.status, 409);
    assert.match(noCases.json.error, /no approved test cases/);
    await approved(s);
    assert.equal((await s.raw('POST', `${base}/plan`, { environment: 'production' })).status, 400);
    assert.equal((await s.raw('POST', `${base}/plan`, { environment: 'devtest', prompt: 'x' })).status, 400, 'no free-form field is accepted');
    assert.equal((await s.raw('POST', `${base}/plan`, { environment: 'devtest', url: 'https://example.org' })).status, 400);
    assert.equal((await s.raw('POST', `${base}/plan`, {})).status, 400);
    assert.equal((await s.raw('POST', `${base}/plan`, { environment: 'devtest' }, { csrf: false })).status, 403);
    assert.equal((await s.raw('POST', `${base}/plan`, { environment: 'devtest' }, { auth: false })).status, 401);
    assert.equal((await s.raw('POST', `/api/stories/${STORY}/runs/not-a-run/execute/plan`, { environment: 'devtest' })).status, 400);
    assert.equal((await s.ok('GET', '/api/jobs')).filter((j: Json) => j.kind === 'playwright-plan').length, 0, 'nothing was queued');
  });

  it('allows one planner job per story at a time and cancels one that is signing in automatically, releasing the browser', async () => {
    const life = { unlocked: 0, locked: 0, stopped: 0 };
    const s = await start({ run: planner(['TC-001']), executionEngine: engine({ life, sleepMs: 300, tabs: () => '- 0: (current) [Sign in](https://login.idp.example/authorize?state=x)' }) });
    await approved(s);
    const job = await s.ok('POST', `${base}/plan`, { environment: 'devtest' });
    const running = await s.waitJob(job.jobId, ['running']);
    for (let i = 0; i < 100 && !(await s.ok('GET', `/api/jobs/${job.jobId}`)).logs.some((l: Json) => /Playwright plan 3\/6: Checking sign-in/.test(l.message)); i += 1) await new Promise((r) => setTimeout(r, 20));
    const waiting = await s.ok('GET', `/api/jobs/${job.jobId}`);
    assert.ok(waiting.logs.some((l: Json) => /Playwright plan 3\/6: Checking sign-in/.test(l.message)), 'the job is at the sign-in step');
    assert.ok(!waiting.logs.some((l: Json) => /ACTION REQUIRED/.test(l.message)), 'no person is asked to sign in');
    assert.doesNotMatch(String(waiting.stage), /waiting for you/);
    const again = await s.raw('POST', `${base}/plan`, { environment: 'devtest' });
    assert.equal(again.status, 409);
    assert.equal(again.json.code, 'job-conflict');
    assert.equal(running.kind, 'playwright-plan');
    await s.ok('POST', `/api/jobs/${job.jobId}/cancel`, {});
    const done = await s.waitJob(job.jobId);
    assert.equal(done.state, 'cancelled', JSON.stringify(done));
    assert.deepEqual(life, { unlocked: 1, locked: 1, stopped: 1 }, 'the lock and the server were released');
    const v = await s.ok('GET', base);
    assert.deepEqual(v.revisions, []);
    assert.equal(v.attempts[0].status, 'cancelled');
  });

  it('a failed output is reported by the job and saves no revision; the read route never returns a value', async () => {
    const s = await start({ run: async () => outcome({ nonsense: true }), executionEngine: engine() });
    await approved(s);
    const done = await s.waitJob((await s.ok('POST', `${base}/plan`, { environment: 'devtest' })).jobId);
    assert.equal(done.state, 'failed');
    assert.match(done.error, /does not match the plan schema/);
    const v = await s.ok('GET', base);
    assert.equal(v.state.status, 'failed');
    assert.deepEqual(v.revisions, []);
    assert.equal(v.plan, null);
    assert.ok(v.testData.every((d: Json) => !('value' in d)));
  });
});

describe('Playwright Tests workflow routes (Execute, Stage E3): edit, approve, revoke', () => {
  const base = `/api/stories/${STORY}/runs/${RUN_A}/execute`;
  const ORION = 'https://devtest.example.com/orion/queue';
  const engine = (): EngineDeps => {
    const profile = mkdtempSync(path.join(os.tmpdir(), 'gk-pw-profile-'));
    const bcfg = loadEnvironmentBrowserConfig('devtest', { DEVTEST_ORION: ORION, DEVTEST_COMPASS: 'https://devtest.example.com/compass/ui/main', SSO_EMAIL: 'qa.automation@example.org', SSO_PASSWORD: 'Zq7!synthetic-pass-9', SSO_AUTO_SIGNIN: 'true', SM1_BROWSER_PROFILE_DIR: profile, SM1_BROWSER_AUTH_WAIT_MS: '30000' }, process.cwd(), TEST_ENVIRONMENTS);
    const client = {
      connect: async () => {}, close: async () => {}, listTools: async () => ['browser_navigate', 'browser_tabs', 'browser_snapshot'].map((name) => ({ name, description: name, inputSchema: { type: 'object' } })),
      callTool: async (name: string) => { const text = name === 'browser_tabs' ? `- 0: (current) [App](${ORION})` : 'ok'; return { isError: false, content: [{ type: 'text', text }], text }; },
    } as unknown as McpHttpClient;
    return {
      edgeVersion: () => '158.0.0.0', browserConfig: () => bcfg, environmentPolicy: TEST_ENVIRONMENTS, sleep: () => new Promise((r) => setTimeout(r, 10)),
      lockProfile: () => () => undefined, startServer: async () => ({ url: 'http://127.0.0.1:1/mcp', port: 1, pid: 1, stderrTail: () => '', stop: async () => 'killed' as const }), client: () => client,
    };
  };
  const planOut = () => ({
    schemaVersion: '1.0', storyId: STORY, generationRunId: RUN_A, environment: 'devtest', summary: 'Synthetic plan.', explorationNotes: [],
    cases: [{ localCaseId: 'TC-001', application: 'orion', startingPoint: 'Orion landing page', preconditions: [], steps: [{ order: 1, action: 'Open the registry', expected: 'The registry is shown', sourceStep: 1, locatorHint: null }], dataNeeds: [], observations: [], risks: [], limitations: [] }],
  });
  const withPlan = async (opts: Opts = {}) => {
    const s = await start({ run: async () => outcome(planOut()), executionEngine: engine(), ...opts });
    const v = await workspace(s, RUN_A, { design: needsData(), review: validReview([]) });
    await approveCase(s, v, 'TC-001');
    const job = await s.ok('POST', `${base}/plan`, { environment: 'devtest' });
    assert.equal((await s.waitJob(job.jobId)).state, 'completed');
    return s;
  };
  const planFile = (s: S) => path.join(s.config.artifactRoot, String(STORY), RUN_A, 'execute', 'plan.md');

  it('any authenticated Workspace user approves with a typed name; the identity is the session actor, and plan.md appears only then', async () => {
    // "someone.else" is not an authorized reviewer (cases were approved by the reviewer); no reviewer list applies to the plan.
    const first = await withPlan();
    const s = await start({ actor: 'someone.else', root: first.config.repoRoot, run: async () => outcome(planOut()), executionEngine: engine() });
    let v = await s.ok('GET', base);
    assert.ok(!existsSync(planFile(s)));
    const approved = await s.ok('POST', `${base}/approve`, { expectedRevision: v.state.revision, planRevision: v.plan.revision, typedName: 'Pat Example' });
    assert.equal(approved.planSha256, v.plan.sha256);
    assert.ok(existsSync(planFile(s)));
    v = await s.ok('GET', base);
    assert.equal(v.state.status, 'approved');
    assert.equal(v.state.approved.approvedBy, 'someone.else');
    assert.equal(v.state.approved.acknowledgedName, 'Pat Example');
    assert.deepEqual(v.problems, []);
    const revoked = await s.ok('POST', `${base}/revoke`, { expectedRevision: v.state.revision, typedName: 'Pat Example' });
    assert.deepEqual(revoked, { ok: true });
    assert.ok(!existsSync(planFile(s)));
    assert.equal((await s.ok('GET', base)).state.status, 'draft');
  });

  it('an edit is a new revision and ends an approval', async () => {
    const s = await withPlan();
    let v = await s.ok('GET', base);
    await s.ok('POST', `${base}/approve`, { expectedRevision: v.state.revision, planRevision: 1, typedName: 'A' });
    v = await s.ok('GET', base);
    const edited = await s.ok('PUT', `${base}/plan`, { expectedRevision: v.state.revision, markdown: `${v.plan.markdown}\n- Edited TC-001.\n` });
    assert.equal(edited.planRevision, 2);
    assert.equal(edited.approvalEnded, true);
    assert.ok(!existsSync(planFile(s)));
    v = await s.ok('GET', base);
    assert.deepEqual(v.revisions, [1, 2]);
    assert.equal(v.state.approved, null);
  });

  it('reports a plan.md that does not match the approval and never repairs it', async () => {
    const s = await withPlan();
    const v = await s.ok('GET', base);
    await s.ok('POST', `${base}/approve`, { expectedRevision: v.state.revision, planRevision: 1, typedName: 'A' });
    writeFileSync(planFile(s), 'tampered\n');
    const after = await s.ok('GET', base);
    assert.ok(after.problems.some((p: string) => /does not match the approved revision/.test(p)));
    assert.equal(readFileSync(planFile(s), 'utf8'), 'tampered\n');
  });

  it('refuses stale or unknown input, strict bodies, a missing token and a missing session', async () => {
    const s = await withPlan();
    const v = await s.ok('GET', base);
    const good = { expectedRevision: v.state.revision, planRevision: 1, typedName: 'A' };
    assert.equal((await s.raw('POST', `${base}/approve`, { ...good, expectedRevision: 99 })).status, 409);
    assert.equal((await s.raw('POST', `${base}/approve`, { ...good, typedName: ' ' })).status, 400);
    assert.equal((await s.raw('POST', `${base}/approve`, { ...good, actor: 'someone' })).status, 400, 'the identity is never taken from the request');
    assert.equal((await s.raw('POST', `${base}/approve`, { ...good, approvedBy: 'x' })).status, 400);
    assert.equal((await s.raw('PUT', `${base}/plan`, { expectedRevision: v.state.revision, markdown: 'x', path: '/etc' })).status, 400);
    assert.equal((await s.raw('PUT', `${base}/plan`, { expectedRevision: v.state.revision, markdown: 'no case ids' })).status, 400);
    assert.equal((await s.raw('POST', `${base}/revoke`, { expectedRevision: v.state.revision, typedName: 'A' })).status, 409, 'not approved');
    for (const [method, p, body] of [['PUT', `${base}/plan`, { expectedRevision: 1, markdown: 'TC-001' }], ['POST', `${base}/approve`, good], ['POST', `${base}/revoke`, { expectedRevision: 1, typedName: 'A' }]] as const) {
      assert.equal((await s.raw(method, p, body, { csrf: false })).status, 403, `${p} needs the CSRF token`);
      assert.equal((await s.raw(method, p, body, { auth: false })).status, 401, `${p} needs the session`);
    }
    assert.equal((await s.raw('POST', `/api/stories/${STORY}/runs/not-a-run/execute/approve`, good)).status, 400);
    assert.ok(!existsSync(planFile(s)));
  });
});

describe('Playwright Tests workflow routes (Execute, Stage E4): Generate Tests', () => {
  const base = `/api/stories/${STORY}/runs/${RUN_A}/execute`;
  const ORION = 'https://devtest.example.com/orion/queue';
  const engine = (): EngineDeps => {
    const profile = mkdtempSync(path.join(os.tmpdir(), 'gk-pw-profile-'));
    const bcfg = loadEnvironmentBrowserConfig('devtest', { DEVTEST_ORION: ORION, DEVTEST_COMPASS: 'https://devtest.example.com/compass/ui/main', SSO_EMAIL: 'qa.automation@example.org', SSO_PASSWORD: 'Zq7!synthetic-pass-9', SSO_AUTO_SIGNIN: 'true', SM1_BROWSER_PROFILE_DIR: profile, SM1_BROWSER_AUTH_WAIT_MS: '30000' }, process.cwd(), TEST_ENVIRONMENTS);
    const client = {
      connect: async () => {}, close: async () => {}, listTools: async () => ['browser_navigate', 'browser_tabs', 'browser_snapshot'].map((name) => ({ name, description: name, inputSchema: { type: 'object' } })),
      callTool: async (name: string) => { const text = name === 'browser_tabs' ? `- 0: (current) [App](${ORION})` : 'ok'; return { isError: false, content: [{ type: 'text', text }], text }; },
    } as unknown as McpHttpClient;
    return { edgeVersion: () => '158.0.0.0', browserConfig: () => bcfg, environmentPolicy: TEST_ENVIRONMENTS, sleep: () => new Promise((r) => setTimeout(r, 10)), lockProfile: () => () => undefined, startServer: async () => ({ url: 'http://127.0.0.1:1/mcp', port: 1, pid: 1, stderrTail: () => '', stop: async () => 'killed' as const }), client: () => client };
  };
  const planOut = () => ({
    schemaVersion: '1.0', storyId: STORY, generationRunId: RUN_A, environment: 'devtest', summary: 'Synthetic plan.', explorationNotes: [],
    cases: [{ localCaseId: 'TC-001', application: 'orion', startingPoint: 'Orion landing page', preconditions: [], steps: [{ order: 1, action: 'Open the registry', expected: 'The registry is shown', sourceStep: 1, locatorHint: null }], dataNeeds: [], observations: [], risks: [], limitations: [] }],
  });
  const spec = `import { test, expect } from '@playwright/test';\n\ntest('Scenario 1: opens the registry', async ({ page }) => {\n  await page.goto(process.env.GK_URL_ORION ?? '');\n  await expect(page.getByRole('link', { name: 'Registry' })).toBeVisible();\n});\n`;
  const genOut = (sha: string, o: Record<string, unknown> = {}) => ({
    schemaVersion: '1.0', storyId: STORY, generationRunId: RUN_A, planRevision: 1, planSha256: sha,
    files: [{ path: 'orion/registry.spec.ts', content: spec }], tests: [{ file: 'orion/registry.spec.ts', name: 'Scenario 1: opens the registry', caseIds: ['TC-001'], dataNames: [] }], notes: [], ...o,
  });
  const ready = async (mode: { bad?: boolean } = {}) => {
    const stages: string[] = [];
    const s = await start({
      executionEngine: engine(),
      run: async (req) => {
        stages.push(String(req.session?.stage));
        if (req.session?.stage === 'PlaywrightPlanning') return outcome(planOut());
        if (req.session?.stage === 'PlaywrightGeneration') {
          const sha = /planSha256 "([0-9a-f]{64})"/.exec(req.appendSystemPrompt ?? '')?.[1] ?? '';
          req.onProgress?.({ kind: 'tool', detail: 'StructuredOutput' });
          return outcome(mode.bad ? genOut(sha, { tests: [{ file: 'orion/registry.spec.ts', name: 'Scenario 1: opens the registry', caseIds: ['TC-777'], dataNames: [] }] }) : genOut(sha));
        }
        throw new Error(`unexpected session ${req.session?.stage}`);
      },
    });
    const v = await workspace(s, RUN_A, { design: needsData(), review: validReview([]) });
    await approveCase(s, v, 'TC-001');
    const job = await s.ok('POST', `${base}/plan`, { environment: 'devtest' });
    assert.equal((await s.waitJob(job.jobId)).state, 'completed');
    return { s, stages };
  };
  const approvePlan = async (s: S) => { const v = await s.ok('GET', base); await s.ok('POST', `${base}/approve`, { expectedRevision: v.state.revision, planRevision: 1, typedName: 'Pat Example' }); };

  it('refuses before queuing while the plan is not approved, with a strict body, the token and the session', async () => {
    const { s, stages } = await ready();
    const notApproved = await s.raw('POST', `${base}/generate`, {});
    assert.equal(notApproved.status, 409);
    assert.match(notApproved.json.error, /approved plan/);
    await approvePlan(s);
    assert.equal((await s.raw('POST', `${base}/generate`, { prompt: 'x' })).status, 400, 'no free-form field');
    assert.equal((await s.raw('POST', `${base}/generate`, { path: '/tmp' })).status, 400);
    assert.equal((await s.raw('POST', `${base}/generate`, {}, { csrf: false })).status, 403);
    assert.equal((await s.raw('POST', `${base}/generate`, {}, { auth: false })).status, 401);
    assert.equal((await s.raw('POST', `/api/stories/${STORY}/runs/not-a-run/execute/generate`, {})).status, 400);
    assert.equal((await s.ok('GET', '/api/jobs')).filter((j: Json) => j.kind === 'playwright-generate').length, 0, 'nothing was queued');
    assert.ok(!stages.includes('PlaywrightGeneration'));
  });

  it('generates as a job with real step progress and stores the generation and mapping under execute/generated/G001', async () => {
    const { s, stages } = await ready();
    await approvePlan(s);
    const job = await s.ok('POST', `${base}/generate`, {});
    assert.equal(job.kind, 'playwright-generate');
    const done = await s.waitJob(job.jobId);
    assert.equal(done.state, 'completed', JSON.stringify(done));
    assert.deepEqual(done.result, { generationId: 'G001', status: 'succeeded' });
    assert.deepEqual(done.logs.map((l: Json) => /^Stage: Playwright generate (\d)\/5: /.exec(l.message)?.[1]).filter(Boolean), ['1', '2', '3', '4', '5']);
    assert.equal(done.session.stage, 'PlaywrightGeneration');
    assert.ok(done.logs.some((l: Json) => /^tool call: StructuredOutput/.test(l.message)));
    assert.ok(stages.includes('PlaywrightGeneration'));
    const v = await s.ok('GET', base);
    assert.equal(v.generations.length, 1);
    const g = v.generations[0];
    assert.equal(g.valid, true);
    assert.deepEqual(g.files.map((f: Json) => f.path), ['orion/registry.spec.ts']);
    assert.deepEqual(g.mapping.mapped.map((m: Json) => [m.localCaseId, m.testIds]), [['TC-001', ['T001']]]);
    assert.equal(v.state.latestGeneration, 'G001');
    assert.equal(v.state.status, 'approved');
    const dir = path.join(s.config.artifactRoot, String(STORY), RUN_A, 'execute', 'generated', 'G001');
    assert.deepEqual(readdirSync(dir).sort(), ['manifest.json', 'orion']);
    assert.ok(!JSON.stringify(v).match(/[A-Za-z]:\\\\Users|\/Users\//), 'no absolute path in the view');
    assert.ok(!existsSync(path.join(s.config.artifactRoot, String(STORY), RUN_A, 'executions')), 'the existing execution workflow is untouched');
  });

  it('a generation that fails validation is a failed job, stores nothing and shows no generation', async () => {
    const { s } = await ready({ bad: true });
    await approvePlan(s);
    const job = await s.ok('POST', `${base}/generate`, {});
    const done = await s.waitJob(job.jobId);
    assert.equal(done.state, 'failed');
    assert.match(done.error, /TC-777, which is not an approved case/);
    const v = await s.ok('GET', base);
    assert.deepEqual(v.generations, []);
    assert.equal(v.state.latestGeneration, null);
    assert.ok(!existsSync(path.join(s.config.artifactRoot, String(STORY), RUN_A, 'execute', 'generated')) || readdirSync(path.join(s.config.artifactRoot, String(STORY), RUN_A, 'execute', 'generated')).length === 0);
  });
});

describe('Playwright Tests workflow routes (Execute, Stage E5): running a stored generation', () => {
  const base = `/api/stories/${STORY}/runs/${RUN_A}/execute`;
  const ORION = 'https://devtest.example.com/orion/queue';
  const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
  const engine = (): EngineDeps => {
    const profile = mkdtempSync(path.join(os.tmpdir(), 'gk-pw-profile-'));
    const bcfg = loadEnvironmentBrowserConfig('devtest', { DEVTEST_ORION: ORION, DEVTEST_COMPASS: 'https://devtest.example.com/compass/ui/main', SSO_EMAIL: 'qa.automation@example.org', SSO_PASSWORD: 'Zq7!synthetic-pass-9', SSO_AUTO_SIGNIN: 'true', SM1_BROWSER_PROFILE_DIR: profile, SM1_BROWSER_AUTH_WAIT_MS: '30000' }, process.cwd(), TEST_ENVIRONMENTS);
    const client = {
      connect: async () => {}, close: async () => {}, listTools: async () => ['browser_navigate', 'browser_tabs', 'browser_snapshot'].map((name) => ({ name, description: name, inputSchema: { type: 'object' } })),
      callTool: async (name: string) => { const text = name === 'browser_tabs' ? `- 0: (current) [App](${ORION})` : 'ok'; return { isError: false, content: [{ type: 'text', text }], text }; },
    } as unknown as McpHttpClient;
    return { edgeVersion: () => '158.0.0.0', browserConfig: () => bcfg, environmentPolicy: TEST_ENVIRONMENTS, sleep: () => new Promise((r) => setTimeout(r, 10)), lockProfile: () => () => undefined, startServer: async () => ({ url: 'http://127.0.0.1:1/mcp', port: 1, pid: 1, stderrTail: () => '', stop: async () => 'killed' as const }), client: () => client };
  };
  const planOut = () => ({
    schemaVersion: '1.0', storyId: STORY, generationRunId: RUN_A, environment: 'devtest', summary: 'Synthetic plan.', explorationNotes: [],
    cases: [{ localCaseId: 'TC-001', application: 'orion', startingPoint: 'Orion landing page', preconditions: [], steps: [{ order: 1, action: 'Open the registry', expected: 'The registry is shown', sourceStep: 1, locatorHint: null }], dataNeeds: [], observations: [], risks: [], limitations: [] }],
  });
  const TITLE = 'Scenario 1: opens the registry';
  const spec = `import { test, expect } from '@playwright/test';\n\ntest('${TITLE}', async ({ page }) => {\n  await page.goto(process.env.GK_URL_ORION ?? '');\n  await expect(page.getByRole('link', { name: 'Registry' })).toBeVisible();\n});\n`;
  const genOut = (sha: string) => ({
    schemaVersion: '1.0', storyId: STORY, generationRunId: RUN_A, planRevision: 1, planSha256: sha,
    files: [{ path: 'orion/registry.spec.ts', content: spec }], tests: [{ file: 'orion/registry.spec.ts', name: TITLE, caseIds: ['TC-001'], dataNames: [] }], notes: [],
  });
  const runner = async (o: RunProcessOptions): Promise<RunProcessResult> => {
    const out = path.join(o.cwd, 'out');
    mkdirSync(out, { recursive: true });
    const shot = path.join(out, 't0-final.png');
    writeFileSync(shot, PNG);
    writeFileSync(o.env.GK_REPORT_FILE ?? '', JSON.stringify({ suites: [{ title: 'all', file: 'all', specs: [{ title: TITLE, file: 'orion/registry.spec.ts', tests: [{ annotations: [], results: [{ status: 'passed', duration: 40, errors: [], attachments: [{ name: 'gk-final', path: shot, contentType: 'image/png' }] }] }] }], suites: [] }] }));
    return { exitCode: 0, signal: null, stdout: '1 passed', stderr: '', timedOut: false, aborted: null, durationMs: 100, spawnError: null };
  };
  const ready = async () => {
    const s = await start({
      executionEngine: engine(), playwrightRunner: { runner, playwrightCli: () => 'fake-playwright-cli.js', testTimeoutMs: 5000 },
      run: async (req) => {
        if (req.session?.stage === 'PlaywrightPlanning') return outcome(planOut());
        if (req.session?.stage === 'PlaywrightGeneration') return outcome(genOut(/planSha256 "([0-9a-f]{64})"/.exec(req.appendSystemPrompt ?? '')?.[1] ?? ''));
        throw new Error(`unexpected session ${req.session?.stage}`);
      },
    });
    const v = await workspace(s, RUN_A, { design: needsData(), review: validReview([]) });
    await approveCase(s, v, 'TC-001');
    assert.equal((await s.waitJob((await s.ok('POST', `${base}/plan`, { environment: 'devtest' })).jobId)).state, 'completed');
    return s;
  };
  const approvePlan = async (s: S) => { const v = await s.ok('GET', base); await s.ok('POST', `${base}/approve`, { expectedRevision: v.state.revision, planRevision: 1, typedName: 'Pat Example' }); };
  const body = { generationId: 'G001', typedName: 'Pat Example', acknowledgeWrites: true };

  it('refuses before queuing: no generation, a strict body, the acknowledgement, the token and the session', async () => {
    const s = await ready();
    await approvePlan(s);
    assert.equal((await s.raw('POST', `${base}/run`, body)).status, 409, 'no such generation');
    await s.waitJob((await s.ok('POST', `${base}/generate`, {})).jobId);
    assert.equal((await s.raw('POST', `${base}/run`, { ...body, acknowledgeWrites: false })).status, 400);
    assert.equal((await s.raw('POST', `${base}/run`, { generationId: 'G001', typedName: 'Pat' })).status, 400, 'the acknowledgement is required');
    assert.equal((await s.raw('POST', `${base}/run`, { ...body, prompt: 'x' })).status, 400, 'no free-form field');
    assert.equal((await s.raw('POST', `${base}/run`, { ...body, generationId: '../G001' })).status, 400);
    assert.equal((await s.raw('POST', `${base}/run`, { ...body, typedName: '  ' })).status, 400);
    assert.equal((await s.raw('POST', `${base}/run`, body, { csrf: false })).status, 403);
    assert.equal((await s.raw('POST', `${base}/run`, body, { auth: false })).status, 401);
    assert.equal((await s.raw('POST', `/api/stories/${STORY}/runs/not-a-run/execute/run`, body)).status, 400);
    assert.equal((await s.ok('GET', '/api/jobs')).filter((j: Json) => j.kind === 'playwright-run').length, 0, 'nothing was queued');
  });

  it('runs as a job with seven real steps and stores the results, evidence and the run record under execute/runs/X001', async () => {
    const s = await ready();
    await approvePlan(s);
    await s.waitJob((await s.ok('POST', `${base}/generate`, {})).jobId);
    const job = await s.ok('POST', `${base}/run`, body);
    assert.equal(job.kind, 'playwright-run');
    const done = await s.waitJob(job.jobId);
    assert.equal(done.state, 'completed', JSON.stringify(done));
    assert.deepEqual(done.result, { executionRunId: 'X001', status: 'completed' });
    assert.deepEqual(done.logs.map((l: Json) => /^Stage: Playwright run (\d)\/7: /.exec(l.message)?.[1]).filter(Boolean), ['1', '2', '3', '4', '5', '6', '7']);
    const v = await s.ok('GET', base);
    assert.equal(v.runs.length, 1);
    const r = v.runs[0];
    assert.equal(r.executionRunId, 'X001');
    assert.equal(r.record.status, 'completed');
    assert.equal(r.record.acknowledgedName, 'Pat Example');
    assert.equal(r.problem, null);
    assert.equal(r.results.cases.find((c: Json) => c.localCaseId === 'TC-001').outcome, 'Passed');
    assert.ok(!JSON.stringify(v).match(/[A-Za-z]:\\Users|\/Users\//), 'no absolute path in the view');
    assert.ok(!existsSync(path.join(s.config.artifactRoot, String(STORY), RUN_A, 'executions')), 'the existing execution workflow is untouched');
    assert.ok(existsSync(path.join(s.config.artifactRoot, String(STORY), RUN_A, 'execute', 'runs', 'X001', 'results.json')));
  });

  it('serves only evidence the verified results list, with nosniff and no-store, and refuses everything else', async () => {
    const s = await ready();
    await approvePlan(s);
    await s.waitJob((await s.ok('POST', `${base}/generate`, {})).jobId);
    await s.waitJob((await s.ok('POST', `${base}/run`, body)).jobId);
    const v = await s.ok('GET', base);
    const file: string = v.runs[0].results.tests[0].evidence[0]?.file ?? '';
    assert.ok(file, 'the results list a screenshot');
    const ok = await s.raw('GET', `${base}/runs/X001/evidence/${file}`);
    assert.equal(ok.status, 200);
    assert.equal(ok.headers['content-type'], 'image/png');
    assert.equal(ok.headers['x-content-type-options'], 'nosniff');
    assert.match(String(ok.headers['cache-control']), /no-store/);
    assert.equal((await s.raw('GET', `${base}/runs/X001/evidence/${file}`, undefined, { auth: false })).status, 401);
    assert.equal((await s.raw('GET', `${base}/runs/X001/evidence/T099-final.png`)).status, 404);
    assert.equal((await s.raw('GET', `${base}/runs/X001/evidence/unlisted.png`)).status, 400, 'not an evidence file name');
    assert.equal((await s.raw('GET', `${base}/runs/X001/evidence/..%2Fresults.json`)).status >= 400, true);
    assert.equal((await s.raw('GET', `${base}/runs/X999/evidence/${file}`)).status, 404);
    assert.equal((await s.raw('GET', `${base}/runs/bad/evidence/${file}`)).status, 400);
  });
});

describe('Execute: Create Execution Story routes', () => {
  const base = `/api/stories/${STORY}/runs/${RUN_A}/execute/execution-stories`;
  const out = (o: Record<string, unknown> = {}) => ({
    schemaVersion: 'gatekeeper-execution-story/1.0', storyId: STORY, generationRunId: RUN_A, title: 'Registry', summary: 'Checks the registry.',
    instructions: [{ order: 1, instruction: 'Open the registry for <Visit ID>', expected_result: 'The registry is shown', test_case_ids: ['TC-001'], requirement_ids: [], data_refs: ['Visit ID'] }],
    test_data: [{ name: 'Visit ID', description: 'A synthetic visit', test_case_ids: ['TC-001'], kind: 'identifier' }], ...o,
  });
  const ready = async (o: { approve?: boolean; story?: Record<string, unknown> } = {}) => {
    const stages: string[] = [];
    const s = await start({ run: async (req) => { stages.push(String(req.session?.stage)); if (req.session?.stage === 'ExecutionStory') return outcome(out(o.story)); throw new Error(`unexpected session ${req.session?.stage}`); } });
    const v = await workspace(s, RUN_A, { design: needsData(), review: validReview([]) });
    if (o.approve !== false) await approveCase(s, v, 'TC-001');
    return { s, stages };
  };

  it('refuses before queuing: no approved case, a strict body, the token, the session and bad IDs', async () => {
    const { s, stages } = await ready({ approve: false });
    const none = await s.raw('POST', base, {});
    assert.equal(none.status, 409);
    assert.match(none.json.error, /no approved test cases/);
    assert.deepEqual((await s.ok('GET', base)).approvedCases, 0);
    const r2 = await ready();
    assert.equal((await r2.s.raw('POST', base, { cases: ['TC-001'] })).status, 400, 'no caller-chosen cases');
    assert.equal((await r2.s.raw('POST', base, { prompt: 'x' })).status, 400);
    assert.equal((await r2.s.raw('POST', base, { environment: 'qastage' })).status, 400, 'no environment choice');
    assert.equal((await r2.s.raw('POST', base, {}, { csrf: false })).status, 403);
    assert.equal((await r2.s.raw('POST', base, {}, { auth: false })).status, 401);
    assert.equal((await r2.s.raw('POST', `/api/stories/${STORY}/runs/not-a-run/execute/execution-stories`, {})).status, 400);
    assert.equal((await r2.s.raw('GET', `${base}/not-an-id`)).status, 400);
    assert.equal((await r2.s.raw('PUT', `${base}/not-an-id/data`, { values: [{ name: 'a', value: 'b' }] })).status, 400);
    assert.equal((await r2.s.ok('GET', '/api/jobs')).filter((j: Json) => j.kind === 'execution-story').length, 0, 'nothing was queued');
    assert.ok(!stages.includes('ExecutionStory') && !r2.stages.includes('ExecutionStory'));
  });

  it('runs as an execution-story job with real progress, collects the missing data in Execute and then saves the single artifact', async () => {
    const { s, stages } = await ready();
    const before = await s.ok('GET', base);
    assert.deepEqual(before, { storyId: STORY, runId: RUN_A, approvedCases: 1, stories: [] });
    const job = await s.ok('POST', base, {});
    assert.equal(job.kind, 'execution-story');
    const done = await s.waitJob(job.jobId);
    assert.equal(done.state, 'completed', JSON.stringify(done));
    assert.equal(done.result.storyState, 'needs-data');
    assert.deepEqual(done.logs.map((l: Json) => /^Stage: Execution story (\d)\/5: /.exec(l.message)?.[1]).filter(Boolean), ['1', '2', '3', '4', '5']);
    assert.equal(done.session.stage, 'ExecutionStory');
    assert.deepEqual(stages, ['ExecutionStory']);
    const id = done.result.executionId as string;
    const dir = path.join(s.config.artifactRoot, String(STORY), RUN_A, 'execute');
    assert.ok(!existsSync(path.join(dir, id)), 'nothing is written while data is missing');

    const draft = await s.ok('GET', `${base}/${id}`);
    assert.equal(draft.status, 'needs-data');
    assert.deepEqual(draft.test_data_required.map((d: Json) => [d.name, d.status, d.value]), [['Visit ID', 'missing', null]]);
    assert.deepEqual((await s.ok('GET', base)).stories, [{ executionId: id, status: 'needs-data' }]);

    // refused values: strict body, unknown item and a credential-like value; the response never repeats the value
    assert.equal((await s.raw('PUT', `${base}/${id}/data`, { values: [{ name: 'Visit ID', value: 'x', extra: 1 }] })).status, 400);
    const secret = 'password=S3cret-Passw0rd-xyz';
    const bad = await s.raw('PUT', `${base}/${id}/data`, { values: [{ name: 'Visit ID', value: secret }] });
    assert.equal(bad.status, 400);
    assert.ok(!JSON.stringify(bad.json).includes('S3cret'));
    assert.equal((await s.raw('PUT', `${base}/${id}/data`, { values: [{ name: 'Nope', value: 'abc' }] })).status, 400);
    assert.ok(!existsSync(path.join(dir, id)));

    const saved = await s.ok('PUT', `${base}/${id}/data`, { values: [{ name: 'Visit ID', value: 'MRN: SEED-881841619 Visit ID: 975179093' }] });
    assert.equal(saved.status, 'complete');
    assert.deepEqual(readdirSync(path.join(dir, id)).sort(), ['execution_plan.json', 'story_context.json']);
    const file = JSON.parse(readFileSync(path.join(dir, id, 'execution_plan.json'), 'utf8'));
    assert.deepEqual(Object.keys(file).sort(), ['execution_story', 'test_cases_covered', 'test_data_required', 'time_taken', 'tokens_used']);
    assert.equal(file.test_data_required[0].value, 'MRN: SEED-881841619 Visit ID: 975179093');
    assert.equal((await s.ok('GET', `${base}/${id}`)).status, 'complete');
    assert.deepEqual((await s.ok('GET', base)).stories, [{ executionId: id, status: 'complete' }]);
    // a saved story is never changed
    assert.equal((await s.raw('PUT', `${base}/${id}/data`, { values: [{ name: 'Visit ID', value: '1' }] })).status, 409);
    // the Review store was not written
    assert.ok(!existsSync(path.join(s.config.artifactRoot, String(STORY), RUN_A, 'review', 'gaps.json')));
  });

  it('offers the Gherkin feature files of a saved story as read-only downloads, rendered from execution_plan.json', async () => {
    const { s } = await ready();
    const done = await s.waitJob((await s.ok('POST', base, {})).jobId);
    const id = done.result.executionId as string;
    await s.ok('PUT', `${base}/${id}/data`, { values: [{ name: 'Visit ID', value: 'MRN: SEED-881841619 Visit ID: 975179093' }] });
    const dir = path.join(s.config.artifactRoot, String(STORY), RUN_A, 'execute', id);
    const file = path.join(dir, 'execution_plan.json');

    // a story made before features existed has none to download
    for (const p of ['features.zip', 'features/evidence-highlights.feature', 'features/test-data/evidence-highlights.json']) assert.equal((await s.raw('GET', `${base}/${id}/${p}`)).status, 404, p);

    const saved = JSON.parse(readFileSync(file, 'utf8'));
    saved.features = [{
      file: 'evidence-highlights', name: 'Evidence Highlights', description: null,
      scenarios: [{ case_id: 'TC-001', title: 'Open the registry', status: 'covered', reason: null, given: ['the registry is available'], when: ['the user opens the registry for the visit'],
        then: [{ text: 'the registry is shown', expected_result_ids: saved.test_cases_covered.length ? ['TC-001.S1'] : [] }] }],
    }];
    writeFileSync(file, JSON.stringify(saved, null, 2));
    const before = readFileSync(file, 'utf8');

    const feature = await s.raw('GET', `${base}/${id}/features/evidence-highlights.feature`);
    if (feature.status !== 200) assert.fail(`feature ${feature.status} ${feature.text}`);
    assert.match(String(feature.headers['content-disposition']), /^attachment; filename="evidence-highlights\.feature"$/);
    assert.equal(feature.headers['x-content-type-options'], 'nosniff');
    assert.match(feature.text, /^@TC-001\nFeature: Evidence Highlights\n/);
    assert.match(feature.text, /Scenario: Open the registry\n {4}# test case: TC-001; ADO test case ID: not published\n {4}Given the registry is available\n {4}When the user opens the registry for the visit\n {4}# expected-result: TC-001\.S1\n {4}Then the registry is shown\n$/);

    const data = await s.raw('GET', `${base}/${id}/features/test-data/evidence-highlights.json`);
    assert.equal(data.status, 200);
    assert.equal(data.json.scenarios[0].testCaseId, 'TC-001');
    assert.deepEqual(data.json.scenarios[0].data.map((d: Json) => [d.name, d.status, d.value]), [['Visit ID', 'supplied', 'MRN: SEED-881841619 Visit ID: 975179093']]);
    assert.equal(data.json.scenarios[0].ready, true);

    const zip = await s.raw('GET', `${base}/${id}/features.zip`);
    assert.equal(zip.status, 200);
    assert.equal(zip.headers['content-type'], 'application/zip');
    assert.match(String(zip.headers['content-disposition']), /^attachment; filename="gatekeeper-\d+-ES[0-9TZ]+-[0-9a-f]{6}-features\.zip"$/);
    assert.ok(zip.text.startsWith('PK'));
    assert.ok(zip.text.includes('features/evidence-highlights.feature') && zip.text.includes('features/test-data/evidence-highlights.json'));

    // read-only: nothing was written, the canonical story is unchanged, and edits to a download cannot reach it
    assert.equal(readFileSync(file, 'utf8'), before);
    assert.deepEqual(readdirSync(dir).sort(), ['execution_plan.json', 'story_context.json']);

    // strict names and the usual protections
    for (const p of ['features/..%2Fexecution_plan.feature', 'features/Evidence.feature', 'features/evidence-highlights.txt', 'features/test-data/evidence-highlights.feature']) assert.ok((await s.raw('GET', `${base}/${id}/${p}`)).status >= 400, p);
    assert.equal((await s.raw('GET', `${base}/${id}/features/unknown.feature`)).status, 404);
    assert.equal((await s.raw('GET', `${base}/not-an-id/features.zip`)).status, 400);
    assert.equal((await s.raw('GET', `${base}/${id}/features.zip`, undefined, { auth: false })).status, 401);
    assert.equal((await s.raw('POST', `${base}/${id}/features.zip`, {})).status >= 400, true, 'no write method');
  });

  it('a story that misses an approved case fails the job and saves nothing', async () => {
    const { s } = await ready({ story: { instructions: [{ order: 1, instruction: 'Do it', expected_result: 'ok', test_case_ids: ['TC-099'], requirement_ids: [], data_refs: [] }], test_data: [] } });
    const job = await s.ok('POST', base, {});
    const done = await s.waitJob(job.jobId);
    assert.equal(done.state, 'failed');
    assert.match(done.error, /not covered|not an approved case/);
    assert.deepEqual((await s.ok('GET', base)).stories, []);
    assert.ok(!existsSync(path.join(s.config.artifactRoot, String(STORY), RUN_A, 'execute')));
  });
});

describe('Execute: run the saved execution story routes', () => {
  const ORION = 'https://devtest.example.com/orion/queue';
  const base = `/api/stories/${STORY}/runs/${RUN_A}/execute/execution-stories`;
  const storyOut = () => ({
    schemaVersion: 'gatekeeper-execution-story/1.0', storyId: STORY, generationRunId: RUN_A, title: 'Registry', summary: 'Checks the registry.',
    instructions: [{ order: 1, instruction: 'Open the registry for <Visit ID>', expected_result: 'The registry is shown', test_case_ids: ['TC-001'], requirement_ids: [], data_refs: ['Visit ID'] }],
    test_data: [{ name: 'Visit ID', description: 'A synthetic visit', test_case_ids: ['TC-001'], kind: 'identifier' }],
  });
  const engine = (life: { locked: number; unlocked: number }): EngineDeps => {
    const profile = mkdtempSync(path.join(os.tmpdir(), 'gk-story-run-profile-'));
    const bcfg = loadEnvironmentBrowserConfig('devtest', { DEVTEST_ORION: ORION, DEVTEST_COMPASS: 'https://devtest.example.com/compass/ui/main', SSO_EMAIL: 'qa.automation@example.org', SSO_PASSWORD: 'Zq7!synthetic-pass-9', SSO_AUTO_SIGNIN: 'true', SM1_BROWSER_PROFILE_DIR: profile, SM1_BROWSER_AUTH_WAIT_MS: '30000' }, process.cwd(), TEST_ENVIRONMENTS);
    const client = {
      connect: async () => {}, close: async () => {}, listTools: async () => ['browser_navigate', 'browser_tabs', 'browser_snapshot'].map((name) => ({ name, description: name, inputSchema: { type: 'object' } })),
      callTool: async (name: string) => { const text = name === 'browser_tabs' ? `- 0: (current) [App](${ORION})` : 'ok'; return { isError: false, content: [{ type: 'text', text }], text }; },
    } as unknown as McpHttpClient;
    return {
      edgeVersion: () => '158.0.0.0', browserConfig: () => bcfg, environmentPolicy: TEST_ENVIRONMENTS, sleep: () => new Promise((r) => setTimeout(r, 10)),
      lockProfile: () => { life.locked += 1; return () => { life.unlocked += 1; }; },
      startServer: async () => ({ url: 'http://127.0.0.1:1/mcp', port: 1, pid: 1, stderrTail: () => '', stop: async () => 'killed' as const }), client: () => client,
      runSession: (async (_cfg: unknown, input: Record<string, unknown>) => ({
        name: input.name, ok: true, failure: null, structured: { steps: [{ step: 1, status: 'done', note: 'The registry was shown.' }], summary: 'Done.' }, model: 't', claudeCodeVersion: 't', playwrightServerStatus: 'connected',
        exposedBrowserTools: [], toolCalls: [], guard: [], costUsd: 0.1, turns: 1, durationMs: 1,
      })) as unknown as EngineDeps['runSession'],
    };
  };
  const saved = async (life = { locked: 0, unlocked: 0 }) => {
    const sessions: string[] = [];
    const s = await start({ run: async (req) => { sessions.push(String(req.session?.stage)); if (req.session?.stage === 'ExecutionStory') return outcome(storyOut()); throw new Error(`unexpected session ${req.session?.stage}`); }, executionEngine: engine(life), reportRenderer: async () => Buffer.from('%PDF-1.7 fake') });
    const v = await workspace(s, RUN_A, { design: needsData(), review: validReview([]) });
    await approveCase(s, v, 'TC-001');
    const done = await s.waitJob((await s.ok('POST', base, {})).jobId);
    const id = done.result.executionId as string;
    return { s, id, life, sessions, draftOnly: async () => id };
  };
  const supply = (s: S, id: string) => s.ok('PUT', `${base}/${id}/data`, { values: [{ name: 'Visit ID', value: 'MRN: SEED-881841619 Visit ID: 975179093' }] });

  it('refuses before queuing: an unsaved story, a strict body, the token, the session and bad IDs', async () => {
    const { s, id } = await saved();
    assert.equal((await s.raw('POST', `${base}/${id}/execute`, {})).status, 409, 'the story still waits for its test data');
    assert.equal((await s.raw('GET', `${base}/${id}/log`)).status, 200, 'the log of a story that never ran is simply empty');
    assert.equal((await s.raw('GET', `${base}/${id}/execution-report.pdf`)).status, 404, 'no report before a run');
    await supply(s, id);
    assert.equal((await s.raw('POST', `${base}/${id}/execute`, { environment: 'qastage' })).status, 400, 'no environment, case, prompt or browser choice');
    assert.equal((await s.raw('POST', `${base}/${id}/execute`, { prompt: 'x' })).status, 400);
    assert.equal((await s.raw('POST', `${base}/${id}/execute`, {}, { csrf: false })).status, 403);
    assert.equal((await s.raw('POST', `${base}/${id}/execute`, {}, { auth: false })).status, 401);
    assert.equal((await s.raw('GET', `${base}/${id}/log`, undefined, { auth: false })).status, 401);
    assert.equal((await s.raw('POST', `${base}/not-an-id/execute`, {})).status, 400);
    assert.equal((await s.raw('GET', `${base}/not-an-id/log`)).status, 400);
    assert.equal((await s.raw('POST', `/api/stories/${STORY}/runs/not-a-run/execute/execution-stories/${id}/execute`, {})).status, 400);
    assert.equal((await s.ok('GET', '/api/jobs')).filter((j: Json) => j.kind === 'execution-story-run').length, 0, 'nothing was queued');
  });

  it('executes the saved story as an execution-story-run job and serves the scrubbed log, from a line number, with nothing else written', async () => {
    const life = { locked: 0, unlocked: 0 };
    const { s, id, sessions } = await saved(life);
    await supply(s, id);
    const job = await s.ok('POST', `${base}/${id}/execute`, {});
    assert.equal(job.kind, 'execution-story-run');
    const done = await s.waitJob(job.jobId);
    assert.equal(done.state, 'completed', JSON.stringify(done));
    assert.equal(done.result.status, 'succeeded');
    assert.deepEqual(sessions, ['ExecutionStory'], 'the story was not regenerated and no planner ran');
    assert.deepEqual(life, { locked: 1, unlocked: 1 }, 'the profile lock was taken and released');
    const log = await s.ok('GET', `${base}/${id}/log`);
    assert.equal(log.exists, true);
    assert.equal(log.running, false);
    assert.match(log.lines[0], /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} \| Execution started$/);
    assert.match(log.lines.at(-4), /\| Total tokens used: not reported by the provider$/);
    assert.match(log.lines.at(-1), /\| End timestamp: /);
    const text = JSON.stringify(log);
    for (const secret of ['Zq7!synthetic-pass-9', 'qa.automation@example.org', '975179093']) assert.ok(!text.includes(secret), 'no credential or supplied value in the log response');
    const rest = await s.ok('GET', `${base}/${id}/log?from=2`);
    assert.deepEqual(rest.lines, log.lines.slice(2));
    assert.equal((await s.raw('GET', `${base}/${id}/log?from=-1`)).status, 200, 'a bad offset is read as 0');
    const dir = path.join(s.config.artifactRoot, String(STORY), RUN_A, 'execute', id);
    assert.deepEqual(readdirSync(dir).sort(), ['execution-report.html', 'execution-report.pdf', 'execution-results.json', 'execution.log', 'execution_plan.json', 'story_context.json']);
    assert.deepEqual(log.reports, { html: true, pdf: true });
    const dl = `${base}/${id}/execution-report`;
    const html = await s.raw('GET', `${dl}.html`);
    assert.equal(html.status, 200);
    assert.match(String(html.headers['content-type']), /text\/html/);
    assert.match(String(html.headers['content-disposition']), /attachment; filename="execution-report\.html"/);
    assert.equal(html.headers['x-content-type-options'], 'nosniff');
    assert.match(String(html.headers['content-security-policy']), /sandbox/);
    assert.match(String(html.headers['cache-control']), /no-store/);
    assert.match(html.text ?? JSON.stringify(html.json), /Execution report/);
    const pdf = await s.raw('GET', `${dl}.pdf`);
    assert.equal(pdf.status, 200);
    assert.equal(pdf.headers['content-type'], 'application/pdf');
    assert.equal((await s.raw('GET', `${dl}.pdf`, undefined, { auth: false })).status, 401);
    assert.equal((await s.raw('GET', `${base}/not-an-id/execution-report.pdf`)).status, 400);
    assert.equal((await s.raw('GET', `${dl}.docx`)).status, 404, 'only the two report names exist');
    const plan = JSON.parse(readFileSync(path.join(dir, 'execution_plan.json'), 'utf8'));
    assert.deepEqual(Object.keys(plan).sort(), ['execution_story', 'test_cases_covered', 'test_data_required', 'time_taken', 'tokens_used'], 'the execution plan is unchanged');
  });
});

describe('V2 Save Plan routes (Playwright planner for a saved execution story)', () => {
  const ORION = 'https://devtest.example.com/orion/queue';
  const base = `/api/stories/${STORY}/runs/${RUN_A}/execute/execution-stories`;
  const VALUE = '975179093';
  const storyOut = () => ({
    schemaVersion: 'gatekeeper-execution-story/1.0', storyId: STORY, generationRunId: RUN_A, title: 'Registry', summary: 'Checks the registry.',
    instructions: [{ order: 1, instruction: 'Open the registry for <Visit ID>', expected_result: 'The registry is shown', test_case_ids: ['TC-001'], requirement_ids: [], data_refs: ['Visit ID'] }],
    test_data: [{ name: 'Visit ID', description: 'A synthetic visit', test_case_ids: ['TC-001'], kind: 'identifier' }],
  });
  const planOut = () => ({
    schemaVersion: '1.0', storyId: STORY, generationRunId: RUN_A, environment: 'devtest', summary: 'Synthetic plan.',
    cases: [{
      localCaseId: 'TC-001', application: 'orion', startingPoint: 'Orion landing page', preconditions: ['Signed in.'],
      steps: [{ order: 1, action: 'Open the page', expected: null, sourceStep: 1, locatorHint: null }, { order: 2, action: 'Read the content', expected: 'MODEL WORDING', sourceStep: 2, locatorHint: 'text "Content"' }],
      dataNeeds: ['Visit ID'], observations: ['It loads after a delay.'], risks: [], limitations: [],
    }],
    explorationNotes: [],
  });
  const mode = { fail: false, gate: null as Promise<void> | null };
  const engine = (): EngineDeps => {
    const profile = mkdtempSync(path.join(os.tmpdir(), 'gk-pwplan-route-profile-'));
    const bcfg = loadEnvironmentBrowserConfig('devtest', { DEVTEST_ORION: ORION, DEVTEST_COMPASS: 'https://devtest.example.com/compass/ui/main', SSO_EMAIL: 'qa.automation@example.org', SSO_PASSWORD: 'Zq7!synthetic-pass-9', SSO_AUTO_SIGNIN: 'true', SM1_BROWSER_PROFILE_DIR: profile, SM1_BROWSER_AUTH_WAIT_MS: '30000' }, process.cwd(), TEST_ENVIRONMENTS);
    const client = {
      connect: async () => {}, close: async () => {}, listTools: async () => ['browser_navigate', 'browser_tabs', 'browser_snapshot'].map((name) => ({ name, description: name, inputSchema: { type: 'object' } })),
      callTool: async (name: string) => { const text = name === 'browser_tabs' ? `- 0: (current) [App](${ORION})` : 'ok'; return { isError: false, content: [{ type: 'text', text }], text }; },
    } as unknown as McpHttpClient;
    return {
      edgeVersion: () => '158.0.0.0', browserConfig: () => bcfg, environmentPolicy: TEST_ENVIRONMENTS, sleep: () => new Promise((r) => setTimeout(r, 10)),
      lockProfile: () => () => undefined,
      startServer: async () => ({ url: 'http://127.0.0.1:1/mcp', port: 1, pid: 1, stderrTail: () => '', stop: async () => 'killed' as const }), client: () => client,
      runSession: (async (_cfg: unknown, input: Record<string, unknown>) => { await mode.gate; return {
        name: input.name, ok: !mode.fail, failure: mode.fail ? 'the synthetic planner failed' : null, structured: mode.fail ? null : planOut(), model: 't', claudeCodeVersion: 't', playwrightServerStatus: 'connected',
        exposedBrowserTools: [], toolCalls: [], guard: [], costUsd: 0.1, turns: 1, durationMs: 1,
      }; }) as unknown as EngineDeps['runSession'],
    };
  };
  const setup = async (supply = true, extra: Opts = {}) => {
    mode.fail = false;
    mode.gate = null;
    const s = await start({ run: async (req) => { if (req.session?.stage === 'ExecutionStory') return outcome(storyOut()); throw new Error(`unexpected session ${req.session?.stage}`); }, executionEngine: engine(), ...extra });
    const v = await workspace(s, RUN_A, { design: needsData(), review: validReview([]) });
    await approveCase(s, v, 'TC-001');
    const done = await s.waitJob((await s.ok('POST', base, {})).jobId);
    const id = done.result.executionId as string;
    if (supply) await s.ok('PUT', `${base}/${id}/data`, { values: [{ name: 'Visit ID', value: `MRN: SEED-881841619 Visit ID: ${VALUE}` }] });
    const dir = path.join(s.config.artifactRoot, String(STORY), RUN_A, 'execute', id);
    return { s, id, dir, url: `${base}/${id}/playwright` };
  };

  it('saves a plan.md that a person edited: strict body, structure checked, tests cleared, no job, and the usual protections', async () => {
    const { s, id, dir, url } = await setup();
    const done = await s.waitJob((await s.ok('POST', `${url}/plan`, {})).jobId);
    assert.equal(done.state, 'completed', JSON.stringify(done));
    const view = await s.ok('GET', url);
    const edited = view.planMarkdown + '\\nA note a person added.\\n';
    for (const body of [{}, { markdown: edited }, { markdown: edited, expectedRevision: view.revision, extra: 1 }, { markdown: '', expectedRevision: view.revision }]) assert.equal((await s.raw('PUT', `${url}/plan`, body)).status, 400, JSON.stringify(body).slice(0, 60));
    assert.equal((await s.raw('PUT', `${url}/plan`, { markdown: edited, expectedRevision: view.revision }, { csrf: false })).status, 403);
    assert.equal((await s.raw('PUT', `${url}/plan`, { markdown: edited, expectedRevision: view.revision }, { auth: false })).status, 401);
    assert.equal((await s.raw('PUT', `${url}/plan`, { markdown: edited, expectedRevision: view.revision }, { project: 'sandbox' })).status, 409);
    assert.equal((await s.raw('PUT', `${url}/plan`, { markdown: '# nothing\\n', expectedRevision: view.revision })).status, 400, 'a plan without the approved cases is refused');
    assert.equal((await s.raw('PUT', `${url}/plan`, { markdown: edited, expectedRevision: view.revision + 9 })).status, 409, 'a stale revision is refused');
    assert.equal(readFileSync(path.join(dir, 'plan.md'), 'utf8'), view.planMarkdown, 'nothing was written by a refusal');
    const ok = await s.ok('PUT', `${url}/plan`, { markdown: edited, expectedRevision: view.revision });
    assert.equal(ok.revision > view.revision, true);
    const after = await s.ok('GET', url);
    assert.equal(after.planMarkdown, edited);
    assert.deepEqual([after.status, after.planVerified, after.testsGenerated, after.problems], ['plan-saved', true, false, []]);
    assert.equal((await s.ok('GET', '/api/jobs')).filter((j: Json) => j.kind === 'execution-playwright-plan').length, 1, 'saving an edit queued no job');
  });

  it('refuses before queuing: an unsaved story, a strict body, the token, the session, the project and bad IDs', async () => {
    const { s, id, url } = await setup(false);
    assert.equal((await s.raw('POST', `${url}/plan`, {})).status, 409, 'the story still waits for its test data');
    await s.ok('PUT', `${base}/${id}/data`, { values: [{ name: 'Visit ID', value: `MRN: SEED-881841619 Visit ID: ${VALUE}` }] });
    for (const body of [{ environment: 'qastage' }, { prompt: 'x' }, { cases: ['TC-001'] }, { executionStory: {} }, { adoId: 1 }]) assert.equal((await s.raw('POST', `${url}/plan`, body)).status, 400, JSON.stringify(body));
    assert.equal((await s.raw('POST', `${url}/plan`, {}, { csrf: false })).status, 403);
    assert.equal((await s.raw('POST', `${url}/plan`, {}, { auth: false })).status, 401);
    assert.equal((await s.raw('GET', url, undefined, { auth: false })).status, 401);
    assert.equal((await s.raw('POST', `${url}/plan`, {}, { origin: 'http://evil.example' })).status, 403);
    assert.equal((await s.raw('POST', `${url}/plan`, {}, { host: 'evil.example' })).status, 421);
    assert.equal((await s.raw('POST', `${url}/plan`, {}, { project: 'sandbox' })).status, 409);
    assert.equal((await s.raw('GET', url, undefined, { project: 'sandbox' })).status, 409);
    assert.equal((await s.raw('POST', `${base}/not-an-id/playwright/plan`, {})).status, 400);
    assert.equal((await s.raw('GET', `${base}/not-an-id/playwright`)).status, 400);
    assert.equal((await s.raw('POST', `/api/stories/${STORY}/runs/not-a-run/execute/execution-stories/${id}/playwright/plan`, {})).status, 400);
    assert.equal((await s.raw('POST', `${base}/ES20260101T000000Z-ffffff/playwright/plan`, {})).status, 404);
    assert.equal((await s.ok('GET', '/api/jobs')).filter((j: Json) => j.kind === 'execution-playwright-plan').length, 0, 'nothing was queued');
  });

  it('accepts the person\'s explicit instructions with Save Plan, keeps them exactly as typed and shows them again; a wrong type is refused', async () => {
    const { s, id, dir, url } = await setup();
    const TEXT = 'Go to the queue, search visit ID 975179093, open "Supporting evidence" and check it.\n' + 'a long line '.repeat(3000);
    assert.equal((await s.raw('POST', `${url}/plan`, { instructions: 42 })).status, 400);
    assert.equal((await s.raw('POST', `${url}/plan`, { instructions: 'x', environment: 'qastage' })).status, 400);
    const job = await s.ok('POST', `${url}/plan`, { instructions: TEXT });
    const done = await s.waitJob(job.jobId);
    assert.equal(done.state, 'completed', JSON.stringify(done));
    assert.equal((await s.ok('GET', url)).instructions, TEXT);
    const state = JSON.parse(readFileSync(path.join(dir, 'playwright-state.json'), 'utf8')) as { instructions: { text: string } };
    assert.equal(state.instructions.text, TEXT);
    assert.ok(id);
  });

  it('shows the story-ready state, then saves the plan as an execution-playwright-plan job with only the approved artifacts', async () => {
    const { s, id, dir, url } = await setup();
    const before = await s.ok('GET', url);
    assert.deepEqual([before.status, before.canSavePlan, before.planVerified, before.executeReady, before.planMarkdown], ['story-ready', true, false, false, null]);
    const job = await s.ok('POST', `${url}/plan`, {});
    assert.equal(job.kind, 'execution-playwright-plan');
    const done = await s.waitJob(job.jobId);
    assert.equal(done.state, 'completed', JSON.stringify(done));
    assert.equal(done.result.status, 'succeeded');
    const after = await s.ok('GET', url);
    assert.deepEqual([after.status, after.planVerified, after.canSavePlan, after.stale, after.executeReady, after.problems], ['plan-saved', true, true, false, true, []], 'the backend now reports Execute ready: the fixture has a saved story, a verified plan and an automated sign-in');
    assert.match(after.planMarkdown, /Expected \[TC-001\.S2\]/);
    assert.doesNotMatch(after.planMarkdown, /MODEL WORDING/);
    assert.deepEqual(readdirSync(dir).sort(), ['debug', 'execution_plan.json', 'plan.md', 'playwright-state.json', 'story_context.json']);
    assert.deepEqual(readdirSync(path.join(dir, '..')).filter((n) => !n.startsWith('ES')), [], 'no run-level planner artifacts');
    const text = JSON.stringify([after, done, readFileSync(path.join(dir, 'plan.md'), 'utf8'), readFileSync(path.join(dir, 'playwright-state.json'), 'utf8')]);
    for (const secret of [VALUE, 'Zq7!synthetic-pass-9', 'qa.automation@example.org']) assert.ok(!text.includes(secret), 'no supplied value or credential in the response, plan or state');
    assert.ok(done.logs.some((l: Json) => String(l.message).startsWith('[Planner] Preparing execution inputs')));
    assert.ok(done.logs.some((l: Json) => String(l.message) === '[Planner] Plan saved successfully'));
    assert.equal(JSON.stringify(after).match(/"pid"|"token"/), null);
    // A valid plan can be replaced: Save Plan explores again and replaces plan.md; nothing else in the folder changes.
    const again = await s.waitJob((await s.ok('POST', `${url}/plan`, {})).jobId);
    assert.equal(again.state, 'completed', JSON.stringify(again));
    assert.deepEqual(readdirSync(dir).sort(), ['debug', 'execution_plan.json', 'plan.md', 'playwright-state.json', 'story_context.json']);
    const replaced = await s.ok('GET', url);
    assert.deepEqual([replaced.status, replaced.planVerified, replaced.problems], ['plan-saved', true, []]);
  });

  it('refuses a second Save Plan while one is queued or running', async () => {
    const { s, url } = await setup();
    let release: () => void = () => undefined;
    mode.gate = new Promise<void>((r) => { release = r; });
    const first = await s.ok('POST', `${url}/plan`, {});
    const second = await s.raw('POST', `${url}/plan`, {});
    assert.equal(second.status, 409);
    assert.match(second.text, /A planning job for this story is still queued or running/);
    const exec = await s.raw('POST', `${url}/execute`, { typedName: 'Synthetic Tester' });
    assert.equal(exec.status, 409, 'Execute is refused while Save Plan is queued or running');
    assert.match(exec.text, /A planning job for this story is still queued or running/);
    release();
    await s.waitJob(first.jobId);
    mode.gate = null;
  });

  it('records a failed planning job with its cause, keeps Execute disabled and lets the person retry', async () => {
    const { s, dir, url } = await setup();
    mode.fail = true;
    const done = await s.waitJob((await s.ok('POST', `${url}/plan`, {})).jobId);
    assert.equal(done.state, 'failed');
    assert.match(done.error, /planner session failed/);
    const v = await s.ok('GET', url);
    assert.deepEqual([v.status, v.canSavePlan, v.planVerified, v.executeReady, v.planMarkdown], ['plan-failed', true, false, false, null]);
    assert.match(v.lastError.message, /planner session failed/);
    assert.deepEqual(readdirSync(dir).sort(), ['debug', 'execution_plan.json', 'playwright-state.json', 'story_context.json']);
    mode.fail = false;
    assert.equal((await s.waitJob((await s.ok('POST', `${url}/plan`, {})).jobId)).state, 'completed');
    assert.equal((await s.ok('GET', url)).status, 'plan-saved');
  });

  it('marks the plan stale when the execution story file changes', async () => {
    const { s, dir, url } = await setup();
    await s.waitJob((await s.ok('POST', `${url}/plan`, {})).jobId);
    const file = path.join(dir, 'execution_plan.json');
    const story = JSON.parse(readFileSync(file, 'utf8'));
    story.execution_story.summary = 'A changed summary.';
    writeFileSync(file, JSON.stringify(story));
    const v = await s.ok('GET', url);
    assert.deepEqual([v.stale, v.planVerified, v.canSavePlan, v.executeReady], [true, false, true, false]);
  });

  // ------------------------------------------------------------------------------------------------------------ V2 Execute (generate -> run -> report)
  const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
  const FAKE_PDF = Buffer.from('%PDF-1.7 fake renderer output\n%%EOF\n');
  const sha256 = (b: Buffer | string): string => createHash('sha256').update(b).digest('hex');
  const xmode = { run: 'completed' as 'completed' | 'failed' | 'cancel', runs: 0, renderFails: false, renders: 0 };
  const execResults = (planSha: string, cancelled = false) => PlaywrightResults.parse({
    schemaVersion: 'gatekeeper-playwright-results/1.0', project: 'sm1', storyId: STORY, runId: RUN_A, executionId: 'x', status: cancelled ? 'cancelled' : 'completed', planSha256: planSha, environment: 'devtest',
    startedAt: '2026-12-14T10:00:00.000Z', endedAt: new Date().toISOString(), durationMs: 1000, startedBy: 'someone', acknowledgedName: 'someone', runner: null, signIn: null, edgeVersion: null,
    tests: [{ testId: 'T001', file: 'a.spec.ts', title: 'TC-001 | ADO not published | t', caseId: 'TC-001', adoTestCaseId: null, status: cancelled ? 'notRun' : 'passed', durationMs: 5, error: null, blockedReason: null, selections: { matched: 0, notMatched: 0 }, blockedHosts: [], externalPassiveHosts: [] }],
    expectedResults: [{ id: 'TC-001.S2', caseId: 'TC-001', testId: 'T001', status: cancelled ? 'not-verified' : 'passed', reason: cancelled ? 'cancelled' : null, message: null, evidence: cancelled ? null : 'T001-verify-1-TC-001.S2.png', durationMs: 5 }],
    casesWithoutTests: [], requests: { note: 'Requests are recorded only. No request is blocked by method or by whether it references supplied data, and no runtime data isolation is claimed.', observed: 0, referencingSuppliedData: 0, notReferencing: 0, items: [] },
    totals: { tests: 1, testsPassed: cancelled ? 0 : 1, testsFailed: 0, testsOther: cancelled ? 1 : 0, expectedResults: 1, passed: cancelled ? 0 : 1, failed: 0, notVerified: cancelled ? 1 : 0 },
    evidence: cancelled ? [] : [{ file: 'T001-verify-1-TC-001.S2.png', sha256: sha256(PNG), bytes: PNG.length, kind: 'verify', testId: 'T001', expectedResultId: 'TC-001.S2' }], notes: [],
  });
  /** A Workspace with a saved plan and valid generated tests (so the real generator reuses them: no Claude session), and a fake runner process. */
  const execSetup = async (extraDeps: Record<string, unknown> = {}) => {
    xmode.run = 'completed'; xmode.runs = 0; xmode.renderFails = false; xmode.renders = 0;
    const holder: { run?: (i: Record<string, any>) => Promise<{ status: 'completed' | 'cancelled' | 'failed'; failure: { kind: string; message: string } | null; totals: null }> } = {};
    const s0 = await setup(true, {
      reportRenderer: async () => { xmode.renders += 1; if (xmode.renderFails) throw new Error('The local PDF renderer failed while rendering the report. Nothing was stored.'); return FAKE_PDF; },
      executionPlaywright: { runner: { run: (i: never) => holder.run!(i) } as never }, ...extraDeps,
    });
    await s0.s.waitJob((await s0.s.ok('POST', `${s0.url}/plan`, {})).jobId);
    const ids = { storyId: STORY, runId: RUN_A, executionId: s0.id };
    const store = new PlaywrightExecutionStore(s0.s.config);
    const g = await store.begin(ids, 'generate', store.read(ids).revision);
    await store.completeGeneration(ids, g.token, [{ name: 'a.spec.ts', content: "import { test } from '@playwright/test';\n", caseIds: ['TC-001'] }]);
    const planSha = store.readState(ids)!.plan!.sha256;
    holder.run = async (input) => {
      xmode.runs += 1;
      const b = await store.begin(ids, 'run', store.read(ids).revision);
      if (xmode.run === 'failed') { await store.fail(ids, b.token, 'run', 'Sign-in', 'Automated sign-in stopped.'); return { status: 'failed', failure: { kind: 'sign-in', message: 'Automated sign-in stopped.' }, totals: null }; }
      const cancelled = xmode.run === 'cancel';
      if (cancelled) await new Promise<void>((r) => { if (input.progress.signal.aborted) r(); else input.progress.signal.addEventListener('abort', () => r()); });
      const r = execResults(planSha, cancelled);
      await store.completeRun(ids, b.token, { results: JSON.stringify({ ...r, executionId: s0.id }), evidence: r.evidence.map((e) => ({ name: e.file, bytes: PNG })), cancelled });
      return { status: cancelled ? 'cancelled' : 'completed', failure: null, totals: null };
    };
    return { ...s0, ids, store, ex: `${base}/${s0.id}/playwright` };
  };

  it('Heal: the Healer agent is off by default; when on it is offered only after failed tests and is started by one typed name and nothing else', async () => {
    const off = await execSetup();
    const none = await off.s.ok('GET', `${off.ex}/heal`);
    assert.deepEqual([none.enabled, none.visible, none.available], [false, false, false], 'no results yet: not shown');
    assert.equal((await off.s.raw('POST', `${off.ex}/heal`, { typedName: 'Pat' })).status, 409, 'refused while the agent is off');
    const healerRuns: unknown[] = [];
    const { s, ids, store, ex, id } = await execSetup({ healerAgent: { run: async (req: unknown) => { healerRuns.push(req); return { ok: false, failure: { kind: 'timeout', message: 'too slow' }, files: [], report: '', agentSha256: null, model: null, costUsd: null, turns: null, durationMs: 1, toolCalls: 0, guard: { allowed: 0, denied: 0, denials: [] } }; } } });
    const url = `${ex}/heal`;
    const before = await s.ok('GET', url);
    assert.deepEqual([before.enabled, before.available], [true, false], 'no results yet');
    assert.equal((await s.raw('POST', url, { typedName: 'Pat' })).status, 409);
    // a run in which the one test failed
    const planSha = store.readState(ids)!.plan!.sha256;
    const r = await store.begin(ids, 'run', store.read(ids).revision);
    await store.completeRun(ids, r.token, { results: JSON.stringify({ planSha256: planSha, endedAt: new Date().toISOString(), evidence: [], tests: [{ testId: 'T001', file: 'a.spec.ts', title: 'TC-001 | ADO not published | t', caseId: 'TC-001', status: 'failed', error: 'strict mode violation' }] }), evidence: [] });
    const after = await s.ok('GET', url);
    assert.deepEqual([after.available, after.failed.map((f: Json) => f.caseId)], [true, ['TC-001']]);
    for (const body of [{}, { typedName: 1 }, { typedName: 'Pat', file: 'a.spec.ts' }, { typedName: 'Pat', cases: ['TC-001'] }, { typedName: 'x'.repeat(201) }]) assert.equal((await s.raw('POST', url, body)).status, 400, JSON.stringify(body).slice(0, 60));
    assert.equal((await s.raw('POST', url, { typedName: 'Pat' }, { csrf: false })).status, 403);
    assert.equal((await s.raw('POST', url, { typedName: 'Pat' }, { auth: false })).status, 401);
    assert.equal((await s.raw('POST', url, { typedName: 'Pat' }, { origin: 'http://evil.example' })).status, 403);
    assert.equal((await s.raw('POST', url, { typedName: 'Pat' }, { host: 'evil.example' })).status, 421);
    assert.equal((await s.raw('POST', url, { typedName: 'Pat' }, { project: 'sandbox' })).status, 409);
    assert.equal((await s.raw('GET', url, undefined, { auth: false })).status, 401);
    assert.equal((await s.raw('POST', `${base}/not-an-id/playwright/heal`, { typedName: 'Pat' })).status, 400);
    assert.equal((await s.raw('POST', `${base}/ES20260101T000000Z-ffffff/playwright/heal`, { typedName: 'Pat' })).status, 404);
    assert.equal((await s.ok('GET', '/api/jobs')).filter((j: Json) => j.kind === 'execution-playwright-execute').length, 0, 'every refusal happened before anything was queued');
    // one valid request queues one job (the same kind as Execute, so Save Plan and Execute exclude it); the agent runs outside it only when signed in
    const job = await s.raw('POST', url, { typedName: 'Pat' });
    assert.equal(job.status, 202);
    assert.equal(job.json.kind, 'execution-playwright-execute');
    assert.equal((await s.raw('POST', url, { typedName: 'Pat' })).status, 409, 'a second job for the story is refused while the first is active');
    await s.waitJob(job.json.jobId);
    assert.ok(store.reusableTests(ids), 'the earlier tests are still recorded after a heal that failed');
    assert.equal(id, ids.executionId);
    void healerRuns;
  });

  it('Execute refuses before queuing: strict body, typed name, readiness, token, session, CSRF, Host, Origin, project and bad IDs', async () => {
    const { s, id, store, ids, ex } = await execSetup();
    const url = `${ex}/execute`;
    assert.equal((await s.ok('GET', `${base}/${id}/playwright`)).executeReady, true, 'the backend reports Execute ready');
    for (const body of [{}, { typedName: 1 }, { typedName: 'Pat', environment: 'qastage' }, { typedName: 'Pat', cases: ['TC-001'] }, { typedName: 'Pat', generationId: 'G001' }, { typedName: 'x'.repeat(201) }]) assert.equal((await s.raw('POST', url, body)).status, 400, JSON.stringify(body).slice(0, 60));
    assert.equal((await s.raw('POST', url, { typedName: '   ' })).status, 400, 'a blank name is refused');
    assert.equal((await s.raw('POST', url, { typedName: 'Pat' }, { csrf: false })).status, 403);
    assert.equal((await s.raw('POST', url, { typedName: 'Pat' }, { auth: false })).status, 401);
    assert.equal((await s.raw('POST', url, { typedName: 'Pat' }, { origin: 'http://evil.example' })).status, 403);
    assert.equal((await s.raw('POST', url, { typedName: 'Pat' }, { host: 'evil.example' })).status, 421);
    assert.equal((await s.raw('POST', url, { typedName: 'Pat' }, { project: 'sandbox' })).status, 409);
    assert.equal((await s.raw('GET', `${ex}/results`, undefined, { project: 'sandbox' })).status, 409);
    assert.equal((await s.raw('POST', `${ex}/report`, {}, { project: 'sandbox' })).status, 409);
    assert.equal((await s.raw('GET', `${base}/${id}/playwright-report.pdf`, undefined, { project: 'sandbox' })).status, 409);
    assert.equal((await s.raw('GET', `${ex}/results`, undefined, { auth: false })).status, 401);
    assert.equal((await s.raw('POST', `${base}/not-an-id/playwright/execute`, { typedName: 'Pat' })).status, 400);
    assert.equal((await s.raw('POST', `/api/stories/${STORY}/runs/not-a-run/execute/execution-stories/${id}/playwright/execute`, { typedName: 'Pat' })).status, 400);
    assert.equal((await s.raw('POST', `${base}/ES20260101T000000Z-ffffff/playwright/execute`, { typedName: 'Pat' })).status, 404);
    assert.equal((await s.raw('GET', `${base}/not-an-id/playwright-report.pdf`)).status, 400);
    assert.equal((await s.ok('GET', '/api/jobs')).filter((j: Json) => j.kind === 'execution-playwright-execute').length, 0, 'nothing was queued');
    assert.equal(xmode.runs, 0);
    // not ready: a stale plan is refused with 409 and nothing is queued
    const dir = path.join(s.config.artifactRoot, String(STORY), RUN_A, 'execute', id);
    const file = path.join(dir, 'execution_plan.json');
    const story = JSON.parse(readFileSync(file, 'utf8')); story.execution_story.summary = 'A changed summary.'; writeFileSync(file, JSON.stringify(story));
    assert.equal((await s.ok('GET', `${base}/${id}/playwright`)).executeReady, false);
    assert.equal((await s.raw('POST', url, { typedName: 'Pat' })).status, 409);
    assert.equal(store.read(ids).busy, null);
    assert.equal(xmode.runs, 0);
  });

  it('Execute is not offered before a plan is saved', async () => {
    const early = await setup();
    const v = await early.s.ok('GET', early.url);
    assert.deepEqual([v.executeReady, v.executeNote], [false, 'Save the plan first.']);
    assert.equal((await early.s.raw('POST', `${early.url}/execute`, { typedName: 'Pat' })).status, 409);
  });

  it('one Execute job generates (reusing the valid tests), runs and reports; the results, outcomes and downloads are available and protected', async () => {
    const { s, id, dir, ex, ids, store } = await execSetup();
    const job = await s.ok('POST', `${ex}/execute`, { typedName: 'Pat Typed' });
    assert.equal(job.kind, 'execution-playwright-execute');
    const done = await s.waitJob(job.jobId);
    assert.equal(done.state, 'completed', JSON.stringify(done));
    assert.deepEqual([done.result.status, done.result.phase, done.result.generation, done.result.run, done.result.report.state], ['completed', 'report', 'reused', 'completed', 'generated']);
    assert.equal(xmode.runs, 1);
    assert.deepEqual(readdirSync(dir).sort(), ['debug', 'execution_plan.json', 'plan.md', 'playwright-evidence', 'playwright-report.html', 'playwright-report.pdf', 'playwright-results.json', 'playwright-state.json', 'story_context.json', 'tests']);
    assert.ok(done.logs.some((l: Json) => String(l.message).startsWith('[Execute] Step 1 of 3')));
    assert.ok(done.logs.some((l: Json) => String(l.message).startsWith('[Execute] Step 3 of 3')));
    assert.ok(!JSON.stringify(done).includes('Pat Typed'), 'the typed name is not in the job');
    const r = await s.ok('GET', `${ex}/results`);
    assert.deepEqual([r.available, r.forCurrentPlan, r.report.state, r.run.status], [true, true, 'fresh', 'completed']);
    assert.deepEqual(r.cases.map((c: Json) => [c.caseId, c.outcome]), [['TC-001', 'Passed']]);
    assert.deepEqual(r.counts.cases, { Passed: 1, Failed: 0, Blocked: 0, 'Not Verified': 0 });
    for (const [kind, type] of [['html', 'text/html'], ['pdf', 'application/pdf']] as const) {
      const d = await s.raw('GET', `${base}/${id}/playwright-report.${kind}`);
      assert.equal(d.status, 200);
      assert.match(String(d.headers['content-type']), new RegExp(type.replace('/', '\\/')));
      assert.match(String(d.headers['content-disposition']), new RegExp(`attachment; filename="playwright-report\\.${kind}"`));
      assert.equal(d.headers['x-content-type-options'], 'nosniff');
      assert.match(String(d.headers['content-security-policy']), /sandbox; default-src 'none'/);
      assert.match(String(d.headers['cache-control']), /no-store/);
      assert.equal((await s.raw('GET', `${base}/${id}/playwright-report.${kind}`, undefined, { auth: false })).status, 401);
    }
    assert.equal((await s.raw('GET', `${base}/${id}/playwright-report.docx`)).status, 404);
    const html = (await s.raw('GET', `${base}/${id}/playwright-report.html`)).text;
    assert.match(html, /Playwright Execution Report/);
    assert.ok(!html.includes('Pat Typed') && !html.includes('Zq7!synthetic-pass-9') && !html.includes('qa.automation@example.org'));
    assert.equal(store.read(ids).status, 'completed');
    // A finished report that no longer matches the results is not served; it is made again on request without a test run.
    const state = readFileSync(path.join(dir, 'playwright-state.json'), 'utf8');
    writeFileSync(path.join(dir, 'playwright-report.pdf'), Buffer.from('%PDF-1.7 replaced\n'));
    assert.equal((await s.raw('GET', `${base}/${id}/playwright-report.pdf`)).status, 409);
    assert.equal((await s.ok('GET', `${ex}/results`)).report.state, 'invalid');
    const again = await s.ok('POST', `${ex}/report`, {});
    assert.equal(again.state, 'fresh');
    assert.equal(xmode.runs, 1, 'regenerating the report started no test');
    assert.equal(readFileSync(path.join(dir, 'playwright-state.json'), 'utf8'), state, 'the state is unchanged');
    assert.equal((await s.raw('GET', `${base}/${id}/playwright-report.pdf`)).status, 200);
    assert.equal((await s.raw('POST', `${ex}/report`, { x: 1 })).status, 400);
  });

  it('a report failure keeps the results, finishes with a warning, and Generate report works without running a test', async () => {
    const { s, id, dir, ex } = await execSetup();
    xmode.renderFails = true;
    const done = await s.waitJob((await s.ok('POST', `${ex}/execute`, { typedName: 'Pat' })).jobId);
    assert.equal(done.state, 'completed');
    assert.equal(done.result.report.state, 'failed');
    assert.match(done.result.report.message, /renderer failed/);
    assert.ok(done.logs.some((l: Json) => l.level === 'warn' && /Generate report/.test(String(l.message))));
    assert.equal(xmode.runs, 1);
    assert.deepEqual(readdirSync(dir).filter((n) => n.startsWith('playwright-report')), []);
    const r = await s.ok('GET', `${ex}/results`);
    assert.deepEqual([r.available, r.report.state], [true, 'none']);
    assert.equal((await s.raw('GET', `${base}/${id}/playwright-report.pdf`)).status, 404);
    assert.equal((await s.raw('POST', `${ex}/report`, {})).status >= 400, true, 'the renderer still fails');
    xmode.renderFails = false;
    assert.equal((await s.ok('POST', `${ex}/report`, {})).state, 'fresh');
    assert.equal(xmode.runs, 1, 'no test was run again');
    assert.equal((await s.raw('GET', `${base}/${id}/playwright-report.html`)).status, 200);
  });

  it('a failed run is reported as failed, keeps what it had and offers no report when there are no results', async () => {
    const { s, ex, dir } = await execSetup();
    xmode.run = 'failed';
    const done = await s.waitJob((await s.ok('POST', `${ex}/execute`, { typedName: 'Pat' })).jobId);
    assert.equal(done.state, 'failed');
    assert.match(done.error, /Automated sign-in stopped/);
    assert.deepEqual([done.result.run, done.result.report.state], ['failed', 'skipped']);
    assert.deepEqual(readdirSync(dir).filter((n) => n.startsWith('playwright-report') || n === 'playwright-results.json'), []);
    assert.equal((await s.ok('GET', `${ex}/results`)).available, false);
    xmode.run = 'completed';
    assert.equal((await s.waitJob((await s.ok('POST', `${ex}/execute`, { typedName: 'Pat' })).jobId)).state, 'completed', 'the person can run again');
  });

  it('cancelling a running Execute job stores partial results and still makes the report', async () => {
    const { s, ex, id } = await execSetup();
    xmode.run = 'cancel';
    const job = await s.ok('POST', `${ex}/execute`, { typedName: 'Pat' });
    for (let i = 0; i < 100 && xmode.runs === 0; i += 1) await new Promise((r) => setTimeout(r, 20));
    assert.equal(xmode.runs, 1, 'the run started');
    assert.equal((await s.raw('POST', `${ex}/execute`, { typedName: 'Pat' })).status, 409, 'a second Execute is refused while one runs');
    assert.equal((await s.raw('POST', `${ex}/plan`, {})).status, 409, 'Save Plan is refused while Execute runs');
    await s.ok('POST', `/api/jobs/${job.jobId}/cancel`, {});
    const done = await s.waitJob(job.jobId);
    assert.equal(done.state, 'cancelled', JSON.stringify(done));
    assert.deepEqual([done.result.run, done.result.report.state], ['cancelled', 'generated']);
    const r = await s.ok('GET', `${ex}/results`);
    assert.deepEqual([r.run.status, r.run.partial, r.cases[0].outcome, r.report.state], ['cancelled', true, 'Not Verified', 'fresh']);
    assert.equal((await s.raw('GET', `${base}/${id}/playwright-report.pdf`)).status, 200);
  });

});

describe('Review routes: assumption answers (answer, clear) and the export of answers', () => {
  const base = `/api/stories/${STORY}/runs/${RUN_A}/review`;
  const gapOf = (v: Json, id: string) => v.gaps.find((g: Json) => g.gapId === id);
  const assumptionsOf = (v: Json, id: string) => v.cases.find((c: Json) => c.localCaseId === id).assumptions;

  it('clears an answer with DELETE: strict body, revision check, the same story and run scope, and an intact audit', async () => {
    const s = await start();
    writeRun(s.config, RUN_A, assumptionRunOptions());
    writeRun(s.config, RUN_B, assumptionRunOptions());
    let v = await s.ok('GET', base);
    assert.deepEqual(assumptionsOf(v, 'TC-004'), [{ text: ASSUMPTION_REACHABLE, gapId: 'GAP-A-02', answered: false, linked: null }]);
    v = await s.ok('POST', `${base}/gaps/GAP-A-02/answer`, { expectedRevision: v.gapsRevision, answer: 'Yes, from the main navigation.' });
    assert.equal(assumptionsOf(v, 'TC-001')[0].answered, true);
    assert.equal(assumptionsOf(v, 'TC-004')[0].answered, true);
    const rev = v.gapsRevision;
    const staleRes = await s.raw('DELETE', `${base}/gaps/GAP-A-02/answer`, { expectedRevision: rev - 1 });
    assert.equal(staleRes.json?.code, 'stale', `${staleRes.status} ${staleRes.text.slice(0, 300)}`);
    for (const b of [{}, { expectedRevision: rev, answer: '' }, { expectedRevision: -1 }]) assert.equal((await s.raw('DELETE', `${base}/gaps/GAP-A-02/answer`, b)).status, 400, JSON.stringify(b));
    assert.equal((await s.raw('DELETE', `${base}/gaps/NOT-A-GAP/answer`, { expectedRevision: rev })).status, 400);
    assert.equal((await s.raw('DELETE', `${base}/gaps/GAP-A-77/answer`, { expectedRevision: rev })).status, 404);
    assert.equal((await s.raw('DELETE', `${base}/gaps/GAP-A-03/answer`, { expectedRevision: rev })).status, 409, 'nothing to clear');
    assert.equal((await s.raw('DELETE', `${base}/gaps/GAP-A-02/answer`, { expectedRevision: rev }, { csrf: false })).status, 403);
    assert.equal((await s.raw('DELETE', `${base}/gaps/GAP-A-02/answer`, { expectedRevision: rev }, { origin: 'http://attacker.example' })).status, 403);
    // Run B has its own record: clearing there does not reach run A, and run A's answer is untouched.
    const other = `/api/stories/${STORY}/runs/${RUN_B}/review`;
    assert.equal((await s.raw('DELETE', `${other}/gaps/GAP-A-02/answer`, { expectedRevision: (await s.ok('GET', other)).gapsRevision })).status, 409);
    assert.equal(gapOf(await s.ok('GET', base), 'GAP-A-02').answer.text, 'Yes, from the main navigation.');
    v = await s.ok('DELETE', `${base}/gaps/GAP-A-02/answer`, { expectedRevision: rev });
    assert.equal(v.gapsRevision, rev + 1);
    assert.equal(gapOf(v, 'GAP-A-02').answer, null);
    assert.deepEqual(gapOf(v, 'GAP-A-02').answerHistory.map((a: Json) => a.text), ['Yes, from the main navigation.']);
    assert.equal(assumptionsOf(v, 'TC-001')[0].answered, false);
    const audit = await s.ok('GET', `${base}/audit`);
    assert.equal(audit.chainValid, true);
    assert.equal(audit.entries.at(-1).action, 'gap-answer-cleared');
  });

  it('answers leave case approvals, content and coverage alone; the import export carries them, the plain export does not change', async () => {
    const s = await start();
    let w = await workspace(s, RUN_A, assumptionRunOptions());
    w = await approveCase(s, w, 'TC-001');
    w = await approveCase(s, w, 'TC-005');
    const casesBefore = w.workspace.cases.map((c: Json) => [c.localCaseId, c.revision, c.contentHash, c.state]);
    const plainBefore = (await s.raw('GET', `${runBase}/workspace/export.csv`)).text;
    let v = await s.ok('GET', base);
    const coverageBefore = v.coverage;
    let csv = (await s.raw('GET', `${runBase}/workspace/export.csv?profile=import`)).text;
    assert.match(csv, /<b>Assumption:<\/b> The widget page is reachable for a signed-in user\.<br><b>Answer:<\/b> Unanswered\./);
    assert.match(csv, /<b>Assumption:<\/b> The size threshold for a large widget is not stated\.<br><b>Answer:<\/b> Unanswered\./, 'a case assumption is answerable too');
    assert.ok(!csv.includes('Test data exists.'), 'an assumption no exported case depends on is not written');
    v = await s.ok('POST', `${base}/gaps/GAP-A-02/answer`, { expectedRevision: v.gapsRevision, answer: 'Yes, from the main navigation.' });
    assert.deepEqual(v.coverage, coverageBefore, 'coverage is unchanged by an answer');
    csv = (await s.raw('GET', `${runBase}/workspace/export.csv?profile=import`)).text;
    assert.match(csv, /<b>Answer:<\/b> Yes, from the main navigation\./);
    assert.equal((await s.raw('GET', `${runBase}/workspace/export.csv`)).text, plainBefore, 'the original export has no description column and is unchanged');
    const after = await s.ok('GET', `${runBase}/workspace`);
    assert.deepEqual(after.workspace.cases.map((c: Json) => [c.localCaseId, c.revision, c.contentHash, c.state]), casesBefore);
    // An answer that names a local case ID would put it into Azure DevOps text: the case is left out of the import, with the reason.
    await s.ok('POST', `${base}/gaps/GAP-A-03/answer`, { expectedRevision: v.gapsRevision, answer: 'As TC-004 shows, two seconds.' });
    const summary = await s.ok('GET', `${runBase}/workspace/export`);
    assert.deepEqual(summary.included, ['TC-005']);
    assert.match(summary.skipped.find((x: Json) => x.localCaseId === 'TC-001').reason, /assumption answer.*TC-004/);
    assert.equal(s.fake.requests.length, 0, 'no ADO request');
  });
  it('links a case dependency to an assumption and removes the link: strict bodies, revision check, scope, audit, and the import export follows the link', async () => {
    const s = await start();
    let w = await workspace(s, RUN_A, assumptionRunOptions());
    w = await approveCase(s, w, 'TC-005');
    const dependency = 'The size threshold for a large widget is not stated.';
    let v = await s.ok('GET', base);
    v = await s.ok('POST', `${base}/gaps/GAP-A-01/answer`, { expectedRevision: v.gapsRevision, answer: 'The owner seeds the data.' });
    const rev = v.gapsRevision;
    for (const b of [{ expectedRevision: rev, localCaseId: 'TC-005', dependency }, { expectedRevision: rev, localCaseId: 'TC-5', dependency, gapId: 'GAP-A-01' }, { expectedRevision: rev, localCaseId: 'TC-005', dependency, gapId: 'GAP-A-01', extra: 1 }]) {
      assert.equal((await s.raw('POST', `${base}/assumption-links`, b)).status, 400, JSON.stringify(b));
    }
    assert.equal((await s.raw('POST', `${base}/assumption-links`, { expectedRevision: rev, localCaseId: 'TC-005', dependency, gapId: 'GAP-U-01' })).status, 400, 'only an assumption');
    assert.equal((await s.raw('POST', `${base}/assumption-links`, { expectedRevision: rev, localCaseId: 'TC-003', dependency, gapId: 'GAP-A-01' })).status, 404, 'not a dependency of that case');
    assert.equal((await s.raw('POST', `${base}/assumption-links`, { expectedRevision: rev - 1, localCaseId: 'TC-005', dependency, gapId: 'GAP-A-01' })).json?.code, 'stale');
    assert.equal((await s.raw('POST', `${base}/assumption-links`, { expectedRevision: rev, localCaseId: 'TC-005', dependency, gapId: 'GAP-A-01' }, { csrf: false })).status, 403);
    v = await s.ok('POST', `${base}/assumption-links`, { expectedRevision: rev, localCaseId: 'TC-005', dependency, gapId: 'GAP-A-01' });
    const tc5 = v.cases.find((c: Json) => c.localCaseId === 'TC-005').assumptions[0];
    assert.deepEqual([tc5.gapId, tc5.answered, tc5.linked.gapId, tc5.linked.by], ['GAP-A-01', true, 'GAP-A-01', ACTOR]);
    const csv = (await s.raw('GET', `${runBase}/workspace/export.csv?profile=import`)).text;
    assert.match(csv, /<b>Assumption:<\/b> The size threshold for a large widget is not stated\.<br><b>Answer:<\/b> The owner seeds the data\./, 'the export follows the link');
    assert.equal((await s.raw('DELETE', `${base}/assumption-links`, { expectedRevision: v.gapsRevision, localCaseId: 'TC-005' })).status, 400);
    v = await s.ok('DELETE', `${base}/assumption-links`, { expectedRevision: v.gapsRevision, localCaseId: 'TC-005', dependency });
    assert.equal(v.cases.find((c: Json) => c.localCaseId === 'TC-005').assumptions[0].gapId, 'GAP-D-01');
    assert.equal((await s.raw('DELETE', `${base}/assumption-links`, { expectedRevision: v.gapsRevision, localCaseId: 'TC-005', dependency })).status, 409, 'no link to remove');
    const audit = await s.ok('GET', `${base}/audit`);
    assert.equal(audit.chainValid, true);
    assert.deepEqual(audit.entries.filter((e: Json) => e.action.startsWith('assumption-')).map((e: Json) => e.action), ['assumption-linked', 'assumption-unlinked']);
    assert.equal(s.fake.requests.length, 0, 'no ADO request');
  });
});

// ------------------------------------------------------------------------------------------ P.1: one Workspace, several Gatekeeper projects

describe('P.1 multi-project Workspace: SM1 and the test-only sandbox project in one Workspace', () => {
  const SANDBOX_ADO = { SANDBOX_ADO_ORG: 'SandboxOrg', SANDBOX_ADO_PROJECT: 'SandboxProject' };
  const both = (extra: Opts = {}) => start({ projects: [{ project: sandboxContext(), env: SANDBOX_ADO }], ...extra });

  it('routes each request to its project by header (event streams by ?project=); no header is the starting project; a project it does not serve is refused', async () => {
    const s = await both();
    assert.equal((await s.ok('GET', '/api/settings')).project.id, 'sm1', 'no header: the starting project');
    assert.equal((await s.raw('GET', '/api/settings', undefined, { project: 'sm1' })).json.project.id, 'sm1');
    const sandbox = await s.raw('GET', '/api/settings', undefined, { project: 'Sandbox' });
    assert.equal(sandbox.status, 200, sandbox.text);
    assert.equal(sandbox.json.project.id, 'sandbox');
    for (const bad of ['nope', '../sm1', 'sm1;sandbox', '']) {
      const r = await s.raw('GET', '/api/settings', undefined, { project: bad });
      assert.equal(r.status, 409, bad);
      assert.equal(r.json.code, 'project-mismatch', bad);
    }
    assert.equal((await s.raw('GET', '/api/jobs/Jabcdef/events?project=nope')).status, 409);
    assert.equal((await s.raw('GET', '/api/jobs/Jabcdef/events?project=sandbox')).status, 404, 'routed to the sandbox, which has no such job');
    // The session, CSRF and origin checks still apply to every project.
    assert.equal((await s.raw('GET', '/api/settings', undefined, { project: 'sandbox', auth: false })).status, 401);
    assert.equal((await s.raw('POST', '/api/story/resolve', { input: '1001' }, { project: 'sandbox', csrf: false })).status, 403);
  });

  it('gives each project its own configuration, knowledge, ADO target, artifact root and runs, also for identical story and run IDs', async () => {
    const s = await both();
    const sm1 = await s.ok('GET', '/api/settings');
    const sb = (await s.raw('GET', '/api/settings', undefined, { project: 'sandbox' })).json;
    assert.deepEqual([sm1.storyScope.organization, sb.storyScope.organization], ['ExampleOrg', 'SandboxOrg'], 'each project has its own ADO organization');
    assert.notEqual(sm1.artifactRoot, sb.artifactRoot);
    assert.notDeepEqual(sm1.project.applications, sb.project.applications);
    const sandboxConfig = s.projectConfigs.sandbox;
    assert.equal(sandboxConfig.artifactRoot, path.join(s.root, 'pipeline_artifacts', 'sandbox'));
    assert.notDeepEqual(sandboxConfig.project.knowledge.analysis.map((k) => k.absolute), s.config.project.knowledge.analysis.map((k) => k.absolute));
    // ADO story resolution uses each project's own ADO scope and never the other project's.
    const sandboxUrl = `https://dev.azure.com/SandboxOrg/SandboxProject/_workitems/edit/${STORY}`;
    assert.equal((await s.raw('POST', '/api/story/resolve', { input: sandboxUrl }, { project: 'sandbox' })).status, 200);
    assert.equal((await s.raw('POST', '/api/story/resolve', { input: sandboxUrl })).status, 400, 'SM1 refuses the sandbox ADO organization');
    // The same story and run ID in both projects are two different runs in two artifact roots.
    writeRun(s.config, RUN_A);
    writeRun(sandboxConfig, RUN_A, { status: 'incomplete' });
    const a = await s.ok('GET', `/api/stories/${STORY}/runs/${RUN_A}`);
    const b = (await s.raw('GET', `/api/stories/${STORY}/runs/${RUN_A}`, undefined, { project: 'sandbox' })).json;
    assert.notEqual(a.run.status, b.run.status);
    assert.equal(b.run.status, 'incomplete');
  });

  it('never falls back to another project\'s ADO configuration: a project without its own is unavailable with the reason, and SM1 keeps working', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'sm1-server-'));
    // SM1's ADO settings are present; the sandbox's own are not.
    writeFileSync(path.join(root, '.env'), `ADO_ORG=${TEST_TARGET.organization}\nADO_PROJECT=${TEST_TARGET.project}\n`);
    const s = await start({ root, projects: [{ project: sandboxContext(), lazy: true }] });
    const r = await s.raw('GET', '/api/settings', undefined, { project: 'sandbox' });
    assert.equal(r.status, 503, r.text);
    assert.equal(r.json.code, 'project-unavailable');
    assert.match(r.json.error, /Project "sandbox" has no Azure DevOps configuration: set SANDBOX_ADO_ORG and SANDBOX_ADO_PROJECT/);
    assert.equal((await s.raw('GET', '/api/settings', undefined, { project: 'sandbox' })).status, 503, 'stays unavailable (no retry with other settings)');
    assert.equal((await s.ok('GET', '/api/settings')).project.id, 'sm1');
    // The rule itself: SM1 reads ADO_ORG / ADO_PROJECT(S) unchanged; any other project only its own names.
    const env = { ...TEST_TARGET_ENV, ADO_STORY: '1001' };
    assert.equal(projectAdoEnv(env, s.config.project), env);
    const view = projectAdoEnv({ ...env, SANDBOX_ADO_ORG: 'O', SANDBOX_ADO_PROJECT: 'P' }, sandboxContext());
    assert.deepEqual([view.ADO_ORG, view.ADO_PROJECT, view.ADO_PLAN_ID, view.ADO_STORY], ['O', 'P', undefined, undefined]);
    assert.throws(() => loadConfig({ ADO_ORG: 'ExampleOrg', ADO_PROJECT: 'ExampleProject' }, root, sandboxContext()), /set SANDBOX_ADO_ORG and SANDBOX_ADO_PROJECT/);
  });

  it('runs one shared job queue: jobs keep their project, and listing, reading, cancelling and event streams stay within it', async () => {
    let release = (): void => {};
    const gate = new Promise<void>((r) => { release = r; });
    const s = await both({ run: async () => { await gate; return outcome(null, { ok: false, message: 'stopped by the test' }); } });
    const a = await s.ok('POST', '/api/jobs/generate', { input: String(STORY) });
    const b = (await s.raw('POST', '/api/jobs/generate', { input: String(STORY) }, { project: 'sandbox' })).json;
    assert.equal(a.projectId, 'sm1');
    assert.equal(b.projectId, 'sandbox', 'the same story ID in another project is another job');
    assert.equal(b.state, 'queued', 'one queue: the sandbox job waits for the running SM1 job');
    assert.equal((await s.raw('POST', '/api/jobs/generate', { input: String(STORY) }, { project: 'sandbox' })).status, 409, 'a duplicate within the same project is refused');
    assert.deepEqual((await s.ok('GET', '/api/jobs')).map((j: Json) => j.jobId), [a.jobId]);
    assert.deepEqual((await s.raw('GET', '/api/jobs', undefined, { project: 'sandbox' })).json.map((j: Json) => j.jobId), [b.jobId]);
    assert.equal((await s.raw('GET', `/api/jobs/${a.jobId}`, undefined, { project: 'sandbox' })).status, 404, 'no project reads another project\'s job');
    assert.equal((await s.raw('POST', `/api/jobs/${a.jobId}/cancel`, {}, { project: 'sandbox' })).status, 404, 'no project cancels another project\'s job');
    assert.equal((await s.raw('GET', `/api/jobs/${a.jobId}/events?project=sandbox`)).status, 404, 'no project subscribes to another project\'s job');
    assert.equal((await s.raw('POST', `/api/jobs/${b.jobId}/cancel`, {}, { project: 'sandbox' })).json.state, 'cancelled');
    assert.equal((await s.ok('GET', `/api/jobs/${a.jobId}`)).state, 'running', 'cancelling the sandbox job leaves the SM1 job running');
    release();
    await s.waitJob(a.jobId);
    assert.deepEqual(s.jobs.list('sandbox').map((j) => [j.jobId, j.projectId, j.state]), [[b.jobId, 'sandbox', 'cancelled']]);
  });

  it('a job runs with the project it was queued in: its run is written to that project\'s artifact root only', async () => {
    const s = await both({ run: async () => outcome(null, { ok: false, message: 'stopped by the test' }) });
    const job = (await s.raw('POST', '/api/jobs/generate', { input: String(STORY) }, { project: 'sandbox' })).json;
    const done = (await s.raw('GET', `/api/jobs/${job.jobId}`, undefined, { project: 'sandbox' })).json;
    for (let i = 0; i < 200 && ['queued', 'running'].includes((await s.raw('GET', `/api/jobs/${job.jobId}`, undefined, { project: 'sandbox' })).json.state); i += 1) await new Promise((r) => setTimeout(r, 20));
    const finished = (await s.raw('GET', `/api/jobs/${job.jobId}`, undefined, { project: 'sandbox' })).json;
    assert.equal(done.projectId, 'sandbox');
    assert.ok(finished.runId, JSON.stringify(finished));
    assert.ok(existsSync(path.join(s.projectConfigs.sandbox.artifactRoot, String(STORY), finished.runId)), 'the run is in the sandbox root');
    assert.equal(existsSync(path.join(s.config.artifactRoot, String(STORY))), false, 'nothing was written to SM1\'s root');
  });

  it('applies the Workspace-wide settings to every project, also to a project whose routes are built after a change', async () => {
    const s = await both();
    const sandboxConfig = s.projectConfigs.sandbox;
    await s.ok('PUT', '/api/settings/large-context', { enabled: true });
    assert.equal(sandboxConfig.generation.largeContext, false, 'the sandbox routes are not built yet');
    const sb = (await s.raw('GET', '/api/settings', undefined, { project: 'sandbox' })).json;
    assert.equal(sb.largeContext.enabled, true);
    assert.equal(sandboxConfig.generation.largeContext, true, 'built after the change, it gets the current value');
    await s.raw('PUT', '/api/settings/large-context', { enabled: false }, { project: 'sandbox' });
    assert.deepEqual([s.config.generation.largeContext, sandboxConfig.generation.largeContext], [false, false], 'one switch for both');
    await s.raw('PUT', '/api/settings/budget', { unlocked: true }, { project: 'sandbox' });
    assert.equal((await s.ok('GET', '/api/settings')).budget.unlocked, true, 'Unlock budget is Workspace-wide');
    await s.ok('PUT', '/api/settings/budget', { unlocked: false });
  });
});

// ------------------------------------------------------------------------------------------ P.2: the Workspace project selector (server side)

describe('P.2 Workspace project selector: global settings, project list, remembered project, activity and startup', () => {
  const SANDBOX_ADO = { SANDBOX_ADO_ORG: 'SandboxOrg', SANDBOX_ADO_PROJECT: 'SandboxProject' };
  const both = (extra: Opts = {}) => start({ projects: [{ project: sandboxContext(), env: SANDBOX_ADO }], ...extra });
  const globalFile = (root: string) => path.join(root, 'pipeline_artifacts', 'workspace-settings.json');

  it('keeps one Workspace-wide settings file, whatever project the Workspace is started for', async () => {
    const s = await both();
    await s.ok('PUT', '/api/settings/large-context', { enabled: true });
    assert.equal(JSON.parse(readFileSync(globalFile(s.root), 'utf8')).largeContext, true);
    // Started for the sandbox (with SM1 served beside it), the same file and the same values apply.
    const sb = await start({ root: s.root, project: sandboxContext(), env: SANDBOX_ADO, projects: [{ project: defaultProjectContext() }] });
    const view = await sb.ok('GET', '/api/settings');
    assert.equal(view.project.id, 'sandbox');
    assert.equal(view.largeContext.enabled, true);
    assert.equal(view.largeContext.source, 'workspace');
    assert.equal(existsSync(path.join(sb.config.artifactRoot, 'workspace-settings.json')), false);
  });

  it('starts the global file from the earlier SM1 file when it does not exist, and never changes the earlier file', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'sm1-server-'));
    const legacy = path.join(root, 'pipeline_artifacts', 'sm1', 'workspace-settings.json');
    mkdirSync(path.dirname(legacy), { recursive: true });
    const legacyText = `${JSON.stringify({ largeContext: true, updatedBy: 'earlier.person', updatedAt: '2026-12-01T00:00:00.000Z', budget: { unlocked: true, updatedBy: 'earlier.person', updatedAt: '2026-12-02T00:00:00.000Z' } }, null, 2)}\n`;
    writeFileSync(legacy, legacyText);
    const s = await start({ root });
    const view = await s.ok('GET', '/api/settings');
    assert.deepEqual([view.largeContext.enabled, view.largeContext.source, view.largeContext.updatedBy, view.budget.unlocked], [true, 'workspace', 'earlier.person', true]);
    assert.deepEqual(JSON.parse(readFileSync(globalFile(root), 'utf8')), JSON.parse(legacyText), 'the supported values start the global file');
    await s.ok('PUT', '/api/settings/budget', { unlocked: false });
    await s.ok('PUT', '/api/workspace/projects/selected', { project: 'sm1' });
    assert.equal(readFileSync(legacy, 'utf8'), legacyText, 'the earlier file is only read');
    // Once the global file exists, the earlier file is no longer read.
    writeFileSync(legacy, JSON.stringify({ largeContext: false }));
    assert.equal((await (await start({ root })).ok('GET', '/api/settings')).budget.unlocked, false);
    assert.equal((await (await start({ root })).ok('GET', '/api/settings')).largeContext.enabled, true);
  });

  it('lists the served projects with their availability, remembers the selected one and keeps requests without a header on the starting project', async () => {
    const s = await both();
    const view = await s.ok('GET', '/api/workspace/projects');
    assert.deepEqual(view, { startupProject: 'sm1', rememberedProject: null, projects: [{ id: 'sm1', displayName: 'SM1', available: true, problem: null, executionReady: true }, { id: 'sandbox', displayName: 'Test Product', available: true, problem: null, executionReady: true }] });
    assert.equal((await s.raw('GET', '/api/workspace/projects', undefined, { project: 'sandbox' })).json.startupProject, 'sm1', 'Workspace-wide: the header does not matter');
    const chosen = await s.ok('PUT', '/api/workspace/projects/selected', { project: 'Sandbox' });
    assert.equal(chosen.rememberedProject, 'sandbox');
    assert.equal(readRememberedProject(s.root), 'sandbox');
    assert.equal(JSON.parse(readFileSync(globalFile(s.root), 'utf8')).project.updatedBy, ACTOR);
    assert.equal((await s.ok('GET', '/api/settings')).project.id, 'sm1', 'no header: still the starting project');
    assert.equal((await s.raw('PUT', '/api/workspace/projects/selected', { project: 'nope' })).status, 409);
    assert.equal((await s.raw('PUT', '/api/workspace/projects/selected', { project: 'sm1' }, { csrf: false })).status, 403);
    assert.equal((await s.raw('PUT', '/api/workspace/projects/selected', { project: 'sm1', extra: 1 })).status, 400);
    assert.equal(readRememberedProject(s.root), 'sandbox');
  });

  it('shows an unavailable project with its reason and keeps every other project usable', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'sm1-server-'));
    writeFileSync(path.join(root, '.env'), `ADO_ORG=${TEST_TARGET.organization}\nADO_PROJECT=${TEST_TARGET.project}\n`);
    const s = await start({ root, projects: [{ project: sandboxContext(), lazy: true }] });
    const [sm1, sandbox] = (await s.ok('GET', '/api/workspace/projects')).projects;
    assert.equal(sm1.available, true);
    assert.equal(sandbox.available, false);
    assert.match(sandbox.problem, /Product Test Product is not available in this Workspace: .*set SANDBOX_ADO_ORG and SANDBOX_ADO_PROJECT/);
    assert.equal((await s.raw('GET', '/api/settings', undefined, { project: 'sandbox' })).json.code, 'project-unavailable');
    assert.equal((await s.raw('GET', '/api/settings', undefined, { project: 'sm1' })).status, 200);
    assert.equal((await s.ok('PUT', '/api/workspace/projects/selected', { project: 'sandbox' })).rememberedProject, 'sandbox', 'an unavailable project can still be selected, to see why');
  });

  it('reports the shared queue\'s activity Workspace-wide with the owning project and nothing else', async () => {
    let release = (): void => {};
    const gate = new Promise<void>((r) => { release = r; });
    const s = await both({ run: async () => { await gate; return outcome(null, { ok: false, message: 'stopped by the test' }); } });
    assert.deepEqual(await s.ok('GET', '/api/workspace/activity'), { jobs: [] });
    const a = await s.ok('POST', '/api/jobs/generate', { input: String(STORY) });
    const b = (await s.raw('POST', '/api/jobs/analyze', { input: String(STORY) }, { project: 'sandbox' })).json;
    const expected = { jobs: [{ projectId: 'sm1', projectName: 'SM1', kind: 'generate', state: 'running' }, { projectId: 'sandbox', projectName: 'Test Product', kind: 'analyze', state: 'queued' }] };
    assert.deepEqual(await s.ok('GET', '/api/workspace/activity'), expected);
    assert.deepEqual((await s.raw('GET', '/api/workspace/activity', undefined, { project: 'sandbox' })).json, expected, 'the same from every project');
    await s.raw('POST', `/api/jobs/${b.jobId}/cancel`, {}, { project: 'sandbox' });
    release();
    await s.waitJob(a.jobId);
    assert.deepEqual(await s.ok('GET', '/api/workspace/activity'), { jobs: [] });
  });

  it('routes a GET the browser makes itself (a download or an image) by ?project=, and never routes a write by it', async () => {
    const s = await both();
    writeRun(s.projectConfigs.sandbox, RUN_A, { status: 'incomplete' });
    assert.deepEqual((await s.raw('GET', `/api/stories/${STORY}/runs?project=sandbox`)).json.map((r: Json) => r.runId), [RUN_A]);
    assert.deepEqual((await s.ok('GET', `/api/stories/${STORY}/runs`)), [], 'no header, no query: the starting project');
    assert.equal((await s.raw('GET', `/api/stories/${STORY}/runs?project=nope`)).status, 409);
    assert.equal((await s.raw('GET', `/api/stories/${STORY}/runs?project=sm1`, undefined, { project: 'sandbox' })).json.length, 1, 'the header wins');
    const write = await s.raw('POST', '/api/story/resolve?project=sandbox', { input: `https://dev.azure.com/SandboxOrg/SandboxProject/_workitems/edit/${STORY}` });
    assert.equal(write.status, 400, 'a write without a header is the starting project\'s, whatever its query says');
  });

  it('starts with the explicit project, else the remembered registered project that loads, else SM1, and never fails on a remembered project', () => {
    const registry = sandboxRegistry();
    const sandbox = registry.resolve('sandbox');
    const loaded = { loaded: true } as unknown as GatekeeperConfig;
    const load = () => loaded;
    const broken = () => { throw new Error('Project "sandbox" has no Azure DevOps configuration'); };
    assert.equal(chooseStartupProject({ explicit: registry.resolve('sm1'), remembered: 'sandbox', registry, load }).project.id, 'sm1', 'an explicit --project wins');
    const remembered = chooseStartupProject({ remembered: 'sandbox', registry, load });
    assert.deepEqual([remembered.project, remembered.config, remembered.notice], [sandbox, loaded, null]);
    assert.deepEqual([chooseStartupProject({ remembered: null, registry, load }).project.id, chooseStartupProject({ remembered: 'sm1', registry, load }).project.id], ['sm1', 'sm1']);
    const gone = chooseStartupProject({ remembered: 'retired-project', registry, load });
    assert.equal(gone.project.id, 'sm1');
    assert.match(gone.notice!, /"retired-project" is not registered; starting with SM1/);
    const unavailable = chooseStartupProject({ remembered: 'sandbox', registry, load: broken });
    assert.equal(unavailable.project.id, 'sm1');
    assert.equal(unavailable.config, undefined);
    assert.match(unavailable.notice!, /remembered project Test Product is not available \(Project "sandbox" has no Azure DevOps configuration\); starting with SM1/);
  });
});

// ------------------------------------------------------------------------------------------ P.3: the company products and the shared ADO configuration

describe('P.3 products: SM1, Nova, Cozeva and UDP in one Workspace with the shared Azure DevOps configuration', () => {
  // The shared configuration every product uses (owner decision P.3): one organization, Portfolio (listed first, so the default) and Sandbox.
  const SHARED_ADO = { ADO_ORG: 'Vatica', ADO_PROJECT: '', ADO_PLAN_ID: '', ADO_PLAN_NAME: '', ADO_PROJECTS: 'Portfolio,Sandbox' };
  const ADO_PROJECTS = ['Portfolio', 'Sandbox'];
  const PRODUCTS = ['sm1', 'nova', 'cozeva', 'udp'];
  const services = () => Object.fromEntries(ADO_PROJECTS.map((project) => [project.toLowerCase(), {
    tmConfig: { organization: 'Vatica', project, planId: 700, expectedPlanName: `${project} Plan`, pat: FAKE_PAT, allowWrites: false } as TestManagementConfig,
    client: new AdoClient({ organization: 'Vatica', project, pat: FAKE_PAT }, { fetch: new PublishFake().fetch as typeof fetch, sleep: async () => {} }),
  }]));
  const products = (extra: Opts = {}) => start({
    env: SHARED_ADO, projectServices: services(),
    projects: ['nova', 'cozeva', 'udp'].map((id) => ({ project: realProjectRegistry().resolve(id), projectServices: services() })), ...extra,
  });
  const as = (product: string) => (product === 'sm1' ? {} : { project: product });
  const urlOf = (adoProject: string) => `https://dev.azure.com/Vatica/${adoProject}/_workitems/edit/${STORY}`;
  type S = Awaited<ReturnType<typeof products>>;
  const configOf = (s: S, product: string) => (product === 'sm1' ? s.config : s.projectConfigs[product]);

  it('the product list holds only the company products; Portfolio and Sandbox are ADO projects of every product, Portfolio first (the default)', async () => {
    const s = await products();
    const view = await s.ok('GET', '/api/workspace/projects');
    assert.deepEqual(view.projects.map((p: Json) => [p.id, p.displayName, p.available, p.executionReady]), [['sm1', 'SM1', true, true], ['nova', 'Nova', true, false], ['cozeva', 'Cozeva', true, false], ['udp', 'UDP', true, false]]);
    for (const product of PRODUCTS) {
      const settings = (await s.raw('GET', '/api/settings', undefined, as(product))).json;
      assert.equal(settings.project.id, product);
      assert.deepEqual(settings.adoProjects, [{ project: 'Portfolio' }, { project: 'Sandbox' }], product);
      assert.equal(settings.storyScope.organization, 'Vatica', product);
      assert.deepEqual(settings.project.adoConfiguration, { source: 'shared', settings: ['ADO_ORG', 'ADO_PROJECTS (or ADO_PROJECT)'] }, product);
      assert.equal(settings.project.onboarding.executionReady, product === 'sm1', product);
      if (product !== 'sm1') assert.match(settings.project.onboarding.items.join(' '), /No execution environment is set up yet[\s\S]*has no product mapping yet[\s\S]*knowledge\/analysis\.md still has onboarding placeholders/, product);
    }
    assert.deepEqual((await s.ok('GET', '/api/settings')).project.onboarding, { executionReady: true, items: [] }, 'SM1 is complete');
  });

  it('every product reads stories from either ADO project; the same story ID keeps an independent local history per product', async () => {
    const sent: string[] = [];
    const s = await products({ run: async (req) => { sent.push(JSON.stringify(req)); return outcome(null, { ok: false, message: 'stopped by the test' }); } });
    for (const product of PRODUCTS) {
      for (const adoProject of ADO_PROJECTS) {
        const r = await s.raw('POST', '/api/story/resolve', { input: urlOf(adoProject) }, as(product));
        assert.equal(r.status, 200, `${product} ${adoProject}: ${r.text}`);
        assert.equal(r.json.project, adoProject, `${product} ${adoProject}`);
      }
    }
    // The same story, generated through Nova from Sandbox and through Cozeva from Portfolio: two runs in two product roots.
    const jobIn = async (product: string, adoProject: string) => {
      const job = (await s.raw('POST', '/api/jobs/generate', { input: urlOf(adoProject) }, as(product))).json;
      for (let i = 0; i < 200; i += 1) {
        const j = (await s.raw('GET', `/api/jobs/${job.jobId}`, undefined, as(product))).json;
        if (!['queued', 'running'].includes(j.state)) return j;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error('job did not finish');
    };
    const nova = await jobIn('nova', 'Sandbox');
    assert.match(sent.at(-1)!, /organization \\"Vatica\\", project \\"Sandbox\\"/, 'the Nova job reads the story from Sandbox');
    const cozeva = await jobIn('cozeva', 'Portfolio');
    assert.match(sent.at(-1)!, /organization \\"Vatica\\", project \\"Portfolio\\"/, 'the Cozeva job reads the story from Portfolio');
    assert.ok(existsSync(path.join(configOf(s, 'nova').artifactRoot, String(STORY), nova.runId)));
    assert.ok(existsSync(path.join(configOf(s, 'cozeva').artifactRoot, String(STORY), cozeva.runId)));
    const storiesOf = async (product: string) => (await s.raw('GET', '/api/stories', undefined, as(product))).json.map((r: Json) => r.storyId);
    assert.deepEqual(await storiesOf('nova'), [STORY]);
    assert.deepEqual(await storiesOf('cozeva'), [STORY]);
    assert.deepEqual(await storiesOf('udp'), []);
    assert.deepEqual(readdirSync(path.join(configOf(s, 'nova').artifactRoot, String(STORY))), [nova.runId], 'Nova holds only its own run of the story');
    assert.deepEqual(readdirSync(path.join(configOf(s, 'cozeva').artifactRoot, String(STORY))), [cozeva.runId], 'Cozeva holds only its own run of the story');
    assert.equal(existsSync(path.join(s.config.artifactRoot, String(STORY))), false, 'nothing in SM1\'s history');
    assert.deepEqual(new Set(PRODUCTS.map((p) => configOf(s, p).artifactRoot)).size, 4);
  });

  it('keeps each product\'s own knowledge and reference library', async () => {
    const s = await products();
    const knowledge = PRODUCTS.map((p) => configOf(s, p).project.knowledge.analysis.map((k) => k.absolute).join());
    assert.equal(new Set(knowledge).size, 4);
    for (const p of ['nova', 'cozeva', 'udp']) assert.ok(knowledge[PRODUCTS.indexOf(p)].includes(path.join('projects', p, 'knowledge')), p);
    const libraries = await Promise.all(PRODUCTS.map(async (p) => (await s.raw('GET', '/api/library', undefined, as(p))).json));
    assert.deepEqual(libraries.map((l) => l.project), PRODUCTS);
    assert.equal(new Set(libraries.map((l) => l.folder)).size, 4, 'one library folder per product');
  });

  it('selects the publication destination independently of the story\'s source ADO project and of the product', async () => {
    const s = await products();
    writeRun(configOf(s, 'udp'), RUN_A, { adoProject: 'Sandbox' });
    const target = `/api/stories/${STORY}/runs/${RUN_A}/ado-target`;
    assert.equal((await s.raw('GET', target, undefined, as('udp'))).json.project, 'Sandbox', 'the story\'s own ADO project');
    assert.equal((await s.raw('GET', target, undefined, { ...as('udp'), publishProject: 'Portfolio' })).json.project, 'Portfolio', 'another destination');
    const elsewhere = await s.raw('GET', target, undefined, as('nova'));
    assert.ok(elsewhere.status >= 400 && elsewhere.status < 500, `the run is UDP's only: ${elsewhere.status}`);
  });

  it('refuses execution of a product whose execution is not set up, with the existing checks; its other workflows are unaffected', async () => {
    const s = await products();
    writeRun(configOf(s, 'cozeva'), RUN_A, { adoProject: 'Portfolio' });
    const plan = await s.raw('POST', `/api/stories/${STORY}/runs/${RUN_A}/execute/plan`, { environment: 'devtest' }, as('cozeva'));
    assert.equal(plan.status, 400, plan.text);
    assert.match(plan.json.error, /devtest/i);
    const story = await s.raw('POST', `/api/stories/${STORY}/runs/${RUN_A}/execute/execution-stories`, {}, as('cozeva'));
    assert.ok(story.status >= 400 && story.status < 500, story.text);
    assert.equal((await s.raw('GET', `/api/stories/${STORY}/runs/${RUN_A}`, undefined, as('cozeva'))).status, 200, 'the run itself is usable');
    const settings = (await s.raw('GET', '/api/settings', undefined, as('cozeva'))).json;
    assert.deepEqual(settings.project.environments.map((e: Json) => [e.id, e.selectable]), [['devtest', false], ['qastage', false], ['production', false]]);
  });

  it('a product with its own ADO override never uses the shared settings, and without one never needs any of its own', () => {
    const nova = realProjectRegistry().resolve('nova');
    assert.equal(nova.adoSettings, null);
    const env = { ...SHARED_ADO, ADO_STORY: '42', ADO_PLAN_ID: '9' };
    const view = projectAdoEnv(env, nova);
    assert.deepEqual([view.ADO_ORG, view.ADO_PROJECTS, view.ADO_STORY, view.ADO_PLAN_ID], ['Vatica', 'Portfolio,Sandbox', undefined, undefined], 'shared target; SM1\'s default story and plan settings are SM1\'s only');
    assert.deepEqual(loadConfig(env, mkdtempSync(path.join(os.tmpdir(), 'gk-nova-')), nova).targets.map((t) => t.project), ['Portfolio', 'Sandbox']);
    const override = projectAdoEnv(env, sandboxContext());
    assert.deepEqual([override.ADO_ORG, override.ADO_PROJECTS], [undefined, undefined], 'an override starts from nothing');
    assert.throws(() => loadConfig(env, mkdtempSync(path.join(os.tmpdir(), 'gk-override-')), sandboxContext()), /set SANDBOX_ADO_ORG and SANDBOX_ADO_PROJECT/);
  });
});
