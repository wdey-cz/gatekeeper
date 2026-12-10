import { useMemo, useState } from 'react';
import { get, post, runUrl, type CaseState, type TestCase, type ValidationIssue, type WorkspaceView } from '../api';
import { useApp, JobPanel } from '../App';
import { Badge, Empty, ErrorBox, Notice, Spinner, Status, useAction, useLoad } from '../components';
import { CaseEditor } from './CaseEditor';
import { TestResources } from './TestResources';

type DesignResponse = { design: { testCases: TestCase[]; notes: string[] } | null; valid: boolean; issues: ValidationIssue[]; status: string | null; statusReasons: string[] };
type SortKey = 'id' | 'title' | 'priority' | 'category' | 'state' | 'disposition';
const STATES: CaseState[] = ['Draft', 'NeedsReview', 'ReadyForApproval', 'Approved', 'Excluded', 'Published', 'PublicationFailed'];

export function useWorkspace() {
  const { storyId, runId, version } = useApp();
  return useLoad(storyId && runId ? () => get<WorkspaceView | { workspace: null }>(`${runUrl(storyId, runId)}/workspace`) : null, [storyId, runId, version]);
}

export function GenerateTab() {
  const { storyId, storyInput, runId, startJob, activeJob, jobs, bump, settings } = useApp();
  const design = useLoad(storyId && runId ? () => get<DesignResponse>(`${runUrl(storyId, runId)}/design`) : null, [storyId, runId]);
  const ws = useWorkspace();
  const act = useAction();
  const [editing, setEditing] = useState<string | 'new' | null>(null);
  const [q, setQ] = useState('');
  const [stateFilter, setStateFilter] = useState<string>('');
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
      k === 'id' ? c.localCaseId : k === 'title' ? c.case.title.toLowerCase() : k === 'priority' ? c.case.priority : k === 'category' ? c.case.category : k === 'state' ? STATES.indexOf(c.state) : c.case.disposition;
    return view.workspace.cases
      .filter((c) => !stateFilter || c.state === stateFilter)
      .filter((c) => !catFilter || c.case.category === catFilter)
      .filter((c) => !needle || [c.localCaseId, c.case.title, c.case.objective, ...c.case.steps.flatMap((s) => [s.action, s.expectedResult])].some((t) => t.toLowerCase().includes(needle)))
      .sort((a, b) => { const x = val(sort.key, a); const y = val(sort.key, b); return (x < y ? -1 : x > y ? 1 : 0) * sort.dir; });
  }, [view, q, stateFilter, catFilter, sort]);

  const onSaved = (v: WorkspaceView, id?: string) => { ws.setData(v); bump(); if (id) setEditing(id); };
  const createWorkspace = () => act.run(async () => { ws.setData(await post<WorkspaceView>(`${runUrl(storyId!, runId!)}/workspace`)); bump(); });
  const approveSelected = () => act.run(async () => {
    const cases = view!.workspace.cases.filter((c) => selected.has(c.localCaseId)).map((c) => ({ localCaseId: c.localCaseId, expectedCaseRevision: c.revision, expectedContentHash: c.contentHash }));
    const r = await post<WorkspaceView & { approved: string[]; skipped: Array<{ localCaseId: string; reason: string }> }>(`${runUrl(storyId!, runId!)}/workspace/approve-selected`, { expectedRevision: view!.workspace.revision, cases });
    setBulkResult({ approved: r.approved, skipped: r.skipped });
    ws.setData(r); bump(); setSelected(new Set());
  });
  const excludeSelected = () => act.run(async () => {
    const reason = window.prompt(`Reason for excluding ${selected.size} case(s) (at least 10 characters):`, '') ?? '';
    if (!reason.trim()) return;
    let v = view!;
    try {
      for (const id of selected) v = await post<WorkspaceView>(`${runUrl(storyId!, runId!)}/workspace/cases/${id}/exclude`, { expectedRevision: v.workspace.revision, reason });
    } finally { ws.setData(v); bump(); setSelected(new Set()); }
  });

  const toggleSort = (key: SortKey) => setSort((s) => ({ key, dir: s.key === key ? (s.dir === 1 ? -1 : 1) : 1 }));
  const th = (key: SortKey, label: string) => <th><button className="th" onClick={() => toggleSort(key)}>{label}{sort.key === key ? (sort.dir === 1 ? ' ▲' : ' ▼') : ''}</button></th>;
  const d = design.data;
  const eligible = view ? view.workspace.cases.filter((c) => view.evaluation.readiness[c.localCaseId]?.ready && c.state !== 'Approved').map((c) => c.localCaseId) : [];

  return (
    <div className="stack" data-testid="generate">
      <div className="toolbar">
        <button onClick={() => void startJob('/api/jobs/generate', { input: storyInput })} disabled={busy} data-testid="generate-button">Analyze and generate</button>
        <span className="muted small">Creates a new run (fresh analysis, test design, independent review). Existing runs and workspaces are not changed.</span>
      </div>
      {activeJob && activeJob.storyId === storyId && <JobPanel job={activeJob} />}
      <TestResources context="generate" />
      <ErrorBox error={design.error ?? ws.error} />
      <ErrorBox error={act.error} onDismiss={act.clear} />
      {(design.loading || ws.loading) && !view && <Spinner />}
      {d && d.status === 'incomplete' && <Notice tone="warn">Incomplete run (exit code 3): {d.statusReasons.join('; ') || 'see Overview'}. The generated cases remain reviewable.</Notice>}
      {d && !d.design && <Empty>This run has no generated test cases. Use “Analyze and generate” to create a run with cases.</Empty>}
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
          <select value={stateFilter} onChange={(e) => setStateFilter(e.target.value)} aria-label="Filter by state" data-testid="state-filter"><option value="">All states</option>{STATES.map((s) => <option key={s}>{s}</option>)}</select>
          <select value={catFilter} onChange={(e) => setCatFilter(e.target.value)} aria-label="Filter by category"><option value="">All categories</option>{[...new Set(view.workspace.cases.map((c) => c.case.category))].map((s) => <option key={s}>{s}</option>)}</select>
          <span className="spacer" />
          <button className="secondary" onClick={() => setEditing('new')} data-testid="add-manual">Add manual case</button>
          <button onClick={() => void approveSelected()} disabled={!selected.size || act.busy || !settings?.actorAuthorized} data-testid="approve-selected" title={settings?.actorAuthorized ? 'Approves only the selected cases that are eligible' : 'You are not an authorized reviewer'}>Approve selected eligible ({[...selected].filter((s) => eligible.includes(s)).length})</button>
          <button className="secondary" onClick={() => void excludeSelected()} disabled={!selected.size || act.busy}>Exclude selected</button>
        </div>
        {view.globalBlocking.length > 0 && <Notice tone="warn">Unresolved global findings block publication: {view.globalBlocking.join(', ')}.</Notice>}
        {bulkResult && <Notice tone={bulkResult.skipped.length ? 'warn' : 'ok'}>Approved: {bulkResult.approved.join(', ') || 'none'}.{bulkResult.skipped.length > 0 && <> Skipped: {bulkResult.skipped.map((s) => `${s.localCaseId} (${s.reason})`).join('; ')}</>}</Notice>}
        <div className="muted small">{Object.entries(view.evaluation.counts).filter(([, n]) => n > 0).map(([k, n]) => `${k}: ${n}`).join(' · ')} · workspace revision {view.workspace.revision}</div>

        <div className={editing ? 'split' : undefined}>
          <table className="table cases" data-testid="case-table">
            <thead><tr>
              <th><input type="checkbox" aria-label="Select all shown" checked={rows.length > 0 && rows.every((r) => selected.has(r.localCaseId))} onChange={(e) => setSelected(e.target.checked ? new Set(rows.map((r) => r.localCaseId)) : new Set())} /></th>
              {th('id', 'ID')}{th('title', 'Title')}{th('priority', 'Pri')}{th('category', 'Category')}{th('disposition', 'Disposition')}{th('state', 'State')}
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
                  <td><Status value={c.state} /></td>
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
