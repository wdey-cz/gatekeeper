import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { PACKAGE_NAME } from './identity';

/**
 * Locates the Gatekeeper repository from the launcher's own location, independently of the user's
 * current working directory. The working directory is never changed (no process.chdir); the root is
 * passed explicitly to every service that needs it.
 */

export class RepoRootError extends Error {}

/** Files and directories that together identify a Gatekeeper repository. */
export const REPO_MARKERS = ['package.json', 'tsconfig.json', path.join('src', 'sm1', 'config.ts'), path.join('src', 'gatekeeper', 'cli.ts'), path.join('.claude', 'skills')] as const;

const isDir = (p: string): boolean => { try { return statSync(p).isDirectory(); } catch { return false; } };

/** Throws unless every marker exists and package.json names the gatekeeper package. */
export function verifyRepoRoot(candidate: string): string {
  const root = path.resolve(candidate);
  const missing = REPO_MARKERS.filter((m) => !existsSync(path.join(root, m)));
  if (missing.length) throw new RepoRootError(`${root} is not a Gatekeeper repository (missing ${missing.join(', ')}).`);
  if (!isDir(path.join(root, '.claude', 'skills'))) throw new RepoRootError(`${root} is not a Gatekeeper repository (.claude/skills is not a directory).`);
  let name: unknown;
  try { name = (JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as { name?: unknown }).name; } catch {
    throw new RepoRootError(`${root}${path.sep}package.json is not readable JSON.`);
  }
  if (name !== PACKAGE_NAME) throw new RepoRootError(`${root} is not a Gatekeeper repository (package name is ${JSON.stringify(name)}, expected "${PACKAGE_NAME}").`);
  return root;
}

/** Walks up from startDir (normally the launcher's directory) to the first verified repository root. */
export function findRepoRoot(startDir: string): string {
  let dir = path.resolve(startDir);
  for (;;) {
    try { return verifyRepoRoot(dir); } catch { /* keep walking */ }
    const parent = path.dirname(dir);
    if (parent === dir) throw new RepoRootError(`No Gatekeeper repository found at or above ${path.resolve(startDir)}.`);
    dir = parent;
  }
}
