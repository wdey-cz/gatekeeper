import zlib from 'node:zlib';

/**
 * R.8B-B3 synthetic document fixtures, generated in code (no real organizational documents). They produce
 * minimal but valid TXT, Markdown, PDF, DOCX and XLSX files, plus deliberately malformed variants.
 */

export interface ZipEntryInput { name: string; data: string | Buffer; store?: boolean; flags?: number; declaredSize?: number; crc?: number }

/** A ZIP archive (deflate by default) with an accurate central directory unless an entry overrides a field. */
export function zip(entries: ZipEntryInput[]): Buffer {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const data = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data, 'utf8');
    const body = e.store ? data : zlib.deflateRawSync(data);
    const name = Buffer.from(e.name, 'utf8');
    const crc = e.crc ?? (zlib.crc32(data) >>> 0);
    const size = e.declaredSize ?? data.length;
    const flags = (e.flags ?? 0) | 0x800;
    const method = e.store ? 0 : 8;
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(flags, 6); lh.writeUInt16LE(method, 8);
    lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(body.length, 18); lh.writeUInt32LE(size, 22); lh.writeUInt16LE(name.length, 26);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(flags, 8); ch.writeUInt16LE(method, 10);
    ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(body.length, 20); ch.writeUInt32LE(size, 24); ch.writeUInt16LE(name.length, 28); ch.writeUInt32LE(offset, 42);
    local.push(lh, name, body);
    central.push(ch, name);
    offset += lh.length + name.length + body.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, cd, end]);
}

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const DOCX_MAIN = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml';
const XLSX_MAIN = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml';

export const para = (text: string, style?: string): string => `<w:p>${style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : ''}<w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`;

/** A DOCX package with the given body XML (paragraphs, tables) and optional extra parts. */
export function docx(body: string, opts: { extra?: ZipEntryInput[]; mainType?: string; rels?: string; contentTypesExtra?: string } = {}): Buffer {
  return zip([
    { name: '[Content_Types].xml', data: `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="${opts.mainType ?? DOCX_MAIN}"/>${opts.contentTypesExtra ?? ''}</Types>` },
    { name: '_rels/.rels', data: '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>' },
    { name: 'word/document.xml', data: `<?xml version="1.0" encoding="UTF-8"?><w:document ${W}><w:body>${body}<w:sectPr/></w:body></w:document>` },
    { name: 'word/_rels/document.xml.rels', data: `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${opts.rels ?? ''}</Relationships>` },
    ...(opts.extra ?? []),
  ]);
}

export interface Sheet { name: string; state?: 'hidden'; rows: string }
/** An XLSX package: shared strings, a date style (index 1 = numFmt 14) and the given worksheets' sheetData XML. */
export function xlsx(sheets: Sheet[], opts: { shared?: string[]; extra?: ZipEntryInput[]; mainType?: string; date1904?: boolean } = {}): Buffer {
  const sst = opts.shared ?? [];
  return zip([
    { name: '[Content_Types].xml', data: `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="${opts.mainType ?? XLSX_MAIN}"/></Types>` },
    { name: 'xl/workbook.xml', data: `<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><workbookPr${opts.date1904 ? ' date1904="1"' : ''}/><sheets>${sheets.map((s, i) => `<sheet name="${s.name}" sheetId="${i + 1}"${s.state ? ` state="${s.state}"` : ''} r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>` },
    { name: 'xl/_rels/workbook.xml.rels', data: `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}</Relationships>` },
    { name: 'xl/sharedStrings.xml', data: `<?xml version="1.0"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${sst.map((t) => `<si><t xml:space="preserve">${t}</t></si>`).join('')}</sst>` },
    { name: 'xl/styles.xml', data: '<?xml version="1.0"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs></styleSheet>' },
    ...sheets.map((s, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, data: `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${s.rows}</sheetData></worksheet>` })),
    ...(opts.extra ?? []),
  ]);
}

/** A PDF with one Helvetica text line per page ('' = a page without text). `trailerExtra` is appended to the trailer. */
export function pdf(pages: string[], opts: { trailerExtra?: string } = {}): Buffer {
  const objs: string[] = [];
  objs[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  objs[2] = `<< /Type /Pages /Kids [${pages.map((_, i) => `${4 + i * 2} 0 R`).join(' ')}] /Count ${pages.length} >>`;
  objs[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';
  pages.forEach((t, i) => {
    const stream = t ? `BT /F1 12 Tf 72 720 Td (${t}) Tj ET` : '';
    objs[4 + i * 2] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`;
    objs[5 + i * 2] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
  });
  let out = '%PDF-1.4\n';
  const off: number[] = [];
  for (let i = 1; i < objs.length; i += 1) { off[i] = out.length; out += `${i} 0 obj\n${objs[i]}\nendobj\n`; }
  const x = out.length;
  out += `xref\n0 ${objs.length}\n0000000000 65535 f \n${off.slice(1).map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objs.length} /Root 1 0 R${opts.trailerExtra ?? ''} >>\nstartxref\n${x}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

/** Synthetic Wiki identity used by the server and UI fixtures (never a real wiki). */
export const SYNTHETIC_WIKI = { id: '0f6a1c2e-3b4d-4e5f-8a9b-0c1d2e3f4a5b', name: 'ExampleProject.wiki' } as const;
export interface SyntheticWikiPage { id: number; path: string; content: string; eTag: string; isParentPage?: boolean }
export const SYNTHETIC_WIKI_PAGES: SyntheticWikiPage[] = [
  { id: 12, path: '/Guides/Widget catalogue', content: '# Widget catalogue\n\nOpen the synthetic widget catalogue and filter by category.\nAn empty catalogue shows a placeholder message.\n', eTag: 'W/"rev-1"', isParentPage: true },
];

interface WikiRouteFake {
  on(method: string, path: RegExp, hook: (req: { path: string; query: URLSearchParams }) => Response | 'pass', times?: number): unknown;
}
/**
 * Serves the synthetic Wiki read routes (wiki metadata and one page by ID or path) on a fake ADO REST server.
 * `pages` is read on every request, so a test can change a page to simulate a remote edit.
 */
export function seedWiki(fake: WikiRouteFake, pages: SyntheticWikiPage[] = SYNTHETIC_WIKI_PAGES.map((p) => ({ ...p }))): SyntheticWikiPage[] {
  const body = (status: number, v: unknown, headers: Record<string, string> = {}): Response => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json', ...headers } });
  const page = (p: SyntheticWikiPage | undefined): Response => (p ? body(200, { id: p.id, path: p.path, content: p.content, isParentPage: p.isParentPage ?? false }, { etag: p.eTag }) : body(404, { message: 'The page was not found.' }));
  const known = (w: string): boolean => decodeURIComponent(w) === SYNTHETIC_WIKI.name || w === SYNTHETIC_WIKI.id;
  fake.on('GET', /^wiki\/wikis\//, (req) => {
    let m: RegExpExecArray | null;
    if ((m = /^wiki\/wikis\/([^/]+)$/.exec(req.path))) return known(m[1]) ? body(200, { id: SYNTHETIC_WIKI.id, name: SYNTHETIC_WIKI.name, type: 'projectWiki' }) : body(404, { message: 'The wiki was not found.' });
    if ((m = /^wiki\/wikis\/([^/]+)\/pages\/(\d+)$/.exec(req.path))) return known(m[1]) ? page(pages.find((p) => p.id === Number(m![2]))) : body(404, { message: 'The wiki was not found.' });
    if ((m = /^wiki\/wikis\/([^/]+)\/pages$/.exec(req.path))) return known(m[1]) ? page(pages.find((p) => p.path === req.query.get('path'))) : body(404, { message: 'The wiki was not found.' });
    return body(404, { message: 'unexpected request' });
  }, 10_000);
  return pages;
}
