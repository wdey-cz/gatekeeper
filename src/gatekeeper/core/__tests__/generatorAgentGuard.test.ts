// The PreToolUse guard of the standalone Generator agent, run as a real subprocess exactly as Claude Code runs a hook command. Synthetic policy and values only.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

const GUARD = path.resolve(__dirname, '..', 'execute', 'generatorAgentGuard.mjs');
const P = 'mcp__playwright-test__';
const VALUE = 'VCC-4711-SYNTHETIC';

function fixture(over: Record<string, unknown> = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gk-generator-guard-'));
  const workspace = path.join(dir, 'workspace');
  const generatedDir = path.join(workspace, 'generated');
  mkdirSync(generatedDir, { recursive: true });
  mkdirSync(path.join(dir, 'guard'), { recursive: true });
  const policy = JSON.stringify({
    expiresAt: new Date(Date.now() + 600_000).toISOString(), logFile: path.join(dir, 'guard', 'log.jsonl'), workspaceDir: workspace, generatedDir, omissionsFile: path.join(workspace, 'omissions.json'),
    allowedHosts: ['devtest.example.com'], maxCalls: 500, suppliedSha256: [createHash('sha256').update(VALUE).digest('hex')], ...over,
  });
  const policyFile = path.join(dir, 'guard', 'policy.json');
  writeFileSync(policyFile, policy);
  const sha = createHash('sha256').update(policy).digest('hex');
  const call = (tool: string, input: Record<string, unknown> = {}, env: Record<string, string> = {}): string => {
    const r = spawnSync(process.execPath, ['--no-warnings', GUARD], { input: JSON.stringify({ tool_name: tool, tool_input: input }), env: { ...process.env, GK_PLANNER_GUARD_POLICY: policyFile, GK_PLANNER_GUARD_SHA256: sha, ...env }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return (JSON.parse(r.stdout).hookSpecificOutput as { permissionDecision: string }).permissionDecision;
  };
  return { workspace, generatedDir, call };
}

describe('generatorAgentGuard (subprocess)', () => {
  it('writes only flat spec files in the generated folder and the omissions file; reads only the workspace', () => {
    const f = fixture();
    for (const t of ['Write', 'Edit']) {
      assert.equal(f.call(t, { file_path: path.join(f.generatedDir, 'batch-1-widgets.spec.ts') }), 'allow');
      assert.equal(f.call(t, { file_path: path.join(f.workspace, 'omissions.json') }), 'allow');
      for (const p of [path.join(f.generatedDir, 'sub', 'a.spec.ts'), path.join(f.generatedDir, 'Upper.spec.ts'), path.join(f.generatedDir, 'a.ts'), path.join(f.workspace, 'plan.md'), path.join(f.workspace, 'input', 'plan.md'), path.join(f.workspace, 'tests', 'seed.spec.ts'), path.join(f.workspace, '..', 'guard', 'policy.json'), path.resolve(__dirname, 'x.spec.ts')]) {
        assert.equal(f.call(t, { file_path: p }), 'deny', `${t} ${p}`);
      }
    }
    assert.equal(f.call('Read', { file_path: path.join(f.workspace, 'input', 'plan.md') }), 'allow');
    assert.equal(f.call('Read', { file_path: path.resolve(__dirname, '..', '..', '..', '..', '.env') }), 'deny');
    assert.equal(f.call('Bash', { command: 'npx playwright test' }), 'deny');
  });

  it('allows the generator tools, refuses running or writing tests through the server and the scripting tools', () => {
    const f = fixture();
    for (const t of ['generator_setup_page', 'generator_read_log', 'browser_snapshot', 'browser_generate_locator', 'browser_hover']) assert.equal(f.call(`${P}${t}`), 'allow', t);
    for (const t of ['generator_write_test', 'test_run', 'test_list', 'test_debug', 'browser_evaluate', 'browser_run_code', 'browser_take_screenshot', 'browser_file_upload', 'browser_close', 'browser_resize', 'browser_install', 'planner_setup_page']) assert.equal(f.call(`${P}${t}`), 'deny', t);
  });

  it('keeps the host and credential rules, and lets the approved scenario authorize typing, Enter, dialogs, forms and deleting', () => {
    const f = fixture();
    assert.equal(f.call(`${P}browser_navigate`, { url: 'https://devtest.example.com/orion/queue' }), 'allow');
    assert.equal(f.call(`${P}browser_navigate`, { url: 'https://evil.example.org/' }), 'deny');
    assert.equal(f.call(`${P}browser_type`, { element: 'Search', ref: 'e1', text: VALUE }), 'allow');
    assert.equal(f.call(`${P}browser_type`, { element: 'Search', ref: 'e1', text: VALUE, submit: true }), 'allow');
    assert.equal(f.call(`${P}browser_type`, { element: 'Search', ref: 'e1', text: 'invented' }), 'deny');
    assert.equal(f.call(`${P}browser_type`, { element: 'Password', ref: 'e1', text: VALUE }), 'deny');
    assert.equal(f.call(`${P}browser_press_key`, { key: 'Enter' }), 'allow');
    assert.equal(f.call(`${P}browser_wait_for`, { time: 120 }), 'allow');
    assert.equal(f.call(`${P}browser_handle_dialog`, { accept: true }), 'allow');
    assert.equal(f.call(`${P}browser_fill_form`, { fields: [{ name: 'Visit', type: 'textbox', ref: 'e1', value: VALUE }] }), 'allow');
    assert.equal(f.call(`${P}browser_fill_form`, { fields: [{ name: 'Visit', type: 'textbox', ref: 'e1', value: 'invented' }] }), 'deny');
    assert.equal(f.call(`${P}browser_fill_form`, { fields: [{ name: 'Password', type: 'textbox', ref: 'e1', value: VALUE }] }), 'deny');
    assert.equal(f.call(`${P}browser_click`, { element: 'Start Review', ref: 'e1' }), 'allow');
    for (const element of ['Settings', 'Edit roles', 'Pay now']) assert.equal(f.call(`${P}browser_click`, { element, ref: 'e1' }), 'allow', element);
    assert.equal(f.call(`${P}browser_click`, { element: 'Delete record', ref: 'e1' }), 'deny');
    const scoped = fixture({ scopeText: 'delete the record and check that it is gone' });
    assert.equal(scoped.call(`${P}browser_click`, { element: 'Delete record', ref: 'e1' }), 'allow');
    assert.equal(scoped.call(`${P}browser_click`, { element: 'Archive record', ref: 'e1' }), 'deny');
  });

  it('fails closed on a changed policy', () => {
    const f = fixture();
    assert.equal(f.call(`${P}browser_snapshot`, {}, { GK_PLANNER_GUARD_SHA256: 'f'.repeat(64) }), 'deny');
  });
});

describe('generatorAgentGuard: the dedicated sign-in account (owner decision 2026-12-15)', () => {
  const LOGIN = 'qa.automation@example.org';
  const PASS = 'Zq7!synthetic-pass-9';
  const h = (v: string): string => createHash('sha256').update(v).digest('hex');
  const withAccount = () => fixture({ signInLoginSha256: h(LOGIN), signInPasswordSha256: h(PASS) });

  it('lets the agent type the sign-in login ID only into an account or e-mail field and the password only into a password field', () => {
    const f = withAccount();
    assert.equal(f.call(`${P}browser_type`, { element: 'Email address', ref: 'e1', text: LOGIN }), 'allow');
    assert.equal(f.call(`${P}browser_type`, { element: 'sign-in account field', ref: 'e1', text: LOGIN, submit: true }), 'allow');
    assert.equal(f.call(`${P}browser_type`, { element: 'Password', ref: 'e2', text: PASS }), 'allow');
    assert.equal(f.call(`${P}browser_type`, { element: 'Password', ref: 'e2', text: PASS, submit: true }), 'allow');
    assert.equal(f.call(`${P}browser_type`, { element: 'Search by Visit ID', ref: 'e3', text: PASS }), 'deny', 'the password goes only into a password field');
    assert.equal(f.call(`${P}browser_type`, { element: 'Search by Visit ID', ref: 'e3', text: LOGIN }), 'deny', 'the login ID goes only into an account field');
    assert.equal(f.call(`${P}browser_type`, { element: 'Email address', ref: 'e1', text: PASS }), 'deny', 'the password is never typed into an e-mail field');
    assert.equal(f.call(`${P}browser_type`, { element: 'Password', ref: 'e2', text: LOGIN }), 'deny', 'the login ID is never typed into a password field');
  });

  it('still refuses every other value in a credential field, and without a configured account nothing changes', () => {
    const f = withAccount();
    assert.equal(f.call(`${P}browser_type`, { element: 'Password', ref: 'e2', text: 'some other password' }), 'deny');
    assert.equal(f.call(`${P}browser_type`, { element: 'Password', ref: 'e2', text: VALUE }), 'deny', 'a supplied test value is still not typed into a password field');
    assert.equal(f.call(`${P}browser_type`, { element: 'Search', ref: 'e1', text: VALUE }), 'allow', 'supplied test data is unchanged');
    const plain = fixture();
    assert.equal(plain.call(`${P}browser_type`, { element: 'Password', ref: 'e2', text: PASS }), 'deny');
    assert.equal(plain.call(`${P}browser_type`, { element: 'Email address', ref: 'e1', text: LOGIN }), 'deny');
  });
});
