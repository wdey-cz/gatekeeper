import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { GatekeeperConfig } from '../../config';
import { appendAudit, hashOf, readAudit, StaleRevisionError, StoreError, within, withLock, writeJsonAtomic, writeJsonExclusive, type AuditEntry } from '../../publish/store';
import { ReadOnlyTree } from '../../../compatibility/fsread';
import { checkRecordProject, ProjectBindingError, type ProjectContext } from '../../../projects/context';
import { textProblems } from '../checks';
import { suiteContentKey, suiteContentProblems } from '../adoSuite';
import { AdoSuiteContent, canonicalStages, RESOURCE_STAGES, Stages, type ResourceStage } from '../schema';
import { previewLibraryDocument, sha256Bytes, storeOriginal, verifyLibraryDocument } from './documents';
import {
  appendTextAtomic, formatInstruction, formatLink, formatSuite, lintInstruction, normalizeBody, parseInstructions, parseLinks, parseSuites,
  suiteBlockMatches, suiteFields, type InstructionBlock, type LinkLine, type SuiteBlock,
} from './files';
import { validateKey, validateLinkUrl } from './links';
import { libraryRoot } from './paths';
import {
  DOCUMENTS_FOLDER, ENTRY_ID, ENTRY_PREFIX, INSTRUCTIONS_FILE, LIBRARY_FOLDER, LIBRARY_INDEX_FOLDER, LIBRARY_LIMITS, LIBRARY_SCHEMA_VERSION, LibraryIndex, LibraryRevision,
  LINKS_FILE, SUITES_FILE, titleOf, type EntryPrefix, type LibraryBinding, type LibraryContent, type LibraryEntry, type LibraryEntryType, type LibraryReview, type SuiteContent,
} from './schema';

/**
 * The project reference library store (GateKeeper V2, Stage 1). See schema.ts for the layout.
 *
 * Reads never create anything. Mutations take the library lock, check the expected index revision, write the
 * revision file, then the content file, then (as the commit point) the index, and append an audit entry. A crash
 * between those steps can leave content that the index does not know; such content is listed as unregistered and
 * is never effective. Nothing is accepted automatically: accepting, rejecting and retiring are explicit actions by an
 * authenticated user (recorded with their time), and any change to an entry is a new revision that needs a new review.
 */

export type LibraryErrorCode = 'not-found' | 'invalid-input' | 'invalid-state' | 'limit' | 'duplicate';
export class LibraryError extends StoreError {
  constructor(readonly code: LibraryErrorCode, message: string) { super(message); this.name = 'LibraryError'; }
}

export interface LibraryServiceDeps { now?: () => Date }
interface Ctx { actor: string; expectedRevision: number }

const DEFAULT_STAGES: ResourceStage[] = canonicalStages(['analysis', 'generation', 'review']);
const ACTOR = /^[\w .@'-]{1,100}$/;
const pad4 = (n: number): string => String(n).padStart(4, '0');
const lc = (s: string): string => s.toLowerCase();

interface FileSnapshot {
  links: { entries: LinkLine[]; invalidLines: number[] };
  instructions: { blocks: InstructionBlock[]; problems: string[] };
  suites: { blocks: SuiteBlock[]; problems: string[] };
  documents: string[];
  problems: string[];
}

export interface EntryDetail {
  link?: { key: string; url: string };
  instruction?: { body: string };
  document?: { fileName: string; format: string; bytes: number; fileSha256: string };
  suite?: {
    organization: string; project: string; planId: number; planName: string; suiteId: number; suiteName: string; suitePath: string;
    caseIds: number[]; retrievedAt: string; contentKey: string; url: string | null;
  };
}

export interface LibraryEntryView {
  entryId: string;
  type: LibraryEntryType;
  title: string;
  status: LibraryEntry['status'];
  stages: ResourceStage[];
  currentRevision: number;
  entryHash: string;
  retired: LibraryEntry['retired'];
  submittedBy: string; submittedAt: string;
  reviewedBy: string | null; reviewedAt: string | null;
  /** Whether the stored files still match the recorded, reviewed revision. */
  integrity: { ok: boolean; problems: string[] };
  /** Accepted and unchanged. This alone never makes a resource available to a run. */
  effective: boolean;
  warnings: string[];
  detail: EntryDetail | null;
}

/** One accepted, intact library entry as a run receives it (Stage 3). */
export interface EffectiveLibraryEntry {
  entryId: string; revision: number; type: LibraryEntryType; title: string; stages: ResourceStage[]; entryHash: string;
  submittedBy: string; reviewedBy: string; reviewedAt: string; content: LibraryContent;
  /** Original file bytes of a document, read and re-hashed just now (never stored by the caller). */
  documentBytes: Buffer | null;
}

export interface Unregistered { links: string[]; instructions: string[]; suites: string[]; documents: string[] }

export class ReferenceLibraryService {
  private readonly now: () => Date;
  constructor(private readonly config: GatekeeperConfig, private readonly deps: LibraryServiceDeps = {}) { this.now = deps.now ?? (() => new Date()); }

  private get project(): ProjectContext { return this.config.project; }
  /** `<repoRoot>/project_knowledge/<project>`; the name comes only from the validated project context. */
  get root(): string { return libraryRoot(this.config.repoRoot, this.project.id); }
  private get indexDir(): string { return within(this.root, LIBRARY_INDEX_FOLDER); }
  private get indexFile(): string { return within(this.indexDir, 'index.json'); }
  private get auditFile(): string { return within(this.indexDir, 'audit.jsonl'); }
  private revisionFile(entryId: string, revision: number): string {
    if (!ENTRY_ID.test(entryId)) throw new LibraryError('invalid-input', `Invalid library entry ID: ${entryId}`);
    return within(this.indexDir, 'revisions', `${entryId}.r${pad4(revision)}.json`);
  }
  private contentFile(name: string): string { return within(this.root, name); }
  private documentsDir(): string { return within(this.root, DOCUMENTS_FOLDER); }
  private tree(): ReadOnlyTree { return new ReadOnlyTree(this.root); }

  /** The references folder and the project folder must be real folders inside the repository (links are never followed). */
  private assertRoot(): void {
    const repo = new ReadOnlyTree(this.config.repoRoot);
    for (const p of [within(path.resolve(this.config.repoRoot), LIBRARY_FOLDER), this.root]) {
      const k = repo.kind(p);
      if (k === 'missing') continue;
      if (k !== 'dir' || !repo.contained(p)) throw new LibraryError('invalid-state', `The reference library folder "${LIBRARY_FOLDER}/${this.project.id}" is not a regular folder inside the repository (links are not followed).`);
    }
  }

  // ---------------------------------------------------------------- reading (never creates anything)

  /** The index, or null when nothing was ever added. A damaged or foreign index is refused, never repaired. */
  read(): LibraryIndex | null {
    this.assertRoot();
    const tree = this.tree();
    const dirKind = tree.kind(this.indexDir);
    if (dirKind === 'missing') return null;
    if (dirKind !== 'dir' || !tree.contained(this.indexDir)) throw new LibraryError('invalid-state', 'The library index folder is not a regular folder (links are not followed).');
    const r = tree.json(this.indexFile);
    if (r.state === 'missing') return null;
    if (r.state !== 'ok') throw new LibraryError('invalid-state', `The library index cannot be read (${r.state}). It is not used and not repaired.`);
    const parsed = LibraryIndex.safeParse(r.value);
    if (!parsed.success) throw new LibraryError('invalid-state', `The library index does not match library schema ${LIBRARY_SCHEMA_VERSION}. It is not used and not repaired.`);
    try { checkRecordProject(this.project, parsed.data.project, 'Reference library index'); } catch (error) { if (error instanceof ProjectBindingError) throw new LibraryError('invalid-state', error.message); throw error; }
    if (parsed.data.project !== this.project.id) throw new LibraryError('invalid-state', 'The library index belongs to another project.');
    return parsed.data;
  }

  private text(tree: ReadOnlyTree, file: string, problems: string[], label: string): string {
    const k = tree.kind(file);
    if (k === 'missing') return '';
    if (k !== 'file' || !tree.contained(file)) { problems.push(`${label} is not a regular file inside the library (links are not followed); it is not read.`); return ''; }
    return readFileSync(file, 'utf8');
  }

  private snapshot(tree: ReadOnlyTree): FileSnapshot {
    const problems: string[] = [];
    const links = parseLinks(this.text(tree, this.contentFile(LINKS_FILE), problems, LINKS_FILE));
    if (links.invalidLines.length) problems.push(`${LINKS_FILE} has lines that are not "key=url" (lines ${links.invalidLines.slice(0, 10).join(', ')}).`);
    const instructions = parseInstructions(this.text(tree, this.contentFile(INSTRUCTIONS_FILE), problems, INSTRUCTIONS_FILE));
    const suites = parseSuites(this.text(tree, this.contentFile(SUITES_FILE), problems, SUITES_FILE));
    const documents: string[] = [];
    for (const e of tree.list(this.documentsDir())) {
      if (e.kind === 'file') documents.push(e.name);
      else problems.push(`${DOCUMENTS_FOLDER}/${e.name} is not a regular file (${e.kind === 'link' ? 'a link, not followed' : 'ignored'}).`);
    }
    return { links, instructions, suites, documents, problems: [...problems, ...instructions.problems.map((p) => `${INSTRUCTIONS_FILE}: ${p}`), ...suites.problems.map((p) => `${SUITES_FILE}: ${p}`)] };
  }

  /** Reads and verifies one revision file against its entry. */
  private revisionOf(tree: ReadOnlyTree, entry: Pick<LibraryEntry, 'entryId' | 'type' | 'title' | 'stages' | 'entryHash'>, revision: number): { revision: LibraryRevision | null; problem: string | null } {
    const r = tree.json(this.revisionFile(entry.entryId, revision));
    if (r.state !== 'ok') return { revision: null, problem: `revision ${revision} file is ${r.state === 'missing' ? 'missing' : r.state === 'link' ? 'a link (not followed)' : 'unreadable'}` };
    const p = LibraryRevision.safeParse(r.value);
    if (!p.success) return { revision: null, problem: `revision ${revision} does not match the library schema` };
    const v = p.data;
    if (v.project !== this.project.id || v.entryId !== entry.entryId || v.revision !== revision) return { revision: null, problem: `revision ${revision} names a different project, entry or revision` };
    if (hashOf(v.content) !== v.entryHash) return { revision: null, problem: `revision ${revision} content does not match its hash` };
    if (v.content.type !== entry.type || v.entryHash !== entry.entryHash || titleOf(v.content) !== entry.title || hashOf(v.stages) !== hashOf(entry.stages)) return { revision: null, problem: `revision ${revision} does not match the index entry` };
    return { revision: v, problem: null };
  }

  /** Compares the stored content files with the recorded revision of one entry. Fail closed: any difference is a problem. */
  private check(entry: LibraryEntry, snap: FileSnapshot, tree: ReadOnlyTree): { revision: LibraryRevision | null; problems: string[] } {
    const r = this.revisionOf(tree, entry, entry.currentRevision);
    if (!r.revision) return { revision: null, problems: [r.problem ?? 'the recorded revision cannot be verified'] };
    const c = r.revision.content;
    const problems: string[] = [];
    if (c.type === 'link') {
      const lines = snap.links.entries.filter((l) => l.key === c.key);
      if (lines.length === 0) problems.push(`its line is missing from ${LINKS_FILE}`);
      else if (lines.length > 1) problems.push(`its key appears ${lines.length} times in ${LINKS_FILE}`);
      else if (lines[0].url !== c.url) problems.push(`${LINKS_FILE} shows a different URL than the one that was reviewed`);
    } else if (c.type === 'instruction') {
      const blocks = snap.instructions.blocks.filter((b) => b.entryId === entry.entryId && b.revision === entry.currentRevision);
      if (blocks.length === 0) problems.push(`revision ${entry.currentRevision} is missing from ${INSTRUCTIONS_FILE}`);
      else if (blocks.length > 1) problems.push(`revision ${entry.currentRevision} appears ${blocks.length} times in ${INSTRUCTIONS_FILE}`);
      else if (blocks[0].title !== c.title || blocks[0].body !== c.body) problems.push(`${INSTRUCTIONS_FILE} shows different text than the revision that was reviewed`);
    } else if (c.type === 'document') {
      if (!snap.documents.includes(c.fileName)) problems.push(`the file ${DOCUMENTS_FOLDER}/${c.fileName} is missing`);
      else if (tree.bytesSha256(within(this.documentsDir(), c.fileName)) !== c.fileSha256) problems.push(`${DOCUMENTS_FOLDER}/${c.fileName} was changed after it was reviewed`);
    } else {
      const blocks = snap.suites.blocks.filter((b) => b.entryId === entry.entryId && b.revision === entry.currentRevision);
      if (blocks.length === 0) problems.push(`revision ${entry.currentRevision} is missing from ${SUITES_FILE}`);
      else if (blocks.length > 1) problems.push(`revision ${entry.currentRevision} appears ${blocks.length} times in ${SUITES_FILE}`);
      else if (blocks[0].title !== c.title || !suiteBlockMatches(blocks[0], suiteFields(c.content, c.contentKey, c.url))) problems.push(`${SUITES_FILE} shows a different suite record than the revision that was reviewed`);
    }
    return { revision: r.revision, problems };
  }

  private unregistered(index: LibraryIndex | null, snap: FileSnapshot): Unregistered {
    const entries = index?.entries ?? [];
    const byId = new Map(entries.map((e) => [e.entryId, e]));
    const keys = new Set(entries.filter((e) => e.type === 'link').map((e) => e.title));
    const docs = new Set(entries.filter((e) => e.type === 'document').map((e) => lc(e.title)));
    const stray = (blocks: Array<{ entryId: string; revision: number }>): string[] => blocks
      .filter((b) => { const e = byId.get(b.entryId); return !e || b.revision > e.currentRevision; })
      .map((b) => `${b.entryId} revision ${b.revision}`);
    return {
      links: snap.links.entries.filter((l) => !keys.has(l.key)).map((l) => l.key),
      instructions: stray(snap.instructions.blocks),
      suites: stray(snap.suites.blocks),
      documents: snap.documents.filter((n) => !docs.has(lc(n))),
    };
  }

  private detailOf(c: LibraryContent): EntryDetail {
    if (c.type === 'link') return { link: { key: c.key, url: c.url } };
    if (c.type === 'instruction') return { instruction: { body: c.body } };
    if (c.type === 'document') return { document: { fileName: c.fileName, format: c.format, bytes: c.bytes, fileSha256: c.fileSha256 } };
    const s = c.content.source;
    return { suite: { organization: s.organization, project: s.project, planId: s.planId, planName: s.planName, suiteId: s.suiteId, suiteName: s.suiteName, suitePath: s.suitePath, caseIds: c.content.cases.map((x) => x.testCaseId), retrievedAt: c.content.retrievedAt, contentKey: c.contentKey, url: c.url } };
  }

  private entryView(e: LibraryEntry, index: LibraryIndex, snap: FileSnapshot, tree: ReadOnlyTree): LibraryEntryView {
    const c = this.check(e, snap, tree);
    const warnings: string[] = [];
    if (c.revision?.content.type === 'instruction') {
      warnings.push(...lintInstruction(c.revision.content.body, this.config.generation.allowTicketValues).warnings);
      const keys = new Set(index.entries.filter((x) => x.type === 'link' && x.status !== 'retired').map((x) => x.title));
      for (const s of lintInstruction(c.revision.content.body, true).sources) if (s.kind === 'link' && !keys.has(s.ref)) warnings.push(`It cites the link "${s.ref}", which is not in the library.`);
    }
    const ok = c.problems.length === 0;
    return {
      entryId: e.entryId, type: e.type, title: e.title, status: e.status, stages: e.stages as ResourceStage[], currentRevision: e.currentRevision, entryHash: e.entryHash,
      retired: e.retired,
      submittedBy: c.revision?.createdBy ?? e.createdBy, submittedAt: c.revision?.createdAt ?? e.createdAt, reviewedBy: e.review?.by ?? null, reviewedAt: e.review?.at ?? null,
      integrity: { ok, problems: c.problems }, effective: ok && e.status === 'accepted' && e.review !== null,
      warnings, detail: c.revision ? this.detailOf(c.revision.content) : null,
    };
  }

  /** The display shape for the Workspace. Reads only. */
  view() {
    const index = this.read();
    const tree = this.tree();
    const snap = this.snapshot(tree);
    const entries = (index?.entries ?? []).map((e) => this.entryView(e, index!, snap, tree));
    const active = (index?.entries ?? []).filter((e) => e.status !== 'retired').length;
    return {
      project: this.project.id,
      folder: `${LIBRARY_FOLDER}/${this.project.id}`,
      revision: index?.revision ?? 0,
      entries,
      unregistered: this.unregistered(index, snap),
      fileProblems: snap.problems,
      audit: this.audit(),
      counts: { active, retired: entries.length - active },
      limits: LIBRARY_LIMITS,
    };
  }

  audit(): { entries: AuditEntry[]; chainValid: boolean } {
    this.assertRoot();
    const tree = this.tree();
    return tree.kind(this.auditFile) === 'file' ? readAudit(this.auditFile) : { entries: [], chainValid: true };
  }

  /**
   * What a run may use right now: entries that are accepted, whose files still match the reviewed revision, and that apply to
   * one of the stages. Everything else that applies is returned as excluded with its reason (nothing is silently dropped).
   * Reads only. Retired entries are not mentioned.
   */
  resolveEffective(stages: readonly ResourceStage[]): { revision: number | null; entries: EffectiveLibraryEntry[]; excluded: Array<{ entryId: string; revision: number; reason: string }> } {
    const index = this.read();
    if (!index) return { revision: null, entries: [], excluded: [] };
    const tree = this.tree();
    const snap = this.snapshot(tree);
    const entries: EffectiveLibraryEntry[] = [];
    const excluded: Array<{ entryId: string; revision: number; reason: string }> = [];
    for (const e of [...index.entries].sort((a, b) => a.entryId.localeCompare(b.entryId))) {
      if (e.status === 'retired' || !e.stages.some((s) => stages.includes(s as ResourceStage))) continue;
      const out = (reason: string): number => excluded.push({ entryId: e.entryId, revision: e.currentRevision, reason });
      if (e.status !== 'accepted' || !e.review) { out(e.status === 'pending' ? 'Pending: not accepted yet.' : `Not accepted (${e.status}).`); continue; }
      const c = this.check(e, snap, tree);
      if (!c.revision || c.problems.length) { out(`Changed outside Gatekeeper or unreadable: ${c.problems[0] ?? 'the reviewed revision cannot be verified'}.`); continue; }
      let documentBytes: Buffer | null = null;
      if (c.revision.content.type === 'document') {
        const f = within(this.documentsDir(), c.revision.content.fileName);
        documentBytes = readFileSync(f);
        if (sha256Bytes(documentBytes) !== c.revision.content.fileSha256) { out('The stored document changed after it was reviewed.'); continue; }
      }
      entries.push({
        entryId: e.entryId, revision: e.currentRevision, type: e.type, title: e.title, stages: e.stages as ResourceStage[], entryHash: e.entryHash,
        submittedBy: c.revision.createdBy, reviewedBy: e.review.by, reviewedAt: e.review.at, content: c.revision.content, documentBytes,
      });
    }
    return { revision: index.revision, entries, excluded };
  }

  /** The recorded source of a suite entry's current revision (for a refresh); the client never names the plan. */
  suiteSource(entryId: string): SuiteContent['content']['source'] {
    const index = this.read();
    const e = index?.entries.find((x) => x.entryId === entryId);
    if (!index || !e) throw new LibraryError('not-found', `Library entry ${entryId} does not exist.`);
    if (e.type !== 'ado-suite') throw new LibraryError('invalid-input', `${entryId} is not an Azure DevOps suite entry.`);
    const tree = this.tree();
    const c = this.check(e, this.snapshot(tree), tree);
    if (!c.revision || c.revision.content.type !== 'ado-suite') throw new LibraryError('invalid-state', `${entryId} cannot be refreshed: ${c.problems[0] ?? 'its current revision is not a suite record'}.`);
    return c.revision.content.content.source;
  }

  // ---------------------------------------------------------------- mutations

  /** Any authenticated Workspace user may submit or review; only the name is validated and recorded. */
  private submitter(actor: string): void {
    if (!ACTOR.test(actor)) throw new LibraryError('invalid-input', 'The actor name is not valid for the library.');
  }

  private async mutate<T>(ctx: Ctx, action: string, fn: (i: LibraryIndex, at: string, snap: FileSnapshot, tree: ReadOnlyTree) => Promise<{ result: T; details: Record<string, unknown> }> | { result: T; details: Record<string, unknown> }): Promise<T> {
    this.assertRoot();
    return withLock(this.indexDir, async () => {
      const at = this.now().toISOString();
      const current = this.read();
      const actual = current?.revision ?? 0;
      if (actual !== ctx.expectedRevision) throw new StaleRevisionError(`The library changed since you loaded it (expected revision ${ctx.expectedRevision}, current ${actual}).`, ctx.expectedRevision, actual);
      const index: LibraryIndex = current ?? { schemaVersion: LIBRARY_SCHEMA_VERSION, project: this.project.id, revision: 0, createdAt: at, updatedAt: at, next: { LNK: 1, INS: 1, DOC: 1, SUITE: 1 }, entries: [] };
      const tree = this.tree();
      const snap = this.snapshot(tree);
      const { result, details } = await fn(index, at, snap, tree);
      index.revision = actual + 1;
      index.updatedAt = at;
      writeJsonAtomic(this.indexFile, LibraryIndex.parse(index));
      appendAudit(this.auditFile, { at, actor: ctx.actor, action, workspaceRevision: index.revision, details });
      return result;
    });
  }

  private stagesOf(input: readonly string[] | undefined): ResourceStage[] {
    const raw = input ?? DEFAULT_STAGES;
    const parsed = Stages.safeParse(canonicalStages(raw));
    if (raw.some((s) => !(RESOURCE_STAGES as readonly string[]).includes(s)) || !parsed.success) {
      throw new LibraryError('invalid-input', `Choose the stages the entry applies to (${RESOURCE_STAGES.join(', ')}); generation and independent review share one evidence set, so select both or neither.`);
    }
    return parsed.data;
  }

  private entryOf(index: LibraryIndex, entryId: string): LibraryEntry {
    const e = index.entries.find((x) => x.entryId === entryId);
    if (!e) throw new LibraryError('not-found', `Library entry ${entryId} does not exist.`);
    return e;
  }

  private nextId(index: LibraryIndex, snap: FileSnapshot, prefix: EntryPrefix): { id: string; number: number } {
    const seen = (prefix === 'INS' ? snap.instructions.blocks : prefix === 'SUITE' ? snap.suites.blocks : []).map((b) => Number(b.entryId.slice(-4)));
    const number = Math.max(index.next[prefix], ...seen.map((n) => n + 1));
    if (number > 9999) throw new LibraryError('limit', 'The library has run out of entry numbers.');
    return { id: `${prefix}-${pad4(number)}`, number };
  }

  private requireRoom(index: LibraryIndex): void {
    if (index.entries.filter((e) => e.status !== 'retired').length >= LIBRARY_LIMITS.maxEntries) throw new LibraryError('limit', `The library already has ${LIBRARY_LIMITS.maxEntries} entries that are not retired.`);
  }

  private writeRevision(entryId: string, revision: number, content: LibraryContent, stages: ResourceStage[], actor: string, at: string, basedOn: number | null): LibraryRevision {
    const rev = LibraryRevision.parse({
      schemaVersion: LIBRARY_SCHEMA_VERSION, project: this.project.id, entryId, revision, stages, content, entryHash: hashOf(content), createdBy: actor, createdAt: at, basedOnRevision: basedOn,
    });
    const file = this.revisionFile(entryId, revision);
    try { writeJsonExclusive(file, rev); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      // An orphan of an interrupted write: no index state ever referenced it, and the lock is held.
      writeJsonAtomic(file, rev);
    }
    return rev;
  }

  private newEntry(index: LibraryIndex, prefix: EntryPrefix, id: string, number: number, type: LibraryEntryType, content: LibraryContent, stages: ResourceStage[], actor: string, at: string): LibraryEntry {
    const rev = this.writeRevision(id, 1, content, stages, actor, at, null);
    const e: LibraryEntry = {
      entryId: id, type, currentRevision: 1, title: titleOf(content), stages, entryHash: rev.entryHash, status: 'pending', review: null, retired: null,
      createdBy: actor, createdAt: at, updatedBy: actor, updatedAt: at,
    };
    index.next[prefix] = number + 1;
    index.entries.push(e);
    return e;
  }

  private reviseEntry(e: LibraryEntry, content: LibraryContent, stages: ResourceStage[], actor: string, at: string): LibraryEntry {
    const previous = e.currentRevision;
    const rev = this.writeRevision(e.entryId, previous + 1, content, stages, actor, at, previous);
    Object.assign(e, { currentRevision: previous + 1, title: titleOf(content), stages, entryHash: rev.entryHash, status: 'pending', review: null, updatedBy: actor, updatedAt: at });
    return e;
  }

  private urlTaken(index: LibraryIndex, canonical: string, exceptId?: string): boolean {
    for (const e of index.entries) {
      if (e.status === 'retired' || e.entryId === exceptId) continue;
      const rev = this.revisionContent(e);
      const url = rev?.type === 'link' ? rev.url : rev?.type === 'ado-suite' ? rev.url : null;
      if (url) { const c = validateLinkUrl(url); if (c.ok && c.canonical === canonical) return true; }
    }
    return false;
  }

  private revisionContent(e: LibraryEntry): LibraryContent | null {
    return this.revisionOf(this.tree(), e, e.currentRevision).revision?.content ?? null;
  }

  private noteText(note: string | undefined): string | null {
    const n = note?.trim() ?? '';
    if (n.length > LIBRARY_LIMITS.maxNoteChars) throw new LibraryError('invalid-input', `The note has ${n.length} characters; at most ${LIBRARY_LIMITS.maxNoteChars} are allowed.`);
    return n || null;
  }
  private reasonText(reason: string, what: string): string {
    const r = reason.trim();
    if (r.length < LIBRARY_LIMITS.minReasonChars) throw new LibraryError('invalid-input', `Give a reason of at least ${LIBRARY_LIMITS.minReasonChars} characters for ${what}.`);
    if (r.length > LIBRARY_LIMITS.maxNoteChars) throw new LibraryError('invalid-input', `The reason has ${r.length} characters; at most ${LIBRARY_LIMITS.maxNoteChars} are allowed.`);
    return r;
  }

  // -- adding

  async addLink(ctx: Ctx & { key: string; url: string; stages?: string[] }): Promise<{ entryId: string }> {
    this.submitter(ctx.actor);
    const keyProblem = validateKey(ctx.key);
    if (keyProblem) throw new LibraryError('invalid-input', keyProblem);
    const check = validateLinkUrl(ctx.url);
    if (!check.ok) throw new LibraryError('invalid-input', check.reason);
    const stages = this.stagesOf(ctx.stages);
    return this.mutate(ctx, 'library-link-added', (index, at, snap) => {
      this.requireRoom(index);
      if (index.entries.some((e) => e.type === 'link' && e.title === ctx.key)) throw new LibraryError('duplicate', `The link key "${ctx.key}" is already used (a retired key stays reserved).`);
      if (snap.links.entries.some((l) => l.key === ctx.key)) throw new LibraryError('duplicate', `${LINKS_FILE} already has a line for "${ctx.key}" that is not registered in the library. Use another key.`);
      if (this.urlTaken(index, check.canonical)) throw new LibraryError('duplicate', 'This URL is already in the library.');
      const { id, number } = this.nextId(index, snap, ENTRY_PREFIX.link);
      const content: LibraryContent = { type: 'link', key: ctx.key, url: check.url };
      const e = this.newEntry(index, ENTRY_PREFIX.link, id, number, 'link', content, stages, ctx.actor, at);
      appendTextAtomic(this.contentFile(LINKS_FILE), formatLink(ctx.key, check.url));
      return { result: { entryId: e.entryId }, details: { entryId: e.entryId, type: 'link', revision: 1, entryHash: e.entryHash, stages } };
    });
  }

  private instructionContent(title: string, rawBody: string) { return checkInstruction(title, rawBody, this.config.generation.allowTicketValues); }

  async addInstruction(ctx: Ctx & { title: string; body: string; stages?: string[] }): Promise<{ entryId: string; warnings: string[] }> {
    this.submitter(ctx.actor);
    const { content, warnings } = this.instructionContent(ctx.title, ctx.body);
    const stages = this.stagesOf(ctx.stages);
    return this.mutate(ctx, 'library-instruction-added', (index, at, snap) => {
      this.requireRoom(index);
      const { id, number } = this.nextId(index, snap, ENTRY_PREFIX.instruction);
      const e = this.newEntry(index, ENTRY_PREFIX.instruction, id, number, 'instruction', content, stages, ctx.actor, at);
      appendTextAtomic(this.contentFile(INSTRUCTIONS_FILE), formatInstruction({ entryId: id, title: content.title, revision: 1, added: at, by: ctx.actor, body: content.body }));
      return { result: { entryId: e.entryId, warnings }, details: { entryId: id, type: 'instruction', revision: 1, entryHash: e.entryHash, stages } };
    });
  }

  /** A new revision of an instruction (append-only: the earlier block stays in the file). It needs a new review. */
  async reviseInstruction(ctx: Ctx & { entryId: string; expectedEntryRevision: number; title: string; body: string; stages?: string[] }): Promise<{ entryId: string; warnings: string[] }> {
    this.submitter(ctx.actor);
    const { content, warnings } = this.instructionContent(ctx.title, ctx.body);
    return this.mutate(ctx, 'library-instruction-revised', (index, at, snap, tree) => {
      const e = this.entryOf(index, ctx.entryId);
      if (e.type !== 'instruction') throw new LibraryError('invalid-input', `${e.entryId} is not an instruction.`);
      if (e.currentRevision !== ctx.expectedEntryRevision) throw new StaleRevisionError(`${e.entryId} changed since you loaded it (expected revision ${ctx.expectedEntryRevision}, current ${e.currentRevision}).`, ctx.expectedEntryRevision, e.currentRevision);
      if (e.status === 'retired') throw new LibraryError('invalid-state', `${e.entryId} is retired; add a new instruction instead.`);
      const cur = this.check(e, snap, tree);
      if (!cur.revision) throw new LibraryError('invalid-state', `${e.entryId} cannot be revised: ${cur.problems[0]}.`);
      const stages = this.stagesOf(ctx.stages ?? e.stages);
      if (hashOf(cur.revision.content) === hashOf(content) && hashOf(stages) === hashOf(e.stages)) throw new LibraryError('invalid-input', `No change: the text of ${e.entryId} is identical to revision ${e.currentRevision}.`);
      const previous = { revision: e.currentRevision, status: e.status };
      this.reviseEntry(e, content, stages, ctx.actor, at);
      appendTextAtomic(this.contentFile(INSTRUCTIONS_FILE), formatInstruction({ entryId: e.entryId, title: content.title, revision: e.currentRevision, added: at, by: ctx.actor, body: content.body }));
      return { result: { entryId: e.entryId, warnings }, details: { entryId: e.entryId, revision: e.currentRevision, previousRevision: previous.revision, previousStatus: previous.status, entryHash: e.entryHash, stages } };
    });
  }

  /**
   * Stores a document. The bytes are verified against the preview the person reviewed (same file, same reading),
   * written exactly as uploaded under their original name and never over an existing file.
   */
  async addDocument(ctx: Ctx & { name: string; bytes: Buffer; expectedPreviewSha256: string; stages?: string[] }): Promise<{ entryId: string }> {
    this.submitter(ctx.actor);
    const stages = this.stagesOf(ctx.stages);
    if (ctx.bytes.length > LIBRARY_LIMITS.maxDocumentBytes) throw new LibraryError('limit', `The file has ${ctx.bytes.length} bytes; at most ${LIBRARY_LIMITS.maxDocumentBytes} bytes are allowed.`);
    const doc = await verifyLibraryDocument(ctx.name, ctx.bytes, ctx.expectedPreviewSha256, { allowTicketValues: this.config.generation.allowTicketValues, now: this.deps.now });
    return this.mutate(ctx, 'library-document-added', (index, at, snap) => {
      this.requireRoom(index);
      const docs = index.entries.filter((e) => e.type === 'document');
      if (docs.filter((e) => e.status !== 'retired').length >= LIBRARY_LIMITS.maxDocuments) throw new LibraryError('limit', `The library already has ${LIBRARY_LIMITS.maxDocuments} documents that are not retired.`);
      let total = doc.bytes;
      for (const e of docs) { const c = this.revisionContent(e); if (c?.type === 'document') total += c.bytes; }
      if (total > LIBRARY_LIMITS.maxDocumentBytesTotal) throw new LibraryError('limit', `The documents would use ${total} bytes; at most ${LIBRARY_LIMITS.maxDocumentBytesTotal} bytes are allowed in total (retired files stay on disk).`);
      for (const e of docs) {
        const c = this.revisionContent(e);
        if (c?.type === 'document' && e.status !== 'retired' && c.fileSha256 === doc.fileSha256) throw new LibraryError('duplicate', `This file is already in the library as ${e.entryId} (${c.fileName}).`);
      }
      if (docs.some((e) => lc(e.title) === lc(doc.fileName)) || snap.documents.some((n) => lc(n) === lc(doc.fileName))) throw new LibraryError('duplicate', `A document named "${doc.fileName}" already exists. Rename the file; stored documents are never overwritten.`);
      const { id, number } = this.nextId(index, snap, ENTRY_PREFIX.document);
      const content: LibraryContent = { type: 'document', fileName: doc.fileName, format: doc.format, fileSha256: doc.fileSha256, bytes: doc.bytes };
      const e = this.newEntry(index, ENTRY_PREFIX.document, id, number, 'document', content, stages, ctx.actor, at);
      storeOriginal(this.documentsDir(), doc.fileName, ctx.bytes);
      return { result: { entryId: e.entryId }, details: { entryId: id, type: 'document', revision: 1, entryHash: e.entryHash, fileSha256: doc.fileSha256, bytes: doc.bytes, stages } };
    });
  }

  private suiteContent(ctx: { title?: string; content: AdoSuiteContent; url?: string | null }, fallbackTitle: string): SuiteContent {
    return checkSuiteContent(ctx, fallbackTitle, this.config.generation.allowTicketValues);
  }

  /** The content comes from the trusted route (read-only retrieval matched against the reviewed preview), never from a request body. */
  async addSuite(ctx: Ctx & { title?: string; content: AdoSuiteContent; url?: string | null; stages?: string[] }): Promise<{ entryId: string }> {
    this.submitter(ctx.actor);
    const suite = this.suiteContent(ctx, ctx.content.source.suiteName || `Suite ${ctx.content.source.suiteId}`);
    const stages = this.stagesOf(ctx.stages);
    return this.mutate(ctx, 'library-suite-added', (index, at, snap) => {
      this.requireRoom(index);
      const s = suite.content.source;
      for (const e of index.entries) {
        if (e.type !== 'ado-suite' || e.status === 'retired') continue;
        const c = this.revisionContent(e);
        if (c?.type === 'ado-suite' && lc(c.content.source.organization) === lc(s.organization) && lc(c.content.source.project) === lc(s.project) && c.content.source.planId === s.planId && c.content.source.suiteId === s.suiteId) {
          throw new LibraryError('duplicate', `Suite ${s.suiteId} of plan ${s.planId} is already in the library as ${e.entryId}. Refresh it instead.`);
        }
      }
      if (suite.url) { const c = validateLinkUrl(suite.url); if (c.ok && this.urlTaken(index, c.canonical)) throw new LibraryError('duplicate', 'This URL is already in the library.'); }
      const { id, number } = this.nextId(index, snap, ENTRY_PREFIX['ado-suite']);
      const e = this.newEntry(index, ENTRY_PREFIX['ado-suite'], id, number, 'ado-suite', suite, stages, ctx.actor, at);
      appendTextAtomic(this.contentFile(SUITES_FILE), formatSuite({ entryId: id, title: suite.title, revision: 1, added: at, by: ctx.actor }, suiteFields(suite.content, suite.contentKey, suite.url)));
      return { result: { entryId: e.entryId }, details: { entryId: id, type: 'ado-suite', revision: 1, entryHash: e.entryHash, contentKey: suite.contentKey, planId: s.planId, suiteId: s.suiteId, stages } };
    });
  }

  /** A re-retrieval of the same suite. Unchanged content records nothing; changed content is a new revision that needs a new review. */
  async refreshSuite(ctx: Ctx & { entryId: string; expectedEntryRevision: number; content: AdoSuiteContent; title?: string; url?: string | null; stages?: string[] }): Promise<{ entryId: string }> {
    this.submitter(ctx.actor);
    return this.mutate(ctx, 'library-suite-refreshed', (index, at, snap, tree) => {
      const e = this.entryOf(index, ctx.entryId);
      if (e.type !== 'ado-suite') throw new LibraryError('invalid-input', `${e.entryId} is not an Azure DevOps suite entry.`);
      if (e.currentRevision !== ctx.expectedEntryRevision) throw new StaleRevisionError(`${e.entryId} changed since you loaded it (expected revision ${ctx.expectedEntryRevision}, current ${e.currentRevision}).`, ctx.expectedEntryRevision, e.currentRevision);
      if (e.status === 'retired') throw new LibraryError('invalid-state', `${e.entryId} is retired; add a new suite entry instead.`);
      const cur = this.check(e, snap, tree);
      if (!cur.revision || cur.revision.content.type !== 'ado-suite') throw new LibraryError('invalid-state', `${e.entryId} cannot be refreshed: ${cur.problems[0] ?? 'its current revision is not a suite record'}.`);
      const was = cur.revision.content;
      const next = this.suiteContent({ title: ctx.title ?? was.title, content: ctx.content, url: ctx.url === undefined ? was.url : ctx.url }, was.title);
      const a = was.content.source;
      const b = next.content.source;
      if (lc(a.organization) !== lc(b.organization) || lc(a.project) !== lc(b.project) || a.planId !== b.planId || a.suiteId !== b.suiteId) throw new LibraryError('invalid-input', `${e.entryId} belongs to suite ${a.suiteId} of plan ${a.planId}; add a new entry for another suite.`);
      const stages = this.stagesOf(ctx.stages ?? e.stages);
      if (next.contentKey === was.contentKey && next.title === was.title && next.url === was.url && hashOf(stages) === hashOf(e.stages)) {
        throw new LibraryError('invalid-input', `No change: the retrieved content of ${e.entryId} is identical to revision ${e.currentRevision} (retrieved ${was.content.retrievedAt}). Nothing was recorded.`);
      }
      const previous = { revision: e.currentRevision, status: e.status };
      this.reviseEntry(e, next, stages, ctx.actor, at);
      appendTextAtomic(this.contentFile(SUITES_FILE), formatSuite({ entryId: e.entryId, title: next.title, revision: e.currentRevision, added: at, by: ctx.actor }, suiteFields(next.content, next.contentKey, next.url)));
      return { result: { entryId: e.entryId }, details: { entryId: e.entryId, revision: e.currentRevision, previousRevision: previous.revision, previousStatus: previous.status, entryHash: e.entryHash, contentKey: next.contentKey, changed: next.contentKey !== was.contentKey } };
    });
  }

  // -- review (any authenticated user, recorded)

  /** Re-runs the content rules over the stored revision, so rules that changed since drafting still apply. */
  private async revalidate(rev: LibraryRevision, tree: ReadOnlyTree): Promise<void> {
    const c = rev.content;
    const allow = this.config.generation.allowTicketValues;
    const fail = (why: string): never => { throw new LibraryError('invalid-state', `${rev.entryId} cannot be accepted: ${why}`); };
    if (c.type === 'link') {
      const k = validateKey(c.key);
      const u = validateLinkUrl(c.url);
      if (k) fail(k);
      if (!u.ok) fail(u.reason);
    } else if (c.type === 'instruction') {
      const lint = lintInstruction(c.body, allow);
      if (lint.errors.length) fail(lint.errors.join(' '));
      const tp = textProblems(c.title, 0, allow);
      if (tp.length) fail(`the title contains ${tp.join(', ')}.`);
    } else if (c.type === 'document') {
      const file = within(this.documentsDir(), c.fileName);
      if (tree.kind(file) !== 'file' || !tree.contained(file)) fail(`the file ${DOCUMENTS_FOLDER}/${c.fileName} is missing.`);
      const bytes = readFileSync(file);
      if (sha256Bytes(bytes) !== c.fileSha256) fail(`${DOCUMENTS_FOLDER}/${c.fileName} was changed after it was stored.`);
      const preview = await previewLibraryDocument(c.fileName, bytes, { allowTicketValues: allow, now: this.deps.now });
      if (!preview.storable) fail(`the document no longer passes the content checks: ${preview.problems.map((p) => p.message).join(' ')}`);
    } else {
      const problems = suiteContentProblems(c.content, 0, allow);
      if (problems.length) fail(`the retrieved suite no longer passes the content checks: ${problems.map((p) => p.message).join(' ')}`);
      if (suiteContentKey(c.content) !== c.contentKey) fail('the recorded content key does not match the stored suite content.');
    }
  }

  private binding(e: LibraryEntry): LibraryBinding {
    return { project: this.project.id, entryId: e.entryId, revision: e.currentRevision, entryHash: e.entryHash, stages: e.stages as ResourceStage[] };
  }

  async accept(ctx: Ctx & { entryId: string; expectedEntryRevision: number; expectedEntryHash: string; note?: string }): Promise<{ entryId: string }> {
    this.submitter(ctx.actor);
    const note = this.noteText(ctx.note);
    return this.mutate(ctx, 'library-entry-accepted', async (index, at, snap, tree) => {
      const e = this.entryOf(index, ctx.entryId);
      if (e.currentRevision !== ctx.expectedEntryRevision) throw new StaleRevisionError(`${e.entryId} changed since you loaded it (expected revision ${ctx.expectedEntryRevision}, current ${e.currentRevision}).`, ctx.expectedEntryRevision, e.currentRevision);
      if (e.status !== 'pending') throw new LibraryError('invalid-state', `${e.entryId} is ${e.status}; only a pending entry can be accepted.`);
      if (e.entryHash !== ctx.expectedEntryHash) throw new StaleRevisionError(`${e.entryId}'s content changed since you loaded it.`, ctx.expectedEntryHash, e.entryHash);
      const c = this.check(e, snap, tree);
      if (!c.revision || c.problems.length) throw new LibraryError('invalid-state', `${e.entryId} cannot be accepted: ${c.problems.join('; ')}. Nothing was changed.`);
      await this.revalidate(c.revision, tree);
      Object.assign(e, { status: 'accepted', review: { decision: 'accepted', binding: this.binding(e), by: ctx.actor, at, note }, updatedBy: ctx.actor, updatedAt: at });
      return { result: { entryId: e.entryId }, details: { entryId: e.entryId, revision: e.currentRevision, entryHash: e.entryHash, stages: e.stages } };
    });
  }

  async reject(ctx: Ctx & { entryId: string; expectedEntryRevision: number; reason: string }): Promise<{ entryId: string }> {
    this.submitter(ctx.actor);
    const reason = this.reasonText(ctx.reason, 'rejecting an entry');
    return this.mutate(ctx, 'library-entry-rejected', (index, at) => {
      const e = this.entryOf(index, ctx.entryId);
      if (e.currentRevision !== ctx.expectedEntryRevision) throw new StaleRevisionError(`${e.entryId} changed since you loaded it (expected revision ${ctx.expectedEntryRevision}, current ${e.currentRevision}).`, ctx.expectedEntryRevision, e.currentRevision);
      if (e.status !== 'pending' && e.status !== 'accepted') throw new LibraryError('invalid-state', `${e.entryId} is ${e.status}; only a pending or accepted entry can be rejected.`);
      Object.assign(e, { status: 'rejected', review: { decision: 'rejected', binding: this.binding(e), by: ctx.actor, at, note: reason }, updatedBy: ctx.actor, updatedAt: at });
      return { result: { entryId: e.entryId }, details: { entryId: e.entryId, revision: e.currentRevision, reason } };
    });
  }

  /** Terminal. The entry and its content stay (history and earlier runs stay valid); it is never used again. */
  async retire(ctx: Ctx & { entryId: string; reason: string }): Promise<{ entryId: string }> {
    this.submitter(ctx.actor);
    const reason = this.reasonText(ctx.reason, 'retiring an entry');
    return this.mutate(ctx, 'library-entry-retired', (index, at) => {
      const e = this.entryOf(index, ctx.entryId);
      if (e.status === 'retired') throw new LibraryError('invalid-state', `${e.entryId} is already retired.`);
      Object.assign(e, { status: 'retired', retired: { by: ctx.actor, at, reason }, updatedBy: ctx.actor, updatedAt: at });
      return { result: { entryId: e.entryId }, details: { entryId: e.entryId, revision: e.currentRevision, reason } };
    });
  }
}

/** The instruction rules, shared with run-only resources. Refuses with an explained LibraryError. */
export function checkInstruction(title: string, rawBody: string, allowTicketValues: boolean): { content: { type: 'instruction'; title: string; body: string }; warnings: string[] } {
  const t = title.trim();
  if (!t) throw new LibraryError('invalid-input', 'An instruction needs a title.');
  if (t.length > LIBRARY_LIMITS.maxTitleChars) throw new LibraryError('invalid-input', `The title has ${t.length} characters; at most ${LIBRARY_LIMITS.maxTitleChars} are allowed.`);
  if (/[\u0000-\u001f\u007f]/.test(t)) throw new LibraryError('invalid-input', 'The title must be a single line of text.');
  const tp = textProblems(t, 0, allowTicketValues);
  if (tp.length) throw new LibraryError('invalid-input', `The title contains ${tp.join(', ')}. Entries must not contain credentials or personal data.`);
  const body = normalizeBody(rawBody);
  if (!body) throw new LibraryError('invalid-input', 'An instruction needs text.');
  const lint = lintInstruction(body, allowTicketValues);
  if (lint.errors.length) throw new LibraryError('invalid-input', lint.errors.join(' '));
  return { content: { type: 'instruction', title: t, body }, warnings: lint.warnings };
}

/** The retrieved-suite rules, shared with run-only resources. The content comes from the trusted provider, never from a request body. */
export function checkSuiteContent(ctx: { title?: string; content: AdoSuiteContent; url?: string | null }, fallbackTitle: string, allowTicketValues: boolean): SuiteContent {
  const parsed = AdoSuiteContent.safeParse(ctx.content);
  if (!parsed.success) throw new LibraryError('invalid-input', 'The suite content does not match the suite schema.');
  const content = parsed.data;
  const problems = suiteContentProblems(content, 0, allowTicketValues);
  if (problems.length) throw new LibraryError('invalid-input', `The retrieved suite cannot be stored: ${problems.map((p) => p.message).join(' ')}`);
  const title = (ctx.title ?? fallbackTitle).trim();
  if (!title) throw new LibraryError('invalid-input', 'A suite entry needs a title.');
  if (title.length > LIBRARY_LIMITS.maxTitleChars || /[\u0000-\u001f\u007f]/.test(title)) throw new LibraryError('invalid-input', `The title must be one line of at most ${LIBRARY_LIMITS.maxTitleChars} characters.`);
  const tp = textProblems(title, 0, allowTicketValues);
  if (tp.length) throw new LibraryError('invalid-input', `The title contains ${tp.join(', ')}. Entries must not contain credentials or personal data.`);
  let url: string | null = null;
  if (ctx.url) {
    const c = validateLinkUrl(ctx.url);
    if (!c.ok) throw new LibraryError('invalid-input', c.reason);
    url = c.url;
  }
  return { type: 'ado-suite', title, content, contentKey: suiteContentKey(content), url };
}
