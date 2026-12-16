// Shared synthetic fixtures for the publication and QA workspace tests: a synthetic generated run,
// an in-memory ADO REST fake with work items, and a fake guarded MCP writer. No live ADO, no Claude.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AdoClient } from '../../../../utils/ado/adoClient';
import { FakeAdo, json, type RecordedRequest } from '../../../../utils/ado/__tests__/fakeAdo';
import { AdoTargetService } from '../../publish/adoTarget';
import { readRunView } from '../../publish/runs';
import type { RegistryStore } from '../../publish/registry';
import type { WorkspaceService } from '../../publish/workspace';
import { harvestDossier } from '../../ado/harvest';
import { loadConfig, type Sm1Config } from '../../config';
import { buildStepsXml, INVERSE_REL } from '../../publish/adoFormat';
import type { McpOperation, McpSessionResult, McpWriter } from '../../publish/mcpWriter';
import { LINK_TOOL, WRITE_TOOL } from '../../publish/plan';
import { validateAnalysis } from '../../validation/analysis';
import { buildCoverageMatrix } from '../../generate/coverage';
import { buildTraceability, buildTraceabilityTargets, readCoverageFile } from '../../output/traceability';
import { stageAccounting, runAccounting } from '../../pipeline/accounting';
import { PIPELINE_STAGES, RUN_SCHEMA_VERSION, RunRecordSchema, STAGE_OUTPUT_SCHEMA_VERSION, upstreamOf, type StageId } from '../../pipeline/stages';
import { writeJsonAtomic } from '../../publish/store';
import { Review } from '../../schemas/review';
import { TestDesign } from '../../schemas/testDesign';
import { CURRENT_COVERAGE_RULES } from '../../validation/testDesign';
import { validDesign, validReview } from './design';
import { syntheticToolCalls, validAnalysis } from './synthetic';
import { TEST_PLAN, TEST_TARGET, TEST_TARGET_ENV } from './target';

export type Json = Record<string, any>;
export const STORY = 1001;
export const ACTOR = 'qa.reviewer';
export const RUN_A = '20260101T000000Z-aaaaaa';
export const RUN_B = '20260102T000000Z-bbbbbb';
export const sha = (s: string | Buffer): string => createHash('sha256').update(s).digest('hex');
export const wiUrl = (id: number): string => `https://dev.azure.com/ExampleOrg/_apis/wit/workItems/${id}`;

// ------------------------------------------------------------------ fixtures

export function newRepo(env: Record<string, string> = {}): { root: string; config: Sm1Config } {
  const root = mkdtempSync(path.join(os.tmpdir(), 'sm1-publish-'));
  const config = loadConfig({ ...TEST_TARGET_ENV, SM1_AUTHORIZED_REVIEWERS: ACTOR, SM1_TIMEOUT_MS: '60000', ...env }, root);
  return { root, config };
}

/**
 * Writes a synthetic run in the layout of the pipeline run store (run.json, stages/<stage>/output.json), synchronously and by hand,
 * with every hash and upstream reference the store checks. Options:
 *   design / review   the stored test design and independent review (default: the standard synthetic ones)
 *   status            'incomplete' adds a status reason (the run is still completed and reviewable)
 *   stage 'analyze'   an analysis-only run: only fetch and plan completed, so the run is not complete
 *   review null       the independent review failed: test_generation failed, so the run is failed and not reviewable
 *   statusReasons / adoProject / snapshot   explicit values for the run record
 */
export function writeRun(config: Sm1Config, runId: string, opts: { design?: Json; review?: Json | null; status?: string; stage?: string; mutateDossier?: (d: Json) => void; mutateAnalysis?: (a: Json) => void; statusReasons?: string[]; adoProject?: string | null; snapshot?: Json | null; coverageRules?: 1 | 2 } = {}): string {
  const limits = loadConfig(TEST_TARGET_ENV, process.cwd()).limits;
  const dossier = harvestDossier(syntheticToolCalls(), { rootId: STORY, limits, target: TEST_TARGET, plan: TEST_PLAN, retrievedAt: '2026-01-01T00:00:00.000Z' });
  opts.mutateDossier?.(dossier as unknown as Json);
  const rawAnalysis = validAnalysis();
  opts.mutateAnalysis?.(rawAnalysis as Json);
  const analysis = validateAnalysis(rawAnalysis, dossier).analysis;
  assert.ok(analysis);
  const dir = path.join(config.artifactRoot, String(STORY), runId);
  mkdirSync(dir, { recursive: true });
  const at = '2026-01-01T00:00:00.000Z';
  const done: StageId[] = opts.stage === 'analyze' ? ['fetch', 'plan'] : opts.review === null ? ['fetch', 'plan', 'library_analysis', 'traceability'] : [...PIPELINE_STAGES];
  const data: Record<StageId, unknown> = {
    fetch: { dossier, retrievalNotes: [], resources: { snapshot: opts.snapshot ?? null } },
    plan: { analysis, warnings: [], round: 0, answers: [], questionsDiscarded: 0 },
    library_analysis: { questions: [], knowledge: [], excluded: [] },
    traceability: buildTraceabilityTargets(dossier, analysis, CURRENT_COVERAGE_RULES),
    test_generation: {},
  };
  if (done.includes('test_generation')) {
    const parsedDesign = TestDesign.parse(opts.design ?? validDesign());
    const parsedReview = Review.parse(opts.review ?? validReview());
    const coverage = buildCoverageMatrix(dossier, analysis, parsedDesign, parsedReview);
    const statusReasons = opts.statusReasons ?? (opts.status === 'incomplete' ? ['synthetic open issue'] : []);
    data.test_generation = {
      design: parsedDesign, designWarnings: [], attempts: [{ attempt: 1, repair: false, valid: true, errors: 0, warnings: 0 }], review: parsedReview, reviewWarnings: [],
      coverage: JSON.parse(JSON.stringify(coverage)), requirementMap: buildTraceability({ project: config.project.id, storyId: STORY, runId, recordedAt: at, analysis, design: parsedDesign, review: parsedReview, manifest: { stages: { generate: { coverageRules: CURRENT_COVERAGE_RULES } } }, coverage: readCoverageFile(JSON.parse(JSON.stringify(coverage))), inputs: {} }),
      coverageRules: opts.coverageRules ?? CURRENT_COVERAGE_RULES, rootRevision: 7, statusReasons, sourcePack: { schemaVersion: '1.0', sha256: sha('pack'), chars: 4, limitations: [] },
    };
  }
  const stages: Record<string, unknown> = {};
  const hashes: Record<string, string> = {};
  for (const stage of PIPELINE_STAGES) {
    const attempt = { attemptId: 'attempt-001', status: 'succeeded' as 'succeeded' | 'failed' | 'running', reason: 'initial' as const, startedAt: at, endedAt: at, durationMs: 1000, tokens: null, llmCalls: null, input: null, error: null as unknown, logs: null, output: null as string | null };
    let output: unknown = null;
    let status = 'pending';
    let attempts: unknown[] = [];
    if (done.includes(stage)) {
      const upstream = Object.fromEntries(upstreamOf(stage).map((u) => [u, hashes[u]]));
      const envelope = { schemaVersion: STAGE_OUTPUT_SCHEMA_VERSION, kind: 'pipeline-stage-output', stage, runId, storyId: STORY, attemptId: 'attempt-001', producedAt: at, upstream, data: JSON.parse(JSON.stringify(data[stage])) };
      const digest = writeJsonAtomic(path.join(dir, 'stages', stage, 'output.json'), envelope);
      hashes[stage] = digest;
      attempt.output = `stages/${stage}/output.json`;
      attempts = [attempt];
      output = { path: `stages/${stage}/output.json`, sha256: digest, attemptId: 'attempt-001', producedAt: at };
      status = 'completed';
    } else if (opts.review === null && stage === 'test_generation') {
      attempt.status = 'failed'; attempt.error = { path: 'stages/test_generation/attempts/attempt-001/error.json', code: 'review-invalid', message: 'The independent review output failed validation.' };
      writeJsonAtomic(path.join(dir, 'stages', stage, 'attempts', 'attempt-001', 'error.json'), { attemptId: 'attempt-001', stage, at, code: 'review-invalid', message: 'The independent review output failed validation.' });
      attempts = [attempt];
      status = 'failed';
    }
    stages[stage] = { status, startedAt: attempts.length ? at : null, completedAt: status === 'completed' ? at : null, ...stageAccounting(attempts as never), output, attempts };
  }
  const all = PIPELINE_STAGES.map((st) => (stages[st] as { status: string }).status);
  const runStatus = all.every((x) => x === 'completed') ? 'completed' : all.includes('failed') ? 'failed' : 'running';
  const total = runAccounting(stages as never);
  const record = RunRecordSchema.parse({
    schemaVersion: RUN_SCHEMA_VERSION, kind: 'pipeline-run', runId, gatekeeperProject: config.project.id, adoProject: opts.adoProject ?? null, request: null, storyId: STORY, createdAt: at, updatedAt: at,
    status: runStatus, currentStage: PIPELINE_STAGES.find((st) => (stages[st] as { status: string }).status !== 'completed') ?? null,
    timing: { startedAt: at, completedAt: runStatus === 'completed' ? at : null, elapsedMs: runStatus === 'completed' ? 0 : null, executionMs: total.executionMs },
    tokens: total.tokens, llmCalls: total.llmCalls, stages,
  });
  writeJsonAtomic(path.join(dir, 'run.json'), record);
  return dir;
}

/** The selected destination used by the publication tests: plan 500, with the "Orion" suite as the static parent suite. */
export const SELECTED_SUITE = 502;

/** The destination service of one test repository: reads Azure DevOps through the fake, authorizes like the Workspace. */
export function adoTargetsOf(config: Sm1Config, client: AdoClient, workspaces: WorkspaceService, registry: RegistryStore): AdoTargetService {
  return new AdoTargetService(config, { client, authorize: (a, what, opts) => workspaces.authorize(a, what, opts), registry });
}

/** Selects the destination of a run exactly as a person would: preview, then confirm with the plan name typed back. */
export async function selectTarget(adoTargets: AdoTargetService, runId: string, opts: { storyId?: number; planId?: number; suiteId?: number; actor?: string } = {}) {
  const storyId = opts.storyId ?? STORY;
  const planId = opts.planId ?? 500;
  const suiteId = opts.suiteId ?? SELECTED_SUITE;
  const current = adoTargets.read(storyId, runId);
  const p = await adoTargets.preview(storyId, runId, { planId, suiteId });
  return adoTargets.select(storyId, runId, { actor: opts.actor ?? ACTOR, planId, suiteId, expectedPreviewSha256: p.previewSha256, typedPlanName: p.planName, expectedRevision: current?.revision ?? 0 });
}

export interface Item { rev: number; fields: Record<string, unknown>; relations: Array<{ rel: string; url: string; attributes?: Record<string, unknown> }> }

/** FakeAdo plus work item fields, relations, WIQL tag queries and revisions. */
export class PublishFake extends FakeAdo {
  readonly items = new Map<number, Item>();
  nextWorkItemId = 7000;

  constructor() {
    super();
    this.items.set(STORY, {
      rev: 7,
      fields: { 'System.WorkItemType': 'User Story', 'System.Title': 'Widgets show plain text', 'System.TeamProject': 'ExampleProject', 'Custom.Product': 'Orion' },
      relations: [{ rel: 'System.LinkTypes.Hierarchy-Forward', url: wiUrl(1004) }],
    });
    this.items.set(1004, {
      rev: 3,
      fields: {
        'System.WorkItemType': 'Test Case', 'System.Title': 'Verify widget text', 'System.TeamProject': 'ExampleProject', 'System.AreaPath': 'ExampleProject\\Example Area',
        'System.IterationPath': 'ExampleProject\\Example Area', 'Custom.Product': 'Orion', 'Custom.FunctionalArea': 'Widgets', 'Custom.TestCaseCategory': 'Regression',
        'Microsoft.VSTS.TCM.AutomationStatus': 'Not Automated', 'Microsoft.VSTS.Common.Priority': 2,
        'Microsoft.VSTS.TCM.Steps': buildStepsXml([{ action: 'Open the widget page', expectedResult: 'The widget is shown.' }]),
      },
      relations: [{ rel: 'System.LinkTypes.Hierarchy-Reverse', url: wiUrl(STORY) }],
    });
    for (const id of [1005, 1006, 3001]) {
      const w = this.workItems.get(id)!;
      this.items.set(id, { rev: 1, fields: { 'System.WorkItemType': w.type, 'System.Title': w.title, 'System.TeamProject': w.project }, relations: [] });
    }
  }

  createWorkItem(type: string, fields: Array<{ name: string; value: unknown }>): number {
    const id = this.nextWorkItemId++;
    const f: Record<string, unknown> = { 'System.WorkItemType': type, 'System.TeamProject': 'ExampleProject' };
    for (const x of fields) f[x.name] = x.value;
    this.items.set(id, { rev: 1, fields: f, relations: [] });
    this.workItems.set(id, { type, title: String(f['System.Title']), project: 'ExampleProject' });
    return id;
  }

  link(id: number, storyId: number, rel: string): void {
    this.items.get(id)!.relations.push({ rel, url: wiUrl(storyId) });
    this.items.get(id)!.rev += 1;
    const inverse = INVERSE_REL[rel] ?? rel;
    this.items.get(storyId)!.relations.push({ rel: inverse, url: wiUrl(id) });
  }

  override route(req: RecordedRequest): Response {
    let m: RegExpMatchArray | null;
    if (req.method === 'POST' && req.path === 'wit/workitemsbatch') {
      const { ids, fields } = req.body as { ids: number[]; fields: string[] };
      const value = ids.filter((id) => this.items.has(id)).map((id) => {
        const w = this.items.get(id)!;
        return { id, rev: w.rev, fields: Object.fromEntries(Object.entries(w.fields).filter(([k]) => fields.includes(k))) };
      });
      return json(200, { count: value.length, value });
    }
    if (req.method === 'GET' && (m = req.path.match(/^wit\/workitems\/(\d+)$/))) {
      const w = this.items.get(Number(m[1]));
      return w ? json(200, { id: Number(m[1]), rev: w.rev, fields: w.fields, relations: w.relations }) : json(404, { message: 'not found' });
    }
    if (req.method === 'POST' && req.path === 'wit/wiql') {
      const q = String((req.body as { query: string }).query);
      const tags = [...q.matchAll(/CONTAINS '([^']+)'/g)].map((x) => x[1].toLowerCase());
      const ids = [...this.items].filter(([, w]) => w.fields['System.WorkItemType'] === 'Test Case'
        && String(w.fields['System.Tags'] ?? '').split(';').map((t) => t.trim().toLowerCase()).some((t) => tags.includes(t))).map(([id]) => ({ id }));
      return json(200, { workItems: ids });
    }
    return super.route(req);
  }
}

/** Relation (from the test case) that the MCP link tool creates for each link type. */
const FAKE_LINK_REL: Record<string, string> = { parent: 'System.LinkTypes.Hierarchy-Reverse', related: 'System.LinkTypes.Related', tests: 'Microsoft.VSTS.Common.TestedBy-Reverse' };

/** Simulates the guarded MCP session: applies exactly the given operations to the fake. */
export class FakeWriter implements McpWriter {
  readonly sessions: McpOperation[][] = [];
  readonly failOps = new Set<string>();
  readonly loseOutcome = new Set<string>();
  constructor(private readonly fake: PublishFake) {}

  async execute(sessionDir: string, ops: McpOperation[]): Promise<McpSessionResult> {
    this.sessions.push(ops);
    const outcomes = ops.map((op) => {
      if (this.failOps.has(op.opId)) return { opId: op.opId, called: true, allowed: true, toolError: true, resultText: 'TF401320: simulated failure', reportedWorkItemId: null };
      const input = op.input as Json;
      let id: number | null = null;
      if (op.tool === WRITE_TOOL && input.action === 'create') id = this.fake.createWorkItem(input.workItemType, input.fields);
      else if (op.tool === WRITE_TOOL && input.action === 'update') {
        const w = this.fake.items.get(input.id)!;
        const test = input.updates.find((u: Json) => u.op === 'Test');
        if (test && test.value !== w.rev) return { opId: op.opId, called: true, allowed: true, toolError: true, resultText: '409 Conflict', reportedWorkItemId: null };
        for (const u of input.updates) if (u.op === 'Replace') w.fields[u.path.replace('/fields/', '')] = u.value;
        w.rev += 1;
        id = input.id;
      } else if (op.tool === LINK_TOOL && input.action === 'link') {
        const rel = FAKE_LINK_REL[input.linkType as string];
        assert.ok(rel, `unsupported MCP link type ${String(input.linkType)}`);
        this.fake.link(input.id, input.linkToId, rel);
        id = input.id;
      } else throw new Error(`unexpected op ${op.opId}`);
      const called = !this.loseOutcome.has(op.opId);
      return { opId: op.opId, called, allowed: called, toolError: false, resultText: called ? JSON.stringify({ id }) : null, reportedWorkItemId: called ? id : null };
    });
    return { sessionDir, ok: true, failure: null, outcomes, unexpectedCalls: [], guardDenials: [] };
  }
}

// ------------------------------------------------------------------ the Generate pipeline's sessions in tests

/**
 * Adapts a runtime script written for the first pipeline (session 1 analysis with Azure DevOps tools, then design, then review) to
 * the five-stage pipeline's sessions: fetch (Azure DevOps tools), plan (tool-less), design, review. The first outcome of the script
 * serves as the fetch session (its tool calls build the story record) and, without its tool calls, as the plan session (its structured
 * output is the analysis). Every other session reaches the script unchanged. `planRequests` collects the plan session's requests.
 */
export function adaptLegacyScript<R extends { toolCalls: unknown[]; init: unknown; ok: boolean }>(
  run: (req: any) => Promise<R>,
): { run: (req: any) => Promise<R>; planRequests: any[]; fetchRequests: any[] } {
  const planRequests: any[] = [];
  const fetchRequests: any[] = [];
  let first: R | null = null;
  const wrapped = async (req: any): Promise<R> => {
    const stage = req.session?.stage;
    if (stage === 'RequirementDiscovery') { fetchRequests.push(req); first = await run(req); return first; }
    // The plan session is the tool-less requirement analysis (the analysis-only command's session has Azure DevOps tools and passes through).
    if (stage === 'RequirementAnalysis' && req.toolProfile === 'none') {
      planRequests.push(req);
      if (!first) throw new Error('the plan session ran before the fetch session');
      return { ...first, toolCalls: [], init: { ...(first.init as object), tools: ['StructuredOutput'] } } as R;
    }
    return run(req);
  };
  return { run: wrapped, planRequests, fetchRequests };
}

/** The validated data of one stage of a stored run (read straight from the stage output, without verification). */
export function stageData(runDir: string, stage: string): Json {
  return JSON.parse(readFileSync(path.join(runDir, 'stages', stage, 'output.json'), 'utf8')).data;
}
export const readRunRecord = (runDir: string): Json => JSON.parse(readFileSync(path.join(runDir, 'run.json'), 'utf8'));
/** The facts a run's "manifest" carries for its readers (derived from run.json and the stage outputs; not a stored file). */
/** The artifact root of a run directory (<root>/<story>/<run>). */
export const ROOT_OF = (runDir: string): string => path.dirname(path.dirname(runDir));
export const runManifest = (artifactRoot: string, storyId: number, runId: string): Json => readRunView(artifactRoot, storyId, runId).manifest as Json;
/** `adaptLegacyScript` for a scripted fake (`fixtures/fakeClaude`): the same `requests`, plus the plan session's requests. */
export function adaptScript<S extends { run: (req: any) => Promise<any>; requests: any[] }>(s: S): S & { planRequests: any[]; fetchRequests: any[] } {
  const a = adaptLegacyScript(s.run);
  const out = { ...s, run: a.run, planRequests: a.planRequests, fetchRequests: a.fetchRequests } as S & { planRequests: any[]; fetchRequests: any[] };
  // `requests` keeps its old meaning: the analysis (plan) session, then generation, repairs and review. The fetch session is in `fetchRequests`.
  Object.defineProperty(out, 'requests', { get: () => [...a.planRequests, ...s.requests.filter((r) => r.session?.stage !== 'RequirementDiscovery')], enumerable: true });
  return out;
}
