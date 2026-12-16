import { Analysis, type Statement } from '../schemas/analysis';
import type { Dossier } from '../schemas/dossier';
import { isFetched, sourceRefChecker, zodIssues, type ValidationIssue } from './refs';

export type { ValidationIssue } from './refs';

export interface AnalysisValidation {
  valid: boolean;
  analysis: Analysis | null;
  issues: ValidationIssue[];
}

const normalizeTitle = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/**
 * Validates the agent's structured analysis: schema first, then every reference against the
 * deterministically harvested dossier. Passing validation does not prove the analysis is complete.
 */
export function validateAnalysis(raw: unknown, dossier: Dossier): AnalysisValidation {
  const issues: ValidationIssue[] = [];
  const parsed = Analysis.safeParse(raw);
  if (!parsed.success) return { valid: false, analysis: null, issues: zodIssues(parsed.error) };
  const analysis = parsed.data;
  const fetched = (id: number): boolean => isFetched(dossier, id);

  if (analysis.rootId !== dossier.rootId) {
    issues.push({ severity: 'error', path: 'rootId', message: `Analysis rootId ${analysis.rootId} does not match requested story ${dossier.rootId}.` });
  }
  if (analysis.rootRevision !== dossier.rootRevision) {
    issues.push({ severity: 'warning', path: 'rootRevision', message: `Analysis revision ${analysis.rootRevision} differs from retrieved revision ${dossier.rootRevision}.` });
  }

  const checkRef = sourceRefChecker(dossier, issues);

  const checkStatement = (s: Statement, where: string): void => {
    if ((s.classification === 'explicit' || s.classification === 'derived') && s.sourceRefs.length === 0) {
      issues.push({ severity: 'error', path: where, message: `${s.classification} statement has no source reference.` });
    }
    s.sourceRefs.forEach((r, i) => checkRef(r, `${where}.sourceRefs[${i}]`));
  };

  checkStatement(analysis.businessObjective, 'businessObjective');
  const statementLists = ['currentBehavior', 'requestedBehavior', 'inScope', 'outOfScope', 'dependencies', 'impactedAreas', 'regressionRisks', 'assumptions', 'unknowns'] as const;
  for (const key of statementLists) analysis[key].forEach((s, i) => checkStatement(s, `${key}[${i}]`));

  // Scenarios: unique IDs, sourced, and every scenario extracted from root AC must be present.
  const scenarioIds = new Set<string>();
  analysis.scenarios.forEach((s, i) => {
    if (scenarioIds.has(s.scenarioId)) issues.push({ severity: 'error', path: `scenarios[${i}]`, message: `Duplicate scenario ID ${s.scenarioId}.` });
    scenarioIds.add(s.scenarioId);
    if (s.sourceRefs.length === 0) issues.push({ severity: 'error', path: `scenarios[${i}]`, message: 'Scenario has no source reference.' });
    s.sourceRefs.forEach((r, j) => checkRef(r, `scenarios[${i}].sourceRefs[${j}]`));
  });
  const analysisTitles = analysis.scenarios.map((s) => normalizeTitle(s.title));
  for (const extracted of dossier.rootScenarios) {
    const wanted = normalizeTitle(extracted.title);
    if (!analysisTitles.some((t) => t === wanted || t.includes(wanted) || wanted.includes(t))) {
      issues.push({ severity: 'error', path: 'scenarios', message: `Root acceptance-criteria scenario ${extracted.ordinal} "${extracted.title}" is missing from the analysis.` });
    }
  }
  if (dossier.rootScenarios.length > 0 && analysis.scenarios.length !== dossier.rootScenarios.length) {
    issues.push({ severity: 'warning', path: 'scenarios', message: `Analysis lists ${analysis.scenarios.length} scenarios; ${dossier.rootScenarios.length} were extracted from the root acceptance criteria.` });
  }

  const requirementIds = new Set<string>();
  analysis.requirements.forEach((r, i) => {
    const where = `requirements[${i}]`;
    if (requirementIds.has(r.localId)) issues.push({ severity: 'error', path: where, message: `Duplicate requirement ID ${r.localId}.` });
    requirementIds.add(r.localId);
    if ((r.classification === 'explicit' || r.classification === 'derived') && r.sourceRefs.length === 0) {
      issues.push({ severity: 'error', path: where, message: `${r.classification} requirement ${r.localId} has no source reference.` });
    }
    r.sourceRefs.forEach((ref, j) => checkRef(ref, `${where}.sourceRefs[${j}]`));
    for (const sid of r.scenarioIds) {
      if (!scenarioIds.has(sid)) issues.push({ severity: 'error', path: where, message: `Requirement ${r.localId} references unknown scenario ${sid}.` });
    }
  });
  if (analysis.requirements.length === 0) issues.push({ severity: 'error', path: 'requirements', message: 'No requirements were produced.' });

  analysis.conflicts.forEach((c, i) => c.sourceRefs.forEach((r, j) => checkRef(r, `conflicts[${i}].sourceRefs[${j}]`)));

  const knownCases = new Set(dossier.existingCoverage.map((c) => c.testCaseId));
  analysis.existingCoverage.forEach((c, i) => {
    if (!knownCases.has(c.testCaseId)) {
      issues.push({ severity: 'error', path: `existingCoverage[${i}]`, message: `Test case ${c.testCaseId} was not found linked to the story or in a listed suite.` });
    }
    for (const sid of c.coversScenarioIds) {
      if (!scenarioIds.has(sid)) issues.push({ severity: 'error', path: `existingCoverage[${i}]`, message: `Coverage references unknown scenario ${sid}.` });
    }
  });
  for (const linked of dossier.existingCoverage.filter((c) => c.linkedToRoot)) {
    if (!analysis.existingCoverage.some((c) => c.testCaseId === linked.testCaseId)) {
      issues.push({ severity: 'warning', path: 'existingCoverage', message: `Linked test case ${linked.testCaseId} is not assessed in the analysis.` });
    }
  }

  const suites = new Map(dossier.suites.map((s) => [s.suiteId, s]));
  analysis.suiteCandidates.forEach((s, i) => {
    const suite = suites.get(s.suiteId);
    if (!suite) issues.push({ severity: 'error', path: `suiteCandidates[${i}]`, message: `Suite ${s.suiteId} was not listed in this run.` });
    else if (suite.suiteType && suite.suiteType !== 'StaticTestSuite') {
      issues.push({ severity: 'warning', path: `suiteCandidates[${i}]`, message: `Suite ${s.suiteId} is a ${suite.suiteType}; it is not a writable static suite.` });
    }
  });

  const searchIds = new Set(dossier.searchCandidates.map((c) => c.id));
  analysis.relatedContext.forEach((r, i) => {
    if (fetched(r.workItemId)) return;
    if (searchIds.has(r.workItemId)) {
      issues.push({ severity: 'warning', path: `relatedContext[${i}]`, message: `Work item ${r.workItemId} is only a wider-search candidate (title only, not fetched); treat its relevance as inferred.` });
    } else {
      issues.push({ severity: 'error', path: `relatedContext[${i}]`, message: `Related work item ${r.workItemId} was not retrieved.` });
    }
  });

  // Clarification questions: unique IDs, known related IDs, and wording a QA engineer can read (no internal terms or IDs).
  const known = new Set([...analysis.requirements.map((r) => r.localId), ...analysis.scenarios.map((s) => s.scenarioId)]);
  const seen = new Set<string>();
  (analysis.questions ?? []).forEach((q, i) => {
    const where = `questions[${i}]`;
    if (seen.has(q.questionId)) issues.push({ severity: 'error', path: where, message: `Duplicate question ID ${q.questionId}.` });
    seen.add(q.questionId);
    for (const id of q.relatedIds) if (!known.has(id)) issues.push({ severity: 'error', path: where, message: `Question ${q.questionId} relates to unknown ${id}.` });
    const term = INTERNAL_TERMS.exec(`${q.question} ${q.why}`);
    if (term) issues.push({ severity: 'error', path: where, message: `Question ${q.questionId} uses an internal term (${term[0]}); ask it in everyday QA language.` });
  });

  return { valid: !issues.some((i) => i.severity === 'error'), analysis, issues };
}

/** Words that mean something to the pipeline, not to the person who answers: they must not appear in a question. */
const INTERNAL_TERMS = /\b(JSON|schema|sourceRef|StructuredOutput|classification|LLM|REQ-\d+|SCN-\d+|dossier)\b/i;
