/**
 * Milestone R.8B-A: the hardened publication listing (listPublications). Synthetic temporary artifact roots
 * only; nothing contacts Azure DevOps, Claude or a browser. The publication-provenance idea comes from the
 * contribution of ssrivastava-cz (PR #1); these tests pin the adapted, run-aware behavior.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { approvalRecord, planRecord, planShaOf, resultsRecord, writePublication, type PlanOptions } from '../../__tests__/fixtures/publications';
import { StoreError } from '../../publish/store';
import { defaultProjectContext } from '../../../projects/registry';
import { sandboxContext } from '../../../__tests__/fixtures/sandbox/policy';
import { listPublications, readPublicationRecord, type PublicationListEntry } from '../views';

type Json = Record<string, any>;
const STORY = 4242;
const RUN_1 = '20260301T000000Z-111111';
const RUN_2 = '20260302T000000Z-222222';
const SM1 = defaultProjectContext();
const roots: string[] = [];
after(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

const newRoot = (): string => { const r = mkdtempSync(path.join(os.tmpdir(), 'gk-r8ba-')); roots.push(r); return r; };
const pid = (n: number): string => `P2026030${n}T000000Z-${String(n).repeat(6).slice(0, 6).replace(/[^0-9a-f]/g, 'a')}`;

const plan = (publicationId: string, o: Omit<PlanOptions, 'storyId' | 'runId'> & { run?: string; storyId?: number } = {}): Json =>
  planRecord(publicationId, { ...o, storyId: o.storyId ?? STORY, runId: o.run ?? RUN_1 });
const approval = approvalRecord;
const results = (p: Json, status: 'complete' | 'partial' | 'failed', o: { run?: string; storyId?: number; planSha256?: string; suiteId?: number | null; cases?: string[]; cancelled?: boolean } = {}): Json =>
  resultsRecord(p, status, { ...o, runId: o.run });
const put = (root: string, publicationId: string, files: Parameters<typeof writePublication>[3], storyId = STORY): string => writePublication(root, storyId, publicationId, files);

const byId = (list: PublicationListEntry[], id: string): PublicationListEntry => { const e = list.find((x) => x.publicationId === id); assert.ok(e, `${id} is listed`); return e!; };

/** Every file under the root with its size, mtime and hash: proves the listing writes nothing. */
function fingerprint(root: string): string {
  const out: string[] = [];
  const walk = (d: string) => { for (const n of readdirSync(d).sort()) { const f = path.join(d, n); const s = statSync(f); if (s.isDirectory()) walk(f); else out.push(`${path.relative(root, f)} ${s.size} ${s.mtimeMs} ${createHash('sha256').update(readFileSync(f)).digest('hex')}`); } };
  walk(root);
  return out.join('\n');
}

describe('R.8B-A: hardened publication listing', () => {
  it('distinguishes preview, approved-but-unapplied, complete, partial and failed publications, and reads proposed and applied destinations separately', () => {
    const root = newRoot();
    const p1 = plan(pid(1)); put(root, pid(1), { plan: p1 });
    const p2 = plan(pid(2)); put(root, pid(2), { plan: p2, approval: approval(p2) });
    const p3 = plan(pid(3)); put(root, pid(3), { plan: p3, approval: approval(p3), results: results(p3, 'complete') });
    const p4 = plan(pid(4)); put(root, pid(4), { plan: p4, approval: approval(p4), results: results(p4, 'partial', { cancelled: true }) });
    const p5 = plan(pid(5), { newSuite: 'Synthetic new suite' }); put(root, pid(5), { plan: p5, approval: approval(p5), results: results(p5, 'failed', { suiteId: null }) });
    const list = listPublications(root, STORY, SM1);
    assert.equal(list.length, 5);
    assert.ok(list.every((e) => e.valid && e.issues.length === 0 && e.generationRunId === RUN_1));

    const preview = byId(list, pid(1));
    assert.equal(preview.status, 'preview'); assert.equal(preview.approved, false);
    assert.deepEqual(preview.destination?.suite, { id: 900, path: 'Root > Suite 900' }, 'a preview records only a proposed destination');
    assert.equal(preview.suite, null, 'a preview never reports an applied suite'); assert.equal(preview.results, null);

    const unapplied = byId(list, pid(2));
    assert.equal(unapplied.status, 'approved'); assert.equal(unapplied.approved, true); assert.equal(unapplied.suite, null); assert.equal(unapplied.results, null);

    const complete = byId(list, pid(3));
    assert.equal(complete.status, 'complete');
    assert.deepEqual(complete.suite, { id: 900, path: 'Root > Suite 900', created: false, status: 'existing' });
    assert.deepEqual(complete.results, { status: 'complete', cancelled: false, attempts: 2, lastAttemptAt: '2026-03-11T00:00:00.000Z', publishedCases: 2, failedCases: 0, skippedCases: 0, updatedAt: '2026-03-11T00:00:00.000Z' });

    const partial = byId(list, pid(4));
    assert.equal(partial.status, 'partial'); assert.equal(partial.results?.cancelled, true); assert.equal(partial.results?.publishedCases, 1); assert.equal(partial.results?.failedCases, 1);

    const failed = byId(list, pid(5));
    assert.equal(failed.status, 'failed'); assert.equal(failed.suite?.id, null);
    assert.equal(failed.destination?.mode, 'new'); assert.equal(failed.destination?.suite, null);
    assert.deepEqual(failed.destination?.proposedSuite, { name: 'Synthetic new suite', parentId: 501, parentPath: 'Root' });
    assert.equal(failed.destination?.planId, 500);
  });

  it('keeps the run of every publication, so several publications of one run and publications of other runs are never merged or chosen', () => {
    const root = newRoot();
    const a = plan(pid(1), { run: RUN_1 }); put(root, pid(1), { plan: a, approval: approval(a), results: results(a, 'complete') });
    const b = plan(pid(2), { run: RUN_1, suiteId: 901 }); put(root, pid(2), { plan: b });
    const c = plan(pid(3), { run: RUN_2, planId: 600, suiteId: 902 }); put(root, pid(3), { plan: c, approval: approval(c), results: results(c, 'complete', { suiteId: 902 }) });
    const list = listPublications(root, STORY, SM1);
    assert.deepEqual(list.filter((e) => e.generationRunId === RUN_1).map((e) => e.publicationId).sort(), [pid(1), pid(2)]);
    assert.deepEqual(list.filter((e) => e.generationRunId === RUN_2).map((e) => e.publicationId), [pid(3)]);
    // Different recorded destinations are reported as recorded, never reconciled.
    assert.equal(byId(list, pid(2)).destination?.suite?.id, 901);
    assert.equal(byId(list, pid(3)).destination?.planId, 600);
    assert.equal(byId(list, pid(3)).suite?.id, 902);
    // The order is display-only: newest plan first, with the publication ID as a deterministic tie-break.
    assert.deepEqual(list.map((e) => e.publicationId), [pid(3), pid(2), pid(1)]);
  });

  it('lists a malformed or schema-invalid plan as an unassignable record without hiding valid publications', () => {
    const root = newRoot();
    const good = plan(pid(1)); put(root, pid(1), { plan: good, approval: approval(good), results: results(good, 'complete') });
    put(root, pid(2), { plan: '{ not json' });
    const noSchema = plan(pid(3)); delete noSchema.writes; put(root, pid(3), { plan: noSchema });
    put(root, pid(4), { approval: approval(plan(pid(4))) }); // a folder without a plan
    const list = listPublications(root, STORY, SM1);
    assert.equal(list.length, 4);
    assert.equal(byId(list, pid(1)).status, 'complete');
    for (const [id, text] of [[pid(2), /not valid JSON/], [pid(3), /plan schema 1\.0/], [pid(4), /plan is missing/]] as const) {
      const e = byId(list, id);
      assert.equal(e.valid, false); assert.equal(e.status, 'invalid');
      assert.equal(e.generationRunId, null, `${id} is unassignable: its run is never guessed`);
      assert.equal(e.suite, null); assert.equal(e.destination, null); assert.equal(e.approved, false);
      assert.match(e.issues.join(' '), text);
    }
  });

  it('refuses inconsistent identities: another story, another publication ID, or an invalid run in the plan', () => {
    const root = newRoot();
    put(root, pid(1), { plan: plan(pid(1), { storyId: STORY + 1 }) });
    put(root, pid(2), { plan: plan(pid(9)) });
    put(root, pid(3), { plan: plan(pid(3), { run: 'not-a-run' }) });
    const list = listPublications(root, STORY, SM1);
    for (const id of [pid(1), pid(2), pid(3)]) {
      const e = byId(list, id);
      assert.equal(e.valid, false); assert.equal(e.generationRunId, null); assert.equal(e.status, 'invalid');
    }
    assert.match(byId(list, pid(1)).issues[0], /different publication or story/);
    assert.match(byId(list, pid(3)).issues[0], /invalid generation run/);
  });

  it('marks an inconsistent approval or results record invalid and never shows its suite as applied', () => {
    const root = newRoot();
    const cases: Array<[number, (p: Json) => { approval?: Json | string; results?: Json | string }, RegExp]> = [
      [1, (p) => ({ approval: approval(p, { planSha256: 'f'.repeat(64) }) }), /approval is bound to a different plan hash/],
      [2, (p) => ({ approval: approval(p, { publicationId: pid(9) }) }), /approval names a different publication/],
      [3, () => ({ approval: '{ broken' }), /approval file is not valid JSON/],
      [4, (p) => ({ approval: { ...approval(p), approvedAt: 7 } }), /approval does not match its schema/],
      [5, (p) => ({ approval: approval(p), results: { ...results(p, 'complete'), status: 'done' } }), /results do not match results schema/],
      [6, (p) => ({ approval: approval(p), results: results(p, 'complete', { run: RUN_2 }) }), /different publication, story or run/],
      [7, (p) => ({ approval: approval(p), results: results(p, 'complete', { storyId: STORY + 1 }) }), /different publication, story or run/],
      [8, (p) => ({ approval: approval(p), results: results(p, 'complete', { planSha256: 'e'.repeat(64) }) }), /different plan hash/],
      [9, (p) => ({ results: results(p, 'complete') }), /results exist without an approval/],
    ];
    for (const [n, files] of cases) { const p = plan(pid(n)); put(root, pid(n), { plan: p, ...files(p) }); }
    const p0 = plan('P20260310T000000Z-abcdef', { createdAt: '2026-03-10T00:00:00.000Z' });
    put(root, p0.publicationId, { plan: p0, approval: approval(p0), results: results(p0, 'complete', { cases: ['TC-001', 'TC-099'] }) });
    const list = listPublications(root, STORY, SM1);
    for (const [n, , text] of cases) {
      const e = byId(list, pid(n));
      assert.equal(e.valid, false, pid(n)); assert.equal(e.status, 'invalid');
      assert.equal(e.generationRunId, RUN_1, 'a trustworthy plan keeps its run, so the warning appears on that run');
      assert.equal(e.suite, null); assert.equal(e.results, null);
      assert.match(e.issues.join(' '), text);
    }
    assert.equal(byId(list, pid(1)).approved, false, 'an approval bound to another plan hash is not an approval of this plan');
    assert.equal(byId(list, pid(6)).approved, true, 'the valid approval is still reported; only the results are rejected');
    assert.match(byId(list, p0.publicationId).issues.join(' '), /cases that are not in the plan/);
  });

  it('never exposes absolute paths or exception text in issues', () => {
    const root = newRoot();
    put(root, pid(1), { plan: '{ "schemaVersion": "1.0", ' });
    const p = plan(pid(2)); put(root, pid(2), { plan: p, approval: approval(p), results: '\u0000garbage' });
    const issues = listPublications(root, STORY, SM1).flatMap((e) => e.issues);
    assert.ok(issues.length >= 2);
    for (const i of issues) {
      assert.ok(!i.includes(root) && !i.includes(os.tmpdir()), 'no filesystem path');
      assert.doesNotMatch(i, /Unexpected token|SyntaxError|at position|ZodError|\bat \w+ \(/, 'no exception text');
    }
  });

  it('accepts historical untagged SM1 records and enforces project isolation for tagged and other-project records', () => {
    const root = newRoot();
    const legacy = plan(pid(1)); put(root, pid(1), { plan: legacy, approval: approval(legacy), results: results(legacy, 'complete') });
    const tagged = plan(pid(2), { project: 'sm1' }); put(root, pid(2), { plan: tagged });
    const foreign = plan(pid(3), { project: 'sandbox' }); put(root, pid(3), { plan: foreign, approval: approval(foreign) });
    const sm1 = listPublications(root, STORY, SM1);
    assert.equal(byId(sm1, pid(1)).status, 'complete', 'an untagged historical SM1 record needs no new tag');
    assert.equal(byId(sm1, pid(2)).status, 'preview');
    const f = byId(sm1, pid(3));
    assert.equal(f.valid, false); assert.equal(f.generationRunId, null); assert.equal(f.destination, null); assert.equal(f.approved, false);
    assert.match(f.issues[0], /another Gatekeeper project/);

    const sandbox = listPublications(root, STORY, sandboxContext());
    assert.equal(byId(sandbox, pid(1)).generationRunId, null, 'outside the SM1 namespace an untagged record is refused');
    assert.equal(byId(sandbox, pid(2)).valid, false, 'an SM1-tagged record is never shown to another project');
    assert.equal(byId(sandbox, pid(3)).status, 'approved');
  });

  it('reads only the known layout: ignores non-publication names, does not scan deeper and returns nothing for a missing folder', () => {
    const root = newRoot();
    assert.deepEqual(listPublications(root, STORY, SM1), []);
    const p = plan(pid(1)); put(root, pid(1), { plan: p });
    mkdirSync(path.join(root, String(STORY), 'publications', 'not-a-publication'), { recursive: true });
    writeFileSync(path.join(root, String(STORY), 'publications', pid(2)), 'a file, not a folder');
    // A results file anywhere else (the contributor's scanner would have found it) is not a publication.
    mkdirSync(path.join(root, String(STORY), 'workspaces', RUN_1), { recursive: true });
    writeFileSync(path.join(root, String(STORY), 'workspaces', RUN_1, 'publication-results.json'), JSON.stringify(results(p, 'complete')));
    const list = listPublications(root, STORY, SM1);
    assert.deepEqual(list.map((e) => e.publicationId), [pid(1)]);
    assert.equal(list[0].status, 'preview');
    assert.throws(() => listPublications(root, 0, SM1), StoreError);
  });

  it('never follows a junction or symbolic link, for a publication folder, the publications folder or the story folder', (t) => {
    const root = newRoot();
    const outside = newRoot();
    const target = put(outside, pid(1), { plan: plan(pid(1)), approval: approval(plan(pid(1))), results: results(plan(pid(1)), 'complete') });
    const pubDir = path.join(root, String(STORY), 'publications');
    mkdirSync(pubDir, { recursive: true });
    try { symlinkSync(target, path.join(pubDir, pid(1)), 'junction'); } catch { t.skip('links or junctions are not permitted here'); return; }
    const p2 = plan(pid(2)); put(root, pid(2), { plan: p2 });
    const list = listPublications(root, STORY, SM1);
    const linked = byId(list, pid(1));
    assert.equal(linked.valid, false); assert.equal(linked.generationRunId, null); assert.equal(linked.suite, null);
    assert.match(linked.issues[0], /symbolic link, junction/);
    assert.equal(byId(list, pid(2)).status, 'preview', 'a link does not hide the other publications');

    // The publications folder itself, and the story folder itself, as junctions: refused, never followed.
    const root2 = newRoot();
    mkdirSync(path.join(root2, String(STORY)), { recursive: true });
    symlinkSync(path.join(outside, String(STORY), 'publications'), path.join(root2, String(STORY), 'publications'), 'junction');
    assert.throws(() => listPublications(root2, STORY, SM1), (e: unknown) => e instanceof StoreError && /link or junction is never followed/.test(e.message) && !e.message.includes(outside));
    const root3 = newRoot();
    symlinkSync(path.join(outside, String(STORY)), path.join(root3, String(STORY)), 'junction');
    assert.throws(() => listPublications(root3, STORY, SM1), StoreError);
  });

  it('writes nothing: every stored file keeps its size, timestamp and hash', () => {
    const root = newRoot();
    const p = plan(pid(1)); put(root, pid(1), { plan: p, approval: approval(p), results: results(p, 'partial') });
    put(root, pid(2), { plan: '{ broken' });
    const before = fingerprint(root);
    listPublications(root, STORY, SM1);
    listPublications(root, STORY, sandboxContext());
    assert.equal(fingerprint(root), before);
  });
});

describe('R.8C: one publication read with the listing validation (readPublicationRecord)', () => {
  it('returns the validated plan, approval and results for every legitimate lifecycle state, identical to the listing', () => {
    const root = newRoot();
    const p1 = plan(pid(1)); put(root, pid(1), { plan: p1 });
    const p2 = plan(pid(2)); put(root, pid(2), { plan: p2, approval: approval(p2) });
    const p3 = plan(pid(3)); put(root, pid(3), { plan: p3, approval: approval(p3), results: results(p3, 'complete') });
    const p4 = plan(pid(4)); put(root, pid(4), { plan: p4, approval: approval(p4), results: results(p4, 'partial', { cancelled: true }) });
    const p5 = plan(pid(5), { newSuite: 'Synthetic new suite' }); put(root, pid(5), { plan: p5, approval: approval(p5), results: results(p5, 'failed', { suiteId: null }) });
    const list = listPublications(root, STORY, SM1);
    const expected: Array<[Json, boolean, boolean]> = [[p1, false, false], [p2, true, false], [p3, true, true], [p4, true, true], [p5, true, true]];
    for (const [p, hasApproval, hasResults] of expected) {
      const r = readPublicationRecord(root, STORY, p.publicationId, SM1)!;
      assert.deepEqual(r.entry, byId(list, p.publicationId), 'one validation for the listing and the detail');
      assert.equal(r.planSha256, planShaOf(p));
      assert.equal(r.plan?.publicationId, p.publicationId);
      assert.equal(r.approval !== null, hasApproval);
      assert.equal(r.results !== null, hasResults);
      if (hasResults) assert.equal(r.results!.planSha256, r.planSha256, 'the results are bound to this plan');
    }
    assert.equal(readPublicationRecord(root, STORY, pid(6), SM1), null, 'a missing publication');
    assert.equal(readPublicationRecord(newRoot(), STORY, pid(1), SM1), null, 'a story without publications');
    assert.equal(readPublicationRecord(root, STORY, '../x', SM1), null, 'only a publication ID names a record');
  });

  it('withholds every record of an invalid publication and reports the same sanitized issue as the listing', () => {
    const root = newRoot();
    const cases: Array<[number, (p: Json) => { plan?: Json | string; approval?: Json | string; results?: Json | string }, RegExp]> = [
      [1, (p) => ({ plan: p, approval: approval(p, { planSha256: 'f'.repeat(64) }) }), /approval is bound to a different plan hash/],
      [2, (p) => ({ plan: p, approval: { ...approval(p), approvedAt: 7 } }), /approval does not match its schema/],
      [3, (p) => ({ plan: p, approval: approval(p), results: results(p, 'complete', { run: RUN_2 }) }), /different publication, story or run/],
      [4, (p) => ({ plan: p, approval: approval(p), results: results(p, 'complete', { cases: ['TC-001', 'TC-099'] }) }), /cases that are not in the plan/],
      [5, (p) => ({ plan: p, results: results(p, 'complete') }), /results exist without an approval/],
      [6, (p) => ({ plan: { ...p, storyId: STORY + 1 } }), /different publication or story/],
      [7, () => ({ plan: '{ broken' }), /plan file is not valid JSON/],
      [8, (p) => ({ plan: { ...p, project: 'sandbox' } }), /another Gatekeeper project/],
    ];
    for (const [n, files, text] of cases) {
      put(root, pid(n), files(plan(pid(n))));
      const r = readPublicationRecord(root, STORY, pid(n), SM1)!;
      assert.equal(r.entry.valid, false, pid(n));
      assert.match(r.entry.issues.join(' '), text);
      assert.deepEqual([r.plan, r.planSha256, r.approval, r.results], [null, null, null, null], 'nothing of an invalid publication is returned');
      for (const i of r.entry.issues) assert.ok(!i.includes(root), 'no filesystem path');
    }
  });

  it('never follows a junction for the publication folder, and writes nothing', (t) => {
    const root = newRoot();
    const outside = newRoot();
    const target = put(outside, pid(1), { plan: plan(pid(1)) });
    const pubDir = path.join(root, String(STORY), 'publications');
    mkdirSync(pubDir, { recursive: true });
    try { symlinkSync(target, path.join(pubDir, pid(1)), 'junction'); } catch { t.skip('links or junctions are not permitted here'); return; }
    const p2 = plan(pid(2)); put(root, pid(2), { plan: p2, approval: approval(p2), results: results(p2, 'partial') });
    const before = fingerprint(root);
    const linked = readPublicationRecord(root, STORY, pid(1), SM1)!;
    assert.equal(linked.entry.valid, false);
    assert.equal(linked.plan, null);
    assert.match(linked.entry.issues[0], /symbolic link, junction/);
    assert.equal(readPublicationRecord(root, STORY, pid(2), SM1)!.entry.status, 'partial');
    assert.equal(fingerprint(root), before);
  });
});
