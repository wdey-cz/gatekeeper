import type { TokenUsage } from '../runtime/stream';
import type { AttemptRecord, StageRecord } from './stages';

/**
 * Run accounting (time, tokens, LLM calls). Every total is computed from the attempt records and from nothing else:
 * attempts are the single source of truth, so a total can be recomputed at any time and a retry or a repeated read can
 * never count the same attempt twice. Failed attempts count. A value that was not reported stays null; it is never
 * estimated and never turned into zero. A total is null when no attempt reported the value, and the number of attempts
 * that did and did not report is kept beside it so a partial total cannot be mistaken for a complete one.
 */

export interface TokenTotals {
  inputTokens: number | null; outputTokens: number | null; thinkingTokens: number | null;
  cacheCreationInputTokens: number | null; cacheReadInputTokens: number | null;
  totalTokens: number | null;
  attemptsWithUsage: number; attemptsWithoutUsage: number;
}
export interface CallTotals { llmCalls: number | null; attemptsCounted: number; attemptsUncounted: number }

type Sample = Pick<AttemptRecord, 'tokens' | 'llmCalls' | 'durationMs' | 'status'>;

const sumKnown = (values: ReadonlyArray<number | null | undefined>): number | null => {
  const known = values.filter((v): v is number => typeof v === 'number');
  return known.length ? known.reduce((a, b) => a + b, 0) : null;
};

/** Attempts that are still running have no usage yet, so they are not counted as "without usage". */
const finished = (a: Sample): boolean => a.status !== 'running';

export function tokenTotals(attempts: readonly Sample[]): TokenTotals {
  const done = attempts.filter(finished);
  const field = (k: keyof TokenUsage): number | null => sumKnown(done.map((a) => a.tokens?.[k]));
  const reported = done.filter((a) => a.tokens !== null && (a.tokens.inputTokens !== null || a.tokens.outputTokens !== null)).length;
  // Total = input + output, over the attempts that reported both. Thinking is part of the output, so it is never added again.
  const both = done.filter((a) => a.tokens && a.tokens.inputTokens !== null && a.tokens.outputTokens !== null);
  return {
    inputTokens: field('inputTokens'), outputTokens: field('outputTokens'), thinkingTokens: field('thinkingTokens'),
    cacheCreationInputTokens: field('cacheCreationInputTokens'), cacheReadInputTokens: field('cacheReadInputTokens'),
    totalTokens: both.length ? both.reduce((n, a) => n + a.tokens!.inputTokens! + a.tokens!.outputTokens!, 0) : null,
    attemptsWithUsage: reported, attemptsWithoutUsage: done.length - reported,
  };
}

export function callTotals(attempts: readonly Sample[]): CallTotals {
  const done = attempts.filter(finished);
  const counted = done.filter((a) => a.llmCalls !== null);
  return { llmCalls: sumKnown(done.map((a) => a.llmCalls)), attemptsCounted: counted.length, attemptsUncounted: done.length - counted.length };
}

/** Execution time: the sum of the attempts' durations. An interrupted attempt has no known duration and adds nothing. */
export const executionMs = (attempts: readonly Sample[]): number => attempts.reduce((n, a) => n + (a.durationMs ?? 0), 0);

export const stageAccounting = (attempts: readonly AttemptRecord[]): Pick<StageRecord, 'executionMs' | 'tokens' | 'llmCalls'> =>
  ({ executionMs: executionMs(attempts), tokens: tokenTotals(attempts), llmCalls: callTotals(attempts) });

/** Whole-run totals, from every attempt of every stage (never from the stage totals, so nothing is added twice). */
export function runAccounting(stages: Record<string, { attempts: readonly AttemptRecord[] }>): { executionMs: number; tokens: TokenTotals; llmCalls: CallTotals } {
  const all = Object.values(stages).flatMap((s) => s.attempts);
  return { executionMs: executionMs(all), tokens: tokenTotals(all), llmCalls: callTotals(all) };
}

/** Usage of the several Claude sessions of one attempt, added field by field; a field no session reported stays null. */
export function sumUsage(parts: ReadonlyArray<TokenUsage | null | undefined>): TokenUsage | null {
  const known = parts.filter((p): p is TokenUsage => !!p);
  if (!known.length) return null;
  const field = (k: keyof TokenUsage): number | null => sumKnown(known.map((p) => p[k]));
  return { inputTokens: field('inputTokens'), outputTokens: field('outputTokens'), thinkingTokens: field('thinkingTokens'), cacheCreationInputTokens: field('cacheCreationInputTokens'), cacheReadInputTokens: field('cacheReadInputTokens') };
}

/** LLM calls of the sessions of one attempt; null when none of them could count its calls. */
export const sumCalls = (parts: ReadonlyArray<number | null | undefined>): number | null => sumKnown(parts);

export function elapsedMs(startedAt: string, completedAt: string | null): number | null {
  if (!completedAt) return null;
  const ms = Date.parse(completedAt) - Date.parse(startedAt);
  return Number.isFinite(ms) && ms >= 0 ? ms : null;
}
