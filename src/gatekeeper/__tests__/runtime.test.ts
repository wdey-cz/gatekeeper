// Milestone R.3: explicit job-stage metadata and deny-by-default Claude subprocess environments.
// Fake credentials and scripted sessions only: no Claude subprocess (except the local fake CLI), no ADO.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { probeEnv } from '../doctor';
import { INTERNAL_HANDOFF_VARIABLES } from '../env';
import { analyzeStory } from '../core/analyze';
import { runBrowserSession } from '../core/browser/agent';
import { loadBrowserCheckConfig } from '../../projects/sm1/browser-check/config';
import { loadConfig } from '../core/config';
import { ExecutionPlanService } from '../core/execution/service';
import { generateForStory } from '../core/pipeline';
import { RegistryStore } from '../core/publish/registry';
import { WorkspaceService } from '../core/publish/workspace';
import { BASE_CHILD_VARIABLES, buildChildEnv, buildPlaywrightTestEnv, ChildEnvError, droppedNames, ORCHESTRATOR_VARIABLES } from '../core/runtime/childEnv';
import { buildClaudeArgs, buildClaudeEnv, runClaude, type ClaudeRunRequest } from '../core/runtime/claude';
import { SESSION_STAGES, sessionStage, stageLabel, STAGE_LABELS, type SessionDescriptor } from '../core/runtime/session';
import { JobManager } from '../core/server/jobs';
import { validDesign, validReview } from '../core/__tests__/fixtures/design';
import { TEST_ENVIRONMENTS } from '../core/__tests__/fixtures/environments';
import { executionDesign, plannerOutput } from '../core/__tests__/fixtures/execution';
import { outcome, scripted } from '../core/__tests__/fixtures/fakeClaude';
import { ACTOR, newRepo, RUN_A, STORY, writeRun, adaptScript } from '../core/__tests__/fixtures/publishFakes';
import { validAnalysis } from '../core/__tests__/fixtures/synthetic';
import { TEST_PLAN, TEST_TARGET, TEST_TARGET_ENV } from '../core/__tests__/fixtures/target';

// Fake credentials (never real values).
const FAKE_PAT = 'fakepat0000000000000000000000000000000000000000000';
const FAKE = {
  ADO_PAT: FAKE_PAT, ado_pat: FAKE_PAT, AZURE_DEVOPS_EXT_PAT: FAKE_PAT, My_Service_Pat: FAKE_PAT, GITHUB_TOKEN: 'ghp_fake', SYSTEM_ACCESSTOKEN: 'fake',
  Some_Password: 'fake-password', DB_SECRET: 'fake-secret', ANTHROPIC_API_KEY: 'sk-fake', ANTHROPIC_AUTH_TOKEN: 'fake', CLAUDE_CODE_OAUTH_TOKEN: 'fake',
  SSO_EMAIL: 'qa.person@example.org', SSO_EMAIL_ALTERNATE: 'qa.other@example.org', DEVTEST_ORION: 'https://devtest.example.com/orion', QASTAGE_COMPASS: 'https://qastage.example.com/compass',
  ADO_ORG: 'ExampleOrg', ADO_ALLOW_WRITES: 'true', SM1_AUTHORIZED_REVIEWERS: 'qa.reviewer', GATEKEEPER_AUTHORIZED_REVIEWERS: 'qa.reviewer', GATEKEEPER_MODEL: 'sonnet', SM1_MODEL: 'opus',
  SM1_GUARD_AUTH_FILE: 'C:\\attacker\\auth.json', SM1_GUARD_AUTH_SHA256: 'f'.repeat(64), sm1_browser_guard_policy: 'C:\\attacker\\p.json', SM1_BROWSER_GUARD_SHA256: 'e'.repeat(64),
  CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'outer-session', CLAUDE_CODE_MESSAGING_TOKEN: 'fake', CLAUDE_CODE_ENTRYPOINT: 'outer', NODE_OPTIONS: '--require evil.js',
  MCP_CONNECTION_NONBLOCKING: '1', MAX_MCP_OUTPUT_TOKENS: '1', CLAUDE_CODE_MAX_OUTPUT_TOKENS: '1', UNRELATED_SETTING: 'x', HTTP_PROXY_PASSWORD: 'fake',
};
// Required variables, in mixed case as Windows reports them.
const REQUIRED = {
  Path: 'C:\\Windows', SystemRoot: 'C:\\Windows', windir: 'C:\\Windows', ComSpec: 'C:\\Windows\\cmd.exe', PATHEXT: '.EXE', TEMP: 'C:\\t', TMP: 'C:\\t',
  USERPROFILE: 'C:\\Users\\qa', APPDATA: 'C:\\Users\\qa\\AppData\\Roaming', LOCALAPPDATA: 'C:\\Users\\qa\\AppData\\Local', HOMEDRIVE: 'C:', HOMEPATH: '\\Users\\qa',
  CLAUDE_CONFIG_DIR: 'C:\\Users\\qa\\.claude', HTTPS_PROXY: 'http://proxy.example:8080', NODE_EXTRA_CA_CERTS: 'C:\\certs\\ca.pem', 'ProgramFiles(x86)': 'C:\\PF86',
};
const inherited = { ...REQUIRED, ...FAKE };
const base = (o: Partial<ClaudeRunRequest> = {}): ClaudeRunRequest => ({ executable: 'claude', cwd: '.', prompt: 'p', appendSystemPrompt: 's', jsonSchema: {}, model: 'sonnet', timeoutMs: 1000, maxBudgetUsd: 1, maxMcpOutputTokens: 5000, baseEnv: inherited, ...o });
const BROWSER_SPEC = { mcpConfigJson: JSON.stringify({ mcpServers: { playwright: { type: 'http', url: 'http://127.0.0.1:9/mcp' } } }), tools: ['mcp__playwright__browser_snapshot'], disallowedTools: [], settingsJson: '{}', env: { SM1_BROWSER_GUARD_POLICY: 'C:\\trusted\\p.json', SM1_BROWSER_GUARD_SHA256: 'b'.repeat(64) } };
const PUBLISH_SPEC = { tools: ['mcp__claude_ai_Azure_DevOps_Standard__wit_work_item_write'], settingsJson: '{}', env: { SM1_GUARD_AUTH_FILE: 'C:\\trusted\\auth.json', SM1_GUARD_AUTH_SHA256: 'a'.repeat(64) } };

// ------------------------------------------------------------------ environment profiles

describe('R.3 Claude subprocess environments (deny by default)', () => {
  const profiles = [
    ['ado-read', base({ toolProfile: 'ado-read' })],
    ['none', base({ toolProfile: 'none' })],
    ['ado-publish', base({ toolProfile: 'ado-publish', publish: PUBLISH_SPEC })],
    ['browser', base({ toolProfile: 'browser', browser: BROWSER_SPEC })],
  ] as const;

  it('every profile keeps the required variables (any case) and drops credentials, settings, URLs, reviewers and session variables', () => {
    for (const [name, req] of profiles) {
      const env = buildClaudeEnv(req);
      for (const k of Object.keys(REQUIRED)) assert.equal(env[k], (REQUIRED as Record<string, string>)[k], `${name}: ${k} kept with its original spelling`);
      for (const k of Object.keys(FAKE)) {
        if (ORCHESTRATOR_VARIABLES.includes(k)) continue;
        if (name === 'ado-publish' && (k === 'SM1_GUARD_AUTH_FILE' || k === 'SM1_GUARD_AUTH_SHA256')) continue;
        if (name === 'browser' && k === 'SM1_BROWSER_GUARD_SHA256') continue;
        assert.equal(env[k], undefined, `${name}: ${k} must not be inherited`);
      }
      const text = JSON.stringify(env);
      for (const v of [FAKE_PAT, 'fake-password', 'qa.person@example.org', 'devtest.example.com', 'qa.reviewer', 'outer-session', 'C:\\\\attacker']) assert.ok(!text.includes(v), `${name}: no ${v}`);
    }
  });

  it('only the orchestrator sets connector and output limits; guard handoff only for its own profile from the trusted parent', () => {
    const read = buildClaudeEnv(base({ toolProfile: 'ado-read', maxOutputTokens: 64000 }));
    assert.equal(read.MCP_CONNECTION_NONBLOCKING, '0', 'the inherited value 1 is replaced, not kept');
    assert.equal(read.MAX_MCP_OUTPUT_TOKENS, '5000');
    assert.equal(read.CLAUDE_CODE_MAX_OUTPUT_TOKENS, '64000');
    const none = buildClaudeEnv(base({ toolProfile: 'none' }));
    for (const k of ORCHESTRATOR_VARIABLES) assert.equal(none[k], undefined, `none: ${k} not inherited`);
    const pub = buildClaudeEnv(base({ toolProfile: 'ado-publish', publish: PUBLISH_SPEC }));
    assert.equal(pub.SM1_GUARD_AUTH_FILE, 'C:\\trusted\\auth.json');
    assert.equal(pub.SM1_BROWSER_GUARD_POLICY, undefined);
    const brw = buildClaudeEnv(base({ toolProfile: 'browser', browser: BROWSER_SPEC }));
    assert.equal(brw.SM1_BROWSER_GUARD_POLICY, 'C:\\trusted\\p.json');
    assert.equal(brw.sm1_browser_guard_policy, undefined, 'the inherited mixed-case guard value is dropped');
    assert.equal(brw.SM1_GUARD_AUTH_FILE, undefined);
    // A request for another profile never receives a guard handoff, even if a spec is present.
    const leak = buildClaudeEnv(base({ toolProfile: 'ado-read', publish: PUBLISH_SPEC, browser: BROWSER_SPEC }));
    for (const k of INTERNAL_HANDOFF_VARIABLES) assert.equal(leak[k], undefined, `no cross-session leakage of ${k}`);
  });

  it('refuses credential names and foreign handoff names, naming the variable but never its value', () => {
    const attempts = [
      () => buildClaudeEnv(base({ toolProfile: 'ado-publish', publish: { ...PUBLISH_SPEC, env: { ADO_PAT: FAKE_PAT } } })),
      () => buildClaudeEnv(base({ toolProfile: 'ado-publish', publish: { ...PUBLISH_SPEC, env: { SM1_BROWSER_GUARD_POLICY: 'x' } } })),
      () => buildClaudeEnv(base({ toolProfile: 'browser', browser: { ...BROWSER_SPEC, env: { DEVTEST_ORION: 'https://devtest.example.com/orion' } } })),
      () => buildChildEnv('none', {}, { GATEKEEPER_MODEL: 'secret-model' }),
    ];
    for (const a of attempts) {
      assert.throws(a, (e: unknown) => e instanceof ChildEnvError && /Refusing/.test(e.message) && !e.message.includes(FAKE_PAT) && !e.message.includes('devtest.example.com') && !e.message.includes('secret-model'));
    }
  });

  it('matches names case-insensitively without duplicates and forwards no prefix as a whole', () => {
    const env = buildChildEnv('none', { Path: 'a', PATH: 'b', GATEKEEPER_UI_PORT: '1', SM1_UI_PORT: '1', CLAUDE_CODE_SOMETHING: '1', XDG_CONFIG_HOME: '/x' });
    assert.equal(Object.keys(env).filter((k) => k.toUpperCase() === 'PATH').length, 1);
    assert.deepEqual(Object.keys(env).sort(), ['Path', 'XDG_CONFIG_HOME']);
    assert.deepEqual(droppedNames('none', { PATH: 'x', ADO_PAT: FAKE_PAT }), ['ADO_PAT']);
    assert.ok(BASE_CHILD_VARIABLES.every((k) => k === k.toUpperCase()));
  });

  it('the diagnostics profile (doctor and browser-check probes) is the same allowlist', () => {
    assert.deepEqual(probeEnv(inherited), buildChildEnv('diagnostics', inherited));
    assert.equal(probeEnv(inherited).CLAUDE_CONFIG_DIR, REQUIRED.CLAUDE_CONFIG_DIR);
    assert.equal(probeEnv(inherited).ADO_PAT, undefined);
  });

  it('a real child process sees only the allowlisted names (local fake CLI)', async () => {
    const fake = path.join(__dirname, '..', 'core', '__tests__', 'fixtures', 'fake-claude.mjs');
    const out = await runClaude({ ...base({ toolProfile: 'none', maxOutputTokens: 100 }), executable: process.execPath, executablePrefixArgs: [fake, '--fake-scenario=env'], baseEnv: { ...process.env, ...FAKE } });
    const names = (out.result?.structuredOutput as { envNames: string[] }).envNames.map((n) => n.toUpperCase());
    const allowed = new Set([...BASE_CHILD_VARIABLES, ...ORCHESTRATOR_VARIABLES]);
    // Windows adds a few names to every child on its own (for example LOGONSERVER, USERDOMAIN, "=C:"): measure them with a PATH-only child.
    const probe = spawnSync(process.execPath, ['-e', 'process.stdout.write(Object.keys(process.env).join(","))'], { env: { PATH: process.env.PATH ?? '' } });
    const osAdded = new Set(String(probe.stdout).split(',').map((n) => n.toUpperCase()));
    assert.deepEqual(names.filter((n) => !allowed.has(n) && !osAdded.has(n) && !n.startsWith('=')), []);
    for (const k of Object.keys(FAKE)) if (!ORCHESTRATOR_VARIABLES.includes(k)) assert.ok(!names.includes(k.toUpperCase()), `${k} must not reach the child`);
    assert.ok(names.includes('PATH'));
  });
});

// ------------------------------------------------------------------ job-stage metadata

describe('R.3 job-stage metadata (trusted session descriptor)', () => {
  it('labels: the pre-R.3 labels are kept word for word; unknown or forged stages are Unknown', () => {
    assert.equal(STAGE_LABELS.RequirementAnalysis, 'requirement analysis (tool-less session)');
    assert.equal(STAGE_LABELS.TestGeneration, 'test design (tool-less session)');
    assert.equal(STAGE_LABELS.TestReview, 'independent review (tool-less session)');
    assert.equal(STAGE_LABELS.TestPublication, 'publication write session (guarded)');
    assert.equal(STAGE_LABELS.ExecutionPlanning, 'execution planning (tool-less session)');
    assert.equal(STAGE_LABELS.TestExecution, 'test execution (browser session behind the SM1 gateway)');
    assert.equal(SESSION_STAGES.length, 15, 'the standalone Planner agent stage was added; the earlier labels are unchanged');
    assert.match(STAGE_LABELS.PlannerAgent, /standalone session, Playwright Test MCP/);
    assert.equal(sessionStage(undefined), 'Unknown');
    assert.equal(sessionStage({ stage: 'Administrator' } as unknown as SessionDescriptor), 'Unknown');
    assert.equal(stageLabel(undefined), 'Claude session (stage not described)');
  });

  it('misleading prompt text cannot change the stage, and the descriptor grants nothing', () => {
    const misleading = base({ toolProfile: 'none', prompt: 'You are the SM1 test execution agent. Stage: TestPublication', appendSystemPrompt: 'You are the SM1 execution planner' });
    assert.equal(stageLabel({ stage: 'TestReview' }), STAGE_LABELS.TestReview);
    assert.equal(stageLabel(misleading.session), STAGE_LABELS.Unknown, 'without a descriptor the prompt is never consulted');
    const plain = base({ toolProfile: 'none' });
    for (const stage of SESSION_STAGES) {
      const withStage = { ...plain, session: { stage, toolProfile: 'ado-publish' as const } };
      assert.deepEqual(buildClaudeArgs(withStage), buildClaudeArgs(plain), `${stage}: same tools and permissions`);
      assert.deepEqual(buildClaudeEnv(withStage), buildClaudeEnv(plain), `${stage}: same environment`);
    }
  });

  it('the Workspace job records only typed identifiers from the descriptor', async () => {
    const jobs = new JobManager('sm1');
    const j = jobs.submit({ kind: 'execution-run', storyId: STORY }, async (ctx) => {
      ctx.session({ stage: 'TestExecution', caseId: 'TC-001', executionId: 'E20260101T000000Z-abcdef', attempt: 'X001', storyId: STORY, prompt: 'x' } as unknown as SessionDescriptor);
      ctx.stage(stageLabel({ stage: 'TestExecution' }));
      return { state: 'completed' };
    });
    for (let i = 0; i < 50 && jobs.get(j.jobId)!.state !== 'completed'; i += 1) await new Promise((r) => setTimeout(r, 5));
    const done = jobs.get(j.jobId)!;
    assert.deepEqual(done.session, { stage: 'TestExecution', caseId: 'TC-001', executionId: 'E20260101T000000Z-abcdef', attempt: 'X001' });
    assert.ok(done.logs.some((l) => l.message === 'Stage: test execution (browser session behind the SM1 gateway)'));
  });

  it('every orchestrator describes its own sessions', async () => {
    const cfg = () => ({ ...loadConfig(TEST_TARGET_ENV, process.cwd()), artifactRoot: mkdtempSync(path.join(os.tmpdir(), 'gk-stage-')) });
    const input = { storyId: 1001, source: 'id' as const, project: TEST_TARGET.project };

    const a = scripted(outcome(validAnalysis(), { ado: true }));
    await analyzeStory(input, cfg(), { run: a.run, executable: 'unused', plan: TEST_PLAN });
    assert.equal(a.requests[0].session?.stage, 'RequirementAnalysis');
    assert.equal(a.requests[0].session?.storyId, 1001);

    // Generation with one repair, then the independent review.
    const bad = validDesign() as Record<string, any>;
    bad.testCases[0].sourceRefs = [{ workItemId: 4242, field: 'System.Description', section: null, commentId: null }];
    const g = adaptScript(scripted(outcome(validAnalysis(), { ado: true }), outcome(bad), outcome(validDesign()), outcome(validReview())));
    await generateForStory(input, cfg(), 'generate', { run: g.run, executable: 'unused', plan: TEST_PLAN });
    // The pipeline's fetch stage (read-only Azure DevOps session) and plan stage (tool-less analysis) are separate sessions.
    assert.deepEqual(g.fetchRequests.map((r) => [r.session?.stage, r.session?.attempt ?? null]), [['RequirementDiscovery', null]]);
    assert.deepEqual(g.requests.map((r) => [r.session?.stage, r.session?.attempt ?? null]), [['RequirementAnalysis', null], ['TestGeneration', 1], ['TestRepair', 2], ['TestReview', null]]);
    assert.ok([...g.fetchRequests, ...g.requests].every((r) => r.session?.runId === g.requests[0].session?.runId));

    // Additional review and execution planning (workspace services).
    const repo = newRepo();
    const real = loadConfig(TEST_TARGET_ENV, process.cwd());
    const config = { ...repo.config, generation: real.generation, execution: real.execution };
    writeRun(config, RUN_A, { design: executionDesign() });
    const rv = scripted(outcome(validReview()));
    const ws = new WorkspaceService(config, { run: rv.run, executable: 'unused' });
    let w = await ws.init(STORY, RUN_A, ACTOR);
    await ws.runAdditionalReview(STORY, RUN_A, { actor: ACTOR, expectedRevision: w.revision });
    assert.equal(rv.requests[0]?.session?.stage, 'TestReview');
    for (const id of ['TC-001', 'TC-002', 'TC-003', 'TC-004', 'TC-005']) {
      w = ws.require(STORY, RUN_A);
      const c = w.cases.find((x) => x.localCaseId === id)!;
      if (c.state !== 'ReadyForApproval') { await ws.markReady(STORY, RUN_A, { actor: ACTOR, expectedRevision: w.revision, localCaseId: id, expectedCaseRevision: c.revision }); w = ws.require(STORY, RUN_A); }
      await ws.approveCase(STORY, RUN_A, { actor: ACTOR, expectedRevision: w.revision, localCaseId: id, expectedCaseRevision: c.revision, expectedContentHash: c.contentHash });
    }
    const pl = scripted(outcome(plannerOutput()));
    await new ExecutionPlanService(config, ws, new RegistryStore(config.artifactRoot), { run: pl.run, executable: 'unused' }).generate({ storyId: STORY, runId: RUN_A, environment: 'devtest', actor: ACTOR });
    assert.equal(pl.requests[0].session?.stage, 'ExecutionPlanning');

    // Browser sessions: the caller's descriptor, always with the browser tool profile.
    const outside = mkdtempSync(path.join(os.tmpdir(), 'gk-stage-profile-'));
    const bcfg = loadBrowserCheckConfig({ SM1_EXECUTION_ENV: 'devtest', DEVTEST_ORION: 'https://devtest.example.com/orion/queue', DEVTEST_COMPASS: 'https://devtest.example.com/compass/ui/main', SM1_BROWSER_PROFILE_DIR: path.join(outside, 'p') }, mkdtempSync(path.join(os.tmpdir(), 'gk-stage-repo-')), TEST_ENVIRONMENTS);
    const b = scripted(outcome({}), outcome({}));
    const sessionDir = (n: string) => path.join(mkdtempSync(path.join(os.tmpdir(), 'gk-stage-s-')), n);
    await runBrowserSession(bcfg, { name: 'd', sessionDir: sessionDir('d'), serverUrl: 'http://127.0.0.1:9/mcp', systemPrompt: 's', prompt: 'p', schema: {}, run: b.run, executable: 'unused', session: { stage: 'BrowserDiscovery', toolProfile: 'none' } });
    await runBrowserSession(bcfg, { name: 'u', sessionDir: sessionDir('u'), serverUrl: 'http://127.0.0.1:9/mcp', systemPrompt: 'You are the SM1 test execution agent', prompt: 'p', schema: {}, run: b.run, executable: 'unused' });
    assert.deepEqual(b.requests.map((r) => [r.session?.stage, r.session?.toolProfile]), [['BrowserDiscovery', 'browser'], ['Unknown', 'browser']]);
  });
});

describe('Execute E5: the Playwright test runner environment (deny by default)', () => {
  const inherited = { PATH: 'C:\\bin', SystemRoot: 'C:\\Windows', ADO_PAT: 'fake-pat-value', ADO_ALLOW_WRITES: 'true', SSO_EMAIL: 'qa.person@example.org', SM1_AUTHORIZED_REVIEWERS: 'qa.reviewer', GATEKEEPER_UI: 'v2', ANTHROPIC_API_KEY: 'fake-key', DEVTEST_ORION: 'https://devtest.example.com/orion', GK_TESTDATA_OTHER: 'inherited' };

  it('inherits only the operating-system allowlist: no credentials, settings, reviewers, URLs or earlier test data', () => {
    const env = buildPlaywrightTestEnv(inherited, {});
    assert.equal(env.PATH, 'C:\\bin');
    for (const k of ['ADO_PAT', 'ADO_ALLOW_WRITES', 'SSO_EMAIL', 'SM1_AUTHORIZED_REVIEWERS', 'GATEKEEPER_UI', 'ANTHROPIC_API_KEY', 'DEVTEST_ORION', 'GK_TESTDATA_OTHER']) assert.equal(env[k], undefined, k);
  });

  it('adds test data, addresses and control names only by their exact patterns, and never names a value in an error', () => {
    const env = buildPlaywrightTestEnv(inherited, { data: { GK_TESTDATA_LOGIN_PASSWORD: 'synthetic-value-1' }, urls: { GK_URL_ORION: 'https://devtest.example.com/orion/queue' }, control: { GK_REPORT_FILE: 'report.json', GK_ALLOWED_HOSTS: 'devtest.example.com' } });
    assert.equal(env.GK_TESTDATA_LOGIN_PASSWORD, 'synthetic-value-1');
    assert.equal(env.GK_URL_ORION, 'https://devtest.example.com/orion/queue');
    assert.equal(env.GK_REPORT_FILE, 'report.json');
    for (const bad of <Array<Parameters<typeof buildPlaywrightTestEnv>[1]>>[{ data: { ADO_PAT: 'secret-1' } }, { data: { GK_TESTDATA_lower: 'secret-2' } }, { data: { PASSWORD: 'secret-3' } }, { urls: { GK_URL_: 'secret-4' } }, { control: { SM1_GUARD_AUTH_FILE: 'secret-5' } }, { control: { GK_OTHER: 'secret-6' } }]) {
      assert.throws(() => buildPlaywrightTestEnv(inherited, bad), (e: Error) => e instanceof ChildEnvError && !/secret-\d/.test(e.message));
    }
  });
});
