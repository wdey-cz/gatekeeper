// Milestone R.1: frozen compatibility contracts. The rename to Gatekeeper is display-only; these values
// are persisted in artifacts, approvals, browser profiles or Azure DevOps and must not change.
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { loadConfig, sm1EnvSources } from '../core/config';
import { DEFAULT_PLAYWRIGHT_MCP_VERSION, resolveProfileDir } from '../core/browser/config';
import { DATA_POLICY_VERSION } from '../../projects/sm1/policy';
import { buildDescriptionHtml, publicationMarker } from '../core/publish/adoFormat';
import { provenanceAuthor } from '../core/publish/identity';
import type { TestCase } from '../core/schemas/testDesign';
import { Application, BrowserChannel, EXECUTION_ENGINE, EXECUTION_ENGINE_4B1, ExecutionEnvironment } from '../core/execution/schema';
import { DEFAULT_UI_PORT, parsePort } from '../core/server/main';
import { TEST_TARGET_ENV } from '../core/__tests__/fixtures/target';

const REPO = path.resolve(__dirname, '..', '..', '..');
const pkg = JSON.parse(readFileSync(path.join(REPO, 'package.json'), 'utf8')) as { name: string; version: string; private: boolean; bin: Record<string, string>; scripts: Record<string, string> };

describe('package identity', () => {
  it('is gatekeeper 0.1.0, private, with a repository-local bin entry', () => {
    assert.equal(pkg.name, 'gatekeeper');
    assert.equal(pkg.version, '0.1.0');
    assert.equal(pkg.private, true);
    assert.deepEqual(pkg.bin, { gatekeeper: 'bin/gatekeeper.cjs' });
  });

  it('package-lock.json carries the same identity', () => {
    const lock = JSON.parse(readFileSync(path.join(REPO, 'package-lock.json'), 'utf8')) as { name: string; version: string; packages: Record<string, { name?: string; version?: string; bin?: unknown }> };
    assert.equal(lock.name, 'gatekeeper');
    assert.equal(lock.version, '0.1.0');
    assert.equal(lock.packages[''].name, 'gatekeeper');
    assert.equal(lock.packages[''].version, '0.1.0');
    assert.deepEqual(lock.packages[''].bin, { gatekeeper: 'bin/gatekeeper.cjs' });
  });
});

describe('legacy npm scripts are unchanged', () => {
  const LEGACY: Record<string, string> = {
    sm1: 'tsx src/sm1/cli.ts sm1',
    'sm1:analyze': 'tsx src/sm1/cli.ts analyze',
    'sm1:generate': 'tsx src/sm1/cli.ts generate',
    'sm1:workspace': 'tsx src/sm1/publish/cli.ts workspace',
    'sm1:publish': 'tsx src/sm1/publish/cli.ts publish',
    // R.5 (deliberate change, the only legacy script whose body changed): the core tests moved with their
    // code out of src/sm1, so this name is now an alias of the canonical suite. It runs the same tests.
    'sm1:test': 'npm run gatekeeper:core:test',
    'sm1:ui': 'tsx src/sm1/server/main.ts',
    'sm1:ui:dev': 'tsx src/sm1/server/main.ts --dev',
    'sm1:ui:build': 'vite build --config ui/vite.config.mts ui',
    'sm1:ui:test': 'playwright test --config playwright.ui.config.ts',
    'sm1:browser-check': 'tsx src/sm1/browser/cli.ts',
    'sm1:execute': 'tsx src/sm1/execution/cli.ts',
    'ado:import': 'tsx src/utils/ado/importTestCases.ts',
    'ado:list-suites': 'tsx src/utils/ado/testManagementCli.ts list-suites',
    'ado:create-suite': 'tsx src/utils/ado/testManagementCli.ts create-suite',
    'ado:add-cases': 'tsx src/utils/ado/testManagementCli.ts add-cases',
    'ado:get-points': 'tsx src/utils/ado/testManagementCli.ts get-points',
    'ado:update-outcome': 'tsx src/utils/ado/testManagementCli.ts update-outcome',
    'ado:test': 'node --import tsx --test "src/utils/ado/**/*.test.ts"',
  };
  for (const [name, command] of Object.entries(LEGACY)) it(name, () => assert.equal(pkg.scripts[name], command));

  it('R.5 aliases run the canonical scripts and never recurse', () => {
    const ALIASES: Record<string, string> = {
      'sm1:test': 'gatekeeper:core:test',
      'gatekeeper:ui': 'sm1:ui', 'gatekeeper:ui:dev': 'sm1:ui:dev', 'gatekeeper:ui:build': 'sm1:ui:build', 'gatekeeper:ui:test': 'sm1:ui:test',
    };
    for (const [alias, target] of Object.entries(ALIASES)) {
      assert.equal(pkg.scripts[alias], `npm run ${target}`, alias);
      assert.ok(pkg.scripts[target], `${target} exists`);
      assert.doesNotMatch(pkg.scripts[target], new RegExp(`npm run ${alias}\\b`), `${target} must not call back into ${alias}`);
    }
  });

  it('every test file belongs to exactly one suite: no omission and no double execution', () => {
    const SUITES: Record<string, RegExp[]> = {
      'gatekeeper:test': [/^src\/gatekeeper\/__tests__\//],
      'gatekeeper:core:test': [/^src\/gatekeeper\/core\//, /^src\/projects\//],
      'ado:test': [/^src\/utils\/ado\//],
    };
    const found: string[] = [];
    (function walk(dir: string) {
      for (const e of readdirSync(path.join(REPO, dir), { withFileTypes: true })) {
        const p = `${dir}/${e.name}`;
        if (e.isDirectory()) walk(p); else if (e.name.endsWith('.test.ts')) found.push(p);
      }
    })('src');
    assert.ok(found.length >= 20, `found ${found.length} test files`);
    for (const f of found) {
      const owners = Object.entries(SUITES).filter(([, res]) => res.some((re) => re.test(f))).map(([s]) => s);
      assert.equal(owners.length, 1, `${f} must belong to exactly one suite, got [${owners.join(', ')}]`);
    }
  });

  it('every legacy entry module still runs when executed directly (require.main guard present)', () => {
    for (const f of ['src/sm1/cli.ts', 'src/sm1/publish/cli.ts', 'src/sm1/browser/cli.ts', 'src/sm1/execution/cli.ts', 'src/sm1/server/main.ts', 'src/utils/ado/testManagementCli.ts']) {
      // R.5: the legacy paths are forwarding wrappers; the guard (block or single statement) must still be there.
      assert.match(readFileSync(path.join(REPO, f), 'utf8'), /\nif \(require\.main === module\)/, f);
    }
  });
});

describe('configuration and storage compatibility', () => {
  it('legacy SM1_* settings keep working unchanged (GATEKEEPER_* aliases added in R.2)', () => {
    // The repository's own .env may use either target form; the empty dictionary keys keep this test on the single-project keys.
    const env = sm1EnvSources(REPO, { ...TEST_TARGET_ENV, ADO_PROJECTS: '', ADO_PLAN_IDS: '', ADO_PLAN_NAMES: '', SM1_MODEL: 'sonnet', SM1_MAX_TEST_CASES: '12' });
    const config = loadConfig(env, REPO);
    assert.equal(config.model, 'sonnet');
    assert.equal(config.generation.maxTestCases, 12);
  });

  it('the SM1 artifact root is pipeline_artifacts/sm1 (storage Stage A) and skills keep their sm1-* paths', () => {
    const config = loadConfig({ ...TEST_TARGET_ENV }, REPO);
    assert.equal(config.artifactRoot, path.join(REPO, 'pipeline_artifacts', 'sm1'));
    // R.4 (deliberate update): headless sessions use the generic gatekeeper-* skills with the project's
    // knowledge as data; the legacy sm1-* skills stay in place for interactive use (/sm1-analyze and so on).
    assert.equal(config.skillPath, path.join(REPO, '.claude', 'skills', 'gatekeeper-analyze', 'SKILL.md'));
    assert.equal(config.execution.executeSkillPath, path.join(REPO, '.claude', 'skills', 'gatekeeper-execute', 'SKILL.md'));
    for (const s of ['sm1-analyze', 'sm1-generate', 'sm1-review', 'sm1-execution-plan', 'sm1-execute', 'sm1-publish']) {
      assert.ok(existsSync(path.join(REPO, '.claude', 'skills', s, 'SKILL.md')), `${s} must stay`);
    }
  });

  it('browser profiles keep the sm1-aification root, naming and override rule', () => {
    const lad = path.resolve('C:\\Users\\someone\\AppData\\Local');
    assert.equal(resolveProfileDir('devtest', {}, lad), path.join(lad, 'sm1-aification', 'playwright-profiles', 'devtest-msedge'));
    assert.equal(resolveProfileDir('qastage', {}, lad), path.join(lad, 'sm1-aification', 'playwright-profiles', 'qastage-msedge'));
    const custom = path.resolve('D:\\profiles\\edge');
    assert.equal(resolveProfileDir('devtest', { SM1_BROWSER_PROFILE_DIR: custom }, lad), custom);
    assert.equal(resolveProfileDir('qastage', { SM1_BROWSER_PROFILE_DIR: custom }, lad), `${custom}-qastage`);
  });

  it('the Workspace port default and validation are unchanged', () => {
    assert.equal(DEFAULT_UI_PORT, 5174);
    assert.equal(parsePort(undefined), 5174);
    assert.equal(parsePort('6000'), 6000);
    assert.throws(() => parsePort('80'), /SM1_UI_PORT/);
  });

  it('the Playwright MCP default version is unchanged', () => { assert.equal(DEFAULT_PLAYWRIGHT_MCP_VERSION, '0.0.86'); });
});

describe('persisted identifiers are frozen', () => {
  it('ADO marker prefix sm1-<storyId>-<hash12>', () => {
    assert.equal(publicationMarker(189489, '0123456789abcdef0123'), 'sm1-189489-0123456789ab');
  });

  it('ADO description provenance text', () => {
    // R.4 (deliberate update): the author is now a parameter (default "SM1"), so the source no longer holds the
    // literal; the SM1 output is pinned byte for byte instead (here and in compatibility.test.ts).
    const c = { objective: 'o', preconditions: [], testData: [], blockers: [], assumptionDependencies: [] } as unknown as TestCase;
    const prov = { storyId: 5, generationRunId: '20260101T000000Z-aaaaaa', localCaseId: 'TC-001', caseRevision: 1, contentHash: 'ab'.repeat(32), publicationId: 'P20260101T000000Z-abcdef' };
    const legacy = '<p><i>Created by SM1 from story #5 (generation run 20260101T000000Z-aaaaaa, TC-001 revision 1, content abababababab; publication P20260101T000000Z-abcdef). Approved by a human reviewer before publication.</i></p></div>';
    assert.ok(buildDescriptionHtml(c, prov).endsWith(legacy));
    assert.ok(buildDescriptionHtml(c, { ...prov, author: provenanceAuthor('sm1-legacy', 'Anything') }).endsWith(legacy));
  });

  it('execution engine literals stay readable', () => {
    assert.equal(EXECUTION_ENGINE, 'Milestone 4B.2 execution engine (npm run sm1:execute or the Execute tab), approved cases only');
    assert.equal(EXECUTION_ENGINE_4B1, 'not implemented (Milestone 4B.1: planning and approval only)');
  });

  it('application, environment, browser and data policy values', () => {
    // Milestone R.4: the schemas are project-scoped strings now; every historical value stays readable,
    // and the SM1 project still has exactly these applications and environments (see projects.test.ts).
    for (const v of ['orion', 'compass', 'other', 'unknown']) assert.equal(Application.parse(v), v);
    for (const v of ['devtest', 'qastage']) assert.equal(ExecutionEnvironment.parse(v), v);
    assert.equal(BrowserChannel.parse('msedge'), 'msedge');
    assert.equal(DATA_POLICY_VERSION, '2');
  });

  it('gateway, guard, session and prompt identifiers', () => {
    const read = (f: string) => readFileSync(path.join(REPO, f), 'utf8');
    assert.match(read('src/gatekeeper/core/browser/gateway.ts'), /sm1ActionId/);
    assert.match(read('src/gatekeeper/core/browser/guard/browserGuard.ts'), /SM1_BROWSER_GUARD_POLICY/);
    // R.5: the guard executable moved to the Gatekeeper core; its handoff variable names are unchanged.
    assert.match(read('src/gatekeeper/core/publish/guard/mcpWriteGuard.mjs'), /SM1_GUARD_AUTH_FILE/);
    assert.match(read('src/gatekeeper/core/server/security.ts'), /export const COOKIE = 'sm1_session'/);
    assert.match(read('src/gatekeeper/core/server/security.ts'), /export const CSRF_HEADER = 'x-sm1-csrf'/);
    // R.4 (deliberate update): the prompt roles are "Gatekeeper" with the project named explicitly; the
    // delimiters, evidence markers and sm1ActionId stay. The Workspace never reads prompt text for job stages (R.3).
    assert.match(read('src/gatekeeper/core/execution/prompt.ts'), /You are the Gatekeeper execution planner for project \$\{projectName\(project\)\}/);
    assert.match(read('src/gatekeeper/core/execution/prompt.ts'), /You are the Gatekeeper test execution agent for project \$\{projectName\(project\)\}/);
    assert.doesNotMatch(read('src/gatekeeper/core/execution/prompt.ts'), /You are the SM1 /);
    assert.doesNotMatch(read('src/gatekeeper/core/server/app.ts'), /\.test\(req\.appendSystemPrompt\)/);
    // R.5 (deliberate update): the delimiters are unchanged; the module moved to the Gatekeeper core.
    assert.match(read('src/gatekeeper/core/prompt.ts'), /<<<SM1_\$\{label\}_BEGIN/);
  });
});
