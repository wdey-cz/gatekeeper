import { useEffect, useState } from 'react';
import { generatePlaywrightReport, get, getPlaywrightResults, linkUrl, runUrl, type Attempt, type CaseOutcome, type ExecEvidence, type ExecList, type ExecResults, type ExecutionStoryList, type PlaywrightResultsView } from '../api';
import { Badge, errorText, Notice } from '../components';
import { useApp } from '../state';
import { PlaywrightResultsCard } from './PlaywrightResults';

/**
 * Results (GateKeeper V2): a read-only view of the Failed and Blocked cases of one execution attempt, built only from the
 * stored execution results through the existing results and evidence routes. It analyses nothing, creates no defect,
 * starts no session and writes nothing.
 */

const FAILING = new Set(['Failed', 'Blocked']);

function CaseFailure({ c, evidence, evidenceUrl }: { c: CaseOutcome; evidence: ExecEvidence[]; evidenceUrl: (id: string) => string }) {
  const f = c.failure ?? null;
  const assertions = (c.assertions ?? []).filter((x) => x.status !== 'verified' && x.status !== 'Passed');
  const steps = (c.steps ?? []).filter((x) => x.status === 'failed' || x.status === 'uncertain' || x.status === 'not-done');
  const ids = new Set([...(c.evidenceIds ?? []), ...(f?.evidenceIds ?? [])]);
  const items = evidence.filter((e) => e.localCaseId === c.localCaseId && (ids.size === 0 || ids.has(e.evidenceId)));
  const errors = [...(c.errors ?? []), ...(f?.errors ?? [])];
  return (
    <article className="card failure" data-testid="failure" data-case={c.localCaseId}>
      <header className="failure-head">
        <h3><span className="mono">{c.localCaseId}</span> {c.title ?? ''}</h3>
        <Badge kind={c.outcome === 'Failed' ? 'bad' : 'warn'}>{c.outcome}</Badge>
      </header>
      {(c.reasons?.length || c.summary || c.reason) && <p>{[...(c.reasons ?? []), c.summary ?? c.reason ?? ''].filter(Boolean).join(' ')}</p>}
      {f && (
        <dl className="facts">
          <dt>Check</dt><dd>{f.assertionId}</dd>
          <dt>Expected</dt><dd>{f.expected}</dd>
          <dt>Observed</dt><dd>{f.actual}</dd>
          {f.reproduction.length > 0 && <><dt>Steps to reproduce</dt><dd><ol className="tight">{f.reproduction.map((r, i) => <li key={i}>{r}</li>)}</ol></dd></>}
          {f.note && <><dt>Note</dt><dd>{f.note}</dd></>}
        </dl>
      )}
      {errors.length > 0 && <div><strong>Error messages</strong><ul className="tight">{errors.map((e, i) => <li key={i} className="mono small">{e}</li>)}</ul></div>}
      {assertions.length > 0 && <div><strong>Checks not passed</strong><ul className="tight">{assertions.map((x) => <li key={x.assertionId}>{x.assertionId}: {x.status}{x.expected ? `. Expected: ${x.expected}` : ''}{x.actual ? `. Observed: ${x.actual}` : ''}{x.note ? ` (${x.note})` : ''}</li>)}</ul></div>}
      {steps.length > 0 && <div><strong>Steps not completed</strong><ul className="tight">{steps.map((s) => <li key={s.actionId}>{s.description} <span className="muted small">({s.status}{s.note ? `: ${s.note}` : ''})</span></li>)}</ul></div>}
      {(c.limitations?.length ?? 0) > 0 && <p className="muted small">Limitations: {c.limitations!.join(' ')}</p>}
      <div><strong>Evidence and logs</strong>
        {items.length ? <ul className="tight">{items.map((e) => <li key={e.evidenceId}><a href={evidenceUrl(e.evidenceId)} target="_blank" rel="noopener noreferrer">{e.type === 'screenshot' ? 'Screenshot' : e.type === 'console' ? 'Console log' : e.type === 'network' ? 'Network log' : e.type === 'snapshot' ? 'Page snapshot' : 'Page state'} {e.evidenceId}</a> <span className="muted small">{e.note}</span></li>)}</ul>
          : <p className="muted small">No evidence was stored for this case.</p>}
      </div>
    </article>
  );
}

export function Results() {
  const a = useApp();
  const { resolved, runId } = a;
  const [list, setList] = useState<ExecList | null>(null);
  const [execId, setExecId] = useState('');
  const [res, setRes] = useState<ExecResults | null>(null);
  const [attemptId, setAttemptId] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const base = resolved && runId ? `${runUrl(resolved.storyId, runId)}/executions` : null;
  // The Playwright execution of the saved execution story: its stored results and report (read only; Generate report only makes the report again).
  const storiesBase = resolved && runId ? `${runUrl(resolved.storyId, runId)}/execute/execution-stories` : null;
  const [pwList, setPwList] = useState<ExecutionStoryList | null>(null);
  const [pwId, setPwId] = useState('');
  const [pwRes, setPwRes] = useState<PlaywrightResultsView | null>(null);
  const [reporting, setReporting] = useState(false);
  const [reportErr, setReportErr] = useState<string | null>(null);
  useEffect(() => {
    setPwList(null); setPwId('');
    if (storiesBase) get<ExecutionStoryList>(storiesBase).then((l) => { setPwList(l); const ok = l.stories.filter((x) => x.status === 'complete'); setPwId(ok.at(-1)?.executionId ?? ''); }).catch(() => setPwList(null));
  }, [storiesBase, a.tick]);
  const loadPw = async () => { if (storiesBase && pwId) { try { setPwRes(await getPlaywrightResults(storiesBase, pwId)); } catch (e) { setErr(errorText(e)); } } };
  useEffect(() => { setPwRes(null); setReportErr(null); void loadPw(); }, [storiesBase, pwId, a.tick]); // eslint-disable-line react-hooks/exhaustive-deps
  const generateReport = async () => {
    if (!storiesBase || !pwId) return;
    setReporting(true); setReportErr(null);
    try { await generatePlaywrightReport(storiesBase, pwId); } catch (e) { setReportErr(errorText(e)); } finally { setReporting(false); void loadPw(); }
  };
  const showPw = !!pwRes && (pwRes.available || !!pwRes.problem || !!pwRes.live || !!pwRes.lastFailure);
  // While a run is going the tab follows it: the backend's live view is read again every few seconds, and the saved results replace it when the run ends.
  const running = !!pwRes?.live;
  useEffect(() => { if (!running) return undefined; const t = setInterval(() => { void loadPw(); }, 3000); return () => clearInterval(t); }, [running, storiesBase, pwId]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    setList(null); setErr(null);
    if (base) get<ExecList>(base).then((l) => { setList(l); setExecId((cur) => (cur && l.executions.some((x) => x.executionId === cur) ? cur : l.executions.at(-1)?.executionId ?? '')); }).catch((e) => setErr(errorText(e)));
  }, [base, a.tick]);
  useEffect(() => {
    setRes(null);
    if (base && execId) get<ExecResults>(`${base}/${execId}/results`).then((r) => { setRes(r); setAttemptId((cur) => (cur && r.results.attempts.some((x) => x.attemptId === cur) ? cur : r.results.attempts.at(-1)?.attemptId ?? '')); }).catch((e) => setErr(errorText(e)));
  }, [base, execId, a.tick]);

  const head = <div className="page-head"><h1>Results</h1><p className="lede">Failed and blocked test cases of an execution, with the recorded errors and evidence. Read only: nothing is analysed or created here.</p></div>;
  const attempts = res?.results.attempts ?? [];
  const attempt: Attempt | null = attempts.find((x) => x.attemptId === attemptId) ?? null;
  const failing = attempt ? attempt.cases.filter((c) => FAILING.has(c.outcome)) : [];

  return (
    <div className="page">
      {head}
      {err && <Notice kind="bad">{err}</Notice>}
      {pwList && pwList.stories.filter((x) => x.status === 'complete').length > 1 && (
        <div className="card toolbar"><label className="inline">Execution story<select aria-label="Execution story" value={pwId} onChange={(e) => setPwId(e.target.value)}>{pwList.stories.filter((x) => x.status === 'complete').map((x) => <option key={x.executionId} value={x.executionId}>{x.executionId}</option>)}</select></label></div>
      )}
      {showPw && resolved && storiesBase && <PlaywrightResultsCard storyId={resolved.storyId} base={storiesBase} executionId={pwId} res={pwRes!} generating={reporting} onGenerate={() => void generateReport()} reportErr={reportErr} />}
      {!showPw && (!resolved || !runId) && <div className="card empty" data-testid="results-empty"><p>No execution results available yet.</p><p className="muted small">Results of an execution appear here once one has been recorded for the selected run.</p></div>}
      {!showPw && base && list && (list.executions.length === 0 || (res && attempts.length === 0)) && <div className="card empty" data-testid="results-empty"><p>No execution results available yet.</p></div>}
      {base && list && list.executions.length > 0 && attempts.length > 0 && (
        <>
          <div className="card toolbar">
            <label className="inline">Execution plan<select aria-label="Execution plan" value={execId} onChange={(e) => setExecId(e.target.value)}>{list.executions.map((x) => <option key={x.executionId} value={x.executionId}>{x.executionId} · {x.environment}</option>)}</select></label>
            <label className="inline">Attempt<select aria-label="Attempt" value={attemptId} onChange={(e) => setAttemptId(e.target.value)}>{attempts.map((t) => <option key={t.attemptId} value={t.attemptId}>{t.attemptId} · {t.status}</option>)}</select></label>
            {attempt && <span className="muted small">{Object.entries(attempt.counts).filter(([, n]) => n > 0).map(([k, n]) => `${n} ${k}`).join(', ')}</span>}
          </div>
          {attempt && failing.length === 0 && <div className="card empty" data-testid="results-none"><p>No failures in this execution.</p></div>}
          {failing.map((c) => <CaseFailure key={c.localCaseId} c={c} evidence={(res?.evidence ?? []).filter((e) => e.attemptId === attempt!.attemptId)} evidenceUrl={(id) => linkUrl(`${base}/${execId}/evidence/${encodeURIComponent(id)}`)} />)}
        </>
      )}
    </div>
  );
}
