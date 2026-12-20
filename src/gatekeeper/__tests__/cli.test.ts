// Milestone R.1: Gatekeeper dispatcher. Handlers are mocked, so nothing here starts Claude, a browser,
// the Workspace or Azure DevOps; the few real-handler tests only reach argument and configuration errors.
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  absolutizeFileArgs, applyStory, COMMANDS, defaultHandlers, extractGlobalOptions, GK_EXIT, helpText, PLANNED, REVIEW_PUBLISH_VALUE_OPTIONS,
  runGatekeeper, storyKey, type CommandContext, type Handlers,
} from '../cli';
import { DEFAULT_PROJECT, productVersion, resolveProject } from '../identity';
import { defaultProjectContext } from '../projects/registry';
import { VALUE_OPTS } from '../core/publish/cli';
import { runCli as runAdoCli } from '../../utils/ado/testManagementCli';
import { TEST_TARGET_ENV } from '../core/__tests__/fixtures/target';
import { openInBrowser } from '../core/server/main';

const REPO = path.resolve(__dirname, '..', '..', '..');

interface Call { handler: keyof Handlers; argv?: string[]; ctx: CommandContext; opts?: unknown }

function harness(code = 0) {
  const calls: Call[] = [];
  const rec = (handler: keyof Handlers) => async (...a: unknown[]): Promise<number> => {
    if (handler === 'browserCheck') calls.push({ handler, ctx: a[0] as CommandContext });
    else if (handler === 'workspace' || handler === 'doctor') calls.push({ handler, ctx: a[0] as CommandContext, opts: a[1] });
    else calls.push({ handler, argv: a[0] as string[], ctx: a[1] as CommandContext });
    return code;
  };
  const handlers = Object.fromEntries((['sm1', 'review', 'publish', 'execute', 'browserCheck', 'workspace', 'ado', 'results', 'report', 'doctor'] as const).map((h) => [h, rec(h)])) as unknown as Handlers;
  let out = '';
  let err = '';
  const run = (argv: string[], extra: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) => runGatekeeper(argv, {
    repoRoot: REPO, cwd: extra.cwd ?? REPO, env: extra.env ?? {}, handlers, io: { out: (t) => { out += t; }, err: (t) => { err += t; } },
  });
  return { calls, run, get out() { return out; }, get err() { return err; } };
}

describe('gatekeeper help and version', () => {
  it('prints the version from package.json', async () => {
    const h = harness();
    assert.equal(await h.run(['--version']), 0);
    assert.equal(h.out, `Gatekeeper ${productVersion(REPO)}\n`);
    assert.equal(productVersion(REPO), '0.1.0');
    assert.equal(await harness().run(['-v']), 0);
  });

  it('prints help listing every command, legacy equivalents and planned commands', async () => {
    const h = harness();
    assert.equal(await h.run(['--help']), 0);
    for (const c of COMMANDS) assert.match(h.out, new RegExp(`\\n  ${c.name} `));
    for (const p of Object.keys(PLANNED)) assert.ok(h.out.includes(`  ${p}\n`), p);
    assert.match(h.out, /npm run sm1:ui/);
    assert.match(h.out, /Agentic Quality Assurance Framework/);
    assert.match(h.out, /Project: SM1/);
    assert.equal(h.calls.length, 0);
  });

  it('without a command prints help and exits with the usage code', async () => {
    const h = harness();
    assert.equal(await h.run([]), GK_EXIT.usage);
    assert.match(h.out, /Usage: gatekeeper <command>/);
  });

  it('command help does not call the handler', async () => {
    for (const argv of [['analyze', '--help'], ['execute', '-h'], ['help', 'publish']]) {
      const h = harness();
      assert.equal(await h.run(argv), 0, argv.join(' '));
      assert.match(h.out, /Usage: gatekeeper /);
      assert.equal(h.calls.length, 0);
    }
  });

  it('help text names the real version', () => { assert.match(helpText(REPO), /^Gatekeeper 0\.1\.0 - /); });
});

describe('gatekeeper unknown and unavailable commands', () => {
  it('rejects unknown commands and leading options with exit 64', async () => {
    for (const argv of [['frobnicate'], ['--frob'], ['workspaces']]) {
      const h = harness();
      assert.equal(await h.run(argv), 64, argv.join(' '));
      assert.match(h.err, /unknown (command|option)/);
      assert.equal(h.calls.length, 0);
    }
  });

  it('planned commands report unavailability, exit 64 and never call a handler', async () => {
    for (const argv of [['plan', '189489'], ['defects'], ['publish-results', '1'], ['project', 'add', 'x'], ['project', 'use', 'sm1']]) {
      const h = harness();
      assert.equal(await h.run(argv), 64, argv.join(' '));
      assert.match(h.err, /is not available yet/);
      assert.equal(h.calls.length, 0);
    }
  });

  it('plan points to the Workspace Execute tab', async () => {
    const h = harness();
    await h.run(['plan']);
    assert.match(h.err, /Workspace Execute tab/);
  });
});

describe('gatekeeper routing and argument forwarding', () => {
  const cases: Array<[string[], keyof Handlers, string[] | undefined]> = [
    [['analyze', '189489'], 'sm1', ['analyze', '189489']],
    [['generate', '189489'], 'sm1', ['generate', '189489']],
    [['run', '189489'], 'sm1', ['sm1', '189489']],
    [['review', 'show', '189489', '--run', '20260101T000000Z-aaaaaa', '--json'], 'review', ['show', '189489', '--run', '20260101T000000Z-aaaaaa', '--json']],
    [['publish', '189489', '--run', '20260101T000000Z-aaaaaa'], 'publish', ['189489', '--run', '20260101T000000Z-aaaaaa']],
    [['publish', 'status', '189489', '--publication', 'P1'], 'publish', ['status', '189489', '--publication', 'P1']],
    [['execute', '189489', '--list'], 'execute', ['189489', '--list']],
    [['execute', '189489', '--run', 'R', '--execution', 'E', '--cases', 'TC-001,TC-002', '--retry', 'X001'], 'execute', ['189489', '--run', 'R', '--execution', 'E', '--cases', 'TC-001,TC-002', '--retry', 'X001']],
    [['results', '189489', '--execution', 'E1', '--json'], 'results', ['189489', '--execution', 'E1', '--json']],
    // Milestone 5: report left the planned list and is dispatched like results.
    [['report', '189489', '--run', '20260101T000000Z-aaaaaa', '--execution', 'E1', '--attempt', 'X002'], 'report', ['189489', '--run', '20260101T000000Z-aaaaaa', '--execution', 'E1', '--attempt', 'X002']],
    [['report', '--story', '189489', '--json'], 'report', ['189489', '--json']],
    [['ado', 'list-suites', '--json'], 'ado', ['list-suites', '--json']],
    [['ado', 'update-outcome', '--suite', '1', '--case', '2', '--outcome', 'Passed'], 'ado', ['update-outcome', '--suite', '1', '--case', '2', '--outcome', 'Passed']],
    [['browser-check'], 'browserCheck', undefined],
    [['workspace'], 'workspace', undefined],
    [['doctor'], 'doctor', undefined],
  ];
  for (const [argv, handler, forwarded] of cases) {
    it(`${argv.join(' ')} -> ${handler}`, async () => {
      const h = harness();
      assert.equal(await h.run(argv), 0);
      assert.equal(h.calls.length, 1);
      assert.equal(h.calls[0].handler, handler);
      if (forwarded) assert.deepEqual(h.calls[0].argv, forwarded);
      assert.equal(h.calls[0].ctx.repoRoot, REPO);
      assert.equal(h.calls[0].ctx.project.id, 'sm1');
    });
  }

  it('passes --dev and --open to the Workspace and --json to the doctor', async () => {
    const h = harness();
    await h.run(['workspace', '--dev']);
    await h.run(['doctor', '--json']);
    assert.deepEqual(h.calls.map((c) => c.opts), [{ dev: true, open: false }, { json: true }]);
    const opened = harness();
    await opened.run(['workspace', '--open']);
    assert.deepEqual(opened.calls[0].opts, { dev: false, open: true });
    const unknown = harness();
    assert.equal(await unknown.run(['workspace', '--host', '0.0.0.0']), GK_EXIT.usage);
    assert.equal(unknown.calls.length, 0);
    // R.3: artifact selection exists only with --artifacts.
    await h.run(['doctor', '--artifacts', '--story', '5', '--run', '20260101T000000Z-abcdef']);
    assert.deepEqual(h.calls[2].opts, { json: false, artifacts: true, storyId: 5, runId: '20260101T000000Z-abcdef' });
    await h.run(['doctor', '--artifacts', '--snapshot', '--json']);
    assert.deepEqual(h.calls[3].opts, { json: true, artifacts: true, snapshot: true, storyId: undefined, runId: undefined });
    const invalid = harness();
    assert.equal(await invalid.run(['doctor', '--snapshot']), GK_EXIT.usage);
    assert.match(invalid.err, /--snapshot requires --artifacts/);
    assert.equal(invalid.calls.length, 0);
  });

  it('rejects stray arguments for commands without arguments', async () => {
    for (const argv of [['workspace', '--port', '1'], ['browser-check', 'now'], ['doctor', 'x'], ['ado'], ['ado', 'drop-plan'], ['project'], ['project', 'list', 'x']]) {
      const h = harness();
      assert.equal(await h.run(argv), 64, argv.join(' '));
      assert.equal(h.calls.length, 0, argv.join(' '));
    }
  });

  it('returns the handler exit code unchanged', async () => {
    for (const code of [0, 1, 2, 3, 4, 5, 6, 7, 8, 64, 130]) {
      const h = harness(code);
      assert.equal(await h.run(['publish', '1']), code);
      assert.equal(await h.run(['execute', '1']), code);
    }
  });

  it('missing story arguments are left to the handler (which reports usage or uses ADO_STORY)', async () => {
    const h = harness(64);
    assert.equal(await h.run(['execute']), 64);
    assert.deepEqual(h.calls[0].argv, []);
    await h.run(['analyze']);
    assert.deepEqual(h.calls[1].argv, ['analyze']);
  });

  it('workspace --open hands only the exact loopback sign-in link to the Windows URL handler, without a shell', () => {
    const calls: Array<{ cmd: string; args: readonly string[]; opts: Record<string, unknown> }> = [];
    const fake = ((cmd: string, args: readonly string[], opts: Record<string, unknown>) => { calls.push({ cmd, args, opts }); return { on: () => undefined, unref: () => undefined }; }) as never;
    const link = 'http://127.0.0.1:5174/auth?token=abc_DEF-123';
    assert.equal(openInBrowser(link, 'win32', fake), true);
    assert.deepEqual(calls[0], { cmd: 'rundll32.exe', args: ['url.dll,FileProtocolHandler', link], opts: { detached: true, stdio: 'ignore', windowsHide: true } });
    assert.equal(openInBrowser(link, 'linux', fake), false, 'Windows only; the printed link still works');
    for (const bad of ['https://example.com/auth?token=x', 'http://127.0.0.1:5174/auth?token=x&y=1', 'http://127.0.0.1:5174/other', 'file:///C:/x']) assert.equal(openInBrowser(bad, 'win32', fake), false, bad);
    assert.equal(calls.length, 1);
  });
});

describe('gatekeeper story and project arguments', () => {
  const URL = 'https://dev.azure.com/ExampleOrg/ExampleProject/_workitems/edit/189489';

  it('accepts positional and named stories alike', async () => {
    const h = harness();
    await h.run(['analyze', '189489']);
    await h.run(['analyze', '--story', '189489']);
    await h.run(['analyze', '--story=189489']);
    await h.run(['analyze', URL]);
    await h.run(['analyze', '--story', URL]);
    assert.deepEqual(h.calls.map((c) => c.argv), [['analyze', '189489'], ['analyze', '189489'], ['analyze', '189489'], ['analyze', URL], ['analyze', URL]]);
  });

  it('inserts --story into the story slot of each handler', async () => {
    const h = harness();
    await h.run(['review', 'show', '--story', '7', '--run', 'R']);
    await h.run(['publish', '--story', '7', '--run', 'R']);
    await h.run(['publish', 'status', '--publication', 'P', '--story', '7']);
    await h.run(['execute', '--run', 'R', '--story', '7', '--list']);
    await h.run(['results', '--story', '7', '--json']);
    assert.deepEqual(h.calls.map((c) => c.argv), [
      ['show', '7', '--run', 'R'], ['7', '--run', 'R'], ['status', '7', '--publication', 'P'], ['7', '--run', 'R', '--list'], ['7', '--json'],
    ]);
  });

  it('agreeing positional and named stories are accepted once', async () => {
    const h = harness();
    assert.equal(await h.run(['analyze', '189489', '--story', URL]), 0);
    assert.deepEqual(h.calls[0].argv, ['analyze', '189489']);
    assert.equal(await h.run(['execute', '189489', '--story', '0189489']), 0);
  });

  it('rejects conflicting stories with a usage error', async () => {
    for (const argv of [['analyze', '189489', '--story', '189490'], ['execute', '1', '--run', 'R', '--story', '2'], ['review', 'show', '1', '--story', '2'], ['publish', 'status', '1', '--story', '2'], ['analyze', URL, '--story', '5']]) {
      const h = harness();
      assert.equal(await h.run(argv), 64, argv.join(' '));
      assert.match(h.err, /Conflicting stories/);
      assert.equal(h.calls.length, 0);
    }
  });

  it('rejects --story for commands without a story, and duplicate or empty options', async () => {
    for (const argv of [['doctor', '--story', '1'], ['workspace', '--story', '1'], ['analyze', '--story', '1', '--story', '1'], ['analyze', '--story'], ['analyze', '--project'], ['review', '--story', '1']]) {
      const h = harness();
      assert.equal(await h.run(argv), 64, argv.join(' '));
      assert.equal(h.calls.length, 0, argv.join(' '));
    }
  });

  it('defaults to project sm1 and accepts it explicitly', async () => {
    const h = harness();
    await h.run(['analyze', '189489']);
    await h.run(['analyze', '189489', '--project', 'sm1']);
    await h.run(['analyze', '--project=SM1', '189489']);
    assert.ok(h.calls.every((c) => c.ctx.project === DEFAULT_PROJECT));
    assert.ok(h.calls.every((c) => !c.argv!.includes('--project')), '--project is not forwarded to legacy handlers');
  });

  it('rejects any other project and never falls back to SM1', async () => {
    for (const p of ['orion', 'compass', 'sm2', 'default', '']) {
      const h = harness();
      assert.equal(await h.run(['analyze', '189489', '--project', p]), 64, p);
      assert.equal(h.calls.length, 0);
    }
    assert.throws(() => resolveProject('other'), /Unknown project "other"/);
  });

  it('project list shows SM1 with Orion and Compass as the default, then the products Nova, Cozeva and UDP', async () => {
    const h = harness();
    assert.equal(await h.run(['project', 'list']), 0);
    assert.match(h.out, /sm1 {2}SM1 {2}applications: Orion, Compass {2}\(default\)/);
    const j = harness();
    await j.run(['project', 'list', '--json']);
    assert.deepEqual(JSON.parse(j.out), { projects: [
      { id: 'sm1', displayName: 'SM1', applications: ['Orion', 'Compass'], default: true },
      { id: 'nova', displayName: 'Nova', applications: ['Nova'], default: false },
      { id: 'cozeva', displayName: 'Cozeva', applications: ['Cozeva'], default: false },
      { id: 'udp', displayName: 'UDP', applications: ['UDP'], default: false },
    ] });
  });

  it('storyKey normalizes IDs and work item URLs', () => {
    assert.equal(storyKey(' 0042 '), '42');
    assert.equal(storyKey(URL), '189489');
    assert.equal(storyKey('not-a-story'), 'not-a-story');
  });

  it('extractGlobalOptions keeps other arguments in order', () => {
    assert.deepEqual(extractGlobalOptions(['a', '--project', 'sm1', '--run', 'R', '--story=5', 'b', '-h']), { rest: ['a', '--run', 'R', 'b'], project: 'sm1', story: '5', help: true });
  });

  it('applyStory refuses a story before a review subcommand', () => {
    const review = COMMANDS.find((c) => c.name === 'review')!;
    assert.throws(() => applyStory(review, [], '1'), /subcommand before the story/);
  });
});

describe('gatekeeper working directory and file arguments', () => {
  it('passes the user working directory and keeps the repository root', async () => {
    const elsewhere = mkdtempSync(path.join(os.tmpdir(), 'gk-cwd-'));
    const h = harness();
    await h.run(['review', 'edit', '1', '--run', 'R', '--case', 'TC-001', '--expected-revision', '1', '--expected-case-revision', '1', '--file', 'case.json'], { cwd: elsewhere });
    assert.equal(h.calls[0].ctx.repoRoot, REPO);
    assert.equal(h.calls[0].ctx.cwd, elsewhere);
    assert.equal(h.calls[0].argv!.at(-1), path.join(elsewhere, 'case.json'), 'relative --file resolves against the user working directory');
  });

  it('absolutizeFileArgs leaves absolute paths and other values alone', () => {
    const abs = path.resolve(os.tmpdir(), 'x.json');
    assert.deepEqual(absolutizeFileArgs(['--file', abs, '--note', 'n.json', 'f.json'], 'C:\\work'), ['--file', abs, '--note', 'n.json', 'f.json']);
  });

  it('real review handler reads a relative --file from the user working directory', async () => {
    const repo = mkdtempSync(path.join(os.tmpdir(), 'gk-repo-'));
    const elsewhere = mkdtempSync(path.join(os.tmpdir(), 'gk-user-'));
    writeFileSync(path.join(elsewhere, 'case.json'), '{ not json');
    let err = '';
    const code = await runGatekeeper(['review', 'edit', '1001', '--run', '20260101T000000Z-aaaaaa', '--case', 'TC-001', '--expected-revision', '1', '--expected-case-revision', '1', '--file', 'case.json'], {
      repoRoot: repo, cwd: elsewhere, env: { ...TEST_TARGET_ENV }, io: { out: () => {}, err: (t) => { err += t; } },
    });
    assert.equal(code, 64);
    assert.match(err, /case\.json is not readable JSON/);
    assert.doesNotMatch(err, /ENOENT|no such file/i, 'the file was found in the user directory, not the repository');
  });
});

describe('gatekeeper real handlers (no network, no Claude)', () => {
  const ctxFor = (repoRoot: string) => {
    let out = '';
    let err = '';
    return { ctx: { repoRoot, cwd: repoRoot, env: { ...TEST_TARGET_ENV }, io: { out: (t: string) => { out += t; }, err: (t: string) => { err += t; } }, project: DEFAULT_PROJECT, projectContext: defaultProjectContext() } as CommandContext, get out() { return out; }, get err() { return err; } };
  };

  it('sm1 handler returns usage 64 for a malformed story before any session starts', async () => {
    const c = ctxFor(mkdtempSync(path.join(os.tmpdir(), 'gk-sm1-')));
    assert.equal(await defaultHandlers.sm1(['analyze', 'not-a-story'], c.ctx), 64);
    assert.match(c.err, /neither a positive integer ID nor a valid URL/);
  });

  it('execute handler returns usage 64 for invalid arguments', async () => {
    const c = ctxFor(mkdtempSync(path.join(os.tmpdir(), 'gk-exe-')));
    assert.equal(await defaultHandlers.execute(['1', '2'], c.ctx), 64);
    assert.match(c.err, /Give exactly one story ID/);
  });

  it('publish and review handlers return usage 64 without a story', async () => {
    const c = ctxFor(mkdtempSync(path.join(os.tmpdir(), 'gk-pub-')));
    assert.equal(await defaultHandlers.publish([], c.ctx), 64);
    assert.equal(await defaultHandlers.review([], c.ctx), 64);
  });

  it('ado handler returns the same exit code as the ado:* script for the same input', async () => {
    const repo = mkdtempSync(path.join(os.tmpdir(), 'gk-ado-'));
    const c = ctxFor(repo);
    const viaGatekeeper = await defaultHandlers.ado(['list-suites'], { ...c.ctx, env: {} });
    const direct = await runAdoCli(['list-suites'], { out: () => {}, err: () => {} }, { env: {} });
    assert.equal(viaGatekeeper, direct);
    assert.notEqual(direct, 0, 'an unconfigured ADO target is an error, never a request');
  });
});

describe('gatekeeper keeps its option list in sync with the review/publish handler', () => {
  it('REVIEW_PUBLISH_VALUE_OPTIONS equals VALUE_OPTS of src/sm1/publish/cli.ts', () => {
    assert.deepEqual([...REVIEW_PUBLISH_VALUE_OPTIONS].sort(), [...VALUE_OPTS].sort());
  });
});
