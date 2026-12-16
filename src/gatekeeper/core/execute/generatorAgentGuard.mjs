#!/usr/bin/env node
/**
 * PreToolUse guard of the standalone Generator agent session (one agent, Playwright Test MCP, no ExecutionGateway; a copy of the Planner guard with the Generator's file and tool rules).
 *
 * It runs as a plain Node command that Claude Code starts for every tool call. The trusted parent writes a policy file and passes only its
 * path and SHA-256 (GK_PLANNER_GUARD_POLICY, GK_PLANNER_GUARD_SHA256: the names the shared `planner-agent` child-environment profile passes). Anything unexpected is denied: a missing or changed policy, an unknown tool,
 * malformed input. This is a technical control, not a model instruction, but it is a heuristic one: it sees tool arguments, not what a page does
 * when a control is activated. What it enforces is listed in the policy-decision function below; everything else stays a prompt rule.
 *
 * Decisions are logged (tool name and reason only, never argument values) to the policy's log file.
 */
import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import path from 'node:path';

const PREFIX = 'mcp__playwright-test__';
/**
 * Words in a control's name that mean it removes data. A control with such a word is allowed only when the approved cases or the person's
 * instructions (the policy's scopeText) contain the same word: the authority is the approved scenario, the word only tells the guard that
 * the control needs one. Settings, roles, permissions, administration, payment and bulk are not restrictions of this guard.
 */
export const DESTRUCTIVE_ELEMENT = /\b(delet\w*|remov\w*|discard\w*|purg\w*|destroy\w*|eras\w*|archiv\w*|deactivat\w*|revok\w*|terminat\w*|void\w*)\b/i;
/** Null when the control may be used; otherwise the reason. */
function outsideScope(policy, text) {
  const m = DESTRUCTIVE_ELEMENT.exec(String(text ?? ''));
  if (!m) return null;
  const stem = m[0].toLowerCase().slice(0, 5);
  return typeof policy.scopeText === 'string' && policy.scopeText.includes(stem) ? null : 'the control removes data and the approved cases do not call for it';
}
/** Fields of a form-fill call that may not be touched, or that carry a value that is not allowed to be typed; null when all are fine. */
function formProblem(policy, fields) {
  if (!Array.isArray(fields) || fields.length === 0 || fields.length > 40) return 'the form needs between 1 and 40 fields';
  for (const f of fields) {
    const name = f && typeof f.name === 'string' ? f.name : '';
    if (SECRET_ELEMENT.test(name)) return 'nothing is typed into a credential or secret field';
    const kind = f && typeof f.type === 'string' ? f.type : '';
    if (kind === 'checkbox' || kind === 'radio' || kind === 'combobox') { const why = outsideScope(policy, name); if (why) return why; continue; }
    if (typeof f.value !== 'string' || !policy.suppliedSha256.includes(sha(f.value.trim()))) return 'only supplied test data may be typed';
  }
  return null;
}
/** Words that mark a field as a credential or secret: nothing is ever typed into it. */
// The dedicated sign-in account (owner decision 2026-12-15): the guard knows only the hashes of the login ID and password. The password goes only into a password field, the login ID only into an account or e-mail field.
const PASSWORD_FIELD = /\b(password|passcode)\b/i;
const ACCOUNT_FIELD = /\b(e-?mail|account|user ?name|login( id)?|sign[- ]?in)\b/i;
export const SECRET_ELEMENT = /\b(password|passcode|passphrase|secret|token|api[ -]?key|credential\w*|otp|mfa|verification code)\b/i;
const SPEC_NAME = /^[a-z0-9][a-z0-9-]{0,60}\.spec\.ts$/;
const NAVIGATION_KEYS = new Set(['Tab', 'Shift+Tab', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown', 'Escape']);
const WITHHELD = new Set(['generator_write_test', 'test_run', 'test_list', 'test_debug', 'browser_take_screenshot', 'browser_console_messages', 'browser_network_requests', 'browser_evaluate', 'browser_run_code', 'browser_file_upload', 'browser_drag', 'browser_close', 'browser_resize', 'browser_install']);

const norm = (p) => { const r = path.resolve(String(p)); return process.platform === 'win32' ? r.toLowerCase() : r; };
const inside = (root, p) => { const a = norm(root); const b = norm(p); return b === a || b.startsWith(a.endsWith(path.sep) ? a : a + path.sep); };
const sha = (s) => createHash('sha256').update(String(s)).digest('hex');

/** Pure decision. `prior` is the number of earlier allowed calls. Returns { decision: 'allow' | 'deny', reason }. */
export function decide(policy, tool, input, prior, last = null) {
  const deny = (reason) => ({ decision: 'deny', reason });
  const allow = (reason, coords) => ({ decision: 'allow', reason: reason ?? tool, ...(coords ? { coords } : {}) });
  if (Date.parse(policy.expiresAt) < Date.now()) return deny('the guard policy has expired');
  if (prior >= policy.maxCalls) return deny('the call budget of this session is used up');
  const i = input && typeof input === 'object' ? input : {};

  // Files: read only the run workspace; write only flat spec files in the generated folder and the one omissions file. Nothing outside the workspace (the repository, .env, the guard policy, profiles).
  switch (tool) {
    case 'Read': return typeof i.file_path === 'string' && inside(policy.workspaceDir, i.file_path) ? allow() : deny('Read is limited to the run workspace');
    case 'Glob':
    case 'Grep': return i.path === undefined || (typeof i.path === 'string' && inside(policy.workspaceDir, i.path)) ? allow() : deny(`${tool} is limited to the run workspace`);
    case 'Write':
    case 'Edit': {
      if (typeof i.file_path !== 'string') return deny(`${tool} needs a file path`);
      if (norm(i.file_path) === norm(policy.omissionsFile)) return allow();
      const inGenerated = inside(policy.generatedDir, i.file_path) && norm(path.dirname(i.file_path)) === norm(policy.generatedDir) && SPEC_NAME.test(path.basename(i.file_path));
      return inGenerated ? allow() : deny(`${tool} is limited to flat spec files in the generated folder and the omissions file`);
    }
    case 'ToolSearch': return allow();
    default: break;
  }
  if (!tool.startsWith(PREFIX)) return deny(`${tool} is not a tool of this session`);
  const name = tool.slice(PREFIX.length);
  if (WITHHELD.has(name)) return deny(`${name} is withheld from the generator`);
  const element = typeof i.element === 'string' ? i.element : '';

  switch (name) {
    case 'generator_setup_page':
    case 'generator_read_log':
    case 'browser_generate_locator':
    case 'browser_snapshot':
    case 'browser_hover':
    case 'browser_navigate_back':
      return allow();
    case 'browser_wait_for': return allow();
    case 'browser_press_key': return typeof i.key === 'string' && i.key.length > 0 ? allow() : deny('a key is needed');
    case 'browser_tabs': return ['list', 'select', 'new', 'close'].includes(String(i.action)) ? allow() : deny('unknown tab action');
    case 'browser_navigate': {
      let url;
      try { url = new URL(String(i.url)); } catch { return deny('the address is not a valid URL'); }
      if (url.protocol !== 'https:') return deny('only https addresses are allowed');
      if (url.username || url.password) return deny('addresses with credentials are refused');
      return policy.allowedHosts.map((h) => String(h).toLowerCase()).includes(url.hostname.toLowerCase()) ? allow() : deny('navigation to this host is not permitted');
    }
    case 'browser_click': { const why = outsideScope(policy, element); return why ? deny(why) : allow(); }
    case 'browser_select_option': { if (SECRET_ELEMENT.test(element)) return deny('nothing is chosen in a credential or secret field'); const why = outsideScope(policy, element); return why ? deny(why) : allow(); }
    case 'browser_type': {
      const typed = typeof i.text === 'string' ? i.text.trim() : '';
      if (typed && policy.signInPasswordSha256 && sha(typed) === policy.signInPasswordSha256) return PASSWORD_FIELD.test(element) ? allow() : deny('the sign-in password is typed only into a password field');
      if (typed && policy.signInLoginSha256 && sha(typed) === policy.signInLoginSha256) return ACCOUNT_FIELD.test(element) && !SECRET_ELEMENT.test(element) ? allow() : deny('the sign-in account is typed only into an account or e-mail field');
      if (SECRET_ELEMENT.test(element)) return deny('nothing is typed into a credential or secret field');
      return typeof i.text === 'string' && policy.suppliedSha256.includes(sha(i.text.trim())) ? allow() : deny('only supplied test data may be typed');
    }
    case 'browser_handle_dialog': return i.promptText === undefined || (typeof i.promptText === 'string' && policy.suppliedSha256.includes(sha(i.promptText.trim()))) ? allow() : deny('only supplied test data may be typed');
    case 'browser_fill_form': { const why = formProblem(policy, i.fields); return why ? deny(why) : allow(); }
    // Coordinate (Vision) tools. Off unless the trusted parent enabled them in the policy; even then only move, a bounded same-line drag and a bounded wheel.
    // A click, mouse down and mouse up are never allowed: a blind coordinate press cannot be checked against the destructive-control rules. This is a
    // heuristic bound, not proof: a drag can still start a drag-and-drop in the page. Coordinates are logged for every decision.
    case 'browser_mouse_move_xy':
    case 'browser_mouse_drag_xy':
    case 'browser_mouse_wheel':
    case 'browser_mouse_click_xy':
    case 'browser_mouse_down':
    case 'browser_mouse_up':
      return decideVision(policy, name, i, last, deny, allow);
    default: return deny(`${name} has no generator rule`);
  }
}

const VISION_DENIED = new Set(['browser_mouse_click_xy', 'browser_mouse_down', 'browser_mouse_up']);
const inView = (v, x, y) => Number.isFinite(x) && Number.isFinite(y) && x >= 0 && y >= 0 && x < v.width && y < v.height;
/** The Vision tools' rules. Returns a decision; allowed decisions carry the coordinates for the log. */
function decideVision(policy, name, i, last, deny, allow) {
  const v = policy.vision;
  if (!v || v.enabled !== true) return deny('the coordinate (vision) tools are not enabled for this session');
  if (VISION_DENIED.has(name)) return deny(`${name} is not permitted: a coordinate press cannot be checked against the control rules`);
  const view = v.viewport;
  if (!view || !(view.width > 0) || !(view.height > 0)) return deny('the vision policy has no viewport');
  const num = (n) => typeof n === 'number' && Number.isFinite(n);
  if (name === 'browser_mouse_move_xy') {
    if (!num(i.x) || !num(i.y) || !inView(view, i.x, i.y)) return deny('the point is not inside the browser viewport');
    return allow(name, { x: i.x, y: i.y });
  }
  if (name === 'browser_mouse_wheel') {
    const dx = i.deltaX ?? 0; const dy = i.deltaY ?? 0;
    if (!num(dx) || !num(dy)) return deny('the wheel distance is not a number');
    if (Math.abs(dx) > v.maxWheel || Math.abs(dy) > v.maxWheel) return deny(`the wheel distance is limited to ${v.maxWheel}`);
    return allow(name, { deltaX: dx, deltaY: dy });
  }
  // browser_mouse_drag_xy
  const { startX, startY, endX, endY } = i;
  if (![startX, startY, endX, endY].every(num)) return deny('the drag needs numeric start and end points');
  if (!inView(view, startX, startY) || !inView(view, endX, endY)) return deny('the drag is not inside the browser viewport');
  const intent = typeof i.intent === 'string' ? i.intent.trim() : '';
  if (intent.length < 5) return deny('the drag must state its intent');
  { const why = outsideScope(policy, intent); if (why) return deny(why); }
  const coords = { startX, startY, endX, endY };
  if (!last || last.tool !== 'browser_mouse_move_xy' || !last.coords || Math.abs(last.coords.x - startX) > 2 || Math.abs(last.coords.y - startY) > 2) {
    return deny('a drag may only start at the point the mouse was just moved to; move there first');
  }
  const dx = Math.abs(endX - startX); const dy = Math.abs(endY - startY);
  if (dx < 4) return deny('the drag is too short to select text');
  if (dx > v.maxDragX || dy > v.maxDragY) return deny(`the drag is limited to ${v.maxDragX} px across and ${v.maxDragY} px up or down (one line of text)`);
  return allow(name, coords);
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
    let last = null;
    try { prior = readFileSync(policy.logFile, 'utf8').split(/\r?\n/).filter((l) => l.includes('"decision":"allow"')).length; } catch { prior = 0; }
    try { const allowed = readFileSync(policy.logFile, 'utf8').split(/\r?\n/).filter((l) => l.includes('"decision":"allow"')); if (allowed.length) { const e = JSON.parse(allowed[allowed.length - 1]); last = { tool: String(e.tool).replace(/^mcp__playwright-test__/, ''), coords: e.coords ?? null }; } } catch { last = null; }
    out = decide(policy, tool, event.tool_input ?? {}, prior, last);
  } catch (error) {
    out = { decision: 'deny', reason: `guard error: ${error.message}` };
  }
  if (logFile) {
    try { appendFileSync(logFile, `${JSON.stringify({ at: new Date().toISOString(), tool, decision: out.decision, reason: out.reason, ...(out.coords ? { coords: out.coords } : {}) })}\n`); } catch { /* best effort */ }
  }
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: out.decision, permissionDecisionReason: out.reason } }));
}

if (process.argv[1] && /generatorAgentGuard\.mjs$/.test(process.argv[1])) main();
