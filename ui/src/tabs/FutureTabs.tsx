import { useEffect, useState } from 'react';
import { get, runUrl, type ExecResultsResponse, type ExecutionsResponse, type PublicationSummary } from '../api';
import { useApp } from '../App';
import { Empty, ErrorBox, fmtTime, Notice, Section, Spinner, Status, useLoad } from '../components';
import { AttemptSummary, CaseResults, OutcomeCounts } from './ExecutionResults';
import { QaReport } from './QaReport';
import { ResultPublication } from './ResultPublication';

/**
 * Results tab: execution results of the selected run's plans (Milestone 4B.2), the existing run and
 * publication summaries, and (Milestone 4B.4) the owner-confirmed publication of the selected attempt's
 * Passed and Failed outcomes to Azure DevOps, and (Milestone 5) the consolidated QA report (PDF) of the selected
 * run. Nothing here changes a result.
 */
export function ResultsTab() {
  const { storyId, runId, runs, version } = useApp();
  const [selection, setSelection] = useState<{ executionId: string; attemptId: string } | null>(null);
  useEffect(() => { setSelection(null); }, [storyId, runId]);
  const pubs = useLoad(storyId ? () => get<PublicationSummary[]>(`/api/stories/${storyId}/publications`) : null, [storyId, version]);
  return (
    <div className="stack" data-testid="results">
      <Notice tone="info">Execution results are local and are never changed here. The Passed and Failed outcomes of a selected attempt can be published to Azure DevOps only through an explicit, owner-confirmed result publication below. The QA report (PDF) is generated locally from the stored records.</Notice>
      {!storyId ? <Empty>Open a story to see its results.</Empty> : <>
        {runId ? <ExecutionResultsView storyId={storyId} runId={runId} onSelection={setSelection} /> : <Empty>Select a run to see its execution results.</Empty>}
        {runId && <QaReport key={`${storyId}-${runId}`} storyId={storyId} runId={runId} selection={selection} />}
        <Section title="Existing run summaries" count={runs.length} defaultOpen={false}>
          {runs.length ? <table className="table compact"><thead><tr><th>Run</th><th>Command</th><th>Status</th><th>Finished</th><th>Cases</th><th>Findings</th></tr></thead>
            <tbody>{runs.map((r) => <tr key={r.runId}><td className="mono">{r.runId}</td><td>{r.command ?? '—'}</td><td><Status value={r.status} /></td><td>{fmtTime(r.finishedAt)}</td><td>{r.hasDesign ? r.testCases : '—'}</td><td>{r.findings ? `${r.findings.major} major, ${r.findings.minor} minor, ${r.findings.info} info` : '—'}</td></tr>)}</tbody></table>
            : <span className="muted">None.</span>}
        </Section>
        <Section title="Publication summaries" count={pubs.data?.length ?? 0} defaultOpen={false}>
          {pubs.data?.length ? <table className="table compact"><thead><tr><th>Publication</th><th>Created</th><th>Cases</th><th>Status</th><th>Suite</th></tr></thead>
            <tbody>{pubs.data.map((p) => <tr key={p.publicationId}><td className="mono">{p.publicationId}</td><td>{fmtTime(p.createdAt)}</td><td>{p.cases}</td><td><Status value={p.status} /></td><td>{p.suite?.path ?? '—'}</td></tr>)}</tbody></table>
            : <span className="muted">None.</span>}
        </Section>
      </>}
    </div>
  );
}

function ExecutionResultsView({ storyId, runId, onSelection }: { storyId: number; runId: string; onSelection: (s: { executionId: string; attemptId: string } | null) => void }) {
  const { version } = useApp();
  const base = `${runUrl(storyId, runId)}/executions`;
  const list = useLoad(() => get<ExecutionsResponse>(base), [base, version]);
  const [executionId, setExecutionId] = useState<string | null>(null);
  const [attemptId, setAttemptId] = useState<string | null>(null);
  useEffect(() => {
    const l = list.data?.executions ?? [];
    if (!executionId || !l.some((e) => e.executionId === executionId)) setExecutionId(l[0]?.executionId ?? null);
  }, [list.data]); // eslint-disable-line react-hooks/exhaustive-deps
  const url = executionId ? `${base}/${executionId}` : null;
  const res = useLoad(url ? () => get<ExecResultsResponse>(`${url}/results`) : null, [url, version]);

  const attemptsNow = res.data?.results.attempts ?? [];
  const shown = attemptsNow.find((a) => a.attemptId === attemptId) ?? attemptsNow[attemptsNow.length - 1] ?? null;
  const shownId = executionId && shown && res.data?.results.executionId === executionId ? shown.attemptId : null;
  useEffect(() => { onSelection(executionId && shownId ? { executionId, attemptId: shownId } : null); }, [executionId, shownId]); // eslint-disable-line react-hooks/exhaustive-deps

  if (list.loading && !list.data) return <Spinner />;
  if (list.error) return <ErrorBox error={list.error} />;
  if (!list.data?.executions.length) return <Empty>No execution plan for this run.</Empty>;
  const attempts = res.data?.results.attempts ?? [];
  const attempt = attempts.find((a) => a.attemptId === attemptId) ?? attempts[attempts.length - 1] ?? null;
  return (
    <Section title="Execution results" count={attempts.length ? `${attempts.length} attempt(s)` : undefined} testId="results-execution">
      <div className="toolbar">
        <label className="small">Execution plan{' '}
          <select value={executionId ?? ''} onChange={(e) => { setExecutionId(e.target.value); setAttemptId(null); }} aria-label="Execution plan" data-testid="results-plan-select">
            {list.data.executions.map((e) => <option key={e.executionId} value={e.executionId}>{e.executionId} · {e.environment ?? '?'} · r{e.revision}</option>)}
          </select>
        </label>
        {attempts.length > 0 && <label className="small">Attempt{' '}
          <select value={attempt?.attemptId ?? ''} onChange={(e) => setAttemptId(e.target.value)} aria-label="Attempt" data-testid="results-attempt-select">
            {[...attempts].reverse().map((a) => <option key={a.attemptId} value={a.attemptId}>{a.attemptId} · {a.status} · {fmtTime(a.startedAt)}</option>)}
          </select>
        </label>}
      </div>
      <ErrorBox error={res.error} />
      {!attempt ? <Empty>This plan has not been executed.</Empty> : <>
        <OutcomeCounts attempt={attempt} />
        <AttemptSummary attempt={attempt} />
        {attempt.blockers.length > 0 && <Notice tone="warn">{attempt.blockers.join(' · ')}</Notice>}
        {attempt.error && <Notice tone="bad">{attempt.error}</Notice>}
        <CaseResults attempt={attempt} url={url!} evidence={res.data?.evidence ?? []} testId="results-cases" />
        <ResultPublication key={`${executionId}-${attempt.attemptId}`} url={url!} attempt={attempt} />
      </>}
    </Section>
  );
}
