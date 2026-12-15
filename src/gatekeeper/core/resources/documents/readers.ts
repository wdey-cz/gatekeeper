import path from 'node:path';
import { XMLParser, XMLValidator } from 'fast-xml-parser';
import { DOCUMENT_LIMITS, type DocumentFormat } from '../schema';
import { ZipArchive, ZipError } from './zip';

/**
 * R.8B-B3: basic, whole-document text reading for the owner-approved formats (TXT, Markdown, PDF, DOCX, XLSX).
 * A reader returns the complete readable text of a document or refuses it; it never truncates, selects,
 * summarizes or interprets images, and it never executes document content (no macros, scripts, formulas,
 * embedded objects, links or external relationships are run, evaluated, followed or retrieved).
 * The format is decided by the file extension AND the file's own signature; a browser MIME type is ignored.
 */

export type DocumentReadCode = 'unsupported' | 'invalid' | 'encrypted' | 'unreadable' | 'limit' | 'timeout';
export class DocumentReadError extends Error {
  constructor(readonly code: DocumentReadCode, message: string) { super(message); this.name = 'DocumentReadError'; }
}

export interface DocumentReading { format: DocumentFormat; reader: string; text: string; notes: string[] }

const EXTENSIONS: Record<string, DocumentFormat> = { '.txt': 'txt', '.md': 'markdown', '.markdown': 'markdown', '.pdf': 'pdf', '.docx': 'docx', '.xlsx': 'xlsx', '.json': 'json', '.zip': 'zip' };
export const SUPPORTED_EXTENSIONS = Object.keys(EXTENSIONS);

export function formatOfName(name: string): DocumentFormat | null {
  return EXTENSIONS[path.extname(name).toLowerCase()] ?? null;
}

const startsWith = (b: Buffer, sig: number[]): boolean => b.length >= sig.length && sig.every((x, i) => b[i] === x);
const PDF_SIG = [0x25, 0x50, 0x44, 0x46, 0x2d]; // %PDF-
const ZIP_SIG = [0x50, 0x4b, 0x03, 0x04];
const CFB_SIG = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];

class Clock {
  private readonly deadline: number;
  constructor(private readonly now: () => number, ms: number) { this.deadline = now() + ms; }
  check(): void { if (this.now() > this.deadline) throw new DocumentReadError('timeout', `Reading the document took longer than ${DOCUMENT_LIMITS.maxReadMs / 1000} seconds; it was not imported.`); }
  remaining(): number { return Math.max(0, this.deadline - this.now()); }
}

/** Reads one whole document. `fileName` only chooses the expected format; the content must match it. */
export async function readDocument(bytes: Buffer, fileName: string, opts: { now?: () => number; maxReadMs?: number } = {}): Promise<DocumentReading> {
  const format = formatOfName(fileName);
  if (!format) throw new DocumentReadError('unsupported', `Only ${SUPPORTED_EXTENSIONS.join(', ')} files are supported.`);
  if (bytes.length === 0) throw new DocumentReadError('unreadable', 'The file is empty.');
  const clock = new Clock(opts.now ?? Date.now, opts.maxReadMs ?? DOCUMENT_LIMITS.maxReadMs);
  if (startsWith(bytes, CFB_SIG)) {
    throw new DocumentReadError(format === 'docx' || format === 'xlsx' ? 'encrypted' : 'invalid', 'The file is a password-protected or legacy (.doc/.xls) Office file, which is not supported. Save it unprotected as .docx or .xlsx.');
  }
  const isPdf = startsWith(bytes, PDF_SIG);
  const isZip = startsWith(bytes, ZIP_SIG);
  if (format === 'pdf' && !isPdf) throw new DocumentReadError('invalid', 'The file has a .pdf extension but is not a PDF document.');
  if ((format === 'docx' || format === 'xlsx' || format === 'zip') && !isZip) throw new DocumentReadError('invalid', `The file has a .${format} extension but is not ${format === 'zip' ? 'a ZIP archive' : 'an Office Open XML document'}.`);
  if ((format === 'txt' || format === 'markdown' || format === 'json') && (isPdf || isZip)) throw new DocumentReadError('invalid', 'The file has a text extension but contains a binary document.');
  if (format === 'txt' || format === 'markdown') return readText(bytes, format);
  if (format === 'json') return readJson(bytes);
  if (format === 'pdf') return readPdf(bytes, clock);
  try {
    const zip = new ZipArchive(bytes);
    if (format === 'zip') return readZip(zip, clock);
    return format === 'docx' ? readDocx(zip, clock) : readXlsx(zip, clock);
  } catch (error) {
    if (error instanceof ZipError) throw new DocumentReadError(error.code === 'limit' ? 'limit' : error.code === 'encrypted' ? 'encrypted' : 'invalid', error.message);
    throw error;
  }
}

// ---------------------------------------------------------------- TXT and Markdown

/** Decodes text explicitly: UTF-8 (optional BOM) or UTF-16 with a BOM. Anything else is refused, never guessed. */
export function decodeText(bytes: Buffer): string {
  let text: string;
  try {
    if (startsWith(bytes, [0xef, 0xbb, 0xbf])) text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(3));
    else if (startsWith(bytes, [0xff, 0xfe])) text = new TextDecoder('utf-16le', { fatal: true }).decode(bytes.subarray(2));
    else if (startsWith(bytes, [0xfe, 0xff])) {
      const swapped = Buffer.from(bytes.subarray(2));
      if (swapped.length % 2 !== 0) throw new Error('odd');
      swapped.swap16();
      text = new TextDecoder('utf-16le', { fatal: true }).decode(swapped);
    } else text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new DocumentReadError('invalid', 'The text is not valid UTF-8 (or UTF-16 with a byte order mark). Other encodings are not supported; save the file as UTF-8.');
  }
  if (/[\u0000-\u0008\u000b\u000e-\u001f\u007f]/.test(text)) throw new DocumentReadError('invalid', 'The text contains binary control characters; it is not a plain text document.');
  return text.replace(/\r\n?/g, '\n');
}

export function markdownNotes(text: string): string[] {
  const notes: string[] = [];
  const images = (text.match(/!\[[^\]]*\]\(/g) ?? []).length + (text.match(/<img\b/gi) ?? []).length;
  const links = (text.match(/(?<!!)\[[^\]]*\]\(/g) ?? []).length + (text.match(/<https?:\/\/[^>]+>/gi) ?? []).length;
  const html = (text.match(/<\/?[a-z][a-z0-9-]*(\s[^>]*)?>/gi) ?? []).length;
  if (links) notes.push(`${links} link(s) were not followed.`);
  if (images) notes.push(`${images} image reference(s) were not retrieved or interpreted.`);
  if (html) notes.push('Embedded HTML is kept as source text; it is not rendered or executed.');
  return notes;
}

function readText(bytes: Buffer, format: 'txt' | 'markdown'): DocumentReading {
  const text = decodeText(bytes);
  if (!text.trim()) throw new DocumentReadError('unreadable', 'The document has no readable text.');
  return { format, reader: format === 'txt' ? 'text-1' : 'markdown-1', text, notes: format === 'markdown' ? markdownNotes(text) : [] };
}

// ---------------------------------------------------------------- JSON and ZIP

/**
 * Minified JSON: the whitespace between tokens is removed and nothing else changes (no value is parsed and written again, so
 * numbers, key order and duplicate keys stay exactly as written). Refused when the text is not well-formed JSON.
 */
export function minifyJson(text: string, label = 'The file'): string {
  try { JSON.parse(text); } catch { throw new DocumentReadError('invalid', `${label} is not valid JSON.`); }
  let out = '';
  let inString = false;
  let escaped = false;
  for (const ch of text) {
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
    } else if (ch === '"') { inString = true; out += ch; } else if (ch !== ' ' && ch !== '\t' && ch !== '\n' && ch !== '\r') out += ch;
  }
  return out;
}

const MINIFIED_NOTE = 'JSON is minified (whitespace between values removed); no value was changed.';

function readJson(bytes: Buffer): DocumentReading {
  const text = decodeText(bytes);
  if (!text.trim()) throw new DocumentReadError('unreadable', 'The document has no readable text.');
  return { format: 'json', reader: 'json-1', text: minifyJson(text), notes: [MINIFIED_NOTE] };
}

/** The heading line of each file read from a ZIP; `zipFiles` splits the text on it again. */
export const ZIP_FILE_HEADING = '## File: ';
const ZIP_TEXT = new Set(['.txt', '.md', '.markdown', '.csv']);

/**
 * A ZIP of JSON and text files: every .json file (minified) and .txt, .md and .csv file, in path order, each under its path.
 * Other files, nested archives and folders are listed as skipped; nothing is extracted to disk and nothing is executed. The
 * archive limits of the Office reader apply (entries, expanded size, compression ratio, integrity).
 */
function readZip(zip: ZipArchive, clock: Clock): DocumentReading {
  const names = zip.names().filter((n) => !n.endsWith('/')).sort((a, b) => a.localeCompare(b));
  if (names.length > DOCUMENT_LIMITS.maxZipFiles) throw new DocumentReadError('limit', `The archive has ${names.length} files; at most ${DOCUMENT_LIMITS.maxZipFiles} are read.`);
  const parts: string[] = [];
  const skipped: string[] = [];
  let json = 0;
  let plain = 0;
  for (const name of names) {
    clock.check();
    const label = name.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 300);
    const ext = path.extname(name).toLowerCase();
    if (ext !== '.json' && !ZIP_TEXT.has(ext)) { skipped.push(label); continue; }
    const body = decodeText(zip.read(name));
    if (!body.trim()) { skipped.push(`${label} (empty)`); continue; }
    if (ext === '.json') { parts.push(`${ZIP_FILE_HEADING}${label}\n${minifyJson(body, label)}`); json += 1; } else { parts.push(`${ZIP_FILE_HEADING}${label}\n${body.trim()}`); plain += 1; }
  }
  if (!parts.length) throw new DocumentReadError('unreadable', 'The archive has no JSON, TXT, Markdown or CSV files.');
  const notes = [`${json + plain} file(s) read from the archive (${json} JSON, ${plain} text), each under its path.`];
  if (json) notes.push(MINIFIED_NOTE);
  if (skipped.length) notes.push(`Not read (only JSON, TXT, Markdown and CSV are): ${skipped.length > 20 ? `${skipped.slice(0, 20).join(', ')} and ${skipped.length - 20} more` : skipped.join(', ')}.`);
  return { format: 'zip', reader: 'zip-1', text: parts.join('\n\n'), notes };
}

/** The files of a document read from a ZIP (path and text), from its text. Empty for any other text. */
export function zipFiles(text: string): Array<{ path: string; text: string }> {
  const out: Array<{ path: string; text: string }> = [];
  const re = new RegExp(`^${ZIP_FILE_HEADING.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(.+)$`, 'gm');
  const marks = [...text.matchAll(re)];
  marks.forEach((m, i) => {
    const start = m.index! + m[0].length + 1;
    const end = i + 1 < marks.length ? marks[i + 1].index! - 2 : text.length;
    out.push({ path: m[1], text: text.slice(start, Math.max(start, end)) });
  });
  return out;
}

// ---------------------------------------------------------------- PDF (pdfjs-dist, text layer only)

type PdfJs = typeof import('pdfjs-dist/legacy/build/pdf.mjs');
let pdfjs: Promise<PdfJs> | null = null;
const loadPdfJs = (): Promise<PdfJs> => (pdfjs ??= import('pdfjs-dist/legacy/build/pdf.mjs'));
/** Local, read-only package data (predefined CMaps) so CID-keyed text decodes faithfully; never a network URL. */
const pdfjsDir = (): string => path.resolve(path.dirname(require.resolve('pdfjs-dist/legacy/build/pdf.mjs')), '..', '..');
/** PDF.js expects a URL-style directory: forward slashes and a trailing slash (read locally through fs in Node). */
const cmapDir = (): string => `${path.join(pdfjsDir(), 'cmaps').split(path.sep).join('/')}/`;

async function within<T>(p: Promise<T>, clock: Clock): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([p, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new DocumentReadError('timeout', `Reading the document took longer than ${DOCUMENT_LIMITS.maxReadMs / 1000} seconds; it was not imported.`)), clock.remaining()); })]);
  } finally { clearTimeout(timer); }
}

async function readPdf(bytes: Buffer, clock: Clock): Promise<DocumentReading> {
  const lib = await loadPdfJs();
  let task: ReturnType<PdfJs['getDocument']>;
  try {
    task = lib.getDocument({
    data: new Uint8Array(bytes),
    cMapUrl: cmapDir(), cMapPacked: true,
    disableFontFace: true, useSystemFonts: false, isOffscreenCanvasSupported: false, isImageDecoderSupported: false,
    enableXfa: false, disableAutoFetch: true, disableStream: true, stopAtErrors: true, verbosity: 0,
    });
  } catch {
    throw new DocumentReadError('invalid', 'The PDF could not be opened.');
  }
  try {
    let doc;
    try { doc = await within(task.promise, clock); } catch (error) {
      if (error instanceof DocumentReadError) throw error;
      if ((error as Error)?.name === 'PasswordException') throw new DocumentReadError('encrypted', 'The PDF is password-protected, which is not supported.');
      throw new DocumentReadError('invalid', 'The PDF could not be read (it is malformed or uses unsupported features).');
    }
    const info = ((await within(doc.getMetadata(), clock)).info ?? {}) as Record<string, unknown>;
    if (info.EncryptFilterName) throw new DocumentReadError('encrypted', 'The PDF is encrypted, which is not supported. Save an unencrypted copy.');
    if (doc.numPages > DOCUMENT_LIMITS.maxPdfPages) throw new DocumentReadError('limit', `The PDF has ${doc.numPages} pages; at most ${DOCUMENT_LIMITS.maxPdfPages} are supported. It is not split or shortened.`);
    const pages: string[] = [];
    const empty: number[] = [];
    for (let n = 1; n <= doc.numPages; n += 1) {
      clock.check();
      let content;
      try { content = await within((await within(doc.getPage(n), clock)).getTextContent(), clock); } catch (error) {
        if (error instanceof DocumentReadError) throw error;
        throw new DocumentReadError('invalid', `Page ${n} of the PDF could not be read.`);
      }
      let page = '';
      for (const item of content.items as Array<{ str?: string; hasEOL?: boolean }>) {
        if (typeof item.str !== 'string') continue;
        page += item.str + (item.hasEOL ? '\n' : '');
      }
      page = page.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
      if (!page) empty.push(n);
      pages.push(`[Page ${n}]\n${page || '(no readable text)'}`);
    }
    if (empty.length === doc.numPages) throw new DocumentReadError('unreadable', 'The PDF has no readable text. Scanned or image-only PDFs are not supported (there is no OCR).');
    if (empty.length * 2 > doc.numPages) throw new DocumentReadError('unreadable', `${empty.length} of ${doc.numPages} pages have no readable text (scanned or image-only). The document is not imported, because most of it could not be read; there is no OCR.`);
    const notes = ['Text only: images, diagrams, charts and page layout are not interpreted.'];
    if (empty.length) notes.push(`Page(s) ${empty.length > 20 ? `${empty.slice(0, 20).join(', ')} and ${empty.length - 20} more` : empty.join(', ')} have no readable text; their content (images, scans or diagrams) was not interpreted.`);
    if (info.IsAcroFormPresent || info.IsXFAPresent) notes.push('Form field values are not read.');
    return { format: 'pdf', reader: `pdfjs-dist@${lib.version}/text-1`, text: pages.join('\n\n'), notes };
  } finally {
    await task.destroy().catch(() => undefined);
  }
}

// ---------------------------------------------------------------- Office Open XML (shared)

const MAIN_TYPES = {
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml',
};

/** Verifies the package's declared main part, and refuses macro-enabled packages and templates. */
function checkPackage(zip: ZipArchive, format: 'docx' | 'xlsx', mainPart: string): void {
  if (!zip.has('[Content_Types].xml')) throw new DocumentReadError('invalid', `The file is not a valid .${format} document (no content types).`);
  const types = zip.text('[Content_Types].xml');
  if (/macroEnabled/i.test(types) || zip.names().some((n) => /vbaProject\.bin$/i.test(n))) {
    throw new DocumentReadError('unsupported', 'The document contains macros (a macro-enabled format), which is not supported. Save it as a macro-free .docx or .xlsx.');
  }
  const escaped = MAIN_TYPES[format].replace(/[.+]/g, '\\$&');
  if (!new RegExp(`PartName="/${mainPart.replace(/[./]/g, '\\$&')}"[^>]*ContentType="${escaped}"|ContentType="${escaped}"[^>]*PartName="/${mainPart.replace(/[./]/g, '\\$&')}"`).test(types)) {
    throw new DocumentReadError('invalid', `The file is not a .${format} document (it is a template or another Office format).`);
  }
  if (!zip.has(mainPart)) throw new DocumentReadError('invalid', `The document has no ${mainPart} part.`);
}

const orderedParser = new XMLParser({ preserveOrder: true, ignoreAttributes: false, attributeNamePrefix: '@_', trimValues: false, parseTagValue: false, parseAttributeValue: false, processEntities: true, htmlEntities: false });
const plainParser = (arrays: string[]) => new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_', trimValues: false, parseTagValue: false, parseAttributeValue: false, processEntities: true, htmlEntities: false, isArray: (name) => arrays.includes(name) });

type ONode = Record<string, unknown>;
const tagOf = (n: ONode): string => Object.keys(n).find((k) => k !== ':@') ?? '';
const kids = (n: ONode): ONode[] => { const v = n[tagOf(n)]; return Array.isArray(v) ? (v as ONode[]) : []; };
const attrOf = (n: ONode, a: string): string | undefined => (n[':@'] as Record<string, string> | undefined)?.[`@_${a}`];

/** The parser is lenient, so every part is validated first: malformed XML is refused, never half-read. */
function wellFormed(zip: ZipArchive, part: string): string {
  const xml = zip.text(part);
  if (XMLValidator.validate(xml) !== true) throw new DocumentReadError('invalid', `The document part ${part} is not well-formed XML.`);
  return xml;
}

function parseOrdered(zip: ZipArchive, part: string): ONode[] {
  const xml = wellFormed(zip, part);
  try { return orderedParser.parse(xml) as ONode[]; } catch (error) {
    if (error instanceof ZipError) throw error;
    throw new DocumentReadError('invalid', `The document part ${part} is not well-formed XML.`);
  }
}

/** External relationships (links, linked images, templates, data sources) are counted, never retrieved. */
function externalRelationships(zip: ZipArchive): number {
  return zip.names().filter((n) => n.endsWith('.rels')).reduce((sum, n) => sum + (zip.text(n).match(/TargetMode="External"/g) ?? []).length, 0);
}

// ---------------------------------------------------------------- DOCX

interface DocxCounts { images: number; objects: number; deleted: number; altChunks: number }

function paragraphText(p: ONode, c: DocxCounts): string {
  let out = '';
  const walk = (nodes: ONode[]): void => {
    for (const n of nodes) {
      const tag = tagOf(n);
      if (tag === '#text') continue;
      if (tag === 'w:t') { for (const t of kids(n)) if (typeof t['#text'] === 'string') out += t['#text']; continue; }
      if (tag === 'w:tab' || tag === 'w:ptab') { out += '\t'; continue; }
      if (tag === 'w:br' || tag === 'w:cr') { out += '\n'; continue; }
      if (tag === 'w:noBreakHyphen') { out += '-'; continue; }
      if (tag === 'w:del' || tag === 'w:moveFrom') { c.deleted += 1; continue; }
      if (tag === 'w:instrText' || tag === 'w:delInstrText' || tag === 'w:rPr' || tag === 'w:pPr') continue;
      if (tag === 'w:drawing' || tag === 'w:pict' || tag === 'w:object') {
        const boxes = findAll(kids(n), 'w:txbxContent');
        if (boxes.length) for (const b of boxes) out += ` ${blockText(kids(b), c).join(' ')} `;
        else if (tag === 'w:object') c.objects += 1;
        else c.images += 1;
        continue;
      }
      if (tag === 'mc:AlternateContent') { const choice = kids(n).find((k) => tagOf(k) === 'mc:Choice'); if (choice) walk(kids(choice)); continue; }
      walk(kids(n));
    }
  };
  walk(kids(p));
  return out;
}

function findAll(nodes: ONode[], tag: string): ONode[] {
  const found: ONode[] = [];
  for (const n of nodes) { if (tagOf(n) === tag) found.push(n); else found.push(...findAll(kids(n), tag)); }
  return found;
}

function paragraphPrefix(p: ONode): string {
  const pPr = kids(p).find((k) => tagOf(k) === 'w:pPr');
  if (!pPr) return '';
  const style = kids(pPr).find((k) => tagOf(k) === 'w:pStyle');
  const v = style ? attrOf(style, 'w:val') ?? '' : '';
  const h = /^heading\s?([1-6])$/i.exec(v);
  if (h) return `${'#'.repeat(Number(h[1]))} `;
  if (/^title$/i.test(v)) return '# ';
  if (kids(pPr).some((k) => tagOf(k) === 'w:numPr')) return '- ';
  return '';
}

/** Body-level content in document order: paragraphs, tables (as "| a | b |" rows) and content controls. */
function blockText(nodes: ONode[], c: DocxCounts): string[] {
  const lines: string[] = [];
  for (const n of nodes) {
    const tag = tagOf(n);
    if (tag === 'w:p') { const t = paragraphText(n, c); lines.push(t.trim() ? paragraphPrefix(n) + t : ''); }
    else if (tag === 'w:tbl') {
      for (const row of kids(n).filter((k) => tagOf(k) === 'w:tr')) {
        const cells = kids(row).filter((k) => tagOf(k) === 'w:tc').map((cell) => blockText(kids(cell), c).filter(Boolean).join(' ').replace(/\s*\n\s*/g, ' ').trim());
        lines.push(`| ${cells.join(' | ')} |`);
      }
      lines.push('');
    } else if (tag === 'w:altChunk') c.altChunks += 1;
    else if (tag === 'w:sdt' || tag === 'w:sdtContent' || tag === 'w:customXml' || tag === 'w:smartTag' || tag === 'w:ins' || tag === 'w:moveTo') lines.push(...blockText(kids(n), c));
  }
  return lines;
}

const tidy = (lines: string[]): string => lines.join('\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();

function readDocx(zip: ZipArchive, clock: Clock): DocumentReading {
  checkPackage(zip, 'docx', 'word/document.xml');
  const c: DocxCounts = { images: 0, objects: 0, deleted: 0, altChunks: 0 };
  const doc = parseOrdered(zip, 'word/document.xml');
  const body = findAll(doc, 'w:body')[0];
  if (!body) throw new DocumentReadError('invalid', 'The document has no body.');
  const sections = [tidy(blockText(kids(body), c))];
  clock.check();
  // Headers and footers, then footnotes and endnotes: textual parts of the document, in a fixed order.
  const partText = (names: string[], tag: string, skip: (n: ONode) => boolean = () => false): string[] => {
    const out: string[] = [];
    for (const name of names) {
      const roots = findAll(parseOrdered(zip, name), tag);
      for (const r of roots) if (!skip(r)) { const t = tidy(blockText(kids(r), c)); if (t && !out.includes(t)) out.push(t); }
      clock.check();
    }
    return out;
  };
  const sorted = (re: RegExp) => zip.names().filter((n) => re.test(n)).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  const hf = [...partText(sorted(/^word\/header\d*\.xml$/), 'w:hdr'), ...partText(sorted(/^word\/footer\d*\.xml$/), 'w:ftr')];
  const separator = (n: ONode) => Number(attrOf(n, 'w:id') ?? '0') <= 0 || /separator/i.test(attrOf(n, 'w:type') ?? '');
  const notesText = [...(zip.has('word/footnotes.xml') ? partText(['word/footnotes.xml'], 'w:footnote', separator) : []), ...(zip.has('word/endnotes.xml') ? partText(['word/endnotes.xml'], 'w:endnote', separator) : [])];
  if (hf.length) sections.push(`[Headers and footers]\n${hf.join('\n')}`);
  if (notesText.length) sections.push(`[Footnotes and endnotes]\n${notesText.join('\n')}`);
  const text = sections.filter(Boolean).join('\n\n');
  if (!text.replace(/\[[^\]]+\]/g, '').trim()) throw new DocumentReadError('unreadable', 'The document has no readable text.');
  const notes: string[] = [];
  if (c.images) notes.push(`${c.images} image(s) or drawing(s) were not interpreted.`);
  if (c.objects || zip.names().some((n) => n.startsWith('word/embeddings/'))) notes.push('Embedded objects were not opened.');
  if (c.altChunks) notes.push(`${c.altChunks} imported content block(s) (altChunk) were not read.`);
  if (c.deleted) notes.push('Tracked deletions were excluded; tracked insertions are included.');
  if (zip.has('word/comments.xml')) notes.push('Comments are not included.');
  const ext = externalRelationships(zip);
  if (ext) notes.push(`${ext} external relationship(s) (links, linked images or templates) were not retrieved.`);
  return { format: 'docx', reader: 'docx-1', text, notes };
}

// ---------------------------------------------------------------- XLSX

const textOf = (v: unknown): string => {
  if (typeof v === 'string') return v;
  if (v && typeof v === 'object') { const t = (v as Record<string, unknown>)['#text']; return typeof t === 'string' ? t : ''; }
  return '';
};
const DATE_IDS = new Set([14, 15, 16, 17, 22]);
const TIME_IDS = new Set([18, 19, 20, 21, 45, 46, 47]);

function formatKind(code: string): 'date' | 'datetime' | 'time' | null {
  const s = code.replace(/"[^"]*"/g, '').replace(/\[[^\]]*\]/g, '').replace(/\\./g, '').toLowerCase();
  const date = /[dy]/.test(s);
  const time = /[hs]/.test(s);
  return date && time ? 'datetime' : date ? 'date' : time ? 'time' : null;
}

function serialToText(raw: string, kind: 'date' | 'datetime' | 'time', date1904: boolean): string {
  const v = Number(raw);
  if (!Number.isFinite(v)) return raw;
  const ms = Math.round((v + (date1904 ? 1462 : 0)) * 86_400_000);
  const iso = new Date(Date.UTC(1899, 11, 30) + ms).toISOString();
  if (kind === 'time') return iso.slice(11, 19);
  return kind === 'date' && Math.abs(v % 1) < 1e-9 ? iso.slice(0, 10) : `${iso.slice(0, 10)} ${iso.slice(11, 19)}`;
}

function readXlsx(zip: ZipArchive, clock: Clock): DocumentReading {
  checkPackage(zip, 'xlsx', 'xl/workbook.xml');
  const parse = (part: string, arrays: string[]): Record<string, unknown> => {
    const xml = wellFormed(zip, part);
    try { return plainParser(arrays).parse(xml) as Record<string, unknown>; } catch (error) {
      if (error instanceof ZipError) throw error;
      throw new DocumentReadError('invalid', `The document part ${part} is not well-formed XML.`);
    }
  };
  const wb = (parse('xl/workbook.xml', ['sheet']).workbook ?? {}) as Record<string, unknown>;
  const date1904 = /^(1|true)$/i.test(String(((wb.workbookPr ?? {}) as Record<string, unknown>)['@_date1904'] ?? ''));
  const sheets = (((wb.sheets ?? {}) as Record<string, unknown>).sheet ?? []) as Array<Record<string, string>>;
  const rels = zip.has('xl/_rels/workbook.xml.rels') ? (((parse('xl/_rels/workbook.xml.rels', ['Relationship']).Relationships ?? {}) as Record<string, unknown>).Relationship ?? []) as Array<Record<string, string>> : [];
  const relTarget = new Map(rels.map((r) => [r['@_Id'], { target: r['@_Target'] ?? '', type: r['@_Type'] ?? '', external: r['@_TargetMode'] === 'External' }]));
  const shared: string[] = [];
  if (zip.has('xl/sharedStrings.xml')) {
    const sst = ((parse('xl/sharedStrings.xml', ['si', 'r']).sst ?? {}) as Record<string, unknown>).si as Array<Record<string, unknown>> | undefined;
    for (const si of sst ?? []) shared.push(si.t !== undefined ? textOf(si.t) : ((si.r ?? []) as Array<Record<string, unknown>>).map((r) => textOf(r.t)).join(''));
  }
  const styleKinds: Array<'date' | 'datetime' | 'time' | null> = [];
  if (zip.has('xl/styles.xml')) {
    const ss = (parse('xl/styles.xml', ['xf', 'numFmt']).styleSheet ?? {}) as Record<string, unknown>;
    const custom = new Map((((ss.numFmts ?? {}) as Record<string, unknown>).numFmt as Array<Record<string, string>> | undefined ?? []).map((f) => [Number(f['@_numFmtId']), f['@_formatCode'] ?? '']));
    for (const xf of (((ss.cellXfs ?? {}) as Record<string, unknown>).xf as Array<Record<string, string>> | undefined) ?? []) {
      const id = Number(xf['@_numFmtId'] ?? 0);
      styleKinds.push(custom.has(id) ? formatKind(custom.get(id)!) : DATE_IDS.has(id) ? (id === 22 ? 'datetime' : 'date') : TIME_IDS.has(id) ? 'time' : null);
    }
  }
  const out: string[] = [];
  const notes = new Set<string>();
  let cells = 0;
  let formulas = 0;
  let uncached = 0;
  for (const sheet of sheets) {
    clock.check();
    const name = sheet['@_name'] ?? '(unnamed)';
    const state = sheet['@_state'];
    const rel = relTarget.get(sheet['@_r:id']);
    const label = `[Worksheet: ${name}${state === 'hidden' || state === 'veryHidden' ? ' (hidden)' : ''}]`;
    if (!rel || rel.external) throw new DocumentReadError('invalid', `Worksheet "${name}" has no readable part.`);
    if (/\/(macrosheet|dialogsheet)$/.test(rel.type)) throw new DocumentReadError('unsupported', 'The workbook contains macro sheets, which are not supported.');
    const part = rel.target.startsWith('/') ? rel.target.slice(1) : path.posix.normalize(`xl/${rel.target}`);
    if (/\/chartsheet$/.test(rel.type)) { out.push(`${label}\n(chart sheet; charts are not interpreted)`); continue; }
    const ws = (parse(part, ['row', 'c', 'mergeCell', 'r']).worksheet ?? {}) as Record<string, unknown>;
    const rows = (((ws.sheetData ?? {}) as Record<string, unknown>).row ?? []) as Array<Record<string, unknown>>;
    const lines: string[] = [label];
    rows.forEach((row, ri) => {
      const r = String(row['@_r'] ?? ri + 1);
      const parts: string[] = [];
      for (const c of (row.c ?? []) as Array<Record<string, unknown>>) {
        const t = String(c['@_t'] ?? 'n');
        const ref = String(c['@_r'] ?? '');
        const hasFormula = c.f !== undefined;
        const v = c.v !== undefined ? textOf(c.v) : undefined;
        let value: string | null;
        if (t === 's') value = v !== undefined ? shared[Number(v)] ?? null : null;
        else if (t === 'inlineStr') { const is = (c.is ?? {}) as Record<string, unknown>; value = is.t !== undefined ? textOf(is.t) : ((is.r ?? []) as Array<Record<string, unknown>>).map((x) => textOf(x.t)).join(''); }
        else if (t === 'b') value = v === undefined ? null : v === '1' ? 'TRUE' : 'FALSE';
        else if (t === 'e' || t === 'str' || t === 'd') value = v ?? null;
        else { const kind = styleKinds[Number(c['@_s'] ?? 0)] ?? null; value = v === undefined ? null : kind ? serialToText(v, kind, date1904) : v; }
        if (hasFormula) { formulas += 1; if (value === null) { uncached += 1; value = '(formula without a cached value)'; } }
        if (value === null || value === '') continue;
        cells += 1;
        if (cells > DOCUMENT_LIMITS.maxCells) throw new DocumentReadError('limit', `The workbook has more than ${DOCUMENT_LIMITS.maxCells} non-empty cells; it is not imported in part.`);
        parts.push(`${ref || `#${parts.length + 1}`}: ${value.replace(/\r?\n/g, ' ')}`);
      }
      if (parts.length) lines.push(`Row ${r}: ${parts.join(' | ')}`);
    });
    if (lines.length === 1) lines.push('(empty)');
    if ((((ws.mergeCells ?? {}) as Record<string, unknown>).mergeCell as unknown[] | undefined)?.length) notes.add('Merged cell ranges show their value in the top-left cell only.');
    out.push(lines.join('\n'));
  }
  if (!sheets.length) throw new DocumentReadError('invalid', 'The workbook has no worksheets.');
  if (!cells) throw new DocumentReadError('unreadable', 'The workbook has no readable cell content.');
  const result = [...notes];
  if (formulas) result.unshift(`${formulas} formula cell(s): their stored (cached) values are shown; formulas were not evaluated${uncached ? `, and ${uncached} had no cached value` : ''}.`);
  result.push('Empty cells are omitted; number formats other than dates and times are not applied (values appear as stored).');
  if (sheets.some((s) => s['@_state'] === 'hidden' || s['@_state'] === 'veryHidden')) result.push('Hidden worksheets are included and marked (hidden).');
  if (zip.names().some((n) => /^xl\/(drawings|charts|media)\//.test(n))) result.push('Charts, images and drawings are not interpreted.');
  if (zip.names().some((n) => /^xl\/externalLinks\//.test(n))) result.push('Links to other workbooks were not retrieved; cached values are used.');
  if (zip.has('xl/connections.xml')) result.push('Data connections were not refreshed.');
  if (zip.names().some((n) => /^xl\/(comments|threadedComments)/.test(n))) result.push('Cell comments are not included.');
  const ext = externalRelationships(zip);
  if (ext) result.push(`${ext} external relationship(s) were not retrieved.`);
  return { format: 'xlsx', reader: 'xlsx-1', text: out.join('\n\n'), notes: result };
}
