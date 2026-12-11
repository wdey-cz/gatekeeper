// Milestone R.3: the read-only compatibility inspector and `gatekeeper doctor --artifacts`.
// Synthetic temporary trees only (built through the real services, see fixtures/compatTree.ts); no real
// artifacts, no Claude, no browser, no network, no Azure DevOps. Expected values are predetermined.
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { runGatekeeper } from '../cli';
import { runArtifactsDoctor } from '../compatibility/cli';
import { inspectArtifacts, InspectionScopeError, type InspectOptions } from '../compatibility/inspect';
import { CompatibilityReport, type Finding } from '../compatibility/report';
import { snapshotArtifacts } from '../compatibility/snapshot';
import { DEFAULT_PROJECT } from '../identity';
import { countOutcomes, EvidenceIndex, ExecutionResults } from '../core/execution/results';
import { buildDescriptionHtml, publicationMarker } from '../core/publish/adoFormat';
import { publicationKeyOf } from '../core/publish/plan';
import { canonicalJson, hashOf, inspectAuditChain } from '../core/publish/store';
import type { TestCase } from '../core/schemas/testDesign';
import { ACTOR, buildTree, editJson, execDir, freshTree, pubDir, RUN_A, RUN_B, runDir, sha, snapshot, STORY, wsDir, type Tree } from './fixtures/compatTree';

type Json = Record<string, any>;
const PRODUCT = { name: 'Gatekeeper', version: 'test' };
const inspect = (t: Tree, o: Partial<InspectOptions> = {}) => inspectArtifacts({ repoRoot: t.root, artifactRoot: t.artifactRoot, authorizedReviewers: [ACTOR], product: PRODUCT, now: () => new Date('2026-01-02T00:00:00.000Z'), ...o });
const fails = (r: CompatibilityReport): Finding[] => r.findings.filter((f) => f.status === 'FAIL');
const has = (r: CompatibilityReport, status: Finding['status'], check: string, where?: string): boolean => r.findings.some((f) => f.status === status && f.check === check && (!where || f.location.includes(where)));
const capture = () => { const out: string[] = []; const err: string[] = []; return { out, err, io: { out: (t: string) => { out.push(t); }, err: (t: string) => { err.push(t); } } }; };

// ------------------------------------------------------------------ frozen formulas (golden values)

describe('compatibility: frozen formulas (golden values computed independently with sha256sum)', () => {
  it('publication key, marker, canonical hashing and audit entry hash', () => {
    assert.equal(publicationKeyOf(1001, '20260101T000000Z-aaaaaa', 'TC-001'), 'ad1a843485737668ffa2ca62c3934ed6d68fcafc0d47d23fc8153a9426b9807c');
    assert.equal(publicationKeyOf(1001, '20260101T000000Z-aaaaaa', 'TC-002'), '1d63b44769037b44f53a26c3fd8a11fe7f2995a203f72f75facae00be59fe97b');
    assert.equal(publicationMarker(1001, 'ad1a843485737668ffa2ca62c3934ed6d68fcafc0d47d23fc8153a9426b9807c'), 'sm1-1001-ad1a84348573');
    assert.equal(canonicalJson({ b: 'x', a: [{ d: 2, c: 3 }], u: undefined }), '{"a":[{"c":3,"d":2}],"b":"x"}');
    assert.equal(hashOf({ b: 'x', a: [{ d: 2, c: 3 }] }), 'd80b2a6e4e38ddc672bb76dd06ce1875d7ce166bf091924f18329629126b3e69');
    assert.equal(hashOf({ seq: 1, at: '2026-01-01T00:00:00.000Z', actor: 'qa.reviewer', action: 'workspace-created', workspaceRevision: 1, details: { cases: 1 }, prevHash: null }), '47ec3489e912138bdd007b2f9e27b083b0f052b26d77820572a7fd550316a2ee');
  });

  it('the provenance text keeps "Created by SM1" and does not depend on the product name', () => {
    const c = { objective: 'o', preconditions: [], testData: [], blockers: [], assumptionDependencies: [] } as unknown as TestCase;
    const html = buildDescriptionHtml(c, { storyId: 1001, generationRunId: '20260101T000000Z-aaaaaa', localCaseId: 'TC-001', caseRevision: 2, contentHash: 'ad1a843485737668ffa2ca62c3934ed6d68fcafc0d47d23fc8153a9426b9807c', publicationId: 'P20260101T000000Z-abcdef' });
    assert.ok(html.endsWith('<p><i>Created by SM1 from story #1001 (generation run 20260101T000000Z-aaaaaa, TC-001 revision 2, content ad1a84348573; publication P20260101T000000Z-abcdef). Approved by a human reviewer before publication.</i></p></div>'));
    assert.ok(!html.includes('Gatekeeper'));
  });
});

// ------------------------------------------------------------------ the valid tree

describe('compatibility: a valid synthetic tree', () => {
  it('passes with predetermined counts, classifies incomplete workflows as INFO and performs no external operation', async () => {
    const t = await freshTree();
    const r = inspect(t);
    assert.deepEqual(fails(r), []);
    assert.equal(r.overallStatus, 'PASS');
    assert.deepEqual({ ...r.counts, records: 0 }, { stories: 1, runs: 2, workspaces: 1, cases: 5, caseApprovals: 5, publications: 4, registries: 1, executionPlans: 2, attempts: 0, evidence: 0, auditChains: 4, records: 0 });
    assert.equal(r.externalOperations, 0);
    assert.equal(r.localWrites, 0);
    assert.doesNotThrow(() => CompatibilityReport.parse(r));
    // Manifest discriminators: analyze 1.0 and generate 1.1 (command preserved).
    assert.ok(r.findings.some((f) => f.check === 'manifest integrity' && f.runId === RUN_B && /analysis run \(manifest 1\.0, stage analyze\)/.test(f.explanation)));
    assert.ok(r.findings.some((f) => f.check === 'manifest integrity' && f.runId === RUN_A && /generation run \(manifest 1\.1, stage generate, command generate\)/.test(f.explanation)));
    // Lifecycle states are local only and never failures.
    const state = (p: string) => r.findings.find((f) => f.publicationId === p && f.check === 'local lifecycle state')!.explanation;
    assert.match(state(t.pub.partial), /applied, partial/);
    assert.match(state(t.pub.resumed), /applied, complete/);
    assert.match(state(t.pub.previewOnly), /plan only/);
    assert.match(state(t.pub.approvedUnapplied), /approved, not applied/);
    assert.match(state(t.pub.approvedUnapplied), /does not prove the live Azure DevOps state/);
    assert.ok(has(r, 'INFO', 'execution state'), 'a plan without results is INFO');
    // No absolute paths, reviewer identities or content in the report.
    const text = JSON.stringify(r);
    assert.ok(!text.includes(t.root) && !text.includes(ACTOR), 'no absolute paths or reviewer identities');
  });

  it('is strictly read-only: contents, mtimes and listings are unchanged, also for damaged trees and locks', async () => {
    const t = await freshTree();
    mkdirSync(path.join(wsDir(t.config), '.lock'));
    writeFileSync(path.join(pubDir(t.config, t.pub.resumed), 'publication-results.json'), '{"truncated": ');
    const before = snapshot(t.root);
    const r = inspect(t);
    inspect(t, { storyId: STORY, runId: RUN_A });
    assert.deepEqual(snapshot(t.root), before);
    assert.ok(has(r, 'WARNING', 'no lock held'), 'a lock is reported, never removed');
    assert.ok(has(r, 'FAIL', 'valid JSON', t.pub.resumed));
  });

  it('execution plans of both schemas: 4B.2 (data policy 2) passes, 4B.1 is recognized and needs reassessment (INFO)', async () => {
    const t = await freshTree();
    const r = inspect(t);
    const plan = (id: string) => r.findings.find((f) => f.executionId === id && f.check === 'recognized plan schema')!;
    assert.equal(plan(t.exec.current).status, 'PASS');
    assert.match(plan(t.exec.current).explanation, /Milestone 4B\.2.*data policy 2.*browser msedge/);
    assert.equal(plan(t.exec.legacy).status, 'PASS');
    assert.match(plan(t.exec.legacy).explanation, /Milestone 4B\.1.*no data policy/);
    assert.ok(r.findings.some((f) => f.executionId === t.exec.legacy && f.check === 'data policy' && f.status === 'INFO'));
    assert.ok(!r.findings.some((f) => f.executionId === t.exec.current && f.check === 'data policy'));
    // Approved but never run, and the approval state evaluated with the existing evaluator.
    assert.match(r.findings.find((f) => f.executionId === t.exec.current && f.check === 'approval state')!.explanation, /\d+ approved/);
  });
});

// ------------------------------------------------------------------ generation runs and manifests

describe('compatibility: runs and manifests', () => {
  it('a changed run file, an unknown manifest schema, a wrong identity and a traversal name are failures', async () => {
    let t = await freshTree();
    appendFileSync(path.join(runDir(t.config), 'test-cases.json'), ' ');
    assert.ok(has(inspect(t), 'FAIL', 'manifest hash', 'test-cases.json'));

    t = await freshTree();
    editJson(path.join(runDir(t.config, RUN_B), 'manifest.json'), (m) => { m.schemaVersion = '9.9'; });
    assert.ok(has(inspect(t), 'FAIL', 'recognized manifest schema', RUN_B));

    t = await freshTree();
    editJson(path.join(runDir(t.config), 'manifest.json'), (m) => { m.command = 'gatekeeper'; });
    assert.ok(has(inspect(t), 'FAIL', 'recognized manifest schema'), 'the command discriminator is frozen (generate | sm1)');

    t = await freshTree();
    editJson(path.join(runDir(t.config), 'manifest.json'), (m) => { m.command = 'sm1'; });
    assert.ok(inspect(t).findings.some((f) => f.check === 'manifest integrity' && /command sm1/.test(f.explanation)), 'npm run sm1 runs are recognized');

    t = await freshTree();
    editJson(path.join(runDir(t.config), 'manifest.json'), (m) => { m.runId = RUN_B; });
    assert.ok(has(inspect(t), 'FAIL', 'story and run identity'));

    t = await freshTree();
    const outside = path.join(t.root, 'outside.json');
    writeFileSync(outside, '{}');
    editJson(path.join(runDir(t.config), 'manifest.json'), (m) => { m.files.push({ name: '../../../outside.json', sha256: sha('{}'), bytes: 2 }); });
    assert.ok(has(inspect(t), 'FAIL', 'file entries'), 'a path in a manifest entry is refused and not followed');
  });

  it('a missing listed file and a missing required file are failures; an incomplete run is INFO', async () => {
    let t = await freshTree();
    rmSync(path.join(runDir(t.config), 'coverage.json'));
    assert.ok(has(inspect(t), 'FAIL', 'listed file present', 'coverage.json'));

    t = await freshTree();
    editJson(path.join(runDir(t.config), 'manifest.json'), (m) => { m.files = m.files.filter((f: Json) => f.name !== 'test-cases.json'); m.status = 'incomplete'; });
    rmSync(path.join(runDir(t.config), 'test-cases.json'));
    const r = inspect(t);
    assert.ok(has(r, 'INFO', 'required artifact', 'test-cases.json'), 'an incomplete run without a design is a workflow state');
  });

  it('does not flag unlisted files; unknown folders are INFO; corrupt JSON is a failure', async () => {
    const t = await freshTree();
    writeFileSync(path.join(runDir(t.config), 'notes.txt'), 'local notes');
    mkdirSync(path.join(t.artifactRoot, String(STORY), 'scratch'));
    writeFileSync(path.join(wsDir(t.config), 'workspace.json'), '{"schemaVersion": "1.0", "cases": [');
    const r = inspect(t);
    assert.ok(!r.findings.some((f) => f.location.endsWith('notes.txt')));
    assert.ok(has(r, 'INFO', 'recognized artifact', 'scratch'));
    assert.ok(has(r, 'FAIL', 'valid JSON', 'workspace.json'));
  });
});

// ------------------------------------------------------------------ approvals

describe('compatibility: approval semantics', () => {
  it('case approvals: content hash, revision binding, current versus historical', async () => {
    let t = await freshTree();
    editJson(path.join(wsDir(t.config), 'workspace.json'), (w) => { w.cases[0].case.title = 'changed without a new hash'; });
    assert.ok(has(inspect(t), 'FAIL', 'case content hash'));

    t = await freshTree();
    editJson(path.join(wsDir(t.config), 'workspace.json'), (w) => { w.cases[0].approval.contentHash = 'f'.repeat(64); });
    assert.ok(has(inspect(t), 'FAIL', 'approval hash'), 'an approval bound to this revision with another hash');

    // Historical approval: the case was edited after approval and is no longer Approved -> not a failure.
    t = await freshTree();
    editJson(path.join(wsDir(t.config), 'workspace.json'), (w) => {
      const c = w.cases[1];
      c.case.title = `${c.case.title} (edited)`;
      c.contentHash = hashOf(c.case);
      c.revision += 1;
      c.state = 'NeedsReview';
    });
    let r = inspect(t);
    assert.ok(!has(r, 'FAIL', 'current approval') && !has(r, 'FAIL', 'approval hash'));
    assert.match(r.findings.find((f) => f.check === 'case approvals')!.explanation, /4 current for the case revision, 1 historical/);

    // ...but Approved with an approval of an older revision is a failure.
    t = await freshTree();
    editJson(path.join(wsDir(t.config), 'workspace.json'), (w) => {
      const c = w.cases[1];
      c.case.title = `${c.case.title} (edited)`;
      c.contentHash = hashOf(c.case);
      c.revision += 1;
    });
    r = inspect(t);
    assert.ok(has(r, 'FAIL', 'current approval'));
  });

  it('an empty reviewer configuration is not corruption; an approver off the list is a warning; names never appear', async () => {
    const t = await freshTree();
    const empty = inspect(t, { authorizedReviewers: [] });
    assert.deepEqual(fails(empty), []);
    assert.ok(has(empty, 'INFO', 'approver authorization'));
    const other = inspect(t, { authorizedReviewers: ['someone.else'] });
    assert.deepEqual(fails(other), []);
    assert.ok(has(other, 'WARNING', 'approver authorization'));
    assert.ok(!JSON.stringify(other).includes('someone.else') && !JSON.stringify(other).includes(ACTOR));
  });

  it('legacy and canonical reviewer settings produce identical reports', async () => {
    const t = await freshTree();
    const run = async (env: Record<string, string>) => {
      const c = capture();
      const code = await runArtifactsDoctor({ repoRoot: t.root, env, io: c.io, project: DEFAULT_PROJECT, json: true, now: () => new Date('2026-01-02T00:00:00.000Z') });
      return { code, out: c.out.join('') };
    };
    const legacy = await run({ SM1_AUTHORIZED_REVIEWERS: ACTOR });
    const canonical = await run({ GATEKEEPER_AUTHORIZED_REVIEWERS: ACTOR });
    assert.equal(legacy.code, 0);
    assert.equal(legacy.out, canonical.out);
    const both = await run({ SM1_AUTHORIZED_REVIEWERS: ACTOR, GATEKEEPER_AUTHORIZED_REVIEWERS: 'someone.else' });
    assert.equal(both.code, 1, 'a conflict is a configuration failure');
  });

  it('publication approvals: a plan changed after approval is a failure', async () => {
    const t = await freshTree();
    editJson(path.join(pubDir(t.config, t.pub.approvedUnapplied), 'publication-plan.json'), (p) => { p.warnings.push('edited after approval'); });
    assert.ok(has(inspect(t), 'FAIL', 'approval hash', t.pub.approvedUnapplied));
  });

  it('execution approvals: invalidation history is kept and reported, never repaired', async () => {
    const t = await freshTree();
    const key = { storyId: STORY, runId: RUN_A, executionId: t.exec.current };
    const view = t.executions.read(key);
    const approvedId = Object.entries(view.evaluation.cases).find(([, c]) => c.status === 'Approved')![0];
    const e = view.plan.cases.find((c) => c.localCaseId === approvedId)!;
    const draft = structuredClone(view.drafts[approvedId]) as Json;
    draft.functionalArea = 'Edited functional area';
    await t.executions.editEntry({ ...key, actor: ACTOR, expectedPlanRevision: view.plan.revision, localCaseId: approvedId, expectedEntryRevision: e.revision, draft });
    const before = snapshot(t.root);
    const r = inspect(t);
    assert.deepEqual(snapshot(t.root), before);
    assert.deepEqual(fails(r), []);
    assert.match(r.findings.find((f) => f.executionId === t.exec.current && f.check === 'approval records')!.explanation, /1 invalidated/);
  });
});

// ------------------------------------------------------------------ publication identity (mocked ADO)

describe('compatibility: publication identity with mocked Azure DevOps', () => {
  it('historical markers find the created cases, resume keeps the keys and nothing is duplicated', async () => {
    const t = await buildTree();
    const plan = (id: string) => JSON.parse(readFileSync(path.join(pubDir(t.config, id), 'publication-plan.json'), 'utf8')) as Json;
    const partial = plan(t.pub.partial);
    const resumed = plan(t.pub.resumed);
    const keys = (p: Json) => Object.fromEntries(p.cases.map((c: Json) => [c.localCaseId, [c.publicationKey, c.marker]]));
    for (const [id, [k, m]] of Object.entries(keys(resumed))) {
      assert.deepEqual(keys(partial)[id], [k, m], `${id}: the resumed plan keeps the key and marker`);
      assert.equal(k, publicationKeyOf(STORY, RUN_A, id));
      assert.equal(m, `sm1-${STORY}-${String(k).slice(0, 12)}`);
    }
    // Created cases carry the marker tag; reused or extended human-authored cases do not.
    const markers = resumed.cases.filter((c: Json) => c.disposition === 'new').map((c: Json) => c.marker as string);
    assert.ok(markers.length >= 3);
    const found = await t.planner.findMarkers(markers);
    assert.equal(found.size, markers.length, 'every created case is discoverable by its historical marker');
    for (const ids of found.values()) assert.equal(ids.length, 1, 'exactly one work item per marker');
    const reg = JSON.parse(readFileSync(path.join(t.artifactRoot, String(STORY), 'ado-registry.json'), 'utf8')) as Json;
    const created = reg.entries.filter((e: Json) => e.disposition === 'new').map((e: Json) => e.adoTestCaseId);
    assert.equal(new Set(created).size, created.length);
    assert.ok(reg.entries.every((e: Json) => Object.values(e.ops).every((op: any) => ['pending', 'done', 'skipped', 'failed', 'unverified'].includes(op.status))), 'link and other operation records parse');
    const r = inspect(t);
    assert.ok(has(r, 'PASS', 'registry integrity'));
    assert.ok(has(r, 'PASS', 'results integrity', t.pub.partial), 'a partial journal is consistent and reconcilable');
  });

  it('key, marker and registry corruption are failures', async () => {
    let t = await freshTree();
    editJson(path.join(pubDir(t.config, t.pub.previewOnly), 'publication-plan.json'), (p) => { p.cases[0].marker = `gatekeeper-${STORY}-000000000000`; });
    assert.ok(has(inspect(t), 'FAIL', 'marker', t.pub.previewOnly), 'a rebranded marker would break reconciliation');

    t = await freshTree();
    editJson(path.join(pubDir(t.config, t.pub.previewOnly), 'publication-plan.json'), (p) => { p.cases[0].publicationKey = '0'.repeat(64); });
    assert.ok(has(inspect(t), 'FAIL', 'publication key', t.pub.previewOnly));

    t = await freshTree();
    editJson(path.join(t.artifactRoot, String(STORY), 'ado-registry.json'), (g) => {
      const news = g.entries.filter((e: Json) => e.disposition === 'new');
      news[1].adoTestCaseId = news[0].adoTestCaseId;
    });
    assert.ok(has(inspect(t), 'FAIL', 'no duplicate creation'));
  });
});

// ------------------------------------------------------------------ execution plans, results and evidence

function addResults(t: Tree, opts: { status?: 'completed' | 'running'; evidence?: 'ok' | 'dangling' | 'missing-evidence' | 'traversal' | 'tampered'; outcome?: string } = {}): void {
  const dir = execDir(t.config, t.exec.current);
  const plan = JSON.parse(readFileSync(path.join(dir, 'execution-plan.json'), 'utf8')) as Json;
  const at = '2026-01-02T00:00:00.000Z';
  const content = 'synthetic sanitized snapshot';
  const evPath = opts.evidence === 'traversal' ? '../../../../outside.txt' : 'evidence/X001/EV-001-0001.txt';
  mkdirSync(path.join(dir, 'evidence', 'X001'), { recursive: true });
  writeFileSync(path.join(dir, 'evidence', 'X001', 'EV-001-0001.txt'), content);
  const evidenceIds = opts.evidence === 'missing-evidence' ? [] : [opts.evidence === 'dangling' ? 'EV-001-0009' : 'EV-001-0001'];
  const caseResult = {
    localCaseId: 'TC-001', title: 'Synthetic case', entryRevision: 1, testCaseRevision: 1, ado: { testCaseIds: [], testPointIds: [], configurationIds: [] }, requirementRefs: [],
    outcome: opts.outcome ?? 'Passed', reasons: [], startedAt: at, endedAt: at, durationMs: 1, steps: [],
    assertions: [{ assertionId: 'TC-001-V01', description: 'd', expected: 'e', method: 'accessible-text', status: 'verified', reportedStatus: null, actual: 'a', evidenceIds, note: '' }],
    testData: [], evidenceIds, writes: {}, amendmentIds: [], failure: null, limitations: [], errors: [], session: null,
  };
  const attempt = {
    attemptId: 'X001', retryOf: null, status: opts.status ?? 'completed', startedAt: at, endedAt: opts.status === 'running' ? null : at, startedBy: ACTOR,
    planRevision: plan.revision, planSha256: hashOf(plan), environment: 'devtest', environmentLiveValidated: true, browser: { channel: 'msedge', version: null }, playwrightMcpVersion: '0.0.86',
    selection: ['TC-001'], relationships: { storyId: STORY, generationRunId: RUN_A, executionId: t.exec.current, planRevision: plan.revision, playwrightRunId: 'pw-synthetic', playwrightArtifactDir: 'artifacts/playwright/devtest/pw-synthetic', localCaseIds: ['TC-001'], adoTestCaseIds: [], testPointIds: [], configurationIds: [] },
    auth: [], bounds: { caseBudgetUsd: 1, runBudgetUsd: 1, caseTimeoutMs: 1000, runTimeoutMs: 1000, caseToolCalls: 10 }, usage: { costUsd: 0, sessions: 1, gatewayCalls: 1, elapsedMs: 1, authWaitMs: 0 },
    current: null, cases: [caseResult], counts: countOutcomes([caseResult as { outcome: 'Passed' }]), blockers: [], error: null, note: '',
  };
  const results = { schemaVersion: '1.0', executionId: t.exec.current, storyId: STORY, generationRunId: RUN_A, attempts: [attempt] };
  const index = { schemaVersion: '1.0', executionId: t.exec.current, items: [{
    evidenceId: 'EV-001-0001', executionId: t.exec.current, attemptId: 'X001', localCaseId: 'TC-001', actionId: null, assertionIds: ['TC-001-V01'], at, type: 'snapshot',
    path: evPath, sha256: opts.evidence === 'tampered' ? sha('other') : sha(content), bytes: content.length, sanitization: 'synthetic', note: '',
  }] };
  if (opts.outcome === undefined) { ExecutionResults.parse(results); EvidenceIndex.parse(index); } // the fixtures use the real formats
  writeFileSync(path.join(dir, 'execution-results.json'), `${JSON.stringify(results, null, 2)}\n`);
  writeFileSync(path.join(dir, 'evidence-index.json'), `${JSON.stringify(index, null, 2)}\n`);
  t.executions.refreshManifest({ storyId: STORY, runId: RUN_A, executionId: t.exec.current });
}

describe('compatibility: execution results and evidence (synthetic; no live results exist)', () => {
  it('a completed attempt with evidence passes; an incomplete attempt is INFO', async () => {
    let t = await freshTree();
    addResults(t);
    let r = inspect(t);
    assert.deepEqual(fails(r), []);
    assert.equal(r.counts.attempts, 1);
    assert.equal(r.counts.evidence, 1);
    assert.ok(has(r, 'PASS', 'results integrity'));
    t = await freshTree();
    addResults(t, { status: 'running' });
    r = inspect(t);
    assert.deepEqual(fails(r), []);
    assert.ok(has(r, 'INFO', 'attempt state'));
  });

  it('dangling references, unsupported verification, traversal, tampering and unsupported outcomes are failures', async () => {
    for (const [evidence, check] of [['dangling', 'evidence references'], ['missing-evidence', 'assertion evidence'], ['traversal', 'evidence path containment'], ['tampered', 'evidence hash']] as const) {
      const t = await freshTree();
      addResults(t, { evidence });
      assert.ok(has(inspect(t), 'FAIL', check), evidence);
    }
    const t = await freshTree();
    addResults(t, { outcome: 'Skipped' });
    assert.ok(has(inspect(t), 'FAIL', 'recognized results schema'), 'outcomes are not reinterpreted: an unknown one is unsupported');
  });

  it('a corrupted plan hash and a missing write-once revision are failures; results changed after the manifest are a warning', async () => {
    let t = await freshTree();
    editJson(path.join(execDir(t.config, t.exec.current), 'execution-plan.json'), (p) => { p.notes.push('edited outside the service'); });
    assert.ok(has(inspect(t), 'FAIL', 'manifest hash', 'execution-plan.json'));

    t = await freshTree();
    const rev = path.join(execDir(t.config, t.exec.current), 'revisions');
    for (const f of readdirSync(rev)) rmSync(path.join(rev, f));
    const r = inspect(t);
    assert.ok(has(r, 'FAIL', 'listed file present', 'revisions'));
    assert.ok(has(r, 'WARNING', 'current revision snapshot'));

    t = await freshTree();
    addResults(t);
    appendFileSync(path.join(execDir(t.config, t.exec.current), 'execution-results.json'), ' ');
    const w = inspect(t);
    assert.deepEqual(fails(w), []);
    assert.ok(has(w, 'WARNING', 'manifest hash', 'execution-results.json'));
  });

  it('an accepted amendment must be in the plan; a proposed one is INFO', async () => {
    const t = await freshTree();
    const dir = execDir(t.config, t.exec.current);
    const plan = JSON.parse(readFileSync(path.join(dir, 'execution-plan.json'), 'utf8')) as Json;
    const actionId = plan.cases[0].actions[0].actionId as string;
    const rec = (id: string, state: string, decision: Json | null) => ({
      amendmentId: id, attemptId: 'X001', localCaseId: plan.cases[0].localCaseId, proposedAt: '2026-01-02T00:00:00.000Z',
      proposal: { kind: 'Update', description: 'Save the synthetic record', target: { application: 'orion', area: null, element: null }, inputAndScope: 'one synthetic record', sideEffects: ['a synthetic record changes'], persistentWrite: true, reason: 'needed by the step' },
      risk: 'High', approvalRequired: 'explicit action approval', state, decision,
    });
    const write = (records: Json[]) => writeFileSync(path.join(dir, 'amendments.json'), JSON.stringify({ schemaVersion: '1.0', executionId: t.exec.current, records }));
    write([rec('XM-0001', 'accepted', { by: ACTOR, at: '2026-01-02T00:00:00.000Z', note: null, planRevision: plan.revision, actionId }), rec('XM-0002', 'proposed', null)]);
    let r = inspect(t);
    assert.ok(has(r, 'PASS', 'amendment records'));
    assert.ok(has(r, 'INFO', 'amendment state'));
    write([rec('XM-0001', 'accepted', { by: ACTOR, at: '2026-01-02T00:00:00.000Z', note: null, planRevision: plan.revision, actionId: 'TC-001-A99' })]);
    r = inspect(t);
    assert.ok(has(r, 'FAIL', 'accepted amendment applied'));
  });
});

// ------------------------------------------------------------------ audit chains, links and root isolation

describe('compatibility: audit chains, links and root isolation', () => {
  it('detects edited, removed and unparsable audit lines without exposing payloads', async () => {
    const t = await freshTree();
    const file = path.join(wsDir(t.config), 'audit.jsonl');
    const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean);
    assert.ok(lines.length >= 3);
    const edited = JSON.parse(lines[1]) as Json;
    edited.details = { secretPayload: 'must-not-appear' };
    writeFileSync(file, `${[lines[0], JSON.stringify(edited), ...lines.slice(2)].join('\n')}\n`);
    let r = inspect(t);
    assert.ok(has(r, 'FAIL', 'hash chain intact', 'audit.jsonl'));
    assert.ok(!JSON.stringify(r).includes('must-not-appear'));
    assert.deepEqual(inspectAuditChain(file).firstBreak, { line: 2, reason: 'hash' });
    writeFileSync(file, `${[lines[0], ...lines.slice(2)].join('\n')}\n`);
    assert.deepEqual(inspectAuditChain(file).firstBreak, { line: 2, reason: 'prevHash' });
    writeFileSync(file, `${[...lines, 'not json'].join('\n')}\n`);
    r = inspect(t);
    assert.ok(has(r, 'FAIL', 'valid JSON lines'));
  });

  it('reports a junction inside the tree without following it, and keeps references inside the root', async () => {
    const t = await freshTree();
    const outside = mkdtempSync(path.join(os.tmpdir(), 'gk-outside-'));
    mkdirSync(path.join(outside, 'P20260101T000000Z-ffffff'));
    writeFileSync(path.join(outside, 'P20260101T000000Z-ffffff', 'publication-plan.json'), '{"outside": true}');
    symlinkSync(path.join(outside, 'P20260101T000000Z-ffffff'), path.join(t.artifactRoot, String(STORY), 'publications', 'P20260101T000000Z-ffffff'), 'junction');
    editJson(path.join(wsDir(t.config), 'workspace.json'), (w) => { w.reviews.push({ reviewId: 'AR1', at: '2026-01-02T00:00:00.000Z', by: ACTOR, status: 'complete', findings: 0, reviewedRevision: 1, file: '../../../../../outside.json' }); });
    const r = inspect(t);
    assert.ok(has(r, 'FAIL', 'no symbolic links', 'P20260101T000000Z-ffffff'));
    assert.ok(!r.findings.some((f) => f.publicationId === 'P20260101T000000Z-ffffff' && f.check !== 'no symbolic links'), 'the linked folder was not inspected');
    assert.equal(r.counts.publications, 4);
    assert.ok(has(r, 'FAIL', 'reference containment'));
  });
});

// ------------------------------------------------------------------ the selected Azure DevOps destination (ado-target/)

describe('compatibility: the run destination record (ado-target)', () => {
  it('recognizes a consistent record, writes nothing and tolerates runs without one', async () => {
    const t = await freshTree();
    const before = snapshot(t.artifactRoot);
    const r = inspect(t);
    assert.deepEqual(fails(r), []);
    assert.ok(has(r, 'PASS', 'destination record consistent', 'ado-target'));
    assert.ok(!r.findings.some((f) => f.runId === RUN_B && f.artifactType === 'ado-target'), 'a run without a destination is not flagged');
    assert.deepEqual(snapshot(t.artifactRoot), before);
    assert.equal(r.localWrites, 0);
  });

  it('fails a revision changed after it was written, and a broken audit chain, without repairing either', async () => {
    const t = await freshTree();
    const dir = path.join(runDir(t.config), 'ado-target');
    const rev = path.join(dir, 'revisions', 'R0001.json');
    const original = readFileSync(rev, 'utf8');
    writeFileSync(rev, `${original}\n`);
    let r = inspect(t);
    assert.ok(has(r, 'FAIL', 'revision file hash', 'ado-target'));
    assert.equal(readFileSync(rev, 'utf8'), `${original}\n`, 'nothing was repaired');
    writeFileSync(rev, original);
    appendFileSync(path.join(dir, 'audit.jsonl'), 'not json\n');
    r = inspect(t);
    assert.ok(has(r, 'FAIL', 'valid JSON lines', 'ado-target'));
  });

  it('fails a pointer for another run, a missing revision and records without a pointer', async () => {
    const t = await freshTree();
    const dir = path.join(runDir(t.config), 'ado-target');
    const pointer = path.join(dir, 'current.json');
    const original = readFileSync(pointer, 'utf8');
    editJson(pointer, (p) => { p.runId = '20260101T000000Z-bbbbbb'; });
    assert.ok(has(inspect(t), 'FAIL', 'story and run identity', 'ado-target'));
    writeFileSync(pointer, original);
    rmSync(path.join(dir, 'revisions', 'R0001.json'));
    assert.ok(has(inspect(t), 'FAIL', 'required record present', 'ado-target'));
    rmSync(pointer);
    assert.ok(has(inspect(t), 'FAIL', 'current pointer present', 'ado-target'));
  });
});

// ------------------------------------------------------------------ scope and the doctor command

describe('compatibility: scope selection and gatekeeper doctor --artifacts', () => {
  it('selects a story or one run of a story, never guesses', async () => {
    const t = await freshTree();
    const one = inspect(t, { storyId: STORY, runId: RUN_B });
    assert.equal(one.counts.runs, 1);
    assert.equal(one.counts.publications, 0, 'publications of other runs are out of scope');
    assert.equal(inspect(t, { storyId: 424242 }).findings[0].status, 'NOT_APPLICABLE');
    assert.throws(() => inspect(t, { runId: RUN_A }), InspectionScopeError);
    assert.throws(() => inspect(t, { storyId: STORY, runId: '20990101T000000Z-cccccc' }), InspectionScopeError);
    assert.throws(() => inspect(t, { storyId: STORY, runId: '../x' }), InspectionScopeError);
  });

  it('exit codes 0 / 1 / 64, standalone JSON, no persisted report and no Azure DevOps configuration needed', async () => {
    const t = await freshTree();
    const gk = async (...argv: string[]) => {
      const c = capture();
      const code = await runGatekeeper(argv, { repoRoot: t.root, env: { SM1_AUTHORIZED_REVIEWERS: ACTOR }, io: c.io });
      return { code, out: c.out.join(''), err: c.err.join('') };
    };
    const before = snapshot(t.root);
    const ok = await gk('doctor', '--artifacts', '--json');
    assert.equal(ok.code, 0, ok.err);
    const report = CompatibilityReport.parse(JSON.parse(ok.out));
    assert.equal(report.overallStatus, 'PASS');
    assert.equal((await gk('doctor', '--artifacts')).code, 0);
    assert.equal((await gk('doctor', '--artifacts', '--story', String(STORY), '--run', RUN_A, '--json')).code, 0);
    assert.equal((await gk('doctor', '--artifacts', `--story=${STORY}`, `--run=${RUN_B}`)).code, 0);
    assert.deepEqual(snapshot(t.root), before, 'nothing was written: no report, no folders, no locks');
    for (const argv of [['doctor', '--story', '1001'], ['doctor', '--artifacts', '--run', RUN_A], ['doctor', '--artifacts', '--story', 'abc'], ['doctor', '--artifacts', '--story', String(STORY), '--run', 'bad'], ['doctor', '--artifacts', '--story', String(STORY), '--run', '20990101T000000Z-cccccc'], ['doctor', '--artifacts', '--verbose'], ['doctor', '--artifacts', '--run']]) {
      assert.equal((await gk(...argv)).code, 64, argv.join(' '));
    }
    // Warnings do not fail; an integrity failure does.
    mkdirSync(path.join(wsDir(t.config), '.lock'));
    assert.equal((await gk('doctor', '--artifacts')).code, 0);
    appendFileSync(path.join(runDir(t.config), 'discovery.json'), ' ');
    const bad = await gk('doctor', '--artifacts');
    assert.equal(bad.code, 1);
    assert.match(bad.out, /FAIL:[\s\S]*manifest hash/);
    assert.match(bad.out, /Overall: FAIL\. External operations: 0\. Local writes: 0\./);
  });

  it('adds a versioned snapshot only when requested and leaves the existing JSON report shape unchanged', async () => {
    const t = await freshTree();
    const gk = async (...argv: string[]) => {
      const c = capture();
      const code = await runGatekeeper(argv, { repoRoot: t.root, env: { SM1_AUTHORIZED_REVIEWERS: ACTOR }, io: c.io });
      return { code, out: c.out.join(''), err: c.err.join('') };
    };
    const before = snapshot(t.root);
    const legacy = await gk('doctor', '--artifacts', '--json');
    assert.equal(legacy.code, 0, legacy.err);
    assert.equal(CompatibilityReport.parse(JSON.parse(legacy.out)).overallStatus, 'PASS');

    const result = await gk('doctor', '--artifacts', '--snapshot', '--json');
    assert.equal(result.code, 0, result.err);
    const combined = JSON.parse(result.out) as { compatibility: unknown; snapshot: ReturnType<typeof snapshotArtifacts> };
    assert.equal(CompatibilityReport.parse(combined.compatibility).overallStatus, 'PASS');
    assert.equal(combined.snapshot.format, 'gatekeeper-artifact-snapshot');
    assert.equal(combined.snapshot.formatVersion, 1);
    assert.equal(combined.snapshot.projectId, 'sm1');
    assert.equal(combined.snapshot.artifactRootIncluded, true);
    assert.match(combined.snapshot.aggregateSha256, /^[0-9a-f]{64}$/);

    const text = await gk('doctor', '--artifacts', '--snapshot');
    assert.equal(text.code, 0, text.err);
    assert.match(text.out, /Artifact snapshot: format 1, project sm1, artifact root included/);
    assert.deepEqual(snapshot(t.root), before, 'snapshot and compatibility inspection created no files or changed artifacts');
  });
});
