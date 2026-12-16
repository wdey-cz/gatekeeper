import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { parse } from 'dotenv';

/**
 * An Azure DevOps organization and project that Gatekeeper works against. Every value comes from the
 * environment (`.env`, see `.env.example`); there are deliberately no built-in defaults, so no real
 * organization or project is ever assumed. The test plan is not part of the configuration: it is chosen
 * when publishing and bound to a run (see `bindPlan`).
 */
export interface AdoTarget {
  organization: string;
  project: string;
}

/**
 * The target of the standalone `ado:*` utilities and `importTestCases.ts`, which keep the legacy
 * configuration: organization, project and test plan (ADO_ORG, ADO_PROJECT, ADO_PLAN_ID, ADO_PLAN_NAME).
 */
export interface PlannedTarget extends AdoTarget {
  planId: number;
  /** Exact name the plan identified by `planId` must have; a mismatching plan is refused. */
  planName: string;
}

export const ADO_TARGET_KEYS = ['ADO_ORG', 'ADO_PROJECT', 'ADO_PLAN_ID', 'ADO_PLAN_NAME'] as const;

/** Organization, project, credential and write switch, with no test plan. */
export interface AdoConnectionConfig {
  organization: string;
  project: string;
  /** Null when not configured; only REST operations need it. Never logged or serialized. */
  pat: string | null;
  allowWrites: boolean;
}

/**
 * A connection bound to one verified test plan. The Workspace and the gatekeeper commands build it only
 * from a plan that was selected and verified (`bindPlan`), never from the environment.
 */
export interface TestManagementConfig extends AdoConnectionConfig {
  planId: number;
  expectedPlanName: string;
}

export class ConfigError extends Error {}
export class MissingPatError extends ConfigError {}

/**
 * Reads `.env` into a private object instead of `process.env`, so the PAT is not inherited by child
 * processes and is not visible to code that only inspects the environment. Values already set in the
 * real environment take precedence, matching dotenv's default behavior.
 */
export function readEnvSources(repoRoot = process.cwd(), env: NodeJS.ProcessEnv = process.env): Record<string, string | undefined> {
  const file = path.join(repoRoot, '.env');
  const fromFile = existsSync(file) ? parse(readFileSync(file)) : {};
  return { ...fromFile, ...env };
}

function bool(raw: string | undefined, name: string): boolean {
  const v = raw?.trim().toLowerCase();
  if (v === undefined || v === '') return false;
  if (v === 'true' || v === '1') return true;
  if (v === 'false' || v === '0') return false;
  throw new ConfigError(`${name} must be true or false.`);
}

/**
 * Reads and validates the ADO target. All four keys are required; missing ones are listed together so
 * a fresh checkout gets one actionable message.
 */
/** Keys of the dictionary form: several projects, each with its own plan, as JSON objects keyed by project. */
export const ADO_MULTI_KEYS = ['ADO_PROJECTS', 'ADO_PLAN_IDS', 'ADO_PLAN_NAMES'] as const;
/** Every key that describes the target (the single-project form and the dictionary form). */
export const ADO_CONFIG_KEYS = [...ADO_TARGET_KEYS, ...ADO_MULTI_KEYS] as const;

interface KeyNames { project: string; planId: string; planName: string }
const SINGLE_KEYS: KeyNames = { project: 'ADO_PROJECT', planId: 'ADO_PLAN_ID', planName: 'ADO_PLAN_NAME' };
const MULTI_NAMES: KeyNames = { project: 'ADO_PROJECTS', planId: 'ADO_PLAN_IDS', planName: 'ADO_PLAN_NAMES' };

const isSet = (source: Record<string, string | undefined>, key: string): boolean => Boolean(source[key]?.trim());

function checkedProject(organization: string, project: string, key: string, where = ''): AdoTarget {
  if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,99}$/.test(organization)) throw new ConfigError('ADO_ORG is not a valid organization name.');
  if (project === '' || /[\u0000-\u001f/\\?#]/.test(project)) throw new ConfigError(`${key} is not a valid project name${where}.`);
  return { organization, project };
}

function checkedTarget(organization: string, project: string, planRaw: string, planName: string, keys: KeyNames, where = ''): PlannedTarget {
  checkedProject(organization, project, keys.project, where);
  if (!/^\d{1,9}$/.test(planRaw) || Number(planRaw) <= 0) throw new ConfigError(`${keys.planId} must be a positive integer${where}.`);
  if (planName === '' || /[\u0000-\u001f]/.test(planName)) throw new ConfigError(`${keys.planName} must be the exact, non-empty name of the plan identified by ${keys.planId}${where}.`);
  return { organization, project, planId: Number(planRaw), planName };
}

/**
 * The names of the top-level keys of a JSON object, in text order. JSON.parse keeps only the last of two
 * identical keys, so a repeated project could otherwise go unnoticed. Only used on text that JSON.parse accepted.
 */
function topLevelKeys(text: string): string[] {
  const keys: string[] = [];
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (c === '{' || c === '[') depth += 1;
    else if (c === '}' || c === ']') depth -= 1;
    else if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      let k = j + 1;
      while (k < text.length && /\s/.test(text[k])) k += 1;
      if (depth === 1 && text[k] === ':') keys.push(JSON.parse(text.slice(i, j + 1)) as string);
      i = j;
    }
  }
  return keys;
}

/** Reads one JSON dictionary (project -> value), never echoing its content in an error. */
function parseDictionary(raw: string, key: string): Array<[string, unknown]> {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new ConfigError(`${key} is not valid JSON. Expected an object such as {"ProjectA":"value","ProjectB":"value"}; wrap it in single quotes in .env if it contains a #.`); }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new ConfigError(`${key} must be a JSON object that maps each project to its value.`);
  const seen = new Set<string>();
  for (const k of topLevelKeys(raw)) {
    const lower = k.toLowerCase();
    if (seen.has(lower)) throw new ConfigError(`${key} lists project "${k}" more than once.`);
    seen.add(lower);
  }
  return Object.entries(value as Record<string, unknown>);
}

/** Every dictionary entry must belong to a project in ADO_PROJECTS and every project needs exactly one entry. */
function entriesByProject(raw: string, names: readonly string[], key: string, scalar: (v: unknown, project: string) => string): Map<string, string> {
  const byLower = new Map(names.map((n) => [n.toLowerCase(), n]));
  const out = new Map<string, string>();
  for (const [name, v] of parseDictionary(raw, key)) {
    const project = byLower.get(name.trim().toLowerCase());
    if (!project) throw new ConfigError(`${key} names project "${name}", which is not enabled in ADO_PROJECTS. List it in ADO_PROJECTS to enable it, or remove the entry.`);
    out.set(project, scalar(v, project));
  }
  const absent = names.filter((n) => !out.has(n));
  if (absent.length) throw new ConfigError(`${key} has no entry for project ${absent.map((n) => `"${n}"`).join(', ')}.`);
  return out;
}

/**
 * Every configured target.
 *
 * Dictionary form (one or several projects): ADO_PROJECTS=A,B with ADO_PLAN_IDS={"A":"1","B":"2"} and
 * ADO_PLAN_NAMES={"A":"name","B":"name"}, so each project is paired with its plan by name, never by position.
 * Single-project form: ADO_PROJECT, ADO_PLAN_ID and ADO_PLAN_NAME, read literally exactly as before. Setting
 * both forms is a conflict, and neither is chosen.
 */
export function loadAdoTargets(source: Record<string, string | undefined> = readEnvSources()): PlannedTarget[] {
  const multiSet = ADO_MULTI_KEYS.filter((k) => isSet(source, k));
  const singleSet = (['ADO_PROJECT', 'ADO_PLAN_ID', 'ADO_PLAN_NAME'] as const).filter((k) => isSet(source, k));
  if (multiSet.length && singleSet.length) {
    throw new ConfigError(`Both the dictionary form (${multiSet.join(', ')}) and the single-project form (${singleSet.join(', ')}) are set. Use only one of them.`);
  }
  if (!multiSet.length) {
    const missing = ADO_TARGET_KEYS.filter((k) => !isSet(source, k));
    if (missing.length) {
      throw new ConfigError(`${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} not set. Add ${missing.length === 1 ? 'it' : 'them'} to the git-ignored .env file (see .env.example).`);
    }
    const project = source.ADO_PROJECT!.trim();
    if (project.includes(',')) {
      throw new ConfigError('ADO_PROJECT names one project. For several projects use ADO_PROJECTS with the JSON dictionaries ADO_PLAN_IDS and ADO_PLAN_NAMES (see .env.example).');
    }
    return [checkedTarget(source.ADO_ORG!.trim(), project, source.ADO_PLAN_ID!.trim(), source.ADO_PLAN_NAME!.trim(), SINGLE_KEYS)];
  }
  const missing = (['ADO_ORG', ...ADO_MULTI_KEYS] as const).filter((k) => !isSet(source, k));
  if (missing.length) {
    throw new ConfigError(`${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} not set. Add ${missing.length === 1 ? 'it' : 'them'} to the git-ignored .env file (see .env.example).`);
  }
  const organization = source.ADO_ORG!.trim();
  const names = source.ADO_PROJECTS!.split(',').map((p) => p.trim());
  if (names.some((n) => n === '')) throw new ConfigError('ADO_PROJECTS contains an empty project name.');
  if (new Set(names.map((n) => n.toLowerCase())).size !== names.length) throw new ConfigError('ADO_PROJECTS lists the same project more than once.');
  const ids = entriesByProject(source.ADO_PLAN_IDS!, names, 'ADO_PLAN_IDS', (v, project) => {
    if (typeof v === 'string') return v.trim();
    if (typeof v === 'number' && Number.isInteger(v)) return String(v);
    throw new ConfigError(`ADO_PLAN_IDS must give project "${project}" a positive integer, as a string or a number.`);
  });
  const plans = entriesByProject(source.ADO_PLAN_NAMES!, names, 'ADO_PLAN_NAMES', (v, project) => {
    if (typeof v === 'string') return v.trim();
    throw new ConfigError(`ADO_PLAN_NAMES must give project "${project}" its plan name as a string.`);
  });
  return names.map((n) => checkedTarget(organization, n, ids.get(n)!, plans.get(n)!, MULTI_NAMES, ` for project "${n}"`));
}

/** The single configured target. With several projects it refuses: the project must be selected explicitly. */
export function loadAdoTarget(source: Record<string, string | undefined> = readEnvSources()): PlannedTarget {
  const targets = loadAdoTargets(source);
  if (targets.length > 1) throw new ConfigError('Several Azure DevOps projects are configured; the project must be selected explicitly for this operation.');
  return targets[0];
}

/**
 * The legacy configuration (organization, project and plan from the environment). Only the standalone `ado:*`
 * utilities use it. The Workspace and the gatekeeper commands use `loadAdoProjects` and `loadAdoConnection`,
 * which never read a plan.
 */
export function loadTestManagementConfig(source: Record<string, string | undefined> = readEnvSources(), project?: string): TestManagementConfig {
  const targets = loadAdoTargets(source);
  let target: PlannedTarget;
  if (project !== undefined) {
    const match = targets.find((t) => t.project.toLowerCase() === project.toLowerCase());
    if (!match) throw new ConfigError(`Project "${project}" is not one of the configured projects.`);
    target = match;
  } else if (targets.length > 1) {
    throw new ConfigError('Several Azure DevOps projects are configured; the project must be selected explicitly for this operation.');
  } else target = targets[0];
  const pat = source.ADO_PAT?.trim() || null;
  return {
    organization: target.organization,
    project: target.project,
    planId: target.planId,
    expectedPlanName: target.planName,
    pat,
    allowWrites: bool(source.ADO_ALLOW_WRITES, 'ADO_ALLOW_WRITES'),
  };
}

// ---------------------------------------------------------------- projects without a plan (Workspace, gatekeeper commands)

/** Settings that name the organization and the enabled projects. */
export const ADO_PROJECT_KEYS = ['ADO_ORG', 'ADO_PROJECT', 'ADO_PROJECTS'] as const;
/** Settings that used to name the test plan. The Workspace and the gatekeeper commands no longer read them. */
export const ADO_LEGACY_PLAN_KEYS = ['ADO_PLAN_ID', 'ADO_PLAN_NAME', 'ADO_PLAN_IDS', 'ADO_PLAN_NAMES'] as const;

/** Which of the legacy plan settings are set (names only, never values). */
export function legacyPlanSettings(source: Record<string, string | undefined>): string[] {
  return ADO_LEGACY_PLAN_KEYS.filter((k) => isSet(source, k));
}

/** The warning shown for ignored plan settings, or null when none is set. */
export function legacyPlanWarning(keys: readonly string[]): string | null {
  if (keys.length === 0) return null;
  return `${keys.join(', ')} ${keys.length === 1 ? 'is' : 'are'} set but ignored: the Workspace and the gatekeeper commands no longer read the test plan from the configuration. The plan and suite are chosen when publishing. Remove ${keys.length === 1 ? 'it' : 'them'} from .env (only the standalone ado:* utilities still use ADO_PLAN_ID and ADO_PLAN_NAME).`;
}

/**
 * The enabled projects: `ADO_ORG` with either `ADO_PROJECT` (one project) or `ADO_PROJECTS` (a comma-separated
 * list). The test plan is deliberately not part of this configuration, and any plan setting is ignored without
 * being parsed. Setting both project forms is a conflict, and neither is chosen.
 */
export function loadAdoProjects(source: Record<string, string | undefined> = readEnvSources()): AdoTarget[] {
  const listed = isSet(source, 'ADO_PROJECTS');
  const single = isSet(source, 'ADO_PROJECT');
  if (listed && single) throw new ConfigError('Both ADO_PROJECTS and ADO_PROJECT are set. Use only one of them (ADO_PROJECTS is the list of enabled projects).');
  const wanted = ['ADO_ORG', listed ? 'ADO_PROJECTS' : 'ADO_PROJECT'] as const;
  const missing = wanted.filter((k) => !isSet(source, k));
  if (missing.length) {
    throw new ConfigError(`${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} not set. Add ${missing.length === 1 ? 'it' : 'them'} to the git-ignored .env file (see .env.example).`);
  }
  const organization = source.ADO_ORG!.trim();
  if (!listed) {
    const project = source.ADO_PROJECT!.trim();
    if (project.includes(',')) throw new ConfigError('ADO_PROJECT names one project. To enable several projects, list them in ADO_PROJECTS (comma-separated).');
    return [checkedProject(organization, project, 'ADO_PROJECT')];
  }
  const names = source.ADO_PROJECTS!.split(',').map((p) => p.trim());
  if (names.some((n) => n === '')) throw new ConfigError('ADO_PROJECTS contains an empty project name.');
  if (new Set(names.map((n) => n.toLowerCase())).size !== names.length) throw new ConfigError('ADO_PROJECTS lists the same project more than once.');
  return names.map((n) => checkedProject(organization, n, 'ADO_PROJECTS', ` ("${n}")`));
}

/** Organization, project, PAT and write switch of one enabled project (explicit when several are enabled). Never a plan. */
export function loadAdoConnection(source: Record<string, string | undefined> = readEnvSources(), project?: string): AdoConnectionConfig {
  const targets = loadAdoProjects(source);
  let target: AdoTarget;
  if (project !== undefined) {
    const match = targets.find((t) => t.project.toLowerCase() === project.toLowerCase());
    if (!match) throw new ConfigError(`Project "${project}" is not one of the configured projects.`);
    target = match;
  } else if (targets.length > 1) {
    throw new ConfigError('Several Azure DevOps projects are configured; the project must be selected explicitly for this operation.');
  } else target = targets[0];
  return { organization: target.organization, project: target.project, pat: source.ADO_PAT?.trim() || null, allowWrites: bool(source.ADO_ALLOW_WRITES, 'ADO_ALLOW_WRITES') };
}

/**
 * Binds a connection to one test plan. The plan must come from a verified selection (its ID and the name
 * Azure DevOps reported), never from the environment. The result is a new object; the connection is unchanged.
 */
export function bindPlan(connection: AdoConnectionConfig, plan: { planId: number; planName: string }): TestManagementConfig {
  if (!Number.isSafeInteger(plan.planId) || plan.planId <= 0) throw new ConfigError('The test plan ID must be a positive integer.');
  if (plan.planName === '' || /[\u0000-\u001f]/.test(plan.planName)) throw new ConfigError('The test plan name must be the exact, non-empty name that Azure DevOps reported.');
  return { organization: connection.organization, project: connection.project, pat: connection.pat, allowWrites: connection.allowWrites, planId: plan.planId, expectedPlanName: plan.planName };
}

export function requirePat(config: AdoConnectionConfig): string {
  if (!config.pat) {
    throw new MissingPatError('ADO_PAT is not set. Add it to the git-ignored .env file (see .env.example). It is needed only for the ado:* test management commands; SM1 analysis and generation do not use it.');
  }
  return config.pat;
}

/** Safe description of the configuration for output: the PAT is reduced to configured / not configured. */
export function describeConfig(config: TestManagementConfig): Record<string, unknown> {
  return {
    organization: config.organization,
    project: config.project,
    planId: config.planId,
    expectedPlanName: config.expectedPlanName,
    pat: config.pat ? 'configured' : 'not configured',
    allowWrites: config.allowWrites,
  };
}
