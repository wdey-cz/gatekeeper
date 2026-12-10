// npm.cmd run sm1:browser-check   (also: gatekeeper browser-check)
// Milestone 4A: read-only Playwright MCP capability discovery against the Devtest Orion and Compass
// applications. It never executes ADO test cases and is not part of the sm1 pipeline.
import { runBrowserCheck } from './check';
import { BrowserConfigError, browserEnvSources } from '../../../gatekeeper/core/browser/config';
import { loadBrowserCheckConfig } from './config';
import { killAllBrowserServers } from '../../../gatekeeper/core/browser/mcpServer';
import { PRODUCT_NAME } from '../../../gatekeeper/identity';

export interface BrowserCheckCliDeps {
  /** Repository root. Defaults to the current directory, which is what the npm script uses. */
  repoRoot?: string;
  env?: NodeJS.ProcessEnv;
  /** Milestone R.4: the selected project (default: the registry's default project, SM1). */
  project?: import('../../../gatekeeper/projects/context').ProjectContext;
}

/**
 * Runs the browser check. Importing this module does nothing; the npm script runs it directly through
 * the require.main block below. Exit codes: 0 pass, 1 failures, 2 error, 3 configuration, 130 interrupted.
 */
export async function browserCheckCli(deps: BrowserCheckCliDeps = {}): Promise<number> {
  const repoRoot = deps.repoRoot ?? process.cwd();
  let config;
  try {
    config = loadBrowserCheckConfig(browserEnvSources(repoRoot, deps.env ?? process.env, deps.project), repoRoot, undefined, deps.project);
  } catch (e) {
    console.error(`sm1:browser-check: ${(e as Error).message}`);
    return e instanceof BrowserConfigError ? 3 : 2;
  }
  console.log(`${PRODUCT_NAME} browser check for project SM1 (Milestone 4A, read-only discovery, Devtest only)`);
  console.log('A visible browser opens with a dedicated profile. Complete any sign-in in that window when asked.');
  console.log('Statuses: PASS verified | FAIL attempted, not as expected | BLOCKED could not be verified | SKIPPED not attempted | INFO observation');
  const onSignal = (): void => {
    console.error('\nInterrupted: stopping the browser and the Playwright MCP server.');
    killAllBrowserServers();
    process.exit(130);
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  try {
    const summary = await runBrowserCheck(config);
    return summary.exitCode;
  } catch (e) {
    console.error(`sm1:browser-check failed: ${(e as Error).message}`);
    killAllBrowserServers();
    return 2;
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
}

/**
 * Direct execution. Milestone R.5: the legacy entry point src/sm1/browser/cli.ts forwards here, so
 * `npm run sm1:browser-check` behaves exactly as before. Importing this module runs nothing.
 */
export function main(): void {
  browserCheckCli().then((code) => { process.exitCode = code; }, (e: Error) => { console.error(`sm1:browser-check failed: ${e.message}`); killAllBrowserServers(); process.exitCode = 2; });
}

if (require.main === module) main();
