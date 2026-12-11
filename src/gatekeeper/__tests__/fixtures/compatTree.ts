// Milestone R.3: synthetic artifact trees for the compatibility inspector. Every record is produced by the
// framework's own services (workspace, approvals, publication planner and executor over mocked Azure DevOps,
// execution planning with a scripted planner) in a temporary folder, so the formats are the real ones.
// Nothing here reads or copies real artifacts; all IDs, names and values are synthetic.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, type Sm1Config } from '../../core/config';
import { ExecutionPlanService } from '../../core/execution/service';
import { EXECUTION_ENGINE_4B1 } from '../../core/execution/schema';
import { PublicationExecutor } from '../../core/publish/execute';
import { PublicationPlanner } from '../../core/publish/plan';
import { RegistryStore } from '../../core/publish/registry';
import { hashOf } from '../../core/publish/store';
import { WorkspaceService } from '../../core/publish/workspace';
import { AdoClient } from '../../../utils/ado/adoClient';
import { FAKE_PAT } from '../../../utils/ado/__tests__/fakeAdo';
import { TestManagementService } from '../../../utils/ado/testManagement';
import type { TestManagementConfig } from '../../../utils/ado/testManagementConfig';
import { executionDesign, plannerOutput } from '../../core/__tests__/fixtures/execution';
import { outcome, scripted } from '../../core/__tests__/fixtures/fakeClaude';
import { ACTOR, adoTargetsOf, FakeWriter, PublishFake, RUN_A, RUN_B, selectTarget, SELECTED_SUITE, STORY, writeRun, type Json } from '../../core/__tests__/fixtures/publishFakes';
import { TEST_TARGET_ENV } from '../../core/__tests__/fixtures/target';

export { ACTOR, RUN_A, RUN_B, STORY };
export const sha = (s: string | Buffer): string => createHash('sha256').update(s).digest('hex');

/** Rewrites a test run's manifest into the production format the writers produce (analyze 1.0 / generate 1.1). */
function productionManifest(config: Sm1Config, runId: string, stage: 'generate' | 'analyze', keep?: string[]): void {
  const dir = path.join(config.artifactRoot, String(STORY), runId);
  const m = JSON.parse(readFileSync(path.join(dir, 'manifest.json'), 'utf8')) as Json;
  const files = (m.files as Array<{ name: string; sha256: string }>).filter((f) => !keep || keep.includes(f.name));
  for (const f of m.files as Array<{ name: string }>) if (keep && !keep.includes(f.name)) rmSync(path.join(dir, f.name));
  const common = {
    status: m.status, storyId: STORY, inputSource: 'id', inputProject: 'ExampleProject', runId,
    startedAt: '2026-01-01T00:00:00.000Z', finishedAt: '2026-01-01T00:05:00.000Z', sourceRevisions: [],
    files: files.map((f) => ({ name: f.name, sha256: f.sha256, bytes: statSync(path.join(dir, f.name)).size })),
  };
  const manifest = stage === 'generate'
    ? { schemaVersion: '1.1', command: 'generate', stage: 'generate', statusReasons: [], ...common, stages: m.stages }
    : { schemaVersion: '1.0', stage: 'analyze', ...common };
  writeFileSync(path.join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
}

export interface Tree {
  root: string;
  config: Sm1Config;
  artifactRoot: string;
  /** Publication IDs by role. */
  pub: { partial: string; resumed: string; previewOnly: string; approvedUnapplied: string };
  /** Execution IDs by role. */
  exec: { current: string; legacy: string };
  executions: ExecutionPlanService;
  workspaces: WorkspaceService;
  /** Mocked Azure DevOps and the planner bound to it (template tree only). */
  fake: PublishFake;
  planner: PublicationPlanner;
}

async function approveInWorkspace(ws: WorkspaceService, runId: string, id: string): Promise<void> {
  let w = ws.require(STORY, runId);
  const c = w.cases.find((x) => x.localCaseId === id)!;
  if (c.state !== 'ReadyForApproval') { await ws.markReady(STORY, runId, { actor: ACTOR, expectedRevision: w.revision, localCaseId: id, expectedCaseRevision: c.revision }); w = ws.require(STORY, runId); }
  await ws.approveCase(STORY, runId, { actor: ACTOR, expectedRevision: w.revision, localCaseId: id, expectedCaseRevision: c.revision, expectedContentHash: c.contentHash });
}

/**
 * A complete synthetic tree for story 1001:
 * - RUN_A: generation run (manifest 1.1), workspace with approved cases;
 *   publications: partial (one create failed), resumed (complete), preview only, approved but never applied;
 *   execution plans: one current (4B.2, data policy 2, read-only approvals) and one legacy (4B.1, no data policy);
 * - RUN_B: analysis-only run (manifest 1.0).
 */
export async function buildTree(env: Record<string, string> = {}): Promise<Tree> {
  const root = mkdtempSync(path.join(os.tmpdir(), 'gk-compat-'));
  const real = loadConfig(TEST_TARGET_ENV, process.cwd());
  const config: Sm1Config = { ...loadConfig({ ...TEST_TARGET_ENV, SM1_AUTHORIZED_REVIEWERS: ACTOR, SM1_TIMEOUT_MS: '60000', ...env }, root), execution: real.execution };
  writeRun(config, RUN_A, { design: executionDesign() });
  productionManifest(config, RUN_A, 'generate');
  writeRun(config, RUN_B, { stage: 'analyze' });
  productionManifest(config, RUN_B, 'analyze', ['discovery.json', 'analysis.json']);

  const workspaces = new WorkspaceService(config);
  await workspaces.init(STORY, RUN_A, ACTOR);
  for (const id of ['TC-001', 'TC-002', 'TC-003', 'TC-004', 'TC-005']) await approveInWorkspace(workspaces, RUN_A, id);

  // Publications over mocked Azure DevOps (no network, no live writes).
  const fake = new PublishFake();
  const tmConfig: TestManagementConfig = { organization: 'ExampleOrg', project: 'ExampleProject', planId: 500, expectedPlanName: 'Example Test Plan', pat: FAKE_PAT, allowWrites: true };
  const client = new AdoClient({ organization: 'ExampleOrg', project: 'ExampleProject', pat: FAKE_PAT }, { fetch: fake.fetch as typeof fetch, sleep: async () => {} });
  const tm = new TestManagementService(client, tmConfig);
  const registry = new RegistryStore(config.artifactRoot);
  const adoTargets = adoTargetsOf(config, client, workspaces, registry);
  await selectTarget(adoTargets, RUN_A);
  const planner = new PublicationPlanner({ config, tmConfig, adoTargets, client, tm, workspaces, registry });
  const writer = new FakeWriter(fake);
  const executor = new PublicationExecutor({ config, tmConfig, adoTargets, client, tm, workspaces, registry, planner, writer });
  const approved = async () => {
    const plan = await planner.build({ storyId: STORY, runId: RUN_A, request: { suite: 503 }, actor: ACTOR });
    assert.deepEqual(plan.blockers, []);
    planner.approve({ storyId: STORY, publicationId: plan.publicationId, planSha256: hashOf(plan), actor: ACTOR });
    return plan;
  };
  const partial = await approved();
  writer.failOps.add('create-TC-003');
  assert.equal((await executor.apply({ storyId: STORY, publicationId: partial.publicationId, apply: true, actor: ACTOR, confirmSuiteId: SELECTED_SUITE })).status, 'partial');
  writer.failOps.clear();
  const resumed = await approved();
  assert.equal((await executor.apply({ storyId: STORY, publicationId: resumed.publicationId, apply: true, actor: ACTOR, confirmSuiteId: SELECTED_SUITE })).status, 'complete');
  const previewOnly = (await planner.build({ storyId: STORY, runId: RUN_A, request: { suite: 503 }, actor: ACTOR })).publicationId;
  const approvedUnapplied = (await approved()).publicationId;

  // Execution plans: generated by the service with a scripted (fake) planner session.
  const executions = new ExecutionPlanService(config, workspaces, registry, { run: scripted(outcome(plannerOutput()), outcome(plannerOutput())).run, executable: 'unused' });
  const cur = await executions.generate({ storyId: STORY, runId: RUN_A, environment: 'devtest', actor: ACTOR });
  const view = executions.read({ storyId: STORY, runId: RUN_A, executionId: cur.executionId });
  const readOnly = Object.entries(view.evaluation.cases).filter(([, c]) => c.eligibleForReadOnlyApproval).map(([id]) => ({ localCaseId: id, expectedEntryHash: view.hashes[id].entryHash }));
  if (readOnly.length) await executions.approveReadOnly({ storyId: STORY, runId: RUN_A, executionId: cur.executionId, actor: ACTOR, expectedPlanRevision: view.plan.revision, cases: readOnly });
  const leg = await executions.generate({ storyId: STORY, runId: RUN_A, environment: 'devtest', actor: ACTOR });
  toLegacy4B1(config, leg.executionId, executions);

  return {
    root, config, artifactRoot: config.artifactRoot,
    pub: { partial: partial.publicationId, resumed: resumed.publicationId, previewOnly, approvedUnapplied },
    exec: { current: cur.executionId, legacy: leg.executionId }, executions, workspaces, fake, planner,
  };
}

/** Rewrites a plan into the Milestone 4B.1 format (engine literal, no data policy), as 4B.1 stored it. */
function toLegacy4B1(config: Sm1Config, executionId: string, svc: ExecutionPlanService): void {
  const dir = execDir(config, executionId);
  for (const f of ['execution-plan.json', ...readdirSync(path.join(dir, 'revisions')).map((r) => `revisions/${r}`)]) {
    const raw = JSON.parse(readFileSync(path.join(dir, f), 'utf8')) as Json;
    delete raw.dataPolicy;
    raw.scope.executionEngine = EXECUTION_ENGINE_4B1;
    writeFileSync(path.join(dir, f), `${JSON.stringify(raw, null, 2)}\n`);
  }
  svc.refreshManifest({ storyId: STORY, runId: RUN_A, executionId });
}

export const execDir = (config: Sm1Config, executionId: string): string => path.join(config.artifactRoot, String(STORY), RUN_A, 'executions', executionId);
export const pubDir = (config: Sm1Config, publicationId: string): string => path.join(config.artifactRoot, String(STORY), 'publications', publicationId);
export const wsDir = (config: Sm1Config): string => path.join(config.artifactRoot, String(STORY), 'workspaces', RUN_A);
export const runDir = (config: Sm1Config, runId = RUN_A): string => path.join(config.artifactRoot, String(STORY), runId);

let template: Promise<Tree> | null = null;
/** A fresh copy of one built tree (building through the services once keeps the suite fast). */
export async function freshTree(): Promise<Tree> {
  template ??= buildTree();
  const t = await template;
  const root = mkdtempSync(path.join(os.tmpdir(), 'gk-compat-copy-'));
  cpSync(t.root, root, { recursive: true });
  const config: Sm1Config = { ...t.config, repoRoot: root, artifactRoot: path.join(root, path.relative(t.root, t.artifactRoot)) };
  return { ...t, root, config, artifactRoot: config.artifactRoot, executions: new ExecutionPlanService(config, new WorkspaceService(config), new RegistryStore(config.artifactRoot), {}), workspaces: new WorkspaceService(config) };
}

/** JSON edit helper for corrupting a copy (tests only). */
export function editJson(file: string, fn: (v: Json) => void): void {
  const v = JSON.parse(readFileSync(file, 'utf8')) as Json;
  fn(v);
  writeFileSync(file, `${JSON.stringify(v, null, 2)}\n`);
}

/** Snapshot of a tree: relative path, size, mtime and content hash of every entry (directories included). */
export function snapshot(dir: string): string[] {
  const rows: string[] = [];
  const walk = (d: string): void => {
    for (const name of readdirSync(d).sort()) {
      const abs = path.join(d, name);
      const s = statSync(abs);
      const rel = path.relative(dir, abs);
      if (s.isDirectory()) { rows.push(`D ${rel} ${s.mtimeMs}`); walk(abs); } else rows.push(`F ${rel} ${s.size} ${s.mtimeMs} ${sha(readFileSync(abs))}`);
    }
  };
  walk(dir);
  return rows;
}
