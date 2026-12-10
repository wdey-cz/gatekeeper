import { readFileSync, realpathSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Oversized MCP results are written by the CLI to a file and replaced with a notice. Two observed forms:
 * - "Error: result (105,390 characters across 1 line) exceeds maximum allowed tokens. Output has been
 *   saved to C:\Users\...\.claude\projects\...\tool-results\mcp-....txt."  (VS Code extension session)
 * - "<persisted-output>\nOutput too large (114.5KB). Full output saved to: C:\...\tool-results\<file>\n..."
 *   (headless CLI 2.1.335)
 * With --no-session-persistence the file only exists while the session runs, so it must be read as
 * soon as the tool_result event arrives.
 */
const SPILL_RES = [
  /exceeds maximum allowed tokens\.\s*Output has been saved to\s+(.+?\.txt)\.?\s*(?:\r?\n|$)/,
  /Output too large \([^)]*\)\.\s*Full output saved to:\s*([^\r\n]+?)\s*(?:\r?\n|$)/,
];
const MAX_SPILL_BYTES = 20 * 1024 * 1024;

export interface SpillInfo {
  spilled: boolean;
  path: string | null;
  content: string | null;
  error: string | null;
}

export function claudeConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.CLAUDE_CONFIG_DIR ? path.resolve(env.CLAUDE_CONFIG_DIR) : path.join(os.homedir(), '.claude');
}

/** Persisted files may hold the raw tool text or a JSON array of MCP content blocks; return the text. */
export function unwrapContentBlocks(content: string): string {
  const trimmed = content.replace(/^﻿/, '').trimStart();
  // Tolerate pretty-printed arrays ("[\n  {") as well as compact ones.
  if (!/^\[\s*\{/.test(trimmed)) return content;
  try {
    const blocks = JSON.parse(trimmed) as unknown;
    if (Array.isArray(blocks) && blocks.length > 0 && blocks.every((b) => b && typeof b === 'object' && (b as { type?: unknown }).type === 'text')) {
      return blocks.map((b) => String((b as { text?: unknown }).text ?? '')).join('');
    }
  } catch { /* not content blocks */ }
  return content;
}

function isInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Detects a spill notice and reads the saved file only if it is a regular file inside
 * `<claude config>/projects/**\/tool-results/`. Any other location is refused.
 */
export function readSpill(resultText: string, configDir: string = claudeConfigDir()): SpillInfo {
  const match = SPILL_RES.map((re) => re.exec(resultText)).find((m) => m !== null);
  if (!match) return { spilled: false, path: null, content: null, error: null };
  const reported = match[1].trim().replace(/[.,;]$/, '');
  try {
    const projectsDir = realpathSync(path.join(configDir, 'projects'));
    const resolved = realpathSync(path.resolve(reported));
    const segments = path.relative(projectsDir, resolved).split(path.sep);
    if (!isInside(resolved, projectsDir) || !segments.includes('tool-results')) {
      return { spilled: true, path: reported, content: null, error: 'spill path is outside the Claude tool-results directory' };
    }
    const stat = statSync(resolved);
    if (!stat.isFile()) return { spilled: true, path: reported, content: null, error: 'spill path is not a file' };
    if (stat.size > MAX_SPILL_BYTES) return { spilled: true, path: reported, content: null, error: 'spill file too large' };
    return { spilled: true, path: reported, content: unwrapContentBlocks(readFileSync(resolved, 'utf8')), error: null };
  } catch (error) {
    return { spilled: true, path: reported, content: null, error: (error as Error).message };
  }
}
