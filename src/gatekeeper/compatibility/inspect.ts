import { readFileSync } from 'node:fs';
import path from 'node:path';
import { MANIFEST_SCHEMA_VERSION } from '../core/analyze';
import { checkRecordProject, ProjectBindingError, type ProjectContext } from '../projects/context';
import { defaultProjectContext } from '../projects/registry';
import { namespacedPublicationMarker } from '../core/publish/identity';
import { evaluatePlan } from '../core/execution/derive';
import { ATTEMPT_ID, countOutcomes, EvidenceIndex, ExecutionResults } from '../core/execution/results';
import { RESULT_PUBLICATION_FILE, ResultPublications } from '../core/execution/resultPublication';
import { Amendments, EXECUTION_ENGINE, EXECUTION_ENGINE_4B1, EXECUTION_ID, ExecutionApprovals, ExecutionPlan } from '../core/execution/schema';
import { PIPELINE_MANIFEST_SCHEMA_VERSION } from '../core/pipeline';
import { openRunStore, PipelineStoreError } from '../core/pipeline/runStore';
import { publicationMarker } from '../core/publish/adoFormat';
import { PublicationResultsRecord } from '../core/publish/execute';
import { PublicationApproval, publicationKeyOf, publicationPlanDigest, type PublicationPlan } from '../core/publish/plan';
import { Registry, type RegistryEntry } from '../core/publish/registry';
import { readRunView } from '../core/publish/runs';
import { inspectAuditChain, PUBLICATION_ID, RUN_ID, within } from '../core/publish/store';
import { caseHash, reviewerStanding, Workspace } from '../core/publish/workspace';
import { ADO_TARGET_SCHEMA_VERSION, AdoTargetPointer, AdoTargetRevision } from '../core/publish/adoTarget';
import { ReadOnlyTree } from './fsread';
import { REPORT_FOLDER, ReportRecord } from '../core/report/service';
import { hashOf } from '../core/publish/store';
import { ResourceCollection, ResourceRevision } from '../core/resources/schema';
import { contentHashOf, originalFileName, parseRunOnlyCollection, parseRunOnlyRevision, revisionFileName, RUN_ONLY_FOLDER } from '../core/resources/runonly/store';
import { planContextProblem, readRunSnapshot, SNAPSHOT_FILE } from '../core/resources/snapshot';
import {
  COMPATIBILITY_REPORT_VERSION, CompatibilityReport, FindingLog, overallStatus, statusCounts,
  type ArtifactType, type FindingStatus,
} from './report';

/**
 * Milestone R.3: read-only compatibility inspection of the artifact tree.
 *
 * Every record is evaluated with the schema and the rules that apply to it, using the framework's own
 * schemas (Zod), hash functions (canonical JSON hashing, file hashes), key and marker formulas, plan
 * digest, approval evaluation and audit chain rule. There is no second parser.
 *
 * Strictly read-only: nothing is initialized, repaired, normalized, re-hashed, rebuilt, created, locked,
 * persisted, reassessed or invalidated. No Claude session, browser, network or Azure DevOps access.
 * Symbolic links are reported and never followed; references never leave the artifact root; artifact
 * content is never executed or copied into the report.
 *
 * Corruption and incomplete workflows are kept apart: a plan without results, an approved but unapplied
 * publication, a case awaiting review or an interrupted attempt is INFO; a hash mismatch, a broken chain,
 * an unrecognized required schema or a dangling reference is FAIL.
 */
export interface InspectOptions {
  repoRoot: string;
  artifactRoot: string;
  /** The current reviewer allowlist (resolved like the services resolve it). Never echoed. */
  authorizedReviewers: readonly string[];
  storyId?: number;
  runId?: string;
  projectId?: string;
  /** Milestone R.4: the inspected project (default: SM1). Records of another project are FAIL. */
  project?: ProjectContext;
  product: { name: string; version: string };
  now?: () => Date;
}

export class InspectionScopeError extends Error {}

interface Ids { storyId?: number; runId?: string; publicationId?: string; executionId?: string }
type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const plural = (n: number, w: string): string => `${n} ${w}${n === 1 ? '' : 's'}`;
const MANIFEST_FILE_NAME = /^[a-z0-9][a-z0-9._-]*$/i;
const REVISION_FILE = /^execution-plan\.r(\d{4})\.json$/;
const PLANNER_SESSION = /^session-\d{3}\.json$/;

class Inspector {
  readonly tree: ReadOnlyTree;
  readonly log = new FindingLog();
  checks = 0;
  readonly counts = { stories: 0, runs: 0, workspaces: 0, cases: 0, caseApprovals: 0, publications: 0, registries: 0, executionPlans: 0, attempts: 0, evidence: 0, auditChains: 0, records: 0 };
  readonly limitations: string[] = [];

  readonly project: ProjectContext;
  constructor(private readonly o: InspectOptions) { this.tree = new ReadOnlyTree(o.artifactRoot); this.project = o.project ?? defaultProjectContext(); }

  /**
   * Milestone R.4: a record's project tag. Untagged records are SM1's only in the historical SM1 namespace;
   * a record of another project is never this project's. Only failures emit a finding.
   */
  private projectTag(ids: Ids, type: ArtifactType, abs: string, tag: unknown, what: string): boolean {
    try { checkRecordProject(this.project, tag, what); this.checks += 1; return true; } catch (error) {
      if (!(error instanceof ProjectBindingError)) throw error;
      this.checks += 1;
      this.add(ids, type, abs, 'project binding', 'FAIL', error.message);
      return false;
    }
  }

  /** The publication key rule of the project: SM1 recomputes the frozen key; namespaced keys bind the ADO target, which a local inspection cannot recompute. */
  private keyOk(storyId: number, runId: string, localCaseId: string, key: string): boolean {
    return this.project.policy.publicationIdentity === 'sm1-legacy' ? key === publicationKeyOf(storyId, runId, localCaseId) : /^[0-9a-f]{64}$/.test(key);
  }

  private markerOf(storyId: number, key: string): string {
    return this.project.policy.publicationIdentity === 'sm1-legacy' ? publicationMarker(storyId, key) : namespacedPublicationMarker(this.project.id, storyId, key);
  }

  private add(ids: Ids, type: ArtifactType, abs: string, check: string, status: FindingStatus, explanation: string, manual?: boolean): void {
    this.log.add({ ...ids, artifactType: type, location: this.tree.rel(abs), check, status, explanation, manualInvestigation: manual });
  }

  /** Counts one evaluated check; returns the condition so checks read naturally. */
  private c(cond: boolean): boolean { this.checks += 1; return cond; }

  /** Parses one JSON record; reports why it could not be read. Returns null then. */
  private record(ids: Ids, type: ArtifactType, abs: string, required: boolean): unknown | null {
    const r = this.tree.json(abs);
    this.checks += 1;
    if (r.state === 'ok') { this.counts.records += 1; return r.value; }
    if (r.state === 'missing') {
      if (required) this.add(ids, type, abs, 'required record present', 'FAIL', 'The record is missing.');
      return null;
    }
    if (r.state === 'link') this.add(ids, type, abs, 'no symbolic links', 'FAIL', 'The record is a symbolic link or junction; it was not followed.');
    else if (r.state === 'outside') this.add(ids, type, abs, 'path containment', 'FAIL', 'The record resolves outside the artifact root; it was not read.');
    else this.add(ids, type, abs, 'valid JSON', 'FAIL', 'The record is not valid JSON (damaged or truncated).');
    return null;
  }

  private linkCheck(ids: Ids, entries: ReturnType<ReadOnlyTree['list']>): void {
    for (const e of entries) if (e.kind === 'link') this.add(ids, 'unrecognized', e.abs, 'no symbolic links', 'FAIL', 'A symbolic link or junction inside the artifact root; it was not followed.');
  }

  private lockCheck(ids: Ids, dir: string): void {
    const lock = path.join(dir, '.lock');
    if (this.c(this.tree.kind(lock) !== 'missing')) {
      this.add(ids, 'lock', lock, 'no lock held', 'WARNING', 'A lock folder is present: another Gatekeeper process is writing, or one ended abnormally. It is replaced automatically after ten minutes; the inspection did not remove it.');
    }
  }

  private audit(ids: Ids, file: string, required: boolean, currentRevision: number | null): void {
    const a = inspectAuditChain(file);
    this.checks += 1;
    if (!a.exists) {
      if (required) this.add(ids, 'audit-chain', file, 'audit chain present', 'WARNING', 'The audit log is missing.');
      return;
    }
    this.counts.auditChains += 1;
    this.counts.records += a.entries;
    if (this.c(a.unparsable.length > 0)) this.add(ids, 'audit-chain', file, 'valid JSON lines', 'FAIL', `Lines ${a.unparsable.slice(0, 10).join(', ')} are not valid JSON entries.`);
    if (this.c(a.firstBreak !== null)) {
      const why = a.firstBreak!.reason === 'prevHash' ? 'the entry does not reference the previous entry\'s hash' : a.firstBreak!.reason === 'hash' ? 'the entry\'s hash does not match its content' : a.firstBreak!.reason === 'seq' ? 'the sequence number is not continuous' : 'the line is not a valid entry';
      this.add(ids, 'audit-chain', file, 'hash chain intact', 'FAIL', `The chain breaks at line ${a.firstBreak!.line}: ${why}. Nothing was repaired.`);
      return;
    }
    const last = [...a.revisions].reverse().find((r) => r !== null) ?? null;
    if (currentRevision !== null && last !== null && this.c(last > currentRevision)) {
      this.add(ids, 'audit-chain', file, 'revision references', 'FAIL', `The audit log records revision ${last}, later than the record's revision ${currentRevision}.`);
      return;
    }
    if (currentRevision !== null && last !== null && this.c(last < currentRevision)) {
      this.add(ids, 'audit-chain', file, 'revision references', 'WARNING', `The last audit entry records revision ${last}; the record is at revision ${currentRevision} (an interrupted write between saving and auditing).`);
      return;
    }
    this.add(ids, 'audit-chain', file, 'hash chain intact', 'PASS', `${plural(a.entries, 'entry')}; the chain and sequence are intact.`);
  }

  // ------------------------------------------------------------------ tree

  run_(): void {
    const root = this.o.artifactRoot;
    if (this.tree.kind(root) === 'missing') {
      this.add({}, 'artifact-root', root, 'artifact root present', 'NOT_APPLICABLE', 'The artifact root does not exist yet (it is created by the first run); there is nothing to inspect.', false);
      return;
    }
    if (this.tree.kind(root) === 'link') {
      this.add({}, 'artifact-root', root, 'no symbolic links', 'FAIL', 'The artifact root is a symbolic link or junction; it was not followed.');
      return;
    }
    const entries = this.tree.list(root);
    this.linkCheck({}, entries);
    const stories = entries.filter((e) => e.kind === 'dir' && /^\d+$/.test(e.name) && Number(e.name) > 0);
    if (this.o.storyId !== undefined) {
      const s = stories.find((e) => Number(e.name) === this.o.storyId);
      if (!s) {
        this.add({ storyId: this.o.storyId }, 'story', path.join(root, String(this.o.storyId)), 'story artifacts present', 'NOT_APPLICABLE', `There are no artifacts for story ${this.o.storyId}.`, false);
        return;
      }
      this.story(Number(s.name), s.abs);
      return;
    }
    for (const e of entries) {
      if (e.kind === 'link') continue;
      if (stories.includes(e)) continue;
      const note = e.name === '_guard-validation'
        ? 'Guard validation records from the Milestone 3B live validation; not a story folder. Not inspected.'
        : 'Not a story folder; not inspected.';
      this.add({}, 'unrecognized', e.abs, 'recognized artifact', 'INFO', note, false);
    }
    for (const s of stories) this.story(Number(s.name), s.abs);
  }

  private story(storyId: number, dir: string): void {
    this.counts.stories += 1;
    const ids = { storyId };
    const entries = this.tree.list(dir);
    this.linkCheck(ids, entries);
    const scopeRun = this.o.runId;
    const registry = this.registry(storyId, path.join(dir, 'ado-registry.json'));
    for (const e of entries) {
      if (e.kind === 'link') continue;
      if (e.kind === 'dir' && RUN_ID.test(e.name)) { if (!scopeRun || e.name === scopeRun) this.run(storyId, e.name, e.abs); continue; }
      if (e.name === 'workspaces' && e.kind === 'dir') {
        const ws = this.tree.list(e.abs);
        this.linkCheck(ids, ws);
        for (const w of ws) {
          if (w.kind !== 'dir') continue;
          if (!RUN_ID.test(w.name)) { this.add(ids, 'unrecognized', w.abs, 'recognized artifact', 'INFO', 'Not a workspace folder (the name is not a run ID); not inspected.', false); continue; }
          if (!scopeRun || w.name === scopeRun) this.workspace(storyId, w.name, w.abs);
        }
        continue;
      }
      if (e.name === 'publications' && e.kind === 'dir') {
        const ps = this.tree.list(e.abs);
        this.linkCheck(ids, ps);
        for (const p of ps) {
          if (p.kind !== 'dir') continue;
          if (!PUBLICATION_ID.test(p.name)) { this.add(ids, 'unrecognized', p.abs, 'recognized artifact', 'INFO', 'Not a publication folder (the name is not a publication ID); not inspected.', false); continue; }
          this.publication(storyId, p.name, p.abs, registry);
        }
        continue;
      }
      if (e.name === 'resources' && e.kind === 'dir') { this.resources(storyId, e.abs); continue; }
      if (e.name === RUN_ONLY_FOLDER && e.kind === 'dir') { this.runOnlyResources(storyId, e.abs); continue; }
      if (e.name === 'ado-registry.json') continue;
      if (e.name === '.registry' && e.kind === 'dir') { this.lockCheck(ids, e.abs); continue; }
      this.add(ids, 'unrecognized', e.abs, 'recognized artifact', 'INFO', 'Not a recognized story-level artifact; not inspected.', false);
    }
  }

  // ------------------------------------------------------------------ generation runs

  private run(storyId: number, runId: string, dir: string): void {
    this.counts.runs += 1;
    const ids = { storyId, runId };
    const mf = path.join(dir, 'manifest.json');
    const runJson = path.join(dir, 'run.json');
    // A run of the pipeline run store has run.json; a run kept in the earlier analysis-only layout has a manifest instead.
    const pipelineRun = this.tree.kind(runJson) === 'file';
    const raw = pipelineRun ? null : this.record(ids, 'run-manifest', mf, true);
    const entries = this.tree.list(dir);
    this.linkCheck(ids, entries);
    const execDir = entries.find((e) => e.name === 'executions' && e.kind === 'dir');
    const reportDir = entries.find((e) => e.name === REPORT_FOLDER && e.kind === 'dir');
    if (reportDir) this.qaReports(ids, reportDir.abs);
    const targetDir = entries.find((e) => e.name === 'ado-target');
    if (targetDir) this.adoTarget(ids, targetDir);
    if (pipelineRun) this.pipelineRunRecord(ids, dir, runJson);
    else if (isObj(raw)) { this.projectTag(ids, 'run-manifest', mf, raw.gatekeeperProject, `Run ${runId}`); this.runManifest(ids, dir, mf, raw); }
    if (execDir) {
      const ex = this.tree.list(execDir.abs);
      this.linkCheck(ids, ex);
      for (const e of ex) {
        if (e.kind !== 'dir') continue;
        if (!EXECUTION_ID.test(e.name)) { this.add(ids, 'unrecognized', e.abs, 'recognized artifact', 'INFO', 'Not an execution folder (the name is not an execution ID); not inspected.', false); continue; }
        this.execution(storyId, runId, e.name, e.abs);
      }
    }
  }

  /** A run of the pipeline run store: run.json, then every stage output through the store's own verification (read-only). */
  private pipelineRunRecord(ids: Required<Pick<Ids, 'storyId' | 'runId'>>, dir: string, file: string): void {
    let store: ReturnType<typeof openRunStore>['store'];
    let record: ReturnType<typeof openRunStore>['record'];
    try { ({ store, record } = openRunStore(this.o.artifactRoot, ids.storyId, ids.runId)); } catch (error) {
      this.checks += 1;
      this.add(ids, 'run', file, 'run record', 'FAIL', error instanceof PipelineStoreError ? error.message : 'run.json cannot be read.');
      return;
    }
    if (!this.projectTag(ids, 'run', file, record.gatekeeperProject, `Run ${ids.runId}`)) return;
    const complete = record.status === 'completed';
    let ok = 0;
    for (const c of store.checkRun(ids.storyId, ids.runId)) {
      if (c.state === 'ok') { ok += 1; continue; }
      if (c.state === 'problem') { this.checks += 1; this.add(ids, 'run', file, `stage ${c.stage}`, 'FAIL', c.message ?? `Stage ${c.stage} does not verify.`, true); continue; }
      if (complete) { this.checks += 1; this.add(ids, 'run', file, `stage ${c.stage}`, 'FAIL', `Stage ${c.stage} has no output in a run recorded as complete.`, true); }
    }
    if (!complete) this.add(ids, 'run', file, 'run state', 'INFO', `The run is recorded as ${record.status.replace('_', ' ')}${record.currentStage ? ` at ${record.currentStage}` : ''} (an incomplete workflow, not corruption).`, false);
    else this.add(ids, 'run', file, 'run record', 'PASS', `Pipeline run, ${plural(ok, 'stage output')} verified (hash and upstream chain).`);
    if (record.stages.fetch.status === 'completed') {
      const snap = path.join(dir, SNAPSHOT_FILE);
      const r = readRunSnapshot(this.o.artifactRoot, ids.storyId, ids.runId);
      if (!this.c(r.problem === null)) this.add(ids, 'resource-snapshot', snap, 'resource snapshot', 'FAIL', `${r.problem} Nothing was re-resolved.`, true);
      else if (r.snapshot) this.add(ids, 'resource-snapshot', snap, 'resource snapshot', 'PASS', `${plural(r.snapshot.resources.length, 'frozen resource')} for ${r.snapshot.stagesRun.join(', ')}; digest verified.`);
    }
    try {
      const v = readRunView(this.o.artifactRoot, ids.storyId, ids.runId);
      this.checks += 1;
      for (const p of v.problems) this.add(ids, 'run', dir, 'stage outputs', complete ? 'FAIL' : 'INFO', complete ? `${p} (run recorded as complete).` : `${p} The run is recorded as ${record.status}.`, complete);
      if (v.problems.length === 0 && v.designValid) this.add(ids, 'run', dir, 'stage outputs', 'PASS', `The stored outputs parse with the current schemas (valid test design${v.review ? ', with a valid review' : ''}).`);
    } catch {
      this.add(ids, 'run', dir, 'stage outputs', 'FAIL', 'The run could not be read by the run reader.');
    }
  }

  private runManifest(ids: Required<Pick<Ids, 'storyId' | 'runId'>>, dir: string, mf: string, m: Json): void {
    const analyze = m.schemaVersion === MANIFEST_SCHEMA_VERSION && m.stage === 'analyze' && m.command === undefined;
    const generate = m.schemaVersion === PIPELINE_MANIFEST_SCHEMA_VERSION && m.stage === 'generate' && (m.command === 'generate' || m.command === 'sm1');
    if (!this.c(analyze || generate)) {
      this.add(ids, 'run-manifest', mf, 'recognized manifest schema', 'FAIL', `Unrecognized manifest (schema ${JSON.stringify(m.schemaVersion ?? null)}, stage ${JSON.stringify(m.stage ?? null)}, command ${JSON.stringify(m.command ?? null)}); the run was not evaluated further.`);
      return;
    }
    const kind = analyze ? `analysis run (manifest ${MANIFEST_SCHEMA_VERSION}, stage analyze)` : `generation run (manifest ${PIPELINE_MANIFEST_SCHEMA_VERSION}, stage generate, command ${String(m.command)})`;
    if (!this.c(m.storyId === ids.storyId && m.runId === ids.runId)) {
      this.add(ids, 'run-manifest', mf, 'story and run identity', 'FAIL', 'The manifest names a different story or run than its folder.');
      return;
    }
    const status = typeof m.status === 'string' ? m.status : 'unknown';
    const files = Array.isArray(m.files) ? m.files as unknown[] : null;
    if (!this.c(files !== null)) { this.add(ids, 'run-manifest', mf, 'file list', 'FAIL', 'The manifest has no file list.'); return; }
    const names = new Set<string>();
    let verified = 0;
    let bad = 0;
    for (const f of files!) {
      const name = isObj(f) && typeof f.name === 'string' ? f.name : null;
      const sha = isObj(f) && typeof f.sha256 === 'string' ? f.sha256 : null;
      if (!this.c(name !== null && sha !== null && MANIFEST_FILE_NAME.test(name))) { bad += 1; this.add(ids, 'run-manifest', mf, 'file entries', 'FAIL', 'A manifest file entry has no valid name or hash (a name with a path, or a malformed entry); it was not followed.'); continue; }
      if (!this.c(!names.has(name!))) { bad += 1; this.add(ids, 'run-manifest', mf, 'unique file entries', 'FAIL', `${name} is listed twice.`); continue; }
      names.add(name!);
      const abs = path.join(dir, name!);
      const kind = this.tree.kind(abs);
      if (!this.c(kind === 'file')) { bad += 1; this.add(ids, typeFor(name!), abs, 'listed file present', 'FAIL', kind === 'link' ? 'The listed file is a symbolic link; it was not followed.' : 'A file listed in the manifest is missing.'); continue; }
      if (!this.c(this.tree.sha256(abs) === sha)) { bad += 1; this.add(ids, typeFor(name!), abs, 'manifest hash', 'FAIL', 'The file does not match its manifest hash (changed after the run). Its content is withheld by every reader.'); continue; }
      verified += 1;
    }
    const required = analyze ? ['discovery.json', 'analysis.json'] : ['discovery.json', 'analysis.json', 'test-cases.json'];
    for (const r of required) {
      if (this.c(!names.has(r))) {
        this.add(ids, typeFor(r), path.join(dir, r), 'required artifact', status === 'complete' ? 'FAIL' : 'INFO', status === 'complete'
          ? `${r} is not in the manifest of a run recorded as complete.`
          : `${r} was not produced: the run is recorded as ${status} (an incomplete workflow, not corruption).`, status === 'complete');
      }
    }
    if (bad === 0) this.add(ids, 'run', mf, 'manifest integrity', 'PASS', `${kind}, status ${status}: ${plural(verified, 'file')} match their manifest hashes.`);
    if (bad > 0) return;
    // R.8B-B1: a run that froze supplementary resources (no earlier run has the key).
    if (m.supplementaryResources !== undefined) {
      const snap = path.join(dir, SNAPSHOT_FILE);
      const r = readRunSnapshot(this.o.artifactRoot, ids.storyId, ids.runId);
      if (!this.c(r.problem === null)) this.add(ids, 'resource-snapshot', snap, 'resource snapshot', 'FAIL', `${r.problem} Nothing was re-resolved.`, true);
      else if (this.projectTag(ids, 'resource-snapshot', snap, r.snapshot!.project, `Resource snapshot of run ${ids.runId}`)) {
        const s = r.snapshot!;
        this.add(ids, 'resource-snapshot', snap, 'resource snapshot', 'PASS', `${plural(s.resources.length, 'frozen resource')} for ${s.stagesRun.join(', ')}; digest and manifest summary verified${s.excluded.length ? `; ${plural(s.excluded.length, 'selected resource')} excluded when frozen` : ''}.`);
      }
    }
    // Schema validation through the existing read-only run reader (it withholds tampered files).
    try {
      const v = readRunView(this.o.artifactRoot, ids.storyId, ids.runId);
      this.checks += 1;
      for (const p of v.problems) {
        const recorded = status === 'complete';
        this.add(ids, 'run', dir, 'artifact schemas', recorded ? 'FAIL' : 'INFO', recorded ? `${p} (run recorded as complete).` : `${p} The run is recorded as ${status}; its output was already invalid when it was written.`, recorded);
      }
      if (v.problems.length === 0) this.add(ids, 'run', dir, 'artifact schemas', 'PASS', `The stored artifacts parse with the current schemas${v.designValid ? ' (valid test design)' : ''}${v.review ? ', with a valid review' : ''}.`);
    } catch {
      this.add(ids, 'run', dir, 'artifact schemas', 'FAIL', 'The run could not be read by the run reader.');
    }
  }

  // ------------------------------------------------------------------ supplementary resources (R.8B-B1)

  private resources(storyId: number, dir: string): void {
    const ids = { storyId };
    const entries = this.tree.list(dir);
    this.linkCheck(ids, entries);
    this.lockCheck(ids, dir);
    for (const e of entries) {
      if (e.kind === 'link' || ['collection.json', 'audit.jsonl', 'revisions', '.lock'].includes(e.name)) continue;
      this.add(ids, 'unrecognized', e.abs, 'recognized artifact', 'INFO', 'Not a recognized resource artifact; not inspected.', false);
    }
    const file = path.join(dir, 'collection.json');
    const raw = this.record(ids, 'resource-collection', file, true);
    if (raw === null) return;
    const p = ResourceCollection.safeParse(raw);
    if (!this.c(p.success) || !p.success) { this.add(ids, 'resource-collection', file, 'recognized resource schema', 'FAIL', 'collection.json does not match resource schema 1.0 (unrecognized or damaged).'); return; }
    const c = p.data;
    if (!this.projectTag(ids, 'resource-collection', file, c.project, `Resource collection of story ${storyId}`)) return;
    if (!this.c(c.storyId === storyId)) { this.add(ids, 'resource-collection', file, 'identity', 'FAIL', 'The collection names a different story than its folder.'); return; }
    const revDir = path.join(dir, 'revisions');
    const revFiles = this.tree.list(revDir);
    this.linkCheck(ids, revFiles);
    const expected = new Set<string>();
    let bad = 0;
    let revisions = 0;
    const suites = new Set<string>();
    const documents = new Set<string>();
    for (const e of c.resources) {
      for (let r = 1; r <= e.currentRevision; r += 1) {
        const name = `${e.resourceId}.r${String(r).padStart(4, '0')}.json`;
        expected.add(name);
        const abs = path.join(revDir, name);
        const v = this.record(ids, 'resource-revision', abs, true);
        if (v === null) { bad += 1; continue; }
        const rv = ResourceRevision.safeParse(v);
        if (!this.c(rv.success) || !rv.success) { bad += 1; this.add(ids, 'resource-revision', abs, 'recognized resource schema', 'FAIL', 'The revision does not match resource schema 1.0.'); continue; }
        const x = rv.data;
        if (!this.c(x.project === c.project && x.storyId === storyId && x.resourceId === e.resourceId && x.revision === r && x.content.type === e.type && hashOf({ title: x.title, content: x.content }) === x.contentSha256)) {
          bad += 1; this.add(ids, 'resource-revision', abs, 'identity and content hash', 'FAIL', 'The revision names a different resource or revision, or its content does not match its hash.'); continue;
        }
        revisions += 1;
        if (x.content.type === 'ado-suite') suites.add(e.resourceId);
        if (x.content.type === 'external-document') documents.add(e.resourceId);
        if (r === e.currentRevision && !this.c(x.contentSha256 === e.contentSha256 && x.title === e.title && hashOf(x.stages) === hashOf(e.stages))) {
          bad += 1; this.add(ids, 'resource-collection', file, 'current revision', 'FAIL', `${e.resourceId}'s collection entry does not match its current revision ${r}.`);
        }
      }
      const b = e.review?.binding;
      const bound = !b || (b.project === c.project && b.storyId === storyId && b.resourceId === e.resourceId && b.revision === e.currentRevision && b.contentSha256 === e.contentSha256 && hashOf(b.stages) === hashOf(e.stages));
      const consistent = e.status === 'draft' ? e.review === null
        : e.status === 'accepted' ? e.review?.decision === 'accepted'
        : e.status === 'rejected' ? e.review?.decision === 'rejected' && !e.selected
        : !e.selected && e.retired !== null;
      if (!this.c(bound && consistent)) { bad += 1; this.add(ids, 'resource-collection', file, 'review binding', 'FAIL', `${e.resourceId} is ${e.status}, but its review does not bind its current revision and content, or does not match its status.`, true); continue; }
      if (e.status === 'accepted' && this.c(reviewerStanding(this.o.authorizedReviewers, e.review!.by) !== 'authorized')) {
        this.add(ids, 'resource-collection', file, 'reviewer standing', 'INFO', `${e.resourceId} was accepted by a reviewer who is not on the current reviewer allowlist (or none is configured). Its acceptance is kept as recorded.`, false);
      }
    }
    for (const f of revFiles) {
      if (f.kind === 'file' && !expected.has(f.name)) this.add(ids, 'resource-revision', f.abs, 'referenced revision', 'WARNING', 'A revision file that the collection does not reference (an interrupted write); it is never used and was not removed.');
    }
    if (bad === 0) {
      const n = (s: string) => c.resources.filter((e) => e.status === s).length;
      this.add(ids, 'resource-collection', file, 'resource collection', 'PASS', `Collection revision ${c.revision}: ${plural(c.resources.length, 'resource')} (${n('accepted')} accepted, ${c.resources.filter((e) => e.selected && e.status === 'accepted').length} selected, ${n('draft')} draft, ${n('rejected')} rejected, ${n('retired')} retired); ${plural(revisions, 'revision file')} verified.`);
    }
    // R.8B-B2: suite resources are recorded evidence. Their schema, source identity, case list and hash are
    // verified above; whether the suite or its cases still exist in Azure DevOps is not inspected (no ADO access).
    if (suites.size) this.add(ids, 'resource-collection', file, 'suite resource provenance', 'INFO', `${plural(suites.size, 'resource')} hold test cases retrieved from an existing Azure DevOps test suite, verified as recorded. Their current Azure DevOps state is not inspected; a changed suite is not artifact corruption.`, false);
    if (documents.size) this.add(ids, 'resource-collection', file, 'document resource provenance', 'INFO', `${plural(documents.size, 'resource')} hold an imported external document (upload or Azure DevOps Wiki page), verified as recorded. No document or provider is read or contacted; a document changed, moved or removed at its source is not artifact corruption.`, false);
    this.audit(ids, path.join(dir, 'audit.jsonl'), true, c.revision);
  }

  // ------------------------------------------------------------------ story-level run-only resources (GateKeeper V2)

  /**
   * The durable run-only store of one story. Read-only: the collection (schema, project and story identity), every
   * non-deleted revision file (schema, identity, content hash), the original of each document revision (SHA-256) and the
   * audit chain must agree. Nothing is repaired, and no content is reported.
   */
  private runOnlyResources(storyId: number, dir: string): void {
    const ids = { storyId };
    const entries = this.tree.list(dir);
    this.linkCheck(ids, entries);
    this.lockCheck(ids, dir);
    for (const e of entries) {
      if (e.kind === 'link' || ['collection.json', 'audit.jsonl', 'revisions', 'originals', '.lock'].includes(e.name)) continue;
      this.add(ids, 'unrecognized', e.abs, 'recognized artifact', 'INFO', 'Not a recognized run-only resource artifact; not inspected.', false);
    }
    const file = path.join(dir, 'collection.json');
    const raw = this.record(ids, 'resource-collection', file, true);
    if (raw === null) return;
    let c: ReturnType<typeof parseRunOnlyCollection>;
    try { c = parseRunOnlyCollection(raw); } catch { this.checks += 1; this.add(ids, 'resource-collection', file, 'recognized run-only resource schema', 'FAIL', 'collection.json does not match run-only resource schema 1.0 (unrecognized or damaged).'); return; }
    if (!this.projectTag(ids, 'resource-collection', file, c.project, `Run-only resources of story ${storyId}`)) return;
    if (!this.c(c.storyId === storyId)) { this.add(ids, 'resource-collection', file, 'identity', 'FAIL', 'The record names a different story than its folder.'); return; }
    const revDir = path.join(dir, 'revisions');
    const revFiles = this.tree.list(revDir);
    this.linkCheck(ids, revFiles);
    const expected = new Set<string>();
    const originals = new Set<string>();
    let bad = 0;
    let verified = 0;
    for (const e of c.entries) {
      if (e.status === 'deleted') continue;
      for (const ref of e.revisions) {
        const name = revisionFileName(e.id, ref.revision);
        expected.add(name);
        const abs = path.join(revDir, name);
        const v = this.record(ids, 'resource-revision', abs, true);
        if (v === null) { bad += 1; continue; }
        let rv: ReturnType<typeof parseRunOnlyRevision>;
        try { rv = parseRunOnlyRevision(v); } catch { bad += 1; this.checks += 1; this.add(ids, 'resource-revision', abs, 'recognized run-only resource schema', 'FAIL', 'The revision does not match run-only resource schema 1.0.'); continue; }
        if (!this.c(rv.id === e.id && rv.revision === ref.revision && rv.type === e.type && contentHashOf(rv.type, rv.name, rv.content) === ref.contentSha256)) {
          bad += 1; this.add(ids, 'resource-revision', abs, 'identity and content hash', 'FAIL', `${e.id} revision ${ref.revision} names a different resource, or its content does not match its recorded hash.`); continue;
        }
        verified += 1;
        const k = rv.content as { type?: string; fileSha256?: string; format?: string };
        if (k.type === 'document' && typeof k.fileSha256 === 'string' && typeof k.format === 'string' && /^[0-9a-f]{64}$/.test(k.fileSha256) && /^[a-z0-9]{2,8}$/.test(k.format)) {
          const oname = originalFileName(k.fileSha256, k.format);
          originals.add(oname);
          const oabs = path.join(dir, 'originals', oname);
          if (!this.c(this.tree.kind(oabs) === 'file')) { bad += 1; this.add(ids, 'resource-revision', oabs, 'original file present', 'FAIL', `The original uploaded file of ${e.id} revision ${ref.revision} is missing.`); }
          else if (!this.c(this.tree.sha256(oabs) === k.fileSha256)) { bad += 1; this.add(ids, 'resource-revision', oabs, 'original file hash', 'FAIL', `The original uploaded file of ${e.id} revision ${ref.revision} no longer matches its recorded SHA-256.`); }
        }
      }
      const current = e.revisions.find((r) => r.revision === e.revision);
      if (!this.c(current !== undefined && current.contentSha256 === e.contentSha256)) { bad += 1; this.add(ids, 'resource-collection', file, 'current revision', 'FAIL', `${e.id}'s entry does not match its current revision ${e.revision}.`); }
      const decided = e.status === 'accepted' || e.status === 'rejected';
      if (!this.c(decided ? e.reviewedBy !== null && e.reviewedAt !== null : e.status !== 'pending' || e.reviewedBy === null)) { bad += 1; this.add(ids, 'resource-collection', file, 'review record', 'FAIL', `${e.id} is ${e.status}, but its review record does not match.`); }
    }
    for (const f of revFiles) {
      if (f.kind === 'file' && !expected.has(f.name)) this.add(ids, 'resource-revision', f.abs, 'referenced revision', 'WARNING', 'A revision file that the collection does not reference (an interrupted write or a deleted resource); it is never used and was not removed.');
    }
    for (const f of this.tree.list(path.join(dir, 'originals'))) {
      if (f.kind === 'file' && !originals.has(f.name)) this.add(ids, 'resource-revision', f.abs, 'referenced original', 'WARNING', 'An original file that no revision references (an interrupted write); it is never used and was not removed.');
    }
    if (bad === 0) {
      const n = (s: string) => c.entries.filter((e) => e.status === s).length;
      this.add(ids, 'resource-collection', file, 'run-only resource collection', 'PASS', `Collection revision ${c.revision}: ${plural(c.entries.filter((e) => e.status !== 'deleted').length, 'resource')} (${n('accepted')} accepted, ${n('pending')} pending, ${n('rejected')} rejected, ${n('retired')} retired, ${n('deleted')} deleted record${n('deleted') === 1 ? '' : 's'}); ${plural(verified, 'revision file')} verified.`);
    }
    this.audit(ids, path.join(dir, 'audit.jsonl'), true, c.revision);
  }

  // ------------------------------------------------------------------ review workspaces

  private workspace(storyId: number, runId: string, dir: string): void {
    const ids = { storyId, runId };
    const file = path.join(dir, 'workspace.json');
    const raw = this.record(ids, 'workspace', file, true);
    this.lockCheck(ids, dir);
    if (raw === null) return;
    this.counts.workspaces += 1;
    const parsed = Workspace.safeParse(raw);
    if (!this.c(parsed.success) || !parsed.success) {
      this.add(ids, 'workspace', file, 'recognized workspace schema', 'FAIL', `The workspace does not match workspace schema ${isObj(raw) ? JSON.stringify(raw.schemaVersion ?? null) : 'null'} (unrecognized or damaged).`);
      return;
    }
    const ws = parsed.data;
    if (!this.projectTag(ids, 'workspace', file, ws.project, `The review workspace of run ${ids.runId}`)) return;
    if (!this.c(ws.storyId === storyId && ws.runId === runId)) { this.add(ids, 'workspace', file, 'story and run identity', 'FAIL', 'The workspace names a different story or run than its folder.'); return; }
    const runDir = path.join(this.o.artifactRoot, String(storyId), runId);
    const runFiles = this.manifestHashes(runDir);
    if (!this.c(runFiles !== null) || runFiles === null) this.add(ids, 'workspace', file, 'source run present', 'FAIL', 'The generation run this workspace was created from is missing or has no readable manifest.');
    else {
      if (!this.c(runFiles.get('test-cases.json') === ws.source.designSha256)) this.add(ids, 'workspace', file, 'source design hash', 'FAIL', 'The workspace\'s recorded source design hash does not match the run\'s test-cases.json.');
      if (ws.source.reviewSha256 !== null && !this.c(runFiles.get('review.json') === ws.source.reviewSha256)) this.add(ids, 'workspace', file, 'source review hash', 'FAIL', 'The workspace\'s recorded source review hash does not match the run\'s review.json.');
    }
    const seen = new Set<string>();
    let approvals = 0, current = 0, historical = 0;
    const standing = { authorized: 0, 'not-authorized': 0, 'not-configured': 0 };
    for (const c of ws.cases) {
      this.counts.cases += 1;
      if (!this.c(!seen.has(c.localCaseId))) { this.add(ids, 'case', file, 'unique case IDs', 'FAIL', `${c.localCaseId} appears twice.`); continue; }
      seen.add(c.localCaseId);
      if (!this.c(caseHash(c.case) === c.contentHash)) { this.add(ids, 'case', file, 'case content hash', 'FAIL', `${c.localCaseId} revision ${c.revision}: the content does not match its recorded hash.`); continue; }
      if (c.state === 'Published' && this.c(c.publication === null)) this.add(ids, 'case', file, 'publication reference', 'WARNING', `${c.localCaseId} is Published but records no publication.`);
      if (!c.approval) {
        if (this.c(c.state === 'Approved')) this.add(ids, 'case-approval', file, 'approval present', 'FAIL', `${c.localCaseId} is Approved but has no approval record.`);
        continue;
      }
      approvals += 1;
      this.counts.caseApprovals += 1;
      // (2) matches the originally approved revision / (3) current for the case's revision.
      const sameRevision = c.approval.caseRevision === c.revision;
      const matches = sameRevision && c.approval.contentHash === c.contentHash;
      const approvedState = c.state === 'Approved' || c.state === 'Published';
      if (this.c(c.approval.caseRevision > c.revision)) { this.add(ids, 'case-approval', file, 'approved revision exists', 'FAIL', `${c.localCaseId}: the approval names revision ${c.approval.caseRevision}, later than the case revision ${c.revision}.`); continue; }
      if (this.c(sameRevision && !matches)) { this.add(ids, 'case-approval', file, 'approval hash', 'FAIL', `${c.localCaseId}: the approval names revision ${c.revision} with a different content hash.`); continue; }
      if (matches) current += 1;
      else {
        historical += 1;
        if (this.c(approvedState)) { this.add(ids, 'case-approval', file, 'current approval', 'FAIL', `${c.localCaseId} is ${c.state} but its approval is for revision ${c.approval.caseRevision}, not ${c.revision}.`); continue; }
      }
      // (4) currently authorized: the approver against today's allowlist (names never reported).
      standing[reviewerStanding(this.o.authorizedReviewers, c.approval.by)] += 1;
    }
    this.add(ids, 'case-approval', file, 'case approvals', 'PASS', `${plural(ws.cases.length, 'case')}, ${plural(approvals, 'approval')}: ${current} current for the case revision, ${historical} historical (the case changed after approval; not current, not corruption).`);
    if (approvals > 0) {
      if (standing['not-configured'] > 0) this.add(ids, 'case-approval', file, 'approver authorization', 'INFO', 'No reviewer allowlist is configured, so approvers cannot be compared with it. Approvals stay valid records; strict actions (publication approval, write approvals) are refused until it is configured. This is not corruption.', false);
      if (standing['not-authorized'] > 0) this.add(ids, 'case-approval', file, 'approver authorization', 'WARNING', `${plural(standing['not-authorized'], 'approval')} were given by someone not on the current reviewer allowlist. The records are unchanged; approving again would be refused.`, false);
      if (standing.authorized > 0 && standing['not-authorized'] === 0) this.add(ids, 'case-approval', file, 'approver authorization', 'PASS', 'Every approver is on the current reviewer allowlist.');
    }
    const unresolved = ws.findings.filter((f) => f.resolution === null || f.resolution.kind === 'pending-ai-review');
    const awaiting = ws.cases.filter((c) => c.state === 'NeedsReview' || c.state === 'ReadyForApproval' || c.state === 'Draft').length;
    if (unresolved.length || awaiting) this.add(ids, 'workspace', file, 'workflow state', 'INFO', `Open review items: ${plural(awaiting, 'case')} awaiting review or approval, ${plural(unresolved.length, 'unresolved finding')} (unresolved minor findings do not block; an incomplete workflow is not a failure).`, false);
    for (const r of ws.reviews) {
      if (r.file === null) continue;
      const ref = r.reviewId === 'initial' ? this.tree.resolveReference(runDir, r.file) : this.tree.resolveReference(dir, r.file);
      if (!this.c(ref !== null)) { this.add(ids, 'workspace-review', file, 'reference containment', 'FAIL', `Review ${r.reviewId} references a file outside the artifact root; it was not followed.`); continue; }
      const k = this.tree.kind(ref!);
      if (!this.c(k === 'file')) this.add(ids, 'workspace-review', ref!, 'review record present', k === 'link' ? 'FAIL' : 'WARNING', k === 'link' ? 'The review record is a symbolic link; it was not followed.' : `Review ${r.reviewId} is recorded but its file is missing.`);
      else if (r.reviewId !== 'initial') this.record(ids, 'workspace-review', ref!, true);
    }
    this.audit(ids, path.join(dir, 'audit.jsonl'), true, ws.revision);
  }

  /** The run manifest's recorded file hashes (read-only), or null when there is no readable manifest. */
  private manifestHashes(runDir: string): Map<string, string> | null {
    // A pipeline run: the test design and its review are one stage output, so both names map to its recorded hash.
    const rj = this.tree.json(path.join(runDir, 'run.json'));
    if (rj.state === 'ok' && isObj(rj.value) && isObj(rj.value.stages)) {
      const out = (rj.value.stages as Json).test_generation;
      const sha = isObj(out) && isObj(out.output) && typeof out.output.sha256 === 'string' ? out.output.sha256 : null;
      return sha ? new Map([['test-cases.json', sha], ['review.json', sha]]) : new Map();
    }
    const r = this.tree.json(path.join(runDir, 'manifest.json'));
    if (r.state !== 'ok' || !isObj(r.value) || !Array.isArray(r.value.files)) return null;
    return new Map((r.value.files as unknown[]).filter(isObj).filter((f) => typeof f.name === 'string' && typeof f.sha256 === 'string').map((f) => [f.name as string, f.sha256 as string]));
  }

  // ------------------------------------------------------------------ publications and the registry

  private registry(storyId: number, file: string): Map<string, RegistryEntry> | null {
    const ids = { storyId };
    if (this.tree.kind(file) === 'missing') return null;
    const raw = this.record(ids, 'registry', file, true);
    if (raw === null) return null;
    this.counts.registries += 1;
    const parsed = Registry.safeParse(raw);
    if (!this.c(parsed.success) || !parsed.success) { this.add(ids, 'registry', file, 'recognized registry schema', 'FAIL', 'ado-registry.json does not match registry schema 1.0 (unrecognized or damaged).'); return null; }
    const reg = parsed.data;
    if (!this.projectTag(ids, 'registry', file, reg.project, `The ADO registry of story ${storyId}`)) return null;
    if (!this.c(reg.storyId === storyId)) { this.add(ids, 'registry', file, 'story identity', 'FAIL', 'The registry names a different story than its folder.'); return null; }
    const byKey = new Map<string, RegistryEntry>();
    const pubDir = path.join(this.o.artifactRoot, String(storyId), 'publications');
    let bad = 0, unverified = 0;
    for (const e of reg.entries) {
      const key = this.project.policy.publicationIdentity === 'sm1-legacy' ? publicationKeyOf(storyId, e.generationRunId, e.localCaseId) : e.publicationKey;
      if (!this.c(e.storyId === storyId && e.publicationKey === key && this.keyOk(storyId, e.generationRunId, e.localCaseId, key))) { bad += 1; this.add({ ...ids, runId: e.generationRunId }, 'registry-entry', file, 'publication key', 'FAIL', `The entry for ${e.localCaseId} of run ${e.generationRunId} does not have the key sha256(storyId:runId:localCaseId).`); continue; }
      if (!this.c(e.marker === this.markerOf(storyId, key))) { bad += 1; this.add({ ...ids, runId: e.generationRunId }, 'registry-entry', file, 'marker', 'FAIL', `The entry for ${e.localCaseId} does not carry the marker sm1-${storyId}-<first 12 hex of its key>.`); continue; }
      if (!this.c(!byKey.has(key))) { bad += 1; this.add(ids, 'registry-entry', file, 'unique keys', 'FAIL', `Two entries share the key of ${e.localCaseId} of run ${e.generationRunId}.`); continue; }
      byKey.set(key, e);
      for (const p of e.publicationIds) {
        if (this.c(!PUBLICATION_ID.test(p) || this.tree.kind(path.join(pubDir, p)) !== 'dir')) this.add({ ...ids, publicationId: PUBLICATION_ID.test(p) ? p : undefined }, 'registry-entry', file, 'publication reference', 'WARNING', `The entry for ${e.localCaseId} references a publication that is not stored locally.`);
      }
      if (Object.values(e.ops).some((op) => op && (op.status === 'pending' || op.status === 'unverified'))) unverified += 1;
    }
    // A created work item must belong to exactly one local case; reuse and extend entries point at existing ones.
    const created = reg.entries.filter((e) => e.disposition === 'new' && e.adoTestCaseId !== null).map((e) => e.adoTestCaseId!);
    if (this.c(new Set(created).size !== created.length)) this.add(ids, 'registry', file, 'no duplicate creation', 'FAIL', 'Two local cases record the creation of the same Azure DevOps test case.');
    const reused = reg.entries.filter((e) => e.disposition !== 'new' && e.adoTestCaseId !== null && created.includes(e.adoTestCaseId)).length;
    if (reused) this.add(ids, 'registry', file, 'reuse of created cases', 'INFO', `${plural(reused, 'entry')} of later runs reuse or extend a test case an earlier run created (no duplicate was created).`, false);
    if (unverified) this.add(ids, 'registry', file, 'operation states', 'INFO', `${plural(unverified, 'entry')} have pending or unverified operations; a resumed publication re-verifies them through the registry and the marker.`, false);
    if (bad === 0) this.add(ids, 'registry', file, 'registry integrity', 'PASS', `${plural(reg.entries.length, 'entry')} and ${plural(reg.suites.length, 'suite record')}: keys, markers and link operation records parse and match their formulas.`);
    return byKey;
  }

  private publication(storyId: number, publicationId: string, dir: string, registry: Map<string, RegistryEntry> | null): void {
    const ids: Ids = { storyId, publicationId };
    const planFile = path.join(dir, 'publication-plan.json');
    const raw = this.record(ids, 'publication-plan', planFile, true);
    if (raw === null) return;
    let digest: { plan: PublicationPlan; sha256: string };
    try { digest = publicationPlanDigest(raw); this.checks += 1; } catch {
      this.checks += 1;
      this.add(ids, 'publication-plan', planFile, 'recognized plan schema', 'FAIL', 'The publication plan does not match plan schema 1.0 (unrecognized or damaged).');
      return;
    }
    const plan = digest.plan;
    if (this.o.runId && plan.generationRunId !== this.o.runId) return;
    if (!this.projectTag(ids, 'publication-plan', planFile, plan.project, `Publication plan ${publicationId}`)) return;
    this.counts.publications += 1;
    ids.runId = plan.generationRunId;
    if (!this.c(plan.publicationId === publicationId && plan.storyId === storyId)) { this.add(ids, 'publication-plan', planFile, 'identity', 'FAIL', 'The plan names a different publication or story than its folder.'); return; }
    if (!this.c(RUN_ID.test(plan.generationRunId) && this.tree.kind(path.join(this.o.artifactRoot, String(storyId), plan.generationRunId)) === 'dir')) this.add(ids, 'publication-plan', planFile, 'generation run reference', 'FAIL', 'The plan\'s generation run is not stored locally.');
    let keyFailures = 0;
    const local = new Set<string>();
    for (const pc of plan.cases) {
      const key = this.project.policy.publicationIdentity === 'sm1-legacy' ? publicationKeyOf(storyId, plan.generationRunId, pc.localCaseId) : pc.publicationKey;
      if (!this.c(!local.has(pc.localCaseId))) { keyFailures += 1; this.add(ids, 'publication-plan', planFile, 'unique cases', 'FAIL', `${pc.localCaseId} appears twice in the plan.`); continue; }
      local.add(pc.localCaseId);
      if (!this.c(pc.publicationKey === key && this.keyOk(storyId, plan.generationRunId, pc.localCaseId, key))) { keyFailures += 1; this.add(ids, 'publication-plan', planFile, 'publication key', 'FAIL', `${pc.localCaseId}: the key is not sha256(storyId:runId:localCaseId).`); continue; }
      if (!this.c(pc.marker === this.markerOf(storyId, key))) { keyFailures += 1; this.add(ids, 'publication-plan', planFile, 'marker', 'FAIL', `${pc.localCaseId}: the marker is not sm1-${storyId}-<first 12 hex of the key>.`); }
    }
    if (keyFailures === 0) this.add(ids, 'publication-plan', planFile, 'publication keys and markers', 'PASS', `${plural(plan.cases.length, 'case')}: keys and markers match the frozen formulas.`);

    const approvalFile = path.join(dir, 'publication-approval.json');
    const resultsFile = path.join(dir, 'publication-results.json');
    const aRaw = this.record(ids, 'publication-approval', approvalFile, false);
    const rRaw = this.record(ids, 'publication-results', resultsFile, false);
    let state = 'plan only (preview, not approved)';
    let approvalOk = false;
    if (aRaw !== null) {
      const a = PublicationApproval.safeParse(aRaw);
      if (!this.c(a.success) || !a.success) this.add(ids, 'publication-approval', approvalFile, 'recognized approval schema', 'FAIL', 'The publication approval does not match its schema.');
      else if (!this.c(a.data.publicationId === publicationId)) this.add(ids, 'publication-approval', approvalFile, 'identity', 'FAIL', 'The approval names a different publication.');
      else if (!this.c(a.data.planSha256 === digest.sha256)) this.add(ids, 'publication-approval', approvalFile, 'approval hash', 'FAIL', 'The approval names a different plan hash: the plan changed after it was approved (plans are write-once).');
      else {
        approvalOk = true;
        state = 'approved, not applied';
        this.add(ids, 'publication-approval', approvalFile, 'approval hash', 'PASS', 'The approval matches the plan\'s SHA-256 (structurally valid and bound to this exact plan).');
        const s = reviewerStanding(this.o.authorizedReviewers, a.data.approvedBy);
        this.checks += 1;
        if (s === 'not-configured') this.add(ids, 'publication-approval', approvalFile, 'approver authorization', 'INFO', 'No reviewer allowlist is configured now; applying is refused until it is. The approval record itself is valid (not corruption).', false);
        else if (s === 'not-authorized') this.add(ids, 'publication-approval', approvalFile, 'approver authorization', 'WARNING', 'The approver is not on the current reviewer allowlist; applying this approval now would be refused.', false);
        else this.add(ids, 'publication-approval', approvalFile, 'approver authorization', 'PASS', 'The approver is on the current reviewer allowlist.');
      }
    }
    if (rRaw !== null) {
      const r = PublicationResultsRecord.safeParse(rRaw);
      if (!this.c(aRaw !== null)) this.add(ids, 'publication-results', resultsFile, 'approval before results', 'FAIL', 'Results exist without an approval.');
      if (!this.c(r.success) || !r.success) this.add(ids, 'publication-results', resultsFile, 'recognized results schema', 'FAIL', 'publication-results.json does not match results schema 1.0.');
      else {
        const res = r.data;
        if (!this.c(res.publicationId === publicationId && res.storyId === storyId && res.generationRunId === plan.generationRunId)) this.add(ids, 'publication-results', resultsFile, 'identity', 'FAIL', 'The results name a different publication, story or run.');
        else if (!this.c(res.planSha256 === digest.sha256)) this.add(ids, 'publication-results', resultsFile, 'plan hash', 'FAIL', 'The results were recorded for a different plan hash.');
        else {
          const unknown = res.cases.filter((x) => !local.has(x.localCaseId));
          if (this.c(unknown.length > 0)) this.add(ids, 'publication-results', resultsFile, 'case references', 'FAIL', `Results name cases that are not in the plan: ${unknown.map((x) => x.localCaseId).join(', ')}.`);
          state = res.status === 'complete' ? 'applied, complete' : res.status === 'partial' ? 'applied, partial' : 'applied, failed';
          if (res.cancelled) state += ' (cancelled)';
          if (res.status !== 'complete') this.add(ids, 'publication-results', resultsFile, 'publication state', 'INFO', `The publication is ${res.status}. Confirmed operations are kept; a resumed publication reconciles through the registry and the marker and never creates a second work item.`, false);
          let missing = 0;
          for (const cr of res.cases) {
            if (cr.outcome !== 'published' || cr.adoTestCaseIds.length === 0) continue;
            const key = this.project.policy.publicationIdentity === 'sm1-legacy' ? publicationKeyOf(storyId, plan.generationRunId, cr.localCaseId) : (plan.cases.find((x) => x.localCaseId === cr.localCaseId)?.publicationKey ?? '');
            const e = registry?.get(key);
            if (!this.c(Boolean(e && e.adoTestCaseId !== null && cr.adoTestCaseIds.includes(e.adoTestCaseId)))) missing += 1;
          }
          if (missing) this.add(ids, 'publication-results', resultsFile, 'registry reconciliation', 'WARNING', `${plural(missing, 'published case')} have no matching registry entry; resume would reconcile them by marker.`);
          this.add(ids, 'publication-results', resultsFile, 'results integrity', 'PASS', `Results for ${plural(res.cases.length, 'case')} are bound to the approved plan hash.`);
        }
      }
    }
    if (approvalOk && rRaw === null) this.add(ids, 'publication', dir, 'publication state', 'INFO', 'Approved and never applied (an incomplete workflow, not a failure). Nothing was applied by this inspection.', false);
    this.sessions(ids, dir);
    this.add(ids, 'publication', dir, 'local lifecycle state', 'INFO', `Local state: ${state}. This describes local records only; it does not prove the live Azure DevOps state.`, false);
  }

  private sessions(ids: Ids, dir: string): void {
    for (const sub of ['sessions', 'authorizations']) {
      const d = path.join(dir, sub);
      if (this.tree.kind(d) !== 'dir') continue;
      const list = this.tree.list(d);
      this.linkCheck(ids, list);
      let ok = 0;
      for (const s of list) {
        if (s.kind === 'file' && s.name.endsWith('.json')) { if (this.record(ids, 'publication-session', s.abs, true) !== null) ok += 1; continue; }
        if (s.kind !== 'dir') continue;
        const inner = this.tree.list(s.abs);
        this.linkCheck(ids, inner);
        if (this.record(ids, 'publication-session', path.join(s.abs, 'authorization.json'), true) === null) continue;
        const result = path.join(s.abs, 'session-result.json');
        if (this.tree.kind(result) === 'missing') this.add(ids, 'publication-session', s.abs, 'session result', 'INFO', 'The write session has no result record (interrupted session); resume reconciles by reading Azure DevOps state.', false);
        else if (this.record(ids, 'publication-session', result, true) === null) continue;
        const log = path.join(s.abs, 'guard-log.jsonl');
        if (this.tree.kind(log) === 'file' && this.tree.contained(log)) {
          const lines = this.lines(log);
          const bad = lines.filter((l) => { try { return !isObj(JSON.parse(l)); } catch { return true; } }).length;
          this.checks += 1;
          if (bad) { this.add(ids, 'publication-session', log, 'valid JSON lines', 'WARNING', `${plural(bad, 'guard log line')} are not valid JSON. Guard logs are not hash-chained; nothing was repaired.`); continue; }
          this.counts.records += lines.length;
        }
        ok += 1;
      }
      if (ok) this.add(ids, 'publication-session', d, 'session records', 'PASS', `${plural(ok, 'session record')} parse (guard logs are parsed only: they are not hash-chained).`);
    }
  }

  private lines(file: string): string[] {
    const r = this.tree.kind(file) === 'file' && this.tree.contained(file) ? readFileSync(file, 'utf8') : '';
    return r.split(/\r?\n/).filter((l) => l.trim() !== '');
  }

  // ------------------------------------------------------------------ execution plans and results

  private execution(storyId: number, runId: string, executionId: string, dir: string): void {
    const ids: Ids = { storyId, runId, executionId };
    const planFile = path.join(dir, 'execution-plan.json');
    const raw = this.record(ids, 'execution-plan', planFile, true);
    this.lockCheck(ids, dir);
    this.linkCheck(ids, this.tree.list(dir));
    if (raw === null) return;
    this.counts.executionPlans += 1;
    const parsed = ExecutionPlan.safeParse(raw);
    if (!this.c(parsed.success) || !parsed.success) {
      this.add(ids, 'execution-plan', planFile, 'recognized plan schema', 'FAIL', `The execution plan does not match execution plan schema 1.0 (engine ${isObj(raw) && isObj(raw.scope) ? JSON.stringify(raw.scope.executionEngine ?? null) : 'unknown'}).`);
      return;
    }
    const plan = parsed.data;
    if (!this.projectTag(ids, 'execution-plan', planFile, plan.project, `Execution plan ${executionId}`)) return;
    if (!this.c(plan.executionId === executionId && plan.storyId === storyId && plan.generationRunId === runId)) { this.add(ids, 'execution-plan', planFile, 'identity', 'FAIL', 'The plan names a different execution, story or run than its folder.'); return; }
    const engine = plan.scope.executionEngine === EXECUTION_ENGINE_4B1 ? 'Milestone 4B.1 (planning only)' : plan.scope.executionEngine === EXECUTION_ENGINE ? 'Milestone 4B.2 (execution engine)' : 'unknown';
    const policy = plan.dataPolicy ? `data policy ${plan.dataPolicy.version}` : 'no data policy (created before policy 2)';
    this.add(ids, 'execution-plan', planFile, 'recognized plan schema', 'PASS', `Execution plan revision ${plan.revision}, created under ${engine}, ${policy}, environment ${plan.environment}, browser ${plan.browserChannel}, ${plural(plan.cases.length, 'case')}.`);
    // R.8B-B1: a plan with a frozen supplementary resource context (no earlier plan has one).
    if (plan.resourceContext) {
      const problem = planContextProblem(plan.resourceContext) ?? (plan.planner.inputs.supplementaryResourcesSha256 !== plan.resourceContext.digest ? 'The planner inputs do not record the resource context digest.' : null);
      if (!this.c(problem === null)) this.add(ids, 'execution-plan', planFile, 'resource context', 'FAIL', problem!, true);
      else this.add(ids, 'execution-plan', planFile, 'resource context', 'PASS', `${plural(plan.resourceContext.inherited?.resources.length ?? 0, 'inherited resource')} and ${plural(plan.resourceContext.additional?.resources.length ?? 0, 'additional planning resource')}${plan.resourceContext.additional?.retrieval ? ' (with a verified retrieval record for large documents)' : ''}; digest verified and bound into new approvals.`);
    }
    if (this.c(plan.dataPolicy?.version !== this.project.policy.dataPolicy.version)) this.add(ids, 'execution-plan', planFile, 'data policy', 'INFO', `The plan needs a data policy reassessment (policy ${plan.dataPolicy?.version ?? 'none'} -> ${this.project.policy.dataPolicy.version}) before any case can run. A person does this in the Execute tab; the inspection reassessed nothing.`, false);
    const caseIds = new Set<string>();
    const actionIds = new Set<string>();
    for (const e of plan.cases) {
      if (!this.c(!caseIds.has(e.localCaseId))) this.add(ids, 'execution-plan', planFile, 'unique case IDs', 'FAIL', `${e.localCaseId} appears twice.`);
      caseIds.add(e.localCaseId);
      for (const a of e.actions) {
        if (!this.c(!actionIds.has(a.actionId) && a.actionId.startsWith(`${e.localCaseId}-`))) this.add(ids, 'execution-plan', planFile, 'action IDs', 'FAIL', `${a.actionId} is duplicated or belongs to another case.`);
        actionIds.add(a.actionId);
      }
    }
    this.revisions(ids, dir, plan);
    const approvals = this.executionApprovals(ids, dir, plan, caseIds);
    this.amendments(ids, dir, plan, actionIds);
    this.executionManifest(ids, dir, plan);
    this.executionResults(ids, dir, plan, caseIds);
    this.resultPublications(ids, dir);
    this.plannerSessions(ids, dir);
    this.audit(ids, path.join(dir, 'audit.jsonl'), true, plan.revision);
    if (approvals) {
      const wsFile = path.join(this.o.artifactRoot, String(storyId), 'workspaces', runId, 'workspace.json');
      const w = this.tree.json(wsFile);
      const ws = w.state === 'ok' ? Workspace.safeParse(w.value) : null;
      const ev = evaluatePlan(plan, approvals, ws?.success ? ws.data : null, this.project.policy);
      this.checks += 1;
      const k = ev.counts;
      const invalidatedNow = Object.values(ev.cases).flatMap((x) => x.invalidated).length;
      this.add(ids, 'execution-approvals', dir, 'approval state', 'INFO', `Evaluated now: ${k.approved} approved, ${k.pending} pending, ${k.invalidated} invalidated, ${k.blocked} blocked, ${k.excluded} excluded${invalidatedNow ? `; ${plural(invalidatedNow, 'active approval')} no longer match the plan and would be invalidated by the next change (the inspection invalidated nothing)` : ''}.`, false);
    }
  }

  private revisions(ids: Ids, dir: string, plan: ExecutionPlan): void {
    const d = path.join(dir, 'revisions');
    const files = this.tree.list(d);
    this.linkCheck(ids, files);
    let ok = 0;
    let hasCurrent = false;
    for (const f of files) {
      const m = REVISION_FILE.exec(f.name);
      if (f.kind !== 'file') continue;
      if (!m) { this.add(ids, 'unrecognized', f.abs, 'recognized artifact', 'INFO', 'Not a plan revision snapshot; not inspected.', false); continue; }
      const raw = this.record(ids, 'execution-revision', f.abs, true);
      if (raw === null) continue;
      const p = ExecutionPlan.safeParse(raw);
      if (!this.c(p.success) || !p.success) { this.add(ids, 'execution-revision', f.abs, 'recognized plan schema', 'FAIL', 'The revision snapshot does not match the execution plan schema.'); continue; }
      if (!this.c(p.data.revision === Number(m[1]) && p.data.executionId === plan.executionId)) { this.add(ids, 'execution-revision', f.abs, 'revision identity', 'FAIL', 'The snapshot\'s revision or execution ID does not match its file name.'); continue; }
      if (this.c(p.data.revision > plan.revision)) { this.add(ids, 'execution-revision', f.abs, 'revision order', 'FAIL', `Snapshot revision ${p.data.revision} is later than the current plan revision ${plan.revision}.`); continue; }
      if (p.data.revision === plan.revision) hasCurrent = true;
      ok += 1;
    }
    if (!this.c(hasCurrent)) this.add(ids, 'execution-revision', d, 'current revision snapshot', 'WARNING', `There is no snapshot of the current plan revision ${plan.revision}.`);
    if (ok) this.add(ids, 'execution-revision', d, 'revision snapshots', 'PASS', `${plural(ok, 'revision snapshot')} parse and are consistent with the plan.`);
  }

  private executionApprovals(ids: Ids, dir: string, plan: ExecutionPlan, caseIds: Set<string>): ExecutionApprovals | null {
    const file = path.join(dir, 'execution-approvals.json');
    const raw = this.record(ids, 'execution-approvals', file, false);
    if (raw === null) {
      if (this.tree.kind(file) === 'missing') { this.add(ids, 'execution-approvals', file, 'approvals', 'INFO', 'No approvals recorded yet.', false); return { schemaVersion: '1.0', executionId: plan.executionId, updatedAt: plan.createdAt, records: [], history: [] }; }
      return null;
    }
    const p = ExecutionApprovals.safeParse(raw);
    if (!this.c(p.success) || !p.success) { this.add(ids, 'execution-approvals', file, 'recognized approvals schema', 'FAIL', 'execution-approvals.json does not match its schema.'); return null; }
    const a = p.data;
    if (!this.c(a.executionId === plan.executionId)) { this.add(ids, 'execution-approvals', file, 'identity', 'FAIL', 'The approvals name a different execution plan.'); return null; }
    const seen = new Set<string>();
    let bad = 0, active = 0, invalidated = 0, revoked = 0, destructive = 0, writeApprovals = 0;
    const standing = { authorized: 0, 'not-authorized': 0, 'not-configured': 0 };
    for (const r of a.records) {
      if (!this.c(!seen.has(r.approvalId))) { bad += 1; this.add(ids, 'execution-approval', file, 'unique approval IDs', 'FAIL', `${r.approvalId} appears twice.`); continue; }
      seen.add(r.approvalId);
      if (!this.c(r.binding.executionId === plan.executionId && r.binding.planRevision <= plan.revision)) { bad += 1; this.add(ids, 'execution-approval', file, 'binding identity', 'FAIL', `${r.approvalId} is bound to another plan or to a later revision.`); continue; }
      if (!this.c(caseIds.has(r.localCaseId))) this.add(ids, 'execution-approval', file, 'case reference', 'WARNING', `${r.approvalId} names ${r.localCaseId}, which is not in the current plan.`);
      if (r.state === 'active') active += 1; else if (r.state === 'invalidated') invalidated += 1; else revoked += 1;
      if (r.state !== 'active' && this.c(r.ended === null)) { bad += 1; this.add(ids, 'execution-approval', file, 'invalidation history', 'FAIL', `${r.approvalId} is ${r.state} without the recorded reason.`); }
      if (r.destructive) destructive += 1;
      if (r.scope === 'action') {
        writeApprovals += 1;
        if (r.state === 'active') standing[reviewerStanding(this.o.authorizedReviewers, r.by)] += 1;
      }
    }
    if (bad === 0) this.add(ids, 'execution-approvals', file, 'approval records', 'PASS', `${plural(a.records.length, 'approval record')} (${active} active, ${invalidated} invalidated, ${revoked} revoked) with ${plural(a.history.length, 'history event')}; bindings name this plan.`);
    if (destructive) this.add(ids, 'execution-approvals', file, 'delete authorization', 'INFO', `${plural(destructive, 'destructive action')} were explicitly enabled by a person (recorded with confirmation and rationale).`, false);
    if (writeApprovals) {
      if (standing['not-configured']) this.add(ids, 'execution-approvals', file, 'approver authorization', 'INFO', 'No reviewer allowlist is configured now; active write approvals are refused at execution readiness until it is (not corruption).', false);
      if (standing['not-authorized']) this.add(ids, 'execution-approvals', file, 'approver authorization', 'WARNING', `${plural(standing['not-authorized'], 'active write approval')} were given by someone not on the current reviewer allowlist; readiness would refuse them.`, false);
    }
    return a;
  }

  private amendments(ids: Ids, dir: string, plan: ExecutionPlan, actionIds: Set<string>): void {
    const file = path.join(dir, 'amendments.json');
    if (this.tree.kind(file) === 'missing') return;
    const raw = this.record(ids, 'amendments', file, true);
    if (raw === null) return;
    const p = Amendments.safeParse(raw);
    if (!this.c(p.success) || !p.success) { this.add(ids, 'amendments', file, 'recognized amendments schema', 'FAIL', 'amendments.json does not match its schema.'); return; }
    if (!this.c(p.data.executionId === plan.executionId)) { this.add(ids, 'amendments', file, 'identity', 'FAIL', 'The amendments name a different execution plan.'); return; }
    let bad = 0;
    const proposed = p.data.records.filter((r) => r.state === 'proposed').length;
    for (const r of p.data.records) {
      if (r.state === 'accepted' && !this.c(Boolean(r.decision?.actionId && actionIds.has(r.decision.actionId)))) { bad += 1; this.add(ids, 'amendments', file, 'accepted amendment applied', 'FAIL', `${r.amendmentId} is accepted but its action is not in the plan.`); }
      if (r.state !== 'proposed' && !this.c(r.decision !== null)) { bad += 1; this.add(ids, 'amendments', file, 'decision recorded', 'FAIL', `${r.amendmentId} is ${r.state} without a recorded decision.`); }
    }
    if (proposed) this.add(ids, 'amendments', file, 'amendment state', 'INFO', `${plural(proposed, 'amendment')} await a person's decision; the affected cases stay Blocked.`, false);
    if (bad === 0) this.add(ids, 'amendments', file, 'amendment records', 'PASS', `${plural(p.data.records.length, 'amendment')} parse; accepted ones are in the plan.`);
  }

  private executionManifest(ids: Ids, dir: string, plan: ExecutionPlan): void {
    const file = path.join(dir, 'manifest.json');
    const raw = this.record(ids, 'execution-manifest', file, false);
    if (raw === null) {
      if (this.tree.kind(file) === 'missing') this.add(ids, 'execution-manifest', file, 'manifest present', 'WARNING', 'The execution manifest is missing (an interrupted write).');
      return;
    }
    if (!this.c(isObj(raw) && raw.kind === 'sm1-execution-plan')) { this.add(ids, 'execution-manifest', file, 'recognized manifest', 'FAIL', 'The execution manifest is not an sm1-execution-plan manifest.'); return; }
    const m = raw as Json;
    if (!this.c(m.executionId === plan.executionId && m.storyId === plan.storyId && m.generationRunId === plan.generationRunId)) { this.add(ids, 'execution-manifest', file, 'identity', 'FAIL', 'The manifest names a different execution, story or run.'); return; }
    // The manifest is a snapshot refreshed with every plan or approval change and after every attempt.
    // Plan and approvals are only ever written together with it, and revisions and planner sessions are
    // write-once, so a mismatch there is a failure. Other files (audit log, amendments, results, evidence
    // index, events) may legitimately change between refreshes, so a mismatch there is a warning.
    const strict = new Set(['execution-plan.json', 'execution-approvals.json']);
    const entries = [
      ...(Array.isArray(m.files) ? m.files : []).map((x) => ({ x, writeOnce: false })),
      ...(Array.isArray(m.revisions) ? m.revisions : []).map((x) => ({ x, writeOnce: true })),
      ...(Array.isArray(m.plannerSessions) ? m.plannerSessions : []).map((x) => ({ x, writeOnce: true })),
    ];
    let bad = 0, stale = 0, ok = 0;
    for (const { x, writeOnce } of entries) {
      const name = isObj(x) && typeof x.file === 'string' ? x.file : null;
      const sha = isObj(x) && typeof x.sha256 === 'string' ? x.sha256 : null;
      const abs = name ? this.tree.resolveReference(dir, name) : null;
      if (!this.c(name !== null && sha !== null && abs !== null && path.relative(dir, abs).split(path.sep).length <= 2)) { bad += 1; this.add(ids, 'execution-manifest', file, 'file entries', 'FAIL', 'A manifest entry is malformed or points outside the execution folder; it was not followed.'); continue; }
      const k = this.tree.kind(abs!);
      const hard = writeOnce || strict.has(name!);
      if (!this.c(k === 'file')) { if (hard) bad += 1; else stale += 1; this.add(ids, 'execution-manifest', abs!, 'listed file present', hard || k === 'link' ? 'FAIL' : 'WARNING', k === 'link' ? 'The listed file is a symbolic link; it was not followed.' : `${name} is listed in the manifest but missing.`); continue; }
      if (!this.c(this.tree.sha256(abs!) === sha)) {
        if (hard) { bad += 1; this.add(ids, 'execution-manifest', abs!, 'manifest hash', 'FAIL', `${name} does not match its manifest hash${writeOnce ? ' (a write-once record changed)' : ' (the plan and approvals are only written together with the manifest)'}.`); }
        else { stale += 1; this.add(ids, 'execution-manifest', abs!, 'manifest hash', 'WARNING', `${name} changed after the manifest was last refreshed (it is refreshed after plan changes and attempts; amendments decisions and running attempts update files in between).`, false); }
        continue;
      }
      ok += 1;
    }
    if (bad === 0 && stale === 0) this.add(ids, 'execution-manifest', file, 'manifest integrity', 'PASS', `${plural(ok, 'file')} match the execution manifest.`);
  }

  private executionResults(ids: Ids, dir: string, plan: ExecutionPlan, caseIds: Set<string>): void {
    const file = path.join(dir, 'execution-results.json');
    const idxFile = path.join(dir, 'evidence-index.json');
    const raw = this.record(ids, 'execution-results', file, false);
    const idxRaw = this.record(ids, 'evidence-index', idxFile, false);
    if (raw === null) {
      if (this.tree.kind(file) === 'missing') this.add(ids, 'execution-results', file, 'execution state', 'INFO', 'The plan has no results: it has not been executed (an incomplete workflow, not a failure).', false);
      return;
    }
    const p = ExecutionResults.safeParse(raw);
    if (!this.c(p.success) || !p.success) { this.add(ids, 'execution-results', file, 'recognized results schema', 'FAIL', 'execution-results.json does not match its schema (unsupported outcome or damaged record).'); return; }
    const res = p.data;
    if (!this.c(res.executionId === plan.executionId && res.storyId === plan.storyId && res.generationRunId === plan.generationRunId)) { this.add(ids, 'execution-results', file, 'identity', 'FAIL', 'The results name a different execution, story or run.'); return; }
    let index: EvidenceIndex | null = null;
    if (idxRaw !== null) {
      const ip = EvidenceIndex.safeParse(idxRaw);
      if (!this.c(ip.success && ip.data.executionId === plan.executionId) || !ip.success) this.add(ids, 'evidence-index', idxFile, 'recognized evidence index', 'FAIL', 'evidence-index.json does not match its schema or names another execution.');
      else index = ip.data;
    }
    const known = new Map((index?.items ?? []).map((i) => [i.evidenceId, i]));
    let bad = 0;
    res.attempts.forEach((a, i) => {
      this.counts.attempts += 1;
      const aIds = { ...ids };
      if (!this.c(ATTEMPT_ID.test(a.attemptId) && a.attemptId === `X${String(i + 1).padStart(3, '0')}`)) { bad += 1; this.add(aIds, 'attempt', file, 'attempt IDs', 'FAIL', `Attempt ${i + 1} has ID ${a.attemptId}; attempts are numbered X001, X002, ...`); }
      if (!this.c(a.planRevision <= plan.revision && a.relationships.executionId === plan.executionId)) { bad += 1; this.add(aIds, 'attempt', file, 'plan reference', 'FAIL', `${a.attemptId} names another plan or a later plan revision.`); }
      if (a.status === 'running') this.add(aIds, 'attempt', file, 'attempt state', 'INFO', `${a.attemptId} is recorded as running: it was interrupted or is still running (an incomplete attempt, not corruption).`, false);
      const unknownCases = a.cases.filter((c) => !caseIds.has(c.localCaseId));
      if (this.c(unknownCases.length > 0)) { bad += 1; this.add(aIds, 'attempt', file, 'case references', 'FAIL', `${a.attemptId} has results for cases not in the plan: ${unknownCases.map((c) => c.localCaseId).join(', ')}.`); }
      const counted = countOutcomes(a.cases);
      if (!this.c(JSON.stringify(counted) === JSON.stringify(a.counts))) { bad += 1; this.add(aIds, 'attempt', file, 'outcome counts', 'FAIL', `${a.attemptId}'s outcome counts do not match its case outcomes (the outcomes were not reinterpreted).`); }
      for (const c of a.cases) {
        const cited = [...c.evidenceIds, ...c.steps.flatMap((s) => s.evidenceIds), ...c.assertions.flatMap((x) => x.evidenceIds), ...(c.failure?.evidenceIds ?? [])];
        const dangling = [...new Set(cited)].filter((e) => !known.has(e));
        if (this.c(dangling.length > 0)) { bad += 1; this.add(aIds, 'evidence', file, 'evidence references', 'FAIL', `${a.attemptId} ${c.localCaseId} cites evidence that is not in the evidence index (${plural(dangling.length, 'item')}).`); }
        const unsupported = c.assertions.filter((x) => x.status === 'verified' && x.evidenceIds.length === 0);
        if (this.c(unsupported.length > 0)) { bad += 1; this.add(aIds, 'evidence', file, 'assertion evidence', 'FAIL', `${a.attemptId} ${c.localCaseId}: ${plural(unsupported.length, 'verified assertion')} cite no evidence.`); }
      }
    });
    for (const item of index?.items ?? []) {
      this.counts.evidence += 1;
      let abs: string | null = null;
      try { abs = within(dir, ...item.path.split('/')); } catch { abs = null; }
      if (!this.c(abs !== null && this.tree.resolveReference(dir, item.path) !== null)) { bad += 1; this.add(ids, 'evidence', idxFile, 'evidence path containment', 'FAIL', `${item.evidenceId} points outside the execution folder; it was not followed.`); continue; }
      const k = this.tree.kind(abs!);
      if (!this.c(k === 'file')) { bad += 1; this.add(ids, 'evidence', abs!, 'evidence present', 'FAIL', k === 'link' ? `${item.evidenceId} is a symbolic link; it was not followed.` : `${item.evidenceId} is indexed but its file is missing.`); continue; }
      if (!this.c(this.tree.sha256(abs!) === item.sha256)) { bad += 1; this.add(ids, 'evidence', abs!, 'evidence hash', 'FAIL', `${item.evidenceId} does not match its indexed hash.`); continue; }
      if (!res.attempts.some((a) => a.attemptId === item.attemptId)) this.add(ids, 'evidence', abs!, 'evidence attempt', 'INFO', `${item.evidenceId} belongs to an attempt without results (written before results cite it; an interrupted attempt).`, false);
    }
    if (bad === 0) this.add(ids, 'execution-results', file, 'results integrity', 'PASS', `${plural(res.attempts.length, 'attempt')}, ${plural(index?.items.length ?? 0, 'evidence item')}: identifiers, references, evidence hashes and outcome counts are consistent. Outcomes are reported as recorded.`);
  }

  /** Milestone 4B.4: owner-confirmed result publications (local records; the live ADO state is not inspected). */
  private resultPublications(ids: Ids, dir: string): void {
    const file = path.join(dir, RESULT_PUBLICATION_FILE);
    const raw = this.record(ids, 'result-publication', file, false);
    if (raw === null) return;
    const p = ResultPublications.safeParse(raw);
    if (!this.c(p.success) || !p.success) { this.add(ids, 'result-publication', file, 'recognized result publication schema', 'FAIL', `${RESULT_PUBLICATION_FILE} does not match its schema.`); return; }
    const r = p.data;
    if (!this.c(r.executionId === ids.executionId && r.storyId === ids.storyId && r.generationRunId === ids.runId)) { this.add(ids, 'result-publication', file, 'identity', 'FAIL', 'The result publications name a different execution, story or run.'); return; }
    if (!this.projectTag(ids, 'result-publication', file, r.project, `Result publications of ${ids.executionId}`)) return;
    const resRaw = this.tree.json(path.join(dir, 'execution-results.json'));
    const res = resRaw.state === 'ok' ? ExecutionResults.safeParse(resRaw.value) : null;
    let bad = 0;
    r.records.forEach((rec, i) => {
      if (!this.c(rec.publicationId === `RP-${String(i + 1).padStart(4, '0')}`)) { bad += 1; this.add(ids, 'result-publication', file, 'publication IDs', 'FAIL', `Record ${i + 1} has ID ${rec.publicationId}; records are numbered RP-0001, RP-0002, ...`); }
      const attempt = res?.success ? res.data.attempts.find((a) => a.attemptId === rec.attemptId) : undefined;
      if (!this.c(attempt !== undefined) || !attempt) { bad += 1; this.add(ids, 'result-publication', file, 'attempt reference', 'FAIL', `${rec.publicationId} names attempt ${rec.attemptId}, which has no results.`); return; }
      if (!this.c(hashOf(attempt) === rec.sourceResultSha256)) { bad += 1; this.add(ids, 'result-publication', file, 'source result', 'FAIL', `${rec.publicationId}: attempt ${rec.attemptId} no longer matches the result hash that was published.`); }
      const wrong = rec.items.filter((it) => {
        const c = attempt.cases.find((x) => x.localCaseId === it.localCaseId);
        return !c || c.outcome !== it.executionOutcome || (it.proposedOutcome !== null && c.outcome !== 'Passed' && c.outcome !== 'Failed');
      });
      if (this.c(wrong.length > 0)) { bad += 1; this.add(ids, 'result-publication', file, 'outcome mapping', 'FAIL', `${rec.publicationId}: ${plural(wrong.length, 'item')} do not match the attempt's outcomes, or propose a write for an outcome other than Passed or Failed.`); }
      if (rec.status === 'in-progress') this.add(ids, 'result-publication', file, 'publication state', 'INFO', `${rec.publicationId} is recorded as in progress: it was interrupted. Its operations are reported as recorded; nothing was repeated or reconciled.`, false);
    });
    if (bad === 0) {
      const all = r.records.flatMap((x) => x.items);
      const n = (s: string) => all.filter((x) => x.status === s).length;
      this.add(ids, 'result-publication', file, 'result publication records', 'PASS', `${plural(r.records.length, 'publication')}: ${n('published-verified')} published and verified, ${n('already-matching')} already matching, ${n('failed') + n('unverified')} failed or unverified, ${n('skipped')} skipped. Local records only; the live Azure DevOps state is not inspected.`);
    }
  }

  /** Milestone 5: QA report records and their PDFs (schema, identity and the recorded SHA-256 of the PDF bytes). */
  /**
   * The Azure DevOps plan and suite selected for a run (`ado-target/`). Read-only: the pointer, its revision file
   * (schema, content hash, file hash, identity) and the audit chain must agree. A run without the folder is fine.
   */
  private adoTarget(ids: Required<Pick<Ids, 'storyId' | 'runId'>>, entry: ReturnType<ReadOnlyTree['list']>[number]): void {
    const dir = entry.abs;
    const fail = (abs: string, check: string, why: string): void => { this.add(ids, 'ado-target', abs, check, 'FAIL', `${why} Nothing was repaired.`); };
    if (!this.c(entry.kind === 'dir')) { fail(dir, 'regular folder', 'The Azure DevOps destination record is not a regular folder (or is a link).'); return; }
    const list = this.tree.list(dir);
    this.linkCheck(ids, list);
    this.lockCheck(ids, dir);
    const pointerFile = path.join(dir, 'current.json');
    const rawPointer = this.record(ids, 'ado-target', pointerFile, false);
    if (rawPointer === null) {
      if (this.c(this.tree.kind(pointerFile) === 'missing' && list.some((e) => e.name === 'revisions' || e.name === 'audit.jsonl'))) {
        fail(dir, 'current pointer present', 'The destination records exist without a current pointer.');
      }
      return;
    }
    const pointer = AdoTargetPointer.safeParse(rawPointer);
    if (!pointer.success) { this.checks += 1; fail(pointerFile, 'recognized pointer', `The destination pointer does not match destination schema ${ADO_TARGET_SCHEMA_VERSION}.`); return; }
    const ptr = pointer.data;
    this.projectTag(ids, 'ado-target', pointerFile, ptr.project, `Destination of run ${ids.runId}`);
    if (!this.c(ptr.storyId === ids.storyId && ptr.runId === ids.runId)) { fail(pointerFile, 'story and run identity', 'The destination pointer names a different story or run than its folder.'); return; }
    const revFile = path.join(dir, 'revisions', `R${String(ptr.revision).padStart(4, '0')}.json`);
    const rawRev = this.record(ids, 'ado-target', revFile, true);
    if (rawRev === null) return;
    const rev = AdoTargetRevision.safeParse(rawRev);
    if (!rev.success) { this.checks += 1; fail(revFile, 'recognized revision', `Destination revision ${ptr.revision} does not match destination schema ${ADO_TARGET_SCHEMA_VERSION}.`); return; }
    const r = rev.data;
    if (!this.c(r.project === ptr.project && r.storyId === ids.storyId && r.runId === ids.runId && r.revision === ptr.revision)) { fail(revFile, 'revision identity', `Destination revision ${ptr.revision} names a different project, story, run or revision than the pointer.`); return; }
    if (!this.c(hashOf(r.content) === r.contentSha256 && r.contentSha256 === ptr.contentSha256)) { fail(revFile, 'content hash', `Destination revision ${ptr.revision} does not match its content hash or the pointer.`); return; }
    if (!this.c(this.tree.sha256(revFile) === ptr.revisionFileSha256)) { fail(revFile, 'revision file hash', `Destination revision ${ptr.revision} was changed after it was written.`); return; }
    for (let n = 1; n < ptr.revision; n += 1) {
      const earlier = path.join(dir, 'revisions', `R${String(n).padStart(4, '0')}.json`);
      if (!this.c(this.tree.kind(earlier) === 'file')) { fail(earlier, 'earlier revision present', `Destination revision ${n} is missing.`); return; }
    }
    this.audit(ids, path.join(dir, 'audit.jsonl'), true, ptr.revision);
    this.add(ids, 'ado-target', dir, 'destination record consistent', 'PASS', `Destination revision ${ptr.revision} (plan ${r.content.planId}, suite ${r.content.suiteId}) matches its pointer, hash and audit chain.`);
  }

  private qaReports(ids: Required<Pick<Ids, 'storyId' | 'runId'>>, dir: string): void {
    const list = this.tree.list(dir);
    this.linkCheck(ids, list);
    this.lockCheck(ids, dir);
    const records = new Set<string>();
    let ok = 0;
    for (const f of list) {
      if (f.kind !== 'file' || !f.name.endsWith('.json')) continue;
      const raw = this.record(ids, 'qa-report', f.abs, true);
      if (raw === null) continue;
      const r = ReportRecord.safeParse(raw);
      this.checks += 1;
      if (!r.success) { this.add(ids, 'qa-report', f.abs, 'recognized report record', 'FAIL', 'The QA report record does not match report record schema 1.0.'); continue; }
      const rec = r.data;
      records.add(rec.file);
      if (!this.c(`${rec.reportId}.json` === f.name && rec.file === `${rec.reportId}.pdf` && rec.storyId === ids.storyId && rec.generationRunId === ids.runId)) {
        this.add(ids, 'qa-report', f.abs, 'report identity', 'FAIL', `Report ${rec.reportId} names a different file, story or run than its location.`); continue;
      }
      if (!this.projectTag(ids, 'qa-report', f.abs, rec.project, `Report ${rec.reportId}`)) continue;
      const pdf = path.join(dir, rec.file);
      const sha = this.tree.bytesSha256(pdf);
      if (!this.c(sha !== null)) { this.add(ids, 'qa-report', pdf, 'report PDF present', 'FAIL', `The PDF of report ${rec.reportId} is missing or is not a regular contained file.`); continue; }
      if (!this.c(sha === rec.sha256)) { this.add(ids, 'qa-report', pdf, 'report PDF hash', 'FAIL', `The PDF of report ${rec.reportId} does not match its recorded SHA-256.`); continue; }
      ok += 1;
    }
    for (const f of list) {
      if (f.kind !== 'file' || f.name.endsWith('.json') || records.has(f.name)) continue;
      this.add(ids, 'unrecognized', f.abs, 'recognized artifact', f.name.endsWith('.partial') ? 'WARNING' : 'INFO', f.name.endsWith('.partial') ? 'An incomplete report file (the generation was interrupted); no record names it. It was not removed.' : 'No report record names this file; not inspected.', false);
    }
    if (ok) this.add(ids, 'qa-report', dir, 'QA report records', 'PASS', `${plural(ok, 'QA report')}: record schema, identity and PDF SHA-256 match (content not shown).`);
  }

  private plannerSessions(ids: Ids, dir: string): void {
    const d = path.join(dir, 'planner');
    const list = this.tree.list(d);
    this.linkCheck(ids, list);
    let ok = 0;
    for (const f of list) {
      if (f.kind !== 'file') continue;
      if (!PLANNER_SESSION.test(f.name)) { this.add(ids, 'unrecognized', f.abs, 'recognized artifact', 'INFO', 'Not a planner session record; not inspected.', false); continue; }
      if (this.record(ids, 'planner-session', f.abs, true) !== null) ok += 1;
    }
    if (ok) this.add(ids, 'planner-session', d, 'planner session records', 'PASS', `${plural(ok, 'planner session record')} parse (content not shown).`);
  }

  report(): CompatibilityReport {
    this.limitations.push(
      'Live Azure DevOps state is not inspected: local records do not prove what exists in Azure DevOps.',
      'Read-only: nothing was repaired, migrated, re-hashed, reassessed or invalidated, and no lock was cleared.',
      'Reviewer allowlist comparisons use the current configuration; reviewer identities are never reported.',
      'Files that no record references are not flagged; symbolic links are reported and never followed.',
    );
    return CompatibilityReport.parse({
      reportVersion: COMPATIBILITY_REPORT_VERSION,
      product: this.o.product,
      projectId: this.o.projectId ?? this.project.id,
      project: {
        id: this.project.id, policyId: this.project.policy.id, policyVersion: this.project.policy.version, dataPolicyVersion: this.project.policy.dataPolicy.version,
        publicationIdentity: this.project.policy.publicationIdentity, historicalNamespace: this.project.legacyNamespace,
      },
      generatedAt: (this.o.now?.() ?? new Date()).toISOString(),
      artifactRoot: path.relative(this.o.repoRoot, this.o.artifactRoot).split(path.sep).join('/') || '.',
      scope: { storyId: this.o.storyId ?? null, runId: this.o.runId ?? null },
      counts: this.counts,
      checksPerformed: this.checks,
      findingsEmitted: this.log.findings.length,
      findingsByStatus: statusCounts(this.log.findings),
      statusCounts: statusCounts(this.log.findings),
      findings: this.log.findings,
      overallStatus: overallStatus(this.log.findings),
      externalOperations: 0,
      localWrites: 0,
      limitations: this.limitations,
    });
  }
}

function typeFor(name: string): ArtifactType {
  if (name === SNAPSHOT_FILE) return 'resource-snapshot';
  if (name.startsWith('discovery')) return 'discovery';
  if (name.startsWith('analysis')) return 'analysis';
  if (name.startsWith('test-cases')) return 'test-cases';
  if (name.startsWith('coverage')) return 'coverage';
  if (name.startsWith('review')) return 'review';
  return 'run';
}

/** Inspects the artifact tree (or one story, or one run of one story). Read-only; never throws for damaged records. */
export function inspectArtifacts(o: InspectOptions): CompatibilityReport {
  if (o.runId !== undefined && o.storyId === undefined) throw new InspectionScopeError('A run can only be selected together with its story (--story).');
  if (o.runId !== undefined && !RUN_ID.test(o.runId)) throw new InspectionScopeError(`Invalid run ID: ${o.runId}.`);
  if (o.storyId !== undefined && (!Number.isSafeInteger(o.storyId) || o.storyId <= 0)) throw new InspectionScopeError('The story must be a positive integer ID.');
  if (o.runId !== undefined) {
    const runDir = path.join(o.artifactRoot, String(o.storyId), o.runId);
    const wsDir = path.join(o.artifactRoot, String(o.storyId), 'workspaces', o.runId);
    const tree = new ReadOnlyTree(o.artifactRoot);
    if (tree.kind(runDir) !== 'dir' && tree.kind(wsDir) !== 'dir') throw new InspectionScopeError(`Story ${o.storyId} has no run ${o.runId}.`);
  }
  const i = new Inspector(o);
  i.run_();
  return i.report();
}

