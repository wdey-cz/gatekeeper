import { useEffect, useMemo, useState } from 'react';
import { get, post, put, runUrl, type Hierarchy, type Overview, type Plan, type PublicationResults, type PublicationSummary, type Suite, type WorkspaceView } from '../api';
import { useApp, JobPanel } from '../App';
import { Badge, Empty, ErrorBox, fmtTime, KV, List, Notice, Section, Spinner, Status, useAction, useLoad } from '../components';
import { useWorkspace } from './GenerateTab';

type Mode = 'existing' | 'new';
const isStatic = (s: Suite) => s.suiteType.toLowerCase() === 'statictestsuite';

export function PublishTab() {
  const { storyId, runId, settings, startJob, activeJob, version, bump } = useApp();
  const ws = useWorkspace();
  const overview = useLoad(storyId && runId ? () => get<Overview>(runUrl(storyId, runId)) : null, [storyId, runId]);
  const pubs = useLoad(storyId ? () => get<PublicationSummary[]>(`/api/stories/${storyId}/publications`) : null, [storyId, version]);
  const [hierarchy, setHierarchy] = useState<Hierarchy | null>(null);
  const hAct = useAction();
  const act = useAction();
  const [mode, setMode] = useState<Mode>('existing');
  const [suite, setSuite] = useState<number | null>(null);
  const [parent, setParent] = useState<number | null>(null);
  const [newName, setNewName] = useState('');
  const [configs, setConfigs] = useState('');
  const [preview, setPreview] = useState<{ plan: Plan; planSha256: string } | null>(null);
  const [openPub, setOpenPub] = useState<string | null>(null);
  const view = ws.data && ws.data.workspace ? (ws.data as WorkspaceView) : null;
  const ado = settings?.ado ?? null;
  const writesEnabled = Boolean(ado?.writesEnabled);

  // Saved destination preference pre-fills the form.
  useEffect(() => {
    const d = view?.workspace.publicationDestination;
    if (!d) return;
    if (d.newSuiteName) { setMode('new'); setNewName(d.newSuiteName); setParent(typeof d.parentSuite === 'number' ? d.parentSuite : null); }
    else { setMode('existing'); setSuite(typeof d.suite === 'number' ? d.suite : null); }
    setConfigs((d.configurationIds ?? []).join(', '));
  }, [view?.workspace.publicationDestination]); // eslint-disable-line react-hooks/exhaustive-deps

  if (ws.loading && !ws.data) return <Spinner />;
  if (ws.error) return <ErrorBox error={ws.error} />;
  if (!view) return <Empty>Publication starts from approved cases in a review workspace. Create it in the Generate tab.</Empty>;
  if (!ado) return <Notice tone="warn">{settings?.adoError ?? 'Azure DevOps is not configured.'}</Notice>;

  const approved = view.workspace.cases.filter((c) => c.state === 'Approved').length;
  const app = overview.data?.story?.product ?? null;
  const area = overview.data?.story?.functionalArea ?? null;
  const configurationIds = configs.split(',').map((x) => Number(x.trim())).filter((n) => Number.isInteger(n) && n > 0);
  const destination = mode === 'existing'
    ? { ...(suite ? { suite } : {}), ...(configurationIds.length ? { configurationIds } : {}) }
    : { newSuiteName: newName.trim(), ...(parent ? { parentSuite: parent } : {}), ...(configurationIds.length ? { configurationIds } : {}) };

  const loadSuites = () => hAct.run(async () => setHierarchy(await get<Hierarchy>('/api/ado/hierarchy')));
  const saveDestination = () => act.run(async () => { ws.setData(await put<WorkspaceView>(`${runUrl(storyId!, runId!)}/workspace/destination`, { expectedRevision: view.workspace.revision, destination })); });
  const buildPreview = () => act.run(async () => {
    let v = view;
    if (JSON.stringify(view.workspace.publicationDestination ?? {}) !== JSON.stringify(destination)) {
      v = await put<WorkspaceView>(`${runUrl(storyId!, runId!)}/workspace/destination`, { expectedRevision: view.workspace.revision, destination });
      ws.setData(v);
    }
    const p = await post<{ plan: Plan; planSha256: string }>(`/api/stories/${storyId}/publications/preview`, { runId });
    setPreview(p); setOpenPub(p.plan.publicationId); bump();
  });

  return (
    <div className="stack" data-testid="publish">
      {!writesEnabled && <Notice tone="info">Read-only: ADO_ALLOW_WRITES is not true, so previews work but publication is disabled. Only the user can change this, in .env.</Notice>}
      {!ado.patConfigured && <Notice tone="warn">ADO_PAT is not configured; suite lookup, preview and publication are unavailable.</Notice>}
      <div className="muted small">{approved} approved case(s) in workspace revision {view.workspace.revision}. Only approved revisions are published.</div>

      <Section title="Destination" testId="destination">
        <KV rows={[
          ['Organization', ado.organization], ['Project', ado.project],
          ['Test plan', <>{ado.planName} <span className="muted">(plan ID {ado.planId})</span></>],
          ['Application (from story)', app ?? <span className="warn">unknown: the story has no application</span>],
          ['Functional area (from story)', area],
          ['Work item defaults', <>State <strong>Design</strong>, Automation status <strong>Not Automated</strong> <span className="muted small">(confirmed against observed conventions in the preview)</span></>],
        ]} />
        <div className="row">
          <label className="check"><input type="radio" name="mode" checked={mode === 'existing'} onChange={() => setMode('existing')} />Existing suite</label>
          <label className="check"><input type="radio" name="mode" checked={mode === 'new'} onChange={() => setMode('new')} />Propose a new static suite</label>
          <button className="secondary small" onClick={() => void loadSuites()} disabled={hAct.busy || !ado.patConfigured} data-testid="load-suites">{hierarchy ? 'Reload suites' : 'Load suite tree'}</button>
        </div>
        <ErrorBox error={hAct.error} onDismiss={hAct.clear} />
        {mode === 'existing' && <p className="small">Selected suite: {suite ? <code>{suite}</code> : <span className="muted">none — the preview suggests one from the application and functional area</span>}</p>}
        {mode === 'new' && <div className="row">
          <label>New suite name<input value={newName} onChange={(e) => setNewName(e.target.value)} maxLength={256} data-testid="new-suite-name" /></label>
          <p className="small">Parent: {parent ? <code>{parent}</code> : <span className="muted">the application suite (static suite named after the story's product, directly under the root suite) by default</span>}</p>
        </div>}
        <label>Configurations<input value={configs} onChange={(e) => setConfigs(e.target.value)} placeholder="Empty = inherit the suite's configurations" /></label>
        {hierarchy && <SuiteTree h={hierarchy} selected={mode === 'existing' ? suite : parent} onSelect={(id) => (mode === 'existing' ? setSuite(id) : setParent(id))} />}
        <div className="toolbar">
          <button className="secondary" onClick={() => void saveDestination()} disabled={act.busy || (mode === 'new' && !newName.trim())}>Save destination</button>
          <button onClick={() => void buildPreview()} disabled={act.busy || !ado.patConfigured || (mode === 'new' && !newName.trim())} data-testid="preview">Preview publication</button>
          <span className="muted small">Preview is read-only: it resolves the destination live and writes nothing to Azure DevOps.</span>
        </div>
        <ErrorBox error={act.error} onDismiss={act.clear} />
      </Section>

      {activeJob && activeJob.kind === 'publish' && activeJob.storyId === storyId && <JobPanel job={activeJob} />}
      {openPub && <PublicationView key={`${openPub}-${version}`} storyId={storyId!} publicationId={openPub} fresh={preview?.plan.publicationId === openPub ? preview : null} writesEnabled={writesEnabled} onApply={(sha) => startJob(`/api/stories/${storyId}/publications/${openPub}/apply`, { planSha256: sha, confirm: true })} />}

      <Section title="Publications" count={pubs.data?.length ?? 0} defaultOpen={!openPub}>
        {pubs.data?.length ? <table className="table compact"><thead><tr><th>Publication</th><th>Created</th><th>Run</th><th>Cases</th><th>Blockers</th><th>Status</th><th>Suite</th><th /></tr></thead>
          <tbody>{pubs.data.map((p) => <tr key={p.publicationId}><td className="mono">{p.publicationId}</td><td>{fmtTime(p.createdAt)}</td><td className="mono">{p.generationRunId}</td><td>{p.cases}</td><td>{p.blockers ?? '—'}</td><td><Status value={p.status} /></td><td>{p.suite?.path ?? '—'}</td><td><button className="small secondary" onClick={() => setOpenPub(p.publicationId)}>Open</button></td></tr>)}</tbody></table>
          : <span className="muted">No publications yet.</span>}
      </Section>
    </div>
  );
}

function SuiteTree({ h, selected, onSelect }: { h: Hierarchy; selected: number | null; onSelect: (id: number) => void }) {
  const [filter, setFilter] = useState('');
  const shown = useMemo(() => h.suites.filter((s) => !filter || s.path.toLowerCase().includes(filter.toLowerCase())).sort((a, b) => a.path.localeCompare(b.path)), [h, filter]);
  return (
    <div className="tree" data-testid="suite-tree">
      <div className="row"><strong>{h.plan.name}</strong> <span className="muted small">plan {h.plan.id} · {h.organization}/{h.project}</span>
        <input type="search" value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filter suites" aria-label="Filter suites" /></div>
      {h.warnings.length > 0 && <List items={h.warnings} />}
      <ul>{shown.map((s) => (
        <li key={s.id} style={{ paddingLeft: `${s.depth * 1.1}rem` }}>
          <label className={isStatic(s) ? 'check' : 'check disabled'} title={isStatic(s) ? '' : 'Only static suites can receive cases'}>
            <input type="radio" name="suite" disabled={!isStatic(s)} checked={selected === s.id} onChange={() => onSelect(s.id)} data-testid={`suite-${s.id}`} />
            {s.name} <span className="muted small">#{s.id}</span> {!isStatic(s) && <Badge>{s.suiteType}</Badge>}
          </label>
        </li>))}
      </ul>
    </div>
  );
}

function PublicationView({ storyId, publicationId, fresh, writesEnabled, onApply }: { storyId: number; publicationId: string; fresh: { plan: Plan; planSha256: string } | null; writesEnabled: boolean; onApply: (sha: string) => Promise<unknown> }) {
  const { settings, bump } = useApp();
  const data = useLoad(() => get<{ plan: Plan; planSha256: string; approval: { approvedBy: string; approvedAt: string; planSha256: string; approvedExtendIds: number[]; approvedReuseLinkIds: number[]; approvedSuiteCreation: boolean } | null; results: PublicationResults | null }>(`/api/stories/${storyId}/publications/${publicationId}`), [publicationId]);
  const act = useAction();
  const [extendIds, setExtendIds] = useState<number[]>([]);
  const [linkIds, setLinkIds] = useState<number[]>([]);
  const [suiteCreation, setSuiteCreation] = useState(false);
  const [confirmText, setConfirmText] = useState('');
  const d = data.data ?? (fresh ? { ...fresh, approval: null, results: null } : null);
  if (data.loading && !d) return <Spinner />;
  if (data.error && !d) return <ErrorBox error={data.error} />;
  if (!d) return null;
  const { plan, approval, results } = d;
  const dest = plan.destination;
  const blocked = plan.blockers.length > 0;
  const approvedMatch = approval && approval.planSha256 === d.planSha256;
  const extendCandidates = plan.cases.filter((c) => c.action === 'extend' && c.extend).map((c) => c.extend!.adoTestCaseId);
  const linkCandidates = plan.cases.filter((c) => c.relationship.status === 'needs-approval').flatMap((c) => c.adoTestCaseIds);
  const toggle = (list: number[], set: (x: number[]) => void, id: number) => set(list.includes(id) ? list.filter((x) => x !== id) : [...list, id]);

  const approve = () => act.run(async () => {
    await post(`/api/stories/${storyId}/publications/${publicationId}/approve`, { planSha256: d.planSha256, extendIds, reuseLinkIds: linkIds, suiteCreation });
    data.reload(); bump();
  });
  const apply = () => act.run(async () => { await onApply(d.planSha256); setConfirmText(''); });

  return (
    <Section title={`Publication ${publicationId}`} testId="publication">
      {blocked && <Notice tone="bad">Blocked — this plan cannot be approved or applied:<List items={plan.blockers.map((b) => `${b.code}${b.localCaseId ? ` (${b.localCaseId})` : ''}: ${b.message}`)} /></Notice>}
      {plan.warnings.length > 0 && <Notice tone="warn"><List items={plan.warnings} /></Notice>}
      <div className="grid2">
        <div>
          <h3>Resolved destination (IDs)</h3>
          <KV rows={[
            ['Plan ID', dest.planId], ['Root suite ID', dest.rootSuiteId], ['Parent suite ID', dest.parentSuite?.id ?? null],
            ['Target suite ID', dest.suite?.id ?? (dest.proposedSuite ? 'new (created on apply)' : null)],
            ['Configuration IDs', `${dest.configuration.ids.join(', ') || '—'} (${dest.configuration.mode})`],
          ]} />
        </div>
        <div>
          <h3>Names</h3>
          <KV rows={[
            ['Organization / project', `${dest.organization} / ${dest.project}`], ['Plan', dest.planName], ['Application', dest.application],
            ['Parent suite', dest.parentSuite?.path ?? null], ['Target suite', dest.suite?.path ?? (dest.proposedSuite ? `${dest.proposedSuite.parentPath}/${dest.proposedSuite.name} (proposed)` : null)],
            ['Chosen by', `${dest.source}: ${dest.rationale}`],
          ]} />
        </div>
      </div>
      <KV rows={[
        ['Story', `${plan.storyId} · ${plan.story.title ?? ''} · analysed rev ${plan.story.analysedRevision ?? '?'}, live rev ${plan.story.liveRevision ?? '?'}${plan.story.reassessedRevision ? `, reassessed rev ${plan.story.reassessedRevision}` : ''}`],
        ['Writes', `${plan.writes.createWorkItems} create, ${plan.writes.extendWorkItems} extend, ${plan.writes.links} link, ${plan.writes.suiteAssignments} suite assignment${plan.writes.suiteCreation ? ', 1 suite creation' : ''}`],
        ['Story link', plan.conventions.relationship.rel ? `${plan.conventions.relationship.rel} (${plan.conventions.relationship.source === 'default' ? 'default from GATEKEEPER_DEFAULT_LINK_TYPE; no clear convention observed' : 'observed convention'})` : 'none: cases cannot be linked'],
        ['Observed field conventions', Object.entries(plan.conventions.values).map(([k, v]) => `${k}: ${v.map((x) => `${x.value} (${x.count})`).join(', ')}`).join(' · ') || '—'],
        ['Plan SHA-256', <code className="small" key="h">{d.planSha256}</code>],
      ]} />
      <table className="table" data-testid="preview-table">
        <thead><tr><th>Case</th><th>Title</th><th>Action</th><th>ADO IDs</th><th>Story link</th><th>Suite</th><th>Notes</th>{results && <><th>Outcome</th><th>Points</th><th>Verification</th></>}</tr></thead>
        <tbody>{plan.cases.map((c) => {
          const r = results?.cases.find((x) => x.localCaseId === c.localCaseId);
          return (<tr key={c.localCaseId}>
            <td className="mono">{c.localCaseId} <span className="muted small">r{c.caseRevision}</span></td><td>{c.title}</td><td><Badge tone={c.action === 'extend' ? 'warn' : 'info'}>{c.action}</Badge></td>
            <td>{(r?.adoTestCaseIds.length ? r.adoTestCaseIds : c.adoTestCaseIds).join(', ') || '—'}</td>
            <td>{c.relationship.status}{c.relationship.rel ? ` (${c.relationship.rel})` : ''}</td><td>{c.suiteAssignment}</td>
            <td className="small">{c.notes.join('; ')}{c.extend && <details><summary>Step changes</summary><div className="grid2 small"><ol>{c.extend.before.map((s, i) => <li key={i}>{s.action} → {s.expectedResult}</li>)}</ol><ol>{c.extend.after.map((s, i) => <li key={i}>{s.action} → {s.expectedResult}</li>)}</ol></div></details>}</td>
            {results && <><td><Status value={r?.outcome ?? 'pending'} />{r?.messages.length ? <div className="small muted">{r.messages.join('; ')}</div> : null}</td><td>{r?.testPointIds.join(', ') || '—'}</td><td><Status value={r?.verification ?? 'pending'} /></td></>}
          </tr>);
        })}</tbody>
      </table>
      {plan.excluded.length + plan.notIncluded.length > 0 && <details><summary className="small">Not published ({plan.excluded.length + plan.notIncluded.length})</summary><List items={[...plan.excluded.map((e) => `${e.localCaseId}: excluded — ${e.reason}`), ...plan.notIncluded.map((e) => `${e.localCaseId}: ${e.state} — ${e.reason}`)]} /></details>}

      {results && <div className="stack" data-testid="publication-results">
        <h3>Results <Status value={results.cancelled ? 'cancelled' : results.status} /></h3>
        {results.cancelled && <Notice tone="warn">Cancelled by the user. Changes confirmed before cancellation are kept and recorded in the registry; nothing was undone.</Notice>}
        <KV rows={[['Suite', results.suite.id ? `${results.suite.path} (ID ${results.suite.id})${results.suite.created ? ', created' : ''}` : results.suite.status], ['Updated', fmtTime(results.updatedAt)], ['Attempts', results.attempts.map((a) => `${fmtTime(a.at)} ${a.status}`).join(' · ')]]} />
        {results.errors.length > 0 && <Notice tone="bad"><List items={results.errors} /></Notice>}
        {results.securityFindings.length > 0 && <Notice tone="bad">Security findings: <List items={results.securityFindings} /></Notice>}
        {results.status !== 'complete' && <p className="small">Retry resumes this publication: confirmed operations are reconciled from the registry and markers and are not repeated.</p>}
      </div>}

      {!blocked && <div className="stack">
        <h3>Approve the plan</h3>
        {approvedMatch ? <Notice tone="ok">Approved by {approval!.approvedBy} at {fmtTime(approval!.approvedAt)}{approval!.approvedExtendIds.length ? `; extend ${approval!.approvedExtendIds.join(', ')}` : ''}{approval!.approvedReuseLinkIds.length ? `; link ${approval!.approvedReuseLinkIds.join(', ')}` : ''}{approval!.approvedSuiteCreation ? '; suite creation' : ''}.</Notice> : <>
          {extendCandidates.length > 0 && <div><strong className="small">Allow modifying existing cases (extend):</strong> {extendCandidates.map((id) => <label key={id} className="check"><input type="checkbox" checked={extendIds.includes(id)} onChange={() => toggle(extendIds, setExtendIds, id)} />{id}</label>)}</div>}
          {linkCandidates.length > 0 && <div><strong className="small">Allow linking existing cases to the story:</strong> {linkCandidates.map((id) => <label key={id} className="check"><input type="checkbox" checked={linkIds.includes(id)} onChange={() => toggle(linkIds, setLinkIds, id)} />{id}</label>)}</div>}
          {plan.writes.suiteCreation && <label className="check"><input type="checkbox" checked={suiteCreation} onChange={(e) => setSuiteCreation(e.target.checked)} />Allow creating the proposed suite</label>}
          <div><button onClick={() => void approve()} disabled={act.busy || !settings?.actorAuthorized} data-testid="approve-plan" title={settings?.actorAuthorized ? '' : 'Only authorized reviewers can approve a publication plan'}>Approve this plan</button></div>
        </>}

        <h3>Publish approved cases</h3>
        {!writesEnabled ? <Notice tone="info">Publication is disabled: ADO writes are off (read-only mode).</Notice> : !approvedMatch ? <p className="muted small">Approve the plan first.</p> : (
          <div className="confirm" data-testid="confirm-box">
            <p>This writes to Azure DevOps <strong>{dest.organization}/{dest.project}</strong>, plan <strong>{dest.planName}</strong> ({dest.planId}), suite <strong>{dest.suite?.path ?? dest.proposedSuite?.name}</strong>. Writes are permanent; nothing is rolled back automatically.</p>
            <label>Type the publication ID <code>{publicationId}</code> to confirm<input value={confirmText} onChange={(e) => setConfirmText(e.target.value)} data-testid="confirm-input" autoComplete="off" /></label>
            <button className="danger" onClick={() => void apply()} disabled={act.busy || confirmText !== publicationId} data-testid="publish-button">{results && results.status !== 'complete' ? 'Retry publication' : 'Publish approved cases'}</button>
          </div>)}
      </div>}
      <ErrorBox error={act.error} onDismiss={act.clear} />
    </Section>
  );
}
