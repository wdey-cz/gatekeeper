/**
 * Milestone R.5: legacy entry point. The implementation is now src/projects/sm1/browser-check/cli.ts.
 * It re-exports that module and, only when this file is run directly (the npm scripts), runs it.
 * Importing this file has no side effect.
 */
import { main } from '../../projects/sm1/browser-check/cli';

export * from '../../projects/sm1/browser-check/cli';

if (require.main === module) main();
