import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { parse } from 'dotenv';

/**
 * The Azure DevOps organization, project and test plan this tool works against. Every value comes
 * from the environment (`.env`, see `.env.example`); there are deliberately no built-in defaults, so
 * no real organization, project or plan is ever assumed.
 */
export interface AdoTarget {
  organization: string;
  project: string;
  planId: number;
  /** Exact name the plan identified by `planId` must have; a mismatching plan is refused. */
  planName: string;
}

export const ADO_TARGET_KEYS = ['ADO_ORG', 'ADO_PROJECT', 'ADO_PLAN_ID', 'ADO_PLAN_NAME'] as const;

export interface TestManagementConfig {
  organization: string;
  project: string;
  planId: number;
  expectedPlanName: string;
  /** Null when not configured; only REST operations need it. Never logged or serialized. */
  pat: string | null;
  allowWrites: boolean;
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
export function loadAdoTarget(source: Record<string, string | undefined> = readEnvSources()): AdoTarget {
  const missing = ADO_TARGET_KEYS.filter((k) => !source[k]?.trim());
  if (missing.length) {
    throw new ConfigError(`${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} not set. Add ${missing.length === 1 ? 'it' : 'them'} to the git-ignored .env file (see .env.example).`);
  }
  const organization = source.ADO_ORG!.trim();
  const project = source.ADO_PROJECT!.trim();
  const planRaw = source.ADO_PLAN_ID!.trim();
  const planName = source.ADO_PLAN_NAME!.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,99}$/.test(organization)) throw new ConfigError('ADO_ORG is not a valid organization name.');
  if (/[\u0000-\u001f/\\?#]/.test(project)) throw new ConfigError('ADO_PROJECT is not a valid project name.');
  if (!/^\d{1,9}$/.test(planRaw) || Number(planRaw) <= 0) throw new ConfigError('ADO_PLAN_ID must be a positive integer.');
  if (/[\u0000-\u001f]/.test(planName)) throw new ConfigError('ADO_PLAN_NAME must be the exact, non-empty name of the plan identified by ADO_PLAN_ID.');
  return { organization, project, planId: Number(planRaw), planName };
}

export function loadTestManagementConfig(source: Record<string, string | undefined> = readEnvSources()): TestManagementConfig {
  const target = loadAdoTarget(source);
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

export function requirePat(config: TestManagementConfig): string {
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
