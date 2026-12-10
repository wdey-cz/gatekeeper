#!/usr/bin/env node
// SM1 publication write guard: a Claude Code PreToolUse hook for the write-scoped publication session.
//
// Fail-closed design (verified on Claude CLI 2.1.335):
// - The session runs with --permission-mode dontAsk and the MCP write tools are NOT in --allowedTools,
//   so the CLI denies them unless this hook explicitly returns permissionDecision "allow".
// - If this script crashes, cannot start or returns anything else, no "allow" is produced and the call
//   is denied. Explicit denials use exit code 2.
// - A write call is allowed only when its arguments exactly match one operation in the authorization
//   file (whose SHA-256 is pinned by the parent process) and that operation has not been used yet.
//
// Plain Node.js, no dependencies, so it runs without a TypeScript loader.
import { createHash } from 'node:crypto';
import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function deny(reason, log) {
  try { log?.({ decision: 'deny', reason }); } catch { /* ignore */ }
  process.stderr.write(`SM1 publication guard denied this call: ${reason}`);
  process.exit(2);
}

function allow(reason, log) {
  log({ decision: 'allow', reason });
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', permissionDecisionReason: reason } }));
  process.exit(0);
}

/** Removes null/undefined members (the model may pass explicit nulls for optional parameters). */
export function normalize(value) {
  if (Array.isArray(value)) return value.map(normalize);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] === null || value[key] === undefined) continue;
      out[key] = normalize(value[key]);
    }
    return out;
  }
  return value;
}

/** Exact structural equality; a digit-only string equals the same integer (ID parameters). */
export function sameValue(a, b) {
  if (typeof a === 'number' && typeof b === 'string' && /^\d+$/.test(b)) return a === Number(b);
  if (typeof b === 'number' && typeof a === 'string' && /^\d+$/.test(a)) return b === Number(a);
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => sameValue(x, b[i]));
  }
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    const ka = Object.keys(a).sort();
    const kb = Object.keys(b).sort();
    return ka.length === kb.length && ka.every((k, i) => k === kb[i] && sameValue(a[k], b[k]));
  }
  return a === b;
}

function main() {
  let log = null;
  try {
    const authFile = process.env.SM1_GUARD_AUTH_FILE;
    const authSha = process.env.SM1_GUARD_AUTH_SHA256;
    if (!authFile || !authSha) deny('no authorization file is configured for this session');
    const content = readFileSync(authFile, 'utf8');
    if (createHash('sha256').update(content, 'utf8').digest('hex') !== authSha) deny('the authorization file was modified');
    const auth = JSON.parse(content);
    const dir = path.dirname(authFile);
    const payload = JSON.parse(readFileSync(0, 'utf8'));
    const tool = String(payload.tool_name ?? '');
    const input = payload.tool_input ?? {};
    log = (entry) => appendFileSync(path.join(dir, 'guard-log.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), tool, toolUseId: payload.tool_use_id ?? null, ...entry })}\n`);

    if (Date.parse(auth.expiresAt) < Date.now()) deny('the authorization has expired', log);
    if (tool === 'StructuredOutput') { log({ decision: 'neutral', reason: 'result reporting' }); process.exit(0); }
    if (tool === 'ToolSearch') {
      const q = String(input.query ?? '');
      const names = q.startsWith('select:') ? q.slice(7).split(',').map((s) => s.trim()).filter(Boolean) : [];
      if (names.length > 0 && names.every((n) => auth.tools.includes(n))) { log({ decision: 'neutral', reason: 'loading an authorized tool schema' }); process.exit(0); }
      deny(`ToolSearch may only select the authorized tools (${auth.tools.join(', ')})`, log);
    }
    if (!auth.tools.includes(tool)) deny(`tool ${tool} is not authorized in this session`, log);

    const given = normalize(input);
    const candidates = auth.operations.filter((op) => op.tool === tool && sameValue(normalize(op.input), given));
    if (candidates.length === 0) deny('the arguments do not exactly match any authorized operation', log);
    mkdirSync(path.join(dir, 'consumed'), { recursive: true });
    for (const op of candidates) {
      try {
        // Exclusive create: each authorized operation can be used at most once, even across retries.
        closeSync(openSync(path.join(dir, 'consumed', `${op.opId}.used`), 'wx'));
        allow(`authorized operation ${op.opId}`, (e) => log({ ...e, opId: op.opId }));
      } catch (error) {
        if (error && error.code === 'EEXIST') continue;
        throw error;
      }
    }
    deny('every matching authorized operation has already been used', log);
  } catch (error) {
    deny(`guard error: ${error && error.message ? error.message : String(error)}`, log);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) main();
