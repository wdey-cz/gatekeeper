import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { AdoApiError, AdoClient } from '../../../utils/ado/adoClient';
import { FAKE_PAT, FakeAdo } from '../../../utils/ado/__tests__/fakeAdo';
import type { AdoConnectionConfig } from '../../../utils/ado/testManagementConfig';
import { AdoTargetError, AdoTargetService, previewHash, SUITE_TREE_LIMIT, suiteTree, type AdoTargetContent } from '../publish/adoTarget';
import { RegistryStore, type RegistryEntry } from '../publish/registry';
import { readAudit, StaleRevisionError, StoreError } from '../publish/store';
import { ACTOR, newRepo, RUN_A, RUN_B, STORY, writeRun } from './fixtures/publishFakes';
import { TEST_TARGET } from './fixtures/target';

// Synthetic values only. The fake Azure DevOps serves plan 500 "Example Test Plan" with static suites 501, 502, 503 and
// 506, a dynamic suite 504 and a requirement suite 505. Nothing here reaches a real Azure DevOps.
const PLAN = 500;
const PLAN_NAME = 'Example Test Plan';
const SUITE = 503;
const OTHER_SUITE = 506;
const FIXED = new Date('2026-12-11T10:00:00.000Z');

const code = (c: string, re?: RegExp) => (e: unknown): boolean => e instanceof AdoTargetError && e.code === c && (re ? re.test(e.message) : true);

function setup(opts: { client?: boolean; config?: Record<string, unknown>; runs?: string[] } = {}) {
  const repo = newRepo();
  const config = { ...repo.config, ...opts.config } as typeof repo.config;
  for (const run of opts.runs ?? [RUN_A]) writeRun(config, run);
  const fake = new FakeAdo();
  const client = new AdoClient({ organization: TEST_TARGET.organization, project: TEST_TARGET.project, pat: FAKE_PAT }, { fetch: fake.fetch as typeof fetch, sleep: async () => {}, timeoutMs: 2000 });
  const registry = new RegistryStore(config.artifactRoot, () => FIXED, config.project);
  const authorize = (actor: string): void => { if (actor !== ACTOR) throw new Error(`"${actor}" is not an authorized reviewer.`); };
  const make = () => new AdoTargetService(config, { ...(opts.client === false ? {} : { client }), authorize, registry, now: () => FIXED });
  const svc = make();
  const dir = svc.dir(STORY, RUN_A);
  const file = (...p: string[]): string => path.join(dir, ...p);
  const select = async (o: { planId?: number; suiteId?: number; typed?: string; expectedRevision?: number; actor?: string; hash?: string; run?: string; service?: AdoTargetService } = {}) => {
    const s = o.service ?? svc;
    const run = o.run ?? RUN_A;
    const planId = o.planId ?? PLAN;
    const suiteId = o.suiteId ?? SUITE;
    const preview = await s.preview(STORY, run, { planId, suiteId });
    return s.select(STORY, run, { actor: o.actor ?? ACTOR, planId, suiteId, expectedPreviewSha256: o.hash ?? preview.previewSha256, typedPlanName: o.typed ?? preview.planName, expectedRevision: o.expectedRevision ?? (preview.current?.revision ?? 0) });
  };
  const connection: AdoConnectionConfig = { organization: TEST_TARGET.organization, project: TEST_TARGET.project, pat: FAKE_PAT, allowWrites: true };
  return { repo, config, fake, client, registry, svc, make, dir, file, select, connection };
}

const entry = (runId: string, planId: number): RegistryEntry => ({
  publicationKey: 'a'.repeat(64), marker: 'm', storyId: STORY, sourceRevision: 1, generationRunId: runId, localCaseId: 'TC-001', approvedRevision: 1, contentHash: 'h', disposition: 'new',
  adoTestCaseId: 1004, lastSyncedAdoRev: 1, lastSyncedAt: null, planId, rootSuiteId: 501, suiteId: 503, suitePath: 'p', configurationIds: [], testPointIds: [], ops: {},
  status: 'published', verification: 'verified', publicationIds: [], createdAt: FIXED.toISOString(), updatedAt: FIXED.toISOString(),
});
const markPublished = (e: ReturnType<typeof setup>, runId: string, planId = PLAN) => e.registry.upsert(STORY, 'a'.repeat(64), () => entry(runId, planId), () => {});
const tree = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir, { recursive: true }).map(String).filter((n) => !n.includes('.lock')).sort() : []);
const json = (f: string): any => JSON.parse(readFileSync(f, 'utf8'));
const rewrite = (f: string, edit: (v: any) => void): void => { const v = json(f); edit(v); writeFileSync(f, `${JSON.stringify(v, null, 2)}\n`); };

describe('Azure DevOps destination of a run: reading and preview (nothing is stored)', () => {
  it('has no selection at first, and reading creates nothing', () => {
    const e = setup();
    assert.equal(e.svc.read(STORY, RUN_A), null);
    assert.throws(() => e.svc.require(STORY, RUN_A), code('not-selected', /Select the publishing destination first/));
    assert.equal(existsSync(e.dir), false, 'the folder is created only by a selection');
    assert.deepEqual(e.svc.lockState(STORY, RUN_A), { locked: false, reason: null });
  });

  it('previews exactly what Azure DevOps reports, read-only, and stores nothing', async () => {
    const e = setup();
    e.fake.plan.name = 'Whatever Azure DevOps Says';
    const p = await e.svc.preview(STORY, RUN_A, { planId: PLAN, suiteId: SUITE });
    assert.equal(p.organization, 'ExampleOrg');
    assert.equal(p.project, 'ExampleProject');
    assert.equal(p.planName, 'Whatever Azure DevOps Says');
    assert.deepEqual(p.suite, { id: SUITE, name: 'Research Mode', path: 'Example Test Plan > Orion > Research Mode', isRoot: false });
    assert.match(p.previewSha256, /^[0-9a-f]{64}$/);
    assert.equal(p.current, null);
    assert.equal(p.unchanged, false);
    assert.equal(p.locked, false);
    assert.equal(existsSync(e.dir), false, 'a preview records nothing');
    assert.ok(e.fake.requests.length > 0 && e.fake.requests.every((q) => q.method === 'GET'), 'only reads');
  });

  it('refuses a dynamic suite, a suite of another plan, an unknown plan and invalid IDs, with nothing stored', async () => {
    const e = setup();
    await assert.rejects(e.svc.preview(STORY, RUN_A, { planId: PLAN, suiteId: 504 }), /only a static suite/);
    await assert.rejects(e.svc.preview(STORY, RUN_A, { planId: PLAN, suiteId: 999 }), /does not belong to plan/);
    await assert.rejects(e.svc.preview(STORY, RUN_A, { planId: 777, suiteId: SUITE }), /was not found in ExampleOrg\/ExampleProject/);
    for (const [planId, suiteId] of [[0, SUITE], [PLAN, 0], [-1, SUITE], [PLAN, 1.5]] as const) {
      await assert.rejects(e.svc.preview(STORY, RUN_A, { planId, suiteId }), code('invalid-input'));
    }
    assert.equal(existsSync(e.dir), false);
  });

  it('needs an existing run, valid identifiers and Azure DevOps access', async () => {
    const e = setup();
    await assert.rejects(e.svc.preview(STORY, RUN_B, { planId: PLAN, suiteId: SUITE }), code('not-found'));
    assert.throws(() => e.svc.read(STORY, 'not-a-run'), StoreError);
    assert.throws(() => e.svc.read(0, RUN_A), StoreError);
    const noClient = setup({ client: false });
    await assert.rejects(noClient.svc.preview(STORY, RUN_A, { planId: PLAN, suiteId: SUITE }), code('unavailable'));
    assert.equal(noClient.svc.read(STORY, RUN_A), null, 'reading needs no Azure DevOps access');
  });
});

describe('Azure DevOps destination of a run: selecting', () => {
  it('records the confirmed plan and suite as a write-once revision with a pointer and an audit entry', async () => {
    const e = setup();
    const { selection, changed } = await e.select();
    assert.equal(changed, true);
    assert.equal(selection.revision, 1);
    assert.deepEqual(selection.content, { organization: 'ExampleOrg', project: 'ExampleProject', planId: PLAN, planName: PLAN_NAME, suiteId: SUITE, suiteName: 'Research Mode', suiteType: 'static', suitePath: 'Example Test Plan > Orion > Research Mode', rootSuiteId: 501 });
    assert.equal(selection.selectedBy, ACTOR);
    assert.equal(selection.verifiedAt, FIXED.toISOString());
    assert.deepEqual(tree(e.dir), ['audit.jsonl', 'current.json', 'revisions', 'revisions\\R0001.json'].map((x) => x.replace('\\', path.sep)));
    const audit = readAudit(e.file('audit.jsonl'));
    assert.equal(audit.chainValid, true);
    assert.equal(audit.entries.length, 1);
    assert.equal(audit.entries[0].action, 'ado-target.select');
    assert.equal(audit.entries[0].details.planId, PLAN);
    assert.ok(!JSON.stringify(audit.entries[0]).includes(PLAN_NAME), 'the audit names IDs, not text');
    const pointer = json(e.file('current.json'));
    assert.equal(pointer.revision, 1);
    assert.equal(pointer.project, 'sm1');
    assert.equal(json(e.file('revisions', 'R0001.json')).project, 'sm1');
    assert.ok(e.fake.requests.every((q) => q.method === 'GET'), 'no write to Azure DevOps');
  });

  it('is bound to the run and survives a restart (a new service reads the same verified selection)', async () => {
    const e = setup({ runs: [RUN_A, RUN_B] });
    const { selection } = await e.select();
    const restarted = e.make();
    assert.deepEqual(restarted.read(STORY, RUN_A), selection);
    assert.equal(restarted.read(STORY, RUN_B), null, 'another run of the same story has its own (no) selection');
  });

  it('binds the connection to the selected plan only through the verified selection', async () => {
    const e = setup();
    assert.throws(() => e.svc.bind(STORY, RUN_A, e.connection), code('not-selected'));
    await e.select();
    const bound = e.svc.bind(STORY, RUN_A, e.connection);
    assert.deepEqual(bound, { organization: 'ExampleOrg', project: 'ExampleProject', pat: FAKE_PAT, allowWrites: true, planId: PLAN, expectedPlanName: PLAN_NAME });
    assert.throws(() => e.svc.bind(STORY, RUN_A, { ...e.connection, project: 'OtherProject' }), code('invalid-state', /not in the connection's/));
    assert.throws(() => e.svc.bind(STORY, RUN_A, { ...e.connection, organization: 'OtherOrg' }), code('invalid-state'));
  });

  it('requires the exact plan name that Azure DevOps reports, and records nothing otherwise', async () => {
    const e = setup();
    for (const typed of ['', 'example test plan', 'Example Test Plan 2', 'Example  Test Plan', 'Plan']) {
      await assert.rejects(e.select({ typed }), code('confirmation'), typed);
    }
    assert.equal(existsSync(e.dir), false);
    assert.equal((await e.select({ typed: `  ${PLAN_NAME}  ` })).changed, true, 'surrounding spaces are not part of the name');
  });

  it('refuses when the plan or suite changed since the preview, and records nothing', async () => {
    const e = setup();
    const preview = await e.svc.preview(STORY, RUN_A, { planId: PLAN, suiteId: SUITE });
    e.fake.suites.find((s) => s.id === SUITE)!.name = 'Renamed Suite';
    await assert.rejects(e.svc.select(STORY, RUN_A, { actor: ACTOR, planId: PLAN, suiteId: SUITE, expectedPreviewSha256: preview.previewSha256, typedPlanName: PLAN_NAME, expectedRevision: 0 }), code('changed'));
    assert.equal(existsSync(e.dir), false);
    await assert.rejects(e.select({ hash: 'f'.repeat(64) }), code('changed'));
    await assert.rejects(e.select({ hash: 'nothex' }), code('invalid-input'));
  });

  it('lists the plan\'s suites in hierarchy order for display, marks which can be parents, and leaves the preview hash to the destination alone', async () => {
    const e = setup();
    const p = await e.svc.preview(STORY, RUN_A, { planId: PLAN, suiteId: SUITE });
    assert.deepEqual(p.tree.suites.map((s) => s.id).sort((a, b) => a - b), e.fake.suites.map((s) => s.id).sort((a, b) => a - b), 'every suite of the plan is listed once');
    assert.equal(p.tree.total, e.fake.suites.length);
    assert.equal(p.tree.truncated, false);
    const byId = new Map(p.tree.suites.map((s) => [s.id, s]));
    assert.equal(byId.get(501)!.depth, 0);
    assert.equal(byId.get(SUITE)!.depth, 2, 'Research Mode is two levels below the root');
    assert.equal(byId.get(SUITE)!.canBeParent, true);
    assert.equal(byId.get(504)!.canBeParent, false, 'a query-based suite cannot hold a new suite');
    assert.equal(byId.get(505)!.canBeParent, false, 'a requirement-based suite cannot hold a new suite');
    // The tree is display only: the hash binds the destination and nothing else.
    assert.equal(p.previewSha256, previewHash((await e.svc.select(STORY, RUN_A, { actor: ACTOR, planId: PLAN, suiteId: SUITE, expectedPreviewSha256: p.previewSha256, typedPlanName: PLAN_NAME, expectedRevision: 0 })).selection.content));
  });

  it('shortens a very long suite list and says so', () => {
    const many = Array.from({ length: SUITE_TREE_LIMIT + 7 }, (_, i) => ({ id: i + 1, name: `S${i}`, parentId: i === 0 ? null : 1, suiteType: 'staticTestSuite', depth: i === 0 ? 0 : 1 }));
    const tree = suiteTree(many);
    assert.equal(tree.suites.length, SUITE_TREE_LIMIT);
    assert.equal(tree.total, SUITE_TREE_LIMIT + 7);
    assert.equal(tree.truncated, true);
    assert.equal(suiteTree(many.slice(0, 3)).truncated, false);
  });

  it('says which project the lookup used when a plan is not there, and when access is refused', async () => {
    const e = setup();
    await assert.rejects(e.svc.preview(STORY, RUN_A, { planId: 777, suiteId: SUITE }), /was not found in ExampleOrg\/ExampleProject\. Plans and suites are looked up only in the chosen project \(ExampleProject\); check the project and the IDs\./);
    await assert.rejects(e.svc.preview(STORY, RUN_A, { planId: PLAN, suiteId: 999 }), /does not belong to plan/, 'a suite error keeps its own message');
    const refusing = { getPlan: async () => { throw new AdoApiError('auth', 'HTTP 403', { method: 'GET', path: 'testplan/plans/1', status: 403, serverMessage: null, typeKey: null, activityId: null, attempts: 1, ambiguous: false }); } } as unknown as AdoClient;
    const svc = new AdoTargetService(e.config, { client: refusing, authorize: () => {}, registry: e.registry });
    await assert.rejects(svc.preview(STORY, RUN_A, { planId: PLAN, suiteId: SUITE }), code('unavailable', /refused access to project "ExampleProject".*can read test plans in that project/));
    assert.equal(existsSync(e.dir), false, 'a lookup stores nothing');
  });

  it('is a strict reviewer action', async () => {
    const e = setup();
    await assert.rejects(e.select({ actor: 'someone.else' }), /not an authorized reviewer/);
    assert.equal(existsSync(e.dir), false);
    const noRule = new AdoTargetService(e.config, { client: e.client });
    await assert.rejects(noRule.select(STORY, RUN_A, { actor: ACTOR, planId: PLAN, suiteId: SUITE, expectedPreviewSha256: 'a'.repeat(64), typedPlanName: PLAN_NAME, expectedRevision: 0 }), code('invalid-state', /No reviewer rule/));
  });

  it('needs the expected revision, and selecting what is already selected records nothing', async () => {
    const e = setup();
    await assert.rejects(e.select({ expectedRevision: 1 }), (x: unknown) => x instanceof StaleRevisionError && x.actual === 0);
    await e.select();
    await assert.rejects(e.select({ expectedRevision: 0 }), StaleRevisionError);
    const again = await e.select();
    assert.equal(again.changed, false);
    assert.equal(again.selection.revision, 1);
    assert.equal(readAudit(e.file('audit.jsonl')).entries.length, 1, 'nothing recorded for an unchanged selection');
    assert.equal((await e.svc.preview(STORY, RUN_A, { planId: PLAN, suiteId: SUITE })).unchanged, true);
  });

  it('keeps every earlier revision unchanged when the destination changes before anything is published', async () => {
    const e = setup();
    await e.select();
    const first = readFileSync(e.file('revisions', 'R0001.json'), 'utf8');
    const { selection, changed } = await e.select({ suiteId: OTHER_SUITE });
    assert.equal(changed, true);
    assert.equal(selection.revision, 2);
    assert.equal(selection.content.suiteId, OTHER_SUITE);
    assert.equal(readFileSync(e.file('revisions', 'R0001.json'), 'utf8'), first, 'revision 1 is write-once');
    const r2 = json(e.file('revisions', 'R0002.json'));
    assert.equal(r2.supersedes.revision, 1);
    const audit = readAudit(e.file('audit.jsonl'));
    assert.equal(audit.chainValid, true);
    assert.deepEqual(audit.entries.map((x) => x.action), ['ado-target.select', 'ado-target.change']);
    assert.equal(e.svc.read(STORY, RUN_A)!.revision, 2);
  });
});

describe('Azure DevOps destination of a run: locked once Azure DevOps was written', () => {
  it('refuses a different destination after a registry entry of the run exists, but accepts the same one', async () => {
    const e = setup();
    await e.select();
    await markPublished(e, RUN_A);
    assert.equal(e.svc.lockState(STORY, RUN_A).locked, true);
    await assert.rejects(e.select({ suiteId: OTHER_SUITE }), code('locked', /needs a new run/));
    assert.equal(e.svc.read(STORY, RUN_A)!.revision, 1, 'nothing changed');
    assert.equal((await e.select()).changed, false, 'the same destination is still fine');
    const p = await e.svc.preview(STORY, RUN_A, { planId: PLAN, suiteId: OTHER_SUITE });
    assert.equal(p.locked, true);
    assert.match(p.lockedReason!, /registry entries/);
  });

  it('does not lock another run of the same story', async () => {
    const e = setup({ runs: [RUN_A, RUN_B] });
    await e.select();
    await markPublished(e, RUN_B);
    assert.equal(e.svc.lockState(STORY, RUN_A).locked, false);
    assert.equal((await e.select({ suiteId: OTHER_SUITE })).selection.revision, 2);
  });

  const writePublication = (e: ReturnType<typeof setup>, publicationId: string, plan: unknown, results = true): void => {
    const dir = path.join(e.config.artifactRoot, String(STORY), 'publications', publicationId);
    mkdirSync(dir, { recursive: true });
    if (plan !== undefined) writeFileSync(path.join(dir, 'publication-plan.json'), JSON.stringify(plan));
    if (results) writeFileSync(path.join(dir, 'publication-results.json'), '{}');
  };

  it('locks when a publication of the run has a results record, and when one cannot be attributed to a run', async () => {
    const e = setup({ runs: [RUN_A, RUN_B] });
    await e.select();
    writePublication(e, 'P20260102T000000Z-bbbbbb', { generationRunId: RUN_B });
    assert.equal(e.svc.lockState(STORY, RUN_A).locked, false, 'a publication of another run is irrelevant');
    writePublication(e, 'P20260103T000000Z-cccccc', { generationRunId: RUN_A }, false);
    assert.equal(e.svc.lockState(STORY, RUN_A).locked, false, 'a preview without results wrote nothing');
    writePublication(e, 'P20260104T000000Z-dddddd', { generationRunId: RUN_A });
    assert.match(e.svc.lockState(STORY, RUN_A).reason!, /results record for this run/);
    await assert.rejects(e.select({ suiteId: OTHER_SUITE }), code('locked'));
    const f = setup();
    await f.select();
    writePublication(f, 'P20260105T000000Z-eeeeee', undefined);
    assert.match(f.svc.lockState(STORY, RUN_A).reason!, /cannot be attributed to a run/);
  });

  it('lets a historical run that was published without a selection select only the plan its entries record', async () => {
    const e = setup();
    await markPublished(e, RUN_A, PLAN);
    assert.equal(e.svc.read(STORY, RUN_A), null);
    assert.equal((await e.select()).selection.content.planId, PLAN, 'the recorded plan');
    const other = setup();
    await markPublished(other, RUN_A, 777);
    await assert.rejects(other.select(), code('locked', /no recorded plan matches plan 500/));
    assert.equal(other.svc.read(STORY, RUN_A), null);
    assert.deepEqual(tree(other.dir), [], 'nothing was recorded');
  });
});

describe('Azure DevOps destination of a run: tampering is detected, never repaired', () => {
  const damaged = /damaged|belongs to project/;
  const unchangedAfter = (e: ReturnType<typeof setup>, act: () => void): void => {
    const before = tree(e.dir).map((n) => { const f = path.join(e.dir, n); return existsSync(f) && !readdirSyncSafe(f) ? `${n}:${readFileSync(f, 'utf8')}` : n; });
    act();
    const after = tree(e.dir).map((n) => { const f = path.join(e.dir, n); return existsSync(f) && !readdirSyncSafe(f) ? `${n}:${readFileSync(f, 'utf8')}` : n; });
    assert.deepEqual(after, before, 'a damaged record is not touched');
  };
  const readdirSyncSafe = (f: string): boolean => { try { readdirSync(f); return true; } catch { return false; } };
  const refused = (e: ReturnType<typeof setup>): void => {
    unchangedAfter(e, () => {
      assert.throws(() => e.svc.read(STORY, RUN_A), code('invalid-state', damaged));
      assert.throws(() => e.svc.require(STORY, RUN_A), damaged);
      assert.throws(() => e.svc.bind(STORY, RUN_A, e.connection), damaged);
    });
  };

  it('an edited revision file no longer matches its pointer', async () => {
    const e = setup();
    await e.select();
    rewrite(e.file('revisions', 'R0001.json'), (v) => { v.content.planId = 501; });
    refused(e);
  });

  it('an edited revision that keeps its own hash consistent still no longer matches the pointer', async () => {
    const e = setup();
    await e.select();
    rewrite(e.file('revisions', 'R0001.json'), (v) => { v.selectedBy = 'someone.else'; });
    refused(e);
  });

  it('a pointer moved back to an earlier revision disagrees with the audit', async () => {
    const e = setup();
    await e.select();
    const r1 = json(e.file('current.json'));
    await e.select({ suiteId: OTHER_SUITE });
    writeFileSync(e.file('current.json'), `${JSON.stringify(r1, null, 2)}\n`);
    refused(e);
  });

  it('a removed, rewritten or missing audit is detected', async () => {
    const e = setup();
    await e.select();
    await e.select({ suiteId: OTHER_SUITE });
    const lines = readFileSync(e.file('audit.jsonl'), 'utf8').split('\n').filter(Boolean);
    writeFileSync(e.file('audit.jsonl'), `${lines[1]}\n`);
    refused(e);
    writeFileSync(e.file('audit.jsonl'), `${lines[0]}\n`);
    refused(e);
    writeFileSync(e.file('audit.jsonl'), `${lines.join('\n')}\n`);
    assert.equal(e.svc.read(STORY, RUN_A)!.revision, 2, 'restoring the exact audit makes the record valid again');
    writeFileSync(e.file('audit.jsonl'), `${lines[0]}\n${lines[1].replace('"ado-target.change"', '"ado-target.select"')}\n`);
    refused(e);
  });

  it('a deleted audit file or a deleted earlier revision is detected', async () => {
    const e = setup();
    await e.select();
    await e.select({ suiteId: OTHER_SUITE });
    const audit = readFileSync(e.file('audit.jsonl'), 'utf8');
    const first = readFileSync(e.file('revisions', 'R0001.json'), 'utf8');
    writeFileSync(e.file('audit.jsonl'), '');
    refused(e);
    writeFileSync(e.file('audit.jsonl'), audit);
    const fs = await import('node:fs');
    fs.rmSync(e.file('revisions', 'R0001.json'));
    refused(e);
    writeFileSync(e.file('revisions', 'R0001.json'), first);
    assert.equal(e.svc.read(STORY, RUN_A)!.revision, 2);
  });

  it('a pointer for another story, run or project, an unreadable pointer or records without a pointer are detected', async () => {
    const e = setup();
    await e.select();
    const original = readFileSync(e.file('current.json'), 'utf8');
    for (const edit of [(v: any) => { v.storyId = 1002; }, (v: any) => { v.runId = RUN_B; }, (v: any) => { v.project = 'other-project'; }, (v: any) => { v.revision = 2; }, (v: any) => { v.extra = 1; }]) {
      writeFileSync(e.file('current.json'), original);
      rewrite(e.file('current.json'), edit);
      refused(e);
    }
    writeFileSync(e.file('current.json'), '{ not json');
    refused(e);
    const fs = await import('node:fs');
    fs.rmSync(e.file('current.json'));
    refused(e);
    writeFileSync(e.file('current.json'), original);
    assert.equal(e.svc.read(STORY, RUN_A)!.revision, 1);
  });

  it('a damaged record blocks a new selection instead of being replaced', async () => {
    const e = setup();
    await e.select();
    rewrite(e.file('revisions', 'R0001.json'), (v) => { v.content.suiteId = 999; });
    await assert.rejects(e.svc.preview(STORY, RUN_A, { planId: PLAN, suiteId: SUITE }), damaged);
    await assert.rejects(e.svc.select(STORY, RUN_A, { actor: ACTOR, planId: PLAN, suiteId: OTHER_SUITE, expectedPreviewSha256: 'a'.repeat(64), typedPlanName: PLAN_NAME, expectedRevision: 1 }), damaged);
    assert.equal(json(e.file('revisions', 'R0001.json')).content.suiteId, 999, 'not repaired');
  });

  it('a leftover revision from an interrupted write is never overwritten', async () => {
    const e = setup();
    await e.select();
    writeFileSync(e.file('revisions', 'R0002.json'), '{"orphan":true}\n');
    await assert.rejects(e.select({ suiteId: OTHER_SUITE }), code('invalid-state', /already exists but is not current/));
    assert.equal(readFileSync(e.file('revisions', 'R0002.json'), 'utf8'), '{"orphan":true}\n');
    assert.equal(e.svc.read(STORY, RUN_A)!.revision, 1, 'the current selection is still valid');
  });
});

describe('Azure DevOps destination of a run: project binding and live re-verification', () => {
  it('refuses a run recorded for another project when several projects are configured', async () => {
    const e = setup();
    await e.select();
    const manifest = path.join(e.config.artifactRoot, String(STORY), RUN_A, 'run.json');
    rewrite(manifest, (m) => { m.adoProject = 'OtherProject'; });
    const multi = new AdoTargetService({ ...e.config, multiProject: true }, { client: e.client, authorize: () => {}, registry: e.registry });
    assert.throws(() => multi.read(STORY, RUN_A), code('invalid-state', /was created for project "OtherProject"/));
    assert.equal(e.svc.read(STORY, RUN_A)!.revision, 1, 'the single-project keys are unchanged');
    rewrite(manifest, (m) => { m.adoProject = 'exampleproject'; });
    assert.equal(multi.read(STORY, RUN_A)!.revision, 1, 'project names compare case-insensitively');
  });

  it('a destination project other than the run\'s is loaded only for the publishing configuration, and its selection stays bound to its own project', async () => {
    const e = setup();
    await e.select();
    rewrite(path.join(e.config.artifactRoot, String(STORY), RUN_A, 'run.json'), (m) => { m.adoProject = 'SourceProject'; });
    const multi = { ...e.config, multiProject: true };
    const reader = (config: typeof multi) => new AdoTargetService(config, { client: e.client, authorize: () => {}, registry: e.registry });
    assert.throws(() => reader(multi).read(STORY, RUN_A), code('invalid-state', /was created for project "SourceProject"/));
    const destination = reader({ ...multi, publicationDestination: true });
    assert.equal(destination.read(STORY, RUN_A)!.revision, 1);
    // The Gatekeeper project of the record is still checked, and the selection still binds to its own connection only.
    assert.equal(destination.bind(STORY, RUN_A, e.connection).project, e.connection.project);
    assert.throws(() => destination.bind(STORY, RUN_A, { ...e.connection, project: 'SourceProject' }), code('invalid-state', /not in the connection's/));
    rewrite(path.join(e.config.artifactRoot, String(STORY), RUN_A, 'run.json'), (m) => { m.gatekeeperProject = 'other-project'; });
    assert.throws(() => destination.read(STORY, RUN_A), /project/i);
  });

  it('refuses a run record of another Gatekeeper project', async () => {
    const e = setup();
    await e.select();
    rewrite(path.join(e.config.artifactRoot, String(STORY), RUN_A, 'run.json'), (m) => { m.gatekeeperProject = 'other-project'; });
    assert.throws(() => e.svc.read(STORY, RUN_A), /project/i);
  });

  it('re-checks the live plan and suite before a write, read-only', async () => {
    const e = setup();
    await e.select();
    assert.equal((await e.svc.verifyLive(STORY, RUN_A)).revision, 1);
    e.fake.plan.name = 'Renamed Plan';
    await assert.rejects(e.svc.verifyLive(STORY, RUN_A), code('drift', /the plan name changed/));
    e.fake.plan.name = PLAN_NAME;
    e.fake.suites.find((s) => s.id === 502)!.name = 'Moved';
    await assert.rejects(e.svc.verifyLive(STORY, RUN_A), code('drift', /the suite path changed/));
    e.fake.suites.find((s) => s.id === 502)!.name = 'Orion';
    e.fake.suites.splice(e.fake.suites.findIndex((s) => s.id === SUITE), 1);
    await assert.rejects(e.svc.verifyLive(STORY, RUN_A), /does not belong to plan/);
    assert.ok(e.fake.requests.every((q) => q.method === 'GET'));
    assert.equal(e.svc.read(STORY, RUN_A)!.revision, 1, 'verification never changes the record');
  });

  it('hashes what is shown, not when it was read', () => {
    const c: AdoTargetContent = { organization: 'O', project: 'P', planId: 1, planName: 'N', suiteId: 2, suiteName: 'S', suitePath: 'N > S', suiteType: 'static', rootSuiteId: 3 };
    assert.equal(previewHash(c), previewHash({ ...c }));
    assert.notEqual(previewHash(c), previewHash({ ...c, planName: 'N2' }));
    assert.notEqual(previewHash(c), previewHash({ ...c, suitePath: 'N > S2' }));
    assert.notEqual(previewHash(c), previewHash({ ...c, planId: 2 }));
  });
});
