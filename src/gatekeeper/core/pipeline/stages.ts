import { z } from 'zod';

/**
 * The Generate pipeline's stages and the schemas of its run record (`run.json`) and of a stage output (`output.json`).
 *
 * Layout under the artifact root (`pipeline_artifacts/<project>`):
 *
 *   <story>/<run>/run.json                              the single run-level record: status, timing, tokens, LLM calls, references
 *   <story>/<run>/stages/<stage>/output.json            the validated output of a completed stage (an envelope around its data)
 *   <story>/<run>/stages/<stage>/attempts/attempt-NNN/  error.json, logs.json (a failed attempt), input.json (answers), and the
 *                                                       output of an attempt whose stage was later superseded
 *
 * `run.json` holds references (relative paths and hashes), never the stage outputs themselves.
 */

export const PIPELINE_STAGES = ['fetch', 'plan', 'library_analysis', 'traceability', 'test_generation'] as const;
export type StageId = (typeof PIPELINE_STAGES)[number];
export const StageIdSchema = z.enum(PIPELINE_STAGES);

export const RUN_SCHEMA_VERSION = '1.0';
export const STAGE_OUTPUT_SCHEMA_VERSION = '1.0';

/** `needs_input` is the status of a stage (and the run) that cannot continue without answers from the user. */
export const STAGE_STATUSES = ['pending', 'running', 'completed', 'failed', 'needs_input'] as const;
export type StageStatus = (typeof STAGE_STATUSES)[number];
export const RUN_STATUSES = ['pending', 'running', 'completed', 'failed', 'needs_input'] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

export const ATTEMPT_ID = /^attempt-\d{3,}$/;
export const stageIndex = (stage: StageId): number => PIPELINE_STAGES.indexOf(stage);
export const upstreamOf = (stage: StageId): StageId[] => PIPELINE_STAGES.slice(0, stageIndex(stage));
export const downstreamOf = (stage: StageId): StageId[] => PIPELINE_STAGES.slice(stageIndex(stage) + 1);

const Iso = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/);
const Sha = z.string().regex(/^[0-9a-f]{64}$/);
const Count = z.number().int().nonnegative().nullable();
const RelPath = z.string().min(1).max(300).regex(/^[A-Za-z0-9_.\-/]+$/).refine((p) => !p.split('/').includes('..') && !p.startsWith('/'), 'a path inside the run folder');

/** Tokens exactly as Claude reported them; a value that was not reported is null, never zero. */
export const TokenUsageSchema = z.object({
  inputTokens: Count, outputTokens: Count, thinkingTokens: Count, cacheCreationInputTokens: Count, cacheReadInputTokens: Count,
}).strict();

/** Totals derived from attempt records (see accounting.ts). `null` means no attempt reported that value. */
export const TokenTotalsSchema = z.object({
  inputTokens: Count, outputTokens: Count, thinkingTokens: Count, cacheCreationInputTokens: Count, cacheReadInputTokens: Count,
  /** Input plus output tokens (thinking is part of the output). Null when no attempt reported both. */
  totalTokens: Count,
  attemptsWithUsage: z.number().int().nonnegative(),
  attemptsWithoutUsage: z.number().int().nonnegative(),
}).strict();

export const CallTotalsSchema = z.object({
  llmCalls: Count,
  attemptsCounted: z.number().int().nonnegative(),
  attemptsUncounted: z.number().int().nonnegative(),
}).strict();

export const AttemptRecordSchema = z.object({
  attemptId: z.string().regex(ATTEMPT_ID),
  status: z.enum(['running', 'succeeded', 'failed']),
  /** `initial` for the first attempt of a stage, `retry` for every later one (after a failure or with new answers). */
  reason: z.enum(['initial', 'retry']),
  startedAt: Iso,
  endedAt: Iso.nullable(),
  /** Null while running and for an attempt that was interrupted (its real duration is unknown). */
  durationMs: z.number().int().nonnegative().nullable(),
  tokens: TokenUsageSchema.nullable(),
  llmCalls: Count,
  /** The user's additional information given to this attempt (a path inside the attempt folder), when there was any. */
  input: RelPath.nullable(),
  error: z.object({ path: RelPath, code: z.string().min(1).max(80), message: z.string().max(600) }).strict().nullable(),
  logs: RelPath.nullable(),
  /** The output this attempt produced (set when it succeeded; the file moves to this attempt's folder if the stage is superseded). */
  output: RelPath.nullable(),
}).strict();
export type AttemptRecord = z.infer<typeof AttemptRecordSchema>;

export const StageRecordSchema = z.object({
  status: z.enum(STAGE_STATUSES),
  startedAt: Iso.nullable(),
  completedAt: Iso.nullable(),
  /** Sum of the durations of this stage's attempts, failed ones included. */
  executionMs: z.number().int().nonnegative(),
  tokens: TokenTotalsSchema,
  llmCalls: CallTotalsSchema,
  /** The current accepted output: path, hash, and which attempt produced it. Null until the stage completes. */
  output: z.object({ path: RelPath, sha256: Sha, attemptId: z.string().regex(ATTEMPT_ID), producedAt: Iso }).strict().nullable(),
  attempts: z.array(AttemptRecordSchema).max(500),
}).strict();
export type StageRecord = z.infer<typeof StageRecordSchema>;

/** What the user asked for when the run started, so a retry of an early stage needs no new request. Never holds credentials. */
export const RunRequestSchema = z.object({
  input: z.string().min(1).max(300),
  resources: z.object({
    library: z.boolean().optional(),
    runOnly: z.union([z.boolean(), z.array(z.string().regex(/^TMP-\d{4}$/)).max(50)]).optional(),
  }).strict(),
  /** The earlier completed run of the same story whose Review answers this run uses as clarifications (absent: none; never implied). */
  clarificationsFrom: z.string().regex(/^[0-9TZ]+-[0-9a-f]{6}$/).optional(),
}).strict();
export type RunRequest = z.infer<typeof RunRequestSchema>;

export const RunRecordSchema = z.object({
  schemaVersion: z.literal(RUN_SCHEMA_VERSION),
  kind: z.literal('pipeline-run'),
  runId: z.string().regex(/^[0-9TZ]+-[0-9a-f]{6}$/),
  gatekeeperProject: z.string().min(1).max(40),
  /** The Azure DevOps project of the story, recorded once the fetched story confirms it (null before that). */
  adoProject: z.string().min(1).max(200).nullable(),
  request: RunRequestSchema.nullable(),
  storyId: z.number().int().positive(),
  createdAt: Iso,
  updatedAt: Iso,
  status: z.enum(RUN_STATUSES),
  currentStage: StageIdSchema.nullable(),
  timing: z.object({
    startedAt: Iso,
    completedAt: Iso.nullable(),
    /** Wall-clock time from the start to the completion; null until the run completes. */
    elapsedMs: z.number().int().nonnegative().nullable(),
    /** Sum of every attempt's duration, failed attempts included (time the pipeline actually worked). */
    executionMs: z.number().int().nonnegative(),
  }).strict(),
  tokens: TokenTotalsSchema,
  llmCalls: CallTotalsSchema,
  stages: z.object({
    fetch: StageRecordSchema, plan: StageRecordSchema, library_analysis: StageRecordSchema, traceability: StageRecordSchema, test_generation: StageRecordSchema,
  }).strict(),
}).strict();
export type RunRecord = z.infer<typeof RunRecordSchema>;

/** The envelope of a stage's `output.json`. The stage-specific content is `data` (validated by the stage's own validator). */
export const StageOutputEnvelopeSchema = z.object({
  schemaVersion: z.literal(STAGE_OUTPUT_SCHEMA_VERSION),
  kind: z.literal('pipeline-stage-output'),
  stage: StageIdSchema,
  runId: z.string().regex(/^[0-9TZ]+-[0-9a-f]{6}$/),
  storyId: z.number().int().positive(),
  attemptId: z.string().regex(ATTEMPT_ID),
  producedAt: Iso,
  /** The hash of each upstream output this one was built from. A later change of an upstream output makes this one stale. */
  upstream: z.record(z.string(), Sha),
  data: z.unknown(),
}).strict();
export type StageOutputEnvelope = z.infer<typeof StageOutputEnvelopeSchema>;
