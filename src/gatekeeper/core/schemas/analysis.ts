import { z } from 'zod';

export const ANALYSIS_SCHEMA_VERSION = '1.0';

export const Classification = z.enum(['explicit', 'derived', 'assumed', 'unknown']);
export type Classification = z.infer<typeof Classification>;

export const SourceRef = z.object({
  workItemId: z.number().int().positive(),
  field: z.string().min(1).describe('ADO field reference name, or "Comment" / "Relations"'),
  section: z.string().nullable().describe('Section heading or list position inside the field, if any'),
  commentId: z.number().int().nullable().describe('Required when field is "Comment"'),
});
export type SourceRef = z.infer<typeof SourceRef>;

export const Statement = z.object({
  text: z.string().min(1),
  classification: Classification,
  sourceRefs: z.array(SourceRef),
});
export type Statement = z.infer<typeof Statement>;

export const Requirement = z.object({
  localId: z.string().regex(/^REQ-\d{3}$/),
  classification: Classification,
  text: z.string().min(1),
  sourceRefs: z.array(SourceRef),
  scope: z.enum(['in', 'out', 'unclear']),
  scenarioIds: z.array(z.string()),
});
export type Requirement = z.infer<typeof Requirement>;

export const ScenarioStep = z.object({
  keyword: z.enum(['Given', 'When', 'Then', 'And', 'But']),
  text: z.string().min(1),
});

export const Scenario = z.object({
  scenarioId: z.string().regex(/^SCN-\d{2}$/),
  title: z.string().min(1),
  steps: z.array(ScenarioStep),
  sourceRefs: z.array(SourceRef),
});
export type Scenario = z.infer<typeof Scenario>;

export const Conflict = z.object({
  description: z.string().min(1),
  sourceRefs: z.array(SourceRef),
  suggestedResolution: z.string().nullable(),
});

export const CoverageAssessment = z.object({
  testCaseId: z.number().int().positive(),
  title: z.string(),
  relationship: z.string().describe('How the case relates to the story, e.g. child-linked or in candidate suite'),
  coversScenarioIds: z.array(z.string()),
  assessment: z.string().describe('What the case covers, judged from its steps'),
});

export const SuiteCandidateAssessment = z.object({
  suiteId: z.number().int().positive(),
  name: z.string(),
  confidence: z.enum(['high', 'medium', 'low']),
  rationale: z.string(),
});

export const RelatedContext = z.object({
  workItemId: z.number().int().positive(),
  relevance: z.enum(['high', 'medium', 'low', 'none']),
  summary: z.string(),
});

/**
 * A question for the person who wrote or owns the story, asked only when the answer is needed to design correct test cases and
 * the sources do not give it. Plain language: it is shown to a QA engineer on the Generate page.
 */
export const ClarificationQuestion = z.object({
  questionId: z.string().regex(/^Q-\d{2}$/),
  question: z.string().min(1).max(300).describe('One short question in everyday QA language; no ticket jargon, IDs or technical terms'),
  why: z.string().min(1).max(300).describe('Why the answer is needed, in one short sentence'),
  relatedIds: z.array(z.string()).describe('The REQ-nnn or SCN-nn IDs it relates to (shown only to the backend)'),
});
export type ClarificationQuestion = z.infer<typeof ClarificationQuestion>;

/** Structured output contract the runtime agent returns through --json-schema. */
export const Analysis = z.object({
  schemaVersion: z.literal(ANALYSIS_SCHEMA_VERSION),
  rootId: z.number().int().positive(),
  rootRevision: z.number().int().nullable(),
  rootType: z.string().nullable(),
  product: z.string().nullable(),
  businessObjective: Statement,
  currentBehavior: z.array(Statement),
  requestedBehavior: z.array(Statement),
  scenarios: z.array(Scenario),
  requirements: z.array(Requirement),
  inScope: z.array(Statement),
  outOfScope: z.array(Statement),
  dependencies: z.array(Statement),
  impactedAreas: z.array(Statement),
  regressionRisks: z.array(Statement),
  conflicts: z.array(Conflict),
  assumptions: z.array(Statement),
  unknowns: z.array(Statement),
  relatedContext: z.array(RelatedContext),
  existingCoverage: z.array(CoverageAssessment),
  suiteCandidates: z.array(SuiteCandidateAssessment),
  summary: z.string().min(1),
  retrievalNotes: z.array(z.string()),
  /** At most eight questions; empty when nothing blocks sound test design. Absent in analyses made before clarification existed. */
  // Optional with no default, so an analysis without questions (every earlier one) parses to exactly what it was.
  questions: z.array(ClarificationQuestion).max(8).optional(),
});
export type Analysis = z.infer<typeof Analysis>;

/** JSON Schema handed to `claude --json-schema`, generated from the same Zod definition. */
export function analysisJsonSchema(): Record<string, unknown> {
  const schema = z.toJSONSchema(Analysis, { target: 'draft-2020-12' }) as Record<string, unknown>;
  delete schema.$schema;
  return schema;
}
