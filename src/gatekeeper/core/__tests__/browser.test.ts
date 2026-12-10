// Milestone 4A: browser discovery building blocks and the orchestrator, with an in-memory fake browser.
// Synthetic hosts and accounts only; no network, no browser and no Claude session.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { browserGuardSettingsJson, DISCOVERY_TOOLS, GUARD_SCRIPT, WITHHELD_TOOLS, type BrowserSessionResult } from '../browser/agent';
import { runBrowserCheck } from '../../../projects/sm1/browser-check/check';
import { BrowserConfigError, browserEnvSources, type BrowserCheckConfig } from '../browser/config';
import { loadBrowserCheckConfig, type Sm1BrowserCheckConfig } from '../../../projects/sm1/browser-check/config';
import { decide } from '../browser/guard/browserGuard';
import { McpError, McpHttpClient, parseMcpBody, type McpCallResult } from '../browser/mcpClient';
import { browserServerEnv, playwrightMcpArgs } from '../browser/mcpServer';
import { classify, firstTextboxRef, parsePage, parseTabs, safeLocation, sanitizeText } from '../browser/observe';
import { buildClaudeArgs, buildClaudeEnv, type ClaudeRunRequest } from '../runtime/claude';
import { TEST_ENVIRONMENTS } from './fixtures/environments';
import { StreamCollector } from '../runtime/stream';

const ORION = 'https://devtest.example.com/orion/queue';
const COMPASS = 'https://devtest.example.com/compass/ui/main';
const EMAIL = 'qa.person@example.org';
const repo = mkdtempSync(path.join(os.tmpdir(), 'sm1-browser-repo-'));
const outside = mkdtempSync(path.join(os.tmpdir(), 'sm1-browser-profile-'));
const baseEnv = { SM1_EXECUTION_ENV: 'devtest', DEVTEST_ORION: ORION, DEVTEST_COMPASS: COMPASS, SSO_EMAIL: EMAIL, SM1_BROWSER_PROFILE_DIR: path.join(outside, 'p') };
const cfg = (over: Record<string, string | undefined> = {}): Sm1BrowserCheckConfig => loadBrowserCheckConfig({ ...baseEnv, ...over }, repo, TEST_ENVIRONMENTS);

describe('browser check configuration', () => {
  it('accepts Devtest only and validates every value', () => {
    const c = cfg();
    assert.equal(c.orion.host, 'devtest.example.com');
    assert.equal(c.orion.pathPrefix, '/orion');
    assert.equal(c.compass.pathPrefix, '/compass');
    assert.deepEqual(c.appHosts, ['devtest.example.com']);
    assert.equal(c.headless, false);
    assert.equal(c.mcpVersion, '0.0.86');
    assert.throws(() => cfg({ SM1_EXECUTION_ENV: 'qastage' }), /must be "devtest"/);
    assert.throws(() => cfg({ DEVTEST_ORION: 'https://qastage.example.com/orion/queue' }), /approved Devtest host devtest.example.com/);
    // Exact host and route: a host that merely contains "devtest" is not trusted.
    assert.throws(() => cfg({ DEVTEST_ORION: 'https://devtest.example.com.evil.example/orion/queue' }), /approved Devtest host/);
    assert.throws(() => cfg({ DEVTEST_ORION: 'https://devtest-evil.example.com/orion/queue' }), /approved Devtest host/);
    assert.throws(() => cfg({ DEVTEST_ORION: 'https://devtest.example.com/other/queue' }), /application route \/orion/);
    assert.throws(() => cfg({ DEVTEST_ORION: 'https://devtest.example.com:8443/orion/queue' }), /port/);
    assert.throws(() => cfg({ DEVTEST_COMPASS: 'http://devtest.example.com/compass/' }), /https/);
    assert.throws(() => cfg({ DEVTEST_ORION: 'https://user:pw@devtest.example.com/orion/' }), /credentials/);
    assert.throws(() => cfg({ DEVTEST_ORION: undefined }), BrowserConfigError);
    assert.throws(() => cfg({ SM1_PLAYWRIGHT_MCP_VERSION: 'latest' }), /exact version/);
    assert.throws(() => cfg({ SM1_BROWSER_PROFILE_DIR: path.join(repo, 'profile') }), /outside the repository/);
    assert.throws(() => cfg({ SM1_BROWSER_HEADLESS: 'maybe' }), /true or false/);
    assert.throws(() => cfg({ SSO_EMAIL: 'not-an-email' }), /valid email/);
    // Microsoft Edge is mandatory: no fallback to Chrome or Chromium.
    assert.equal(c.browser, 'msedge');
    assert.equal(cfg({ SM1_BROWSER_CHANNEL: 'msedge' }).browser, 'msedge');
    assert.throws(() => cfg({ SM1_BROWSER_CHANNEL: 'chrome' }), /msedge/);
    assert.throws(() => cfg({ SM1_BROWSER_CHANNEL: 'chromium' }), /Microsoft Edge is mandatory/);
  });

  it('reads only browser keys from .env, including "KEY = value" spacing', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'sm1-browser-env-'));
    writeFileSync(path.join(dir, '.env'), `ADO_PAT=fake-secret-value\nDEVTEST_ORION = ${ORION}\nQASTAGE_ORION = https://qastage.example.com/orion/queue\nSSO_EMAIL = ${EMAIL}\nSM1_EXECUTION_ENV=devtest\n`);
    const src = browserEnvSources(dir, {});
    assert.equal(src.DEVTEST_ORION, ORION);
    assert.equal(src.SSO_EMAIL, EMAIL);
    // QAstage application URLs are browser keys since Milestone 4B.2 (execution environment); the PAT never is.
    assert.equal(src.QASTAGE_ORION, 'https://qastage.example.com/orion/queue');
    assert.ok(!('ADO_PAT' in src));
    assert.ok(!JSON.stringify(src).includes('fake-secret-value'));
  });
});

describe('browser guard', () => {
  const policy = { expiresAt: new Date(Date.now() + 60_000).toISOString(), logFile: 'x', allowedTools: DISCOVERY_TOOLS, allowedHosts: ['devtest.example.com'], maxCalls: 5, snapshotMaxDepth: 4 };
  const t = (n: string) => `mcp__playwright__${n}`;
  const d = (tool: string, input: Record<string, unknown> = {}, prior = 0) => decide(policy, tool, input, prior).decision;

  it('limits navigation and tabs to the approved Devtest hosts', () => {
    assert.equal(d(t('browser_navigate'), { url: ORION }), 'allow');
    assert.equal(d(t('browser_navigate'), { url: 'https://qastage.example.com/orion/' }), 'deny');
    assert.equal(d(t('browser_navigate'), { url: 'http://devtest.example.com/orion/' }), 'deny');
    assert.equal(d(t('browser_navigate'), { url: 'javascript:alert(1)' }), 'deny');
    assert.equal(d(t('browser_tabs'), { action: 'new', url: COMPASS }), 'allow');
    assert.equal(d(t('browser_tabs'), { action: 'new', url: 'https://evil.example.net/' }), 'deny');
    assert.equal(d(t('browser_tabs'), { action: 'close', index: 0 }), 'deny');
    assert.equal(d(t('browser_tabs'), { action: 'list' }), 'allow');
  });

  it('bounds snapshots, refuses files and risky interactions, and enforces budget and expiry', () => {
    assert.equal(d(t('browser_snapshot'), { depth: 3 }), 'allow');
    assert.equal(d(t('browser_snapshot'), {}), 'deny');
    assert.equal(d(t('browser_snapshot'), { depth: 9 }), 'deny');
    assert.equal(d(t('browser_snapshot'), { target: 'e12' }), 'allow');
    assert.equal(d(t('browser_snapshot'), { target: 'e12', filename: 'snap.md' }), 'deny');
    assert.equal(d(t('browser_click'), { element: 'Reports link', target: 'e5' }), 'allow');
    for (const el of ['Delete record button', 'Save', 'Sign out', 'Assign to me', 'Open chart', 'Patient row', 'Submit form']) assert.equal(d(t('browser_click'), { element: el, target: 'e1' }), 'deny', el);
    assert.equal(d(t('browser_click'), { element: 'Reports link', target: 'e5', modifiers: ['Control'] }), 'deny');
    assert.equal(d(t('browser_click'), { target: 'e5' }), 'deny');
    assert.equal(d(t('browser_press_key'), { key: 'Escape' }), 'allow');
    assert.equal(d(t('browser_press_key'), { key: 'Enter' }), 'deny');
    assert.equal(d(t('browser_console_messages'), { level: 'error' }), 'allow');
    assert.equal(d(t('browser_console_messages'), { level: 'debug' }), 'deny');
    assert.equal(d(t('browser_network_requests'), { static: false }), 'allow');
    assert.equal(d(t('browser_evaluate'), { function: '() => document.cookie' }), 'deny');
    assert.equal(d(t('browser_type'), { target: 'e1', text: 'x' }), 'deny');
    assert.equal(d('ToolSearch', { query: `select:${t('browser_click')}` }), 'allow');
    assert.equal(d('ToolSearch', { query: 'browser' }), 'deny');
    assert.equal(d('ToolSearch', { query: `select:${t('browser_evaluate')}` }), 'deny');
    assert.equal(d(t('browser_wait_for'), { time: 1 }, 5), 'deny', 'budget');
    assert.equal(decide({ ...policy, expiresAt: new Date(Date.now() - 1).toISOString() }, t('browser_wait_for'), {}, 0).decision, 'deny');
  });

  it('runs as a hook with plain Node: allows, denies, logs and fails closed on a changed policy', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'sm1-browser-guard-'));
    const logFile = path.join(dir, 'guard-log.jsonl');
    const raw = JSON.stringify({ ...policy, logFile });
    const policyFile = path.join(dir, 'policy.json');
    writeFileSync(policyFile, raw);
    const sha = createHash('sha256').update(raw).digest('hex');
    const run = (input: unknown, env: Record<string, string> = {}) => {
      const r = spawnSync(process.execPath, ['--no-warnings', GUARD_SCRIPT], { input: JSON.stringify(input), encoding: 'utf8', env: { ...process.env, SM1_BROWSER_GUARD_POLICY: policyFile, SM1_BROWSER_GUARD_SHA256: sha, ...env } });
      return (JSON.parse(r.stdout) as { hookSpecificOutput: { permissionDecision: string } }).hookSpecificOutput.permissionDecision;
    };
    assert.equal(run({ tool_name: t('browser_navigate'), tool_input: { url: ORION } }), 'allow');
    assert.equal(run({ tool_name: t('browser_navigate'), tool_input: { url: 'https://other.example.net/' } }), 'deny');
    assert.equal(run({ tool_name: t('browser_wait_for'), tool_input: {} }, { SM1_BROWSER_GUARD_SHA256: '0'.repeat(64) }), 'deny');
    const log = readFileSync(logFile, 'utf8');
    assert.equal(log.trim().split('\n').length, 2);
    assert.ok(!log.includes('other.example.net'), 'argument values are not logged');
    assert.match(browserGuardSettingsJson(), /node --no-warnings \\".*browserGuard\.ts\\"/);
  });
});

describe('browser observations', () => {
  it('parses the verified tab and page formats', () => {
    const tabs = parseTabs('### Result\n- 0: [Old](https://devtest.example.com/orion/queue)\n- 1: (current) [Compass](https://devtest.example.com/compass/ui/main)');
    assert.deepEqual(tabs.map((x) => [x.index, x.current, x.title]), [[0, false, 'Old'], [1, true, 'Compass']]);
    assert.deepEqual(parsePage('### Page\n- Page URL: https://devtest.example.com/orion/queue\n- Page Title: Orion'), { url: ORION, title: 'Orion' });
    assert.equal(firstTextboxRef('- textbox "Enter your email" [ref=e14]'), 'e14');
  });

  it('classifies locations and sanitizes text', () => {
    const c = cfg();
    assert.equal(classify(ORION, 'Orion', c.orion, c.appHosts), 'app');
    assert.equal(classify('https://devtest.example.com/login', 'Log in', c.orion, c.appHosts), 'app-login');
    assert.equal(classify(COMPASS, 'Compass', c.orion, c.appHosts), 'app-other');
    assert.equal(classify('https://login.idp.example/authorize?client_id=1', 'Sign in', c.orion, c.appHosts), 'identity-provider');
    assert.equal(classify('about:blank', '', c.orion, c.appHosts), 'blank');
    assert.equal(classify('chrome-error://chromewebdata/', '', c.orion, c.appHosts), 'browser-error');
    assert.equal(safeLocation('https://devtest.example.com/orion/chart/1234567?mrn=9&code=abc#x'), 'https://devtest.example.com/orion/chart/<id>');
    const s = sanitizeText(`user ${EMAIL} QA.PERSON@EXAMPLE.ORG visit 3095351 on 7/7/2025 https://x.example/cb?code=secret token eyJhbGciOiJIUzI1.eyJzdWIiOiIxMjM0.c2lnbmF0dXJlX3Rlc3Q`, [EMAIL]);
    for (const leak of ['qa.person', 'QA.PERSON', '3095351', '7/7/2025', 'secret', 'eyJ']) assert.ok(!s.includes(leak), leak);
  });
});

describe('browser runtime profile', () => {
  const request = (browser: ClaudeRunRequest['browser']): ClaudeRunRequest => ({
    executable: 'claude', cwd: repo, prompt: 'p', appendSystemPrompt: 's', jsonSchema: {}, model: 'sonnet', timeoutMs: 1000, maxBudgetUsd: 1, maxMcpOutputTokens: 10_000,
    toolProfile: 'browser', browser, baseEnv: { PATH: 'x', ADO_PAT: 'secret', SOME_PAT: 'secret', DEVTEST_ORION: ORION },
  });
  const spec = { mcpConfigJson: JSON.stringify({ mcpServers: { playwright: { type: 'http', url: 'http://127.0.0.1:4100/mcp' } } }), tools: DISCOVERY_TOOLS, disallowedTools: WITHHELD_TOOLS, settingsJson: '{}', env: { SM1_BROWSER_GUARD_POLICY: 'p', SM1_BROWSER_GUARD_SHA256: 'h' } };

  it('uses only the local Playwright server, no built-in tools and no ADO tools', () => {
    const args = buildClaudeArgs(request(spec));
    assert.ok(args.includes('--strict-mcp-config'));
    assert.equal(args[args.indexOf('--tools') + 1], 'ToolSearch');
    const disallowed = args[args.indexOf('--disallowedTools') + 1].split(',');
    assert.ok(disallowed.includes('mcp__playwright__browser_evaluate'));
    assert.ok(disallowed.some((t) => t.startsWith('mcp__claude_ai_Azure_DevOps')));
    assert.equal(args[args.indexOf('--permission-mode') + 1], 'dontAsk');
    assert.throws(() => buildClaudeArgs(request({ ...spec, mcpConfigJson: JSON.stringify({ mcpServers: { playwright: { type: 'http', url: 'https://remote.example.net/mcp' } } }) })), /local Playwright/);
    assert.throws(() => buildClaudeArgs(request({ ...spec, mcpConfigJson: JSON.stringify({ mcpServers: { playwright: { url: 'http://127.0.0.1:1/mcp' }, other: { url: 'http://127.0.0.1:2/mcp' } } }) })), /exactly/);
    assert.throws(() => buildClaudeArgs(request({ ...spec, tools: ['mcp__claude_ai_Azure_DevOps_Standard__wit_work_item'] })), /Not a browser tool/);
    const env = buildClaudeEnv(request(spec));
    assert.equal(env.ADO_PAT, undefined);
    assert.equal(env.SOME_PAT, undefined);
    assert.equal(env.SM1_BROWSER_GUARD_POLICY, 'p');
    assert.throws(() => buildClaudeEnv(request({ ...spec, env: { ADO_PAT: 'x' } })), /Refusing/);
  });

  it('aborts a browser session without the Playwright server or with ADO tools exposed', () => {
    const init = (servers: unknown[], tools: string[]) => JSON.stringify({ type: 'system', subtype: 'init', tools, mcp_servers: servers });
    const guard = { allowedTools: ['ToolSearch', ...DISCOVERY_TOOLS], requireAdoConnector: false, requireServer: 'playwright', forbidToolPrefixes: ['mcp__claude_ai_'] };
    assert.match(String(new StreamCollector(guard).handleLine(init([{ name: 'playwright', status: 'failed' }], DISCOVERY_TOOLS))), /playwright MCP server unavailable/);
    assert.match(String(new StreamCollector(guard).handleLine(init([{ name: 'playwright', status: 'connected' }], [...DISCOVERY_TOOLS, 'mcp__claude_ai_Azure_DevOps_Standard__wit_work_item']))), /outside this session's scope/);
    assert.equal(new StreamCollector(guard).handleLine(init([{ name: 'playwright', status: 'connected' }], DISCOVERY_TOOLS)), undefined);
  });
});

describe('Playwright MCP transport and server settings', () => {
  it('parses JSON and SSE bodies and refuses non-local servers', () => {
    assert.deepEqual(parseMcpBody('application/json', '{"jsonrpc":"2.0","id":1,"result":{"ok":true}}'), [{ jsonrpc: '2.0', id: 1, result: { ok: true } }]);
    assert.deepEqual(parseMcpBody('text/event-stream', 'event: message\ndata: {"jsonrpc":"2.0","id":2,"result":{}}\n\n'), [{ jsonrpc: '2.0', id: 2, result: {} }]);
    assert.throws(() => new McpHttpClient('https://remote.example.net/mcp', { timeoutMs: 1000 }), McpError);
  });

  it('passes no secrets or Devtest settings to the server and limits responses', () => {
    const env = browserServerEnv({ PATH: 'p', SystemRoot: 'C:\\Windows', ADO_PAT: 's', SSO_EMAIL: EMAIL, DEVTEST_ORION: ORION, ANTHROPIC_API_KEY: 'k' });
    assert.deepEqual(Object.keys(env).sort(), ['PATH', 'SystemRoot']);
    const args = playwrightMcpArgs({ version: '0.0.86', browser: 'msedge', profileDir: 'p', outputDir: 'o', headless: false, navigationTimeoutMs: 60_000, actionTimeoutMs: 10_000 }, 4100);
    for (const a of ['--shared-browser-context', '--snapshot-mode', '--image-responses', '--redact-url-params', '--user-data-dir']) assert.ok(args.includes(a), a);
    assert.ok(!args.includes('--headless'));
    assert.equal(args[args.indexOf('--host') + 1], '127.0.0.1');
    assert.throws(() => playwrightMcpArgs({ version: '0.0.86', browser: 'chrome', profileDir: 'p', outputDir: 'o', headless: true, navigationTimeoutMs: 1, actionTimeoutMs: 1 }, 1), /Microsoft Edge/);
    assert.throws(() => playwrightMcpArgs({ version: 'latest', browser: 'msedge', profileDir: 'p', outputDir: 'o', headless: true, navigationTimeoutMs: 1, actionTimeoutMs: 1 }, 1), /exact version/);
  });
});
