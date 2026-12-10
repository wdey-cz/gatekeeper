/**
 * Milestone R.5: legacy path. The implementation is now src/gatekeeper/core/execution/knowledge.ts.
 * This file only re-exports it: no logic, no configuration, no authorization decision and no side effect.
 */
export * from '../../gatekeeper/core/execution/knowledge';
// R.5: the SM1 application knowledge moved to the SM1 project layer; re-exported for the legacy path.
export * from '../../projects/sm1/knowledge';

