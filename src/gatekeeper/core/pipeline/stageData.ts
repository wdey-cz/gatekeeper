import { z } from 'zod';
import { CURRENT_COVERAGE_RULES } from '../validation/testDesign';
import { ResourceSnapshot } from '../resources/schema';
import { ClarificationContext } from '../review/clarifications';
import { Analysis, SourceRef } from '../schemas/analysis';
import { Dossier, type WorkItemSnapshot } from '../schemas/dossier';
import { Review } from '../schemas/review';
import { TestDesign } from '../schemas/testDesign';
import type { StageId } from './stages';

/**
 * The `data` of each stage's output, as the stage writes it and the next stage reads it. Each is a schema, so a stage output that
 * does not have this shape is refused when it is written and again when a later stage or a reader consumes it.
 *
 *   fetch             the story as Azure DevOps returned it (the dossier) and the frozen supplementary resources
 *   plan              the validated requirement analysis, with the clarification questions it raised
 *   library_analysis  which project knowledge is relevant (chunk choice for large documents) and what each question might match
 *   traceability      the requirements and scenarios the cases must cover, with their source references, and the Azure DevOps links
 *   test_generation   the validated test cases, the independent review, the coverage matrix and the case-to-requirement map
 */

const Issue = z.object({ severity: z.enum(['error', 'warning']), path: z.string(), message: z.string() });
export type StageIssue = z.infer<typeof Issue>;

export const Answer = z.object({ questionId: z.string().regex(/^Q-\d{2}$/), question: z.string().min(1).max(300), answer: z.string().min(1).max(1000) }).strict();
export type BoundAnswer = z.infer<typeof Answer>;

export const FetchData = z.object({
  dossier: Dossier,
  retrievalNotes: z.array(z.string().max(2000)).max(200),
  /** The supplementary resources frozen for this run (null: none applied). Every later stage uses exactly this copy. */
  resources: z.object({ snapshot: ResourceSnapshot.nullable() }).strict(),
  /**
   * The Review clarifications of the earlier run a person chose for this run (absent: none chosen). Frozen here, before any session uses
   * them, so the plan, design, repair and review sessions and every retry receive exactly this copy.
   */
  clarifications: ClarificationContext.optional(),
}).strict();
export type FetchData = z.infer<typeof FetchData>;

export const PlanData = z.object({
  analysis: Analysis,
  warnings: z.array(Issue),
  /** 0 for the first plan; 1 when the plan was written again with the user's answers. */
  round: z.number().int().min(0).max(1),
  answers: z.array(Answer).max(8),
  /** Questions the planner asked after it had been given answers; they are not asked again, the unknowns stay recorded. */
  questionsDiscarded: z.number().int().min(0),
}).strict();
export type PlanData = z.infer<typeof PlanData>;

export const QuestionMatch = z.object({ resourceId: z.string().min(1).max(40), title: z.string().max(400), type: z.string().max(40), score: z.number().int().min(1) }).strict();
export const OpenQuestion = z.object({
  questionId: z.string().regex(/^Q-\d{2}$/),
  question: z.string().min(1).max(300),
  why: z.string().min(1).max(300),
  relatedIds: z.array(z.string()),
  /** Project knowledge that shares wording with the question. A hint for the person; never an answer and never a reason to drop it. */
  possiblyAnsweredBy: z.array(QuestionMatch).max(3),
}).strict();
export type OpenQuestion = z.infer<typeof OpenQuestion>;

export const LibraryAnalysisData = z.object({
  /** The questions the user still has to answer (empty: nothing is missing, or they were answered). */
  questions: z.array(OpenQuestion).max(8),
  knowledge: z.array(z.object({
    resourceId: z.string().max(40), title: z.string().max(400), type: z.string().max(40), scope: z.string().max(20).nullable(), chars: z.number().int().min(0), stages: z.array(z.string()),
  }).strict()).max(60),
  excluded: z.array(z.object({ resourceId: z.string().max(40), revision: z.number().int(), reason: z.string().max(400) }).strict()).max(60),
  /** The chunks of large documents chosen for design and review (a record, not a copy of the documents). */
  retrieval: ResourceSnapshot.shape.retrieval,
}).strict();
export type LibraryAnalysisData = z.infer<typeof LibraryAnalysisData>;

export const TraceabilityData = z.object({
  ruleSet: z.literal('traceability-2'),
  coverageRules: z.union([z.literal(1), z.literal(2)]),
  rootId: z.number().int().positive(),
  rootRevision: z.number().int().nullable(),
  /** The requirements and scenarios the test cases have to cover. */
  targets: z.array(z.object({
    targetId: z.string().min(1).max(20),
    kind: z.enum(['scenario', 'requirement']),
    classification: z.string().max(20).nullable(),
    scope: z.string().max(10).nullable(),
    inDenominator: z.boolean(),
    sourceRefs: z.array(SourceRef),
  }).strict()).max(500),
  /** What Azure DevOps linked to the story, as fetched: the traceability the cases are published against. */
  ado: z.object({
    linkedItems: z.array(z.object({ id: z.number().int().positive(), type: z.string().nullable(), role: z.string(), relation: z.string().nullable() }).strict()).max(500),
    existingTestCaseIds: z.array(z.number().int().positive()).max(500),
    linkedToRootTestCaseIds: z.array(z.number().int().positive()).max(500),
  }).strict(),
}).strict();
export type TraceabilityData = z.infer<typeof TraceabilityData>;

const Coverage = z.object({ schemaVersion: z.string(), rootId: z.number().int(), rootRevision: z.number().int().nullable(), targets: z.array(z.object({ targetId: z.string() }).passthrough()) }).passthrough();

export const TestGenerationData = z.object({
  design: TestDesign,
  designWarnings: z.array(Issue),
  attempts: z.array(z.object({ attempt: z.number().int().min(1), repair: z.boolean(), valid: z.boolean(), errors: z.number().int().min(0), warnings: z.number().int().min(0) }).strict()).min(1).max(10),
  review: Review,
  reviewWarnings: z.array(Issue),
  coverage: Coverage,
  /** The case-to-requirement map (see output/traceability.ts), built after the cases exist. */
  requirementMap: z.record(z.string(), z.unknown()),
  coverageRules: z.union([z.literal(1), z.literal(2)]),
  rootRevision: z.number().int().nullable(),
  /** Why a person must look closely, for example major review findings. Cases stay reviewable. */
  statusReasons: z.array(z.string().max(400)),
  sourcePack: z.object({ schemaVersion: z.string(), sha256: z.string().regex(/^[0-9a-f]{64}$/), chars: z.number().int().min(0), limitations: z.array(z.string()) }).strict(),
}).strict();
export type TestGenerationData = z.infer<typeof TestGenerationData>;

/** The validator of each stage's data, handed to the run store, which refuses an output that does not pass. */
export const STAGE_SCHEMAS: Record<StageId, z.ZodType> = {
  fetch: FetchData, plan: PlanData, library_analysis: LibraryAnalysisData, traceability: TraceabilityData, test_generation: TestGenerationData,
};
export const validateStageData = (stage: StageId) => (data: unknown): void => { STAGE_SCHEMAS[stage].parse(data); };

export const CURRENT_RULES = CURRENT_COVERAGE_RULES;

// ------------------------------------------------------------------ the fetch session's own (small) output

/** What the fetch session returns besides the tool results the backend harvests: only its own notes. Everything else is ignored. */
export const FetchSessionOutput = z.object({ retrievalNotes: z.array(z.string().max(2000)).max(200) });
export function fetchJsonSchema(): Record<string, unknown> {
  const schema = z.toJSONSchema(FetchSessionOutput, { target: 'draft-2020-12' }) as Record<string, unknown>;
  delete schema.$schema;
  return schema;
}
/** The notes the session reported, tolerating any other shape (the dossier is built from its tool calls, not from its claims). */
export function fetchNotes(structured: unknown): string[] {
  const notes = (structured as { retrievalNotes?: unknown } | null)?.retrievalNotes;
  return Array.isArray(notes) ? notes.filter((n): n is string => typeof n === 'string').map((n) => n.slice(0, 2000)).slice(0, 200) : [];
}

// ------------------------------------------------------------------ the story as the plan session reads it

/**
 * The fetched story for the (tool-less) plan session: the root story first, then every other fetched item, with long text cut to
 * `maxFieldChars` and, when the whole is still over `maxPackChars`, the bodies of the most distant items dropped first. The cuts
 * are listed, never silent. The root story is never reduced.
 */
export function dossierPack(dossier: Dossier, limits: { maxFieldChars: number; maxPackChars: number }) {
  const omissions: string[] = [];
  const clip = (text: string | null | undefined, what: string): string | null => {
    if (text === null || text === undefined) return null;
    if (text.length <= limits.maxFieldChars) return text;
    omissions.push(`${what} was cut to ${limits.maxFieldChars} characters`);
    return `${text.slice(0, limits.maxFieldChars)} …[cut]`;
  };
  const item = (i: WorkItemSnapshot, body: boolean) => ({
    id: i.id, rev: i.rev, type: i.type, title: i.title, state: i.state, role: i.role, relationshipPath: i.discoveryPath, product: i.product, functionalArea: i.functionalArea,
    tags: i.tags, retrievalStatus: i.retrievalStatus,
    description: body ? clip(i.description?.text, `work item ${i.id} description`) : null,
    acceptanceCriteria: body ? clip(i.acceptanceCriteria?.text, `work item ${i.id} acceptance criteria`) : null,
    // Author names are not needed to plan or design tests.
    comments: body ? i.comments.map((c) => ({ commentId: c.id, createdDate: c.createdDate, text: clip(c.body.text, `comment ${c.id}`) ?? '' })) : [],
    testSteps: body && i.steps ? i.steps.map((s, n) => ({ step: n + 1, action: s.action, expectedResult: s.expectedResult })) : null,
    attachments: i.attachments.map((a) => a.fileName),
  });
  const root = dossier.items.find((i) => i.id === dossier.rootId);
  const others = dossier.items.filter((i) => i.id !== dossier.rootId);
  const build = (bodies: number) => ({
    rootId: dossier.rootId, rootRevision: dossier.rootRevision,
    story: root ? item(root, true) : null,
    explicitScenarios: dossier.rootScenarios,
    items: others.map((i, n) => item(i, n < bodies)),
    existingTestCases: dossier.existingCoverage.map((e) => ({ testCaseId: e.testCaseId, title: e.title, state: e.state, linkedToRoot: e.linkedToRoot, stepsRetrieved: e.stepsRetrieved })),
    widerSearchCandidates: dossier.searchCandidates.filter((s) => !s.alreadyLinked).map((s) => ({ id: s.id, title: s.title, type: s.type })),
    completeness: dossier.completeness,
    retrievalWarnings: dossier.retrievalWarnings,
    omissions,
  });
  let bodies = others.length;
  let pack = build(bodies);
  while (JSON.stringify(pack).length > limits.maxPackChars && bodies > 0) {
    bodies = Math.max(0, bodies - Math.max(1, Math.floor(bodies / 4)));
    omissions.length = 0;
    pack = build(bodies);
    if (bodies < others.length) omissions.push(`the bodies of ${others.length - bodies} of the most distant related items were left out to fit the size limit`);
  }
  return pack;
}
