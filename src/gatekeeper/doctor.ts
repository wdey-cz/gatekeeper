import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { adoConfigurationSource, loadConfig, frameworkEnvSources } from './core/config';
import { edgeVersion as detectEdgeVersion } from './core/browser/edge';
import { BrowserConfigError, browserEnvSources, DEFAULT_PLAYWRIGHT_MCP_VERSION, loadEnvironmentBrowserConfig, resolveProfileDir } from './core/browser/config';
import { browserName, readKnowledge, type ProjectContext } from './projects/context';
import { defaultProjectContext, realProjectRegistry } from './projects/registry';
import { onboardingStatus } from './projects/onboarding';
import { buildChildEnv } from './core/runtime/childEnv';
import { resolveClaudeExecutable } from './core/runtime/executable';
import { runProcess } from './core/runtime/process';
import { resolveUiPort } from './core/server/main';
import { legacyPlanSettings, legacyPlanWarning, loadAdoConnection, loadAdoProjects, readEnvSources } from '../utils/ado/testManagementConfig';
import { CONFIGURATION_ALIASES, ConfigurationConflictError, presentInternalNames, readConfigSources, resolveSettings, SOURCE_LABEL, unknownGatekeeperNames, type SettingProvenance } from './env';
import { PRODUCT_NAME, productVersion, type ProjectIdentity } from './identity';

/**
 * gatekeeper doctor (Milestone R.1): local, read-only diagnostics. It reports whether things are present
 * and resolvable, never secret values: the PAT, passwords, the SSO e-mail, tokens, cookies and raw Claude
 * authentication output are never printed. It does not start a browser, start an AI session, contact
 * Azure DevOps, navigate an application, install anything, clear locks, create directories, change
 * configuration or look inside browser profiles. The only processes it starts are the Claude CLI with
 * --version and (when supported) "auth status", with credentials removed from their environment.
 *
 * Exit codes: 0 no ERROR (WARNING and NOT CHECKED allowed), 1 at least one ERROR.
 */

export type CheckStatus = 'OK' | 'WARNING' | 'ERROR' | 'NOT CHECKED';
export interface Check { area: string; name: string; status: CheckStatus; detail: string }

export interface ProcessProbe { exitCode: number | null; stdout: string; stderr: string; timedOut: boolean; spawnError: string | null }

export interface DoctorDeps {
  repoRoot: string;
  project: ProjectIdentity;
  /** Milestone R.4: the selected project's context (default: the registry's default project, SM1). */
  projectContext?: import('./projects/context').ProjectContext;
  env?: NodeJS.ProcessEnv;
  io: { out: (text: string) => void; err: (text: string) => void };
  json?: boolean;
  /** Injected by tests. */
  nodeVersion?: string;
  edgeVersion?: () => string | null;
  resolveClaude?: (override: string | undefined, env: NodeJS.ProcessEnv) => string;
  runProbe?: (command: string, args: readonly string[], env: NodeJS.ProcessEnv, cwd: string) => Promise<ProcessProbe>;
  localAppData?: string;
  isAlive?: (pid: number) => boolean;
}

export const DOCTOR_EXIT = { ok: 0, error: 1 } as const;

/** Loader messages quote the offending raw value; doctor never prints configured values. */
export function withoutValues(message: string): string {
  return message.replace(/got "[^"]*"/g, 'got <value not shown>');
}

/** Safe per-setting diagnostics (doctor --json "configuration"): names, sources and statuses only. */
export interface SettingDiagnostic extends SettingProvenance { invalid: boolean }

/** Environment for the Claude CLI probes: the deny-by-default diagnostics profile (Milestone R.3), with no settings, ADO, application, SSO, API-key or other credential variables. */
export function probeEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return buildChildEnv('diagnostics', source);
}

const defaultProbe = async (command: string, args: readonly string[], env: NodeJS.ProcessEnv, cwd: string): Promise<ProcessProbe> => {
  const r = await runProcess({ command, args, cwd, env, stdin: '', timeoutMs: 15_000, maxStdoutBytes: 256 * 1024 });
  return { exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr, timedOut: r.timedOut, spawnError: r.spawnError };
};

const defaultAlive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
};

const isDir = (p: string): boolean => { try { return statSync(p).isDirectory(); } catch { return false; } };

function pkgVersion(repoRoot: string, name: string): string | null {
  try {
    const v = (JSON.parse(readFileSync(path.join(repoRoot, 'node_modules', ...name.split('/'), 'package.json'), 'utf8')) as { version?: unknown }).version;
    return typeof v === 'string' ? v : 'unknown';
  } catch { return null; }
}

/** Interprets `claude auth status --json`: only the loggedIn boolean is read; everything else is discarded. */
export function parseAuthStatus(stdout: string): boolean | null {
  try {
    const parsed = JSON.parse(stdout.trim()) as unknown;
    if (parsed && typeof parsed === 'object' && typeof (parsed as { loggedIn?: unknown }).loggedIn === 'boolean') return (parsed as { loggedIn: boolean }).loggedIn;
  } catch { /* not JSON */ }
  return null;
}

export async function collectChecks(deps: DoctorDeps): Promise<Check[]> {
  const { repoRoot } = deps;
  const env = deps.env ?? process.env;
  const checks: Check[] = [];
  const add = (area: string, name: string, status: CheckStatus, detail: string): void => { checks.push({ area, name, status, detail }); };

  // ---------------------------------------------------------------- product, project, repository
  const version = productVersion(repoRoot);
  add('Product', `${PRODUCT_NAME} version`, version === 'unknown' ? 'WARNING' : 'OK', version);
  add('Product', 'Selected project', 'OK', `${deps.project.id} (${deps.project.displayName}; applications ${deps.project.applications.join(', ')})`);
  add('Product', 'Repository root', 'OK', repoRoot);

  // ---------------------------------------------------------------- project (Milestone R.4; names, IDs and hashes only)
  const project: ProjectContext = deps.projectContext ?? defaultProjectContext();
  projectSection(project, repoRoot, readEnvSources(repoRoot, env), env, add);
  // P.3: every registered product's onboarding state and Azure DevOps configuration source (derived from the real state; names only).
  for (const p of realProjectRegistry().list()) {
    const o = onboardingStatus(p);
    const ado = adoConfigurationSource(p);
    add('Product onboarding', p.displayName, o.items.length ? 'WARNING' : 'OK', `${o.items.length ? o.items.join(' ') : 'complete'} Azure DevOps: ${ado.source === 'shared' ? 'shared' : 'product-specific'} configuration (${ado.settings.join(', ')}).`);
  }

  // ---------------------------------------------------------------- runtime
  const nodeVersion = deps.nodeVersion ?? process.version;
  const major = Number(/^v?(\d+)/.exec(nodeVersion)?.[1] ?? 0);
  add('Runtime', 'Node.js', major >= 20 ? 'OK' : 'ERROR', major >= 20 ? nodeVersion : `${nodeVersion} (Node.js 20 or later is required)`);
  const tsx = pkgVersion(repoRoot, 'tsx');
  add('Runtime', 'TypeScript runtime (tsx)', tsx ? 'OK' : 'ERROR', tsx ? `${tsx} (repository-local)` : 'not installed in node_modules; run npm install in the repository');
  const required = ['dotenv', 'express', 'zod', 'fast-xml-parser'];
  const optional = ['typescript', 'vite', 'react', 'react-dom', '@playwright/test', '@cucumber/cucumber'];
  const missingRequired = required.filter((n) => !pkgVersion(repoRoot, n));
  const missingOptional = optional.filter((n) => !pkgVersion(repoRoot, n));
  add('Runtime', 'Runtime dependencies', missingRequired.length ? 'ERROR' : 'OK', missingRequired.length ? `missing: ${missingRequired.join(', ')} (run npm install)` : `${required.length} present`);
  add('Runtime', 'Build, UI and test dependencies', missingOptional.length ? 'WARNING' : 'OK', missingOptional.length ? `missing: ${missingOptional.join(', ')} (typecheck, Workspace build or tests unavailable)` : `${optional.length} present`);

  // ---------------------------------------------------------------- configuration (presence only)
  const envFile = path.join(repoRoot, '.env');
  add('Configuration', '.env file', existsSync(envFile) ? 'OK' : 'WARNING', existsSync(envFile) ? 'present (contents not shown)' : 'not found; only the process environment is used (see .env.example)');
  const all = readEnvSources(repoRoot, env);
  const set = (k: string): boolean => Boolean(all[k]?.trim());
  // The organization and the enabled project(s): ADO_PROJECTS (a list) or ADO_PROJECT. No test plan is configured.
  const requiredKeys: readonly string[] = ['ADO_ORG', set('ADO_PROJECTS') ? 'ADO_PROJECTS' : 'ADO_PROJECT'];
  const missingTarget = requiredKeys.filter((k) => !set(k));
  add('Configuration', 'Required keys', missingTarget.length ? 'ERROR' : 'OK', missingTarget.length ? `missing: ${missingTarget.join(', ')}` : `${requiredKeys.join(', ')} set`);
  // Settings whose value a loader rejected (legacy names, as tagged by the loaders).
  const invalidSettings = new Set<string>();
  const noteInvalid = (e: unknown): void => { const k = (e as { setting?: unknown }).setting; if (typeof k === 'string') invalidSettings.add(k); };
  let config: ReturnType<typeof loadConfig> | null = null;
  try {
    config = loadConfig(frameworkEnvSources(repoRoot, env), repoRoot, project);
    add('Configuration', 'Framework settings', 'OK', 'valid (GATEKEEPER_* or legacy SM1_* settings, and the ADO target)');
  } catch (e) {
    noteInvalid(e);
    add('Configuration', 'Framework settings', 'ERROR', e instanceof ConfigurationConflictError ? 'configuration conflict (see Configuration resolution)' : withoutValues((e as Error).message));
  }
  const sources = readConfigSources(repoRoot, env);
  const resolution = resolveSettings(sources);
  const prov = (legacy: string): SettingProvenance => resolution.settings.find((x) => x.legacy.includes(legacy))!;
  /** The name that supplied a configured setting (canonical when both are set), or "default". */
  const via = (legacy: string): string => { const p = prov(legacy); return p.status === 'default' ? 'default' : p.status === 'legacy' ? p.suppliedAs[0].name : p.canonical; };

  // ---------------------------------------------------------------- Azure DevOps (no network)
  try {
    const targets = loadAdoProjects(all);
    // The PAT and the write switch do not depend on the project, so the first target stands for them.
    const tm = loadAdoConnection(all, targets[0].project);
    add('Azure DevOps', 'Configuration', 'OK', targets.length > 1 ? `complete (organization and ${targets.length} enabled projects; the test plan is chosen when publishing)` : 'complete (organization and project; the test plan is chosen when publishing)');
    const ignored = legacyPlanSettings(all);
    if (ignored.length) add('Azure DevOps', 'Legacy test plan settings', 'WARNING', legacyPlanWarning(ignored)!);
    add('Azure DevOps', 'Personal access token', tm.pat ? 'OK' : 'WARNING', tm.pat ? 'configured (value not shown)' : 'not configured; publication and gatekeeper ado need ADO_PAT (analysis and generation do not)');
    add('Azure DevOps', 'Writes', tm.allowWrites ? 'WARNING' : 'OK', tm.allowWrites ? 'ADO_ALLOW_WRITES is enabled; every write still needs an approved plan and --apply' : 'disabled (ADO_ALLOW_WRITES is not true)');
  } catch (e) {
    add('Azure DevOps', 'Configuration', 'ERROR', (e as Error).message);
  }
  add('Azure DevOps', 'Connectivity', 'NOT CHECKED', 'doctor never contacts Azure DevOps');

  // ---------------------------------------------------------------- Claude CLI
  const claudeProv = prov('SM1_CLAUDE_PATH');
  const override = config?.claudePath ?? (resolution.values.get(claudeProv.canonical)?.trim() || undefined);
  let claudeExe: string | null = null;
  try {
    claudeExe = (deps.resolveClaude ?? resolveClaudeExecutable)(override, env);
    add('Claude', 'Claude CLI executable', 'OK', `${claudeExe}${override ? ` (${via('SM1_CLAUDE_PATH')})` : ' (resolved from PATH or the native installer folder ~/.local/bin)'}`);
  } catch (e) {
    add('Claude', 'Claude CLI executable', 'ERROR', (e as Error).message);
  }
  const probe = deps.runProbe ?? defaultProbe;
  const childEnv = probeEnv(env);
  if (claudeExe) {
    const v = await probe(claudeExe, ['--version'], childEnv, repoRoot);
    const m = /\d+\.\d+\.\d+[\w.-]*/.exec(v.stdout);
    if (v.spawnError || v.timedOut || v.exitCode !== 0 || !m) add('Claude', 'Claude CLI version', 'ERROR', v.spawnError ? 'the executable could not be started' : v.timedOut ? 'claude --version timed out' : 'claude --version did not report a version');
    else add('Claude', 'Claude CLI version', 'OK', m[0]);
    // Authentication: only when the installed CLI documents "auth status --json"; only loggedIn is read.
    const help = await probe(claudeExe, ['auth', 'status', '--help'], childEnv, repoRoot);
    if (help.exitCode !== 0 || !/--json\b/.test(help.stdout)) add('Claude', 'Claude authentication', 'NOT CHECKED', 'this Claude CLI does not offer "auth status --json"; sessions verify sign-in when they start');
    else {
      const s = await probe(claudeExe, ['auth', 'status', '--json'], childEnv, repoRoot);
      const loggedIn = s.spawnError || s.timedOut ? null : parseAuthStatus(s.stdout);
      if (loggedIn === null) add('Claude', 'Claude authentication', 'NOT CHECKED', 'the authentication status could not be interpreted');
      else add('Claude', 'Claude authentication', loggedIn ? 'OK' : 'WARNING', loggedIn ? 'signed in (account details not shown)' : 'not signed in; sign in to the Claude CLI before running analysis, generation or execution');
    }
  } else add('Claude', 'Claude authentication', 'NOT CHECKED', 'no Claude CLI executable');

  // ---------------------------------------------------------------- browser
  if (project.browserChannel === 'msedge') {
    const edge = (deps.edgeVersion ?? detectEdgeVersion)();
    add('Browser', 'Microsoft Edge', edge ? 'OK' : 'ERROR', edge ? edge : `not found; Microsoft Edge is mandatory for ${project.displayName} browser-check and execution`);
  } else add('Browser', browserName(project.browserChannel), 'NOT CHECKED', 'a Playwright-managed browser; its installation is not checked');
  let bsrc: Record<string, string | undefined> | null = null;
  try { bsrc = browserEnvSources(repoRoot, env, project); } catch {
    add('Browser', 'Browser settings', 'ERROR', 'configuration conflict (see Configuration resolution); application URLs and profiles not checked');
  }
  if (bsrc) {
    const mcpConfigured = bsrc.SM1_PLAYWRIGHT_MCP_VERSION?.trim();
    const mcp = mcpConfigured || DEFAULT_PLAYWRIGHT_MCP_VERSION;
    const mcpValid = /^\d+\.\d+\.\d+(-[A-Za-z0-9.]+)?$/.test(mcp);
    if (!mcpValid) invalidSettings.add('SM1_PLAYWRIGHT_MCP_VERSION');
    add('Browser', 'Playwright MCP version', mcpValid ? 'OK' : 'ERROR', mcpValid ? `@playwright/mcp@${mcp} (${mcpConfigured ? via('SM1_PLAYWRIGHT_MCP_VERSION') : 'default'}); package download not checked` : `${via('SM1_PLAYWRIGHT_MCP_VERSION')} must be an exact version such as 0.0.86`);
    const channel = bsrc.SM1_BROWSER_CHANNEL?.trim().toLowerCase();
    const permitted = project.policy.browser.channels.filter((c) => !project.profile.browserChannel || c === project.profile.browserChannel);
    if (channel && !permitted.includes(channel)) { invalidSettings.add('SM1_BROWSER_CHANNEL'); add('Browser', 'Browser channel', 'ERROR', `${via('SM1_BROWSER_CHANNEL')} must be ${permitted.join(' or ')} or unset`); }
    add('Browser', 'SSO e-mail', 'OK', bsrc.SSO_EMAIL?.trim() ? 'configured (value not shown)' : 'not set (sign-in is completed manually in the browser)');
    const appNames = project.applications.map((a) => a.displayName).join(' and ');
    for (const e of Object.values(project.environmentPolicy)) {
      try {
        loadEnvironmentBrowserConfig(e.key, bsrc, repoRoot, undefined, project);
        add('Browser', `${e.label} application URLs`, 'OK', `${appNames} URLs match the approved hosts${e.liveValidated ? '' : ' (environment not live-validated yet)'}`);
      } catch (error) {
        noteInvalid(error);
        add('Browser', `${e.label} application URLs`, 'WARNING', error instanceof BrowserConfigError ? withoutValues(error.message) : 'could not be read');
      }
      let dir: string;
      try { dir = resolveProfileDir(e.key, bsrc, deps.localAppData ?? process.env.LOCALAPPDATA, project); } catch (error) {
        noteInvalid(error);
        add('Browser', `${e.label} profile`, 'ERROR', error instanceof BrowserConfigError ? withoutValues(error.message) : 'could not be resolved');
        continue;
      }
      add('Browser', `${e.label} profile`, 'OK', `${dir} (${isDir(dir) ? 'exists' : 'not created yet; the first run asks for sign-in'}; contents not inspected)`);
      const lock = `${dir}.lock`;
      if (!existsSync(lock)) add('Browser', `${e.label} profile lock`, 'OK', 'not locked');
      else {
        let pid = NaN;
        try { pid = Number(readFileSync(lock, 'utf8').trim()); } catch { /* unreadable */ }
        const valid = Number.isInteger(pid) && pid > 0;
        if (valid && (deps.isAlive ?? defaultAlive)(pid)) add('Browser', `${e.label} profile lock`, 'WARNING', `in use by running process ${pid}; do not start another browser run on this profile`);
        else add('Browser', `${e.label} profile lock`, 'WARNING', `stale lock${valid ? ` from process ${pid}, which is not running` : ''}; the next run reclaims it automatically (doctor does not remove it)`);
      }
    }
  }

  // ---------------------------------------------------------------- Workspace and artifacts
  try {
    const port = resolveUiPort(repoRoot, env);
    add('Workspace', 'Port', 'OK', `${port} (${via('SM1_UI_PORT')}); loopback only; availability not checked`);
  } catch (e) {
    if (!(e instanceof ConfigurationConflictError)) invalidSettings.add('SM1_UI_PORT');
    add('Workspace', 'Port', 'ERROR', e instanceof ConfigurationConflictError ? 'configuration conflict (see Configuration resolution)' : withoutValues((e as Error).message));
  }
  if (config) {
    const rel = path.relative(repoRoot, config.artifactRoot) || '.';
    add('Artifacts', 'Artifact root', isDir(config.artifactRoot) ? 'OK' : 'WARNING', isDir(config.artifactRoot) ? `${rel} exists` : `${rel} does not exist yet (created by the first run; doctor does not create it)`);
  } else add('Artifacts', 'Artifact root', 'NOT CHECKED', 'configuration is invalid');

  // ---------------------------------------------------------------- configuration resolution (names only)
  const R = 'Configuration resolution';
  for (const p of resolution.settings) {
    const where = p.suppliedAs.map((x) => `${x.name} (${SOURCE_LABEL[x.source]})`).join(' and ');
    const def = CONFIGURATION_ALIASES.find((x) => x.canonical === p.canonical)!.default;
    const redundant = p.deprecated && p.status !== 'default' ? '; this setting is redundant and can be removed' : '';
    if (p.status === 'conflict') add(R, p.canonical, 'ERROR', `conflict: ${where} have different values (values not shown); set only one name`);
    else if (invalidSettings.has(p.legacy[0])) add(R, p.canonical, 'ERROR', `invalid value${p.status === 'default' ? '' : ` from ${where}`} (value not shown)`);
    else if (p.status === 'default') add(R, p.canonical, 'OK', `default (${def})`);
    else if (p.status === 'canonical') add(R, p.canonical, 'OK', `${SOURCE_LABEL[p.suppliedAs[0].source]}; configured (value not shown)${redundant}`);
    else if (p.status === 'legacy') add(R, p.canonical, 'OK', `${SOURCE_LABEL[p.suppliedAs[0].source]}, supplied as ${p.suppliedAs[0].name}; legacy alias accepted (value not shown)${redundant}`);
    else add(R, p.canonical, 'WARNING', `${where} are both set to the same value; accepted, but keep only ${p.canonical}${redundant}`);
  }
  const unknown = unknownGatekeeperNames(sources);
  if (unknown.length) add(R, 'Unrecognized GATEKEEPER_* names', 'WARNING', `${unknown.join(', ')} (ignored; check the spelling)`);
  for (const x of presentInternalNames(sources)) add(R, x.name, 'WARNING', `set in the ${SOURCE_LABEL[x.source]}; internal guard variable, ignored here and never passed to Claude sessions (the trusted runtime sets its own)`);
  DIAGNOSTICS.set(checks, resolution.settings.map((p) => ({ ...p, invalid: invalidSettings.has(p.legacy[0]) })));
  return checks;
}

/** Per-setting diagnostics of a collectChecks result. */
const DIAGNOSTICS = new WeakMap<Check[], SettingDiagnostic[]>();
export function settingDiagnostics(checks: Check[]): SettingDiagnostic[] { return DIAGNOSTICS.get(checks) ?? []; }

export async function runDoctor(deps: DoctorDeps): Promise<number> {
  const checks = await collectChecks(deps);
  const errors = checks.filter((c) => c.status === 'ERROR').length;
  const warnings = checks.filter((c) => c.status === 'WARNING').length;
  const code = errors ? DOCTOR_EXIT.error : DOCTOR_EXIT.ok;
  if (deps.json) {
    deps.io.out(`${JSON.stringify({ product: PRODUCT_NAME, version: productVersion(deps.repoRoot), project: deps.project.id, ok: !errors, exitCode: code, errors, warnings, checks, configuration: settingDiagnostics(checks) }, null, 2)}\n`);
    return code;
  }
  const lines = [`${PRODUCT_NAME} doctor (read-only; nothing is started, contacted, created or changed)`, ''];
  let area = '';
  for (const c of checks) {
    if (c.area !== area) { if (area) lines.push(''); lines.push(c.area); area = c.area; }
    lines.push(`  ${`[${c.status}]`.padEnd(14)}${c.name}: ${c.detail}`);
  }
  lines.push('', `Summary: ${errors} error(s), ${warnings} warning(s), ${checks.filter((c) => c.status === 'NOT CHECKED').length} not checked.`);
  deps.io.out(`${lines.join('\n')}\n`);
  return code;
}

const PROXY_NAMES = ['HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY'];

/**
 * Milestone R.4: the selected project, from the validated registry. Identifiers, names, setting names and
 * hashes only: never a setting value (a proxy URL can embed credentials), never knowledge text.
 */
function projectSection(p: ProjectContext, repoRoot: string, all: Record<string, string | undefined>, env: NodeJS.ProcessEnv, add: (area: string, name: string, status: CheckStatus, detail: string) => void): void {
  const rel = (abs: string) => path.relative(repoRoot, abs).split(path.sep).join('/');
  add('Project', 'Project profile', 'OK', `${rel(path.join(p.profileDir, 'project.json'))} validated (schema 1.0, sha256 ${p.profileSha256.slice(0, 12)})`);
  add('Project', 'Trusted policy', 'OK', `${p.policy.id} version ${p.policy.version}; data policy ${p.policy.dataPolicy.version}; publication identity ${p.policy.publicationIdentity}${p.legacyNamespace ? ' (historical SM1 namespace)' : ''}`);
  add('Project', 'Applications', 'OK', p.applications.map((a) => `${a.id} (${a.displayName})`).join(', '));
  const unsupported = p.policy.unsupportedEnvironments.length ? `; unsupported: ${p.policy.unsupportedEnvironments.join(', ')}` : '';
  add('Project', 'Environments', 'OK', `${p.environments.map((e) => `${e.id} (${e.displayName}; ${e.synthetic ? 'synthetic data' : 'not declared synthetic'}; ${e.liveValidated ? 'live-validated' : 'not live-validated'})`).join(', ')}${unsupported}`);
  const settings = [...new Set(p.applications.flatMap((a) => Object.values(a.urlSettings)))];
  const missing = settings.filter((k) => !all[k]?.trim());
  add('Project', 'Application URL settings', missing.length ? 'WARNING' : 'OK', missing.length ? `${settings.length - missing.length} of ${settings.length} set; not set: ${missing.join(', ')} (values not shown)` : `${settings.join(', ')} set (values not shown)`);
  add('Project', 'Artifact namespace', 'OK', p.legacyNamespace ? `${p.policy.legacy?.artifactRoot} (SM1 root; GATEKEEPER_ARTIFACT_ROOT / SM1_ARTIFACT_ROOT may relocate it)` : `pipeline_artifacts/${p.id} (isolated; no override)`);
  add('Project', 'Browser profile resolution', 'OK', p.legacyNamespace ? `%LOCALAPPDATA%/${p.policy.legacy?.profileRoot.join('/')}/<env>-${p.browserChannel} (historical SM1 root; GATEKEEPER_BROWSER_PROFILE_DIR / SM1_BROWSER_PROFILE_DIR may relocate it)` : `%LOCALAPPDATA%/gatekeeper/projects/${p.id}/playwright-profiles/<env>-${p.browserChannel} (isolated; overrides refused)`);
  add('Project', 'Project browser channel', 'OK', `${p.browserChannel} (${browserName(p.browserChannel)}); permitted by policy: ${p.policy.browser.channels.join(', ')}`);
  add('Project', 'Capabilities', 'OK', p.capabilities.join(', '));
  const files = [...p.knowledge.analysis, ...p.knowledge.execution];
  let changed = 0;
  for (const k of files) { try { readKnowledge(k); } catch { changed += 1; } }
  add('Project', 'Knowledge', changed ? 'ERROR' : 'OK', changed ? `${changed} of ${files.length} knowledge file(s) changed since the project was loaded` : `${files.length} file(s): ${files.map((k) => `${k.path} (sha256 ${k.sha256.slice(0, 12)})`).join(', ')}; context only, never authorization`);
  // The proxy dependency (names only): Claude sessions inherit the proxy settings; the Playwright MCP server
  // (npx) deliberately does not, so its pinned package must already be cached or reachable without a proxy.
  const proxies = PROXY_NAMES.filter((k) => Object.keys(env).some((x) => x.toUpperCase() === k && Boolean(env[x]?.trim())));
  add('Project', 'Network proxy', 'OK', proxies.length
    ? `${proxies.join(', ')} set in the process environment (values not shown: they can contain credentials). Claude sessions inherit them; the Playwright MCP server does not, so @playwright/mcp must be in the npm cache or reachable without a proxy`
    : 'no proxy variable in the process environment');
}
