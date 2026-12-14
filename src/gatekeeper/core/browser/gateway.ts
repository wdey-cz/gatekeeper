import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { locateUrl, navigationAllowed, type EnvironmentPolicy, type SyntheticEnvironment, type UrlLocation } from './environments';
import { SESSION_CONTROL } from './guard/browserGuard';
import { McpError, type McpCallResult, type McpTool } from './mcpClient';
import { parsePage, parseTabs, safeLocation } from './observe';

/**
 * Trusted SM1 execution gateway (Milestone 4B.2). A local MCP endpoint that the Claude execution session
 * uses instead of Playwright MCP. It forwards only approved operations to the shared Playwright MCP
 * client and enforces authorization at the browser operation boundary:
 *
 * - every call names an approved action of the plan entry (sm1ActionId);
 * - the current page is checked before and after each call: content from outside the approved
 *   environment (identity providers, other environments, external sites) never reaches the agent;
 * - the real target element of every click, hover, type, select and fill is inspected locally (role and
 *   accessible name from a targeted snapshot), never only the model's description;
 * - persistent writes are allowed only for approved write actions; an ambiguous result marks the action
 *   uncertain and it is never replayed; destructive controls need an approved Delete action;
 * - password fields, session controls and credentials are never touched; responses are scrubbed of
 *   credentials, tokens, e-mail addresses and the configured SSO account;
 * - evidence (snapshots, console, network metadata, screenshots) is stored by the gateway itself, under
 *   IDs the agent can cite; the agent cannot write files.
 *
 * It is not a browser manager: the Playwright MCP server, profile, lock and sign-in checkpoint are reused.
 */

export type GatewayActionKind = 'Navigation' | 'Read' | 'TransientInput' | 'Create' | 'Update' | 'StateChange' | 'Delete' | 'Unknown';

export interface GatewayAction {
  actionId: string;
  kind: GatewayActionKind;
  description: string;
  /** Approved for execution now (case approval for read-only actions, explicit approval for writes). */
  approved: boolean;
  /** Approved Delete actions only (the 4B.1 exceptional authorization). */
  destructiveApproved: boolean;
  isCleanup: boolean;
  /** Test data names this action uses (plan dataRefs); a supplied value is substituted only for these. */
  dataRefs?: string[];
}

/** Tools exposed to execution sessions (each call is still checked by the PreToolUse guard and here). */
export const EXECUTION_TOOL_NAMES = [
  'browser_navigate', 'browser_navigate_back', 'browser_snapshot', 'browser_click', 'browser_hover', 'browser_press_key', 'browser_wait_for',
  'browser_tabs', 'browser_console_messages', 'browser_network_requests', 'browser_type', 'browser_fill_form', 'browser_select_option', 'browser_take_screenshot',
] as const;

/** Never exposed: scripting, unsafe code, uploads, drag and drop, request payloads, page text search, native dialogs, browser-level changes. */
export const EXECUTION_WITHHELD_NAMES = [
  'browser_evaluate', 'browser_run_code_unsafe', 'browser_file_upload', 'browser_drop', 'browser_drag', 'browser_network_request',
  'browser_find', 'browser_handle_dialog', 'browser_close', 'browser_resize', 'browser_emulate_media',
] as const;

/**
 * The one tool the gateway itself provides, for story runs only: select an exact piece of text with a real mouse drag. It is not an upstream tool.
 * The agent names a snapshot reference and the exact text; the gateway finds the text's position with its own fixed script (the agent never
 * supplies code), checks that nothing covers it and that it is not inside a control, drags the mouse across it, and verifies the browser's selection.
 */
export const STORY_SELECT_TEXT_TOOL = 'browser_select_text';
export const SELECT_TEXT_MIN = 2;
export const SELECT_TEXT_MAX = 200;
export const SELECT_TEXT_MAX_OCCURRENCE = 20;

/** The fixed script that finds the text's position inside the target element. It returns coordinates and a status only, never page content. */
export function selectionRangeScript(text: string, occurrence: number): string {
  return `(element) => {
  const needle = ${JSON.stringify(text)};
  const wanted = ${Math.trunc(occurrence)};
  const nodes = []; let full = '';
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) { const n = walker.currentNode; const v = n.nodeValue || ''; if (!v) continue; nodes.push({ n: n, start: full.length, end: full.length + v.length }); full += v; }
  const hits = []; let at = full.indexOf(needle);
  while (at >= 0 && hits.length < 50) { hits.push(at); at = full.indexOf(needle, at + needle.length); }
  if (hits.length === 0) return { status: 'missing', count: 0 };
  if (wanted === 0 && hits.length > 1) return { status: 'ambiguous', count: hits.length };
  if (wanted > hits.length) return { status: 'missing', count: hits.length };
  const from = hits[(wanted || 1) - 1]; const to = from + needle.length;
  const a = nodes.find((x) => from >= x.start && from < x.end);
  const b = nodes.find((x) => to > x.start && to <= x.end);
  if (!a || !b) return { status: 'missing', count: hits.length };
  element.scrollIntoView({ block: 'center', inline: 'nearest' });
  const range = document.createRange();
  range.setStart(a.n, from - a.start); range.setEnd(b.n, to - b.start);
  const rects = Array.from(range.getClientRects()).filter((r) => r.width > 0 && r.height > 0);
  if (rects.length === 0) return { status: 'hidden', count: hits.length };
  const first = rects[0]; const last = rects[rects.length - 1];
  const sx = Math.round(first.left + 1); const sy = Math.round(first.top + first.height / 2);
  const ex = Math.round(last.right - 1); const ey = Math.round(last.top + last.height / 2);
  if (sx < 0 || sy < 0 || ex > window.innerWidth || ey > window.innerHeight) return { status: 'offscreen' };
  if (rects.length === 1 && ex - sx < 2) return { status: 'short' };
  const control = 'button,a,input,select,textarea,summary,label,[role="button"],[role="link"],[role="menuitem"],[role="tab"],[role="checkbox"],[role="switch"],[role="option"],[role="radio"],[contenteditable]';
  const points = [[sx, sy], [ex, ey]];
  for (const p of points) {
    const hit = document.elementFromPoint(p[0], p[1]);
    if (!hit || !element.contains(hit)) return { status: 'covered' };
    if (hit.closest(control)) return { status: 'control' };
  }
  return { status: 'ok', startX: sx, startY: sy, endX: ex, endY: ey, count: hits.length, occurrence: wanted || 1 };
}`;
}

/** The fixed script that compares the browser's current selection with the requested text. It returns a verdict, a length and, for a failure message, the first 40 characters. */
export function selectionCheckScript(text: string): string {
  return `() => {
  const norm = (s) => s.replace(/\\s+/g, ' ').trim();
  const sel = window.getSelection();
  const s = sel ? sel.toString() : '';
  return { equal: norm(s) === norm(${JSON.stringify(text)}), length: s.length, preview: s.slice(0, 40) };
}`;
}

/** The first JSON object in the "Result" part of a Playwright MCP response, or null. */
export function parseScriptResult(t: string): Record<string, unknown> | null {
  const parts = t.split(/^### /m);
  const part = parts.find((p) => /^Result\b/.test(p)) ?? t;
  const a = part.indexOf('{');
  const b = part.lastIndexOf('}');
  if (a < 0 || b < a) return null;
  try {
    const v = JSON.parse(part.slice(a, b + 1)) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch { return null; }
}

const NAV_KEYS = new Set(['Escape', 'Tab', 'Shift+Tab', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown']);
const READ_KINDS: GatewayActionKind[] = ['Navigation', 'Read', 'TransientInput'];
const WRITE_KINDS: GatewayActionKind[] = ['Create', 'Update', 'StateChange'];

/** Controls that delete or discard data. */
export const DESTRUCTIVE_CONTROL = /\b(delete|remove|discard|purge|erase|void)\b/i;
/** Controls that may persist a business change (not exhaustive: unclear controls are refused, see below). */
export const PERSISTENT_CONTROL = /\b(save|submit|assign|unassign|reassign|complete|finali[sz]e|sign(?!\s*in\b)|approve|reject|deny|send|create|add|new|update|edit|modify|upload|import|book|schedule|reschedule|cancel\s+\w+|close\s+(case|visit|chart|review)|archive|merge|transfer|release|lock|unlock|claim|start\s+review|accept|decline|publish|confirm|link\s+as\s+evidence|link|unlink|mark|flag|pin|unpin|star|follow|unfollow|subscribe|attach|detach|tag|comment|reply|post|share|move|copy|duplicate|restore|retry|run|execute|generate|recalculate|sync|set\s+status|resolve|reopen|enable|disable|settings?|preferences)\b/i;
/** Search and display-filter controls (exact names): not a persistent write, but they need a TransientInput (or write) action. */
export const TRANSIENT_CONTROL = /^(search|go|find|apply|apply filters?|filter|filters|reset|reset filters?|clear|clear (search|filters?)|sort( by)?[\w\s]{0,30})$/i;
/** Dismissing, paging and expanding controls (exact names): safe for every approved action. */
export const DISPLAY_CONTROL = /^(ok|close|cancel|done|dismiss|got it|refresh|next|previous|next page[\w\s]{0,40}|previous page[\w\s]{0,40}|first page|last page|page \d+|expand[\w\s]{0,30}|collapse[\w\s]{0,30}|show (more|less|all)|more|back|back to app)$/i;
const INPUT_ROLES = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton', 'listbox']);
const CREDENTIAL_FIELD = /\b(password|passcode|pin|secret|token|otp|one[- ]time|verification code|security code|api key)\b/i;
const NAVIGATIONAL_ROLES = new Set(['link', 'tab', 'menuitem', 'menuitemradio', 'menuitemcheckbox', 'treeitem', 'row', 'cell', 'gridcell', 'listitem', 'option', 'heading', 'img', 'generic', 'text', 'paragraph', 'navigation', 'region', 'article', 'columnheader', 'rowheader']);

export interface InspectedElement { role: string; name: string; disabled: boolean }

/** Parses the first node of a targeted snapshot: `- button "Save" [ref=e12]` (Playwright MCP 0.0.86). */
export function parseElement(snapshotText: string): InspectedElement | null {
  for (const line of snapshotText.split(/\r?\n/)) {
    const m = /^\s*-\s+([a-z]+)(?:\s+"((?:[^"\\]|\\.)*)")?([^\n]*)$/.exec(line);
    if (m && !/^(Page|Ran|Result|Snapshot)/.test(m[1])) return { role: m[1], name: (m[2] ?? '').replace(/\\"/g, '"'), disabled: /\[disabled\]/.test(m[3] ?? '') };
  }
  return null;
}

// ------------------------------------------------------------------ story mode (Execute): ownership of the target record

/** Story mode: one browser session follows the saved execution story. The steps are trace labels only; they never authorize anything. */
export interface StoryStep { order: number; dataRefs: string[] }
export const storyStepId = (order: number): string => `STEP-${order}`;

interface SnapNode { indent: number; role: string; name: string; ref: string | null; line: string }
/** Parses a Playwright MCP page snapshot into its outline. Lines that are not outline items are ignored. */
export function parseSnapshotTree(snapshot: string): SnapNode[] {
  const nodes: SnapNode[] = [];
  for (const line of snapshot.split(/\r?\n/)) {
    const m = /^(\s*)-\s+([A-Za-z]+)(?:\s+"((?:[^"\\]|\\.)*)")?/.exec(line);
    if (!m) continue;
    nodes.push({ indent: m[1].length, role: m[2].toLowerCase(), name: (m[3] ?? '').replace(/\\"/g, '"'), ref: /\[ref=([A-Za-z0-9_-]+)\]/.exec(line)?.[1] ?? null, line });
  }
  return nodes;
}

/** The containers that can be one record's own context. A plain group, table or the page itself is never one. */
const RECORD_CONTEXT_ROLES = new Set(['row', 'listitem', 'article', 'dialog', 'alertdialog', 'form', 'region', 'tabpanel']);

/**
 * The text of the nearest record context around a target: the target itself when it is one, else its nearest enclosing row, list item, article,
 * dialog, form, region or tab panel. Null when the target is not in the snapshot or has no such context (ownership is then not established).
 */
export function recordContextText(snapshot: string, ref: string): string | null {
  const nodes = parseSnapshotTree(snapshot);
  const i = nodes.findIndex((n) => n.ref === ref);
  if (i < 0) return null;
  let c = RECORD_CONTEXT_ROLES.has(nodes[i].role) ? i : -1;
  if (c < 0) {
    let need = nodes[i].indent;
    for (let j = i - 1; j >= 0; j -= 1) {
      if (nodes[j].indent < need) { need = nodes[j].indent; if (RECORD_CONTEXT_ROLES.has(nodes[j].role)) { c = j; break; } }
    }
  }
  if (c < 0) return null;
  const lines = [nodes[c].line];
  for (let j = c + 1; j < nodes.length && nodes[j].indent > nodes[c].indent; j += 1) lines.push(nodes[j].line);
  return lines.join('\n');
}

/** Whether a reference is on the page at all (a control of the bound review needs no enclosing record). */
export function inSnapshot(snapshot: string, ref: string): boolean {
  return parseSnapshotTree(snapshot).some((n) => n.ref === ref);
}

/**
 * The exact strings that identify a supplied test data item on the page: its whole value, and the identifier of each "Label: value" part. Only
 * identifying strings count (a digit, or at least 8 characters); a short or generic value establishes nothing. Never a part of a word.
 */
export function ownershipTokens(value: string): string[] {
  const v = value.trim();
  const out = new Set<string>();
  const identifying = (t: string): boolean => t.length >= 3 && (/\d/.test(t) || t.length >= 8);
  if (identifying(v)) out.add(v);
  for (const m of v.matchAll(/(?:^|\s)[A-Za-z][A-Za-z ]{1,30}:\s*([A-Za-z0-9][A-Za-z0-9._-]*)/g)) if (identifying(m[1])) out.add(m[1]);
  return [...out];
}

/** The token as a whole string (not inside a longer letter or digit run), case-sensitive. */
export function containsToken(corpus: string, token: string): boolean {
  if (!token) return false;
  return new RegExp(`(?<![A-Za-z0-9])${token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9])`).test(corpus);
}

/** Identifier-like strings (four or more characters with a digit) shown on a page. */
export function identityTokens(snapshot: string): Set<string> {
  return new Set([...snapshot.matchAll(/[A-Za-z0-9][A-Za-z0-9._-]{3,}/g)].map((m) => m[0]).filter((t) => /\d/.test(t)));
}

/** A control that opens a review from its search result card. */
const OPENS_REVIEW = /\bstart\s+review\b/i;
/** The most reviews one execution can bind to the supplied test data. */
export const MAX_BOUND_REVIEWS = 20;
/** After a Start Review click the browser URL is read up to this many times, this many milliseconds apart, waiting for the review page. */
export const BIND_ATTEMPTS = 3;
export const BIND_POLL_MS = 500;
/**
 * The identity of an opened review: the page path and its `reviewId` query parameter, only for a page of an approved application. Null for any other
 * page, a missing or malformed id, or anything else. It is read from the browser's own URL, never from a call argument.
 */
export function reviewKey(url: string | null, kind: string): string | null {
  if (!url || kind !== 'app') return null;
  try {
    const u = new URL(url);
    const id = u.searchParams.get('reviewId');
    return id && /^[A-Za-z0-9-]{8,64}$/.test(id) ? `${u.pathname.replace(/\/+$/, '')}?reviewId=${id}` : null;
  } catch { return null; }
}

/** What a control would do, judged from its actual role and accessible name. */
export type ControlEffect = 'session' | 'destructive' | 'persistent' | 'transient' | 'navigational' | 'unclear';
export function controlEffect(el: InspectedElement): ControlEffect {
  const name = el.name.trim().replace(/\s+/g, ' ');
  if (SESSION_CONTROL.test(name)) return 'session';
  if (DISPLAY_CONTROL.test(name)) return 'navigational';
  if (TRANSIENT_CONTROL.test(name)) return 'transient';
  if (DESTRUCTIVE_CONTROL.test(name)) return 'destructive';
  if (PERSISTENT_CONTROL.test(name)) return 'persistent';
  if (INPUT_ROLES.has(el.role)) return 'transient';
  // Toggles and choices can persist a setting; their effect is not clear from the name alone.
  if (['checkbox', 'switch', 'radio', 'menuitemcheckbox', 'menuitemradio', 'slider'].includes(el.role)) return 'unclear';
  if (!name) return el.role === 'link' || el.role === 'tab' ? 'navigational' : 'unclear';
  if (NAVIGATIONAL_ROLES.has(el.role) || el.role === 'button' || el.role === 'menu' || el.role === 'menubar') return 'navigational';
  return 'unclear';
}

/** Removes credentials, tokens, session secrets, e-mail addresses and the SSO account from page text. Synthetic record values stay. */
export function scrubCredentials(text: string, literals: readonly string[] = []): string {
  let s = text;
  for (const lit of literals) if (lit) s = s.replace(new RegExp(lit.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '<sso-account>');
  return s
    .replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '<token>')
    .replace(/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi, '$1 <token>')
    .replace(/\b(cookie|set-cookie|authorization|x-csrf-token|x-xsrf-token)\s*[:=]\s*[^\n]+/gi, '$1: <redacted>')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '<email>')
    .replace(/([?&#](?:code|state|nonce|id_token|access_token|refresh_token|session_state|client_info|login_hint|token|ticket|sig|signature|SAMLRequest|SAMLResponse|RelayState)=)[^&#\s)"'\]]+/gi, '$1<redacted>')
    .replace(/\b[0-9a-f]{32,}\b/gi, '<token>');
}

export interface GatewayEvent {
  at: string;
  seq: number;
  actionId: string | null;
  tool: string;
  decision: 'allow' | 'deny' | 'withheld' | 'error';
  reason: string;
  /** Origin and path with identifiers masked; never page content. */
  page: string | null;
  title: string | null;
  evidenceId: string | null;
  effect?: ControlEffect;
}

export interface EvidenceInput { type: 'snapshot' | 'console' | 'network' | 'screenshot' | 'page-state'; actionId: string | null; text?: string; sourceFile?: string; note: string }

export interface GatewayHooks {
  /** Persists evidence before it is cited; returns its ID. */
  saveEvidence: (e: EvidenceInput) => string;
  onEvent: (e: GatewayEvent) => void;
  /**
   * Called when the browser shows a sign-in page (identity provider or application login): the trusted
   * checkpoint signs in again automatically (one attempt per case). Returns true when authentication is restored.
   */
  authCheckpoint: (reason: string) => Promise<boolean>;
  /** Screenshot file written by Playwright MCP for a gateway-chosen file name (absolute path or null). */
  locateScreenshot: (fileName: string) => string | null;
  /**
   * The execution log (Execute, stage L1). When present, every call is recorded before it is forwarded (begin) and completed with what the
   * gateway observed (end); calls are then handled one at a time. If begin throws, the call is not forwarded.
   */
  onAction?: ActionSink;
}

export type ActionTypeName = 'navigation' | 'inspection' | 'interaction' | 'input' | 'create' | 'update' | 'state-change' | 'delete' | 'unknown';
export interface ActionCapture { capture: 'captured' | 'failed' | 'unavailable' | 'not_applicable'; evidenceId: string | null; reason: string | null }
/**
 * Where the time of one call went: the whole handling, the one forwarded browser action (including Playwright's own navigation wait), the gateway's
 * own checks (tabs, element inspection, page snapshots), and its own waiting. `browserCalls` counts every upstream browser call, the action included.
 */
export interface CallTiming { totalMs: number; actionMs: number; checksMs: number; waitMs: number; browserCalls: number }
export interface ActionSink {
  begin: (i: { tool: string; actionId: string | null; actionType: ActionTypeName; details: Record<string, unknown> }) => number;
  end: (handle: number, r: {
    status: 'succeeded' | 'failed' | 'denied' | 'withheld'; page: string | null; target: { role: string | null; name: string | null } | null;
    dataChange: { classified: 'none' | 'transient' | 'persistent' | 'destructive' | 'unclear' | 'unknown'; observed: 'page-changed' | 'no-change-observed' | 'not-observable' | 'not-checked' };
    before: ActionCapture; after: ActionCapture; evidenceId: string | null; reason: string | null; error: string | null;
    /** Durations of this call in milliseconds (numbers only), measured with the gateway's clock. */
    timing?: CallTiming;
  }) => void;
}

/** What one call did, collected while it is handled. */
interface CallTrace {
  decision: GatewayEvent['decision'] | null; reason: string | null; page: string | null; evidenceId: string | null; effect: ControlEffect | null;
  target: { role: string | null; name: string | null } | null; write: boolean;
  timing: { actionMs: number; checksMs: number; waitMs: number; browserCalls: number };
  before: ActionCapture; after: ActionCapture; observed: 'page-changed' | 'no-change-observed' | 'not-observable' | 'not-checked'; error: string | null;
}
const NO_CAPTURE: ActionCapture = { capture: 'not_applicable', evidenceId: null, reason: null };

export interface GatewayUpstream {
  callTool: (name: string, args?: Record<string, unknown>, timeoutMs?: number) => Promise<McpCallResult>;
  listTools: () => Promise<McpTool[]>;
}

export interface GatewayOptions {
  environment: SyntheticEnvironment;
  policy: EnvironmentPolicy;
  localCaseId: string;
  actions: GatewayAction[];
  maxCalls: number;
  snapshotMaxDepth: number;
  literals: string[];
  /** Per-call timeout for forwarded operations. */
  timeoutMs: number;
  /**
   * Test data values an authorized reviewer supplied for this attempt (already validated by the engine).
   * The session names them only as <supplied:NAME>; the gateway substitutes the value in the calls of
   * actions that list NAME in dataRefs and masks the value in every response it returns.
   */
  supplied?: Array<{ name: string; value: string }>;
  /**
   * Story mode (Execute): calls name a step of the saved execution story (STEP-n) instead of an approved plan action, and there are no per-action
   * approvals. Permission comes only from the data: read-only effects are allowed on any data; a create, edit, update or delete is allowed only when
   * the target's own record context shows an exact identifier of the supplied test data, or of a record created in this execution. Otherwise the
   * call is refused (fail closed). A step number or a test case approval never authorizes a write.
   */
  story?: {
    steps: StoryStep[]; /** Offer the gateway-owned browser_select_text tool (needs the server's vision capability). */ selectText?: boolean;
    /** Exploration (the Playwright planner): a control that deletes or discards data is refused even on a record the supplied test data owns. Off for story execution. */
    noDestructive?: boolean;
  };
}

/** <supplied:NAME>, also as written from the JSON-escaped prompt (<supplied:NAME>). */
const SUPPLIED_TOKEN = /(?:<|\\u003c)supplied:([^<>\\]{1,120})>/g;

export interface GatewayState {
  calls: number;
  denials: Array<{ tool: string; actionId: string | null; reason: string }>;
  evidenceIds: string[];
  /** Actions with a data-changing interaction (performed = response received; uncertain = ambiguous result). */
  writes: Record<string, 'performed' | 'uncertain'>;
  authInterruptions: number;
  authFailed: boolean;
  boundaryViolations: number;
  staleReferences: number;
}

const WRITE_TYPE: Partial<Record<GatewayActionKind, ActionTypeName>> = { Create: 'create', Update: 'update', StateChange: 'state-change', Delete: 'delete' };
/** The logged operation type: from the tool, and for a click or key press under an approved write action, that action's kind. */
function actionTypeOf(tool: string, action: GatewayAction | undefined): ActionTypeName {
  if (tool === 'browser_navigate' || tool === 'browser_navigate_back') return 'navigation';
  if (tool === 'browser_snapshot' || tool === 'browser_console_messages' || tool === 'browser_network_requests' || tool === 'browser_take_screenshot' || tool === 'browser_wait_for' || tool === 'browser_tabs') return 'inspection';
  if (tool === 'browser_type' || tool === 'browser_fill_form' || tool === 'browser_select_option') return 'input';
  if (tool === 'browser_click' || tool === 'browser_press_key') return (action && WRITE_TYPE[action.kind]) || 'interaction';
  if (tool === 'browser_hover') return 'interaction';
  return 'unknown';
}

/**
 * A redacted summary of the call arguments for the log. Typed text is never recorded, only the names of supplied-value tokens (the model never
 * holds the values). The argument object here is the model's own, before substitution.
 */
function summarizeArgs(args: Record<string, unknown>): Record<string, string | number | boolean | null | string[]> {
  const d: Record<string, string | number | boolean | null | string[]> = {};
  const str = (v: unknown, max = 200): string | null => (typeof v === 'string' ? v.slice(0, max) : null);
  if (args.url !== undefined) { const u = str(args.url, 500); d.url = u === null ? null : /(?:<|\\u003c)supplied:/.test(u) ? str(u.replace(/\\u003c/g, '<'), 200) : (safeLocation(u) ?? 'not a valid URL'); }
  if (args.target !== undefined) d.ref = str(args.target, 24);
  if (args.element !== undefined) d.element = str(args.element);
  if (args.key !== undefined) d.key = str(args.key, 40);
  if (args.text !== undefined) {
    d.typed = true;
    const names = [...String(args.text).matchAll(SUPPLIED_TOKEN)].map((m) => m[1]);
    if (names.length) d.suppliedTokens = names;
  }
  if (Array.isArray(args.fields)) {
    d.fieldCount = args.fields.length;
    const names = args.fields.flatMap((f) => [...String((f as Record<string, unknown>)?.value ?? '').matchAll(SUPPLIED_TOKEN)].map((m) => m[1]));
    if (names.length) d.suppliedTokens = names;
  }
  if (Array.isArray(args.values)) d.valueCount = args.values.length;
  for (const k of ['submit', 'doubleClick', 'static']) if (typeof args[k] === 'boolean') d[k] = args[k] as boolean;
  for (const k of ['depth', 'time']) if (typeof args[k] === 'number') d[k] = args[k] as number;
  for (const k of ['action', 'level', 'button']) if (typeof args[k] === 'string') d[k] = str(args[k], 40);
  return d;
}
const normalizedHash = (t: string): string => createHash('sha256').update(t.replace(/\[ref=[A-Za-z0-9_-]+\]/g, '').replace(/\s+/g, ' ').trim(), 'utf8').digest('hex');

const text = (t: string, isError = false): McpCallResult => ({ isError, content: [{ type: 'text', text: t }], text: t });

export class ExecutionGateway {
  readonly state: GatewayState = { calls: 0, denials: [], evidenceIds: [], writes: {}, authInterruptions: 0, authFailed: false, boundaryViolations: 0, staleReferences: 0 };
  private seq = 0;
  private shots = 0;
  private readonly actions: Map<string, GatewayAction>;
  private toolCache: McpTool[] | null = null;
  private trace: CallTrace | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  /** Identifiers of records whose creation was observed in this execution (story mode). */
  private readonly created = new Set<string>();
  /** Reviews opened from a record the supplied test data owns, as "path?reviewId=…". In memory, one execution only (see `reviewKey`). */
  private readonly boundReviews = new Set<string>();

  constructor(private readonly upstream: GatewayUpstream, private readonly opts: GatewayOptions, private readonly hooks: GatewayHooks, private readonly now: () => Date = () => new Date()) {
    this.actions = new Map(opts.story
      ? opts.story.steps.map((st): [string, GatewayAction] => [storyStepId(st.order), { actionId: storyStepId(st.order), kind: 'Read', description: `story step ${st.order}`, approved: true, destructiveApproved: false, isCleanup: false, dataRefs: st.dataRefs }])
      : opts.actions.map((a) => [a.actionId, a]));
  }

  /** Upstream tool definitions for the exposed tools, each with a required sm1ActionId parameter. */
  async tools(): Promise<McpTool[]> {
    if (this.toolCache) return this.toolCache;
    const upstream = await this.upstream.listTools();
    this.toolCache = upstream.filter((t) => (EXECUTION_TOOL_NAMES as readonly string[]).includes(t.name)).map((t) => {
      const schema = (t.inputSchema ?? { type: 'object', properties: {} }) as { type?: string; properties?: Record<string, unknown>; required?: string[] };
      const properties = { ...(schema.properties ?? {}) };
      delete properties.filename;
      return {
        name: t.name, title: t.title, annotations: t.annotations,
        description: `${t.description ?? ''} [SM1: ${this.opts.story ? 'name the execution story step this call implements in sm1ActionId, for example STEP-12. It is a trace label only.' : 'name the approved plan action this call implements in sm1ActionId.'}]`.trim(),
        inputSchema: {
          ...schema, type: 'object',
          properties: { ...properties, sm1ActionId: { type: 'string', description: this.opts.story ? 'The story step this call implements, for example STEP-12 (a trace label only).' : 'ID of the approved plan action this call implements, for example TC-001-A02.' } },
          required: [...new Set([...(schema.required ?? []).filter((r) => r !== 'filename'), 'sm1ActionId'])],
        },
      };
    });
    const names = new Set(upstream.map((t) => t.name));
    if (this.opts.story?.selectText && names.has('browser_evaluate') && names.has('browser_mouse_drag_xy')) {
      this.toolCache.push({
        name: STORY_SELECT_TEXT_TOOL, title: 'Select text', annotations: { readOnlyHint: false },
        description: `Select an exact piece of text inside one element with a real mouse drag, for example to choose a span in a text editor. Give the element's reference from a snapshot, the exact text (${SELECT_TEXT_MIN}-${SELECT_TEXT_MAX} characters) and, when the text occurs more than once in the element, which occurrence (1-${SELECT_TEXT_MAX_OCCURRENCE}). The gateway refuses when the text is missing or ambiguous, covered, off screen or inside a control, and verifies the selection afterwards. It selects only: saving is a separate click. [SM1: name the execution story step in sm1ActionId, for example STEP-12. It is a trace label only.]`,
        inputSchema: {
          type: 'object',
          properties: {
            target: { type: 'string', description: 'Exact element reference from the page snapshot that contains the text.' },
            text: { type: 'string', description: 'The exact text to select, as it appears in that element.' },
            occurrence: { type: 'integer', minimum: 1, maximum: SELECT_TEXT_MAX_OCCURRENCE, description: 'Which occurrence of the text, counting from 1. Required when the text appears more than once.' },
            sm1ActionId: { type: 'string', description: 'The story step this call implements, for example STEP-12 (a trace label only).' },
          },
          required: ['target', 'text', 'sm1ActionId'],
        },
      });
    }
    return this.toolCache;
  }

  /**
   * Replaces <supplied:NAME> tokens in the call arguments with the supplied values. Refused (a reason string)
   * when NAME has no supplied value or the action does not list NAME in its dataRefs.
   */
  private substitute(args: Record<string, unknown>, action: GatewayAction): Record<string, unknown> | string {
    const supplied = this.opts.supplied ?? [];
    let problem: string | null = null;
    const walk = (v: unknown): unknown => {
      if (typeof v === 'string') return v.replace(SUPPLIED_TOKEN, (m, n: string) => {
        const x = supplied.find((s) => s.name === n);
        if (!x) { problem ??= `"${n}" has no supplied value in this attempt`; return m; }
        if (!(action.dataRefs ?? []).includes(n)) { problem ??= `${action.actionId} does not use the test data "${n}" (dataRefs)`; return m; }
        return x.value;
      });
      if (Array.isArray(v)) return v.map(walk);
      if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, walk(x)]));
      return v;
    };
    const out = walk(args) as Record<string, unknown>;
    return problem ?? out;
  }

  /** Masks supplied values (longest first) in text returned to the session or recorded. */
  private mask(t: string): string {
    let s = t;
    for (const x of [...(this.opts.supplied ?? [])].sort((a, b) => b.value.length - a.value.length)) if (x.value) s = s.split(x.value).join(`<supplied:${x.name}>`);
    return s;
  }

  private event(e: Omit<GatewayEvent, 'at' | 'seq'>): void {
    this.hooks.onEvent({ at: this.now().toISOString(), seq: ++this.seq, ...e });
    const t = this.trace;
    if (t) { t.decision = e.decision; t.reason = e.reason; t.page = e.page ?? t.page; if (e.evidenceId) t.evidenceId = e.evidenceId; if (e.effect) t.effect = e.effect; if (e.decision === 'error') t.error = e.reason; }
  }

  private deny(tool: string, actionId: string | null, reason: string, page: string | null = null): McpCallResult {
    this.state.denials.push({ tool, actionId, reason });
    this.event({ actionId, tool, decision: 'deny', reason, page, title: null, evidenceId: null });
    return text(`SM1 gateway refused this call: ${reason}`, true);
  }

  /** An upstream browser call, timed for the current call's trace (the forwarded action apart from the gateway's own checks). */
  private async timed(name: string, args: Record<string, unknown>, timeoutMs?: number, action = false): Promise<McpCallResult> {
    const t0 = this.now().getTime();
    try { return await this.upstream.callTool(name, args, timeoutMs); } finally {
      const t = this.trace;
      if (t) { const ms = Math.max(0, this.now().getTime() - t0); t.timing.browserCalls += 1; if (action) t.timing.actionMs += ms; else t.timing.checksMs += ms; }
    }
  }

  private async where(): Promise<{ url: string | null; title: string | null; loc: UrlLocation }> {
    const r = await this.timed('browser_tabs', { action: 'list' }, this.opts.timeoutMs);
    const tabs = parseTabs(r.text);
    const cur = tabs.find((t) => t.current) ?? tabs[0];
    return { url: cur?.url ?? null, title: cur?.title ?? null, loc: locateUrl(cur?.url ?? null, this.opts.environment, this.opts.policy) };
  }

  private async inspect(ref: unknown): Promise<InspectedElement | 'stale' | null> {
    if (typeof ref !== 'string' || !/^[A-Za-z0-9_-]{1,24}$/.test(ref)) return null;
    const r = await this.timed('browser_snapshot', { target: ref, depth: 1 }, this.opts.timeoutMs);
    if (r.isError) return /not found|stale|no element|does not match|unknown ref/i.test(r.text) ? 'stale' : null;
    return parseElement(r.text);
  }

  /**
   * Handles one tools/call from the execution session. With an action sink, calls are handled one at a time and each is recorded before it is
   * forwarded and completed with the observed result (stage L1 execution log).
   */
  async call(name: string, rawArgs: Record<string, unknown> = {}): Promise<McpCallResult> {
    const sink = this.hooks.onAction;
    if (!sink) return this.handle(name, rawArgs);
    const run = async (): Promise<McpCallResult> => {
      const actionId = typeof rawArgs.sm1ActionId === 'string' ? rawArgs.sm1ActionId : null;
      const { sm1ActionId: _ignored, ...rest } = rawArgs;
      void _ignored;
      const trace: CallTrace = { decision: null, reason: null, page: null, evidenceId: null, effect: null, target: null, write: false, timing: { actionMs: 0, checksMs: 0, waitMs: 0, browserCalls: 0 }, before: NO_CAPTURE, after: NO_CAPTURE, observed: 'not-checked', error: null };
      // Fails closed: if the log cannot record the attempt, nothing is forwarded.
      const startedMs = this.now().getTime();
      const handle = sink.begin({ tool: name, actionId, actionType: actionTypeOf(name, actionId ? this.actions.get(actionId) : undefined), details: summarizeArgs(rest) });
      this.trace = trace;
      let result: McpCallResult | null = null;
      let thrown: string | null = null;
      try { result = await this.handle(name, rawArgs); } catch (error) { thrown = this.mask((error as Error).message).slice(0, 300); throw error; } finally {
        const denied = trace.decision === 'deny';
        const withheld = trace.decision === 'withheld';
        const failed = thrown !== null || trace.decision === 'error' || result?.isError === true;
        const performed = !denied && !withheld;
        const classified: 'none' | 'transient' | 'persistent' | 'destructive' | 'unclear' = !performed ? 'none'
          : trace.write ? (trace.effect === 'destructive' ? 'destructive' : trace.effect === 'unclear' ? 'unclear' : 'persistent')
            : trace.effect === 'transient' ? 'transient' : 'none';
        try {
          sink.end(handle, {
            status: denied ? 'denied' : withheld ? 'withheld' : failed ? 'failed' : 'succeeded', page: trace.page, target: trace.target,
            timing: { totalMs: Math.max(0, this.now().getTime() - startedMs), ...trace.timing },
            dataChange: { classified, observed: trace.observed }, before: trace.before, after: trace.after, evidenceId: trace.evidenceId, reason: trace.reason, error: thrown ?? (failed ? (trace.error ?? trace.reason) : null),
          });
        } finally { this.trace = null; }
      }
      return result;
    };
    const next = this.queue.then(run, run);
    this.queue = next.then(() => undefined, () => undefined);
    return next;
  }

  private async handle(name: string, rawArgs: Record<string, unknown> = {}): Promise<McpCallResult> {
    const { sm1ActionId, ...rest } = rawArgs;
    const actionId = typeof sm1ActionId === 'string' ? sm1ActionId : null;
    const isSelectText = name === STORY_SELECT_TEXT_TOOL && this.opts.story?.selectText === true;
    if (!isSelectText && !(EXECUTION_TOOL_NAMES as readonly string[]).includes(name)) return this.deny(name, actionId, `${name} is not available in test execution`);
    if (this.state.calls >= this.opts.maxCalls) return this.deny(name, actionId, `the browser call budget of this case (${this.opts.maxCalls}) is used up`);
    this.state.calls += 1;
    const action = actionId ? this.actions.get(actionId) : undefined;
    if (!action) return this.deny(name, actionId, this.opts.story ? 'sm1ActionId must name a step of the execution story, for example STEP-12' : `sm1ActionId must name an action of ${this.opts.localCaseId} in the approved plan`);
    if (!action.approved) return this.deny(name, actionId, `${action.actionId} is not approved for execution; a plan amendment or approval is needed`);
    if (action.kind === 'Unknown') return this.deny(name, actionId, `${action.actionId} has unknown side effects and needs a human assessment`);
    if ('filename' in rawArgs) return this.deny(name, actionId, 'writing files is not allowed; the gateway stores evidence');
    const substituted = this.substitute(rest, action);
    if (typeof substituted === 'string') return this.deny(name, actionId, substituted);
    const args = substituted;

    try {
      // Navigation first: it is also how the agent returns to the approved application from elsewhere.
      if (name === 'browser_navigate') {
        if (!navigationAllowed(args.url, this.opts.environment, this.opts.policy)) {
          const loc = typeof args.url === 'string' ? locateUrl(args.url, this.opts.environment, this.opts.policy).kind : 'invalid';
          return this.deny(name, actionId, loc === 'other-environment' ? 'cross-environment navigation is not allowed; the plan is approved for one environment only' : `navigation is limited to the approved ${this.opts.environment.label} application routes`);
        }
        return await this.forward(name, args, action, null);
      }
      if (name === 'browser_tabs') {
        const a = String(args.action ?? '');
        if (a === 'close') return this.deny(name, actionId, 'closing tabs is reserved for the orchestrator');
        if (a === 'new' && args.url !== undefined && !navigationAllowed(args.url, this.opts.environment, this.opts.policy)) return this.deny(name, actionId, 'new tabs are limited to the approved application routes');
        if (args.isolatedContext !== undefined && args.isolatedContext !== 'default') return this.deny(name, actionId, 'isolated contexts are not used');
      }

      // Everything else needs the browser to be on an approved application page now.
      const here = await this.where();
      const page = here.url ? safeLocation(here.url) : null;
      if (here.loc.kind !== 'app') {
        const restored = await this.boundary(here.loc, name, actionId, page);
        if (!restored) return text(this.boundaryMessage(here.loc), true);
        return text('Authentication was required and has been restored automatically at the trusted sign-in checkpoint. Page references from before are stale: take a fresh snapshot, then continue.', true);
      }

      switch (name) {
        case 'browser_snapshot': {
          const depth = typeof args.depth === 'number' ? args.depth : null;
          if (args.target === undefined && (depth === null || depth > this.opts.snapshotMaxDepth)) return this.deny(name, actionId, `a whole-page snapshot needs depth <= ${this.opts.snapshotMaxDepth}; use a target for detail`, page);
          if (depth !== null && (depth < 1 || depth > 30)) return this.deny(name, actionId, 'snapshot depth out of range', page);
          return await this.forward(name, args, action, 'snapshot');
        }
        case 'browser_click':
        case 'browser_hover': {
          if (args.doubleClick === true && !this.opts.story && !WRITE_KINDS.includes(action.kind)) return this.deny(name, actionId, 'double clicks are limited to approved write actions', page);
          return await this.interact(name, args, action, page, [args.target]);
        }
        case 'browser_type':
        case 'browser_select_option':
          return await this.interact(name, args, action, page, [args.target], true);
        case 'browser_fill_form': {
          const fields = Array.isArray(args.fields) ? (args.fields as Array<Record<string, unknown>>) : [];
          if (!fields.length || fields.length > 20) return this.deny(name, actionId, 'fill_form needs 1-20 fields', page);
          if (!this.opts.story && !WRITE_KINDS.includes(action.kind) && action.kind !== 'TransientInput') return this.deny(name, actionId, 'form filling is limited to approved input and write actions', page);
          return await this.interact(name, args, action, page, fields.map((f) => f.target), true, fields.map((f) => String(f.value ?? '')));
        }
        case STORY_SELECT_TEXT_TOOL: return await this.selectText(args, action, page);
        case 'browser_press_key': {
          const key = String(args.key ?? '');
          if (NAV_KEYS.has(key)) return await this.forward(name, args, action, null);
          if (this.opts.story) return this.deny(name, actionId, 'Enter can submit a form and has no target record to check; click the specific control, or type with submit into a search box', page);
          if (key === 'Enter' && (action.kind === 'TransientInput' || WRITE_KINDS.includes(action.kind))) {
            if (WRITE_KINDS.includes(action.kind)) return await this.writeForward(name, args, action, page);
            return await this.forward(name, args, action, null);
          }
          return this.deny(name, actionId, 'only navigation keys, and Enter for approved input actions, are allowed', page);
        }
        case 'browser_wait_for': {
          const t = typeof args.time === 'number' ? args.time : 0;
          if (t > 30) return this.deny(name, actionId, 'waits are limited to 30 seconds', page);
          return await this.forward(name, args, action, null);
        }
        case 'browser_console_messages':
          if (!['error', 'warning', 'info'].includes(String(args.level ?? ''))) return this.deny(name, actionId, 'console levels error, warning or info only', page);
          return await this.forward(name, args, action, 'console');
        case 'browser_network_requests':
          if (args.static !== false) return this.deny(name, actionId, 'static must be false (request metadata only)', page);
          return await this.forward(name, args, action, 'network');
        case 'browser_take_screenshot': {
          const file = `sm1-${this.opts.localCaseId}-${++this.shots}-${randomBytes(3).toString('hex')}.png`;
          const r = await this.timed(name, { ...args, type: 'png', filename: file, scale: args.scale ?? 'css' }, this.opts.timeoutMs, true);
          const src = r.isError ? null : this.hooks.locateScreenshot(file);
          if (!src) { this.event({ actionId, tool: name, decision: 'error', reason: 'screenshot not stored', page, title: here.title, evidenceId: null }); return text('The screenshot could not be stored as evidence.', true); }
          const id = this.hooks.saveEvidence({ type: 'screenshot', actionId, sourceFile: src, note: `screenshot of ${page ?? 'the application page'}` });
          this.state.evidenceIds.push(id);
          this.event({ actionId, tool: name, decision: 'allow', reason: 'screenshot stored as evidence', page, title: here.title, evidenceId: id });
          return text(`Screenshot stored by SM1 as evidence ${id}. (Images are not returned to this session.)`);
        }
        default:
          return await this.forward(name, args, action, null);
      }
    } catch (error) {
      const msg = this.mask(error instanceof McpError ? error.message : (error as Error).message);
      this.event({ actionId, tool: name, decision: 'error', reason: scrubCredentials(msg, this.opts.literals).slice(0, 300), page: null, title: null, evidenceId: null });
      return text(`Browser operation failed: ${scrubCredentials(msg, this.opts.literals).slice(0, 300)}. If this was a data-changing interaction, do not repeat it; inspect the page state first.`, true);
    }
  }

  private boundaryMessage(loc: UrlLocation): string {
    if (loc.kind === 'identity-provider') return 'The browser is on a sign-in page. Its content is withheld. Authentication could not be restored; report the case as blocked by authentication.';
    if (loc.kind === 'other-environment') return 'The browser is in a different environment than the approved one. Its content is withheld; navigate back to the approved application URL.';
    return 'The browser is outside the approved application. Its content is withheld until the destination is validated; navigate back to the approved application URL.';
  }

  private async boundary(loc: UrlLocation, tool: string, actionId: string | null, page: string | null): Promise<boolean> {
    const signIn = loc.kind === 'identity-provider' || loc.kind === 'app-login';
    this.event({ actionId, tool, decision: 'withheld', reason: signIn ? 'sign-in page: content withheld, trusted checkpoint' : `outside the approved application (${loc.kind}): content withheld`, page: signIn ? null : page, title: null, evidenceId: null });
    if (!signIn) { this.state.boundaryViolations += 1; return false; }
    this.state.authInterruptions += 1;
    const ok = await this.hooks.authCheckpoint('the session showed a sign-in page during the case');
    if (!ok) this.state.authFailed = true;
    return ok;
  }

  /** Click, hover, type, select or fill: inspect the real targets, then decide by the action kind and the control's effect. */
  private async interact(name: string, args: Record<string, unknown>, action: GatewayAction, page: string | null, refs: unknown[], input = false, values: string[] = []): Promise<McpCallResult> {
    const effects: ControlEffect[] = [];
    const inspected: InspectedElement[] = [];
    for (const ref of refs) {
      const el = await this.inspect(ref);
      if (el === 'stale') { this.state.staleReferences += 1; return this.deny(name, action.actionId, 'the element reference is stale or unknown; take a fresh targeted snapshot and use the new reference', page); }
      if (!el) return this.deny(name, action.actionId, 'the target element could not be inspected; take a fresh snapshot and use a valid reference', page);
      inspected.push(el);
      if (this.trace && !this.trace.target) this.trace.target = { role: el.role, name: el.name };
      if (CREDENTIAL_FIELD.test(el.name)) return this.deny(name, action.actionId, 'credential fields (passwords, codes, tokens) are never used', page);
      if (input && !INPUT_ROLES.has(el.role) && name !== 'browser_fill_form') return this.deny(name, action.actionId, `the target is a ${el.role}, not an input field`, page);
      effects.push(input ? (INPUT_ROLES.has(el.role) || el.role === 'checkbox' || el.role === 'radio' ? 'transient' : controlEffect(el)) : controlEffect(el));
    }
    const typed = [...values, typeof args.text === 'string' ? args.text : '', ...(Array.isArray(args.values) ? args.values.map(String) : [])];
    if (typed.some((v) => v && (this.opts.literals.some((l) => l && v.toLowerCase().includes(l.toLowerCase())) || /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(v)))) {
      return this.deny(name, action.actionId, 'the input contains an account or e-mail address; credentials and employee information are never entered', page);
    }
    const worst: ControlEffect = (['session', 'destructive', 'persistent', 'unclear', 'transient', 'navigational'] as ControlEffect[]).find((e) => effects.includes(e)) ?? 'navigational';
    const write = WRITE_KINDS.includes(action.kind);
    if (worst === 'session') return this.deny(name, action.actionId, 'session controls (sign out, switch account) are never used', page);
    if (name === 'browser_hover') return await this.forward(name, args, action, null, worst);
    if (this.opts.story?.noDestructive === true && worst === 'destructive') return this.deny(name, action.actionId, 'this control deletes or discards data; exploration never uses it', page);
    if (this.opts.story) return await this.storyInteract(name, args, action, page, refs, inspected, worst);
    if (worst === 'destructive') {
      if (action.kind !== 'Delete' || !action.destructiveApproved) return this.deny(name, action.actionId, 'this control deletes or discards data; only an explicitly enabled Delete action may use it (plan amendment needed)', page);
      return await this.writeForward(name, args, action, page, worst);
    }
    const submits = (name === 'browser_type' && args.submit === true);
    if (worst === 'persistent') {
      if (!write) return this.deny(name, action.actionId, `this control may save or change application data, but ${action.actionId} is a ${action.kind} action; a plan amendment with an approved write is needed`, page);
      return await this.writeForward(name, args, action, page, worst);
    }
    if (worst === 'unclear') {
      if (write) return await this.writeForward(name, args, action, page, worst);
      return this.deny(name, action.actionId, 'the effect of this control cannot be established from its role and name; it needs an assessment (plan amendment) before use', page);
    }
    if (worst === 'transient' || input) {
      if (action.kind !== 'TransientInput' && !write) return this.deny(name, action.actionId, `${action.actionId} is a ${action.kind} action; searching, filtering, typing and selecting need an approved TransientInput (or write) action`, page);
      // Typing into a form under a write action is not the write itself; submitting it is.
      if (write && submits) return await this.writeForward(name, args, action, page, 'persistent');
    }
    return await this.forward(name, args, action, null, worst);
  }

  /** A fresh whole-page snapshot for the gateway's own checks. It is never returned to the session. */
  private async wholePage(): Promise<string | null> {
    const r = await this.timed('browser_snapshot', {}, this.opts.timeoutMs);
    return r.isError ? null : r.text;
  }

  /** Whether the target's own record context shows an exact identifier of the supplied test data, or of a record created in this execution. */
  private owns(snapshot: string, ref: string): boolean {
    const context = recordContextText(snapshot, ref);
    if (context === null) return false;
    const tokens = [...(this.opts.supplied ?? []).flatMap((x) => ownershipTokens(x.value)), ...this.created];
    return tokens.some((t) => containsToken(context, t));
  }

  /**
   * Story mode decision. Navigation, display and search or typing controls are read-only and allowed on any data. A control that may create, change
   * or delete data (persistent, destructive, or whose effect is unclear), and a typed submit outside a search box, is allowed only on a record the
   * supplied test data owns; anything else is refused. Fail closed: a missing snapshot, a missing target or a missing context is "not owned".
   */
  private async storyInteract(name: string, args: Record<string, unknown>, action: GatewayAction, page: string | null, refs: unknown[], inspected: InspectedElement[], worst: ControlEffect): Promise<McpCallResult> {
    const submits = name === 'browser_type' && args.submit === true && !inspected.every((e) => e.role === 'searchbox');
    const changes = worst === 'destructive' || worst === 'persistent' || worst === 'unclear' || submits;
    if (!changes) return await this.forward(name, args, action, null, worst);
    // The browser's own URL decides whether the page is a review that an earlier owned Start Review opened; a target inside it belongs to that review.
    const here = this.boundReviews.size ? await this.where().catch(() => null) : null;
    const onBound = here !== null && (() => { const k = reviewKey(here.url, here.loc.kind); return k !== null && this.boundReviews.has(k); })();
    const before = await this.wholePage().catch(() => null);
    const viaRecord = before !== null && refs.every((r) => typeof r === 'string' && this.owns(before, r));
    const owned = viaRecord || (before !== null && onBound && refs.every((r) => typeof r === 'string' && inSnapshot(before, r)));
    if (!owned) return this.deny(name, action.actionId, 'ownership of the target record could not be established from the supplied test data (an exact identifier must be visible in the record itself); only read-only actions are allowed on other data', page);
    const effect: ControlEffect = worst === 'navigational' || worst === 'transient' ? 'persistent' : worst;
    const r = await this.writeForward(name, args, action, page, effect);
    // Binding: a Start Review click on a card that the supplied data owns (never one owned only through a bound review) binds the review it opens.
    if (!r.isError && viaRecord && name === 'browser_click' && inspected.some((e) => OPENS_REVIEW.test(e.name)) && this.boundReviews.size < MAX_BOUND_REVIEWS) {
      // The page may not have reached the review yet: read the browser's own URL up to three times, about half a second apart, and bind only
      // when it is a review URL. Nothing the session sent is used.
      for (let attempt = 0; attempt < BIND_ATTEMPTS; attempt += 1) {
        if (attempt > 0) { const w0 = this.now().getTime(); await new Promise((resolve) => setTimeout(resolve, BIND_POLL_MS)); if (this.trace) this.trace.timing.waitMs += Math.max(0, this.now().getTime() - w0); }
        const landed = await this.where().catch(() => null);
        const key = landed ? reviewKey(landed.url, landed.loc.kind) : null;
        if (key) { this.boundReviews.add(key); break; }
      }
    }
    // A record this execution creates counts as owned only when its new identifier is observed on the page right after the creation.
    if (!r.isError && inspected.some((e) => /\b(create|add|new)\b/i.test(e.name))) {
      const after = await this.wholePage().catch(() => null);
      if (after !== null) {
        const seen = identityTokens(before);
        const fresh = [...identityTokens(after)].filter((t) => !seen.has(t));
        if (fresh.length >= 1 && fresh.length <= 5) for (const t of fresh) this.created.add(t);
      }
    }
    return r;
  }

  /**
   * browser_select_text: a real mouse drag across exact text, found and verified by the gateway's own fixed scripts. It changes nothing by itself
   * (a selection is not data); saving stays a separate click that the ownership checks decide. Refuses on any doubt and never returns page text.
   */
  private async selectText(args: Record<string, unknown>, action: GatewayAction, page: string | null): Promise<McpCallResult> {
    const id = action.actionId;
    const deny = (reason: string): McpCallResult => this.deny(STORY_SELECT_TEXT_TOOL, id, reason, page);
    const ref = args.target;
    const wanted = args.text;
    const occurrence = args.occurrence;
    if (typeof ref !== 'string') return deny('target must be an element reference from the snapshot');
    if (typeof wanted !== 'string' || wanted.length < SELECT_TEXT_MIN || wanted.length > SELECT_TEXT_MAX || /[\u0000-\u001f\u007f]/.test(wanted)) return deny(`text must be ${SELECT_TEXT_MIN}-${SELECT_TEXT_MAX} characters without control characters`);
    if (occurrence !== undefined && (typeof occurrence !== 'number' || !Number.isInteger(occurrence) || occurrence < 1 || occurrence > SELECT_TEXT_MAX_OCCURRENCE)) return deny(`occurrence must be a whole number from 1 to ${SELECT_TEXT_MAX_OCCURRENCE}`);
    const el = await this.inspect(ref);
    if (el === 'stale') { this.state.staleReferences += 1; return deny('the element reference is stale or unknown; take a fresh targeted snapshot and use the new reference'); }
    if (!el) return deny('the target element could not be inspected; take a fresh snapshot and use a valid reference');
    if (this.trace) { this.trace.target = { role: el.role, name: el.name }; this.trace.effect = 'transient'; }
    if (CREDENTIAL_FIELD.test(el.name)) return deny('credential fields (passwords, codes, tokens) are never used');
    if (INPUT_ROLES.has(el.role)) return deny('text inside an input field is not selected by this tool');
    const found = await this.timed('browser_evaluate', { target: ref, element: 'the text to select', function: selectionRangeScript(wanted, typeof occurrence === 'number' ? occurrence : 0) }, this.opts.timeoutMs);
    const info = found.isError ? null : parseScriptResult(found.text);
    if (!info) return deny('the position of the text could not be read; nothing was selected');
    const status = String(info.status ?? '');
    const REFUSALS: Record<string, string> = {
      missing: 'the exact text was not found in that element (or the requested occurrence does not exist); nothing was selected',
      ambiguous: 'the text appears more than once in that element; name the occurrence (1, 2, ...); nothing was selected',
      hidden: 'the text is not visible; nothing was selected',
      offscreen: 'the text is outside the visible page; nothing was selected',
      short: 'the text is too narrow to select with the mouse; nothing was selected',
      covered: 'something else covers the text; nothing was selected',
      control: 'the text is part of a control (a button, link or field); nothing was selected',
    };
    if (status !== 'ok') return deny(REFUSALS[status] ?? 'the position of the text could not be confirmed; nothing was selected');
    const n = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 20000 ? Math.round(v) : null);
    const [startX, startY, endX, endY] = [n(info.startX), n(info.startY), n(info.endX), n(info.endY)];
    if (startX === null || startY === null || endX === null || endY === null) return deny('the position of the text could not be confirmed; nothing was selected');
    const drag = await this.timed('browser_mouse_drag_xy', { startX, startY, endX, endY }, this.opts.timeoutMs, true);
    if (drag.isError) { this.event({ actionId: id, tool: STORY_SELECT_TEXT_TOOL, decision: 'error', reason: 'the mouse drag failed', page, title: null, evidenceId: null, effect: 'transient' }); return text('The mouse drag failed; the selection is unknown. Take a snapshot to see the page.', true); }
    const verdict = await this.timed('browser_evaluate', { element: 'the current selection', function: selectionCheckScript(wanted) }, this.opts.timeoutMs);
    const check = verdict.isError ? null : parseScriptResult(verdict.text);
    if (!check || check.equal !== true) {
      const actualLength = check && typeof check.length === 'number' && Number.isFinite(check.length) ? Math.max(0, Math.round(check.length)) : null;
      const rawPreview = check && typeof check.preview === 'string' ? check.preview : '';
      const preview = scrubCredentials(this.mask(rawPreview.replace(/[\u0000-\u001f\u007f]+/g, ' ')), this.opts.literals).trim().slice(0, 40);
      const detail = actualLength === null ? 'the browser selection could not be read' : actualLength === 0 ? 'the browser selection was empty' : `the browser selected ${actualLength} character(s), starting with "${preview}"`;
      this.event({ actionId: id, tool: STORY_SELECT_TEXT_TOOL, decision: 'error', reason: `the selection did not match the requested text (${detail})`, page, title: null, evidenceId: null, effect: 'transient' });
      return text(`The browser selection does not match the requested text (${detail}), so the step is not done. Nothing was saved. Take a snapshot to see the page; do not continue as if the text were selected.`, true);
    }
    const length = typeof check.length === 'number' && Number.isFinite(check.length) ? Math.max(0, Math.round(check.length)) : 0;
    const count = typeof info.count === 'number' ? Math.round(info.count) : 1;
    const which = typeof info.occurrence === 'number' ? Math.round(info.occurrence) : 1;
    const evidenceId = this.hooks.saveEvidence({ type: 'page-state', actionId: id, text: `Text selection verified by the gateway: ${length} characters, occurrence ${which} of ${count}.`, note: `select_text on ${page ?? 'the current page'}` });
    this.state.evidenceIds.push(evidenceId);
    this.event({ actionId: id, tool: STORY_SELECT_TEXT_TOOL, decision: 'allow', reason: 'text selection verified', page, title: null, evidenceId, effect: 'transient' });
    return text(`Selected the requested text (${length} characters, occurrence ${which} of ${count}) and verified the browser selection. Saving is a separate action; take a snapshot to see the editor.`);
  }

  /** A data-changing interaction: allowed once the action is approved; never replayed after an ambiguous result. */
  private async writeForward(name: string, args: Record<string, unknown>, action: GatewayAction, page: string | null, effect: ControlEffect = 'persistent'): Promise<McpCallResult> {
    if (this.state.writes[action.actionId] === 'uncertain') return this.deny(name, action.actionId, `the previous data-changing interaction of ${action.actionId} had an ambiguous result; it is not repeated. Inspect the state and report the action as uncertain`, page);
    const trace = this.trace;
    let beforeHash: string | null = null;
    if (trace) { trace.write = true; const b = await this.capture('before', action, page); trace.before = b.info; beforeHash = b.hash; }
    try {
      const r = await this.forward(name, args, action, null, effect);
      if (r.isError && /timed? ?out|timeout|navigation|target closed|disconnected/i.test(r.text)) this.state.writes[action.actionId] = 'uncertain';
      else if (!this.state.writes[action.actionId]) this.state.writes[action.actionId] = 'performed';
      if (trace) {
        const a = await this.capture('after', action, page);
        trace.after = a.info;
        trace.observed = beforeHash && a.hash ? (beforeHash === a.hash ? 'no-change-observed' : 'page-changed') : 'not-observable';
      }
      return r;
    } catch (error) {
      this.state.writes[action.actionId] = 'uncertain';
      throw error;
    }
  }

  /**
   * The gateway's own targeted whole-page snapshot, stored as evidence (scrubbed, hashed, indexed) and recorded as the before or after state of a
   * data-changing interaction. It is not counted against the agent's call budget, is never returned to the agent and never cited as assertion
   * evidence. A snapshot is the rendered page only: the record's other fields and other pages are not captured. Failure never blocks the call.
   */
  private async capture(phase: 'before' | 'after', action: GatewayAction, page: string | null): Promise<{ info: ActionCapture; hash: string | null }> {
    try {
      const here = await this.where();
      if (here.loc.kind !== 'app') return { info: { capture: 'unavailable', evidenceId: null, reason: `the browser was not on the approved application (${here.loc.kind})` }, hash: null };
      const r = await this.timed('browser_snapshot', { depth: this.opts.snapshotMaxDepth }, this.opts.timeoutMs);
      if (r.isError) return { info: { capture: 'failed', evidenceId: null, reason: 'the snapshot tool reported an error' }, hash: null };
      const body = scrubCredentials(this.mask(r.text), this.opts.literals);
      const evidenceId = this.hooks.saveEvidence({ type: 'page-state', actionId: action.actionId, text: body, note: `${phase}-state of ${action.actionId} on ${page ?? 'the current page'}` });
      return { info: { capture: 'captured', evidenceId, reason: null }, hash: normalizedHash(body) };
    } catch (error) {
      return { info: { capture: 'failed', evidenceId: null, reason: scrubCredentials(this.mask((error as Error).message), this.opts.literals).slice(0, 200) }, hash: null };
    }
  }

  /** Forwards an approved call, then filters the response by the page it lands on and stores evidence. */
  private async forward(name: string, args: Record<string, unknown>, action: GatewayAction, evidence: EvidenceInput['type'] | null, effect?: ControlEffect): Promise<McpCallResult> {
    const r = await this.timed(name, args, this.opts.timeoutMs, true);
    const p = parsePage(r.text);
    let loc: UrlLocation | null = p.url ? locateUrl(p.url, this.opts.environment, this.opts.policy) : null;
    if (!p.url && (name === 'browser_navigate' || name === 'browser_click' || name === 'browser_navigate_back' || name === 'browser_press_key' || name === 'browser_tabs')) {
      try { loc = (await this.where()).loc; } catch { loc = null; }
    }
    const page = p.url ? safeLocation(p.url) : null;
    if (loc && loc.kind !== 'app' && loc.kind !== 'blank') {
      const restored = await this.boundary(loc, name, action.actionId, page);
      return text(restored ? 'Authentication was required and has been restored at the trusted sign-in checkpoint. Take a fresh snapshot, then continue.' : this.boundaryMessage(loc), !restored);
    }
    const body = scrubCredentials(this.mask(r.text), this.opts.literals);
    let evidenceId: string | null = null;
    if (evidence && !r.isError) {
      evidenceId = this.hooks.saveEvidence({ type: evidence, actionId: action.actionId, text: body, note: `${name.replace(/^browser_/, '')} on ${page ?? 'the current page'}` });
      this.state.evidenceIds.push(evidenceId);
    }
    if (!r.isError && /stale|not found in the current page|ref .* not found/i.test(r.text)) this.state.staleReferences += 1;
    this.event({ actionId: action.actionId, tool: name, decision: 'allow', reason: r.isError ? 'forwarded (tool error)' : 'forwarded', page, title: p.title, evidenceId, effect });
    const suffix = evidenceId ? `\n[SM1 evidence ${evidenceId}]` : '';
    return { isError: r.isError, content: [{ type: 'text', text: body + suffix }], text: body + suffix };
  }
}

// ------------------------------------------------------------------ local MCP endpoint (Streamable HTTP, JSON responses)

export interface RunningGateway { url: string; close: () => Promise<void> }

/** Serves one gateway on 127.0.0.1 as an MCP server (initialize, tools/list, tools/call, ping). */
export async function serveGateway(gateway: ExecutionGateway): Promise<RunningGateway> {
  const sessionId = randomBytes(16).toString('hex');
  const server = http.createServer((req, res) => {
    if (req.url !== '/mcp') { res.writeHead(404).end(); return; }
    if (req.method === 'DELETE') { res.writeHead(200).end(); return; }
    if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST, DELETE' }).end(); return; }
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (c: string) => { body += c; if (body.length > 2_000_000) req.destroy(); });
    req.on('end', () => {
      void (async () => {
        let msgs: Array<{ jsonrpc: string; id?: number | string; method?: string; params?: Record<string, unknown> }>;
        try { const parsed = JSON.parse(body); msgs = Array.isArray(parsed) ? parsed : [parsed]; } catch { res.writeHead(400).end(); return; }
        const replies: unknown[] = [];
        for (const m of msgs) {
          if (m.id === undefined) continue; // notification
          try {
            let result: unknown;
            if (m.method === 'initialize') result = { protocolVersion: String(m.params?.protocolVersion ?? '2025-06-18'), capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'sm1-execution-gateway', version: '1.0.0' } };
            else if (m.method === 'ping') result = {};
            else if (m.method === 'tools/list') result = { tools: await gateway.tools() };
            else if (m.method === 'tools/call') {
              const r = await gateway.call(String(m.params?.name ?? ''), (m.params?.arguments as Record<string, unknown>) ?? {});
              result = { content: r.content, isError: r.isError };
            } else { replies.push({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: `Method not found: ${m.method}` } }); continue; }
            replies.push({ jsonrpc: '2.0', id: m.id, result });
          } catch (error) {
            replies.push({ jsonrpc: '2.0', id: m.id, error: { code: -32603, message: scrubCredentials((error as Error).message).slice(0, 300) } });
          }
        }
        if (!replies.length) { res.writeHead(202, { 'Mcp-Session-Id': sessionId }).end(); return; }
        res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': sessionId });
        res.end(JSON.stringify(replies.length === 1 && !Array.isArray(JSON.parse(body)) ? replies[0] : replies));
      })();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  return { url: `http://127.0.0.1:${port}/mcp`, close: () => new Promise<void>((r) => { server.closeAllConnections?.(); server.close(() => r()); }) };
}
