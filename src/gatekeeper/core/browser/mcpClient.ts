/**
 * Minimal Model Context Protocol client for the Streamable HTTP transport (JSON-RPC over POST, with JSON
 * or server-sent-event responses). Used by the trusted backend to talk to a local Playwright MCP server.
 * It sends nothing but the JSON-RPC body and the session header; no credentials are involved.
 */

export interface McpTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

export interface McpContent { type: string; text?: string; mimeType?: string; data?: string }

export interface McpCallResult { isError: boolean; content: McpContent[]; text: string }

export class McpError extends Error {
  constructor(message: string, readonly code: number | null = null) { super(message); }
}

interface JsonRpcResponse { jsonrpc: '2.0'; id?: number | string; result?: unknown; error?: { code: number; message: string } }

const PROTOCOL_VERSION = '2025-06-18';

/** Extracts JSON-RPC messages from a response body that is either JSON or an SSE stream. */
export function parseMcpBody(contentType: string, body: string): JsonRpcResponse[] {
  if (/text\/event-stream/i.test(contentType)) {
    const out: JsonRpcResponse[] = [];
    for (const event of body.split(/\r?\n\r?\n/)) {
      const data = event.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, '')).join('\n');
      if (data.trim()) out.push(JSON.parse(data) as JsonRpcResponse);
    }
    return out;
  }
  if (!body.trim()) return [];
  const parsed = JSON.parse(body) as JsonRpcResponse | JsonRpcResponse[];
  return Array.isArray(parsed) ? parsed : [parsed];
}

export class McpHttpClient {
  private sessionId: string | null = null;
  private nextId = 1;
  serverInfo: { name?: string; version?: string } | null = null;

  constructor(private readonly url: string, private readonly opts: { timeoutMs: number; fetch?: typeof fetch; clientName?: string } ) {
    const u = new URL(url);
    if (!['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)) throw new McpError('The Playwright MCP server must be local.');
  }

  private async post(message: Record<string, unknown>, timeoutMs = this.opts.timeoutMs): Promise<JsonRpcResponse[]> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await (this.opts.fetch ?? fetch)(this.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'MCP-Protocol-Version': PROTOCOL_VERSION,
          ...(this.sessionId ? { 'Mcp-Session-Id': this.sessionId } : {}),
        },
        body: JSON.stringify(message),
        signal: controller.signal,
        redirect: 'error',
      });
      const sid = res.headers.get('mcp-session-id');
      if (sid) this.sessionId = sid;
      const body = await res.text();
      if (!res.ok && res.status !== 202) throw new McpError(`MCP HTTP ${res.status}: ${body.slice(0, 200)}`);
      return parseMcpBody(res.headers.get('content-type') ?? '', body);
    } catch (error) {
      if (controller.signal.aborted) throw new McpError(`MCP request ${String(message.method)} timed out after ${timeoutMs} ms.`);
      throw error instanceof McpError ? error : new McpError(`MCP request ${String(message.method)} failed: ${(error as Error).message}`);
    } finally {
      clearTimeout(timer);
    }
  }

  private async request(method: string, params: Record<string, unknown>, timeoutMs?: number): Promise<unknown> {
    const id = this.nextId++;
    const messages = await this.post({ jsonrpc: '2.0', id, method, params }, timeoutMs);
    const reply = messages.find((m) => m.id === id);
    if (!reply) throw new McpError(`No response to MCP request ${method}.`);
    if (reply.error) throw new McpError(`MCP ${method} error ${reply.error.code}: ${reply.error.message}`, reply.error.code);
    return reply.result;
  }

  async connect(): Promise<void> {
    const result = await this.request('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: this.opts.clientName ?? 'sm1-browser-check', version: '1.0.0' },
    }) as { serverInfo?: { name?: string; version?: string } };
    this.serverInfo = result?.serverInfo ?? null;
    await this.post({ jsonrpc: '2.0', method: 'notifications/initialized' });
  }

  async listTools(): Promise<McpTool[]> {
    const tools: McpTool[] = [];
    let cursor: string | undefined;
    do {
      const r = await this.request('tools/list', cursor ? { cursor } : {}) as { tools?: McpTool[]; nextCursor?: string };
      tools.push(...(r.tools ?? []));
      cursor = r.nextCursor;
    } while (cursor);
    return tools;
  }

  async callTool(name: string, args: Record<string, unknown> = {}, timeoutMs?: number): Promise<McpCallResult> {
    const r = await this.request('tools/call', { name, arguments: args }, timeoutMs) as { isError?: boolean; content?: McpContent[] };
    const content = r?.content ?? [];
    return { isError: r?.isError === true, content, text: content.filter((c) => c.type === 'text').map((c) => c.text ?? '').join('\n') };
  }

  /** Ends the MCP session (best effort). */
  async close(): Promise<void> {
    if (!this.sessionId) return;
    try {
      await (this.opts.fetch ?? fetch)(this.url, { method: 'DELETE', headers: { 'Mcp-Session-Id': this.sessionId }, signal: AbortSignal.timeout(5000) });
    } catch { /* server may already be gone */ }
    this.sessionId = null;
  }
}
