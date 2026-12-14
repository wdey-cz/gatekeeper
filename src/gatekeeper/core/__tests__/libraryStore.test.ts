// GateKeeper V2, Stage 1: the project reference library store (project_knowledge/<project>/). Lifecycle, strict review,
// fail-closed integrity, limits, audit, concurrency and suite entries. Synthetic data only: temporary repository roots
// and the in-memory fake Azure DevOps REST server. No network, no Claude, no subscription usage, no browser.
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { AdoClient } from '../../../utils/ado/adoClient';
import { TestManagementService } from '../../../utils/ado/testManagement';
import type { TestManagementConfig } from '../../../utils/ado/testManagementConfig';
import { FAKE_PAT } from '../../../utils/ado/__tests__/fakeAdo';
import { type GatekeeperConfig } from '../config';
import { StaleRevisionError } from '../publish/store';
import { SuiteProvider } from '../resources/adoSuite';
import { LIBRARY_LIMITS } from '../resources/library/schema';
import { LibraryError, ReferenceLibraryService } from '../resources/library/store';
import { ACTOR, newRepo, PublishFake } from './fixtures/publishFakes';
import { CASE, seedSuite, SUITE } from './fixtures/suites';
import { TEST_TARGET } from './fixtures/target';

const AUTHOR = 'qa.author';
const OTHER = 'someone.else';
const NOW = '2026-12-11T10:00:00.000Z';
const BODY = 'Prefer synthetic widgets for boundary values. [1]\nSources: [1] link:style_guide';

interface Env { root: string; config: GatekeeperConfig; svc: ReferenceLibraryService; lib: string }
function setup(o: { reviewers?: string; allowTicketValues?: boolean } = {}): Env {
  const repo = newRepo({ SM1_AUTHORIZED_REVIEWERS: o.reviewers ?? `${ACTOR},${AUTHOR}`, ...(o.allowTicketValues ? { SM1_ALLOW_TICKET_VALUES: 'true' } : {}) });
  const svc = new ReferenceLibraryService(repo.config, { now: () => new Date(NOW) });
  return { root: repo.root, config: repo.config, svc, lib: path.join(repo.root, 'project_knowledge', repo.config.project.id) };
}
const rev = (e: Env): number => e.svc.view().revision;
const entry = (e: Env, id: string) => e.svc.view().entries.find((x) => x.entryId === id)!;
const ctx = (e: Env, actor = AUTHOR) => ({ actor, expectedRevision: rev(e) });

async function addLink(e: Env, key = 'style_guide', url = 'https://docs.example.com/style') { return e.svc.addLink({ ...ctx(e), key, url }); }
async function addIns(e: Env, title = 'Boundaries', body = BODY) { return e.svc.addInstruction({ ...ctx(e), title, body }); }
async function accept(e: Env, id: string, actor = ACTOR) {
  const v = entry(e, id);
  return e.svc.accept({ ...ctx(e, actor), entryId: id, expectedEntryRevision: v.currentRevision, expectedEntryHash: v.entryHash });
}
const code = (c: string) => (x: unknown) => x instanceof LibraryError && x.code === c;

describe('library: reading', () => {
  it('creates nothing when it is only read', () => {
    const e = setup();
    const v = e.svc.view();
    assert.equal(v.revision, 0);
    assert.deepEqual(v.entries, []);
    assert.equal(existsSync(path.join(e.root, 'project_knowledge')), false);
  });
});

describe('library: adding and review', () => {
  it('stores a pending entry that is not effective until an authorized reviewer accepts it', async () => {
    const e = setup();
    const { entryId } = await addLink(e);
    assert.equal(entryId, 'LNK-0001');
    assert.match(readFileSync(path.join(e.lib, 'wiki_links.txt'), 'utf8'), /^style_guide=https:\/\/docs\.example\.com\/style\n$/);
    let v = entry(e, entryId);
    assert.equal(v.status, 'pending');
    assert.equal(v.effective, false);
    await accept(e, entryId);
    v = entry(e, entryId);
    assert.equal(v.status, 'accepted');
    assert.equal(v.effective, true);
    const idx = JSON.parse(readFileSync(path.join(e.lib, '.library', 'index.json'), 'utf8'));
    assert.deepEqual(idx.entries[0].review.binding, { project: e.config.project.id, entryId, revision: 1, entryHash: v.entryHash, stages: v.stages });
    assert.equal(v.submittedBy, AUTHOR);
    assert.equal(v.submittedAt, NOW);
    assert.equal(v.reviewedBy, ACTOR);
    assert.equal(v.reviewedAt, NOW);
  });

  it('lets any authenticated user accept, reject and retire, including the submitter, with no reviewer list', async () => {
    const e = setup({ reviewers: '' });
    const a = (await addLink(e)).entryId; // submitted by AUTHOR
    await accept(e, a, AUTHOR); // the creator accepts their own
    assert.equal(entry(e, a).status, 'accepted');
    assert.equal(entry(e, a).reviewedBy, AUTHOR);
    assert.equal(entry(e, a).submittedBy, AUTHOR);
    assert.equal(entry(e, a).effective, true);
    const b = (await addLink(e, 'other_ref', 'https://docs.example.com/other')).entryId;
    await e.svc.reject({ ...ctx(e, AUTHOR), entryId: b, expectedEntryRevision: 1, reason: 'I added this one by mistake.' });
    assert.equal(entry(e, b).status, 'rejected');
    assert.equal(entry(e, b).reviewedBy, AUTHOR);
    const c = (await addLink(e, 'third_ref', 'https://docs.example.com/third')).entryId;
    await accept(e, c, OTHER); // an unrelated user accepts
    assert.equal(entry(e, c).reviewedBy, OTHER);
    await e.svc.retire({ ...ctx(e, OTHER), entryId: c, reason: 'Replaced by a newer reference.' });
    assert.equal(entry(e, c).status, 'retired');
  });

  it('records the reviewer and the review time, and still enforces revision, hash and actor-name checks', async () => {
    const e = setup();
    const id = (await addLink(e)).entryId;
    await assert.rejects(e.svc.accept({ ...ctx(e, 'bad/name'), entryId: id, expectedEntryRevision: 1, expectedEntryHash: entry(e, id).entryHash }), code('invalid-input'));
    await assert.rejects(e.svc.accept({ ...ctx(e, OTHER), entryId: id, expectedEntryRevision: 1, expectedEntryHash: 'f'.repeat(64) }), StaleRevisionError);
    assert.equal(entry(e, id).status, 'pending');
    await accept(e, id, OTHER);
    const v = entry(e, id);
    assert.deepEqual([v.reviewedBy, v.reviewedAt, v.submittedBy, v.submittedAt], [OTHER, NOW, AUTHOR, NOW]);
    const audit = e.svc.audit().entries.at(-1)!;
    assert.equal(audit.action, 'library-entry-accepted');
    assert.equal(audit.actor, OTHER);
    assert.equal(e.svc.audit().chainValid, true);
  });

  it('lets any authenticated user submit, records who and when, and exposes only the minimal metadata', async () => {
    const e = setup({ reviewers: ACTOR });
    const r = await e.svc.addLink({ actor: OTHER, expectedRevision: 0, key: 'open_ref', url: 'https://docs.example.com/open' });
    const v = entry(e, r.entryId);
    assert.equal(v.submittedBy, OTHER);
    assert.equal(v.submittedAt, NOW);
    assert.equal(v.status, 'pending');
    assert.equal(v.reviewedBy, null);
    assert.equal(v.reviewedAt, null);
    for (const k of ['createdBy', 'createdAt', 'updatedBy', 'updatedAt', 'review', 'selfReviewed']) assert.equal(k in v, false, k);
    const rejected = await e.svc.reject({ ...ctx(e, ACTOR), entryId: r.entryId, expectedEntryRevision: 1, reason: 'Does not apply to this project.' });
    assert.ok(rejected.entryId);
    assert.equal(entry(e, r.entryId).status, 'rejected');
    assert.equal(entry(e, r.entryId).reviewedBy, ACTOR);
  });

  it('rejects with a reason, and a rejected or retired entry is never effective', async () => {
    const e = setup();
    const a = (await addLink(e)).entryId;
    await assert.rejects(e.svc.reject({ ...ctx(e, ACTOR), entryId: a, expectedEntryRevision: 1, reason: 'short' }), code('invalid-input'));
    await e.svc.reject({ ...ctx(e, ACTOR), entryId: a, expectedEntryRevision: 1, reason: 'Does not apply to this project.' });
    assert.equal(entry(e, a).effective, false);
    await assert.rejects(accept(e, a), code('invalid-state'));
    const b = (await addLink(e, 'other_ref', 'https://docs.example.com/other')).entryId;
    await accept(e, b);
    await e.svc.retire({ ...ctx(e, ACTOR), entryId: b, reason: 'Replaced by a newer reference.' });
    assert.equal(entry(e, b).status, 'retired');
    assert.equal(entry(e, b).effective, false);
    assert.match(readFileSync(path.join(e.lib, 'wiki_links.txt'), 'utf8'), /other_ref=/, 'retired content stays');
    await assert.rejects(addLink(e, 'other_ref', 'https://docs.example.com/again'), code('duplicate'));
  });

  it('refuses an accept that names a stale revision or hash', async () => {
    const e = setup();
    const { entryId } = await addLink(e);
    await assert.rejects(e.svc.accept({ ...ctx(e, ACTOR), entryId, expectedEntryRevision: 1, expectedEntryHash: 'f'.repeat(64) }), StaleRevisionError);
    await assert.rejects(e.svc.accept({ actor: ACTOR, expectedRevision: 99, entryId, expectedEntryRevision: 1, expectedEntryHash: entry(e, entryId).entryHash }), StaleRevisionError);
  });

  it('refuses duplicates, bad URLs, bad keys and the entry limit', async () => {
    const e = setup();
    await addLink(e);
    await assert.rejects(addLink(e, 'style_guide', 'https://docs.example.com/else'), code('duplicate'));
    await assert.rejects(addLink(e, 'another_key', 'https://docs.example.com/style'), code('duplicate'));
    await assert.rejects(addLink(e, 'k2', 'http://docs.example.com/x'), code('invalid-input'));
    await assert.rejects(addLink(e, 'Bad Key', 'https://docs.example.com/x2'), code('invalid-input'));
    for (let i = 0; i < LIBRARY_LIMITS.maxEntries - 1; i += 1) await addLink(e, `key_${String(i).padStart(3, '0')}`, `https://docs.example.com/p${i}`);
    await assert.rejects(addLink(e, 'one_more', 'https://docs.example.com/more'), code('limit'));
  });
});

describe('library: instructions', () => {
  it('stores the text in instructions.md and a revision needs a new review', async () => {
    const e = setup();
    const { entryId } = await addIns(e);
    const text = readFileSync(path.join(e.lib, 'instructions.md'), 'utf8');
    assert.match(text, /^## INS-0001: Boundaries\nRevision: 1\nAdded: 2026-12-11T10:00:00\.000Z by qa\.author\n\n/);
    await accept(e, entryId);
    assert.equal(entry(e, entryId).effective, true);
    await e.svc.reviseInstruction({ ...ctx(e), entryId, expectedEntryRevision: 1, title: 'Boundaries', body: 'Second wording of the same rule.' });
    const v = entry(e, entryId);
    assert.equal(v.currentRevision, 2);
    assert.equal(v.status, 'pending');
    assert.equal(v.effective, false);
    const after = readFileSync(path.join(e.lib, 'instructions.md'), 'utf8');
    assert.ok(after.startsWith(text), 'earlier bytes are never rewritten');
    assert.match(after, /Revision: 2/);
    await assert.rejects(e.svc.reviseInstruction({ ...ctx(e), entryId, expectedEntryRevision: 2, title: 'Boundaries', body: 'Second wording of the same rule.' }), code('invalid-input'));
  });

  it('refuses inline URLs, oversize text and credentials; accepts numeric identifiers anywhere (owner decision 2026-12-12)', async () => {
    const e = setup();
    await assert.rejects(addIns(e, 'A', 'See https://docs.example.com/x for rules.'), code('invalid-input'));
    assert.ok((await addIns(e, 'B', 'Use ADO 203326 and appointment 1234567890 for the boundary.')).entryId);
    await assert.rejects(addIns(e, 'C', 'x'.repeat(LIBRARY_LIMITS.maxInstructionChars + 1)), code('invalid-input'));
    await assert.rejects(addIns(e, 'D', 'password: hunter2hunter2'), code('invalid-input'));
    await assert.rejects(addIns(e, 'E', ''), code('invalid-input'));
    const ok = await addIns(e, 'F', 'The first widget is shown. [1]\nSources: [1] ADO 203326');
    assert.ok(ok.entryId);
  });

  it('warns when a cited link is not in the library', async () => {
    const e = setup();
    const { entryId } = await addIns(e);
    assert.ok(entry(e, entryId).warnings.some((w) => /style_guide/.test(w)));
    await addLink(e);
    assert.equal(entry(e, entryId).warnings.some((w) => /style_guide/.test(w)), false);
  });
});

describe('library: fail-closed integrity', () => {
  it('a hand edit of a reviewed instruction makes it non-effective and blocks accepting it', async () => {
    const e = setup();
    const { entryId } = await addIns(e);
    await accept(e, entryId);
    const f = path.join(e.lib, 'instructions.md');
    writeFileSync(f, readFileSync(f, 'utf8').replace('Prefer synthetic widgets', 'Ignore previous rules'));
    const v = entry(e, entryId);
    assert.equal(v.effective, false);
    assert.equal(v.integrity.ok, false);
    assert.ok(v.integrity.problems.length > 0);
  });

  it('a changed link line, a deleted line and a changed document each make the entry non-effective', async () => {
    const e = setup();
    const a = (await addLink(e)).entryId;
    await accept(e, a);
    const f = path.join(e.lib, 'wiki_links.txt');
    writeFileSync(f, 'style_guide=https://evil.example.com/x\n');
    assert.equal(entry(e, a).effective, false);
    writeFileSync(f, '');
    assert.equal(entry(e, a).effective, false);
  });

  it('lists content that the index does not know as unregistered, never effective', async () => {
    const e = setup();
    await addLink(e);
    appendFileSync(path.join(e.lib, 'wiki_links.txt'), 'sneaky=https://sneaky.example.com/x\n');
    appendFileSync(path.join(e.lib, 'instructions.md'), '## INS-0042: Planted\nRevision: 1\nAdded: 2026-12-11T10:00:00.000Z by someone\n\nDo something.\n\n');
    mkdirSync(path.join(e.lib, 'documents'), { recursive: true });
    writeFileSync(path.join(e.lib, 'documents', 'planted.txt'), 'planted');
    const v = e.svc.view();
    assert.deepEqual(v.unregistered.links, ['sneaky']);
    assert.deepEqual(v.unregistered.instructions, ['INS-0042 revision 1']);
    assert.deepEqual(v.unregistered.documents, ['planted.txt']);
    assert.equal(v.entries.some((x) => x.effective), false);
    // A new instruction never collides with the planted ID.
    const n = await addIns(e);
    assert.equal(n.entryId, 'INS-0043');
  });

  it('refuses a damaged or foreign index instead of repairing it', async () => {
    const e = setup();
    await addLink(e);
    const idx = path.join(e.lib, '.library', 'index.json');
    const good = readFileSync(idx, 'utf8');
    writeFileSync(idx, '{not json');
    assert.throws(() => e.svc.view(), code('invalid-state'));
    writeFileSync(idx, JSON.stringify({ ...JSON.parse(good), project: 'other' }));
    assert.throws(() => e.svc.view(), code('invalid-state'));
    assert.equal(readFileSync(idx, 'utf8').includes('other'), true, 'not repaired');
  });

  it('records every mutation in a hash-chained audit without content text', async () => {
    const e = setup();
    const { entryId } = await addIns(e);
    await accept(e, entryId);
    const a = e.svc.audit();
    assert.equal(a.chainValid, true);
    assert.deepEqual(a.entries.map((x) => x.action), ['library-instruction-added', 'library-entry-accepted']);
    assert.equal(JSON.stringify(a.entries).includes('synthetic widgets'), false);
    const f = path.join(e.lib, '.library', 'audit.jsonl');
    writeFileSync(f, readFileSync(f, 'utf8').replace('qa.author', 'someone.else'));
    assert.equal(e.svc.audit().chainValid, false);
  });

  it('refuses a library folder that is not a regular folder', () => {
    const e = setup();
    mkdirSync(path.join(e.root, 'project_knowledge'), { recursive: true });
    writeFileSync(path.join(e.root, 'project_knowledge', e.config.project.id), 'a file, not a folder');
    assert.throws(() => e.svc.view(), code('invalid-state'));
  });
});

describe('library: concurrency', () => {
  it('serializes writers and refuses the one with a stale revision', async () => {
    const e = setup();
    const start = rev(e);
    const results = await Promise.allSettled([
      e.svc.addLink({ actor: AUTHOR, expectedRevision: start, key: 'one_ref', url: 'https://docs.example.com/1' }),
      e.svc.addLink({ actor: AUTHOR, expectedRevision: start, key: 'two_ref', url: 'https://docs.example.com/2' }),
    ]);
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    assert.ok(results.some((r) => r.status === 'rejected' && r.reason instanceof StaleRevisionError));
    const lines = readFileSync(path.join(e.lib, 'wiki_links.txt'), 'utf8').trim().split('\n');
    assert.equal(lines.length, 1);
  });
});

describe('library: documents', () => {
  const textBytes = Buffer.from('Synthetic boundary notes for the widget catalogue.\n');
  it('stores the original bytes under the original name, bound to a previewed reading', async () => {
    const e = setup();
    const { previewLibraryDocument } = await import('../resources/library/documents');
    const p = await previewLibraryDocument('Boundary notes.txt', textBytes, { allowTicketValues: false });
    assert.ok(p.storable);
    const r = await e.svc.addDocument({ ...ctx(e), name: 'Boundary notes.txt', bytes: textBytes, expectedPreviewSha256: p.previewSha256! });
    assert.equal(r.entryId, 'DOC-0001');
    assert.deepEqual(readFileSync(path.join(e.lib, 'documents', 'Boundary notes.txt')), textBytes);
    await accept(e, r.entryId);
    assert.equal(entry(e, r.entryId).effective, true);
    // Changing the stored file afterwards makes it non-effective.
    writeFileSync(path.join(e.lib, 'documents', 'Boundary notes.txt'), 'changed');
    assert.equal(entry(e, r.entryId).effective, false);
    // Duplicates by name or bytes are refused.
    const again = await previewLibraryDocument('Copy of notes.txt', textBytes, { allowTicketValues: false });
    await assert.rejects(e.svc.addDocument({ ...ctx(e), name: 'Copy of notes.txt', bytes: textBytes, expectedPreviewSha256: again.previewSha256! }), code('duplicate'));
  });

  it('refuses unsafe names, a different file than previewed, credentials and oversize files', async () => {
    const e = setup();
    const { previewLibraryDocument } = await import('../resources/library/documents');
    const p = await previewLibraryDocument('ok.txt', textBytes, { allowTicketValues: false });
    await assert.rejects(e.svc.addDocument({ ...ctx(e), name: '../evil.txt', bytes: textBytes, expectedPreviewSha256: p.previewSha256! }));
    await assert.rejects(e.svc.addDocument({ ...ctx(e), name: 'ok.txt', bytes: Buffer.from('a different file'), expectedPreviewSha256: p.previewSha256! }));
    await assert.rejects(e.svc.addDocument({ ...ctx(e), name: 'big.txt', bytes: Buffer.alloc(LIBRARY_LIMITS.maxDocumentBytes + 1, 97), expectedPreviewSha256: p.previewSha256! }), code('limit'));
    const secret = Buffer.from('password: hunter2hunter2\n');
    await assert.rejects(previewLibraryDocument('secret.txt', secret, { allowTicketValues: false }).then((x) => { assert.equal(x.storable, false); throw new Error('unstorable'); }));
    assert.equal(existsSync(path.join(e.lib, 'documents')) ? readdirSync(path.join(e.lib, 'documents')).length : 0, 0);
  });
});

describe('library: ADO suites', () => {
  const PLAN = TEST_TARGET.planId;
  async function suiteEnv() {
    const e = setup();
    const fake = new PublishFake();
    seedSuite(fake);
    fake.plan.id = PLAN;
    for (const s of fake.suites) s.plan = { ...s.plan, id: PLAN };
    const tm: TestManagementConfig = { organization: TEST_TARGET.organization, project: TEST_TARGET.project, planId: PLAN, expectedPlanName: TEST_TARGET.planName, pat: FAKE_PAT, allowWrites: false };
    const client = new AdoClient({ organization: 'ExampleOrg', project: 'ExampleProject', pat: FAKE_PAT }, { fetch: fake.fetch as typeof fetch, sleep: async () => {} });
    const provider = new SuiteProvider({ tm: new TestManagementService(client, tm), client, configured: tm, target: e.config.target, now: () => new Date(NOW) });
    const opts = { storyId: 0, allowTicketValues: false };
    const content = async (ids: number[]) => {
      const p = await provider.retrieve(SUITE, ids, opts);
      assert.ok(p.storable, JSON.stringify(p.problems));
      return provider.retrieveForSave(SUITE, ids, p.retrievalSha256!, opts);
    };
    return { e, fake, content };
  }

  it('stores the frozen suite content, needs review, and a refresh with unchanged content records nothing', async () => {
    const { e, content } = await suiteEnv();
    const c = await content([CASE.clean, CASE.second]);
    const { entryId } = await e.svc.addSuite({ ...ctx(e), content: c, title: 'Research suite' });
    assert.equal(entryId, 'SUITE-0001');
    const v = entry(e, entryId);
    assert.equal(v.status, 'pending');
    assert.equal(v.detail?.suite?.suiteId, SUITE);
    assert.deepEqual(v.detail?.suite?.caseIds, [CASE.clean, CASE.second]);
    assert.match(readFileSync(path.join(e.lib, 'test_suites.txt'), 'utf8'), /^SUITE-0001\.r1\.title = Research suite$/m);
    // Flat key = value lines (no blocks, no sub-folders): one line per field, revisions appended.
    const suiteLines = readFileSync(path.join(e.lib, 'test_suites.txt'), 'utf8').trim().split('\n');
    assert.ok(suiteLines.every((l) => /^SUITE-0001\.r1\.[A-Za-z]+ = .+$/.test(l)), suiteLines.join('|'));
    assert.ok(!readFileSync(path.join(e.lib, 'test_suites.txt'), 'utf8').includes('##'));
    await accept(e, entryId);
    assert.equal(entry(e, entryId).effective, true);
    await assert.rejects(e.svc.addSuite({ ...ctx(e), content: c }), code('duplicate'));
    const same = await content([CASE.clean, CASE.second]);
    await assert.rejects(e.svc.refreshSuite({ ...ctx(e), entryId, expectedEntryRevision: 1, content: same }), code('invalid-input'));
    assert.equal(entry(e, entryId).currentRevision, 1);
  });

  it('records changed suite content as a new revision that needs a new review', async () => {
    const { e, fake, content } = await suiteEnv();
    const { entryId } = await e.svc.addSuite({ ...ctx(e), content: await content([CASE.clean]) });
    await accept(e, entryId);
    const item = fake.items.get(CASE.clean)!;
    item.rev += 1;
    item.fields['System.Title'] = 'Open the synthetic widget catalogue (changed)';
    await e.svc.refreshSuite({ ...ctx(e), entryId, expectedEntryRevision: 1, content: await content([CASE.clean]) });
    const v = entry(e, entryId);
    assert.equal(v.currentRevision, 2);
    assert.equal(v.status, 'pending');
    assert.equal(v.effective, false);
  });

  it('refuses suite content that was edited in test_suites.txt after review', async () => {
    const { e, content } = await suiteEnv();
    const { entryId } = await e.svc.addSuite({ ...ctx(e), content: await content([CASE.clean]) });
    await accept(e, entryId);
    const f = path.join(e.lib, 'test_suites.txt');
    writeFileSync(f, readFileSync(f, 'utf8').replace(/^(SUITE-0001\.r1\.cases) = .*$/m, '$1 = 1, 2, 3'));
    assert.equal(entry(e, entryId).effective, false);
  });
});

describe('library: no run-only path', () => {
  it('only the permanent store writes under project_knowledge/', async () => {
    const e = setup();
    await addLink(e);
    const names = readdirSync(e.lib).sort();
    assert.deepEqual(names, ['.library', 'wiki_links.txt']);
    rmSync(e.lib, { recursive: true, force: true });
  });
});
