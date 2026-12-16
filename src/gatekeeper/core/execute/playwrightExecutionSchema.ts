import { z } from 'zod';

/**
 * Schemas of the V2 Playwright execution workflow (Stage 1). Everything the workflow keeps for one execution story lives in three places next
 * to `execution_plan.json`: `playwright-state.json` (this schema), `plan.md` and `tests/`. The state file is the only index; it carries the
 * hashes that detect a stale or modified plan or test file. There is no manifest, no second audit file and no per-generation folder.
 */

export const STATE_FILE = 'playwright-state.json';
export const PLAN_MD_FILE = 'plan.md';
export const TESTS_DIR = 'tests';
/** The canonical results of the last run, and the screenshots they cite. Written only by `completeRun`, in one step, and listed by hash. */
export const RESULTS_FILE = 'playwright-results.json';
/** Playwright's own evidence folder. The guided-agent engine keeps its evidence in `evidence/`; neither engine reads, replaces or deletes the other's. */
export const EVIDENCE_DIR = 'playwright-evidence';
export const EVIDENCE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,100}\.png$/;
export const MAX_EVIDENCE_FILES = 800;
export const MAX_EVIDENCE_FILE_BYTES = 8 * 1024 * 1024;
export const MAX_EVIDENCE_TOTAL_BYTES = 200 * 1024 * 1024;
export const MAX_RESULTS_BYTES = 2_000_000;
export const STATE_VERSION = 'gatekeeper-playwright-state/1.0';

/** Generated test files are plain Playwright specs with a conservative file name, so a name can never address another folder. */
export const TEST_FILE_NAME = /^[a-z0-9][a-z0-9._-]{0,80}\.spec\.ts$/;
export const MAX_TEST_FILES = 50;
export const MAX_TEST_FILE_BYTES = 200_000;
export const MAX_TEST_TOTAL_BYTES = 2_000_000;
export const MAX_PLAN_BYTES = 400_000;

export const OPERATIONS = ['plan', 'generate', 'run'] as const;
export type Operation = typeof OPERATIONS[number];

/**
 * Persisted statuses. A story that has no state file yet is `story-ready`; that status is derived, never stored. `interrupted` is not a
 * status either: it is reported when the recorded operation belongs to a process that no longer exists.
 */
export const STATUSES = ['planning', 'plan-saved', 'plan-failed', 'generating', 'generated', 'generation-failed', 'running', 'completed', 'run-failed'] as const;
export type Status = typeof STATUSES[number];
export type ViewStatus = Status | 'story-ready';

const SHA = z.string().regex(/^[0-9a-f]{64}$/);
const ISO = z.string().datetime();

export const Busy = z.object({
  operation: z.enum(OPERATIONS),
  token: z.string().regex(/^[0-9a-f]{16}$/),
  startedAt: ISO,
  pid: z.number().int().min(1),
}).strict();
export type Busy = z.infer<typeof Busy>;

export const TestFileRecord = z.object({
  /** File name inside `tests/`. */
  path: z.string().regex(TEST_FILE_NAME),
  bytes: z.number().int().min(1),
  sha256: SHA,
  /** Original approved test-case IDs this file covers (traceability); may be empty until mapping is verified. */
  caseIds: z.array(z.string().regex(/^TC-\d{3}$/)).max(100),
}).strict();
export type TestFileRecord = z.infer<typeof TestFileRecord>;

/** What the store reads of `playwright-results.json` (the full schema is in playwrightResults.ts): the plan it belongs to and the evidence it lists. */
export const ResultsIndex = z.object({
  planSha256: SHA,
  endedAt: ISO,
  evidence: z.array(z.object({ file: z.string().regex(EVIDENCE_NAME), sha256: SHA, bytes: z.number().int().min(1) }).passthrough()).max(MAX_EVIDENCE_FILES),
}).passthrough();
export type ResultsIndex = z.infer<typeof ResultsIndex>;

export const PlaywrightState = z.object({
  schemaVersion: z.literal(STATE_VERSION),
  project: z.string().min(1).max(64),
  storyId: z.number().int().min(1),
  runId: z.string().min(1).max(64),
  executionId: z.string().min(1).max(64),
  revision: z.number().int().min(1),
  status: z.enum(STATUSES),
  updatedAt: ISO,
  /** SHA-256 of `execution_plan.json` as it was when the plan was saved: a different hash now means the plan is stale. */
  storySha256: SHA.nullable(),
  plan: z.object({ sha256: SHA, savedAt: ISO }).strict().nullable(),
  /** The current generated tests: the plan hash they were generated from, and every file with its hash. */
  tests: z.object({
    planSha256: SHA, createdAt: ISO, files: z.array(TestFileRecord).min(1).max(MAX_TEST_FILES),
    /** Why an approved case has no generated test, as the generator stated it. A case with no entry has an unknown reason. */
    omitted: z.array(z.object({ caseId: z.string().regex(/^TC-\d{3}$/), reason: z.string().min(1).max(300) }).strict()).max(500).default([]),
  }).strict().nullable(),
  /** The last run's results: the SHA-256 of playwright-results.json and when the run ended. Everything else is in that file. */
  results: z.object({ sha256: SHA, endedAt: ISO }).strict().nullable().default(null),
  busy: Busy.nullable(),
  /**
   * The person's own words on how to run the test ("Explicit instructions"), exactly as typed, with no length limit and no content check (owner
   * decision). Saved with the plan request and handed to the Planner and Generator agents as untrusted guidance: it cannot widen a guard, a host,
   * a tool or a scope. Absent in earlier states.
   */
  instructions: z.object({ text: z.string().min(1), savedAt: ISO }).strict().nullable().default(null),
  lastError: z.object({ stage: z.string().min(1).max(60), message: z.string().max(300), at: ISO }).strict().nullable(),
}).strict();
export type PlaywrightState = z.infer<typeof PlaywrightState>;

/** The operations a status allows (the status the operation starts in is set by `begin`). */
export const ALLOWED_FROM: Readonly<Record<Operation, readonly (Status | 'story-ready')[]>> = {
  plan: ['story-ready', 'plan-saved', 'plan-failed', 'generation-failed', 'generated', 'run-failed', 'completed'],
  generate: ['plan-saved', 'generation-failed', 'generated', 'run-failed', 'completed'],
  run: ['generated', 'run-failed', 'completed'],
};

export const RUNNING_STATUS: Readonly<Record<Operation, Status>> = { plan: 'planning', generate: 'generating', run: 'running' };
export const FAILED_STATUS: Readonly<Record<Operation, Status>> = { plan: 'plan-failed', generate: 'generation-failed', run: 'run-failed' };

export interface PlaywrightView {
  status: ViewStatus;
  revision: number;
  state: PlaywrightState | null;
  /** The plan.md text is not part of the view; read it with `readPlan`. */
  planSaved: boolean;
  testsGenerated: boolean;
  /** The execution story changed after the plan was saved. */
  stale: boolean;
  busy: Busy | null;
  /** The recorded results of the last run (hash and end time) and whether they were made from the current plan. */
  results: { sha256: string; endedAt: string; forCurrentPlan: boolean } | null;
  /** The recorded operation belongs to a process that no longer exists. Cleared only by an explicit `abandonInterrupted`. */
  interrupted: boolean;
  canSavePlan: boolean;
  canExecute: boolean;
  /** Findings that make the artifacts untrustworthy (names and reasons only, never content). Nothing is repaired. */
  problems: string[];
}
