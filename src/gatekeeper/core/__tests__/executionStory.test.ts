// Execute "Create Execution Story": one tool-less session consolidates all approved cases into execution_plan.json. Synthetic runs only: no
// Azure DevOps, no Claude, no browser, no network.
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { EXECUTION_ID, ExecutionStoryService, PLAN_FILE, STORY_CONTEXT_FILE, checkDataValue, forgetStoryDrafts, validateStory, type StoryOutput } from '../execute/executionStory';
import { ExecutionStoryRunService } from '../execute/executionStoryRun';
import { ExecuteError, ExecuteStore } from '../execute/store';
import { loadRun } from '../publish/runs';
import { WorkspaceService } from '../publish/workspace';
import { SecretBox } from '../review/secrets';
import { ReviewService } from '../review/service';
import type { ClaudeRunOutcome, ClaudeRunRequest } from '../runtime/claude';
import { CANCELLED } from '../runtime/process';
import { loadConfig } from '../config';
import { TEST_TARGET_ENV } from './fixtures/target';
import { validDesign, validReview } from './fixtures/design';
import { outcome } from './fixtures/fakeClaude';
import { featureCaseFacts, validateFeatures } from '../execute/gherkin';
import { expectedResultId } from '../execute/playwrightPlan';
import { ACTOR, newRepo, RUN_A, STORY, writeRun } from './fixtures/publishFakes';

const SECRET = 'S3cret-Passw0rd-xyz';
const FIVE = ['execution_story', 'test_cases_covered', 'test_data_required', 'time_taken', 'tokens_used'];

afterEach(() => forgetStoryDrafts());

async function setup(o: { approve?: string[]; run?: (r: ClaudeRunRequest) => Promise<ClaudeRunOutcome> } = {}) {
  const repo = newRepo();
  const config = { ...repo.config, execution: loadConfig(TEST_TARGET_ENV, process.cwd()).execution };
  writeRun(config, RUN_A, { design: validDesign() as never, review: validReview([]) });
  const workspaces = new WorkspaceService(config);
  await workspaces.init(STORY, RUN_A, ACTOR);
  for (const id of o.approve ?? ['TC-001', 'TC-002']) {
    let w = workspaces.require(STORY, RUN_A);
    const c = w.cases.find((x) => x.localCaseId === id)!;
    await workspaces.markReady(STORY, RUN_A, { actor: ACTOR, expectedRevision: w.revision, localCaseId: id, expectedCaseRevision: c.revision });
    w = workspaces.require(STORY, RUN_A);
    await workspaces.approveCase(STORY, RUN_A, { actor: ACTOR, expectedRevision: w.revision, localCaseId: id, expectedCaseRevision: c.revision, expectedContentHash: c.contentHash });
  }
  const keyFile = path.join(config.artifactRoot, '..', 'story-test-key', 'review.key');
  const review = new ReviewService(config, { now: () => new Date('2026-03-01T00:00:00.000Z'), assertRunUsable: (s, r) => { loadRun(config.artifactRoot, s, r); }, readWorkspace: (s, r) => workspaces.read(s, r), secrets: new SecretBox(() => keyFile) });
  const requests: ClaudeRunRequest[] = [];
  let clock = Date.parse('2026-12-13T10:00:00.000Z');
  const service = new ExecutionStoryService(config, review, workspaces, {
    now: () => { clock += 500; return new Date(clock); }, executable: 'unused',
    run: async (r) => { requests.push(r); return (o.run ?? (async () => outcome(null, { ok: false })))(r); },
  });
  const stages: string[] = [];
  const progress = (signal?: AbortSignal) => ({ ...(signal ? { signal } : {}), stage: (s: string) => stages.push(s), log: () => undefined });
  const runDir = path.join(config.artifactRoot, String(STORY), RUN_A);
  const reqs = (id: string): string[] => workspaces.read(STORY, RUN_A)!.cases.find((c) => c.localCaseId === id)!.case.requirementIds;
  return { config, service, workspaces, review, requests, stages, progress, runDir, reqs, dir: path.join(runDir, 'execute') };
}

const instr = (order: number, ids: string[], reqs: string[], extra: Record<string, unknown> = {}) => ({ order, instruction: `Do step ${order} in the browser`, expected_result: `Result ${order} is shown`, test_case_ids: ids, requirement_ids: reqs, data_refs: [], ...extra });
const story = (s: Awaited<ReturnType<typeof setup>>, o: Record<string, unknown> = {}): StoryOutput => ({
  schemaVersion: 'gatekeeper-execution-story/1.0', storyId: STORY, generationRunId: RUN_A, title: 'Registry checks', summary: 'Checks the registry for the approved cases.',
  instructions: [instr(1, ['TC-001'], s.reqs('TC-001').slice(0, 1)), instr(2, ['TC-001', 'TC-002'], [])],
  test_data: [], ...o,
}) as StoryOutput;
const withUsage = (o: ClaudeRunOutcome, usage: unknown): ClaudeRunOutcome => ({ ...o, result: { ...o.result!, usage } as never });
const storyDirs = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir).filter((n) => EXECUTION_ID.test(n)) : []);
const walk = (d: string): string[] => (existsSync(d) ? readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)])) : []);
const outside = (runDir: string): string[] => walk(runDir).filter((f) => !f.includes(`${path.sep}execute${path.sep}`)).map((f) => path.relative(runDir, f)).sort();

describe('Create Execution Story: generation and the single artifact', () => {
  it('saves exactly five top-level fields when coverage is complete and no data is missing, with provider tokens and measured time', async () => {
    let t!: Awaited<ReturnType<typeof setup>>;
    t = await setup({ run: async () => withUsage(outcome(story(t)), { inputTokens: 1200, outputTokens: 800, thinkingTokens: null, cacheCreationInputTokens: null, cacheReadInputTokens: 50 }) });
    const before = outside(t.runDir);
    const r = await t.service.generate({ storyId: STORY, runId: RUN_A, progress: t.progress() });
    assert.equal(r.status, "succeeded", JSON.stringify(r));
    assert.equal(r.state, 'complete');
    assert.match(r.executionId!, EXECUTION_ID);
    // exactly one folder with the story and the record of what it was made with
    assert.deepEqual(storyDirs(t.dir), [r.executionId]);
    assert.deepEqual(readdirSync(path.join(t.dir, r.executionId!)).sort(), [PLAN_FILE, STORY_CONTEXT_FILE].sort());
    const file = JSON.parse(readFileSync(path.join(t.dir, r.executionId!, PLAN_FILE), 'utf8'));
    assert.deepEqual(Object.keys(file).sort(), FIVE);
    assert.deepEqual(file.tokens_used, { input_tokens: 1200, output_tokens: 800, thinking_tokens: null, cache_creation_input_tokens: null, cache_read_input_tokens: 50 });
    assert.ok(Number.isInteger(file.time_taken) && file.time_taken > 0);
    assert.equal(file.execution_story.environment, 'devtest');
    assert.equal(file.execution_story.instructions.length, 2);
    // coverage is derived by the backend from the instructions
    assert.deepEqual(file.test_cases_covered.map((c: { test_case_id: string }) => c.test_case_id), ['TC-001', 'TC-002']);
    assert.deepEqual(file.test_cases_covered[0].instruction_orders, [1, 2]);
    assert.deepEqual(file.test_cases_covered[1].instruction_orders, [2]);
    assert.deepEqual(file.test_data_required, []);
    // nothing else is created or changed in the run; real progress steps were reported
    assert.deepEqual(outside(t.runDir), before);
    assert.equal(t.stages.length, 5);
    assert.match(t.stages[2], /^Execution story 3\/5: Writing the execution story/);
    // the Playwright workflow's store is not affected by the new folder
    const store = new ExecuteStore(t.config);
    assert.equal(store.readState(STORY, RUN_A), null);
    assert.deepEqual(store.runIds(STORY, RUN_A), []);
    assert.deepEqual(store.attemptIds(STORY, RUN_A), []);
    // it can be read back
    assert.equal(t.service.read(STORY, RUN_A, r.executionId!).status, 'complete');
  });

  it('reports tokens as null when the provider reported none (never estimated or zero)', async () => {
    let t!: Awaited<ReturnType<typeof setup>>;
    t = await setup({ run: async () => outcome(story(t)) });
    const r = await t.service.generate({ storyId: STORY, runId: RUN_A, progress: t.progress() });
    assert.equal(JSON.parse(readFileSync(path.join(t.dir, r.executionId!, PLAN_FILE), 'utf8')).tokens_used, null);
  });

  it('gives the session every approved case with its steps and expected results, no tools, and no unapproved case', async () => {
    let t!: Awaited<ReturnType<typeof setup>>;
    t = await setup({ run: async () => outcome(story(t, { instructions: [instr(1, ['TC-001'], [])] })) });
    await t.service.generate({ storyId: STORY, runId: RUN_A, progress: t.progress() });
    const req = t.requests[0];
    assert.equal(req.toolProfile, 'none');
    assert.equal(req.session?.stage, 'ExecutionStory');
    const k = t.workspaces.read(STORY, RUN_A)!.cases;
    for (const id of ['TC-001', 'TC-002']) {
      assert.ok(req.prompt.includes(`"localCaseId": "${id}"`), `${id} is in the prompt`);
      for (const s of k.find((c) => c.localCaseId === id)!.case.steps) assert.ok(req.prompt.includes(s.action.replace(/</g, '\\u003c')), `a step of ${id} is in the prompt`);
    }
    const unapproved = k.map((c) => c.localCaseId).filter((id) => !['TC-001', 'TC-002'].includes(id));
    for (const id of unapproved) assert.ok(!req.prompt.includes(`"localCaseId": "${id}"`), `${id} is not approved and not sent`);
  });

  it('does not finalize when an approved case is not covered, and writes nothing', async () => {
    let t!: Awaited<ReturnType<typeof setup>>;
    t = await setup({ run: async () => outcome(story(t, { instructions: [instr(1, ['TC-001'], [])] })) });
    const r = await t.service.generate({ storyId: STORY, runId: RUN_A, progress: t.progress() });
    assert.equal(r.status, 'failed');
    assert.equal(r.failure?.kind, 'incomplete-coverage');
    assert.ok(r.issues.some((i) => /TC-002/.test(i)));
    assert.deepEqual(storyDirs(t.dir), []);
    assert.equal(existsSync(t.dir), false, 'no execute folder is created by a refused story');
  });

  describe('Gherkin features', () => {
    const featuresFor = (t: Awaited<ReturnType<typeof setup>>, over: (f: Array<Record<string, any>>) => void = () => undefined) => {
      const facts = featureCaseFacts(t.workspaces.read(STORY, RUN_A)!.cases.filter((c) => ['TC-001', 'TC-002'].includes(c.localCaseId)));
      const scenario = (c: { localCaseId: string; title: string; expectedResultIds: string[] }) => ({
        case_id: c.localCaseId, title: c.title, status: 'covered', reason: null, given: ['the application is open'], when: ['the user opens the widget page'],
        then: c.expectedResultIds.map((id) => ({ text: `the widget shows readable text (${id})`, expected_result_ids: [id] })),
      });
      const f: Array<Record<string, any>> = [{ file: 'widgets', name: 'Widgets', description: null, scenarios: facts.map(scenario) }];
      over(f);
      return f;
    };

    it('saves the features beside the unchanged instructions, and the Stage 1 rendering works on what was saved', async () => {
      let t!: Awaited<ReturnType<typeof setup>>;
      t = await setup({ run: async () => outcome(story(t, { features: featuresFor(t) })) });
      const r = await t.service.generate({ storyId: STORY, runId: RUN_A, progress: t.progress() });
      assert.equal(r.status, 'succeeded', JSON.stringify(r));
      const file = JSON.parse(readFileSync(path.join(t.dir, r.executionId!, PLAN_FILE), 'utf8'));
      assert.deepEqual(Object.keys(file).sort(), [...FIVE, 'features'].sort());
      assert.equal(file.execution_story.instructions.length, 2, 'the instructions are kept');
      assert.deepEqual(readdirSync(path.join(t.dir, r.executionId!)).sort(), [PLAN_FILE, STORY_CONTEXT_FILE].sort(), 'no feature file is stored');
      const view = t.service.read(STORY, RUN_A, r.executionId!);
      assert.equal(view.features?.[0].scenarios.length, 2);
      const facts = featureCaseFacts(t.workspaces.read(STORY, RUN_A)!.cases.filter((c) => ['TC-001', 'TC-002'].includes(c.localCaseId)));
      assert.deepEqual(validateFeatures(view.features!, facts), []);
    });

    it('keeps the features in the draft while data is missing and saves them with the story', async () => {
      let t!: Awaited<ReturnType<typeof setup>>;
      t = await setup({ run: async () => outcome(story(t, { features: featuresFor(t), test_data: [{ name: 'Visit ID', description: 'A synthetic visit', test_case_ids: ['TC-001'], kind: 'identifier' }] })) });
      const r = await t.service.generate({ storyId: STORY, runId: RUN_A, progress: t.progress() });
      assert.equal(r.state, 'needs-data');
      assert.equal(t.service.read(STORY, RUN_A, r.executionId!).features?.length, 1);
      t.service.supplyData({ storyId: STORY, runId: RUN_A, executionId: r.executionId!, values: [{ name: 'Visit ID', value: 'MRN: SEED-1 Visit ID: 975179093' }] });
      const file = JSON.parse(readFileSync(path.join(t.dir, r.executionId!, PLAN_FILE), 'utf8'));
      assert.equal(file.features[0].file, 'widgets');
    });

    it('refuses features that omit, repeat or invent an expected-result ID or leave a case out, and saves nothing', async () => {
      const bad: Array<[string, (f: Array<Record<string, any>>) => void, RegExp]> = [
        ['an omitted expected result', (f) => { f[0].scenarios[0].then = []; }, /TC-001\.S2 is not covered|no Then step/],
        ['a repeated expected result', (f) => { f[0].scenarios[0].then.push({ text: 'again', expected_result_ids: ['TC-001.S2'] }); }, /appears 2 times/],
        ['an invented expected result', (f) => { f[0].scenarios[0].then[0].expected_result_ids.push('TC-001.S9'); }, /TC-001\.S9 is not an expected result/],
        ['another case\'s expected result', (f) => { f[0].scenarios[0].then[0].expected_result_ids.push('TC-002.S2'); }, /TC-002\.S2 is not an expected result/],
        ['a missing case', (f) => { f[0].scenarios.pop(); }, /TC-002 is not in any feature/],
        ['a case in two scenarios', (f) => { f[0].scenarios.push({ ...f[0].scenarios[0] }); }, /TC-001 is in 2 scenarios/],
      ];
      for (const [name, change, expected] of bad) {
        let t!: Awaited<ReturnType<typeof setup>>;
        t = await setup({ run: async () => outcome(story(t, { features: featuresFor(t, change) })) });
        const r = await t.service.generate({ storyId: STORY, runId: RUN_A, progress: t.progress() });
        assert.equal(r.status, 'failed', name);
        assert.equal(r.failure?.kind, 'invalid-features', name);
        assert.ok(r.issues.some((i) => expected.test(i)), `${name}: ${r.issues.join(' | ')}`);
        assert.deepEqual(storyDirs(t.dir), [], name);
        assert.equal(existsSync(t.dir), false, `${name}: nothing is written`);
      }
    });

    it('accepts an unresolved case with its reason, and refuses credential-like wording', async () => {
      let t!: Awaited<ReturnType<typeof setup>>;
      t = await setup({ run: async () => outcome(story(t, { features: featuresFor(t, (f) => { Object.assign(f[0].scenarios[1], { status: 'unresolved', reason: 'The behaviour is not described in the approved case.', given: [], when: [], then: [] }); }) })) });
      assert.equal((await t.service.generate({ storyId: STORY, runId: RUN_A, progress: t.progress() })).status, 'succeeded');
      let u!: Awaited<ReturnType<typeof setup>>;
      u = await setup({ run: async () => outcome(story(u, { features: featuresFor(u, (f) => { f[0].scenarios[0].when = [`signs in with password=${SECRET}`]; }) })) });
      const r = await u.service.generate({ storyId: STORY, runId: RUN_A, progress: u.progress() });
      assert.equal(r.failure?.kind, 'invalid-features');
      assert.ok(!JSON.stringify(r).includes(SECRET), 'the credential is never repeated');
    });

    it('still saves a story without features, as before, and says so', async () => {
      let t!: Awaited<ReturnType<typeof setup>>;
      t = await setup({ run: async () => outcome(story(t)) });
      const logs: string[] = [];
      const r = await t.service.generate({ storyId: STORY, runId: RUN_A, progress: { ...t.progress(), log: (m: string) => { logs.push(m); } } });
      assert.equal(r.status, 'succeeded');
      assert.deepEqual(Object.keys(JSON.parse(readFileSync(path.join(t.dir, r.executionId!, PLAN_FILE), 'utf8'))).sort(), FIVE);
      assert.ok(logs.some((l) => /returned no Gherkin feature files/.test(l)));
    });

    it('asks the session for features: the schema and the skill carry the rules, and instructions are still required', async () => {
      let t!: Awaited<ReturnType<typeof setup>>;
      t = await setup({ run: async () => outcome(story(t)) });
      await t.service.generate({ storyId: STORY, runId: RUN_A, progress: t.progress() });
      const req = t.requests[0];
      assert.match(JSON.stringify(req.jsonSchema), /"features"/);
      assert.deepEqual((req.jsonSchema as { required: string[] }).required.includes('instructions'), true);
      assert.match(req.prompt, /`features`: the same approved cases as Gherkin/);
      assert.match(req.prompt, /Exactly one scenario per approved case/);
      assert.match(req.prompt, /\.S<step number>/);
      assert.equal(req.toolProfile, 'none');
    });

    it('derives expected-result IDs exactly as the plan does', () => {
      const steps = [{ expectedResult: '' }, { expectedResult: 'a' }, { expectedResult: '  ' }, { expectedResult: 'b' }];
      const facts = featureCaseFacts([{ localCaseId: 'TC-007', case: { title: 't', steps } }]);
      assert.deepEqual(facts[0].expectedResultIds, [expectedResultId('TC-007', 2), expectedResultId('TC-007', 4)]);
    });
  });

  it('refuses a story that names a case that is not approved, wrong IDs and gaps in the numbering', async () => {
    let t!: Awaited<ReturnType<typeof setup>>;
    t = await setup({ run: async () => outcome(story(t, { instructions: [instr(1, ['TC-001', 'TC-002', 'TC-003'], []), instr(3, ['TC-001'], ['REQ-999'])] })) });
    const r = await t.service.generate({ storyId: STORY, runId: RUN_A, progress: t.progress() });
    assert.equal(r.status, 'failed');
    const text = r.issues.join(' | ');
    assert.match(text, /TC-003, which is not an approved case/);
    assert.match(text, /REQ-999/);
    assert.match(text, /without gaps/);
    assert.deepEqual(storyDirs(t.dir), []);
  });

  it('fails without writing on a session failure, a malformed output and a credential-like story text', async () => {
    const failed = await setup({ run: async () => outcome(null, { ok: false, kind: 'timeout' }) });
    const a = await failed.service.generate({ storyId: STORY, runId: RUN_A, progress: failed.progress() });
    assert.equal(a.status, 'failed');
    assert.equal(a.failure?.kind, 'session');
    const bad = await setup({ run: async () => outcome({ title: 'x' }) });
    const b = await bad.service.generate({ storyId: STORY, runId: RUN_A, progress: bad.progress() });
    assert.equal(b.failure?.kind, 'invalid-output');
    let t!: Awaited<ReturnType<typeof setup>>;
    t = await setup({ run: async () => outcome(story(t, { instructions: [instr(1, ['TC-001', 'TC-002'], [], { instruction: `Sign in with password=${SECRET}` })] })) });
    const c = await t.service.generate({ storyId: STORY, runId: RUN_A, progress: t.progress() });
    assert.equal(c.status, 'failed');
    assert.ok(!JSON.stringify(c).includes(SECRET), 'the refusal never repeats the text');
    for (const x of [failed, bad, t]) assert.deepEqual(storyDirs(x.dir), []);
  });

  it('cancellation stops before anything is saved', async () => {
    const ac = new AbortController();
    const t = await setup({ run: async () => { ac.abort(); return outcome(null, { ok: false, kind: 'cancelled', message: CANCELLED }); } });
    const r = await t.service.generate({ storyId: STORY, runId: RUN_A, progress: t.progress(ac.signal) });
    assert.equal(r.status, 'cancelled');
    assert.deepEqual(storyDirs(t.dir), []);
  });

  it('refuses to start without approved cases, and reports the approved count only', async () => {
    const t = await setup({ approve: [] });
    assert.throws(() => t.service.preflight(STORY, RUN_A), (e) => e instanceof ExecuteError && /no approved test cases/.test(e.message));
    const ok = await setup();
    assert.equal(ok.service.preflight(STORY, RUN_A).approved, 2);
    assert.deepEqual(ok.service.overview(STORY, RUN_A), { approvedCases: 2, stories: [] });
  });
});

describe('Create Execution Story: Review clarifications', () => {
  /** A gap of the run that applies to the approved cases (general, or naming TC-001). */
  const applicable = (t: Awaited<ReturnType<typeof setup>>) => t.review.view(STORY, RUN_A).gaps.find((g) => g.affectedCaseIds.length === 0 || g.affectedCaseIds.includes('TC-001'))!;
  const answer = async (t: Awaited<ReturnType<typeof setup>>, gapId: string, text: string) => {
    await t.review.answerGap(STORY, RUN_A, { actor: ACTOR, expectedRevision: t.review.view(STORY, RUN_A).gapsRevision, gapId, answer: text });
  };

  it('makes the story with the answers that apply, records them beside it, and is stale (and refused) once they change', async () => {
    let t!: Awaited<ReturnType<typeof setup>>;
    t = await setup({ run: async () => outcome(story(t)) });
    const gapId = applicable(t).gapId;
    await answer(t, gapId, 'Confirmed by the owner.');
    const r = await t.service.generate({ storyId: STORY, runId: RUN_A, progress: t.progress() });
    assert.equal(r.state, 'complete', JSON.stringify(r));
    assert.match(t.requests[0].prompt, /REVIEW_CLARIFICATIONS/);
    assert.ok(t.requests[0].prompt.includes('Confirmed by the owner.'));
    assert.deepEqual(readdirSync(path.join(t.dir, r.executionId!)).sort(), [PLAN_FILE, STORY_CONTEXT_FILE].sort());
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(path.join(t.dir, r.executionId!, PLAN_FILE), 'utf8'))).sort(), FIVE, 'the story file keeps its five fields');
    const runner = new ExecutionStoryRunService(t.config, t.service);
    let s = t.service.read(STORY, RUN_A, r.executionId!);
    assert.equal(s.clarifications!.status.stale, false);
    assert.ok(s.clarifications!.status.gapIds.includes(gapId));
    assert.equal(runner.preflight(STORY, RUN_A, r.executionId!).executionId, r.executionId);

    await answer(t, gapId, 'Changed by the owner.');
    s = t.service.read(STORY, RUN_A, r.executionId!);
    assert.equal(s.clarifications!.status.stale, true);
    assert.deepEqual(s.clarifications!.status.changedGapIds, [gapId]);
    assert.equal(s.clarifications!.context!.items.find((i) => i.gapId === gapId)!.answer, 'Confirmed by the owner.', 'the record keeps what the story was made with');
    assert.throws(() => runner.preflight(STORY, RUN_A, r.executionId!), (e) => e instanceof ExecuteError && e.code === 'invalid-state' && e.message.includes(gapId));
    await answer(t, gapId, 'Confirmed by the owner.');
    assert.equal(t.service.read(STORY, RUN_A, r.executionId!).clarifications!.status.stale, false, 'the same answer again is current');
  });

  it('a story made without answers is stale once an answer applies', async () => {
    let t!: Awaited<ReturnType<typeof setup>>;
    t = await setup({ run: async () => outcome(story(t)) });
    const r = await t.service.generate({ storyId: STORY, runId: RUN_A, progress: t.progress() });
    assert.doesNotMatch(t.requests[0].prompt, /REVIEW_CLARIFICATIONS/);
    assert.equal(t.service.read(STORY, RUN_A, r.executionId!).clarifications!.status.stale, false);
    await answer(t, applicable(t).gapId, 'Confirmed by the owner.');
    const s = t.service.read(STORY, RUN_A, r.executionId!).clarifications!.status;
    assert.equal(s.stale, true);
    assert.match(s.reason ?? '', /made without them/);
  });
});

describe('Create Execution Story: project knowledge', () => {
  it('gives the session every registered knowledge file, binds their hashes, and is stale (and refused) once a file changes', async () => {
    let t!: Awaited<ReturnType<typeof setup>>;
    t = await setup({ run: async () => outcome(story(t)) });
    const r = await t.service.generate({ storyId: STORY, runId: RUN_A, progress: t.progress() });
    const prompt = t.requests[0].prompt;
    assert.match(prompt, /PROJECT_KNOWLEDGE/);
    const files = [...t.config.project.knowledge.execution, ...t.config.project.knowledge.analysis];
    assert.ok(files.length > 0);
    for (const k of files) assert.ok(prompt.includes(`"source": "${k.path}"`), `${k.path} is in the prompt`);
    const record = JSON.parse(readFileSync(path.join(t.dir, r.executionId!, STORY_CONTEXT_FILE), 'utf8'));
    assert.deepEqual(record.knowledge.files.map((f: { source: string }) => f.source).sort(), [...new Set(files.map((k) => k.path))].sort());
    assert.ok(!JSON.stringify(record).includes(readFileSync(files[0].absolute, 'utf8').slice(0, 200)), 'the record holds hashes, never the text');
    assert.equal(t.service.read(STORY, RUN_A, r.executionId!).knowledge!.stale, false);

    // The same story read by a Workspace whose first knowledge file has another hash: stale, and every use is refused.
    const k0 = t.config.project.knowledge.execution[0];
    const changed = { ...t.config, project: { ...t.config.project, knowledge: { ...t.config.project.knowledge, execution: [{ ...k0, sha256: 'f'.repeat(64) }, ...t.config.project.knowledge.execution.slice(1)] } } };
    const later = new ExecutionStoryService(changed, t.review, t.workspaces);
    const s = later.read(STORY, RUN_A, r.executionId!);
    assert.equal(s.knowledge!.stale, true);
    assert.deepEqual(s.knowledge!.changed, [k0.path]);
    assert.throws(() => new ExecutionStoryRunService(changed, later).preflight(STORY, RUN_A, r.executionId!), (e) => e instanceof ExecuteError && e.message.includes('Project knowledge changed') && e.message.includes(k0.path));
  });
});

describe('Create Execution Story: test data is collected in Execute and owned by the story', () => {
  const dataOut = (s: Awaited<ReturnType<typeof setup>>) => story(s, {
    instructions: [instr(1, ['TC-001'], [], { data_refs: ['Visit ID'] }), instr(2, ['TC-002'], [], { data_refs: ['Login password'] })],
    test_data: [
      { name: 'Visit ID', description: 'A synthetic visit to open', test_case_ids: ['TC-001'], kind: 'identifier' },
      { name: 'Login password', description: 'The account password', test_case_ids: ['TC-002'], kind: 'credential' },
    ],
  });

  it('holds the draft in memory while data is missing, writes nothing, then saves once the identifier is supplied; credentials are never collected', async () => {
    let t!: Awaited<ReturnType<typeof setup>>;
    t = await setup({ run: async () => outcome(dataOut(t)) });
    const before = outside(t.runDir);
    const r = await t.service.generate({ storyId: STORY, runId: RUN_A, progress: t.progress() });
    assert.equal(r.state, 'needs-data');
    assert.deepEqual(storyDirs(t.dir), [], 'nothing is written while data is missing');
    const draft = t.service.read(STORY, RUN_A, r.executionId!);
    assert.equal(draft.status, 'needs-data');
    assert.deepEqual(draft.test_data_required.map((d) => [d.name, d.status, d.value]), [['Visit ID', 'missing', null], ['Login password', 'withheld', null]]);
    assert.deepEqual(t.service.overview(STORY, RUN_A).stories, [{ executionId: r.executionId, status: 'needs-data' }]);

    // refused values never repeat the value and change nothing
    const refuse = (name: string, value: string) => assert.throws(() => t.service.supplyData({ storyId: STORY, runId: RUN_A, executionId: r.executionId!, values: [{ name, value }] }), (e) => e instanceof ExecuteError && !e.message.includes(value) && e.code === 'invalid-input');
    refuse('Login password', SECRET);
    refuse('Visit ID', `password=${SECRET}`);
    refuse('Visit ID', 'https://example.com/chart/1');
    refuse('Visit ID', 'tester@example.com');
    refuse('Visit ID', 'a"b');
    refuse('Visit ID', '   ');
    refuse('Other', 'zz9');
    assert.deepEqual(storyDirs(t.dir), []);

    const done = t.service.supplyData({ storyId: STORY, runId: RUN_A, executionId: r.executionId!, values: [{ name: 'visit id', value: 'MRN: SEED-881841619 Visit ID: 975179093' }] });
    assert.equal(done.status, 'complete');
    assert.deepEqual(storyDirs(t.dir), [r.executionId]);
    const text = readFileSync(path.join(t.dir, r.executionId!, PLAN_FILE), 'utf8');
    const file = JSON.parse(text);
    assert.deepEqual(Object.keys(file).sort(), FIVE);
    assert.deepEqual(file.test_data_required.map((d: { name: string; status: string; value: string | null }) => [d.name, d.status, d.value]), [['Visit ID', 'supplied', 'MRN: SEED-881841619 Visit ID: 975179093'], ['Login password', 'withheld', null]]);
    assert.ok(!text.includes(SECRET));
    // the story's data is its own: nothing was written to Review, and no other artifact appeared
    assert.deepEqual(outside(t.runDir), before);
    assert.ok(!existsSync(path.join(t.runDir, 'review', 'gaps.json')));
    // saved stories are never changed or replaced
    assert.throws(() => t.service.supplyData({ storyId: STORY, runId: RUN_A, executionId: r.executionId!, values: [{ name: 'Visit ID', value: '1' }] }), /already saved/);
    assert.throws(() => t.service.supplyData({ storyId: STORY, runId: RUN_A, executionId: r.executionId!, values: [{ name: 'Login password', value: 'x' }] }), /already saved/);
  });

  it('a draft is lost on restart: it is not found, and nothing was saved', async () => {
    let t!: Awaited<ReturnType<typeof setup>>;
    t = await setup({ run: async () => outcome(dataOut(t)) });
    const r = await t.service.generate({ storyId: STORY, runId: RUN_A, progress: t.progress() });
    forgetStoryDrafts();
    assert.throws(() => t.service.read(STORY, RUN_A, r.executionId!), (e) => e instanceof ExecuteError && e.code === 'not-found');
    assert.throws(() => t.service.supplyData({ storyId: STORY, runId: RUN_A, executionId: r.executionId!, values: [{ name: 'Visit ID', value: '1' }] }), (e) => e instanceof ExecuteError && e.code === 'not-found');
  });

  it('a credential credential-only story saves at once, with the credential withheld and no value', async () => {
    let t!: Awaited<ReturnType<typeof setup>>;
    t = await setup({ run: async () => outcome(story(t, { test_data: [{ name: 'Login password', description: 'The account password', test_case_ids: ['TC-001'], kind: 'credential' }] })) });
    const r = await t.service.generate({ storyId: STORY, runId: RUN_A, progress: t.progress() });
    assert.equal(r.state, 'complete');
    const file = JSON.parse(readFileSync(path.join(t.dir, r.executionId!, PLAN_FILE), 'utf8'));
    assert.deepEqual(file.test_data_required.map((d: { status: string; value: unknown }) => [d.status, d.value]), [['withheld', null]]);
  });

  it('validates values: free text with spaces is allowed; quotes, addresses, e-mail and credentials are not', () => {
    assert.equal(checkDataValue('Visit', ' MRN: SEED-881841619 Visit ID: 975179093 '), 'MRN: SEED-881841619 Visit ID: 975179093');
    assert.equal(checkDataValue('N', '9'.repeat(30)), '9'.repeat(30));
    for (const bad of ['', 'x'.repeat(501), '<b>', "it's", 'a@b.co', 'see https://x.test/', 'token=abc123456789', '`x`', 'tab\tx']) assert.throws(() => checkDataValue('N', bad), ExecuteError, bad);
  });
});

describe('Create Execution Story: validateStory', () => {
  const cases = [{ localCaseId: 'TC-001', title: 'One', requirementIds: ['REQ-001'] }, { localCaseId: 'TC-002', title: 'Two', requirementIds: [] }];
  const base = (o: Partial<StoryOutput> = {}): StoryOutput => ({ schemaVersion: 'gatekeeper-execution-story/1.0', storyId: STORY, generationRunId: RUN_A, title: 't', summary: 's', instructions: [instr(1, ['TC-001', 'TC-002'], ['REQ-001'])], test_data: [], ...o }) as StoryOutput;
  it('accepts full coverage and derives the covered list with traceability', () => {
    const v = validateStory(base(), STORY, RUN_A, cases);
    assert.deepEqual(v.issues, []);
    assert.deepEqual(v.covered, [{ test_case_id: 'TC-001', title: 'One', requirement_ids: ['REQ-001'], instruction_orders: [1] }, { test_case_id: 'TC-002', title: 'Two', requirement_ids: [], instruction_orders: [1] }]);
  });
  it('refuses a wrong story or run, an unlisted data reference and duplicate data names', () => {
    const v = validateStory(base({ storyId: STORY + 1, generationRunId: 'x', instructions: [instr(1, ['TC-001', 'TC-002'], [], { data_refs: ['Ghost'] })], test_data: [{ name: 'A', description: 'd', test_case_ids: ['TC-001'], kind: 'identifier' }, { name: 'a', description: 'd', test_case_ids: ['TC-001'], kind: 'identifier' }] }), STORY, RUN_A, cases);
    const text = v.issues.join(' | ');
    assert.match(text, /storyId/);
    assert.match(text, /generationRunId/);
    assert.match(text, /"Ghost"/);
    assert.match(text, /listed more than once/);
  });
});
