/**
 * Milestone R.5: the composition root for project-provided capabilities. This is the one module that
 * names a project's implementation code, so the generic Gatekeeper core never imports a project
 * (see docs/gatekeeper/R5_IMPLEMENTATION.md, "Dependency direction").
 *
 * Registering an implementation grants nothing by itself: the project's validated profile must declare
 * the capability, and the implementation applies the trusted policy as before.
 */
import type { BrowserCheckInput, ImplementationRegistry } from '../gatekeeper/core/capabilities';

/* eslint-disable @typescript-eslint/no-require-imports */
export const PROJECT_IMPLEMENTATIONS: ImplementationRegistry = Object.freeze({
  sm1: Object.freeze({
    // Loaded lazily: `gatekeeper doctor` and the other commands never pull in the browser stack.
    browserCheck: (input: BrowserCheckInput) => (require('./sm1/browser-check/cli') as typeof import('./sm1/browser-check/cli')).browserCheckCli(input),
  }),
});
