import { existsSync } from 'node:fs';
import path from 'node:path';
import { loadConfig, frameworkEnvSources, type GatekeeperConfig } from './core/config';
import { AdoProjectError, resolveStoryForCommand } from './core/adoTargets';
import { InputError } from './core/input';
import { ExecutionEngine } from './core/execution/engine';
import { ATTEMPT_ID, OUTCOMES, type Attempt, type ExecutionResults } from './core/execution/results';
import { EXECUTION_ID } from './core/execution/schema';
import { ExecutionPlanService } from './core/execution/service';
import { RegistryStore } from './core/publish/registry';
import { listRuns } from './core/publish/runs';
import { assertRunId, RUN_ID as RUN_ID_PATTERN } from './core/publish/store';
import { WorkspaceService } from './core/publish/workspace';

/**
 * gatekeeper results (Milestone R.1): read-only inspection of execution results. It reuses the existing
 * artifact readers (ExecutionPlanService.list, ExecutionEngine.results and evidenceIndex), so the stored
 * schemas are validated exactly as the Workspace does. It never generates, executes, approves, repairs or
 * publishes anything and never writes a file.
 *
 * Exit codes: 0 shown (including "no executions yet"), 1 configuration or unexpected failure,
 * 2 selected execution or attempt missing or its artifacts invalid, 64 usage or ambiguous selection.
 */
export const RESULTS_EXIT = { ok: 0, failure: 1, invalid: 2, usage: 64 } as const;

export const RESULTS_USAGE = 'gatekeeper results <story-id-or-url> [--run <runId>] [--execution <executionId> [--attempt <X001>]] [--json]';

export interface ResultsIo { out: (text: string) => void; err: (text: string) => void }

export interface ResultsDeps {
  repoRoot: string;
  env?: NodeJS.ProcessEnv;
  io: ResultsIo;
  /** Injected by tests. */
  config?: GatekeeperConfig;
  /** Milestone R.4: the selected project's context (default: the registry's default project, SM1). */
  projectContext?: import('./projects/context').ProjectContext;
}

class UsageError extends Error {}

interface ResultsArgs { story: string; runId?: string; executionId?: string; attemptId?: string; json: boolean }

export function parseResultsArgs(argv: readonly string[]): ResultsArgs {
  const positional: string[] = [];
  const a: Partial<ResultsArgs> = {};
  let json = false;
  for (let i = 0; i < argv.length; i += 1) {
    const v = argv[i];
    const next = (): string => { const n = argv[++i]; if (n === undefined || n.startsWith('--')) throw new UsageError(`${v} needs a value.`); return n; };
    if (v === '--json') json = true;
    else if (v === '--run') a.runId = next();
    else if (v === '--execution') a.executionId = next();
    else if (v === '--attempt') a.attemptId = next();
    else if (v.startsWith('--')) throw new UsageError(`Unknown option ${v}.`);
    else positional.push(v);
  }
  if (positional.length !== 1) throw new UsageError('Give exactly one story ID or URL.');
  if (a.runId !== undefined && !RUN_ID_PATTERN.test(a.runId)) throw new UsageError(`Invalid run ID ${a.runId}.`);
  if (a.executionId !== undefined && !EXECUTION_ID.test(a.executionId)) throw new UsageError(`Invalid execution ID ${a.executionId}.`);
  if (a.attemptId !== undefined && !ATTEMPT_ID.test(a.attemptId)) throw new UsageError(`Invalid attempt ID ${a.attemptId}.`);
  if (a.attemptId !== undefined && a.executionId === undefined) throw new UsageError('--attempt needs --execution.');
  return { ...a, story: positional[0], json };
}

interface Entry {
  runId: string;
  executionId: string;
  planRevision: number | null;
  planEnvironment: string | null;
  plannedCases: number;
  results: ExecutionResults | null;
  evidenceAttempts: string[];
  dir: string;
  error: string | null;
}

const shortError = (e: unknown): string => {
  const name = e instanceof Error ? e.name : 'Error';
  const first = (e instanceof Error ? e.message : String(e)).split('\n')[0].slice(0, 200);
  return name === 'ZodError' ? 'does not match the stored result schema' : first;
};

export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
}

const durationOf = (a: Attempt): number => {
  const start = Date.parse(a.startedAt);
  const end = a.endedAt ? Date.parse(a.endedAt) : NaN;
  return Number.isFinite(start) && Number.isFinite(end) && end >= start ? end - start : a.usage.elapsedMs;
};

const countsLine = (a: Attempt): string => OUTCOMES.map((o) => `${o} ${a.counts[o]}`).join(', ');

export async function runResultsCli(argv: readonly string[], deps: ResultsDeps): Promise<number> {
  const { io, repoRoot } = deps;
  let args: ResultsArgs;
  try { args = parseResultsArgs(argv); } catch (e) {
    io.err(`gatekeeper results: ${(e as Error).message}\nUsage: ${RESULTS_USAGE}\n`);
    return RESULTS_EXIT.usage;
  }
  let config: GatekeeperConfig;
  try { config = deps.config ?? loadConfig(frameworkEnvSources(repoRoot, deps.env ?? process.env), repoRoot, deps.projectContext); } catch (e) {
    io.err(`gatekeeper results: configuration: ${(e as Error).message}\n`);
    return RESULTS_EXIT.failure;
  }
  let storyId: number;
  try {
    // Several configured projects: a bare ID is accepted only when the story's stored runs record its project.
    const resolved = resolveStoryForCommand([args.story], config, 'existing', repoRoot, deps.env ?? process.env);
    storyId = resolved.input.storyId;
    config = resolved.config;
  } catch (e) {
    if (!(e instanceof InputError) && !(e instanceof AdoProjectError)) throw e;
    io.err(`gatekeeper results: ${e.message}\nUsage: ${RESULTS_USAGE}\n`);
    return RESULTS_EXIT.usage;
  }

  // Read-only services: constructing them creates nothing on disk.
  const workspaces = new WorkspaceService(config);
  const plans = new ExecutionPlanService(config, workspaces, new RegistryStore(config.artifactRoot, undefined, config.project));
  const engine = new ExecutionEngine(config, plans, workspaces);
  const rel = (p: string): string => path.relative(repoRoot, p).split(path.sep).join('/') || '.';

  if (args.runId) assertRunId(args.runId);
  const knownRuns = listRuns(config.artifactRoot, storyId).map((r) => r.runId);
  if (args.runId && !knownRuns.includes(args.runId)) {
    io.err(`gatekeeper results: story ${storyId} has no generation run ${args.runId}.\n`);
    return RESULTS_EXIT.invalid;
  }
  const runs = args.runId ? [args.runId] : knownRuns;

  const entries: Entry[] = [];
  const runErrors: string[] = [];
  for (const runId of runs) {
    let list: ReturnType<ExecutionPlanService['list']>;
    try { list = plans.list(storyId, runId); } catch (e) { runErrors.push(`run ${runId}: an execution plan file cannot be read (${shortError(e)})`); continue; }
    for (const p of list) {
      if (args.executionId && p.executionId !== args.executionId) continue;
      const k = { storyId, runId, executionId: p.executionId };
      const entry: Entry = { runId, executionId: p.executionId, planRevision: p.revision, planEnvironment: p.environment, plannedCases: p.cases, results: null, evidenceAttempts: [], dir: plans.dir(k), error: null };
      try {
        entry.results = engine.results(k);
        entry.evidenceAttempts = engine.evidenceIndex(k).items.map((i) => i.attemptId);
      } catch (e) { entry.error = shortError(e); }
      entries.push(entry);
    }
  }

  // ---------------------------------------------------------------- listing
  if (!args.executionId) {
    if (args.json) {
      io.out(`${JSON.stringify({ storyId, runId: args.runId ?? null, errors: runErrors, executions: entries.map((e) => {
        const latest = e.results?.attempts.at(-1) ?? null;
        return {
          runId: e.runId, executionId: e.executionId, planRevision: e.planRevision, environment: e.planEnvironment, plannedCases: e.plannedCases,
          attempts: e.results?.attempts.length ?? 0, error: e.error,
          latest: latest ? { attemptId: latest.attemptId, status: latest.status, startedAt: latest.startedAt, endedAt: latest.endedAt, counts: latest.counts } : null,
        };
      }) }, null, 2)}\n`);
      return RESULTS_EXIT.ok;
    }
    const lines = [`Execution results for story ${storyId}${args.runId ? `, run ${args.runId}` : ''} (read-only):`];
    if (!knownRuns.length) lines.push(`  No generation runs exist for story ${storyId} under ${rel(config.artifactRoot)}.`);
    else if (!entries.length) lines.push('  No execution plans or results exist yet. Plans are created and approved in the Gatekeeper Workspace Execute tab.');
    for (const e of entries) {
      const latest = e.results?.attempts.at(-1);
      const state = e.error ? `INVALID (execution-results.json or evidence-index.json ${e.error})`
        : latest ? `${e.results!.attempts.length} attempt(s); latest ${latest.attemptId} ${latest.status}: ${countsLine(latest)}`
          : 'not executed yet';
      lines.push(`  run ${e.runId}  execution ${e.executionId}  plan r${e.planRevision ?? '?'}  ${e.planEnvironment ?? '?'}  ${state}`);
    }
    for (const r of runErrors) lines.push(`  INVALID ${r}`);
    if (entries.length) lines.push('', 'Show one execution with: gatekeeper results <story> --run <runId> --execution <executionId>');
    io.out(`${lines.join('\n')}\n`);
    return RESULTS_EXIT.ok;
  }

  // ---------------------------------------------------------------- one execution
  if (!entries.length && runErrors.length) {
    io.err(`gatekeeper results: ${runErrors.join('; ')}.\n`);
    return RESULTS_EXIT.invalid;
  }
  if (!entries.length) {
    io.err(`gatekeeper results: execution ${args.executionId} does not exist for story ${storyId}${args.runId ? ` run ${args.runId}` : ''}.\n`);
    return RESULTS_EXIT.invalid;
  }
  if (entries.length > 1) {
    io.err(`gatekeeper results: execution ${args.executionId} exists in ${entries.length} runs; choose one with --run:\n${entries.map((e) => `  --run ${e.runId}`).join('\n')}\n`);
    return RESULTS_EXIT.usage;
  }
  const e = entries[0];
  if (e.error || !e.results) {
    io.err(`gatekeeper results: the results of execution ${e.executionId} (run ${e.runId}) cannot be read: ${e.error ?? 'unknown error'}. Nothing was changed.\n`);
    return RESULTS_EXIT.invalid;
  }
  const attempts = e.results.attempts;
  const attempt = args.attemptId ? attempts.find((a) => a.attemptId === args.attemptId) : attempts.at(-1);
  if (args.attemptId && !attempt) {
    io.err(`gatekeeper results: attempt ${args.attemptId} does not exist for execution ${e.executionId}. Attempts: ${attempts.map((a) => a.attemptId).join(', ') || 'none'}.\n`);
    return RESULTS_EXIT.invalid;
  }
  const summaryFile = path.join(e.dir, 'execution-summary.md');
  const base = { storyId, generationRunId: e.runId, executionId: e.executionId, planRevision: e.planRevision, artifactDir: rel(e.dir), summaryFile: existsSync(summaryFile) ? rel(summaryFile) : null };
  const attemptSummaries = attempts.map((a) => ({ attemptId: a.attemptId, retryOf: a.retryOf, status: a.status, startedAt: a.startedAt, endedAt: a.endedAt, counts: a.counts }));

  if (!attempt) {
    if (args.json) io.out(`${JSON.stringify({ ...base, environment: e.planEnvironment, attempt: null, attempts: [] }, null, 2)}\n`);
    else io.out([`Story ${storyId}, run ${e.runId}, execution ${e.executionId} (plan r${e.planRevision ?? '?'}, ${e.planEnvironment ?? '?'}): not executed yet.`, `Artifacts: ${base.artifactDir}`, ''].join('\n'));
    return RESULTS_EXIT.ok;
  }
  const evidenceCount = e.evidenceAttempts.filter((id) => id === attempt.attemptId).length;
  const durationMs = durationOf(attempt);
  if (args.json) {
    io.out(`${JSON.stringify({ ...base, environment: attempt.environment, browser: attempt.browser, status: attempt.status, selectedCases: attempt.selection.length, counts: attempt.counts, durationMs, evidenceCount, attempts: attemptSummaries, attempt }, null, 2)}\n`);
    return RESULTS_EXIT.ok;
  }
  const lines = [
    `Execution result (read-only)`,
    `  Story:            ${storyId}`,
    `  Generation run:   ${e.runId}`,
    `  Execution:        ${e.executionId} (plan r${attempt.planRevision})`,
    `  Attempt:          ${attempt.attemptId}${attempt.retryOf ? ` (retry of ${attempt.retryOf})` : ''} of ${attempts.length}`,
    `  Environment:      ${attempt.environment}${attempt.environmentLiveValidated ? '' : ' (environment not live-validated)'}`,
    `  Browser:          Microsoft Edge (${attempt.browser.channel}${attempt.browser.version ? ` ${attempt.browser.version}` : ''})`,
    `  Status:           ${attempt.status}`,
    `  Selected cases:   ${attempt.selection.length}`,
    ...OUTCOMES.map((o) => `  ${`${o}:`.padEnd(18)}${attempt.counts[o]}`),
    `  Duration:         ${formatDuration(durationMs)}${attempt.endedAt ? '' : ' (not finished)'}`,
    `  Evidence items:   ${evidenceCount}`,
    `  Artifacts:        ${base.artifactDir}${base.summaryFile ? `  (summary: ${base.summaryFile})` : ''}`,
  ];
  for (const b of attempt.blockers) lines.push(`  Blocker: ${b}`);
  if (attempt.error) lines.push(`  Error: ${attempt.error}`);
  if (attempts.length > 1) {
    lines.push('', 'Attempts:');
    for (const a of attempts) lines.push(`  ${a.attemptId}${a.retryOf ? ` (retry of ${a.retryOf})` : ''}  ${a.status}  ${a.startedAt}  ${countsLine(a)}`);
  }
  io.out(`${lines.join('\n')}\n`);
  return RESULTS_EXIT.ok;
}
