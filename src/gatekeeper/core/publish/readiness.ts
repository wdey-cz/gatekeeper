import type { TestCase, TestDesign } from '../schemas/testDesign';
import {
  coverageConcerns, coverageRulesOf, CURRENT_COVERAGE_RULES, isAssumptionDependent, isBlocked, localCaseReferences,
  type CoverageConcern, type CoverageRulesVersion,
} from '../validation/testDesign';
import type { RegistryEntry } from './registry';
import type { RunView } from './runs';
import type { Workspace, WorkspaceEvaluation } from './workspace';

/**
 * R.7B.4: a presentation of how far a run's test design is from publication, derived only from stored
 * records (manifest, design, review, workspace, evaluation, registry). It is separate from the pipeline
 * status and exit code, which keep their meaning: "complete" means every stage ran and the review had no
 * major finding, not that the design is ready. Nothing here is persisted, no status is reinterpreted, no
 * approval state is added and nothing is approved.
 */
export interface DesignReadiness {
  headline: string;
  pipeline: { status: string; complete: boolean; reasons: string[] };
  structure: { recorded: boolean; valid: boolean; coverageRules: CoverageRulesVersion; errors: number; warnings: number };
  coverage: { claims: Record<'covered' | 'partial' | 'uncovered' | 'blocked', number>; concerns: CoverageConcern[] };
  findings: { source: 'review' | 'workspace' | 'none'; open: number; major: number; minor: number; info: number };
  cases: { active: number; blocked: string[]; assumptionDependent: string[]; localReferences: string[] };
  approval: { state: 'no-workspace' | 'none' | 'partial' | 'all'; approved: number; active: number };
  publication: { state: 'not-ready' | 'approved-cases-available' | 'published'; published: number; reasons: string[] };
  attention: string[];
  note: string;
}

const NOTE = 'Derived from the stored records for display only. It changes no status, grants no approval and does not replace the publication preview, which re-checks the live state.';

const count = (issues: unknown[], severity: string): number => issues.filter((i) => (i as { severity?: string } | null)?.severity === severity).length;
const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

export function designReadiness(run: RunView, ws: Workspace | null, ev: WorkspaceEvaluation | null, registry: readonly RegistryEntry[]): DesignReadiness {
  const status = run.summary.status ?? 'unknown';
  const pipeline = { status, complete: status === 'complete', reasons: [...run.summary.statusReasons] };
  const rules = coverageRulesOf(run.manifest);
  const design: TestDesign | null = run.design;
  const activeCases: TestCase[] = ws ? ws.cases.filter((c) => c.state !== 'Excluded').map((c) => c.case) : design?.testCases ?? [];
  const structure = { recorded: design !== null, valid: run.designValid, coverageRules: rules, errors: count(run.designIssues, 'error'), warnings: count(run.designIssues, 'warning') };

  const claims = { covered: 0, partial: 0, uncovered: 0, blocked: 0 };
  for (const c of design?.coverage ?? []) claims[c.status] += 1;
  const concerns = design && run.analysis ? coverageConcerns({ ...design, testCases: activeCases }, run.analysis, rules) : [];

  const open = ws
    ? ws.findings.filter((f) => f.resolution === null || f.resolution.kind === 'pending-ai-review')
    : run.review?.findings ?? [];
  const findings = {
    source: ws ? 'workspace' as const : run.review ? 'review' as const : 'none' as const,
    open: open.length,
    major: open.filter((f) => f.severity === 'major').length,
    minor: open.filter((f) => f.severity === 'minor').length,
    info: open.filter((f) => f.severity === 'info').length,
  };

  const cases = {
    active: activeCases.length,
    blocked: activeCases.filter(isBlocked).map((c) => c.localCaseId),
    assumptionDependent: activeCases.filter(isAssumptionDependent).map((c) => c.localCaseId),
    localReferences: activeCases.filter((c) => localCaseReferences(c).length > 0).map((c) => c.localCaseId),
  };

  const approved = ev?.counts.Approved ?? 0;
  const approval = {
    state: !ws ? 'no-workspace' as const : approved === 0 ? 'none' as const : approved < activeCases.length ? 'partial' as const : 'all' as const,
    approved,
    active: activeCases.length,
  };

  const published = registry.filter((e) => e.generationRunId === run.summary.runId && e.status === 'published').length;
  const reasons: string[] = [];
  if (!structure.valid) reasons.push('The test design is not valid, so it cannot be published.');
  if (!ws) reasons.push('No review workspace exists for this run, so no case has been reviewed or approved.');
  else if (approved === 0) reasons.push('No case is approved.');
  for (const id of ev?.blockingGlobal ?? []) reasons.push(`Global finding ${id} is unresolved.`);
  const approvedWithRefs = ws ? ws.cases.filter((c) => c.state === 'Approved' && c.case.disposition !== 'reuse'
    && localCaseReferences(c.case, c.case.disposition === 'extend' ? 'extend' : 'create').length > 0).map((c) => c.localCaseId) : [];
  if (approvedWithRefs.length) reasons.push(`Approved ${approvedWithRefs.length === 1 ? 'case' : 'cases'} ${approvedWithRefs.join(', ')} would publish local case references; the preview blocks them.`);
  const publication = {
    state: reasons.length ? 'not-ready' as const : published > 0 && published >= approved ? 'published' as const : 'approved-cases-available' as const,
    published,
    reasons,
  };

  const attention: string[] = [];
  if (!pipeline.complete) attention.push(`The pipeline is ${status}${pipeline.reasons.length ? `: ${pipeline.reasons.join('; ')}` : ''}.`);
  if (!structure.valid) attention.push('The test design failed validation.');
  if (concerns.length) attention.push(`${plural(concerns.length, 'coverage claim')} (${concerns.map((c) => c.targetId).join(', ')}) would not satisfy the current coverage rules (version ${CURRENT_COVERAGE_RULES}); the design stays valid under rules version ${rules}.`);
  if (findings.open) attention.push(`${plural(findings.open, 'open review finding')} (${findings.major} major, ${findings.minor} minor, ${findings.info} info).`);
  if (cases.blocked.length) attention.push(`${plural(cases.blocked.length, 'blocked case')}: ${cases.blocked.join(', ')}.`);
  if (cases.assumptionDependent.length) attention.push(`${plural(cases.assumptionDependent.length, 'assumption-dependent candidate')}: ${cases.assumptionDependent.join(', ')}; they confirm no coverage.`);
  if (cases.localReferences.length) attention.push(`${plural(cases.localReferences.length, 'case')} with local TC-nnn references: ${cases.localReferences.join(', ')}.`);

  const approvalText = approval.state === 'no-workspace' ? 'not reviewed yet (no review workspace)'
    : approval.state === 'none' ? 'awaiting human approval'
      : approval.state === 'partial' ? `${approved} of ${activeCases.length} cases approved`
        : 'all active cases approved';
  const headline = !pipeline.complete
    ? `Pipeline ${status}; design ${approvalText}.`
    : `Pipeline complete; design ${approvalText}${attention.length ? `, with ${plural(attention.length, 'item')} needing attention` : ''}. ${publication.state === 'not-ready' ? 'Not ready for publication.' : publication.state === 'published' ? 'Published.' : 'Approved cases can be previewed for publication.'}`;

  return { headline, pipeline, structure, coverage: { claims, concerns }, findings, cases, approval, publication, attention, note: NOTE };
}
