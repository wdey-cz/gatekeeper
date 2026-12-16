import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { parse } from 'dotenv';

/**
 * Milestone R.2: the one place that maps canonical GATEKEEPER_* configuration names to their legacy SM1_*
 * names, resolves them across the two configuration sources, detects conflicts and records provenance.
 *
 * Scope: this module only decides *which name supplied which raw string*. Typed validation (ranges,
 * booleans, models, paths, environments, Edge) stays in the existing loaders, which keep reading their
 * legacy names from a narrowly scoped view (see applyResolution). It has no knowledge of ADO, Claude,
 * Playwright or the Workspace, never writes process.env and never returns values in its diagnostics.
 *
 * Rules (documented in docs/gatekeeper/R2_IMPLEMENTATION.md):
 * - Same name in both sources: the process environment wins over the repository .env, including an
 *   explicitly empty value (unchanged from the R.1 loaders).
 * - Aliases are compared on their effective values (after the rule above), by exact string equality.
 *   An explicitly empty value counts as configured. Equal values are accepted; different values are a
 *   conflict that names the variables but never their values. Nothing is merged and neither name wins.
 * - Only the names in CONFIGURATION_ALIASES are aliased. Internal handoff, test-only, integration,
 *   project, authentication, Claude-owned, OS and legacy automation variables are never aliased.
 */

/** Which existing loader reads the setting (one resolved view per loader, nothing wider). */
export type ConfigScope = 'framework' | 'browser' | 'workspace';
export type ConfigGroup = 'general' | 'analysis' | 'generation' | 'publication' | 'browser' | 'workspace';
/** Classification of the R.2 brief, section 4. */
export type ConfigCategory = 'framework' | 'integration' | 'project' | 'internal' | 'test' | 'os' | 'legacy-automation' | 'secret';

export interface ConfigurationAlias {
  canonical: string;
  legacy: readonly string[];
  category: ConfigCategory;
  group: ConfigGroup;
  scopes: readonly ConfigScope[];
  /** Changes what may be approved, written, read or exposed, or where state is stored. */
  securityRelevant: boolean;
  /** The setting itself is redundant (it still works); not the legacy name, which stays supported. */
  deprecated: boolean;
  /** Default as documented (never a configured value). */
  default: string;
  purpose: string;
}

const a = (canonical: string, legacy: string, group: ConfigGroup, scopes: readonly ConfigScope[], dflt: string, purpose: string, opts: { security?: boolean; deprecated?: boolean; category?: ConfigCategory } = {}): ConfigurationAlias =>
  Object.freeze({ canonical, legacy: Object.freeze([legacy]), category: opts.category ?? 'framework', group, scopes: Object.freeze([...scopes]), securityRelevant: Boolean(opts.security), deprecated: Boolean(opts.deprecated), default: dflt, purpose });

const F = ['framework'] as const;
const B = ['browser'] as const;

/** The explicit alias registry. Every entry has exactly one legacy name with the same suffix. */
export const CONFIGURATION_ALIASES: readonly ConfigurationAlias[] = Object.freeze([
  // general
  a('GATEKEEPER_MODEL', 'SM1_MODEL', 'general', F, 'opus', 'Model of the analysis and generation sessions'),
  a('GATEKEEPER_TIMEOUT_MS', 'SM1_TIMEOUT_MS', 'general', F, '900000', 'Time limit of one Claude session'),
  a('GATEKEEPER_MAX_BUDGET_USD', 'SM1_MAX_BUDGET_USD', 'general', F, '5', 'Budget cap of one analysis session'),
  a('GATEKEEPER_MAX_MCP_OUTPUT_TOKENS', 'SM1_MAX_MCP_OUTPUT_TOKENS', 'general', F, '100000', 'Largest MCP tool response passed to a session'),
  a('GATEKEEPER_ARTIFACT_ROOT', 'SM1_ARTIFACT_ROOT', 'general', F, 'pipeline_artifacts/sm1', 'Artifact folder; must be inside the repository', { security: true }),
  a('GATEKEEPER_CLAUDE_PATH', 'SM1_CLAUDE_PATH', 'general', ['framework', 'browser'], 'claude on PATH', 'Claude CLI executable', { security: true }),
  a('GATEKEEPER_AUTHORIZED_REVIEWERS', 'SM1_AUTHORIZED_REVIEWERS', 'general', F, 'empty (strict approvals refused)', 'OS user names allowed to approve', { security: true }),
  // analysis
  a('GATEKEEPER_MAX_DEPTH', 'SM1_MAX_DEPTH', 'analysis', F, '2', 'Relationship traversal depth'),
  a('GATEKEEPER_MAX_WORK_ITEMS', 'SM1_MAX_WORK_ITEMS', 'analysis', F, '100', 'Work items fetched per analysis'),
  a('GATEKEEPER_MAX_SEARCH_CANDIDATES', 'SM1_MAX_SEARCH_CANDIDATES', 'analysis', F, '30', 'Wider-search candidates'),
  a('GATEKEEPER_MAX_COMMENT_ITEMS', 'SM1_MAX_COMMENT_ITEMS', 'analysis', F, '10', 'Work items whose comments are read'),
  a('GATEKEEPER_MAX_CANDIDATE_SUITES', 'SM1_MAX_CANDIDATE_SUITES', 'analysis', F, '2', 'Candidate suites for existing coverage'),
  a('GATEKEEPER_MAX_EXISTING_CASES', 'SM1_MAX_EXISTING_CASES', 'analysis', F, '50', 'Existing cases compared for coverage'),
  // generation and review
  a('GATEKEEPER_MAX_TEST_CASES', 'SM1_MAX_TEST_CASES', 'generation', F, '40', 'Generated cases per run'),
  a('GATEKEEPER_MAX_REPAIR_ATTEMPTS', 'SM1_MAX_REPAIR_ATTEMPTS', 'generation', F, '1', 'Repair attempts after invalid generation output'),
  a('GATEKEEPER_GENERATE_MAX_BUDGET_USD', 'SM1_GENERATE_MAX_BUDGET_USD', 'generation', F, '5', 'Budget cap of the generation session'),
  a('GATEKEEPER_REVIEW_MAX_BUDGET_USD', 'SM1_REVIEW_MAX_BUDGET_USD', 'generation', F, '3', 'Budget cap of the review session'),
  a('GATEKEEPER_MAX_OUTPUT_TOKENS', 'SM1_MAX_OUTPUT_TOKENS', 'generation', F, '64000', 'Output token limit of generation sessions'),
  a('GATEKEEPER_MAX_SOURCE_FIELD_CHARS', 'SM1_MAX_SOURCE_FIELD_CHARS', 'generation', F, '20000', 'Characters kept per source field'),
  a('GATEKEEPER_MAX_SOURCE_PACK_CHARS', 'SM1_MAX_SOURCE_PACK_CHARS', 'generation', F, '400000', 'Characters of the whole source pack'),
  a('GATEKEEPER_LARGE_CONTEXT', 'SM1_LARGE_CONTEXT', 'generation', F, 'false', 'For a 1M-token model: reference documents reach analysis, design and review whole (up to 510,000 characters; 600,000 per stage), and execution receives the parts its cases refer to (up to 150,000)'),
  a('GATEKEEPER_ALLOW_TICKET_VALUES', 'SM1_ALLOW_TICKET_VALUES', 'generation', F, 'false', 'Whether execution sessions may receive test data values taken from ADO tickets (data source 3); identifiers are never refused for their length', { security: true }),
  // publication
  a('GATEKEEPER_PUBLISH_MODEL', 'SM1_PUBLISH_MODEL', 'publication', F, 'sonnet', 'Model of the guarded publication session'),
  a('GATEKEEPER_PUBLISH_MAX_BUDGET_USD', 'SM1_PUBLISH_MAX_BUDGET_USD', 'publication', F, '2', 'Budget cap of the publication session'),
  a('GATEKEEPER_PUBLISH_MAX_OPS_PER_SESSION', 'SM1_PUBLISH_MAX_OPS_PER_SESSION', 'publication', F, '10', 'MCP write operations per publication session', { security: true }),
  a('GATEKEEPER_PUBLISH_SAMPLE_CASES', 'SM1_PUBLISH_SAMPLE_CASES', 'publication', F, '25', 'Existing cases sampled for conventions'),
  a('GATEKEEPER_DEFAULT_LINK_TYPE', 'SM1_DEFAULT_LINK_TYPE', 'publication', F, 'related', 'Story link when no convention is observed', { security: true, category: 'project' }),
  // browser
  a('GATEKEEPER_EXECUTION_ENV', 'SM1_EXECUTION_ENV', 'browser', B, 'unset (browser check requires devtest)', 'Environment of the standalone browser check (execution uses the plan)', { security: true, category: 'project' }),
  a('GATEKEEPER_BROWSER_CHANNEL', 'SM1_BROWSER_CHANNEL', 'browser', B, 'msedge (the only accepted value)', 'Browser channel; Microsoft Edge is mandatory', { security: true, deprecated: true }),
  a('GATEKEEPER_BROWSER_HEADLESS', 'SM1_BROWSER_HEADLESS', 'browser', B, 'false', 'Headless browser'),
  a('GATEKEEPER_BROWSER_TIMEOUT_MS', 'SM1_BROWSER_TIMEOUT_MS', 'browser', B, '60000', 'Navigation and action timeout'),
  a('GATEKEEPER_BROWSER_AUTH_WAIT_MS', 'SM1_BROWSER_AUTH_WAIT_MS', 'browser', B, '300000', 'How long the sign-in checkpoint waits'),
  a('GATEKEEPER_BROWSER_PREFILL_SSO_EMAIL', 'SM1_BROWSER_PREFILL_SSO_EMAIL', 'browser', B, 'true', 'Whether SSO_EMAIL is pre-filled once on the sign-in page', { security: true }),
  a('GATEKEEPER_BROWSER_MODEL', 'SM1_BROWSER_MODEL', 'browser', B, 'sonnet', 'Model of browser sessions'),
  a('GATEKEEPER_BROWSER_MAX_BUDGET_USD', 'SM1_BROWSER_MAX_BUDGET_USD', 'browser', B, '1.5', 'Budget cap of one browser session'),
  a('GATEKEEPER_BROWSER_SESSION_TIMEOUT_MS', 'SM1_BROWSER_SESSION_TIMEOUT_MS', 'browser', B, '600000', 'Time limit of one browser session'),
  a('GATEKEEPER_BROWSER_MAX_TOOL_CALLS', 'SM1_BROWSER_MAX_TOOL_CALLS', 'browser', B, '40', 'Tool calls per browser session', { security: true }),
  a('GATEKEEPER_BROWSER_PROFILE_DIR', 'SM1_BROWSER_PROFILE_DIR', 'browser', B, '%LOCALAPPDATA%\\sm1-aification\\playwright-profiles\\<env>-msedge', 'Dedicated Edge profile (Devtest; other environments get a suffix)', { security: true, category: 'project' }),
  a('GATEKEEPER_PLAYWRIGHT_MCP_VERSION', 'SM1_PLAYWRIGHT_MCP_VERSION', 'browser', B, '0.0.86', 'Pinned @playwright/mcp version (never "latest")'),
  // workspace
  a('GATEKEEPER_UI_PORT', 'SM1_UI_PORT', 'workspace', ['workspace'], '5174', 'Local Workspace port (next ports tried when busy)'),
  a('GATEKEEPER_UI', 'SM1_UI', 'workspace', ['workspace'], 'v1', 'Workspace frontend served by the same server: v1 (default) or v2 (resource management)'),
  a('GATEKEEPER_PLANNER_AGENT', 'SM1_PLANNER_AGENT', 'workspace', ['workspace'], 'off', 'Playwright workflow Save Plan: on launches the standalone Planner agent (Playwright Test MCP, guarded by hooks, outside the ExecutionGateway); off (default) uses the gateway-fronted planner', { security: true }),
  a('GATEKEEPER_GENERATOR_AGENT', 'SM1_GENERATOR_AGENT', 'workspace', ['workspace'], 'off', 'Playwright workflow Generate: on launches the standalone Generator agent (Playwright Test MCP, guarded by hooks, outside the ExecutionGateway; it writes the tests, it does not run them); off (default) uses the tool-less generator session', { security: true }),
  a('GATEKEEPER_HEALER_AGENT', 'SM1_HEALER_AGENT', 'workspace', ['workspace'], 'off', 'Playwright workflow Execute tab, Heal and run again: on launches the standalone Healer agent (Playwright Test MCP, guarded by hooks, outside the ExecutionGateway; it repairs failed spec files, it does not run them); off (default) hides the button', { security: true }),
  a('GATEKEEPER_PLAYWRIGHT_VISION', 'SM1_PLAYWRIGHT_VISION', 'workspace', ['workspace'], 'off', 'Planner and Generator agents: on allows the bounded coordinate (vision) tools of Playwright Test MCP (mouse move, a short same-line drag, wheel; never click, down or up) and requires the repository patch; off (default) withholds them', { security: true }),
]);

/**
 * Variables that are deliberately not aliased, with their classification. The four guard handoff
 * variables are set only by the trusted parent for its own guard child (see runtime/claude.ts).
 */
export const UNALIASED_VARIABLES: Readonly<Record<string, ConfigCategory>> = Object.freeze({
  SM1_GUARD_AUTH_FILE: 'internal', SM1_GUARD_AUTH_SHA256: 'internal', SM1_BROWSER_GUARD_POLICY: 'internal', SM1_BROWSER_GUARD_SHA256: 'internal',
  SM1_E2E_PORT: 'test', SM1_E2E_WRITES: 'test',
  ADO_ORG: 'integration', ADO_PROJECT: 'integration', ADO_PLAN_ID: 'integration', ADO_PLAN_NAME: 'integration', ADO_PROJECTS: 'integration', ADO_PLAN_IDS: 'integration', ADO_PLAN_NAMES: 'integration', ADO_ALLOW_WRITES: 'integration', ADO_STORY: 'integration',
  ADO_PAT: 'secret', SSO_EMAIL: 'secret', SSO_EMAIL_ALTERNATE: 'secret',
  DEVTEST_ORION: 'project', DEVTEST_COMPASS: 'project', QASTAGE_ORION: 'project', QASTAGE_COMPASS: 'project',
  MAX_MCP_OUTPUT_TOKENS: 'integration', CLAUDE_CODE_MAX_OUTPUT_TOKENS: 'integration', MCP_CONNECTION_NONBLOCKING: 'integration', CLAUDE_CONFIG_DIR: 'integration',
  LOCALAPPDATA: 'os', PROGRAMFILES: 'os', PATH: 'os', USERNAME: 'os',
  BROWSER: 'legacy-automation', HEADLESS: 'legacy-automation', ENV: 'legacy-automation', PARALLEL: 'legacy-automation', CUCUMBER_WORKER_ID: 'legacy-automation',
});

/** Guard handoff variables: never aliased, never taken from .env, never inherited by a Claude session. */
export const INTERNAL_HANDOFF_VARIABLES = Object.freeze(Object.keys(UNALIASED_VARIABLES).filter((k) => UNALIASED_VARIABLES[k] === 'internal'));

const BY_NAME = new Map<string, ConfigurationAlias>();
for (const s of CONFIGURATION_ALIASES) for (const n of [s.canonical, ...s.legacy]) BY_NAME.set(n, s);

export function aliasFor(name: string): ConfigurationAlias | undefined { return BY_NAME.get(name); }
export function aliasesIn(scope: ConfigScope): ConfigurationAlias[] { return CONFIGURATION_ALIASES.filter((s) => s.scopes.includes(scope)); }

// ------------------------------------------------------------ sources

export type SourceKind = 'process' | 'dotenv';
export const SOURCE_LABEL: Readonly<Record<SourceKind | 'default', string>> = { process: 'process environment', dotenv: 'repository .env', default: 'default' };

/** The two raw sources. The .env object is private to the caller; nothing is copied into process.env. */
export interface ConfigSources {
  process: Readonly<Record<string, string | undefined>>;
  dotenv: Readonly<Record<string, string>>;
  dotenvPresent: boolean;
}

/** Reads the repository-local .env (never the caller's folder) and pairs it with the given environment. */
export function readConfigSources(repoRoot: string, env: NodeJS.ProcessEnv = process.env): ConfigSources {
  const file = path.join(repoRoot, '.env');
  const present = existsSync(file);
  return { process: env, dotenv: present ? parse(readFileSync(file)) : {}, dotenvPresent: present };
}

/** Same-name precedence: the process environment (even an empty value), then .env. */
export function effective(sources: ConfigSources, name: string): { value: string; source: SourceKind } | undefined {
  const p = sources.process[name];
  if (p !== undefined) return { value: p, source: 'process' };
  const d = sources.dotenv[name];
  if (d !== undefined) return { value: d, source: 'dotenv' };
  return undefined;
}

// ------------------------------------------------------------ resolution

export type ResolutionStatus = 'default' | 'canonical' | 'legacy' | 'both-equal' | 'conflict';

/** Safe provenance of one setting. It never contains a value. */
export interface SettingProvenance {
  canonical: string;
  legacy: readonly string[];
  category: ConfigCategory;
  group: ConfigGroup;
  securityRelevant: boolean;
  deprecated: boolean;
  status: ResolutionStatus;
  /** Names that have an effective value, canonical first, with the source that supplied each. */
  suppliedAs: { name: string; source: SourceKind }[];
  /** 'mixed' when the supplied names come from different sources. */
  source: SourceKind | 'default' | 'mixed';
  legacyAliasUsed: boolean;
  multipleAliases: boolean;
  /** The name used in messages about this setting. */
  displayName: string;
}

export interface Resolution {
  settings: SettingProvenance[];
  conflicts: SettingProvenance[];
  /** Resolved raw strings by canonical name; kept apart from the diagnostics. */
  readonly values: ReadonlyMap<string, string>;
}

export function resolveSettings(sources: ConfigSources, aliases: readonly ConfigurationAlias[] = CONFIGURATION_ALIASES): Resolution {
  const settings: SettingProvenance[] = [];
  const values = new Map<string, string>();
  for (const s of aliases) {
    const supplied = [s.canonical, ...s.legacy].flatMap((name) => { const e = effective(sources, name); return e ? [{ name, ...e }] : []; });
    const distinct = new Set(supplied.map((x) => x.value));
    const status: ResolutionStatus = !supplied.length ? 'default' : distinct.size > 1 ? 'conflict' : supplied.length > 1 ? 'both-equal' : supplied[0].name === s.canonical ? 'canonical' : 'legacy';
    const kinds = new Set(supplied.map((x) => x.source));
    if (status !== 'default' && status !== 'conflict') values.set(s.canonical, supplied[0].value);
    settings.push({
      canonical: s.canonical, legacy: s.legacy, category: s.category, group: s.group, securityRelevant: s.securityRelevant, deprecated: s.deprecated,
      status,
      suppliedAs: supplied.map(({ name, source }) => ({ name, source })),
      source: !supplied.length ? 'default' : kinds.size > 1 ? 'mixed' : supplied[0].source,
      legacyAliasUsed: supplied.some((x) => x.name !== s.canonical),
      multipleAliases: supplied.length > 1,
      displayName: status === 'legacy' ? supplied[0].name : status === 'default' ? `${s.canonical} (or ${s.legacy.join(', ')})` : s.canonical,
    });
  }
  return { settings, conflicts: settings.filter((x) => x.status === 'conflict'), values };
}

/** Raised when aliases of one setting have different effective values. The message never contains values. */
export class ConfigurationConflictError extends Error {
  readonly names: string[][];
  constructor(conflicts: readonly SettingProvenance[]) {
    super(conflictMessage(conflicts));
    this.name = 'ConfigurationConflictError';
    this.names = conflicts.map((c) => c.suppliedAs.map((x) => x.name));
  }
}

export function conflictMessage(conflicts: readonly SettingProvenance[]): string {
  const parts = conflicts.map((c) => `${c.suppliedAs.map((x) => `${x.name} (${SOURCE_LABEL[x.source]})`).join(' and ')}`);
  return `Configuration conflict: ${parts.join('; ')} ${conflicts.length === 1 ? 'have' : 'each have'} different values (values not shown). `
    + 'Set only one name per setting (GATEKEEPER_* is canonical, SM1_* is the legacy alias), or give both the identical value. An explicitly empty value counts as set.';
}

// ------------------------------------------------------------ loader views

/** Message names per view object, so loaders name the variable the user actually set. */
const LABELS = new WeakMap<object, Map<string, string>>();

/**
 * Writes the resolved values into a loader's view under the legacy names the loader reads, and records
 * the display names. Throws ConfigurationConflictError (or the given error type) when any alias in the
 * scope conflicts, before the loader runs. The view is a fresh object; process.env is never touched.
 */
export function applyResolution<T extends Record<string, string | undefined>>(view: T, resolution: Resolution, makeError: (message: string, conflicts: SettingProvenance[]) => Error = (_m, c) => new ConfigurationConflictError(c)): T {
  if (resolution.conflicts.length) throw makeError(conflictMessage(resolution.conflicts), resolution.conflicts);
  const labels = new Map<string, string>();
  for (const s of resolution.settings) {
    const legacy = s.legacy[0];
    const value = resolution.values.get(s.canonical);
    if (value === undefined) delete view[legacy];
    else (view as Record<string, string | undefined>)[legacy] = value;
    labels.set(legacy, s.displayName);
  }
  LABELS.set(view, labels);
  return view;
}

/** The name to use in a message about a legacy-named setting read from `view`. Unresolved views keep the legacy name. */
export function settingLabel(view: object, legacyName: string): string {
  return LABELS.get(view)?.get(legacyName) ?? legacyName;
}

/** Attaches the legacy setting name to a validation error, so diagnostics can mark that setting invalid. */
export function withSetting<E extends Error>(error: E, legacyName: string): E & { setting: string } {
  return Object.assign(error, { setting: legacyName });
}

/** GATEKEEPER_* names that are not registered (typos, or names reserved for later milestones). Names only. */
export function unknownGatekeeperNames(sources: ConfigSources): string[] {
  const names = new Set([...Object.keys(sources.process), ...Object.keys(sources.dotenv)]);
  return [...names].filter((n) => /^GATEKEEPER_/i.test(n) && !BY_NAME.has(n)).sort();
}

/** Internal handoff variables found in the process environment or .env (ignored; reported by name only). */
export function presentInternalNames(sources: ConfigSources): { name: string; source: SourceKind }[] {
  return INTERNAL_HANDOFF_VARIABLES.flatMap((name) => { const e = effective(sources, name); return e ? [{ name, source: e.source }] : []; });
}

/** Safe configuration metadata for display (Workspace settings): names, sources and statuses, never values. */
export interface ConfigurationSummary {
  settings: { name: string; legacy: string[]; group: ConfigGroup; status: ResolutionStatus; source: SourceKind | 'default' | 'mixed'; suppliedAs: string[]; securityRelevant: boolean; deprecated: boolean }[];
  conflicts: string[];
  unrecognized: string[];
}

export function configurationSummary(sources: ConfigSources): ConfigurationSummary {
  const r = resolveSettings(sources);
  return {
    settings: r.settings.map((p) => ({ name: p.canonical, legacy: [...p.legacy], group: p.group, status: p.status, source: p.source, suppliedAs: p.suppliedAs.map((x) => x.name), securityRelevant: p.securityRelevant, deprecated: p.deprecated })),
    conflicts: r.conflicts.map((p) => p.canonical),
    unrecognized: unknownGatekeeperNames(sources),
  };
}
