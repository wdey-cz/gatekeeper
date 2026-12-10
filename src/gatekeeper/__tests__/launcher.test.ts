// Milestone R.1: the repository-local launcher and import safety, in real child processes. Only harmless
// commands run (help, version, project list, usage errors); no Claude, browser, Workspace or ADO.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { findRepoRoot, RepoRootError, verifyRepoRoot } from '../repoRoot';

const REPO = path.resolve(__dirname, '..', '..', '..');
const LAUNCHER = path.join(REPO, 'bin', 'gatekeeper.cjs');

/** Child environment without credentials (none are needed for these commands). */
const childEnv = (): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!/(^|_)(PAT|TOKEN|SECRET|PASSWORD|KEY)$/i.test(k) && !/^(ADO_|SSO_|DEVTEST_|QASTAGE_)/i.test(k)) env[k] = v;
  return env;
};

const gk = (args: string[], cwd: string) => spawnSync(process.execPath, [LAUNCHER, ...args], { cwd, env: childEnv(), encoding: 'utf8', timeout: 60_000, windowsHide: true });

describe('bin/gatekeeper.cjs', () => {
  const elsewhere = mkdtempSync(path.join(os.tmpdir(), 'gk-launch-'));

  it('prints the version from another working directory', () => {
    const r = gk(['--version'], elsewhere);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, 'Gatekeeper 0.1.0\n');
    assert.equal(r.stderr, '');
  });

  it('prints help and the project list from another working directory', () => {
    const help = gk(['--help'], elsewhere);
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /Agentic Quality Assurance Framework/);
    const list = gk(['project', 'list'], elsewhere);
    assert.equal(list.status, 0, list.stderr);
    assert.match(list.stdout, /sm1 {2}SM1 {2}applications: Orion, Compass {2}\(default\)/);
  });

  it('propagates usage exit codes (unknown command, unknown project, planned command)', () => {
    assert.equal(gk(['frobnicate'], elsewhere).status, 64);
    const p = gk(['analyze', '189489', '--project', 'other'], elsewhere);
    assert.equal(p.status, 64);
    assert.match(p.stderr, /Unknown project "other"/);
    assert.equal(gk(['defects'], elsewhere).status, 64);
  });

  it('propagates a delegated handler exit code (execute usage error)', () => {
    const r = gk(['execute', 'not-a-story'], elsewhere);
    assert.equal(r.status, 64);
    assert.match(r.stderr, /sm1:execute: Give exactly one story ID/);
  });

  it('does not echo arguments or create files in the working directory', () => {
    const r = gk(['--version', 'secret-looking-argument-123'], elsewhere);
    assert.ok(!r.stdout.includes('secret-looking-argument-123') && !r.stderr.includes('secret-looking-argument-123'));
    assert.deepEqual(readdirSync(elsewhere), []);
  });

  it('gatekeeper.cmd forwards arguments and the exit code (Windows)', { skip: process.platform !== 'win32' }, () => {
    const cmd = path.join(REPO, 'gatekeeper.cmd');
    // cmd.exe needs the quoted path inside one /c string; the launcher path contains spaces.
    const ok = spawnSync('cmd.exe', ['/d', '/s', '/c', `""${cmd}" --version"`], { cwd: elsewhere, env: childEnv(), encoding: 'utf8', timeout: 60_000, windowsHide: true, windowsVerbatimArguments: true });
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(ok.stdout.trim(), 'Gatekeeper 0.1.0');
    const bad = spawnSync('cmd.exe', ['/d', '/s', '/c', `""${cmd}" frobnicate"`], { cwd: elsewhere, env: childEnv(), encoding: 'utf8', timeout: 60_000, windowsHide: true, windowsVerbatimArguments: true });
    assert.equal(bad.status, 64);
  });
});

describe('repository root resolution', () => {
  it('verifies this repository and finds it from a nested directory', () => {
    assert.equal(verifyRepoRoot(REPO), REPO);
    assert.equal(findRepoRoot(path.join(REPO, 'src', 'gatekeeper', '__tests__')), REPO);
    assert.equal(findRepoRoot(path.join(REPO, 'bin')), REPO);
  });

  it('rejects directories without the markers or with another package name', () => {
    const empty = mkdtempSync(path.join(os.tmpdir(), 'gk-root-'));
    assert.throws(() => verifyRepoRoot(empty), RepoRootError);
    assert.throws(() => findRepoRoot(empty), /No Gatekeeper repository found/);
    const fake = mkdtempSync(path.join(os.tmpdir(), 'gk-fake-'));
    for (const d of [['src', 'sm1'], ['src', 'gatekeeper'], ['.claude', 'skills']]) mkdirSync(path.join(fake, ...d), { recursive: true });
    for (const f of ['tsconfig.json', path.join('src', 'sm1', 'config.ts'), path.join('src', 'gatekeeper', 'cli.ts')]) writeFileSync(path.join(fake, f), '');
    writeFileSync(path.join(fake, 'package.json'), JSON.stringify({ name: 'something-else' }));
    assert.throws(() => verifyRepoRoot(fake), /package name is "something-else"/);
    writeFileSync(path.join(fake, 'package.json'), JSON.stringify({ name: 'gatekeeper' }));
    assert.equal(verifyRepoRoot(fake), path.resolve(fake));
  });
});

describe('import safety', () => {
  it('importing the dispatcher and every handler module starts nothing and writes nothing', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'gk-import-'));
    const modules = [
      'src/gatekeeper/cli.ts', 'src/gatekeeper/main.ts', 'src/gatekeeper/doctor.ts', 'src/gatekeeper/results.ts',
      'src/sm1/cli.ts', 'src/sm1/publish/cli.ts', 'src/sm1/browser/cli.ts', 'src/sm1/execution/cli.ts', 'src/sm1/server/main.ts', 'src/utils/ado/testManagementCli.ts',
    ].map((m) => path.join(REPO, m));
    const script = path.join(dir, 'probe.cjs');
    writeFileSync(script, [
      `const { register } = require(require.resolve('tsx/cjs/api', { paths: [${JSON.stringify(REPO)}] }));`,
      'register();',
      `for (const m of ${JSON.stringify(modules)}) require(m);`,
      "process.stdout.write('imported');",
    ].join('\n'));
    const before = readdirSync(dir).sort();
    // A started server, browser or pending session would keep the process alive past the timeout.
    const r = spawnSync(process.execPath, [script], { cwd: dir, env: childEnv(), encoding: 'utf8', timeout: 60_000, windowsHide: true });
    assert.equal(r.error, undefined, 'the probe exited on its own');
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, 'imported', 'no module printed anything on import');
    assert.equal(r.stderr, '');
    assert.deepEqual(readdirSync(dir).sort(), before, 'no files were created');
  });
});
