import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { BROWSER_SERVER_NAME, BROWSER_TOOL_PREFIX, runClaude, type ClaudeRunOutcome, type ClaudeRunRequest } from '../runtime/claude';
import type { SessionDescriptor } from '../runtime/session';
import { resolveClaudeExecutable } from '../runtime/executable';
import type { BrowserCheckConfig } from './config';

/** Playwright MCP tools a discovery session may call (each call is still checked by the guard hook). */
export const DISCOVERY_TOOLS = [
  'browser_navigate', 'browser_navigate_back', 'browser_snapshot', 'browser_click', 'browser_hover', 'browser_press_key',
  'browser_wait_for', 'browser_tabs', 'browser_console_messages', 'browser_network_requests',
].map((t) => BROWSER_TOOL_PREFIX + t);

/**
 * Tools never exposed to a discovery session: scripting, typing and form filling, uploads and drops,
 * screenshots (images could show patient data), per-request payloads, text search with surrounding
 * context, dialogs and browser-level changes.
 */
export const WITHHELD_TOOLS = [
  'browser_evaluate', 'browser_run_code_unsafe', 'browser_type', 'browser_fill_form', 'browser_select_option',
  'browser_file_upload', 'browser_drop', 'browser_drag', 'browser_take_screenshot', 'browser_network_request',
  'browser_find', 'browser_handle_dialog', 'browser_close', 'browser_resize', 'browser_emulate_media',
].map((t) => BROWSER_TOOL_PREFIX + t);

export const GUARD_SCRIPT = path.resolve(__dirname, 'guard', 'browserGuard.ts');

/** Whole-page snapshots are limited to this depth (page skeleton); detail needs a target element. */
export const SNAPSHOT_MAX_DEPTH = 4;

export function browserGuardSettingsJson(script = GUARD_SCRIPT): string {
  const p = script.replace(/\\/g, '/');
  if (/["\r\n]/.test(p)) throw new Error('The guard script path contains characters that cannot be quoted safely.');
  // Plain Node runs the TypeScript guard through type stripping; no build step and no extra dependency.
  return JSON.stringify({ hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: `node --no-warnings "${p}"`, timeout: 30 }] }] } });
}

export interface BrowserSessionResult {
  name: string;
  ok: boolean;
  failure: string | null;
  structured: unknown;
  model: string | null;
  claudeCodeVersion: string | null;
  playwrightServerStatus: string | null;
  exposedBrowserTools: string[];
  toolCalls: Array<{ tool: string; isError: boolean }>;
  guard: Array<{ tool: string; decision: string; reason: string }>;
  costUsd: number | null;
  turns: number | null;
  durationMs: number;
}

/**
 * Historical pre-filter (Milestone 4A): no Devtest URLs, SSO account, QAstage or ADO settings. Since R.3 the
 * browser session environment is the allowlist of runtime/childEnv.ts, which already drops all of them, so
 * sessions no longer use this (Milestone R.4); it is kept for compatibility only.
 */
export function browserClaudeBaseEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(source)) if (!/^(DEVTEST_|QASTAGE_|SSO_|ADO_)/i.test(k)) env[k] = v;
  return env;
}

export async function runBrowserSession(config: BrowserCheckConfig, input: {
  name: string;
  sessionDir: string;
  serverUrl: string;
  systemPrompt: string;
  prompt: string;
  schema: Record<string, unknown>;
  maxToolCalls?: number;
  run?: (r: ClaudeRunRequest) => Promise<ClaudeRunOutcome>;
  executable?: string;
  executablePrefixArgs?: readonly string[];
  /** Execution sessions (Milestone 4B.2): their own tool set, withheld tools and guard policy fields. */
  tools?: string[];
  withheldTools?: string[];
  policyExtra?: Record<string, unknown>;
  snapshotMaxDepth?: number;
  signal?: AbortSignal;
  onProgress?: ClaudeRunRequest['onProgress'];
  /** Trusted job-stage metadata (Milestone R.3); reporting only. */
  session?: SessionDescriptor;
}): Promise<BrowserSessionResult> {
  mkdirSync(input.sessionDir, { recursive: true });
  const logFile = path.join(input.sessionDir, 'guard-log.jsonl');
  const policy = JSON.stringify({
    expiresAt: new Date(Date.now() + config.sessionTimeoutMs + 60_000).toISOString(),
    logFile,
    allowedTools: input.tools ?? DISCOVERY_TOOLS,
    allowedHosts: config.appHosts,
    maxCalls: input.maxToolCalls ?? config.maxToolCalls,
    snapshotMaxDepth: input.snapshotMaxDepth ?? SNAPSHOT_MAX_DEPTH,
    ...(input.policyExtra ?? {}),
  }, null, 2);
  const policyFile = path.join(input.sessionDir, 'guard-policy.json');
  writeFileSync(policyFile, policy, { encoding: 'utf8', flag: 'wx' });
  const mcpConfigJson = JSON.stringify({ mcpServers: { [BROWSER_SERVER_NAME]: { type: 'http', url: input.serverUrl } } });

  const outcome = await (input.run ?? runClaude)({
    executable: input.executable ?? resolveClaudeExecutable(config.claudePath),
    executablePrefixArgs: input.executablePrefixArgs,
    cwd: config.repoRoot,
    prompt: input.prompt,
    appendSystemPrompt: input.systemPrompt,
    jsonSchema: input.schema,
    model: config.model,
    timeoutMs: config.sessionTimeoutMs,
    maxBudgetUsd: config.budgetUsd,
    maxMcpOutputTokens: 25_000,
    toolProfile: 'browser',
    signal: input.signal,
    onProgress: input.onProgress,
    session: { ...(input.session ?? { stage: 'Unknown' }), toolProfile: 'browser' },
    browser: {
      mcpConfigJson,
      tools: input.tools ?? DISCOVERY_TOOLS,
      disallowedTools: input.withheldTools ?? WITHHELD_TOOLS,
      settingsJson: browserGuardSettingsJson(),
      env: { SM1_BROWSER_GUARD_POLICY: policyFile, SM1_BROWSER_GUARD_SHA256: createHash('sha256').update(policy).digest('hex') },
    },
  });

  let guard: BrowserSessionResult['guard'] = [];
  try {
    guard = readFileSync(logFile, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l) as { tool: string; decision: string; reason: string })
      .map(({ tool, decision, reason }) => ({ tool, decision, reason }));
  } catch { guard = []; }
  const server = outcome.init?.mcpServers.find((s) => s.name === BROWSER_SERVER_NAME);
  return {
    name: input.name,
    ok: outcome.ok,
    failure: outcome.failure ? `${outcome.failure.kind}: ${outcome.failure.message}` : null,
    structured: outcome.result?.structuredOutput ?? null,
    model: outcome.init?.model ?? null,
    claudeCodeVersion: outcome.init?.claudeCodeVersion ?? null,
    playwrightServerStatus: server?.status ?? null,
    exposedBrowserTools: (outcome.init?.tools ?? []).filter((t) => t.startsWith(BROWSER_TOOL_PREFIX)),
    // Only tool names and error flags are kept: tool results can contain page content.
    toolCalls: outcome.toolCalls.filter((c) => c.name !== 'StructuredOutput').map((c) => ({ tool: c.name, isError: c.isError })),
    guard,
    costUsd: outcome.result?.totalCostUsd ?? null,
    turns: outcome.result?.numTurns ?? null,
    durationMs: outcome.process.durationMs,
  };
}
