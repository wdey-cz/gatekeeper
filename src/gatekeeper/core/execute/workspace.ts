import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { GenerationManifest } from './schema';
import { ExecuteError } from './store';
import { configSource, CONFIG_FILE, SHIM_FILE, SHIM_SOURCE } from './shim';

/**
 * Isolated Playwright workspace (Execute workflow, Stage E5): everything a run needs, copied under the run's own folder.
 *
 *   gk-test.ts, playwright.config.ts   written by the backend (shim.ts)
 *   specs/<path>.spec.ts               the generated specs, byte for byte except their import specifiers
 *   repo/src/pages, repo/src/support/helpers   the existing Page Objects and helper that the specs import, copied unchanged
 *
 * Only two things in a spec change, deterministically: `@playwright/test` becomes the shim, and each relative import (which E4 already verified
 * resolves to an existing Page Object or helper) points at the workspace copy. A module outside \`src/pages\` and \`src/support/helpers\`, or a
 * package other than \`@playwright/test\` imported by a copied module, refuses the whole preparation. Nothing is written outside the workspace.
 */

export const ALLOWED_MODULE_ROOTS: readonly string[] = ['src/pages', 'src/support/helpers'];
const IMPORT = /(\bimport\s+(?:[^'"`;]*?\s+from\s+)?)(['"])([^'"\n]+)\2/g;

const posix = (p: string): string => p.split(path.sep).join('/');
const relSpec = (from: string, to: string): string => { const r = posix(path.relative(from, to)); return r.startsWith('.') ? r : `./${r}`; };

export interface PrepareInput {
  repoRoot: string;
  /** Absolute folder of the stored generation (its files were verified against the manifest by the caller). */
  generationDir: string;
  workspaceDir: string;
  manifest: GenerationManifest;
  testTimeoutMs: number;
  globalTimeoutMs: number;
}

export interface PreparedWorkspace { specs: string[]; modules: string[] }

/** Resolves a relative import of a module to a file inside the allowed roots; null when it is not one. */
function resolveModule(repoRoot: string, fromDir: string, spec: string): { abs: string; rel: string } | null {
  const base = path.resolve(fromDir, spec.replace(/\.(?:ts|js)$/, ''));
  const abs = `${base}.ts`;
  const rel = posix(path.relative(repoRoot, abs));
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  if (!ALLOWED_MODULE_ROOTS.some((root) => rel.startsWith(`${root}/`))) return null;
  return existsSync(abs) ? { abs, rel } : null;
}

export function prepareWorkspace(input: PrepareInput): PreparedWorkspace {
  const { repoRoot, generationDir, workspaceDir, manifest } = input;
  if (existsSync(workspaceDir)) throw new ExecuteError('invalid-state', 'The workspace of this run already exists and is never reused.');
  mkdirSync(workspaceDir, { recursive: true });
  writeFileSync(path.join(workspaceDir, SHIM_FILE), SHIM_SOURCE, { encoding: 'utf8', flag: 'wx' });
  writeFileSync(path.join(workspaceDir, CONFIG_FILE), configSource({ testTimeoutMs: input.testTimeoutMs, globalTimeoutMs: input.globalTimeoutMs }), { encoding: 'utf8', flag: 'wx' });

  const modules = new Map<string, string>(); // relative repo path -> absolute source
  const copyModule = (m: { abs: string; rel: string }): void => {
    if (modules.has(m.rel)) return;
    modules.set(m.rel, m.abs);
    const text = readFileSync(m.abs, 'utf8');
    for (const im of text.matchAll(IMPORT)) {
      const spec = im[3];
      if (spec === '@playwright/test') continue;
      if (!spec.startsWith('.')) throw new ExecuteError('invalid-state', `The existing module ${m.rel} imports a package other than @playwright/test, so it cannot be used in the isolated workspace.`);
      const next = resolveModule(repoRoot, path.dirname(m.abs), spec);
      if (!next) throw new ExecuteError('invalid-state', `The existing module ${m.rel} imports a file outside the allowed Page Object and helper folders.`);
      copyModule(next);
    }
    const dest = path.join(workspaceDir, 'repo', ...m.rel.split('/'));
    mkdirSync(path.dirname(dest), { recursive: true });
    copyFileSync(m.abs, dest);
  };

  const specs: string[] = [];
  for (const f of manifest.files) {
    const source = readFileSync(path.join(generationDir, ...f.path.split('/')), 'utf8');
    const specDir = path.join(workspaceDir, 'specs', ...path.dirname(f.path).split('/'));
    const originalDir = path.join(generationDir, ...path.dirname(f.path).split('/'));
    const out = source.replace(IMPORT, (whole, head: string, quote: string, spec: string) => {
      if (spec === '@playwright/test') return `${head}${quote}${relSpec(specDir, path.join(workspaceDir, SHIM_FILE.replace(/\.ts$/, '')))}${quote}`;
      if (!spec.startsWith('.')) throw new ExecuteError('invalid-state', `${f.path} imports a package other than @playwright/test.`);
      const m = resolveModule(repoRoot, originalDir, spec);
      if (!m) throw new ExecuteError('invalid-state', `${f.path} imports a file that is not an existing Page Object or helper.`);
      copyModule(m);
      return `${head}${quote}${relSpec(specDir, path.join(workspaceDir, 'repo', ...m.rel.replace(/\.ts$/, '').split('/')))}${quote}`;
    });
    const dest = path.join(workspaceDir, 'specs', ...f.path.split('/'));
    mkdirSync(path.dirname(dest), { recursive: true });
    writeFileSync(dest, out, { encoding: 'utf8', flag: 'wx' });
    specs.push(f.path);
  }
  return { specs, modules: [...modules.keys()].sort() };
}
