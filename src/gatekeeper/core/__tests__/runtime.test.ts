import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { runClaude, type ClaudeRunRequest } from '../runtime/claude';
import { ExecutableNotFoundError, resolveClaudeExecutable } from '../runtime/executable';
import { readSpill } from '../runtime/spill';

const FAKE = path.join(__dirname, 'fixtures', 'fake-claude.mjs');

function request(scenario: string, extra: Partial<ClaudeRunRequest> = {}): ClaudeRunRequest {
  return {
    executable: process.execPath,
    executablePrefixArgs: [FAKE, `--fake-scenario=${scenario}`],
    cwd: process.cwd(),
    prompt: 'synthetic prompt',
    appendSystemPrompt: 'synthetic system prompt',
    jsonSchema: { type: 'object' },
    model: 'opus',
    timeoutMs: 10_000,
    maxBudgetUsd: 1,
    maxMcpOutputTokens: 50_000,
    baseEnv: { ...process.env, ANTHROPIC_API_KEY: 'sk-test-should-be-stripped' },
    ...extra,
  };
}

describe('runClaude with a fake CLI process', () => {
  it('collects tool calls and structured output on success', async () => {
    const out = await runClaude(request('success'));
    assert.equal(out.ok, true, out.failure?.message ?? 'expected success');
    assert.equal(out.toolCalls.length, 1);
    assert.equal(out.toolCalls[0].name, 'mcp__claude_ai_Azure_DevOps_Standard__wit_work_item');
    assert.match(out.toolCalls[0].resultText ?? '', /"id":1001/);
    assert.deepEqual(out.result?.structuredOutput, { promptChars: 'synthetic prompt'.length });
  });

  it('strips API keys, forces blocking connector load and passes read-only flags', async () => {
    const out = await runClaude(request('env', {
      baseEnv: { ...process.env, ANTHROPIC_API_KEY: 'sk-test', ADO_PAT: 'pat-test-value', MY_SERVICE_PAT: 'x', SYSTEM_ACCESSTOKEN: 'y' },
    }));
    const so = out.result?.structuredOutput as { apiKeyPresent: boolean; patPresent: boolean; nonBlocking: string; maxMcp: string; argv: string[] };
    assert.equal(so.apiKeyPresent, false);
    assert.equal(so.patPresent, false, 'Azure DevOps PATs are never inherited by Claude sessions');
    assert.ok(!so.argv.join(' ').includes('pat-test-value'));
    assert.equal(so.nonBlocking, '0');
    assert.equal(so.maxMcp, '50000');
    const argv = so.argv;
    assert.ok(argv.includes('-p'));
    assert.equal(argv[argv.indexOf('--permission-mode') + 1], 'dontAsk');
    assert.equal(argv[argv.indexOf('--setting-sources') + 1], 'project');
    assert.equal(argv[argv.indexOf('--tools') + 1], 'ToolSearch');
    assert.ok(!argv.includes('--dangerously-skip-permissions'));
    assert.match(argv[argv.indexOf('--disallowedTools') + 1], /wit_work_item_write/);
  });

  it('runs tool-less passes with no MCP servers, no ADO tools and a raised output limit', async () => {
    const { MCP_CONNECTION_NONBLOCKING: _a, MAX_MCP_OUTPUT_TOKENS: _b, ...cleanEnv } = process.env;
    const out = await runClaude(request('env', { toolProfile: 'none', maxOutputTokens: 64000, baseEnv: cleanEnv }));
    const so = out.result?.structuredOutput as { nonBlocking?: string; maxMcp?: string; maxOut: string; argv: string[] };
    assert.equal(so.nonBlocking, undefined);
    assert.equal(so.maxMcp, undefined);
    assert.equal(so.maxOut, '64000');
    const argv = so.argv;
    assert.equal(argv[argv.indexOf('--tools') + 1], '');
    assert.ok(argv.includes('--strict-mcp-config'));
    assert.ok(!argv.includes('--allowedTools'));
    assert.ok(!argv.some((a) => a.includes('mcp__')), 'no ADO tool names are passed to a tool-less session');
    const ok = await runClaude(request('toolless', { toolProfile: 'none' }));
    assert.equal(ok.ok, true, ok.failure?.message ?? 'expected success');
  });

  it('aborts a tool-less pass that exposes any tool besides StructuredOutput', async () => {
    const out = await runClaude(request('toolless-exposed', { toolProfile: 'none' }));
    assert.equal(out.failure?.kind, 'guard-violation');
    assert.match(out.failure?.message ?? '', /Bash/);
  });

  it('reads a persisted tool result during the session, before the CLI deletes it', async () => {
    const configDir = mkdtempSync(path.join(os.tmpdir(), 'sm1-cfg-'));
    const out = await runClaude(request('persisted', {
      claudeConfigDir: configDir,
      baseEnv: { ...process.env, CLAUDE_CONFIG_DIR: configDir },
    }));
    assert.equal(out.ok, true, out.failure?.message ?? 'expected success');
    assert.equal(existsSync(path.join(configDir, 'projects', 'p', 'session')), false, 'fake CLI removed its session folder');
    assert.deepEqual(out.toolCalls[0].spill, { path: path.join(configDir, 'projects', 'p', 'session', 'tool-results', 'mcp-big.txt'), read: true, error: null });
    assert.match(out.toolCalls[0].resultText ?? '', /^\{"items":\[\{"id":50/);
  });

  it('rejects malformed stream output', async () => {
    const out = await runClaude(request('malformed'));
    assert.equal(out.ok, false);
    assert.equal(out.failure?.kind, 'malformed-output');
  });

  it('aborts when a write tool is exposed', async () => {
    const out = await runClaude(request('write-tool-exposed'));
    assert.equal(out.failure?.kind, 'guard-violation');
    assert.match(out.failure?.message ?? '', /wit_work_item_write/);
    assert.ok(out.process.durationMs < 5000, 'process should be killed before it finishes');
  });

  it('aborts when the agent calls a tool outside the allowlist', async () => {
    const out = await runClaude(request('denied-tool'));
    assert.equal(out.failure?.kind, 'guard-violation');
    assert.match(out.failure?.message ?? '', /Bash/);
  });

  it('reports an unavailable connector', async () => {
    const out = await runClaude(request('connector-down'));
    assert.equal(out.failure?.kind, 'connector-unavailable');
    assert.match(out.failure?.message ?? '', /needs-auth/);
  });

  it('terminates and reports a timeout', async () => {
    const out = await runClaude(request('timeout', { timeoutMs: 1500 }));
    assert.equal(out.failure?.kind, 'timeout');
    assert.equal(out.process.timedOut, true);
    assert.ok(out.process.durationMs < 10_000);
  });

  it('classifies budget stops and API usage errors', async () => {
    assert.equal((await runClaude(request('budget'))).failure?.kind, 'budget-exceeded');
    const usage = await runClaude(request('usage-limit'));
    assert.equal(usage.failure?.kind, 'agent-error');
    assert.match(usage.failure?.message ?? '', /429/);
  });

  it('fails when structured output is missing or the CLI exits non-zero', async () => {
    assert.equal((await runClaude(request('no-structured'))).failure?.kind, 'missing-structured-output');
    const exit = await runClaude(request('exit-nonzero'));
    assert.equal(exit.failure?.kind, 'cli-exit');
    assert.match(exit.stderrTail, /boom/);
  });

  it('reports a spawn error for a missing executable', async () => {
    const out = await runClaude(request('success', { executable: path.join(os.tmpdir(), 'no-such-claude.exe'), executablePrefixArgs: [] }));
    assert.equal(out.failure?.kind, 'spawn-error');
  });
});

describe('resolveClaudeExecutable', () => {
  it('resolves the native exe behind a Windows npm shim', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'sm1-exe-'));
    const bin = path.join(dir, 'node_modules', '@anthropic-ai', 'claude-code', 'bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(path.join(dir, 'claude.cmd'), '@echo off');
    writeFileSync(path.join(bin, 'claude.exe'), '');
    assert.equal(resolveClaudeExecutable(undefined, { PATH: dir }, 'win32'), path.join(bin, 'claude.exe'));
  });

  it('falls back to the native installer location in the user profile, after PATH and never before an override', () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'sm1-home-'));
    const local = path.join(home, '.local', 'bin');
    mkdirSync(local, { recursive: true });
    writeFileSync(path.join(local, 'claude.exe'), '');
    const empty = mkdtempSync(path.join(os.tmpdir(), 'sm1-exe-'));
    assert.equal(resolveClaudeExecutable(undefined, { PATH: empty, USERPROFILE: home }, 'win32'), path.join(local, 'claude.exe'));
    const onPath = mkdtempSync(path.join(os.tmpdir(), 'sm1-exe-'));
    writeFileSync(path.join(onPath, 'claude.exe'), '');
    assert.equal(resolveClaudeExecutable(undefined, { PATH: onPath, USERPROFILE: home }, 'win32'), path.join(onPath, 'claude.exe'), 'PATH comes first');
    const override = path.join(onPath, 'claude.exe');
    assert.equal(resolveClaudeExecutable(override, { PATH: empty, USERPROFILE: home }, 'win32'), override, 'an explicit setting wins');
    assert.throws(() => resolveClaudeExecutable(undefined, { PATH: empty, USERPROFILE: 'relative\\home' }, 'win32'), ExecutableNotFoundError, 'only an absolute profile path');
  });

  it('refuses a shell shim override and missing executables', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'sm1-exe-'));
    const shim = path.join(dir, 'claude.cmd');
    writeFileSync(shim, '@echo off');
    assert.throws(() => resolveClaudeExecutable(shim, {}, 'win32'), ExecutableNotFoundError);
    assert.throws(() => resolveClaudeExecutable(undefined, { PATH: dir }, 'win32'), ExecutableNotFoundError);
  });
});

describe('readSpill', () => {
  const configDir = mkdtempSync(path.join(os.tmpdir(), 'sm1-cfg-'));
  const results = path.join(configDir, 'projects', 'p1', 'session', 'tool-results');
  mkdirSync(results, { recursive: true });
  const inside = path.join(results, 'mcp-out.txt');
  writeFileSync(inside, '{"items":[]}');
  const outsideDir = mkdtempSync(path.join(os.tmpdir(), 'sm1-out-'));
  const outside = path.join(outsideDir, 'secret.txt');
  writeFileSync(outside, 'nope');
  const notice = (p: string): string => `Error: result (63,000 characters across 1 line) exceeds maximum allowed tokens. Output has been saved to ${p}.\nFormat: Plain text`;

  it('reads spill files inside the tool-results directory', () => {
    const s = readSpill(notice(inside), configDir);
    assert.equal(s.spilled, true);
    assert.equal(s.content, '{"items":[]}');
  });

  it('refuses spill paths outside the Claude tool-results directory', () => {
    const s = readSpill(notice(outside), configDir);
    assert.equal(s.spilled, true);
    assert.equal(s.content, null);
    assert.match(s.error ?? '', /outside/);
  });

  it('understands the headless <persisted-output> notice and unwraps content blocks', () => {
    writeFileSync(inside, JSON.stringify([{ type: 'text', text: '{"a":' }, { type: 'text', text: '1}' }]));
    const s = readSpill(`<persisted-output>\nOutput too large (56.2KB). Full output saved to: ${inside}\n\nPreview (first 2KB):\n[{`, configDir);
    assert.equal(s.content, '{"a":1}');
    writeFileSync(inside, JSON.stringify([{ type: 'text', text: '{"b":2}' }], null, 2));
    assert.equal(readSpill(`Output too large (1KB). Full output saved to: ${inside}`, configDir).content, '{"b":2}');
    writeFileSync(inside, '[{"id":1,"fields":{}}]');
    assert.equal(readSpill(`Output too large (1KB). Full output saved to: ${inside}`, configDir).content, '[{"id":1,"fields":{}}]');
  });

  it('ignores normal results', () => {
    assert.equal(readSpill('{"id":1}', configDir).spilled, false);
  });
});
