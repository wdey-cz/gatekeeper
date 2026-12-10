import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/**
 * File primitives for the review workspace, publication plans and the ADO registry.
 * Original run artifacts (`<root>/<storyId>/<runId>/`) are never written here.
 *
 * Layout under the artifact root:
 *   <storyId>/<runId>/                         original, immutable AI outputs (Milestones 1-2)
 *   <storyId>/<runId>/executions/<executionId>/ Milestone 4B.1 execution plans (src/sm1/execution/): a new
 *                                               subfolder; the run's own files are never modified
 *   <storyId>/workspaces/<runId>/workspace.json editable working copy, review and approval state
 *   <storyId>/workspaces/<runId>/audit.jsonl    append-only, hash-chained audit history
 *   <storyId>/workspaces/<runId>/reviews/       additional AI reviews
 *   <storyId>/publications/<publicationId>/     publication-plan.json, publication-approval.json,
 *                                               publication-results.json, authorizations/
 *   <storyId>/ado-registry.json                 story-level mapping of local cases to ADO identifiers
 */

export class StoreError extends Error {}
/** Raised when a caller's expected revision no longer matches the stored one. */
export class StaleRevisionError extends Error {
  constructor(message: string, readonly expected: number | string | null, readonly actual: number | string | null) {
    super(message);
    this.name = 'StaleRevisionError';
  }
}

export const RUN_ID = /^[0-9TZ]+-[0-9a-f]{6}$/;
export const PUBLICATION_ID = /^P[0-9TZ]+-[0-9a-f]{6}$/;

export function assertStoryId(storyId: number): void {
  if (!Number.isSafeInteger(storyId) || storyId <= 0) throw new StoreError(`Invalid story ID: ${storyId}`);
}

export function assertRunId(runId: string): void {
  if (!RUN_ID.test(runId)) throw new StoreError(`Invalid run ID: ${runId}`);
}

export function assertPublicationId(id: string): void {
  if (!PUBLICATION_ID.test(id)) throw new StoreError(`Invalid publication ID: ${id}`);
}

export function newPublicationId(now: Date = new Date()): string {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  return `P${stamp}-${randomBytes(3).toString('hex')}`;
}

/** Resolves `parts` under `root` and refuses anything that escapes it. */
export function within(root: string, ...parts: string[]): string {
  const base = path.resolve(root);
  const target = path.resolve(base, ...parts);
  const rel = path.relative(base, target);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) throw new StoreError(`Refusing a path outside the artifact root: ${target}`);
  return target;
}

export const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

/** JSON with object keys sorted recursively, so equal values always hash equally. */
export function canonicalJson(value: unknown): string {
  const norm = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(norm);
    if (v && typeof v === 'object') {
      return Object.fromEntries(Object.keys(v as Record<string, unknown>).sort()
        .filter((k) => (v as Record<string, unknown>)[k] !== undefined)
        .map((k) => [k, norm((v as Record<string, unknown>)[k])]));
    }
    return v;
  };
  return JSON.stringify(norm(value));
}

export const hashOf = (value: unknown): string => sha256(canonicalJson(value));

export function readJsonFile<T = unknown>(file: string): T {
  return JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, '')) as T;
}

export function readJsonIfExists<T = unknown>(file: string): T | null {
  return existsSync(file) ? readJsonFile<T>(file) : null;
}

/** Atomic write: temporary file in the same directory, then rename over the target. */
export function writeJsonAtomic(file: string, value: unknown): string {
  mkdirSync(path.dirname(file), { recursive: true });
  const content = `${JSON.stringify(value, null, 2)}\n`;
  const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmp, content, { encoding: 'utf8', flag: 'wx' });
  renameWithRetry(tmp, file);
  return sha256(content);
}

/**
 * On Windows, replacing a file that another process (antivirus, indexer, editor) has open briefly fails
 * with EPERM/EACCES/EBUSY. Retries a bounded number of times; the temporary file is removed on failure.
 */
function renameWithRetry(from: string, to: string): void {
  const transient = new Set(['EPERM', 'EACCES', 'EBUSY']);
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (let attempt = 1; ; attempt += 1) {
    try {
      renameSync(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (!transient.has(code) || attempt >= 20) {
        try { rmSync(from, { force: true }); } catch { /* best effort */ }
        throw error;
      }
      Atomics.wait(pause, 0, 0, 25 * attempt);
    }
  }
}

/** Creates a file only if it does not exist yet (exclusive create). */
export function writeJsonExclusive(file: string, value: unknown): string {
  mkdirSync(path.dirname(file), { recursive: true });
  const content = `${JSON.stringify(value, null, 2)}\n`;
  writeFileSync(file, content, { encoding: 'utf8', flag: 'wx' });
  return sha256(content);
}

export const fileSha256 = (file: string): string => sha256(readFileSync(file, 'utf8'));

const LOCK_STALE_MS = 10 * 60_000;

/**
 * Exclusive directory lock for read-check-write sequences across processes. A lock older than ten
 * minutes is considered abandoned (crashed process) and is replaced.
 */
export async function withLock<T>(dir: string, fn: () => T | Promise<T>): Promise<T> {
  mkdirSync(dir, { recursive: true });
  const lock = path.join(dir, '.lock');
  for (let attempt = 0; ; attempt += 1) {
    try {
      mkdirSync(lock);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      try {
        if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) { rmSync(lock, { recursive: true, force: true }); continue; }
      } catch { /* lock vanished; retry */ }
      if (attempt >= 50) throw new StoreError(`Another process holds the lock on ${dir}; try again shortly.`);
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  try {
    return await fn();
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

export interface AuditEntry {
  seq: number;
  at: string;
  actor: string;
  action: string;
  workspaceRevision: number | null;
  details: Record<string, unknown>;
  prevHash: string | null;
  hash: string;
}

/** Appends one entry to a hash-chained JSON-lines audit log; each entry hashes its predecessor. */
export function appendAudit(file: string, entry: Omit<AuditEntry, 'seq' | 'prevHash' | 'hash'>): AuditEntry {
  mkdirSync(path.dirname(file), { recursive: true });
  const lines = existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
  const last = lines.length ? (JSON.parse(lines[lines.length - 1]) as AuditEntry) : null;
  const body = { ...entry, seq: (last?.seq ?? 0) + 1, prevHash: last?.hash ?? null };
  const full: AuditEntry = { ...body, hash: hashOf(body) };
  appendFileSync(file, `${JSON.stringify(full)}\n`, 'utf8');
  return full;
}

/** Result of a read-only audit chain inspection (Milestone R.3); entry contents are not returned. */
export interface AuditChainReport {
  exists: boolean;
  entries: number;
  /** 1-based line numbers that are not JSON objects. */
  unparsable: number[];
  /** First line where the chain breaks, and why (prevHash, hash or seq); null when intact. */
  firstBreak: { line: number; reason: 'prevHash' | 'hash' | 'seq' | 'unparsable' } | null;
  /** workspaceRevision values in order (for revision-reference checks). */
  revisions: Array<number | null>;
}

/**
 * Inspects a hash-chained audit log without throwing on damaged lines and without changing it. Uses the
 * same canonical hashing as appendAudit and readAudit; the chain rule is readAudit's, plus seq continuity.
 */
export function inspectAuditChain(file: string): AuditChainReport {
  const out: AuditChainReport = { exists: existsSync(file), entries: 0, unparsable: [], firstBreak: null, revisions: [] };
  if (!out.exists) return out;
  let prev: string | null = null;
  let seq = 0;
  readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
    if (line.trim() === '') return;
    let e: AuditEntry;
    try {
      const v = JSON.parse(line) as unknown;
      if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('not an object');
      e = v as AuditEntry;
    } catch {
      out.unparsable.push(i + 1);
      if (!out.firstBreak) out.firstBreak = { line: i + 1, reason: 'unparsable' };
      return;
    }
    out.entries += 1;
    const { hash, ...body } = e;
    if (!out.firstBreak) {
      if (e.prevHash !== prev) out.firstBreak = { line: i + 1, reason: 'prevHash' };
      else if (hashOf(body) !== hash) out.firstBreak = { line: i + 1, reason: 'hash' };
      else if (e.seq !== seq + 1) out.firstBreak = { line: i + 1, reason: 'seq' };
    }
    out.revisions.push(typeof e.workspaceRevision === 'number' ? e.workspaceRevision : null);
    prev = typeof hash === 'string' ? hash : null;
    seq = typeof e.seq === 'number' ? e.seq : seq + 1;
  });
  return out;
}

export function readAudit(file: string): { entries: AuditEntry[]; chainValid: boolean } {
  if (!existsSync(file)) return { entries: [], chainValid: true };
  const entries = readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as AuditEntry);
  let prev: string | null = null;
  let chainValid = true;
  for (const e of entries) {
    const { hash, ...body } = e;
    if (e.prevHash !== prev || hashOf(body) !== hash) chainValid = false;
    prev = hash;
  }
  return { entries, chainValid };
}
