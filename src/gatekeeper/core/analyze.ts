import { harvestDossier } from './ado/harvest';
import { WRITE_TOOL_PATTERN, type GatekeeperConfig } from './config';
import type { StoryInput } from './input';
import { ArtifactRun, newRunId } from './output/artifacts';
import { renderReport, type RunSummary } from './output/render';
import { AdoProjectError } from './adoTargets';
import { projectBlock, runtimeSystemPrompt, skillPrompt } from './prompt';
import { promptProjectContext } from '../projects/context';
import { runClaude, type ClaudeRunOutcome, type RuntimeFailure } from './runtime/claude';
import { resolveClaudeExecutable } from './runtime/executable';
import { analysisJsonSchema } from './schemas/analysis';
import { ResourceService } from './resources/service';
import { buildLibrarySnapshot, buildRunSnapshot, evidenceEntries, type LibraryResolution, manifestResources, RESOURCE_SYSTEM_LINE, resourcePromptBlock, SNAPSHOT_FILE } from './resources/snapshot';
import type { ManifestResources, ResourceSnapshot, ResourceStage, SnapshotEntry } from './resources/schema';
import type { Dossier } from './schemas/dossier';
import { validateAnalysis, type AnalysisValidation, type ValidationIssue } from './validation/analysis';

export const MANIFEST_SCHEMA_VERSION = '1.0';

export type AnalyzeStatus = 'complete' | 'incomplete' | 'invalid' | 'failed';

export interface AnalyzeResult {
  status: AnalyzeStatus;
  report: string;
  artifactDir: string | null;
  failure: RuntimeFailure | null;
  issues: ValidationIssue[];
  /** R.8B-B1: the supplementary resources frozen for this run (absent or null: none applied). */
  resources?: ManifestResources | null;
}

export interface AnalyzeDeps {
  /** Injected for tests; defaults to the real headless Claude CLI runner. */
  run?: typeof runClaude;
  executable?: string;
  executablePrefixArgs?: readonly string[];
  now?: () => Date;
  writeArtifacts?: boolean;
  /**
   * A test plan whose suites and cases may count as existing coverage. No production caller supplies one: the plan
   * is not configured, so analysis does not search plan-dependent coverage. It exists so that the harvest and prompt
   * behavior for a given plan stays exercised by tests.
   */
  plan?: { planId: number; planName: string };
  /**
   * GateKeeper V2 (Stage 3): library and run-only resources already resolved by the Workspace for this run. When present the
   * run freezes exactly these (never the per-story collection, so the two sources do not mix). Absent: unchanged behaviour.
   */
  libraryResources?: LibraryResolution;
  /**
   * Called when the run enters a step that is not a Claude session and so has no session descriptor (today only the
   * deterministic requirement-to-case mapping at the end of generation). Display only: it never changes what the run does.
   */
  onStage?: (label: string) => void;
}

export interface AnalyzeStage {
  status: AnalyzeStatus;
  outcome: ClaudeRunOutcome;
  dossier: Dossier;
  validation: AnalysisValidation;
  summary: RunSummary;
}

/** Runtime identity and outcome of one Claude session, as recorded in manifests. */
export function runtimeInfo(outcome: ClaudeRunOutcome): Record<string, unknown> {
  return {
    claudeCodeVersion: outcome.init?.claudeCodeVersion ?? null,
    model: outcome.init?.model ?? null,
    permissionMode: outcome.init?.permissionMode ?? null,
    exposedTools: outcome.init?.tools ?? [],
    mcpServers: outcome.init?.mcpServers.map((s) => `${s.name}: ${s.status}`) ?? [],
    durationMs: outcome.process.durationMs,
    exitCode: outcome.process.exitCode,
    timedOut: outcome.process.timedOut,
    numTurns: outcome.result?.numTurns ?? null,
    cliReportedCostUsd: outcome.result?.totalCostUsd ?? null,
    permissionDenials: outcome.result?.permissionDenials ?? [],
    toolCallNames: outcome.toolCalls.map((c) => c.name),
    failure: outcome.failure,
  };
}

export const exposedWriteTools = (outcome: ClaudeRunOutcome): string[] => (outcome.init?.tools ?? []).filter((t) => WRITE_TOOL_PATTERN.test(t));

export function failureSection(outcome: ClaudeRunOutcome, label = 'Runtime failure'): string {
  if (!outcome.failure) return '';
  let text = `\n## ${label}\n\n- ${outcome.failure.kind}: ${outcome.failure.message}\n`;
  if (outcome.stderrTail.trim()) text += `- CLI stderr (tail): ${outcome.stderrTail.trim().slice(-500)}\n`;
  return text;
}

/** Runs the read-only retrieval session, harvests the dossier and validates the analysis. Writes nothing. */
export async function runAnalyzeStage(input: StoryInput, config: GatekeeperConfig, deps: AnalyzeDeps, runId: string, startedAt: Date, executable: string, resources: readonly SnapshotEntry[] = []): Promise<AnalyzeStage> {
  const outcome: ClaudeRunOutcome = await (deps.run ?? runClaude)({
    executable,
    executablePrefixArgs: deps.executablePrefixArgs,
    cwd: config.repoRoot,
    prompt: [skillPrompt(config.skillPath, input.storyId), '', ...projectBlock(promptProjectContext(config.project, 'analysis')), ...resourcePromptBlock(resources)].join('\n'),
    appendSystemPrompt: runtimeSystemPrompt(input.storyId, config.limits, config.target, config.project.displayName, deps.plan) + (resources.length ? `\n${RESOURCE_SYSTEM_LINE}` : ''),
    jsonSchema: analysisJsonSchema(),
    model: config.model,
    timeoutMs: config.timeoutMs,
    maxBudgetUsd: config.maxBudgetUsd,
    maxMcpOutputTokens: config.maxMcpOutputTokens,
    toolProfile: 'ado-read',
    session: { stage: 'RequirementAnalysis', storyId: input.storyId, runId, project: input.project, toolProfile: 'ado-read' },
  });

  const dossier = harvestDossier(outcome.toolCalls, { rootId: input.storyId, limits: config.limits, target: config.target, plan: deps.plan, retrievedAt: startedAt.toISOString(), fields: { product: config.project.fields.product, functionalArea: config.project.fields.functionalArea } });
  // Several configured projects: refuse a root story that reports another project, before anything is written
  // (a recorded run would otherwise become false project evidence for later requests).
  const wrongProject = rootProjectProblem(dossier, config);
  if (wrongProject) throw new AdoProjectError('mismatch', wrongProject);
  const validation: AnalysisValidation = outcome.result?.structuredOutput != null
    ? validateAnalysis(outcome.result.structuredOutput, dossier)
    : { valid: false, analysis: null, issues: [] };

  let status: AnalyzeStatus;
  if (!outcome.ok) status = 'failed';
  else if (!validation.valid) status = 'invalid';
  else if (!dossier.completeness.complete) status = 'incomplete';
  else status = 'complete';

  const summary: RunSummary = {
    storyId: input.storyId,
    runId,
    status,
    model: outcome.init?.model ?? null,
    durationMs: outcome.process.durationMs,
    numTurns: outcome.result?.numTurns ?? null,
    costUsd: outcome.result?.totalCostUsd ?? null,
    toolCallCount: dossier.toolCalls.length,
    permissionDenials: outcome.result?.permissionDenials.length ?? 0,
    artifactDir: null,
  };
  return { status, outcome, dossier, validation, summary };
}

/** With several configured projects: a message when the root story reports a project other than the run's project. */
export function rootProjectProblem(dossier: Dossier, config: GatekeeperConfig): string | null {
  if (!config.multiProject) return null;
  const root = dossier.items.find((i) => i.id === dossier.rootId);
  const segment = root?.sourceUrl.split('/')[4];
  if (!segment) return null; // an unretrieved root is reported by the existing completeness checks
  let reported: string;
  try { reported = decodeURIComponent(segment); } catch { return null; }
  return reported.toLowerCase() === config.target.project.toLowerCase()
    ? null
    : `Story ${dossier.rootId} belongs to project "${reported}", not "${config.target.project}". Nothing was recorded; open the story with its own project's URL.`;
}

export const sourceRevisions = (dossier: Dossier): Record<string, number> =>
  Object.fromEntries(dossier.items.filter((i) => i.rev !== null).map((i) => [String(i.id), i.rev as number]));

/** Writes discovery.json, analysis.json and analysis.md for an analyze stage. */
export function writeAnalyzeArtifacts(artifacts: ArtifactRun, stage: AnalyzeStage): void {
  stage.summary.artifactDir = artifacts.dir;
  artifacts.writeJson('discovery.json', stage.dossier);
  artifacts.writeJson('analysis.json', {
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    valid: stage.validation.valid,
    issues: stage.validation.issues,
    analysis: stage.validation.analysis ?? stage.outcome.result?.structuredOutput ?? null,
  });
  artifacts.write('analysis.md', renderReport(stage.dossier, stage.validation.analysis, stage.validation.issues, stage.summary));
}

/**
 * R.8B-B1: resolves and freezes the story's accepted, selected resources for the stages a run executes,
 * once, at its start. Null when none apply (the run is then exactly as before).
 */
export function freezeRunResources(config: GatekeeperConfig, storyId: number, runId: string, startedAt: Date, stages: readonly ResourceStage[], library?: LibraryResolution): ResourceSnapshot | null {
  if (library) return buildLibrarySnapshot(config.project, storyId, runId, startedAt.toISOString(), stages, library);
  return buildRunSnapshot(new ResourceService(config), config.project, storyId, runId, startedAt.toISOString(), stages);
}

/** Writes the snapshot into the run folder (listed in the manifest like every artifact). */
export function writeRunSnapshot(artifacts: ArtifactRun, snapshot: ResourceSnapshot | null): void {
  if (snapshot) artifacts.writeJson(SNAPSHOT_FILE, snapshot);
}

export async function analyzeStory(input: StoryInput, config: GatekeeperConfig, deps: AnalyzeDeps = {}): Promise<AnalyzeResult> {
  const now = deps.now ?? (() => new Date());
  const startedAt = now();
  const runId = newRunId(startedAt);
  const executable = deps.executable ?? resolveClaudeExecutable(config.claudePath);
  const snapshot = freezeRunResources(config, input.storyId, runId, startedAt, ['analysis'], deps.libraryResources);
  const stage = await runAnalyzeStage(input, config, deps, runId, startedAt, executable, evidenceEntries(snapshot, 'analysis'));
  const { status, outcome, dossier, validation, summary } = stage;

  let artifactDir: string | null = null;
  if (deps.writeArtifacts !== false) {
    const artifacts = new ArtifactRun(config.artifactRoot, input.storyId, runId);
    artifacts.create();
    artifactDir = artifacts.dir;
    writeAnalyzeArtifacts(artifacts, stage);
    writeRunSnapshot(artifacts, snapshot);
    artifacts.writeJson('manifest.json', {
      schemaVersion: MANIFEST_SCHEMA_VERSION,
      gatekeeperProject: config.project.id,
      stage: 'analyze',
      status,
      storyId: input.storyId,
      inputSource: input.source,
      inputProject: input.project,
      runId,
      startedAt: startedAt.toISOString(),
      finishedAt: now().toISOString(),
      sourceRevisions: sourceRevisions(dossier),
      runtime: runtimeInfo(outcome),
      adoWrites: { attempted: 0, writeToolsExposed: exposedWriteTools(outcome) },
      completeness: dossier.completeness,
      validation: {
        errors: validation.issues.filter((i) => i.severity === 'error').length,
        warnings: validation.issues.filter((i) => i.severity === 'warning').length,
      },
      warnings: dossier.retrievalWarnings,
      // R.8B-B1: present only when supplementary resources applied (absent on every earlier run).
      ...(snapshot ? { supplementaryResources: manifestResources(snapshot) } : {}),
      files: artifacts.files,
    });
  }

  const report = renderReport(dossier, validation.analysis, validation.issues, summary) + failureSection(outcome);
  return { status, report, artifactDir, failure: outcome.failure, issues: validation.issues, resources: snapshot ? manifestResources(snapshot) : null };
}
