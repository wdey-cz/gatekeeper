/**
 * Publication policies.
 *
 * `standard` is the historical policy (the console, the V1 Workspace and every plan stored before policies existed):
 * all blocker codes of the planner and the executor's re-checks apply unchanged.
 *
 * `simplified` is the GateKeeper V2 policy, chosen by the caller of a preview and recorded in the plan. It keeps every
 * technical and integrity check (destination, approvals, duplicates and markers, existing-case checks,
 * the plan hash and the typed suite ID) and turns every other policy condition into a warning. The only policy blockers
 * are a destination that cannot be used and a mandatory field of the destination project that has no (valid) value.
 * Warnings never stop a preview, an approval or an apply, and are recorded in the plan so the approver sees them.
 * A case that cannot be published safely (an approval that no longer matches its content, an ambiguous marker, an
 * unusable reuse or extend target) is left out of the plan with a warning; it never blocks the other cases.
 *
 * The policy is stored in the plan (and therefore in its hash). A plan without a `policy` is a `standard` plan, so
 * every historical plan, hash and approval keeps its meaning.
 */
export type PublicationPolicy = 'standard' | 'simplified';

/** Blocker codes of the planner that the simplified policy reports as warnings, keeping the case in the plan. */
export const SIMPLIFIED_WARNING_CODES: ReadonlySet<string> = new Set([
  'case-finding',
  'global-finding',
  'story-changed',
  'story-unreadable',
  'relationship-unknown',
  'local-reference',
  'field-invalid',
  'nothing-to-publish',
]);

/** Codes that are warnings under the simplified policy and also leave their case out of the plan (the planner skips it). */
export const SIMPLIFIED_SKIP_CODES: ReadonlySet<string> = new Set([
  'approval-invalid',
  'marker-ambiguous',
  'existing-missing',
  'existing-invalid',
  'existing-project',
  'extend-target',
]);

export const policyOf = (plan: { policy?: PublicationPolicy }): PublicationPolicy => plan.policy ?? 'standard';

/** True when `code` is reported as a warning (not a blocker) under `policy`. */
export const isWarningUnder = (policy: PublicationPolicy, code: string): boolean => policy === 'simplified' && (SIMPLIFIED_WARNING_CODES.has(code) || SIMPLIFIED_SKIP_CODES.has(code));
export const isSkipUnder = (policy: PublicationPolicy, code: string): boolean => policy === 'simplified' && SIMPLIFIED_SKIP_CODES.has(code);

/** Why a simplified plan cannot be approved or applied although it has no blocker: nothing in it would be published. */
export const NOTHING_TO_PUBLISH = 'No approved case is ready for publication. Approve cases first.';

/** A decision that the person publishing must confirm explicitly; part of the plan and therefore of its hash. */
export interface PlanDecisions { crossProjectLink?: { required: boolean; confirmed: boolean } }

/** Decisions that are required but not confirmed. Empty for a standard plan, which records none. */
export function pendingDecisions(plan: { policy?: PublicationPolicy; decisions?: PlanDecisions }): string[] {
  const out: string[] = [];
  const cross = plan.decisions?.crossProjectLink;
  if (cross?.required && !cross.confirmed) out.push('The story is in another Azure DevOps project than the destination; confirm that the cases may be linked across projects, then create a new preview.');
  return out;
}
