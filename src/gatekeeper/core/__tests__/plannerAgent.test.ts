// The standalone Planner agent (Stage 1): one named agent launched by the backend, Playwright Test MCP only, no gateway. Synthetic runs, fake Claude,
// no browser, no Azure DevOps, no network. The agent's own behaviour cannot be tested here (it needs a live session); these tests pin what the backend
// builds, passes, refuses and stores.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { loadConfig } from '../config';
import { ExecutionStoryService, type ExecutionPlanFile } from '../execute/executionStory';
import { parsePlanCases } from '../execute/playwrightGenerate';
import { ExecutionPlaywrightPlanService, checkAgentPlan, renderPlanSkeleton } from '../execute/playwrightPlan';
import { PLANNER_AGENT_NAME, PLANNER_MCP_TOOLS, PLANNER_WITHHELD_TOOLS, PlannerAgentRunner, runPlannerAgent, type PlannerAgentRequest, type PlannerAgentResult } from '../execute/plannerAgent';
import { plannerSeedSource } from '../execute/plannerAgentSeed';
import { StepFailure, type PlanProgress } from '../execute/service';
import { buildClaudeArgs, buildClaudeEnv, type ClaudeRunRequest } from '../runtime/claude';
import { loadRun } from '../publish/runs';
import { WorkspaceService } from '../publish/workspace';
import { SecretBox } from '../review/secrets';
import { ReviewService } from '../review/service';
import { validDesign, validReview } from './fixtures/design';
import { outcome } from './fixtures/fakeClaude';
import { ACTOR, newRepo, RUN_A, STORY, writeRun } from './fixtures/publishFakes';
import { TEST_TARGET_ENV } from './fixtures/target';

const EXEC = 'ES20260101T000000Z-abcdef';
const IDS = { storyId: STORY, runId: RUN_A, executionId: EXEC };
const VALUE = 'VCC-4711-SECRETVALUE';
const ORION = 'https://devtest.example.com/orion/queue';
const real = loadConfig(TEST_TARGET_ENV, process.cwd());

const storyFile = (): ExecutionPlanFile => ({
  tokens_used: null, time_taken: 1000,
  execution_story: {
    environment: 'devtest', title: 'Widget checks', summary: 'Checks the widget text for the approved cases.',
    instructions: [
      { order: 1, instruction: 'Open the widget record', expected_result: 'The widget opens', test_case_ids: ['TC-001', 'TC-002'], requirement_ids: ['REQ-001'], data_refs: ['Existing VCC ID'] },
      { order: 2, instruction: 'Look at the widget content', expected_result: 'Plain readable text is shown', test_case_ids: ['TC-001', 'TC-002'], requirement_ids: [], data_refs: [] },
    ],
  },
  test_cases_covered: [
    { test_case_id: 'TC-001', title: 'Synthetic case 1', requirement_ids: ['REQ-001'], instruction_orders: [1, 2] },
    { test_case_id: 'TC-002', title: 'Synthetic case 2', requirement_ids: ['REQ-001'], instruction_orders: [1, 2] },
  ],
  test_data_required: [{ name: 'Existing VCC ID', description: 'An existing VCC record that the cases open', test_case_ids: ['TC-001', 'TC-002'], kind: 'identifier', status: 'supplied', value: VALUE }],
});

/** Fills the placeholders of the skeleton the way a well-behaved agent would. */
const fill = (skeleton: string, outcomes: Record<string, [string, string]> = {}): string => {
  let cur = '';
  return skeleton.split('\n').map((l) => {
    const m = /^## Scenario \d+: (TC-\d{3})/.exec(l);
    if (m) cur = m[1];
    if (l.startsWith('- Scenario number:')) return '- Scenario number: 1.1';
    if (l.startsWith('- Outcome:')) return `- Outcome: ${outcomes[cur]?.[0] ?? 'Planned'}`;
    if (l.startsWith('- Outcome reason:')) return `- Outcome reason: ${outcomes[cur]?.[1] ?? 'none'}`;
    return l;
  }).join('\n');
};

interface Setup { service: ExecutionPlaywrightPlanService; dir: string; logs: string[]; seen: { requests: PlannerAgentRequest[]; signIns: number }; progress: PlanProgress }
async function setup(o: { agent?: (r: PlannerAgentRequest) => PlannerAgentResult | Promise<PlannerAgentResult>; signIn?: () => Promise<never>; story?: ExecutionPlanFile } = {}): Promise<Setup> {
  const repo = newRepo();
  const config = { ...repo.config, execution: real.execution };
  const design = validDesign() as Record<string, any>;
  writeRun(config, RUN_A, { design: design as never, review: validReview([]) });
  const workspaces = new WorkspaceService(config);
  await workspaces.init(STORY, RUN_A, ACTOR);
  for (const id of ['TC-001', 'TC-002']) {
    let w = workspaces.require(STORY, RUN_A);
    const c = w.cases.find((x) => x.localCaseId === id)!;
    await workspaces.markReady(STORY, RUN_A, { actor: ACTOR, expectedRevision: w.revision, localCaseId: id, expectedCaseRevision: c.revision });
    w = workspaces.require(STORY, RUN_A);
    await workspaces.approveCase(STORY, RUN_A, { actor: ACTOR, expectedRevision: w.revision, localCaseId: id, expectedCaseRevision: c.revision, expectedContentHash: c.contentHash });
  }
  const keyFile = path.join(config.artifactRoot, '..', 'planner-agent-test-key', 'review.key');
  const review = new ReviewService(config, { now: () => new Date('2026-03-01T00:00:00.000Z'), assertRunUsable: (s, r) => { loadRun(config.artifactRoot, s, r); }, readWorkspace: (s, r) => workspaces.read(s, r), secrets: new SecretBox(() => keyFile) });
  const stories = new ExecutionStoryService(config, review, workspaces, { now: () => new Date('2026-12-13T10:00:00.000Z'), executable: 'unused', run: async () => { throw new Error('no Claude here'); } });
  const dir = path.join(config.artifactRoot, String(STORY), RUN_A, 'execute', EXEC);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'execution_plan.json'), `${JSON.stringify(o.story ?? storyFile(), null, 2)}\n`);
  const seen = { requests: [] as PlannerAgentRequest[], signIns: 0 };
  const planner = {
    discover: async () => { throw new Error('the gateway planner must not run on the agent path'); },
    withSignedInProfile: async (input: { hooks: { step: (n: number) => void } }, use: (b: { bcfg: unknown; startUrl: string }) => Promise<unknown>) => {
      if (o.signIn) return o.signIn();
      seen.signIns++;
      input.hooks.step(2); input.hooks.step(3); input.hooks.step(4);
      return use({ bcfg: { repoRoot: process.cwd(), profileDir: 'C:/synthetic/profile', headless: false, appHosts: ['devtest.example.com'], identityProviderHosts: [], model: 'sonnet', sessionTimeoutMs: 60_000, budgetUsd: 1, claudePath: undefined }, startUrl: ORION });
    },
  };
  const agent = { run: async (r: PlannerAgentRequest) => { seen.requests.push(r); return (o.agent ?? ((req) => ({ ...base, planMarkdown: fill(req.skeleton) })))(r); } };
  const service = new ExecutionPlaywrightPlanService(config, stories, planner as never, {
    now: () => new Date('2026-12-13T10:00:00.000Z'), jobActive: () => false, plannerAgent: agent as never,
    registry: { read: () => ({ entries: [{ generationRunId: RUN_A, localCaseId: 'TC-001', adoTestCaseId: 12345, status: 'published', verification: 'verified' }] }) } as never,
  });
  const logs: string[] = [];
  return { service, dir, logs, seen, progress: { stage: () => undefined, log: (m) => logs.push(m) } };
}
const base: PlannerAgentResult = { ok: true, failure: null, planMarkdown: null, agentSha256: 'a'.repeat(64), model: 'haiku', costUsd: 0.1, turns: 4, durationMs: 1000, toolCalls: 9, guard: { allowed: 9, denied: 0, denials: [] } };
const save = (s: Setup) => s.service.savePlan({ ...IDS, actor: ACTOR, progress: s.progress });

describe('Save Plan with the standalone Planner agent', () => {
  it('stores the agent plan after validation, in the format the generator reads, and never touches the gateway planner', async () => {
    const s = await setup();
    const r = await save(s);
    assert.equal(r.status, 'succeeded', JSON.stringify(r.failure));
    assert.equal(r.planned, 2);
    const md = readFileSync(path.join(s.dir, 'plan.md'), 'utf8');
    const cases = parsePlanCases(md);
    assert.deepEqual(cases.map((c) => c.caseId), ['TC-001', 'TC-002']);
    assert.equal(cases[0].adoId, 12345, 'the backend sets the ADO ID itself');
    assert.equal(cases[1].adoId, null);
    assert.ok(cases.every((c) => c.skipped === undefined && c.expectedIds.length > 0));
    assert.match(md, /## Case coverage[\s\S]*\| TC-001 \| Planned \| - \|/);
    assert.deepEqual(readdirSync(s.dir).sort(), ['execution_plan.json', 'plan.md', 'playwright-state.json']);
    assert.ok(s.logs.includes('[Planner] Plan saved successfully'));
  });

  it('gives the agent only the approved inputs, the supplied identifier and the skeleton; credentials are never offered', async () => {
    const s = await setup();
    await save(s);
    const req = s.seen.requests[0];
    assert.deepEqual([...req.caseIds], ['TC-001', 'TC-002']);
    assert.deepEqual(Object.keys(req.inputs).sort(), ['approved-cases.json', 'execution-story.json', 'story.json', 'test-data.json']);
    assert.deepEqual(req.suppliedValues, [VALUE]);
    const data = req.inputs['test-data.json'] as Array<{ name: string; value?: string }>;
    assert.equal(data[0].value, VALUE);
    assert.ok(!/password|credential/i.test(JSON.stringify(req.inputs)));
    assert.match(req.skeleton, /## Scenario 1: TC-001/);
    assert.match(req.attemptDir.replace(/\\/g, '/'), /\/\.planner-agent\//, 'a temporary folder beside the project artifact root');
  });

  it('records Skipped and Unresolved cases in the form the existing generator excludes, with honest reasons', async () => {
    const s = await setup({ agent: (r) => ({ ...base, planMarkdown: fill(r.skeleton, { 'TC-002': ['Unresolved', 'The expected result needs a rule that is not in the story'] }) }) });
    const r = await save(s);
    assert.equal(r.status, 'succeeded', JSON.stringify(r.failure));
    assert.equal(r.planned, 1);
    assert.deepEqual(r.skipped?.map((x) => x.caseId), ['TC-002']);
    assert.match(r.skipped![0].reason, /^Unresolved: /);
    const cases = parsePlanCases(readFileSync(path.join(s.dir, 'plan.md'), 'utf8'));
    assert.equal(cases[0].skipped, undefined);
    assert.match(cases[1].skipped ?? '', /^Unresolved: The expected result needs a rule/);
    assert.match(readFileSync(path.join(s.dir, 'plan.md'), 'utf8'), /\| TC-002 \| Unresolved \| The expected result needs a rule/);
  });

  it('fails with a clear message and saves nothing when every case is Skipped or Unresolved', async () => {
    const s = await setup({ agent: (r) => ({ ...base, planMarkdown: fill(r.skeleton, { 'TC-001': ['Skipped', 'Required data is not supplied'], 'TC-002': ['Unresolved', 'Needs a decision'] }) }) });
    const r = await save(s);
    assert.equal(r.status, 'failed');
    assert.equal(r.failure?.kind, 'no-executable-cases');
    assert.ok(!existsSync(path.join(s.dir, 'plan.md')));
  });

  it('refuses a plan with a missing case, a placeholder outcome, a reworded expected result or a case that is not approved', async () => {
    const attempts: Array<[string, (md: string) => string, RegExp]> = [
      ['missing case', (md) => md.slice(0, md.indexOf('## Scenario 2: TC-002')) + md.slice(md.indexOf('## Not covered')), /TC-002 is approved but not in the plan/],
      ['no outcome', (md) => md.replace('- Outcome: Planned', '- Outcome: <Planned | Skipped | Unresolved>'), /no valid "- Outcome:" line/],
      ['skipped without reason', (md) => md.replace('- Outcome: Planned', '- Outcome: Skipped').replace('- Outcome reason: none', '- Outcome reason: <fill>'), /without a reason/],
      ['expected result removed', (md) => md.replace(/^ {3}- Expected \[TC-001\.S\d+\]:.*\n/m, ''), /expected results of TC-001/],
      ['extra case', (md) => md.replace('## Not covered', '## Scenario 3: TC-099 Invented\n\n- Outcome: Planned\n\n## Not covered'), /TC-099 is not an approved case/],
    ];
    for (const [name, edit, expected] of attempts) {
      const s = await setup({ agent: (r) => ({ ...base, planMarkdown: edit(fill(r.skeleton)) }) });
      const r = await save(s);
      assert.equal(r.status, 'failed', name);
      assert.equal(r.failure?.kind, 'invalid-output', name);
      assert.match(r.failure?.message ?? '', expected, name);
      assert.ok(!existsSync(path.join(s.dir, 'plan.md')), `${name}: nothing saved`);
    }
  });

  it('never trusts a Planned outcome for a case whose required test data is unavailable: the backend records it as Skipped', async () => {
    const story = storyFile();
    story.test_data_required.push({ name: 'Login password', description: 'The dedicated account password', test_case_ids: ['TC-001'], kind: 'credential', status: 'withheld', value: null } as never);
    const s = await setup({ story });
    const r = await save(s); // the fake agent answers Planned for both cases
    assert.equal(r.status, 'succeeded', JSON.stringify(r.failure));
    assert.equal(r.planned, 1);
    assert.deepEqual(r.skipped?.map((x) => x.caseId), ['TC-001']);
    assert.match(r.skipped![0].reason, /has no supplied value/);
    assert.match(parsePlanCases(readFileSync(path.join(s.dir, 'plan.md'), 'utf8'))[0].skipped ?? '', /Login password/);
    assert.ok(!JSON.stringify(s.seen.requests[0].inputs).includes('Login password') === false, 'the credential is named (never its value) so the agent knows it is unavailable');
    assert.equal((s.seen.requests[0].inputs['test-data.json'] as Array<{ name: string; value?: string }>).find((d) => d.name === 'Login password')?.value, undefined);
  });

  it('stops before the agent when the trusted sign-in is blocked, and reports it as a sign-in failure', async () => {
    const s = await setup({ signIn: async () => { throw new StepFailure('sign-in', 'Automated sign-in to Orion stopped (mfa). The planning attempt is Blocked; nothing was retried.'); } });
    const r = await save(s);
    assert.equal(r.status, 'failed');
    assert.equal(r.failure?.kind, 'sign-in');
    assert.equal(s.seen.requests.length, 0, 'no agent was started');
  });

  it('reports an agent failure and a missing plan as failures without saving', async () => {
    const failed = await setup({ agent: () => ({ ...base, ok: false, failure: { kind: 'timeout', message: 'Claude CLI did not finish in time' } }) });
    const r1 = await save(failed);
    assert.equal(r1.failure?.kind, 'agent');
    assert.match(r1.failure?.message ?? '', /timeout/);
    const empty = await setup({ agent: () => ({ ...base, ok: false, failure: { kind: 'no-plan', message: 'The planner agent finished without writing specs/plan.md.' }, planMarkdown: null }) });
    assert.equal((await save(empty)).status, 'failed');
    assert.ok(!existsSync(path.join(empty.dir, 'plan.md')));
  });
});

describe('checkAgentPlan and renderPlanSkeleton (pure)', () => {
  it('the skeleton carries every approved case with its original expected-result IDs and no credential', async () => {
    const s = await setup();
    await save(s);
    const sk = s.seen.requests[0].skeleton;
    assert.deepEqual(parsePlanCases(sk).map((c) => c.caseId), ['TC-001', 'TC-002']);
    assert.ok(parsePlanCases(sk).every((c) => c.expectedIds.length > 0));
    assert.equal(typeof renderPlanSkeleton, 'function');
    const out = checkAgentPlan(fill(sk), [], new Map(), []);
    assert.ok(out.issues.length > 0, 'a plan cannot be checked against zero approved cases');
  });
});

describe('runPlannerAgent: what the backend builds and passes', () => {
  const bcfg = { repoRoot: process.cwd(), profileDir: 'C:/synthetic/profile', headless: false, appHosts: ['devtest.example.com'], identityProviderHosts: ['login.example.com'], model: 'sonnet', sessionTimeoutMs: 60_000, budgetUsd: 1, claudePath: undefined };
  const run = async (fake: (r: ClaudeRunRequest, files: Record<string, string>) => void, over: Partial<PlannerAgentRequest> = {}) => {
    const attemptDir = path.join(mkdtempSync(path.join(os.tmpdir(), 'gk-planner-agent-')), 'attempt');
    const captured: { request: ClaudeRunRequest | null; files: Record<string, string>; policy: string; sha: string } = { request: null, files: {}, policy: '', sha: '' };
    const result = await runPlannerAgent({
      bcfg: bcfg as never, startUrl: ORION, attemptDir, storyId: STORY, runId: RUN_A, executionId: EXEC, caseIds: ['TC-001'], inputs: { 'story.json': { storyId: STORY } }, skeleton: '# skeleton', suppliedValues: [VALUE], ...over,
    }, {
      executable: 'claude-unused',
      run: async (req) => {
        captured.request = req;
        const ws = req.cwd;
        const read = (rel: string): string => readFileSync(path.join(ws, rel), 'utf8');
        captured.files = { story: read('input/story.json'), skeleton: read('input/plan-skeleton.md'), seed: read('tests/seed.spec.ts'), config: read('playwright.config.ts'), agent: read(`.claude/agents/${PLANNER_AGENT_NAME}.md`) };
        captured.policy = readFileSync(req.plannerAgent!.env.GK_PLANNER_GUARD_POLICY, 'utf8');
        captured.sha = req.plannerAgent!.env.GK_PLANNER_GUARD_SHA256;
        fake(req, captured.files);
        return outcome({ planFile: 'specs/plan.md', summary: 'ok' });
      },
    });
    return { result, captured, attemptDir };
  };

  it('launches exactly one named agent with only the Playwright Test MCP server, the generated Edge seed and a hash-pinned guard', async () => {
    const { result, captured, attemptDir } = await run((req) => { writeFileSync(path.join(req.cwd, 'specs', 'plan.md'), '# plan'); });
    assert.equal(result.ok, true, JSON.stringify(result.failure));
    assert.equal(result.planMarkdown, '# plan');
    const req = captured.request!;
    assert.equal(req.toolProfile, 'planner-agent');
    assert.equal(req.session?.stage, 'PlannerAgent');
    assert.equal(req.plannerAgent?.agent, 'playwright-test-planner');
    const mcp = JSON.parse(req.plannerAgent!.mcpConfigJson) as { mcpServers: Record<string, { command: string; args: string[] }> };
    assert.deepEqual(Object.keys(mcp.mcpServers), ['playwright-test']);
    assert.equal(mcp.mcpServers['playwright-test'].args[1], 'run-test-mcp-server');
    // the seed: Edge only, the dedicated profile, navigation aborted outside the approved hosts
    assert.match(captured.files.seed, /channel: 'msedge'/);
    assert.match(captured.files.seed, /launchPersistentContext\(PROFILE_DIR/);
    assert.match(captured.files.seed, /"devtest.example.com","login.example.com"/);
    assert.match(captured.files.seed, /isNavigationRequest/);
    assert.ok(!/password|token|secret/i.test(captured.files.seed + captured.files.config));
    // the guard policy is pinned by hash and holds hashes of supplied values, never the values
    assert.equal(createHash('sha256').update(captured.policy).digest('hex'), captured.sha);
    assert.ok(!captured.policy.includes(VALUE));
    assert.ok(captured.policy.includes(createHash('sha256').update(VALUE).digest('hex')));
    // the agent definition copied into the workspace is the repository's file
    assert.equal(createHash('sha256').update(captured.files.agent).digest('hex'), result.agentSha256);
    assert.equal(captured.files.agent, readFileSync(path.join(process.cwd(), '.claude', 'agents', 'playwright-test-planner.md'), 'utf8'));
    assert.ok(!existsSync(attemptDir), 'the attempt folder, which holds supplied values, is always removed');
  });

  it('builds a command line with the agent, a strict MCP config, withheld tools and no permission bypass', async () => {
    const { captured } = await run(() => undefined);
    const args = buildClaudeArgs(captured.request!);
    assert.equal(args[args.indexOf('--agent') + 1], 'playwright-test-planner');
    assert.ok(args.includes('--strict-mcp-config'));
    assert.equal(args[args.indexOf('--permission-mode') + 1], 'dontAsk');
    assert.ok(!args.includes('--dangerously-skip-permissions'));
    assert.equal(args[args.indexOf('--tools') + 1], 'ToolSearch,Glob,Grep,Read,Write,Edit');
    assert.equal(args[args.indexOf('--allowedTools') + 1], 'ToolSearch', 'nothing is pre-approved: every call needs the guard hook');
    const disallowed = args[args.indexOf('--disallowedTools') + 1];
    for (const t of PLANNER_WITHHELD_TOOLS) assert.ok(disallowed.includes(t), `${t} is withheld`);
    assert.match(disallowed, /wit_work_item_write/);
    for (const t of PLANNER_MCP_TOOLS) assert.ok(!PLANNER_WITHHELD_TOOLS.includes(t));
    assert.ok(!PLANNER_MCP_TOOLS.some((t) => /screenshot|console|network|evaluate/.test(t)));
  });

  it('gives the child only the allowlisted environment plus its own guard variables', async () => {
    const { captured } = await run(() => undefined);
    const env = buildClaudeEnv({ ...captured.request!, baseEnv: { ...process.env, ADO_PAT: 'pat', SSO_PASSWORD: 'pw', ANTHROPIC_API_KEY: 'k', GK_TESTDATA_X: 'v' } });
    for (const name of ['ADO_PAT', 'SSO_PASSWORD', 'ANTHROPIC_API_KEY', 'GK_TESTDATA_X']) assert.equal(env[name], undefined, `${name} is not forwarded`);
    assert.ok(env.GK_PLANNER_GUARD_POLICY && env.GK_PLANNER_GUARD_SHA256);
    assert.throws(() => buildClaudeEnv({ ...captured.request!, plannerAgent: { ...captured.request!.plannerAgent!, env: { SM1_BROWSER_GUARD_POLICY: 'x' } } }), /not this profile's guard handoff variable/);
  });

  it('refuses an MCP config with another server or a tool outside the planner prefix', async () => {
    const { captured } = await run(() => undefined);
    const r = captured.request!;
    assert.throws(() => buildClaudeArgs({ ...r, plannerAgent: { ...r.plannerAgent!, mcpConfigJson: JSON.stringify({ mcpServers: { 'playwright-test': {}, other: {} } }) } }), /exactly the Playwright Test MCP server/);
    assert.throws(() => buildClaudeArgs({ ...r, plannerAgent: { ...r.plannerAgent!, tools: ['mcp__playwright__browser_navigate'] } }), /Not a planner tool/);
    assert.throws(() => buildClaudeArgs({ ...r, plannerAgent: { ...r.plannerAgent!, agent: 'x; rm' } }), /requires plannerAgent/);
  });

  it('reports a missing plan file and a failed session honestly, and still removes the folder', async () => {
    const none = await run(() => undefined);
    assert.equal(none.result.ok, false);
    assert.equal(none.result.failure?.kind, 'no-plan');
    assert.ok(!existsSync(none.attemptDir));
    const attemptDir = path.join(mkdtempSync(path.join(os.tmpdir(), 'gk-planner-agent-')), 'attempt');
    const failed = await runPlannerAgent({ bcfg: bcfg as never, startUrl: ORION, attemptDir, storyId: STORY, runId: RUN_A, executionId: EXEC, caseIds: ['TC-001'], inputs: {}, skeleton: '#', suppliedValues: [] }, { executable: 'x', run: async () => outcome(null, { ok: false, kind: 'timeout', message: 'too slow' }) });
    assert.equal(failed.ok, false);
    assert.equal(failed.failure?.kind, 'timeout');
  });

  it('refuses a seed whose start address is not https on an approved host', () => {
    assert.throws(() => plannerSeedSource({ profileDir: 'p', allowedHosts: ['devtest.example.com'], startUrl: 'http://devtest.example.com/', headless: false }), /https address on an allowed host/);
    assert.throws(() => plannerSeedSource({ profileDir: 'p', allowedHosts: ['devtest.example.com'], startUrl: 'https://evil.example.org/', headless: false }), /allowed host/);
    assert.throws(() => plannerSeedSource({ profileDir: 'p', allowedHosts: [], startUrl: ORION, headless: false }), /at least one allowed host/);
  });

  it('PlannerAgentRunner exposes one method and passes the injected run through', async () => {
    const attemptDir = path.join(mkdtempSync(path.join(os.tmpdir(), 'gk-planner-agent-')), 'attempt');
    let seen: ClaudeRunRequest | null = null;
    const runner = new PlannerAgentRunner({ executable: 'x', run: async (r) => { seen = r; writeFileSync(path.join(r.cwd, 'specs', 'plan.md'), '# p'); return outcome({}); } });
    const r = await runner.run({ bcfg: bcfg as never, startUrl: ORION, attemptDir, storyId: STORY, runId: RUN_A, executionId: EXEC, caseIds: ['TC-001'], inputs: {}, skeleton: '#', suppliedValues: [] });
    assert.equal(r.ok, true);
    assert.equal((seen as ClaudeRunRequest | null)?.toolProfile, 'planner-agent');
  });
});
