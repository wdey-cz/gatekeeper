// The standalone Healer agent: workspace, tools, guard policy, single turn and the files read back. Fake Claude only: no browser, no Claude, no ADO.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { GENERATOR_MCP_TOOLS } from '../execute/generatorAgent';
import { HEALER_AGENT_NAME, healerAgentPrompt, runHealerAgent, type HealerAgentRequest } from '../execute/healerAgent';
import { buildClaudeArgs, type ClaudeRunRequest } from '../runtime/claude';
import { outcome } from './fixtures/fakeClaude';

const bcfg = { repoRoot: process.cwd(), profileDir: 'C:/synthetic/profile', headless: false, appHosts: ['devtest.example.com'], identityProviderHosts: ['login.example.com'], model: 'sonnet', sessionTimeoutMs: 60_000, budgetUsd: 1, claudePath: undefined };
const spec = (id: string): string => `import { test, expect } from '@playwright/test';\nimport { gk } from 'gatekeeper-gk';\n\ntest(${JSON.stringify(`${id} | ADO not published | widget`)}, async ({ page }) => {\n  await gk.verify(page, '${id}', '${id}.S1', async () => { await expect(page.locator('main')).toBeVisible(); });\n});\n`;
const failures = [{ testId: 'T001', file: 'a.spec.ts', title: 'TC-001 | ADO not published | widget', caseId: 'TC-001', error: 'strict mode violation' }];

describe('runHealerAgent', () => {
  const run = async (fake: (r: ClaudeRunRequest, ws: string) => void, over: Partial<HealerAgentRequest> = {}) => {
    const attemptDir = path.join(mkdtempSync(path.join(os.tmpdir(), 'gk-healer-agent-')), 'attempt');
    const seen: { req: ClaudeRunRequest | null; input: string[]; generated: string[]; policy: string; failures: string } = { req: null, input: [], generated: [], policy: '', failures: '' };
    const result = await runHealerAgent({
      bcfg: bcfg as never, startUrl: 'https://devtest.example.com/orion/queue', attemptDir, storyId: 1, runId: '20261212T140246Z-ba2bcc', executionId: 'ES20261214T130156Z-3b3c73',
      files: [{ path: 'a.spec.ts', content: spec('TC-001') }], failures, inputs: { 'story.json': { storyId: 1 } }, textInputs: { 'plan.md': '# plan\n' }, suppliedValues: ['VCC-4711'], ...over,
    }, {
      executable: 'claude-unused',
      run: async (req) => {
        seen.req = req;
        seen.input = readdirSync(path.join(req.cwd, 'input')).sort();
        seen.generated = readdirSync(path.join(req.cwd, 'generated')).sort();
        seen.policy = readFileSync(req.plannerAgent!.env.GK_PLANNER_GUARD_POLICY, 'utf8');
        seen.failures = readFileSync(path.join(req.cwd, 'input', 'failures.json'), 'utf8');
        fake(req, req.cwd);
        return outcome({ summary: 'Fixed.' });
      },
    });
    return { result, seen, attemptDir };
  };

  it('gives the agent copies of the spec files, the failures and the plan, reads the edited files back and removes the attempt folder', async () => {
    const { result, seen, attemptDir } = await run((_r, ws) => writeFileSync(path.join(ws, 'generated', 'a.spec.ts'), spec('TC-001').replace("page.locator('main')", "page.getByRole('main')"), 'utf8'));
    assert.equal(result.ok, true, JSON.stringify(result.failure));
    assert.deepEqual(result.files.map((f) => f.path), ['a.spec.ts']);
    assert.ok(result.files[0].content.includes("getByRole('main')"));
    assert.equal(result.report, 'Fixed.');
    assert.deepEqual(seen.generated, ['a.spec.ts']);
    assert.ok(seen.input.includes('failures.json') && seen.input.includes('plan.md') && seen.input.includes('story.json'));
    assert.equal(JSON.parse(seen.failures)[0].caseId, 'TC-001');
    assert.ok(!existsSync(attemptDir), 'the attempt folder is removed');
  });

  it('uses the planner-agent profile with the Generator tools, no Bash, a hash-pinned guard policy that never holds a value, and one turn', async () => {
    const { seen } = await run(() => undefined);
    const req = seen.req!;
    assert.equal(req.toolProfile, 'planner-agent');
    assert.equal(req.plannerAgent!.agent, HEALER_AGENT_NAME);
    assert.deepEqual(req.plannerAgent!.tools, [...GENERATOR_MCP_TOOLS]);
    assert.deepEqual(req.plannerAgent!.builtinTools, ['Glob', 'Grep', 'Read', 'Write', 'Edit']);
    assert.ok(!/\bBash\b/.test(buildClaudeArgs(req).join(' ')));
    assert.equal(req.conversation, undefined, 'a single turn, no batches');
    assert.ok(!seen.policy.includes('VCC-4711'), 'the guard policy holds only hashes');
    const policy = JSON.parse(seen.policy) as { suppliedSha256: string[]; generatedDir: string; allowedHosts: string[] };
    assert.equal(policy.suppliedSha256.length >= 1, true);
    assert.deepEqual(policy.allowedHosts.sort(), ['devtest.example.com', 'login.example.com']);
    assert.match(healerAgentPrompt({ storyId: 1, runId: 'r', executionId: 'e', failures }), /Do not run the tests/);
  });

  it('reports an agent failure and refuses to start with nothing to repair, a bad file name, or without the agent definition', async () => {
    const failed = await runHealerAgent({ bcfg: bcfg as never, startUrl: 'https://devtest.example.com/x', attemptDir: path.join(mkdtempSync(path.join(os.tmpdir(), 'gk-healer-agent-')), 'a'), storyId: 1, runId: 'r', executionId: 'e', files: [{ path: 'a.spec.ts', content: spec('TC-001') }], failures, inputs: {}, textInputs: {}, suppliedValues: [] }, { executable: 'x', run: async () => outcome(null, { ok: false, kind: 'timeout', message: 'too slow' }) });
    assert.deepEqual([failed.ok, failed.failure?.kind], [false, 'timeout']);
    const empty = await run(() => undefined, { failures: [] });
    assert.equal(empty.result.failure?.kind, 'nothing-to-heal');
    const badName = await run(() => undefined, { files: [{ path: '../evil.spec.ts', content: 'x' }] });
    assert.equal(badName.result.failure?.kind, 'internal');
    const missing = await runHealerAgent({ bcfg: { ...bcfg, repoRoot: os.tmpdir() } as never, startUrl: 'https://devtest.example.com/x', attemptDir: path.join(mkdtempSync(path.join(os.tmpdir(), 'gk-healer-agent-')), 'a'), storyId: 1, runId: 'r', executionId: 'e', files: [], failures, inputs: {}, textInputs: {}, suppliedValues: [] });
    assert.equal(missing.failure?.kind, 'agent-missing');
  });
});

describe('runHealerAgent: the dedicated sign-in account (owner decision 2026-12-15)', () => {
  const LOGIN = 'qa.automation@example.org';
  const PASS = 'Zq7!synthetic-pass-9';
  const creds = { loginId: LOGIN, reveal: () => PASS };
  const go = async (over: { toolText?: string; writeSpec?: string } = {}, withAccount = true) => {
    const attemptDir = path.join(mkdtempSync(path.join(os.tmpdir(), 'gk-healer-agent-')), 'attempt');
    const seen: { input: string[]; signin: string | null; policy: string; prompt: string } = { input: [], signin: null, policy: '', prompt: '' };
    const traced: string[] = [];
    const progress: string[] = [];
    const result = await runHealerAgent({
      bcfg: { ...bcfg, ...(withAccount ? { autoSignIn: creds } : {}) } as never, startUrl: 'https://devtest.example.com/orion/queue', attemptDir, storyId: 1, runId: '20261212T140246Z-ba2bcc', executionId: 'ES20261214T130156Z-3b3c73',
      files: [{ path: 'a.spec.ts', content: spec('TC-001') }], failures, inputs: {}, textInputs: {}, suppliedValues: [],
      trace: (e) => traced.push(JSON.stringify(e)), onProgress: (e) => progress.push(JSON.stringify(e)),
    }, {
      executable: 'claude-unused',
      run: async (req) => {
        seen.input = readdirSync(path.join(req.cwd, 'input')).sort();
        const f = path.join(req.cwd, 'input', 'signin.json');
        seen.signin = existsSync(f) ? readFileSync(f, 'utf8') : null;
        seen.policy = readFileSync(req.plannerAgent!.env.GK_PLANNER_GUARD_POLICY, 'utf8');
        seen.prompt = req.prompt;
        req.onProgress?.({ kind: 'text', detail: `typed ${PASS} for ${LOGIN}` } as never);
        if (over.writeSpec) writeFileSync(path.join(req.cwd, 'generated', 'a.spec.ts'), over.writeSpec, 'utf8');
        const o = outcome({ summary: 'Signed in and fixed.' });
        o.toolCalls.push({ name: 'mcp__playwright-test__browser_type', input: { element: 'Password', text: PASS }, resultText: `typed ${PASS}`, isError: false } as never);
        return o;
      },
    });
    return { result, seen, traced, progress };
  };

  it('writes the account into the temporary workspace only, gives the guard hashes only, tells the agent when to use it and scrubs the trace and progress', async () => {
    const { result, seen, traced, progress } = await go();
    assert.equal(result.ok, true, JSON.stringify(result.failure));
    assert.ok(seen.input.includes('signin.json'));
    assert.deepEqual(JSON.parse(seen.signin!), { note: JSON.parse(seen.signin!).note, loginId: LOGIN, password: PASS });
    assert.ok(!seen.policy.includes(PASS) && !seen.policy.includes(LOGIN), 'the guard policy holds only hashes');
    assert.ok(seen.policy.includes('signInPasswordSha256') && seen.policy.includes('signInLoginSha256'));
    assert.match(seen.prompt, /input\/signin\.json/);
    assert.ok(!seen.prompt.includes(PASS) && !seen.prompt.includes(LOGIN), 'the prompt never carries the values');
    const all = [...traced, ...progress].join('\n');
    assert.ok(!all.includes(PASS) && !all.includes(LOGIN), 'the trace and progress are scrubbed');
    assert.ok(all.includes('<sign-in>'));
  });

  it('adds nothing without a configured account, and discards an output that contains the credentials', async () => {
    const none = await go({}, false);
    assert.equal(none.seen.signin, null);
    assert.ok(!none.seen.policy.includes('signInPasswordSha256'));
    assert.ok(!/signin\.json/.test(none.seen.prompt));
    const leaked = await go({ writeSpec: `${spec('TC-001')}// ${PASS}\n` });
    assert.equal(leaked.result.ok, false);
    assert.equal(leaked.result.failure?.kind, 'secret-in-output');
    assert.deepEqual(leaked.result.files, []);
    assert.equal(leaked.result.report, '');
  });
});

describe('runHealerAgent: the supplied test data (owner decision 2026-12-15)', () => {
  const VISIT = 'VST-48213-synthetic';
  const data = [{ name: 'Visit ID of review', value: VISIT }];
  const go = async (writeSpec?: string, withData = true) => {
    const attemptDir = path.join(mkdtempSync(path.join(os.tmpdir(), 'gk-healer-agent-')), 'attempt');
    const seen = { file: null as string | null, policy: '', prompt: '' };
    const result = await runHealerAgent({
      bcfg: bcfg as never, startUrl: 'https://devtest.example.com/orion/queue', attemptDir, storyId: 1, runId: '20261212T140246Z-ba2bcc', executionId: 'ES20261214T130156Z-3b3c73',
      files: [{ path: 'a.spec.ts', content: spec('TC-001') }], failures, inputs: {}, textInputs: {}, suppliedValues: withData ? [VISIT] : [], ...(withData ? { suppliedData: data } : {}),
    }, {
      executable: 'claude-unused',
      run: async (req) => {
        const f = path.join(req.cwd, 'input', 'supplied-data.json');
        seen.file = existsSync(f) ? readFileSync(f, 'utf8') : null;
        seen.policy = readFileSync(req.plannerAgent!.env.GK_PLANNER_GUARD_POLICY, 'utf8');
        seen.prompt = req.prompt;
        if (writeSpec) writeFileSync(path.join(req.cwd, 'generated', 'a.spec.ts'), writeSpec, 'utf8');
        return outcome({ summary: `Opened ${VISIT} and checked the card.` });
      },
    });
    return { result, seen };
  };

  it('writes the values into the temporary workspace, tells the agent to use them to explore, hashes them for the guard and redacts the report', async () => {
    const { result, seen } = await go();
    assert.equal(result.ok, true, JSON.stringify(result.failure));
    assert.deepEqual(JSON.parse(seen.file!).data, data);
    assert.match(seen.prompt, /input\/supplied-data\.json/);
    assert.ok(!seen.prompt.includes(VISIT), 'the prompt never carries a value');
    assert.ok(!seen.policy.includes(VISIT), 'the guard policy holds hashes only');
    assert.ok(!result.report.includes(VISIT) && result.report.includes('<Visit ID of review>'), 'the report keeps the name, not the value');
  });

  it('adds nothing without data, and discards a test file that contains a value', async () => {
    const none = await go(undefined, false);
    assert.equal(none.seen.file, null);
    assert.ok(!/supplied-data\.json/.test(none.seen.prompt));
    const leaked = await go(`${spec('TC-001')}// ${VISIT}\n`);
    assert.equal(leaked.result.ok, false);
    assert.equal(leaked.result.failure?.kind, 'data-in-output');
    assert.ok(!JSON.stringify(leaked.result).includes(VISIT), 'the refusal names the data, not the value');
    assert.deepEqual(leaked.result.files, []);
  });
});
