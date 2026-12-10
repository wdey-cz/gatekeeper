import type { Analysis, SourceRef } from '../schemas/analysis';
import type { Dossier, ExistingCoverageItem, WorkItemSnapshot } from '../schemas/dossier';
import { isFetched } from '../validation/refs';

/**
 * Source-pack schema versions. The pack is not persisted; a manifest records its version, SHA-256 and
 * size, so a historical pack is verified by rebuilding it with the builder of the recorded version.
 * - 1.0: original. `inferredCandidates` lists every wider-search match that the traversal did not
 *   link, labelled "not fetched", even when the match was retrieved as a suite case (R.7B.4 defect).
 * - 1.1 (R.7B.4): wider-search matches are classified from the retrieval evidence. A match that was
 *   retrieved or listed is flagged on its existing entry (`widerSearchMatch`) instead of being listed
 *   again; `inferredCandidates` keeps only matches that were not retrieved. Existing test cases state
 *   their retrieval level and suite membership, and related items their retrieval status. Linkage is
 *   only `linkedToRoot`, which comes from the root story's relations, never from suite membership.
 */
export const SOURCE_PACK_SCHEMA_VERSIONS = ['1.0', '1.1'] as const;
export type SourcePackSchemaVersion = (typeof SOURCE_PACK_SCHEMA_VERSIONS)[number];
export const CURRENT_SOURCE_PACK_SCHEMA_VERSION: SourcePackSchemaVersion = '1.1';
/** The version new packs are built with (kept under its historical name). */
export const SOURCE_PACK_SCHEMA_VERSION: SourcePackSchemaVersion = CURRENT_SOURCE_PACK_SCHEMA_VERSION;

export const isSourcePackSchemaVersion = (v: unknown): v is SourcePackSchemaVersion =>
  typeof v === 'string' && (SOURCE_PACK_SCHEMA_VERSIONS as readonly string[]).includes(v);

export interface CoverageTarget {
  targetId: string;
  kind: 'scenario' | 'requirement';
  text: string;
  /** Requirements only: in/out/unclear. Scenarios are explicit root acceptance criteria. */
  scope: 'in' | 'out' | 'unclear' | null;
  classification: string | null;
  sourceRefs: SourceRef[];
}

interface PackItem {
  id: number;
  rev: number | null;
  type: string | null;
  title: string | null;
  state: string | null;
  role: string;
  relationshipPath: string | null;
  product: string | null;
  functionalArea: string | null;
  areaPath: string | null;
  tags: string | null;
  fieldsPresent: string[];
  description: string | null;
  acceptanceCriteria: string | null;
  comments: Array<{ commentId: number; createdDate: string | null; text: string }>;
  attachments: Array<{ fileName: string | null; retrieved: false }>;
  testSteps: Array<{ step: number; action: string; expectedResult: string }> | null;
  omissions: string[];
  /** 1.1 only: 'full' (with relations) or 'fields-only' (relations unknown). */
  retrievalStatus?: 'full' | 'fields-only';
  /** 1.1 only: the item was also a wider-search match. */
  widerSearchMatch?: boolean;
}

/**
 * 1.1 only. How much of an existing test case was retrieved: 'steps-retrieved' (fields and steps),
 * 'metadata-only' (fetched, no steps) or 'listed-only' (seen in a listing or relation, never fetched).
 */
export type CaseRetrieval = 'steps-retrieved' | 'metadata-only' | 'listed-only';

export interface SourcePack {
  schemaVersion: SourcePackSchemaVersion;
  rootId: number;
  rootRevision: number | null;
  story: PackItem;
  explicitScenarios: Array<{ scenarioId: string | null; ordinal: number; title: string; steps: string[] }>;
  coverageTargets: CoverageTarget[];
  relatedItems: PackItem[];
  existingTestCases: Array<{
    testCaseId: number;
    title: string | null;
    state: string | null;
    linkedToRoot: boolean;
    linkTypes: string[];
    suites: Array<{ suiteId: number; path: string | null; testPointIds: number[] }>;
    stepsRetrieved: boolean;
    /** 1.1 only. */
    retrieval?: CaseRetrieval;
    /** 1.1 only: listed in at least one candidate suite (membership is not linkage). */
    suiteMember?: boolean;
    /** 1.1 only: the case was also a wider-search match. */
    widerSearchMatch?: boolean;
  }>;
  /**
   * 1.0: every wider-search match the traversal did not link. 1.1: only matches that are not represented
   * elsewhere in the pack, with their actual retrieval ('not-fetched' or 'retrieval-error').
   */
  inferredCandidates: Array<{ id: number; title: string | null; type: string | null; note: string; retrieval?: 'not-fetched' | 'retrieval-error' }>;
  analysis: Omit<Analysis, 'schemaVersion' | 'summary' | 'retrievalNotes' | 'scenarios' | 'requirements'>;
  limitations: string[];
}

export interface PackLimits {
  maxFieldChars: number;
  maxPackChars: number;
}

export interface PackOptions {
  /** Defaults to the current version. Pass the recorded version to reconstruct a historical pack. */
  schemaVersion?: SourcePackSchemaVersion;
}

const NOT_FETCHED_NOTE = 'wider-search match, title only, not fetched; do not cite';
const RETRIEVAL_ERROR_NOTE = 'wider-search match, retrieval failed, title only; do not cite';

export class SourcePackError extends Error {}

const normalizeTitle = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/** Coverage targets are the analysis's explicit scenarios and requirements, in that order. */
export function coverageTargets(analysis: Analysis): CoverageTarget[] {
  return [
    ...analysis.scenarios.map((s): CoverageTarget => ({
      targetId: s.scenarioId,
      kind: 'scenario',
      text: `${s.title}: ${s.steps.map((st) => `${st.keyword} ${st.text}`).join(' ')}`,
      scope: null,
      classification: 'explicit',
      sourceRefs: s.sourceRefs,
    })),
    ...analysis.requirements.map((r): CoverageTarget => ({
      targetId: r.localId,
      kind: 'requirement',
      text: r.text,
      scope: r.scope,
      classification: r.classification,
      sourceRefs: r.sourceRefs,
    })),
  ];
}

function clip(text: string | null | undefined, max: number, label: string, omissions: string[]): string | null {
  if (text === null || text === undefined || text.trim() === '') return null;
  if (text.length <= max) return text;
  omissions.push(`${label} truncated from ${text.length} to ${max} characters`);
  return `${text.slice(0, max)}\n[truncated]`;
}

function packItem(item: WorkItemSnapshot, limits: PackLimits): PackItem {
  const omissions: string[] = [];
  return {
    id: item.id,
    rev: item.rev,
    type: item.type,
    title: item.title,
    state: item.state,
    role: item.role,
    relationshipPath: item.discoveryPath,
    product: item.product,
    functionalArea: item.functionalArea,
    areaPath: item.areaPath,
    tags: item.tags,
    fieldsPresent: item.fieldsPresent,
    description: clip(item.description?.text, limits.maxFieldChars, 'description', omissions),
    acceptanceCriteria: clip(item.acceptanceCriteria?.text, limits.maxFieldChars, 'acceptance criteria', omissions),
    // Author names are deliberately left out: they are not needed for test design.
    comments: item.comments.map((c) => ({ commentId: c.id, createdDate: c.createdDate, text: clip(c.body.text, limits.maxFieldChars, `comment ${c.id}`, omissions) ?? '' })),
    attachments: item.attachments.map((a) => ({ fileName: a.fileName, retrieved: false as const })),
    testSteps: item.steps ? item.steps.map((s, i) => ({ step: i + 1, action: s.action, expectedResult: s.expectedResult })) : null,
    omissions,
  };
}

/**
 * Builds the generation input deterministically from the harvested dossier (original ticket text) plus
 * the validated analysis (coverage targets and secondary context). Nothing here comes from model prose
 * that was not validated against the dossier.
 */
export function buildSourcePack(dossier: Dossier, analysis: Analysis, limits: PackLimits, options: PackOptions = {}): SourcePack {
  const version = options.schemaVersion ?? CURRENT_SOURCE_PACK_SCHEMA_VERSION;
  if (!isSourcePackSchemaVersion(version)) throw new SourcePackError(`Unknown source-pack schema version ${String(version)}.`);
  const root = dossier.items.find((i) => i.id === dossier.rootId);
  if (!root || !isFetched(dossier, root.id)) throw new SourcePackError(`Root story ${dossier.rootId} was not retrieved; cannot build a source pack.`);

  const scenarioIdByTitle = new Map(analysis.scenarios.map((s) => [normalizeTitle(s.title), s.scenarioId]));
  const findScenarioId = (title: string): string | null => {
    const wanted = normalizeTitle(title);
    for (const [t, id] of scenarioIdByTitle) if (t === wanted || t.includes(wanted) || wanted.includes(t)) return id;
    return null;
  };

  const related = dossier.items
    .filter((i) => i.id !== root.id && isFetched(dossier, i.id))
    .sort((a, b) => (a.depth ?? 99) - (b.depth ?? 99) || a.id - b.id);
  const suitePath = new Map(dossier.suites.map((s) => [s.suiteId, s.path]));

  const { schemaVersion: _v, summary: _s, retrievalNotes: _n, scenarios: _sc, requirements: _r, ...analysisContext } = analysis;
  const limitations: string[] = [];
  const c = dossier.completeness;
  if (!c.complete) limitations.push('The requirement dossier is incomplete; see the analysis retrieval limitations.');
  if (c.omittedIds.length > 0) limitations.push(`${c.omittedIds.length} linked work items were not fetched (beyond depth or limits); they cannot be cited.`);
  const attachments = dossier.items.reduce((n, i) => n + i.attachments.length, 0);
  if (attachments > 0) limitations.push(`${attachments} attachments or embedded images were not downloaded; their content is unknown.`);
  const unretrievedCases = dossier.existingCoverage.filter((e) => !e.stepsRetrieved).length;
  if (unretrievedCases > 0) limitations.push(`${unretrievedCases} existing test cases were listed but their steps were not retrieved; they cannot be compared semantically and must not be reused or extended.`);

  const v11 = version === '1.1';
  const searchIds = new Set(dossier.searchCandidates.map((s) => s.id));
  const itemById = new Map(dossier.items.map((i) => [i.id, i]));
  const coverageIds = new Set(dossier.existingCoverage.map((e) => e.testCaseId));
  const relatedIds = new Set(related.map((i) => i.id));
  const caseRetrieval = (e: ExistingCoverageItem): CaseRetrieval =>
    e.stepsRetrieved ? 'steps-retrieved' : isFetched(dossier, e.testCaseId) ? 'metadata-only' : 'listed-only';

  const inferred: SourcePack['inferredCandidates'] = v11
    ? dossier.searchCandidates
      .filter((s) => !s.alreadyLinked && !coverageIds.has(s.id) && !relatedIds.has(s.id))
      .map((s) => {
        const failed = itemById.get(s.id)?.retrievalStatus === 'error';
        return { id: s.id, title: s.title, type: s.type, note: failed ? RETRIEVAL_ERROR_NOTE : NOT_FETCHED_NOTE, retrieval: failed ? 'retrieval-error' as const : 'not-fetched' as const };
      })
    : dossier.searchCandidates.filter((s) => !s.alreadyLinked).map((s) => ({ id: s.id, title: s.title, type: s.type, note: NOT_FETCHED_NOTE }));
  if (v11) {
    const represented = dossier.searchCandidates.filter((s) => coverageIds.has(s.id) || relatedIds.has(s.id)).length;
    if (represented > 0) limitations.push(`${represented} wider-search matches were also retrieved or listed; each appears once, under existingTestCases or relatedItems, flagged widerSearchMatch.`);
  }

  const pack: SourcePack = {
    schemaVersion: version,
    rootId: dossier.rootId,
    rootRevision: dossier.rootRevision,
    story: packItem(root, limits),
    explicitScenarios: dossier.rootScenarios.map((s) => ({ scenarioId: findScenarioId(s.title), ordinal: s.ordinal, title: s.title, steps: s.steps })),
    coverageTargets: coverageTargets(analysis),
    relatedItems: related.map((i) => {
      const item = packItem(i, limits);
      if (v11) {
        item.retrievalStatus = i.retrievalStatus === 'full' ? 'full' : 'fields-only';
        item.widerSearchMatch = searchIds.has(i.id);
      }
      return item;
    }),
    existingTestCases: dossier.existingCoverage.map((e) => ({
      testCaseId: e.testCaseId,
      title: e.title,
      state: e.state,
      linkedToRoot: e.linkedToRoot,
      linkTypes: e.linkTypes,
      suites: e.suites.map((s) => ({ suiteId: s.suiteId, path: suitePath.get(s.suiteId) ?? null, testPointIds: s.testPointIds })),
      stepsRetrieved: e.stepsRetrieved,
      ...(v11 ? { retrieval: caseRetrieval(e), suiteMember: e.suites.length > 0, widerSearchMatch: searchIds.has(e.testCaseId) } : {}),
    })),
    inferredCandidates: inferred,
    analysis: analysisContext,
    limitations,
  };

  // Fit the size limit by dropping the bodies of the most distant related items first; the root story,
  // explicit scenarios and existing test cases are never dropped.
  const size = (): number => JSON.stringify(pack).length;
  for (let i = pack.relatedItems.length - 1; i >= 0 && size() > limits.maxPackChars; i -= 1) {
    const item = pack.relatedItems[i];
    if (item.type === 'Test Case') continue;
    if (item.description === null && item.acceptanceCriteria === null && item.comments.length === 0) continue;
    item.description = null;
    item.acceptanceCriteria = null;
    item.comments = [];
    item.omissions.push('description, acceptance criteria and comments omitted to fit the source-pack size limit');
    limitations.push(`Body of related item ${item.id} omitted to fit the source-pack size limit.`);
  }
  if (size() > limits.maxPackChars) {
    throw new SourcePackError(`Source pack is ${size()} characters even after omitting related-item bodies; limit is ${limits.maxPackChars}. Increase SM1_MAX_SOURCE_PACK_CHARS or reduce traversal.`);
  }
  return pack;
}
