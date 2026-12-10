import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { sanitizeText } from '../../../gatekeeper/core/browser/observe';

export type Status = 'PASS' | 'FAIL' | 'BLOCKED' | 'SKIPPED' | 'INFO';

export interface CheckResult {
  id: string;
  phase: string;
  title: string;
  status: Status;
  detail: string;
  elapsedMs: number;
}

const fmt = (ms: number): string => {
  const s = Math.floor(ms / 1000);
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
};

/** Live console reporter. Every line is sanitized before it is printed or kept for console.log. */
export class Reporter {
  readonly checks: CheckResult[] = [];
  readonly warnings: string[] = [];
  readonly errors: string[] = [];
  readonly lines: string[] = [];
  private phaseName = 'Setup';
  private counter = 0;

  constructor(private readonly started: number, private readonly literals: readonly string[], private readonly out: (line: string) => void = (l) => console.log(l), private readonly now: () => number = Date.now) {}

  private emit(line: string): void {
    const clean = sanitizeText(line, this.literals);
    this.lines.push(clean);
    this.out(clean);
  }

  elapsed(): number { return this.now() - this.started; }

  phase(name: string): void {
    this.phaseName = name;
    this.emit('');
    this.emit(`[${fmt(this.elapsed())}] == ${name} ==`);
  }

  check(title: string, status: Status, detail = ''): CheckResult {
    const r: CheckResult = { id: `C${String(++this.counter).padStart(2, '0')}`, phase: this.phaseName, title, status, detail: sanitizeText(detail, this.literals), elapsedMs: this.elapsed() };
    this.checks.push(r);
    this.emit(`[${fmt(r.elapsedMs)}] ${status.padEnd(7)} ${title}${r.detail ? ` - ${r.detail}` : ''}`);
    return r;
  }

  info(title: string, detail = ''): void { this.check(title, 'INFO', detail); }

  warn(message: string): void {
    const m = sanitizeText(message, this.literals);
    this.warnings.push(m);
    this.emit(`[${fmt(this.elapsed())}] WARN    ${m}`);
  }

  error(message: string): void {
    const m = sanitizeText(message, this.literals);
    this.errors.push(m);
    this.emit(`[${fmt(this.elapsed())}] ERROR   ${m}`);
  }

  /** A manual step the user must perform in the visible browser. */
  action(message: string): void {
    this.emit(`[${fmt(this.elapsed())}] ACTION  >>> ${sanitizeText(message, this.literals)} <<<`);
  }

  counts(): Record<Status, number> {
    const c: Record<Status, number> = { PASS: 0, FAIL: 0, BLOCKED: 0, SKIPPED: 0, INFO: 0 };
    for (const r of this.checks) c[r.status] += 1;
    return c;
  }
}

const cell = (s: string): string => s.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');

export function renderObservations(d: { runId: string; startedAt: string; finishedAt: string; checks: CheckResult[]; warnings: string[]; errors: string[]; sections: Array<{ title: string; lines: string[] }> }): string {
  const out: string[] = [
    `# SM1 browser check ${d.runId}`,
    '',
    `Devtest only. Started ${d.startedAt}, finished ${d.finishedAt}. Sanitized: no credentials, tokens, cookies, page snapshots, screenshots or personal data are stored.`,
    '',
    '## Checks',
    '',
    '| ID | Phase | Check | Status | Detail |',
    '|---|---|---|---|---|',
    ...d.checks.map((c) => `| ${c.id} | ${cell(c.phase)} | ${cell(c.title)} | ${c.status} | ${cell(c.detail)} |`),
    '',
  ];
  for (const s of d.sections) out.push(`## ${s.title}`, '', ...(s.lines.length ? s.lines : ['(none)']), '');
  out.push('## Warnings', '', ...(d.warnings.length ? d.warnings.map((w) => `- ${w}`) : ['(none)']), '');
  out.push('## Errors', '', ...(d.errors.length ? d.errors.map((e) => `- ${e}`) : ['(none)']), '');
  return out.join('\n');
}

export function writeManifest(dir: string, files: string[], meta: Record<string, unknown>): void {
  const entries = files.map((f) => {
    const buf = readFileSync(path.join(dir, f));
    return { file: f, bytes: buf.length, sha256: createHash('sha256').update(buf).digest('hex') };
  });
  writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ ...meta, files: entries }, null, 2));
}
