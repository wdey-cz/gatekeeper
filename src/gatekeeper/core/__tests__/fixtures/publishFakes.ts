// Shared synthetic fixtures for the publication and QA workspace tests: a synthetic generated run,
// an in-memory ADO REST fake with work items, and a fake guarded MCP writer. No live ADO, no Claude.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AdoClient } from '../../../../utils/ado/adoClient';
import { FakeAdo, json, type RecordedRequest } from '../../../../utils/ado/__tests__/fakeAdo';
import { AdoTargetService } from '../../publish/adoTarget';
import type { RegistryStore } from '../../publish/registry';
import type { WorkspaceService } from '../../publish/workspace';
import { harvestDossier } from '../../ado/harvest';
import { loadConfig, type Sm1Config } from '../../config';
import { buildStepsXml, INVERSE_REL } from '../../publish/adoFormat';
import type { McpOperation, McpSessionResult, McpWriter } from '../../publish/mcpWriter';
import { LINK_TOOL, WRITE_TOOL } from '../../publish/plan';
import { validateAnalysis } from '../../validation/analysis';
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

export function writeRun(config: Sm1Config, runId: string, opts: { design?: Json; review?: Json | null; status?: string; stage?: string; mutateDossier?: (d: Json) => void } = {}): string {
  const limits = loadConfig(TEST_TARGET_ENV, process.cwd()).limits;
  const dossier = harvestDossier(syntheticToolCalls(), { rootId: STORY, limits, target: TEST_TARGET, plan: TEST_PLAN, retrievedAt: '2026-01-01T00:00:00.000Z' });
  opts.mutateDossier?.(dossier as unknown as Json);
  const analysis = validateAnalysis(validAnalysis(), dossier).analysis;
  assert.ok(analysis);
  const dir = path.join(config.artifactRoot, String(STORY), runId);
  mkdirSync(dir, { recursive: true });
  const files: Record<string, unknown> = {
    'discovery.json': dossier,
    'analysis.json': { analysis },
    'test-cases.json': { valid: true, status: 'valid', rootRevision: 7, testDesign: opts.design ?? validDesign() },
    'coverage.json': { note: 'synthetic' },
  };
  if (opts.review !== null) files['review.json'] = { valid: true, status: 'complete', review: opts.review ?? validReview() };
  const manifest: Json = { stage: opts.stage ?? 'generate', command: 'generate', status: opts.status ?? 'complete', statusReasons: [], files: [] };
  for (const [name, body] of Object.entries(files)) {
    const text = JSON.stringify(body, null, 2);
    writeFileSync(path.join(dir, name), text);
    manifest.files.push({ name, sha256: sha(text) });
  }
  manifest.stages = { review: { status: opts.review === null ? 'failed' : 'complete' } };
  writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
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
