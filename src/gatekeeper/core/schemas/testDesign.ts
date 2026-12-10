import { z } from 'zod';
import { SourceRef } from './analysis';

export const TEST_DESIGN_SCHEMA_VERSION = '1.0';

export const CaseCategory = z.enum([
  'positive', 'negative', 'boundary', 'state-transition', 'data-integrity', 'integration', 'permissions', 'regression',
]);
export const ExecutionFeasibility = z.enum(['UI', 'API', 'backend', 'manual', 'mixed', 'unknown']);
export const Disposition = z.enum(['new', 'reuse', 'extend']);
export const CoverageStatus = z.enum(['covered', 'partial', 'uncovered', 'blocked']);
export type CoverageStatus = z.infer<typeof CoverageStatus>;

export const TestDataItem = z.object({
  name: z.string().min(1),
  description: z.string().min(1).describe('What the data is and why the case needs it'),
  value: z.string().nullable().describe('Concrete value; null when it must be prepared. Sensitive data must use a <placeholder>'),
  source: z.enum(['ticket', 'synthetic', 'placeholder']).describe('ticket = value stated in a retrieved work item'),
  sensitive: z.boolean().describe('True for credentials, patient or personal data'),
});
export type TestDataItem = z.infer<typeof TestDataItem>;

export const CaseStep = z.object({
  action: z.string().min(1),
  expectedResult: z.string().describe('Observable result; empty string only for a pure setup/navigation action'),
});
export type CaseStep = z.infer<typeof CaseStep>;

export const TestCase = z.object({
  localCaseId: z.string().regex(/^TC-\d{3}$/).describe('TC-001, TC-002, ... in order'),
  title: z.string().min(1),
  objective: z.string().min(1),
  product: z.string().min(1),
  functionalArea: z.string().nullable(),
  priority: z.number().int().min(1).max(4).describe('ADO priority: 1 highest'),
  category: CaseCategory,
  preconditions: z.array(z.string().min(1)),
  testData: z.array(TestDataItem),
  steps: z.array(CaseStep).describe('Numbered action/expected pairs. May be empty only for disposition "reuse"'),
  sourceRefs: z.array(SourceRef),
  requirementIds: z.array(z.string().regex(/^REQ-\d{3}$/)),
  scenarioIds: z.array(z.string().regex(/^SCN-\d{2}$/)),
  executionFeasibility: ExecutionFeasibility,
  feasibilityNotes: z.string(),
  blockers: z.array(z.string().min(1)).describe('Preconditions that cannot currently be met; empty when not blocked'),
  disposition: Disposition,
  existingTestCaseIds: z.array(z.number().int().positive()).describe('Existing ADO test case IDs this reuses/extends; empty for new'),
  dispositionRationale: z.string().min(1).describe('Semantic comparison with existing cases (steps, not titles)'),
  assumptionDependencies: z.array(z.string().min(1)).describe('Non-empty marks the case as an assumption-dependent candidate'),
  status: z.literal('Not Executed'),
});
export type TestCase = z.infer<typeof TestCase>;

export const CoverageClaim = z.object({
  targetId: z.string().regex(/^(REQ-\d{3}|SCN-\d{2})$/),
  status: CoverageStatus,
  reason: z.string().min(1),
});
export type CoverageClaim = z.infer<typeof CoverageClaim>;

/** Structured output contract of the generation pass. */
export const TestDesign = z.object({
  schemaVersion: z.literal(TEST_DESIGN_SCHEMA_VERSION),
  rootId: z.number().int().positive(),
  rootRevision: z.number().int().nullable().describe('Revision of the root story in the source pack'),
  testCases: z.array(TestCase),
  coverage: z.array(CoverageClaim).describe('Exactly one entry per coverage target'),
  notes: z.array(z.string()),
});
export type TestDesign = z.infer<typeof TestDesign>;

export function testDesignJsonSchema(): Record<string, unknown> {
  const schema = z.toJSONSchema(TestDesign, { target: 'draft-2020-12' }) as Record<string, unknown>;
  delete schema.$schema;
  return schema;
}
