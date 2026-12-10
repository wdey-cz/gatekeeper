/**
 * Milestone R.5: legacy entry point. The implementation is now src/gatekeeper/core/execution/cli.ts.
 * It re-exports that module and, only when this file is run directly (the npm scripts), runs it.
 * Importing this file has no side effect.
 */
import { main } from '../../gatekeeper/core/execution/cli';

export * from '../../gatekeeper/core/execution/cli';

if (require.main === module) main();
