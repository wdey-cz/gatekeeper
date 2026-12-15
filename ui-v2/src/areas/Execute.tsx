import { useCallback, useEffect, useState } from 'react';
import { get, getPlaywrightHeal, getPlaywrightPlan, post, put, runUrl, savePlaywrightPlanText, startPlaywrightExecute, startPlaywrightHeal, startPlaywrightPlan, type ExecutionStoryList, type HealStatusView, type ExecutionStoryView, type Job, type PlaywrightPlanView } from '../api';
import { Badge, errorText, Notice } from '../components';
import { useApp } from '../state';
import { StoryFeatures } from './StoryFeatures';
import { StoryPicker, useStoryList, useStoryPick, when } from './StoryPicker';

/** 708000 ms as '11 min 48 s'; under a minute as '45 s'. */
const minutes = (ms: number): string => { const t = Math.max(0, Math.round(ms / 1000)); return t < 60 ? `${t} s` : `${Math.floor(t / 60)} min ${t % 60} s`; };
/** How many of the newest progress messages are shown; older ones are dropped from the page. */
const LATEST_MESSAGES = 2;
/**
 * Display only: the words every row starts with are said once instead of on every row. Needs at least two rows and three shared words; otherwise
 * nothing is shortened. The stored text is never changed.
 */
export function sharedStart(texts: string[]): string {
  if (texts.length < 2) return '';
  const words = texts.map((t) => t.split(/\s+/));
  let n = 0;
  while (words.every((w) => w.length > n + 1 && w[n] === words[0][n])) n++;
  return n >= 3 ? words[0].slice(0, n).join(' ') : '';
}
const capital = (t: string): string => (t ? t[0].toUpperCase() + t.slice(1) : t);
const stripWords = (text: string, start: string): string => (start && text.startsWith(start + ' ') ? text.slice(start.length + 1) : text);
/** The connecting words after a shared description start ("whose", "with", "in which") are dropped from the row. */
const trimConnector = (t: string): string => t.replace(/^(?:whose|with|in which|that|having)\s+/i, '');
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
  const shown = view.test_data_required.filter((d) => d.status !== 'withheld');
  const nameStart = sharedStart(shown.map((d) => d.name));
  const descStart = sharedStart(shown.map((d) => d.description));
  const chapters = chaptersOf(story.instructions, view.test_cases_covered);
  // The whole story and every chapter start collapsed.
  const [storyOpen, setStoryOpen] = useState(false);
  const [openChapters, setOpenChapters] = useState<Set<number>>(new Set());
  useEffect(() => { setStoryOpen(false); setOpenChapters(new Set()); }, [view.executionId]);
  const toggleChapter = (n: number, open: boolean) => setOpenChapters((prev) => { if (prev.has(n) === open) return prev; const next = new Set(prev); if (open) next.add(n); else next.delete(n); return next; });
  return (
    <section className="panel stack story-card" data-testid="story-view">
      <div className="story-meta small muted">
        {view.status === 'complete' ? <Badge kind="ok">Saved</Badge> : <Badge kind="warn">Not saved yet</Badge>}
        <span>Environment <span className="mono chip-text">{story.environment}</span></span>
        <span>· created in {minutes(view.time_taken)}</span>
      </div>
      <h2>{story.title}</h2>
      <p className="story-summary-text">{story.summary}</p>
      <div className="tiles" data-testid="story-summary">
        <div className="tile" data-testid="story-tile-cases"><strong>{view.test_cases_covered.length}</strong><span>Approved test case{view.test_cases_covered.length === 1 ? '' : 's'}</span></div>
        <div className="tile" data-testid="story-tile-chapters"><strong>{chapters.length}</strong><span>Chapter{chapters.length === 1 ? '' : 's'}</span></div>
        <div className="tile" data-testid="story-tile-instructions"><strong>{story.instructions.length}</strong><span>Browser instruction{story.instructions.length === 1 ? '' : 's'}</span></div>
        <div className="tile" data-testid="story-tile-features"><strong>{(view.features ?? []).length}</strong><span>Feature{(view.features ?? []).length === 1 ? '' : 's'} · {(view.features ?? []).reduce((n, f) => n + f.scenarios.length, 0)} scenario{(view.features ?? []).reduce((n, f) => n + f.scenarios.length, 0) === 1 ? '' : 's'}</span></div>
      </div>
      <div className="story-covers" data-testid="story-covered"><span className="muted small caps">Covers</span><div className="chips">{view.test_cases_covered.map((c) => <span key={c.test_case_id} className="chip mono" title={c.title}>{c.test_case_id}</span>)}</div></div>
      {(view.knowledge?.stale || view.clarifications?.status.stale)
        ? <div data-testid="story-clarifications-stale"><Notice kind="warn">{view.knowledge?.stale ? view.knowledge.reason : view.clarifications?.status.reason}</Notice></div>
        : view.clarifications && view.clarifications.status.items > 0
          && <p className="muted small" data-testid="story-clarifications">Made with {view.clarifications.status.items} Review answer{view.clarifications.status.items === 1 ? '' : 's'}: <span className="mono">{view.clarifications.status.gapIds.join(', ')}</span></p>}

      <div className="stack" data-testid="story-instructions">
        <div className="story-tools">
          <button type="button" className="link small" data-testid="story-expand-all" onClick={() => { setStoryOpen(true); setOpenChapters(new Set(chapters.map((c) => c.index))); }}>Expand all</button>
          <button type="button" className="link small" data-testid="story-collapse-all" onClick={() => { setOpenChapters(new Set()); setStoryOpen(false); }}>Collapse all</button>
        </div>
        <details className="story-details" open={storyOpen} onToggle={(e) => setStoryOpen(e.currentTarget.open)} data-testid="story-body">
          <summary><span className="story-chevron" aria-hidden="true">{storyOpen ? '⌄' : '›'}</span><strong>Execution story</strong><span className="muted small story-counts">{chapters.length} chapter{chapters.length === 1 ? '' : 's'} · {story.instructions.length} browser instruction{story.instructions.length === 1 ? '' : 's'}</span></summary>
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

      <StoryFeatures url={url} view={view} />

      {view.test_data_required.some((d) => d.status !== 'withheld') && (
        <div className="stack" data-testid="story-data">
          <div><h3 style={{ margin: 0 }}>Test data</h3>{descStart && <p className="muted small" style={{ margin: '.15rem 0 0' }}>Each value is: {descStart}.</p>}</div>
          {view.status === 'needs-data' && <Notice kind="warn">The execution story is not saved yet. Enter the missing test data below to save it. Nothing is invented for you.</Notice>}
          <div className="data-scroll">
            <table className="data-table"><thead><tr><th>Name</th><th>What is needed</th><th>Test cases</th><th>Value</th></tr></thead><tbody>
              {shown.map((d) => (
                <tr key={d.name} data-testid={`story-data-${slug(d.name)}`}>
                  <td><strong>{capital(stripWords(d.name, nameStart.split(' ').slice(0, -2).join(' ')))}</strong></td>
                  <td>{capital(trimConnector(stripWords(d.description, descStart)))}</td>
                  <td><div className="chips">{d.test_case_ids.map((id) => <span key={id} className="chip mono">{id}</span>)}</div></td>
                  <td>
                    {d.status === 'supplied' && <span className="mono">{d.value}</span>}
                    {d.status === 'missing' && <input aria-label={`Value for ${d.name}`} data-testid={`story-input-${slug(d.name)}`} value={values[d.name] ?? ''} maxLength={500} autoComplete="off" onChange={(e) => setValues({ ...values, [d.name]: e.target.value })} />}
                  </td>
                </tr>
              ))}
            </tbody></table>
          </div>
          {missing.length > 0 && <div><button disabled={busy || entered.length === 0} onClick={() => void save()} data-testid="save-story-data">{entered.length === missing.length ? 'Save test data and finish the execution story' : 'Save the entered test data'}</button></div>}
          {err && <Notice kind="bad">{err}</Notice>}
        </div>
      )}
      <div className="story-foot muted small">
        <span data-testid="story-saved">{view.status === 'complete' ? <>Saved as <span className="mono">execute/{view.executionId}/execution_plan.json</span></> : ''}</span>
        <span><Tokens t={view.tokens_used} /></span>
      </div>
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
/**
 * Save Plan and Execute. The backend reads the saved story, the approved cases and the test data itself; this sends nothing but the typed name of
 * Execute. Both buttons are controlled by backend responses: Execute is enabled only when the backend says it is ready. One Execute job prepares
 * the tests (valid ones are reused), runs them in Microsoft Edge and makes the report; the console shows the job's real progress lines.
 */
/** One console line: its [Role] tag, and a leading "TC-nnn outcome:" in bold. Display only; the text is the job's own. */
function ConsoleLine({ text }: { text: string }) {
  const tag = /^\[(\w+)\]\s*([\s\S]*)$/.exec(text);
  const body = tag ? tag[2] : text;
  const lead = /^(TC-\d{3} [A-Za-z]+:)\s*([\s\S]*)$/.exec(body);
  return (
    <div className="console-line">
      {tag && <><span className="console-tag">[{tag[1]}]</span>{' '}</>}
      <span>{lead ? <><strong>{lead[1]}</strong>{' '}{lead[2]}</> : body}</span>
    </div>
  );
}
function ConsoleBox({ title, lines, testId, label = 'Latest entries' }: { title: string; lines: string[]; testId: string; label?: string }) {
  return (
    <div className="stack" style={{ gap: '.5rem' }}>
      <div className="console-head"><h3>{title}</h3><span className="muted small">{label}</span></div>
      <div className="console-box" data-testid={testId} aria-live="polite">{lines.map((l, i) => <ConsoleLine key={i} text={l} />)}</div>
    </div>
  );
}

function PlanPanel({ base, executionId, job, execJob, follow, cancel, starting, setStarting }: { base: string; executionId: string; job: Job | null; execJob: Job | null; follow: (j: Job) => void; cancel: () => void; starting: boolean; setStarting: (b: boolean) => void }) {
  const a = useApp();
  const [pw, setPw] = useState<PlaywrightPlanView | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<false | 'execute' | 'heal'>(false);
  const [heal, setHeal] = useState<HealStatusView | null>(null);
  const [name, setName] = useState('');
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [savingEdit, setSavingEdit] = useState(false);
  // The person's own words on how to run the test. Sent with Save Plan, kept by the backend exactly as typed.
  const [words, setWords] = useState('');
  const [wordsTouched, setWordsTouched] = useState(false);
  const active = !!job && (job.state === 'queued' || job.state === 'running');
  const execActive = !!execJob && (execJob.state === 'queued' || execJob.state === 'running');
  const jobId = job?.jobId ?? '';
  // Shows the instructions the current plan was made with, until the person types.
  useEffect(() => { if (!wordsTouched) setWords(pw?.instructions ?? ''); }, [pw?.instructions, wordsTouched]);
  const execId = execJob?.jobId ?? '';
  const load = useCallback(async () => {
    try { setPw(await getPlaywrightPlan(base, executionId)); setErr(null); } catch (e) { setErr(errorText(e)); }
  }, [base, executionId]);
  useEffect(() => { setPw(null); setConfirming(false); setName(''); void load(); }, [load]);
  // A job started, moved on or ended: read the state the backend now records.
  useEffect(() => { void load(); }, [jobId, job?.state, load]);
  useEffect(() => { void load(); }, [execId, execJob?.state, load]);
  // Whether Heal and run again is offered: the backend decides (the Healer agent is on, tests failed in the last run, nothing is running).
  useEffect(() => { void getPlaywrightHeal(base, executionId).then(setHeal).catch(() => setHeal(null)); }, [base, executionId, execId, execJob?.state, jobId, job?.state]);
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
    try { follow(await startPlaywrightPlan(base, executionId, words)); } catch (e) { const m = errorText(e); void load().then(() => setErr(m)); } finally { setStarting(false); }
  };
  const confirmExecute = async () => {
    setErr(null); setStarting(true);
    try { follow(await (confirming === 'heal' ? startPlaywrightHeal : startPlaywrightExecute)(base, executionId, name.trim())); setConfirming(false); setName(''); } catch (e) { const m = errorText(e); void load().then(() => setErr(m)); } finally { setStarting(false); }
  };
  const saveEdit = async () => {
    if (!pw) return;
    setErr(null); setSavingEdit(true);
    try { await savePlaywrightPlanText(base, executionId, draft, pw.revision); setEditing(false); await load(); } catch (e) { setErr(errorText(e)); } finally { setSavingEdit(false); }
  };
  // The gateway's refusals (why a call was not allowed) belong to the planner's story, so they are shown with its own lines.
  const lines = (job?.logs ?? []).map((l) => l.message).filter((m) => m.startsWith('[Planner]') || m.startsWith('tool call:') || m.startsWith('Refused by the gateway'));
  const execLines = (execJob?.logs ?? []).map((l) => l.message).filter((m) => /^\[(Execute|Generator|Healer|Executor)\]/.test(m) || m.startsWith('tool call:'));
  const planning = active || pw?.status === 'planning';
  const executing = execActive || pw?.status === 'generating' || pw?.status === 'running';
  const planBadge = !pw ? null
    : planning ? <Badge kind="info">Planning{job ? ` · ${minutes(job.elapsedMs)}` : ''}</Badge>
    : /failed/.test(pw.status) ? <Badge kind="bad">Failed</Badge>
    : executing ? <Badge kind="info">Executing</Badge>
    : pw.planSaved ? <Badge kind="ok">{job?.state === 'completed' ? `Completed · ${minutes(job.elapsedMs)}` : 'Saved'}</Badge>
    : null;
  const rep = execJob?.result?.report as { state?: string; message?: string | null; basis?: string | null } | undefined;
  return (
    <section className="panel stack" data-testid="plan-panel">
      <div className="plan-head">
        <div className="stack" style={{ gap: '.4rem' }}>
          <div className="plan-title"><h2>Playwright plan</h2>{planBadge}</div>
          {pw && <p className="plan-status" data-testid="plan-status">{pw.planSaved && pw.planVerified && !/failed/.test(pw.status) && <span className="check" aria-hidden="true">✓</span>}<span>{PLAN_STATUS[pw.status] ?? pw.status}{pw.planSaved && pw.planVerified && !/failed/.test(pw.status) && ' It matches the execution story.'}</span></p>}
        </div>
        <div className="plan-buttons">
          <button className="secondary" disabled={!pw || !pw.canSavePlan || planning || executing || starting} onClick={() => void save()} data-testid="save-plan">Save Plan</button>
          {/* Enabled only from the backend's own readiness; the typed name below is the one confirmation. */}
          <button disabled={!pw?.executeReady || planning || executing || starting || !!confirming} onClick={() => setConfirming('execute')} data-testid="playwright-execute" title={pw?.executeNote ?? undefined}>Execute</button>
          {heal?.visible && <button className="secondary" disabled={!heal.available || !pw?.executeReady || planning || executing || starting || !!confirming} onClick={() => setConfirming('heal')} data-testid="playwright-heal" title={heal.available ? `The Healer agent repairs the ${heal.failed.length} failed test(s), then Execute runs again` : heal.reason ?? undefined}>Heal and Execute</button>}
          {execActive && <button onClick={cancel} data-testid="execute-cancel">Cancel</button>}
        </div>
      </div>
      {pw?.planCounts && (
        <div className="tiles tiles-3" data-testid="plan-counts">
          <div className="tile"><strong>{pw.planCounts.cases}</strong><span>Cases in story</span></div>
          <div className="tile tile-ok"><strong>{pw.planCounts.planned}</strong><span>Planned</span></div>
          <div className="tile"><strong>{pw.planCounts.skipped}</strong><span>Skipped or unresolved</span></div>
        </div>
      )}
      <div className="inner-card stack" data-testid="explicit-instructions-section">
        <div className="inner-head"><h3>Tell in your words how to run the test</h3><span className="muted small">Optional · stored exactly as typed</span></div>
        <p className="muted small" style={{ margin: 0 }}>Write the steps the way you would tell a colleague: go to this Visit ID, check this, do that. The Planner and Generator agents use it as guidance for what the AI cannot know. It is sent to Claude as written and cannot change what the guard allows.</p>
        <textarea aria-label="Explicit instructions" data-testid="explicit-instructions" rows={5} style={{ width: '100%' }} value={words} disabled={planning || executing}
          placeholder="Go to the queue, search visit ID 12345, open Supporting evidence by double-clicking one of them, click Adjust highlight and change the highlight."
          onChange={(e) => { setWords(e.target.value); setWordsTouched(true); }} />
        <span className="muted small">Saved with the plan when you click Save Plan.</span>
      </div>
      {pw && !pw.executeReady && pw.executeNote && !active && !execActive && <p className="muted small" data-testid="execute-note">{pw.executeNote}</p>}
      {heal?.visible && !heal.available && !active && !execActive && !confirming && <p className="muted small" data-testid="heal-note">Heal and Execute is not available: {heal.reason}</p>}
      {confirming && (
        <div className="stack" data-testid="execute-confirm-box">
          {confirming === 'heal' && <p className="small" data-testid="heal-confirm-text">Heal sends the {heal?.failed.length ?? 0} failed test(s) ({[...new Set((heal?.failed ?? []).map((f) => f.caseId))].join(', ')}) to the Healer agent, which may open the application read-only to find working locators and edits only the generated spec files. The repaired files are validated before they are stored; if they are refused the earlier tests are kept. Then Execute runs, as below.</p>}
          <p className="small">Execute prepares the Playwright tests (valid ones are reused), runs them in Microsoft Edge against the environment of this execution story, and makes the report. Data in that environment may be created, changed or deleted by the tests and is not restored. Type your name to confirm.</p>
          <label>Your name<input aria-label="Your name" data-testid="execute-name" value={name} maxLength={200} autoComplete="off" onChange={(e) => setName(e.target.value)} /></label>
          <div style={{ display: 'flex', gap: 12 }}>
            <button disabled={!name.trim() || starting} onClick={() => void confirmExecute()} data-testid="execute-confirm">{confirming === 'heal' ? 'Confirm: Heal and Execute' : 'Confirm and start'}</button>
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
      {job && <p className={`small ${job.state === 'queued' || job.state === 'running' ? 'running-red' : 'muted'}`} data-testid="plan-job">{job.state === 'queued' || job.state === 'running' ? job.stage : job.state} · {minutes(job.elapsedMs)} elapsed</p>}
      {lines.length > 0 && <ConsoleBox title="Planner console" lines={lines.slice(-200)} testId="plan-console" />}
      {pw?.planMarkdown && (
        <details className="story-details" data-testid="plan-view">
          <summary><span className="story-chevron" aria-hidden="true">›</span><strong>View plan.md</strong></summary>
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
          {execActive && <p className="small running-red" data-testid="execute-step">Step: <strong>{execJob.stage}</strong> · {minutes(execJob.elapsedMs)} elapsed</p>}
          {execJob.state === 'failed' && execJob.error && <Notice kind="bad"><span data-testid="execute-error">{execJob.error}</span></Notice>}
          {execJob.state === 'completed' && <div><button className="secondary" onClick={() => a.go('results')} data-testid="view-results">View results</button></div>}
          {rep?.state === 'failed' && <Notice kind="warn"><span data-testid="execute-report-warning">The tests ran, but the report could not be made: {rep.message}. The results are kept. Open Results and use Generate report to try again; no test is run again.</span></Notice>}
          {rep?.basis === 'earlier-run' && <Notice kind="warn"><span data-testid="execute-earlier">This run stored no new results. The results and report shown are from an earlier run.</span></Notice>}
          {execLines.length > 0 && <ConsoleBox title="Execute console" lines={execLines.slice(-300)} testId="execute-console" />}
        </div>
      )}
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
      <div className="panel exec-head">
        <div className="exec-head-top">
          <div><h1>Execute</h1><p className="muted">Create execution story of approved test cases</p></div>
          <button className="secondary" onClick={() => { setChoosing(true); loadStories(); }}>Choose another story</button>
        </div>
        <div className="exec-facts">
          <div><span className="muted small">Story</span><strong>#{resolved.storyId}</strong></div>
          <div data-testid="execute-run"><span className="muted small">{chosenRun ? `Run · completed ${when(chosenRun.finishedAt ?? chosenRun.createdAt)}` : 'Run'}</span><code>{runId}</code></div>
          <div><span className="muted small">Approved test cases</span><strong data-testid="approved-count">{approved === null ? '…' : approved}</strong></div>
        </div>
        <div className="exec-head-actions"><button disabled={creating || !approved} onClick={() => void create()} data-testid="create-story">Create Execution Story</button></div>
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
