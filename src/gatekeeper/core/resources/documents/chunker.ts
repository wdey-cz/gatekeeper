import { createHash } from 'node:crypto';
import type { SnapshotChunked } from '../schema';

/**
 * Deterministic chunking of a large document body (GateKeeper V2).
 *
 * - Pure and versioned (`chunker-1`): the same text always gives the same chunks. No AI, no index, no randomness.
 * - Lossless: the chunks are consecutive spans that together cover every character of the body exactly once. Nothing is
 *   trimmed, rewritten, summarized or dropped. `verifyChunks` re-checks that from a stored map.
 * - Boundaries prefer a paragraph break or a markdown heading, then a line break, then a space, and only then a hard cut.
 */

export const CHUNKER_VERSION = 'chunker-1' as const;
export const CHUNK_LIMITS = { targetChars: 3000, maxChars: 4000, maxChunks: 400, labelChars: 70 } as const;

export type ChunkSpan = SnapshotChunked['chunks'][number];

const sha = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');

function label(chunk: string): string {
  const lines = chunk.split('\n').map((l) => l.trim()).filter(Boolean);
  const heading = lines.find((l) => /^#{1,6}\s+\S/.test(l));
  const raw = (heading ? heading.replace(/^#+\s*/, '') : lines[0] ?? '').replace(/\s+/g, ' ').trim();
  return raw.length > CHUNK_LIMITS.labelChars ? `${raw.slice(0, CHUNK_LIMITS.labelChars - 1)}…` : raw || '(no text)';
}

export class ChunkingError extends Error {}

/** Splits the document body. Throws ChunkingError when it would need more than the maximum number of chunks. */
export function chunkText(text: string): ChunkSpan[] {
  const len = text.length;
  const bounds: number[] = [];
  for (let p = 1; p < len; p += 1) {
    if (text[p - 1] !== '\n') continue;
    if (text[p] === '#') { bounds.push(p); continue; }
    // A paragraph break is a boundary, except directly after a heading line (a heading stays with its paragraph).
    if (text[p - 2] === '\n' && text[text.lastIndexOf('\n', p - 3) + 1] !== '#') bounds.push(p);
  }
  const spans: ChunkSpan[] = [];
  let start = 0;
  let bi = 0;
  while (start < len) {
    let end: number;
    if (len - start <= CHUNK_LIMITS.targetChars) end = len;
    else {
      while (bi < bounds.length && bounds[bi] <= start) bi += 1;
      let best = -1;
      let hardBest = -1;
      for (let j = bi; j < bounds.length && bounds[j] - start <= CHUNK_LIMITS.maxChars; j += 1) {
        hardBest = bounds[j];
        if (bounds[j] - start <= CHUNK_LIMITS.targetChars) best = bounds[j];
      }
      if (best > start) end = best;
      else if (hardBest > start) end = hardBest;
      else {
        const hard = Math.min(start + CHUNK_LIMITS.maxChars, len);
        const w = text.slice(start, hard);
        let cut = w.lastIndexOf('\n');
        if (cut < CHUNK_LIMITS.targetChars / 2) cut = Math.max(cut, w.lastIndexOf(' '));
        end = cut > 0 ? start + cut + 1 : hard;
      }
    }
    // Never split a surrogate pair.
    if (end < len && end - 1 > start) { const c = text.charCodeAt(end - 1); if (c >= 0xd800 && c <= 0xdbff) end -= 1; }
    const body = text.slice(start, end);
    spans.push({ index: spans.length, start, end, label: label(body), sha256: sha(body) });
    if (spans.length > CHUNK_LIMITS.maxChunks) throw new ChunkingError(`The document would need more than ${CHUNK_LIMITS.maxChunks} chunks; it is refused whole.`);
    start = end;
  }
  return spans;
}

/** Re-checks a stored chunk map against the document body: contiguous, complete, each hash equal. Null when sound. */
export function verifyChunks(body: string, chunks: readonly ChunkSpan[]): string | null {
  if (chunks.length === 0) return 'The chunk map is empty.';
  let at = 0;
  for (const [i, c] of chunks.entries()) {
    if (c.index !== i || c.start !== at || c.end <= c.start || c.end > body.length) return `Chunk ${i + 1} does not follow the previous chunk.`;
    if (sha(body.slice(c.start, c.end)) !== c.sha256) return `Chunk ${i + 1} does not match its recorded hash.`;
    at = c.end;
  }
  return at === body.length ? null : 'The chunks do not cover the whole document.';
}
