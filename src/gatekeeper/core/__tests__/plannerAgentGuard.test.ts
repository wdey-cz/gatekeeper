// The PreToolUse guard of the standalone Planner agent, run as a real subprocess exactly as Claude Code runs a hook command: tool call JSON on stdin,
// a decision on stdout, policy and its hash from the environment. Synthetic policy and values only.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

const GUARD = path.resolve(__dirname, '..', 'execute', 'plannerAgentGuard.mjs');
const P = 'mcp__playwright-test__';
const VALUE = 'VCC-4711-SYNTHETIC';

function fixture(over: Record<string, unknown> = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gk-planner-guard-'));
  const workspace = path.join(dir, 'workspace');
  mkdirSync(path.join(workspace, 'specs'), { recursive: true });
  const logFile = path.join(dir, 'guard', 'log.jsonl');
  mkdirSync(path.dirname(logFile), { recursive: true });
  const policy = JSON.stringify({
    expiresAt: new Date(Date.now() + 600_000).toISOString(), logFile, workspaceDir: workspace, planFile: path.join(workspace, 'specs', 'plan.md'),
    allowedHosts: ['devtest.example.com', 'login.example.com'], maxCalls: 400, suppliedSha256: [createHash('sha256').update(VALUE).digest('hex')], ...over,
  });
  const policyFile = path.join(dir, 'guard', 'policy.json');
  writeFileSync(policyFile, policy);
  const sha = createHash('sha256').update(policy).digest('hex');
  const call = (tool: string, input: Record<string, unknown> = {}, env: Record<string, string> = {}) => {
    const r = spawnSync(process.execPath, ['--no-warnings', GUARD], { input: JSON.stringify({ tool_name: tool, tool_input: input }), env: { ...process.env, GK_PLANNER_GUARD_POLICY: policyFile, GK_PLANNER_GUARD_SHA256: sha, ...env }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout).hookSpecificOutput as { hookEventName: string; permissionDecision: string; permissionDecisionReason: string };
    assert.equal(out.hookEventName, 'PreToolUse');
    return out;
  };
  return { dir, workspace, logFile, policyFile, call };
}
const allow = (o: { permissionDecision: string }): boolean => o.permissionDecision === 'allow';

describe('plannerAgentGuard (subprocess)', () => {
  it('limits navigation to the approved https hosts', () => {
    const f = fixture();
    assert.ok(allow(f.call(`${P}browser_navigate`, { url: 'https://devtest.example.com/orion/queue' })));
    assert.ok(allow(f.call(`${P}browser_navigate`, { url: 'https://LOGIN.example.com/sso' })));
    for (const url of ['https://evil.example.org/', 'http://devtest.example.com/', 'https://user:pw@devtest.example.com/', 'https://devtest.example.com.evil.org/', 'javascript:alert(1)', 'not a url', 'file:///c:/secrets.txt']) {
      assert.equal(f.call(`${P}browser_navigate`, { url }).permissionDecision, 'deny', url);
    }
    assert.ok(allow(f.call(`${P}browser_tabs`, { action: 'list' })));
    assert.equal(f.call(`${P}browser_tabs`, { action: 'new' }).permissionDecision, 'deny');
    assert.equal(f.call(`${P}browser_tabs`, { action: 'close' }).permissionDecision, 'deny');
  });

  it('allows typing only supplied test data, never into a credential field and never with submit', () => {
    const f = fixture();
    assert.ok(allow(f.call(`${P}browser_type`, { element: 'Search by patient ID', ref: 'e1', text: VALUE })));
    assert.ok(allow(f.call(`${P}browser_type`, { element: 'Search by patient ID', ref: 'e1', text: `  ${VALUE}  ` })), 'surrounding whitespace is ignored');
    assert.equal(f.call(`${P}browser_type`, { element: 'Search', ref: 'e1', text: 'an invented value' }).permissionDecision, 'deny');
    assert.equal(f.call(`${P}browser_type`, { element: 'Search', ref: 'e1', text: `${VALUE}x` }).permissionDecision, 'deny');
    assert.equal(f.call(`${P}browser_type`, { element: 'Password', ref: 'e2', text: VALUE }).permissionDecision, 'deny');
    assert.equal(f.call(`${P}browser_type`, { element: 'API key', ref: 'e2', text: VALUE }).permissionDecision, 'deny');
    assert.equal(f.call(`${P}browser_type`, { element: 'Search', ref: 'e1', text: VALUE, submit: true }).permissionDecision, 'deny');
    assert.equal(f.call(`${P}browser_type`, { element: 'Delete confirmation', ref: 'e1', text: VALUE }).permissionDecision, 'deny');
  });

  it('refuses controls that look destructive, bulk, configuration or payment related, and allows ordinary ones including Save', () => {
    const f = fixture();
    for (const element of ['Delete record', 'Remove patient', 'Bulk update', 'Archive', 'Settings', 'Administration', 'Pay now', 'Discard changes', 'Edit roles']) {
      assert.equal(f.call(`${P}browser_click`, { element, ref: 'e1' }).permissionDecision, 'deny', element);
    }
    for (const element of ['Patient list tab', 'Save', 'Add annotation', 'Search']) assert.ok(allow(f.call(`${P}browser_click`, { element, ref: 'e1' })), element);
  });

  it('allows only navigation keys and bounded waits', () => {
    const f = fixture();
    assert.ok(allow(f.call(`${P}browser_press_key`, { key: 'ArrowDown' })));
    assert.equal(f.call(`${P}browser_press_key`, { key: 'Enter' }).permissionDecision, 'deny');
    assert.equal(f.call(`${P}browser_press_key`, { key: 'Control+A' }).permissionDecision, 'deny');
    assert.ok(allow(f.call(`${P}browser_wait_for`, { time: 5 })));
    assert.equal(f.call(`${P}browser_wait_for`, { time: 300 }).permissionDecision, 'deny');
  });

  it('withholds screenshots, console, network, scripting, uploads and every unknown tool', () => {
    const f = fixture();
    for (const t of ['browser_take_screenshot', 'browser_console_messages', 'browser_network_requests', 'browser_evaluate', 'browser_run_code', 'browser_file_upload', 'browser_drag', 'browser_fill_form', 'browser_close']) {
      assert.equal(f.call(`${P}${t}`, {}).permissionDecision, 'deny', t);
    }
    for (const t of ['Bash', 'WebFetch', 'Task', 'mcp__playwright__browser_navigate', 'mcp__claude_ai_Azure_DevOps_Standard__wit_work_item', `${P}something_new`]) assert.equal(f.call(t, {}).permissionDecision, 'deny', t);
    assert.ok(allow(f.call(`${P}planner_setup_page`, {})));
    assert.ok(allow(f.call(`${P}browser_snapshot`, {})));
  });

  it('confines files: read only the workspace, write only the one plan file', () => {
    const f = fixture();
    const inWs = (...p: string[]): string => path.join(f.workspace, ...p);
    assert.ok(allow(f.call('Read', { file_path: inWs('input', 'story.json') })));
    assert.ok(allow(f.call('Glob', { pattern: '**/*.json' })));
    assert.ok(allow(f.call('Grep', { pattern: 'x', path: inWs('input') })));
    for (const p of [path.join(f.dir, 'guard', 'policy.json'), path.join(process.cwd(), '.env'), path.join(process.cwd(), 'AGENTS.md'), inWs('..', 'guard', 'policy.json')]) {
      assert.equal(f.call('Read', { file_path: p }).permissionDecision, 'deny', p);
    }
    assert.equal(f.call('Grep', { pattern: 'x', path: process.cwd() }).permissionDecision, 'deny');
    assert.ok(allow(f.call('Write', { file_path: inWs('specs', 'plan.md'), content: '# plan' })));
    assert.ok(allow(f.call('Edit', { file_path: inWs('specs', 'plan.md') })));
    for (const p of [inWs('specs', 'other.md'), inWs('input', 'story.json'), inWs('tests', 'seed.spec.ts'), path.join(process.cwd(), 'src', 'x.ts')]) {
      assert.equal(f.call('Write', { file_path: p, content: 'x' }).permissionDecision, 'deny', p);
      assert.equal(f.call('Edit', { file_path: p }).permissionDecision, 'deny', p);
    }
  });

  it('fails closed: a changed policy, a missing configuration, an expired policy and an exhausted budget are all denied', () => {
    const f = fixture();
    assert.equal(f.call(`${P}browser_snapshot`, {}, { GK_PLANNER_GUARD_SHA256: '0'.repeat(64) }).permissionDecision, 'deny');
    assert.match(f.call(`${P}browser_snapshot`, {}, { GK_PLANNER_GUARD_SHA256: '0'.repeat(64) }).permissionDecisionReason, /policy file changed/);
    const missing = spawnSync(process.execPath, ['--no-warnings', GUARD], { input: JSON.stringify({ tool_name: 'Read', tool_input: {} }), env: { PATH: process.env.PATH ?? '' }, encoding: 'utf8' });
    assert.equal(JSON.parse(missing.stdout).hookSpecificOutput.permissionDecision, 'deny');
    const expired = fixture({ expiresAt: new Date(Date.now() - 1000).toISOString() });
    assert.match(expired.call(`${P}browser_snapshot`, {}).permissionDecisionReason, /expired/);
    const tiny = fixture({ maxCalls: 2 });
    assert.ok(allow(tiny.call(`${P}browser_snapshot`, {})));
    assert.ok(allow(tiny.call(`${P}browser_snapshot`, {})));
    assert.match(tiny.call(`${P}browser_snapshot`, {}).permissionDecisionReason, /budget/);
  });

  it('logs decisions with tool names and reasons only, never argument values', () => {
    const f = fixture();
    f.call(`${P}browser_type`, { element: 'Search', ref: 'e1', text: VALUE });
    f.call(`${P}browser_navigate`, { url: 'https://evil.example.org/path?id=SECRET-123' });
    const log = readFileSync(f.logFile, 'utf8');
    assert.equal(log.trim().split('\n').length, 2);
    assert.ok(!log.includes(VALUE) && !log.includes('SECRET-123') && !log.includes('evil.example.org'));
    assert.match(log, /"decision":"allow"/);
    assert.match(log, /"decision":"deny"/);
  });
});
