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
    for (const action of ['new', 'select', 'close']) assert.ok(allow(f.call(`${P}browser_tabs`, { action })), action);
    assert.equal(f.call(`${P}browser_tabs`, { action: 'something-else' }).permissionDecision, 'deny');
    // a new tab is still bound to the approved hosts: its address goes through browser_navigate
    assert.equal(f.call(`${P}browser_navigate`, { url: 'https://evil.example.org/' }).permissionDecision, 'deny');
  });

  it('allows typing only supplied or approved values, never into a credential field, and submitting is allowed', () => {
    const f = fixture();
    assert.ok(allow(f.call(`${P}browser_type`, { element: 'Search by patient ID', ref: 'e1', text: VALUE })));
    assert.ok(allow(f.call(`${P}browser_type`, { element: 'Search by patient ID', ref: 'e1', text: `  ${VALUE}  ` })), 'surrounding whitespace is ignored');
    assert.equal(f.call(`${P}browser_type`, { element: 'Search', ref: 'e1', text: 'an invented value' }).permissionDecision, 'deny');
    assert.equal(f.call(`${P}browser_type`, { element: 'Search', ref: 'e1', text: `${VALUE}x` }).permissionDecision, 'deny');
    assert.equal(f.call(`${P}browser_type`, { element: 'Password', ref: 'e2', text: VALUE }).permissionDecision, 'deny');
    assert.equal(f.call(`${P}browser_type`, { element: 'API key', ref: 'e2', text: VALUE }).permissionDecision, 'deny');
    assert.ok(allow(f.call(`${P}browser_type`, { element: 'Search', ref: 'e1', text: VALUE, submit: true })), 'a supplied value may be submitted');
    assert.equal(f.call(`${P}browser_type`, { element: 'Search', ref: 'e1', text: 'an invented value', submit: true }).permissionDecision, 'deny', 'submitting does not make an unsupplied value allowed');
    assert.equal(f.call(`${P}browser_type`, { element: 'Password', ref: 'e2', text: VALUE, submit: true }).permissionDecision, 'deny');
  });

  it('uses the approved scenario, not the control name, to decide: only controls that remove data need the approved cases to call for them', () => {
    const f = fixture();
    for (const element of ['Settings', 'Administration', 'Pay now', 'Bulk update', 'Edit roles', 'Permissions', 'Configure', 'Patient list tab', 'Save', 'Search']) assert.ok(allow(f.call(`${P}browser_click`, { element, ref: 'e1' })), element);
    for (const element of ['Delete record', 'Remove patient', 'Archive', 'Discard changes']) assert.equal(f.call(`${P}browser_click`, { element, ref: 'e1' }).permissionDecision, 'deny', `${element} without scope`);
    assert.equal(f.call(`${P}browser_select_option`, { element: 'Delete reason', ref: 'e1', values: ['x'] }).permissionDecision, 'deny');
    const scoped = fixture({ scopeText: 'tc-009 delete the annotation, then check it is gone' });
    assert.ok(allow(scoped.call(`${P}browser_click`, { element: 'Delete annotation', ref: 'e1' })), 'the approved case calls for deleting');
    assert.equal(scoped.call(`${P}browser_click`, { element: 'Archive record', ref: 'e1' }).permissionDecision, 'deny', 'archiving is not what the case calls for');
    assert.ok(allow(scoped.call(`${P}browser_select_option`, { element: 'Delete reason', ref: 'e1', values: ['x'] })));
    assert.match(f.call(`${P}browser_click`, { element: 'Delete record', ref: 'e1' }).permissionDecisionReason, /approved cases do not call for it/);
  });

  it('allows any key including Enter, unbounded waits, dialogs and form filling with the same typing rules', () => {
    const f = fixture();
    for (const key of ['ArrowDown', 'Enter', 'Control+A', 'Escape']) assert.ok(allow(f.call(`${P}browser_press_key`, { key })), key);
    assert.equal(f.call(`${P}browser_press_key`, {}).permissionDecision, 'deny');
    assert.ok(allow(f.call(`${P}browser_wait_for`, { time: 5 })));
    assert.ok(allow(f.call(`${P}browser_wait_for`, { time: 300 })));
    assert.ok(allow(f.call(`${P}browser_handle_dialog`, { accept: true })));
    assert.ok(allow(f.call(`${P}browser_handle_dialog`, { accept: true, promptText: VALUE })));
    assert.equal(f.call(`${P}browser_handle_dialog`, { accept: true, promptText: 'invented' }).permissionDecision, 'deny');
    const form = (fields: unknown) => f.call(`${P}browser_fill_form`, { fields });
    assert.ok(allow(form([{ name: 'Patient ID', type: 'textbox', ref: 'e1', value: VALUE }, { name: 'Active', type: 'checkbox', ref: 'e2', value: 'true' }, { name: 'Status', type: 'combobox', ref: 'e3', value: 'Open' }])));
    assert.equal(form([{ name: 'Patient ID', type: 'textbox', ref: 'e1', value: 'invented' }]).permissionDecision, 'deny');
    assert.equal(form([{ name: 'Password', type: 'textbox', ref: 'e1', value: VALUE }]).permissionDecision, 'deny');
    assert.equal(form([]).permissionDecision, 'deny');
    assert.equal(form('not a list').permissionDecision, 'deny');
  });

  it('withholds screenshots, console, network, scripting, uploads and every unknown tool', () => {
    const f = fixture();
    for (const t of ['browser_take_screenshot', 'browser_console_messages', 'browser_network_requests', 'browser_evaluate', 'browser_run_code', 'browser_file_upload', 'browser_drag', 'browser_close', 'browser_resize', 'browser_install']) {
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

describe('plannerAgentGuard: the dedicated sign-in account (owner decision 2026-12-15)', () => {
  const LOGIN = 'qa.automation@example.org';
  const PASS = 'Zq7!synthetic-pass-9';
  const h = (v: string): string => createHash('sha256').update(v).digest('hex');
  const withAccount = () => fixture({ signInLoginSha256: h(LOGIN), signInPasswordSha256: h(PASS) });

  it('lets the agent type the sign-in login ID only into an account or e-mail field and the password only into a password field', () => {
    const f = withAccount();
    assert.equal(f.call(`${P}browser_type`, { element: 'Email address', ref: 'e1', text: LOGIN }).permissionDecision, 'allow');
    assert.equal(f.call(`${P}browser_type`, { element: 'sign-in account field', ref: 'e1', text: LOGIN, submit: true }).permissionDecision, 'allow');
    assert.equal(f.call(`${P}browser_type`, { element: 'Password', ref: 'e2', text: PASS }).permissionDecision, 'allow');
    assert.equal(f.call(`${P}browser_type`, { element: 'Password', ref: 'e2', text: PASS, submit: true }).permissionDecision, 'allow');
    assert.equal(f.call(`${P}browser_type`, { element: 'Search by Visit ID', ref: 'e3', text: PASS }).permissionDecision, 'deny', 'the password goes only into a password field');
    assert.equal(f.call(`${P}browser_type`, { element: 'Search by Visit ID', ref: 'e3', text: LOGIN }).permissionDecision, 'deny', 'the login ID goes only into an account field');
    assert.equal(f.call(`${P}browser_type`, { element: 'Email address', ref: 'e1', text: PASS }).permissionDecision, 'deny', 'the password is never typed into an e-mail field');
    assert.equal(f.call(`${P}browser_type`, { element: 'Password', ref: 'e2', text: LOGIN }).permissionDecision, 'deny', 'the login ID is never typed into a password field');
  });

  it('still refuses every other value in a credential field, and without a configured account nothing changes', () => {
    const f = withAccount();
    assert.equal(f.call(`${P}browser_type`, { element: 'Password', ref: 'e2', text: 'some other password' }).permissionDecision, 'deny');
    assert.equal(f.call(`${P}browser_type`, { element: 'Password', ref: 'e2', text: VALUE }).permissionDecision, 'deny', 'a supplied test value is still not typed into a password field');
    assert.equal(f.call(`${P}browser_type`, { element: 'Search', ref: 'e1', text: VALUE }).permissionDecision, 'allow', 'supplied test data is unchanged');
    const plain = fixture();
    assert.equal(plain.call(`${P}browser_type`, { element: 'Password', ref: 'e2', text: PASS }).permissionDecision, 'deny');
    assert.equal(plain.call(`${P}browser_type`, { element: 'Email address', ref: 'e1', text: LOGIN }).permissionDecision, 'deny');
  });
});
