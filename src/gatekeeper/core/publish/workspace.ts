import { existsSync, readdirSync } from 'node:fs';
import os from 'node:os';
import { z } from 'zod';
import type { GatekeeperConfig } from '../config';
import { buildCoverageMatrix, type CoverageMatrix } from '../generate/coverage';
import { buildSourcePack } from '../generate/sourcePack';
import { reviewPrompt, reviewSystemPrompt } from '../prompt';
import { designClarificationsBlock, type ClarificationContext } from '../review/clarifications';
import { evidenceEntries, RESOURCE_SYSTEM_LINE, requireRunSnapshot, resourcePromptBlock, SnapshotError, stageEntries } from '../resources/snapshot';
import { checkRecordProject, ProjectBindingError, promptProjectContext } from '../../projects/context';
import { runClaude, type ClaudeRunOutcome, type ClaudeRunRequest } from '../runtime/claude';
import { resolveClaudeExecutable } from '../runtime/executable';
import { FindingKind, reviewJsonSchema } from '../schemas/review';
import { TestCase, type TestDesign } from '../schemas/testDesign';
import type { ValidationIssue } from '../validation/refs';
import { validateReview } from '../validation/review';
import { coverageRulesOf, validateTestDesign } from '../validation/testDesign';
import { loadRun, type LoadedRun } from './runs';
import {
  appendAudit, assertRunId, assertStoryId, hashOf, readAudit, readJsonIfExists, StaleRevisionError, StoreError,
  within, withLock, writeJsonAtomic, writeJsonExclusive, type AuditEntry,
} from './store';

export const WORKSPACE_SCHEMA_VERSION = '1.0';

export const CaseState = z.enum(['Draft', 'NeedsReview', 'ReadyForApproval', 'Approved', 'Excluded', 'Published', 'PublicationFailed']);
export type CaseState = z.infer<typeof CaseState>;

/**
 * review/approved.json: the latest decision of every test case of a run, a derived mirror of the review workspace (workspace.json stays the
 * only authority; nothing reads this file). rejected = excluded; approved = a current approval on a case that is still approved or already
 * published; pending = everything else. Only the latest state is kept, never a history.
 */
export const DecisionStatus = z.enum(['approved', 'rejected', 'pending']);
export type DecisionStatus = z.infer<typeof DecisionStatus>;
export const ApprovedFile = z.object({
  schemaVersion: z.literal('1.0'),
  project: z.string().optional(),
  storyId: z.number().int().positive(),
  runId: z.string(),
  /** The revision of the workspace these decisions were derived from; 0 when the run has no workspace yet. */
  workspaceRevision: z.number().int().min(0),
  updatedAt: z.string(),
  cases: z.array(z.object({ localCaseId: z.string().regex(/^TC-\d{3}$/), status: DecisionStatus }).strict()).max(1000),
}).strict();
export type ApprovedFile = z.infer<typeof ApprovedFile>;

export function decisionOf(c: Pick<WorkingCase, 'state' | 'approval'>): DecisionStatus {
  if (c.state === 'Excluded') return 'rejected';
  return c.approval !== null && (c.state === 'Approved' || c.state === 'Published' || c.state === 'PublicationFailed') ? 'approved' : 'pending';
}

export const ResolutionKind = z.enum([
  'resolved-by-edit', // the affected cases were edited after the finding was raised
  'dismissed', // the reviewer disagrees, with justification
  'excluded-from-publication', // the affected cases are excluded
  'pending-ai-review', // waiting for an additional AI review; still unresolved
  'accepted', // global findings only: explicitly accepted by an authorized reviewer
]);
export type ResolutionKind = z.infer<typeof ResolutionKind>;

const Actor = z.string().regex(/^[\w .@'-]{1,100}$/, 'actor must be 1-100 letters, digits, spaces or . @ \' -');
const LocalCaseId = z.string().regex(/^TC-\d{3}$/);

export const Approval = z.object({
  by: Actor,
  at: z.string(),
  caseRevision: z.number().int().positive(),
  contentHash: z.string().regex(/^[0-9a-f]{64}$/),
  note: z.string().nullable(),
});

export const WorkingCase = z.object({
  localCaseId: LocalCaseId,
  origin: z.enum(['generated', 'manual']),
  case: TestCase,
  revision: z.number().int().positive(),
  contentHash: z.string(),
  originalContentHash: z.string().nullable(),
  state: CaseState,
  approval: Approval.nullable(),
  exclusion: z.object({ reason: z.string(), by: Actor, at: z.string() }).nullable(),
  publication: z.object({ publicationId: z.string(), adoTestCaseId: z.number().int().nullable(), status: z.string(), at: z.string() }).nullable(),
  updatedAt: z.string(),
  updatedBy: Actor,
});
export type WorkingCase = z.infer<typeof WorkingCase>;

export const Resolution = z.object({
  kind: ResolutionKind,
  rationale: z.string(),
  by: Actor,
  at: z.string(),
  /** Workspace revision at which the resolution was recorded. */
  reviewRevision: z.number().int(),
  /** Revisions of the affected cases at resolution time. */
  caseRevisions: z.record(z.string(), z.number().int()),
});
export type Resolution = z.infer<typeof Resolution>;

export const FindingRecord = z.object({
  findingId: z.string().regex(/^((AR\d+-)?RV-\d{2}|WS-[A-Z-]+)$/),
  reviewId: z.string(),
  severity: z.enum(['major', 'minor', 'info']),
  kind: FindingKind,
  testCaseIds: z.array(LocalCaseId),
  global: z.boolean(),
  description: z.string(),
  correction: z.string().nullable(),
  /** Content hash of each affected case when the finding was raised. */
  reviewedCaseHashes: z.record(z.string(), z.string()),
  resolution: Resolution.nullable(),
  resolutionHistory: z.array(Resolution),
});
export type FindingRecord = z.infer<typeof FindingRecord>;

export const Clarification = z.object({
  clarificationId: z.string().regex(/^CL-\d{3}$/),
  text: z.string().min(1).max(4000),
  /** Optional link to a requirement, scenario, case or finding ID; free text is not interpreted. */
  relatesTo: z.string().regex(/^(REQ-\d{3}|SCN-\d{2}|TC-\d{3}|(AR\d+-)?RV-\d{2}|WS-[A-Z-]+)$/).nullable(),
  by: Actor,
  at: z.string(),
});
export type Clarification = z.infer<typeof Clarification>;

/** Saved publication destination preference (validated again, live, by every preview). */
export const DestinationPreference = z.object({
  suite: z.union([z.number().int().positive(), z.string().min(1).max(500)]).optional(),
  newSuiteName: z.string().min(1).max(256).optional(),
  parentSuite: z.union([z.number().int().positive(), z.string().min(1).max(500)]).optional(),
  configurationIds: z.array(z.number().int().positive()).max(20).optional(),
}).strict();
export type DestinationPreference = z.infer<typeof DestinationPreference>;

export const Workspace = z.object({
  schemaVersion: z.literal(WORKSPACE_SCHEMA_VERSION),
  /** Milestone R.4: the Gatekeeper project of this workspace. Absent on historical SM1 workspaces. */
  project: z.string().regex(/^[a-z][a-z0-9-]{1,30}[a-z0-9]$/).optional(),
  storyId: z.number().int().positive(),
  runId: z.string(),
  createdAt: z.string(),
  createdBy: Actor,
  revision: z.number().int().positive(),
  updatedAt: z.string(),
  source: z.object({
    runStatus: z.string(),
    rootRevision: z.number().int().nullable(),
    designSha256: z.string(),
    reviewSha256: z.string().nullable(),
    reviewStatus: z.string(),
  }),
  cases: z.array(WorkingCase),
  findings: z.array(FindingRecord),
  reviews: z.array(z.object({
    reviewId: z.string(), at: z.string(), by: Actor, status: z.string(), findings: z.number().int(), reviewedRevision: z.number().int(), file: z.string().nullable(),
  })),
  storyReassessment: z.object({ fromRevision: z.number().int().nullable(), toRevision: z.number().int(), rationale: z.string(), by: Actor, at: z.string() }).nullable(),
  /** User clarifications, recorded separately from the read-only source data. */
  clarifications: z.array(Clarification).default([]),
  publicationDestination: DestinationPreference.nullable().default(null),
});
export type Workspace = z.infer<typeof Workspace>;

export type WorkspaceErrorCode = 'not-found' | 'exists' | 'invalid-input' | 'invalid-state' | 'validation-failed' | 'blocked' | 'unauthorized';
export class WorkspaceError extends StoreError {
  constructor(readonly code: WorkspaceErrorCode, message: string, readonly details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'WorkspaceError';
  }
}

export const caseHash = (c: TestCase): string => hashOf(c);
const MIN_RATIONALE = 10;

export function isUnresolved(f: FindingRecord): boolean {
  return f.resolution === null || f.resolution.kind === 'pending-ai-review';
}
/**
 * Findings that concern publication, not the review of a test case (kind `duplicate`: the comparison with existing Azure DevOps cases).
 * They do not stop a case from being marked ready or approved. They are still returned by caseBlockingFindings and blockingGlobalFindings,
 * so the publication plan and execution keep refusing them until a person resolves them.
 */
export const PUBLICATION_ONLY_FINDING_KINDS: readonly string[] = ['duplicate'];
export const isPublicationOnlyFinding = (f: Pick<FindingRecord, 'kind'>): boolean => PUBLICATION_ONLY_FINDING_KINDS.includes(f.kind);

/** Unresolved major findings that name this case block it. */
export function caseBlockingFindings(ws: Workspace, localCaseId: string): FindingRecord[] {
  return ws.findings.filter((f) => f.severity === 'major' && isUnresolved(f) && f.testCaseIds.includes(localCaseId));
}
/** Unresolved global (story-level) findings of major or minor severity block complete publication. */
export function blockingGlobalFindings(ws: Workspace): FindingRecord[] {
  return ws.findings.filter((f) => f.global && f.severity !== 'info' && isUnresolved(f));
}

export interface WorkspaceEvaluation {
  caseIssues: Record<string, ValidationIssue[]>;
  globalIssues: ValidationIssue[];
  coverage: CoverageMatrix;
  /** Per case: whether it may be marked ready / approved now, and why not. */
  readiness: Record<string, { ready: boolean; reasons: string[] }>;
  blockingGlobal: string[];
  counts: Record<CaseState, number>;
}

/**
 * Re-runs the Milestone 2 validators (schema, references, coverage, duplicates, sensitive data) over the
 * current working copy, excluding excluded cases, and recomputes coverage. Pure; nothing is written.
 */
export function evaluateWorkspace(ws: Workspace, run: LoadedRun, opts: { maxTestCases: number; allowTicketValues: boolean }): WorkspaceEvaluation {
  const active = ws.cases.filter((c) => c.state !== 'Excluded');
  const design: TestDesign = { ...run.design, testCases: active.map((c) => c.case) };
  // A historical run is evaluated under the coverage rules it was generated with (R.7B.4).
  const v = validateTestDesign(design, { dossier: run.dossier, analysis: run.analysis, maxTestCases: opts.maxTestCases, allowTicketValues: opts.allowTicketValues, coverageRules: coverageRulesOf(run.manifest) });
  const caseIssues: Record<string, ValidationIssue[]> = Object.fromEntries(ws.cases.map((c) => [c.localCaseId, []]));
  const globalIssues: ValidationIssue[] = [];
  for (const issue of v.issues) {
    // Excluded cases leave gaps in the TC-nnn sequence; uniqueness is checked separately below.
    if (/Local case IDs must be sequential/.test(issue.message)) continue;
    const m = /^testCases\[(\d+)\]/.exec(issue.path);
    const target = m ? active[Number(m[1])] : undefined;
    if (target) caseIssues[target.localCaseId].push(issue);
    else globalIssues.push(issue);
  }
  const seen = new Set<string>();
  for (const c of ws.cases) {
    if (seen.has(c.localCaseId)) globalIssues.push({ severity: 'error', path: 'cases', message: `Duplicate local case ID ${c.localCaseId}.` });
    seen.add(c.localCaseId);
    if (c.case.localCaseId !== c.localCaseId) caseIssues[c.localCaseId].push({ severity: 'error', path: c.localCaseId, message: 'Case content has a different localCaseId.' });
  }
  const coverage = buildCoverageMatrix(run.dossier, run.analysis, design, run.review);
  const readiness: WorkspaceEvaluation['readiness'] = {};
  for (const c of ws.cases) {
    const reasons: string[] = [];
    const errors = caseIssues[c.localCaseId].filter((i) => i.severity === 'error');
    if (errors.length) reasons.push(`${errors.length} validation error(s): ${errors.map((e) => e.message).join(' | ')}`);
    // Approval readiness only: publication-only findings stay blocking in caseBlockingFindings, which the publication plan uses.
    for (const f of caseBlockingFindings(ws, c.localCaseId)) if (!isPublicationOnlyFinding(f)) reasons.push(`unresolved major finding ${f.findingId}`);
    if (c.state === 'Excluded') reasons.push('case is excluded');
    if (c.state === 'Published') reasons.push('case is already published');
    readiness[c.localCaseId] = { ready: reasons.length === 0, reasons };
  }
  const counts = Object.fromEntries(CaseState.options.map((s) => [s, ws.cases.filter((c) => c.state === s).length])) as Record<CaseState, number>;
  return { caseIssues, globalIssues, coverage, readiness, blockingGlobal: blockingGlobalFindings(ws).map((f) => f.findingId), counts };
}

export interface WorkspaceDeps {
  now?: () => Date;
  run?: (request: ClaudeRunRequest) => Promise<ClaudeRunOutcome>;
  executable?: string;
  executablePrefixArgs?: readonly string[];
  /** The run's current Review clarifications (ReviewService.agentContext), read once when an additional review starts. Absent: none. */
  clarifications?: (storyId: number, runId: string) => ClarificationContext;
}

export interface MutationContext {
  actor: string;
  /** Workspace revision the caller last saw; required for every change (optimistic concurrency). */
  expectedRevision: number;
}

export function defaultActor(): string {
  const name = (() => { try { return os.userInfo().username; } catch { return 'unknown'; } })();
  return /^[\w .@'-]{1,100}$/.test(name) ? name : 'unknown';
}

/**
 * Review workspace for one generation run. All user changes go to a working copy stored separately
 * from the original AI artifacts; every change is validated, audited and guarded by revision checks.
 * Reusable by the CLI and the future web UI.
 */
export class WorkspaceService {
  private readonly now: () => Date;

  constructor(private readonly config: GatekeeperConfig, private readonly deps: WorkspaceDeps = {}) {
    this.now = deps.now ?? (() => new Date());
  }

  dir(storyId: number, runId: string): string {
    assertStoryId(storyId);
    assertRunId(runId);
    return within(this.config.artifactRoot, String(storyId), 'workspaces', runId);
  }
  private file(storyId: number, runId: string, name: string): string { return within(this.dir(storyId, runId), name); }

  loadRun(storyId: number, runId: string): LoadedRun {
    const run = loadRun(this.config.artifactRoot, storyId, runId);
    // Milestone R.4: run manifests name their Gatekeeper project as gatekeeperProject (inputProject is the ADO project).
    try { checkRecordProject(this.config.project, run.manifest.gatekeeperProject, `Run ${runId}`); } catch (error) { if (error instanceof ProjectBindingError) throw new WorkspaceError('invalid-state', error.message); throw error; }
    // Several configured projects: a run that records its ADO project is only usable under that project. A run
    // that records none was bound to its project by an explicit selection, never by a guess (core/adoTargets.ts).
    if (this.config.multiProject && !this.config.publicationDestination) {
      const recorded = run.manifest.inputProject;
      if (typeof recorded === 'string' && recorded.trim().toLowerCase() !== this.config.target.project.toLowerCase()) {
        throw new WorkspaceError('invalid-state', `Run ${runId} was created for project "${recorded}", not "${this.config.target.project}".`);
      }
    }
    return run;
  }

  read(storyId: number, runId: string): Workspace | null {
    const raw = readJsonIfExists(this.file(storyId, runId, 'workspace.json'));
    if (raw === null) return null;
    const ws = Workspace.parse(raw);
    // Milestone R.4: never use a workspace of another project, or an untagged one outside the SM1 namespace.
    try { checkRecordProject(this.config.project, ws.project, `The review workspace of run ${runId}`); } catch (error) { if (error instanceof ProjectBindingError) throw new WorkspaceError('invalid-state', error.message); throw error; }
    return ws;
  }

  require(storyId: number, runId: string): Workspace {
    const ws = this.read(storyId, runId);
    if (!ws) throw new WorkspaceError('not-found', `No review workspace for story ${storyId} run ${runId}. Create one first (sm1:workspace init).`);
    return ws;
  }

  /** Story-level list of runs that have a workspace. */
  listWorkspaces(storyId: number): string[] {
    assertStoryId(storyId);
    const d = within(this.config.artifactRoot, String(storyId), 'workspaces');
    if (!existsSync(d)) return [];
    return readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory() && existsSync(within(d, e.name, 'workspace.json'))).map((e) => e.name).sort();
  }

  evaluate(ws: Workspace, run?: LoadedRun): WorkspaceEvaluation {
    return evaluateWorkspace(ws, run ?? this.loadRun(ws.storyId, ws.runId), { maxTestCases: this.config.generation.maxTestCases, allowTicketValues: this.config.generation.allowTicketValues });
  }

  audit(storyId: number, runId: string): { entries: AuditEntry[]; chainValid: boolean } {
    return readAudit(this.file(storyId, runId, 'audit.jsonl'));
  }

  /** Creates the working copy from the original generated cases. Never auto-approves anything. */
  async init(storyId: number, runId: string, actor: string): Promise<Workspace> {
    Actor.parse(actor);
    const run = this.loadRun(storyId, runId);
    return withLock(this.dir(storyId, runId), () => {
      if (this.read(storyId, runId)) throw new WorkspaceError('exists', `A workspace already exists for run ${runId}.`);
      const at = this.now().toISOString();
      const integrity = new Map(run.integrity.map((i) => [i.name, i.actual]));
      const cases: WorkingCase[] = run.design.testCases.map((c) => ({
        localCaseId: c.localCaseId, origin: 'generated', case: c, revision: 1, contentHash: caseHash(c), originalContentHash: caseHash(c),
        state: 'NeedsReview', approval: null, exclusion: null, publication: null, updatedAt: at, updatedBy: actor,
      }));
      const hashes = Object.fromEntries(cases.map((c) => [c.localCaseId, c.contentHash]));
      const findings: FindingRecord[] = (run.review?.findings ?? []).map((f) => ({
        findingId: f.findingId, reviewId: 'initial', severity: f.severity, kind: f.kind, testCaseIds: f.testCaseIds, global: f.testCaseIds.length === 0,
        description: f.description, correction: f.correction,
        reviewedCaseHashes: Object.fromEntries(f.testCaseIds.filter((id) => hashes[id]).map((id) => [id, hashes[id]])),
        resolution: null, resolutionHistory: [],
      }));
      if (!run.review) {
        findings.push({
          findingId: 'WS-NO-REVIEW', reviewId: 'workspace', severity: 'major', kind: 'other', testCaseIds: [], global: true,
          description: `The independent review of this run did not complete (status: ${run.reviewStatus}). The cases are unreviewed.`,
          correction: 'Run an additional AI review, then resolve this finding, or have an authorized reviewer accept it explicitly.',
          reviewedCaseHashes: {}, resolution: null, resolutionHistory: [],
        });
      }
      const ws: Workspace = {
        schemaVersion: WORKSPACE_SCHEMA_VERSION, project: this.config.project.id, storyId, runId, createdAt: at, createdBy: actor, revision: 1, updatedAt: at,
        source: {
          runStatus: run.status, rootRevision: run.design.rootRevision, designSha256: integrity.get('test_generation') ?? '',
          reviewSha256: run.review ? (integrity.get('test_generation') ?? null) : null, reviewStatus: run.reviewStatus,
        },
        cases, findings,
        reviews: run.review ? [{ reviewId: 'initial', at: String(run.manifest.finishedAt ?? at), by: 'sm1-review', status: run.reviewStatus, findings: run.review.findings.length, reviewedRevision: 1, file: 'stages/test_generation/output.json' }] : [],
        storyReassessment: null,
        clarifications: [],
        publicationDestination: null,
      };
      this.save(ws, actor, 'workspace-created', { runStatus: run.status, cases: cases.length, findings: findings.length });
      return ws;
    });
  }

  private save(ws: Workspace, actor: string, action: string, details: Record<string, unknown>): void {
    Workspace.parse(ws);
    writeJsonAtomic(this.file(ws.storyId, ws.runId, 'workspace.json'), ws);
    appendAudit(this.file(ws.storyId, ws.runId, 'audit.jsonl'), { at: ws.updatedAt, actor, action, workspaceRevision: ws.revision, details });
    // The decision is already saved and audited; the mirror is repaired by the next change or the next Review open if this fails.
    try { writeJsonAtomic(this.approvedPath(ws.storyId, ws.runId), this.decisionsOf(ws.storyId, ws.runId, ws.revision, ws.updatedAt, ws.cases.map((c) => [c.localCaseId, decisionOf(c)]))); } catch { /* derived file only */ }
  }

  private approvedPath(storyId: number, runId: string): string { return within(this.config.artifactRoot, String(storyId), runId, 'review', 'approved.json'); }

  private decisionsOf(storyId: number, runId: string, workspaceRevision: number, updatedAt: string, entries: ReadonlyArray<readonly [string, DecisionStatus]>): ApprovedFile {
    return { schemaVersion: '1.0', ...(this.config.project.id ? { project: this.config.project.id } : {}), storyId, runId, workspaceRevision, updatedAt, cases: entries.map(([localCaseId, status]) => ({ localCaseId, status })) };
  }

  /**
   * Creates or repairs review/approved.json from the existing approval records. With a workspace it runs under the workspace lock and writes
   * only when the stored decisions differ; without one every case of the run is pending, written only if the file is missing. Never changes
   * a decision, an approval or the audit.
   */
  async syncDecisions(storyId: number, runId: string, runCaseIds: readonly string[]): Promise<void> {
    const file = this.approvedPath(storyId, runId);
    if (!this.read(storyId, runId)) {
      if (existsSync(file)) return;
      try { writeJsonExclusive(file, this.decisionsOf(storyId, runId, 0, this.now().toISOString(), [...runCaseIds].sort().map((id) => [id, 'pending'] as const))); } catch { /* another writer created it first, or it cannot be written */ }
      return;
    }
    await withLock(this.dir(storyId, runId), () => {
      const ws = this.require(storyId, runId);
      const entries = ws.cases.map((c) => [c.localCaseId, decisionOf(c)] as const);
      let stored: ApprovedFile | null = null;
      try { const raw = readJsonIfExists(file); stored = raw === null ? null : ApprovedFile.parse(raw); } catch { stored = null; }
      if (stored && stored.workspaceRevision === ws.revision && stored.cases.length === entries.length && stored.cases.every((c, i) => c.localCaseId === entries[i][0] && c.status === entries[i][1])) return;
      writeJsonAtomic(file, this.decisionsOf(storyId, runId, ws.revision, ws.updatedAt, entries));
    });
  }

  /** Locks, re-reads, checks the expected revision, applies `fn`, bumps the revision, saves and audits. */
  private async mutate<T>(storyId: number, runId: string, ctx: MutationContext, action: string, fn: (ws: Workspace, at: string) => { result: T; details: Record<string, unknown> }): Promise<T> {
    Actor.parse(ctx.actor);
    return withLock(this.dir(storyId, runId), () => {
      const ws = this.require(storyId, runId);
      if (ws.revision !== ctx.expectedRevision) {
        throw new StaleRevisionError(`Workspace changed since you loaded it (expected revision ${ctx.expectedRevision}, current ${ws.revision}). Reload and reapply your change.`, ctx.expectedRevision, ws.revision);
      }
      const at = this.now().toISOString();
      const { result, details } = fn(ws, at);
      ws.revision += 1;
      ws.updatedAt = at;
      this.save(ws, ctx.actor, action, details);
      return result;
    });
  }

  private getCase(ws: Workspace, localCaseId: string): WorkingCase {
    const c = ws.cases.find((x) => x.localCaseId === localCaseId);
    if (!c) throw new WorkspaceError('not-found', `Case ${localCaseId} is not in this workspace.`);
    return c;
  }

  private checkCaseRevision(c: WorkingCase, expectedCaseRevision: number): void {
    if (c.revision !== expectedCaseRevision) {
      throw new StaleRevisionError(`Case ${c.localCaseId} changed since you loaded it (expected revision ${expectedCaseRevision}, current ${c.revision}).`, expectedCaseRevision, c.revision);
    }
  }

  /**
   * Issues for `candidate` in context, plus any error the change would newly cause on another case
   * (for example a duplicate of that case's steps).
   */
  private validateSingle(ws: Workspace, localCaseId: string, candidate: TestCase): ValidationIssue[] {
    const run = this.loadRun(ws.storyId, ws.runId);
    const errorsElsewhere = (e: WorkspaceEvaluation): Set<string> => new Set(Object.entries(e.caseIssues)
      .filter(([id]) => id !== localCaseId).flatMap(([id, list]) => list.filter((i) => i.severity === 'error').map((i) => `${id}: ${i.message}`)));
    const before = errorsElsewhere(this.evaluate(ws, run));
    const exists = ws.cases.some((c) => c.localCaseId === localCaseId);
    const placeholder: WorkingCase = {
      localCaseId, origin: 'manual', case: candidate, revision: 1, contentHash: caseHash(candidate), originalContentHash: null, state: 'Draft',
      approval: null, exclusion: null, publication: null, updatedAt: '', updatedBy: 'unknown',
    };
    const trial: Workspace = {
      ...ws,
      cases: exists ? ws.cases.map((c) => (c.localCaseId === localCaseId ? { ...c, case: candidate } : c)) : [...ws.cases, placeholder],
    };
    const after = this.evaluate(trial, run);
    const introduced = [...errorsElsewhere(after)].filter((m) => !before.has(m))
      .map((message): ValidationIssue => ({ severity: 'error', path: localCaseId, message: `This change causes a new error on another case: ${message}` }));
    return [...(after.caseIssues[localCaseId] ?? []), ...introduced];
  }

  /**
   * Saves an edited case. The content is validated with the Milestone 2 schema and reference rules; a
   * changed case loses its approval and returns to NeedsReview. Findings are never resolved by this.
   */
  /**
   * Validates a draft without saving anything (schema, references and effects on other cases), so an
   * editor can show errors immediately. localCaseId null validates a new manual case.
   */
  validateDraft(storyId: number, runId: string, localCaseId: string | null, content: unknown): ValidationIssue[] {
    const ws = this.require(storyId, runId);
    const id = localCaseId ?? `TC-${String(Math.max(0, ...ws.cases.map((c) => Number(c.localCaseId.slice(3)))) + 1).padStart(3, '0')}`;
    const candidate = content && typeof content === 'object' ? { ...(content as Record<string, unknown>), localCaseId: id } : content;
    const parsed = TestCase.safeParse(candidate);
    if (!parsed.success) return parsed.error.issues.map((i) => ({ severity: 'error' as const, path: i.path.join('.') || id, message: i.message }));
    return this.validateSingle(ws, id, parsed.data);
  }

  async editCase(storyId: number, runId: string, ctx: MutationContext & { localCaseId: string; expectedCaseRevision: number; content: unknown }): Promise<{ case: WorkingCase; issues: ValidationIssue[] }> {
    const parsed = TestCase.safeParse(ctx.content);
    if (!parsed.success) throw new WorkspaceError('invalid-input', `Edited case does not match the test case schema: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
    const content = parsed.data;
    if (content.localCaseId !== ctx.localCaseId) throw new WorkspaceError('invalid-input', `The local case ID cannot be changed (${ctx.localCaseId} -> ${content.localCaseId}).`);
    return this.mutate(storyId, runId, ctx, 'case-edited', (ws, at) => {
      const c = this.getCase(ws, ctx.localCaseId);
      this.checkCaseRevision(c, ctx.expectedCaseRevision);
      if (c.state === 'Published') throw new WorkspaceError('invalid-state', `${c.localCaseId} is already published; changing the ADO case requires a separate, explicitly approved extension.`);
      if (c.state === 'Excluded') throw new WorkspaceError('invalid-state', `${c.localCaseId} is excluded; restore it before editing.`);
      const newHash = caseHash(content);
      if (newHash === c.contentHash) throw new WorkspaceError('invalid-input', `No change: the content of ${c.localCaseId} is identical.`);
      const issues = this.validateSingle(ws, c.localCaseId, content);
      const errors = issues.filter((i) => i.severity === 'error');
      if (errors.length) throw new WorkspaceError('validation-failed', `Edited ${c.localCaseId} fails validation: ${errors.map((e) => e.message).join(' | ')}`, { issues });
      const invalidated = c.approval !== null;
      const previous = { revision: c.revision, contentHash: c.contentHash, state: c.state };
      Object.assign(c, { case: content, revision: c.revision + 1, contentHash: newHash, approval: null, state: c.state === 'Draft' ? 'Draft' : 'NeedsReview', updatedAt: at, updatedBy: ctx.actor });
      return { result: { case: c, issues }, details: { localCaseId: c.localCaseId, previous, revision: c.revision, contentHash: newHash, approvalInvalidated: invalidated } };
    });
  }

  /** Adds a manually authored case (next TC-nnn), validated like generated cases; starts as Draft. */
  async addManualCase(storyId: number, runId: string, ctx: MutationContext & { content: unknown }): Promise<{ case: WorkingCase; issues: ValidationIssue[] }> {
    return this.mutate(storyId, runId, ctx, 'case-added', (ws, at) => {
      const next = `TC-${String(Math.max(0, ...ws.cases.map((c) => Number(c.localCaseId.slice(3)))) + 1).padStart(3, '0')}`;
      const raw = (ctx.content && typeof ctx.content === 'object') ? { ...(ctx.content as Record<string, unknown>), localCaseId: next, status: 'Not Executed' } : ctx.content;
      const parsed = TestCase.safeParse(raw);
      if (!parsed.success) throw new WorkspaceError('invalid-input', `Manual case does not match the test case schema: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
      const issues = this.validateSingle(ws, next, parsed.data);
      const errors = issues.filter((i) => i.severity === 'error');
      if (errors.length) throw new WorkspaceError('validation-failed', `Manual case fails validation: ${errors.map((e) => e.message).join(' | ')}`, { issues });
      const c: WorkingCase = {
        localCaseId: next, origin: 'manual', case: parsed.data, revision: 1, contentHash: caseHash(parsed.data), originalContentHash: null,
        state: 'Draft', approval: null, exclusion: null, publication: null, updatedAt: at, updatedBy: ctx.actor,
      };
      ws.cases.push(c);
      return { result: { case: c, issues }, details: { localCaseId: next, contentHash: c.contentHash } };
    });
  }

  async excludeCase(storyId: number, runId: string, ctx: MutationContext & { localCaseId: string; reason: string }): Promise<WorkingCase> {
    if (ctx.reason.trim().length < MIN_RATIONALE) throw new WorkspaceError('invalid-input', `Give a reason of at least ${MIN_RATIONALE} characters for excluding a case.`);
    return this.mutate(storyId, runId, ctx, 'case-excluded', (ws, at) => {
      const c = this.getCase(ws, ctx.localCaseId);
      if (c.state === 'Published') throw new WorkspaceError('invalid-state', `${c.localCaseId} is already published and cannot be excluded.`);
      if (c.state === 'Excluded') throw new WorkspaceError('invalid-state', `${c.localCaseId} is already excluded.`);
      const previous = c.state;
      Object.assign(c, { state: 'Excluded', approval: null, exclusion: { reason: ctx.reason.trim(), by: ctx.actor, at }, updatedAt: at, updatedBy: ctx.actor });
      return { result: c, details: { localCaseId: c.localCaseId, previous, reason: ctx.reason.trim() } };
    });
  }

  async restoreCase(storyId: number, runId: string, ctx: MutationContext & { localCaseId: string }): Promise<WorkingCase> {
    return this.mutate(storyId, runId, ctx, 'case-restored', (ws, at) => {
      const c = this.getCase(ws, ctx.localCaseId);
      if (c.state !== 'Excluded') throw new WorkspaceError('invalid-state', `${c.localCaseId} is not excluded.`);
      Object.assign(c, { state: c.origin === 'manual' ? 'Draft' : 'NeedsReview', exclusion: null, updatedAt: at, updatedBy: ctx.actor });
      return { result: c, details: { localCaseId: c.localCaseId } };
    });
  }

  /** Moves a case to ReadyForApproval once it validates and no unresolved major finding names it. */
  async markReady(storyId: number, runId: string, ctx: MutationContext & { localCaseId: string; expectedCaseRevision: number }): Promise<WorkingCase> {
    return this.mutate(storyId, runId, ctx, 'case-ready', (ws, at) => {
      const c = this.getCase(ws, ctx.localCaseId);
      this.checkCaseRevision(c, ctx.expectedCaseRevision);
      if (!['Draft', 'NeedsReview', 'PublicationFailed'].includes(c.state)) throw new WorkspaceError('invalid-state', `${c.localCaseId} is ${c.state}; only Draft, NeedsReview or PublicationFailed cases can be marked ready.`);
      const r = this.evaluate(ws).readiness[c.localCaseId];
      if (!r.ready) throw new WorkspaceError('blocked', `${c.localCaseId} is not ready: ${r.reasons.join('; ')}`, { reasons: r.reasons });
      const previous = c.state;
      Object.assign(c, { state: 'ReadyForApproval', updatedAt: at, updatedBy: ctx.actor });
      return { result: c, details: { localCaseId: c.localCaseId, previous, revision: c.revision } };
    });
  }

  /**
   * Approves exactly one case revision. The approval stores the content hash, so any later edit
   * invalidates it. Requires an explicit call per case; nothing is approved automatically.
   */
  async approveCase(storyId: number, runId: string, ctx: MutationContext & { localCaseId: string; expectedCaseRevision: number; expectedContentHash: string; note?: string }): Promise<WorkingCase> {
    this.authorize(ctx.actor, 'approve test cases');
    return this.mutate(storyId, runId, ctx, 'case-approved', (ws, at) => {
      const c = this.getCase(ws, ctx.localCaseId);
      this.checkCaseRevision(c, ctx.expectedCaseRevision);
      if (c.contentHash !== ctx.expectedContentHash) throw new StaleRevisionError(`The content of ${c.localCaseId} differs from what you reviewed (hash mismatch).`, ctx.expectedContentHash, c.contentHash);
      if (c.state !== 'ReadyForApproval') throw new WorkspaceError('invalid-state', `${c.localCaseId} is ${c.state}; mark it ready for approval first.`);
      const r = this.evaluate(ws).readiness[c.localCaseId];
      if (!r.ready) throw new WorkspaceError('blocked', `${c.localCaseId} cannot be approved: ${r.reasons.join('; ')}`, { reasons: r.reasons });
      Object.assign(c, { state: 'Approved', approval: { by: ctx.actor, at, caseRevision: c.revision, contentHash: c.contentHash, note: ctx.note?.trim() || null }, updatedAt: at, updatedBy: ctx.actor });
      return { result: c, details: { localCaseId: c.localCaseId, revision: c.revision, contentHash: c.contentHash } };
    });
  }

  /** Withdraws an approval explicitly (the case returns to ReadyForApproval). */
  async revokeApproval(storyId: number, runId: string, ctx: MutationContext & { localCaseId: string; reason: string }): Promise<WorkingCase> {
    return this.mutate(storyId, runId, ctx, 'approval-revoked', (ws, at) => {
      const c = this.getCase(ws, ctx.localCaseId);
      if (c.state !== 'Approved') throw new WorkspaceError('invalid-state', `${c.localCaseId} is not approved.`);
      Object.assign(c, { state: 'ReadyForApproval', approval: null, updatedAt: at, updatedBy: ctx.actor });
      return { result: c, details: { localCaseId: c.localCaseId, reason: ctx.reason } };
    });
  }

  /**
   * Records a human resolution for one finding. Never inferred: every resolution names its kind,
   * rationale, actor, workspace revision and the revisions of the affected cases.
   */
  async resolveFinding(storyId: number, runId: string, ctx: MutationContext & { findingId: string; kind: ResolutionKind; rationale: string }): Promise<FindingRecord> {
    const kind = ResolutionKind.parse(ctx.kind);
    const rationale = ctx.rationale.trim();
    if (kind !== 'pending-ai-review' && rationale.length < MIN_RATIONALE) throw new WorkspaceError('invalid-input', `A ${kind} resolution needs a rationale of at least ${MIN_RATIONALE} characters.`);
    if (kind === 'accepted') this.authorize(ctx.actor, 'accept global findings', { strict: true });
    return this.mutate(storyId, runId, ctx, 'finding-resolved', (ws, at) => {
      const f = ws.findings.find((x) => x.findingId === ctx.findingId);
      if (!f) throw new WorkspaceError('not-found', `Finding ${ctx.findingId} does not exist.`);
      const affected = f.testCaseIds.map((id) => this.getCase(ws, id));
      if (kind === 'accepted' && !f.global) throw new WorkspaceError('invalid-input', `${f.findingId} names specific cases; "accepted" applies to global findings only. Edit, dismiss or exclude instead.`);
      if (kind === 'excluded-from-publication' && f.global) throw new WorkspaceError('invalid-input', `${f.findingId} is a global finding; it names no cases to exclude.`);
      if (kind === 'resolved-by-edit' && !f.global) {
        const unedited = affected.filter((c) => c.state !== 'Excluded' && f.reviewedCaseHashes[c.localCaseId] === c.contentHash);
        if (unedited.length) throw new WorkspaceError('invalid-state', `${f.findingId} cannot be resolved by editing: ${unedited.map((c) => c.localCaseId).join(', ')} unchanged since the finding was raised.`);
      }
      if (kind === 'excluded-from-publication') {
        for (const c of affected) {
          if (c.state === 'Published') throw new WorkspaceError('invalid-state', `${c.localCaseId} is already published and cannot be excluded.`);
          if (c.state !== 'Excluded') Object.assign(c, { state: 'Excluded', approval: null, exclusion: { reason: `Finding ${f.findingId}: ${rationale}`, by: ctx.actor, at }, updatedAt: at, updatedBy: ctx.actor });
        }
      }
      const resolution: Resolution = {
        kind, rationale, by: ctx.actor, at, reviewRevision: ws.revision,
        caseRevisions: Object.fromEntries(affected.map((c) => [c.localCaseId, c.revision])),
      };
      f.resolution = resolution;
      f.resolutionHistory.push(resolution);
      return { result: f, details: { findingId: f.findingId, kind, rationale, caseRevisions: resolution.caseRevisions } };
    });
  }

  /** Records a user clarification. It never changes the source data, cases or findings. */
  async addClarification(storyId: number, runId: string, ctx: MutationContext & { text: string; relatesTo: string | null }): Promise<Clarification> {
    const text = ctx.text.trim();
    if (text.length < 3) throw new WorkspaceError('invalid-input', 'A clarification needs some text.');
    return this.mutate(storyId, runId, ctx, 'clarification-added', (ws, at) => {
      const c = Clarification.parse({ clarificationId: `CL-${String(ws.clarifications.length + 1).padStart(3, '0')}`, text, relatesTo: ctx.relatesTo, by: ctx.actor, at });
      ws.clarifications.push(c);
      return { result: c, details: { clarificationId: c.clarificationId, relatesTo: c.relatesTo } };
    });
  }

  /** Saves the destination the user selected; it is only a preference and authorizes nothing. */
  async saveDestination(storyId: number, runId: string, ctx: MutationContext & { destination: unknown }): Promise<DestinationPreference> {
    const parsed = DestinationPreference.safeParse(ctx.destination);
    if (!parsed.success) throw new WorkspaceError('invalid-input', `Invalid destination: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
    const d = parsed.data;
    if (d.suite !== undefined && d.newSuiteName !== undefined) throw new WorkspaceError('invalid-input', 'Choose either an existing suite or a new suite name, not both.');
    return this.mutate(storyId, runId, ctx, 'destination-saved', (ws) => {
      ws.publicationDestination = d;
      return { result: d, details: { destination: d } };
    });
  }

  /** Records an explicit human reassessment after the story changed since analysis. */
  async recordStoryReassessment(storyId: number, runId: string, ctx: MutationContext & { toRevision: number; rationale: string }): Promise<Workspace> {
    if (!Number.isInteger(ctx.toRevision) || ctx.toRevision <= 0) throw new WorkspaceError('invalid-input', 'The reassessed story revision must be a positive integer.');
    if (ctx.rationale.trim().length < MIN_RATIONALE) throw new WorkspaceError('invalid-input', `Explain the reassessment in at least ${MIN_RATIONALE} characters.`);
    this.authorize(ctx.actor, 'reassess story changes');
    return this.mutate(storyId, runId, ctx, 'story-reassessed', (ws, at) => {
      if (ws.source.rootRevision !== null && ctx.toRevision <= ws.source.rootRevision) throw new WorkspaceError('invalid-input', `Revision ${ctx.toRevision} is not newer than the analysed revision ${ws.source.rootRevision}.`);
      ws.storyReassessment = { fromRevision: ws.source.rootRevision, toRevision: ctx.toRevision, rationale: ctx.rationale.trim(), by: ctx.actor, at };
      return { result: ws, details: { fromRevision: ws.source.rootRevision, toRevision: ctx.toRevision, rationale: ctx.rationale.trim() } };
    });
  }

  /**
   * Runs an additional independent AI review of the current working copy in a fresh tool-less session,
   * from the run's stored dossier and analysis (no rediscovery, no regeneration). New findings are added
   * unresolved; existing findings are left for the human to resolve.
   */
  async runAdditionalReview(storyId: number, runId: string, ctx: MutationContext): Promise<{ reviewId: string; status: string; findings: FindingRecord[]; outcome: ClaudeRunOutcome }> {
    Actor.parse(ctx.actor);
    const ws = this.require(storyId, runId);
    if (ws.revision !== ctx.expectedRevision) throw new StaleRevisionError(`Workspace changed since you loaded it (expected revision ${ctx.expectedRevision}, current ${ws.revision}).`, ctx.expectedRevision, ws.revision);
    const run = this.loadRun(storyId, runId);
    const g = this.config.generation;
    const active = ws.cases.filter((c) => c.state !== 'Excluded');
    if (active.length === 0) throw new WorkspaceError('invalid-state', 'No active cases to review.');
    const design: TestDesign = { ...run.design, testCases: active.map((c) => c.case) };
    const evaluation = this.evaluate(ws, run);
    const warnings = [...Object.values(evaluation.caseIssues).flat(), ...evaluation.globalIssues].filter((i) => i.severity === 'warning');
    const pack = buildSourcePack(run.dossier, run.analysis, { maxFieldChars: g.maxFieldChars, maxPackChars: g.maxPackChars });
    // R.8B-B1: the same frozen design evidence as the run's generation and review (never the current collection).
    let snapshot;
    try { snapshot = requireRunSnapshot(this.config.artifactRoot, storyId, runId); } catch (error) { if (error instanceof SnapshotError) throw new WorkspaceError('invalid-state', error.message); throw error; }
    const evidence = resourcePromptBlock(evidenceEntries(snapshot, 'generation'));
    // The run's Review answers, frozen for this review: read once, before the session starts.
    const clarifications = this.deps.clarifications?.(storyId, runId) ?? null;
    const runFn = this.deps.run ?? runClaude;
    const outcome = await runFn({
      executable: this.deps.executable ?? resolveClaudeExecutable(this.config.claudePath),
      executablePrefixArgs: this.deps.executablePrefixArgs,
      cwd: this.config.repoRoot,
      prompt: reviewPrompt(g.reviewSkillPath, storyId, pack, design, warnings, promptProjectContext(this.config.project, 'review'), evidence, designClarificationsBlock(clarifications, true)),
      appendSystemPrompt: reviewSystemPrompt(storyId, this.config.project.displayName) + (evidence.length ? `\n${RESOURCE_SYSTEM_LINE}` : ''),
      jsonSchema: reviewJsonSchema(),
      model: this.config.model,
      timeoutMs: this.config.timeoutMs,
      maxBudgetUsd: g.reviewBudgetUsd,
      maxMcpOutputTokens: this.config.maxMcpOutputTokens,
      toolProfile: 'none',
      maxOutputTokens: g.maxOutputTokens,
      session: { stage: 'TestReview', storyId, runId, toolProfile: 'none' },
    });
    const reviewedHashes = Object.fromEntries(active.map((c) => [c.localCaseId, c.contentHash]));
    const validation = outcome.ok ? validateReview(outcome.result?.structuredOutput, { dossier: run.dossier, analysis: run.analysis, design }) : null;
    const status = !outcome.ok ? 'failed' : validation?.valid ? 'complete' : 'invalid';
    return withLock(this.dir(storyId, runId), () => {
      const current = this.require(storyId, runId);
      const n = current.reviews.filter((r) => r.reviewId.startsWith('AR')).length + 1;
      const reviewId = `AR${n}`;
      const fileName = `reviews/${reviewId}.json`;
      writeJsonExclusive(this.file(storyId, runId, fileName), {
        reviewId, status, at: this.now().toISOString(), by: ctx.actor, reviewedRevision: ws.revision, reviewedCaseHashes: reviewedHashes,
        context: 'fresh headless Claude session with no tools; input = stored source pack + current working copy',
        // R.8B-B1: present only when the run froze supplementary resources (the same design evidence).
        ...(evidence.length && snapshot ? { supplementaryResources: { digest: snapshot.digest, resources: stageEntries(snapshot, 'generation').map((e) => ({ resourceId: e.resourceId, revision: e.revision })) } } : {}),
        // Present only when Review answers were given to the session: which ones (by gap) and the digest of exactly what it received.
        ...(clarifications && clarifications.items.length ? { reviewClarifications: { digest: clarifications.digest, gapIds: clarifications.items.map((i) => i.gapId) } } : {}),
        runtime: { ok: outcome.ok, failure: outcome.failure, model: outcome.init?.model ?? null, costUsd: outcome.result?.totalCostUsd ?? null },
        issues: validation?.issues ?? [], review: validation?.review ?? outcome.result?.structuredOutput ?? null,
      });
      const added: FindingRecord[] = (validation?.valid ? validation.review!.findings : []).map((f) => ({
        findingId: `${reviewId}-${f.findingId}`, reviewId, severity: f.severity, kind: f.kind, testCaseIds: f.testCaseIds, global: f.testCaseIds.length === 0,
        description: f.description, correction: f.correction,
        reviewedCaseHashes: Object.fromEntries(f.testCaseIds.filter((id) => reviewedHashes[id]).map((id) => [id, reviewedHashes[id]])),
        resolution: null, resolutionHistory: [],
      }));
      const at = this.now().toISOString();
      current.findings.push(...added);
      current.reviews.push({ reviewId, at, by: ctx.actor, status, findings: added.length, reviewedRevision: ws.revision, file: fileName });
      current.revision += 1;
      current.updatedAt = at;
      this.save(current, ctx.actor, 'additional-review', { reviewId, status, findings: added.length, reviewedRevision: ws.revision, failure: outcome.failure?.kind ?? null });
      return { reviewId, status, findings: added, outcome };
    });
  }

  /** Publication bookkeeping (called by the publication executor only). */
  async recordPublication(storyId: number, runId: string, actor: string, updates: Array<{ localCaseId: string; publicationId: string; adoTestCaseId: number | null; status: 'Published' | 'PublicationFailed'; detail: string }>): Promise<void> {
    if (updates.length === 0) return;
    await withLock(this.dir(storyId, runId), () => {
      const ws = this.require(storyId, runId);
      const at = this.now().toISOString();
      for (const u of updates) {
        const c = this.getCase(ws, u.localCaseId);
        c.state = u.status;
        c.publication = { publicationId: u.publicationId, adoTestCaseId: u.adoTestCaseId, status: u.detail, at };
        c.updatedAt = at;
        c.updatedBy = actor;
      }
      ws.revision += 1;
      ws.updatedAt = at;
      this.save(ws, actor, 'publication-recorded', { updates });
    });
  }

  /**
   * Reviewer allowlist (SM1_AUTHORIZED_REVIEWERS). Strict actions (accepting global findings, approving a
   * publication) require the allowlist to be configured; other actions accept any local actor when it is
   * unset. The actor is the OS user name, which is not strong authentication (reported as a limitation).
   */
  authorize(actor: string, what: string, opts: { strict?: boolean } = {}): void {
    const list = this.config.publish?.authorizedReviewers ?? [];
    if (opts.strict && list.length === 0) {
      throw new WorkspaceError("unauthorized", `Only an authorized reviewer can ${what}; configure SM1_AUTHORIZED_REVIEWERS first.`);
    }
    if (list.length > 0 && !list.map((a) => a.toLowerCase()).includes(actor.toLowerCase())) {
      throw new WorkspaceError('unauthorized', `${actor} is not an authorized reviewer (SM1_AUTHORIZED_REVIEWERS) and cannot ${what}.`);
    }
  }
}

/**
 * The rule of WorkspaceService.authorize as a pure value, for read-only inspection (Milestone R.3):
 * 'not-configured' when the allowlist is empty (strict actions are then refused, other actions accept
 * any local actor), otherwise whether the actor is on it (case-insensitive). Names are never returned.
 */
export function reviewerStanding(authorizedReviewers: readonly string[], actor: string): 'authorized' | 'not-authorized' | 'not-configured' {
  if (authorizedReviewers.length === 0) return 'not-configured';
  return authorizedReviewers.map((a) => a.toLowerCase()).includes(actor.toLowerCase()) ? 'authorized' : 'not-authorized';
}
