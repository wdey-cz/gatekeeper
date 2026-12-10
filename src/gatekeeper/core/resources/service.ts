import path from 'node:path';
import type { GatekeeperConfig } from '../config';
import { appendAudit, assertStoryId, hashOf, readAudit, StaleRevisionError, StoreError, within, withLock, writeJsonAtomic, writeJsonExclusive, type AuditEntry } from '../publish/store';
import { ReadOnlyTree } from '../../compatibility/fsread';
import { checkRecordProject, ProjectBindingError, readKnowledge, type KnowledgeResource, type ProjectContext } from '../../projects/context';
import { textProblems } from './checks';
import { renderSuiteText, suiteContentKey, suiteContentProblems, suiteIdentityProblem, suiteSnapshotSource } from './adoSuite';
import { documentContentKey, documentContentProblems, documentIdentityProblem, documentSnapshotSource, renderDocumentText } from './externalDocument';
import {
  canonicalStages, PLANNED_RESOURCE_TYPES, RESOURCE_ID, RESOURCE_LIMITS, RESOURCE_SCHEMA_VERSION, RESOURCE_STAGES, RESOURCE_TYPES, ResourceCollection, ResourceRevision,
  ResourceStage, ResourceType, Stages, SUITE_LIMITS, AdoSuiteContent, DOCUMENT_LIMITS, ExternalDocumentContent, type ResourceContent, type ResourceEntry, type ReviewBinding, type SnapshotEntry, type SnapshotExclusion,
} from './schema';

/**
 * Milestone R.8B-B1: the story-scoped supplementary resource store and its review lifecycle.
 *
 *   <artifactRoot>/<storyId>/resources/collection.json                 current state (atomic writes, expected revision)
 *   <artifactRoot>/<storyId>/resources/revisions/<id>.r<NNNN>.json     every revision, write-once
 *   <artifactRoot>/<storyId>/resources/audit.jsonl                     hash-chained audit log (no resource text)
 *
 * Reads never create anything. Mutations take the store's directory lock, check the expected collection
 * revision and append an audit entry. Review uses the existing reviewer allowlist through the caller's
 * `authorize` (WorkspaceService.authorize): accepting and rejecting are strict reviewer actions; adding,
 * editing, selecting and retiring follow the non-strict rule. Nothing is accepted automatically.
 */

export type ResourceErrorCode = 'not-found' | 'invalid-input' | 'invalid-state' | 'limit';
export class ResourceError extends StoreError {
  constructor(readonly code: ResourceErrorCode, message: string) { super(message); this.name = 'ResourceError'; }
}

type Authorize = (actor: string, what: string, opts?: { strict?: boolean }) => void;
export interface ResourceServiceDeps { authorize?: Authorize; now?: () => Date }
interface Ctx { actor: string; expectedRevision: number }
/**
 * `suite` is the retrieved content of an existing ADO test suite (R.8B-B2). It is never taken from a request
 * body: the trusted route obtains it from SuiteProvider (read-only, matched against the reviewed preview).
 * On edit it may be omitted to change only the title or stages of a suite resource.
 * `document` (R.8B-B3) is likewise never taken from a request body: the trusted route reads the uploaded file or
 * the Wiki page and matches it against the reviewed preview.
 */
export interface DraftInput { title: string; stages: string[]; text?: string; knowledgePath?: string; suite?: AdoSuiteContent; document?: ExternalDocumentContent }

const pad4 = (n: number): string => String(n).padStart(4, '0');
const contentHash = (title: string, content: ResourceContent): string => hashOf({ title, content });

/** Stages in which a registered knowledge file is already part of the built-in prompt context. */
export function builtInStages(project: ProjectContext, knowledgePath: string): ResourceStage[] {
  const out: ResourceStage[] = [];
  if (project.knowledge.analysis.some((k) => k.path === knowledgePath)) out.push('analysis', 'generation', 'review');
  if (project.knowledge.execution[0]?.path === knowledgePath) out.push('execution-planning');
  return canonicalStages(out);
}

/** The built-in project knowledge per stage (backend metadata; names come from the profile, never from code). */
export function builtInKnowledge(project: ProjectContext): Array<{ path: string; bytes: number; sha256: string; stages: ResourceStage[] }> {
  const all = [...project.knowledge.analysis, ...project.knowledge.execution];
  const seen = new Set<string>();
  return all.filter((k) => (seen.has(k.path) ? false : (seen.add(k.path), true)))
    .map((k) => ({ path: k.path, bytes: k.bytes, sha256: k.sha256, stages: builtInStages(project, k.path) }))
    .filter((k) => k.stages.length > 0);
}

const registered = (project: ProjectContext): KnowledgeResource[] => {
  const seen = new Set<string>();
  return [...project.knowledge.analysis, ...project.knowledge.execution].filter((k) => (seen.has(k.path) ? false : (seen.add(k.path), true)));
};

/** The content checks (moved to checks.ts in R.8B-B2; re-exported for existing callers). */
export { textProblems };

export class ResourceService {
  private readonly now: () => Date;
  constructor(private readonly config: GatekeeperConfig, private readonly deps: ResourceServiceDeps = {}) { this.now = deps.now ?? (() => new Date()); }

  private get project(): ProjectContext { return this.config.project; }
  dir(storyId: number): string { assertStoryId(storyId); return within(this.config.artifactRoot, String(storyId), 'resources'); }
  private file(storyId: number, ...parts: string[]): string { return within(this.dir(storyId), ...parts); }
  private revisionFile(storyId: number, resourceId: string, revision: number): string {
    if (!RESOURCE_ID.test(resourceId)) throw new ResourceError('invalid-input', `Invalid resource ID: ${resourceId}`);
    return this.file(storyId, 'revisions', `${resourceId}.r${pad4(revision)}.json`);
  }
  private tree(): ReadOnlyTree { return new ReadOnlyTree(this.config.artifactRoot); }

  // ---------------------------------------------------------------- reading (never creates anything)

  /** The story's collection, or null when it has none. A damaged or foreign collection is refused. */
  read(storyId: number): ResourceCollection | null {
    const dir = this.dir(storyId);
    const tree = this.tree();
    const kind = tree.kind(dir);
    if (kind === 'missing') return null;
    if (kind !== 'dir') throw new ResourceError('invalid-state', `The resource folder of story ${storyId} is not a folder (links are not followed).`);
    const r = tree.json(this.file(storyId, 'collection.json'));
    if (r.state === 'missing') return null;
    if (r.state !== 'ok') throw new ResourceError('invalid-state', `The resource collection of story ${storyId} cannot be read (${r.state}).`);
    const parsed = ResourceCollection.safeParse(r.value);
    if (!parsed.success) throw new ResourceError('invalid-state', `The resource collection of story ${storyId} does not match resource schema ${RESOURCE_SCHEMA_VERSION}.`);
    try { checkRecordProject(this.project, parsed.data.project, `Resource collection of story ${storyId}`); } catch (error) { if (error instanceof ProjectBindingError) throw new ResourceError('invalid-state', error.message); throw error; }
    if (parsed.data.storyId !== storyId) throw new ResourceError('invalid-state', `The resource collection in story ${storyId}'s folder names story ${parsed.data.storyId}.`);
    return parsed.data;
  }

  /** Reads and verifies one revision file against its entry. Returns the revision or the problem. */
  revision(storyId: number, entry: Pick<ResourceEntry, 'resourceId' | 'type' | 'title' | 'stages' | 'contentSha256'>, revision: number): { revision: ResourceRevision | null; problem: string | null } {
    const r = this.tree().json(this.revisionFile(storyId, entry.resourceId, revision));
    if (r.state !== 'ok') return { revision: null, problem: `revision ${revision} file is ${r.state === 'missing' ? 'missing' : r.state === 'link' ? 'a link (not followed)' : 'unreadable'}` };
    const p = ResourceRevision.safeParse(r.value);
    if (!p.success) return { revision: null, problem: `revision ${revision} does not match the resource schema` };
    const v = p.data;
    if (v.project !== this.project.id || v.storyId !== storyId || v.resourceId !== entry.resourceId || v.revision !== revision) return { revision: null, problem: `revision ${revision} names a different project, story, resource or revision` };
    if (contentHash(v.title, v.content) !== v.contentSha256) return { revision: null, problem: `revision ${revision} content does not match its hash` };
    if (v.content.type !== entry.type || v.contentSha256 !== entry.contentSha256 || v.title !== entry.title || hashOf(v.stages) !== hashOf(entry.stages)) return { revision: null, problem: `revision ${revision} does not match the collection entry` };
    return { revision: v, problem: null };
  }

  /** The recorded suite of a suite resource's current revision (null: not a suite resource). */
  suiteSource(storyId: number, resourceId: string): AdoSuiteContent['source'] | null {
    const c = this.read(storyId);
    const e = c?.resources.find((x) => x.resourceId === resourceId);
    if (!c || !e) throw new ResourceError('not-found', `Resource ${resourceId} does not exist for story ${storyId}.`);
    if (e.type !== 'ado-suite') return null;
    const r = this.revision(storyId, e, e.currentRevision);
    if (!r.revision || r.revision.content.type !== 'ado-suite') throw new ResourceError('invalid-state', `${resourceId} cannot be refreshed: ${r.problem ?? 'its current revision is not a suite resource'}.`);
    return r.revision.content.source;
  }

  /** The recorded source of an external document resource's current revision (null: not a document resource). */
  documentSource(storyId: number, resourceId: string): ExternalDocumentContent['source'] | null {
    const c = this.read(storyId);
    const e = c?.resources.find((x) => x.resourceId === resourceId);
    if (!c || !e) throw new ResourceError('not-found', `Resource ${resourceId} does not exist for story ${storyId}.`);
    if (e.type !== 'external-document') return null;
    const r = this.revision(storyId, e, e.currentRevision);
    if (!r.revision || r.revision.content.type !== 'external-document') throw new ResourceError('invalid-state', `${resourceId} cannot be refreshed: ${r.problem ?? 'its current revision is not a document resource'}.`);
    return r.revision.content.source;
  }

  audit(storyId: number): { entries: AuditEntry[]; chainValid: boolean } {
    const f = this.file(storyId, 'audit.jsonl');
    return this.tree().kind(f) === 'file' ? readAudit(f) : { entries: [], chainValid: true };
  }

  /** Display shape for the Workspace: every resource with its current content, review and effectiveness. */
  view(storyId: number) {
    const c = this.read(storyId);
    const knowledge = registered(this.project);
    const resources = (c?.resources ?? []).map((e) => {
      const rev = this.revision(storyId, e, e.currentRevision);
      const why = this.notEffective(storyId, e, rev.revision, rev.problem);
      const content = rev.revision?.content ?? null;
      return {
        ...e,
        content: this.contentView(content),
        integrity: rev.problem,
        basedOnRevision: rev.revision?.basedOnRevision ?? null,
        effective: why === null,
        notEffectiveReason: why,
        selfReviewed: e.review ? e.review.by.toLowerCase() === e.createdBy.toLowerCase() || e.review.by.toLowerCase() === e.updatedBy.toLowerCase() : false,
      };
    });
    const totals = Object.fromEntries(RESOURCE_STAGES.map((s) => {
      const list = resources.filter((r) => r.effective && r.stages.includes(s));
      return [s, { selected: list.length, chars: list.reduce((n, r) => n + this.charsOf(r.content), 0) }];
    }));
    return {
      storyId, project: this.project.id, revision: c?.revision ?? 0, updatedAt: c?.updatedAt ?? null,
      resources, stageTotals: totals,
      types: [...RESOURCE_TYPES], plannedTypes: PLANNED_RESOURCE_TYPES.map((t) => ({ ...t })), stages: [...RESOURCE_STAGES], limits: { ...RESOURCE_LIMITS }, suiteLimits: { maxDescribedCases: SUITE_LIMITS.maxDescribedCases, maxCasesPerResource: SUITE_LIMITS.maxCasesPerResource, maxCaseChars: SUITE_LIMITS.maxCaseChars, maxResourceChars: SUITE_LIMITS.maxResourceChars },
      documentLimits: { maxUploadBytes: DOCUMENT_LIMITS.maxUploadBytes, maxResourceChars: DOCUMENT_LIMITS.maxResourceChars, maxPdfPages: DOCUMENT_LIMITS.maxPdfPages, maxCells: DOCUMENT_LIMITS.maxCells },
      builtInKnowledge: builtInKnowledge(this.project),
      availableKnowledge: knowledge.map((k) => ({ path: k.path, bytes: k.bytes, sha256: k.sha256, builtInStages: builtInStages(this.project, k.path) })),
      allowTicketValues: this.config.generation.allowTicketValues,
    };
  }

  /** Display shape of a revision's content. A suite resource shows its recorded source and the exact rendered text. */
  private contentView(content: ResourceContent | null) {
    if (!content) return null;
    if (content.type === 'manual-instruction') return { type: content.type, text: content.text };
    if (content.type === 'project-knowledge') return { type: content.type, path: content.path, sha256: content.sha256, bytes: content.bytes };
    if (content.type === 'external-document') {
      const text = renderDocumentText(content);
      return { type: content.type, document: content.document, documentSource: content.source, notes: content.notes, text, chars: text.length };
    }
    const text = renderSuiteText(content);
    return {
      type: content.type, source: content.source, retrievedAt: content.retrievedAt, text, chars: text.length,
      cases: content.cases.map((c) => ({ testCaseId: c.testCaseId, revision: c.revision, title: c.title, state: c.state, steps: c.steps.length, notes: c.notes })),
    };
  }

  private charsOf(content: { type: string; text?: string; bytes?: number; chars?: number } | null): number {
    if (!content) return 0;
    if (content.type === 'ado-suite' || content.type === 'external-document') return content.chars ?? 0;
    return content.type === 'manual-instruction' ? (content.text ?? '').length : content.bytes ?? 0;
  }

  /** Why a resource is not used by new runs (null = it is). */
  private notEffective(storyId: number, e: ResourceEntry, rev: ResourceRevision | null, problem: string | null): string | null {
    if (problem) return `Integrity problem: ${problem}.`;
    if (e.status === 'retired') return 'Retired.';
    if (e.status === 'draft') return 'Draft: awaiting review by an authorized reviewer.';
    if (e.status === 'rejected') return 'Rejected.';
    if (!e.selected) return 'Accepted but not selected.';
    const b = e.review?.decision === 'accepted' ? e.review.binding : null;
    if (!b || !this.bindingMatches(b, storyId, e)) return 'The acceptance does not match the current revision; it needs a new review.';
    if (rev?.content.type === 'project-knowledge') {
      const k = registered(this.project).find((x) => x.path === (rev.content as { path: string }).path);
      if (!k) return 'The knowledge file is no longer registered in the project profile.';
      if (k.sha256 !== rev.content.sha256) return 'The knowledge file changed since it was accepted; edit the resource to pin the current file and review it again.';
      const dup = builtInStages(this.project, k.path).filter((s) => e.stages.includes(s));
      if (dup.length) return `The knowledge file is already built in for ${dup.join(', ')}.`;
    }
    if (rev?.content.type === 'ado-suite') {
      const why = suiteIdentityProblem(rev.content.source, this.config.target);
      if (why) return why;
    }
    if (rev?.content.type === 'external-document') {
      const why = documentIdentityProblem(rev.content.source, this.config.target);
      if (why) return why;
    }
    return null;
  }

  private bindingMatches(b: ReviewBinding, storyId: number, e: ResourceEntry): boolean {
    return b.project === this.project.id && b.storyId === storyId && b.resourceId === e.resourceId && b.revision === e.currentRevision && b.contentSha256 === e.contentSha256 && hashOf(b.stages) === hashOf(e.stages);
  }

  // ---------------------------------------------------------------- validation

  private validateDraft(storyId: number, type: ResourceType, d: DraftInput): { title: string; stages: ResourceStage[]; content: ResourceContent } {
    const title = d.title.trim();
    if (!title) throw new ResourceError('invalid-input', 'A resource needs a title.');
    if (title.length > RESOURCE_LIMITS.maxTitleChars) throw new ResourceError('invalid-input', `The title has ${title.length} characters; at most ${RESOURCE_LIMITS.maxTitleChars} are allowed.`);
    if (/[\u0000-\u001f\u007f]/.test(title)) throw new ResourceError('invalid-input', 'The title must be a single line of text.');
    const stages = Stages.safeParse(canonicalStages(d.stages));
    if (d.stages.some((s) => !(RESOURCE_STAGES as readonly string[]).includes(s)) || !stages.success) {
      throw new ResourceError('invalid-input', `Choose the stages the resource applies to (${RESOURCE_STAGES.join(', ')}); generation and independent review share one evidence set, so select both or neither.`);
    }
    const allow = this.config.generation.allowTicketValues;
    const titleProblems = textProblems(title, storyId, allow);
    if (titleProblems.length) throw new ResourceError('invalid-input', `The title contains ${titleProblems.join(', ')}. Resources must not contain credentials or personal data.`);
    let content: ResourceContent;
    if (type !== 'external-document' && d.document !== undefined) throw new ResourceError('invalid-input', 'Only an external document resource has document content.');
    if (type === 'external-document') {
      if (d.text !== undefined || d.knowledgePath !== undefined || d.suite !== undefined) throw new ResourceError('invalid-input', 'An external document resource holds one imported document; it has no text, knowledge file or suite.');
      const parsed = ExternalDocumentContent.safeParse(d.document);
      if (!parsed.success) throw new ResourceError('invalid-input', 'An external document resource needs one completely read document.');
      const doc = parsed.data;
      const identity = documentIdentityProblem(doc.source, this.config.target);
      if (identity) throw new ResourceError('invalid-input', identity);
      const data = documentContentProblems(doc, storyId, allow);
      if (data.length) throw new ResourceError('invalid-input', `The document contains ${data.join(', ')}. Resources must not contain credentials or personal data; this check is heuristic and is not a guarantee.`);
      const chars = renderDocumentText(doc).length;
      if (chars > DOCUMENT_LIMITS.maxResourceChars) throw new ResourceError('limit', `The document resource renders to ${chars} characters; at most ${DOCUMENT_LIMITS.maxResourceChars} are allowed. Nothing was truncated.`);
      content = doc;
    } else if (type === 'ado-suite') {
      if (d.text !== undefined || d.knowledgePath !== undefined) throw new ResourceError('invalid-input', 'A suite resource holds retrieved test cases; it has no text or knowledge file.');
      const parsed = AdoSuiteContent.safeParse(d.suite);
      if (!parsed.success) throw new ResourceError('invalid-input', 'A suite resource needs complete retrieved test cases of an existing static suite.');
      const s = parsed.data;
      const identity = suiteIdentityProblem(s.source, this.config.target);
      if (identity) throw new ResourceError('invalid-input', identity);
      const data = suiteContentProblems(s, storyId, allow);
      if (data.length) throw new ResourceError('invalid-input', `${data.map((p) => p.message).join(' ')} Resources must not contain credentials or personal data; this check is heuristic and is not a guarantee.`);
      const chars = renderSuiteText(s).length;
      if (chars > SUITE_LIMITS.maxResourceChars) throw new ResourceError('limit', `The suite resource renders to ${chars} characters; at most ${SUITE_LIMITS.maxResourceChars} are allowed. Nothing was truncated.`);
      content = s;
    } else if (type === 'manual-instruction') {
      if (d.knowledgePath !== undefined) throw new ResourceError('invalid-input', 'A manual instruction has text, not a knowledge file.');
      const text = (d.text ?? '').replace(/\r\n/g, '\n').trim();
      if (!text) throw new ResourceError('invalid-input', 'A manual instruction needs text.');
      if (text.length > RESOURCE_LIMITS.maxInstructionChars) throw new ResourceError('limit', `The instruction has ${text.length} characters; at most ${RESOURCE_LIMITS.maxInstructionChars} are allowed. Nothing was truncated.`);
      const problems = textProblems(text, storyId, allow);
      if (problems.length) throw new ResourceError('invalid-input', `The instruction contains ${problems.join(', ')}. Resources must not contain credentials or personal data; this check is heuristic and is not a guarantee.`);
      content = { type, text };
    } else {
      if (d.text !== undefined) throw new ResourceError('invalid-input', 'A project knowledge reference names a registered knowledge file; it has no text.');
      const p = d.knowledgePath ?? '';
      const k = registered(this.project).find((x) => x.path === p);
      if (!k) throw new ResourceError('invalid-input', 'Only knowledge files registered in the project profile can be referenced (no other paths are accepted).');
      const dup = builtInStages(this.project, k.path).filter((s) => stages.data.includes(s));
      if (dup.length) throw new ResourceError('invalid-input', `${k.path} is already built in for ${dup.join(', ')}; choose only stages where it is not.`);
      content = { type, path: k.path, sha256: k.sha256, bytes: k.bytes };
    }
    return { title, stages: stages.data, content };
  }

  /** Per-stage limits over the resources that would be effective (used before select and accept). */
  private checkStageLimits(storyId: number, c: ResourceCollection, candidate: ResourceEntry, candidateChars: number): void {
    for (const s of candidate.stages) {
      let count = 1;
      let chars = candidateChars;
      for (const e of c.resources) {
        if (e.resourceId === candidate.resourceId || !e.selected || e.status !== 'accepted' || !e.stages.includes(s)) continue;
        const rev = this.revision(storyId, e, e.currentRevision).revision;
        count += 1;
        chars += rev ? this.textLength(rev.content) : 0;
      }
      if (count > RESOURCE_LIMITS.maxSelectedPerStage) throw new ResourceError('limit', `Stage ${s} would receive ${count} resources; at most ${RESOURCE_LIMITS.maxSelectedPerStage} can be selected per stage.`);
      if (chars > RESOURCE_LIMITS.maxStageChars) throw new ResourceError('limit', `Stage ${s} would receive ${chars} characters of resources; at most ${RESOURCE_LIMITS.maxStageChars} are allowed. Nothing is truncated: deselect a resource first.`);
    }
  }

  private textLength(content: ResourceContent): number {
    if (content.type === 'manual-instruction') return content.text.length;
    if (content.type === 'ado-suite') return renderSuiteText(content).length;
    if (content.type === 'external-document') return renderDocumentText(content).length;
    const k = registered(this.project).find((x) => x.path === content.path);
    return k ? readKnowledge(k).length : content.bytes;
  }

  // ---------------------------------------------------------------- mutations

  private authorize(actor: string, what: string, strict = false): void {
    if (!this.deps.authorize) throw new ResourceError('invalid-state', 'This resource service is read-only.');
    this.deps.authorize(actor, what, { strict });
  }

  private async mutate<T>(storyId: number, ctx: Ctx, action: string, fn: (c: ResourceCollection, at: string) => { result: T; details: Record<string, unknown> }): Promise<T> {
    return withLock(this.dir(storyId), () => {
      const at = this.now().toISOString();
      const current = this.read(storyId);
      const actual = current?.revision ?? 0;
      if (actual !== ctx.expectedRevision) throw new StaleRevisionError(`The resources changed since you loaded them (expected revision ${ctx.expectedRevision}, current ${actual}).`, ctx.expectedRevision, actual);
      const c: ResourceCollection = current ?? { schemaVersion: RESOURCE_SCHEMA_VERSION, project: this.project.id, storyId, revision: 0, createdAt: at, updatedAt: at, nextNumber: 1, resources: [] };
      const { result, details } = fn(c, at);
      c.revision = actual + 1;
      c.updatedAt = at;
      writeJsonAtomic(this.file(storyId, 'collection.json'), ResourceCollection.parse(c));
      appendAudit(this.file(storyId, 'audit.jsonl'), { at, actor: ctx.actor, action, workspaceRevision: c.revision, details });
      return result;
    });
  }

  private entry(c: ResourceCollection, resourceId: string): ResourceEntry {
    const e = c.resources.find((x) => x.resourceId === resourceId);
    if (!e) throw new ResourceError('not-found', `Resource ${resourceId} does not exist for story ${c.storyId}.`);
    return e;
  }

  private writeRevision(storyId: number, e: ResourceEntry, v: { title: string; stages: ResourceStage[]; content: ResourceContent }, actor: string, at: string, basedOn: number | null): ResourceRevision {
    const rev: ResourceRevision = ResourceRevision.parse({
      schemaVersion: RESOURCE_SCHEMA_VERSION, project: this.project.id, storyId, resourceId: e.resourceId, revision: e.currentRevision,
      title: v.title, stages: v.stages, content: v.content, contentSha256: contentHash(v.title, v.content), createdBy: actor, createdAt: at, basedOnRevision: basedOn,
    });
    const file = this.revisionFile(storyId, e.resourceId, rev.revision);
    try { writeJsonExclusive(file, rev); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      // An orphan from an interrupted write (the revision file was written, the collection was not). No
      // collection state ever referenced it, and the lock is held, so it is replaced; the inspector reports orphans.
      writeJsonAtomic(file, rev);
    }
    return rev;
  }

  async add(storyId: number, ctx: Ctx & { type: string } & DraftInput): Promise<ResourceEntry> {
    this.authorize(ctx.actor, 'add a supplementary resource');
    const type = ResourceType.safeParse(ctx.type);
    if (!type.success) throw new ResourceError('invalid-input', `Resource type "${ctx.type}" is not available; available: ${RESOURCE_TYPES.join(', ')}.`);
    const v = this.validateDraft(storyId, type.data, ctx);
    return this.mutate(storyId, ctx, 'resource-added', (c, at) => {
      if (c.resources.filter((e) => e.status !== 'retired').length >= RESOURCE_LIMITS.maxResources) throw new ResourceError('limit', `Story ${storyId} already has ${RESOURCE_LIMITS.maxResources} resources that are not retired.`);
      const e: ResourceEntry = {
        resourceId: `SR-${pad4(c.nextNumber)}`, type: type.data, currentRevision: 1, title: v.title, stages: v.stages, contentSha256: contentHash(v.title, v.content),
        status: 'draft', selected: false, review: null, retired: null, createdBy: ctx.actor, createdAt: at, updatedBy: ctx.actor, updatedAt: at,
      };
      this.writeRevision(storyId, e, v, ctx.actor, at, null);
      c.nextNumber += 1;
      c.resources.push(e);
      return { result: e, details: { resourceId: e.resourceId, revision: 1, type: e.type, stages: e.stages, contentSha256: e.contentSha256 } };
    });
  }

  /** A new revision; it is a draft again and needs a new review (a previous acceptance no longer applies). */
  async edit(storyId: number, ctx: Ctx & { resourceId: string; expectedResourceRevision: number } & DraftInput): Promise<ResourceEntry> {
    this.authorize(ctx.actor, 'edit a supplementary resource');
    return this.mutate(storyId, ctx, 'resource-edited', (c, at) => {
      const e = this.entry(c, ctx.resourceId);
      if (e.currentRevision !== ctx.expectedResourceRevision) throw new StaleRevisionError(`${e.resourceId} changed since you loaded it (expected revision ${ctx.expectedResourceRevision}, current ${e.currentRevision}).`, ctx.expectedResourceRevision, e.currentRevision);
      if (e.status === 'retired') throw new ResourceError('invalid-state', `${e.resourceId} is retired; add a new resource instead.`);
      let input: DraftInput = ctx;
      let current: ResourceContent | null = null;
      if (e.type === 'ado-suite') {
        // A suite resource keeps its suite. Without new retrieved content, only the title or stages change.
        const r = this.revision(storyId, e, e.currentRevision);
        if (!r.revision || r.revision.content.type !== 'ado-suite') throw new ResourceError('invalid-state', `${e.resourceId} cannot be edited: ${r.problem ?? 'its current revision is not a suite resource'}.`);
        current = r.revision.content;
        const was = r.revision.content.source;
        if (ctx.suite && (ctx.suite.source.suiteId !== was.suiteId || ctx.suite.source.planId !== was.planId)) throw new ResourceError('invalid-input', `${e.resourceId} belongs to suite ${was.suiteId}; add a new resource for another suite.`);
        input = { title: ctx.title, stages: ctx.stages, suite: ctx.suite ?? r.revision.content };
      }
      if (e.type === 'external-document') {
        // A Wiki resource keeps its page; an upload may be replaced by another file. Without new content,
        // only the title or stages change.
        const r = this.revision(storyId, e, e.currentRevision);
        if (!r.revision || r.revision.content.type !== 'external-document') throw new ResourceError('invalid-state', `${e.resourceId} cannot be edited: ${r.problem ?? 'its current revision is not a document resource'}.`);
        current = r.revision.content;
        const was = r.revision.content.source;
        const next = ctx.document?.source;
        if (next && (next.kind !== was.kind || (next.kind === 'ado-wiki' && was.kind === 'ado-wiki' && (next.wikiId !== was.wikiId || next.pageId !== was.pageId)))) {
          throw new ResourceError('invalid-input', `${e.resourceId} belongs to ${was.kind === 'upload' ? 'an uploaded file' : `Wiki page ${was.pageId}`}; add a new resource for another source.`);
        }
        input = { title: ctx.title, stages: ctx.stages, document: ctx.document ?? r.revision.content };
      } else if (ctx.document !== undefined) throw new ResourceError('invalid-input', 'Only an external document resource has document content.');
      const v = this.validateDraft(storyId, e.type, input);
      const hash = contentHash(v.title, v.content);
      const unchanged = hash === e.contentSha256 || (current !== null && v.title === e.title && (
        (v.content.type === 'ado-suite' && current.type === 'ado-suite' && suiteContentKey(v.content) === suiteContentKey(current))
        || (v.content.type === 'external-document' && current.type === 'external-document' && documentContentKey(v.content) === documentContentKey(current))));
      if (unchanged && hashOf(v.stages) === hashOf(e.stages)) {
        // The B2 wording for suites is kept unchanged; documents name their recorded import or retrieval time.
        const when = current?.type === 'ado-suite' ? current.retrievedAt
          : current?.type === 'external-document' ? (current.source.kind === 'upload' ? current.source.importedAt : current.source.retrievedAt) : '';
        throw new ResourceError('invalid-input', current ? `No change: the ${current.type === 'external-document' ? 'document' : 'retrieved content'} of ${e.resourceId} is identical to revision ${e.currentRevision} (${current.type === 'external-document' && current.source.kind === 'upload' ? 'imported' : 'retrieved'} ${when}); nothing was recorded.` : `No change: ${e.resourceId} is identical.`);
      }
      const previous = { revision: e.currentRevision, status: e.status };
      Object.assign(e, { currentRevision: e.currentRevision + 1, title: v.title, stages: v.stages, contentSha256: hash, status: 'draft', review: null, updatedBy: ctx.actor, updatedAt: at });
      this.writeRevision(storyId, e, v, ctx.actor, at, previous.revision);
      return { result: e, details: { resourceId: e.resourceId, revision: e.currentRevision, previousRevision: previous.revision, previousStatus: previous.status, stages: e.stages, contentSha256: hash } };
    });
  }

  async accept(storyId: number, ctx: Ctx & { resourceId: string; expectedResourceRevision: number; expectedContentSha256: string; note?: string }): Promise<ResourceEntry> {
    this.authorize(ctx.actor, 'accept a supplementary resource', true);
    const note = this.note(ctx.note);
    return this.mutate(storyId, ctx, 'resource-accepted', (c, at) => {
      const e = this.reviewable(storyId, c, ctx, ['draft']);
      if (e.contentSha256 !== ctx.expectedContentSha256) throw new StaleRevisionError(`${e.resourceId}'s content changed since you loaded it.`, ctx.expectedContentSha256, e.contentSha256);
      const rev = this.revision(storyId, e, e.currentRevision).revision!;
      // Accepting re-runs the content checks on the stored revision (rules may have changed since it was drafted).
      this.validateDraft(storyId, e.type, rev.content.type === 'manual-instruction' ? { title: rev.title, stages: rev.stages, text: rev.content.text }
        : rev.content.type === 'ado-suite' ? { title: rev.title, stages: rev.stages, suite: rev.content }
        : rev.content.type === 'external-document' ? { title: rev.title, stages: rev.stages, document: rev.content } : { title: rev.title, stages: rev.stages, knowledgePath: rev.content.path });
      if (rev.content.type === 'project-knowledge' && registered(this.project).find((k) => k.path === (rev.content as { path: string }).path)?.sha256 !== rev.content.sha256) {
        throw new ResourceError('invalid-state', `${e.resourceId} pins an earlier version of ${rev.content.path}; edit it to pin the current file before review.`);
      }
      if (e.selected) this.checkStageLimits(storyId, c, e, this.textLength(rev.content));
      const binding: ReviewBinding = { project: this.project.id, storyId, resourceId: e.resourceId, revision: e.currentRevision, contentSha256: e.contentSha256, stages: e.stages };
      Object.assign(e, { status: 'accepted', review: { decision: 'accepted', binding, by: ctx.actor, at, note }, updatedBy: ctx.actor, updatedAt: at });
      return { result: e, details: { resourceId: e.resourceId, revision: e.currentRevision, contentSha256: e.contentSha256, stages: e.stages, selfReviewed: e.createdBy.toLowerCase() === ctx.actor.toLowerCase() } };
    });
  }

  async reject(storyId: number, ctx: Ctx & { resourceId: string; expectedResourceRevision: number; reason: string }): Promise<ResourceEntry> {
    this.authorize(ctx.actor, 'reject a supplementary resource', true);
    const reason = this.reason(ctx.reason, 'rejecting a resource');
    return this.mutate(storyId, ctx, 'resource-rejected', (c, at) => {
      const e = this.reviewable(storyId, c, ctx, ['draft', 'accepted']);
      const binding: ReviewBinding = { project: this.project.id, storyId, resourceId: e.resourceId, revision: e.currentRevision, contentSha256: e.contentSha256, stages: e.stages };
      Object.assign(e, { status: 'rejected', selected: false, review: { decision: 'rejected', binding, by: ctx.actor, at, note: reason }, updatedBy: ctx.actor, updatedAt: at });
      return { result: e, details: { resourceId: e.resourceId, revision: e.currentRevision, reason } };
    });
  }

  private reviewable(storyId: number, c: ResourceCollection, ctx: { resourceId: string; expectedResourceRevision: number }, states: string[]): ResourceEntry {
    const e = this.entry(c, ctx.resourceId);
    if (e.currentRevision !== ctx.expectedResourceRevision) throw new StaleRevisionError(`${e.resourceId} changed since you loaded it (expected revision ${ctx.expectedResourceRevision}, current ${e.currentRevision}).`, ctx.expectedResourceRevision, e.currentRevision);
    if (!states.includes(e.status)) throw new ResourceError('invalid-state', `${e.resourceId} is ${e.status}; only ${states.join(' or ')} resources can be reviewed this way.`);
    const r = this.revision(storyId, e, e.currentRevision);
    if (r.problem) throw new ResourceError('invalid-state', `${e.resourceId} cannot be reviewed: ${r.problem}.`);
    return e;
  }

  async select(storyId: number, ctx: Ctx & { resourceId: string }): Promise<ResourceEntry> {
    this.authorize(ctx.actor, 'select a supplementary resource');
    return this.mutate(storyId, ctx, 'resource-selected', (c, at) => {
      const e = this.entry(c, ctx.resourceId);
      if (e.selected) throw new ResourceError('invalid-state', `${e.resourceId} is already selected.`);
      if (e.status !== 'accepted') throw new ResourceError('invalid-state', `${e.resourceId} is ${e.status}; only accepted resources can be selected.`);
      const r = this.revision(storyId, e, e.currentRevision);
      if (r.problem) throw new ResourceError('invalid-state', `${e.resourceId} cannot be selected: ${r.problem}.`);
      const why = this.notEffective(storyId, { ...e, selected: true }, r.revision, null);
      if (why) throw new ResourceError('invalid-state', `${e.resourceId} cannot be selected: ${why}`);
      this.checkStageLimits(storyId, c, e, this.textLength(r.revision!.content));
      Object.assign(e, { selected: true, updatedBy: ctx.actor, updatedAt: at });
      return { result: e, details: { resourceId: e.resourceId, revision: e.currentRevision } };
    });
  }

  async deselect(storyId: number, ctx: Ctx & { resourceId: string }): Promise<ResourceEntry> {
    this.authorize(ctx.actor, 'deselect a supplementary resource');
    return this.mutate(storyId, ctx, 'resource-deselected', (c, at) => {
      const e = this.entry(c, ctx.resourceId);
      if (!e.selected) throw new ResourceError('invalid-state', `${e.resourceId} is not selected.`);
      Object.assign(e, { selected: false, updatedBy: ctx.actor, updatedAt: at });
      return { result: e, details: { resourceId: e.resourceId, revision: e.currentRevision } };
    });
  }

  /** Terminal: the resource is kept (history and earlier snapshots stay valid) but never used again. */
  async retire(storyId: number, ctx: Ctx & { resourceId: string; reason: string }): Promise<ResourceEntry> {
    this.authorize(ctx.actor, 'retire a supplementary resource');
    const reason = this.reason(ctx.reason, 'retiring a resource');
    return this.mutate(storyId, ctx, 'resource-retired', (c, at) => {
      const e = this.entry(c, ctx.resourceId);
      if (e.status === 'retired') throw new ResourceError('invalid-state', `${e.resourceId} is already retired.`);
      Object.assign(e, { status: 'retired', selected: false, retired: { by: ctx.actor, at, reason }, updatedBy: ctx.actor, updatedAt: at });
      return { result: e, details: { resourceId: e.resourceId, revision: e.currentRevision, reason } };
    });
  }

  private note(note: string | undefined): string | null {
    const n = note?.trim() ?? '';
    if (n.length > RESOURCE_LIMITS.maxNoteChars) throw new ResourceError('invalid-input', `The note has ${n.length} characters; at most ${RESOURCE_LIMITS.maxNoteChars} are allowed.`);
    return n || null;
  }
  private reason(reason: string, what: string): string {
    const r = reason.trim();
    if (r.length < RESOURCE_LIMITS.minReasonChars) throw new ResourceError('invalid-input', `Give a reason of at least ${RESOURCE_LIMITS.minReasonChars} characters for ${what}.`);
    if (r.length > RESOURCE_LIMITS.maxNoteChars) throw new ResourceError('invalid-input', `The reason has ${r.length} characters; at most ${RESOURCE_LIMITS.maxNoteChars} are allowed.`);
    return r;
  }

  // ---------------------------------------------------------------- resolution for new runs and plans

  /**
   * The accepted, selected resources that apply to any of `stages`, as frozen snapshot entries with the
   * exact text a session will receive. Anything not effective is excluded with its reason; nothing is
   * truncated. Exceeding a stage limit refuses the run (an error), never drops content silently.
   */
  resolve(storyId: number, stages: readonly ResourceStage[]): { collectionRevision: number | null; entries: SnapshotEntry[]; excluded: SnapshotExclusion[] } {
    const c = this.read(storyId);
    if (!c) return { collectionRevision: null, entries: [], excluded: [] };
    const entries: SnapshotEntry[] = [];
    const excluded: SnapshotExclusion[] = [];
    const allow = this.config.generation.allowTicketValues;
    for (const e of [...c.resources].sort((a, b) => a.resourceId.localeCompare(b.resourceId))) {
      if (!e.selected || !e.stages.some((s) => stages.includes(s))) continue;
      // A selected resource that is not accepted (an edited revision awaiting review) is recorded as
      // excluded, so the run shows why it did not receive it. Its text never enters a prompt.
      if (e.status !== 'accepted') { excluded.push({ resourceId: e.resourceId, revision: e.currentRevision, reason: e.status === 'draft' ? 'Draft: revision awaiting review by an authorized reviewer.' : `Not accepted (${e.status}).` }); continue; }
      const r = this.revision(storyId, e, e.currentRevision);
      const why = this.notEffective(storyId, e, r.revision, r.problem);
      if (why || !r.revision || !e.review) { excluded.push({ resourceId: e.resourceId, revision: e.currentRevision, reason: why ?? 'not reviewed' }); continue; }
      const content = r.revision.content;
      let text: string;
      let source: SnapshotEntry['source'];
      if (content.type === 'manual-instruction') {
        const problems = textProblems(content.text, storyId, allow);
        if (problems.length) { excluded.push({ resourceId: e.resourceId, revision: e.currentRevision, reason: `The instruction now fails the content checks (${problems.join(', ')}).` }); continue; }
        text = content.text;
        source = { kind: 'manual-instruction', author: r.revision.createdBy };
      } else if (content.type === 'ado-suite') {
        // The frozen retrieved evidence, as accepted; never re-fetched. The content checks run again.
        const problems = suiteContentProblems(content, storyId, allow);
        if (problems.length) { excluded.push({ resourceId: e.resourceId, revision: e.currentRevision, reason: `The retrieved test cases now fail the content checks (${problems.map((p) => p.message).join(' ')}).` }); continue; }
        text = renderSuiteText(content);
        source = suiteSnapshotSource(content);
      } else if (content.type === 'external-document') {
        // The frozen imported document, as accepted; never read or retrieved again. The content checks run again.
        const problems = documentContentProblems(content, storyId, allow);
        if (problems.length) { excluded.push({ resourceId: e.resourceId, revision: e.currentRevision, reason: `The document now fails the content checks (${problems.join(', ')}).` }); continue; }
        text = renderDocumentText(content);
        source = documentSnapshotSource(content);
      } else {
        const k = registered(this.project).find((x) => x.path === content.path)!;
        text = readKnowledge(k);
        source = { kind: 'project-knowledge', path: k.path, sha256: k.sha256, bytes: k.bytes };
      }
      entries.push({
        resourceId: e.resourceId, revision: e.currentRevision, type: e.type, title: e.title, stages: e.stages, contentSha256: e.contentSha256, source,
        review: { by: e.review.by, at: e.review.at, binding: e.review.binding }, text, chars: text.length,
      });
    }
    for (const s of stages) {
      const list = entries.filter((x) => x.stages.includes(s));
      const chars = list.reduce((n, x) => n + x.chars, 0);
      if (list.length > RESOURCE_LIMITS.maxSelectedPerStage || chars > RESOURCE_LIMITS.maxStageChars) {
        throw new ResourceError('limit', `The selected resources for stage ${s} exceed the limits (${list.length} resources, ${chars} characters; at most ${RESOURCE_LIMITS.maxSelectedPerStage} and ${RESOURCE_LIMITS.maxStageChars}). Nothing was truncated; deselect resources and start again.`);
      }
    }
    return { collectionRevision: c.revision, entries, excluded };
  }
}

/** Relative location of a story's resource folder (display only). */
export const resourcesFolder = (storyId: number): string => path.posix.join(String(storyId), 'resources');
