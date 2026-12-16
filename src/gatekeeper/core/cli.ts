import { analyzeStory } from './analyze';
import { loadConfig, frameworkEnvSources } from './config';
import { AdoProjectError, resolveStoryForCommand } from './adoTargets';
import { InputError, STORY_ENV } from './input';
import { generateForStory, type PipelineCommand } from './pipeline';
import { ExecutableNotFoundError } from './runtime/executable';
import { SkillError } from './prompt';
import { ResourceError } from './resources/service';
import { PRODUCT_NAME } from '../identity';

const USAGE = [
  'Usage (Windows PowerShell uses npm.cmd; elsewhere npm):',
  '  npm.cmd run sm1:analyze  -- <story-id-or-url>   requirement analysis only      (gatekeeper analyze)',
  '  npm.cmd run sm1:generate -- <story-id-or-url>   fresh analysis + test design + independent review (gatekeeper generate)',
  '  npm.cmd run sm1          -- <story-id-or-url>   all implemented stages, full analysis report (gatekeeper run)',
  `  Without a story argument, ${STORY_ENV} (environment or .env) is used.`,
].join('\n');

export const EXIT = { complete: 0, failed: 1, invalid: 2, incomplete: 3, usage: 64 } as const;
export const COMMANDS = ['analyze', 'generate', 'sm1'] as const;
type Command = (typeof COMMANDS)[number];

const FALLBACK: Record<Command, string> = {
  analyze: '/sm1-analyze',
  generate: '/sm1-analyze then /sm1-generate',
  sm1: '/sm1-analyze then /sm1-generate',
};

export interface GatekeeperCliDeps {
  /** Repository root. Defaults to the current directory, which is what the npm scripts use. */
  repoRoot?: string;
  /** Milestone R.4: the selected project (default: the registry's default project, SM1). */
  project?: import('../projects/context').ProjectContext;
  env?: NodeJS.ProcessEnv;
  out?: (text: string) => void;
  err?: (text: string) => void;
  /** Injected by tests; default to the real analysis and generation pipelines. */
  analyze?: typeof analyzeStory;
  generate?: typeof generateForStory;
}

/** @deprecated Use GatekeeperCliDeps. */
export type Sm1CliDeps = GatekeeperCliDeps;

/**
 * The analyze / generate / sm1 commands (npm run sm1:*, gatekeeper analyze|generate|run). Importing this
 * module does nothing; the npm scripts run it directly through the require.main block below.
 */
export async function runGatekeeperCli(argv: readonly string[], deps: GatekeeperCliDeps = {}): Promise<number> {
  const out = deps.out ?? ((t: string) => { process.stdout.write(t); });
  const err = deps.err ?? ((t: string) => { process.stderr.write(t); });
  const repoRoot = deps.repoRoot ?? process.cwd();
  const env = deps.env ?? process.env;
  const [command, ...rest] = argv;
  if (!COMMANDS.includes(command as Command)) {
    err(`Unknown or missing command "${command ?? ''}".\n${USAGE}\n`);
    return EXIT.usage;
  }
  const cmd = command as Command;
  let input;
  let config;
  try {
    // Several configured projects: creating a run needs the story's full URL, and the project comes from it.
    ({ input, config } = resolveStoryForCommand(rest, loadConfig(frameworkEnvSources(repoRoot, env), repoRoot, deps.project), 'create', repoRoot, env));
  } catch (error) {
    if (!(error instanceof InputError) && !(error instanceof Error)) throw error;
    err(`${error.message}\n${USAGE}\n`);
    return EXIT.usage;
  }

  const what = cmd === 'analyze' ? 'analysis' : 'analysis, test design and independent review';
  out(`${PRODUCT_NAME} ${cmd === 'sm1' ? 'run' : cmd} (project ${config.project.displayName}): story ${input.storyId}${input.source === 'env' ? ` (from ${STORY_ENV})` : ''} (read-only; nothing is uploaded or executed). Running ${what} in headless Claude sessions; this can take several minutes...\n`);
  try {
    const result = cmd === 'analyze'
      ? await (deps.analyze ?? analyzeStory)(input, config)
      : await (deps.generate ?? generateForStory)(input, config, cmd as PipelineCommand);
    out(`\n${result.report}`);
    // R.8B-B1: only accepted, selected resources are ever used; the line appears only when some applied.
    if (result.resources) out(`\nSupplementary resources: ${result.resources.resources} accepted resource(s) frozen in ${result.resources.file} (digest ${result.resources.digest.slice(0, 12)})${result.resources.excluded ? `; ${result.resources.excluded} selected resource(s) excluded (see the snapshot)` : ''}.\n`);
    const reasons = 'statusReasons' in result && result.statusReasons.length ? ` (${result.statusReasons.join('; ')})` : '';
    out(`\nResult: ${result.status.toUpperCase()}${reasons}${result.artifactDir ? ` | artifacts: ${result.artifactDir}` : ''}\n`);
    // A run that waits for answers is not finished: exit code 3 (incomplete), like any run that needs a person.
    if (result.status === 'needs_input') out(`This run is waiting for answers to its questions. Answer them in the Workspace (Generate), then retry the run.\n`);
    return EXIT[result.status === 'needs_input' ? 'incomplete' : result.status];
  } catch (error) {
    if (error instanceof ExecutableNotFoundError || error instanceof SkillError) {
      err(`${error.message}\nInterim fallback: run ${FALLBACK[cmd]} ${input.storyId} in Claude Code (VS Code).\n`);
      return EXIT.failed;
    }
    if (error instanceof AdoProjectError) {
      err(`${error.message}\n`);
      return EXIT.failed;
    }
    if (error instanceof ResourceError) {
      err(`Supplementary resources: ${error.message}\nNo Claude session was started. Adjust the story's resources in the Workspace (Analyze or Generate tab).\n`);
      return EXIT.failed;
    }
    throw error;
  }
}

/** @deprecated Use runGatekeeperCli. */
export const runSm1Cli = runGatekeeperCli;

/**
 * Direct execution. Milestone R.5: the legacy entry point src/sm1/cli.ts forwards here, so the npm
 * scripts behave exactly as before. Importing this module runs nothing.
 */
export function main(): void {
  runGatekeeperCli(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (error: unknown) => {
      process.stderr.write(`Unexpected error: ${(error as Error)?.stack ?? String(error)}\n`);
      process.exitCode = 1;
    },
  );
}

if (require.main === module) main();
