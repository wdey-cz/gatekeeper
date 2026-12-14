import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync, existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import { hashOf } from '../publish/store';

/**
 * The execution log (Execute, stage L1): GateKeeper's own chronological record of every browser action of one execution, across all its cases
 * and attempts, at `<artifact root>/<story>/<run>/executions/<executionId>/execution_log.json`.
 *
 * Ownership. Only the backend writes it, from the calls the ExecutionGateway actually sees and the results it observes. The execution agent
 * has no access to it and its narrative is never a source. Typed text is never recorded (only supplied-value tokens); every string passes
 * the injected redactor, which masks supplied values of any length and strips credentials, tokens and e-mail addresses.
 *
 * Durability. Each record is written before the call is forwarded (status `attempted`) and completed afterwards, so a crash leaves the
 * attempt visible. The whole file is replaced atomically with fsync after every change; `integritySha256` covers the entries. If the log
 * cannot be written, the call is not forwarded (the gateway fails closed).
 *
 * Restoration. This stage records the restoration status model and assigns only `not_required`, `pending` and `not_restorable`; it never
 * restores anything and never claims `restored` (stage L2).
 */

export const EXECUTION_LOG_FILE = 'execution_log.json';
export const EXECUTION_LOG_VERSION = '1.0';

export const RestorationStatus = z.enum(['not_required', 'restored', 'not_restorable', 'restoration_failed', 'restoration_unverified', 'pending']);
export type RestorationStatus = z.infer<typeof RestorationStatus>;
export const CallStatus = z.enum(['attempted', 'succeeded', 'failed', 'denied', 'withheld', 'interrupted']);
export type CallStatus = z.infer<typeof CallStatus>;
export const LogActionType = z.enum(['navigation', 'inspection', 'interaction', 'input', 'create', 'update', 'state-change', 'delete', 'unknown']);
export type LogActionType = z.infer<typeof LogActionType>;
export const CaptureStatus = z.enum(['captured', 'failed', 'unavailable', 'not_applicable']);
export const ClassifiedChange = z.enum(['none', 'transient', 'persistent', 'destructive', 'unclear', 'unknown']);
export const ObservedChange = z.enum(['page-changed', 'no-change-observed', 'not-observable', 'not-checked']);

const Capture = z.object({ capture: CaptureStatus, evidenceId: z.string().nullable(), reason: z.string().nullable() }).strict();
const Detail = z.union([z.string(), z.number(), z.boolean(), z.null(), z.array(z.string())]);

export const LogEntry = z.object({
  seq: z.number().int().min(1),
  at: z.string(),
  completedAt: z.string().nullable(),
  executionId: z.string(),
  attemptId: z.string(),
  localCaseId: z.string(),
  /** The approved plan action (sm1ActionId) the call named; null when the call named none. */
  actionId: z.string().nullable(),
  tool: z.string(),
  actionType: LogActionType,
  /** attempted: forwarded or about to be, no result yet. succeeded/failed: forwarded with that result. denied/withheld: never performed. */
  status: CallStatus,
  /** Origin and path with identifiers masked; never page content. */
  page: z.string().nullable(),
  /** The inspected control (role and accessible name), when the gateway inspected one. */
  target: z.object({ role: z.string().nullable(), name: z.string().nullable() }).strict().nullable(),
  /** The affected record's identifier. Null unless it is known; the gateway does not parse it. */
  recordId: z.string().nullable(),
  /** Redacted argument summary. Typed text is never recorded. */
  details: z.record(z.string(), Detail),
  dataChange: z.object({ classified: ClassifiedChange, observed: ObservedChange }).strict(),
  before: Capture,
  after: Capture,
  /** The evidence the call stored for the agent to cite, if any. */
  evidenceId: z.string().nullable(),
  /** Assertions whose cited evidence is this call's evidence (set when the case is finished). */
  assertionIds: z.array(z.string()),
  restoration: z.object({ applicable: z.boolean().nullable(), status: RestorationStatus, reason: z.string().nullable() }).strict(),
  reason: z.string().nullable(),
  error: z.string().nullable(),
}).strict();
export type LogEntry = z.infer<typeof LogEntry>;

export const ExecutionLogDoc = z.object({
  schemaVersion: z.literal(EXECUTION_LOG_VERSION),
  kind: z.literal('gatekeeper-execution-log'),
  project: z.string(),
  storyId: z.number().int(),
  generationRunId: z.string(),
  executionId: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  revision: z.number().int().min(0),
  entries: z.array(LogEntry).max(50_000),
  /** SHA-256 of the canonical entries. */
  integritySha256: z.string().regex(/^[0-9a-f]{64}$/),
  note: z.string(),
}).strict();
export type ExecutionLogDoc = z.infer<typeof ExecutionLogDoc>;

export interface LogIds { project: string; storyId: number; runId: string; executionId: string }
export interface BeginInfo { attemptId: string; localCaseId: string; actionId: string | null; tool: string; actionType: LogActionType; details: Record<string, unknown> }
export interface EndInfo {
  status: Exclude<CallStatus, 'attempted'>; page: string | null; target: LogEntry['target']; dataChange: LogEntry['dataChange'];
  before: LogEntry['before']; after: LogEntry['after']; evidenceId: string | null; reason: string | null; error: string | null;
}

const NOTE = 'Written by GateKeeper from the calls the execution gateway saw. Typed text, secrets and page content are never recorded here; evidence is referenced by ID.';
export const NO_CAPTURE: LogEntry['before'] = { capture: 'not_applicable', evidenceId: null, reason: null };
const WRITE_CLASSES = new Set(['persistent', 'destructive', 'unclear']);

/** True when the call was a data-changing interaction (as classified by the gateway, not as observed). */
export const isDataChanging = (e: Pick<LogEntry, 'dataChange'>): boolean => WRITE_CLASSES.has(e.dataChange.classified);

/**
 * The restoration status of a finished call at this stage. Nothing is restored here: a performed data-changing interaction is `pending`
 * (no restoration attempted) or, when its original state could not be captured, `not_restorable` with that reason.
 */
export function initialRestoration(e: Pick<LogEntry, 'status' | 'dataChange' | 'before'>): LogEntry['restoration'] {
  if (!isDataChanging(e)) return { applicable: false, status: 'not_required', reason: null };
  if (e.status === 'denied' || e.status === 'withheld') return { applicable: false, status: 'not_required', reason: 'The call was not performed.' };
  if (e.status === 'interrupted') return { applicable: null, status: 'pending', reason: 'The call was interrupted; whether it changed data is unknown, and no restoration has been attempted.' };
  if (e.status === 'failed') return { applicable: null, status: 'pending', reason: 'The call reported an error; whether it changed data is unknown, and no restoration has been attempted.' };
  if (e.before.capture !== 'captured') return { applicable: true, status: 'not_restorable', reason: `The original state was not captured${e.before.reason ? ` (${e.before.reason})` : ''}, so there is nothing to restore it from.` };
  return { applicable: true, status: 'pending', reason: 'No restoration has been attempted.' };
}

export class ExecutionLogError extends Error {}

function writeDurably(file: string, content: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
  const fd = openSync(tmp, 'wx');
  try { writeSync(fd, content, null, 'utf8'); fsyncSync(fd); } finally { closeSync(fd); }
  const transient = new Set(['EPERM', 'EACCES', 'EBUSY']);
  for (let i = 0; ; i += 1) {
    try { renameSync(tmp, file); return; } catch (error) {
      if (i >= 10 || !transient.has((error as NodeJS.ErrnoException).code ?? '')) { rmSync(tmp, { force: true }); throw error; }
      const until = Date.now() + 20 * (i + 1);
      while (Date.now() < until) { /* brief synchronous wait: this writer must stay synchronous */ }
    }
  }
}

/** Reads and verifies a log: null when absent; a problem string (never a repaired file) when it is damaged or foreign. */
export function readExecutionLog(file: string, ids?: LogIds): { doc: ExecutionLogDoc | null; problem: string | null } {
  if (!existsSync(file)) return { doc: null, problem: null };
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(file, 'utf8')); } catch { return { doc: null, problem: 'The execution log cannot be read; it is not changed or repaired.' }; }
  const parsed = ExecutionLogDoc.safeParse(raw);
  if (!parsed.success) return { doc: null, problem: 'The execution log does not match its schema; it is not changed or repaired.' };
  const doc = parsed.data;
  if (hashOf(doc.entries) !== doc.integritySha256) return { doc: null, problem: 'The execution log does not match its recorded hash; it is not changed or repaired.' };
  if (ids && (doc.project !== ids.project || doc.storyId !== ids.storyId || doc.generationRunId !== ids.runId || doc.executionId !== ids.executionId)) {
    return { doc: null, problem: 'The execution log belongs to another project, story, run or execution; it is not used.' };
  }
  return { doc, problem: null };
}

/** The single writer of one execution's log (one engine, cases run one after another). */
export class ExecutionLogWriter {
  private doc: ExecutionLogDoc;

  constructor(private readonly file: string, private readonly ids: LogIds, private readonly redact: (s: string) => string, private readonly now: () => Date = () => new Date()) {
    const { doc, problem } = readExecutionLog(file, ids);
    if (problem) throw new ExecutionLogError(problem);
    this.doc = doc ?? this.fresh();
    if (!doc) this.flush();
  }

  private fresh(): ExecutionLogDoc {
    const at = this.now().toISOString();
    return { schemaVersion: EXECUTION_LOG_VERSION, kind: 'gatekeeper-execution-log', project: this.ids.project, storyId: this.ids.storyId, generationRunId: this.ids.runId, executionId: this.ids.executionId, createdAt: at, updatedAt: at, revision: 0, entries: [], integritySha256: hashOf([]), note: NOTE };
  }

  private flush(): void {
    this.doc.revision += 1;
    this.doc.updatedAt = this.now().toISOString();
    this.doc.integritySha256 = hashOf(this.doc.entries);
    writeDurably(this.file, `${JSON.stringify(ExecutionLogDoc.parse(this.doc), null, 2)}\n`);
  }

  /** A deep copy of the current document. */
  snapshot(): ExecutionLogDoc { return structuredClone(this.doc); }

  /** Redacts every string, at any depth (supplied values of any length are masked by the injected redactor). */
  private clean<T>(value: T): T {
    if (typeof value === 'string') return this.redact(value) as T;
    if (Array.isArray(value)) return value.map((v) => this.clean(v)) as T;
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, this.clean(v)])) as T;
    return value;
  }

  /** Records an attempted call before it is forwarded. Returns its sequence number. */
  begin(i: BeginInfo): number {
    const seq = (this.doc.entries.at(-1)?.seq ?? 0) + 1;
    const details = this.clean(i.details) as Record<string, z.infer<typeof Detail>>;
    this.doc.entries.push({
      seq, at: this.now().toISOString(), completedAt: null, executionId: this.ids.executionId, attemptId: i.attemptId, localCaseId: i.localCaseId, actionId: i.actionId === null ? null : this.clean(i.actionId),
      tool: i.tool, actionType: i.actionType, status: 'attempted', page: null, target: null, recordId: null, details,
      dataChange: { classified: 'unknown', observed: 'not-checked' }, before: NO_CAPTURE, after: NO_CAPTURE, evidenceId: null, assertionIds: [],
      restoration: { applicable: null, status: 'pending', reason: 'The call has not finished.' }, reason: null, error: null,
    });
    try { this.flush(); } catch (error) { this.doc.entries.pop(); this.doc.revision -= 1; throw new ExecutionLogError(`The execution log could not be written: ${(error as Error).message}`); }
    return seq;
  }

  /** Completes a call with what the gateway observed. */
  end(seq: number, r: EndInfo): void {
    const e = this.doc.entries.find((x) => x.seq === seq);
    if (!e) throw new ExecutionLogError(`No log record ${seq}.`);
    Object.assign(e, {
      completedAt: this.now().toISOString(), status: r.status, page: r.page === null ? null : this.clean(r.page),
      target: r.target ? { role: r.target.role === null ? null : this.clean(r.target.role), name: r.target.name === null ? null : this.clean(r.target.name) } : null,
      dataChange: r.dataChange, before: this.clean(r.before), after: this.clean(r.after), evidenceId: r.evidenceId, reason: r.reason === null ? null : this.clean(r.reason), error: r.error === null ? null : this.clean(r.error),
    } satisfies Partial<LogEntry>);
    e.restoration = initialRestoration(e);
    this.flush();
  }

  /** Closes records of an attempt (and case) that never completed (a crash, a session cut short). Returns how many were closed. */
  closeOpen(match: { attemptId?: string; localCaseId?: string } = {}): number {
    let n = 0;
    for (const e of this.doc.entries) {
      if (e.status !== 'attempted') continue;
      if (match.attemptId && e.attemptId !== match.attemptId) continue;
      if (match.localCaseId && e.localCaseId !== match.localCaseId) continue;
      e.status = 'interrupted';
      e.completedAt = this.now().toISOString();
      e.reason = 'The call did not finish (the process or the session ended first).';
      // A write that never finished may or may not have changed data: it is unclear, and stays outstanding rather than being dropped.
      if (['create', 'update', 'state-change', 'delete'].includes(e.actionType)) e.dataChange = { classified: 'unclear', observed: 'not-observable' };
      e.restoration = initialRestoration({ ...e, status: 'interrupted' });
      n += 1;
    }
    if (n) this.flush();
    return n;
  }

  /** Links the assertions of a finished case to the calls whose stored evidence they cite. */
  linkAssertions(attemptId: string, localCaseId: string, assertions: Array<{ assertionId: string; evidenceIds: string[] }>): void {
    let changed = false;
    for (const e of this.doc.entries) {
      if (e.attemptId !== attemptId || e.localCaseId !== localCaseId || !e.evidenceId) continue;
      const ids = assertions.filter((a) => a.evidenceIds.includes(e.evidenceId!)).map((a) => a.assertionId);
      if (ids.length && ids.some((id) => !e.assertionIds.includes(id))) { e.assertionIds = [...new Set([...e.assertionIds, ...ids])]; changed = true; }
    }
    if (changed) this.flush();
  }
}

// ------------------------------------------------------------------ display summary (derived, never stored)

export interface CaseLogSummary {
  localCaseId: string;
  actions: number;
  dataChanging: number;
  restored: number;
  notRestorable: number;
  restorationFailed: number;
  restorationUnverified: number;
  pending: number;
}
export interface OutstandingChange {
  seq: number; attemptId: string; localCaseId: string; actionId: string | null; tool: string; operation: LogActionType; recordId: string | null; page: string | null;
  status: RestorationStatus; reason: string | null; evidenceId: string | null; beforeEvidenceId: string | null; afterEvidenceId: string | null;
}
export interface ExecutionLogView {
  executionId: string;
  revision: number;
  updatedAt: string;
  entries: LogEntry[];
  cases: CaseLogSummary[];
  outstanding: OutstandingChange[];
  /** True when every data-changing call has a verified restoration (or none changed data). Never true while anything is outstanding. */
  allRestoredVerified: boolean;
}

const OUTSTANDING = new Set<RestorationStatus>(['pending', 'not_restorable', 'restoration_failed', 'restoration_unverified']);

/** The per-case counts and the outstanding changes, computed from the stored entries only. Restoration results never alter a test outcome. */
export function summarizeLog(doc: ExecutionLogDoc): ExecutionLogView {
  const byCase = new Map<string, CaseLogSummary>();
  const outstanding: OutstandingChange[] = [];
  for (const e of doc.entries) {
    const s = byCase.get(e.localCaseId) ?? { localCaseId: e.localCaseId, actions: 0, dataChanging: 0, restored: 0, notRestorable: 0, restorationFailed: 0, restorationUnverified: 0, pending: 0 };
    byCase.set(e.localCaseId, s);
    s.actions += 1;
    const changed = isDataChanging(e) && e.status !== 'denied' && e.status !== 'withheld';
    if (changed) s.dataChanging += 1;
    if (!changed && e.restoration.status === 'not_required') continue;
    switch (e.restoration.status) {
      case 'restored': s.restored += 1; break;
      case 'not_restorable': s.notRestorable += 1; break;
      case 'restoration_failed': s.restorationFailed += 1; break;
      case 'restoration_unverified': s.restorationUnverified += 1; break;
      case 'pending': s.pending += 1; break;
      default: break;
    }
    if (OUTSTANDING.has(e.restoration.status)) {
      outstanding.push({ seq: e.seq, attemptId: e.attemptId, localCaseId: e.localCaseId, actionId: e.actionId, tool: e.tool, operation: e.actionType, recordId: e.recordId, page: e.page, status: e.restoration.status, reason: e.restoration.reason, evidenceId: e.evidenceId, beforeEvidenceId: e.before.evidenceId, afterEvidenceId: e.after.evidenceId });
    }
  }
  return { executionId: doc.executionId, revision: doc.revision, updatedAt: doc.updatedAt, entries: doc.entries, cases: [...byCase.values()], outstanding, allRestoredVerified: outstanding.length === 0 && doc.entries.some((e) => e.restoration.status === 'restored') };
}
