import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { ApiError } from './api';

/**
 * Presentation primitives. Every string from Azure DevOps, Claude or artifacts is rendered as a React
 * text node (escaped); nothing in this UI uses dangerouslySetInnerHTML or builds markup from data.
 */

export function Badge({ tone = 'neutral', children, title }: { tone?: 'neutral' | 'ok' | 'warn' | 'bad' | 'info'; children: ReactNode; title?: string }) {
  return <span className={`badge badge-${tone}`} title={title}>{children}</span>;
}

const TONES: Record<string, 'ok' | 'warn' | 'bad' | 'info' | 'neutral'> = {
  complete: 'ok', completed: 'ok', approved: 'ok', Approved: 'ok', Published: 'ok', published: 'ok', verified: 'ok', valid: 'ok', created: 'ok', full: 'ok',
  incomplete: 'warn', partial: 'warn', NeedsReview: 'warn', ReadyForApproval: 'info', Draft: 'neutral', unverified: 'warn', cancelled: 'warn', pending: 'warn', preview: 'info',
  failed: 'bad', invalid: 'bad', PublicationFailed: 'bad', error: 'bad', blocked: 'bad', Excluded: 'neutral', running: 'info', queued: 'info',
  Pending: 'warn', Invalidated: 'bad', Blocked: 'bad', Denied: 'bad', NeedsAssessment: 'warn',
};
export function Status({ value }: { value: string | null | undefined }) {
  const v = value ?? 'unknown';
  return <Badge tone={TONES[v] ?? 'neutral'}>{v}</Badge>;
}

export function Section({ title, children, defaultOpen = true, count, testId }: { title: string; children: ReactNode; defaultOpen?: boolean; count?: number | string; testId?: string }) {
  return (
    <details className="section" open={defaultOpen} data-testid={testId}>
      <summary><span>{title}</span>{count !== undefined && <span className="count">{count}</span>}</summary>
      <div className="section-body">{children}</div>
    </details>
  );
}

/** Multi-line plain text (ticket fields are normalized server-side to text; markup stays inert). */
export function Text({ value, empty = '—' }: { value: string | null | undefined; empty?: string }) {
  return value ? <div className="text">{value}</div> : <span className="muted">{empty}</span>;
}

export function Json({ value }: { value: unknown }) {
  return <pre className="json">{JSON.stringify(value, null, 2)}</pre>;
}

export function ErrorBox({ error, onDismiss }: { error: unknown; onDismiss?: () => void }) {
  if (!error) return null;
  const message = error instanceof Error ? error.message : String(error);
  const status = error instanceof ApiError ? error.status : null;
  return (
    <div className="alert alert-bad" role="alert">
      <strong>{status === 409 ? 'Changed elsewhere' : status === 503 ? 'Unavailable' : 'Error'}:</strong> {message}
      {status === 409 && <span className="muted"> Reload to see the current state.</span>}
      {onDismiss && <button className="link" onClick={onDismiss}>Dismiss</button>}
    </div>
  );
}

export function Notice({ tone = 'info', children }: { tone?: 'info' | 'warn' | 'bad' | 'ok'; children: ReactNode }) {
  return <div className={`alert alert-${tone}`}>{children}</div>;
}

export function Spinner({ label = 'Loading' }: { label?: string }) {
  return <div className="spinner" role="status"><span className="dot" />{label}...</div>;
}

export function Empty({ children }: { children: ReactNode }) { return <div className="empty">{children}</div>; }

export function KV({ rows }: { rows: Array<[string, ReactNode]> }) {
  return (
    <dl className="kv">
      {rows.map(([k, v]) => (<div key={k}><dt>{k}</dt><dd>{v ?? <span className="muted">—</span>}</dd></div>))}
    </dl>
  );
}

export function List({ items, empty = 'None.' }: { items: ReactNode[]; empty?: string }) {
  if (!items.length) return <span className="muted">{empty}</span>;
  return <ul className="list">{items.map((x, i) => <li key={i}>{x}</li>)}</ul>;
}

export const fmtDuration = (ms: number | null | undefined): string => {
  if (ms === null || ms === undefined) return '—';
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
};
export const fmtTime = (iso: string | null | undefined): string => (iso ? new Date(iso).toLocaleString() : '—');
export const fmtCost = (usd: number | null | undefined): string => (usd === null || usd === undefined ? '—' : `$${usd.toFixed(4)} (CLI estimate)`);

/** Loads data for a key; `reload` re-fetches. Stale responses from earlier keys are ignored. */
export function useLoad<T>(load: (() => Promise<T>) | null, deps: unknown[]): { data: T | null; error: unknown; loading: boolean; reload: () => void; setData: (d: T) => void } {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(false);
  const [tick, setTick] = useState(0);
  const seq = useRef(0);
  useEffect(() => {
    if (!load) { setData(null); setError(null); return; }
    const mine = ++seq.current;
    setLoading(true);
    setError(null);
    load().then((d) => { if (mine === seq.current) { setData(d); setLoading(false); } }, (e: unknown) => { if (mine === seq.current) { setError(e); setLoading(false); } });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick]);
  const reload = useCallback(() => setTick((t) => t + 1), []);
  return { data, error, loading, reload, setData };
}

/** Wraps a mutating action with busy and error state. */
export function useAction(): { busy: boolean; error: unknown; run: <T>(fn: () => Promise<T>) => Promise<T | undefined>; clear: () => void } {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const run = useCallback(async <T,>(fn: () => Promise<T>): Promise<T | undefined> => {
    setBusy(true);
    setError(null);
    try { return await fn(); } catch (e) { setError(e); return undefined; } finally { setBusy(false); }
  }, []);
  return { busy, error, run, clear: () => setError(null) };
}
