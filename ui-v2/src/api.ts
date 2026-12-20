/**
 * Same-origin API client of the V2 frontend. The session cookie is HttpOnly (never visible here); state-changing requests carry
 * the CSRF token from /api/session, and every request names the project the page was opened for. No credentials of any kind
 * are handled in the browser. This file follows the pattern of the V1 client; it does not import it.
 */

export class ApiError extends Error {
  constructor(readonly status: number, message: string, readonly code: string | null) { super(message); }
}

let csrf: { header: string; token: string } | null = null;
let activeProjectId: string | null = null;
let activeAdoProject: string | null = null;
let activePublishProject: string | null = null;
/**
 * The selection revision (P.2): it changes every time this tab selects a Gatekeeper project, also when it selects the same project again
 * (SM1 → Sandbox → SM1). A request remembers the revision it started under; an answer that arrives after the selection changed is dropped (its
 * promise never settles), so no late answer of an earlier selection can change what the current selection shows.
 */
let selection = 0;

export function setActiveProjectId(projectId: string | null): void { activeProjectId = projectId; }
/**
 * Selects the Gatekeeper project of this tab: every later request names it, every request still under way is dropped when it answers, and
 * the story's Azure DevOps project and the publication destination of the previous project are forgotten. Other tabs are not affected.
 */
export function selectProject(projectId: string | null): void {
  activeProjectId = projectId;
  activeAdoProject = null;
  activePublishProject = null;
  selection += 1;
}
/**
 * A URL the browser opens itself (a download, an image, a CSV export) cannot carry the project header, so it names the selected project as
 * `?project=`; the server routes such a GET to that project.
 */
export function linkUrl(url: string): string {
  return activeProjectId ? `${url}${url.includes('?') ? '&' : '?'}project=${encodeURIComponent(activeProjectId)}` : url;
}
const dropped = <T,>(): Promise<T> => new Promise<T>(() => { /* an answer for an earlier selection: never settles */ });
/** The Azure DevOps project of the story that is open (several can be configured; the server checks it). */
export function setActiveAdoProject(project: string | null): void { activeAdoProject = project; }

/**
 * The Azure DevOps project chosen in Publish as the publication destination. It is sent only on publishing-related requests, as
 * `x-gatekeeper-publish-project`. The server does not read this header yet (Stage 2 of the Publish change): the story's own project
 * is still decided by `x-gatekeeper-ado-project` and the story's stored runs.
 */
export function setActivePublishProject(project: string | null): void { activePublishProject = project; }
const PUBLISH_URL = /\/(?:ado-target|publications)(?:[/?]|$)|\/workspace\/destination(?:\?|$)/;

async function session(): Promise<{ header: string; token: string }> {
  if (csrf) return csrf;
  const s = await request<{ csrfToken: string; csrfHeader: string }>('GET', '/api/session');
  csrf = { header: s.csrfHeader, token: s.csrfToken };
  return csrf;
}

/**
 * Per-request source project. Left out, a request carries the project of the open story (`x-gatekeeper-ado-project`). A string names the
 * story's own project for this request only (reading a story other than the open one); `null` sends none, so the server settles the
 * project from the story's stored runs. Nothing here changes the open story's project.
 * `workspace`: a Workspace-wide request (the project list, the remembered project, the job activity): it names no project and is never
 * dropped when the selection changes.
 */
export interface RequestOptions { adoProject?: string | null; workspace?: boolean }

export async function request<T>(method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, body?: unknown, opts: RequestOptions = {}): Promise<T> {
  const started = selection;
  const stale = () => !opts.workspace && started !== selection;
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (activeProjectId && !opts.workspace) headers['x-gatekeeper-project'] = activeProjectId;
  const sourceProject = opts.workspace ? null : opts.adoProject === undefined ? activeAdoProject : opts.adoProject;
  if (sourceProject) headers['x-gatekeeper-ado-project'] = sourceProject;
  if (activePublishProject && !opts.workspace && PUBLISH_URL.test(url)) headers['x-gatekeeper-publish-project'] = activePublishProject;
  if (method !== 'GET') {
    const c = await session();
    headers[c.header] = c.token;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
  }
  let res: Response;
  let text: string;
  try {
    res = await fetch(url, { method, headers, credentials: 'same-origin', body: body === undefined ? undefined : JSON.stringify(body) });
    text = await res.text();
  } catch (error) {
    if (stale()) return dropped<T>();
    throw error;
  }
  if (stale()) return dropped<T>();
  let data: unknown = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  if (!res.ok) {
    const d = (data ?? {}) as { error?: string; code?: string };
    throw new ApiError(res.status, d.error ?? `Request failed (${res.status}).`, d.code ?? null);
  }
  return data as T;
}

export const get = <T,>(url: string) => request<T>('GET', url);
/** A read whose answer is text, not JSON (a rendered Gherkin file). Same headers and same-origin cookie as every other read. */
export async function getText(url: string): Promise<string> {
  const started = selection;
  const headers: Record<string, string> = { Accept: 'text/plain' };
  if (activeProjectId) headers['x-gatekeeper-project'] = activeProjectId;
  if (activeAdoProject) headers['x-gatekeeper-ado-project'] = activeAdoProject;
  let res: Response;
  let text: string;
  try {
    res = await fetch(url, { method: 'GET', headers, credentials: 'same-origin' });
    text = await res.text();
  } catch (error) {
    if (started !== selection) return dropped<string>();
    throw error;
  }
  if (started !== selection) return dropped<string>();
  if (!res.ok) {
    let d: { error?: string; code?: string } = {};
    try { d = JSON.parse(text) as typeof d; } catch { d = {}; }
    throw new ApiError(res.status, d.error ?? `Request failed (${res.status}).`, d.code ?? null);
  }
  return text;
}
/** A read for one story that is not necessarily the open one: it names that story's project (or none) instead of the open story's. */
export const getFor = <T,>(url: string, adoProject: string | null) => request<T>('GET', url, undefined, { adoProject });
export const post = <T,>(url: string, body: unknown = {}) => request<T>('POST', url, body);
export const put = <T,>(url: string, body: unknown) => request<T>('PUT', url, body);
export const del = <T,>(url: string) => request<T>('DELETE', url);
/** Workspace-wide reads and writes (P.2): no project header, never dropped when the selection changes. */
export const getWorkspace = <T,>(url: string) => request<T>('GET', url, undefined, { workspace: true });
export const putWorkspace = <T,>(url: string, body: unknown) => request<T>('PUT', url, body, { workspace: true });

/** The Gatekeeper products this Workspace serves (the header's product selector). An unavailable product says why. */
export interface WorkspaceProjects {
  startupProject: string; rememberedProject: string | null;
  projects: Array<{ id: string; displayName: string; available: boolean; problem: string | null; executionReady?: boolean }>;
}
/** The shared job queue's activity, Workspace-wide: which project's job of which kind is running or waiting (nothing else). */
export interface WorkspaceActivity { jobs: Array<{ projectId: string; projectName: string; kind: string; state: 'queued' | 'running' }> }

// ---------------------------------------------------------------- response shapes (display only)

export interface Settings {
  project?: {
    id: string; displayName: string; environments: Array<{ id: string; displayName: string; selectable: boolean; available: boolean; liveValidated?: boolean; restriction?: string }>;
    /** P.3: what the product still lacks (names only) and where its Azure DevOps settings come from. */
    onboarding?: { executionReady: boolean; items: string[] };
    adoConfiguration?: { source: 'shared' | 'product'; settings: string[] };
  };
  ado: { organization: string; project: string; patConfigured: boolean; writesEnabled: boolean } | null;
  adoError: string | null;
  adoWarnings?: string[];
  adoProjects?: Array<{ project: string }>;
  storyScope?: { organization: string | null; project: string | null };
  multiProject?: boolean;
  actor: string;
  actorAuthorized: boolean;
  authorizedReviewers?: string[];
  models?: { analysis: string | null; publication: string | null };
  integrations?: Record<string, string>;
  writeControls?: string;
  configuration?: { settings: Array<{ name: string; status: string; source: string }>; conflicts: string[]; unrecognized: string[] };
  largeContext?: LargeContextState;
  budget?: BudgetState;
}

/** Large-context mode: whole reference documents for analysis, design and review, and a larger execution budget (Workspace-wide). */
export interface LargeContextState { enabled: boolean; source: 'workspace' | 'configuration'; updatedBy: string | null; updatedAt: string | null; problem: string | null }
/** Unlock budget: while on, Claude sessions run without their budget caps (Workspace-wide). `caps` are the configured caps in USD. */
export interface BudgetState { unlocked: boolean; updatedBy: string | null; updatedAt: string | null; problem: string | null; caps: Array<{ label: string; usd: number | null; note?: string }> }

export interface LibraryEntry {
  entryId: string; type: 'link' | 'instruction' | 'document' | 'suite'; title: string; status: 'pending' | 'accepted' | 'rejected' | 'retired';
  stages: string[]; currentRevision: number; entryHash: string; submittedBy: string; submittedAt: string; reviewedBy: string | null; reviewedAt: string | null;
  integrity: { ok: boolean; problems: string[] }; effective: boolean; warnings: string[]; detail: Detail | null;
  retired: { by: string; at: string; reason: string } | null;
}
export interface Detail { link?: { key: string; url: string }; instruction?: { body: string }; document?: { fileName: string; format: string; bytes: number }; suite?: { planName: string; suiteName: string; suitePath: string; caseIds: number[] } }
export interface LibraryView {
  project: string; folder: string; revision: number; entries: LibraryEntry[]; counts: { active: number; retired: number };
  unregistered: { links: string[]; instructions: string[]; suites: string[]; documents: string[] };
  fileProblems: string[]; limits: { minReasonChars: number };
}
export interface RunOnlyRow {
  id: string; name: string; type: string; revision: number; status: 'pending' | 'accepted' | 'rejected' | 'retired'; submittedBy: string; submittedAt: string;
  reviewedBy: string | null; reviewedAt: string | null; integrity: 'ok' | 'missing' | 'changed'; detail: Record<string, unknown>; warnings: string[];
}
export interface RunOnlyView { storyId: number; notice: string; resources: RunOnlyRow[] }
/** Read-only previews of the V2 story resource types (nothing is stored by a preview; saving must match its hash). */
export interface WikiPreview { storable: boolean; problems: Array<{ kind: string; message: string }>; document: { name: string; format: string }; source: { wikiName?: string; pagePath?: string; pageId?: number; version?: string | null }; notes: string[]; text: string | null; chars: number; previewSha256: string | null }
export interface SuiteSourceView { planId: number; planName: string; suiteId: number; suiteName: string; suitePath: string; suiteType: string }
export interface SuiteDiscovery { source: SuiteSourceView; members: number; described: number; incomplete: string | null; cases: Array<{ testCaseId: number; revision: number | null; title: string | null; titleWithheld: string | null; state: string | null; eligible: boolean; reason: string | null }> }
export interface SuitePreview { storable: boolean; problems: Array<{ testCaseId: number | null; kind: string; message: string }>; source: SuiteSourceView; retrievalSha256: string | null; cases: Array<{ testCaseId: number; revision: number | null; title: string | null; steps: number; notes: string[]; complete: boolean; text: string | null }>; chars: number }
export interface ExecEvidence { evidenceId: string; attemptId: string; localCaseId: string; actionId: string | null; type: string; note: string; at: string }
export interface FailureObservation { assertionId: string; expected: string; actual: string; reproduction: string[]; errors: string[]; limitations: string[]; evidenceIds: string[]; note: string }
export interface CaseOutcome {
  localCaseId: string; title?: string; outcome: string; reasons?: string[]; summary?: string; reason?: string; errors?: string[]; limitations?: string[];
  steps?: Array<{ actionId: string; description: string; status: string; note: string; evidenceIds: string[] }>;
  assertions?: Array<{ assertionId: string; description?: string; status: string; actual?: string; expected?: string; note?: string; evidenceIds?: string[] }>;
  failure?: FailureObservation | null; evidenceIds?: string[]; startedAt?: string | null; endedAt?: string | null;
}
export interface DocPreview { storable: boolean; problems: Array<{ message: string }>; previewSha256: string | null; chars: number; notes?: string[] }
export interface FrozenEntry { resourceId: string; revision: number; type: string; title: string; stages: string[]; chars: number; acceptedBy: string }
export interface RunResources { recorded: boolean; problem: string | null; snapshot: { createdAt: string; resources: FrozenEntry[]; excluded: Array<{ resourceId: string; revision: number; reason: string }>; stagesRun: string[] } | null }
export interface JobLog { at: string; level: 'info' | 'warn' | 'error'; message: string }
export interface Job { jobId: string; kind: string; storyId: number; runId: string | null; state: 'queued' | 'running' | 'completed' | 'incomplete' | 'failed' | 'cancelled'; stage: string; createdAt: string; elapsedMs: number; error: string | null; result: Record<string, any> | null; logs?: JobLog[]; logCount?: number; cancelMode?: string; session?: { label?: string } | null }
export interface RunSummary { runId: string; status: string | null; hasDesign: boolean; testCases: number; startedAt: string | null; reviewStatus?: string | null; hasWorkspace?: boolean }
export interface ResourcePlanEntry { resourceId: string; revision: number; type: string; title: string; review: { by: string } }
export interface PlanView { plan: { executionId: string; environment: string; resourceContext?: { digest: string; inherited: { resources: ResourcePlanEntry[] } | null; additional: { resources: ResourcePlanEntry[]; excluded: Array<{ resourceId: string; revision: number; reason: string }> } | null } } }
export interface ExecutionRow { executionId: string; createdAt: string | null; environment: string | null; cases: number }

// ---------------------------------------------------------------- the review and execution workflow (display shapes)
// ---------------------------------------------------------------- Execute: Create Execution Story
export interface ExecutionStoryList { storyId: number; runId: string; approvedCases: number; stories: Array<{ executionId: string; status: 'complete' | 'needs-data' | 'invalid' }> }
export interface StoryDataItem { name: string; description: string; test_case_ids: string[]; kind: 'identifier' | 'credential'; status: 'supplied' | 'missing' | 'withheld'; value: string | null }
export interface StoryFeature {
  file: string; name: string; description: string | null;
  scenarios: Array<{ case_id: string; title: string; status: 'covered' | 'unresolved'; reason: string | null; then: Array<{ text: string; expected_result_ids: string[] }> }>;
}
/** The backend's per-feature test-data mapping (a download). A supplied value is shown only as supplied; this page never displays one. */
export interface FeatureTestData {
  feature: { file: string; name: string };
  scenarios: Array<{ scenario: string; testCaseId: string; adoTestCaseId: number | null; expectedResultIds: string[]; scenarioStatus: 'covered' | 'unresolved'; ready: boolean; unavailable: string[]; data: Array<{ name: string; kind: 'identifier' | 'credential'; status: 'supplied' | 'missing' | 'withheld' }> }>;
}
export const featureUrls = (storiesUrl: string, executionId: string, file: string) => ({
  feature: `${storiesUrl}/${executionId}/features/${file}.feature`,
  data: `${storiesUrl}/${executionId}/features/test-data/${file}.json`,
  zip: `${storiesUrl}/${executionId}/features.zip`,
});
export interface ExecutionStoryView {
  executionId: string; status: 'complete' | 'needs-data'; createdAt: string | null;
  tokens_used: { input_tokens: number | null; output_tokens: number | null; thinking_tokens: number | null; cache_creation_input_tokens: number | null; cache_read_input_tokens: number | null } | null;
  time_taken: number;
  execution_story: { environment: string; title: string; summary: string; instructions: Array<{ order: number; instruction: string; expected_result: string; test_case_ids: string[]; requirement_ids: string[]; data_refs: string[] }> };
  test_cases_covered: Array<{ test_case_id: string; title: string; requirement_ids: string[]; instruction_orders: number[] }>;
  test_data_required: StoryDataItem[];
  /** Gherkin features of the story (structure only; the text and the data mapping are rendered by the backend on request). Absent for older stories. */
  features?: StoryFeature[];
  clarifications?: { context: { items: Array<{ gapId: string }> } | null; status: StoryClarificationStatus };
  /** Whether the project knowledge files are still the ones the story was made with. */
  knowledge?: { stale: boolean; changed: string[]; reason: string | null };
}

/** Execute: the lines of `execution.log` (latest run of the story) from a line number; `next` is where the next poll continues. */
export interface StoryRunLog { lines: string[]; next: number; running: boolean; exists: boolean; reports: { html: boolean; pdf: boolean } }

/** Execute (V2 Save Plan): the Playwright plan state of one saved execution story. Everything shown comes from the backend; nothing is derived here. */
export interface PlaywrightPlanView {
  status: string; revision: number; planSaved: boolean; planSha256: string | null; planSavedAt: string | null; planMarkdown: string | null; testsGenerated: boolean; stale: boolean;
  busy: { operation: string; startedAt: string } | null;
  recovery: { state: 'none' | 'will-recover' | 'blocked'; reason: string | null };
  canSavePlan: boolean; planVerified: boolean;
  /** The backend's confirmation that generation and execution are available. Execute is enabled only from this. */
  executeReady: boolean; executeNote: string | null;
  lastError: { stage: string; message: string; at: string } | null; problems: string[];
  /** The person's own instructions the current plan was made with, exactly as typed (or null). */
  instructions: string | null;
  /** Read back from the saved plan by the backend; absent or null when no plan text is shown. */
  planCounts?: { cases: number; planned: number; skipped: number } | null;
}
export const playwrightPlanUrl = (storiesUrl: string, executionId: string) => `${storiesUrl}/${executionId}/playwright`;
export const getPlaywrightPlan = (storiesUrl: string, executionId: string) => get<PlaywrightPlanView>(playwrightPlanUrl(storiesUrl, executionId));
export const savePlaywrightPlanText = (storiesUrl: string, executionId: string, markdown: string, expectedRevision: number) => put<{ revision: number }>(`${playwrightPlanUrl(storiesUrl, executionId)}/plan`, { markdown, expectedRevision });
export const startPlaywrightPlan = (storiesUrl: string, executionId: string, instructions = '') => post<Job>(`${playwrightPlanUrl(storiesUrl, executionId)}/plan`, { instructions });

/** Execute (V2): the backend's case outcomes of the stored results and the state of the report. Nothing here is derived in the browser. */
export interface PlaywrightCaseOutcome { caseId: string; adoTestCaseId: string; title: string; outcome: 'Passed' | 'Failed' | 'Blocked' | 'Not Verified'; reasons: string[]; expectedResults: { passed: number; failed: number; notVerified: number } }
export interface PlaywrightReportStatus { state: 'none' | 'fresh' | 'stale' | 'invalid'; reason: string | null; resultsSha256: string | null }
export interface PlaywrightResultsView {
  available: boolean; problem: string | null; forCurrentPlan: boolean;
  run: { status: 'completed' | 'cancelled'; environment: string; startedAt: string; endedAt: string; durationMs: number; partial: boolean; partialReasons: string[] } | null;
  counts: { cases: Record<'Passed' | 'Failed' | 'Blocked' | 'Not Verified', number>; expectedResults: { passed: number; failed: number; notVerified: number } } | null;
  cases: PlaywrightCaseOutcome[]; casesWithoutTests: Array<{ caseId: string; title: string; reason?: string | null }>;
  requests: { note: string; observed: number; referencingSuppliedData: number; notReferencing: number } | null;
  report: PlaywrightReportStatus;
  /** The run executing now (kept in memory by the backend): the latest run, while it is going. */
  live?: { startedAt: string; total: number; finished: Array<{ caseId: string; title: string; status: 'passed' | 'failed' | 'blocked' | 'notRun' }> } | null;
  /** The latest run failed after (or without) saved results: what the backend recorded. */
  lastFailure?: { stage: string; message: string; at: string } | null;
}
/** One typed name starts generation (valid tests are reused), the run and the report as one job. Nothing else is sent. */
export const startPlaywrightExecute = (storiesUrl: string, executionId: string, typedName: string) => post<Job>(`${playwrightPlanUrl(storiesUrl, executionId)}/execute`, { typedName });
export interface HealStatusView { enabled: boolean; visible: boolean; available: boolean; reason: string | null; failed: Array<{ caseId: string; title: string; file: string }> }
export const getPlaywrightHeal = (storiesUrl: string, executionId: string) => get<HealStatusView>(`${playwrightPlanUrl(storiesUrl, executionId)}/heal`);
export const startPlaywrightHeal = (storiesUrl: string, executionId: string, typedName: string) => post<Job>(`${playwrightPlanUrl(storiesUrl, executionId)}/heal`, { typedName });
export const getPlaywrightResults = (storiesUrl: string, executionId: string) => get<PlaywrightResultsView>(`${playwrightPlanUrl(storiesUrl, executionId)}/results`);
/** Makes the report again from the stored results. Starts no test. */
export const generatePlaywrightReport = (storiesUrl: string, executionId: string) => post<PlaywrightReportStatus>(`${playwrightPlanUrl(storiesUrl, executionId)}/report`, {});
export const playwrightReportUrl = (storiesUrl: string, executionId: string, kind: 'html' | 'pdf') => `${storiesUrl}/${executionId}/playwright-report.${kind}`;

export const runUrl = (storyId: number, runId: string) => `/api/stories/${storyId}/runs/${encodeURIComponent(runId)}`;
export interface Step { action: string; expectedResult: string }
export interface TestCase {
  localCaseId: string; title: string; objective: string; product: string; functionalArea: string | null; priority: number; category: string;
  preconditions: string[]; testData: Array<{ name: string; description?: string; value?: string }>; steps: Step[]; requirementIds: string[]; scenarioIds: string[];
  executionFeasibility: string; feasibilityNotes: string; blockers: string[]; disposition: string; existingTestCaseIds: number[]; dispositionRationale: string; assumptionDependencies: string[]; status: string;
  [k: string]: unknown;
}
export type CaseState = 'Draft' | 'NeedsReview' | 'ReadyForApproval' | 'Approved' | 'Excluded' | 'Published' | 'PublicationFailed';
export interface WorkingCase {
  localCaseId: string; origin: string; case: TestCase; revision: number; contentHash: string; state: CaseState;
  approval: { by: string; at: string } | null; exclusion: { reason: string; by: string; at: string } | null;
  publication: { publicationId: string; adoTestCaseId: number | null; status: string } | null;
}
export interface Finding { findingId: string; severity: 'major' | 'minor' | 'info'; kind: string; testCaseIds: string[]; global: boolean; description: string; correction: string | null; resolution: { kind: string; rationale: string; by: string } | null }
export interface ValidationIssue { severity: 'error' | 'warning'; path: string; message: string }
export interface WorkspaceView {
  workspace: { storyId: number; runId: string; revision: number; cases: WorkingCase[]; findings: Finding[]; source: { reviewStatus: string }; publicationDestination: Record<string, unknown> | null };
  evaluation: { caseIssues: Record<string, ValidationIssue[]>; globalIssues: ValidationIssue[]; readiness: Record<string, { ready: boolean; reasons: string[] }>; blockingGlobal: string[]; counts: Record<string, number> };
  coverage: Array<{ targetId: string; kind: string; text: string; classification: string | null; claimedStatus: string | null; approvedCaseIds: string[]; generatedCaseIds: string[]; missing: boolean }>;
  blocking: Record<string, string[]>; globalBlocking: string[];
}
export interface Overview {
  run: { runId: string; status: string | null; testCases: number; startedAt: string | null; hasWorkspace: boolean };
  story: { id: number; title: string | null; type: string | null; state: string | null; product: string | null; functionalArea: string | null; sourceUrl: string | null } | null;
  readiness: { headline: string; attention: string[]; coverage: { claims: Record<string, number> } };
  counts: { cases: number; approvals: number; published: number; publicationFailed: number };
}
/** The recorded requirement traceability (display shape). `reviewAvailable` is false when the run's independent review is missing or invalid. */
export type CoverageClass = 'full' | 'partial' | 'uncovered' | 'review';
export interface Trace {
  source?: 'stored' | 'computed'; notes?: string[];
  record: {
    reviewAvailable: boolean;
    summary: { targetsTotal: number; inDenominator: number; outOfScopeExcluded?: number; counts: Record<CoverageClass, number>; percent: { full: number | null; fullOrPartial: number | null; uncovered: number | null; needsReview?: number | null } };
    targets: Array<{ targetId: string; kind: string; inDenominator?: boolean; coverageClass: CoverageClass; claimedStatus?: string | null; reviewStatus?: string | null; reasons: string[]; cases: Array<{ localCaseId: string }> }>;
    gaps: { uncoveredTargetIds: string[]; needsReviewTargetIds: string[]; orphanCaseIds: string[] };
  };
}
export interface AdoTargetContent { organization: string; project: string; planId: number; planName: string; suiteId: number; suitePath: string }
export interface AdoTargetSelection { revision: number; contentSha256: string; content: AdoTargetContent }
export interface AdoTargetView { selection: AdoTargetSelection | null; locked: boolean; lockedReason: string | null; adoAvailable: boolean; writesEnabled: boolean }
/** The plan's suites in hierarchy order, for display and for choosing a parent (display only; the lookup decides). */
export interface SuiteTree { suites: Array<{ id: number; name: string; parentId: number | null; suiteType: string | null; depth: number; canBeParent: boolean }>; total: number; truncated: boolean }
export interface AdoTargetPreview { organization: string; project: string; planId: number; planName: string; planState: string | null; suite: { id: number; name: string; path: string; isRoot: boolean }; tree?: SuiteTree; previewSha256: string; unchanged: boolean; locked: boolean; lockedReason: string | null; warnings: string[] }
export interface PubPlan {
  publicationId: string; storyId: number;
  destination: { planName: string; planId?: number; parentSuite: { id: number; path: string } | null; suite: { id: number; path: string } | null; proposedSuite: { name: string; parentPath: string } | null; blockers?: string[] };
  cases: Array<{ localCaseId: string; title: string; action: string; adoTestCaseIds: number[]; relationship: { status: string; rel: string | null }; suiteAssignment: string; notes: string[]; extend: { adoTestCaseId: number } | null; create?: { input: { fields?: Array<{ name: string; value: string | number }> } } | null; assumptionsSha256?: string }>;
  blockers: Array<{ code: string; message: string; localCaseId: string | null }>; warnings: string[];
  /** Set by the simplified (V2) policy: its decisions and the destination project's mandatory fields (see core/publish/policy.ts). */
  policy?: 'simplified';
  decisions?: { crossProjectLink?: { required: boolean; confirmed: boolean } };
  mandatoryFields?: Array<{ referenceName: string; name: string; allowedValues: string[]; cases: string[]; value: string | null }>;
  writes: { suiteCreation: boolean; createWorkItems: number; extendWorkItems: number; links: number; suiteAssignments: number };
  excluded: Array<{ localCaseId: string; reason: string }>; notIncluded: Array<{ localCaseId: string; state?: string; reason: string }>;
}
export interface PubDetail { plan: PubPlan; planSha256: string; approval: { approvedBy: string; approvedAt: string; planSha256: string; approvedExtendIds: number[]; approvedReuseLinkIds: number[]; approvedSuiteCreation: boolean } | null; results: { status: string; cancelled: boolean; errors: string[]; suite: { id: number | null; path: string | null; created: boolean }; cases: Array<{ localCaseId: string; outcome: string; adoTestCaseIds: number[]; verification: string; messages: string[] }> } | null }
export interface PubSummary { publicationId: string; createdAt: string | null; generationRunId: string | null; status: string; valid: boolean; cases: number; approved: boolean }
export interface PlanAction { actionId: string; description: string; kind: string; persistentWrite: boolean; sideEffects: string[]; deniedByDefault?: boolean; needsAssessment?: boolean }
export interface PlanEntry { localCaseId: string; title?: string; application: string; functionalArea: string; risk: string; feasibility: string; excluded: boolean; actions: PlanAction[]; assertions: unknown[]; requiredData: Array<{ name: string; purpose: string; source: string; dataProtection?: string }>; blockers: string[]; limitations: string[]; revision: number }
export interface ExecCase { status: string; reasons: string[]; blockers: string[]; eligibleForReadOnlyApproval: boolean; explicitPending: string[]; actions: Record<string, { status: string; reasons: string[]; requiresExplicitApproval: boolean; deniedByDefault: boolean }> }
export interface ExecutionView {
  plan: { executionId: string; revision: number; environment: string; cases: PlanEntry[]; notes: string[]; resourceContext?: { digest: string } };
  evaluation: { cases: Record<string, ExecCase>; counts: { total: number; approved: number; blocked: number; excluded: number; pending: number; invalidated: number; requiringWrites: number } };
  hashes: Record<string, { entryHash: string; actions: Record<string, string> }>;
}
export interface ExecList {
  context: { eligible: Array<{ localCaseId: string; title: string }>; notIncluded?: Array<{ localCaseId: string; state: string; reason: string }>; environments: Array<{ key: string; label: string; selectable: boolean; liveValidated: boolean }> };
  browser: { label: string; installedVersion: string | null };
  executions: Array<{ executionId: string; createdAt: string | null; environment: string | null; cases: number; activeApprovals: number }>;
}
export interface Attempt { attemptId: string; status: string; startedAt: string; endedAt?: string; environment: string; counts: Record<string, number>; cases: CaseOutcome[] }
export type RestorationState = 'not_required' | 'restored' | 'not_restorable' | 'restoration_failed' | 'restoration_unverified' | 'pending';
export interface LogRow {
  seq: number; at: string; attemptId: string; localCaseId: string; actionId: string | null; tool: string; actionType: string; status: string; page: string | null;
  target: { role: string | null; name: string | null } | null; reason: string | null; error: string | null; evidenceId: string | null;
  dataChange: { classified: string; observed: string }; before: { capture: string; evidenceId: string | null }; after: { capture: string; evidenceId: string | null };
  restoration: { applicable: boolean | null; status: RestorationState; reason: string | null };
}
export interface LogOutstanding { seq: number; attemptId: string; localCaseId: string; actionId: string | null; tool: string; operation: string; page: string | null; status: RestorationState; reason: string | null; beforeEvidenceId: string | null; afterEvidenceId: string | null }
export interface LogCaseCounts { localCaseId: string; actions: number; dataChanging: number; restored: number; notRestorable: number; restorationFailed: number; restorationUnverified: number; pending: number }
export interface ExecLogView { revision: number; updatedAt: string; entries: LogRow[]; cases: LogCaseCounts[]; outstanding: LogOutstanding[]; allRestoredVerified: boolean }
/** How one planned data item of a case relates to the test data saved in Review (a state and a reason, never a value). */
export interface ReviewDataRow { localCaseId: string; name: string; dataId: string | null; state: 'supplied' | 'overridden' | 'environment-search' | 'not-supplied' | 'blocked'; reason: string }
export interface ExecResults { log?: { view: ExecLogView | null; problem: string | null }; evidence?: ExecEvidence[]; results: { attempts: Attempt[] }; readiness: { runnable: string[]; skipped: Array<{ localCaseId: string; reason: string }>; blockers: string[]; reviewData?: ReviewDataRow[] | null } }
export interface ReportSummary { reportId: string; generatedAt: string; executionId: string | null; attemptId: string | null; pages: number | null; valid: boolean }
export interface StoryRow { storyId: number; runs: number; latest: RunSummary | null }

// ---------------------------------------------------------------- the Generate pipeline of a stored run (display shapes)
export type StageName = 'fetch' | 'plan' | 'library_analysis' | 'traceability' | 'test_generation';
export interface StageView { stage: StageName; status: 'pending' | 'running' | 'completed' | 'failed' | 'needs_input'; attempts: number; error: { code: string; message: string } | null }
export interface OpenQuestion { questionId: string; question: string; why: string; possiblyAnsweredBy: Array<{ resourceId: string; title: string }> }
export interface PipelineView {
  runId: string; storyId: number; status: 'pending' | 'running' | 'completed' | 'failed' | 'needs_input'; currentStage: StageName | null;
  stages: StageView[]; failure: { stage: StageName; code: string; message: string } | null; questions: OpenQuestion[]; canRetry: boolean;
  /** The earlier run whose Review answers this run uses (null: none). */
  clarificationsFrom?: string | null;
}
/** What a run's Review answers would give a new generation run: the count and the gaps (-1: they cannot be read). */
export interface ClarificationSummary { items: number; gapIds: string[] }
/** Whether the Review answers an execution story was made with still match Review (computed by the backend). */
export interface StoryClarificationStatus { items: number; gapIds: string[]; stale: boolean; changedGapIds: string[]; reason: string | null }
export interface PipelineRunRow { runId: string; runStatus?: string | null; status?: string | null }
export interface AnswerInput { questionId: string; answer: string }

// ---------------------------------------------------------------- Review: eligible stories and the Review view of a run (display shapes)
export interface ReviewRunEntry { runId: string; createdAt: string | null; finishedAt: string | null; adoProject: string | null; testCases: number; approvedCases: number | null; status: string | null }
export interface ReviewStoryEntry {
  storyId: number; title: string | null; runs: ReviewRunEntry[];
  latest: { runId: string; testCases: number; approvedCases: number | null; unresolvedGaps: number | null; finishedAt: string | null; status: string | null };
}
/** `unresolved` is the number of required test data items still without a value. */
export interface ReviewCounts { requiredData: number; suppliedData: number; unresolved: number; cases: number }
export interface ReviewSummary { storyId: number; runId: string; counts: ReviewCounts; problems: string[] }

// ---------------------------------------------------------------- Review: gaps, case indicators and test data (display shapes)
export type GapStatusName = 'open' | 'answered' | 'resolved' | 'reopened';
export type GapSeverityName = 'critical' | 'high' | 'medium' | 'low' | 'unrated';
export interface GapAnswer { text: string; by: string; at: string }
export interface GapSourceRef { workItemId: number; field: string; section: string | null; commentId: number | null }
export interface GapView {
  gapId: string; kind: 'question' | 'unknown' | 'conflict' | 'assumption' | 'finding' | 'warning';
  origin: { stage: 'plan' | 'test_generation'; reference: string };
  text: string; why: string | null; suggestion: string | null;
  severity: GapSeverityName; severitySource: 'review-finding' | 'not-rated';
  relatedTargetIds: string[]; affectedCaseIds: string[]; linksKnown: boolean;
  sourceRefs: GapSourceRef[]; classification: string | null; findingId: string | null; pipelineAnswer: string | null;
  /** 1: supplying test data resolves it (shown under Required Test Data, through testDataIds). 0: agent context and clarification. */
  testData: 0 | 1; testDataIds: string[];
  status: GapStatusName; statusSource: 'review' | 'finding-resolution';
  answer: GapAnswer | null; answerHistory: GapAnswer[]; history: Array<{ status: GapStatusName; by: string; at: string; note: string | null }>;
  createdAt: string | null; updatedAt: string | null;
}
export type DataReadinessName = 'none' | 'blocked' | 'ready';
/** One assumption dependency of a case: the assumption gap it resolves to (null: none, it cannot be answered), whether that has an answer now, and a person's link if one decides it. */
export interface CaseAssumptionView { text: string; gapId: string | null; answered: boolean; linked: { gapId: string; by: string; at: string } | null }
export interface CaseIndicatorView { localCaseId: string; dataReadiness: DataReadinessName; requiredDataIds: string[]; missingDataIds: string[]; assumptions: CaseAssumptionView[] }
/** Playwright Tests workflow (Execute). Test data appears as names, descriptions and supplied status only; no value is ever part of it. */
export interface PlannerAttemptView {
  attemptId: string; status: 'running' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted'; environment: string; startedAt: string; endedAt: string | null; durationMs: number | null;
  stages: Array<{ step: number; name: string; at: string }>;
  signIn: { required: boolean; manualStep: boolean; outcome: string; waitedMs: number } | null;
  session: { ok: boolean; model: string | null; costUsd: number | null; turns: number | null; toolCalls: number; toolErrors: number; tools: Array<{ tool: string; count: number }>; guardDenials: number; durationMs: number } | null;
  cases: string[]; planRevision: number | null; failure: { step: number | null; kind: string; message: string } | null; issues: string[];
}
export interface GenerationTestView { testId: string; file: string; name: string; caseIds: string[]; dataNames: string[]; declared: boolean }
export interface GenerationView {
  generationId: string; valid: boolean; problem: string | null; createdAt: string | null; environment: string | null;
  plan: { revision: number; sha256: string } | null;
  files: Array<{ path: string; bytes: number }>; tests: GenerationTestView[];
  mapping: { mapped: Array<{ localCaseId: string; title: string; testIds: string[] }>; unmappedCases: Array<{ localCaseId: string; title: string }>; unmappedTests: string[] } | null;
  notes: string[];
}
export interface RunTestView {
  testId: string; file: string; name: string; status: 'passed' | 'failed' | 'timedOut' | 'skipped' | 'interrupted' | 'blocked' | 'notRun'; durationMs: number | null; error: string | null;
  blockedHosts: string[]; externalPassiveHosts: string[]; evidence: Array<{ file: string; sha256: string; bytes: number }>; dataNames: string[]; blockedReason: string | null;
}
export interface RunView {
  executionRunId: string; problem: string | null;
  record: {
    status: 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted'; generationId: string; environment: string; startedBy: string; acknowledgedName: string; startedAt: string; endedAt: string | null; durationMs: number | null;
    data: Array<{ name: string; state: 'supplied' | 'missing' | 'unreadable' | 'ambiguous' | 'not-for-the-cases' }>;
    signIn: { required: boolean; manualStep: boolean; outcome: string; waitedMs: number } | null; runner: { exitCode: number | null; timedOut: boolean; durationMs: number } | null;
    failure: { step: number | null; kind: string; message: string } | null;
  };
  results: { tests: RunTestView[]; cases: Array<{ localCaseId: string; title: string; outcome: 'Passed' | 'Failed' | 'Blocked' | 'NoGeneratedTest'; testIds: string[] }>; totals: { tests: number; passed: number; failed: number; blocked: number; other: number } } | null;
}
export interface ExecuteWorkflowView {
  storyId: number; runId: string;
  state: { revision: number; status: 'planning' | 'draft' | 'approved' | 'stale' | 'failed'; planRevision: number | null; environment: string | null; updatedAt: string; latestAttempt?: string | null; approved: { planRevision: number; planSha256: string; approvedBy: string; acknowledgedName: string; approvedAt: string } | null } | null;
  cases: Array<{ localCaseId: string; title: string; decision: 'approved' | 'rejected' | 'pending'; dataReadiness: 'none' | 'blocked' | 'ready' }>;
  testData: Array<{ dataId: string; name: string; descriptions: string[]; kind: string; status: 'missing' | 'supplied' | 'unreadable'; caseIds: string[] }>;
  environments: Array<{ key: string; label: string }>;
  attempts: PlannerAttemptView[]; revisions: number[]; generations: GenerationView[]; runs: RunView[];
  plan: { revision: number; markdown: string; sha256: string } | null;
  problems: string[];
}
export interface ReviewView extends ReviewSummary { gapsRevision: number; gaps: GapView[]; cases: CaseIndicatorView[]; coverage: CoverageData; testData: TestDataView[]; publicationOnlyFindingIds: string[]; contextIdLabels: Array<{ label: string; workItemIds: number[] }>; earlierNotes: EarlierNoteView[] }
export interface EarlierNoteView { dataId: string; name: string | null; status: string; actualSource: string | null; note: string | null; updatedBy: string; updatedAt: string }
export interface WorkspaceAuditEntry { seq: number; at: string; actor: string; action: string; details: Record<string, unknown> }
/** Where a clicked GAP ID goes: its card in Agent Context & Clarifications, or (when test data resolves it) its data item. */
export interface GapFocus { gapId: string; dataId: string | null; nonce: number }
export interface CoverageGapView {
  gapId: string; kind: GapView['kind']; relations: Array<'names-requirement' | 'affects-linked-case' | 'shares-source'>; explanation: string;
  /** The gap's own state. Independent of the coverage status. */
  gapStatus: 'open' | 'answered'; testData: 0 | 1; testDataIds: string[];
}
export interface CoverageRowView {
  requirementId: string; kind: string; requirement: string | null; inScope: boolean; sources: GapSourceRef[];
  cases: Array<{ localCaseId: string; confirmed: boolean | null; blocked: boolean; assumptionDependent: boolean }>;
  uncertain: boolean; pendingGapIds: string[]; status: 'covered' | 'not-confirmed' | 'uncovered' | 'out-of-scope';
  /** Related gaps (not for covered rows), the stored reasons the row is not covered, and why the status is unchanged after an answer. */
  gaps: CoverageGapView[]; remaining: string[]; statusUnchangedBecause: string | null;
}
export interface CoverageData { available: boolean; reason: string | null; rows: CoverageRowView[]; summary: { total: number; covered: number; notConfirmed: number; uncovered: number; percent: number | null }; unlinkedUnresolvedGaps: number }
export interface TestDataView {
  dataId: string; name: string; requiredCharacteristics: string[]; relatedCaseIds: string[]; relatedRequirementIds: string[]; why: string;
  kind: 'identifier' | 'secret';
  /** existing-record: one ID of a kind of record that the cases need to exist; each case's own need is in caseNeeds. */
  recordKind: 'existing-record' | null; caseNeeds: Array<{ caseId: string; need: string }>;
  /** missing: nothing saved. supplied: saved. unreadable: saved on another machine or with another key; enter it again. */
  valueState: 'missing' | 'supplied' | 'unreadable';
  /** An identifier's saved value; always null for a secret (write-only). */
  value: string | null;
  applyToAll: boolean; appliesTo: string[]; updatedBy: string | null; updatedAt: string | null;
}
