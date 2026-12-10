/**
 * Milestone R.5: legacy path. The implementation is now src/gatekeeper/core/execution/service.ts.
 * This file only re-exports it: no logic, no configuration, no authorization decision and no side effect.
 */
export * from '../../gatekeeper/core/execution/service';
// R.5: the Execute tab environment list is SM1 policy data; re-exported for the legacy path.
export { ENVIRONMENTS } from '../../projects/sm1/policy';

