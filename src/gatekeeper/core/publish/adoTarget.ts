import path from 'node:path';
import { z } from 'zod';
import { ReadOnlyTree } from '../../compatibility/fsread';
import { checkRecordProject, ProjectBindingError, type ProjectContext } from '../../projects/context';
import { AdoApiError, type AdoClient } from '../../../utils/ado/adoClient';
import { inspectPlanAndSuite, isStaticSuite, TestManagementError, type PlanSuiteInspection } from '../../../utils/ado/testManagement';
import { bindPlan, type AdoConnectionConfig, type TestManagementConfig } from '../../../utils/ado/testManagementConfig';
import type { GatekeeperConfig } from '../config';
import { RegistryStore } from './registry';
import {
  appendAudit, assertRunId, assertStoryId, hashOf, inspectAuditChain, PUBLICATION_ID, readAudit, StaleRevisionError, StoreError, within, withLock, writeJsonAtomic, writeJsonExclusive,
} from './store';

/**
 * The Azure DevOps publishing destination of one generation run: a test plan and a static parent suite.
 *
 * Gatekeeper does not read the plan from the configuration. A person names a plan ID and a suite ID, the backend
 * reads them from Azure DevOps (read-only), shows the plan name that Azure DevOps reports, and the person confirms
 * it by typing it. The confirmed selection is then bound to the run and survives restarts:
 *
 *   <artifactRoot>/<story>/<run>/ado-target/
 *     revisions/R0001.json   write-once, one per selection (never overwritten or deleted)
 *     current.json           the pointer to the current revision, with its hashes
 *     audit.jsonl            hash-chained, one entry per revision
 *
 * Reading verifies all three against each other, so a pointer moved back to an older revision, an edited revision
 * file, a deleted or inserted audit entry or a replaced record is reported as damaged and is never silently used or
 * repaired. Once a publication of the run has written to Azure DevOps (a registry entry or a publication results
 * record), the selection is locked: a different destination needs a new run.
 *
 * This module never writes to Azure DevOps. Its only Azure DevOps access is `inspectPlanAndSuite` (GET requests).
 */
export const ADO_TARGET_SCHEMA_VERSION = '1.0';

export type AdoTargetErrorCode = 'not-found' | 'invalid-input' | 'invalid-state' | 'not-selected' | 'locked' | 'changed' | 'confirmation' | 'drift' | 'unavailable';
export class AdoTargetError extends StoreError {
  constructor(readonly code: AdoTargetErrorCode, message: string) { super(message); this.name = 'AdoTargetError'; }
}

const Positive = z.number().int().positive().max(2_000_000_000);
const OneLine = (max: number) => z.string().min(1).max(max).refine((s) => !/[\u0000-\u001f]/.test(s), 'must be one line');
const HASH = /^[0-9a-f]{64}$/;
const GK_PROJECT = /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/;

/** What was selected, exactly as Azure DevOps reported it when the person confirmed it. */
export const AdoTargetContent = z.object({
  organization: OneLine(100),
  project: OneLine(100),
  planId: Positive,
  planName: OneLine(300),
  suiteId: Positive,
  suiteName: OneLine(300),
  suitePath: OneLine(2000),
  suiteType: z.literal('static'),
  /** The plan's root suite, or null when Azure DevOps reports none. */
  rootSuiteId: Positive.nullable(),
}).strict();
export type AdoTargetContent = z.infer<typeof AdoTargetContent>;

export const AdoTargetRevision = z.object({
  schemaVersion: z.literal(ADO_TARGET_SCHEMA_VERSION),
  project: z.string().regex(GK_PROJECT),
  storyId: Positive,
  runId: z.string(),
  revision: Positive,
  content: AdoTargetContent,
  contentSha256: z.string().regex(HASH),
  selectedBy: OneLine(200),
  selectedAt: z.string(),
  /** Read from Azure DevOps when the selection was confirmed. */
  verifiedAt: z.string(),
  supersedes: z.object({ revision: Positive, contentSha256: z.string().regex(HASH) }).strict().nullable(),
}).strict();
export type AdoTargetRevision = z.infer<typeof AdoTargetRevision>;

export const AdoTargetPointer = z.object({
  schemaVersion: z.literal(ADO_TARGET_SCHEMA_VERSION),
  project: z.string().regex(GK_PROJECT),
  storyId: Positive,
  runId: z.string(),
  revision: Positive,
  contentSha256: z.string().regex(HASH),
  /** SHA-256 of the revision file's text, so an edited revision file no longer matches. */
  revisionFileSha256: z.string().regex(HASH),
}).strict();
export type AdoTargetPointer = z.infer<typeof AdoTargetPointer>;

/** A verified selection (never returned unless the pointer, revision file and audit chain agree). */
export interface AdoTargetSelection {
  revision: number;
  contentSha256: string;
  content: AdoTargetContent;
  selectedBy: string;
  selectedAt: string;
  verifiedAt: string;
}

export interface AdoTargetPreview {
  organization: string;
  project: string;
  planId: number;
  planName: string;
  planState: string | null;
  suite: { id: number; name: string; path: string; isRoot: boolean };
  /**
   * The plan's suites in hierarchy order, for display and for choosing a parent. It is read in the same lookup (no extra request), is never
   * part of `previewSha256` and never decides anything: the destination is still the one suite named in `suite`.
   */
  tree: { suites: Array<{ id: number; name: string; parentId: number | null; suiteType: string | null; depth: number; canBeParent: boolean }>; total: number; truncated: boolean };
  /** Binds a later select to exactly what was shown (the plan name, the suite path and everything else compared). */
  previewSha256: string;
  /** The run's current selection, if any. */
  current: { revision: number; planId: number; suiteId: number } | null;
  /** True when this preview is exactly the current selection (selecting it records nothing). */
  unchanged: boolean;
  locked: boolean;
  lockedReason: string | null;
  warnings: string[];
}

export interface AdoTargetLock { locked: boolean; reason: string | null }

type Authorize = (actor: string, what: string, opts?: { strict?: boolean }) => void;

export interface AdoTargetServiceDeps {
  /** Read-only Azure DevOps access; needed by preview, select and verifyLive only. */
  client?: Pick<AdoClient, 'getPlan' | 'listPlanSuites'>;
  /** The Workspace's reviewer rule (SM1_AUTHORIZED_REVIEWERS). Selecting is a strict reviewer action. */
  authorize?: Authorize;
  registry?: RegistryStore;
  now?: () => Date;
}

const pad4 = (n: number): string => String(n).padStart(4, '0');
const lc = (s: string): string => s.trim().toLowerCase();

/** The identity of what a person is shown: nothing time-dependent, so an unchanged destination hashes the same. */
/** The most suites a preview lists. A longer plan is shortened and says so; nothing is dropped silently. */
export const SUITE_TREE_LIMIT = 500;
export function suiteTree(suites: PlanSuiteInspection['suites']): AdoTargetPreview['tree'] {
  const shown = suites.slice(0, SUITE_TREE_LIMIT).map((s) => ({ ...s, canBeParent: isStaticSuite(s.suiteType) }));
  return { suites: shown, total: suites.length, truncated: suites.length > SUITE_TREE_LIMIT };
}

export function previewHash(c: AdoTargetContent): string {
  return hashOf({ kind: 'ado-target-preview', ...c });
}

export class AdoTargetService {
  private readonly now: () => Date;
  private readonly registry: RegistryStore;

  constructor(private readonly config: GatekeeperConfig, private readonly deps: AdoTargetServiceDeps = {}) {
    this.now = deps.now ?? (() => new Date());
    this.registry = deps.registry ?? new RegistryStore(config.artifactRoot, this.now, config.project);
  }

  private get project(): ProjectContext { return this.config.project; }
  private tree(): ReadOnlyTree { return new ReadOnlyTree(this.config.artifactRoot); }
  private runDir(storyId: number, runId: string): string {
    assertStoryId(storyId);
    assertRunId(runId);
    return within(this.config.artifactRoot, String(storyId), runId);
  }
  dir(storyId: number, runId: string): string { return within(this.runDir(storyId, runId), 'ado-target'); }
  private file(storyId: number, runId: string, ...parts: string[]): string { return within(this.dir(storyId, runId), ...parts); }
  private revisionFile(storyId: number, runId: string, revision: number): string { return this.file(storyId, runId, 'revisions', `R${pad4(revision)}.json`); }

  // ---------------------------------------------------------------- reading (never creates anything)

  /** The run must exist in this project's artifact root, and (with several projects) belong to this configuration's project. */
  private assertRun(storyId: number, runId: string): void {
    const dir = this.runDir(storyId, runId);
    const tree = this.tree();
    if (tree.kind(dir) !== 'dir' || !tree.contained(dir)) throw new AdoTargetError('not-found', `Run ${runId} does not exist for story ${storyId}.`);
    const m = tree.json(path.join(dir, 'run.json'));
    if (m.state !== 'ok' || !m.value || typeof m.value !== 'object') throw new AdoTargetError('invalid-state', `The record of run ${runId} cannot be read.`);
    const manifest: Record<string, unknown> = { ...(m.value as Record<string, unknown>), inputProject: (m.value as Record<string, unknown>).adoProject };
    // run.json names its Gatekeeper project as `gatekeeperProject` and the Azure DevOps project as `adoProject`.
    try { checkRecordProject(this.project, typeof manifest.gatekeeperProject === 'string' ? manifest.gatekeeperProject : undefined, `Run ${runId}`); } catch (error) { if (error instanceof ProjectBindingError) throw new AdoTargetError('invalid-state', error.message); throw error; }
    if (this.config.multiProject && !this.config.publicationDestination) {
      const recorded = manifest.inputProject;
      if (typeof recorded === 'string' && lc(recorded) !== lc(this.config.target.project)) {
        throw new AdoTargetError('invalid-state', `Run ${runId} was created for project "${recorded}", not "${this.config.target.project}".`);
      }
    }
  }

  /**
   * The verified selection of a run, or null when it has none. Anything inconsistent is refused, never repaired:
   * the pointer, the revision file and the audit chain must all agree.
   */
  read(storyId: number, runId: string): AdoTargetSelection | null {
    this.assertRun(storyId, runId);
    const dir = this.dir(storyId, runId);
    const tree = this.tree();
    const kind = tree.kind(dir);
    if (kind === 'missing') return null;
    const damaged = (why: string): never => { throw new AdoTargetError('invalid-state', `The Azure DevOps destination record of run ${runId} is damaged (${why}). It is not used and not repaired.`); };
    if (kind !== 'dir' || !tree.contained(dir)) return damaged('not a regular folder');
    const p = tree.json(this.file(storyId, runId, 'current.json'));
    if (p.state === 'missing') {
      // A folder without a pointer is acceptable only while it is empty (nothing was ever selected).
      const hasRecords = tree.list(dir).some((e) => e.name === 'revisions' || e.name === 'audit.jsonl');
      return hasRecords ? damaged('records without a current pointer') : null;
    }
    if (p.state !== 'ok') return damaged(`the pointer is ${p.state}`);
    const pointer = AdoTargetPointer.safeParse(p.value);
    if (!pointer.success) return damaged('the pointer does not match the schema');
    const ptr = pointer.data;
    try { checkRecordProject(this.project, ptr.project, `Destination of run ${runId}`); } catch (error) { if (error instanceof ProjectBindingError) throw new AdoTargetError('invalid-state', error.message); throw error; }
    if (ptr.project !== this.project.id) return damaged('the pointer names another project');
    if (ptr.storyId !== storyId || ptr.runId !== runId) return damaged('the pointer names another story or run');

    const revFile = this.revisionFile(storyId, runId, ptr.revision);
    const r = tree.json(revFile);
    if (r.state !== 'ok') return damaged(`revision ${ptr.revision} is ${r.state}`);
    const parsed = AdoTargetRevision.safeParse(r.value);
    if (!parsed.success) return damaged(`revision ${ptr.revision} does not match the schema`);
    const rev = parsed.data;
    if (rev.project !== this.project.id || rev.storyId !== storyId || rev.runId !== runId || rev.revision !== ptr.revision) return damaged(`revision ${ptr.revision} names another project, story, run or revision`);
    if (hashOf(rev.content) !== rev.contentSha256) return damaged(`revision ${ptr.revision} does not match its content hash`);
    if (rev.contentSha256 !== ptr.contentSha256) return damaged('the pointer does not match the revision');
    if (tree.sha256(revFile) !== ptr.revisionFileSha256) return damaged(`revision ${ptr.revision} was changed after it was written`);

    const auditFile = this.file(storyId, runId, 'audit.jsonl');
    const chain = inspectAuditChain(auditFile);
    if (!chain.exists || chain.firstBreak) return damaged('the audit chain is missing or broken');
    if (chain.entries !== ptr.revision) return damaged('the audit entries do not match the revisions');
    const last = readAudit(auditFile).entries.at(-1);
    const d = last?.details ?? {};
    if (!last || last.workspaceRevision !== ptr.revision || d.revision !== ptr.revision || d.contentSha256 !== ptr.contentSha256) return damaged('the audit does not record the current revision');
    // Earlier revisions are write-once history; each must still be present.
    for (let n = 1; n < ptr.revision; n += 1) if (tree.kind(this.revisionFile(storyId, runId, n)) !== 'file') return damaged(`revision ${n} is missing`);

    return { revision: rev.revision, contentSha256: rev.contentSha256, content: rev.content, selectedBy: rev.selectedBy, selectedAt: rev.selectedAt, verifiedAt: rev.verifiedAt };
  }

  /** The selection, or an error when the run has none (a publication needs one). */
  require(storyId: number, runId: string): AdoTargetSelection {
    const s = this.read(storyId, runId);
    if (!s) throw new AdoTargetError('not-selected', `No Azure DevOps test plan and suite are selected for run ${runId}. Select the publishing destination first.`);
    return s;
  }

  /**
   * Binds the connection to the run's selected plan. The plan comes only from the verified selection, and the
   * selection's organization and project must be the connection's.
   */
  bind(storyId: number, runId: string, connection: AdoConnectionConfig): TestManagementConfig {
    const s = this.require(storyId, runId);
    if (lc(s.content.organization) !== lc(connection.organization) || lc(s.content.project) !== lc(connection.project)) {
      throw new AdoTargetError('invalid-state', `The selected destination is in ${s.content.organization}/${s.content.project}, not in the connection's ${connection.organization}/${connection.project}.`);
    }
    return bindPlan(connection, { planId: s.content.planId, planName: s.content.planName });
  }

  /**
   * Whether Azure DevOps has been written for this run. A registry entry of the run, or a publication of the run
   * with a results record, locks the selection. A record that cannot be attributed to a run locks conservatively.
   */
  lockState(storyId: number, runId: string): AdoTargetLock {
    this.runDir(storyId, runId);
    const reg = this.registry.read(storyId);
    if (reg.entries.some((e) => e.generationRunId === runId)) return { locked: true, reason: 'A publication of this run has already written to Azure DevOps (it has registry entries).' };
    const tree = this.tree();
    const pubs = within(this.config.artifactRoot, String(storyId), 'publications');
    const publicationRun = (publicationId: string): string | null => {
      const plan = tree.json(path.join(pubs, publicationId, 'publication-plan.json'));
      const run = plan.state === 'ok' && plan.value && typeof plan.value === 'object' ? (plan.value as Record<string, unknown>).generationRunId : null;
      return typeof run === 'string' ? run : null;
    };
    for (const e of tree.list(pubs)) {
      if (!PUBLICATION_ID.test(e.name) || e.kind === 'file') continue;
      if (tree.kind(path.join(e.abs, 'publication-results.json')) === 'missing') continue;
      const run = publicationRun(e.name);
      if (run === null || run === runId) return { locked: true, reason: `Publication ${e.name} has a results record${run === null ? ' that cannot be attributed to a run' : ' for this run'}; Azure DevOps may have been written.` };
    }
    for (const s of reg.suites) {
      const run = PUBLICATION_ID.test(s.publicationId) ? publicationRun(s.publicationId) : null;
      if (run === runId) return { locked: true, reason: 'A publication of this run has already written a suite to Azure DevOps.' };
    }
    return { locked: false, reason: null };
  }

  // ---------------------------------------------------------------- Azure DevOps (read-only)

  private client(): Pick<AdoClient, 'getPlan' | 'listPlanSuites'> {
    if (!this.deps.client) throw new AdoTargetError('unavailable', 'Azure DevOps is not available (the PAT is not configured), so the destination cannot be read.');
    return this.deps.client;
  }

  private contentOf(r: PlanSuiteInspection): AdoTargetContent {
    if (!r.suite) throw new AdoTargetError('invalid-input', 'A test suite ID is required.');
    return AdoTargetContent.parse({
      organization: r.organization, project: r.project, planId: r.plan.id, planName: r.plan.name,
      suiteId: r.suite.id, suiteName: r.suite.name, suitePath: r.suite.path, suiteType: 'static', rootSuiteId: r.plan.rootSuiteId,
    });
  }

  private async inspect(planId: number, suiteId: number): Promise<{ content: AdoTargetContent; inspection: PlanSuiteInspection }> {
    if (!Number.isSafeInteger(planId) || planId <= 0 || !Number.isSafeInteger(suiteId) || suiteId <= 0) throw new AdoTargetError('invalid-input', 'The test plan ID and the test suite ID must be positive integers.');
    const t = this.config.target;
    let inspection: PlanSuiteInspection;
    try {
      inspection = await inspectPlanAndSuite(this.client(), { organization: t.organization, project: t.project }, planId, suiteId);
    } catch (error) {
      // Clearer wording only: the lookup never reports a plan or suite of another project, and says which project it looked in.
      if (error instanceof AdoApiError && error.kind === 'auth') {
        throw new AdoTargetError('unavailable', `Azure DevOps refused access to project "${t.project}" while looking up test plan ${planId} and suite ${suiteId}. Check that the access token configured for Gatekeeper can read test plans in that project.`);
      }
      if (error instanceof TestManagementError && error.code === 'not-found') {
        throw new TestManagementError(error.code, `${error.message} Plans and suites are looked up only in the chosen project (${t.project}); check the project and the IDs.`, error.details);
      }
      throw error;
    }
    return { content: this.contentOf(inspection), inspection };
  }

  /** Read-only: what Azure DevOps reports for the plan and suite, for the person to confirm. Stores nothing. */
  async preview(storyId: number, runId: string, input: { planId: number; suiteId: number }): Promise<AdoTargetPreview> {
    this.assertRun(storyId, runId);
    const current = this.read(storyId, runId);
    const { content, inspection } = await this.inspect(input.planId, input.suiteId);
    const lock = this.lockState(storyId, runId);
    return {
      organization: content.organization, project: content.project, planId: content.planId, planName: content.planName, planState: inspection.plan.state,
      suite: { id: content.suiteId, name: content.suiteName, path: content.suitePath, isRoot: inspection.suite!.isRoot },
      tree: suiteTree(inspection.suites),
      previewSha256: previewHash(content),
      current: current ? { revision: current.revision, planId: current.content.planId, suiteId: current.content.suiteId } : null,
      unchanged: current !== null && current.contentSha256 === hashOf(content),
      locked: lock.locked, lockedReason: lock.reason, warnings: inspection.warnings,
    };
  }

  /**
   * Confirms the live selection of a run as its publishing destination.
   *
   * - Strict reviewer action.
   * - The typed plan name must be exactly the name Azure DevOps reports now.
   * - Azure DevOps is read again; if anything shown in the preview changed, nothing is recorded (409 `changed`).
   * - A locked run (Azure DevOps already written) refuses a different destination.
   * - The selection is recorded as a new write-once revision with an audit entry. Selecting what is already
   *   selected records nothing.
   * Writes nothing to Azure DevOps.
   */
  async select(storyId: number, runId: string, input: { actor: string; planId: number; suiteId: number; expectedPreviewSha256: string; typedPlanName: string; expectedRevision: number }): Promise<{ selection: AdoTargetSelection; changed: boolean }> {
    this.assertRun(storyId, runId);
    if (!this.deps.authorize) throw new AdoTargetError('invalid-state', 'No reviewer rule is available to authorize the selection.');
    this.deps.authorize(input.actor, 'select the Azure DevOps publishing destination', { strict: true });
    if (!HASH.test(input.expectedPreviewSha256)) throw new AdoTargetError('invalid-input', 'The preview hash is not valid.');
    if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0) throw new AdoTargetError('invalid-input', 'The expected revision must be 0 or a positive integer.');

    this.read(storyId, runId); // a damaged record is refused before anything else is read
    const { content } = await this.inspect(input.planId, input.suiteId);
    if (input.typedPlanName.trim() !== content.planName.trim()) {
      throw new AdoTargetError('confirmation', 'The typed plan name does not match the plan name that Azure DevOps reports. Nothing was recorded.');
    }
    if (previewHash(content) !== input.expectedPreviewSha256) {
      throw new AdoTargetError('changed', 'The plan or suite changed in Azure DevOps since the preview. Nothing was recorded; preview it again.');
    }
    const verifiedAt = this.now().toISOString();
    return withLock(this.dir(storyId, runId), () => {
      const current = this.read(storyId, runId);
      const actual = current?.revision ?? 0;
      if (actual !== input.expectedRevision) throw new StaleRevisionError(`The destination changed since you loaded it (expected revision ${input.expectedRevision}, current ${actual}).`, input.expectedRevision, actual);
      const contentSha256 = hashOf(content);
      if (current && current.contentSha256 === contentSha256) return { selection: current, changed: false };
      const lock = this.lockState(storyId, runId);
      if (lock.locked) {
        if (current) throw new AdoTargetError('locked', `The destination of run ${runId} cannot change: ${lock.reason} A different destination needs a new run.`);
        // A run that was published before it had a selection (a historical run) may only select the plan its own
        // registry entries record, so a record never ends up naming a plan the run was not published to.
        const plans = new Set(this.registry.read(storyId).entries.filter((e) => e.generationRunId === runId).map((e) => e.planId));
        if (plans.size !== 1 || !plans.has(content.planId)) {
          throw new AdoTargetError('locked', `Run ${runId} has already written to Azure DevOps (${lock.reason}) and no recorded plan matches plan ${content.planId}; its destination cannot be selected. A different destination needs a new run.`);
        }
      }
      const revision = actual + 1;
      const record: AdoTargetRevision = AdoTargetRevision.parse({
        schemaVersion: ADO_TARGET_SCHEMA_VERSION, project: this.project.id, storyId, runId, revision, content, contentSha256,
        selectedBy: input.actor, selectedAt: verifiedAt, verifiedAt, supersedes: current ? { revision: current.revision, contentSha256: current.contentSha256 } : null,
      });
      // Write-once revision first, then the audit entry, then the pointer. A crash in between leaves a record that reads
      // as damaged (never as a different valid destination), because the three must agree.
      let fileSha: string;
      try { fileSha = writeJsonExclusive(this.revisionFile(storyId, runId, revision), record); } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new AdoTargetError('invalid-state', `Revision ${revision} of the destination record already exists but is not current; the record is damaged and is not overwritten.`);
        throw error;
      }
      appendAudit(this.file(storyId, runId, 'audit.jsonl'), {
        at: verifiedAt, actor: input.actor, action: current ? 'ado-target.change' : 'ado-target.select', workspaceRevision: revision,
        details: { revision, contentSha256, planId: content.planId, suiteId: content.suiteId, project: content.project, supersedes: current?.revision ?? null },
      });
      writeJsonAtomic(this.file(storyId, runId, 'current.json'), AdoTargetPointer.parse({
        schemaVersion: ADO_TARGET_SCHEMA_VERSION, project: this.project.id, storyId, runId, revision, contentSha256, revisionFileSha256: fileSha,
      }));
      return { selection: this.require(storyId, runId), changed: true };
    });
  }

  /**
   * Read-only re-check against Azure DevOps before a write: the recorded plan must still have the recorded name,
   * and the suite must still be a static suite of that plan at the recorded path.
   */
  async verifyLive(storyId: number, runId: string): Promise<AdoTargetSelection> {
    const s = this.require(storyId, runId);
    const { content } = await this.inspect(s.content.planId, s.content.suiteId);
    const changed: string[] = [];
    if (content.planName !== s.content.planName) changed.push('the plan name');
    if (content.suitePath !== s.content.suitePath) changed.push('the suite path');
    if (lc(content.organization) !== lc(s.content.organization) || lc(content.project) !== lc(s.content.project)) changed.push('the project');
    if (changed.length) throw new AdoTargetError('drift', `${changed.join(' and ')} changed in Azure DevOps since the destination was selected. Nothing was written; select the destination again.`);
    return s;
  }
}
