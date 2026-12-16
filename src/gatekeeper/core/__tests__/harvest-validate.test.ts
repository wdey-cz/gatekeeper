import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { analyzeStory } from '../analyze';
import { harvestDossier } from '../ado/harvest';
import { loadConfig, type Limits } from '../config';
import { ArtifactPathError, ArtifactRun, newRunId } from '../output/artifacts';
import { renderReport } from '../output/render';
import { runtimeSystemPrompt, skillPrompt } from '../prompt';
import type { ClaudeRunOutcome } from '../runtime/claude';
import { Dossier } from '../schemas/dossier';
import { validateAnalysis } from '../validation/analysis';
import { call, syntheticToolCalls, validAnalysis } from './fixtures/synthetic';
import { TEST_PLAN, TEST_TARGET, TEST_TARGET_ENV } from './fixtures/target';

const limits: Limits = { maxDepth: 2, maxWorkItems: 100, maxSearchCandidates: 30, maxCommentItems: 10, maxCandidateSuites: 2, maxExistingCases: 50 };
const harvest = (calls = syntheticToolCalls()) => harvestDossier(calls, { rootId: 1001, limits, target: TEST_TARGET, plan: TEST_PLAN, retrievedAt: '2026-01-01T00:00:00.000Z' });
const byId = (d: ReturnType<typeof harvest>, id: number) => d.items.find((i) => i.id === id);

describe('harvestDossier', () => {
  const d = harvest();

  it('produces a schema-valid dossier', () => {
    assert.equal(Dossier.safeParse(d).success, true);
  });

  it('classifies root, ancestors, children, direct links, depth 2 and beyond-depth items', () => {
    assert.equal(byId(d, 1001)?.role, 'root');
    assert.equal(byId(d, 1000)?.role, 'ancestor');
    assert.equal(byId(d, 999)?.role, 'ancestor');
    assert.equal(byId(d, 1003)?.role, 'child');
    assert.equal(byId(d, 1004)?.role, 'child');
    assert.equal(byId(d, 1002)?.role, 'direct-link');
    assert.equal(byId(d, 1005)?.role, 'depth-2');
    assert.equal(byId(d, 1007)?.role, 'beyond-depth');
    assert.equal(byId(d, 1002)?.discoveryPath, '1001 -[Related]-> 1002');
    assert.equal(byId(d, 1005)?.discoveryPath, '1001 -[Related]-> 1002 -[Related]-> 1005');
  });

  it('deduplicates repeated relations, keeps distinct ones and survives cycles', () => {
    const rootToSpike = d.edges.filter((e) => e.fromId === 1001 && e.toId === 1002);
    assert.deepEqual(rootToSpike.map((e) => e.relationType).sort(), ['Predecessor', 'Related']);
    assert.equal(d.items.filter((i) => i.id === 1001).length, 1);
  });

  it('keeps artifact links separate from work items', () => {
    assert.equal(d.artifactLinks.length, 1);
    assert.ok(!d.items.some((i) => String(i.id).includes('abc')));
  });

  it('records omitted items with reasons and computes completeness', () => {
    const omitted = new Map(d.completeness.omittedIds.map((o) => [o.id, o.reason]));
    assert.match(omitted.get(1006) ?? '', /not fetched/);
    assert.match(omitted.get(1007) ?? '', /beyond configured traversal depth/);
    assert.equal(d.completeness.rootFetched, true);
    assert.equal(d.completeness.rootCommentsComplete, true);
    assert.equal(d.completeness.directLinksComplete, true);
    assert.equal(d.completeness.ancestorsComplete, true);
    assert.equal(d.completeness.complete, true);
  });

  it('captures raw and normalized evidence without personal identifiers', () => {
    const root = byId(d, 1001)!;
    assert.match(root.acceptanceCriteria?.raw ?? '', /<ol>/);
    assert.equal(d.rootScenarios.length, 2);
    assert.equal(root.comments.length, 2);
    assert.equal(root.comments[0].author, 'Product Owner');
    assert.equal(root.attachments[0].retrieved, false);
    const json = JSON.stringify(d);
    assert.doesNotMatch(json, /@example\.com/);
  });

  it('builds plan, suite paths and existing coverage with test points', () => {
    assert.deepEqual(d.testPlan, { planId: 50, rootSuiteId: 51, name: 'Example Test Plan' });
    assert.equal(d.suites.find((s) => s.suiteId === 53)?.path, 'Example Test Plan > Orion > Research Mode');
    const linked = d.existingCoverage.find((c) => c.testCaseId === 1004)!;
    assert.equal(linked.linkedToRoot, true);
    assert.deepEqual(linked.suites, [{ suiteId: 53, testPointIds: [9001] }]);
    assert.equal(linked.stepsRetrieved, true);
    assert.equal(d.existingCoverage.find((c) => c.testCaseId === 1010)?.linkedToRoot, false);
    assert.equal(byId(d, 1004)?.steps?.[1].expectedResult, 'Text & markup shown');
  });

  it('reports partial retrieval: missing root comments, unfetched ancestor, error results', () => {
    const calls = syntheticToolCalls().filter((c) => !JSON.stringify(c.input).includes('list_comments') && !JSON.stringify(c.input).includes('"id":999'));
    calls.push(call('wit_work_item', { action: 'get_batch', ids: [1234] }, null, { raw: 'Error: Work item 1234 does not exist', isError: true }));
    const partial = harvest(calls);
    assert.equal(partial.completeness.rootCommentsComplete, false);
    assert.equal(partial.completeness.ancestorsComplete, false);
    assert.equal(partial.completeness.complete, false);
    assert.ok(partial.retrievalWarnings.some((w) => /1234 does not exist/.test(w)));
    assert.ok(partial.completeness.omittedIds.some((o) => o.id === 999));
  });

  it('warns when the work item limit is exceeded', () => {
    const small = harvestDossier(syntheticToolCalls(), { rootId: 1001, limits: { ...limits, maxWorkItems: 5 }, target: TEST_TARGET, plan: TEST_PLAN, retrievedAt: 'x' });
    assert.ok(small.retrievalWarnings.some((w) => /above the configured limit/.test(w)));
  });

  it('finds the plan in a pretty-printed content-block wrapper', () => {
    const plans = { items: [{ id: 50, name: 'Example Test Plan', rootSuite: { id: 51 } }] };
    const raw = JSON.stringify([{ type: 'text', text: JSON.stringify(plans) }], null, 2);
    const calls = syntheticToolCalls().map((c) => ((c.input as { action?: string }).action === 'list_plans'
      ? call('testplan', { action: 'list_plans', project: 'ExampleProject' }, null, { raw }) : c));
    assert.deepEqual(harvest(calls).testPlan, { planId: 50, rootSuiteId: 51, name: 'Example Test Plan' });
  });

  it('confirms the plan from list_cases by exact name when list_plans does not contain it', () => {
    const calls = syntheticToolCalls()
      .filter((c) => !['list_plans', 'list_suites'].includes(String((c.input as { action?: string }).action)))
      .map((c) => ((c.input as { action?: string }).action === 'list_cases'
        ? call('testplan', { action: 'list_cases', project: 'ExampleProject', planId: 50, suiteId: 53 }, { items: [
          { testPlan: { id: 50, name: 'Example Test Plan' }, workItem: { id: 1004, name: 'Verify widget text' }, pointAssignments: [] },
        ] }) : c));
    calls.push(call('testplan', { action: 'list_plans', project: 'ExampleProject' }, { items: [{ id: 60, name: 'Other plan' }], continuationToken: 'abc' }));
    const d = harvest(calls);
    assert.equal(d.testPlan?.planId, 50);
    assert.ok(d.retrievalWarnings.some((w) => /confirmed by exact name from list_cases/.test(w)));
    assert.ok(d.retrievalWarnings.some((w) => /1 plans \(shape object\{items,continuationToken\}\).*more pages exist/.test(w)));
  });

  it('does not confirm a plan from listings with a different name', () => {
    const calls = syntheticToolCalls()
      .filter((c) => (c.input as { action?: string }).action !== 'list_plans')
      .map((c) => ((c.input as { action?: string }).action === 'list_suites'
        ? call('testplan', { action: 'list_suites', project: 'ExampleProject', planId: 70 }, { items: [{ id: 71, name: 'X', plan: { id: 70, name: 'Example Test Plan Archive' } }] }) : c));
    assert.equal(harvest(calls).testPlan, null);
  });

  it('uses only the configured plan: same ID with another name is refused, other plans are ignored', () => {
    const renamed = syntheticToolCalls().filter((c) => (c.input as { action?: string }).action !== 'list_suites' && (c.input as { action?: string }).action !== 'list_cases')
      .map((c) => ((c.input as { action?: string }).action === 'list_plans'
        ? call('testplan', { action: 'list_plans', project: 'ExampleProject' }, { items: [{ id: 50, name: 'Renamed plan', rootSuite: { id: 51 } }] }) : c));
    const r = harvest(renamed);
    assert.equal(r.testPlan, null);
    assert.ok(r.retrievalWarnings.some((w) => /Test plan 50 is named "Renamed plan", not the configured "Example Test Plan"/.test(w)));

    const calls = [...syntheticToolCalls(),
      call('testplan', { action: 'list_suites', project: 'ExampleProject', planId: 70 }, { items: [{ id: 71, name: 'Foreign', suiteType: 'StaticTestSuite', plan: { id: 70 } }] }),
      call('testplan', { action: 'list_cases', project: 'ExampleProject', planId: 70, suiteId: 71 }, { items: [{ workItem: { id: 4321, name: 'Foreign case' }, pointAssignments: [] }] })];
    const d = harvest(calls);
    assert.equal(d.testPlan?.planId, 50);
    assert.ok(!d.suites.some((s) => s.suiteId === 71), 'foreign suite kept');
    assert.ok(!d.existingCoverage.some((c) => c.testCaseId === 4321), 'foreign case counted as coverage');
    assert.ok(d.retrievalWarnings.some((w) => /Ignored 2 suite or case listing\(s\) from test plan 70/.test(w)));
  });
});

describe('validateAnalysis', () => {
  const d = harvest();

  it('accepts a grounded analysis', () => {
    const v = validateAnalysis(validAnalysis(), d);
    assert.deepEqual(v.issues.filter((i) => i.severity === 'error'), []);
    assert.equal(v.valid, true);
  });

  it('rejects schema violations', () => {
    const bad = { ...validAnalysis(), requirements: [{ localId: 'R1', text: '' }] };
    const v = validateAnalysis(bad, d);
    assert.equal(v.valid, false);
    assert.equal(v.analysis, null);
  });

  it('flags a missing root scenario', () => {
    const a = validAnalysis();
    (a.scenarios as unknown[]).pop();
    const v = validateAnalysis(a, d);
    assert.equal(v.valid, false);
    assert.ok(v.issues.some((i) => /Keep other widgets unchanged/.test(i.message)));
  });

  it('flags references to unretrieved items, absent fields and unknown comments', () => {
    const a = validAnalysis() as Record<string, any>;
    a.requirements[0].sourceRefs = [{ workItemId: 4242, field: 'System.Description', section: null, commentId: null }];
    a.requirements[1].sourceRefs = [{ workItemId: 1001, field: 'Comment', section: null, commentId: 999 }];
    a.businessObjective.sourceRefs = [{ workItemId: 1001, field: 'Custom.Invented', section: null, commentId: null }];
    const v = validateAnalysis(a, d);
    const messages = v.issues.map((i) => i.message).join('\n');
    assert.match(messages, /4242 was not retrieved/);
    assert.match(messages, /Comment 999 was not retrieved/);
    assert.match(messages, /Custom.Invented/);
    assert.equal(v.valid, false);
  });

  it('flags unsourced explicit claims, duplicate IDs and unknown scenario links', () => {
    const a = validAnalysis() as Record<string, any>;
    a.inScope[0].sourceRefs = [];
    a.requirements[2].localId = 'REQ-001';
    a.requirements[0].scenarioIds = ['SCN-99'];
    const messages = validateAnalysis(a, d).issues.map((i) => i.message).join('\n');
    assert.match(messages, /explicit statement has no source/);
    assert.match(messages, /Duplicate requirement ID REQ-001/);
    assert.match(messages, /unknown scenario SCN-99/);
  });

  it('accepts wider-search candidates in related context only as inferred (warning)', () => {
    const calls = [...syntheticToolCalls(), call('search_workitem', { searchText: 'widget' }, { results: [{ fields: { 'system.id': 3333, 'system.title': 'Similar widget story', 'system.workitemtype': 'User Story', 'system.state': 'New' } }] })];
    const withSearch = harvest(calls);
    assert.deepEqual(withSearch.searchCandidates, [{ id: 3333, title: 'Similar widget story', type: 'User Story', state: 'New', alreadyLinked: false }]);
    const a = validAnalysis() as Record<string, any>;
    a.relatedContext.push({ workItemId: 3333, relevance: 'low', summary: 'similar' }, { workItemId: 4444, relevance: 'low', summary: 'invented' });
    const v = validateAnalysis(a, withSearch);
    assert.ok(v.issues.some((i) => i.severity === 'warning' && /3333 is only a wider-search candidate/.test(i.message)));
    assert.ok(v.issues.some((i) => i.severity === 'error' && /4444 was not retrieved/.test(i.message)));
  });

  it('flags unknown test cases and suites, and warns on dynamic suites and revision drift', () => {
    const a = validAnalysis() as Record<string, any>;
    a.existingCoverage.push({ testCaseId: 7777, title: 'x', relationship: 'r', coversScenarioIds: [], assessment: 'a' });
    a.suiteCandidates = [{ suiteId: 88, name: 'x', confidence: 'low', rationale: 'r' }, { suiteId: 54, name: 'Research tab', confidence: 'low', rationale: 'r' }];
    a.rootRevision = 6;
    const v = validateAnalysis(a, d);
    const errors = v.issues.filter((i) => i.severity === 'error').map((i) => i.message).join('\n');
    const warnings = v.issues.filter((i) => i.severity === 'warning').map((i) => i.message).join('\n');
    assert.match(errors, /Test case 7777/);
    assert.match(errors, /Suite 88/);
    assert.match(warnings, /DynamicTestSuite/);
    assert.match(warnings, /revision 6 differs/);
  });
});

describe('artifacts', () => {
  it('writes into a unique run directory, hashes files and never overwrites', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'sm1-art-'));
    const runId = newRunId(new Date('2026-01-01T00:00:00Z'));
    const run = new ArtifactRun(root, 1001, runId);
    run.create();
    const file = run.writeJson('discovery.json', { a: 1 });
    assert.equal(file.sha256.length, 64);
    assert.equal(readFileSync(path.join(run.dir, 'discovery.json'), 'utf8'), '{\n  "a": 1\n}\n');
    assert.deepEqual(readdirSync(run.dir), ['discovery.json']);
    assert.throws(() => new ArtifactRun(root, 1001, runId).create(), /EEXIST/);
  });

  it('rejects path traversal and invalid identifiers', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'sm1-art-'));
    const run = new ArtifactRun(root, 1001, newRunId());
    run.create();
    assert.throws(() => run.write('../escape.json', 'x'), ArtifactPathError);
    assert.throws(() => new ArtifactRun(root, -1, newRunId()), ArtifactPathError);
    assert.throws(() => new ArtifactRun(root, 1, '../../x'), ArtifactPathError);
  });

  it('rejects an artifact root outside the repository', () => {
    assert.throws(() => loadConfig({ ...TEST_TARGET_ENV, SM1_ARTIFACT_ROOT: '..\\outside' }, process.cwd()), /subdirectory/);
    assert.throws(() => loadConfig({ ...TEST_TARGET_ENV, SM1_TIMEOUT_MS: '5' }, process.cwd()), /SM1_TIMEOUT_MS/);
  });
});

describe('prompt and rendering', () => {
  it('builds the headless prompt from the skill body', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'sm1-skill-'));
    const skill = path.join(dir, 'SKILL.md');
    writeFileSync(skill, '---\nname: x\n---\n\nAnalyze $ARGUMENTS now. Input: $ARGUMENTS');
    assert.equal(skillPrompt(skill, 42), 'Analyze 42 now. Input: 42');
    writeFileSync(skill, 'no frontmatter');
    assert.throws(() => skillPrompt(skill, 42), /frontmatter/);
    assert.match(runtimeSystemPrompt(42, limits, TEST_TARGET, 'SM1'), /exactly one story: 42/);
  });

  it('uses the repository skill file', () => {
    const prompt = skillPrompt(path.join(process.cwd(), '.claude', 'skills', 'sm1-analyze', 'SKILL.md'), 1001);
    assert.match(prompt, /Input: `1001`/);
    assert.doesNotMatch(prompt, /\$ARGUMENTS/);
  });

  it('asks for System.WorkItemType when fetching suite cases, and harvests it from a fields-only batch (R.7B.3)', () => {
    for (const name of ['gatekeeper-analyze', 'sm1-analyze']) {
      const body = readFileSync(path.join(process.cwd(), '.claude', 'skills', name, 'SKILL.md'), 'utf8');
      const line = body.split('\n').find((l) => l.includes('`list_cases` does not return field values'));
      assert.ok(line, `${name}: case field instruction present`);
      assert.match(line!, /`System\.WorkItemType`/, `${name}: the case field list names System.WorkItemType`);
    }
    const fields = ['System.Title', 'System.State', 'Microsoft.VSTS.TCM.Steps'];
    const withType = harvest([...syntheticToolCalls(), call('wit_work_item', { action: 'get_batch', ids: [1010], fields: [...fields, 'System.WorkItemType'] }, [{ id: 1010, rev: 1, fields: { 'System.Title': 'Unrelated layout case', 'System.State': 'Design', 'System.WorkItemType': 'Test Case' } }])]);
    assert.equal(byId(withType, 1010)?.type, 'Test Case');
    assert.equal(byId(withType, 1010)?.role, 'suite-case');
    assert.equal(byId(withType, 1010)?.retrievalStatus, 'fields-only');
    const withoutType = harvest([...syntheticToolCalls(), call('wit_work_item', { action: 'get_batch', ids: [1010], fields }, [{ id: 1010, rev: 1, fields: { 'System.Title': 'Unrelated layout case', 'System.State': 'Design' } }])]);
    assert.equal(byId(withoutType, 1010)?.type, null, 'without the field the type stays unknown, never guessed');
  });

  it('renders inventory and analysis with untrusted text neutralized', () => {
    const d = harvest();
    byId(d, 1002)!.title = '<script>x</script> | pipe';
    const a = validateAnalysis(validAnalysis(), d).analysis;
    const md = renderReport(d, a, [], { storyId: 1001, runId: 'r', status: 'complete', model: 'm', durationMs: 1000, numTurns: 1, costUsd: null, toolCallCount: 9, permissionDenials: 0, artifactDir: null });
    assert.match(md, /### Ancestors \(feature \/ epic\) \(2\)/);
    assert.match(md, /SCN-02: Keep other widgets unchanged/);
    assert.match(md, /&lt;script&gt;x&lt;\/script&gt; \\\| pipe/);
    assert.doesNotMatch(md, /<script>/);
  });
});

describe('harvestDossier without a test plan', () => {
  const noPlan = (calls = syntheticToolCalls()) => harvestDossier(calls, { rootId: 1001, limits, target: TEST_TARGET, retrievedAt: '2026-01-01T00:00:00.000Z' });

  it('records no plan, suite or suite case, whatever test plan calls the session made', () => {
    const d = noPlan();
    assert.equal(Dossier.safeParse(d).success, true);
    assert.equal(d.testPlan, null);
    assert.deepEqual(d.suites, []);
    assert.deepEqual(d.suiteCases, []);
    assert.ok(d.toolCalls.some((t) => t.name.endsWith('__testplan')), 'the calls themselves stay in the record');
    assert.ok(d.retrievalWarnings.some((w) => /No test plan is selected.*not searched; \d+ test plan tool call\(s\) in the session were ignored/.test(w)));
    assert.ok(!d.retrievalWarnings.some((w) => /configured plan|ADO_PLAN/.test(w)));
  });

  it('keeps Test Case items linked to the story as existing coverage, without any suite membership', () => {
    const d = noPlan();
    assert.deepEqual(d.existingCoverage.map((c) => [c.testCaseId, c.linkedToRoot, c.suites.length]), [[1004, true, 0]]);
  });

  it('is complete when everything else was retrieved, with the plan fields recorded as they were', () => {
    const c = noPlan().completeness;
    assert.equal(c.testPlanFound, false);
    assert.equal(c.suitesListed, false);
    assert.equal(c.complete, true);
  });

  it('does not hide a real incompleteness, and a plan that was asked for but not found is still incomplete', () => {
    const rootOnly = syntheticToolCalls().filter((t) => !JSON.stringify(t.input).includes('list_comments'));
    assert.equal(noPlan(rootOnly).completeness.complete, false);
    const asked = harvestDossier(syntheticToolCalls(), { rootId: 1001, limits, target: TEST_TARGET, plan: { planId: 777, planName: 'Missing Plan' }, retrievedAt: '2026-01-01T00:00:00.000Z' });
    assert.equal(asked.completeness.testPlanFound, false);
    assert.equal(asked.completeness.complete, false);
  });

  it('a plan-bearing harvest is unchanged', () => {
    const d = harvest();
    assert.equal(d.testPlan?.planId, TEST_PLAN.planId);
    assert.equal(d.completeness.complete, true);
    assert.ok(d.suites.length > 0 && d.suiteCases.length > 0);
  });
});

describe('analyzeStory pipeline with an injected runtime', () => {
  const config = () => ({ ...loadConfig(TEST_TARGET_ENV, process.cwd()), artifactRoot: mkdtempSync(path.join(os.tmpdir(), 'sm1-pipe-')) });
  const outcome = (structured: unknown, ok = true): ClaudeRunOutcome => ({
    ok, failure: ok ? null : { kind: 'connector-unavailable', message: 'connector down' },
    init: { model: 'claude-test', permissionMode: 'dontAsk', tools: ['ToolSearch'], mcpServers: [], sessionId: 's', claudeCodeVersion: 't' },
    result: ok ? { subtype: 'success', isError: false, resultText: '', structuredOutput: structured, totalCostUsd: 0.5, numTurns: 9, durationMs: 1, permissionDenials: [], apiErrorStatus: null, terminalReason: null } : null,
    toolCalls: ok ? syntheticToolCalls() : [], process: { exitCode: ok ? 0 : 1, signal: null, timedOut: false, durationMs: 1234 }, stderrTail: '', args: [],
  });

  it('produces a complete run with all artifacts and a manifest', async () => {
    const cfg = config();
    const result = await analyzeStory({ storyId: 1001, source: 'id', project: TEST_TARGET.project }, cfg, { run: async () => outcome(validAnalysis()), executable: 'unused', plan: TEST_PLAN });
    assert.equal(result.status, 'complete', result.issues.map((i) => i.message).join('; '));
    assert.ok(result.artifactDir && existsSync(result.artifactDir));
    assert.deepEqual(readdirSync(result.artifactDir!).sort(), ['analysis.json', 'analysis.md', 'discovery.json', 'manifest.json']);
    const manifest = JSON.parse(readFileSync(path.join(result.artifactDir!, 'manifest.json'), 'utf8'));
    assert.equal(manifest.status, 'complete');
    assert.equal(manifest.adoWrites.attempted, 0);
    assert.equal(manifest.files.length, 3);
    assert.equal(manifest.sourceRevisions['1001'], 7);
  });

  it('marks invalid analyses and runtime failures without labelling them complete', async () => {
    const bad = validAnalysis();
    (bad.scenarios as unknown[]).pop();
    const invalid = await analyzeStory({ storyId: 1001, source: 'id', project: TEST_TARGET.project }, config(), { run: async () => outcome(bad), executable: 'unused', plan: TEST_PLAN });
    assert.equal(invalid.status, 'invalid');
    const failed = await analyzeStory({ storyId: 1001, source: 'id', project: TEST_TARGET.project }, config(), { run: async () => outcome(null, false), executable: 'unused', plan: TEST_PLAN });
    assert.equal(failed.status, 'failed');
    assert.match(failed.report, /connector-unavailable/);
    const manifest = JSON.parse(readFileSync(path.join(failed.artifactDir!, 'manifest.json'), 'utf8'));
    assert.equal(manifest.status, 'failed');
  });
});
