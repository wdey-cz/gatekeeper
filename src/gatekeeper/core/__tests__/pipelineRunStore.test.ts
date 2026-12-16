/**
 * Storage Stage A: the run store of the Generate pipeline (pipeline_artifacts/<project>/<story>/<run>/). Synthetic data and
 * temporary folders only; no Claude, no Azure DevOps.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { PipelineRunStore, PipelineStoreError, type StoreErrorCode } from '../pipeline/runStore';
import { PIPELINE_STAGES, type RunRecord, type StageId } from '../pipeline/stages';
import { StreamCollector } from '../runtime/stream';

const T0 = Date.parse('2026-12-13T10:00:00.000Z');
const STORY = 177707;
const PAT = 'abcd1234abcd1234abcd1234abcd1234';
const dirs: string[] = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

function setup(projectId = 'sm1', root?: string) {
  const base = root ?? mkdtempSync(path.join(os.tmpdir(), 'gk-pipeline-'));
  if (!root) dirs.push(base);
  const artifactRoot = path.join(base, 'pipeline_artifacts', projectId);
  const clock = { ms: T0 };
  const store = new PipelineRunStore({ artifactRoot, projectId }, { now: () => new Date(clock.ms), secrets: () => [PAT] });
  return { base, artifactRoot, clock, store, tick: (ms: number) => { clock.ms += ms; } };
}
type Env = ReturnType<typeof setup>;

const sha = (f: string): string => createHash('sha256').update(readFileSync(f, 'utf8')).digest('hex');
const rejects = async (p: Promise<unknown> | (() => unknown), code: StoreErrorCode, match?: RegExp) =>
  assert.rejects(async () => (typeof p === 'function' ? p() : p), (e: unknown) => e instanceof PipelineStoreError && e.code === code && (!match || match.test(e.message)), `expected ${code}`);
const dirOf = (e: Env, r: RunRecord): string => e.store.runDirPath(r.storyId, r.runId);
const outputOf = (e: Env, r: RunRecord, stage: StageId): string => path.join(dirOf(e, r), 'stages', stage, 'output.json');
const attemptDir = (e: Env, r: RunRecord, stage: StageId, id: string): string => path.join(dirOf(e, r), 'stages', stage, 'attempts', id);
const files = (dir: string): string[] => (readdirSync(dir, { recursive: true }) as string[]).map((f) => f.replace(/\\/g, '/')).sort();

/** One attempt that succeeds after `ms` milliseconds, with the usage a Claude session would have reported. */
async function succeed(e: Env, r: RunRecord, stage: StageId, data: unknown = { stage, ok: true }, o: { ms?: number; tokens?: { inputTokens: number | null; outputTokens: number | null }; llmCalls?: number | null; input?: unknown; rerun?: boolean } = {}) {
  const { attemptId } = await e.store.beginAttempt(r.storyId, r.runId, stage, { additionalInput: o.input, rerun: o.rerun });
  e.tick(o.ms ?? 1000);
  const tokens = o.tokens ? { thinkingTokens: null, cacheCreationInputTokens: null, cacheReadInputTokens: null, ...o.tokens } : null;
  return { attemptId, record: await e.store.succeedAttempt(r.storyId, r.runId, stage, attemptId, { data, tokens, llmCalls: o.llmCalls ?? null }) };
}
async function fail(e: Env, r: RunRecord, stage: StageId, o: { ms?: number; tokens?: { inputTokens: number | null; outputTokens: number | null }; llmCalls?: number | null; message?: string } = {}) {
  const { attemptId } = await e.store.beginAttempt(r.storyId, r.runId, stage);
  e.tick(o.ms ?? 1000);
  const tokens = o.tokens ? { thinkingTokens: null, cacheCreationInputTokens: null, cacheReadInputTokens: null, ...o.tokens } : null;
  return { attemptId, record: await e.store.failAttempt(r.storyId, r.runId, stage, attemptId, { code: 'agent-error', message: o.message ?? 'The session failed.', logs: [{ message: 'started' }, { level: 'error', message: o.message ?? 'The session failed.' }], tokens, llmCalls: o.llmCalls ?? null }) };
}

describe('run creation and folders', () => {
  it('creates a unique run with the agreed folders and a valid run.json, all inside its own run directory', async () => {
    const e = setup();
    const ids = new Set<string>();
    for (let i = 0; i < 6; i += 1) ids.add((await e.store.createRun({ storyId: STORY, adoProject: 'Portfolio' })).runId);
    assert.equal(ids.size, 6, 'every execution gets its own run ID, even within the same millisecond');
    const r = await e.store.createRun({ storyId: STORY, adoProject: 'Portfolio' });
    const dir = dirOf(e, r);
    assert.equal(dir, path.join(e.artifactRoot, String(STORY), r.runId));
    assert.deepEqual(files(dir), ['run.json', 'stages', ...PIPELINE_STAGES.flatMap((s) => [`stages/${s}`, `stages/${s}/attempts`])].sort());
    assert.deepEqual(PIPELINE_STAGES, ['fetch', 'plan', 'library_analysis', 'traceability', 'test_generation']);
    const run = e.store.readRun(STORY, r.runId);
    assert.deepEqual([run.kind, run.gatekeeperProject, run.adoProject, run.storyId, run.status, run.currentStage], ['pipeline-run', 'sm1', 'Portfolio', STORY, 'pending', 'fetch']);
    assert.deepEqual([run.createdAt, run.timing.startedAt, run.timing.completedAt, run.timing.elapsedMs, run.timing.executionMs], ['2026-12-13T10:00:00.000Z', '2026-12-13T10:00:00.000Z', null, null, 0]);
    assert.ok(PIPELINE_STAGES.every((s) => run.stages[s].status === 'pending' && run.stages[s].attempts.length === 0 && run.stages[s].output === null));
    // Nothing outside pipeline_artifacts/<project>/<story>/ was created.
    assert.deepEqual(readdirSync(e.base), ['pipeline_artifacts']);
    assert.deepEqual(readdirSync(path.join(e.base, 'pipeline_artifacts')), ['sm1']);
    assert.deepEqual(readdirSync(e.artifactRoot), [String(STORY)]);
  });
});

describe('stage persistence', () => {
  it('writes a validated output atomically, records its hash in run.json and marks the stage completed', async () => {
    const e = setup();
    const r = await e.store.createRun({ storyId: STORY, adoProject: null });
    const { attemptId, record } = await succeed(e, r, 'fetch', { items: [1, 2, 3] }, { ms: 2500, tokens: { inputTokens: 120, outputTokens: 40 }, llmCalls: 2 });
    assert.equal(attemptId, 'attempt-001');
    const file = outputOf(e, r, 'fetch');
    const envelope = JSON.parse(readFileSync(file, 'utf8'));
    assert.deepEqual([envelope.kind, envelope.stage, envelope.runId, envelope.storyId, envelope.attemptId, envelope.data, envelope.upstream], ['pipeline-stage-output', 'fetch', r.runId, STORY, 'attempt-001', { items: [1, 2, 3] }, {}]);
    assert.equal(record.stages.fetch.output!.sha256, sha(file), 'run.json holds the hash of the bytes on disk');
    assert.deepEqual([record.stages.fetch.status, record.status, record.currentStage, record.stages.fetch.output!.path], ['completed', 'running', 'plan', 'stages/fetch/output.json']);
    assert.ok(!files(dirOf(e, r)).some((f) => f.endsWith('.tmp')), 'no temporary file is left behind');
    assert.deepEqual(e.store.readStageOutput(STORY, r.runId, 'fetch').data, { items: [1, 2, 3] });
    // run.json references the output; it does not contain it.
    assert.ok(!readFileSync(path.join(dirOf(e, r), 'run.json'), 'utf8').includes('"items"'));
  });

  it('refuses output that is not JSON or fails the stage validator, and then does not complete the stage', async () => {
    const e = setup();
    const r = await e.store.createRun({ storyId: STORY, adoProject: null });
    const { attemptId } = await e.store.beginAttempt(STORY, r.runId, 'fetch');
    const circular: Record<string, unknown> = {}; circular.self = circular;
    await rejects(e.store.succeedAttempt(STORY, r.runId, 'fetch', attemptId, { data: circular }), 'invalid-output', /not valid JSON/);
    await rejects(e.store.succeedAttempt(STORY, r.runId, 'fetch', attemptId, { data: undefined }), 'invalid-output');
    await rejects(e.store.succeedAttempt(STORY, r.runId, 'fetch', attemptId, { data: { x: 1 }, validate: () => { throw new Error('the story id is missing'); } }), 'invalid-output', /story id is missing/);
    assert.ok(!existsSync(outputOf(e, r, 'fetch')));
    const run = e.store.readRun(STORY, r.runId);
    assert.deepEqual([run.stages.fetch.status, run.stages.fetch.output], ['running', null]);
  });

  it('runs the whole chain in order; each stage output records the exact upstream outputs it was built from', async () => {
    const e = setup();
    const r = await e.store.createRun({ storyId: STORY, adoProject: 'Portfolio' });
    let last = r;
    for (const stage of PIPELINE_STAGES) last = (await succeed(e, r, stage, { stage, trace: stage === 'traceability' ? { targets: ['REQ-001'] } : null })).record;
    assert.deepEqual([last.status, last.currentStage], ['completed', null]);
    assert.equal(last.timing.completedAt, '2026-12-13T10:00:05.000Z');
    assert.equal(last.timing.elapsedMs, 5000);
    const gen = JSON.parse(readFileSync(outputOf(e, r, 'test_generation'), 'utf8'));
    assert.deepEqual(Object.keys(gen.upstream).sort(), ['fetch', 'library_analysis', 'plan', 'traceability']);
    for (const up of ['fetch', 'plan', 'library_analysis', 'traceability'] as const) assert.equal(gen.upstream[up], last.stages[up].output!.sha256);
    // test_generation consumes the traceability output through the verified reader.
    assert.deepEqual((e.store.readStageOutput(STORY, r.runId, 'traceability').data as { trace: unknown }).trace, { targets: ['REQ-001'] });
    assert.ok(e.store.checkRun(STORY, r.runId).every((c) => c.state === 'ok'));
  });
});

describe('failed attempts and retry', () => {
  it('records the failed attempt (error.json, logs.json, usage in run.json) and keeps every completed output', async () => {
    const e = setup();
    const r = await e.store.createRun({ storyId: STORY, adoProject: null });
    await succeed(e, r, 'fetch');
    const fetchBytes = readFileSync(outputOf(e, r, 'fetch'), 'utf8');
    const { attemptId, record } = await fail(e, r, 'plan', { ms: 4000, tokens: { inputTokens: 900, outputTokens: 10 }, llmCalls: 1, message: `The session failed. Authorization: Bearer ${PAT} and password: Hunter2Hunter2` });
    assert.equal(attemptId, 'attempt-001');
    const dir = attemptDir(e, r, 'plan', attemptId);
    assert.deepEqual(files(dir), ['error.json', 'logs.json']);
    const err = JSON.parse(readFileSync(path.join(dir, 'error.json'), 'utf8'));
    assert.deepEqual([err.code, err.stage, err.attemptId], ['agent-error', 'plan', 'attempt-001']);
    const everything = `${readFileSync(path.join(dir, 'error.json'), 'utf8')}${readFileSync(path.join(dir, 'logs.json'), 'utf8')}${readFileSync(path.join(dirOf(e, r), 'run.json'), 'utf8')}`;
    assert.ok(!everything.includes(PAT) && !everything.includes('Hunter2Hunter2'), 'credentials never reach a file');
    assert.match(everything, /\[redacted\]/);
    assert.equal(JSON.parse(readFileSync(path.join(dir, 'logs.json'), 'utf8')).length, 2);
    const a = record.stages.plan.attempts[0];
    assert.deepEqual([a.status, a.durationMs, a.tokens?.inputTokens, a.tokens?.outputTokens, a.llmCalls, a.error?.path, a.logs], ['failed', 4000, 900, 10, 1, 'stages/plan/attempts/attempt-001/error.json', 'stages/plan/attempts/attempt-001/logs.json']);
    assert.deepEqual([record.stages.plan.status, record.status, record.currentStage], ['failed', 'failed', 'plan']);
    assert.equal(readFileSync(outputOf(e, r, 'fetch'), 'utf8'), fetchBytes, 'the completed output was not touched');
    assert.equal(record.stages.fetch.status, 'completed');
    assert.ok(!existsSync(outputOf(e, r, 'plan')));
  });

  it('a retry is a new attempt of the same stage; earlier attempt records and files are never overwritten', async () => {
    const e = setup();
    const r = await e.store.createRun({ storyId: STORY, adoProject: null });
    await succeed(e, r, 'fetch');
    await fail(e, r, 'plan', { message: 'first failure' });
    const before = Object.fromEntries(files(attemptDir(e, r, 'plan', 'attempt-001')).map((f) => [f, readFileSync(path.join(attemptDir(e, r, 'plan', 'attempt-001'), f), 'utf8')]));
    await fail(e, r, 'plan', { message: 'second failure' });
    const { attemptId, record } = await succeed(e, r, 'plan', { analysis: 'ok' });
    assert.equal(attemptId, 'attempt-003');
    assert.deepEqual(record.stages.plan.attempts.map((a) => [a.attemptId, a.status, a.reason]), [['attempt-001', 'failed', 'initial'], ['attempt-002', 'failed', 'retry'], ['attempt-003', 'succeeded', 'retry']]);
    for (const [f, text] of Object.entries(before)) assert.equal(readFileSync(path.join(attemptDir(e, r, 'plan', 'attempt-001'), f), 'utf8'), text, `attempt-001/${f} is unchanged`);
    assert.match(readFileSync(path.join(attemptDir(e, r, 'plan', 'attempt-002'), 'error.json'), 'utf8'), /second failure/);
    assert.equal(record.stages.plan.status, 'completed');
    assert.equal(record.stages.fetch.attempts.length, 1, 'fetch was not run again');
  });

  it('when fetch itself fails, fetch is retried; nothing else can start', async () => {
    const e = setup();
    const r = await e.store.createRun({ storyId: STORY, adoProject: null });
    await fail(e, r, 'fetch', { message: 'ADO unreachable' });
    await rejects(e.store.beginAttempt(STORY, r.runId, 'plan'), 'upstream-incomplete', /fetch/);
    const retried = await succeed(e, r, 'fetch', { story: STORY });
    assert.deepEqual(retried.record.stages.fetch.attempts.map((a) => [a.attemptId, a.status, a.reason]), [['attempt-001', 'failed', 'initial'], ['attempt-002', 'succeeded', 'retry']]);
    assert.equal(retried.record.stages.fetch.status, 'completed');
    assert.equal(JSON.parse(readFileSync(outputOf(e, r, 'fetch'), 'utf8')).attemptId, 'attempt-002');
  });

  it('a later stage can be retried without fetching again; a completed stage runs again only when asked to', async () => {
    const e = setup();
    const r = await e.store.createRun({ storyId: STORY, adoProject: null });
    const fetched = (await succeed(e, r, 'fetch', { story: 'text' })).record.stages.fetch.output!.sha256;
    await fail(e, r, 'plan');
    await succeed(e, r, 'plan');
    await rejects(e.store.beginAttempt(STORY, r.runId, 'fetch'), 'invalid-state', /already completed/);
    await rejects(e.store.beginAttempt(STORY, r.runId, 'plan'), 'invalid-state', /already completed/);
    const run = e.store.readRun(STORY, r.runId);
    assert.deepEqual([run.stages.fetch.attempts.length, run.stages.fetch.output!.sha256], [1, fetched]);
  });

  it('answers given with a retry are saved with that attempt (scrubbed), the stage runs again and later stages must run again', async () => {
    const e = setup();
    const r = await e.store.createRun({ storyId: STORY, adoProject: null });
    const fetched = (await succeed(e, r, 'fetch')).record.stages.fetch.output!.sha256;
    await succeed(e, r, 'plan', { analysis: 'v1', questions: ['Which environment?'] });
    await succeed(e, r, 'library_analysis', { notes: 'v1' });
    const v1 = readFileSync(outputOf(e, r, 'plan'), 'utf8');
    const answers = { answers: [{ question: 'Which environment?', answer: 'Devtest' }], note: `token: ${PAT}` };
    const { attemptId, record } = await succeed(e, r, 'plan', { analysis: 'v2', questions: [] }, { input: answers, rerun: true });
    assert.equal(attemptId, 'attempt-002');
    const input = JSON.parse(readFileSync(path.join(attemptDir(e, r, 'plan', attemptId), 'input.json'), 'utf8'));
    assert.equal(input.answers[0].answer, 'Devtest');
    assert.ok(!JSON.stringify(input).includes(PAT));
    assert.equal(record.stages.plan.attempts[1].input, 'stages/plan/attempts/attempt-002/input.json');
    // The first output moved into the folder of the attempt that produced it; the new output is the current one.
    assert.equal(readFileSync(path.join(attemptDir(e, r, 'plan', 'attempt-001'), 'output.json'), 'utf8'), v1);
    assert.equal(record.stages.plan.attempts[0].output, 'stages/plan/attempts/attempt-001/output.json');
    assert.deepEqual((JSON.parse(readFileSync(outputOf(e, r, 'plan'), 'utf8')).data as { analysis: string }).analysis, 'v2');
    assert.equal(JSON.parse(readFileSync(outputOf(e, r, 'plan'), 'utf8')).upstream.fetch, fetched);
    // fetch is untouched; library_analysis was built from the old plan, so it is pending again and its old output is kept.
    assert.deepEqual([record.stages.fetch.attempts.length, record.stages.fetch.output!.sha256], [1, fetched]);
    assert.deepEqual([record.stages.library_analysis.status, record.stages.library_analysis.output], ['pending', null]);
    assert.ok(existsSync(path.join(attemptDir(e, r, 'library_analysis', 'attempt-001'), 'output.json')));
    assert.deepEqual([record.status, record.currentStage, record.timing.completedAt], ['running', 'library_analysis', null]);
    await rejects(() => e.store.readStageOutput(STORY, r.runId, 'library_analysis'), 'upstream-incomplete');
  });

  it('downstream stages run only after the stage before them has completed', async () => {
    const e = setup();
    const r = await e.store.createRun({ storyId: STORY, adoProject: null });
    for (const stage of PIPELINE_STAGES.slice(1)) await rejects(e.store.beginAttempt(STORY, r.runId, stage), 'upstream-incomplete');
    await succeed(e, r, 'fetch');
    await rejects(e.store.beginAttempt(STORY, r.runId, 'traceability'), 'upstream-incomplete', /plan/);
    await succeed(e, r, 'plan');
    await succeed(e, r, 'library_analysis');
    await rejects(e.store.beginAttempt(STORY, r.runId, 'test_generation'), 'upstream-incomplete', /traceability/);
    const run = e.store.readRun(STORY, r.runId);
    assert.equal(run.stages.test_generation.attempts.length, 0, 'a refused start leaves no attempt behind');
  });

  it('an attempt that never finished is closed as interrupted (unknown duration and usage) when the run is worked on again', async () => {
    const e = setup();
    const r = await e.store.createRun({ storyId: STORY, adoProject: null });
    await e.store.beginAttempt(STORY, r.runId, 'fetch'); // the process stops here
    e.tick(60_000);
    const { record } = await succeed(e, r, 'fetch', {}, { ms: 500, tokens: { inputTokens: 10, outputTokens: 5 } });
    const [orphan, retry] = record.stages.fetch.attempts;
    assert.deepEqual([orphan.status, orphan.durationMs, orphan.tokens, orphan.llmCalls, orphan.error?.code], ['failed', null, null, null, 'interrupted']);
    assert.deepEqual([retry.attemptId, retry.reason, retry.durationMs], ['attempt-002', 'retry', 500]);
    assert.ok(existsSync(path.join(attemptDir(e, r, 'fetch', 'attempt-001'), 'error.json')));
    assert.equal(record.stages.fetch.executionMs, 500, 'an unknown duration adds nothing and is not invented');
  });
});

describe('upstream outputs that are missing, corrupt or stale block a retry', () => {
  const ready = async () => {
    const e = setup();
    const r = await e.store.createRun({ storyId: STORY, adoProject: null });
    await succeed(e, r, 'fetch', { story: 'x' });
    await succeed(e, r, 'plan', { analysis: 'x' });
    return { e, r };
  };

  it('a changed output is reported as corrupt and nothing is started', async () => {
    const { e, r } = await ready();
    writeFileSync(outputOf(e, r, 'fetch'), readFileSync(outputOf(e, r, 'fetch'), 'utf8').replace('"story": "x"', '"story": "edited"'));
    await rejects(e.store.beginAttempt(STORY, r.runId, 'library_analysis'), 'upstream-corrupt', /fetch/);
    await rejects(() => e.store.readStageOutput(STORY, r.runId, 'fetch'), 'upstream-corrupt');
    assert.equal(e.store.readRun(STORY, r.runId).stages.library_analysis.attempts.length, 0);
    assert.deepEqual(e.store.checkRun(STORY, r.runId).filter((c) => c.state === 'problem').map((c) => [c.stage, c.code]), [['fetch', 'upstream-corrupt']]);
  });

  it('a missing output is reported as missing', async () => {
    const { e, r } = await ready();
    rmSync(outputOf(e, r, 'plan'));
    await rejects(e.store.beginAttempt(STORY, r.runId, 'library_analysis'), 'upstream-missing', /plan/);
  });

  it('an output that is not a stage output at all is corrupt even when its hash was recorded', async () => {
    const { e, r } = await ready();
    const text = '{"hello":"world"}\n';
    writeFileSync(outputOf(e, r, 'plan'), text);
    const run = JSON.parse(readFileSync(path.join(dirOf(e, r), 'run.json'), 'utf8'));
    run.stages.plan.output.sha256 = createHash('sha256').update(text).digest('hex');
    writeFileSync(path.join(dirOf(e, r), 'run.json'), JSON.stringify(run));
    await rejects(e.store.beginAttempt(STORY, r.runId, 'library_analysis'), 'upstream-corrupt', /not a valid stage output/);
  });

  it('an output built from an earlier upstream output is stale', async () => {
    const { e, r } = await ready();
    // fetch is replaced behind the store's back, consistently with its recorded hash, so plan no longer matches it.
    const replaced = JSON.parse(readFileSync(outputOf(e, r, 'fetch'), 'utf8'));
    replaced.data = { story: 'a different story' };
    const text = `${JSON.stringify(replaced, null, 2)}\n`;
    writeFileSync(outputOf(e, r, 'fetch'), text);
    const run = JSON.parse(readFileSync(path.join(dirOf(e, r), 'run.json'), 'utf8'));
    run.stages.fetch.output.sha256 = createHash('sha256').update(text).digest('hex');
    writeFileSync(path.join(dirOf(e, r), 'run.json'), JSON.stringify(run));
    await rejects(e.store.beginAttempt(STORY, r.runId, 'library_analysis'), 'upstream-stale', /plan/);
    assert.deepEqual(e.store.checkRun(STORY, r.runId).map((c) => [c.stage, c.state, c.code ?? null]).slice(0, 2), [['fetch', 'ok', null], ['plan', 'problem', 'upstream-stale']]);
  });

  it('a damaged run.json is refused and never repaired', async () => {
    const { e, r } = await ready();
    writeFileSync(path.join(dirOf(e, r), 'run.json'), '{ not json');
    await rejects(() => e.store.readRun(STORY, r.runId), 'run-corrupt');
    await rejects(e.store.beginAttempt(STORY, r.runId, 'library_analysis'), 'run-corrupt');
    assert.equal(readFileSync(path.join(dirOf(e, r), 'run.json'), 'utf8'), '{ not json');
  });
});

describe('one operation per run', () => {
  it('a second operation on the same run is refused at once while the first is working; afterwards it is allowed', async () => {
    const e = setup();
    const r = await e.store.createRun({ storyId: STORY, adoProject: null });
    let release: () => void = () => undefined;
    const gate = new Promise<void>((res) => { release = res; });
    const first = e.store.runExclusive(STORY, r.runId, () => gate);
    await rejects(e.store.runExclusive(STORY, r.runId, () => 'second'), 'busy', /already being worked on/);
    // Another run of the same story is not blocked.
    const other = await e.store.createRun({ storyId: STORY, adoProject: null });
    assert.equal(await e.store.runExclusive(STORY, other.runId, () => 'free'), 'free');
    release();
    await first;
    assert.equal(await e.store.runExclusive(STORY, r.runId, () => 'third'), 'third');
    assert.ok(!existsSync(path.join(dirOf(e, r), '.lease')), 'the lease is released');
  });

  it('the lease is released when the operation fails, and a lease of a process that no longer exists is replaced', async () => {
    const e = setup();
    const r = await e.store.createRun({ storyId: STORY, adoProject: null });
    await assert.rejects(e.store.runExclusive(STORY, r.runId, () => { throw new Error('boom'); }), /boom/);
    assert.equal(await e.store.runExclusive(STORY, r.runId, () => 'again'), 'again');
    const lease = path.join(dirOf(e, r), '.lease');
    mkdirSync(lease);
    writeFileSync(path.join(lease, 'owner.json'), JSON.stringify({ pid: 2_147_483_646, at: '2026-12-13T09:00:00.000Z' }));
    assert.equal(await e.store.runExclusive(STORY, r.runId, () => 'recovered'), 'recovered');
    // A lease held by this very process is a live lease.
    mkdirSync(lease);
    writeFileSync(path.join(lease, 'owner.json'), JSON.stringify({ pid: process.pid, at: '2026-12-13T09:00:00.000Z' }));
    await rejects(e.store.runExclusive(STORY, r.runId, () => 'no'), 'busy');
    rmSync(lease, { recursive: true });
  });
});

describe('project, story and path isolation', () => {
  it('a run is only readable by its own project and story; names that could leave the run folder are refused', async () => {
    const e = setup();
    const r = await e.store.createRun({ storyId: STORY, adoProject: null });
    // Another project's store over the same folder does not accept this run.
    const sandbox = new PipelineRunStore({ artifactRoot: e.artifactRoot, projectId: 'sandbox' });
    await rejects(() => sandbox.readRun(STORY, r.runId), 'isolation');
    await rejects(sandbox.beginAttempt(STORY, r.runId, 'fetch'), 'isolation');
    // A run folder copied under another story is not that story's run either.
    cpSync(path.join(e.artifactRoot, String(STORY)), path.join(e.artifactRoot, '999'), { recursive: true });
    await rejects(() => e.store.readRun(999, r.runId), 'isolation');
    for (const bad of [0, -1, 1.5, Number.NaN, 2 ** 60]) await rejects(() => e.store.readRun(bad, r.runId), 'invalid-input');
    for (const bad of ['../x', '..', '', 'run-001', `${r.runId}/..`, 'a\\b']) await rejects(() => e.store.readRun(STORY, bad), 'invalid-input');
    await rejects(e.store.beginAttempt(STORY, r.runId, '../plan'), 'invalid-input', /Unknown pipeline stage/);
    await rejects(e.store.beginAttempt(STORY, r.runId, 'execution_plan'), 'invalid-input');
    const { attemptId } = await e.store.beginAttempt(STORY, r.runId, 'fetch');
    for (const bad of ['attempt-1', '../attempt-001', 'attempt-001/../..']) await rejects(e.store.failAttempt(STORY, r.runId, 'fetch', bad, { code: 'x', message: 'y' }), 'invalid-input');
    assert.ok(attemptId);
    assert.throws(() => new PipelineRunStore({ artifactRoot: e.artifactRoot, projectId: '../sm1' }), PipelineStoreError);
    // Everything stayed inside the artifact root.
    assert.deepEqual(readdirSync(e.base), ['pipeline_artifacts']);
  });
});

describe('accounting: time, tokens and LLM calls', () => {
  it('counts every attempt (failed ones too) once, from the attempt records, per attempt, stage and run', async () => {
    const e = setup();
    const r = await e.store.createRun({ storyId: STORY, adoProject: null });
    await fail(e, r, 'fetch', { ms: 2000, tokens: { inputTokens: 100, outputTokens: 50 }, llmCalls: 1 });
    await succeed(e, r, 'fetch', {}, { ms: 3000, tokens: { inputTokens: 200, outputTokens: 80 }, llmCalls: 2 });
    e.tick(10_000); // the user is away; this is wall-clock time, not execution time
    const { record } = await succeed(e, r, 'plan', {}, { ms: 1000, tokens: undefined, llmCalls: null });

    const fetch = record.stages.fetch;
    assert.deepEqual(fetch.attempts.map((a) => [a.durationMs, a.tokens?.inputTokens, a.tokens?.outputTokens, a.llmCalls]), [[2000, 100, 50, 1], [3000, 200, 80, 2]]);
    assert.deepEqual([fetch.executionMs, fetch.tokens.inputTokens, fetch.tokens.outputTokens, fetch.tokens.thinkingTokens, fetch.tokens.totalTokens, fetch.tokens.attemptsWithUsage, fetch.tokens.attemptsWithoutUsage], [5000, 300, 130, null, 430, 2, 0]);
    assert.deepEqual([fetch.llmCalls.llmCalls, fetch.llmCalls.attemptsCounted, fetch.llmCalls.attemptsUncounted], [3, 2, 0]);
    // A stage whose attempt reported nothing has nulls, not zeros, and says so.
    const plan = record.stages.plan;
    assert.deepEqual([plan.executionMs, plan.tokens.inputTokens, plan.tokens.outputTokens, plan.tokens.totalTokens, plan.tokens.attemptsWithUsage, plan.tokens.attemptsWithoutUsage], [1000, null, null, null, 0, 1]);
    assert.deepEqual([plan.llmCalls.llmCalls, plan.llmCalls.attemptsUncounted], [null, 1]);
    // The run's totals are the sums of the attempts, with the unreported attempt flagged.
    assert.deepEqual([record.timing.executionMs, record.tokens.inputTokens, record.tokens.outputTokens, record.tokens.totalTokens, record.tokens.attemptsWithUsage, record.tokens.attemptsWithoutUsage], [6000, 300, 130, 430, 2, 1]);
    assert.deepEqual([record.llmCalls.llmCalls, record.llmCalls.attemptsCounted, record.llmCalls.attemptsUncounted], [3, 2, 1]);
    assert.equal(record.timing.completedAt, null);
    assert.equal(record.timing.elapsedMs, null);
  });

  it('never counts an attempt twice: totals are identical after reads, unrelated updates and a rebuild from the attempts', async () => {
    const e = setup();
    const r = await e.store.createRun({ storyId: STORY, adoProject: null });
    await fail(e, r, 'fetch', { ms: 1000, tokens: { inputTokens: 10, outputTokens: 1 }, llmCalls: 1 });
    await succeed(e, r, 'fetch', {}, { ms: 1000, tokens: { inputTokens: 20, outputTokens: 2 }, llmCalls: 1 });
    const settled = e.store.readRun(STORY, r.runId);
    for (let i = 0; i < 3; i += 1) assert.deepEqual(e.store.readRun(STORY, r.runId).tokens, settled.tokens);
    // Starting and failing another stage must not change the totals of the stages already counted.
    await fail(e, r, 'plan', { ms: 500, tokens: { inputTokens: 5, outputTokens: 5 }, llmCalls: 1 });
    await succeed(e, r, 'plan', {}, { ms: 500, tokens: { inputTokens: 7, outputTokens: 3 }, llmCalls: 2 });
    const after = e.store.readRun(STORY, r.runId);
    assert.deepEqual(after.stages.fetch.tokens, settled.stages.fetch.tokens);
    assert.deepEqual(after.stages.fetch.llmCalls, settled.stages.fetch.llmCalls);
    // Independent sums over every attempt record equal the stored totals (nothing double counted, nothing dropped).
    const all = PIPELINE_STAGES.flatMap((s) => after.stages[s].attempts);
    assert.equal(after.tokens.inputTokens, all.reduce((n, a) => n + (a.tokens?.inputTokens ?? 0), 0));
    assert.equal(after.tokens.outputTokens, all.reduce((n, a) => n + (a.tokens?.outputTokens ?? 0), 0));
    assert.equal(after.llmCalls.llmCalls, all.reduce((n, a) => n + (a.llmCalls ?? 0), 0));
    assert.equal(after.timing.executionMs, all.reduce((n, a) => n + (a.durationMs ?? 0), 0));
    assert.deepEqual([after.tokens.inputTokens, after.tokens.outputTokens, after.llmCalls.llmCalls, after.timing.executionMs], [42, 11, 5, 3000]);
    assert.equal(after.stages.fetch.tokens.inputTokens! + after.stages.plan.tokens.inputTokens!, after.tokens.inputTokens);
  });

  it('keeps counting across retries of a completed stage, and wall-clock elapsed time is separate from execution time', async () => {
    const e = setup();
    const r = await e.store.createRun({ storyId: STORY, adoProject: null });
    const usage = (n: number) => ({ tokens: { inputTokens: n, outputTokens: n }, llmCalls: 1, ms: 1000 });
    for (const stage of PIPELINE_STAGES) await succeed(e, r, stage, {}, usage(10));
    let run = e.store.readRun(STORY, r.runId);
    assert.deepEqual([run.status, run.timing.elapsedMs, run.timing.executionMs, run.tokens.totalTokens, run.llmCalls.llmCalls], ['completed', 5000, 5000, 100, 5]);
    e.tick(60_000);
    await succeed(e, r, 'plan', {}, { ...usage(10), rerun: true, input: { answers: ['x'] } });
    run = e.store.readRun(STORY, r.runId);
    // The superseded stages are pending again: the run is not complete, and the retry's usage is added on top.
    assert.deepEqual([run.status, run.timing.completedAt, run.timing.elapsedMs, run.timing.executionMs, run.tokens.inputTokens, run.llmCalls.llmCalls], ['running', null, null, 6000, 60, 6]);
    for (const stage of ['library_analysis', 'traceability', 'test_generation'] as const) await succeed(e, r, stage, {}, usage(10));
    run = e.store.readRun(STORY, r.runId);
    assert.deepEqual([run.status, run.timing.executionMs, run.tokens.inputTokens, run.llmCalls.llmCalls], ['completed', 9000, 90, 9]);
    assert.ok(run.timing.elapsedMs! >= 69_000, 'elapsed time includes the time the user took');
  });

  it('unreported values stay null (never zero) and the report says how many attempts reported', async () => {
    const e = setup();
    const r = await e.store.createRun({ storyId: STORY, adoProject: null });
    const { record } = await succeed(e, r, 'fetch', {}, { tokens: { inputTokens: null, outputTokens: 8 }, llmCalls: null });
    assert.deepEqual([record.tokens.inputTokens, record.tokens.outputTokens, record.tokens.thinkingTokens, record.tokens.totalTokens, record.llmCalls.llmCalls], [null, 8, null, null, null]);
    assert.deepEqual([record.tokens.attemptsWithUsage, record.llmCalls.attemptsUncounted], [1, 1]);
  });
});

describe('credentials never reach a file', () => {
  it('scrubs the PAT, bearer tokens and credential assignments from errors, logs and the answers saved with an attempt', async () => {
    const e = setup();
    const r = await e.store.createRun({ storyId: STORY, adoProject: null });
    const { attemptId } = await e.store.beginAttempt(STORY, r.runId, 'fetch', { additionalInput: { answer: `use ${PAT} please`, apiKey: 'sk-live-0000111122223333' } });
    await e.store.failAttempt(STORY, r.runId, 'fetch', attemptId, { code: 'x', message: `Basic ${Buffer.from(`:${PAT}`).toString('base64')}`, details: { header: `Bearer ${PAT}`, password: 'hunter2hunter2' }, logs: [{ message: `GET https://example.invalid/?token=${PAT}` }] });
    const text = files(path.join(e.artifactRoot, String(STORY))).filter((f) => f.endsWith('.json')).map((f) => readFileSync(path.join(e.artifactRoot, String(STORY), f), 'utf8')).join('\n');
    for (const secret of [PAT, Buffer.from(`:${PAT}`).toString('base64'), 'hunter2hunter2', 'sk-live-0000111122223333']) assert.ok(!text.includes(secret), `a secret survived: ${secret.slice(0, 6)}…`);
  });
});

describe('token and call capture from the Claude stream', () => {
  const guard = { allowedTools: [] as string[], requireAdoConnector: false };
  const feed = (c: StreamCollector, ...events: unknown[]) => events.forEach((x) => c.handleLine(JSON.stringify(x)));
  const result = (extra: Record<string, unknown> = {}) => ({ type: 'result', subtype: 'success', is_error: false, result: '', num_turns: 3, total_cost_usd: 0.5, ...extra });

  it('reads the usage the final event reports, counts distinct model responses and leaves unreported values null', () => {
    const c = new StreamCollector(guard);
    feed(c,
      { type: 'assistant', message: { id: 'msg_1', content: [{ type: 'text', text: 'a' }] } },
      { type: 'assistant', message: { id: 'msg_1', content: [{ type: 'text', text: 'b' }] } },
      { type: 'assistant', message: { id: 'msg_2', content: [] } },
      result({ usage: { input_tokens: 1200, output_tokens: 340, cache_read_input_tokens: 5000, cache_creation_input_tokens: 0, server_tool_use: { web_search_requests: 0 } } }));
    assert.deepEqual(c.result?.usage, { inputTokens: 1200, outputTokens: 340, thinkingTokens: null, cacheCreationInputTokens: 0, cacheReadInputTokens: 5000 });
    assert.equal(c.llmCalls, 2, 'two distinct model responses (one was streamed in two events)');
  });

  it('a stream without usage or responses gives null, never zero, and bad values are not trusted', () => {
    const none = new StreamCollector(guard);
    feed(none, result());
    assert.equal(none.result?.usage, null);
    assert.equal(none.llmCalls, null);
    const odd = new StreamCollector(guard);
    feed(odd, result({ usage: { input_tokens: '12', output_tokens: -3, thinking_tokens: 1.5 } }));
    assert.deepEqual(odd.result?.usage, { inputTokens: null, outputTokens: null, thinkingTokens: null, cacheCreationInputTokens: null, cacheReadInputTokens: null });
  });
});
