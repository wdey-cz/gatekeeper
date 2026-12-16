// GateKeeper V2 (Stage 3 completion): `doctor --artifacts` inspects schema 1.1 resource snapshots and the durable
// story-level run-only store, read-only. Synthetic trees only; nothing here contacts ADO, Claude or a browser.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { inspectArtifacts, type InspectOptions } from '../compatibility/inspect';
import type { CompatibilityReport, Finding } from '../compatibility/report';
import { ReferenceLibraryService } from '../core/resources/library/store';
import { resolveReferenceResources } from '../core/resources/library/resolve';
import { hashOf } from '../core/publish/store';
import { originalFileName, RunOnlyResourceStore, runOnlyDir, revisionFileName } from '../core/resources/runonly/store';
import { buildLibrarySnapshot } from '../core/resources/snapshot';
import { previewLibraryDocument } from '../core/resources/library/documents';
import { ACTOR, editJson, freshTree, RUN_B, runDir, snapshot, STORY, type Tree } from './fixtures/compatTree';
import { writeRun, type Json } from '../core/__tests__/fixtures/publishFakes';

const PRODUCT = { name: 'Gatekeeper', version: 'test' };
const AUTHOR = 'qa.author';
const inspect = (t: Tree, o: Partial<InspectOptions> = {}) => inspectArtifacts({ repoRoot: t.root, artifactRoot: t.artifactRoot, authorizedReviewers: [ACTOR], product: PRODUCT, now: () => new Date('2026-01-02T00:00:00.000Z'), ...o });
const find = (r: CompatibilityReport, status: Finding['status'], check: string, where?: string) => r.findings.filter((f) => f.status === status && f.check === check && (!where || f.location.includes(where)));
const has = (r: CompatibilityReport, status: Finding['status'], check: string, where?: string) => find(r, status, check, where).length > 0;

async function seedStore(t: Tree) {
  const store = new RunOnlyResourceStore(t.config);
  const rule = (await store.add(STORY, AUTHOR, { type: 'instruction', title: 'Rule', body: 'Prefer synthetic widgets.' })).id;
  const bytes = Buffer.from('Synthetic boundary notes.\n');
  const p = await previewLibraryDocument('Notes.txt', bytes, { allowTicketValues: false });
  const docId = (await store.add(STORY, AUTHOR, { type: 'document', name: 'Notes.txt', bytes, expectedPreviewSha256: p.previewSha256! })).id;
  await store.accept(STORY, AUTHOR, rule);
  await store.accept(STORY, AUTHOR, docId);
  return { store, rule, docId, dir: runOnlyDir(t.config, STORY) };
}

/** Records a snapshot in the fetch stage output of the incomplete run RUN_B (where a pipeline run keeps it), with every stage hash valid. */
function recordSnapshot(t: Tree, snap: unknown): void {
  writeRun(t.config, RUN_B, { stage: 'analyze', snapshot: snap as Json });
}

/** Freezes a 1.1 snapshot into a run, exactly as a library run records it. */
async function freezeInto(t: Tree) {
  const { store } = await seedStore(t);
  const res = await resolveReferenceResources({ config: t.config, library: new ReferenceLibraryService(t.config), runOnly: store }, STORY, ['analysis'], { library: false, runOnly: true });
  const snap = buildLibrarySnapshot(t.config.project, STORY, RUN_B, '2026-01-01T00:00:00.000Z', ['analysis'], res)!;
  recordSnapshot(t, snap);
  return { dir: runDir(t.config, RUN_B), snap };
}

describe('doctor --artifacts: schema 1.1 resource snapshots', () => {
  it('passes a recorded 1.1 snapshot, reads its scopes and changes nothing', async () => {
    const t = await freshTree();
    const { snap } = await freezeInto(t);
    assert.equal(snap.schemaVersion, '1.1');
    const before = snapshot(t.root);
    const r = inspect(t);
    assert.deepEqual(snapshot(t.root), before, 'read-only');
    const f = find(r, 'PASS', 'resource snapshot', RUN_B);
    assert.equal(f.length, 1, JSON.stringify(r.findings.filter((x) => x.status === 'FAIL')));
    assert.match(f[0].explanation, /2 frozen resources/);
    assert.ok(!JSON.stringify(r).includes('Prefer synthetic widgets'), 'no resource content in the report');
    assert.equal(r.findings.filter((x) => x.status === 'FAIL').length, 0);
  });

  it('fails a snapshot whose digest, content or schema is wrong, and never re-resolves', async () => {
    const mutate = async (fn: (snap: Json) => void): Promise<CompatibilityReport> => { const t = await freshTree(); const { snap } = await freezeInto(t); const bad = JSON.parse(JSON.stringify(snap)); fn(bad); recordSnapshot(t, bad); return inspect(t); };
    const digest = await mutate((s) => { s.digest = 'f'.repeat(64); });
    assert.ok(has(digest, 'FAIL', 'resource snapshot', RUN_B), 'a wrong digest is corruption');
    const changed = await mutate((s) => { s.resources[0].text = s.resources[0].text.replace('Prefer synthetic widgets.', 'Prefer other widgets.....'); });
    assert.ok(changed.findings.some((f) => f.status === 'FAIL' && f.runId === RUN_B), 'changed content no longer matches its digest');
    const unsupported = await mutate((s) => { s.schemaVersion = '9.9'; });
    assert.ok(unsupported.findings.some((f) => f.status === 'FAIL' && f.runId === RUN_B), 'an unsupported snapshot version is reported');
    // A damaged stage output (the snapshot lives in the fetch output) is reported by the run store's own hash check.
    const t = await freshTree();
    await freezeInto(t);
    const out = path.join(runDir(t.config, RUN_B), 'stages', 'fetch', 'output.json');
    writeFileSync(out, readFileSync(out, 'utf8').replace('Prefer synthetic widgets.', 'Prefer other widgets.....'));
    assert.ok(inspect(t).findings.some((f) => f.status === 'FAIL' && f.runId === RUN_B));
  });

  it('keeps historical runs without a snapshot compatible (nothing reported for resources)', async () => {
    const t = await freshTree();
    const r = inspect(t);
    assert.equal(r.findings.filter((f) => f.artifactType === 'resource-snapshot').length, 0);
    assert.equal(r.findings.filter((f) => f.status === 'FAIL').length, 0, 'the baseline tree has no failures');
  });
});

describe('doctor --artifacts: durable run-only resources', () => {
  it('passes a consistent store (collection, revisions, original, audit chain) without reporting content', async () => {
    const t = await freshTree();
    await seedStore(t);
    const before = snapshot(t.root);
    const r = inspect(t);
    assert.deepEqual(snapshot(t.root), before, 'read-only');
    const f = find(r, 'PASS', 'run-only resource collection');
    assert.equal(f.length, 1, JSON.stringify(r.findings.filter((x) => x.status !== 'PASS' && x.artifactType !== 'story')));
    assert.match(f[0].explanation, /2 resources \(2 accepted.*2 revision files verified/);
    assert.ok(has(r, 'PASS', 'hash chain intact', 'run-only-resources'));
    assert.ok(!JSON.stringify(r).includes('synthetic widgets') && !JSON.stringify(r).includes('boundary notes'));
    assert.equal(r.findings.filter((x) => x.status === 'FAIL' || x.check === 'recognized artifact').length, 0);
  });

  it('reports a changed revision, a changed or missing original, an unreadable collection and a broken audit chain', async () => {
    const t = await freshTree();
    const { rule, dir } = await seedStore(t);
    const revision = path.join(dir, 'revisions', revisionFileName(rule, 1));
    writeFileSync(revision, readFileSync(revision, 'utf8').replace('Prefer synthetic widgets.', 'Prefer different widgets.'));
    const originals = path.join(dir, 'originals');
    const [orig] = readdirSync(originals);
    writeFileSync(path.join(originals, orig), 'tampered');
    writeFileSync(path.join(dir, 'audit.jsonl'), readFileSync(path.join(dir, 'audit.jsonl'), 'utf8').replace('"action":"add"', '"action":"adx"'));
    const r = inspect(t);
    assert.ok(has(r, 'FAIL', 'identity and content hash', 'revisions'));
    assert.ok(has(r, 'FAIL', 'original file hash', 'originals'));
    assert.ok(has(r, 'FAIL', 'hash chain intact'));
    rmSync(path.join(originals, orig));
    assert.ok(has(inspect(t), 'FAIL', 'original file present'));
    writeFileSync(path.join(dir, 'collection.json'), '{broken');
    assert.ok(has(inspect(t), 'FAIL', 'valid JSON', 'collection.json'));
    writeFileSync(path.join(dir, 'collection.json'), JSON.stringify({ schemaVersion: '9.9' }));
    assert.ok(has(inspect(t), 'FAIL', 'recognized run-only resource schema'));
  });

  it('reports a record that names another project or story, and orphan files without removing them', async () => {
    const t = await freshTree();
    const { dir, docId } = await seedStore(t);
    writeFileSync(path.join(dir, 'revisions', 'TMP-0099.r0001.json'), '{}');
    writeFileSync(path.join(dir, 'originals', `${'0'.repeat(64)}.txt`), 'orphan');
    const r = inspect(t);
    assert.equal(find(r, 'WARNING', 'referenced revision').length, 1);
    assert.equal(find(r, 'WARNING', 'referenced original').length, 1);
    assert.ok(readdirSync(path.join(dir, 'revisions')).includes('TMP-0099.r0001.json'), 'nothing was removed');
    editJson(path.join(dir, 'collection.json'), (c) => { c.storyId = STORY + 7; });
    assert.ok(has(inspect(t), 'FAIL', 'identity'));
    editJson(path.join(dir, 'collection.json'), (c) => { c.storyId = STORY; c.project = 'other'; });
    assert.ok(inspect(t).findings.some((f) => f.status === 'FAIL' && f.artifactType === 'resource-collection'));
    assert.ok(docId);
    assert.ok(originalFileName('a'.repeat(64), 'txt').endsWith('.txt'));
  });

  it('a deleted resource leaves a consistent tree', async () => {
    const t = await freshTree();
    const { store, rule } = await seedStore(t);
    await store.delete(STORY, AUTHOR, rule);
    const r = inspect(t);
    assert.equal(r.findings.filter((x) => x.status === 'FAIL').length, 0, JSON.stringify(r.findings.filter((x) => x.status === 'FAIL')));
    assert.match(find(r, 'PASS', 'run-only resource collection')[0].explanation, /1 deleted record/);
  });
});

describe('doctor --artifacts: schema 1.2 snapshots with chunked documents', () => {
  async function freezeLarge(t: Tree) {
    const store = new RunOnlyResourceStore(t.config);
    const body = Array.from({ length: 30 }, (_, i) => `## Zeta ${i + 1}\n\n${`Ledger${i} amortization depreciation accrual schedules. `.repeat(45)}\n\n`).join('');
    const bytes = Buffer.from(body);
    const p = await previewLibraryDocument('Handbook.md', bytes, { allowTicketValues: false });
    const id = (await store.add(STORY, AUTHOR, { type: 'document', name: 'Handbook.md', bytes, expectedPreviewSha256: p.previewSha256! })).id;
    await store.accept(STORY, AUTHOR, id);
    const res = await resolveReferenceResources({ config: t.config, library: new ReferenceLibraryService(t.config), runOnly: store }, STORY, ['analysis'], { library: false, runOnly: true });
    const snap = buildLibrarySnapshot(t.config.project, STORY, RUN_B, '2026-01-01T00:00:00.000Z', ['analysis'], res)!;
    assert.equal(snap.schemaVersion, '1.2');
    const write = (s: unknown, _digest: string) => recordSnapshot(t, s);
    write(snap, snap.digest);
    return { snap, write };
  }

  it('passes a 1.2 snapshot and reports a damaged chunk map, even when its digest was recomputed', async () => {
    const t = await freshTree();
    const { snap, write } = await freezeLarge(t);
    const ok = inspect(t);
    assert.equal(find(ok, 'PASS', 'resource snapshot', RUN_B).length, 1, JSON.stringify(ok.findings.filter((x) => x.status === 'FAIL')));
    assert.ok(!JSON.stringify(ok).includes('amortization'), 'no document text in the report');
    const bad = JSON.parse(JSON.stringify(snap));
    bad.resources[0].chunked.chunks[3].sha256 = 'f'.repeat(64);
    bad.digest = hashOf(bad.resources);
    write(bad, bad.digest);
    const r = inspect(t);
    const f = find(r, 'FAIL', 'resource snapshot', RUN_B);
    assert.equal(f.length, 1);
    assert.match(f[0].explanation, /damaged chunk map/);
  });
});
