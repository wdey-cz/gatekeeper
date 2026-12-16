import path from 'node:path';
import { DEFAULT_PROJECT, PRODUCT_DESCRIPTION, PRODUCT_NAME, PROJECTS, ProjectError, productVersion, resolveProject, type ProjectIdentity } from './identity';
import type { ProjectContext } from './projects/context';
import { realProjectRegistry } from './projects/registry';
import { capabilityOf, CapabilityError } from './core/capabilities';
import { PROJECT_IMPLEMENTATIONS } from '../projects/implementations';

/**
 * Gatekeeper unified CLI (Milestone R.1). A thin dispatcher: it parses the command, resolves the project,
 * converts --story into the positional form the existing handlers expect and delegates to the existing
 * handlers, returning their exit codes unchanged. It contains no analysis, generation, publication,
 * execution or Workspace logic of its own.
 *
 * Importing this module loads no handler and starts nothing: handlers are loaded only when their
 * command runs. The repository root is passed explicitly; the working directory is never changed.
 */

export const GK_EXIT = { ok: 0, failure: 1, usage: 64 } as const;

export interface GatekeeperIo { out: (text: string) => void; err: (text: string) => void }

export interface CommandContext {
  repoRoot: string;
  /** The user's working directory, for relative file arguments. */
  cwd: string;
  env: NodeJS.ProcessEnv;
  io: GatekeeperIo;
  project: ProjectIdentity;
  /** Milestone R.4: the validated, immutable context of the selected project, passed to every handler. */
  projectContext: ProjectContext;
}

/** One function per delegated handler. Tests replace them; the defaults load the existing modules lazily. */
/** doctor options: plain diagnostics, or the read-only artifact inspection (Milestone R.3). */
export interface DoctorOptions { json: boolean; artifacts?: boolean; snapshot?: boolean; storyId?: number; runId?: string }

export interface Handlers {
  sm1: (argv: string[], ctx: CommandContext) => Promise<number>;
  review: (argv: string[], ctx: CommandContext) => Promise<number>;
  publish: (argv: string[], ctx: CommandContext) => Promise<number>;
  execute: (argv: string[], ctx: CommandContext) => Promise<number>;
  browserCheck: (ctx: CommandContext) => Promise<number>;
  workspace: (ctx: CommandContext, opts: { dev: boolean; open: boolean }) => Promise<number>;
  ado: (argv: string[], ctx: CommandContext) => Promise<number>;
  results: (argv: string[], ctx: CommandContext) => Promise<number>;
  report: (argv: string[], ctx: CommandContext) => Promise<number>;
  doctor: (ctx: CommandContext, opts: DoctorOptions) => Promise<number>;
}

/* eslint-disable @typescript-eslint/no-require-imports */
export const defaultHandlers: Handlers = {
  sm1: (argv, ctx) => (require('./core/cli') as typeof import('./core/cli')).runGatekeeperCli(argv, { repoRoot: ctx.repoRoot, env: ctx.env, out: ctx.io.out, err: ctx.io.err, project: ctx.projectContext }),
  review: (argv, ctx) => (require('./core/publish/cli') as typeof import('./core/publish/cli')).runWorkspaceCli(argv, ctx.io, { repoRoot: ctx.repoRoot, env: ctx.env, project: ctx.projectContext }),
  publish: (argv, ctx) => (require('./core/publish/cli') as typeof import('./core/publish/cli')).runPublishCli(argv, ctx.io, { repoRoot: ctx.repoRoot, env: ctx.env, project: ctx.projectContext }),
  execute: (argv, ctx) => (require('./core/execution/cli') as typeof import('./core/execution/cli')).executeCliWithSignals(argv, {
    repoRoot: ctx.repoRoot, env: ctx.env, project: ctx.projectContext, print: (l) => ctx.io.out(`${l}\n`), error: (l) => ctx.io.err(`${l}\n`),
  }),
  // R.5: resolved through the narrow capability registry, so the dispatcher names no project.
  browserCheck: (ctx) => capabilityOf(PROJECT_IMPLEMENTATIONS, ctx.projectContext, 'browserCheck')({ repoRoot: ctx.repoRoot, env: ctx.env, project: ctx.projectContext }),
  // Startup errors (for example a configuration conflict) are reported like npm run sm1:ui reports them.
  workspace: (ctx, opts) => (require('./core/server/main') as typeof import('./core/server/main')).startWorkspace({ repoRoot: ctx.repoRoot, dev: opts.dev, open: opts.open, project: ctx.projectContext }).catch((error: unknown) => {
    ctx.io.err(`${PRODUCT_NAME} Workspace failed to start: ${error instanceof Error ? error.message : String(error)}\n`);
    return GK_EXIT.failure;
  }),
  ado: (argv, ctx) => {
    const { readEnvSources } = require('../utils/ado/testManagementConfig') as typeof import('../utils/ado/testManagementConfig');
    return (require('../utils/ado/testManagementCli') as typeof import('../utils/ado/testManagementCli')).runCli(argv, ctx.io, { env: readEnvSources(ctx.repoRoot, ctx.env) });
  },
  results: (argv, ctx) => (require('./results') as typeof import('./results')).runResultsCli(argv, { repoRoot: ctx.repoRoot, env: ctx.env, io: ctx.io, projectContext: ctx.projectContext }),
  report: (argv, ctx) => (require('./report') as typeof import('./report')).runReportCli(argv, { repoRoot: ctx.repoRoot, env: ctx.env, io: ctx.io, projectContext: ctx.projectContext }),
  doctor: (ctx, opts) => (opts.artifacts
    ? (require('./compatibility/cli') as typeof import('./compatibility/cli')).runArtifactsDoctor({ repoRoot: ctx.repoRoot, env: ctx.env, io: ctx.io, project: ctx.project, projectContext: ctx.projectContext, json: opts.json, snapshot: opts.snapshot, storyId: opts.storyId, runId: opts.runId })
    : (require('./doctor') as typeof import('./doctor')).runDoctor({ repoRoot: ctx.repoRoot, env: ctx.env, io: ctx.io, project: ctx.project, projectContext: ctx.projectContext, json: opts.json })),
};
/* eslint-enable @typescript-eslint/no-require-imports */

// ---------------------------------------------------------------- command catalogue

interface CommandSpec {
  name: string;
  summary: string;
  usage: string;
  legacy: string;
  /** Value options of the delegated handler, to tell positional arguments from option values. */
  valueOptions?: readonly string[];
  /** Index of the story among the positional arguments, or null when the command takes no story. */
  storyIndex: number | null;
}

const EXECUTE_VALUE_OPTIONS = ['--run', '--execution', '--cases', '--retry', '--actor'];
const RESULTS_VALUE_OPTIONS = ['--run', '--execution', '--attempt'];
const REPORT_VALUE_OPTIONS = RESULTS_VALUE_OPTIONS;
/** Mirrors VALUE_OPTS of src/sm1/publish/cli.ts (a test asserts they stay equal). */
export const REVIEW_PUBLISH_VALUE_OPTIONS = ['--run', '--case', '--file', '--reason', '--expected-revision', '--expected-case-revision', '--expected-hash', '--note', '--finding', '--kind', '--rationale', '--revision', '--suite', '--new-suite', '--parent', '--configurations', '--publication', '--plan-sha', '--approve-extend', '--approve-link', '--confirm-suite'];
const PUBLISH_SUBCOMMANDS = ['preview', 'approve', 'apply', 'status'];
export const REVIEW_SUBCOMMANDS = ['list-runs', 'init', 'show', 'edit', 'add-case', 'exclude', 'restore', 'ready', 'approve', 'revoke', 'resolve', 'reassess', 'review', 'audit'];
export const ADO_SUBCOMMANDS = ['list-suites', 'create-suite', 'add-cases', 'get-points', 'update-outcome'];

export const COMMANDS: readonly CommandSpec[] = [
  { name: 'analyze', summary: 'Requirement analysis of one story (read-only)', usage: 'gatekeeper analyze <story-id-or-url> | --story <id-or-url>', legacy: 'npm run sm1:analyze -- <story>', storyIndex: 0 },
  { name: 'generate', summary: 'Fresh analysis, test design and independent review', usage: 'gatekeeper generate <story-id-or-url> | --story <id-or-url>', legacy: 'npm run sm1:generate -- <story>', storyIndex: 0 },
  { name: 'run', summary: 'All implemented pipeline stages with the full analysis report (no execution, no publication)', usage: 'gatekeeper run <story-id-or-url> | --story <id-or-url>', legacy: 'npm run sm1 -- <story>', storyIndex: 0 },
  { name: 'review', summary: 'Console review workspace (cases, findings, approvals)', usage: `gatekeeper review <${REVIEW_SUBCOMMANDS.join('|')}> <story> [--run <runId>] ...`, legacy: 'npm run sm1:workspace -- <subcommand> <story> ...', valueOptions: REVIEW_PUBLISH_VALUE_OPTIONS, storyIndex: 1 },
  { name: 'publish', summary: 'Publication of approved cases to Azure DevOps (preview by default)', usage: `gatekeeper publish [${PUBLISH_SUBCOMMANDS.join('|')}] <story> [--run <runId>] [--publication <id>] [--apply] ...`, legacy: 'npm run sm1:publish -- [subcommand] <story> ...', valueOptions: REVIEW_PUBLISH_VALUE_OPTIONS, storyIndex: 0 },
  { name: 'execute', summary: 'Executes the approved cases of one approved plan in Microsoft Edge', usage: 'gatekeeper execute <story> [--run <runId>] [--execution <id>] [--cases TC-001,...] [--retry <X001>] [--list]', legacy: 'npm run sm1:execute -- <story> ...', valueOptions: EXECUTE_VALUE_OPTIONS, storyIndex: 0 },
  { name: 'results', summary: 'Read-only inspection of execution results', usage: 'gatekeeper results <story> [--run <runId>] [--execution <id> [--attempt <X001>]] [--json]', legacy: '(new; Workspace Execute tab)', valueOptions: RESULTS_VALUE_OPTIONS, storyIndex: 0 },
  { name: 'report', summary: 'Consolidated QA report (PDF) of one run, generated locally from the stored records', usage: 'gatekeeper report <story> [--run <runId>] [--execution <id> [--attempt <X001>]] [--json]', legacy: '(new; Workspace Results tab)', valueOptions: REPORT_VALUE_OPTIONS, storyIndex: 0 },
  { name: 'browser-check', summary: 'Read-only Playwright MCP discovery against Devtest (opens Edge)', usage: 'gatekeeper browser-check', legacy: 'npm run sm1:browser-check', storyIndex: null },
  { name: 'workspace', summary: 'Starts the Gatekeeper Workspace (local web UI, 127.0.0.1 only)', usage: 'gatekeeper workspace [--dev] [--open]', legacy: 'npm run sm1:ui (--dev: npm run sm1:ui:dev)', storyIndex: null },
  { name: 'ado', summary: 'Azure DevOps test management utility (dry run unless --apply and ADO_ALLOW_WRITES)', usage: `gatekeeper ado <${ADO_SUBCOMMANDS.join('|')}> [options]`, legacy: 'npm run ado:<subcommand> -- [options]', storyIndex: null },
  { name: 'doctor', summary: 'Read-only local configuration and runtime diagnostics', usage: 'gatekeeper doctor [--json]  |  gatekeeper doctor --artifacts [--snapshot] [--json] [--story <id> [--run <runId>]]', legacy: '(new)', storyIndex: null },
  { name: 'project', summary: 'Registered projects (list only; R.4: from the validated project registry)', usage: 'gatekeeper project list [--json]', legacy: '(new)', storyIndex: null },
];

/** Planned capabilities: listed in help, never simulated. */
export const PLANNED: Readonly<Record<string, string>> = {
  plan: 'Execution planning from the console is planned. Create and approve execution plans in the Gatekeeper Workspace Execute tab (gatekeeper workspace).',
  defects: 'Defect intelligence is planned for a later milestone.',
  'publish-results': 'There is no console command for result publication: publish the Passed and Failed outcomes of a selected execution attempt from the Workspace Results tab (Milestone 4B.4).',
  'project add': 'Runtime project registration is not supported: a project is registered only in reviewed code, with its trusted policy (see docs/gatekeeper/R4_IMPLEMENTATION.md).',
  'project use': 'There is no active-project state to switch: select the project for each command with --project <id> (default: the registry default).',
};

const commandSpec = (name: string): CommandSpec | undefined => COMMANDS.find((c) => c.name === name);

export function helpText(repoRoot: string): string {
  const width = Math.max(...COMMANDS.map((c) => c.name.length)) + 2;
  return [
    `${PRODUCT_NAME} ${productVersion(repoRoot)} - ${PRODUCT_DESCRIPTION}`,
    `Project: ${DEFAULT_PROJECT.displayName} (applications ${DEFAULT_PROJECT.applications.join(', ')})`,
    '',
    `Usage: gatekeeper <command> [arguments] [--project ${DEFAULT_PROJECT.id}]`,
    '       (PowerShell: .\\gatekeeper.cmd <command> ...; from another folder: <repository>\\gatekeeper.cmd <command> ...)',
    '',
    'Commands:',
    ...COMMANDS.map((c) => `  ${c.name.padEnd(width)}${c.summary}`),
    '',
    'Planned (not available yet; they exit with code 64 and change nothing):',
    ...Object.keys(PLANNED).map((p) => `  ${p}`),
    '',
    'Options:',
    '  --story <id-or-url>   story for analyze, generate, run, review, publish, execute, results and report (same as the positional story)',
    `  --project <id>        project (default: ${DEFAULT_PROJECT.id}; registered: ${PROJECTS.map((p) => p.id).join(', ')}; unknown IDs are refused)`,
    '  -h, --help            help (gatekeeper <command> --help for one command)',
    '  -v, --version         version',
    '',
    'Legacy npm scripts (unchanged):',
    ...COMMANDS.map((c) => `  ${c.name.padEnd(width)}${c.legacy}`),
    '',
    'Exit codes are those of the delegated command; Gatekeeper itself uses 0 ok, 1 failure, 64 usage.',
    'Approvals are never given implicitly: review and execution approvals come from a person, publication',
    'writes need an approved plan, --apply and ADO_ALLOW_WRITES=true. See README.md.',
  ].join('\n');
}

function commandHelp(spec: CommandSpec): string {
  return [`${spec.summary}`, '', `Usage: ${spec.usage}`, `Legacy equivalent: ${spec.legacy}`, '', 'Common options: --project sm1 (default)'].join('\n');
}

// ---------------------------------------------------------------- argument handling

export class GatekeeperUsageError extends Error {}

/** Removes --project/--story (both "--x v" and "--x=v") and -h/--help; everything else is kept in order. */
export function extractGlobalOptions(argv: readonly string[]): { rest: string[]; project?: string; story?: string; help: boolean } {
  const rest: string[] = [];
  let project: string | undefined;
  let story: string | undefined;
  let help = false;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const take = (name: string): string => {
      if (a.startsWith(`${name}=`)) return a.slice(name.length + 1);
      const v = argv[i + 1];
      if (v === undefined || v.startsWith('--')) throw new GatekeeperUsageError(`${name} needs a value.`);
      i += 1;
      return v;
    };
    if (a === '--project' || a.startsWith('--project=')) {
      if (project !== undefined) throw new GatekeeperUsageError('--project was given more than once.');
      project = take('--project');
    } else if (a === '--story' || a.startsWith('--story=')) {
      if (story !== undefined) throw new GatekeeperUsageError('--story was given more than once.');
      story = take('--story');
    } else if (a === '--help' || a === '-h') help = true;
    else rest.push(a);
  }
  return { rest, project, story, help };
}

/** Indexes (into argv) of the positional arguments, skipping the values of value options. */
export function positionalIndexes(argv: readonly string[], valueOptions: readonly string[] = []): number[] {
  const out: number[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (valueOptions.includes(argv[i])) { i += 1; continue; }
    if (!argv[i].startsWith('--')) out.push(i);
  }
  return out;
}

/** Comparable story identity: the numeric ID of a bare ID or a work item URL, else the trimmed text. */
export function storyKey(raw: string): string {
  const t = raw.trim();
  if (/^\d+$/.test(t)) return String(Number(t));
  try {
    const m = /\/_workitems\/edit\/(\d+)\/?$/i.exec(new URL(t).pathname);
    if (m) return String(Number(m[1]));
  } catch { /* not a URL */ }
  return t;
}

/** Puts a --story value into the handler's positional story slot, rejecting a conflicting positional. */
export function applyStory(spec: CommandSpec, argv: string[], story: string | undefined): string[] {
  if (story === undefined) return argv;
  if (spec.storyIndex === null) throw new GatekeeperUsageError(`gatekeeper ${spec.name} does not take a story.`);
  if (!story.trim()) throw new GatekeeperUsageError('--story needs a value.');
  const positions = positionalIndexes(argv, spec.valueOptions);
  let slot = spec.storyIndex;
  // publish: the subcommand is optional, so the story is the first positional after it.
  if (spec.name === 'publish' && positions.length && PUBLISH_SUBCOMMANDS.includes(argv[positions[0]])) slot = 1;
  if (positions.length > slot) {
    const given = argv[positions[slot]];
    if (storyKey(given) !== storyKey(story)) throw new GatekeeperUsageError(`Conflicting stories: positional "${given}" and --story "${story}".`);
    return argv;
  }
  if (spec.storyIndex > positions.length) throw new GatekeeperUsageError(`gatekeeper ${spec.name}: give the subcommand before the story.`);
  // Insert right after the last positional so it lands in the story slot.
  const at = positions.length ? positions[positions.length - 1] + 1 : 0;
  return [...argv.slice(0, at), story, ...argv.slice(at)];
}

/** Makes --file values absolute against the user's working directory (handlers resolve against the repository). */
export function absolutizeFileArgs(argv: readonly string[], cwd: string): string[] {
  return argv.map((a, i) => (i > 0 && argv[i - 1] === '--file' && !a.startsWith('--') ? path.resolve(cwd, a) : a));
}

// ---------------------------------------------------------------- dispatcher

export interface RunOptions {
  repoRoot: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  io?: GatekeeperIo;
  handlers?: Partial<Handlers>;
}

export async function runGatekeeper(argv: readonly string[], opts: RunOptions): Promise<number> {
  const io = opts.io ?? { out: (t) => { process.stdout.write(t); }, err: (t) => { process.stderr.write(t); } };
  const handlers: Handlers = { ...defaultHandlers, ...opts.handlers };
  const usage = (message: string): number => { io.err(`gatekeeper: ${message}\nRun "gatekeeper --help" for the command list.\n`); return GK_EXIT.usage; };

  const [first, ...afterFirst] = argv;
  if (first === undefined || first === 'help' || first === '--help' || first === '-h') {
    if (first === 'help' && afterFirst[0] && commandSpec(afterFirst[0])) { io.out(`${commandHelp(commandSpec(afterFirst[0])!)}\n`); return GK_EXIT.ok; }
    io.out(`${helpText(opts.repoRoot)}\n`);
    return first === undefined ? GK_EXIT.usage : GK_EXIT.ok;
  }
  if (first === '--version' || first === '-v' || first === 'version') { io.out(`${PRODUCT_NAME} ${productVersion(opts.repoRoot)}\n`); return GK_EXIT.ok; }

  const sub = afterFirst[0];
  const plannedKey = first === 'project' && sub && PLANNED[`project ${sub}`] ? `project ${sub}` : PLANNED[first] ? first : null;
  if (plannedKey) { io.err(`gatekeeper ${plannedKey} is not available yet. ${PLANNED[plannedKey]}\n`); return GK_EXIT.usage; }
  const spec = commandSpec(first);
  if (!spec) return usage(first.startsWith('-') ? `unknown option "${first}" (put options after the command).` : `unknown command "${first}".`);

  let parsed: ReturnType<typeof extractGlobalOptions>;
  let project: ProjectIdentity;
  try {
    parsed = extractGlobalOptions(afterFirst);
    project = resolveProject(parsed.project);
  } catch (e) {
    if (e instanceof GatekeeperUsageError || e instanceof ProjectError) return usage(e.message);
    throw e;
  }
  if (parsed.help) { io.out(`${commandHelp(spec)}\n`); return GK_EXIT.ok; }

  let args: string[];
  // doctor takes --story only as an artifact selection (--artifacts), validated in its own case below.
  try { args = spec.name === 'doctor' ? parsed.rest : applyStory(spec, parsed.rest, parsed.story); } catch (e) {
    if (e instanceof GatekeeperUsageError) return usage(e.message);
    throw e;
  }
  // Milestone R.4: the validated, immutable project context (no global active project; one per command).
  const projectContext = realProjectRegistry().resolve(project.id);
  const ctx: CommandContext = { repoRoot: opts.repoRoot, cwd: opts.cwd ?? process.cwd(), env: opts.env ?? process.env, io, project, projectContext };
  const noArgs = (): string | null => (args.length ? `gatekeeper ${spec.name} takes no arguments (got ${args.join(' ')}).` : null);

  switch (spec.name) {
    case 'analyze': return handlers.sm1(['analyze', ...args], ctx);
    case 'generate': return handlers.sm1(['generate', ...args], ctx);
    case 'run': return handlers.sm1(['sm1', ...args], ctx);
    case 'review': return handlers.review(absolutizeFileArgs(args, ctx.cwd), ctx);
    case 'publish': return handlers.publish(absolutizeFileArgs(args, ctx.cwd), ctx);
    case 'execute': return handlers.execute(args, ctx);
    case 'results': return handlers.results(args, ctx);
    case 'report': return handlers.report(args, ctx);
    case 'browser-check': {
      const m = noArgs();
      if (m) return usage(m);
      // R.5: a project without the capability (or without a registered implementation) is a usage error.
      try { return await handlers.browserCheck(ctx); } catch (e) { if (e instanceof CapabilityError) return usage(e.message); throw e; }
    }
    case 'workspace': {
      const dev = args.includes('--dev');
      const open = args.includes('--open');
      const other = args.filter((a) => a !== '--dev' && a !== '--open');
      return other.length ? usage(`gatekeeper workspace accepts only --dev and --open (got ${other.join(' ')}).`) : handlers.workspace(ctx, { dev, open });
    }
    case 'ado': {
      if (!args.length || !ADO_SUBCOMMANDS.includes(args[0])) return usage(`gatekeeper ado needs a subcommand: ${ADO_SUBCOMMANDS.join(', ')}.`);
      return handlers.ado(args, ctx);
    }
    case 'doctor': {
      let json = false;
      let artifacts = false;
      let snapshot = false;
      let runId: string | undefined;
      const other: string[] = [];
      for (let i = 0; i < args.length; i += 1) {
        const a = args[i];
        if (a === '--json') json = true;
        else if (a === '--artifacts') artifacts = true;
        else if (a === '--snapshot') snapshot = true;
        else if (a === '--run' || a.startsWith('--run=')) {
          if (runId !== undefined) return usage('--run was given more than once.');
          const v = a.startsWith('--run=') ? a.slice('--run='.length) : args[++i];
          if (!v || v.startsWith('--')) return usage('--run needs a value.');
          runId = v;
        } else other.push(a);
      }
      if (other.length) return usage(`gatekeeper doctor accepts only --json, --artifacts, --snapshot, --story <id> and --run <runId> (got ${other.join(' ')}).`);
      if (snapshot && !artifacts) return usage('--snapshot requires --artifacts.');
      if (!artifacts && (parsed.story !== undefined || runId !== undefined)) return usage('--story and --run select artifacts: use them with --artifacts.');
      if (runId !== undefined && parsed.story === undefined) return usage('--run needs --story: a run is selected only together with its story, never guessed.');
      let storyId: number | undefined;
      if (parsed.story !== undefined) {
        const t = parsed.story.trim();
        if (!/^\d{1,15}$/.test(t) || !Number.isSafeInteger(Number(t)) || Number(t) <= 0) return usage(`doctor --artifacts --story needs a positive numeric story ID (got "${parsed.story}").`);
        storyId = Number(t);
      }
      // Same pattern as the store's RUN_ID (frozen run ID format).
      if (runId !== undefined && !/^[0-9TZ]+-[0-9a-f]{6}$/.test(runId)) return usage(`Invalid run ID "${runId}".`);
      // Plain doctor keeps its R.1 option shape; the artifact options exist only with --artifacts.
      return handlers.doctor(ctx, artifacts ? { json, artifacts, ...(snapshot ? { snapshot: true } : {}), storyId, runId } : { json });
    }
    case 'project': {
      if (args[0] !== 'list') return usage(`gatekeeper project supports only "list" (got ${args[0] ? `"${args[0]}"` : 'no subcommand'}).`);
      const other = args.slice(1).filter((a) => a !== '--json');
      if (other.length) return usage(`gatekeeper project list accepts only --json (got ${other.join(' ')}).`);
      if (args.includes('--json')) io.out(`${JSON.stringify({ projects: PROJECTS.map((p) => ({ id: p.id, displayName: p.displayName, applications: p.applications, default: p.isDefault })) }, null, 2)}\n`);
      else io.out(`${['Projects:', ...PROJECTS.map((p) => `  ${p.id}  ${p.displayName}  applications: ${p.applications.join(', ')}${p.isDefault ? '  (default)' : ''}`)].join('\n')}\n`);
      return GK_EXIT.ok;
    }
    default: return usage(`unknown command "${first}".`);
  }
}
