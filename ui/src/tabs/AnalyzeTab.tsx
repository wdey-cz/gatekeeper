import { useState, type ReactNode } from 'react';
import { get, post, runUrl, type Analysis, type ItemView, type SourceView, type ValidationIssue, type WorkspaceView } from '../api';
import { useApp, JobPanel } from '../App';
import { Badge, Empty, ErrorBox, Json, KV, List, Notice, Section, Spinner, Status, Text, useAction, useLoad } from '../components';

type Statement = Analysis['businessObjective'];
type Ref = Statement['sourceRefs'][number];

const refText = (r: Ref) => `#${r.workItemId} ${r.field}${r.section ? ` › ${r.section}` : ''}${r.commentId ? ` (comment ${r.commentId})` : ''}`;
const CLASS_TONE = { explicit: 'ok', derived: 'info', assumed: 'warn', unknown: 'bad' } as const;

function Refs({ refs }: { refs: Ref[] }) {
  if (!refs.length) return <span className="muted small">no source reference</span>;
  return <span className="refs">{refs.map((r, i) => <code key={i}>{refText(r)}</code>)}</span>;
}

function Statements({ items, empty = 'None identified.' }: { items: Statement[]; empty?: string }) {
  if (!items.length) return <span className="muted">{empty}</span>;
  return (
    <ul className="statements">{items.map((s, i) => (
      <li key={i}><Badge tone={CLASS_TONE[s.classification]}>{s.classification}</Badge> <span className="text-inline">{s.text}</span> <Refs refs={s.sourceRefs} /></li>
    ))}</ul>
  );
}

function Item({ item, showFields = false }: { item: ItemView; showFields?: boolean }) {
  return (
    <div className="item">
      <div className="item-head">
        <strong>{item.id}</strong> <span>{item.title ?? 'untitled'}</span> <Badge>{item.type ?? '?'}</Badge> <span className="muted">{item.state ?? ''}</span>
        <Status value={item.retrievalStatus} /> <span className="muted small">{item.role}{item.rev !== null ? ` · rev ${item.rev}` : ''}</span>
      </div>
      {showFields && <>
        <h4>Description</h4><Text value={item.description} empty="No description." />
        <h4>Acceptance criteria</h4><Text value={item.acceptanceCriteria} empty="No acceptance criteria." />
        {item.steps && item.steps.length > 0 && <><h4>Steps</h4><ol>{item.steps.map((s) => <li key={s.index}><Text value={s.action} /> <span className="muted">→</span> <Text value={s.expectedResult} empty="" /></li>)}</ol></>}
        <h4>Comments {item.commentsRetrieved ? `(${item.comments.length})` : '(not retrieved)'}</h4>
        {item.comments.length ? <ul className="comments">{item.comments.map((c) => <li key={c.id}><div className="muted small">{c.author ?? 'unknown'} · {c.createdDate ?? ''} · comment {c.id}</div><Text value={c.text} /></li>)}</ul> : <span className="muted">None.</span>}
      </>}
      {item.notes.length > 0 && <List items={item.notes} />}
    </div>
  );
}

export function AnalyzeTab() {
  const { storyId, storyInput, runId, startJob, activeJob, version, jobs } = useApp();
  const source = useLoad(storyId && runId ? () => get<SourceView>(`${runUrl(storyId, runId)}/source`) : null, [storyId, runId, version]);
  const analysis = useLoad(storyId && runId ? () => get<{ analysis: Analysis | null; valid: boolean; issues: ValidationIssue[]; problems: string[] }>(`${runUrl(storyId, runId)}/analysis`) : null, [storyId, runId, version]);
  const ws = useLoad(storyId && runId ? () => get<WorkspaceView | { workspace: null }>(`${runUrl(storyId, runId)}/workspace`) : null, [storyId, runId, version]);
  const [raw, setRaw] = useState<unknown>(null);
  const rawAction = useAction();
  const busy = jobs.some((j) => j.storyId === storyId && (j.state === 'running' || j.state === 'queued'));
  const s = source.data;
  const a = analysis.data?.analysis ?? null;

  return (
    <div className="stack" data-testid="analyze">
      <div className="toolbar">
        <button onClick={() => void startJob('/api/jobs/analyze', { input: storyInput })} disabled={busy} data-testid="analyze-button">Analyze story</button>
        <span className="muted small">Runs the read-only analysis session and creates a new run; existing runs are never changed.</span>
      </div>
      {activeJob && activeJob.storyId === storyId && <JobPanel job={activeJob} />}
      <p className="muted small">Supporting test resources are managed in the Generate Test Cases tab; they are shared by analysis, generation and execution planning.</p>
      {!runId && <Empty>No run selected. Start an analysis to create one.</Empty>}

      {runId && <div className="grid2 analyze">
        <div className="stack">
          <h2>Source data</h2>
          {source.loading && !s && <Spinner />}
          <ErrorBox error={source.error} />
          {s && <>
            <Section title="Story">{s.root ? <Item item={s.root} showFields /> : <Empty>Root story missing from discovery.</Empty>}</Section>
            <Section title="Scenarios" defaultOpen={false}><Json value={s.scenarios} /></Section>
            <Section title="Feature and epic" defaultOpen={false}>
              {s.feature ? <Item item={s.feature} showFields /> : <p className="muted">No feature found.</p>}
              {s.epic ? <Item item={s.epic} showFields /> : <p className="muted">No epic found.</p>}
            </Section>
            <Section title="Related items" count={s.related.length} defaultOpen={false}>{s.related.length ? s.related.map((i) => <Item key={i.id} item={i} />) : <span className="muted">None.</span>}</Section>
            <Section title="Dependencies and relationships" count={s.edges.length} defaultOpen={false}>
              <table className="table compact"><thead><tr><th>From</th><th>Relation</th><th>To</th></tr></thead>
                <tbody>{s.edges.map((e, i) => <tr key={i}><td>{e.from}</td><td>{e.rel}</td><td>{e.to}</td></tr>)}</tbody></table>
            </Section>
            <Section title="Wider search candidates" count={s.searchCandidates.length} defaultOpen={false}><p className="muted small">Inferred matches, not explicit links.</p><Json value={s.searchCandidates} /></Section>
            <Section title="Existing test cases" count={s.existingCases.length} defaultOpen={false}>
              {s.existingCases.length ? s.existingCases.map((i) => <Item key={i.id} item={i} showFields />) : <span className="muted">None found.</span>}
              <h4>Existing coverage and suites</h4><Json value={{ existingCoverage: s.existingCoverage, testPlan: s.testPlan, suites: s.suites }} />
            </Section>
            <Section title="Limits and unavailable data" count={s.inaccessible.length + s.attachmentsNotRetrieved.length + s.retrievalWarnings.length} testId="limits">
              <h4>Completeness</h4><Json value={s.completeness} />
              <h4>Inaccessible or partial items</h4><List items={s.inaccessible.map((x) => `${x.id}: ${x.status}${x.notes.length ? ` — ${x.notes.join('; ')}` : ''}`)} />
              <h4>Attachments not retrieved</h4><List items={s.attachmentsNotRetrieved.map((x) => `${x.workItemId}: ${x.fileName} (${x.reason})`)} />
              <h4>Retrieval warnings</h4><List items={s.retrievalWarnings} />
            </Section>
            <Section title="Raw discovery data" defaultOpen={false}>
              <button className="small secondary" disabled={rawAction.busy} onClick={() => void rawAction.run(async () => setRaw(await get(`${runUrl(storyId!, runId)}/source/raw`)))}>Load raw JSON</button>
              <ErrorBox error={rawAction.error} />
              {raw !== null && <Json value={raw} />}
              <h4>Tool calls</h4>
              <table className="table compact"><thead><tr><th>Tool</th><th>Error</th><th>Size</th><th>Summary</th></tr></thead>
                <tbody>{s.toolCalls.map((t, i) => <tr key={i}><td className="mono">{t.name.replace(/^mcp__[^_]+(_[^_]+)*?__/, '')}</td><td>{t.isError ? 'yes' : ''}</td><td>{t.resultChars}{t.spilled ? ' (spilled)' : ''}</td><td>{t.summary}</td></tr>)}</tbody></table>
            </Section>
          </>}
        </div>

        <div className="stack">
          <h2>AI analysis</h2>
          {analysis.loading && !analysis.data && <Spinner />}
          <ErrorBox error={analysis.error} />
          {analysis.data && !a && <Notice tone="warn">No valid analysis in this run.{analysis.data.problems.length ? ` ${analysis.data.problems.join(' ')}` : ''}</Notice>}
          {analysis.data && analysis.data.issues.length > 0 && <Notice tone={analysis.data.valid ? 'warn' : 'bad'}>{analysis.data.issues.length} validation issue(s): {analysis.data.issues.slice(0, 5).map((i) => `${i.path}: ${i.message}`).join('; ')}</Notice>}
          {a && <AnalysisView a={a} />}
          <Clarifications ws={ws.data && ws.data.workspace ? ws.data as WorkspaceView : null} reload={ws.reload} />
        </div>
      </div>}
    </div>
  );
}

function AnalysisView({ a }: { a: Analysis }) {
  const sections: Array<[string, ReactNode, boolean?]> = [
    ['Objective', <Statements key="o" items={[a.businessObjective]} />],
    ['Current behaviour', <Statements key="c" items={a.currentBehavior} />],
    ['Requested behaviour', <Statements key="r" items={a.requestedBehavior} />],
    ['Requirements and rules', <ul key="q" className="statements">{a.requirements.map((r) => <li key={r.localId}><code>{r.localId}</code> <Badge tone={CLASS_TONE[r.classification]}>{r.classification}</Badge> <Badge>scope: {r.scope}</Badge> <span className="text-inline">{r.text}</span> <Refs refs={r.sourceRefs} /></li>)}</ul>],
    ['Expected behaviour (scenarios)', <ul key="s" className="statements">{a.scenarios.map((s) => <li key={s.scenarioId}><code>{s.scenarioId}</code> <strong>{s.title}</strong><ol>{s.steps.map((st, i) => <li key={i}><em>{st.keyword}</em> {st.text}</li>)}</ol><Refs refs={s.sourceRefs} /></li>)}</ul>],
    ['In scope', <Statements key="i" items={a.inScope} />, false],
    ['Out of scope', <Statements key="x" items={a.outOfScope} />, false],
    ['Dependencies', <Statements key="d" items={a.dependencies} />, false],
    ['Impacted areas', <Statements key="ia" items={a.impactedAreas} />, false],
    ['Regression risks', <Statements key="rr" items={a.regressionRisks} />, false],
    ['Gaps and conflicts', <ul key="g" className="statements">{a.conflicts.map((c, i) => <li key={i}><span className="text-inline">{c.description}</span>{c.suggestedResolution && <div className="muted small">Suggested: {c.suggestedResolution}</div>} <Refs refs={c.sourceRefs} /></li>)}{!a.conflicts.length && <li className="muted">No conflicts recorded.</li>}</ul>],
    ['Assumptions', <Statements key="as" items={a.assumptions} />],
    ['Unknowns', <Statements key="u" items={a.unknowns} />],
    ['Related context', <List key="rc" items={a.relatedContext.map((r) => `#${r.workItemId} (${r.relevance}): ${r.summary}`)} />, false],
    ['Existing coverage assessment', <List key="ec" items={a.existingCoverage.map((c) => `${c.testCaseId} ${c.title} [${c.relationship}] covers ${c.coversScenarioIds.join(', ') || 'nothing explicit'}: ${c.assessment}`)} />, false],
    ['Suite candidates', <List key="sc" items={a.suiteCandidates.map((c) => `${c.suiteId} ${c.name} (${c.confidence}): ${c.rationale}`)} />, false],
    ['Retrieval notes', <List key="rn" items={a.retrievalNotes} />, false],
  ];
  return <>
    <KV rows={[['Root', `${a.rootId} (rev ${a.rootRevision ?? '?'})`], ['Type', a.rootType], ['Application', a.product]]} />
    <Section title="Summary"><Text value={a.summary} /></Section>
    {sections.map(([t, body, open]) => <Section key={t} title={t} defaultOpen={open ?? true}>{body}</Section>)}
  </>;
}

function Clarifications({ ws, reload }: { ws: WorkspaceView | null; reload: () => void }) {
  const { storyId, runId, bump } = useApp();
  const [text, setText] = useState('');
  const [relatesTo, setRelatesTo] = useState('');
  const act = useAction();
  if (!ws) return <Section title="Clarifications"><p className="muted">Clarifications are recorded in the review workspace, which exists once test cases are generated and the workspace is created (Generate Test Cases tab). They never change the source data.</p></Section>;
  const add = () => act.run(async () => {
    await post(`${runUrl(storyId!, runId!)}/workspace/clarifications`, { expectedRevision: ws.workspace.revision, text, relatesTo: relatesTo.trim() || null });
    setText(''); setRelatesTo(''); reload(); bump();
  });
  return (
    <Section title="Clarifications" count={ws.workspace.clarifications.length} testId="clarifications">
      <p className="muted small">Recorded answers and decisions, kept separate from the read-only source data and audited.</p>
      <ul className="comments">{ws.workspace.clarifications.map((c) => <li key={c.clarificationId}><div className="muted small">{c.clarificationId} · {c.by} · {new Date(c.at).toLocaleString()}{c.relatesTo ? ` · relates to ${c.relatesTo}` : ''}</div><Text value={c.text} /></li>)}</ul>
      <textarea value={text} onChange={(e) => setText(e.target.value)} maxLength={4000} rows={3} placeholder="Clarification" aria-label="Clarification text" />
      <div className="row"><input value={relatesTo} onChange={(e) => setRelatesTo(e.target.value)} placeholder="Relates to (REQ-001, SCN-01, TC-001, RV-01; optional)" maxLength={20} aria-label="Relates to" />
        <button onClick={() => void add()} disabled={act.busy || text.trim().length < 3}>Record clarification</button></div>
      <ErrorBox error={act.error} onDismiss={act.clear} />
    </Section>
  );
}
