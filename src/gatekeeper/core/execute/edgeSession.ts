import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { disablePasswordSaving, killTree } from '../browser/mcpServer';
import { buildChildEnv } from '../runtime/childEnv';

/**
 * The orchestrator-owned Microsoft Edge of ONE test. A run starts an Edge on the environment's dedicated persistent profile with a loopback debugging
 * address for each test and closes it completely afterwards. The trusted sign-in checkpoint attaches to it through Playwright MCP (`--cdp-endpoint`),
 * reuses the session when the profile kept it and otherwise signs in; the test's runner then attaches to the same browser and uses the signed-in tab.
 * Credentials stay with the checkpoint; this module never sees them and a runner is only given the debugging address.
 *
 * Closing: `stop()` first asks the browser to close itself over its debugging address (`Browser.close`), so it can write its profile, and waits for the
 * process to exit. Only when it does not exit within `closeGraceMs` is the process tree killed. A killed browser can lose the cookies it had not yet
 * written, so the kill is a time-out fallback, never the normal path. Whether a given Edge keeps the sign-in across a close is not decided here.
 *
 * The debugging address is bound to 127.0.0.1 on an ephemeral port and is valid only while the test lasts. A browser that is already running on the
 * profile is never adopted or killed: the new Edge would hand over to it and exit, which is reported as a start failure.
 */

export interface EdgeSession {
  /** `http://127.0.0.1:<port>`: the browser's debugging address, local only. */
  readonly endpoint: string;
  readonly pid: number;
  /** True once the browser process has ended. */
  exited(): boolean;
  /**
   * Closes the browser completely and returns how it ended: `graceful` (it closed itself and exited), `killed` (the grace period passed and the process
   * tree was killed) or `already-exited`. Safe to call more than once.
   */
  stop(): Promise<'graceful' | 'killed' | 'already-exited'>;
}

export interface EdgeSessionOptions {
  profileDir: string;
  headless: boolean;
  /** Overrides the discovered Edge executable (tests). */
  executable?: string;
  /** Extra leading arguments for the executable (tests that run a script as the "browser"). */
  prefixArgs?: string[];
  readyTimeoutMs?: number;
  /** How long a graceful close may take before the process tree is killed (default 15 s). */
  closeGraceMs?: number;
  /** Asks the browser to close itself (default: `Browser.close` over its loopback debugging socket). A seam for tests. */
  closeBrowser?: (endpoint: string) => Promise<void>;
  /** Ends the process tree (default: the shared `killTree`). A seam for tests. */
  kill?: (pid: number | undefined) => void;
  env?: NodeJS.ProcessEnv;
  /** Replaces the check that the debugging address answers (tests). */
  probe?: (endpoint: string) => Promise<boolean>;
}

export class EdgeSessionError extends Error { constructor(message: string) { super(message); this.name = 'EdgeSessionError'; } }

/** The installed Microsoft Edge executable (Windows installation folders), or null. */
export function findEdgeExecutable(env: NodeJS.ProcessEnv = process.env): string | null {
  for (const base of [env['PROGRAMFILES(X86)'], env['PROGRAMFILES'], env.LOCALAPPDATA]) {
    if (!base) continue;
    const exe = path.join(base, 'Microsoft', 'Edge', 'Application', 'msedge.exe');
    if (existsSync(exe)) return exe;
  }
  return null;
}

/** The arguments Edge is started with. The profile is the environment's dedicated one; the debugging address is loopback only. */
export function edgeArgs(profileDir: string, headless: boolean): string[] {
  return [
    '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1',
    `--user-data-dir=${profileDir}`,
    '--no-first-run', '--no-default-browser-check', '--window-size=1280,720',
    ...(headless ? ['--headless=new'] : []),
    'about:blank',
  ];
}

const live = new Set<ChildProcess>();
let hooked = false;
function hookExit(): void {
  if (hooked) return;
  hooked = true;
  process.on('exit', () => { for (const c of live) killTree(c.pid); });
}

const defaultProbe = async (endpoint: string): Promise<boolean> => {
  try {
    const r = await fetch(`${endpoint}/json/version`, { signal: AbortSignal.timeout(3000) });
    return r.ok;
  } catch { return false; }
};

/**
 * Asks the browser to close itself over its debugging socket (`Browser.close`). The socket address is read from the browser's own loopback endpoint and
 * must be on the same loopback host and port; nothing else is ever connected to.
 */
export async function closeBrowserOverCdp(endpoint: string): Promise<void> {
  const info = (await (await fetch(`${endpoint}/json/version`, { signal: AbortSignal.timeout(3000) })).json()) as { webSocketDebuggerUrl?: unknown };
  const url = typeof info.webSocketDebuggerUrl === 'string' ? info.webSocketDebuggerUrl : '';
  let ok = false;
  try { const u = new URL(url); ok = u.protocol === 'ws:' && u.host === new URL(endpoint).host; } catch { ok = false; }
  if (!ok) throw new EdgeSessionError('The browser did not offer a loopback debugging socket to close through.');
  await new Promise<void>((resolve) => {
    const socket = new WebSocket(url);
    const done = (): void => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => { try { socket.close(); } catch { /* closing */ } resolve(); }, 5000);
    socket.onopen = () => socket.send(JSON.stringify({ id: 1, method: 'Browser.close' }));
    socket.onmessage = done; socket.onclose = done; socket.onerror = done;
  });
}

/** The port Edge wrote to `DevToolsActivePort` in the profile folder (first line), or null. */
export function readDebugPort(profileDir: string): number | null {
  try {
    const first = readFileSync(path.join(profileDir, 'DevToolsActivePort'), 'utf8').split(/\r?\n/)[0]?.trim() ?? '';
    const port = Number(first);
    return /^\d{2,5}$/.test(first) && port >= 1024 && port <= 65535 ? port : null;
  } catch { return null; }
}

export async function startEdgeSession(opts: EdgeSessionOptions): Promise<EdgeSession> {
  const executable = opts.executable ?? findEdgeExecutable();
  if (!executable) throw new EdgeSessionError('Microsoft Edge was not found; it is mandatory (no fallback browser).');
  mkdirSync(opts.profileDir, { recursive: true });
  disablePasswordSaving(opts.profileDir);
  // A stale address file from an earlier run must never be taken for this browser's.
  rmSync(path.join(opts.profileDir, 'DevToolsActivePort'), { force: true });
  const child = spawn(executable, [...(opts.prefixArgs ?? []), ...edgeArgs(opts.profileDir, opts.headless)], {
    env: opts.env ?? buildChildEnv('playwright-mcp', process.env), shell: false, windowsHide: false, stdio: 'ignore',
  });
  let ended = false;
  child.on('exit', () => { ended = true; live.delete(child); });
  child.on('error', () => { ended = true; live.delete(child); });
  live.add(child);
  hookExit();
  const pid = child.pid;
  const waitForExit = async (ms: number): Promise<void> => {
    const until = Date.now() + ms;
    while (!ended && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
  };
  let address: string | null = null;
  let stopping: Promise<'graceful' | 'killed' | 'already-exited'> | null = null;
  const stop = (): Promise<'graceful' | 'killed' | 'already-exited'> => {
    stopping ??= (async () => {
      let how: 'graceful' | 'killed' | 'already-exited' = 'already-exited';
      if (!ended) {
        how = 'graceful';
        // Only a browser whose debugging address is known can be asked to close itself; one that never opened it is simply ended.
        if (address) { try { await (opts.closeBrowser ?? closeBrowserOverCdp)(address); } catch { /* the grace period decides */ } await waitForExit(opts.closeGraceMs ?? 15_000); }
        if (!ended) { how = 'killed'; (opts.kill ?? killTree)(pid); await waitForExit(5000); }
      }
      rmSync(path.join(opts.profileDir, 'DevToolsActivePort'), { force: true });
      return how;
    })();
    return stopping;
  };
  const deadline = Date.now() + (opts.readyTimeoutMs ?? 30_000);
  let port: number | null = null;
  while (Date.now() < deadline) {
    if (ended) break;
    port = readDebugPort(opts.profileDir);
    if (port) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  if (!port || ended || pid === undefined) {
    await stop();
    throw new EdgeSessionError('Microsoft Edge did not open its local debugging address on the profile. Another Edge may already be using this profile; close it and run again.');
  }
  const endpoint = `http://127.0.0.1:${port}`;
  address = endpoint;
  if (!(await (opts.probe ?? defaultProbe)(endpoint))) {
    await stop();
    throw new EdgeSessionError('Microsoft Edge started, but its local debugging address did not answer.');
  }
  return { endpoint, pid, exited: () => ended, stop };
}
