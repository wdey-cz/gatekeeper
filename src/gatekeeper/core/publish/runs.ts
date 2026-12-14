import { existsSync, readdirSync } from 'node:fs';
import { openRunStore, PipelineStoreError, type PipelineRunStore } from '../pipeline/runStore';
import { PIPELINE_STAGES, type RunRecord, type StageId } from '../pipeline/stages';
import { FetchData, LibraryAnalysisData, PlanData, TestGenerationData } from '../pipeline/stageData';
import type { ResourceSnapshot } from '../resources/schema';
import { manifestResources } from '../resources/snapshot';
import type { Analysis } from '../schemas/analysis';
import type { Dossier } from '../schemas/dossier';
import type { Review } from '../schemas/review';
import type { TestDesign } from '../schemas/testDesign';
import { assertRunId, assertStoryId, RUN_ID, StoreError, within } from './store';

/**
 * Readers of Generate runs, over the run store (`pipeline_artifacts/<project>/<story>/<run>/run.json` and its stage outputs).
 *
 * Only a run whose five stages all completed is a generation run that Review and Publication can use (`loadRun`, `listRuns`).
 * Runs that failed or wait for answers are listed only on request (`includeIncomplete`) and are never loadable. Every stage output is
 * read through the store, which checks its hash and that it was built from the current upstream outputs; anything that does not
 * verify is withheld, never shown and never repaired.
 *
 * `manifest` is kept for the consumers that read a few facts from it (project, ADO project, finish time, coverage rules, resources).
 * It is derived in memory from run.json and the stage outputs; nothing is stored as a manifest.
 */

export interface RunSummary {
  storyId: number;
  runId: string;
  command: string | null;
  /** Review-facing status: complete, incomplete (a person must look closely), or the run's own state (failed, needs_input, running, pending). */
  status: string | null;
  /** The run store's state: pending, running, completed, failed or needs_input. */
  runStatus: string;
  /** The stage that is running, failed or waiting for answers (null when the run is complete). */
  currentStage: string | null;
  statusReasons: string[];
  startedAt: string | null;
  finishedAt: string | null;
  /** The Claude CLI no longer reports a cost estimate per run in the run store; tokens and calls are in run.json. */
  costUsd: number | null;
  /** Time the pipeline worked on the run (all attempts, failed ones included). */
  durationMs: number | null;
  rootRevision: number | null;
  hasDesign: boolean;
  designValid: boolean;
  testCases: number;
  reviewStatus: string | null;
  findings: { major: number; minor: number; info: number } | null;
  hasWorkspace: boolean;
}

export interface LoadedRun {
  storyId: number;
  runId: string;
  dir: string;
  manifest: Record<string, unknown>;
  status: string;
  statusReasons: string[];
  dossier: Dossier;
  analysis: Analysis;
  design: TestDesign;
  /** The validated independent review (a complete run always has one). */
  review: Review | null;
  reviewStatus: string;
  /** SHA-256 of each stage output as recorded in run.json and as found on disk. */
  integrity: Array<{ name: string; recorded: string | null; actual: string; ok: boolean }>;
}

export class RunLoadError extends StoreError {}

export function listStories(root: string): number[] {
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory() && /^\d+$/.test(d.name))
    .map((d) => Number(d.name))
    .filter((n) => Number.isSafeInteger(n) && n > 0)
    .sort((a, b) => a - b);
}

const loadError = (error: unknown): RunLoadError => new RunLoadError(error instanceof PipelineStoreError ? error.message : `The run cannot be read: ${(error as Error).message}`);

interface StageRead<T> { data: T | null; problem: string | null }

function readStage<T>(store: PipelineRunStore, record: RunRecord, stage: StageId, schema: { safeParse: (v: unknown) => { success: true; data: T } | { success: false } }): StageRead<T> {
  const status = record.stages[stage].status;
  if (status !== 'completed') return { data: null, problem: null };
  try {
    const r = schema.safeParse(store.readStageOutput(record.storyId, record.runId, stage).data);
    return r.success ? { data: r.data, problem: null } : { data: null, problem: `The ${stage} output does not match its schema.` };
  } catch (error) { return { data: null, problem: error instanceof PipelineStoreError ? error.message : `The ${stage} output cannot be read.` }; }
}

const reviewStatusOf = (d: TestGenerationData | null): string | null => (d ? 'complete' : null);
const findingsOf = (d: TestGenerationData | null): RunSummary['findings'] => (d ? {
  major: d.review.findings.filter((f) => f.severity === 'major').length,
  minor: d.review.findings.filter((f) => f.severity === 'minor').length,
  info: d.review.findings.filter((f) => f.severity === 'info').length,
} : null);

/** The facts consumers read from a run's "manifest", derived from run.json and the stage outputs. Not a stored file. */
export function derivedManifest(record: RunRecord, fetched: FetchData | null, generated: TestGenerationData | null, statusReasons: string[]): Record<string, unknown> {
  const snapshot: ResourceSnapshot | null = fetched?.resources.snapshot ?? null;
  return {
    schemaVersion: '2.0',
    gatekeeperProject: record.gatekeeperProject,
    command: 'generate',
    stage: 'generate',
    status: statusOf(record, statusReasons),
    statusReasons,
    storyId: record.storyId,
    runId: record.runId,
    ...(record.adoProject !== null ? { inputProject: record.adoProject } : {}),
    startedAt: record.timing.startedAt,
    finishedAt: record.timing.completedAt,
    freshness: { dossierRootRevision: fetched?.dossier.rootRevision ?? null },
    stages: {
      analyze: { status: record.stages.plan.status === 'completed' ? 'complete' : 'not-run' },
      generate: generated ? { status: 'complete', coverageRules: generated.coverageRules, sourcePack: generated.sourcePack, attempts: generated.attempts, testCases: generated.design.testCases.length } : { status: 'not-run' },
      review: generated ? { status: 'complete', findings: findingsOf(generated) } : { status: 'not-run' },
    },
    ...(snapshot ? { supplementaryResources: manifestResources(snapshot) } : {}),
    pipeline: { tokens: record.tokens, llmCalls: record.llmCalls, executionMs: record.timing.executionMs },
  };
}

function statusOf(record: RunRecord, reasons: string[]): string {
  if (record.status === 'completed') return reasons.length ? 'incomplete' : 'complete';
  return record.status;
}

function summarize(root: string, storyId: number, runId: string): RunSummary | null {
  let store: PipelineRunStore;
  let record: RunRecord;
  try { ({ store, record } = openRunStore(root, storyId, runId)); } catch { return null; }
  const generated = readStage(store, record, 'test_generation', TestGenerationData);
  const fetched = readStage(store, record, 'fetch', FetchData);
  const reasons = generated.data?.statusReasons ?? [];
  const problem = generated.problem ?? fetched.problem;
  const status = problem ? 'invalid' : statusOf(record, reasons);
  return {
    storyId, runId, command: 'generate', status, runStatus: record.status, currentStage: record.currentStage,
    statusReasons: problem ? [problem] : reasons,
    startedAt: record.timing.startedAt, finishedAt: record.timing.completedAt, costUsd: null,
    durationMs: record.timing.executionMs,
    rootRevision: generated.data?.rootRevision ?? fetched.data?.dossier.rootRevision ?? null,
    hasDesign: generated.data !== null, designValid: generated.data !== null,
    testCases: generated.data?.design.testCases.length ?? 0,
    reviewStatus: reviewStatusOf(generated.data), findings: findingsOf(generated.data),
    hasWorkspace: existsSync(within(root, String(storyId), 'workspaces', runId, 'workspace.json')),
  };
}

/**
 * The runs of one story, oldest first. By default only completed runs (the ones Review can use); `includeIncomplete` also lists runs
 * that failed, wait for answers or are still running, with their real state, for the Generate screen and History.
 */
export function listRuns(root: string, storyId: number, options: { includeIncomplete?: boolean } = {}): RunSummary[] {
  assertStoryId(storyId);
  const storyDir = within(root, String(storyId));
  if (!existsSync(storyDir)) return [];
  return readdirSync(storyDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && RUN_ID.test(d.name) && existsSync(within(storyDir, d.name, 'run.json')))
    .map((d) => summarize(root, storyId, d.name))
    .filter((s): s is RunSummary => s !== null && (options.includeIncomplete === true || s.runStatus === 'completed'))
    .sort((a, b) => a.runId.localeCompare(b.runId));
}

/**
 * Loads one completed generation run for review and publication. Every stage output is verified (hash, run, story, stage and the
 * upstream outputs it was built from); a run that is not complete, or whose outputs do not verify, is refused. Files are only read.
 */
export function loadRun(root: string, storyId: number, runId: string): LoadedRun {
  assertStoryId(storyId);
  assertRunId(runId);
  let opened: { store: PipelineRunStore; record: RunRecord };
  try { opened = openRunStore(root, storyId, runId); } catch (error) { throw loadError(error); }
  const { store, record } = opened;
  if (record.status !== 'completed') {
    throw new RunLoadError(`Run ${runId} is not complete (it is ${record.status.replace('_', ' ')}${record.currentStage ? `, at ${record.currentStage}` : ''}), so its test cases cannot be reviewed or published yet.`);
  }
  const stage = <T>(name: StageId, schema: { safeParse: (v: unknown) => { success: true; data: T } | { success: false } }): T => {
    const r = readStage(store, record, name, schema);
    if (!r.data) throw new RunLoadError(`${r.problem ?? `Stage ${name} has no output`}; refusing to use run ${runId}.`);
    return r.data;
  };
  const fetched = stage('fetch', FetchData);
  const plan = stage('plan', PlanData);
  stage('library_analysis', LibraryAnalysisData);
  const generated = stage('test_generation', TestGenerationData);
  if (generated.design.rootId !== storyId) throw new RunLoadError(`Run ${runId} is for story ${generated.design.rootId}, not ${storyId}.`);
  const integrity = PIPELINE_STAGES.map((s) => {
    const out = record.stages[s].output;
    return { name: s, recorded: out?.sha256 ?? null, actual: out?.sha256 ?? '', ok: out !== null };
  });
  const reasons = generated.statusReasons;
  return {
    storyId, runId, dir: store.runDirPath(storyId, runId),
    manifest: derivedManifest(record, fetched, generated, reasons),
    status: statusOf(record, reasons), statusReasons: reasons,
    dossier: fetched.dossier as Dossier, analysis: plan.analysis, design: generated.design, review: generated.review, reviewStatus: 'complete', integrity,
  };
}

export interface RunView {
  summary: RunSummary;
  manifest: Record<string, unknown>;
  dossier: Dossier | null;
  analysis: Analysis | null;
  analysisValid: boolean;
  analysisIssues: unknown[];
  design: TestDesign | null;
  designValid: boolean;
  designIssues: unknown[];
  review: Review | null;
  reviewStatus: string | null;
  coverage: unknown;
  /** One entry per stage that has an output: whether it verified. */
  integrity: Array<{ name: string; ok: boolean }>;
  /** Stage outputs that failed verification; their content is withheld. */
  tampered: string[];
  problems: string[];
  /** The run store's record of the run (state, stages, attempts, tokens, time). */
  record: RunRecord;
}

/**
 * Read-only view of any run (complete, failed or waiting for answers). Every stage output is verified through the store; one that
 * does not verify is withheld, never shown. Nothing is modified.
 */
export function readRunView(root: string, storyId: number, runId: string): RunView {
  assertStoryId(storyId);
  assertRunId(runId);
  let opened: { store: PipelineRunStore; record: RunRecord };
  try { opened = openRunStore(root, storyId, runId); } catch (error) { throw loadError(error); }
  const { store, record } = opened;
  const problems: string[] = [];
  const tampered: string[] = [];
  const integrity: Array<{ name: string; ok: boolean }> = [];
  const read = <T>(stage: StageId, schema: { safeParse: (v: unknown) => { success: true; data: T } | { success: false } }): T | null => {
    const r = readStage(store, record, stage, schema);
    if (record.stages[stage].output) integrity.push({ name: stage, ok: r.problem === null });
    if (r.problem) { tampered.push(stage); problems.push(`Withheld because it does not verify: ${stage} (${r.problem})`); }
    return r.data;
  };
  const fetched = read('fetch', FetchData);
  const plan = read('plan', PlanData);
  read('library_analysis', LibraryAnalysisData);
  const generated = read('test_generation', TestGenerationData);
  const summary = summarize(root, storyId, runId) as RunSummary;
  return {
    summary, manifest: derivedManifest(record, fetched, generated, generated?.statusReasons ?? []),
    dossier: (fetched?.dossier as Dossier | undefined) ?? null, analysis: plan?.analysis ?? null, analysisValid: plan !== null, analysisIssues: plan?.warnings ?? [],
    design: generated?.design ?? null, designValid: generated !== null, designIssues: generated?.designWarnings ?? [],
    review: generated?.review ?? null, reviewStatus: reviewStatusOf(generated), coverage: generated?.coverage ?? null, integrity, tampered, problems, record,
  };
}
