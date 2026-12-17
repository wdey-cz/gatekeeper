import type { Dossier } from '../schemas/dossier';
import type { TestCase } from '../schemas/testDesign';

/**
 * The steps of the existing Azure DevOps test cases a `reuse` (or `extend`) case refers to, read from the dossier that the run already harvested.
 * Display and export data only: the result is never written into the case, the design or the dossier, so no content hash, approval or publication
 * record changes. This is the same source `renderCases.ts` uses for the Markdown rendering (`dossier.items[].steps`); nothing is fetched.
 */
export interface ExistingCaseSteps {
  id: number;
  title: string | null;
  /** The harvested steps, or null when the case's steps were not retrieved. */
  steps: Array<{ action: string; expectedResult: string }> | null;
  /** The harvest recorded shared-step references (`<compref>`) that it did not expand, so `steps` is incomplete. */
  sharedStepsNotExpanded: boolean;
}
export type ExistingCases = ReadonlyMap<number, ExistingCaseSteps>;

/** The harvest's own wording (ado/steps.ts), recorded in the item's notes. */
const SHARED_NOT_EXPANDED = /shared-step reference\(s\) that were not expanded/i;

export function existingCasesOf(dossier: Dossier | null): ExistingCases {
  const out = new Map<number, ExistingCaseSteps>();
  for (const i of dossier?.items ?? []) {
    if (i.type !== null && i.type !== 'Test Case') continue;
    out.set(i.id, {
      id: i.id, title: i.title,
      steps: i.steps ? i.steps.map((s) => ({ action: s.action, expectedResult: s.expectedResult })) : null,
      sharedStepsNotExpanded: i.notes.some((n) => SHARED_NOT_EXPANDED.test(n)),
    });
  }
  return out;
}

export interface ResolvedExisting {
  id: number;
  title: string | null;
  steps: Array<{ action: string; expectedResult: string }>;
  /** Why the steps cannot be relied on, or null. A non-null problem means nothing may be exported or shown as complete for this case. */
  problem: string | null;
}

/** One entry per referenced existing case, in the case's own order. */
export function resolveExistingSteps(c: Pick<TestCase, 'existingTestCaseIds'>, existing: ExistingCases | undefined): ResolvedExisting[] {
  return c.existingTestCaseIds.map((id) => {
    const e = existing?.get(id);
    if (!e) return { id, title: null, steps: [], problem: `existing case #${id} is not in the run's dossier, so its steps are not available` };
    if (e.steps === null) return { id, title: e.title, steps: [], problem: `the steps of existing case #${id} were not retrieved` };
    if (e.steps.length === 0) return { id, title: e.title, steps: [], problem: `existing case #${id} has no steps in the dossier` };
    if (e.sharedStepsNotExpanded) return { id, title: e.title, steps: e.steps, problem: `existing case #${id} contains shared steps that were not expanded, so its steps are incomplete` };
    return { id, title: e.title, steps: e.steps, problem: null };
  });
}

/** A reuse case has no steps of its own: Execute needs the existing case's steps. */
export const needsReusedSteps = (c: { case: Pick<TestCase, 'disposition' | 'steps'> }): boolean => c.case.disposition === 'reuse' && c.case.steps.length === 0;

export interface UnresolvedReuse { localCaseId: string; reason: string }

/**
 * The approved cases as Execute sees them: a `reuse` case without steps of its own gets the steps of the ONE existing case it refers to, so planning,
 * generation, healing and the run all use the same list (and the same `TC-nnn.S<step>` expected-result IDs). It is an in-memory copy: revision,
 * content hash, approval and disposition are untouched, and nothing is written. A reuse case that names none or several existing cases, or whose
 * steps are missing, not retrieved, empty or incomplete (shared steps), is returned in `unresolved` and never executed empty. Other cases, and a
 * reuse case that has its own steps, are returned as they are.
 */
export function withReusedSteps<T extends { localCaseId: string; case: TestCase }>(cases: readonly T[], existing: ExistingCases | undefined): { cases: T[]; unresolved: UnresolvedReuse[] } {
  const unresolved: UnresolvedReuse[] = [];
  const out = cases.map((c) => {
    if (!needsReusedSteps(c)) return c;
    const ids = c.case.existingTestCaseIds;
    if (ids.length !== 1) {
      unresolved.push({ localCaseId: c.localCaseId, reason: ids.length === 0 ? 'it names no existing Azure DevOps case to reuse' : `it reuses ${ids.length} existing cases (#${ids.join(', #')}); Execute needs exactly one` });
      return c;
    }
    const r = resolveExistingSteps(c.case, existing)[0];
    if (r.problem) { unresolved.push({ localCaseId: c.localCaseId, reason: r.problem }); return c; }
    return { ...c, case: { ...c.case, steps: r.steps.map((s) => ({ action: s.action, expectedResult: s.expectedResult })) } };
  });
  return { cases: out, unresolved };
}

/** The label of a reuse case in Review. */
export const reuseLabel = (id: number): string => `Reused — Reuses #${id}`;
