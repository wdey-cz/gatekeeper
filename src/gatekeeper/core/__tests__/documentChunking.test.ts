// GateKeeper V2: large documents are chunked deterministically and losslessly, and relevant chunks are selected by a local
// BM25-style ranking. Nothing is truncated, summarized or silently omitted. Synthetic text only; no I/O.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import { CHUNK_LIMITS, chunkText, verifyChunks } from '../resources/documents/chunker';
import { ChunkBudgetError, chunkCost, LARGE_DOC_MARKER, maxChunkCost, outlineChars, selectChunks, STAGE_RESOURCE_CHARS, tokens, viewEntry } from '../resources/documents/retrieve';
import type { SnapshotEntry } from '../resources/schema';

const HEADER = 'Supplementary document (synthetic header).';
const filler = (word: string, n: number): string => `${word} entries reconcile every month with careful review of the totals. `.repeat(n);
const sections = (count: number, relevant: Record<number, string> = {}): string => Array.from({ length: count }, (_, i) =>
  `## Section ${i + 1}\n\n${relevant[i + 1] ?? filler(`Ledger${i}`, 38)}\n\n`).join('');

function entryFor(body: string, id = 'TMP-0001', revision = 1): SnapshotEntry {
  const text = `${HEADER}\n\n${body}`;
  const spans = chunkText(body);
  return {
    resourceId: id, revision, type: 'external-document', title: 'Large', stages: ['analysis', 'generation', 'review'], contentSha256: 'a'.repeat(64),
    source: { kind: 'manual-instruction', author: 'x' }, review: { by: 'x', at: 'x', binding: {} as never }, text, chars: text.length,
    chunked: { version: 'chunker-1', bodyStart: HEADER.length + 2, bodyChars: body.length, chunks: spans },
  } as SnapshotEntry;
}

describe('chunker', () => {
  it('is lossless and deterministic: consecutive spans cover every character once', () => {
    const body = sections(30);
    const a = chunkText(body);
    assert.deepEqual(chunkText(body), a);
    assert.ok(a.length > 20);
    assert.equal(a.map((c) => body.slice(c.start, c.end)).join(''), body);
    assert.equal(verifyChunks(body, a), null);
    for (const c of a) assert.ok(c.end - c.start <= CHUNK_LIMITS.maxChars);
    assert.ok(a.every((c, i) => c.index === i && (i === 0 || a[i - 1].end === c.start)));
  });

  it('prefers headings and paragraph breaks, and labels chunks by their heading', () => {
    const a = chunkText(sections(10));
    assert.ok(a.every((c) => /^Section \d+$/.test(c.label)), a.map((c) => c.label).join('|'));
  });

  it('splits one huge paragraph, text without spaces and surrogate pairs without losing a character', () => {
    for (const body of ['word '.repeat(5000), 'x'.repeat(10_001), '😀'.repeat(6000), `${'a'.repeat(7999)}\n${'b'.repeat(3000)}`]) {
      const spans = chunkText(body);
      assert.equal(spans.map((c) => body.slice(c.start, c.end)).join(''), body);
      assert.equal(verifyChunks(body, spans), null);
      for (const c of spans) assert.ok(c.end - c.start <= CHUNK_LIMITS.maxChars);
      for (const c of spans) assert.ok(!/[\ud800-\udbff]$/.test(body.slice(c.start, c.end)), 'no split surrogate pair');
    }
  });

  it('refuses a document that would need too many chunks, and detects a damaged map', () => {
    assert.throws(() => chunkText('x'.repeat(CHUNK_LIMITS.maxChars * (CHUNK_LIMITS.maxChunks + 1))), /more than 400 chunks/);
    const body = sections(6);
    const spans = chunkText(body);
    assert.match(verifyChunks(`${body}!`, spans) ?? '', /do not cover|hash/);
    assert.match(verifyChunks(body, [{ ...spans[0], sha256: createHash('sha256').update('x').digest('hex') }, ...spans.slice(1)]) ?? '', /hash/);
    assert.match(verifyChunks(body, spans.slice(1)) ?? '', /does not follow/);
    assert.match(verifyChunks(body, []) ?? '', /empty/);
  });
});

describe('retrieval', () => {
  const query = 'The widget markup shows widget text; other widget behavior stays unchanged.';
  const relevant = 'The widget markup renders widget text and keeps widget behavior stable for every widget. ';

  it('ranks the chunk that matches the question first and gives every other chunk only an outline entry', () => {
    const e = entryFor(sections(40, { 17: relevant.repeat(25) }));
    const rec = selectChunks([e], query, STAGE_RESOURCE_CHARS);
    const sel = rec.selected[0].chunks;
    const idx = e.chunked!.chunks.findIndex((c) => c.label === 'Section 17');
    assert.deepEqual(sel, [idx]);
    assert.equal(rec.omitted[0].chunks.length + sel.length, e.chunked!.chunks.length, 'every chunk is either selected or listed as omitted');
    const v = viewEntry(e, sel);
    assert.ok(v.text.includes(LARGE_DOC_MARKER));
    assert.ok(v.text.includes('The widget markup renders widget text'));
    assert.ok(!v.text.includes('Ledger3 entries'), 'omitted chunk text is not included');
    for (const c of e.chunked!.chunks) assert.ok(v.text.includes(`: ${c.label}`), 'the outline lists every chunk');
    assert.match(v.text, /OMITTED CHUNKS: .*not summarized/);
    assert.equal(v.chars, v.text.length);
    assert.equal(v.chunked, undefined);
    assert.ok(v.text.includes(HEADER));
  });

  it('is deterministic, fits the budget, and never selects a chunk without a lexical match beyond the required one', () => {
    const e = entryFor(sections(40, { 5: relevant.repeat(25), 30: relevant.repeat(20) }));
    const a = selectChunks([e], query, STAGE_RESOURCE_CHARS);
    assert.deepEqual(selectChunks([e], query, STAGE_RESOURCE_CHARS), a);
    assert.equal(a.selected[0].chunks.length, 2);
    assert.ok(viewEntry(e, a.selected[0].chunks).chars <= a.usedChars && a.usedChars <= STAGE_RESOURCE_CHARS);
    const tight = outlineChars(e) + chunkCost(e, 4) + 10;
    const t = selectChunks([e], query, tight);
    assert.equal(t.selected[0].chunks.length, 1, 'only what fits is selected');
    assert.ok(t.usedChars <= tight);
  });

  it('with no matching words still gives each large document its first-ranked chunk, so a document is never invisible', () => {
    const e = entryFor(sections(20));
    const rec = selectChunks([e], 'completely unrelated question about aviation', STAGE_RESOURCE_CHARS);
    assert.equal(rec.selected[0].chunks.length, 1);
  });

  it('refuses, naming nothing truncated, when the outlines and the best chunks cannot fit', () => {
    const e = entryFor(sections(40, { 5: relevant.repeat(25) }));
    assert.throws(() => selectChunks([e], query, outlineChars(e) + 100), (x: unknown) => x instanceof ChunkBudgetError && /Nothing was truncated/.test(x.message));
    assert.ok(maxChunkCost(e) <= CHUNK_LIMITS.maxChars + 200);
  });

  it('counts other resources against the same budget and keeps two large documents apart', () => {
    const a = entryFor(sections(20, { 4: relevant.repeat(25) }), 'TMP-0001');
    const b = entryFor(sections(20, { 9: relevant.repeat(25) }), 'TMP-0002');
    const plain = { ...a, resourceId: 'TMP-0003', chunked: undefined, text: 'A short rule.', chars: 13 } as SnapshotEntry;
    const rec = selectChunks([a, b, plain], query, STAGE_RESOURCE_CHARS);
    assert.deepEqual(rec.selected.map((x) => x.resourceId), ['TMP-0001', 'TMP-0002']);
    assert.ok(rec.selected.every((x) => x.chunks.length >= 1));
  });

  it('tokenizes words of three or more letters or digits and drops common stop words', () => {
    assert.deepEqual(tokens('The QA of 420 widgets, and ab.'), ['420', 'widgets']);
  });
});
