import type { CoverageMatrix } from '../generate/coverage';
import type { CoverageTarget } from '../generate/sourcePack';
import type { SourceRef } from '../schemas/analysis';
import type { Dossier } from '../schemas/dossier';
import type { Review } from '../schemas/review';
import type { TestCase, TestDesign } from '../schemas/testDesign';
import type { ValidationIssue } from '../validation/refs';
import { isAssumptionDependent, isBlocked } from '../validation/testDesign';
import { cell, refText, safe } from './render';

export interface StageLine {
  label: string;
  status: string;
  model: string | null;
  durationMs: number | null;
  costUsd: number | null;
  detail?: string;
}

export interface TestDesignReportInput {
  dossier: Dossier;
  targets: CoverageTarget[];
  design: TestDesign | null;
  designValid: boolean;
  designIssues: ValidationIssue[];
  coverage: CoverageMatrix | null;
  review: Review | null;
  reviewStatus: string;
  reviewIssues: ValidationIssue[];
  packLimitations: string[];
  run: { storyId: number; runId: string; status: string; statusReasons: string[]; stages: StageLine[]; artifactDir: string | null };
}

function sourceLink(dossier: Dossier, r: SourceRef): string {
  const url = dossier.items.find((i) => i.id === r.workItemId)?.sourceUrl;
  const text = safe(refText(r));
  return url ? `[${text}](${url})` : text;
}

function issueLines(issues: ValidationIssue[]): string[] {
  return issues.map((i) => `- ${i.severity.toUpperCase()} ${cell(i.path)}: ${safe(i.message)}`);
}

function renderCase(c: TestCase, dossier: Dossier, storyId: number): string[] {
  const out: string[] = [];
  const disposition = c.disposition === 'new' ? 'NEW'
    : `${c.disposition.toUpperCase()} ${c.existingTestCaseIds.map((id) => `#${id}`).join(', ')}`;
  out.push(`### ${storyId}/${c.localCaseId} · ${safe(c.title)}`, '');
  out.push(`- **Disposition:** ${disposition} (${safe(c.dispositionRationale)})`);
  out.push(`- **Category / priority:** ${c.category} / P${c.priority}`);
  out.push(`- **Product / functional area:** ${safe(c.product)} / ${safe(c.functionalArea ?? '-')}`);
  out.push(`- **Covers:** ${[...c.scenarioIds, ...c.requirementIds].join(', ') || '-'}`);
  out.push(`- **Execution feasibility:** ${c.executionFeasibility}${c.feasibilityNotes ? ` (${safe(c.feasibilityNotes)})` : ''}`);
  out.push(`- **Status:** ${c.status}`);
  if (isBlocked(c)) out.push(`- **BLOCKED by:** ${c.blockers.map((b) => safe(b)).join('; ')}`);
  if (isAssumptionDependent(c)) out.push(`- **Assumption-dependent:** ${c.assumptionDependencies.map((a) => safe(a)).join('; ')}`);
  out.push('', `**Objective:** ${safe(c.objective)}`, '');
  out.push('**Preconditions:**', '');
  if (c.preconditions.length === 0) out.push('- _None stated._');
  c.preconditions.forEach((p, i) => out.push(`${i + 1}. ${safe(p)}`));
  out.push('', '**Test data:**', '');
  if (c.testData.length === 0) out.push('_None required._');
  else {
    out.push('| Name | Source | Value | Sensitive | Description |', '|---|---|---|---|---|');
    for (const d of c.testData) out.push(`| ${cell(d.name)} | ${d.source} | ${cell(d.value ?? '(to be prepared)')} | ${d.sensitive ? 'yes' : 'no'} | ${cell(d.description)} |`);
  }
  out.push('', '**Steps:**', '');
  if (c.steps.length === 0 && c.disposition === 'reuse') {
    for (const id of c.existingTestCaseIds) {
      const steps = dossier.items.find((i) => i.id === id)?.steps ?? [];
      out.push(`_Reuses the existing steps of #${id} unchanged:_`, '', '| # | Action | Expected result |', '|---|---|---|');
      steps.forEach((s, i) => out.push(`| ${i + 1} | ${cell(s.action)} | ${cell(s.expectedResult || '-')} |`));
      out.push('');
    }
  } else {
    out.push('| # | Action | Expected result |', '|---|---|---|');
    c.steps.forEach((s, i) => out.push(`| ${i + 1} | ${cell(s.action)} | ${cell(s.expectedResult || '-')} |`));
  }
  out.push('', `**Sources:** ${c.sourceRefs.map((r) => sourceLink(dossier, r)).join('; ') || '_none_'}`, '');
  return out;
}

/** Markdown report for the test design stage. All untrusted text is neutralized with safe()/cell(). */
export function renderTestDesignReport(input: TestDesignReportInput): string {
  const { dossier, design, run } = input;
  const root = dossier.items.find((i) => i.id === dossier.rootId);
  const out: string[] = [];
  out.push(`# SM1 test design: #${dossier.rootId} ${safe(root?.title ?? '?')}`, '');
  out.push(`- Status: **${run.status}**${run.statusReasons.length ? ` (${run.statusReasons.map((r) => safe(r)).join('; ')})` : ''}`);
  out.push(`- Story revision: ${dossier.rootRevision ?? '?'}; dossier retrieved fresh in this run at ${dossier.retrievedAt}`);
  out.push(`- Run: ${run.runId}`);
  for (const s of run.stages) {
    out.push(`- ${s.label}: ${s.status}; model ${s.model ?? '-'}; ${s.durationMs !== null ? `${Math.round(s.durationMs / 1000)} s` : '-'}${s.costUsd !== null ? `; CLI-reported cost estimate $${s.costUsd.toFixed(2)}` : ''}${s.detail ? `; ${safe(s.detail)}` : ''}`);
  }
  out.push('- Nothing was uploaded to Azure DevOps and no test was executed. Every case is a proposal with status Not Executed.', '');

  out.push('## Coverage targets', '', '| Target | Kind | Scope | Class | Text |', '|---|---|---|---|---|');
  for (const t of input.targets) out.push(`| ${t.targetId} | ${t.kind} | ${t.scope ?? 'explicit'} | ${t.classification ?? '-'} | ${cell(t.text, 160)} |`);
  out.push('');

  if (!design) {
    out.push('## Test cases', '', '_The generation output failed schema validation; no cases can be shown. The raw output is saved in test-cases.json._', '');
  } else {
    if (!input.designValid) out.push('> **INVALID:** the cases below failed deterministic validation (see Validation). They are shown so nothing is silently dropped. Do not use them as is.', '');
    const confirmed = design.testCases.filter((c) => !isAssumptionDependent(c));
    const exploratory = design.testCases.filter(isAssumptionDependent);
    const counts = (d: string): number => design.testCases.filter((c) => c.disposition === d).length;
    out.push(`## Test cases (${design.testCases.length}: ${counts('new')} new, ${counts('extend')} extend, ${counts('reuse')} reuse; ${design.testCases.filter(isBlocked).length} blocked)`, '');
    out.push(`### Confirmed cases (${confirmed.length})`, '');
    for (const c of confirmed) out.push(...renderCase(c, dossier, run.storyId));
    out.push(`### Assumption-dependent exploratory candidates (${exploratory.length})`, '');
    if (exploratory.length === 0) out.push('_None._', '');
    for (const c of exploratory) out.push(...renderCase(c, dossier, run.storyId));
    if (design.notes.length) out.push('### Designer notes', '', ...design.notes.map((n) => `- ${safe(n)}`), '');
  }

  if (input.coverage) {
    const t = input.coverage.totals;
    out.push('## Coverage matrix', '', `Covered ${t.covered}, partial ${t.partial}, uncovered ${t.uncovered}, blocked ${t.blocked}${t.unassessed ? `, unassessed ${t.unassessed}` : ''}. ${safe(input.coverage.note)}`, '');
    out.push('| Target | Status | Confirmed cases | Assumption / blocked | Existing ADO cases | Review | Reason |', '|---|---|---|---|---|---|---|');
    for (const r of input.coverage.targets) {
      const review = r.reviewStatus ? `${r.reviewStatus}${r.reviewAgrees === false ? ' (disagrees)' : ''}` : '-';
      const other = [...r.assumptionCaseIds.map((id) => `${id} (assumption)`), ...r.blockedCaseIds.map((id) => `${id} (blocked)`)].join(', ') || '-';
      out.push(`| ${r.targetId} | ${r.status ?? '-'} | ${r.confirmedCaseIds.join(', ') || '-'} | ${other} | ${r.existingTestCaseIds.map((id) => `#${id}`).join(', ') || '-'} | ${review} | ${cell(r.reason ?? '-', 200)} |`);
    }
    out.push('', '### Existing test cases', '', '| Test case | Title | Steps retrieved | Reused by | Extended by |', '|---|---|---|---|---|');
    for (const e of input.coverage.existingCases) out.push(`| #${e.testCaseId} | ${cell(e.title ?? '?', 80)} | ${e.stepsRetrieved ? 'yes' : 'no'} | ${e.reusedBy.join(', ') || '-'} | ${e.extendedBy.join(', ') || '-'} |`);
    out.push('');
  }

  out.push('## Independent review', '', `Review status: **${input.reviewStatus}**`, '');
  if (input.review) {
    const r = input.review;
    const sev = (s: string): number => r.findings.filter((f) => f.severity === s).length;
    out.push(`${r.findings.length} findings: ${sev('major')} major, ${sev('minor')} minor, ${sev('info')} info.`, '');
    if (r.findings.length) {
      out.push('| ID | Severity | Kind | Cases | Targets | Finding | Proposed correction |', '|---|---|---|---|---|---|---|');
      for (const f of r.findings) {
        const cases = [...f.testCaseIds, ...f.existingTestCaseIds.map((id) => `#${id}`)].join(', ') || '-';
        out.push(`| ${f.findingId} | ${f.severity} | ${f.kind} | ${cases} | ${f.targetIds.join(', ') || '-'} | ${cell(f.description)}${f.sourceRefs.length ? ` (${cell(f.sourceRefs.map(refText).join('; '))})` : ''} | ${cell(f.correction ?? '-')} |`);
      }
      out.push('');
    }
    out.push('### Review summary', '', safe(r.summary), '');
    if (r.residualLimitations.length) out.push('### Residual limitations (reviewer)', '', ...r.residualLimitations.map((l) => `- ${safe(l)}`), '');
  } else {
    out.push('_No valid independent review is available for this run._', '');
  }

  out.push('## Validation', '');
  const count = (list: ValidationIssue[], s: string): number => list.filter((i) => i.severity === s).length;
  out.push(`Test design checks: ${count(input.designIssues, 'error')} error(s), ${count(input.designIssues, 'warning')} warning(s). Review checks: ${count(input.reviewIssues, 'error')} error(s), ${count(input.reviewIssues, 'warning')} warning(s). Passing these checks does not prove coverage is complete.`, '');
  out.push(...issueLines(input.designIssues));
  out.push(...issueLines(input.reviewIssues).map((l) => `${l} _(review)_`));
  out.push('', '## Limitations', '');
  if (input.packLimitations.length === 0) out.push('- _None recorded by the source pack._');
  out.push(...input.packLimitations.map((l) => `- ${safe(l)}`));
  if (run.artifactDir) out.push('', `Artifacts: ${run.artifactDir}`);
  return `${out.join('\n')}\n`;
}
