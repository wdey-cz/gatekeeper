import { z } from 'zod';

/**
 * Playwright Tests workflow (GateKeeper V2, Execute), Stage E1: the stored state of one run's plan.
 *
 * Everything lives under `<artifactRoot>/<story>/<run>/execute/`. This stage only reads: `state.json` does not exist until a later stage
 * writes it, and a run without it is simply "no plan yet". The record never holds a test data value, a secret or a prompt.
 */

export const EXECUTE_SCHEMA_VERSION = '1.0';
export const EXECUTE_DIR = 'execute';

export const ExecuteStatus = z.enum(['planning', 'draft', 'approved', 'stale', 'failed']);
export type ExecuteStatus = z.infer<typeof ExecuteStatus>;

const Sha256 = z.string().regex(/^[0-9a-f]{64}$/);

/** An approved case revision the plan was written and approved for. A change to any of them makes an approved plan stale. */
export const BoundCase = z.object({ localCaseId: z.string().regex(/^TC-\d{3}$/), revision: z.number().int().min(1), contentHash: Sha256 }).strict();
export type BoundCase = z.infer<typeof BoundCase>;

export const ExecuteState = z.object({
  schemaVersion: z.literal(EXECUTE_SCHEMA_VERSION),
  project: z.string().min(1).max(40).optional(),
  storyId: z.number().int().positive(),
  runId: z.string().regex(/^[0-9TZ]+-[0-9a-f]{6}$/),
  /** Increases by one with every change; every change states the revision it was based on. */
  revision: z.number().int().min(1),
  status: ExecuteStatus,
  /** The project's own environment key (for example devtest); the project policy decides which are allowed. */
  environment: z.string().regex(/^[a-z0-9-]{1,40}$/).nullable(),
  /** The newest plan revision (revisions/plan-rNNNN.md), or null before the first plan exists. */
  planRevision: z.number().int().min(1).nullable(),
  /** `approvedBy` is the authenticated Workspace identity; `acknowledgedName` is the name the person typed (an acknowledgement only, never authentication). */
  approved: z.object({ planRevision: z.number().int().min(1), planSha256: Sha256, approvedBy: z.string().min(1).max(200), acknowledgedName: z.string().min(1).max(200), approvedAt: z.string() }).strict().nullable(),
  /** The approved cases the plan was written for. */
  cases: z.array(BoundCase).max(500),
  /** SHA-256 over the test data names, descriptions and supplied status given to the planner (never values). */
  dataDigestSha256: Sha256.nullable(),
  /**
   * The Review clarifications the plan was made with (digest and one hash per answered gap; never the text). Absent in records written before
   * they were used: such a plan is stale once an answered clarification applies to its cases.
   */
  clarifications: z.object({ digest: Sha256, items: z.array(z.object({ gapId: z.string().regex(/^GAP-[QUCADFW]-\d{2,3}$/), sha256: Sha256 }).strict()).max(500) }).strict().nullable().optional(),
  /** The project knowledge files the plan was made with (hashes only). Absent in records written before: not stale for knowledge. */
  knowledge: z.object({ digest: Sha256, files: z.array(z.object({ source: z.string().min(1).max(80), sha256: Sha256 }).strict()).max(20) }).strict().nullable().optional(),
  latestGeneration: z.string().regex(/^G\d{3}$/).nullable(),
  /** The newest Playwright execution run (runs/X001); absent in records written before Stage E5. */
  latestRun: z.string().regex(/^X\d{3}$/).nullable().optional(),
  /** The newest planner attempt (planner/P001.json …); absent in records written before Stage E2. */
  latestAttempt: z.string().regex(/^P\d{3}$/).nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
}).strict();
export type ExecuteState = z.infer<typeof ExecuteState>;

// ------------------------------------------------------------------ Stage E2: planner output and attempt records

export const PLAN_OUTPUT_VERSION = '1.0';
export const ATTEMPT_ID = /^P\d{3}$/;
export const PLAN_REVISION_FILE = /^plan-r(\d{4})\.md$/;

const text = (max: number) => z.string().trim().min(1).max(max);

/** One step of a planned scenario, in order, tied to the approved case step it implements. */
export const PlannedStep = z.object({
  order: z.number().int().min(1).max(60),
  action: text(500),
  expected: text(500).nullable(),
  /** The approved case step (1-based) this implements; null for setup. */
  sourceStep: z.number().int().min(1).max(200).nullable(),
  /** How the element was seen in the application (role and accessible name), never a script or a value. */
  locatorHint: text(300).nullable(),
}).strict();

/**
 * One targeted DOM observation of a scenario (from an accessibility snapshot taken through the gateway). It records what the snapshot showed
 * (roles, accessible names, text, nesting, attributes that appeared in it) and never a selector, script or value. `kind` keeps observed facts
 * apart from assumptions. Attributes such as data-testid are only recorded when they appeared in a snapshot; the gateway's snapshots show none.
 */
export const DomObservation = z.object({
  /** The planned step (its `order`) this was observed for; null for the starting state. */
  step: z.number().int().min(1).max(60).nullable(),
  /** The UI state it was observed in (for example "evidence modal open"). */
  uiState: text(200),
  kind: z.enum(['observed', 'assumption']),
  role: text(40),
  name: text(200).nullable(),
  text: text(200).nullable(),
  /** The containing element as role plus accessible name, or null when none was seen. */
  parent: text(200).nullable(),
  /** Direct children that matter, each as role plus accessible name. */
  children: z.array(text(120)).max(10),
  /** How elements relate (for example "heading and button are siblings inside the same section"); only what the snapshot showed. */
  relationship: text(300).nullable(),
  /** Role plus accessible name, or an attribute-based hint only if the attribute appeared in a snapshot. Never a script. */
  locatorHint: text(300).nullable(),
  /** Attributes that appeared in the snapshot (for example data-testid). Empty when none were visible. */
  attributes: z.array(z.object({ name: text(40), value: text(120) }).strict()).max(6),
}).strict();
export type DomObservation = z.infer<typeof DomObservation>;

export const PlannedCase = z.object({
  localCaseId: z.string().regex(/^TC-\d{3}$/),
  application: text(40),
  startingPoint: text(300),
  preconditions: z.array(text(300)).max(20),
  steps: z.array(PlannedStep).min(1).max(60),
  /** Names of the test data the scenario needs (never values). */
  dataNeeds: z.array(text(120)).max(20),
  /** What the read-only exploration actually saw. */
  observations: z.array(text(400)).max(20),
  /** Targeted DOM observations (see DomObservation). Empty when none could be obtained; the limitation is then stated in `limitations`. */
  domObservations: z.array(DomObservation).max(30).default([]),
  risks: z.array(text(300)).max(10),
  limitations: z.array(text(300)).max(10),
}).strict();

/** What the planner session returns. Untrusted: it is validated here and again against the approved cases before anything is stored. */
export const PlaywrightPlanOutput = z.object({
  schemaVersion: z.literal(PLAN_OUTPUT_VERSION),
  storyId: z.number().int().positive(),
  generationRunId: z.string().regex(/^[0-9TZ]+-[0-9a-f]{6}$/),
  environment: z.string().regex(/^[a-z0-9-]{1,40}$/),
  summary: text(1000),
  cases: z.array(PlannedCase).min(1).max(150),
  explorationNotes: z.array(text(400)).max(20),
}).strict();
export type PlaywrightPlanOutput = z.infer<typeof PlaywrightPlanOutput>;

export function playwrightPlanJsonSchema(): Record<string, unknown> {
  const schema = z.toJSONSchema(PlaywrightPlanOutput, { target: 'draft-2020-12' }) as Record<string, unknown>;
  delete schema.$schema;
  return schema;
}

export const AttemptStatus = z.enum(['running', 'succeeded', 'failed', 'cancelled', 'interrupted']);
export type AttemptStatus = z.infer<typeof AttemptStatus>;

/**
 * One planner attempt (planner/P001.json), sanitized: backend stages, counts and timings only. No prompt, no page content, no test
 * data value, no absolute path and no raw planner output.
 */
export const PlannerAttempt = z.object({
  schemaVersion: z.literal(EXECUTE_SCHEMA_VERSION),
  project: z.string().min(1).max(40).optional(),
  storyId: z.number().int().positive(),
  runId: z.string().regex(/^[0-9TZ]+-[0-9a-f]{6}$/),
  attemptId: z.string().regex(ATTEMPT_ID),
  status: AttemptStatus,
  environment: z.string().regex(/^[a-z0-9-]{1,40}$/),
  startedAt: z.string(),
  endedAt: z.string().nullable(),
  durationMs: z.number().int().min(0).nullable(),
  /** The backend steps that were reached, in order (real events, not estimates). */
  stages: z.array(z.object({ step: z.number().int().min(1).max(10), name: z.string().max(200), at: z.string() }).strict()).max(40),
  signIn: z.object({ required: z.boolean(), manualStep: z.boolean(), outcome: z.string().max(40), waitedMs: z.number().int().min(0) }).strict().nullable(),
  session: z.object({
    ok: z.boolean(), model: z.string().max(100).nullable(), costUsd: z.number().min(0).nullable(), turns: z.number().int().min(0).nullable(),
    toolCalls: z.number().int().min(0), toolErrors: z.number().int().min(0), tools: z.array(z.object({ tool: z.string().max(100), count: z.number().int().min(1) }).strict()).max(40),
    guardDenials: z.number().int().min(0), durationMs: z.number().int().min(0),
  }).strict().nullable(),
  /** The approved cases this attempt planned. */
  cases: z.array(z.string().regex(/^TC-\d{3}$/)).max(500),
  planRevision: z.number().int().min(1).nullable(),
  planSha256: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
  failure: z.object({ step: z.number().int().min(1).max(10).nullable(), kind: z.string().max(40), message: z.string().max(400) }).strict().nullable(),
  /** Validation issues (path and message only) when the output was refused. */
  issues: z.array(z.string().max(300)).max(20),
}).strict();
export type PlannerAttempt = z.infer<typeof PlannerAttempt>;

// ------------------------------------------------------------------ Stage E4: generated Playwright specifications

export const GENERATION_OUTPUT_VERSION = '1.0';
export const GENERATION_ID = /^G\d{3}$/;
export const GENERATED_DIR = 'generated';
export const MANIFEST_FILE = 'manifest.json';
/** A generated spec path, relative to its generation folder: lowercase segments, at most four, always ending in .spec.ts. */
export const SPEC_PATH = /^(?:[a-z0-9][a-z0-9._-]{0,40}\/){0,3}[a-z0-9][a-z0-9._-]{0,60}\.spec\.ts$/;

/** One generated file as the generator returns it. */
export const GeneratedFileOutput = z.object({ path: z.string().min(1).max(200), content: z.string().min(1).max(60_000) }).strict();

/** One test the generator says it wrote, and the approved cases it covers (zero, one or several: mappings are many-to-many). */
export const GeneratedTestOutput = z.object({
  file: z.string().min(1).max(200),
  /** The exact title string given to test(...) in that file. */
  name: text(300),
  caseIds: z.array(z.string().regex(/^TC-\d{3}$/)).max(20),
  /** Names of the test data items the test reads at run time (never values). */
  dataNames: z.array(text(120)).max(20),
}).strict();

/** What the generator session returns. Untrusted: validated by `validateGeneration` before anything is stored. */
export const PlaywrightGenerationOutput = z.object({
  schemaVersion: z.literal(GENERATION_OUTPUT_VERSION),
  storyId: z.number().int().positive(),
  generationRunId: z.string().regex(/^[0-9TZ]+-[0-9a-f]{6}$/),
  planRevision: z.number().int().min(1),
  planSha256: Sha256,
  files: z.array(GeneratedFileOutput).min(1).max(30),
  tests: z.array(GeneratedTestOutput).min(1).max(300),
  notes: z.array(text(400)).max(20),
  /** Why an approved case has no generated test: one entry per such case. Absent in older output (then the reason is unknown). */
  omissions: z.array(z.object({ caseId: z.string().regex(/^TC-\d{3}$/), reason: text(300) }).strict()).max(500).default([]),
}).strict();
export type PlaywrightGenerationOutput = z.infer<typeof PlaywrightGenerationOutput>;

export function playwrightGenerationJsonSchema(): Record<string, unknown> {
  const schema = z.toJSONSchema(PlaywrightGenerationOutput, { target: 'draft-2020-12' }) as Record<string, unknown>;
  delete schema.$schema;
  return schema;
}

export const ManifestFile = z.object({ path: z.string().regex(SPEC_PATH), sha256: Sha256, bytes: z.number().int().min(1) }).strict();
export const ManifestTest = z.object({
  testId: z.string().regex(/^T\d{3}$/),
  file: z.string().regex(SPEC_PATH),
  name: text(300),
  /** Validated approved case IDs this test covers. Empty: a generated test with no corresponding approved case. */
  caseIds: z.array(z.string().regex(/^TC-\d{3}$/)).max(20),
  dataNames: z.array(text(120)).max(20),
  /** False when the file contains this test but the generator did not declare it; such a test is never mapped to a case. */
  declared: z.boolean(),
}).strict();

/**
 * generated/G001/manifest.json: written last, inside a staging folder that is renamed into place only when every file and this record
 * are complete. A generation folder therefore never exists half-written. No credential, test data value or absolute path is stored.
 */
export const GenerationManifest = z.object({
  schemaVersion: z.literal(EXECUTE_SCHEMA_VERSION),
  project: z.string().min(1).max(40).optional(),
  storyId: z.number().int().positive(),
  runId: z.string().regex(/^[0-9TZ]+-[0-9a-f]{6}$/),
  generationId: z.string().regex(GENERATION_ID),
  createdAt: z.string(),
  environment: z.string().regex(/^[a-z0-9-]{1,40}$/),
  plan: z.object({ revision: z.number().int().min(1), sha256: Sha256 }).strict(),
  /** The approved case revisions the specs were generated for (verified before generation). */
  cases: z.array(BoundCase).max(500),
  generator: z.object({ model: z.string().max(100).nullable(), costUsd: z.number().min(0).nullable(), turns: z.number().int().min(0).nullable(), durationMs: z.number().int().min(0), skillSha256: Sha256 }).strict(),
  files: z.array(ManifestFile).min(1).max(30),
  tests: z.array(ManifestTest).min(1).max(300),
  mapping: z.object({
    mapped: z.array(z.object({ localCaseId: z.string().regex(/^TC-\d{3}$/), title: z.string().max(300), testIds: z.array(z.string().regex(/^T\d{3}$/)).min(1) }).strict()).max(500),
    unmappedCases: z.array(z.object({ localCaseId: z.string().regex(/^TC-\d{3}$/), title: z.string().max(300) }).strict()).max(500),
    unmappedTests: z.array(z.string().regex(/^T\d{3}$/)).max(300),
  }).strict(),
  notes: z.array(z.string().max(400)).max(20),
}).strict();
export type GenerationManifest = z.infer<typeof GenerationManifest>;

// ------------------------------------------------------------------ Stage E5: Playwright execution runs

export const RUN_ID = /^X\d{3}$/;
export const RUNS_DIR = 'runs';
export const EVIDENCE_FILE = /^T\d{3}-(?:final|failure)\.png$/;

export const RunStatus = z.enum(['running', 'completed', 'failed', 'cancelled', 'interrupted']);
export type RunStatus = z.infer<typeof RunStatus>;

/** A test's own result. "blocked" is decided by Gatekeeper before the run (data not supplied); the rest come from Playwright's report. */
export const TestStatus = z.enum(['passed', 'failed', 'timedOut', 'skipped', 'interrupted', 'blocked', 'notRun']);
export type TestStatus = z.infer<typeof TestStatus>;
/** A case's outcome, derived only from the mapped tests of the generation manifest. NoGeneratedTest is never a pass. */
export const CaseOutcome = z.enum(['Passed', 'Failed', 'Blocked', 'NoGeneratedTest']);
export type CaseOutcome = z.infer<typeof CaseOutcome>;

const Evidence = z.object({ file: z.string().regex(EVIDENCE_FILE), sha256: Sha256, bytes: z.number().int().min(1) }).strict();

/** runs/X001/results.json: write-once, bound to the generation and its manifest. Holds no test data value, credential or absolute path. */
export const RunResults = z.object({
  schemaVersion: z.literal(EXECUTE_SCHEMA_VERSION),
  project: z.string().min(1).max(40).optional(),
  storyId: z.number().int().positive(),
  runId: z.string().regex(/^[0-9TZ]+-[0-9a-f]{6}$/),
  executionRunId: z.string().regex(RUN_ID),
  generationId: z.string().regex(GENERATION_ID),
  manifestSha256: Sha256,
  environment: z.string().regex(/^[a-z0-9-]{1,40}$/),
  createdAt: z.string(),
  tests: z.array(z.object({
    testId: z.string().regex(/^T\d{3}$/), file: z.string().regex(SPEC_PATH), name: text(300), status: TestStatus, durationMs: z.number().int().min(0).nullable(),
    /** One sanitized line (labels and counts, values and paths removed). */
    error: z.string().max(400).nullable(),
    /** Hosts outside the environment's approved ones that a test contacted or tried to reach: names only. */
    blockedHosts: z.array(z.string().max(200)).max(20),
    externalPassiveHosts: z.array(z.string().max(200)).max(20),
    evidence: z.array(Evidence).max(2),
    dataNames: z.array(text(120)).max(20),
    blockedReason: z.string().max(200).nullable(),
  }).strict()).max(300),
  cases: z.array(z.object({ localCaseId: z.string().regex(/^TC-\d{3}$/), title: z.string().max(300), outcome: CaseOutcome, testIds: z.array(z.string().regex(/^T\d{3}$/)).max(300) }).strict()).max(500),
  totals: z.object({ tests: z.number().int().min(0), passed: z.number().int().min(0), failed: z.number().int().min(0), blocked: z.number().int().min(0), other: z.number().int().min(0) }).strict(),
}).strict();
export type RunResults = z.infer<typeof RunResults>;

/** runs/X001/run.json: the run's own record. Updated atomically while the run progresses; never holds a value, a secret or a path. */
export const RunRecord = z.object({
  schemaVersion: z.literal(EXECUTE_SCHEMA_VERSION),
  project: z.string().min(1).max(40).optional(),
  storyId: z.number().int().positive(),
  runId: z.string().regex(/^[0-9TZ]+-[0-9a-f]{6}$/),
  executionRunId: z.string().regex(RUN_ID),
  status: RunStatus,
  generationId: z.string().regex(GENERATION_ID),
  manifestSha256: Sha256,
  plan: z.object({ revision: z.number().int().min(1), sha256: Sha256 }).strict(),
  environment: z.string().regex(/^[a-z0-9-]{1,40}$/),
  /** The authenticated Workspace identity and the name the person typed to confirm (an acknowledgement only). */
  startedBy: z.string().min(1).max(200),
  acknowledgedName: z.string().min(1).max(200),
  acknowledgedWrites: z.literal(true),
  startedAt: z.string(),
  endedAt: z.string().nullable(),
  durationMs: z.number().int().min(0).nullable(),
  stages: z.array(z.object({ step: z.number().int().min(1).max(10), name: z.string().max(200), at: z.string() }).strict()).max(40),
  signIn: z.object({ required: z.boolean(), manualStep: z.boolean(), outcome: z.string().max(40), waitedMs: z.number().int().min(0) }).strict().nullable(),
  /** Test data by name and state only: which items were supplied to the run, which were missing, which could not be read. */
  data: z.array(z.object({ name: text(120), state: z.enum(['supplied', 'missing', 'unreadable', 'ambiguous', 'not-for-the-cases']) }).strict()).max(60),
  runner: z.object({ exitCode: z.number().int().nullable(), timedOut: z.boolean(), durationMs: z.number().int().min(0) }).strict().nullable(),
  resultsSha256: Sha256.nullable(),
  failure: z.object({ step: z.number().int().min(1).max(10).nullable(), kind: z.string().max(40), message: z.string().max(400) }).strict().nullable(),
}).strict();
export type RunRecord = z.infer<typeof RunRecord>;
