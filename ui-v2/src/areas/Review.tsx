import { useCallback, useEffect, useMemo, useState } from 'react';
import { ApiError, get, linkUrl, post, put, request, runUrl, type CoverageClass, type Finding, type PipelineRunRow, type ReviewStoryEntry, type ReviewView, type WorkingCase, type WorkspaceView } from '../api';
import { Badge, errorText, Notice } from '../components';
import { useApp } from '../state';
import { StoryPicker, useStoryList, useStoryPick, when } from './StoryPicker';
import { DecisionHistory } from './ReviewCaseExtras';
import { ReviewCoverage } from './ReviewCoverage';
import { isCaseAssumption, removeLink } from './AssumptionAnswer';

type Sub = 'cases' | 'coverage';
type Filter = 'all' | 'open' | 'approved' | 'rejected';

export type Decision = 'approved' | 'rejected' | 'open';
export const decisionOf = (c: WorkingCase): Decision =>
  c.state === 'Excluded' ? 'rejected' : c.approval && (c.state === 'Approved' || c.state === 'Published' || c.state === 'PublicationFailed') ? 'approved' : 'open';

const PRIORITY = ['', 'Critical', 'High', 'Medium', 'Low'];
const DECISION_BADGE = { approved: 'ok', rejected: 'bad', open: 'warn' } as const;

export function useWorkspace() {
  const { resolved, runId, tick, bump } = useApp();
  // Every loaded view is tagged with the run it belongs to, and is shown only for that run: switching runs never shows (or acts on)
  // the previous run's cases while the new run loads, and a late response for an earlier run is ignored.
  const [held, setHeld] = useState<{ base: string; view: WorkspaceView | null } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const base = resolved && runId ? runUrl(resolved.storyId, runId) : null;
  const view = held && held.base === base ? held.view : null;
  const none = held !== null && held.base === base && held.view === null;
  const setView = useCallback((v: WorkspaceView | null) => { if (base) setHeld({ base, view: v }); }, [base]);
  const load = useCallback(async () => {
    if (!base) { setHeld(null); return; }
    setLoading(true);
    try {
      const r = await get<WorkspaceView | { workspace: null }>(`${base}/workspace`);
      setHeld({ base, view: r.workspace ? (r as WorkspaceView) : null });
      setError(null);
    } catch (e) { setError(errorText(e)); } finally { setLoading(false); }
  }, [base]);
  useEffect(() => { void load(); }, [load, tick]);
  const create = async () => { if (!base) return; try { setHeld({ base, view: await post<WorkspaceView>(`${base}/workspace`, {}) }); bump(); } catch (e) { setError(errorText(e)); } };
  return { view, setView, none, loading, error, setError, base, reload: load, create };
}
type WS = ReturnType<typeof useWorkspace>;

function Steps({ c }: { c: WorkingCase['case'] }) {
  return (
    <ol className="steps">{c.steps.map((s, i) => (
      <li key={i}><div><span className="lbl">Do</span> {s.action}</div><div className="expect"><span className="lbl">Expect</span> {s.expectedResult}</div></li>
    ))}</ol>
  );
}

interface ExistingSteps { id: number; label: string; title: string | null; steps: Array<{ action: string; expectedResult: string }>; problem: string | null }

/**
 * A reuse case has no steps of its own: it refers to an existing Azure DevOps case. The steps come read-only from the run's harvested dossier
 * (GET …/workspace/existing-steps); nothing is copied into the case, so its content, hash and approval are unchanged.
 */
function ReusedSteps({ ws, wc }: { ws: WS; wc: WorkingCase }) {
  const [items, setItems] = useState<ExistingSteps[] | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    setItems(null); setFailed(false);
    get<{ cases: Record<string, ExistingSteps[]> }>(`${ws.base}/workspace/existing-steps`).then((r) => { if (live) setItems(r.cases[wc.localCaseId] ?? []); }).catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [ws.base, wc.localCaseId]);
  if (failed) return <Notice kind="warn">The steps of the reused Azure DevOps case could not be loaded.</Notice>;
  if (!items) return <p className="muted small">Loading the reused steps…</p>;
  if (items.length === 0) return <Notice kind="warn">This case reuses an existing case, but names none.</Notice>;
  return (
    <div className="stack" data-testid="reused-steps">
      {items.map((it) => (
        <div key={it.id}>
          <p className="small"><Badge kind="info">{it.label}</Badge>{it.title ? <> {it.title}</> : null} <span className="muted">(read-only; the steps belong to the existing case)</span></p>
          {it.problem && <Notice kind="warn">Incomplete: {it.problem}.</Notice>}
          <Steps c={{ steps: it.steps } as WorkingCase['case']} />
        </div>
      ))}
    </div>
  );
}

function Editor({ ws, wc, onDone }: { ws: WS; wc: WorkingCase; onDone: () => void }) {
  const c = wc.case;
  const [title, setTitle] = useState(c.title);
  const [objective, setObjective] = useState(c.objective);
  const [pre, setPre] = useState(c.preconditions.join('\n'));
  const [priority, setPriority] = useState(c.priority);
  const [steps, setSteps] = useState(c.steps.map((s) => ({ ...s })));
  const [err, setErr] = useState<string | null>(null);
  const [issues, setIssues] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const upd = (i: number, k: 'action' | 'expectedResult', v: string) => setSteps((s) => s.map((x, j) => (j === i ? { ...x, [k]: v } : x)));
  const save = async () => {
    if (!ws.view || !ws.base) return;
    setBusy(true); setErr(null);
    try {
      const content = { ...c, title, objective, priority, preconditions: pre.split('\n').map((x) => x.trim()).filter(Boolean), steps };
      const r = await put<WorkspaceView & { issues?: Array<{ severity: string; message: string }> }>(`${ws.base}/workspace/cases/${wc.localCaseId}`, { expectedRevision: ws.view.workspace.revision, expectedCaseRevision: wc.revision, content });
      ws.setView(r); setIssues((r.issues ?? []).filter((i) => i.severity === 'warning').map((i) => i.message)); onDone();
    } catch (e) { setErr(errorText(e)); } finally { setBusy(false); }
  };
  return (
    <div className="stack" data-testid="editor">
      <p className="muted small">Editing creates a new revision. Any earlier approval of this case is withdrawn and the case needs to be approved again.</p>
      <label>Title<input value={title} onChange={(e) => setTitle(e.target.value)} /></label>
      <label>Objective<textarea rows={2} value={objective} onChange={(e) => setObjective(e.target.value)} /></label>
      <label>Priority<select value={priority} onChange={(e) => setPriority(Number(e.target.value))}>{[1, 2, 3, 4].map((p) => <option key={p} value={p}>{PRIORITY[p]}</option>)}</select></label>
      <label>Preconditions (one per line)<textarea rows={3} value={pre} onChange={(e) => setPre(e.target.value)} /></label>
      <fieldset><legend>Steps</legend>
        {steps.map((s, i) => (
          <div key={i} className="step-edit">
            <label>Step {i + 1}: action<input aria-label={`Step ${i + 1} action`} value={s.action} onChange={(e) => upd(i, 'action', e.target.value)} /></label>
            <label>Expected result<input aria-label={`Step ${i + 1} expected result`} value={s.expectedResult} onChange={(e) => upd(i, 'expectedResult', e.target.value)} /></label>
            <button className="secondary small" disabled={steps.length < 2} onClick={() => setSteps((x) => x.filter((_, j) => j !== i))}>Remove step</button>
          </div>
        ))}
        <button className="secondary small" onClick={() => setSteps((x) => [...x, { action: '', expectedResult: '' }])}>Add step</button>
      </fieldset>
      {err && <Notice kind="bad">{err}</Notice>}
      {issues.length > 0 && <Notice kind="warn">{issues.join(' ')}</Notice>}
      <div className="toolbar"><button disabled={busy} onClick={() => void save()}>Save changes</button><button className="secondary" onClick={onDone}>Cancel</button></div>
    </div>
  );
}

function CaseDetail({ ws, wc, review, onAnswer, ops }: { ws: WS; wc: WorkingCase; review: ReviewView | null; onAnswer: (gapId: string) => void; ops: AssumptionOps | null }) {
  const view = ws.view!;
  const [editing, setEditing] = useState(false);
  const [reason, setReason] = useState('');
  const [rejecting, setRejecting] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { setEditing(false); setRejecting(false); setReason(''); setErr(null); }, [wc.localCaseId]);
  const d = decisionOf(wc);
  const ready = view.evaluation.readiness[wc.localCaseId];
  const blocking = view.blocking[wc.localCaseId] ?? [];
  // Only major findings (they block approval) are shown; minor and informational findings are not part of the review.
  const hiddenFindings = new Set(review?.publicationOnlyFindingIds ?? []);
  const findings = view.workspace.findings.filter((f) => f.severity === 'major' && !hiddenFindings.has(f.findingId) && f.testCaseIds.includes(wc.localCaseId) && !f.resolution);
  const act = async (action: 'approve' | 'exclude' | 'restore' | 'revoke', body: Record<string, unknown>) => {
    setBusy(true); setErr(null);
    try {
      ws.setView(await post<WorkspaceView>(`${ws.base}/workspace/cases/${wc.localCaseId}/${action}`, { expectedRevision: view.workspace.revision, ...body }));
      setRejecting(false); setReason('');
    } catch (e) { setErr(errorText(e)); await ws.reload(); } finally { setBusy(false); }
  };
  const c = wc.case;
  if (editing) return <Editor ws={ws} wc={wc} onDone={() => setEditing(false)} />;
  return (
    <div className="stack" data-testid="case-detail">
      <div className="toolbar"><h3 className="grow">{wc.localCaseId} · {c.title}</h3><Badge kind={DECISION_BADGE[d]}>{d === 'approved' ? 'Approved' : d === 'rejected' ? 'Rejected' : 'Needs decision'}</Badge></div>
      <p>{c.objective}</p>
      <div className="facts-row small muted">Priority {PRIORITY[c.priority] ?? c.priority} · {c.category} · {c.functionalArea ?? c.product} · covers {c.requirementIds.concat(c.scenarioIds).join(', ') || 'no requirement recorded'}</div>
      {c.preconditions.length > 0 && <div><strong>Preconditions</strong><ul>{c.preconditions.map((p, i) => <li key={i}>{p}</li>)}</ul></div>}
      {c.testData.length > 0 && <div><strong>Test data</strong><ul>{c.testData.map((t, i) => <li key={i}>{t.name}{t.description ? `: ${t.description}` : ''}</li>)}</ul></div>}
      <div><strong>Steps and expected results</strong>{c.disposition === 'reuse' && c.steps.length === 0 ? <ReusedSteps ws={ws} wc={wc} /> : <Steps c={c} />}</div>
      {c.blockers.length > 0 && <Notice kind="warn">Blockers: {c.blockers.join('; ')}</Notice>}
      <AssumptionWarning wc={wc} review={review} onAnswer={onAnswer} ops={ops} />
      {wc.exclusion && <Notice kind="bad">Rejected: {wc.exclusion.reason}</Notice>}
      {wc.publication && <Notice kind={wc.publication.status === 'published' ? 'info' : 'warn'}>Publication: {wc.publication.status}{wc.publication.adoTestCaseId ? ` (ADO case ${wc.publication.adoTestCaseId})` : ''}</Notice>}
      {findings.length > 0 && <Notice kind="warn">Open major findings (resolve them above the list): {findings.map((f) => f.description).join(' · ')}</Notice>}
      {d === 'open' && ready && !ready.ready && <Notice kind="warn">Not ready to approve: {[...ready.reasons, ...blocking.filter((id) => !hiddenFindings.has(id))].join('; ')}</Notice>}
      {err && <Notice kind="bad">{err}</Notice>}
      {rejecting && (
        <div className="row"><label className="grow">Why is this case rejected? (at least 10 characters)<input aria-label="Rejection reason" value={reason} onChange={(e) => setReason(e.target.value)} /></label>
          <button className="danger" disabled={busy || reason.trim().length < 10} onClick={() => void act('exclude', { reason: reason.trim() })}>Confirm rejection</button>
          <button className="secondary" onClick={() => setRejecting(false)}>Cancel</button></div>
      )}
      {!rejecting && (
        <div className="toolbar">
          {d === 'open' && <button disabled={busy || !ready?.ready} onClick={() => void act('approve', { expectedCaseRevision: wc.revision, expectedContentHash: wc.contentHash })}>Approve</button>}
          {d === 'open' && <button className="secondary" disabled={busy} onClick={() => setRejecting(true)}>Reject</button>}
          {d === 'approved' && wc.state === 'Approved' && <button className="secondary" disabled={busy} onClick={() => void act('revoke', { reason: 'Approval withdrawn during review.' })}>Withdraw approval</button>}
          {d === 'rejected' && <button className="secondary" disabled={busy} onClick={() => void act('restore', {})}>Restore for review</button>}
          {wc.state !== 'Published' && <button className="secondary" disabled={busy} onClick={() => setEditing(true)}>Edit</button>}
        </div>
      )}
      <DecisionHistory base={ws.base ?? ''} caseId={wc.localCaseId} revision={view.workspace.revision} />
    </div>
  );
}

interface ExportSummary { included: string[]; skipped: Array<{ localCaseId: string; reason: string }>; notApproved: number; existingUpdates?: Array<{ localCaseId: string; adoTestCaseId: number; kind: 'reuse' | 'extend' }> }

/** What a case warning needs to link a dependency to an assumption (the Review page's shared view and its base URL). */
export interface AssumptionOps { base: string; onView: (v: ReviewView) => void; onReload: () => Promise<void> }

/**
 * The case's outstanding assumptions: dependencies whose assumption has no answer yet, and dependencies that resolve to no assumption. An
 * answered assumption is hidden here only: the case content keeps every dependency, and its approval and the requirement coverage are
 * unchanged. A person can link a dependency to an assumption written in other words (or remove such a link); nothing is matched
 * automatically. Until the Review view is loaded, every dependency is shown.
 */
function AssumptionWarning({ wc, review, onAnswer, ops }: { wc: WorkingCase; review: ReviewView | null; onAnswer: (gapId: string) => void; ops: AssumptionOps | null }) {
  const deps = wc.case.assumptionDependencies;
  const known = review?.cases.find((x) => x.localCaseId === wc.localCaseId)?.assumptions;
  const outstanding = known ? known.filter((a) => !a.answered) : deps.map((text) => ({ text, gapId: undefined as string | null | undefined, answered: false, linked: null }));
  if (deps.length === 0 || outstanding.length === 0) return null;
  return (
    <Notice kind="warn">
      <div data-testid="case-assumptions">
        <strong>Depends on {outstanding.length === 1 ? 'an unanswered assumption' : 'unanswered assumptions'}:</strong>
        <ul className="assumption-warnings">
          {outstanding.map((a, i) => (
            <li key={`${i}-${a.text}`} data-testid="case-assumption" data-matched={a.gapId ? 'yes' : a.gapId === null ? 'no' : 'unknown'}>
              {a.text}{' '}
              {a.gapId ? <button className="small secondary" onClick={() => onAnswer(a.gapId!)}>Answer under Requirement coverage</button>
                : a.gapId === null ? <span className="small">(No matching assumption. Link it to an assumption to answer it.)</span> : null}
              {review && ops && a.gapId !== undefined && <DependencyLink caseId={wc.localCaseId} text={a.text} current={a.gapId} linked={a.linked} review={review} ops={ops} />}
            </li>
          ))}
        </ul>
      </div>
    </Notice>
  );
}

const shortText = (s: string, n = 90): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/**
 * Links one case dependency to an assumption gap (analysis assumptions first, then case assumptions), or removes a person's link. The
 * server checks the revision; a stale view is reloaded and the person chooses again.
 */
function DependencyLink({ caseId, text, current, linked, review, ops }: { caseId: string; text: string; current: string | null; linked: { gapId: string; by: string } | null; review: ReviewView; ops: AssumptionOps }) {
  const [open, setOpen] = useState(false);
  const [choice, setChoice] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const options = review.gaps.filter((g) => g.kind === 'assumption' && g.gapId !== current).sort((a, b) => Number(isCaseAssumption(a)) - Number(isCaseAssumption(b)));
  const act = async (fn: () => Promise<ReviewView>): Promise<void> => {
    setBusy(true); setErr(null);
    try { ops.onView(await fn()); setOpen(false); setChoice(''); } catch (e) {
      setErr(errorText(e));
      if (e instanceof ApiError && e.code === 'stale') await ops.onReload();
    } finally { setBusy(false); }
  };
  return (
    <span className="dependency-link" data-testid="dependency-link">
      {linked && <span className="small"> Linked to {linked.gapId} by {linked.by}. <button className="small secondary" disabled={busy} onClick={() => void act(() => removeLink(ops.base, review.gapsRevision, caseId, text))}>Remove link</button></span>}
      {!open && options.length > 0 && <> <button className="small secondary" disabled={busy} onClick={() => setOpen(true)}>Link to an assumption</button></>}
      {open && (
        <span className="row">
          <select aria-label={`Assumption for ${caseId}: ${shortText(text, 40)}`} value={choice} onChange={(e) => setChoice(e.target.value)}>
            <option value="">Choose the assumption this case relies on…</option>
            {options.map((g) => <option key={g.gapId} value={g.gapId}>{g.gapId} · {shortText(g.text)}</option>)}
          </select>
          <button className="small" disabled={busy || !choice} onClick={() => void act(() => request<ReviewView>('POST', `${ops.base}/assumption-links`, { expectedRevision: review.gapsRevision, localCaseId: caseId, dependency: text, gapId: choice }))}>Link</button>
          <button className="small secondary" disabled={busy} onClick={() => { setOpen(false); setChoice(''); }}>Cancel</button>
        </span>
      )}
      {err && <Notice kind="bad">{err}</Notice>}
    </span>
  );
}

/**
 * Download of the approved test cases as an Azure DevOps import file (CSV: one row per step, Area Path, State Design, Description). It exports
 * only approved cases with disposition "new" and says which cases are left out and why. It changes no approval and publishes nothing: a case
 * imported by hand is outside Gatekeeper's publication controls, and the layout has not been verified against a live import.
 */
function ExportCases({ storyId, runId, revision }: { storyId: number; runId: string; revision: number }) {
  const [sum, setSum] = useState<ExportSummary | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    setFailed(false);
    get<ExportSummary>(`${runUrl(storyId, runId)}/workspace/export`).then((r) => { if (live) setSum(r); }).catch(() => { if (live) { setSum(null); setFailed(true); } });
    return () => { live = false; };
  }, [storyId, runId, revision]);
  const n = sum?.included.length ?? 0;
  const label = n > 0 ? `Export ${n} approved test case${n === 1 ? '' : 's'} as an Azure DevOps import file (CSV)` : 'No approved test case can be exported yet';
  const icon = (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 3v12" /><path d="m7 11 5 5 5-5" /><path d="M5 21h14" /></svg>
  );
  return (
    <div className="stack" data-testid="export-ado-panel">
      <div className="row">
        <button type="button" className="secondary" disabled={n === 0} title={label} aria-label={failed ? 'The export could not be checked' : label} data-testid="export-ado"
          onClick={() => { window.location.assign(linkUrl(`${runUrl(storyId, runId)}/workspace/export.csv?profile=import`)); }}>{icon}<span className="small"> Export ({n})</span></button>
        <span className="muted small" data-testid="export-count">{sum ? `${n} exportable · ${sum.skipped.length} left out · ${sum.notApproved} not approved` : failed ? 'The export could not be checked.' : 'Checking export…'}</span>
      </div>
      {sum && sum.skipped.length > 0 && (
        <details data-testid="export-skipped"><summary className="small">{sum.skipped.length} approved case{sum.skipped.length === 1 ? '' : 's'} left out of the export</summary>
          <ul className="small">{sum.skipped.map((k) => <li key={k.localCaseId}><strong>{k.localCaseId}</strong> · {k.reason}</li>)}</ul>
        </details>
      )}
      {sum && (sum.existingUpdates?.length ?? 0) > 0 && (
        <Notice kind="warn"><span data-testid="export-updates">{sum.existingUpdates!.length} row group{sum.existingUpdates!.length === 1 ? '' : 's'} in this file carry the ID of an existing Azure DevOps case ({sum.existingUpdates!.map((u) => `${u.localCaseId} → #${u.adoTestCaseId} (${u.kind})`).join(', ')}). Per Microsoft's documentation an import with an ID updates that case and replaces all of its steps. Try the file on a copy of the plan first.</span></Notice>
      )}
      <p className="muted small">Approved new cases create new test cases; reuse and extend cases are written with the ID of the existing case. A case imported by hand is outside Gatekeeper's publication controls. The layout follows Microsoft's CSV import and has not been verified against a live import.</p>
    </div>
  );
}

function Cases({ ws, review, sel, setSel, onAnswer, ops }: { ws: WS; review: ReviewView | null; sel: string | null; setSel: (id: string | null) => void; onAnswer: (gapId: string) => void; ops: AssumptionOps | null }) {
  const view = ws.view!;
  const [filter, setFilter] = useState<Filter>('all');
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [bulkReason, setBulkReason] = useState('');
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const all = view.workspace.cases;
  const shown = useMemo(() => all.filter((c) => filter === 'all' || decisionOf(c) === (filter === 'open' ? 'open' : filter)), [all, filter]);
  useEffect(() => { if (!sel || !all.some((c) => c.localCaseId === sel)) setSel(all[0]?.localCaseId ?? null); }, [all, sel]);
  const count = (d: Decision) => all.filter((c) => decisionOf(c) === d).length;
  const current = all.find((c) => c.localCaseId === sel) ?? null;
  // Only what is visible in the current list can be acted on: a case ticked before the filter changed is not touched unseen.
  const picked = shown.filter((c) => checked.has(c.localCaseId));
  const allShownChecked = shown.length > 0 && picked.length === shown.length;
  const toggle = (id: string) => setChecked((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const toggleAll = () => setChecked((s) => { const n = new Set(s); for (const c of shown) { if (allShownChecked) n.delete(c.localCaseId); else n.add(c.localCaseId); } return n; });
  // Bulk actions act only on the cases a person ticked. Approve and Reject touch only ticked cases still waiting for a decision, and
  // Withdraw touches only ticked cases whose approval can be withdrawn; every other ticked case keeps its decision.
  const target = picked.filter((c) => decisionOf(c) === 'open');
  const withdrawable = picked.filter((c) => decisionOf(c) === 'approved' && c.state === 'Approved');
  const keptApproved = picked.filter((c) => decisionOf(c) === 'approved').length;
  const keptRejected = picked.filter((c) => decisionOf(c) === 'rejected').length;
  const kept = (): string => (keptApproved + keptRejected > 0 ? ` ${keptApproved + keptRejected} already decided (${keptApproved} approved, ${keptRejected} rejected) left unchanged.` : '');
  const reasonOk = bulkReason.trim().length >= 10;

  const approveAll = async () => {
    setBusy(true); setErr(null); setMsg(null);
    try {
      const r = await post<{ approved?: string[]; skipped?: Array<{ localCaseId: string; reason: string }> }>(`${ws.base}/workspace/approve-selected`, {
        expectedRevision: view.workspace.revision, cases: target.map((c) => ({ localCaseId: c.localCaseId, expectedCaseRevision: c.revision, expectedContentHash: c.contentHash })) });
      setMsg(`${r.approved?.length ?? 0} approved${r.skipped?.length ? `; ${r.skipped.length} not approved (${r.skipped.map((x) => `${x.localCaseId}: ${x.reason}`).join('; ')})` : ''}.${kept()}`);
      setChecked(new Set()); await ws.reload();
    } catch (e) { setErr(errorText(e)); await ws.reload(); } finally { setBusy(false); }
  };
  const rejectAll = async () => {
    setBusy(true); setErr(null); setMsg(null);
    let done = 0;
    try {
      let rev = view.workspace.revision;
      for (const c of target) {
        const r = await post<WorkspaceView>(`${ws.base}/workspace/cases/${c.localCaseId}/exclude`, { expectedRevision: rev, reason: bulkReason.trim() });
        rev = r.workspace.revision; done++;
      }
      setMsg(`${done} rejected.${kept()}`); setChecked(new Set()); setBulkReason('');
    } catch (e) { setErr(`${done} rejected before an error: ${errorText(e)}`); } finally { await ws.reload(); setBusy(false); }
  };
  const withdrawAll = async () => {
    setBusy(true); setErr(null); setMsg(null);
    let done = 0;
    try {
      let rev = view.workspace.revision;
      for (const c of withdrawable) {
        const r = await post<WorkspaceView>(`${ws.base}/workspace/cases/${c.localCaseId}/revoke`, { expectedRevision: rev, reason: 'Approval withdrawn during review.' });
        rev = r.workspace.revision; done++;
      }
      setMsg(`${done} approval${done === 1 ? '' : 's'} withdrawn.${kept()}`); setChecked(new Set());
    } catch (e) { setErr(`${done} withdrawn before an error: ${errorText(e)}`); } finally { await ws.reload(); setBusy(false); }
  };
  const scopeText = shown.length === 0 ? 'No test cases in this list.'
    : picked.length === 0 ? 'Nothing selected. Tick test cases to approve, withdraw or reject them.'
      : `${picked.length} of ${shown.length} selected: ${target.length} still need a decision, ${withdrawable.length} can have their approval withdrawn.`;

  return (
    <div className="stack">
      <MajorFindings ws={ws} review={review} />
      <ExportCases storyId={view.workspace.storyId} runId={view.workspace.runId} revision={view.workspace.revision} />
      <div className="toolbar" role="tablist" aria-label="Filter test cases">
        {([['all', `All (${all.length})`], ['open', `Needs decision (${count('open')})`], ['approved', `Approved (${count('approved')})`], ['rejected', `Rejected (${count('rejected')})`]] as Array<[Filter, string]>).map(([f, l]) => (
          <button key={f} role="tab" aria-selected={filter === f} className={filter === f ? 'pill active' : 'pill'} onClick={() => setFilter(f)}>{l}</button>
        ))}
      </div>
      {all.length > 0 && (
        <div className="panel bulk" data-testid="bulk-bar">
          <label className="check"><input type="checkbox" aria-label="Select all test cases" disabled={busy || shown.length === 0} checked={allShownChecked}
            ref={(el) => { if (el) el.indeterminate = picked.length > 0 && !allShownChecked; }} onChange={toggleAll} />Select all</label>
          <span className="muted small" data-testid="bulk-scope">{scopeText}</span>
          <button disabled={busy || target.length === 0} onClick={() => void approveAll()}>Approve selected ({target.length})</button>
          <button className="secondary" disabled={busy || withdrawable.length === 0} onClick={() => void withdrawAll()}>Withdraw selected ({withdrawable.length})</button>
          <input aria-label="Reason for rejecting" placeholder="Reason for rejecting (10+ characters)" value={bulkReason} onChange={(e) => setBulkReason(e.target.value)} />
          <button className="danger" disabled={busy || target.length === 0 || !reasonOk} onClick={() => void rejectAll()}>Reject selected ({target.length})</button>
          {picked.length > 0 && <button className="secondary" disabled={busy} onClick={() => setChecked(new Set())}>Clear selection</button>}
        </div>
      )}
      {msg && <Notice>{msg}</Notice>}
      {err && <Notice kind="bad">{err}</Notice>}
      <div className="split">
        <div className="panel list" data-testid="case-list">
          {shown.length === 0 && <p className="muted">No test cases in this view.</p>}
          {shown.map((c) => {
            const d = decisionOf(c);
            return (
              <div key={c.localCaseId} className={`item${c.localCaseId === sel ? ' sel' : ''}`}>
                <input type="checkbox" aria-label={`Select ${c.localCaseId}`} checked={checked.has(c.localCaseId)} onChange={() => toggle(c.localCaseId)} />
                <button className="itembtn" onClick={() => setSel(c.localCaseId)}><span className="mono">{c.localCaseId}</span> {c.case.title}</button>
                <Badge kind={DECISION_BADGE[d]}>{d === 'open' ? 'Decide' : d === 'approved' ? 'Approved' : 'Rejected'}</Badge>
              </div>
            );
          })}
        </div>
        <div className="panel detail">{current ? <CaseDetail key={`${current.localCaseId}@${current.revision}`} ws={ws} wc={current} review={review} onAnswer={onAnswer} ops={ops} /> : <p className="muted">Select a test case.</p>}</div>
      </div>
    </div>
  );
}

/** Open major findings only: they block approval, so a person must be able to resolve them. Minor and informational findings are not shown. */
function MajorFindings({ ws, review }: { ws: WS; review: ReviewView | null }) {
  const view = ws.view!;
  const [err, setErr] = useState<string | null>(null);
  const [rationale, setRationale] = useState<Record<string, string>>({});
  const resolve = async (f: Finding, kind: string) => {
    setErr(null);
    try { ws.setView(await post<WorkspaceView>(`${ws.base}/workspace/findings/${f.findingId}/resolve`, { expectedRevision: view.workspace.revision, kind, rationale: rationale[f.findingId] ?? '' })); }
    catch (e) { setErr(errorText(e)); }
  };
  // Publication-only findings (duplicate comparison with existing cases) are not part of Review: Publish shows and enforces them.
  const hidden = new Set(review?.publicationOnlyFindingIds ?? []);
  const open = view.workspace.findings.filter((f) => f.severity === 'major' && !f.resolution && !hidden.has(f.findingId));
  if (!review || (open.length === 0 && !err)) return null;
  return (
    <div className="panel stack" data-testid="findings">
      <h2>Open major findings</h2>
      <p className="muted small">These block approval of the cases they name until you decide on them.</p>
      {err && <Notice kind="bad">{err}</Notice>}
      {open.map((f) => {
        const kinds = f.global ? ['accepted', 'dismissed'] : ['resolved-by-edit', 'dismissed', 'excluded-from-publication'];
        const r = rationale[f.findingId] ?? '';
        return (
          <div key={f.findingId} className="finding">
            <div><Badge kind="bad">{f.severity}</Badge> {f.description} {f.testCaseIds.length > 0 && <span className="muted small">({f.testCaseIds.join(', ')})</span>}</div>
            {f.correction && <div className="muted small">Suggested: {f.correction}</div>}
            <div className="row"><label className="grow">Your decision (at least 10 characters)<input aria-label={`Rationale for ${f.findingId}`} value={r} onChange={(e) => setRationale((m) => ({ ...m, [f.findingId]: e.target.value }))} /></label>
              {kinds.map((k) => <button key={k} className="secondary" disabled={r.trim().length < 10} onClick={() => void resolve(f, k)}>{k.replace(/-/g, ' ')}</button>)}</div>
          </div>
        );
      })}
    </div>
  );
}

export function Review() {
  const a = useApp();
  const ws = useWorkspace();
  const [sub, setSub] = useState<Sub>('cases');
  const { stories, listError, loadStories } = useStoryList();
  const [choosing, setChoosing] = useState(false);
  const [stopped, setStopped] = useState<PipelineRunRow[]>([]);
  const [summary, setSummary] = useState<ReviewView | null>(null);
  // The selected test case outlives a switch to Requirement coverage and back; focus is the assumption a test case asked to answer.
  const [selCase, setSelCase] = useState<string | null>(null);
  const [focus, setFocus] = useState<{ gapId: string; nonce: number } | null>(null);
  const { view } = ws;
  const storyId = a.resolved?.storyId ?? null;
  const reviewBase = storyId !== null && a.runId ? `/api/stories/${storyId}/runs/${encodeURIComponent(a.runId)}/review` : null;
  // The one Review view of the page: every assumption control and every case warning reads it. A reload keeps the current view until the new one arrives.
  const reloadSummary = useCallback(async () => {
    if (!reviewBase) return;
    try { setSummary(await get<ReviewView>(reviewBase)); } catch { /* the earlier view stays; the control shows its own error */ }
  }, [reviewBase]);
  const answerAssumption = (gapId: string) => { setFocus({ gapId, nonce: Date.now() }); setSub('coverage'); };


  // Runs of the story that are not completed (failed, waiting for answers, running): named so they are never mistaken for the reviewed run.
  useEffect(() => {
    setStopped([]);
    if (storyId === null) return;
    get<PipelineRunRow[]>(`/api/stories/${storyId}/pipeline-runs`).then((r) => setStopped(r.filter((x) => (x.runStatus ?? x.status) !== 'completed'))).catch(() => setStopped([]));
  }, [storyId, a.tick]);

  // The selected run's Review data (read only). Its counts are shown here; the sections that use the rest arrive in later stages.
  useEffect(() => {
    setSummary(null);
    if (storyId === null || !a.runId) return;
    let live = true;
    get<ReviewView>(`/api/stories/${storyId}/runs/${encodeURIComponent(a.runId)}/review`).then((r) => { if (live) setSummary(r); }).catch(() => { if (live) setSummary(null); });
    return () => { live = false; };
  }, [storyId, a.runId, a.tick]);

  const pick = useStoryPick(() => setChoosing(false));

  const entry = stories?.find((s) => s.storyId === storyId) ?? null;
  if (storyId === null || choosing || (stories !== null && !entry)) {
    return (
      <div className="stack">
        <div className="panel review-head"><h1>Review</h1></div>
        {storyId !== null && !choosing && stories !== null && !entry && <Notice kind="warn">Story #{storyId} has no completed test plan to review. Choose another story, or generate one first.</Notice>}
        {a.resolveError && <Notice kind="bad">{a.resolveError}</Notice>}
        <StoryPicker mode="review" stories={stories} loading={!stories && !listError} error={listError} onPick={(s) => void pick(s)} />
        {choosing && <div><button onClick={() => setChoosing(false)}>Cancel</button></div>}
      </div>
    );
  }
  const selected = entry?.runs.find((r) => r.runId === a.runId) ?? null;
  const newer = stopped.filter((r) => r.runId > (a.runId || ''));
  const cases = view?.workspace.cases ?? [];
  return (
    <div className="stack">
      <div className="panel review-head">
        <h1>Review</h1>
        <p className="review-story" data-testid="review-story">Story #{storyId}{entry?.title ? ` · ${entry.title}` : a.overview?.story?.title ? ` · ${a.overview.story.title}` : ''}</p>
        {entry && entry.runs.length > 1 && (
          <label>Completed run
            <select aria-label="Run" value={a.runId} onChange={(e) => a.setRunId(e.target.value)}>
              {entry.runs.map((r) => <option key={r.runId} value={r.runId}>{`${r.runId} · ${when(r.finishedAt ?? r.createdAt)}`}</option>)}
            </select>
          </label>
        )}
        {selected && <p className="muted small" data-testid="review-run">Reviewing run <code>{selected.runId}</code> · completed {when(selected.finishedAt ?? selected.createdAt)} · {selected.testCases} test cases{entry && entry.runs[0].runId === selected.runId ? ' · the newest completed run' : ' · an older completed run'}</p>}
        <div><button className="small" onClick={() => { setChoosing(true); loadStories(); }}>Choose another story</button></div>
      </div>
      {newer.length > 0 && <Notice kind="warn"><span data-testid="review-newer">A newer run of this story is not complete ({newer.map((r) => `${r.runId}: ${(r.runStatus ?? r.status ?? 'unknown').replace('_', ' ')}`).join('; ')}). It cannot be reviewed. You are reviewing the completed run above.</span></Notice>}
      {summary && summary.problems.length > 0 && <Notice kind="warn">{summary.problems.join(' ')}</Notice>}
      {ws.error && <Notice kind="bad">{ws.error}</Notice>}
      {a.runId && ws.none && (
        <div className="panel stack"><p>This run has not been opened for review yet. Starting review creates an editable copy of the generated cases. The original run stays unchanged.</p>
          <div><button className="primary" onClick={() => void ws.create()}>Start review</button></div></div>
      )}
      {view && (
        <>
          <nav className="subtabs" aria-label="Review sections">
            {([['cases', `Test cases (${cases.length})`], ['coverage', 'Requirement coverage']] as Array<[Sub, string]>).map(([id, l]) => (
              <button key={id} className={`tab${sub === id ? ' active' : ''}`} aria-current={sub === id ? 'page' : undefined} onClick={() => { setFocus(null); setSub(id); }}>{l}</button>
            ))}
          </nav>
          {sub === 'cases' && <Cases ws={ws} review={summary} sel={selCase} setSel={setSelCase} onAnswer={answerAssumption} ops={reviewBase ? { base: reviewBase, onView: setSummary, onReload: reloadSummary } : null} />}
          {sub === 'coverage' && (summary && reviewBase
            ? <ReviewCoverage coverage={summary.coverage} assumptions={{ gaps: summary.gaps, cases: summary.cases, revision: summary.gapsRevision, base: reviewBase, onView: setSummary, onReload: reloadSummary, focus }} />
            : <p className="hint">Loading coverage…</p>)}
        </>
      )}
    </div>
  );
}
