// Milestone R.2: configuration architecture. Canonical GATEKEEPER_* names, legacy SM1_* aliases, source
// precedence, conflicts, provenance, loader integration, security and historical compatibility. Fully
// synthetic: temporary repositories with synthetic .env files and in-memory environments. No Claude
// session, no browser, no Azure DevOps, and never the owner's .env.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  aliasesIn, applyResolution, CONFIGURATION_ALIASES, ConfigurationConflictError, configurationSummary, INTERNAL_HANDOFF_VARIABLES,
  presentInternalNames, readConfigSources, resolveSettings, settingLabel, UNALIASED_VARIABLES, unknownGatekeeperNames, type ConfigSources,
} from '../env';
import { runGatekeeper } from '../cli';
import { loadConfig, sm1EnvSources } from '../core/config';
import { BROWSER_ENV_KEYS, BrowserConfigError, browserEnvSources, loadEnvironmentBrowserConfig, resolveProfileDir } from '../core/browser/config';
import { loadBrowserCheckConfig } from '../../projects/sm1/browser-check/config';
import { browserClaudeBaseEnv } from '../core/browser/agent';
import { buildClaudeEnv } from '../core/runtime/claude';
import { resolveGeneratorAgent, resolveHealerAgent, resolvePlannerAgent, resolvePlaywrightVision, resolveUiPort, resolveUiVariant, startWorkspace, UI_FOLDERS } from '../core/server/main';
import { loadTestManagementConfig, readEnvSources } from '../../utils/ado/testManagementConfig';
import { publicationMarker } from '../core/publish/adoFormat';
import { EXECUTION_ENGINE } from '../core/execution/schema';

const REPO = path.resolve(__dirname, '..', '..', '..');
const TARGET = ['ADO_ORG=ExampleOrg', 'ADO_PROJECT=ExampleProject', 'ADO_PLAN_ID=50', 'ADO_PLAN_NAME=Example Test Plan'];
const URLS = ['DEVTEST_ORION=https://devtest.cozeva.com/orion/queue', 'DEVTEST_COMPASS=https://devtest.cozeva.com/compass/ui/main'];
const FAKE_PAT = 'fake-pat-0123456789abcdefghijklmnopqrstuvwxyz';
const FAKE_REVIEWERS = 'alice.reviewer,bob.reviewer';
const FAKE_EMAIL = 'synthetic.sso@example.invalid';

/** A synthetic repository whose path contains a space, with the given .env lines. */
function repo(lines: string[] | null = []): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gk env '));
  if (lines !== null) writeFileSync(path.join(dir, '.env'), [...TARGET, ...lines].join('\n'));
  return dir;
}
const src = (dotenv: Record<string, string>, proc: Record<string, string | undefined> = {}): ConfigSources => ({ process: proc, dotenv, dotenvPresent: true });
const prov = (r: ReturnType<typeof resolveSettings>, canonical: string) => r.settings.find((s) => s.canonical === canonical)!;
const legacyOf = (canonical: string) => CONFIGURATION_ALIASES.find((s) => s.canonical === canonical)!.legacy[0];
const io = () => { const o = { out: '', err: '' }; return { o, io: { out: (t: string) => { o.out += t; }, err: (t: string) => { o.err += t; } } }; };

describe('alias registry', () => {
  it('maps every canonical name to exactly one legacy name with the same suffix', () => {
    assert.ok(CONFIGURATION_ALIASES.length >= 39);
    const names = new Set<string>();
    for (const s of CONFIGURATION_ALIASES) {
      assert.match(s.canonical, /^GATEKEEPER_[A-Z0-9_]+$/);
      assert.deepEqual(s.legacy, [s.canonical.replace(/^GATEKEEPER_/, 'SM1_')], s.canonical);
      for (const n of [s.canonical, ...s.legacy]) { assert.ok(!names.has(n), `duplicate ${n}`); names.add(n); }
      assert.ok(s.scopes.length > 0 && s.purpose && s.default, s.canonical);
    }
  });

  it('covers every SM1_* setting the loaders read, and nothing internal or test-only', () => {
    const read = (f: string) => readFileSync(path.join(REPO, f), 'utf8');
    const framework = new Set([...read('src/sm1/config.ts').matchAll(/['.](SM1_[A-Z0-9_]+)/g)].map((m) => m[1]));
    const registered = new Set(aliasesIn('framework').map((s) => s.legacy[0]));
    for (const n of framework) assert.ok(registered.has(n), `framework setting ${n} is registered`);
    const browser = new Set(aliasesIn('browser').map((s) => s.legacy[0]));
    for (const n of BROWSER_ENV_KEYS.filter((k) => k.startsWith('SM1_'))) assert.ok(browser.has(n), `browser setting ${n} is registered`);
    assert.deepEqual(aliasesIn('workspace').map((s) => s.canonical), ['GATEKEEPER_UI_PORT', 'GATEKEEPER_UI', 'GATEKEEPER_PLANNER_AGENT', 'GATEKEEPER_GENERATOR_AGENT', 'GATEKEEPER_HEALER_AGENT', 'GATEKEEPER_PLAYWRIGHT_VISION']);
    for (const internal of ['SM1_GUARD_AUTH_FILE', 'SM1_GUARD_AUTH_SHA256', 'SM1_BROWSER_GUARD_POLICY', 'SM1_BROWSER_GUARD_SHA256', 'SM1_E2E_PORT', 'SM1_E2E_WRITES']) {
      assert.ok(!CONFIGURATION_ALIASES.some((s) => s.legacy.includes(internal) || s.canonical === internal.replace('SM1_', 'GATEKEEPER_')), `${internal} is not aliased`);
      assert.ok(UNALIASED_VARIABLES[internal], `${internal} is classified`);
    }
    assert.deepEqual([...INTERNAL_HANDOFF_VARIABLES].sort(), ['SM1_BROWSER_GUARD_POLICY', 'SM1_BROWSER_GUARD_SHA256', 'SM1_GUARD_AUTH_FILE', 'SM1_GUARD_AUTH_SHA256']);
    for (const keep of ['ADO_ORG', 'ADO_PROJECT', 'ADO_PLAN_ID', 'ADO_PLAN_NAME', 'ADO_PAT', 'ADO_ALLOW_WRITES', 'ADO_STORY', 'DEVTEST_ORION', 'DEVTEST_COMPASS', 'QASTAGE_ORION', 'QASTAGE_COMPASS', 'SSO_EMAIL', 'SSO_EMAIL_ALTERNATE']) {
      assert.ok(!CONFIGURATION_ALIASES.some((s) => s.legacy.includes(keep)), `${keep} is not renamed`);
    }
  });

  it('no canonical name looks like a credential (child-process stripping stays complete)', () => {
    for (const s of CONFIGURATION_ALIASES) assert.doesNotMatch(s.canonical, /(^|_)(PAT|TOKEN|SECRET|PASSWORD|API_KEY|KEY)$/, s.canonical);
  });

  it('marks the security-relevant settings', () => {
    const security = CONFIGURATION_ALIASES.filter((s) => s.securityRelevant).map((s) => s.canonical);
    for (const n of ['GATEKEEPER_AUTHORIZED_REVIEWERS', 'GATEKEEPER_ALLOW_TICKET_VALUES', 'GATEKEEPER_ARTIFACT_ROOT', 'GATEKEEPER_CLAUDE_PATH', 'GATEKEEPER_BROWSER_PROFILE_DIR',
      'GATEKEEPER_EXECUTION_ENV', 'GATEKEEPER_BROWSER_CHANNEL', 'GATEKEEPER_BROWSER_MAX_TOOL_CALLS', 'GATEKEEPER_PUBLISH_MAX_OPS_PER_SESSION', 'GATEKEEPER_DEFAULT_LINK_TYPE']) assert.ok(security.includes(n), n);
  });
});

describe('alias resolution', () => {
  it('neither name: default; only legacy: legacy; only canonical: canonical', () => {
    const r = resolveSettings(src({ SM1_MODEL: 'sonnet' }, { GATEKEEPER_TIMEOUT_MS: '60000' }));
    const model = prov(r, 'GATEKEEPER_MODEL');
    assert.equal(model.status, 'legacy');
    assert.deepEqual(model.suppliedAs, [{ name: 'SM1_MODEL', source: 'dotenv' }]);
    assert.equal(model.legacyAliasUsed, true);
    assert.equal(model.displayName, 'SM1_MODEL');
    assert.equal(r.values.get('GATEKEEPER_MODEL'), 'sonnet');
    const t = prov(r, 'GATEKEEPER_TIMEOUT_MS');
    assert.equal(t.status, 'canonical');
    assert.equal(t.source, 'process');
    assert.equal(t.legacyAliasUsed, false);
    assert.equal(t.displayName, 'GATEKEEPER_TIMEOUT_MS');
    const d = prov(r, 'GATEKEEPER_MAX_DEPTH');
    assert.equal(d.status, 'default');
    assert.equal(d.source, 'default');
    assert.equal(r.values.has('GATEKEEPER_MAX_DEPTH'), false);
    assert.equal(r.conflicts.length, 0);
  });

  it('both names with equal values: accepted, canonical displayed, both recorded', () => {
    const r = resolveSettings(src({ SM1_UI_PORT: '5180' }, { GATEKEEPER_UI_PORT: '5180' }));
    const p = prov(r, 'GATEKEEPER_UI_PORT');
    assert.equal(p.status, 'both-equal');
    assert.equal(p.multipleAliases, true);
    assert.equal(p.source, 'mixed');
    assert.equal(p.displayName, 'GATEKEEPER_UI_PORT');
    assert.deepEqual(p.suppliedAs.map((x) => x.name), ['GATEKEEPER_UI_PORT', 'SM1_UI_PORT']);
    assert.equal(r.values.get('GATEKEEPER_UI_PORT'), '5180');
  });

  it('both names with different values: conflict, no value chosen', () => {
    const r = resolveSettings(src({ SM1_UI_PORT: '5174' }, { GATEKEEPER_UI_PORT: '5180' }));
    assert.equal(prov(r, 'GATEKEEPER_UI_PORT').status, 'conflict');
    assert.equal(r.values.has('GATEKEEPER_UI_PORT'), false);
    assert.deepEqual(r.conflicts.map((c) => c.canonical), ['GATEKEEPER_UI_PORT']);
  });

  it('several conflicts are reported together, by name and source only', () => {
    const r = resolveSettings(src({ SM1_MODEL: 'opus', GATEKEEPER_MAX_TEST_CASES: '10' }, { GATEKEEPER_MODEL: 'haiku', SM1_MAX_TEST_CASES: '20' }));
    assert.equal(r.conflicts.length, 2);
    const e = new ConfigurationConflictError(r.conflicts);
    assert.match(e.message, /GATEKEEPER_MODEL \(process environment\) and SM1_MODEL \(repository \.env\)/);
    assert.match(e.message, /GATEKEEPER_MAX_TEST_CASES \(repository \.env\) and SM1_MAX_TEST_CASES \(process environment\)/);
    for (const v of ['opus', 'haiku', '10', '20']) assert.ok(!e.message.includes(`"${v}"`) && !e.message.includes(`=${v}`), `value ${v} not shown`);
    assert.doesNotMatch(e.message, /haiku|opus/);
    assert.deepEqual(e.names, [['GATEKEEPER_MODEL', 'SM1_MODEL'], ['GATEKEEPER_MAX_TEST_CASES', 'SM1_MAX_TEST_CASES']]);
  });

  it('an explicitly empty value counts as set: empty vs. a value is a conflict, empty alone keeps the loader behavior', () => {
    const r = resolveSettings(src({ SM1_AUTHORIZED_REVIEWERS: '' }, { GATEKEEPER_AUTHORIZED_REVIEWERS: 'alice' }));
    assert.equal(prov(r, 'GATEKEEPER_AUTHORIZED_REVIEWERS').status, 'conflict');
    const empty = resolveSettings(src({ SM1_MAX_TEST_CASES: '' }));
    assert.equal(prov(empty, 'GATEKEEPER_MAX_TEST_CASES').status, 'legacy');
    assert.equal(empty.values.get('GATEKEEPER_MAX_TEST_CASES'), '');
    const root = repo(['GATEKEEPER_MAX_TEST_CASES=']);
    assert.equal(loadConfig(sm1EnvSources(root, {}), root).generation.maxTestCases, 40, 'empty int still means the default');
    const emptyRoot = repo(['GATEKEEPER_ARTIFACT_ROOT=']);
    assert.throws(() => loadConfig(sm1EnvSources(emptyRoot, {}), emptyRoot), /GATEKEEPER_ARTIFACT_ROOT must be a subdirectory/, 'empty artifact root is still rejected');
  });

  it('values are compared exactly (no normalization that could widen meaning)', () => {
    assert.equal(prov(resolveSettings(src({ SM1_ALLOW_TICKET_VALUES: 'true' }, { GATEKEEPER_ALLOW_TICKET_VALUES: 'TRUE' })), 'GATEKEEPER_ALLOW_TICKET_VALUES').status, 'conflict');
    assert.equal(prov(resolveSettings(src({ SM1_AUTHORIZED_REVIEWERS: 'alice,bob' }, { GATEKEEPER_AUTHORIZED_REVIEWERS: 'alice, bob' })), 'GATEKEEPER_AUTHORIZED_REVIEWERS').status, 'conflict');
  });

  it('unknown GATEKEEPER_* names are reported, never used; internal names are never aliased', () => {
    const s = src({ GATEKEEPER_MODLE: 'haiku', GATEKEEPER_GUARD_AUTH_FILE: 'x' }, { GATEKEEPER_E2E_PORT: '1', SM1_GUARD_AUTH_FILE: 'y' });
    assert.deepEqual(unknownGatekeeperNames(s), ['GATEKEEPER_E2E_PORT', 'GATEKEEPER_GUARD_AUTH_FILE', 'GATEKEEPER_MODLE']);
    assert.equal(prov(resolveSettings(s), 'GATEKEEPER_MODEL').status, 'default');
    assert.deepEqual(presentInternalNames(s), [{ name: 'SM1_GUARD_AUTH_FILE', source: 'process' }]);
  });
});

describe('GATEKEEPER_UI frontend selection', () => {
  it('unset, empty and v1 serve ui/; v2 serves ui-v2/; the legacy name and the repository .env work', () => {
    const root = repo([]);
    assert.equal(resolveUiVariant(root, {}), 'v1');
    assert.equal(resolveUiVariant(root, { GATEKEEPER_UI: '' }), 'v1');
    assert.equal(resolveUiVariant(root, { GATEKEEPER_UI: 'v1' }), 'v1');
    assert.equal(resolveUiVariant(root, { GATEKEEPER_UI: 'v2' }), 'v2');
    assert.equal(resolveUiVariant(root, { SM1_UI: 'v2' }), 'v2');
    assert.equal(resolveUiVariant(repo(['GATEKEEPER_UI=v2']), {}), 'v2');
    assert.deepEqual(UI_FOLDERS, { v1: 'ui', v2: 'ui-v2' });
  });

  it('an invalid value fails clearly, naming the setting; conflicting names are refused', () => {
    const root = repo([]);
    assert.throws(() => resolveUiVariant(root, { GATEKEEPER_UI: 'v3' }), /GATEKEEPER_UI must be v1 or v2/);
    assert.throws(() => resolveUiVariant(root, { GATEKEEPER_UI: '../ui' }), /must be v1 or v2/);
    assert.throws(() => resolveUiVariant(root, { SM1_UI: 'V2' }), /SM1_UI must be v1 or v2/);
    assert.throws(() => resolveUiVariant(root, { GATEKEEPER_UI: 'v1', SM1_UI: 'v2' }), ConfigurationConflictError);
  });
});

describe('configuration sources', () => {
  it('same name in both sources: the process environment wins, including an empty value', () => {
    const root = repo(['SM1_UI_PORT=5174']);
    assert.equal(resolveUiPort(root, { SM1_UI_PORT: '5180' }), 5180);
    assert.equal(resolveUiPort(root, { SM1_UI_PORT: '' }), 5174, 'empty in the environment overrides .env and means the default');
    assert.equal(resolveUiPort(root, {}), 5174);
  });

  it('canonical and legacy names in different sources with different values are a conflict', () => {
    const root = repo(['SM1_UI_PORT=5174']);
    assert.throws(() => resolveUiPort(root, { GATEKEEPER_UI_PORT: '5180' }), (e: unknown) => {
      assert.ok(e instanceof ConfigurationConflictError);
      assert.match(e.message, /GATEKEEPER_UI_PORT \(process environment\) and SM1_UI_PORT \(repository \.env\)/);
      assert.doesNotMatch(e.message, /5174|5180/);
      return true;
    });
    assert.equal(resolveUiPort(root, { GATEKEEPER_UI_PORT: '5174' }), 5174, 'equal values across sources are accepted');
  });

  it('reads canonical names from the repository .env and from the process environment', () => {
    const root = repo(['GATEKEEPER_MODEL=sonnet', 'GATEKEEPER_UI_PORT=5190', 'GATEKEEPER_BROWSER_MODEL=haiku', ...URLS]);
    assert.equal(loadConfig(sm1EnvSources(root, {}), root).model, 'sonnet');
    assert.equal(loadConfig(sm1EnvSources(root, { GATEKEEPER_MAX_TEST_CASES: '12' }), root).generation.maxTestCases, 12);
    assert.equal(resolveUiPort(root, {}), 5190);
    assert.equal(loadEnvironmentBrowserConfig('devtest', browserEnvSources(root, {}), root).model, 'haiku');
  });

  it('never mutates process.env and never copies .env values into it', () => {
    const before = JSON.stringify(process.env);
    const root = repo(['GATEKEEPER_MODEL=sonnet', 'SM1_UI_PORT=5174', `ADO_PAT=${FAKE_PAT}`, 'GATEKEEPER_BROWSER_HEADLESS=true', ...URLS]);
    sm1EnvSources(root);
    browserEnvSources(root);
    resolveUiPort(root);
    configurationSummary(readConfigSources(root));
    assert.equal(JSON.stringify(process.env), before);
    assert.equal(process.env.GATEKEEPER_MODEL, undefined);
  });

  it('the resolved views stay narrow: the framework view drops the PAT; the browser view holds only its keys', () => {
    const root = repo([`ADO_PAT=${FAKE_PAT}`, 'GATEKEEPER_BROWSER_HEADLESS=true', `SSO_EMAIL=${FAKE_EMAIL}`, 'UNRELATED_SETTING=1']);
    const fw = sm1EnvSources(root, {});
    assert.equal(fw.ADO_PAT, undefined);
    assert.equal(fw.UNRELATED_SETTING, undefined);
    const b = browserEnvSources(root, {});
    assert.deepEqual(Object.keys(b).filter((k) => b[k] !== undefined).sort(), ['SM1_BROWSER_HEADLESS', 'SSO_EMAIL']);
    assert.equal(b.ADO_PAT, undefined);
  });

  it('resolves from the repository wherever the caller is, ignoring an unrelated .env in the caller folder (child process)', () => {
    const root = repo(['GATEKEEPER_MODEL=sonnet', 'SM1_MAX_TEST_CASES=7']);
    const caller = mkdtempSync(path.join(os.tmpdir(), 'gk caller '));
    writeFileSync(path.join(caller, '.env'), ['GATEKEEPER_MODEL=haiku', 'SM1_MODEL=haiku', 'SM1_ARTIFACT_ROOT=elsewhere', 'ADO_ORG=Wrong'].join('\n'));
    const script = path.join(caller, 'probe.cjs');
    writeFileSync(script, [
      `const { register } = require(require.resolve('tsx/cjs/api', { paths: [${JSON.stringify(REPO)}] }));`,
      'register();',
      `const { loadConfig, sm1EnvSources } = require(${JSON.stringify(path.join(REPO, 'src', 'sm1', 'config.ts'))});`,
      `const root = ${JSON.stringify(root)};`,
      'const c = loadConfig(sm1EnvSources(root, {}), root);',
      "process.stdout.write(JSON.stringify({ model: c.model, max: c.generation.maxTestCases, org: c.target.organization, root: require('path').relative(root, c.artifactRoot) }));",
    ].join('\n'));
    const r = spawnSync(process.execPath, [script], { cwd: caller, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot }, encoding: 'utf8', timeout: 60_000, windowsHide: true });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), { model: 'sonnet', max: 7, org: 'ExampleOrg', root: path.join('pipeline_artifacts', 'sm1') });
  });
});

describe('typed configuration through canonical names', () => {
  const load = (lines: string[], env: NodeJS.ProcessEnv = {}) => { const root = repo(lines); return { root, run: () => loadConfig(sm1EnvSources(root, env), root) }; };

  it('existing range, boolean and model validation applies and names the variable the user set', () => {
    assert.throws(load(['GATEKEEPER_MAX_TEST_CASES=999']).run, (e: Error & { setting?: string }) => /^GATEKEEPER_MAX_TEST_CASES must be an integer between 1 and 150/.test(e.message) && e.setting === 'SM1_MAX_TEST_CASES');
    assert.throws(load(['SM1_MAX_TEST_CASES=999']).run, /SM1_MAX_TEST_CASES must be an integer between 1 and 150/);
    assert.throws(load(['GATEKEEPER_ALLOW_TICKET_VALUES=maybe']).run, /GATEKEEPER_ALLOW_TICKET_VALUES must be true or false/);
    assert.throws(load(['GATEKEEPER_MAX_BUDGET_USD=100']).run, /GATEKEEPER_MAX_BUDGET_USD must be a number between 0.1 and 50/);
    assert.throws(load(['GATEKEEPER_MODEL=bad model!']).run, /GATEKEEPER_MODEL has an invalid value/);
    assert.throws(load(['GATEKEEPER_PUBLISH_MODEL=;rm']).run, /GATEKEEPER_PUBLISH_MODEL has an invalid value/);
    assert.throws(load(['GATEKEEPER_DEFAULT_LINK_TYPE=tested-by']).run, /GATEKEEPER_DEFAULT_LINK_TYPE must be one of related, parent, tests, none/);
  });

  it('path validation: the artifact root stays inside the repository; the profile stays outside it', () => {
    assert.throws(load(['GATEKEEPER_ARTIFACT_ROOT=..']).run, /GATEKEEPER_ARTIFACT_ROOT must be a subdirectory of the repository/);
    const root = repo([...URLS]);
    assert.throws(() => loadEnvironmentBrowserConfig('devtest', browserEnvSources(root, { GATEKEEPER_BROWSER_PROFILE_DIR: path.join(root, 'profile') }), root), /GATEKEEPER_BROWSER_PROFILE_DIR must be outside the repository/);
  });

  it('environment validation: only devtest for the browser check; no other environment can be authorized', () => {
    const root = repo([...URLS]);
    assert.throws(() => loadBrowserCheckConfig(browserEnvSources(root, { GATEKEEPER_EXECUTION_ENV: 'qastage' }), root), /GATEKEEPER_EXECUTION_ENV must be "devtest"/);
    assert.throws(() => loadBrowserCheckConfig(browserEnvSources(root, { GATEKEEPER_EXECUTION_ENV: 'production' }), root), BrowserConfigError);
    assert.throws(() => loadBrowserCheckConfig(browserEnvSources(root, {}), root), /GATEKEEPER_EXECUTION_ENV \(or SM1_EXECUTION_ENV\) must be "devtest"/);
    assert.equal(loadBrowserCheckConfig(browserEnvSources(root, { GATEKEEPER_EXECUTION_ENV: 'devtest' }), root).environment, 'devtest');
    assert.throws(() => loadEnvironmentBrowserConfig('production', browserEnvSources(root, {}), root), BrowserConfigError);
  });

  it('Microsoft Edge stays mandatory under the canonical name', () => {
    const root = repo([...URLS]);
    assert.throws(() => loadEnvironmentBrowserConfig('devtest', browserEnvSources(root, { GATEKEEPER_BROWSER_CHANNEL: 'chrome' }), root), /GATEKEEPER_BROWSER_CHANNEL must be msedge/);
    assert.equal(loadEnvironmentBrowserConfig('devtest', browserEnvSources(root, { GATEKEEPER_BROWSER_CHANNEL: 'msedge' }), root).browser, 'msedge');
    assert.throws(() => loadEnvironmentBrowserConfig('devtest', browserEnvSources(root, { GATEKEEPER_BROWSER_CHANNEL: 'msedge', SM1_BROWSER_CHANNEL: 'chromium' }), root), /Configuration conflict/);
  });

  it('defaults are unchanged when nothing is configured', () => {
    const root = repo([...URLS]);
    const c = loadConfig(sm1EnvSources(root, {}), root);
    assert.equal(c.model, 'opus');
    assert.equal(c.timeoutMs, 900_000);
    assert.equal(c.maxBudgetUsd, 5);
    assert.equal(c.generation.maxTestCases, 40);
    assert.equal(c.generation.allowTicketValues, false);
    assert.deepEqual(c.publish.authorizedReviewers, []);
    assert.equal(c.publish.model, 'sonnet');
    assert.equal(c.publish.defaultLinkRel, 'System.LinkTypes.Related');
    assert.equal(c.artifactRoot, path.join(root, 'pipeline_artifacts', 'sm1'));
    const b = loadEnvironmentBrowserConfig('devtest', browserEnvSources(root, {}), root);
    assert.equal(b.mcpVersion, '0.0.86');
    assert.equal(b.model, 'sonnet');
    assert.equal(b.headless, false);
    assert.equal(b.maxToolCalls, 40);
    assert.equal(resolveUiPort(root, {}), 5174);
  });

  it('equivalent legacy and canonical configurations give identical loader results', () => {
    const values: Record<string, string> = {
      MODEL: 'sonnet', TIMEOUT_MS: '60000', MAX_BUDGET_USD: '2', MAX_MCP_OUTPUT_TOKENS: '20000', ARTIFACT_ROOT: 'artifacts/custom', CLAUDE_PATH: 'C:\\tools\\claude.exe',
      AUTHORIZED_REVIEWERS: FAKE_REVIEWERS, MAX_DEPTH: '3', MAX_WORK_ITEMS: '50', MAX_SEARCH_CANDIDATES: '5', MAX_COMMENT_ITEMS: '4', MAX_CANDIDATE_SUITES: '1', MAX_EXISTING_CASES: '9',
      MAX_TEST_CASES: '12', MAX_REPAIR_ATTEMPTS: '2', GENERATE_MAX_BUDGET_USD: '3', REVIEW_MAX_BUDGET_USD: '1', MAX_OUTPUT_TOKENS: '8000', MAX_SOURCE_FIELD_CHARS: '5000', MAX_SOURCE_PACK_CHARS: '50000',
      ALLOW_TICKET_VALUES: 'true', LARGE_CONTEXT: 'true', PUBLISH_MODEL: 'haiku', PUBLISH_MAX_BUDGET_USD: '1', PUBLISH_MAX_OPS_PER_SESSION: '5', PUBLISH_SAMPLE_CASES: '10', DEFAULT_LINK_TYPE: 'parent',
      EXECUTION_ENV: 'devtest', BROWSER_CHANNEL: 'msedge', BROWSER_HEADLESS: 'true', BROWSER_TIMEOUT_MS: '30000', BROWSER_AUTH_WAIT_MS: '60000', BROWSER_PREFILL_SSO_EMAIL: 'false',
      BROWSER_MODEL: 'haiku', BROWSER_MAX_BUDGET_USD: '1', BROWSER_SESSION_TIMEOUT_MS: '120000', BROWSER_MAX_TOOL_CALLS: '20', BROWSER_PROFILE_DIR: path.join(os.tmpdir(), 'gk-profile-x'),
      PLAYWRIGHT_MCP_VERSION: '0.0.90', UI_PORT: '5199', UI: 'v2', PLANNER_AGENT: 'on', GENERATOR_AGENT: 'on', HEALER_AGENT: 'on', PLAYWRIGHT_VISION: 'on',
    };
    assert.equal(Object.keys(values).length, CONFIGURATION_ALIASES.length, 'every setting is exercised');
    const lines = (prefix: string) => Object.entries(values).map(([k, v]) => `${prefix}${k}=${v}`);
    const legacyRoot = repo([...lines('SM1_'), ...URLS]);
    const canonicalRoot = repo([...lines('GATEKEEPER_'), ...URLS]);
    const bothRoot = repo([...lines('SM1_'), ...lines('GATEKEEPER_'), ...URLS]);
    const norm = (root: string, o: unknown) => JSON.parse(JSON.stringify(o).split(JSON.stringify(root).slice(1, -1)).join('<repo>')) as unknown;
    const cfg = (root: string) => norm(root, loadConfig(sm1EnvSources(root, {}), root));
    const bcfg = (root: string) => norm(root, loadBrowserCheckConfig(browserEnvSources(root, {}), root));
    assert.deepEqual(cfg(canonicalRoot), cfg(legacyRoot));
    assert.deepEqual(cfg(bothRoot), cfg(legacyRoot));
    assert.deepEqual(bcfg(canonicalRoot), bcfg(legacyRoot));
    assert.deepEqual(bcfg(bothRoot), bcfg(legacyRoot));
    assert.equal(resolveUiPort(canonicalRoot, {}), resolveUiPort(legacyRoot, {}));
    assert.equal(resolveUiVariant(canonicalRoot, {}), 'v2');
    assert.equal(resolveUiVariant(legacyRoot, {}), 'v2');
    assert.equal(resolvePlannerAgent(canonicalRoot, {}), true);
    assert.equal(resolvePlannerAgent(legacyRoot, {}), true);
    const c = loadConfig(sm1EnvSources(canonicalRoot, {}), canonicalRoot);
    assert.deepEqual(c.publish.authorizedReviewers, ['alice.reviewer', 'bob.reviewer']);
    assert.equal(c.generation.allowTicketValues, true);
  });
});

describe('security-sensitive settings', () => {
  const conflict = (dotenv: string[], env: NodeJS.ProcessEnv, run: (root: string, env: NodeJS.ProcessEnv) => unknown, hidden: string[]) => {
    const root = repo([...dotenv, ...URLS]);
    assert.throws(() => run(root, env), (e: Error) => {
      assert.match(e.message, /Configuration conflict/);
      for (const h of hidden) assert.ok(!e.message.includes(h), `value ${h} not in the message`);
      return true;
    });
  };
  const fw = (root: string, env: NodeJS.ProcessEnv) => loadConfig(sm1EnvSources(root, env), root);
  const br = (root: string, env: NodeJS.ProcessEnv) => loadEnvironmentBrowserConfig('devtest', browserEnvSources(root, env), root);

  it('conflicting reviewers are rejected, never merged', () => {
    conflict(['SM1_AUTHORIZED_REVIEWERS=alice.reviewer'], { GATEKEEPER_AUTHORIZED_REVIEWERS: FAKE_REVIEWERS }, fw, ['alice.reviewer', 'bob.reviewer']);
    conflict(['SM1_AUTHORIZED_REVIEWERS='], { GATEKEEPER_AUTHORIZED_REVIEWERS: 'alice.reviewer' }, fw, ['alice.reviewer']);
  });

  it('conflicting ticket-value permission, artifact root and link type are rejected', () => {
    conflict(['SM1_ALLOW_TICKET_VALUES=false'], { GATEKEEPER_ALLOW_TICKET_VALUES: 'true' }, fw, []);
    conflict(['SM1_ARTIFACT_ROOT=artifacts/sm1'], { GATEKEEPER_ARTIFACT_ROOT: 'artifacts/other' }, fw, ['artifacts/other']);
    conflict(['GATEKEEPER_DEFAULT_LINK_TYPE=none'], { SM1_DEFAULT_LINK_TYPE: 'related' }, fw, []);
    conflict(['GATEKEEPER_PUBLISH_MAX_OPS_PER_SESSION=5'], { SM1_PUBLISH_MAX_OPS_PER_SESSION: '25' }, fw, []);
  });

  it('conflicting browser profile, environment, tool limit and Claude path are rejected before any browser starts', () => {
    const p1 = path.join(os.tmpdir(), 'gk-profile-a');
    const p2 = path.join(os.tmpdir(), 'gk-profile-b');
    conflict([`SM1_BROWSER_PROFILE_DIR=${p1}`], { GATEKEEPER_BROWSER_PROFILE_DIR: p2 }, br, [p1, p2]);
    conflict(['SM1_EXECUTION_ENV=devtest'], { GATEKEEPER_EXECUTION_ENV: 'qastage' }, (root, env) => loadBrowserCheckConfig(browserEnvSources(root, env), root), []);
    conflict(['SM1_BROWSER_MAX_TOOL_CALLS=40'], { GATEKEEPER_BROWSER_MAX_TOOL_CALLS: '150' }, br, []);
    conflict(['SM1_CLAUDE_PATH=C:\\a\\claude.exe'], { GATEKEEPER_CLAUDE_PATH: 'C:\\b\\claude.exe' }, br, ['C:\\a', 'C:\\b']);
    conflict(['SM1_CLAUDE_PATH=C:\\a\\claude.exe'], { GATEKEEPER_CLAUDE_PATH: 'C:\\b\\claude.exe' }, fw, ['C:\\a', 'C:\\b']);
    assert.throws(() => browserEnvSources(repo(['SM1_BROWSER_HEADLESS=true']), { GATEKEEPER_BROWSER_HEADLESS: 'false' }), BrowserConfigError);
  });

  it('a conflict in one loader does not leak into unrelated loaders (ADO configuration unchanged)', () => {
    const root = repo([`ADO_PAT=${FAKE_PAT}`, 'ADO_ALLOW_WRITES=false', 'SM1_MODEL=opus', 'GATEKEEPER_MODEL=haiku', 'GATEKEEPER_BROWSER_HEADLESS=true', 'SM1_BROWSER_HEADLESS=false', ...URLS]);
    const tm = loadTestManagementConfig(readEnvSources(root, {}));
    assert.equal(tm.organization, 'ExampleOrg');
    assert.equal(tm.pat, FAKE_PAT);
    assert.equal(tm.allowWrites, false);
    assert.equal(resolveUiPort(root, {}), 5174);
    assert.throws(() => sm1EnvSources(root, {}), ConfigurationConflictError);
    assert.throws(() => browserEnvSources(root, {}), BrowserConfigError);
    const tm2 = loadTestManagementConfig(readEnvSources(repo(['GATEKEEPER_ALLOW_WRITES=true', 'GATEKEEPER_PAT=x']), {}));
    assert.equal(tm2.allowWrites, false, 'there is no GATEKEEPER_ALLOW_WRITES alias');
    assert.equal(tm2.pat, null, 'there is no GATEKEEPER_PAT alias');
  });

  it('equal values never change the effective authorization scope', () => {
    const one = repo([`SM1_AUTHORIZED_REVIEWERS=${FAKE_REVIEWERS}`, 'SM1_ALLOW_TICKET_VALUES=false']);
    const two = repo([`SM1_AUTHORIZED_REVIEWERS=${FAKE_REVIEWERS}`, `GATEKEEPER_AUTHORIZED_REVIEWERS=${FAKE_REVIEWERS}`, 'SM1_ALLOW_TICKET_VALUES=false', 'GATEKEEPER_ALLOW_TICKET_VALUES=false']);
    assert.deepEqual(loadConfig(sm1EnvSources(two, {}), two).publish, loadConfig(sm1EnvSources(one, {}), one).publish);
    assert.equal(loadConfig(sm1EnvSources(two, {}), two).generation.allowTicketValues, false);
  });

  it('guard handoff variables from the environment never reach a Claude session; only the trusted parent sets them', () => {
    const inherited = { PATH: 'x', SM1_GUARD_AUTH_FILE: 'C:\\attacker\\auth.json', SM1_GUARD_AUTH_SHA256: 'f'.repeat(64), SM1_BROWSER_GUARD_POLICY: 'C:\\attacker\\policy.json', SM1_BROWSER_GUARD_SHA256: 'e'.repeat(64), ADO_PAT: FAKE_PAT, GATEKEEPER_MODEL: 'sonnet' };
    for (const profile of ['ado-read', 'none'] as const) {
      const env = buildClaudeEnv({ baseEnv: inherited, maxMcpOutputTokens: 1000, toolProfile: profile });
      for (const k of INTERNAL_HANDOFF_VARIABLES) assert.equal(env[k], undefined, `${profile}: ${k}`);
      assert.equal(env.ADO_PAT, undefined);
      assert.equal(env.GATEKEEPER_MODEL, undefined, 'since R.3 settings are not inherited at all (deny-by-default child environment)');
      assert.equal(env.PATH, 'x');
    }
    const pub = buildClaudeEnv({ baseEnv: inherited, maxMcpOutputTokens: 1000, toolProfile: 'ado-publish', publish: { env: { SM1_GUARD_AUTH_FILE: 'C:\\trusted\\auth.json', SM1_GUARD_AUTH_SHA256: 'a'.repeat(64) } } as never });
    assert.equal(pub.SM1_GUARD_AUTH_FILE, 'C:\\trusted\\auth.json');
    assert.equal(pub.SM1_GUARD_AUTH_SHA256, 'a'.repeat(64));
    assert.equal(pub.SM1_BROWSER_GUARD_POLICY, undefined, 'the other guard handoff is not inherited either');
    const brw = buildClaudeEnv({ baseEnv: inherited, maxMcpOutputTokens: 1000, toolProfile: 'browser', browser: { env: { SM1_BROWSER_GUARD_POLICY: 'C:\\trusted\\policy.json', SM1_BROWSER_GUARD_SHA256: 'b'.repeat(64) } } as never });
    assert.equal(brw.SM1_BROWSER_GUARD_POLICY, 'C:\\trusted\\policy.json');
    assert.equal(brw.SM1_GUARD_AUTH_FILE, undefined);
  });

  it('.env never supplies guard handoff variables to anything', () => {
    const root = repo(['SM1_GUARD_AUTH_FILE=C:\\attacker\\auth.json', 'SM1_BROWSER_GUARD_POLICY=C:\\attacker\\p.json']);
    const before = { a: process.env.SM1_GUARD_AUTH_FILE, b: process.env.SM1_BROWSER_GUARD_POLICY };
    sm1EnvSources(root, {});
    browserEnvSources(root, {});
    assert.deepEqual({ a: process.env.SM1_GUARD_AUTH_FILE, b: process.env.SM1_BROWSER_GUARD_POLICY }, before);
    assert.equal(browserEnvSources(root, {}).SM1_BROWSER_GUARD_POLICY, undefined);
  });

  it('PAT, tokens and SSO values stay out of browser-session environments', () => {
    const base = browserClaudeBaseEnv({ PATH: 'x', ADO_PAT: FAKE_PAT, SSO_EMAIL: FAKE_EMAIL, DEVTEST_ORION: 'https://x', GATEKEEPER_BROWSER_MODEL: 'haiku' });
    assert.deepEqual(Object.keys(base).sort(), ['GATEKEEPER_BROWSER_MODEL', 'PATH']);
    const env = buildClaudeEnv({ baseEnv: { ...base, GITHUB_TOKEN_PAT: 'x' }, maxMcpOutputTokens: 1000, toolProfile: 'browser' });
    assert.equal(env.GITHUB_TOKEN_PAT, undefined);
  });
});

describe('loader views and labels', () => {
  it('applyResolution writes legacy names into a fresh view and records display names', () => {
    const view: Record<string, string | undefined> = { SM1_MODEL: 'stale' };
    applyResolution(view, resolveSettings(src({}, { GATEKEEPER_MODEL: 'sonnet' }), aliasesIn('framework')));
    assert.equal(view.SM1_MODEL, 'sonnet');
    assert.equal(settingLabel(view, 'SM1_MODEL'), 'GATEKEEPER_MODEL');
    assert.equal(settingLabel({}, 'SM1_MODEL'), 'SM1_MODEL', 'unresolved views keep the legacy name');
  });

  it('the safe summary carries names and statuses but no values', () => {
    const s = configurationSummary(src({ SM1_AUTHORIZED_REVIEWERS: FAKE_REVIEWERS, GATEKEEPER_UNKNOWN_THING: 'x' }, { GATEKEEPER_UI_PORT: '5180', SM1_UI_PORT: '5181', GATEKEEPER_BROWSER_PROFILE_DIR: 'D:\\secret-profile' }));
    const text = JSON.stringify(s);
    for (const v of ['alice', 'bob', '5180', '5181', 'secret-profile']) assert.ok(!text.includes(v), v);
    assert.deepEqual(s.conflicts, ['GATEKEEPER_UI_PORT']);
    assert.deepEqual(s.unrecognized, ['GATEKEEPER_UNKNOWN_THING']);
    assert.equal(s.settings.find((x) => x.name === 'GATEKEEPER_AUTHORIZED_REVIEWERS')!.status, 'legacy');
  });
});

describe('Gatekeeper and legacy commands use the same resolution', () => {
  const gk = async (root: string, argv: string[], env: NodeJS.ProcessEnv = {}) => { const c = io(); const code = await runGatekeeper(argv, { repoRoot: root, cwd: root, env, io: c.io }); return { code, ...c.o }; };

  it('canonical-only and legacy-only configurations work through gatekeeper results and execute --list', async () => {
    for (const [lines, dir] of [[['GATEKEEPER_ARTIFACT_ROOT=artifacts/custom'], 'artifacts[\\\\/]custom'], [['SM1_ARTIFACT_ROOT=artifacts/custom'], 'artifacts[\\\\/]custom'], [[], 'pipeline_artifacts[\\\\/]sm1']] as const) {
      const root = repo([...lines]);
      const r = await gk(root, ['results', '1001']);
      assert.equal(r.code, 0, r.err);
      assert.match(r.out, new RegExp(`No generation runs exist for story 1001 under ${dir}\\.`), 'the configured artifact root is the one read');
      const x = await gk(root, ['execute', '1001', '--list']);
      assert.notEqual(x.code, 64, x.err);
      assert.doesNotMatch(x.err, /conflict/i);
    }
  });

  it('a conflict stops each command with its established configuration error code, before anything starts', async () => {
    const root = repo(['SM1_MODEL=opus', 'GATEKEEPER_MODEL=haiku', 'SM1_BROWSER_HEADLESS=false', 'GATEKEEPER_BROWSER_HEADLESS=true', 'SM1_UI_PORT=5174', 'GATEKEEPER_UI_PORT=5299', ...URLS]);
    const expect = async (argv: string[], code: number, pattern: RegExp) => {
      // browser-check reports through console.error (unchanged legacy behavior); capture it here.
      const original = console.error;
      let consoleErr = '';
      console.error = (...a: unknown[]) => { consoleErr += `${a.join(' ')}\n`; };
      let r: Awaited<ReturnType<typeof gk>>;
      try { r = await gk(root, argv); } finally { console.error = original; }
      r.err += consoleErr;
      assert.equal(r.code, code, `${argv.join(' ')}: ${r.err}`);
      assert.match(r.err, pattern, argv.join(' '));
      assert.doesNotMatch(r.err + r.out, /haiku|5299/, 'values are never printed');
    };
    await expect(['analyze', '1001'], 64, /GATEKEEPER_MODEL \(repository \.env\) and SM1_MODEL/);
    await expect(['generate', '1001'], 64, /Configuration conflict/);
    await expect(['run', '1001'], 64, /Configuration conflict/);
    await expect(['results', '1001'], 1, /Configuration conflict/);
    await expect(['execute', '1001', '--list'], 1, /Configuration conflict/);
    await expect(['browser-check'], 3, /GATEKEEPER_BROWSER_HEADLESS \(repository \.env\) and SM1_BROWSER_HEADLESS/);
    await expect(['workspace'], 1, /Gatekeeper Workspace failed to start: Configuration conflict: GATEKEEPER_UI_PORT/);
    const review = await gk(root, ['review', 'list-runs', '1001']);
    assert.equal(review.code, 1);
    assert.match(review.err, /Configuration conflict/);
    const publish = await gk(root, ['publish', '1001']);
    assert.equal(publish.code, 1);
    assert.match(publish.err, /Configuration conflict/);
  });

  it('the legacy Workspace entry point refuses a conflicting port before building or listening', async () => {
    const root = repo(['SM1_UI_PORT=5174', 'GATEKEEPER_UI_PORT=5298']);
    await assert.rejects(startWorkspace({ repoRoot: root }), ConfigurationConflictError);
  });

  it('an invalid GATEKEEPER_UI stops startup before building or listening', async () => {
    await assert.rejects(startWorkspace({ repoRoot: repo(['GATEKEEPER_UI=v3']) }), /GATEKEEPER_UI must be v1 or v2/);
  });
});

describe('historical compatibility', () => {
  it('equivalent artifact roots and browser profiles resolve to exactly the same paths, with unchanged defaults', () => {
    const root = repo([...URLS]);
    const lad = path.resolve('C:\\Users\\someone\\AppData\\Local');
    const custom = path.join(os.tmpdir(), 'gk-custom-profile');
    for (const env of ['devtest', 'qastage']) {
      assert.equal(resolveProfileDir(env, browserEnvSources(root, {}), lad), path.join(lad, 'sm1-aification', 'playwright-profiles', `${env}-msedge`));
      assert.equal(resolveProfileDir(env, browserEnvSources(root, { GATEKEEPER_BROWSER_PROFILE_DIR: custom }), lad), resolveProfileDir(env, browserEnvSources(root, { SM1_BROWSER_PROFILE_DIR: custom }), lad));
    }
    assert.equal(loadConfig(sm1EnvSources(root, { GATEKEEPER_ARTIFACT_ROOT: 'pipeline_artifacts/sm1' }), root).artifactRoot, loadConfig(sm1EnvSources(root, {}), root).artifactRoot);
    assert.equal(loadConfig(sm1EnvSources(root, {}), root).artifactRoot, path.join(root, 'pipeline_artifacts', 'sm1'));
  });

  it('persisted identifiers are unchanged', () => {
    assert.equal(publicationMarker(189489, '0123456789abcdef0123'), 'sm1-189489-0123456789ab');
    assert.match(EXECUTION_ENGINE, /^Milestone 4B\.2 execution engine \(npm run sm1:execute/);
  });

  it('.env.example documents canonical names only, without guard variables, secrets or e-mail addresses', () => {
    const text = readFileSync(path.join(REPO, '.env.example'), 'utf8');
    const active = text.split(/\r?\n/).filter((l) => /^[A-Z][A-Z0-9_]*\s*=/.test(l)).map((l) => l.split('=')[0].trim());
    assert.ok(!active.some((n) => n.startsWith('SM1_')), `no active SM1_* entries: ${active.filter((n) => n.startsWith('SM1_')).join(', ')}`);
    for (const n of active.filter((x) => x.startsWith('GATEKEEPER_'))) assert.ok(CONFIGURATION_ALIASES.some((s) => s.canonical === n), `${n} is registered`);
    for (const internal of INTERNAL_HANDOFF_VARIABLES) assert.ok(!text.includes(internal), internal);
    assert.match(text, /^ADO_PAT=$/m);
    assert.match(text, /^SSO_EMAIL=$/m);
    assert.doesNotMatch(text, /@(?!example\.com)[a-z0-9-]+\.[a-z]/i, 'no real e-mail addresses');
  });
});

describe('GATEKEEPER_GENERATOR_AGENT (standalone Generator agent switch)', () => {
  it('is off by default, on only for on, accepts the legacy name and stops startup for anything else', () => {
    const root = repo([]);
    assert.equal(resolveGeneratorAgent(root, {}), false);
    assert.equal(resolveGeneratorAgent(root, { GATEKEEPER_GENERATOR_AGENT: '' }), false);
    assert.equal(resolveGeneratorAgent(root, { GATEKEEPER_GENERATOR_AGENT: 'off' }), false);
    assert.equal(resolveGeneratorAgent(root, { GATEKEEPER_GENERATOR_AGENT: 'on' }), true);
    assert.equal(resolveGeneratorAgent(root, { SM1_GENERATOR_AGENT: 'on' }), true, 'the legacy name works');
    assert.throws(() => resolveGeneratorAgent(root, { GATEKEEPER_GENERATOR_AGENT: 'yes' }), /must be on or off/);
    assert.throws(() => resolveGeneratorAgent(root, { GATEKEEPER_GENERATOR_AGENT: 'on', SM1_GENERATOR_AGENT: 'off' }), /conflict|differ/i);
  });
});

describe('GATEKEEPER_HEALER_AGENT (standalone Healer agent switch)', () => {
  it('is off by default, on only for on, accepts the legacy name and stops startup for anything else', () => {
    const root = repo([]);
    assert.equal(resolveHealerAgent(root, {}), false);
    assert.equal(resolveHealerAgent(root, { GATEKEEPER_HEALER_AGENT: 'off' }), false);
    assert.equal(resolveHealerAgent(root, { GATEKEEPER_HEALER_AGENT: 'on' }), true);
    assert.equal(resolveHealerAgent(root, { SM1_HEALER_AGENT: 'on' }), true, 'the legacy name works');
    assert.throws(() => resolveHealerAgent(root, { GATEKEEPER_HEALER_AGENT: 'yes' }), /must be on or off/);
    assert.throws(() => resolveHealerAgent(root, { GATEKEEPER_HEALER_AGENT: 'on', SM1_HEALER_AGENT: 'off' }), /conflict|differ/i);
  });
});

describe('GATEKEEPER_PLAYWRIGHT_VISION (coordinate tools of the Planner and Generator agents)', () => {
  it('is off by default, on only for on, accepts the legacy name and stops startup for anything else', () => {
    const root = repo([]);
    assert.equal(resolvePlaywrightVision(root, {}), false);
    assert.equal(resolvePlaywrightVision(root, { GATEKEEPER_PLAYWRIGHT_VISION: 'off' }), false);
    assert.equal(resolvePlaywrightVision(root, { GATEKEEPER_PLAYWRIGHT_VISION: 'on' }), true);
    assert.equal(resolvePlaywrightVision(root, { SM1_PLAYWRIGHT_VISION: 'on' }), true, 'the legacy name works');
    assert.throws(() => resolvePlaywrightVision(root, { GATEKEEPER_PLAYWRIGHT_VISION: 'yes' }), /must be on or off/);
    assert.throws(() => resolvePlaywrightVision(root, { GATEKEEPER_PLAYWRIGHT_VISION: 'on', SM1_PLAYWRIGHT_VISION: 'off' }), /conflict|differ/i);
  });
});

describe('GATEKEEPER_PLANNER_AGENT (standalone Planner agent switch)', () => {
  it('is off by default, for an empty value and for off; on enables it; the process environment wins over .env', () => {
    const root = repo([]);
    assert.equal(resolvePlannerAgent(root, {}), false);
    assert.equal(resolvePlannerAgent(root, { GATEKEEPER_PLANNER_AGENT: '' }), false);
    assert.equal(resolvePlannerAgent(root, { GATEKEEPER_PLANNER_AGENT: 'off' }), false);
    assert.equal(resolvePlannerAgent(root, { GATEKEEPER_PLANNER_AGENT: 'on' }), true);
    assert.equal(resolvePlannerAgent(root, { SM1_PLANNER_AGENT: 'on' }), true, 'the legacy name works');
    assert.equal(resolvePlannerAgent(repo(['GATEKEEPER_PLANNER_AGENT=on']), {}), true);
    assert.equal(resolvePlannerAgent(repo(['GATEKEEPER_PLANNER_AGENT=on']), { GATEKEEPER_PLANNER_AGENT: 'off' }), false);
  });

  it('refuses any other value and conflicting names, naming the variable but not guessing', () => {
    const root = repo([]);
    for (const bad of ['true', '1', 'ON', 'agent', 'on ', '../x']) assert.throws(() => resolvePlannerAgent(root, { GATEKEEPER_PLANNER_AGENT: bad }), /GATEKEEPER_PLANNER_AGENT must be on or off/, bad);
    assert.throws(() => resolvePlannerAgent(root, { GATEKEEPER_PLANNER_AGENT: 'on', SM1_PLANNER_AGENT: 'off' }), ConfigurationConflictError);
  });

  it('is registered as a security setting with a safe default', () => {
    const s = CONFIGURATION_ALIASES.find((x) => x.canonical === 'GATEKEEPER_PLANNER_AGENT')!;
    assert.deepEqual([s.legacy, s.default, s.securityRelevant], [['SM1_PLANNER_AGENT'], 'off', true]);
  });

  it('an invalid value stops startup before building or listening', async () => {
    await assert.rejects(startWorkspace({ repoRoot: repo(['GATEKEEPER_PLANNER_AGENT=maybe']) }), /GATEKEEPER_PLANNER_AGENT must be on or off/);
  });
});
