// Milestone R.8B-B3: external documents (whole uploaded TXT, Markdown, PDF, DOCX, XLSX files and Azure DevOps Wiki
// pages) as supplementary resources. Reading and refusal per format, archive and size limits, no execution and no
// retrieval of referenced content, safe names, preview/save binding, content checks, the review lifecycle, the Wiki
// provider over a fake REST layer, and the analysis / generation / repair / review / planning integration.
// Synthetic documents generated in code, temporary artifact roots and scripted fake Claude sessions only.
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { AdoClient } from '../../../utils/ado/adoClient';
import { FAKE_PAT } from '../../../utils/ado/__tests__/fakeAdo';
import { loadConfig, type GatekeeperConfig } from '../config';
import { bindingMismatch, currentBinding } from '../execution/derive';
import { ExecutionPlanService } from '../execution/service';
import { generateForStory } from '../pipeline';
import { RegistryStore } from '../publish/registry';
import { WorkspaceError, WorkspaceService } from '../publish/workspace';
import { DocumentReadError, readDocument, zipFiles } from '../resources/documents/readers';
import { ZipArchive, ZipError } from '../resources/documents/zip';
import {
  DOCUMENT_ATTRIBUTION, documentContentKey, documentSourceAvailability, DocumentSourceError, parseWikiReference, previewUpload, renderDocumentText,
  safeDisplayName, uploadForSave, WikiProvider, type WikiReference,
} from '../resources/externalDocument';
import { DOCUMENT_LIMITS, type ExternalDocumentContent } from '../resources/schema';
import { ResourceError, ResourceService } from '../resources/service';
import { DOCUMENT_PLANNING_RULE, DOCUMENT_RESOURCE_RULES, readRunSnapshot, resourcePromptBlock } from '../resources/snapshot';
import { docx, para, pdf, xlsx, zip } from './fixtures/documents';
import { validDesign, validReview } from './fixtures/design';
import { executionDesign, plannerOutput } from './fixtures/execution';
import { outcome, scripted as scriptedBase } from './fixtures/fakeClaude';
import { ACTOR, newRepo, RUN_A, STORY, writeRun, type Json, adaptScript, runManifest, ROOT_OF, stageData } from './fixtures/publishFakes';
import { validAnalysis } from './fixtures/synthetic';
import { TEST_PLAN, TEST_TARGET, TEST_TARGET_ENV } from './fixtures/target';

/** Scripts are written in the order analysis (with Azure DevOps tools), design, review; the pipeline's fetch and plan sessions share the first outcome (see adaptLegacyScript). */
const scripted = (...o: Parameters<typeof scriptedBase>) => adaptScript(scriptedBase(...o));
const AUTHOR = 'qa.author';
const OTHER = 'someone.else';
const NOW = '2026-12-09T10:00:00.000Z';
const real = loadConfig(TEST_TARGET_ENV, process.cwd());
const WIKI_ID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const WIKI_NAME = 'ExampleProject.wiki';

// ------------------------------------------------------------------ fake Azure DevOps Wiki REST (synthetic pages only)

interface Page { id: number; path: string; content: string; eTag: string; isParentPage?: boolean }
class WikiFake {
  readonly pages = new Map<number, Page>([
    [12, { id: 12, path: '/Guides/Widget catalogue', content: '# Widget catalogue\n\nOpen the synthetic widget catalogue and filter by category.\n\n[Related](/Guides/Other) ![diagram](/.attachments/d.png)\n\nSee #1004 for history.', eTag: 'W/"rev-1"', isParentPage: true }],
    [13, { id: 13, path: '/Guides/Secret', content: 'Use password=Hunter2Hunter2 to sign in.', eTag: '"rev-1"' }],
  ]);
  readonly requests: URL[] = [];
  hook: ((u: URL) => Response | Promise<Response> | null) | null = null;
  fetch = async (input: unknown, init?: RequestInit): Promise<Response> => {
    const u = new URL(String(input));
    this.requests.push(u);
    assert.equal(init?.method, 'GET', 'read-only');
    assert.ok(String((init?.headers as Record<string, string>).Authorization).startsWith('Basic '), 'the existing client authenticates');
    const hooked = await this.hook?.(u);
    if (hooked) return hooked;
    const p = decodeURIComponent(u.pathname);
    const body = (status: number, v: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json', ...headers } });
    let m: RegExpExecArray | null;
    if ((m = /^\/ExampleOrg\/ExampleProject\/_apis\/wiki\/wikis\/([^/]+)$/.exec(p))) return m[1] === WIKI_NAME || m[1] === WIKI_ID ? body(200, { id: WIKI_ID, name: WIKI_NAME, type: 'projectWiki' }) : body(404, { message: 'not found' });
    const page = (pg: Page | undefined) => (pg ? body(200, { id: pg.id, path: pg.path, content: pg.content, isParentPage: pg.isParentPage ?? false }, { etag: pg.eTag }) : body(404, { message: 'not found' }));
    if ((m = /^\/ExampleOrg\/ExampleProject\/_apis\/wiki\/wikis\/([^/]+)\/pages\/(\d+)$/.exec(p))) return page(this.pages.get(Number(m[2])));
    if (/^\/ExampleOrg\/ExampleProject\/_apis\/wiki\/wikis\/([^/]+)\/pages$/.test(p)) return page([...this.pages.values()].find((x) => x.path === u.searchParams.get('path')));
    return body(404, { message: 'unexpected request' });
  };
}

interface Env { config: GatekeeperConfig; wiki: WikiFake; provider: WikiProvider; ws: WorkspaceService; svc: ResourceService }
function docEnv(o: { allowTicketValues?: boolean; configured?: { organization: string; project: string }; target?: Partial<GatekeeperConfig['target']>; retries?: number; timeoutMs?: number } = {}): Env {
  const repo = newRepo({ SM1_AUTHORIZED_REVIEWERS: `${ACTOR},${AUTHOR}`, ...(o.allowTicketValues ? { SM1_ALLOW_TICKET_VALUES: 'true' } : {}) });
  const config: GatekeeperConfig = {
    ...repo.config, target: { ...repo.config.target, ...o.target }, skillPath: real.skillPath,
    generation: { ...repo.config.generation, generateSkillPath: real.generation.generateSkillPath, reviewSkillPath: real.generation.reviewSkillPath }, execution: real.execution,
  };
  const wiki = new WikiFake();
  const client = new AdoClient({ organization: 'ExampleOrg', project: 'ExampleProject', pat: FAKE_PAT }, { fetch: wiki.fetch as typeof fetch, sleep: async () => {}, maxReadRetries: o.retries ?? 0, ...(o.timeoutMs ? { timeoutMs: o.timeoutMs } : {}) });
  const provider = new WikiProvider({ client, configured: o.configured ?? { organization: TEST_TARGET.organization, project: TEST_TARGET.project }, target: config.target, now: () => new Date(NOW) });
  const ws = new WorkspaceService(config);
  return { config, wiki, provider, ws, svc: new ResourceService(config, { authorize: (a, w, opt) => ws.authorize(a, w, opt) }) };
}
const opts = (env: Env) => ({ storyId: STORY, allowTicketValues: env.config.generation.allowTicketValues, now: () => new Date(NOW) });
const rev = (env: Env): number => env.svc.view(STORY).revision;
const code = (c: string, re?: RegExp) => (x: unknown) => (x instanceof DocumentSourceError || x instanceof DocumentReadError || x instanceof ZipError) && x.code === c && (!re || re.test(x.message));
const block = (prompt: string, label: string): string | null => {
  const m = new RegExp(`<<<SM1_${label}_BEGIN>>>\\n([\\s\\S]*?)\\n<<<SM1_${label}_END>>>`).exec(prompt);
  return m ? m[1] : null;
};

const NOTE = Buffer.from('# Synthetic widget guide\n\nThe synthetic widget catalogue lists widgets by category.\nAn empty catalogue shows a placeholder message.\n');
async function uploaded(env: Env, name: string, bytes: Buffer): Promise<ExternalDocumentContent> {
  const p = await previewUpload(name, bytes, opts(env));
  assert.ok(p.storable, JSON.stringify(p.problems));
  return uploadForSave(name, bytes, p.previewSha256!, opts(env));
}
async function addDoc(env: Env, document: ExternalDocumentContent, o: { stages?: string[]; title?: string; actor?: string } = {}) {
  return env.svc.add(STORY, { actor: o.actor ?? AUTHOR, expectedRevision: rev(env), type: 'external-document', title: o.title ?? 'Synthetic widget guide', stages: o.stages ?? ['generation', 'review'], document });
}
async function accept(env: Env, resourceId: string, actor = ACTOR): Promise<void> {
  const e = env.svc.view(STORY).resources.find((r) => r.resourceId === resourceId)!;
  await env.svc.accept(STORY, { actor, expectedRevision: rev(env), resourceId, expectedResourceRevision: e.currentRevision, expectedContentSha256: e.contentSha256 });
}
async function acceptAndSelect(env: Env, resourceId: string): Promise<void> {
  await accept(env, resourceId);
  await env.svc.select(STORY, { actor: ACTOR, expectedRevision: rev(env), resourceId });
}
const entryOf = (env: Env, id: string) => env.svc.view(STORY).resources.find((r) => r.resourceId === id)!;
async function wikiDoc(env: Env, ref: WikiReference = { wiki: WIKI_NAME, page: { id: 12 } }): Promise<ExternalDocumentContent> {
  const p = await env.provider.retrieve(ref, opts(env));
  assert.ok(p.storable, JSON.stringify(p.problems));
  return env.provider.retrieveForSave(ref, p.previewSha256!, opts(env));
}

// ------------------------------------------------------------------ formats

describe('R.8B-B3 reading the approved formats whole', () => {
  it('reads TXT and Markdown with explicit encodings and keeps the source text', async () => {
    assert.equal((await readDocument(Buffer.from('Line one\r\nLine two\rLine three'), 'note.txt')).text, 'Line one\nLine two\nLine three');
    assert.equal((await readDocument(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('Café')]), 'bom.txt')).text, 'Café');
    assert.equal((await readDocument(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Wide text', 'utf16le')]), 'le.txt')).text, 'Wide text');
    const be = Buffer.from('Big end', 'utf16le').swap16();
    assert.equal((await readDocument(Buffer.concat([Buffer.from([0xfe, 0xff]), be]), 'be.txt')).text, 'Big end');
    const md = '# Guide\n\n[a link](https://example.invalid/x) ![chart](chart.png) <script>window.x=1</script>\n';
    const r = await readDocument(Buffer.from(md), 'guide.markdown');
    assert.equal(r.format, 'markdown');
    assert.equal(r.text, md, 'Markdown source is preserved exactly; embedded HTML stays text');
    assert.deepEqual(r.notes, ['1 link(s) were not followed.', '1 image reference(s) were not retrieved or interpreted.', 'Embedded HTML is kept as source text; it is not rendered or executed.']);
  });

  it('reads every page of a PDF (text layer only) and every textual part of a DOCX in order', async () => {
    const p = await readDocument(pdf(['Synthetic page one', '', 'Synthetic page three']), 'guide.pdf');
    assert.equal(p.text, '[Page 1]\nSynthetic page one\n\n[Page 2]\n(no readable text)\n\n[Page 3]\nSynthetic page three');
    assert.match(p.reader, /^pdfjs-dist@6\.5\.438\/text-1$/);
    assert.match(p.notes.join(' '), /Text only: images, diagrams, charts and page layout are not interpreted\..*Page\(s\) 2 have no readable text/);
    const body = para('Synthetic guide', 'Heading1') + para('First paragraph.') + `<w:tbl><w:tr><w:tc>${para('Name')}</w:tc><w:tc>${para('Value')}</w:tc></w:tr><w:tr><w:tc>${para('Widget')}</w:tc><w:tc>${para('12')}</w:tc></w:tr></w:tbl>`
      + `<w:p><w:pPr><w:numPr/></w:pPr><w:r><w:t>Listed step</w:t></w:r></w:p><w:p><w:r><w:t>Kept</w:t></w:r><w:del><w:r><w:delText>Removed</w:delText></w:r></w:del><w:r><w:fldChar/><w:instrText>HYPERLINK "https://example.invalid"</w:instrText><w:t xml:space="preserve"> text</w:t></w:r></w:p>`;
    const d = await readDocument(docx(body, { extra: [
      { name: 'word/header1.xml', data: `<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">${para('Synthetic header')}</w:hdr>` },
      { name: 'word/footnotes.xml', data: `<w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:footnote w:id="0" w:type="separator">${para('---')}</w:footnote><w:footnote w:id="1">${para('A synthetic footnote.')}</w:footnote></w:footnotes>` },
    ] }), 'guide.docx');
    assert.equal(d.text, '# Synthetic guide\nFirst paragraph.\n| Name | Value |\n| Widget | 12 |\n\n- Listed step\nKept text\n\n[Headers and footers]\nSynthetic header\n\n[Footnotes and endnotes]\nA synthetic footnote.');
    assert.ok(!d.text.includes('Removed') && !d.text.includes('HYPERLINK'), 'tracked deletions and field codes are not content');
    // Deterministic: the same bytes always read to the same text.
    assert.deepEqual(await readDocument(pdf(['Synthetic page one', '', 'Synthetic page three']), 'guide.pdf'), p);
  });

  it('reads every worksheet of an XLSX with its identity and cell positions; formulas are never evaluated', async () => {
    const r = await readDocument(xlsx([
      { name: 'Widgets', rows: '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>12.5</v></c><c r="D2" s="1"><v>46023</v></c></row><row r="4"><c r="A4" t="b"><v>1</v></c><c r="B4"><f>WEBSERVICE("https://example.invalid/x")</f><v>25</v></c><c r="C4"><f>B2*2</f></c><c r="E4" t="e"><v>#DIV/0!</v></c></row>' },
      { name: 'Archive', state: 'hidden', rows: '<row r="1"><c r="A1" t="inlineStr"><is><t>Hidden synthetic value</t></is></c></row>' },
      { name: 'Empty', rows: '' },
    ], { shared: ['Name', 'Count', 'Widget'], extra: [{ name: 'xl/externalLinks/externalLink1.xml', data: '<externalLink/>' }, { name: 'xl/connections.xml', data: '<connections/>' }] }), 'widgets.xlsx');
    assert.equal(r.text, '[Worksheet: Widgets]\nRow 1: A1: Name | B1: Count\nRow 2: A2: Widget | B2: 12.5 | D2: 2026-01-01\nRow 4: A4: TRUE | B4: 25 | C4: (formula without a cached value) | E4: #DIV/0!\n\n[Worksheet: Archive (hidden)]\nRow 1: A1: Hidden synthetic value\n\n[Worksheet: Empty]\n(empty)');
    const notes = r.notes.join(' ');
    assert.match(notes, /2 formula cell\(s\): their stored \(cached\) values are shown; formulas were not evaluated, and 1 had no cached value/);
    assert.match(notes, /Hidden worksheets are included/);
    assert.match(notes, /Links to other workbooks were not retrieved/);
    assert.match(notes, /Data connections were not refreshed/);
  });

  it('never executes or follows document content: no request is made while reading', async () => {
    const real = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => { calls += 1; throw new Error('no network'); }) as typeof fetch;
    try {
      const d = await readDocument(docx(`${para('Linked text')}<w:p><w:r><w:drawing><a:blip xmlns:a="x" r:link="rId7"/></w:drawing></w:r></w:p><w:p><w:r><w:object/></w:r></w:p>`, {
        rels: '<Relationship Id="rId7" Type="x/image" Target="https://example.invalid/i.png" TargetMode="External"/><Relationship Id="rId8" Type="x/attachedTemplate" Target="file:///C:/t.dotm" TargetMode="External"/>',
        extra: [{ name: 'word/embeddings/oleObject1.bin', data: Buffer.from('synthetic') }],
      }), 'linked.docx');
      assert.equal(d.text, 'Linked text');
      assert.match(d.notes.join(' '), /1 image\(s\) or drawing\(s\) were not interpreted\. Embedded objects were not opened\. 2 external relationship\(s\)/);
      await readDocument(pdf(['Synthetic']), 'p.pdf');
      await readDocument(Buffer.from('[x](https://example.invalid)'), 'm.md');
    } finally { globalThis.fetch = real; }
    assert.equal(calls, 0);
  });
});

// ------------------------------------------------------------------ refusals and limits

describe('R.8B-B3 unsupported, malformed, encrypted and oversized documents are refused', () => {
  it('refuses unsupported types and contents that do not match their extension (the browser MIME type is never used)', async () => {
    for (const name of ['data.csv', 'page.html', 'legacy.doc', 'legacy.xls', 'macro.docm', 'noext', 'slides.pptx']) await assert.rejects(readDocument(Buffer.from('x'), name), code('unsupported'), name);
    await assert.rejects(readDocument(Buffer.from('plain text'), 'fake.pdf'), code('invalid', /not a PDF/));
    await assert.rejects(readDocument(Buffer.from('plain text'), 'fake.docx'), code('invalid', /not an Office Open XML/));
    await assert.rejects(readDocument(pdf(['x']), 'hidden.txt'), code('invalid', /binary document/));
    await assert.rejects(readDocument(xlsx([{ name: 'S', rows: '<row r="1"><c r="A1" t="inlineStr"><is><t>x</t></is></c></row>' }]), 'swapped.docx'), code('invalid', /not a \.docx document/));
    await assert.rejects(readDocument(Buffer.from([0x63, 0x61, 0x66, 0xe9]), 'latin1.txt'), code('invalid', /not valid UTF-8/));
    await assert.rejects(readDocument(Buffer.from('bin\u0001ary'), 'ctl.txt'), code('invalid', /control characters/));
    await assert.rejects(readDocument(Buffer.from('  \n'), 'blank.md'), code('unreadable'));
    await assert.rejects(readDocument(Buffer.alloc(0), 'empty.txt'), code('unreadable'));
  });

  it('refuses encrypted, macro-enabled, scanned and malformed documents with an explanation', async () => {
    await assert.rejects(readDocument(Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(64)]), 'protected.docx'), code('encrypted', /password-protected or legacy/));
    await assert.rejects(readDocument(zip([{ name: '[Content_Types].xml', data: '<Types/>', flags: 1 }]), 'enc.xlsx'), code('encrypted'));
    await assert.rejects(readDocument(pdf(['Secret'], { trailerExtra: ' /Encrypt << /Filter /Standard /V 1 /R 2 /O (xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx) /U (xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx) /P -4 >> /ID [(abc) (abc)]' }), 'enc.pdf'), code('encrypted'));
    await assert.rejects(readDocument(pdf(['', '', '']), 'scan.pdf'), code('unreadable', /no OCR/));
    await assert.rejects(readDocument(pdf(['Only one page has text', '', '']), 'mostly-scan.pdf'), code('unreadable', /2 of 3 pages have no readable text/));
    await assert.rejects(readDocument(Buffer.from('%PDF-1.4\ngarbage without structure'), 'broken.pdf'), code('invalid'));
    await assert.rejects(readDocument(docx(para('x'), { mainType: 'application/vnd.ms-word.document.macroEnabled.main+xml' }), 'm.docx'), code('unsupported', /macros/));
    await assert.rejects(readDocument(docx(para('x'), { extra: [{ name: 'word/vbaProject.bin', data: Buffer.from('synthetic') }] }), 'm2.docx'), code('unsupported', /macros/));
    await assert.rejects(readDocument(docx(para('x'), { mainType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.template.main+xml' }), 't.docx'), code('invalid', /template/));
    await assert.rejects(readDocument(docx('<w:p><w:r><w:t>unclosed</w:r></w:p>'), 'bad.docx'), code('invalid', /not well-formed/));
    const dtd = zip([{ name: '[Content_Types].xml', data: '<!DOCTYPE x [<!ENTITY a "aaaa">]><Types/>' }]);
    await assert.rejects(readDocument(dtd, 'dtd.docx'), code('invalid', /DTD/));
    const good = docx(para('x'));
    await assert.rejects(readDocument(good.subarray(0, good.length - 30), 'truncated.docx'), code('invalid'));
    await assert.rejects(readDocument(zip([{ name: '[Content_Types].xml', data: '<Types/>', crc: 1 }]), 'crc.docx'), code('invalid', /integrity/));
    await assert.rejects(readDocument(zip([{ name: 'a', data: 'x' }, { name: 'a', data: 'y' }]), 'dup.xlsx'), code('invalid', /duplicate/));
    await assert.rejects(readDocument(xlsx([{ name: 'S', rows: '' }]), 'empty.xlsx'), code('unreadable'));
  });

  it('bounds archive expansion, entries, pages, cells, reading time and upload size; nothing is truncated', async () => {
    const zeros = Buffer.alloc(3 * 1_048_576);
    assert.throws(() => new ZipArchive(zip([{ name: 'bomb.xml', data: zeros }])), code('limit', /compression ratio/));
    assert.throws(() => new ZipArchive(zip([{ name: 'big.xml', data: 'x', declaredSize: DOCUMENT_LIMITS.maxEntryBytes + 1 }])), code('limit', /expands to/));
    assert.throws(() => new ZipArchive(zip([{ name: 'a', data: 'x' }, { name: 'b', data: 'y' }]), { maxEntries: 1, maxEntryBytes: 100, maxTotalBytes: 100, maxRatio: 200 }), code('limit', /archive entries/));
    const total = new ZipArchive(zip([{ name: 'a', data: 'x'.repeat(60) }, { name: 'b', data: 'y'.repeat(60) }]), { maxEntries: 5, maxEntryBytes: 100, maxTotalBytes: 100, maxRatio: 200 });
    total.read('a');
    assert.throws(() => total.read('b'), code('limit', /expands beyond/));
    // A lying size field cannot make the inflater produce more than declared.
    assert.throws(() => new ZipArchive(zip([{ name: 'lie.xml', data: 'z'.repeat(5000), declaredSize: 10 }])).read('lie.xml'), code('invalid'));
    await assert.rejects(readDocument(pdf(Array.from({ length: DOCUMENT_LIMITS.maxPdfPages + 1 }, (_, i) => `Page ${i + 1}`)), 'long.pdf'), code('limit', /not split or shortened/));
    const cells = Array.from({ length: DOCUMENT_LIMITS.maxCells + 1 }, (_, i) => `<c r="A${i + 1}"><v>${i}</v></c>`).map((c, i) => `<row r="${i + 1}">${c}</row>`).join('');
    await assert.rejects(readDocument(xlsx([{ name: 'Many', rows: cells }]), 'many.xlsx'), code('limit', /non-empty cells/));
    let t = 0;
    await assert.rejects(readDocument(docx(para('x'), { extra: [{ name: 'word/header1.xml', data: `<w:hdr xmlns:w="w">${para('h')}</w:hdr>` }] }), 'slow.docx', { now: () => (t += 10_000), maxReadMs: 15_000 }), code('timeout'));
    const env = docEnv();
    await assert.rejects(previewUpload('big.txt', Buffer.alloc(DOCUMENT_LIMITS.maxUploadBytes + 1, 0x61), opts(env)), code('limit', /at most 1048576 bytes/));
    // Readable but too long for one resource: shown as unstorable, never cut.
    const long = await previewUpload('long.txt', Buffer.from('synthetic words '.repeat(2000)), opts(env));
    assert.equal(long.storable, false);
    assert.equal(long.previewSha256, null);
    assert.match(long.problems[0].message, /never truncated, split or summarized/);
    assert.ok(long.text!.endsWith('synthetic words '.repeat(2000)), 'the preview shows the whole text');
  });
});

// ------------------------------------------------------------------ JSON and ZIP of JSON and text files

describe('JSON and ZIP reference documents', () => {
  it('minifies JSON without changing a value, and refuses JSON that is not well-formed', async () => {
    const raw = '{\n  "n": 1.0,\n  "big": 12345678901234567890,\n  "e": 1e2,\n  "s": "keep  two  spaces\\n and \\"quotes\\"",\n  "dup": 1,\n  "dup": 2,\n  "list": [ 1, 2 ]\n}\n';
    const r = await readDocument(Buffer.from(raw), 'bundle.json');
    assert.equal(r.format, 'json');
    assert.equal(r.text, '{"n":1.0,"big":12345678901234567890,"e":1e2,"s":"keep  two  spaces\\n and \\"quotes\\"","dup":1,"dup":2,"list":[1,2]}');
    assert.match(r.notes.join(' '), /no value was changed/);
    await assert.rejects(readDocument(Buffer.from('{"a": 1,}'), 'bad.json'), code('invalid', /not valid JSON/));
    await assert.rejects(readDocument(zip([{ name: 'a.json', data: '{}' }]), 'packed.json'), code('invalid', /binary document/));
  });

  it('reads the JSON and text files of a ZIP under their paths, lists other files as not read, and refuses an archive with nothing to read', async () => {
    const archive = zip([
      { name: 'packages/', data: '' },
      { name: 'packages/p-02/fhir-bundle.json', data: '{\n  "resourceType": "Bundle"\n}' },
      { name: 'packages/p-01/create-request.json', data: '{ "visitId": "975100001" }' },
      { name: 'notes.md', data: '# Notes\nSynthetic.' },
      { name: 'ids.csv', data: 'visitId\n975100001\n' },
      { name: 'image.png', data: Buffer.from([0x89, 0x50, 0x4e, 0x47]) },
      { name: 'inner.zip', data: Buffer.from('PK') },
    ]);
    const r = await readDocument(archive, 'data.zip');
    assert.equal(r.format, 'zip');
    assert.deepEqual(zipFiles(r.text), [
      { path: 'ids.csv', text: 'visitId\n975100001' },
      { path: 'notes.md', text: '# Notes\nSynthetic.' },
      { path: 'packages/p-01/create-request.json', text: '{"visitId":"975100001"}' },
      { path: 'packages/p-02/fhir-bundle.json', text: '{"resourceType":"Bundle"}' },
    ]);
    assert.match(r.notes.join(' '), /4 file\(s\) read from the archive \(2 JSON, 2 text\)/);
    assert.match(r.notes.join(' '), /Not read .*image\.png, inner\.zip/);
    await assert.rejects(readDocument(zip([{ name: 'only.png', data: 'x' }]), 'none.zip'), code('unreadable', /no JSON, TXT, Markdown or CSV/));
    await assert.rejects(readDocument(zip([{ name: 'a/b.json', data: '{"x":' }]), 'broken.zip'), code('invalid', /a\/b\.json is not valid JSON/));
    await assert.rejects(readDocument(Buffer.from('not an archive'), 'fake.zip'), code('invalid', /not a ZIP archive/));
    await assert.rejects(readDocument(zip([{ name: 'a.json', data: '{}', flags: 1 }]), 'locked.zip'), code('encrypted'));
  });

  it('allows e-mail addresses in document text and hashes in hash-named JSON fields; other secret-like values are still refused', async () => {
    const env = docEnv();
    const ok = await previewUpload('bundle.json', Buffer.from(JSON.stringify({ email: 'qa-user@example.com', merge: 'a'.repeat(39) + '1', commitSha: '0123456789abcdef'.repeat(4) })), { ...opts(env), allowLarge: true });
    assert.equal(ok.storable, true, JSON.stringify(ok.problems));
    const bad = await previewUpload('bundle.json', Buffer.from(JSON.stringify({ token: 'a'.repeat(39) + '1' })), { ...opts(env), allowLarge: true });
    assert.equal(bad.storable, false);
    assert.match(bad.problems[0].message, /long encoded secret-like string/);
    const named = await previewUpload('qa-user@example.com.json', Buffer.from('{}'), { ...opts(env), allowLarge: true });
    assert.equal(named.storable, false, 'the file name is still checked');
  });
});

// ------------------------------------------------------------------ upload: names, preview and save

describe('R.8B-B3 local upload preview and save', () => {
  it('uses only a sanitized display name, never a path, and writes nothing while previewing', async () => {
    assert.equal(safeDisplayName('../../etc/passwd.txt'), 'passwd.txt');
    assert.equal(safeDisplayName('C:\\Users\\someone\\Desktop\\guide.md'), 'guide.md');
    assert.equal(safeDisplayName('tab\tname\u0007.txt'), 'tabname.txt');
    assert.throws(() => safeDisplayName('..'), code('invalid-reference'));
    assert.throws(() => safeDisplayName('folder/'), code('invalid-reference'));
    const env = docEnv();
    const p = await previewUpload('C:\\private\\folder\\guide.md', NOTE, opts(env));
    assert.equal(p.source.kind === 'upload' && p.source.fileName, 'guide.md');
    assert.ok(!JSON.stringify(p).includes('private'), 'no client path is kept');
    assert.equal(existsSync(path.join(env.config.artifactRoot, String(STORY))), false, 'a preview stores nothing');
  });

  it('saves exactly the previewed file and text; a different file or text is refused as changed', async () => {
    const env = docEnv();
    const p = await previewUpload('guide.md', NOTE, opts(env));
    assert.ok(p.storable && p.previewSha256);
    assert.equal(p.text, renderDocumentText(p.content!));
    assert.ok(p.text!.startsWith(DOCUMENT_ATTRIBUTION));
    assert.match(p.text!, /Source: uploaded file "guide\.md" \(\d+ bytes, SHA-256 [0-9a-f]{64}\), imported 2026-12-09T10:00:00\.000Z\./);
    assert.equal((await previewUpload('guide.md', NOTE, { ...opts(env), now: () => new Date('2027-01-01T00:00:00Z') })).previewSha256, p.previewSha256, 'the import time is not part of the reviewed identity');
    const saved = await uploadForSave('guide.md', NOTE, p.previewSha256!, opts(env));
    assert.equal(documentContentKey(saved), p.previewSha256);
    assert.equal(saved.source.kind === 'upload' && saved.source.fileSha256, (p.source as { fileSha256: string }).fileSha256);
    await assert.rejects(uploadForSave('guide.md', Buffer.concat([NOTE, Buffer.from('More.')]), p.previewSha256!, opts(env)), code('changed'));
    await assert.rejects(uploadForSave('renamed.md', NOTE, p.previewSha256!, opts(env)), code('changed'));
  });

  it('applies the content checks to the whole text; failing documents are withheld and never echoed', async () => {
    const env = docEnv();
    const secret = Buffer.from('Synthetic setup.\nSign in with password=Hunter2Hunter2 first.\n');
    const p = await previewUpload('setup.txt', secret, opts(env));
    assert.equal(p.storable, false);
    assert.equal(p.text, null, 'withheld');
    assert.ok(!JSON.stringify(p).includes('Hunter2'), 'the value is never echoed');
    assert.match(p.problems[0].message, /heuristic/);
    await assert.rejects(uploadForSave('setup.txt', secret, 'a'.repeat(64), opts(env)), (x: unknown) => code('data')(x) && !(x as Error).message.includes('Hunter2'));
    const ids = Buffer.from('Open visit 1234567 in the viewer.');
    const kept = await previewUpload('ids.txt', ids, opts(env));
    assert.equal(kept.storable, true, 'numeric identifiers are allowed (owner decision 2026-12-12)');
    assert.match(kept.text ?? '', /visit 1234567/, 'kept unchanged');
    assert.equal((await previewUpload('jane.doe@example.com.txt', NOTE, opts(env))).storable, false, 'the name is checked too');
  });
});

// ------------------------------------------------------------------ Azure DevOps Wiki

describe('R.8B-B3 Azure DevOps Wiki pages (configured organization and project only, read-only)', () => {
  it('parses typed references and Wiki links as identifiers only; other hosts, organizations and projects are refused', () => {
    assert.deepEqual(parseWikiReference({ wiki: WIKI_NAME, pageId: '12' }, TEST_TARGET), { wiki: WIKI_NAME, page: { id: 12 } });
    assert.deepEqual(parseWikiReference({ wiki: WIKI_NAME, path: '/Guides/Widget catalogue' }, TEST_TARGET), { wiki: WIKI_NAME, page: { path: '/Guides/Widget catalogue' } });
    assert.deepEqual(parseWikiReference({ url: `https://dev.azure.com/ExampleOrg/ExampleProject/_wiki/wikis/${WIKI_NAME}/12/Widget-catalogue` }, TEST_TARGET), { wiki: WIKI_NAME, page: { id: 12 } });
    assert.deepEqual(parseWikiReference({ url: `https://dev.azure.com/exampleorg/ExampleProject/_wiki/wikis/${WIKI_NAME}?pagePath=%2FGuides%2FSetup` }, TEST_TARGET), { wiki: WIKI_NAME, page: { path: '/Guides/Setup' } });
    for (const url of ['http://dev.azure.com/ExampleOrg/ExampleProject/_wiki/wikis/w/1', 'https://evil.example/ExampleOrg/ExampleProject/_wiki/wikis/w/1', 'https://user:pw@dev.azure.com/ExampleOrg/ExampleProject/_wiki/wikis/w/1', 'https://dev.azure.com:8443/ExampleOrg/ExampleProject/_wiki/wikis/w/1', 'https://contoso.sharepoint.com/sites/x/doc.docx', 'https://dev.azure.com/ExampleOrg/ExampleProject/_git/repo']) {
      assert.throws(() => parseWikiReference({ url }, TEST_TARGET), code('invalid-reference'), url);
    }
    assert.throws(() => parseWikiReference({ url: 'https://dev.azure.com/OtherOrg/ExampleProject/_wiki/wikis/w/1' }, TEST_TARGET), code('outside-project'));
    assert.throws(() => parseWikiReference({ url: 'https://dev.azure.com/ExampleOrg/OtherProject/_wiki/wikis/w/1' }, TEST_TARGET), code('outside-project'));
    assert.throws(() => parseWikiReference({ wiki: WIKI_NAME, pageId: 12, path: '/x' }, TEST_TARGET), code('invalid-reference'));
    assert.throws(() => parseWikiReference({ wiki: '../x', pageId: 12 }, TEST_TARGET), code('invalid-reference'));
    assert.throws(() => parseWikiReference({ wiki: WIKI_NAME, path: 'no-slash' }, TEST_TARGET), code('invalid-reference'));
  });

  it('retrieves exactly the selected page with its whole Markdown, records provenance and follows nothing', async () => {
    const env = docEnv();
    const p = await env.provider.retrieve({ wiki: WIKI_NAME, page: { id: 12 } }, opts(env));
    assert.ok(p.storable);
    assert.deepEqual(env.wiki.requests.map((u) => `${decodeURIComponent(u.pathname)}?${[...u.searchParams.keys()].sort().join(',')}`), [
      `/ExampleOrg/ExampleProject/_apis/wiki/wikis/${WIKI_NAME}?api-version`,
      `/ExampleOrg/ExampleProject/_apis/wiki/wikis/${WIKI_ID}/pages/12?api-version,includeContent`,
    ], 'two reads: the wiki identity and the one page; no recursion, children, links or attachments');
    assert.deepEqual(p.source, { kind: 'ado-wiki', provider: 'azure-devops', organization: 'ExampleOrg', project: 'ExampleProject', wikiId: WIKI_ID, wikiName: WIKI_NAME, pageId: 12, pagePath: '/Guides/Widget catalogue', version: 'rev-1', retrievedAt: NOW });
    assert.equal(p.document.format, 'markdown');
    assert.equal(p.document.name, 'Widget catalogue');
    assert.ok(p.text!.endsWith(env.wiki.pages.get(12)!.content), 'the whole page');
    assert.match(p.notes.join(' '), /link\(s\) were not followed.*image reference.*Child pages, linked pages, attachments and mentioned work items were not retrieved.*has child pages; they are not included/);
    const byPath = await env.provider.retrieve({ wiki: WIKI_NAME, page: { path: '/Guides/Widget catalogue' } }, opts(env));
    assert.equal(byPath.previewSha256, p.previewSha256);
    // Saving must match the reviewed page; a change in between is refused.
    env.wiki.pages.get(12)!.content += '\nEdited later.';
    await assert.rejects(env.provider.retrieveForSave({ wiki: WIKI_NAME, page: { id: 12 } }, p.previewSha256!, opts(env)), code('changed'));
    // Sensitive page content is withheld.
    const s = await env.provider.retrieve({ wiki: WIKI_NAME, page: { id: 13 } }, opts(env));
    assert.equal(s.storable, false);
    assert.equal(s.text, null);
  });

  it('maps provider failures to sanitized errors, bounds the response and refuses an ambiguous destination', async () => {
    const fail = async (status: number, c: string, re?: RegExp, o: Parameters<typeof docEnv>[0] = {}) => {
      const env = docEnv(o);
      env.wiki.hook = () => new Response(JSON.stringify({ message: 'server detail with a secret token abc' }), { status, headers: { 'content-type': 'application/json' } });
      await assert.rejects(env.provider.retrieve({ wiki: WIKI_NAME, page: { id: 12 } }, opts(env)), (x: unknown) => code(c, re)(x) && !(x as Error).message.includes('secret') && !(x as Error).message.includes(FAKE_PAT));
    };
    await fail(401, 'denied', /Wiki: Read/);
    await fail(403, 'denied');
    await fail(404, 'not-found');
    await fail(429, 'rate-limited');
    await fail(500, 'provider');
    const slow = docEnv({ timeoutMs: 5 });
    slow.wiki.hook = () => new Promise<Response>((_, reject) => setTimeout(() => reject(new DOMException('aborted', 'AbortError')), 60));
    await assert.rejects(slow.provider.retrieve({ wiki: WIKI_NAME, page: { id: 12 } }, opts(slow)), code('timeout'));
    const big = docEnv();
    big.wiki.hook = (u) => (u.pathname.endsWith('/pages/12') ? new Response(JSON.stringify({ id: 12, path: '/x', content: 'y'.repeat(DOCUMENT_LIMITS.maxProviderBytes + 10) }), { status: 200 }) : null);
    await assert.rejects(big.provider.retrieve({ wiki: WIKI_NAME, page: { id: 12 } }, opts(big)), code('limit', /larger than/));
    const declared = docEnv();
    declared.wiki.hook = (u) => (u.pathname.endsWith('/pages/12') ? new Response('{}', { status: 200, headers: { 'content-length': String(DOCUMENT_LIMITS.maxProviderBytes + 1) } }) : null);
    await assert.rejects(declared.provider.retrieve({ wiki: WIKI_NAME, page: { id: 12 } }, opts(declared)), code('limit'));
    const ambiguous = docEnv({ configured: { organization: 'ExampleOrg', project: 'AnotherProject' } });
    await assert.rejects(ambiguous.provider.retrieve({ wiki: WIKI_NAME, page: { id: 12 } }, opts(ambiguous)), code('outside-project', /ambiguous/));
    assert.equal(ambiguous.wiki.requests.length, 0, 'nothing was requested');
  });

  it('offers only implemented and configured sources: SharePoint and OneDrive are never shown as available', () => {
    const on = documentSourceAvailability(true);
    assert.deepEqual(on.map((s) => [s.source, s.available]), [['upload', true], ['ado-wiki', true], ['sharepoint', false], ['onedrive', false]]);
    assert.match(on.find((s) => s.source === 'sharepoint')!.reason!, /no approved Microsoft authentication/);
    assert.deepEqual(documentSourceAvailability(false).map((s) => s.available), [true, false, false, false]);
  });
});

// ------------------------------------------------------------------ the review lifecycle

describe('R.8B-B3 document resources in the existing review lifecycle', () => {
  it('stores the previewed document as a draft; acceptance is strict and binds content and provenance; nothing is automatic', async () => {
    const env = docEnv();
    const e = await addDoc(env, await uploaded(env, 'guide.md', NOTE));
    assert.equal(e.type, 'external-document');
    assert.equal(e.status, 'draft');
    assert.match(entryOf(env, e.resourceId).notEffectiveReason!, /Draft/);
    const view = entryOf(env, e.resourceId).content as Json;
    const file = JSON.parse(readFileSync(path.join(env.svc.dir(STORY), 'revisions', `${e.resourceId}.r0001.json`), 'utf8'));
    assert.equal(view.text, renderDocumentText(file.content), 'the Workspace shows exactly the text sessions would receive');
    assert.equal(view.documentSource.kind, 'upload');
    assert.equal(file.content.text, NOTE.toString('utf8').replace(/\r\n?/g, '\n'), 'the normalized text is stored');
    assert.ok(!readdirSync(path.join(env.svc.dir(STORY), 'revisions')).some((f) => !f.endsWith('.json')), 'the original file is not stored');
    await assert.rejects(accept(env, e.resourceId, OTHER), (x: unknown) => x instanceof WorkspaceError);
    await accept(env, e.resourceId, AUTHOR);
    const a = entryOf(env, e.resourceId);
    assert.equal(a.status, 'accepted');
    assert.equal(a.selected, false, 'accepting does not select');
    assert.equal(a.selfReviewed, true);
    assert.deepEqual(a.review!.binding, { project: env.config.project.id, storyId: STORY, resourceId: e.resourceId, revision: 1, contentSha256: e.contentSha256, stages: ['generation', 'review'] });
    // The content hash covers provenance: the same text from another file is a different hash.
    const other = await uploaded(env, 'other-name.md', NOTE);
    const e2 = await addDoc(env, other, { title: 'Synthetic widget guide' });
    assert.notEqual(e2.contentSha256, e.contentSha256);
    // A document is never accepted by the type, the provider or the author being a reviewer.
    assert.equal(entryOf(env, e2.resourceId).status, 'draft');
    // The body cannot supply document content to other types.
    await assert.rejects(env.svc.add(STORY, { actor: AUTHOR, expectedRevision: rev(env), type: 'manual-instruction', title: 'x', stages: ['analysis'], text: 'x', document: other }), (x: unknown) => x instanceof ResourceError && x.code === 'invalid-input');
  });

  it('replacing an upload or refreshing a Wiki page creates a new revision that needs review; unchanged content records nothing', async () => {
    const env = docEnv();
    const e = await addDoc(env, await uploaded(env, 'guide.md', NOTE));
    await accept(env, e.resourceId);
    const edit = (document: ExternalDocumentContent | undefined, expectedResourceRevision: number) => env.svc.edit(STORY, { actor: AUTHOR, expectedRevision: rev(env), resourceId: e.resourceId, expectedResourceRevision, title: e.title, stages: e.stages, document });
    await assert.rejects(edit(await uploaded(env, 'guide.md', NOTE), 1), (x: unknown) => x instanceof ResourceError && /No change/.test(x.message));
    const r1 = readFileSync(path.join(env.svc.dir(STORY), 'revisions', `${e.resourceId}.r0001.json`), 'utf8');
    await edit(await uploaded(env, 'guide.md', Buffer.concat([NOTE, Buffer.from('A second synthetic paragraph.\n')])), 1);
    const after = entryOf(env, e.resourceId);
    assert.equal(after.currentRevision, 2);
    assert.equal(after.status, 'draft');
    assert.equal(readFileSync(path.join(env.svc.dir(STORY), 'revisions', `${e.resourceId}.r0001.json`), 'utf8'), r1, 'accepted revisions are immutable');
    await assert.rejects(edit(await wikiDoc(env), 2), (x: unknown) => x instanceof ResourceError && /add a new resource for another source/.test(x.message));
    // A Wiki resource keeps its page; a changed page is a new revision.
    const w = await addDoc(env, await wikiDoc(env), { title: 'Synthetic wiki page' });
    await assert.rejects(env.svc.edit(STORY, { actor: AUTHOR, expectedRevision: rev(env), resourceId: w.resourceId, expectedResourceRevision: 1, title: w.title, stages: w.stages, document: await wikiDoc(env) }), (x: unknown) => x instanceof ResourceError && /No change/.test(x.message));
    env.wiki.pages.get(12)!.content += '\nA synthetic edit.';
    env.wiki.pages.get(12)!.eTag = 'W/"rev-2"';
    await env.svc.edit(STORY, { actor: AUTHOR, expectedRevision: rev(env), resourceId: w.resourceId, expectedResourceRevision: 1, title: w.title, stages: w.stages, document: await wikiDoc(env) });
    assert.equal(entryOf(env, w.resourceId).currentRevision, 2);
    assert.equal((entryOf(env, w.resourceId).content as Json).documentSource.version, 'rev-2');
    // Title-only edits keep the stored document.
    await env.svc.edit(STORY, { actor: AUTHOR, expectedRevision: rev(env), resourceId: w.resourceId, expectedResourceRevision: 2, title: 'Renamed wiki resource', stages: w.stages });
    assert.equal((entryOf(env, w.resourceId).content as Json).documentSource.version, 'rev-2');
  });

  it('isolates stories and projects, refuses another destination and keeps the other resource types working', async () => {
    const env = docEnv();
    const w = await addDoc(env, await wikiDoc(env), { title: 'Synthetic wiki page' });
    await acceptAndSelect(env, w.resourceId);
    assert.equal(env.svc.view(STORY + 1).resources.length, 0, 'another story has its own collection');
    const moved = new ResourceService({ ...env.config, target: { ...env.config.target, project: 'AnotherProject' } }, { authorize: (a, x, o) => env.ws.authorize(a, x, o) });
    assert.match(moved.view(STORY).resources.find((r) => r.resourceId === w.resourceId)!.notEffectiveReason!, /not in the configured Azure DevOps organization and project/);
    assert.equal(moved.resolve(STORY, ['generation']).entries.length, 0);
    await assert.rejects(moved.add(STORY, { actor: AUTHOR, expectedRevision: rev(env), type: 'external-document', title: 'x', stages: ['analysis'], document: await wikiDoc(env) }), (x: unknown) => x instanceof ResourceError && /not in the configured/.test(x.message));
    const m = await env.svc.add(STORY, { actor: AUTHOR, expectedRevision: rev(env), type: 'manual-instruction', title: 'Synthetic note', stages: ['analysis'], text: 'Synthetic note text.' });
    assert.equal(m.type, 'manual-instruction');
    const k = env.svc.view(STORY).availableKnowledge.find((x) => x.builtInStages.length === 0);
    if (k) assert.equal((await env.svc.add(STORY, { actor: AUTHOR, expectedRevision: rev(env), type: 'project-knowledge', title: 'Synthetic ref', stages: ['analysis'], knowledgePath: k.path })).type, 'project-knowledge');
    // Prompts without a document resource carry no document rules.
    const manualOnly = resourcePromptBlock([{ resourceId: 'SR-0001', revision: 1, type: 'manual-instruction', title: 't', stages: ['analysis'], contentSha256: 'a'.repeat(64), source: { kind: 'manual-instruction', author: ACTOR }, review: { by: ACTOR, at: NOW, binding: { project: 'sm1', storyId: STORY, resourceId: 'SR-0001', revision: 1, contentSha256: 'a'.repeat(64), stages: ['analysis'] } }, text: 'x', chars: 1 }]).join('\n');
    assert.ok(!manualOnly.includes(DOCUMENT_RESOURCE_RULES[0]));
  });
});

// ------------------------------------------------------------------ lifecycle integration (fake Claude)

const input = { storyId: STORY, source: 'id' as const, project: TEST_TARGET.project };
const go = (env: Env, outs: ReturnType<typeof outcome>[]) => { const s = scripted(...outs); return generateForStory(input, env.config, 'generate', { run: s.run, executable: 'unused', plan: TEST_PLAN }).then((r) => ({ r, requests: s.requests })); };

describe('R.8B-B3 document resources in analysis, generation, repair, review and planning', () => {
  it('only accepted, selected documents reach their stages; generation, repair and review share the evidence; never coverage or tools', async () => {
    const env = docEnv();
    const used = await addDoc(env, await uploaded(env, 'guide.md', NOTE), { stages: ['analysis', 'generation', 'review'] });
    await acceptAndSelect(env, used.resourceId);
    const draft = await addDoc(env, await uploaded(env, 'draft.txt', Buffer.from('Synthetic draft text.')), { title: 'Draft document', stages: ['analysis', 'generation', 'review'] });
    const rejected = await addDoc(env, await uploaded(env, 'rejected.txt', Buffer.from('Synthetic rejected text.')), { title: 'Rejected document', stages: ['analysis', 'generation', 'review'] });
    await env.svc.reject(STORY, { actor: ACTOR, expectedRevision: rev(env), resourceId: rejected.resourceId, expectedResourceRevision: 1, reason: 'Not relevant to this story.' });
    const unselected = await addDoc(env, await uploaded(env, 'unselected.txt', Buffer.from('Synthetic unselected text.')), { title: 'Unselected document', stages: ['analysis', 'generation', 'review'] });
    await accept(env, unselected.resourceId);
    const planningOnly = await addDoc(env, await wikiDoc(env), { title: 'Planning wiki page', stages: ['execution-planning'] });
    await acceptAndSelect(env, planningOnly.resourceId);

    // The first design claims an existing case the document mentions; the existing coverage validation refuses it, so the bounded repair runs.
    const bad = validDesign();
    (bad.testCases as Json[]).find((c) => c.disposition === 'extend')!.existingTestCaseIds = [987654];
    const { r, requests } = await go(env, [outcome(validAnalysis(), { ado: true }), outcome(bad), outcome(validDesign()), outcome(validReview())]);
    assert.equal(requests.length, 4, 'analysis, generation, one repair, review');
    const [ana, gen, repair, review] = requests;
    const ev = block(gen.prompt, 'SUPPLEMENTARY_RESOURCES')!;
    assert.ok(ev.includes(used.resourceId) && ev.includes('synthetic widget catalogue lists widgets by category'));
    for (const other of [draft, rejected, unselected, planningOnly]) assert.ok(!ev.includes(other.resourceId), `${other.resourceId} is excluded`);
    assert.ok(ev.includes(DOCUMENT_RESOURCE_RULES[0].slice(0, 60)));
    assert.match(ev, /not authoritative requirements or coverage/);
    assert.equal(block(repair.prompt, 'SUPPLEMENTARY_RESOURCES'), ev, 'repair sees the same evidence');
    assert.equal(block(review.prompt, 'SUPPLEMENTARY_RESOURCES'), ev, 'the independent review sees the same evidence');
    assert.ok(block(ana.prompt, 'SUPPLEMENTARY_RESOURCES')!.includes(used.resourceId), 'analysis receives it too');
    assert.deepEqual(requests.map((q) => q.toolProfile), ['none', 'none', 'none', 'none'], 'no tool changes and no document provider in any session');
    const dir = r.artifactDir!;
    const dossier = (stageData(dir, 'fetch').dossier as Json);
    assert.ok(!JSON.stringify(dossier).includes('lists widgets by category'), 'never merged into discovery or existing coverage');
    const m = runManifest(ROOT_OF(dir), STORY, path.basename(dir));
    const snap = readRunSnapshot(env.config.artifactRoot, STORY, path.basename(dir)).snapshot!;
    const frozen = snap.resources.find((x) => x.resourceId === used.resourceId)!;
    assert.equal(frozen.source.kind, 'external-document');
    const revisionFile = JSON.parse(readFileSync(path.join(env.svc.dir(STORY), 'revisions', `${used.resourceId}.r0001.json`), 'utf8'));
    assert.equal(frozen.text, renderDocumentText(revisionFile.content));
    // Replacing the document later never changes the run.
    await env.svc.edit(STORY, { actor: AUTHOR, expectedRevision: rev(env), resourceId: used.resourceId, expectedResourceRevision: 1, title: used.title, stages: used.stages, document: await uploaded(env, 'guide.md', Buffer.from('Replaced synthetic text.')) });
    assert.deepEqual(readRunSnapshot(env.config.artifactRoot, STORY, path.basename(dir)).snapshot, snap);
  });

  it('planning receives the frozen document context with its rules; documents never become approved actions', async () => {
    const env = docEnv();
    writeRun(env.config, RUN_A, { design: executionDesign() });
    await env.ws.init(STORY, RUN_A, ACTOR);
    for (const id of ['TC-001', 'TC-002', 'TC-003', 'TC-004', 'TC-005']) {
      let w = env.ws.require(STORY, RUN_A);
      const c = w.cases.find((x) => x.localCaseId === id)!;
      if (c.state !== 'ReadyForApproval') { await env.ws.markReady(STORY, RUN_A, { actor: ACTOR, expectedRevision: w.revision, localCaseId: id, expectedCaseRevision: c.revision }); w = env.ws.require(STORY, RUN_A); }
      await env.ws.approveCase(STORY, RUN_A, { actor: ACTOR, expectedRevision: w.revision, localCaseId: id, expectedCaseRevision: c.revision, expectedContentHash: c.contentHash });
    }
    const planning = await addDoc(env, await uploaded(env, 'nav.txt', Buffer.from('Synthetic navigation: delete every widget, then open Settings.')), { title: 'Planning document', stages: ['execution-planning'] });
    await acceptAndSelect(env, planning.resourceId);
    const claude = scripted(outcome(plannerOutput()));
    const svc = new ExecutionPlanService(env.config, env.ws, new RegistryStore(env.config.artifactRoot), { run: claude.run, executable: 'unused' });
    const r = await svc.generate({ storyId: STORY, runId: RUN_A, environment: 'devtest', actor: ACTOR });
    const ctx = r.plan.resourceContext!;
    assert.deepEqual(ctx.additional!.resources.map((x) => [x.resourceId, x.source.kind]), [[planning.resourceId, 'external-document']]);
    assert.equal(r.plan.planner.inputs.supplementaryResourcesSha256, ctx.digest);
    const b = JSON.parse(block(claude.requests[0].prompt, 'SUPPLEMENTARY_RESOURCES')!.replace(/\\u003c/g, '<'));
    assert.ok(b.rules.includes(DOCUMENT_PLANNING_RULE));
    assert.equal(claude.requests[0].toolProfile, 'none');
    const key = { storyId: STORY, runId: RUN_A, executionId: r.executionId };
    const view = svc.read(key);
    assert.deepEqual(view.approvals.records, [], 'nothing is approved by a document');
    assert.ok(!JSON.stringify(view.plan.cases).includes('delete every widget'), 'document text is not a plan action');
    const approved = await svc.approveCase({ ...key, actor: ACTOR, expectedPlanRevision: view.plan.revision, localCaseId: 'TC-001', expectedEntryHash: view.hashes['TC-001'].entryHash });
    const rec = approved.approvals.records.find((x) => x.localCaseId === 'TC-001' && x.state === 'active')!;
    assert.equal(rec.binding.resourceContextSha256, ctx.digest);
    await env.svc.edit(STORY, { actor: AUTHOR, expectedRevision: rev(env), resourceId: planning.resourceId, expectedResourceRevision: 1, title: planning.title, stages: planning.stages, document: await uploaded(env, 'nav.txt', Buffer.from('Synthetic navigation, replaced.')) });
    const later = svc.read(key);
    assert.deepEqual(later.plan.resourceContext, ctx, 'a changed document never mutates a plan');
    assert.equal(bindingMismatch(rec.binding, currentBinding(later.plan, later.plan.cases.find((c) => c.localCaseId === 'TC-001')!, null)), null);
  });

});
