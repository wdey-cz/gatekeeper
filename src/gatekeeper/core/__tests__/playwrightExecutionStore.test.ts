// V2 Playwright workflow, Stage 1: state, storage, locking, revision checks and hash verification of one execution story. Synthetic temp folders
// only: no Azure DevOps, no Claude, no browser, no network, no Devtest.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { PlaywrightExecutionStore, renameWithRetry, type GeneratedTestFile } from '../execute/playwrightExecutionStore';
import { MAX_PLAN_BYTES, MAX_TEST_FILES, MAX_TEST_FILE_BYTES, PlaywrightState } from '../execute/playwrightExecutionSchema';
import { ExecuteError } from '../execute/store';
import { defaultProjectContext } from '../../projects/registry';

const STORY = 1001;
const RUN = '20260101T000000Z-aaaaaa';
const EXEC = 'ES20260101T000000Z-abcdef';
const IDS = { storyId: STORY, runId: RUN, executionId: EXEC };
const STORY_JSON = '{"execution_story":"synthetic story one"}\n';

function setup(opts: { story?: string | null } = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'gk-pwstore-'));
  const dir = path.join(root, String(STORY), RUN, 'execute', EXEC);
  mkdirSync(dir, { recursive: true });
  if (opts.story !== null) writeFileSync(path.join(dir, 'execution_plan.json'), opts.story ?? STORY_JSON);
  const store = new PlaywrightExecutionStore({ artifactRoot: root, project: defaultProjectContext() });
  return { root, dir, store };
}
const listing = (dir: string): string[] => readdirSync(dir).sort();
const readState = (dir: string) => JSON.parse(readFileSync(path.join(dir, 'playwright-state.json'), 'utf8')) as Record<string, unknown>;
const writeState = (dir: string, s: unknown) => writeFileSync(path.join(dir, 'playwright-state.json'), JSON.stringify(s, null, 2));
async function rejects(p: Promise<unknown>, code: string, text?: RegExp): Promise<void> {
  await assert.rejects(p, (e: unknown) => e instanceof ExecuteError && e.code === code && (!text || text.test(e.message)));
}
async function savePlan(store: PlaywrightExecutionStore, markdown = '# Plan\n\n1. TC-001 step\n') {
  const { token } = await store.begin(IDS, 'plan', store.read(IDS).revision);
  return store.completePlan(IDS, token, markdown);
}
async function generate(store: PlaywrightExecutionStore, files: GeneratedTestFile[] = [{ name: 'highlight.spec.ts', content: "import { test } from '@playwright/test';\n", caseIds: ['TC-002', 'TC-001', 'TC-001'] }]) {
  const { token } = await store.begin(IDS, 'generate', store.read(IDS).revision);
  return store.completeGeneration(IDS, token, files);
}
/** A process ID that is certainly not running: the one of a child that has already exited. */
const deadPid = (): number => { const r = spawnSync(process.execPath, ['-e', '0']); return r.pid; };

describe('Playwright execution store: state and storage', () => {
  it('reads a story without a state file as story-ready and creates nothing', () => {
    const { dir, store } = setup();
    const v = store.read(IDS);
    assert.equal(v.status, 'story-ready');
    assert.equal(v.revision, 0);
    assert.equal(v.canSavePlan, true);
    assert.equal(v.canExecute, false);
    assert.deepEqual(v.problems, []);
    assert.deepEqual(listing(dir), ['execution_plan.json']);
    assert.equal(readFileSync(path.join(dir, 'execution_plan.json'), 'utf8'), STORY_JSON);
  });

  it('refuses writes for an unknown execution story and reports a missing story file', async () => {
    const { store, root } = setup({ story: null });
    const v = store.read(IDS);
    assert.equal(v.canSavePlan, false);
    assert.ok(v.problems.some((p) => /execution_plan\.json is missing/.test(p)));
    await rejects(store.begin(IDS, 'plan', 0), 'invalid-state', /missing/);
    await rejects(store.begin({ ...IDS, executionId: 'ES20260101T000000Z-ffffff' }, 'plan', 0), 'not-found');
    assert.equal(existsSync(path.join(root, String(STORY), RUN, 'execute', 'ES20260101T000000Z-ffffff')), false);
  });

  it('saves a plan: plan.md, its hash, the story hash, revision and status; only the three expected entries exist', async () => {
    const { dir, store } = setup();
    const s = await savePlan(store, '# Plan\n');
    assert.equal(s.status, 'plan-saved');
    assert.equal(s.revision, 2);
    assert.equal(s.busy, null);
    assert.ok(s.plan && /^[0-9a-f]{64}$/.test(s.plan.sha256) && s.storySha256);
    assert.equal(store.readPlan(IDS), '# Plan\n');
    const v = store.read(IDS);
    assert.deepEqual([v.planSaved, v.testsGenerated, v.stale, v.canSavePlan, v.canExecute, v.problems], [true, false, false, true, true, []]);
    assert.deepEqual(listing(dir), ['execution_plan.json', 'plan.md', 'playwright-state.json']);
    assert.equal(readFileSync(path.join(dir, 'execution_plan.json'), 'utf8'), STORY_JSON);
    assert.equal(PlaywrightState.safeParse(readState(dir)).success, true);
  });

  it('writes no manifest, no audit file, no generation folder and no leftover temporary or lock entries through a whole workflow', async () => {
    const { dir, store } = setup();
    await savePlan(store);
    await generate(store);
    const { token } = await store.begin(IDS, 'run', store.read(IDS).revision);
    await store.completeRun(IDS, token);
    assert.deepEqual(listing(dir), ['execution_plan.json', 'plan.md', 'playwright-state.json', 'tests']);
    assert.deepEqual(listing(path.join(dir, 'tests')), ['highlight.spec.ts']);
  });

  it('refuses invalid story, run and execution IDs', () => {
    const { store } = setup();
    assert.throws(() => store.read({ ...IDS, storyId: 0 }));
    assert.throws(() => store.read({ ...IDS, runId: '../x' }));
    assert.throws(() => store.read({ ...IDS, executionId: '..' }), ExecuteError);
    assert.throws(() => store.read({ ...IDS, executionId: 'ES20260101T000000Z-abcdef/../x' }), ExecuteError);
    assert.throws(() => store.testPath(IDS, '../x.spec.ts'), ExecuteError);
    assert.throws(() => store.testPath(IDS, 'sub/x.spec.ts'), ExecuteError);
  });
});

describe('Playwright execution store: revisions, locking and transitions', () => {
  it('refuses a stale expected revision and writes nothing', async () => {
    const { dir, store } = setup();
    await rejects(store.begin(IDS, 'plan', 3), 'invalid-state', /changed since/);
    assert.deepEqual(listing(dir), ['execution_plan.json']);
    await savePlan(store);
    await rejects(store.begin(IDS, 'generate', 1), 'invalid-state', /changed since/);
  });

  it('lets exactly one of two concurrent starts win', async () => {
    const { store } = setup();
    const results = await Promise.allSettled([store.begin(IDS, 'plan', 0), store.begin(IDS, 'plan', 0)]);
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    assert.equal(results.filter((r) => r.status === 'rejected').length, 1);
    assert.equal(store.read(IDS).status, 'planning');
  });

  it('refuses a second operation while one is running, until it ends', async () => {
    const { store } = setup();
    const { token, revision } = await store.begin(IDS, 'plan', 0);
    const v = store.read(IDS);
    assert.equal(v.status, 'planning');
    assert.equal(v.busy?.operation, 'plan');
    assert.equal(v.interrupted, false);
    assert.deepEqual([v.canSavePlan, v.canExecute], [false, false]);
    await rejects(store.begin(IDS, 'plan', revision), 'invalid-state', /already running/);
    await rejects(store.begin(IDS, 'generate', revision), 'invalid-state', /already running/);
    await store.completePlan(IDS, token, '# Plan\n');
    assert.equal(store.read(IDS).busy, null);
  });

  it('records a failed operation with a sanitized message and keeps Execute disabled', async () => {
    const { store } = setup();
    const { token } = await store.begin(IDS, 'plan', 0);
    const s = await store.fail(IDS, token, 'plan', 'Analysing execution story', `boom at C:\\Users\\someone\\x.ts for a@b.example ${'k'.repeat(40)}\u0001`);
    assert.equal(s.status, 'plan-failed');
    assert.equal(s.busy, null);
    assert.ok(s.lastError);
    assert.doesNotMatch(s.lastError!.message, /Users|a@b\.example|k{32}|\u0001/);
    const v = store.read(IDS);
    assert.deepEqual([v.canSavePlan, v.canExecute], [true, false]);
    assert.equal(v.planSaved, false);
    assert.equal(existsSync(store.planPath(IDS)), false);
    // A failed attempt can be retried.
    await savePlan(store);
    assert.equal(store.read(IDS).state?.lastError, null);
  });

  it('refuses a completion with the wrong token or for another operation', async () => {
    const { store } = setup();
    const { token } = await store.begin(IDS, 'plan', 0);
    await rejects(store.completePlan(IDS, 'f'.repeat(16), '# P\n'), 'invalid-state', /no longer/);
    await rejects(store.completeRun(IDS, token), 'invalid-state', /no longer/);
    await rejects(store.completeGeneration(IDS, token, [{ name: 'a.spec.ts', content: 'x' }]), 'invalid-state', /no longer/);
    await rejects(store.fail(IDS, 'f'.repeat(16), 'plan', 's', 'm'), 'invalid-state');
    await store.completePlan(IDS, token, '# P\n');
    await rejects(store.completePlan(IDS, token, '# P2\n'), 'invalid-state', /no longer/);
  });

  it('allows only the legal operations from each status', async () => {
    const { store } = setup();
    await rejects(store.begin(IDS, 'generate', 0), 'invalid-state');
    await rejects(store.begin(IDS, 'run', 0), 'invalid-state');
    await savePlan(store);
    await rejects(store.begin(IDS, 'run', store.read(IDS).revision), 'invalid-state', /cannot start/);
    const replanned = await store.begin(IDS, 'plan', store.read(IDS).revision);
    assert.equal(replanned.revision, store.read(IDS).revision, 'a valid plan can be replaced: Save Plan starts');
    await store.fail(IDS, replanned.token, 'plan', 'Exploring', 'x');
    await generate(store);
    const rev = store.read(IDS).revision;
    const run = await store.begin(IDS, 'run', rev);
    await store.completeRun(IDS, run.token);
    assert.equal(store.read(IDS).status, 'completed');
    // A completed run can run again, and can regenerate.
    const again = await store.begin(IDS, 'run', store.read(IDS).revision);
    await store.fail(IDS, again.token, 'run', 'Executor', 'x');
    assert.equal(store.read(IDS).status, 'run-failed');
    assert.equal(store.read(IDS).canExecute, true);
  });

  it('reports an operation of a dead process as interrupted and clears it only explicitly', async () => {
    const { dir, store } = setup();
    await store.begin(IDS, 'plan', 0);
    const s = readState(dir);
    writeState(dir, { ...s, busy: { ...(s.busy as object), pid: deadPid() } });
    const v = store.read(IDS);
    assert.equal(v.interrupted, true);
    assert.deepEqual([v.canSavePlan, v.canExecute], [false, false]);
    assert.equal(store.readState(IDS)?.busy?.operation, 'plan'); // reading never clears it
    await rejects(store.begin(IDS, 'plan', v.revision), 'invalid-state', /abandoned explicitly/);
    await rejects(store.abandonInterrupted(IDS, v.revision + 5, 'x'), 'invalid-state', /changed since/);
    const after = await store.abandonInterrupted(IDS, v.revision, 'The Workspace was restarted at C:\\x\\y.');
    assert.equal(after.status, 'plan-failed');
    assert.equal(after.busy, null);
    assert.equal(after.lastError?.stage, 'interrupted');
    assert.doesNotMatch(after.lastError!.message, /C:/);
    assert.equal(store.read(IDS).canSavePlan, true);
  });

  it('refuses to abandon an operation whose process is still alive, or when none is recorded', async () => {
    const { store } = setup();
    await rejects(store.abandonInterrupted(IDS, 0, 'x'), 'invalid-state');
    await savePlan(store);
    await rejects(store.abandonInterrupted(IDS, store.read(IDS).revision, 'x'), 'invalid-state', /No operation/);
    const { revision } = await store.begin(IDS, 'generate', store.read(IDS).revision);
    await rejects(store.abandonInterrupted(IDS, revision, 'x'), 'invalid-state', /still running/);
  });
});

describe('Playwright execution store: plan.md and hash verification', () => {
  it('refuses an empty, control-character or oversized plan and keeps the operation running', async () => {
    const { dir, store } = setup();
    const { token } = await store.begin(IDS, 'plan', 0);
    await rejects(store.completePlan(IDS, token, '   \n'), 'invalid-input');
    await rejects(store.completePlan(IDS, token, 'a\u0000b'), 'invalid-input');
    await rejects(store.completePlan(IDS, token, 'x'.repeat(MAX_PLAN_BYTES + 1)), 'invalid-input');
    assert.equal(existsSync(path.join(dir, 'plan.md')), false);
    assert.equal(store.read(IDS).status, 'planning');
  });

  it('accepts an edited plan.md as the plan (the file is authoritative), reports a deleted one and never repairs either', async () => {
    const { dir, store } = setup();
    await savePlan(store, '# Plan\n');
    writeFileSync(path.join(dir, 'plan.md'), '# Plan edited\n');
    let v = store.read(IDS);
    assert.equal(v.canExecute, true);
    assert.equal(v.canSavePlan, true);
    assert.deepEqual(v.problems, []);
    assert.equal(store.readPlan(IDS), '# Plan edited\n');
    assert.equal(v.state?.plan?.sha256, createHash('sha256').update('# Plan edited\n').digest('hex'), 'the plan hash is whatever the file holds now');
    assert.equal(readFileSync(path.join(dir, 'plan.md'), 'utf8'), '# Plan edited\n');
    rmSync(path.join(dir, 'plan.md'));
    v = store.read(IDS);
    assert.ok(v.problems.some((p) => /plan\.md is missing/.test(p)));
    assert.equal(v.canExecute, false);
    assert.equal(existsSync(path.join(dir, 'plan.md')), false);
  });

  it('ignores a stray plan.md while no state exists', () => {
    const { dir, store } = setup();
    writeFileSync(path.join(dir, 'plan.md'), '# stray\n');
    // No state file: nothing is recorded, so the stray file is not reported as a problem of a state that does not exist.
    assert.equal(store.read(IDS).status, 'story-ready');
  });

  it('marks the plan stale when execution_plan.json changes, disables Execute and requires a new plan', async () => {
    const { dir, store } = setup();
    await savePlan(store, '# Plan\n');
    writeFileSync(path.join(dir, 'execution_plan.json'), '{"execution_story":"changed"}\n');
    const v = store.read(IDS);
    assert.equal(v.stale, true);
    assert.deepEqual([v.canExecute, v.canSavePlan], [false, true]);
    assert.equal(readFileSync(path.join(dir, 'plan.md'), 'utf8'), '# Plan\n'); // never regenerated automatically
    await rejects(store.begin(IDS, 'generate', v.revision), 'invalid-state', /changed after the plan/);
    await savePlan(store, '# Plan 2\n');
    const w = store.read(IDS);
    assert.deepEqual([w.stale, w.canExecute, w.canSavePlan], [false, true, true]);
    assert.equal(store.readPlan(IDS), '# Plan 2\n');
  });
});

describe('Playwright execution store: generated tests', () => {
  it('stores the tests with their hashes against the plan hash and replaces nothing else', async () => {
    const { dir, store } = setup();
    const planned = await savePlan(store);
    const s = await generate(store, [
      { name: 'b.spec.ts', content: 'test b\n', caseIds: ['TC-002'] },
      { name: 'a.spec.ts', content: 'test a\n', caseIds: ['TC-002', 'TC-001', 'TC-001'] },
    ]);
    assert.equal(s.status, 'generated');
    assert.equal(s.tests?.planSha256, planned.plan?.sha256);
    assert.deepEqual(s.tests?.files.map((f) => f.path), ['a.spec.ts', 'b.spec.ts']);
    assert.deepEqual(s.tests?.files[0]?.caseIds, ['TC-001', 'TC-002']);
    assert.deepEqual(listing(path.join(dir, 'tests')), ['a.spec.ts', 'b.spec.ts']);
    assert.equal(readFileSync(path.join(dir, 'tests', 'a.spec.ts'), 'utf8'), 'test a\n');
    const v = store.read(IDS);
    assert.deepEqual([v.testsGenerated, v.problems, v.canExecute], [true, [], true]);
  });

  it('reuses a valid generation for the same plan hash and never creates a duplicate', async () => {
    const { dir, store } = setup();
    await savePlan(store);
    await generate(store);
    const first = store.reusableTests(IDS);
    assert.ok(first && first.length === 1);
    const before = { files: listing(path.join(dir, 'tests')), revision: store.read(IDS).revision, state: readFileSync(path.join(dir, 'playwright-state.json'), 'utf8') };
    assert.deepEqual(store.reusableTests(IDS), first);
    assert.deepEqual(listing(path.join(dir, 'tests')), before.files);
    assert.equal(readFileSync(path.join(dir, 'playwright-state.json'), 'utf8'), before.state);
    assert.equal(store.read(IDS).revision, before.revision);
    assert.deepEqual(listing(dir), ['execution_plan.json', 'plan.md', 'playwright-state.json', 'tests']);
  });

  it('does not reuse tests after a new plan, a tampered file, a missing file or an unlisted file', async () => {
    const { dir, store } = setup();
    await savePlan(store);
    await generate(store, [{ name: 'a.spec.ts', content: 'a\n' }, { name: 'b.spec.ts', content: 'b\n' }]);
    assert.ok(store.reusableTests(IDS));
    writeFileSync(path.join(dir, 'tests', 'a.spec.ts'), 'tampered\n');
    assert.equal(store.reusableTests(IDS), null);
    assert.ok(store.read(IDS).problems.some((p) => /tests\/a\.spec\.ts does not match/.test(p)));
    assert.equal(store.read(IDS).canExecute, false);
    assert.equal(readFileSync(path.join(dir, 'tests', 'a.spec.ts'), 'utf8'), 'tampered\n'); // never repaired
    writeFileSync(path.join(dir, 'tests', 'a.spec.ts'), 'a\n');
    assert.ok(store.reusableTests(IDS));
    rmSync(path.join(dir, 'tests', 'b.spec.ts'));
    assert.ok(store.read(IDS).problems.some((p) => /tests\/b\.spec\.ts is missing/.test(p)));
    assert.equal(store.reusableTests(IDS), null);
    writeFileSync(path.join(dir, 'tests', 'b.spec.ts'), 'b\n');
    writeFileSync(path.join(dir, 'tests', 'extra.spec.ts'), 'x\n');
    assert.ok(store.read(IDS).problems.some((p) => /extra\.spec\.ts is not recorded/.test(p)));
    assert.equal(store.reusableTests(IDS), null);
  });

  it('drops the test record when a new plan is saved, and a later generation replaces the whole folder', async () => {
    const { dir, store } = setup();
    await savePlan(store, '# Plan 1\n');
    await generate(store, [{ name: 'old.spec.ts', content: 'old\n' }]);
    writeFileSync(path.join(dir, 'execution_plan.json'), '{"execution_story":"changed"}\n');
    await savePlan(store, '# Plan 2\n');
    assert.equal(store.read(IDS).testsGenerated, false);
    assert.equal(store.reusableTests(IDS), null);
    assert.deepEqual(store.read(IDS).problems, []);
    await generate(store, [{ name: 'new.spec.ts', content: 'new\n' }]);
    assert.deepEqual(listing(path.join(dir, 'tests')), ['new.spec.ts']);
    assert.equal(store.read(IDS).state?.tests?.planSha256, store.read(IDS).state?.plan?.sha256);
  });

  it('refuses invalid generated files without touching the existing tests or leaving a staging folder', async () => {
    const { dir, store } = setup();
    await savePlan(store);
    const { token } = await store.begin(IDS, 'generate', store.read(IDS).revision);
    const bad: Array<Array<{ name: string; content: string }>> = [
      [],
      [{ name: '../escape.spec.ts', content: 'x' }],
      [{ name: 'Upper.spec.ts', content: 'x' }],
      [{ name: 'a.ts', content: 'x' }],
      [{ name: 'a.spec.ts', content: 'x' }, { name: 'a.spec.ts', content: 'y' }],
      [{ name: 'a.spec.ts', content: '  ' }],
      [{ name: 'a.spec.ts', content: 'x\u0000' }],
      [{ name: 'a.spec.ts', content: 'x'.repeat(MAX_TEST_FILE_BYTES + 1) }],
      Array.from({ length: MAX_TEST_FILES + 1 }, (_, i) => ({ name: `t${i}.spec.ts`, content: 'x' })),
    ];
    for (const files of bad) await rejects(store.completeGeneration(IDS, token, files), 'invalid-input');
    assert.equal(existsSync(path.join(dir, 'tests')), false);
    assert.deepEqual(listing(dir).filter((n) => n.startsWith('tests')), []);
    assert.equal(store.read(IDS).status, 'generating');
    await store.fail(IDS, token, 'generate', 'Validating', 'invalid');
    assert.equal(store.read(IDS).status, 'generation-failed');
    assert.deepEqual([store.read(IDS).canExecute, store.read(IDS).canSavePlan], [true, true]);
  });

  it('refuses to store tests when the story changed during generation', async () => {
    const { dir, store } = setup();
    await savePlan(store);
    const { token } = await store.begin(IDS, 'generate', store.read(IDS).revision);
    writeFileSync(path.join(dir, 'execution_plan.json'), '{"execution_story":"changed"}\n');
    await rejects(store.completeGeneration(IDS, token, [{ name: 'a.spec.ts', content: 'x' }]), 'invalid-state', /no longer valid/);
    assert.equal(existsSync(path.join(dir, 'tests')), false);
  });

  it('keeps previously stored tests byte-identical when a later generation fails validation', async () => {
    const { dir, store } = setup();
    await savePlan(store);
    await generate(store, [{ name: 'a.spec.ts', content: 'keep\n' }]);
    const { token } = await store.begin(IDS, 'generate', store.read(IDS).revision);
    await rejects(store.completeGeneration(IDS, token, [{ name: 'bad name.spec.ts', content: 'x' }]), 'invalid-input');
    assert.equal(readFileSync(path.join(dir, 'tests', 'a.spec.ts'), 'utf8'), 'keep\n');
  });
});

describe('Playwright execution store: refusals and isolation', () => {
  it('refuses a damaged state file, a schema violation and a state of another run, execution, story or project, without repairing them', () => {
    const { dir, store } = setup();
    const file = path.join(dir, 'playwright-state.json');
    writeFileSync(file, '{not json');
    assert.throws(() => store.read(IDS), (e: unknown) => e instanceof ExecuteError && e.code === 'invalid-state');
    assert.equal(readFileSync(file, 'utf8'), '{not json');
    writeFileSync(file, '{"schemaVersion":"x"}');
    assert.throws(() => store.read(IDS), ExecuteError);
    const base = {
      schemaVersion: 'gatekeeper-playwright-state/1.0', project: 'sm1', storyId: STORY, runId: RUN, executionId: EXEC, revision: 1, status: 'plan-saved',
      updatedAt: '2026-01-01T00:00:00.000Z', storySha256: null, plan: null, tests: null, busy: null, lastError: null,
    };
    writeState(dir, base);
    assert.equal(store.read(IDS).status, 'plan-saved');
    for (const other of [{ runId: '20260102T000000Z-bbbbbb' }, { executionId: 'ES20260102T000000Z-abcdef' }, { storyId: 1002 }, { project: 'sandbox' }]) {
      writeState(dir, { ...base, ...other });
      assert.throws(() => store.read(IDS), (e: unknown) => e instanceof ExecuteError && /another project, story, run or execution/.test(e.message));
    }
    writeState(dir, { ...base, extra: 1 });
    assert.throws(() => store.read(IDS), ExecuteError);
  });

  it('flags a state that claims generated tests it does not list', () => {
    const { dir, store } = setup();
    writeState(dir, {
      schemaVersion: 'gatekeeper-playwright-state/1.0', project: 'sm1', storyId: STORY, runId: RUN, executionId: EXEC, revision: 4, status: 'generated',
      updatedAt: '2026-01-01T00:00:00.000Z', storySha256: null, plan: null, tests: null, busy: null, lastError: null,
    });
    const v = store.read(IDS);
    assert.ok(v.problems.some((p) => /lists no tests/.test(p)));
    assert.equal(v.canExecute, false);
  });

  it('keeps one execution story independent of another', async () => {
    const { root, store } = setup();
    const other = 'ES20260101T000000Z-111111';
    const otherDir = path.join(root, String(STORY), RUN, 'execute', other);
    mkdirSync(otherDir, { recursive: true });
    writeFileSync(path.join(otherDir, 'execution_plan.json'), STORY_JSON);
    await savePlan(store);
    assert.equal(store.read({ ...IDS, executionId: other }).status, 'story-ready');
    assert.deepEqual(listing(otherDir), ['execution_plan.json']);
  });
});

describe('Playwright execution store: recovery of orphaned operations', () => {
  const setPid = (dir: string, pid: number): void => { const s = readState(dir); writeState(dir, { ...s, busy: { ...(s.busy as object), pid } }); };

  it('abandons an operation of this process when no job owns it, and records why', async () => {
    const { store } = setup();
    await store.begin(IDS, 'plan', 0);
    const s = await store.abandonOrphaned(IDS, 1, 'The earlier attempt was interrupted at C:\\x\\y.', { jobActive: false });
    assert.equal(s.status, 'plan-failed');
    assert.equal(s.busy, null);
    assert.equal(s.lastError?.stage, 'interrupted');
    assert.doesNotMatch(s.lastError!.message, /C:/);
    assert.equal(s.revision, 2);
  });

  it('abandons an operation whose process no longer exists', async () => {
    const { dir, store } = setup();
    await store.begin(IDS, 'plan', 0);
    setPid(dir, deadPid());
    const s = await store.abandonOrphaned(IDS, 1, 'gone', { jobActive: false });
    assert.equal(s.status, 'plan-failed');
  });

  it('refuses while a job owns the operation, and never abandons an operation of another live process', async () => {
    const { dir, store } = setup();
    await store.begin(IDS, 'plan', 0);
    await rejects(store.abandonOrphaned(IDS, 1, 'x', { jobActive: true }), 'invalid-state', /still queued or running/);
    setPid(dir, process.ppid);
    await rejects(store.abandonOrphaned(IDS, 1, 'x', { jobActive: false }), 'invalid-state', /another running process/);
    const v = store.read(IDS);
    assert.equal(v.status, 'planning');
    assert.ok(v.busy);
    assert.equal(v.revision, 1);
  });

  it('refuses a stale revision and a state without a running operation', async () => {
    const { store } = setup();
    await rejects(store.abandonOrphaned(IDS, 0, 'x', { jobActive: false }), 'invalid-state', /changed since/);
    await savePlan(store);
    await rejects(store.abandonOrphaned(IDS, store.read(IDS).revision, 'x', { jobActive: false }), 'invalid-state', /No operation/);
    const { revision } = await store.begin(IDS, 'generate', store.read(IDS).revision);
    await rejects(store.abandonOrphaned(IDS, revision - 1, 'x', { jobActive: false }), 'invalid-state', /changed since/);
  });
});

describe('Playwright execution store: transient rename errors (Windows)', () => {
  const err = (code: string): Error => Object.assign(new Error(code), { code });
  it('retries EPERM, EACCES and EBUSY and then succeeds', () => {
    for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
      let calls = 0; const waits: number[] = [];
      renameWithRetry('a', 'b', () => { calls += 1; if (calls < 4) throw err(code); }, (ms) => waits.push(ms));
      assert.equal(calls, 4, code);
      assert.deepEqual(waits, [25, 50, 75]);
    }
  });
  it('gives up after the bounded number of attempts and rethrows the error', () => {
    let calls = 0;
    assert.throws(() => renameWithRetry('a', 'b', () => { calls += 1; throw err('EPERM'); }, () => undefined), /EPERM/);
    assert.equal(calls, 20);
  });
  it('does not retry other errors', () => {
    let calls = 0;
    assert.throws(() => renameWithRetry('a', 'b', () => { calls += 1; throw err('ENOENT'); }, () => undefined), /ENOENT/);
    assert.equal(calls, 1);
  });
});

describe('Playwright execution store: results and evidence (Stage 4)', () => {
  const sha = (b: Buffer | string): string => createHash('sha256').update(b).digest('hex');
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4, 5]);
  const resultsText = (planSha: string, evidence: Array<{ file: string; bytes: Buffer }>, extra: Record<string, unknown> = {}): string => JSON.stringify({
    schemaVersion: 'x', planSha256: planSha, endedAt: '2026-12-14T10:00:00.000Z', evidence: evidence.map((e) => ({ file: e.file, sha256: sha(e.bytes), bytes: e.bytes.length })), ...extra,
  });
  async function ready() {
    const s = setup();
    await savePlan(s.store);
    await generate(s.store);
    return { ...s, planSha: s.store.readState(IDS)!.plan!.sha256 };
  }
  const run = async (store: PlaywrightExecutionStore) => (await store.begin(IDS, 'run', store.read(IDS).revision)).token;

  it('stores the results and the evidence together, records only the hash and end time in the state, and verifies them on every read', async () => {
    const { store, dir, planSha } = await ready();
    const ev = [{ file: 'V001.png', bytes: PNG }];
    const token = await run(store);
    const text = resultsText(planSha, ev);
    const st = await store.completeRun(IDS, token, { results: text, evidence: ev.map((e) => ({ name: e.file, bytes: e.bytes })) });
    assert.equal(st.status, 'completed');
    assert.deepEqual(st.results, { sha256: sha(text), endedAt: '2026-12-14T10:00:00.000Z' });
    assert.deepEqual(listing(dir), ['execution_plan.json', 'plan.md', 'playwright-evidence', 'playwright-results.json', 'playwright-state.json', 'tests']);
    assert.deepEqual(listing(path.join(dir, 'playwright-evidence')), ['V001.png']);
    const v = store.read(IDS);
    assert.deepEqual(v.problems, []);
    assert.equal(v.results?.forCurrentPlan, true);
    assert.equal(store.readResults(IDS), text);
    assert.ok(JSON.stringify(readState(dir)).length < 1500, 'the state stays small');
  });

  it('preserves the earlier results and the generated tests when a run fails or an operation is refused', async () => {
    const { store, dir, planSha } = await ready();
    const ev = [{ file: 'V001.png', bytes: PNG }];
    let token = await run(store);
    await store.completeRun(IDS, token, { results: resultsText(planSha, ev), evidence: [{ name: 'V001.png', bytes: PNG }] });
    const before = [readFileSync(path.join(dir, 'playwright-results.json'), 'utf8'), readFileSync(path.join(dir, 'playwright-evidence', 'V001.png')).toString('hex'), readFileSync(path.join(dir, 'tests', 'highlight.spec.ts'), 'utf8')];
    token = await run(store);
    const failed = await store.fail(IDS, token, 'run', 'Running', 'boom');
    assert.equal(failed.status, 'run-failed');
    assert.ok(failed.results && failed.tests);
    token = await run(store);
    const bad = resultsText(planSha, [{ file: 'V002.png', bytes: PNG }]);
    await rejects(store.completeRun(IDS, token, { results: bad, evidence: [{ name: 'V002.png', bytes: Buffer.concat([PNG, PNG]) }] }), 'invalid-input', /does not match/);
    await rejects(store.completeRun(IDS, token, { results: resultsText('f'.repeat(64), []), evidence: [] }), 'invalid-state', /not for the saved plan/);
    await rejects(store.completeRun(IDS, token, { results: '{}', evidence: [] }), 'invalid-input', /schema/);
    await rejects(store.completeRun(IDS, token, { results: resultsText(planSha, [{ file: 'a.png', bytes: PNG }]), evidence: [] }), 'invalid-input', /different set/);
    const after = [readFileSync(path.join(dir, 'playwright-results.json'), 'utf8'), readFileSync(path.join(dir, 'playwright-evidence', 'V001.png')).toString('hex'), readFileSync(path.join(dir, 'tests', 'highlight.spec.ts'), 'utf8')];
    assert.deepEqual(after, before);
    assert.deepEqual(store.read(IDS).problems, []);
    assert.deepEqual(listing(dir).filter((n) => n.includes('partial') || n.includes('old')), []);
  });

  it('replaces the earlier evidence with the new run, and a cancelled run stores partial results and ends run-failed with "cancelled"', async () => {
    const { store, dir, planSha } = await ready();
    let token = await run(store);
    await store.completeRun(IDS, token, { results: resultsText(planSha, [{ file: 'V001.png', bytes: PNG }]), evidence: [{ name: 'V001.png', bytes: PNG }] });
    token = await run(store);
    const st = await store.completeRun(IDS, token, { results: resultsText(planSha, [{ file: 'V009.png', bytes: PNG }], { status: 'cancelled' }), evidence: [{ name: 'V009.png', bytes: PNG }], cancelled: true });
    assert.equal(st.status, 'run-failed');
    assert.equal(st.lastError?.message, 'cancelled');
    assert.deepEqual(listing(path.join(dir, 'playwright-evidence')), ['V009.png']);
    assert.deepEqual(store.read(IDS).problems, []);
  });

  it('reports a changed, missing or unlisted evidence file or a changed results file as a finding and never repairs it', async () => {
    const { store, dir, planSha } = await ready();
    const token = await run(store);
    await store.completeRun(IDS, token, { results: resultsText(planSha, [{ file: 'V001.png', bytes: PNG }]), evidence: [{ name: 'V001.png', bytes: PNG }] });
    writeFileSync(path.join(dir, 'playwright-evidence', 'V001.png'), Buffer.from([1, 2, 3]));
    assert.match(store.read(IDS).problems.join(' '), /V001.png does not match/);
    assert.equal(store.readResults(IDS), null);
    rmSync(path.join(dir, 'playwright-evidence', 'V001.png'));
    assert.match(store.read(IDS).problems.join(' '), /V001.png is missing/);
    writeFileSync(path.join(dir, 'playwright-evidence', 'stray.png'), PNG);
    assert.match(store.read(IDS).problems.join(' '), /stray.png is not listed/);
    writeFileSync(path.join(dir, 'playwright-results.json'), '{}');
    assert.match(store.read(IDS).problems.join(' '), /does not match its recorded hash/);
    assert.ok(existsSync(path.join(dir, 'playwright-evidence', 'stray.png')), 'nothing is deleted or repaired');
  });

  it('flags results files that the state does not record, and keeps old results pointing at the old plan after a new plan is saved', async () => {
    const { store, dir, planSha } = await ready();
    writeFileSync(path.join(dir, 'playwright-results.json'), '{}');
    assert.match(store.read(IDS).problems.join(' '), /records no results/);
    rmSync(path.join(dir, 'playwright-results.json'));
    const token = await run(store);
    await store.completeRun(IDS, token, { results: resultsText(planSha, []), evidence: [] });
    writeFileSync(path.join(dir, 'execution_plan.json'), '{"execution_story":"changed story"}\n');
    await savePlan(store, '# Plan 2\n');
    const v = store.read(IDS);
    assert.equal(v.results?.forCurrentPlan, false);
    assert.deepEqual(v.problems.filter((p) => p.startsWith('playwright-results') || p.startsWith('playwright-evidence')), []);
  });

  it('reads a state file written before results existed (no results field) as having none', async () => {
    const { store, dir } = await ready();
    const raw = readState(dir);
    delete raw.results;
    writeState(dir, raw);
    assert.equal(store.readState(IDS)!.results, null);
  });

  it('never reads, flags, replaces or deletes the guided-agent evidence/ folder that shares the execution folder', async () => {
    const { store, dir, planSha } = await ready();
    const guided = path.join(dir, 'evidence', '20261213T195442431Z');
    mkdirSync(guided, { recursive: true });
    writeFileSync(path.join(guided, 'EV-0001.txt'), 'guided-agent evidence');
    writeFileSync(path.join(dir, 'execution-results.json'), '{"guided":true}');
    assert.deepEqual(store.read(IDS).problems, [], 'a guided-agent evidence folder is not a problem and does not block Execute');
    assert.equal(store.read(IDS).canExecute, true);
    const ev = [{ file: 'V001.png', bytes: PNG }];
    let token = await run(store);
    await store.completeRun(IDS, token, { results: resultsText(planSha, ev), evidence: ev.map((e) => ({ name: e.file, bytes: e.bytes })) });
    token = await run(store);
    await store.completeRun(IDS, token, { results: resultsText(planSha, ev), evidence: ev.map((e) => ({ name: e.file, bytes: e.bytes })) });
    assert.equal(readFileSync(path.join(guided, 'EV-0001.txt'), 'utf8'), 'guided-agent evidence', 'a run, and its replacement of the Playwright evidence, leave the guided-agent evidence alone');
    assert.equal(readFileSync(path.join(dir, 'execution-results.json'), 'utf8'), '{"guided":true}');
    assert.deepEqual(listing(path.join(dir, 'playwright-evidence')), ['V001.png']);
    assert.deepEqual(store.read(IDS).problems, []);
  });

  it('still reports a stray Playwright evidence folder when the state records no results', async () => {
    const { store, dir } = await ready();
    mkdirSync(path.join(dir, 'playwright-evidence'), { recursive: true });
    assert.ok(store.read(IDS).problems.some((p) => p.startsWith('playwright-evidence/ exists')));
  });

  // ---------------------------------------------------------------------------------------------------------------- Stage 6.2: replacing a valid plan

  it('a new plan replaces plan.md, invalidates the generated tests and their folder, and keeps the results and evidence recorded for the earlier plan', async () => {
    const { store, dir, planSha } = await ready();
    const ev = [{ file: 'V001.png', bytes: PNG }];
    const text = resultsText(planSha, ev);
    await store.completeRun(IDS, await run(store), { results: text, evidence: ev.map((e) => ({ name: e.file, bytes: e.bytes })) });
    const guided = path.join(dir, 'evidence', '20261213T195442431Z');
    mkdirSync(guided, { recursive: true });
    writeFileSync(path.join(guided, 'EV-0001.txt'), 'guided-agent evidence');
    const resultsBefore = readFileSync(path.join(dir, 'playwright-results.json'), 'utf8');
    const evidenceBefore = readFileSync(path.join(dir, 'playwright-evidence', 'V001.png')).toString('hex');
    assert.equal(store.read(IDS).canSavePlan, true, 'a valid plan can be replaced while nothing runs');
    const st = await savePlan(store, '# New plan\n\n1. TC-001 other locators\n');
    assert.equal(st.status, 'plan-saved');
    assert.equal(st.tests, null, 'the test record is gone');
    assert.ok(!existsSync(path.join(dir, 'tests')), 'so is the folder');
    assert.deepEqual(listing(dir).filter((n) => /replaced|old|partial/.test(n)), [], 'no leftover folder');
    assert.equal(store.readPlan(IDS), '# New plan\n\n1. TC-001 other locators\n');
    const v = store.read(IDS);
    assert.deepEqual(v.problems, []);
    assert.equal(v.canExecute, true);
    assert.equal(v.results?.forCurrentPlan, false, 'the results are marked as belonging to the previous plan');
    assert.equal(store.reusableTests(IDS), null, 'the old tests are never reused for the new plan');
    assert.equal(readFileSync(path.join(dir, 'playwright-results.json'), 'utf8'), resultsBefore);
    assert.equal(readFileSync(path.join(dir, 'playwright-evidence', 'V001.png')).toString('hex'), evidenceBefore);
    assert.equal(readFileSync(path.join(guided, 'EV-0001.txt'), 'utf8'), 'guided-agent evidence');
  });

  it('a failed or cancelled new plan keeps the previous plan and its tests, and Execute stays possible', async () => {
    const { store, dir } = await ready();
    const planBefore = readFileSync(path.join(dir, 'plan.md'), 'utf8');
    const testsBefore = readFileSync(path.join(dir, 'tests', 'highlight.spec.ts'), 'utf8');
    const { token } = await store.begin(IDS, 'plan', store.read(IDS).revision);
    assert.equal(store.read(IDS).canSavePlan, false, 'not while the planning operation runs');
    const st = await store.fail(IDS, token, 'plan', 'Exploring', 'cancelled');
    assert.equal(st.status, 'generated');
    assert.equal(st.lastError?.message, 'cancelled');
    assert.equal(readFileSync(path.join(dir, 'plan.md'), 'utf8'), planBefore);
    assert.equal(readFileSync(path.join(dir, 'tests', 'highlight.spec.ts'), 'utf8'), testsBefore);
    const v = store.read(IDS);
    assert.deepEqual([v.problems, v.canExecute, v.canSavePlan, store.reusableTests(IDS) !== null], [[], true, true, true]);
  });

  it('a failed new plan returns to plan-saved when no tests were recorded, and to plan-failed when the earlier plan is not valid', async () => {
    const a = setup();
    await savePlan(a.store);
    const t1 = await a.store.begin(IDS, 'plan', a.store.read(IDS).revision);
    assert.equal((await a.store.fail(IDS, t1.token, 'plan', 's', 'm')).status, 'plan-saved');
    const b = setup();
    await savePlan(b.store);
    const t2 = await b.store.begin(IDS, 'plan', b.store.read(IDS).revision);
    writeFileSync(path.join(b.dir, 'plan.md'), '# edited\n');
    assert.equal((await b.store.fail(IDS, t2.token, 'plan', 's', 'm')).status, 'plan-saved', 'an edited plan is still the plan');
    assert.equal(readFileSync(path.join(b.dir, 'plan.md'), 'utf8'), '# edited\n', 'nothing is repaired');
    rmSync(path.join(b.dir, 'plan.md'));
    const t4 = await b.store.begin(IDS, 'plan', b.store.read(IDS).revision);
    assert.equal((await b.store.fail(IDS, t4.token, 'plan', 's', 'm')).status, 'plan-failed', 'a missing plan file is not a valid earlier plan');
    const c = setup();
    const t3 = await c.store.begin(IDS, 'plan', 0);
    assert.equal((await c.store.fail(IDS, t3.token, 'plan', 's', 'm')).status, 'plan-failed', 'a first plan that fails is still plan-failed');
  });

  it('an interrupted new plan is abandoned back to the usable earlier plan', async () => {
    const { store, dir } = await ready();
    await store.begin(IDS, 'plan', store.read(IDS).revision);
    const raw = readState(dir) as { busy: { pid: number } };
    raw.busy.pid = deadPid();
    writeState(dir, raw);
    const st = await store.abandonInterrupted(IDS, store.read(IDS).revision, 'interrupted');
    assert.equal(st.status, 'generated');
    assert.equal(store.read(IDS).canExecute, true);
  });

  it('the replacement is atomic: when the state cannot be saved, the earlier plan text and tests come back unchanged', async () => {
    const { store, dir } = await ready();
    const planBefore = readFileSync(path.join(dir, 'plan.md'), 'utf8');
    const testsBefore = readFileSync(path.join(dir, 'tests', 'highlight.spec.ts'), 'utf8');
    const stateBefore = readFileSync(path.join(dir, 'playwright-state.json'), 'utf8');
    const { token } = await store.begin(IDS, 'plan', store.read(IDS).revision);
    const busyState = readFileSync(path.join(dir, 'playwright-state.json'), 'utf8');
    const real = (store as unknown as { save: (...a: unknown[]) => unknown }).save;
    (store as unknown as { save: () => never }).save = () => { throw new Error('disk full'); };
    await assert.rejects(store.completePlan(IDS, token, '# Replacement\n'), /disk full/);
    (store as unknown as { save: unknown }).save = real;
    assert.equal(readFileSync(path.join(dir, 'plan.md'), 'utf8'), planBefore);
    assert.equal(readFileSync(path.join(dir, 'tests', 'highlight.spec.ts'), 'utf8'), testsBefore);
    assert.equal(readFileSync(path.join(dir, 'playwright-state.json'), 'utf8'), busyState, 'the state was not changed by the failed replacement');
    assert.notEqual(stateBefore, busyState);
    assert.deepEqual(listing(dir).filter((n) => /replaced|partial/.test(n)), []);
    await store.fail(IDS, token, 'plan', 'Saving', 'disk full');
    assert.deepEqual(store.read(IDS).problems, []);
  });
});

describe('Playwright execution store: reasons for cases without a test', () => {
  it('stores the stated reasons with the generated tests, reads an older state without them as none, and clears them with the tests', async () => {
    const { dir, store } = setup();
    await savePlan(store);
    const { token } = await store.begin(IDS, 'generate', store.read(IDS).revision);
    const state = await store.completeGeneration(IDS, token, [{ name: 'a.spec.ts', content: "import { test } from '@playwright/test';\n", caseIds: ['TC-001'] }], [{ caseId: 'TC-002', reason: 'Needs a save that changes data.' }]);
    assert.deepEqual(state.tests?.omitted, [{ caseId: 'TC-002', reason: 'Needs a save that changes data.' }]);
    assert.deepEqual(store.readState(IDS)?.tests?.omitted, [{ caseId: 'TC-002', reason: 'Needs a save that changes data.' }]);
    // a state written before reasons existed still reads, with no reasons
    const raw = readState(dir) as { tests: Record<string, unknown> };
    delete raw.tests.omitted;
    assert.deepEqual(PlaywrightState.parse(raw).tests?.omitted, []);
    // generating again clears the recorded tests, and their reasons with them
    await store.begin(IDS, 'generate', store.read(IDS).revision);
    assert.equal(store.readState(IDS)?.tests, null);
  });
});
