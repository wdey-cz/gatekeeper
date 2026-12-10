import { z } from 'zod';
import { SourceRef } from './analysis';
import { CoverageStatus } from './testDesign';

export const REVIEW_SCHEMA_VERSION = '1.0';

export const FindingKind = z.enum([
  'missing-scenario', 'missing-requirement', 'unsupported-expected-result', 'unsupported-claim', 'duplicate',
  'non-observable', 'incorrect-disposition', 'incorrect-source-ref', 'feasibility', 'sensitive-data', 'other',
]);

export const ReviewFinding = z.object({
  findingId: z.string().regex(/^RV-\d{2}$/),
  kind: FindingKind,
  severity: z.enum(['major', 'minor', 'info']).describe('major = must be fixed before publication'),
  testCaseIds: z.array(z.string().regex(/^TC-\d{3}$/)),
  targetIds: z.array(z.string().regex(/^(REQ-\d{3}|SCN-\d{2})$/)),
  existingTestCaseIds: z.array(z.number().int().positive()),
  sourceRefs: z.array(SourceRef),
  description: z.string().min(1),
  correction: z.string().nullable().describe('Concrete proposed correction'),
});
export type ReviewFinding = z.infer<typeof ReviewFinding>;

export const CoverageVerdict = z.object({
  targetId: z.string().regex(/^(REQ-\d{3}|SCN-\d{2})$/),
  status: CoverageStatus,
  testCaseIds: z.array(z.string().regex(/^TC-\d{3}$/)),
  comment: z.string(),
});
export type CoverageVerdict = z.infer<typeof CoverageVerdict>;

/** Structured output contract of the independent review pass. */
export const Review = z.object({
  schemaVersion: z.literal(REVIEW_SCHEMA_VERSION),
  rootId: z.number().int().positive(),
  findings: z.array(ReviewFinding),
  coverageVerdicts: z.array(CoverageVerdict).describe('One independent verdict per coverage target'),
  residualLimitations: z.array(z.string()),
  summary: z.string().min(1),
});
export type Review = z.infer<typeof Review>;

export function reviewJsonSchema(): Record<string, unknown> {
  const schema = z.toJSONSchema(Review, { target: 'draft-2020-12' }) as Record<string, unknown>;
  delete schema.$schema;
  return schema;
}
