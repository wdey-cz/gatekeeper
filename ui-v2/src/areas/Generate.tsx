import { useEffect, useState } from 'react';
import { get, type ClarificationSummary, type Job, type LibraryView, type PipelineRunRow, type PipelineView, type StageName } from '../api';
import { Notice } from '../components';
import { TestResources } from '../TestResources';
import { storyIdOf, urlProjectOf, useApp } from '../state';

type RowState = 'todo' | 'now' | 'done' | 'warn' | 'fail';
interface Row { label: string; state: RowState; note: string | null }

/**
 * The pipeline rows, driven only by what the backend reports for the job. A generate job has four real steps, each announced
 * by the job as its own stage: requirement analysis, test design, independent review and the deterministic mapping of
 * requirements to test cases. Rows without a step of their own follow their neighbour: "Generating plan" (the analysis
 * output) and "Referring to existing resources in references" (references are frozen when the run starts) are marked done
 * when test design begins. "Mapping requirements to test cases" is shown in progress while the job reports that stage and is
 * done only when the backend says the record was written (a failed or skipped mapping is never shown as done). Generating
 * stops at reviewed, mapped test cases: the execution plan is made later, in Execute, from the cases a person approved in
 * Review, so it is not a row here. Nothing is estimated: no percentages and no times.
 */
const PIPELINE_LABELS = ['Fetching ADO resources', 'Generating plan', 'Referring to existing resources in references', 'Generating test cases', 'Mapping requirements to test cases'] as const;

/** The step a job is in. A stopped job's stage is overwritten by its final state, so its last announced stage comes from the log. */
function activeStage(job: Job): string {
  const s = job.stage.toLowerCase();
  if (job.state !== 'failed' && job.state !== 'cancelled') return s;
  const last = [...(job.logs ?? [])].reverse().map((l) => /^Stage: (.+)$/.exec(l.message)?.[1]).find((x): x is string => !!x);
  return (last ?? s).toLowerCase();
}

function pipelineRows(job: Job | null, selectedRefs: number, libraryOn: boolean, fetched = false): Row[] {
  const refsNote = selectedRefs || libraryOn ? `${selectedRefs ? `${selectedRefs} story resource${selectedRefs === 1 ? '' : 's'}` : ''}${selectedRefs && libraryOn ? ' and ' : ''}${libraryOn ? 'approved product references' : ''} frozen with the run` : 'No references selected';
  const rows: Row[] = PIPELINE_LABELS.map((label) => ({ label, state: 'todo' as RowState, note: null }));
  if (!job) return rows;
  const s = activeStage(job);
  // 0 analysis, 1 test design, 2 independent review, 3 mapping requirements to test cases
  const phase = s.includes('mapping requirements') ? 3 : s.includes('independent review') ? 2 : s.includes('test design') ? 1 : 0;
  const finished = job.state === 'completed' || job.state === 'incomplete';
  const stopped = job.state === 'failed' || job.state === 'cancelled';
  const analyzeOnly = job.kind === 'analyze';
  const set = (i: number, state: RowState, note: string | null) => { rows[i] = { ...rows[i], state, note }; };
  const stop = (i: number) => set(i, job.state === 'failed' ? 'fail' : 'warn', job.state === 'failed' ? job.error ?? 'Failed' : 'Cancelled');

  if (analyzeOnly) {
    if (finished) set(0, 'done', 'Story and linked items read (analysis only)');
    else if (stopped) stop(0);
    else set(0, 'now', 'Reading the story and its linked work items (read-only)');
    return rows;
  }
  if (!finished && phase === 0) {
    // A retry never reads Azure DevOps again: the saved story is reused and the analysis is written again.
    if (fetched && !stopped) { set(0, 'done', 'Story and linked items saved earlier'); set(1, 'now', 'Analysing the saved story'); }
    else if (stopped) stop(0); else set(0, 'now', 'Reading the story and its linked work items (read-only)');
    return rows;
  }
  set(0, 'done', 'Story and linked items read');
  set(1, 'done', 'Requirement analysis recorded');
  set(2, 'done', refsNote);
  const cases = typeof job.result?.testCases === 'number' ? job.result.testCases : null;
  const drafted = `${cases ?? 'The'} test case${cases === 1 ? '' : 's'} drafted`;
  if (finished) {
    set(3, job.state === 'incomplete' ? 'warn' : 'done', `${drafted}${job.state === 'incomplete' ? ', with open issues to review' : ' and independently reviewed'}`);
    const t = job.result?.traceability;
    if (t === 'written') set(4, 'done', 'Each requirement is linked to the cases that cover it (see Coverage in Review)');
    else if (t === 'failed') set(4, 'warn', 'The map could not be recorded; Review builds it from the stored run when you open Coverage');
    else set(4, 'todo', 'Not run: there is no valid test design to map');
  } else if (stopped) {
    if (phase === 3) { set(3, 'done', `${drafted} and independently reviewed`); stop(4); } else stop(3);
  } else if (phase === 3) {
    set(3, 'done', `${drafted} and independently reviewed`);
    set(4, 'now', 'Linking each requirement to the test cases that cover it');
  } else set(3, 'now', phase === 2 ? 'Independent review of the drafted cases' : 'Writing test cases');
  return rows;
}

/** Which pipeline row a stored stage belongs to. The mapping of requirements to cases is recorded together with test generation. */
const STAGE_ROW: Record<StageName, number> = { fetch: 0, plan: 1, library_analysis: 2, traceability: 4, test_generation: 3 };
const STAGE_PLAIN: Record<StageName, string> = { fetch: 'reading the story', plan: 'analysing the story', library_analysis: 'checking your references', traceability: 'listing the requirements', test_generation: 'writing and reviewing the test cases' };

/** The rows of a stopped run, from the backend's own stage states (never estimated). */
function rowsFromRun(run: PipelineView): Row[] {
  const rows: Row[] = PIPELINE_LABELS.map((label) => ({ label, state: 'todo' as RowState, note: null }));
  const set = (i: number, state: RowState, note: string | null) => { rows[i] = { ...rows[i], state, note }; };
  for (const st of run.stages) {
    const i = STAGE_ROW[st.stage];
    if (st.status === 'completed') set(i, 'done', st.stage === 'fetch' ? 'Story and linked items saved' : null);
    else if (st.status === 'failed') set(i, 'fail', st.error?.message ?? 'Failed');
    else if (st.status === 'needs_input') set(i, 'warn', 'Waiting for your answers');
  }
  // The map to the cases is part of test generation: it is done exactly when test generation is.
  if (run.stages.find((x) => x.stage === 'test_generation')?.status === 'completed') set(4, 'done', 'Each requirement is linked to the cases that cover it');
  return rows;
}

function Pipeline({ job, selectedRefs, libraryOn, run, fetched }: { job: Job | null; selectedRefs: number; libraryOn: boolean; run: PipelineView | null; fetched: boolean }) {
  const rows = run ? rowsFromRun(run) : pipelineRows(job, selectedRefs, libraryOn, fetched);
  const running = job?.state === 'queued' || job?.state === 'running';
  const current = rows.findIndex((r) => r.state === 'now' || r.state === 'fail');
  const doneCount = rows.filter((r) => r.state === 'done' || r.state === 'warn').length;
  const status = run ? (run.status === 'needs_input' ? { text: 'Needs your answers', kind: 'warn' as const } : { text: 'Failed', kind: 'bad' as const })
    : !job ? { text: 'Idle', kind: 'neutral' as const }
    : running ? { text: `Step ${current >= 0 ? current + 1 : doneCount + 1} of ${rows.length}`, kind: 'ok' as const }
      : job.state === 'completed' ? { text: 'Ready for review', kind: 'ok' as const }
        : job.state === 'incomplete' ? { text: 'Needs attention', kind: 'warn' as const }
          : job.state === 'cancelled' ? { text: 'Cancelled', kind: 'warn' as const } : { text: 'Failed', kind: 'bad' as const };
  return (
    <aside className="card pipeline" aria-label="Pipeline" data-testid="pipeline">
      {(job || run) && <div className="pipeline-bar" aria-hidden="true"><span style={{ width: `${(doneCount / rows.length) * 100}%` }} /></div>}
      <div className="pipeline-head"><h2>Pipeline</h2><span className={`status-chip ${status.kind}`} data-testid="pipeline-status">{status.text}</span></div>
      <ol className="pipeline-steps">
        {rows.map((r, i) => (
          <li key={r.label} className={`pstep ${r.state}`} data-state={r.state}>
            <span className="pmark" aria-hidden="true">{r.state === 'done' ? '✓' : r.state === 'fail' ? '✕' : r.state === 'warn' ? '!' : r.state === 'now' ? '' : i + 1}</span>
            <span className="ptext"><span className="plabel">{r.label}</span>{r.note && <span className="pnote">{r.note}</span>}<span className="sr-only"> ({r.state === 'now' ? 'in progress' : r.state === 'todo' ? 'pending' : r.state === 'done' ? 'completed' : r.state === 'warn' ? 'warning' : 'failed'})</span></span>
          </li>
        ))}
      </ol>
      {!job && !run && <p className="pipeline-idle">Starts once the story checks out. You review everything before it&apos;s published.</p>}
      {run?.failure && <Notice kind="bad">{`This run stopped while ${STAGE_PLAIN[run.failure.stage]}: ${run.failure.message}`}</Notice>}
      {!run && job?.state === 'failed' && job.error && <Notice kind="bad">{job.error}</Notice>}
    </aside>
  );
}

/** Generate: one form (ADO project, story, test resources) and the live pipeline beside it. It produces test cases for Review. */
export function Generate() {
  const a = useApp();
  const { resolved, settings } = a;
  const [lib, setLib] = useState<LibraryView | null>(null);
  const [useLib, setUseLib] = useState(true);
  const [selected, setSelected] = useState<string[]>([]);
  const [infoOpen, setInfoOpen] = useState(false);
  const [pv, setPv] = useState<PipelineView | null>(null);
  const [stoppedRuns, setStoppedRuns] = useState<PipelineRunRow[]>([]);
  const [focusId, setFocusId] = useState<string | null>(null);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  // An explicit earlier run whose Review answers the new run uses; empty: none (the default, never chosen for the person).
  const [answersFrom, setAnswersFrom] = useState('');
  const [answersInfo, setAnswersInfo] = useState<ClarificationSummary | null>(null);

  useEffect(() => { get<LibraryView>('/api/library').then(setLib).catch(() => setLib(null)); }, [a.tick]);
  useEffect(() => { setSelected([]); setAnswersFrom(''); }, [resolved?.storyId]);
  useEffect(() => {
    setAnswersInfo(null);
    if (!answersFrom || resolved?.storyId == null) return;
    let dead = false;
    get<ClarificationSummary>(`/api/stories/${resolved.storyId}/runs/${encodeURIComponent(answersFrom)}/review/clarifications`).then((s) => { if (!dead) setAnswersInfo(s); }).catch(() => { if (!dead) setAnswersInfo({ items: -1, gapIds: [] }); });
    return () => { dead = true; };
  }, [answersFrom, resolved?.storyId]);

  const jobRunId = a.job && a.job.kind === 'generate' ? a.job.runId : null;
  const jobBusy = a.job?.state === 'queued' || a.job?.state === 'running';
  const storyKey = resolved?.storyId ?? null;
  // The stopped runs of the open story (failed, or waiting for answers). Review lists completed runs only.
  useEffect(() => {
    if (storyKey === null) { setStoppedRuns([]); return; }
    get<PipelineRunRow[]>(`/api/stories/${storyKey}/pipeline-runs`).then((rs) => setStoppedRuns(rs.filter((r) => r.runStatus === 'failed' || r.runStatus === 'needs_input'))).catch(() => setStoppedRuns([]));
  }, [storyKey, a.tick]);
  useEffect(() => { setFocusId(null); setAnswers({}); }, [a.job?.jobId, storyKey]);
  // The stored state of the run this page is about: the run of the last job, or a stopped run the person chose to continue.
  const viewId = focusId ?? jobRunId;
  useEffect(() => {
    if (storyKey === null || !viewId) { setPv(null); return; }
    if (jobBusy && viewId === jobRunId) return; // while a job works, its own live stage is shown
    let dead = false;
    get<PipelineView>(`/api/stories/${storyKey}/runs/${encodeURIComponent(viewId)}/pipeline`).then((v) => { if (!dead) setPv(v); }).catch(() => { if (!dead) setPv(null); });
    return () => { dead = true; };
  }, [storyKey, viewId, jobBusy, jobRunId, a.tick]);
  const stopped = !!pv && !jobBusy && (pv.status === 'failed' || pv.status === 'needs_input') ? pv : null;

  const libCount = lib ? lib.entries.filter((e) => e.effective && e.stages.some((s) => s === 'analysis' || s === 'generation' || s === 'review')).length : 0;
  const job = a.job && (a.job.kind === 'analyze' || a.job.kind === 'generate') ? a.job : null;
  const running = job?.state === 'queued' || job?.state === 'running';
  const done = (job?.state === 'completed' || job?.state === 'incomplete') && !stopped && !(focusId && pv?.runId === focusId);
  const ov = a.overview;

  const input = a.storyInput.trim();
  const storyId = storyIdOf(input);
  const urlProject = urlProjectOf(input);
  const projectMismatch = !!urlProject && a.adoProjects.length > 0 && !a.adoProjects.some((p) => p.toLowerCase() === urlProject.toLowerCase());
  const inputError = !input ? null : storyId === null ? 'Enter a story ID or a work item link like dev.azure.com/…/_workitems/edit/12345.' : projectMismatch ? `That link names the Azure DevOps project ${urlProject}, which is not configured here.` : null;
  const checked = resolved && storyId === resolved.storyId ? resolved : null;
  const canGenerate = !running && !a.resolving && !!storyId && !inputError;

  // A pasted link selects its own project; the backend still validates it.
  useEffect(() => {
    if (urlProject) { const p = a.adoProjects.find((x) => x.toLowerCase() === urlProject.toLowerCase()); if (p && p !== a.adoProject) a.setAdoProject(p); }
  }, [urlProject, a]);

  /** The single action: the complete generation workflow (analysis, test design and independent review). No execution plan is made here. */
  const start = async () => {
    const r = checked ?? await a.resolveStory();
    if (!r) return;
    const resources = { ...(useLib && libCount ? { library: true } : {}), ...(selected.length ? { runOnly: selected } : {}) };
    const from = answersFrom && r.storyId === resolved?.storyId ? answersFrom : '';
    await a.startJob('generate', { input: r.input, ...(Object.keys(resources).length ? { resources } : {}), ...(from ? { clarificationsFrom: from } : {}) });
  };
  const answerRuns = checked ? a.runs.filter((r) => r.hasDesign) : [];

  return (
    <div className="page">
      <div className="page-head">
        <h1>New test plan</h1>
        <p className="lede">Point Gatekeeper at an Azure DevOps story. It reads the requirements, fills gaps from your references and drafts a plan for you to review. Nothing is published until you approve it.</p>
      </div>
      <div className="gen-grid">
        <section className="card form-card" aria-label="New test plan">
          <div className="form-body">
            <div className="field">
              <span className="field-label" id="ado-project-label">ADO project <span className="req">*</span></span>
              {a.adoProjects.length ? (
                <div className="segmented" role="radiogroup" aria-labelledby="ado-project-label">
                  {a.adoProjects.map((p) => (
                    <button key={p} type="button" role="radio" aria-checked={a.adoProject === p} className={a.adoProject === p ? 'on' : ''} disabled={running || (!!urlProject && !projectMismatch)} onClick={() => a.setAdoProject(p)}>{p}</button>
                  ))}
                </div>
              ) : <p className="field-error">No Azure DevOps project is configured (ADO_PROJECT or ADO_PROJECTS). Ask an administrator.</p>}
            </div>

            <div className="field">
              <label className="field-label" htmlFor="story-input">ADO story / URL <span className="req">*</span></label>
              <input id="story-input" aria-label="Story URL or ID" className={inputError ? 'invalid' : ''} value={a.storyInput} disabled={running} placeholder="Story ID or URL, e.g. 12345"
                onChange={(e) => a.setStoryInput(e.target.value)} onBlur={() => { if (storyId && !inputError && !checked) void a.resolveStory(); }} onKeyDown={(e) => { if (e.key === 'Enter' && storyId && !inputError) void a.resolveStory(); }} />
              {inputError ? <p className="field-error">{inputError}</p>
                : checked ? <p className="field-ok" data-testid="story-check">✓ Work item #{checked.storyId}{checked.adoProject ? ` · ${checked.adoProject}` : ''}{(checked.title ?? ov?.story?.title) ? ` · ${checked.title ?? ov?.story?.title}` : ''}</p>
                  : a.resolving ? <p className="hint">Checking…</p>
                    : <p className="hint">Accepts an ID or a link like dev.azure.com/…/_workitems/edit/12345</p>}
              {a.resolveError && <Notice kind="bad">{a.resolveError}</Notice>}
              {checked && stoppedRuns.length > 0 && !running && (
                <p className="hint" data-testid="stopped-runs">A run of this story stopped before it finished ({stoppedRuns[stoppedRuns.length - 1].runStatus === 'needs_input' ? 'it is waiting for your answers' : 'it failed'}).{' '}
                  <button type="button" className="link" onClick={() => setFocusId(stoppedRuns[stoppedRuns.length - 1].runId)}>Continue that run</button></p>
              )}
              {checked && a.runs.length > 0 && <p className="hint">This story already has {a.runs.length} run{a.runs.length > 1 ? 's' : ''}. <button className="link" onClick={() => a.go('review')}>Continue to review</button></p>}
            </div>

            <div className="field">
              <span className="field-label">Test resources <span className="optional">Optional</span>
                <button type="button" className="info" aria-label="About test resources" aria-expanded={infoOpen} onClick={() => setInfoOpen((o) => !o)}>i</button>
              </span>
              {infoOpen && <p className="popover" role="note">Help give more context by providing relevant references.</p>}
              <TestResources storyId={checked?.storyId ?? null} locked={!!running} selected={selected} setSelected={setSelected} />
              <label className="check lib-check"><input type="checkbox" checked={useLib && !!libCount} onChange={(e) => setUseLib(e.target.checked)} disabled={!libCount || running} />
                Also use approved product references <span className="muted small">{libCount ? `(${libCount})` : '(none approved yet)'}</span> <button type="button" className="link" onClick={() => a.go('resources')}>Manage</button></label>
            </div>

            {answerRuns.length > 0 && (
              <div className="field" data-testid="answers-from">
                <label className="field-label" htmlFor="answers-from">Review answers <span className="optional">Optional</span></label>
                <select id="answers-from" value={answersFrom} disabled={running} onChange={(e) => setAnswersFrom(e.target.value)}>
                  <option value="">Don't use earlier answers</option>
                  {answerRuns.map((r) => <option key={r.runId} value={r.runId}>Run {r.runId} · {r.testCases} case{r.testCases === 1 ? '' : 's'}</option>)}
                </select>
                {answersFrom && (
                  <p className="hint" data-testid="answers-from-hint">
                    {answersInfo === null ? 'Checking…'
                      : answersInfo.items < 0 ? 'The answers of this run cannot be read.'
                        : answersInfo.items === 0 ? 'This run has no answered clarifications yet.'
                          : `${answersInfo.items} answered clarification${answersInfo.items === 1 ? '' : 's'} (${answersInfo.gapIds.join(', ')}) will guide analysis, test design and review. They are frozen when the run starts.`}
                  </p>
                )}
              </div>
            )}
          </div>
          <div className="form-foot">
            <span className="muted small">{running ? 'Inputs are locked while the pipeline runs.' : ''}</span>
            <span className="toolbar">
              {running ? <button className="secondary" onClick={a.cancelJob}>Cancel run</button>
                : <button className="primary" disabled={!canGenerate} onClick={() => void start()}>Generate test plan</button>}
            </span>
          </div>
        </section>
        <Pipeline job={job} selectedRefs={selected.length} libraryOn={useLib && libCount > 0} run={stopped} fetched={!!pv && pv.stages.find((x) => x.stage === 'fetch')?.status === 'completed'} />
      </div>

      {a.jobError && <Notice kind="bad">{a.jobError}</Notice>}
      {stopped && (
        <section className="card result-card" data-testid="stopped-run" aria-label="Stopped run">
          {stopped.status === 'needs_input' ? (
            <>
              <h2 className="small-h">A few things are unclear</h2>
              <p className="muted">Answer these so the test cases can be written correctly. Your answers are used for this run only. The story is not read from Azure DevOps again.</p>
              <ol className="questions">
                {stopped.questions.map((q) => (
                  <li key={q.questionId} data-testid={`question-${q.questionId}`}>
                    <label className="field-label" htmlFor={`ans-${q.questionId}`}>{q.question}</label>
                    <p className="hint">{q.why}</p>
                    {q.possiblyAnsweredBy.length > 0 && <p className="hint">Your references may help: {q.possiblyAnsweredBy.map((m) => m.title).join('; ')}</p>}
                    <textarea id={`ans-${q.questionId}`} rows={2} maxLength={1000} value={answers[q.questionId] ?? ''} onChange={(e) => setAnswers((x) => ({ ...x, [q.questionId]: e.target.value }))} placeholder="Your answer (say so if you do not know)" />
                  </li>
                ))}
              </ol>
              <div><button className="primary" disabled={jobBusy || stopped.questions.some((q) => !(answers[q.questionId] ?? '').trim())}
                onClick={() => void a.retryRun(stopped.runId, stopped.questions.map((q) => ({ questionId: q.questionId, answer: (answers[q.questionId] ?? '').trim() })))}>Continue with these answers</button></div>
            </>
          ) : (
            <>
              <h2 className="small-h">This run did not finish</h2>
              <p className="muted">Everything that finished is kept. Retrying continues from {stopped.failure ? STAGE_PLAIN[stopped.failure.stage] : 'where it stopped'}{stopped.stages.find((x) => x.stage === 'fetch')?.status === 'completed' ? ' and does not read the story again' : ''}. These test cases are not available in Review until the run completes.</p>
              {stopped.clarificationsFrom && <p className="muted small">Uses the Review answers of run {stopped.clarificationsFrom}.</p>}
              <div><button className="primary" disabled={jobBusy || !stopped.canRetry} onClick={() => void a.retryRun(stopped.runId)}>Retry</button></div>
            </>
          )}
        </section>
      )}
      {job && done && (
        <section className="card result-card" data-testid="job-result">
          <p>{job.state === 'incomplete' ? 'The run finished with open issues. ' : ''}{job.kind === 'generate' && ov ? `${ov.counts.cases} test case${ov.counts.cases === 1 ? '' : 's'} drafted.` : 'Analysis recorded.'}</p>
          {ov?.readiness && <p className="muted">{ov.readiness.headline}</p>}
          {job.kind === 'generate' && <div><button className="primary" onClick={() => a.go('review')}>Review test cases →</button></div>}
        </section>
      )}

      {a.recent.length > 0 && (
        <section className="card" data-testid="recent">
          <h2 className="small-h">Recent work</h2>
          <table className="grid"><thead><tr><th>Story</th><th>Runs</th><th>Latest</th><th /></tr></thead><tbody>
            {a.recent.slice(0, 5).map((s) => (
              <tr key={s.storyId}><td>#{s.storyId}</td><td>{s.runs}</td><td>{s.latest ? `${s.latest.testCases} cases · ${s.latest.reviewStatus ?? s.latest.status ?? ''}` : '–'}</td>
                <td><button className="secondary small" onClick={() => void a.openRun(String(s.storyId), s.latest?.runId ?? '', 'review')}>Open</button></td></tr>
            ))}
          </tbody></table>
        </section>
      )}
      {/* With several projects and no story open yet the settings only say a project must be chosen, which the form already asks for. */}
      {settings?.adoError && !(settings.multiProject && !a.resolved) && <Notice kind="warn">{settings.adoError}</Notice>}
    </div>
  );
}
