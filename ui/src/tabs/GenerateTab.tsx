import { useMemo, useState } from 'react';
import { exportCsvUrl, get, post, runUrl, type CaseState, type ExportSummary, type Overview, type TestCase, type ValidationIssue, type WorkspaceView } from '../api';
import { useApp, JobPanel } from '../App';
import { Badge, Empty, ErrorBox, Notice, Section, Spinner, Status, useAction, useLoad } from '../components';
import { CaseEditor } from './CaseEditor';
import { DECISION_FILTERS, DecisionBadge, DecisionControls, decisionCounts, decisionRank, matchesDecision, REJECT_MIN_LENGTH, RejectForm } from './ReviewDecision';
import { TestResources } from './TestResources';

type DesignResponse = { design: { testCases: TestCase[]; notes: string[] } | null; valid: boolean; issues: ValidationIssue[]; status: string | null; statusReasons: string[] };
type SortKey = 'id' | 'title' | 'priority' | 'category' | 'state' | 'disposition';
const STATES: CaseState[] = ['Draft', 'NeedsReview', 'ReadyForApproval', 'Approved', 'Excluded', 'Published', 'PublicationFailed'];

export function useWorkspace() {
  const { storyId, runId, version } = useApp();
  return useLoad(storyId && runId ? () => get<WorkspaceView | { workspace: null }>(`${runUrl(storyId, runId)}/workspace`) : null, [storyId, runId, version]);
}

/**
 * Stage 1: a concise summary of the selected run, so the primary tab shows the outcome without the Overview
 * diagnostics. It reads the existing run overview; the full detail stays in Run Details.
 */
function RunSummary() {
  const { storyId, runId, version, goTo } = useApp();
  const ov = useLoad(storyId && runId ? () => get<Overview>(runUrl(storyId, runId)) : null, [storyId, runId, version]);
  const o = ov.data;
  if (!runId) return null;
  if (ov.error) return <ErrorBox error={ov.error} />;
  if (!o) return <div data-testid="run-summary-loading"><Spinner /></div>;
  const problem = o.run.status === 'failed' || o.run.status === 'incomplete';
  return (
    <div className="stack" data-testid="run-summary">
      <div className="row">
        <strong>Run</strong> <span className="mono">{runId}</span> <Status value={o.run.status} />
        <span className="muted small">{o.counts.cases} case(s) · {o.counts.approvals} approved · {o.counts.findings.unresolved} unresolved finding(s)</span>
        <button className="link" onClick={() => goTo('details')} data-testid="open-run-details">Run details</button>
      </div>
      <div className="small" data-testid="run-summary-headline">{o.readiness.headline}</div>
      {problem && o.blockers.length > 0 && (
        <Notice tone={o.run.status === 'failed' ? 'bad' : 'warn'}>
          {o.blockers.slice(0, 3).join(' ')}{o.blockers.length > 3 ? ` (${o.blockers.length - 3} more in Run Details)` : ''}
        </Notice>
      )}
    </div>
  );
}

export function GenerateTab() {
  const { storyId, storyInput, runId, startJob, activeJob, jobs, bump, settings, version } = useApp();
  const design = useLoad(storyId && runId ? () => get<DesignResponse>(`${runUrl(storyId, runId)}/design`) : null, [storyId, runId]);
  const ws = useWorkspace();
  const act = useAction();
  const [editing, setEditing] = useState<string | 'new' | null>(null);
  const [q, setQ] = useState('');
  const [stateFilter, setStateFilter] = useState<string>('');
  const [decisionFilter, setDecisionFilter] = useState<string>('');
  const [rejectingSelected, setRejectingSelected] = useState(false);
  const [catFilter, setCatFilter] = useState<string>('');
  const [sort, setSort] = useState<{ key: SortKey; dir: 1 | -1 }>({ key: 'id', dir: 1 });
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [bulkResult, setBulkResult] = useState<{ approved: string[]; skipped: Array<{ localCaseId: string; reason: string }> } | null>(null);
  const busy = jobs.some((j) => j.storyId === storyId && (j.state === 'running' || j.state === 'queued'));
  const view = ws.data && ws.data.workspace ? (ws.data as WorkspaceView) : null;

  const rows = useMemo(() => {
    if (!view) return [];
    const needle = q.trim().toLowerCase();
    const val = (k: SortKey, c: (typeof view.workspace.cases)[number]): string | number =>
      k === 'id' ? c.localCaseId : k === 'title' ? c.case.title.toLowerCase() : k === 'priority' ? c.case.priority : k === 'category' ? c.case.category : k === 'state' ? decisionRank(c) : c.case.disposition;
    return view.workspace.cases
      .filter((c) => !stateFilter || c.state === stateFilter)
      .filter((c) => matchesDecision(c, decisionFilter))
      .filter((c) => !catFilter || c.case.category === catFilter)
      .filter((c) => !needle || [c.localCaseId, c.case.title, c.case.objective, ...c.case.steps.flatMap((s) => [s.action, s.expectedResult])].some((t) => t.toLowerCase().includes(needle)))
      .sort((a, b) => { const x = val(sort.key, a); const y = val(sort.key, b); return (x < y ? -1 : x > y ? 1 : 0) * sort.dir; });
  }, [view, q, stateFilter, decisionFilter, catFilter, sort]);

  const onSaved = (v: WorkspaceView, id?: string) => { ws.setData(v); bump(); if (id) setEditing(id); };
  const createWorkspace = () => act.run(async () => { ws.setData(await post<WorkspaceView>(`${runUrl(storyId!, runId!)}/workspace`)); bump(); });
  const approveSelected = () => act.run(async () => {
    const cases = view!.workspace.cases.filter((c) => selected.has(c.localCaseId)).map((c) => ({ localCaseId: c.localCaseId, expectedCaseRevision: c.revision, expectedContentHash: c.contentHash }));
    const r = await post<WorkspaceView & { approved: string[]; skipped: Array<{ localCaseId: string; reason: string }> }>(`${runUrl(storyId!, runId!)}/workspace/approve-selected`, { expectedRevision: view!.workspace.revision, cases });
    setBulkResult({ approved: r.approved, skipped: r.skipped });
    ws.setData(r); bump(); setSelected(new Set());
  });
  /** Rejects the selected cases with one recorded reason (each call is the existing exclude endpoint, audited per case). */
  const rejectSelected = (reason: string) => act.run(async () => {
    let v = view!;
    try {
      for (const id of selected) v = await post<WorkspaceView>(`${runUrl(storyId!, runId!)}/workspace/cases/${id}/exclude`, { expectedRevision: v.workspace.revision, reason });
    } finally { ws.setData(v); bump(); setSelected(new Set()); setRejectingSelected(false); }
  });

  const toggleSort = (key: SortKey) => setSort((s) => ({ key, dir: s.key === key ? (s.dir === 1 ? -1 : 1) : 1 }));
  const th = (key: SortKey, label: string) => <th><button className="th" onClick={() => toggleSort(key)}>{label}{sort.key === key ? (sort.dir === 1 ? ' ▲' : ' ▼') : ''}</button></th>;
  const d = design.data;
  const exportSummary = useLoad(view && storyId && runId ? () => get<ExportSummary>(`${runUrl(storyId, runId)}/workspace/export`) : null, [storyId, runId, version, view?.workspace.revision]);
  const eligible = view ? view.workspace.cases.filter((c) => view.evaluation.readiness[c.localCaseId]?.ready && c.state !== 'Approved').map((c) => c.localCaseId) : [];

  return (
    <div className="stack" data-testid="generate">
      <div className="toolbar">
        <button onClick={() => void startJob('/api/jobs/generate', { input: storyInput })} disabled={busy} data-testid="generate-button">Generate Test Cases</button>
        <span className="muted small">Fetches the story, analyzes it with the accepted supporting resources, generates and validates test cases, then runs the independent review. Creates a new run (uses Claude subscription); existing runs and workspaces are not changed.</span>
      </div>
      {activeJob && activeJob.storyId === storyId && <JobPanel job={activeJob} />}
      <TestResources context="generate" />
      {!runId && <Empty>No run yet for this story. Add supporting resources if you have any (optional), then click Generate Test Cases.</Empty>}
      <RunSummary />
      <ErrorBox error={design.error ?? ws.error} />
      <ErrorBox error={act.error} onDismiss={act.clear} />
      {(design.loading || ws.loading) && !view && <Spinner />}
      {d && d.status === 'incomplete' && <Notice tone="warn">Incomplete run (exit code 3): {d.statusReasons.join('; ') || 'see Run Details'}. The generated cases remain reviewable.</Notice>}
      {d && !d.design && <Empty>This run has no generated test cases. Use Generate Test Cases to create a run with cases, or open Run Details to see why this run has none.</Empty>}
      {d?.design && !view && !ws.loading && (
        <div className="stack">
          <Notice tone="info">{d.design.testCases.length} generated case(s). Create a review workspace to edit, review and approve them. The original run artifacts stay unchanged.</Notice>
          {!d.valid && <Notice tone="bad">The generated design has validation issues; the workspace shows them per case.</Notice>}
          <div><button onClick={() => void createWorkspace()} disabled={act.busy} data-testid="create-workspace">Create review workspace</button></div>
          <table className="table"><thead><tr><th>ID</th><th>Title</th><th>Priority</th><th>Category</th><th>Disposition</th><th>Steps</th></tr></thead>
            <tbody>{d.design.testCases.map((c) => <tr key={c.localCaseId}><td className="mono">{c.localCaseId}</td><td>{c.title}</td><td>{c.priority}</td><td>{c.category}</td><td>{c.disposition}</td><td>{c.steps.length}</td></tr>)}</tbody></table>
        </div>)}

      {view && <>
        <div className="toolbar">
          <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search cases" aria-label="Search cases" data-testid="case-search" />
          <select value={decisionFilter} onChange={(e) => setDecisionFilter(e.target.value)} aria-label="Filter by decision" data-testid="decision-filter"><option value="">All decisions</option>{DECISION_FILTERS.map(([v, label]) => <option key={v} value={v}>{label}</option>)}</select>
          <select value={catFilter} onChange={(e) => setCatFilter(e.target.value)} aria-label="Filter by category"><option value="">All categories</option>{[...new Set(view.workspace.cases.map((c) => c.case.category))].map((s) => <option key={s}>{s}</option>)}</select>
          <details className="inline-details"><summary className="small">More filters</summary>
            <select value={stateFilter} onChange={(e) => setStateFilter(e.target.value)} aria-label="Filter by technical state" data-testid="state-filter"><option value="">All technical states</option>{STATES.map((s) => <option key={s}>{s}</option>)}</select>
          </details>
          <span className="spacer" />
          <button className="secondary" onClick={() => setEditing('new')} data-testid="add-manual">Add manual case</button>
          <button onClick={() => void approveSelected()} disabled={!selected.size || act.busy || !settings?.actorAuthorized} data-testid="approve-selected" title={settings?.actorAuthorized ? 'Approves only the selected cases that are eligible' : 'You are not an authorized reviewer'}>Approve selected eligible ({[...selected].filter((s) => eligible.includes(s)).length})</button>
          <button className="secondary" onClick={() => setRejectingSelected((v) => !v)} disabled={!selected.size || act.busy} data-testid="reject-selected">Reject selected</button>
        </div>
        {rejectingSelected && selected.size > 0 && <RejectForm label={`Why are the ${selected.size} selected case(s) rejected? The same reason is recorded for each.`} minLength={REJECT_MIN_LENGTH} busy={act.busy} onCancel={() => setRejectingSelected(false)} onSubmit={(reason) => void rejectSelected(reason)} testId="reject-selected-form" confirmLabel="Confirm rejection" />}
        {view.globalBlocking.length > 0 && <Notice tone="warn">Unresolved global findings block publication: {view.globalBlocking.join(', ')}.</Notice>}
        {bulkResult && <Notice tone={bulkResult.skipped.length ? 'warn' : 'ok'}>Approved: {bulkResult.approved.join(', ') || 'none'}.{bulkResult.skipped.length > 0 && <> Skipped: {bulkResult.skipped.map((s) => `${s.localCaseId} (${s.reason})`).join('; ')}</>}</Notice>}
        {(() => { const n = decisionCounts(view.workspace.cases); return <div className="muted small" data-testid="decision-counts">{n.approved} approved · {n.rejected} rejected · {n.undecided} not yet decided · workspace revision {view.workspace.revision}</div>; })()}
        <Section title="Export approved cases" defaultOpen={false} testId="export">
          {exportSummary.data && exportSummary.data.included.length > 0 ? <p><a href={exportCsvUrl(storyId!, runId!)} download data-testid="export-csv">Download {exportSummary.data.included.length} approved case(s) as CSV</a></p> : <p className="muted" data-testid="export-none">No approved case can be exported yet.</p>}
          {exportSummary.data && exportSummary.data.skipped.length > 0 && <ul className="small">{exportSummary.data.skipped.map((k) => <li key={k.localCaseId}><span className="mono">{k.localCaseId}</span> not exported: {k.reason}</li>)}</ul>}
          <p className="muted small">The file uses the Azure DevOps test case import layout, which has not been verified against a live import. Importing it by hand is outside Gatekeeper's publication controls: nothing is recorded in the publication registry, and the cases are not linked to the story. Use Publish to publish through the controlled flow.</p>
        </Section>

        <div className={editing ? 'split' : undefined}>
          <table className="table cases" data-testid="case-table">
            <thead><tr>
              <th><input type="checkbox" aria-label="Select all shown" checked={rows.length > 0 && rows.every((r) => selected.has(r.localCaseId))} onChange={(e) => setSelected(e.target.checked ? new Set(rows.map((r) => r.localCaseId)) : new Set())} /></th>
              {th('id', 'ID')}{th('title', 'Title')}{th('priority', 'Pri')}{th('category', 'Category')}{th('disposition', 'Disposition')}{th('state', 'Decision')}
              <th>Validation</th><th>Findings</th><th>Coverage</th><th>ADO</th>
            </tr></thead>
            <tbody>{rows.map((c) => {
              const errs = (view.evaluation.caseIssues[c.localCaseId] ?? []).filter((i) => i.severity === 'error').length;
              const warns = (view.evaluation.caseIssues[c.localCaseId] ?? []).length - errs;
              const blocking = view.blocking[c.localCaseId] ?? [];
              const pub = view.publication[c.localCaseId];
              return (
                <tr key={c.localCaseId} className={editing === c.localCaseId ? 'selected' : undefined} data-testid={`row-${c.localCaseId}`}>
                  <td><input type="checkbox" aria-label={`Select ${c.localCaseId}`} checked={selected.has(c.localCaseId)} onChange={(e) => { const s = new Set(selected); if (e.target.checked) s.add(c.localCaseId); else s.delete(c.localCaseId); setSelected(s); }} /></td>
                  <td className="mono"><button className="link" onClick={() => setEditing(c.localCaseId)}>{c.localCaseId}</button>{c.origin === 'manual' && <Badge>manual</Badge>}{c.originalContentHash && c.contentHash !== c.originalContentHash && <Badge tone="info">edited</Badge>}</td>
                  <td>{c.case.title}{c.case.assumptionDependencies.length > 0 && <Badge tone="warn" title="Assumption-dependent exploratory candidate">assumption</Badge>}</td>
                  <td>{c.case.priority}</td><td>{c.case.category}</td>
                  <td>{c.case.disposition}{c.case.existingTestCaseIds.length ? ` (${c.case.existingTestCaseIds.join(', ')})` : ''}</td>
                  <td data-testid={`decision-${c.localCaseId}`}><DecisionBadge wc={c} /><DecisionControls view={view} wc={c} onSaved={onSaved} scope="row" /></td>
                  <td>{errs ? <Badge tone="bad">{errs} error(s)</Badge> : warns ? <Badge tone="warn">{warns} warning(s)</Badge> : <Badge tone="ok">valid</Badge>}</td>
                  <td>{blocking.length ? <Badge tone="bad">{blocking.join(', ')}</Badge> : <span className="muted">—</span>}</td>
                  <td className="small">{[...c.case.requirementIds, ...c.case.scenarioIds].join(', ') || '—'}</td>
                  <td>{pub?.adoTestCaseId ? <span className="mono">{pub.adoTestCaseId}</span> : '—'}</td>
                </tr>);
            })}</tbody>
          </table>
          {editing && <CaseEditor key={`${editing}-${view.workspace.cases.find((c) => c.localCaseId === editing)?.revision ?? 0}`} view={view} wc={editing === 'new' ? null : view.workspace.cases.find((c) => c.localCaseId === editing) ?? null} onClose={() => setEditing(null)} onSaved={onSaved} />}
        </div>
        {!rows.length && <Empty>No cases match the filters.</Empty>}
      </>}
    </div>
  );
}
