import { ConfigurationConflictError } from '../env';
import { frameworkEnvSources, parseAuthorizedReviewers, resolveArtifactRoot } from '../core/config';
import { withoutValues } from '../doctor';
import { PRODUCT_NAME, productVersion, type ProjectIdentity } from '../identity';
import { defaultProjectContext } from '../projects/registry';
import { GK_EXIT, type GatekeeperIo } from '../cli';
import { inspectArtifacts, InspectionScopeError } from './inspect';
import type { CompatibilityReport, Finding } from './report';
import { ArtifactSnapshotError, renderArtifactSnapshot, snapshotArtifacts, type ArtifactSnapshot } from './snapshot';

export interface ArtifactDoctorDeps {
  repoRoot: string;
  env?: NodeJS.ProcessEnv;
  io: GatekeeperIo;
  project: ProjectIdentity;
  /** Milestone R.4: the selected project's context (default: the registry's default project, SM1). */
  projectContext?: import('../projects/context').ProjectContext;
  json: boolean;
  snapshot?: boolean;
  storyId?: number;
  runId?: string;
  now?: () => Date;
}

/**
 * `gatekeeper doctor --artifacts [--snapshot] [--json] [--story <id> [--run <runId>]]`.
 * Local and read-only: it needs no Claude sign-in, Azure DevOps target, PAT, Edge or application, and
 * it writes nothing (the report is printed, never stored). Exit 0 without integrity failures (warnings
 * do not fail), 1 for an integrity or configuration failure, 64 for an invalid selection.
 */
export async function runArtifactsDoctor(d: ArtifactDoctorDeps): Promise<number> {
  const env = d.env ?? process.env;
  let artifactRoot: string;
  let reviewers: string[];
  const projectContext = d.projectContext ?? defaultProjectContext();
  try {
    const view = frameworkEnvSources(d.repoRoot, env);
    artifactRoot = resolveArtifactRoot(view, d.repoRoot, projectContext);
    reviewers = parseAuthorizedReviewers(view);
  } catch (e) {
    const msg = e instanceof ConfigurationConflictError ? e.message : withoutValues((e as Error).message);
    d.io.err(`${PRODUCT_NAME} doctor --artifacts: configuration error: ${msg}\n`);
    return GK_EXIT.failure;
  }
  let snapshot: ArtifactSnapshot | undefined;
  if (d.snapshot) {
    try {
      snapshot = snapshotArtifacts(artifactRoot, projectContext.id);
    } catch (error) {
      if (!(error instanceof ArtifactSnapshotError)) throw error;
      d.io.err(`${PRODUCT_NAME} doctor --artifacts --snapshot: ${error.message}\n`);
      return GK_EXIT.failure;
    }
  }
  let report: CompatibilityReport;
  try {
    report = inspectArtifacts({
      repoRoot: d.repoRoot, artifactRoot, authorizedReviewers: reviewers, storyId: d.storyId, runId: d.runId,
      projectId: projectContext.id, project: projectContext, product: { name: PRODUCT_NAME, version: productVersion(d.repoRoot) }, now: d.now,
    });
  } catch (e) {
    if (e instanceof InspectionScopeError) { d.io.err(`gatekeeper: ${e.message}\n`); return GK_EXIT.usage; }
    throw e;
  }
  d.io.out(d.json
    ? `${JSON.stringify(snapshot ? { compatibility: report, snapshot } : report, null, 2)}\n`
    : `${renderReport(report)}${snapshot ? renderArtifactSnapshot(snapshot) : ''}`);
  return report.overallStatus === 'FAIL' ? GK_EXIT.failure : GK_EXIT.ok;
}

const ORDER: Finding['status'][] = ['FAIL', 'WARNING', 'INFO', 'NOT_CHECKED', 'NOT_APPLICABLE'];

export function renderReport(r: CompatibilityReport): string {
  const c = r.counts;
  const s = r.statusCounts;
  const scope = r.scope.storyId === null ? 'all stories' : `story ${r.scope.storyId}${r.scope.runId ? `, run ${r.scope.runId}` : ''}`;
  const lines = [
    `${r.product.name} ${r.product.version} artifact compatibility (project ${r.projectId}, read-only)`,
    `Artifact root: ${r.artifactRoot}   Scope: ${scope}`,
    `Inventory: ${c.stories} stories, ${c.runs} runs, ${c.workspaces} workspaces (${c.cases} cases, ${c.caseApprovals} case approvals), ${c.publications} publications, ${c.registries} registries, ${c.executionPlans} execution plans, ${c.attempts} attempts, ${c.evidence} evidence items, ${c.auditChains} audit chains, ${c.records} records`,
    `Project: ${r.project.id} (policy ${r.project.policyId} v${r.project.policyVersion}, data policy ${r.project.dataPolicyVersion}, publication identity ${r.project.publicationIdentity})`,
    `Checks performed: ${r.checksPerformed}   Findings emitted: ${r.findingsEmitted}   Findings by status: PASS ${s.PASS}  WARNING ${s.WARNING}  FAIL ${s.FAIL}  INFO ${s.INFO}  NOT_APPLICABLE ${s.NOT_APPLICABLE}  NOT_CHECKED ${s.NOT_CHECKED}`,
    '',
  ];
  for (const status of ORDER) {
    const fs = r.findings.filter((f) => f.status === status);
    if (!fs.length) continue;
    lines.push(`${status}:`);
    for (const f of fs) lines.push(`  ${f.id} ${f.location}  [${f.check}] ${f.explanation}${f.manualInvestigation ? '  (investigate manually)' : ''}`);
    lines.push('');
  }
  lines.push(`Overall: ${r.overallStatus}. External operations: ${r.externalOperations}. Local writes: ${r.localWrites}.`);
  for (const l of r.limitations) lines.push(`Note: ${l}`);
  return `${lines.join('\n')}\n`;
}
