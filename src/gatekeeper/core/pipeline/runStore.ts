import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import { PROJECT_ID } from '../../projects/schema';
import { SECRET_IN_TEXT } from '../../projects/context';
import { newRunId } from '../output/artifacts';
import { assertRunId, assertStoryId, RUN_ID, sha256, withLock, within, writeJsonAtomic, writeJsonExclusive } from '../publish/store';
import type { TokenUsage } from '../runtime/stream';
import { elapsedMs, runAccounting, stageAccounting } from './accounting';
import {
  ATTEMPT_ID, downstreamOf, PIPELINE_STAGES, RUN_SCHEMA_VERSION, RunRecordSchema, StageIdSchema, StageOutputEnvelopeSchema, STAGE_OUTPUT_SCHEMA_VERSION, TokenUsageSchema, upstreamOf,
  type AttemptRecord, type RunRecord, type RunRequest, type StageId, type StageOutputEnvelope, type StageRecord,
} from './stages';

/**
 * The run store of the Generate pipeline: one folder per run under the project's artifact root
 * (`pipeline_artifacts/<project>/<story>/<run>/`), holding `run.json`, the validated output of every completed stage and every
 * attempt, failed ones included. It is a store, not a workflow engine: it decides nothing about what a stage does. It guarantees
 * that
 *   - nothing leaves the run folder (project, story, run, stage and attempt names are validated and every path is contained),
 *   - every file is written atomically and a history file is never overwritten (attempts are only added; a superseded output moves
 *     into the folder of the attempt that produced it),
 *   - a stage can start only when every upstream output exists, is intact (hash) and is still the one it was built from,
 *   - one operation at a time works on a run (an exclusive lease that is refused at once, not queued),
 *   - credentials never reach a file (text is scrubbed on the way in), and
 *   - accounting is derived from the attempts alone (accounting.ts), so a retry can never be counted twice.
 */

export type StoreErrorCode =
  | 'invalid-input' | 'not-found' | 'isolation' | 'busy' | 'invalid-state' | 'invalid-output'
  | 'upstream-incomplete' | 'upstream-missing' | 'upstream-corrupt' | 'upstream-stale' | 'run-corrupt';

export class PipelineStoreError extends Error {
  constructor(readonly code: StoreErrorCode, message: string) { super(message); this.name = 'PipelineStoreError'; }
}

export interface PipelineStoreDeps {
  now?: () => Date;
  /** Literal secret values (for example the PAT and its encoded forms) that must never be written; replaced by [redacted]. */
  secrets?: () => readonly string[];
}

export interface LogLine { at?: string; level?: 'info' | 'warn' | 'error'; message: string }

export interface AttemptFailure {
  code: string;
  message: string;
  details?: unknown;
  logs?: readonly LogLine[];
  tokens?: TokenUsage | null;
  llmCalls?: number | null;
}

export interface AttemptSuccess {
  /** The stage's data. It must be JSON; `validate` (the stage's own schema check) must accept it before the stage is marked completed. */
  data: unknown;
  /** The output is valid and kept, but the stage cannot count as completed until the user answers questions it contains. */
  needsInput?: boolean;
  validate?: (data: unknown) => void;
  tokens?: TokenUsage | null;
  llmCalls?: number | null;
  logs?: readonly LogLine[];
}

export interface StageCheck { stage: StageId; state: 'ok' | 'not-completed' | 'problem'; code?: StoreErrorCode; message?: string }

const SECRET_KEY = /(pass(word|wd)?|secret|token|api[_-]?key|authorization|cookie|credential|\bpat\b)/i;
const OUTPUT_FILE = 'output.json';

export class PipelineRunStore {
  private readonly now: () => Date;
  readonly root: string;
  readonly projectId: string;

  constructor(opts: { artifactRoot: string; projectId: string }, private readonly deps: PipelineStoreDeps = {}) {
    if (!PROJECT_ID.test(opts.projectId)) throw new PipelineStoreError('invalid-input', `Invalid project ID: ${JSON.stringify(opts.projectId)}`);
    this.projectId = opts.projectId;
    this.root = path.resolve(opts.artifactRoot);
    this.now = deps.now ?? (() => new Date());
  }

  // ------------------------------------------------------------------ paths (every one validated and contained)

  private ids(storyId: number, runId: string): void {
    try { assertStoryId(storyId); assertRunId(runId); } catch (error) { throw new PipelineStoreError('invalid-input', (error as Error).message); }
  }
  private stageName(stage: string): StageId {
    const r = StageIdSchema.safeParse(stage);
    if (!r.success) throw new PipelineStoreError('invalid-input', `Unknown pipeline stage: ${JSON.stringify(stage)}`);
    return r.data;
  }
  /** The run folder. It is the only place a run writes to. */
  runDirPath(storyId: number, runId: string): string { this.ids(storyId, runId); return within(this.root, String(storyId), runId); }
  private stageDir(storyId: number, runId: string, stage: StageId): string { return within(this.runDirPath(storyId, runId), 'stages', stage); }
  private attemptDir(storyId: number, runId: string, stage: StageId, attemptId: string): string {
    if (!ATTEMPT_ID.test(attemptId)) throw new PipelineStoreError('invalid-input', `Invalid attempt ID: ${JSON.stringify(attemptId)}`);
    return within(this.stageDir(storyId, runId, stage), 'attempts', attemptId);
  }
  private runFile(storyId: number, runId: string): string { return within(this.runDirPath(storyId, runId), 'run.json'); }
  private rel(...parts: string[]): string { return parts.join('/'); }

  private iso(): string { return this.now().toISOString(); }

  // ------------------------------------------------------------------ scrubbing (no credential reaches a file)

  private scrubText(text: string): string {
    let out = text;
    for (const secret of this.deps.secrets?.() ?? []) if (secret.length >= 8) out = out.split(secret).join('[redacted]');
    out = out.replace(/\b(Basic|Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [redacted]');
    return out.replace(new RegExp(SECRET_IN_TEXT.source, 'gi'), (_m, key: string) => `${key}: [redacted]`);
  }
  private scrub(value: unknown): unknown {
    if (typeof value === 'string') return this.scrubText(value);
    if (Array.isArray(value)) return value.map((v) => this.scrub(v));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, SECRET_KEY.test(k) ? '[redacted]' : this.scrub(v)]));
    return value;
  }

  // ------------------------------------------------------------------ run record

  private blankStage(): StageRecord {
    return { status: 'pending', startedAt: null, completedAt: null, ...stageAccounting([]), output: null, attempts: [] };
  }

  /** Creates a new run (a new, unique run ID) with its folders and `run.json`. */
  async createRun(input: { storyId: number; adoProject: string | null; request?: RunRequest | null; runId?: string }): Promise<RunRecord> {
    assertStoryId(input.storyId);
    const at = this.now();
    const storyDir = within(this.root, String(input.storyId));
    mkdirSync(storyDir, { recursive: true });
    let runId = '';
    if (input.runId !== undefined) {
      // A caller-chosen ID (tests and imports of a known run): validated, and never an existing run.
      assertRunId(input.runId);
      runId = input.runId;
      try { mkdirSync(within(storyDir, runId)); } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new PipelineStoreError('invalid-state', `Run ${runId} already exists and was not overwritten.`);
        throw error;
      }
    }
    for (let tries = 0; input.runId === undefined; tries += 1) {
      runId = newRunId(at);
      try { mkdirSync(within(storyDir, runId)); break; } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || tries >= 5) throw error;
      }
    }
    for (const stage of PIPELINE_STAGES) mkdirSync(within(this.runDirPath(input.storyId, runId), 'stages', stage, 'attempts'), { recursive: true });
    const stamp = at.toISOString();
    const record: RunRecord = {
      schemaVersion: RUN_SCHEMA_VERSION, kind: 'pipeline-run', runId, gatekeeperProject: this.projectId, adoProject: input.adoProject, storyId: input.storyId,
      request: input.request ?? null, createdAt: stamp, updatedAt: stamp, status: 'pending', currentStage: PIPELINE_STAGES[0],
      timing: { startedAt: stamp, completedAt: null, elapsedMs: null, executionMs: 0 },
      ...(({ tokens, llmCalls }) => ({ tokens, llmCalls }))(runAccounting({})),
      stages: { fetch: this.blankStage(), plan: this.blankStage(), library_analysis: this.blankStage(), traceability: this.blankStage(), test_generation: this.blankStage() },
    };
    writeJsonExclusive(this.runFile(input.storyId, runId), RunRecordSchema.parse(record));
    return record;
  }

  /** The IDs of the runs of one story that have a run.json, oldest first. Folders without one are not runs of this store. */
  listRunIds(storyId: number): string[] {
    assertStoryId(storyId);
    const dir = within(this.root, String(storyId));
    if (!existsSync(dir)) return [];
    return readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && RUN_ID.test(d.name) && existsSync(within(dir, d.name, 'run.json')))
      .map((d) => d.name).sort();
  }

  /** The IDs of the stories that have at least one run in this store. */
  listStoryIds(): number[] {
    if (!existsSync(this.root)) return [];
    return readdirSync(this.root, { withFileTypes: true })
      .filter((d) => d.isDirectory() && /^\d{1,15}$/.test(d.name))
      .map((d) => Number(d.name)).filter((n) => Number.isSafeInteger(n) && n > 0).sort((a, b) => a - b);
  }

  /** Reads and validates `run.json`. A run that belongs to another project or story, or does not match its schema, is refused. */
  readRun(storyId: number, runId: string): RunRecord {
    const file = this.runFile(storyId, runId);
    if (!existsSync(file)) throw new PipelineStoreError('not-found', `Run ${runId} of story ${storyId} does not exist.`);
    let raw: unknown;
    try { raw = JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, '')); } catch { throw new PipelineStoreError('run-corrupt', `run.json of run ${runId} is not valid JSON; nothing was used.`); }
    const parsed = RunRecordSchema.safeParse(raw);
    if (!parsed.success) throw new PipelineStoreError('run-corrupt', `run.json of run ${runId} does not match its schema; nothing was used.`);
    const r = parsed.data;
    if (r.gatekeeperProject !== this.projectId || r.storyId !== storyId || r.runId !== runId) {
      throw new PipelineStoreError('isolation', `Run ${runId} does not belong to project ${this.projectId} and story ${storyId}.`);
    }
    return r;
  }

  /** One short read-modify-write of run.json under the folder lock. Totals, status and timing are recomputed from the attempts. */
  private async update<T>(storyId: number, runId: string, fn: (record: RunRecord, at: string) => T): Promise<{ record: RunRecord; value: T }> {
    const dir = this.runDirPath(storyId, runId);
    return withLock(dir, () => {
      const record = this.readRun(storyId, runId);
      const at = this.iso();
      const value = fn(record, at);
      this.derive(record, at);
      writeJsonAtomic(this.runFile(storyId, runId), RunRecordSchema.parse(record));
      return { record, value };
    });
  }

  private derive(r: RunRecord, at: string): void {
    for (const stage of PIPELINE_STAGES) Object.assign(r.stages[stage], stageAccounting(r.stages[stage].attempts));
    const total = runAccounting(r.stages);
    r.tokens = total.tokens; r.llmCalls = total.llmCalls; r.timing.executionMs = total.executionMs;
    const statuses = PIPELINE_STAGES.map((s) => r.stages[s].status);
    const active = PIPELINE_STAGES.find((s) => r.stages[s].status === 'running')
      ?? PIPELINE_STAGES.find((s) => r.stages[s].status === 'failed' || r.stages[s].status === 'needs_input')
      ?? PIPELINE_STAGES.find((s) => r.stages[s].status !== 'completed') ?? null;
    r.currentStage = active;
    if (statuses.every((s) => s === 'completed')) r.status = 'completed';
    else if (statuses.includes('running')) r.status = 'running';
    else if (statuses.includes('failed')) r.status = 'failed';
    else if (statuses.includes('needs_input')) r.status = 'needs_input';
    else r.status = statuses.some((s) => s === 'completed') ? 'running' : 'pending';
    r.timing.completedAt = r.status === 'completed' ? (r.timing.completedAt ?? at) : null;
    r.timing.elapsedMs = elapsedMs(r.timing.startedAt, r.timing.completedAt);
    r.updatedAt = at;
  }

  // ------------------------------------------------------------------ the exclusive lease (one operation per run)

  /**
   * Runs `fn` as the only operation on this run. A second caller is refused at once (not queued): two retries of the same run must
   * never overlap. A lease left by a process that no longer exists is replaced.
   */
  async runExclusive<T>(storyId: number, runId: string, fn: () => T | Promise<T>): Promise<T> {
    const dir = this.runDirPath(storyId, runId);
    if (!existsSync(dir)) throw new PipelineStoreError('not-found', `Run ${runId} of story ${storyId} does not exist.`);
    const lease = within(dir, '.lease');
    const take = (): boolean => {
      try { mkdirSync(lease); writeJsonAtomic(within(lease, 'owner.json'), { pid: process.pid, at: this.iso() }); return true; } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
        throw error;
      }
    };
    if (!take()) {
      let alive = true;
      try {
        const owner = JSON.parse(readFileSync(within(lease, 'owner.json'), 'utf8')) as { pid?: number };
        if (typeof owner.pid === 'number') { try { process.kill(owner.pid, 0); } catch (e) { alive = (e as NodeJS.ErrnoException).code === 'EPERM'; } }
      } catch { alive = false; }
      if (alive) throw new PipelineStoreError('busy', `Run ${runId} is already being worked on. Wait for it to finish; it was not started again.`);
      rmSync(lease, { recursive: true, force: true });
      if (!take()) throw new PipelineStoreError('busy', `Run ${runId} is already being worked on. Wait for it to finish; it was not started again.`);
    }
    try { return await fn(); } finally { rmSync(lease, { recursive: true, force: true }); }
  }

  // ------------------------------------------------------------------ stage outputs (read and verify)

  /**
   * Verifies the current output of one stage: it exists, its bytes match the hash recorded in run.json, its envelope names this run,
   * story, stage and attempt, and every upstream output it was built from is still the current one. Nothing is repaired.
   */
  private verify(record: RunRecord, stage: StageId, allowNeedsInput = false): StageOutputEnvelope {
    const s = record.stages[stage];
    if (!(s.status === 'completed' || (allowNeedsInput && s.status === 'needs_input')) || !s.output) throw new PipelineStoreError('upstream-incomplete', `Stage ${stage} has not completed, so its output cannot be used.`);
    const file = within(this.runDirPath(record.storyId, record.runId), ...s.output.path.split('/'));
    if (!existsSync(file)) throw new PipelineStoreError('upstream-missing', `The output of stage ${stage} is missing (${s.output.path}). Nothing was reused.`);
    const text = readFileSync(file, 'utf8');
    if (sha256(text) !== s.output.sha256) throw new PipelineStoreError('upstream-corrupt', `The output of stage ${stage} does not match its recorded hash and was not used.`);
    let envelope: StageOutputEnvelope;
    try { envelope = StageOutputEnvelopeSchema.parse(JSON.parse(text)); } catch { throw new PipelineStoreError('upstream-corrupt', `The output of stage ${stage} is not a valid stage output and was not used.`); }
    if (envelope.stage !== stage || envelope.runId !== record.runId || envelope.storyId !== record.storyId || envelope.attemptId !== s.output.attemptId) {
      throw new PipelineStoreError('upstream-corrupt', `The output of stage ${stage} names a different run, story, stage or attempt and was not used.`);
    }
    const wanted = upstreamOf(stage);
    if (Object.keys(envelope.upstream).sort().join() !== [...wanted].sort().join()) throw new PipelineStoreError('upstream-corrupt', `The output of stage ${stage} does not list the upstream outputs it should and was not used.`);
    for (const up of wanted) {
      const current = record.stages[up].output?.sha256;
      if (!current || envelope.upstream[up] !== current) throw new PipelineStoreError('upstream-stale', `The output of stage ${stage} was built from an earlier output of stage ${up}; it is no longer valid.`);
    }
    return envelope;
  }

  /** The verified data of a completed stage, for the next stage to consume. Throws when it is missing, corrupt or stale. */
  readStageOutput(storyId: number, runId: string, stage: string): { data: unknown; sha256: string; attemptId: string } {
    const st = this.stageName(stage);
    const record = this.readRun(storyId, runId);
    const envelope = this.verify(record, st);
    return { data: envelope.data, sha256: record.stages[st].output!.sha256, attemptId: envelope.attemptId };
  }

  /**
   * The verified output of a stage that is waiting for the user's answers (its output is valid, but the stage is not completed).
   * Reading it is how the questions are shown; nothing downstream can use it.
   */
  readPendingOutput(storyId: number, runId: string, stage: string): { data: unknown; sha256: string; attemptId: string } {
    const st = this.stageName(stage);
    const record = this.readRun(storyId, runId);
    const envelope = this.verify(record, st, true);
    return { data: envelope.data, sha256: record.stages[st].output!.sha256, attemptId: envelope.attemptId };
  }

  /** Records the Azure DevOps project of the story once the fetched story has confirmed it. It can be set once and never changed. */
  async recordAdoProject(storyId: number, runId: string, project: string): Promise<RunRecord> {
    const { record } = await this.update(storyId, runId, (r) => {
      if (r.adoProject !== null && r.adoProject !== project) throw new PipelineStoreError('invalid-state', `Run ${runId} already records project ${r.adoProject}; it was not changed.`);
      r.adoProject = project;
    });
    return record;
  }

  /** The state of every stage of a run, for display and for checking before a retry. Reads only. */
  checkRun(storyId: number, runId: string): StageCheck[] {
    const record = this.readRun(storyId, runId);
    return PIPELINE_STAGES.map((stage): StageCheck => {
      if (record.stages[stage].status !== 'completed') return { stage, state: 'not-completed' };
      try { this.verify(record, stage); return { stage, state: 'ok' }; } catch (error) {
        const e = error as PipelineStoreError;
        return { stage, state: 'problem', code: e.code, message: e.message };
      }
    });
  }

  // ------------------------------------------------------------------ attempts

  private closeOrphans(record: RunRecord, at: string): void {
    for (const stage of PIPELINE_STAGES) {
      const s = record.stages[stage];
      for (const a of s.attempts) {
        if (a.status !== 'running') continue;
        // Only reached while the caller holds the run lease, so nobody is still working on it: the process that started it is gone.
        const dir = this.attemptDir(record.storyId, record.runId, stage, a.attemptId);
        const errorPath = this.rel('stages', stage, 'attempts', a.attemptId, 'error.json');
        if (!existsSync(within(dir, 'error.json'))) writeJsonExclusive(within(dir, 'error.json'), { attemptId: a.attemptId, stage, at, code: 'interrupted', message: 'The attempt did not finish (the process stopped). Its duration and usage are unknown.' });
        Object.assign(a, { status: 'failed', endedAt: at, durationMs: null, tokens: null, llmCalls: null, error: { path: errorPath, code: 'interrupted', message: 'The attempt did not finish (the process stopped).' } });
        if (s.status === 'running') s.status = 'failed';
      }
    }
  }

  /**
   * Starts an attempt of `stage`. Every upstream stage must be completed and intact (`upstream-*` errors name the problem and nothing
   * is started). An attempt of a stage that has already completed needs `rerun: true`, which is how new answers are given to it.
   * `additionalInput` (the user's answers) is saved, scrubbed, in the attempt folder.
   */
  async beginAttempt(storyId: number, runId: string, stage: string, opts: { additionalInput?: unknown; rerun?: boolean } = {}): Promise<{ attemptId: string; attemptDir: string }> {
    const st = this.stageName(stage);
    const { value } = await this.update(storyId, runId, (record, at) => {
      for (const up of upstreamOf(st)) this.verify(record, up);
      const s = record.stages[st];
      if (s.status === 'completed' && !opts.rerun) throw new PipelineStoreError('invalid-state', `Stage ${st} has already completed. To run it again with new information, retry it explicitly.`);
      this.closeOrphans(record, at);
      const next = s.attempts.reduce((n, a) => Math.max(n, Number(a.attemptId.slice('attempt-'.length))), 0) + 1;
      const attemptId = `attempt-${String(next).padStart(3, '0')}`;
      const dir = this.attemptDir(storyId, runId, st, attemptId);
      try { mkdirSync(dir, { recursive: false }); } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new PipelineStoreError('invalid-state', `${attemptId} of stage ${st} already exists on disk and was not overwritten.`);
        mkdirSync(path.dirname(dir), { recursive: true });
        mkdirSync(dir);
      }
      let input: string | null = null;
      if (opts.additionalInput !== undefined) {
        writeJsonExclusive(within(dir, 'input.json'), this.scrub(opts.additionalInput));
        input = this.rel('stages', st, 'attempts', attemptId, 'input.json');
      }
      const attempt: AttemptRecord = { attemptId, status: 'running', reason: s.attempts.length === 0 ? 'initial' : 'retry', startedAt: at, endedAt: null, durationMs: null, tokens: null, llmCalls: null, input, error: null, logs: null, output: null };
      s.attempts.push(attempt);
      s.status = 'running';
      s.startedAt = s.startedAt ?? at;
      return { attemptId, attemptDir: dir };
    });
    return value;
  }

  private attemptOf(record: RunRecord, stage: StageId, attemptId: string): AttemptRecord {
    const a = record.stages[stage].attempts.find((x) => x.attemptId === attemptId);
    if (!a) throw new PipelineStoreError('not-found', `Stage ${stage} has no ${attemptId}.`);
    if (a.status !== 'running') throw new PipelineStoreError('invalid-state', `${attemptId} of stage ${stage} is not running (it is ${a.status}).`);
    return a;
  }

  private duration(a: AttemptRecord, at: string): number {
    return Math.max(0, Date.parse(at) - Date.parse(a.startedAt));
  }

  /** Moves a current output into the folder of the attempt that produced it (history is kept, never overwritten). */
  private archiveOutput(record: RunRecord, stage: StageId): void {
    const s = record.stages[stage];
    if (!s.output) return;
    const from = within(this.runDirPath(record.storyId, record.runId), ...s.output.path.split('/'));
    const to = within(this.attemptDir(record.storyId, record.runId, stage, s.output.attemptId), 'output.json');
    if (existsSync(to)) throw new PipelineStoreError('invalid-state', `The archive of ${s.output.attemptId} of stage ${stage} already exists and was not overwritten.`);
    if (existsSync(from)) renameSync(from, to);
    const producer = s.attempts.find((a) => a.attemptId === s.output!.attemptId);
    if (producer) producer.output = this.rel('stages', stage, 'attempts', s.output.attemptId, 'output.json');
    s.output = null;
    s.completedAt = null;
  }

  /**
   * Completes the attempt: the data is checked (JSON, then the stage's own validator), written atomically as `output.json` and only
   * then referenced from run.json. A previous output of the same stage, and every output downstream of it, is archived (the stages
   * after it go back to pending, because they were built from the old output).
   */
  async succeedAttempt(storyId: number, runId: string, stage: string, attemptId: string, result: AttemptSuccess): Promise<RunRecord> {
    const st = this.stageName(stage);
    this.attemptDir(storyId, runId, st, attemptId); // validates the names before anything is looked up
    let data: unknown;
    try { data = JSON.parse(JSON.stringify(result.data)); } catch { throw new PipelineStoreError('invalid-output', `The output of stage ${st} is not valid JSON.`); }
    if (data === undefined) throw new PipelineStoreError('invalid-output', `Stage ${st} produced no output.`);
    try { result.validate?.(data); } catch (error) { throw new PipelineStoreError('invalid-output', `The output of stage ${st} did not pass its validation: ${this.scrubText((error as Error).message).slice(0, 400)}`); }
    TokenUsageSchema.nullable().optional().parse(result.tokens);
    const { record } = await this.update(storyId, runId, (r, at) => {
      const attempt = this.attemptOf(r, st, attemptId);
      for (const up of upstreamOf(st)) this.verify(r, up);
      const stageDir = this.stageDir(storyId, runId, st);
      this.archiveOutput(r, st);
      // A file left by a crash between writing an output and recording it is not part of any record: keep it out of the way.
      if (existsSync(within(stageDir, OUTPUT_FILE))) renameSync(within(stageDir, OUTPUT_FILE), within(this.attemptDir(storyId, runId, st, attemptId), 'unreferenced-output.json'));
      for (const down of downstreamOf(st)) {
        this.archiveOutput(r, down);
        if (r.stages[down].status !== 'pending') r.stages[down].status = 'pending';
      }
      const upstream = Object.fromEntries(upstreamOf(st).map((u) => [u, r.stages[u].output!.sha256]));
      const envelope: StageOutputEnvelope = { schemaVersion: STAGE_OUTPUT_SCHEMA_VERSION, kind: 'pipeline-stage-output', stage: st, runId, storyId, attemptId, producedAt: at, upstream, data };
      const digest = writeJsonAtomic(within(stageDir, OUTPUT_FILE), StageOutputEnvelopeSchema.parse(envelope));
      const outPath = this.rel('stages', st, OUTPUT_FILE);
      if (result.logs?.length) {
        writeJsonExclusive(within(this.attemptDir(storyId, runId, st, attemptId), 'logs.json'), this.logLines(result.logs, at));
        attempt.logs = this.rel('stages', st, 'attempts', attemptId, 'logs.json');
      }
      Object.assign(attempt, { status: 'succeeded', endedAt: at, durationMs: this.duration(attempt, at), tokens: result.tokens ?? null, llmCalls: result.llmCalls ?? null, output: outPath });
      r.stages[st].output = { path: outPath, sha256: digest, attemptId, producedAt: at };
      r.stages[st].status = result.needsInput ? 'needs_input' : 'completed';
      r.stages[st].completedAt = result.needsInput ? null : at;
    });
    return record;
  }

  private logLines(lines: readonly LogLine[], at: string): unknown[] {
    return lines.slice(0, 2000).map((l) => ({ at: l.at ?? at, level: l.level ?? 'info', message: this.scrubText(String(l.message)).slice(0, 2000) }));
  }

  /**
   * Records a failed attempt: `error.json` and `logs.json` in the attempt folder, the attempt's duration, tokens and LLM calls in
   * run.json, and the stage marked failed. Outputs of completed stages are not touched.
   */
  async failAttempt(storyId: number, runId: string, stage: string, attemptId: string, failure: AttemptFailure): Promise<RunRecord> {
    const st = this.stageName(stage);
    this.attemptDir(storyId, runId, st, attemptId); // validates the names before anything is looked up
    TokenUsageSchema.nullable().optional().parse(failure.tokens);
    const { record } = await this.update(storyId, runId, (r, at) => {
      const attempt = this.attemptOf(r, st, attemptId);
      const dir = this.attemptDir(storyId, runId, st, attemptId);
      const message = this.scrubText(String(failure.message));
      const code = String(failure.code).replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 80) || 'error';
      writeJsonExclusive(within(dir, 'error.json'), { attemptId, stage: st, at, code, message: message.slice(0, 4000), ...(failure.details !== undefined ? { details: this.scrub(failure.details) } : {}) });
      writeJsonExclusive(within(dir, 'logs.json'), this.logLines(failure.logs ?? [], at));
      Object.assign(attempt, {
        status: 'failed', endedAt: at, durationMs: this.duration(attempt, at), tokens: failure.tokens ?? null, llmCalls: failure.llmCalls ?? null,
        error: { path: this.rel('stages', st, 'attempts', attemptId, 'error.json'), code, message: message.slice(0, 600) },
        logs: this.rel('stages', st, 'attempts', attemptId, 'logs.json'),
      });
      r.stages[st].status = 'failed';
    });
    return record;
  }
}

/**
 * Opens the run store for an existing run of a project's artifact root, for the readers that only have the root (not the project
 * ID): the project is taken from the run's own `run.json`. Isolation between projects is by artifact root (one root per project);
 * callers still check the recorded project against their own with `checkRecordProject`. Reads only; nothing is created or repaired.
 */
export function openRunStore(root: string, storyId: number, runId: string, deps: PipelineStoreDeps = {}): { store: PipelineRunStore; record: RunRecord } {
  try { assertStoryId(storyId); assertRunId(runId); } catch (error) { throw new PipelineStoreError('invalid-input', (error as Error).message); }
  const file = within(path.resolve(root), String(storyId), runId, 'run.json');
  if (!existsSync(file)) throw new PipelineStoreError('not-found', `Run ${runId} of story ${storyId} does not exist.`);
  let project: unknown;
  try { project = (JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, '')) as { gatekeeperProject?: unknown }).gatekeeperProject; } catch { throw new PipelineStoreError('run-corrupt', `run.json of run ${runId} is not valid JSON; nothing was used.`); }
  if (typeof project !== 'string') throw new PipelineStoreError('run-corrupt', `run.json of run ${runId} does not name its project; nothing was used.`);
  const store = new PipelineRunStore({ artifactRoot: root, projectId: project }, deps);
  return { store, record: store.readRun(storyId, runId) };
}
