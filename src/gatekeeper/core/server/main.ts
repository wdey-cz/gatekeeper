import { spawn } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { aliasesIn, applyResolution, readConfigSources, resolveSettings, settingLabel } from '../../env';
import { GeneratorAgentRunner } from '../execute/generatorAgent';
import { HealerAgentRunner } from '../execute/healerAgent';
import { PlannerAgentRunner } from '../execute/plannerAgent';
import { createApp } from './app';
import { realProjectRegistry, type ProjectRegistry } from '../../projects/registry';
import type { ProjectContext } from '../../projects/context';
import { frameworkEnvSources, loadConfig, type GatekeeperConfig } from '../config';
import { readRememberedProject } from './workspaceSettings';
import { createSecrets } from './security';
import { PRODUCT_NAME, SOURCE_REPO_ROOT } from '../../identity';

/**
 * Starts the Gatekeeper Workspace (formerly SM1 QA Workspace): one local Express process that serves the
 * API and the built React UI.
 *   gatekeeper workspace / npm run sm1:ui    production build (rebuilt only when ui/ sources changed), strict CSP
 *   npm run sm1:ui:dev                       Vite middleware with hot reload (development only)
 * Binds to 127.0.0.1 only. Stop with Ctrl+C. Importing this module starts nothing.
 */

const HOST = '127.0.0.1';
/** Port used when SM1_UI_PORT is not set. */
export const DEFAULT_UI_PORT = 5174;
/**
 * The repository this file belongs to, resolved from the installation root rather than from this file's
 * own depth. Milestone R.5: using SOURCE_REPO_ROOT removes a marker that broke when the module moved.
 */
export const WORKSPACE_REPO_ROOT = SOURCE_REPO_ROOT;

function newestMtime(dir: string): number {
  let newest = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'e2e') continue;
    const p = path.join(dir, entry.name);
    newest = Math.max(newest, entry.isDirectory() ? newestMtime(p) : statSync(p).mtimeMs);
  }
  return newest;
}

async function buildUiIfStale(uiRoot: string, distDir: string): Promise<void> {
  const index = path.join(distDir, 'index.html');
  if (existsSync(index) && statSync(index).mtimeMs >= newestMtime(uiRoot)) return;
  console.log(`Building the UI (${path.basename(uiRoot)}/ changed since the last build)...`);
  const vite = await import('vite');
  await vite.build({ configFile: path.join(uiRoot, 'vite.config.mts'), root: uiRoot, logLevel: 'warn' });
}

export function parsePort(raw: string | undefined, name = 'SM1_UI_PORT'): number {
  if (raw === undefined || raw === '') return DEFAULT_UI_PORT;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1024 || n > 65535) throw new Error(`${name} must be an integer between 1024 and 65535 (got "${raw}").`);
  return n;
}

/**
 * The Workspace port from GATEKEEPER_UI_PORT or its legacy alias SM1_UI_PORT (Milestone R.2): process
 * environment first, then the repository .env. Conflicting aliases throw ConfigurationConflictError.
 * Used by startWorkspace and gatekeeper doctor, so both report the same port.
 */
export function resolveUiPort(repoRoot: string, env: NodeJS.ProcessEnv = process.env): number {
  const view = applyResolution<Record<string, string | undefined>>({}, resolveSettings(readConfigSources(repoRoot, env), aliasesIn('workspace')));
  return parsePort(view.SM1_UI_PORT, settingLabel(view, 'SM1_UI_PORT'));
}

export type UiVariant = 'v1' | 'v2';

/** The built frontend folder of each variant. Both are served by this one server; there is no standalone frontend server. */
export const UI_FOLDERS: Readonly<Record<UiVariant, string>> = Object.freeze({ v1: 'ui', v2: 'ui-v2' });

/**
 * Which frontend the Workspace serves, from GATEKEEPER_UI (legacy alias SM1_UI): unset, empty or `v1` serves `ui/`, `v2` serves
 * `ui-v2/`. Anything else stops startup with a clear message. Selecting a frontend changes nothing else: the same API, session
 * cookie, CSRF, Host and Origin checks and CSP apply to both.
 */
export function resolveUiVariant(repoRoot: string, env: NodeJS.ProcessEnv = process.env): UiVariant {
  const view = applyResolution<Record<string, string | undefined>>({}, resolveSettings(readConfigSources(repoRoot, env), aliasesIn('workspace')));
  const raw = view.SM1_UI;
  if (raw === undefined || raw === '') return 'v1';
  if (raw === 'v1' || raw === 'v2') return raw;
  throw new Error(`${settingLabel(view, 'SM1_UI')} must be v1 or v2 (got "${raw.slice(0, 20)}").`);
}

/**
 * Whether Save Plan launches the standalone Planner agent, from GATEKEEPER_PLANNER_AGENT (legacy alias SM1_PLANNER_AGENT): unset, empty or
 * `off` keeps the gateway-fronted planner, `on` enables the agent. Anything else stops startup. The setting grants no permission by itself:
 * the agent's own technical guards (hooks, generated seed, tool profile) apply whenever it runs.
 */
export function resolvePlannerAgent(repoRoot: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const view = applyResolution<Record<string, string | undefined>>({}, resolveSettings(readConfigSources(repoRoot, env), aliasesIn('workspace')));
  const raw = view.SM1_PLANNER_AGENT;
  if (raw === undefined || raw === '' || raw === 'off') return false;
  if (raw === 'on') return true;
  throw new Error(`${settingLabel(view, 'SM1_PLANNER_AGENT')} must be on or off (got "${raw.slice(0, 20)}").`);
}

/** Same switch for the Generator agent (`GATEKEEPER_GENERATOR_AGENT`, legacy `SM1_GENERATOR_AGENT`): on or off (default); anything else stops startup. */
export function resolveGeneratorAgent(repoRoot: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const view = applyResolution<Record<string, string | undefined>>({}, resolveSettings(readConfigSources(repoRoot, env), aliasesIn('workspace')));
  const raw = view.SM1_GENERATOR_AGENT;
  if (raw === undefined || raw === '' || raw === 'off') return false;
  if (raw === 'on') return true;
  throw new Error(`${settingLabel(view, 'SM1_GENERATOR_AGENT')} must be on or off (got "${raw.slice(0, 20)}").`);
}

/** Same switch for the Healer agent (`GATEKEEPER_HEALER_AGENT`, legacy `SM1_HEALER_AGENT`): on or off (default); anything else stops startup. */
export function resolveHealerAgent(repoRoot: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const view = applyResolution<Record<string, string | undefined>>({}, resolveSettings(readConfigSources(repoRoot, env), aliasesIn('workspace')));
  const raw = view.SM1_HEALER_AGENT;
  if (raw === undefined || raw === '' || raw === 'off') return false;
  if (raw === 'on') return true;
  throw new Error(`${settingLabel(view, 'SM1_HEALER_AGENT')} must be on or off (got "${raw.slice(0, 20)}").`);
}

/** The shared switch for the Planner and Generator agents' coordinate tools (`GATEKEEPER_PLAYWRIGHT_VISION`, legacy `SM1_PLAYWRIGHT_VISION`): on or off (default); anything else stops startup. */
export function resolvePlaywrightVision(repoRoot: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const view = applyResolution<Record<string, string | undefined>>({}, resolveSettings(readConfigSources(repoRoot, env), aliasesIn('workspace')));
  const raw = view.SM1_PLAYWRIGHT_VISION;
  if (raw === undefined || raw === '' || raw === 'off') return false;
  if (raw === 'on') return true;
  throw new Error(`${settingLabel(view, 'SM1_PLAYWRIGHT_VISION')} must be on or off (got "${raw.slice(0, 20)}").`);
}

function listen(server: http.Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException) => { server.off('listening', onListening); reject(error); };
    const onListening = () => { server.off('error', onError); resolve((server.address() as AddressInfo).port); };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, HOST);
  });
}

export interface WorkspaceOptions {
  /** Defaults to this file's repository. */
  repoRoot?: string;
  dev?: boolean;
  /** Opens the one-time sign-in link in the default browser once the server listens (Windows; the Gatekeeper Launcher uses it). */
  open?: boolean;
  /** Milestone R.4: the selected project (default: the registry's default project, SM1). */
  project?: import('../../projects/context').ProjectContext;
}

/**
 * Opens a URL in the default browser on Windows (rundll32's URL handler, no shell, so nothing in the URL is interpreted). Returns
 * false elsewhere or when it cannot be started; the link is printed on the console either way.
 */
export function openInBrowser(url: string, platform: NodeJS.Platform = process.platform, run: typeof spawn = spawn): boolean {
  if (platform !== 'win32' || !/^http:\/\/127\.0\.0\.1:\d{2,5}\/auth\?token=[A-Za-z0-9_-]+$/.test(url)) return false;
  try {
    const child = run('rundll32.exe', ['url.dll,FileProtocolHandler', url], { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', () => { /* the printed link still works */ });
    child.unref();
    return true;
  } catch { return false; }
}

/**
 * P.2: the project a Workspace starts with, which also answers requests that name no project for the life of the process:
 * 1. an explicit `--project` (an invalid one has already stopped the command);
 * 2. the project last selected in the header (remembered in pipeline_artifacts/workspace-settings.json), when it is still registered and its
 *    configuration loads;
 * 3. the registry's default project, SM1.
 * A remembered project that is no longer registered or cannot be loaded never stops the Workspace: it starts with the default project and
 * says why; the remembered project stays in the header's selector, which shows why it is unavailable.
 */
export function chooseStartupProject(o: { explicit?: ProjectContext; remembered: string | null; registry: ProjectRegistry; load: (p: ProjectContext) => GatekeeperConfig }): { project: ProjectContext; config?: GatekeeperConfig; notice: string | null } {
  if (o.explicit) return { project: o.explicit, notice: null };
  const fallback = o.registry.defaultContext();
  if (!o.remembered || o.remembered === fallback.id) return { project: fallback, notice: null };
  const remembered = o.registry.list().find((p) => p.id === o.remembered);
  if (!remembered) return { project: fallback, notice: `The remembered project "${o.remembered.slice(0, 40)}" is not registered; starting with ${fallback.displayName}.` };
  try { return { project: remembered, config: o.load(remembered), notice: null }; } catch (error) {
    return { project: fallback, notice: `The remembered project ${remembered.displayName} is not available (${error instanceof Error ? error.message : String(error)}); starting with ${fallback.displayName}.` };
  }
}

/**
 * Starts the server and installs the Ctrl+C handling. The returned promise settles only if starting
 * fails; a running server ends the process through its shutdown handler, exactly as npm run sm1:ui does.
 */
export async function startWorkspace(opts: WorkspaceOptions = {}): Promise<never> {
  const repoRoot = opts.repoRoot ?? WORKSPACE_REPO_ROOT;
  const uiVariant = resolveUiVariant(repoRoot);
  const uiRoot = path.join(repoRoot, UI_FOLDERS[uiVariant]);
  const distDir = path.join(uiRoot, 'dist');
  const dev = Boolean(opts.dev);
  const plannerAgent = resolvePlannerAgent(repoRoot);
  const generatorAgent = resolveGeneratorAgent(repoRoot);
  const healerAgent = resolveHealerAgent(repoRoot);
  const vision = resolvePlaywrightVision(repoRoot);
  // Environment first, then .env (only the port setting is used here).
  const firstPort = resolveUiPort(repoRoot);
  const secrets = createSecrets();
  let port = firstPort;
  const allowedHosts = () => [`${HOST}:${port}`, `localhost:${port}`];

  if (!dev) await buildUiIfStale(uiRoot, distDir);
  // Every other registered Gatekeeper project is served too (P.1); the starting project answers requests that name none.
  const registry = realProjectRegistry();
  const start = chooseStartupProject({ explicit: opts.project, remembered: readRememberedProject(repoRoot), registry, load: (p) => loadConfig(frameworkEnvSources(repoRoot), repoRoot, p) });
  if (start.notice) console.warn(start.notice);
  const otherProjects = registry.list().filter((p) => p.id !== start.project.id).map((project) => ({ project }));
  const { app, jobs, config } = createApp({ repoRoot, secrets, allowedHosts, dev, staticDir: dev ? undefined : distDir, project: start.project, projectOrder: registry.ids(), ...(start.config ? { config: start.config } : {}), ...(otherProjects.length ? { projects: otherProjects } : {}), ...(plannerAgent ? { plannerAgent: new PlannerAgentRunner({ vision }) } : {}), ...(generatorAgent ? { generatorAgent: new GeneratorAgentRunner({ vision }) } : {}), ...(healerAgent ? { healerAgent: new HealerAgentRunner({ vision }) } : {}) });
  if (plannerAgent) console.log('Save Plan uses the standalone Planner agent (GATEKEEPER_PLANNER_AGENT=on).');
  if (generatorAgent) console.log('Generate uses the standalone Generator agent (GATEKEEPER_GENERATOR_AGENT=on).');
  if (healerAgent) console.log('Execute offers Heal and run again with the standalone Healer agent (GATEKEEPER_HEALER_AGENT=on).');
  if (vision && (plannerAgent || generatorAgent || healerAgent)) console.log('The agents may use the bounded coordinate tools (GATEKEEPER_PLAYWRIGHT_VISION=on).');
  const server = http.createServer(app);

  if (dev) {
    const vite = await import('vite');
    const devServer = await vite.createServer({
      configFile: path.join(uiRoot, 'vite.config.mts'), root: uiRoot, appType: 'spa',
      server: { middlewareMode: true, hmr: { server } },
    });
    app.use(devServer.middlewares);
    server.on('close', () => { void devServer.close(); });
  }

  for (let attempt = 0; ; attempt += 1) {
    try { port = await listen(server, firstPort + attempt); break; } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EADDRINUSE' && attempt < 10 && firstPort + attempt < 65535) { console.warn(`Port ${firstPort + attempt} is in use; trying ${firstPort + attempt + 1}.`); continue; }
      if (code === 'EADDRINUSE') throw new Error(`Ports ${firstPort}-${firstPort + attempt} are all in use. Set SM1_UI_PORT to a free port.`);
      throw error;
    }
  }

  console.log('');
  console.log(`${PRODUCT_NAME} Workspace${dev ? ' (development mode)' : ''} is running on http://${HOST}:${port}/  (project ${config.project.displayName})`);
  console.log('Open this one-time sign-in link in your browser (it sets a local session cookie; do not share it):');
  const signIn = `http://${HOST}:${port}/auth?token=${secrets.token}`;
  console.log(`  ${signIn}`);
  if (opts.open) console.log(openInBrowser(signIn) ? 'Opening it in your default browser...' : 'It could not be opened automatically; copy it into your browser.');
  console.log('Press Ctrl+C to stop. Running Claude jobs are cancelled; a running publication stops before its next write phase.');

  let stopping = false;
  const shutdown = async () => {
    if (stopping) { console.log('Forced exit.'); process.exit(130); }
    stopping = true;
    console.log('\nStopping (press Ctrl+C again to force)...');
    // Every project's queued and running jobs (one shared queue), each cancelled within its own project.
    for (const job of jobs.activeJobs()) jobs.cancel(job.jobId, job.projectId);
    const idle = await jobs.idle(120_000);
    if (!idle) console.warn('Jobs did not stop within 2 minutes; exiting anyway. Check the publication results and registry before retrying.');
    server.close(() => process.exit(0));
    server.closeAllConnections();
  };
  process.on('SIGINT', () => { void shutdown(); });
  process.on('SIGTERM', () => { void shutdown(); });
  return new Promise<never>(() => { /* runs until shutdown() exits the process */ });
}

/**
 * Direct execution. Milestone R.5: the legacy entry point src/sm1/server/main.ts forwards here, so
 * `npm run sm1:ui` behaves exactly as before. Importing this module runs nothing.
 */
export function main(): void {
  startWorkspace({ dev: process.argv.includes('--dev') }).catch((error: unknown) => {
    console.error(`${PRODUCT_NAME} Workspace failed to start: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}

if (require.main === module) main();
