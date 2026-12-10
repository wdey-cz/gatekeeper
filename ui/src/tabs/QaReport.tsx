import { useState } from 'react';
import { get, post, runUrl, type ReportGenerated, type ReportsResponse } from '../api';
import { useApp } from '../App';
import { Badge, Empty, ErrorBox, fmtTime, KV, Notice, Section, useAction, useLoad } from '../components';

/**
 * Milestone 5: the consolidated QA report (PDF) of the selected run. Display and request only: the backend
 * assembles the report from the stored records and renders it locally; nothing here changes a record, and no
 * Azure DevOps, Claude or application browser is involved. The scope is always explicit: the generation run
 * alone, or the plan and attempt selected above when the person chooses to include them.
 */
export function QaReport({ storyId, runId, selection }: { storyId: number; runId: string; selection: { executionId: string; attemptId: string } | null }) {
  const { version } = useApp();
  const base = `${runUrl(storyId, runId)}/reports`;
  const list = useLoad(() => get<ReportsResponse>(base), [base, version]);
  const act = useAction();
  const [includeAttempt, setIncludeAttempt] = useState(false);
  const [last, setLast] = useState<ReportGenerated | null>(null);
  const scope = includeAttempt && selection ? selection : null;

  const generate = () => act.run(async () => {
    setLast(null);
    const r = await post<ReportGenerated>(base, scope ? { executionId: scope.executionId, attemptId: scope.attemptId } : {});
    setLast(r); list.reload();
  });
  const reports = list.data?.reports ?? [];

  return (
    <Section title="QA report (PDF)" count={reports.length || undefined} testId="qa-report">
      <p className="small muted">A consolidated PDF of the recorded analysis, coverage, test design, review, publication, execution and result publication of this run. It is assembled from the stored records only (no AI session) and stored beside the run; earlier reports are never overwritten.</p>
      <KV rows={[
        ['Story', <span data-testid="report-scope-story">{storyId}</span>],
        ['Generation run', <span className="mono" data-testid="report-scope-run">{runId}</span>],
        ['Execution', <span data-testid="report-scope-execution">{scope ? <><span className="mono">{scope.executionId}</span> · attempt <span className="mono">{scope.attemptId}</span></> : <span className="muted">not included (generation run only)</span>}</span>],
      ]} />
      {selection
        ? <label className="small"><input type="checkbox" checked={includeAttempt} onChange={(e) => setIncludeAttempt(e.target.checked)} data-testid="report-include-attempt" /> Include execution plan <span className="mono">{selection.executionId}</span>, attempt <span className="mono">{selection.attemptId}</span> (selected above). Other attempts are listed as history only.</label>
        : <p className="small muted">No attempt is selected above, so the report covers the generation run only.</p>}
      <div className="toolbar">
        <button className="primary" onClick={generate} disabled={act.busy} data-testid="report-generate">{act.busy ? 'Generating…' : 'Generate QA report'}</button>
      </div>
      <ErrorBox error={act.error} />
      {last && <Notice tone="ok"><span data-testid="report-generated">Generated <span className="mono">{last.report.file}</span> at {fmtTime(last.report.generatedAt)}{last.report.pages ? ` · ${last.report.pages} pages` : ''}.</span>{' '}
        <a href={`${base}/${encodeURIComponent(last.report.reportId)}`} download={last.report.file} data-testid="report-download-latest">Download PDF</a>
        {last.limitations.length > 0 && <div className="small">The report notes {last.limitations.length} validation problem(s) in the selected records.</div>}</Notice>}
      <ErrorBox error={list.error} />
      {reports.length ? <table className="table compact" data-testid="report-list"><thead><tr><th>Report</th><th>Generated</th><th>Scope</th><th>Pages</th><th>Status</th><th></th></tr></thead>
        <tbody>{reports.map((r) => <tr key={r.reportId}>
          <td className="mono">{r.file}</td><td>{fmtTime(r.generatedAt)}</td>
          <td>{r.attemptId ? <span className="mono">{r.executionId} · {r.attemptId}</span> : <span className="muted">generation run only</span>}</td>
          <td>{r.pages ?? '—'}</td>
          <td>{r.valid ? <Badge tone="ok">stored</Badge> : <Badge tone="bad" title={r.issue ?? undefined}>invalid</Badge>}</td>
          <td>{r.valid ? <a href={`${base}/${encodeURIComponent(r.reportId)}`} download={r.file} data-testid={`report-download-${r.reportId}`}>Download PDF</a> : <span className="small muted">{r.issue}</span>}</td>
        </tr>)}</tbody></table>
        : !list.loading && <Empty>No report has been generated for this run.</Empty>}
    </Section>
  );
}
