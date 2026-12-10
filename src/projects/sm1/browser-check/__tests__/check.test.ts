// Milestone 4A: SM1's browser capability discovery orchestrator, with an in-memory fake browser.
// Synthetic hosts and accounts only; no network, no browser and no Claude session.
// Milestone R.5: these tests moved here with the SM1 implementation they cover (src/projects/sm1/browser-check/).
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { runBrowserCheck } from '../check';
import { loadBrowserCheckConfig, type Sm1BrowserCheckConfig } from '../config';
import { DISCOVERY_TOOLS, type BrowserSessionResult } from '../../../../gatekeeper/core/browser/agent';
import type { BrowserCheckConfig } from '../../../../gatekeeper/core/browser/config';
import { McpHttpClient, type McpCallResult } from '../../../../gatekeeper/core/browser/mcpClient';
import { TEST_ENVIRONMENTS } from '../../../../gatekeeper/core/__tests__/fixtures/environments';

const ORION = 'https://devtest.example.com/orion/queue';
const COMPASS = 'https://devtest.example.com/compass/ui/main';
const EMAIL = 'qa.person@example.org';
const repo = mkdtempSync(path.join(os.tmpdir(), 'sm1-check-repo-'));
const outside = mkdtempSync(path.join(os.tmpdir(), 'sm1-check-profile-'));
const baseEnv = { SM1_EXECUTION_ENV: 'devtest', DEVTEST_ORION: ORION, DEVTEST_COMPASS: COMPASS, SSO_EMAIL: EMAIL, SM1_BROWSER_PROFILE_DIR: path.join(outside, 'p') };
const cfg = (over: Record<string, string | undefined> = {}): Sm1BrowserCheckConfig => loadBrowserCheckConfig({ ...baseEnv, ...over }, repo, TEST_ENVIRONMENTS);

// ------------------------------------------------------------------ orchestrator with a fake browser

class FakeBrowser {
  authenticated = false;
  tabs: Array<{ url: string; title: string }> = [{ url: 'about:blank', title: '' }];
  current = 0;
  idpPolls = 0;
  typed: string[] = [];
  calls: string[] = [];
  compassAuthenticated = false;
  /** Which application the identity-provider page in the current tab belongs to. */
  pending: 'orion' | 'compass' = 'orion';
  constructor(private readonly opts: { persistent: boolean; compassNeedsLogin?: boolean; signInAfterPolls?: number; compassSignInAfterPolls?: number }) {}
  restart(): void {
    if (!this.opts.persistent) { this.authenticated = false; this.compassAuthenticated = false; }
    this.tabs = [{ url: 'about:blank', title: '' }];
    this.current = 0;
    this.idpPolls = 0;
    this.opts.signInAfterPolls = this.opts.persistent ? this.opts.signInAfterPolls : 1_000_000; // nobody signs in again
  }
  private page(url: string): { url: string; title: string } {
    const u = new URL(url);
    const compass = u.pathname.startsWith('/compass');
    const needs = u.hostname === 'devtest.example.com' && (!this.authenticated || (compass && this.opts.compassNeedsLogin && !this.compassAuthenticated));
    if (needs) {
      const app = compass ? 'compass' : 'orion';
      if (app !== this.pending) { this.pending = app; this.idpPolls = 0; }
      return { url: 'https://login.idp.example/authorize?client_id=1&login_hint=x', title: 'Sign in to your account' };
    }
    return { url, title: u.pathname.startsWith('/orion') ? 'Orion Queue' : 'Compass' };
  }
  call(name: string, args: Record<string, unknown>): McpCallResult {
    this.calls.push(name);
    const ok = (text: string): McpCallResult => ({ isError: false, content: [{ type: 'text', text }], text });
    const tab = this.tabs[this.current];
    switch (name) {
      case 'browser_navigate': { this.tabs[this.current] = this.page(String(args.url)); const p = this.tabs[this.current]; return ok(`### Page\n- Page URL: ${p.url}\n- Page Title: ${p.title}`); }
      case 'browser_tabs': {
        if (args.action === 'new') { this.tabs.push(this.page(String(args.url))); this.current = this.tabs.length - 1; }
        if (args.action === 'close') { const i = Number(args.index); this.tabs.splice(i, 1); if (i < this.current) this.current -= 1; this.current = Math.min(this.current, this.tabs.length - 1); }
        const needed = this.pending === 'compass' ? (this.opts.compassSignInAfterPolls ?? 3) : (this.opts.signInAfterPolls ?? 3);
        if (tab && tab.url.includes('idp.example') && ++this.idpPolls >= needed) {
          // The person completed the sign-in in the visible browser.
          if (this.pending === 'compass') { this.compassAuthenticated = true; this.tabs[this.current] = this.page(COMPASS); }
          else { this.authenticated = true; this.tabs[this.current] = this.page(ORION); }
        }
        return ok(`### Result\n${this.tabs.map((t, i) => `- ${i}: ${i === this.current ? '(current) ' : ''}[${t.title}](${t.url})`).join('\n')}`);
      }
      case 'browser_find': return ok(String(args.regex).includes('e-?mail') && tab.url.includes('idp.example') ? 'Found 1 match for x:\n- textbox "Email" [ref=e7]' : 'No matches found.');
      case 'browser_type': this.typed.push(String(args.text)); return ok('### Page');
      default: return ok('');
    }
  }
}

function fakeDeps(browser: FakeBrowser, sessionResults: Record<string, unknown>) {
  let clock = 0;
  const sessions: string[] = [];
  let starts = 0;
  return {
    sessions,
    deps: {
      runId: 'TEST-RUN',
      now: () => clock,
      sleep: async (ms: number) => { clock += ms; },
      out: () => {},
      claudeVersion: async () => '2.1.335 (Claude Code)',
      edgeVersion: () => '158.0.0.0',
      fetch: (async () => new Response('', { status: 302, headers: { location: 'https://login.idp.example/authorize?state=1' } })) as unknown as typeof fetch,
      startServer: async () => { if (starts++ > 0) browser.restart(); return { url: 'http://127.0.0.1:4100/mcp', port: 4100, pid: 1, stderrTail: () => '', stop: async () => 'killed' as const }; },
      client: () => ({
        serverInfo: { name: 'Playwright', version: 'test' },
        connect: async () => {}, close: async () => {},
        listTools: async () => ['browser_navigate', 'browser_tabs', 'browser_snapshot', 'browser_click', 'browser_wait_for', 'browser_console_messages', 'browser_network_requests'].map((name) => ({ name })),
        callTool: async (name: string, args: Record<string, unknown> = {}) => { clock += 200; return browser.call(name, args); },
      }) as unknown as McpHttpClient,
      runSession: (async (_c: BrowserCheckConfig, input: { name: string }) => {
        sessions.push(input.name);
        if (input.name === 'relaunch-check') browser.call('browser_navigate', { url: ORION }); // the agent navigates first
        return { name: input.name, ok: true, failure: null, structured: sessionResults[input.name] ?? null, model: 'm', claudeCodeVersion: 'v', playwrightServerStatus: 'connected', exposedBrowserTools: DISCOVERY_TOOLS, toolCalls: [{ tool: 'mcp__playwright__browser_snapshot', isError: false }], guard: [{ tool: 'mcp__playwright__browser_click', decision: 'deny', reason: 'risky' }], costUsd: 0.1, turns: 3, durationMs: 1000 } satisfies BrowserSessionResult;
      }) as never,
    },
  };
}

const discoveryResult = (title: string) => ({
  reachedApplication: true, landing: { title, urlPath: '/x', summary: `A queue for ${EMAIL} with item 1234567`, patientLevelContentVisible: true },
  navigation: [{ name: 'Reports', role: 'link', region: 'banner', locator: "getByRole('link', { name: 'Reports' })" }], modules: ['Queue', 'Reports'],
  operations: [{ description: 'Open Reports', element: 'Reports link', status: 'PASS', urlPathAfter: '/x/reports', observation: 'list shown' }],
  returnedToLanding: true, loadingIndicators: ['spinner'], consoleErrors: { count: 0, summaries: [] }, networkObservations: [], locatorOpportunities: [], tablesAndPagination: [], dialogs: [], routeChanges: [], limitations: [], notes: [],
});

describe('browser check orchestrator', () => {
  it('waits for a manual sign-in, discovers both applications, checks persistence and stores sanitized artifacts', async () => {
    const browser = new FakeBrowser({ persistent: true });
    const { deps, sessions } = fakeDeps(browser, {
      'orion-discovery': discoveryResult('Orion Queue'), 'compass-discovery': discoveryResult('Compass'),
      'relaunch-check': { authenticated: true, title: 'Orion Queue', urlPath: '/orion/queue', evidence: 'queue page' },
    });
    const c = { ...cfg(), artifactRoot: mkdtempSync(path.join(os.tmpdir(), 'sm1-browser-art-')) };
    const s = await runBrowserCheck(c, deps);
    const by = (title: string) => s.checks.find((x) => x.title.startsWith(title))?.status;
    assert.equal(by('Orion authentication'), 'PASS');
    assert.equal(by('Compass accepted the Orion session'), 'PASS');
    assert.equal(by('Claude CLI drove Playwright MCP (Orion)'), 'PASS');
    assert.equal(by('Session survives navigation between Orion and Compass'), 'PASS');
    assert.equal(by('Session survives closing and reopening a tab'), 'PASS');
    assert.equal(by('Session survives a browser relaunch'), 'PASS');
    assert.equal(by('Session available to a new Claude CLI session'), 'PASS');
    assert.deepEqual(sessions, ['orion-discovery', 'compass-discovery', 'relaunch-check']);
    assert.deepEqual(browser.typed, [EMAIL], 'the configured SSO account is entered once, never a password');
    assert.ok(!browser.calls.includes('browser_snapshot'), 'the orchestrator never snapshots application pages');
    assert.equal(s.exitCode, 0);
    const files = readdirSync(s.runDir).sort();
    for (const f of ['console.log', 'discovery.json', 'manifest.json', 'observations.md', 'tools.json']) assert.ok(files.includes(f), f);
    for (const f of ['console.log', 'discovery.json', 'observations.md']) {
      const text = readFileSync(path.join(s.runDir, f), 'utf8');
      assert.ok(!text.toLowerCase().includes(EMAIL), `${f} contains the SSO account`);
      assert.ok(!text.includes('1234567'), `${f} contains an identifier`);
      assert.ok(!text.includes('login_hint=x'), `${f} contains a query string`);
    }
  });

  it('reports a sign-in that is not completed as BLOCKED and does not continue', async () => {
    const browser = new FakeBrowser({ persistent: true, signInAfterPolls: 1_000_000 });
    const { deps, sessions } = fakeDeps(browser, {});
    const c = { ...cfg(), authWaitMs: 30_000, artifactRoot: mkdtempSync(path.join(os.tmpdir(), 'sm1-browser-art-')) };
    const s = await runBrowserCheck(c, deps);
    assert.equal(s.checks.find((x) => x.title === 'Orion authentication')?.status, 'BLOCKED');
    assert.equal(s.checks.find((x) => x.title === 'Orion discovery session')?.status, 'BLOCKED');
    assert.equal(sessions.length, 0, 'no Claude session runs without authentication');
    assert.equal(s.exitCode, 1);
  });

  it('records a separate first-time Compass sign-in as INFO, not FAIL', async () => {
    // 20 s without a manual step is about 8 polls; the person completes the Compass sign-in only later.
    const browser = new FakeBrowser({ persistent: true, compassNeedsLogin: true, compassSignInAfterPolls: 12 });
    const { deps } = fakeDeps(browser, { 'orion-discovery': discoveryResult('Orion Queue'), 'compass-discovery': discoveryResult('Compass'), 'relaunch-check': { authenticated: true, title: 'Orion Queue', urlPath: '/orion/queue', evidence: 'queue page' } });
    const c = { ...cfg(), artifactRoot: mkdtempSync(path.join(os.tmpdir(), 'sm1-browser-art-')) };
    const s = await runBrowserCheck(c, deps);
    const separate = s.checks.find((x) => x.title === 'Compass first-time sign-in is separate from Orion');
    assert.equal(separate?.status, 'INFO');
    assert.ok(!s.checks.some((x) => x.title.startsWith('Compass accepted the Orion session')), 'no FAIL check for an undocumented sharing requirement');
    assert.equal(s.checks.find((x) => x.title === 'Compass authentication')?.status, 'PASS');
    assert.equal(s.counts.FAIL ?? 0, 0);
    assert.equal(s.exitCode, 0);
  });

  it('reports the Orion-Compass session check as BLOCKED, not FAIL, when the Compass sign-in is not completed (R.7B.5)', async () => {
    // Observed live in R.7B.5: Orion was already signed in, the Compass sign-in timed out, and the cross-application
    // check was recorded as FAIL although it could not be verified.
    const browser = new FakeBrowser({ persistent: true, compassNeedsLogin: true, compassSignInAfterPolls: 1_000_000 });
    const { deps, sessions } = fakeDeps(browser, { 'orion-discovery': discoveryResult('Orion Queue'), 'relaunch-check': { authenticated: true, title: 'Orion Queue', urlPath: '/orion/queue', evidence: 'queue page' } });
    const c = { ...cfg(), authWaitMs: 30_000, artifactRoot: mkdtempSync(path.join(os.tmpdir(), 'sm1-browser-art-')) };
    const s = await runBrowserCheck(c, deps);
    const by = (title: string) => s.checks.find((x) => x.title.startsWith(title));
    assert.equal(by('Compass authentication')?.status, 'BLOCKED');
    assert.equal(by('Compass discovery session')?.status, 'BLOCKED');
    const cross = by('Session survives navigation between Orion and Compass');
    assert.equal(cross?.status, 'BLOCKED');
    assert.match(cross?.detail ?? '', /could not be verified\); back on Orion: signed in/);
    assert.equal(by('Session survives closing and reopening a tab')?.status, 'PASS');
    assert.equal(by('Session survives a browser relaunch')?.status, 'PASS');
    assert.equal(s.counts.FAIL ?? 0, 0, 'an incomplete sign-in is never an application failure');
    assert.deepEqual(sessions, ['orion-discovery', 'relaunch-check'], 'no Compass session runs without authentication');
    assert.equal(s.exitCode, 1, 'BLOCKED checks still make the run unsuccessful');
  });

  it('still reports a lost Orion session on the way back from Compass as FAIL', async () => {
    const browser = new FakeBrowser({ persistent: true, compassNeedsLogin: true, compassSignInAfterPolls: 1_000_000 });
    const { deps } = fakeDeps(browser, { 'orion-discovery': discoveryResult('Orion Queue') });
    const real = deps.client;
    let compassSeen = false;
    const client = () => {
      const c = real();
      const call = c.callTool.bind(c);
      return Object.assign(c, { callTool: async (name: string, args: Record<string, unknown> = {}) => {
        if (name === 'browser_navigate' && String(args.url).includes('/compass')) compassSeen = true;
        // After the Compass attempt the Orion session is gone: every later Orion page is the identity provider.
        if (name === 'browser_navigate' && compassSeen && String(args.url).includes('/orion')) browser.authenticated = false;
        return call(name, args);
      } });
    };
    const c = { ...cfg(), authWaitMs: 30_000, artifactRoot: mkdtempSync(path.join(os.tmpdir(), 'sm1-browser-art-')) };
    const s = await runBrowserCheck(c, { ...deps, client });
    assert.equal(s.checks.find((x) => x.title.startsWith('Session survives navigation between Orion and Compass'))?.status, 'FAIL');
  });

  it('stops as BLOCKED when Microsoft Edge is not installed (no fallback browser)', async () => {
    const browser = new FakeBrowser({ persistent: true });
    const { deps, sessions } = fakeDeps(browser, {});
    const c = { ...cfg(), artifactRoot: mkdtempSync(path.join(os.tmpdir(), 'sm1-browser-art-')) };
    const s = await runBrowserCheck(c, { ...deps, edgeVersion: () => null });
    assert.equal(s.checks.find((x) => x.title === 'Microsoft Edge installed')?.status, 'BLOCKED');
    assert.equal(browser.calls.length, 0, 'no browser is started');
    assert.equal(sessions.length, 0);
    assert.equal(s.exitCode, 1);
  });

  it('reports lost authentication after a relaunch as FAIL without prompting again', async () => {
    const browser = new FakeBrowser({ persistent: false, signInAfterPolls: 2 });
    const { deps } = fakeDeps(browser, { 'orion-discovery': discoveryResult('Orion Queue'), 'compass-discovery': discoveryResult('Compass'), 'relaunch-check': { authenticated: false, title: 'Sign in', urlPath: '/authorize', evidence: 'sign-in page' } });
    const c = { ...cfg(), artifactRoot: mkdtempSync(path.join(os.tmpdir(), 'sm1-browser-art-')) };
    const s = await runBrowserCheck(c, deps);
    assert.equal(s.checks.find((x) => x.title.startsWith('Session survives a browser relaunch'))?.status, 'FAIL');
    assert.equal(s.checks.find((x) => x.title.startsWith('Session available to a new Claude CLI session'))?.status, 'FAIL');
  });
});
