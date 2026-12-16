import { useState } from 'react';
import { get, post, runUrl, type AuditEntry, type Finding, type WorkspaceView } from '../api';
import { useApp, JobPanel } from '../App';
import { Badge, Empty, ErrorBox, fmtTime, Notice, Section, Spinner, Status, Text, useAction, useLoad } from '../components';
import { useWorkspace } from './GenerateTab';
import { auditLabel, DecisionBadge, decisionCounts, decisionOf } from './ReviewDecision';

const SEV = { major: 'bad', minor: 'warn', info: 'info' } as const;
const unresolved = (f: Finding) => f.resolution === null || f.resolution.kind === 'pending-ai-review';
/** The recorded resolution kind never changes; only its display name does. */
const kindLabel = (k: string): string => (k === 'excluded-from-publication' ? 'rejected the affected cases' : k);

export function ReviewTab() {
  const { storyId, runId, startJob, activeJob, jobs, bump, version, settings } = useApp();
  const ws = useWorkspace();
  const audit = useLoad(storyId && runId && ws.data?.workspace ? () => get<{ entries: AuditEntry[]; chainValid: boolean }>(`${runUrl(storyId, runId)}/workspace/audit`) : null, [storyId, runId, version, ws.data?.workspace?.revision]);
  const view = ws.data && ws.data.workspace ? (ws.data as WorkspaceView) : null;
  const busy = jobs.some((j) => j.storyId === storyId && (j.state === 'running' || j.state === 'queued'));
  const [showResolved, setShowResolved] = useState(true);

  if (ws.loading && !ws.data) return <Spinner />;
  if (ws.error) return <ErrorBox error={ws.error} />;
  if (!view) return <Empty>No review workspace for this run. Create it in the Generate Test Cases tab.</Empty>;

  const findings = view.workspace.findings.filter((f) => showResolved || unresolved(f));
  const global = findings.filter((f) => f.global);
  const perCase = findings.filter((f) => !f.global);
  const approvals = (audit.data?.entries ?? []).filter((e) => ['case-added', 'case-edited', 'case-ready', 'case-approved', 'approval-revoked', 'case-excluded', 'case-restored', 'finding-resolved'].includes(e.action));

  return (
    <div className="stack" data-testid="review">
      <div className="toolbar">
        <button onClick={() => void startJob(`${runUrl(storyId!, runId!)}/workspace/review`, { expectedRevision: view.workspace.revision })} disabled={busy} data-testid="request-review">Request additional AI review</button>
        <span className="muted small">Runs the isolated tool-less reviewer on the stored dossier and current working copy. It adds findings; it never resolves or approves anything.</span>
        <span className="spacer" />
        <label className="check"><input type="checkbox" checked={showResolved} onChange={(e) => setShowResolved(e.target.checked)} />Show resolved</label>
      </div>
      {activeJob && activeJob.kind === 'review' && activeJob.storyId === storyId && <JobPanel job={activeJob} />}
      {view.workspace.source.reviewStatus !== 'complete' && <Notice tone="warn">The original review for this run is {view.workspace.source.reviewStatus}. Its findings may be incomplete; consider an additional AI review.</Notice>}
      {!settings?.actorAuthorized && <Notice tone="info">You ({settings?.actor}) are not in GATEKEEPER_AUTHORIZED_REVIEWERS: you can edit and resolve case findings, but not approve cases or accept global findings.</Notice>}

      <Section title="Global findings" count={`${global.filter(unresolved).length} unresolved / ${global.length}`} testId="global-findings">
        <p className="muted small">Global findings name no specific case. Unresolved ones block publication until an authorized reviewer accepts or dismisses them.</p>
        {global.length ? global.map((f) => <FindingCard key={f.findingId} f={f} view={view} onDone={(v) => { ws.setData(v); bump(); }} />) : <span className="muted">None.</span>}
      </Section>
      <Section title="Case findings" count={`${perCase.filter(unresolved).length} unresolved / ${perCase.length}`} testId="case-findings">
        <p className="muted small">Unresolved major findings block approval of their cases.</p>
        {perCase.length ? perCase.map((f) => <FindingCard key={f.findingId} f={f} view={view} onDone={(v) => { ws.setData(v); bump(); }} />) : <span className="muted">None.</span>}
      </Section>

      <Section title="Reviews" count={view.workspace.reviews.length} defaultOpen={false}>
        <table className="table compact"><thead><tr><th>Review</th><th>At</th><th>By</th><th>Status</th><th>Findings</th><th>Workspace revision</th></tr></thead>
          <tbody>{view.workspace.reviews.map((r) => <tr key={r.reviewId}><td className="mono">{r.reviewId}</td><td>{fmtTime(r.at)}</td><td>{r.by}</td><td><Status value={r.status} /></td><td>{r.findings}</td><td>{r.reviewedRevision}</td></tr>)}</tbody></table>
      </Section>

      <Section title="Review decisions" count={(() => { const n = decisionCounts(view.workspace.cases); return `${n.approved} approved · ${n.rejected} rejected · ${n.undecided} not yet decided`; })()} testId="approval-status">
        <p className="muted small">Each case is approved or rejected by a reviewer. A case nobody has decided on has no decision yet. Approve or reject cases in the Generate Test Cases tab.</p>
        <table className="table compact"><thead><tr><th>Case</th><th>Decision</th><th>Revision</th><th>Decided by</th><th>Decided at</th><th>Reason or note</th><th>Blocked by</th></tr></thead>
          <tbody>{view.workspace.cases.map((c) => <tr key={c.localCaseId}><td className="mono">{c.localCaseId}</td><td data-testid={`review-decision-${c.localCaseId}`}><DecisionBadge wc={c} /></td><td>{c.revision}</td><td>{c.exclusion?.by ?? c.approval?.by ?? '—'}</td><td>{fmtTime(c.exclusion?.at ?? c.approval?.at)}</td><td className="small">{c.exclusion?.reason ?? c.approval?.note ?? '—'}</td><td>{decisionOf(c) !== null ? '—' : (view.blocking[c.localCaseId] ?? []).join(', ') || (view.evaluation.readiness[c.localCaseId]?.ready ? '—' : view.evaluation.readiness[c.localCaseId]?.reasons.join('; '))}</td></tr>)}</tbody></table>
      </Section>
      <Section title="Decision history" count={approvals.length} defaultOpen={false} testId="approval-history">
        {audit.data && !audit.data.chainValid && <Notice tone="bad">The audit hash chain does not verify. The audit file may have been modified outside the workspace service.</Notice>}
        <ol className="log">{approvals.map((e) => <li key={e.seq}><span className="muted">{fmtTime(e.at)}</span> {auditLabel(e.action)} · {String(e.details.localCaseId ?? e.details.findingId ?? '')} · {e.actor}{typeof e.details.reason === 'string' ? ` — ${e.details.reason}` : ''}</li>)}</ol>
      </Section>
    </div>
  );
}

function FindingCard({ f, view, onDone }: { f: Finding; view: WorkspaceView; onDone: (v: WorkspaceView) => void }) {
  const { storyId, runId, settings } = useApp();
  const [kind, setKind] = useState<string>('');
  const [rationale, setRationale] = useState('');
  const act = useAction();
  const kinds = f.global
    ? [['accepted', 'Accept (authorized reviewer)'], ['dismissed', 'Dismiss'], ['pending-ai-review', 'Request additional AI review']]
    : [['resolved-by-edit', 'Resolved by edit'], ['dismissed', 'Dismiss'], ['excluded-from-publication', 'Reject affected cases'], ['pending-ai-review', 'Request additional AI review']];
  const resolve = () => act.run(async () => {
    const v = await post<WorkspaceView>(`${runUrl(storyId!, runId!)}/workspace/findings/${f.findingId}/resolve`, { expectedRevision: view.workspace.revision, kind, rationale });
    setKind(''); setRationale(''); onDone(v);
  });
  const open = unresolved(f);
  return (
    <div className={`finding ${open ? '' : 'resolved'}`} data-testid={`finding-${f.findingId}`}>
      <div className="item-head">
        <code>{f.findingId}</code> <Badge tone={SEV[f.severity]}>{f.severity}</Badge> <Badge>{f.kind}</Badge>
        {f.testCaseIds.length > 0 && <span className="small">cases {f.testCaseIds.join(', ')}</span>}
        {open ? <Badge tone="warn">{f.resolution ? 'pending AI review' : 'unresolved'}</Badge> : <Badge tone="ok">{kindLabel(f.resolution!.kind)}</Badge>}
      </div>
      <Text value={f.description} />
      {f.correction && <div className="muted small">Proposed correction: {f.correction}</div>}
      {f.resolution && <div className="muted small">{kindLabel(f.resolution.kind)} by {f.resolution.by} at {fmtTime(f.resolution.at)}: {f.resolution.rationale}</div>}
      {f.resolutionHistory.length > 1 && <details><summary className="small">History ({f.resolutionHistory.length})</summary><ul className="small">{f.resolutionHistory.map((r, i) => <li key={i}>{kindLabel(r.kind)} by {r.by} at {fmtTime(r.at)}: {r.rationale}</li>)}</ul></details>}
      <div className="row">
        <select value={kind} onChange={(e) => setKind(e.target.value)} aria-label={`Resolution for ${f.findingId}`}>
          <option value="">{open ? 'Resolve…' : 'Change resolution…'}</option>
          {kinds.map(([k, label]) => <option key={k} value={k} disabled={k === 'accepted' && !settings?.actorAuthorized}>{label}</option>)}
        </select>
        <input value={rationale} onChange={(e) => setRationale(e.target.value)} placeholder="Rationale (at least 10 characters)" maxLength={4000} aria-label={`Rationale for ${f.findingId}`} />
        <button className="small" onClick={() => void resolve()} disabled={!kind || act.busy || (kind !== 'pending-ai-review' && rationale.trim().length < 10)}>Record</button>
      </div>
      <ErrorBox error={act.error} onDismiss={act.clear} />
    </div>
  );
}
