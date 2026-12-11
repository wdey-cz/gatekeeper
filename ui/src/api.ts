import type { TestCase } from '../../src/gatekeeper/core/schemas/testDesign';
import type { Analysis } from '../../src/gatekeeper/core/schemas/analysis';

/**
 * Same-origin API client. The session cookie is HttpOnly (never visible here); state-changing requests
 * carry the CSRF token obtained from /api/session. No credentials of any kind are handled in the browser.
 */

export type { TestCase, Analysis };

export class ApiError extends Error {
  constructor(readonly status: number, message: string, readonly code: string | null) { super(message); }
}

let csrf: { header: string; token: string } | null = null;
let activeProjectId: string | null = null;
let activeAdoProject: string | null = null;

/**
 * The Azure DevOps project of the story that is open. Several projects can be configured; the server resolves
 * a story's project from its stored runs and checks it against this selection, so a mismatch is refused.
 */
export function setActiveAdoProject(project: string | null): void {
  activeAdoProject = project;
}

export function setActiveProjectId(projectId: string | null): void {
  activeProjectId = projectId;
}

async function session(): Promise<{ header: string; token: string }> {
  if (csrf) return csrf;
  const s = await request<{ csrfToken: string; csrfHeader: string; actor: string }>('GET', '/api/session');
  csrf = { header: s.csrfHeader, token: s.csrfToken };
  return csrf;
}

export async function request<T>(method: 'GET' | 'POST' | 'PUT', url: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (activeProjectId) headers['x-gatekeeper-project'] = activeProjectId;
  if (activeAdoProject) headers['x-gatekeeper-ado-project'] = activeAdoProject;
  if (method !== 'GET') {
    const c = await session();
    headers[c.header] = c.token;
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(url, { method, headers, credentials: 'same-origin', body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let data: unknown = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  if (!res.ok) {
    const d = (data ?? {}) as { error?: string; code?: string };
    throw new ApiError(res.status, d.error ?? `Request failed (${res.status}).`, d.code ?? null);
  }
  return data as T;
}

export const get = <T,>(url: string) => request<T>('GET', url);
export const post = <T,>(url: string, body: unknown = {}) => request<T>('POST', url, body);
export const put = <T,>(url: string, body: unknown) => request<T>('PUT', url, body);

export const runUrl = (storyId: number, runId: string) => `/api/stories/${storyId}/runs/${encodeURIComponent(runId)}`;

// ---------------------------------------------------------------- response shapes (display only)

export interface ValidationIssue { severity: 'error' | 'warning'; path: string; message: string }

export interface RunSummary {
  storyId: number; runId: string; command: string | null; status: string | null; statusReasons: string[];
  startedAt: string | null; finishedAt: string | null; costUsd: number | null; durationMs: number | null;
  rootRevision: number | null; hasDesign: boolean; designValid: boolean; testCases: number; reviewStatus: string | null;
  findings: { major: number; minor: number; info: number } | null; hasWorkspace: boolean;
}

export interface Settings {
  /** Additive (Milestone R.1): product and project identity, display only. */
  product?: { name: string; description: string; version: string };
  project?: {
    id: string; displayName: string; description: string;
    registeredProjects: Array<{ id: string; displayName: string }>;
    applications: string[];
    applicationDetails: Array<{ id: string; displayName: string }>;
    environments: Array<{ id: string; displayName: string; available: boolean; selectable: boolean; syntheticData: boolean; liveValidated: boolean; restriction: string }>;
    browser: { channel: string; label: string; required: boolean; requirement: string };
    capabilities: Array<{ name: string; available: boolean }>;
    policyVersions: { policy: string; dataPolicy: string };
    configurationPresence: { adoConfigured: boolean; adoPatConfigured: boolean; claudePathConfigured: boolean; applicationUrls: Record<string, Record<string, boolean>> };
  };
  /** The test plan is not configured: planId and planName are null (it is chosen when publishing). */
  ado: { organization: string; project: string; planId: number | null; planName: string | null; patConfigured: boolean; writesEnabled: boolean } | null;
  adoError: string | null;
  /** Additive: warnings about settings that are set but ignored (for example the legacy test plan settings). */
  adoWarnings?: string[];
  storyScope: { organization: string; project: string };
  /** Additive: every enabled Azure DevOps project, and whether several are configured. */
  adoProjects?: Array<{ project: string }>;
  multiProject?: boolean;
  defaultStory: { storyId: number; project: string; input: string } | null;
  defaultStoryEnv: string;
  defaultStoryError: string | null;
  actor: string;
  authorizedReviewers: string[];
  actorAuthorized: boolean;
  artifactRoot: string;
  models: { analysis: string | null; publication: string | null };
  limits: { maxTestCases: number; allowTicketValues: boolean; timeoutMs: number };
  integrations: Record<string, string>;
  writeControls: string;
  /** Additive (Milestone R.2): where each Gatekeeper setting came from. Names and statuses only, never values. */
  configuration?: {
    settings: { name: string; legacy: string[]; group: string; status: 'default' | 'canonical' | 'legacy' | 'both-equal' | 'conflict'; source: 'process' | 'dotenv' | 'default' | 'mixed'; suppliedAs: string[]; securityRelevant: boolean; deprecated: boolean }[];
    conflicts: string[];
    unrecognized: string[];
  };
}

export interface Overview {
  run: RunSummary;
  story: {
    id: number; title: string | null; type: string | null; state: string | null; revision: number | null; product: string | null;
    functionalArea: string | null; areaPath: string | null; sourceUrl: string | null;
    feature: { id: number; title: string | null } | null; epic: { id: number; title: string | null } | null;
  } | null;
  progress: Record<string, string>;
  counts: {
    cases: number; states: Record<string, number> | null;
    findings: { major: number; minor: number; info: number; unresolved: number };
    approvals: number; published: number; publicationFailed: number;
  };
  usage: { costUsd: number | null; durationMs: number | null; note: string };
  stages: Record<string, { status: string | null; model: string | null }>;
  completeness: Record<string, unknown> | null;
  blockers: string[];
  /** R.7B.4: derived design readiness, separate from the pipeline status (display only). */
  readiness: DesignReadiness;
  tampered: string[];
}

export interface DesignReadiness {
  headline: string;
  pipeline: { status: string; complete: boolean; reasons: string[] };
  structure: { recorded: boolean; valid: boolean; coverageRules: number; errors: number; warnings: number };
  coverage: { claims: Record<'covered' | 'partial' | 'uncovered' | 'blocked', number>; concerns: Array<{ targetId: string; status: string; concern: string }> };
  findings: { source: 'review' | 'workspace' | 'none'; open: number; major: number; minor: number; info: number };
  cases: { active: number; blocked: string[]; assumptionDependent: string[]; localReferences: string[] };
  approval: { state: 'no-workspace' | 'none' | 'partial' | 'all'; approved: number; active: number };
  publication: { state: 'not-ready' | 'approved-cases-available' | 'published'; published: number; reasons: string[] };
  attention: string[];
  note: string;
}

export interface ItemView {
  id: number; rev: number | null; type: string | null; title: string | null; state: string | null; product: string | null;
  functionalArea: string | null; areaPath: string | null; parentId: number | null; role: string; depth: number; discoveryPath: unknown;
  retrievalStatus: string; sourceUrl: string | null; description: string | null; acceptanceCriteria: string | null;
  steps: Array<{ index: number; action: string; expectedResult: string }> | null;
  comments: Array<{ id: number; author: string | null; createdDate: string | null; modifiedDate: string | null; text: string }>;
  commentsRetrieved: boolean; commentCount: number | null; attachments: Array<{ fileName: string; reason: string }>; notes: string[];
}

export interface SourceView {
  rootId: number; rootRevision: number | null; retrievedAt: string;
  root: ItemView | null; feature: ItemView | null; epic: ItemView | null; ancestors: ItemView[]; related: ItemView[]; existingCases: ItemView[];
  existingCoverage: unknown; scenarios: unknown; edges: Array<{ from: number; to: number; rel: string }>; artifactLinks: unknown[];
  searchCandidates: unknown[]; testPlan: unknown; suites: unknown[]; completeness: Record<string, unknown>; retrievalWarnings: string[];
  attachmentsNotRetrieved: Array<{ workItemId: number; fileName: string; reason: string }>;
  inaccessible: Array<{ id: number; status: string; notes: string[] }>;
  toolCalls: Array<{ name: string; isError: boolean; spilled: boolean; resultChars: number; summary: string }>;
}

export type CaseState = 'Draft' | 'NeedsReview' | 'ReadyForApproval' | 'Approved' | 'Excluded' | 'Published' | 'PublicationFailed';

export interface WorkingCase {
  localCaseId: string; origin: 'generated' | 'manual'; case: TestCase; revision: number; contentHash: string; originalContentHash: string | null;
  state: CaseState;
  approval: { by: string; at: string; caseRevision: number; contentHash: string; note: string | null } | null;
  exclusion: { reason: string; by: string; at: string } | null;
  publication: { publicationId: string; adoTestCaseId: number | null; status: string; at: string } | null;
  updatedAt: string; updatedBy: string;
}

export interface Resolution { kind: string; rationale: string; by: string; at: string; reviewRevision: number; caseRevisions: Record<string, number> }

export interface Finding {
  findingId: string; reviewId: string; severity: 'major' | 'minor' | 'info'; kind: string; testCaseIds: string[]; global: boolean;
  description: string; correction: string | null; reviewedCaseHashes: Record<string, string>; resolution: Resolution | null; resolutionHistory: Resolution[];
}

export interface Workspace {
  storyId: number; runId: string; revision: number; createdAt: string; createdBy: string; updatedAt: string;
  source: { runStatus: string; rootRevision: number | null; designSha256: string; reviewSha256: string | null; reviewStatus: string };
  cases: WorkingCase[]; findings: Finding[];
  reviews: Array<{ reviewId: string; at: string; by: string; status: string; findings: number; reviewedRevision: number; file: string | null }>;
  storyReassessment: { fromRevision: number | null; toRevision: number; rationale: string; by: string; at: string } | null;
  clarifications: Array<{ clarificationId: string; text: string; relatesTo: string | null; by: string; at: string }>;
  publicationDestination: { suite?: number | string; newSuiteName?: string; parentSuite?: number | string; configurationIds?: number[] } | null;
}

export interface CoverageRow {
  targetId: string; kind: string; text: string; scope: string | null; classification: string | null; documented: boolean;
  generatedCaseIds: string[]; confirmedCaseIds: string[]; assumptionCaseIds: string[]; blockedCaseIds: string[];
  existingTestCaseIds: number[]; approvedCaseIds: string[]; excludedCaseIds: string[]; missing: boolean;
  claimedStatus: string | null; reviewStatus: string | null; reviewComment: string | null;
}

export interface WorkspaceView {
  workspace: Workspace;
  evaluation: {
    caseIssues: Record<string, ValidationIssue[]>; globalIssues: ValidationIssue[];
    readiness: Record<string, { ready: boolean; reasons: string[] }>; blockingGlobal: string[]; counts: Record<CaseState, number>;
  };
  coverage: CoverageRow[];
  originals: Record<string, TestCase>;
  blocking: Record<string, string[]>;
  globalBlocking: string[];
  publication: Record<string, { adoTestCaseId: number | null; status: string; verification: string; testPointIds: number[]; suiteId: number | null; suitePath: string | null }>;
}

// ---------------------------------------------------------------- Stage 4: traceability and export (display only)

export type CoverageClass = 'full' | 'partial' | 'uncovered' | 'review';
export interface TraceSourceRef { workItemId: number; field: string; section: string | null; commentId: number | null }
export interface TraceTarget {
  targetId: string; kind: 'scenario' | 'requirement'; classification: string; scope: string | null; inDenominator: boolean; sourceRefs: TraceSourceRef[];
  claimedStatus: string | null; reviewStatus: string | null; reviewAgrees: boolean | null;
  coverageClass: CoverageClass; uncertain: boolean; reasons: string[]; reviewFindingIds: string[];
  cases: Array<{ localCaseId: string; basis: string; corroboration: 'section' | 'field' | null; confirmed: boolean; blocked: boolean; assumptionDependent: boolean; hasExpectedResults: boolean }>;
  existingTestCaseIds: number[];
}
export interface TraceCase {
  localCaseId: string; disposition: string; blocked: boolean; assumptionDependent: boolean;
  targets: Array<{ targetId: string; basis: string }>; unknownTargetIds: string[]; suggestedTargets: string[]; orphan: boolean; flags: string[];
}
export interface TraceabilityResponse {
  source: 'stored' | 'computed';
  notes: string[];
  record: {
    basis: { ruleSet: string; coverageRulesRecorded: number; note: string };
    reviewAvailable: boolean;
    targets: TraceTarget[];
    cases: TraceCase[];
    gaps: { uncoveredTargetIds: string[]; needsReviewTargetIds: string[]; orphanCaseIds: string[]; suggestedLinkCaseIds: string[] };
    summary: {
      targetsTotal: number; inDenominator: number; outOfScopeExcluded: number;
      counts: Record<CoverageClass, number>;
      percent: { full: number | null; fullOrPartial: number | null; uncovered: number | null; needsReview: number | null };
    };
  };
}
export interface ExportSummary { included: string[]; skipped: Array<{ localCaseId: string; reason: string }>; notApproved: number }
export const exportCsvUrl = (storyId: number, runId: string) => `${runUrl(storyId, runId)}/workspace/export.csv`;

export type JobState = 'queued' | 'running' | 'completed' | 'incomplete' | 'failed' | 'cancelled';
export interface JobLog { at: string; level: 'info' | 'warn' | 'error'; message: string }
export interface Job {
  jobId: string; projectId: string; kind: 'analyze' | 'generate' | 'review' | 'publish' | 'execution-plan' | 'execution-run'; storyId: number; runId: string | null; publicationId: string | null;
  state: JobState; stage: string; createdAt: string; startedAt: string | null; finishedAt: string | null; elapsedMs: number;
  logs?: JobLog[]; logCount?: number; error: string | null; result: unknown; cancelMode: string; cancelRequested: boolean;
}

export interface Suite { id: number; name: string; suiteType: string; parentId: number | null; path: string; depth: number; childIds: number[] }
/** The publishing destination of a run: a test plan and a static parent suite, as Azure DevOps reported them when a person confirmed them. */
export interface AdoTargetContent { organization: string; project: string; planId: number; planName: string; suiteId: number; suiteName: string; suitePath: string; suiteType: 'static'; rootSuiteId: number | null }
export interface AdoTargetSelection { revision: number; contentSha256: string; content: AdoTargetContent; selectedBy: string; selectedAt: string; verifiedAt: string }
export interface AdoTargetView { selection: AdoTargetSelection | null; locked: boolean; lockedReason: string | null; adoAvailable: boolean; organization: string | null; project: string | null; writesEnabled: boolean }
export interface AdoTargetPreview {
  organization: string; project: string; planId: number; planName: string; planState: string | null;
  suite: { id: number; name: string; path: string; isRoot: boolean }; previewSha256: string;
  current: { revision: number; planId: number; suiteId: number } | null; unchanged: boolean; locked: boolean; lockedReason: string | null; warnings: string[];
}
export interface Hierarchy { organization: string; project: string; plan: { id: number; name: string; rootSuiteId: number | null } & Record<string, unknown>; suites: Suite[]; warnings: string[] }

export interface PlanCase {
  localCaseId: string; title: string; origin: string; caseRevision: number; contentHash: string; disposition: string;
  action: 'create' | 'reuse' | 'extend' | 'already-published' | 'adopt'; adoTestCaseIds: number[];
  extend: { adoTestCaseId: number; adoRev: number; title: string; before: Array<{ action: string; expectedResult: string }>; after: Array<{ action: string; expectedResult: string }> } | null;
  relationship: { rel: string | null; mcpLinkType: string | null; storyId: number; status: string; targets: number[] };
  suiteAssignment: string; notes: string[];
}

export interface Plan {
  publicationId: string; createdAt: string; createdBy: string; storyId: number;
  story: { title: string | null; project: string | null; analysedRevision: number | null; liveRevision: number | null; reassessedRevision: number | null };
  generationRunId: string; runStatus: string; workspaceRevision: number;
  /** The run's selected destination this plan was built against (absent on historical plans). */
  adoTarget?: { revision: number; contentSha256: string; planId: number; suiteId: number; suitePath: string };
  destination: {
    organization: string; project: string; planId: number; planName: string; rootSuiteId: number | null; application: string | null;
    parentSuite: { id: number; path: string } | null; mode: 'existing' | 'new'; suite: { id: number; path: string } | null;
    proposedSuite: { name: string; parentId: number; parentPath: string } | null; source: string; rationale: string;
    configuration: { mode: string; ids: number[] }; blockers: string[]; warnings: string[];
  };
  configurations: { source: string; ids: number[] };
  conventions: { sampledCaseIds: number[]; values: Record<string, Array<{ value: string; count: number }>>; relationship: { rel: string | null; counts: Record<string, number>; source?: 'observed' | 'default' | null } };
  cases: PlanCase[];
  excluded: Array<{ localCaseId: string; reason: string }>;
  notIncluded: Array<{ localCaseId: string; state: string; reason: string }>;
  blockers: Array<{ code: string; message: string; localCaseId: string | null }>;
  warnings: string[];
  writes: { suiteCreation: boolean; createWorkItems: number; extendWorkItems: number; links: number; suiteAssignments: number; tools: string[] };
}

export interface PublicationResults {
  publicationId: string; status: 'complete' | 'partial' | 'failed'; cancelled: boolean; updatedAt: string;
  attempts: Array<{ at: string; actor: string; status: string }>;
  suite: { id: number | null; path: string | null; created: boolean; status: string };
  cases: Array<{ localCaseId: string; action: string; adoTestCaseIds: number[]; outcome: string; ops: Record<string, unknown>; testPointIds: number[]; verification: string; messages: string[] }>;
  securityFindings: string[]; errors: string[];
}

export interface PublicationSummary {
  publicationId: string; createdAt: string | null;
  /** Null for a record that cannot be safely associated with a generation run (R.8B-A). */
  generationRunId: string | null; blockers: number | null; cases: number;
  /** True only for a valid approval bound to the exact plan. */
  approved: boolean; approvedBy: string | null;
  /** preview | approved | complete | partial | failed, or invalid. */
  status: string;
  /** Suite recorded when the plan was applied (null when nothing was applied). */
  suite: { id: number | null; path: string | null; created?: boolean; status?: string } | null;
  /** R.8B-A: record validity, with fixed and sanitized issue descriptions. */
  valid: boolean; issues: string[];
  /** Destination proposed by the plan (not evidence that anything was published). */
  destination: { planId: number | null; mode: 'existing' | 'new' | null; suite: { id: number; path: string | null } | null; proposedSuite: { name: string; parentId: number | null; parentPath: string | null } | null } | null;
  results: { status: 'complete' | 'partial' | 'failed'; cancelled: boolean; attempts: number; lastAttemptAt: string | null; publishedCases: number; failedCases: number; skippedCases: number; updatedAt: string } | null;
}

export interface AuditEntry { seq: number; at: string; actor: string; action: string; details: Record<string, unknown> }

// ---------------------------------------------------------------- execution planning (Milestone 4B.1, display only)

import type { EntryDraft, ExecutionApprovals, ExecutionPlan, PlanCaseEntry, PlannedAction } from '../../src/gatekeeper/core/execution/schema';
export type { EntryDraft, ExecutionApprovals, ExecutionPlan, PlanCaseEntry, PlannedAction };

export interface ExecActionEvaluation { status: string; reasons: string[]; approvalId: string | null; requiresExplicitApproval: boolean; deniedByDefault: boolean }
export interface ExecCaseEvaluation {
  status: 'Pending' | 'Approved' | 'Invalidated' | 'Blocked' | 'Excluded'; reasons: string[]; blockers: string[]; stale: string | null; approvalId: string | null;
  invalidated: Array<{ approvalId: string; reason: string }>; actions: Record<string, ExecActionEvaluation>; eligibleForReadOnlyApproval: boolean; explicitPending: string[];
}
export interface ExecCounts {
  total: number; automatable: number; partiallyAutomatable: number; manualIntervention: number; notAutomatable: number; unknownFeasibility: number;
  requiringWrites: number; unknownWrites: number; approved: number; blocked: number; excluded: number; pending: number; invalidated: number;
}
export interface ExecutionView {
  plan: ExecutionPlan; planSha256: string; approvals: ExecutionApprovals;
  evaluation: { cases: Record<string, ExecCaseEvaluation>; counts: ExecCounts };
  drafts: Record<string, EntryDraft>;
  hashes: Record<string, { entryHash: string; actions: Record<string, string> }>;
  manifest: unknown;
}
export interface ExecEnvironment { key: string; label: string; liveValidated: boolean; selectable: boolean; note: string }
export interface ExecutionsResponse {
  context: {
    workspace: boolean; workspaceRevision?: number;
    eligible: Array<{ localCaseId: string; title: string; revision: number; state: string; product: string | null; approvedBy: string | null; ado: PlanCaseEntry['ado'] }>;
    notIncluded: Array<{ localCaseId: string; state: string; reason: string }>;
    environments: ExecEnvironment[]; browserChannel: string;
  };
  browser: {
    channel: string; label: string; mandatory: boolean; installedVersion: string | null;
    environments: Record<string, { configured: boolean; applications: Array<{ id: string; label: string }>; error: string | null; liveValidated: boolean }>;
  };
  executions: Array<{ executionId: string; createdAt: string | null; createdBy: string | null; revision: number | null; environment: string | null; cases: number; activeApprovals: number }>;
  executionEngine: string;
}

// ---------------------------------------------------------------- execution results (Milestone 4B.2, display only)

import type { Attempt, CaseResult, EvidenceItem, ExecutionResults, Outcome } from '../../src/gatekeeper/core/execution/results';
import type { Amendment } from '../../src/gatekeeper/core/execution/schema';
export type { Amendment, Attempt, CaseResult, EvidenceItem, ExecutionResults, Outcome };

export interface ExecResultsResponse {
  results: ExecutionResults;
  evidence: EvidenceItem[];
  amendments: Amendment[];
  readiness: {
    runnable: string[]; skipped: Array<{ localCaseId: string; outcome: Outcome; reason: string }>; blockers: string[];
    /** Confirmed-synthetic test data of the runnable cases that may receive a value for the next attempt. */
    suppliable?: Array<{ name: string; purpose: string; localCaseIds: string[] }>;
  };
}
/** Result of confirming one test data item as synthetic across the plan. */
export interface ConfirmDataResponse extends ExecutionView {
  confirmed: Array<{ localCaseId: string; entryRevision: number; dataProtection: string }>;
  skipped: Array<{ localCaseId: string; reason: string }>;
}
export const OUTCOME_ORDER: Outcome[] = ['Passed', 'Failed', 'Blocked', 'NotAutomatable', 'NotExecuted'];

// ---------------------------------------------------------------- result publication (Milestone 4B.4, display only)

export type ResultPreviewStatus = 'would-update' | 'already-matching' | 'already-published' | 'skipped' | 'blocked' | 'conflict';
export type ResultRecordStatus = 'published-verified' | 'already-matching' | 'already-published' | 'skipped' | 'blocked' | 'conflict-skipped' | 'failed' | 'unverified' | 'not-attempted' | 'pending';
export interface ResultPreviewItem {
  localCaseId: string; title: string; executionOutcome: Outcome; status: ResultPreviewStatus;
  adoTestCaseId: number | null; suiteId: number | null; suitePath: string | null; testPointId: number | null; configurationId: number | null;
  currentOutcome: string | null; proposedOutcome: 'passed' | 'failed' | null; reason: string | null;
  prior: { executionId: string; attemptId: string; publicationId: string; status: ResultRecordStatus } | null;
}
export interface ResultPreview {
  schemaVersion: string; project: string; storyId: number; generationRunId: string; executionId: string; attemptId: string;
  attemptStatus: string; attemptEndedAt: string | null; sourceResultSha256: string;
  destination: { organization: string; project: string; planId: number; planName: string };
  live: boolean; items: ResultPreviewItem[];
  counts: { passed: number; failed: number; skipped: number; eligible: number; wouldUpdate: number; alreadyMatching: number; alreadyPublished: number; blocked: number; conflicts: number };
}
export interface ResultRecordItem {
  operationKey: string | null; localCaseId: string; executionOutcome: string; adoTestCaseId: number | null; suiteId: number | null; testPointId: number | null; configurationId: number | null;
  previousOutcome: string | null; proposedOutcome: 'passed' | 'failed' | null; observedOutcome: string | null; testRunId: number | null; testResultId: number | null;
  status: ResultRecordStatus; reason: string | null; error: string | null;
}
export interface ResultPublicationRecord {
  publicationId: string; attemptId: string; attemptEndedAt: string; sourceResultSha256: string; previewSha256: string; actor: string;
  startedAt: string; endedAt: string | null; destination: ResultPreview['destination']; overrideNewer: boolean; status: 'in-progress' | 'complete' | 'partial' | 'failed'; items: ResultRecordItem[];
}
export interface ResultPublicationStatus {
  preview: ResultPreview; records: ResultPublicationRecord[]; publishable: boolean; reason: string | null;
  writesEnabled: boolean; adoAvailable: boolean; actorAuthorized: boolean;
}

// ---------------------------------------------------------------- supplementary resources (Milestone R.8B-B1, display only; R.8B-B2 adds ADO suites, R.8B-B3 external documents)

export type ResourceStage = 'analysis' | 'generation' | 'review' | 'execution-planning';
export type ResourceType = 'manual-instruction' | 'project-knowledge' | 'ado-suite' | 'external-document';
/** Recorded provenance of an existing-suite resource (configured plan only). */
export interface SuiteSourceView { provider: 'azure-devops'; organization: string; project: string; planId: number; planName: string; suiteId: number; suiteName: string; suitePath: string; suiteType: string }
/** R.8B-B3: recorded provenance of an imported document (an uploaded file or one Azure DevOps Wiki page). */
export type DocumentSourceView =
  | { kind: 'upload'; fileName: string; fileSha256: string; bytes: number; importedAt: string }
  | { kind: 'ado-wiki'; provider: 'azure-devops'; organization: string; project: string; wikiId: string; wikiName: string; pageId: number; pagePath: string; version: string | null; retrievedAt: string };
export type DocumentFormat = 'txt' | 'markdown' | 'pdf' | 'docx' | 'xlsx';
export interface DocumentInfoView { format: DocumentFormat; name: string; reader: string }
export interface SuiteCaseSummary { testCaseId: number; revision: number; title: string; state: string | null; steps: number; notes: string[] }
export interface ResourceContentView {
  type: ResourceType; text?: string; path?: string; sha256?: string; bytes?: number;
  source?: SuiteSourceView; retrievedAt?: string; chars?: number; cases?: SuiteCaseSummary[];
  document?: DocumentInfoView; documentSource?: DocumentSourceView; notes?: string[];
}
export interface ResourceItem {
  resourceId: string; type: ResourceType; currentRevision: number; title: string; stages: ResourceStage[]; contentSha256: string;
  status: 'draft' | 'accepted' | 'rejected' | 'retired'; selected: boolean;
  review: { decision: 'accepted' | 'rejected'; by: string; at: string; note: string | null; binding: { revision: number; contentSha256: string; stages: ResourceStage[] } } | null;
  retired: { by: string; at: string; reason: string } | null;
  createdBy: string; createdAt: string; updatedBy: string; updatedAt: string;
  content: ResourceContentView | null; integrity: string | null; basedOnRevision: number | null;
  effective: boolean; notEffectiveReason: string | null; selfReviewed: boolean;
}
export interface ResourcesView {
  storyId: number; project: string; revision: number; updatedAt: string | null;
  resources: ResourceItem[];
  stageTotals: Record<ResourceStage, { selected: number; chars: number }>;
  types: string[]; plannedTypes: Array<{ type: string; label: string; milestone: string }>; stages: ResourceStage[];
  limits: { maxResources: number; maxTitleChars: number; maxInstructionChars: number; maxSelectedPerStage: number; maxStageChars: number; maxNoteChars: number; minReasonChars: number };
  suiteLimits?: { maxDescribedCases: number; maxCasesPerResource: number; maxCaseChars: number; maxResourceChars: number };
  documentLimits?: { maxUploadBytes: number; maxResourceChars: number; maxPdfPages: number; maxCells: number };
  /** Which document sources this Workspace can use; an unavailable one is shown with its reason and never offered. */
  documentSources?: DocumentSourceAvailabilityView[];
  builtInKnowledge: Array<{ path: string; bytes: number; sha256: string; stages: ResourceStage[] }>;
  availableKnowledge: Array<{ path: string; bytes: number; sha256: string; builtInStages: ResourceStage[] }>;
  allowTicketValues: boolean;
}
export interface DocumentSourceAvailabilityView { source: 'upload' | 'ado-wiki' | 'sharepoint' | 'onedrive'; label: string; available: boolean; reason: string | null }
export interface FrozenResource {
  resourceId: string; revision: number; type: string; title: string; stages: ResourceStage[]; contentSha256: string; chars: number;
  source: { kind: 'manual-instruction'; author: string } | { kind: 'project-knowledge'; path: string; sha256: string; bytes: number }
    | { kind: 'ado-suite'; organization: string; project: string; planId: number; suiteId: number; suitePath: string; retrievedAt: string; cases: Array<{ testCaseId: number; revision: number }> }
    | { kind: 'external-document'; format: DocumentFormat; name: string; reader: string; source: DocumentSourceView };
  acceptedBy: string; acceptedAt: string; text: string;
}
export interface RunResourcesView {
  recorded: boolean; problem: string | null;
  snapshot: { createdAt: string; collectionRevision: number | null; stagesRun: ResourceStage[]; digest: string; resources: FrozenResource[]; excluded: Array<{ resourceId: string; revision: number; reason: string }> } | null;
  planning: { inherited: FrozenResource[]; additional: FrozenResource[]; excluded: Array<{ resourceId: string; revision: number; reason: string }>; digest: string | null } | null;
  planningProblem: string | null;
}
export const resourcesUrl = (storyId: number) => `/api/stories/${storyId}/resources`;
export interface SuiteDiscoveryView {
  source: SuiteSourceView; members: number; described: number; incomplete: string | null;
  cases: Array<{ testCaseId: number; revision: number | null; title: string | null; titleWithheld: string | null; state: string | null; eligible: boolean; reason: string | null }>;
}
export interface SuiteProblemView { testCaseId: number | null; kind: 'incomplete' | 'data' | 'limit' | 'invalid'; message: string }
export interface SuitePreviewView {
  storable: boolean; problems: SuiteProblemView[]; source: SuiteSourceView; retrievedAt: string; retrievalSha256: string | null;
  cases: Array<{ testCaseId: number; revision: number | null; title: string | null; state: string | null; steps: number; notes: string[]; complete: boolean; text: string | null; chars: number }>;
  text: string | null; chars: number;
}
/** R.8B-B3: the exact content that would be stored (text is null when withheld by a content check). */
export interface DocumentPreviewView {
  storable: boolean; problems: Array<{ kind: 'data' | 'limit'; message: string }>; document: DocumentInfoView; source: DocumentSourceView;
  notes: string[]; text: string | null; chars: number; previewSha256: string | null;
}
/** Fixed attribution shown with every external document resource. */
export const DOCUMENT_ATTRIBUTION = 'Imported from an external document as supplementary context. Not verified as authoritative requirements or as coverage of this story.';
/** Fixed attribution shown with every existing-suite resource. */
export const SUITE_ATTRIBUTION = 'Retrieved from an existing Azure DevOps test suite as supplementary context. Not independently verified as coverage of this story.';

// ---------------------------------------------------------------- Milestone 5: QA report (PDF)

export interface ReportSummary {
  reportId: string; file: string; generatedAt: string; executionId: string | null; attemptId: string | null;
  sha256: string; bytes: number; pages: number | null; sections: Array<{ section: string; state: string }>;
  valid: boolean; issue: string | null;
}
export interface ReportsResponse { reports: ReportSummary[] }
export interface ReportGenerated { report: ReportSummary; limitations: string[] }
