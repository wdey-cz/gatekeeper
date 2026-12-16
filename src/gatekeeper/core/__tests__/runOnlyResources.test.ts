// GateKeeper V2, Stage 3 completion: run-only resources are durable, story-level and never consumed. Any authenticated user
// submits and reviews; edits are new revisions that need new review; retire and delete are explicit. Synthetic data only.
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { inspectAuditChain } from '../publish/store';
import { previewLibraryDocument } from '../resources/library/documents';
import { LibraryError } from '../resources/library/store';
import { RUN_ONLY_NOTICE, RunOnlyResourceStore, originalFileName, runOnlyDir, revisionFileName, type RunOnlyInput } from '../resources/runonly/store';
import { ACTOR, newRepo, STORY } from './fixtures/publishFakes';

const AUTHOR = 'qa.author';
const OTHER = 'someone.else';
const T0 = Date.parse('2026-12-11T10:00:00.000Z');

function setup() {
  const repo = newRepo();
  const clock = { ms: T0 };
  const make = () => new RunOnlyResourceStore(repo.config, { now: () => new Date(clock.ms) });
  return { repo, root: repo.root, clock, store: make(), make };
}
const link = (key = 'style_guide', url = 'https://docs.example.com/style'): RunOnlyInput => ({ type: 'link', key, url });
const ins = (body = 'Prefer synthetic widgets.', title = 'Boundaries'): RunOnlyInput => ({ type: 'instruction', title, body });
const code = (c: string) => (x: unknown) => x instanceof LibraryError && x.code === c;
const ids = (v: { resources: Array<{ id: string }> }) => v.resources.map((r) => r.id);
async function doc(name: string, text: string): Promise<RunOnlyInput> {
  const bytes = Buffer.from(text);
  const p = await previewLibraryDocument(name, bytes, { allowTicketValues: false });
  return { type: 'document', name, bytes, expectedPreviewSha256: p.previewSha256! };
}

describe('run-only resources: submission and review', () => {
  it('lets any user submit; records who and when; starts Pending and never effective', async () => {
    const { store } = setup();
    const r = await store.add(STORY, OTHER, link());
    assert.equal(r.id, 'TMP-0001');
    const v = store.view(STORY, OTHER);
    assert.equal(v.resources[0].status, 'pending');
    assert.equal(v.resources[0].revision, 1);
    assert.equal(v.resources[0].submittedBy, OTHER);
    assert.equal(v.resources[0].submittedAt, '2026-12-11T10:00:00.000Z');
    assert.equal(v.resources[0].reviewedBy, null);
    assert.equal(v.notice, RUN_ONLY_NOTICE);
    assert.match(v.notice, /survive a restart/);
    assert.doesNotMatch(v.notice, /two hours|expire/);
    assert.deepEqual(store.effective(STORY).entries, []);
    assert.deepEqual(store.effective(STORY).excluded.map((x) => x.reason), ['Pending: not accepted yet.']);
  });

  it('lets any authenticated user accept or reject, including the submitter, and records who and when', async () => {
    const { store, clock } = setup();
    const a = (await store.add(STORY, AUTHOR, ins())).id;
    const b = (await store.add(STORY, AUTHOR, link())).id;
    const c = (await store.add(STORY, AUTHOR, link('third_ref', 'https://docs.example.com/third'))).id;
    clock.ms += 60_000;
    await store.accept(STORY, AUTHOR, a);
    await store.reject(STORY, AUTHOR, b);
    await store.accept(STORY, OTHER, c);
    const v = store.view(STORY, OTHER);
    assert.deepEqual(v.resources.map((r) => [r.id, r.status, r.submittedBy, r.reviewedBy, r.reviewedAt]), [
      [a, 'accepted', AUTHOR, AUTHOR, '2026-12-11T10:01:00.000Z'], [b, 'rejected', AUTHOR, AUTHOR, '2026-12-11T10:01:00.000Z'], [c, 'accepted', AUTHOR, OTHER, '2026-12-11T10:01:00.000Z'],
    ]);
    await assert.rejects(store.accept(STORY, ACTOR, a), code('invalid-state'), 'a decision is final');
    await assert.rejects(store.accept(STORY, 'bad/name', a), code('invalid-input'));
    await assert.rejects(store.accept(STORY, ACTOR, 'TMP-0099'), code('not-found'));
  });

  it('only accepted resources are effective; pending and rejected ones never reach the AI', async () => {
    const { store } = setup();
    const acc = (await store.add(STORY, AUTHOR, ins('Accepted text.', 'Accepted'))).id;
    const pen = (await store.add(STORY, AUTHOR, ins('Pending text.', 'Pending'))).id;
    const rej = (await store.add(STORY, AUTHOR, ins('Rejected text.', 'Rejected'))).id;
    await store.accept(STORY, AUTHOR, acc);
    await store.reject(STORY, OTHER, rej);
    const e = store.effective(STORY);
    assert.deepEqual(e.entries.map((x) => x.id), [acc]);
    assert.deepEqual(e.excluded.map((x) => x.id).sort(), [pen, rej].sort());
    assert.ok(!JSON.stringify(e.excluded).includes('text.'), 'excluded entries carry no content');
  });

  it('applies the same content rules as the library and refuses duplicates', async () => {
    const { store } = setup();
    await assert.rejects(store.add(STORY, AUTHOR, link('k', 'http://docs.example.com/x')), code('invalid-input'));
    await assert.rejects(store.add(STORY, AUTHOR, ins('The token: sk-abcdefghijklmnopqrstuvwxyz0123456789')), code('invalid-input'));
    await store.add(STORY, AUTHOR, link());
    await assert.rejects(store.add(STORY, AUTHOR, link()), code('duplicate'));
  });
});

describe('run-only resources: durability and reuse', () => {
  it('survive a restart with identity, hashes, submission and review metadata intact', async () => {
    const { store, make, clock } = setup();
    const id = (await store.add(STORY, AUTHOR, ins())).id;
    clock.ms += 5000;
    await store.accept(STORY, OTHER, id);
    const before = store.effective(STORY).entries[0];
    const restarted = make(); // a new process: nothing in memory
    const after = restarted.effective(STORY).entries[0];
    assert.deepEqual(after, before);
    assert.equal(after.reviewedBy, OTHER);
    assert.match(after.contentSha256, /^[0-9a-f]{64}$/);
    assert.equal((await restarted.add(STORY, AUTHOR, link())).id, 'TMP-0002', 'IDs continue after a restart');
  });

  it('are read, never consumed: every later run of the story sees the same accepted entries', async () => {
    const { store } = setup();
    const id = (await store.add(STORY, AUTHOR, ins())).id;
    await store.accept(STORY, AUTHOR, id);
    const first = store.effective(STORY);
    for (let i = 0; i < 3; i += 1) assert.deepEqual(store.effective(STORY), first);
    assert.equal(store.view(STORY, AUTHOR).resources[0].status, 'accepted');
  });

  it('keep every story apart, and a story with no resources creates nothing on read', () => {
    const { store, root } = setup();
    const before = readdirSync(root);
    assert.deepEqual(store.view(STORY, AUTHOR).resources, []);
    assert.deepEqual(store.effective(STORY).entries, []);
    assert.deepEqual(readdirSync(root), before);
  });

  it('are isolated by story and by project', async () => {
    const { store, repo, clock } = setup();
    const id = (await store.add(STORY, AUTHOR, ins())).id;
    await store.accept(STORY, AUTHOR, id);
    assert.deepEqual(store.view(STORY + 1, AUTHOR).resources, []);
    assert.deepEqual(store.effective(STORY + 1).entries, []);
    await assert.rejects(store.accept(STORY + 1, AUTHOR, id), code('not-found'));
    // A record that names another project is refused, never used.
    const file = path.join(runOnlyDir(repo.config, STORY), 'collection.json');
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    writeFileSync(file, JSON.stringify({ ...raw, project: 'other' }));
    const again = new RunOnlyResourceStore(repo.config, { now: () => new Date(clock.ms) });
    assert.throws(() => again.effective(STORY), code('invalid-state'));
    assert.throws(() => again.view(STORY, AUTHOR), code('invalid-state'));
  });

  it('concurrent submissions and reviews neither lose nor duplicate anything', async () => {
    const { store, make } = setup();
    const other = make(); // a second service instance on the same files, as a second run or request would be
    const results = await Promise.all([
      store.add(STORY, AUTHOR, ins('One.', 'One')), other.add(STORY, AUTHOR, ins('Two.', 'Two')), store.add(STORY, AUTHOR, ins('Three.', 'Three')), other.add(STORY, AUTHOR, ins('Four.', 'Four')),
    ]);
    assert.deepEqual(results.map((r) => r.id).sort(), ['TMP-0001', 'TMP-0002', 'TMP-0003', 'TMP-0004']);
    await Promise.all(results.map((r, i) => (i % 2 ? other : store).accept(STORY, AUTHOR, r.id)));
    assert.equal(store.effective(STORY).entries.length, 4);
    const audit = inspectAuditChain(path.join(runOnlyDir(store['config'], STORY), 'audit.jsonl'));
    assert.equal(audit.firstBreak, null);
    assert.equal(audit.entries, 8);
  });
});

describe('run-only resources: revisions, retirement and deletion', () => {
  it('a change is a new revision that is Pending and not effective until accepted again; history stays', async () => {
    const { store, repo } = setup();
    const id = (await store.add(STORY, AUTHOR, ins('First rule.'))).id;
    await store.accept(STORY, AUTHOR, id);
    const r = await store.revise(STORY, OTHER, id, ins('Second rule.'));
    assert.equal(r.revision, 2);
    const v = store.view(STORY, AUTHOR).resources[0];
    assert.deepEqual([v.status, v.revision, v.reviewedBy, v.submittedBy], ['pending', 2, null, OTHER]);
    assert.deepEqual(store.effective(STORY).entries, [], 'the earlier acceptance does not carry over');
    await assert.rejects(store.accept(STORY, AUTHOR, id, 1), code('invalid-state'), 'a stale review is refused');
    await store.accept(STORY, AUTHOR, id, 2);
    assert.match(JSON.stringify(store.effective(STORY).entries[0].content), /Second rule/);
    const dir = runOnlyDir(repo.config, STORY);
    assert.ok(existsSync(path.join(dir, 'revisions', revisionFileName(id, 1))), 'revision 1 is kept');
    await assert.rejects(store.revise(STORY, AUTHOR, id, ins('Second rule.')), code('invalid-state'), 'identical content is not a revision');
    await assert.rejects(store.revise(STORY, AUTHOR, id, link()), code('invalid-input'), 'the type cannot change');
  });

  it('retiring takes a resource out of use but keeps its content; it cannot be revised or reused', async () => {
    const { store, repo } = setup();
    const id = (await store.add(STORY, AUTHOR, ins())).id;
    await store.accept(STORY, AUTHOR, id);
    await store.retire(STORY, OTHER, id);
    assert.deepEqual(store.effective(STORY), { entries: [], excluded: [] });
    assert.equal(store.view(STORY, AUTHOR).resources[0].status, 'retired');
    assert.ok(existsSync(path.join(runOnlyDir(repo.config, STORY), 'revisions', revisionFileName(id, 1))));
    await assert.rejects(store.retire(STORY, AUTHOR, id), code('invalid-state'));
    await assert.rejects(store.revise(STORY, AUTHOR, id, ins('Other.')), code('invalid-state'));
  });

  it('deleting is explicit, removes the content and the original file, and leaves a hash-only record and an audit entry', async () => {
    const { store, repo } = setup();
    const input = await doc('Notes.txt', 'Synthetic delete me.\n');
    const id = (await store.add(STORY, AUTHOR, input)).id;
    await store.accept(STORY, AUTHOR, id);
    const dir = runOnlyDir(repo.config, STORY);
    const original = readdirSync(path.join(dir, 'originals'))[0];
    await store.delete(STORY, OTHER, id);
    assert.deepEqual(store.view(STORY, AUTHOR).resources, []);
    assert.deepEqual(store.effective(STORY), { entries: [], excluded: [] });
    assert.equal(existsSync(path.join(dir, 'originals', original)), false);
    assert.equal(existsSync(path.join(dir, 'revisions', revisionFileName(id, 1))), false);
    assert.ok(!readFileSync(path.join(dir, 'collection.json'), 'utf8').includes('Synthetic delete me'));
    const audit = readFileSync(path.join(dir, 'audit.jsonl'), 'utf8');
    assert.match(audit, /"action":"delete"/);
    assert.ok(!audit.includes('Synthetic delete me'), 'no content in the audit');
    await assert.rejects(store.delete(STORY, AUTHOR, id), code('invalid-state'));
  });

  it('nothing is ever deleted or changed silently by reading, accepting or reusing', async () => {
    const { store, repo } = setup();
    const id = (await store.add(STORY, AUTHOR, ins())).id;
    await store.accept(STORY, AUTHOR, id);
    const dir = runOnlyDir(repo.config, STORY);
    const snapshot = () => readdirSync(dir, { recursive: true }).map(String).sort().map((f) => [f, existsSync(path.join(dir, f))]);
    const before = JSON.stringify(snapshot());
    store.effective(STORY); store.view(STORY, AUTHOR);
    assert.equal(JSON.stringify(snapshot()), before);
  });
});

describe('run-only resources: documents and integrity', () => {
  it('keeps the original upload byte for byte, with its SHA-256, independent of the extracted text', async () => {
    const { store, repo } = setup();
    const text = 'Synthetic boundary notes for the widget catalogue.\n';
    const id = (await store.add(STORY, AUTHOR, await doc('Boundary notes.txt', text))).id;
    await store.accept(STORY, AUTHOR, id);
    const e = store.effective(STORY).entries[0];
    assert.equal(e.content.type, 'document');
    if (e.content.type !== 'document') return;
    const file = path.join(runOnlyDir(repo.config, STORY), 'originals', originalFileName(e.content.fileSha256, e.content.format));
    assert.equal(readFileSync(file, 'utf8'), text);
    const shown = JSON.stringify(store.view(STORY, AUTHOR));
    assert.match(shown, /Synthetic boundary notes/, 'the reviewer reads the extracted text');
    assert.ok(!shown.includes('originals'), 'no server path in a response');
    await assert.rejects(store.add(STORY, AUTHOR, await doc('Same.txt', text)), code('duplicate'));
  });

  it('refuses unsafe names, a changed file and oversize uploads, storing nothing', async () => {
    const { store } = setup();
    const bytes = Buffer.from('Synthetic note.\n');
    const p = await previewLibraryDocument('ok.txt', bytes, { allowTicketValues: false });
    await assert.rejects(store.add(STORY, AUTHOR, { type: 'document', name: '../evil.txt', bytes, expectedPreviewSha256: p.previewSha256! }));
    await assert.rejects(store.add(STORY, AUTHOR, { type: 'document', name: 'ok.txt', bytes: Buffer.from('other'), expectedPreviewSha256: p.previewSha256! }));
    await assert.rejects(store.add(STORY, AUTHOR, { type: 'document', name: 'big.txt', bytes: Buffer.alloc(1024 * 1024 + 1, 97), expectedPreviewSha256: p.previewSha256! }), code('limit'));
    assert.deepEqual(ids(store.view(STORY, AUTHOR)), []);
  });

  it('a tampered, missing or damaged stored file is never effective and cannot be accepted', async () => {
    const { store, repo, make } = setup();
    const a = (await store.add(STORY, AUTHOR, ins('Original rule.', 'A'))).id;
    const b = (await store.add(STORY, AUTHOR, await doc('Doc.txt', 'Synthetic document.\n'))).id;
    const c = (await store.add(STORY, AUTHOR, ins('Pending rule.', 'C'))).id;
    await store.accept(STORY, AUTHOR, a);
    await store.accept(STORY, AUTHOR, b);
    const dir = runOnlyDir(repo.config, STORY);
    const revA = path.join(dir, 'revisions', revisionFileName(a, 1));
    writeFileSync(revA, readFileSync(revA, 'utf8').replace('Original rule.', 'Edited rule.'));
    const orig = path.join(dir, 'originals', readdirSync(path.join(dir, 'originals'))[0]);
    writeFileSync(orig, 'tampered');
    writeFileSync(path.join(dir, 'revisions', revisionFileName(c, 1)), '{broken');
    const fresh = make();
    assert.deepEqual(fresh.effective(STORY).entries, []);
    assert.deepEqual(fresh.view(STORY, AUTHOR).resources.map((r) => r.integrity), ['changed', 'changed', 'changed']);
    await assert.rejects(fresh.accept(STORY, AUTHOR, c), code('invalid-state'));
    writeFileSync(path.join(dir, 'collection.json'), '{not json');
    assert.throws(() => make().view(STORY, AUTHOR), code('invalid-state'));
  });

  it('keeps no secrets and no content in the audit chain', async () => {
    const { store, repo } = setup();
    const id = (await store.add(STORY, AUTHOR, ins('Distinctive instruction body.'))).id;
    await store.accept(STORY, AUTHOR, id);
    const audit = readFileSync(path.join(runOnlyDir(repo.config, STORY), 'audit.jsonl'), 'utf8');
    assert.ok(!audit.includes('Distinctive'));
    assert.deepEqual(audit.trim().split('\n').map((l) => JSON.parse(l).action), ['add', 'accept']);
  });
});
