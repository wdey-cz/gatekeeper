import { createHash } from 'node:crypto';
import {
  exposedWriteTools, failureSection, freezeRunResources, runAnalyzeStage, runtimeInfo, sourceRevisions, writeAnalyzeArtifacts, writeRunSnapshot,
  type AnalyzeDeps, type AnalyzeStatus,
} from './analyze';
import { manifestResources, RESOURCE_SYSTEM_LINE, resourcePromptBlock, stageEntries } from './resources/snapshot';
import type { ManifestResources } from './resources/schema';
import type { GatekeeperConfig } from './config';
import { buildCoverageMatrix, type CoverageMatrix } from './generate/coverage';
import { buildSourcePack, coverageTargets, SourcePackError, type SourcePack } from './generate/sourcePack';
import type { StoryInput } from './input';
import { buildFetchRecord, buildPlanRecord, describeAppendixError, SessionRecorder, writeAppendixRecords } from './output/appendixArtifacts';
import { ArtifactRun, newRunId } from './output/artifacts';
import { writeTraceability } from './output/traceability';
import { renderReport } from './output/render';
import { renderTestDesignReport, type StageLine } from './output/renderCases';
import { generationPrompt, generationSystemPrompt, reviewPrompt, reviewSystemPrompt, type RepairInput } from './prompt';
import { promptProjectContext } from '../projects/context';
import { runClaude, type ClaudeRunOutcome, type RuntimeFailure } from './runtime/claude';
import { resolveClaudeExecutable } from './runtime/executable';
import { REVIEW_SCHEMA_VERSION, reviewJsonSchema, type Review } from './schemas/review';
import { TEST_DESIGN_SCHEMA_VERSION, testDesignJsonSchema, type TestDesign } from './schemas/testDesign';
import type { ValidationIssue } from './validation/refs';
import { validateReview } from './validation/review';
import { CURRENT_COVERAGE_RULES, validateTestDesign, type TestDesignValidation } from './validation/testDesign';

export const PIPELINE_MANIFEST_SCHEMA_VERSION = '1.1';

export type PipelineCommand = 'generate' | 'sm1';
export type StageStatus = 'complete' | 'invalid' | 'failed' | 'not-run';

export interface GenerateResult {
  status: AnalyzeStatus;
  statusReasons: string[];
  report: string;
  artifactDir: string | null;
  failure: RuntimeFailure | null;
  designIssues: ValidationIssue[];
  design: TestDesign | null;
  review: Review | null;
  /** R.8B-B1: the supplementary resources frozen for this run (absent or null: none applied). */
  resources?: ManifestResources | null;
}

interface Attempt {
  attempt: number;
  repair: boolean;
  outcome: ClaudeRunOutcome;
  validation: TestDesignValidation | null;
}

const count = (issues: ValidationIssue[], severity: 'error' | 'warning'): number => issues.filter((i) => i.severity === severity).length;
const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

function stageLine(label: string, status: string, outcome: ClaudeRunOutcome | null, detail?: string): StageLine {
  return {
    label,
    status,
    model: outcome?.init?.model ?? null,
    durationMs: outcome?.process.durationMs ?? null,
    costUsd: outcome?.result?.totalCostUsd ?? null,
    detail,
  };
}

/**
 * Full read-only pipeline for one story: fresh retrieval and analysis, then test design with bounded
 * repair attempts, then an independent review in a fresh tool-less Claude session. Every stage runs once
 * (plus at most `maxRepairAttempts` repairs of an invalid design). Nothing is published or executed.
 */
export async function generateForStory(input: StoryInput, config: GatekeeperConfig, command: PipelineCommand, deps: AnalyzeDeps = {}): Promise<GenerateResult> {
  const now = deps.now ?? (() => new Date());
  // Stage 2: every Claude session of this run (analysis included) is recorded for the appendix plan.
  const recorder = new SessionRecorder(now);
  const run = recorder.wrap(deps.run ?? runClaude);
  const startedAt = now();
  const runId = newRunId(startedAt);
  const executable = deps.executable ?? resolveClaudeExecutable(config.claudePath);
  const g = config.generation;
  const statusReasons: string[] = [];

  // R.8B-B1: supplementary resources are frozen once, before any session; every stage of this run uses
  // this snapshot. Generation, each repair attempt and the independent review share one evidence set.
  const snapshot = freezeRunResources(config, input.storyId, runId, startedAt, ['analysis', 'generation', 'review']);
  const designEvidence = resourcePromptBlock(stageEntries(snapshot, 'generation'));
  const evidenceLine = designEvidence.length ? `\n${RESOURCE_SYSTEM_LINE}` : '';

  // Stage 1: fresh analysis. Generation never reuses a dossier from an earlier run.
  const analyze = await runAnalyzeStage(input, config, { ...deps, run }, runId, startedAt, executable, stageEntries(snapshot, 'analysis'));
  const { dossier } = analyze;
  const analysis = analyze.validation.analysis;
  const artifacts = deps.writeArtifacts === false ? null : new ArtifactRun(config.artifactRoot, input.storyId, runId);
  artifacts?.create();
  if (artifacts) { writeAnalyzeArtifacts(artifacts, analyze); writeRunSnapshot(artifacts, snapshot); }

  let status: AnalyzeStatus = analyze.status;
  let failure: RuntimeFailure | null = analyze.outcome.failure;
  let pack: SourcePack | null = null;
  let packText = '';
  const attempts: Attempt[] = [];
  let designValidation: TestDesignValidation | null = null;
  let generateStatus: StageStatus = 'not-run';
  let reviewOutcome: ClaudeRunOutcome | null = null;
  let reviewStatus: StageStatus = 'not-run';
  let review: Review | null = null;
  let reviewIssues: ValidationIssue[] = [];
  let coverage: CoverageMatrix | null = null;
  let appendixFailure: string | null = null;
  let traceabilityFailure: string | null = null;

  if (analyze.status === 'failed' || analyze.status === 'invalid' || !analysis) {
    statusReasons.push(`analysis stage ${analyze.status}; test design not started`);
  } else if (analysis.rootRevision !== dossier.rootRevision) {
    status = 'invalid';
    statusReasons.push(`stale analysis: analysis is for revision ${analysis.rootRevision ?? 'null'} but the retrieved story is revision ${dossier.rootRevision ?? 'null'}; test design not started`);
  } else {
    if (analyze.status === 'incomplete') statusReasons.push('requirement dossier incomplete (see analysis.md)');
    try {
      pack = buildSourcePack(dossier, analysis, { maxFieldChars: g.maxFieldChars, maxPackChars: g.maxPackChars });
      packText = JSON.stringify(pack);
    } catch (error) {
      if (!(error instanceof SourcePackError)) throw error;
      status = 'failed';
      statusReasons.push(error.message);
    }
  }

  // Stage 2: generation, with bounded repair attempts for outputs that fail validation.
  if (pack) {
    let repair: RepairInput | undefined;
    for (let attempt = 0; attempt <= g.maxRepairAttempts; attempt += 1) {
      const outcome = await run({
        executable,
        executablePrefixArgs: deps.executablePrefixArgs,
        cwd: config.repoRoot,
        prompt: generationPrompt(g.generateSkillPath, input.storyId, pack, repair, promptProjectContext(config.project, 'design'), designEvidence),
        appendSystemPrompt: generationSystemPrompt(input.storyId, dossier.rootRevision, g.maxTestCases, g.allowTicketValues, config.project.displayName) + evidenceLine,
        jsonSchema: testDesignJsonSchema(),
        model: config.model,
        timeoutMs: config.timeoutMs,
        maxBudgetUsd: g.generateBudgetUsd,
        maxMcpOutputTokens: config.maxMcpOutputTokens,
        toolProfile: 'none',
        maxOutputTokens: g.maxOutputTokens,
        session: { stage: repair ? 'TestRepair' : 'TestGeneration', storyId: input.storyId, runId, project: input.project, toolProfile: 'none', attempt: attempt + 1 },
      });
      const record: Attempt = { attempt: attempt + 1, repair: repair !== undefined, outcome, validation: null };
      attempts.push(record);
      if (!outcome.ok) {
        // Runtime failures are never retried automatically.
        generateStatus = 'failed';
        failure = outcome.failure;
        status = 'failed';
        statusReasons.push(`test design session failed: ${outcome.failure?.kind ?? 'unknown'}`);
        break;
      }
      record.validation = validateTestDesign(outcome.result?.structuredOutput, { dossier, analysis: analysis!, maxTestCases: g.maxTestCases, allowTicketValues: g.allowTicketValues, coverageRules: CURRENT_COVERAGE_RULES });
      designValidation = record.validation;
      if (record.validation.valid) { generateStatus = 'complete'; break; }
      generateStatus = 'invalid';
      repair = { previousOutput: outcome.result?.structuredOutput, issues: record.validation.issues };
    }
    if (generateStatus === 'invalid') {
      status = 'invalid';
      statusReasons.push(`test design failed validation after ${attempts.length} attempt(s) (${g.maxRepairAttempts} repair(s) allowed)`);
    }
  }

  const design = designValidation?.design ?? null;

  // Stage 3: independent review in a fresh, tool-less session.
  if (pack && design && generateStatus === 'complete') {
    reviewOutcome = await run({
      executable,
      executablePrefixArgs: deps.executablePrefixArgs,
      cwd: config.repoRoot,
      prompt: reviewPrompt(g.reviewSkillPath, input.storyId, pack, design, designValidation!.issues.filter((i) => i.severity === 'warning'), promptProjectContext(config.project, 'review'), designEvidence),
      appendSystemPrompt: reviewSystemPrompt(input.storyId, config.project.displayName) + evidenceLine,
      jsonSchema: reviewJsonSchema(),
      model: config.model,
      timeoutMs: config.timeoutMs,
      maxBudgetUsd: g.reviewBudgetUsd,
      maxMcpOutputTokens: config.maxMcpOutputTokens,
      toolProfile: 'none',
      maxOutputTokens: g.maxOutputTokens,
      session: { stage: 'TestReview', storyId: input.storyId, runId, project: input.project, toolProfile: 'none' },
    });
    if (!reviewOutcome.ok) {
      reviewStatus = 'failed';
      statusReasons.push(`independent review failed: ${reviewOutcome.failure?.kind ?? 'unknown'}; cases are unreviewed`);
    } else {
      const v = validateReview(reviewOutcome.result?.structuredOutput, { dossier, analysis: analysis!, design });
      reviewIssues = v.issues;
      if (v.valid) {
        review = v.review;
        reviewStatus = 'complete';
        const major = review!.findings.filter((f) => f.severity === 'major').length;
        if (major > 0) statusReasons.push(`independent review reported ${major} major finding(s); human review required`);
      } else {
        reviewStatus = 'invalid';
        statusReasons.push('independent review output failed validation; cases are unreviewed');
      }
    }
    if (status === 'complete' && (reviewStatus !== 'complete' || statusReasons.length > 0)) status = 'incomplete';
  }
  if (design && analysis) coverage = buildCoverageMatrix(dossier, analysis, design, review);
  if (status === 'complete' && analyze.status === 'incomplete') status = 'incomplete';

  const targets = analysis ? coverageTargets(analysis) : [];
  const stages: StageLine[] = [
    stageLine('Analysis (read-only ADO)', analyze.status, analyze.outcome, `${dossier.toolCalls.length} ADO tool calls`),
    ...attempts.map((a) => stageLine(a.repair ? `Test design repair ${a.attempt - 1}` : 'Test design (tool-less)', a.outcome.ok ? (a.validation?.valid ? 'valid' : 'invalid') : 'failed', a.outcome)),
    stageLine('Independent review (fresh tool-less session)', reviewStatus, reviewOutcome),
  ];
  const lastAttempt = attempts.at(-1);
  const testDesignReport = renderTestDesignReport({
    dossier,
    targets,
    design,
    designValid: designValidation?.valid ?? false,
    designIssues: designValidation?.issues ?? [],
    coverage,
    review,
    reviewStatus,
    reviewIssues,
    packLimitations: pack?.limitations ?? [],
    run: { storyId: input.storyId, runId, status, statusReasons, stages, artifactDir: artifacts?.dir ?? null },
  });

  if (artifacts) {
    if (pack) {
      artifacts.writeJson('test-cases.json', {
        schemaVersion: TEST_DESIGN_SCHEMA_VERSION,
        stage: 'generate',
        status: generateStatus,
        valid: designValidation?.valid ?? false,
        storyId: input.storyId,
        runId,
        rootRevision: dossier.rootRevision,
        attempts: attempts.map((a) => ({ attempt: a.attempt, repair: a.repair, ok: a.outcome.ok, failure: a.outcome.failure, valid: a.validation?.valid ?? false, issues: a.validation?.issues ?? [] })),
        issues: designValidation?.issues ?? [],
        // The last output is kept even when invalid, so nothing is silently dropped.
        testDesign: design ?? lastAttempt?.outcome.result?.structuredOutput ?? null,
      });
      artifacts.write('test-cases.md', testDesignReport);
      if (coverage) artifacts.writeJson('coverage.json', coverage);
      artifacts.writeJson('review.json', {
        schemaVersion: REVIEW_SCHEMA_VERSION,
        stage: 'review',
        status: reviewStatus,
        valid: reviewStatus === 'complete',
        independent: true,
        context: 'fresh headless Claude session with no tools; input = source pack + validated test design',
        issues: reviewIssues,
        review: review ?? reviewOutcome?.result?.structuredOutput ?? null,
      });
    }
    const outcomes = [analyze.outcome, ...attempts.map((a) => a.outcome), ...(reviewOutcome ? [reviewOutcome] : [])];
    artifacts.writeJson('manifest.json', {
      schemaVersion: PIPELINE_MANIFEST_SCHEMA_VERSION,
      gatekeeperProject: config.project.id,
      command,
      stage: 'generate',
      status,
      statusReasons,
      storyId: input.storyId,
      inputSource: input.source,
      inputProject: input.project,
      runId,
      startedAt: startedAt.toISOString(),
      finishedAt: now().toISOString(),
      sourceRevisions: sourceRevisions(dossier),
      freshness: {
        dossierRetrievedAt: dossier.retrievedAt,
        reusedCachedDossier: false,
        dossierRootRevision: dossier.rootRevision,
        analysisRootRevision: analysis?.rootRevision ?? null,
        testDesignRootRevision: design?.rootRevision ?? null,
      },
      stages: {
        analyze: {
          status: analyze.status,
          runtime: runtimeInfo(analyze.outcome),
          completeness: dossier.completeness,
          validation: { errors: count(analyze.validation.issues, 'error'), warnings: count(analyze.validation.issues, 'warning') },
          warnings: dossier.retrievalWarnings,
        },
        generate: {
          status: generateStatus,
          sourcePack: pack ? { schemaVersion: pack.schemaVersion, sha256: sha256(packText), chars: packText.length, limitations: pack.limitations } : null,
          // R.7B.4: the coverage-claim rules the design was validated under (absent before R.7B.4 = 1).
          coverageRules: CURRENT_COVERAGE_RULES,
          maxRepairAttempts: g.maxRepairAttempts,
          attempts: attempts.map((a) => ({
            attempt: a.attempt,
            repair: a.repair,
            runtime: runtimeInfo(a.outcome),
            validation: a.validation ? { valid: a.validation.valid, errors: count(a.validation.issues, 'error'), warnings: count(a.validation.issues, 'warning') } : null,
          })),
          testCases: design?.testCases.length ?? 0,
        },
        review: {
          status: reviewStatus,
          runtime: reviewOutcome ? runtimeInfo(reviewOutcome) : null,
          validation: { errors: count(reviewIssues, 'error'), warnings: count(reviewIssues, 'warning') },
          findings: review ? { major: review.findings.filter((f) => f.severity === 'major').length, minor: review.findings.filter((f) => f.severity === 'minor').length, info: review.findings.filter((f) => f.severity === 'info').length } : null,
        },
      },
      cliReportedCostUsdTotal: outcomes.reduce((sum, o) => sum + (o.result?.totalCostUsd ?? 0), 0),
      adoWrites: { attempted: 0, writeToolsExposed: [...new Set(outcomes.flatMap(exposedWriteTools))] },
      adoPublication: { attempted: false },
      testExecution: { attempted: false },
      // R.8B-B1: present only when supplementary resources applied (absent on every earlier run).
      ...(snapshot ? { supplementaryResources: manifestResources(snapshot) } : {}),
      files: artifacts.files,
    });

    // Stage 2 appendix (supporting records outside the run folder). Non-fatal: a failure here never changes
    // the run status, the manifest or any canonical artifact; it is only reported.
    try {
      const ctx = { project: config.project.id, storyId: input.storyId, runId, recordedAt: now().toISOString() };
      const fetchRecord = buildFetchRecord(ctx, dossier, snapshot, artifacts.files);
      const planRecord = buildPlanRecord({ ...ctx, command, runStatus: status, calls: recorder.calls, files: artifacts.files, sourcePackSha256: pack ? sha256(packText) : null, snapshot });
      writeAppendixRecords(config.artifactRoot, input.storyId, runId, { fetch: fetchRecord, plan: planRecord });
    } catch (error) {
      appendixFailure = describeAppendixError(error);
    }
    // Stage 3: deterministic traceability, in the same appendix folder. Also non-fatal. It needs a valid design
    // (it reads the run back through the hash-verifying loader), so a failed or invalid generation has none.
    if (designValidation?.valid) {
      try {
        writeTraceability(config.artifactRoot, input.storyId, runId, { now });
      } catch (error) {
        traceabilityFailure = describeAppendixError(error);
      }
    }
  }

  const analysisReport = renderReport(dossier, analysis, analyze.validation.issues, analyze.summary) + failureSection(analyze.outcome, 'Analysis runtime failure');
  const analysisBrief = [
    `# SM1 analysis: #${dossier.rootId} (${analyze.status})`, '',
    `- Connected items: ${dossier.items.length}; ADO tool calls: ${dossier.toolCalls.length}; dossier complete: ${dossier.completeness.complete ? 'yes' : 'no'}`,
    `- Analysis checks: ${count(analyze.validation.issues, 'error')} error(s), ${count(analyze.validation.issues, 'warning')} warning(s). Full analysis: analysis.md`,
    '',
  ].join('\n') + failureSection(analyze.outcome, 'Analysis runtime failure');
  const lastFailure = lastAttempt && !lastAttempt.outcome.ok ? failureSection(lastAttempt.outcome, 'Test design runtime failure') : '';
  const reviewFailure = reviewOutcome && !reviewOutcome.ok ? failureSection(reviewOutcome, 'Review runtime failure') : '';
  const report = `${command === 'sm1' ? analysisReport : analysisBrief}\n${pack ? testDesignReport : ''}${lastFailure}${reviewFailure}`
    + (statusReasons.length && !pack ? `\n## Test design not run\n\n${statusReasons.map((r) => `- ${r}`).join('\n')}\n` : '');

  const appendixNotes = [
    ...(appendixFailure ? [`Appendix artifacts were not written: ${appendixFailure}. The run itself and its canonical artifacts are unaffected.`] : []),
    ...(traceabilityFailure ? [`The traceability record was not written: ${traceabilityFailure}. The run itself and its canonical artifacts are unaffected.`] : []),
  ];
  const appendixNote = appendixNotes.length ? `\n## Appendix artifacts\n\n${appendixNotes.map((n) => `- ${n}`).join('\n')}\n` : '';

  return { status, statusReasons, report: report + appendixNote, artifactDir: artifacts?.dir ?? null, failure, designIssues: designValidation?.issues ?? [], design, review, resources: snapshot ? manifestResources(snapshot) : null };
}
