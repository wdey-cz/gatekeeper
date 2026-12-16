import path from 'node:path';
import { ReadOnlyTree } from '../compatibility/fsread';
import type { AdoTarget } from '../../utils/ado/testManagementConfig';
import type { GatekeeperConfig } from './config';
import { InputError, resolveStoryInput, type StoryInput, type StoryScope } from './input';
import { RUN_ID } from './publish/store';

/**
 * Multi-project Azure DevOps targets: which configured project a story belongs to.
 *
 * With one configured project nothing here changes behavior. With several, a story's project is never
 * guessed. It comes from (1) the project recorded in the story's own stored run manifests (`inputProject`,
 * the one authoritative project identifier), checked against (2) an explicit selection (a story URL, or the
 * Workspace header). Evidence that is missing needs an explicit selection; evidence and selection that
 * disagree, runs that disagree with each other, or evidence naming an unconfigured project are refused.
 * Nothing here writes, locks or contacts anything.
 */
export type AdoProjectErrorCode = 'required' | 'mismatch' | 'ambiguous' | 'unconfigured';

export class AdoProjectError extends Error {
  constructor(readonly code: AdoProjectErrorCode, message: string) { super(message); }
}

/** What a story's stored runs say about its ADO project. */
export interface ProjectEvidence {
  runs: number;
  /** Distinct recorded project names (case-insensitive), as recorded. */
  projects: string[];
  /** Runs whose manifest records no usable project. */
  withoutEvidence: number;
}

const PROJECT_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/;

export const findTarget = (targets: readonly AdoTarget[], name: string | null | undefined): AdoTarget | undefined =>
  name ? targets.find((t) => t.project.toLowerCase() === name.trim().toLowerCase()) : undefined;

export const configuredProjectNames = (targets: readonly AdoTarget[]): string => targets.map((t) => t.project).join(', ');

/**
 * Reads the Azure DevOps project recorded by every run of the story (`adoProject` in run.json; `inputProject` in the manifest of a
 * run kept in the earlier analysis-only layout), read-only and contained; links are never followed.
 */
export function readProjectEvidence(artifactRoot: string, storyId: number): ProjectEvidence {
  const tree = new ReadOnlyTree(artifactRoot);
  const storyDir = path.join(artifactRoot, String(storyId));
  const seen = new Map<string, string>();
  let runs = 0;
  let withoutEvidence = 0;
  for (const entry of tree.list(storyDir)) {
    if (entry.kind !== 'dir' || !RUN_ID.test(entry.name)) continue;
    runs += 1;
    const record = tree.json(path.join(entry.abs, 'run.json'));
    const fromRecord = record.state === 'ok' && record.value && typeof record.value === 'object' ? (record.value as Record<string, unknown>).adoProject : undefined;
    const manifest = typeof fromRecord === 'string' ? null : tree.json(path.join(entry.abs, 'manifest.json'));
    const value = typeof fromRecord === 'string' ? fromRecord : manifest && manifest.state === 'ok' && manifest.value && typeof manifest.value === 'object' ? (manifest.value as Record<string, unknown>).inputProject : undefined;
    if (typeof value === 'string' && PROJECT_NAME.test(value.trim())) {
      const name = value.trim();
      if (!seen.has(name.toLowerCase())) seen.set(name.toLowerCase(), name);
    } else withoutEvidence += 1;
  }
  return { runs, projects: [...seen.values()], withoutEvidence };
}

export interface ResolveInput {
  targets: readonly AdoTarget[];
  evidence: ProjectEvidence;
  /** Explicit selection: the project of a story URL, or the Workspace's selected project. */
  selection?: string | null;
}

/** The one target of a story. Throws AdoProjectError rather than guess. */
export function resolveStoryTarget(input: ResolveInput): AdoTarget {
  const { targets, evidence } = input;
  if (targets.length === 0) throw new AdoProjectError('unconfigured', 'No Azure DevOps project is configured.');
  if (targets.length === 1) return targets[0];

  let recorded: AdoTarget | undefined;
  if (evidence.projects.length > 1) {
    throw new AdoProjectError('ambiguous', `The stored runs of this story record different Azure DevOps projects (${evidence.projects.join(', ')}). Nothing is chosen automatically.`);
  }
  if (evidence.projects.length === 1) {
    recorded = findTarget(targets, evidence.projects[0]);
    if (!recorded) throw new AdoProjectError('unconfigured', `The stored runs of this story record project "${evidence.projects[0]}", which is not one of the configured projects (${configuredProjectNames(targets)}).`);
  }

  const selectionName = input.selection?.trim() || null;
  let selected: AdoTarget | undefined;
  if (selectionName) {
    selected = findTarget(targets, selectionName);
    if (!selected) throw new AdoProjectError('unconfigured', `Project "${selectionName}" is not one of the configured projects (${configuredProjectNames(targets)}).`);
  }

  if (recorded && selected && recorded !== selected) {
    throw new AdoProjectError('mismatch', `This story's stored runs belong to project "${recorded.project}", not "${selected.project}".`);
  }
  const target = recorded ?? selected;
  if (!target) {
    const why = evidence.runs > 0 ? 'its stored runs record no project' : 'it has no stored run yet';
    throw new AdoProjectError('required', `Several Azure DevOps projects are configured (${configuredProjectNames(targets)}) and ${why}. Select the project explicitly, for example by opening the story with its full URL.`);
  }
  return target;
}

/**
 * The configuration for one story. With one configured project it is the configuration itself, unchanged.
 * With several, a copy bound to the story's target; `target` and `targets` then name only that project,
 * so the services built from it cannot reach another project.
 */
export function configForStory(config: GatekeeperConfig, storyId: number, selection?: string | null): GatekeeperConfig {
  if (config.targets.length <= 1) return config;
  const target = resolveStoryTarget({ targets: config.targets, evidence: readProjectEvidence(config.artifactRoot, storyId), selection });
  return configForTarget(config, target);
}

export function configForTarget(config: GatekeeperConfig, target: AdoTarget): GatekeeperConfig {
  if (!config.targets.some((t) => t.project === target.project)) throw new AdoProjectError('unconfigured', 'The project is not one of the configured projects.');
  // `target` is deliberately a non-enumerable, throwing property on a multi-project configuration, so the spread skips it.
  return { ...config, target, targets: [target], multiProject: true };
}

/**
 * The configuration for the publishing routes of a story whose destination project is chosen explicitly (it may differ from the project
 * the story was generated under). Like `configForTarget`, plus `publicationDestination`, which lets the publication services load a run
 * recorded under another project. Every other check, including the binding of a destination selection to its connection, is unchanged.
 */
export function configForDestination(config: GatekeeperConfig, target: AdoTarget): GatekeeperConfig {
  return { ...configForTarget(config, target), publicationDestination: true };
}

/** The scope that story input is parsed against: the one target, or (several projects) the list of names. */
export function storyScopeOf(config: GatekeeperConfig): StoryScope {
  if (config.targets.length > 1) return { organization: config.targets[0].organization, project: '', projects: config.targets.map((t) => t.project) };
  return config.targets[0];
}

export interface ResolvedStory { input: StoryInput; config: GatekeeperConfig }

/**
 * Story input of a console command, resolved to its own project and configuration.
 *
 * - One configured project: exactly the previous behavior (the configuration is returned unchanged).
 * - Several: 'create' (analyze, generate, run) needs a full story URL; 'existing' (review, publish, execute,
 *   results, report) also accepts a bare ID, but only when the project recorded in the story's stored runs
 *   settles it. A URL's project must agree with that record. Nothing is guessed.
 */
export function resolveStoryForCommand(
  args: readonly string[], config: GatekeeperConfig, mode: 'create' | 'existing',
  repoRoot = process.cwd(), env: NodeJS.ProcessEnv = process.env,
): ResolvedStory {
  if (config.targets.length <= 1) return { input: resolveStoryInput(args, config.target, repoRoot, env), config };
  const scope = storyScopeOf(config);
  const raw = args.length === 1 ? args[0].trim() : '';
  if (mode === 'existing' && /^\d+$/.test(raw)) {
    const storyId = Number(raw);
    if (!Number.isSafeInteger(storyId) || storyId <= 0) throw new InputError('Story ID must be a positive safe integer.');
    const target = resolveStoryTarget({ targets: config.targets, evidence: readProjectEvidence(config.artifactRoot, storyId) });
    return { input: { storyId, source: 'id', project: target.project }, config: configForTarget(config, target) };
  }
  const input = resolveStoryInput(args, scope, repoRoot, env);
  const target = resolveStoryTarget({ targets: config.targets, evidence: readProjectEvidence(config.artifactRoot, input.storyId), selection: input.project });
  return { input: { ...input, project: target.project }, config: configForTarget(config, target) };
}
