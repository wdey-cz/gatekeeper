import path from 'node:path';
import { loadConfig, frameworkEnvSources, type GatekeeperConfig } from './core/config';
import { AdoProjectError, resolveStoryForCommand } from './core/adoTargets';
import { InputError } from './core/input';
import { ATTEMPT_ID } from './core/execution/results';
import { EXECUTION_ID } from './core/execution/schema';
import { listRuns } from './core/publish/runs';
import { RUN_ID as RUN_ID_PATTERN } from './core/publish/store';
import { ReportError } from './core/report/collect';
import { PdfRenderError, type PdfRenderer } from './core/report/pdf';
import { ReportService } from './core/report/service';

/**
 * gatekeeper report (Milestone 5): generates the consolidated QA report (PDF) of one generation run, with the
 * same ReportService the Workspace Results tab uses. Local only: it reads the stored records, renders offline
 * with the existing Playwright Chromium and writes only the report and its record to the run's reports/
 * folder. It never contacts Azure DevOps, Claude or an application browser, and never changes a record.
 *
 * The scope is explicit: the run is required when the story has several (never the most recent), and an
 * execution plan and attempt are included only when named.
 *
 * Exit codes: 0 generated, 1 configuration or rendering failure, 2 selected run, plan or attempt missing or
 * invalid, 64 usage or ambiguous selection.
 */
export const REPORT_EXIT = { ok: 0, failure: 1, invalid: 2, usage: 64 } as const;

export const REPORT_USAGE = 'gatekeeper report <story-id-or-url> [--run <runId>] [--execution <executionId> [--attempt <X001>]] [--json]';

export interface ReportCliIo { out: (text: string) => void; err: (text: string) => void }

export interface ReportCliDeps {
  repoRoot: string;
  env?: NodeJS.ProcessEnv;
  io: ReportCliIo;
  /** Injected by tests. */
  config?: GatekeeperConfig;
  render?: PdfRenderer;
  now?: () => Date;
  projectContext?: import('./projects/context').ProjectContext;
}

class UsageError extends Error {}

interface ReportArgs { story: string; runId?: string; executionId?: string; attemptId?: string; json: boolean }

export function parseReportArgs(argv: readonly string[]): ReportArgs {
  const positional: string[] = [];
  const a: Partial<ReportArgs> = {};
  let json = false;
  for (let i = 0; i < argv.length; i += 1) {
    const v = argv[i];
    const next = (): string => { const n = argv[++i]; if (n === undefined || n.startsWith('--')) throw new UsageError(`${v} needs a value.`); return n; };
    if (v === '--json') json = true;
    else if (v === '--run') { if (a.runId !== undefined) throw new UsageError('--run was given more than once.'); a.runId = next(); }
    else if (v === '--execution') { if (a.executionId !== undefined) throw new UsageError('--execution was given more than once.'); a.executionId = next(); }
    else if (v === '--attempt') { if (a.attemptId !== undefined) throw new UsageError('--attempt was given more than once.'); a.attemptId = next(); }
    else if (v.startsWith('--')) throw new UsageError(`Unknown option ${v}.`);
    else positional.push(v);
  }
  if (positional.length !== 1) throw new UsageError('Give exactly one story ID or URL.');
  if (a.runId !== undefined && !RUN_ID_PATTERN.test(a.runId)) throw new UsageError(`Invalid run ID ${a.runId}.`);
  if (a.executionId !== undefined && !EXECUTION_ID.test(a.executionId)) throw new UsageError(`Invalid execution ID ${a.executionId}.`);
  if (a.attemptId !== undefined && !ATTEMPT_ID.test(a.attemptId)) throw new UsageError(`Invalid attempt ID ${a.attemptId}.`);
  if (a.attemptId !== undefined && a.executionId === undefined) throw new UsageError('--attempt needs --execution.');
  if (a.executionId !== undefined && a.runId === undefined) throw new UsageError('--execution needs --run: a plan is selected only together with its run.');
  return { ...a, story: positional[0], json };
}

export async function runReportCli(argv: readonly string[], deps: ReportCliDeps): Promise<number> {
  const { io, repoRoot } = deps;
  let args: ReportArgs;
  try { args = parseReportArgs(argv); } catch (e) {
    io.err(`gatekeeper report: ${(e as Error).message}\nUsage: ${REPORT_USAGE}\n`);
    return REPORT_EXIT.usage;
  }
  let config: GatekeeperConfig;
  try { config = deps.config ?? loadConfig(frameworkEnvSources(repoRoot, deps.env ?? process.env), repoRoot, deps.projectContext); } catch (e) {
    io.err(`gatekeeper report: configuration: ${(e as Error).message}\n`);
    return REPORT_EXIT.failure;
  }
  let storyId: number;
  try {
    // Several configured projects: a bare ID is accepted only when the story's stored runs record its project.
    const resolved = resolveStoryForCommand([args.story], config, 'existing', repoRoot, deps.env ?? process.env);
    storyId = resolved.input.storyId;
    config = resolved.config;
  } catch (e) {
    if (!(e instanceof InputError) && !(e instanceof AdoProjectError)) throw e;
    io.err(`gatekeeper report: ${e.message}\nUsage: ${REPORT_USAGE}\n`);
    return REPORT_EXIT.usage;
  }

  const runs = listRuns(config.artifactRoot, storyId).map((r) => r.runId);
  let runId = args.runId;
  if (runId === undefined) {
    if (!runs.length) { io.err(`gatekeeper report: story ${storyId} has no generation runs.\n`); return REPORT_EXIT.invalid; }
    if (runs.length > 1) {
      io.err(`gatekeeper report: story ${storyId} has ${runs.length} runs; choose one with --run (the most recent is never chosen for you):\n${runs.map((r) => `  --run ${r}`).join('\n')}\n`);
      return REPORT_EXIT.usage;
    }
    runId = runs[0];
  }

  const rel = (p: string): string => path.relative(repoRoot, p).split(path.sep).join('/') || '.';
  try {
    const r = await new ReportService({ config, render: deps.render, now: deps.now }).generate({ storyId, runId, executionId: args.executionId ?? null, attemptId: args.attemptId ?? null });
    const out = {
      reportId: r.record.reportId, file: rel(r.file), record: rel(r.file.replace(/\.pdf$/, '.json')), storyId, generationRunId: runId,
      executionId: r.record.executionId, attemptId: r.record.attemptId, generatedAt: r.record.generatedAt, pages: r.record.pages, bytes: r.record.bytes, sha256: r.record.sha256,
      sections: r.record.sections, validationProblems: r.model.issues,
    };
    if (args.json) { io.out(`${JSON.stringify(out, null, 2)}\n`); return REPORT_EXIT.ok; }
    io.out([
      `QA report generated for story ${storyId}, run ${runId}${out.attemptId ? `, execution ${out.executionId} attempt ${out.attemptId}` : out.executionId ? `, execution ${out.executionId} (no attempt selected)` : ' (generation run only)'}:`,
      `  PDF      ${out.file}`,
      `  Record   ${out.record}`,
      `  Pages    ${out.pages ?? 'unknown'}  Size ${out.bytes} bytes`,
      `  SHA-256  ${out.sha256}`,
      ...(out.validationProblems.length ? ['  The report records validation problems in the selected records:', ...out.validationProblems.map((p) => `    - ${p}`)] : []),
      `  ${runs.length === 1 && !args.runId ? `(the story's only run was used) ` : ''}Nothing else was written; no Azure DevOps, Claude or application browser was used.`,
    ].join('\n') + '\n');
    return REPORT_EXIT.ok;
  } catch (e) {
    if (e instanceof ReportError) { io.err(`gatekeeper report: ${e.message} Nothing was written.\n`); return e.code === 'invalid-input' ? REPORT_EXIT.usage : REPORT_EXIT.invalid; }
    if (e instanceof PdfRenderError) { io.err(`gatekeeper report: ${e.message}\n`); return REPORT_EXIT.failure; }
    throw e;
  }
}
