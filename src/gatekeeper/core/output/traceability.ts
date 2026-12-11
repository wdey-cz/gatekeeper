import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { coverageTargets } from '../generate/sourcePack';
import { loadRun, type LoadedRun } from '../publish/runs';
import type { Analysis, SourceRef } from '../schemas/analysis';
import type { Review } from '../schemas/review';
import type { CoverageStatus, TestCase, TestDesign } from '../schemas/testDesign';
import { coverageConcerns, coverageRulesOf, isAssumptionDependent, isBlocked } from '../validation/testDesign';
import { APPENDIX_DIR, PLAN_FILE, FETCH_FILE } from './appendixArtifacts';
import { ArtifactRun } from './artifacts';

/**
 * Stage 3: deterministic requirement traceability.
 *
 * `traceability.json` joins the stored requirements (analysis.json), the generated cases
 * (test-cases.json), the independent review (review.json) and coverage.json into a forward map
 * (target -> cases), a reverse map (case -> targets) and a conservative coverage classification.
 * It is a supporting record in the appendix, never a canonical artifact, and it never calls a model.
 *
 * What it can and cannot say:
 * - Declared links are the generation model's assertions. A link, or two AI assessments that agree,
 *   is never enough for `full`; the case's source references must also corroborate the target's.
 * - `full` means "no deterministic evidence against coverage and every required check passed". It is not
 *   proof that a case really exercises the requirement; that judgement stays with a person.
 * - Traceability is not execution. A mapped case has no outcome.
 * - Nothing is copied from the requirements or the cases except IDs, source references and counts.
 */
export const TRACEABILITY_SCHEMA_VERSION = '1.0';
export const TRACEABILITY_RULE_SET = 'traceability-1';
export const TRACEABILITY_FILE = 'traceability.json';

export type CoverageClass = 'full' | 'partial' | 'uncovered' | 'review';
export type LinkBasis = 'declared' | 'declared+source-ref-corroborated';
type Corroboration = 'section' | 'field' | null;

/** Reasons that always send a target to human review. */
const HARD_REASONS = [
  'claim-without-linked-case', 'no-claim', 'blocked', 'assumption-only', 'requirement-not-explicit', 'claim-contradicts-links',
  'review-unavailable', 'no-review-verdict', 'review-disagrees', 'coverage-file-mismatch', 'review-finding',
] as const;
/** Reasons that stop `full` but leave an otherwise consistent `partial` as partial (flagged uncertain). */
const FULL_ONLY_REASONS = ['no-target-source-refs', 'source-refs-uncorroborated', 'no-expected-results'] as const;
export type TraceReason = (typeof HARD_REASONS)[number] | (typeof FULL_ONLY_REASONS)[number];

const sha256 = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');
const pct = (n: number, d: number): number | null => (d === 0 ? null : Math.round((n / d) * 1000) / 10);

/**
 * Source-reference corroboration. Same work item and field is required. When both references name a
 * section the sections must be equal (`section`); when either has none the match is only on the field
 * (`field`, weaker). Comments additionally need the same comment ID. Different sections never match.
 */
export function refMatch(a: SourceRef, b: SourceRef): Corroboration {
  if (a.workItemId !== b.workItemId || a.field !== b.field) return null;
  if (a.field === 'Comment' && a.commentId !== b.commentId) return null;
  if (a.section !== null && b.section !== null) return a.section === b.section ? 'section' : null;
  return 'field';
}

function corroboration(caseRefs: readonly SourceRef[], targetRefs: readonly SourceRef[]): Corroboration {
  let best: Corroboration = null;
  for (const c of caseRefs) {
    for (const t of targetRefs) {
      const m = refMatch(c, t);
      if (m === 'section') return 'section';
      if (m === 'field') best = 'field';
    }
  }
  return best;
}

/** At least one step with both a non-empty action and a non-empty expected result. */
const hasExpectedResults = (c: TestCase): boolean => c.steps.some((s) => s.action.trim() !== '' && s.expectedResult.trim() !== '');

export interface CoverageFileView {
  rows: Map<string, { generatedCaseIds: string[]; existingTestCaseIds: number[] }>;
}

/** Reads the fields traceability needs from a stored coverage.json; anything unexpected yields null. */
export function readCoverageFile(raw: unknown): CoverageFileView | null {
  const targets = (raw as { targets?: unknown } | null)?.targets;
  if (!Array.isArray(targets)) return null;
  const rows: CoverageFileView['rows'] = new Map();
  for (const t of targets as Array<Record<string, unknown>>) {
    if (typeof t?.targetId !== 'string' || !Array.isArray(t.generatedCaseIds) || !Array.isArray(t.existingTestCaseIds)) return null;
    rows.set(t.targetId, { generatedCaseIds: t.generatedCaseIds.map(String), existingTestCaseIds: t.existingTestCaseIds.filter((n): n is number => Number.isInteger(n)) });
  }
  return { rows };
}

export interface FileRef { file: string; sha256: string }
export interface TraceabilityInput {
  project: string;
  storyId: number;
  runId: string;
  recordedAt: string;
  analysis: Analysis;
  design: TestDesign;
  review: Review | null;
  manifest: Record<string, unknown>;
  coverage: CoverageFileView | null;
  inputs: Record<string, FileRef | null>;
}

export function buildTraceability(i: TraceabilityInput): Record<string, unknown> {
  const { analysis, design, review } = i;
  const rules = coverageRulesOf(i.manifest);
  const targets = coverageTargets(analysis);
  const targetIds = new Set(targets.map((t) => t.targetId));
  const claims = new Map(design.coverage.map((c) => [c.targetId, c]));
  const verdicts = new Map((review?.coverageVerdicts ?? []).map((v) => [v.targetId, v]));
  const caseById = new Map(design.testCases.map((c) => [c.localCaseId, c]));

  const rows = targets.map((t) => {
    const linked = design.testCases.filter((c) => c.requirementIds.includes(t.targetId) || c.scenarioIds.includes(t.targetId));
    const confirmed = linked.filter((c) => !isAssumptionDependent(c) && !isBlocked(c));
    const claim = claims.get(t.targetId) ?? null;
    const verdict = verdicts.get(t.targetId) ?? null;
    const stored = i.coverage?.rows.get(t.targetId) ?? null;
    const links = linked.map((c) => {
      const corr = corroboration(c.sourceRefs, t.sourceRefs);
      return {
        localCaseId: c.localCaseId,
        basis: (corr ? 'declared+source-ref-corroborated' : 'declared') as LinkBasis,
        corroboration: corr,
        confirmed: !isAssumptionDependent(c) && !isBlocked(c),
        blocked: isBlocked(c),
        assumptionDependent: isAssumptionDependent(c),
        hasExpectedResults: hasExpectedResults(c),
      };
    });
    const qualifying = links.filter((l) => l.confirmed && l.hasExpectedResults && l.corroboration !== null);
    const findings = (review?.findings ?? []).filter((f) => (f.severity === 'major' || f.severity === 'minor')
      && (f.targetIds.includes(t.targetId) || f.testCaseIds.some((id) => linked.some((c) => c.localCaseId === id))));

    const reasons: TraceReason[] = [];
    const add = (r: TraceReason, when: boolean): void => { if (when && !reasons.includes(r)) reasons.push(r); };
    add('no-claim', claim === null);
    add('claim-without-linked-case', linked.length === 0 && (claim?.status === 'covered' || claim?.status === 'partial'));
    add('blocked', claim?.status === 'blocked' || (linked.length > 0 && confirmed.length === 0 && linked.some(isBlocked)));
    add('assumption-only', linked.length > 0 && confirmed.length === 0 && !linked.some(isBlocked) && linked.some(isAssumptionDependent));
    add('requirement-not-explicit', t.kind === 'requirement' && (t.classification === 'assumed' || t.classification === 'unknown'));
    add('claim-contradicts-links', claim?.status === 'uncovered' && confirmed.length > 0);
    if (linked.length > 0 || claim?.status === 'covered' || claim?.status === 'partial') {
      add('review-unavailable', review === null);
      add('no-review-verdict', review !== null && verdict === null);
      add('review-disagrees', verdict !== null && claim !== null && verdict.status !== claim.status);
    }
    add('coverage-file-mismatch', stored !== null && JSON.stringify([...stored.generatedCaseIds].sort()) !== JSON.stringify(linked.map((c) => c.localCaseId).sort()));
    add('review-finding', findings.length > 0);
    if (confirmed.length > 0) {
      add('no-target-source-refs', t.sourceRefs.length === 0);
      add('no-expected-results', !links.some((l) => l.confirmed && l.hasExpectedResults));
      add('source-refs-uncorroborated', t.sourceRefs.length > 0 && qualifying.length === 0 && links.some((l) => l.confirmed && l.hasExpectedResults));
    }

    const hard = reasons.some((r) => (HARD_REASONS as readonly string[]).includes(r));
    const fullOnly = reasons.some((r) => (FULL_ONLY_REASONS as readonly string[]).includes(r));
    let coverageClass: CoverageClass;
    if (linked.length === 0 && claim?.status === 'uncovered') coverageClass = 'uncovered';
    else if (hard) coverageClass = 'review';
    else if (claim?.status === 'covered') coverageClass = fullOnly ? 'review' : 'full';
    else if (claim?.status === 'partial') coverageClass = 'partial';
    else coverageClass = 'review';

    return {
      targetId: t.targetId,
      kind: t.kind,
      classification: t.classification,
      scope: t.scope,
      inDenominator: t.scope !== 'out',
      sourceRefs: t.sourceRefs,
      claimedStatus: (claim?.status ?? null) as CoverageStatus | null,
      reviewStatus: (verdict?.status ?? null) as CoverageStatus | null,
      reviewAgrees: claim && verdict ? claim.status === verdict.status : null,
      coverageClass,
      uncertain: coverageClass === 'review' || (coverageClass === 'partial' && fullOnly),
      reasons,
      reviewFindingIds: findings.map((f) => f.findingId),
      cases: links,
      existingTestCaseIds: stored?.existingTestCaseIds ?? [],
    };
  });

  // Reverse traceability: case -> targets, suggested links and orphans.
  const targetOf = new Map(rows.map((r) => [r.targetId, r]));
  const cases = design.testCases.map((c) => {
    const declared = [...c.requirementIds, ...c.scenarioIds];
    const known = declared.filter((id) => targetIds.has(id));
    const unknown = declared.filter((id) => !targetIds.has(id));
    const suggested = targets
      .filter((t) => !declared.includes(t.targetId) && c.sourceRefs.some((cr) => t.sourceRefs.some((tr) => refMatch(cr, tr) === 'section')))
      .map((t) => t.targetId);
    const flags: string[] = [];
    if (isBlocked(c)) flags.push('blocked');
    if (isAssumptionDependent(c)) flags.push('assumption-dependent');
    if (c.steps.length === 0) flags.push('no-steps');
    else if (!hasExpectedResults(c)) flags.push('no-expected-results');
    if (c.disposition !== 'new') flags.push(`disposition-${c.disposition}`);
    if (unknown.length > 0) flags.push('unknown-target-id');
    if (known.length > 0 && known.every((id) => targetOf.get(id)?.inDenominator === false)) flags.push('only-out-of-scope-targets');
    return {
      localCaseId: c.localCaseId,
      disposition: c.disposition,
      blocked: isBlocked(c),
      assumptionDependent: isAssumptionDependent(c),
      targets: known.map((id) => ({ targetId: id, basis: (targetOf.get(id)!.cases.find((l) => l.localCaseId === c.localCaseId)?.basis ?? 'declared') as LinkBasis })),
      unknownTargetIds: unknown,
      suggestedTargets: suggested,
      orphan: known.length === 0,
      flags,
    };
  });

  const counted = rows.filter((r) => r.inDenominator);
  const counts = { full: 0, partial: 0, uncovered: 0, review: 0 };
  for (const r of counted) counts[r.coverageClass] += 1;
  const n = counted.length;
  const ids = (cls: CoverageClass): string[] => rows.filter((r) => r.coverageClass === cls).map((r) => r.targetId);

  return {
    schemaVersion: TRACEABILITY_SCHEMA_VERSION,
    kind: 'requirement-traceability',
    project: i.project,
    storyId: i.storyId,
    runId: i.runId,
    recordedAt: i.recordedAt,
    basis: {
      ruleSet: TRACEABILITY_RULE_SET,
      coverageRulesRecorded: rules,
      note: 'Derived deterministically from stored records; no model is called. Mapped is not passed: traceability says nothing about execution. '
        + 'Full means every required check passed and no evidence contradicts coverage, not proof that a case exercises the requirement. '
        + 'Requirement and case text are not copied here; join by ID with the canonical files.',
    },
    inputs: i.inputs,
    reviewAvailable: review !== null,
    // Concerns under newer coverage rules than the run was validated with. Reported, never applied: the stored design is not reclassified.
    currentRuleConcerns: coverageConcerns(design, analysis, rules),
    targets: rows,
    cases,
    gaps: {
      uncoveredTargetIds: ids('uncovered'),
      needsReviewTargetIds: ids('review'),
      orphanCaseIds: cases.filter((c) => c.orphan).map((c) => c.localCaseId),
      suggestedLinkCaseIds: cases.filter((c) => c.suggestedTargets.length > 0).map((c) => c.localCaseId),
    },
    summary: {
      targetsTotal: rows.length,
      inDenominator: n,
      outOfScopeExcluded: rows.length - n,
      counts,
      percent: {
        full: pct(counts.full, n),
        fullOrPartial: pct(counts.full + counts.partial, n),
        uncovered: pct(counts.uncovered, n),
        needsReview: pct(counts.review, n),
      },
    },
  };
}

const fileRef = (dir: string, name: string, known?: string): FileRef | null => {
  const p = path.join(dir, name);
  return existsSync(p) ? { file: name, sha256: known ?? sha256(readFileSync(p)) } : null;
};

export interface TraceabilityOptions { now?: () => Date }

/**
 * Builds and writes `<artifactRoot>/appendix/<story>/<run>/traceability.json` for one stored run. The run
 * is loaded through `loadRun`, which verifies the manifest hashes and refuses an invalid design. The
 * file is written once: an existing traceability.json is never replaced, and no other appendix file or
 * canonical file is touched.
 */
export function writeTraceability(artifactRoot: string, storyId: number, runId: string, options: TraceabilityOptions = {}): { file: string; sha256: string } {
  const run: LoadedRun = loadRun(artifactRoot, storyId, runId);
  const verified = new Map(run.integrity.map((x) => [x.name, x.actual]));
  const coverageRaw = existsSync(path.join(run.dir, 'coverage.json')) ? JSON.parse(readFileSync(path.join(run.dir, 'coverage.json'), 'utf8')) as unknown : null;
  const appendixDir = path.join(artifactRoot, APPENDIX_DIR, String(storyId), runId);
  const record = buildTraceability({
    project: typeof run.manifest.gatekeeperProject === 'string' ? run.manifest.gatekeeperProject : 'sm1',
    storyId,
    runId,
    recordedAt: (options.now ?? (() => new Date()))().toISOString(),
    analysis: run.analysis,
    design: run.design,
    review: run.review,
    manifest: run.manifest,
    coverage: readCoverageFile(coverageRaw),
    inputs: {
      testCases: fileRef(run.dir, 'test-cases.json', verified.get('test-cases.json')),
      analysis: fileRef(run.dir, 'analysis.json', verified.get('analysis.json')),
      coverage: fileRef(run.dir, 'coverage.json', verified.get('coverage.json')),
      review: fileRef(run.dir, 'review.json', verified.get('review.json')),
      discovery: fileRef(run.dir, 'discovery.json', verified.get('discovery.json')),
      appendixPlan: fileRef(appendixDir, PLAN_FILE),
      appendixFetch: fileRef(appendixDir, FETCH_FILE),
    },
  });
  const appendix = new ArtifactRun(path.join(artifactRoot, APPENDIX_DIR), storyId, runId);
  // The folder may already hold the Stage 2 records (kept untouched) or may not exist (a run that predates Stage 2).
  mkdirSync(appendix.dir, { recursive: true });
  if (existsSync(path.join(appendix.dir, TRACEABILITY_FILE))) throw new Error(`${TRACEABILITY_FILE} already exists for run ${runId}; it is never overwritten.`);
  const written = appendix.writeJson(TRACEABILITY_FILE, record);
  return { file: TRACEABILITY_FILE, sha256: written.sha256 };
}
