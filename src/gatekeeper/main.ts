import { runGatekeeper } from './cli';
import { RepoRootError, verifyRepoRoot } from './repoRoot';

/**
 * Process entry used by bin/gatekeeper.cjs. The launcher passes the directory it lives in; the root is
 * verified (package name and markers) and passed on explicitly. Exit codes are those of the command.
 */
export async function main(argv: readonly string[], launcherRoot: string): Promise<number> {
  let repoRoot: string;
  try { repoRoot = verifyRepoRoot(launcherRoot); } catch (e) {
    if (!(e instanceof RepoRootError)) throw e;
    process.stderr.write(`gatekeeper: ${e.message}\n`);
    return 1;
  }
  return runGatekeeper(argv, { repoRoot, cwd: process.cwd(), env: process.env });
}
