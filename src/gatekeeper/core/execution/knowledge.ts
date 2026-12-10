import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { Application, Capability } from './schema';

/**
 * Trusted, deterministic knowledge used by execution planning: what Milestone 4A actually observed
 * (docs/playwright.md), which browser capabilities exist, and the existing Page Objects and step
 * definitions. Feature files are never read: they can contain credentials (see the 4B.1 report).
 */

/** Browser capabilities verified or exposed in Milestone 4A (guarded discovery tool set). */
export const AVAILABLE_CAPABILITIES: readonly Capability[] = [
  'browser-navigation', 'accessibility-snapshot', 'click', 'hover', 'keyboard', 'wait', 'console-observation', 'network-observation',
  // Milestone 4B.2: exposed to execution sessions through the trusted gateway, per approved action.
  'text-entry', 'form-fill', 'select-option', 'screenshot',
];

/** Capabilities that are withheld from browser sessions or do not exist, with the reason. Typing, filling, selecting and screenshots are available per approved action since Milestone 4B.2. */
export const UNAVAILABLE_CAPABILITIES: Readonly<Partial<Record<Capability, string>>> = {
  'database-access': 'no database integration exists; backend state can be verified only where the application shows it',
  'file-upload': 'file upload is withheld from browser sessions',
  'native-dialog': 'native browser dialog handling is withheld from browser sessions',
  'api-access': 'no API access exists for execution; only the browser',
  'manual-step': 'a person must perform this step',
  other: 'the capability is not known to exist',
};

export interface AutomationInventory {
  pageObjects: Array<{ file: string; className: string; methods: string[]; hosts: string[] }>;
  stepDefinitions: Array<{ file: string; keyword: string; expression: string }>;
  notes: string[];
}

const HOST = /https?:\/\/([a-z0-9.-]+)/gi;

/** Page Objects (src/pages) and step definitions (src/steps): names and expressions only, no feature files. */
export function automationInventory(repoRoot: string, roots: { pageObjectRoots: readonly string[]; stepDefinitionRoots: readonly string[]; urlSettingsHint?: string } = { pageObjectRoots: ['src/pages'], stepDefinitionRoots: ['src/steps'] }): AutomationInventory {
  const walk = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : e.name.endsWith('.ts') ? [path.join(dir, e.name)] : [])) : []);
  const rel = (f: string) => path.relative(repoRoot, f).split(path.sep).join('/');
  const pageObjects = roots.pageObjectRoots.flatMap((r) => walk(path.join(repoRoot, ...r.split('/')))).map((f) => {
    const src = readFileSync(f, 'utf8');
    const className = /export class (\w+)/.exec(src)?.[1] ?? path.basename(f, '.ts');
    const methods = [...src.matchAll(/^\s+(?:async\s+)?(\w+)\s*\([^)]*\)\s*:\s*Promise/gm)].map((m) => m[1]);
    const hosts = [...new Set([...src.matchAll(HOST)].map((m) => m[1].toLowerCase()))];
    return { file: rel(f), className, methods, hosts };
  });
  const stepDefinitions = roots.stepDefinitionRoots.flatMap((r) => walk(path.join(repoRoot, ...r.split('/')))).flatMap((f) => {
    const src = readFileSync(f, 'utf8');
    return [...src.matchAll(/\b(Given|When|Then)\(\s*(['"`])(.+?)\2/g)].map((m) => ({ file: rel(f), keyword: m[1], expression: m[3] }));
  });
  const notes = [
    'These are the existing Cucumber Page Objects and step definitions. Execution will use Playwright MCP through Claude CLI; they are references for locators and flows, not executed by the planner.',
    'Feature files are not included: they can contain credentials.',
  ];
  for (const p of pageObjects) for (const h of p.hosts) notes.push(`${p.file} hard-codes ${h}; execution uses the configured environment URLs (${roots.urlSettingsHint ?? 'DEVTEST_* / QASTAGE_*'}), never URLs from Page Objects.`);
  return { pageObjects, stepDefinitions, notes };
}
