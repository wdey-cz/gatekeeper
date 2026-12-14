import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { FAKE_PAT } from '../../../utils/ado/__tests__/fakeAdo';
import { inspectArtifacts } from '../../compatibility/inspect';
import { loadConfig } from '../config';
import { buildTraceability, readCoverageFile, refMatch, type CoverageFileView } from '../output/traceability';
import type { AnalyzeDeps } from '../analyze';
import { generateForStory, TRACEABILITY_STAGE_LABEL } from '../pipeline';
import type { ClaudeRunOutcome, ClaudeRunRequest } from '../runtime/claude';
import { Analysis } from '../schemas/analysis';
import { Review } from '../schemas/review';
import { TestDesign } from '../schemas/testDesign';
import { majorFinding, testCase, validDesign, validReview } from './fixtures/design';
import { syntheticToolCalls, validAnalysis } from './fixtures/synthetic';
import { TEST_PLAN, TEST_TARGET, TEST_TARGET_ENV } from './fixtures/target';
import { adaptLegacyScript, stageData } from './fixtures/publishFakes';

type Json = Record<string, any>;
const AC = 'Microsoft.VSTS.Common.AcceptanceCriteria';
const sha = (b: string | Buffer): string => createHash('sha256').update(b).digest('hex');
const pct = (n: number, d: number): number | null => (d === 0 ? null : Math.round((n / d) * 1000) / 10);

interface Opts { analysis?: (a: Json) => void; design?: (d: Json) => void; review?: null | ((r: Json) => void); manifest?: Json; coverage?: CoverageFileView | null }
function build(o: Opts = {}): Json {
  const a = validAnalysis() as Json; o.analysis?.(a);
  const d = validDesign() as Json; o.design?.(d);
  const rv = validReview() as Json; if (o.review) o.review(rv);
  return buildTraceability({
    project: 'sm1', storyId: 1001, runId: '20260101T000000Z-aaaaaa', recordedAt: '2026-01-01T00:00:00.000Z',
    analysis: Analysis.parse(a), design: TestDesign.parse(d), review: o.review === null ? null : Review.parse(rv),
    manifest: o.manifest ?? { stages: { generate: { coverageRules: 2 } } }, coverage: o.coverage ?? null, inputs: {},
  });
}
const target = (r: Json, id: string): Json => r.targets.find((t: Json) => t.targetId === id);
const caseRow = (r: Json, id: string): Json => r.cases.find((c: Json) => c.localCaseId === id);
const claim = (d: Json, id: string, status: string): void => { d.coverage.find((c: Json) => c.targetId === id).status = status; };
const verdict = (r: Json, id: string, status: string): void => { r.coverageVerdicts.find((c: Json) => c.targetId === id).status = status; };
const tc = (d: Json, id: string): Json => d.testCases.find((c: Json) => c.localCaseId === id);

describe('Stage 3 traceability classification', () => {
  it('classifies the synthetic run conservatively and computes counts and percentages', () => {
    const r = build();
    assert.deepEqual(r.targets.map((t: Json) => [t.targetId, t.coverageClass]), [
      ['SCN-01', 'full'], ['SCN-02', 'review'], ['REQ-001', 'full'], ['REQ-002', 'full'], ['REQ-003', 'review'],
    ]);
    assert.deepEqual(target(r, 'SCN-02').reasons, ['review-finding'], 'an open review finding on the target blocks full');
    assert.deepEqual([...target(r, 'REQ-003').reasons].sort(), ['assumption-only', 'requirement-not-explicit']);
    assert.deepEqual(r.summary.counts, { full: 3, partial: 0, uncovered: 0, review: 2 });
    assert.deepEqual(r.summary.percent, { full: 60, fullOrPartial: 60, uncovered: 0, needsReview: 40 });
    assert.equal(target(r, 'SCN-01').uncertain, false);
    assert.equal(target(r, 'REQ-003').uncertain, true);
    assert.equal(r.basis.ruleSet, 'traceability-1');
    assert.match(r.basis.note, /not proof/);
  });

  it('a declared link alone is not full: corroborating source references are required', () => {
    const r = build({ design: (d) => { tc(d, 'TC-004').sourceRefs = []; } });
    assert.equal(target(r, 'REQ-002').coverageClass, 'review');
    assert.deepEqual(target(r, 'REQ-002').reasons, ['source-refs-uncorroborated']);
    assert.equal(target(r, 'REQ-002').cases[0].basis, 'declared');
    const other = build({ design: (d) => { tc(d, 'TC-004').sourceRefs = [{ workItemId: 1001, field: 'Comment', section: null, commentId: 999 }]; } });
    assert.equal(target(other, 'REQ-002').coverageClass, 'review', 'a different comment does not corroborate');
    const wrongSection = build({ design: (d) => { tc(d, 'TC-001').sourceRefs = [{ workItemId: 1001, field: AC, section: 'Scenario 2', commentId: null }]; tc(d, 'TC-002').sourceRefs = []; } });
    assert.equal(target(wrongSection, 'SCN-01').coverageClass, 'review', 'a different section does not corroborate');
  });

  it('requires a target with source references and a step with an expected result', () => {
    assert.deepEqual(target(build({ analysis: (a) => { a.requirements[1].sourceRefs = []; } }), 'REQ-002').reasons, ['no-target-source-refs']);
    const noExpected = build({ design: (d) => { for (const s of tc(d, 'TC-004').steps) s.expectedResult = ' '; } });
    assert.equal(target(noExpected, 'REQ-002').coverageClass, 'review');
    assert.deepEqual(target(noExpected, 'REQ-002').reasons, ['no-expected-results']);
    assert.ok(caseRow(noExpected, 'TC-004').flags.includes('no-expected-results'));
    const noSteps = build({ design: (d) => { tc(d, 'TC-004').steps = []; } });
    assert.ok(caseRow(noSteps, 'TC-004').flags.includes('no-steps'));
    assert.equal(target(noSteps, 'REQ-002').coverageClass, 'review');
  });

  it('classifies uncovered targets', () => {
    const r = build({ design: (d) => { Object.assign(tc(d, 'TC-004'), { requirementIds: [], scenarioIds: ['SCN-01'] }); claim(d, 'REQ-002', 'uncovered'); }, review: (v) => verdict(v, 'REQ-002', 'uncovered') });
    assert.equal(target(r, 'REQ-002').coverageClass, 'uncovered');
    assert.deepEqual(r.gaps.uncoveredTargetIds, ['REQ-002']);
    assert.equal(r.summary.counts.uncovered, 1);
    assert.equal(r.summary.percent.uncovered, 20);
  });

  it('classifies partial, and keeps partial but flags it when source references do not corroborate', () => {
    const p = build({ design: (d) => claim(d, 'REQ-002', 'partial'), review: (v) => verdict(v, 'REQ-002', 'partial') });
    assert.equal(target(p, 'REQ-002').coverageClass, 'partial');
    assert.equal(target(p, 'REQ-002').uncertain, false);
    assert.equal(p.summary.percent.full, 40);
    assert.equal(p.summary.percent.fullOrPartial, 60);
    const weak = build({ design: (d) => { claim(d, 'REQ-002', 'partial'); tc(d, 'TC-004').sourceRefs = []; }, review: (v) => verdict(v, 'REQ-002', 'partial') });
    assert.equal(target(weak, 'REQ-002').coverageClass, 'partial');
    assert.equal(target(weak, 'REQ-002').uncertain, true);
  });

  it('sends contradictory claims to review', () => {
    const covered = build({ design: (d) => { Object.assign(tc(d, 'TC-004'), { requirementIds: [], scenarioIds: ['SCN-01'] }); } });
    assert.deepEqual(target(covered, 'REQ-002').reasons, ['claim-without-linked-case']);
    assert.equal(target(covered, 'REQ-002').coverageClass, 'review');
    const uncovered = build({ design: (d) => claim(d, 'REQ-002', 'uncovered'), review: (v) => verdict(v, 'REQ-002', 'uncovered') });
    assert.equal(target(uncovered, 'REQ-002').coverageClass, 'review');
    assert.ok(target(uncovered, 'REQ-002').reasons.includes('claim-contradicts-links'));
  });

  it('handles review disagreement, a missing verdict and an unavailable review', () => {
    const dis = build({ review: (v) => verdict(v, 'REQ-001', 'partial') });
    assert.equal(target(dis, 'REQ-001').coverageClass, 'review');
    assert.deepEqual(target(dis, 'REQ-001').reasons, ['review-disagrees']);
    assert.equal(target(dis, 'REQ-001').reviewAgrees, false);
    const missing = build({ review: (v) => { v.coverageVerdicts = v.coverageVerdicts.filter((x: Json) => x.targetId !== 'REQ-001'); } });
    assert.deepEqual(target(missing, 'REQ-001').reasons, ['no-review-verdict']);
    const none = build({ review: null });
    assert.equal(none.reviewAvailable, false);
    assert.ok(none.targets.every((t: Json) => t.coverageClass !== 'full'), 'nothing is full without an independent review');
    assert.ok(target(none, 'REQ-001').reasons.includes('review-unavailable'));
  });

  it('an unavailable review is reported as not confirmed, apart from uncovered, and the recorded claims stay as stored', () => {
    const withReview = build({ design: (d) => claim(d, 'REQ-002', 'uncovered') });
    const none = build({ review: null, design: (d) => { claim(d, 'REQ-002', 'uncovered'); } });
    assert.equal(none.reviewAvailable, false);
    const sum = none.summary as Json;
    // Every in-scope requirement that has linked cases is "review" (not confirmed). None is full or partial, and none is
    // turned into uncovered merely because the review is missing.
    const linked = none.targets.filter((t: Json) => t.inDenominator && t.cases.length > 0);
    assert.ok(linked.length > 0);
    assert.ok(linked.every((t: Json) => t.coverageClass === 'review' && t.reasons.includes('review-unavailable')));
    assert.equal(sum.counts.full + sum.counts.partial, 0);
    assert.equal(sum.counts.review, linked.length, 'the unavailable ones are counted as not confirmed, so the UI never has to show them as 0');
    assert.equal(sum.percent.needsReview, pct(sum.counts.review, sum.inDenominator));
    // The generation's own claims are copied as recorded; they are neither upgraded nor downgraded.
    const claimed = (r: Json) => r.targets.map((t: Json) => [t.targetId, t.claimedStatus]);
    assert.deepEqual(claimed(none), claimed(withReview), 'claims do not depend on the review');
    assert.ok(none.targets.every((t: Json) => t.reviewStatus === null), 'no review verdict is invented');
    // A requirement with no linked case and an uncovered claim is genuinely uncovered, with or without a review.
    const unlinked = (r: Json) => r.targets.filter((t: Json) => t.cases.length === 0 && t.claimedStatus === 'uncovered').map((t: Json) => t.coverageClass);
    assert.ok(unlinked(none).every((c: string) => c === 'uncovered'));
    assert.deepEqual(unlinked(none), unlinked(withReview));
  });

  it('keeps blocked and assumption-dependent cases out of full coverage', () => {
    const blocked = build({ design: (d) => { tc(d, 'TC-004').blockers = ['No data available']; } });
    assert.equal(target(blocked, 'REQ-002').coverageClass, 'review');
    assert.deepEqual(target(blocked, 'REQ-002').reasons, ['blocked']);
    assert.equal(caseRow(blocked, 'TC-004').blocked, true);
    const assumption = build({ design: (d) => { tc(d, 'TC-004').assumptionDependencies = ['Assumed threshold']; } });
    assert.deepEqual(target(assumption, 'REQ-002').reasons, ['assumption-only']);
    const claimed = build({ design: (d) => { Object.assign(tc(d, 'TC-004'), { requirementIds: [], scenarioIds: ['SCN-01'] }); claim(d, 'REQ-002', 'blocked'); } });
    assert.equal(target(claimed, 'REQ-002').coverageClass, 'review');
    assert.ok(target(claimed, 'REQ-002').reasons.includes('blocked'));
    const mixed = build({ design: (d) => { tc(d, 'TC-002').blockers = ['x']; } });
    assert.equal(target(mixed, 'SCN-01').coverageClass, 'full', 'one confirmed unblocked case is enough alongside a blocked one');
  });

  it('an open review finding on a linked case or target prevents full', () => {
    const r = build({ review: (v) => v.findings.push(majorFinding) });
    assert.equal(target(r, 'REQ-002').coverageClass, 'review');
    assert.deepEqual(target(r, 'REQ-002').reviewFindingIds, ['RV-02']);
  });

  it('builds the reverse map with suggested links, unknown IDs and orphans', () => {
    const r = build({ design: (d) => {
      d.testCases.push(testCase(6, { requirementIds: [], scenarioIds: [], sourceRefs: [] }));
      d.testCases.push(testCase(7, { requirementIds: ['REQ-999'], scenarioIds: ['SCN-01'], sourceRefs: [{ workItemId: 1001, field: AC, section: 'Scenario 2', commentId: null }] }));
    } });
    assert.equal(caseRow(r, 'TC-006').orphan, true);
    assert.deepEqual(r.gaps.orphanCaseIds, ['TC-006']);
    assert.deepEqual(caseRow(r, 'TC-007').unknownTargetIds, ['REQ-999']);
    assert.ok(caseRow(r, 'TC-007').flags.includes('unknown-target-id'));
    assert.deepEqual(caseRow(r, 'TC-007').suggestedTargets, ['SCN-02'], 'section-level source-ref overlap suggests a link');
    assert.ok(r.gaps.suggestedLinkCaseIds.includes('TC-007'));
    assert.equal(target(r, 'SCN-02').cases.some((l: Json) => l.localCaseId === 'TC-007'), false, 'a suggestion earns no coverage credit');
    assert.deepEqual(caseRow(r, 'TC-001').targets, [{ targetId: 'REQ-001', basis: 'declared+source-ref-corroborated' }, { targetId: 'SCN-01', basis: 'declared+source-ref-corroborated' }]);
    assert.deepEqual(caseRow(r, 'TC-003').targets.map((t: Json) => t.targetId), ['SCN-02']);
  });

  it('excludes out-of-scope requirements from the percentages but keeps them in the record', () => {
    const r = build({ analysis: (a) => { a.requirements[1].scope = 'out'; } });
    assert.equal(target(r, 'REQ-002').inDenominator, false);
    assert.equal(target(r, 'REQ-002').scope, 'out');
    assert.equal(r.summary.targetsTotal, 5);
    assert.equal(r.summary.inDenominator, 4);
    assert.equal(r.summary.outOfScopeExcluded, 1);
    assert.deepEqual(r.summary.counts, { full: 2, partial: 0, uncovered: 0, review: 2 });
    assert.equal(r.summary.percent.full, 50);
    assert.ok(caseRow(r, 'TC-004').flags.includes('only-out-of-scope-targets'));
  });

  it('reports null percentages for an empty denominator', () => {
    const r = build({ analysis: (a) => { a.scenarios = []; for (const q of a.requirements) { q.scope = 'out'; q.scenarioIds = []; } } });
    assert.equal(r.summary.inDenominator, 0);
    assert.deepEqual(r.summary.percent, { full: null, fullOrPartial: null, uncovered: null, needsReview: null });
    assert.deepEqual(r.summary.counts, { full: 0, partial: 0, uncovered: 0, review: 0 });
  });

  it('never credits existing ADO cases as coverage', () => {
    const rows = new Map([['REQ-002', { generatedCaseIds: [] as string[], existingTestCaseIds: [1004] }]]);
    const r = build({ design: (d) => { Object.assign(tc(d, 'TC-004'), { requirementIds: [], scenarioIds: ['SCN-01'] }); }, coverage: { rows } });
    assert.equal(target(r, 'REQ-002').coverageClass, 'review');
    assert.deepEqual(target(r, 'REQ-002').existingTestCaseIds, [1004], 'listed as evidence');
    assert.equal(caseRow(r, 'TC-002').disposition, 'extend');
  });

  it('flags a stored coverage.json that disagrees with the links', () => {
    const rows = new Map([['REQ-001', { generatedCaseIds: ['TC-009'], existingTestCaseIds: [] as number[] }]]);
    const r = build({ coverage: { rows } });
    assert.ok(target(r, 'REQ-001').reasons.includes('coverage-file-mismatch'));
    assert.equal(target(r, 'REQ-001').coverageClass, 'review');
    assert.equal(readCoverageFile({ targets: [{ targetId: 'REQ-001', generatedCaseIds: ['TC-001'], existingTestCaseIds: [5] }] })!.rows.get('REQ-001')!.existingTestCaseIds[0], 5);
    assert.equal(readCoverageFile({ targets: [{ targetId: 1 }] }), null);
    assert.equal(readCoverageFile(null), null);
  });

  it('preserves requirement IDs and source references exactly', () => {
    const a = validAnalysis() as Json;
    const r = build();
    assert.deepEqual(target(r, 'REQ-002').sourceRefs, a.requirements[1].sourceRefs);
    assert.deepEqual(target(r, 'REQ-001').sourceRefs, a.requirements[0].sourceRefs);
    assert.deepEqual(target(r, 'SCN-01').sourceRefs, a.scenarios[0].sourceRefs);
    assert.deepEqual(r.targets.map((t: Json) => t.targetId), [...a.scenarios.map((s: Json) => s.scenarioId), ...a.requirements.map((q: Json) => q.localId)]);
  });

  it('keeps the recorded coverage rules and never reclassifies a historical design', () => {
    const design = (d: Json): void => { claim(d, 'REQ-003', 'partial'); };
    const review = (v: Json): void => verdict(v, 'REQ-003', 'partial');
    const old = build({ design, review, manifest: { stages: { generate: { coverageRules: 1 } } } });
    assert.equal(old.basis.coverageRulesRecorded, 1);
    assert.equal(target(old, 'REQ-003').claimedStatus, 'partial', 'the stored claim is preserved');
    assert.equal(old.currentRuleConcerns.length, 1, 'concerns under current rules are reported separately');
    assert.equal(old.currentRuleConcerns[0].targetId, 'REQ-003');
    assert.equal(build({ design, review, manifest: {} }).basis.coverageRulesRecorded, 1, 'an absent version means rules 1');
    const current = build({ design, review });
    assert.equal(current.basis.coverageRulesRecorded, 2);
    assert.deepEqual(current.currentRuleConcerns, []);
    assert.equal(target(old, 'REQ-003').coverageClass, target(current, 'REQ-003').coverageClass, 'the class never depends on the rules version');
  });

  it('contains no requirement text, case content or credentials', () => {
    const text = JSON.stringify(build());
    for (const s of ['Display widget as text', 'Only text widgets are in scope', 'Show widget as text', 'Synthetic case', 'Open widget page', 'plain readable text', 'Prove the widget', 'Widget record', FAKE_PAT, 'someone@example.com']) {
      assert.ok(!text.includes(s), `must not contain: ${s}`);
    }
  });

  it('refMatch: same item and field; sections must agree when both exist; comments need the same ID', () => {
    const r = (workItemId: number, field: string, section: string | null = null, commentId: number | null = null) => ({ workItemId, field, section, commentId });
    assert.equal(refMatch(r(1, AC, 'S1'), r(1, AC, 'S1')), 'section');
    assert.equal(refMatch(r(1, AC, 'S1'), r(1, AC)), 'field');
    assert.equal(refMatch(r(1, AC, 'S1'), r(1, AC, 'S2')), null);
    assert.equal(refMatch(r(1, AC), r(2, AC)), null);
    assert.equal(refMatch(r(1, 'Comment', null, 5), r(1, 'Comment', null, 6)), null);
    assert.equal(refMatch(r(1, 'Comment', null, 5), r(1, 'Comment', null, 5)), 'field');
  });
});

describe('Stage 3 traceability in the generate pipeline', () => {
  const config = () => ({ ...loadConfig(TEST_TARGET_ENV, process.cwd()), artifactRoot: mkdtempSync(path.join(os.tmpdir(), 'gk-trace-')) });
  const outcome = (structured: unknown, opts: { ok?: boolean; ado?: boolean } = {}): ClaudeRunOutcome => {
    const ok = opts.ok ?? true;
    return {
      ok,
      failure: ok ? null : { kind: 'agent-error', message: 'synthetic failure' },
      init: { model: 'claude-test', permissionMode: 'dontAsk', tools: opts.ado ? ['ToolSearch'] : ['StructuredOutput'], mcpServers: [], sessionId: 's', claudeCodeVersion: 't' },
      result: ok ? { subtype: 'success', isError: false, resultText: '', structuredOutput: structured, totalCostUsd: 0.25, numTurns: 3, durationMs: 1, permissionDenials: [], apiErrorStatus: null, terminalReason: null } : null,
      toolCalls: opts.ado ? syntheticToolCalls() : [],
      process: { exitCode: ok ? 0 : 1, signal: null, timedOut: false, durationMs: 1000 },
      stderrTail: '',
      args: [],
    };
  };
  const scripted = (...outcomes: ClaudeRunOutcome[]) => async (_req: ClaudeRunRequest): Promise<ClaudeRunOutcome> => {
    const next = outcomes.shift();
    if (!next) throw new Error('unexpected extra Claude session');
    return next;
  };
  const analyzeOk = () => outcome(validAnalysis(), { ado: true });
  const go = (run: (r: ClaudeRunRequest) => Promise<ClaudeRunOutcome>, cfg = config(), extra: Partial<AnalyzeDeps> = {}) =>
    generateForStory({ storyId: 1001, source: 'id', project: TEST_TARGET.project }, cfg, 'generate', { run: adaptLegacyScript(run).run, executable: 'unused', plan: TEST_PLAN, ...extra });
  const happy = (cfg = config()) => go(scripted(analyzeOk(), outcome(validDesign()), outcome(validReview())), cfg);

  it('the requirement targets are a stage of their own and the map to test cases is part of the test generation output', async () => {
    const cfg = config();
    const r = await happy(cfg);
    assert.equal(r.status, 'complete', r.statusReasons.join('; '));
    const dir = r.artifactDir!;
    assert.deepEqual(readdirSync(dir).sort(), ['run.json', 'stages']);
    assert.ok(!readdirSync(path.join(cfg.artifactRoot, '1001')).includes('appendix'), 'no appendix folder');
    const targets = stageData(dir, 'traceability');
    assert.equal(targets.ruleSet, 'traceability-2');
    const gen = stageData(dir, 'test_generation');
    const rec = gen.requirementMap as Json;
    assert.equal(rec.kind, 'requirement-traceability');
    assert.equal(rec.runId, path.basename(dir));
    assert.equal(rec.basis.coverageRulesRecorded, gen.coverageRules);
    assert.equal(rec.summary.targetsTotal, 5);
    assert.equal(rec.summary.counts.full + rec.summary.counts.review, 5);
    assert.equal(r.traceability, 'written');
    assert.ok(!existsSync(path.join(dir, 'manifest.json')), 'no derived manifest file is persisted');
  });

  it('announces the mapping step last, after the fetch, plan, design and review sessions have finished', async () => {
    let sessions = 0;
    const run = scripted(analyzeOk(), outcome(validDesign()), outcome(validReview()));
    const stages: Array<{ label: string; sessionsDone: number }> = [];
    await go(async (req) => { const o = await run(req); sessions += 1; return o; }, config(), { onStage: (label) => stages.push({ label, sessionsDone: sessions }) });
    const last = stages[stages.length - 1];
    assert.equal(last.label, TRACEABILITY_STAGE_LABEL);
    assert.equal(TRACEABILITY_STAGE_LABEL, 'mapping requirements to test cases');
    assert.equal(last.sessionsDone, 3, 'fetch, design and review ran (the plan session is answered by the adapter)');
    assert.equal(stages.filter((x) => x.label === TRACEABILITY_STAGE_LABEL).length, 1);
  });

  it('an invalid design or a failed generation produces no map, never announces the step and never completes the run', async () => {
    const bad = validDesign() as Json;
    bad.testCases.push({ ...bad.testCases[0], localCaseId: 'TC-006' });
    const none: string[] = [];
    const cfg = config();
    const inv = await go(scripted(analyzeOk(), outcome(bad), outcome(bad)), cfg, { onStage: (l) => none.push(l) });
    assert.equal(inv.status, 'invalid');
    assert.equal(inv.runStatus, 'failed');
    assert.equal(inv.traceability, 'not-run');
    assert.ok(!existsSync(path.join(inv.artifactDir!, 'stages', 'test_generation', 'output.json')));
    const failedCfg = config();
    const fail = await go(scripted(analyzeOk(), outcome(null, { ok: false })), failedCfg, { onStage: (l) => none.push(l) });
    assert.equal(fail.status, 'failed');
    assert.ok(!none.includes(TRACEABILITY_STAGE_LABEL));
    assert.equal(fail.traceability, 'not-run');
  });

  it('doctor --artifacts reports no failure for a run with the map, and writes nothing', async () => {
    const cfg = config();
    await happy(cfg);
    const before = (readdirSync(cfg.artifactRoot, { recursive: true }) as string[]).sort();
    const report = inspectArtifacts({ repoRoot: process.cwd(), artifactRoot: cfg.artifactRoot, authorizedReviewers: ['someone'], product: { name: 'Gatekeeper', version: '0.1.0' }, project: cfg.project });
    assert.ok(!report.findings.some((f) => f.status === 'FAIL'), JSON.stringify(report.findings.filter((f) => f.status === 'FAIL')));
    assert.deepEqual((readdirSync(cfg.artifactRoot, { recursive: true }) as string[]).sort(), before);
  });
});
