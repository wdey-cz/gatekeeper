// GateKeeper V2 (Stage B1): the Generate pipeline on the run store. Synthetic data and a scripted fake Claude only: no
// Azure DevOps, no live session, no network. Covers run creation, stage persistence, failure records, retry from the failing
// stage (fetch is never repeated), clarification answers, upstream verification, concurrency, accounting and the rule that
// Review sees only a completed, validated set of test cases.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { loadConfig } from '../config';
import { PipelineStoreError } from '../pipeline/runStore';
import { AnswerError } from '../pipeline/questions';
import { retryGenerateRun, startGenerateRun, TRACEABILITY_STAGE_LABEL, type GenerateResult } from '../pipeline/generatePipeline';
import { clarificationContextOf } from '../review/clarifications';
import { listRuns, loadRun, RunLoadError } from '../publish/runs';
import type { ClaudeRunOutcome, ClaudeRunRequest } from '../runtime/claude';
import { majorFinding, validDesign, validReview } from './fixtures/design';
import { readRunRecord, stageData } from './fixtures/publishFakes';
import { syntheticToolCalls, validAnalysis } from './fixtures/synthetic';
import { TEST_PLAN, TEST_TARGET, TEST_TARGET_ENV } from './fixtures/target';

type Json = Record<string, any>;
const STORY = 1001;
const STAGES = ['fetch', 'plan', 'library_analysis', 'traceability', 'test_generation'] as const;

const config = () => ({ ...loadConfig(TEST_TARGET_ENV, process.cwd()), artifactRoot: mkdtempSync(path.join(os.tmpdir(), 'gk-pipeline-')) });

const outcome = (structured: unknown, opts: { ok?: boolean; ado?: boolean; usage?: boolean; calls?: number } = {}): ClaudeRunOutcome => {
  const ok = opts.ok ?? true;
  return {
    ok,
    failure: ok ? null : { kind: 'agent-error', message: 'synthetic failure' },
    init: { model: 'claude-test', permissionMode: 'dontAsk', tools: opts.ado ? ['ToolSearch'] : ['StructuredOutput'], mcpServers: [], sessionId: 's', claudeCodeVersion: 't' },
    result: ok ? {
      subtype: 'success', isError: false, resultText: '', structuredOutput: structured, totalCostUsd: 0.25, numTurns: 3, durationMs: 1, permissionDenials: [], apiErrorStatus: null, terminalReason: null,
      ...(opts.usage ? { usage: { inputTokens: 100, outputTokens: 40, thinkingTokens: null, cacheCreationInputTokens: null, cacheReadInputTokens: null } } : {}),
    } as never : null,
    toolCalls: opts.ado ? syntheticToolCalls() : [],
    process: { exitCode: ok ? 0 : 1, signal: null, timedOut: false, durationMs: 1000 },
    stderrTail: '',
    args: [],
    ...(opts.calls !== undefined ? { llmCalls: opts.calls } : {}),
  };
};

const fetchOk = (opts: { usage?: boolean; calls?: number } = {}) => outcome({ retrievalNotes: [] }, { ado: true, ...opts });
const planOk = (extra: Json = {}) => outcome({ ...validAnalysis(), ...extra });
const QUESTION = { questionId: 'Q-01', question: 'Should the widget text also appear in the print preview?', why: 'The story does not say whether printing is in scope.', relatedIds: [] as string[] };
const designOk = () => outcome(validDesign());
const reviewOk = () => outcome(validReview());

/** A fake Claude that answers each session kind from its own queue, so a retry can be scripted stage by stage. */
function fake(queues: { fetch?: ClaudeRunOutcome[]; plan?: ClaudeRunOutcome[]; design?: ClaudeRunOutcome[]; review?: ClaudeRunOutcome[] }, gate?: { fetch?: Promise<void> }) {
  const q = { fetch: [...(queues.fetch ?? [])], plan: [...(queues.plan ?? [])], design: [...(queues.design ?? [])], review: [...(queues.review ?? [])] };
  const calls: ClaudeRunRequest[] = [];
  const kind = (req: ClaudeRunRequest): keyof typeof q => {
    const s = req.session?.stage;
    if (s === 'RequirementDiscovery') return 'fetch';
    if (s === 'RequirementAnalysis') return 'plan';
    if (s === 'TestReview') return 'review';
    return 'design';
  };
  const run = async (req: ClaudeRunRequest): Promise<ClaudeRunOutcome> => {
    calls.push(req);
    const k = kind(req);
    if (k === 'fetch' && gate?.fetch) await gate.fetch;
    const next = q[k].shift();
    if (!next) throw new Error(`unexpected extra ${k} session`);
    return next;
  };
  const count = (k: keyof typeof q) => calls.filter((c) => kind(c) === k).length;
  return { run, calls, count, queue: q };
}

const input = { storyId: STORY, source: 'id' as const, project: TEST_TARGET.project };
const deps = (run: (r: ClaudeRunRequest) => Promise<ClaudeRunOutcome>, extra: Json = {}) => ({ run, executable: 'unused', plan: TEST_PLAN, ...extra });
const runDirOf = (cfg: { artifactRoot: string }, r: GenerateResult): string => path.join(cfg.artifactRoot, String(STORY), r.runId!);
const stageRecord = (dir: string, stage: string): Json => readRunRecord(dir).stages[stage];
const attemptsOf = (dir: string, stage: string): Json[] => stageRecord(dir, stage).attempts;
const storyRuns = (cfg: { artifactRoot: string }): string[] => readdirSync(path.join(cfg.artifactRoot, String(STORY)));

describe('Generate pipeline: a run and its stages', () => {
  it('creates a uniquely named run folder, runs the five stages in order and stores each output', async () => {
    const cfg = config();
    const f = fake({ fetch: [fetchOk()], plan: [planOk()], design: [designOk()], review: [reviewOk()] });
    const labels: string[] = [];
    const r = await startGenerateRun(input, cfg, 'generate', deps(f.run, { onStage: (l: string) => labels.push(l) }));
    assert.equal(r.status, 'complete', r.statusReasons.join('; '));
    assert.equal(r.runStatus, 'completed');
    assert.equal(r.stoppedAt, null);
    assert.match(r.runId!, /^[0-9TZ]+-[0-9a-f]{6}$/);
    const dir = runDirOf(cfg, r);
    assert.deepEqual(readdirSync(dir).sort(), ['run.json', 'stages']);
    assert.deepEqual(readdirSync(path.join(dir, 'stages')).sort(), [...STAGES].sort());
    const record = readRunRecord(dir);
    assert.equal(record.status, 'completed');
    assert.equal(record.gatekeeperProject, cfg.project.id);
    for (const stage of STAGES) {
      assert.equal(record.stages[stage].status, 'completed', stage);
      assert.ok(existsSync(path.join(dir, 'stages', stage, 'output.json')), `${stage} output`);
      assert.equal(record.stages[stage].attempts.length, 1, `${stage} has one attempt`);
    }
    // The two model stages used one session each; the two deterministic stages used none.
    assert.deepEqual([f.count('fetch'), f.count('plan'), f.count('design'), f.count('review')], [1, 1, 1, 1]);
    assert.equal(labels.at(-1), TRACEABILITY_STAGE_LABEL);
    // The outputs are the validated data of their stage, and the map to the cases is stored with the design.
    assert.equal(stageData(dir, 'fetch').dossier.rootId, STORY);
    assert.equal(stageData(dir, 'plan').analysis.rootId, STORY);
    assert.equal(stageData(dir, 'test_generation').requirementMap.kind, 'requirement-traceability');
  });

  it('gives every run its own folder: two runs of one story never share a run ID or files', async () => {
    const cfg = config();
    const a = await startGenerateRun(input, cfg, 'generate', deps(fake({ fetch: [fetchOk()], plan: [planOk()], design: [designOk()], review: [reviewOk()] }).run));
    const b = await startGenerateRun(input, cfg, 'generate', deps(fake({ fetch: [fetchOk()], plan: [planOk()], design: [designOk()], review: [reviewOk()] }).run));
    assert.notEqual(a.runId, b.runId);
    assert.deepEqual(storyRuns(cfg).sort(), [a.runId, b.runId].sort());
    assert.notDeepEqual(readRunRecord(runDirOf(cfg, a)).runId, readRunRecord(runDirOf(cfg, b)).runId);
  });

  it('records time, LLM calls and tokens from the attempts only: unreported values stay null, never zero', async () => {
    const cfg = config();
    const f = fake({ fetch: [fetchOk({ usage: true, calls: 4 })], plan: [planOk()], design: [designOk()], review: [reviewOk()] });
    const r = await startGenerateRun(input, cfg, 'generate', deps(f.run));
    const record = readRunRecord(runDirOf(cfg, r));
    const fetchAttempt = attemptsOf(runDirOf(cfg, r), 'fetch')[0];
    assert.ok(typeof fetchAttempt.durationMs === 'number' && fetchAttempt.durationMs >= 0, 'the attempt records its own measured time');
    assert.deepEqual(fetchAttempt.tokens, { inputTokens: 100, outputTokens: 40, thinkingTokens: null, cacheCreationInputTokens: null, cacheReadInputTokens: null });
    assert.equal(fetchAttempt.llmCalls, 4);
    // The plan attempt reported neither tokens nor calls: they are null on the attempt and not counted as zero in the totals.
    const planAttempt = attemptsOf(runDirOf(cfg, r), 'plan')[0];
    assert.equal(planAttempt.tokens, null);
    assert.equal(planAttempt.llmCalls, null);
    assert.equal(record.tokens.inputTokens, 100);
    assert.equal(record.tokens.outputTokens, 40);
    assert.equal(record.tokens.attemptsWithUsage, 1);
    assert.equal(record.tokens.attemptsWithoutUsage, 4);
    assert.equal(record.llmCalls.llmCalls, 4);
    assert.equal(record.llmCalls.attemptsCounted, 3, 'the fetch and the two deterministic stages know their calls; the three unreported sessions are not counted');
    // A deterministic stage knows it made no model call (zero); a session that reported nothing is null.
    assert.equal(attemptsOf(runDirOf(cfg, r), 'traceability')[0].llmCalls, 0);
  });
});

describe('Generate pipeline: Review clarifications of an earlier run', () => {
  const SOURCE = '20260101T000000Z-aaaaaa';
  const ANSWER = 'The widget is reachable from the main navigation only.';
  const ctx = (storyId = STORY, runId = SOURCE) => clarificationContextOf({ project: null, storyId, runId }, [
    { gapId: 'GAP-A-01', kind: 'assumption', raisedBy: 'analysis.assumptions[0]', original: 'The widget is reachable.', answer: ANSWER, testData: false, requirementIds: [], cases: [{ localCaseId: 'TC-001', dependency: 'The widget is reachable.', via: 'words' }], scope: 'cases' },
  ]);
  const promptOf = (req: ClaudeRunRequest) => String(req.prompt);

  it('freezes the chosen run\'s answers in the fetch output and gives them to the plan, design and review sessions; a retry uses the frozen copy', async () => {
    const cfg = config();
    let reads = 0;
    const f = fake({ fetch: [fetchOk()], plan: [planOk()], design: [outcome(null, { ok: false })] });
    const r = await startGenerateRun(input, cfg, 'generate', deps(f.run, { clarifications: () => { reads += 1; return ctx(); } }));
    assert.equal(r.stoppedAt, 'test_generation');
    assert.equal(reads, 1, 'read once, when fetch runs');
    const frozen = stageData(runDirOf(cfg, r), 'fetch').clarifications;
    assert.equal(frozen.digest, ctx().digest);
    assert.equal(frozen.source.runId, SOURCE);
    assert.ok(!promptOf(f.calls[0]).includes(ANSWER), 'the fetch session does not use them');
    for (const req of f.calls.slice(1)) assert.match(promptOf(req), /REVIEW_CLARIFICATIONS/, String(req.session?.stage));
    assert.ok(promptOf(f.calls[1]).includes(ANSWER) && promptOf(f.calls[1]).includes('The widget is reachable.'), 'the plan session sees the original and the answer');

    const again = fake({ design: [designOk()], review: [reviewOk()] });
    const done = await retryGenerateRun(STORY, r.runId!, cfg, 'generate', deps(again.run, { clarifications: () => { throw new Error('must not be read again'); } }));
    assert.equal(done.status, 'complete', done.statusReasons.join('; '));
    assert.deepEqual(again.calls.map((c) => c.session?.stage), ['TestGeneration', 'TestReview']);
    for (const req of again.calls) assert.ok(promptOf(req).includes(ANSWER), `${req.session?.stage} receives the frozen answer`);
  });

  it('without a chosen run the prompts and the fetch output are unchanged', async () => {
    const cfg = config();
    const f = fake({ fetch: [fetchOk()], plan: [planOk()], design: [designOk()], review: [reviewOk()] });
    const r = await startGenerateRun(input, cfg, 'generate', deps(f.run));
    assert.equal(r.status, 'complete');
    assert.equal('clarifications' in stageData(runDirOf(cfg, r), 'fetch'), false);
    for (const req of f.calls) assert.doesNotMatch(promptOf(req), /REVIEW_CLARIFICATIONS/);
  });

  it('stops at fetch, before any session, when the answers cannot be read or belong to another story', async () => {
    for (const load of [() => { throw new Error('run not found'); }, () => ctx(2002)]) {
      const cfg = config();
      const f = fake({});
      const r = await startGenerateRun(input, cfg, 'generate', deps(f.run, { clarifications: load }));
      assert.equal(r.stoppedAt, 'fetch');
      assert.equal(attemptsOf(runDirOf(cfg, r), 'fetch')[0].error.code, 'clarifications');
      assert.equal(f.calls.length, 0, 'no session ran');
    }
  });
});

describe('Generate pipeline: failure and retry', () => {
  it('records a failed fetch with its error and logs, runs nothing after it, and retries only the fetch', async () => {
    const cfg = config();
    const f = fake({ fetch: [outcome(null, { ok: false })] });
    const r = await startGenerateRun(input, cfg, 'generate', deps(f.run));
    assert.equal(r.status, 'failed');
    assert.equal(r.runStatus, 'failed');
    assert.equal(r.stoppedAt, 'fetch');
    const dir = runDirOf(cfg, r);
    const [first] = attemptsOf(dir, 'fetch');
    assert.equal(first.status, 'failed');
    assert.ok(first.error?.message, 'the failure is recorded on the attempt');
    const attemptDir = path.join(dir, 'stages', 'fetch', 'attempts', first.attemptId);
    assert.ok(existsSync(path.join(attemptDir, 'error.json')) && existsSync(path.join(attemptDir, 'logs.json')));
    for (const later of STAGES.slice(1)) assert.equal(stageRecord(dir, later).status, 'pending', `${later} did not start`);
    assert.equal(f.calls.length, 1, 'no later session ran');
    // Review never sees a failed run.
    assert.deepEqual(listRuns(cfg.artifactRoot, STORY), []);
    assert.throws(() => loadRun(cfg.artifactRoot, STORY, r.runId!), (e: unknown) => e instanceof RunLoadError && /is not complete/.test((e as Error).message));

    const again = fake({ fetch: [fetchOk()], plan: [planOk()], design: [designOk()], review: [reviewOk()] });
    const done = await retryGenerateRun(STORY, r.runId!, cfg, 'generate', deps(again.run));
    assert.equal(done.status, 'complete', done.statusReasons.join('; '));
    assert.equal(done.runId, r.runId, 'the same run continues');
    const attempts = attemptsOf(dir, 'fetch');
    assert.equal(attempts.length, 2);
    assert.equal(attempts[0].status, 'failed', 'the failed attempt is kept');
    assert.ok(existsSync(path.join(attemptDir, 'error.json')), 'and so are its records');
    assert.equal(attempts[1].status, 'succeeded');
    assert.deepEqual(storyRuns(cfg), [r.runId], 'a retry never creates another run');
  });

  it('resumes at the failing stage: a failed plan retries the plan only, and fetch is never repeated', async () => {
    const cfg = config();
    const f = fake({ fetch: [fetchOk()], plan: [outcome(null, { ok: false })] });
    const r = await startGenerateRun(input, cfg, 'generate', deps(f.run));
    assert.equal(r.stoppedAt, 'plan');
    const dir = runDirOf(cfg, r);
    assert.equal(stageRecord(dir, 'fetch').status, 'completed');
    const fetchHash = stageRecord(dir, 'fetch').output.sha256;
    const fetchBytes = readFileSync(path.join(dir, 'stages', 'fetch', 'output.json'), 'utf8');

    const again = fake({ plan: [planOk()], design: [designOk()], review: [reviewOk()] });
    const done = await retryGenerateRun(STORY, r.runId!, cfg, 'generate', deps(again.run));
    assert.equal(done.status, 'complete', done.statusReasons.join('; '));
    assert.equal(again.count('fetch'), 0, 'Azure DevOps was not read again');
    assert.equal(attemptsOf(dir, 'fetch').length, 1);
    assert.equal(attemptsOf(dir, 'plan').length, 2);
    assert.equal(stageRecord(dir, 'fetch').output.sha256, fetchHash, 'the fetched story is the one that was saved');
    assert.equal(readFileSync(path.join(dir, 'stages', 'fetch', 'output.json'), 'utf8'), fetchBytes);
  });

  it('a failed test generation keeps every earlier stage and retries only that stage', async () => {
    const cfg = config();
    const bad = validDesign() as Json;
    bad.testCases[0].status = 'Passed';
    const f = fake({ fetch: [fetchOk()], plan: [planOk()], design: [outcome(bad), outcome(bad)] });
    const r = await startGenerateRun(input, cfg, 'generate', deps(f.run));
    assert.equal(r.status, 'invalid');
    assert.equal(r.runStatus, 'failed');
    assert.equal(r.stoppedAt, 'test_generation');
    const dir = runDirOf(cfg, r);
    for (const done of STAGES.slice(0, 4)) assert.equal(stageRecord(dir, done).status, 'completed', done);
    assert.equal(stageRecord(dir, 'test_generation').status, 'failed');
    assert.ok(!existsSync(path.join(dir, 'stages', 'test_generation', 'output.json')), 'no partial output is labelled complete');
    assert.deepEqual(listRuns(cfg.artifactRoot, STORY), []);

    const again = fake({ design: [designOk()], review: [reviewOk()] });
    const done = await retryGenerateRun(STORY, r.runId!, cfg, 'generate', deps(again.run));
    assert.equal(done.status, 'complete', done.statusReasons.join('; '));
    assert.deepEqual([again.count('fetch'), again.count('plan')], [0, 0]);
    for (const early of STAGES.slice(0, 4)) assert.equal(attemptsOf(dir, early).length, 1, `${early} was not run again`);
    assert.equal(attemptsOf(dir, 'test_generation').length, 2);
    assert.deepEqual(listRuns(cfg.artifactRoot, STORY).map((x) => x.runId), [r.runId]);
  });

  it('strict completion: a valid design with an invalid or failed review is a failed run, never reviewable', async () => {
    const cfg = config();
    const badReview = validReview() as Json;
    badReview.findings = 'not a list';
    const f = fake({ fetch: [fetchOk()], plan: [planOk()], design: [designOk()], review: [outcome(badReview)] });
    const r = await startGenerateRun(input, cfg, 'generate', deps(f.run));
    assert.notEqual(r.status, 'complete');
    assert.equal(r.runStatus, 'failed');
    assert.equal(r.stoppedAt, 'test_generation');
    assert.deepEqual(listRuns(cfg.artifactRoot, STORY), []);
    assert.throws(() => loadRun(cfg.artifactRoot, STORY, r.runId!), RunLoadError);
    // Open review findings are fine: the run completes with reasons and stays reviewable.
    const cfg2 = config();
    const withFindings = await startGenerateRun(input, cfg2, 'generate', deps(fake({ fetch: [fetchOk()], plan: [planOk()], design: [designOk()], review: [outcome(validReview([majorFinding]))] }).run));
    assert.equal(withFindings.runStatus, 'completed');
    assert.deepEqual(listRuns(cfg2.artifactRoot, STORY).map((x) => x.runId), [withFindings.runId]);
  });

  it('refuses a retry when a completed stage was changed or removed, and starts no session', async () => {
    const cfg = config();
    const bad = validDesign() as Json;
    bad.testCases[0].status = 'Passed';
    const r = await startGenerateRun(input, cfg, 'generate', deps(fake({ fetch: [fetchOk()], plan: [planOk()], design: [outcome(bad), outcome(bad)] }).run));
    const dir = runDirOf(cfg, r);
    const planOut = path.join(dir, 'stages', 'plan', 'output.json');
    const original = readFileSync(planOut, 'utf8');
    writeFileSync(planOut, original.replace(/"businessObjective"/, '"businessObjective2"'));
    const again = fake({ design: [designOk()], review: [reviewOk()] });
    await assert.rejects(retryGenerateRun(STORY, r.runId!, cfg, 'generate', deps(again.run)), (e: unknown) => e instanceof PipelineStoreError && /^upstream-/.test((e as PipelineStoreError).code));
    assert.equal(again.calls.length, 0, 'a damaged upstream stage blocks the retry before any session');
    // Nothing was repaired or rewritten.
    assert.equal(readFileSync(planOut, 'utf8').includes('businessObjective2'), true);
  });

  it('refuses to retry a complete run', async () => {
    const cfg = config();
    const r = await startGenerateRun(input, cfg, 'generate', deps(fake({ fetch: [fetchOk()], plan: [planOk()], design: [designOk()], review: [reviewOk()] }).run));
    const again = fake({});
    await assert.rejects(retryGenerateRun(STORY, r.runId!, cfg, 'generate', deps(again.run)), (e: unknown) => e instanceof PipelineStoreError && e.code === 'invalid-state');
    assert.equal(again.calls.length, 0);
  });

  it('refuses a second worker on the same run while one is working, and refuses another story\'s run ID', async () => {
    const cfg = config();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const slow = fake({ fetch: [fetchOk()], plan: [planOk()], design: [designOk()], review: [reviewOk()] }, { fetch: gate });
    let runId = '';
    const first = startGenerateRun(input, cfg, 'generate', deps(slow.run, { onRunCreated: (id: string) => { runId = id; } }));
    while (!runId || slow.calls.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    const other = fake({ fetch: [fetchOk()] });
    await assert.rejects(retryGenerateRun(STORY, runId, cfg, 'generate', deps(other.run)), (e: unknown) => e instanceof PipelineStoreError && e.code === 'busy');
    assert.equal(other.calls.length, 0);
    release();
    const done = await first;
    assert.equal(done.status, 'complete', done.statusReasons.join('; '));
    // A run ID belongs to its story: another story cannot reach it.
    await assert.rejects(retryGenerateRun(2002, runId, cfg, 'generate', deps(fake({}).run)), (e: unknown) => e instanceof PipelineStoreError);
  });
});

describe('Generate pipeline: missing information and answers', () => {
  const askRun = async (cfg = config()) => {
    const f = fake({ fetch: [fetchOk()], plan: [planOk({ questions: [QUESTION] })] });
    const r = await startGenerateRun(input, cfg, 'generate', deps(f.run));
    return { cfg, f, r };
  };

  it('saves the fetch, stops with plain-language questions, and never offers the run to Review', async () => {
    const { cfg, f, r } = await askRun();
    assert.equal(r.status, 'needs_input');
    assert.equal(r.runStatus, 'needs_input');
    assert.equal(r.stoppedAt, 'library_analysis');
    assert.equal(r.questions.length, 1);
    assert.equal(r.questions[0].questionId, 'Q-01');
    assert.equal(r.questions[0].question, QUESTION.question);
    assert.equal(f.count('design') + f.count('review'), 0, 'no test design was written without the answer');
    const dir = runDirOf(cfg, r);
    assert.equal(stageRecord(dir, 'fetch').status, 'completed');
    assert.equal(stageRecord(dir, 'plan').status, 'completed');
    assert.equal(stageRecord(dir, 'library_analysis').status, 'needs_input');
    for (const later of ['traceability', 'test_generation']) assert.equal(stageRecord(dir, later).status, 'pending');
    assert.deepEqual(listRuns(cfg.artifactRoot, STORY), []);
    assert.throws(() => loadRun(cfg.artifactRoot, STORY, r.runId!), (e: unknown) => e instanceof RunLoadError && /is not complete/.test((e as Error).message));
    assert.equal(listRuns(cfg.artifactRoot, STORY, { includeIncomplete: true })[0].runStatus, 'needs_input');
  });

  it('retries the plan with the answers, without fetching again, and then completes the run for Review', async () => {
    const { cfg, r } = await askRun();
    const dir = runDirOf(cfg, r);
    const fetchHash = stageRecord(dir, 'fetch').output.sha256;
    // Wrong answers are refused in plain words and change nothing.
    const untouched = fake({});
    await assert.rejects(retryGenerateRun(STORY, r.runId!, cfg, 'generate', deps(untouched.run), []), AnswerError);
    await assert.rejects(retryGenerateRun(STORY, r.runId!, cfg, 'generate', deps(untouched.run), [{ questionId: 'Q-09', answer: 'Yes.' }]), AnswerError);
    await assert.rejects(retryGenerateRun(STORY, r.runId!, cfg, 'generate', deps(untouched.run), [{ questionId: 'Q-01', answer: '   ' }]), AnswerError);
    assert.equal(untouched.calls.length, 0);
    assert.equal(attemptsOf(dir, 'plan').length, 1);

    const again = fake({ plan: [planOk({ questions: [] })], design: [designOk()], review: [reviewOk()] });
    const done = await retryGenerateRun(STORY, r.runId!, cfg, 'generate', deps(again.run), [{ questionId: 'Q-01', answer: 'Yes, print preview is in scope.' }]);
    assert.equal(done.status, 'complete', done.statusReasons.join('; '));
    assert.equal(done.runId, r.runId);
    assert.equal(again.count('fetch'), 0, 'the story was not fetched again');
    assert.equal(stageRecord(dir, 'fetch').output.sha256, fetchHash);
    assert.equal(attemptsOf(dir, 'fetch').length, 1);
    const planAttempts = attemptsOf(dir, 'plan');
    assert.equal(planAttempts.length, 2);
    assert.notEqual(planAttempts[1].reason, 'initial', 'the plan was written again');
    const recorded = JSON.parse(readFileSync(path.join(dir, planAttempts[1].input.path ?? planAttempts[1].input), 'utf8'));
    assert.ok(JSON.stringify(recorded).includes('print preview is in scope'), 'the answers are recorded with the attempt that used them');
    // The new plan and the design received the answers as data.
    const planPrompt = again.calls.find((c) => c.session?.stage === 'RequirementAnalysis')!.prompt;
    const designPrompt = again.calls.find((c) => c.session?.stage === 'TestGeneration')!.prompt;
    assert.ok(planPrompt.includes('print preview is in scope') && designPrompt.includes('print preview is in scope'));
    assert.equal(stageRecord(dir, 'library_analysis').status, 'completed');
    // Only now does Review see it.
    assert.deepEqual(listRuns(cfg.artifactRoot, STORY).map((x) => x.runId), [r.runId]);
    assert.equal(loadRun(cfg.artifactRoot, STORY, r.runId!).runId, r.runId);
  });

  it('once answers exist, further questions from the new plan are discarded and counted, never asked twice', async () => {
    const { cfg, r } = await askRun();
    const dir = runDirOf(cfg, r);
    const f = fake({ plan: [planOk({ questions: [{ ...QUESTION, questionId: 'Q-01', question: 'Which roles may print the widget?' }] })], design: [designOk()], review: [reviewOk()] });
    const second = await retryGenerateRun(STORY, r.runId!, cfg, 'generate', deps(f.run), [{ questionId: 'Q-01', answer: 'Everyone.' }]);
    assert.equal(second.status, 'complete', second.statusReasons.join('; '));
    assert.equal(stageData(dir, 'plan').questionsDiscarded, 1);
    assert.equal(attemptsOf(dir, 'plan').length, 2, 'the first plan attempt is kept');
    assert.equal(attemptsOf(dir, 'plan')[0].status, 'succeeded');
  });
});

describe('Generate pipeline: isolation', () => {
  it('a run belongs to its project and story: another story\'s folder is never read or written', async () => {
    const cfg = config();
    const r = await startGenerateRun(input, cfg, 'generate', deps(fake({ fetch: [fetchOk()], plan: [planOk()], design: [designOk()], review: [reviewOk()] }).run));
    assert.deepEqual(readdirSync(cfg.artifactRoot), [String(STORY)]);
    assert.deepEqual(listRuns(cfg.artifactRoot, 2002), []);
    assert.throws(() => loadRun(cfg.artifactRoot, 2002, r.runId!));
  });
});
