import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { get, post, put, runUrl, type Amendment, type AuditEntry, type ConfirmDataResponse, type ExecCaseEvaluation, type ExecResultsResponse, type ExecutionsResponse, type ExecutionView, type PlanCaseEntry, type PlannedAction, type PublicationSummary } from '../api';
import { AttemptSummary, CaseResults, OutcomeCounts } from './ExecutionResults';
import { ExecutionResourceContext } from './TestResources';
import { JobPanel, useApp } from '../App';
import { Badge, Empty, ErrorBox, fmtCost, fmtTime, KV, List, Notice, Section, Spinner, Status, Text, useAction, useLoad } from '../components';

/**
 * Execute tab: execution planning and approval (Milestone 4B.1) and execution of approved cases
 * (Milestone 4B.2). Every rule (eligibility, feasibility, write classification, data scope, approval
 * validity, readiness, outcomes) is decided by the backend services and the engine; this tab displays the
 * result and sends explicit human decisions.
 */

const WRITE_TONE: Record<string, 'ok' | 'warn' | 'bad' | 'info' | 'neutral'> = { ReadOnly: 'ok', TransientOnly: 'info', PersistentWrite: 'warn', Destructive: 'bad', Unknown: 'bad' };
const RISK_TONE: Record<string, 'ok' | 'warn' | 'bad' | 'info' | 'neutral'> = { Low: 'ok', Medium: 'info', High: 'warn', Critical: 'bad' };
const KINDS = ['Navigation', 'Read', 'TransientInput', 'Create', 'Update', 'StateChange', 'Delete'] as const;
/** Sources a person may confirm as synthetic (the backend enforces the same rule and skips anything else). */
const CONFIRMABLE = ['to-be-provided', 'synthetic-unconfirmed', 'confirmed-synthetic', 'unknown'];

export function ExecuteTab() {
  const { storyId, runId, version, jobs, activeJob, startJob } = useApp();
  const base = storyId && runId ? `${runUrl(storyId, runId)}/executions` : null;
  const ctx = useLoad(base ? () => get<ExecutionsResponse>(base) : null, [base, version]);
  const [environment, setEnvironment] = useState('');
  const [selected, setSelected] = useState<Set<string> | null>(null);
  const [executionId, setExecutionId] = useState<string | null>(null);
  const busy = jobs.some((j) => j.storyId === storyId && (j.state === 'running' || j.state === 'queued'));

  const eligible = ctx.data?.context.eligible ?? [];
  const chosen = selected ?? new Set(eligible.map((c) => c.localCaseId));
  useEffect(() => {
    const first = ctx.data?.context.environments.find((e) => e.selectable)?.key;
    if (first && !ctx.data?.context.environments.some((e) => e.key === environment && e.selectable)) setEnvironment(first);
  }, [ctx.data?.context.environments, environment]);
  // Follow the newest plan unless the user picked one that still exists.
  useEffect(() => {
    const list = ctx.data?.executions ?? [];
    if (!list.length) { setExecutionId(null); return; }
    if (!executionId || !list.some((e) => e.executionId === executionId)) setExecutionId(list[0].executionId);
  }, [ctx.data]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { setSelected(null); setExecutionId(null); }, [storyId, runId]);

  if (!storyId || !runId) return <div className="stack" data-testid="execute"><Empty>Open a story and select a run to plan execution of its approved test cases.</Empty></div>;
  if (ctx.loading && !ctx.data) return <Spinner />;
  if (ctx.error) return <ErrorBox error={ctx.error} />;
  if (!ctx.data) return null;
  const { context, browser } = ctx.data;
  const newest = ctx.data.executions[0]?.executionId ?? null;

  const generate = () => void startJob(base!, { environment, caseIds: eligible.length === chosen.size ? undefined : [...chosen] });
  const toggle = (id: string) => { const next = new Set(chosen); if (next.has(id)) next.delete(id); else next.add(id); setSelected(next); };

  return (
    <div className="stack" data-testid="execute">
      <Notice tone="info">Plan, approve and execute approved test cases in {browser.label}. Execution runs only approved cases and approved actions through the project gateway. Nothing on this tab creates an Azure DevOps test run, publishes an outcome or creates a defect; an execution approval does not authorize result publication.</Notice>

      <Section title="Execution context" testId="exec-context">
        <KV rows={[
          ['Story / run', <span className="mono">{storyId} / {runId}</span>],
          ['Browser', <span data-testid="edge-indicator">
            <Badge tone={browser.installedVersion ? 'ok' : 'bad'}>{browser.label} ({browser.channel})</Badge>{' '}
            {browser.installedVersion ? <span className="small">version {browser.installedVersion}</span> : browser.channel === 'msedge' ? <span className="small">not installed: execution would be blocked (no fallback to another browser)</span> : <span className="small">installation status is not reported</span>}
            {browser.mandatory && <span className="muted small"> · required; no other browser is used</span>}
          </span>],
          ['Environment', <span><select value={environment} onChange={(e) => setEnvironment(e.target.value)} data-testid="exec-environment" aria-label="Execution environment">
            {context.environments.map((e) => <option key={e.key} value={e.key} disabled={!e.selectable}>{e.label}{!e.selectable ? ' (unsupported)' : e.liveValidated ? ' (live-validated)' : ' (not live-verified)'}</option>)}
          </select> <span className="muted small">{context.environments.find((e) => e.key === environment)?.note ?? ''}</span></span>],
          ['Environment settings', (() => {
            const es = browser.environments[environment];
            return es?.configured ? <span className="small" data-testid="exec-env-settings">{es.applications.map((a) => a.label).join(', ')}</span> : <span className="small" data-testid="exec-env-settings">{es?.error ?? 'not configured'}</span>;
          })()],
          ['Execution engine', <span className="muted small">{ctx.data.executionEngine}</span>],
        ]} />
      </Section>

      <PublicationProvenance key={`${storyId}:${runId}`} storyId={storyId} runId={runId} />

      <ExecutionResourceContext key={`res:${storyId}:${runId}`} storyId={storyId} runId={runId} planUrl={executionId ? `${base}/${executionId}` : null} />

      <Section title="Approved test cases" count={eligible.length} testId="exec-eligible">
        {!context.workspace ? <Empty>No review workspace for this run. Create it and approve cases in Review & Approval first.</Empty> : eligible.length === 0 ? <Empty>No approved test case revisions. Only approved revisions can be planned.</Empty> : (
          <table className="table compact">
            <thead><tr><th>Plan</th><th>Case</th><th>Title</th><th>Revision</th><th>State</th><th>Product</th><th>ADO test case</th><th>Test points</th><th>Suite</th></tr></thead>
            <tbody>{eligible.map((c) => (
              <tr key={c.localCaseId}>
                <td><input type="checkbox" checked={chosen.has(c.localCaseId)} onChange={() => toggle(c.localCaseId)} aria-label={`Plan ${c.localCaseId}`} data-testid={`exec-select-${c.localCaseId}`} /></td>
                <td className="mono">{c.localCaseId}</td><td>{c.title}</td><td>{c.revision}</td><td><Status value={c.state} /></td><td>{c.product ?? '—'}</td>
                <td>{c.ado.testCaseIds.join(', ') || '—'}</td><td>{c.ado.testPointIds.join(', ') || '—'}</td><td className="small">{c.ado.suitePath ?? c.ado.suiteId ?? '—'}</td>
              </tr>))}
            </tbody>
          </table>)}
        {context.notIncluded.length > 0 && <details><summary className="small">Not plannable ({context.notIncluded.length})</summary><List items={context.notIncluded.map((n) => `${n.localCaseId} (${n.state}): ${n.reason}`)} /></details>}
        <div className="toolbar">
          <button onClick={generate} disabled={busy || chosen.size === 0 || !context.workspace || !environment} data-testid="generate-plan">Generate Execution Plan</button>
          <span className="muted small">Runs the isolated, tool-less planner (no browser, no Azure DevOps). It never changes the approved test cases.</span>
        </div>
        {activeJob && activeJob.kind === 'execution-plan' && activeJob.storyId === storyId && <JobPanel job={activeJob} />}
      </Section>

      {ctx.data.executions.length > 0 && (
        <div className="toolbar">
          <label className="small">Execution plan{' '}
            <select value={executionId ?? ''} onChange={(e) => setExecutionId(e.target.value)} data-testid="exec-plan-select" aria-label="Execution plan">
              {ctx.data.executions.map((e) => <option key={e.executionId} value={e.executionId}>{e.executionId} · r{e.revision} · {e.cases} cases · {fmtTime(e.createdAt)}{e.executionId === newest ? ' (newest)' : ''}</option>)}
            </select>
          </label>
        </div>
      )}
      {executionId ? <PlanView key={executionId} url={`${base}/${executionId}`} busy={busy} edge={Boolean(browser.installedVersion)} /> : <Empty>No execution plan yet.</Empty>}
    </div>
  );
}

/**
 * Milestone R.8B-A: recorded publication provenance of the selected run. The publication-provenance
 * concept comes from the contribution of ssrivastava-cz (PR #1); this adaptation reuses the existing
 * publication listing. It is informational only: it never selects a publication, never replaces the
 * per-case ADO mappings above or below, and changes nothing about eligibility, planning or approvals.
 * Mounted with a story/run key, so a change of selection starts from an empty state (no stale rows).
 */
function PublicationProvenance({ storyId, runId }: { storyId: number; runId: string }) {
  const { settings, version } = useApp();
  // A project without the publish capability has no publication records (the route refuses it with 403).
  const publishDeclared = settings?.project?.capabilities.find((c) => c.name === 'publish')?.available !== false;
  const pubs = useLoad(publishDeclared ? () => get<PublicationSummary[]>(`/api/stories/${storyId}/publications`) : null, [version, publishDeclared]);
  const all = pubs.data ?? [];
  const mine = all.filter((p) => p.generationRunId === runId);
  const otherRuns = all.filter((p) => p.generationRunId !== null && p.generationRunId !== runId).length;
  const unassignable = all.filter((p) => p.generationRunId === null);
  const valid = mine.filter((p) => p.valid);
  const configuredPlan = settings?.ado?.planId ?? null;
  const plans = [...new Set(valid.map((p) => p.destination?.planId).filter((x): x is number => typeof x === 'number'))].sort((a, b) => a - b);
  const suites = [...new Set(valid.flatMap((p) => [p.destination?.suite?.id, p.suite?.id]).filter((x): x is number => typeof x === 'number'))].sort((a, b) => a - b);
  const foreignPlans = configuredPlan === null ? [] : plans.filter((x) => x !== configuredPlan);
  const proposed = (p: PublicationSummary) => {
    const d = p.destination;
    if (!d) return <span className="muted">not recorded</span>;
    const target = d.suite ? `suite ${d.suite.id}${d.suite.path ? ` (${d.suite.path})` : ''}` : d.proposedSuite ? `new suite "${d.proposedSuite.name}"${d.proposedSuite.parentPath ? ` under ${d.proposedSuite.parentPath}` : ''}` : 'suite unresolved';
    return <span className="small">plan {d.planId ?? '—'} · {target}</span>;
  };

  return (
    <Section title="Recorded publication provenance" count={pubs.data ? mine.length : undefined} testId="exec-provenance">
      <p className="small muted" data-testid="prov-recorded-note">Recorded locally at publication time. Not verified against current Azure DevOps state. A registry or results verification flag is the verification recorded then, not proof of what exists now. This section is informational: it does not change the approved cases, their ADO mappings, planning or approvals.</p>
      {!publishDeclared && <Empty>This project does not declare the publish capability, so it has no publication records.</Empty>}
      {pubs.loading && !pubs.data && <Spinner />}
      <ErrorBox error={pubs.error} />
      {pubs.data && (mine.length === 0 ? (
        <Empty><span data-testid="prov-none">No publication records for run <span className="mono">{runId}</span>.{otherRuns > 0 && ` ${otherRuns} publication record(s) of other runs of this story are not shown here.`}</span></Empty>
      ) : (
        <table className="table compact" data-testid="prov-table">
          <thead><tr><th>Publication</th><th>Recorded status</th><th>Approval</th><th>Proposed destination (plan)</th><th>Applied suite (recorded)</th><th>Last attempt</th><th>Cases</th></tr></thead>
          <tbody>{mine.map((p) => (
            <tr key={p.publicationId} data-testid={`prov-${p.publicationId}`}>
              <td className="mono">{p.publicationId}</td>
              <td><Status value={p.status} />{p.valid && !p.results && p.approved && <> <Badge tone="warn">not applied</Badge></>}{p.results?.cancelled && <> <Badge tone="warn">cancelled</Badge></>}</td>
              <td className="small">{p.approved ? 'approved' : 'not approved'}</td>
              <td>{proposed(p)}</td>
              <td className="small">{p.suite ? `suite ${p.suite.id ?? '—'}${p.suite.path ? ` (${p.suite.path})` : ''}${p.suite.status ? ` · ${p.suite.created ? 'created' : p.suite.status}` : ''}` : <span className="muted">nothing applied</span>}</td>
              <td className="small">{p.results ? fmtTime(p.results.lastAttemptAt) : '—'}</td>
              <td className="small">{p.results ? `${p.results.publishedCases} published, ${p.results.failedCases} failed, ${p.results.skippedCases} skipped` : `${p.cases} planned, none published`}</td>
            </tr>))}
          </tbody>
        </table>
      ))}
      {mine.filter((p) => !p.valid).map((p) => <Notice key={p.publicationId} tone="bad"><span data-testid={`prov-invalid-${p.publicationId}`}>Publication <span className="mono">{p.publicationId}</span> has an invalid or inconsistent record and is not used: {p.issues.join(' ')}</span></Notice>)}
      {plans.length > 1 && <Notice tone="warn"><span data-testid="prov-warning-plans">Publications of this run record different destination plans: {plans.join(', ')}. None is selected automatically.</span></Notice>}
      {foreignPlans.length > 0 && <Notice tone="warn"><span data-testid="prov-warning-configured">Recorded plan {foreignPlans.join(', ')} differs from the configured destination plan {configuredPlan}. The configured destination remains authoritative for future Azure DevOps operations; these records are historical evidence.</span></Notice>}
      {suites.length > 1 && <Notice tone="warn"><span data-testid="prov-warning-suites">Publications of this run record different destination suites: {suites.join(', ')}. None is selected automatically, and the per-case mappings are unchanged.</span></Notice>}
      {unassignable.length > 0 && <Notice tone="warn"><span data-testid="prov-unassignable">{unassignable.length} publication record(s) of this story cannot be associated with a generation run and are not shown above: {unassignable.map((p) => `${p.publicationId} (${p.issues.join(' ')})`).join('; ')}</span></Notice>}
    </Section>
  );
}

function PlanView({ url, busy, edge }: { url: string; busy: boolean; edge: boolean }) {
  const { version, bump } = useApp();
  const view = useLoad(() => get<ExecutionView>(url), [url, version]);
  const audit = useLoad(() => get<{ entries: AuditEntry[]; chainValid: boolean }>(`${url}/audit`), [url, version, view.data?.plan.revision, view.data?.approvals.updatedAt]);
  const act = useAction();
  const [open, setOpen] = useState<string | null>(null);
  const [bulk, setBulk] = useState<{ approved: string[]; skipped: Array<{ localCaseId: string; reason: string }> } | null>(null);
  const done = (v: ExecutionView) => { view.setData(v); bump(); };

  if (view.loading && !view.data) return <Spinner />;
  if (view.error) return <ErrorBox error={view.error} />;
  const v = view.data;
  if (!v) return null;
  const c = v.evaluation.counts;
  const eligibleIds = v.plan.cases.filter((e) => v.evaluation.cases[e.localCaseId]?.eligibleForReadOnlyApproval);

  const approveReadOnly = () => act.run(async () => {
    const r = await post<ExecutionView & { approved: string[]; skipped: Array<{ localCaseId: string; reason: string }> }>(`${url}/approve-read-only`, {
      expectedPlanRevision: v.plan.revision, cases: eligibleIds.map((e) => ({ localCaseId: e.localCaseId, expectedEntryHash: v.hashes[e.localCaseId].entryHash })),
    });
    setBulk({ approved: r.approved, skipped: r.skipped });
    done(r);
  });

  return (
    <div className="stack" data-testid="exec-plan">
      <Section title={`Execution plan ${v.plan.executionId}`} count={`revision ${v.plan.revision}`}>
        <KV rows={[
          ['Environment / browser', `${v.plan.environment} / ${v.plan.browserChannel}`],
          ['Created', `${fmtTime(v.plan.createdAt)} by ${v.plan.createdBy}`],
          ['Planned from', `generation run ${v.plan.generationRunId}, workspace revision ${v.plan.workspaceRevision}, story revision ${v.plan.sourceRevision.reassessed ?? v.plan.sourceRevision.analysed ?? '—'}`],
          ['Planner', `${v.plan.planner.session} · model ${v.plan.planner.model ?? '—'} · ${fmtCost(v.plan.planner.costUsd)}`],
          ['Data policy', v.plan.dataPolicy ? <span data-testid="exec-data-policy">version {v.plan.dataPolicy.version} · assessed {fmtTime(v.plan.dataPolicy.assessedAt)} by {v.plan.dataPolicy.assessedBy}{v.plan.dataPolicy.environmentLiveValidated ? '' : ' · environment not live-verified'}</span> : <span data-testid="exec-data-policy"><Badge tone="bad">earlier policy</Badge> assessed before the owner confirmed synthetic data; reassess</span>],
          ['Approvals do not authorize', v.plan.scope.approvalsDoNotAuthorize.join('; ')],
        ]} />
        <div className="toolbar" data-testid="exec-counts">
          <Badge>{c.total} total</Badge><Badge tone="ok">{c.automatable} automatable</Badge><Badge tone="info">{c.partiallyAutomatable} partial</Badge>
          <Badge tone="warn">{c.manualIntervention} manual</Badge><Badge>{c.notAutomatable + c.unknownFeasibility} not automatable / unknown</Badge>
          <Badge tone="warn">{c.requiringWrites} with writes</Badge><Badge tone="bad">{c.unknownWrites} unknown writes</Badge>
          <Badge tone="ok">{c.approved} approved</Badge><Badge tone="bad">{c.blocked} blocked</Badge><Badge>{c.invalidated} invalidated</Badge><Badge>{c.excluded} excluded</Badge>
        </div>
        {v.plan.issues.length > 0 && <details><summary className="small">Plan issues ({v.plan.issues.length})</summary><List items={v.plan.issues.map((i) => `${i.severity}${i.localCaseId ? ` ${i.localCaseId}` : ''}: ${i.message}`)} /></details>}
        {v.plan.notIncluded.length > 0 && <details><summary className="small">Not included ({v.plan.notIncluded.length})</summary><List items={v.plan.notIncluded.map((n) => `${n.localCaseId}: ${n.reason}`)} /></details>}
      </Section>

      {!v.plan.dataPolicy && (
        <Notice tone="warn">
          This plan's data scope was assessed under the earlier patient-data assumption. Reassessing creates a new plan revision with the owner-confirmed synthetic-data policy; approvals given before are invalidated and nothing is approved automatically.{' '}
          <button className="small" onClick={() => void act.run(async () => done(await post<ExecutionView>(`${url}/reassess-data-policy`, { expectedPlanRevision: v.plan.revision })))} disabled={act.busy} data-testid="exec-reassess">Reassess data policy</button>
        </Notice>
      )}
      <div className="toolbar">
        <button onClick={() => void approveReadOnly()} disabled={act.busy || eligibleIds.length === 0} data-testid="approve-read-only">Approve eligible read-only cases ({eligibleIds.length})</button>
        <span className="muted small">Only Pending read-only cases without blockers. Cases with writes, cleanup or unknown actions need explicit decisions.</span>
      </div>
      <ErrorBox error={act.error} onDismiss={act.clear} />
      {bulk && <Notice tone={bulk.skipped.length ? 'warn' : 'ok'}>Approved: {bulk.approved.join(', ') || 'none'}.{bulk.skipped.length > 0 && <> Skipped: {bulk.skipped.map((s) => `${s.localCaseId} (${s.reason})`).join('; ')}</>}</Notice>}

      <table className="table compact" data-testid="exec-case-table">
        <thead><tr><th>Case</th><th>Summary</th><th>Application</th><th>Feasibility</th><th>Writes</th><th>Risk</th><th>Required data</th><th>Data protection</th><th>Approval</th><th /></tr></thead>
        <tbody>{v.plan.cases.map((e) => {
          const ev = v.evaluation.cases[e.localCaseId];
          return (
            <tr key={e.localCaseId} className={open === e.localCaseId ? 'selected' : ''} data-testid={`exec-row-${e.localCaseId}`}>
              <td className="mono">{e.localCaseId}</td>
              <td>{e.title}<div className="muted small">{e.actions.length} actions · {e.assertions.length} assertions{e.cleanupRequirements.length ? ' · cleanup' : ''}</div></td>
              <td>{e.application}{e.functionalArea ? ` · ${e.functionalArea}` : ''}</td>
              <td><Badge tone={e.feasibility === 'Automatable' ? 'ok' : 'warn'}>{e.feasibility}</Badge></td>
              <td><Badge tone={WRITE_TONE[e.dataWrite.classification]}>{e.dataWrite.classification}</Badge></td>
              <td><Badge tone={RISK_TONE[e.risk]}>{e.risk}</Badge></td>
              <td className="small">{e.requiredData.length ? e.requiredData.map((d) => `${d.name} (${d.source})`).join(', ') : 'none'}</td>
              <td><Badge tone={e.dataProtection.status === 'Cleared' ? 'ok' : 'bad'}>{e.dataProtection.status}</Badge></td>
              <td><Status value={ev.status} /></td>
              <td><button className="small" onClick={() => setOpen(open === e.localCaseId ? null : e.localCaseId)} data-testid={`exec-open-${e.localCaseId}`}>{open === e.localCaseId ? 'Close' : 'Details'}</button></td>
            </tr>);
        })}</tbody>
      </table>
      <UnconfirmedData url={url} view={v} onDone={done} />

      {open && v.plan.cases.some((e) => e.localCaseId === open) && <CaseDetail key={`${open}-${v.plan.revision}`} url={url} view={v} entry={v.plan.cases.find((e) => e.localCaseId === open)!} onDone={done} busy={busy} />}

      <RunPanel url={url} view={v} busy={busy} edge={edge} onPlanChange={done} />

      <Section title="Approval history" count={v.approvals.history.length} defaultOpen={false} testId="exec-history">
        {audit.data && !audit.data.chainValid && <Notice tone="bad">The audit hash chain does not verify. The audit file may have been modified outside the service.</Notice>}
        <ol className="log">{[...v.approvals.history].reverse().map((h, i) => <li key={i}><span className="muted">{fmtTime(h.at)}</span> {h.event} · {h.localCaseId ?? ''}{h.actionId ? ` ${h.actionId}` : ''} · {h.by} · plan r{h.planRevision}{h.detail ? ` — ${h.detail}` : ''}</li>)}</ol>
      </Section>
    </div>
  );
}

/**
 * Supplied or proposed test data that still needs a person's confirmation, grouped by name across the plan.
 * An authorized reviewer confirms one item for every case that lists it (one plan revision); the backend
 * re-derives each entry, invalidates its approvals and approves nothing.
 */
function UnconfirmedData({ url, view, onDone }: { url: string; view: ExecutionView; onDone: (v: ExecutionView) => void }) {
  const { settings } = useApp();
  const act = useAction();
  const [result, setResult] = useState<{ name: string; confirmed: ConfirmDataResponse['confirmed']; skipped: ConfirmDataResponse['skipped'] } | null>(null);
  const groups = useMemo(() => {
    const m = new Map<string, { name: string; purpose: string; sources: Set<string>; cases: string[] }>();
    for (const e of view.plan.cases) {
      if (e.excluded) continue;
      for (const d of e.requiredData) {
        if (!CONFIRMABLE.includes(d.source) || d.confirmation) continue;
        const g = m.get(d.name) ?? { name: d.name, purpose: d.purpose, sources: new Set<string>(), cases: [] };
        g.sources.add(d.source);
        g.cases.push(e.localCaseId);
        m.set(d.name, g);
      }
    }
    return [...m.values()];
  }, [view]);
  if (!groups.length && !result) return null;
  const confirm = (g: (typeof groups)[number]) => {
    const statement = window.prompt(`Confirm "${g.name}" as synthetic test data for ${g.cases.join(', ')}.\n\nWho prepared it, and how is it known to be synthetic? (10-500 characters)`, '') ?? '';
    if (!statement.trim()) return;
    void act.run(async () => {
      const r = await post<ConfirmDataResponse>(`${url}/confirm-data`, { expectedPlanRevision: view.plan.revision, name: g.name, statement });
      setResult({ name: g.name, confirmed: r.confirmed, skipped: r.skipped });
      onDone(r);
    });
  };
  return (
    <Section title="Test data awaiting confirmation" count={groups.length} testId="unconfirmed-data">
      <Notice tone="info">
        Supplied or proposed test data keeps a case Blocked until a person confirms it is synthetic. Confirming applies your statement to every case listed, creates a new plan revision and invalidates those cases' approvals; nothing is approved. Authorized reviewers only. Credentials, employee information, ticket values and application records are never confirmed here. Planner blockers stay until you edit the entry.
      </Notice>
      {!settings?.actorAuthorized && <span className="muted small">Only an authorized reviewer (GATEKEEPER_AUTHORIZED_REVIEWERS) can confirm test data.</span>}
      {result && <Notice tone={result.skipped.length ? 'warn' : 'ok'}><span data-testid="confirm-data-result">Confirmed "{result.name}" for {result.confirmed.map((c) => `${c.localCaseId} (data protection ${c.dataProtection})`).join(', ') || 'no case'}.{result.skipped.length > 0 && <> Skipped: {result.skipped.map((x) => `${x.localCaseId} (${x.reason})`).join('; ')}</>}</span></Notice>}
      <ErrorBox error={act.error} onDismiss={act.clear} />
      {groups.length > 0 && <table className="table compact">
        <thead><tr><th>Test data</th><th>Purpose</th><th>Source</th><th>Cases</th><th /></tr></thead>
        <tbody>{groups.map((g, i) => (
          <tr key={g.name} data-testid={`unconfirmed-${i}`}>
            <td>{g.name}</td><td className="small">{g.purpose}</td><td className="small">{[...g.sources].join(', ')}</td><td className="mono small">{g.cases.join(', ')}</td>
            <td><button className="small" onClick={() => confirm(g)} disabled={act.busy || !settings?.actorAuthorized} data-testid={`confirm-data-${i}`}>Confirm as synthetic ({g.cases.length} case{g.cases.length === 1 ? '' : 's'})</button></td>
          </tr>))}</tbody>
      </table>}
    </Section>
  );
}

function CaseDetail({ url, view, entry, onDone, busy }: { url: string; view: ExecutionView; entry: PlanCaseEntry; onDone: (v: ExecutionView) => void; busy: boolean }) {
  const { startJob, settings } = useApp();
  const ev: ExecCaseEvaluation = view.evaluation.cases[entry.localCaseId];
  const act = useAction();
  const [editing, setEditing] = useState(false);
  const [draftText, setDraftText] = useState('');
  const caseUrl = `${url}/cases/${entry.localCaseId}`;
  const rev = view.plan.revision;

  const call = (fn: () => Promise<ExecutionView>) => act.run(async () => onDone(await fn()));
  const approve = () => call(() => post(`${caseUrl}/approve`, { expectedPlanRevision: rev, expectedEntryHash: view.hashes[entry.localCaseId].entryHash }));
  const revoke = () => { const reason = window.prompt(`Reason for revoking the approval of ${entry.localCaseId}:`, '') ?? ''; if (reason.trim()) void call(() => post(`${caseUrl}/revoke`, { reason })); };
  const exclude = () => { const reason = window.prompt(`Reason for excluding ${entry.localCaseId} from this plan (at least 10 characters):`, '') ?? ''; if (reason.trim()) void call(() => post(`${caseUrl}/exclude`, { expectedPlanRevision: rev, reason })); };
  const restore = () => call(() => post(`${caseUrl}/restore`, { expectedPlanRevision: rev }));
  const regenerate = () => void startJob(`${caseUrl}/regenerate`, { expectedPlanRevision: rev });
  const startEdit = () => { setDraftText(JSON.stringify(view.drafts[entry.localCaseId], null, 2)); setEditing(true); };
  const saveEdit = () => act.run(async () => {
    let draft: unknown;
    try { draft = JSON.parse(draftText); } catch { throw new Error('The draft is not valid JSON.'); }
    onDone(await put<ExecutionView>(caseUrl, { expectedPlanRevision: rev, expectedEntryRevision: entry.revision, draft }));
    setEditing(false);
  });
  const excluded = ev.status === 'Excluded';
  const canApprove = (ev.status === 'Pending' || ev.status === 'Invalidated') && ev.explicitPending.length === 0;
  const readOnly = entry.dataWrite.classification === 'ReadOnly' || entry.dataWrite.classification === 'TransientOnly';

  return (
    <div className="exec-detail stack" data-testid={`exec-detail-${entry.localCaseId}`}>
      <div className="item-head"><code>{entry.localCaseId}</code> <strong>{entry.title}</strong> <Status value={ev.status} /> <span className="muted small">entry r{entry.revision} · test case r{entry.testCase.revision} (approved by {entry.testCase.approvedBy ?? '—'}) · {entry.origin}</span></div>
      {ev.reasons.length > 0 && <Notice tone={ev.status === 'Blocked' || ev.status === 'Invalidated' ? 'bad' : 'warn'}><List items={ev.reasons} /></Notice>}
      {ev.stale && <Notice tone="bad">{ev.stale}</Notice>}

      <div className="toolbar">
        <button onClick={() => void approve()} disabled={act.busy || !canApprove || (!readOnly && !settings?.actorAuthorized)} data-testid="exec-approve-case">Approve case</button>
        {ev.approvalId && <button onClick={revoke} disabled={act.busy} data-testid="exec-revoke-case">Revoke approval</button>}
        {excluded ? <button onClick={() => void restore()} disabled={act.busy}>Restore</button> : <button onClick={exclude} disabled={act.busy} data-testid="exec-exclude">Exclude</button>}
        <button onClick={startEdit} disabled={act.busy || editing || excluded} data-testid="exec-edit">Edit entry</button>
        <button onClick={regenerate} disabled={busy || excluded} data-testid="exec-regenerate">Regenerate entry</button>
        {!readOnly && !settings?.actorAuthorized && <span className="muted small">Cases and actions that change data need an authorized reviewer (GATEKEEPER_AUTHORIZED_REVIEWERS).</span>}
      </div>
      <ErrorBox error={act.error} onDismiss={act.clear} />

      {editing && (
        <div className="stack">
          <Notice tone="info">Edit the plan entry as JSON. It is validated and re-derived on the server exactly like planner output. Literal test data values are removed (a plan keeps only &lt;placeholders&gt;); supply real values when you start an attempt. To confirm test data as synthetic (authorized reviewers only), set its source to "confirmed-synthetic" and add an object {'"dataConfirmations": { "<data name>": "<statement>" }'}, or use "Test data awaiting confirmation" above for every case at once. Saving invalidates this entry's approvals.</Notice>
          <textarea value={draftText} onChange={(e) => setDraftText(e.target.value)} rows={22} spellCheck={false} className="mono" aria-label={`Plan entry draft for ${entry.localCaseId}`} data-testid="exec-draft" />
          <div className="toolbar"><button onClick={() => void saveEdit()} disabled={act.busy} data-testid="exec-save">Save entry</button><button onClick={() => setEditing(false)}>Cancel</button></div>
        </div>
      )}

      <div className="grid2">
        <KV rows={[
          ['Application', `${entry.application}${entry.functionalArea ? ` · ${entry.functionalArea}` : ''}`],
          ['ADO', `test case ${entry.ado.testCaseIds.join(', ') || '—'} · points ${entry.ado.testPointIds.join(', ') || '—'} (${entry.ado.source})`],
          ['Feasibility', <span>{entry.feasibility}{entry.feasibilityExplanation ? ` — ${entry.feasibilityExplanation}` : ''}</span>],
          ['Writes', `${entry.dataWrite.classification} (${entry.dataWrite.kinds.join(', ') || 'no actions'})`],
          ['Risk', `${entry.risk} — ${entry.riskRationale}`],
          ['Side effects', entry.sideEffects.join('; ') || 'none'],
          ['Capabilities', `${entry.capabilities.required.join(', ')}${entry.capabilities.unavailable.length ? ` · unavailable: ${entry.capabilities.unavailable.join(', ')}` : ''}`],
          ['Depends on cases', entry.dependsOnCases.join(', ') || 'none'],
        ]} />
        <KV rows={[
          ['Data protection', <span><Badge tone={entry.dataProtection.status === 'Cleared' ? 'ok' : 'bad'}>{entry.dataProtection.status}</Badge> exposure {entry.dataProtection.exposure}</span>],
          ['Reasons', <List items={entry.dataProtection.reasons} />],
          ['Required controls', <List items={entry.dataProtection.requiredControls} />],
          ['Patient data exposure (planner)', `${entry.phiExposure.level}: ${entry.phiExposure.rationale}`],
        ]} />
      </div>

      <Section title="Preconditions" count={entry.preconditions.length}><List items={entry.preconditions} /></Section>
      <Section title="Required data" count={entry.requiredData.length}>
        {entry.requiredData.length ? <table className="table compact"><thead><tr><th>Name</th><th>Purpose</th><th>Source</th><th>Identifiability</th><th>Value</th><th>Confirmation</th></tr></thead>
          <tbody>{entry.requiredData.map((d) => <tr key={d.name}><td>{d.name}</td><td>{d.purpose}</td><td>{d.source}</td><td>{d.identifiability}</td><td className="mono">{d.value ?? '—'}</td><td className="small">{d.confirmation ? `${d.confirmation.by}, ${fmtTime(d.confirmation.at)}: ${d.confirmation.statement}` : '—'}</td></tr>)}</tbody></table>
          : <span className="muted">None.</span>}
      </Section>
      <Section title="Actions" count={entry.actions.length} testId="exec-actions">
        <table className="table compact"><thead><tr><th>Action</th><th>Step</th><th>Kind</th><th>Description</th><th>Target / locator</th><th>Side effects</th><th>Risk</th><th>Status</th><th>Decision</th></tr></thead>
          <tbody>{entry.actions.map((a) => <ActionRow key={a.actionId} a={a} view={view} caseUrl={caseUrl} onDone={onDone} disabled={act.busy || excluded} />)}</tbody></table>
      </Section>
      <Section title="Assertions" count={entry.assertions.length}>
        <table className="table compact"><thead><tr><th>Assertion</th><th>After</th><th>Checks</th><th>Expected</th><th>Method</th><th>Oracle</th></tr></thead>
          <tbody>{entry.assertions.map((x) => <tr key={x.assertionId}><td className="mono">{x.assertionId}</td><td className="mono">{x.afterActionId ?? '—'}</td><td>{x.description}</td><td>{x.expected}</td><td>{x.method}</td><td className="small">{x.oracle}</td></tr>)}</tbody></table>
      </Section>
      <Section title="Cleanup" count={entry.cleanupRequirements.length}><List items={entry.cleanupRequirements} empty="No cleanup required." /></Section>
      <Section title="Limitations and blockers" count={entry.limitations.length + entry.blockers.length} defaultOpen={entry.blockers.length > 0}>
        <List items={[...entry.blockers.map((b) => `Blocker: ${b}`), ...entry.limitations]} />
      </Section>
    </div>
  );
}

function ActionRow({ a, view, caseUrl, onDone, disabled }: { a: PlannedAction; view: ExecutionView; caseUrl: string; onDone: (v: ExecutionView) => void; disabled: boolean }) {
  const { settings } = useApp();
  const localCaseId = caseUrl.slice(caseUrl.lastIndexOf('/') + 1);
  const aev = view.evaluation.cases[localCaseId].actions[a.actionId];
  const act = useAction();
  const [ack, setAck] = useState<Set<string>>(new Set());
  const [kind, setKind] = useState('');
  const [rationale, setRationale] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const actionUrl = `${caseUrl}/actions/${a.actionId}`;
  const rev = view.plan.revision;
  const allAck = useMemo(() => a.sideEffects.length > 0 && a.sideEffects.every((s) => ack.has(s)), [a.sideEffects, ack]);
  const call = (fn: () => Promise<ExecutionView>) => act.run(async () => onDone(await fn()));
  const approve = () => call(() => post(`${actionUrl}/approve`, {
    expectedPlanRevision: rev, expectedActionHash: view.hashes[localCaseId].actions[a.actionId], acknowledgedSideEffects: [...ack],
    ...(a.deniedByDefault ? { destructiveConfirmation: confirmation, rationale } : {}),
  }));
  const assess = () => call(() => post(`${actionUrl}/assess`, { expectedPlanRevision: rev, kind, rationale }));
  const revoke = () => { const reason = window.prompt(`Reason for revoking the approval of ${a.actionId}:`, '') ?? ''; if (reason.trim()) void call(() => post(`${actionUrl}/revoke`, { reason })); };

  let decision: ReactNode = <span className="muted small">{aev.reasons[0] ?? ''}</span>;
  if (a.needsAssessment && aev.status === 'NeedsAssessment') {
    decision = (
      <div className="stack">
        <span className="small">{a.assessmentReasons.join(' ')}</span>
        <div className="row">
          <select value={kind} onChange={(e) => setKind(e.target.value)} aria-label={`Assessed kind for ${a.actionId}`}><option value="">Assess as…</option>{KINDS.map((k) => <option key={k} value={k}>{k}</option>)}</select>
          <input value={rationale} onChange={(e) => setRationale(e.target.value)} placeholder="Why (at least 10 characters)" maxLength={2000} aria-label={`Assessment rationale for ${a.actionId}`} />
          <button className="small" onClick={() => void assess()} disabled={disabled || act.busy || !kind || rationale.trim().length < 10} data-testid={`assess-${a.actionId}`}>Record assessment</button>
        </div>
      </div>);
  } else if (a.requiresExplicitApproval && aev.status === 'Approved') {
    decision = <button className="small" onClick={revoke} disabled={disabled || act.busy} data-testid={`revoke-${a.actionId}`}>Revoke</button>;
  } else if (a.requiresExplicitApproval && aev.status !== 'Blocked') {
    decision = (
      <div className="stack">
        {a.sideEffects.length ? a.sideEffects.map((s) => (
          <label key={s} className="check small"><input type="checkbox" checked={ack.has(s)} onChange={() => { const n = new Set(ack); if (n.has(s)) n.delete(s); else n.add(s); setAck(n); }} />I accept: {s}</label>
        )) : <span className="small">No side effects listed: edit the entry to list them before approval.</span>}
        {a.deniedByDefault && <>
          <span className="small">Destructive: denied by default. Type <code>{a.actionId}</code> and give a rationale to enable it.</span>
          <input value={confirmation} onChange={(e) => setConfirmation(e.target.value)} placeholder={a.actionId} aria-label={`Destructive confirmation for ${a.actionId}`} />
          <input value={rationale} onChange={(e) => setRationale(e.target.value)} placeholder="Rationale (at least 10 characters)" aria-label={`Destructive rationale for ${a.actionId}`} />
        </>}
        <button className="small" onClick={() => void approve()} disabled={disabled || act.busy || !allAck || !settings?.actorAuthorized || (a.deniedByDefault && (confirmation !== a.actionId || rationale.trim().length < 10))} data-testid={`approve-${a.actionId}`}>
          {a.deniedByDefault ? 'Enable destructive action' : 'Approve action'}
        </button>
      </div>);
  }

  return (
    <tr data-testid={`action-${a.actionId}`}>
      <td className="mono">{a.actionId}{a.dependsOn.length ? <div className="muted small">after {a.dependsOn.join(', ')}</div> : null}</td>
      <td>{a.sourceStep ?? (a.isCleanup ? 'cleanup' : 'setup')}</td>
      <td>{a.kind}{a.assessment && <div className="muted small">assessed by {a.assessment.by} (was {a.assessment.previousKind})</div>}</td>
      <td><Text value={a.description} /><div className="muted small">{a.classificationRationale}</div></td>
      <td className="small">{a.target.application} · {a.target.area ?? '—'} · {a.target.element ?? '—'}<div className="mono">{a.locatorStrategy ?? ''}</div></td>
      <td className="small">{a.sideEffects.join('; ') || 'none'}{a.persistentWrite ? <div><Badge tone="warn">persistent write</Badge></div> : null}</td>
      <td><Badge tone={RISK_TONE[a.risk]}>{a.risk}</Badge></td>
      <td><Status value={aev.status} /></td>
      <td>{decision}<ErrorBox error={act.error} onDismiss={act.clear} /></td>
    </tr>
  );
}

/** Start, follow, cancel and retry executions; plan amendments; attempt history. Results are read-only. */
function RunPanel({ url, view, busy, edge, onPlanChange }: { url: string; view: ExecutionView; busy: boolean; edge: boolean; onPlanChange: (v: ExecutionView) => void }) {
  const { storyId, version, activeJob, jobs, startJob } = useApp();
  const runJob = jobs.find((j) => j.kind === 'execution-run' && j.storyId === storyId && (j.state === 'running' || j.state === 'queued')) ?? null;
  const [tick, setTick] = useState(0);
  // Live status: the engine rewrites the results after every step; poll while a run is active.
  useEffect(() => { if (!runJob) return; const t = setInterval(() => setTick((x) => x + 1), 2000); return () => clearInterval(t); }, [runJob?.jobId]);
  const res = useLoad(() => get<ExecResultsResponse>(`${url}/results`), [url, version, tick, view.plan.revision, view.approvals.updatedAt]);
  const act = useAction();
  const [attemptId, setAttemptId] = useState<string | null>(null);
  const data = res.data;
  const attempts = data?.results.attempts ?? [];
  const attempt = attempts.find((a) => a.attemptId === attemptId) ?? attempts[attempts.length - 1] ?? null;
  const ready = data?.readiness;
  const canStart = Boolean(ready && ready.runnable.length > 0 && ready.blockers.length === 0 && !busy && edge);
  const { settings } = useApp();
  const suppliable = ready?.suppliable ?? [];
  const [values, setValues] = useState<Record<string, string>>({});
  // Supplied values live only in this form and the request; they are never written to the plan.
  const supplied = () => { const list = suppliable.map((x) => ({ name: x.name, value: (values[x.name] ?? '').trim() })).filter((x) => x.value); return list.length ? { supplied: list } : {}; };
  const start = () => void startJob(`${url}/run`, supplied());
  const retry = (id: string) => void startJob(`${url}/run`, { retryOf: id, ...supplied() });
  const amend = (a: Amendment, accept: boolean) => act.run(async () => {
    if (accept) onPlanChange(await post<ExecutionView>(`${url}/amendments/${a.amendmentId}/accept`, { expectedPlanRevision: view.plan.revision }));
    else { const note = window.prompt(`Why decline ${a.amendmentId}? The case stays Blocked.`, '') ?? ''; await post(`${url}/amendments/${a.amendmentId}/decline`, { note }); res.reload(); }
  });
  const proposed = (data?.amendments ?? []).filter((a) => a.state === 'proposed');

  return (
    <Section title="Execution" count={attempts.length ? `${attempts.length} attempt(s)` : undefined} testId="exec-run">
      <div className="toolbar">
        <button onClick={start} disabled={!canStart} data-testid="execute-button">Start Execution{ready ? ` (${ready.runnable.length} approved case${ready.runnable.length === 1 ? '' : 's'})` : ''}</button>
        {!edge && <span className="bad small">Microsoft Edge is not installed: execution is blocked (no fallback browser).</span>}
        {ready && ready.blockers.length > 0 && <span className="bad small">{ready.blockers.join(' ')}</span>}
        {ready && ready.runnable.length === 0 && ready.blockers.length === 0 && <span className="muted small">No case is approved and ready. Approve cases (and their write actions) above.</span>}
        <span className="muted small">Cases run one at a time in a visible Edge window; complete any sign-in there when asked. No Azure DevOps writes.</span>
      </div>
      {suppliable.length > 0 && (
        <div className="stack" data-testid="exec-supplied">
          <Notice tone="info">Optional: values for confirmed-synthetic test data, for the next attempt only (authorized reviewers). A URL must be https on the plan environment's application; anything else must be a plain identifier. The session sees only a placeholder and the gateway substitutes the value. The plan and its approvals are unchanged; the attempt records a masked form and a hash, never the value.</Notice>
          {!settings?.actorAuthorized && <span className="muted small">Only an authorized reviewer (GATEKEEPER_AUTHORIZED_REVIEWERS) can supply test data values.</span>}
          <table className="table compact"><thead><tr><th>Test data</th><th>Purpose</th><th>Cases</th><th>Value for this attempt</th></tr></thead>
            <tbody>{suppliable.map((x, i) => (
              <tr key={x.name}><td>{x.name}</td><td className="small">{x.purpose}</td><td className="mono small">{x.localCaseIds.join(', ')}</td>
                <td><input value={values[x.name] ?? ''} onChange={(e) => setValues({ ...values, [x.name]: e.target.value })} maxLength={500} autoComplete="off" spellCheck={false} disabled={!settings?.actorAuthorized} aria-label={`Value for ${x.name}`} data-testid={`supply-${i}`} /></td></tr>))}
            </tbody></table>
        </div>
      )}
      {ready && ready.skipped.length > 0 && <details><summary className="small">Not run in the next attempt ({ready.skipped.length})</summary><List items={ready.skipped.map((x) => `${x.localCaseId} → ${x.outcome}: ${x.reason}`)} /></details>}
      {activeJob && activeJob.kind === 'execution-run' && activeJob.storyId === storyId && <JobPanel job={activeJob} />}
      <ErrorBox error={res.error} />
      <ErrorBox error={act.error} onDismiss={act.clear} />

      {proposed.length > 0 && (
        <Section title="Plan amendments awaiting a decision" count={proposed.length} testId="exec-amendments">
          <Notice tone="warn">The execution found actions the approved plan does not contain. They were not performed. Accept one to add it to the plan as a Pending action (it still needs its own approval and the case must be re-approved), or decline it and leave the case Blocked.</Notice>
          <table className="table compact"><thead><tr><th>Amendment</th><th>Case</th><th>Proposed action</th><th>Reason</th><th>Input and scope</th><th>Side effects</th><th>Risk</th><th>Approval required</th><th /></tr></thead>
            <tbody>{proposed.map((a) => (
              <tr key={a.amendmentId} data-testid={`amendment-${a.amendmentId}`}>
                <td className="mono">{a.amendmentId}<div className="muted small">{a.attemptId}</div></td><td className="mono">{a.localCaseId}</td>
                <td>{a.proposal.kind}: {a.proposal.description}<div className="muted small">{a.proposal.target.application} · {a.proposal.target.area ?? '—'} · {a.proposal.target.element ?? '—'}</div></td>
                <td className="small">{a.proposal.reason}</td><td className="small">{a.proposal.inputAndScope}</td>
                <td className="small">{a.proposal.sideEffects.join('; ') || 'none'}{a.proposal.persistentWrite ? <div><Badge tone="warn">persistent write</Badge></div> : null}</td>
                <td><Badge tone={RISK_TONE[a.risk]}>{a.risk}</Badge></td><td className="small">{a.approvalRequired}</td>
                <td><button className="small" onClick={() => void amend(a, true)} disabled={act.busy || busy} data-testid={`amend-accept-${a.amendmentId}`}>Accept into plan</button> <button className="small" onClick={() => void amend(a, false)} disabled={act.busy} data-testid={`amend-decline-${a.amendmentId}`}>Decline</button></td>
              </tr>))}
            </tbody></table>
        </Section>
      )}

      {attempt ? (
        <div className="stack" data-testid="exec-attempt">
          <div className="toolbar">
            <label className="small">Attempt{' '}
              <select value={attempt.attemptId} onChange={(e) => setAttemptId(e.target.value)} aria-label="Attempt" data-testid="exec-attempt-select">
                {[...attempts].reverse().map((a) => <option key={a.attemptId} value={a.attemptId}>{a.attemptId} · {a.status} · {fmtTime(a.startedAt)}</option>)}
              </select>
            </label>
            {attempt.status !== 'running' && attempt.cases.some((c) => c.outcome !== 'Passed') && <button className="small" onClick={() => retry(attempt.attemptId)} disabled={busy || !edge} data-testid="exec-retry">Retry cases that did not pass</button>}
          </div>
          {attempt.current && <Notice tone="info"><span data-testid="exec-current">Now: {attempt.current.localCaseId} · {attempt.current.phase}{attempt.current.actionId ? ` · ${attempt.current.actionId}` : ''}</span></Notice>}
          {attempt.blockers.filter((b) => b.startsWith('ACTION:')).map((b, i) => <Notice key={i} tone="warn"><strong>Sign-in needed:</strong> {b.slice(8)}</Notice>)}
          <OutcomeCounts attempt={attempt} />
          <AttemptSummary attempt={attempt} />
          {attempt.blockers.filter((b) => !b.startsWith('ACTION:')).length > 0 && <Notice tone="bad"><List items={attempt.blockers.filter((b) => !b.startsWith('ACTION:'))} /></Notice>}
          {attempt.error && <Notice tone="bad">{attempt.error}</Notice>}
          <CaseResults attempt={attempt} url={url} evidence={data?.evidence ?? []} testId="exec-case-results" />
        </div>
      ) : <span className="muted small">Not executed yet.</span>}
    </Section>
  );
}
