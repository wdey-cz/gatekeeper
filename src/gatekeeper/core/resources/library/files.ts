import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { textProblems } from '../checks';
import type { AdoSuiteContent } from '../schema';
import { LIBRARY_LIMITS, LINK_KEY } from './schema';

/**
 * Codecs for the three text files of the project knowledge store. The formats are deterministic, so a file can be
 * parsed, an entry hashed from it and a hand edit detected. Text is stored with LF line endings; CRLF and a
 * leading BOM are accepted when reading.
 *
 * The instruction conventions follow the repository's test-guide-writing skill: short sentences, a sourced
 * sentence marked [n], one `Sources:` line per group, and full URLs only in the library's links (never inside a
 * sentence).
 */

export const normalizeText = (raw: string): string => raw.replace(/^﻿/, '').replace(/\r\n?/g, '\n');

// ---------------------------------------------------------------- wiki_links.txt

export interface LinkLine { key: string; url: string }
export interface ParsedLinks { entries: LinkLine[]; invalidLines: number[] }

export function parseLinks(raw: string): ParsedLinks {
  const out: ParsedLinks = { entries: [], invalidLines: [] };
  normalizeText(raw).split('\n').forEach((line, i) => {
    if (line.trim() === '') return;
    const at = line.indexOf('=');
    const key = at > 0 ? line.slice(0, at) : '';
    if (!LINK_KEY.test(key) || at === line.length - 1) { out.invalidLines.push(i + 1); return; }
    out.entries.push({ key, url: line.slice(at + 1) });
  });
  return out;
}
export const formatLink = (key: string, url: string): string => `${key}=${url}\n`;

// ---------------------------------------------------------------- blocks (instructions.md)

export interface BlockHeader { entryId: string; title: string; revision: number; added: string; by: string }

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

function formatHeader(h: BlockHeader): string {
  return `## ${h.entryId}: ${h.title}\nRevision: ${h.revision}\nAdded: ${h.added} by ${h.by}\n`;
}

/** Splits a block file into its blocks; anything outside a block, or a malformed header, is reported. */
function splitBlocks(raw: string, idPattern: RegExp): { blocks: Array<{ header: BlockHeader; lines: string[] }>; problems: string[] } {
  const text = normalizeText(raw);
  const lines = text.split('\n');
  const blocks: Array<{ header: BlockHeader; lines: string[] }> = [];
  const problems: string[] = [];
  const headRe = new RegExp(`^## (${idPattern.source}): (.+)$`);
  let current: { header: BlockHeader; lines: string[] } | null = null;
  for (let i = 0; i < lines.length; i += 1) {
    const m = headRe.exec(lines[i]);
    if (m) {
      const rev = /^Revision: (\d{1,6})$/.exec(lines[i + 1] ?? '');
      const added = /^Added: (\S+) by (.{1,100})$/.exec(lines[i + 2] ?? '');
      if (!rev || !added || !ISO.test(added[1]) || Number(rev[1]) < 1) {
        problems.push(`${m[1]} (line ${i + 1}) has a malformed header.`);
        current = null;
        continue;
      }
      current = { header: { entryId: m[1], title: m[2], revision: Number(rev[1]), added: added[1], by: added[2] }, lines: [] };
      blocks.push(current);
      i += 2;
      continue;
    }
    if (current) current.lines.push(lines[i]);
    else if (lines[i].trim() !== '') problems.push(`Line ${i + 1} is outside any entry.`);
  }
  return { blocks, problems };
}

// ---------------------------------------------------------------- instructions.md

export interface InstructionBlock extends BlockHeader { body: string }

export function parseInstructions(raw: string): { blocks: InstructionBlock[]; problems: string[] } {
  const { blocks, problems } = splitBlocks(raw, /INS-\d{4}/);
  return { blocks: blocks.map((b) => ({ ...b.header, body: normalizeBody(b.lines.join('\n')) })), problems };
}

/** The canonical body: LF, no trailing spaces on a line, no leading or trailing blank lines. */
export const normalizeBody = (raw: string): string => normalizeText(raw).split('\n').map((l) => l.replace(/[ \t]+$/, '')).join('\n').replace(/^\n+|\n+$/g, '');

export const formatInstruction = (b: InstructionBlock): string => `${formatHeader(b)}\n${b.body}\n\n`;

// ---------------------------------------------------------------- the skill's source lines and the instruction lint

/** `ADO <id>` (a work item or test case number) is typed metadata only inside a strictly parsed Sources line. */
const SOURCE_TOKEN = /^\[(\d{1,3})\] (?:link:([a-z0-9][a-z0-9_]{1,59})|ADO ([1-9]\d{0,9})|Wiki: ([^\u0000-\u001f]{1,200}))$/;
const URL_IN_TEXT = /(?:^|[^A-Za-z0-9])(?:[A-Za-z][A-Za-z0-9+.-]{1,20}:\/\/|www\.)/i;

export interface SourceRef { n: number; kind: 'link' | 'ado' | 'wiki'; ref: string }

/** A `Sources:` line parsed strictly; null when it does not follow the grammar. */
export function parseSourcesLine(line: string): SourceRef[] | null {
  if (!line.startsWith('Sources: ')) return null;
  const refs: SourceRef[] = [];
  for (const token of line.slice('Sources: '.length).split(' · ')) {
    const m = SOURCE_TOKEN.exec(token);
    if (!m) return null;
    const n = Number(m[1]);
    if (refs.some((r) => r.n === n)) return null;
    if (m[2]) refs.push({ n, kind: 'link', ref: m[2] });
    else if (m[3]) refs.push({ n, kind: 'ado', ref: m[3] });
    else refs.push({ n, kind: 'wiki', ref: m[4].trim() });
  }
  return refs.length ? refs : null;
}

export interface InstructionLint { errors: string[]; warnings: string[]; sources: SourceRef[] }

/**
 * Checks an instruction body against the writing conventions and the content rules. Errors refuse the text;
 * warnings are shown to the author. An ADO number is typed metadata only inside a strictly parsed `Sources:`
 * line; everywhere else the ticket-value protection applies unchanged.
 */
export function lintInstruction(body: string, allowTicketValues: boolean): InstructionLint {
  const errors: string[] = [];
  const warnings: string[] = [];
  const sources: SourceRef[] = [];
  const lines = body.split('\n');
  if (body.length > LIBRARY_LIMITS.maxInstructionChars) errors.push(`The instruction has ${body.length} characters; at most ${LIBRARY_LIMITS.maxInstructionChars} are allowed.`);
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(body)) errors.push('The instruction contains control characters.');
  if (lines.some((l) => /^#{1,2}\s/.test(l))) errors.push('A line must not start with "# " or "## " (these mark entries in the file). Use "###" or plain text.');
  if (URL_IN_TEXT.test(body)) errors.push('Do not put a link in the instruction. Add the link to the library and cite it as [n] with a "Sources:" line, for example "Sources: [1] link:claims_wiki".');
  const checked: string[] = [];
  for (const line of lines) {
    if (line.startsWith('Sources:')) {
      const refs = parseSourcesLine(line);
      if (!refs) {
        errors.push('A "Sources:" line must read like "Sources: [1] link:claims_wiki · [2] ADO 203326 · [3] Wiki: Page name, Step 4".');
        checked.push(line);
        continue;
      }
      sources.push(...refs);
      // The ADO number of a valid source is typed metadata, so it is not a free-text ticket value.
      checked.push(line.replace(/\bADO [1-9]\d{0,9}\b/g, 'ADO #'));
    } else checked.push(line);
  }
  const problems = textProblems(checked.join('\n'), 0, allowTicketValues);
  if (problems.length) errors.push(`The instruction contains ${problems.join(', ')}. Instructions must not contain credentials or personal data.`);
  const cited = new Set(lines.filter((l) => !l.startsWith('Sources:')).flatMap((l) => [...l.matchAll(/\[(\d{1,3})\]/g)].map((m) => Number(m[1]))));
  const listed = new Set(sources.map((s) => s.n));
  if (cited.size > 0 && listed.size === 0) warnings.push('The instruction cites sources as [n] but has no "Sources:" line.');
  else for (const n of cited) if (!listed.has(n)) warnings.push(`[${n}] is cited but not listed in a "Sources:" line.`);
  if (listed.size === 0 && cited.size === 0) warnings.push('The instruction names no sources. Mark each sourced sentence with [n] and end the group with a "Sources:" line.');
  return { errors, warnings, sources };
}

// ---------------------------------------------------------------- test_suites.txt (flat key = value lines)

export interface SuiteBlockFields {
  organization: string; project: string; planId: number; planName: string; suiteId: number; suiteName: string; suitePath: string;
  cases: number[]; contentKey: string; retrievedAt: string; url: string | null;
}
export interface SuiteBlock extends BlockHeader { fields: Record<string, string> }

const SUITE_LABELS: Array<[keyof SuiteBlockFields, string]> = [
  ['organization', 'Organization'], ['project', 'ADO project'], ['planId', 'Test plan ID'], ['planName', 'Test plan name'], ['suiteId', 'Test suite ID'],
  ['suiteName', 'Suite name'], ['suitePath', 'Suite path'], ['cases', 'Cases'], ['contentKey', 'Content key'], ['retrievedAt', 'Retrieved'], ['url', 'URL'],
];

export function suiteFields(content: AdoSuiteContent, contentKey: string, url: string | null): SuiteBlockFields {
  const s = content.source;
  return {
    organization: s.organization, project: s.project, planId: s.planId, planName: s.planName, suiteId: s.suiteId, suiteName: s.suiteName, suitePath: s.suitePath,
    cases: content.cases.map((c) => c.testCaseId), contentKey, retrievedAt: content.retrievedAt, url,
  };
}

/** The fields as the file shows them (every value on one line). */
export function suiteFieldLines(f: SuiteBlockFields): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, label] of SUITE_LABELS) {
    const v = f[k];
    if (v === null) continue;
    out[label] = Array.isArray(v) ? v.join(', ') : String(v);
  }
  return out;
}

/**
 * One revision of a suite reference as flat key = value lines, `SUITE-0001.r1.title = …`. Revisions are appended and never rewritten; the
 * lines of one revision stay together. There are no blocks, headers or sub-folders.
 */
export function formatSuite(h: BlockHeader, f: SuiteBlockFields): string {
  const prefix = `${h.entryId}.r${h.revision}`;
  const one = (v: string): string => v.replace(/[\r\n]+/g, ' ');
  const lines = [`${prefix}.title = ${one(h.title)}`, `${prefix}.added = ${h.added} by ${h.by}`];
  for (const [key] of SUITE_LABELS) {
    const v = f[key];
    if (v !== null) lines.push(`${prefix}.${key} = ${one(Array.isArray(v) ? v.join(', ') : String(v))}`);
  }
  return `${lines.join('\n')}\n`;
}

const SUITE_LINE = /^(SUITE-\d{4})\.r(\d{1,6})\.([A-Za-z]+) = (.*)$/;

export function parseSuites(raw: string): { blocks: SuiteBlock[]; problems: string[] } {
  const problems: string[] = [];
  const groups = new Map<string, { entryId: string; revision: number; parts: Record<string, string> }>();
  normalizeText(raw).split('\n').forEach((line, i) => {
    if (line.trim() === '') return;
    const m = SUITE_LINE.exec(line);
    if (!m) { problems.push(`Line ${i + 1} is not a "SUITE-nnnn.rN.field = value" entry.`); return; }
    const key = `${m[1]}.r${Number(m[2])}`;
    const group = groups.get(key) ?? { entryId: m[1], revision: Number(m[2]), parts: {} };
    if (m[3] in group.parts) problems.push(`${key} has the field ${m[3]} more than once (line ${i + 1}).`);
    else group.parts[m[3]] = m[4];
    groups.set(key, group);
  });
  const labelOf = new Map(SUITE_LABELS.map(([key, label]) => [key as string, label]));
  const out: SuiteBlock[] = [];
  for (const [key, g] of groups) {
    const added = /^(\S+) by (.{1,100})$/.exec(g.parts.added ?? '');
    if (g.revision < 1 || !g.parts.title || !added || !ISO.test(added[1])) { problems.push(`${key} has a missing or malformed title or added line.`); continue; }
    const fields: Record<string, string> = {};
    for (const [k, v] of Object.entries(g.parts)) {
      if (k === 'title' || k === 'added') continue;
      const label = labelOf.get(k);
      if (!label) problems.push(`${key} has an unknown field ${k}.`);
      else fields[label] = v;
    }
    out.push({ entryId: g.entryId, title: g.parts.title, revision: g.revision, added: added[1], by: added[2], fields });
  }
  return { blocks: out, problems };
}

/** True when a parsed block shows exactly the recorded fields. */
export function suiteBlockMatches(b: SuiteBlock, f: SuiteBlockFields): boolean {
  const want = suiteFieldLines(f);
  const keys = Object.keys(want);
  return keys.length === Object.keys(b.fields).length && keys.every((k) => b.fields[k] === want[k]);
}

// ---------------------------------------------------------------- atomic text append

function renameWithRetry(from: string, to: string): void {
  const transient = new Set(['EPERM', 'EACCES', 'EBUSY']);
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (let attempt = 1; ; attempt += 1) {
    try { renameSync(from, to); return; } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (!transient.has(code) || attempt >= 20) { try { rmSync(from, { force: true }); } catch { /* best effort */ } throw error; }
      Atomics.wait(pause, 0, 0, 25 * attempt);
    }
  }
}

/**
 * Appends text to a content file without ever rewriting what is already there: the new file is the old bytes plus
 * the new text, written to a temporary file and renamed, and the result is read back to confirm that the old
 * bytes are unchanged. The caller holds the library lock.
 */
export function appendTextAtomic(file: string, text: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const before = existsSync(file) ? readFileSync(file) : Buffer.alloc(0);
  const needsBreak = before.length > 0 && before[before.length - 1] !== 0x0a;
  const next = Buffer.concat([before, Buffer.from(`${needsBreak ? '\n' : ''}${text}`, 'utf8')]);
  const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
  const fd = openSync(tmp, 'wx');
  try { writeSync(fd, next); fsyncSync(fd); } finally { closeSync(fd); }
  renameWithRetry(tmp, file);
  const after = readFileSync(file);
  if (after.length < before.length || !after.subarray(0, before.length).equals(before)) throw new Error('The library file changed while it was being written; nothing more was written.');
}
