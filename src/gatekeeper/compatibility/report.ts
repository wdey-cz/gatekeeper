import { z } from 'zod';

/**
 * Milestone R.3: the compatibility report. Runtime-validated, so `doctor --artifacts --json` always
 * emits a document of this shape. Findings carry identifiers and relative locations only: never
 * artifact content, patient-like records, reviewer identities, credentials or absolute paths.
 */
/** 1.1 (Milestone R.4): additive project, findingsEmitted and findingsByStatus fields; every 1.0 field is unchanged. */
export const COMPATIBILITY_REPORT_VERSION = '1.1';

export const FindingStatus = z.enum(['PASS', 'WARNING', 'FAIL', 'INFO', 'NOT_APPLICABLE', 'NOT_CHECKED']);
export type FindingStatus = z.infer<typeof FindingStatus>;

export const ArtifactType = z.enum([
  'artifact-root', 'story', 'run', 'run-manifest', 'discovery', 'analysis', 'test-cases', 'coverage', 'review',
  'workspace', 'case', 'case-approval', 'finding', 'workspace-review', 'audit-chain',
  'publication', 'publication-plan', 'publication-approval', 'publication-results', 'publication-session', 'registry', 'registry-entry',
  'execution', 'execution-plan', 'execution-revision', 'execution-approvals', 'execution-approval', 'amendments', 'execution-manifest',
  'execution-results', 'attempt', 'evidence-index', 'evidence', 'planner-session', 'lock', 'unrecognized',
  // Milestone R.8B-B1
  'resource-collection', 'resource-revision', 'resource-snapshot',
  // Milestone 4B.4
  'result-publication',
  // Milestone 5
  'qa-report',
  // Plan and suite chosen at publication time
  'ado-target',
]);
export type ArtifactType = z.infer<typeof ArtifactType>;

export const Finding = z.object({
  id: z.string().regex(/^F-\d{4}$/),
  storyId: z.number().int().positive().nullable(),
  runId: z.string().nullable(),
  publicationId: z.string().nullable(),
  executionId: z.string().nullable(),
  artifactType: ArtifactType,
  /** Relative to the artifact root, forward slashes. */
  location: z.string(),
  check: z.string(),
  status: FindingStatus,
  explanation: z.string(),
  manualInvestigation: z.boolean(),
}).strict();
export type Finding = z.infer<typeof Finding>;

const Count = z.number().int().nonnegative();

export const CompatibilityReport = z.object({
  reportVersion: z.literal(COMPATIBILITY_REPORT_VERSION),
  product: z.object({ name: z.string(), version: z.string() }).strict(),
  projectId: z.string(),
  /** Milestone R.4: the inspected project's trusted policy and namespaces (identifiers only). */
  project: z.object({
    id: z.string(), policyId: z.string(), policyVersion: z.string(), dataPolicyVersion: z.string(),
    publicationIdentity: z.enum(['sm1-legacy', 'namespaced-v1']), historicalNamespace: z.boolean(),
  }).strict(),
  generatedAt: z.string(),
  /** Relative to the repository when inside it (it always is: the artifact root is contained). */
  artifactRoot: z.string(),
  scope: z.object({ storyId: z.number().int().positive().nullable(), runId: z.string().nullable() }).strict(),
  counts: z.object({
    stories: Count, runs: Count, workspaces: Count, cases: Count, caseApprovals: Count, publications: Count, registries: Count,
    executionPlans: Count, attempts: Count, evidence: Count, auditChains: Count, records: Count,
  }).strict(),
  /** Individual conditions evaluated (a passing check usually emits no finding). */
  checksPerformed: Count,
  /** Findings in the report (summaries and problems), equal to findings.length. */
  findingsEmitted: Count,
  /** Findings by status (the same numbers as statusCounts, which is kept for 1.0 readers). */
  findingsByStatus: z.object({ PASS: Count, WARNING: Count, FAIL: Count, INFO: Count, NOT_APPLICABLE: Count, NOT_CHECKED: Count }).strict(),
  statusCounts: z.object({ PASS: Count, WARNING: Count, FAIL: Count, INFO: Count, NOT_APPLICABLE: Count, NOT_CHECKED: Count }).strict(),
  findings: z.array(Finding),
  /** PASS: no warnings or failures; WARNING: warnings only; FAIL: at least one integrity failure. */
  overallStatus: z.enum(['PASS', 'WARNING', 'FAIL']),
  /** Azure DevOps, Claude, browser and network operations performed by the inspection: always 0. */
  externalOperations: z.literal(0),
  /** Files written, folders created and locks taken by the inspection: always 0. */
  localWrites: z.literal(0),
  limitations: z.array(z.string()),
}).strict();
export type CompatibilityReport = z.infer<typeof CompatibilityReport>;

export type FindingInput = Omit<Finding, 'id' | 'storyId' | 'runId' | 'publicationId' | 'executionId' | 'manualInvestigation'> & {
  storyId?: number | null; runId?: string | null; publicationId?: string | null; executionId?: string | null; manualInvestigation?: boolean;
};

/** Collects findings in inspection order (deterministic: directories are visited sorted). */
export class FindingLog {
  readonly findings: Finding[] = [];
  add(f: FindingInput): void {
    this.findings.push(Finding.parse({
      id: `F-${String(this.findings.length + 1).padStart(4, '0')}`,
      storyId: f.storyId ?? null, runId: f.runId ?? null, publicationId: f.publicationId ?? null, executionId: f.executionId ?? null,
      artifactType: f.artifactType, location: f.location, check: f.check, status: f.status, explanation: f.explanation,
      manualInvestigation: f.manualInvestigation ?? (f.status === 'FAIL'),
    }));
  }
}

export function overallStatus(findings: readonly Finding[]): CompatibilityReport['overallStatus'] {
  if (findings.some((f) => f.status === 'FAIL')) return 'FAIL';
  if (findings.some((f) => f.status === 'WARNING')) return 'WARNING';
  return 'PASS';
}

export function statusCounts(findings: readonly Finding[]): CompatibilityReport['statusCounts'] {
  const c = { PASS: 0, WARNING: 0, FAIL: 0, INFO: 0, NOT_APPLICABLE: 0, NOT_CHECKED: 0 };
  for (const f of findings) c[f.status] += 1;
  return c;
}
