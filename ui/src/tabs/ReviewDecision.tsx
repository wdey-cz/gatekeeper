import { useState } from 'react';
import { post, runUrl, type WorkingCase, type WorkspaceView } from '../api';
import { useApp } from '../App';
import { Badge, ErrorBox, useAction } from '../components';

/**
 * Stage 4: the reviewer's two decisions, Approve and Reject.
 *
 * The decision is a display value derived from what the workspace already records; it adds no state and no
 * field. The internal lifecycle states (Draft, NeedsReview, ReadyForApproval, Published, PublicationFailed)
 * still drive validation, readiness and publication, but they are not review outcomes and are not shown as
 * such. A case nobody has decided on has no decision (null): there is no third "pending" decision.
 *
 *   Approved  <- an approval record on an Approved, Published or PublicationFailed case
 *   Rejected  <- an Excluded case (its exclusion record holds the reason, reviewer and time)
 *   none      <- every other case
 */
export type Decision = 'approved' | 'rejected' | null;

export function decisionOf(wc: Pick<WorkingCase, 'state' | 'approval'>): Decision {
  if (wc.state === 'Excluded') return 'rejected';
  if (wc.approval && ['Approved', 'Published', 'PublicationFailed'].includes(wc.state)) return 'approved';
  return null;
}

export const DECISION_FILTERS = [['approved', 'Approved'], ['rejected', 'Rejected'], ['none', 'No decision yet']] as const;

export function matchesDecision(wc: Pick<WorkingCase, 'state' | 'approval'>, filter: string): boolean {
  if (!filter) return true;
  const d = decisionOf(wc);
  return filter === 'none' ? d === null : d === filter;
}

/** Where the case is in Azure DevOps. This is a publication fact, not a review decision. */
export function publicationNote(wc: Pick<WorkingCase, 'state'>): string | null {
  return wc.state === 'Published' ? 'Published to Azure DevOps' : wc.state === 'PublicationFailed' ? 'Publication failed' : null;
}

export function decisionCounts(cases: ReadonlyArray<Pick<WorkingCase, 'state' | 'approval'>>): { approved: number; rejected: number; undecided: number } {
  const out = { approved: 0, rejected: 0, undecided: 0 };
  for (const c of cases) {
    const d = decisionOf(c);
    if (d === 'approved') out.approved += 1; else if (d === 'rejected') out.rejected += 1; else out.undecided += 1;
  }
  return out;
}

/** Sort rank for the decision column: approved first, then rejected, then cases without a decision. */
export const decisionRank = (wc: Pick<WorkingCase, 'state' | 'approval'>): number => { const d = decisionOf(wc); return d === 'approved' ? 0 : d === 'rejected' ? 1 : 2; };

/** Friendly names for the audit trail. The recorded action names themselves never change. */
const AUDIT_LABELS: Record<string, string> = {
  'case-approved': 'Approved',
  'case-excluded': 'Rejected',
  'case-restored': 'Restored (rejection undone)',
  'approval-revoked': 'Approval withdrawn',
  'case-edited': 'Edited (any approval withdrawn)',
  'case-ready': 'Prepared for approval',
  'case-added': 'Manual case added',
  'finding-resolved': 'Finding resolved',
};
export const auditLabel = (action: string): string => AUDIT_LABELS[action] ?? action;

export function DecisionBadge({ wc }: { wc: WorkingCase }) {
  const d = decisionOf(wc);
  const note = publicationNote(wc);
  return (
    <span title={`Technical state: ${wc.state}`}>
      {d === 'approved' && <Badge tone="ok">Approved</Badge>}
      {d === 'rejected' && <Badge tone="warn">Rejected</Badge>}
      {d === null && <span className="muted">—</span>}
      {note && <div className="muted small">{note}</div>}
    </span>
  );
}

/** Inline reason form: replaces the browser prompt. Nothing is sent until the reviewer confirms. */
export function RejectForm({ label, minLength, busy, onSubmit, onCancel, testId = 'reject-form', confirmLabel = 'Confirm' }: {
  label: string; minLength: number; busy: boolean; onSubmit: (reason: string) => void; onCancel: () => void; testId?: string; confirmLabel?: string;
}) {
  const [reason, setReason] = useState('');
  const long = reason.trim().length >= minLength;
  return (
    <div className="stack" role="group" aria-label={label} data-testid={testId}>
      <label>{label}
        <textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={2} maxLength={2000} data-testid={`${testId}-reason`} placeholder={minLength > 1 ? `At least ${minLength} characters` : 'Reason'} autoFocus />
      </label>
      <div className="row">
        <button onClick={() => onSubmit(reason.trim())} disabled={!long || busy} data-testid={`${testId}-confirm`}>{confirmLabel}</button>
        <button className="secondary" onClick={onCancel} disabled={busy}>Cancel</button>
        {!long && reason.length > 0 && <span className="muted small">{reason.trim().length}/{minLength}</span>}
      </div>
    </div>
  );
}

export const REJECT_MIN_LENGTH = 10;

/**
 * The two decision buttons for one case, plus the undo actions that return a case to "no decision".
 * Every action calls an existing workspace endpoint, so the revision, content-hash, authorization and
 * audit rules are exactly the ones the server already enforces:
 *   Approve  -> .../approve  (reviewer identity, time, revision and content hash are recorded)
 *   Reject   -> .../exclude  (reason required and audited; any approval is cleared)
 *   Withdraw -> .../revoke   and   Restore -> .../restore
 */
export function DecisionControls({ view, wc, onSaved, scope, dirty = false }: {
  view: WorkspaceView; wc: WorkingCase; onSaved: (v: WorkspaceView, openCase?: string) => void; scope: 'editor' | 'row'; dirty?: boolean;
}) {
  const { storyId, runId, settings } = useApp();
  const act = useAction();
  const [mode, setMode] = useState<null | 'reject' | 'withdraw'>(null);
  const base = runUrl(storyId!, runId!);
  const d = decisionOf(wc);
  const ready = view.evaluation.readiness[wc.localCaseId];
  const tid = (name: string) => (scope === 'editor' ? name : `row-${name}-${wc.localCaseId}`);
  const canApprove = !dirty && ready?.ready === true && settings?.actorAuthorized === true;
  const approveHint = dirty ? 'Save your edits first' : !settings?.actorAuthorized ? 'You are not an authorized reviewer (GATEKEEPER_AUTHORIZED_REVIEWERS)' : ready && !ready.ready ? `Cannot approve yet: ${ready.reasons.join('; ')}` : 'Approve this revision';
  const send = (action: string, body: Record<string, unknown>) => act.run(async () => {
    onSaved(await post<WorkspaceView>(`${base}/workspace/cases/${wc.localCaseId}/${action}`, { expectedRevision: view.workspace.revision, ...body }), scope === 'editor' ? wc.localCaseId : undefined);
    setMode(null);
  });

  if (wc.state === 'Published') return null;
  return (
    <div className="stack" data-testid={tid('decision-controls')}>
      <div className="row">
        {d === 'rejected' ? (
          <button className="secondary" onClick={() => void send('restore', {})} disabled={act.busy} data-testid={tid('restore')} title="Undo the rejection; the case returns to review with no decision">Restore</button>
        ) : (<>
          {d !== 'approved' && <button onClick={() => void send('approve', { expectedCaseRevision: wc.revision, expectedContentHash: wc.contentHash })} disabled={!canApprove || act.busy} data-testid={tid('approve')} title={approveHint}>Approve</button>}
          <button className="secondary" onClick={() => setMode('reject')} disabled={act.busy} data-testid={tid('exclude')} title="Reject this case: it will not be published. The reason is recorded in the audit trail.">Reject</button>
          {d === 'approved' && wc.state === 'Approved' && <button className="link" onClick={() => setMode('withdraw')} disabled={act.busy} data-testid={tid('revoke')} title="Withdraw the approval; the case has no decision again">Withdraw approval</button>}
        </>)}
      </div>
      {mode === 'reject' && <RejectForm label={`Why is ${wc.localCaseId} rejected?`} minLength={REJECT_MIN_LENGTH} busy={act.busy} onCancel={() => setMode(null)} onSubmit={(reason) => void send('exclude', { reason })} testId={tid('reject-form')} confirmLabel="Confirm rejection" />}
      {mode === 'withdraw' && <RejectForm label={`Why is the approval of ${wc.localCaseId} withdrawn?`} minLength={1} busy={act.busy} onCancel={() => setMode(null)} onSubmit={(reason) => void send('revoke', { reason })} testId={tid('withdraw-form')} confirmLabel="Withdraw approval" />}
      <ErrorBox error={act.error} onDismiss={act.clear} />
    </div>
  );
}
