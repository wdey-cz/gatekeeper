import { randomBytes } from 'node:crypto';
import { sessionStage, type SessionDescriptor, type SessionStage } from '../runtime/session';

export type JobKind = 'analyze' | 'generate' | 'review' | 'publish' | 'execution-plan' | 'execution-run' | 'playwright-plan' | 'execution-playwright-plan' | 'execution-playwright-execute' | 'playwright-generate' | 'playwright-run' | 'execution-story' | 'execution-story-run';
export type JobState = 'queued' | 'running' | 'completed' | 'incomplete' | 'failed' | 'cancelled';

/** The current Claude session's trusted stage metadata (Milestone R.3), identifiers only. */
export interface JobSession { stage: SessionStage; caseId: string | null; executionId: string | null; attempt: string | number | null }

export interface JobLog { at: string; level: 'info' | 'warn' | 'error'; message: string }

export interface Job {
  jobId: string;
  projectId: string;
  kind: JobKind;
  storyId: number;
  runId: string | null;
  publicationId: string | null;
  state: JobState;
  stage: string;
  /** Set from the orchestrator's session descriptor; null before the first Claude session. */
  session: JobSession | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  elapsedMs: number;
  logs: JobLog[];
  error: string | null;
  result: unknown;
  /** Publication cancels only between write phases; Claude sessions are terminated. */
  cancelMode: 'terminate' | 'between-write-phases';
  cancelRequested: boolean;
}

export interface JobContext {
  signal: AbortSignal;
  log: (message: string, level?: JobLog['level']) => void;
  stage: (name: string) => void;
  /** Records the trusted descriptor of the Claude session that is starting (reporting only). */
  session: (descriptor: SessionDescriptor | undefined) => void;
  setRunId: (runId: string) => void;
  cancelRequested: () => boolean;
}

export interface JobOutcome { state: Exclude<JobState, 'queued' | 'running'>; runId?: string | null; result?: unknown; error?: string | null }

export class JobConflictError extends Error {}

/**
 * One Gatekeeper project's view of the shared queue (see `JobManager.forProject`). Jobs submitted through it carry that project for their whole
 * life, and listing, reading, subscribing and cancelling never reach another project's jobs. `hasActive` reports the shared queue.
 */
export interface ProjectJobs {
  readonly projectId: string;
  submit: JobManager['submit'];
  list: (projectId?: string) => Job[];
  get: (jobId: string, projectId?: string) => Job | null;
  subscribe: (jobId: string, listener: (event: { type: 'log' | 'state'; data: unknown }) => void, projectId?: string) => () => void;
  cancel: (jobId: string, projectId?: string) => Job;
  hasActive: () => boolean;
}

const MAX_LOGS = 2000;
const MAX_FINISHED = 50;

/** Removes anything that looks like a credential from log text (defence in depth; logs carry no tool content). */
export function sanitizeLog(text: string, secrets: readonly string[] = []): string {
  let out = text;
  const forms = secrets.filter((s) => s && s.length >= 8).flatMap((s) => [s, Buffer.from(`:${s}`).toString('base64'), Buffer.from(s).toString('base64'), encodeURIComponent(s)]);
  for (const s of forms.sort((a, b) => b.length - a.length)) out = out.split(s).join('<redacted>');
  // Credential schemes first, so "Authorization: Basic <value>" loses the value, not just the scheme word.
  return out
    .replace(/\b(Basic|Bearer)\s+[A-Za-z0-9+/=._-]{8,}/gi, '$1 <redacted>')
    .replace(/\b(authorization|password|secret|token|pat|api[_-]?key)(["']?\s*[:=]\s*["']?)(?!(Basic|Bearer) <redacted>)[^\s"',;]+/gi, '$1$2<redacted>')
    .replace(/[\u0000-\u0008\u000b-\u001f]/g, '')
    .slice(0, 2000);
}

/**
 * In-process job manager. Only one job runs at a time (each job uses Claude subscription usage);
 * others wait in a FIFO queue. A second job for the same project, story and operation is refused while one
 * is queued or running. Ordinary HTTP requests are never blocked by a running job. One queue serves every
 * Gatekeeper project of the Workspace: each job is stamped with the project it was submitted in (never taken
 * from a request body or a model), and every read, subscription and cancellation is scoped to that project.
 */
export class JobManager {
  private readonly jobs = new Map<string, Job>();
  private readonly runners = new Map<string, (ctx: JobContext) => Promise<JobOutcome>>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly listeners = new Map<string, Set<(event: { type: 'log' | 'state'; data: unknown }) => void>>();
  private readonly queue: string[] = [];
  private active: string | null = null;

  /** `projectId`: the Workspace's starting project, used when a caller names none (the historical single-project behaviour). */
  constructor(readonly projectId: string, private readonly secrets: () => string[] = () => [], private readonly now: () => Date = () => new Date()) {}

  /** The view one project's routes use: everything is bound to `projectId`. */
  forProject(projectId: string): ProjectJobs {
    return {
      projectId,
      submit: (input, runner) => this.submit({ ...input, projectId }, runner),
      list: (p = projectId) => this.list(p),
      get: (jobId, p = projectId) => this.get(jobId, p),
      subscribe: (jobId, listener, p = projectId) => this.subscribe(jobId, listener, p),
      cancel: (jobId, p = projectId) => this.cancel(jobId, p),
      hasActive: () => this.hasActive(),
    };
  }

  submit(input: { kind: JobKind; storyId: number; runId?: string | null; publicationId?: string | null; cancelMode?: Job['cancelMode']; projectId?: string }, runner: (ctx: JobContext) => Promise<JobOutcome>): Job {
    const projectId = input.projectId ?? this.projectId;
    // Story IDs repeat across Gatekeeper projects, so a duplicate is the same project, story and operation.
    const dup = [...this.jobs.values()].find((j) => j.projectId === projectId && j.kind === input.kind && j.storyId === input.storyId && (j.state === 'queued' || j.state === 'running'));
    if (dup) throw new JobConflictError(`A ${input.kind} job for story ${input.storyId} is already ${dup.state} (${dup.jobId}).`);
    const job: Job = {
      jobId: `J${this.now().getTime().toString(36)}${randomBytes(3).toString('hex')}`, projectId, kind: input.kind, storyId: input.storyId, runId: input.runId ?? null,
      publicationId: input.publicationId ?? null, state: 'queued', stage: 'queued', session: null, createdAt: this.now().toISOString(), startedAt: null, finishedAt: null,
      elapsedMs: 0, logs: [], error: null, result: null, cancelMode: input.cancelMode ?? 'terminate', cancelRequested: false,
    };
    this.jobs.set(job.jobId, job);
    this.runners.set(job.jobId, runner);
    this.queue.push(job.jobId);
    this.log(job, `Queued ${job.kind} for story ${job.storyId}${this.active ? ' (waiting for the running job to finish)' : ''}.`);
    this.prune();
    queueMicrotask(() => this.pump());
    return this.view(job);
  }

  list(projectId = this.projectId): Job[] {
    return [...this.jobs.values()].filter((j) => j.projectId === projectId).map((j) => this.view(j)).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  /** Every project's queued and running jobs (used on shutdown only). */
  activeJobs(): Job[] { return [...this.jobs.values()].filter((j) => j.state === 'queued' || j.state === 'running').map((j) => this.view(j)); }
  get(jobId: string, projectId = this.projectId): Job | null {
    const j = this.jobs.get(jobId);
    return j?.projectId === projectId ? this.view(j) : null;
  }
  hasActive(): boolean { return this.active !== null || this.queue.length > 0; }
  activeJob(): Job | null { return this.active ? this.get(this.active) : null; }

  subscribe(jobId: string, listener: (event: { type: 'log' | 'state'; data: unknown }) => void, projectId = this.projectId): () => void {
    if (!this.get(jobId, projectId)) throw new Error('not-found');
    const set = this.listeners.get(jobId) ?? new Set();
    set.add(listener);
    this.listeners.set(jobId, set);
    return () => { set.delete(listener); };
  }

  /** Queued jobs are removed; running jobs are asked to stop (Claude sessions are terminated). */
  cancel(jobId: string, projectId = this.projectId): Job {
    const job = this.jobs.get(jobId);
    if (!job || job.projectId !== projectId) throw new Error('not-found');
    if (job.state === 'queued') {
      this.queue.splice(this.queue.indexOf(jobId), 1);
      this.finish(job, { state: 'cancelled', error: 'Cancelled before it started.' });
    } else if (job.state === 'running' && !job.cancelRequested) {
      job.cancelRequested = true;
      this.log(job, job.cancelMode === 'terminate'
        ? 'Cancellation requested: terminating the Claude session.'
        : 'Cancellation requested: publication stops before the next write phase. Confirmed ADO changes are kept and recorded; nothing is undone.', 'warn');
      if (job.cancelMode === 'terminate') this.controllers.get(jobId)?.abort();
      this.emit(job, 'state');
    }
    return this.view(job);
  }

  /** Waits until no job is running or queued (used on shutdown). */
  async idle(timeoutMs: number): Promise<boolean> {
    const until = Date.now() + timeoutMs;
    while (this.hasActive() && Date.now() < until) await new Promise((r) => setTimeout(r, 200));
    return !this.hasActive();
  }

  private pump(): void {
    if (this.active || this.queue.length === 0) return;
    const jobId = this.queue.shift()!;
    const job = this.jobs.get(jobId)!;
    const runner = this.runners.get(jobId)!;
    const controller = new AbortController();
    this.controllers.set(jobId, controller);
    this.active = jobId;
    job.state = 'running';
    job.stage = 'starting';
    job.startedAt = this.now().toISOString();
    this.emit(job, 'state');
    const ctx: JobContext = {
      signal: controller.signal,
      log: (m, level = 'info') => this.log(job, m, level),
      stage: (name) => { job.stage = name; this.log(job, `Stage: ${name}`); this.emit(job, 'state'); },
      session: (d) => {
        job.session = { stage: sessionStage(d), caseId: typeof d?.caseId === 'string' ? d.caseId : null, executionId: typeof d?.executionId === 'string' ? d.executionId : null, attempt: typeof d?.attempt === 'string' || typeof d?.attempt === 'number' ? d.attempt : null };
      },
      setRunId: (runId) => { job.runId = runId; this.emit(job, 'state'); },
      cancelRequested: () => job.cancelRequested,
    };
    runner(ctx)
      .then((outcome) => this.finish(job, job.cancelRequested && outcome.state === 'failed' ? { ...outcome, state: 'cancelled' } : outcome))
      .catch((error: unknown) => this.finish(job, { state: job.cancelRequested ? 'cancelled' : 'failed', error: error instanceof Error ? error.message : String(error) }))
      .finally(() => {
        this.controllers.delete(jobId);
        this.runners.delete(jobId);
        this.active = null;
        this.pump();
      });
  }

  private finish(job: Job, outcome: JobOutcome): void {
    job.state = outcome.state;
    if (outcome.runId) job.runId = outcome.runId;
    job.result = outcome.result ?? null;
    job.error = outcome.error ? sanitizeLog(outcome.error, this.secrets()) : null;
    job.finishedAt = this.now().toISOString();
    job.stage = outcome.state;
    this.log(job, `Finished: ${outcome.state}${job.error ? ` (${job.error})` : ''}`, outcome.state === 'failed' ? 'error' : outcome.state === 'completed' ? 'info' : 'warn');
    this.emit(job, 'state');
  }

  private log(job: Job, message: string, level: JobLog['level'] = 'info'): void {
    const entry: JobLog = { at: this.now().toISOString(), level, message: sanitizeLog(message, this.secrets()) };
    job.logs.push(entry);
    if (job.logs.length > MAX_LOGS) job.logs.splice(0, job.logs.length - MAX_LOGS);
    for (const l of this.listeners.get(job.jobId) ?? []) l({ type: 'log', data: entry });
  }

  private emit(job: Job, type: 'state'): void {
    const v = this.view(job);
    const { logs: _logs, ...data } = v;
    for (const l of this.listeners.get(job.jobId) ?? []) l({ type, data });
  }

  private view(job: Job): Job {
    const end = job.finishedAt ? Date.parse(job.finishedAt) : this.now().getTime();
    return { ...job, logs: [...job.logs], elapsedMs: job.startedAt ? Math.max(0, end - Date.parse(job.startedAt)) : 0 };
  }

  private prune(): void {
    const finished = [...this.jobs.values()].filter((j) => !['queued', 'running'].includes(j.state)).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    while (finished.length > MAX_FINISHED) { const j = finished.shift()!; this.jobs.delete(j.jobId); this.listeners.delete(j.jobId); }
  }
}
