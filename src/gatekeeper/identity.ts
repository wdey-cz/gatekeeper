import { readFileSync } from 'node:fs';
import path from 'node:path';
import { realProjectRegistry } from './projects/registry';

/**
 * Gatekeeper product identity (Milestone R.1). Gatekeeper is the framework; SM1 is its first project.
 * The version comes from package.json, the single authoritative source. Display only: nothing here is
 * written into artifacts, approvals, manifests or Azure DevOps (those keep their historical SM1 values).
 */

export const PRODUCT_NAME = 'Gatekeeper';
export const PRODUCT_DESCRIPTION = 'Agentic Quality Assurance Framework';
export const PACKAGE_NAME = 'gatekeeper';

/** Repository root as seen from this source file (src/gatekeeper/identity.ts). */
export const SOURCE_REPO_ROOT = path.resolve(__dirname, '..', '..');

export interface ProjectIdentity {
  id: string;
  displayName: string;
  applications: string[];
  isDefault: boolean;
}

/**
 * The supported projects, derived since Milestone R.4 from the validated project registry
 * (src/gatekeeper/projects/registry.ts): SM1 (the default), Nova, Cozeva and UDP. An explicitly requested ID that is not registered is an
 * error, never a fallback. Display identity only; services receive the full validated ProjectContext.
 */
export const PROJECTS: readonly ProjectIdentity[] = Object.freeze(realProjectRegistry().list().map((c) => Object.freeze({
  id: c.id, displayName: c.displayName, applications: Object.freeze(c.applications.map((a) => a.displayName)) as string[], isDefault: realProjectRegistry().isDefault(c.id),
})));

export const DEFAULT_PROJECT: ProjectIdentity = PROJECTS.find((p) => p.isDefault)!;

export class ProjectError extends Error {}

/** The project for an optional --project value. Matching is case-insensitive; anything unknown throws. */
export function resolveProject(requested: string | undefined): ProjectIdentity {
  if (requested === undefined) return DEFAULT_PROJECT;
  const id = requested.trim().toLowerCase();
  const found = PROJECTS.find((p) => p.id === id);
  if (!found) throw new ProjectError(`Unknown project "${requested}". Supported: ${PROJECTS.map((p) => p.id).join(', ')}.`);
  return found;
}

const versionCache = new Map<string, string>();

/** The version declared in <repoRoot>/package.json. */
export function productVersion(repoRoot: string = SOURCE_REPO_ROOT): string {
  const cached = versionCache.get(repoRoot);
  if (cached) return cached;
  let version = 'unknown';
  try {
    const pkg = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as { version?: unknown };
    if (typeof pkg.version === 'string' && /^\d+\.\d+\.\d+([-+][\w.]+)?$/.test(pkg.version)) version = pkg.version;
  } catch { /* reported as unknown */ }
  versionCache.set(repoRoot, version);
  return version;
}

export interface ProductInfo { name: string; description: string; version: string }

export function productInfo(repoRoot: string = SOURCE_REPO_ROOT): ProductInfo {
  return { name: PRODUCT_NAME, description: PRODUCT_DESCRIPTION, version: productVersion(repoRoot) };
}
