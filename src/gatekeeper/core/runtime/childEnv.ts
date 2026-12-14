/**
 * Milestone R.3: deny-by-default environments for Claude CLI subprocesses.
 *
 * Earlier milestones copied the parent environment and removed known secrets. That forwarded every
 * other inherited variable (unrelated credentials, URLs, reviewer lists, the parent's own Claude Code
 * session variables) to the model's process. Now each subprocess type receives only the variables on
 * its allowlist, matched by exact name, case-insensitively (Windows names are case-insensitive). No
 * prefix is forwarded as a whole. The orchestrator then adds the few variables it sets itself.
 *
 * Values are never logged, compared or returned in messages; only names appear in errors.
 */

/**
 * Subprocess types. The first four are the Claude tool profiles; diagnostics is doctor's probes;
 * playwright-mcp is the local Playwright MCP server and the browser it launches (Milestone R.4: moved
 * here from browser/mcpServer.ts with its own, unchanged allowlist).
 */
export type ChildEnvProfile = 'ado-read' | 'none' | 'ado-publish' | 'browser' | 'planner-agent' | 'diagnostics' | 'playwright-mcp' | 'playwright-test';

/**
 * Inherited variables every Claude CLI process needs, chosen by inspecting what the CLI, its hook
 * commands (`node <guard>`) and Windows process creation use:
 * - operating system: system folders, command interpreter, executable search (PATH, PATHEXT);
 * - user profile: home and application data folders, where the CLI keeps its sign-in and settings;
 * - temporary folders;
 * - locale and time zone;
 * - Claude CLI configuration: its config folder and the Git Bash location it requires on Windows;
 * - network: proxy and certificate settings, needed to reach the Claude service behind a corporate proxy.
 */
export const BASE_CHILD_VARIABLES: readonly string[] = [
  // operating system and executable resolution
  'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'PATH', 'PATHEXT', 'OS', 'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS',
  'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432', 'PROGRAMDATA', 'COMMONPROGRAMFILES', 'COMMONPROGRAMFILES(X86)', 'COMMONPROGRAMW6432', 'ALLUSERSPROFILE',
  // user profile
  'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'HOME', 'APPDATA', 'LOCALAPPDATA', 'USERNAME', 'USER', 'LOGNAME', 'SHELL',
  'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_RUNTIME_DIR',
  // temporary folders
  'TEMP', 'TMP', 'TMPDIR',
  // locale and time zone
  'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ',
  // Claude CLI configuration (sign-in state lives in the config folder; nothing is read from it here)
  'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_GIT_BASH_PATH',
  // proxy and certificates
  'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
];

/**
 * Inherited variables of the Playwright MCP server (npx) and the browser it starts: unchanged from
 * Milestone 4A (browser/mcpServer.ts INHERITED_ENV). It is deliberately separate from the Claude base:
 * it adds the Playwright browser folder, the npm cache and the display, and it has no proxy, certificate
 * or Claude configuration variables. The pinned package must therefore already be in the npm cache, or
 * npx must reach the registry without a proxy setting; doctor reports this dependency (names only: a
 * proxy URL can embed credentials, so its value is never printed).
 */
export const PLAYWRIGHT_MCP_VARIABLES: readonly string[] = [
  'PATH', 'PATHEXT', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP', 'USERPROFILE', 'USERNAME', 'APPDATA',
  'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH', 'HOME', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432', 'PROGRAMDATA',
  'COMMONPROGRAMFILES', 'COMMONPROGRAMFILES(X86)', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS', 'LANG',
  'PLAYWRIGHT_BROWSERS_PATH', 'NPM_CONFIG_CACHE', 'XDG_RUNTIME_DIR', 'DISPLAY',
];

/**
 * Inherited variables of the Playwright test runner (Execute workflow, Stage E5) and the Edge it launches: the same names as the Playwright MCP
 * server, listed separately so the two can change independently. It is not a Claude process and has no Claude, proxy or certificate variables.
 * It never inherits a credential, and it receives test data and application addresses only through `buildPlaywrightTestEnv`.
 */
export const PLAYWRIGHT_TEST_VARIABLES: readonly string[] = [...PLAYWRIGHT_MCP_VARIABLES];

/** Variables only the trusted orchestrator sets (never inherited): connector loading and output limits. */
export const ORCHESTRATOR_VARIABLES: readonly string[] = ['MCP_CONNECTION_NONBLOCKING', 'MAX_MCP_OUTPUT_TOKENS', 'CLAUDE_CODE_MAX_OUTPUT_TOKENS'];

/** Guard handoff variables each profile may receive from its trusted parent (never inherited). */
export const PROFILE_HANDOFF_VARIABLES: Readonly<Record<ChildEnvProfile, readonly string[]>> = {
  'ado-read': [],
  none: [],
  'ado-publish': ['SM1_GUARD_AUTH_FILE', 'SM1_GUARD_AUTH_SHA256'],
  browser: ['SM1_BROWSER_GUARD_POLICY', 'SM1_BROWSER_GUARD_SHA256'],
  'planner-agent': ['GK_PLANNER_GUARD_POLICY', 'GK_PLANNER_GUARD_SHA256'],
  diagnostics: [],
  'playwright-mcp': [],
  'playwright-test': [],
};

/** Inherited allowlist per profile. All profiles talk to the Claude service and need the same base. */
export const CHILD_ENV_ALLOWLIST: Readonly<Record<ChildEnvProfile, readonly string[]>> = {
  'ado-read': BASE_CHILD_VARIABLES,
  none: BASE_CHILD_VARIABLES,
  'ado-publish': BASE_CHILD_VARIABLES,
  browser: BASE_CHILD_VARIABLES,
  'planner-agent': BASE_CHILD_VARIABLES,
  diagnostics: BASE_CHILD_VARIABLES,
  'playwright-mcp': PLAYWRIGHT_MCP_VARIABLES,
  'playwright-test': PLAYWRIGHT_TEST_VARIABLES,
};

/**
 * Names that must never reach a child even if a future allowlist edit adds them by mistake. A second
 * line of defence: API keys (no silent API billing), Azure DevOps credentials, anything ending in a
 * credential word.
 */
const NEVER_FORWARDED = new Set(['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'ADO_PAT', 'AZURE_DEVOPS_EXT_PAT', 'AZURE_DEVOPS_PAT', 'SYSTEM_ACCESSTOKEN']);
const CREDENTIAL_NAME = /(^|_)(PAT|TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|ACCESSTOKEN|CREDENTIALS?)$/i;

/** True when a name may never be passed to a Claude process (inherited or set). */
export function isForbiddenChildName(name: string): boolean {
  const upper = name.toUpperCase();
  return NEVER_FORWARDED.has(upper) || CREDENTIAL_NAME.test(upper);
}

export class ChildEnvError extends Error {}

/**
 * The environment for one subprocess: only allowlisted inherited names (original spelling kept), then
 * the orchestrator's own variables and the profile's guard handoff variables. A handoff name that does
 * not belong to the profile, or any credential-like name, is refused (the message names it, never its value).
 */
export function buildChildEnv(profile: ChildEnvProfile, inherited: NodeJS.ProcessEnv, set: Record<string, string> = {}, handoff: Record<string, string> = {}): NodeJS.ProcessEnv {
  const allowed = new Set(CHILD_ENV_ALLOWLIST[profile]);
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(inherited)) {
    if (v === undefined) continue;
    const upper = k.toUpperCase();
    if (allowed.has(upper) && !isForbiddenChildName(upper) && !Object.keys(env).some((x) => x.toUpperCase() === upper)) env[k] = v;
  }
  for (const [k, v] of Object.entries(set)) {
    if (profile === 'playwright-mcp' || profile === 'playwright-test' || !ORCHESTRATOR_VARIABLES.includes(k.toUpperCase())) throw new ChildEnvError(`Refusing to set ${k} for a Claude session: not an orchestrator variable.`);
    env[k] = v;
  }
  const permitted = PROFILE_HANDOFF_VARIABLES[profile];
  for (const [k, v] of Object.entries(handoff)) {
    if (isForbiddenChildName(k)) throw new ChildEnvError(`Refusing to pass ${k} to a Claude session.`);
    if (!permitted.includes(k)) throw new ChildEnvError(`Refusing to pass ${k} to a Claude session with the ${profile} profile: it is not this profile's guard handoff variable.`);
    env[k] = v;
  }
  return env;
}

/** Test data (`GK_TESTDATA_<NAME>`) and application address (`GK_URL_<APP>`) variable names, and the fixed control names, of a Playwright test run. */
const TEST_DATA_NAME = /^GK_TESTDATA_[A-Z0-9_]{1,60}$/;
const TEST_URL_NAME = /^GK_URL_[A-Z0-9_]{1,60}$/;
export const PLAYWRIGHT_TEST_CONTROL_VARIABLES: readonly string[] = ['GK_PROFILE_DIR', 'GK_ALLOWED_HOSTS', 'GK_BLOCKED_TESTS', 'GK_REPORT_FILE', 'GK_CDP_ENDPOINT'];

/**
 * The environment of the Playwright test runner: the allowlisted inherited names, then exactly three kinds of variable the trusted run service
 * sets: test data values, application addresses and the fixed control variables. Test data names may end in a credential word (a login password
 * is legitimate synthetic test data a person supplied), so for those names, and only for names that match the exact `GK_TESTDATA_` pattern, the
 * credential-name rule does not apply. Every other name is refused, and a message names the variable, never a value.
 */
export function buildPlaywrightTestEnv(inherited: NodeJS.ProcessEnv, set: { data?: Record<string, string>; urls?: Record<string, string>; control?: Record<string, string> }): NodeJS.ProcessEnv {
  const env = buildChildEnv('playwright-test', inherited);
  const put = (group: Record<string, string> | undefined, ok: (name: string) => boolean, kind: string): void => {
    for (const [k, v] of Object.entries(group ?? {})) {
      if (!ok(k)) throw new ChildEnvError(`Refusing to pass ${k} to the Playwright test runner: it is not a ${kind} variable.`);
      env[k] = v;
    }
  };
  put(set.data, (n) => TEST_DATA_NAME.test(n), 'test data');
  put(set.urls, (n) => TEST_URL_NAME.test(n), 'application address');
  put(set.control, (n) => PLAYWRIGHT_TEST_CONTROL_VARIABLES.includes(n), 'control');
  // The debugging address of the run's own browser is the only browser handle a test gets: loopback only, never a credential.
  if (env.GK_CDP_ENDPOINT !== undefined && !/^http:\/\/127\.0\.0\.1:\d{2,5}$/.test(env.GK_CDP_ENDPOINT)) throw new ChildEnvError('Refusing to pass GK_CDP_ENDPOINT to the Playwright test runner: it must be a local loopback address.');
  return env;
}

/** Names (never values) of inherited variables a profile drops; for diagnostics and tests. */
export function droppedNames(profile: ChildEnvProfile, inherited: NodeJS.ProcessEnv): string[] {
  const kept = new Set(Object.keys(buildChildEnv(profile, inherited)));
  return Object.keys(inherited).filter((k) => inherited[k] !== undefined && !kept.has(k)).sort();
}
