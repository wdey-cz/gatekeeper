import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { FAKE_PAT } from '../../../utils/ado/__tests__/fakeAdo';
import { inspectArtifacts } from '../../compatibility/inspect';
import { loadConfig } from '../config';
import { buildTraceability, readCoverageFile, refMatch, writeTraceability, type CoverageFileView } from '../output/traceability';
import { generateForStory } from '../pipeline';
import type { ClaudeRunOutcome, ClaudeRunRequest } from '../runtime/claude';
import { Analysis } from '../schemas/analysis';
import { Review } from '../schemas/review';
import { TestDesign } from '../schemas/testDesign';
import { majorFinding, testCase, validDesign, validReview } from './fixtures/design';
import { syntheticToolCalls, validAnalysis } from './fixtures/synthetic';
import { TEST_PLAN, TEST_TARGET, TEST_TARGET_ENV } from './fixtures/target';

type Json = Record<string, any>;
const AC = 'Microsoft.VSTS.Common.AcceptanceCriteria';
const sha = (b: string | Buffer): string => createHash('sha256').update(b).digest('hex');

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

describe('Stage 3 writer and pipeline integration', () => {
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
  const go = (run: (r: ClaudeRunRequest) => Promise<ClaudeRunOutcome>, cfg = config()) =>
    generateForStory({ storyId: 1001, source: 'id', project: TEST_TARGET.project }, cfg, 'generate', { run, executable: 'unused', plan: TEST_PLAN });
  const happy = (cfg = config()) => go(scripted(analyzeOk(), outcome(validDesign()), outcome(validReview())), cfg);
  /** name -> sha256 of every file below a folder. */
  const hashes = (dir: string): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const f of readdirSync(dir, { recursive: true }) as string[]) {
      if (statSync(path.join(dir, f)).isFile()) out[f] = sha(readFileSync(path.join(dir, f)));
    }
    return out;
  };
  const appendixOf = (cfg: { artifactRoot: string }, runDir: string): string => path.join(cfg.artifactRoot, 'appendix', '1001', path.basename(runDir));

  it('the pipeline writes traceability.json automatically, leaving the canonical run and manifest unchanged', async () => {
    const cfg = config();
    const r = await happy(cfg);
    assert.equal(r.status, 'complete', r.statusReasons.join('; '));
    const appendix = appendixOf(cfg, r.artifactDir!);
    assert.deepEqual(readdirSync(appendix).sort(), ['fetch.json', 'plan.json', 'traceability.json']);
    assert.deepEqual(readdirSync(r.artifactDir!).sort(), ['analysis.json', 'analysis.md', 'coverage.json', 'discovery.json', 'manifest.json', 'review.json', 'test-cases.json', 'test-cases.md']);
    const manifest = JSON.parse(readFileSync(path.join(r.artifactDir!, 'manifest.json'), 'utf8'));
    assert.equal(manifest.files.length, 7);
    assert.ok(!JSON.stringify(manifest).includes('traceability'));
    const rec = JSON.parse(readFileSync(path.join(appendix, 'traceability.json'), 'utf8')) as Json;
    assert.equal(rec.kind, 'requirement-traceability');
    assert.equal(rec.runId, path.basename(r.artifactDir!));
    assert.equal(rec.basis.coverageRulesRecorded, manifest.stages.generate.coverageRules);
    assert.equal(rec.summary.targetsTotal, 5);
    assert.equal(rec.summary.counts.full + rec.summary.counts.review, 5);
    for (const [key, name] of [['testCases', 'test-cases.json'], ['analysis', 'analysis.json'], ['coverage', 'coverage.json'], ['review', 'review.json'], ['discovery', 'discovery.json']] as const) {
      assert.equal(rec.inputs[key].sha256, sha(readFileSync(path.join(r.artifactDir!, name))));
      assert.equal(rec.inputs[key].sha256, manifest.files.find((f: Json) => f.name === name).sha256);
    }
    assert.equal(rec.inputs.appendixPlan.sha256, sha(readFileSync(path.join(appendix, 'plan.json'))));
    assert.equal(rec.inputs.appendixFetch.sha256, sha(readFileSync(path.join(appendix, 'fetch.json'))));
    assert.ok(!r.report.includes('traceability record was not written'));
  });

  it('writing into an existing appendix folder leaves the Stage 2 files and the run folder byte-identical; it is write-once', async () => {
    const cfg = config();
    const r = await happy(cfg);
    const appendix = appendixOf(cfg, r.artifactDir!);
    const runId = path.basename(r.artifactDir!);
    const first = readFileSync(path.join(appendix, 'traceability.json'), 'utf8');
    assert.throws(() => writeTraceability(cfg.artifactRoot, 1001, runId), /already exists/);
    assert.equal(readFileSync(path.join(appendix, 'traceability.json'), 'utf8'), first, 'never overwritten');
    rmSync(path.join(appendix, 'traceability.json'));
    const stage2 = { fetch: readFileSync(path.join(appendix, 'fetch.json')), plan: readFileSync(path.join(appendix, 'plan.json')) };
    const runBefore = hashes(r.artifactDir!);
    const written = writeTraceability(cfg.artifactRoot, 1001, runId, { now: () => new Date('2026-12-11T00:00:00.000Z') });
    assert.equal(written.sha256, sha(readFileSync(path.join(appendix, 'traceability.json'))));
    assert.deepEqual(readFileSync(path.join(appendix, 'fetch.json')), stage2.fetch);
    assert.deepEqual(readFileSync(path.join(appendix, 'plan.json')), stage2.plan);
    assert.deepEqual(hashes(r.artifactDir!), runBefore, 'the canonical run folder is unchanged');
    assert.equal(JSON.parse(readFileSync(path.join(appendix, 'traceability.json'), 'utf8')).recordedAt, '2026-12-11T00:00:00.000Z');
    assert.deepEqual(readdirSync(appendix).sort(), ['fetch.json', 'plan.json', 'traceability.json']);
  });

  it('creates the appendix folder for a run that predates Stage 2', async () => {
    const cfg = config();
    const r = await happy(cfg);
    const appendix = appendixOf(cfg, r.artifactDir!);
    rmSync(appendix, { recursive: true });
    writeTraceability(cfg.artifactRoot, 1001, path.basename(r.artifactDir!));
    assert.deepEqual(readdirSync(appendix), ['traceability.json']);
    assert.equal(JSON.parse(readFileSync(path.join(appendix, 'traceability.json'), 'utf8')).inputs.appendixPlan, null);
  });

  it('refuses a run whose canonical files no longer match the manifest hashes', async () => {
    const cfg = config();
    const r = await happy(cfg);
    const appendix = appendixOf(cfg, r.artifactDir!);
    rmSync(path.join(appendix, 'traceability.json'));
    writeFileSync(path.join(r.artifactDir!, 'coverage.json'), `${readFileSync(path.join(r.artifactDir!, 'coverage.json'), 'utf8')} `);
    assert.throws(() => writeTraceability(cfg.artifactRoot, 1001, path.basename(r.artifactDir!)), /do not match their manifest hashes/);
    assert.ok(!readdirSync(appendix).includes('traceability.json'));
  });

  it('writes no traceability for an invalid or failed generation, and reports no failure for that', async () => {
    const cfg = config();
    const bad = validDesign() as Json;
    bad.testCases.push({ ...bad.testCases[0], localCaseId: 'TC-006' });
    const r = await go(scripted(analyzeOk(), outcome(bad), outcome(bad)), cfg);
    assert.equal(r.status, 'invalid');
    assert.ok(!readdirSync(appendixOf(cfg, r.artifactDir!)).includes('traceability.json'));
    assert.ok(!r.report.includes('traceability record was not written'));
    const failedCfg = config();
    const f = await go(scripted(analyzeOk(), outcome(null, { ok: false })), failedCfg);
    assert.equal(f.status, 'failed');
    assert.ok(!readdirSync(appendixOf(failedCfg, f.artifactDir!)).includes('traceability.json'));
  });

  it('a write failure is non-fatal: status, manifest and canonical files are unchanged and the report says so', async () => {
    const baseline = await happy();
    const cfg = config();
    writeFileSync(path.join(cfg.artifactRoot, 'appendix'), 'a regular file blocks the appendix folder');
    const r = await happy(cfg);
    assert.equal(r.status, baseline.status);
    assert.deepEqual(r.statusReasons, baseline.statusReasons);
    assert.deepEqual(readdirSync(r.artifactDir!).sort(), readdirSync(baseline.artifactDir!).sort());
    assert.equal(JSON.parse(readFileSync(path.join(r.artifactDir!, 'manifest.json'), 'utf8')).status, 'complete');
    assert.match(r.report, /The traceability record was not written: /);
    assert.ok(!r.report.slice(r.report.indexOf('## Appendix artifacts')).includes(os.tmpdir()));
  });

  it('writes nothing when artifact writing is disabled', async () => {
    const cfg = config();
    const r = await generateForStory({ storyId: 1001, source: 'id', project: TEST_TARGET.project }, cfg, 'generate', { run: scripted(analyzeOk(), outcome(validDesign()), outcome(validReview())), executable: 'unused', plan: TEST_PLAN, writeArtifacts: false });
    assert.equal(r.artifactDir, null);
    assert.deepEqual(readdirSync(cfg.artifactRoot), []);
  });

  it('doctor --artifacts reports no failure with the traceability file present, and writes nothing', async () => {
    const cfg = config();
    await happy(cfg);
    const before = (readdirSync(cfg.artifactRoot, { recursive: true }) as string[]).sort();
    const report = inspectArtifacts({ repoRoot: process.cwd(), artifactRoot: cfg.artifactRoot, authorizedReviewers: ['someone'], product: { name: 'Gatekeeper', version: '0.1.0' }, project: cfg.project });
    assert.ok(!report.findings.some((f) => f.status === 'FAIL'), JSON.stringify(report.findings.filter((f) => f.status === 'FAIL')));
    assert.deepEqual((readdirSync(cfg.artifactRoot, { recursive: true }) as string[]).sort(), before);
  });
});
