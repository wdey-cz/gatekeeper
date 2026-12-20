import type { Request, Router } from 'express';
import { z } from 'zod';
import type { GatekeeperConfig } from '../config';
import type { LibraryResolution } from '../resources/snapshot';
import { retryGenerateRun, type GenerateResult, type GenerateRunDeps } from '../pipeline/generatePipeline';
import { openRunStore, PipelineStoreError } from '../pipeline/runStore';
import { bindAnswers } from '../pipeline/questions';
import { PIPELINE_STAGES, type RunRecord, type RunRequest } from '../pipeline/stages';
import type { LibraryAnalysisData, PlanData } from '../pipeline/stageData';
import { listRuns } from '../publish/runs';
import type { JobContext, JobOutcome, ProjectJobs } from './jobs';

/**
 * Generate pipeline routes: what a run is doing, which questions it waits on, and retry (with answers). They only read run.json and
 * the verified stage outputs, and queue a job; every rule (what may rerun, answer binding, verification) is in the run store and
 * the pipeline. There is no route that starts a stage directly, edits an output or accepts a question or answer from anything but
 * the strict body below. A retry is one Claude job at a time, like every other Claude job.
 */

export interface PipelineRouteDeps {
  api: Router;
  config: GatekeeperConfig;
  /** The project's view of the shared job queue. */
  jobs: ProjectJobs;
  storyParam: (raw: string) => number;
  runParam: (raw: string) => string;
  /** The deps of a pipeline job: the job's Claude runner, stage announcements and the process-wide settings. */
  jobDeps: (ctx: JobContext) => GenerateRunDeps;
  /** Library and run-only resources for a run whose fetch has not completed (resolved again from the run's recorded request). */
  resourcesFor: (storyId: number, request: RunRequest['resources'] | undefined) => Promise<LibraryResolution | undefined>;
  /** Reads the Review clarifications of the run a run's request names, for a run whose fetch has not completed (then frozen by fetch). */
  clarificationsFor?: (storyId: number, sourceRunId: string) => NonNullable<GenerateRunDeps['clarifications']>;
}

const AnswerBody = z.object({
  answers: z.array(z.object({ questionId: z.string().regex(/^Q-\d{2}$/), answer: z.string().min(1).max(1000) }).strict()).max(8).optional(),
}).strict();

/** The outcome of a generate job (a new run or a retry) from the pipeline's result. */
export function generateJobOutcome(r: GenerateResult): JobOutcome {
  const state: JobOutcome['state'] = r.failure?.kind === 'cancelled' ? 'cancelled'
    : r.status === 'complete' ? 'completed' : r.status === 'incomplete' || r.status === 'needs_input' ? 'incomplete' : 'failed';
  const failed = r.status === 'failed' || r.status === 'invalid';
  return {
    state, runId: r.runId,
    result: {
      status: r.status, runStatus: r.runStatus, stoppedAt: r.stoppedAt, statusReasons: r.statusReasons, testCases: r.design?.testCases.length ?? 0,
      traceability: r.traceability ?? 'not-run', questions: r.questions.length,
    },
    error: failed ? (r.failure?.message ?? r.statusReasons.at(-1) ?? 'The run failed.') : null,
  };
}

/** A run as the Generate screen shows it: state per stage, usage, the failure and the open questions. Never stage content. */
function runView(record: RunRecord, questions: LibraryAnalysisData['questions'], answers: PlanData['answers'] | null) {
  const stages = PIPELINE_STAGES.map((stage) => {
    const s = record.stages[stage];
    const last = s.attempts.at(-1) ?? null;
    return {
      stage, status: s.status, startedAt: s.startedAt, completedAt: s.completedAt, executionMs: s.executionMs, attempts: s.attempts.length,
      tokens: s.tokens, llmCalls: s.llmCalls,
      error: s.status === 'failed' && last?.error ? { code: last.error.code, message: last.error.message } : null,
    };
  });
  const failed = stages.find((s) => s.status === 'failed') ?? null;
  return {
    runId: record.runId, storyId: record.storyId, status: record.status, currentStage: record.currentStage, createdAt: record.createdAt, updatedAt: record.updatedAt,
    timing: record.timing, tokens: record.tokens, llmCalls: record.llmCalls, stages,
    failure: failed?.error ? { stage: failed.stage, ...failed.error } : null,
    questions, answers,
    /** The earlier run whose Review answers this run uses as clarifications (null: none). */
    clarificationsFrom: record.request?.clarificationsFrom ?? null,
    // A run can be retried when it stopped (failed, or waiting for answers). A completed or running run cannot.
    canRetry: record.status === 'failed' || record.status === 'needs_input',
  };
}

export function registerPipelineRoutes(d: PipelineRouteDeps): void {
  const { api, config } = d;
  const open = (storyId: number, runId: string) => {
    try { return openRunStore(config.artifactRoot, storyId, runId); } catch (error) {
      if (error instanceof PipelineStoreError && error.code === 'not-found') throw new PipelineStoreError('not-found', `Run ${runId} of story ${storyId} does not exist.`);
      throw error;
    }
  };
  const ids = (req: Request) => ({ storyId: d.storyParam(String(req.params.storyId)), runId: d.runParam(String(req.params.runId)) });

  // Every run of the story with its real state (failed and waiting runs included); Review's own list shows completed runs only.
  api.get('/stories/:storyId/pipeline-runs', (req, res) => {
    res.json(listRuns(config.artifactRoot, d.storyParam(String(req.params.storyId)), { includeIncomplete: true }));
  });

  api.get('/stories/:storyId/runs/:runId/pipeline', (req, res) => {
    const { storyId, runId } = ids(req);
    const { store, record } = open(storyId, runId);
    let questions: LibraryAnalysisData['questions'] = [];
    let answers: PlanData['answers'] | null = null;
    if (record.stages.library_analysis.status === 'needs_input') {
      try { questions = (store.readPendingOutput(storyId, runId, 'library_analysis').data as LibraryAnalysisData).questions; } catch { /* the questions are withheld; the run view still reports needs_input */ }
    }
    if (record.stages.plan.status === 'completed') {
      try { answers = (store.readStageOutput(storyId, runId, 'plan').data as PlanData).answers; } catch { answers = null; }
    }
    res.json(runView(record, questions, answers));
  });

  api.post('/stories/:storyId/runs/:runId/pipeline/retry', async (req, res) => {
    const { storyId, runId } = ids(req);
    const b = AnswerBody.parse(req.body ?? {});
    const { store, record } = open(storyId, runId);
    // Checked before queueing, so the person gets an immediate, plain answer instead of a failed job.
    if (record.status === 'completed') throw new PipelineStoreError('invalid-state', 'This run is already complete; there is nothing to retry.');
    if (record.status === 'running') throw new PipelineStoreError('busy', 'This run is already being worked on. Wait for it to finish.');
    if (record.status === 'pending') throw new PipelineStoreError('invalid-state', 'This run has not started; there is nothing to retry.');
    if (record.stages.library_analysis.status === 'needs_input') {
      if (!b.answers) throw new PipelineStoreError('invalid-state', 'This run is waiting for answers. Answer every question, then retry.');
      bindAnswers((store.readPendingOutput(storyId, runId, 'library_analysis').data as LibraryAnalysisData).questions, b.answers);
    } else if (b.answers) {
      throw new PipelineStoreError('invalid-state', 'This run has no open questions, so there is nothing to answer.');
    }
    const libraryResources = record.stages.fetch.status === 'completed' ? undefined : await d.resourcesFor(storyId, record.request?.resources);
    // Once fetch completed, its frozen copy is used and nothing is read again.
    const from = record.stages.fetch.status === 'completed' ? undefined : record.request?.clarificationsFrom;
    const clarifications = from && d.clarificationsFor ? d.clarificationsFor(storyId, from) : undefined;
    const job = d.jobs.submit({ kind: 'generate', storyId, runId }, async (ctx) => {
      const r = await retryGenerateRun(storyId, runId, config, 'generate', { ...d.jobDeps(ctx), ...(libraryResources ? { libraryResources } : {}), ...(clarifications ? { clarifications } : {}) }, b.answers);
      return generateJobOutcome(r);
    });
    res.status(202).json(job);
  });
}
