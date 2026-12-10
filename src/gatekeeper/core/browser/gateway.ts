import { randomBytes } from 'node:crypto';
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
   * checkpoint pauses the case until the person signs in. Returns true when authentication is restored.
   */
  authCheckpoint: (reason: string) => Promise<boolean>;
  /** Screenshot file written by Playwright MCP for a gateway-chosen file name (absolute path or null). */
  locateScreenshot: (fileName: string) => string | null;
}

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

const text = (t: string, isError = false): McpCallResult => ({ isError, content: [{ type: 'text', text: t }], text: t });

export class ExecutionGateway {
  readonly state: GatewayState = { calls: 0, denials: [], evidenceIds: [], writes: {}, authInterruptions: 0, authFailed: false, boundaryViolations: 0, staleReferences: 0 };
  private seq = 0;
  private shots = 0;
  private readonly actions: Map<string, GatewayAction>;
  private toolCache: McpTool[] | null = null;

  constructor(private readonly upstream: GatewayUpstream, private readonly opts: GatewayOptions, private readonly hooks: GatewayHooks, private readonly now: () => Date = () => new Date()) {
    this.actions = new Map(opts.actions.map((a) => [a.actionId, a]));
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
        description: `${t.description ?? ''} [SM1: name the approved plan action this call implements in sm1ActionId.]`.trim(),
        inputSchema: {
          ...schema, type: 'object',
          properties: { ...properties, sm1ActionId: { type: 'string', description: 'ID of the approved plan action this call implements, for example TC-001-A02.' } },
          required: [...new Set([...(schema.required ?? []).filter((r) => r !== 'filename'), 'sm1ActionId'])],
        },
      };
    });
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

  private event(e: Omit<GatewayEvent, 'at' | 'seq'>): void { this.hooks.onEvent({ at: this.now().toISOString(), seq: ++this.seq, ...e }); }

  private deny(tool: string, actionId: string | null, reason: string, page: string | null = null): McpCallResult {
    this.state.denials.push({ tool, actionId, reason });
    this.event({ actionId, tool, decision: 'deny', reason, page, title: null, evidenceId: null });
    return text(`SM1 gateway refused this call: ${reason}`, true);
  }

  private async where(): Promise<{ url: string | null; title: string | null; loc: UrlLocation }> {
    const r = await this.upstream.callTool('browser_tabs', { action: 'list' }, this.opts.timeoutMs);
    const tabs = parseTabs(r.text);
    const cur = tabs.find((t) => t.current) ?? tabs[0];
    return { url: cur?.url ?? null, title: cur?.title ?? null, loc: locateUrl(cur?.url ?? null, this.opts.environment, this.opts.policy) };
  }

  private async inspect(ref: unknown): Promise<InspectedElement | 'stale' | null> {
    if (typeof ref !== 'string' || !/^[A-Za-z0-9_-]{1,24}$/.test(ref)) return null;
    const r = await this.upstream.callTool('browser_snapshot', { target: ref, depth: 1 }, this.opts.timeoutMs);
    if (r.isError) return /not found|stale|no element|does not match|unknown ref/i.test(r.text) ? 'stale' : null;
    return parseElement(r.text);
  }

  /** Handles one tools/call from the execution session. */
  async call(name: string, rawArgs: Record<string, unknown> = {}): Promise<McpCallResult> {
    const { sm1ActionId, ...rest } = rawArgs;
    const actionId = typeof sm1ActionId === 'string' ? sm1ActionId : null;
    if (!(EXECUTION_TOOL_NAMES as readonly string[]).includes(name)) return this.deny(name, actionId, `${name} is not available in test execution`);
    if (this.state.calls >= this.opts.maxCalls) return this.deny(name, actionId, `the browser call budget of this case (${this.opts.maxCalls}) is used up`);
    this.state.calls += 1;
    const action = actionId ? this.actions.get(actionId) : undefined;
    if (!action) return this.deny(name, actionId, `sm1ActionId must name an action of ${this.opts.localCaseId} in the approved plan`);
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
        return text('Authentication was required and has been restored by the person at the trusted sign-in checkpoint. Page references from before are stale: take a fresh snapshot, then continue.', true);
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
          if (args.doubleClick === true && !WRITE_KINDS.includes(action.kind)) return this.deny(name, actionId, 'double clicks are limited to approved write actions', page);
          return await this.interact(name, args, action, page, [args.target]);
        }
        case 'browser_type':
        case 'browser_select_option':
          return await this.interact(name, args, action, page, [args.target], true);
        case 'browser_fill_form': {
          const fields = Array.isArray(args.fields) ? (args.fields as Array<Record<string, unknown>>) : [];
          if (!fields.length || fields.length > 20) return this.deny(name, actionId, 'fill_form needs 1-20 fields', page);
          if (!WRITE_KINDS.includes(action.kind) && action.kind !== 'TransientInput') return this.deny(name, actionId, 'form filling is limited to approved input and write actions', page);
          return await this.interact(name, args, action, page, fields.map((f) => f.target), true, fields.map((f) => String(f.value ?? '')));
        }
        case 'browser_press_key': {
          const key = String(args.key ?? '');
          if (NAV_KEYS.has(key)) return await this.forward(name, args, action, null);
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
          const r = await this.upstream.callTool(name, { ...args, type: 'png', filename: file, scale: args.scale ?? 'css' }, this.opts.timeoutMs);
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
    for (const ref of refs) {
      const el = await this.inspect(ref);
      if (el === 'stale') { this.state.staleReferences += 1; return this.deny(name, action.actionId, 'the element reference is stale or unknown; take a fresh targeted snapshot and use the new reference', page); }
      if (!el) return this.deny(name, action.actionId, 'the target element could not be inspected; take a fresh snapshot and use a valid reference', page);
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

  /** A data-changing interaction: allowed once the action is approved; never replayed after an ambiguous result. */
  private async writeForward(name: string, args: Record<string, unknown>, action: GatewayAction, page: string | null, effect: ControlEffect = 'persistent'): Promise<McpCallResult> {
    if (this.state.writes[action.actionId] === 'uncertain') return this.deny(name, action.actionId, `the previous data-changing interaction of ${action.actionId} had an ambiguous result; it is not repeated. Inspect the state and report the action as uncertain`, page);
    try {
      const r = await this.forward(name, args, action, null, effect);
      if (r.isError && /timed? ?out|timeout|navigation|target closed|disconnected/i.test(r.text)) this.state.writes[action.actionId] = 'uncertain';
      else if (!this.state.writes[action.actionId]) this.state.writes[action.actionId] = 'performed';
      return r;
    } catch (error) {
      this.state.writes[action.actionId] = 'uncertain';
      throw error;
    }
  }

  /** Forwards an approved call, then filters the response by the page it lands on and stores evidence. */
  private async forward(name: string, args: Record<string, unknown>, action: GatewayAction, evidence: EvidenceInput['type'] | null, effect?: ControlEffect): Promise<McpCallResult> {
    const r = await this.upstream.callTool(name, args, this.opts.timeoutMs);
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
