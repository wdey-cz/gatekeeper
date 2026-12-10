import { useState } from 'react';
import { get, post, type Attempt, type ResultPreview, type ResultPreviewItem, type ResultPublicationRecord, type ResultPublicationStatus, type ResultRecordStatus } from '../api';
import { useApp } from '../App';
import { Badge, Empty, ErrorBox, fmtTime, KV, Notice, Section, Spinner, useAction, useLoad } from '../components';

/**
 * Milestone 4B.4: publication of the selected attempt's Passed and Failed outcomes to the existing Azure
 * DevOps test points. Display and confirmation only: the backend decides eligibility, resolves the mapping
 * from the persisted result and the publication registry, reads the live points and writes. The browser
 * sends only the attempt, the confirmed preview hash and the override decision.
 */

const PREVIEW_TONE: Record<string, 'ok' | 'warn' | 'bad' | 'info' | 'neutral'> = {
  'would-update': 'info', 'already-matching': 'ok', 'already-published': 'ok', skipped: 'neutral', blocked: 'bad', conflict: 'warn',
};
const RECORD_TONE: Record<ResultRecordStatus, 'ok' | 'warn' | 'bad' | 'info' | 'neutral'> = {
  'published-verified': 'ok', 'already-matching': 'ok', 'already-published': 'ok', skipped: 'neutral', blocked: 'bad', 'conflict-skipped': 'warn',
  failed: 'bad', unverified: 'bad', 'not-attempted': 'warn', pending: 'warn',
};
const label = (o: string | null) => (o ? o.charAt(0).toUpperCase() + o.slice(1) : '—');

export function ResultPublication({ url, attempt }: { url: string; attempt: Attempt }) {
  const { version } = useApp();
  const statusUrl = `${url}/attempts/${attempt.attemptId}/result-publication`;
  const status = useLoad(() => get<ResultPublicationStatus>(statusUrl), [statusUrl, version]);
  const act = useAction();
  const [fresh, setFresh] = useState<{ preview: ResultPreview; previewSha256: string } | null>(null);
  const [applied, setApplied] = useState<ResultPublicationRecord | null>(null);
  const [confirmText, setConfirmText] = useState('');
  const [overrideNewer, setOverrideNewer] = useState(false);

  if (status.loading && !status.data) return <Spinner />;
  if (status.error && !status.data) return <Section title="Azure DevOps result publication" testId="result-publication"><ErrorBox error={status.error} /></Section>;
  const s = status.data;
  if (!s) return null;
  const local = s.preview;
  const dest = local.destination;
  const toWrite = fresh ? fresh.preview.counts.wouldUpdate + (overrideNewer ? fresh.preview.counts.conflicts : 0) : 0;
  const canApply = Boolean(fresh) && s.writesEnabled && s.actorAuthorized && toWrite > 0;

  const preview = () => act.run(async () => {
    setApplied(null); setConfirmText(''); setOverrideNewer(false);
    setFresh(await post<{ preview: ResultPreview; previewSha256: string }>(`${statusUrl}/preview`, {}));
  });
  const apply = () => act.run(async () => {
    if (!fresh) return;
    const r = await post<ResultPublicationRecord>(`${statusUrl}/apply`, { previewSha256: fresh.previewSha256, overrideNewer });
    setApplied(r); setFresh(null); setConfirmText(''); status.reload();
  });

  return (
    <Section title="Azure DevOps result publication" testId="result-publication">
      <p className="small muted">Publishes only this attempt&apos;s Passed and Failed results to their existing test points. Other outcomes are skipped and their points are not touched. Evidence stays local; no defect is created.</p>
      <KV rows={[
        ['Destination', <span className="mono" data-testid="rp-destination">{dest.organization} / {dest.project} · test plan {dest.planId} ({dest.planName})</span>],
        ['This attempt', <span data-testid="rp-counts">{local.counts.passed} Passed · {local.counts.failed} Failed · {local.counts.skipped} skipped (not published)</span>],
        ['Mappings', <span data-testid="rp-mappings">{local.counts.eligible - local.counts.blocked} eligible result(s) mapped · {local.counts.blocked} missing or invalid</span>],
        ['Publication status', s.records.length ? <span data-testid="rp-existing">{s.records.map((r) => `${r.publicationId} ${r.status}`).join(' · ')}</span> : <span className="muted" data-testid="rp-existing">not published</span>],
      ]} />
      {!s.adoAvailable && <Notice tone="warn">Azure DevOps is not configured, so a live preview is not available.</Notice>}
      {!s.writesEnabled && <Notice tone="info">Publication is disabled: ADO writes are off (ADO_ALLOW_WRITES is not true). The preview still works. Only the user can change this setting.</Notice>}
      {!s.actorAuthorized && <Notice tone="info">Only an authorized reviewer (SM1_AUTHORIZED_REVIEWERS) can publish results.</Notice>}
      {s.reason && <Notice tone="info"><span data-testid="rp-reason">{s.reason}</span></Notice>}
      <ItemTable items={local.items} live={false} testId="rp-local" />
      {s.records.length > 0 && <RecordList records={s.records} />}
      <div className="toolbar">
        <button onClick={() => void preview()} disabled={act.busy || !s.publishable || !s.adoAvailable} data-testid="rp-preview">Preview ADO publication</button>
      </div>
      <ErrorBox error={act.error} onDismiss={act.clear} />
      {fresh && (
        <div className="stack" data-testid="rp-preview-result">
          <Notice tone="info">Read-only preview: Azure DevOps was read, nothing was written. {fresh.preview.counts.wouldUpdate} to update · {fresh.preview.counts.alreadyMatching} already matching · {fresh.preview.counts.alreadyPublished} already published · {fresh.preview.counts.blocked} blocked · {fresh.preview.counts.conflicts} conflicting.</Notice>
          <ItemTable items={fresh.preview.items} live testId="rp-live" />
          {fresh.preview.counts.conflicts > 0 && (
            <label className="small"><input type="checkbox" checked={overrideNewer} onChange={(e) => setOverrideNewer(e.target.checked)} data-testid="rp-override" /> Overwrite the outcome a newer attempt already published ({fresh.preview.counts.conflicts})</label>
          )}
          {toWrite === 0 ? <Notice tone="info"><span data-testid="rp-nothing">Nothing to write for this attempt.</span></Notice> : !s.writesEnabled || !s.actorAuthorized ? null : (
            <div className="confirm" data-testid="rp-confirm">
              <label>Type the attempt ID <code>{attempt.attemptId}</code> to confirm<input value={confirmText} onChange={(e) => setConfirmText(e.target.value)} data-testid="rp-confirm-input" autoComplete="off" /></label>
              <button className="danger" onClick={() => void apply()} disabled={act.busy || !canApply || confirmText !== attempt.attemptId} data-testid="rp-apply">Publish {toWrite} result{toWrite === 1 ? '' : 's'} to ADO</button>
            </div>
          )}
        </div>
      )}
      {applied && <AppliedSummary r={applied} />}
    </Section>
  );
}

function ItemTable({ items, live, testId }: { items: ResultPreviewItem[]; live: boolean; testId: string }) {
  if (!items.length) return <Empty>No cases in this attempt.</Empty>;
  return (
    <table className="table compact" data-testid={testId}>
      <thead><tr><th>Case</th><th>Execution outcome</th><th>ADO case</th><th>Test point</th><th>Configuration</th>{live && <th>Current ADO outcome</th>}<th>Proposed</th><th>Status</th><th>Reason</th></tr></thead>
      <tbody>{items.map((i) => (
        <tr key={i.localCaseId} data-testid={`${testId}-${i.localCaseId}`}>
          <td className="mono">{i.localCaseId}</td><td>{i.executionOutcome}</td><td>{i.adoTestCaseId ?? '—'}</td><td>{i.testPointId ?? '—'}</td><td>{i.configurationId ?? '—'}</td>
          {live && <td>{label(i.currentOutcome)}</td>}
          <td>{i.proposedOutcome ? label(i.proposedOutcome) : 'no write'}</td>
          <td><Badge tone={PREVIEW_TONE[i.status] ?? 'neutral'}>{live || i.status !== 'would-update' ? i.status : 'eligible'}</Badge></td>
          <td className="small">{i.reason ?? ''}</td>
        </tr>))}
      </tbody>
    </table>
  );
}

function RecordList({ records }: { records: ResultPublicationRecord[] }) {
  return (
    <Section title="Recorded publications of this attempt" count={records.length} defaultOpen={false} testId="rp-records">
      <p className="small muted">Recorded locally at publication time. Not verified against the current Azure DevOps state.</p>
      {records.map((r) => (
        <div key={r.publicationId} className="stack">
          <div><code>{r.publicationId}</code> <Badge tone={r.status === 'complete' ? 'ok' : r.status === 'in-progress' ? 'warn' : 'bad'}>{r.status}</Badge> <span className="muted small">{fmtTime(r.startedAt)} by {r.actor}{r.overrideNewer ? ' · newer outcome overwritten by decision' : ''}</span></div>
          <table className="table compact"><thead><tr><th>Case</th><th>Point</th><th>Before</th><th>Proposed</th><th>Verified</th><th>Status</th><th>Test run</th><th>Note</th></tr></thead>
            <tbody>{r.items.map((i) => (
              <tr key={i.localCaseId}><td className="mono">{i.localCaseId}</td><td>{i.testPointId ?? '—'}</td><td>{label(i.previousOutcome)}</td><td>{i.proposedOutcome ? label(i.proposedOutcome) : 'no write'}</td><td>{label(i.observedOutcome)}</td>
                <td><Badge tone={RECORD_TONE[i.status]}>{i.status}</Badge></td><td>{i.testRunId ?? '—'}</td><td className="small">{i.error ?? i.reason ?? ''}</td></tr>))}
            </tbody></table>
        </div>
      ))}
    </Section>
  );
}

function AppliedSummary({ r }: { r: ResultPublicationRecord }) {
  const n = (s: ResultRecordStatus) => r.items.filter((i) => i.status === s).length;
  const runs = [...new Set(r.items.map((i) => i.testRunId).filter((x): x is number => x !== null))];
  return (
    <Notice tone={r.status === 'complete' ? 'ok' : 'bad'}>
      <span data-testid="rp-applied">{r.publicationId} {r.status}: {n('published-verified')} published and verified · {n('already-matching')} already matching · {n('skipped')} skipped · {n('failed') + n('unverified') + n('not-attempted')} failed, unverified or not attempted{runs.length ? ` · ADO test run ${runs.join(', ')}` : ''}.</span>
    </Notice>
  );
}
