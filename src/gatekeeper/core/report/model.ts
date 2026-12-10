/**
 * Milestone 5: the consolidated QA report model. Assembled deterministically from validated, persisted
 * records (collect.ts) and rendered separately (html.ts, pdf.ts). It holds display values only: coverage,
 * review, publication, execution and result-publication states are copied from their authoritative records,
 * never recomputed or reinterpreted. No Claude session, Azure DevOps request or browser application is used.
 */

export const REPORT_MODEL_VERSION = '1.0';

/** Why a lifecycle stage has no content in this report (displayed as a short notice, never as zero). */
export type Unavailable = { state: 'not-performed' | 'not-available' | 'invalid'; note: string };
export type Section<T> = ({ state: 'available' } & T) | Unavailable;

export interface StageLine { stage: string; status: string; detail: string }

export interface StoryPart {
  id: number;
  title: string | null;
  type: string | null;
  state: string | null;
  revision: number | null;
  product: string | null;
  functionalArea: string | null;
  description: string | null;
  acceptanceCriteria: string | null;
  related: Array<{ id: number; type: string | null; title: string | null; relationship: string }>;
}

export interface AnalysisPart {
  valid: boolean;
  summary: string;
  businessObjective: string;
  requirements: Array<{ id: string; text: string; classification: string; scope: string; scenarioIds: string[] }>;
  scenarios: Array<{ id: string; title: string; steps: string[] }>;
  assumptions: string[];
  unknowns: string[];
  conflicts: string[];
  outOfScope: string[];
  existingCoverage: Array<{ testCaseId: number; title: string; relationship: string; assessment: string }>;
  retrievalNotes: string[];
}

export interface CoverageRowPart {
  targetId: string;
  kind: string;
  text: string;
  status: string | null;
  reason: string | null;
  generatedCaseIds: string[];
  confirmedCaseIds: string[];
  assumptionCaseIds: string[];
  blockedCaseIds: string[];
  existingTestCaseIds: number[];
  reviewStatus: string | null;
  reviewComment: string | null;
}
export interface CoveragePart { rulesVersion: number; totals: Record<string, number>; rows: CoverageRowPart[]; note: string }

export interface ResourceEntryPart { resourceId: string; type: string; title: string; revision: number; stages: string[]; source: string; contentSha256: string }
export interface ResourcesPart {
  run: { digest: string; entries: ResourceEntryPart[]; excluded: Array<{ resourceId: string; revision: number; reason: string }> } | null;
  runNote: string;
  plan: { digest: string; inherited: ResourceEntryPart[]; additional: ResourceEntryPart[] } | null;
  knowledge: Array<{ label: string; reference: string }>;
}

export interface DesignCasePart {
  localCaseId: string;
  title: string;
  objective: string;
  disposition: string;
  existingTestCaseIds: number[];
  requirementIds: string[];
  scenarioIds: string[];
  priority: number;
  preconditions: string[];
  testData: Array<{ name: string; description: string; source: string; value: string | null }>;
  steps: Array<{ action: string; expected: string }>;
  assumptions: string[];
  blockers: string[];
  feasibilityNotes: string;
  /** Which content is presented: the generated design, or the current review workspace revision. */
  presented: string;
  reviewState: string;
  approvedRevision: number | null;
  publication: string;
  adoTestCaseId: number | null;
  executionOutcome: string | null;
}
export interface DesignPart { cases: DesignCasePart[]; notes: string[]; workspace: { revision: number; counts: Record<string, number> } | null; workspaceNote: string }

export interface FindingPart { id: string; severity: string; kind: string; cases: string[]; targets: string[]; description: string; correction: string | null; decision: string }
export interface ReviewPart { status: string; summary: string; findings: FindingPart[]; residualLimitations: string[]; workspaceFindings: FindingPart[] }

export interface PublicationCasePart { localCaseId: string; action: string; disposition: string; adoTestCaseIds: number[]; outcome: string; verification: string; testPointIds: number[]; link: string }
export interface PublicationPart {
  publicationId: string;
  /** preview | approved (not applied) | complete | partial | failed | invalid, as recorded. */
  status: string;
  valid: boolean;
  issues: string[];
  createdAt: string | null;
  destination: string;
  suite: string;
  configurations: number[];
  cases: PublicationCasePart[];
  blockers: number | null;
}

export interface StepPart { actionId: string; kind: string; description: string; status: string; write: string; note: string; evidenceIds: string[] }
export interface AssertionPart { assertionId: string; description: string; expected: string; method: string; status: string; reportedStatus: string | null; actual: string; evidenceIds: string[]; note: string }
export interface ExecutedCasePart {
  localCaseId: string;
  title: string;
  outcome: string;
  adoTestCaseIds: number[];
  testPointIds: number[];
  configurationIds: number[];
  testCaseRevision: number;
  entryRevision: number;
  startedAt: string | null;
  endedAt: string | null;
  durationMs: number;
  reasons: string[];
  steps: StepPart[];
  assertions: AssertionPart[];
  testData: Array<{ name: string; found: boolean }>;
  writes: Array<{ actionId: string; state: string }>;
  sideEffects: string[];
  sideEffectsSource: string;
  amendmentIds: string[];
  failure: { assertionId: string; expected: string; actual: string } | null;
  limitations: string[];
  errors: string[];
  session: { model: string | null; costUsd: number | null; turns: number | null; gatewayCalls: number; denials: number } | null;
}
export interface AttemptHistoryPart {
  attemptId: string;
  retryOf: string | null;
  status: string;
  startedAt: string;
  endedAt: string | null;
  durationMs: number | null;
  planRevision: number;
  cases: number;
  counts: Record<string, number>;
  outcomes: Array<{ localCaseId: string; outcome: string }>;
  selected: boolean;
}
export interface EvidencePart { evidenceId: string; type: string; actionId: string | null; assertionIds: string[]; note: string }
export interface AmendmentPart { amendmentId: string; localCaseId: string; status: string; summary: string }
export interface ExecutionPart {
  executionId: string;
  planRevision: number;
  environment: string;
  browser: string;
  applications: string[];
  plannedCases: number;
  history: AttemptHistoryPart[];
  selected: null | {
    attemptId: string;
    retryOf: string | null;
    status: string;
    startedAt: string;
    endedAt: string | null;
    durationMs: number | null;
    planRevision: number;
    /** How the case content of the attempt's plan revision was established. */
    planRevisionNote: string;
    environment: string;
    browser: string;
    counts: Record<string, number>;
    cases: ExecutedCasePart[];
    blockers: string[];
    error: string | null;
    note: string;
    usage: { costUsd: number; sessions: number; gatewayCalls: number; elapsedMs: number; authWaitMs: number };
    evidence: EvidencePart[];
    /** Test data values supplied by a reviewer for this attempt: masked form only, never the value. */
    supplied: Array<{ name: string; kind: string; masked: string; localCaseIds: string[] }>;
  };
  amendments: AmendmentPart[];
  otherPlans: Array<{ executionId: string; revision: number | null; environment: string | null; cases: number }>;
}

export interface ResultPublicationItemPart {
  localCaseId: string;
  executionOutcome: string;
  adoTestCaseId: number | null;
  testPointId: number | null;
  configurationId: number | null;
  previousOutcome: string | null;
  proposedOutcome: string | null;
  observedOutcome: string | null;
  testRunId: number | null;
  testResultId: number | null;
  status: string;
  reason: string | null;
}
export interface ResultPublicationPart { publicationId: string; attemptId: string; status: string; startedAt: string; endedAt: string | null; destination: string; overrideNewer: boolean; items: ResultPublicationItemPart[] }

export interface RuntimeRow { stage: string; model: string | null; durationMs: number | null; sessions: number | null; costUsd: number | null; source: string }

export interface ExecutiveSummary {
  /** Each metric is a number or a reason it is not established (never a fabricated zero). */
  metrics: Array<{ label: string; value: number | null; note: string }>;
  assessment: string[];
}

export interface ReportModel {
  modelVersion: typeof REPORT_MODEL_VERSION;
  reportId: string;
  generatedAt: string;
  product: { name: string; description: string; version: string };
  project: { id: string; name: string };
  scope: { storyId: number; runId: string; executionId: string | null; attemptId: string | null; environment: string | null; application: string | null };
  stages: StageLine[];
  summary: ExecutiveSummary;
  story: Section<{ value: StoryPart }>;
  analysis: Section<{ value: AnalysisPart }>;
  coverage: Section<{ value: CoveragePart }>;
  resources: ResourcesPart;
  design: Section<{ value: DesignPart }>;
  review: Section<{ value: ReviewPart }>;
  publications: Section<{ value: PublicationPart[] }>;
  execution: Section<{ value: ExecutionPart }>;
  resultPublications: Section<{ value: ResultPublicationPart[]; note: string }>;
  limitations: Array<{ category: string; items: string[] }>;
  runtime: { rows: RuntimeRow[]; recordedRunTotalUsd: number | null };
  /** Validation problems found while reading the selected records (never hidden). */
  issues: string[];
}

// ------------------------------------------------------------------ deterministic summary rules

export const OUTCOME_ORDER = ['Passed', 'Failed', 'Blocked', 'NotAutomatable', 'NotExecuted'] as const;

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const OUTCOME_LABEL: Record<string, string> = { Passed: 'Passed', Failed: 'Failed', Blocked: 'Blocked', NotAutomatable: 'Not automatable', NotExecuted: 'Not executed' };
/** "1 Passed, 1 Blocked" from an attempt's recorded counts (zero counts omitted). */
const countText = (counts: Record<string, number>) => Object.entries(OUTCOME_LABEL).filter(([k]) => (counts[k] ?? 0) > 0).map(([k, l]) => `${counts[k]} ${l}`).join(', ');

/**
 * Executive summary metrics and assessment sentences. Counts come straight from the model's authoritative
 * parts; a metric whose stage is unavailable is reported with its reason, never as zero.
 */
export function summarize(m: Omit<ReportModel, 'summary'>): ExecutiveSummary {
  const metrics: ExecutiveSummary['metrics'] = [];
  const put = (label: string, value: number | null, note: string) => metrics.push({ label, value, note });
  const reason = (s: { state: string }) => (s.state === 'available' ? '' : s.state === 'invalid' ? 'Invalid record' : s.state === 'not-performed' ? 'Not performed' : 'Not available');

  if (m.analysis.state === 'available') {
    put('Requirements', m.analysis.value.requirements.length, 'from the recorded analysis');
    put('Scenarios', m.analysis.value.scenarios.length, 'from the recorded analysis');
  } else { put('Requirements', null, reason(m.analysis)); put('Scenarios', null, reason(m.analysis)); }

  if (m.design.state === 'available') {
    const d = m.design.value;
    put('Generated test cases', d.cases.length, 'in the selected generation run');
    if (d.workspace) {
      put('Approved test cases', d.cases.filter((c) => c.reviewState === 'Approved' || c.reviewState === 'Published').length, `review workspace revision ${d.workspace.revision}`);
    } else put('Approved test cases', null, 'Not reviewed');
    put('Published test cases', d.cases.filter((c) => c.publication === 'published (verified)').length, 'publication registry (verified publications)');
  } else { put('Generated test cases', null, reason(m.design)); put('Approved test cases', null, reason(m.design)); put('Published test cases', null, reason(m.design)); }

  const sel = m.execution.state === 'available' ? m.execution.value.selected : null;
  if (sel) {
    for (const [label, key] of [['Passed', 'Passed'], ['Failed', 'Failed'], ['Blocked', 'Blocked'], ['Not executed', 'NotExecuted']] as const) put(label, sel.counts[key] ?? 0, `selected attempt ${sel.attemptId} only`);
    if (sel.counts.NotAutomatable) put('Not automatable', sel.counts.NotAutomatable, `selected attempt ${sel.attemptId} only`);
  } else {
    const why = m.execution.state === 'available' ? 'No attempt selected' : reason(m.execution) || 'Not executed';
    for (const label of ['Passed', 'Failed', 'Blocked', 'Not executed']) put(label, null, why);
  }

  if (m.resultPublications.state === 'available') {
    const verified = m.resultPublications.value.flatMap((r) => r.items).filter((i) => i.status === 'published-verified' || i.status === 'already-matching');
    put('ADO results published', new Set(verified.map((i) => `${i.localCaseId}:${i.testPointId}`)).size, 'verified at publication time');
  } else put('ADO results published', null, m.resultPublications.state === 'not-performed' ? 'Not published' : reason(m.resultPublications));

  return { metrics, assessment: assessment(m) };
}

function assessment(m: Omit<ReportModel, 'summary'>): string[] {
  const out: string[] = [];
  if (m.analysis.state === 'available') {
    const a = m.analysis.value;
    out.push(`Requirement analysis ${a.valid ? 'completed' : 'is recorded but did not validate'}: ${plural(a.requirements.length, 'requirement')} and ${plural(a.scenarios.length, 'scenario')}${a.unknowns.length || a.assumptions.length ? `, with ${plural(a.assumptions.length, 'assumption')} and ${plural(a.unknowns.length, 'open question')}` : ''}.`);
  } else out.push(`Requirement analysis: ${m.analysis.note}`);

  if (m.design.state === 'available') {
    const d = m.design.value;
    out.push(`Test design: ${plural(d.cases.length, 'generated test case')}.`);
  } else out.push(`Test design: ${m.design.note}`);

  if (m.coverage.state === 'available') {
    const t = m.coverage.value.totals;
    const open = (t.partial ?? 0) + (t.uncovered ?? 0) + (t.blocked ?? 0) + (t.unassessed ?? 0);
    out.push(open > 0
      ? `Recorded coverage (rules ${m.coverage.value.rulesVersion}): ${t.covered ?? 0} covered, ${t.partial ?? 0} partial, ${t.uncovered ?? 0} uncovered, ${t.blocked ?? 0} blocked${t.unassessed ? `, ${t.unassessed} unassessed` : ''}. Outstanding requirement coverage limitations remain.`
      : `Recorded coverage (rules ${m.coverage.value.rulesVersion}): all ${t.covered ?? 0} targets covered.`);
  }

  if (m.design.state === 'available') {
    const d = m.design.value;
    if (!d.workspace) out.push('Human review: not performed (no review workspace); no case is approved.');
    else {
      const approved = d.cases.filter((c) => c.reviewState === 'Approved' || c.reviewState === 'Published').length;
      const published = d.cases.filter((c) => c.publication === 'published (verified)').length;
      out.push(`Human review: ${approved} of ${d.cases.length} cases approved; ${published} published to Azure DevOps (verified).`);
    }
  }

  if (m.execution.state === 'available') {
    const e = m.execution.value;
    if (e.selected) {
      const s = e.selected;
      const parts = OUTCOME_ORDER.filter((o) => (s.counts[o] ?? 0) > 0 || o === 'Passed' || o === 'Failed').map((o) => `${s.counts[o] ?? 0} ${o}`);
      const executed = new Set(s.cases.map((c) => c.localCaseId));
      const others = m.design.state === 'available' ? m.design.value.cases.filter((c) => !executed.has(c.localCaseId)).length : null;
      out.push(`Selected execution ${s.attemptId} (plan ${e.executionId}, ${e.environment}): ${parts.join(', ')}.${others ? ` ${plural(others, 'other generated case was', 'other generated cases were')} not included in the selected execution.` : ''}`);
      const earlier = e.history.filter((h) => !h.selected);
      if (earlier.length) out.push(`Execution history: ${plural(e.history.length, 'attempt')} of this plan (${e.history.map((h) => `${h.attemptId} ${h.status}${h.retryOf ? `, retry of ${h.retryOf}` : ''}${countText(h.counts) ? `: ${countText(h.counts)}` : ''}`).join('; ')}). Earlier attempts are reported separately and are not added to the selected counts.`);
    } else out.push(`Execution plan ${e.executionId}: ${e.history.length ? `${plural(e.history.length, 'attempt')} recorded; no attempt was selected for this report.` : 'no attempt has been executed.'}`);
  } else out.push(`Functional execution: ${m.execution.note}`);

  if (m.resultPublications.state === 'available') {
    const items = m.resultPublications.value.flatMap((r) => r.items);
    const v = items.filter((i) => i.status === 'published-verified' || i.status === 'already-matching').length;
    const skipped = items.filter((i) => i.status === 'skipped').length;
    out.push(`ADO result publication: ${plural(m.resultPublications.value.length, 'record')} for the selected attempt; ${v} outcome${v === 1 ? '' : 's'} verified at publication time${skipped ? `, ${skipped} skipped` : ''}.`);
  } else if (m.execution.state === 'available' && m.execution.value.selected) out.push(`ADO result publication: ${m.resultPublications.note}`);

  out.push('These statements describe the recorded artifacts only. An execution outcome is not a release-readiness decision, and no overall QA score is computed.');
  return out;
}
