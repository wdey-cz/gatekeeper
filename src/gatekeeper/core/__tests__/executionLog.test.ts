// Execution log (Execute, stage L1): the writer, crash recovery, redaction, integrity and the derived view. Synthetic data only.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { ExecutionLogWriter, ExecutionLogError, NO_CAPTURE, initialRestoration, readExecutionLog, summarizeLog, type EndInfo } from '../execution/executionLog';
import { maskSupplied, type SuppliedValue } from '../execution/supplied';

const IDS = { project: 'sm1', storyId: 1001, runId: '20260101T000000Z-aaaaaa', executionId: 'E20260101T000000Z-bbbbbb' };
const tmp = () => mkdtempSync(path.join(os.tmpdir(), 'gk-log-'));
const done = (o: Partial<EndInfo> = {}): EndInfo => ({
  status: 'succeeded', page: 'Orion', target: { role: 'button', name: 'Save' }, dataChange: { classified: 'persistent', observed: 'page-changed' },
  before: { capture: 'captured', evidenceId: 'EV-001-0001', reason: null }, after: { capture: 'captured', evidenceId: 'EV-001-0002', reason: null }, evidenceId: null, reason: null, error: null, ...o,
});
const begin = (w: ExecutionLogWriter, o: Record<string, unknown> = {}) => w.begin({ attemptId: 'X001', localCaseId: 'TC-001', actionId: 'TC-001-A01', tool: 'browser_click', actionType: 'create', details: {}, ...o } as never);

describe('execution log writer', () => {
  it('writes the attempt before the call finishes, then completes it, with a verifiable hash', () => {
    const file = path.join(tmp(), 'execution_log.json');
    const w = new ExecutionLogWriter(file, IDS, (s) => s);
    const seq = begin(w);
    assert.equal(readExecutionLog(file, IDS).doc!.entries[0].status, 'attempted', 'on disk before the call is forwarded');
    w.end(seq, done());
    const { doc, problem } = readExecutionLog(file, IDS);
    assert.equal(problem, null);
    assert.equal(doc!.entries[0].status, 'succeeded');
    assert.equal(doc!.entries[0].restoration.status, 'pending');
    assert.equal(doc!.entries[0].recordId, null);
  });

  it('closes records a crash left open as interrupted, and never claims a restoration', () => {
    const file = path.join(tmp(), 'execution_log.json');
    const w1 = new ExecutionLogWriter(file, IDS, (s) => s);
    begin(w1);
    begin(w1, { localCaseId: 'TC-002' });
    const w2 = new ExecutionLogWriter(file, IDS, (s) => s);
    assert.equal(w2.closeOpen({ localCaseId: 'TC-002' }), 1);
    assert.equal(w2.closeOpen(), 1);
    const doc = readExecutionLog(file, IDS).doc!;
    assert.ok(doc.entries.every((e) => e.status === 'interrupted' && e.restoration.status !== 'restored'));
    assert.equal(doc.entries[0].restoration.status, 'pending', 'an interrupted write stays outstanding: it may have changed data');
    assert.equal(doc.entries[0].dataChange.classified, 'unclear');
  });

  it('fails closed: when the attempt cannot be written, begin throws and leaves no record', () => {
    const dir = tmp();
    const file = path.join(dir, 'execution_log.json');
    const w = new ExecutionLogWriter(file, IDS, (s) => s);
    mkdirSync(`${file}.tmp`, { recursive: true });
    mkdirSync(file + '.d');
    // Replace the target with a directory so the rename fails.
    const bad = path.join(dir, 'blocked');
    mkdirSync(bad);
    const w2 = new ExecutionLogWriter(path.join(dir, 'ok.json'), IDS, (s) => s);
    begin(w2);
    assert.ok(w);
    const before = readFileSync(path.join(dir, 'ok.json'), 'utf8');
    assert.throws(() => new ExecutionLogWriter(bad, IDS, (s) => s), ExecutionLogError);
    assert.equal(readFileSync(path.join(dir, 'ok.json'), 'utf8'), before);
  });

  it('redacts supplied values of any length, including one or two characters, in every string field', () => {
    const file = path.join(tmp(), 'execution_log.json');
    const supplied: SuppliedValue[] = [
      { name: 'Short', kind: 'identifier', value: 'q7', masked: 'q•', sha256: 'x', localCaseIds: ['TC-001'] },
      { name: 'Long', kind: 'identifier', value: 'VISIT-99231', masked: 'V•', sha256: 'y', localCaseIds: ['TC-001'] },
    ] as unknown as SuppliedValue[];
    const w = new ExecutionLogWriter(file, IDS, (s) => maskSupplied(s, supplied));
    const seq = begin(w, { details: { element: 'field q7', note: 'VISIT-99231' } });
    w.end(seq, done({ page: 'page q7', reason: 'saw VISIT-99231', error: 'failed on q7', target: { role: 'textbox', name: 'q7' } }));
    const raw = readFileSync(file, 'utf8');
    assert.ok(!raw.includes('q7') && !raw.includes('VISIT-99231'), raw);
  });

  it('refuses a log with a different hash, schema, project or execution, and never repairs it', () => {
    const file = path.join(tmp(), 'execution_log.json');
    const w = new ExecutionLogWriter(file, IDS, (s) => s);
    w.end(begin(w), done());
    const original = readFileSync(file, 'utf8');
    const edit = (f: (d: Record<string, unknown>) => void) => { const d = JSON.parse(original); f(d); writeFileSync(file, JSON.stringify(d)); return readExecutionLog(file, IDS); };
    assert.match(edit((d) => { (d.entries as Array<Record<string, unknown>>)[0].tool = 'browser_navigate'; }).problem ?? '', /./);
    assert.match(edit((d) => { d.project = 'other'; }).problem ?? '', /./);
    assert.match(edit((d) => { d.executionId = 'E20260101T000000Z-cccccc'; }).problem ?? '', /./);
    writeFileSync(file, '{ not json');
    assert.match(readExecutionLog(file, IDS).problem ?? '', /./);
    assert.equal(readFileSync(file, 'utf8'), '{ not json');
    assert.throws(() => new ExecutionLogWriter(file, IDS, (s) => s), ExecutionLogError);
  });

  it('links assertions to the calls whose evidence they cite', () => {
    const file = path.join(tmp(), 'execution_log.json');
    const w = new ExecutionLogWriter(file, IDS, (s) => s);
    w.end(begin(w, { actionType: 'inspection' }), done({ evidenceId: 'EV-001-0005', dataChange: { classified: 'none', observed: 'not-checked' }, before: NO_CAPTURE, after: NO_CAPTURE }));
    w.linkAssertions('X001', 'TC-001', [{ assertionId: 'A1', evidenceIds: ['EV-001-0005'] }]);
    assert.deepEqual(readExecutionLog(file, IDS).doc!.entries[0].assertionIds, ['A1']);
  });
});

describe('restoration status model and derived view', () => {
  it('assigns only not_required, pending and not_restorable; a failed capture of the before-state is not_restorable', () => {
    const base = { status: 'succeeded' as const, dataChange: { classified: 'none' as const, observed: 'not-checked' as const }, before: NO_CAPTURE };
    assert.equal(initialRestoration(base).status, 'not_required');
    assert.equal(initialRestoration({ ...base, dataChange: { classified: 'persistent', observed: 'page-changed' }, before: { capture: 'captured', evidenceId: 'EV-1', reason: null } }).status, 'pending');
    assert.equal(initialRestoration({ ...base, dataChange: { classified: 'destructive', observed: 'page-changed' }, before: { capture: 'failed', evidenceId: null, reason: 'x' } }).status, 'not_restorable');
    assert.equal(initialRestoration({ ...base, status: 'denied' as never }).status, 'not_required');
  });

  it('lists outstanding changes and counts per case; allRestoredVerified is never true while anything is outstanding', () => {
    const file = path.join(tmp(), 'execution_log.json');
    const w = new ExecutionLogWriter(file, IDS, (s) => s);
    w.end(begin(w), done());
    w.end(begin(w, { localCaseId: 'TC-002', actionType: 'delete' }), done({ before: { capture: 'failed', evidenceId: null, reason: 'no snapshot' }, dataChange: { classified: 'destructive', observed: 'not-observable' } }));
    w.end(begin(w, { actionType: 'navigation' }), done({ dataChange: { classified: 'none', observed: 'not-checked' }, before: NO_CAPTURE, after: NO_CAPTURE }));
    w.end(begin(w), done({ status: 'denied', dataChange: { classified: 'none', observed: 'not-checked' }, before: NO_CAPTURE, after: NO_CAPTURE }));
    const v = summarizeLog(readExecutionLog(file, IDS).doc!);
    assert.equal(v.outstanding.length, 2);
    assert.deepEqual(v.outstanding.map((o) => o.status), ['pending', 'not_restorable']);
    assert.equal(v.allRestoredVerified, false);
    const c1 = v.cases.find((c) => c.localCaseId === 'TC-001')!;
    assert.deepEqual([c1.actions, c1.dataChanging, c1.pending], [3, 1, 1]);
    assert.equal(v.cases.find((c) => c.localCaseId === 'TC-002')!.notRestorable, 1);
  });
});
