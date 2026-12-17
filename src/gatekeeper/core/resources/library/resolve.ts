import type { GatekeeperConfig } from '../../config';
import { hashOf } from '../../publish/store';
import { renderSuiteText, suiteContentProblems, suiteSnapshotSource, type SuiteProvider } from '../adoSuite';
import { documentContentKey, documentContentProblems, documentIdentityProblem, documentSnapshotSource, renderDocumentText, type WikiProvider } from '../externalDocument';
import { CHUNKER_VERSION, chunkText, type ChunkSpan } from '../documents/chunker';
import { maxChunkCost, outlineChars } from '../documents/retrieve';
import { RUN_ONLY_NUMERIC_IDS_ALLOWED, RunOnlyResourceStore } from '../runonly/store';
import { canonicalStages, DOCUMENT_LIMITS, LARGE_CONTEXT_LIMITS, RESOURCE_LIMITS, type AdoSuiteContent, type ExternalDocumentContent, type ResourceStage, type SnapshotEntry, type SnapshotExclusion, type SnapshotScope } from '../schema';
import { ResourceError } from '../service';
import type { LibraryResolution } from '../snapshot';
import { previewLibraryDocument } from './documents';
import { lintInstruction } from './files';
import { validateKey, validateLinkUrl } from './links';
import type { LibraryContent } from './schema';
import type { ReferenceLibraryService } from './store';

/**
 * GateKeeper V2, Stage 3: resolves the project reference library and the staged run-only resources into the entries a run
 * freezes at its start.
 *
 * - Only entries that a person accepted, whose files still match the accepted revision, are used. Pending, rejected,
 *   changed-outside-Gatekeeper and unregistered content is excluded, with its reason recorded in the snapshot.
 * - Everything is checked again now: instruction and link rules, document reading and content checks, and, for suites,
 *   a fresh read-only retrieval whose hash must equal the accepted one (a changed suite is excluded, never used silently,
 *   and a suite that cannot be re-checked is excluded too).
 * - Links are listed as references and never fetched.
 * - Fixed limits refuse the run; nothing is truncated.
 * - Accepted run-only entries are read, never consumed: they stay available to every later run of the story, and each run
 *   freezes its own copy.
 *
 * This module only reads. It never writes to `project_knowledge/` and never contacts Azure DevOps except through the suite
 * provider's read-only retrieval.
 */

/** Per stage, library and run-only entries together. The character budget is the existing per-stage prompt budget. */
export const LIBRARY_RUN_LIMITS = { maxPerStage: 25, maxStageChars: RESOURCE_LIMITS.maxStageChars } as const;

/**
 * `runOnly`: `true` uses every accepted run-only resource of the story (Stage 3 behaviour); a list uses only the resources
 * a person selected for this run. A selected resource that is not usable is excluded with its reason; resources that were
 * not selected are not part of the run at all.
 */
export interface ResolveOptions { library: boolean; runOnly: boolean | readonly string[] }

export interface ResolveDeps {
  config: GatekeeperConfig;
  library: ReferenceLibraryService;
  runOnly: RunOnlyResourceStore;
  /** Read-only provider for re-checking suites; absent or failing means a suite cannot be re-checked and is excluded. */
  suiteProvider?: (planId: number) => Promise<SuiteProvider>;
  /** Read-only provider for re-checking Wiki pages; absent or failing means a page cannot be re-checked and is excluded. */
  wikiProvider?: () => WikiProvider;
  now?: () => Date;
}

interface Candidate {
  scope: SnapshotScope;
  id: string;
  revision: number;
  title: string;
  stages: ResourceStage[];
  contentSha256: string;
  submittedBy: string;
  reviewedBy: string;
  reviewedAt: string;
}

const RUN_ONLY_STAGES = canonicalStages(['analysis', 'generation', 'review']);
const RUN_ONLY_PLAN_STAGES = canonicalStages(['analysis', 'generation', 'review', 'execution-planning']);
const message = (error: unknown): string => (error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ').slice(0, 300);

export async function resolveReferenceResources(deps: ResolveDeps, storyId: number, stages: readonly ResourceStage[], opts: ResolveOptions): Promise<LibraryResolution> {
  const { config } = deps;
  const allow = config.generation.allowTicketValues;
  const entries: SnapshotEntry[] = [];
  const excluded: SnapshotExclusion[] = [];
  let collectionRevision: number | null = null;

  const exclude = (resourceId: string, revision: number, reason: string): void => { excluded.push({ resourceId, revision, reason }); };
  const make = (c: Candidate, type: SnapshotEntry['type'], source: SnapshotEntry['source'], text: string): SnapshotEntry => ({
    resourceId: c.id, revision: c.revision, type, title: c.title, stages: c.stages, contentSha256: c.contentSha256, source, scope: c.scope,
    review: { by: c.reviewedBy, at: c.reviewedAt, binding: { project: config.project.id, storyId, resourceId: c.id, revision: c.revision, contentSha256: c.contentSha256, stages: c.stages } },
    text, chars: text.length,
  });

  /** D3: the suite as Azure DevOps reports it now must hash to what was accepted. */
  const recheckSuite = async (c: Candidate, content: AdoSuiteContent, contentKey: string): Promise<string | null> => {
    if (!deps.suiteProvider) return 'The suite could not be re-checked against Azure DevOps (not available), so it is not used.';
    try {
      const s = content.source;
      const fresh = await (await deps.suiteProvider(s.planId)).retrieve(s.suiteId, content.cases.map((x) => x.testCaseId), { storyId: 0, allowTicketValues: allow });
      if (!fresh.storable || fresh.retrievalSha256 === null) return 'The suite can no longer be retrieved completely from Azure DevOps, so it is not used. Review it again.';
      if (fresh.retrievalSha256 !== contentKey) return 'The suite changed in Azure DevOps after it was accepted, so it is not used. Refresh it and accept the new content.';
      return null;
    } catch (error) {
      return `The suite could not be re-checked (${message(error)}), so it is not used.`;
    }
  };

  const suiteEntry = async (c: Candidate, content: AdoSuiteContent, contentKey: string): Promise<void> => {
    const problems = suiteContentProblems(content, 0, allow);
    if (problems.length) { exclude(c.id, c.revision, `The retrieved test cases now fail the content checks (${problems.map((p) => p.message).join(' ')}).`); return; }
    const why = await recheckSuite(c, content, contentKey);
    if (why) { exclude(c.id, c.revision, why); return; }
    entries.push(make(c, 'ado-suite', suiteSnapshotSource(content), renderSuiteText(content)));
  };
  /** A Wiki page as Azure DevOps reports it now must hash to what was accepted (the same rule as suites). */
  const recheckWiki = async (content: ExternalDocumentContent, contentKey: string): Promise<string | null> => {
    const s = content.source;
    if (s.kind !== 'ado-wiki') return 'The resource is not a Wiki page, so it is not used.';
    const identity = documentIdentityProblem(s, config.target);
    if (identity) return identity;
    if (documentContentKey(content) !== contentKey) return 'The stored Wiki page does not match its reviewed content, so it is not used.';
    if (!deps.wikiProvider) return 'The Wiki page could not be re-checked against Azure DevOps (not available), so it is not used.';
    try {
      const fresh = await deps.wikiProvider().retrieve({ wiki: s.wikiId, page: { id: s.pageId } }, { storyId: 0, allowTicketValues: RUN_ONLY_NUMERIC_IDS_ALLOWED, allowLarge: true });
      if (!fresh.storable || fresh.previewSha256 === null) return 'The Wiki page can no longer be retrieved completely or fails the content checks, so it is not used. Review it again.';
      if (fresh.previewSha256 !== contentKey) return 'The Wiki page changed in Azure DevOps after it was accepted, so it is not used. Refresh it and accept the new content.';
      return null;
    } catch (error) {
      return `The Wiki page could not be re-checked (${message(error)}), so it is not used.`;
    }
  };
  const wikiEntry = async (c: Candidate, content: ExternalDocumentContent, contentKey: string): Promise<void> => {
    const why = await recheckWiki(content, contentKey);
    if (why) { exclude(c.id, c.revision, why); return; }
    documentEntry(c, content, RUN_ONLY_NUMERIC_IDS_ALLOWED);
  };
  /** `allowIds`: story Wiki pages may contain numeric test identifiers (RUN_ONLY_NUMERIC_IDS_ALLOWED); other documents follow the setting. */
  const documentEntry = (c: Candidate, content: ExternalDocumentContent, allowIds = allow): void => {
    const problems = documentContentProblems(content, 0, allowIds);
    if (problems.length) { exclude(c.id, c.revision, `The document now fails the content checks (${problems.join(', ')}).`); return; }
    // Large-context mode gives documents whole up to its limit; otherwise up to the per-resource limit.
    const wholeChars = config.generation.largeContext ? LARGE_CONTEXT_LIMITS.wholeChars : DOCUMENT_LIMITS.maxResourceChars;
    if (renderDocumentText(content).length <= wholeChars) { entries.push(make(c, 'external-document', documentSnapshotSource(content), renderDocumentText(content))); return; }
    // A large document is kept whole in the snapshot and mapped into consecutive hashed chunks; sessions get an outline and relevant chunks.
    if (content.text.length > DOCUMENT_LIMITS.maxChunkedChars) { exclude(c.id, c.revision, `The document has ${content.text.length} characters; at most ${DOCUMENT_LIMITS.maxChunkedChars} are supported, so it is not used.`); return; }
    let chunks: ChunkSpan[];
    try { chunks = chunkText(content.text); } catch (error) { exclude(c.id, c.revision, `The document cannot be chunked (${message(error)}), so it is not used.`); return; }
    const text = renderDocumentText(content, true);
    entries.push({ ...make(c, 'external-document', documentSnapshotSource(content), text), chunked: { version: CHUNKER_VERSION, bodyStart: text.length - content.text.length, bodyChars: content.text.length, chunks } });
  };
  const linkEntry = (c: Candidate, key: string, url: string): void => {
    const k = validateKey(key);
    const u = validateLinkUrl(url);
    if (k || !u.ok) { exclude(c.id, c.revision, `The link no longer passes the link rules (${k ?? (u.ok ? '' : u.reason)}).`); return; }
    entries.push(make(c, 'reference-link', { kind: 'reference-link', key, url: u.url }, `Reference link "${key}": ${u.url}. Listed as a reference only; it was not read or fetched.`));
  };
  const instructionEntry = (c: Candidate, body: string, allowIds = allow): void => {
    const lint = lintInstruction(body, allowIds);
    if (lint.errors.length) { exclude(c.id, c.revision, `The instruction now fails the writing rules (${lint.errors.join(' ')}).`); return; }
    entries.push(make(c, 'manual-instruction', { kind: 'manual-instruction', author: c.submittedBy }, body));
  };

  if (opts.library) {
    const r = deps.library.resolveEffective(stages);
    collectionRevision = r.revision;
    for (const x of r.excluded) exclude(x.entryId, x.revision, x.reason);
    for (const e of r.entries) {
      const c: Candidate = { scope: 'library', id: e.entryId, revision: e.revision, title: e.title, stages: e.stages, contentSha256: e.entryHash, submittedBy: e.submittedBy, reviewedBy: e.reviewedBy, reviewedAt: e.reviewedAt };
      const content: LibraryContent = e.content;
      if (content.type === 'link') linkEntry(c, content.key, content.url);
      else if (content.type === 'instruction') instructionEntry(c, content.body);
      else if (content.type === 'document') {
        try {
          // The original file is read again now (bounded readers), never trusted from an earlier reading.
          const p = await previewLibraryDocument(content.fileName, e.documentBytes!, { allowTicketValues: allow, now: deps.now });
          if (!p.storable || !p.content) exclude(c.id, c.revision, `The document can no longer be read or fails the content checks (${p.problems.map((x) => x.message).join(' ')}).`);
          else documentEntry(c, p.content);
        } catch (error) { exclude(c.id, c.revision, `The document can no longer be read (${message(error)}).`); }
      } else await suiteEntry(c, content.content, content.contentKey);
    }
  }

  if (opts.runOnly) {
    const ro = deps.runOnly.effective(storyId);
    const chosen = Array.isArray(opts.runOnly) ? new Set<string>(opts.runOnly) : null;
    const picked = (id: string): boolean => chosen === null || chosen.has(id);
    for (const x of ro.excluded) if (picked(x.id)) exclude(x.id, x.revision, x.reason);
    // A selected resource that is neither usable nor listed as excluded (retired, deleted or unknown) is reported, never guessed.
    if (chosen) for (const id of chosen) if (!ro.entries.some((e) => e.id === id) && !ro.excluded.some((x) => x.id === id)) exclude(id, 1, 'Selected for this run, but it is retired, deleted or does not exist for this story.');
    for (const e of ro.entries) {
      if (!picked(e.id)) continue;
      // Stage 4: a run-only resource also serves execution planning, but only when planning is among the requested stages, so
      // the snapshot of an analysis or generation run is unchanged.
      const c: Candidate = { scope: 'run-only', id: e.id, revision: e.revision, title: e.name, stages: stages.includes('execution-planning') ? RUN_ONLY_PLAN_STAGES : RUN_ONLY_STAGES, contentSha256: e.contentSha256, submittedBy: e.submittedBy, reviewedBy: e.reviewedBy, reviewedAt: e.reviewedAt };
      const k = e.content;
      if (k.type === 'link') linkEntry(c, k.key, k.url);
      else if (k.type === 'instruction') instructionEntry(c, k.body, RUN_ONLY_NUMERIC_IDS_ALLOWED);
      else if (k.type === 'document') documentEntry(c, k.content);
      else if (k.type === 'wiki') await wikiEntry(c, k.content, k.contentKey);
      else await suiteEntry(c, k.content, k.contentKey);
    }
  }

  const stageBudget = config.generation.largeContext ? LARGE_CONTEXT_LIMITS.stageChars : LIBRARY_RUN_LIMITS.maxStageChars;
  for (const s of stages) {
    const list = entries.filter((x) => x.stages.includes(s));
    // A chunked document counts what a session can receive: its outline, and (after analysis) at least its best chunk.
    const chars = list.reduce((n, x) => n + (x.chunked ? outlineChars(x) + (s === 'analysis' ? 0 : maxChunkCost(x)) : x.chars), 0);
    if (list.length > LIBRARY_RUN_LIMITS.maxPerStage || chars > stageBudget) {
      throw new ResourceError('limit', `The accepted reference resources for stage ${s} exceed the limits (${list.length} resources, ${chars} characters; at most ${LIBRARY_RUN_LIMITS.maxPerStage} and ${stageBudget}${config.generation.largeContext ? '' : '; the Large context switch in the Workspace header (or GATEKEEPER_LARGE_CONTEXT) allows more'}). Nothing was truncated, no run was created and no resource was changed; retire or reject entries and start again.`);
    }
  }
  return { collectionRevision: collectionRevision !== null && collectionRevision > 0 ? collectionRevision : null, entries, excluded };
}
