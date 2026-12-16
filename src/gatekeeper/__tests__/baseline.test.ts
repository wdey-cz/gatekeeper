// Milestone R.3 §14–15: the security policy baseline and browser profile compatibility, pinned before R.4
// moves project defaults into profiles. Deterministic and local: no Edge, no MCP server, no real profile.
// The fingerprints below were computed once with plain JSON.stringify + SHA-256 (cross-checked with
// sha256sum), not with the store's canonical hash; a deliberate policy change must update them knowingly.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { DISCOVERY_TOOLS, SNAPSHOT_MAX_DEPTH, WITHHELD_TOOLS } from '../core/browser/agent';
import { BROWSER_CHANNEL, browserEnvSources, DEFAULT_PLAYWRIGHT_MCP_VERSION, loadEnvironmentBrowserConfig, resolveProfileDir } from '../core/browser/config';
import { environmentOf, locateUrl, navigationAllowed, validateAppUrl } from '../core/browser/environments';
// R.5: the generic core no longer defaults to SM1 data; the SM1 record comes from its trusted policy.
import { DATA_POLICY, DATA_POLICY_VERSION, SM1_POLICY, SYNTHETIC_ENVIRONMENTS } from '../../projects/sm1/policy';
import { EXECUTION_TOOL_NAMES, EXECUTION_WITHHELD_NAMES } from '../core/browser/gateway';
import { decide } from '../core/browser/guard/browserGuard';
import { lockProfile, playwrightMcpArgs } from '../core/browser/mcpServer';
import { KIND_RISK } from '../core/execution/derive';
import { PLANNER_BUILTIN_TOOLS, PLANNER_MAX_CALLS, PLANNER_MCP_TOOLS, PLANNER_WITHHELD_TOOLS } from '../core/execute/plannerAgent';
// @ts-expect-error The guard is a plain .mjs executable and has no declaration file.
import { decide as plannerDecide } from '../core/execute/plannerAgentGuard.mjs';

const fingerprint = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const tmp = (p: string) => mkdtempSync(path.join(os.tmpdir(), p));
const devtest = SYNTHETIC_ENVIRONMENTS.devtest;
const qastage = SYNTHETIC_ENVIRONMENTS.qastage;
const url = (env: typeof devtest, app: 'orion' | 'compass', rest = '') => `https://${env.appHosts[app]}${env.appPrefixes[app]}${rest}`;

describe('R.3 §14 security policy baseline', () => {
  it('the environment record and data policy are unchanged (fingerprints)', () => {
    assert.equal(fingerprint(SYNTHETIC_ENVIRONMENTS), '5b29a76b1941f30f0ef61c6ca2fffbd31c8a8cfdda03a185a99377220162d593');
    assert.equal(fingerprint(DATA_POLICY), 'a239b27f0f3a9e13e256a9d2d65a322174e9c0bd3ccac8f6202d03e9278df285');
    assert.equal(DATA_POLICY_VERSION, '2');
    assert.deepEqual(Object.keys(SYNTHETIC_ENVIRONMENTS), ['devtest', 'qastage']);
    assert.equal(devtest.liveValidated, true);
    assert.equal(qastage.liveValidated, false);
  });

  it('only the exact https host and application route of the approved environment is an application', () => {
    assert.equal(validateAppUrl(devtest, 'orion', 'DEVTEST_ORION', url(devtest, 'orion', '/queue')).host, devtest.appHosts.orion);
    for (const bad of [`http://${devtest.appHosts.orion}/orion`, `https://u:p@${devtest.appHosts.orion}/orion`, `https://${devtest.appHosts.orion}:8443/orion`, `https://${devtest.appHosts.orion}/elsewhere`, `https://devtest.example.com/orion`, url(qastage, 'orion')]) {
      assert.throws(() => validateAppUrl(devtest, 'orion', 'DEVTEST_ORION', bad), Error, bad);
    }
    assert.equal(locateUrl(url(devtest, 'compass', '/ui'), devtest, SYNTHETIC_ENVIRONMENTS).kind, 'app');
    assert.equal(locateUrl(url(devtest, 'orion', '/auth/login'), devtest, SYNTHETIC_ENVIRONMENTS).kind, 'app-login');
    assert.equal(locateUrl(url(qastage, 'orion'), devtest, SYNTHETIC_ENVIRONMENTS).kind, 'other-environment');
    assert.equal(locateUrl(`https://${devtest.identityProviderHosts[0]}/x`, devtest, SYNTHETIC_ENVIRONMENTS).kind, 'identity-provider');
    assert.equal(locateUrl('https://example.org/', devtest, SYNTHETIC_ENVIRONMENTS).kind, 'external');
    assert.equal(navigationAllowed(`https://${devtest.identityProviderHosts[0]}/x`, devtest, SYNTHETIC_ENVIRONMENTS), false, 'identity providers are for the trusted sign-in only');
    for (const p of ['production', 'PROD', 'staging']) assert.throws(() => environmentOf(p, SYNTHETIC_ENVIRONMENTS, { names: SM1_POLICY.unsupportedEnvironments, message: SM1_POLICY.unsupportedEnvironmentMessage }));
  });

  it('Edge only, pinned Playwright MCP, bounded snapshots and fixed tool sets', () => {
    assert.equal(BROWSER_CHANNEL, 'msedge');
    assert.equal(DEFAULT_PLAYWRIGHT_MCP_VERSION, '0.0.86');
    assert.equal(SNAPSHOT_MAX_DEPTH, 4);
    const opts = { version: '0.0.86', browser: 'msedge', profileDir: 'C:\\p', outputDir: 'C:\\o', headless: false, navigationTimeoutMs: 1, actionTimeoutMs: 1 } as Parameters<typeof playwrightMcpArgs>[0];
    const args = playwrightMcpArgs(opts, 1);
    for (const [flag, value] of [['--host', '127.0.0.1'], ['--browser', 'msedge'], ['--snapshot-mode', 'none'], ['--image-responses', 'omit']]) assert.equal(args[args.indexOf(flag) + 1], value);
    assert.throws(() => playwrightMcpArgs({ ...opts, browser: 'chrome' }, 1));
    assert.throws(() => playwrightMcpArgs({ ...opts, version: 'latest' }, 1));
    const short = (l: readonly string[]) => l.map((t) => t.replace('mcp__playwright__', ''));
    assert.deepEqual(short(DISCOVERY_TOOLS), ['browser_navigate', 'browser_navigate_back', 'browser_snapshot', 'browser_click', 'browser_hover', 'browser_press_key', 'browser_wait_for', 'browser_tabs', 'browser_console_messages', 'browser_network_requests']);
    assert.deepEqual(short(WITHHELD_TOOLS), ['browser_evaluate', 'browser_run_code_unsafe', 'browser_type', 'browser_fill_form', 'browser_select_option', 'browser_file_upload', 'browser_drop', 'browser_drag', 'browser_take_screenshot', 'browser_network_request', 'browser_find', 'browser_handle_dialog', 'browser_close', 'browser_resize', 'browser_emulate_media']);
    assert.deepEqual([...EXECUTION_WITHHELD_NAMES], ['browser_evaluate', 'browser_run_code_unsafe', 'browser_file_upload', 'browser_drop', 'browser_drag', 'browser_network_request', 'browser_find', 'browser_handle_dialog', 'browser_close', 'browser_resize', 'browser_emulate_media']);
    assert.ok(!EXECUTION_TOOL_NAMES.some((t) => (EXECUTION_WITHHELD_NAMES as readonly string[]).includes(t)));
  });

  it('guard: call budget, depth, hosts, risky elements and approved action IDs', () => {
    const base = { expiresAt: new Date(Date.now() + 60_000).toISOString(), logFile: path.join(tmp('gk-guard-'), 'g.jsonl'), allowedTools: DISCOVERY_TOOLS, allowedHosts: [devtest.appHosts.orion], maxCalls: 40, snapshotMaxDepth: 4 };
    const t = (n: string) => `mcp__playwright__${n}`;
    assert.equal(decide(base, t('browser_snapshot'), { depth: 4 }, 0).decision, 'allow');
    assert.equal(decide(base, t('browser_snapshot'), { depth: 5 }, 0).decision, 'deny');
    assert.equal(decide(base, t('browser_snapshot'), { depth: 4 }, 40).decision, 'deny', 'budget used up');
    assert.equal(decide(base, t('browser_navigate'), { url: 'https://example.org/' }, 0).decision, 'deny');
    assert.equal(decide(base, t('browser_click'), { element: 'Save changes' }, 0).decision, 'deny');
    assert.equal(decide(base, t('browser_type'), { text: 'x' }, 0).decision, 'deny', 'typing is never exposed to discovery');
    assert.equal(decide({ ...base, expiresAt: new Date(0).toISOString() }, t('browser_snapshot'), { depth: 1 }, 0).decision, 'deny');
    const exec = { ...base, mode: 'execution' as const, allowedTools: EXECUTION_TOOL_NAMES.map(t), actionIds: ['A01'], inputActionIds: [] };
    assert.equal(decide(exec, t('browser_click'), { target: 'e1', element: 'Row' }, 0).decision, 'deny', 'no sm1ActionId');
    assert.equal(decide(exec, t('browser_click'), { target: 'e1', element: 'Row', sm1ActionId: 'A01' }, 0).decision, 'allow');
    assert.equal(decide(exec, t('browser_type'), { target: 'e1', text: 'x', sm1ActionId: 'A01' }, 0).decision, 'deny', 'A01 is not an approved input action');
    assert.equal(decide(exec, t('browser_click'), { target: 'e1', element: 'Sign out', sm1ActionId: 'A01' }, 0).decision, 'deny');
  });

  // Write approval and Delete denied by default are exercised in src/sm1/__tests__/execution.test.ts; this pins the floors.
  it('risk floors are unchanged: writes High, Delete Critical, Unknown High', () => {
    assert.deepEqual(KIND_RISK, { Navigation: 'Low', Read: 'Low', TransientInput: 'Low', Create: 'High', Update: 'High', StateChange: 'High', Delete: 'Critical', Unknown: 'High' });
  });
});

describe('R.3 §15 browser profile compatibility (paths only; no Edge, no real profile)', () => {
  it('default profile root, per-environment names and the lock file name', () => {
    const local = 'C:\\Users\\qa\\AppData\\Local';
    assert.equal(resolveProfileDir('devtest', {}, local), path.resolve(local, 'sm1-aification', 'playwright-profiles', 'devtest-msedge'));
    assert.equal(resolveProfileDir('qastage', {}, local), path.resolve(local, 'sm1-aification', 'playwright-profiles', 'qastage-msedge'));
    assert.equal(resolveProfileDir('qastage', { SM1_BROWSER_PROFILE_DIR: 'D:\\edge-profile' }, local), path.resolve('D:\\edge-profile-qastage'));
    // The lock is <profileDir>.lock next to the profile; exercised on a temporary path only.
    const profile = path.join(tmp('gk-lock-'), 'devtest-msedge');
    const release = lockProfile(profile);
    assert.equal(readFileSync(`${profile}.lock`, 'utf8'), String(process.pid));
    assert.equal(existsSync(profile), false, 'locking never creates the profile itself');
    release();
    assert.equal(existsSync(`${profile}.lock`), false);
  });

  it('GATEKEEPER_BROWSER_PROFILE_DIR and SM1_BROWSER_PROFILE_DIR resolve identically; a conflict stops', () => {
    const repo = tmp('gk-repo-');
    const dir = path.join(tmp('gk-outside-'), 'edge');
    const urls = { DEVTEST_ORION: url(devtest, 'orion'), DEVTEST_COMPASS: url(devtest, 'compass') };
    const viaCanonical = browserEnvSources(repo, { ...urls, GATEKEEPER_BROWSER_PROFILE_DIR: dir });
    const viaLegacy = browserEnvSources(repo, { ...urls, SM1_BROWSER_PROFILE_DIR: dir });
    for (const env of ['devtest', 'qastage']) assert.equal(resolveProfileDir(env, viaCanonical), resolveProfileDir(env, viaLegacy));
    assert.equal(loadEnvironmentBrowserConfig('devtest', viaCanonical, repo).profileDir, loadEnvironmentBrowserConfig('devtest', viaLegacy, repo).profileDir);
    assert.throws(() => browserEnvSources(repo, { GATEKEEPER_BROWSER_PROFILE_DIR: dir, SM1_BROWSER_PROFILE_DIR: `${dir}2` }), /GATEKEEPER_BROWSER_PROFILE_DIR/);
    assert.throws(() => loadEnvironmentBrowserConfig('devtest', { ...urls, SM1_BROWSER_PROFILE_DIR: path.join(repo, 'p') }, repo), /outside the repository/);
  });

  it('GATEKEEPER_BROWSER_CHANNEL keeps Edge mandatory under either name', () => {
    const repo = tmp('gk-repo-');
    const urls = { DEVTEST_ORION: url(devtest, 'orion'), DEVTEST_COMPASS: url(devtest, 'compass'), SM1_BROWSER_PROFILE_DIR: path.join(tmp('gk-outside-'), 'e') };
    writeFileSync(path.join(repo, '.env'), '');
    assert.equal(loadEnvironmentBrowserConfig('devtest', browserEnvSources(repo, { ...urls, GATEKEEPER_BROWSER_CHANNEL: 'msedge' }), repo).browser, 'msedge');
    assert.throws(() => loadEnvironmentBrowserConfig('devtest', browserEnvSources(repo, { ...urls, GATEKEEPER_BROWSER_CHANNEL: 'chrome' }), repo), /GATEKEEPER_BROWSER_CHANNEL must be msedge/);
    assert.throws(() => loadEnvironmentBrowserConfig('devtest', browserEnvSources(repo, { ...urls, SM1_BROWSER_CHANNEL: 'chromium' }), repo), /SM1_BROWSER_CHANNEL must be msedge/);
  });
});

// Standalone Planner agent (Stage 1): its tool set and guard decisions are pinned. A deliberate change must update this test knowingly.
describe('standalone Planner agent policy baseline', () => {
  it('pins the exposed and withheld tools, the budget and the guard decisions', () => {
    assert.deepEqual(PLANNER_BUILTIN_TOOLS, ['Glob', 'Grep', 'Read', 'Write', 'Edit']);
    assert.deepEqual(PLANNER_MCP_TOOLS.map((t) => t.replace('mcp__playwright-test__', '')), ['planner_setup_page', 'browser_navigate', 'browser_navigate_back', 'browser_snapshot', 'browser_wait_for', 'browser_press_key', 'browser_hover', 'browser_tabs', 'browser_click', 'browser_type', 'browser_select_option', 'browser_handle_dialog', 'browser_fill_form']);
    for (const t of ['browser_take_screenshot', 'browser_console_messages', 'browser_network_requests', 'browser_evaluate', 'browser_file_upload']) assert.ok(PLANNER_WITHHELD_TOOLS.includes('mcp__playwright-test__' + t), t);
    assert.equal(PLANNER_MAX_CALLS, 400);
    const policy = { expiresAt: new Date(Date.now() + 60_000).toISOString(), workspaceDir: '/w', planFile: '/w/specs/plan.md', allowedHosts: [devtest.appHosts.orion], maxCalls: PLANNER_MAX_CALLS, suppliedSha256: [] as string[] };
    assert.equal(plannerDecide(policy, 'mcp__playwright-test__browser_navigate', { url: url(devtest, 'orion') }, 0).decision, 'allow');
    assert.equal(plannerDecide(policy, 'mcp__playwright-test__browser_navigate', { url: 'https://example.org/' }, 0).decision, 'deny');
    // a control that removes data needs the approved cases to call for it (owner decision 2026-12-15); other control names are not restrictions
    assert.equal(plannerDecide(policy, 'mcp__playwright-test__browser_click', { element: 'Delete' }, 0).decision, 'deny');
    assert.equal(plannerDecide({ ...policy, scopeText: 'delete the annotation' }, 'mcp__playwright-test__browser_click', { element: 'Delete' }, 0).decision, 'allow');
    assert.equal(plannerDecide(policy, 'mcp__playwright-test__browser_click', { element: 'Settings' }, 0).decision, 'allow');
    assert.equal(plannerDecide(policy, 'mcp__playwright-test__browser_type', { element: 'Password', text: 'x' }, 0).decision, 'deny');
    assert.equal(plannerDecide(policy, 'Bash', {}, 0).decision, 'deny');
  });
});
