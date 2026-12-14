import { z } from 'zod';
import { ACTION_ID, AmendmentProposal, ASSERTION_ID, EXECUTION_PLAN_SCHEMA_VERSION, LOCAL_CASE_ID, type PlanCaseEntry, type PlannedAssertion } from './schema';

/**
 * Milestone 4B.2 execution results: the structured report each execution session returns (untrusted),
 * the trusted outcome derivation, and the stored records (execution-results.json, evidence-index.json).
 * Outcomes are decided here, in TypeScript, from the session report checked against the evidence the
 * gateway itself stored; a session cannot declare a case Passed.
 */

export const Outcome = z.enum(['Passed', 'Failed', 'Blocked', 'NotAutomatable', 'NotExecuted']);
export type Outcome = z.infer<typeof Outcome>;
export const OUTCOMES: Outcome[] = ['Passed', 'Failed', 'Blocked', 'NotAutomatable', 'NotExecuted'];

export const EVIDENCE_ID = /^EV-\d{3}-\d{4}$/;
export const ATTEMPT_ID = /^X\d{3}$/;

// ------------------------------------------------------------------ session report (structured output)

const text = (max: number) => z.string().max(max);
const evidenceRefs = z.array(z.string().regex(EVIDENCE_ID)).max(20);

export const AgentReport = z.object({
  localCaseId: z.string().regex(LOCAL_CASE_ID),
  testData: z.array(z.object({
    name: z.string().min(1).max(120).describe('requiredData name from the plan entry'),
    found: z.boolean(),
    whySuitable: text(600).describe('Why the selected record fits the case (its observable properties); not "it was the first one"'),
    localReference: text(200).describe('How to find the record again in the application, described (for example "third row of the Work Queue filtered by status Open"); no copied identifiers'),
  }).strict()).max(20),
  actions: z.array(z.object({
    actionId: z.string().regex(ACTION_ID),
    status: z.enum(['done', 'not-done', 'failed', 'uncertain']),
    note: text(600),
    evidenceIds: evidenceRefs,
  }).strict()).max(80),
  assertions: z.array(z.object({
    assertionId: z.string().regex(ASSERTION_ID),
    status: z.enum(['verified', 'contradicted', 'not-verified', 'not-observable']),
    actual: text(800).describe('What was observed; synthetic record values may be described'),
    evidenceIds: evidenceRefs,
    note: text(600),
  }).strict()).max(80),
  amendments: z.array(AmendmentProposal).max(5).describe('Actions the plan lacks that the case needs (extra write, other data, destructive step, unexpected side effect); never performed'),
  blockers: z.array(text(600)).max(10),
  limitations: z.array(text(600)).max(10),
  errors: z.array(text(600)).max(10).describe('Tool errors, unexpected dialogs or page errors seen during the case'),
  reproduction: z.array(text(400)).max(30).describe('The steps actually taken, in order, for a person to reproduce'),
  notes: text(1500),
}).strict();
export type AgentReport = z.infer<typeof AgentReport>;

export function agentReportJsonSchema(): Record<string, unknown> {
  const schema = z.toJSONSchema(AgentReport, { target: 'draft-2020-12' }) as Record<string, unknown>;
  delete schema.$schema;
  return schema;
}

// ------------------------------------------------------------------ stored results

export const EvidenceItem = z.object({
  evidenceId: z.string().regex(EVIDENCE_ID),
  executionId: z.string(),
  attemptId: z.string().regex(ATTEMPT_ID),
  localCaseId: z.string().regex(LOCAL_CASE_ID),
  actionId: z.string().nullable(),
  /** Assertions that cite this item (filled in when the case result is recorded). */
  assertionIds: z.array(z.string()),
  at: z.string(),
  type: z.enum(['snapshot', 'console', 'network', 'screenshot', 'page-state']),
  /** Relative to the execution directory (forward slashes). */
  path: z.string(),
  sha256: z.string(),
  bytes: z.number().int(),
  sanitization: z.string(),
  note: z.string(),
}).strict();
export type EvidenceItem = z.infer<typeof EvidenceItem>;

export const EvidenceIndex = z.object({ schemaVersion: z.literal(EXECUTION_PLAN_SCHEMA_VERSION), executionId: z.string(), items: z.array(EvidenceItem) }).strict();
export type EvidenceIndex = z.infer<typeof EvidenceIndex>;

export const StepResult = z.object({
  actionId: z.string(),
  ordinal: z.number().int(),
  kind: z.string(),
  description: z.string(),
  status: z.enum(['done', 'not-done', 'failed', 'uncertain', 'not-reported']),
  /** Data-changing interaction recorded by the gateway (not the session's claim). */
  write: z.enum(['none', 'performed', 'uncertain']),
  note: z.string(),
  evidenceIds: z.array(z.string()),
}).strict();
export type StepResult = z.infer<typeof StepResult>;

export const AssertionResult = z.object({
  assertionId: z.string(),
  description: z.string(),
  expected: z.string(),
  method: z.string(),
  status: z.enum(['verified', 'contradicted', 'not-verified', 'not-observable']),
  /** What the session claimed, when the trusted check changed it. */
  reportedStatus: z.string().nullable(),
  actual: z.string(),
  evidenceIds: z.array(z.string()),
  note: z.string(),
}).strict();
export type AssertionResult = z.infer<typeof AssertionResult>;

export const FailureObservation = z.object({
  assertionId: z.string(),
  expected: z.string(),
  actual: z.string(),
  reproduction: z.array(z.string()),
  environment: z.string(),
  application: z.string(),
  requirementRefs: z.array(z.string()),
  evidenceIds: z.array(z.string()),
  limitations: z.array(z.string()),
  errors: z.array(z.string()),
  /** Reproducing it again is safe when the case changed no data (writes are never replayed). */
  safelyReproducible: z.boolean(),
  note: z.string(),
}).strict();
export type FailureObservation = z.infer<typeof FailureObservation>;

export const CaseResult = z.object({
  localCaseId: z.string(),
  title: z.string(),
  entryRevision: z.number().int(),
  testCaseRevision: z.number().int(),
  ado: z.object({ testCaseIds: z.array(z.number().int()), testPointIds: z.array(z.number().int()), configurationIds: z.array(z.number().int()) }).strict(),
  requirementRefs: z.array(z.string()),
  outcome: Outcome,
  reasons: z.array(z.string()),
  startedAt: z.string().nullable(),
  endedAt: z.string().nullable(),
  durationMs: z.number().int(),
  steps: z.array(StepResult),
  assertions: z.array(AssertionResult),
  testData: z.array(z.object({ name: z.string(), found: z.boolean(), whySuitable: z.string(), localReference: z.string() }).strict()),
  evidenceIds: z.array(z.string()),
  writes: z.record(z.string(), z.enum(['performed', 'uncertain'])),
  amendmentIds: z.array(z.string()),
  failure: FailureObservation.nullable(),
  limitations: z.array(z.string()),
  errors: z.array(z.string()),
  session: z.object({
    ok: z.boolean(), failure: z.string().nullable(), model: z.string().nullable(), costUsd: z.number().nullable(), turns: z.number().nullable(),
    toolCalls: z.number().int(), gatewayCalls: z.number().int(), denials: z.array(z.object({ tool: z.string(), actionId: z.string().nullable(), reason: z.string() }).strict()),
    authInterruptions: z.number().int(), staleReferences: z.number().int(), boundaryViolations: z.number().int(), reportValid: z.boolean(),
  }).strict().nullable(),
}).strict();
export type CaseResult = z.infer<typeof CaseResult>;

export const OutcomeCounts = z.object({ Passed: z.number().int(), Failed: z.number().int(), Blocked: z.number().int(), NotAutomatable: z.number().int(), NotExecuted: z.number().int() }).strict();
export type OutcomeCounts = z.infer<typeof OutcomeCounts>;

export const AuthCheck = z.object({ app: z.string(), outcome: z.string(), signInRequired: z.boolean(), manualStep: z.boolean(), ssoEmailEntered: z.boolean(), durationMs: z.number(), note: z.string(), autoSignIn: z.enum(['off', 'not-needed', 'succeeded', 'blocked']).optional(), autoSignInReason: z.string().max(40).nullable().optional() }).strict();

export const SuppliedDataRecord = z.object({
  name: z.string().min(1).max(120),
  kind: z.enum(['url', 'identifier']),
  masked: z.string().max(300),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  localCaseIds: z.array(z.string()),
  by: z.string(),
  at: z.string(),
}).strict();
export type SuppliedDataRecord = z.infer<typeof SuppliedDataRecord>;

export const Attempt = z.object({
  attemptId: z.string().regex(ATTEMPT_ID),
  /** Set when this attempt retries cases of an earlier one (explicit retry only). */
  retryOf: z.string().nullable(),
  status: z.enum(['running', 'completed', 'cancelled', 'failed', 'blocked']),
  startedAt: z.string(),
  endedAt: z.string().nullable(),
  startedBy: z.string(),
  planRevision: z.number().int(),
  planSha256: z.string(),
  environment: z.string(),
  environmentLiveValidated: z.boolean(),
  // Milestone R.4: the plan's channel (SM1: msedge only, as before; other projects: a channel their policy permits).
  browser: z.object({ channel: z.enum(['msedge', 'chrome', 'chromium', 'firefox', 'webkit']), version: z.string().nullable() }).strict(),
  playwrightMcpVersion: z.string(),
  selection: z.array(z.string()),
  relationships: z.object({
    storyId: z.number().int(), generationRunId: z.string(), executionId: z.string(), planRevision: z.number().int(), playwrightRunId: z.string(),
    playwrightArtifactDir: z.string(), localCaseIds: z.array(z.string()), adoTestCaseIds: z.array(z.number().int()), testPointIds: z.array(z.number().int()), configurationIds: z.array(z.number().int()),
  }).strict(),
  auth: z.array(AuthCheck),
  bounds: z.object({ caseBudgetUsd: z.number(), runBudgetUsd: z.number(), caseTimeoutMs: z.number(), runTimeoutMs: z.number(), caseToolCalls: z.number() }).strict(),
  usage: z.object({ costUsd: z.number(), sessions: z.number().int(), gatewayCalls: z.number().int(), elapsedMs: z.number().int(), authWaitMs: z.number().int() }).strict(),
  current: z.object({ localCaseId: z.string(), phase: z.string(), actionId: z.string().nullable() }).strict().nullable(),
  cases: z.array(CaseResult),
  counts: OutcomeCounts,
  blockers: z.array(z.string()),
  error: z.string().nullable(),
  note: z.string(),
  /**
   * Test data values an authorized reviewer supplied for this attempt only (confirmed-synthetic items).
   * The value itself is never stored: only a masked form and its SHA-256. Absent in earlier attempts.
   */
  suppliedData: z.array(SuppliedDataRecord).optional(),
}).strict();
export type Attempt = z.infer<typeof Attempt>;

export const ExecutionResults = z.object({
  schemaVersion: z.literal(EXECUTION_PLAN_SCHEMA_VERSION),
  executionId: z.string(),
  storyId: z.number().int(),
  generationRunId: z.string(),
  attempts: z.array(Attempt),
}).strict();
export type ExecutionResults = z.infer<typeof ExecutionResults>;

export const countOutcomes = (cases: Array<{ outcome: Outcome }>): OutcomeCounts => {
  const c: OutcomeCounts = { Passed: 0, Failed: 0, Blocked: 0, NotAutomatable: 0, NotExecuted: 0 };
  for (const x of cases) c[x.outcome] += 1;
  return c;
};

// ------------------------------------------------------------------ trusted derivation

/** Assertions that need a backend, database or API check: a browser observation cannot stand in for them. */
export const BACKEND_ASSERTION = /\b(database|db record|backend|server[- ]side|api response|stored procedure|audit table|log file|server log|message queue|e-?mail (is )?(sent|received))\b/i;

export function needsBackend(a: Pick<PlannedAssertion, 'description' | 'expected' | 'oracle' | 'method'>): boolean {
  return a.method === 'other' && BACKEND_ASSERTION.test(`${a.description} ${a.expected} ${a.oracle}`) || BACKEND_ASSERTION.test(a.expected) && a.method !== 'accessible-text' && a.method !== 'element-state';
}

export interface DeriveInput {
  entry: PlanCaseEntry;
  /** null when the session failed or returned an invalid report. */
  report: AgentReport | null;
  sessionFailure: string | null;
  /** Evidence the gateway stored for this case in this attempt. */
  evidenceIds: Set<string>;
  writes: Record<string, 'performed' | 'uncertain'>;
  authFailed: boolean;
  cancelled: boolean;
}

export interface Derived { outcome: Outcome; reasons: string[]; steps: StepResult[]; assertions: AssertionResult[] }

/**
 * Outcome precedence: authentication failure -> Blocked; a mandatory assertion contradicted with valid
 * evidence -> Failed; an uncertain write, an invalid report, a needed amendment or cancellation -> Blocked;
 * every mandatory assertion verified with valid evidence -> Passed; the rest unobservable by the browser ->
 * NotAutomatable; anything else -> Blocked. Session claims without stored evidence count as not verified.
 */
export function deriveOutcome(i: DeriveInput): Derived {
  const e = i.entry;
  const reasons: string[] = [];
  const reported = new Map((i.report?.assertions ?? []).map((a) => [a.assertionId, a]));
  const reportedActions = new Map((i.report?.actions ?? []).map((a) => [a.actionId, a]));
  const valid = (ids: string[]) => ids.filter((id) => i.evidenceIds.has(id));

  const assertions: AssertionResult[] = e.assertions.map((v) => {
    const r = reported.get(v.assertionId);
    const ev = valid(r?.evidenceIds ?? []);
    let status: AssertionResult['status'] = r?.status ?? 'not-verified';
    let note = r?.note ?? (i.report ? 'The session did not report this assertion.' : 'No valid session report.');
    if ((status === 'verified' || status === 'contradicted') && ev.length === 0) {
      note = `${note} [SM1: reported ${status} without evidence stored by the gateway in this attempt; counted as not verified.]`.trim();
      status = 'not-verified';
    }
    if (status === 'verified' && needsBackend(v)) {
      note = `${note} [SM1: this assertion needs a backend check the browser cannot make; a UI observation does not verify it.]`.trim();
      status = 'not-observable';
    }
    return {
      assertionId: v.assertionId, description: v.description, expected: v.expected, method: v.method, status,
      reportedStatus: r && r.status !== status ? r.status : null, actual: r?.actual ?? '', evidenceIds: ev, note,
    };
  });

  const steps: StepResult[] = e.actions.map((a) => {
    const r = reportedActions.get(a.actionId);
    return {
      actionId: a.actionId, ordinal: a.ordinal, kind: a.kind, description: a.description,
      status: r?.status ?? 'not-reported', write: i.writes[a.actionId] ?? 'none', note: r?.note ?? '', evidenceIds: valid(r?.evidenceIds ?? []),
    };
  });

  const uncertain = Object.entries(i.writes).filter(([, s]) => s === 'uncertain').map(([id]) => id);
  const contradicted = assertions.filter((a) => a.status === 'contradicted');
  const verified = assertions.filter((a) => a.status === 'verified');
  const unobservable = assertions.filter((a) => a.status === 'not-observable');
  const pending = (i.report?.amendments ?? []).length;

  let outcome: Outcome;
  if (i.authFailed) { outcome = 'Blocked'; reasons.push('Authentication could not be restored at the sign-in checkpoint (not a product defect).'); }
  else if (contradicted.length) { outcome = 'Failed'; reasons.push(...contradicted.map((a) => `${a.assertionId}: expected ${a.expected}; observed ${a.actual || '(not described)'}.`)); }
  else if (i.cancelled) { outcome = 'Blocked'; reasons.push('The run was cancelled during this case.'); }
  else if (uncertain.length) { outcome = 'Blocked'; reasons.push(`The result of a data-changing interaction is uncertain (${uncertain.join(', ')}); it was not repeated. Reconcile the application state before any retry.`); }
  else if (!i.report) { outcome = 'Blocked'; reasons.push(`No valid session report: ${i.sessionFailure ?? 'unknown failure'}.`); }
  else if (pending) { outcome = 'Blocked'; reasons.push(`The case needs ${pending} plan amendment(s) before it can complete.`); }
  else if (assertions.length > 0 && verified.length === assertions.length) { outcome = 'Passed'; reasons.push(`All ${assertions.length} mandatory assertions verified with stored evidence.`); }
  else if (unobservable.length && verified.length + unobservable.length === assertions.length) { outcome = 'NotAutomatable'; reasons.push(`${unobservable.map((a) => a.assertionId).join(', ')} cannot be verified through the browser.`); }
  else {
    outcome = 'Blocked';
    const open = assertions.filter((a) => a.status === 'not-verified').map((a) => a.assertionId);
    reasons.push(assertions.length === 0 ? 'The plan entry has no assertions.' : `Not verified: ${open.join(', ') || 'none'}.`);
  }
  if (i.sessionFailure && outcome !== 'Blocked') reasons.push(`Session ended with: ${i.sessionFailure}.`);
  for (const b of i.report?.blockers ?? []) if (outcome === 'Blocked') reasons.push(`Session: ${b}`);
  if (i.report?.testData.some((d) => !d.found) && outcome === 'Blocked') reasons.push(`No suitable test data found for: ${i.report.testData.filter((d) => !d.found).map((d) => d.name).join(', ')}.`);
  return { outcome, reasons, steps, assertions };
}
