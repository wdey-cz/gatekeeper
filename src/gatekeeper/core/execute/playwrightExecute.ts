import { browserEnvSources, loadEnvironmentBrowserConfig, type BrowserCheckConfig } from '../browser/config';
import type { EnvironmentPolicy } from '../browser/environments';
import type { GatekeeperConfig } from '../config';
import { productInfo } from '../../identity';
import { storyStaleReason, type ExecutionStoryService } from './executionStory';
import { parsePlanDetails, buildReportModel, type CaseOutcome } from './playwrightReport';
import type { ExecutionPlaywrightGenerateService, ExecutionGenerateResult } from './playwrightGenerate';
import type { StoryIds } from './playwrightPlan';
import type { ExecutionPlaywrightReportService, ReportStatus } from './playwrightReportService';
import { liveRunOf, type ExecutionPlaywrightRunService, type ExecutionRunResult, type LiveRun } from './playwrightRun';
import { parseResults, type PlaywrightResults } from './playwrightResults';
import { safeMessage, type PlanProgress } from './service';
import { ExecuteError } from './store';

/**
 * ExecutionPlaywrightExecuteService (V2 Playwright workflow, Stage 6): the one Execute action. It owns no state and no artifact. It only orders the
 * three existing services: generation (valid tests of the unchanged plan are reused, so nothing is generated twice), the Playwright run, and the
 * report. The readiness it reports is what the backend alone decides; the UI never derives it.
 *
 * Failure behaviour:
 *   - a generation failure or refusal stops everything (no run, no report);
 *   - a run that started and failed or was cancelled has stored what it could, and the report is still attempted from the stored results;
 *   - a run that was refused before it started has produced nothing new, so no report is made for it;
 *   - a report failure never changes the results: the job still finishes with a warning, and the report can be generated again on its own,
 *     which never starts a test.
 */

export type ExecuteStatus = 'completed' | 'failed' | 'cancelled';
export interface ExecuteResult {
  status: ExecuteStatus;
  /** The step that ended the job: generation, run or report ("report" also when everything finished). */
  phase: 'generation' | 'run' | 'report';
  failure: { kind: string; message: string } | null;
  generation: ExecutionGenerateResult['status'] | null;
  run: ExecutionRunResult['status'] | null;
  report: { state: 'generated' | 'failed' | 'skipped'; message: string | null; basis: 'this-run' | 'earlier-run' | null };
}

export interface ExecuteDeps {
  now?: () => Date;
  /** Test seam: the browser configuration of an environment (the same loader as the run service by default). */
  browserConfig?: (environment: string) => BrowserCheckConfig;
  environmentPolicy?: EnvironmentPolicy;
  /** Which job of the story is queued or running ('plan', 'execute', true for a planning job, or false). Save Plan and Execute exclude each other. */
  jobActive?: (storyId: number, runId: string) => boolean | 'plan' | 'execute';
}

export interface CaseOutcomeView {
  caseId: string; adoTestCaseId: string; title: string; outcome: CaseOutcome; reasons: string[];
  expectedResults: { passed: number; failed: number; notVerified: number };
}
export interface ResultsView {
  available: boolean;
  /** Why results exist but cannot be shown (a tampered file, an earlier plan). Names and reasons only. */
  problem: string | null;
  forCurrentPlan: boolean;
  run: { status: 'completed' | 'cancelled'; environment: string; startedAt: string; endedAt: string; durationMs: number; partial: boolean; partialReasons: string[] } | null;
  counts: { cases: Record<CaseOutcome, number>; expectedResults: { passed: number; failed: number; notVerified: number } } | null;
  cases: CaseOutcomeView[];
  casesWithoutTests: Array<{ caseId: string; title: string; reason: string | null }>;
  requests: { note: string; observed: number; referencingSuppliedData: number; notReferencing: number } | null;
  report: ReportStatus;
  /** The run executing now (in memory only), so the latest run can be shown while it is going. The saved results below it are then the previous run's. */
  live: LiveRun | null;
  /** The latest run ended without results and failed after the saved results were written (or none exist): what the state recorded. Names and reasons only. */
  lastFailure: { stage: string; message: string; at: string } | null;
}

const oneLine = (s: string): string => s.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();

export class ExecutionPlaywrightExecuteService {
  private readonly now: () => Date;

  constructor(
    private readonly config: GatekeeperConfig,
    private readonly stories: Pick<ExecutionStoryService, 'read'>,
    private readonly generator: Pick<ExecutionPlaywrightGenerateService, 'generate'>,
    private readonly runner: Pick<ExecutionPlaywrightRunService, 'run'>,
    private readonly reporter: Pick<ExecutionPlaywrightReportService, 'generate' | 'status' | 'file' | 'store'>,
    private readonly deps: ExecuteDeps = {},
  ) {
    this.now = deps.now ?? (() => new Date());
  }

  private browserConfig(environment: string): BrowserCheckConfig {
    const project = this.config.project;
    const policy = this.deps.environmentPolicy ?? project.environmentPolicy;
    return (this.deps.browserConfig ?? ((e: string) => loadEnvironmentBrowserConfig(e, browserEnvSources(this.config.repoRoot, process.env, project), this.config.repoRoot, policy, project)))(environment);
  }

  /**
   * Whether Execute may start. Reads only. The saved story must be complete, the plan verified and current, nothing may be running, and the
   * automated sign-in must be configured (only whether it is, never a value): execution has no manual sign-in.
   */
  readiness(ids: StoryIds): { ready: boolean; note: string | null } {
    let story;
    try { story = this.stories.read(ids.storyId, ids.runId, ids.executionId); } catch (error) {
      if (error instanceof ExecuteError && error.code === 'not-found') throw error;
      return { ready: false, note: error instanceof ExecuteError ? error.message : 'The execution story cannot be read.' };
    }
    if (story.status !== 'complete') return { ready: false, note: 'The execution story is not saved yet. Enter the missing test data first.' };
    const stale = storyStaleReason(story);
    if (stale) return { ready: false, note: stale };
    const view = this.reporter.store.read(ids);
    if (view.busy || view.interrupted) return { ready: false, note: 'An operation is running or was interrupted for this execution story.' };
    if (!view.planSaved) return { ready: false, note: 'Save the plan first.' };
    if (view.stale) return { ready: false, note: 'The execution story changed after the plan was saved; save a new plan.' };
    if (!view.canExecute) return { ready: false, note: view.problems[0] ?? 'The saved plan is not valid; save a new plan.' };
    try {
      const bcfg = this.browserConfig(story.execution_story.environment);
      if (!bcfg.autoSignIn) return { ready: false, note: `Automated sign-in is required and is not configured: ${bcfg.autoSignInProblems.map((p) => safeMessage(p, 120)).join('; ') || 'unknown reason'}. Execution has no manual sign-in.` };
    } catch (error) { return { ready: false, note: `The browser configuration cannot be used: ${safeMessage(error instanceof Error ? error.message : String(error), 200)}` }; }
    return { ready: true, note: null };
  }

  /** Everything that can be refused before a job starts, including another Save Plan or Execute job of the story. Reads only. */
  preflight(ids: StoryIds, typedName: string): void {
    const active = this.deps.jobActive?.(ids.storyId, ids.runId) ?? false;
    if (active) throw new ExecuteError('invalid-state', active === 'execute' ? 'An Execute job for this story is still queued or running.' : 'A planning job for this story is still queued or running.');
    this.check(ids, typedName);
  }

  /** The checks that hold for the job itself too (the job's own queue entry is not "another job"). */
  private check(ids: StoryIds, typedName: string): void {
    const name = oneLine(typedName);
    if (!name) throw new ExecuteError('invalid-input', 'Type your name to confirm the run.');
    if (name.length > 200) throw new ExecuteError('invalid-input', 'The name is longer than 200 characters.');
    const r = this.readiness(ids);
    if (!r.ready) throw new ExecuteError('invalid-state', r.note ?? 'Execute is not available.');
  }

  /** The Execute job body. Refuses (throws) only before anything starts; everything after that is returned, never thrown. */
  async execute(input: StoryIds & { actor: string; typedName: string; progress: PlanProgress }): Promise<ExecuteResult> {
    const { progress } = input;
    const ids: StoryIds = { storyId: input.storyId, runId: input.runId, executionId: input.executionId };
    this.check(ids, input.typedName);
    const say = (m: string, level: 'info' | 'warn' | 'error' = 'info'): void => progress.log(`[Execute] ${m}`, level);
    const done = (status: ExecuteStatus, phase: ExecuteResult['phase'], failure: ExecuteResult['failure'], g: ExecuteResult['generation'], r: ExecuteResult['run'], report: ExecuteResult['report']): ExecuteResult => ({ status, phase, failure, generation: g, run: r, report });
    const noReport: ExecuteResult['report'] = { state: 'skipped', message: null, basis: null };

    // ---- 1. tests
    say('Step 1 of 3: preparing the Playwright tests (valid tests of the unchanged plan are reused)');
    let gen: ExecutionGenerateResult;
    try { gen = await this.generator.generate({ ...ids, actor: input.actor, progress }); } catch (error) {
      const message = safeMessage(error instanceof Error ? error.message : String(error), 300);
      say(`Test generation was refused: ${message}`, 'error');
      return done('failed', 'generation', { kind: 'generation', message }, null, null, noReport);
    }
    if (gen.status === 'cancelled') { say('Cancelled during test generation. Nothing was run.', 'warn'); return done('cancelled', 'generation', null, 'cancelled', null, noReport); }
    if (gen.status === 'failed') {
      const message = gen.failure ? gen.failure.message : 'Test generation failed.';
      say(`Test generation failed: ${(gen.failure && gen.issues.length && message.includes(gen.issues[0]) ? message : [message, ...gen.issues].join(' | ')).slice(0, 600)}`, 'error');
      return done('failed', 'generation', gen.failure ?? { kind: 'generation', message }, 'failed', null, noReport);
    }
    say(gen.status === 'reused' ? 'The generated tests of the unchanged plan are reused.' : 'The tests were generated and validated.');
    if (gen.unmappedCases.length > 0) say(`${gen.unmappedCases.length} approved case(s) have no generated test and will be Not Verified: ${gen.unmappedCases.map((c) => `${c.localCaseId} (${c.detail ?? 'reason unknown'})`).join('; ')}`, 'warn');
    if (progress.signal?.aborted) { say('Cancelled before the run started. Nothing was run.', 'warn'); return done('cancelled', 'generation', null, gen.status, null, noReport); }

    // ---- 2. run
    say('Step 2 of 3: running the tests in Microsoft Edge');
    const startedAt = this.now();
    let run: ExecutionRunResult;
    try { run = await this.runner.run({ ...ids, actor: input.actor, typedName: input.typedName, progress }); } catch (error) {
      const message = safeMessage(error instanceof Error ? error.message : String(error), 300);
      say(`The run was refused before it started: ${message}. No new results exist, so no report was made.`, 'error');
      return done('failed', 'run', { kind: 'run', message }, gen.status, null, noReport);
    }
    const runStatus: ExecuteStatus = run.status === 'completed' ? 'completed' : run.status === 'cancelled' ? 'cancelled' : 'failed';
    if (run.status === 'failed') say(`The run failed: ${run.failure?.message ?? 'no reason recorded'}`, 'error');
    else if (run.status === 'cancelled') say('The run was cancelled. Partial results were stored.', 'warn');
    else say(`The run finished${run.totals ? `: ${run.totals.testsPassed} test(s) passed, ${run.totals.testsFailed} failed, ${run.totals.testsOther} blocked or not run; of ${run.totals.expectedResults} expected result(s), ${run.totals.passed} passed, ${run.totals.failed} failed, ${run.totals.notVerified} not verified` : ''}.`);

    // ---- 3. report (also after a failed or cancelled run: it is made from the stored results)
    say('Step 3 of 3: making the report');
    const report = await this.report(ids, startedAt, say);
    return done(runStatus, 'report', run.failure, gen.status, run.status, report);
  }

  private async report(ids: StoryIds, startedAt: Date, say: (m: string, l?: 'info' | 'warn' | 'error') => void): Promise<ExecuteResult['report']> {
    const results = this.reporter.store.read(ids).results;
    if (!results) { say('No results are stored for this execution story, so no report was made.', 'warn'); return { state: 'skipped', message: 'No results are stored, so no report was made.', basis: null }; }
    const basis: 'this-run' | 'earlier-run' = results.endedAt >= startedAt.toISOString() ? 'this-run' : 'earlier-run';
    if (basis === 'earlier-run') say(`This run stored no new results. The report shows the results stored earlier (finished ${results.endedAt}).`, 'warn');
    try {
      await this.reporter.generate(ids);
      say('The report was made (HTML and PDF).');
      return { state: 'generated', message: null, basis };
    } catch (error) {
      const message = safeMessage(error instanceof Error ? error.message : String(error), 300);
      say(`The report could not be made: ${message} The results are kept. Use "Generate report" to try again; no test is run again.`, 'warn');
      return { state: 'failed', message, basis };
    }
  }

  /** Makes the report again from the stored, verified results. Never starts a test. */
  async generateReport(ids: StoryIds): Promise<ReportStatus> {
    try { return await this.reporter.generate(ids); } catch (error) {
      if (error instanceof ExecuteError) throw error;
      throw new ExecuteError('invalid-state', safeMessage(error instanceof Error ? error.message : String(error), 300));
    }
  }

  /**
   * The report status. Results that belong to an earlier plan stay recorded, but no report of them is offered for the current plan: the status is
   * `stale` and the files are not served.
   */
  reportStatus(ids: StoryIds): ReportStatus {
    const r = this.reporter.status(ids);
    return this.resultsAreEarlier(ids) ? { ...r, state: 'stale', reason: 'These results are for an earlier plan; no report is offered for them. Run Execute for the current plan.' } : r;
  }

  private resultsAreEarlier(ids: StoryIds): boolean { return this.reporter.store.read(ids).results?.forCurrentPlan === false; }

  /** The bytes of a current report file; refused when the report is missing, stale or damaged. */
  reportFile(ids: StoryIds, kind: 'html' | 'pdf'): { name: string; type: string; bytes: Buffer } {
    if (this.resultsAreEarlier(ids)) throw new ExecuteError('invalid-state', 'The report belongs to results of an earlier plan and is not served.');
    return { name: `playwright-report.${kind}`, type: kind === 'pdf' ? 'application/pdf' : 'text/html; charset=utf-8', bytes: this.reporter.file(ids, kind) };
  }

  /** The case outcomes of the stored results, derived by the backend (the same derivation as the report). Reads only. */
  outcomes(ids: StoryIds): ResultsView {
    const report = this.reportStatus(ids);
    const view = this.reporter.store.read(ids);
    const live = liveRunOf(ids);
    const lastError = view.state?.lastError ?? null;
    const lastFailure = !live && lastError && (!view.state?.results || lastError.at > view.state.results.endedAt) ? { stage: lastError.stage, message: lastError.message, at: lastError.at } : null;
    const empty = (problem: string | null, forCurrentPlan = false): ResultsView => ({ available: false, problem, forCurrentPlan, run: null, counts: null, cases: [], casesWithoutTests: [], requests: null, report, live, lastFailure });
    if (!view.state?.results) return empty(null);
    const text = this.reporter.store.readResults(ids);
    if (text === null) return empty(view.problems.find((p) => p.startsWith('playwright-results') || p.startsWith('playwright-evidence/')) ?? 'The recorded results do not verify and are not shown.');
    const results: PlaywrightResults | null = parseResults(text);
    if (!results) return empty('The recorded results do not match their schema and are not shown.');
    const forCurrentPlan = !!view.state.plan && results.planSha256 === view.state.plan.sha256;
    let planText: string;
    try { planText = this.reporter.store.readPlan(ids); } catch { return empty('The saved plan cannot be read, so the results cannot be matched to the approved cases.', forCurrentPlan); }
    const model = buildReportModel({
      product: productInfo(), generatedAt: this.now().toISOString(), results, resultsSha256: view.state.results.sha256, plan: parsePlanDetails(planText), readEvidence: () => null,
    });
    return {
      available: true, problem: forCurrentPlan ? null : 'These results are for an earlier plan. Run Execute again for the current plan.', forCurrentPlan,
      run: { status: model.runStatus, environment: model.scope.environment, startedAt: model.details.startedAt, endedAt: model.details.endedAt, durationMs: model.details.durationMs, partial: model.partial, partialReasons: model.partialReasons },
      counts: { cases: model.counts.cases, expectedResults: model.counts.expectedResults },
      cases: model.cases.map((c) => ({
        caseId: c.caseId, adoTestCaseId: c.adoLabel, title: c.title, outcome: c.outcome, reasons: c.reasons,
        expectedResults: { passed: c.expectedResults.filter((e) => e.status === 'passed').length, failed: c.expectedResults.filter((e) => e.status === 'failed').length, notVerified: c.expectedResults.filter((e) => e.status === 'not-verified').length },
      })),
      casesWithoutTests: model.casesWithoutTests,
      requests: { note: model.requests.note, observed: model.requests.observed, referencingSuppliedData: model.requests.referencingSuppliedData, notReferencing: model.requests.notReferencing },
      report, live, lastFailure,
    };
  }
}
