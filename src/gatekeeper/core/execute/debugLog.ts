import { appendFileSync, existsSync, mkdirSync, statSync } from 'node:fs';
import path from 'node:path';

/**
 * Debug logs of the Playwright workflow (Planner, Generator, Runner): `<execution folder>/debug/<name>.log`, one JSON object per line.
 *
 * - Diagnostic only. No service reads these files back, so they can never change a plan, a hash, an approval or a result.
 * - Every text passes the caller's redaction (supplied test-data values) and a built-in mask for credentials and e-mail addresses.
 * - Append-only, confined to the execution folder, bounded per entry and per file. A failure to write is swallowed: a debug log never breaks a run.
 */
export const DEBUG_DIR = 'debug';
export type DebugName = 'planner' | 'generator' | 'healer' | 'runner' | 'planner_mc_debug' | 'generator_mc_debug' | 'healer_mc_debug';

const MAX_ENTRY_CHARS = 60_000;
const MAX_FILE_BYTES = 8 * 1024 * 1024;

const MASKS: Array<[RegExp, string]> = [
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '<email>'],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 <token>'],
  [/\b(password|passwd|pwd|secret|token|pat|api[_-]?key)\b(["']?\s*[:=]\s*["']?)[^\s"',;}]{1,200}/gi, '$1$2<hidden>'],
];

export function maskDebugText(text: string): string {
  let out = text;
  for (const [re, to] of MASKS) out = out.replace(re, to);
  return out;
}

export class DebugLog {
  private readonly file: string;
  private full = false;

  /** `executionDir` is the execution story folder; `redact` removes supplied values and is evaluated on every write. */
  constructor(executionDir: string, name: DebugName, private readonly redact: (text: string) => string = (t) => t, private readonly now: () => Date = () => new Date()) {
    const dir = path.resolve(executionDir, DEBUG_DIR);
    const file = path.resolve(dir, `${name}.log`);
    this.file = path.dirname(file) === dir && dir.startsWith(path.resolve(executionDir) + path.sep) ? file : '';
  }

  /** Appends one entry. `data` is serialized, redacted and bounded; nothing here ever throws. */
  write(event: string, data?: unknown, level: 'info' | 'warn' | 'error' = 'info'): void {
    if (!this.file || this.full) return;
    try {
      let text = '';
      if (data !== undefined) text = typeof data === 'string' ? data : JSON.stringify(data, null, 2) ?? '';
      text = maskDebugText(this.redact(text));
      const truncated = text.length > MAX_ENTRY_CHARS;
      if (truncated) text = `${text.slice(0, MAX_ENTRY_CHARS)}`;
      const line = `${JSON.stringify({ t: this.now().toISOString(), level, event: maskDebugText(this.redact(event)).slice(0, 300), ...(data !== undefined ? { text } : {}), ...(truncated ? { truncated: true } : {}) })}\n`;
      mkdirSync(path.dirname(this.file), { recursive: true });
      const size = existsSync(this.file) ? statSync(this.file).size : 0;
      if (size + line.length > MAX_FILE_BYTES) {
        this.full = true;
        appendFileSync(this.file, `${JSON.stringify({ t: this.now().toISOString(), level: 'warn', event: 'debug log full; later entries are not recorded' })}\n`, 'utf8');
        return;
      }
      appendFileSync(this.file, line, 'utf8');
    } catch { /* a debug log never breaks the run */ }
  }
}
