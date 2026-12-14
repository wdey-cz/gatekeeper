import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { analyzeStory, rootProjectProblem } from '../analyze';
import { AdoProjectError, configForDestination, configForStory, configForTarget, readProjectEvidence, resolveStoryForCommand, resolveStoryTarget, storyScopeOf } from '../adoTargets';
import { harvestDossier } from '../ado/harvest';
import { loadConfig, type GatekeeperConfig } from '../config';
import { canonicalStoryUrl, InputError, parseStoryInput } from '../input';
import { WorkspaceError, WorkspaceService } from '../publish/workspace';
import type { ClaudeRunOutcome } from '../runtime/claude';
import type { Dossier } from '../schemas/dossier';
import type { AdoTarget } from '../../../utils/ado/testManagementConfig';
import { RUN_A, RUN_B, STORY, writeRun } from './fixtures/publishFakes';
import { syntheticToolCalls, validAnalysis } from './fixtures/synthetic';
import { TEST_PLAN, TEST_TARGET, TEST_TARGET_ENV } from './fixtures/target';

// Synthetic project names and plans only; nothing here reaches Azure DevOps.
const ALPHA: AdoTarget = { organization: 'ExampleOrg', project: 'Alpha' };
const BETA: AdoTarget = { organization: 'ExampleOrg', project: 'Beta' };
const { ADO_PROJECT: _p, ADO_PLAN_ID: _i, ADO_PLAN_NAME: _n, ...ORG_ONLY } = TEST_TARGET_ENV;
const MULTI_ENV = { ...ORG_ONLY, ADO_PROJECTS: 'Alpha,Beta' };
const NONE = { runs: 0, projects: [] as string[], withoutEvidence: 0 };
const multiConfig = (): GatekeeperConfig => ({ ...loadConfig(MULTI_ENV, process.cwd()), artifactRoot: mkdtempSync(path.join(os.tmpdir(), 'gk-multi-')) });
const withRun = (config: GatekeeperConfig, runId: string, inputProject?: string): void => {
  writeRun(config, runId, { adoProject: inputProject ?? null });
};
const url = (project: string, id = STORY): string => `https://dev.azure.com/ExampleOrg/${project}/_workitems/edit/${id}`;
const code = (fn: () => unknown): string => { try { fn(); } catch (e) { return e instanceof AdoProjectError ? e.code : `other:${(e as Error).message}`; } return 'none'; };

describe('multi-project configuration object', () => {
  it('lists every target, and fails closed when "the" target is read', () => {
    const config = loadConfig(MULTI_ENV, process.cwd());
    assert.deepEqual(config.targets, [ALPHA, BETA], 'only the organization and the project: no test plan is configured');
    assert.equal(config.multiProject, true);
    assert.throws(() => config.target, /Several Azure DevOps projects/, 'no code path may silently use the first project');
    assert.ok(!Object.keys(config).includes('target'));
    assert.doesNotThrow(() => JSON.stringify(config));
  });

  it('keeps a single project exactly as before', () => {
    const config = loadConfig(TEST_TARGET_ENV, process.cwd());
    const base = { organization: TEST_TARGET.organization, project: TEST_TARGET.project };
    assert.deepEqual(config.target, base);
    assert.deepEqual(config.targets, [base]);
    assert.deepEqual(config.ignoredPlanSettings, ['ADO_PLAN_ID', 'ADO_PLAN_NAME'], 'legacy plan settings are reported (names only) and never used');
    assert.equal(config.multiProject, undefined);
    assert.equal(configForStory(config, STORY), config, 'the very same configuration object');
    assert.equal(storyScopeOf(config), config.targets[0]);
  });

  it('binds a copy to one project, which can reach no other', () => {
    const config = loadConfig(MULTI_ENV, process.cwd());
    const beta = configForTarget(config, BETA);
    assert.deepEqual(beta.target, BETA);
    assert.deepEqual(beta.targets, [BETA]);
    assert.equal(beta.multiProject, true);
    assert.equal(beta.artifactRoot, config.artifactRoot);
    assert.throws(() => config.target, /Several/, 'the original stays closed');
    assert.equal(code(() => configForTarget(config, { ...BETA, project: 'Gamma' })), 'unconfigured');
  });
});

describe('story input with several projects', () => {
  const scope = storyScopeOf(loadConfig(MULTI_ENV, process.cwd()));

  it('refuses a bare ID, and matches a URL case-insensitively to the configured spelling', () => {
    assert.throws(() => parseStoryInput([String(STORY)], scope), (e: unknown) => e instanceof InputError && /full story URL/.test(e.message));
    assert.deepEqual(parseStoryInput([url('beta')], scope), { storyId: STORY, source: 'url', project: 'Beta' });
    assert.throws(() => parseStoryInput([url('Gamma')], scope), InputError);
    assert.throws(() => parseStoryInput(['https://dev.azure.com/OtherOrg/Alpha/_workitems/edit/1'], scope), InputError);
  });

  it('cannot build a canonical URL without one project', () => {
    assert.throws(() => canonicalStoryUrl(STORY, scope), InputError);
    assert.equal(canonicalStoryUrl(STORY, { organization: 'ExampleOrg', project: 'Beta' }), url('Beta'));
  });

  it('is unchanged for one project', () => {
    const one = { organization: TEST_TARGET.organization, project: TEST_TARGET.project };
    assert.equal(parseStoryInput([String(STORY)], one).project, TEST_TARGET.project);
    assert.equal(parseStoryInput([`https://dev.azure.com/ExampleOrg/exampleproject/_workitems/edit/${STORY}`], one).project, TEST_TARGET.project);
    assert.throws(() => parseStoryInput([url('Beta')], one), /not the configured ADO_PROJECT/);
  });
});

describe('project evidence of a story', () => {
  it('reads inputProject from run manifests, read-only, and counts runs that record none', () => {
    const config = multiConfig();
    assert.deepEqual(readProjectEvidence(config.artifactRoot, STORY), NONE);
    withRun(config, RUN_A, 'Alpha');
    withRun(config, RUN_B, ' alpha ');
    mkdirSync(path.join(config.artifactRoot, String(STORY), 'notes'), { recursive: true });
    const before = readdirSync(path.join(config.artifactRoot, String(STORY))).sort();
    assert.deepEqual(readProjectEvidence(config.artifactRoot, STORY), { runs: 2, projects: ['Alpha'], withoutEvidence: 0 });
    assert.deepEqual(readdirSync(path.join(config.artifactRoot, String(STORY))).sort(), before, 'nothing was written');
  });

  it('treats a missing, unreadable or implausible project as no evidence', () => {
    const config = multiConfig();
    withRun(config, RUN_A);
    withRun(config, RUN_B, '../..');
    assert.deepEqual(readProjectEvidence(config.artifactRoot, STORY), { runs: 2, projects: [], withoutEvidence: 2 });
  });
});

describe('resolving the project of a story', () => {
  const targets = [ALPHA, BETA];
  const evidence = (...projects: string[]) => ({ runs: projects.length, projects, withoutEvidence: 0 });

  it('uses one project as is', () => {
    assert.equal(resolveStoryTarget({ targets: [ALPHA], evidence: NONE }), ALPHA);
    assert.equal(resolveStoryTarget({ targets: [ALPHA], evidence: evidence('Beta') }), ALPHA, 'single-project behavior is unchanged');
  });

  it('takes the recorded project, an agreeing selection, or an explicit selection when nothing is recorded', () => {
    assert.equal(resolveStoryTarget({ targets, evidence: evidence('Beta') }), BETA);
    assert.equal(resolveStoryTarget({ targets, evidence: evidence('beta'), selection: 'BETA' }), BETA);
    assert.equal(resolveStoryTarget({ targets, evidence: NONE, selection: 'alpha' }), ALPHA);
    assert.equal(resolveStoryTarget({ targets, evidence: { runs: 1, projects: [], withoutEvidence: 1 }, selection: 'Beta' }), BETA);
  });

  it('never guesses', () => {
    assert.equal(code(() => resolveStoryTarget({ targets, evidence: NONE })), 'required');
    assert.equal(code(() => resolveStoryTarget({ targets, evidence: { runs: 2, projects: [], withoutEvidence: 2 } })), 'required');
    assert.equal(code(() => resolveStoryTarget({ targets, evidence: evidence('Alpha'), selection: 'Beta' })), 'mismatch');
    assert.equal(code(() => resolveStoryTarget({ targets, evidence: evidence('Alpha', 'Beta') })), 'ambiguous');
    assert.equal(code(() => resolveStoryTarget({ targets, evidence: evidence('Alpha', 'Beta'), selection: 'Alpha' })), 'ambiguous');
    assert.equal(code(() => resolveStoryTarget({ targets, evidence: evidence('Gamma') })), 'unconfigured');
    assert.equal(code(() => resolveStoryTarget({ targets, evidence: NONE, selection: 'Gamma' })), 'unconfigured');
  });
});

describe('resolving the story of a console command', () => {
  it('needs the full URL to create a run, and accepts a bare ID for an existing run only when its record settles the project', () => {
    const config = multiConfig();
    assert.throws(() => resolveStoryForCommand([String(STORY)], config, 'create'), InputError);
    assert.equal(code(() => resolveStoryForCommand([String(STORY)], config, 'existing')), 'required', 'no stored run: never guessed');

    withRun(config, RUN_A, 'Beta');
    const bare = resolveStoryForCommand([String(STORY)], config, 'existing');
    assert.equal(bare.input.project, 'Beta');
    assert.deepEqual(bare.config.target, BETA);
    assert.deepEqual(bare.config.targets, [BETA]);
    assert.throws(() => resolveStoryForCommand([String(STORY)], config, 'create'), InputError, 'a bare ID never creates a run');

    const viaUrl = resolveStoryForCommand([url('beta')], config, 'create');
    assert.equal(viaUrl.config.target.project, 'Beta');
    assert.equal(code(() => resolveStoryForCommand([url('Alpha')], config, 'create')), 'mismatch');
    assert.equal(code(() => resolveStoryForCommand([url('Alpha')], config, 'existing')), 'mismatch');
  });

  it('accepts a URL for a story whose runs record no project (an explicit selection)', () => {
    const config = multiConfig();
    withRun(config, RUN_A);
    assert.equal(code(() => resolveStoryForCommand([String(STORY)], config, 'existing')), 'required');
    assert.equal(resolveStoryForCommand([url('Alpha')], config, 'existing').config.target.project, 'Alpha');
  });

  it('is the previous behavior for one project', () => {
    const config = loadConfig(TEST_TARGET_ENV, process.cwd());
    const r = resolveStoryForCommand([String(STORY)], config, 'create');
    assert.equal(r.config, config);
    assert.equal(r.input.project, TEST_TARGET.project);
  });
});

describe('run-loading boundary', () => {
  it('refuses a run recorded for another project, accepts its own and one that records none', () => {
    const config = multiConfig();
    withRun(config, RUN_A, 'Alpha');
    withRun(config, RUN_B);
    const alpha = new WorkspaceService(configForTarget(config, ALPHA));
    const beta = new WorkspaceService(configForTarget(config, BETA));
    assert.equal(alpha.loadRun(STORY, RUN_A).runId, RUN_A);
    assert.throws(() => beta.loadRun(STORY, RUN_A), (e: unknown) => e instanceof WorkspaceError && e.code === 'invalid-state' && /Alpha/.test(e.message));
    assert.equal(beta.loadRun(STORY, RUN_B).runId, RUN_B, 'no record: bound by an explicit selection');
  });

  it('a destination configuration loads a run recorded for another project, and lifts nothing else', () => {
    const config = multiConfig();
    withRun(config, RUN_A, 'Alpha');
    const destination = configForDestination(config, BETA);
    assert.equal(destination.publicationDestination, true);
    assert.equal(destination.multiProject, true);
    assert.deepEqual(destination.targets.map((x) => x.project), ['Beta']);
    assert.equal(destination.target.project, 'Beta');
    assert.equal(configForTarget(config, BETA).publicationDestination, undefined, 'the ordinary per-project copy is unchanged');
    assert.equal(new WorkspaceService(destination).loadRun(STORY, RUN_A).runId, RUN_A, 'the run was created under Alpha');
    assert.throws(() => new WorkspaceService(configForTarget(config, BETA)).loadRun(STORY, RUN_A), (e: unknown) => e instanceof WorkspaceError && /Alpha/.test(e.message));
    assert.equal(code(() => configForDestination(config, { ...BETA, project: 'Gamma' })), 'unconfigured', 'only a configured project can be a destination');
  });

  it('does not change how one configured project loads a run', () => {
    const config = { ...loadConfig(TEST_TARGET_ENV, process.cwd()), artifactRoot: mkdtempSync(path.join(os.tmpdir(), 'gk-single-')) };
    withRun(config, RUN_A, 'SomeOtherName');
    assert.equal(new WorkspaceService(config).loadRun(STORY, RUN_A).runId, RUN_A);
  });
});

describe('story-analysis boundary', () => {
  const rootIn = (project: string): Dossier => ({ rootId: STORY, items: [{ id: STORY, sourceUrl: url(project) }] }) as unknown as Dossier;
  const bound = (target: AdoTarget): GatekeeperConfig => configForTarget(loadConfig(MULTI_ENV, process.cwd()), target);

  it('flags a root story that reports another project, case-insensitively and only with several projects', () => {
    assert.equal(rootProjectProblem(rootIn('Alpha'), bound(ALPHA)), null);
    assert.equal(rootProjectProblem(rootIn('alpha'), bound(ALPHA)), null);
    assert.match(rootProjectProblem(rootIn('Beta'), bound(ALPHA))!, /belongs to project "Beta", not "Alpha"/);
    assert.equal(rootProjectProblem(rootIn('Beta'), loadConfig(TEST_TARGET_ENV, process.cwd())), null, 'one project: unchanged');
    assert.equal(rootProjectProblem({ rootId: STORY, items: [] } as unknown as Dossier, bound(ALPHA)), null);
    assert.match(rootProjectProblem(rootIn('My%20Project'), bound(ALPHA))!, /"My Project"/);
  });

  const outcome = (calls = syntheticToolCalls()): ClaudeRunOutcome => ({
    ok: true, failure: null,
    init: { model: 'claude-test', permissionMode: 'dontAsk', tools: ['ToolSearch'], mcpServers: [], sessionId: 's', claudeCodeVersion: 't' },
    result: { subtype: 'success', isError: false, resultText: '', structuredOutput: validAnalysis(), totalCostUsd: 0.1, numTurns: 1, durationMs: 1, permissionDenials: [], apiErrorStatus: null, terminalReason: null },
    toolCalls: calls, process: { exitCode: 0, signal: null, timedOut: false, durationMs: 1 }, stderrTail: '', args: [],
  });
  const reportedIn = (project: string) => syntheticToolCalls().map((c) => ({ ...c, resultText: (c.resultText ?? '').replace('"System.Id":1001,', `"System.Id":1001,"System.TeamProject":"${project}",`) }));

  it('stops an analysis whose root story is in another project before anything is written', async () => {
    const base = loadConfig(MULTI_ENV, process.cwd());
    const config = { ...configForTarget(base, base.targets[0]), artifactRoot: mkdtempSync(path.join(os.tmpdir(), 'gk-wrongproject-')) };
    const input = { storyId: STORY, source: 'url' as const, project: 'Alpha' };
    await assert.rejects(analyzeStory(input, config, { run: async () => outcome(reportedIn('Beta')), executable: 'unused', plan: TEST_PLAN }), (e: unknown) => e instanceof AdoProjectError && e.code === 'mismatch');
    assert.deepEqual(readdirSync(config.artifactRoot), [], 'no run was recorded, so it can never become false project evidence');
    const ok = await analyzeStory(input, config, { run: async () => outcome(reportedIn('Alpha')), executable: 'unused', plan: TEST_PLAN });
    assert.equal(ok.status, 'complete', ok.issues.map((i) => i.message).join('; '));
    const manifest = JSON.parse(readFileSync(path.join(ok.artifactDir!, 'manifest.json'), 'utf8'));
    assert.equal(manifest.inputProject, 'Alpha', 'the analysis-only run keeps its legacy manifest and records its project as inputProject');
  });

  it('harvests with the story target of one project', () => {
    const dossier = harvestDossier(syntheticToolCalls(), { rootId: STORY, limits: bound(BETA).limits, target: bound(BETA).target, retrievedAt: '2026-01-01T00:00:00.000Z' });
    assert.ok(dossier.items.find((i) => i.id === STORY)!.sourceUrl.includes('/Beta/'));
  });
});

describe('only the projects listed in ADO_PROJECTS are enabled', () => {
  const ALPHA_ONLY_ENV = { ...ORG_ONLY, ADO_PROJECTS: 'Alpha' };
  const alphaOnly = (): GatekeeperConfig => ({ ...loadConfig(ALPHA_ONLY_ENV, process.cwd()), artifactRoot: mkdtempSync(path.join(os.tmpdir(), 'gk-alpha-only-')) });

  it('works with one project alone and needs nothing for any other', () => {
    const config = loadConfig(ALPHA_ONLY_ENV, process.cwd());
    assert.deepEqual(config.targets, [ALPHA]);
    assert.deepEqual(config.target, ALPHA, 'one enabled project is used directly: nothing to select');
    assert.equal(configForStory(config, STORY), config);
    const bare = resolveStoryForCommand([String(STORY)], config, 'create');
    assert.equal(bare.input.project, 'Alpha');
    assert.equal(bare.config, config);
    assert.equal(resolveStoryForCommand([url('alpha')], config, 'create').input.project, 'Alpha');
  });

  it('never accepts a story of a project that is not enabled, and says why', () => {
    const config = loadConfig(ALPHA_ONLY_ENV, process.cwd());
    assert.throws(() => resolveStoryForCommand([url('Beta')], config, 'create'), (e: unknown) => e instanceof InputError && /Only the projects enabled in the configuration/.test(e.message));
    assert.throws(() => resolveStoryForCommand([url('Beta')], config, 'existing'), InputError);
  });

  it('refuses a run recorded for a project that is not enabled, and accepts its own or an unrecorded one', () => {
    const config = alphaOnly();
    withRun(config, RUN_A, 'Beta');
    withRun(config, RUN_B, 'Alpha');
    const service = new WorkspaceService(config);
    assert.throws(() => service.loadRun(STORY, RUN_A), (e: unknown) => e instanceof WorkspaceError && e.code === 'invalid-state' && /Beta/.test(e.message));
    assert.equal(service.loadRun(STORY, RUN_B).runId, RUN_B);
    const bare = { ...alphaOnly() };
    withRun(bare, RUN_A);
    assert.equal(new WorkspaceService(bare).loadRun(STORY, RUN_A).runId, RUN_A, 'a historical run that records no project is not refused');
  });

  it('keeps the single-project keys unenforced, exactly as before', () => {
    const legacy = loadConfig(TEST_TARGET_ENV, process.cwd());
    assert.equal(legacy.multiProject, undefined);
    assert.equal(rootProjectProblem({ rootId: STORY, items: [{ id: STORY, sourceUrl: url('Elsewhere') }] } as unknown as Dossier, legacy), null);
  });

  it('refuses a root story that reports another project, with one enabled project', () => {
    const config = loadConfig(ALPHA_ONLY_ENV, process.cwd());
    assert.match(rootProjectProblem({ rootId: STORY, items: [{ id: STORY, sourceUrl: url('Beta') }] } as unknown as Dossier, config)!, /belongs to project "Beta", not "Alpha"/);
    assert.equal(rootProjectProblem({ rootId: STORY, items: [{ id: STORY, sourceUrl: url('alpha') }] } as unknown as Dossier, config), null);
  });
});
