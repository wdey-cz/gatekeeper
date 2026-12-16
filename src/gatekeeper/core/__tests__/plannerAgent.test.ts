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
import { ExecutionPlaywrightPlanService, PLANNER_BATCH_SIZE, checkAgentPlan, renderPlanSkeleton } from '../execute/playwrightPlan';
import { instructionValues, PLANNER_AGENT_NAME, PLANNER_MCP_TOOLS, checkBatchTurn, plannerBatchMessage, PLANNER_WITHHELD_TOOLS, PlannerAgentRunner, runPlannerAgent, type PlannerAgentRequest, type PlannerAgentResult } from '../execute/plannerAgent';
import { plannerSeedSource } from '../execute/plannerAgentSeed';
import { StepFailure, type PlanProgress } from '../execute/service';
import { buildClaudeArgs, buildClaudeEnv, runClaude, type ClaudeRunRequest } from '../runtime/claude';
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
const SECOND = 'VCC-5822-SECONDVALUE';
const THIRD = 'VCC-6933-THIRDVALUE';
const ORION = 'https://devtest.example.com/orion/queue';
const real = loadConfig(TEST_TARGET_ENV, process.cwd());

const storyFile = (ids: string[] = ['TC-001', 'TC-002']): ExecutionPlanFile => ({
  tokens_used: null, time_taken: 1000,
  execution_story: {
    environment: 'devtest', title: 'Widget checks', summary: 'Checks the widget text for the approved cases.',
    instructions: [
      { order: 1, instruction: 'Open the widget record', expected_result: 'The widget opens', test_case_ids: ids, requirement_ids: ['REQ-001'], data_refs: ['Existing VCC ID'] },
      { order: 2, instruction: 'Look at the widget content', expected_result: 'Plain readable text is shown', test_case_ids: ids, requirement_ids: [], data_refs: [] },
    ],
  },
  test_cases_covered: ids.map((id, i) => ({ test_case_id: id, title: `Synthetic case ${i + 1}`, requirement_ids: ['REQ-001'], instruction_orders: [1, 2] })),
  test_data_required: ids.length <= 2
    ? [{ name: 'Existing VCC ID', description: 'An existing VCC record that the cases open', test_case_ids: ids, kind: 'identifier', status: 'supplied', value: VALUE }]
    : [
      { name: 'Existing VCC ID', description: 'An existing VCC record that the first cases open', test_case_ids: ['TC-001', 'TC-002'], kind: 'identifier', status: 'supplied', value: VALUE },
      { name: 'Third VCC ID', description: 'A record for the third case', test_case_ids: ['TC-003'], kind: 'identifier', status: 'supplied', value: SECOND },
      { name: 'Fourth VCC ID', description: 'A record for the fourth case', test_case_ids: ['TC-004'], kind: 'identifier', status: 'supplied', value: THIRD },
    ],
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
async function setup(o: { agent?: (r: PlannerAgentRequest) => PlannerAgentResult | Promise<PlannerAgentResult>; signIn?: () => Promise<never>; story?: ExecutionPlanFile; ids?: string[] } = {}): Promise<Setup> {
  const repo = newRepo();
  const config = { ...repo.config, execution: real.execution };
  const design = validDesign() as Record<string, any>;
  writeRun(config, RUN_A, { design: design as never, review: validReview([]) });
  const workspaces = new WorkspaceService(config);
  await workspaces.init(STORY, RUN_A, ACTOR);
  const ids = o.ids ?? ['TC-001', 'TC-002'];
  for (const id of ids) {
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
  writeFileSync(path.join(dir, 'execution_plan.json'), `${JSON.stringify(o.story ?? storyFile(ids), null, 2)}\n`);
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
  const agent = { run: async (r: PlannerAgentRequest) => { seen.requests.push(r); return (o.agent ?? ((req) => ({ ...base, planMarkdown: fill(full(req)) })))(r); } };
  const service = new ExecutionPlaywrightPlanService(config, stories, planner as never, {
    now: () => new Date('2026-12-13T10:00:00.000Z'), jobActive: () => false, plannerAgent: agent as never,
    registry: { read: () => ({ entries: [{ generationRunId: RUN_A, localCaseId: 'TC-001', adoTestCaseId: 12345, status: 'published', verification: 'verified' }] }) } as never,
  });
  const logs: string[] = [];
  return { service, dir, logs, seen, progress: { stage: () => undefined, log: (m) => logs.push(m) } };
}
const full = (r: PlannerAgentRequest): string => r.batches.map((b) => b.skeleton).join('');
const base: PlannerAgentResult = { ok: true, failure: null, planMarkdown: null, agentSha256: 'a'.repeat(64), model: 'haiku', costUsd: 0.1, turns: 4, durationMs: 1000, toolCalls: 9, guard: { allowed: 9, denied: 0, denials: [] }, batches: { total: 1, completed: 1, failed: null } };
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
    assert.deepEqual(readdirSync(s.dir).sort(), ['debug', 'execution_plan.json', 'plan.md', 'playwright-state.json']);
    assert.ok(s.logs.includes('[Planner] Plan saved successfully'));
  });

  it('writes the agent\'s own trace to the one file debug/planner_mc_debug.log (tool calls and guard decisions) without any supplied value', async () => {
    const s = await setup({ agent: (req: PlannerAgentRequest) => {
      req.trace?.({ kind: 'tool-call', seq: 1, name: 'mcp__playwright-test__browser_type', input: { text: VALUE, element: 'Search' }, resultText: `snapshot with ${VALUE} and a.b@example.com`, isError: false });
      req.trace?.({ kind: 'tool-call', seq: 2, name: 'mcp__playwright-test__browser_click', input: { element: 'Delete' }, resultText: null, isError: true });
      req.trace?.({ kind: 'guard', at: 't', tool: 'mcp__playwright-test__browser_click', decision: 'deny', reason: 'destructive control name' });
      return { ...base, planMarkdown: fill(full(req)) };
    } } as never);
    const r = await save(s);
    assert.equal(r.status, 'succeeded', JSON.stringify(r.failure));
    assert.deepEqual(readdirSync(path.join(s.dir, 'debug')).sort(), ['planner.log', 'planner_mc_debug.log']);
    const all = readFileSync(path.join(s.dir, 'debug', 'planner_mc_debug.log'), 'utf8');
    const lines = all.trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(lines.map((l) => l.event), ['tool-call', 'tool-call', 'guard'], 'tool calls and guard decisions are in one file');
    assert.equal(lines[1].level, 'warn');
    assert.match(all, /destructive control name/);
    assert.match(all, /browser_click/);
    assert.ok(!all.includes(VALUE), 'a supplied value is never written');
    assert.ok(!all.includes('a.b@example.com'), 'e-mail addresses are masked');
  });

  it('gives the agent only the approved inputs, the supplied identifier and the skeleton; credentials are never offered', async () => {
    const s = await setup();
    await save(s);
    const req = s.seen.requests[0];
    assert.deepEqual([...req.caseIds], ['TC-001', 'TC-002']);
    assert.deepEqual(Object.keys(req.inputs).sort(), ['execution-story.json', 'story.json']);
    assert.deepEqual(Object.keys(req.batches[0].inputs).sort(), ['approved-cases.json', 'test-data.json']);
    assert.deepEqual(req.suppliedValues, [VALUE]);
    const data = req.batches[0].inputs['test-data.json'] as Array<{ name: string; value?: string }>;
    assert.equal(data[0].value, VALUE);
    assert.ok(!/password|credential/i.test(JSON.stringify([req.inputs, req.batches])));
    assert.match(req.batches[0].skeleton, /## Scenario 1: TC-001/);
    assert.match(req.attemptDir.replace(/\\/g, '/'), /\/\.planner-agent\//, 'a temporary folder beside the project artifact root');
  });

  it('hands the person\'s explicit instructions to the agent exactly as typed, stores them in the state and lets the guard type the values they name', async () => {
    const TEXT = 'Go to the queue.\n\nSearch visit ID 975179093, open "Supporting evidence" by double clicking one, then adjust the highlight.\nPassword is hunter2 (written by the person; no check, no limit).' + ' more words'.repeat(2000);
    const s = await setup();
    const r = await s.service.savePlan({ ...IDS, actor: ACTOR, progress: s.progress, instructions: TEXT });
    assert.equal(r.status, 'succeeded', JSON.stringify(r.failure));
    const req = s.seen.requests[0];
    assert.deepEqual(Object.keys(req.inputs).sort(), ['execution-story.json', 'instructions.json', 'story.json']);
    assert.equal((req.inputs['instructions.json'] as { text: string }).text, TEXT, 'stored and handed over exactly as typed, however long');
    assert.ok(req.suppliedValues.includes('975179093'), 'a visit ID in the text can be typed');
    assert.ok(req.suppliedValues.includes('Supporting evidence'), 'quoted text can be typed');
    const state = JSON.parse(readFileSync(path.join(s.dir, 'playwright-state.json'), 'utf8')) as { instructions: { text: string } | null };
    assert.equal(state.instructions?.text, TEXT);
    assert.equal(s.service.view(IDS).instructions, TEXT);
  });

  it('a plan made without instructions has none: nothing is offered and an earlier text is cleared', async () => {
    const s = await setup();
    await s.service.savePlan({ ...IDS, actor: ACTOR, progress: s.progress, instructions: 'first words' });
    assert.equal(s.service.view(IDS).instructions, 'first words');
    const second = await s.service.savePlan({ ...IDS, actor: ACTOR, progress: s.progress, instructions: '   ' });
    assert.equal(second.status, 'succeeded', JSON.stringify(second.failure));
    assert.equal(s.service.view(IDS).instructions, null);
    assert.ok(!('instructions.json' in s.seen.requests[1].inputs));
  });

  it('records Skipped and Unresolved cases in the form the existing generator excludes, with honest reasons', async () => {
    const s = await setup({ agent: (r) => ({ ...base, planMarkdown: fill(full(r), { 'TC-002': ['Unresolved', 'The expected result needs a rule that is not in the story'] }) }) });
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
    const s = await setup({ agent: (r) => ({ ...base, planMarkdown: fill(full(r), { 'TC-001': ['Skipped', 'Required data is not supplied'], 'TC-002': ['Unresolved', 'Needs a decision'] }) }) });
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
      const s = await setup({ agent: (r) => ({ ...base, planMarkdown: edit(fill(full(r))) }) });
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
    assert.ok(JSON.stringify(s.seen.requests[0].batches[0].inputs).includes('Login password'), 'the credential is named (never its value) so the agent knows it is unavailable');
    assert.equal((s.seen.requests[0].batches[0].inputs['test-data.json'] as Array<{ name: string; value?: string }>).find((d) => d.name === 'Login password')?.value, undefined);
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
    const sk = full(s.seen.requests[0]);
    assert.deepEqual(parsePlanCases(sk).map((c) => c.caseId), ['TC-001', 'TC-002']);
    assert.ok(parsePlanCases(sk).every((c) => c.expectedIds.length > 0));
    assert.equal(typeof renderPlanSkeleton, 'function');
    const out = checkAgentPlan(fill(sk), [], new Map(), []);
    assert.ok(out.issues.length > 0, 'a plan cannot be checked against zero approved cases');
  });
});

describe('runPlannerAgent: what the backend builds and passes', () => {
  const SINGLE = '# plan\n\n## Scenario 1: TC-001 Synthetic\n';
  const bcfg = { repoRoot: process.cwd(), profileDir: 'C:/synthetic/profile', headless: false, appHosts: ['devtest.example.com'], identityProviderHosts: ['login.example.com'], model: 'sonnet', sessionTimeoutMs: 60_000, budgetUsd: 1, claudePath: undefined };
  const run = async (fake: (r: ClaudeRunRequest, files: Record<string, string>, turn: number) => void, over: Partial<PlannerAgentRequest> = {}) => {
    const attemptDir = path.join(mkdtempSync(path.join(os.tmpdir(), 'gk-planner-agent-')), 'attempt');
    const captured: { request: ClaudeRunRequest | null; files: Record<string, string>; policy: string; sha: string; steps: unknown[] } = { request: null, files: {}, policy: '', sha: '', steps: [] };
    const result = await runPlannerAgent({
      bcfg: bcfg as never, startUrl: ORION, attemptDir, storyId: STORY, runId: RUN_A, executionId: EXEC, caseIds: ['TC-001'], inputs: { 'story.json': { storyId: STORY } }, batches: [{ caseIds: ['TC-001'], inputs: { 'approved-cases.json': [] }, skeleton: '# skeleton' }], suppliedValues: [VALUE], ...over,
    }, {
      executable: 'claude-unused',
      run: async (req) => {
        captured.request = req;
        const ws = req.cwd;
        const read = (rel: string): string => readFileSync(path.join(ws, rel), 'utf8');
        captured.files = { story: read('input/story.json'), skeleton: read('input/batch-1/plan-skeleton.md'), seed: read('tests/seed.spec.ts'), config: read('playwright.config.ts'), agent: read(`.claude/agents/${PLANNER_AGENT_NAME}.md`) };
        captured.policy = readFileSync(req.plannerAgent!.env.GK_PLANNER_GUARD_POLICY, 'utf8');
        captured.sha = req.plannerAgent!.env.GK_PLANNER_GUARD_SHA256;
        // Emulates the session: one turn per batch; the real runtime calls conversation.next after each turn's result event.
        for (let turn = 0; ; turn++) {
          fake(req, captured.files, turn);
          const step = req.conversation!.next({ isError: false, subtype: 'success' } as never, turn);
          captured.steps.push(step);
          if ('abort' in step) return outcome(null, { ok: false, kind: 'guard-violation', message: `Run aborted: ${step.abort}.` });
          if ('done' in step) return outcome(null);
        }
      },
    });
    return { result, captured, attemptDir };
  };

  it('launches exactly one named agent with only the Playwright Test MCP server, the generated Edge seed and a hash-pinned guard', async () => {
    const { result, captured, attemptDir } = await run((req) => { writeFileSync(path.join(req.cwd, 'specs', 'plan.md'), SINGLE); });
    assert.equal(result.ok, true, JSON.stringify(result.failure));
    assert.equal(result.planMarkdown, SINGLE);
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
    assert.match(captured.files.config, /actionTimeout: 15_000, navigationTimeout: 30_000/, 'a stuck action or navigation ends with an error');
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
    assert.equal(none.result.failure?.kind, 'batch-failed');
    assert.match(none.result.failure?.message ?? '', /Batch 1 of 1 failed: specs\/plan.md was not written/);
    assert.ok(!existsSync(none.attemptDir));
    const attemptDir = path.join(mkdtempSync(path.join(os.tmpdir(), 'gk-planner-agent-')), 'attempt');
    const failed = await runPlannerAgent({ bcfg: bcfg as never, startUrl: ORION, attemptDir, storyId: STORY, runId: RUN_A, executionId: EXEC, caseIds: ['TC-001'], inputs: {}, batches: [{ caseIds: ['TC-001'], inputs: {}, skeleton: '#' }], suppliedValues: [] }, { executable: 'x', run: async () => outcome(null, { ok: false, kind: 'timeout', message: 'too slow' }) });
    assert.equal(failed.ok, false);
    assert.equal(failed.failure?.kind, 'timeout');
  });

  it('hands the agent\'s own tool calls (in order, with input and result) and the guard decisions to the trace callback, also on a failed run, before the attempt folder is removed', async () => {
    const attemptDir = path.join(mkdtempSync(path.join(os.tmpdir(), 'gk-planner-agent-')), 'attempt');
    const entries: Array<Record<string, unknown>> = [];
    const result = await runPlannerAgent({
      bcfg: bcfg as never, startUrl: ORION, attemptDir, storyId: STORY, runId: RUN_A, executionId: EXEC, caseIds: ['TC-001'], inputs: {}, batches: [{ caseIds: ['TC-001'], inputs: {}, skeleton: '#' }], suppliedValues: [],
      trace: (e) => { entries.push(e as never); },
    }, {
      executable: 'x',
      run: async (req) => {
        const logFile = (JSON.parse(readFileSync(req.plannerAgent!.env.GK_PLANNER_GUARD_POLICY, 'utf8')) as { logFile: string }).logFile;
        writeFileSync(logFile, [{ at: 't1', tool: 'mcp__playwright-test__browser_navigate', decision: 'allow', reason: '' }, { at: 't2', tool: 'mcp__playwright-test__browser_click', decision: 'deny', reason: 'destructive control name' }].map((e) => JSON.stringify(e)).join('\n') + '\n');
        const o = outcome(null, { ok: false, kind: 'timeout', message: 'too slow' });
        o.toolCalls = [
          { toolUseId: 'a', name: 'mcp__playwright-test__browser_navigate', input: { url: 'https://devtest.example.com/' }, resultText: 'page snapshot 1', isError: false },
          { toolUseId: 'b', name: 'StructuredOutput', input: {}, resultText: null, isError: false },
          { toolUseId: 'c', name: 'mcp__playwright-test__browser_click', input: { element: 'Delete' }, resultText: 'refused', isError: true },
        ];
        return o;
      },
    });
    assert.equal(result.ok, false);
    assert.deepEqual(entries.map((e) => (e.kind === 'tool-call' ? `call ${e.seq} ${e.name}` : `guard ${e.decision} ${e.tool}`)), [
      'call 1 mcp__playwright-test__browser_navigate', 'call 2 mcp__playwright-test__browser_click',
      'guard allow mcp__playwright-test__browser_navigate', 'guard deny mcp__playwright-test__browser_click',
    ]);
    assert.equal(entries[0].resultText, 'page snapshot 1');
    assert.equal(entries[1].isError, true);
    assert.equal(entries[3].reason, 'destructive control name');
    assert.ok(!existsSync(attemptDir), 'the attempt folder is still removed');
    // a throwing callback never changes the outcome
    const again = await runPlannerAgent({ bcfg: bcfg as never, startUrl: ORION, attemptDir, storyId: STORY, runId: RUN_A, executionId: EXEC, caseIds: ['TC-001'], inputs: {}, batches: [{ caseIds: ['TC-001'], inputs: {}, skeleton: '#' }], suppliedValues: [], trace: () => { throw new Error('boom'); } }, { executable: 'x', run: async () => { const o = outcome(null, { ok: false, kind: 'timeout', message: 'too slow' }); o.toolCalls = [{ toolUseId: 'a', name: 'mcp__playwright-test__browser_navigate', input: {}, resultText: null, isError: false }]; return o; } });
    assert.equal(again.failure?.kind, 'timeout');
  });

  it('refuses a seed whose start address is not https on an approved host', () => {
    assert.throws(() => plannerSeedSource({ profileDir: 'p', allowedHosts: ['devtest.example.com'], startUrl: 'http://devtest.example.com/', headless: false }), /https address on an allowed host/);
    assert.throws(() => plannerSeedSource({ profileDir: 'p', allowedHosts: ['devtest.example.com'], startUrl: 'https://evil.example.org/', headless: false }), /allowed host/);
    assert.throws(() => plannerSeedSource({ profileDir: 'p', allowedHosts: [], startUrl: ORION, headless: false }), /at least one allowed host/);
  });

  it('a seed attaches to a signed-in Edge only by a loopback debugging address; without one it launches its own', () => {
    const base = { profileDir: 'p', allowedHosts: ['devtest.example.com'], startUrl: ORION, headless: false };
    const attach = plannerSeedSource({ ...base, cdpEndpoint: 'http://127.0.0.1:9222' });
    assert.match(attach, /connectOverCDP\(CDP_ENDPOINT\)/);
    assert.match(attach, /const CDP_ENDPOINT: string \| null = "http:\/\/127\.0\.0\.1:9222"/);
    assert.match(attach, /isNavigationRequest/, 'the host restriction stays');
    assert.match(plannerSeedSource(base), /const CDP_ENDPOINT: string \| null = null;/);
    for (const bad of ['http://example.com:9222', 'https://127.0.0.1:9222', 'http://127.0.0.1:9222/json', 'ws://127.0.0.1:9222', 'http://localhost:9222']) {
      assert.throws(() => plannerSeedSource({ ...base, cdpEndpoint: bad }), /loopback address/, bad);
    }
  });

  it('PlannerAgentRunner exposes one method and passes the injected run through', async () => {
    const attemptDir = path.join(mkdtempSync(path.join(os.tmpdir(), 'gk-planner-agent-')), 'attempt');
    let seen: ClaudeRunRequest | null = null;
    const runner = new PlannerAgentRunner({ executable: 'x', run: async (r) => { seen = r; writeFileSync(path.join(r.cwd, 'specs', 'plan.md'), '# p\n\n## Scenario 1: TC-001 t\n'); r.conversation!.next({ isError: false, subtype: 'success' } as never, 0); return outcome({}); } });
    const r = await runner.run({ bcfg: bcfg as never, startUrl: ORION, attemptDir, storyId: STORY, runId: RUN_A, executionId: EXEC, caseIds: ['TC-001'], inputs: {}, batches: [{ caseIds: ['TC-001'], inputs: {}, skeleton: '#' }], suppliedValues: [] });
    assert.equal(r.ok, true);
    assert.equal((seen as ClaudeRunRequest | null)?.toolProfile, 'planner-agent');
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Batches: one agent session, one turn per batch, one plan.md that only grows.

const scen = (n: number, id: string): string => `## Scenario ${n}: ${id} Synthetic\n\n- Outcome: Planned\n\n`;
const OK = { isError: false, subtype: 'success' } as never;

describe('checkBatchTurn (pure)', () => {
  it('accepts the first batch and an append that adds exactly the batch scenarios', () => {
    const one = '# plan\n\n' + scen(1, 'TC-001') + scen(2, 'TC-002');
    assert.equal(checkBatchTurn('', one, ['TC-001', 'TC-002']), null);
    assert.equal(checkBatchTurn(one, one + scen(3, 'TC-003'), ['TC-003']), null);
    assert.equal(checkBatchTurn(one.replace(/\n/g, '\r\n'), one + scen(3, 'TC-003'), ['TC-003']), null, 'line endings do not matter');
  });
  it('refuses a missing file, an unchanged file, a rewritten or shortened earlier part, a duplicate, a missing case and a foreign case', () => {
    const one = '# plan\n\n' + scen(1, 'TC-001');
    assert.match(checkBatchTurn('', null, ['TC-001']) ?? '', /not written/);
    assert.match(checkBatchTurn(one, one, ['TC-002']) ?? '', /missing: TC-002/);
    assert.match(checkBatchTurn(one, one.replace('Synthetic', 'Changed') + scen(2, 'TC-002'), ['TC-002']) ?? '', /earlier part of the plan was changed/);
    assert.match(checkBatchTurn(one, '# plan\n\n' + scen(2, 'TC-002'), ['TC-002']) ?? '', /earlier part of the plan was changed/);
    assert.match(checkBatchTurn(one, one + scen(2, 'TC-002') + scen(2, 'TC-002'), ['TC-002']) ?? '', /more than once/);
    assert.match(checkBatchTurn(one, one + scen(2, 'TC-002') + scen(3, 'TC-003'), ['TC-002']) ?? '', /not in this batch: TC-003/);
    assert.match(checkBatchTurn(one, one + scen(1, 'TC-001'), ['TC-002']) ?? '', /missing: TC-002; not in this batch: TC-001/, 'an earlier case cannot be repeated');
  });
});

describe('runPlannerAgent with batches: one session, append-only plan', () => {
  const bcfg = { repoRoot: process.cwd(), profileDir: 'C:/synthetic/profile', headless: false, appHosts: ['devtest.example.com'], identityProviderHosts: [], model: 'sonnet', sessionTimeoutMs: 60_000, budgetUsd: 1, claudePath: undefined };
  const batches = [
    { caseIds: ['TC-001', 'TC-002', 'TC-003'], inputs: { 'approved-cases.json': ['a'], 'test-data.json': [{ name: 'Data A' }] }, skeleton: '# p\n\n' },
    { caseIds: ['TC-004', 'TC-005'], inputs: { 'approved-cases.json': ['b'], 'test-data.json': [{ name: 'Data B' }] }, skeleton: '' },
    { caseIds: ['TC-006'], inputs: { 'approved-cases.json': ['c'], 'test-data.json': [] }, skeleton: '' },
  ];
  const session = async (writePlan: (planFile: string, turn: number, previous: string) => void, over: Partial<PlannerAgentRequest> = {}) => {
    const attemptDir = path.join(mkdtempSync(path.join(os.tmpdir(), 'gk-planner-batches-')), 'attempt');
    const log = { runs: 0, messages: [] as string[], existing: [] as string[][], batchFiles: [] as Array<Record<string, string[]>>, plans: [] as string[], first: '' };
    const result = await runPlannerAgent({
      bcfg: bcfg as never, startUrl: ORION, attemptDir, storyId: STORY, runId: RUN_A, executionId: EXEC, caseIds: batches.flatMap((b) => b.caseIds), inputs: {}, batches, suppliedValues: [], ...over,
    }, {
      executable: 'x',
      run: async (req) => {
        log.runs++;
        log.first = req.prompt;
        const planFile = path.join(req.cwd, 'specs', 'plan.md');
        for (let turn = 0; ; turn++) {
          // what exists in input/ when this turn starts: a later batch's files must not exist yet
          log.existing.push(readdirSync(path.join(req.cwd, 'input')).filter((n) => n.startsWith('batch-')).sort());
          log.batchFiles.push(Object.fromEntries<string[]>(readdirSync(path.join(req.cwd, 'input')).filter((n) => n.startsWith('batch-')).map((n) => [n, readdirSync(path.join(req.cwd, 'input', n)).sort()])));
          const previous = existsSync(planFile) ? readFileSync(planFile, 'utf8') : '';
          writePlan(planFile, turn, previous);
          if (existsSync(planFile)) log.plans.push(readFileSync(planFile, 'utf8'));
          const step = req.conversation!.next(OK, turn);
          if ('message' in step) log.messages.push(step.message);
          if ('abort' in step) return outcome(null, { ok: false, kind: 'guard-violation', message: `Run aborted: ${step.abort}.` });
          if ('done' in step) return outcome(null);
        }
      },
    });
    return { result, log, attemptDir };
  };
  const goodPlan = (planFile: string, turn: number, previous: string): void => {
    const adds = ['TC-001|TC-002|TC-003', 'TC-004|TC-005', 'TC-006'][turn].split('|');
    const n0 = batches.slice(0, turn).reduce((a, b) => a + b.caseIds.length, 0);
    writeFileSync(planFile, (turn === 0 ? '# plan\n\n' : previous) + adds.map((id, i) => scen(n0 + i + 1, id)).join(''));
  };

  it('uses ONE session for every batch: one run, the next batch sent as the next turn, the plan only grows', async () => {
    const { result, log, attemptDir } = await session(goodPlan);
    assert.equal(result.ok, true, JSON.stringify(result.failure));
    assert.equal(log.runs, 1, 'the agent is started once, not once per batch');
    assert.deepEqual(result.batches, { total: 3, completed: 3, failed: null });
    assert.equal(log.messages.length, 2, 'batches 2 and 3 arrive as turns of the same session');
    assert.match(log.first, /There are 6 approved test cases in total \(TC-001, TC-002, TC-003, TC-004, TC-005, TC-006\). You receive them in 3 batch/);
    assert.match(log.first, /Batch 1 of 3. Plan exactly these approved cases: TC-001, TC-002, TC-003/);
    assert.match(log.messages[0], /Batch 2 of 3. Plan exactly these approved cases: TC-004, TC-005/);
    assert.match(log.messages[1], /Batch 3 of 3. Plan exactly these approved cases: TC-006/);
    assert.match(log.messages[0], /ADD this batch|added at the END|at the END/);
    assert.ok(!/TC-001|TC-006/.test(log.messages[0].replace('approved cases:', '')), 'a batch message names only its own cases');
    // sequential growth: every saved state starts with the previous one
    for (let i = 1; i < log.plans.length; i++) assert.ok(log.plans[i].startsWith(log.plans[i - 1]), `state ${i} keeps state ${i - 1}`);
    const ids = [...(result.planMarkdown ?? '').matchAll(/^## Scenario \d+: (TC-\d{3})/gm)].map((m) => m[1]);
    assert.deepEqual(ids, ['TC-001', 'TC-002', 'TC-003', 'TC-004', 'TC-005', 'TC-006'], 'no case missing, none twice, in order');
    assert.ok(!existsSync(attemptDir));
  });

  it('creates plan.md in the first batch and writes each batch\'s files only when its turn starts, each with only its own data', async () => {
    const { log } = await session(goodPlan);
    assert.equal(log.plans[0].includes('TC-004'), false, 'the first batch creates the file with its own scenarios only');
    assert.deepEqual(log.existing, [['batch-1'], ['batch-1', 'batch-2'], ['batch-1', 'batch-2', 'batch-3']], 'a later batch does not exist before its turn');
    assert.deepEqual(log.batchFiles[0]['batch-1'], ['approved-cases.json', 'plan-skeleton.md', 'test-data.json']);
  });

  it('gives each batch only its own approved cases and mapped test data (file content)', async () => {
    const attemptDir = path.join(mkdtempSync(path.join(os.tmpdir(), 'gk-planner-batches-')), 'attempt');
    const seen: Record<string, string> = {};
    await runPlannerAgent({ bcfg: bcfg as never, startUrl: ORION, attemptDir, storyId: STORY, runId: RUN_A, executionId: EXEC, caseIds: batches.flatMap((b) => b.caseIds), inputs: {}, batches, suppliedValues: [] }, {
      executable: 'x',
      run: async (req) => {
        for (let turn = 0; ; turn++) {
          goodPlan(path.join(req.cwd, 'specs', 'plan.md'), turn, existsSync(path.join(req.cwd, 'specs', 'plan.md')) ? readFileSync(path.join(req.cwd, 'specs', 'plan.md'), 'utf8') : '');
          seen[`data${turn + 1}`] = readFileSync(path.join(req.cwd, 'input', `batch-${turn + 1}`, 'test-data.json'), 'utf8');
          const step = req.conversation!.next(OK, turn);
          if ('done' in step) return outcome(null);
        }
      },
    });
    assert.match(seen.data1, /Data A/); assert.ok(!/Data B/.test(seen.data1));
    assert.match(seen.data2, /Data B/); assert.ok(!/Data A/.test(seen.data2));
    assert.equal(JSON.parse(seen.data3).length, 0);
  });

  it('stops at the failed batch and reports it: a rewritten earlier scenario, a duplicate, a missing case or a failed turn; later batches are never written', async () => {
    const cases: Array<[string, (planFile: string, turn: number, previous: string) => void, RegExp]> = [
      ['rewrites an earlier scenario', (p, t, prev) => (t === 1 ? writeFileSync(p, prev.replace('Synthetic', 'Changed') + scen(4, 'TC-004') + scen(5, 'TC-005')) : goodPlan(p, t, prev)), /Batch 2 of 3 failed: an earlier part of the plan was changed/],
      ['duplicates a scenario', (p, t, prev) => (t === 1 ? writeFileSync(p, prev + scen(4, 'TC-004') + scen(5, 'TC-005') + scen(5, 'TC-005')) : goodPlan(p, t, prev)), /Batch 2 of 3 failed: scenario TC-005 was added more than once/],
      ['omits a case', (p, t, prev) => (t === 1 ? writeFileSync(p, prev + scen(4, 'TC-004')) : goodPlan(p, t, prev)), /Batch 2 of 3 failed: .*missing: TC-005/],
      ['repeats an earlier case', (p, t, prev) => (t === 1 ? writeFileSync(p, prev + scen(4, 'TC-004') + scen(5, 'TC-005') + scen(6, 'TC-001')) : goodPlan(p, t, prev)), /Batch 2 of 3 failed: .*not in this batch: TC-001/],
    ];
    for (const [name, write, expected] of cases) {
      const { result, log } = await session(write);
      assert.equal(result.ok, false, name);
      assert.equal(result.failure?.kind, 'batch-failed', name);
      assert.match(result.failure?.message ?? '', expected, name);
      assert.deepEqual([result.batches.completed, result.batches.failed], [1, 2], name);
      assert.equal(log.existing.length, 2, `${name}: the session stopped before batch 3`);
      assert.ok(!log.existing.some((e) => e.includes('batch-3')), `${name}: batch 3 was never written`);
    }
    // a first batch that writes nothing
    const none = await session(() => undefined);
    assert.match(none.result.failure?.message ?? '', /Batch 1 of 3 failed: specs\/plan.md was not written/);
    // a turn that does not succeed
    const attemptDir = path.join(mkdtempSync(path.join(os.tmpdir(), 'gk-planner-batches-')), 'attempt');
    const bad = await runPlannerAgent({ bcfg: bcfg as never, startUrl: ORION, attemptDir, storyId: STORY, runId: RUN_A, executionId: EXEC, caseIds: ['TC-001'], inputs: {}, batches: [batches[0]], suppliedValues: [] }, {
      executable: 'x', run: async (req) => { const st = req.conversation!.next({ isError: true, subtype: 'error_max_turns' } as never, 0); return outcome(null, { ok: false, kind: 'guard-violation', message: `Run aborted: ${'abort' in st ? st.abort : ''}.` }); },
    });
    assert.equal(bad.failure?.kind, 'batch-failed');
    assert.match(bad.failure?.message ?? '', /Batch 1 of 3 failed|Batch 1 of 1 failed: the agent turn did not succeed \(error_max_turns\)/);
  });

  it('scales the session limits with the number of batches and reports an early end as incomplete', async () => {
    let limits: [number, number] = [0, 0];
    const attemptDir = path.join(mkdtempSync(path.join(os.tmpdir(), 'gk-planner-batches-')), 'attempt');
    const r = await runPlannerAgent({ bcfg: bcfg as never, startUrl: ORION, attemptDir, storyId: STORY, runId: RUN_A, executionId: EXEC, caseIds: batches.flatMap((b) => b.caseIds), inputs: {}, batches, suppliedValues: [] }, {
      executable: 'x', run: async (req) => { limits = [req.timeoutMs, req.maxBudgetUsd]; return outcome(null); },
    });
    assert.deepEqual(limits, [180_000, 3]);
    assert.equal(r.failure?.kind, 'incomplete', 'a session that ends before every batch was written is never a complete plan');
    assert.match(r.failure?.message ?? '', /ended after 0 of 3 batches/);
  });

  it('plannerBatchMessage tells the agent to append, never to rewrite, and to stop after the batch', () => {
    const m = plannerBatchMessage(1, 3, batches[1]);
    assert.match(m, /Every earlier line must stay exactly as it is/);
    assert.match(m, /Do not continue to the next batch/);
    assert.match(plannerBatchMessage(0, 3, batches[0]), /create specs\/plan.md from this batch/);
  });
});

describe('the multi-turn runtime (one process, several user turns)', () => {
  // A stand-in for the CLI: it answers each stream-json user turn with a result event and exits when its input is closed.
  const script = (): string => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'gk-fake-conv-'));
    const file = path.join(dir, 'fake-conversation.mjs');
    writeFileSync(file, [
      "import readline from 'node:readline';",
      "const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');",
      "emit({ type: 'system', subtype: 'init', model: 'fake', permissionMode: 'dontAsk', tools: [], mcp_servers: [{ name: 'playwright-test', status: 'connected' }], session_id: 's', claude_code_version: 't' });",
      "let n = 0;",
      "readline.createInterface({ input: process.stdin }).on('line', (l) => { const m = JSON.parse(l); n++; emit({ type: 'result', subtype: n === Number(process.env.FAIL_AT ?? 0) ? 'error_max_turns' : 'success', is_error: n === Number(process.env.FAIL_AT ?? 0), result: JSON.stringify({ turn: n, pid: process.pid, role: m.message.role, text: m.message.content[0].text, argv: process.argv.slice(2) }), num_turns: 1 }); }).on('close', () => process.exit(0));",
    ].join('\n'));
    return file;
  };
  const request = (conv: NonNullable<ClaudeRunRequest['conversation']>, env: Record<string, string> = {}): ClaudeRunRequest => ({
    executable: process.execPath, executablePrefixArgs: [script()], cwd: process.cwd(), prompt: 'first turn', appendSystemPrompt: 'sys', jsonSchema: { type: 'object' }, model: 'sonnet',
    timeoutMs: 20_000, maxBudgetUsd: 1, maxMcpOutputTokens: 1000, toolProfile: 'none', conversation: conv, baseEnv: { ...process.env, ...env },
  });

  it('sends each next batch to the SAME process, ends it when done, and needs no structured output', async () => {
    const texts: string[] = [];
    const out = await runClaude(request({ next: (r, turn) => { texts.push(String(r.resultText)); return turn < 2 ? { message: `turn ${turn + 2}` } : { done: true }; } }));
    assert.equal(out.ok, true, JSON.stringify(out.failure));
    const turns = texts.map((t) => JSON.parse(t) as { turn: number; pid: number; role: string; text: string; argv: string[] });
    assert.deepEqual(turns.map((t) => [t.turn, t.text, t.role]), [[1, 'first turn', 'user'], [2, 'turn 2', 'user'], [3, 'turn 3', 'user']]);
    assert.equal(new Set(turns.map((t) => t.pid)).size, 1, 'one process served every turn');
    assert.equal(out.process.exitCode, 0);
    const args = buildClaudeArgs(request({ next: () => ({ done: true }) }));
    assert.equal(args[args.indexOf('--input-format') + 1], 'stream-json');
    assert.ok(!args.includes('--json-schema'), 'no structured output is requested for a conversation');
    assert.ok(buildClaudeArgs({ ...request({ next: () => ({ done: true }) }), conversation: undefined }).includes('--json-schema'), 'single-turn sessions are unchanged');
  });

  it('aborts the whole session when the caller stops it after a failed turn', async () => {
    const out = await runClaude(request({ next: (_r, turn) => (turn >= 1 ? { abort: 'batch 2 of 3 failed: the agent turn did not succeed' } : { message: 'second' }) }));
    assert.equal(out.ok, false);
    assert.match(out.failure?.message ?? '', /batch 2 of 3 failed/);
  });
});

describe('Save Plan with batches of 3 (service level)', () => {
  const FOUR = ['TC-001', 'TC-002', 'TC-003', 'TC-004'];

  it('splits the approved cases into batches of 3, gives each only its mapped data, and validates the finished plan once', async () => {
    assert.equal(PLANNER_BATCH_SIZE, 3);
    const s = await setup({ ids: FOUR });
    const r = await save(s);
    assert.equal(r.status, 'succeeded', JSON.stringify(r.failure));
    const req = s.seen.requests[0];
    assert.equal(s.seen.requests.length, 1, 'one agent run for every batch');
    assert.deepEqual(req.batches.map((b) => [...b.caseIds]), [['TC-001', 'TC-002', 'TC-003'], ['TC-004']]);
    const dataNames = (i: number): string[] => (req.batches[i].inputs['test-data.json'] as Array<{ name: string }>).map((d) => d.name);
    assert.deepEqual(dataNames(0), ['Existing VCC ID', 'Third VCC ID']);
    assert.deepEqual(dataNames(1), ['Fourth VCC ID']);
    const values = JSON.stringify(req.batches.map((b) => b.inputs['test-data.json']));
    assert.ok(values.indexOf(THIRD) > values.indexOf(SECOND), 'each value sits only in its own batch');
    assert.ok(!JSON.stringify(req.batches[0].inputs).includes(THIRD) && !JSON.stringify(req.batches[1].inputs).includes(VALUE) && !JSON.stringify(req.batches[1].inputs).includes(SECOND));
    assert.deepEqual((req.batches[0].inputs['approved-cases.json'] as Array<{ localCaseId: string }>).map((c) => c.localCaseId), ['TC-001', 'TC-002', 'TC-003']);
    assert.deepEqual((req.batches[1].inputs['approved-cases.json'] as Array<{ localCaseId: string }>).map((c) => c.localCaseId), ['TC-004']);
    // the shared inputs are the execution story only; no supplied value
    assert.deepEqual(Object.keys(req.inputs).sort(), ['execution-story.json', 'story.json']);
    // skeleton parts: header only in the first, footer only in the last, scenario numbers run on
    assert.match(req.batches[0].skeleton, /^# Playwright test plan/);
    assert.ok(!/^# Playwright test plan/m.test(req.batches[1].skeleton) && !/## Not covered/.test(req.batches[0].skeleton) && /## Not covered/.test(req.batches[1].skeleton));
    assert.match(req.batches[1].skeleton, /## Scenario 4: TC-004/);
    // the stored plan is the whole thing, in the generator's format
    assert.deepEqual(parsePlanCases(readFileSync(path.join(s.dir, 'plan.md'), 'utf8')).map((c) => c.caseId), FOUR);
    assert.match(s.logs.join('\n'), /Planner agent finished \(1 of 1 batch/);
  });

  it('runs the final validation after all batches and not before: a failed batch saves nothing and reports the batch', async () => {
    const s = await setup({ ids: FOUR, agent: () => ({ ...base, ok: false, failure: { kind: 'batch-failed', message: 'Batch 2 of 2 failed: scenario TC-004 was added more than once' }, batches: { total: 2, completed: 1, failed: 2 } }) });
    const r = await save(s);
    assert.equal(r.status, 'failed');
    assert.match(r.failure?.message ?? '', /batch-failed: Batch 2 of 2 failed: scenario TC-004 was added more than once/);
    assert.ok(!existsSync(path.join(s.dir, 'plan.md')));
    assert.ok(!s.logs.some((l) => /Validating the plan/.test(l)), 'the plan was never validated or stored');
  });

  it('still refuses a finished plan that misses a case, even though every batch ended', async () => {
    const s = await setup({ ids: FOUR, agent: (r) => ({ ...base, planMarkdown: fill(full(r)).replace(/## Scenario 4: TC-004[\s\S]*?(?=## Not covered)/, '') }) });
    const r = await save(s);
    assert.equal(r.failure?.kind, 'invalid-output');
    assert.match(r.failure?.message ?? '', /TC-004 is approved but not in the plan/);
  });
});

describe('instructionValues', () => {
  it('picks out quoted text and identifier-like words that contain a digit, and nothing else', () => {
    assert.deepEqual(instructionValues('search visit ID 975179093 then open "Supporting evidence" and use code VCC-4711.'), ['Supporting evidence', '975179093', 'VCC-4711']);
    assert.deepEqual(instructionValues('click the button and check the page'), []);
    assert.deepEqual(instructionValues(''), []);
  });
});
