// The standalone Generator agent (Stage 1): workspace, tools, per-batch checks, the derived test list and the trace. Fake Claude only: no browser, no Claude, no ADO.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { GENERATOR_AGENT_NAME, GENERATOR_MCP_TOOLS, GENERATOR_WITHHELD_TOOLS, buildGeneratorBatches, checkGeneratorRepair, checkGeneratorTurn, runGeneratorAgent, type GeneratorAgentRequest } from '../execute/generatorAgent';
import { buildClaudeArgs, type ClaudeRunRequest } from '../runtime/claude';
import { StreamCollector } from '../runtime/stream';
import { outcome } from './fixtures/fakeClaude';

const ORION = 'https://devtest.example.com/orion/queue';
const bcfg = { repoRoot: process.cwd(), profileDir: 'C:/synthetic/profile', headless: false, appHosts: ['devtest.example.com'], identityProviderHosts: ['login.example.com'], model: 'sonnet', sessionTimeoutMs: 60_000, budgetUsd: 1, claudePath: undefined };
const cases = ['TC-001', 'TC-002', 'TC-003', 'TC-004'].map((id) => ({ localCaseId: id, title: `case ${id}` }));
const testData = [{ name: 'Existing VCC ID', environmentVariable: 'GK_TESTDATA_EXISTING_VCC_ID', neededByCases: ['TC-001', 'TC-004'] }];
const specFor = (id: string, withData = false): string => `import { test, expect } from '@playwright/test';\nimport { gk } from 'gatekeeper-gk';\n\ntest.describe('w', () => {\n  test(${JSON.stringify(`${id} | ADO not published | widget`)}, async ({ page }) => {\n${withData ? '    const v = process.env.GK_TESTDATA_EXISTING_VCC_ID ?? "";\n' : ''}    await gk.verify(page, '${id}', '${id}.S1', async () => { await expect(page.locator('main')).toBeVisible(); });\n  });\n});\n`;
const snap = (files: Record<string, string>, omissions: Array<{ caseId: string; reason: string }> = []) => ({ files: new Map(Object.entries(files)), omissions });

describe('checkGeneratorTurn', () => {
  it('accepts a batch whose cases each have a test or an omission reason', () => {
    const before = snap({});
    const after = snap({ 'batch-1.spec.ts': specFor('TC-001') + specFor('TC-002') }, [{ caseId: 'TC-003', reason: 'no locator resolved' }]);
    assert.equal(checkGeneratorTurn(before, after, ['TC-001', 'TC-002', 'TC-003']), null);
  });

  it('refuses a missing case, a foreign case, a changed or removed earlier file or omission, and a case that has both', () => {
    const first = snap({ 'a.spec.ts': specFor('TC-001') }, [{ caseId: 'TC-002', reason: 'r' }]);
    assert.match(String(checkGeneratorTurn(snap({}), snap({}), ['TC-001'])), /no test and no omission reason for TC-001/);
    assert.match(String(checkGeneratorTurn(first, snap({ 'a.spec.ts': specFor('TC-001'), 'b.spec.ts': specFor('TC-001') }, first.omissions), ['TC-003'])), /not for a case of this batch/);
    assert.match(String(checkGeneratorTurn(first, snap({ 'a.spec.ts': specFor('TC-001') + '// edited' }, first.omissions), ['TC-003'])), /earlier file \(a\.spec\.ts\) was changed/);
    assert.match(String(checkGeneratorTurn(first, snap({}, first.omissions), ['TC-003'])), /earlier file \(a\.spec\.ts\) was removed/);
    assert.match(String(checkGeneratorTurn(first, snap({ 'a.spec.ts': first.files.get('a.spec.ts')! }, []), ['TC-003'])), /earlier omission was changed or removed/);
    assert.match(String(checkGeneratorTurn(snap({}), snap({ 'a.spec.ts': specFor('TC-001') }, [{ caseId: 'TC-001', reason: 'x' }]), ['TC-001'])), /both a test and an omission/);
    assert.match(String(checkGeneratorTurn(snap({}), snap({ 'a.spec.ts': specFor('TC-001') }, [{ caseId: 'TC-009', reason: 'x' }]), ['TC-001'])), /not a case of this batch/);
  });
});

describe('checkGeneratorRepair', () => {
  it('lets the repair edit, split or remove files, as long as every case keeps a test or an omission and earlier omissions stay', () => {
    const before = snap({ 'a.spec.ts': specFor('TC-001') + specFor('TC-002') }, [{ caseId: 'TC-003', reason: 'r' }]);
    assert.equal(checkGeneratorRepair(before, snap({ 'a.spec.ts': specFor('TC-001') + '// fixed\n', 'b.spec.ts': specFor('TC-002') }, before.omissions), ['TC-001', 'TC-002', 'TC-003']), null);
    assert.equal(checkGeneratorRepair(before, snap({ 'a.spec.ts': specFor('TC-001') }, [...before.omissions, { caseId: 'TC-002', reason: 'cannot be fixed' }]), ['TC-001', 'TC-002', 'TC-003']), null);
  });

  it('refuses a case left without a test or omission, a removed earlier omission, a foreign case and a case with both', () => {
    const before = snap({ 'a.spec.ts': specFor('TC-001') }, [{ caseId: 'TC-002', reason: 'r' }]);
    const ids = ['TC-001', 'TC-002'];
    assert.match(String(checkGeneratorRepair(before, snap({}, before.omissions), ids)), /no test and no omission reason for TC-001/);
    assert.match(String(checkGeneratorRepair(before, snap({ 'a.spec.ts': specFor('TC-001') }, []), ids)), /earlier omission was changed or removed/);
    assert.match(String(checkGeneratorRepair(before, snap({ 'a.spec.ts': specFor('TC-001') + specFor('TC-009') }, before.omissions), ids)), /not for an approved case/);
    assert.match(String(checkGeneratorRepair(before, snap({ 'a.spec.ts': specFor('TC-001') }, [...before.omissions, { caseId: 'TC-001', reason: 'x' }]), ids)), /both a test and an omission/);
  });
});

describe('buildGeneratorBatches', () => {
  it('splits the approved cases in order, three per batch, and gives a batch only its own data', () => {
    const b = buildGeneratorBatches(cases, testData);
    assert.deepEqual(b.map((x) => x.caseIds), [['TC-001', 'TC-002', 'TC-003'], ['TC-004']]);
    assert.deepEqual((b[0].inputs['test-data.json'] as Array<{ neededByCases: string[] }>)[0].neededByCases, ['TC-001']);
    assert.deepEqual((b[1].inputs['test-data.json'] as Array<{ neededByCases: string[] }>)[0].neededByCases, ['TC-004']);
  });
});

describe('runGeneratorAgent', () => {
  const run = async (fake: (r: ClaudeRunRequest, turn: number, ws: string) => void, over: Partial<GeneratorAgentRequest> = {}) => {
    const attemptDir = path.join(mkdtempSync(path.join(os.tmpdir(), 'gk-generator-agent-')), 'attempt');
    const seen: { req: ClaudeRunRequest | null; ws: string; files: string[]; input: string[]; policy: string; messages: string[] } = { req: null, ws: '', files: [], input: [], policy: '', messages: [] };
    const result = await runGeneratorAgent({
      bcfg: bcfg as never, startUrl: ORION, attemptDir, storyId: 1, runId: '20261212T140246Z-ba2bcc', executionId: 'ES20261214T130156Z-3b3c73', caseIds: cases.map((c) => c.localCaseId),
      approvedCases: cases, testData, inputs: { 'story.json': { storyId: 1 } }, textInputs: { 'plan.md': '# plan\n', 'features/widgets.feature': 'Feature: W\n' }, suppliedValues: ['VCC-4711'], ...over,
    }, {
      executable: 'claude-unused',
      run: async (req) => {
        seen.req = req; seen.ws = req.cwd;
        seen.input = readdirSync(path.join(req.cwd, 'input')).sort();
        seen.policy = readFileSync(req.plannerAgent!.env.GK_PLANNER_GUARD_POLICY, 'utf8');
        for (let turn = 0; ; turn++) {
          fake(req, turn, req.cwd);
          const step = req.conversation!.next({ isError: false, subtype: 'success' } as never, turn);
          if ('abort' in step) return outcome(null, { ok: false, kind: 'guard-violation', message: `Run aborted: ${step.abort}.` });
          if ('done' in step) return outcome(null);
          if ('message' in step) seen.messages.push(String(step.message));
        }
      },
    });
    return { result, seen, attemptDir };
  };
  const writeGen = (ws: string, name: string, text: string): void => writeFileSync(path.join(ws, 'generated', name), text, 'utf8');
  const writeOmissions = (ws: string, o: unknown): void => writeFileSync(path.join(ws, 'omissions.json'), JSON.stringify(o), 'utf8');

  it('runs one named agent over the batches, derives the tests and data names from the files, and removes the attempt folder', async () => {
    const { result, seen, attemptDir } = await run((_r, turn, ws) => {
      if (turn === 0) { writeGen(ws, 'batch-1-widgets.spec.ts', specFor('TC-001', true) + specFor('TC-002')); writeOmissions(ws, [{ caseId: 'TC-003', reason: 'the control was not observed' }]); }
      else writeGen(ws, 'batch-2-widgets.spec.ts', specFor('TC-004', true));
    });
    assert.equal(result.ok, true, JSON.stringify(result.failure));
    assert.deepEqual(result.batches, { total: 2, completed: 2, failed: null });
    assert.deepEqual(result.files.map((f) => f.path), ['batch-1-widgets.spec.ts', 'batch-2-widgets.spec.ts']);
    assert.deepEqual(result.tests.map((t) => [t.caseIds[0], t.dataNames]), [['TC-001', ['Existing VCC ID']], ['TC-002', []], ['TC-004', ['Existing VCC ID']]]);
    assert.deepEqual(result.omissions, [{ caseId: 'TC-003', reason: 'the control was not observed' }]);
    assert.ok(!existsSync(attemptDir), 'the attempt folder is removed');
    // the agent sees the plan, the contract inputs and the features, not the run service code
    assert.deepEqual(seen.input, ['EXECUTION_DATA_GUARDRAIL.md', 'batch-1', 'features', 'plan.md', 'story.json'].filter((n) => n !== 'EXECUTION_DATA_GUARDRAIL.md' || existsSync(path.join(process.cwd(), 'src', 'gatekeeper', 'core', 'execution', 'EXECUTION_DATA_GUARDRAIL.md'))));
  });

  it('uses the shared planner-agent profile with only the generator tools, no Bash, no test running, and a hash-pinned guard that allows the spec files only', async () => {
    const { seen } = await run((_r, turn, ws) => { if (turn === 0) { writeGen(ws, 'a.spec.ts', specFor('TC-001') + specFor('TC-002') + specFor('TC-003')); } else writeGen(ws, 'b.spec.ts', specFor('TC-004')); });
    const req = seen.req!;
    assert.equal(req.toolProfile, 'planner-agent');
    assert.equal(req.plannerAgent!.agent, GENERATOR_AGENT_NAME);
    assert.deepEqual(req.plannerAgent!.tools, [...GENERATOR_MCP_TOOLS]);
    assert.deepEqual(req.plannerAgent!.builtinTools, ['Glob', 'Grep', 'Read', 'Write', 'Edit']);
    for (const t of ['test_run', 'generator_write_test', 'browser_evaluate']) assert.ok(GENERATOR_WITHHELD_TOOLS.includes(`mcp__playwright-test__${t}`), t);
    for (const t of GENERATOR_WITHHELD_TOOLS) assert.ok(!GENERATOR_MCP_TOOLS.includes(t), `${t} is both allowed and withheld`);
    const args = buildClaudeArgs(req).join(' ');
    assert.ok(!/\bBash\b/.test(args), 'no Bash tool');
    assert.equal(req.session?.stage, 'PlaywrightGeneration');
    const policy = JSON.parse(seen.policy) as Record<string, unknown>;
    assert.ok(String(policy.generatedDir).endsWith('generated') && String(policy.omissionsFile).endsWith('omissions.json'));
    assert.ok(String(policy.scopeText).includes('case tc-001') && String(policy.scopeText).includes('case tc-004'), 'the policy carries the approved scope text of every batch');
    assert.ok(!seen.policy.includes('VCC-4711'), 'the policy holds hashes, not values');
  });

  it('gives one repair turn with the review problems after the last batch, and uses the corrected files', async () => {
    const looped = (id: string): string => specFor(id).replace(`'${id}.S1'`, `['${id}.S1'][0]`);
    const reviews: string[][] = [];
    const review = (out: { files: Array<{ path: string; content: string }> }) => {
      const issues = out.files.filter((f) => f.content.includes('][0]')).map((f) => `${f.path}: gk.verify needs the case ID and the expected-result ID as plain string literals`);
      reviews.push(issues);
      return issues;
    };
    const { result, seen } = await run((_r, turn, ws) => {
      if (turn === 0) writeGen(ws, 'a.spec.ts', specFor('TC-001') + specFor('TC-002') + specFor('TC-003'));
      else if (turn === 1) writeGen(ws, 'b.spec.ts', looped('TC-004'));
      else writeGen(ws, 'b.spec.ts', specFor('TC-004')); // the repair turn edits an earlier file
    }, { review });
    assert.equal(result.ok, true, JSON.stringify(result.failure));
    assert.deepEqual(reviews, [['b.spec.ts: gk.verify needs the case ID and the expected-result ID as plain string literals']], 'reviewed once, after the last batch');
    assert.equal(seen.messages.length, 2, 'batch 2, then the one repair turn');
    assert.match(seen.messages[1], /would refuse them for these reasons:\n- b\.spec\.ts: gk\.verify needs the case ID/);
    assert.match(seen.messages[1], /never put gk\.verify in a loop/);
    assert.deepEqual(result.repair, { issues: reviews[0], applied: true, problem: null });
    assert.equal(result.files.find((f) => f.path === 'b.spec.ts')?.content, specFor('TC-004'));
    assert.equal(seen.req!.timeoutMs, 3 * 60_000, 'two batches plus the repair turn');
    assert.equal(seen.req!.maxBudgetUsd, 3);
  });

  it('keeps the files from before the repair turn when the repair breaks the structure', async () => {
    const before = specFor('TC-004') + '// first version\n';
    const { result } = await run((_r, turn, ws) => {
      if (turn === 0) writeGen(ws, 'a.spec.ts', specFor('TC-001') + specFor('TC-002') + specFor('TC-003'));
      else if (turn === 1) writeGen(ws, 'b.spec.ts', before);
      else writeGen(ws, 'b.spec.ts', '// the test was deleted and no omission was added\n');
    }, { review: () => ['b.spec.ts: a problem'] });
    assert.equal(result.ok, true);
    assert.equal(result.repair?.applied, false);
    assert.match(result.repair?.problem ?? '', /no test and no omission reason for TC-004/);
    assert.equal(result.files.find((f) => f.path === 'b.spec.ts')?.content, before, 'the pre-repair file is the result; validation then refuses it as before');
  });

  it('has no repair turn when the review finds nothing, or when no review is given', async () => {
    const write = (_r: ClaudeRunRequest, turn: number, ws: string) => { if (turn === 0) writeGen(ws, 'a.spec.ts', specFor('TC-001') + specFor('TC-002') + specFor('TC-003')); else writeGen(ws, 'b.spec.ts', specFor('TC-004')); };
    const clean = await run(write, { review: () => [] });
    assert.equal(clean.result.repair, null);
    assert.equal(clean.seen.messages.length, 1);
    assert.equal(clean.seen.req!.timeoutMs, 3 * 60_000, 'the repair turn is budgeted when a review is given');
    const none = await run(write);
    assert.equal(none.result.repair, null);
    assert.equal(none.seen.req!.timeoutMs, 2 * 60_000);
  });

  it('stops at the first batch that fails its check and returns what exists, naming the problem', async () => {
    const { result } = await run((_r, turn, ws) => { if (turn === 0) writeGen(ws, 'a.spec.ts', specFor('TC-001') + specFor('TC-002')); });
    assert.equal(result.ok, false);
    assert.equal(result.failure?.kind, 'batch-failed');
    assert.match(result.failure?.message ?? '', /Batch 1 of 2 failed: no test and no omission reason for TC-003/);
    assert.deepEqual(result.batches, { total: 2, completed: 0, failed: 1 });
  });

  it('hands the tool calls and guard decisions to the trace callback, also when the session fails', async () => {
    const entries: Array<Record<string, unknown>> = [];
    const attemptDir = path.join(mkdtempSync(path.join(os.tmpdir(), 'gk-generator-agent-')), 'attempt');
    const result = await runGeneratorAgent({
      bcfg: bcfg as never, startUrl: ORION, attemptDir, storyId: 1, runId: '20261212T140246Z-ba2bcc', executionId: 'ES20261214T130156Z-3b3c73', caseIds: ['TC-001'], approvedCases: [cases[0]], testData: [], inputs: {}, textInputs: {}, suppliedValues: [],
      trace: (e) => { entries.push(e as never); },
    }, {
      executable: 'x',
      run: async (req) => {
        const logFile = (JSON.parse(readFileSync(req.plannerAgent!.env.GK_PLANNER_GUARD_POLICY, 'utf8')) as { logFile: string }).logFile;
        writeFileSync(logFile, `${JSON.stringify({ at: 't', tool: 'mcp__playwright-test__browser_snapshot', decision: 'allow', reason: '' })}\n`);
        const o = outcome(null, { ok: false, kind: 'timeout', message: 'too slow' });
        o.toolCalls = [{ toolUseId: 'a', name: 'mcp__playwright-test__browser_snapshot', input: {}, resultText: 'snapshot', isError: false }];
        return o;
      },
    });
    assert.equal(result.failure?.kind, 'timeout');
    assert.deepEqual(entries.map((e) => e.kind), ['tool-call', 'guard']);
    assert.ok(!existsSync(attemptDir));
  });

  it('refuses a text input name outside input/ and features/', async () => {
    const { result } = await run(() => undefined, { textInputs: { '../escape.md': 'x' } });
    assert.equal(result.ok, false);
    assert.equal(result.failure?.kind, 'internal');
  });
});

describe('a withheld tool attempt is refused, not a violation (the stream guard)', () => {
  const assistant = (name: string, id = 'u1'): string => JSON.stringify({ type: 'assistant', message: { id: `m-${id}`, content: [{ type: 'tool_use', id, name, input: {} }] } });
  const guard = { allowedTools: ['ToolSearch', 'mcp__playwright-test__browser_snapshot'], requireAdoConnector: false, withheldTools: ['mcp__playwright-test__browser_evaluate'] };

  it('records the attempt and carries on; an unknown tool still aborts the session', () => {
    const c = new StreamCollector(guard);
    assert.equal(c.handleLine(assistant('mcp__playwright-test__browser_evaluate')), undefined);
    assert.equal(c.handleLine(assistant('mcp__playwright-test__browser_snapshot', 'u2')), undefined);
    assert.deepEqual(c.withheldAttempts, ['mcp__playwright-test__browser_evaluate']);
    assert.deepEqual(c.guardViolations, []);
    assert.match(String(c.handleLine(assistant('mcp__claude_ai_Azure_DevOps_Standard__wit_work_item', 'u3'))), /outside the session allowlist/);
  });

  it('aborts a session that keeps trying a withheld tool', () => {
    const c = new StreamCollector(guard);
    let abort: unknown;
    for (let i = 0; i < 12 && !abort; i++) abort = c.handleLine(assistant('mcp__playwright-test__browser_evaluate', `u${i}`));
    assert.match(String(abort), /outside the session allowlist/);
    assert.equal(c.withheldAttempts.length, 10);
  });

  it('without a withheld list the old rule is unchanged', () => {
    const c = new StreamCollector({ allowedTools: guard.allowedTools, requireAdoConnector: false });
    assert.match(String(c.handleLine(assistant('mcp__playwright-test__browser_evaluate'))), /outside the session allowlist/);
  });
});
