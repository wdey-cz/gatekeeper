import { z } from 'zod';
import { PROJECT_ID } from '../../../projects/schema';
import { AdoSuiteContent, DOCUMENT_FORMATS, DOCUMENT_LIMITS, RESOURCE_LIMITS, Stages } from '../schema';

/**
 * The project knowledge store (GateKeeper V2, Stage 1; moved from references/ to project_knowledge/ in storage Stage A).
 *
 *   <repoRoot>/project_knowledge/<project>/wiki_links.txt      key=url, one per line (flat key-value)
 *   <repoRoot>/project_knowledge/<project>/instructions.md     appended entries (never rewritten)
 *   <repoRoot>/project_knowledge/<project>/test_suites.txt     flat key = value lines, SUITE-nnnn.rN.field = value
 *   <repoRoot>/project_knowledge/<project>/documents/<name>    original uploaded files, byte for byte
 *   <repoRoot>/project_knowledge/<project>/.library/           index.json, revisions/, audit.jsonl (integrity and review)
 *
 * The content files are the human-readable content. The index records, for every entry, a revision, a content
 * hash and its review. A file that no longer matches its recorded hash, or content that is not in the index, is
 * never effective. Presence of a resource in `project_knowledge/` does not make it available to the AI: only an
 * accepted, unchanged entry can be.
 */

export const LIBRARY_SCHEMA_VERSION = '1.0';
export const LIBRARY_FOLDER = 'project_knowledge';
export const LIBRARY_INDEX_FOLDER = '.library';
export const LINKS_FILE = 'wiki_links.txt';
export const INSTRUCTIONS_FILE = 'instructions.md';
export const SUITES_FILE = 'test_suites.txt';
export const DOCUMENTS_FOLDER = 'documents';

export const LIBRARY_ENTRY_TYPES = ['link', 'instruction', 'document', 'ado-suite'] as const;
export const LibraryEntryType = z.enum(LIBRARY_ENTRY_TYPES);
export type LibraryEntryType = z.infer<typeof LibraryEntryType>;

export const ENTRY_PREFIX = { link: 'LNK', instruction: 'INS', document: 'DOC', 'ado-suite': 'SUITE' } as const;
export type EntryPrefix = (typeof ENTRY_PREFIX)[LibraryEntryType];
export const ENTRY_ID = /^(LNK|INS|DOC|SUITE)-\d{4}$/;
export const LINK_KEY = /^[a-z0-9][a-z0-9_]{1,59}$/;

/** Fixed limits (no settings). Content over a limit is refused, never truncated. */
export const LIBRARY_LIMITS = {
  /** Entries that are not retired. */
  maxEntries: 100,
  maxTitleChars: 120,
  maxUrlChars: 2048,
  maxInstructionChars: RESOURCE_LIMITS.maxInstructionChars,
  maxNoteChars: 1000,
  minReasonChars: 10,
  /** Original documents (the per-file bound is the existing upload bound). */
  maxDocumentBytes: DOCUMENT_LIMITS.maxUploadBytes,
  maxDocumentBytesTotal: 20 * 1_048_576,
  maxDocuments: 50,
} as const;

const Hex = z.string().regex(/^[0-9a-f]{64}$/);
const Actor = z.string().regex(/^[\w .@'-]{1,100}$/);
const OneLine = (max: number) => z.string().max(max).regex(/^[^\u0000-\u001f\u007f]*$/);

export const LinkContent = z.object({ type: z.literal('link'), key: z.string().regex(LINK_KEY), url: z.string().min(8).max(LIBRARY_LIMITS.maxUrlChars) }).strict();
export const InstructionContent = z.object({ type: z.literal('instruction'), title: OneLine(LIBRARY_LIMITS.maxTitleChars).min(1), body: z.string().min(1).max(LIBRARY_LIMITS.maxInstructionChars) }).strict();
export const DocumentContent = z.object({
  type: z.literal('document'),
  fileName: OneLine(DOCUMENT_LIMITS.maxNameChars).min(1),
  format: z.enum(DOCUMENT_FORMATS),
  fileSha256: Hex,
  bytes: z.number().int().positive().max(LIBRARY_LIMITS.maxDocumentBytes),
}).strict();
export const SuiteContent = z.object({
  type: z.literal('ado-suite'),
  title: OneLine(LIBRARY_LIMITS.maxTitleChars).min(1),
  /** The reviewed retrieved content (frozen; a refresh makes a new revision). */
  content: AdoSuiteContent,
  /** suiteContentKey of `content`: the comparison key (it ignores the retrieval time). */
  contentKey: Hex,
  /** The URL the person pasted, kept as display text only. It is never parsed or fetched. */
  url: z.string().max(LIBRARY_LIMITS.maxUrlChars).nullable(),
}).strict();
export const LibraryContent = z.discriminatedUnion('type', [LinkContent, InstructionContent, DocumentContent, SuiteContent]);
export type LibraryContent = z.infer<typeof LibraryContent>;
export type SuiteContent = z.infer<typeof SuiteContent>;

/** What an entry's review binds. Any change to one of these needs a new review. */
export const LibraryBinding = z.object({
  project: z.string().regex(PROJECT_ID),
  entryId: z.string().regex(ENTRY_ID),
  revision: z.number().int().positive(),
  entryHash: Hex,
  stages: Stages,
}).strict();
export type LibraryBinding = z.infer<typeof LibraryBinding>;

export const LibraryReview = z.object({
  decision: z.enum(['accepted', 'rejected']),
  binding: LibraryBinding,
  by: Actor,
  at: z.string(),
  note: z.string().max(LIBRARY_LIMITS.maxNoteChars).nullable(),
}).strict();
export type LibraryReview = z.infer<typeof LibraryReview>;

export const LibraryStatus = z.enum(['pending', 'accepted', 'rejected', 'retired']);
export type LibraryStatus = z.infer<typeof LibraryStatus>;

/** One write-once revision, `.library/revisions/<ENTRY>.r<NNNN>.json`. */
export const LibraryRevision = z.object({
  schemaVersion: z.literal(LIBRARY_SCHEMA_VERSION),
  project: z.string().regex(PROJECT_ID),
  entryId: z.string().regex(ENTRY_ID),
  revision: z.number().int().positive(),
  stages: Stages,
  content: LibraryContent,
  /** hashOf(content). */
  entryHash: Hex,
  createdBy: Actor,
  createdAt: z.string(),
  basedOnRevision: z.number().int().positive().nullable(),
}).strict();
export type LibraryRevision = z.infer<typeof LibraryRevision>;

export const LibraryEntry = z.object({
  entryId: z.string().regex(ENTRY_ID),
  type: LibraryEntryType,
  currentRevision: z.number().int().positive(),
  /** Mirrors of the current revision (verified against the revision file on every read). */
  title: z.string(),
  stages: Stages,
  entryHash: Hex,
  status: LibraryStatus,
  review: LibraryReview.nullable(),
  retired: z.object({ by: Actor, at: z.string(), reason: z.string() }).strict().nullable(),
  createdBy: Actor,
  createdAt: z.string(),
  updatedBy: Actor,
  updatedAt: z.string(),
}).strict();
export type LibraryEntry = z.infer<typeof LibraryEntry>;

export const LibraryIndex = z.object({
  schemaVersion: z.literal(LIBRARY_SCHEMA_VERSION),
  project: z.string().regex(PROJECT_ID),
  revision: z.number().int().nonnegative(),
  createdAt: z.string(),
  updatedAt: z.string(),
  next: z.object({ LNK: z.number().int().positive(), INS: z.number().int().positive(), DOC: z.number().int().positive(), SUITE: z.number().int().positive() }).strict(),
  entries: z.array(LibraryEntry),
}).strict();
export type LibraryIndex = z.infer<typeof LibraryIndex>;

/** The title shown for an entry (a link's key, a document's file name). */
export function titleOf(c: LibraryContent): string {
  return c.type === 'link' ? c.key : c.type === 'document' ? c.fileName : c.title;
}
