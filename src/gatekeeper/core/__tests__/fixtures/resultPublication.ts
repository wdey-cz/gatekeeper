// Milestone 4B.4: synthetic fixtures for execution result publication. A synthetic generated run with an
// execution plan, hand-built execution attempts (no browser, no Claude), registry entries that map the
// cases to fake test points, and the in-memory Azure DevOps fake. No live ADO, no real identifiers.
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { FAKE_PAT, FakeAdo } from '../../../../utils/ado/__tests__/fakeAdo';
import { AdoClient } from '../../../../utils/ado/adoClient';
import { TestManagementService } from '../../../../utils/ado/testManagement';
import type { TestManagementConfig } from '../../../../utils/ado/testManagementConfig';
import { loadConfig, type Sm1Config } from '../../config';
import { ExecutionEngine } from '../../execution/engine';
import { ResultPublicationService, type ResultPublicationDeps } from '../../execution/resultPublication';
import type { Attempt, CaseResult, Outcome } from '../../execution/results';
import { ExecutionPlanService, type ExecutionKey } from '../../execution/service';
import { Registry, RegistryStore, type RegistryEntry } from '../../publish/registry';
import { WorkspaceService } from '../../publish/workspace';
import { executionDesign, plannerCases, plannerOutput } from './execution';
import { outcome, scripted } from './fakeClaude';
import { ACTOR, newRepo, RUN_A, sha, STORY, writeRun, type Json } from './publishFakes';
import { TEST_TARGET_ENV } from './target';

/** The fake's plan (500), not TEST_TARGET's 50: the publication destination must equal the fake plan. */
export const RP_ENV = { ADO_PLAN_ID: '500', ADO_PLAN_NAME: 'Example Test Plan' };
const real = loadConfig(TEST_TARGET_ENV, process.cwd());

/** Synthetic mapping: local case -> fake case, point, configuration (suite 503 "Research Mode"). */
export const MAP: Record<string, { caseId: number; pointId: number; configId: number }> = {
  'TC-001': { caseId: 1004, pointId: 8001, configId: 13 },
  'TC-002': { caseId: 1005, pointId: 8101, configId: 13 },
  'TC-003': { caseId: 1006, pointId: 8201, configId: 13 },
};

/** FakeAdo with one point per mapped case in suite 503 (1004 keeps its second point 8002, configuration 14). */
export class ResultFake extends FakeAdo {
  constructor() {
    super();
    this.membership.set(503, [1004, 1005, 1006]);
    this.points.push({ id: 8101, suiteId: 503, caseId: 1005, configId: 13, outcome: 'unspecified' });
    this.points.push({ id: 8201, suiteId: 503, caseId: 1006, configId: 13, outcome: 'failed' });
  }
  outcome(pointId: number): string { return this.points.find((p) => p.id === pointId)!.outcome; }
  patches() { return this.requests.filter((r) => r.method === 'PATCH'); }
}

export function caseResult(localCaseId: string, outcome_: Outcome, ado: Partial<CaseResult['ado']> | null = null): CaseResult {
  const m = MAP[localCaseId];
  return {
    localCaseId, title: `Synthetic case ${localCaseId}`, entryRevision: 1, testCaseRevision: 1,
    ado: { testCaseIds: m ? [m.caseId] : [], testPointIds: m ? [m.pointId] : [], configurationIds: m ? [m.configId] : [], ...ado },
    requirementRefs: ['AC-1'], outcome: outcome_, reasons: [`synthetic ${outcome_}`], startedAt: '2026-01-01T10:00:00.000Z', endedAt: '2026-01-01T10:01:00.000Z', durationMs: 60000,
    steps: [], assertions: [], testData: [], evidenceIds: [], writes: {}, amendmentIds: [], failure: null, limitations: [], errors: [], session: null,
  };
}

export function attempt(attemptId: string, status: Attempt['status'], cases: CaseResult[], endedAt: string | null = `2026-01-0${Number(attemptId.slice(1))}T12:00:00.000Z`): Attempt {
  const counts = { Passed: 0, Failed: 0, Blocked: 0, NotAutomatable: 0, NotExecuted: 0 };
  for (const c of cases) counts[c.outcome] += 1;
  return {
    attemptId, retryOf: null, status, startedAt: '2026-01-01T10:00:00.000Z', endedAt, startedBy: ACTOR, planRevision: 1, planSha256: sha('plan'),
    environment: 'devtest', environmentLiveValidated: false, browser: { channel: 'msedge', version: null }, playwrightMcpVersion: '0.0.0', selection: cases.map((c) => c.localCaseId),
    relationships: { storyId: STORY, generationRunId: RUN_A, executionId: 'set-below', planRevision: 1, playwrightRunId: 'synthetic', playwrightArtifactDir: 'synthetic', localCaseIds: cases.map((c) => c.localCaseId), adoTestCaseIds: [], testPointIds: [], configurationIds: [] },
    auth: [], bounds: { caseBudgetUsd: 1, runBudgetUsd: 1, caseTimeoutMs: 1, runTimeoutMs: 1, caseToolCalls: 1 }, usage: { costUsd: 0, sessions: 0, gatewayCalls: 0, elapsedMs: 0, authWaitMs: 0 },
    current: null, cases, counts, blockers: [], error: null, note: 'synthetic',
  };
}

export function registryEntry(localCaseId: string, o: Partial<RegistryEntry> = {}): RegistryEntry {
  const m = MAP[localCaseId];
  return {
    publicationKey: sha(`${STORY}:${RUN_A}:${localCaseId}`), marker: `sm1-${STORY}-000000000000`, storyId: STORY, sourceRevision: 7, generationRunId: RUN_A, localCaseId,
    approvedRevision: 1, contentHash: sha(localCaseId), disposition: 'new', adoTestCaseId: m.caseId, lastSyncedAdoRev: 1, lastSyncedAt: '2026-01-01T00:00:00.000Z',
    planId: 500, rootSuiteId: 501, suiteId: 503, suitePath: 'Example Test Plan > Orion > Research Mode', configurationIds: [m.configId], testPointIds: [m.pointId],
    ops: {}, status: 'published', verification: 'verified', publicationIds: ['P-synthetic'], createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', ...o,
  };
}

export interface RpEnv {
  config: Sm1Config;
  root: string;
  plans: ExecutionPlanService;
  engine: ExecutionEngine;
  registry: RegistryStore;
  ws: WorkspaceService;
  key: ExecutionKey;
  dir: string;
  fake: ResultFake;
  tmConfig: TestManagementConfig;
  client: AdoClient;
  tm: TestManagementService;
  svc: (o?: { allowWrites?: boolean; tmConfig?: Partial<TestManagementConfig>; ado?: false; extra?: Partial<ResultPublicationDeps> }) => ResultPublicationService;
  writeAttempts: (attempts: Attempt[], key?: ExecutionKey) => void;
  writeRegistry: (entries: RegistryEntry[]) => void;
}

/** A synthetic story with an approved workspace, one execution plan and no attempts yet. */
export async function rpSetup(env: Record<string, string> = {}, runOpts: { mutateDossier?: (d: Record<string, any>) => void } = {}): Promise<RpEnv> {
  const repo = newRepo({ ...RP_ENV, ...env });
  const config: Sm1Config = { ...repo.config, execution: real.execution };
  writeRun(config, RUN_A, { design: executionDesign(), mutateDossier: runOpts.mutateDossier });
  const ws = new WorkspaceService(config);
  await ws.init(STORY, RUN_A, ACTOR);
  for (const id of ['TC-001', 'TC-002', 'TC-003', 'TC-004', 'TC-005']) {
    let w = ws.require(STORY, RUN_A);
    const c = w.cases.find((x) => x.localCaseId === id)!;
    if (c.state !== 'ReadyForApproval') { await ws.markReady(STORY, RUN_A, { actor: ACTOR, expectedRevision: w.revision, localCaseId: id, expectedCaseRevision: c.revision }); w = ws.require(STORY, RUN_A); }
    await ws.approveCase(STORY, RUN_A, { actor: ACTOR, expectedRevision: w.revision, localCaseId: id, expectedCaseRevision: c.revision, expectedContentHash: c.contentHash });
  }
  const registry = new RegistryStore(config.artifactRoot);
  const plans = new ExecutionPlanService(config, ws, registry, { run: scripted(outcome(plannerOutput(plannerCases())), outcome(plannerOutput(plannerCases()))).run, executable: 'unused' });
  const r = await plans.generate({ storyId: STORY, runId: RUN_A, environment: 'devtest', actor: ACTOR });
  const key = { storyId: STORY, runId: RUN_A, executionId: r.executionId };
  const engine = new ExecutionEngine(config, plans, ws, {});
  const fake = new ResultFake();
  const tmConfig: TestManagementConfig = { organization: 'ExampleOrg', project: 'ExampleProject', planId: 500, expectedPlanName: 'Example Test Plan', pat: FAKE_PAT, allowWrites: true };
  const client = new AdoClient({ organization: 'ExampleOrg', project: 'ExampleProject', pat: FAKE_PAT }, { fetch: fake.fetch as typeof fetch, sleep: async () => {} });
  const tm = new TestManagementService(client, tmConfig);
  let clock = Date.parse('2026-02-01T00:00:00.000Z');
  const svc = (o: { allowWrites?: boolean; tmConfig?: Partial<TestManagementConfig>; ado?: false; extra?: Partial<ResultPublicationDeps> } = {}) => {
    const cfg = { ...tmConfig, ...o.tmConfig, allowWrites: o.allowWrites ?? true };
    const t = new TestManagementService(client, cfg);
    return new ResultPublicationService({ config, plans, engine, registry, workspaces: ws, ado: o.ado === false ? undefined : () => ({ tmConfig: cfg, client, tm: t }), now: () => new Date((clock += 1000)), ...o.extra });
  };
  const writeAttempts = (attempts: Attempt[], k: ExecutionKey = key) => {
    for (const a of attempts) a.relationships.executionId = k.executionId;
    writeFileSync(path.join(plans.dir(k), 'execution-results.json'), JSON.stringify({ schemaVersion: '1.0', executionId: k.executionId, storyId: STORY, generationRunId: RUN_A, attempts }, null, 2));
  };
  const writeRegistry = (entries: RegistryEntry[]) => {
    writeFileSync(registry.file(STORY), JSON.stringify(Registry.parse({ schemaVersion: '1.0', storyId: STORY, entries, suites: [], updatedAt: '2026-01-01T00:00:00.000Z' }), null, 2));
  };
  writeRegistry(['TC-001', 'TC-002', 'TC-003'].map((id) => registryEntry(id)));
  return { config, root: repo.root, plans, engine, registry, ws, key, dir: plans.dir(key), fake, tmConfig, client, tm, svc, writeAttempts, writeRegistry };
}

export type { Json };
