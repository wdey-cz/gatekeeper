import { z } from 'zod';

export const DOSSIER_SCHEMA_VERSION = '1.0';

export const RetrievalStatus = z.enum([
  'full', // fetched with relations (expand All or Relations)
  'fields-only', // fetched with a field subset; relations unknown
  'referenced-not-fetched', // seen in a relation or listing but never fetched
  'error',
]);
export type RetrievalStatus = z.infer<typeof RetrievalStatus>;

export const ItemRole = z.enum([
  'root',
  'ancestor',
  'child',
  'direct-link',
  'depth-2',
  'beyond-depth',
  'suite-case',
  'search-candidate',
  'unlinked',
]);
export type ItemRole = z.infer<typeof ItemRole>;

export const RichText = z.object({
  /** Raw HTML exactly as returned by ADO (never rendered). */
  raw: z.string(),
  /** Deterministic plain-text normalization preserving list structure and tables. */
  text: z.string(),
});
export type RichText = z.infer<typeof RichText>;

export const Comment = z.object({
  id: z.number().int(),
  workItemId: z.number().int(),
  author: z.string().nullable(),
  createdDate: z.string().nullable(),
  modifiedDate: z.string().nullable(),
  body: RichText,
});
export type Comment = z.infer<typeof Comment>;

export const AttachmentRef = z.object({
  attachmentId: z.string(),
  fileName: z.string().nullable(),
  foundIn: z.string(),
  retrieved: z.literal(false),
  reason: z.string(),
});
export type AttachmentRef = z.infer<typeof AttachmentRef>;

export const TestStep = z.object({
  stepId: z.number().int(),
  type: z.string(),
  action: z.string(),
  expectedResult: z.string(),
});
export type TestStep = z.infer<typeof TestStep>;

export const WorkItemSnapshot = z.object({
  id: z.number().int().positive(),
  rev: z.number().int().nullable(),
  type: z.string().nullable(),
  title: z.string().nullable(),
  state: z.string().nullable(),
  product: z.string().nullable(),
  functionalArea: z.string().nullable(),
  areaPath: z.string().nullable(),
  iterationPath: z.string().nullable(),
  parentId: z.number().int().nullable(),
  tags: z.string().nullable(),
  commentCount: z.number().int().nullable(),
  description: RichText.nullable(),
  acceptanceCriteria: RichText.nullable(),
  steps: z.array(TestStep).nullable(),
  comments: z.array(Comment),
  commentsRetrieved: z.boolean(),
  attachments: z.array(AttachmentRef),
  fieldsPresent: z.array(z.string()),
  sourceUrl: z.string(),
  retrievalStatus: RetrievalStatus,
  role: ItemRole,
  depth: z.number().int().nullable(),
  discoveryPath: z.string().nullable(),
  notes: z.array(z.string()),
});
export type WorkItemSnapshot = z.infer<typeof WorkItemSnapshot>;

export const RelationEdge = z.object({
  fromId: z.number().int(),
  toId: z.number().int(),
  relationType: z.string(),
  rel: z.string(),
  discoveryPath: z.string(),
});
export type RelationEdge = z.infer<typeof RelationEdge>;

export const ArtifactLink = z.object({
  fromId: z.number().int(),
  name: z.string(),
  uri: z.string(),
});
export type ArtifactLink = z.infer<typeof ArtifactLink>;

export const SuiteRef = z.object({
  suiteId: z.number().int(),
  planId: z.number().int(),
  name: z.string(),
  suiteType: z.string().nullable(),
  parentSuiteId: z.number().int().nullable(),
  path: z.string(),
  casesListed: z.boolean(),
});
export type SuiteRef = z.infer<typeof SuiteRef>;

export const SuiteCase = z.object({
  testCaseId: z.number().int(),
  title: z.string().nullable(),
  suiteId: z.number().int(),
  planId: z.number().int(),
  testPointIds: z.array(z.number().int()),
  configurationIds: z.array(z.number().int()),
});
export type SuiteCase = z.infer<typeof SuiteCase>;

export const ExistingCoverageItem = z.object({
  testCaseId: z.number().int(),
  title: z.string().nullable(),
  state: z.string().nullable(),
  linkedToRoot: z.boolean(),
  linkTypes: z.array(z.string()),
  suites: z.array(z.object({ suiteId: z.number().int(), testPointIds: z.array(z.number().int()) })),
  stepsRetrieved: z.boolean(),
});
export type ExistingCoverageItem = z.infer<typeof ExistingCoverageItem>;

export const SearchCandidate = z.object({
  id: z.number().int(),
  title: z.string().nullable(),
  type: z.string().nullable(),
  state: z.string().nullable(),
  alreadyLinked: z.boolean(),
});
export type SearchCandidate = z.infer<typeof SearchCandidate>;

export const ExtractedScenario = z.object({
  ordinal: z.number().int(),
  title: z.string(),
  steps: z.array(z.string()),
});
export type ExtractedScenario = z.infer<typeof ExtractedScenario>;

export const ToolCallRecord = z.object({
  toolUseId: z.string(),
  name: z.string(),
  input: z.unknown(),
  isError: z.boolean(),
  spilled: z.boolean(),
  spillRead: z.boolean(),
  resultChars: z.number().int(),
  summary: z.string(),
});
export type ToolCallRecord = z.infer<typeof ToolCallRecord>;

export const Completeness = z.object({
  rootFetched: z.boolean(),
  rootCommentsComplete: z.boolean(),
  directLinksComplete: z.boolean(),
  ancestorsComplete: z.boolean(),
  testPlanFound: z.boolean(),
  suitesListed: z.boolean(),
  omittedIds: z.array(z.object({ id: z.number().int(), reason: z.string() })),
  complete: z.boolean(),
});
export type Completeness = z.infer<typeof Completeness>;

export const Dossier = z.object({
  schemaVersion: z.literal(DOSSIER_SCHEMA_VERSION),
  rootId: z.number().int().positive(),
  rootRevision: z.number().int().nullable(),
  retrievedAt: z.string(),
  items: z.array(WorkItemSnapshot),
  edges: z.array(RelationEdge),
  artifactLinks: z.array(ArtifactLink),
  rootScenarios: z.array(ExtractedScenario),
  testPlan: z.object({ planId: z.number().int(), rootSuiteId: z.number().int().nullable(), name: z.string() }).nullable(),
  suites: z.array(SuiteRef),
  suiteCases: z.array(SuiteCase),
  existingCoverage: z.array(ExistingCoverageItem),
  searchCandidates: z.array(SearchCandidate),
  toolCalls: z.array(ToolCallRecord),
  retrievalWarnings: z.array(z.string()),
  completeness: Completeness,
});
export type Dossier = z.infer<typeof Dossier>;
