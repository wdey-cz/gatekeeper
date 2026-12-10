/**
 * Milestone R.5: legacy path. The implementation is now src/gatekeeper/core/browser/environments.ts.
 * This file only re-exports it: no logic, no configuration, no authorization decision and no side effect.
 */
export * from '../../gatekeeper/core/browser/environments';
// R.5: the SM1 data-policy constants are owned by the trusted SM1 policy; re-exported for the legacy path.
export { DATA_POLICY, DATA_POLICY_CONFIRMATION, DATA_POLICY_VERSION, SYNTHETIC_ENVIRONMENTS } from '../../projects/sm1/policy';

