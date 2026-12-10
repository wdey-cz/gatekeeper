import { z } from 'zod';
import { PlanResourceContext } from '../resources/schema';

/**
 * Milestone 4B.1 execution planning: runtime-validated schemas for the planner's structured output, the
 * stored execution plan (execution-plan.json) and the approval record (execution-approvals.json).
 * Nothing here executes a test, writes to an application or writes to Azure DevOps.
 */

export const EXECUTION_PLAN_SCHEMA_VERSION = '1.0';
export const EXECUTION_ID = /^E[0-9TZ]+-[0-9a-f]{6}$/;
export const LOCAL_CASE_ID = /^TC-\d{3}$/;
export const ACTION_ID = /^TC-\d{3}-A\d{2,3}$/;
export const ASSERTION_ID = /^TC-\d{3}-V\d{2,3}$/;

/**
 * Environment IDs are project-scoped since Milestone R.4 (SM1: devtest, qastage). The schema checks the
 * shape only; the service and the engine accept an environment only if the selected project's trusted
 * policy defines it, so a structurally valid ID is never by itself an authorization. Production is never supported.
 */
export const ExecutionEnvironment = z.string().regex(/^[a-z][a-z0-9-]{0,30}[a-z0-9]$/);
export type ExecutionEnvironment = z.infer<typeof ExecutionEnvironment>;
/** The plan records its browser channel and approvals are bound to it; the project's policy decides which is permitted (SM1: msedge only). */
export const BrowserChannel = z.enum(['msedge', 'chrome', 'chromium', 'firefox', 'webkit']);

/**
 * Navigation and Read never change data. TransientInput is typing or selection that is not saved (a
 * search box, a filter). Create, Update, StateChange and Delete change application data; Unknown has
 * side effects that are not established and needs a human assessment before anything is approved.
 */
export const ActionKind = z.enum(['Navigation', 'Read', 'TransientInput', 'Create', 'Update', 'StateChange', 'Delete', 'Unknown']);
export type ActionKind = z.infer<typeof ActionKind>;
export const READ_ONLY_KINDS: readonly ActionKind[] = ['Navigation', 'Read', 'TransientInput'];
export const WRITE_KINDS: readonly ActionKind[] = ['Create', 'Update', 'StateChange'];

export const Feasibility = z.enum(['Automatable', 'PartiallyAutomatable', 'NotAutomatable', 'RequiresManualIntervention', 'Unknown']);
export type Feasibility = z.infer<typeof Feasibility>;
export const Risk = z.enum(['Low', 'Medium', 'High', 'Critical']);
export type Risk = z.infer<typeof Risk>;
/** Project application ID, or other / unknown (never executable). Historical values orion, compass, other, unknown stay valid. */
export const Application = z.string().regex(/^[a-z][a-z0-9-]{0,30}[a-z0-9]$/);
export type Application = z.infer<typeof Application>;

/**
 * Where required test data comes from. confirmed-synthetic can only be set by a person in the workspace
 * (never by the planner); everything else is unproven.
 */
export const DataSource = z.enum(['confirmed-synthetic', 'synthetic-unconfirmed', 'existing-environment-data', 'ticket-reference', 'to-be-provided', 'unknown']);
export type DataSource = z.infer<typeof DataSource>;
export const Identifiability = z.enum(['none', 'possible', 'likely', 'unknown']);
export type Identifiability = z.infer<typeof Identifiability>;

export const Capability = z.enum([
  'browser-navigation', 'accessibility-snapshot', 'click', 'hover', 'keyboard', 'wait', 'console-observation', 'network-observation',
  'text-entry', 'form-fill', 'select-option', 'screenshot', 'file-upload', 'native-dialog', 'api-access', 'database-access', 'manual-step', 'other',
]);
export type Capability = z.infer<typeof Capability>;

export const VerificationMethod = z.enum(['accessible-text', 'element-state', 'url', 'title', 'dialog', 'console-errors', 'network-status', 'manual-observation', 'other']);

// ------------------------------------------------------------------ planner output (structured output contract)

const text = (max: number) => z.string().min(1).max(max);

export const PlannerAction = z.object({
  sourceStep: z.number().int().positive().nullable().describe('1-based index of the test case step this action implements; null for setup or cleanup'),
  kind: ActionKind,
  description: text(600),
  target: z.object({ application: Application, area: z.string().max(200).nullable(), element: z.string().max(300).nullable() }).strict(),
  locatorStrategy: z.string().max(400).nullable().describe('Suggested role/name locator, from docs/playwright.md conventions'),
  dataRefs: z.array(z.string().min(1).max(120)).max(20).describe('Names of requiredData items this action uses'),
  sideEffects: z.array(text(300)).max(10).describe('Business side effects, for example "creates a review record"; empty only for actions without any'),
  persistentWrite: z.boolean().describe('True when the action saves or changes application data'),
  capabilities: z.array(Capability).max(10),
  automation: Feasibility,
  automationNote: z.string().max(600),
  dependsOn: z.array(z.number().int().positive()).max(20).describe('1-based ordinals of earlier actions in this case'),
  isCleanup: z.boolean(),
  classificationRationale: text(600),
}).strict();
export type PlannerAction = z.infer<typeof PlannerAction>;

export const PlannerAssertion = z.object({
  sourceStep: z.number().int().positive().nullable(),
  afterAction: z.number().int().positive().describe('1-based ordinal of the action after which this is checked'),
  description: text(600),
  expected: text(600),
  method: VerificationMethod,
  oracle: text(600).describe('Where the expected value comes from (case step, source reference) and how it is decided'),
}).strict();
export type PlannerAssertion = z.infer<typeof PlannerAssertion>;

export const RequiredData = z.object({
  name: z.string().min(1).max(120),
  purpose: text(400),
  source: DataSource,
  identifiability: Identifiability.describe('Could this data identify a real patient or person?'),
  value: z.string().max(200).nullable().describe('Only a <placeholder> or null; never a real value'),
}).strict();
export type RequiredData = z.infer<typeof RequiredData>;

export const PlannerCase = z.object({
  localCaseId: z.string().regex(LOCAL_CASE_ID),
  application: Application,
  functionalArea: z.string().max(200).nullable(),
  preconditions: z.array(text(600)).max(20),
  requiredData: z.array(RequiredData).max(20),
  feasibility: Feasibility,
  feasibilityExplanation: z.string().max(1500),
  actions: z.array(PlannerAction).max(60),
  assertions: z.array(PlannerAssertion).max(60),
  dependsOnCases: z.array(z.string().regex(LOCAL_CASE_ID)).max(20),
  cleanupRequirements: z.array(text(600)).max(10),
  risk: Risk,
  riskRationale: text(800),
  sideEffects: z.array(text(300)).max(20),
  phiExposure: z.object({ level: Identifiability, areas: z.array(z.string().min(1).max(200)).max(10), rationale: text(800) }).strict(),
  limitations: z.array(text(600)).max(20),
  blockers: z.array(text(600)).max(20),
}).strict();
export type PlannerCase = z.infer<typeof PlannerCase>;

export const PlannerOutput = z.object({
  schemaVersion: z.literal(EXECUTION_PLAN_SCHEMA_VERSION),
  storyId: z.number().int().positive(),
  generationRunId: z.string(),
  environment: ExecutionEnvironment,
  cases: z.array(PlannerCase).max(150),
  notes: z.array(z.string().max(1000)).max(30),
}).strict();
export type PlannerOutput = z.infer<typeof PlannerOutput>;

export function plannerJsonSchema(): Record<string, unknown> {
  const schema = z.toJSONSchema(PlannerOutput, { target: 'draft-2020-12' }) as Record<string, unknown>;
  delete schema.$schema;
  return schema;
}

// ------------------------------------------------------------------ stored plan

/** scope.executionEngine of plans created before the engine existed (still readable) and since Milestone 4B.2. */
export const EXECUTION_ENGINE_4B1 = 'not implemented (Milestone 4B.1: planning and approval only)';
export const EXECUTION_ENGINE = 'Milestone 4B.2 execution engine (npm run sm1:execute or the Execute tab), approved cases only';

const Actor = z.string().regex(/^[\w .@'-]{1,100}$/);

export const CaseStatus = z.enum(['Pending', 'Approved', 'Invalidated', 'Blocked', 'Excluded']);
export type CaseStatus = z.infer<typeof CaseStatus>;
export const ActionStatus = z.enum(['Pending', 'Approved', 'Invalidated', 'Denied', 'NeedsAssessment', 'Blocked', 'Excluded']);
export type ActionStatus = z.infer<typeof ActionStatus>;

/** Mirror of the effective approval state, refreshed on every change; not part of any content hash. */
export const ApprovalMirror = z.object({ status: z.string(), approvalId: z.string().nullable(), at: z.string().nullable() }).strict();

export const WriteClass = z.enum(['none', 'transient', 'persistent', 'destructive', 'unknown']);
export type WriteClass = z.infer<typeof WriteClass>;

export const PlannedAction = PlannerAction.omit({ dependsOn: true }).extend({
  actionId: z.string().regex(ACTION_ID),
  ordinal: z.number().int().positive(),
  dependsOn: z.array(z.string().regex(ACTION_ID)),
  writeClass: WriteClass,
  /** Create, Update, StateChange, Delete and cleanup actions need their own approval; the case approval is not enough. */
  requiresExplicitApproval: z.boolean(),
  /** Delete actions: denied unless an authorized person explicitly enables them; a model recommendation never does. */
  deniedByDefault: z.boolean(),
  risk: Risk,
  /** Set when the classification is contradictory or unknown; a person must assess it before any approval. */
  needsAssessment: z.boolean(),
  assessmentReasons: z.array(z.string()),
  assessment: z.object({ by: Actor, at: z.string(), rationale: z.string(), previousKind: ActionKind }).nullable(),
  approval: ApprovalMirror,
}).strict();
export type PlannedAction = z.infer<typeof PlannedAction>;

export const PlannedAssertion = PlannerAssertion.omit({ afterAction: true }).extend({
  assertionId: z.string().regex(ASSERTION_ID),
  afterActionId: z.string().regex(ACTION_ID).nullable(),
}).strict();
export type PlannedAssertion = z.infer<typeof PlannedAssertion>;

export const PlannedData = RequiredData.extend({
  /** Present only when a person confirmed in the workspace that the data is synthetic. */
  confirmation: z.object({ by: Actor, at: z.string(), statement: z.string() }).nullable(),
}).strict();
export type PlannedData = z.infer<typeof PlannedData>;

export const DataWriteClassification = z.enum(['ReadOnly', 'TransientOnly', 'PersistentWrite', 'Destructive', 'Unknown']);
export type DataWriteClassification = z.infer<typeof DataWriteClassification>;

export const DataProtection = z.object({
  status: z.enum(['Cleared', 'Blocked']),
  exposure: Identifiability,
  reasons: z.array(z.string()),
  /** Controls that must exist before the case may run (for example a trusted observation filter). */
  requiredControls: z.array(z.string()),
}).strict();
export type DataProtection = z.infer<typeof DataProtection>;

export const PlanCaseEntry = z.object({
  localCaseId: z.string().regex(LOCAL_CASE_ID),
  title: z.string(),
  /** The approved test case revision this entry was planned from (the workspace is never modified). */
  testCase: z.object({ revision: z.number().int().positive(), contentHash: z.string().regex(/^[0-9a-f]{64}$/), state: z.string(), approvedBy: z.string().nullable(), approvedAt: z.string().nullable() }).strict(),
  ado: z.object({ testCaseIds: z.array(z.number().int()), testPointIds: z.array(z.number().int()), suiteId: z.number().int().nullable(), suitePath: z.string().nullable(), source: z.string() }).strict(),
  application: Application,
  functionalArea: z.string().nullable(),
  preconditions: z.array(z.string()),
  requiredData: z.array(PlannedData),
  feasibility: Feasibility,
  feasibilityExplanation: z.string(),
  actions: z.array(PlannedAction),
  assertions: z.array(PlannedAssertion),
  dependsOnCases: z.array(z.string().regex(LOCAL_CASE_ID)),
  cleanupRequirements: z.array(z.string()),
  dataWrite: z.object({ classification: DataWriteClassification, kinds: z.array(ActionKind) }).strict(),
  risk: Risk,
  riskRationale: z.string(),
  sideEffects: z.array(z.string()),
  capabilities: z.object({ required: z.array(Capability), unavailable: z.array(Capability) }).strict(),
  phiExposure: PlannerCase.shape.phiExposure,
  dataProtection: DataProtection,
  limitations: z.array(z.string()),
  blockers: z.array(z.string()),
  /** Next action/assertion number; numbers are never reused, so identifiers stay stable. */
  nextActionNumber: z.number().int().positive(),
  nextAssertionNumber: z.number().int().positive(),
  origin: z.enum(['planner', 'edited', 'regenerated', 'assessed', 'placeholder', 'reassessed', 'amended']),
  revision: z.number().int().positive(),
  updatedAt: z.string(),
  updatedBy: z.string(),
  excluded: z.object({ reason: z.string(), by: Actor, at: z.string() }).nullable(),
  approval: ApprovalMirror,
}).strict();
export type PlanCaseEntry = z.infer<typeof PlanCaseEntry>;

export const ExecutionPlanIssue = z.object({ severity: z.enum(['error', 'warning']), localCaseId: z.string().nullable(), path: z.string(), message: z.string() }).strict();
export type ExecutionPlanIssue = z.infer<typeof ExecutionPlanIssue>;

export const ExecutionPlan = z.object({
  schemaVersion: z.literal(EXECUTION_PLAN_SCHEMA_VERSION),
  /** Milestone R.4: the project this plan belongs to. Absent on historical SM1 plans (read only from the SM1 namespace). */
  project: z.string().regex(/^[a-z][a-z0-9-]{1,30}[a-z0-9]$/).optional(),
  executionId: z.string().regex(EXECUTION_ID),
  revision: z.number().int().positive(),
  createdAt: z.string(),
  createdBy: Actor,
  updatedAt: z.string(),
  storyId: z.number().int().positive(),
  /** Story revision the cases were designed from (and the reassessed revision, if any). */
  sourceRevision: z.object({ analysed: z.number().int().nullable(), reassessed: z.number().int().nullable() }).strict(),
  generationRunId: z.string(),
  workspaceRevision: z.number().int(),
  environment: ExecutionEnvironment,
  browserChannel: BrowserChannel,
  /** Data policy the data-scope assessments were made under (absent: before Milestone 4B.2, must be reassessed). */
  dataPolicy: z.object({
    version: z.string(), confirmation: z.string(), environment: ExecutionEnvironment, environmentLiveValidated: z.boolean(),
    assessedAt: z.string(), assessedBy: z.string(),
  }).strict().optional(),
  planner: z.object({
    session: z.literal('tool-less Claude CLI session (no browser, no ADO, no files)'),
    model: z.string().nullable(),
    costUsd: z.number().nullable(),
    skill: z.string(),
    skillSha256: z.string(),
    inputs: z.record(z.string(), z.string()),
  }).strict(),
  cases: z.array(PlanCaseEntry),
  notIncluded: z.array(z.object({ localCaseId: z.string(), state: z.string(), reason: z.string() }).strict()),
  notes: z.array(z.string()),
  issues: z.array(ExecutionPlanIssue),
  scope: z.object({
    executionEngine: z.enum([EXECUTION_ENGINE_4B1, EXECUTION_ENGINE]),
    approvalsAuthorize: z.literal('browser execution of the approved case revisions in this environment only'),
    approvalsDoNotAuthorize: z.array(z.string()),
  }).strict(),
  /**
   * R.8B-B1: supplementary resources frozen when the plan was created (inherited from the generation run's
   * snapshot, plus accepted planning resources). Absent: the plan used none (every earlier plan).
   */
  resourceContext: PlanResourceContext.optional(),
}).strict();
export type ExecutionPlan = z.infer<typeof ExecutionPlan>;

// ------------------------------------------------------------------ approvals

export const NOT_AUTHORIZED_BY_EXECUTION_APPROVAL = [
  'ADO result publication', 'ADO test run creation', 'ADO outcome updates', 'defect creation', 'test case changes',
] as const;

export const ApprovalBinding = z.object({
  executionId: z.string(),
  /** Plan revision at approval time (immutable record). */
  planRevision: z.number().int().positive(),
  entryRevision: z.number().int().positive(),
  entryHash: z.string(),
  actionHash: z.string().nullable(),
  testCaseRevision: z.number().int().positive(),
  testCaseContentHash: z.string(),
  environment: ExecutionEnvironment,
  browserChannel: BrowserChannel,
  dataScopeHash: z.string(),
  dataScope: z.array(z.object({ name: z.string(), source: DataSource, identifiability: Identifiability }).strict()),
  intendedActions: z.array(z.object({ actionId: z.string(), kind: ActionKind, description: z.string() }).strict()),
  intendedActionsHash: z.string(),
  approvedSideEffects: z.array(z.string()),
  /** Data policy of the assessment the approval was given under (absent: before Milestone 4B.2). */
  dataPolicyVersion: z.string().nullable().optional(),
  /** Milestone R.4: project of the plan the approval was given for (absent: historical SM1 approval, original binding rules). */
  project: z.string().optional(),
  /** R.8B-B1: digest of the plan's supplementary resource context (absent: the plan has none; original binding rules). */
  resourceContextSha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
}).strict();
export type ApprovalBinding = z.infer<typeof ApprovalBinding>;

export const ApprovalRecord = z.object({
  approvalId: z.string().regex(/^XA-\d{4}$/),
  scope: z.enum(['case', 'action']),
  localCaseId: z.string().regex(LOCAL_CASE_ID),
  actionId: z.string().regex(ACTION_ID).nullable(),
  /** Delete actions only: the explicit human decision that enabled a destructive action. */
  destructive: z.object({ confirmation: z.string(), rationale: z.string() }).nullable(),
  by: Actor,
  at: z.string(),
  note: z.string().nullable(),
  binding: ApprovalBinding,
  authorizes: z.literal('browser-execution'),
  doesNotAuthorize: z.array(z.string()),
  state: z.enum(['active', 'revoked', 'invalidated']),
  ended: z.object({ by: z.string(), at: z.string(), reason: z.string() }).nullable(),
}).strict();
export type ApprovalRecord = z.infer<typeof ApprovalRecord>;

export const ExecutionApprovals = z.object({
  schemaVersion: z.literal(EXECUTION_PLAN_SCHEMA_VERSION),
  executionId: z.string().regex(EXECUTION_ID),
  updatedAt: z.string(),
  records: z.array(ApprovalRecord),
  history: z.array(z.object({
    at: z.string(), by: z.string(), event: z.string(), approvalId: z.string().nullable(), localCaseId: z.string().nullable(), actionId: z.string().nullable(),
    planRevision: z.number().int(), detail: z.string(),
  }).strict()),
}).strict();
export type ExecutionApprovals = z.infer<typeof ExecutionApprovals>;

// ------------------------------------------------------------------ plan amendments (Milestone 4B.2)

/**
 * An action an execution session found it needs but the plan does not contain (an extra write, a
 * different data scope, a destructive operation or an unexpected side effect). Proposals come from
 * untrusted sessions: nothing is added to the plan until a person accepts it, and an accepted action
 * still needs its normal approval. Declined proposals leave the case Blocked.
 */
export const AmendmentProposal = z.object({
  kind: ActionKind,
  description: text(600),
  target: z.object({ application: Application, area: z.string().max(200).nullable(), element: z.string().max(300).nullable() }).strict(),
  /** What would be entered or selected, and which records it touches (described, never literal values). */
  inputAndScope: text(600),
  sideEffects: z.array(text(300)).max(10),
  persistentWrite: z.boolean(),
  reason: text(800),
}).strict();
export type AmendmentProposal = z.infer<typeof AmendmentProposal>;

export const Amendment = z.object({
  amendmentId: z.string().regex(/^XM-\d{4}$/),
  attemptId: z.string(),
  localCaseId: z.string().regex(LOCAL_CASE_ID),
  proposedAt: z.string(),
  proposal: AmendmentProposal,
  /** Trusted classification of the proposal. */
  risk: Risk,
  approvalRequired: z.string(),
  state: z.enum(['proposed', 'accepted', 'declined']),
  decision: z.object({ by: Actor, at: z.string(), note: z.string().nullable(), planRevision: z.number().int(), actionId: z.string().nullable() }).strict().nullable(),
}).strict();
export type Amendment = z.infer<typeof Amendment>;

export const Amendments = z.object({ schemaVersion: z.literal(EXECUTION_PLAN_SCHEMA_VERSION), executionId: z.string().regex(EXECUTION_ID), records: z.array(Amendment) }).strict();
export type Amendments = z.infer<typeof Amendments>;

/** Editable entry draft (Edit plan entry): planner fields, with optional identifiers of existing actions. */
export const EntryDraft = PlannerCase.omit({ actions: true, assertions: true }).extend({
  actions: z.array(PlannerAction.omit({ dependsOn: true }).extend({ actionId: z.string().regex(ACTION_ID).optional(), dependsOn: z.array(z.union([z.string().regex(ACTION_ID), z.number().int().positive()])).max(20) }).strict()).max(60),
  assertions: z.array(PlannerAssertion.omit({ afterAction: true }).extend({ assertionId: z.string().regex(ASSERTION_ID).optional(), afterAction: z.union([z.string().regex(ACTION_ID), z.number().int().positive()]) }).strict()).max(60),
  /** confirmed-synthetic items need a statement from the person confirming them. */
  dataConfirmations: z.record(z.string(), z.string().min(10).max(500)).optional(),
}).strict();
export type EntryDraft = z.infer<typeof EntryDraft>;
