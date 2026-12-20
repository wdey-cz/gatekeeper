import { readFileSync } from 'node:fs';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import { z, ZodError } from 'zod';
import { AdoApiError, AdoClient } from '../../../utils/ado/adoClient';
import { inspectPlanAndSuite, TestManagementError, TestManagementService } from '../../../utils/ado/testManagement';
import { bindPlan, ConfigError, legacyPlanWarning, loadAdoConnection, readEnvSources, type AdoConnectionConfig, type AdoTarget, type TestManagementConfig } from '../../../utils/ado/testManagementConfig';
import { analyzeStory } from '../analyze';
import { AdoProjectError, configForDestination, configForTarget, findTarget, configuredProjectNames, readProjectEvidence, resolveStoryTarget, storyScopeOf } from '../adoTargets';
import { loadConfig, frameworkEnvSources, adoConfigurationSource, projectAdoEnv, requireProjectAdo, resolveArtifactRoot, type GatekeeperConfig } from '../config';
import { onboardingStatus } from '../../projects/onboarding';
import { canonicalStoryUrl, InputError, parseStoryInput, STORY_ENV, storyFromEnv, type StoryInput } from '../input';
import { generateForStory } from '../pipeline';
import { AnswerError } from '../pipeline/questions';
import { PipelineStoreError } from '../pipeline/runStore';
import { generateJobOutcome, registerPipelineRoutes } from './pipelineRoutes';
import { ReviewError, ReviewService } from '../review/service';
import { registerReviewRoutes } from './reviewRoutes';
import { registerExecuteRoutes } from './executeRoutes';
import { PlaywrightPlanService } from '../execute/service';
import { PlaywrightGenerateService } from '../execute/generate';
import { ExecutionStoryService } from '../execute/executionStory';
import { ExecutionStoryRunService } from '../execute/executionStoryRun';
import { ExecutionPlaywrightExecuteService } from '../execute/playwrightExecute';
import { ExecutionPlaywrightGenerateService } from '../execute/playwrightGenerate';
import { ExecutionPlaywrightPlanService } from '../execute/playwrightPlan';
import type { GeneratorAgentRunner } from '../execute/generatorAgent';
import type { HealerAgentRunner } from '../execute/healerAgent';
import { ExecutionPlaywrightHealService } from '../execute/playwrightHeal';
import type { PlannerAgentRunner } from '../execute/plannerAgent';
import { ExecutionPlaywrightReportService } from '../execute/playwrightReportService';
import { ExecutionPlaywrightRunService, type ExecutionRunDeps } from '../execute/playwrightRun';
import { PlaywrightRunService, type PlaywrightRunDeps } from '../execute/run';
import { ExecuteError } from '../execute/store';
import { browserBudgetUsd, browserEnvSources, loadEnvironmentBrowserConfig } from '../browser/config';
import { PROJECTS, productInfo } from '../../identity';
import { configurationSummary, readConfigSources, type ConfigSources } from '../../env';
import { browserName, environmentChoices } from '../../projects/context';
import { PROJECT_CAPABILITIES } from '../../projects/schema';
import { edgeVersion } from '../browser/edge';
import { ExecutionError, ExecutionPlanService } from '../execution/service';
import { suppliableData } from '../execution/supplied';
import { ResultPublicationError, ResultPublicationService } from '../execution/resultPublication';
import { ExecutionEngine, type EngineDeps } from '../execution/engine';
import { ATTEMPT_ID, EVIDENCE_ID } from '../execution/results';
import { ACTION_ID, EXECUTION_ID } from '../execution/schema';
import { PublicationExecutor } from '../publish/execute';
import { ClaudeMcpWriter, type McpWriter } from '../publish/mcpWriter';
import { AdoTargetError, AdoTargetService } from '../publish/adoTarget';
import { PublicationError, PublicationPlanner, readStoredPlan } from '../publish/plan';
import { RegistryStore } from '../publish/registry';
import { buildAdoExport } from '../publish/adoExport';
import { assumptionNotesReader, readAssumptionContext } from '../publish/assumptions';
import { existingCasesOf, reuseLabel, resolveExistingSteps } from '../publish/reusedSteps';
import { listRuns, listStories, loadRun as loadStoredRun, readRunView, RunLoadError } from '../publish/runs';
import { assertPublicationId, assertRunId, assertStoryId, hashOf, PUBLICATION_ID, RUN_ID, StaleRevisionError, StoreError } from '../publish/store';
import { defaultActor, ResolutionKind, WorkspaceError, WorkspaceService } from '../publish/workspace';
import { runClaude, setBudgetUnlockSource, type ClaudeRunOutcome, type ClaudeRunRequest } from '../runtime/claude';
import { stageLabel } from '../runtime/session';
import { JobConflictError, JobManager, type JobContext, type JobOutcome } from './jobs';
import { CSRF_HEADER, securityHeaders, sessionGuard, type SessionSecrets } from './security';
import { WorkspaceSettings, workspaceSettingsFile, WORKSPACE_SETTINGS_FILE } from './workspaceSettings';
import { readTraceabilityView } from './traceabilityView';
import { listPublications, overviewView, readPublicationRecord, sourceView, workspaceView } from './views';
import { RESOURCE_ID } from '../resources/schema';
import { parseSuiteReference, SUITE_ERROR_STATUS, SuiteProvider, SuiteSourceError } from '../resources/adoSuite';
import { DOCUMENT_ERROR_STATUS, DocumentSourceError, documentSourceAvailability, parseWikiReference, previewUpload, uploadForSave, WikiProvider } from '../resources/externalDocument';
import { DOCUMENT_LIMITS } from '../resources/schema';
import { ResourceError, ResourceService } from '../resources/service';
import { LibraryError, ReferenceLibraryService } from '../resources/library/store';
import { registerLibraryRoutes } from './libraryRoutes';
import { RunOnlyResourceStore } from '../resources/runonly/store';
import { registerRunResourceRoutes } from './runResourceRoutes';
import { resolveReferenceResources } from '../resources/library/resolve';
import type { ResourceStage } from '../resources/schema';
import { ReportError } from '../report/collect';
import { PdfRenderError, type PdfRenderer } from '../report/pdf';
import { REPORT_ID, ReportService } from '../report/service';
import { buildPlanContext, readRunSnapshot, snapshotSummary, SnapshotError } from '../resources/snapshot';

export interface ServerDeps {
  repoRoot: string;
  secrets: SessionSecrets;
  allowedHosts: () => string[];
  config?: GatekeeperConfig;
  /** Milestone R.4: the selected project (default: the registry's default project, SM1). */
  project?: import('../../projects/context').ProjectContext;
  /**
   * P.1 (owner decisions D8/D9, 2026-12-19): further registered Gatekeeper projects this Workspace serves besides the starting one (`project`).
   * Each gets its own configuration, services and ADO routing, built at its first request; `config` and the ADO seams are for tests.
   */
  projects?: ReadonlyArray<Omit<ProjectDeps, 'config'> & { project: import('../../projects/context').ProjectContext; config?: GatekeeperConfig }>;
  /** P.3: the registry order of the project IDs, for the product list (the starting project is not moved to the front). */
  projectOrder?: readonly string[];
  /** Configuration sources for the settings provenance display (Milestone R.2); tests inject synthetic ones. */
  configurationSources?: ConfigSources;
  /**
   * Tests only: a test plan handed to the analysis stage (see AnalyzeDeps.plan). The Workspace never supplies one,
   * so analysis does not search plan-dependent coverage.
   */
  analysisPlan?: { planId: number; planName: string };
  /** undefined: load from environment / .env. null: not configured. */
  tmConfig?: TestManagementConfig | null;
  client?: AdoClient | null;
  /** Several configured projects (tests): the ADO configuration and client of each, keyed by the lower-cased project name. */
  projectServices?: Record<string, { tmConfig: TestManagementConfig | null; client: AdoClient | null }>;
  /** Claude CLI runner; tests inject fakes so no subscription usage is consumed. */
  runClaude?: (request: ClaudeRunRequest) => Promise<ClaudeRunOutcome>;
  /** Claude executable; resolved from SM1_CLAUDE_PATH or PATH at job time when omitted. */
  claudeExecutable?: string;
  writerFactory?: (run: (request: ClaudeRunRequest) => Promise<ClaudeRunOutcome>) => McpWriter;
  actor?: string;
  now?: () => Date;
  /** Installed Microsoft Edge version (tests inject it); read from the installation folder otherwise. */
  edgeVersion?: () => string | null;
  /** Execution engine overrides (tests: fake browser server, MCP client and sessions). */
  executionEngine?: EngineDeps;
  /** Test seam for the Playwright run service (Execute workflow, Stage E5): the runner process, the CLI path and the per-test timeout. */
  playwrightRunner?: Pick<PlaywrightRunDeps, 'runner' | 'playwrightCli' | 'testTimeoutMs'>;
  /** Test seam for V2 Execute: the Playwright runner process of the run service, or the whole run service (tests: no Edge, no process). */
  executionPlaywright?: { run?: Pick<ExecutionRunDeps, 'runner' | 'playwrightCli' | 'testTimeoutMs' | 'glueSource' | 'workspaceRoot'>; runner?: Pick<ExecutionPlaywrightRunService, 'run'> };
  /** Milestone 5: PDF renderer for QA reports (tests inject a fake; default: local headless Chromium). */
  reportRenderer?: PdfRenderer;
  /**
   * The standalone Planner agent (opt-in). When given, Save Plan launches that one named agent through the trusted sign-in; when absent the
   * gateway-fronted planner session runs as before. The composition root decides; nothing here enables it by default.
   */
  plannerAgent?: Pick<PlannerAgentRunner, 'run'>;
  /** The standalone Generator agent for Generate (GATEKEEPER_GENERATOR_AGENT=on); passed by `server/main.ts` only. */
  generatorAgent?: Pick<GeneratorAgentRunner, 'run'>;
  /** The standalone Healer agent for Heal and run again (GATEKEEPER_HEALER_AGENT=on); passed by `server/main.ts` only. */
  healerAgent?: Pick<HealerAgentRunner, 'run'>;
  dev?: boolean;
  /** Static directory with the built UI (production mode). */
  staticDir?: string;
}

export class HttpError extends Error {
  constructor(readonly status: number, message: string, readonly code = 'http') { super(message); }
}

/** One Gatekeeper project a Workspace serves: its configuration, plus the same ADO test seams the single-project Workspace always had. */
export interface ProjectDeps {
  config: GatekeeperConfig;
  /** undefined: load from the project's own ADO settings. null: not configured. */
  tmConfig?: TestManagementConfig | null;
  client?: AdoClient | null;
  /** Several configured ADO projects (tests): the ADO configuration and client of each, keyed by the lower-cased ADO project name. */
  projectServices?: ServerDeps['projectServices'];
}

interface BuiltProject {
  config: GatekeeperConfig;
  primary: { tmConfig: TestManagementConfig | null; connection: AdoConnectionConfig | null; tmConfigError: string | null; client: AdoClient | null };
  handler: express.RequestHandler;
}

// ------------------------------------------------------------ parameter and body validation

const storyParam = (raw: string): number => {
  if (!/^\d{1,10}$/.test(raw)) throw new HttpError(400, 'Invalid story ID.');
  const id = Number(raw);
  assertStoryId(id);
  return id;
};
const runParam = (raw: string): string => { if (!RUN_ID.test(raw)) throw new HttpError(400, 'Invalid run ID.'); assertRunId(raw); return raw; };
const pubParam = (raw: string): string => { if (!PUBLICATION_ID.test(raw)) throw new HttpError(400, 'Invalid publication ID.'); assertPublicationId(raw); return raw; };
const caseParam = (raw: string): string => { if (!/^TC-\d{3}$/.test(raw)) throw new HttpError(400, 'Invalid case ID.'); return raw; };
const findingParam = (raw: string): string => { if (!/^((AR\d+-)?RV-\d{2}|WS-[A-Z-]+)$/.test(raw)) throw new HttpError(400, 'Invalid finding ID.'); return raw; };
const jobParam = (raw: string): string => { if (!/^J[0-9a-z]{6,16}$/.test(raw)) throw new HttpError(400, 'Invalid job ID.'); return raw; };
const execParam = (raw: string): string => { if (!EXECUTION_ID.test(raw)) throw new HttpError(400, 'Invalid execution ID.'); return raw; };
const actionParam = (raw: string): string => { if (!ACTION_ID.test(raw)) throw new HttpError(400, 'Invalid action ID.'); return raw; };
const resourceParam = (raw: string): string => { if (!RESOURCE_ID.test(raw)) throw new HttpError(400, 'Invalid resource ID.'); return raw; };
// R.8B-B1 resource bodies: sizes are bounded here; the exact limits and content rules are the service's.
const ResStages = z.array(z.string().max(40)).max(8);
const ResDraft = { title: z.string().max(400), stages: ResStages, text: z.string().max(20_000).optional(), knowledgePath: z.string().max(120).optional() };
const SuiteRef = z.union([z.number(), z.string().max(300)]);
const PlanIdRef = z.number().int().positive().max(2_000_000_000);
const CaseIds = z.array(z.number().int()).max(50);
const Sha = z.string().regex(/^[0-9a-f]{64}$/);
// R.8B-B3: an uploaded file travels base64-encoded inside the existing JSON body limit (no new body parser).
const B64_MAX = Math.ceil(DOCUMENT_LIMITS.maxUploadBytes / 3) * 4;
const DocUpload = { name: z.string().min(1).max(400), dataBase64: z.string().min(1).max(B64_MAX).regex(/^[A-Za-z0-9+/]*={0,2}$/) };
const DocWikiRef = { wiki: z.string().max(200).optional(), pageId: z.union([z.number().int(), z.string().max(12)]).optional(), path: z.string().max(1100).optional(), url: z.string().max(2000).optional() };

const Rev = z.number().int().nonnegative();
const Hash = z.string().regex(/^[0-9a-f]{64}$/);
const Ids = z.array(z.number().int().positive()).max(200);
/** V2: `runOnly` is either every accepted story resource (true) or the resource IDs a person selected for this run. */
const JobResources = z.object({ library: z.boolean().optional(), runOnly: z.union([z.boolean(), z.array(z.string().regex(/^TMP-\d{4}$/)).max(50)]).optional() }).strict();
const Bodies = {
  input: z.object({ input: z.string().min(1).max(300) }).strict(),
  largeContext: z.object({ enabled: z.boolean() }).strict(),
  budget: z.object({ unlocked: z.boolean() }).strict(),
  selectedProject: z.object({ project: z.string().min(1).max(64) }).strict(),
  // GateKeeper V2 (Stage 3): an explicit choice to give a run the project reference library and/or the staged run-only
  // resources. Absent or both false: the run behaves exactly as before (per-story resources only).
  jobInput: z.object({ input: z.string().min(1).max(300), resources: JobResources.optional() }).strict(),
  /** Generate only: an explicit earlier run whose Review answers the new run uses as clarifications. Absent: none (never implied). */
  generateInput: z.object({ input: z.string().min(1).max(300), resources: JobResources.optional(), clarificationsFrom: z.string().regex(/^[0-9TZ]+-[0-9a-f]{6}$/).optional() }).strict(),
  rev: z.object({ expectedRevision: Rev }).strict(),
  edit: z.object({ expectedRevision: Rev, expectedCaseRevision: z.number().int().positive(), content: z.record(z.string(), z.unknown()) }).strict(),
  add: z.object({ expectedRevision: Rev, content: z.record(z.string(), z.unknown()) }).strict(),
  validate: z.object({ content: z.record(z.string(), z.unknown()) }).strict(),
  reason: z.object({ expectedRevision: Rev, reason: z.string().max(2000) }).strict(),
  approve: z.object({ expectedRevision: Rev, expectedCaseRevision: z.number().int().positive(), expectedContentHash: Hash, note: z.string().max(1000).optional() }).strict(),
  bulk: z.object({ expectedRevision: Rev, cases: z.array(z.object({ localCaseId: z.string().regex(/^TC-\d{3}$/), expectedCaseRevision: z.number().int().positive(), expectedContentHash: Hash }).strict()).min(1).max(150) }).strict(),
  resolve: z.object({ expectedRevision: Rev, kind: ResolutionKind, rationale: z.string().max(4000) }).strict(),
  clarify: z.object({ expectedRevision: Rev, text: z.string().min(1).max(4000), relatesTo: z.string().max(20).nullable() }).strict(),
  reassess: z.object({ expectedRevision: Rev, toRevision: z.number().int().positive(), rationale: z.string().max(4000) }).strict(),
  destination: z.object({ expectedRevision: Rev, destination: z.record(z.string(), z.unknown()) }).strict(),
  // `policy` is chosen by the caller: absent is the standard policy (console, V1); the V2 Workspace sends 'simplified' (publish/policy.ts).
  preview: z.object({ runId: z.string().regex(RUN_ID), policy: z.literal('simplified').optional(), crossProjectLink: z.boolean().optional(), fieldValues: z.record(z.string().regex(/^[A-Za-z][A-Za-z0-9_.]{0,100}$/), z.string().min(1).max(500)).optional(), replaceFieldValues: z.boolean().optional() }).strict(),
  pubApprove: z.object({ planSha256: Hash, extendIds: Ids.default([]), reuseLinkIds: Ids.default([]), suiteCreation: z.boolean().default(false), note: z.string().max(1000).optional() }).strict(),
  // The person types the selected suite's ID (checked against the run's recorded destination before any write).
  apply: z.object({ planSha256: Hash, confirm: z.literal(true), confirmSuiteId: z.number().int().positive() }).strict(),
  // The publishing destination of a run: a plan ID and a suite ID are the only inputs. Organization and project come
  // from the configuration; the plan name is typed back by the person and checked against Azure DevOps.
  adoTargetPreview: z.object({ planId: z.number().int().positive().max(2_000_000_000), suiteId: z.number().int().positive().max(2_000_000_000) }).strict(),
  adoTargetSelect: z.object({
    planId: z.number().int().positive().max(2_000_000_000), suiteId: z.number().int().positive().max(2_000_000_000),
    previewSha256: Hash, typedPlanName: z.string().min(1).max(300), expectedRevision: Rev,
  }).strict(),
  // Milestone 4B.1 execution planning and approval
  execGenerate: z.object({ environment: z.string().max(40), caseIds: z.array(z.string().regex(/^TC-\d{3}$/)).max(150).optional(), resources: JobResources.optional() }).strict(),
  execRev: z.object({ expectedPlanRevision: z.number().int().positive() }).strict(),
  execEdit: z.object({ expectedPlanRevision: z.number().int().positive(), expectedEntryRevision: z.number().int().positive(), draft: z.record(z.string(), z.unknown()) }).strict(),
  execAssess: z.object({ expectedPlanRevision: z.number().int().positive(), kind: z.string().max(40), rationale: z.string().max(2000) }).strict(),
  execApprove: z.object({ expectedPlanRevision: z.number().int().positive(), expectedEntryHash: Hash, note: z.string().max(1000).optional() }).strict(),
  execApproveAction: z.object({
    expectedPlanRevision: z.number().int().positive(), expectedActionHash: Hash, acknowledgedSideEffects: z.array(z.string().max(300)).max(10),
    destructiveConfirmation: z.string().max(40).optional(), rationale: z.string().max(2000).optional(), note: z.string().max(1000).optional(),
  }).strict(),
  execBulk: z.object({ expectedPlanRevision: z.number().int().positive(), cases: z.array(z.object({ localCaseId: z.string().regex(/^TC-\d{3}$/), expectedEntryHash: Hash }).strict()).min(1).max(150), note: z.string().max(1000).optional() }).strict(),
  execReason: z.object({ expectedPlanRevision: z.number().int().positive(), reason: z.string().max(2000) }).strict(),
  execRevoke: z.object({ reason: z.string().max(2000) }).strict(),
  execRun: z.object({
    caseIds: z.array(z.string().regex(/^TC-\d{3}$/)).max(150).optional(), retryOf: z.string().regex(ATTEMPT_ID).optional(),
    // Values for confirmed-synthetic test data, for this attempt only (validated by the engine; never stored in full).
    supplied: z.array(z.object({ name: z.string().min(1).max(120), value: z.string().max(500) }).strict()).max(20).optional(),
  }).strict(),
  execConfirmData: z.object({ expectedPlanRevision: z.number().int().positive(), name: z.string().min(1).max(120), statement: z.string().max(500), localCaseIds: z.array(z.string().regex(/^TC-\d{3}$/)).max(150).optional() }).strict(),
  execAmend: z.object({ expectedPlanRevision: z.number().int().positive(), note: z.string().max(1000).optional() }).strict(),
  execDecline: z.object({ note: z.string().max(1000).optional() }).strict(),
  // Milestone 4B.4 result publication: no outcomes, points or destinations are accepted from the client.
  resultPreview: z.object({}).strict(),
  report: z.object({ executionId: z.string().regex(EXECUTION_ID).optional(), attemptId: z.string().regex(ATTEMPT_ID).optional() }).strict(),
  resultApply: z.object({ previewSha256: z.string().regex(/^[0-9a-f]{64}$/), overrideNewer: z.boolean().optional() }).strict(),
  // Milestone R.8B-B1 supplementary resources
  resAdd: z.object({
    expectedRevision: Rev, type: z.string().max(40), ...ResDraft, suite: z.object({ planId: PlanIdRef, suite: SuiteRef, caseIds: CaseIds, expectedRetrievalSha256: Sha }).strict().optional(),
    document: z.discriminatedUnion('source', [
      z.object({ source: z.literal('upload'), ...DocUpload, expectedPreviewSha256: Sha }).strict(),
      z.object({ source: z.literal('ado-wiki'), ...DocWikiRef, expectedPreviewSha256: Sha }).strict(),
    ]).optional(),
  }).strict(),
  resEdit: z.object({
    expectedRevision: Rev, expectedResourceRevision: z.number().int().positive(), ...ResDraft, suite: z.object({ caseIds: CaseIds, expectedRetrievalSha256: Sha }).strict().optional(),
    document: z.discriminatedUnion('source', [
      z.object({ source: z.literal('upload'), ...DocUpload, expectedPreviewSha256: Sha }).strict(),
      z.object({ source: z.literal('ado-wiki'), expectedPreviewSha256: Sha }).strict(),
    ]).optional(),
  }).strict(),
  // R.8B-B3: one uploaded file (bytes in the body, never a path) or one Wiki page reference (never a fetched URL).
  docUpload: z.object(DocUpload).strict(),
  docWiki: z.object(DocWikiRef).strict(),
  // R.8B-B2: a suite reference is a numeric ID (a URL is refused by parseSuiteReference, never fetched).
  // The test plan is named by the person (its ID only); the backend reads its real name from Azure DevOps.
  suiteDiscover: z.object({ planId: PlanIdRef, suite: SuiteRef }).strict(),
  suiteRetrieve: z.object({ planId: PlanIdRef, suite: SuiteRef, caseIds: CaseIds }).strict(),
  resAccept: z.object({ expectedRevision: Rev, expectedResourceRevision: z.number().int().positive(), expectedContentSha256: Hash, note: z.string().max(2000).optional() }).strict(),
  resReject: z.object({ expectedRevision: Rev, expectedResourceRevision: z.number().int().positive(), reason: z.string().max(2000) }).strict(),
  resRetire: z.object({ expectedRevision: Rev, reason: z.string().max(2000) }).strict(),
};
const body = <T extends z.ZodTypeAny>(schema: T, req: Request): z.infer<T> => schema.parse(req.body ?? {});

// ------------------------------------------------------------ app

/**
 * Where the Workspace settings were kept before P.2: SM1's artifact root (the legacy project, wherever its root is). Null when the Workspace does
 * not serve SM1 or its root cannot be resolved; the global file then simply starts from the configured values.
 */
function legacySettingsFile(repoRoot: string, startup: GatekeeperConfig, others: NonNullable<ServerDeps['projects']>): string | null {
  if (startup.project.legacyNamespace) return path.join(startup.artifactRoot, WORKSPACE_SETTINGS_FILE);
  const legacy = others.find((p) => p.project.legacyNamespace);
  if (!legacy) return null;
  try { return path.join(legacy.config?.artifactRoot ?? resolveArtifactRoot(frameworkEnvSources(repoRoot), repoRoot, legacy.project), WORKSPACE_SETTINGS_FILE); } catch { return null; }
}

export function createApp(deps: ServerDeps) {
  const repoRoot = deps.repoRoot;
  // The Workspace's starting Gatekeeper project. Requests without a project header use it (backward compatible).
  const startupConfig = deps.config ?? loadConfig(frameworkEnvSources(repoRoot), repoRoot, deps.project);
  if (deps.project && deps.project !== startupConfig.project) throw new Error('Workspace project context does not match the loaded configuration.');
  // Names, sources and statuses only (never values), computed once like the configuration itself.
  const configSources = deps.configurationSources ?? readConfigSources(repoRoot);
  const configuration = configurationSummary(configSources);
  // The personal PAT is one value for every Gatekeeper and ADO project (owner decision Q1, 2026-12-19); it is taken from the starting project's
  // ADO services once they exist and stands for credential scrubbing and error redaction.
  let pat: string | null = null;
  const actor = deps.actor ?? defaultActor();
  const baseRun = deps.runClaude ?? runClaude;
  // One job queue for every Gatekeeper project: one job runs at a time; each job keeps the project it was started in.
  const sharedJobs = new JobManager(startupConfig.project.id, () => [pat ?? '', deps.secrets.token, deps.secrets.csrf], deps.now);
  // The V2 header's Workspace-wide switches (Large context, Unlock budget) and the remembered project: one instance, one fixed file
  // (pipeline_artifacts/workspace-settings.json) for every project. The earlier file in SM1's artifact root starts it when it does not exist yet.
  const workspaceSettings = new WorkspaceSettings({ file: workspaceSettingsFile(repoRoot), legacyFile: legacySettingsFile(repoRoot, startupConfig, deps.projects ?? []) }, startupConfig.generation, deps.now);
  // Unlock budget: every Claude session this Workspace starts reads the stored switch when it is launched.
  setBudgetUnlockSource(() => workspaceSettings.budget().unlocked);

  /**
   * Claude runner bound to a job: cancellation, sanitized progress and the current stage. The stage comes
   * from the orchestrator's session descriptor (Milestone R.3), never from prompt text; a request without
   * one is reported as Unknown. The descriptor is reporting only: the request is passed on unchanged.
   */
  const jobRunner = (ctx: JobContext) => (req: ClaudeRunRequest): Promise<ClaudeRunOutcome> => {
    ctx.session(req.session);
    ctx.stage(stageLabel(req.session));
    return baseRun({ ...req, signal: ctx.signal, onProgress: (e) => ctx.log(`${e.kind === 'tool' ? 'tool call' : e.kind}: ${e.detail}`) });
  };

  /** Literal credential forms (raw, Basic-encoded, URL-encoded) that must never leave the process. Computed at the first use, once the PAT is known. */
  let forms: string[] | null = null;
  const credentialForms = (): string[] => (forms ??= [pat, deps.secrets.token].filter((s): s is string => Boolean(s && s.length >= 8))
    .flatMap((s) => [s, Buffer.from(`:${s}`).toString('base64'), Buffer.from(s).toString('base64'), encodeURIComponent(s)])
    .sort((a, b) => b.length - a.length));
  const scrub = (text: string): string => credentialForms().reduce((t, s) => (t.includes(s) ? t.split(s).join('<redacted>') : t), text);

  const runStatusToJob = (status: string, failureKind: string | undefined): JobOutcome['state'] =>
    (failureKind === 'cancelled' ? 'cancelled' : status === 'complete' ? 'completed' : status === 'incomplete' ? 'incomplete' : 'failed');

  const app = express();
  app.disable('x-powered-by');
  app.set('etag', false);
  app.use(securityHeaders(Boolean(deps.dev)));
  app.use(sessionGuard(deps.secrets, deps.allowedHosts));
  app.use(express.json({ limit: '2mb' }));

  // Every JSON response passes a literal credential check (defence in depth).
  app.use((_req, res, next) => {
    const json = res.json.bind(res);
    res.json = (value: unknown) => json(JSON.parse(scrub(JSON.stringify(value))));
    next();
  });

  /**
   * Everything one Gatekeeper project serves: its configuration, its Azure DevOps services and the routes built from them (one router per ADO
   * project when several are configured, exactly as before). Only the session, the job queue, the Workspace settings, the Claude runner and the
   * actor are shared with other Gatekeeper projects.
   */
  const buildProject = (projectDeps: ProjectDeps): BuiltProject => {
  // With several configured ADO projects this is the ADO-project-neutral configuration; each story's routes use a copy bound to its own ADO project.
  const baseConfig = projectDeps.config;
  const multi = baseConfig.targets.length > 1;
  const ignoredPlanWarning = legacyPlanWarning(baseConfig.ignoredPlanSettings ?? []);
  const ignoredPlanWarnings = ignoredPlanWarning ? [ignoredPlanWarning] : [];
  /** The Azure DevOps configuration and REST client of one ADO project (several configured) or of the only ADO project (null). */
  const adoServicesCache = new Map<string, { tmConfig: TestManagementConfig | null; connection: AdoConnectionConfig | null; tmConfigError: string | null; client: AdoClient | null }>();
  const adoServicesOf = (target: AdoTarget | null) => {
    const key = target?.project.toLowerCase() ?? '';
    const cached = adoServicesCache.get(key);
    if (cached) return cached;
    const injected = target ? projectDeps.projectServices?.[key] : undefined;
    // `connection` is the organization, project, PAT and write switch from the environment, never a plan. `tmConfig`
    // is the plan-bound configuration: the environment never supplies one (the plan is chosen when publishing), so it
    // exists only when one is injected.
    let tmConfig: TestManagementConfig | null = null;
    let connection: AdoConnectionConfig | null = null;
    let tmConfigError: string | null = null;
    if (injected) tmConfig = injected.tmConfig;
    else if (!target && projectDeps.tmConfig !== undefined) tmConfig = projectDeps.tmConfig;
    else {
      // The project's own ADO settings only: a Gatekeeper project never reads another project's organization or ADO projects.
      try {
        const adoEnv = readEnvSources(repoRoot);
        requireProjectAdo(adoEnv, baseConfig.project);
        connection = loadAdoConnection(projectAdoEnv(adoEnv, baseConfig.project), target?.project);
      } catch (error) { tmConfigError = error instanceof ConfigError ? error.message : 'Invalid ADO configuration.'; }
    }
    if (tmConfig) connection = tmConfig;
    const client = injected ? injected.client : !target && projectDeps.client !== undefined ? projectDeps.client : connection?.pat ? new AdoClient({ organization: connection.organization, project: connection.project, pat: connection.pat }) : null;
    const services = { tmConfig, connection, tmConfigError, client };
    adoServicesCache.set(key, services);
    return services;
  };
  const primary = adoServicesOf(multi ? baseConfig.targets[0] : null);
  // This project's view of the shared queue: its jobs are stamped with, listed, read and cancelled only within this project.
  const jobs = sharedJobs.forProject(baseConfig.project.id);
  // The Workspace-wide settings reach this project's configuration too, also when it is built after a setting changed.
  workspaceSettings.attach(baseConfig.generation);

  /**
   * The routes of one project. With one configured project this is called once, exactly as the routes always
   * were. With several, it is called once per project (a copy of the configuration bound to that project, its
   * own REST client and its own services, sharing nothing but the job queue) and once more, without ADO
   * services, for the few project-neutral routes (session, settings, story resolution, story and job lists).
   */
  const buildApi = (config: GatekeeperConfig, tmConfig: TestManagementConfig | null, connection: AdoConnectionConfig | null, tmConfigError: string | null, client: AdoClient | null): express.Router => {
  const workspaces = new WorkspaceService(config, { now: deps.now });
  // R.8B-B1: review uses the existing reviewer allowlist through the workspace's authorize rule (no second list).
  const resources = new ResourceService(config, { authorize: (a, what, opts) => workspaces.authorize(a, what, opts), now: deps.now });
  // GateKeeper V2 reference library (project level, under project_knowledge/<project>/). Separate from the per-story store above.
  const library = new ReferenceLibraryService(config, { now: deps.now });
  // Stage 2: temporary, run-only resources. Memory only (two-hour lifetime); never written anywhere.
  const runOnly = new RunOnlyResourceStore(config, { now: deps.now });
  const registry = new RegistryStore(config.artifactRoot, deps.now, config.project);
  // The publishing destination of each run (plan and static parent suite), selected by a person; read-only toward Azure DevOps.
  const adoTargets = new AdoTargetService(config, { client: client ?? undefined, authorize: (a, what, opts) => workspaces.authorize(a, what, opts), registry, now: deps.now });

  /** The organization, project and client, with no plan: enough for reads that name no test plan (a wiki page). */
  const adoConnection = () => {
    if (!connection) throw new HttpError(503, tmConfigError ?? 'Azure DevOps is not configured.');
    if (!client) throw new HttpError(503, 'ADO_PAT is not configured in the git-ignored .env file; Azure DevOps reads and publication are unavailable. Analysis and generation do not need it.');
    return { connection, client };
  };
  const ado = () => {
    adoConnection();
    if (!tmConfig) throw new HttpError(503, 'No Azure DevOps test plan and suite are selected. The plan is no longer read from the configuration, and choosing the publishing destination is not available yet in this version, so features that need a test plan (publication, suite resources, result publication) are unavailable.');
    if (!client) throw new HttpError(503, 'ADO_PAT is not configured in the git-ignored .env file; Azure DevOps reads and publication are unavailable. Analysis and generation do not need it.');
    const tm = new TestManagementService(client, tmConfig);
    return { tmConfig, client, tm };
  };
  /**
   * The Azure DevOps services of one run, bound to the plan of the run's selected destination (never to the
   * environment). A run without a selection, or with a damaged record, is refused.
   */
  const adoFor = (storyId: number, runId: string) => {
    const { connection: conn, client: cl } = adoConnection();
    const bound = adoTargets.bind(storyId, runId, conn);
    const tm = new TestManagementService(cl, bound);
    const planner = new PublicationPlanner({ config, tmConfig: bound, adoTargets, client: cl, tm, workspaces, registry, now: deps.now });
    return { tmConfig: bound, client: cl, tm, planner };
  };

  const sharedMulti = config.targets.length > 1;
  const storyScope = storyScopeOf(config);
  /** Full URL in the configured organization and project, so a job re-resolves to exactly this story. */
  const canonicalInput = (s: StoryInput): string => canonicalStoryUrl(s.storyId, sharedMulti ? { organization: storyScope.organization, project: s.project } : config.target);
  const resolveInput = (raw: string): StoryInput => {
    const text = raw.trim();
    if (!sharedMulti) return parseStoryInput([text], config.target);
    // Several projects: a bare ID is accepted only when the story's stored runs record its project; otherwise a full URL.
    if (/^\d+$/.test(text)) {
      const storyId = Number(text);
      if (!Number.isSafeInteger(storyId) || storyId <= 0) throw new InputError('Story ID must be a positive safe integer.');
      const target = resolveStoryTarget({ targets: config.targets, evidence: readProjectEvidence(config.artifactRoot, storyId) });
      return { storyId, source: 'id', project: target.project };
    }
    const parsed = parseStoryInput([text], storyScope);
    const target = resolveStoryTarget({ targets: config.targets, evidence: readProjectEvidence(config.artifactRoot, parsed.storyId), selection: parsed.project });
    return { ...parsed, project: target.project };
  };

  const api = express.Router();

  api.use((req, _res, next) => {
    const headerProject = req.get('x-gatekeeper-project');
    const streamProject = req.path.endsWith('/events') ? req.query.project : undefined;
    const claimedProject = headerProject ?? streamProject;
    if (claimedProject !== undefined && (typeof claimedProject !== 'string' || claimedProject.trim().toLowerCase() !== config.project.id)) {
      next(new HttpError(409, `This Workspace is bound to project "${config.project.id}".`, 'project-mismatch'));
      return;
    }
    next();
  });

  const requireCapability = (capability: string) => (_req: Request, _res: Response, next: NextFunction) => {
    if (!config.project.capabilities.includes(capability)) {
      next(new HttpError(403, `Project "${config.project.id}" does not support the "${capability}" capability.`, 'capability-unavailable'));
      return;
    }
    next();
  };
  api.use('/jobs/analyze', requireCapability('analyze'));
  api.use('/jobs/generate', requireCapability('generate'));
  api.use('/stories/:storyId/runs/:runId/workspace', requireCapability('review'));
  api.use('/stories/:storyId/publications', requireCapability('publish'));
  api.use('/stories/:storyId/runs/:runId/ado-target', requireCapability('publish'));
  api.use('/stories/:storyId/runs/:runId/executions', requireCapability('execution-plan'));
  api.use('/stories/:storyId/runs/:runId/execute', requireCapability('execution-plan'));
  // R.8B-B1: resources serve analysis, generation and execution planning; any one of them makes them available.
  const requireAnyCapability = (names: string[]) => (_req: Request, _res: Response, next: NextFunction) => {
    if (!names.some((n) => config.project.capabilities.includes(n))) { next(new HttpError(403, `Project "${config.project.id}" supports none of ${names.join(', ')}.`, 'capability-unavailable')); return; }
    next();
  };
  api.use('/stories/:storyId/resources', requireAnyCapability(['analyze', 'generate', 'execution-plan']));
  api.use('/stories/:storyId/runs/:runId/resources', requireAnyCapability(['analyze', 'generate', 'execution-plan']));
  api.use('/library', requireAnyCapability(['analyze', 'generate', 'execution-plan']));
  api.use('/stories/:storyId/run-only-resources', requireAnyCapability(['analyze', 'generate', 'execution-plan']));

  api.get('/session', (_req, res) => { res.json({ csrfToken: deps.secrets.csrf, csrfHeader: CSRF_HEADER, actor }); });

  api.get('/settings', (_req, res) => {
    let defaultStory: { storyId: number; project: string; input: string } | null = null;
    let defaultStoryError: string | null = null;
    // ADO_STORY belongs to SM1's ADO settings; another Gatekeeper project never inherits it (owner decision Q1).
    try { const s = config.project.legacyNamespace ? storyFromEnv(storyScope, repoRoot) : null; defaultStory = s ? { storyId: s.storyId, project: s.project, input: canonicalInput(s) } : null; } catch (error) { defaultStoryError = (error as Error).message; }
    res.json({
      product: productInfo(),
      project: {
        id: config.project.id,
        displayName: config.project.displayName,
        description: config.project.description,
        registeredProjects: PROJECTS.map(({ id, displayName }) => ({ id, displayName })),
        applications: config.project.applications.map((a) => a.displayName),
        applicationDetails: config.project.applications.map(({ id, displayName }) => ({ id, displayName })),
        environments: environmentChoices(config.project).map((choice) => {
          const projectEnvironment = config.project.environments.find((e) => e.id === choice.key);
          return {
            id: choice.key, displayName: choice.label, available: Boolean(projectEnvironment),
            selectable: choice.selectable && Boolean(projectEnvironment), syntheticData: projectEnvironment?.synthetic ?? false,
            liveValidated: choice.liveValidated, restriction: choice.note,
          };
        }),
        browser: {
          channel: config.project.browserChannel, label: browserName(config.project.browserChannel),
          required: config.project.policy.browser.channels.length === 1,
          requirement: config.project.policy.browser.channelRequirement,
        },
        capabilities: PROJECT_CAPABILITIES.map((name) => ({ name, available: config.project.capabilities.includes(name) })),
        // P.3: what the product still lacks (names only) and where its Azure DevOps configuration comes from (shared or its own override).
        onboarding: onboardingStatus(config.project),
        adoConfiguration: adoConfigurationSource(config.project),
        policyVersions: { policy: config.project.policy.version, dataPolicy: config.project.policy.dataPolicy.version },
        configurationPresence: {
          adoConfigured: Boolean(connection) || sharedMulti, adoPatConfigured: Boolean(pat), claudePathConfigured: Boolean(config.claudePath),
          applicationUrls: Object.fromEntries(config.project.environments.map((environment) => [environment.id, Object.fromEntries(config.project.applications.map((application) => {
            const setting = application.urlSettings[environment.id] ?? `${environment.id.toUpperCase()}_${application.id.toUpperCase().replace(/-/g, '_')}`;
          return [application.id, Boolean((configSources.process[setting] ?? configSources.dotenv[setting])?.trim())];
          }))])),
        },
      },
      ado: connection ? {
        organization: connection.organization, project: connection.project, planId: tmConfig?.planId ?? null, planName: tmConfig?.expectedPlanName ?? null,
        patConfigured: Boolean(connection.pat), writesEnabled: connection.allowWrites,
      } : null,
      adoError: tmConfigError,
      // Names only: legacy plan settings that are set but ignored (the plan is chosen when publishing).
      adoWarnings: ignoredPlanWarnings,
      storyScope: { organization: storyScope.organization, project: storyScope.projects ? storyScope.projects.join(', ') : storyScope.project },
      // Safe metadata of every enabled project. No test plan: it is chosen when publishing.
      adoProjects: baseConfig.targets.map((t) => ({ project: t.project })),
      multiProject: baseConfig.targets.length > 1,
      defaultStory, defaultStoryEnv: STORY_ENV, defaultStoryError,
      actor, authorizedReviewers: config.publish.authorizedReviewers, actorAuthorized: config.publish.authorizedReviewers.map((r) => r.toLowerCase()).includes(actor.toLowerCase()),
      artifactRoot: path.relative(repoRoot, config.artifactRoot) || '.',
      models: { analysis: config.model, publication: config.publish.model },
      limits: { maxTestCases: config.generation.maxTestCases, allowTicketValues: config.generation.allowTicketValues, timeoutMs: config.timeoutMs },
      integrations: { claudeCli: config.claudePath ? 'configured path' : 'resolved from PATH at run time', adoRest: client || (sharedMulti && pat) ? 'available' : 'unavailable (no PAT)', mcpConnector: 'used by Claude sessions (verified per run)' },
      writeControls: 'Writes need ADO_ALLOW_WRITES=true in .env, an authorized reviewer, an approved plan and an explicit confirmation. These cannot be changed from the browser.',
      configuration,
      largeContext: workspaceSettings.largeContext(),
      budget: { ...workspaceSettings.budget(), caps: budgetCaps() },
    });
  });

  /** The configured budget cap of each kind of session, in USD (shown by the Unlock budget switch; null when the setting is invalid). */
  const budgetCaps = (): Array<{ label: string; usd: number | null; note?: string }> => {
    let browser: number | null = null;
    try { browser = browserBudgetUsd(browserEnvSources(repoRoot, process.env, config.project)); } catch { /* shown as unknown */ }
    return [
      { label: 'Analysis', usd: config.maxBudgetUsd },
      { label: 'Test design and repair', usd: config.generation.generateBudgetUsd },
      { label: 'Review', usd: config.generation.reviewBudgetUsd },
      { label: 'Publication', usd: config.publish.budgetUsd },
      { label: 'Browser and agent sessions', usd: browser, note: 'per session; the Planner and Generator agents per batch' },
    ];
  };

  // Unlock budget: sessions started afterwards run without a budget cap. Refused while a job is queued or running, like large-context mode.
  api.put('/settings/budget', (req, res) => {
    const { unlocked } = body(Bodies.budget, req);
    if (jobs.hasActive()) throw new HttpError(409, 'A job is running or queued. Change Unlock budget when no job is running.', 'job-active');
    res.json({ ...workspaceSettings.setBudgetUnlocked(unlocked, actor), caps: budgetCaps() });
  });

  // Large-context mode for new runs and executions. Refused while a job is queued or running, so no job sees both modes.
  api.put('/settings/large-context', (req, res) => {
    const { enabled } = body(Bodies.largeContext, req);
    if (jobs.hasActive()) throw new HttpError(409, 'A job is running or queued. Change large-context mode when no job is running.', 'job-active');
    res.json(workspaceSettings.setLargeContext(enabled, actor));
  });

  api.post('/story/resolve', (req, res) => {
    const { input } = body(Bodies.input, req);
    try { const s = resolveInput(input); res.json({ storyId: s.storyId, project: s.project, input: canonicalInput(s) }); } catch (error) {
      if (error instanceof AdoProjectError) throw new HttpError(409, error.message, `ado-project-${error.code}`);
      throw new HttpError(400, (error as Error).message);
    }
  });

  /**
   * Read-only display aid: the title and type of the story in its own project, read live through the existing REST client.
   * The input is resolved exactly like `/story/resolve` (no organization, project or URL beyond it). It never writes, never
   * starts Claude and returns nothing but the sanitized title and type; any failure is a null title, not an error.
   */
  api.post('/story/title', async (req, res) => {
    const { input } = body(Bodies.input, req);
    let story: StoryInput;
    try { story = resolveInput(input); } catch (error) {
      if (error instanceof AdoProjectError) throw new HttpError(409, error.message, `ado-project-${error.code}`);
      throw new HttpError(400, (error as Error).message);
    }
    const none = { title: null, type: null };
    if (!connection || !client) { res.json(none); return; }
    try {
      const [item] = await client.getWorkItemsBatch([story.storyId], ['System.Title', 'System.WorkItemType', 'System.TeamProject']);
      const text = (v: unknown, max: number): string | null => { const t = typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max) : ''; return t || null; };
      const inProject = String(item?.fields['System.TeamProject'] ?? '').toLowerCase() === connection.project.toLowerCase();
      res.json(item && inProject ? { title: text(item.fields['System.Title'], 300), type: text(item.fields['System.WorkItemType'], 60) } : none);
    } catch { res.json(none); }
  });

  api.get('/stories', (_req, res) => {
    res.json(listStories(config.artifactRoot).map((storyId) => { const runs = listRuns(config.artifactRoot, storyId); return { storyId, runs: runs.length, latest: runs.at(-1) ?? null }; }));
  });

  api.get('/stories/:storyId/runs', (req, res) => { res.json(listRuns(config.artifactRoot, storyParam(req.params.storyId))); });

  const run = (req: Request) => ({ storyId: storyParam(String(req.params.storyId)), runId: runParam(String(req.params.runId)) });

  api.get('/stories/:storyId/runs/:runId', (req, res) => {
    const { storyId, runId } = run(req);
    const view = readRunView(config.artifactRoot, storyId, runId);
    const ws = view.design ? workspaces.read(storyId, runId) : null;
    res.json(overviewView(view, ws, ws ? workspaces.evaluate(ws) : null, registry.read(storyId)));
  });

  api.get('/stories/:storyId/runs/:runId/source', (req, res) => {
    const { storyId, runId } = run(req);
    const view = readRunView(config.artifactRoot, storyId, runId);
    if (!view.dossier) throw new HttpError(404, view.tampered.includes('discovery.json') ? 'discovery.json failed hash verification and is withheld.' : 'This run has no discovery data.');
    res.json(sourceView(view.dossier));
  });

  api.get('/stories/:storyId/runs/:runId/source/raw', (req, res) => {
    const { storyId, runId } = run(req);
    const view = readRunView(config.artifactRoot, storyId, runId);
    if (!view.dossier) throw new HttpError(404, 'This run has no discovery data.');
    res.json(view.dossier);
  });

  api.get('/stories/:storyId/runs/:runId/analysis', (req, res) => {
    const { storyId, runId } = run(req);
    const view = readRunView(config.artifactRoot, storyId, runId);
    res.json({ analysis: view.analysis, valid: view.analysisValid, issues: view.analysisIssues, problems: view.problems });
  });

  api.get('/stories/:storyId/runs/:runId/design', (req, res) => {
    const { storyId, runId } = run(req);
    const view = readRunView(config.artifactRoot, storyId, runId);
    res.json({ design: view.design, valid: view.designValid, issues: view.designIssues, review: view.review, reviewStatus: view.reviewStatus, status: view.summary.status, statusReasons: view.summary.statusReasons });
  });

  // ---- supplementary resources (Milestone R.8B-B1): one story-scoped collection shared by Analyze, Generate and Execute
  // R.8B-B3: the view also says which document sources are available; an unconfigured provider is never offered.
  const resourcesView = (storyId: number) => ({ ...resources.view(storyId), documentSources: documentSourceAvailability(Boolean(connection && client)) });
  api.get('/stories/:storyId/resources', (req, res) => { res.json(resourcesView(storyParam(req.params.storyId))); });
  // R.8B-B2: existing ADO test suites. Read-only provider operations, each started explicitly by the user, against
  // the configured plan only (no organization, project, plan or URL from the client). Nothing here stores anything.
  // The plan is the one the person names (its ID); it is read live (read-only) and must belong to the configured
  // organization and project. Its real name is what the provider and the stored provenance use.
  const suiteProvider = async (planId: number) => {
    const { connection: conn, client: cl } = adoConnection();
    const t = config.target;
    const live = await inspectPlanAndSuite(cl, { organization: t.organization, project: t.project }, planId);
    const bound = bindPlan(conn, { planId: live.plan.id, planName: live.plan.name });
    return new SuiteProvider({ tm: new TestManagementService(cl, bound), client: cl, configured: bound, target: t, now: deps.now });
  };
  const suiteOpts = (storyId: number) => ({ storyId, allowTicketValues: config.generation.allowTicketValues });
  api.post('/stories/:storyId/resources/ado-suite/discover', async (req, res) => {
    const storyId = storyParam(req.params.storyId);
    const b = body(Bodies.suiteDiscover, req);
    workspaces.authorize(actor, 'look up an Azure DevOps suite for a supplementary resource');
    const suiteId = parseSuiteReference(b.suite); // a pasted URL is refused before anything is requested
    res.json(await (await suiteProvider(b.planId)).discover(suiteId, suiteOpts(storyId)));
  });
  api.post('/stories/:storyId/resources/ado-suite/retrieve', async (req, res) => {
    const storyId = storyParam(req.params.storyId);
    const b = body(Bodies.suiteRetrieve, req);
    workspaces.authorize(actor, 'retrieve Azure DevOps test cases for a supplementary resource');
    const suiteId = parseSuiteReference(b.suite);
    const { content: _content, ...preview } = await (await suiteProvider(b.planId)).retrieve(suiteId, b.caseIds, suiteOpts(storyId));
    res.json(preview);
  });

  registerLibraryRoutes({
    api, library, actor, suiteProvider,
    allowTicketValues: config.generation.allowTicketValues, now: deps.now,
  });
  registerRunResourceRoutes({
    api, store: runOnly, actor, parseStory: storyParam,
    suiteProvider, wikiProvider: () => wikiProvider(), target: () => config.target, allowTicketValues: config.generation.allowTicketValues,
  });

  // R.8B-B3: external documents. Each read is an explicit user action; nothing is stored by a preview.
  const wikiProvider = () => {
    const a = adoConnection();
    return new WikiProvider({ client: a.client, configured: { organization: a.connection.organization, project: a.connection.project }, target: config.target, now: deps.now });
  };
  const decodeUpload = (b64: string): Buffer => {
    if (b64.length % 4 !== 0) throw new HttpError(400, 'The uploaded file is not valid base64.');
    const buf = Buffer.from(b64, 'base64');
    if (buf.length > DOCUMENT_LIMITS.maxUploadBytes) throw new HttpError(422, `The file is larger than ${DOCUMENT_LIMITS.maxUploadBytes} bytes.`);
    return buf;
  };
  const docOpts = (storyId: number) => ({ storyId, allowTicketValues: config.generation.allowTicketValues, now: deps.now });
  api.post('/stories/:storyId/resources/external-document/upload/preview', async (req, res) => {
    const storyId = storyParam(req.params.storyId);
    const b = body(Bodies.docUpload, req);
    workspaces.authorize(actor, 'import a document for a supplementary resource');
    const { content: _content, ...preview } = await previewUpload(b.name, decodeUpload(b.dataBase64), docOpts(storyId));
    res.json(preview);
  });
  api.post('/stories/:storyId/resources/external-document/wiki/retrieve', async (req, res) => {
    const storyId = storyParam(req.params.storyId);
    const b = body(Bodies.docWiki, req);
    workspaces.authorize(actor, 'retrieve an Azure DevOps Wiki page for a supplementary resource');
    const ref = parseWikiReference(b, config.target);
    const { content: _content, ...preview } = await wikiProvider().retrieve(ref, docOpts(storyId));
    res.json(preview);
  });

  api.post('/stories/:storyId/resources', async (req, res) => {
    const storyId = storyParam(req.params.storyId);
    const { suite: ref, document: doc, ...b } = body(Bodies.resAdd, req);
    if ((b.type === 'ado-suite') !== Boolean(ref)) throw new HttpError(400, b.type === 'ado-suite' ? 'A suite resource needs the suite, the selected cases and the preview you reviewed.' : 'Only a suite resource has suite details.');
    if ((b.type === 'external-document') !== Boolean(doc)) throw new HttpError(400, b.type === 'external-document' ? 'A document resource needs the document and the preview you reviewed.' : 'Only a document resource has document details.');
    // The stored content is retrieved again and must match the preview the user reviewed (never taken from the body).
    const suite = ref ? (workspaces.authorize(actor, 'add a supplementary resource'), await (await suiteProvider(ref.planId)).retrieveForSave(parseSuiteReference(ref.suite), ref.caseIds, ref.expectedRetrievalSha256, suiteOpts(storyId))) : undefined;
    let document;
    if (doc) {
      workspaces.authorize(actor, 'add a supplementary resource');
      if (doc.source === 'upload') document = await uploadForSave(doc.name, decodeUpload(doc.dataBase64), doc.expectedPreviewSha256, docOpts(storyId));
      else { const { source: _s, expectedPreviewSha256, ...wref } = doc; document = await wikiProvider().retrieveForSave(parseWikiReference(wref, config.target), expectedPreviewSha256, docOpts(storyId)); }
    }
    const e = await resources.add(storyId, { actor, ...b, suite, document });
    res.status(201).json({ resourceId: e.resourceId, ...resourcesView(storyId) });
  });
  api.put('/stories/:storyId/resources/:resourceId', async (req, res) => {
    const storyId = storyParam(req.params.storyId);
    const resourceId = resourceParam(req.params.resourceId);
    const { suite: ref, document: doc, ...b } = body(Bodies.resEdit, req);
    let suite;
    let document;
    if (doc) {
      const source = resources.documentSource(storyId, resourceId);
      if (!source) throw new HttpError(400, `${resourceId} is not a document resource.`);
      if (source.kind !== doc.source) throw new HttpError(400, `${resourceId} came from ${source.kind === 'upload' ? 'an uploaded file' : 'an Azure DevOps Wiki page'}; add a new resource for another source.`);
      workspaces.authorize(actor, 'edit a supplementary resource');
      // An upload is replaced by the re-sent file; a Wiki page is refreshed from its recorded wiki and page ID.
      document = doc.source === 'upload'
        ? await uploadForSave(doc.name, decodeUpload(doc.dataBase64), doc.expectedPreviewSha256, docOpts(storyId))
        : source.kind === 'ado-wiki' ? await wikiProvider().retrieveForSave({ wiki: source.wikiId, page: { id: source.pageId } }, doc.expectedPreviewSha256, docOpts(storyId)) : undefined;
    }
    if (ref) {
      const source = resources.suiteSource(storyId, resourceId);
      if (!source) throw new HttpError(400, `${resourceId} is not a suite resource.`);
      workspaces.authorize(actor, 'edit a supplementary resource');
      // A refresh always uses the plan the resource was retrieved from (the client cannot change it).
      suite = await (await suiteProvider(source.planId)).retrieveForSave(source.suiteId, ref.caseIds, ref.expectedRetrievalSha256, suiteOpts(storyId));
    }
    await resources.edit(storyId, { actor, resourceId, ...b, suite, document });
    res.json(resourcesView(storyId));
  });
  api.post('/stories/:storyId/resources/:resourceId/:action', async (req, res) => {
    const storyId = storyParam(req.params.storyId);
    const resourceId = resourceParam(req.params.resourceId);
    const action = req.params.action;
    if (action === 'accept') { const b = body(Bodies.resAccept, req); await resources.accept(storyId, { actor, resourceId, ...b }); }
    else if (action === 'reject') { const b = body(Bodies.resReject, req); await resources.reject(storyId, { actor, resourceId, ...b }); }
    else if (action === 'select') { const b = body(Bodies.rev, req); await resources.select(storyId, { actor, resourceId, ...b }); }
    else if (action === 'deselect') { const b = body(Bodies.rev, req); await resources.deselect(storyId, { actor, resourceId, ...b }); }
    else if (action === 'retire') { const b = body(Bodies.resRetire, req); await resources.retire(storyId, { actor, resourceId, ...b }); }
    else throw new HttpError(404, 'Unknown resource action.');
    res.json(resourcesView(storyId));
  });
  /** A run's frozen snapshot (never the current collection) and what a new plan of the run would use. */
  api.get('/stories/:storyId/runs/:runId/resources', (req, res) => {
    const { storyId, runId } = run(req);
    const view = readRunView(config.artifactRoot, storyId, runId);
    const r = readRunSnapshot(config.artifactRoot, storyId, runId);
    const s = r.snapshot;
    let planning: Record<string, unknown> | null = null;
    let planningProblem: string | null = null;
    if (!r.problem) {
      try {
        const ctx = buildPlanContext(s, resources.resolve(storyId, ['execution-planning']));
        planning = { inherited: snapshotSummary(ctx?.inherited?.resources ?? []), additional: snapshotSummary(ctx?.additional?.resources ?? []), excluded: ctx?.additional?.excluded ?? [], digest: ctx?.digest ?? null };
      } catch (error) { if (!(error instanceof ResourceError)) throw error; planningProblem = error.message; }
    }
    res.json({
      recorded: view.manifest.supplementaryResources !== undefined, problem: r.problem,
      snapshot: s ? { createdAt: s.createdAt, collectionRevision: s.collectionRevision, stagesRun: s.stagesRun, digest: s.digest, resources: snapshotSummary(s.resources), excluded: s.excluded } : null,
      planning, planningProblem,
    });
  });

  // ---- review workspace
  const wsView =(storyId: number, runId: string) => {
    const ws = workspaces.require(storyId, runId);
    return workspaceView(ws, workspaces.evaluate(ws), readRunView(config.artifactRoot, storyId, runId), registry.read(storyId));
  };

  api.get('/stories/:storyId/runs/:runId/workspace', (req, res) => {
    const { storyId, runId } = run(req);
    const ws = workspaces.read(storyId, runId);
    if (!ws) { res.json({ workspace: null }); return; }
    res.json(wsView(storyId, runId));
  });
  api.post('/stories/:storyId/runs/:runId/workspace', async (req, res) => {
    const { storyId, runId } = run(req);
    await workspaces.init(storyId, runId, actor);
    res.status(201).json(wsView(storyId, runId));
  });
  api.get('/stories/:storyId/runs/:runId/workspace/audit', (req, res) => {
    const { storyId, runId } = run(req);
    res.json(workspaces.audit(storyId, runId));
  });
  // Stage 4: read-only views for the review experience. They write nothing and accept no path or content.
  api.get('/stories/:storyId/runs/:runId/workspace/traceability', (req, res) => {
    const { storyId, runId } = run(req);
    res.json(readTraceabilityView(config.artifactRoot, storyId, runId));
  });
  // The export summary describes the import profile (the V2 download), so it applies the same assumption-answer rule.
  const exportAssumptions = (storyId: number, runId: string) => assumptionNotesReader(() => readAssumptionContext(config, workspaces, storyId, runId));
  // The existing Azure DevOps cases' steps come from the run's already harvested dossier (read-only; nothing is fetched or stored).
  const existingOf = (storyId: number, runId: string) => existingCasesOf(readRunView(config.artifactRoot, storyId, runId).dossier);
  api.get('/stories/:storyId/runs/:runId/workspace/export', (req, res) => {
    const { storyId, runId } = run(req);
    const { csv: _csv, ...summary } = buildAdoExport(workspaces.require(storyId, runId).cases, { assumptions: exportAssumptions(storyId, runId), existing: existingOf(storyId, runId) });
    res.json(summary);
  });
  // Display only: the steps of the existing case(s) a reuse case refers to. Never written into the case, the design or the dossier.
  api.get('/stories/:storyId/runs/:runId/workspace/existing-steps', (req, res) => {
    const { storyId, runId } = run(req);
    const existing = existingOf(storyId, runId);
    const cases: Record<string, Array<{ id: number; label: string; title: string | null; steps: Array<{ action: string; expectedResult: string }>; problem: string | null }>> = {};
    for (const wc of workspaces.require(storyId, runId).cases) {
      if (wc.case.disposition !== 'reuse') continue;
      cases[wc.localCaseId] = resolveExistingSteps(wc.case, existing).map((r) => ({ id: r.id, label: reuseLabel(r.id), title: r.title, steps: r.steps, problem: r.problem }));
    }
    res.json({ cases });
  });
  api.get('/stories/:storyId/runs/:runId/workspace/export.csv', (req, res) => {
    const { storyId, runId } = run(req);
    // The Azure DevOps import profile (V2) is opt-in; without it the file is exactly what it always was. Its Area Path is the story's Azure DevOps project name.
    const profile = req.query.profile;
    if (profile !== undefined && profile !== 'import') throw new HttpError(400, 'Unknown export profile.');
    const areaPath = profile === 'import' ? resolveStoryTarget({ targets: config.targets, evidence: readProjectEvidence(config.artifactRoot, storyId), selection: null }).project : null;
    const result = buildAdoExport(workspaces.require(storyId, runId).cases, areaPath ? { importProfile: { areaPath }, assumptions: exportAssumptions(storyId, runId), existing: existingOf(storyId, runId) } : {});
    if (result.included.length === 0) throw new HttpError(409, 'No approved case can be exported.', 'nothing-to-export');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Disposition', `attachment; filename="gatekeeper-${storyId}-${runId}-${areaPath ? 'ado-import' : 'test-cases'}.csv"`);
    res.type('text/csv; charset=utf-8').send(result.csv);
  });
  api.post('/stories/:storyId/runs/:runId/workspace/validate/:caseId', (req, res) => {
    const { storyId, runId } = run(req);
    const id = req.params.caseId === 'new' ? null : caseParam(req.params.caseId);
    res.json({ issues: workspaces.validateDraft(storyId, runId, id, body(Bodies.validate, req).content) });
  });
  api.put('/stories/:storyId/runs/:runId/workspace/cases/:caseId', async (req, res) => {
    const { storyId, runId } = run(req);
    const b = body(Bodies.edit, req);
    const r = await workspaces.editCase(storyId, runId, { actor, expectedRevision: b.expectedRevision, localCaseId: caseParam(req.params.caseId), expectedCaseRevision: b.expectedCaseRevision, content: b.content });
    res.json({ issues: r.issues, ...wsView(storyId, runId) });
  });
  api.post('/stories/:storyId/runs/:runId/workspace/cases', async (req, res) => {
    const { storyId, runId } = run(req);
    const b = body(Bodies.add, req);
    const r = await workspaces.addManualCase(storyId, runId, { actor, expectedRevision: b.expectedRevision, content: b.content });
    res.status(201).json({ localCaseId: r.case.localCaseId, issues: r.issues, ...wsView(storyId, runId) });
  });
  api.post('/stories/:storyId/runs/:runId/workspace/cases/:caseId/:action', async (req, res) => {
    const { storyId, runId } = run(req);
    const localCaseId = caseParam(req.params.caseId);
    const action = req.params.action;
    if (action === 'exclude') { const b = body(Bodies.reason, req); await workspaces.excludeCase(storyId, runId, { actor, expectedRevision: b.expectedRevision, localCaseId, reason: b.reason }); }
    else if (action === 'restore') { const b = body(Bodies.rev, req); await workspaces.restoreCase(storyId, runId, { actor, expectedRevision: b.expectedRevision, localCaseId }); }
    else if (action === 'revoke') { const b = body(Bodies.reason, req); await workspaces.revokeApproval(storyId, runId, { actor, expectedRevision: b.expectedRevision, localCaseId, reason: b.reason }); }
    else if (action === 'approve') {
      const b = body(Bodies.approve, req);
      await approveOne(storyId, runId, b.expectedRevision, { localCaseId, expectedCaseRevision: b.expectedCaseRevision, expectedContentHash: b.expectedContentHash }, b.note);
    } else throw new HttpError(404, 'Unknown case action.');
    res.json(wsView(storyId, runId));
  });

  /** Approval of one reviewed revision: marks it ready (if needed) and approves it; both are audited. */
  async function approveOne(storyId: number, runId: string, expectedRevision: number, c: { localCaseId: string; expectedCaseRevision: number; expectedContentHash: string }, note?: string): Promise<number> {
    let rev = expectedRevision;
    const current = workspaces.require(storyId, runId).cases.find((x) => x.localCaseId === c.localCaseId);
    if (current && current.state !== 'ReadyForApproval') {
      await workspaces.markReady(storyId, runId, { actor, expectedRevision: rev, localCaseId: c.localCaseId, expectedCaseRevision: c.expectedCaseRevision });
      rev += 1;
    }
    await workspaces.approveCase(storyId, runId, { actor, expectedRevision: rev, ...c, note });
    return rev + 1;
  }

  api.post('/stories/:storyId/runs/:runId/workspace/approve-selected', async (req, res) => {
    const { storyId, runId } = run(req);
    const b = body(Bodies.bulk, req);
    const ws = workspaces.require(storyId, runId);
    if (ws.revision !== b.expectedRevision) throw new StaleRevisionError(`Workspace changed since you loaded it (expected revision ${b.expectedRevision}, current ${ws.revision}).`, b.expectedRevision, ws.revision);
    const ev = workspaces.evaluate(ws);
    let rev = ws.revision;
    const approved: string[] = [];
    const skipped: Array<{ localCaseId: string; reason: string }> = [];
    for (const c of b.cases) {
      const wc = ws.cases.find((x) => x.localCaseId === c.localCaseId);
      const reasons = !wc ? ['not in this workspace'] : wc.state === 'Approved' ? ['already approved'] : ev.readiness[c.localCaseId]?.ready ? [] : ev.readiness[c.localCaseId]?.reasons ?? ['not ready'];
      if (wc && (wc.revision !== c.expectedCaseRevision || wc.contentHash !== c.expectedContentHash)) reasons.push('changed since you loaded it');
      if (reasons.length) { skipped.push({ localCaseId: c.localCaseId, reason: reasons.join('; ') }); continue; }
      try { rev = await approveOne(storyId, runId, rev, c); approved.push(c.localCaseId); } catch (error) {
        skipped.push({ localCaseId: c.localCaseId, reason: (error as Error).message });
        rev = workspaces.require(storyId, runId).revision;
      }
    }
    res.json({ approved, skipped, ...wsView(storyId, runId) });
  });

  api.post('/stories/:storyId/runs/:runId/workspace/findings/:findingId/resolve', async (req, res) => {
    const { storyId, runId } = run(req);
    const b = body(Bodies.resolve, req);
    await workspaces.resolveFinding(storyId, runId, { actor, expectedRevision: b.expectedRevision, findingId: findingParam(req.params.findingId), kind: b.kind, rationale: b.rationale });
    res.json(wsView(storyId, runId));
  });
  api.post('/stories/:storyId/runs/:runId/workspace/clarifications', async (req, res) => {
    const { storyId, runId } = run(req);
    const b = body(Bodies.clarify, req);
    await workspaces.addClarification(storyId, runId, { actor, expectedRevision: b.expectedRevision, text: b.text, relatesTo: b.relatesTo });
    res.json(wsView(storyId, runId));
  });
  api.post('/stories/:storyId/runs/:runId/workspace/reassess', async (req, res) => {
    const { storyId, runId } = run(req);
    const b = body(Bodies.reassess, req);
    await workspaces.recordStoryReassessment(storyId, runId, { actor, expectedRevision: b.expectedRevision, toRevision: b.toRevision, rationale: b.rationale });
    res.json(wsView(storyId, runId));
  });
  api.put('/stories/:storyId/runs/:runId/workspace/destination', async (req, res) => {
    const { storyId, runId } = run(req);
    const b = body(Bodies.destination, req);
    await workspaces.saveDestination(storyId, runId, { actor, expectedRevision: b.expectedRevision, destination: b.destination });
    res.json(wsView(storyId, runId));
  });

  // ---- jobs (Claude workflows)
  /** Stage 3: library and run-only resources for a new run, resolved and checked now; undefined when the job did not ask for them. */
  const referenceResources = async (storyId: number, stages: ResourceStage[], opt: z.infer<typeof JobResources> | undefined) => {
    // A list holds the story resources a person selected for this run; an empty list selects none.
    const ro = Array.isArray(opt?.runOnly) ? (opt.runOnly.length ? opt.runOnly : false) : Boolean(opt?.runOnly);
    if (!opt?.library && !ro) return undefined;
    return resolveReferenceResources({ config, library, runOnly, suiteProvider, wikiProvider: () => wikiProvider(), now: deps.now }, storyId, stages, { library: Boolean(opt?.library), runOnly: ro });
  };
  /** The pipeline's deps for a job: the job's Claude runner, stage announcements, the run's ID as soon as it exists, and the credentials to keep out of files. */
  const pipelineJobDeps = (ctx: JobContext) => ({
    run: jobRunner(ctx), onStage: (label: string) => ctx.stage(label), onRunCreated: (runId: string) => ctx.setRunId(runId),
    executable: deps.claudeExecutable, plan: deps.analysisPlan, now: deps.now, secrets: () => credentialForms(),
  });
  api.post('/jobs/analyze', (req, res) => {
    const jb = body(Bodies.jobInput, req);
    const input = resolveOrThrow(jb.input);
    const job = jobs.submit({ kind: 'analyze', storyId: input.storyId }, async (ctx) => {
      const libraryResources = await referenceResources(input.storyId, ['analysis'], jb.resources);
      const r = await analyzeStory(input, config, { run: jobRunner(ctx), executable: deps.claudeExecutable, plan: deps.analysisPlan, ...(libraryResources ? { libraryResources } : {}) });
      const runId = r.artifactDir ? path.basename(r.artifactDir) : null;
      return { state: runStatusToJob(r.status, r.failure?.kind), runId, result: { status: r.status, issues: r.issues.length }, error: r.failure?.message ?? null };
    });
    res.status(202).json(job);
  });
  api.post('/jobs/generate', (req, res) => {
    const jb = body(Bodies.generateInput, req);
    const input = resolveOrThrow(jb.input);
    // The chosen run must be a completed, usable run of this story: checked now, read again (and frozen) when the run's fetch stage runs.
    const from = jb.clarificationsFrom;
    if (from) executeReview.agentContext(input.storyId, from);
    const job = jobs.submit({ kind: 'generate', storyId: input.storyId }, async (ctx) => {
      const libraryResources = await referenceResources(input.storyId, ['analysis', 'generation', 'review'], jb.resources);
      const request = { input: jb.input, resources: { ...(jb.resources?.library !== undefined ? { library: jb.resources.library } : {}), ...(jb.resources?.runOnly !== undefined ? { runOnly: jb.resources.runOnly } : {}) }, ...(from ? { clarificationsFrom: from } : {}) };
      // The run exists as soon as the job starts (its ID is shown while the stages work); a stage failure keeps everything done so far.
      const r = await generateForStory(input, config, 'generate', { ...pipelineJobDeps(ctx), request, ...(libraryResources ? { libraryResources } : {}), ...(from ? { clarifications: () => executeReview.agentContext(input.storyId, from) } : {}) });
      // Only a run whose five stages all completed is complete; one with open findings stays reviewable (incomplete, CLI exit code 3).
      return generateJobOutcome(r);
    });
    res.status(202).json(job);
  });
  registerPipelineRoutes({
    api, config, jobs, storyParam, runParam, jobDeps: pipelineJobDeps,
    resourcesFor: (storyId, request) => referenceResources(storyId, ['analysis', 'generation', 'review'], request),
    clarificationsFor: (storyId, sourceRunId) => () => executeReview.agentContext(storyId, sourceRunId),
  });
  // Review redesign (Stage R1): gaps and required test data of one completed run. Test case approvals stay in the workspace routes above.
  registerReviewRoutes({
    api, config, storyParam, runParam, actor, badRequest: (message) => new HttpError(400, message),
    service: new ReviewService(config, { now: deps.now, assertRunUsable: (storyId, runId) => { workspaces.loadRun(storyId, runId); }, readWorkspace: (storyId, runId) => workspaces.read(storyId, runId), syncDecisions: (storyId, runId, caseIds) => workspaces.syncDecisions(storyId, runId, caseIds) }),
    // The story list spans every configured ADO project, so it verifies the run itself and leaves the ADO-project check to each story's routes.
    listingService: new ReviewService(config, { now: deps.now, assertRunUsable: (storyId, runId) => { loadStoredRun(config.artifactRoot, storyId, runId); }, readWorkspace: (storyId, runId) => workspaces.read(storyId, runId) }),
  });
  // Playwright Tests workflow (Execute). The view has no syncDecisions, so opening it writes nothing. Stage E2: one planner attempt as a job,
  // through the existing guarded, read-only browser path (the engine's browser test doubles are shared, so tests run without Edge or Claude).
  const executeReview = new ReviewService(config, { now: deps.now, assertRunUsable: (storyId, runId) => { workspaces.loadRun(storyId, runId); }, readWorkspace: (storyId, runId) => workspaces.read(storyId, runId) });
  const playwrightPlanner = (ctx?: JobContext) => new PlaywrightPlanService(config, executeReview, workspaces, { now: deps.now, edgeVersion: deps.edgeVersion, run: ctx ? jobRunner(ctx) : baseRun, executable: deps.claudeExecutable, ...deps.executionEngine });
  const playwrightGenerator = (ctx?: JobContext) => new PlaywrightGenerateService(config, executeReview, workspaces, { now: deps.now, run: ctx ? jobRunner(ctx) : baseRun, executable: deps.claudeExecutable });
  const executionStories = (ctx?: JobContext) => new ExecutionStoryService(config, executeReview, workspaces, { now: deps.now, run: ctx ? jobRunner(ctx) : baseRun, executable: deps.claudeExecutable });
  // Which Save Plan or Execute job of the story is queued or running ('execute' wins when both are listed). They exclude each other.
  const playwrightJobActive = (storyId: number, runId: string): false | 'plan' | 'execute' => {
    const live = jobs.list().filter((j) => (j.kind === 'execution-playwright-plan' || j.kind === 'execution-playwright-execute') && j.storyId === storyId && (j.runId === null || j.runId === runId) && (j.state === 'queued' || j.state === 'running'));
    return live.some((j) => j.kind === 'execution-playwright-execute') ? 'execute' : live.length ? 'plan' : false;
  };
  const execPlaywrightPlanner = (ctx?: JobContext) => new ExecutionPlaywrightPlanService(config, executionStories(ctx), playwrightPlanner(ctx), { now: deps.now, executeCheck: (ids) => execPwExecutor().readiness(ids), jobActive: playwrightJobActive, ...(deps.plannerAgent ? { plannerAgent: deps.plannerAgent } : {}) });
  // V2 Execute: one job = generate (valid tests are reused) -> run -> report, from the existing services only. Readiness is the backend's.
  const execPwReporter = new ExecutionPlaywrightReportService(config, { now: deps.now, render: deps.reportRenderer });
  const execPwGenerator = (ctx?: JobContext) => new ExecutionPlaywrightGenerateService(config, executionStories(ctx), { now: deps.now, run: ctx ? jobRunner(ctx) : baseRun, executable: deps.claudeExecutable, ...(deps.generatorAgent ? { generatorAgent: deps.generatorAgent, signedIn: playwrightPlanner(ctx) } : {}) });
  const execPwHealer = (ctx?: JobContext) => new ExecutionPlaywrightHealService(config, executionStories(ctx), { now: deps.now, ...(deps.healerAgent ? { healerAgent: deps.healerAgent, signedIn: playwrightPlanner(ctx) } : {}) });
  const execPwRunService = new ExecutionPlaywrightRunService(config, executionStories(), { now: deps.now, edgeVersion: deps.edgeVersion, ...deps.executionEngine, ...(deps.executionPlaywright?.run ?? {}) });
  const execPwExecutor = (ctx?: JobContext) => new ExecutionPlaywrightExecuteService(config, executionStories(), execPwGenerator(ctx), deps.executionPlaywright?.runner ?? execPwRunService, execPwReporter, { now: deps.now, jobActive: playwrightJobActive, ...(deps.executionEngine?.browserConfig ? { browserConfig: deps.executionEngine.browserConfig } : {}), ...(deps.executionEngine?.environmentPolicy ? { environmentPolicy: deps.executionEngine.environmentPolicy } : {}) });
  const storyRunner = (ctx?: JobContext) => new ExecutionStoryRunService(config, executionStories(), { now: deps.now, edgeVersion: deps.edgeVersion, ...deps.executionEngine, run: ctx ? jobRunner(ctx) : baseRun, executable: deps.claudeExecutable, render: deps.reportRenderer });
  const playwrightRunner = (_ctx?: JobContext) => new PlaywrightRunService(config, executeReview, workspaces, { now: deps.now, edgeVersion: deps.edgeVersion, ...deps.executionEngine, ...(deps.playwrightRunner ?? {}) });
  registerExecuteRoutes({
    api, config, actor, storyParam, runParam, review: executeReview, planner: playwrightPlanner(), generator: playwrightGenerator(), runner: playwrightRunner(),
    stories: executionStories(),
    execPlan: execPlaywrightPlanner(),
    startExecPlan: ({ storyId, runId, executionId, instructions }) => jobs.submit({ kind: 'execution-playwright-plan', storyId, runId }, async (ctx) => {
      const r = await execPlaywrightPlanner(ctx).savePlan({ storyId, runId, executionId, actor, progress: ctx, ...(instructions !== undefined ? { instructions } : {}) });
      return { state: r.status === 'succeeded' ? 'completed' : r.status === 'cancelled' ? 'cancelled' : 'failed', runId, result: { executionId, status: r.status, ...(r.planned !== undefined ? { planned: r.planned, skipped: r.skipped ?? [] } : {}) }, error: r.failure ? r.failure.message.slice(0, 1500) : null };
    }),
    execute: execPwExecutor(),
    startExecute: ({ storyId, runId, executionId, typedName }) => jobs.submit({ kind: 'execution-playwright-execute', storyId, runId }, async (ctx) => {
      const r = await execPwExecutor(ctx).execute({ storyId, runId, executionId, typedName, actor, progress: ctx });
      return { state: r.status, runId, result: { executionId, status: r.status, phase: r.phase, generation: r.generation, run: r.run, report: r.report }, error: r.failure ? r.failure.message.slice(0, 1500) : null };
    }),
    heal: execPwHealer(),
    startHeal: ({ storyId, runId, executionId, typedName }) => jobs.submit({ kind: 'execution-playwright-execute', storyId, runId }, async (ctx) => {
      // One job: repair the failed tests, then the ordinary Execute (the repaired tests are valid for the unchanged plan, so nothing is generated again).
      const h = await execPwHealer(ctx).heal({ storyId, runId, executionId, actor, progress: ctx });
      if (h.status === 'cancelled') return { state: 'cancelled', runId, result: { executionId, status: 'cancelled', phase: 'heal', heal: h }, error: null };
      if (h.status === 'failed') ctx.log('The tests could not be repaired. The earlier tests are run again.', 'warn');
      const r = await execPwExecutor(ctx).execute({ storyId, runId, executionId, typedName, actor, progress: ctx });
      return { state: r.status, runId, result: { executionId, status: r.status, phase: r.phase, generation: r.generation, run: r.run, report: r.report, heal: h }, error: r.failure ? r.failure.message.slice(0, 1500) : null };
    }),
    storyRun: storyRunner(),
    startStoryRun: ({ storyId, runId, executionId }) => jobs.submit({ kind: 'execution-story-run', storyId, runId }, async (ctx) => {
      const r = await storyRunner(ctx).run({ storyId, runId, executionId, actor, progress: ctx });
      return { state: r.status === 'succeeded' ? 'completed' : r.status === 'cancelled' ? 'cancelled' : 'failed', runId, result: { executionId, status: r.status, totalTokens: r.totalTokens }, error: r.failure ? r.failure.message.slice(0, 1500) : null };
    }),
    startStory: ({ storyId, runId }) => jobs.submit({ kind: 'execution-story', storyId, runId }, async (ctx) => {
      const r = await executionStories(ctx).generate({ storyId, runId, progress: ctx });
      return { state: r.status === 'succeeded' ? 'completed' : r.status === 'cancelled' ? 'cancelled' : 'failed', runId, result: { executionId: r.executionId, status: r.status, storyState: r.state }, error: r.failure ? [r.failure.message, ...r.issues].join(' | ').slice(0, 1500) : null };
    }),
    startRun: ({ storyId, runId, generationId, typedName, acknowledgeWrites }) => jobs.submit({ kind: 'playwright-run', storyId, runId }, async (ctx) => {
      const r = await playwrightRunner(ctx).run({ storyId, runId, generationId, typedName, acknowledgeWrites, actor, progress: ctx });
      return { state: r.status, runId, result: { executionRunId: r.executionRunId, status: r.status }, error: r.failure?.message ?? null };
    }),
    startGenerate: ({ storyId, runId }) => jobs.submit({ kind: 'playwright-generate', storyId, runId }, async (ctx) => {
      const r = await playwrightGenerator(ctx).generate({ storyId, runId, actor, progress: ctx });
      return { state: r.status === 'succeeded' ? 'completed' : r.status === 'cancelled' ? 'cancelled' : 'failed', runId, result: { generationId: r.generationId, status: r.status }, error: r.failure ? [r.failure.message, ...r.issues].join(' | ').slice(0, 1500) : null };
    }),
    startPlan: ({ storyId, runId, environment }) => jobs.submit({ kind: 'playwright-plan', storyId, runId }, async (ctx) => {
      const r = await playwrightPlanner(ctx).plan({ storyId, runId, environment, actor, progress: ctx });
      return { state: r.status === 'succeeded' ? 'completed' : r.status === 'cancelled' ? 'cancelled' : 'failed', runId, result: { attemptId: r.attemptId, planRevision: r.planRevision, status: r.status }, error: r.failure?.message ?? null };
    }),
  });
  api.post('/stories/:storyId/runs/:runId/workspace/review', (req, res) => {
    const { storyId, runId } = run(req);
    const b = body(Bodies.rev, req);
    const current = workspaces.require(storyId, runId);
    // Checked before queueing so a stale page gets an immediate 409 instead of a failed job (re-checked by the service).
    if (current.revision !== b.expectedRevision) throw new StaleRevisionError(`Workspace changed since you loaded it (expected revision ${b.expectedRevision}, current ${current.revision}).`, b.expectedRevision, current.revision);
    const job = jobs.submit({ kind: 'review', storyId, runId }, async (ctx) => {
      const reviewer = new WorkspaceService(config, { now: deps.now, run: jobRunner(ctx), executable: deps.claudeExecutable, clarifications: (s, r) => executeReview.agentContext(s, r) });
      const r = await reviewer.runAdditionalReview(storyId, runId, { actor, expectedRevision: b.expectedRevision });
      return { state: r.status === 'complete' ? 'completed' : runStatusToJob('failed', r.outcome.failure?.kind), runId, result: { reviewId: r.reviewId, status: r.status, findings: r.findings.length }, error: r.status === 'complete' ? null : r.outcome.failure?.message ?? `review ${r.status}` };
    });
    res.status(202).json(job);
  });

  function resolveOrThrow(raw: string): StoryInput {
    try { return resolveInput(raw); } catch (error) { throw new HttpError(400, (error as Error).message); }
  }

  api.get('/jobs', (_req, res) => { res.json(jobs.list(config.project.id).map(({ logs, ...j }) => ({ ...j, logCount: logs.length }))); });
  api.get('/jobs/:jobId', (req, res) => {
    const job = jobs.get(jobParam(req.params.jobId), config.project.id);
    if (!job) throw new HttpError(404, 'Job not found.');
    res.json(job);
  });
  api.post('/jobs/:jobId/cancel', (req, res) => {
    const id = jobParam(req.params.jobId);
    if (!jobs.get(id, config.project.id)) throw new HttpError(404, 'Job not found.');
    res.json(jobs.cancel(id, config.project.id));
  });
  api.get('/jobs/:jobId/events', (req, res) => {
    const id = jobParam(req.params.jobId);
    const job = jobs.get(id, config.project.id);
    if (!job) throw new HttpError(404, 'Job not found.');
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
    const send = (type: string, data: unknown): void => { res.write(`event: ${type}\ndata: ${scrub(JSON.stringify(data))}\n\n`); };
    const { logs, ...state } = job;
    send('state', state);
    for (const l of logs) send('log', l);
    const unsubscribe = jobs.subscribe(id, (e) => send(e.type, e.data), config.project.id);
    const heartbeat = setInterval(() => res.write(': keep-alive\n\n'), 15_000);
    req.on('close', () => { clearInterval(heartbeat); unsubscribe(); });
  });

  // ---- execution planning and approval (Milestone 4B.1) and execution (Milestone 4B.2). Nothing here
  // writes to Azure DevOps. Execution runs only approved cases, through the engine and its gateway.
  const executions = (ctx?: JobContext) => new ExecutionPlanService(config, workspaces, registry, { now: deps.now, run: ctx ? jobRunner(ctx) : baseRun, executable: deps.claudeExecutable });
  const exec = (req: Request) => ({ ...run(req), executionId: execParam(String(req.params.executionId)) });
  const engine = (ctx?: JobContext) => new ExecutionEngine(config, executions(ctx), workspaces, { now: deps.now, edgeVersion: deps.edgeVersion, run: ctx ? jobRunner(ctx) : baseRun, reviewData: executeReview, ...deps.executionEngine });
  const envInfo = (key: string) => {
    try {
      const b = loadEnvironmentBrowserConfig(key, browserEnvSources(repoRoot, process.env, config.project), repoRoot, undefined, config.project);
      return { configured: true, applications: Object.values(b.apps).map((a) => ({ id: a.key, label: a.label })), error: null };
    } catch {
      return { configured: false, applications: [], error: `${key} application settings could not be validated.` };
    }
  };
  const browserInfo = () => ({
    channel: config.project.browserChannel, label: browserName(config.project.browserChannel), mandatory: config.project.policy.browser.channels.length === 1,
    installedVersion: config.project.browserChannel === 'msedge' ? (deps.edgeVersion ?? edgeVersion)() : null,
    environments: Object.fromEntries(config.project.environments.map((e) => [e.id, { ...envInfo(e.id), liveValidated: e.liveValidated }])),
  });

  api.get('/stories/:storyId/runs/:runId/executions', (req, res) => {
    const { storyId, runId } = run(req);
    const svc = executions();
    res.json({ context: svc.context(storyId, runId), browser: browserInfo(), executions: svc.list(storyId, runId), executionEngine: `available (Milestone 4B.2): approved cases only, ${browserName(config.project.browserChannel)}, no Azure DevOps writes` });
  });
  api.get('/stories/:storyId/runs/:runId/executions/:executionId', (req, res) => { res.json(executions().read(exec(req))); });
  api.get('/stories/:storyId/runs/:runId/executions/:executionId/audit', (req, res) => { res.json(executions().audit(exec(req))); });

  api.post('/stories/:storyId/runs/:runId/executions', (req, res) => {
    const { storyId, runId } = run(req);
    const b = body(Bodies.execGenerate, req);
    executions().preflight({ storyId, runId, environment: b.environment, caseIds: b.caseIds });
    const job = jobs.submit({ kind: 'execution-plan', storyId, runId }, async (ctx) => {
      ctx.stage('execution planning');
      // Stage 4: library and run-only resources only when the request asks for them; resolved and checked now, frozen in the plan.
      const libraryResources = await referenceResources(storyId, ['execution-planning'], b.resources);
      const r = await executions(ctx).generate({ storyId, runId, environment: b.environment, caseIds: b.caseIds, actor, signal: ctx.signal, ...(libraryResources ? { libraryResources } : {}) });
      return { state: 'completed', runId, result: { executionId: r.executionId, cases: r.plan.cases.length, revision: r.plan.revision }, error: null };
    });
    res.status(202).json(job);
  });
  api.post('/stories/:storyId/runs/:runId/executions/:executionId/cases/:caseId/regenerate', (req, res) => {
    const k = exec(req);
    const localCaseId = caseParam(req.params.caseId);
    const b = body(Bodies.execRev, req);
    const job = jobs.submit({ kind: 'execution-plan', storyId: k.storyId, runId: k.runId }, async (ctx) => {
      ctx.stage(`regenerating the plan entry for ${localCaseId}`);
      const v = await executions(ctx).regenerateEntry({ ...k, actor, expectedPlanRevision: b.expectedPlanRevision, localCaseId, signal: ctx.signal });
      return { state: 'completed', runId: k.runId, result: { executionId: k.executionId, localCaseId, revision: v.plan.revision }, error: null };
    });
    res.status(202).json(job);
  });
  api.put('/stories/:storyId/runs/:runId/executions/:executionId/cases/:caseId', async (req, res) => {
    const b = body(Bodies.execEdit, req);
    res.json(await executions().editEntry({ ...exec(req), actor, expectedPlanRevision: b.expectedPlanRevision, localCaseId: caseParam(req.params.caseId), expectedEntryRevision: b.expectedEntryRevision, draft: b.draft }));
  });
  api.post('/stories/:storyId/runs/:runId/executions/:executionId/approve-read-only', async (req, res) => {
    const b = body(Bodies.execBulk, req);
    const r = await executions().approveReadOnly({ ...exec(req), actor, expectedPlanRevision: b.expectedPlanRevision, cases: b.cases, note: b.note });
    res.json({ approved: r.approved, skipped: r.skipped, ...r.view });
  });
  api.post('/stories/:storyId/runs/:runId/executions/:executionId/cases/:caseId/:action', async (req, res) => {
    const k = { ...exec(req), actor };
    const localCaseId = caseParam(req.params.caseId);
    const action = req.params.action;
    if (action === 'approve') { const b = body(Bodies.execApprove, req); res.json(await executions().approveCase({ ...k, expectedPlanRevision: b.expectedPlanRevision, localCaseId, expectedEntryHash: b.expectedEntryHash, note: b.note })); }
    else if (action === 'revoke') { const b = body(Bodies.execRevoke, req); res.json(await executions().revoke({ ...k, localCaseId, actionId: null, reason: b.reason })); }
    else if (action === 'exclude') { const b = body(Bodies.execReason, req); res.json(await executions().excludeCase({ ...k, expectedPlanRevision: b.expectedPlanRevision, localCaseId, reason: b.reason })); }
    else if (action === 'restore') { const b = body(Bodies.execRev, req); res.json(await executions().restoreCase({ ...k, expectedPlanRevision: b.expectedPlanRevision, localCaseId })); }
    else throw new HttpError(404, 'Unknown plan entry action.');
  });
  api.post('/stories/:storyId/runs/:runId/executions/:executionId/cases/:caseId/actions/:actionId/:action', async (req, res) => {
    const k = { ...exec(req), actor };
    const localCaseId = caseParam(req.params.caseId);
    const actionId = actionParam(req.params.actionId);
    if (!actionId.startsWith(`${localCaseId}-`)) throw new HttpError(400, 'The action does not belong to this case.');
    const action = req.params.action;
    if (action === 'approve') {
      const b = body(Bodies.execApproveAction, req);
      res.json(await executions().approveAction({ ...k, expectedPlanRevision: b.expectedPlanRevision, localCaseId, actionId, expectedActionHash: b.expectedActionHash, acknowledgedSideEffects: b.acknowledgedSideEffects, destructiveConfirmation: b.destructiveConfirmation, rationale: b.rationale, note: b.note }));
    } else if (action === 'assess') {
      const b = body(Bodies.execAssess, req);
      res.json(await executions().assessAction({ ...k, expectedPlanRevision: b.expectedPlanRevision, localCaseId, actionId, kind: b.kind, rationale: b.rationale }));
    } else if (action === 'revoke') {
      const b = body(Bodies.execRevoke, req);
      res.json(await executions().revoke({ ...k, localCaseId, actionId, reason: b.reason }));
    } else throw new HttpError(404, 'Unknown action operation.');
  });
  api.post('/stories/:storyId/runs/:runId/executions/:executionId/confirm-data', async (req, res) => {
    const b = body(Bodies.execConfirmData, req);
    const r = await executions().confirmData({ ...exec(req), actor, expectedPlanRevision: b.expectedPlanRevision, name: b.name, statement: b.statement, localCaseIds: b.localCaseIds });
    res.json({ ...r.view, confirmed: r.confirmed, skipped: r.skipped });
  });
  api.post('/stories/:storyId/runs/:runId/executions/:executionId/reassess-data-policy', async (req, res) => {
    const b = body(Bodies.execRev, req);
    res.json(await executions().reassessDataPolicy({ ...exec(req), actor, expectedPlanRevision: b.expectedPlanRevision }));
  });
  api.post('/stories/:storyId/runs/:runId/executions/:executionId/amendments/:amendmentId/:action', async (req, res) => {
    const k = { ...exec(req), actor };
    const amendmentId = String(req.params.amendmentId);
    if (!/^XM-\d{4}$/.test(amendmentId)) throw new HttpError(400, 'Invalid amendment ID.');
    if (req.params.action === 'accept') { const b = body(Bodies.execAmend, req); res.json(await executions().acceptAmendment({ ...k, amendmentId, expectedPlanRevision: b.expectedPlanRevision, note: b.note })); }
    else if (req.params.action === 'decline') { const b = body(Bodies.execDecline, req); res.json(await executions().declineAmendment({ ...k, amendmentId, note: b.note })); }
    else throw new HttpError(404, 'Unknown amendment operation.');
  });

  // Execution (Milestone 4B.2): results are read-only; a run executes only approved cases.
  api.get('/stories/:storyId/runs/:runId/executions/:executionId/results', (req, res) => {
    const k = exec(req);
    const e = engine();
    const r = e.readiness(k);
    res.json({
      results: e.results(k),
      evidence: e.evidenceIndex(k).items,
      amendments: executions().amendments(k).records,
      log: e.executionLog(k),
      readiness: { runnable: r.runnable.map((x) => x.localCaseId), skipped: r.skipped, blockers: r.blockers, suppliable: suppliableData(r.runnable), reviewData: e.reviewDataStatus(k) },
    });
  });
  api.get('/stories/:storyId/runs/:runId/executions/:executionId/evidence/:evidenceId', (req, res) => {
    const evidenceId = String(req.params.evidenceId);
    if (!EVIDENCE_ID.test(evidenceId)) throw new HttpError(400, 'Invalid evidence ID.');
    const { item, file } = engine().evidence(exec(req), evidenceId);
    const data = readFileSync(file);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Disposition', `inline; filename="${item.evidenceId}.${item.type === 'screenshot' ? 'png' : 'txt'}"`);
    if (item.type === 'screenshot') res.type('image/png').send(data);
    else res.type('text/plain; charset=utf-8').send(scrub(data.toString('utf8')));
  });
  api.post('/stories/:storyId/runs/:runId/executions/:executionId/run', requireCapability('execute'), (req, res) => {
    const k = exec(req);
    const b = body(Bodies.execRun, req);
    if (!b.retryOf) {
      const r = engine().readiness(k, b.caseIds);
      if (r.blockers.length) throw new ExecutionError('invalid-state', r.blockers.join(' '));
      if (!r.runnable.length) throw new ExecutionError('invalid-state', `No approved case is ready to execute: ${r.skipped.map((s) => `${s.localCaseId}: ${s.reason}`).join(' | ')}`);
    }
    // Supplied values are checked before the job is queued, so a refusal is an immediate 400 or 403 (execute() checks again).
    engine().checkSupplied(k, actor, b.retryOf ? undefined : b.caseIds, b.supplied);
    const job = jobs.submit({ kind: 'execution-run', storyId: k.storyId, runId: k.runId }, async (ctx) => {
      ctx.stage('test execution');
      const a = await engine(ctx).execute({
        ...k, actor, caseIds: b.caseIds, retryOf: b.retryOf, supplied: b.supplied, signal: ctx.signal,
        onUpdate: (x) => { if (x.current) ctx.stage(`${x.current.localCaseId}: ${x.current.phase}${x.current.actionId ? ` (${x.current.actionId})` : ''}`); },
      });
      const state = a.status === 'failed' ? 'failed' : a.status === 'cancelled' ? 'cancelled' : a.counts.Passed === a.cases.length ? 'completed' : 'incomplete';
      return { state, runId: k.runId, result: { executionId: k.executionId, attemptId: a.attemptId, status: a.status, counts: a.counts }, error: a.error };
    });
    res.status(202).json(job);
  });

  // ---- Milestone 4B.4: publication of one selected, completed attempt's Passed and Failed outcomes to the
  // existing ADO test points. The target comes only from the persisted result and the verified publication
  // registry; the client supplies the attempt, the confirmed preview hash and the override decision.
  const resultPublications = () => new ResultPublicationService({ config, plans: executions(), engine: engine(), registry, workspaces, ado: (k) => { const a = adoFor(k.storyId, k.runId); return { tmConfig: a.tmConfig, client: a.client, tm: a.tm }; },
    // The plan comes from the run's selected destination (a local read); the live preview and apply re-verify it.
    destination: (k) => { const s = adoTargets.require(k.storyId, k.runId).content; return { organization: s.organization, project: s.project, planId: s.planId, planName: s.planName }; },
    verify: (k) => adoTargets.verifyLive(k.storyId, k.runId), now: deps.now });
  const attemptParam = (raw: string): string => { if (!ATTEMPT_ID.test(raw)) throw new HttpError(400, 'Invalid attempt ID.'); return raw; };
  const resultPub = '/stories/:storyId/runs/:runId/executions/:executionId/attempts/:attemptId/result-publication';
  api.get(resultPub, requireCapability('publish'), (req, res) => {
    const s = resultPublications().status(exec(req), attemptParam(String(req.params.attemptId)));
    res.json({ ...s, writesEnabled: Boolean(connection?.allowWrites), adoAvailable: Boolean(connection && client), actorAuthorized: config.publish.authorizedReviewers.map((r) => r.toLowerCase()).includes(actor.toLowerCase()) });
  });
  api.post(`${resultPub}/preview`, requireCapability('publish'), async (req, res) => {
    body(Bodies.resultPreview, req);
    res.json(await resultPublications().preview(exec(req), attemptParam(String(req.params.attemptId))));
  });
  api.post(`${resultPub}/apply`, requireCapability('publish'), async (req, res) => {
    const b = body(Bodies.resultApply, req);
    res.json(await resultPublications().apply(exec(req), { attemptId: attemptParam(String(req.params.attemptId)), actor, previewSha256: b.previewSha256, overrideNewer: b.overrideNewer }));
  });

  // ---- Milestone 5: consolidated QA report (PDF). Local only: it reads the stored records of one explicitly
  // selected run (and optionally one plan and attempt), renders offline and writes only to the run's reports/
  // folder. It needs no Azure DevOps configuration and never contacts ADO, Claude or an application browser.
  const reports = () => new ReportService({ config, render: deps.reportRenderer, now: deps.now });
  const reportView = (e: { record: import('../report/service').ReportRecord; valid: boolean; issue: string | null }) => ({
    reportId: e.record.reportId, file: e.record.file, generatedAt: e.record.generatedAt, executionId: e.record.executionId, attemptId: e.record.attemptId,
    sha256: e.record.sha256, bytes: e.record.bytes, pages: e.record.pages, sections: e.record.sections, valid: e.valid, issue: e.issue,
  });
  api.get('/stories/:storyId/runs/:runId/reports', (req, res) => {
    const { storyId, runId } = run(req);
    res.json({ reports: reports().list(storyId, runId).map(reportView) });
  });
  api.post('/stories/:storyId/runs/:runId/reports', async (req, res) => {
    const { storyId, runId } = run(req);
    const b = body(Bodies.report, req);
    if (b.attemptId && !b.executionId) throw new HttpError(400, 'An attempt can only be selected together with its execution plan.');
    const r = await reports().generate({ storyId, runId, executionId: b.executionId ?? null, attemptId: b.attemptId ?? null });
    res.status(201).json({ report: reportView({ record: r.record, valid: true, issue: null }), limitations: r.model.issues });
  });
  api.get('/stories/:storyId/runs/:runId/reports/:reportId', (req, res) => {
    const { storyId, runId } = run(req);
    const reportId = String(req.params.reportId);
    if (!REPORT_ID.test(reportId)) throw new HttpError(400, 'Invalid report ID.');
    const { record, file } = reports().file(storyId, runId, reportId);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Disposition', `attachment; filename="${record.file}"`);
    res.type('application/pdf').send(readFileSync(file));
  });

  // ---- Azure DevOps (REST, read) and publication
  // The publishing destination of one run. Nothing here writes to Azure DevOps. The plan and suite IDs come from the
  // person; the plan name shown is what Azure DevOps reports, and selecting needs it typed back.
  const targetUrl = '/stories/:storyId/runs/:runId/ado-target';
  api.get(targetUrl, (req, res) => {
    const { storyId, runId } = run(req);
    const selection = adoTargets.read(storyId, runId);
    const lock = adoTargets.lockState(storyId, runId);
    res.json({ selection, locked: lock.locked, lockedReason: lock.reason, adoAvailable: Boolean(connection && client), organization: connection?.organization ?? null, project: connection?.project ?? null, writesEnabled: Boolean(connection?.allowWrites) });
  });
  api.post(`${targetUrl}/preview`, async (req, res) => {
    const { storyId, runId } = run(req);
    const b = body(Bodies.adoTargetPreview, req);
    adoConnection();
    res.json(await adoTargets.preview(storyId, runId, { planId: b.planId, suiteId: b.suiteId }));
  });
  api.put(targetUrl, async (req, res) => {
    const { storyId, runId } = run(req);
    const b = body(Bodies.adoTargetSelect, req);
    adoConnection();
    res.json(await adoTargets.select(storyId, runId, { actor, planId: b.planId, suiteId: b.suiteId, expectedPreviewSha256: b.previewSha256, typedPlanName: b.typedPlanName, expectedRevision: b.expectedRevision }));
  });
  // The suite tree of the run's selected plan (for choosing a child suite or the parent of a new suite).
  api.get(`${targetUrl}/hierarchy`, async (req, res) => {
    const { storyId, runId } = run(req);
    const { tm, tmConfig: t } = adoFor(storyId, runId);
    const h = await tm.getHierarchy();
    res.json({ organization: t.organization, project: t.project, plan: h.plan, suites: h.suites, warnings: h.warnings });
  });

  api.get('/stories/:storyId/registry', (req, res) => { res.json(registry.read(storyParam(req.params.storyId))); });
  api.get('/stories/:storyId/publications', (req, res) => { res.json(listPublications(config.artifactRoot, storyParam(req.params.storyId), config.project)); });

  api.post('/stories/:storyId/publications/preview', async (req, res) => {
    const storyId = storyParam(req.params.storyId);
    const { runId, policy, crossProjectLink, fieldValues, replaceFieldValues } = body(Bodies.preview, req);
    const ws = workspaces.require(storyId, runId);
    const { planner } = adoFor(storyId, runId);
    const d = ws.publicationDestination ?? {};
    const plan = await planner.build({ storyId, runId, actor, policy, crossProjectLink, fieldValues, replaceFieldValues, request: { suite: d.suite, newSuiteName: d.newSuiteName, parentSuite: d.parentSuite, configurationIds: d.configurationIds } });
    res.json({ plan, planSha256: hashOf(plan) });
  });

  api.get('/stories/:storyId/publications/:publicationId', (req, res) => {
    const storyId = storyParam(req.params.storyId);
    const publicationId = pubParam(req.params.publicationId);
    adoConnection();
    // Milestone R.8C: the listing's validation (readPublicationRecord): authoritative schemas, folder, story, run,
    // project and plan-hash identities, approval and results bindings and result case membership, read through
    // ReadOnlyTree. A malformed or inconsistent record is a sanitized 422; nothing is repaired.
    const r = readPublicationRecord(config.artifactRoot, storyId, publicationId, config.project);
    if (!r) throw new PublicationError('not-found', `Publication ${publicationId} does not exist for story ${storyId}.`);
    if (!r.entry.valid) throw new HttpError(422, `Publication ${publicationId} cannot be shown: ${r.entry.issues.join(' ')} The stored records were not changed.`, 'publication-invalid');
    res.json({ plan: r.plan, planSha256: r.planSha256, approval: r.approval, results: r.results });
  });

  api.post('/stories/:storyId/publications/:publicationId/approve', (req, res) => {
    const storyId = storyParam(req.params.storyId);
    const publicationId = pubParam(req.params.publicationId);
    const b = body(Bodies.pubApprove, req);
    const { planner } = adoFor(storyId, readStoredPlan(config, storyId, publicationId).plan.generationRunId);
    res.json(planner.approve({ storyId, publicationId, planSha256: b.planSha256, actor, extendIds: b.extendIds, reuseLinkIds: b.reuseLinkIds, suiteCreation: b.suiteCreation, note: b.note }));
  });

  api.post('/stories/:storyId/publications/:publicationId/apply', async (req, res) => {
    const storyId = storyParam(req.params.storyId);
    const publicationId = pubParam(req.params.publicationId);
    const b = body(Bodies.apply, req);
    const pubRunId = readStoredPlan(config, storyId, publicationId).plan.generationRunId;
    const { planner, tm, client: c, tmConfig: t } = adoFor(storyId, pubRunId);
    // The typed suite ID is checked here so a wrong one fails at once; the executor checks it again before any write.
    if (adoTargets.require(storyId, pubRunId).content.suiteId !== b.confirmSuiteId) throw new PublicationError('invalid', 'The typed suite ID does not match the selected destination suite. Nothing was written.');
    if (!t.allowWrites) throw new PublicationError('writes-disabled', 'ADO_ALLOW_WRITES is not true; the workspace is read-only (dry run). It can only be enabled in .env by the user.');
    const { sha256 } = planner.readPlan(storyId, publicationId);
    if (sha256 !== b.planSha256) throw new PublicationError('stale', 'The plan you confirmed is not the stored plan; reload it.');
    const approval = planner.readApproval(storyId, publicationId);
    if (!approval || approval.planSha256 !== sha256) throw new PublicationError('unauthorized', 'This plan has not been approved.');
    const job = jobs.submit({ kind: 'publish', storyId, publicationId, cancelMode: 'between-write-phases' }, async (ctx) => {
      ctx.stage('publication');
      const writer = deps.writerFactory ? deps.writerFactory(jobRunner(ctx)) : new ClaudeMcpWriter(config, { run: jobRunner(ctx), executable: deps.claudeExecutable });
      const executor = new PublicationExecutor({ config, tmConfig: t, adoTargets, client: c, tm, workspaces, registry, planner, writer, now: deps.now });
      const r = await executor.apply({ storyId, publicationId, apply: true, actor, confirmSuiteId: b.confirmSuiteId, shouldStop: ctx.cancelRequested, onProgress: (m) => ctx.stage(m) });
      return {
        state: r.cancelled ? 'cancelled' : r.status === 'complete' ? 'completed' : r.status === 'partial' ? 'incomplete' : 'failed',
        result: { status: r.status, cancelled: r.cancelled, published: r.cases.filter((x) => x.outcome === 'published').length, failed: r.cases.filter((x) => x.outcome === 'failed').length },
        error: r.errors.length ? r.errors.join(' | ') : null,
      };
    });
    res.status(202).json(job);
  });

  return api;
  };

  if (!multi) {
    return { config: baseConfig, primary, handler: buildApi(baseConfig, primary.tmConfig, primary.connection, primary.tmConfigError, primary.client) };
  }
  {
    // Several configured projects: one isolated set of routes per project, chosen for every request from the story's
    // own project (stored runs, checked against an explicit selection). Nothing is guessed; an unresolved project is a 409.
    const targets = baseConfig.targets;
    const storyScope = storyScopeOf(baseConfig);
    const neutral = buildApi(baseConfig, null, null, 'Several Azure DevOps projects are configured. Open a story with its full URL to see the project, test plan and write status that apply to it.', null);
    const routers = new Map<string, express.Router>();
    const routerOf = (target: AdoTarget): express.Router => {
      let router = routers.get(target.project);
      if (!router) {
        const s = adoServicesOf(target);
        router = buildApi(configForTarget(baseConfig, target), s.tmConfig, s.connection, s.tmConfigError, s.client);
        routers.set(target.project, router);
      }
      return router;
    };
    // The publishing routes of a story. Only these can name a destination project other than the story's own, with
    // x-gatekeeper-publish-project; every other route keeps using the story's project.
    const PUBLISH_ROUTE = /^\/stories\/\d{1,15}\/(?:runs\/[^/]+\/(?:ado-target|workspace\/destination)|publications)(?:\/|$)/;
    const destinationRouters = new Map<string, express.Router>();
    const destinationRouterOf = (target: AdoTarget): express.Router => {
      let router = destinationRouters.get(target.project);
      if (!router) {
        const s = adoServicesOf(target);
        router = buildApi(configForDestination(baseConfig, target), s.tmConfig, s.connection, s.tmConfigError, s.client);
        destinationRouters.set(target.project, router);
      }
      return router;
    };
    /** The explicitly chosen destination project of a publishing request, or null. Never guessed: an unknown name is refused. */
    const destinationOf = (req: Request, source: AdoTarget): AdoTarget | null => {
      const named = req.get('x-gatekeeper-publish-project')?.trim();
      if (!named || !PUBLISH_ROUTE.test(req.path)) return null;
      const destination = findTarget(targets, named);
      if (!destination) throw new AdoProjectError('unconfigured', `Publication project "${named}" is not one of the configured projects (${configuredProjectNames(targets)}).`);
      return destination.project === source.project ? null : destination;
    };
    const noEvidence = { runs: 0, projects: [] as string[], withoutEvidence: 0 };
    /** The target a request belongs to, or null for a project-neutral route. */
    const pick = (req: Request): AdoTarget | null => {
      const selection = req.get('x-gatekeeper-ado-project');
      const storyPath = /^\/stories\/(\d{1,15})(?:\/|$)/.exec(req.path);
      if (storyPath) return resolveStoryTarget({ targets, evidence: readProjectEvidence(baseConfig.artifactRoot, Number(storyPath[1])), selection });
      if (req.path.startsWith('/stories/')) throw new HttpError(400, 'Invalid story ID.');
      if (req.method === 'POST' && (req.path === '/jobs/analyze' || req.path === '/jobs/generate' || req.path === '/story/title')) {
        const raw = typeof req.body?.input === 'string' ? req.body.input : '';
        let input: StoryInput;
        try { input = parseStoryInput([raw.trim()], storyScope); } catch (error) { throw new HttpError(400, (error as Error).message); }
        return resolveStoryTarget({ targets, evidence: readProjectEvidence(baseConfig.artifactRoot, input.storyId), selection: input.project });
      }
      if (req.path === '/ado' || req.path.startsWith('/ado/') || req.path.startsWith('/library/suites')) return resolveStoryTarget({ targets, evidence: noEvidence, selection });
      if (req.method === 'GET' && req.path === '/settings' && selection) return resolveStoryTarget({ targets, evidence: noEvidence, selection });
      return null;
    };
    const handler = (req: Request, res: Response, next: NextFunction) => {
      try {
        const target = pick(req);
        const destination = target ? destinationOf(req, target) : null;
        (destination ? destinationRouterOf(destination) : target ? routerOf(target) : neutral)(req, res, next);
      } catch (error) {
        next(error instanceof AdoProjectError ? new HttpError(409, error.message, `ado-project-${error.code}`) : error);
      }
    };
    return { config: baseConfig, primary, handler };
  }
  };

  const startup = buildProject({ config: startupConfig, tmConfig: deps.tmConfig, client: deps.client, projectServices: deps.projectServices });
  pat = startup.primary.connection?.pat ?? null;

  // ---- Gatekeeper project dispatch (P.1). The project of a request is its x-gatekeeper-project header (a GET the browser makes itself: ?project=),
  // validated against the projects this Workspace serves; nothing else (a body, a story, an ADO project) chooses it. No header: the starting
  // project, as before. A project that is not served is refused (409 project-mismatch, as before). ADO-project routing stays inside each
  // project's handler and never chooses or changes the Gatekeeper project.
  const startupId = startupConfig.project.id;
  const servedSpecs = new Map<string, NonNullable<ServerDeps['projects']>[number]>();
  for (const s of deps.projects ?? []) {
    if (s.config && s.config.project !== s.project) throw new Error(`Workspace project "${s.project.id}" does not match its configuration.`);
    if (s.project.id === startupId || servedSpecs.has(s.project.id)) throw new Error(`Workspace project "${s.project.id}" is given twice.`);
    servedSpecs.set(s.project.id, s);
  }
  const served = new Map<string, BuiltProject | Error>([[startupId, startup]]);
  // The listing order: the registry's (deps.projectOrder), whatever project the Workspace was started for; unordered ones follow.
  const order = (id: string) => { const i = deps.projectOrder?.indexOf(id) ?? -1; return i < 0 ? Number.MAX_SAFE_INTEGER : i; };
  const servedIds = () => [startupId, ...servedSpecs.keys()].map((id, i) => ({ id, i })).sort((a, b) => order(a.id) - order(b.id) || a.i - b.i).map((x) => x.id);
  const contextOf = (id: string) => (id === startupId ? startupConfig.project : servedSpecs.get(id)!.project);
  /** A served project, built at its first use. A project that cannot be built stays unavailable with its reason (never a fallback). */
  const builtOf = (id: string): BuiltProject | Error => {
    let b = served.get(id);
    if (!b) {
      const spec = servedSpecs.get(id)!;
      try {
        const config = spec.config ?? loadConfig(frameworkEnvSources(repoRoot), repoRoot, spec.project);
        b = buildProject({ config, tmConfig: spec.tmConfig, client: spec.client, projectServices: spec.projectServices });
      } catch (error) {
        b = new Error(`Product ${contextOf(id).displayName} is not available in this Workspace: ${error instanceof Error ? error.message : String(error)}`);
      }
      served.set(id, b);
    }
    return b;
  };
  const projectHandler = (id: string): express.RequestHandler => {
    const b = builtOf(id);
    if (b instanceof Error) throw new HttpError(503, b.message, 'project-unavailable');
    return b.handler;
  };

  // ---- Workspace-wide routes (P.2): the same for every project, so they read no project header. The project list for the header selector (with
  // each project's availability and the reason when it is unavailable), the remembered project, and the minimal activity of the shared job queue.
  const workspaceApi = express.Router();
  const projectsView = () => ({
    startupProject: startupId,
    rememberedProject: workspaceSettings.rememberedProject(),
    projects: servedIds().map((id) => {
      const b = builtOf(id);
      return { id, displayName: contextOf(id).displayName, available: !(b instanceof Error), problem: b instanceof Error ? b.message : null, executionReady: onboardingStatus(contextOf(id)).executionReady };
    }),
  });
  workspaceApi.get('/projects', (_req, res) => { res.json(projectsView()); });
  // Remembers the project selected in the header for the next start. It changes nothing else: requests without a project header keep using
  // the starting project for the life of this process, and other browser tabs keep their own selection.
  workspaceApi.put('/projects/selected', (req, res) => {
    const id = body(Bodies.selectedProject, req).project.trim().toLowerCase();
    if (!servedIds().includes(id)) throw new HttpError(409, `This Workspace does not serve project "${id.slice(0, 40)}" (served: ${servedIds().join(', ')}).`, 'project-mismatch');
    workspaceSettings.setRememberedProject(id, actor);
    res.json(projectsView());
  });
  // Only what the header's activity indicator shows: which project's job of which kind is running or waiting. No job IDs, stories or logs; job
  // records, progress and cancellation stay with the owning project's routes.
  workspaceApi.get('/activity', (_req, res) => {
    const jobs = sharedJobs.activeJobs().sort((a, b) => (a.state === b.state ? a.createdAt.localeCompare(b.createdAt) : a.state === 'running' ? -1 : 1));
    res.json({ jobs: jobs.map((j) => ({ projectId: j.projectId, projectName: servedIds().includes(j.projectId) ? contextOf(j.projectId).displayName : j.projectId, kind: j.kind, state: j.state })) });
  });
  app.use('/api/workspace', workspaceApi);

  app.use('/api', (req: Request, res: Response, next: NextFunction) => {
    try {
      const header = req.get('x-gatekeeper-project');
      // A GET the browser makes itself (a download, an evidence image, the job event stream) cannot carry a header, so it names its project as ?project=.
      const claimed = header ?? (req.method === 'GET' ? req.query.project : undefined);
      if (claimed === undefined) { startup.handler(req, res, next); return; }
      const id = typeof claimed === 'string' ? claimed.trim().toLowerCase() : '';
      if (id !== startupId && !servedSpecs.has(id)) {
        next(new HttpError(409, `This Workspace does not serve project "${typeof claimed === 'string' ? claimed.slice(0, 40) : '?'}" (served: ${servedIds().join(', ')}).`, 'project-mismatch'));
        return;
      }
      projectHandler(id)(req, res, next);
    } catch (error) { next(error); }
  });
  app.use('/api', (_req, res) => { res.status(404).json({ error: 'Unknown API endpoint.' }); });

  if (deps.staticDir) {
    // Only the built UI is served; artifacts and repository files are reachable through the API alone.
    app.use(express.static(deps.staticDir, { index: 'index.html', dotfiles: 'deny', fallthrough: true, redirect: false }));
    // Client-side routes (no file extension) get the app shell; anything else that is not a built file is 404.
    app.get(/^\/(?!api\/)[^.]*$/, (_req, res) => { res.sendFile(path.join(deps.staticDir!, 'index.html')); });
    app.use((_req, res) => { res.status(404).type('text/plain').send('Not found.'); });
  }

  // Error mapping: messages are already redacted by the services; the PAT check above applies too.
  app.use((error: unknown, req: Request, res: Response, _next: NextFunction) => {
    const { status, message, code } = mapError(error);
    // Unexpected errors are reported generically to the browser and logged (scrubbed) on the console.
    if (status === 500) console.error(`Unexpected error on ${req.method} ${req.path}: ${scrub(error instanceof Error ? error.stack ?? error.message : String(error))}`);
    res.status(status).json({ error: startup.primary.client ? startup.primary.client.redact(message) : message, code });
  });

  return { app, jobs: sharedJobs, config: startupConfig, actor };
}

export function mapError(error: unknown): { status: number; message: string; code: string } {
  if (error instanceof HttpError) return { status: error.status, message: error.message, code: error.code };
  if (error instanceof ZodError) return { status: 400, message: `Invalid request: ${error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ')}`, code: 'invalid-request' };
  if (error instanceof SyntaxError) return { status: 400, message: 'Malformed JSON body.', code: 'invalid-request' };
  if (error instanceof StaleRevisionError) return { status: 409, message: error.message, code: 'stale' };
  if (error instanceof ReviewError) return { status: { 'not-found': 404, 'invalid-input': 400, 'invalid-state': 409 }[error.code], message: error.message, code: error.code };
  if (error instanceof ExecuteError) return { status: { 'invalid-input': 400, 'not-found': 404, 'invalid-state': 409 }[error.code], message: error.message, code: error.code };
  if (error instanceof JobConflictError) return { status: 409, message: error.message, code: 'job-conflict' };
  if (error instanceof WorkspaceError) {
    const status = { 'not-found': 404, exists: 409, 'invalid-input': 400, 'invalid-state': 409, 'validation-failed': 422, blocked: 422, unauthorized: 403 }[error.code];
    return { status, message: error.message, code: error.code };
  }
  if (error instanceof PublicationError) {
    const status = { 'run-selection': 400, 'not-found': 404, invalid: 400, blocked: 422, stale: 409, unauthorized: 403, 'writes-disabled': 403 }[error.code];
    return { status, message: error.message, code: error.code };
  }
  if (error instanceof ResultPublicationError) {
    const status = { 'not-found': 404, 'invalid-input': 400, 'invalid-state': 409, stale: 409, blocked: 422, unauthorized: 403, 'writes-disabled': 403, 'nothing-to-publish': 409 }[error.code];
    return { status, message: error.message, code: error.code };
  }
  if (error instanceof ExecutionError) {
    const status = { 'not-found': 404, 'invalid-input': 400, 'invalid-state': 409, blocked: 422, unauthorized: 403, 'planner-failed': 502 }[error.code];
    return { status, message: error.message, code: error.code };
  }
  if (error instanceof ResourceError) {
    const status = { 'not-found': 404, 'invalid-input': 400, 'invalid-state': 409, limit: 422 }[error.code];
    return { status, message: error.message, code: error.code };
  }
  if (error instanceof LibraryError) {
    const status = { 'not-found': 404, 'invalid-input': 400, 'invalid-state': 409, limit: 422, duplicate: 409 }[error.code];
    return { status, message: error.message, code: `library-${error.code}` };
  }
  if (error instanceof ReportError) {
    const status = { 'not-found': 404, 'invalid-input': 400, 'invalid-state': 409 }[error.code];
    return { status, message: error.message, code: `report-${error.code}` };
  }
  if (error instanceof PdfRenderError) return { status: 500, message: error.message, code: 'report-render' };
  if (error instanceof SnapshotError) return { status: 409, message: error.message, code: 'resource-snapshot' };
  if (error instanceof SuiteSourceError) return { status: SUITE_ERROR_STATUS[error.code], message: error.message, code: `suite-${error.code}` };
  if (error instanceof DocumentSourceError) return { status: DOCUMENT_ERROR_STATUS[error.code], message: error.message, code: `document-${error.code}` };
  if (error instanceof PipelineStoreError) {
    const status = { 'invalid-input': 400, 'not-found': 404, isolation: 409, busy: 409, 'invalid-state': 409, 'invalid-output': 422, 'upstream-incomplete': 409, 'upstream-missing': 422, 'upstream-corrupt': 422, 'upstream-stale': 409, 'run-corrupt': 422 }[error.code];
    return { status, message: error.message, code: `run-${error.code}` };
  }
  if (error instanceof AnswerError) return { status: 400, message: error.message, code: 'invalid-answers' };
  if (error instanceof InputError) return { status: 400, message: error.message, code: 'invalid-input' };
  if (error instanceof RunLoadError) return { status: 404, message: error.message, code: 'run' };
  if (error instanceof AdoTargetError) {
    const status = { 'not-found': 404, 'invalid-input': 400, 'invalid-state': 409, 'not-selected': 409, locked: 409, changed: 409, confirmation: 422, drift: 409, unavailable: 503 }[error.code];
    return { status, message: error.message, code: `ado-target-${error.code}` };
  }
  if (error instanceof StoreError) return { status: 400, message: error.message, code: 'store' };
  if (error instanceof TestManagementError) return { status: 422, message: error.message, code: error.code };
  if (error instanceof AdoApiError) return { status: 502, message: `Azure DevOps request failed: ${error.message}`, code: error.kind };
  return { status: 500, message: 'Internal error.', code: 'internal' };
}
