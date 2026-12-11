import { readEnvSources } from '../../utils/ado/testManagementConfig';

/** Where stories are accepted from: ADO_ORG and ADO_PROJECT (see .env.example). */
export interface StoryScope {
  organization: string;
  project: string;
  /**
   * Several configured projects (ADO_PROJECT lists more than one). Then `project` is not used: a bare ID is
   * refused (the project is never guessed) and a URL must name one of these projects.
   */
  projects?: readonly string[];
}

const isMulti = (scope: StoryScope): boolean => (scope.projects?.length ?? 0) > 1;

export interface StoryInput {
  storyId: number;
  /** env: taken from ADO_STORY because no story argument was given. */
  source: 'id' | 'url' | 'env';
  /** Always the configured ADO_PROJECT: a bare ID means that project, and a URL must name it. */
  project: string;
}

export class InputError extends Error {}

const MAX_INPUT_LENGTH = 300;

/**
 * Accepts exactly one positive safe integer ID, or a canonical ADO work item URL for the configured
 * organization and project. Everything else is rejected, never guessed.
 */
export function parseStoryInput(args: readonly string[], scope: StoryScope): StoryInput {
  if (args.length !== 1) {
    throw new InputError(`Expected exactly one story ID or URL; got ${args.length} arguments.`);
  }
  const raw = args[0].trim();
  if (raw.length === 0 || raw.length > MAX_INPUT_LENGTH) throw new InputError('Story input is empty or too long.');

  if (/^\d+$/.test(raw)) {
    if (isMulti(scope)) {
      throw new InputError(`Several Azure DevOps projects are configured (${scope.projects!.join(', ')}); use the full story URL so the project is not guessed.`);
    }
    return { storyId: toId(raw), source: 'id', project: scope.project };
  }

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new InputError('Story input is neither a positive integer ID nor a valid URL.');
  }
  if (url.protocol !== 'https:') throw new InputError('Only https URLs are accepted.');
  if (url.username || url.password) throw new InputError('URLs containing credentials are rejected.');
  if (url.port) throw new InputError('URLs with an explicit port are rejected.');
  if (url.hostname.toLowerCase() !== 'dev.azure.com') {
    throw new InputError(`Host "${url.hostname}" is not approved; expected dev.azure.com.`);
  }
  const segments = url.pathname.split('/').filter((s) => s.length > 0).map((s) => decodeURIComponent(s));
  // Expected: /<org>/<project>/_workitems/edit/<id>
  if (segments.length !== 5) throw new InputError('URL path must be /<org>/<project>/_workitems/edit/<id>.');
  const [org, project, workitems, edit, id] = segments;
  if (org.toLowerCase() !== scope.organization.toLowerCase()) {
    throw new InputError(`Organization "${org}" is not the configured ADO_ORG (${scope.organization}).`);
  }
  let resolvedProject = scope.project;
  if (isMulti(scope)) {
    const match = scope.projects!.find((p) => p.toLowerCase() === project.toLowerCase());
    if (!match) throw new InputError(`Project "${project}" is not one of the configured ADO_PROJECT projects (${scope.projects!.join(', ')}). Only the projects enabled in ADO_PROJECTS are accepted.`);
    resolvedProject = match;
  } else if (project.toLowerCase() !== scope.project.toLowerCase()) {
    throw new InputError(`Project "${project}" is not the configured ADO_PROJECT (${scope.project}). Only the projects enabled in the configuration (ADO_PROJECTS, or ADO_PROJECT) are accepted.`);
  }
  if (workitems.toLowerCase() !== '_workitems' || edit.toLowerCase() !== 'edit') {
    throw new InputError('URL path must be /<org>/<project>/_workitems/edit/<id>.');
  }
  if (!/^\d+$/.test(id)) throw new InputError('Work item ID in URL must be a positive integer.');
  return { storyId: toId(id), source: 'url', project: resolvedProject };
}

/** Name of the variable that holds the current example story (environment or git-ignored .env). */
export const STORY_ENV = 'ADO_STORY';

/**
 * Reads only ADO_STORY from the environment or .env; nothing else from that file is kept. Returns null
 * when it is not set. The value is validated exactly like a command-line argument.
 */
export function storyFromEnv(scope: StoryScope, repoRoot = process.cwd(), env: NodeJS.ProcessEnv = process.env): StoryInput | null {
  const raw = (env[STORY_ENV] ?? readEnvSources(repoRoot, {})[STORY_ENV] ?? '').trim();
  if (raw === '') return null;
  try {
    return { ...parseStoryInput([raw], scope), source: 'env' };
  } catch (error) {
    throw new InputError(`${STORY_ENV} is not a valid story: ${(error as Error).message}`);
  }
}

/** One story argument, or ADO_STORY when no argument is given. */
export function resolveStoryInput(args: readonly string[], scope: StoryScope, repoRoot = process.cwd(), env: NodeJS.ProcessEnv = process.env): StoryInput {
  if (args.length === 0) {
    const fromEnv = storyFromEnv(scope, repoRoot, env);
    if (fromEnv) return fromEnv;
    throw new InputError(`Give a story ID or URL, or set ${STORY_ENV}.`);
  }
  return parseStoryInput(args, scope);
}

function toId(digits: string): number {
  const value = Number(digits);
  if (!Number.isSafeInteger(value) || value <= 0) throw new InputError('Story ID must be a positive safe integer.');
  return value;
}

export function canonicalStoryUrl(id: number, scope: StoryScope): string {
  if (isMulti(scope) || scope.project === '') throw new InputError('A story URL needs one project; several are configured.');
  return `https://dev.azure.com/${encodeURIComponent(scope.organization)}/${encodeURIComponent(scope.project)}/_workitems/edit/${id}`;
}
