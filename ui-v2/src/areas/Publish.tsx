import { useCallback, useEffect, useState } from 'react';
import { get, post, put, runUrl, type AdoTargetPreview, type AdoTargetView, type Job, type PubDetail, type PubSummary, type WorkspaceView } from '../api';
import { Badge, errorText, Notice } from '../components';
import { useApp } from '../state';
import type { useWorkspace } from './Review';
import { decisionOf } from './Review';

type WS = ReturnType<typeof useWorkspace>;

/** Step 1: where the cases go. The person names the plan and a parent suite; Azure DevOps supplies the real names. */
function Target({ ws, onChanged }: { ws: WS; onChanged: () => void }) {
  const { settings, resolved, runId } = useApp();
  const base = `${runUrl(resolved!.storyId, runId)}/ado-target`;
  const [view, setView] = useState<AdoTargetView | null>(null);
  const [planText, setPlanText] = useState('');
  const [suiteText, setSuiteText] = useState('');
  const [preview, setPreview] = useState<AdoTargetPreview | null>(null);
  const [typed, setTyped] = useState('');
  const [changing, setChanging] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => { get<AdoTargetView>(base).then(setView).catch((e) => setErr(errorText(e))); }, [base]);
  useEffect(load, [load]);
  const asId = (t: string) => (/^[1-9]\d{0,9}$/.test(t.trim()) ? Number(t.trim()) : null);
  const planId = asId(planText), suiteId = asId(suiteText);
  const sel = view?.selection ?? null;
  const form = !sel || changing;
  const run = async (fn: () => Promise<void>) => { setBusy(true); setErr(null); try { await fn(); } catch (e) { setErr(errorText(e)); } finally { setBusy(false); } };
  const canChoose = !!preview && typed.trim() === preview.planName.trim() && !preview.unchanged && !!settings?.actorAuthorized && !!view?.adoAvailable;
  void ws;
  return (
    <section className="panel stack" data-testid="target">
      <div className="step"><span className="step-no">1</span><h2>Where should the cases go?</h2></div>
      {sel && <p>Test plan <strong data-testid="target-plan">{sel.content.planName}</strong> <span className="muted">(ID {sel.content.planId})</span> · parent suite <strong>{sel.content.suitePath}</strong> <span className="muted">(ID {sel.content.suiteId})</span></p>}
      {view?.locked && <Notice>{view.lockedReason} The destination of this run can no longer change.</Notice>}
      {sel && !changing && !view?.locked && <div><button className="secondary small" onClick={() => setChanging(true)}>Change destination</button></div>}
      {!view?.adoAvailable && view && <Notice kind="warn">Azure DevOps is not available (no access token is configured), so a destination cannot be looked up.</Notice>}
      {form && !view?.locked && (
        <div className="stack">
          <p className="muted small">Enter the numeric ID of your test plan and of the static suite that should hold the cases. Gatekeeper reads them from Azure DevOps and shows their real names. New cases go into a story-specific suite created under that suite.</p>
          <div className="row">
            <label>Test plan ID<input value={planText} inputMode="numeric" onChange={(e) => { setPlanText(e.target.value); setPreview(null); }} /></label>
            <label>Parent suite ID<input value={suiteText} inputMode="numeric" onChange={(e) => { setSuiteText(e.target.value); setPreview(null); }} /></label>
            <button className="secondary" disabled={busy || planId === null || suiteId === null || !view?.adoAvailable} onClick={() => void run(async () => { setTyped(''); setPreview(await post<AdoTargetPreview>(`${base}/preview`, { planId, suiteId })); })}>Look up in Azure DevOps</button>
          </div>
          {preview && (
            <div className="stack" data-testid="target-preview">
              <p>Azure DevOps reports plan <strong>{preview.planName}</strong> (ID {preview.planId}) and suite <strong>{preview.suite.path}</strong> (ID {preview.suite.id}).</p>
              {preview.warnings.map((w) => <Notice key={w} kind="warn">{w}</Notice>)}
              {preview.unchanged && <Notice>This is already the chosen destination.</Notice>}
              <label>Type the plan name to confirm<input aria-label="Type the plan name to confirm" value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" /></label>
              {!settings?.actorAuthorized && <Notice kind="warn">Only an authorized reviewer can choose the destination.</Notice>}
              <div><button disabled={busy || !canChoose} onClick={() => void run(async () => {
                await put(base, { planId: preview.planId, suiteId: preview.suite.id, previewSha256: preview.previewSha256, typedPlanName: typed, expectedRevision: sel?.revision ?? 0 });
                setPreview(null); setTyped(''); setChanging(false); setPlanText(''); setSuiteText(''); load(); onChanged();
              })}>Use this destination</button></div>
            </div>
          )}
        </div>
      )}
      {err && <Notice kind="bad">{err}</Notice>}
    </section>
  );
}

function Plan({ pubId, selection }: { pubId: string; selection: AdoTargetView['selection'] }) {
  const a = useApp();
  const { settings, resolved } = a;
  const [d, setD] = useState<PubDetail | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [extend, setExtend] = useState<number[]>([]);
  const [links, setLinks] = useState<number[]>([]);
  const [suiteCreation, setSuiteCreation] = useState(false);
  const [pubText, setPubText] = useState('');
  const [suiteText, setSuiteText] = useState('');
  const [busy, setBusy] = useState(false);
  const base = `/api/stories/${resolved!.storyId}/publications/${pubId}`;
  const load = useCallback(() => { get<PubDetail>(base).then(setD).catch((e) => setErr(errorText(e))); }, [base]);
  useEffect(load, [load, a.tick]);
  if (!d) return <section className="panel">{err ? <Notice kind="bad">{err}</Notice> : <p className="muted">Loading the publication plan…</p>}</section>;
  const { plan, approval, results } = d;
  const blocked = plan.blockers.length > 0;
  const approvedHere = !!approval && approval.planSha256 === d.planSha256;
  const extendC = plan.cases.filter((c) => c.action === 'extend' && c.extend).map((c) => c.extend!.adoTestCaseId);
  const linkC = plan.cases.filter((c) => c.relationship.status === 'needs-approval').flatMap((c) => c.adoTestCaseIds);
  const tog = (l: number[], set: (x: number[]) => void, id: number) => set(l.includes(id) ? l.filter((x) => x !== id) : [...l, id]);
  const writesEnabled = !!settings?.ado?.writesEnabled;
  const run = async (fn: () => Promise<void>) => { setBusy(true); setErr(null); try { await fn(); } catch (e) { setErr(errorText(e)); } finally { setBusy(false); } };
  const w = plan.writes;
  return (
    <section className="panel stack" data-testid="plan">
      <div className="step"><span className="step-no">3</span><h2>Check and approve the publication plan</h2></div>
      {blocked && <Notice kind="bad">This plan is blocked: {plan.blockers.map((b) => `${b.localCaseId ? `${b.localCaseId}: ` : ''}${b.message}`).join('; ')}</Notice>}
      {plan.warnings.map((x) => <Notice key={x} kind="warn">{x}</Notice>)}
      <p>Plan <strong>{plan.destination.planName}</strong>; suite <strong>{plan.destination.suite?.path ?? (plan.destination.proposedSuite ? `${plan.destination.proposedSuite.parentPath}/${plan.destination.proposedSuite.name} (new)` : 'not decided')}</strong>.
        {' '}Will create {w.createWorkItems}, update {w.extendWorkItems}, link {w.links}, add {w.suiteAssignments} to the suite{w.suiteCreation ? ', and create one suite' : ''}.</p>
      <table className="grid"><thead><tr><th>Case</th><th>Action</th><th>ADO case</th><th>Story link</th><th>Notes</th>{results && <th>Result</th>}</tr></thead><tbody>
        {plan.cases.map((c) => { const r = results?.cases.find((x) => x.localCaseId === c.localCaseId);
          return <tr key={c.localCaseId}><td>{c.localCaseId} {c.title}</td><td><Badge kind={c.action === 'extend' ? 'warn' : 'info'}>{c.action}</Badge></td><td>{(r?.adoTestCaseIds.length ? r.adoTestCaseIds : c.adoTestCaseIds).join(', ') || '–'}</td><td>{c.relationship.status}</td><td className="small">{c.notes.join('; ')}</td>{results && <td>{r ? `${r.outcome}, ${r.verification}` : 'pending'}</td>}</tr>; })}
      </tbody></table>
      {plan.notIncluded.length + plan.excluded.length > 0 && <p className="muted small">Not published: {[...plan.excluded, ...plan.notIncluded].map((x) => `${x.localCaseId} (${x.reason})`).join('; ')}</p>}
      {results && <Notice kind={results.status === 'complete' ? 'info' : 'warn'}>Publication {results.cancelled ? 'cancelled' : results.status}{results.suite.id ? `; suite ${results.suite.path} (ID ${results.suite.id})${results.suite.created ? ', created' : ''}` : ''}. {results.errors.join('; ')}</Notice>}
      {!blocked && (
        <>
          {approvedHere ? <Notice>Plan approved by {approval!.approvedBy}.</Notice> : (
            <div className="stack">
              {extendC.length > 0 && <div><strong>Allow changing these existing cases:</strong> {extendC.map((id) => <label key={id} className="check"><input type="checkbox" checked={extend.includes(id)} onChange={() => tog(extend, setExtend, id)} />{id}</label>)}</div>}
              {linkC.length > 0 && <div><strong>Allow linking these existing cases to the story:</strong> {linkC.map((id) => <label key={id} className="check"><input type="checkbox" checked={links.includes(id)} onChange={() => tog(links, setLinks, id)} />{id}</label>)}</div>}
              {w.suiteCreation && <label className="check"><input type="checkbox" checked={suiteCreation} onChange={(e) => setSuiteCreation(e.target.checked)} />Allow creating the new suite</label>}
              {!settings?.actorAuthorized && <Notice kind="warn">Only an authorized reviewer can approve a publication plan.</Notice>}
              <div><button disabled={busy || !settings?.actorAuthorized} onClick={() => void run(async () => { await post(`${base}/approve`, { planSha256: d.planSha256, extendIds: extend, reuseLinkIds: links, suiteCreation }); load(); a.bump(); })}>Approve this plan</button></div>
            </div>
          )}
          <div className="step"><span className="step-no">4</span><h2>Publish to Azure DevOps</h2></div>
          {!writesEnabled ? <Notice>Publishing is switched off on this machine (read-only mode). Everything above still works as a preview.</Notice>
            : !approvedHere ? <p className="muted">Approve the plan first.</p>
            : !selection ? <Notice kind="warn">Choose the destination in step 1.</Notice> : (
              <div className="confirm stack" data-testid="confirm">
                <p>This writes to Azure DevOps project <strong>{selection.content.organization}/{selection.content.project}</strong>, plan <strong>{selection.content.planName}</strong>, under suite <strong>{selection.content.suitePath}</strong>. It cannot be undone from here.</p>
                <label>Type the publication ID <code>{pubId}</code><input aria-label="Type the publication ID" value={pubText} onChange={(e) => setPubText(e.target.value)} autoComplete="off" /></label>
                <label>Type the parent suite ID <code>{selection.content.suiteId}</code><input aria-label="Type the parent suite ID" value={suiteText} inputMode="numeric" onChange={(e) => setSuiteText(e.target.value)} autoComplete="off" /></label>
                <div><button className="danger" disabled={busy || pubText !== pubId || suiteText.trim() !== String(selection.content.suiteId)} onClick={() => void run(async () => { a.follow(await post<Job>(`${base}/apply`, { planSha256: d.planSha256, confirm: true, confirmSuiteId: Number(suiteText.trim()) })); setPubText(''); setSuiteText(''); })}>{results && results.status !== 'complete' ? 'Retry publication' : 'Publish approved cases'}</button></div>
              </div>
            )}
        </>
      )}
      {err && <Notice kind="bad">{err}</Notice>}
    </section>
  );
}

export function Publish({ ws }: { ws: WS }) {
  const a = useApp();
  const { resolved, runId, settings } = a;
  const view = ws.view as WorkspaceView;
  const [target, setTarget] = useState<AdoTargetView | null>(null);
  const [pubs, setPubs] = useState<PubSummary[]>([]);
  const [pubId, setPubId] = useState('');
  const [name, setName] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [targetTick, setTargetTick] = useState(0);
  const base = `${runUrl(resolved!.storyId, runId)}`;
  useEffect(() => { get<AdoTargetView>(`${base}/ado-target`).then(setTarget).catch(() => setTarget(null)); }, [base, targetTick]);
  const loadPubs = useCallback(() => get<PubSummary[]>(`/api/stories/${resolved!.storyId}/publications`).then((l) => { const mine = l.filter((p) => p.generationRunId === runId); setPubs(mine); setPubId((cur) => cur || mine.at(-1)?.publicationId || ''); }).catch(() => undefined), [resolved, runId]);
  useEffect(() => { void loadPubs(); }, [loadPubs, a.tick]);
  useEffect(() => { const d = view.workspace.publicationDestination as { newSuiteName?: string } | null; if (d?.newSuiteName) setName(d.newSuiteName); else setName((n) => n || (a.overview?.story?.title ? `${resolved!.storyId} - ${a.overview.story.title}`.slice(0, 120) : `Story ${resolved!.storyId}`)); }, [view.workspace.publicationDestination, a.overview, resolved]);

  const approved = view.workspace.cases.filter((c) => decisionOf(c) === 'approved').length;
  const preview = async () => {
    setBusy(true); setErr(null);
    try {
      const dest = view.workspace.publicationDestination as { newSuiteName?: string } | null;
      if (dest?.newSuiteName !== name.trim()) ws.setView(await put<WorkspaceView>(`${base}/workspace/destination`, { expectedRevision: view.workspace.revision, destination: { newSuiteName: name.trim() } }));
      const p = await post<{ plan: { publicationId: string } }>(`/api/stories/${resolved!.storyId}/publications/preview`, { runId });
      setPubId(p.plan.publicationId); await loadPubs();
    } catch (e) { setErr(errorText(e)); } finally { setBusy(false); }
  };
  if (!settings?.ado) return <Notice kind="warn">{settings?.adoError ?? 'Azure DevOps is not configured.'}</Notice>;
  return (
    <div className="stack" data-testid="publish">
      <Notice>{approved} approved case{approved === 1 ? '' : 's'} will be published. Rejected cases and cases still waiting for a decision are not published. {!settings.ado.writesEnabled && 'Publishing is switched off on this machine, so you can preview but not write.'}</Notice>
      <Target ws={ws} onChanged={() => setTargetTick((t) => t + 1)} />
      <section className="panel stack">
        <div className="step"><span className="step-no">2</span><h2>Suite for this story</h2></div>
        <label>New suite name<input aria-label="New suite name" value={name} onChange={(e) => setName(e.target.value)} maxLength={256} /></label>
        <div className="toolbar">
          <button disabled={busy || !target?.selection || !name.trim() || approved === 0} onClick={() => void preview()}>Preview publication</button>
          <span className="muted small">The preview reads Azure DevOps and writes nothing.</span>
          {pubs.length > 1 && <label>Earlier previews<select value={pubId} onChange={(e) => setPubId(e.target.value)}>{pubs.map((p) => <option key={p.publicationId} value={p.publicationId}>{p.publicationId} · {p.status}</option>)}</select></label>}
        </div>
        {!target?.selection && <p className="muted small">Choose the destination in step 1 first.</p>}
        {approved === 0 && <p className="muted small">Approve at least one test case first.</p>}
        {err && <Notice kind="bad">{err}</Notice>}
      </section>
      {pubId && <Plan key={`${pubId}-${targetTick}`} pubId={pubId} selection={target?.selection ?? null} />}
    </div>
  );
}
