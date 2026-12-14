import { useCallback, useEffect, useState } from 'react';
import { generatePlaywrightReport, get, getPlaywrightPlan, getPlaywrightResults, playwrightReportUrl, post, put, runUrl, savePlaywrightPlanText, startPlaywrightExecute, startPlaywrightPlan, type ExecutionStoryList, type ExecutionStoryView, type Job, type PlaywrightPlanView, type PlaywrightResultsView } from '../api';
import { Badge, errorText, Notice } from '../components';
import { useApp } from '../state';
import { StoryPicker, useStoryList, useStoryPick, when } from './StoryPicker';

/** 708000 ms as '11 min 48 s'; under a minute as '45 s'. */
const minutes = (ms: number): string => { const t = Math.max(0, Math.round(ms / 1000)); return t < 60 ? `${t} s` : `${Math.floor(t / 60)} min ${t % 60} s`; };
/** How many of the newest progress messages are shown; older ones are dropped from the page. */
const LATEST_MESSAGES = 2;
const slug = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const STORY_STATUS: Record<string, string> = {
  queued: 'Waiting to start…',
  running: 'Creating the execution story from the approved test cases. This can take a few minutes; you can leave this page and the job keeps running.',
  completed: 'The execution story was created.',
  failed: 'Creating the execution story failed. Nothing was saved.',
  cancelled: 'Creating the execution story was cancelled. Nothing was saved.',
};

type StoryInstruction = ExecutionStoryView['execution_story']['instructions'][number];
interface Chapter { index: number; title: string; caseIds: string[]; instructions: StoryInstruction[] }

/**
 * The saved story is one flat, ordered list of instructions; it has no chapters. They are derived here for display only: a run of consecutive
 * instructions with the same test cases is one chapter. The order is never changed and every instruction lands in exactly one chapter; nothing is
 * merged, dropped or reworded, and nothing is invented (a case that returns later simply starts another chapter).
 */
function chaptersOf(instructions: StoryInstruction[], covered: ExecutionStoryView['test_cases_covered']): Chapter[] {
  const key = (i: StoryInstruction): string => [...i.test_case_ids].sort().join('|');
  const out: Chapter[] = [];
  for (const i of instructions) {
    const last = out[out.length - 1];
    if (last && key(last.instructions[0]) === key(i)) { last.instructions.push(i); continue; }
    out.push({ index: out.length + 1, title: '', caseIds: [...new Set(i.test_case_ids)], instructions: [i] });
  }
  for (const c of out) {
    const one = c.caseIds.length === 1 ? c.caseIds[0] : null;
    const title = one ? covered.find((x) => x.test_case_id === one)?.title : undefined;
    c.title = one ? (title ? `${one} · ${title}` : one) : c.caseIds.length === 0 ? 'Instructions without a test case' : `Shared steps · ${c.caseIds.length} test cases`;
  }
  return out;
}

function Tokens({ t }: { t: ExecutionStoryView['tokens_used'] }) {
  if (!t) return <>Tokens: not reported by the provider</>;
  const parts = [['input', t.input_tokens], ['output', t.output_tokens], ['thinking', t.thinking_tokens], ['cache read', t.cache_read_input_tokens], ['cache write', t.cache_creation_input_tokens]] as const;
  const shown = parts.filter(([, n]) => n !== null).map(([k, n]) => `${k} ${n!.toLocaleString()}`);
  return <>Tokens (as reported by the provider): {shown.length ? shown.join(', ') : 'none reported'}</>;
}

/** The generated story, and the inputs for the test data it still needs. */
function StoryPanel({ url, view, setView }: { url: string; view: ExecutionStoryView; setView: (v: ExecutionStoryView) => void }) {
  const [values, setValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { setValues({}); setErr(null); }, [view.executionId]);
  const missing = view.test_data_required.filter((d) => d.status === 'missing');
  const entered = missing.filter((d) => (values[d.name] ?? '').trim() !== '');
  const save = async () => {
    setBusy(true); setErr(null);
    try {
      const next = await put<ExecutionStoryView>(`${url}/${view.executionId}/data`, { values: entered.map((d) => ({ name: d.name, value: values[d.name] })) });
      setValues({}); setView(next);
    } catch (e) { setErr(errorText(e)); } finally { setBusy(false); }
  };
  const story = view.execution_story;
  const chapters = chaptersOf(story.instructions, view.test_cases_covered);
  // The whole story and every chapter start collapsed.
  const [storyOpen, setStoryOpen] = useState(false);
  const [openChapters, setOpenChapters] = useState<Set<number>>(new Set());
  useEffect(() => { setStoryOpen(false); setOpenChapters(new Set()); }, [view.executionId]);
  const toggleChapter = (n: number, open: boolean) => setOpenChapters((prev) => { if (prev.has(n) === open) return prev; const next = new Set(prev); if (open) next.add(n); else next.delete(n); return next; });
  return (
    <section className="panel stack" data-testid="story-view">
      <h2>{story.title}</h2>
      <p>{story.summary}</p>
      <p className="muted small">
        {view.status === 'complete' ? <Badge kind="ok">Saved</Badge> : <Badge kind="warn">Not saved yet</Badge>}{' '}
        Environment: <span className="mono">{story.environment}</span> · covers {view.test_cases_covered.length} approved test case{view.test_cases_covered.length === 1 ? '' : 's'}
        {' '}· created in {minutes(view.time_taken)} · <Tokens t={view.tokens_used} />
      </p>
      <div className="small" data-testid="story-covered">{view.test_cases_covered.map((c) => <span key={c.test_case_id} className="mono" title={c.title}>{c.test_case_id}{' '}</span>)}</div>
      {(view.knowledge?.stale || view.clarifications?.status.stale)
        ? <div data-testid="story-clarifications-stale"><Notice kind="warn">{view.knowledge?.stale ? view.knowledge.reason : view.clarifications?.status.reason}</Notice></div>
        : view.clarifications && view.clarifications.status.items > 0
          && <p className="muted small" data-testid="story-clarifications">Made with {view.clarifications.status.items} Review answer{view.clarifications.status.items === 1 ? '' : 's'}: <span className="mono">{view.clarifications.status.gapIds.join(', ')}</span></p>}

      <div className="stack" data-testid="story-instructions">
        <div className="row" style={{ alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
          <strong data-testid="story-summary">{view.test_cases_covered.length} approved test case{view.test_cases_covered.length === 1 ? '' : 's'} · {chapters.length} chapter{chapters.length === 1 ? '' : 's'} · {story.instructions.length} browser instruction{story.instructions.length === 1 ? '' : 's'}</strong>
          <button type="button" className="small" data-testid="story-expand-all" onClick={() => { setStoryOpen(true); setOpenChapters(new Set(chapters.map((c) => c.index))); }}>Expand all</button>
          <button type="button" className="small" data-testid="story-collapse-all" onClick={() => { setOpenChapters(new Set()); setStoryOpen(false); }}>Collapse all</button>
        </div>
        <details open={storyOpen} onToggle={(e) => setStoryOpen(e.currentTarget.open)} data-testid="story-body">
          <summary><strong>Execution story</strong> <span className="muted small">{storyOpen ? 'click to collapse' : 'click to expand the chapters'}</span></summary>
          <div className="stack" style={{ marginTop: 8 }}>
            {chapters.map((c) => (
              <details key={c.index} open={openChapters.has(c.index)} onToggle={(e) => toggleChapter(c.index, e.currentTarget.open)} data-testid={`story-chapter-${c.index}`}>
                <summary><strong>{c.index}. {c.title}</strong> <span className="muted small">{c.instructions.length} instruction{c.instructions.length === 1 ? '' : 's'} · {c.caseIds.length} test case{c.caseIds.length === 1 ? '' : 's'}</span></summary>
                <ol start={c.instructions[0].order} className="stack" style={{ marginTop: 8 }}>
                  {c.instructions.map((i) => (
                    <li key={i.order} value={i.order} data-testid={`story-instruction-${i.order}`}>
                      <div>{i.instruction}</div>
                      {i.expected_result && <div className="muted small">Expected: {i.expected_result}</div>}
                      <div className="small muted">Test cases: {i.test_case_ids.map((id) => <span key={id} className="mono">{id} </span>)}{i.requirement_ids.length > 0 && <>· Requirements: {i.requirement_ids.map((r) => <span key={r} className="mono">{r} </span>)}</>}</div>
                    </li>
                  ))}
                </ol>
              </details>
            ))}
          </div>
        </details>
      </div>

      {view.test_data_required.some((d) => d.status !== 'withheld') && (
        <div className="stack" data-testid="story-data">
          <h3>Test data</h3>
          {view.status === 'needs-data' && <Notice kind="warn">The execution story is not saved yet. Enter the missing test data below to save it. Nothing is invented for you.</Notice>}
          <table className="grid"><thead><tr><th>Name</th><th>What is needed</th><th>Test cases</th><th>Value</th></tr></thead><tbody>
            {view.test_data_required.filter((d) => d.status !== 'withheld').map((d) => (
              <tr key={d.name} data-testid={`story-data-${slug(d.name)}`}>
                <td>{d.name}</td>
                <td>{d.description}</td>
                <td>{d.test_case_ids.map((id) => <span key={id} className="mono">{id} </span>)}</td>
                <td>
                  {d.status === 'supplied' && <span className="mono">{d.value}</span>}
                  {d.status === 'missing' && <input aria-label={`Value for ${d.name}`} data-testid={`story-input-${slug(d.name)}`} value={values[d.name] ?? ''} maxLength={500} autoComplete="off" onChange={(e) => setValues({ ...values, [d.name]: e.target.value })} />}
                </td>
              </tr>
            ))}
          </tbody></table>
          {missing.length > 0 && <div><button disabled={busy || entered.length === 0} onClick={() => void save()} data-testid="save-story-data">{entered.length === missing.length ? 'Save test data and finish the execution story' : 'Save the entered test data'}</button></div>}
          {err && <Notice kind="bad">{err}</Notice>}
        </div>
      )}
      {view.status === 'complete' && <p className="muted small" data-testid="story-saved">Saved as <span className="mono">execute/{view.executionId}/execution_plan.json</span>.</p>}
    </section>
  );
}

const PLAN_STATUS: Record<string, string> = {
  'story-ready': 'No plan has been saved for this execution story yet.',
  planning: 'The planner is working. This can take a few minutes; you can leave this page and the job keeps running.',
  'plan-saved': 'The plan is saved.',
  'plan-failed': 'Planning failed. No plan was saved.',
  generating: 'The Playwright tests are being prepared.', generated: 'The Playwright tests are ready.', 'generation-failed': 'Preparing the Playwright tests failed.',
  running: 'The tests are running.', completed: 'The execution finished.', 'run-failed': 'The last execution did not finish.',
};
const EXEC_STATUS: Record<string, string> = {
  queued: 'Waiting to start…',
  running: 'Executing: preparing the tests, running them in Microsoft Edge and making the report. You can leave this page and the job keeps running.',
  completed: 'The execution finished.',
  failed: 'The execution did not finish.',
  cancelled: 'The execution was cancelled. Partial results were stored.',
};
const OUTCOME_KIND = { Passed: 'ok', Failed: 'bad', Blocked: 'warn', 'Not Verified': 'neutral' } as const;
const REPORT_NOTE: Record<string, string> = { none: 'No report has been generated yet.', stale: 'The report was made from earlier results and is not offered for download.', invalid: 'The report files are damaged or incomplete and are not offered for download.' };

/** The case outcomes of the stored results and the report. Every value comes from the backend; the browser derives nothing. */
function Outcomes({ base, executionId, res, generating, onGenerate, reportErr }: { base: string; executionId: string; res: PlaywrightResultsView; generating: boolean; onGenerate: () => void; reportErr: string | null }) {
  const c = res.counts;
  return (
    <div className="stack" data-testid="pw-results">
      <h3>Results</h3>
      {res.problem && <Notice kind="warn"><span data-testid="results-problem">{res.problem}</span></Notice>}
      {res.run?.status === 'cancelled' && <Notice kind="warn"><span data-testid="results-cancelled">This run was cancelled. These results are partial: every case that did not finish is Not Verified.</span></Notice>}
      {res.run && res.run.status !== 'cancelled' && res.run.partial && <Notice kind="warn"><span data-testid="results-partial">Partial run. {res.run.partialReasons.join(' ')}</span></Notice>}
      {res.run && <p className="small muted" data-testid="results-run">Environment {res.run.environment} · finished {when(res.run.endedAt)} · {minutes(res.run.durationMs)}</p>}
      {c && <p data-testid="results-counts">{(['Passed', 'Failed', 'Blocked', 'Not Verified'] as const).map((k) => <span key={k}><Badge kind={OUTCOME_KIND[k]}>{k}</Badge> {c.cases[k]}{'  '}</span>)}</p>}
      {res.cases.length > 0 && (
        <table className="grid" data-testid="results-cases"><thead><tr><th>Case</th><th>ADO ID</th><th>Title</th><th>Outcome</th><th>Expected results</th><th>Why</th></tr></thead><tbody>
          {res.cases.map((x) => (
            <tr key={x.caseId} data-testid={`case-outcome-${x.caseId}`}>
              <td className="mono">{x.caseId}</td><td>{x.adoTestCaseId}</td><td>{x.title}</td>
              <td><Badge kind={OUTCOME_KIND[x.outcome]}>{x.outcome}</Badge></td>
              <td className="small">{x.expectedResults.passed} passed · {x.expectedResults.failed} failed · {x.expectedResults.notVerified} not verified</td>
              <td className="small">{x.reasons.join('; ') || <span className="muted">—</span>}</td>
            </tr>
          ))}
        </tbody></table>
      )}
      {res.casesWithoutTests.length > 0 && (
        <div className="small" data-testid="results-no-tests"><p>No generated test (Not Verified):</p>
          <ul>{res.casesWithoutTests.map((x) => <li key={x.caseId}><span className="mono">{x.caseId}</span>: {x.reason ? x.reason : <span className="muted">Unknown (the generator did not record why)</span>}</li>)}</ul></div>
      )}
      {res.requests && <p className="small muted" data-testid="results-requests">{res.requests.note}</p>}
      <div className="row" style={{ gap: 12, alignItems: 'center', flexWrap: 'wrap' }} data-testid="report-area">
        {res.report.state === 'fresh' ? (
          <>
            <a href={playwrightReportUrl(base, executionId, 'html')} data-testid="report-html" download>Download HTML report</a>
            <a href={playwrightReportUrl(base, executionId, 'pdf')} data-testid="report-pdf" download>Download PDF report</a>
          </>
        ) : res.available && !res.forCurrentPlan ? (
          <span className="muted small" data-testid="report-earlier">These results belong to an earlier plan. No report is offered for them; run Execute for the current plan.</span>
        ) : res.available && (
          <>
            <button disabled={generating} onClick={onGenerate} data-testid="generate-report">Generate report</button>
            <span className="muted small" data-testid="report-note">{res.report.reason ?? REPORT_NOTE[res.report.state]}</span>
          </>
        )}
      </div>
      {reportErr && <Notice kind="bad"><span data-testid="report-error">{reportErr}</span></Notice>}
    </div>
  );
}

/**
 * Save Plan and Execute. The backend reads the saved story, the approved cases and the test data itself; this sends nothing but the typed name of
 * Execute. Both buttons are controlled by backend responses: Execute is enabled only when the backend says it is ready. One Execute job prepares
 * the tests (valid ones are reused), runs them in Microsoft Edge and makes the report; the console shows the job's real progress lines.
 */
function PlanPanel({ base, executionId, job, execJob, follow, cancel, starting, setStarting }: { base: string; executionId: string; job: Job | null; execJob: Job | null; follow: (j: Job) => void; cancel: () => void; starting: boolean; setStarting: (b: boolean) => void }) {
  const [pw, setPw] = useState<PlaywrightPlanView | null>(null);
  const [res, setRes] = useState<PlaywrightResultsView | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [name, setName] = useState('');
  const [reporting, setReporting] = useState(false);
  const [reportErr, setReportErr] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [savingEdit, setSavingEdit] = useState(false);
  const active = !!job && (job.state === 'queued' || job.state === 'running');
  const execActive = !!execJob && (execJob.state === 'queued' || execJob.state === 'running');
  const jobId = job?.jobId ?? '';
  const execId = execJob?.jobId ?? '';
  const load = useCallback(async () => {
    try { setPw(await getPlaywrightPlan(base, executionId)); setErr(null); } catch (e) { setErr(errorText(e)); }
  }, [base, executionId]);
  const loadResults = useCallback(async () => {
    try { setRes(await getPlaywrightResults(base, executionId)); } catch (e) { setErr(errorText(e)); }
  }, [base, executionId]);
  useEffect(() => { setPw(null); setRes(null); setConfirming(false); setName(''); setReportErr(null); void load(); void loadResults(); }, [load, loadResults]);
  // A job started, moved on or ended: read the state the backend now records.
  useEffect(() => { void load(); }, [jobId, job?.state, load]);
  useEffect(() => { void load(); void loadResults(); }, [execId, execJob?.state, load, loadResults]);
  // Reopening Execute while a job is running follows that job again: it lives in the backend, not in this page.
  useEffect(() => {
    if (job || execJob || !pw?.busy) return;
    const kind = pw.busy.operation === 'plan' ? 'execution-playwright-plan' : pw.busy.operation === 'generate' || pw.busy.operation === 'run' ? 'execution-playwright-execute' : null;
    if (!kind) return;
    let stop = false;
    void get<Job[]>('/api/jobs').then((jobs) => { const j = jobs.find((x) => x.kind === kind && (x.state === 'queued' || x.state === 'running')); if (j && !stop) follow(j); }).catch(() => undefined);
    return () => { stop = true; };
  }, [pw?.busy?.operation]); // eslint-disable-line react-hooks/exhaustive-deps
  const save = async () => {
    setErr(null); setStarting(true);
    try { follow(await startPlaywrightPlan(base, executionId)); } catch (e) { const m = errorText(e); void load().then(() => setErr(m)); } finally { setStarting(false); }
  };
  const confirmExecute = async () => {
    setErr(null); setStarting(true);
    try { follow(await startPlaywrightExecute(base, executionId, name.trim())); setConfirming(false); setName(''); } catch (e) { const m = errorText(e); void load().then(() => setErr(m)); } finally { setStarting(false); }
  };
  const saveEdit = async () => {
    if (!pw) return;
    setErr(null); setSavingEdit(true);
    try { await savePlaywrightPlanText(base, executionId, draft, pw.revision); setEditing(false); await load(); await loadResults(); } catch (e) { setErr(errorText(e)); } finally { setSavingEdit(false); }
  };
  const generateReport = async () => {
    setReporting(true); setReportErr(null);
    try { await generatePlaywrightReport(base, executionId); } catch (e) { setReportErr(errorText(e)); } finally { setReporting(false); void loadResults(); }
  };
  // The gateway's refusals (why a call was not allowed) belong to the planner's story, so they are shown with its own lines.
  const lines = (job?.logs ?? []).map((l) => l.message).filter((m) => m.startsWith('[Planner]') || m.startsWith('tool call:') || m.startsWith('Refused by the gateway'));
  const execLines = (execJob?.logs ?? []).map((l) => l.message).filter((m) => /^\[(Execute|Generator|Executor)\]/.test(m) || m.startsWith('tool call:'));
  const planning = active || pw?.status === 'planning';
  const executing = execActive || pw?.status === 'generating' || pw?.status === 'running';
  const rep = execJob?.result?.report as { state?: string; message?: string | null; basis?: string | null } | undefined;
  return (
    <section className="panel stack" data-testid="plan-panel">
      <h2>Playwright plan</h2>
      {pw && <p data-testid="plan-status">{PLAN_STATUS[pw.status] ?? pw.status}{pw.planSaved && pw.planVerified && !/failed/.test(pw.status) && ' It matches the execution story.'}</p>}
      <div style={{ display: 'flex', gap: 12 }}>
        <button disabled={!pw || !pw.canSavePlan || planning || executing || starting} onClick={() => void save()} data-testid="save-plan">Save Plan</button>
        {/* Enabled only from the backend's own readiness; the typed name below is the one confirmation. */}
        <button disabled={!pw?.executeReady || planning || executing || starting || confirming} onClick={() => setConfirming(true)} data-testid="playwright-execute" title={pw?.executeNote ?? undefined}>Execute</button>
        {execActive && <button onClick={cancel} data-testid="execute-cancel">Cancel</button>}
      </div>
      {pw && !pw.executeReady && pw.executeNote && !active && !execActive && <p className="muted small" data-testid="execute-note">{pw.executeNote}</p>}
      {confirming && (
        <div className="stack" data-testid="execute-confirm-box">
          <p className="small">Execute prepares the Playwright tests (valid ones are reused), runs them in Microsoft Edge against the environment of this execution story, and makes the report. Data in that environment may be created, changed or deleted by the tests and is not restored. Type your name to confirm.</p>
          <label>Your name<input aria-label="Your name" data-testid="execute-name" value={name} maxLength={200} autoComplete="off" onChange={(e) => setName(e.target.value)} /></label>
          <div style={{ display: 'flex', gap: 12 }}>
            <button disabled={!name.trim() || starting} onClick={() => void confirmExecute()} data-testid="execute-confirm">Confirm and start</button>
            <button onClick={() => { setConfirming(false); setName(''); }} data-testid="execute-confirm-cancel">Cancel</button>
          </div>
        </div>
      )}
      {err && <Notice kind="bad">{err}</Notice>}
      {pw?.stale && <Notice kind="warn"><span data-testid="plan-stale">The execution story changed after the plan was saved. The plan is stale; save a new plan.</span></Notice>}
      {pw?.recovery.state === 'blocked' && !active && !execActive && <Notice kind="warn"><span data-testid="plan-recovery">{pw.recovery.reason}</span></Notice>}
      {pw?.recovery.state === 'will-recover' && <Notice kind="info"><span data-testid="plan-recovery">{pw.recovery.reason}</span></Notice>}
      {pw?.status === 'plan-failed' && pw.lastError && <Notice kind="bad"><span data-testid="plan-error">{pw.lastError.message}</span></Notice>}
      {(pw?.status === 'plan-saved' || pw?.status === 'generated') && pw.lastError && <Notice kind="warn"><span data-testid="replan-error">The last attempt to replace the plan did not finish ({pw.lastError.message}). The earlier plan{pw.testsGenerated ? ' and its tests are' : ' is'} kept.</span></Notice>}
      {pw && pw.problems.length > 0 && <ul className="tight" data-testid="plan-problems">{pw.problems.map((p, i) => <li key={i}>{p}</li>)}</ul>}
      {job && <p className="small muted" data-testid="plan-job">{job.state === 'queued' || job.state === 'running' ? job.stage : job.state} · {minutes(job.elapsedMs)} elapsed</p>}
      {lines.length > 0 && (
        <div>
          <h3>Planner console</h3>
          <pre className="mono small" data-testid="plan-console" aria-live="polite" style={{ whiteSpace: 'pre-wrap', maxHeight: 320, overflow: 'auto' }}>{lines.slice(-200).join('\n')}</pre>
        </div>
      )}
      {pw?.planMarkdown && (
        <details data-testid="plan-view">
          <summary>View plan.md</summary>
          {!editing && <pre className="mono small" style={{ whiteSpace: 'pre-wrap', maxHeight: 480, overflow: 'auto' }}>{pw.planMarkdown}</pre>}
          {!editing && <div><button className="small" disabled={planning || executing || starting || !pw.canSavePlan} onClick={() => { setDraft(pw.planMarkdown ?? ''); setEditing(true); setErr(null); }} data-testid="plan-edit">Edit plan.md</button></div>}
          {editing && (
            <div className="stack" data-testid="plan-editor">
              <Notice kind="warn">Saving changes the plan. The tests are generated again on the next Execute. Re-planning with Save Plan replaces manual edits. The plan must still describe every approved test case and keep its expected-result IDs.</Notice>
              <textarea className="mono small" aria-label="plan.md" rows={24} value={draft} onChange={(e) => setDraft(e.target.value)} style={{ width: '100%' }} />
              <div style={{ display: 'flex', gap: 12 }}>
                <button className="primary" disabled={savingEdit || draft.trim() === '' || draft === pw.planMarkdown} onClick={() => void saveEdit()} data-testid="plan-edit-save">Save changes</button>
                <button disabled={savingEdit} onClick={() => { setEditing(false); setErr(null); }} data-testid="plan-edit-cancel">Cancel</button>
              </div>
            </div>
          )}
        </details>
      )}

      {execJob && (
        <div className="stack" data-testid="execute-progress" aria-live="polite">
          <Notice kind={execJob.state === 'failed' ? 'bad' : execJob.state === 'cancelled' ? 'warn' : 'info'}><span data-testid="execute-status">{EXEC_STATUS[execJob.state] ?? execJob.state}</span></Notice>
          {execActive && <p className="small muted" data-testid="execute-step">Step: <strong>{execJob.stage}</strong> · {minutes(execJob.elapsedMs)} elapsed</p>}
          {execJob.state === 'failed' && execJob.error && <Notice kind="bad"><span data-testid="execute-error">{execJob.error}</span></Notice>}
          {rep?.state === 'failed' && <Notice kind="warn"><span data-testid="execute-report-warning">The tests ran, but the report could not be made: {rep.message}. The results are kept. Use Generate report to try again; no test is run again.</span></Notice>}
          {rep?.basis === 'earlier-run' && <Notice kind="warn"><span data-testid="execute-earlier">This run stored no new results. The results and report shown are from an earlier run.</span></Notice>}
          {execLines.length > 0 && (
            <div>
              <h3>Execute console</h3>
              <pre className="mono small" data-testid="execute-console" style={{ whiteSpace: 'pre-wrap', maxHeight: 320, overflow: 'auto' }}>{execLines.slice(-300).join('\n')}</pre>
            </div>
          )}
        </div>
      )}
      {res && (res.available || res.problem) && <Outcomes base={base} executionId={executionId} res={res} generating={reporting || executing} onGenerate={() => void generateReport()} reportErr={reportErr} />}
    </section>
  );
}

/**
 * Execute (GateKeeper V2): create one consolidated execution story from every approved test case of the selected run. The backend reads the
 * approved cases itself; this page sends no case, prompt or environment. The story is shown here, and the test data it needs is collected here
 * and saved with the story (never into Review). Save Plan then has the Playwright planner write plan.md beside the story. Execute is one button: after
 * one typed name the backend prepares the tests, runs them and makes the report. This page only shows what the backend reports.
 */
export function Execute() {
  const a = useApp();
  const { resolved, runId } = a;
  const { stories, listError, loadStories } = useStoryList();
  const [choosing, setChoosing] = useState(false);
  const pick = useStoryPick(() => setChoosing(false));
  const [overview, setOverview] = useState<ExecutionStoryList | null>(null);
  const [curId, setCurId] = useState('');
  const [view, setView] = useState<ExecutionStoryView | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [planStarting, setPlanStarting] = useState(false);
  const base = resolved && runId ? `${runUrl(resolved.storyId, runId)}/execute/execution-stories` : null;

  const loadOverview = useCallback(async () => {
    if (!base) { setOverview(null); return; }
    try { setOverview(await get<ExecutionStoryList>(base)); setErr(null); } catch (e) { setErr(errorText(e)); }
  }, [base]);
  useEffect(() => { setOverview(null); setCurId(''); setView(null); void loadOverview(); }, [loadOverview]);
  // Reopening Execute shows the newest story of the run (a saved one, or a draft that is still waiting for data).
  useEffect(() => { if (!curId && overview?.stories.length) setCurId(overview.stories[overview.stories.length - 1].executionId); }, [overview, curId]);
  useEffect(() => {
    setView(null);
    if (base && curId) get<ExecutionStoryView>(`${base}/${curId}`).then(setView).catch((e) => { setErr(errorText(e)); });
  }, [base, curId]);
  // A finished creation job: show its story.
  useEffect(() => {
    const j = a.job;
    if (j?.kind === 'execution-story' && j.state === 'completed' && j.result?.executionId) { setCurId(String(j.result.executionId)); void loadOverview(); }
  }, [a.job, loadOverview]);

  const entry = stories?.find((x) => x.storyId === resolved?.storyId) ?? null;
  if (!resolved || !runId || choosing || (stories !== null && !entry)) {
    return (
      <div className="stack">
        <div className="panel"><h1>Execute</h1>
          <p className="muted">Create execution story of approved test cases</p></div>
        {resolved && !choosing && stories !== null && !entry && <Notice kind="warn">Story #{resolved.storyId} has no completed test plan to execute. Choose another story, or generate one first.</Notice>}
        {a.resolveError && <Notice kind="bad">{a.resolveError}</Notice>}
        <StoryPicker mode="execute" stories={stories} loading={!stories && !listError} error={listError} onPick={(x) => void pick(x)} />
        {choosing && <div><button onClick={() => setChoosing(false)}>Cancel</button></div>}
      </div>
    );
  }

  const chosenRun = entry?.runs.find((r) => r.runId === runId) ?? null;
  const job = a.job?.kind === 'execution-story' ? a.job : null;
  const creating = starting || (!!job && (job.state === 'queued' || job.state === 'running'));
  const approved = overview?.approvedCases ?? null;
  const planJob = a.job?.kind === 'execution-playwright-plan' ? a.job : null;
  const execJob = a.job?.kind === 'execution-playwright-execute' ? a.job : null;
  const create = async () => {
    setErr(null); setStarting(true);
    try { setCurId(''); setView(null); a.follow(await post<Job>(base!, {})); } catch (e) { setErr(errorText(e)); } finally { setStarting(false); }
  };
  const invalid = overview?.stories.filter((s) => s.status === 'invalid') ?? [];

  return (
    <div className="stack">
      <div className="panel"><h1>Execute <span className="muted small">Story #{resolved.storyId} · run {runId}</span></h1>
        <p className="muted">Create execution story of approved test cases</p>
        {chosenRun && <p className="muted small" data-testid="execute-run">Run <code>{chosenRun.runId}</code> · completed {when(chosenRun.finishedAt ?? chosenRun.createdAt)}</p>}
        <p data-testid="approved-count">{approved === null ? 'Counting approved test cases…' : `${approved} approved test case${approved === 1 ? '' : 's'}`}</p>
        <div style={{ marginTop: 16 }}><button className="small" onClick={() => { setChoosing(true); loadStories(); }}>Choose another story</button></div>
        <div style={{ marginTop: 16 }}><button disabled={creating || !approved} onClick={() => void create()} data-testid="create-story">Create Execution Story</button></div>
        {approved === 0 && <Notice kind="warn">There are no approved test cases in this run. Approve cases in Review first. <button className="link" onClick={() => a.go('review')}>Go to Review</button></Notice>}
      </div>
      {err && <Notice kind="bad">{err}</Notice>}
      {invalid.length > 0 && <Notice kind="bad">A saved execution story cannot be read ({invalid.map((s) => s.executionId).join(', ')}). It is not changed or repaired.</Notice>}

      {job && (
        <section className="panel stack" data-testid="story-progress" aria-live="polite">
          <Notice kind={job.state === 'failed' ? 'bad' : 'info'}><span data-testid="story-status">{STORY_STATUS[job.state] ?? job.state}</span></Notice>
          {(job.state === 'queued' || job.state === 'running') && (
            <div className="small muted">
              <div>Step: <strong>{job.stage}</strong> · {minutes(job.elapsedMs)} elapsed</div>
              <ul className="tight">{(job.logs ?? []).slice(-LATEST_MESSAGES).map((l, i) => <li key={`${l.at}-${i}`}>{new Date(l.at).toLocaleTimeString()} · {l.message}</li>)}</ul>
            </div>
          )}
          {job.state === 'failed' && job.error && <ul className="tight" data-testid="story-issues">{job.error.split(' | ').map((m, i) => <li key={i}>{m}</li>)}</ul>}
        </section>
      )}

      {view && base && <StoryPanel url={base} view={view} setView={(v) => { setView(v); void loadOverview(); }} />}
      {view?.status === 'complete' && base && curId && <PlanPanel base={base} executionId={curId} job={planJob} execJob={execJob} follow={a.follow} cancel={a.cancelJob} starting={planStarting || creating} setStarting={setPlanStarting} />}
    </div>
  );
}
