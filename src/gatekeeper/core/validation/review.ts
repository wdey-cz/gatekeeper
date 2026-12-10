import type { Analysis } from '../schemas/analysis';
import type { Dossier } from '../schemas/dossier';
import { Review } from '../schemas/review';
import type { TestDesign } from '../schemas/testDesign';
import { coverageTargets } from '../generate/sourcePack';
import { hasErrors, sourceRefChecker, zodIssues, type ValidationIssue } from './refs';

export interface ReviewValidation {
  valid: boolean;
  review: Review | null;
  issues: ValidationIssue[];
}

/** Checks that every case, target, existing case and source the reviewer cites actually exists. */
export function validateReview(raw: unknown, ctx: { dossier: Dossier; analysis: Analysis; design: TestDesign }): ReviewValidation {
  const parsed = Review.safeParse(raw);
  if (!parsed.success) return { valid: false, review: null, issues: zodIssues(parsed.error) };
  const review = parsed.data;
  const issues: ValidationIssue[] = [];
  const err = (path: string, message: string): void => { issues.push({ severity: 'error', path, message }); };
  const checkRef = sourceRefChecker(ctx.dossier, issues);

  if (review.rootId !== ctx.dossier.rootId) err('rootId', `Review rootId ${review.rootId} does not match story ${ctx.dossier.rootId}.`);
  const caseIds = new Set(ctx.design.testCases.map((c) => c.localCaseId));
  const targetIds = new Set(coverageTargets(ctx.analysis).map((t) => t.targetId));
  const existing = new Set(ctx.dossier.existingCoverage.map((e) => e.testCaseId));

  const findingIds = new Set<string>();
  review.findings.forEach((f, i) => {
    const where = `findings[${i}] ${f.findingId}`;
    if (findingIds.has(f.findingId)) err(where, `Duplicate finding ID ${f.findingId}.`);
    findingIds.add(f.findingId);
    for (const id of f.testCaseIds) if (!caseIds.has(id)) err(where, `Unknown test case ${id}.`);
    for (const id of f.targetIds) if (!targetIds.has(id)) err(where, `Unknown coverage target ${id}.`);
    for (const id of f.existingTestCaseIds) if (!existing.has(id)) err(where, `Existing test case ${id} is not in the dossier.`);
    f.sourceRefs.forEach((r, j) => checkRef(r, `${where}.sourceRefs[${j}]`));
  });

  const verdictTargets = new Set<string>();
  review.coverageVerdicts.forEach((v, i) => {
    const where = `coverageVerdicts[${i}] ${v.targetId}`;
    if (!targetIds.has(v.targetId)) err(where, `Unknown coverage target ${v.targetId}.`);
    if (verdictTargets.has(v.targetId)) err(where, `Duplicate verdict for ${v.targetId}.`);
    verdictTargets.add(v.targetId);
    for (const id of v.testCaseIds) if (!caseIds.has(id)) err(where, `Unknown test case ${id}.`);
  });
  for (const id of targetIds) {
    if (!verdictTargets.has(id)) issues.push({ severity: 'warning', path: 'coverageVerdicts', message: `Reviewer gave no verdict for ${id}.` });
  }
  return { valid: !hasErrors(issues), review, issues };
}
