import { ADO_SERVER_NAME, WRITE_TOOL_PATTERN } from '../config';
import { readSpill } from './spill';

export interface InitInfo {
  model: string | null;
  permissionMode: string | null;
  tools: string[];
  mcpServers: Array<{ name: string; status: string }>;
  sessionId: string | null;
  claudeCodeVersion: string | null;
}

export interface ToolCall {
  toolUseId: string;
  name: string;
  input: unknown;
  /** Tool result text; for spilled results this is the file content once read. */
  resultText: string | null;
  isError: boolean;
  /** Set when the CLI persisted the result to a file instead of returning it inline. */
  spill?: { path: string | null; read: boolean; error: string | null };
}

/**
 * Token usage exactly as the CLI's final event reports it. A value the event does not carry is null, never zero and never
 * estimated. `outputTokens` is what Claude reports as output (it includes any thinking). `thinkingTokens` is set only when the
 * event reports it separately. Cache tokens are listed apart from `inputTokens`, as Claude reports them.
 */
export interface TokenUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  thinkingTokens: number | null;
  cacheCreationInputTokens: number | null;
  cacheReadInputTokens: number | null;
}

const count = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null);

/** The usage object of a result event, or null when the event has none. Nothing is derived or estimated. */
export function tokenUsageOf(raw: unknown): TokenUsage | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const u = raw as Record<string, unknown>;
  return {
    inputTokens: count(u.input_tokens), outputTokens: count(u.output_tokens), thinkingTokens: count(u.thinking_tokens),
    cacheCreationInputTokens: count(u.cache_creation_input_tokens), cacheReadInputTokens: count(u.cache_read_input_tokens),
  };
}

export interface ResultInfo {
  subtype: string | null;
  isError: boolean;
  resultText: string | null;
  structuredOutput: unknown;
  totalCostUsd: number | null;
  numTurns: number | null;
  durationMs: number | null;
  permissionDenials: unknown[];
  apiErrorStatus: unknown;
  terminalReason: string | null;
  /** Token usage the final event reported (absent or null when it reported none). */
  usage?: TokenUsage | null;
}

export interface GuardOptions {
  allowedTools: readonly string[];
  requireAdoConnector: boolean;
  /** Abort if the session exposes any tool other than StructuredOutput (tool-less passes). */
  forbidAnyTools?: boolean;
  /** Write tools a publication session may expose (each call is still gated by the guard hook). */
  permittedWriteTools?: readonly string[];
  /** Claude config directory used to contain spill-file reads; defaults to ~/.claude. */
  claudeConfigDir?: string;
  /** Abort unless this MCP server is connected at session start (browser sessions: "playwright"). */
  requireServer?: string;
  /** Abort if any exposed tool starts with one of these prefixes (browser sessions: the ADO connector). */
  forbidToolPrefixes?: readonly string[];
  /**
   * Tools that are deliberately not exposed to the session (`--disallowedTools`). The CLI refuses a call to one ("No such tool available") and nothing runs,
   * so a few attempts are recorded in `withheldAttempts` and the session carries on; a tool that is neither allowed nor listed here still aborts it.
   */
  withheldTools?: readonly string[];
}

/** How many attempts on a withheld tool one session may make before it is aborted (the model is looping on a tool it does not have). */
export const MAX_WITHHELD_ATTEMPTS = 10;

/** Thrown when stdout is not the documented stream-json format. */
export class MalformedStreamError extends Error {}

const asString = (v: unknown): string | null => (typeof v === 'string' ? v : null);

function toolResultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (part && typeof part === 'object' && (part as Record<string, unknown>).type === 'text') {
          return String((part as Record<string, unknown>).text ?? '');
        }
        return JSON.stringify(part);
      })
      .join('');
  }
  return content === undefined || content === null ? '' : JSON.stringify(content);
}

/**
 * Incrementally parses `claude -p --output-format stream-json --verbose` output and enforces the
 * read-only guards. `handleLine` returns an abort reason when a guard trips.
 */
export class StreamCollector {
  init: InitInfo | null = null;
  result: ResultInfo | null = null;
  readonly toolCalls: ToolCall[] = [];
  readonly malformedLines: string[] = [];
  readonly guardViolations: string[] = [];
  /** Names of withheld tools the model tried to call (refused by the CLI; recorded, not a violation). */
  readonly withheldAttempts: string[] = [];
  private readonly byId = new Map<string, ToolCall>();
  private readonly messageIds = new Set<string>();
  private readonly allowed: Set<string>;

  constructor(private readonly guard: GuardOptions) {
    this.allowed = new Set(guard.allowedTools);
  }

  /** Model responses seen in the stream (each distinct assistant message ID is one call); null when the stream showed none. */
  get llmCalls(): number | null { return this.messageIds.size > 0 ? this.messageIds.size : null; }

  handleLine(line: string): string | void {
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(line.replace(/^﻿/, '')) as Record<string, unknown>;
    } catch {
      this.malformedLines.push(line.slice(0, 200));
      return 'stdout contained a line that is not valid stream-json';
    }
    if (!event || typeof event !== 'object' || typeof event.type !== 'string') {
      this.malformedLines.push(line.slice(0, 200));
      return 'stdout contained an event without a type';
    }
    switch (event.type) {
      case 'system':
        if (event.subtype === 'init') return this.onInit(event);
        return;
      case 'assistant':
        return this.onAssistant(event);
      case 'user':
        this.onUser(event);
        return;
      case 'result':
        this.onResult(event);
        return;
      default:
        return;
    }
  }

  private onInit(event: Record<string, unknown>): string | void {
    const tools = Array.isArray(event.tools) ? event.tools.filter((t): t is string => typeof t === 'string') : [];
    const servers = Array.isArray(event.mcp_servers)
      ? event.mcp_servers
          .filter((s): s is Record<string, unknown> => !!s && typeof s === 'object')
          .map((s) => ({ name: String(s.name ?? ''), status: String(s.status ?? '') }))
      : [];
    this.init = {
      model: asString(event.model),
      permissionMode: asString(event.permissionMode),
      tools,
      mcpServers: servers,
      sessionId: asString(event.session_id),
      claudeCodeVersion: asString(event.claude_code_version),
    };
    const permitted = new Set(this.guard.permittedWriteTools ?? []);
    const writeTools = tools.filter((t) => WRITE_TOOL_PATTERN.test(t) && !permitted.has(t));
    if (writeTools.length > 0) {
      const reason = `write-capable tools were exposed to the session: ${writeTools.join(', ')}`;
      this.guardViolations.push(reason);
      return reason;
    }
    if (this.guard.forbidAnyTools) {
      const extra = tools.filter((t) => t !== 'StructuredOutput');
      if (extra.length > 0) {
        const reason = `tool-less session exposed tools: ${extra.join(', ')}`;
        this.guardViolations.push(reason);
        return reason;
      }
    }
    const forbidden = tools.filter((t) => (this.guard.forbidToolPrefixes ?? []).some((p) => t.startsWith(p)));
    if (forbidden.length > 0) {
      const reason = `tools outside this session's scope were exposed: ${forbidden.join(', ')}`;
      this.guardViolations.push(reason);
      return reason;
    }
    if (this.guard.requireServer) {
      const server = servers.find((s) => s.name === this.guard.requireServer);
      if (!server || server.status !== 'connected') {
        const reason = `${this.guard.requireServer} MCP server unavailable at session start (status: ${server?.status ?? 'not listed'})`;
        this.guardViolations.push(reason);
        return reason;
      }
    }
    if (this.guard.requireAdoConnector) {
      const ado = servers.find((s) => s.name === ADO_SERVER_NAME);
      if (!ado || ado.status !== 'connected') {
        const reason = `Azure DevOps MCP connector unavailable at session start (status: ${ado?.status ?? 'not listed'})`;
        this.guardViolations.push(reason);
        return reason;
      }
    }
  }

  private onAssistant(event: Record<string, unknown>): string | void {
    const message = event.message as Record<string, unknown> | undefined;
    if (typeof message?.id === 'string' && message.id) this.messageIds.add(message.id);
    const content = Array.isArray(message?.content) ? message.content : [];
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      const b = block as Record<string, unknown>;
      if (b.type !== 'tool_use') continue;
      const name = String(b.name ?? '');
      const call: ToolCall = { toolUseId: String(b.id ?? ''), name, input: b.input, resultText: null, isError: false };
      this.toolCalls.push(call);
      this.byId.set(call.toolUseId, call);
      if (name !== 'StructuredOutput' && !this.allowed.has(name) && (this.guard.withheldTools ?? []).includes(name) && this.withheldAttempts.length < MAX_WITHHELD_ATTEMPTS) {
        this.withheldAttempts.push(name);
        continue;
      }
      if (name !== 'StructuredOutput' && !this.allowed.has(name)) {
        const reason = `agent attempted a tool outside the session allowlist: ${name}`;
        this.guardViolations.push(reason);
        return reason;
      }
    }
  }

  private onUser(event: Record<string, unknown>): void {
    const message = event.message as Record<string, unknown> | undefined;
    const content = Array.isArray(message?.content) ? message.content : [];
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      const b = block as Record<string, unknown>;
      if (b.type !== 'tool_result') continue;
      const call = this.byId.get(String(b.tool_use_id ?? ''));
      if (!call) continue;
      call.resultText = toolResultText(b.content);
      call.isError = b.is_error === true;
      // Persisted outputs are deleted when a --no-session-persistence session ends: read them now.
      const spill = this.guard.claudeConfigDir ? readSpill(call.resultText, this.guard.claudeConfigDir) : readSpill(call.resultText);
      if (spill.spilled) {
        call.spill = { path: spill.path, read: spill.content !== null, error: spill.error };
        if (spill.content !== null) call.resultText = spill.content;
      }
    }
  }

  private onResult(event: Record<string, unknown>): void {
    this.result = {
      subtype: asString(event.subtype),
      isError: event.is_error === true,
      resultText: asString(event.result),
      structuredOutput: event.structured_output ?? null,
      totalCostUsd: typeof event.total_cost_usd === 'number' ? event.total_cost_usd : null,
      numTurns: typeof event.num_turns === 'number' ? event.num_turns : null,
      durationMs: typeof event.duration_ms === 'number' ? event.duration_ms : null,
      permissionDenials: Array.isArray(event.permission_denials) ? event.permission_denials : [],
      apiErrorStatus: event.api_error_status ?? null,
      terminalReason: asString(event.terminal_reason),
      usage: tokenUsageOf(event.usage),
    };
  }
}
