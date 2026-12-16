// GateKeeper V2, Stage 1: library documents. Original bytes are kept exactly as uploaded; formats are checked by
// extension and signature; unsafe, encrypted, macro-enabled, text-less and oversize files are refused; nothing is
// stored on a refusal. Synthetic documents generated in code only.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { DocumentSourceError } from '../resources/externalDocument';
import { previewLibraryDocument, sha256Bytes, storeOriginal, verifyLibraryDocument } from '../resources/library/documents';
import { docx, para, pdf, xlsx, zip } from './fixtures/documents';

const OPTS = { allowTicketValues: false };
const refused = (code?: string) => (x: unknown) => x instanceof DocumentSourceError && (!code || x.code === code);

describe('library documents: reading', () => {
  it('previews every supported format and binds the save to the previewed reading', async () => {
    const files: Array<[string, Buffer]> = [
      ['notes.txt', Buffer.from('Synthetic note.\n')],
      ['guide.md', Buffer.from('# Synthetic guide\n\nText.\n')],
      ['guide.pdf', pdf(['Synthetic page one'])],
      ['spec.docx', docx(para('Synthetic paragraph'))],
      ['table.xlsx', xlsx([{ name: 'Sheet1', rows: '<row r="1"><c r="A1" t="inlineStr"><is><t>Synthetic</t></is></c></row>' }])],
    ];
    for (const [name, bytes] of files) {
      const p = await previewLibraryDocument(name, bytes, OPTS);
      assert.equal(p.storable, true, name);
      const v = await verifyLibraryDocument(name, bytes, p.previewSha256!, OPTS);
      assert.equal(v.fileName, name);
      assert.equal(v.fileSha256, sha256Bytes(bytes));
      assert.equal(v.bytes, bytes.length);
      await assert.rejects(verifyLibraryDocument(name, Buffer.concat([bytes, Buffer.from(' ')]), p.previewSha256!, OPTS), refused(), `${name} changed bytes`);
    }
  });

  it('refuses a mismatch between extension and content, encrypted, text-less and macro-enabled files', async () => {
    await assert.rejects(previewLibraryDocument('hidden.txt', pdf(['x']), OPTS), refused('invalid'));
    await assert.rejects(previewLibraryDocument('swapped.docx', xlsx([{ name: 'S', rows: '<row r="1"><c r="A1" t="inlineStr"><is><t>x</t></is></c></row>' }]), OPTS), refused('invalid'));
    await assert.rejects(previewLibraryDocument('enc.xlsx', zip([{ name: '[Content_Types].xml', data: '<Types/>', flags: 1 }]), OPTS), refused('encrypted'));
    await assert.rejects(previewLibraryDocument('scan.pdf', pdf(['', '', '']), OPTS), refused('unreadable'));
    await assert.rejects(previewLibraryDocument('macro.docm', docx(para('x')), OPTS), refused());
    await assert.rejects(previewLibraryDocument('old.doc', Buffer.from('x'), OPTS), refused());
    await assert.rejects(previewLibraryDocument('../escape.txt', Buffer.from('x'), OPTS), refused());
    await assert.rejects(previewLibraryDocument('notes.txt:hidden', Buffer.from('x'), OPTS), refused());
  });

  it('reports content-check failures as not storable, naming labels only; e-mail addresses in document text are allowed (owner decision 2026-12-14)', async () => {
    for (const text of ['password: hunter2hunter2\n', 'Call 555-123-4567 for access.\n']) {
      const p = await previewLibraryDocument('data.txt', Buffer.from(text), OPTS);
      assert.equal(p.storable, false, text);
      assert.equal(JSON.stringify(p.problems).includes('hunter2'), false);
    }
    assert.equal((await previewLibraryDocument('data.txt', Buffer.from('Contact synthetic.person@example.com for access.\n'), OPTS)).storable, true);
  });

  it('keeps numeric identifiers of any length in a document (owner decision 2026-12-12)', async () => {
    const p = await previewLibraryDocument('data.txt', Buffer.from('Record 987654321 and MRN 450123 are the examples.\n'), OPTS);
    assert.equal(p.storable, true);
    assert.match(p.text ?? '', /Record 987654321 and MRN 450123/);
  });

  it('never follows external references in an Office file', async () => {
    const bytes = docx(`${para('Linked text')}<w:p><w:r><w:drawing><a:blip xmlns:a="x" r:link="rId7"/></w:drawing></w:r></w:p>`, {
      rels: '<Relationship Id="rId7" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="https://tracker.example.com/pixel.png" TargetMode="External"/>',
    });
    const p = await previewLibraryDocument('linked.docx', bytes, OPTS);
    assert.equal(JSON.stringify(p).includes('tracker.example.com'), false);
  });
});

describe('library documents: storing the original', () => {
  const dir = (): string => path.join(mkdtempSync(path.join(os.tmpdir(), 'gk-libdoc-')), 'documents');

  it('writes the bytes unchanged and never over an existing file', () => {
    const d = dir();
    const bytes = Buffer.from([0, 1, 2, 3, 250, 251, 252]);
    storeOriginal(d, 'Original name (v2).txt', bytes);
    assert.deepEqual(readFileSync(path.join(d, 'Original name (v2).txt')), bytes);
    assert.throws(() => storeOriginal(d, 'Original name (v2).txt', Buffer.from('other')), /EEXIST/);
    assert.deepEqual(readFileSync(path.join(d, 'Original name (v2).txt')), bytes, 'the first file is intact');
    assert.deepEqual(readdirSync(d), ['Original name (v2).txt']);
  });

  it('keeps a name that differs only in case from being stored over another on this platform check', () => {
    const d = dir();
    storeOriginal(d, 'Report.txt', Buffer.from('a'));
    // On a case-insensitive file system the second create must also fail; elsewhere the service refuses it by name first.
    if (existsSync(path.join(d, 'report.txt'))) assert.throws(() => storeOriginal(d, 'report.txt', Buffer.from('b')), /EEXIST/);
  });
});
