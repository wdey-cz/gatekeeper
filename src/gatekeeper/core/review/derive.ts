import { z } from 'zod';
import type { Analysis } from '../schemas/analysis';
import { SourceRef } from '../schemas/analysis';
import type { Review } from '../schemas/review';
import type { TestDesign } from '../schemas/testDesign';
import type { Workspace } from '../publish/workspace';
import type { DataKind, DataRequirement, GapRecord, GapSeverity, GapSnapshot, GapStatus, GapsFile } from './schema';

/**
 * Pure derivation of what a person reviews: the information gaps, the required test data and the per-case gap indicator. Everything
 * here comes from a run's verified stage outputs and the person's review records; nothing is invented. Where a source does not say
 * how a gap relates to requirements or test cases, the link is reported as unknown (`linksKnown: false`) and never guessed.
 */

export type GapKind = 'question' | 'unknown' | 'conflict' | 'assumption' | 'finding' | 'warning';

export interface DerivedGap {
  gapId: string;
  kind: GapKind;
  /** The stage that raised it and where in that stage's output it is. */
  origin: { stage: 'plan' | 'test_generation'; reference: string };
  /** The original wording, unchanged. */
  text: string;
  why: string | null;
  suggestion: string | null;
  severity: GapSeverity;
  severitySource: 'review-finding' | 'not-rated';
  relatedTargetIds: string[];
  affectedCaseIds: string[];
  /** False when the source does not say which cases are affected (the list is then empty, not "none"). */
  linksKnown: boolean;
  sourceRefs: SourceRef[];
  classification: string | null;
  /** The finding this gap is (kind `finding`): its resolution is the existing review-workspace resolution. */
  findingId: string | null;
  /** The answer a person gave in Generate to the plan question this gap is, recorded there. */
  pipelineAnswer: string | null;
}

export interface DeriveInput {
  analysis: Analysis;
  design: TestDesign;
  review: Review;
  designWarnings: ReadonlyArray<{ severity: string; path: string; message: string }>;
  planAnswers: ReadonlyArray<{ questionId: string; answer: string }>;
}

const pad = (n: number, w = 2): string => String(n).padStart(w, '0');
const norm = (s: string): string => s.toLowerCase().replace(/\s+/g, ' ').trim();

/**
 * The one rule that links a case's assumption dependency to an analysis assumption: the same words after lower-casing and collapsing
 * whitespace. Free text is never matched loosely. Used by the gap derivation, the Review view, publication, export and the QA report.
 */
export const sameAssumption = (a: string, b: string): boolean => norm(a) === norm(b);

/** An assumption gap as the readers of its answer need it (never a copy that is stored anywhere). */
export type AssumptionGapRef = Pick<DerivedGap, 'gapId' | 'kind' | 'text'> & { answer: { text: string; by: string; at: string } | null };

/** A person's link of one case's assumption dependency (its wording) to an assumption gap. It takes precedence over matching by words. */
export interface AssumptionLinkRef { localCaseId: string; dependency: string; gapId: string; by: string; at: string }

/**
 * One assumption dependency of one case, with the assumption gap it resolves to and that gap's current answer. A dependency resolves to:
 * the gap a person linked it to; else the first assumption gap with the same words (analysis assumptions `GAP-A` come before the case
 * assumptions `GAP-D` the generated cases raised); else nothing (`gapId` null: it cannot be answered and is never treated as answered).
 */
export interface AssumptionNote { text: string; gapId: string | null; answer: string | null }

export function assumptionNotes(dependencies: readonly string[], gaps: ReadonlyArray<Pick<AssumptionGapRef, 'gapId' | 'kind' | 'text' | 'answer'>>, links: ReadonlyArray<Pick<AssumptionLinkRef, 'dependency' | 'gapId'>> = []): AssumptionNote[] {
  const assumptions = gaps.filter((g) => g.kind === 'assumption');
  return dependencies.map((text) => {
    const link = links.find((l) => sameAssumption(l.dependency, text));
    const g = (link ? assumptions.find((a) => a.gapId === link.gapId) : undefined) ?? assumptions.find((a) => sameAssumption(a.text, text)) ?? null;
    return { text, gapId: g?.gapId ?? null, answer: g?.answer?.text ?? null };
  });
}

/** The gap a person linked this dependency to, if that link applies (its gap still exists). */
export const linkOf = (text: string, gaps: ReadonlyArray<Pick<AssumptionGapRef, 'gapId' | 'kind'>>, links: readonly AssumptionLinkRef[]): AssumptionLinkRef | null => {
  const link = links.find((l) => sameAssumption(l.dependency, text)) ?? null;
  return link && gaps.some((g) => g.kind === 'assumption' && g.gapId === link.gapId) ? link : null;
};

/** The words publication, export and the QA report use for a note's answer state. */
export const assumptionAnswerText = (n: AssumptionNote): string => (n.gapId === null ? 'No matching analysis assumption.' : n.answer ?? 'Unanswered.');

/** The classification of a case assumption gap (`GAP-D`): raised by the generated cases, not by the requirement analysis. */
export const CASE_ASSUMPTION = 'case-assumption';

export function deriveGaps(input: DeriveInput): DerivedGap[] {
  const { analysis, design, review } = input;
  const caseIds = new Set(design.testCases.map((c) => c.localCaseId));
  const out: DerivedGap[] = [];

  (analysis.questions ?? []).forEach((q, i) => {
    const digits = /(\d+)$/.exec(q.questionId)?.[1] ?? String(i + 1);
    out.push({
      gapId: `GAP-Q-${pad(Number(digits))}`, kind: 'question', origin: { stage: 'plan', reference: `analysis.questions ${q.questionId}` },
      text: q.question, why: q.why, suggestion: null, severity: 'unrated', severitySource: 'not-rated', relatedTargetIds: [...q.relatedIds], affectedCaseIds: [], linksKnown: false,
      sourceRefs: [], classification: null, findingId: null, pipelineAnswer: input.planAnswers.find((a) => a.questionId === q.questionId)?.answer ?? null,
    });
  });
  analysis.unknowns.forEach((u, i) => out.push({
    gapId: `GAP-U-${pad(i + 1)}`, kind: 'unknown', origin: { stage: 'plan', reference: `analysis.unknowns[${i}]` }, text: u.text, why: null, suggestion: null,
    severity: 'unrated', severitySource: 'not-rated', relatedTargetIds: [], affectedCaseIds: [], linksKnown: false, sourceRefs: u.sourceRefs, classification: u.classification, findingId: null, pipelineAnswer: null,
  }));
  analysis.conflicts.forEach((c, i) => out.push({
    gapId: `GAP-C-${pad(i + 1)}`, kind: 'conflict', origin: { stage: 'plan', reference: `analysis.conflicts[${i}]` }, text: c.description, why: null, suggestion: c.suggestedResolution,
    severity: 'unrated', severitySource: 'not-rated', relatedTargetIds: [], affectedCaseIds: [], linksKnown: false, sourceRefs: c.sourceRefs, classification: null, findingId: null, pipelineAnswer: null,
  }));
  analysis.assumptions.forEach((a, i) => {
    // A case is linked only when it names this assumption word for word; free text is never matched loosely.
    const cases = design.testCases.filter((c) => c.assumptionDependencies.some((d) => sameAssumption(d, a.text))).map((c) => c.localCaseId);
    out.push({
      gapId: `GAP-A-${pad(i + 1)}`, kind: 'assumption', origin: { stage: 'plan', reference: `analysis.assumptions[${i}]` }, text: a.text, why: null, suggestion: null,
      severity: 'unrated', severitySource: 'not-rated', relatedTargetIds: [], affectedCaseIds: cases, linksKnown: cases.length > 0, sourceRefs: a.sourceRefs, classification: a.classification, findingId: null, pipelineAnswer: null,
    });
  });
  // Case assumptions: the assumption dependencies of the generated cases that repeat no analysis assumption, one gap per distinct wording
  // (the same words rule). They are answerable like analysis assumptions; a person can also link a dependency to another assumption.
  const caseOnly = new Map<string, { text: string; cases: string[] }>();
  for (const c of design.testCases) for (const d of c.assumptionDependencies) {
    if (d.trim() === '' || analysis.assumptions.some((a) => sameAssumption(a.text, d))) continue;
    const e = caseOnly.get(norm(d)) ?? { text: d, cases: [] };
    if (!e.cases.includes(c.localCaseId)) e.cases.push(c.localCaseId);
    caseOnly.set(norm(d), e);
  }
  [...caseOnly.values()].forEach((e, i) => out.push({
    gapId: `GAP-D-${pad(i + 1)}`, kind: 'assumption', origin: { stage: 'test_generation', reference: `design.testCases ${e.cases.join(', ')} assumptionDependencies` }, text: e.text, why: null, suggestion: null,
    severity: 'unrated', severitySource: 'not-rated', relatedTargetIds: [], affectedCaseIds: e.cases, linksKnown: true, sourceRefs: [], classification: CASE_ASSUMPTION, findingId: null, pipelineAnswer: null,
  }));
  for (const f of review.findings) {
    const digits = /(\d+)$/.exec(f.findingId)?.[1] ?? '0';
    const cases = f.testCaseIds.filter((id) => caseIds.has(id));
    out.push({
      gapId: `GAP-F-${pad(Number(digits))}`, kind: 'finding', origin: { stage: 'test_generation', reference: `review.findings ${f.findingId}` }, text: f.description, why: null, suggestion: f.correction,
      severity: f.severity === 'major' ? 'high' : f.severity === 'minor' ? 'medium' : 'low', severitySource: 'review-finding', relatedTargetIds: [...f.targetIds],
      affectedCaseIds: cases, linksKnown: cases.length > 0, sourceRefs: f.sourceRefs, classification: f.kind, findingId: f.findingId, pipelineAnswer: null,
    });
  }
  const targetIds = new Set([...(analysis.requirements.map((r) => r.localId)), ...analysis.scenarios.map((s) => s.scenarioId)]);
  input.designWarnings.forEach((w, i) => {
    const cases = [...new Set(w.message.match(/\bTC-\d{3}\b/g) ?? [])].filter((id) => caseIds.has(id));
    const targets = [...new Set(w.message.match(/\b(?:REQ-\d{3}|SCN-\d{2})\b/g) ?? [])].filter((id) => targetIds.has(id));
    out.push({
      gapId: `GAP-W-${pad(i + 1)}`, kind: 'warning', origin: { stage: 'test_generation', reference: `designWarnings[${i}] ${w.path}` }, text: w.message, why: null, suggestion: null,
      severity: 'unrated', severitySource: 'not-rated', relatedTargetIds: targets, affectedCaseIds: cases, linksKnown: cases.length > 0, sourceRefs: [], classification: w.severity, findingId: null, pipelineAnswer: null,
    });
  });
  return out;
}

// ------------------------------------------------------------------------------------------------ gap status and indicators

export interface GapView extends DerivedGap {
  /** 1: supplying test data resolves it (shown under Required Test Data). 0: agent context and clarification. */
  testData: 0 | 1;
  testDataIds: string[];
  status: GapStatus;
  /** Where the status comes from: a person's review record, or the existing resolution of the finding. */
  statusSource: 'review' | 'finding-resolution';
  answer: GapRecord['answer'];
  answerHistory: GapRecord['answerHistory'];
  history: GapRecord['history'];
  createdAt: string | null;
  updatedAt: string | null;
}

/**
 * Merges the derived gaps with the person's records. A gap that is a review finding is resolved exactly when the existing workspace
 * says so (one resolution, never two); the answer is recorded here either way. Records of gaps that do not exist are reported.
 */
export function mergeGaps(derived: readonly DerivedGap[], file: GapsFile | null, workspace: Workspace | null, links: ReadonlyMap<string, readonly string[]> = new Map()): { gaps: GapView[]; orphaned: string[] } {
  const records = new Map((file?.gaps ?? []).map((g) => [g.gapId, g]));
  const known = new Set(derived.map((g) => g.gapId));
  const gaps = derived.map((g): GapView => {
    const r = records.get(g.gapId) ?? null;
    const resolvedFinding = g.findingId !== null && workspace?.findings.some((f) => f.findingId === g.findingId && f.resolution !== null) === true;
    const dataIds = [...(links.get(g.gapId) ?? [])];
    return {
      ...g, testData: dataIds.length > 0 ? 1 : 0, testDataIds: dataIds,
      status: resolvedFinding ? 'resolved' : r?.status ?? 'open',
      statusSource: resolvedFinding ? 'finding-resolution' : 'review',
      answer: r?.answer ?? null, answerHistory: r?.answerHistory ?? [], history: r?.history ?? [], createdAt: r?.createdAt ?? null, updatedAt: r?.updatedAt ?? null,
    };
  });
  return { gaps, orphaned: [...records.keys()].filter((id) => !known.has(id)) };
}

export type DataReadiness = 'none' | 'blocked' | 'ready';

/** What one case needs from the run's required test data. It is a display of readiness only: it never approves or rejects a case. */
export interface CaseIndicator {
  localCaseId: string;
  /** none: the case needs no execution-blocking data. blocked: at least one required value is missing for it. ready: every required value is supplied for it. */
  dataReadiness: DataReadiness;
  requiredDataIds: string[];
  missingDataIds: string[];
  /**
   * The case's assumption dependencies, each with the analysis assumption it repeats (null: none) and whether that assumption has an answer
   * now. Derived on every read from the case's current content and the gap records; a display state, never stored.
   */
  assumptions: CaseAssumption[];
}

export interface CaseAssumption { text: string; gapId: string | null; answered: boolean; linked: { gapId: string; by: string; at: string } | null }

/**
 * Data readiness and assumption state per case. A case's assumption dependencies come from its current content: the review workspace's copy
 * (`workspaceCases`) when one exists, else the generated case. A person's links (`links`) take precedence over matching by words. Cases only
 * the workspace has (added by hand) are listed after the generated ones, with no required data.
 */
export function caseIndicators(
  design: TestDesign, data: ReadonlyArray<Pick<DataView, 'dataId' | 'relatedCaseIds' | 'valueState' | 'appliesTo'>>,
  gaps: ReadonlyArray<Pick<AssumptionGapRef, 'gapId' | 'kind' | 'text' | 'answer'>> = [], workspaceCases: ReadonlyArray<{ localCaseId: string; assumptionDependencies: string[] }> = [],
  links: readonly AssumptionLinkRef[] = [],
): CaseIndicator[] {
  const current = new Map(workspaceCases.map((c) => [c.localCaseId, c.assumptionDependencies]));
  const assumptionsOf = (id: string, fallback: readonly string[]): CaseAssumption[] => {
    const mine = links.filter((l) => l.localCaseId === id);
    return assumptionNotes(current.get(id) ?? fallback, gaps, mine).map((n) => {
      const link = linkOf(n.text, gaps, mine);
      return { text: n.text, gapId: n.gapId, answered: n.gapId !== null && n.answer !== null, linked: link ? { gapId: link.gapId, by: link.by, at: link.at } : null };
    });
  };
  const generated = design.testCases.map((c): CaseIndicator => {
    const mine = data.filter((d) => d.relatedCaseIds.includes(c.localCaseId));
    const missing = mine.filter((d) => !(d.valueState === 'supplied' && d.appliesTo.includes(c.localCaseId)));
    return { localCaseId: c.localCaseId, dataReadiness: mine.length === 0 ? 'none' : missing.length > 0 ? 'blocked' : 'ready', requiredDataIds: mine.map((d) => d.dataId), missingDataIds: missing.map((d) => d.dataId), assumptions: assumptionsOf(c.localCaseId, c.assumptionDependencies) };
  });
  const known = new Set(generated.map((c) => c.localCaseId));
  const added = workspaceCases.filter((c) => !known.has(c.localCaseId))
    .map((c): CaseIndicator => ({ localCaseId: c.localCaseId, dataReadiness: 'none', requiredDataIds: [], missingDataIds: [], assumptions: assumptionsOf(c.localCaseId, c.assumptionDependencies) }));
  return [...generated, ...added];
}

// ------------------------------------------------------------------------------------------------ required test data

export interface DerivedData {
  dataId: string;
  name: string;
  /** What the cases say the data is, one entry per distinct description. */
  requiredCharacteristics: string[];
  /** The cases that cannot be executed without this data (only cases where it qualifies as a blocker). */
  relatedCaseIds: string[];
  relatedRequirementIds: string[];
  /** Why it blocks execution, in plain words, so a reviewer can see the purpose. */
  why: string;
  kind: DataKind;
  /** existing-record: a case's precondition says a record already exists and the case lists it; one ID of that kind is asked for. */
  recordKind: 'existing-record' | null;
  /** What each case needs from this item, as the case itself words it (kept under a grouped item). */
  caseNeeds: Array<{ caseId: string; need: string }>;
}

const PLACEHOLDER = /^<[^<>]{1,120}>$/;
const SECRET_NAME = /(pass(word|code|phrase)|passwd|secret|token|api[ _-]?key|\bpin\b|credential|\botp\b|\bmfa\b|private[ _-]?key)/i;
const IDENTIFIER_NAME = /(^|[^a-z])(id|identifier|username|user name|login|account|e-?mail|number)([^a-z]|$)/i;
const SELF_GENERATED = /(created (by|during|in) the test|generated (by|during|in) the test|will be (created|generated)|any (random|arbitrary|unique)|auto-?generated)/i;
const EXISTING_RECORD = /(existing|already (exists|created)|pre-?existing|previously|supplied|provided by|valid account|valid login)/i;

/** A value still to be supplied: none, or only a <placeholder> (sensitive values are generated as placeholders). */
const unresolvedValue = (v: string | null): boolean => v === null || v.trim() === '' || PLACEHOLDER.test(v.trim());

/** Secret (write-only) for passwords, tokens and similar; everything else a person enters is an identifier shown back to them. */
export function dataKindOf(name: string, sensitive: boolean): DataKind {
  if (SECRET_NAME.test(name)) return 'secret';
  return sensitive && !IDENTIFIER_NAME.test(name) ? 'secret' : 'identifier';
}

const STOP = new Set(['with', 'that', 'this', 'from', 'have', 'has', 'where', 'which', 'there', 'their', 'then', 'than', 'into', 'been', 'also', 'when', 'case', 'test', 'tester', 'data', 'exists', 'exist', 'available', 'linked', 'devtest', 'review', 'record', 'orion', 'compass', 'synthetic', 'environment', 'user', 'signed']);
const EXISTENCE = /\b(exists?|is available|are available|(has|have) been \w+|was (created|saved|edited)|is present|already|(is|are|has|have) linked)\b/i;
const words = (s: string): Set<string> => new Set(s.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 4 && !STOP.has(w)));

/** The kind of record an item names: the words before "with", "containing" or a dash ("Review with highlighted evidence" is a "review"). */
const recordType = (name: string): string => norm(name.split(/\s+(?:with|containing|having|that|which)\s+|\s+[-\u2013\u2014]\s+/i)[0] ?? name);

/**
 * True when a precondition of the case says a record exists and shares at least two meaningful words with the item (its name, description
 * or placeholder text): the case lists an existing record it needs. Wording is compared, nothing is inferred beyond it.
 */
function namesExistingRecord(c: TestDesign['testCases'][number], d: TestDesign['testCases'][number]['testData'][number]): boolean {
  const item = words(`${d.name} ${d.description} ${d.value ?? ''}`);
  return c.preconditions.some((p) => EXISTENCE.test(p) && [...words(p)].filter((w) => item.has(w)).length >= 2);
}

interface Hit { caseId: string; reqs: string[]; d: TestDesign['testCases'][number]['testData'][number]; credential: boolean; record: boolean; reason: string }

/**
 * The execution-blocking test data of a run, derived deterministically from the generated cases (no AI, nothing invented). An item
 * qualifies for a case only when ALL of these hold: its value is still to be supplied; it is not synthetic (a synthetic value can be
 * generated); the case is not already blocked for another reason; the item is not described as created by the test itself; and its
 * purpose is checked: it is credential-type or sensitive, or the case's own preconditions or steps name it, or its description says
 * an existing or supplied record is needed, or a precondition says such a record exists and the case lists it (existing-record).
 * Everything else (minor findings, assumptions, warnings, duplicate or publication observations, wording the cases never use) is never test data.
 *
 * Existing-record items are grouped by the kind of record: one ID of that kind covers every case that needs one ("Review with edited
 * highlight" and "Review with unedited highlight" are one "review" record), and what each case needs stays listed under the group. A kind
 * is NOT merged when one case lists two different records of it: those are separate records and keep their own items.
 */
export function deriveTestData(design: TestDesign): DerivedData[] {
  const hits: Hit[] = [];
  for (const c of [...design.testCases].sort((a, b) => a.localCaseId.localeCompare(b.localCaseId))) {
    if (c.blockers.length > 0) continue;
    const text = norm([...c.preconditions, ...c.steps.flatMap((s) => [s.action, s.expectedResult])].join(' '));
    for (const d of c.testData) {
      if (!unresolvedValue(d.value) || d.source === 'synthetic' || SELF_GENERATED.test(`${d.name} ${d.description}`)) continue;
      const credential = d.sensitive || SECRET_NAME.test(d.name);
      const record = !credential && namesExistingRecord(c, d);
      const named = text.includes(norm(d.name));
      const existing = EXISTING_RECORD.test(`${d.name} ${d.description}`);
      if (!credential && !named && !existing && !record) continue;
      hits.push({ caseId: c.localCaseId, reqs: c.requirementIds, d, credential, record,
        reason: credential ? 'it is a credential or sensitive value that cannot be generated' : record ? 'a precondition says this record already exists' : named ? 'the test case steps or preconditions use it' : 'it must be an existing, supplied record' });
    }
  }
  // A record kind that one case lists twice with different names is not one record.
  const split = new Set<string>();
  for (const caseId of new Set(hits.map((h) => h.caseId))) {
    const seen = new Map<string, Set<string>>();
    for (const h of hits.filter((x) => x.caseId === caseId && x.record)) seen.set(recordType(h.d.name), (seen.get(recordType(h.d.name)) ?? new Set()).add(norm(h.d.name)));
    for (const [type, names] of seen) if (names.size > 1) split.add(type);
  }
  interface Group { names: Map<string, number>; descriptions: string[]; cases: string[]; reqs: string[]; reasons: string[]; sensitive: boolean; record: boolean; needs: Array<{ caseId: string; need: string }> }
  const groups = new Map<string, Group>();
  for (const h of hits) {
    const type = recordType(h.d.name);
    const key = h.record ? (split.has(type) ? `record-exact:${norm(h.d.name)}` : `record:${type}`) : norm(h.d.name);
    const e: Group = groups.get(key) ?? { names: new Map<string, number>(), descriptions: [], cases: [], reqs: [], reasons: [], sensitive: false, record: h.record, needs: [] };
    e.names.set(h.d.name.trim(), (e.names.get(h.d.name.trim()) ?? 0) + 1);
    if (!e.descriptions.includes(h.d.description)) e.descriptions.push(h.d.description);
    if (!e.cases.includes(h.caseId)) e.cases.push(h.caseId);
    for (const r of h.reqs) if (!e.reqs.includes(r)) e.reqs.push(r);
    if (!e.reasons.includes(h.reason)) e.reasons.push(h.reason);
    e.sensitive = e.sensitive || h.d.sensitive;
    const need = h.record ? `${h.d.name}: ${h.d.description}` : h.d.description;
    if (!e.needs.some((n) => n.caseId === h.caseId && n.need === need)) e.needs.push({ caseId: h.caseId, need });
    groups.set(key, e);
  }
  return [...groups.values()].map((e, i) => {
    const name = [...e.names.entries()].sort((a, b) => b[1] - a[1])[0][0]; // the wording most cases use; the first on a tie
    return {
      dataId: `TD-${pad(i + 1, 3)}`, name, requiredCharacteristics: e.descriptions, relatedCaseIds: e.cases, relatedRequirementIds: e.reqs,
      why: `Needed to execute ${e.cases.join(', ')}: ${e.reasons.join('; ')}.`, kind: e.record ? 'identifier' : dataKindOf(name, e.sensitive),
      recordKind: e.record ? 'existing-record' : null, caseNeeds: e.needs,
    } satisfies DerivedData;
  });
}

// ------------------------------------------------------------------------------------------------ gap classification

/**
 * Bump when the classification rules change: the next Review load then re-analyses (merging, never overwriting) and records the new version.
 * 2: case assumptions (`GAP-D`) are derived from dependencies that repeat no analysis assumption.
 */
export const CLASSIFIER_VERSION = 2;

/** Wording that says a gap is about data a person could supply (an account, a login, a record ID). Without it a gap is never test data. */
const DATA_CUE = /\b(id|identifier|account|log-?in|username|credential|password|record|existing|supplied|provide[d]?|valid|test data)\b/i;

/**
 * Which required-data items resolve each gap. Deterministic and conservative: a gap links to an item only when its wording carries a
 * data cue AND names the item (its full name, or its meaningful words), AND, where the gap says which cases it affects, at least one of
 * them needs the item. Duplicate-comparison findings are never data. Everything else links to nothing and is agent context.
 */
export function classifyGaps(gaps: readonly DerivedGap[], data: ReadonlyArray<Pick<DerivedData, 'dataId' | 'name' | 'kind' | 'relatedCaseIds'>>): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const g of gaps) {
    const ids: string[] = [];
    const text = `${g.text} ${g.why ?? ''} ${g.suggestion ?? ''}`;
    if (g.classification !== 'duplicate' && DATA_CUE.test(text)) {
      const normalized = norm(text);
      const gapWords = words(text);
      for (const d of data) {
        if (g.linksKnown && !g.affectedCaseIds.some((c) => d.relatedCaseIds.includes(c))) continue;
        const nameWords = words(d.name);
        const overlap = [...nameWords].filter((w) => gapWords.has(w)).length;
        const named = normalized.includes(norm(d.name)) || (nameWords.size > 0 && overlap >= Math.min(2, nameWords.size));
        const secret = d.kind === 'secret' && SECRET_NAME.test(text);
        if (named || secret) ids.push(d.dataId);
      }
    }
    out.set(g.gapId, ids);
  }
  return out;
}

const itemKey = (d: Pick<DerivedData, 'name' | 'recordKind'>): string => (d.recordKind ? `record:${recordType(d.name)}` : norm(d.name));

/**
 * Builds the snapshot stored in gaps.json (schema 1.2) from a fresh derivation and whatever was stored before. It only ever adds: stored
 * requirements keep their IDs and every field, gaps keep their original wording, a flag of 1 is never lowered, and a stored link is never
 * removed. Run twice with the same inputs it returns the same result, so a repeat can never duplicate an entry.
 */
export function mergeAnalysis(stored: { derivedGaps?: readonly GapSnapshot[] | undefined; dataRequirements?: readonly DataRequirement[] | undefined }, gaps: readonly DerivedGap[], data: readonly DerivedData[]): { derivedGaps: GapSnapshot[]; dataRequirements: DataRequirement[] } {
  const requirements: DataRequirement[] = (stored.dataRequirements ?? []).map((r) => ({ ...r, requiredCharacteristics: [...r.requiredCharacteristics], relatedCaseIds: [...r.relatedCaseIds], relatedRequirementIds: [...r.relatedRequirementIds], caseNeeds: r.caseNeeds.map((n) => ({ ...n })) }));
  const byKey = new Map(requirements.map((r) => [itemKey(r), r]));
  const taken = new Set(requirements.map((r) => r.dataId));
  const idOf = new Map<string, string>();
  const union = (a: string[], b: readonly string[]): void => { for (const x of b) if (!a.includes(x)) a.push(x); };
  for (const f of data) {
    const hit = byKey.get(itemKey(f));
    if (hit) {
      union(hit.requiredCharacteristics, f.requiredCharacteristics); union(hit.relatedCaseIds, f.relatedCaseIds); union(hit.relatedRequirementIds, f.relatedRequirementIds);
      for (const n of f.caseNeeds) if (!hit.caseNeeds.some((x) => x.caseId === n.caseId && x.need === n.need)) hit.caseNeeds.push({ ...n });
      idOf.set(f.dataId, hit.dataId);
      continue;
    }
    let id = f.dataId;
    for (let n = requirements.length + 1; taken.has(id); n += 1) id = `TD-${pad(n, 3)}`;
    taken.add(id);
    const added: DataRequirement = { dataId: id, name: f.name, requiredCharacteristics: [...f.requiredCharacteristics], relatedCaseIds: [...f.relatedCaseIds], relatedRequirementIds: [...f.relatedRequirementIds], why: f.why, kind: f.kind, recordKind: f.recordKind, caseNeeds: f.caseNeeds.map((n) => ({ ...n })) };
    requirements.push(added); byKey.set(itemKey(added), added); idOf.set(f.dataId, id);
  }
  const links = classifyGaps(gaps, data);
  const snapshots: GapSnapshot[] = (stored.derivedGaps ?? []).map((g) => ({ ...g, testDataIds: [...g.testDataIds] }));
  const known = new Map(snapshots.map((g) => [g.gapId, g]));
  for (const g of gaps) {
    const ids = (links.get(g.gapId) ?? []).map((id) => idOf.get(id) ?? id);
    const old = known.get(g.gapId);
    if (old) { union(old.testDataIds, ids); if (old.testDataIds.length > 0) old['test-data'] = 1; continue; }
    const fresh: GapSnapshot = {
      gapId: g.gapId, kind: g.kind, origin: g.origin, text: g.text, why: g.why, suggestion: g.suggestion, severity: g.severity, severitySource: g.severitySource,
      relatedTargetIds: [...g.relatedTargetIds], affectedCaseIds: [...g.affectedCaseIds], linksKnown: g.linksKnown, sourceRefs: g.sourceRefs.map((r) => ({ ...r })), classification: g.classification,
      findingId: g.findingId, pipelineAnswer: g.pipelineAnswer, 'test-data': ids.length > 0 ? 1 : 0, testDataIds: ids,
    };
    snapshots.push(fresh); known.set(g.gapId, fresh);
  }
  return { derivedGaps: snapshots, dataRequirements: requirements };
}

/** What a stored snapshot says, in the shapes the view reads. */
export function gapsFromSnapshot(snapshots: readonly GapSnapshot[]): DerivedGap[] {
  return snapshots.map((g): DerivedGap => ({
    gapId: g.gapId, kind: g.kind, origin: g.origin, text: g.text, why: g.why, suggestion: g.suggestion, severity: g.severity, severitySource: g.severitySource,
    relatedTargetIds: [...g.relatedTargetIds], affectedCaseIds: [...g.affectedCaseIds], linksKnown: g.linksKnown, sourceRefs: g.sourceRefs.map((r) => ({ ...r })), classification: g.classification, findingId: g.findingId, pipelineAnswer: g.pipelineAnswer,
  }));
}

/**
 * The names behind the data IDs of the earlier Review (before Stage R7), which numbered every distinct data name of every case. Used only to
 * label earlier read-only notes; the IDs of the current required test data are numbered differently and are never mapped to these.
 */
export function legacyDataNames(design: TestDesign): Map<string, string> {
  const names = new Map<string, string>();
  for (const c of [...design.testCases].sort((a, b) => a.localCaseId.localeCompare(b.localCaseId))) for (const d of c.testData) if (!names.has(norm(d.name))) names.set(norm(d.name), d.name.trim());
  return new Map([...names.values()].map((n, i) => [`TD-${pad(i + 1, 3)}`, n]));
}

/**
 * Identifier labels the ticket text mentions ("Visit ID: 123" gives "Visit ID"), as contextual guidance only. They are read from the retrieved
 * dossier, which is untrusted: only a short label of letters and spaces is kept, and the value after it is never taken.
 */
export function contextIdLabels(dossier: unknown): Array<{ label: string; workItemIds: number[] }> {
  const found = new Map<string, Set<number>>();
  const strings = (v: unknown, out: string[]): void => { if (typeof v === 'string') out.push(v); else if (Array.isArray(v)) v.forEach((x) => strings(x, out)); else if (v && typeof v === 'object') Object.values(v).forEach((x) => strings(x, out)); };
  const items = (dossier as { items?: unknown[] } | null)?.items;
  for (const it of Array.isArray(items) ? items : []) {
    const id = (it as { id?: unknown }).id;
    const text: string[] = [];
    strings(it, text);
    const plain = text.join(' ').replace(/<[^>]*>/g, ' ');
    for (const m of plain.matchAll(/\b([A-Z][A-Za-z]{1,15}(?: [A-Z][A-Za-z]{1,15})?) ID\s*:/g)) {
      const label = `${m[1]} ID`;
      if (typeof id === 'number') (found.get(label) ?? found.set(label, new Set()).get(label)!).add(id);
    }
  }
  return [...found.entries()].slice(0, 5).map(([label, ids]) => ({ label, workItemIds: [...ids].slice(0, 5) }));
}

export type ValueState = 'missing' | 'supplied' | 'unreadable';

export interface DataView extends DerivedData {
  /** missing: nothing supplied. supplied: a value is saved. unreadable: a saved value cannot be read on this machine and must be entered again. */
  valueState: ValueState;
  /** The saved value of an identifier (a login ID, a record ID). Always null for a secret, which is never returned. */
  value: string | null;
  applyToAll: boolean;
  /** The cases that receive the saved value. */
  appliesTo: string[];
  updatedBy: string | null;
  updatedAt: string | null;
}

// ------------------------------------------------------------------------------------------------ requirement coverage

/** The part of the stored requirement-to-case map this view reads. The map is built by the pipeline; nothing is recalculated here. */
const MapCase = z.object({ localCaseId: z.string(), confirmed: z.boolean().optional(), blocked: z.boolean().optional(), assumptionDependent: z.boolean().optional(), corroboration: z.string().nullable().optional() }).passthrough();
const MapTarget = z.object({ targetId: z.string(), kind: z.string(), inDenominator: z.boolean().optional(), sourceRefs: z.array(SourceRef), uncertain: z.boolean().optional(), claimedStatus: z.string().nullable().optional(), reviewStatus: z.string().nullable().optional(), cases: z.array(MapCase) }).passthrough();
const RequirementMap = z.object({ targets: z.array(MapTarget) }).passthrough();

export interface CoverageRow {
  requirementId: string;
  kind: string;
  /** The requirement's text or the scenario's title from the stored plan; null when the plan does not contain it. */
  requirement: string | null;
  inScope: boolean;
  sources: Array<z.infer<typeof SourceRef>>;
  /** The cases the stored map links to it. `confirmed: false` means the map itself does not confirm the link. */
  cases: Array<{ localCaseId: string; confirmed: boolean | null; blocked: boolean; assumptionDependent: boolean }>;
  /** The pipeline marked this requirement's coverage as uncertain. */
  uncertain: boolean;
  /**
   * Whether the requirement is MAPPED to a test case, not whether that case can be executed. covered: a linked case is corroborated by the requirement's own
   * source references and the pipeline's claim and review verdict do not say uncovered. not-confirmed: cases are linked but no mapping is corroborated, or the
   * pipeline and review say uncovered. uncovered: nothing is linked. out-of-scope: outside the denominator. Approval, blockers, test data, assumptions and
   * review findings never change it.
   */
  status: 'covered' | 'not-confirmed' | 'uncovered' | 'out-of-scope';
  /** Unresolved gaps that name this requirement. */
  pendingGapIds: string[];
  /**
   * For a requirement that is not covered: the gaps that relate to it and why they matter for traceability (publication-only findings are left out).
   * A gap's own status (open or answered) is independent of the coverage status; answering a gap never changes coverage.
   */
  gaps: CoverageGap[];
  /** The stored conditions that keep the requirement from being Covered (from the stored map, never from an answer). Empty when it is covered. */
  remaining: string[];
  /** Set when at least one related gap has an answer: why the coverage status is nevertheless unchanged. */
  statusUnchangedBecause: string | null;
}

export type GapRelation = 'names-requirement' | 'affects-linked-case' | 'shares-source';
export interface CoverageGap {
  gapId: string;
  kind: GapKind;
  relations: GapRelation[];
  /** Why this gap bears on traceability, in plain words (a template per gap kind and relation; nothing is inferred from the gap's text). */
  explanation: string;
  /** The gap's own state: answered when a person answered it or its finding was resolved. Independent of the coverage status. */
  gapStatus: 'open' | 'answered';
  /** 1: supplying test data resolves it (it is shown under its data item). 0: it is in Agent Context & Clarifications. */
  testData: 0 | 1;
  testDataIds: string[];
}

export interface CoverageView {
  available: boolean;
  /** Why the rows are unavailable (the stored map could not be read); never a guess. */
  reason: string | null;
  rows: CoverageRow[];
  /** In-scope requirements only. "Not confirmed" and "uncovered" both count as not covered but are reported apart. percent is null when there is nothing in scope. */
  summary: { total: number; covered: number; notConfirmed: number; uncovered: number; percent: number | null };
  /** Unresolved gaps that do not say which requirement they affect, so they appear in no row. */
  unlinkedUnresolvedGaps: number;
}

/** The same work item, field and section (or, for a comment, the same comment). A field-only match is deliberately not "the same source". */
const sameSource = (a: SourceRef, b: SourceRef): boolean => a.workItemId === b.workItemId && a.field === b.field && (a.field === 'Comment' ? a.commentId === b.commentId : a.section !== null && a.section === b.section);

const KIND_CONSEQUENCE: Record<GapKind, string> = {
  conflict: 'Sources disagree, so it is unclear which behaviour the linked cases should be traced to.',
  finding: 'The independent review raised it against this requirement or its cases, so the mapping may not reflect what the requirement needs.',
  warning: 'The validator warned about this coverage, so the mapping is incomplete or unverified.',
  assumption: 'A linked case relies on this unconfirmed assumption.',
  unknown: 'The source does not say, so what the linked cases should check is open.',
  question: 'A question about this requirement is still open.',
};
const RELATION_TEXT: Record<GapRelation, string> = {
  'names-requirement': 'It names this requirement.', 'affects-linked-case': 'It affects a linked test case.', 'shares-source': 'It cites the same source as this requirement.',
};

export interface CoverageOptions {
  /** The run's test cases, so the reasons can say what the cases cite. */
  cases?: ReadonlyArray<{ localCaseId: string; sourceRefs: SourceRef[] }>;
  /** Review findings that concern publication only (duplicate comparison). They are not shown in Review, so they are not shown here. */
  hiddenFindingIds?: readonly string[];
}

export function deriveCoverage(analysis: Analysis, requirementMap: unknown, gaps: readonly GapView[], options: CoverageOptions = {}): CoverageView {
  const parsed = RequirementMap.safeParse(requirementMap);
  const unlinked = gaps.filter((g) => g.status !== 'resolved' && g.relatedTargetIds.length === 0).length;
  if (!parsed.success) return { available: false, reason: 'The stored requirement-to-case map could not be read, so coverage is not shown rather than guessed.', rows: [], summary: { total: 0, covered: 0, notConfirmed: 0, uncovered: 0, percent: null }, unlinkedUnresolvedGaps: unlinked };
  const text = new Map<string, string>([...analysis.requirements.map((r): [string, string] => [r.localId, r.text]), ...analysis.scenarios.map((s): [string, string] => [s.scenarioId, s.title])]);
  const rows = parsed.data.targets.map((t): CoverageRow => ({
    requirementId: t.targetId, kind: t.kind, requirement: text.get(t.targetId) ?? null, inScope: t.inDenominator !== false, sources: t.sourceRefs,
    cases: t.cases.map((c) => ({ localCaseId: c.localCaseId, confirmed: c.confirmed ?? null, blocked: c.blocked === true, assumptionDependent: c.assumptionDependent === true })),
    uncertain: t.uncertain === true, status: 'uncovered', gaps: [], remaining: [], statusUnchangedBecause: null,
    pendingGapIds: gaps.filter((g) => g.status !== 'resolved' && g.relatedTargetIds.includes(t.targetId)).map((g) => g.gapId),
  }));
  const byId = new Map(parsed.data.targets.map((x) => [x.targetId, x]));
  for (const r of rows) {
    const raw = byId.get(r.requirementId)!;
    const corroborated = raw.cases.some((c) => c.corroboration != null);
    const verdictUncovered = raw.claimedStatus === 'uncovered' || raw.reviewStatus === 'uncovered';
    r.status = !r.inScope ? 'out-of-scope' : corroborated && !verdictUncovered ? 'covered' : r.cases.length > 0 ? 'not-confirmed' : 'uncovered';
    if (r.status !== 'not-confirmed' && r.status !== 'uncovered') continue;

    // Why it is not covered: only stored evidence, never an answer.
    const ids = r.cases.map((c) => c.localCaseId);
    if (r.cases.length === 0) r.remaining.push('No test case is linked to it.');
    else if (!corroborated) {
      const cited = (options.cases ?? []).filter((c) => ids.includes(c.localCaseId))
        .flatMap((c) => c.sourceRefs.filter((x) => raw.sourceRefs.some((y) => y.workItemId === x.workItemId && y.field === x.field)).map((x) => x.section)).filter((s): s is string => s !== null);
      const own = [...new Set(raw.sourceRefs.map((x) => (x.section ? `${x.field} / ${x.section}` : x.field)))].join(', ');
      r.remaining.push(`None of the linked cases (${ids.join(', ')}) cites the requirement's own source (${own}) exactly${cited.length > 0 ? `; they cite ${[...new Set(cited)].map((s) => `"${s}"`).join(', ')}` : ''}.`);
    }
    if (raw.claimedStatus === 'uncovered') r.remaining.push("The pipeline's own coverage claim says it is uncovered.");
    if (raw.reviewStatus === 'uncovered') r.remaining.push('The independent review says it is uncovered.');
    const dependent = r.cases.filter((c) => c.assumptionDependent).map((c) => c.localCaseId);
    const blocked = r.cases.filter((c) => c.blocked).map((c) => c.localCaseId);
    if (dependent.length > 0) r.remaining.push(`${dependent.join(', ')} depend${dependent.length === 1 ? 's' : ''} on an unconfirmed assumption; an answer does not edit a case.`);
    if (blocked.length > 0) r.remaining.push(`${blocked.join(', ')} ${blocked.length === 1 ? 'is' : 'are'} blocked.`);

    // Related gaps: they name the requirement, affect a linked case, or cite the same source.
    const hidden = new Set(options.hiddenFindingIds ?? []);
    for (const g of gaps) {
      if (g.findingId !== null && (hidden.has(g.findingId) || g.classification === 'duplicate')) continue;
      const relations: GapRelation[] = [];
      if (g.relatedTargetIds.includes(r.requirementId)) relations.push('names-requirement');
      if (g.affectedCaseIds.some((c) => ids.includes(c))) relations.push('affects-linked-case');
      if (g.sourceRefs.some((x) => raw.sourceRefs.some((y) => sameSource(x, y)))) relations.push('shares-source');
      if (relations.length === 0) continue;
      const consequence = g.testData === 1 ? 'It needs test data to execute the cases; that concerns running them, not how they map to the requirement.' : KIND_CONSEQUENCE[g.kind];
      r.gaps.push({
        gapId: g.gapId, kind: g.kind, relations, explanation: `${relations.map((x) => RELATION_TEXT[x]).join(' ')} ${consequence}`,
        gapStatus: g.answer !== null || g.status === 'resolved' ? 'answered' : 'open', testData: g.testData, testDataIds: [...g.testDataIds],
      });
    }
    const answered = r.gaps.filter((g) => g.gapStatus === 'answered');
    if (answered.length > 0 && r.remaining.length > 0) r.statusUnchangedBecause = r.remaining.join(' ');
  }
  const scoped = rows.filter((r) => r.inScope);
  const covered = scoped.filter((r) => r.status === 'covered').length;
  const count = (s: CoverageRow['status']): number => scoped.filter((r) => r.status === s).length;
  return { available: true, reason: null, rows, summary: { total: scoped.length, covered, notConfirmed: count('not-confirmed'), uncovered: count('uncovered'), percent: scoped.length ? Math.round((covered / scoped.length) * 100) : null }, unlinkedUnresolvedGaps: unlinked };
}
