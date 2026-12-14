#!/usr/bin/env node
/**
 * PreToolUse guard of the standalone Planner agent session (one agent, Playwright Test MCP, no ExecutionGateway).
 *
 * It runs as a plain Node command that Claude Code starts for every tool call. The trusted parent writes a policy file and passes only its
 * path and SHA-256 (GK_PLANNER_GUARD_POLICY, GK_PLANNER_GUARD_SHA256). Anything unexpected is denied: a missing or changed policy, an unknown tool,
 * malformed input. This is a technical control, not a model instruction, but it is a heuristic one: it sees tool arguments, not what a page does
 * when a control is activated. What it enforces is listed in the policy-decision function below; everything else stays a prompt rule.
 *
 * Decisions are logged (tool name and reason only, never argument values) to the policy's log file.
 */
import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import path from 'node:path';

const PREFIX = 'mcp__playwright-test__';
/** Words in an element description that mark a control as destructive, bulk, configuration or payment related (heuristic, deliberately broad). */
export const DESTRUCTIVE_ELEMENT = /\b(delet\w*|remov\w*|discard\w*|purg\w*|destroy\w*|eras\w*|bulk|archiv\w*|deactivat\w*|revok\w*|terminat\w*|void\w*|pay(ment)?|checkout|configur\w*|settings?|administrat\w*|admin|permissions?|roles?)\b/i;
/** Words that mark a field as a credential or secret: nothing is ever typed into it. */
export const SECRET_ELEMENT = /\b(password|passcode|passphrase|secret|token|api[ -]?key|credential\w*|otp|mfa|verification code)\b/i;
const NAVIGATION_KEYS = new Set(['Tab', 'Shift+Tab', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown', 'Escape']);
const WITHHELD = new Set(['browser_take_screenshot', 'browser_console_messages', 'browser_network_requests', 'browser_evaluate', 'browser_run_code', 'browser_file_upload', 'browser_drag', 'browser_handle_dialog', 'browser_close', 'browser_resize', 'browser_install', 'browser_fill_form']);

const norm = (p) => { const r = path.resolve(String(p)); return process.platform === 'win32' ? r.toLowerCase() : r; };
const inside = (root, p) => { const a = norm(root); const b = norm(p); return b === a || b.startsWith(a.endsWith(path.sep) ? a : a + path.sep); };
const sha = (s) => createHash('sha256').update(String(s)).digest('hex');

/** Pure decision. `prior` is the number of earlier allowed calls. Returns { decision: 'allow' | 'deny', reason }. */
export function decide(policy, tool, input, prior) {
  const deny = (reason) => ({ decision: 'deny', reason });
  const allow = (reason) => ({ decision: 'allow', reason: reason ?? tool });
  if (Date.parse(policy.expiresAt) < Date.now()) return deny('the guard policy has expired');
  if (prior >= policy.maxCalls) return deny('the call budget of this session is used up');
  const i = input && typeof input === 'object' ? input : {};

  // Files: read only the run workspace, write only the one plan file. Nothing outside the workspace (the repository, .env, the guard policy, profiles).
  switch (tool) {
    case 'Read': return typeof i.file_path === 'string' && inside(policy.workspaceDir, i.file_path) ? allow() : deny('Read is limited to the run workspace');
    case 'Glob':
    case 'Grep': return i.path === undefined || (typeof i.path === 'string' && inside(policy.workspaceDir, i.path)) ? allow() : deny(`${tool} is limited to the run workspace`);
    case 'Write':
    case 'Edit': return typeof i.file_path === 'string' && norm(i.file_path) === norm(policy.planFile) ? allow() : deny(`${tool} is limited to the plan file`);
    case 'ToolSearch': return allow();
    default: break;
  }
  if (!tool.startsWith(PREFIX)) return deny(`${tool} is not a tool of this session`);
  const name = tool.slice(PREFIX.length);
  if (WITHHELD.has(name)) return deny(`${name} is withheld from the planner`);
  const element = typeof i.element === 'string' ? i.element : '';

  switch (name) {
    case 'planner_setup_page':
    case 'browser_snapshot':
    case 'browser_hover':
    case 'browser_navigate_back':
      return allow();
    case 'browser_wait_for': return typeof i.time === 'number' && i.time > 30 ? deny('wait_for is limited to 30 seconds') : allow();
    case 'browser_press_key': return NAVIGATION_KEYS.has(String(i.key)) ? allow() : deny('only navigation keys may be pressed (never Enter: it can submit)');
    case 'browser_tabs': return ['list', 'select'].includes(String(i.action)) ? allow() : deny('tabs may only be listed or selected');
    case 'browser_navigate': {
      let url;
      try { url = new URL(String(i.url)); } catch { return deny('the address is not a valid URL'); }
      if (url.protocol !== 'https:') return deny('only https addresses are allowed');
      if (url.username || url.password) return deny('addresses with credentials are refused');
      return policy.allowedHosts.map((h) => String(h).toLowerCase()).includes(url.hostname.toLowerCase()) ? allow() : deny('navigation to this host is not permitted');
    }
    case 'browser_click':
      if (DESTRUCTIVE_ELEMENT.test(element)) return deny('the control looks destructive, bulk, configuration or payment related');
      return allow();
    case 'browser_select_option':
      if (DESTRUCTIVE_ELEMENT.test(element) || SECRET_ELEMENT.test(element)) return deny('the field is not one the planner may change');
      return allow();
    case 'browser_type': {
      if (SECRET_ELEMENT.test(element)) return deny('nothing is typed into a credential or secret field');
      if (DESTRUCTIVE_ELEMENT.test(element)) return deny('the field is not one the planner may change');
      if (i.submit === true) return deny('typing may not submit');
      return typeof i.text === 'string' && policy.suppliedSha256.includes(sha(i.text.trim())) ? allow() : deny('only supplied test data may be typed');
    }
    default: return deny(`${name} has no planner rule`);
  }
}

function main() {
  let out = { decision: 'deny', reason: 'guard error' };
  let tool = 'unknown';
  let logFile = null;
  try {
    const policyFile = process.env.GK_PLANNER_GUARD_POLICY;
    const expected = process.env.GK_PLANNER_GUARD_SHA256;
    if (!policyFile || !expected) throw new Error('guard configuration missing');
    const raw = readFileSync(policyFile, 'utf8');
    if (sha(raw) !== expected) throw new Error('policy file changed');
    const policy = JSON.parse(raw);
    logFile = policy.logFile;
    const event = JSON.parse(readFileSync(0, 'utf8'));
    tool = String(event.tool_name ?? '');
    let prior = 0;
    try { prior = readFileSync(policy.logFile, 'utf8').split(/\r?\n/).filter((l) => l.includes('"decision":"allow"')).length; } catch { prior = 0; }
    out = decide(policy, tool, event.tool_input ?? {}, prior);
  } catch (error) {
    out = { decision: 'deny', reason: `guard error: ${error.message}` };
  }
  if (logFile) {
    try { appendFileSync(logFile, `${JSON.stringify({ at: new Date().toISOString(), tool, decision: out.decision, reason: out.reason })}\n`); } catch { /* best effort */ }
  }
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: out.decision, permissionDecisionReason: out.reason } }));
}

if (process.argv[1] && /plannerAgentGuard\.mjs$/.test(process.argv[1])) main();
