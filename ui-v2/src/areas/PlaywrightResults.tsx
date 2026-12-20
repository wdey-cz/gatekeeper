import { Badge, Notice } from '../components';
import { linkUrl, playwrightReportUrl, type PlaywrightResultsView } from '../api';
import { when } from './StoryPicker';

/** 708000 ms as '11 min 48 s'; under a minute as '45 s'. */
const minutes = (ms: number): string => { const t = Math.max(0, Math.round(ms / 1000)); return t < 60 ? `${t} s` : `${Math.floor(t / 60)} min ${t % 60} s`; };
const OUTCOME_KIND = { Passed: 'ok', Failed: 'bad', Blocked: 'warn', 'Not Verified': 'neutral' } as const;
const TILE_KIND = { Passed: 'ok', Failed: 'bad', Blocked: 'warn', 'Not Verified': 'neutral' } as const;
const REPORT_NOTE: Record<string, string> = { none: 'No report has been generated yet.', stale: 'The report was made from earlier results and is not offered for download.', invalid: 'The report files are damaged or incomplete and are not offered for download.' };

/**
 * The stored results of one execution story (Results tab): the case outcomes and the report. Every value comes from the backend; the browser derives
 * nothing, creates nothing and starts no test. Generate report only makes the report again from the stored results.
 */
export function PlaywrightResultsCard({ storyId, base, executionId, res, generating, onGenerate, reportErr }: { storyId: number; base: string; executionId: string; res: PlaywrightResultsView; generating: boolean; onGenerate: () => void; reportErr: string | null }) {
  const c = res.counts;
  const live = res.live ?? null;
  const fresh = res.report.state === 'fresh' && !live;
  return (
    <section className="panel stack results-card" data-testid="pw-results">
      <div className="results-head">
        <div>
          <h2>Execution · Story #{storyId}</h2>
          {res.run && <p className="small muted" style={{ margin: '.2rem 0 0' }} data-testid="results-run">Environment <span className="mono chip-text">{res.run.environment}</span> · finished {when(res.run.endedAt)} · {minutes(res.run.durationMs)}</p>}
        </div>
        <div className="results-actions" data-testid="report-area">
          {fresh && (
            <>
              <a className="btn-outline" href={linkUrl(playwrightReportUrl(base, executionId, 'html'))} data-testid="report-html" download>⤓ HTML report</a>
              <a className="btn-solid" href={linkUrl(playwrightReportUrl(base, executionId, 'pdf'))} data-testid="report-pdf" download>⤓ PDF report</a>
            </>
          )}
          {!fresh && res.available && res.forCurrentPlan && <button disabled={generating} onClick={onGenerate} data-testid="generate-report">Generate report</button>}
        </div>
      </div>
      {live && (
        <Notice kind="info">
          <span data-testid="results-live">Run in progress: {live.finished.length} of {live.total} test{live.total === 1 ? '' : 's'} finished. {res.available ? 'The results below are from the previous run and will be replaced when this one ends.' : 'The results appear here when the run ends.'}</span>
        </Notice>
      )}
      {live && live.finished.length > 0 && (
        <ul className="tight" data-testid="results-live-tests">
          {live.finished.map((f) => <li key={`${f.caseId}-${f.title}`}><span className="mono">{f.caseId}</span> <Badge kind={f.status === 'passed' ? 'ok' : f.status === 'failed' ? 'bad' : f.status === 'blocked' ? 'warn' : 'neutral'}>{f.status === 'notRun' ? 'Not run' : f.status === 'passed' ? 'Passed' : f.status === 'failed' ? 'Failed' : 'Blocked'}</Badge></li>)}
        </ul>
      )}
      {!live && res.lastFailure && <Notice kind="warn"><span data-testid="results-last-failure">The latest run did not finish: {res.lastFailure.message}{res.available ? ' The results below are from an earlier run.' : ''}</span></Notice>}
      {!fresh && res.available && !res.forCurrentPlan && <span className="muted small" data-testid="report-earlier">These results belong to an earlier plan. No report is offered for them; run Execute for the current plan.</span>}
      {!fresh && res.available && res.forCurrentPlan && <span className="muted small" data-testid="report-note">{res.report.reason ?? REPORT_NOTE[res.report.state]}</span>}
      {reportErr && <Notice kind="bad"><span data-testid="report-error">{reportErr}</span></Notice>}
      {res.problem && <Notice kind="warn"><span data-testid="results-problem">{res.problem}</span></Notice>}
      {res.run?.status === 'cancelled' && <Notice kind="warn"><span data-testid="results-cancelled">This run was cancelled. These results are partial: every case that did not finish is Not Verified.</span></Notice>}
      {res.run && res.run.status !== 'cancelled' && res.run.partial && <Notice kind="warn"><span data-testid="results-partial">Partial run. {res.run.partialReasons.join(' ')}</span></Notice>}
      {c && (
        <div className="tiles" data-testid="results-counts">
          {(['Passed', 'Failed', 'Blocked', 'Not Verified'] as const).map((k) => <div key={k} className={`tile tile-${TILE_KIND[k]}`}><strong>{c.cases[k]}</strong><span>{k}</span></div>)}
        </div>
      )}
      {res.cases.length > 0 && (
        <div className="data-scroll" style={{ maxHeight: 'none' }}>
          <table className="data-table" data-testid="results-cases"><thead><tr><th>Case</th><th>ADO ID</th><th>Title</th><th>Outcome</th><th>Expected results</th><th>Why</th></tr></thead><tbody>
            {res.cases.map((x) => (
              <tr key={x.caseId} data-testid={`case-outcome-${x.caseId}`}>
                <td className="mono"><strong>{x.caseId}</strong></td><td>{x.adoTestCaseId}</td><td>{x.title}</td>
                <td><Badge kind={OUTCOME_KIND[x.outcome]}>{x.outcome}</Badge></td>
                <td className="small">{x.expectedResults.passed + x.expectedResults.failed + x.expectedResults.notVerified} expected<br />{x.expectedResults.passed} passed · {x.expectedResults.failed} failed · {x.expectedResults.notVerified} not verified</td>
                <td className="small">{x.reasons.join('; ') || <span className="muted">—</span>}</td>
              </tr>
            ))}
          </tbody></table>
        </div>
      )}
      {res.casesWithoutTests.length > 0 && (
        <div className="stack" style={{ gap: '.5rem' }} data-testid="results-no-tests">
          <div className="console-head"><h3>No generated test <Badge>Not Verified</Badge></h3><span className="muted small">{res.casesWithoutTests.length} case{res.casesWithoutTests.length === 1 ? '' : 's'}</span></div>
          <div className="console-box" style={{ fontFamily: 'inherit', fontSize: '.9rem' }}>
            {res.casesWithoutTests.map((x) => <div key={x.caseId} className="console-line"><span className="mono console-tag">{x.caseId}</span>{' '}{x.reason ? x.reason : <span className="muted">Unknown (the generator did not record why)</span>}</div>)}
          </div>
        </div>
      )}
      {res.requests && <p className="small muted" data-testid="results-requests">{res.requests.note}</p>}
    </section>
  );
}
