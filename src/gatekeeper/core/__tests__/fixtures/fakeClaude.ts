// Fake Claude CLI runtime for tests: scripted structured outcomes, no subprocess, no subscription usage.
import type { ClaudeRunOutcome, ClaudeRunRequest } from '../../runtime/claude';
import { CANCELLED } from '../../runtime/process';
import { syntheticToolCalls } from './synthetic';

export function outcome(structured: unknown, opts: { ok?: boolean; ado?: boolean; kind?: string; message?: string } = {}): ClaudeRunOutcome {
  const ok = opts.ok ?? true;
  return {
    ok,
    failure: ok ? null : { kind: (opts.kind ?? 'agent-error') as never, message: opts.message ?? 'synthetic failure' },
    init: { model: 'claude-test', permissionMode: 'dontAsk', tools: opts.ado ? ['ToolSearch'] : ['StructuredOutput'], mcpServers: [], sessionId: 's', claudeCodeVersion: 't' },
    result: ok ? { subtype: 'success', isError: false, resultText: '', structuredOutput: structured, totalCostUsd: 0.25, numTurns: 3, durationMs: 1, permissionDenials: [], apiErrorStatus: null, terminalReason: null } : null,
    toolCalls: opts.ado ? syntheticToolCalls() : [],
    process: { exitCode: ok ? 0 : 1, signal: null, timedOut: false, durationMs: 1000 },
    stderrTail: '',
    args: [],
  };
}

/** Returns the given outcomes in order and records every request; an extra session fails the test. */
export function scripted(...outcomes: ClaudeRunOutcome[]) {
  const requests: ClaudeRunRequest[] = [];
  const run = async (req: ClaudeRunRequest): Promise<ClaudeRunOutcome> => {
    requests.push(req);
    req.onProgress?.({ kind: 'started', detail: req.toolProfile ?? 'none' });
    const next = outcomes.shift();
    if (!next) throw new Error('unexpected extra Claude session');
    req.onProgress?.({ kind: 'finished', detail: next.ok ? 'ok' : 'failed' });
    return next;
  };
  return { run, requests };
}

/** A session that reports progress and then waits until it is aborted (or released), like a long CLI run. */
export function slow(progress: string[] = []) {
  let release: ((o: ClaudeRunOutcome) => void) | null = null;
  let startedResolve: () => void = () => {};
  const started = new Promise<void>((resolve) => { startedResolve = resolve; });
  const run = (req: ClaudeRunRequest): Promise<ClaudeRunOutcome> => new Promise((resolve) => {
    req.onProgress?.({ kind: 'started', detail: req.toolProfile ?? 'none' });
    for (const p of progress) req.onProgress?.({ kind: 'tool', detail: p });
    release = resolve;
    startedResolve();
    req.signal?.addEventListener('abort', () => resolve(outcome(null, { ok: false, kind: 'cancelled', message: CANCELLED })), { once: true });
  });
  return { run, started, release: (o: ClaudeRunOutcome) => release?.(o) };
}
