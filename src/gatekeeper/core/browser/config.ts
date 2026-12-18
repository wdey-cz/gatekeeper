import os from 'node:os';
import path from 'node:path';
import { inspect } from 'node:util';
import { aliasesIn, applyResolution, readConfigSources, resolveSettings, settingLabel, withSetting } from '../../env';
import type { ProjectContext } from '../../projects/context';
import { defaultProjectContext } from '../../projects/registry';
import { EnvironmentError, environmentOf, validateAppUrl, type EnvironmentKey, type EnvironmentPolicy, type SyntheticEnvironment } from './environments';

/** The only .env keys the browser check reads; everything else in the file (the PAT included) is dropped at once. */
export const BROWSER_ENV_KEYS = [
  'SM1_EXECUTION_ENV', 'DEVTEST_ORION', 'DEVTEST_COMPASS', 'QASTAGE_ORION', 'QASTAGE_COMPASS', 'SSO_EMAIL', 'SSO_PASSWORD', 'SSO_AUTO_SIGNIN', 'SM1_BROWSER_HEADLESS', 'SM1_BROWSER_TIMEOUT_MS',
  'SM1_BROWSER_CHANNEL', 'SM1_BROWSER_PROFILE_DIR', 'SM1_BROWSER_AUTH_WAIT_MS', 'SM1_BROWSER_PREFILL_SSO_EMAIL',
  'SM1_BROWSER_MODEL', 'SM1_BROWSER_MAX_BUDGET_USD', 'SM1_BROWSER_SESSION_TIMEOUT_MS', 'SM1_BROWSER_MAX_TOOL_CALLS',
  'SM1_PLAYWRIGHT_MCP_VERSION', 'SM1_CLAUDE_PATH',
] as const;

/**
 * Milestone R.2: the browser settings are resolved through the Gatekeeper alias registry, so their
 * canonical GATEKEEPER_* names work too; aliases with different effective values are a BrowserConfigError
 * before any browser starts. The view still holds only BROWSER_ENV_KEYS, under their legacy names.
 */
export function browserEnvSources(repoRoot = process.cwd(), env: NodeJS.ProcessEnv = process.env, project: ProjectContext = defaultProjectContext()): Record<string, string | undefined> {
  const sources = readConfigSources(repoRoot, env);
  const out: Record<string, string | undefined> = {};
  // Milestone R.4: plus the application URL settings the selected project's profile names (SM1: the four
  // above). The project loader has refused secret-like and reserved names, so no secret is ever read here.
  const projectKeys = project.applications.flatMap((a) => Object.values(a.urlSettings));
  for (const k of [...new Set([...BROWSER_ENV_KEYS, ...projectKeys])]) out[k] = env[k] ?? sources.dotenv[k];
  return applyResolution(out, resolveSettings(sources, aliasesIn('browser')), (message) => new BrowserConfigError(message));
}

/** The only browser channel SM1 uses for discovery and execution. */
export const BROWSER_CHANNEL = 'msedge';

export interface AppTarget {
  /** Application ID of the project (SM1: orion, compass). */
  key: string;
  label: string;
  url: string;
  origin: string;
  host: string;
  /** First path segment that identifies the application, e.g. "/orion". */
  pathPrefix: string;
}

export interface BrowserCheckConfig {
  repoRoot: string;
  environment: EnvironmentKey;
  /** The owner-confirmed synthetic environment record the URLs were validated against. */
  environmentPolicy: SyntheticEnvironment;
  /** Milestone R.4: the project the configuration was built for. */
  project: string;
  /** Milestone R.4: every application of the project, by ID, validated against the trusted policy. */
  apps: Readonly<Record<string, AppTarget>>;
  /** Hosts the browser session may navigate to (the approved application hosts of this environment only). */
  appHosts: string[];
  /** Identity providers allowed for the sign-in flow only (never for the agent). */
  identityProviderHosts: string[];
  ssoEmail: string | null;
  prefillSsoEmail: boolean;
  /**
   * Automated sign-in (policy "Automated sign-in policy", owner decision 2026-12-13): the dedicated test account, only when SSO_AUTO_SIGNIN=true, both
   * SSO_EMAIL and SSO_PASSWORD are set and the environment is one whose supplied data the trusted policy declares synthetic. Otherwise null (off).
   * It is held in an object that never serializes its password; only the trusted sign-in checkpoint reads it.
   */
  autoSignIn: SignInCredentials | null;
  /** Names only (never values) of what keeps automated sign-in from being on; empty when it is on. Execution refuses to start while it is not empty. */
  autoSignInProblems: string[];
  headless: boolean;
  timeoutMs: number;
  authWaitMs: number;
  /** The browser channel (SM1: msedge, mandatory). */
  browser: string;
  /** Channels the project's trusted policy (and profile) permit. */
  permittedChannels: readonly string[];
  profileDir: string;
  mcpVersion: string;
  model: string;
  budgetUsd: number;
  sessionTimeoutMs: number;
  maxToolCalls: number;
  claudePath: string | undefined;
  artifactRoot: string;
}

/**
 * The dedicated automation test account. The password is a private field: it is not enumerable, JSON.stringify and string conversion give a fixed
 * placeholder, and `inspect` is redacted, so logging or serializing a configuration cannot reveal it. `reveal()` is for the trusted sign-in
 * checkpoint (browser/auth.ts) only; nothing else may call it.
 */
export class SignInCredentials {
  readonly #password: string;
  constructor(readonly loginId: string, password: string) { this.#password = password; Object.freeze(this); }
  reveal(): string { return this.#password; }
  toJSON(): { configured: true } { return { configured: true }; }
  toString(): string { return '<sign-in credentials>'; }
  [inspect.custom](): string { return 'SignInCredentials { <redacted> }'; }
}

export class BrowserConfigError extends Error {}

/**
 * Execution has one authentication mode: the trusted checkpoint signs in with the dedicated test account (AGENTS.md, "Automated sign-in policy").
 * There is no manual fallback, so execution starts only when it is configured. The message names the missing settings, never a value.
 */
export function requireAutoSignIn(config: Pick<BrowserCheckConfig, 'autoSignIn' | 'autoSignInProblems'>): SignInCredentials {
  if (config.autoSignIn) return config.autoSignIn;
  throw new BrowserConfigError(`Automated sign-in is required for execution and is not configured: ${config.autoSignInProblems.join('; ') || 'unknown reason'}. Set SSO_AUTO_SIGNIN=true, SSO_EMAIL and SSO_PASSWORD in .env. Nothing was started and no manual sign-in is offered.`);
}

/** Playwright MCP package version used when SM1_PLAYWRIGHT_MCP_VERSION is not set (exact, never "latest"). */
export const DEFAULT_PLAYWRIGHT_MCP_VERSION = '0.0.86';

/**
 * The dedicated browser profile directory of one environment. It lives in the user's private local
 * application data, outside the repository, under the historical sm1-aification root (frozen: changing it
 * would silently create a new, signed-out profile). One profile per environment (separate sign-ins); an
 * explicit SM1_BROWSER_PROFILE_DIR is the Devtest profile and gets an environment suffix for the others.
 * Pure path computation: nothing is created, read or locked here.
 */
export function resolveProfileDir(environmentKey: string, source: Record<string, string | undefined>, localAppData: string | undefined = process.env.LOCALAPPDATA, project: ProjectContext = defaultProjectContext(), channel: string = project.browserChannel): string {
  const localData = localAppData ?? path.join(os.homedir(), '.local', 'share');
  const override = source.SM1_BROWSER_PROFILE_DIR?.trim();
  const projectsRoot = path.resolve(localData, 'gatekeeper', 'projects');
  const legacy = project.policy.legacy;
  if (!legacy) {
    // Milestone R.4: every other project has its own profile root; an override could make two projects
    // share authentication state, so it is refused.
    if (override) throw invalid(source, 'SM1_BROWSER_PROFILE_DIR', (name) => `${name} applies only to the SM1 project; project ${project.id} always uses its own isolated browser profile.`);
    return path.join(projectsRoot, project.id, 'playwright-profiles', `${environmentKey}-${channel}`);
  }
  const dir = path.resolve(override ? (environmentKey === 'devtest' ? override : `${override}-${environmentKey}`) : path.join(localData, ...legacy.profileRoot, `${environmentKey}-${channel}`));
  const rel = path.relative(projectsRoot, dir);
  if (override && (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel)))) throw invalid(source, 'SM1_BROWSER_PROFILE_DIR', (name) => `${name} must not point inside another project's profile root.`);
  return dir;
}

/** A validation error that names the variable the user set (canonical or legacy) and tags the setting. */
/** Shared with the SM1 browser-check loader (src/projects/sm1/browser-check/config.ts). */
export const invalid = (source: object, key: string, message: (name: string) => string) => withSetting(new BrowserConfigError(message(settingLabel(source, key))), key);

function num(source: Record<string, string | undefined>, key: string, dflt: number, min: number, max: number): number {
  const raw = source[key];
  if (raw === undefined || raw.trim() === '') return dflt;
  const n = Number(raw.trim());
  if (!Number.isFinite(n) || n < min || n > max) throw invalid(source, key, (name) => `${name} must be a number between ${min} and ${max}.`);
  return n;
}

/** The budget cap of one browser session (GATEKEEPER_BROWSER_MAX_BUDGET_USD); the Planner and Generator agents get it per batch. */
export function browserBudgetUsd(source: Record<string, string | undefined>): number {
  return num(source, 'SM1_BROWSER_MAX_BUDGET_USD', 1.5, 0.1, 10);
}

function bool(source: Record<string, string | undefined>, key: string, dflt: boolean): boolean {
  const v = source[key]?.trim().toLowerCase();
  if (v === undefined || v === '') return dflt;
  if (v === 'true' || v === '1') return true;
  if (v === 'false' || v === '0') return false;
  throw invalid(source, key, (name) => `${name} must be true or false.`);
}

/** Exact host and application route validation against the owner-confirmed environment record. */
function target(env: SyntheticEnvironment, key: AppTarget['key'], label: string, name: string, raw: string | undefined): AppTarget {
  try {
    const v = validateAppUrl(env, key, name, raw);
    return { key, label, url: v.url, origin: v.origin, host: v.host, pathPrefix: v.pathPrefix };
  } catch (error) {
    throw new BrowserConfigError((error as Error).message);
  }
}

/**
 * Browser configuration for one approved synthetic environment (Milestone 4B.2 execution). The
 * environment comes from the approved execution plan, never from a setting that could switch it
 * silently; SM1_EXECUTION_ENV only selects the environment of the standalone browser check.
 */
export function loadEnvironmentBrowserConfig(environmentKey: string, source: Record<string, string | undefined> = browserEnvSources(), repoRoot = process.cwd(), policy?: EnvironmentPolicy, project: ProjectContext = defaultProjectContext()): BrowserCheckConfig {
  // Milestone R.4: the environment record comes from the selected project's trusted policy (restricted to
  // the profile's environments); tests may pass their own policy record.
  const envPolicy = policy ?? project.environmentPolicy;
  let env: SyntheticEnvironment;
  try { env = environmentOf(environmentKey, envPolicy, { names: project.policy.unsupportedEnvironments, message: project.policy.unsupportedEnvironmentMessage }); } catch (error) { throw new BrowserConfigError((error as EnvironmentError).message); }
  const prefix = env.key.toUpperCase();
  const apps: Record<string, AppTarget> = {};
  for (const a of project.applications) {
    const setting = a.urlSettings[env.key] ?? `${prefix}_${a.id.toUpperCase().replace(/-/g, '_')}`;
    apps[a.id] = target(env, a.id, a.displayName, setting, source[setting]);
  }
  const email = source.SSO_EMAIL?.trim() || null;
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new BrowserConfigError('SSO_EMAIL is not a valid email address.');
  // Automated sign-in is off unless explicitly enabled; missing credentials or an environment without the synthetic declaration also mean off.
  const password = source.SSO_PASSWORD ?? '';
  let autoSignIn: SignInCredentials | null = null;
  const autoSignInProblems: string[] = [];
  if (!bool(source, 'SSO_AUTO_SIGNIN', false)) autoSignInProblems.push('SSO_AUTO_SIGNIN must be true');
  if (!email) autoSignInProblems.push('SSO_EMAIL (the login ID) is not set');
  if (!password) autoSignInProblems.push('SSO_PASSWORD is not set');
  if (bool(source, 'SSO_AUTO_SIGNIN', false)) {
    // eslint-disable-next-line no-control-regex
    if (password && (password.length > 256 || /[\u0000-\u001f\u007f]/.test(password))) throw new BrowserConfigError('SSO_PASSWORD is not usable (control characters or longer than 256 characters).');
    const dp = project.policy.dataPolicy;
    const declared = (dp.suppliedDataSyntheticEnvironments ?? []).includes(env.key) && dp.syntheticEnvironments.includes(env.key);
    if (!declared) autoSignInProblems.push(`${env.key} is not declared synthetic for supplied data by the project policy`);
    if (email && password && declared) autoSignIn = new SignInCredentials(email, password);
  }
  const version = (source.SM1_PLAYWRIGHT_MCP_VERSION ?? DEFAULT_PLAYWRIGHT_MCP_VERSION).trim();
  if (!/^\d+\.\d+\.\d+(-[A-Za-z0-9.]+)?$/.test(version)) throw invalid(source, 'SM1_PLAYWRIGHT_MCP_VERSION', (name) => `${name} must be an exact version such as 0.0.86 (not "latest").`);
  // Microsoft Edge is mandatory (Milestone 4B.1): the Devtest SSO requires a trusted-device check that
  // Chrome passes only with the Windows Accounts extension, which Playwright-launched Chrome does not load
  // (observed in Milestone 4A). There is no fallback to Chrome or Chromium; another value is an error.
  // Milestone R.4: the permitted channels come from the project's trusted policy (SM1: msedge only) and
  // its profile may restrict them further; a setting can only name a permitted channel.
  const permitted = project.policy.browser.channels.filter((c) => !project.profile.browserChannel || c === project.profile.browserChannel);
  const requested = source.SM1_BROWSER_CHANNEL?.trim().toLowerCase();
  if (requested && !permitted.includes(requested)) throw invalid(source, 'SM1_BROWSER_CHANNEL', (name) => `${name} must be ${permitted.join(' or ')} (${project.policy.browser.channelRequirement}); got "${source.SM1_BROWSER_CHANNEL}". Remove the setting or set it to ${project.browserChannel}.`);
  const browser = requested || project.browserChannel;
  const model = (source.SM1_BROWSER_MODEL ?? 'sonnet').trim();
  if (!/^[A-Za-z0-9._\-\[\]]{1,64}$/.test(model)) throw invalid(source, 'SM1_BROWSER_MODEL', (name) => `${name} has an invalid value.`);
  const profileDir = resolveProfileDir(env.key, source, undefined, project, browser);
  // Discovery artifacts go under the git-ignored artifacts/ directory, next to the SM1 artifacts.
  const artifactRoot = path.join(repoRoot, 'artifacts', 'playwright');
  if (!path.relative(repoRoot, profileDir).startsWith('..') && !path.isAbsolute(path.relative(repoRoot, profileDir))) {
    throw invalid(source, 'SM1_BROWSER_PROFILE_DIR', (name) => `${name} must be outside the repository so authentication state can never be committed.`);
  }
  return {
    repoRoot,
    environment: env.key,
    environmentPolicy: env,
    project: project.id,
    apps,
    appHosts: [...new Set(Object.values(apps).map((a) => a.host))],
    identityProviderHosts: [...env.identityProviderHosts],
    ssoEmail: email,
    prefillSsoEmail: bool(source, 'SM1_BROWSER_PREFILL_SSO_EMAIL', true),
    autoSignIn,
    autoSignInProblems,
    headless: bool(source, 'SM1_BROWSER_HEADLESS', false),
    timeoutMs: num(source, 'SM1_BROWSER_TIMEOUT_MS', 60_000, 5_000, 300_000),
    authWaitMs: num(source, 'SM1_BROWSER_AUTH_WAIT_MS', 300_000, 30_000, 900_000),
    browser,
    permittedChannels: permitted,
    profileDir,
    mcpVersion: version,
    model,
    budgetUsd: browserBudgetUsd(source),
    sessionTimeoutMs: num(source, 'SM1_BROWSER_SESSION_TIMEOUT_MS', 600_000, 60_000, 1_800_000),
    maxToolCalls: num(source, 'SM1_BROWSER_MAX_TOOL_CALLS', 40, 5, 150),
    claudePath: source.SM1_CLAUDE_PATH?.trim() || undefined,
    artifactRoot,
  };
}
