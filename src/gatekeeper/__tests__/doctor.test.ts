// Milestone R.1: gatekeeper doctor. Fully synthetic: a temporary repository, injected probes for the
// Claude CLI, Edge and process liveness. No browser, no Claude session, no Azure DevOps, no network.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { collectChecks, parseAuthStatus, probeEnv, runDoctor, type Check, type DoctorDeps, type ProcessProbe } from '../doctor';
import { DEFAULT_PROJECT } from '../identity';

const SECRET_PAT = 'synthetic-pat-value-0123456789abcdefghijklmnopqrstuvwxyz';
const SECRET_EMAIL = 'synthetic.user@example.invalid';
const AUTH_EMAIL = 'claude.account@example.invalid';

interface Fixture { repo: string; localAppData: string }

function fixture(opts: { env?: string | null; deps?: string[]; version?: string } = {}): Fixture {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'gk-doctor-'));
  writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'gatekeeper', version: opts.version ?? '0.1.0' }));
  for (const d of opts.deps ?? ['tsx', 'dotenv', 'express', 'zod', 'fast-xml-parser', 'typescript', 'vite', 'react', 'react-dom', '@playwright/test', '@cucumber/cucumber']) {
    mkdirSync(path.join(repo, 'node_modules', ...d.split('/')), { recursive: true });
    writeFileSync(path.join(repo, 'node_modules', ...d.split('/'), 'package.json'), JSON.stringify({ name: d, version: '1.2.3' }));
  }
  const env = opts.env === undefined ? [
    'ADO_ORG=ExampleOrg', 'ADO_PROJECT=ExampleProject', 'ADO_PLAN_ID=50', 'ADO_PLAN_NAME=Example Test Plan', `ADO_PAT=${SECRET_PAT}`,
    'DEVTEST_ORION=https://wrong.example.invalid/orion', `SSO_EMAIL=${SECRET_EMAIL}`,
  ].join('\n') : opts.env;
  if (env !== null) writeFileSync(path.join(repo, '.env'), env);
  return { repo, localAppData: mkdtempSync(path.join(os.tmpdir(), 'gk-lad-')) };
}

interface ProbeCall { command: string; args: readonly string[]; env: NodeJS.ProcessEnv; cwd: string }

function probes(behaviour: { version?: string; authHelp?: string; authJson?: string; spawnError?: boolean } = {}) {
  const calls: ProbeCall[] = [];
  const runProbe = async (command: string, args: readonly string[], env: NodeJS.ProcessEnv, cwd: string): Promise<ProcessProbe> => {
    calls.push({ command, args, env, cwd });
    if (behaviour.spawnError) return { exitCode: null, stdout: '', stderr: '', timedOut: false, spawnError: 'ENOENT' };
    if (args[0] === '--version') return { exitCode: 0, stdout: `${behaviour.version ?? '2.1.335'} (Claude Code)\n`, stderr: '', timedOut: false, spawnError: null };
    if (args.join(' ') === 'auth status --help') return { exitCode: 0, stdout: behaviour.authHelp ?? 'Usage: claude auth status [options]\n  --json  Output as JSON (default)\n', stderr: '', timedOut: false, spawnError: null };
    if (args.join(' ') === 'auth status --json') return { exitCode: 0, stdout: behaviour.authJson ?? JSON.stringify({ loggedIn: true, email: AUTH_EMAIL, orgId: 'org-123', authMethod: 'claude.ai' }), stderr: '', timedOut: false, spawnError: null };
    throw new Error(`unexpected probe ${args.join(' ')}`);
  };
  return { calls, runProbe };
}

async function doctor(f: Fixture, extra: Partial<DoctorDeps> = {}, env: NodeJS.ProcessEnv = { PATH: '' }) {
  let out = '';
  const p = probes();
  const deps: DoctorDeps = {
    repoRoot: f.repo, project: DEFAULT_PROJECT, env, io: { out: (t) => { out += t; }, err: (t) => { out += t; } },
    nodeVersion: 'v24.19.0', edgeVersion: () => '140.0.1.2', resolveClaude: () => 'C:\\fake\\claude.exe', runProbe: p.runProbe, localAppData: f.localAppData, isAlive: () => false,
    ...extra,
  };
  const code = await runDoctor(deps);
  return { code, out, calls: p.calls, checks: await collectChecks({ ...deps, io: { out: () => {}, err: () => {} } }) };
}

const find = (checks: Check[], name: string): Check => { const c = checks.find((x) => x.name === name); assert.ok(c, `check ${name}`); return c; };

function snapshot(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => { for (const e of readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else out.push(`${path.relative(dir, p)}|${statSync(p).size}|${statSync(p).mtimeMs}`); } };
  walk(dir);
  return out.sort();
}

describe('gatekeeper doctor', () => {
  it('reports a configured environment and exits 0 when nothing is an ERROR', async () => {
    const f = fixture({ env: ['ADO_ORG=O', 'ADO_PROJECT=P', 'ADO_PLAN_ID=5', 'ADO_PLAN_NAME=N'].join('\n') });
    mkdirSync(path.join(f.repo, 'pipeline_artifacts', 'sm1'), { recursive: true });
    const r = await doctor(f);
    assert.equal(r.code, 0, r.out);
    assert.equal(find(r.checks, 'Gatekeeper version').detail, '0.1.0');
    assert.match(find(r.checks, 'Selected project').detail, /^sm1 \(SM1; applications Orion, Compass\)$/);
    assert.equal(find(r.checks, 'Repository root').detail, f.repo);
    assert.equal(find(r.checks, 'Node.js').status, 'OK');
    assert.equal(find(r.checks, 'TypeScript runtime (tsx)').status, 'OK');
    assert.equal(find(r.checks, 'Claude CLI version').detail, '2.1.335');
    assert.equal(find(r.checks, 'Claude authentication').status, 'OK');
    assert.equal(find(r.checks, 'Microsoft Edge').detail, '140.0.1.2');
    assert.match(find(r.checks, 'Playwright MCP version').detail, /@playwright\/mcp@0\.0\.86 \(default\)/);
    assert.match(find(r.checks, 'Port').detail, /^5174 \(default\)/);
    assert.equal(find(r.checks, 'Artifact root').status, 'OK');
    assert.equal(find(r.checks, 'Connectivity').status, 'NOT CHECKED');
    assert.equal(find(r.checks, 'Personal access token').status, 'WARNING');
    assert.match(r.out, /Summary: 0 error\(s\)/);
  });

  it('never prints the PAT, the SSO e-mail or Claude account details', async () => {
    const f = fixture();
    const r = await doctor(f);
    assert.ok(!r.out.includes(SECRET_PAT), 'PAT not printed');
    assert.ok(!r.out.includes(SECRET_EMAIL), 'SSO e-mail not printed');
    assert.ok(!r.out.includes(AUTH_EMAIL) && !r.out.includes('org-123'), 'Claude account details not printed');
    assert.equal(find(r.checks, 'Personal access token').detail, 'configured (value not shown)');
    assert.equal(find(r.checks, 'SSO e-mail').detail, 'configured (value not shown)');
    assert.match(find(r.checks, 'Claude authentication').detail, /signed in \(account details not shown\)/);
    let json = '';
    await runDoctor({ repoRoot: f.repo, project: DEFAULT_PROJECT, env: {}, io: { out: (t) => { json += t; }, err: () => {} }, json: true, edgeVersion: () => null, resolveClaude: () => 'x', runProbe: probes().runProbe, localAppData: f.localAppData });
    assert.ok(!json.includes(SECRET_PAT) && !json.includes(SECRET_EMAIL) && !json.includes(AUTH_EMAIL));
    assert.equal(JSON.parse(json).project, 'sm1');
  });

  it('strips credentials from the Claude probe environment and only runs version and auth-status probes', async () => {
    const f = fixture();
    const r = await doctor(f, {}, { PATH: 'C:\\bin', ADO_PAT: SECRET_PAT, AZURE_DEVOPS_EXT_PAT: 'x', ANTHROPIC_API_KEY: 'k', SSO_EMAIL: SECRET_EMAIL, DEVTEST_ORION: 'https://x', GITHUB_TOKEN: 't', MY_PASSWORD: 'p' });
    assert.deepEqual(r.calls.slice(0, 3).map((c) => c.args.join(' ')), ['--version', 'auth status --help', 'auth status --json']);
    for (const c of r.calls) {
      for (const k of ['ADO_PAT', 'AZURE_DEVOPS_EXT_PAT', 'ANTHROPIC_API_KEY', 'SSO_EMAIL', 'DEVTEST_ORION', 'GITHUB_TOKEN', 'MY_PASSWORD']) assert.equal(c.env[k], undefined, k);
      assert.equal(c.env.PATH, 'C:\\bin');
    }
    assert.deepEqual(Object.keys(probeEnv({ ADO_PAT: 'x', PATH: 'p' })), ['PATH']);
  });

  it('reports a missing Claude CLI as ERROR and authentication as NOT CHECKED', async () => {
    const f = fixture();
    const r = await doctor(f, { resolveClaude: () => { throw new Error('Claude CLI executable not found on PATH.'); } });
    assert.equal(r.code, 1);
    assert.equal(find(r.checks, 'Claude CLI executable').status, 'ERROR');
    assert.equal(find(r.checks, 'Claude authentication').status, 'NOT CHECKED');
    assert.equal(r.calls.length, 0, 'nothing was started');
  });

  it('reports an unstartable Claude CLI as ERROR', async () => {
    const f = fixture();
    const p = probes({ spawnError: true });
    const r = await doctor(f, { runProbe: p.runProbe });
    assert.equal(find(r.checks, 'Claude CLI version').status, 'ERROR');
    assert.equal(find(r.checks, 'Claude authentication').status, 'NOT CHECKED');
  });

  it('treats an unsupported or unparseable auth-status command as NOT CHECKED, and signed-out as WARNING', async () => {
    const f = fixture();
    const unsupported = await doctor(f, { runProbe: probes({ authHelp: 'Usage: claude auth [command]\n' }).runProbe });
    assert.equal(find(unsupported.checks, 'Claude authentication').status, 'NOT CHECKED');
    const garbage = await doctor(f, { runProbe: probes({ authJson: 'Logged in as someone' }).runProbe });
    assert.equal(find(garbage.checks, 'Claude authentication').status, 'NOT CHECKED');
    assert.ok(!garbage.out.includes('Logged in as someone'), 'raw output is never printed');
    const out = await doctor(f, { runProbe: probes({ authJson: JSON.stringify({ loggedIn: false }) }).runProbe });
    assert.equal(find(out.checks, 'Claude authentication').status, 'WARNING');
    assert.equal(parseAuthStatus('{"loggedIn":"yes"}'), null);
  });

  it('reports a missing Microsoft Edge as ERROR', async () => {
    const r = await doctor(fixture(), { edgeVersion: () => null });
    assert.equal(r.code, 1);
    assert.match(find(r.checks, 'Microsoft Edge').detail, /mandatory/);
  });

  it('reports missing configuration, runtime and dependencies', async () => {
    const f = fixture({ env: null, deps: ['dotenv'] });
    const r = await doctor(f, { nodeVersion: 'v18.20.0' });
    assert.equal(r.code, 1);
    assert.equal(find(r.checks, '.env file').status, 'WARNING');
    assert.match(find(r.checks, 'Required keys').detail, /missing: ADO_ORG, ADO_PROJECT$/);
    assert.equal(find(r.checks, 'Framework settings').status, 'ERROR');
    assert.equal(find(r.checks, 'Node.js').status, 'ERROR');
    assert.equal(find(r.checks, 'TypeScript runtime (tsx)').status, 'ERROR');
    assert.match(find(r.checks, 'Runtime dependencies').detail, /missing: express, zod, fast-xml-parser/);
    assert.equal(find(r.checks, 'Artifact root').status, 'NOT CHECKED');
  });

  it('reports invalid settings without values that could be secret', async () => {
    const f = fixture({ env: ['ADO_ORG=O', 'ADO_PROJECT=P', 'ADO_PLAN_ID=5', 'ADO_PLAN_NAME=N', 'SM1_UI_PORT=80', 'SM1_PLAYWRIGHT_MCP_VERSION=latest', 'SM1_BROWSER_CHANNEL=chrome'].join('\n') });
    const r = await doctor(f);
    assert.equal(find(r.checks, 'Port').status, 'ERROR');
    assert.equal(find(r.checks, 'Playwright MCP version').status, 'ERROR');
    assert.equal(find(r.checks, 'Browser channel').status, 'ERROR');
  });

  it('resolves the profile paths under the legacy root and reports locks without removing them', async () => {
    const f = fixture();
    const devtest = path.join(f.localAppData, 'sm1-aification', 'playwright-profiles', 'devtest-msedge');
    mkdirSync(devtest, { recursive: true });
    writeFileSync(`${devtest}.lock`, '424242');
    const stale = await doctor(f);
    assert.equal(find(stale.checks, 'Devtest profile').detail, `${devtest} (exists; contents not inspected)`);
    assert.match(find(stale.checks, 'Devtest profile lock').detail, /stale lock from process 424242.*doctor does not remove it/);
    assert.match(find(stale.checks, 'QAstage profile').detail, /qastage-msedge \(not created yet/);
    const held = await doctor(f, { isAlive: (pid) => pid === 424242 });
    assert.match(find(held.checks, 'Devtest profile lock').detail, /in use by running process 424242/);
    assert.equal(readFileSync(`${devtest}.lock`, 'utf8'), '424242', 'the lock is untouched');
  });

  it('reports the selected project from the validated registry, with names and hashes only (Milestone R.4)', async () => {
    const f = fixture({ env: ['ADO_ORG=O', 'ADO_PROJECT=P', 'ADO_PLAN_ID=5', 'ADO_PLAN_NAME=N', 'DEVTEST_ORION=https://devtest.example.com/orion/queue'].join('\n') });
    const proxy = 'http://user:proxy-secret-value@proxy.example:8080';
    const r = await doctor(f, {}, { PATH: '', HTTPS_PROXY: proxy });
    assert.match(find(r.checks, 'Project profile').detail, /projects\/sm1\/project\.json validated \(schema 1\.0, sha256 [0-9a-f]{12}\)$/);
    assert.equal(find(r.checks, 'Trusted policy').detail, 'sm1 version 1; data policy 2; publication identity sm1-legacy (historical SM1 namespace)');
    assert.equal(find(r.checks, 'Applications').detail, 'orion (Orion), compass (Compass)');
    assert.match(find(r.checks, 'Environments').detail, /devtest \(Devtest; synthetic data; live-validated\), qastage \(QAstage; synthetic data; not live-validated\); unsupported: production, prod/);
    const urls = find(r.checks, 'Application URL settings');
    assert.equal(urls.status, 'WARNING');
    assert.match(urls.detail, /1 of 4 set; not set: QASTAGE_ORION, DEVTEST_COMPASS, QASTAGE_COMPASS \(values not shown\)/);
    assert.match(find(r.checks, 'Artifact namespace').detail, /^pipeline_artifacts\/sm1 \(SM1 root/);
    assert.match(find(r.checks, 'Browser profile resolution').detail, /sm1-aification\/playwright-profiles\/<env>-msedge/);
    assert.equal(find(r.checks, 'Capabilities').detail, 'analyze, generate, review, publish, execution-plan, execute, browser-check');
    // SM1's registered knowledge, in profile order: analysis (analysis.md), then execution (playwright.md, the Milestone 4A reference, and
    // orion-discovery.md, the Orion discovery knowledge added in bc9fdcd). The hashes are those of the committed LF files (.gitattributes).
    assert.match(find(r.checks, 'Knowledge').detail, /^3 file\(s\): knowledge\/analysis\.md \(sha256 [0-9a-f]{12}\), knowledge\/playwright\.md \(sha256 a8955ea899ad\), knowledge\/orion-discovery\.md \(sha256 168b4c804ad6\); context only, never authorization$/);
    assert.match(find(r.checks, 'Network proxy').detail, /HTTPS_PROXY set in the process environment \(values not shown/);
    assert.ok(!r.out.includes('proxy-secret-value') && !r.out.includes('proxy.example'), 'a proxy value is never printed');
    assert.ok(!r.out.includes('/orion/queue'), 'the project section never prints URL values');
  });

  it('P.3: reports every registered product\'s onboarding state and Azure DevOps configuration source, derived from the real state', async () => {
    const r = await doctor(fixture());
    const onboarding = r.checks.filter((c) => c.area === 'Product onboarding');
    assert.deepEqual(onboarding.map((c) => [c.name, c.status]), [['SM1', 'OK'], ['Nova', 'WARNING'], ['Cozeva', 'WARNING'], ['UDP', 'WARNING']]);
    assert.equal(onboarding[0].detail, 'complete Azure DevOps: shared configuration (ADO_ORG, ADO_PROJECTS (or ADO_PROJECT)).');
    assert.match(onboarding[2].detail, /^No execution environment is set up yet, so execution is refused\. Application Cozeva has no product mapping yet[\s\S]*knowledge\/execution\.md still has onboarding placeholders\. Azure DevOps: shared configuration/);
    assert.equal(r.code, 0, 'onboarding gaps are warnings, never errors');
  });

  it('is read-only: the repository and the profile root are unchanged', async () => {
    const f = fixture();
    const devtest = path.join(f.localAppData, 'sm1-aification', 'playwright-profiles', 'devtest-msedge');
    mkdirSync(devtest, { recursive: true });
    writeFileSync(`${devtest}.lock`, '1');
    const before = [snapshot(f.repo), snapshot(f.localAppData)];
    const r = await doctor(f);
    assert.deepEqual([snapshot(f.repo), snapshot(f.localAppData)], before);
    assert.equal(find(r.checks, 'Artifact root').status, 'WARNING', 'a missing artifact root is reported, not created');
    assert.ok(!readdirSync(f.repo).includes('pipeline_artifacts'));
  });

  it('reports ADO configuration completeness but never contacts Azure DevOps', async () => {
    const f = fixture();
    const r = await doctor(f);
    assert.equal(find(r.checks, 'Configuration').status, 'OK');
    assert.equal(find(r.checks, 'Connectivity').detail, 'doctor never contacts Azure DevOps');
    assert.ok(r.calls.every((c) => c.command === 'C:\\fake\\claude.exe'), 'only the Claude CLI was probed');
  });
});

describe('gatekeeper doctor configuration resolution (Milestone R.2)', () => {
  const TARGET = ['ADO_ORG=O', 'ADO_PROJECT=P', 'ADO_PLAN_ID=5', 'ADO_PLAN_NAME=N'];
  const REVIEWERS = 'synthetic.reviewer.one,synthetic.reviewer.two';

  it('reports legacy, canonical, default and equal-duplicate settings by name and source only', async () => {
    const f = fixture({ env: [...TARGET, `SM1_AUTHORIZED_REVIEWERS=${REVIEWERS}`, 'SM1_UI_PORT=5174', 'GATEKEEPER_UI_PORT=5174', 'GATEKEEPER_BROWSER_CHANNEL=msedge'].join('\n') });
    const r = await doctor(f, {}, { PATH: '', GATEKEEPER_MODEL: 'sonnet' });
    assert.equal(r.code, 0, r.out);
    assert.equal(find(r.checks, 'GATEKEEPER_AUTHORIZED_REVIEWERS').detail, 'repository .env, supplied as SM1_AUTHORIZED_REVIEWERS; legacy alias accepted (value not shown)');
    assert.equal(find(r.checks, 'GATEKEEPER_MODEL').detail, 'process environment; configured (value not shown)');
    assert.equal(find(r.checks, 'GATEKEEPER_BROWSER_MODEL').detail, 'default (sonnet)');
    const port = find(r.checks, 'GATEKEEPER_UI_PORT');
    assert.equal(port.status, 'WARNING');
    assert.match(port.detail, /GATEKEEPER_UI_PORT \(repository \.env\) and SM1_UI_PORT \(repository \.env\) are both set to the same value/);
    assert.match(find(r.checks, 'GATEKEEPER_BROWSER_CHANNEL').detail, /redundant and can be removed/);
    assert.match(find(r.checks, 'Port').detail, /^5174 \(GATEKEEPER_UI_PORT\)/);
    for (const v of ['synthetic.reviewer', 'sonnet;']) assert.ok(!r.out.includes(v), v);
    assert.doesNotMatch(r.out, /synthetic\.reviewer/);
  });

  it('a conflict is an ERROR with a nonzero exit code, names both variables and shows no values', async () => {
    const f = fixture({ env: [...TARGET, `SM1_AUTHORIZED_REVIEWERS=${REVIEWERS}`, 'SM1_BROWSER_PROFILE_DIR=D:\profiles\synthetic-a', 'SM1_UI_PORT=5174'].join('\n') });
    const r = await doctor(f, {}, { PATH: '', GATEKEEPER_AUTHORIZED_REVIEWERS: 'synthetic.reviewer.one', GATEKEEPER_BROWSER_PROFILE_DIR: 'D:\profiles\synthetic-b', GATEKEEPER_UI_PORT: '5180' });
    assert.equal(r.code, 1);
    for (const name of ['GATEKEEPER_AUTHORIZED_REVIEWERS', 'GATEKEEPER_BROWSER_PROFILE_DIR', 'GATEKEEPER_UI_PORT']) {
      const c = find(r.checks, name);
      assert.equal(c.status, 'ERROR', name);
      assert.match(c.detail, /^conflict: GATEKEEPER_\w+ \(process environment\) and SM1_\w+ \(repository \.env\) have different values \(values not shown\)/);
    }
    assert.equal(find(r.checks, 'Framework settings').status, 'ERROR');
    assert.equal(find(r.checks, 'Browser settings').status, 'ERROR');
    assert.equal(find(r.checks, 'Port').status, 'ERROR');
    for (const v of ['synthetic.reviewer', 'synthetic-a', 'synthetic-b', '5180']) assert.ok(!r.out.includes(v), v);
    const json = await doctor(f, { json: true }, { PATH: '', GATEKEEPER_AUTHORIZED_REVIEWERS: 'synthetic.reviewer.one', GATEKEEPER_UI_PORT: '5180' });
    const parsed = JSON.parse(json.out) as { exitCode: number; configuration: { canonical: string; status: string; invalid: boolean; suppliedAs: { name: string; source: string }[] }[] };
    assert.equal(parsed.exitCode, 1);
    const reviewers = parsed.configuration.find((c) => c.canonical === 'GATEKEEPER_AUTHORIZED_REVIEWERS')!;
    assert.equal(reviewers.status, 'conflict');
    assert.deepEqual(reviewers.suppliedAs, [{ name: 'GATEKEEPER_AUTHORIZED_REVIEWERS', source: 'process' }, { name: 'SM1_AUTHORIZED_REVIEWERS', source: 'dotenv' }]);
    for (const v of ['synthetic.reviewer', '5180']) assert.ok(!json.out.includes(v), v);
  });

  it('an invalid value marks its setting ERROR without printing the value', async () => {
    const f = fixture({ env: [...TARGET, 'GATEKEEPER_MAX_TEST_CASES=9999'].join('\n') });
    const r = await doctor(f);
    assert.equal(r.code, 1);
    assert.equal(find(r.checks, 'GATEKEEPER_MAX_TEST_CASES').detail, 'invalid value from GATEKEEPER_MAX_TEST_CASES (repository .env) (value not shown)');
    assert.match(find(r.checks, 'Framework settings').detail, /^GATEKEEPER_MAX_TEST_CASES must be an integer between 1 and 150; got <value not shown>\.$/);
    assert.ok(!r.out.includes('9999'));
  });

  it('warns about unrecognized GATEKEEPER_* names and internal guard variables, by name only', async () => {
    const f = fixture({ env: [...TARGET, 'GATEKEEPER_MODLE=haiku', 'SM1_GUARD_AUTH_FILE=C:\synthetic\auth.json'].join('\n') });
    const r = await doctor(f, {}, { PATH: '', SM1_BROWSER_GUARD_POLICY: 'C:\synthetic\policy.json' });
    assert.equal(r.code, 0, r.out);
    assert.equal(find(r.checks, 'Unrecognized GATEKEEPER_* names').detail, 'GATEKEEPER_MODLE (ignored; check the spelling)');
    assert.match(find(r.checks, 'SM1_GUARD_AUTH_FILE').detail, /^set in the repository \.env; internal guard variable, ignored/);
    assert.match(find(r.checks, 'SM1_BROWSER_GUARD_POLICY').detail, /^set in the process environment; internal guard variable/);
    assert.ok(!r.out.includes('synthetic\auth') && !r.out.includes('haiku'));
  });
});

describe('gatekeeper doctor with several configured Azure DevOps projects', () => {
  const multiEnv = (extra: string[] = []): string => [
    'ADO_ORG=ExampleOrg', 'ADO_PROJECTS=Sandbox,Portfolio', `ADO_PAT=${SECRET_PAT}`, ...extra,
  ].join('\n');
  const adoCheck = (checks: Check[], name: string): Check => {
    const c = checks.find((x) => x.area === 'Azure DevOps' && x.name === name);
    assert.ok(c, `Azure DevOps check ${name}`);
    return c;
  };

  it('accepts the list of enabled projects, counts them and exits 0', async () => {
    const f = fixture({ env: multiEnv() });
    mkdirSync(path.join(f.repo, 'pipeline_artifacts', 'sm1'), { recursive: true });
    const r = await doctor(f);
    assert.equal(r.code, 0, r.out);
    assert.equal(adoCheck(r.checks, 'Configuration').status, 'OK');
    assert.match(adoCheck(r.checks, 'Configuration').detail, /2 enabled projects; the test plan is chosen when publishing/);
    assert.ok(!r.checks.some((c) => c.name === 'Legacy test plan settings'), 'no plan setting: nothing to warn about');
    assert.equal(find(r.checks, 'Required keys').status, 'OK');
    assert.equal(find(r.checks, 'Framework settings').status, 'OK');
    assert.equal(adoCheck(r.checks, 'Personal access token').detail, 'configured (value not shown)');
    assert.equal(adoCheck(r.checks, 'Connectivity').status, 'NOT CHECKED');
    assert.ok(!r.out.includes(SECRET_PAT), 'PAT not printed');
  });

  it('accepts one enabled project alone and does not ask for any other', async () => {
    const f = fixture({ env: ['ADO_ORG=ExampleOrg', 'ADO_PROJECTS=Sandbox', `ADO_PAT=${SECRET_PAT}`].join('\n') });
    mkdirSync(path.join(f.repo, 'pipeline_artifacts', 'sm1'), { recursive: true });
    const r = await doctor(f);
    assert.equal(r.code, 0, r.out);
    assert.equal(adoCheck(r.checks, 'Configuration').status, 'OK');
    assert.match(adoCheck(r.checks, 'Configuration').detail, /complete \(organization and project; the test plan is chosen when publishing\)/);
    assert.equal(find(r.checks, 'Required keys').detail, 'ADO_ORG, ADO_PROJECTS set');
    assert.ok(!/Portfolio/.test(r.out), 'nothing about any other project is asked for');
  });

  it('warns about legacy test plan settings, names only, and does not fail or read them', async () => {
    // Stale and even invalid plan settings are ignored without being parsed: the plan is chosen when publishing.
    const f = fixture({ env: multiEnv(['ADO_PLAN_IDS={"Sandbox":"101"}', 'ADO_PLAN_NAMES=not json', 'ADO_PLAN_ID=7', 'ADO_PLAN_NAME=Secret Plan Name']) });
    mkdirSync(path.join(f.repo, 'pipeline_artifacts', 'sm1'), { recursive: true });
    const r = await doctor(f);
    assert.equal(r.code, 0, r.out);
    assert.equal(adoCheck(r.checks, 'Configuration').status, 'OK');
    const w = adoCheck(r.checks, 'Legacy test plan settings');
    assert.equal(w.status, 'WARNING');
    assert.match(w.detail, /ADO_PLAN_ID, ADO_PLAN_NAME, ADO_PLAN_IDS, ADO_PLAN_NAMES are set but ignored/);
    assert.ok(!r.out.includes('Secret Plan Name') && !r.out.includes('not json'), 'values are never printed');
  });

  it('refuses the two project forms set together, without printing values', async () => {
    const f = fixture({ env: multiEnv(['ADO_PROJECT=Sandbox']) });
    const r = await doctor(f);
    assert.notEqual(r.code, 0);
    assert.equal(adoCheck(r.checks, 'Configuration').status, 'ERROR');
    assert.match(adoCheck(r.checks, 'Configuration').detail, /Both ADO_PROJECTS and ADO_PROJECT are set/);
    assert.ok(!r.out.includes(SECRET_PAT));
  });

  it('writes nothing and reads no stored run to do so', async () => {
    const f = fixture({ env: multiEnv() });
    mkdirSync(path.join(f.repo, 'pipeline_artifacts', 'sm1'), { recursive: true });
    const before = snapshot(f.repo);
    await doctor(f);
    assert.deepEqual(snapshot(f.repo), before);
  });
});
