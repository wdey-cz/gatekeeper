import type { Analysis } from '../schemas/analysis';
import type { Dossier } from '../schemas/dossier';
import { TestDesign, type CoverageClaim, type TestCase } from '../schemas/testDesign';
import { coverageTargets } from '../generate/sourcePack';
import { sameAssumption } from '../review/derive';
import { hasErrors, sourceRefChecker, zodIssues, type ValidationIssue } from './refs';

export interface TestDesignValidation {
  valid: boolean;
  design: TestDesign | null;
  issues: ValidationIssue[];
}

/**
 * Coverage-claim rule versions (R.7B.4). A design is validated under the rules it was generated with:
 * - 1: covered needs a confirmed unblocked case; partial needs any unblocked case, so a target supported
 *   only by assumption-dependent cases could be claimed partial.
 * - 2: covered and partial both need at least one confirmed (not assumption-dependent) unblocked case.
 *   Assumption-dependent cases stay candidates; a target they alone support is uncovered (or blocked,
 *   for an explicit scenario), and linking candidates to an uncovered target is not a contradiction.
 * Runs record the version in `manifest.stages.generate.coverageRules`; a run without it predates R.7B.4
 * and was generated under version 1. Historical designs are never re-validated under version 2: their
 * version-2 concerns are reported separately by `coverageConcerns` and are not validity errors.
 */
export const COVERAGE_RULES_VERSIONS = [1, 2] as const;
export type CoverageRulesVersion = (typeof COVERAGE_RULES_VERSIONS)[number];
export const CURRENT_COVERAGE_RULES: CoverageRulesVersion = 2;

/** The coverage rules a run was generated under: the recorded version, or 1 for runs before R.7B.4. */
export function coverageRulesOf(manifest: unknown): CoverageRulesVersion {
  const v = (manifest as { stages?: { generate?: { coverageRules?: unknown } } } | null)?.stages?.generate?.coverageRules;
  return v === 2 ? 2 : 1;
}

export interface TestDesignContext {
  dossier: Dossier;
  analysis: Analysis;
  maxTestCases: number;
  /** SM1_ALLOW_TICKET_VALUES (kept for callers; numeric identifiers are never refused for their length since 2026-12-12). */
  allowTicketValues?: boolean;
  /** Defaults to the current rules; pass `coverageRulesOf(manifest)` for a stored run. */
  coverageRules?: CoverageRulesVersion;
}

/**
 * A local generated-case identifier (TC-001). Local IDs exist only inside one run: once a case is
 * published, a reference such as "see TC-005" points at nothing in Azure DevOps.
 */
export const LOCAL_CASE_REFERENCE = /\bTC-\d{3}\b/g;

/** The whole TC-nnn tokens in a text, each once. */
export const localReferencesIn = (text: string): string[] => [...new Set(text.match(LOCAL_CASE_REFERENCE) ?? [])];

/**
 * Local case references in the case text, by field. Structured IDs, coverage, findings, disposition
 * metadata and provenance are never scanned.
 * - 'design' (generation validation): title, objective, preconditions, test data descriptions, step
 *   actions and expected results.
 * - 'create' (publication of a new case): everything a created work item carries — the design fields plus
 *   test data names and values, blockers and assumptions, which the description publishes.
 * - 'extend' (publication of an update): the steps only, because extend replaces only the steps.
 */
export function localCaseReferences(c: TestCase, scope: 'design' | 'create' | 'extend' = 'design'): Array<{ field: string; reference: string }> {
  const out: Array<{ field: string; reference: string }> = [];
  const scan = (field: string, text: string | null): void => {
    for (const reference of localReferencesIn(text ?? '')) out.push({ field, reference });
  };
  if (scope !== 'extend') {
    scan('title', c.title);
    scan('objective', c.objective);
    c.preconditions.forEach((p, i) => scan(`preconditions[${i}]`, p));
    c.testData.forEach((d, i) => {
      if (scope === 'create') scan(`testData[${i}].name`, d.name);
      scan(`testData[${i}].description`, d.description);
      if (scope === 'create') scan(`testData[${i}].value`, d.value);
    });
  }
  c.steps.forEach((st, i) => { scan(`steps[${i}].action`, st.action); scan(`steps[${i}].expectedResult`, st.expectedResult); });
  if (scope === 'create') {
    c.blockers.forEach((b, i) => scan(`blockers[${i}]`, b));
    c.assumptionDependencies.forEach((a, i) => scan(`assumptionDependencies[${i}]`, a));
  }
  return out;
}

/** Numeric IDs that legitimately appear in cases: work items, comments, plan, suites and test points. */
export function knownAdoIds(dossier: Dossier): Set<string> {
  const ids = new Set<number>();
  for (const i of dossier.items) {
    ids.add(i.id);
    for (const c of i.comments) ids.add(c.id);
  }
  for (const e of dossier.existingCoverage) {
    ids.add(e.testCaseId);
    for (const s of e.suites) { ids.add(s.suiteId); s.testPointIds.forEach((p) => ids.add(p)); }
  }
  for (const s of dossier.suites) ids.add(s.suiteId);
  for (const c of dossier.suiteCases) c.testPointIds.forEach((p) => ids.add(p));
  if (dossier.testPlan) ids.add(dossier.testPlan.planId);
  for (const o of dossier.completeness.omittedIds) ids.add(o.id);
  return new Set([...ids].map(String));
}

/** Digit runs of six or more digits. No validator refuses them any more (owner decision 2026-12-12); kept for compatibility. */
export const IDENTIFIER_RUN = /(?<![\d.])\d{6,}(?![\d.])/g;

const norm = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/** Expected results that cannot be observed or checked. Flagged as warnings for the reviewer. */
const VAGUE_EXPECTED = /^(it )?(works|should work|works (as expected|correctly|properly|fine)|as expected|no (issues|errors)|(is )?(correct|ok|fine|successful))\.?$/i;

/** Patterns that suggest real personal data rather than placeholders. */
export const SENSITIVE_PATTERNS: Array<{ re: RegExp; label: string }> = [
  { re: /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i, label: 'e-mail address' },
  { re: /\b\d{3}-\d{2}-\d{4}\b/, label: 'SSN-like number' },
  { re: /\b(?:\+?1[ -.]?)?\(?\d{3}\)?[ -.]\d{3}[ -.]\d{4}\b/, label: 'phone number' },
  { re: /\b(password|passwd|pwd)\s*[:=]\s*\S+/i, label: 'credential' },
];

export const PLACEHOLDER = /^(<[^<>]+>|\{\{[^{}]+\}\})$/;

export const isAssumptionDependent = (c: TestCase): boolean => c.assumptionDependencies.length > 0;
export const isBlocked = (c: TestCase): boolean => c.blockers.length > 0;

function caseText(c: TestCase): string {
  return [c.title, c.objective, ...c.preconditions, ...c.steps.flatMap((s) => [s.action, s.expectedResult]), ...c.testData.map((d) => `${d.description} ${d.value ?? ''}`)].join('\n');
}

/**
 * Deterministic checks on the generation output: schema, story/revision identity, sequential local IDs,
 * coverage IDs, source references, dispositions against retrieved existing cases, coverage claims
 * consistent with the cases, duplicates and sensitive data. Passing does not prove coverage is complete.
 */
export function validateTestDesign(raw: unknown, ctx: TestDesignContext): TestDesignValidation {
  const parsed = TestDesign.safeParse(raw);
  if (!parsed.success) return { valid: false, design: null, issues: zodIssues(parsed.error) };
  const design = parsed.data;
  const { dossier, analysis } = ctx;
  const issues: ValidationIssue[] = [];
  const err = (path: string, message: string): void => { issues.push({ severity: 'error', path, message }); };
  const warn = (path: string, message: string): void => { issues.push({ severity: 'warning', path, message }); };
  const checkRef = sourceRefChecker(dossier, issues);

  if (design.rootId !== dossier.rootId) err('rootId', `Test design rootId ${design.rootId} does not match story ${dossier.rootId}.`);
  if (design.rootRevision !== dossier.rootRevision) {
    err('rootRevision', `Stale input: test design was produced for revision ${design.rootRevision ?? 'null'} but the dossier holds revision ${dossier.rootRevision ?? 'null'}.`);
  }
  if (design.testCases.length === 0) err('testCases', 'No test cases were produced.');
  if (design.testCases.length > ctx.maxTestCases) err('testCases', `${design.testCases.length} test cases exceed the configured limit of ${ctx.maxTestCases}.`);

  const targets = coverageTargets(analysis);
  const targetIds = new Set(targets.map((t) => t.targetId));
  const scenarioIds = new Set(analysis.scenarios.map((s) => s.scenarioId));
  const requirementIds = new Set(analysis.requirements.map((r) => r.localId));
  const existing = new Map(dossier.existingCoverage.map((e) => [e.testCaseId, e]));
  const rootProduct = dossier.items.find((i) => i.id === dossier.rootId)?.product ?? null;

  const titles = new Map<string, string>();
  const stepSignatures = new Map<string, string>();
  const reuseCount = new Map<number, string[]>();
  design.testCases.forEach((c, i) => {
    const where = `testCases[${i}] ${c.localCaseId}`;
    const expectedId = `TC-${String(i + 1).padStart(3, '0')}`;
    if (c.localCaseId !== expectedId) err(where, `Local case IDs must be sequential; expected ${expectedId}, got ${c.localCaseId}.`);

    if (c.requirementIds.length === 0 && c.scenarioIds.length === 0) err(where, 'Case is not linked to any requirement or scenario ID.');
    for (const id of c.requirementIds) if (!requirementIds.has(id)) err(where, `Unknown requirement ID ${id}.`);
    for (const id of c.scenarioIds) if (!scenarioIds.has(id)) err(where, `Unknown scenario ID ${id}.`);

    c.sourceRefs.forEach((r, j) => checkRef(r, `${where}.sourceRefs[${j}]`));
    if (!isAssumptionDependent(c) && c.sourceRefs.length === 0) err(where, 'Confirmed case has no source reference; explicit expected behavior must be sourced.');

    if (c.disposition === 'new') {
      if (c.existingTestCaseIds.length > 0) err(where, 'A new case must not list existing test case IDs; use reuse or extend instead.');
    } else {
      if (c.existingTestCaseIds.length === 0) err(where, `Disposition "${c.disposition}" requires at least one existing test case ID.`);
      for (const id of c.existingTestCaseIds) {
        const e = existing.get(id);
        if (!e) err(where, `Existing test case ${id} was not found linked to the story or in a listed suite.`);
        else if (!e.stepsRetrieved) err(where, `Existing test case ${id} was not retrieved with steps, so it cannot be compared semantically for ${c.disposition}.`);
        if (c.disposition === 'reuse') reuseCount.set(id, [...(reuseCount.get(id) ?? []), c.localCaseId]);
      }
    }

    if (c.disposition !== 'reuse' && c.steps.length === 0) err(where, `A ${c.disposition} case needs at least one step.`);
    if (c.steps.length > 0 && !c.steps.some((s) => s.expectedResult.trim() !== '')) err(where, 'No step has an expected result.');
    c.steps.forEach((s, j) => {
      if (s.expectedResult.trim() !== '' && VAGUE_EXPECTED.test(s.expectedResult.trim())) {
        warn(`${where}.steps[${j}]`, `Expected result "${s.expectedResult}" is not observable.`);
      }
    });

    c.testData.forEach((d, j) => {
      if (d.sensitive && (d.source !== 'placeholder' || (d.value !== null && !PLACEHOLDER.test(d.value)))) {
        err(`${where}.testData[${j}]`, `Sensitive test data "${d.name}" must use source "placeholder" with a <placeholder> value or null.`);
      }
    });
    const text = caseText(c);
    // Personal data and credentials are refused. Numbers are never refused for their length (owner decision 2026-12-12):
    // patient IDs, MRNs, appointment and work item IDs and other test data identifiers stay exactly as written.
    for (const { re, label } of SENSITIVE_PATTERNS) if (re.test(text)) err(where, `Possible sensitive data (${label}) in case text; use a placeholder.`);

    // Local references are not rejected (the design stays valid) and never rewritten: a person corrects them.
    for (const { field, reference } of localCaseReferences(c)) {
      warn(`${where}.${field}`, `Local case reference ${reference} in ${field}: local IDs do not exist in Azure DevOps once published; describe the dependency instead.`);
    }

    if (rootProduct && norm(c.product) !== norm(rootProduct)) warn(where, `Product "${c.product}" differs from the story product "${rootProduct}".`);
    if (isAssumptionDependent(c) && c.priority === 1) warn(where, 'Assumption-dependent candidate has priority 1.');
    // Review links an answer to a case only through the exact wording (or a person's link), so a reworded analysis assumption is reported.
    c.assumptionDependencies.forEach((d, i) => {
      if (!analysis.assumptions.some((a) => sameAssumption(a.text, d))) warn(`${where}.assumptionDependencies[${i}]`, `Assumption "${d.length > 120 ? `${d.slice(0, 117)}...` : d}" does not repeat an analysis assumption word for word. Review lists it as a case assumption of its own; when it is an analysis assumption, copy that assumption's exact text.`);
    });

    const title = norm(c.title);
    if (titles.has(title)) warn(where, `Same title as ${titles.get(title)}.`);
    else titles.set(title, c.localCaseId);
    if (c.steps.length > 0) {
      const signature = c.steps.map((s) => `${norm(s.action)}=>${norm(s.expectedResult)}`).join('|');
      if (stepSignatures.has(signature)) err(where, `Duplicate case: identical steps to ${stepSignatures.get(signature)}.`);
      else stepSignatures.set(signature, c.localCaseId);
    }
    if (c.disposition === 'new') {
      for (const e of dossier.existingCoverage) {
        if (e.title && norm(e.title) === title) warn(where, `New case has the same title as existing test case ${e.testCaseId}; confirm it is not a duplicate.`);
      }
    }
  });
  for (const [id, cases] of reuseCount) if (cases.length > 1) warn('testCases', `Existing test case ${id} is reused by several proposed cases (${cases.join(', ')}).`);

  // Coverage claims must name every target exactly once and agree with the cases that link to it.
  const rules = ctx.coverageRules ?? CURRENT_COVERAGE_RULES;
  const seen = new Set<string>();
  design.coverage.forEach((claim, i) => {
    const where = `coverage[${i}] ${claim.targetId}`;
    if (!targetIds.has(claim.targetId)) { err(where, `Unknown coverage target ${claim.targetId}.`); return; }
    if (seen.has(claim.targetId)) { err(where, `Duplicate coverage entry for ${claim.targetId}.`); return; }
    seen.add(claim.targetId);
    const target = targets.find((t) => t.targetId === claim.targetId);
    for (const issue of claimIssues(claim, design.testCases, target?.kind ?? 'requirement', target?.scope ?? null, rules)) {
      if (issue.severity === 'error') err(where, issue.message); else warn(where, issue.message);
    }
  });
  for (const t of targets) if (!seen.has(t.targetId)) err('coverage', `Coverage target ${t.targetId} has no coverage entry.`);

  return { valid: !hasErrors(issues), design, issues };
}

/** The cases that link to a target, split by what they can support. */
export function linkedCases(cases: readonly TestCase[], targetId: string): { linked: TestCase[]; confirmed: TestCase[]; assumption: TestCase[]; blocked: TestCase[] } {
  const linked = cases.filter((c) => c.requirementIds.includes(targetId) || c.scenarioIds.includes(targetId));
  return {
    linked,
    confirmed: linked.filter((c) => !isBlocked(c) && !isAssumptionDependent(c)),
    assumption: linked.filter((c) => !isBlocked(c) && isAssumptionDependent(c)),
    blocked: linked.filter(isBlocked),
  };
}

function claimIssues(
  claim: CoverageClaim, cases: readonly TestCase[], kind: 'scenario' | 'requirement', scope: string | null, rules: CoverageRulesVersion,
): Array<{ severity: 'error' | 'warning'; message: string }> {
  const out: Array<{ severity: 'error' | 'warning'; message: string }> = [];
  const { linked, confirmed, assumption } = linkedCases(cases, claim.targetId);
  const ids = (cs: TestCase[]): string => cs.map((c) => c.localCaseId).join(', ');
  const supported = claim.status === 'covered' || claim.status === 'partial';
  if (supported && confirmed.length + assumption.length === 0) {
    out.push({ severity: 'error', message: `Claimed ${claim.status}, but no unblocked case links to ${claim.targetId}.` });
  } else if (claim.status === 'covered' && confirmed.length === 0) {
    out.push({ severity: 'error', message: `Claimed covered, but only assumption-dependent cases link to ${claim.targetId}; an assumption cannot confirm coverage.` });
  } else if (rules >= 2 && claim.status === 'partial' && confirmed.length === 0) {
    out.push({ severity: 'error', message: `Claimed partial, but only assumption-dependent cases (${ids(assumption)}) link to ${claim.targetId}; an assumption cannot confirm partial coverage. Mark it ${kind === 'scenario' ? 'blocked' : 'uncovered'} with a reason and keep the cases as candidates.` });
  }
  if (claim.status === 'blocked' && confirmed.length > 0) out.push({ severity: 'warning', message: `Marked blocked although unblocked confirmed cases (${ids(confirmed)}) link to it.` });
  if (claim.status === 'uncovered' && (rules >= 2 ? confirmed.length > 0 : linked.length > 0)) {
    out.push({ severity: 'warning', message: `Marked uncovered although ${ids(rules >= 2 ? confirmed : linked)} link to it.` });
  }
  if (claim.status === 'uncovered') {
    if (kind === 'scenario') out.push({ severity: 'error', message: `Explicit scenario ${claim.targetId} is uncovered; it must be addressed or marked blocked with a reason.` });
    else if (scope === 'in') out.push({ severity: 'warning', message: `In-scope requirement ${claim.targetId} is an explicit coverage gap: ${claim.reason}` });
  }
  return out;
}

export interface CoverageConcern {
  targetId: string;
  status: CoverageClaim['status'];
  concern: string;
}

/**
 * Claims that the current coverage rules would reject, for a design generated under older rules. These
 * are review concerns, not validity errors: the design stays valid under the rules it was generated with.
 * Empty when the design's own rules are the current ones (its validation already applied them).
 */
export function coverageConcerns(design: TestDesign, analysis: Analysis, designRules: CoverageRulesVersion): CoverageConcern[] {
  if (designRules >= CURRENT_COVERAGE_RULES) return [];
  const targets = new Map(coverageTargets(analysis).map((t) => [t.targetId, t]));
  const out: CoverageConcern[] = [];
  for (const claim of design.coverage) {
    const target = targets.get(claim.targetId);
    if (!target) continue;
    const before = new Set(claimIssues(claim, design.testCases, target.kind, target.scope, designRules).filter((i) => i.severity === 'error').map((i) => i.message));
    for (const issue of claimIssues(claim, design.testCases, target.kind, target.scope, CURRENT_COVERAGE_RULES)) {
      if (issue.severity === 'error' && !before.has(issue.message)) out.push({ targetId: claim.targetId, status: claim.status, concern: issue.message });
    }
  }
  return out;
}
