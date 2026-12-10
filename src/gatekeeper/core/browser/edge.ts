/**
 * Milestone R.5: Microsoft Edge detection. Generic Gatekeeper core: it reads nothing but the standard
 * installation folders and names no project. It moved here from SM1's browser capability check, which
 * was its only home before; the implementation is unchanged.
 */
import { readdirSync } from 'node:fs';
import path from 'node:path';

/** Installed Microsoft Edge version, read from the version-named folder next to the executable (Windows). */
export function edgeVersion(): string | null {
  for (const base of [process.env['PROGRAMFILES'], process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA]) {
    if (!base) continue;
    const dir = path.join(base, 'Microsoft', 'Edge', 'Application');
    try {
      const v = readdirSync(dir).filter((d) => /^\d+\.\d+\.\d+\.\d+$/.test(d)).sort((x, y) => x.localeCompare(y, 'en', { numeric: true })).pop();
      if (v) return v;
    } catch { /* not installed here */ }
  }
  return null;
}
