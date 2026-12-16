import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { killTree } from '../browser/mcpServer';
import { closeBrowserOverCdp, EdgeSessionError, startEdgeSession, type EdgeSessionOptions } from '../execute/edgeSession';

/**
 * Edge's own shutdown, tested with a stand-in process (a small Node script that opens its "debugging address" file like a browser does and exits
 * only when told to) and mocked close and kill functions. No browser is started. Nothing here proves that a real Edge keeps a sign-in across a close:
 * that depends on Edge and the profile, and these tests only prove that the close is asked for first and the kill is a time-out fallback.
 */

const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const BROWSER = `
const fs = require('fs'); const path = require('path');
const dir = process.argv.find((a) => a.startsWith('--user-data-dir=')).slice('--user-data-dir='.length);
if (!process.env.FAKE_NO_PORT) fs.writeFileSync(path.join(dir, 'DevToolsActivePort'), '51234\\n/devtools/browser/x');
setInterval(() => { if (fs.existsSync(path.join(dir, 'close-now'))) process.exit(0); }, 30);
`;

function fixture(extra: Partial<EdgeSessionOptions> = {}, env: Record<string, string> = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gk-edge-test-'));
  const calls = { closed: [] as string[], killed: [] as Array<number | undefined> };
  const opts: EdgeSessionOptions = {
    profileDir: dir, headless: true, executable: process.execPath, prefixArgs: ['-e', BROWSER, '--'], readyTimeoutMs: 5000,
    env: { ...process.env, ...env }, probe: async () => true,
    closeBrowser: async (endpoint) => { calls.closed.push(endpoint); writeFileSync(path.join(dir, 'close-now'), 'x'); },
    kill: (pid) => { calls.killed.push(pid); killTree(pid); },
    closeGraceMs: 4000,
    ...extra,
  };
  return { dir, calls, opts, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

describe('Edge session shutdown (stand-in process, mocked close and kill)', () => {
  it('asks the browser to close itself first, waits for it to exit, and does not kill it', async () => {
    const f = fixture();
    try {
      const s = await startEdgeSession(f.opts);
      assert.equal(s.endpoint, 'http://127.0.0.1:51234');
      assert.ok(alive(s.pid) && !s.exited());
      assert.equal(await s.stop(), 'graceful');
      assert.deepEqual(f.calls.closed, ['http://127.0.0.1:51234'], 'asked to close once, at its own loopback address');
      assert.deepEqual(f.calls.killed, [], 'the process tree is not killed when it exits by itself');
      assert.equal(s.exited(), true);
      assert.equal(alive(s.pid), false);
      assert.equal(existsSync(path.join(f.dir, 'DevToolsActivePort')), false, 'the address file is removed');
    } finally { f.cleanup(); }
  });

  it('kills the process tree only after the grace period when the browser does not close, and says so', async () => {
    const f = fixture({ closeGraceMs: 400, closeBrowser: async (e) => { f.calls.closed.push(e); /* the browser ignores the request */ } });
    try {
      const s = await startEdgeSession(f.opts);
      const t0 = Date.now();
      assert.equal(await s.stop(), 'killed');
      assert.ok(Date.now() - t0 >= 350, 'the close had its full grace period before the kill');
      assert.equal(f.calls.closed.length, 1);
      assert.deepEqual(f.calls.killed, [s.pid]);
      assert.equal(alive(s.pid), false);
    } finally { f.cleanup(); }
  });

  it('falls back to the kill when the close request itself fails', async () => {
    const f = fixture({ closeGraceMs: 300, closeBrowser: async () => { throw new Error('no debugging socket'); } });
    try {
      const s = await startEdgeSession(f.opts);
      assert.equal(await s.stop(), 'killed');
      assert.deepEqual(f.calls.killed, [s.pid]);
      assert.equal(alive(s.pid), false);
    } finally { f.cleanup(); }
  });

  it('stop is idempotent: a second call returns the same outcome and asks to close only once', async () => {
    const f = fixture();
    try {
      const s = await startEdgeSession(f.opts);
      const [a, b] = await Promise.all([s.stop(), s.stop()]);
      assert.deepEqual([a, b], ['graceful', 'graceful']);
      assert.equal(await s.stop(), 'graceful');
      assert.equal(f.calls.closed.length, 1);
      assert.equal(f.calls.killed.length, 0);
    } finally { f.cleanup(); }
  });

  it('reports a browser that has already exited, without asking it to close or killing anything', async () => {
    const f = fixture();
    try {
      const s = await startEdgeSession(f.opts);
      writeFileSync(path.join(f.dir, 'close-now'), 'x'); // the browser quits by itself (the user closed the window)
      for (let i = 0; i < 100 && !s.exited(); i++) await sleep(50);
      assert.equal(s.exited(), true);
      assert.equal(await s.stop(), 'already-exited');
      assert.deepEqual([f.calls.closed.length, f.calls.killed.length], [0, 0]);
    } finally { f.cleanup(); }
  });

  it('ends a browser that never opened its debugging address without asking it to close, and reports a start failure', async () => {
    const f = fixture({ readyTimeoutMs: 700 }, { FAKE_NO_PORT: '1' });
    try {
      await assert.rejects(startEdgeSession(f.opts), (e: unknown) => e instanceof EdgeSessionError && /debugging address/.test(e.message));
      assert.equal(f.calls.closed.length, 0, 'there is no debugging address to close through');
      assert.equal(f.calls.killed.length, 1);
    } finally { f.cleanup(); }
  });

  it('closes a browser whose debugging address does not answer, then reports the start failure', async () => {
    const f = fixture({ probe: async () => false, closeGraceMs: 2000 });
    try {
      await assert.rejects(startEdgeSession(f.opts), /did not answer/);
      assert.equal(f.calls.closed.length, 1, 'the browser is closed through its address first');
      assert.equal(f.calls.killed.length, 0);
    } finally { f.cleanup(); }
  });
});

describe('closing over the debugging socket', () => {
  const serve = async (body: unknown): Promise<{ url: string; stop: () => void }> => {
    const server = http.createServer((_q, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, stop: () => server.close() };
  };

  it('never connects to a socket that is not on the browser\'s own loopback address', async () => {
    for (const ws of ['ws://evil.example.com:9222/devtools/browser/x', 'ws://127.0.0.1:1/devtools/browser/x', 'wss://127.0.0.1/devtools/browser/x', '']) {
      const s = await serve({ webSocketDebuggerUrl: ws });
      try { await assert.rejects(closeBrowserOverCdp(s.url), (e: unknown) => e instanceof EdgeSessionError && /loopback debugging socket/.test(e.message)); } finally { s.stop(); }
    }
    const none = await serve({});
    try { await assert.rejects(closeBrowserOverCdp(none.url), EdgeSessionError); } finally { none.stop(); }
  });
});
