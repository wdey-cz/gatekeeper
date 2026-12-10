/**
 * Synthetic publication records (plan, approval, results) that match the authoritative schemas, for the
 * Milestone R.8B-A listing tests and the UI fixture server. Synthetic IDs only; nothing here is a real
 * organization, plan, suite, story or case.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { publicationPlanDigest, WRITE_TOOL } from '../../publish/plan';

type Json = Record<string, any>;

/** ISO time from a publication ID's UTC stamp (P20260301T000000Z-…). */
const stampOf = (publicationId: string): string => {
  const m = /^P(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z/.exec(publicationId);
  return m ? `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}.000Z` : '2026-01-01T00:00:00.000Z';
};

export function planCaseRecord(storyId: number, localCaseId: string): Json {
  return {
    localCaseId, title: `Synthetic ${localCaseId}`, origin: 'generated', caseRevision: 1, contentHash: 'c'.repeat(64), disposition: 'new', action: 'create',
    publicationKey: 'k'.repeat(64), marker: 'synthetic-marker', adoTestCaseIds: [], create: { tool: WRITE_TOOL, input: {} }, extend: null,
    relationship: { rel: null, mcpLinkType: null, storyId, status: 'required', targets: [storyId] }, suiteAssignment: 'add', notes: [],
  };
}

export interface PlanOptions { storyId: number; runId: string; planId?: number; suiteId?: number | null; newSuite?: string; project?: string; createdAt?: string; caseIds?: string[] }

export function planRecord(publicationId: string, o: PlanOptions): Json {
  const suiteId = o.suiteId === undefined ? 900 : o.suiteId;
  return {
    schemaVersion: '1.0', ...(o.project ? { project: o.project } : {}), publicationId, createdAt: o.createdAt ?? stampOf(publicationId),
    createdBy: 'synthetic', storyId: o.storyId,
    story: { title: null, project: null, analysedRevision: 3, liveRevision: 3, reassessedRevision: null },
    generationRunId: o.runId, runStatus: 'complete', workspaceRevision: 2,
    destination: {
      organization: 'ExampleOrg', project: 'ExampleProject', planId: o.planId ?? 500, planName: 'Example Test Plan', rootSuiteId: 501, application: 'app', parentSuite: null,
      mode: o.newSuite ? 'new' : 'existing', suite: o.newSuite || suiteId === null ? null : { id: suiteId, path: `Root > Suite ${suiteId}` },
      proposedSuite: o.newSuite ? { name: o.newSuite, parentId: 501, parentPath: 'Root' } : null,
      source: 'override', rationale: 'synthetic', configuration: { mode: 'inherit', ids: [] }, blockers: [],
    },
    configurations: { source: 'inherit', ids: [] },
    conventions: { sampledCaseIds: [], sampleSources: [], relationship: { rel: null, counts: {} }, values: {} },
    cases: (o.caseIds ?? ['TC-001', 'TC-002']).map((id) => planCaseRecord(o.storyId, id)), excluded: [], notIncluded: [], blockers: [], warnings: [],
    writes: { suiteCreation: false, createWorkItems: 2, extendWorkItems: 0, links: 2, suiteAssignments: 2, tools: [WRITE_TOOL] },
  };
}

export const planShaOf = (plan: Json): string => publicationPlanDigest(plan).sha256;

export function approvalRecord(plan: Json, o: { planSha256?: string; publicationId?: string } = {}): Json {
  return {
    publicationId: o.publicationId ?? plan.publicationId, planSha256: o.planSha256 ?? planShaOf(plan), approvedBy: 'synthetic-reviewer', approvedAt: '2026-03-09T00:00:00.000Z',
    approvedExtendIds: [], approvedReuseLinkIds: [], approvedSuiteCreation: false, note: null,
  };
}

export function resultsRecord(plan: Json, status: 'complete' | 'partial' | 'failed', o: { runId?: string; storyId?: number; planSha256?: string; suiteId?: number | null; suitePath?: string; cases?: string[]; cancelled?: boolean } = {}): Json {
  const outcomes = status === 'complete' ? ['published', 'published'] : status === 'partial' ? ['published', 'failed'] : ['failed', 'skipped'];
  const suiteId = o.suiteId === undefined ? 900 : o.suiteId;
  return {
    schemaVersion: '1.0', publicationId: plan.publicationId, storyId: o.storyId ?? plan.storyId, generationRunId: o.runId ?? plan.generationRunId, planSha256: o.planSha256 ?? planShaOf(plan),
    attempts: [{ at: '2026-03-10T00:00:00.000Z', actor: 'synthetic', mode: 'apply', status }, { at: '2026-03-11T00:00:00.000Z', actor: 'synthetic', mode: 'apply', status }],
    status, suite: { id: suiteId, path: o.suitePath ?? `Root > Suite ${suiteId}`, created: false, status: 'existing' },
    cases: (o.cases ?? ['TC-001', 'TC-002']).map((id, i) => ({ localCaseId: id, action: 'create', adoTestCaseIds: outcomes[i] === 'published' ? [7000 + i] : [], outcome: outcomes[i] ?? 'skipped', ops: {}, testPointIds: [], verification: 'verified', messages: [] })),
    securityFindings: [], errors: [], cancelled: o.cancelled ?? false, updatedAt: '2026-03-11T00:00:00.000Z',
  };
}

/** Writes one publication folder under <root>/<story>/publications/; a string value is written verbatim (malformed JSON). */
export function writePublication(root: string, storyId: number, publicationId: string, files: { plan?: Json | string; approval?: Json | string; results?: Json | string }): string {
  const dir = path.join(root, String(storyId), 'publications', publicationId);
  mkdirSync(dir, { recursive: true });
  const w = (name: string, v: Json | string | undefined) => { if (v !== undefined) writeFileSync(path.join(dir, name), typeof v === 'string' ? v : `${JSON.stringify(v, null, 2)}\n`); };
  w('publication-plan.json', files.plan); w('publication-approval.json', files.approval); w('publication-results.json', files.results);
  return dir;
}
