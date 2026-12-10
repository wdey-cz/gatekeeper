import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { newRunId as makeRunId } from '../../../gatekeeper/core/runtime/ids';
import { edgeVersion as installedEdge } from '../../../gatekeeper/core/browser/edge';
import { buildChildEnv } from '../../../gatekeeper/core/runtime/childEnv';
import { resolveClaudeExecutable } from '../../../gatekeeper/core/runtime/executable';
import { runProcess } from '../../../gatekeeper/core/runtime/process';
import { DISCOVERY_TOOLS, runBrowserSession, WITHHELD_TOOLS, type BrowserSessionResult } from '../../../gatekeeper/core/browser/agent';
import type { AppTarget } from '../../../gatekeeper/core/browser/config';
import type { Sm1BrowserCheckConfig as BrowserCheckConfig } from './config';
import { McpHttpClient, type McpTool } from '../../../gatekeeper/core/browser/mcpClient';
import { lockProfile, startBrowserServer, type BrowserServerOptions, type RunningBrowserServer } from '../../../gatekeeper/core/browser/mcpServer';
import { currentTab, waitForApplication, type AuthObservation } from '../../../gatekeeper/core/browser/auth';
import { parsePage, parseTabs, safeLocation, sanitizeDeep } from '../../../gatekeeper/core/browser/observe';
import { DISCOVERY_SCHEMA, discoveryPrompt, discoverySystemPrompt, RELAUNCH_SCHEMA, relaunchPrompt } from './prompts';
import { renderObservations, Reporter, writeManifest, type CheckResult } from './report';

export type { AuthObservation } from '../../../gatekeeper/core/browser/auth';

interface HttpProbe { ok: boolean; hops: Array<{ status: number; location: string }>; error: string | null }

export interface BrowserCheckDeps {
  startServer?: (opts: BrowserServerOptions) => Promise<RunningBrowserServer>;
  client?: (url: string) => McpHttpClient;
  runSession?: typeof runBrowserSession;
  fetch?: typeof fetch;
  out?: (line: string) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  claudeVersion?: () => Promise<string | null>;
  /** Installed Edge version (tests); defaults to reading the installation folder. */
  edgeVersion?: () => string | null;
  runId?: string;
}

export interface BrowserCheckSummary {
  runId: string;
  runDir: string;
  counts: Record<string, number>;
  checks: CheckResult[];
  exitCode: number;
}

const REQUIRED_TOOLS = ['browser_navigate', 'browser_tabs', 'browser_snapshot', 'browser_click', 'browser_wait_for', 'browser_console_messages', 'browser_network_requests'];

/**
 * Documented requirement that Orion and Compass share one sign-in. None exists (Milestone 4A observed
 * separate first-time sign-ins), so a separate Compass sign-in is recorded as INFO, not FAIL. Set this
 * to true only when such a requirement is documented; failed authentication stays BLOCKED either way.
 */
export const SHARED_SIGN_IN_REQUIRED = false;

/**
 * Milestone R.5: Edge detection and run IDs are generic Gatekeeper core, not SM1 knowledge. They moved
 * there unchanged and are re-exported here, so this module's surface and behaviour are the same.
 */
export { edgeVersion } from '../../../gatekeeper/core/browser/edge';
export { newRunId } from '../../../gatekeeper/core/runtime/ids';

export async function runBrowserCheck(config: BrowserCheckConfig, deps: BrowserCheckDeps = {}): Promise<BrowserCheckSummary> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const started = now();
  const startedAt = new Date(started).toISOString();
  const runId = deps.runId ?? makeRunId(new Date(started));
  const runDir = path.join(config.artifactRoot, config.environment, runId);
  mkdirSync(runDir, { recursive: true });
  const literals = config.ssoEmail ? [config.ssoEmail] : [];
  const rep = new Reporter(started, literals, deps.out, now);
  const mcpOut = path.join(os.tmpdir(), `sm1-playwright-${runId}`);
  // Raw Playwright MCP output (console logs) of an interrupted earlier run is never kept.
  try { for (const d of readdirSync(os.tmpdir())) if (/^sm1-playwright-\d{8}T\d{6}Z-[0-9a-f]+$/.test(d)) rmSync(path.join(os.tmpdir(), d), { recursive: true, force: true }); } catch { /* best effort */ }
  const serverOpts: BrowserServerOptions = {
    version: config.mcpVersion, browser: config.browser, profileDir: config.profileDir, outputDir: mcpOut,
    headless: config.headless, navigationTimeoutMs: config.timeoutMs, actionTimeoutMs: 10_000,
  };
  const startServer = deps.startServer ?? startBrowserServer;
  const makeClient = deps.client ?? ((url: string) => new McpHttpClient(url, { timeoutMs: config.timeoutMs + 15_000 }));
  const runSession = deps.runSession ?? runBrowserSession;

  const data: Record<string, unknown> = {
    runId, startedAt, environment: config.environment,
    configuration: {
      orion: config.orion.origin + config.orion.pathPrefix, compass: config.compass.origin + config.compass.pathPrefix,
      browser: config.browser, headless: config.headless, playwrightMcpVersion: config.mcpVersion, model: config.model,
      profile: 'dedicated persistent profile in the user\'s local application data (outside the repository)',
      ssoEmailConfigured: Boolean(config.ssoEmail), prefillSsoEmail: config.prefillSsoEmail,
      authWaitMs: config.authWaitMs, timeoutMs: config.timeoutMs, maxToolCallsPerSession: config.maxToolCalls, budgetUsdPerSession: config.budgetUsd,
    },
  };
  const sessions: BrowserSessionResult[] = [];
  const auth: AuthObservation[] = [];
  const discovery: Record<string, unknown> = {};
  const persistence: Record<string, { status: string; detail: string }> = {};
  let server: RunningBrowserServer | null = null;
  let client: McpHttpClient | null = null;
  let unlock: (() => void) | null = null;

  const connect = async (): Promise<McpHttpClient> => {
    server = await startServer(serverOpts);
    const c = makeClient(server.url);
    await c.connect();
    client = c;
    return c;
  };
  const stopServer = async (): Promise<string> => {
    const s = server as RunningBrowserServer | null;
    try { await (client as McpHttpClient | null)?.close(); } catch { /* ignore */ }
    client = null;
    server = null;
    return s ? s.stop() : 'not-running';
  };
  const state = currentTab;

  const emailState = { entered: false };
  /** Waits for the authenticated application, optionally with a visible manual sign-in checkpoint (shared auth.ts). */
  const awaitApp = (c: McpHttpClient, app: AppTarget, allowManual: boolean, waitMs: number): Promise<AuthObservation> => waitForApplication(c, app, {
    appHosts: config.appHosts, allowManual, waitMs, ssoEmail: config.ssoEmail, prefillSsoEmail: config.prefillSsoEmail, now, sleep, emailState,
    notify: { error: (m) => rep.error(m), info: (t, d) => rep.info(t, d), action: (m) => rep.action(m) },
  });

  const probeHttp = async (url: string): Promise<HttpProbe> => {
    const hops: HttpProbe['hops'] = [];
    let cur = url;
    try {
      for (let i = 0; i < 6; i += 1) {
        const res = await (deps.fetch ?? fetch)(cur, { method: 'GET', redirect: 'manual', headers: { 'User-Agent': 'sm1-browser-check' }, signal: AbortSignal.timeout(15_000) });
        const next = res.headers.get('location');
        hops.push({ status: res.status, location: safeLocation(cur) });
        if (res.status >= 300 && res.status < 400 && next) cur = new URL(next, cur).toString();
        else break;
      }
      return { ok: true, hops, error: null };
    } catch (e) {
      return { ok: false, hops, error: (e as Error).message };
    }
  };

  const session = async (name: string, app: AppTarget, prompt: string, schema: Record<string, unknown>, system: string, maxCalls: number): Promise<BrowserSessionResult | null> => {
    try {
      const r = await runSession(config, { name, sessionDir: path.join(runDir, 'sessions', name), serverUrl: (server as RunningBrowserServer | null)!.url, systemPrompt: system, prompt, schema, maxToolCalls: maxCalls, session: { stage: 'BrowserDiscovery', project: 'sm1' } });
      sessions.push(r);
      return r;
    } catch (e) {
      rep.error(`Claude browser session ${name} could not run: ${(e as Error).message}`);
      return null;
    }
  };

  const reportDiscovery = (app: AppTarget, r: BrowserSessionResult | null): void => {
    if (!r) { rep.check(`${app.label} discovery session`, 'BLOCKED', 'the Claude session could not be started'); return; }
    const used = [...new Set(r.toolCalls.map((t) => t.tool.replace(/^mcp__playwright__/, '')).filter((t) => t !== 'ToolSearch'))];
    const denied = r.guard.filter((g) => g.decision === 'deny');
    if (!r.ok) rep.check(`${app.label} discovery session`, /unavailable/.test(r.failure ?? '') ? 'BLOCKED' : 'FAIL', r.failure ?? 'failed');
    else rep.check(`Claude CLI drove Playwright MCP (${app.label})`, used.length ? 'PASS' : 'FAIL', `${r.toolCalls.length} tool call(s): ${used.join(', ') || 'none'}; ${r.turns ?? '?'} turns, ${Math.round(r.durationMs / 1000)} s, $${(r.costUsd ?? 0).toFixed(2)}`);
    for (const d of denied) rep.info(`Guard denied ${d.tool.replace(/^mcp__playwright__/, '')}`, d.reason);
    const s = sanitizeDeep(r.structured, literals) as Record<string, any> | null;
    discovery[app.key] = { session: { ok: r.ok, failure: r.failure, toolsUsed: used, toolCalls: r.toolCalls.length, guardDenials: denied, turns: r.turns, costUsd: r.costUsd, durationMs: r.durationMs }, result: s };
    if (!s) return;
    rep.check(`${app.label} application reached by the agent`, s.reachedApplication ? 'PASS' : 'FAIL', `${s.landing?.title ?? ''} (${s.landing?.urlPath ?? ''})`);
    if (s.landing?.patientLevelContentVisible) rep.info(`${app.label} landing shows patient-level content`, 'inspection of that content was limited');
    rep.info(`${app.label} navigation elements`, `${s.navigation?.length ?? 0} recorded; modules: ${(s.modules ?? []).slice(0, 12).join(', ') || 'none recorded'}`);
    for (const [i, op] of (s.operations ?? []).entries()) rep.check(`${app.label} navigation ${i + 1}: ${op.description}`, op.status, `${op.urlPathAfter}; ${op.observation}`);
    rep.check(`${app.label} returned to landing page`, s.returnedToLanding ? 'PASS' : 'FAIL');
    rep.info(`${app.label} console errors`, `${s.consoleErrors?.count ?? 0}${s.consoleErrors?.summaries?.length ? `: ${s.consoleErrors.summaries.slice(0, 3).join(' | ')}` : ''}`);
  };

  const reportAuth = (label: string, o: AuthObservation): void => {
    auth.push(o);
    const via = o.identityProviderOrigins.length ? ` via ${o.identityProviderOrigins.join(', ')}` : '';
    if (o.outcome === 'authenticated') rep.check(`${label} authentication`, 'PASS', `${o.signInRequired ? `signed in${o.manualStep ? ' after a manual step' : ''}${via}` : 'already signed in (no prompt)'}; landing "${o.landingTitle ?? ''}" at ${o.landingPath}; ${Math.round(o.durationMs / 1000)} s`);
    else if (o.outcome === 'timeout') rep.check(`${label} authentication`, 'BLOCKED', `sign-in not completed within ${Math.round(config.authWaitMs / 60_000)} min${via}`);
    else if (o.outcome === 'unreachable') rep.check(`${label} authentication`, 'BLOCKED', 'the browser could not load the application (network or environment)');
    // An authentication that could not be completed is BLOCKED (not an application failure).
    else if (o.outcome === 'sign-in-required') rep.check(`${label} authentication`, 'BLOCKED', `a sign-in page was shown and the sign-in was not completed${via}`);
    else rep.check(`${label} authentication`, 'BLOCKED', 'browser state could not be read');
  };

  let exitCode = 0;
  try {
    // ------------------------------------------------------------------ preflight
    rep.phase('Preflight');
    rep.info('Environment', `devtest only; Orion ${config.orion.origin}${config.orion.pathPrefix}, Compass ${config.compass.origin}${config.compass.pathPrefix}; QAstage and production are not used`);
    rep.info('Browser settings', `${config.browser}, ${config.headless ? 'headless' : 'headed (visible)'}, timeout ${Math.round(config.timeoutMs / 1000)} s, sign-in wait ${Math.round(config.authWaitMs / 60_000)} min, dedicated profile outside the repository`);
    rep.info('SSO account', config.ssoEmail ? `SSO_EMAIL is configured (value not shown)${config.prefillSsoEmail ? '; it is entered on the sign-in page when an email field is shown' : ''}` : 'SSO_EMAIL is not set; sign in manually');
    const cv = (deps.edgeVersion ?? installedEdge)();
    rep.check('Microsoft Edge installed', cv ? 'PASS' : 'BLOCKED', cv ? `version ${cv}` : 'Microsoft Edge was not found; it is mandatory (there is no fallback to Chrome or Chromium)');
    if (!cv) throw new Error('stop');
    const claudeVersion = await (deps.claudeVersion ?? (async () => {
      const exe = resolveClaudeExecutable(config.claudePath);
      const p = await runProcess({ command: exe, args: ['--version'], cwd: config.repoRoot, env: buildChildEnv('diagnostics', process.env), stdin: '', timeoutMs: 30_000 });
      return p.exitCode === 0 ? p.stdout.trim() : null;
    }))().catch(() => null);
    rep.check('Claude CLI available', claudeVersion ? 'PASS' : 'BLOCKED', claudeVersion ?? 'claude was not found on PATH (or SM1_CLAUDE_PATH)');
    data.runtime = { node: process.version, platform: `${process.platform} ${os.release()}`, claudeCli: claudeVersion, browser: config.browser, browserVersion: cv };
    try { unlock = lockProfile(config.profileDir); rep.check('Dedicated browser profile available', 'PASS', 'exclusive lock taken (no concurrent instance)'); } catch (e) { rep.check('Dedicated browser profile available', 'BLOCKED', (e as Error).message); throw new Error('stop'); }

    // ------------------------------------------------------------------ Playwright MCP
    rep.phase('Playwright MCP');
    let c: McpHttpClient;
    try {
      c = await connect();
      rep.check('Playwright MCP server started', 'PASS', `@playwright/mcp ${config.mcpVersion} (local HTTP, shared browser context); server reports ${c.serverInfo?.name ?? '?'} ${c.serverInfo?.version ?? ''}`);
    } catch (e) {
      rep.check('Playwright MCP server started', 'BLOCKED', (e as Error).message);
      throw new Error('stop');
    }
    let tools: McpTool[] = [];
    try { tools = await c.listTools(); } catch (e) { rep.check('Playwright MCP tool inventory', 'FAIL', (e as Error).message); }
    const names = tools.map((t) => t.name);
    const missing = REQUIRED_TOOLS.filter((t) => !names.includes(t));
    if (tools.length) rep.check('Playwright MCP tool inventory', missing.length ? 'FAIL' : 'PASS', `${tools.length} tools${missing.length ? `; missing ${missing.join(', ')}` : ''}`);
    writeFileSync(path.join(runDir, 'tools.json'), JSON.stringify(tools.map((t) => ({ name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema, annotations: t.annotations })), null, 2));
    data.toolInventory = { count: tools.length, names, exposedToDiscovery: DISCOVERY_TOOLS, withheld: WITHHELD_TOOLS };

    // ------------------------------------------------------------------ connectivity
    rep.phase('Connectivity');
    for (const app of [config.orion, config.compass]) {
      const p = await probeHttp(app.url);
      data[`http_${app.key}`] = p;
      rep.check(`${app.label} host reachable over HTTPS`, p.ok ? 'PASS' : 'BLOCKED', p.ok ? p.hops.map((h) => `${h.status} ${h.location}`).join(' -> ') : `request failed: ${p.error}`);
    }

    // ------------------------------------------------------------------ Orion
    rep.phase('Orion: browser launch and authentication');
    const nav = await c.callTool('browser_navigate', { url: config.orion.url }).catch((e: Error) => ({ isError: true, text: e.message, content: [] }));
    const page = parsePage(nav.text);
    if (nav.isError && !page.url) rep.check('Browser launched and navigated to Orion', /ERR_|net::|timeout/i.test(nav.text) ? 'BLOCKED' : 'FAIL', nav.text.split('\n').find((l) => /error/i.test(l)) ?? 'navigation failed');
    else rep.check('Browser launched and navigated to Orion', 'PASS', `${config.headless ? 'headless' : 'visible'} ${config.browser}; first page ${safeLocation(page.url)}`);
    const orionAuth = await awaitApp(c, config.orion, true, config.authWaitMs);
    reportAuth('Orion', orionAuth);
    rep.info('Orion sign-in route (origins)', orionAuth.origins.join(' -> ') || 'none');
    const orionOk = orionAuth.outcome === 'authenticated';

    // ------------------------------------------------------------------ Orion discovery
    rep.phase('Orion: discovery (Claude CLI session)');
    if (orionOk) {
      const st = await state(c);
      const r = await session('orion-discovery', config.orion, discoveryPrompt(config.orion, safeLocation(st.url).replace(config.orion.origin, ''), ''), DISCOVERY_SCHEMA as unknown as Record<string, unknown>, discoverySystemPrompt(config.maxToolCalls), config.maxToolCalls);
      reportDiscovery(config.orion, r);
    } else rep.check('Orion discovery session', 'BLOCKED', 'Orion authentication was not completed');

    // ------------------------------------------------------------------ Compass
    rep.phase('Compass: access with the Orion session');
    let compassOk = false;
    if (orionOk) {
      await c.callTool('browser_navigate', { url: config.compass.url }).catch(() => null);
      const first = await awaitApp(c, config.compass, false, 20_000);
      if (first.outcome === 'authenticated') {
        rep.check('Compass accepted the Orion session (no additional sign-in)', 'PASS', `landing "${first.landingTitle ?? ''}" at ${first.landingPath}`);
        reportAuth('Compass', first);
        compassOk = true;
      } else {
        // A separate first-time Compass sign-in is expected behavior unless shared sign-in is a documented
        // requirement; whether that sign-in then succeeds is reported by "Compass authentication" below.
        const detail = first.outcome === 'sign-in-required' ? `Compass requires its own first-time sign-in${first.identityProviderOrigins.length ? ` (${first.identityProviderOrigins.join(', ')})` : ''}` : first.outcome;
        if (SHARED_SIGN_IN_REQUIRED) rep.check('Compass accepted the Orion session (no additional sign-in)', 'FAIL', detail);
        else rep.info('Compass first-time sign-in is separate from Orion', `${detail}; not a failure: no documented requirement says the sign-in must be shared`);
        const second = await awaitApp(c, config.compass, true, config.authWaitMs);
        reportAuth('Compass', second);
        compassOk = second.outcome === 'authenticated';
      }
    } else rep.check('Compass access', 'BLOCKED', 'Orion authentication was not completed');

    rep.phase('Compass: discovery (Claude CLI session)');
    if (compassOk) {
      const st = await state(c);
      const extra = 'Compass handles appointments, members and visits: do not open or change appointment, member, visit or clinical records.';
      const r = await session('compass-discovery', config.compass, discoveryPrompt(config.compass, safeLocation(st.url).replace(config.compass.origin, ''), extra), DISCOVERY_SCHEMA as unknown as Record<string, unknown>, discoverySystemPrompt(config.maxToolCalls), config.maxToolCalls);
      reportDiscovery(config.compass, r);
    } else rep.check('Compass discovery session', 'BLOCKED', 'Compass is not authenticated');

    // ------------------------------------------------------------------ persistence
    rep.phase('Session persistence');
    const record = (key: string, title: string, status: 'PASS' | 'FAIL' | 'BLOCKED' | 'SKIPPED', detail: string): void => {
      persistence[key] = { status, detail };
      rep.check(title, status, detail);
    };
    if (!orionOk) {
      for (const [k, t] of [['crossApp', 'Session survives navigation between Orion and Compass'], ['tab', 'Session survives closing and reopening a tab'], ['relaunch', 'Session survives a browser relaunch (same profile)'], ['newClaudeSession', 'Session available to a new Claude CLI session (same profile)']]) record(k, t, 'BLOCKED', 'no authenticated session to test');
    } else {
      // 1. Orion <-> Compass
      await c.callTool('browser_navigate', { url: config.orion.url }).catch(() => null);
      const back = await awaitApp(c, config.orion, false, 30_000);
      // R.7B.5: an incomplete Compass sign-in means the cross-application session could not be verified
      // (BLOCKED, like every incomplete authentication); losing the Orion session on the way back is a FAIL.
      record('crossApp', 'Session survives navigation between Orion and Compass', back.outcome === 'authenticated' ? (compassOk ? 'PASS' : 'BLOCKED') : 'FAIL',
        `${compassOk ? 'Compass reached' : 'Compass not reached (its authentication was not completed, so this could not be verified)'}; back on Orion: ${back.outcome === 'authenticated' ? 'signed in' : back.outcome}`);
      // 2. Close and reopen a tab
      try {
        await c.callTool('browser_tabs', { action: 'new', url: config.orion.url });
        const tabs = parseTabs((await c.callTool('browser_tabs', { action: 'list' })).text);
        const old = tabs.find((t) => !t.current);
        if (old) await c.callTool('browser_tabs', { action: 'close', index: old.index });
        const inNew = await awaitApp(c, config.orion, false, 30_000);
        record('tab', 'Session survives closing and reopening a tab', inNew.outcome === 'authenticated' ? 'PASS' : 'FAIL', `original tab closed; new tab: ${inNew.outcome === 'authenticated' ? 'signed in without a prompt' : inNew.outcome}`);
      } catch (e) { record('tab', 'Session survives closing and reopening a tab', 'FAIL', (e as Error).message); }
      // 3. Browser relaunch with the same profile
      try {
        const how = await stopServer();
        c = await connect();
        await c.callTool('browser_navigate', { url: config.orion.url }).catch(() => null);
        const re = await awaitApp(c, config.orion, false, 45_000);
        record('relaunch', 'Session survives a browser relaunch (same profile)', re.outcome === 'authenticated' ? 'PASS' : 'FAIL',
          `browser stopped (${how}) and relaunched; ${re.outcome === 'authenticated' ? `signed in without a prompt (${Math.round(re.durationMs / 1000)} s)` : `${re.outcome}${re.identityProviderOrigins.length ? ` at ${re.identityProviderOrigins.join(', ')}` : ''}`}`);
      } catch (e) { record('relaunch', 'Session survives a browser relaunch (same profile)', 'FAIL', (e as Error).message); }
      // 4. A new Claude CLI session on a freshly relaunched browser
      try {
        await stopServer();
        c = await connect();
        const r = await session('relaunch-check', config.orion, relaunchPrompt(config.orion), RELAUNCH_SCHEMA as unknown as Record<string, unknown>, discoverySystemPrompt(8), 8);
        const s = sanitizeDeep(r?.structured, literals) as { authenticated?: boolean; title?: string; urlPath?: string; evidence?: string } | null;
        const verify = await awaitApp(c, config.orion, false, 15_000);
        const agree = Boolean(s?.authenticated) === (verify.outcome === 'authenticated');
        record('newClaudeSession', 'Session available to a new Claude CLI session (same profile)', r?.ok ? (verify.outcome === 'authenticated' && s?.authenticated ? 'PASS' : 'FAIL') : 'BLOCKED',
          r?.ok ? `agent reports ${s?.authenticated ? 'signed in' : 'not signed in'} ("${s?.title ?? ''}"); orchestrator check: ${verify.outcome}${agree ? '' : ' (disagrees with the agent)'}` : (r?.failure ?? 'session failed'));
        discovery.relaunch = { result: s, session: r ? { ok: r.ok, failure: r.failure, toolCalls: r.toolCalls.length, costUsd: r.costUsd } : null };
      } catch (e) { record('newClaudeSession', 'Session available to a new Claude CLI session (same profile)', 'FAIL', (e as Error).message); }
    }
  } catch (e) {
    if ((e as Error).message !== 'stop') { rep.error(`Unexpected failure: ${(e as Error).message}`); exitCode = 2; }
  } finally {
    rep.phase('Cleanup');
    const how = await stopServer().catch(() => 'error');
    rep.info('Browser and Playwright MCP server stopped', how);
    unlock?.();
    // Playwright MCP writes console logs (page text) to its output directory: count and delete them.
    let files = 0;
    try { if (existsSync(mcpOut)) { files = readdirSync(mcpOut, { recursive: true }).filter((f) => statSync(path.join(mcpOut, String(f))).isFile()).length; rmSync(mcpOut, { recursive: true, force: true }); } } catch { /* best effort */ }
    rep.info('Playwright MCP output files', `${files} raw file(s) (console logs) deleted, not retained`);
  }

  const counts = rep.counts();
  const finishedAt = new Date(now()).toISOString();
  if (exitCode === 0 && (counts.FAIL > 0 || counts.BLOCKED > 0)) exitCode = 1;
  rep.phase('Summary');
  rep.info('Result', `PASS ${counts.PASS}, FAIL ${counts.FAIL}, BLOCKED ${counts.BLOCKED}, SKIPPED ${counts.SKIPPED}, INFO ${counts.INFO}; warnings ${rep.warnings.length}, errors ${rep.errors.length}; elapsed ${Math.round(rep.elapsed() / 1000)} s`);
  rep.info('Report', path.relative(config.repoRoot, runDir));

  const discoveryJson = sanitizeDeep({ ...data, finishedAt, checks: rep.checks, counts, authentication: auth, discovery, persistence, sessions: sessions.map((s) => ({ name: s.name, ok: s.ok, failure: s.failure, model: s.model, claudeCodeVersion: s.claudeCodeVersion, playwrightServerStatus: s.playwrightServerStatus, exposedBrowserTools: s.exposedBrowserTools, toolCalls: s.toolCalls, guard: s.guard, costUsd: s.costUsd, turns: s.turns, durationMs: s.durationMs })), warnings: rep.warnings, errors: rep.errors }, literals);
  writeFileSync(path.join(runDir, 'discovery.json'), JSON.stringify(discoveryJson, null, 2));
  const sections = [
    { title: 'Authentication', lines: auth.map((a) => `- ${a.app}: ${a.outcome}; sign-in required: ${a.signInRequired}; manual step: ${a.manualStep}; route: ${a.origins.join(' -> ')}; prompts seen: ${Object.entries(a.features).filter(([, v]) => v).map(([k]) => k).join(', ') || 'none'}; SSO email entered: ${a.ssoEmailEntered}; ${Math.round(a.durationMs / 1000)} s`) },
    { title: 'Session persistence', lines: Object.entries(persistence).map(([k, v]) => `- ${k}: ${v.status} - ${v.detail}`) },
    ...(['orion', 'compass'] as const).map((k) => {
      const d = (discoveryJson as any).discovery?.[k]?.result;
      return { title: `${k === 'orion' ? 'Orion' : 'Compass'} discovery`, lines: d ? [
        `- Landing: ${d.landing?.title} (${d.landing?.urlPath}); ${d.landing?.summary}; patient-level content visible: ${d.landing?.patientLevelContentVisible}`,
        `- Modules: ${(d.modules ?? []).join(', ')}`,
        '- Navigation:', ...(d.navigation ?? []).map((n: any) => `  - ${n.role} "${n.name}" (${n.region}) - ${n.locator}`),
        '- Operations:', ...(d.operations ?? []).map((o: any) => `  - ${o.status} ${o.description} [${o.element}] -> ${o.urlPathAfter}: ${o.observation}`),
        `- Loading indicators: ${(d.loadingIndicators ?? []).join('; ')}`,
        `- Console errors: ${d.consoleErrors?.count} ${(d.consoleErrors?.summaries ?? []).join(' | ')}`,
        `- Network: ${(d.networkObservations ?? []).join('; ')}`,
        `- Locators: ${(d.locatorOpportunities ?? []).join('; ')}`,
        `- Tables and pagination: ${(d.tablesAndPagination ?? []).join('; ')}`,
        `- Dialogs: ${(d.dialogs ?? []).join('; ')}`,
        `- Route changes: ${(d.routeChanges ?? []).join('; ')}`,
        `- Limitations: ${(d.limitations ?? []).join('; ')}`,
        `- Notes: ${(d.notes ?? []).join('; ')}`,
      ] : [] };
    }),
  ];
  writeFileSync(path.join(runDir, 'observations.md'), renderObservations({ runId, startedAt, finishedAt, checks: rep.checks, warnings: rep.warnings, errors: rep.errors, sections }));
  writeFileSync(path.join(runDir, 'console.log'), `${rep.lines.join('\n')}\n`);
  const files = ['discovery.json', 'observations.md', 'console.log', ...(existsSync(path.join(runDir, 'tools.json')) ? ['tools.json'] : [])];
  writeManifest(runDir, files, { runId, kind: 'sm1-browser-check', environment: config.environment, startedAt, finishedAt, exitCode, note: 'Sanitized discovery artifacts. Guard logs and policies of each Claude session are under sessions/.' });
  return { runId, runDir, counts, checks: rep.checks, exitCode };
}
