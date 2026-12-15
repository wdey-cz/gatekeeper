import { z } from 'zod';
import { KNOWLEDGE_PATH, PROJECT_ID } from '../../projects/schema';

/**
 * Milestone R.8B-B1: shared supplementary resources. A resource is human-provided context for one story
 * (a manual instruction, or a reference to a registered project knowledge file). It is stored and
 * revisioned under `<artifactRoot>/<storyId>/resources/`, reviewed by an authorized reviewer, selected
 * explicitly, and frozen into an immutable snapshot for every run or plan that uses it.
 *
 * A resource is untrusted prompt context. It never authorizes anything, never changes the target story,
 * discovery, destinations or tool profiles, and is never ticket evidence or coverage.
 */

export const RESOURCE_SCHEMA_VERSION = '1.0';
export const RESOURCE_SNAPSHOT_SCHEMA_VERSION = '1.0';
/** Reference library runs (GateKeeper V2 Stage 3) record their snapshot as 1.1: additive entry kinds and scopes. */
export const LIBRARY_SNAPSHOT_SCHEMA_VERSION = '1.1';
/** A snapshot that holds a chunked (large) document is recorded as 1.2: additive `chunked` entries and an optional `retrieval` record. */
export const CHUNKED_SNAPSHOT_SCHEMA_VERSION = '1.2';
export const SNAPSHOT_SCHEMA_VERSIONS = [RESOURCE_SNAPSHOT_SCHEMA_VERSION, LIBRARY_SNAPSHOT_SCHEMA_VERSION, CHUNKED_SNAPSHOT_SCHEMA_VERSION] as const;
export const RESOURCE_ID = /^SR-\d{4}$/;
const Hex = z.string().regex(/^[0-9a-f]{64}$/);
const Actor = z.string().regex(/^[\w .@'-]{1,100}$/);

/** The stages a resource can apply to, in canonical order. Execution itself is never a resource stage. */
export const RESOURCE_STAGES = ['analysis', 'generation', 'review', 'execution-planning'] as const;
export const ResourceStage = z.enum(RESOURCE_STAGES);
export type ResourceStage = z.infer<typeof ResourceStage>;

/** Functional: manual instructions and knowledge references (R.8B-B1); existing ADO test suites (R.8B-B2). */
export const RESOURCE_TYPES = ['manual-instruction', 'project-knowledge', 'ado-suite', 'external-document'] as const;
export const ResourceType = z.enum(RESOURCE_TYPES);
export type ResourceType = z.infer<typeof ResourceType>;

/** Planned types: listed for display only. There is no form, route or retrieval for them (none since R.8B-B3). */
export const PLANNED_RESOURCE_TYPES: ReadonlyArray<{ type: string; label: string; milestone: string }> = [];

/**
 * Server-side limits (fixed; no settings). Content over a limit is refused, never truncated. A run whose
 * selected resources exceed a stage limit refuses to start rather than dropping content.
 */
export const RESOURCE_LIMITS = {
  /** Resources per story that are not retired. */
  maxResources: 25,
  maxTitleChars: 120,
  maxInstructionChars: 8000,
  /** Selected, accepted resources that apply to one stage. */
  maxSelectedPerStage: 8,
  /** Total resource text that one stage may receive (manual instructions and knowledge references). */
  maxStageChars: 48_000,
  maxNoteChars: 1000,
  minReasonChars: 10,
} as const;

/**
 * Stages, unique and in canonical order. Generation and independent review always see the same
 * evidence, so a resource applies to both or to neither (generation also covers repair attempts).
 */
export const Stages = z.array(ResourceStage).min(1).max(RESOURCE_STAGES.length)
  .refine((s) => new Set(s).size === s.length, 'stages must be unique')
  .refine((s) => s.every((x, i) => i === 0 || RESOURCE_STAGES.indexOf(s[i - 1]) < RESOURCE_STAGES.indexOf(x)), 'stages must be in canonical order')
  .refine((s) => s.includes('generation') === s.includes('review'), 'generation and independent review share one evidence set: select both or neither');

/**
 * R.8B-B2: bounds for existing Azure DevOps test suite resources (fixed; no settings). They sit inside the
 * global per-stage budget (maxStageChars), which is unchanged. Over a bound, the operation is refused and
 * nothing is truncated; a suite with more members than are described says so.
 */
export const SUITE_LIMITS = {
  /** Suite members described (title, state, revision) per discovery: one work item batch request. */
  maxDescribedCases: 200,
  /** Test cases selected into one suite resource. */
  maxCasesPerResource: 10,
  /** Normalized text of one case in the rendered resource. */
  maxCaseChars: 6000,
  /** The rendered resource (half of the per-stage budget, so a stage can still hold other resources). */
  maxResourceChars: 24_000,
  /** Raw provider text (HTML description, steps and parameter XML) processed in one retrieval. */
  maxRawChars: 400_000,
} as const;

export const canonicalStages = (stages: readonly string[]): ResourceStage[] => RESOURCE_STAGES.filter((s) => stages.includes(s));

const AdoId = z.number().int().positive();
const OneLine = (max: number) => z.string().max(max).regex(/^[^\u0000-\u001f\u007f]*$/);

/** R.8B-B2: where a suite resource came from (typed provider metadata, immutable for a revision). */
export const AdoSuiteSource = z.object({
  provider: z.literal('azure-devops'),
  organization: OneLine(100).min(1),
  project: OneLine(200).min(1),
  planId: AdoId,
  planName: OneLine(300).min(1),
  suiteId: AdoId,
  suiteName: OneLine(300),
  /** The suite path recorded at retrieval ("Root > Parent > Suite"); not proof of the current hierarchy. */
  suitePath: OneLine(2000),
  suiteType: OneLine(60),
}).strict();
export type AdoSuiteSource = z.infer<typeof AdoSuiteSource>;

export const AdoSuiteStep = z.object({
  stepId: z.number().int().nonnegative(),
  kind: z.enum(['action', 'validate', 'unknown']),
  action: z.string(),
  expectedResult: z.string(),
}).strict();

/** One selected test case, normalized deterministically (HTML to text, steps parsed; nothing fetched or followed). */
export const AdoSuiteCase = z.object({
  testCaseId: AdoId,
  revision: AdoId,
  title: OneLine(1000),
  state: OneLine(100).nullable(),
  description: z.string(),
  steps: z.array(AdoSuiteStep),
  /** Informational notes (for example: no steps recorded, embedded images not retrieved). */
  notes: z.array(z.string().max(300)),
}).strict();
export type AdoSuiteCase = z.infer<typeof AdoSuiteCase>;

export const AdoSuiteContent = z.object({
  type: z.literal('ado-suite'),
  /** Rendering format of the text sessions receive (renderSuiteText); frozen so historical text is reproducible. */
  format: z.literal(1),
  source: AdoSuiteSource,
  retrievedAt: z.string(),
  cases: z.array(AdoSuiteCase).min(1).max(SUITE_LIMITS.maxCasesPerResource)
    .refine((c) => c.every((x, i) => i === 0 || c[i - 1].testCaseId < x.testCaseId), 'cases must be unique and in ascending ID order'),
  /** Only complete retrievals are stored: shared steps, parameters, unreadable steps or missing cases are refused. */
  complete: z.literal(true),
}).strict();
export type AdoSuiteContent = z.infer<typeof AdoSuiteContent>;

/**
 * R.8B-B3: bounds for external document resources (fixed; no settings). A document is ingested whole or not at
 * all: over a bound it is refused with an explanation, never truncated, split or summarized. The rendered
 * resource uses the same budget as a suite resource (half of maxStageChars, which is unchanged).
 */
export const DOCUMENT_LIMITS = {
  /** Uploaded file size (sent base64 inside the existing 2 MB JSON request limit). */
  maxUploadBytes: 1_048_576,
  /** Azure DevOps Wiki page response body (read incrementally and refused beyond this). */
  maxProviderBytes: 1_048_576,
  /** The rendered resource (attribution, provenance and the whole normalized document). */
  maxResourceChars: 24_000,
  /** Wall-clock time to read one document (checked between pages, parts and worksheets). */
  maxReadMs: 15_000,
  /** DOCX and XLSX archives: entries, bytes per entry and in total after decompression, and compression ratio. */
  maxArchiveEntries: 1_000,
  maxEntryBytes: 16 * 1_048_576,
  maxDecompressedBytes: 32 * 1_048_576,
  maxCompressionRatio: 200,
  /** PDF pages read (all pages are read; a longer PDF is refused). */
  maxPdfPages: 300,
  /** XLSX non-empty cells across all worksheets. */
  maxCells: 50_000,
  maxNameChars: 200,
  /**
   * Library and run-only documents longer than maxResourceChars are accepted whole, up to this many characters of document
   * text, and are given to sessions as chunks (outline plus relevant chunks), or whole in large-context mode. Never truncated:
   * a longer document is refused.
   */
  maxChunkedChars: 500_000,
  /** ZIP uploads: files read from one archive (a .zip upload holds folders of JSON and text files). */
  maxZipFiles: 1_000,
} as const;

/**
 * Large-context mode (GATEKEEPER_LARGE_CONTEXT=true, for a 1M-token model): analysis, design and review receive library and
 * run-only documents whole up to `wholeChars` (rendered), and each stage may receive up to `stageChars` of reference text.
 * Execution sessions receive the parts of the run's documents their approved cases refer to, up to `executionChars`.
 * Without it, documents above maxResourceChars are chunked as before and the stage budget is maxStageChars.
 */
export const LARGE_CONTEXT_LIMITS = { wholeChars: 510_000, stageChars: 600_000, executionChars: 150_000 } as const;
export const EXECUTION_REFERENCE_CHARS = 48_000;

export const DOCUMENT_FORMATS = ['txt', 'markdown', 'pdf', 'docx', 'xlsx', 'json', 'zip'] as const;
export type DocumentFormat = (typeof DOCUMENT_FORMATS)[number];

/** A local upload: only a sanitized display name and the original file's hash are kept (never a path or the file). */
export const DocumentUploadSource = z.object({
  kind: z.literal('upload'),
  fileName: OneLine(DOCUMENT_LIMITS.maxNameChars).min(1),
  fileSha256: Hex,
  bytes: z.number().int().positive().max(DOCUMENT_LIMITS.maxUploadBytes),
  importedAt: z.string(),
}).strict();
/** One explicitly selected page of an Azure DevOps Wiki of the configured organization and project. */
export const DocumentWikiSource = z.object({
  kind: z.literal('ado-wiki'),
  provider: z.literal('azure-devops'),
  organization: OneLine(100).min(1),
  project: OneLine(200).min(1),
  wikiId: OneLine(100).min(1),
  wikiName: OneLine(200),
  pageId: AdoId,
  pagePath: OneLine(2000),
  /** The page ETag at retrieval, when Azure DevOps returned one. */
  version: OneLine(200).nullable(),
  retrievedAt: z.string(),
}).strict();
export const DocumentSource = z.discriminatedUnion('kind', [DocumentUploadSource, DocumentWikiSource]);
export type DocumentSource = z.infer<typeof DocumentSource>;

export const ExternalDocumentContent = z.object({
  type: z.literal('external-document'),
  /** Rendering format of the text sessions receive (renderDocumentText); frozen so historical text is reproducible. */
  format: z.literal(1),
  document: z.object({
    format: z.enum(DOCUMENT_FORMATS),
    name: OneLine(DOCUMENT_LIMITS.maxNameChars).min(1),
    /** Reader and its normalization version, for example "docx-1" or "pdfjs-dist@6.5.438/text-1". */
    reader: OneLine(80).min(1),
  }).strict(),
  source: DocumentSource,
  /** The whole normalized document text. */
  text: z.string().min(1).max(DOCUMENT_LIMITS.maxChunkedChars),
  /** Reading limitations (for example: images not interpreted, formulas not evaluated). */
  notes: z.array(z.string().max(300)).max(20),
  complete: z.literal(true),
}).strict();
export type ExternalDocumentContent = z.infer<typeof ExternalDocumentContent>;

export const ResourceContent = z.discriminatedUnion('type', [
  z.object({ type: z.literal('manual-instruction'), text: z.string().min(1).max(RESOURCE_LIMITS.maxInstructionChars) }).strict(),
  /** A registered knowledge file of the project profile, identified by its profile path and pinned by its hash. */
  z.object({ type: z.literal('project-knowledge'), path: z.string().regex(KNOWLEDGE_PATH), sha256: Hex, bytes: z.number().int().positive() }).strict(),
  /** R.8B-B2: selected cases retrieved from an existing static suite of the configured plan, frozen for review. */
  AdoSuiteContent,
  /** R.8B-B3: one whole uploaded document or Azure DevOps Wiki page, normalized and frozen for review. */
  ExternalDocumentContent,
]);
export type ResourceContent = z.infer<typeof ResourceContent>;

/** One write-once revision (`revisions/<resourceId>.r<NNNN>.json`). */
export const ResourceRevision = z.object({
  schemaVersion: z.literal(RESOURCE_SCHEMA_VERSION),
  project: z.string().regex(PROJECT_ID),
  storyId: z.number().int().positive(),
  resourceId: z.string().regex(RESOURCE_ID),
  revision: z.number().int().positive(),
  title: z.string().min(1).max(RESOURCE_LIMITS.maxTitleChars),
  stages: Stages,
  content: ResourceContent,
  /** hashOf({ title, content }): what a reviewer accepts (the stages are bound separately). */
  contentSha256: Hex,
  createdBy: Actor,
  createdAt: z.string(),
  basedOnRevision: z.number().int().positive().nullable(),
}).strict();
export type ResourceRevision = z.infer<typeof ResourceRevision>;

/** What an acceptance (or rejection) binds: any change to one of these needs a new review. */
export const ReviewBinding = z.object({
  project: z.string().regex(PROJECT_ID),
  storyId: z.number().int().positive(),
  resourceId: z.string().regex(RESOURCE_ID),
  revision: z.number().int().positive(),
  contentSha256: Hex,
  stages: Stages,
}).strict();
export type ReviewBinding = z.infer<typeof ReviewBinding>;

export const ResourceReview = z.object({
  decision: z.enum(['accepted', 'rejected']),
  binding: ReviewBinding,
  by: Actor,
  at: z.string(),
  note: z.string().max(RESOURCE_LIMITS.maxNoteChars).nullable(),
}).strict();
export type ResourceReview = z.infer<typeof ResourceReview>;

export const ResourceStatus = z.enum(['draft', 'accepted', 'rejected', 'retired']);
export type ResourceStatus = z.infer<typeof ResourceStatus>;

export const ResourceEntry = z.object({
  resourceId: z.string().regex(RESOURCE_ID),
  type: ResourceType,
  currentRevision: z.number().int().positive(),
  /** Mirrors of the current revision (verified against the revision file on every read). */
  title: z.string(),
  stages: Stages,
  contentSha256: Hex,
  status: ResourceStatus,
  /** Explicit human selection for new runs. Effective only while the current revision is accepted. */
  selected: z.boolean(),
  /** The review of the current revision (null for a draft). */
  review: ResourceReview.nullable(),
  retired: z.object({ by: Actor, at: z.string(), reason: z.string() }).strict().nullable(),
  createdBy: Actor,
  createdAt: z.string(),
  updatedBy: Actor,
  updatedAt: z.string(),
}).strict();
export type ResourceEntry = z.infer<typeof ResourceEntry>;

/** `collection.json`: the story's resource collection (atomic writes, expected revisions, audit chain). */
export const ResourceCollection = z.object({
  schemaVersion: z.literal(RESOURCE_SCHEMA_VERSION),
  project: z.string().regex(PROJECT_ID),
  storyId: z.number().int().positive(),
  revision: z.number().int().positive(),
  createdAt: z.string(),
  updatedAt: z.string(),
  nextNumber: z.number().int().positive(),
  resources: z.array(ResourceEntry),
}).strict();
export type ResourceCollection = z.infer<typeof ResourceCollection>;

// ---------------------------------------------------------------- immutable snapshots

export const SnapshotSource = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('manual-instruction'), author: Actor }).strict(),
  z.object({ kind: z.literal('project-knowledge'), path: z.string().regex(KNOWLEDGE_PATH), sha256: Hex, bytes: z.number().int().positive() }).strict(),
  /** R.8B-B2: the recorded provider provenance (never a live reference). */
  z.object({
    kind: z.literal('ado-suite'), organization: z.string(), project: z.string(), planId: AdoId, suiteId: AdoId, suitePath: z.string(), retrievedAt: z.string(),
    cases: z.array(z.object({ testCaseId: AdoId, revision: AdoId }).strict()),
  }).strict(),
  /** R.8B-B3: the recorded document provenance (never a live reference). */
  z.object({ kind: z.literal('external-document'), format: z.enum(DOCUMENT_FORMATS), name: z.string(), reader: z.string(), source: DocumentSource }).strict(),
  /** Stage 3: a reference-library link. Shown to sessions as a reference only; it is never fetched. */
  z.object({ kind: z.literal('reference-link'), key: z.string(), url: z.string() }).strict(),
]);

/** Snapshot entries can come from the per-story store (SR-nnnn), the project library or a run-only attachment. */
export const SNAPSHOT_RESOURCE_ID = /^(SR|LNK|INS|DOC|SUITE|TMP)-\d{4}$/;
export const SnapshotType = z.enum([...RESOURCE_TYPES, 'reference-link']);
export const SnapshotScope = z.enum(['library', 'run-only']);
export type SnapshotScope = z.infer<typeof SnapshotScope>;
const SnapshotBinding = ReviewBinding.extend({ resourceId: z.string().regex(SNAPSHOT_RESOURCE_ID) }).strict();

/** One frozen resource: exactly the text a session received, with its revision and review binding. */
/** A large document's chunk map (chunker-1): consecutive, hashed spans of the document body inside `text`. */
export const SnapshotChunked = z.object({
  version: z.literal('chunker-1'),
  bodyStart: z.number().int().nonnegative(),
  bodyChars: z.number().int().positive(),
  chunks: z.array(z.object({ index: z.number().int().nonnegative(), start: z.number().int().nonnegative(), end: z.number().int().positive(), label: z.string().max(100), sha256: Hex }).strict()).min(2).max(400),
}).strict();
export type SnapshotChunked = z.infer<typeof SnapshotChunked>;

/** What the generation, repair and review sessions received of the run's chunked documents (recorded once, shared by all three). */
export const SnapshotRetrieval = z.object({
  version: z.literal('bm25-1'),
  stage: z.literal('generation'),
  querySha256: Hex,
  budgetChars: z.number().int().positive(),
  usedChars: z.number().int().nonnegative(),
  selected: z.array(z.object({ resourceId: z.string().regex(SNAPSHOT_RESOURCE_ID), revision: z.number().int().positive(), chunks: z.array(z.number().int().nonnegative()).max(400) }).strict()),
  omitted: z.array(z.object({ resourceId: z.string().regex(SNAPSHOT_RESOURCE_ID), revision: z.number().int().positive(), chunks: z.array(z.number().int().nonnegative()).max(400) }).strict()),
}).strict();
export type SnapshotRetrieval = z.infer<typeof SnapshotRetrieval>;

export const SnapshotEntry = z.object({
  resourceId: z.string().regex(SNAPSHOT_RESOURCE_ID),
  revision: z.number().int().positive(),
  type: SnapshotType,
  title: z.string(),
  stages: Stages,
  contentSha256: Hex,
  source: SnapshotSource,
  /** Absent for per-story resources (the historical shape). Present for library and run-only entries. */
  scope: SnapshotScope.optional(),
  review: z.object({ by: Actor, at: z.string(), binding: SnapshotBinding }).strict(),
  text: z.string(),
  chars: z.number().int().nonnegative(),
  /** Present only for a large document: `text` then holds the whole document and this maps its chunks. */
  chunked: SnapshotChunked.optional(),
}).strict();
export type SnapshotEntry = z.infer<typeof SnapshotEntry>;

export const SnapshotExclusion = z.object({ resourceId: z.string().regex(SNAPSHOT_RESOURCE_ID), revision: z.number().int().positive(), reason: z.string() }).strict();
export type SnapshotExclusion = z.infer<typeof SnapshotExclusion>;

/**
 * `resources-snapshot.json` in a run folder: the resources a run used, frozen at its start. Written only
 * when at least one selected resource applied to the run; listed (and hashed) in the run manifest.
 */
export const ResourceSnapshot = z.object({
  schemaVersion: z.enum(SNAPSHOT_SCHEMA_VERSIONS),
  kind: z.literal('supplementary-resource-snapshot'),
  project: z.string().regex(PROJECT_ID),
  storyId: z.number().int().positive(),
  runId: z.string().regex(/^[0-9TZ]+-[0-9a-f]{6}$/),
  createdAt: z.string(),
  /** Collection revision the snapshot was taken from (null: no collection). */
  collectionRevision: z.number().int().positive().nullable(),
  stagesRun: z.array(ResourceStage),
  resources: z.array(SnapshotEntry),
  excluded: z.array(SnapshotExclusion),
  /** hashOf(resources): the identity of the evidence. */
  digest: Hex,
  /** Present only when the run held chunked documents and reached generation (1.2). Not part of the digest. */
  retrieval: SnapshotRetrieval.optional(),
}).strict();
export type ResourceSnapshot = z.infer<typeof ResourceSnapshot>;

/** The manifest summary of a run's snapshot (absent: the run used no supplementary resources). */
export const ManifestResources = z.object({
  file: z.literal('resources-snapshot.json'),
  schemaVersion: z.enum(SNAPSHOT_SCHEMA_VERSIONS),
  digest: Hex,
  resources: z.number().int().nonnegative(),
  excluded: z.number().int().nonnegative(),
  byStage: z.record(z.string(), z.number().int().nonnegative()),
  /** Stage 3 source marker: entries from the project library and from run-only attachments. Absent for per-story runs. */
  scopes: z.object({ library: z.number().int().nonnegative(), runOnly: z.number().int().nonnegative() }).strict().optional(),
}).strict();
export type ManifestResources = z.infer<typeof ManifestResources>;

/**
 * Execution planning (`execution-plan.json` → `resourceContext`): the evidence inherited from the
 * generation run's snapshot plus the accepted planning resources selected when the plan was created.
 * Frozen for the plan's lifetime (regeneration reuses it); bound into every new approval.
 */
/** Stage 4: what the planner received of the large documents that were added for planning (chosen against the selected cases). */
export const PlanRetrieval = SnapshotRetrieval.extend({ stage: z.literal('execution-planning') }).strict();
export type PlanRetrieval = z.infer<typeof PlanRetrieval>;

export const PlanResourceContext = z.object({
  schemaVersion: z.literal(RESOURCE_SNAPSHOT_SCHEMA_VERSION),
  inherited: z.object({ runSnapshotDigest: Hex, resources: z.array(SnapshotEntry) }).strict().nullable(),
  additional: z.object({
    collectionRevision: z.number().int().positive().nullable(), resources: z.array(SnapshotEntry), excluded: z.array(SnapshotExclusion),
    /** Stage 4 (absent on earlier plans): the project library's collection revision and the retrieval record of added large documents. */
    libraryCollectionRevision: z.number().int().positive().nullable().optional(),
    retrieval: PlanRetrieval.optional(),
  }).strict().nullable(),
  /** hashOf({ inherited resources, additional resources }). */
  digest: Hex,
}).strict();
export type PlanResourceContext = z.infer<typeof PlanResourceContext>;
