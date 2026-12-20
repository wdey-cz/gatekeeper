import path from 'node:path';
import { ADO_CONFIG_KEYS, ConfigError, legacyPlanSettings, loadAdoProjects, type AdoTarget } from '../../utils/ado/testManagementConfig';
import { aliasesIn, applyResolution, readConfigSources, resolveSettings, settingLabel, withSetting } from '../env';
import { defaultProjectContext } from '../projects/registry';
import type { ProjectContext } from '../projects/context';

/** ADO tool name prefix observed for the claude.ai Azure DevOps Standard connector. */
export const ADO_TOOL_PREFIX = 'mcp__claude_ai_Azure_DevOps_Standard__';
export const ADO_SERVER_NAME = 'claude.ai Azure DevOps Standard';

/** Read tools the runtime agent may call. Everything else is denied. */
export const ALLOWED_READ_TOOLS = [
  'ToolSearch',
  `${ADO_TOOL_PREFIX}wit_work_item`,
  `${ADO_TOOL_PREFIX}search_workitem`,
  `${ADO_TOOL_PREFIX}testplan`,
] as const;

/**
 * Tools removed from the runtime session entirely. All known write tools, plus read tools that are
 * outside the approved scope (repos, pipelines, wikis, code search, attachments, backlog, iterations).
 */
export const DISALLOWED_TOOLS = [
  'wit_work_item_write',
  'wit_work_item_link_write',
  'wit_work_item_comment_write',
  'wit_work_item_attachment_upload',
  'wit_work_item_attachment_link',
  'wit_work_item_attachment',
  'testplan_test_run_write',
  'testplan_test_run',
  'testplan_show_test_results_from_build_id',
  'wit_backlog_write',
  'wit_backlog',
  'wit_query',
  'work',
  'wiki_upsert_page',
  'wiki',
  'search_wiki',
  'search_code',
  'repo_create_branch',
  'repo_pull_request_thread_write',
  'repo_pull_request_thread',
  'repo_pull_request',
  'repo_branch',
  'repo_file',
  'repo_repository',
  'repo_search_commits',
  'pipelines_artifact',
  'pipelines_build',
  'pipelines_build_log',
  'pipelines_definition',
  'pipelines_run',
  'core_list_project_teams',
  'core_list_projects',
].map((name) => `${ADO_TOOL_PREFIX}${name}`);

/** Any tool whose name matches this is treated as a write tool and aborts the run if it appears. */
export const WRITE_TOOL_PATTERN = /(_write|_upload|_attachment_link|_create_branch|upsert)$/;

export interface Limits {
  maxDepth: number;
  maxWorkItems: number;
  maxSearchCandidates: number;
  maxCommentItems: number;
  maxCandidateSuites: number;
  maxExistingCases: number;
}

export interface GenerationConfig {
  generateSkillPath: string;
  reviewSkillPath: string;
  maxTestCases: number;
  /** Bounded repair attempts after a generation output fails validation (0 = none). */
  maxRepairAttempts: number;
  generateBudgetUsd: number;
  reviewBudgetUsd: number;
  maxOutputTokens: number;
  maxFieldChars: number;
  maxPackChars: number;
  /**
   * SM1_ALLOW_TICKET_VALUES: whether execution sessions may receive test data values taken from ADO tickets (data
   * source 3). Numeric identifiers are never refused for their length anywhere (owner decision 2026-12-12).
   */
  allowTicketValues: boolean;
  /**
   * GATEKEEPER_LARGE_CONTEXT (for a 1M-token model): reference documents reach analysis, design and review whole and the
   * per-stage reference budget is larger (resources/schema.ts LARGE_CONTEXT_LIMITS). Absent or false: unchanged behaviour.
   */
  largeContext?: boolean;
}

export interface PublishConfig {
  /** SM1_AUTHORIZED_REVIEWERS: optional allowlist for approvals and global-finding acceptance. Empty = any local user. */
  authorizedReviewers: string[];
  /** Model for the write-scoped MCP publication session (mechanical tool calls only). */
  model: string;
  budgetUsd: number;
  /** Maximum MCP write operations authorized per publication session. */
  maxOpsPerSession: number;
  /** Existing cases sampled from the destination to learn field and relationship conventions. */
  sampleCases: number;
  /**
   * SM1_DEFAULT_LINK_TYPE: relation (from the test case to the story) used to link generated cases when
   * no convention is observed or the evidence is tied and includes it. Null (`none`) blocks instead.
   */
  defaultLinkRel: string | null;
}

/** SM1_DEFAULT_LINK_TYPE values and the relation, from the test case to the story, each creates. */
export const DEFAULT_LINK_TYPES: Record<string, string | null> = {
  related: 'System.LinkTypes.Related',
  parent: 'System.LinkTypes.Hierarchy-Reverse',
  tests: 'Microsoft.VSTS.Common.TestedBy-Reverse',
  none: null,
};

export interface GatekeeperConfig {
  repoRoot: string;
  /**
   * Milestone R.4: the validated project context of this operation (default SM1). Every service reads
   * project-specific behavior (applications, environments, fields, namespaces, knowledge) from it.
   */
  project: ProjectContext;
  /**
   * Organization and project, from ADO_ORG and ADO_PROJECT (or one entry of ADO_PROJECTS). No defaults, and no
   * test plan: the plan and suite are chosen when publishing and bound to a run. With several configured
   * projects this property is deliberately unavailable (reading it throws): the project belongs to a story and
   * comes from `configForStory` (core/adoTargets.ts).
   */
  target: AdoTarget;
  /** Every configured target (one entry unless ADO_PROJECTS lists several projects). */
  targets: readonly AdoTarget[];
  /**
   * Names (never values) of legacy test plan settings that are set but ignored (ADO_PLAN_ID, ADO_PLAN_NAME,
   * ADO_PLAN_IDS, ADO_PLAN_NAMES). They are never used as a default or fallback.
   */
  ignoredPlanSettings?: readonly string[];
  /**
   * True when the enabled projects are listed in ADO_PROJECTS (even a single one) and on the per-story copy of
   * several. Then a run recorded for another project is refused when it is loaded, and an analysis whose root
   * story reports another project is refused before anything is written. Absent for the single-project keys.
   */
  multiProject?: boolean;
  /**
   * Set only on the copy used for the publishing routes of a story whose chosen destination project differs from the project its runs
   * were generated under (`configForDestination`). It lifts exactly one check, "this run was created for another project", in the
   * services that load a run for publication. The run's own project stays recorded in its manifest as source information.
   */
  publicationDestination?: boolean;
  artifactRoot: string;
  skillPath: string;
  generation: GenerationConfig;
  claudePath: string | undefined;
  model: string;
  timeoutMs: number;
  maxBudgetUsd: number;
  maxMcpOutputTokens: number;
  limits: Limits;
  publish: PublishConfig;
  execution: ExecutionConfig;
}

/** @deprecated Use GatekeeperConfig. */
export type Sm1Config = GatekeeperConfig;

/** Milestone 4B.1 execution planning (tool-less Claude session; model, budget and limits reuse the generation settings). */
export interface ExecutionConfig {
  planSkillPath: string;
  /** Milestone 4B.2: the per-case execution session skill. */
  executeSkillPath: string;
  /** Observed discovery results (Milestone 4A); required planning input. */
  playwrightDocPath: string;
}

function intFromEnv(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw withSetting(new Error(`${settingLabel(env, name)} must be an integer between ${min} and ${max}; got "${raw}".`), name);
  }
  return value;
}

function numberFromEnv(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min || value > max) {
    throw withSetting(new Error(`${settingLabel(env, name)} must be a number between ${min} and ${max}; got "${raw}".`), name);
  }
  return value;
}

function boolFromEnv(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
  const raw = env[name]?.trim().toLowerCase();
  if (raw === undefined || raw === '') return fallback;
  if (raw === 'true' || raw === '1') return true;
  if (raw === 'false' || raw === '0') return false;
  throw withSetting(new Error(`${settingLabel(env, name)} must be true or false; got "${env[name]}".`), name);
}

/**
 * The framework's settings and four ADO target keys from the git-ignored .env, overridden by the real
 * environment. Nothing else from .env (in particular the PAT) is kept.
 * Milestone R.2: the framework settings are resolved through the Gatekeeper alias registry, so their
 * canonical GATEKEEPER_* names work too (from either source), and aliases with different effective values
 * throw ConfigurationConflictError before anything starts. loadConfig reads canonical keys through this view.
 */
export function frameworkEnvSources(repoRoot = process.cwd(), env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const keep = (k: string): boolean => k.startsWith('SM1_') || (ADO_CONFIG_KEYS as readonly string[]).includes(k);
  const sources = readConfigSources(repoRoot, env);
  const fromFile = Object.fromEntries(Object.entries(sources.dotenv).filter(([k]) => keep(k)));
  return applyResolution({ ...fromFile, ...env }, resolveSettings(sources, aliasesIn('framework')));
}

/** @deprecated Use frameworkEnvSources. */
export const sm1EnvSources = frameworkEnvSources;

/**
 * The artifact root rule of loadConfig (default pipeline_artifacts/sm1, always a subdirectory of the repository),
 * on its own so read-only diagnostics can use it without the Azure DevOps target (Milestone R.3).
 */
/** The repository folder that holds the run and story data of every project (one sub-folder per project ID). */
export const PIPELINE_ARTIFACTS_FOLDER = 'pipeline_artifacts';

export function resolveArtifactRoot(env: NodeJS.ProcessEnv, repoRoot: string, project: ProjectContext = defaultProjectContext()): string {
  // Every other project has its own isolated root, pipeline_artifacts/<id>, which no setting moves.
  if (!project.policy.legacy) {
    if (env.SM1_ARTIFACT_ROOT !== undefined) throw withSetting(new Error(`${settingLabel(env, 'SM1_ARTIFACT_ROOT')} relocates the historical SM1 artifacts only; project ${project.id} always uses ${PIPELINE_ARTIFACTS_FOLDER}/${project.id}.`), 'SM1_ARTIFACT_ROOT');
    return path.resolve(repoRoot, PIPELINE_ARTIFACTS_FOLDER, project.id);
  }
  const artifactRoot = path.resolve(repoRoot, env.SM1_ARTIFACT_ROOT ?? project.policy.legacy.artifactRoot);
  const relative = path.relative(repoRoot, artifactRoot);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw withSetting(new Error(`${settingLabel(env, 'SM1_ARTIFACT_ROOT')} must be a subdirectory of the repository; got "${artifactRoot}".`), 'SM1_ARTIFACT_ROOT');
  }
  // pipeline_artifacts/ holds one isolated root per project; SM1's root may be relocated within pipeline_artifacts/sm1 or anywhere
  // else in the repository, but never onto the folder that holds the roots or into another project's root.
  const inPipeline = path.relative(path.resolve(repoRoot, PIPELINE_ARTIFACTS_FOLDER), artifactRoot);
  if (inPipeline === '' || (!inPipeline.startsWith('..') && !path.isAbsolute(inPipeline) && inPipeline.split(path.sep)[0] !== project.id)) {
    throw withSetting(new Error(`${settingLabel(env, 'SM1_ARTIFACT_ROOT')} must not point at ${PIPELINE_ARTIFACTS_FOLDER}/ itself or into another project's root there; ${PIPELINE_ARTIFACTS_FOLDER}/${project.id} is this project's.`), 'SM1_ARTIFACT_ROOT');
  }
  return artifactRoot;
}

/** The reviewer allowlist rule of loadConfig (comma-separated, trimmed, empty entries dropped). */
export const parseAuthorizedReviewers = (env: NodeJS.ProcessEnv): string[] => (env.SM1_AUTHORIZED_REVIEWERS ?? '').split(',').map((x) => x.trim()).filter(Boolean);

/** The shared Azure DevOps target settings: one organization and its enabled ADO projects, the same for every product without an override. */
const SHARED_ADO_TARGET_SETTINGS = ['ADO_ORG', 'ADO_PROJECT', 'ADO_PROJECTS'] as const;
/** SM1's own ADO settings: the ignored legacy plan settings and the default story. No other product reads them. */
const SM1_ONLY_ADO_SETTINGS = ['ADO_PLAN_ID', 'ADO_PLAN_NAME', 'ADO_PLAN_IDS', 'ADO_PLAN_NAMES', 'ADO_STORY'] as const;

/**
 * The environment as one Gatekeeper product sees its Azure DevOps target (owner decision of 2026-12-19, P.3, superseding D4 and Q1):
 * - ADO_ORG with ADO_PROJECTS (or ADO_PROJECT) is the **shared** Azure DevOps configuration of the Workspace. Every product that declares
 *   no override uses it on purpose: the products are not ADO projects, and all of them work in the same organization and ADO projects. The
 *   first listed ADO project is the default one. The personal ADO_PAT and ADO_ALLOW_WRITES are shared too.
 * - A product may declare an override (`workItems.settings`, setting names only). It then reads only those settings, mapped onto the same
 *   names so the existing ADO code applies unchanged; the shared values are removed first, so a missing override value stays missing.
 * - SM1's ignored legacy plan settings and its default story (ADO_STORY) are SM1's only.
 */
export function projectAdoEnv<T extends Record<string, string | undefined>>(env: T, project: Pick<ProjectContext, 'legacyNamespace' | 'adoSettings'>): T {
  if (project.legacyNamespace) return env;
  const view: Record<string, string | undefined> = { ...env };
  for (const k of SM1_ONLY_ADO_SETTINGS) delete view[k];
  const s = project.adoSettings;
  if (!s) return view as T;
  for (const k of SHARED_ADO_TARGET_SETTINGS) delete view[k];
  const put = (to: string, from: string | undefined) => { const v = from === undefined ? undefined : env[from]; if (v !== undefined) view[to] = v; };
  put('ADO_ORG', s.organization);
  put('ADO_PROJECT', s.project);
  put('ADO_PROJECTS', s.projects);
  return view as T;
}

/** The Azure DevOps settings a product reads: the shared ones, or the names of its own override. Names only, for display. */
export function adoConfigurationSource(project: Pick<ProjectContext, 'adoSettings'>): { source: 'shared' | 'product'; settings: string[] } {
  const s = project.adoSettings;
  return s ? { source: 'product', settings: [s.organization, s.project ?? s.projects!] } : { source: 'shared', settings: ['ADO_ORG', 'ADO_PROJECTS (or ADO_PROJECT)'] };
}

/** Refuses a product whose ADO override is not set, naming its settings (it never uses the shared ones instead). Without an override: nothing to check here. */
export function requireProjectAdo(env: Record<string, string | undefined>, project: ProjectContext): void {
  if (project.legacyNamespace) return;
  const s = project.adoSettings;
  if (!s) return;
  const set = (name: string | undefined) => name !== undefined && (env[name] ?? '').trim() !== '';
  const projectName = s.project ?? s.projects!;
  if (!set(s.organization) || !set(projectName)) throw new ConfigError(`Project "${project.id}" has no Azure DevOps configuration: set ${s.organization} and ${projectName} in .env. A product with its own ADO settings never uses the shared ADO_ORG / ADO_PROJECTS instead.`);
}

/** Loads configuration from non-secret environment variables with bounded, validated values. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env, repoRoot = process.cwd(), project: ProjectContext = defaultProjectContext()): GatekeeperConfig {
  requireProjectAdo(env, project);
  // The project's own ADO target (SM1: unchanged); every other setting is read from `env` as before.
  const adoEnv = projectAdoEnv(env, project);
  const model = (env.SM1_MODEL ?? 'opus').trim();
  if (!/^[A-Za-z0-9._\-\[\]]{1,64}$/.test(model)) throw withSetting(new Error(`${settingLabel(env, 'SM1_MODEL')} has an invalid value: "${model}".`), 'SM1_MODEL');

  const artifactRoot = resolveArtifactRoot(env, repoRoot, project);
  // Milestone R.4: the generic Gatekeeper skills, with the project's knowledge supplied as data.
  const skill = (name: string) => path.join(repoRoot, '.claude', 'skills', name, 'SKILL.md');

  const targets = loadAdoProjects(adoEnv);
  const config: GatekeeperConfig = {
    repoRoot,
    project,
    target: targets[0],
    targets,
    ignoredPlanSettings: legacyPlanSettings(adoEnv),
    artifactRoot,
    skillPath: skill('gatekeeper-analyze'),
    generation: {
      generateSkillPath: skill('gatekeeper-generate'),
      reviewSkillPath: skill('gatekeeper-review'),
      maxTestCases: intFromEnv(env, 'SM1_MAX_TEST_CASES', 40, 1, 150),
      maxRepairAttempts: intFromEnv(env, 'SM1_MAX_REPAIR_ATTEMPTS', 1, 0, 2),
      generateBudgetUsd: numberFromEnv(env, 'SM1_GENERATE_MAX_BUDGET_USD', 5, 0.1, 50),
      reviewBudgetUsd: numberFromEnv(env, 'SM1_REVIEW_MAX_BUDGET_USD', 3, 0.1, 50),
      maxOutputTokens: intFromEnv(env, 'SM1_MAX_OUTPUT_TOKENS', 64_000, 4_000, 128_000),
      maxFieldChars: intFromEnv(env, 'SM1_MAX_SOURCE_FIELD_CHARS', 20_000, 1_000, 200_000),
      maxPackChars: intFromEnv(env, 'SM1_MAX_SOURCE_PACK_CHARS', 400_000, 20_000, 2_000_000),
      allowTicketValues: boolFromEnv(env, 'SM1_ALLOW_TICKET_VALUES', false),
      largeContext: boolFromEnv(env, 'SM1_LARGE_CONTEXT', false),
    },
    claudePath: env.SM1_CLAUDE_PATH?.trim() || undefined,
    model,
    timeoutMs: intFromEnv(env, 'SM1_TIMEOUT_MS', 15 * 60_000, 30_000, 60 * 60_000),
    maxBudgetUsd: numberFromEnv(env, 'SM1_MAX_BUDGET_USD', 5, 0.1, 50),
    maxMcpOutputTokens: intFromEnv(env, 'SM1_MAX_MCP_OUTPUT_TOKENS', 100_000, 10_000, 400_000),
    publish: {
      authorizedReviewers: parseAuthorizedReviewers(env),
      model: (() => {
        const m = (env.SM1_PUBLISH_MODEL ?? 'sonnet').trim();
        if (!/^[A-Za-z0-9._\-\[\]]{1,64}$/.test(m)) throw withSetting(new Error(`${settingLabel(env, 'SM1_PUBLISH_MODEL')} has an invalid value: "${m}".`), 'SM1_PUBLISH_MODEL');
        return m;
      })(),
      budgetUsd: numberFromEnv(env, 'SM1_PUBLISH_MAX_BUDGET_USD', 2, 0.1, 20),
      maxOpsPerSession: intFromEnv(env, 'SM1_PUBLISH_MAX_OPS_PER_SESSION', 10, 1, 25),
      sampleCases: intFromEnv(env, 'SM1_PUBLISH_SAMPLE_CASES', 25, 1, 100),
      defaultLinkRel: (() => {
        // The project profile supplies the default (SM1: related); the setting still overrides it.
        const raw = (env.SM1_DEFAULT_LINK_TYPE ?? project.defaultLinkType).trim().toLowerCase() || project.defaultLinkType;
        if (!(raw in DEFAULT_LINK_TYPES)) throw withSetting(new Error(`${settingLabel(env, 'SM1_DEFAULT_LINK_TYPE')} must be one of ${Object.keys(DEFAULT_LINK_TYPES).join(', ')}; got "${env.SM1_DEFAULT_LINK_TYPE}".`), 'SM1_DEFAULT_LINK_TYPE');
        return DEFAULT_LINK_TYPES[raw];
      })(),
    },
    execution: {
      planSkillPath: skill('gatekeeper-execution-plan'),
      executeSkillPath: skill('gatekeeper-execute'),
      // The project's execution knowledge (SM1: projects/sm1/knowledge/playwright.md, the 4A report).
      playwrightDocPath: project.knowledge.execution[0]?.absolute ?? path.join(project.profileDir, 'knowledge', 'playwright.md'),
    },
    limits: {
      maxDepth: intFromEnv(env, 'SM1_MAX_DEPTH', 2, 1, 3),
      maxWorkItems: intFromEnv(env, 'SM1_MAX_WORK_ITEMS', 100, 5, 300),
      maxSearchCandidates: intFromEnv(env, 'SM1_MAX_SEARCH_CANDIDATES', 30, 0, 100),
      maxCommentItems: intFromEnv(env, 'SM1_MAX_COMMENT_ITEMS', 10, 0, 50),
      maxCandidateSuites: intFromEnv(env, 'SM1_MAX_CANDIDATE_SUITES', 2, 0, 10),
      maxExistingCases: intFromEnv(env, 'SM1_MAX_EXISTING_CASES', 50, 0, 200),
    },
  };
  if (targets.length > 1) {
    // Fail closed: no code path may silently use "the first project". A story's configuration names its own target.
    Object.defineProperty(config, 'target', {
      enumerable: false,
      configurable: true,
      get(): never { throw new Error('Several Azure DevOps projects are configured; the project must come from the story (configForStory).'); },
    });
  }
  // Only the projects listed in ADO_PROJECTS are enabled, so work recorded for any other project is never used.
  if (targets.length > 1 || Boolean(env.ADO_PROJECTS?.trim())) config.multiProject = true;
  return config;
}
