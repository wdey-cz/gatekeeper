// npm.cmd run sm1:execute -- <storyId> [--run <runId>] [--execution <executionId>] [--cases TC-001,TC-002] [--retry <attemptId>] [--list]
// Milestone 4B.2: executes the approved cases of one approved execution plan in Microsoft Edge. Not part
// of the sm1 pipeline. It never writes to Azure DevOps.
import { configForStory, AdoProjectError } from '../adoTargets';
import { loadConfig, frameworkEnvSources, type GatekeeperConfig } from '../config';
import { BrowserConfigError } from '../browser/config';
import { killAllBrowserServers } from '../browser/mcpServer';
import { RegistryStore } from '../publish/registry';
import { listRuns } from '../publish/runs';
import { assertRunId, assertStoryId, StoreError } from '../publish/store';
import { WorkspaceService } from '../publish/workspace';
import { ExecutionEngine, type EngineDeps } from './engine';
import { ATTEMPT_ID, OUTCOMES, type Attempt } from './results';
import { EXECUTION_ID, LOCAL_CASE_ID } from './schema';
import { assertExecutionId, ExecutionError, ExecutionPlanService } from './service';
import { PRODUCT_NAME } from '../../identity';

/**
 * Exit codes:
 *   0  every executed case Passed
 *   1  infrastructure or runtime failure (configuration, browser, server, unexpected error)
 *   2  invalid: no valid, approved plan or case to execute
 *   3  incomplete: at least one case Blocked, NotExecuted or NotAutomatable (and none Failed)
 *   4  completed with at least one Failed case
 *   64 usage error, or an ambiguous selection (several runs or plans are eligible)
 */
export const EXECUTE_EXIT = { passed: 0, failure: 1, invalid: 2, incomplete: 3, failed: 4, usage: 64 } as const;

export interface ExecuteCliDeps extends EngineDeps {
  config?: GatekeeperConfig;
  /** Milestone R.4: the selected project (default: the registry's default project, SM1). */
  project?: import('../../projects/context').ProjectContext;
  /** Repository root. Defaults to the current directory, which is what the npm script uses. */
  repoRoot?: string;
  env?: NodeJS.ProcessEnv;
  print?: (line: string) => void;
  error?: (line: string) => void;
  signal?: AbortSignal;
}

interface Args { storyId: number; runId?: string; executionId?: string; caseIds?: string[]; retry?: string; list: boolean; actor?: string }

export function parseExecuteArgs(argv: string[]): Args {
  const a: Partial<Args> & { list: boolean } = { list: false };
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const v = argv[i];
    const next = () => { const n = argv[++i]; if (n === undefined || n.startsWith('--')) throw new UsageError(`${v} needs a value.`); return n; };
    if (v === '--run') a.runId = next();
    else if (v === '--execution') a.executionId = next();
    else if (v === '--cases') a.caseIds = next().split(',').map((s) => s.trim()).filter(Boolean);
    else if (v === '--retry') a.retry = next();
    else if (v === '--actor') a.actor = next();
    else if (v === '--list') a.list = true;
    else if (v.startsWith('--')) throw new UsageError(`Unknown option ${v}.`);
    else positional.push(v);
  }
  if (positional.length !== 1 || !/^\d{1,9}$/.test(positional[0])) throw new UsageError('Give exactly one story ID.');
  const storyId = Number(positional[0]);
  assertStoryId(storyId);
  if (a.runId !== undefined) assertRunId(a.runId);
  if (a.executionId !== undefined && !EXECUTION_ID.test(a.executionId)) throw new UsageError(`Invalid execution ID ${a.executionId}.`);
  for (const id of a.caseIds ?? []) if (!LOCAL_CASE_ID.test(id)) throw new UsageError(`Invalid case ID ${id}.`);
  if (a.retry !== undefined && !ATTEMPT_ID.test(a.retry)) throw new UsageError(`Invalid attempt ID ${a.retry}.`);
  if (a.actor !== undefined && !/^[\w .@'-]{1,100}$/.test(a.actor)) throw new UsageError('Invalid --actor.');
  return { ...a, storyId } as Args;
}

class UsageError extends Error {}

export const exitFor = (a: Attempt): number => {
  if (a.status === 'failed') return EXECUTE_EXIT.failure;
  if (a.counts.Failed > 0) return EXECUTE_EXIT.failed;
  if (a.counts.Blocked + a.counts.NotExecuted + a.counts.NotAutomatable > 0 || a.status !== 'completed') return EXECUTE_EXIT.incomplete;
  return EXECUTE_EXIT.passed;
};

export async function executeCli(argv: string[], deps: ExecuteCliDeps = {}): Promise<number> {
  const print = deps.print ?? ((l: string) => console.log(l));
  const error = deps.error ?? ((l: string) => console.error(l));
  let args: Args;
  try { args = parseExecuteArgs(argv); } catch (e) {
    error(`sm1:execute: ${(e as Error).message}`);
    error('Usage: npm.cmd run sm1:execute -- <storyId> [--run <runId>] [--execution <executionId>] [--cases TC-001,TC-002] [--retry <attemptId>] [--list]');
    return EXECUTE_EXIT.usage;
  }
  let config: GatekeeperConfig;
  try { config = deps.config ?? loadConfig(frameworkEnvSources(deps.repoRoot ?? process.cwd(), deps.env ?? process.env), deps.repoRoot ?? process.cwd(), deps.project); } catch (e) { error(`sm1:execute: ${(e as Error).message}`); return EXECUTE_EXIT.failure; }
  // Several configured projects: the story's project comes from its stored runs (never guessed).
  try { config = configForStory(config, args.storyId); } catch (e) {
    if (e instanceof AdoProjectError) { error(`sm1:execute: ${e.message}`); return EXECUTE_EXIT.usage; }
    throw e;
  }
  const workspaces = new WorkspaceService(config, { now: deps.now });
  const registry = new RegistryStore(config.artifactRoot, deps.now, config.project);
  const plans = new ExecutionPlanService(config, workspaces, registry, { now: deps.now, run: deps.run });
  const engine = new ExecutionEngine(config, plans, workspaces, { ...deps, out: (l) => print(`  ${l}`) });
  const actor = args.actor ?? (deps.env ?? process.env).USERNAME ?? (deps.env ?? process.env).USER ?? 'local-user';

  try {
    // Candidates: every run with a workspace, every plan in it, and its readiness.
    const runs = args.runId ? [args.runId] : listRuns(config.artifactRoot, args.storyId).map((r) => r.runId).filter((id) => workspaces.read(args.storyId, id) !== null);
    const candidates: Array<{ runId: string; executionId: string; ready: number; skipped: number; environment: string; revision: number; attempts: number }> = [];
    for (const runId of runs) {
      for (const p of plans.list(args.storyId, runId)) {
        if (args.executionId && p.executionId !== args.executionId) continue;
        const k = { storyId: args.storyId, runId, executionId: p.executionId };
        try {
          const r = engine.readiness(k, args.caseIds);
          candidates.push({ runId, executionId: p.executionId, ready: r.runnable.length, skipped: r.skipped.length, environment: r.view.plan.environment, revision: r.view.plan.revision, attempts: engine.results(k).attempts.length });
        } catch (e) { if (!(e instanceof ExecutionError)) throw e; }
      }
    }
    if (args.list) {
      print(`Execution plans for story ${args.storyId}:`);
      if (!candidates.length) print('  (none)');
      for (const c of candidates) print(`  run ${c.runId}  execution ${c.executionId}  r${c.revision}  ${c.environment}  ready ${c.ready}  not ready ${c.skipped}  attempts ${c.attempts}`);
      return EXECUTE_EXIT.passed;
    }
    const eligible = candidates.filter((c) => c.ready > 0);
    if (!eligible.length) {
      error(`sm1:execute: no approved execution plan with a runnable case for story ${args.storyId}${args.runId ? ` run ${args.runId}` : ''}${args.executionId ? ` execution ${args.executionId}` : ''}.`);
      for (const c of candidates) error(`  ${c.executionId} (run ${c.runId}): ${c.skipped} case(s) not approved or not ready`);
      error('Generate and approve a plan in the Gatekeeper Workspace Execute tab (gatekeeper workspace, or npm.cmd run sm1:ui) first.');
      return EXECUTE_EXIT.invalid;
    }
    if (eligible.length > 1) {
      error(`sm1:execute: ${eligible.length} execution plans are eligible; choose one with --run and --execution:`);
      for (const c of eligible) error(`  --run ${c.runId} --execution ${c.executionId}   (${c.environment}, plan r${c.revision}, ${c.ready} ready)`);
      return EXECUTE_EXIT.usage;
    }
    const chosen = eligible[0];
    assertExecutionId(chosen.executionId);
    print(`${PRODUCT_NAME} execution for project SM1 (Milestone 4B.2): story ${args.storyId}, run ${chosen.runId}, execution ${chosen.executionId}, ${chosen.environment}, Microsoft Edge.`);
    print(`A visible Edge window opens with the environment's dedicated profile. Complete any sign-in there when asked; ${PRODUCT_NAME} never enters passwords.`);
    print('Nothing is written to Azure DevOps. Outcomes: Passed | Failed | Blocked | NotAutomatable | NotExecuted');
    const a = await engine.execute({ storyId: args.storyId, runId: chosen.runId, executionId: chosen.executionId, actor, caseIds: args.caseIds, retryOf: args.retry, signal: deps.signal });
    print('');
    print(`Attempt ${a.attemptId} ${a.status}: ${OUTCOMES.map((o) => `${o} ${a.counts[o]}`).join(', ')}.`);
    print(`Elapsed ${Math.round(a.usage.elapsedMs / 1000)} s (sign-in waits ${Math.round(a.usage.authWaitMs / 1000)} s); Claude usage $${a.usage.costUsd.toFixed(2)} in ${a.usage.sessions} session(s).`);
    for (const b of a.blockers) print(`Blocker: ${b}`);
    if (a.error) error(`Error: ${a.error}`);
    print(`Results: ${config.artifactRoot}/${args.storyId}/${chosen.runId}/executions/${chosen.executionId}/execution-summary.md`);
    return exitFor(a);
  } catch (e) {
    if (e instanceof ExecutionError) { error(`sm1:execute: ${e.message}`); return e.code === 'invalid-input' ? EXECUTE_EXIT.usage : e.code === 'not-found' || e.code === 'invalid-state' || e.code === 'blocked' ? EXECUTE_EXIT.invalid : EXECUTE_EXIT.failure; }
    if (e instanceof BrowserConfigError) { error(`sm1:execute: browser configuration: ${e.message}`); return EXECUTE_EXIT.failure; }
    if (e instanceof StoreError) { error(`sm1:execute: ${e.message}`); return EXECUTE_EXIT.invalid; }
    throw e;
  }
}

/**
 * executeCli with the interactive interrupt handling of the npm script: the first Ctrl+C cancels the
 * current case, a second one stops the browser and the Playwright MCP server and exits with 130.
 */
export async function executeCliWithSignals(argv: string[], deps: ExecuteCliDeps = {}): Promise<number> {
  const controller = new AbortController();
  let interrupted = 0;
  const onSignal = (): void => {
    if (++interrupted === 1) { console.error('\nCancelling: the current case stops, remaining cases are not executed (no rollback).'); controller.abort(); return; }
    console.error('Stopping the browser and the Playwright MCP server now.');
    killAllBrowserServers();
    process.exit(130);
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  try {
    return await executeCli(argv, { ...deps, signal: controller.signal });
  } catch (e) {
    console.error(`sm1:execute failed: ${(e as Error).message}`);
    killAllBrowserServers();
    return EXECUTE_EXIT.failure;
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
}

/**
 * Direct execution. Milestone R.5: the legacy entry point src/sm1/execution/cli.ts forwards here, so
 * `npm run sm1:execute` behaves exactly as before. Importing this module runs nothing.
 */
export function main(): void {
  executeCliWithSignals(process.argv.slice(2)).then((code) => { process.exitCode = code; }, () => { process.exitCode = EXECUTE_EXIT.failure; });
}

if (require.main === module) main();
