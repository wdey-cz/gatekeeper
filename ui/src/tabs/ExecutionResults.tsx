import { useState, type ReactNode } from 'react';
import { OUTCOME_ORDER, type Attempt, type CaseResult, type EvidenceItem, type Outcome } from '../api';
import { Badge, Empty, fmtCost, fmtTime, KV, List, Notice, Section } from '../components';

/**
 * Read-only display of execution attempts (Milestone 4B.2). Outcomes, counts and evidence come from the
 * backend engine; nothing here derives or changes a result. Evidence opens through the indexed,
 * path-contained evidence route (plain text or PNG, nosniff).
 */

export const OUTCOME_TONE: Record<Outcome, 'ok' | 'warn' | 'bad' | 'info' | 'neutral'> = { Passed: 'ok', Failed: 'bad', Blocked: 'warn', NotAutomatable: 'info', NotExecuted: 'neutral' };
const ASSERT_TONE: Record<string, 'ok' | 'warn' | 'bad' | 'info' | 'neutral'> = { verified: 'ok', contradicted: 'bad', 'not-verified': 'warn', 'not-observable': 'info' };

export const fmtMs = (ms: number) => (ms < 1000 ? `${ms} ms` : ms < 120_000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60_000)} min`);

export function OutcomeCounts({ attempt }: { attempt: Attempt }) {
  return (
    <div className="toolbar" data-testid="outcome-counts">
      {OUTCOME_ORDER.map((o) => <Badge key={o} tone={OUTCOME_TONE[o]}>{attempt.counts[o]} {o}</Badge>)}
    </div>
  );
}

export function AttemptSummary({ attempt }: { attempt: Attempt }) {
  return (
    <KV rows={[
      ['Attempt', <span className="mono" data-testid="attempt-status">{attempt.attemptId} · {attempt.status}{attempt.retryOf ? ` · retry of ${attempt.retryOf}` : ''}</span>],
      ['Environment / browser', `${attempt.environment}${attempt.environmentLiveValidated ? '' : ' (not live-verified)'} / Microsoft Edge ${attempt.browser.version ?? '(not found)'} · Playwright MCP ${attempt.playwrightMcpVersion}`],
      ['Plan', `revision ${attempt.planRevision} · started ${fmtTime(attempt.startedAt)} by ${attempt.startedBy}${attempt.endedAt ? ` · ended ${fmtTime(attempt.endedAt)}` : ''}`],
      ['Duration and usage', <span data-testid="attempt-usage">{fmtMs(attempt.usage.elapsedMs)} (sign-in waits {fmtMs(attempt.usage.authWaitMs)}) · {fmtCost(attempt.usage.costUsd)} of {fmtCost(attempt.bounds.runBudgetUsd)} · {attempt.usage.sessions} sessions · {attempt.usage.gatewayCalls} browser calls</span>],
      ['Bounds', `per case ${fmtCost(attempt.bounds.caseBudgetUsd)}, ${fmtMs(attempt.bounds.caseTimeoutMs)}, ${attempt.bounds.caseToolCalls} calls · run ${fmtMs(attempt.bounds.runTimeoutMs)} (excluding sign-in waits)`],
      ...(attempt.suppliedData?.length ? [['Supplied test data', <span className="small" data-testid="attempt-supplied">{attempt.suppliedData.map((x) => `${x.name}: ${x.kind} ${x.masked} (${x.localCaseIds.join(', ')}; by ${x.by})`).join(' · ')}</span>] as [string, ReactNode]] : []),
      ['Sign-in checks', attempt.auth.length ? attempt.auth.map((a) => `${a.app}: ${a.outcome}${a.signInRequired ? ' (sign-in needed)' : ''} — ${a.note}`).join(' · ') : '—'],
      ['Relationships', <span className="small mono">story {attempt.relationships.storyId} · run {attempt.relationships.generationRunId} · execution {attempt.relationships.executionId} · Playwright run {attempt.relationships.playwrightRunId} · ADO cases {attempt.relationships.adoTestCaseIds.join(', ') || '—'} · points {attempt.relationships.testPointIds.join(', ') || '—'} · configurations {attempt.relationships.configurationIds.join(', ') || '—'}</span>],
    ]} />
  );
}

export function EvidenceLinks({ ids, url, evidence }: { ids: string[]; url: string; evidence: EvidenceItem[] }) {
  if (!ids.length) return <span className="muted small">none</span>;
  return <span className="small">{ids.map((id, i) => {
    const it = evidence.find((x) => x.evidenceId === id);
    return <span key={id}>{i ? ', ' : ''}<a href={`${url}/evidence/${id}`} target="_blank" rel="noreferrer noopener" title={it ? `${it.type}: ${it.note}` : id} data-testid={`evidence-${id}`}>{id}</a>{it ? ` (${it.type})` : ''}</span>;
  })}</span>;
}

export function CaseResults({ attempt, url, evidence, testId = 'case-results' }: { attempt: Attempt; url: string; evidence: EvidenceItem[]; testId?: string }) {
  const [filter, setFilter] = useState<Outcome | 'all'>('all');
  const [open, setOpen] = useState<string | null>(null);
  const shown = attempt.cases.filter((c) => filter === 'all' || c.outcome === filter);
  return (
    <div className="stack" data-testid={testId}>
      <div className="toolbar">
        <label className="small">Outcome{' '}
          <select value={filter} onChange={(e) => setFilter(e.target.value as Outcome | 'all')} aria-label="Outcome filter" data-testid="outcome-filter">
            <option value="all">All ({attempt.cases.length})</option>
            {OUTCOME_ORDER.map((o) => <option key={o} value={o}>{o} ({attempt.counts[o]})</option>)}
          </select>
        </label>
      </div>
      {shown.length === 0 ? <Empty>No cases with this outcome.</Empty> : (
        <table className="table compact">
          <thead><tr><th>Case</th><th>Title</th><th>Outcome</th><th>Assertions</th><th>Steps</th><th>Writes</th><th>Evidence</th><th>Duration</th><th>Reason</th><th /></tr></thead>
          <tbody>{shown.map((c) => (
            <tr key={c.localCaseId} data-testid={`result-row-${c.localCaseId}`} className={open === c.localCaseId ? 'selected' : ''}>
              <td className="mono">{c.localCaseId}</td><td>{c.title}</td>
              <td><Badge tone={OUTCOME_TONE[c.outcome]}>{c.outcome}</Badge></td>
              <td>{c.assertions.filter((a) => a.status === 'verified').length}/{c.assertions.length}</td>
              <td>{c.steps.filter((s) => s.status === 'done').length}/{c.steps.length}</td>
              <td>{Object.keys(c.writes).length ? Object.entries(c.writes).map(([id, s]) => <Badge key={id} tone={s === 'uncertain' ? 'bad' : 'warn'}>{id} {s}</Badge>) : <span className="muted small">none</span>}</td>
              <td>{c.evidenceIds.length}</td>
              <td>{fmtMs(c.durationMs)}</td>
              <td className="small">{c.reasons[0] ?? ''}</td>
              <td><button className="small" onClick={() => setOpen(open === c.localCaseId ? null : c.localCaseId)} data-testid={`result-open-${c.localCaseId}`}>{open === c.localCaseId ? 'Close' : 'Details'}</button></td>
            </tr>))}
          </tbody>
        </table>)}
      {open && attempt.cases.some((c) => c.localCaseId === open) && <CaseResultDetail c={attempt.cases.find((x) => x.localCaseId === open)!} url={url} evidence={evidence} />}
    </div>
  );
}

function CaseResultDetail({ c, url, evidence }: { c: CaseResult; url: string; evidence: EvidenceItem[] }) {
  return (
    <div className="exec-detail stack" data-testid={`result-detail-${c.localCaseId}`}>
      <div className="item-head"><code>{c.localCaseId}</code> <strong>{c.title}</strong> <Badge tone={OUTCOME_TONE[c.outcome]}>{c.outcome}</Badge> <span className="muted small">entry r{c.entryRevision} · test case r{c.testCaseRevision} · {fmtTime(c.startedAt)} · {fmtMs(c.durationMs)}</span></div>
      <Notice tone={c.outcome === 'Passed' ? 'ok' : c.outcome === 'Failed' ? 'bad' : 'warn'}><List items={c.reasons} /></Notice>
      <KV rows={[
        ['ADO', `test case ${c.ado.testCaseIds.join(', ') || '—'} · points ${c.ado.testPointIds.join(', ') || '—'} · configurations ${c.ado.configurationIds.join(', ') || '—'} (published to ADO only through the result publication in the Results tab)`],
        ['Requirements', c.requirementRefs.join(', ') || '—'],
        ['Session', c.session ? `${c.session.ok ? 'completed' : 'failed'}${c.session.failure ? ` (${c.session.failure})` : ''} · model ${c.session.model ?? '—'} · ${fmtCost(c.session.costUsd)} · ${c.session.gatewayCalls} browser calls · ${c.session.denials.length} refused · ${c.session.authInterruptions} sign-in pauses · ${c.session.staleReferences} stale references` : 'no session'],
      ]} />
      {c.failure && (
        <Section title="Failure observation (no defect created)" testId="failure-observation">
          <KV rows={[
            ['Assertion', c.failure.assertionId], ['Expected', c.failure.expected], ['Actual', c.failure.actual],
            ['Environment / application', `${c.failure.environment} / ${c.failure.application}`],
            ['Evidence', <EvidenceLinks ids={c.failure.evidenceIds} url={url} evidence={evidence} />],
            ['Safely reproducible', c.failure.safelyReproducible ? 'yes (the case changed no data)' : 'no: the case changed data; writes are never replayed'],
            ['Reproduction', <List items={c.failure.reproduction} />],
          ]} />
        </Section>
      )}
      <Section title="Assertions" count={c.assertions.length}>
        <table className="table compact"><thead><tr><th>Assertion</th><th>Expected</th><th>Status</th><th>Observed</th><th>Evidence</th><th>Note</th></tr></thead>
          <tbody>{c.assertions.map((a) => <tr key={a.assertionId}><td className="mono">{a.assertionId}</td><td>{a.expected}</td><td><Badge tone={ASSERT_TONE[a.status] ?? 'neutral'}>{a.status}</Badge>{a.reportedStatus ? <div className="muted small">reported {a.reportedStatus}</div> : null}</td><td>{a.actual || '—'}</td><td><EvidenceLinks ids={a.evidenceIds} url={url} evidence={evidence} /></td><td className="small">{a.note}</td></tr>)}</tbody></table>
      </Section>
      <Section title="Steps" count={c.steps.length}>
        <table className="table compact"><thead><tr><th>Action</th><th>Kind</th><th>Description</th><th>Status</th><th>Write</th><th>Evidence</th><th>Note</th></tr></thead>
          <tbody>{c.steps.map((s) => <tr key={s.actionId}><td className="mono">{s.actionId}</td><td>{s.kind}</td><td>{s.description}</td><td>{s.status}</td><td>{s.write === 'none' ? '—' : <Badge tone={s.write === 'uncertain' ? 'bad' : 'warn'}>{s.write}</Badge>}</td><td><EvidenceLinks ids={s.evidenceIds} url={url} evidence={evidence} /></td><td className="small">{s.note}</td></tr>)}</tbody></table>
      </Section>
      <Section title="Test data" count={c.testData.length} defaultOpen={false}>
        <List items={c.testData.map((d) => `${d.name}: ${d.found ? 'found' : 'not found'} — ${d.whySuitable} (${d.localReference})`)} />
      </Section>
      <Section title="Evidence" count={c.evidenceIds.length} defaultOpen={false}><EvidenceLinks ids={c.evidenceIds} url={url} evidence={evidence} /></Section>
      <Section title="Limitations and errors" count={c.limitations.length + c.errors.length} defaultOpen={false}><List items={[...c.limitations, ...c.errors.map((e) => `Error: ${e}`)]} /></Section>
      {c.session && c.session.denials.length > 0 && <Section title="Refused browser calls" count={c.session.denials.length} defaultOpen={false}><List items={c.session.denials.map((d) => `${d.tool}${d.actionId ? ` (${d.actionId})` : ''}: ${d.reason}`)} /></Section>}
    </div>
  );
}
