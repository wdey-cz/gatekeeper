import path from 'node:path';
import type { Dossier, RichText, WorkItemSnapshot } from '../schemas/dossier';
import type { Registry } from '../publish/registry';
import { readRunView, type RunView } from '../publish/runs';
import { PublicationResultsRecord, type PublicationResults } from '../publish/execute';
import { PublicationApproval, publicationPlanDigest, type PublicationPlan } from '../publish/plan';
import { assertStoryId, PUBLICATION_ID, RUN_ID, StoreError, within } from '../publish/store';
import { ReadOnlyTree } from '../../compatibility/fsread';
import { checkRecordProject, type ProjectContext } from '../../projects/context';
import { blockingGlobalFindings, caseBlockingFindings, type Workspace, type WorkspaceEvaluation } from '../publish/workspace';
import { designReadiness } from '../publish/readiness';

/**
 * Display shaping for the QA workspace UI. Pure functions over the existing artifacts and service
 * results: no validation, approval or publication rules are re-implemented here.
 */

/** Rich text is sent only as its deterministic plain-text normalization; raw HTML never reaches rendering. */
const text = (r: RichText | null): string | null => (r ? r.text : null);

export function itemView(i: WorkItemSnapshot) {
  return {
    id: i.id, rev: i.rev, type: i.type, title: i.title, state: i.state, product: i.product, functionalArea: i.functionalArea,
    areaPath: i.areaPath, parentId: i.parentId, role: i.role, depth: i.depth, discoveryPath: i.discoveryPath, retrievalStatus: i.retrievalStatus,
    sourceUrl: i.sourceUrl, description: text(i.description), acceptanceCriteria: text(i.acceptanceCriteria), steps: i.steps,
    comments: i.comments.map((c) => ({ id: c.id, author: c.author, createdDate: c.createdDate, modifiedDate: c.modifiedDate, text: c.body.text })),
    commentsRetrieved: i.commentsRetrieved, commentCount: i.commentCount, attachments: i.attachments, notes: i.notes,
  };
}

export function sourceView(d: Dossier) {
  const root = d.items.find((i) => i.id === d.rootId) ?? null;
  const ancestors = d.items.filter((i) => i.role === 'ancestor');
  return {
    rootId: d.rootId, rootRevision: d.rootRevision, retrievedAt: d.retrievedAt,
    root: root ? itemView(root) : null,
    feature: ancestors.find((i) => i.type === 'Feature') ? itemView(ancestors.find((i) => i.type === 'Feature')!) : null,
    epic: ancestors.find((i) => i.type === 'Epic') ? itemView(ancestors.find((i) => i.type === 'Epic')!) : null,
    ancestors: ancestors.map(itemView),
    related: d.items.filter((i) => ['child', 'direct-link', 'depth-2', 'beyond-depth', 'unlinked'].includes(i.role) && i.type !== 'Test Case').map(itemView),
    existingCases: d.items.filter((i) => i.type === 'Test Case' || i.role === 'suite-case').map(itemView),
    existingCoverage: d.existingCoverage,
    scenarios: d.rootScenarios,
    edges: d.edges,
    artifactLinks: d.artifactLinks,
    searchCandidates: d.searchCandidates,
    testPlan: d.testPlan,
    suites: d.suites,
    completeness: d.completeness,
    retrievalWarnings: d.retrievalWarnings,
    attachmentsNotRetrieved: d.items.flatMap((i) => i.attachments.map((a) => ({ workItemId: i.id, fileName: a.fileName, reason: a.reason }))),
    inaccessible: d.items.filter((i) => i.retrievalStatus !== 'full').map((i) => ({ id: i.id, status: i.retrievalStatus, notes: i.notes })),
    toolCalls: d.toolCalls.map((t) => ({ name: t.name, isError: t.isError, spilled: t.spilled, resultChars: t.resultChars, summary: t.summary })),
  };
}

/** Destination proposed by a publication plan (what the plan intended, not what was applied). */
export interface RecordedDestination {
  planId: number | null;
  mode: 'existing' | 'new' | null;
  suite: { id: number; path: string | null } | null;
  proposedSuite: { name: string; parentId: number | null; parentPath: string | null } | null;
}

/** Summary of a valid publication-results.json (what was recorded when the plan was applied). */
export interface RecordedResults {
  status: 'complete' | 'partial' | 'failed';
  cancelled: boolean;
  attempts: number;
  lastAttemptAt: string | null;
  publishedCases: number;
  failedCases: number;
  skippedCases: number;
  updatedAt: string;
}

export interface PublicationListEntry {
  publicationId: string;
  createdAt: string | null;
  /** Null when the record cannot be safely associated with a generation run (an unassignable record). */
  generationRunId: string | null;
  blockers: number | null;
  cases: number;
  /** True only for a valid approval bound to this exact plan (its SHA-256). */
  approved: boolean;
  approvedBy: string | null;
  /** preview | approved | complete | partial | failed (recorded), or invalid. */
  status: string;
  /** The suite recorded by a valid publication-results.json; null when nothing was applied. */
  suite: { id: number | null; path: string | null; created: boolean; status: string } | null;
  /** Milestone R.8B-A: false when any record of the publication is malformed or inconsistent. */
  valid: boolean;
  /** Fixed, sanitized descriptions; never paths or exception text. */
  issues: string[];
  destination: RecordedDestination | null;
  results: RecordedResults | null;
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) ? v : null);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);

/** The plan's destination is typed but not runtime-validated (z.custom), so each field is read defensively. */
function recordedDestination(d: unknown): RecordedDestination | null {
  if (!d || typeof d !== 'object') return null;
  const o = d as Record<string, unknown>;
  const s = o.suite && typeof o.suite === 'object' ? (o.suite as Record<string, unknown>) : null;
  const p = o.proposedSuite && typeof o.proposedSuite === 'object' ? (o.proposedSuite as Record<string, unknown>) : null;
  return {
    planId: num(o.planId),
    mode: o.mode === 'existing' || o.mode === 'new' ? o.mode : null,
    suite: s && num(s.id) !== null ? { id: num(s.id)!, path: str(s.path) } : null,
    proposedSuite: p && str(p.name) !== null ? { name: str(p.name)!, parentId: num(p.parentId), parentPath: str(p.parentPath) } : null,
  };
}

const READ_PROBLEM: Record<string, string> = {
  link: 'is a symbolic link or junction and was not followed',
  outside: 'is not a regular file inside the artifact root and was not read',
  unparsable: 'is not valid JSON',
};

/**
 * Publications of one story, read from their known layout (<root>/<story>/publications/<publicationId>/).
 * Milestone R.8B-A hardening:
 * - every record is validated with its authoritative schema (publicationPlanDigest, PublicationApproval,
 *   PublicationResultsRecord), and identities are cross-checked: folder, plan, approval and results must name
 *   the same publication, story and run, the approval and results the same plan hash, and the plan this project;
 * - links and junctions are never followed, and every file must resolve inside the artifact root (ReadOnlyTree);
 * - a malformed or inconsistent publication is listed as invalid with a sanitized issue and never hides the
 *   others. Its generation run is null when it cannot be trusted (an unassignable record).
 * Nothing is repaired or written. The order is for display only (newest plan first); nothing is selected.
 */
export function listPublications(artifactRoot: string, storyId: number, project: ProjectContext): PublicationListEntry[] {
  assertStoryId(storyId);
  const storyDir = within(artifactRoot, String(storyId));
  const dir = within(storyDir, 'publications');
  const tree = new ReadOnlyTree(artifactRoot);
  for (const d of [storyDir, dir]) {
    const kind = tree.kind(d);
    if (kind === 'missing') return [];
    if (kind !== 'dir' || !tree.contained(d)) throw new StoreError(`The publications of story ${storyId} are not a regular folder inside the artifact root (a link or junction is never followed).`);
  }
  const entries = tree.list(dir).filter((e) => PUBLICATION_ID.test(e.name) && e.kind !== 'file').map((e) => readPublication(tree, e, storyId, project).entry);
  return entries.sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')) || b.publicationId.localeCompare(a.publicationId));
}

/** One publication's records, validated as in the listing. plan/approval/results are set only when trustworthy. */
export interface PublicationRecordRead {
  entry: PublicationListEntry;
  plan: PublicationPlan | null;
  planSha256: string | null;
  approval: PublicationApproval | null;
  results: PublicationResults | null;
}

/**
 * Milestone R.8C: the single per-publication validation, used by listPublications and by the publication detail
 * route. Records are only read (ReadOnlyTree), validated with the authoritative schemas and cross-checked; nothing
 * is repaired. A record with any issue is returned with valid: false and without its plan, approval or results.
 */
function readPublication(tree: ReadOnlyTree, e: { name: string; abs: string; kind: string }, storyId: number, project: ProjectContext): PublicationRecordRead {
  const out: PublicationListEntry = {
    publicationId: e.name, createdAt: null, generationRunId: null, blockers: null, cases: 0, approved: false, approvedBy: null,
    status: 'invalid', suite: null, valid: false, issues: [], destination: null, results: null,
  };
  const rec: PublicationRecordRead = { entry: out, plan: null, planSha256: null, approval: null, results: null };
  let approval: PublicationApproval | null = null;
  let results: PublicationResults | null = null;
  const done = (): PublicationRecordRead => {
    if (!out.valid) return { entry: out, plan: null, planSha256: null, approval: null, results: null };
    return { ...rec, approval, results };
  };
  if (e.kind !== 'dir' || !tree.contained(e.abs)) { out.issues.push('The publication folder is a symbolic link, junction or other non-folder entry; it was not followed.'); return done(); }
  const read = (name: string, label: string): unknown | null => {
    const r = tree.json(path.join(e.abs, name));
    if (r.state === 'ok') return r.value;
    if (r.state !== 'missing') out.issues.push(`The ${label} file ${READ_PROBLEM[r.state]}.`);
    return null;
  };
  const rawPlan = read('publication-plan.json', 'publication plan');
  if (rawPlan === null) { if (!out.issues.length) out.issues.push('The publication plan is missing.'); return done(); }
  let digest: ReturnType<typeof publicationPlanDigest>;
  try { digest = publicationPlanDigest(rawPlan); } catch { out.issues.push('The publication plan does not match plan schema 1.0.'); return done(); }
  const plan = digest.plan;
  rec.plan = plan; rec.planSha256 = digest.sha256;
  try { checkRecordProject(project, plan.project, 'The publication plan'); } catch { out.issues.push('The publication plan belongs to another Gatekeeper project, or has no project identity outside the historical SM1 namespace; it is not shown.'); return done(); }
  if (plan.publicationId !== e.name || plan.storyId !== storyId) { out.issues.push('The publication plan names a different publication or story than its folder.'); return done(); }
  if (!RUN_ID.test(plan.generationRunId)) { out.issues.push('The publication plan names an invalid generation run.'); return done(); }

  // The plan is trustworthy from here on: the publication is associated with its run.
  Object.assign(out, { createdAt: plan.createdAt, generationRunId: plan.generationRunId, blockers: plan.blockers.length, cases: plan.cases.length, destination: recordedDestination(plan.destination) });
  const rawApproval = read('publication-approval.json', 'publication approval');
  const rawResults = read('publication-results.json', 'publication results');
  if (rawApproval !== null) {
    const a = PublicationApproval.safeParse(rawApproval);
    if (!a.success) out.issues.push('The publication approval does not match its schema.');
    else if (a.data.publicationId !== e.name) out.issues.push('The publication approval names a different publication.');
    else if (a.data.planSha256 !== digest.sha256) out.issues.push('The publication approval is bound to a different plan hash.');
    else { out.approved = true; out.approvedBy = a.data.approvedBy; approval = a.data; }
  }
  if (rawResults !== null) {
    const r = PublicationResultsRecord.safeParse(rawResults);
    if (!r.success) out.issues.push('The publication results do not match results schema 1.0.');
    else if (r.data.publicationId !== e.name || r.data.storyId !== storyId || r.data.generationRunId !== plan.generationRunId) out.issues.push('The publication results name a different publication, story or run.');
    else if (r.data.planSha256 !== digest.sha256) out.issues.push('The publication results were recorded for a different plan hash.');
    else if (rawApproval === null) out.issues.push('Publication results exist without an approval.');
    else if (r.data.cases.some((c) => !plan.cases.some((p) => p.localCaseId === c.localCaseId))) out.issues.push('The publication results name cases that are not in the plan.');
    else {
      const res = r.data;
      results = res;
      const count = (o: string) => res.cases.filter((c) => c.outcome === o).length;
      out.suite = res.suite;
      out.results = {
        status: res.status, cancelled: res.cancelled, attempts: res.attempts.length, lastAttemptAt: res.attempts.at(-1)?.at ?? null,
        publishedCases: count('published'), failedCases: count('failed'), skippedCases: count('skipped'), updatedAt: res.updatedAt,
      };
    }
  }
  out.valid = out.issues.length === 0;
  out.status = !out.valid ? 'invalid' : out.results ? out.results.status : out.approved ? 'approved' : 'preview';
  if (!out.valid) { out.suite = null; out.results = null; }
  return done();
}

/**
 * Milestone R.8C: one publication for the detail route, with exactly the listing's validation. Null when the
 * story, its publications folder or the publication folder does not exist.
 */
export function readPublicationRecord(artifactRoot: string, storyId: number, publicationId: string, project: ProjectContext): PublicationRecordRead | null {
  assertStoryId(storyId);
  if (!PUBLICATION_ID.test(publicationId)) return null;
  const storyDir = within(artifactRoot, String(storyId));
  const dir = within(storyDir, 'publications');
  const tree = new ReadOnlyTree(artifactRoot);
  for (const d of [storyDir, dir]) {
    const kind = tree.kind(d);
    if (kind === 'missing') return null;
    if (kind !== 'dir' || !tree.contained(d)) throw new StoreError(`The publications of story ${storyId} are not a regular folder inside the artifact root (a link or junction is never followed).`);
  }
  const entry = tree.list(dir).find((x) => x.name === publicationId);
  if (!entry) return null;
  return readPublication(tree, entry, storyId, project);
}

/** Coverage per acceptance criterion / scenario / requirement, recomputed from the working copy. */
export function coverageView(ws: Workspace, ev: WorkspaceEvaluation) {
  const states = new Map(ws.cases.map((c) => [c.localCaseId, c.state]));
  return ev.coverage.targets.map((t) => {
    const excluded = ws.cases.filter((c) => c.state === 'Excluded' && (c.case.requirementIds.includes(t.targetId) || c.case.scenarioIds.includes(t.targetId))).map((c) => c.localCaseId);
    const approved = t.generatedCaseIds.filter((id) => ['Approved', 'Published'].includes(states.get(id) ?? ''));
    return {
      targetId: t.targetId, kind: t.kind, text: t.text, scope: t.scope, classification: t.classification,
      documented: t.kind === 'scenario' || t.classification === 'explicit',
      generatedCaseIds: t.generatedCaseIds, confirmedCaseIds: t.confirmedCaseIds, assumptionCaseIds: t.assumptionCaseIds, blockedCaseIds: t.blockedCaseIds,
      existingTestCaseIds: t.existingTestCaseIds, approvedCaseIds: approved, excludedCaseIds: excluded,
      missing: t.generatedCaseIds.length === 0 && t.existingTestCaseIds.length === 0,
      claimedStatus: t.status, reviewStatus: t.reviewStatus, reviewComment: t.reviewComment,
    };
  });
}

export function workspaceView(ws: Workspace, ev: WorkspaceEvaluation, run: RunView, registry: Registry) {
  const originals = Object.fromEntries((run.design?.testCases ?? []).map((c) => [c.localCaseId, c]));
  const reg = new Map(registry.entries.filter((e) => e.generationRunId === ws.runId).map((e) => [e.localCaseId, e]));
  return {
    workspace: ws,
    evaluation: { caseIssues: ev.caseIssues, globalIssues: ev.globalIssues, readiness: ev.readiness, blockingGlobal: ev.blockingGlobal, counts: ev.counts },
    coverage: coverageView(ws, ev),
    originals,
    blocking: Object.fromEntries(ws.cases.map((c) => [c.localCaseId, caseBlockingFindings(ws, c.localCaseId).map((f) => f.findingId)])),
    globalBlocking: blockingGlobalFindings(ws).map((f) => f.findingId),
    publication: Object.fromEntries([...reg].map(([id, e]) => [id, { adoTestCaseId: e.adoTestCaseId, status: e.status, verification: e.verification, testPointIds: e.testPointIds, suiteId: e.suiteId, suitePath: e.suitePath }])),
  };
}

export function overviewView(run: RunView, ws: Workspace | null, ev: WorkspaceEvaluation | null, registry: Registry) {
  const d = run.dossier;
  const root = d?.items.find((i) => i.id === d.rootId) ?? null;
  const anc = d?.items.filter((i) => i.role === 'ancestor') ?? [];
  const m = run.manifest as Record<string, any>;
  const stage = (name: string) => (m.stages?.[name]?.status as string | undefined) ?? null;
  const findings = ws?.findings ?? [];
  const entries = registry.entries.filter((e) => e.generationRunId === run.summary.runId);
  const blockers = [
    ...run.summary.statusReasons, ...run.problems,
    ...(ev?.blockingGlobal.map((f) => `Global finding ${f} is unresolved`) ?? []),
    ...(['analyze', 'generate', 'review'].filter((s) => ['failed', 'invalid'].includes(stage(s) ?? '')).map((s) => `${s} stage ${stage(s)}`)),
  ];
  return {
    run: run.summary,
    story: root ? {
      id: root.id, title: root.title, type: root.type, state: root.state, revision: root.rev, product: root.product ?? run.analysis?.product ?? null,
      functionalArea: root.functionalArea, areaPath: root.areaPath, sourceUrl: root.sourceUrl,
      feature: anc.find((i) => i.type === 'Feature') ? { id: anc.find((i) => i.type === 'Feature')!.id, title: anc.find((i) => i.type === 'Feature')!.title } : null,
      epic: anc.find((i) => i.type === 'Epic') ? { id: anc.find((i) => i.type === 'Epic')!.id, title: anc.find((i) => i.type === 'Epic')!.title } : null,
    } : null,
    progress: {
      analysis: stage('analyze') ?? (run.analysisValid ? 'complete' : run.dossier ? 'invalid' : 'missing'),
      generation: run.summary.hasDesign ? (run.designValid ? 'complete' : 'invalid') : (stage('generate') ?? 'not run'),
      review: stage('review') ?? run.reviewStatus ?? 'not run',
      workspace: ws ? 'created' : 'not created',
      approval: ws ? `${ev?.counts.Approved ?? 0} of ${ws.cases.length - (ev?.counts.Excluded ?? 0)} approved` : 'not started',
      publication: entries.length ? `${entries.filter((e) => e.status === 'published').length} published, ${entries.filter((e) => e.status === 'failed').length} failed` : 'not published',
    },
    counts: {
      cases: ws?.cases.length ?? run.design?.testCases.length ?? 0,
      states: ev?.counts ?? null,
      findings: {
        major: findings.filter((f) => f.severity === 'major').length || (run.review?.findings.filter((f) => f.severity === 'major').length ?? 0),
        minor: findings.filter((f) => f.severity === 'minor').length || (run.review?.findings.filter((f) => f.severity === 'minor').length ?? 0),
        info: findings.filter((f) => f.severity === 'info').length || (run.review?.findings.filter((f) => f.severity === 'info').length ?? 0),
        unresolved: findings.filter((f) => f.resolution === null || f.resolution.kind === 'pending-ai-review').length,
      },
      approvals: ev?.counts.Approved ?? 0,
      published: entries.filter((e) => e.status === 'published').length,
      publicationFailed: entries.filter((e) => e.status === 'failed').length,
    },
    usage: { costUsd: run.summary.costUsd, durationMs: run.summary.durationMs, note: 'Cost is the estimate reported by the Claude CLI, not a bill.' },
    stages: m.stages ? Object.fromEntries(Object.entries(m.stages as Record<string, any>).map(([k, v]) => [k, { status: v?.status ?? null, model: v?.runtime?.model ?? v?.attempts?.at?.(-1)?.runtime?.model ?? null }])) : {},
    completeness: d?.completeness ?? null,
    blockers,
    // R.7B.4: design readiness, separate from the pipeline status above (display only).
    readiness: designReadiness(run, ws, ev, registry.entries),
    tampered: run.tampered,
  };
}
