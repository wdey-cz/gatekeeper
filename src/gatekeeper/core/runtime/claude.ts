import { ADO_TOOL_PREFIX, ALLOWED_READ_TOOLS, DISALLOWED_TOOLS } from '../config';
import { CANCELLED, runProcess, type RunProcessResult } from './process';
import { StreamCollector, type InitInfo, type ResultInfo, type ToolCall } from './stream';
import { buildChildEnv } from './childEnv';
import type { SessionDescriptor } from './session';

export type RuntimeFailureKind =
  | 'spawn-error'
  | 'timeout'
  | 'guard-violation'
  | 'connector-unavailable'
  | 'malformed-output'
  | 'cli-exit'
  | 'no-result'
  | 'budget-exceeded'
  | 'agent-error'
  | 'missing-structured-output'
  | 'cancelled';

export interface RuntimeFailure {
  kind: RuntimeFailureKind;
  message: string;
}

export interface ClaudeRunRequest {
  executable: string;
  /** Leading arguments before the CLI flags, e.g. a script path when the executable is node (tests). */
  executablePrefixArgs?: readonly string[];
  cwd: string;
  prompt: string;
  appendSystemPrompt: string;
  jsonSchema: Record<string, unknown>;
  model: string;
  timeoutMs: number;
  maxBudgetUsd: number;
  maxMcpOutputTokens: number;
  baseEnv?: NodeJS.ProcessEnv;
  /** Claude config directory that contains persisted tool results (defaults to ~/.claude). */
  claudeConfigDir?: string;
  /**
   * 'ado-read' (default): read-only ADO connector tools. 'none': no tools and no MCP servers at all; the
   * only tool is StructuredOutput (generation and review passes work from the supplied source pack).
   */
  toolProfile?: ToolProfile;
  /** Sets CLAUDE_CODE_MAX_OUTPUT_TOKENS for the child when given (the CLI caps it at the model limit). */
  maxOutputTokens?: number;
  /** Required for toolProfile 'ado-publish': the exact write tools, the guard hook settings and its environment. */
  publish?: PublishSessionSpec;
  /** Required for toolProfile 'browser': the local Playwright MCP server, its tools and the guard hook. */
  browser?: BrowserSessionSpec;
  /** Required for toolProfile 'planner-agent': the named agent, its Playwright Test MCP server, tools and guard hook. */
  plannerAgent?: PlannerAgentSessionSpec;
  /**
   * Trusted job-stage metadata, set by the orchestrator that builds this request (Milestone R.3). Used
   * for progress reporting only; it never changes tools, permissions, guards or the environment.
   */
  session?: SessionDescriptor;
  /**
   * Multi-turn session (planner agent batches): one process, several user turns. `prompt` is the first turn; after each turn's result event
   * `next` decides the following one. Input is `--input-format stream-json`, there is no `--json-schema` (so no structured output is required),
   * and every turn's result must be a success. One session, one process, one MCP server and browser across all turns.
   */
  conversation?: ClaudeConversation;
  /** Cancels the session (process tree terminated; failure kind "cancelled"). */
  signal?: AbortSignal;
  /** Progress for local UIs: session start, each tool call name, and the result. Never includes tool content. */
  onProgress?: (event: ClaudeProgress) => void;
}

/** What to do after a turn finished: send the next user message, end the session, or abort it with a reason (a failed turn). */
export type ConversationStep = { message: string } | { done: true } | { abort: string };
export interface ClaudeConversation {
  /** Called after each turn's result event with that result and the 0-based turn index. Must be synchronous and must not throw. */
  next: (result: ResultInfo, turn: number) => ConversationStep;
}

/** One stream-json input line (a user turn), newline terminated. */
export const userTurn = (text: string): string => `${JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } })}\n`;

export interface ClaudeProgress {
  kind: 'started' | 'init' | 'tool' | 'finished';
  detail: string;
}

/**
 * 'ado-read': read-only ADO tools. 'none': no tools at all. 'ado-publish': only the listed MCP write
 * tools, which are deliberately NOT pre-approved; each call needs an explicit "allow" from the guard hook.
 */
export type ToolProfile = 'ado-read' | 'none' | 'ado-publish' | 'browser' | 'planner-agent';

/** MCP server name used for the local Playwright server in browser sessions. */
export const BROWSER_SERVER_NAME = 'playwright';
export const BROWSER_TOOL_PREFIX = `mcp__${BROWSER_SERVER_NAME}__`;

/** The standalone Planner agent session: one named agent, Playwright Test MCP only (no gateway, no ADO). */
export const PLANNER_SERVER_NAME = 'playwright-test';
export const PLANNER_TOOL_PREFIX = `mcp__${PLANNER_SERVER_NAME}__`;

export interface PlannerAgentSessionSpec {
  /** The named agent to run as the main session (`--agent`). */
  agent: string;
  /** --mcp-config JSON naming exactly one server, PLANNER_SERVER_NAME. */
  mcpConfigJson: string;
  /** Built-in tools the agent may use (for example Read, Write). */
  builtinTools: string[];
  /** Full MCP tool names the agent may use; each call still needs an "allow" from the guard hook. */
  tools: string[];
  /** Full MCP tool names that must not be exposed at all. */
  disallowedTools: string[];
  /** --settings JSON that registers the PreToolUse guard hook. */
  settingsJson: string;
  /** Non-secret guard variables (policy path and SHA-256). */
  env: Record<string, string>;
}

/**
 * Browser discovery session: only the local Playwright MCP server (no claude.ai connectors, no built-in
 * tools). The listed tools are exposed but not pre-approved; under dontAsk each call runs only when the
 * PreToolUse guard returns "allow".
 */
export interface BrowserSessionSpec {
  /** --mcp-config JSON naming exactly one server, BROWSER_SERVER_NAME, on a local URL. */
  mcpConfigJson: string;
  /** Full tool names, e.g. mcp__playwright__browser_navigate. */
  tools: string[];
  /** Playwright tools that must not even be exposed (scripting, typing, uploads, ...). */
  disallowedTools: string[];
  settingsJson: string;
  env: Record<string, string>;
}

export interface PublishSessionSpec {
  /** Full MCP tool names, e.g. mcp__claude_ai_Azure_DevOps_Standard__wit_work_item_write. */
  tools: string[];
  /** --settings JSON that registers the PreToolUse guard hook. */
  settingsJson: string;
  /** Non-secret variables for the guard hook (authorization file path and SHA-256). */
  env: Record<string, string>;
}

/** Every ADO connector tool name the runtime knows about. */
export const ALL_ADO_TOOLS: readonly string[] = [...new Set([...ALLOWED_READ_TOOLS.filter((t) => t.startsWith(ADO_TOOL_PREFIX)), ...DISALLOWED_TOOLS])];

export interface ClaudeRunOutcome {
  ok: boolean;
  failure: RuntimeFailure | null;
  init: InitInfo | null;
  result: ResultInfo | null;
  toolCalls: ToolCall[];
  process: Pick<RunProcessResult, 'exitCode' | 'signal' | 'timedOut' | 'durationMs'>;
  stderrTail: string;
  args: string[];
  /** Model responses in this session as the stream showed them (null when it showed none). Absent on outcomes built by hand. */
  llmCalls?: number | null;
}

// Credential names refused for any Claude process are in childEnv.ts (NEVER_FORWARDED, CREDENTIAL_NAME).

/**
 * The Workspace's "Unlock budget" switch (V2 header). While it returns true, sessions start without --max-budget-usd, so no budget cap stops them;
 * timeouts, tool-call limits, turn checks and guards still apply. The Workspace registers its stored switch here when it starts (one Workspace per
 * process); without a Workspace every session keeps its cap.
 */
let budgetUnlocked: () => boolean = () => false;
export function setBudgetUnlockSource(source: () => boolean): void { budgetUnlocked = source; }

export function buildClaudeArgs(request: ClaudeRunRequest): string[] {
  const profile = request.toolProfile ?? 'ado-read';
  let tools: string[];
  if (profile === 'none') {
    // Verified on CLI 2.1.335: init.tools is exactly ["StructuredOutput"] and mcp_servers is [].
    tools = ['--tools', '', '--strict-mcp-config'];
  } else if (profile === 'ado-publish') {
    const spec = request.publish;
    if (!spec || spec.tools.length === 0) throw new Error('toolProfile ado-publish requires publish.tools and publish.settingsJson.');
    for (const t of spec.tools) if (!ALL_ADO_TOOLS.includes(t)) throw new Error(`Unknown ADO tool for publication: ${t}`);
    // Write tools are exposed but not pre-approved: under dontAsk the CLI denies them unless the guard
    // hook returns "allow" for an exactly authorized call (fail-closed; verified on CLI 2.1.335).
    tools = ['--tools', 'ToolSearch', '--allowedTools', 'ToolSearch', '--disallowedTools', ALL_ADO_TOOLS.filter((t) => !spec.tools.includes(t)).join(','), '--settings', spec.settingsJson];
  } else if (profile === 'browser') {
    const spec = request.browser;
    if (!spec || spec.tools.length === 0) throw new Error('toolProfile browser requires browser.tools, browser.mcpConfigJson and browser.settingsJson.');
    for (const t of [...spec.tools, ...spec.disallowedTools]) if (!t.startsWith(BROWSER_TOOL_PREFIX)) throw new Error(`Not a browser tool: ${t}`);
    const servers = Object.entries((JSON.parse(spec.mcpConfigJson) as { mcpServers?: Record<string, { url?: string }> }).mcpServers ?? {});
    if (servers.length !== 1 || servers[0][0] !== BROWSER_SERVER_NAME || !/^http:\/\/(127\.0\.0\.1|localhost):\d+\/mcp$/.test(servers[0][1].url ?? '')) {
      throw new Error('The browser session must configure exactly the local Playwright MCP server.');
    }
    tools = [
      '--strict-mcp-config', '--mcp-config', spec.mcpConfigJson,
      '--tools', 'ToolSearch', '--allowedTools', 'ToolSearch',
      '--disallowedTools', [...ALL_ADO_TOOLS, ...spec.disallowedTools].join(','),
      '--settings', spec.settingsJson,
    ];
  } else if (profile === 'planner-agent') {
    const spec = request.plannerAgent;
    if (!spec || !/^[a-z][a-z0-9-]{1,60}$/.test(spec.agent) || spec.tools.length === 0) throw new Error('toolProfile planner-agent requires plannerAgent.agent, tools, mcpConfigJson and settingsJson.');
    for (const t of [...spec.tools, ...spec.disallowedTools]) if (!t.startsWith(PLANNER_TOOL_PREFIX)) throw new Error(`Not a planner tool: ${t}`);
    const servers = Object.entries((JSON.parse(spec.mcpConfigJson) as { mcpServers?: Record<string, unknown> }).mcpServers ?? {});
    if (servers.length !== 1 || servers[0][0] !== PLANNER_SERVER_NAME) throw new Error('The planner agent session must configure exactly the Playwright Test MCP server.');
    // The named agent is the main session (no orchestrator, no subagent). MCP tools are exposed but not pre-approved: under dontAsk each call
    // runs only when the PreToolUse guard returns "allow" (fail closed). No claude.ai connector, so no ADO tool, is loaded.
    tools = [
      '--agent', spec.agent,
      '--strict-mcp-config', '--mcp-config', spec.mcpConfigJson,
      '--tools', ['ToolSearch', ...spec.builtinTools].join(','), '--allowedTools', 'ToolSearch',
      '--disallowedTools', [...ALL_ADO_TOOLS, ...spec.disallowedTools].join(','),
      '--settings', spec.settingsJson,
    ];
  } else {
    tools = ['--tools', 'ToolSearch', '--allowedTools', ALLOWED_READ_TOOLS.join(','), '--disallowedTools', DISALLOWED_TOOLS.join(',')];
  }
  return [
    '-p',
    ...(request.conversation ? ['--input-format', 'stream-json'] : []),
    '--output-format', 'stream-json',
    '--verbose',
    '--setting-sources', 'project',
    '--model', request.model,
    ...tools,
    '--permission-mode', 'dontAsk',
    '--permission-prompts', 'none',
    '--no-session-persistence',
    ...(budgetUnlocked() ? [] : ['--max-budget-usd', String(request.maxBudgetUsd)]),
    ...(request.conversation ? [] : ['--json-schema', JSON.stringify(request.jsonSchema)]),
    '--append-system-prompt', request.appendSystemPrompt,
  ];
}

/**
 * The child environment (Milestone R.3): deny by default. Only the profile's allowlisted inherited
 * variables (see childEnv.ts), the orchestrator's own settings and, for the publication and browser
 * profiles, their guard handoff variables from the trusted parent. Everything else, including other
 * settings, URLs, reviewer lists, unrelated credentials and guard values found in the parent
 * environment, is dropped. The session descriptor plays no part: it is not an authorization input.
 */
export function buildClaudeEnv(request: Pick<ClaudeRunRequest, 'baseEnv' | 'maxMcpOutputTokens' | 'toolProfile' | 'maxOutputTokens' | 'publish' | 'browser' | 'plannerAgent'>): NodeJS.ProcessEnv {
  const profile = request.toolProfile ?? 'ado-read';
  const set: Record<string, string> = {};
  if (profile !== 'none') {
    // claude.ai connectors load asynchronously in print mode; without this the first turn starts
    // before the ADO tools exist (verified in Milestone 0).
    set.MCP_CONNECTION_NONBLOCKING = '0';
    set.MAX_MCP_OUTPUT_TOKENS = String(request.maxMcpOutputTokens);
  }
  if (request.maxOutputTokens !== undefined) set.CLAUDE_CODE_MAX_OUTPUT_TOKENS = String(request.maxOutputTokens);
  const handoff = profile === 'ado-publish' ? request.publish?.env : profile === 'browser' ? request.browser?.env : profile === 'planner-agent' ? request.plannerAgent?.env : undefined;
  return buildChildEnv(profile, request.baseEnv ?? process.env, set, handoff ?? {});
}

function classify(proc: RunProcessResult, collector: StreamCollector, requireStructured = true): RuntimeFailure | null {
  if (proc.spawnError) return { kind: 'spawn-error', message: proc.spawnError };
  if (proc.timedOut) return { kind: 'timeout', message: `Claude CLI did not finish within the time limit (${proc.durationMs} ms); process tree terminated.` };
  if (proc.aborted === CANCELLED) return { kind: 'cancelled', message: 'The Claude session was cancelled by the user; the process tree was terminated.' };
  if (proc.aborted) {
    const connector = /connector unavailable|MCP server unavailable/.test(proc.aborted);
    const malformed = collector.malformedLines.length > 0;
    return {
      kind: connector ? 'connector-unavailable' : malformed ? 'malformed-output' : 'guard-violation',
      message: `Run aborted: ${proc.aborted}.`,
    };
  }
  if (collector.malformedLines.length > 0) return { kind: 'malformed-output', message: 'stdout was not valid stream-json.' };
  const result = collector.result;
  if (!result) {
    return {
      kind: proc.exitCode === 0 ? 'no-result' : 'cli-exit',
      message: `Claude CLI exited with code ${proc.exitCode ?? 'null'} without a result event.`,
    };
  }
  if (result.subtype && /budget/i.test(result.subtype)) {
    return { kind: 'budget-exceeded', message: `Run stopped by the configured budget cap (${result.subtype}). Raise the cap in .env (GATEKEEPER_*_MAX_BUDGET_USD) or use Unlock budget in the Workspace header.` };
  }
  if (result.isError || result.subtype !== 'success') {
    const status = result.apiErrorStatus ? ` (API status ${String(result.apiErrorStatus)})` : '';
    return { kind: 'agent-error', message: `Agent run failed: ${result.subtype ?? 'unknown'}${status}. ${result.resultText ?? ''}`.trim() };
  }
  if (proc.exitCode !== 0) return { kind: 'cli-exit', message: `Claude CLI exited with code ${proc.exitCode}.` };
  if (requireStructured && (result.structuredOutput === null || result.structuredOutput === undefined)) {
    return { kind: 'missing-structured-output', message: 'The agent finished without structured output.' };
  }
  return null;
}

/** Runs one bounded, read-only headless Claude session. Never retries. */
export async function runClaude(request: ClaudeRunRequest): Promise<ClaudeRunOutcome> {
  const profile = request.toolProfile ?? 'ado-read';
  const publishTools = profile === 'ado-publish' ? (request.publish?.tools ?? []) : [];
  const browserTools = profile === 'browser' ? (request.browser?.tools ?? []) : [];
  const plannerTools = profile === 'planner-agent' ? [...(request.plannerAgent?.builtinTools ?? []), ...(request.plannerAgent?.tools ?? [])] : [];
  const collector = new StreamCollector({
    allowedTools: profile === 'ado-read' ? ALLOWED_READ_TOOLS : profile === 'ado-publish' ? ['ToolSearch', ...publishTools] : profile === 'browser' ? ['ToolSearch', ...browserTools] : profile === 'planner-agent' ? ['ToolSearch', ...plannerTools] : [],
    requireAdoConnector: profile === 'ado-read' || profile === 'ado-publish',
    requireServer: profile === 'browser' ? BROWSER_SERVER_NAME : profile === 'planner-agent' ? PLANNER_SERVER_NAME : undefined,
    forbidToolPrefixes: profile === 'browser' || profile === 'planner-agent' ? ['mcp__claude_ai_'] : undefined,
    ...(profile === 'planner-agent' && request.plannerAgent ? { withheldTools: request.plannerAgent.disallowedTools } : {}),
    forbidAnyTools: profile === 'none',
    permittedWriteTools: publishTools,
    claudeConfigDir: request.claudeConfigDir,
  });
  const args = buildClaudeArgs(request);
  request.onProgress?.({ kind: 'started', detail: `Claude session (${profile}, model ${request.model})` });
  const conversation = request.conversation;
  let turnInput: { write: (text: string) => void; end: () => void } | null = null;
  let seenResult = collector.result;
  let turn = 0;
  const proc = await runProcess({
    command: request.executable,
    args: [...(request.executablePrefixArgs ?? []), ...args],
    cwd: request.cwd,
    env: buildClaudeEnv(request),
    stdin: conversation ? userTurn(request.prompt) : request.prompt,
    timeoutMs: request.timeoutMs,
    signal: request.signal,
    ...(conversation ? { onStart: (io: { write: (text: string) => void; end: () => void }) => { turnInput = io; } } : {}),
    onStdoutLine: (line) => {
      const calls = collector.toolCalls.length;
      const hadInit = collector.init !== null;
      const reason = collector.handleLine(line);
      if (request.onProgress) {
        if (!hadInit && collector.init) request.onProgress({ kind: 'init', detail: `model ${collector.init.model ?? 'unknown'}` });
        for (const c of collector.toolCalls.slice(calls)) request.onProgress({ kind: 'tool', detail: c.name });
      }
      if (reason) return reason;
      if (conversation && turnInput && collector.result !== seenResult && collector.result) {
        // A turn finished: the caller decides the next one. A turn that is not a success ends the whole session.
        seenResult = collector.result;
        const step = conversation.next(collector.result, turn++);
        if ('abort' in step) return step.abort;
        if ('done' in step) turnInput.end(); else turnInput.write(userTurn(step.message));
      }
      return undefined;
    },
  });
  request.onProgress?.({ kind: 'finished', detail: `exit ${proc.exitCode ?? 'none'} after ${Math.round(proc.durationMs / 1000)} s` });
  const failure = classify(proc, collector, !conversation);
  return {
    ok: failure === null,
    failure,
    init: collector.init,
    result: collector.result,
    llmCalls: collector.llmCalls,
    toolCalls: collector.toolCalls,
    process: { exitCode: proc.exitCode, signal: proc.signal, timedOut: proc.timedOut, durationMs: proc.durationMs },
    stderrTail: proc.stderr.slice(-2000),
    args,
  };
}
