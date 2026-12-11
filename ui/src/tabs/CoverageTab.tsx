import { useState } from 'react';
import type { WorkspaceView } from '../api';
import { Badge, Empty, ErrorBox, Notice, Spinner, Status } from '../components';
import { useWorkspace } from './GenerateTab';
import { TraceabilityPanel } from './TraceabilityPanel';

/** Coverage per acceptance criterion / scenario / requirement, recomputed server-side after every edit. */
export function CoverageTab() {
  const ws = useWorkspace();
  const [onlyGaps, setOnlyGaps] = useState(false);
  if (ws.loading && !ws.data) return <Spinner />;
  if (ws.error) return <ErrorBox error={ws.error} />;
  const view = ws.data && ws.data.workspace ? (ws.data as WorkspaceView) : null;
  if (!view) return <Empty>Coverage is computed from the review workspace. Create it in the Generate Test Cases tab.</Empty>;
  const rows = view.coverage.filter((r) => !onlyGaps || r.missing || r.approvedCaseIds.length === 0);
  const ids = (xs: Array<string | number>) => (xs.length ? xs.join(', ') : <span className="muted">—</span>);
  return (
    <div className="stack" data-testid="coverage">
      <TraceabilityPanel view={view} />
      <h3 className="subhead">Coverage per target (your working copy)</h3>
      <div className="toolbar">
        <span className="muted small">Documented = explicit scenario or acceptance criterion in the story; inferred = derived, assumed or unknown requirement. Recomputed from the working copy at revision {view.workspace.revision}; excluded cases do not count.</span>
        <span className="spacer" />
        <label className="check"><input type="checkbox" checked={onlyGaps} onChange={(e) => setOnlyGaps(e.target.checked)} />Only gaps</label>
      </div>
      {view.evaluation.globalIssues.length > 0 && <Notice tone="warn">{view.evaluation.globalIssues.map((i) => i.message).join(' | ')}</Notice>}
      <table className="table" data-testid="coverage-table">
        <thead><tr><th>Target</th><th>Kind</th><th>Basis</th><th>Text</th><th>Generated</th><th>Assumption / blocked</th><th>Existing ADO</th><th>Approved</th><th>Rejected</th><th>Status</th><th>Review</th></tr></thead>
        <tbody>{rows.map((r) => (
          <tr key={r.targetId} className={r.missing ? 'gap' : undefined} data-testid={`cov-${r.targetId}`}>
            <td className="mono">{r.targetId}</td>
            <td>{r.kind}{r.scope && r.scope !== 'in' ? ` (${r.scope})` : ''}</td>
            <td>{r.documented ? <Badge tone="ok">documented</Badge> : <Badge tone="warn">inferred{r.classification ? `: ${r.classification}` : ''}</Badge>}</td>
            <td className="text-cell">{r.text}</td>
            <td>{ids(r.generatedCaseIds)}</td>
            <td>{ids([...r.assumptionCaseIds, ...r.blockedCaseIds])}</td>
            <td>{ids(r.existingTestCaseIds)}</td>
            <td>{ids(r.approvedCaseIds)}</td>
            <td>{ids(r.excludedCaseIds)}</td>
            <td>{r.missing ? <Badge tone="bad">missing</Badge> : <Status value={r.claimedStatus} />}</td>
            <td>{r.reviewStatus ? <><Status value={r.reviewStatus} />{r.reviewComment && <div className="muted small">{r.reviewComment}</div>}</> : '—'}</td>
          </tr>))}
        </tbody>
      </table>
      <p className="muted small">Schema validation alone does not prove complete coverage; review the gaps and the reviewer verdicts.</p>
    </div>
  );
}
