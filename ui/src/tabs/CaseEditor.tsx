import { useEffect, useMemo, useState } from 'react';
import { get, post, put, runUrl, type AuditEntry, type TestCase, type ValidationIssue, type WorkingCase, type WorkspaceView } from '../api';
import { useApp } from '../App';
import { Badge, ErrorBox, Notice, Status, useAction } from '../components';

const CATEGORIES = ['positive', 'negative', 'boundary', 'state-transition', 'data-integrity', 'integration', 'permissions', 'regression'] as const;
const FEASIBILITY = ['UI', 'API', 'backend', 'manual', 'mixed', 'unknown'] as const;
const DISPOSITIONS = ['new', 'reuse', 'extend'] as const;

export function blankCase(product: string): TestCase {
  return {
    localCaseId: 'TC-000', title: '', objective: '', product, functionalArea: null, priority: 2, category: 'positive',
    preconditions: [], testData: [], steps: [{ action: '', expectedResult: '' }], sourceRefs: [], requirementIds: [], scenarioIds: [],
    executionFeasibility: 'UI', feasibilityNotes: '', blockers: [], disposition: 'new', existingTestCaseIds: [],
    dispositionRationale: '', assumptionDependencies: [], status: 'Not Executed',
  };
}

const splitList = (s: string): string[] => s.split(',').map((x) => x.trim()).filter(Boolean);
const lines = (s: string): string[] => s.split('\n').map((x) => x.trim()).filter(Boolean);

interface Props {
  view: WorkspaceView;
  wc: WorkingCase | null; // null = new manual case
  onClose: () => void;
  onSaved: (v: WorkspaceView, localCaseId?: string) => void;
}

/** Editor for every test case field. Validation runs on the server with the Milestone 2 rules. */
export function CaseEditor({ view, wc, onClose, onSaved }: Props) {
  const { storyId, runId, settings } = useApp();
  const base = runUrl(storyId!, runId!);
  // Keyed on the case revision and content, not object identity: background refreshes must not discard unsaved edits.
  const initial = useMemo(() => (wc ? wc.case : blankCase(Object.values(view.originals)[0]?.product ?? '')), [wc?.localCaseId, wc?.revision, wc?.contentHash]); // eslint-disable-line react-hooks/exhaustive-deps
  const [c, setC] = useState<TestCase>(initial);
  const [issues, setIssues] = useState<ValidationIssue[]>([]);
  const [validating, setValidating] = useState(false);
  const [compare, setCompare] = useState(false);
  const [history, setHistory] = useState<AuditEntry[] | null>(null);
  const act = useAction();
  const dirty = JSON.stringify(c) !== JSON.stringify(initial);
  const original = wc ? view.originals[wc.localCaseId] : undefined;
  const readOnly = wc ? ['Published', 'Excluded'].includes(wc.state) : false;
  const ready = wc ? view.evaluation.readiness[wc.localCaseId] : undefined;
  const blocking = wc ? view.blocking[wc.localCaseId] ?? [] : [];
  const errors = issues.filter((i) => i.severity === 'error');

  useEffect(() => { setC(initial); }, [initial]);

  // Immediate validation (debounced) without saving.
  useEffect(() => {
    const t = setTimeout(() => {
      setValidating(true);
      post<{ issues: ValidationIssue[] }>(`${base}/workspace/validate/${wc ? wc.localCaseId : 'new'}`, { content: wc ? c : { ...c, localCaseId: 'TC-000' } })
        .then((r) => setIssues(r.issues), (e: Error) => setIssues([{ severity: 'error', path: 'request', message: e.message }]))
        .finally(() => setValidating(false));
    }, 350);
    return () => clearTimeout(t);
  }, [c, base, wc]);

  useEffect(() => {
    if (!wc) return;
    get<{ entries: AuditEntry[] }>(`${base}/workspace/audit`).then((a) => setHistory(a.entries.filter((e) => e.details.localCaseId === wc.localCaseId)), () => setHistory([]));
  }, [base, wc]);

  const set = <K extends keyof TestCase>(k: K, v: TestCase[K]) => setC((x) => ({ ...x, [k]: v }));
  const setStep = (i: number, field: 'action' | 'expectedResult', v: string) => set('steps', c.steps.map((s, j) => (j === i ? { ...s, [field]: v } : s)));
  const moveStep = (i: number, d: -1 | 1) => { const s = [...c.steps]; [s[i], s[i + d]] = [s[i + d], s[i]]; set('steps', s); };

  const save = () => act.run(async () => {
    if (wc) {
      const r = await put<WorkspaceView & { issues: ValidationIssue[] }>(`${base}/workspace/cases/${wc.localCaseId}`, { expectedRevision: view.workspace.revision, expectedCaseRevision: wc.revision, content: c });
      onSaved(r, wc.localCaseId);
    } else {
      const { localCaseId: _ignored, ...content } = c;
      const r = await post<WorkspaceView & { localCaseId: string }>(`${base}/workspace/cases`, { expectedRevision: view.workspace.revision, content });
      onSaved(r, r.localCaseId);
    }
  });
  const approve = () => act.run(async () => onSaved(await post<WorkspaceView>(`${base}/workspace/cases/${wc!.localCaseId}/approve`, { expectedRevision: view.workspace.revision, expectedCaseRevision: wc!.revision, expectedContentHash: wc!.contentHash }), wc!.localCaseId));
  const revoke = () => act.run(async () => {
    const reason = window.prompt('Reason for revoking the approval:', '') ?? '';
    if (!reason.trim()) return;
    onSaved(await post<WorkspaceView>(`${base}/workspace/cases/${wc!.localCaseId}/revoke`, { expectedRevision: view.workspace.revision, reason }), wc!.localCaseId);
  });
  const exclude = () => act.run(async () => {
    const reason = window.prompt('Reason for excluding this case from publication (at least 10 characters):', '') ?? '';
    if (!reason.trim()) return;
    onSaved(await post<WorkspaceView>(`${base}/workspace/cases/${wc!.localCaseId}/exclude`, { expectedRevision: view.workspace.revision, reason }), wc!.localCaseId);
  });
  const restore = () => act.run(async () => onSaved(await post<WorkspaceView>(`${base}/workspace/cases/${wc!.localCaseId}/restore`, { expectedRevision: view.workspace.revision }), wc!.localCaseId));

  const approvable = wc && !dirty && wc.state !== 'Approved' && !readOnly && ready?.ready && settings?.actorAuthorized;

  return (
    <div className="editor" data-testid="case-editor">
      <div className="editor-head">
        <h2>{wc ? <>{wc.localCaseId} <Status value={wc.state} /> <Badge>{wc.origin}</Badge> <span className="muted small">rev {wc.revision}</span></> : 'New manual case'}</h2>
        <div className="row">
          {original && <button className="secondary small" onClick={() => setCompare((v) => !v)}>{compare ? 'Hide comparison' : 'Compare with original'}</button>}
          <button className="link" onClick={onClose}>Close</button>
        </div>
      </div>
      {wc?.approval && <Notice tone="ok">Approved by {wc.approval.by} at {new Date(wc.approval.at).toLocaleString()} (revision {wc.approval.caseRevision}). Saving any edit revokes this approval.</Notice>}
      {wc?.exclusion && <Notice tone="warn">Excluded by {wc.exclusion.by}: {wc.exclusion.reason}</Notice>}
      {wc?.state === 'Published' && <Notice tone="info">Published; editing the ADO case requires a separately approved extension.</Notice>}
      {blocking.length > 0 && <Notice tone="bad">Blocked by unresolved major findings: {blocking.join(', ')}. Resolve them in Review & Approval.</Notice>}
      {ready && !ready.ready && !blocking.length && wc?.state !== 'Approved' && <Notice tone="warn">Not ready for approval: {ready.reasons.join('; ')}</Notice>}

      <div className="validation" data-testid="validation">
        {validating ? <span className="muted small">Validating…</span> : errors.length ? <span className="bad">{errors.length} validation error(s)</span> : <span className="ok">Valid</span>}
        {issues.length > 0 && <ul>{issues.map((i, k) => <li key={k} className={i.severity === 'error' ? 'bad' : 'warn'}><code>{i.path}</code> {i.message}</li>)}</ul>}
      </div>

      {compare && original && <Compare original={original} current={c} />}

      <fieldset disabled={readOnly || act.busy} className="form">
        <label>Title<input value={c.title} onChange={(e) => set('title', e.target.value)} maxLength={256} data-testid="field-title" /></label>
        <label>Objective<textarea value={c.objective} onChange={(e) => set('objective', e.target.value)} rows={2} /></label>
        <div className="row">
          <label>Application<input value={c.product} onChange={(e) => set('product', e.target.value)} /></label>
          <label>Functional area<input value={c.functionalArea ?? ''} onChange={(e) => set('functionalArea', e.target.value || null)} /></label>
          <label>Priority<select value={c.priority} onChange={(e) => set('priority', Number(e.target.value))}>{[1, 2, 3, 4].map((p) => <option key={p} value={p}>{p}</option>)}</select></label>
          <label>Category<select value={c.category} onChange={(e) => set('category', e.target.value as TestCase['category'])}>{CATEGORIES.map((x) => <option key={x}>{x}</option>)}</select></label>
        </div>
        <label>Preconditions (one per line)<textarea value={c.preconditions.join('\n')} onChange={(e) => set('preconditions', lines(e.target.value))} rows={2} /></label>

        <div className="subhead">Steps <button type="button" className="small secondary" onClick={() => set('steps', [...c.steps, { action: '', expectedResult: '' }])} data-testid="add-step">Add step</button></div>
        <ol className="steps">{c.steps.map((s, i) => (
          <li key={i} data-testid="step">
            <textarea aria-label={`Step ${i + 1} action`} value={s.action} onChange={(e) => setStep(i, 'action', e.target.value)} rows={2} placeholder="Action" />
            <textarea aria-label={`Step ${i + 1} expected result`} value={s.expectedResult} onChange={(e) => setStep(i, 'expectedResult', e.target.value)} rows={2} placeholder="Expected result (observable)" />
            <div className="step-actions">
              <button type="button" className="small secondary" onClick={() => moveStep(i, -1)} disabled={i === 0} aria-label={`Move step ${i + 1} up`}>↑</button>
              <button type="button" className="small secondary" onClick={() => moveStep(i, 1)} disabled={i === c.steps.length - 1} aria-label={`Move step ${i + 1} down`}>↓</button>
              <button type="button" className="small danger" onClick={() => set('steps', c.steps.filter((_, j) => j !== i))} aria-label={`Delete step ${i + 1}`}>Delete</button>
            </div>
          </li>))}
        </ol>

        <div className="subhead">Test data <button type="button" className="small secondary" onClick={() => set('testData', [...c.testData, { name: '', description: '', value: null, source: 'synthetic', sensitive: false }])}>Add data item</button></div>
        {c.testData.map((d, i) => (
          <div className="row" key={i}>
            <input aria-label="Data name" value={d.name} placeholder="Name" onChange={(e) => set('testData', c.testData.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))} />
            <input aria-label="Data description" value={d.description} placeholder="Description" onChange={(e) => set('testData', c.testData.map((x, j) => (j === i ? { ...x, description: e.target.value } : x)))} />
            <input aria-label="Data value" value={d.value ?? ''} placeholder="Value or <placeholder>" onChange={(e) => set('testData', c.testData.map((x, j) => (j === i ? { ...x, value: e.target.value || null } : x)))} />
            <select aria-label="Data source" value={d.source} onChange={(e) => set('testData', c.testData.map((x, j) => (j === i ? { ...x, source: e.target.value as typeof d.source } : x)))}>{['synthetic', 'placeholder', 'ticket'].map((x) => <option key={x}>{x}</option>)}</select>
            <label className="check"><input type="checkbox" checked={d.sensitive} onChange={(e) => set('testData', c.testData.map((x, j) => (j === i ? { ...x, sensitive: e.target.checked } : x)))} />sensitive</label>
            <button type="button" className="small danger" onClick={() => set('testData', c.testData.filter((_, j) => j !== i))}>Remove</button>
          </div>))}
        {!settings?.limits.allowTicketValues && <p className="muted small">Ticket values are not allowed in cases (GATEKEEPER_ALLOW_TICKET_VALUES is off); use synthetic values or placeholders.</p>}

        <div className="row">
          <label>Requirement IDs<input value={c.requirementIds.join(', ')} onChange={(e) => set('requirementIds', splitList(e.target.value))} placeholder="REQ-001, REQ-002" /></label>
          <label>Scenario IDs<input value={c.scenarioIds.join(', ')} onChange={(e) => set('scenarioIds', splitList(e.target.value))} placeholder="SCN-01" /></label>
        </div>
        <div className="subhead">Source references <button type="button" className="small secondary" onClick={() => set('sourceRefs', [...c.sourceRefs, { workItemId: storyId!, field: 'System.Description', section: null, commentId: null }])}>Add reference</button></div>
        {c.sourceRefs.map((r, i) => (
          <div className="row" key={i}>
            <input aria-label="Work item" type="number" value={r.workItemId} onChange={(e) => set('sourceRefs', c.sourceRefs.map((x, j) => (j === i ? { ...x, workItemId: Number(e.target.value) } : x)))} />
            <input aria-label="Field" value={r.field} onChange={(e) => set('sourceRefs', c.sourceRefs.map((x, j) => (j === i ? { ...x, field: e.target.value } : x)))} />
            <input aria-label="Section" value={r.section ?? ''} placeholder="Section" onChange={(e) => set('sourceRefs', c.sourceRefs.map((x, j) => (j === i ? { ...x, section: e.target.value || null } : x)))} />
            <input aria-label="Comment ID" type="number" value={r.commentId ?? ''} placeholder="Comment ID" onChange={(e) => set('sourceRefs', c.sourceRefs.map((x, j) => (j === i ? { ...x, commentId: e.target.value ? Number(e.target.value) : null } : x)))} />
            <button type="button" className="small danger" onClick={() => set('sourceRefs', c.sourceRefs.filter((_, j) => j !== i))}>Remove</button>
          </div>))}
        <div className="row">
          <label>Execution feasibility<select value={c.executionFeasibility} onChange={(e) => set('executionFeasibility', e.target.value as TestCase['executionFeasibility'])}>{FEASIBILITY.map((x) => <option key={x}>{x}</option>)}</select></label>
          <label>Feasibility notes<input value={c.feasibilityNotes} onChange={(e) => set('feasibilityNotes', e.target.value)} /></label>
        </div>
        <div className="row">
          <label>Disposition<select value={c.disposition} onChange={(e) => set('disposition', e.target.value as TestCase['disposition'])}>{DISPOSITIONS.map((x) => <option key={x}>{x}</option>)}</select></label>
          <label>Existing ADO test case IDs<input value={c.existingTestCaseIds.join(', ')} onChange={(e) => set('existingTestCaseIds', splitList(e.target.value).map(Number).filter((n) => Number.isInteger(n) && n > 0))} /></label>
        </div>
        <label>Disposition rationale<textarea value={c.dispositionRationale} onChange={(e) => set('dispositionRationale', e.target.value)} rows={2} /></label>
        <label>Blockers (one per line)<textarea value={c.blockers.join('\n')} onChange={(e) => set('blockers', lines(e.target.value))} rows={2} /></label>
        <label>Assumption dependencies (one per line; non-empty marks an exploratory candidate)<textarea value={c.assumptionDependencies.join('\n')} onChange={(e) => set('assumptionDependencies', lines(e.target.value))} rows={2} /></label>
        <p className="muted small">Status: {c.status} (execution is a later milestone).</p>
      </fieldset>

      <ErrorBox error={act.error} onDismiss={act.clear} />
      <div className="toolbar sticky">
        <button onClick={() => void save()} disabled={act.busy || readOnly || !dirty || errors.length > 0} data-testid="save-draft">{wc ? 'Save draft' : 'Add manual case'}</button>
        {wc && wc.state !== 'Approved' && <button onClick={() => void approve()} disabled={!approvable || act.busy} data-testid="approve" title={dirty ? 'Save your edits first' : !settings?.actorAuthorized ? 'You are not an authorized reviewer (GATEKEEPER_AUTHORIZED_REVIEWERS)' : ready?.reasons.join('; ')}>Approve this revision</button>}
        {wc?.state === 'Approved' && <button className="secondary" onClick={() => void revoke()} disabled={act.busy} data-testid="revoke">Revoke approval</button>}
        {wc && wc.state !== 'Excluded' && wc.state !== 'Published' && <button className="secondary" onClick={() => void exclude()} disabled={act.busy} data-testid="exclude">Exclude</button>}
        {wc?.state === 'Excluded' && <button className="secondary" onClick={() => void restore()} disabled={act.busy}>Restore</button>}
        {dirty && <span className="muted small">Unsaved changes</span>}
      </div>

      {wc && <details className="section"><summary>Approval and change history ({history?.length ?? '…'})</summary>
        <ol className="log">{(history ?? []).map((h) => <li key={h.seq}><span className="muted">{new Date(h.at).toLocaleString()}</span> {h.action} by {h.actor}{typeof h.details.reason === 'string' ? ` — ${h.details.reason}` : ''}</li>)}</ol>
      </details>}
    </div>
  );
}

function Compare({ original, current }: { original: TestCase; current: TestCase }) {
  const keys = Object.keys(original) as Array<keyof TestCase>;
  const changed = keys.filter((k) => JSON.stringify(original[k]) !== JSON.stringify(current[k]));
  return (
    <div className="compare" data-testid="compare">
      <h3>Original vs edited {changed.length ? `(${changed.length} field(s) changed)` : '(no changes)'}</h3>
      <table className="table compact">
        <thead><tr><th>Field</th><th>Original</th><th>Edited</th></tr></thead>
        <tbody>{changed.map((k) => <tr key={k}><td className="mono">{k}</td><td><pre className="json">{JSON.stringify(original[k], null, 2)}</pre></td><td><pre className="json">{JSON.stringify(current[k], null, 2)}</pre></td></tr>)}</tbody>
      </table>
    </div>
  );
}
