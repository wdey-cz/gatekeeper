import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { buildChildEnv } from '../runtime/childEnv';

/**
 * Environment of the Playwright MCP server (and the browser it launches): only the playwright-mcp
 * allowlist of runtime/childEnv.ts (Milestone R.4: one subprocess environment builder). Every other
 * variable is dropped, so the ADO PAT, SSO settings and any other secret in the environment or in .env
 * never reach the browser process tree.
 */
export function browserServerEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return buildChildEnv('playwright-mcp', source);
}

/** Query and fragment parameters whose values Playwright MCP replaces with <redacted> in tool responses. */
export const REDACTED_URL_PARAMS = [
  'code', 'state', 'nonce', 'id_token', 'access_token', 'refresh_token', 'session_state', 'client_info', 'login_hint',
  'username', 'email', 'token', 'SAMLRequest', 'SAMLResponse', 'RelayState', 'sso_nonce', 'ticket',
];

export interface BrowserServerOptions {
  version: string;
  browser: string;
  /** Channels the project's trusted policy permits (default: SM1, msedge only). */
  permittedChannels?: readonly string[];
  profileDir: string;
  /**
   * Attach to a browser the trusted orchestrator already started (its loopback debugging address, `http://127.0.0.1:<port>`) instead of launching one.
   * Then no profile folder is passed to the server and the browser is never closed by it. Used so sign-in and the tests share one browser.
   */
  cdpEndpoint?: string;
  /**
   * Only with `cdpEndpoint`: every client that connects gets its own fresh browser context, disposed with the client. The context is owned by the
   * client, so a test runner that attaches to the same browser only borrows it and cannot destroy it.
   */
  isolated?: boolean;
  outputDir: string;
  headless: boolean;
  navigationTimeoutMs: number;
  actionTimeoutMs: number;
  /** Extra Playwright MCP capabilities. Story runs ask for 'vision' only, for the gateway's own text-selection tool; no session sees these tools. */
  capabilities?: readonly 'vision'[];
  /** Spawn override for tests: [command, ...prefixArgs]. */
  command?: { executable: string; prefixArgs: string[] };
  env?: NodeJS.ProcessEnv;
}

/**
 * Automated sign-in (AGENTS.md, "Automated sign-in policy"): keeps Edge from offering to save the automation account's password into
 * the persistent profile. Sets exactly two Chromium preferences in `<profile>/Default/Preferences` and nothing else (cookies and the
 * authenticated session are untouched): `credentials_enable_service` and `profile.password_manager_enabled` become false. Called before
 * the browser starts (the profile lock is held), because a running browser rewrites the file. A missing file is created with only these
 * keys; an unreadable or non-object file is left alone and reported, never overwritten. Whether Edge honours these keys in the installed
 * version has NOT been verified live.
 */
export function disablePasswordSaving(profileDir: string): 'set' | 'already-set' | 'unreadable' {
  const dir = path.join(profileDir, 'Default');
  const file = path.join(dir, 'Preferences');
  let prefs: Record<string, unknown> = {};
  if (existsSync(file)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return 'unreadable';
      prefs = parsed as Record<string, unknown>;
    } catch { return 'unreadable'; }
  }
  const profile = typeof prefs.profile === 'object' && prefs.profile !== null && !Array.isArray(prefs.profile) ? prefs.profile as Record<string, unknown> : null;
  if (prefs.profile !== undefined && !profile) return 'unreadable';
  if (prefs.credentials_enable_service === false && profile?.password_manager_enabled === false) return 'already-set';
  prefs.credentials_enable_service = false;
  prefs.profile = { ...(profile ?? {}), password_manager_enabled: false };
  mkdirSync(dir, { recursive: true });
  const tmp = `${file}.gatekeeper-tmp`;
  writeFileSync(tmp, JSON.stringify(prefs));
  renameSync(tmp, file);
  return 'set';
}

export function playwrightMcpArgs(opts: BrowserServerOptions, port: number): string[] {
  if (!/^\d+\.\d+\.\d+(-[A-Za-z0-9.]+)?$/.test(opts.version)) throw new Error(`SM1_PLAYWRIGHT_MCP_VERSION must be an exact version (got "${opts.version}").`);
  // SM1: Microsoft Edge only (Milestone 4B.1); never a silent fallback to another browser. Other projects:
  // only a channel their trusted policy permits (Milestone R.4).
  const permitted = opts.permittedChannels ?? ['msedge'];
  if (!permitted.includes(opts.browser)) throw new Error(opts.permittedChannels ? `Unsupported browser "${opts.browser}": the project policy permits ${permitted.join(', ')} only.` : `Unsupported browser "${opts.browser}": SM1 uses Microsoft Edge (msedge) only.`);
  const cdpEndpoint = opts.cdpEndpoint;
  if (opts.isolated && cdpEndpoint === undefined) throw new Error('An isolated browser context needs the run browser (a loopback debugging address).');
  if (cdpEndpoint !== undefined && !/^http:\/\/127\.0\.0\.1:\d{2,5}$/.test(cdpEndpoint)) throw new Error('The browser debugging address must be a local loopback address (http://127.0.0.1:<port>).');
  return [
    '--port', String(port),
    '--host', '127.0.0.1',
    '--shared-browser-context',
    ...(cdpEndpoint ? ['--cdp-endpoint', cdpEndpoint, ...(opts.isolated ? ['--isolated'] : [])] : ['--browser', opts.browser, '--user-data-dir', opts.profileDir]),
    '--output-dir', opts.outputDir,
    // Page content reaches a client only when a snapshot is explicitly requested; no images at all.
    '--snapshot-mode', 'none',
    '--image-responses', 'omit',
    '--codegen', 'none',
    '--console-level', 'error',
    '--no-webmcp',
    '--block-service-workers',
    '--redact-url-params', REDACTED_URL_PARAMS.join(','),
    '--timeout-navigation', String(opts.navigationTimeoutMs),
    '--timeout-action', String(opts.actionTimeoutMs),
    '--viewport-size', '1366x768',
    ...(opts.headless ? ['--headless'] : []),
    ...(opts.capabilities?.length ? ['--caps', opts.capabilities.join(',')] : []),
  ];
}

/** npm's own npx entry point, run with the current Node binary so no .cmd shim or shell is involved. */
export function resolveNpx(execPath = process.execPath): { executable: string; prefixArgs: string[] } {
  const candidates = [
    path.join(path.dirname(execPath), 'node_modules', 'npm', 'bin', 'npx-cli.js'),
    path.join(path.dirname(execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npx-cli.js'),
  ];
  const cli = candidates.find((c) => existsSync(c));
  if (!cli) throw new Error('npm (npx-cli.js) was not found next to the Node.js executable.');
  return { executable: execPath, prefixArgs: [cli] };
}

export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolve(port));
    });
  });
}

const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };

/** Exclusive lock so that two browser instances never use the same dedicated profile. */
export function lockProfile(profileDir: string): () => void {
  mkdirSync(path.dirname(profileDir), { recursive: true });
  const lock = `${profileDir}.lock`;
  try {
    writeFileSync(lock, String(process.pid), { flag: 'wx' });
  } catch {
    const pid = Number(readFileSync(lock, 'utf8').trim());
    if (Number.isInteger(pid) && pid > 0 && pid !== process.pid && alive(pid)) {
      throw new Error(`The browser profile is in use by process ${pid}; concurrent browser instances on one profile are not allowed.`);
    }
    writeFileSync(lock, String(process.pid));
  }
  return () => { try { if (readFileSync(lock, 'utf8').trim() === String(process.pid)) rmSync(lock); } catch { /* gone */ } };
}

export function killTree(pid: number | undefined): void {
  if (pid === undefined) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  else { try { process.kill(pid, 'SIGTERM'); } catch { /* exited */ } }
}

const running = new Set<ChildProcess>();

/** Synchronously terminates every server started by this process (Ctrl+C handler). */
export function killAllBrowserServers(): void {
  for (const child of running) killTree(child.pid);
  running.clear();
}

export interface RunningBrowserServer {
  url: string;
  port: number;
  pid: number | undefined;
  /** Recent server stderr, for diagnostics (the server never prints page content there). */
  stderrTail: () => string;
  /** Stops the server: stdin close (clean browser shutdown) first, then the process tree is killed. */
  stop: (graceMs?: number) => Promise<'graceful' | 'killed' | 'already-exited'>;
}

/** Starts Playwright MCP as a local Streamable HTTP server and waits until it accepts MCP sessions. */
export async function startBrowserServer(opts: BrowserServerOptions, readyTimeoutMs = 120_000): Promise<RunningBrowserServer> {
  if (!opts.cdpEndpoint) {
    mkdirSync(opts.profileDir, { recursive: true });
    disablePasswordSaving(opts.profileDir);
  }
  mkdirSync(opts.outputDir, { recursive: true });
  const port = await freePort();
  const cmd = opts.command ?? resolveNpx();
  const args = [...cmd.prefixArgs, ...(opts.command ? [] : ['--yes', `@playwright/mcp@${opts.version}`]), ...playwrightMcpArgs(opts, port)];
  const child: ChildProcess = spawn(cmd.executable, args, {
    cwd: path.dirname(opts.outputDir),
    env: opts.env ?? browserServerEnv(),
    shell: false,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  let exited: string | null = null;
  child.stderr?.setEncoding('utf8').on('data', (c: string) => { stderr = (stderr + c).slice(-4000); });
  child.stdout?.resume();
  running.add(child);
  child.on('exit', (code, signal) => { exited = `exited with ${code ?? signal}`; running.delete(child); });
  child.on('error', (e) => { exited = `failed to start: ${e.message}`; });

  const url = `http://127.0.0.1:${port}/mcp`;
  const deadline = Date.now() + readyTimeoutMs;
  for (;;) {
    if (exited) throw new Error(`Playwright MCP server ${exited}. ${stderr.slice(-500)}`.trim());
    const up = await new Promise<boolean>((resolve) => {
      const s = net.connect(port, '127.0.0.1', () => { s.end(); resolve(true); });
      s.on('error', () => resolve(false));
    });
    if (up) break;
    if (Date.now() > deadline) { killTree(child.pid); throw new Error(`Playwright MCP server did not start listening within ${readyTimeoutMs} ms. ${stderr.slice(-500)}`.trim()); }
    await new Promise((r) => setTimeout(r, 300));
  }
  return {
    url, port, pid: child.pid,
    stderrTail: () => stderr,
    stop: async (graceMs = 3_000) => {
      if (exited) return 'already-exited';
      // Closing stdin is offered first. Observed with 0.0.86 in HTTP mode: the server ignores it and the tree
      // is then terminated; persistent cookies still survived that in a local check, session cookies did not.
      child.stdin?.end();
      const deadline = Date.now() + graceMs;
      while (!exited && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
      if (exited) return 'graceful';
      killTree(child.pid);
      await new Promise((r) => setTimeout(r, 300));
      return 'killed';
    },
  };
}
