/**
 * Milestone R.5: the source structure itself is a contract, so it is tested.
 *
 * These tests pin the relocation: the generic framework lives under src/gatekeeper/core, genuine SM1
 * implementation under src/projects/sm1, and src/sm1 holds only forwarding shims. They also pin the
 * dependency direction, the resolution of the two guard executables and the repository root, and the
 * two narrow message corrections approved for this milestone.
 *
 * Everything here is static analysis of the repository plus one synthetic subprocess. No network, no
 * Azure DevOps, no Claude session, no browser and no credential.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

const REPO = path.resolve(__dirname, '..', '..', '..');
const read = (p: string) => readFileSync(path.join(REPO, p), 'utf8');

/** Every source file under a repository-relative folder. */
function sourceFiles(dir: string, out: string[] = []): string[] {
  const abs = path.join(REPO, dir);
  if (!existsSync(abs)) return out;
  for (const e of readdirSync(abs, { withFileTypes: true })) {
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory()) sourceFiles(rel, out);
    else if (/\.(ts|mjs|cjs)$/.test(e.name)) out.push(rel);
  }
  return out;
}

const RELATIVE_IMPORT = /(?:from\s*|import\s*\(\s*|require\s*\(\s*|import\s+)['"](\.[^'"]+)['"]/g;
const importsOf = (rel: string): string[] => [...read(rel).matchAll(RELATIVE_IMPORT)].map((m) => m[1]);
const resolveFrom = (rel: string, spec: string): string => {
  const base = path.resolve(path.dirname(path.join(REPO, rel)), spec);
  for (const c of [base, `${base}.ts`, `${base}.mjs`, `${base}.cjs`, path.join(base, 'index.ts')]) {
    if (existsSync(c) && statSync(c).isFile()) return path.relative(REPO, c).replace(/\\/g, '/');
  }
  return '';
};

describe('R.5 source structure', () => {
  it('src/sm1 holds only forwarding shims: no logic, no state, no authorization decision', () => {
    const legacy = sourceFiles('src/sm1');
    assert.ok(legacy.length >= 40, `expected the legacy surface to remain, found ${legacy.length}`);
    for (const f of legacy) {
      const text = read(f);
      const code = text.split('\n').filter((l) => l.trim() && !l.trim().startsWith('*') && !l.trim().startsWith('/*') && !l.trim().startsWith('//'));
      assert.ok(code.length <= 5, `${f} should be a shim, has ${code.length} code lines`);
      // Only re-exports, the entry import and the direct-execution guard are allowed.
      for (const line of code) {
        assert.match(line, /^(export \* from|export \{[^}]*\} from|import \{[^}]*\} from|if \(require\.main === module\))/, `${f}: ${line}`);
      }
      assert.doesNotMatch(text, /\bprocess\.env\b|\breadFileSync\b|\bspawn|\bnew \w+\(/, `${f} must hold no logic`);
      for (const spec of importsOf(f)) assert.ok(resolveFrom(f, spec), `${f} forwards to a missing module: ${spec}`);
    }
  });

  it('legacy and canonical imports are the same module instance', async () => {
    const pairs: Array<[string, string]> = [
      ['../../sm1/config', '../core/config'],
      ['../../sm1/publish/store', '../core/publish/store'],
      ['../../sm1/publish/identity', '../core/publish/identity'],
      ['../../sm1/execution/schema', '../core/execution/schema'],
      ['../../sm1/runtime/childEnv', '../core/runtime/childEnv'],
      ['../../sm1/browser/config', '../core/browser/config'],
      ['../../sm1/server/security', '../core/server/security'],
    ];
    for (const [legacy, canonical] of pairs) {
      const l = (await import(legacy)) as Record<string, unknown>;
      const c = (await import(canonical)) as Record<string, unknown>;
      for (const key of Object.keys(c)) assert.equal(l[key], c[key], `${legacy} must re-export the same ${key}`);
    }
  });

  it('the SM1 browser-check shim also forwards the project-owned configuration', async () => {
    const legacy = (await import('../../sm1/browser/config')) as Record<string, unknown>;
    const owned = (await import('../../projects/sm1/browser-check/config')) as Record<string, unknown>;
    for (const key of Object.keys(owned)) assert.equal(legacy[key], owned[key], `legacy path must re-export ${key}`);
  });

  it('the generic core imports no project implementation', () => {
    const offenders: string[] = [];
    for (const f of sourceFiles('src/gatekeeper/core')) {
      if (f.includes('/__tests__/')) continue;      // tests may compose a project on purpose
      for (const spec of importsOf(f)) {
        const t = resolveFrom(f, spec);
        if (t.startsWith('src/projects/sm1/') || t.startsWith('src/sm1/')) offenders.push(`${f} -> ${t}`);
      }
    }
    assert.deepEqual(offenders, [], 'generic core must not depend on a project or on a legacy shim');
  });

  it('nothing canonical depends on a legacy shim', () => {
    const offenders: string[] = [];
    for (const dir of ['src/gatekeeper', 'src/projects', 'src/utils']) {
      for (const f of sourceFiles(dir)) {
        // The shim tests above import the legacy paths deliberately, to prove they still forward.
        if (f === 'src/gatekeeper/__tests__/structure.test.ts') continue;
        for (const spec of importsOf(f)) if (resolveFrom(f, spec).startsWith('src/sm1/')) offenders.push(`${f} -> ${spec}`);
      }
    }
    assert.deepEqual(offenders, [], 'canonical modules must not import src/sm1');
  });

  it('only the composition root names a project implementation', () => {
    const roots = new Set(['src/projects/implementations.ts']);
    const offenders: string[] = [];
    for (const f of sourceFiles('src/gatekeeper')) {
      if (f.includes('/__tests__/')) continue;
      for (const spec of importsOf(f)) {
        const t = resolveFrom(f, spec);
        if (t.startsWith('src/projects/sm1/') && !roots.has(f)) offenders.push(`${f} -> ${t}`);
      }
    }
    assert.deepEqual(offenders, [], 'the dispatcher resolves project code through the capability registry');
  });

  it('the guard executables resolve to their canonical locations and nothing is left behind', async () => {
    const { GUARD_SCRIPT: BROWSER_GUARD } = await import('../core/browser/agent');
    const { GUARD_SCRIPT: WRITE_GUARD } = await import('../core/publish/mcpWriter');
    assert.equal(path.relative(REPO, BROWSER_GUARD).replace(/\\/g, '/'), 'src/gatekeeper/core/browser/guard/browserGuard.ts');
    assert.equal(path.relative(REPO, WRITE_GUARD).replace(/\\/g, '/'), 'src/gatekeeper/core/publish/guard/mcpWriteGuard.mjs');
    for (const g of [BROWSER_GUARD, WRITE_GUARD]) assert.ok(existsSync(g), `${g} must exist`);
    // A stale copy at the old path could be executed by an old configuration: there must be none.
    assert.equal(existsSync(path.join(REPO, 'src/sm1/publish/guard')), false);
    assert.equal(existsSync(path.join(REPO, 'src/sm1/browser/guard')), false);
  });

  it('the write guard still fails closed when run as a plain subprocess from its new path', async () => {
    const { GUARD_SCRIPT } = await import('../core/publish/mcpWriter');
    const payload = { tool_name: 'mcp__claude_ai_Azure_DevOps_Standard__wit_work_item_write', tool_input: { operation: 'create' } };
    // No authorization file is configured, so the guard must deny rather than allow.
    const r = spawnSync(process.execPath, [GUARD_SCRIPT], { input: JSON.stringify(payload), env: { PATH: process.env.PATH ?? '' }, encoding: 'utf8' });
    assert.doesNotMatch(r.stdout, /"permissionDecision"\s*:\s*"allow"/, 'an unconfigured guard must never allow a write');
  });

  it('the Workspace resolves the repository from the installation, not from its own depth', async () => {
    const { WORKSPACE_REPO_ROOT } = await import('../core/server/main');
    const { SOURCE_REPO_ROOT } = await import('../identity');
    assert.equal(WORKSPACE_REPO_ROOT, SOURCE_REPO_ROOT);
    assert.equal(path.resolve(WORKSPACE_REPO_ROOT), REPO);
    assert.ok(existsSync(path.join(WORKSPACE_REPO_ROOT, 'package.json')));
  });

  it('a legacy entry point still runs when executed directly, and does nothing when imported', async () => {
    const before = process.exitCode;
    await import('../../sm1/publish/cli');                      // importing must not start anything
    assert.equal(process.exitCode, before, 'importing a legacy entry point must have no side effect');
    const r = spawnSync(process.execPath, ['--import', 'tsx', path.join(REPO, 'src/sm1/publish/cli.ts')], { encoding: 'utf8', env: process.env, timeout: 120_000 });
    assert.equal(r.status, 64, `direct execution must still reach the CLI (stderr: ${r.stderr?.slice(0, 200)})`);
  });
});

describe('R.5 narrow message corrections', () => {
  it('the destination message names the product field of the selected project', async () => {
    const { resolveDestination } = await import('../core/publish/destination');
    const hierarchy = { plan: { id: 1, name: 'Plan' }, suites: [{ id: 10, name: 'Root', parentId: null, suiteType: 'staticTestSuite', path: 'Plan' }] } as unknown as Parameters<typeof resolveDestination>[0]['hierarchy'];
    const base = { hierarchy, organization: 'org', project: 'Proj', application: null, analysis: {} as never, cases: [], request: {} as never };
    const sm1 = resolveDestination({ ...base, productField: 'Custom.Product' });
    assert.ok(sm1.warnings.some((w) => w === 'The story has no product (Custom.Product); the application suite cannot be derived.'), 'the SM1 text is unchanged');
    const other = resolveDestination({ ...base, productField: 'Custom.Application' });
    assert.ok(other.warnings.some((w) => w.includes('Custom.Application')), 'another project sees its own field');
    assert.ok(!other.warnings.some((w) => w.includes('Custom.Product')), 'and never SM1\'s field');
  });

  it('URL validation explains the policy expectation without echoing the configured value', async () => {
    const { validateAppUrl, EnvironmentError } = await import('../core/browser/environments');
    const { SYNTHETIC_ENVIRONMENTS } = await import('../../projects/sm1/policy');
    const devtest = SYNTHETIC_ENVIRONMENTS.devtest;
    const wrongHost = 'https://attacker.example.com/orion/queue';
    const wrongRoute = `https://${devtest.appHosts.orion}/somewhere-else`;
    for (const [url, bad] of [[wrongHost, 'attacker.example.com'], [wrongRoute, 'somewhere-else']] as const) {
      const e = (() => { try { validateAppUrl(devtest, 'orion', 'DEVTEST_ORION', url); return null; } catch (x) { return x as Error; } })();
      assert.ok(e instanceof EnvironmentError, 'the rule still rejects it');
      assert.ok(!e.message.includes(bad), `the message must not echo the configured value: ${e.message}`);
      assert.ok(e.message.includes('DEVTEST_ORION'), 'it still names the setting');
    }
    // The expectation comes from the trusted policy, so naming it is intended.
    const e = (() => { try { validateAppUrl(devtest, 'orion', 'DEVTEST_ORION', wrongHost); return null; } catch (x) { return x as Error; } })();
    assert.ok(e!.message.includes(devtest.appHosts.orion));
  });
});
