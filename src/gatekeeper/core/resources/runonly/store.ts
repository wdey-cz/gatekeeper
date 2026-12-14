import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { z } from 'zod';
import type { GatekeeperConfig } from '../../config';
import { appendAudit, assertStoryId, hashOf, readJsonIfExists, withLock, within, writeJsonAtomic, writeJsonExclusive } from '../../publish/store';
import { documentContentKey, documentContentProblems } from '../externalDocument';
import { ExternalDocumentContent as ExternalDocumentSchema, type AdoSuiteContent, type DocumentFormat, type ExternalDocumentContent } from '../schema';
import { readLibraryUpload, sha256Bytes, storeOriginal } from '../library/documents';
import { validateKey, validateLinkUrl } from '../library/links';
import { LIBRARY_LIMITS } from '../library/schema';
import { checkInstruction, checkSuiteContent, LibraryError } from '../library/store';

/**
 * Run-only resources: story-level reference material for the runs of ONE story (GateKeeper V2).
 *
 * Lifecycle (Stage 3 completion; this replaces the earlier memory-only, two-hour model):
 * - Durable. Everything lives under `<artifactRoot>/<story>/run-only-resources/`, separate from the permanent project
 *   library (`project_knowledge/`) and from the V1 per-story store (`resources/`). It survives restarts.
 * - Never consumed. A run only READS accepted entries and freezes its own immutable copy in its run snapshot. The entry
 *   stays available to every later run of the story until a person retires or deletes it. A failed, cancelled or
 *   successful run never changes it.
 * - Review: any authenticated Workspace user can submit, accept, reject, retire or delete, including their own entries
 *   (owner decision, same as the library). Nothing is accepted automatically. Any edit is a new revision and needs a new
 *   review. Only Accepted entries whose stored content still matches the reviewed hash are effective.
 * - Layout: `collection.json` (current state, atomic writes), `revisions/<id>.r<NNNN>.json` (write-once content),
 *   `originals/<sha256>.<format>` (the uploaded file exactly as received) and `audit.jsonl` (hash chain, no content).
 * - Errors are `LibraryError`s so the existing mapping applies. Nothing here logs or echoes content.
 */

export const RUN_ONLY_FOLDER = 'run-only-resources';
export const RUN_ONLY_SCHEMA_VERSION = '1.0';
export const RUN_ONLY_LIMITS = { perStory: 50 } as const;
/**
 * Owner decision (2026-12-12): Wiki pages and manual instructions of a story may contain legitimate numeric test identifiers
 * (six or more digits), so the record-identifier rule of SM1_ALLOW_TICKET_VALUES does not apply to them here. Every other
 * content check (credentials, secrets, e-mail addresses, SSN-like and phone numbers) still does. Suites and documents are unchanged.
 */
export const RUN_ONLY_NUMERIC_IDS_ALLOWED = true;
export const RUN_ONLY_NOTICE =
  'Run-only resources belong to this story. They are saved on this computer, survive a restart and stay available to every later run of the story until you retire or delete them. Each run keeps its own frozen copy. Only accepted resources are given to the AI.';

export type RunOnlyType = 'link' | 'instruction' | 'document' | 'ado-suite' | 'wiki';
export type RunOnlyStatus = 'pending' | 'accepted' | 'rejected' | 'retired' | 'deleted';

export type RunOnlyContent =
  | { type: 'link'; key: string; url: string }
  | { type: 'instruction'; body: string }
  | { type: 'document'; fileName: string; format: DocumentFormat; fileSha256: string; bytes: number; content: ExternalDocumentContent }
  | { type: 'ado-suite'; content: AdoSuiteContent; contentKey: string; url: string | null }
  /** One Azure DevOps Wiki page of the configured organization and project, retrieved read-only and stored whole. */
  | { type: 'wiki'; content: ExternalDocumentContent; contentKey: string; url: string | null };

export type RunOnlyInput =
  | { type: 'link'; key: string; url: string }
  | { type: 'instruction'; title: string; body: string }
  | { type: 'document'; name: string; bytes: Buffer; expectedPreviewSha256: string }
  | { type: 'ado-suite'; content: AdoSuiteContent; title?: string; url?: string | null }
  | { type: 'wiki'; content: ExternalDocumentContent; title?: string; url?: string | null };

const Sha = z.string().regex(/^[0-9a-f]{64}$/);
const Time = z.string().min(1).max(40);
const Actor = z.string().min(1).max(100);
const RevisionRef = z.object({ revision: z.number().int().positive(), contentSha256: Sha, submittedBy: Actor, submittedAt: Time }).strict();
const EntrySchema = z.object({
  id: z.string().regex(/^TMP-\d{4}$/),
  type: z.enum(['link', 'instruction', 'document', 'ado-suite', 'wiki']),
  name: z.string().min(1).max(400),
  status: z.enum(['pending', 'accepted', 'rejected', 'retired', 'deleted']),
  revision: z.number().int().positive(),
  contentSha256: Sha,
  submittedBy: Actor,
  submittedAt: Time,
  reviewedBy: Actor.nullable(),
  reviewedAt: Time.nullable(),
  /** Original file hash of the current revision for documents (the files stay in `originals/`). */
  fileSha256: Sha.nullable(),
  revisions: z.array(RevisionRef).max(500),
}).strict();
const Collection = z.object({
  schemaVersion: z.literal(RUN_ONLY_SCHEMA_VERSION),
  project: z.string().min(1).max(40),
  storyId: z.number().int().positive(),
  revision: z.number().int().nonnegative(),
  next: z.number().int().positive(),
  updatedAt: Time,
  entries: z.array(EntrySchema).max(1000),
}).strict();
const RevisionFile = z.object({ schemaVersion: z.literal(RUN_ONLY_SCHEMA_VERSION), id: z.string(), revision: z.number().int().positive(), type: EntrySchema.shape.type, name: z.string(), content: z.unknown() }).strict();
export type RunOnlyCollection = z.infer<typeof Collection>;
type Entry = z.infer<typeof EntrySchema>;

export interface RunOnlyDeps { now?: () => Date }

const ACTOR = /^[\w .@'-]{1,100}$/;
const ID = /^TMP-\d{4}$/;
const ORIGINAL = /^[0-9a-f]{64}\.[a-z0-9]{2,8}$/;

export type RunOnlyIntegrity = 'ok' | 'changed' | 'missing';

export interface RunOnlyView {
  id: string; name: string; type: RunOnlyType; revision: number;
  submittedBy: string; submittedAt: string; status: RunOnlyStatus; reviewedBy: string | null; reviewedAt: string | null;
  integrity: RunOnlyIntegrity;
  /** What the reviewer reads: the text, link or suite summary. The original file stays on disk and is never returned. */
  detail: Record<string, unknown>;
  warnings: string[];
}

export interface EffectiveRunOnly {
  id: string; revision: number; name: string; type: RunOnlyType; contentSha256: string;
  submittedBy: string; submittedAt: string; reviewedBy: string; reviewedAt: string; content: RunOnlyContent;
}

/** Paths of one story's store. Exported so the read-only inspector uses the same layout. */
export function runOnlyDir(config: GatekeeperConfig, storyId: number): string {
  assertStoryId(storyId);
  return within(config.artifactRoot, String(storyId), RUN_ONLY_FOLDER);
}
export const revisionFileName = (id: string, revision: number): string => `${id}.r${String(revision).padStart(4, '0')}.json`;
export const originalFileName = (fileSha256: string, format: string): string => `${fileSha256}.${format}`;
export const contentHashOf = (type: string, name: string, content: unknown): string => hashOf({ type, name, content });
export const parseRunOnlyCollection = (raw: unknown): RunOnlyCollection => Collection.parse(raw);
export const parseRunOnlyRevision = (raw: unknown) => RevisionFile.parse(raw);

interface Prepared { name: string; content: RunOnlyContent; warnings: string[]; original?: { bytes: Buffer; sha: string; format: string } }

/**
 * A Wiki page retrieved by the trusted backend (never content from a request body): it must be an Azure DevOps Wiki
 * source, pass the content checks, and carry a usable one-line title. The content key is the preview hash the reviewer saw.
 */
function checkWikiContent(input: { content: ExternalDocumentContent; title?: string; url?: string | null }, allow: boolean): { name: string; content: RunOnlyContent } {
  const parsed = ExternalDocumentSchema.safeParse(input.content);
  if (!parsed.success || parsed.data.source.kind !== 'ado-wiki') throw new LibraryError('invalid-input', 'The Wiki page content does not match the document schema.');
  const content = parsed.data;
  const problems = documentContentProblems(content, 0, allow);
  if (problems.length) throw new LibraryError('invalid-input', `The Wiki page cannot be stored: it contains ${problems.join(', ')}.`);
  const name = (input.title ?? content.document.name).trim();
  if (!name || name.length > LIBRARY_LIMITS.maxTitleChars || /[\u0000-\u001f\u007f]/.test(name)) throw new LibraryError('invalid-input', `The title must be one line of at most ${LIBRARY_LIMITS.maxTitleChars} characters.`);
  return { name, content: { type: 'wiki', content, contentKey: documentContentKey(content), url: input.url ?? null } };
}

export class RunOnlyResourceStore {
  private readonly now: () => Date;

  constructor(private readonly config: GatekeeperConfig, deps: RunOnlyDeps = {}) {
    this.now = deps.now ?? (() => new Date());
  }

  private actorName(actor: string): void { if (!ACTOR.test(actor)) throw new LibraryError('invalid-input', 'The actor name is not valid.'); }
  private dir(storyId: number): string { return runOnlyDir(this.config, storyId); }
  private file(storyId: number, ...parts: string[]): string { return within(this.dir(storyId), ...parts); }

  private readCollection(storyId: number): RunOnlyCollection | null {
    let c: RunOnlyCollection;
    try {
      const raw = readJsonIfExists(this.file(storyId, 'collection.json'));
      if (raw === null) return null;
      c = Collection.parse(raw);
    } catch { throw new LibraryError('invalid-state', 'The story\'s run-only resource record is damaged and was not used. Nothing was changed.'); }
    if (c.project !== this.config.project.id || c.storyId !== storyId) throw new LibraryError('invalid-state', 'The run-only resource record belongs to another project or story and was not used.');
    return c;
  }

  /** Reads and verifies one revision: file present, shape valid, hash equal to the reviewed hash. */
  private revisionContent(storyId: number, e: Entry, revision = e.revision): { content: RunOnlyContent | null; integrity: RunOnlyIntegrity } {
    const ref = e.revisions.find((r) => r.revision === revision);
    const f = this.file(storyId, 'revisions', revisionFileName(e.id, revision));
    if (!ref || !existsSync(f)) return { content: null, integrity: 'missing' };
    try {
      const r = RevisionFile.parse(JSON.parse(readFileSync(f, 'utf8')));
      if (r.id !== e.id || r.revision !== revision || r.type !== e.type || contentHashOf(r.type, r.name, r.content) !== ref.contentSha256) return { content: null, integrity: 'changed' };
      const content = r.content as RunOnlyContent;
      if (content.type === 'document') {
        const name = originalFileName(content.fileSha256, content.format);
        if (!ORIGINAL.test(name)) return { content: null, integrity: 'changed' };
        const o = this.file(storyId, 'originals', name);
        if (!existsSync(o)) return { content: null, integrity: 'missing' };
        if (sha256Bytes(readFileSync(o)) !== content.fileSha256) return { content: null, integrity: 'changed' };
      }
      return { content, integrity: 'ok' };
    } catch { return { content: null, integrity: 'changed' }; }
  }

  private async prepare(input: RunOnlyInput): Promise<Prepared> {
    const allow = this.config.generation.allowTicketValues;
    if (input.type === 'link') {
      const k = validateKey(input.key);
      if (k) throw new LibraryError('invalid-input', k);
      const u = validateLinkUrl(input.url);
      if (!u.ok) throw new LibraryError('invalid-input', u.reason);
      return { name: input.key, content: { type: 'link', key: input.key, url: u.url }, warnings: [] };
    }
    if (input.type === 'instruction') {
      const r = checkInstruction(input.title, input.body, RUN_ONLY_NUMERIC_IDS_ALLOWED);
      return { name: r.content.title, content: { type: 'instruction', body: r.content.body }, warnings: r.warnings };
    }
    if (input.type === 'document') {
      if (input.bytes.length > LIBRARY_LIMITS.maxDocumentBytes) throw new LibraryError('limit', `The file has ${input.bytes.length} bytes; at most ${LIBRARY_LIMITS.maxDocumentBytes} bytes are allowed.`);
      const r = await readLibraryUpload(input.name, input.bytes, input.expectedPreviewSha256, { allowTicketValues: allow, now: this.now });
      return {
        name: r.fileName,
        content: { type: 'document', fileName: r.fileName, format: r.format, fileSha256: r.fileSha256, bytes: r.bytes, content: r.content },
        warnings: [],
        original: { bytes: input.bytes, sha: r.fileSha256, format: r.format },
      };
    }
    if (input.type === 'wiki') return { ...checkWikiContent(input, RUN_ONLY_NUMERIC_IDS_ALLOWED), warnings: [] };
    const r = checkSuiteContent({ title: input.title, content: input.content, url: input.url ?? null }, input.content.source.suiteName || `Suite ${input.content.source.suiteId}`, allow);
    return { name: r.title, content: { type: 'ado-suite', content: r.content, contentKey: r.contentKey, url: r.url }, warnings: [] };
  }

  private blank(storyId: number, at: string): RunOnlyCollection {
    return { schemaVersion: RUN_ONLY_SCHEMA_VERSION, project: this.config.project.id, storyId, revision: 0, next: 1, updatedAt: at, entries: [] };
  }

  /**
   * One mutation under the story's lock: read the record, apply, commit atomically, audit. The record is read fresh inside
   * the lock, so concurrent mutations queue rather than overwrite each other.
   */
  private async mutate<T>(storyId: number, actor: string, action: string, fn: (c: RunOnlyCollection, at: string) => { result: T; details: Record<string, unknown> }): Promise<T> {
    this.actorName(actor);
    const dir = this.dir(storyId);
    mkdirSync(dir, { recursive: true });
    return withLock(dir, async () => {
      const at = this.now().toISOString();
      const c = this.readCollection(storyId) ?? this.blank(storyId, at);
      const { result, details } = fn(c, at);
      c.revision += 1;
      c.updatedAt = at;
      writeJsonAtomic(this.file(storyId, 'collection.json'), Collection.parse(c));
      appendAudit(this.file(storyId, 'audit.jsonl'), { at, actor, action, workspaceRevision: c.revision, details });
      return result;
    });
  }

  private commitRevision(storyId: number, id: string, revision: number, type: RunOnlyType, name: string, p: Prepared): void {
    mkdirSync(this.file(storyId, 'revisions'), { recursive: true });
    if (p.original) {
      const fname = originalFileName(p.original.sha, p.original.format);
      if (!ORIGINAL.test(fname)) throw new LibraryError('invalid-input', 'The document format is not valid.');
      if (!existsSync(this.file(storyId, 'originals', fname))) storeOriginal(this.file(storyId, 'originals'), fname, p.original.bytes);
    }
    writeJsonExclusive(this.file(storyId, 'revisions', revisionFileName(id, revision)), { schemaVersion: RUN_ONLY_SCHEMA_VERSION, id, revision, type, name, content: p.content });
  }

  private duplicate(c: RunOnlyCollection, storyId: number, content: RunOnlyContent, exceptId?: string): void {
    for (const e of c.entries) {
      if (e.id === exceptId || e.status === 'deleted' || e.status === 'retired') continue;
      const k = this.revisionContent(storyId, e).content;
      if (!k) continue;
      if (k.type === 'link' && content.type === 'link' && (k.key === content.key || k.url === content.url)) throw new LibraryError('duplicate', 'This link is already attached to this story.');
      if (k.type === 'document' && content.type === 'document' && k.fileSha256 === content.fileSha256) throw new LibraryError('duplicate', 'This file is already attached to this story.');
      if (k.type === 'wiki' && content.type === 'wiki' && k.content.source.kind === 'ado-wiki' && content.content.source.kind === 'ado-wiki' && k.content.source.wikiId === content.content.source.wikiId && k.content.source.pageId === content.content.source.pageId) throw new LibraryError('duplicate', 'This Wiki page is already attached to this story. Refresh the existing resource instead.');
    }
  }

  /**
   * `available` (owner decision 2026-12-12, V2 Generate & Plan): the resource is usable as soon as it is added, without a separate
   * review step. It is recorded as accepted by the person who added it at the time of adding, and the audit entry says so
   * (`availableOnAdd: true`). Provenance, hashes and integrity checks are unchanged. Without it the resource starts pending.
   */
  async add(storyId: number, actor: string, input: RunOnlyInput, opts: { available?: boolean } = {}): Promise<{ id: string; warnings: string[] }> {
    this.actorName(actor);
    const p = await this.prepare(input);
    return this.mutate(storyId, actor, 'add', (c, at) => {
      if (c.entries.filter((e) => e.status !== 'deleted' && e.status !== 'retired').length >= RUN_ONLY_LIMITS.perStory) {
        throw new LibraryError('limit', `This story already has ${RUN_ONLY_LIMITS.perStory} active run-only resources. Retire or delete some first.`);
      }
      if (c.next >= 10000) throw new LibraryError('limit', 'The story has used all run-only resource IDs.');
      this.duplicate(c, storyId, p.content);
      const id = `TMP-${String(c.next).padStart(4, '0')}`;
      c.next += 1;
      const sha = contentHashOf(input.type, p.name, p.content);
      this.commitRevision(storyId, id, 1, input.type, p.name, p);
      c.entries.push({
        id, type: input.type, name: p.name, status: opts.available ? 'accepted' : 'pending', revision: 1, contentSha256: sha, submittedBy: actor, submittedAt: at, reviewedBy: opts.available ? actor : null, reviewedAt: opts.available ? at : null,
        fileSha256: p.content.type === 'document' ? p.content.fileSha256 : null, revisions: [{ revision: 1, contentSha256: sha, submittedBy: actor, submittedAt: at }],
      });
      return { result: { id, warnings: p.warnings }, details: { id, type: input.type, revision: 1, contentSha256: sha, ...(opts.available ? { availableOnAdd: true } : {}) } };
    });
  }

  /** An edit is always a new revision. It is Pending again and must be accepted again; earlier revisions stay on disk. */
  async revise(storyId: number, actor: string, id: string, input: RunOnlyInput, opts: { available?: boolean } = {}): Promise<{ id: string; revision: number; warnings: string[] }> {
    this.actorName(actor);
    if (!ID.test(id)) throw new LibraryError('invalid-input', 'Invalid run-only resource ID.');
    const p = await this.prepare(input);
    return this.mutate(storyId, actor, 'revise', (c, at) => {
      const e = this.entry(c, id);
      if (e.status === 'deleted') throw new LibraryError('not-found', `${id} was deleted.`);
      if (e.status === 'retired') throw new LibraryError('invalid-state', `${id} is retired and cannot be changed.`);
      if (e.type !== input.type) throw new LibraryError('invalid-input', 'A revision keeps the type of the resource.');
      this.duplicate(c, storyId, p.content, id);
      const revision = e.revision + 1;
      const sha = contentHashOf(input.type, p.name, p.content);
      if (sha === e.contentSha256) throw new LibraryError('invalid-state', 'The new content is identical to the current revision.');
      this.commitRevision(storyId, id, revision, input.type, p.name, p);
      e.name = p.name; e.revision = revision; e.contentSha256 = sha; e.status = opts.available ? 'accepted' : 'pending'; e.submittedBy = actor; e.submittedAt = at; e.reviewedBy = opts.available ? actor : null; e.reviewedAt = opts.available ? at : null;
      e.fileSha256 = p.content.type === 'document' ? p.content.fileSha256 : null;
      e.revisions.push({ revision, contentSha256: sha, submittedBy: actor, submittedAt: at });
      return { result: { id, revision, warnings: p.warnings }, details: { id, revision, contentSha256: sha, ...(opts.available ? { availableOnAdd: true } : {}) } };
    });
  }

  private entry(c: RunOnlyCollection, id: string): Entry {
    const e = c.entries.find((x) => x.id === id);
    if (!e) throw new LibraryError('not-found', `Run-only resource ${id} does not exist for this story.`);
    return e;
  }

  private detail(c: RunOnlyContent | null): Record<string, unknown> {
    if (!c) return {};
    if (c.type === 'link') return { key: c.key, url: c.url };
    if (c.type === 'instruction') return { body: c.body };
    if (c.type === 'document') return { fileName: c.fileName, format: c.format, bytes: c.bytes, fileSha256: c.fileSha256, text: c.content.text, notes: c.content.notes };
    if (c.type === 'wiki') {
      const w = c.content.source;
      return w.kind === 'ado-wiki' ? { organization: w.organization, project: w.project, wikiName: w.wikiName, pageId: w.pageId, pagePath: w.pagePath, version: w.version, retrievedAt: w.retrievedAt, url: c.url, contentKey: c.contentKey, text: c.content.text, notes: c.content.notes, chars: c.content.text.length } : {};
    }
    const s = c.content.source;
    return { organization: s.organization, project: s.project, planId: s.planId, planName: s.planName, suiteId: s.suiteId, suiteName: s.suiteName, suitePath: s.suitePath, caseIds: c.content.cases.map((x) => x.testCaseId), retrievedAt: c.content.retrievedAt, contentKey: c.contentKey, url: c.url };
  }

  /** Every resource of the story that has not been deleted, for any authenticated user. Other stories are never visible. Creates nothing. */
  view(storyId: number, actor: string) {
    this.actorName(actor);
    const c = this.readCollection(storyId);
    const resources: RunOnlyView[] = (c?.entries ?? []).filter((e) => e.status !== 'deleted').map((e) => {
      const r = this.revisionContent(storyId, e);
      const warnings = r.integrity === 'ok' ? [] : [r.integrity === 'missing' ? 'The stored content is missing. It is not used.' : 'The stored content changed after it was reviewed. It is not used.'];
      return {
        id: e.id, name: e.name, type: e.type, revision: e.revision, submittedBy: e.submittedBy, submittedAt: e.submittedAt, status: e.status,
        reviewedBy: e.reviewedBy, reviewedAt: e.reviewedAt, integrity: r.integrity, detail: this.detail(r.content), warnings,
      };
    });
    return { storyId, notice: RUN_ONLY_NOTICE, resources };
  }

  private review(storyId: number, actor: string, id: string, decision: 'accepted' | 'rejected', expectedRevision?: number): Promise<{ id: string }> {
    return this.mutate(storyId, actor, decision === 'accepted' ? 'accept' : 'reject', (c, at) => {
      const e = this.entry(c, id);
      if (e.status !== 'pending') throw new LibraryError('invalid-state', `${id} is already ${e.status}.`);
      if (expectedRevision !== undefined && expectedRevision !== e.revision) throw new LibraryError('invalid-state', `${id} changed (you reviewed revision ${expectedRevision}; the current revision is ${e.revision}).`);
      if (decision === 'accepted' && this.revisionContent(storyId, e).integrity !== 'ok') throw new LibraryError('invalid-state', `${id} cannot be accepted because its stored content is missing or changed.`);
      e.status = decision; e.reviewedBy = actor; e.reviewedAt = at;
      return { result: { id }, details: { id, revision: e.revision, contentSha256: e.contentSha256, decision } };
    });
  }

  accept(storyId: number, actor: string, id: string, expectedRevision?: number): Promise<{ id: string }> { return this.review(storyId, actor, id, 'accepted', expectedRevision); }
  reject(storyId: number, actor: string, id: string, expectedRevision?: number): Promise<{ id: string }> { return this.review(storyId, actor, id, 'rejected', expectedRevision); }

  /** Takes the resource out of use. Its content and history stay on disk. */
  retire(storyId: number, actor: string, id: string): Promise<{ id: string }> {
    return this.mutate(storyId, actor, 'retire', (c) => {
      const e = this.entry(c, id);
      if (e.status === 'deleted' || e.status === 'retired') throw new LibraryError('invalid-state', `${id} is already ${e.status}.`);
      e.status = 'retired';
      return { result: { id }, details: { id, revision: e.revision, contentSha256: e.contentSha256 } };
    });
  }

  /**
   * Explicit deletion: removes the stored content, every revision file and the original files of this resource. A record
   * of the deletion (hashes only) stays in the collection and the audit. Run snapshots that already froze it are untouched.
   */
  delete(storyId: number, actor: string, id: string): Promise<{ id: string }> {
    return this.mutate(storyId, actor, 'delete', (c) => {
      const e = this.entry(c, id);
      if (e.status === 'deleted') throw new LibraryError('invalid-state', `${id} is already deleted.`);
      const originalsOf = (x: Entry): string[] => x.revisions.flatMap((r) => {
        const k = this.revisionContent(storyId, x, r.revision).content;
        return k?.type === 'document' ? [originalFileName(k.fileSha256, k.format)] : [];
      });
      const others = new Set(c.entries.filter((x) => x.id !== e.id && x.status !== 'deleted').flatMap(originalsOf));
      for (const name of originalsOf(e)) if (!others.has(name) && ORIGINAL.test(name)) rmSync(this.file(storyId, 'originals', name), { force: true });
      for (const r of e.revisions) rmSync(this.file(storyId, 'revisions', revisionFileName(e.id, r.revision)), { force: true });
      e.status = 'deleted';
      return { result: { id }, details: { id, revision: e.revision, contentSha256: e.contentSha256 } };
    });
  }

  /**
   * The only door to AI use: Accepted entries whose current revision still matches its reviewed hash. Pending, rejected,
   * retired and deleted entries are never returned. Reading never changes anything: a run that uses these entries does
   * not consume them.
   */
  effective(storyId: number): { entries: EffectiveRunOnly[]; excluded: Array<{ id: string; revision: number; reason: string }> } {
    const c = this.readCollection(storyId);
    const entries: EffectiveRunOnly[] = [];
    const excluded: Array<{ id: string; revision: number; reason: string }> = [];
    for (const e of c?.entries ?? []) {
      if (e.status === 'retired' || e.status === 'deleted') continue;
      if (e.status === 'pending') { excluded.push({ id: e.id, revision: e.revision, reason: 'Pending: not accepted yet.' }); continue; }
      if (e.status === 'rejected') { excluded.push({ id: e.id, revision: e.revision, reason: 'Rejected.' }); continue; }
      const r = this.revisionContent(storyId, e);
      if (r.integrity !== 'ok' || !r.content || !e.reviewedBy || !e.reviewedAt) { excluded.push({ id: e.id, revision: e.revision, reason: r.integrity === 'missing' ? 'The stored content is missing.' : 'The stored content changed after it was reviewed.' }); continue; }
      entries.push({ id: e.id, revision: e.revision, name: e.name, type: e.type, contentSha256: e.contentSha256, submittedBy: e.submittedBy, submittedAt: e.submittedAt, reviewedBy: e.reviewedBy, reviewedAt: e.reviewedAt, content: r.content });
    }
    return { entries, excluded };
  }
}
