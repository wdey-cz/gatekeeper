import { useState, type ReactNode } from 'react';
import { ApiError, type Job } from './api';

export const errorText = (e: unknown): string => (e instanceof ApiError ? e.message : e instanceof Error ? e.message : String(e));

export function Badge({ kind = 'neutral', children }: { kind?: 'ok' | 'warn' | 'bad' | 'info' | 'neutral'; children: ReactNode }) {
  return <span className={kind === 'neutral' ? 'badge' : `badge badge-${kind}`}>{children}</span>;
}

/**
 * A blocking dialog for a publication job: it covers the page while Azure DevOps is being written, then stays open with the result
 * until the person presses Close. It shows only what the backend reports (the job's stage, state, counts and error).
 */
export function PublishDialog({ job, onCancel, onClose }: { job: Job; onCancel: () => void; onClose: () => void }) {
  const running = job.state === 'queued' || job.state === 'running';
  const seconds = Math.round(job.elapsedMs / 1000);
  const r = job.result as { status?: string; cancelled?: boolean; published?: number; failed?: number } | null;
  const title = running ? 'Publishing to Azure DevOps…' : job.state === 'completed' ? 'Publication complete' : job.state === 'cancelled' ? 'Publication cancelled' : job.state === 'incomplete' ? 'Publication partly complete' : 'Publication failed';
  return (
    <div className="modal-backdrop" data-testid="publish-dialog">
      <div className="modal" role="dialog" aria-modal="true" aria-label={title}>
        <h2>{title}</h2>
        {running ? (
          <>
            <p data-testid="publish-stage">{job.stage || 'starting'}</p>
            <p className="muted small">{seconds} s. Please keep this page open. Nothing else can be changed until the writing has finished.</p>
            <div className="row"><button className="secondary" onClick={onCancel}>Cancel</button><span className="muted small">Cancelling stops between write phases; what was already written is kept and never undone.</span></div>
          </>
        ) : (
          <>
            {r && <p data-testid="publish-result">{r.status ? `Status: ${r.status}. ` : ''}{typeof r.published === 'number' ? `${r.published} case(s) published` : ''}{typeof r.failed === 'number' ? `, ${r.failed} failed` : ''}{r.cancelled ? '. Cancelled before it finished.' : '.'}</p>}
            {job.error && <Notice kind="bad">{job.error}</Notice>}
            <div className="row"><button onClick={onClose}>Close</button></div>
          </>
        )}
      </div>
    </div>
  );
}

export function Notice({ kind = 'info', children }: { kind?: 'info' | 'warn' | 'bad'; children: ReactNode }) {
  return <div className={kind === 'info' ? 'notice' : `notice ${kind}`} role={kind === 'bad' ? 'alert' : 'status'}>{children}</div>;
}

const STATUS_KIND = { pending: 'warn', accepted: 'ok', rejected: 'bad', retired: 'neutral' } as const;
export function StatusBadge({ status }: { status: keyof typeof STATUS_KIND }) { return <Badge kind={STATUS_KIND[status]}>{status}</Badge>; }

/** A button that asks for a written reason first (reject and retire). */
export function ReasonButton({ label, busy, onConfirm, danger = false, min = 1 }: { label: string; busy: boolean; onConfirm: (reason: string) => void; danger?: boolean; min?: number }) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  if (!open) return <button className={danger ? 'small danger' : 'small secondary'} disabled={busy} onClick={() => setOpen(true)}>{label}</button>;
  return (
    <span className="reason">
      <input aria-label={`Reason to ${label.toLowerCase()}`} value={reason} maxLength={2000} onChange={(e) => setReason(e.target.value)} placeholder={`Reason (at least ${min} characters)`} />
      <button className={danger ? 'small danger' : 'small'} disabled={busy || reason.trim().length < min} onClick={() => { onConfirm(reason.trim()); setOpen(false); setReason(''); }}>Confirm {label.toLowerCase()}</button>
      <button className="small secondary" onClick={() => setOpen(false)}>Cancel</button>
    </span>
  );
}

/** One resource, shaped the same for the project library and for a story's run-only resources. */
export interface Row {
  key: string; type: string; title: string; status: 'pending' | 'accepted' | 'rejected' | 'retired'; revision: number; stages?: string[];
  submittedBy: string; submittedAt: string; reviewedBy: string | null; reviewedAt: string | null;
  changedOutside: boolean; problems: string[]; warnings: string[]; effective: boolean; body: ReactNode;
}

export interface RowActions {
  accept: (r: Row) => void; reject: (r: Row, reason: string) => void; retire: (r: Row, reason: string) => void; remove?: (r: Row) => void;
  /** The project library records a reason; a story's resources do not, so they are not asked for one. */
  noReason?: boolean;
}

export function ResourceTable({ rows, actions, busy, minReason = 1 }: { rows: Row[]; actions: RowActions; busy: boolean; minReason?: number }) {
  if (!rows.length) return <p className="muted">No resources yet.</p>;
  return (
    <table className="grid">
      <thead><tr><th>Resource</th><th>Status</th><th>Submitted</th><th>Reviewed</th><th>Actions</th></tr></thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.key} data-resource={r.key}>
            <td>
              <strong>{r.title}</strong> <Badge>{r.type}</Badge> <span className="muted small">{r.key} r{r.revision}</span>
              {r.stages && <div className="small muted">Used for: {r.stages.join(', ')}</div>}
              {r.changedOutside && <div><Badge kind="bad">Changed outside Gatekeeper</Badge> <span className="small">{r.problems.join(' ') || 'Its files no longer match what was reviewed. It is not used.'}</span></div>}
              {r.warnings.map((w) => <div key={w} className="small muted">{w}</div>)}
              <details><summary>Content</summary>{r.body}</details>
            </td>
            <td>
              <StatusBadge status={r.status} />
              {r.status === 'accepted' && (r.effective ? <Badge kind="ok">available to runs</Badge> : <Badge kind="warn">not available</Badge>)}
            </td>
            <td className="small">{r.submittedBy}<br /><span className="muted">{r.submittedAt}</span></td>
            <td className="small">{r.reviewedBy ? <>{r.reviewedBy}<br /><span className="muted">{r.reviewedAt}</span></> : <span className="muted">not reviewed</span>}</td>
            <td className="actions">
              {r.status === 'pending' && <>
                <button className="small" disabled={busy} onClick={() => actions.accept(r)}>Accept</button>{' '}
                {actions.noReason ? <button className="small secondary" disabled={busy} onClick={() => actions.reject(r, '')}>Reject</button> : <ReasonButton label="Reject" min={minReason} busy={busy} onConfirm={(reason) => actions.reject(r, reason)} />}
              </>}
              {r.status === 'accepted' && (actions.noReason ? <button className="small secondary" disabled={busy} onClick={() => actions.retire(r, '')}>Retire</button> : <ReasonButton label="Retire" min={minReason} busy={busy} onConfirm={(reason) => actions.retire(r, reason)} />)}
              {actions.remove && <> <button className="small danger" disabled={busy} onClick={() => { if (window.confirm(`Delete ${r.key}? Its stored content and original files are removed.`)) actions.remove!(r); }}>Delete</button></>}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export const STAGE_CHOICES = [
  { id: 'analysis', label: 'Analysis', stages: ['analysis'] },
  { id: 'design', label: 'Test design and review', stages: ['generation', 'review'] },
  { id: 'planning', label: 'Execution planning', stages: ['execution-planning'] },
] as const;

export const Text = ({ children }: { children: string }) => <pre className="text">{children}</pre>;
