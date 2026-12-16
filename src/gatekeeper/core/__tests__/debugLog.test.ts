import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { DebugLog, maskDebugText } from '../execute/debugLog';

let dir: string;
beforeEach(() => { dir = mkdtempSync(path.join(os.tmpdir(), 'gk-debuglog-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });
const lines = (name: string): Array<Record<string, unknown>> => readFileSync(path.join(dir, 'debug', `${name}.log`), 'utf8').trim().split('\n').map((l) => JSON.parse(l));

describe('debug logs of the Playwright workflow', () => {
  it('appends one JSON line per entry under debug/<name>.log and never rewrites earlier lines', () => {
    const log = new DebugLog(dir, 'planner', undefined, () => new Date('2026-12-14T10:00:00Z'));
    log.write('first', { a: 1 });
    log.write('second', 'text', 'warn');
    const l = lines('planner');
    assert.equal(l.length, 2);
    assert.equal(l[0].t, '2026-12-14T10:00:00.000Z');
    assert.equal(l[0].event, 'first');
    assert.deepEqual(JSON.parse(l[0].text as string), { a: 1 });
    assert.equal(l[1].level, 'warn');
    new DebugLog(dir, 'planner').write('third');
    assert.equal(lines('planner').length, 3, 'a new writer appends');
    assert.deepEqual(readdirSync(path.join(dir, 'debug')), ['planner.log']);
  });

  it('removes supplied values through the redaction and masks credentials and e-mail addresses', () => {
    const log = new DebugLog(dir, 'generator', (t) => t.split('975179093').join('<Visit ID>'));
    log.write('prompt 975179093', { visit: 'id 975179093', user: 'a.b@example.com', password: 'hunter2hunter2', auth: 'Bearer abcdefghijklmnop' });
    const raw = readFileSync(path.join(dir, 'debug', 'generator.log'), 'utf8');
    for (const secret of ['975179093', 'a.b@example.com', 'hunter2hunter2', 'abcdefghijklmnop']) assert.ok(!raw.includes(secret), `${secret} must not be written`);
    assert.ok(raw.includes('<Visit ID>'));
    assert.match(maskDebugText('token=abc123def'), /token=<hidden>/);
  });

  it('bounds an entry and the file, and says so', () => {
    const log = new DebugLog(dir, 'runner');
    log.write('big', 'x'.repeat(200_000));
    const e = lines('runner')[0];
    assert.equal(e.truncated, true);
    assert.ok((e.text as string).length <= 60_000);
    for (let i = 0; i < 200; i++) log.write('fill', 'y'.repeat(59_000));
    const all = lines('runner');
    assert.equal(all.at(-1)!.event, 'debug log full; later entries are not recorded');
    const size = readFileSync(path.join(dir, 'debug', 'runner.log')).length;
    assert.ok(size < 9 * 1024 * 1024);
    log.write('after', 'ignored');
    assert.equal(lines('runner').at(-1)!.event, 'debug log full; later entries are not recorded');
  });

  it('writes the Planner agent trace to the single file debug/planner_mc_debug.log and refuses any other name', () => {
    const log = new DebugLog(dir, 'planner_mc_debug');
    log.write('tool-call', { seq: 1 });
    log.write('guard', { decision: 'allow' });
    assert.deepEqual(readdirSync(path.join(dir, 'debug')), ['planner_mc_debug.log']);
    assert.deepEqual(lines('planner_mc_debug').map((l) => l.event), ['tool-call', 'guard']);
    new DebugLog(dir, 'planner_mc_debug/guard' as never).write('no');
    assert.deepEqual(readdirSync(path.join(dir, 'debug')), ['planner_mc_debug.log']);
  });

  it('never throws when the folder cannot be written, and writes only inside the execution folder', () => {
    writeFileSync(path.join(dir, 'debug'), 'a file where the folder should be');
    assert.doesNotThrow(() => new DebugLog(dir, 'planner').write('blocked', 'x'));
    const outside = mkdtempSync(path.join(os.tmpdir(), 'gk-debuglog-out-'));
    try {
      assert.doesNotThrow(() => new DebugLog(dir, '../escape' as never).write('x', 'y'));
      assert.equal(existsSync(path.join(dir, 'escape.log')), false);
      assert.deepEqual(readdirSync(outside), []);
    } finally { rmSync(outside, { recursive: true, force: true }); }
  });
});
