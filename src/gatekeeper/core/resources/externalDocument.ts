import { createHash } from 'node:crypto';
import { hashOf } from '../publish/store';
import { AdoApiError, type WikiModel, type WikiPageModel } from '../../../utils/ado/adoClient';
import type { AdoTarget } from '../../../utils/ado/testManagementConfig';
import { textProblems, withoutHashFields } from './checks';
import { DOCUMENT_LIMITS, ExternalDocumentContent, type DocumentFormat, type DocumentSource, type SnapshotEntry } from './schema';
import { DocumentReadError, markdownNotes, readDocument, SUPPORTED_EXTENSIONS } from './documents/readers';

/**
 * Milestone R.8B-B3: external documents as supplementary resources, in the existing resource architecture
 * (store, review, snapshots, plan context). One whole document or Wiki page is one resource. Sources:
 *   - a local upload (the file arrives in the request body; only its normalized text, sanitized display name
 *     and hash are kept; the original file is not stored);
 *   - one explicitly selected Azure DevOps Wiki page of the configured organization and project, read through
 *     the existing AdoClient (read-only; never child pages, links, attachments or mentioned items).
 * SharePoint and OneDrive are not implemented: no approved Microsoft authentication exists (see the R.8B-B3 doc).
 * A user-entered URL is only ever parsed as an identifier; nothing here fetches a URL.
 */

export type DocumentErrorCode =
  | 'invalid-reference' | 'unsupported' | 'invalid' | 'encrypted' | 'unreadable' | 'limit' | 'timeout' | 'data'
  | 'changed' | 'not-found' | 'outside-project' | 'denied' | 'rate-limited' | 'provider' | 'unavailable';

export class DocumentSourceError extends Error {
  constructor(readonly code: DocumentErrorCode, message: string) { super(message); this.name = 'DocumentSourceError'; }
}

export const DOCUMENT_ERROR_STATUS: Record<DocumentErrorCode, number> = {
  'invalid-reference': 400, unsupported: 422, invalid: 422, encrypted: 422, unreadable: 422, limit: 422, data: 422, 'outside-project': 422,
  changed: 409, 'not-found': 404, denied: 502, provider: 502, 'rate-limited': 503, unavailable: 503, timeout: 504,
};

/** Shown with every external document resource and at the top of its frozen text. */
export const DOCUMENT_ATTRIBUTION = 'Imported from an external document as supplementary context. Not verified as authoritative requirements or as coverage of this story.';

export type DocumentSourceKind = 'upload' | 'ado-wiki' | 'sharepoint' | 'onedrive';
export interface DocumentSourceAvailability { source: DocumentSourceKind; label: string; available: boolean; reason: string | null }

const FORMAT_LABEL: Record<DocumentFormat, string> = { txt: 'TXT', markdown: 'Markdown', pdf: 'PDF', docx: 'DOCX', xlsx: 'XLSX', json: 'JSON', zip: 'ZIP' };

/** A display name from a client-supplied filename: the last path segment only, single line, bounded. Never a path. */
export function safeDisplayName(raw: string): string {
  const base = String(raw).split(/[\\/]/).pop() ?? '';
  const name = base.normalize('NFC').replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim();
  if (!name || /^\.+$/.test(name)) throw new DocumentSourceError('invalid-reference', `The file needs a name ending in ${SUPPORTED_EXTENSIONS.join(', ')}.`);
  if (name.length > DOCUMENT_LIMITS.maxNameChars) throw new DocumentSourceError('invalid-reference', `The file name has ${name.length} characters; at most ${DOCUMENT_LIMITS.maxNameChars} are allowed.`);
  return name;
}

// ---------------------------------------------------------------- rendering (format 1; frozen)

function sourceLine(s: DocumentSource): string {
  if (s.kind === 'upload') return `uploaded file "${s.fileName}" (${s.bytes} bytes, SHA-256 ${s.fileSha256}), imported ${s.importedAt}`;
  return `Azure DevOps Wiki "${s.wikiName}" page ${s.pagePath} (page ${s.pageId}${s.version ? `, version ${s.version}` : ''}) in ${s.organization}/${s.project}, retrieved ${s.retrievedAt}`;
}

/** The exact text sessions receive: attribution, provenance, reading notes, then the whole document. */
export function renderDocumentText(c: Pick<ExternalDocumentContent, 'document' | 'source' | 'text' | 'notes'>, large = false): string {
  const lines = [
    DOCUMENT_ATTRIBUTION,
    `Source: ${sourceLine(c.source)}.`,
    `Format: ${FORMAT_LABEL[c.document.format]} (reader ${c.document.reader}). ${large ? 'This is a large document, kept whole and unaltered but split into numbered chunks; a prompt receives its outline and only the chunks that are listed as included.' : 'The whole document is included; nothing was selected, summarized or truncated.'}`,
  ];
  if (c.notes.length) lines.push(`Reading notes: ${c.notes.join(' ')}`);
  return `${lines.join('\n')}\n\n${c.text}`;
}

const stableSource = (s: DocumentSource): Record<string, unknown> => {
  if (s.kind === 'upload') { const { importedAt: _t, ...rest } = s; return rest; }
  const { retrievedAt: _t, ...rest } = s;
  return rest;
};
/** Identity of the reviewed content, excluding the import or retrieval time (preview and save must match). */
export const documentContentKey = (c: Pick<ExternalDocumentContent, 'document' | 'source' | 'text' | 'notes'>): string =>
  hashOf({ document: c.document, source: stableSource(c.source), text: c.text, notes: c.notes });

/**
 * The content checks over free text only (name, page path, document text). Labels only, never the value. Owner decision
 * (2026-12-14): e-mail addresses are allowed in document text (test data such as FHIR bundles carries them), and in uploaded
 * JSON and ZIP documents hash values of hash-named fields are not treated as secrets (checks.ts).
 */
export function documentContentProblems(c: Pick<ExternalDocumentContent, 'document' | 'source' | 'text'>, storyId: number, allowTicketValues: boolean): string[] {
  const names = [c.document.name, ...(c.source.kind === 'ado-wiki' ? [c.source.wikiName, c.source.pagePath] : [c.source.fileName])];
  const body = c.document.format === 'json' || c.document.format === 'zip' ? withoutHashFields(c.text) : c.text;
  return [...new Set([...names.flatMap((f) => textProblems(f, storyId, allowTicketValues)), ...textProblems(body, storyId, allowTicketValues, { allowEmail: true })])];
}

/** A Wiki page must belong to the configured organization and project (an upload has no remote identity). */
export function documentIdentityProblem(s: DocumentSource, target: AdoTarget): string | null {
  if (s.kind !== 'ado-wiki') return null;
  if (s.organization.toLowerCase() !== target.organization.toLowerCase() || s.project.toLowerCase() !== target.project.toLowerCase()) {
    return 'The Wiki page is not in the configured Azure DevOps organization and project; it is not used.';
  }
  return null;
}

export const documentSnapshotSource = (c: ExternalDocumentContent): SnapshotEntry['source'] =>
  ({ kind: 'external-document', format: c.document.format, name: c.document.name, reader: c.document.reader, source: c.source });

// ---------------------------------------------------------------- preview (shared by both sources)

export interface DocumentProblem { kind: 'data' | 'limit'; message: string }
export interface DocumentPreview {
  storable: boolean;
  problems: DocumentProblem[];
  document: ExternalDocumentContent['document'];
  source: DocumentSource;
  notes: string[];
  /** The exact rendered text that would be stored (null when withheld because of a content-check problem). */
  text: string | null;
  chars: number;
  /** documentContentKey of the previewed content: saving must match it. */
  previewSha256: string | null;
  content: ExternalDocumentContent | null;
}

/** `allowLarge`: library and run-only documents may exceed one prompt (they are chunked later); the V1 per-story store may not. */
interface PreviewOpts { storyId: number; allowTicketValues: boolean; allowLarge?: boolean }

function buildPreview(document: ExternalDocumentContent['document'], source: DocumentSource, text: string, notes: string[], opts: PreviewOpts): DocumentPreview {
  const candidate = { document, source, text, notes };
  const problems: DocumentProblem[] = [];
  const data = documentContentProblems(candidate, opts.storyId, opts.allowTicketValues);
  if (data.length) problems.push({ kind: 'data', message: `The document contains ${data.join(', ')}. It is withheld and cannot be stored; this check is heuristic and does not establish that a document is safe or authorized for AI processing.` });
  const rendered = renderDocumentText(candidate);
  if (opts.allowLarge) {
    if (text.length > DOCUMENT_LIMITS.maxChunkedChars) problems.push({ kind: 'limit', message: `The whole document is ${text.length} characters after reading; at most ${DOCUMENT_LIMITS.maxChunkedChars} are supported. Documents are never truncated, split into separate resources or summarized; it was not stored.` });
  } else if (rendered.length > DOCUMENT_LIMITS.maxResourceChars) problems.push({ kind: 'limit', message: `The whole document is ${text.length} characters after reading (${rendered.length} with its provenance); at most ${DOCUMENT_LIMITS.maxResourceChars} are supported per resource. Documents are never truncated, split or summarized.` });
  const storable = problems.length === 0;
  const content = storable ? ExternalDocumentContent.parse({ type: 'external-document', format: 1, document, source, text, notes, complete: true }) : null;
  return { storable, problems, document, source, notes, text: data.length ? null : rendered, chars: rendered.length, previewSha256: storable ? documentContentKey(candidate) : null, content };
}

const READ_CODES: Record<DocumentReadError['code'], DocumentErrorCode> = { unsupported: 'unsupported', invalid: 'invalid', encrypted: 'encrypted', unreadable: 'unreadable', limit: 'limit', timeout: 'timeout' };

/** Notes are short metadata; a long list (for example many empty PDF pages) is shortened, the document text never is. */
const boundNotes = (notes: string[]): string[] => notes.slice(0, 20).map((n) => (n.length > 300 ? `${n.slice(0, 296)} …` : n));

// ---------------------------------------------------------------- local upload

/** Reads an uploaded file (bytes from the request body; never a path) and builds its preview. Nothing is stored. */
export async function previewUpload(rawName: string, bytes: Buffer, opts: PreviewOpts & { now?: () => Date }): Promise<DocumentPreview> {
  if (bytes.length > DOCUMENT_LIMITS.maxUploadBytes) throw new DocumentSourceError('limit', `The file has ${bytes.length} bytes; at most ${DOCUMENT_LIMITS.maxUploadBytes} bytes can be uploaded.`);
  const name = safeDisplayName(rawName);
  let reading;
  try { reading = await readDocument(bytes, name); } catch (error) {
    if (error instanceof DocumentReadError) throw new DocumentSourceError(READ_CODES[error.code], error.message);
    throw error;
  }
  const source: DocumentSource = { kind: 'upload', fileName: name, fileSha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length, importedAt: (opts.now?.() ?? new Date()).toISOString() };
  return buildPreview({ format: reading.format, name, reader: reading.reader }, source, reading.text, boundNotes(reading.notes), opts);
}

/** Saving an upload: the re-sent file must read to exactly the previewed content (same file, same text). */
export async function uploadForSave(rawName: string, bytes: Buffer, expectedPreviewSha256: string, opts: PreviewOpts & { now?: () => Date }): Promise<ExternalDocumentContent> {
  return storableOrThrow(await previewUpload(rawName, bytes, opts), expectedPreviewSha256, 'The file differs from the one you previewed. Nothing was stored; preview it again.');
}

function storableOrThrow(p: DocumentPreview, expected: string, changed: string): ExternalDocumentContent {
  if (!p.storable || !p.content) throw new DocumentSourceError(p.problems.some((x) => x.kind === 'data') ? 'data' : 'limit', `The document cannot be stored: ${p.problems.map((x) => x.message).join(' ')}`);
  if (p.previewSha256 !== expected) throw new DocumentSourceError('changed', changed);
  return p.content;
}

// ---------------------------------------------------------------- Azure DevOps Wiki

export interface WikiReference { wiki: string; page: { id: number } | { path: string } }
const WIKI_ID = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,99}$/;
const URL_HELP = 'https://dev.azure.com/<organization>/<project>/_wiki/wikis/<wiki>/<page ID>/…';

/**
 * A typed Wiki page reference (wiki name or ID, plus a page ID or path), or a pasted Wiki page link of the
 * configured organization and project, which is parsed as an identifier only and never fetched.
 */
export function parseWikiReference(raw: { wiki?: string; pageId?: number | string; path?: string; url?: string }, target: AdoTarget): WikiReference {
  if (raw.url !== undefined) {
    if (raw.wiki !== undefined || raw.pageId !== undefined || raw.path !== undefined) throw new DocumentSourceError('invalid-reference', 'Give either a Wiki page link or the wiki and page, not both.');
    let u: URL;
    try { u = new URL(raw.url.trim()); } catch { throw new DocumentSourceError('invalid-reference', `Not a Wiki page link. Accepted form: ${URL_HELP}`); }
    if (u.protocol !== 'https:' || u.hostname.toLowerCase() !== 'dev.azure.com' || u.port || u.username || u.password) {
      throw new DocumentSourceError('invalid-reference', `Only Azure DevOps Wiki page links on https://dev.azure.com are accepted (${URL_HELP}). The link is used as an identifier only and is never fetched.`);
    }
    let seg: string[];
    try { seg = u.pathname.split('/').filter(Boolean).map((s) => decodeURIComponent(s)); } catch { throw new DocumentSourceError('invalid-reference', 'The Wiki page link is malformed.'); }
    if (seg.length < 5 || seg[2] !== '_wiki' || seg[3] !== 'wikis') throw new DocumentSourceError('invalid-reference', `Not a Wiki page link. Accepted form: ${URL_HELP}`);
    if (seg[0].toLowerCase() !== target.organization.toLowerCase() || seg[1].toLowerCase() !== target.project.toLowerCase()) {
      throw new DocumentSourceError('outside-project', 'The Wiki page link names another Azure DevOps organization or project. Only Wikis of the configured project can be used; nothing was fetched.');
    }
    const pagePath = u.searchParams.get('pagePath');
    if (seg[5] && /^\d{1,9}$/.test(seg[5])) return parseWikiReference({ wiki: seg[4], pageId: seg[5] }, target);
    if (pagePath) return parseWikiReference({ wiki: seg[4], path: pagePath }, target);
    throw new DocumentSourceError('invalid-reference', `The link does not identify one Wiki page. Accepted form: ${URL_HELP}`);
  }
  const wiki = (raw.wiki ?? '').trim();
  if (!WIKI_ID.test(wiki)) throw new DocumentSourceError('invalid-reference', 'Enter the wiki name or ID (letters, digits, spaces, dots, hyphens or underscores).');
  const hasId = raw.pageId !== undefined && String(raw.pageId).trim() !== '';
  const hasPath = raw.path !== undefined && raw.path.trim() !== '';
  if (hasId === hasPath) throw new DocumentSourceError('invalid-reference', 'Enter either the page ID or the page path.');
  if (hasId) {
    const s = String(raw.pageId).trim();
    if (!/^\d{1,9}$/.test(s) || Number(s) <= 0) throw new DocumentSourceError('invalid-reference', 'The page ID must be a positive number.');
    return { wiki, page: { id: Number(s) } };
  }
  const p = raw.path!.trim();
  if (!p.startsWith('/') || p.length > 1000 || /[\u0000-\u001f\u007f\\]/.test(p)) throw new DocumentSourceError('invalid-reference', 'The page path must start with "/" (for example /Guides/Setup).');
  return { wiki, page: { path: p } };
}

export interface WikiClient {
  getWiki(wikiIdentifier: string): Promise<WikiModel>;
  getWikiPage(wikiIdentifier: string, page: { id: number } | { path: string }, maxResponseBytes: number): Promise<{ page: WikiPageModel; eTag: string | null }>;
}
export interface WikiProviderDeps { client: WikiClient; configured: { organization: string; project: string }; target: AdoTarget; now?: () => Date }

async function guardedWiki<T>(fn: () => Promise<T>): Promise<T> {
  try { return await fn(); } catch (error) {
    if (error instanceof DocumentSourceError) throw error;
    if (error instanceof AdoApiError) {
      const k = error.kind;
      if (k === 'auth') throw new DocumentSourceError('denied', 'Azure DevOps refused the Wiki request (authentication or permission). The configured PAT needs read access to the Wiki (Wiki: Read); nothing was retrieved.');
      if (k === 'not-found') throw new DocumentSourceError('not-found', 'Azure DevOps reported that the wiki or page was not found in the configured project.');
      if (k === 'rate-limited') throw new DocumentSourceError('rate-limited', 'Azure DevOps is rate limiting requests. Nothing was retrieved; try again later.');
      if (k === 'timeout') throw new DocumentSourceError('timeout', 'Azure DevOps did not respond in time. Nothing was retrieved.');
      if (k === 'invalid-response' && /exceeds \d+ bytes/.test(error.message)) throw new DocumentSourceError('limit', `The Wiki page response is larger than ${DOCUMENT_LIMITS.maxProviderBytes} bytes; it was not retrieved.`);
      if (k === 'invalid-response' || k === 'pagination') throw new DocumentSourceError('provider', 'Azure DevOps returned an unexpected response. Nothing was retrieved.');
      throw new DocumentSourceError('provider', 'The Azure DevOps request failed. Nothing was retrieved.');
    }
    throw error;
  }
}

export class WikiProvider {
  private readonly now: () => Date;
  constructor(private readonly deps: WikiProviderDeps) { this.now = deps.now ?? (() => new Date()); }

  private destination(): AdoTarget {
    const c = this.deps.configured;
    const t = this.deps.target;
    if (c.organization.toLowerCase() !== t.organization.toLowerCase() || c.project.toLowerCase() !== t.project.toLowerCase()) {
      throw new DocumentSourceError('outside-project', 'The configured Azure DevOps destination is ambiguous (the Workspace and framework settings differ). Nothing was retrieved.');
    }
    return t;
  }

  /** Retrieves one page (and its wiki's identity) and builds the preview. Nothing is stored or followed. */
  async retrieve(ref: WikiReference, opts: PreviewOpts): Promise<DocumentPreview> {
    const t = this.destination();
    const wiki = await guardedWiki(() => this.deps.client.getWiki(ref.wiki));
    const { page, eTag } = await guardedWiki(() => this.deps.client.getWikiPage(wiki.id, ref.page, DOCUMENT_LIMITS.maxProviderBytes));
    if (page.id === undefined) throw new DocumentSourceError('provider', 'Azure DevOps did not return the page ID. Nothing was retrieved.');
    const raw = (page.content ?? '').replace(/\r\n?/g, '\n');
    if (!raw.trim()) throw new DocumentSourceError('unreadable', 'The Wiki page has no content.');
    if (/[\u0000-\u0008\u000b\u000e-\u001f\u007f]/.test(raw)) throw new DocumentSourceError('invalid', 'The Wiki page content contains binary control characters.');
    const notes = [...markdownNotes(raw), 'Child pages, linked pages, attachments and mentioned work items were not retrieved.'];
    if (page.isParentPage) notes.push('This page has child pages; they are not included.');
    const name = page.path === '/' ? wiki.name : page.path.split('/').filter(Boolean).pop() ?? wiki.name;
    const one = (s: string, max: number) => s.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, max);
    const source: DocumentSource = {
      kind: 'ado-wiki', provider: 'azure-devops', organization: t.organization, project: t.project,
      wikiId: one(wiki.id, 100), wikiName: one(wiki.name, 200), pageId: page.id, pagePath: one(page.path, 2000),
      version: eTag ? one(eTag.replace(/^W\//, '').replace(/"/g, ''), 200) || null : null, retrievedAt: this.now().toISOString(),
    };
    return buildPreview({ format: 'markdown', name: one(name, DOCUMENT_LIMITS.maxNameChars) || 'Wiki page', reader: 'ado-wiki-markdown-1' }, source, raw, boundNotes(notes), opts);
  }

  async retrieveForSave(ref: WikiReference, expectedPreviewSha256: string, opts: PreviewOpts): Promise<ExternalDocumentContent> {
    return storableOrThrow(await this.retrieve(ref, opts), expectedPreviewSha256, 'The Wiki page changed in Azure DevOps since your preview. Nothing was stored; retrieve it again and review the new content.');
  }
}

/** What the Workspace can offer. A provider without an approved, configured mechanism is never shown as available. */
export function documentSourceAvailability(adoConfigured: boolean): DocumentSourceAvailability[] {
  const ms = 'Not available: Gatekeeper has no approved Microsoft authentication for document access (Microsoft Graph app registration, tenant and read permissions need owner approval; see R8B_B3_IMPLEMENTATION.md).';
  return [
    { source: 'upload', label: 'Local file upload', available: true, reason: null },
    { source: 'ado-wiki', label: 'Azure DevOps Wiki', available: adoConfigured, reason: adoConfigured ? null : 'Not available: Azure DevOps is not configured for the Workspace (ADO settings and PAT).' },
    { source: 'sharepoint', label: 'SharePoint', available: false, reason: ms },
    { source: 'onedrive', label: 'OneDrive', available: false, reason: ms },
  ];
}
