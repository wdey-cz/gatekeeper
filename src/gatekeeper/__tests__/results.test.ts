// Milestone R.1: gatekeeper results. Synthetic execution artifacts in a temporary repository, validated
// by the real result schemas. Nothing is executed, approved or published.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { loadConfig, type Sm1Config } from '../core/config';
import { Attempt, ExecutionResults, EvidenceIndex } from '../core/execution/results';
import { runGatekeeper } from '../cli';
import { formatDuration, parseResultsArgs, runResultsCli } from '../results';
import { TEST_TARGET_ENV } from '../core/__tests__/fixtures/target';
import { writeRun } from '../core/__tests__/fixtures/publishFakes';

const STORY = 1001;
const RUN_A = '20260101T000000Z-aaaaaa';
const RUN_B = '20260102T000000Z-bbbbbb';
const EXEC_1 = 'E20260103T000000Z-111111';
const EXEC_2 = 'E20260104T000000Z-222222';

function attempt(id: string, over: Partial<Attempt> = {}): Attempt {
  return Attempt.parse({
    attemptId: id, retryOf: null, status: 'completed', startedAt: '2026-01-03T10:00:00.000Z', endedAt: '2026-01-03T10:02:05.000Z', startedBy: 'Synthetic Reviewer',
    planRevision: 3, planSha256: 'a'.repeat(64), environment: 'devtest', environmentLiveValidated: true, browser: { channel: 'msedge', version: '140.0.1.2' },
    playwrightMcpVersion: '0.0.86', selection: ['TC-001', 'TC-002', 'TC-003'],
    relationships: { storyId: STORY, generationRunId: RUN_A, executionId: EXEC_1, planRevision: 3, playwrightRunId: 'pw-1', playwrightArtifactDir: 'artifacts/playwright/devtest/pw-1', localCaseIds: ['TC-001', 'TC-002', 'TC-003'], adoTestCaseIds: [], testPointIds: [], configurationIds: [] },
    auth: [], bounds: { caseBudgetUsd: 1, runBudgetUsd: 5, caseTimeoutMs: 60000, runTimeoutMs: 600000, caseToolCalls: 40 },
    usage: { costUsd: 0.5, sessions: 3, gatewayCalls: 12, elapsedMs: 125000, authWaitMs: 0 }, current: null, cases: [],
    counts: { Passed: 1, Failed: 1, Blocked: 1, NotAutomatable: 0, NotExecuted: 0 }, blockers: [], error: null, note: '',
    ...over,
  });
}

interface Repo { root: string; config: Sm1Config }

function repo(): Repo {
  const root = mkdtempSync(path.join(os.tmpdir(), 'gk-results-'));
  return { root, config: loadConfig({ ...TEST_TARGET_ENV }, root) };
}

function execution(r: Repo, runId: string, executionId: string, opts: { attempts?: Attempt[]; evidence?: number; resultsRaw?: unknown; plan?: boolean } = {}): string {
  // The run itself is a stored pipeline run (run.json and stage outputs); the execution folder lives beside them.
  if (!existsSync(path.join(r.config.artifactRoot, String(STORY), runId, 'run.json'))) writeRun(r.config, runId);
  const dir = path.join(r.config.artifactRoot, String(STORY), runId, 'executions', executionId);
  mkdirSync(dir, { recursive: true });
  if (opts.plan !== false) writeFileSync(path.join(dir, 'execution-plan.json'), JSON.stringify({ createdAt: '2026-01-03T09:00:00.000Z', createdBy: 'Synthetic Reviewer', revision: 3, environment: 'devtest', cases: [{}, {}, {}] }));
  if (opts.resultsRaw !== undefined) writeFileSync(path.join(dir, 'execution-results.json'), typeof opts.resultsRaw === 'string' ? opts.resultsRaw : JSON.stringify(opts.resultsRaw));
  else if (opts.attempts) writeFileSync(path.join(dir, 'execution-results.json'), JSON.stringify(ExecutionResults.parse({ schemaVersion: '1.0', executionId, storyId: STORY, generationRunId: runId, attempts: opts.attempts })));
  if (opts.evidence) {
    writeFileSync(path.join(dir, 'evidence-index.json'), JSON.stringify(EvidenceIndex.parse({
      schemaVersion: '1.0', executionId,
      items: Array.from({ length: opts.evidence }, (_, i) => ({ evidenceId: `EV-001-${String(i + 1).padStart(4, '0')}`, executionId, attemptId: 'X001', localCaseId: 'TC-001', actionId: null, assertionIds: [], at: '2026-01-03T10:01:00.000Z', type: 'snapshot', path: `evidence/${i}.txt`, sha256: 'b'.repeat(64), bytes: 10, sanitization: 'synthetic', note: '' })),
    })));
  }
  writeFileSync(path.join(dir, 'execution-summary.md'), '# synthetic');
  return dir;
}

const run = async (r: Repo, argv: string[]) => {
  let out = '';
  let err = '';
  const code = await runResultsCli(argv, { repoRoot: r.root, config: r.config, io: { out: (t) => { out += t; }, err: (t) => { err += t; } } });
  return { code, out, err };
};

function snapshot(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => { for (const e of readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) { out.push(`${path.relative(dir, p)}/`); walk(p); } else out.push(`${path.relative(dir, p)}|${statSync(p).size}|${statSync(p).mtimeMs}`); } };
  walk(dir);
  return out.sort();
}

describe('gatekeeper results: arguments', () => {
  it('validates IDs and requires one story', () => {
    assert.throws(() => parseResultsArgs([]), /exactly one story/);
    assert.throws(() => parseResultsArgs(['1', '2']), /exactly one story/);
    assert.throws(() => parseResultsArgs(['1', '--run', 'bad']), /Invalid run ID/);
    assert.throws(() => parseResultsArgs(['1', '--execution', 'bad']), /Invalid execution ID/);
    assert.throws(() => parseResultsArgs(['1', '--execution', EXEC_1, '--attempt', 'A1']), /Invalid attempt ID/);
    assert.throws(() => parseResultsArgs(['1', '--attempt', 'X001']), /--attempt needs --execution/);
    assert.throws(() => parseResultsArgs(['1', '--apply']), /Unknown option --apply/);
  });

  it('usage errors exit 64', async () => {
    const r = repo();
    assert.equal((await run(r, [])).code, 64);
    assert.equal((await run(r, ['not-a-story'])).code, 64);
  });

  it('formats durations', () => { assert.equal(formatDuration(125000), '2 min 5 s'); assert.equal(formatDuration(900), '1 s'); });
});

describe('gatekeeper results: listing', () => {
  it('reports clearly when the story has no runs or no executions', async () => {
    const r = repo();
    const none = await run(r, [String(STORY)]);
    assert.equal(none.code, 0);
    assert.match(none.out, /No generation runs exist for story 1001/);
    writeRun(r.config, RUN_A);
    const empty = await run(r, [String(STORY)]);
    assert.equal(empty.code, 0);
    assert.match(empty.out, /No execution plans or results exist yet/);
  });

  it('lists executions with their latest attempt and outcome counts', async () => {
    const r = repo();
    execution(r, RUN_A, EXEC_1, { attempts: [attempt('X001')] });
    execution(r, RUN_B, EXEC_2, {});
    const l = await run(r, [String(STORY)]);
    assert.equal(l.code, 0, l.err);
    assert.match(l.out, new RegExp(`run ${RUN_A} {2}execution ${EXEC_1} {2}plan r3 {2}devtest {2}1 attempt\\(s\\); latest X001 completed: Passed 1, Failed 1, Blocked 1, NotAutomatable 0, NotExecuted 0`));
    assert.match(l.out, new RegExp(`execution ${EXEC_2} .*not executed yet`));
    const j = await run(r, [String(STORY), '--json']);
    const parsed = JSON.parse(j.out);
    assert.equal(parsed.executions.length, 2);
    assert.deepEqual(parsed.executions.find((e: { executionId: string }) => e.executionId === EXEC_1).latest.counts, { Passed: 1, Failed: 1, Blocked: 1, NotAutomatable: 0, NotExecuted: 0 });
    const onlyB = await run(r, [String(STORY), '--run', RUN_B]);
    assert.ok(!onlyB.out.includes(EXEC_1));
  });

  it('shows invalid artifacts as INVALID in the listing without aborting', async () => {
    const r = repo();
    execution(r, RUN_A, EXEC_1, { resultsRaw: { schemaVersion: '1.0', executionId: EXEC_1, attempts: 'not-a-list' } });
    execution(r, RUN_A, EXEC_2, { attempts: [attempt('X001')] });
    const l = await run(r, [String(STORY)]);
    assert.equal(l.code, 0);
    assert.match(l.out, new RegExp(`${EXEC_1} .*INVALID \\(execution-results.json or evidence-index.json does not match the stored result schema\\)`));
    assert.match(l.out, new RegExp(`${EXEC_2} .*latest X001 completed`));
  });
});

describe('gatekeeper results: one execution', () => {
  it('shows the requested fields of the latest attempt', async () => {
    const r = repo();
    execution(r, RUN_A, EXEC_1, { attempts: [attempt('X001', { status: 'cancelled', counts: { Passed: 0, Failed: 0, Blocked: 0, NotAutomatable: 0, NotExecuted: 3 } }), attempt('X002', { retryOf: 'X001' })], evidence: 4 });
    const d = await run(r, [String(STORY), '--execution', EXEC_1]);
    assert.equal(d.code, 0, d.err);
    for (const re of [/Story: +1001/, new RegExp(`Generation run: +${RUN_A}`), new RegExp(`Execution: +${EXEC_1} \\(plan r3\\)`), /Attempt: +X002 \(retry of X001\) of 2/, /Environment: +devtest/,
      /Browser: +Microsoft Edge \(msedge 140\.0\.1\.2\)/, /Status: +completed/, /Selected cases: +3/, /Passed: +1/, /Failed: +1/, /Blocked: +1/, /NotAutomatable: +0/, /NotExecuted: +0/,
      /Duration: +2 min 5 s/, /Evidence items: +0/, new RegExp(`Artifacts: +pipeline_artifacts/sm1/1001/${RUN_A}/executions/${EXEC_1}`), /X001 +cancelled/]) assert.match(d.out, re);
    const first = await run(r, [String(STORY), '--execution', EXEC_1, '--attempt', 'X001']);
    assert.match(first.out, /Evidence items: +4/);
    assert.match(first.out, /NotExecuted: +3/);
    const j = JSON.parse((await run(r, [String(STORY), '--execution', EXEC_1, '--json'])).out);
    assert.equal(j.selectedCases, 3);
    assert.equal(j.attempt.attemptId, 'X002');
    assert.equal(j.durationMs, 125000);
    assert.equal(j.summaryFile, `pipeline_artifacts/sm1/1001/${RUN_A}/executions/${EXEC_1}/execution-summary.md`);
  });

  it('reports a plan without attempts as not executed yet', async () => {
    const r = repo();
    execution(r, RUN_A, EXEC_1, {});
    const d = await run(r, [String(STORY), '--execution', EXEC_1]);
    assert.equal(d.code, 0);
    assert.match(d.out, /not executed yet/);
  });

  it('refuses an ambiguous execution ID instead of choosing a run', async () => {
    const r = repo();
    execution(r, RUN_A, EXEC_1, { attempts: [attempt('X001')] });
    execution(r, RUN_B, EXEC_1, { attempts: [attempt('X001')] });
    const amb = await run(r, [String(STORY), '--execution', EXEC_1]);
    assert.equal(amb.code, 64);
    assert.match(amb.err, new RegExp(`exists in 2 runs; choose one with --run:\\n  --run ${RUN_A}\\n  --run ${RUN_B}`));
    assert.equal((await run(r, [String(STORY), '--run', RUN_B, '--execution', EXEC_1])).code, 0);
  });

  it('missing executions, runs, attempts and invalid artifacts exit 2', async () => {
    const r = repo();
    execution(r, RUN_A, EXEC_1, { attempts: [attempt('X001')] });
    execution(r, RUN_A, EXEC_2, { resultsRaw: '{ truncated' });
    assert.equal((await run(r, [String(STORY), '--execution', 'E20991231T000000Z-999999'])).code, 2);
    assert.equal((await run(r, [String(STORY), '--run', '20991231T000000Z-999999'])).code, 2);
    assert.equal((await run(r, [String(STORY), '--execution', EXEC_1, '--attempt', 'X009'])).code, 2);
    const bad = await run(r, [String(STORY), '--execution', EXEC_2]);
    assert.equal(bad.code, 2);
    assert.match(bad.err, /cannot be read: .*Nothing was changed/);
  });

  it('an execution directory without its plan file is still listed, with an unknown plan revision', async () => {
    const r = repo();
    const dir = execution(r, RUN_A, EXEC_1, { plan: false, attempts: [attempt('X001')] });
    assert.ok(readdirSync(dir).includes('execution-results.json'));
    const l = await run(r, [String(STORY)]);
    assert.equal(l.code, 0);
    assert.match(l.out, new RegExp(`${EXEC_1} {2}plan r\\? {2}\\? {2}1 attempt`));
  });
});

describe('gatekeeper results: read-only', () => {
  it('changes no file and adds no attempt, in every mode', async () => {
    const r = repo();
    execution(r, RUN_A, EXEC_1, { attempts: [attempt('X001')], evidence: 2 });
    execution(r, RUN_B, EXEC_2, { resultsRaw: '{ broken' });
    const before = snapshot(r.root);
    for (const argv of [[String(STORY)], [String(STORY), '--json'], [String(STORY), '--execution', EXEC_1], [String(STORY), '--execution', EXEC_1, '--json'], [String(STORY), '--execution', EXEC_2], ['2002']]) await run(r, argv);
    assert.deepEqual(snapshot(r.root), before);
  });

  it('works through the dispatcher with --story and from another working directory', async () => {
    const r = repo();
    execution(r, RUN_A, EXEC_1, { attempts: [attempt('X001')] });
    let out = '';
    const code = await runGatekeeper(['results', '--story', String(STORY), '--execution', EXEC_1], {
      repoRoot: r.root, cwd: os.tmpdir(), env: { ...TEST_TARGET_ENV }, io: { out: (t) => { out += t; }, err: (t) => { out += t; } },
    });
    assert.equal(code, 0, out);
    assert.match(out, /Selected cases: +3/);
  });
});
