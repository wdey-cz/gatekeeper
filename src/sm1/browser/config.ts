/**
 * Milestone R.5: legacy path. The implementation is now src/gatekeeper/core/browser/config.ts.
 * This file only re-exports it: no logic, no configuration, no authorization decision and no side effect.
 */
export * from '../../gatekeeper/core/browser/config';
// R.5: the SM1 browser-check configuration moved to the SM1 project layer; re-exported for the legacy path.
export * from '../../projects/sm1/browser-check/config';

