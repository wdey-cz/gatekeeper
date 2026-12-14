import { createHash } from 'node:crypto';
import { RESOURCE_LIMITS, type SnapshotEntry, type SnapshotRetrieval } from '../schema';

/**
 * Relevance selection of the chunks of large documents (GateKeeper V2). Deterministic, local and dependency-free:
 * BM25-style lexical scoring in TypeScript over the chunks that the run froze. There is no embedding, no vector database,
 * no index file and no network. The same snapshot and query always select the same chunks.
 *
 * Nothing is silently dropped. A session sees (1) the outline of EVERY chunk, (2) the full text of the selected chunks with
 * their provenance, and (3) the list of omitted chunks, stated as omitted and not summarized. If even the best chunk of
 * each large document cannot fit the stage budget, selection refuses.
 */

export const RETRIEVAL_VERSION = 'bm25-1' as const;
/** The characters of supplementary resources one stage may receive (the existing limit; chunked documents count what they render). */
export const STAGE_RESOURCE_CHARS: number = RESOURCE_LIMITS.maxStageChars;
/** Marks a rendered large-document view (prompt rules key off it). */
export const LARGE_DOC_MARKER = 'LARGE DOCUMENT (';

export class ChunkBudgetError extends Error {}

const STOP = new Set('the and for are but not you all any can had her was one our out has have this that with from they will would there their what about which when your said each she how them these some into than then its also only other such more very just been were being those over under after before between because while should could shall must may might does did doing done own same too'.split(' '));

export function tokens(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []).filter((t) => !STOP.has(t));
}

const bodyOf = (e: SnapshotEntry): string => e.text.slice(e.chunked!.bodyStart, e.chunked!.bodyStart + e.chunked!.bodyChars);
const chunkOf = (e: SnapshotEntry, i: number): string => { const c = e.chunked!.chunks[i]; return bodyOf(e).slice(c.start, c.end); };

function range(ids: readonly number[]): string {
  const out: string[] = [];
  for (let i = 0; i < ids.length; i += 1) {
    let j = i;
    while (j + 1 < ids.length && ids[j + 1] === ids[j] + 1) j += 1;
    out.push(j > i ? `${ids[i] + 1}-${ids[j] + 1}` : `${ids[i] + 1}`);
    i = j;
  }
  return out.join(', ');
}

function chunkBlock(e: SnapshotEntry, i: number): string {
  const c = e.chunked!.chunks[i];
  return `--- chunk ${i + 1} of ${e.chunked!.chunks.length} (document characters ${c.start}-${c.end}, SHA-256 ${c.sha256.slice(0, 12)}) ---\n${chunkOf(e, i)}`;
}

/**
 * What a session receives for a chunked entry: attribution and provenance, the outline of every chunk, and the full text
 * of the included chunks (null: none, outline only). The returned entry is an ordinary entry without a chunk map.
 */
export function viewEntry(e: SnapshotEntry, included: readonly number[] | null): SnapshotEntry {
  const ck = e.chunked;
  if (!ck) return e;
  const inc = [...new Set(included ?? [])].filter((i) => i >= 0 && i < ck.chunks.length).sort((a, b) => a - b);
  const header = e.text.slice(0, ck.bodyStart).trimEnd();
  const lines = [
    header, '',
    `${LARGE_DOC_MARKER}${ck.chunks.length} chunks, ${ck.bodyChars} characters in total). The chunks are consecutive parts of one document, in order. Only some chunk texts may be included below.`,
    'OUTLINE (every chunk):',
    ...ck.chunks.map((c, i) => `[${i + 1}] characters ${c.start}-${c.end}: ${c.label}`),
    '',
  ];
  if (included === null) lines.push('INCLUDED CHUNKS: none. No question is known at this stage, so only the outline is given. Do not conclude that the document lacks relevant content.');
  else {
    lines.push(inc.length ? 'INCLUDED CHUNKS (selected by relevance to this story; complete and unaltered):' : 'INCLUDED CHUNKS: none selected.');
    for (const i of inc) lines.push(chunkBlock(e, i), '');
    const omitted = ck.chunks.map((_, i) => i).filter((i) => !inc.includes(i));
    lines.push(omitted.length ? `OMITTED CHUNKS: ${range(omitted)}. These were not selected for this stage's budget; they are omitted, not summarized, and may contain relevant content.` : 'OMITTED CHUNKS: none.');
  }
  const text = lines.join('\n');
  const { chunked: _c, ...rest } = e;
  return { ...rest, text, chars: text.length };
}

/**
 * Characters reserved for a view before any chunk is added: the outline, the note of all omitted chunks and a small allowance for
 * the longer wording of a view that does include chunks, so a selection that fits by this count always fits when rendered.
 */
export const outlineChars = (e: SnapshotEntry): number => viewEntry(e, []).chars + 120;
/** The cost of including one more chunk of this entry in its view. */
export const chunkCost = (e: SnapshotEntry, i: number): number => chunkBlock(e, i).length + 2;
export const maxChunkCost = (e: SnapshotEntry): number => Math.max(...e.chunked!.chunks.map((_, i) => chunkCost(e, i)));

export interface Selection { record: SnapshotRetrieval }

/**
 * Chooses the chunks of every chunked entry in `entries` for one query within `budgetChars`, counting every entry's
 * rendered view (outlines and attribution included) plus the other entries' `chars`. Each large document gets at least its
 * best-ranked chunk; if that cannot fit, selection refuses (ChunkBudgetError).
 */
export function selectChunks(entries: readonly SnapshotEntry[], query: string, budgetChars: number): SnapshotRetrieval {
  const large = entries.filter((e) => e.chunked);
  const fixed = entries.filter((e) => !e.chunked).reduce((n, e) => n + e.chars, 0) + large.reduce((n, e) => n + outlineChars(e), 0);
  const corpus = large.flatMap((e) => e.chunked!.chunks.map((_, i) => ({ e, i, tf: new Map<string, number>(), len: 0 })));
  for (const c of corpus) {
    const t = tokens(chunkOf(c.e, c.i) + ' ' + c.e.chunked!.chunks[c.i].label);
    c.len = t.length;
    for (const w of t) c.tf.set(w, (c.tf.get(w) ?? 0) + 1);
  }
  const q = new Map<string, number>();
  for (const w of tokens(query)) q.set(w, (q.get(w) ?? 0) + 1);
  const n = corpus.length || 1;
  const avg = corpus.reduce((s, c) => s + c.len, 0) / n || 1;
  const df = new Map<string, number>();
  for (const c of corpus) for (const w of c.tf.keys()) df.set(w, (df.get(w) ?? 0) + 1);
  const k1 = 1.2; const b = 0.75;
  const score = (c: (typeof corpus)[number]): number => {
    let s = 0;
    for (const [w, qtf] of q) {
      const f = c.tf.get(w);
      if (!f) continue;
      const d = df.get(w) ?? 0;
      const idf = Math.log(1 + (n - d + 0.5) / (d + 0.5));
      s += (1 + Math.log(qtf)) * idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + b * (c.len / avg))));
    }
    return s;
  };
  const ranked = corpus.map((c) => ({ ...c, score: score(c) })).sort((a, b2) => b2.score - a.score || a.e.resourceId.localeCompare(b2.e.resourceId) || a.i - b2.i);
  const chosen = new Map<string, Set<number>>();
  const key = (e: SnapshotEntry): string => `${e.resourceId}@${e.revision}`;
  let used = fixed;
  // Required: the best-ranked chunk of each large document.
  for (const e of large) {
    const best = ranked.find((c) => c.e === e)!;
    chosen.set(key(e), new Set([best.i]));
    used += chunkCost(e, best.i);
  }
  if (used > budgetChars) throw new ChunkBudgetError(`The outlines and the best chunk of each large document need ${used} characters; the stage allows ${budgetChars}. Nothing was truncated. Retire or reject some resources and start again.`);
  for (const c of ranked) {
    if (c.score <= 0 || chosen.get(key(c.e))!.has(c.i)) continue;
    const cost = chunkCost(c.e, c.i);
    if (used + cost <= budgetChars) { chosen.get(key(c.e))!.add(c.i); used += cost; }
  }
  const sel = (e: SnapshotEntry) => [...chosen.get(key(e))!].sort((a, b2) => a - b2);
  return {
    version: RETRIEVAL_VERSION, stage: 'generation', querySha256: createHash('sha256').update(query, 'utf8').digest('hex'), budgetChars, usedChars: used,
    selected: large.map((e) => ({ resourceId: e.resourceId, revision: e.revision, chunks: sel(e) })),
    omitted: large.map((e) => ({ resourceId: e.resourceId, revision: e.revision, chunks: e.chunked!.chunks.map((_, i) => i).filter((i) => !chosen.get(key(e))!.has(i)) })),
  };
}
