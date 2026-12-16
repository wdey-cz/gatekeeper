// PreToolUse guard for SM1 browser discovery sessions. Runs with plain Node (type stripping), no imports
// from the project, so it starts fast and has no dependencies. Fail-closed: any error denies the call.
//
// Environment (non-secret): SM1_BROWSER_GUARD_POLICY (policy file path), SM1_BROWSER_GUARD_SHA256 (its hash).
import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';

interface Policy {
  expiresAt: string;
  logFile: string;
  allowedTools: string[];
  allowedHosts: string[];
  maxCalls: number;
  snapshotMaxDepth: number;
  /**
   * 'discovery' (default, Milestone 4A) or 'execution' (Milestone 4B.2). Execution sessions talk to the
   * trusted SM1 execution gateway, which inspects every target element and response; this hook is the
   * first, coarse layer: tools, hosts, budget, files, keys and the approved action ID of every call.
   */
  mode?: 'discovery' | 'execution';
  /** Execution: the action IDs of the approved plan entry (every call names one). */
  actionIds?: string[];
  /** Execution: approved actions that may type, fill, select or press Enter (TransientInput and approved writes). */
  inputActionIds?: string[];
  /**
   * Execution: exact placeholder tokens (<supplied:NAME>) of test data values an authorized reviewer supplied
   * for this attempt. Only browser_navigate may use one as its whole URL; the gateway substitutes the value
   * and validates the real URL against the approved application routes before anything is forwarded.
   */
  suppliedTokens?: string[];
}

interface Decision { decision: 'allow' | 'deny'; reason: string }

const PREFIX = 'mcp__playwright__';

/** Click and hover targets whose description suggests a data change, a session change or a download. */
export const RISKY_ELEMENT = /\b(save|submit|delete|remove|discard|assign|unassign|reassign|complete|finali[sz]e|sign(?!\s*in\b)|approve|reject|deny|send|create|add|new|update|edit|modify|upload|import|export|download|print|confirm|book|schedule|reschedule|cancel|close\s+(case|visit|chart)|archive|merge|reset|log\s*out|logout|sign\s*out|clear|apply|accept|decline|transfer|release|lock|unlock|claim|start\s+review|open\s+chart|patient|member\s+details?)\b/i;

const SAFE_KEYS = new Set(['Escape', 'Tab', 'Shift+Tab', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown']);

function hostAllowed(raw: unknown, hosts: string[]): boolean {
  if (typeof raw !== 'string') return false;
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && !u.username && !u.password && hosts.includes(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/** Session-changing controls: never allowed in any mode. */
export const SESSION_CONTROL = /\b(log\s*out|logout|sign\s*out|switch\s+account|change\s+password)\b/i;
const NAV_KEYS = SAFE_KEYS;

/** Execution mode: every call names an approved action; the gateway does the element-level checks. */
function decideExecution(policy: Policy, tool: string, input: Record<string, unknown>): Decision | null {
  const actionId = input.sm1ActionId;
  if (typeof actionId !== 'string' || !(policy.actionIds ?? []).includes(actionId)) return { decision: 'deny', reason: 'every browser call must name an approved action of this plan entry (sm1ActionId)' };
  const mayInput = (policy.inputActionIds ?? []).includes(actionId);
  switch (tool) {
    case 'browser_type':
    case 'browser_fill_form':
    case 'browser_select_option':
      return mayInput ? { decision: 'allow', reason: `${tool.slice(8)} for an approved input action (the gateway checks the target)` } : { decision: 'deny', reason: `${actionId} is not an approved input or write action` };
    case 'browser_press_key': {
      const key = String(input.key ?? '');
      if (NAV_KEYS.has(key)) return { decision: 'allow', reason: 'navigation key' };
      if (key === 'Enter' && mayInput) return { decision: 'allow', reason: 'Enter for an approved input action' };
      return { decision: 'deny', reason: 'only navigation keys, and Enter for approved input actions, are allowed' };
    }
    case 'browser_click':
    case 'browser_hover': {
      if (SESSION_CONTROL.test(String(input.element ?? ''))) return { decision: 'deny', reason: 'session controls (sign out, switch account) are never used' };
      if (tool === 'browser_click' && ((input.button !== undefined && input.button !== 'left') || (Array.isArray(input.modifiers) && input.modifiers.length))) return { decision: 'deny', reason: 'only plain left clicks are allowed' };
      return typeof input.target === 'string' && input.target ? { decision: 'allow', reason: `${tool.slice(8)} (the gateway inspects the target)` } : { decision: 'deny', reason: 'a target reference is required' };
    }
    case 'browser_select_text':
      // The gateway's own tool (execution stories only): it finds the exact text, drags the mouse and verifies the selection. The tool must be in the
      // run's allowed list (checked before this), and the call needs its target and the text.
      return typeof input.target === 'string' && input.target && typeof input.text === 'string' && input.text ? { decision: 'allow', reason: 'text selection (the gateway finds, drags and verifies it)' } : { decision: 'deny', reason: 'a target reference and the exact text are required' };
    case 'browser_take_screenshot':
      return { decision: 'allow', reason: 'screenshot stored by the gateway as evidence' };
    case 'browser_navigate':
      if (typeof input.url === 'string' && (policy.suppliedTokens ?? []).includes(input.url.replace(/^\\u003c/, '<'))) return { decision: 'allow', reason: 'supplied test data URL (the gateway substitutes and validates it)' };
      return null;
    default:
      return null;
  }
}

export function decide(policy: Policy, toolName: string, input: Record<string, unknown>, priorCalls: number, now = Date.now()): Decision {
  if (!(now < Date.parse(policy.expiresAt))) return { decision: 'deny', reason: 'the browser session authorization has expired' };
  if (policy.mode === 'execution' && toolName.startsWith(PREFIX)) {
    if (!policy.allowedTools.includes(toolName)) return { decision: 'deny', reason: `${toolName} is not allowed in test execution` };
    if (priorCalls >= policy.maxCalls) return { decision: 'deny', reason: `the browser tool call budget (${policy.maxCalls}) is used up` };
    if ('filename' in input) return { decision: 'deny', reason: 'writing tool output to files is not allowed (the gateway stores evidence)' };
    const d = decideExecution(policy, toolName.slice(PREFIX.length), input);
    if (d) return d;
  }
  if (toolName === 'StructuredOutput') return { decision: 'allow', reason: 'structured result' };
  if (toolName === 'ToolSearch') {
    const q = String(input.query ?? '');
    const names = q.startsWith('select:') ? q.slice(7).split(',').map((s) => s.trim()).filter(Boolean) : [];
    if (names.length && names.every((n) => policy.allowedTools.includes(n))) return { decision: 'allow', reason: 'loads allowed tools' };
    return { decision: 'deny', reason: 'ToolSearch is limited to "select:" of the allowed browser tools' };
  }
  if (!policy.allowedTools.includes(toolName)) return { decision: 'deny', reason: `${toolName} is not allowed in browser discovery` };
  if (priorCalls >= policy.maxCalls) return { decision: 'deny', reason: `the browser tool call budget (${policy.maxCalls}) is used up` };
  if ('filename' in input) return { decision: 'deny', reason: 'writing tool output to files is not allowed' };
  const tool = toolName.slice(PREFIX.length);
  switch (tool) {
    case 'browser_navigate':
      return hostAllowed(input.url, policy.allowedHosts) ? { decision: 'allow', reason: 'approved Devtest host' } : { decision: 'deny', reason: 'navigation is limited to the approved Devtest application hosts' };
    case 'browser_tabs': {
      const action = String(input.action ?? '');
      if (action === 'list' || action === 'select') return { decision: 'allow', reason: `tabs ${action}` };
      if (action === 'new') {
        if (input.isolatedContext !== undefined && input.isolatedContext !== 'default') return { decision: 'deny', reason: 'isolated contexts are not used' };
        return input.url === undefined || hostAllowed(input.url, policy.allowedHosts) ? { decision: 'allow', reason: 'new tab on an approved host' } : { decision: 'deny', reason: 'new tabs are limited to the approved Devtest hosts' };
      }
      return { decision: 'deny', reason: `tabs ${action} is reserved for the orchestrator` };
    }
    case 'browser_snapshot': {
      const depth = typeof input.depth === 'number' ? input.depth : null;
      if (input.target === undefined && (depth === null || depth > policy.snapshotMaxDepth)) {
        return { decision: 'deny', reason: `a whole-page snapshot needs depth <= ${policy.snapshotMaxDepth}; use a target (for example a navigation landmark) for detail` };
      }
      if (depth !== null && (depth < 1 || depth > policy.snapshotMaxDepth * 3)) return { decision: 'deny', reason: 'snapshot depth out of range' };
      return { decision: 'allow', reason: 'bounded snapshot' };
    }
    case 'browser_click':
    case 'browser_hover': {
      const element = String(input.element ?? '').trim();
      if (!element) return { decision: 'deny', reason: 'an element description is required' };
      if (RISKY_ELEMENT.test(element)) return { decision: 'deny', reason: 'the element looks like it could change data, the session or open patient-level content' };
      if (tool === 'browser_click' && (input.doubleClick === true || (input.button !== undefined && input.button !== 'left') || (Array.isArray(input.modifiers) && input.modifiers.length))) {
        return { decision: 'deny', reason: 'only plain left clicks are allowed' };
      }
      return { decision: 'allow', reason: `${tool.slice(8)} on a non-destructive element` };
    }
    case 'browser_press_key':
      return SAFE_KEYS.has(String(input.key ?? '')) ? { decision: 'allow', reason: 'navigation key' } : { decision: 'deny', reason: 'only navigation keys (Escape, Tab, arrows) are allowed' };
    case 'browser_console_messages':
      return ['error', 'warning'].includes(String(input.level ?? '')) ? { decision: 'allow', reason: 'console errors and warnings' } : { decision: 'deny', reason: 'only error and warning console levels are read' };
    case 'browser_network_requests':
      return input.static === false ? { decision: 'allow', reason: 'request list without static resources' } : { decision: 'deny', reason: 'static must be false' };
    case 'browser_navigate_back':
    case 'browser_wait_for':
      return { decision: 'allow', reason: tool };
    default:
      return { decision: 'deny', reason: `${tool} has no browser discovery rule` };
  }
}

function main(): void {
  let out: Decision = { decision: 'deny', reason: 'guard error' };
  let tool = 'unknown';
  let logFile: string | null = null;
  try {
    const policyFile = process.env.SM1_BROWSER_GUARD_POLICY;
    const expected = process.env.SM1_BROWSER_GUARD_SHA256;
    if (!policyFile || !expected) throw new Error('guard configuration missing');
    const raw = readFileSync(policyFile, 'utf8');
    if (createHash('sha256').update(raw).digest('hex') !== expected) throw new Error('policy file changed');
    const policy = JSON.parse(raw) as Policy;
    logFile = policy.logFile;
    const event = JSON.parse(readFileSync(0, 'utf8')) as { tool_name?: string; tool_input?: Record<string, unknown> };
    tool = String(event.tool_name ?? '');
    let prior = 0;
    try { prior = readFileSync(policy.logFile, 'utf8').split(/\r?\n/).filter((l) => l.includes('"decision":"allow"') && l.includes(PREFIX)).length; } catch { prior = 0; }
    out = decide(policy, tool, event.tool_input ?? {}, prior);
  } catch (error) {
    out = { decision: 'deny', reason: `guard error: ${(error as Error).message}` };
  }
  if (logFile) {
    // Log the decision only; argument values (URLs with identifiers, element names) are not recorded.
    try { appendFileSync(logFile, `${JSON.stringify({ at: new Date().toISOString(), tool, decision: out.decision, reason: out.reason })}\n`); } catch { /* logging is best effort */ }
  }
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: out.decision, permissionDecisionReason: out.reason } }));
}

if (process.argv[1] && /browserGuard\.ts$/.test(process.argv[1])) main();
