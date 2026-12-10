import type { Analysis } from '../schemas/analysis';
import type { Dossier } from '../schemas/dossier';
import type { Review } from '../schemas/review';
import type { CoverageStatus, TestDesign } from '../schemas/testDesign';
import { isAssumptionDependent, isBlocked } from '../validation/testDesign';
import { coverageTargets, type CoverageTarget } from './sourcePack';

export const COVERAGE_SCHEMA_VERSION = '1.0';

export interface CoverageRow extends Omit<CoverageTarget, 'sourceRefs'> {
  /** Status claimed by the generation pass, with its reason. */
  status: CoverageStatus | null;
  reason: string | null;
  /** Derived deterministically from the cases' requirementIds/scenarioIds. */
  generatedCaseIds: string[];
  confirmedCaseIds: string[];
  assumptionCaseIds: string[];
  blockedCaseIds: string[];
  /** Existing ADO cases: reused/extended by linked cases, or assessed as covering the scenario in the analysis. */
  existingTestCaseIds: number[];
  reviewStatus: CoverageStatus | null;
  reviewComment: string | null;
  reviewAgrees: boolean | null;
}

export interface CoverageMatrix {
  schemaVersion: typeof COVERAGE_SCHEMA_VERSION;
  rootId: number;
  rootRevision: number | null;
  targets: CoverageRow[];
  existingCases: Array<{ testCaseId: number; title: string | null; stepsRetrieved: boolean; reusedBy: string[]; extendedBy: string[] }>;
  totals: Record<CoverageStatus | 'unassessed', number>;
  note: string;
}

/** Builds coverage.json from the validated design; links are computed here, not taken from model claims. */
export function buildCoverageMatrix(dossier: Dossier, analysis: Analysis, design: TestDesign, review: Review | null): CoverageMatrix {
  const assessedExisting = new Map<string, number[]>();
  for (const e of analysis.existingCoverage) {
    for (const sid of e.coversScenarioIds) assessedExisting.set(sid, [...(assessedExisting.get(sid) ?? []), e.testCaseId]);
  }
  const rows = coverageTargets(analysis).map(({ sourceRefs: _r, ...t }): CoverageRow => {
    const linked = design.testCases.filter((c) => c.requirementIds.includes(t.targetId) || c.scenarioIds.includes(t.targetId));
    const claim = design.coverage.find((c) => c.targetId === t.targetId) ?? null;
    const verdict = review?.coverageVerdicts.find((v) => v.targetId === t.targetId) ?? null;
    const existing = new Set<number>([...linked.filter((c) => c.disposition !== 'new').flatMap((c) => c.existingTestCaseIds), ...(assessedExisting.get(t.targetId) ?? [])]);
    return {
      ...t,
      status: claim?.status ?? null,
      reason: claim?.reason ?? null,
      generatedCaseIds: linked.map((c) => c.localCaseId),
      confirmedCaseIds: linked.filter((c) => !isAssumptionDependent(c) && !isBlocked(c)).map((c) => c.localCaseId),
      assumptionCaseIds: linked.filter(isAssumptionDependent).map((c) => c.localCaseId),
      blockedCaseIds: linked.filter(isBlocked).map((c) => c.localCaseId),
      existingTestCaseIds: [...existing].sort((a, b) => a - b),
      reviewStatus: verdict?.status ?? null,
      reviewComment: verdict?.comment ?? null,
      reviewAgrees: verdict && claim ? verdict.status === claim.status : null,
    };
  });
  const totals: CoverageMatrix['totals'] = { covered: 0, partial: 0, uncovered: 0, blocked: 0, unassessed: 0 };
  for (const r of rows) totals[r.status ?? 'unassessed'] += 1;
  return {
    schemaVersion: COVERAGE_SCHEMA_VERSION,
    rootId: dossier.rootId,
    rootRevision: dossier.rootRevision,
    targets: rows,
    existingCases: dossier.existingCoverage.map((e) => ({
      testCaseId: e.testCaseId,
      title: e.title,
      stepsRetrieved: e.stepsRetrieved,
      reusedBy: design.testCases.filter((c) => c.disposition === 'reuse' && c.existingTestCaseIds.includes(e.testCaseId)).map((c) => c.localCaseId),
      extendedBy: design.testCases.filter((c) => c.disposition === 'extend' && c.existingTestCaseIds.includes(e.testCaseId)).map((c) => c.localCaseId),
    })),
    totals,
    note: 'Statuses are model judgements checked for consistency with the case links. Schema and link checks do not prove coverage is complete.',
  };
}
