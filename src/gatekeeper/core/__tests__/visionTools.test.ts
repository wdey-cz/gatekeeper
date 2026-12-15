// Coordinate (Vision) tools of the Planner and Generator agents (GATEKEEPER_PLAYWRIGHT_VISION): the repository patch, the shared tool lists, the
// hash-pinned guard policy and the guard rules of both agents. Fake Claude and synthetic policies only: no browser, no Claude, no network.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { GENERATOR_MCP_TOOLS, GENERATOR_WITHHELD_TOOLS, runGeneratorAgent, generatorAgentPrompt } from '../execute/generatorAgent';
import {
  approvedScopeText, PLANNER_MCP_TOOLS, PLANNER_WITHHELD_TOOLS, plannerAgentPrompt, plannerAgentSystemPrompt, plannerBatchMessage, VISION_ALLOWED_TOOLS, VISION_DENIED_TOOLS, runPlannerAgent, visionPatchProblem, visionPolicy, withVisionTools,
} from '../execute/plannerAgent';
import { buildClaudeArgs, type ClaudeRunRequest } from '../runtime/claude';
import { outcome } from './fixtures/fakeClaude';

const P = 'mcp__playwright-test__';
const ORION = 'https://devtest.example.com/orion/queue';
const REPO = process.cwd();
const bcfg = { repoRoot: REPO, profileDir: 'C:/synthetic/profile', headless: false, appHosts: ['devtest.example.com'], identityProviderHosts: ['login.example.com'], model: 'sonnet', sessionTimeoutMs: 60_000, budgetUsd: 1, claudePath: undefined };
const ALL_SIX = ['browser_mouse_move_xy', 'browser_mouse_drag_xy', 'browser_mouse_wheel', 'browser_mouse_click_xy', 'browser_mouse_down', 'browser_mouse_up'].map((t) => P + t);

describe('the Playwright vision patch', () => {
  it('is applied: the installed MCP backend enables both "testing" and "vision" (the patch file is committed with the repository)', () => {
    assert.equal(visionPatchProblem(REPO), null);
    const source = readFileSync(path.join(REPO, 'node_modules', 'playwright', 'lib', 'mcp', 'test', 'browserBackend.js'), 'utf8');
    assert.match(source, /const config = \{ capabilities: \["testing", "vision"\] \};/);
    assert.ok(existsSync(path.join(REPO, 'patches', 'playwright+1.62.1.patch')));
    const pkg = JSON.parse(readFileSync(path.join(REPO, 'package.json'), 'utf8')) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string>; scripts: Record<string, string> };
    assert.equal({ ...pkg.dependencies, ...pkg.devDependencies }['@playwright/test'], '1.62.1', 'the Playwright version is pinned exactly');
    assert.equal(pkg.scripts.postinstall, 'patch-package', 'a patch that does not apply fails the installation');
  });

  it('reports a missing or unpatched backend instead of starting a session without it', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'gk-vision-'));
    assert.match(String(visionPatchProblem(root)), /not found/);
    const dir = path.join(root, 'node_modules', 'playwright', 'lib', 'mcp', 'test');
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'browserBackend.js'), 'const config = { capabilities: ["testing"] };');
    assert.match(String(visionPatchProblem(root)), /patch is not applied/);
  });
});

describe('the shared tool configuration', () => {
  it('withholds every coordinate tool when vision is off, and allows only move, drag and wheel when it is on', () => {
    const off = withVisionTools(PLANNER_MCP_TOOLS, PLANNER_WITHHELD_TOOLS, false);
    assert.deepEqual(off.tools, [...PLANNER_MCP_TOOLS]);
    for (const t of ALL_SIX) assert.ok(off.withheld.includes(t), `${t} withheld`);
    const on = withVisionTools(PLANNER_MCP_TOOLS, PLANNER_WITHHELD_TOOLS, true);
    assert.deepEqual(on.tools.filter((t) => ALL_SIX.includes(t)), [...VISION_ALLOWED_TOOLS]);
    assert.deepEqual(on.withheld.filter((t) => ALL_SIX.includes(t)), [...VISION_DENIED_TOOLS]);
    assert.ok(![...VISION_ALLOWED_TOOLS].some((t) => /click|down|up$/.test(t)));
    assert.equal(visionPolicy(false).enabled, false);
    assert.deepEqual(visionPolicy(true), { enabled: true, viewport: { width: 1280, height: 720 }, maxDragX: 900, maxDragY: 40, maxWheel: 1200 });
  });

  const plannerRequest = (): Parameters<typeof runPlannerAgent>[0] => ({
    bcfg: bcfg as never, startUrl: ORION, attemptDir: path.join(mkdtempSync(path.join(os.tmpdir(), 'gk-vision-planner-')), 'attempt'), storyId: 1, runId: '20261212T140246Z-ba2bcc',
    executionId: 'ES20261214T130156Z-3b3c73', caseIds: ['TC-001'], inputs: {}, batches: [{ caseIds: ['TC-001'], inputs: {}, skeleton: '# s\n' }], suppliedValues: [],
  });
  const generatorRequest = (): Parameters<typeof runGeneratorAgent>[0] => ({
    bcfg: bcfg as never, startUrl: ORION, attemptDir: path.join(mkdtempSync(path.join(os.tmpdir(), 'gk-vision-generator-')), 'attempt'), storyId: 1, runId: '20261212T140246Z-ba2bcc',
    executionId: 'ES20261214T130156Z-3b3c73', caseIds: ['TC-001'], approvedCases: [{ localCaseId: 'TC-001', title: 't' }] as never, testData: [], inputs: {}, textInputs: { 'plan.md': '# p\n' }, suppliedValues: [],
  });
  const capture = async (kind: 'planner' | 'generator', vision: boolean | undefined) => {
    const seen: { req: ClaudeRunRequest | null; policy: Record<string, unknown> } = { req: null, policy: {} };
    const deps = {
      executable: 'x',
      ...(vision === undefined ? {} : { vision }),
      run: async (req: ClaudeRunRequest) => {
        seen.req = req;
        seen.policy = JSON.parse(readFileSync(req.plannerAgent!.env.GK_PLANNER_GUARD_POLICY, 'utf8')) as Record<string, unknown>;
        return outcome(null, { ok: false, kind: 'timeout', message: 'stop' });
      },
    };
    const result = kind === 'planner' ? await runPlannerAgent(plannerRequest(), deps) : await runGeneratorAgent(generatorRequest(), deps);
    return { ...seen, result };
  };

  for (const kind of ['planner', 'generator'] as const) {
    it(`${kind}: vision is off by default; no coordinate tool is allowed and the guard policy says so`, async () => {
      const { req, policy } = await capture(kind, undefined);
      assert.ok(req);
      const spec = req!.plannerAgent!;
      assert.ok(!spec.tools.some((t) => ALL_SIX.includes(t)));
      for (const t of ALL_SIX) assert.ok(spec.disallowedTools.includes(t), `${t} is withheld`);
      assert.equal((policy.vision as { enabled: boolean }).enabled, false);
    });

    it(`${kind}: vision on gives the same bounded tools and the same policy; the MCP server and the hook are unchanged`, async () => {
      const { req, policy } = await capture(kind, true);
      const spec = req!.plannerAgent!;
      assert.deepEqual(spec.tools.filter((t) => ALL_SIX.includes(t)), [...VISION_ALLOWED_TOOLS]);
      assert.deepEqual(spec.disallowedTools.filter((t) => ALL_SIX.includes(t)), [...VISION_DENIED_TOOLS]);
      assert.deepEqual(policy.vision, visionPolicy(true));
      const mcp = JSON.parse(spec.mcpConfigJson) as { mcpServers: Record<string, { args: string[] }> };
      assert.deepEqual(Object.keys(mcp.mcpServers), ['playwright-test']);
      assert.equal(mcp.mcpServers['playwright-test'].args[1], 'run-test-mcp-server');
      assert.match(spec.settingsJson, /PreToolUse/);
      // the claude command line accepts the lists (every tool carries the Playwright Test prefix)
      const args = buildClaudeArgs({ ...req!, executable: 'x' } as never);
      assert.ok(args.includes('--disallowedTools'));
    });

    it(`${kind}: with vision on and the patch missing, no session starts`, async () => {
      const req = kind === 'planner' ? plannerRequest() : generatorRequest();
      const unpatched = mkdtempSync(path.join(os.tmpdir(), 'gk-vision-unpatched-'));
      mkdirSync(path.join(unpatched, '.claude', 'agents'), { recursive: true });
      const name = kind === 'planner' ? 'playwright-test-planner.md' : 'playwright-test-generator.md';
      writeFileSync(path.join(unpatched, '.claude', 'agents', name), readFileSync(path.join(REPO, '.claude', 'agents', name)));
      mkdirSync(path.join(unpatched, 'node_modules', '@playwright', 'test'), { recursive: true });
      writeFileSync(path.join(unpatched, 'node_modules', '@playwright', 'test', 'cli.js'), '');
      let started = false;
      const deps = { executable: 'x', vision: true, run: async () => { started = true; return outcome(null); } };
      const withRoot = { ...req, bcfg: { ...bcfg, repoRoot: unpatched } } as never;
      const result = kind === 'planner' ? await runPlannerAgent(withRoot, deps) : await runGeneratorAgent(withRoot, deps);
      assert.equal(result.ok, false);
      assert.equal(result.failure?.kind, 'vision-patch-missing');
      assert.equal(started, false);
    });
  }
});

function guardFixture(script: string, vision: unknown) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gk-vision-guard-'));
  const workspace = path.join(dir, 'workspace');
  const generatedDir = path.join(workspace, 'generated');
  mkdirSync(generatedDir, { recursive: true });
  mkdirSync(path.join(dir, 'guard'), { recursive: true });
  const logFile = path.join(dir, 'guard', 'log.jsonl');
  const policy = JSON.stringify({
    expiresAt: new Date(Date.now() + 600_000).toISOString(), logFile, workspaceDir: workspace, planFile: path.join(workspace, 'specs', 'plan.md'), generatedDir,
    omissionsFile: path.join(workspace, 'omissions.json'), allowedHosts: ['devtest.example.com'], maxCalls: 500, suppliedSha256: [], ...(vision === undefined ? {} : { vision }),
  });
  const policyFile = path.join(dir, 'guard', 'policy.json');
  writeFileSync(policyFile, policy);
  const sha = createHash('sha256').update(policy).digest('hex');
  const call = (tool: string, input: Record<string, unknown>): { decision: string; reason: string } => {
    const r = spawnSync(process.execPath, ['--no-warnings', path.resolve(__dirname, '..', 'execute', script)], {
      input: JSON.stringify({ tool_name: P + tool, tool_input: input }), env: { ...process.env, GK_PLANNER_GUARD_POLICY: policyFile, GK_PLANNER_GUARD_SHA256: sha }, encoding: 'utf8',
    });
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout).hookSpecificOutput as { permissionDecision: string; permissionDecisionReason: string };
    return { decision: out.permissionDecision, reason: out.permissionDecisionReason };
  };
  const log = (): Array<Record<string, unknown>> => readFileSync(logFile, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
  return { call, log };
}

for (const script of ['plannerAgentGuard.mjs', 'generatorAgentGuard.mjs']) {
  describe(`${script}: coordinate tools (subprocess)`, () => {
    const intent = 'select the exact highlighted sentence';

    it('refuses every coordinate tool when the policy has no vision section or vision is off', () => {
      for (const vision of [undefined, visionPolicy(false)]) {
        const f = guardFixture(script, vision);
        assert.equal(f.call('browser_mouse_move_xy', { x: 10, y: 10 }).decision, 'deny');
        assert.equal(f.call('browser_mouse_drag_xy', { startX: 10, startY: 10, endX: 200, endY: 10, intent }).decision, 'deny');
        assert.equal(f.call('browser_mouse_wheel', { deltaY: 100 }).decision, 'deny');
      }
    });

    it('never allows click, mouse down or mouse up, even with vision on', () => {
      const f = guardFixture(script, visionPolicy(true));
      for (const t of ['browser_mouse_click_xy', 'browser_mouse_down', 'browser_mouse_up']) {
        assert.equal(f.call(t, { x: 10, y: 10, intent }).decision, 'deny', t);
      }
    });

    it('allows a move inside the viewport and logs its coordinates; refuses points outside it and non-numbers', () => {
      const f = guardFixture(script, visionPolicy(true));
      assert.equal(f.call('browser_mouse_move_xy', { x: 100, y: 200, intent }).decision, 'allow');
      assert.deepEqual(f.log().at(-1)?.coords, { x: 100, y: 200 });
      for (const bad of [{ x: -1, y: 5 }, { x: 5, y: 720 }, { x: 1280, y: 5 }, { x: '5', y: 5 }, { x: null, y: 5 }, { x: Number.NaN, y: 5 }, {}]) {
        assert.equal(f.call('browser_mouse_move_xy', bad as never).decision, 'deny', JSON.stringify(bad));
      }
    });

    it('allows a short same-line drag only from the point the mouse was just moved to, with a stated intent, and logs the coordinates', () => {
      const f = guardFixture(script, visionPolicy(true));
      const drag = { startX: 100, startY: 200, endX: 400, endY: 210, intent };
      assert.match(f.call('browser_mouse_drag_xy', drag).reason, /move there first/, 'no earlier move');
      assert.equal(f.call('browser_mouse_move_xy', { x: 100, y: 200 }).decision, 'allow');
      assert.equal(f.call('browser_mouse_drag_xy', drag).decision, 'allow');
      assert.deepEqual(f.log().at(-1)?.coords, { startX: 100, startY: 200, endX: 400, endY: 210 });
      assert.match(f.call('browser_mouse_drag_xy', drag).reason, /move there first/, 'the drag used up its move');
    });

    it('refuses a drag that starts elsewhere, is too long or too tall, leaves the viewport, has no intent or a destructive one', () => {
      const f = guardFixture(script, visionPolicy(true));
      const base = { startX: 100, startY: 200, endX: 400, endY: 210, intent };
      const attempt = (over: Record<string, unknown>): { decision: string; reason: string } => {
        assert.equal(f.call('browser_mouse_move_xy', { x: 100, y: 200 }).decision, 'allow');
        return f.call('browser_mouse_drag_xy', { ...base, ...over });
      };
      assert.equal(attempt({ startX: 160 }).decision, 'deny', 'starts away from the moved-to point');
      assert.equal(attempt({ endY: 300 }).decision, 'deny', 'more than one line');
      assert.equal(attempt({ endX: 1100 }).decision, 'deny', 'longer than the limit');
      assert.equal(attempt({ endX: 102 }).decision, 'deny', 'too short to select text');
      assert.equal(attempt({ endX: 1300 }).decision, 'deny', 'outside the viewport');
      assert.equal(attempt({ intent: '' }).decision, 'deny', 'no intent');
      assert.equal(attempt({ intent: undefined }).decision, 'deny', 'no intent');
      assert.equal(attempt({ intent: 'drag the delete button into the bin' }).decision, 'deny', 'destructive intent');
      assert.equal(attempt({ endX: '400' }).decision, 'deny', 'not a number');
    });

    it('bounds the wheel and keeps every other rule: a screenshot, evaluate and the old drag stay refused', () => {
      const f = guardFixture(script, visionPolicy(true));
      assert.equal(f.call('browser_mouse_wheel', { deltaY: 600 }).decision, 'allow');
      assert.equal(f.call('browser_mouse_wheel', { deltaY: 5000 }).decision, 'deny');
      assert.equal(f.call('browser_mouse_wheel', { deltaX: 'a' }).decision, 'deny');
      for (const t of ['browser_take_screenshot', 'browser_evaluate', 'browser_drag', 'browser_run_code']) assert.equal(f.call(t, {}).decision, 'deny', t);
      assert.equal(f.call('browser_navigate', { url: 'https://evil.example.org/' }).decision, 'deny');
    });
  });
}

describe('the agent definitions', () => {
  it('advertise no coordinate tool that the guards always deny, and name the allowed ones with the server prefix', () => {
    for (const name of ['playwright-test-planner', 'playwright-test-generator']) {
      const text = readFileSync(path.join(REPO, '.claude', 'agents', `${name}.md`), 'utf8');
      const tools = (/^tools:\s*(.+)$/m.exec(text)?.[1] ?? '').split(',').map((t) => t.trim());
      for (const t of VISION_DENIED_TOOLS) assert.ok(!tools.includes(t) && !tools.includes(t.replace(P, '')), `${name} must not list ${t}`);
      for (const t of tools.filter((x) => /browser_mouse_/.test(x))) assert.ok(VISION_ALLOWED_TOOLS.includes(t), `${name} lists ${t}, which is not an allowed prefixed tool`);
    }
  });


  it('dialogs and form filling are offered by both agents, and the scope text is built from the approved cases and the person\'s instructions only', () => {
    for (const name of ['playwright-test-planner', 'playwright-test-generator']) {
      const text = readFileSync(path.join(REPO, '.claude', 'agents', `${name}.md`), 'utf8');
      const tools = (/^tools:\s*(.+)$/m.exec(text)?.[1] ?? '').split(',').map((t) => t.trim());
      for (const t of ['browser_handle_dialog', 'browser_fill_form']) assert.ok(tools.includes(`mcp__playwright-test__${t}`), `${name} lists ${t}`);
    }
    const all = [...PLANNER_MCP_TOOLS, ...GENERATOR_MCP_TOOLS];
    for (const t of ['browser_handle_dialog', 'browser_fill_form']) {
      assert.ok(PLANNER_MCP_TOOLS.includes(`mcp__playwright-test__${t}`) && GENERATOR_MCP_TOOLS.includes(`mcp__playwright-test__${t}`), t);
      assert.ok(![...PLANNER_WITHHELD_TOOLS, ...GENERATOR_WITHHELD_TOOLS].includes(`mcp__playwright-test__${t}`), `${t} is no longer withheld`);
    }
    for (const t of ['browser_evaluate', 'browser_run_code', 'browser_file_upload', 'browser_take_screenshot', 'browser_network_requests']) assert.ok(!all.includes(`mcp__playwright-test__${t}`), `${t} stays unavailable`);
    const scope = approvedScopeText({ 'instructions.json': { text: 'Delete the Visit' } }, [{ inputs: { 'approved-cases.json': [{ title: 'Edit the Highlight', steps: ['Open Supporting Evidence'] }], 'test-data.json': [{ name: 'SECRET-LOOKING' }] } }]);
    assert.equal(scope, 'delete the visit\nedit the highlight\nopen supporting evidence');
  });

  it('the first-turn prompts of the Planner and the Generator tell the agent to read input/instructions.json', () => {
    const p = plannerAgentPrompt({ storyId: 1, runId: 'r', executionId: 'e', caseIds: ['TC-001'] }, 1);
    const g = generatorAgentPrompt({ storyId: 1, runId: 'r', executionId: 'e', caseIds: ['TC-001'] }, 1);
    for (const text of [p, g]) assert.match(text, /If input\/instructions\.json exists, read it first/);
  });


  it('the Planner definition and prompts never name the denied browser_drag tool, and tell it to mark coordinate selection Unresolved when the tools are not offered', () => {
    const text = readFileSync(path.join(REPO, '.claude', 'agents', 'playwright-test-planner.md'), 'utf8');
    const tools = (/^tools:\s*(.+)$/m.exec(text)?.[1] ?? '').split(',').map((t) => t.trim());
    assert.ok(!tools.some((t) => /browser_drag$/.test(t)), 'browser_drag is not advertised');
    const prompts = [text, plannerAgentSystemPrompt(), plannerAgentPrompt({ storyId: 1, runId: 'r', executionId: 'e', caseIds: ['TC-001'] }, 1), plannerBatchMessage(0, 1, { caseIds: ['TC-001'], inputs: {}, skeleton: '' })].join('\n');
    assert.ok(!/\bbrowser_drag\b/.test(prompts), 'no prompt mentions browser_drag');
    assert.match(text, /browser_mouse_move_xy[\s\S]*browser_mouse_drag_xy/);
    assert.match(text, /not offered[\s\S]*Unresolved/);
  });
});
