/**
 * Deterministic, non-rendering HTML to text normalization for ADO rich-text fields.
 * Preserves ordered/nested list numbering, line breaks and table rows. Never executes or follows
 * anything: scripts and styles are dropped, links keep only their visible text.
 */

export interface NormalizedHtml {
  text: string;
  /** Attachment GUIDs referenced by <img src=".../_apis/wit/attachments/<guid>?fileName=..."> */
  attachments: Array<{ attachmentId: string; fileName: string | null }>;
  /** Work item IDs mentioned through ADO mention links (/_workitems/edit/<id>). */
  mentionedWorkItemIds: number[];
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—',
  hellip: '…', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', bull: '•', copy: '©', reg: '®', trade: '™',
};

export function decodeEntities(value: string): string {
  return value.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (match, body: string) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return match;
      try { return String.fromCodePoint(code); } catch { return match; }
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? match;
  });
}

function attr(tag: string, name: string): string | null {
  const match = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag);
  if (!match) return null;
  return decodeEntities(match[1] ?? match[2] ?? match[3] ?? '');
}

function alpha(n: number): string {
  let s = '';
  let x = n;
  while (x > 0) { x -= 1; s = String.fromCharCode(97 + (x % 26)) + s; x = Math.floor(x / 26); }
  return s;
}

function roman(n: number): string {
  const table: Array<[number, string]> = [[1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'], [90, 'xc'],
    [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i']];
  let out = '';
  let x = n;
  for (const [v, s] of table) while (x >= v) { out += s; x -= v; }
  return out;
}

interface ListFrame { ordered: boolean; style: 'decimal' | 'alpha' | 'roman'; counter: number }

const BLOCK_TAGS = new Set(['div', 'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'section', 'article', 'blockquote', 'pre', 'tr']);
const ATTACHMENT_RE = /\/_apis\/wit\/attachments\/([0-9a-fA-F-]{36})(?:\?fileName=([^&"']+))?/;
const MENTION_RE = /\/_workitems\/edit\/(\d+)/;

export function normalizeHtml(html: string | null | undefined): NormalizedHtml {
  const attachments: NormalizedHtml['attachments'] = [];
  const mentions = new Set<number>();
  if (!html) return { text: '', attachments, mentionedWorkItemIds: [] };

  const lines: string[] = [];
  let current = '';
  const lists: ListFrame[] = [];
  let skipDepth = 0; // inside <script>/<style>
  let cellIndex = 0;

  const flush = (): void => {
    // Keep the nesting indent of list lines; collapse all other whitespace.
    const lead = /^( +)(?=(?:\d+\.|[a-z]+\.|-) )/.exec(current)?.[1] ?? '';
    const trimmed = current.replace(/[ \t]+/g, ' ').trim();
    if (trimmed.length > 0) lines.push(lead + trimmed);
    current = '';
  };
  const indent = (): string => '  '.repeat(Math.max(0, lists.length - 1));

  const tokenRe = /<!--[\s\S]*?-->|<\/?([a-zA-Z][a-zA-Z0-9]*)\b[^>]*>|([^<]+)|</g;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(html)) !== null) {
    const token = match[0];
    if (token.startsWith('<!--')) continue;
    if (match[2] !== undefined || token === '<') {
      if (skipDepth > 0) continue;
      const text = decodeEntities(match[2] ?? '<').replace(/[​-‍﻿]/g, '').replace(/\s+/g, ' ');
      current += text;
      continue;
    }
    const name = (match[1] ?? '').toLowerCase();
    const closing = token.startsWith('</');
    if (name === 'script' || name === 'style') { skipDepth += closing ? -1 : 1; skipDepth = Math.max(0, skipDepth); continue; }
    if (skipDepth > 0) continue;

    switch (name) {
      case 'br':
        flush();
        break;
      case 'ol':
      case 'ul':
        flush();
        if (closing) lists.pop();
        else {
          const styleAttr = `${attr(token, 'style') ?? ''} ${attr(token, 'type') ?? ''}`.toLowerCase();
          const style: ListFrame['style'] = /alpha|\ba\b/.test(styleAttr) ? 'alpha' : /roman|\bi\b/.test(styleAttr) ? 'roman' : 'decimal';
          lists.push({ ordered: name === 'ol', style, counter: 0 });
        }
        break;
      case 'li':
        flush();
        if (!closing) {
          const frame = lists[lists.length - 1];
          let marker = '-';
          if (frame?.ordered) {
            frame.counter += 1;
            marker = frame.style === 'alpha' ? `${alpha(frame.counter)}.` : frame.style === 'roman' ? `${roman(frame.counter)}.` : `${frame.counter}.`;
          }
          current = `${indent()}${marker} `;
        }
        break;
      case 'td':
      case 'th':
        if (!closing) { current += cellIndex === 0 ? '| ' : ' | '; cellIndex += 1; }
        break;
      case 'table':
        flush();
        cellIndex = 0;
        break;
      case 'img': {
        const src = attr(token, 'src') ?? '';
        const found = ATTACHMENT_RE.exec(src);
        if (found) {
          const fileName = found[2] ? decodeURIComponent(found[2]) : null;
          attachments.push({ attachmentId: found[1].toLowerCase(), fileName });
          current += ` [image attachment ${fileName ?? found[1]}] `;
        } else current += ' [image] ';
        break;
      }
      case 'a': {
        if (!closing) {
          const href = attr(token, 'href') ?? '';
          const mention = MENTION_RE.exec(href);
          if (mention) mentions.add(Number(mention[1]));
        }
        break;
      }
      default:
        if (name === 'tr') {
          if (closing) { if (cellIndex > 0) current += ' |'; flush(); cellIndex = 0; }
          else { flush(); cellIndex = 0; }
        } else if (BLOCK_TAGS.has(name)) {
          // Block boundaries end the current line, but a list item continues on the same line.
          if (current.trim().length > 0 && !/^\s*(\d+\.|[a-z]+\.|-)\s*$/.test(current)) flush();
        }
    }
  }
  flush();
  return { text: lines.join('\n'), attachments, mentionedWorkItemIds: [...mentions].sort((a, b) => a - b) };
}

/** Matches "Scenario:" headings and the Given/When/Then/And/But steps nested under them. */
export function extractScenarios(normalizedAcceptanceCriteria: string): Array<{ ordinal: number; title: string; steps: string[] }> {
  const scenarios: Array<{ ordinal: number; title: string; steps: string[] }> = [];
  const markerless = (line: string): string => line.replace(/^\s*(?:\d+\.|[a-z]+\.|-)\s*/, '').trim();
  for (const line of normalizedAcceptanceCriteria.split('\n')) {
    const content = markerless(line);
    const heading = /^Scenario(?: Outline)?\s*:\s*(.+)$/i.exec(content);
    if (heading) {
      scenarios.push({ ordinal: scenarios.length + 1, title: heading[1].trim(), steps: [] });
      continue;
    }
    const current = scenarios[scenarios.length - 1];
    if (current && /^(Given|When|Then|And|But)\b/i.test(content)) current.steps.push(content);
  }
  return scenarios;
}
