import { useCallback, useEffect, useState } from 'react';
import { get, linkUrl, post, put, runUrl, type ExecuteWorkflowView, type GenerationView, type Job, type PlannerAttemptView, type RunView } from '../api';
import { Badge, errorText, Notice } from '../components';
import { useApp } from '../state';

const DECISION_KIND = { approved: 'ok', rejected: 'neutral', pending: 'warn' } as const;
const DATA_LABEL = { supplied: 'Supplied', missing: 'Not supplied', unreadable: 'Cannot be read' } as const;
const DATA_KIND = { supplied: 'ok', missing: 'warn', unreadable: 'bad' } as const;
const ATTEMPT_KIND = { running: 'info', succeeded: 'ok', failed: 'bad', cancelled: 'neutral', interrupted: 'warn' } as const;

/** A duration as '45 s' under a minute, otherwise '11 min 48 s'. */
const seconds = (ms: number | null | undefined): string => {
  if (ms === null || ms === undefined) return '';
  const t = Math.max(0, Math.round(ms / 1000));
  return t < 60 ? `${t} s` : `${Math.floor(t / 60)} min ${t % 60} s`;
};
const short = (tool: string): string => tool.replace(/^mcp__.*?__/, '');
const PW_KINDS = ['playwright-plan', 'playwright-generate', 'playwright-run'];
const active = (j: Job | null): j is Job => !!j && PW_KINDS.includes(j.kind) && (j.state === 'queued' || j.state === 'running');

/**
 * What the backend job reports, nothing more: the step it has reached (the "n/6" it wrote itself), the Claude session's real tool-call
 * lines, its elapsed time and its state. There is no percentage that is not a count of real steps.
 */
function progressOf(job: Job) {
  const logs = job.logs ?? [];
  let step = 0; let stepName = ''; let total = job.kind === 'playwright-run' ? 7 : job.kind === 'playwright-generate' ? 5 : 6;
  for (const l of logs) { const m = /^Stage: Playwright (?:plan|generate|run) (\d)\/(\d): (.+)$/.exec(l.message); if (m) { step = Number(m[1]); total = Number(m[2]); stepName = m[3]; } }
  const tools = logs.map((l) => /^tool call: (.+)$/.exec(l.message)?.[1]).filter((x): x is string => !!x);
  const counts = new Map<string, number>();
  for (const t of tools) counts.set(short(t), (counts.get(short(t)) ?? 0) + 1);
  const waiting = logs.some((l) => l.message.startsWith('ACTION REQUIRED:')) && /waiting for you to sign in/.test(stepName);
  return { step, total, stepName, toolCalls: tools.length, last: tools.length ? short(tools[tools.length - 1]) : null, counts: [...counts].sort((a, b) => b[1] - a[1]), waiting, session: job.session?.label ?? null };
}

function JobProgress({ job, cancel }: { job: Job; cancel: () => void }) {
  const p = progressOf(job);
  const running = job.state === 'queued' || job.state === 'running';
  return (
    <div className="stack" data-testid="pw-progress">
      <div className="toolbar">
        <Badge kind={job.state === 'completed' ? 'ok' : job.state === 'failed' ? 'bad' : job.state === 'cancelled' ? 'neutral' : 'info'}>{job.state}</Badge>
        <span data-testid="pw-step">{p.step > 0 ? `Step ${p.step} of ${p.total}: ${p.stepName}` : job.stage}</span>
        <span className="muted small" data-testid="pw-elapsed">{seconds(job.elapsedMs)} elapsed</span>
        {running && <button className="secondary small" onClick={cancel}>Cancel</button>}
      </div>
      <progress aria-label="Steps reached" value={job.state === 'completed' ? p.total : Math.max(0, p.step - (running ? 1 : 0))} max={p.total} />
      <p className="muted small">The bar counts the backend steps that have finished. The agent's own exploration has no percentage, so it is shown as activity below.</p>
      {p.waiting && running && job.kind !== 'playwright-generate' && <Notice kind="warn">Waiting for you: complete the sign-in in the Edge window. Gatekeeper never types your password or handles MFA. If you close this page, the attempt keeps waiting; reopen Execute to follow it.</Notice>}
      <p data-testid="pw-activity" className="small">{job.kind === 'playwright-generate' ? 'Generator session' : job.kind === 'playwright-run' ? 'Playwright run' : 'Browser session'}: <strong>{p.toolCalls}</strong> tool call{p.toolCalls === 1 ? '' : 's'}{p.last ? <>, last: <span className="mono">{p.last}</span></> : ''}{p.counts.length > 0 && <span className="muted"> ({p.counts.map(([t, n]) => `${t} ×${n}`).join(', ')})</span>}</p>
      {job.state === 'failed' && job.error && <Notice kind="bad">{job.error}</Notice>}
      {job.state === 'cancelled' && <Notice>Cancelled. Nothing was saved.</Notice>}
    </div>
  );
}

function Attempt({ a }: { a: PlannerAttemptView }) {
  return (
    <li data-testid="pw-attempt"><span className="mono">{a.attemptId}</span> <Badge kind={ATTEMPT_KIND[a.status]}>{a.status}</Badge> <span className="muted small">{a.environment} · {new Date(a.startedAt).toLocaleString()}{a.durationMs !== null ? ` · ${seconds(a.durationMs)}` : ''}</span>
      {a.session && <div className="small">{a.session.toolCalls} tool call{a.session.toolCalls === 1 ? '' : 's'}{a.session.toolErrors ? `, ${a.session.toolErrors} errors` : ''}{a.session.guardDenials ? `, ${a.session.guardDenials} refused by the guard` : ''}{a.session.costUsd !== null ? ` · $${a.session.costUsd.toFixed(2)}` : ''}</div>}
      {a.signIn && <div className="small muted">Sign-in: {a.signIn.required ? `needed${a.signIn.manualStep ? ' (completed by a person in an earlier version)' : ' (completed automatically)'}` : 'already signed in'}</div>}
      {a.planRevision !== null && <div className="small">Saved as plan revision {a.planRevision}.</div>}
      {a.failure && <div className="small">Failed{a.failure.step ? ` at step ${a.failure.step}` : ''} ({a.failure.kind}): {a.failure.message}</div>}
      {a.issues.length > 0 && <ul className="tight small">{a.issues.map((i, n) => <li key={n}>{i}</li>)}</ul>}
    </li>
  );
}

const RUN_KIND = { running: 'info', completed: 'ok', failed: 'bad', cancelled: 'neutral', interrupted: 'warn' } as const;
const TEST_KIND = { passed: 'ok', failed: 'bad', timedOut: 'bad', skipped: 'neutral', interrupted: 'warn', blocked: 'warn', notRun: 'warn' } as const;
const OUTCOME_KIND = { Passed: 'ok', Failed: 'bad', Blocked: 'warn', NoGeneratedTest: 'warn' } as const;
const OUTCOME_LABEL = { Passed: 'Passed', Failed: 'Failed', Blocked: 'Blocked', NoGeneratedTest: 'No generated test' } as const;
const DATA_STATE = { supplied: 'supplied', missing: 'not supplied', unreadable: 'cannot be read', ambiguous: 'ambiguous name', 'not-for-the-cases': 'not saved for these cases' } as const;

/** One execution run: who started it, the data by name and state, and the verified results per case and per test, with the evidence screenshots. */
function ExecutionRun({ r, base, open }: { r: RunView; base: string; open: boolean }) {
  const rec = r.record;
  return (
    <li data-testid="pw-run">
      <span className="mono">{r.executionRunId}</span> <Badge kind={RUN_KIND[rec.status]}>{rec.status}</Badge>{' '}
      <span className="muted small">generation {rec.generationId} · {rec.environment} · started by {rec.startedBy} (typed name: {rec.acknowledgedName}) · {new Date(rec.startedAt).toLocaleString()}{rec.durationMs !== null ? ` · ${seconds(rec.durationMs)}` : ''}</span>
      {rec.failure && <div className="small">Stopped ({rec.failure.kind}){rec.failure.step ? ` at step ${rec.failure.step}` : ''}: {rec.failure.message}</div>}
      {r.problem && <Notice kind="warn">{r.problem} It is not used and not repaired.</Notice>}
      {rec.data.length > 0 && <p className="small" data-testid="pw-run-data">Test data: {rec.data.map((d) => `${d.name} (${DATA_STATE[d.state]})`).join(', ')}</p>}
      {r.results && (
        <details data-testid="pw-run-results"><summary><strong>Results</strong> <span className="muted small">{r.results.totals.passed} passed · {r.results.totals.failed} failed · {r.results.totals.blocked} blocked · {r.results.totals.other} other, of {r.results.totals.tests} tests</span></summary>
          <table className="grid"><thead><tr><th>Case</th><th>Title</th><th>Outcome</th><th>Tests</th></tr></thead><tbody>
            {r.results.cases.map((c) => (
              <tr key={c.localCaseId} data-testid="pw-run-case"><td className="mono">{c.localCaseId}</td><td>{c.title}</td>
                <td><Badge kind={OUTCOME_KIND[c.outcome]}>{OUTCOME_LABEL[c.outcome]}</Badge></td><td className="small mono">{c.testIds.join(', ') || '-'}</td></tr>
            ))}
          </tbody></table>
          <ul className="tight">
            {r.results.tests.map((t) => (
              <li key={t.testId} data-testid="pw-run-test"><span className="mono">{t.testId}</span> <Badge kind={TEST_KIND[t.status]}>{t.status}</Badge> {t.name} <span className="muted small mono">{t.file}{t.durationMs !== null ? ` · ${seconds(t.durationMs)}` : ''}</span>
                {t.error && <div className="small">{t.error}</div>}
                {t.blockedHosts.length > 0 && <div className="small">Requests to hosts outside the environment were stopped: {t.blockedHosts.join(', ')}</div>}
                {t.evidence.length > 0 && <div className="row">{t.evidence.map((e) => <a key={e.file} href={linkUrl(`${base}/runs/${r.executionRunId}/evidence/${e.file}`)} target="_blank" rel="noreferrer"><img alt={`${t.testId} ${e.file.includes('failure') ? 'failure' : 'final'} screenshot`} src={linkUrl(`${base}/runs/${r.executionRunId}/evidence/${e.file}`)} style={{ maxWidth: 160, maxHeight: 100, border: '1px solid #ccc' }} /></a>)}</div>}
              </li>
            ))}
          </ul>
        </details>
      )}
    </li>
  );
}

const genPath = (id: string, p: string): string => `execute/generated/${id}/${p}`;

/**
 * One generation: its files and the validated mapping from approved test cases to generated tests (as recorded in manifest.json; one case can
 * have several tests and one test can cover several cases). Cases without a test and tests without a case are listed apart, never as covered.
 */
function Generation({ g, open }: { g: GenerationView; open: boolean }) {
  if (!g.valid || !g.mapping) {
    return <li data-testid="pw-generation"><span className="mono">{g.generationId}</span> <Badge kind="bad">invalid</Badge> <span className="small">{g.problem ?? 'This generation cannot be verified.'} It is not used and not repaired.</span></li>;
  }
  const m = g.mapping;
  const test = (id: string) => g.tests.find((t) => t.testId === id);
  const rows = [
    ...m.mapped.map((c) => ({ localCaseId: c.localCaseId, title: c.title, tests: c.testIds.map(test).filter((t): t is NonNullable<typeof t> => !!t) })),
    ...m.unmappedCases.map((c) => ({ localCaseId: c.localCaseId, title: c.title, tests: [] })),
  ].sort((x, y) => x.localCaseId.localeCompare(y.localCaseId));
  const unmappedTests = m.unmappedTests.map(test).filter((t): t is NonNullable<typeof t> => !!t);
  return (
    <li data-testid="pw-generation">
      <span className="mono">{g.generationId}</span> <Badge kind="ok">stored</Badge> <span className="muted small">plan revision {g.plan?.revision} · {g.environment} · {g.createdAt ? new Date(g.createdAt).toLocaleString() : ''} · {g.tests.length} test{g.tests.length === 1 ? '' : 's'} in {g.files.length} file{g.files.length === 1 ? '' : 's'} · not executed</span>
      <ul className="tight small" data-testid="pw-generation-files">{g.files.map((f) => <li key={f.path} className="mono">{genPath(g.generationId, f.path)}</li>)}</ul>
      {g.notes.length > 0 && <ul className="tight small">{g.notes.map((n, i) => <li key={i}>{n}</li>)}</ul>}
      <details data-testid="pw-mapping"><summary><strong>Test Case ↔ Playwright Test Mapping</strong> <span className="muted small">{m.mapped.length} of {rows.length} approved case{rows.length === 1 ? '' : 's'} mapped</span></summary>
        <table className="grid"><thead><tr><th>Case</th><th>Title</th><th>Playwright tests</th><th>Spec files</th></tr></thead><tbody>
          {rows.map((r) => (
            <tr key={r.localCaseId} data-testid="pw-map-row">
              <td className="mono">{r.localCaseId}</td><td>{r.title}</td>
              {r.tests.length ? (<><td className="small"><ul className="tight">{r.tests.map((t) => <li key={t.testId}>{t.name}</li>)}</ul></td><td className="small mono"><ul className="tight">{[...new Set(r.tests.map((t) => t.file))].map((f) => <li key={f}>{genPath(g.generationId, f)}</li>)}</ul></td></>)
                : <td colSpan={2}><Badge kind="warn">No generated test</Badge> <span className="muted small">Not covered.</span></td>}
            </tr>
          ))}
        </tbody></table>
        <div data-testid="pw-unmapped-cases"><strong className="small">Approved cases with no generated test</strong>
          {m.unmappedCases.length === 0 ? <p className="muted small">None.</p> : <ul className="tight small">{m.unmappedCases.map((c) => <li key={c.localCaseId}><span className="mono">{c.localCaseId}</span> {c.title}</li>)}</ul>}
        </div>
        <div data-testid="pw-unmapped-tests"><strong className="small">Generated tests with no approved case</strong>
          {unmappedTests.length === 0 ? <p className="muted small">None.</p> : <ul className="tight small">{unmappedTests.map((t) => <li key={t.testId}>{t.name} <span className="muted mono">{genPath(g.generationId, t.file)}</span>{t.declared ? '' : ' (not declared by the generator)'}</li>)}</ul>}
        </div>
      </details>
    </li>
  );
}

/**
 * Playwright tests (Execute workflow): the story and run chosen in Review, its test cases with their review decision, and the required
 * test data as names, descriptions and supplied status (never values). Plan Execution starts one planner attempt: a guarded, read-only
 * exploration of the application that returns a draft plan. The draft can be edited (each save is a new revision) and approved or revoked by any signed-in Workspace user after typing their name. Generate Tests then writes Playwright specifications from the approved plan.
 */
export function ExecutePlaywright() {
  const a = useApp();
  const { resolved, runId } = a;
  const [view, setView] = useState<ExecuteWorkflowView | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [env, setEnv] = useState('');
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<'approve' | 'revoke' | null>(null);
  const [typedName, setTypedName] = useState('');
  const [runGen, setRunGen] = useState('');
  const [runConfirm, setRunConfirm] = useState(false);
  const [runName, setRunName] = useState('');
  const [runAck, setRunAck] = useState(false);
  const storyId = resolved?.storyId ?? null;
  const base = storyId !== null && runId ? `${runUrl(storyId, runId)}/execute` : null;
  const jobState = a.job && PW_KINDS.includes(a.job.kind) ? a.job.state : '';

  const load = useCallback(() => {
    if (!base) return () => undefined;
    let live = true;
    get<ExecuteWorkflowView>(base).then((v) => { if (live) { setView(v); setErr(null); } }).catch((e) => { if (live) setErr(errorText(e)); });
    return () => { live = false; };
  }, [base]);
  // A new run or story clears the view; a refresh after a job event keeps what is shown (no flicker, the progress panel stays).
  useEffect(() => { setView(null); setErr(null); setEnv(''); setEditing(null); setConfirming(null); setTypedName(''); setRunGen(''); setRunConfirm(false); setRunName(''); setRunAck(false); }, [base]);
  useEffect(() => load(), [load, a.tick, jobState]);
  useEffect(() => { const first = view?.environments[0]; if (!env && first) setEnv(first.key); }, [view, env]);

  // Reopening Execute while an attempt is waiting for sign-in (or running) follows it again: the job lives in the backend, not in this page.
  useEffect(() => {
    if (!base || storyId === null || a.job) return;
    get<Job[]>('/api/jobs').then((jobs) => { const j = jobs.find((x) => PW_KINDS.includes(x.kind) && x.storyId === storyId && x.runId === runId && (x.state === 'queued' || x.state === 'running')); if (j) a.follow(j); }).catch(() => undefined);
  }, [base, storyId, runId, a]);

  if (storyId === null || !runId || !base) return null;
  const approved = view?.cases.filter((c) => c.decision === 'approved').length ?? 0;
  const status = view?.state?.status ?? null;
  const running = active(a.job);
  const mine = a.job && PW_KINDS.includes(a.job.kind) && a.job.storyId === storyId && a.job.runId === runId ? a.job : null;
  const start = async () => {
    setBusy(true); setErr(null);
    try { a.follow(await post<Job>(`${base}/plan`, { environment: env })); } catch (e) { setErr(errorText(e)); } finally { setBusy(false); }
  };
  const startRun = async () => {
    setBusy(true); setErr(null);
    try { a.follow(await post<Job>(`${base}/run`, { generationId: runGen, typedName: runName, acknowledgeWrites: true })); setRunConfirm(false); setRunName(''); setRunAck(false); } catch (e) { setErr(errorText(e)); } finally { setBusy(false); }
  };
  const generate = async () => {
    setBusy(true); setErr(null);
    try { a.follow(await post<Job>(`${base}/generate`, {})); } catch (e) { setErr(errorText(e)); } finally { setBusy(false); }
  };
  // Stage E3. Each call states the state revision it was based on; the backend refuses a stale one. Identity comes from the Workspace session.
  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true); setErr(null);
    try { await fn(); setEditing(null); setConfirming(null); setTypedName(''); a.bump(); } catch (e) { setErr(errorText(e)); } finally { setBusy(false); }
  };
  const rev = view?.state?.revision ?? 0;
  const save = () => act(() => put(`${base}/plan`, { expectedRevision: rev, markdown: editing ?? '' }));
  const approve = () => act(() => post(`${base}/approve`, { expectedRevision: rev, planRevision: view?.plan?.revision ?? 0, typedName }));
  const revoke = () => act(() => post(`${base}/revoke`, { expectedRevision: rev, typedName }));
  return (
    <section className="panel stack" data-testid="playwright-tests">
      <h2>Playwright tests</h2>
      <p className="muted small">Plan Playwright tests from the cases you approved in Review. Planning explores the application read-only in Microsoft Edge and writes a draft plan for you to review.</p>
      {err && <Notice kind="bad">{err}</Notice>}
      {view?.problems.map((p, i) => <Notice key={i} kind="warn">{p}</Notice>)}
      {view && (
        <>
          <p data-testid="pw-status">Plan: <Badge kind={status === 'approved' ? 'ok' : status === 'failed' ? 'bad' : status === 'planning' ? 'info' : 'neutral'}>{status ?? 'not started'}</Badge></p>
          <details data-testid="pw-cases"><summary><strong>Test cases</strong> <span className="muted small">{approved} approved of {view.cases.length}</span></summary>
            {view.cases.length === 0 ? <p className="muted small">This run has no test cases.</p> : (
              <table className="grid"><thead><tr><th>Case</th><th>Title</th><th>Review decision</th></tr></thead><tbody>
                {view.cases.map((c) => <tr key={c.localCaseId}><td className="mono">{c.localCaseId}</td><td>{c.title}</td><td><Badge kind={DECISION_KIND[c.decision]}>{c.decision === 'rejected' ? 'Rejected' : c.decision === 'approved' ? 'Approved' : 'Pending'}</Badge></td></tr>)}
              </tbody></table>
            )}
          </details>
          <details data-testid="pw-data"><summary><strong>Test data</strong> <span className="muted small">{view.testData.filter((d) => d.status === 'supplied').length} of {view.testData.length} supplied</span></summary>
            <p className="muted small">Only the name, the description and whether a value was supplied are used. Values are never shown here and never sent to the planner.</p>
            {view.testData.length === 0 ? <p className="muted small">The cases name no required test data.</p> : (
              <table className="grid"><thead><tr><th>Name</th><th>Description</th><th>Cases</th><th>Status</th></tr></thead><tbody>
                {view.testData.map((d) => <tr key={d.dataId}><td>{d.name} <span className="muted small mono">{d.dataId}</span></td><td className="small">{d.descriptions.join('; ')}</td><td className="small mono">{d.caseIds.join(', ')}</td><td><Badge kind={DATA_KIND[d.status]}>{DATA_LABEL[d.status]}</Badge></td></tr>)}
              </tbody></table>
            )}
          </details>
          <div className="row">
            <label>Environment<select aria-label="Playwright environment" value={env} onChange={(e) => setEnv(e.target.value)} disabled={!!running}>{view.environments.map((e) => <option key={e.key} value={e.key}>{e.label}</option>)}</select></label>
            <button disabled={busy || !!running || approved === 0 || !env} onClick={() => void start()} title={approved === 0 ? 'Approve at least one case in Review first' : undefined}>Plan Execution</button>
          </div>
          {approved === 0 && <p className="muted small">Approve at least one test case in Review to plan.</p>}
          {mine && <JobProgress job={mine} cancel={a.cancelJob} />}
          {view.plan && (
            <details data-testid="pw-plan"><summary><strong>{status === 'approved' ? 'Approved plan' : 'Draft plan'}</strong> <span className="muted small">revision {view.plan.revision} · {status === 'approved' ? 'approved' : 'not approved'}</span></summary>
              {status === 'approved' && view.state?.approved ? (
                <p className="small" data-testid="pw-approval">Approved by <strong>{view.state.approved.approvedBy}</strong> (typed name: {view.state.approved.acknowledgedName}) on {new Date(view.state.approved.approvedAt).toLocaleString()} · revision {view.state.approved.planRevision} · SHA-256 <span className="mono">{view.state.approved.planSha256.slice(0, 12)}…</span>. Saved as <span className="mono">plan.md</span>.</p>
              ) : <p className="muted small">Saved as an immutable revision. Editing saves a new revision. Approving writes <span className="mono">plan.md</span>.</p>}
              {editing === null ? <pre className="small" style={{ whiteSpace: 'pre-wrap' }} data-testid="pw-plan-text">{view.plan.markdown}</pre> : (
                <textarea aria-label="Plan text" data-testid="pw-plan-editor" rows={24} style={{ width: '100%' }} value={editing} onChange={(e) => setEditing(e.target.value)} />
              )}
              {status === 'approved' && editing !== null && <Notice kind="warn">Saving an edit creates a new revision and ends the approval. <span className="mono">plan.md</span> is removed until the plan is approved again.</Notice>}
              {!running && (status === 'draft' || status === 'approved') && (
                <div className="row">
                  {editing === null
                    ? <button className="secondary" disabled={busy} onClick={() => { setEditing(view.plan?.markdown ?? ''); setConfirming(null); }}>Edit plan</button>
                    : <><button disabled={busy || !editing.trim()} onClick={() => void save()}>Save as new revision</button><button className="secondary" disabled={busy} onClick={() => setEditing(null)}>Discard edit</button></>}
                  {editing === null && status === 'draft' && <button disabled={busy} onClick={() => { setConfirming('approve'); setTypedName(''); }}>Approve plan</button>}
                  {editing === null && status === 'approved' && <button className="secondary" disabled={busy} onClick={() => { setConfirming('revoke'); setTypedName(''); }}>Revoke approval</button>}
                </div>
              )}
              {confirming && editing === null && (
                <div className="stack" data-testid="pw-confirm" role="group" aria-label={confirming === 'approve' ? 'Confirm approval' : 'Confirm revocation'}>
                  <Notice kind="warn">{confirming === 'approve' ? `You are approving plan revision ${view.plan.revision}. This writes plan.md. Type your name to confirm.` : 'You are revoking the approval. plan.md is removed and the plan returns to draft. Type your name to confirm.'}</Notice>
                  <label>Your name<input aria-label="Your name" value={typedName} maxLength={200} onChange={(e) => setTypedName(e.target.value)} /></label>
                  <p className="muted small">Your typed name is an acknowledgement. You are identified by your signed-in Workspace session, and both are recorded with the time and the plan revision and hash.</p>
                  <div className="row">
                    <button disabled={busy || !typedName.trim()} onClick={() => void (confirming === 'approve' ? approve() : revoke())}>{confirming === 'approve' ? 'Confirm approval' : 'Confirm revocation'}</button>
                    <button className="secondary" disabled={busy} onClick={() => setConfirming(null)}>Cancel</button>
                  </div>
                </div>
              )}
            </details>
          )}
          {(status === 'approved' || view.generations.length > 0) && (
            <div className="stack" data-testid="pw-generate">
              <div className="row">
                <button disabled={busy || !!running || status !== 'approved' || editing !== null} onClick={() => void generate()} title={status !== 'approved' ? 'Approve the plan first' : undefined}>Generate Tests</button>
                <span className="muted small">{status === 'approved' ? 'Writes Playwright specifications from the approved plan. They are stored under the run folder; nothing is run or copied into the repository.' : 'Approve the plan to generate tests.'}</span>
              </div>
              {view.generations.length > 0 && (
                <details data-testid="pw-generations"><summary><strong>Generated tests</strong> <span className="muted small">{view.generations.length} generation{view.generations.length === 1 ? '' : 's'}; earlier ones are kept</span></summary>
                  <ul className="tight">{view.generations.map((g, i) => <Generation key={g.generationId} g={g} open={i === 0} />)}</ul>
                </details>
              )}
            </div>
          )}
          {view.generations.some((g) => g.valid) && (() => {
            const valid = view.generations.filter((g) => g.valid);
            const chosen = valid.find((g) => g.generationId === runGen) ?? valid[0];
            const names = [...new Set(chosen.tests.flatMap((t) => t.dataNames))];
            const dataOf = (n: string) => view.testData.find((d) => d.name === n)?.status ?? 'missing';
            return (
              <div className="stack" data-testid="pw-run-panel">
                <h3>Run tests</h3>
                <p className="muted small">Runs a stored generation with Playwright in Microsoft Edge against {chosen.environment}. Separate from generation: the specs run exactly as stored, with no retries and no changes. Results are stored under this run.</p>
                <div className="row">
                  <label>Generation<select aria-label="Generation to run" value={chosen.generationId} onChange={(e) => { setRunGen(e.target.value); setRunConfirm(false); }} disabled={!!running}>{valid.map((g) => <option key={g.generationId} value={g.generationId}>{g.generationId} (plan revision {g.plan?.revision}, {g.tests.length} tests)</option>)}</select></label>
                  <button disabled={busy || !!running || status !== 'approved' || chosen.plan?.revision !== view.state?.approved?.planRevision} onClick={() => { setRunGen(chosen.generationId); setRunConfirm(true); }} title={status !== 'approved' ? 'The plan must be approved' : undefined}>Run Tests</button>
                </div>
                {status === 'approved' && chosen.plan?.revision !== view.state?.approved?.planRevision && <p className="muted small">This generation was made from another plan revision than the approved one. Generate again.</p>}
                {names.length > 0 && <p className="small" data-testid="pw-run-needs">Test data these tests read (names only): {names.map((n) => `${n} (${DATA_LABEL[dataOf(n)].toLowerCase()})`).join(', ')}. A test whose data is not supplied is Blocked and not run.</p>}
                {runConfirm && (
                  <div className="stack" data-testid="pw-run-confirm" role="group" aria-label="Confirm the run">
                    <Notice kind="warn">These tests run in {chosen.environment} and may create or change synthetic data there. Edge opens on the environment's saved profile; if a sign-in is needed you complete it in the Edge window. Nothing is written to Azure DevOps.</Notice>
                    <label><input type="checkbox" checked={runAck} onChange={(e) => setRunAck(e.target.checked)} /> I understand the tests may create or change synthetic data in {chosen.environment}.</label>
                    <label>Your name<input aria-label="Your name for the run" value={runName} maxLength={200} onChange={(e) => setRunName(e.target.value)} /></label>
                    <p className="muted small">Your typed name is an acknowledgement. You are identified by your signed-in Workspace session.</p>
                    <div className="row"><button disabled={busy || !runAck || !runName.trim()} onClick={() => void startRun()}>Confirm and run</button><button className="secondary" disabled={busy} onClick={() => setRunConfirm(false)}>Cancel</button></div>
                  </div>
                )}
              </div>
            );
          })()}
          {view.runs.length > 0 && (
            <details data-testid="pw-runs"><summary><strong>Test runs</strong> <span className="muted small">{view.runs.length}</span></summary>
              <ul className="tight">{view.runs.map((r, i) => <ExecutionRun key={r.executionRunId} r={r} base={base} open={i === 0} />)}</ul>
            </details>
          )}
          {view.attempts.length > 0 && (
            <details data-testid="pw-attempts"><summary><strong>Planner attempts</strong> <span className="muted small">{view.attempts.length}</span></summary>
              <ul className="tight">{view.attempts.map((x) => <Attempt key={x.attemptId} a={x} />)}</ul>
            </details>
          )}
        </>
      )}
    </section>
  );
}
