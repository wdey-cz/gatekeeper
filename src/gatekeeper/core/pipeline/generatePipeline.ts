import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { harvestDossier } from '../ado/harvest';
import { AdoProjectError } from '../adoTargets';
import { freezeRunResources, rootProjectProblem, type AnalyzeDeps } from '../analyze';
import type { GatekeeperConfig } from '../config';
import { buildCoverageMatrix } from '../generate/coverage';
import { buildSourcePack, coverageTargets, SourcePackError, type SourcePack } from '../generate/sourcePack';
import type { StoryInput } from '../input';
import { buildTraceability, buildTraceabilityTargets, readCoverageFile } from '../output/traceability';
import { renderReport } from '../output/render';
import { renderTestDesignReport, type StageLine } from '../output/renderCases';
import { fetchSystemPrompt, generationPrompt, generationSystemPrompt, planPrompt, planSystemPrompt, projectBlock, reviewPrompt, reviewSystemPrompt, skillPrompt, type RepairInput } from '../prompt';
import { promptProjectContext } from '../../projects/context';
import { ChunkBudgetError } from '../resources/documents/retrieve';
import { ResourceError } from '../resources/service';
import type { ResourceSnapshot } from '../resources/schema';
import { evidenceEntries, RESOURCE_SYSTEM_LINE, resourcePromptBlock, withRetrieval } from '../resources/snapshot';
import { runClaude, type ClaudeRunOutcome, type RuntimeFailure } from '../runtime/claude';
import { resolveClaudeExecutable } from '../runtime/executable';
import { analysisJsonSchema, type Analysis } from '../schemas/analysis';
import type { Dossier } from '../schemas/dossier';
import { reviewJsonSchema, type Review } from '../schemas/review';
import { testDesignJsonSchema, type TestDesign } from '../schemas/testDesign';
import { validateAnalysis } from '../validation/analysis';
import { validateReview } from '../validation/review';
import { CURRENT_COVERAGE_RULES, validateTestDesign, type TestDesignValidation } from '../validation/testDesign';
import type { ValidationIssue } from '../validation/refs';
import { sumCalls, sumUsage } from './accounting';
import { AnswerError, annotateQuestions, answersBlock, bindAnswers } from './questions';
import { designClarificationsBlock, type ClarificationContext } from '../review/clarifications';
import { PipelineRunStore, PipelineStoreError, type LogLine } from './runStore';
import type { RunRecord, RunRequest, StageId } from './stages';
import { PIPELINE_STAGES } from './stages';
import {
  dossierPack, fetchJsonSchema, fetchNotes, validateStageData,
  type BoundAnswer, type FetchData, type LibraryAnalysisData, type OpenQuestion, type PlanData, type TestGenerationData, type TraceabilityData,
} from './stageData';
import type { TokenUsage } from '../runtime/stream';

/**
 * The Generate pipeline: five stages run in order, each stored in the run folder (see runStore.ts), each starting only from the
 * verified output of the stage before it.
 *
 *   fetch             read-only Azure DevOps session; the story and its connected tickets, and the frozen resources
 *   plan              tool-less session; the requirement analysis, and questions only when a person has to decide
 *   library_analysis  deterministic; which project knowledge applies, and what each open question might match
 *   traceability      deterministic; the requirements and scenarios the cases have to cover, and the Azure DevOps links
 *   test_generation   tool-less sessions; the cases (with bounded repair), the independent review, coverage and the case map
 *
 * A run is complete only when all five stages are. Questions stop the run at library_analysis (`needs_input`); the answers go to a
 * retry of `plan`, and fetch is never repeated. A failure stops at the failing stage; a retry resumes there. Nothing here writes
 * to Azure DevOps or executes a test.
 */

export type PipelineCommand = 'generate' | 'sm1';
export type GenerateStatus = 'complete' | 'incomplete' | 'invalid' | 'failed' | 'needs_input';

export interface GenerateResult {
  status: GenerateStatus;
  statusReasons: string[];
  report: string;
  artifactDir: string | null;
  failure: RuntimeFailure | null;
  designIssues: ValidationIssue[];
  design: TestDesign | null;
  review: Review | null;
  resources?: { file: string; schemaVersion: string; digest: string; resources: number; excluded: number; byStage: Record<string, number> } | null;
  /** 'written' when the case-to-requirement map was stored with the cases; 'not-run' before that. */
  traceability?: 'written' | 'failed' | 'not-run';
  runId: string | null;
  runStatus: RunRecord['status'] | null;
  /** The stage that stopped the run (failed or waiting for answers), null when none did. */
  stoppedAt: StageId | null;
  /** The open questions, when the run is waiting for answers. */
  questions: OpenQuestion[];
}

export interface GenerateRunDeps extends AnalyzeDeps {
  /** Called as soon as the run exists, so the caller can show its ID while the stages work. */
  onRunCreated?: (runId: string) => void;
  /** What the user asked for (stored in run.json so a retry of an early stage needs no new request). */
  request?: RunRequest;
  /** Literal secrets that must never be written to the run folder. */
  secrets?: () => readonly string[];
  /**
   * Reads the Review clarifications of the earlier run named in the request (`clarificationsFrom`). Called once, when fetch runs; the result
   * is frozen in the fetch output. Absent: the run uses no clarifications.
   */
  clarifications?: () => ClarificationContext;
}

/** The label announced for the deterministic mapping step that follows test generation. */
export const TRACEABILITY_STAGE_LABEL = 'mapping requirements to test cases';
export const LIBRARY_STAGE_LABEL = 'referring to existing resources';
export const TARGETS_STAGE_LABEL = 'listing requirement targets';

const INVALID_CODES = new Set(['invalid-analysis', 'stale-analysis', 'design-invalid', 'review-invalid', 'invalid-output']);
const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
const count = (issues: readonly { severity: string }[], severity: 'error' | 'warning'): number => issues.filter((i) => i.severity === severity).length;
const trimIssues = (issues: readonly ValidationIssue[]): ValidationIssue[] => issues.slice(0, 30).map((i) => ({ ...i, message: i.message.slice(0, 300) }));

class StageFailure extends Error {
  constructor(readonly code: string, message: string, readonly extra: { details?: unknown; tokens?: TokenUsage | null; llmCalls?: number | null; logs?: LogLine[]; runtime?: RuntimeFailure | null; rethrow?: unknown } = {}) {
    super(message);
  }
}

interface StageOk { data: unknown; needsInput?: boolean; tokens?: TokenUsage | null; llmCalls?: number | null; logs?: LogLine[] }

interface Ctx {
  store: PipelineRunStore;
  config: GatekeeperConfig;
  deps: GenerateRunDeps;
  command: PipelineCommand;
  storyId: number;
  runId: string;
  input: StoryInput;
  now: () => Date;
  run: typeof runClaude;
  failure: StageFailure | null;
  stoppedAt: StageId | null;
}

const skillSibling = (config: GatekeeperConfig, name: string): string => path.join(path.dirname(path.dirname(config.skillPath)), name, 'SKILL.md');
const executableOf = (c: Ctx): string => c.deps.executable ?? resolveClaudeExecutable(c.config.claudePath);

/** Tokens and calls of the Claude sessions of one attempt (all added together; a value no session reported stays null). */
function usageOf(outcomes: readonly ClaudeRunOutcome[]): { tokens: TokenUsage | null; llmCalls: number | null } {
  return { tokens: sumUsage(outcomes.map((o) => o.result?.usage ?? null)), llmCalls: sumCalls(outcomes.map((o) => o.llmCalls ?? null)) };
}
const runtimeLog = (label: string, o: ClaudeRunOutcome): LogLine => ({ message: `${label}: ${o.ok ? 'ok' : `failed (${o.failure?.kind ?? 'unknown'})`}; ${o.toolCalls.length} tool call(s); ${o.process.durationMs} ms` });

function sessionFailure(code: string, label: string, outcome: ClaudeRunOutcome, use: ReturnType<typeof usageOf>): StageFailure {
  return new StageFailure(code, `${label} failed: ${outcome.failure?.message ?? outcome.failure?.kind ?? 'unknown error'}`, {
    runtime: outcome.failure, tokens: use.tokens, llmCalls: use.llmCalls,
    details: { kind: outcome.failure?.kind ?? null, stderrTail: outcome.stderrTail.trim().slice(-500) },
    logs: [runtimeLog(label, outcome)],
  });
}

// ------------------------------------------------------------------ one attempt of one stage

async function attemptStage(c: Ctx, stage: StageId, opts: { additionalInput?: unknown; rerun?: boolean }, exec: () => Promise<StageOk>): Promise<'ok' | 'needs_input' | 'failed'> {
  const { attemptId } = await c.store.beginAttempt(c.storyId, c.runId, stage, opts);
  try {
    const ok = await exec();
    await c.store.succeedAttempt(c.storyId, c.runId, stage, attemptId, {
      data: ok.data, needsInput: ok.needsInput, validate: validateStageData(stage), tokens: ok.tokens ?? null, llmCalls: ok.llmCalls ?? null, logs: ok.logs,
    });
    return ok.needsInput ? 'needs_input' : 'ok';
  } catch (error) {
    let failure: StageFailure;
    if (error instanceof StageFailure) failure = error;
    else if (error instanceof PipelineStoreError && error.code === 'invalid-output') failure = new StageFailure('invalid-output', error.message);
    else failure = new StageFailure(error instanceof AnswerError ? error.code : 'internal', error instanceof Error ? error.message : String(error), { rethrow: error });
    await c.store.failAttempt(c.storyId, c.runId, stage, attemptId, { code: failure.code, message: failure.message, details: failure.extra.details, logs: failure.extra.logs, tokens: failure.extra.tokens ?? null, llmCalls: failure.extra.llmCalls ?? null });
    c.failure = failure;
    c.stoppedAt = stage;
    if (failure.extra.rethrow) throw failure.extra.rethrow;
    return 'failed';
  }
}

// ------------------------------------------------------------------ stage executors

async function execFetch(c: Ctx): Promise<StageOk> {
  const { config, input, runId, storyId } = c;
  const startedAt = c.now();
  let snapshot: ResourceSnapshot | null;
  try {
    snapshot = freezeRunResources(config, storyId, runId, startedAt, ['analysis', 'generation', 'review'], c.deps.libraryResources);
  } catch (error) {
    throw new StageFailure('resources', error instanceof Error ? error.message : String(error), { rethrow: error instanceof ResourceError ? error : undefined });
  }
  // The chosen run's Review answers are read once, before any session, and frozen with the fetched story.
  let clarifications: ClarificationContext | undefined;
  if (c.deps.clarifications) {
    try { clarifications = c.deps.clarifications(); } catch (error) {
      throw new StageFailure('clarifications', `The Review clarifications of the chosen run cannot be read: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (clarifications.source.storyId !== storyId || clarifications.source.runId === runId) throw new StageFailure('clarifications', 'The chosen clarifications are not from an earlier run of this story.');
  }
  const outcome = await c.run({
    executable: executableOf(c),
    executablePrefixArgs: c.deps.executablePrefixArgs,
    cwd: config.repoRoot,
    prompt: [skillPrompt(skillSibling(config, 'gatekeeper-fetch'), storyId), '', ...projectBlock(promptProjectContext(config.project, 'analysis'))].join('\n'),
    appendSystemPrompt: fetchSystemPrompt(storyId, config.limits, config.target, config.project.displayName, c.deps.plan),
    jsonSchema: fetchJsonSchema(),
    model: config.model,
    timeoutMs: config.timeoutMs,
    maxBudgetUsd: config.maxBudgetUsd,
    maxMcpOutputTokens: config.maxMcpOutputTokens,
    toolProfile: 'ado-read',
    session: { stage: 'RequirementDiscovery', storyId, runId, project: input.project, toolProfile: 'ado-read' },
  });
  const use = usageOf([outcome]);
  if (!outcome.ok) throw sessionFailure('fetch-failed', 'The Azure DevOps session', outcome, use);

  const dossier = harvestDossier(outcome.toolCalls, { rootId: storyId, limits: config.limits, target: config.target, plan: c.deps.plan, retrievedAt: startedAt.toISOString(), fields: { product: config.project.fields.product, functionalArea: config.project.fields.functionalArea } });
  const wrongProject = rootProjectProblem(dossier, config);
  if (wrongProject) throw new StageFailure('ado-project-mismatch', wrongProject, { tokens: use.tokens, llmCalls: use.llmCalls, rethrow: new AdoProjectError('mismatch', wrongProject) });
  if (!dossier.completeness.rootFetched) throw new StageFailure('story-not-retrieved', `Story ${storyId} could not be read from Azure DevOps (see the logs). Nothing else was started.`, { tokens: use.tokens, llmCalls: use.llmCalls, logs: [runtimeLog('Fetch', outcome)] });
  await c.store.recordAdoProject(storyId, runId, input.project);
  const data: FetchData = { dossier, retrievalNotes: fetchNotes(outcome.result?.structuredOutput), resources: { snapshot }, ...(clarifications ? { clarifications } : {}) };
  return { data, tokens: use.tokens, llmCalls: use.llmCalls, logs: [runtimeLog('Fetch', outcome), { message: `${dossier.items.length} item(s); ${dossier.toolCalls.length} Azure DevOps tool call(s); complete: ${dossier.completeness.complete ? 'yes' : 'no'}` }, ...(clarifications ? [{ message: `${clarifications.items.length} Review clarification(s) frozen from run ${clarifications.source.runId}` }] : [])] };
}

function readFetch(c: Ctx): FetchData {
  return c.store.readStageOutput(c.storyId, c.runId, 'fetch').data as FetchData;
}

async function execPlan(c: Ctx, answers: BoundAnswer[]): Promise<StageOk> {
  const { config, input, runId, storyId } = c;
  const g = config.generation;
  const fetched = readFetch(c);
  const dossier = fetched.dossier as Dossier;
  const pack = dossierPack(dossier, { maxFieldChars: g.maxFieldChars, maxPackChars: g.maxPackChars });
  const evidence = resourcePromptBlock(evidenceEntries(fetched.resources.snapshot, 'analysis'));
  const outcome = await c.run({
    executable: executableOf(c),
    executablePrefixArgs: c.deps.executablePrefixArgs,
    cwd: config.repoRoot,
    prompt: planPrompt(skillSibling(config, 'gatekeeper-plan'), storyId, pack, promptProjectContext(config.project, 'analysis'), evidence, [...answersBlock(answers), ...designClarificationsBlock(fetched.clarifications)]),
    appendSystemPrompt: planSystemPrompt(storyId, dossier.rootRevision, config.project.displayName, answers.length > 0) + (evidence.length ? `\n${RESOURCE_SYSTEM_LINE}` : ''),
    jsonSchema: analysisJsonSchema(),
    model: config.model,
    timeoutMs: config.timeoutMs,
    maxBudgetUsd: config.maxBudgetUsd,
    maxMcpOutputTokens: config.maxMcpOutputTokens,
    toolProfile: 'none',
    maxOutputTokens: g.maxOutputTokens,
    session: { stage: 'RequirementAnalysis', storyId, runId, project: input.project, toolProfile: 'none' },
  });
  const use = usageOf([outcome]);
  if (!outcome.ok) throw sessionFailure('plan-failed', 'The requirement analysis session', outcome, use);
  const validation = validateAnalysis(outcome.result?.structuredOutput, dossier);
  if (!validation.valid || !validation.analysis) {
    throw new StageFailure('invalid-analysis', `The requirement analysis failed validation (${count(validation.issues, 'error')} error(s)).`, { details: { issues: trimIssues(validation.issues) }, tokens: use.tokens, llmCalls: use.llmCalls, logs: [runtimeLog('Plan', outcome)] });
  }
  const analysis: Analysis = validation.analysis;
  if (analysis.rootRevision !== dossier.rootRevision) {
    throw new StageFailure('stale-analysis', `The analysis is for revision ${analysis.rootRevision ?? 'null'} but the fetched story is revision ${dossier.rootRevision ?? 'null'}.`, { tokens: use.tokens, llmCalls: use.llmCalls });
  }
  // With answers the questions were asked and answered: anything the planner still asks is not asked again; it stays an unknown.
  const discarded = answers.length ? (analysis.questions ?? []).length : 0;
  const data: PlanData = {
    analysis: answers.length ? { ...analysis, questions: [] } : analysis,
    warnings: validation.issues.filter((i) => i.severity === 'warning').map((i) => ({ severity: 'warning' as const, path: i.path, message: i.message.slice(0, 300) })),
    round: answers.length ? 1 : 0, answers, questionsDiscarded: discarded,
  };
  return { data, tokens: use.tokens, llmCalls: use.llmCalls, logs: [runtimeLog('Plan', outcome), { message: `${analysis.requirements.length} requirement(s); ${analysis.scenarios.length} scenario(s); ${(data.analysis.questions ?? []).length} question(s)` }] };
}

function packOf(c: Ctx, dossier: Dossier, analysis: Analysis): { pack: SourcePack; text: string } {
  const g = c.config.generation;
  try {
    // Questions are not evidence: they are not part of the source pack (the answers reach the sessions as CLARIFICATIONS).
    const { questions: _questions, ...evidence } = analysis;
    const pack = buildSourcePack(dossier, evidence as Analysis, { maxFieldChars: g.maxFieldChars, maxPackChars: g.maxPackChars });
    return { pack, text: JSON.stringify(pack) };
  } catch (error) {
    if (error instanceof SourcePackError) throw new StageFailure('source-pack', error.message);
    throw error;
  }
}

async function execLibrary(c: Ctx): Promise<StageOk> {
  const fetched = readFetch(c);
  const plan = c.store.readStageOutput(c.storyId, c.runId, 'plan').data as PlanData;
  const dossier = fetched.dossier as Dossier;
  c.deps.onStage?.(LIBRARY_STAGE_LABEL);
  let snapshot = fetched.resources.snapshot;
  const { text } = packOf(c, dossier, plan.analysis);
  if (snapshot) {
    try { snapshot = withRetrieval(snapshot, text); } catch (error) {
      if (error instanceof ChunkBudgetError) throw new StageFailure('resource-budget', error.message);
      throw error;
    }
  }
  const entries = snapshot?.resources ?? [];
  const questions = annotateQuestions(plan.analysis.questions ?? [], entries);
  const data: LibraryAnalysisData = {
    questions,
    knowledge: entries.map((e) => ({ resourceId: e.resourceId, title: e.title.slice(0, 400), type: e.type.slice(0, 40), scope: (e as { scope?: string }).scope ?? null, chars: e.text.length, stages: [...e.stages] })),
    excluded: (snapshot?.excluded ?? []).map((x) => ({ resourceId: x.resourceId, revision: x.revision, reason: x.reason.slice(0, 400) })),
    retrieval: snapshot?.retrieval,
  };
  return { data, needsInput: questions.length > 0, llmCalls: 0, logs: [{ message: `${entries.length} knowledge entr${entries.length === 1 ? 'y' : 'ies'}; ${questions.length} open question(s)` }] };
}

async function execTraceability(c: Ctx): Promise<StageOk> {
  c.deps.onStage?.(TARGETS_STAGE_LABEL);
  const fetched = readFetch(c);
  const plan = c.store.readStageOutput(c.storyId, c.runId, 'plan').data as PlanData;
  const data: TraceabilityData = buildTraceabilityTargets(fetched.dossier as Dossier, plan.analysis, CURRENT_COVERAGE_RULES);
  return { data, llmCalls: 0, logs: [{ message: `${data.targets.length} target(s); ${data.ado.linkedItems.length} linked item(s)` }] };
}

async function execGeneration(c: Ctx): Promise<StageOk> {
  const { config, input, runId, storyId } = c;
  const g = config.generation;
  const fetched = readFetch(c);
  const dossier = fetched.dossier as Dossier;
  const plan = c.store.readStageOutput(c.storyId, c.runId, 'plan').data as PlanData;
  const lib = c.store.readStageOutput(c.storyId, c.runId, 'library_analysis').data as LibraryAnalysisData;
  const analysis = plan.analysis;
  const { pack, text: packText } = packOf(c, dossier, analysis);
  const snapshot: ResourceSnapshot | null = fetched.resources.snapshot ? { ...fetched.resources.snapshot, ...(lib.retrieval ? { retrieval: lib.retrieval } : {}) } : null;
  const designEvidence = resourcePromptBlock(evidenceEntries(snapshot, 'generation'));
  const evidenceLine = designEvidence.length ? `\n${RESOURCE_SYSTEM_LINE}` : '';
  const clarifications = [...answersBlock(plan.answers), ...designClarificationsBlock(fetched.clarifications)];
  const executable = executableOf(c);
  const outcomes: ClaudeRunOutcome[] = [];
  const logs: LogLine[] = [];
  const attempts: TestGenerationData['attempts'] = [];
  let designValidation: TestDesignValidation | null = null;
  let repair: RepairInput | undefined;
  const fail = (code: string, message: string, details?: unknown, runtime: RuntimeFailure | null = null): StageFailure => {
    const use = usageOf(outcomes);
    return new StageFailure(code, message, { details, tokens: use.tokens, llmCalls: use.llmCalls, logs, runtime });
  };

  for (let attempt = 0; attempt <= g.maxRepairAttempts; attempt += 1) {
    const outcome = await c.run({
      executable, executablePrefixArgs: c.deps.executablePrefixArgs, cwd: config.repoRoot,
      prompt: generationPrompt(g.generateSkillPath, storyId, pack, repair, promptProjectContext(config.project, 'design'), designEvidence, clarifications),
      appendSystemPrompt: generationSystemPrompt(storyId, dossier.rootRevision, g.maxTestCases, g.allowTicketValues, config.project.displayName) + evidenceLine,
      jsonSchema: testDesignJsonSchema(), model: config.model, timeoutMs: config.timeoutMs, maxBudgetUsd: g.generateBudgetUsd, maxMcpOutputTokens: config.maxMcpOutputTokens,
      toolProfile: 'none', maxOutputTokens: g.maxOutputTokens,
      session: { stage: repair ? 'TestRepair' : 'TestGeneration', storyId, runId, project: input.project, toolProfile: 'none', attempt: attempt + 1 },
    });
    outcomes.push(outcome);
    logs.push(runtimeLog(repair ? `Test design repair ${attempt}` : 'Test design', outcome));
    if (!outcome.ok) throw fail('design-session-failed', `The test design session failed: ${outcome.failure?.message ?? outcome.failure?.kind ?? 'unknown error'}`, { kind: outcome.failure?.kind ?? null, stderrTail: outcome.stderrTail.trim().slice(-500) }, outcome.failure);
    designValidation = validateTestDesign(outcome.result?.structuredOutput, { dossier, analysis, maxTestCases: g.maxTestCases, allowTicketValues: g.allowTicketValues, coverageRules: CURRENT_COVERAGE_RULES });
    attempts.push({ attempt: attempt + 1, repair: repair !== undefined, valid: designValidation.valid, errors: count(designValidation.issues, 'error'), warnings: count(designValidation.issues, 'warning') });
    if (designValidation.valid) break;
    repair = { previousOutput: outcome.result?.structuredOutput, issues: designValidation.issues };
  }
  if (!designValidation?.valid || !designValidation.design) {
    throw fail('design-invalid', `The test design failed validation after ${attempts.length} attempt(s) (${g.maxRepairAttempts} repair(s) allowed).`, { issues: trimIssues(designValidation?.issues ?? []) });
  }
  const design = designValidation.design;

  const reviewOutcome = await c.run({
    executable, executablePrefixArgs: c.deps.executablePrefixArgs, cwd: config.repoRoot,
    prompt: reviewPrompt(g.reviewSkillPath, storyId, pack, design, designValidation.issues.filter((i) => i.severity === 'warning'), promptProjectContext(config.project, 'review'), designEvidence, clarifications),
    appendSystemPrompt: reviewSystemPrompt(storyId, config.project.displayName) + evidenceLine,
    jsonSchema: reviewJsonSchema(), model: config.model, timeoutMs: config.timeoutMs, maxBudgetUsd: g.reviewBudgetUsd, maxMcpOutputTokens: config.maxMcpOutputTokens,
    toolProfile: 'none', maxOutputTokens: g.maxOutputTokens,
    session: { stage: 'TestReview', storyId, runId, project: input.project, toolProfile: 'none' },
  });
  outcomes.push(reviewOutcome);
  logs.push(runtimeLog('Independent review', reviewOutcome));
  if (!reviewOutcome.ok) throw fail('review-failed', `The independent review session failed: ${reviewOutcome.failure?.message ?? reviewOutcome.failure?.kind ?? 'unknown error'}`, { kind: reviewOutcome.failure?.kind ?? null, stderrTail: reviewOutcome.stderrTail.trim().slice(-500) }, reviewOutcome.failure);
  const reviewValidation = validateReview(reviewOutcome.result?.structuredOutput, { dossier, analysis, design });
  // Strict completion: cases without a valid independent review never become available to Review. Open findings are fine.
  if (!reviewValidation.valid || !reviewValidation.review) throw fail('review-invalid', 'The independent review output failed validation, so the cases cannot be used yet.', { issues: trimIssues(reviewValidation.issues) });
  const review = reviewValidation.review;

  c.deps.onStage?.(TRACEABILITY_STAGE_LABEL);
  const coverage = buildCoverageMatrix(dossier, analysis, design, review);
  const requirementMap = buildTraceability({
    project: config.project.id, storyId, runId, recordedAt: c.now().toISOString(), analysis, design, review,
    manifest: { stages: { generate: { coverageRules: CURRENT_COVERAGE_RULES } } }, coverage: readCoverageFile(coverage), inputs: {},
  });
  const statusReasons: string[] = [];
  if (!dossier.completeness.complete) statusReasons.push('requirement dossier incomplete (some connected items could not be read)');
  const major = review.findings.filter((f) => f.severity === 'major').length;
  if (major > 0) statusReasons.push(`independent review reported ${major} major finding(s); human review required`);

  const data: TestGenerationData = {
    design, designWarnings: designValidation.issues.filter((i) => i.severity === 'warning').map((i) => ({ severity: 'warning' as const, path: i.path, message: i.message.slice(0, 300) })),
    attempts, review, reviewWarnings: reviewValidation.issues.filter((i) => i.severity === 'warning').map((i) => ({ severity: 'warning' as const, path: i.path, message: i.message.slice(0, 300) })),
    coverage: JSON.parse(JSON.stringify(coverage)) as TestGenerationData['coverage'], requirementMap, coverageRules: CURRENT_COVERAGE_RULES, rootRevision: dossier.rootRevision, statusReasons,
    sourcePack: { schemaVersion: pack.schemaVersion, sha256: sha256(packText), chars: packText.length, limitations: pack.limitations },
  };
  const use = usageOf(outcomes);
  return { data, tokens: use.tokens, llmCalls: use.llmCalls, logs };
}

// ------------------------------------------------------------------ the driver

export function makeRunStore(config: GatekeeperConfig, deps: GenerateRunDeps): PipelineRunStore {
  return new PipelineRunStore({ artifactRoot: config.artifactRoot, projectId: config.project.id }, { now: deps.now, secrets: deps.secrets });
}

/** The answers given to the most recent plan attempt that received any (used when a plan retry follows a failed one). */
function lastGivenAnswers(store: PipelineRunStore, record: RunRecord): BoundAnswer[] {
  for (const a of [...record.stages.plan.attempts].reverse()) {
    if (!a.input) continue;
    try {
      const file = path.join(store.runDirPath(record.storyId, record.runId), ...a.input.split('/'));
      if (!existsSync(file)) continue;
      const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown;
      if (Array.isArray(raw)) return raw as BoundAnswer[];
    } catch { /* an unreadable answers file is treated as no answers */ }
  }
  return [];
}

async function drive(c: Ctx, givenAnswers: unknown): Promise<void> {
  const { store } = c;
  let answers: BoundAnswer[] | null = null;
  const initial = store.readRun(c.storyId, c.runId);
  // Answers: bound to the questions the run is waiting on, then given to a new attempt of the plan stage.
  if (givenAnswers !== undefined) {
    if (initial.stages.library_analysis.status !== 'needs_input') throw new PipelineStoreError('invalid-state', 'This run has no open questions, so there is nothing to answer.');
    const open = (store.readPendingOutput(c.storyId, c.runId, 'library_analysis').data as LibraryAnalysisData).questions;
    answers = bindAnswers(open, givenAnswers);
  } else if (initial.stages.library_analysis.status === 'needs_input') {
    throw new PipelineStoreError('invalid-state', 'This run is waiting for answers to its questions. Answer them to continue.');
  }

  for (const stage of PIPELINE_STAGES) {
    const record = store.readRun(c.storyId, c.runId);
    const status = record.stages[stage].status;
    if (stage === 'plan' && answers) {
      // New answers: the plan is written again (fetch is not repeated); everything after it is rebuilt from the new plan.
      const r = await attemptStage(c, 'plan', { additionalInput: answers, rerun: status === 'completed' }, () => execPlan(c, answers!));
      if (r !== 'ok') return;
      continue;
    }
    if (status === 'completed') continue;
    let result: 'ok' | 'needs_input' | 'failed';
    switch (stage) {
      case 'fetch': result = await attemptStage(c, stage, {}, () => execFetch(c)); break;
      case 'plan': { const prior = lastGivenAnswers(store, record); result = await attemptStage(c, stage, prior.length ? { additionalInput: prior } : {}, () => execPlan(c, prior)); break; }
      case 'library_analysis': result = await attemptStage(c, stage, {}, () => execLibrary(c)); break;
      case 'traceability': result = await attemptStage(c, stage, {}, () => execTraceability(c)); break;
      case 'test_generation': result = await attemptStage(c, stage, {}, () => execGeneration(c)); break;
    }
    if (result === 'needs_input') { c.stoppedAt = stage; return; }
    if (result === 'failed') return;
  }
}

function buildResult(c: Ctx): GenerateResult {
  const { store, storyId, runId } = c;
  const record = store.readRun(storyId, runId);
  const dir = store.runDirPath(storyId, runId);
  const statusOf = (): GenerateStatus => {
    if (record.status === 'needs_input') return 'needs_input';
    if (record.status === 'completed') return 'complete';
    return c.failure && INVALID_CODES.has(c.failure.code) ? 'invalid' : 'failed';
  };
  const out = (stage: StageId): unknown | null => {
    try { return store.readStageOutput(storyId, runId, stage).data; } catch { return null; }
  };
  const fetched = out('fetch') as FetchData | null;
  const plan = out('plan') as PlanData | null;
  const generated = out('test_generation') as TestGenerationData | null;
  let questions: OpenQuestion[] = [];
  if (record.stages.library_analysis.status === 'needs_input') {
    try { questions = (store.readPendingOutput(storyId, runId, 'library_analysis').data as LibraryAnalysisData).questions; } catch { /* shown as no questions; the run still reports needs_input */ }
  }
  let status = statusOf();
  const reasons: string[] = [...(generated?.statusReasons ?? [])];
  if (status === 'complete' && reasons.length) status = 'incomplete';
  if (status === 'needs_input') reasons.push(`${questions.length} question(s) need your answers before test cases can be generated`);
  if (status === 'failed' || status === 'invalid') {
    const failedStage = PIPELINE_STAGES.find((s) => record.stages[s].status === 'failed') ?? c.stoppedAt;
    reasons.push(`${failedStage ?? 'a stage'} failed: ${c.failure?.message ?? record.stages[failedStage ?? 'fetch'].attempts.at(-1)?.error?.message ?? 'see the run logs'}`);
  }

  let report = '';
  if (fetched && plan) {
    const dossier = fetched.dossier as Dossier;
    if (c.command === 'sm1') {
      report += renderReport(dossier, plan.analysis, [], {
        storyId, runId, status: record.status, model: null, durationMs: record.stages.plan.executionMs, numTurns: null, costUsd: null,
        toolCallCount: dossier.toolCalls.length, permissionDenials: 0, artifactDir: dir,
      });
    } else {
      report += [`# Analysis: #${dossier.rootId}`, '', `- Connected items: ${dossier.items.length}; ADO tool calls: ${dossier.toolCalls.length}; dossier complete: ${dossier.completeness.complete ? 'yes' : 'no'}`, ''].join('\n');
    }
  }
  if (generated && fetched && plan) {
    const stages: StageLine[] = PIPELINE_STAGES.map((s) => ({ label: s, status: record.stages[s].status, model: null, durationMs: record.stages[s].executionMs, costUsd: null }));
    report += `\n${renderTestDesignReport({
      dossier: fetched.dossier as Dossier, targets: coverageTargets(plan.analysis), design: generated.design, designValid: true, designIssues: generated.designWarnings as ValidationIssue[],
      coverage: generated.coverage as never, review: generated.review, reviewStatus: 'complete', reviewIssues: generated.reviewWarnings as ValidationIssue[], packLimitations: generated.sourcePack.limitations,
      run: { storyId, runId, status, statusReasons: reasons, stages, artifactDir: dir },
    })}`;
  }
  if (status === 'needs_input') report += `\n## Questions\n\n${questions.map((q) => `- ${q.questionId}: ${q.question}`).join('\n')}\n`;
  if (status === 'failed' || status === 'invalid') report += `\n## Run stopped\n\n${reasons.map((r) => `- ${r}`).join('\n')}\n`;

  return {
    status, statusReasons: reasons, report, artifactDir: dir, failure: c.failure?.extra.runtime ?? null, designIssues: (generated?.designWarnings ?? []) as ValidationIssue[],
    design: generated?.design ?? null, review: generated?.review ?? null,
    resources: fetched?.resources.snapshot ? { file: 'resources-snapshot.json', schemaVersion: fetched.resources.snapshot.schemaVersion, digest: fetched.resources.snapshot.digest, resources: fetched.resources.snapshot.resources.length, excluded: fetched.resources.snapshot.excluded.length, byStage: Object.fromEntries(fetched.resources.snapshot.stagesRun.map((s) => [s, fetched.resources!.snapshot!.resources.filter((e) => e.stages.includes(s)).length])) } : null,
    traceability: generated ? 'written' : 'not-run', runId, runStatus: record.status, stoppedAt: c.stoppedAt, questions,
  };
}

function context(store: PipelineRunStore, config: GatekeeperConfig, deps: GenerateRunDeps, command: PipelineCommand, input: StoryInput, runId: string): Ctx {
  return { store, config, deps, command, storyId: input.storyId, runId, input, now: deps.now ?? (() => new Date()), run: deps.run ?? runClaude, failure: null, stoppedAt: null };
}

/** Starts a new run of the pipeline for one story and drives it until it completes, fails or needs answers. */
export async function startGenerateRun(input: StoryInput, config: GatekeeperConfig, command: PipelineCommand, deps: GenerateRunDeps = {}): Promise<GenerateResult> {
  const store = makeRunStore(config, deps);
  const record = await store.createRun({ storyId: input.storyId, adoProject: null, request: deps.request ?? { input: String(input.storyId), resources: {} } });
  deps.onRunCreated?.(record.runId);
  const c = context(store, config, deps, command, input, record.runId);
  return store.runExclusive(input.storyId, record.runId, async () => {
    await drive(c, undefined);
    return buildResult(c);
  });
}

/**
 * Continues an existing run: the first stage that has not completed runs again (a failed stage), or, when the run is waiting for
 * answers, the plan is written again with them. Completed stages are verified and reused; fetch is never repeated once it completed.
 */
export async function retryGenerateRun(storyId: number, runId: string, config: GatekeeperConfig, command: PipelineCommand, deps: GenerateRunDeps = {}, answers?: unknown): Promise<GenerateResult> {
  const store = makeRunStore(config, deps);
  const record = store.readRun(storyId, runId);
  if (record.status === 'completed') throw new PipelineStoreError('invalid-state', `Run ${runId} is already complete; there is nothing to retry.`);
  const input: StoryInput = { storyId, source: 'id', project: record.adoProject ?? config.target.project };
  deps.onRunCreated?.(runId);
  const c = context(store, config, deps, command, input, runId);
  return store.runExclusive(storyId, runId, async () => {
    await drive(c, answers);
    return buildResult(c);
  });
}
