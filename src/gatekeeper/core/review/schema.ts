import { z } from 'zod';

/**
 * Review records (GateKeeper V2 Review redesign, Stage R1). They hold only what a person decided or wrote while reviewing one
 * generation run: answers to information gaps, the status of each gap, and the readiness of the test data the cases need.
 * The gaps and the data requirements themselves are derived on read from the run's verified stage outputs (see derive.ts) and
 * are never copied here, so a Generate artifact can never be changed through a review record.
 *
 * Layout, per run: `<artifactRoot>/<story>/<run>/review/` with `gaps.json`, `required-test-data.json` and `audit.jsonl`.
 * Approvals of test cases are NOT stored here: they stay in the existing review workspace (core/publish/workspace.ts).
 */

export const REVIEW_SCHEMA_VERSION = '1.0';
/** gaps.json carries the required test data from schema 1.1; a 1.0 file stays valid and is never rewritten until a person supplies data. */
export const GAPS_SCHEMA_VERSION_WITH_DATA = '1.1';
/** Schema 1.2 adds the one-time snapshot of every derived gap, its test-data classification and the consolidated data requirements. */
export const GAPS_SCHEMA_VERSION_WITH_ANALYSIS = '1.2';
/** Schema 1.3 adds the links a person made from a case's assumption dependency to an assumption gap. */
export const GAPS_SCHEMA_VERSION_WITH_LINKS = '1.3';

export const Actor = z.string().regex(/^[\w .@'-]{1,100}$/, 'actor must be 1-100 letters, digits, spaces or . @ \' -');
const Iso = z.string().min(10).max(40);
const ProjectId = z.string().regex(/^[a-z][a-z0-9-]{1,30}[a-z0-9]$/);

export const GAP_ID = /^GAP-[QUCADFW]-\d{2,3}$/;
export const DATA_ID = /^TD-\d{3}$/;

export const GapStatus = z.enum(['open', 'answered', 'resolved', 'reopened']);
export type GapStatus = z.infer<typeof GapStatus>;

export const GapSeverity = z.enum(['critical', 'high', 'medium', 'low', 'unrated']);
export type GapSeverity = z.infer<typeof GapSeverity>;

export const ReviewAnswer = z.object({ text: z.string().min(1).max(1000), by: Actor, at: Iso }).strict();
export type ReviewAnswer = z.infer<typeof ReviewAnswer>;

export const StatusChange = z.object({ status: GapStatus, by: Actor, at: Iso, note: z.string().max(500).nullable() }).strict();

/** What a person did to one gap. A gap with no record is open. */
export const GapRecord = z.object({
  gapId: z.string().regex(GAP_ID),
  status: GapStatus,
  /** The current answer; every earlier answer is kept, oldest first, in `answerHistory`. */
  answer: ReviewAnswer.nullable(),
  answerHistory: z.array(ReviewAnswer).max(200),
  history: z.array(StatusChange).max(500),
  createdAt: Iso,
  updatedAt: Iso,
}).strict();
export type GapRecord = z.infer<typeof GapRecord>;

/** One encrypted value (AES-256-GCM). Never plaintext; see secrets.ts. */
export const CipherText = z.object({
  keyId: z.string().regex(/^[0-9a-f]{12}$/), nonce: z.string().min(1).max(40), ct: z.string().min(1).max(4000), tag: z.string().min(1).max(40),
}).strict();
export type CipherText = z.infer<typeof CipherText>;

/** identifier: shown back to the person who entered it (a login ID, a record ID). secret: write-only, never returned (passwords, tokens). Both are encrypted. */
export const DataKind = z.enum(['identifier', 'secret']);
export type DataKind = z.infer<typeof DataKind>;

const CaseId = z.string().regex(/^TC-\d{3}$/);
export const TestDataChange = z.object({ action: z.enum(['value-set', 'value-replaced', 'scope-changed']), caseIds: z.array(CaseId).max(500), by: Actor, at: Iso }).strict();

/** What a person supplied for one execution-blocking data item of the run, and which cases it applies to. The value is encrypted. */
export const TestDataRecord = z.object({
  dataId: z.string().regex(DATA_ID),
  kind: DataKind,
  applyToAll: z.boolean(),
  /** The cases that receive the value (every applicable case when applyToAll). */
  caseIds: z.array(CaseId).max(500),
  value: CipherText.nullable(),
  setBy: Actor.nullable(),
  setAt: Iso.nullable(),
  updatedBy: Actor,
  updatedAt: Iso,
  history: z.array(TestDataChange).max(500),
}).strict();
export type TestDataRecord = z.infer<typeof TestDataRecord>;

const Ref = z.object({ workItemId: z.number().int().positive(), field: z.string().min(1).max(200), section: z.string().max(500).nullable(), commentId: z.number().int().nullable() });

/**
 * One gap exactly as the run raised it (its original wording is never edited; a person's answer is kept apart in `gaps`), with its
 * classification. `test-data` is 1 only when supplying test data can genuinely resolve the gap; every other gap is 0 and is shown as agent
 * context and clarification. Nothing is dropped.
 */
export const GapSnapshot = z.object({
  gapId: z.string().regex(GAP_ID),
  kind: z.enum(['question', 'unknown', 'conflict', 'assumption', 'finding', 'warning']),
  origin: z.object({ stage: z.enum(['plan', 'test_generation']), reference: z.string().max(500) }).strict(),
  text: z.string().max(20000),
  why: z.string().max(20000).nullable(),
  suggestion: z.string().max(20000).nullable(),
  severity: GapSeverity,
  severitySource: z.enum(['review-finding', 'not-rated']),
  relatedTargetIds: z.array(z.string().max(60)).max(500),
  affectedCaseIds: z.array(z.string().max(30)).max(500),
  linksKnown: z.boolean(),
  sourceRefs: z.array(Ref).max(200),
  classification: z.string().max(200).nullable(),
  findingId: z.string().max(40).nullable(),
  pipelineAnswer: z.string().max(5000).nullable(),
  'test-data': z.union([z.literal(0), z.literal(1)]),
  /** The data requirements this gap is resolved by (many gaps can share one requirement, one gap can name several). */
  testDataIds: z.array(z.string().regex(DATA_ID)).max(100),
}).strict();
export type GapSnapshot = z.infer<typeof GapSnapshot>;

/** One consolidated data requirement, as first derived. Its ID is fixed here, so supplied values stay attached to it. */
export const DataRequirement = z.object({
  dataId: z.string().regex(DATA_ID),
  name: z.string().max(500),
  requiredCharacteristics: z.array(z.string().max(5000)).max(200),
  relatedCaseIds: z.array(z.string().regex(/^TC-\d{3}$/)).max(500),
  relatedRequirementIds: z.array(z.string().max(60)).max(500),
  why: z.string().max(5000),
  kind: z.enum(['identifier', 'secret']),
  recordKind: z.literal('existing-record').nullable(),
  caseNeeds: z.array(z.object({ caseId: z.string().regex(/^TC-\d{3}$/), need: z.string().max(5000) }).strict()).max(500),
}).strict();
export type DataRequirement = z.infer<typeof DataRequirement>;

/** A person's link of one case's assumption dependency to an assumption gap (schema 1.3). */
export const AssumptionLink = z.object({
  localCaseId: CaseId,
  /** The dependency as the case states it (matched with the same-words rule). */
  dependency: z.string().min(1).max(5000),
  gapId: z.string().regex(GAP_ID),
  by: Actor,
  at: Iso,
}).strict();
export type AssumptionLink = z.infer<typeof AssumptionLink>;

export const GapsFile = z.object({
  schemaVersion: z.enum([REVIEW_SCHEMA_VERSION, GAPS_SCHEMA_VERSION_WITH_DATA, GAPS_SCHEMA_VERSION_WITH_ANALYSIS, GAPS_SCHEMA_VERSION_WITH_LINKS]),
  project: ProjectId.optional(),
  storyId: z.number().int().positive(),
  runId: z.string(),
  revision: z.number().int().positive(),
  createdAt: Iso,
  updatedAt: Iso,
  gaps: z.array(GapRecord).max(1000),
  /** Execution-blocking test data supplied by a person (schema 1.1). */
  testData: z.array(TestDataRecord).max(500).optional(),
  /** Schema 1.2: when and by which rules the run's gaps were classified. Absent until a person first opens the run's Review. */
  classification: z.object({ version: z.number().int().positive(), derivedAt: Iso }).strict().optional(),
  derivedGaps: z.array(GapSnapshot).max(1000).optional(),
  dataRequirements: z.array(DataRequirement).max(500).optional(),
  /**
   * Schema 1.3: a person's links from one case's assumption dependency (its wording, as the case states it) to an assumption gap. A link
   * takes precedence over matching by words; removing it restores the matching. Linking and unlinking are in the audit log.
   */
  assumptionLinks: z.array(AssumptionLink).max(1000).optional(),
}).strict();
export type GapsFile = z.infer<typeof GapsFile>;

export const DataStatus = z.enum(['unknown', 'source_needed', 'identified', 'available', 'blocked']);
export type DataStatus = z.infer<typeof DataStatus>;

export const DataChange = z.object({
  status: DataStatus, actualSource: z.string().max(500).nullable(), basisGapId: z.string().regex(GAP_ID).nullable(), note: z.string().max(500).nullable(), by: Actor, at: Iso,
}).strict();

/** What a person recorded about one data requirement. A requirement with no record is `unknown`. */
export const DataRecord = z.object({
  dataId: z.string().regex(DATA_ID),
  status: DataStatus,
  /** Where an actual, usable record can be obtained, as the person wrote it. Never a credential or a secret. */
  actualSource: z.string().max(500).nullable(),
  /** The gap whose answer this update relies on, if any. */
  basisGapId: z.string().regex(GAP_ID).nullable(),
  note: z.string().max(500).nullable(),
  updatedBy: Actor,
  updatedAt: Iso,
  history: z.array(DataChange).max(500),
}).strict();
export type DataRecord = z.infer<typeof DataRecord>;

export const DataFile = z.object({
  schemaVersion: z.literal(REVIEW_SCHEMA_VERSION),
  project: ProjectId.optional(),
  storyId: z.number().int().positive(),
  runId: z.string(),
  revision: z.number().int().positive(),
  createdAt: Iso,
  updatedAt: Iso,
  items: z.array(DataRecord).max(500),
}).strict();
export type DataFile = z.infer<typeof DataFile>;
