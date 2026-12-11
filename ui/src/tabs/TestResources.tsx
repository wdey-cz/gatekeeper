import { useState } from 'react';
import {
  DOCUMENT_ATTRIBUTION, get, post, put, resourcesUrl, runUrl, SUITE_ATTRIBUTION, type DocumentPreviewView, type DocumentSourceView, type FrozenResource, type ResourceItem,
  type ResourceStage, type ResourcesView, type RunResourcesView, type SuiteDiscoveryView, type SuitePreviewView,
} from '../api';
import { useApp } from '../App';
import { Badge, Empty, ErrorBox, KV, Notice, Section, Spinner, Status, Text, useAction, useLoad } from '../components';

/**
 * Milestone R.8B-B1: the story's shared supplementary resources (one collection for Analyze, Generate and
 * Execute). Every rule (content checks, limits, review, selection, stage applicability) is the backend's;
 * this component only renders the service's view and sends explicit user actions. Text is rendered as
 * React text nodes. Current resources (used by new runs) are always shown apart from a run's frozen snapshot.
 */

const STAGE_LABEL: Record<ResourceStage, string> = {
  analysis: 'Analysis', generation: 'Generation', review: 'Independent review', 'execution-planning': 'Execution planning',
};
const TYPE_LABEL: Record<string, string> = { 'manual-instruction': 'Manual instruction', 'project-knowledge': 'Project knowledge reference', 'ado-suite': 'Existing ADO test suite', 'external-document': 'External document' };
const FORMAT_LABEL: Record<string, string> = { txt: 'Text', markdown: 'Markdown', pdf: 'PDF', docx: 'Word (DOCX)', xlsx: 'Excel (XLSX)' };
/** One line naming where a document came from (recorded provenance only; nothing is contacted to show it). */
const documentOrigin = (s: DocumentSourceView): string => s.kind === 'upload'
  ? `uploaded file ${s.fileName} (${s.bytes} bytes, SHA-256 ${short(s.fileSha256)}), imported ${new Date(s.importedAt).toLocaleString()}`
  : `Azure DevOps Wiki ${s.wikiName}, page ${s.pageId} (${s.pagePath})${s.version ? `, version ${s.version}` : ''}, retrieved ${new Date(s.retrievedAt).toLocaleString()}`;
/** Generation and independent review share one evidence set, so they are one choice. */
const CHOICES: Array<{ key: string; label: string; stages: ResourceStage[] }> = [
  { key: 'analysis', label: 'Analysis', stages: ['analysis'] },
  { key: 'design', label: 'Generation and independent review (shared evidence; includes repair)', stages: ['generation', 'review'] },
  { key: 'execution-planning', label: 'Execution planning', stages: ['execution-planning'] },
];
const stagesText = (s: ResourceStage[]) => s.map((x) => STAGE_LABEL[x]).join(', ');
const short = (h: string) => h.slice(0, 12);

interface Draft { type: string; title: string; text: string; knowledgePath: string; choices: Set<string> }
const emptyDraft = (): Draft => ({ type: 'manual-instruction', title: '', text: '', knowledgePath: '', choices: new Set(['design']) });
const draftOf = (r: ResourceItem): Draft => ({
  type: r.type, title: r.title, text: r.content?.text ?? '', knowledgePath: r.content?.path ?? '',
  choices: new Set(CHOICES.filter((c) => c.stages.every((s) => r.stages.includes(s))).map((c) => c.key)),
});

export function TestResources({ context }: { context: 'analyze' | 'generate' }) {
  const { storyId, runId, settings, version } = useApp();
  // Keyed by story: a story change remounts the section so no other story's resources stay visible.
  if (!storyId) return null;
  return <TestResourcesBody key={`${storyId}`} storyId={storyId} runId={runId} context={context} canReview={Boolean(settings?.actorAuthorized)} version={version} />;
}

function TestResourcesBody({ storyId, runId, context, canReview, version }: { storyId: number; runId: string | null; context: string; canReview: boolean; version: number }) {
  const view = useLoad(() => get<ResourcesView>(resourcesUrl(storyId)), [storyId, version]);
  const act = useAction();
  const [editing, setEditing] = useState<string | 'new' | null>(null);
  const v = view.data;
  const refresh = (next: ResourcesView) => { view.setData(next); };

  const doAction = (r: ResourceItem, action: 'accept' | 'reject' | 'select' | 'deselect' | 'retire') => act.run(async () => {
    const base = { expectedRevision: v!.revision };
    let payload: Record<string, unknown> = base;
    if (action === 'accept') payload = { ...base, expectedResourceRevision: r.currentRevision, expectedContentSha256: r.contentSha256 };
    if (action === 'reject' || action === 'retire') {
      const reason = window.prompt(`Reason for ${action === 'reject' ? 'rejecting' : 'retiring'} ${r.resourceId} (at least ${v!.limits.minReasonChars} characters):`, '') ?? '';
      if (!reason.trim()) return;
      payload = action === 'reject' ? { ...base, expectedResourceRevision: r.currentRevision, reason } : { ...base, reason };
    }
    refresh(await post<ResourcesView>(`${resourcesUrl(storyId)}/${r.resourceId}/${action}`, payload));
  });

  return (
    <Section title="Test resources" count={v ? v.resources.filter((r) => r.status !== 'retired').length : undefined} testId={`test-resources-${context}`} defaultOpen={false}>
      <p className="muted small">
        Supplementary context for this story, shared by Analyze, Generate and Execute. A resource reaches a Claude session only after an authorized
        reviewer accepts its exact revision and someone selects it; it is frozen into each new run. It is untrusted context: it never changes the
        story, its acceptance criteria, discovery, destinations or tools, never authorizes a write and never counts as coverage.
      </p>
      <ErrorBox error={view.error} />
      <ErrorBox error={act.error} onDismiss={act.clear} />
      {view.loading && !v && <Spinner />}
      {v && <>
        <h4>Current resources (used by new runs)</h4>
        {v.resources.length === 0 && <Empty>No resources for this story. Runs use the built-in project knowledge only.</Empty>}
        {v.resources.length > 0 && (
          <table className="table compact" data-testid="res-table">
            <thead><tr><th>ID</th><th>Title</th><th>Type</th><th>Stages</th><th>Revision</th><th>Status</th><th>Used by new runs</th><th /></tr></thead>
            <tbody>{v.resources.map((r) => (
              <tr key={r.resourceId} data-testid={`res-row-${r.resourceId}`}>
                <td className="mono">{r.resourceId}</td>
                <td>{r.title}{r.content?.type === 'project-knowledge' && <div className="muted small mono">{r.content.path}</div>}
                  {r.content?.type === 'ado-suite' && r.content.source && <div className="muted small" data-testid={`res-suite-${r.resourceId}`}>Suite {r.content.source.suiteId} ({r.content.source.suitePath}) · {r.content.cases?.length ?? 0} case(s) · retrieved {new Date(r.content.retrievedAt ?? '').toLocaleString()}</div>}
                  {r.content?.type === 'external-document' && r.content.document && r.content.documentSource && <div className="muted small" data-testid={`res-doc-${r.resourceId}`}>{FORMAT_LABEL[r.content.document.format] ?? r.content.document.format} · {r.content.document.name} · {r.content.documentSource.kind === 'upload' ? 'uploaded file' : `Wiki page ${r.content.documentSource.pageId}`}</div>}</td>
                <td>{TYPE_LABEL[r.type] ?? r.type}</td>
                <td className="small">{stagesText(r.stages)}</td>
                <td className="mono">r{r.currentRevision}</td>
                <td data-testid={`res-status-${r.resourceId}`}><Status value={r.status} />{r.selected && <Badge tone="info">selected</Badge>}{r.selfReviewed && <Badge tone="warn" title="The reviewer also wrote this revision">self-reviewed</Badge>}</td>
                <td data-testid={`res-effective-${r.resourceId}`}>{r.effective ? <Badge tone="ok">yes</Badge> : <span className="muted small">{r.notEffectiveReason}</span>}</td>
                <td className="actions">
                  {r.status !== 'retired' && <button className="small secondary" onClick={() => setEditing(r.resourceId)} disabled={act.busy} data-testid={`res-edit-${r.resourceId}`}>Edit</button>}
                  {r.status === 'draft' && <button className="small" onClick={() => void doAction(r, 'accept')} disabled={act.busy || !canReview} title={canReview ? 'Accept this exact revision' : 'Only an authorized reviewer can accept'} data-testid={`res-accept-${r.resourceId}`}>Accept r{r.currentRevision}</button>}
                  {(r.status === 'draft' || r.status === 'accepted') && <button className="small secondary" onClick={() => void doAction(r, 'reject')} disabled={act.busy || !canReview} data-testid={`res-reject-${r.resourceId}`}>Reject</button>}
                  {r.status === 'accepted' && !r.selected && <button className="small" onClick={() => void doAction(r, 'select')} disabled={act.busy} data-testid={`res-select-${r.resourceId}`}>Select</button>}
                  {r.selected && <button className="small secondary" onClick={() => void doAction(r, 'deselect')} disabled={act.busy} data-testid={`res-deselect-${r.resourceId}`}>Deselect</button>}
                  {r.status !== 'retired' && <button className="small secondary" onClick={() => void doAction(r, 'retire')} disabled={act.busy} data-testid={`res-retire-${r.resourceId}`}>Retire</button>}
                </td>
              </tr>))}
            </tbody>
          </table>)}
        {v.resources.filter((r) => r.content?.type === 'manual-instruction' && r.status !== 'retired').map((r) => (
          <details key={r.resourceId} className="resource-text" data-testid={`res-text-${r.resourceId}`}>
            <summary className="small">{r.resourceId} r{r.currentRevision} text{r.review ? ` · ${r.review.decision} by ${r.review.by}` : ''}</summary>
            <Text value={r.content?.text ?? ''} />
          </details>))}
        {v.resources.filter((r) => r.content?.type === 'ado-suite' && r.status !== 'retired').map((r) => (
          <details key={r.resourceId} className="resource-text" data-testid={`res-suite-text-${r.resourceId}`}>
            <summary className="small">{r.resourceId} r{r.currentRevision} retrieved suite content{r.review ? ` · ${r.review.decision} by ${r.review.by}` : ''}</summary>
            <Notice tone="info">{SUITE_ATTRIBUTION}</Notice>
            {r.content?.source && <KV rows={[
              ['Source', `${r.content.source.organization} / ${r.content.source.project} · test plan ${r.content.source.planId} (${r.content.source.planName})`],
              ['Suite', `${r.content.source.suiteId} · ${r.content.source.suitePath} (${r.content.source.suiteType})`],
              ['Retrieved', new Date(r.content.retrievedAt ?? '').toLocaleString()],
              ['Test cases', (r.content.cases ?? []).map((c) => `${c.testCaseId} rev ${c.revision}`).join(', ')],
              ['Size', `${r.content.chars ?? 0} characters`],
            ]} />}
            {(r.content?.cases ?? []).some((c) => c.notes.length > 0) && <Notice tone="warn">Retrieval notes: {(r.content?.cases ?? []).flatMap((c) => c.notes.map((n) => `${c.testCaseId}: ${n}`)).join(' · ')}</Notice>}
            <Text value={r.content?.text ?? ''} />
          </details>))}
        {v.resources.filter((r) => r.content?.type === 'external-document' && r.status !== 'retired').map((r) => (
          <details key={r.resourceId} className="resource-text" data-testid={`res-doc-text-${r.resourceId}`}>
            <summary className="small">{r.resourceId} r{r.currentRevision} imported document{r.review ? ` · ${r.review.decision} by ${r.review.by}` : ''}</summary>
            <Notice tone="info">{DOCUMENT_ATTRIBUTION}</Notice>
            {r.content?.document && r.content.documentSource && <KV rows={[
              ['Document', `${r.content.document.name} · ${FORMAT_LABEL[r.content.document.format] ?? r.content.document.format}`],
              ['Source', documentOrigin(r.content.documentSource)],
              ['Reader', <span key="r" className="mono">{r.content.document.reader}</span>],
              ['Size', `${r.content.chars ?? 0} characters (the whole document; nothing was selected, summarized or truncated)`],
            ]} />}
            {(r.content?.notes ?? []).length > 0 && <Notice tone="warn">Reading notes: {(r.content?.notes ?? []).join(' · ')}</Notice>}
            <Text value={r.content?.text ?? ''} />
          </details>))}
        <div className="muted small" data-testid="res-totals">
          Selected and accepted per stage: {v.stages.map((s) => `${STAGE_LABEL[s]} ${v.stageTotals[s].selected}/${v.limits.maxSelectedPerStage} (${v.stageTotals[s].chars} of ${v.limits.maxStageChars} characters)`).join(' · ')}
        </div>
        {!canReview && <Notice tone="info">You are not an authorized reviewer (SM1_AUTHORIZED_REVIEWERS), so you cannot accept or reject resources. When a reviewer allowlist is configured, only listed reviewers can change resources at all.</Notice>}

        {editing === null && <div><button className="secondary" onClick={() => setEditing('new')} disabled={act.busy} data-testid="res-add">Add resource</button></div>}
        {editing !== null && (
          <ResourceForm key={editing} view={v} item={editing === 'new' ? null : v.resources.find((r) => r.resourceId === editing) ?? null}
            onCancel={() => setEditing(null)}
            onSaved={(next) => { refresh(next); setEditing(null); }} storyId={storyId} />)}

        <h4>Built-in project knowledge</h4>
        <p className="muted small">Loaded by the backend from the project profile for these stages in every run; it is not part of the resource collection.</p>
        <table className="table compact" data-testid="res-builtin">
          <thead><tr><th>File</th><th>Stages</th><th>Size</th><th>SHA-256</th></tr></thead>
          <tbody>{v.builtInKnowledge.map((k) => <tr key={k.path}><td className="mono">{k.path}</td><td className="small">{stagesText(k.stages)}</td><td>{k.bytes} bytes</td><td className="mono">{short(k.sha256)}</td></tr>)}</tbody>
        </table>
        <p className="muted small" data-testid="res-planned">
          {v.plannedTypes.length > 0 && <>Planned, not yet available: {v.plannedTypes.map((t) => `${t.label} (${t.milestone})`).join(', ')}. </>}
          Nothing is fetched unless you ask: an existing Azure DevOps test suite of the configured plan is read only when you look it up or retrieve its cases, and an Azure DevOps Wiki page only when you retrieve it. Links are never followed.
          {(v.documentSources ?? []).filter((s) => !s.available).map((s) => <span key={s.source} data-testid={`res-doc-unavailable-${s.source}`}> {s.label}: {s.reason}</span>)}
        </p>
      </>}
      {runId && <RunSnapshot key={`${storyId}:${runId}`} storyId={storyId} runId={runId} />}
    </Section>
  );
}

function ResourceForm({ view, item, storyId, onCancel, onSaved }: { view: ResourcesView; item: ResourceItem | null; storyId: number; onCancel: () => void; onSaved: (v: ResourcesView) => void }) {
  const [d, setD] = useState<Draft>(item ? draftOf(item) : emptyDraft());
  const act = useAction();
  const knowledge = view.availableKnowledge.find((k) => k.path === d.knowledgePath) ?? null;
  const disabledChoice = (c: (typeof CHOICES)[number]) => d.type === 'project-knowledge' && Boolean(knowledge) && c.stages.some((s) => knowledge!.builtInStages.includes(s));
  const stages = CHOICES.filter((c) => d.choices.has(c.key) && !disabledChoice(c)).flatMap((c) => c.stages);
  const isSuite = d.type === 'ado-suite';
  // Suite resources: a new one always needs a reviewed preview; an existing one either keeps its content
  // (title and stages only) or is explicitly refreshed from Azure DevOps, which needs a new reviewed preview.
  const [suite, setSuite] = useState<SuiteState>(() => suiteStateOf(item));
  const suiteReady = suite.preview?.storable === true && Boolean(suite.preview.retrievalSha256);
  const suiteBlocked = isSuite && (!item || suite.refresh) && !suiteReady;
  // R.8B-B3 document resources follow the same pattern: a new one needs a reviewed preview; an existing one keeps
  // its content (title and stages only) unless the user replaces the file or refreshes the Wiki page.
  const isDoc = d.type === 'external-document';
  const [doc, setDoc] = useState<DocState>(() => docStateOf(item, view));
  const docReady = doc.preview?.storable === true && Boolean(doc.preview.previewSha256);
  const docBlocked = isDoc && (!item || doc.refresh) && !docReady;
  const save = () => act.run(async () => {
    let next: ResourcesView;
    if (isDoc) {
      const send = !item || doc.refresh;
      const hash = doc.preview?.previewSha256 ?? '';
      const document = !send ? null
        : doc.source === 'upload' ? { source: 'upload', name: doc.file!.name, dataBase64: doc.file!.dataBase64, expectedPreviewSha256: hash }
        : item ? { source: 'ado-wiki', expectedPreviewSha256: hash }
        : { source: 'ado-wiki', ...wikiRef(doc), expectedPreviewSha256: hash };
      next = item
        ? await put<ResourcesView>(`${resourcesUrl(storyId)}/${item.resourceId}`, { expectedRevision: view.revision, expectedResourceRevision: item.currentRevision, title: d.title, stages, ...(document ? { document } : {}) })
        : await post<ResourcesView>(resourcesUrl(storyId), { expectedRevision: view.revision, type: d.type, title: d.title, stages, document });
    } else if (isSuite) {
      const ref = (!item || suite.refresh) && suite.preview?.retrievalSha256 ? { caseIds: [...suite.selected].sort((a, b) => a - b), expectedRetrievalSha256: suite.preview.retrievalSha256 } : null;
      next = item
        ? await put<ResourcesView>(`${resourcesUrl(storyId)}/${item.resourceId}`, { expectedRevision: view.revision, expectedResourceRevision: item.currentRevision, title: d.title, stages, ...(ref ? { suite: ref } : {}) })
        : await post<ResourcesView>(resourcesUrl(storyId), { expectedRevision: view.revision, type: d.type, title: d.title, stages, suite: { planId: Number(suite.plan.trim()), suite: suite.ref.trim(), ...ref! } });
    } else {
      const content = d.type === 'manual-instruction' ? { text: d.text } : { knowledgePath: d.knowledgePath };
      next = item
        ? await put<ResourcesView>(`${resourcesUrl(storyId)}/${item.resourceId}`, { expectedRevision: view.revision, expectedResourceRevision: item.currentRevision, title: d.title, stages, ...content })
        : await post<ResourcesView>(resourcesUrl(storyId), { expectedRevision: view.revision, type: d.type, title: d.title, stages, ...content });
    }
    onSaved(next);
  });
  return (
    <div className="stack resource-form" data-testid="res-form">
      <strong>{item ? `Edit ${item.resourceId} (creates revision ${item.currentRevision + 1}, which needs a new review)` : 'Add a resource (a draft until an authorized reviewer accepts it)'}</strong>
      <label>Type{' '}
        <select value={d.type} disabled={Boolean(item)} onChange={(e) => setD({ ...d, type: e.target.value })} aria-label="Resource type" data-testid="res-type">
          {view.types.map((t) => <option key={t} value={t}>{TYPE_LABEL[t] ?? t}</option>)}
        </select>
      </label>
      <input value={d.title} onChange={(e) => setD({ ...d, title: e.target.value })} maxLength={view.limits.maxTitleChars} placeholder="Title" aria-label="Resource title" data-testid="res-title" />
      {isDoc
        ? <DocumentFields view={view} item={item} storyId={storyId} state={doc} setState={setDoc} />
        : isSuite
        ? <SuiteFields view={view} item={item} storyId={storyId} state={suite} setState={setSuite} />
        : d.type === 'manual-instruction'
        ? <>
            <textarea value={d.text} onChange={(e) => setD({ ...d, text: e.target.value })} rows={5} placeholder="Instruction (no credentials or personal data)" aria-label="Instruction text" data-testid="res-text" />
            <span className="muted small">{d.text.length} of {view.limits.maxInstructionChars} characters. Longer text is refused, never truncated.{view.allowTicketValues ? '' : ' Record identifiers are refused because ticket values are not approved; use placeholders.'}</span>
          </>
        : <select value={d.knowledgePath} onChange={(e) => setD({ ...d, knowledgePath: e.target.value })} aria-label="Registered knowledge file" data-testid="res-knowledge">
            <option value="">Choose a registered knowledge file</option>
            {view.availableKnowledge.map((k) => <option key={k.path} value={k.path}>{k.path}{k.builtInStages.length ? ` (built in for ${stagesText(k.builtInStages)})` : ''}</option>)}
          </select>}
      <fieldset className="stages"><legend className="small">Applies to</legend>
        {CHOICES.map((c) => (
          <label key={c.key} className="small">
            <input type="checkbox" checked={d.choices.has(c.key) && !disabledChoice(c)} disabled={disabledChoice(c)} data-testid={`res-stage-${c.key}`}
              onChange={(e) => { const s = new Set(d.choices); if (e.target.checked) s.add(c.key); else s.delete(c.key); setD({ ...d, choices: s }); }} />
            {' '}{c.label}{disabledChoice(c) ? ' (already built in)' : ''}
          </label>))}
      </fieldset>
      <div className="row">
        <button onClick={() => void save()} disabled={act.busy || !d.title.trim() || stages.length === 0 || suiteBlocked || docBlocked} title={suiteBlocked ? 'Retrieve and review the selected cases first' : docBlocked ? 'Read and review the whole document first' : undefined} data-testid="res-save">{item ? 'Save new revision' : 'Add draft'}</button>
        <button className="secondary" onClick={onCancel} disabled={act.busy}>Cancel</button>
      </div>
      <ErrorBox error={act.error} onDismiss={act.clear} />
    </div>
  );
}

interface SuiteState { plan: string; ref: string; refresh: boolean; discovery: SuiteDiscoveryView | null; selected: Set<number>; preview: SuitePreviewView | null }
const suiteStateOf = (item: ResourceItem | null): SuiteState => ({
  plan: item?.content?.source ? String(item.content.source.planId) : '',
  ref: item?.content?.source ? String(item.content.source.suiteId) : '',
  refresh: false, discovery: null, preview: null,
  selected: new Set((item?.content?.cases ?? []).map((c) => c.testCaseId)),
});

/**
 * R.8B-B2: the existing-suite workflow. Each provider call is an explicit user action: look up the suite's
 * cases (metadata only), select cases, retrieve their full content, review it. Saving sends only the suite,
 * the selection and the hash of the reviewed preview; the backend retrieves again and refuses a difference.
 * Organization, project and test plan always come from the server's configuration.
 */
function SuiteFields({ view, item, storyId, state, setState }: { view: ResourcesView; item: ResourceItem | null; storyId: number; state: SuiteState; setState: (s: SuiteState) => void }) {
  const act = useAction();
  const max = view.suiteLimits?.maxCasesPerResource ?? 10;
  const editingExisting = Boolean(item);
  const active = !editingExisting || state.refresh;
  const base = `${resourcesUrl(storyId)}/ado-suite`;
  const lookUp = () => act.run(async () => {
    const discovery = await post<SuiteDiscoveryView>(`${base}/discover`, { planId: Number(state.plan.trim()), suite: state.ref.trim() });
    const eligible = new Set(discovery.cases.filter((c) => c.eligible).map((c) => c.testCaseId));
    setState({ ...state, discovery, preview: null, selected: new Set([...state.selected].filter((id) => eligible.has(id))) });
  });
  const retrieve = () => act.run(async () => {
    const preview = await post<SuitePreviewView>(`${base}/retrieve`, { planId: Number(state.plan.trim()), suite: state.ref.trim(), caseIds: [...state.selected].sort((a, b) => a - b) });
    setState({ ...state, preview });
  });
  const toggle = (id: number, on: boolean) => {
    const selected = new Set(state.selected);
    if (on) selected.add(id); else selected.delete(id);
    setState({ ...state, selected, preview: null });
  };
  const previous = (item?.content?.cases ?? []).map((c) => c.testCaseId);
  const gone = state.discovery ? previous.filter((id) => !state.discovery!.cases.some((c) => c.testCaseId === id)) : [];
  return (
    <div className="stack" data-testid="res-suite-form">
      <Notice tone="info">{SUITE_ATTRIBUTION}</Notice>
      <span className="muted small">Static suites only, of the test plan whose ID you enter (its name is read from Azure DevOps and shown below). Enter the numeric plan ID and suite ID; suite URLs are not supported and nothing is fetched from a link. Only the cases you select are retrieved (at most {max}); attachments, images and links are never fetched.</span>
      {editingExisting && (
        <label className="small">
          <input type="checkbox" checked={state.refresh} data-testid="res-suite-refresh"
            onChange={(e) => setState({ ...suiteStateOf(item), refresh: e.target.checked })} />
          {' '}Refresh content from Azure DevOps (read-only; changed content becomes a new revision that needs review). Otherwise only the title and stages change.
        </label>)}
      {active && <>
        <div className="row">
          <input value={state.plan} disabled={editingExisting} onChange={(e) => setState({ ...state, plan: e.target.value, discovery: null, preview: null, selected: new Set() })}
            placeholder="Test plan ID" aria-label="Test plan ID" inputMode="numeric" data-testid="res-suite-plan" />
          <input value={state.ref} disabled={editingExisting} onChange={(e) => setState({ ...state, ref: e.target.value, discovery: null, preview: null, selected: new Set() })}
            placeholder="Suite ID" aria-label="Suite ID" inputMode="numeric" data-testid="res-suite-ref" />
          <button className="secondary" onClick={() => void lookUp()} disabled={act.busy || !state.ref.trim() || !/^[1-9]\d{0,9}$/.test(state.plan.trim())} data-testid="res-suite-lookup">Look up suite</button>
        </div>
        <ErrorBox error={act.error} onDismiss={act.clear} />
        {state.discovery && <>
          <div className="small" data-testid="res-suite-source">
            Suite {state.discovery.source.suiteId}: <strong>{state.discovery.source.suitePath}</strong> · test plan {state.discovery.source.planId} ({state.discovery.source.planName}) · {state.discovery.members} direct member(s), {state.discovery.described} described. Child suites are not included.
          </div>
          {state.discovery.incomplete && <Notice tone="warn">{state.discovery.incomplete}</Notice>}
          {gone.length > 0 && <Notice tone="warn">No longer in the suite: {gone.join(', ')}. They cannot be retrieved again.</Notice>}
          <table className="table compact" data-testid="res-suite-cases">
            <thead><tr><th /><th>Test case</th><th>Revision</th><th>Title</th><th>State</th><th>Note</th></tr></thead>
            <tbody>{state.discovery.cases.map((c) => (
              <tr key={c.testCaseId} data-testid={`res-suite-case-${c.testCaseId}`}>
                <td><input type="checkbox" aria-label={`Select test case ${c.testCaseId}`} checked={state.selected.has(c.testCaseId)} data-testid={`res-suite-pick-${c.testCaseId}`}
                  disabled={!c.eligible || (!state.selected.has(c.testCaseId) && state.selected.size >= max)} onChange={(e) => toggle(c.testCaseId, e.target.checked)} /></td>
                <td className="mono">{c.testCaseId}</td>
                <td className="mono">{c.revision ?? '—'}</td>
                <td>{c.title ?? <span className="muted small">{c.titleWithheld ?? 'not available'}</span>}</td>
                <td>{c.state ?? '—'}</td>
                <td className="muted small">{c.reason ?? ''}</td>
              </tr>))}
            </tbody>
          </table>
          <div className="row">
            <button className="secondary" onClick={() => void retrieve()} disabled={act.busy || state.selected.size === 0} data-testid="res-suite-retrieve">Retrieve selected cases ({state.selected.size} of at most {max})</button>
          </div>
        </>}
        {state.preview && <SuitePreview preview={state.preview} limit={view.suiteLimits?.maxResourceChars ?? null} />}
      </>}
    </div>
  );
}

function SuitePreview({ preview, limit }: { preview: SuitePreviewView; limit: number | null }) {
  return (
    <div className="stack" data-testid="res-suite-preview">
      <strong>Review the retrieved content (this exact content is what is saved)</strong>
      <div className="small">Retrieved {new Date(preview.retrievedAt).toLocaleString()} · {preview.cases.length} case(s) · {preview.chars}{limit ? ` of ${limit}` : ''} characters</div>
      {!preview.storable && <Notice tone="bad"><span data-testid="res-suite-unstorable">This retrieval cannot be saved. Nothing was stored; change the selection or try again later.</span></Notice>}
      {preview.problems.length > 0 && (
        <ul className="list" data-testid="res-suite-problems">{preview.problems.map((p, i) => (
          <li key={i} className="small">{p.testCaseId !== null ? <span className="mono">{p.testCaseId}</span> : 'Resource'} · {p.kind}: {p.message}</li>))}
        </ul>)}
      <table className="table compact">
        <thead><tr><th>Test case</th><th>Revision</th><th>Title</th><th>Steps</th><th>Complete</th><th>Notes</th></tr></thead>
        <tbody>{preview.cases.map((c) => (
          <tr key={c.testCaseId} data-testid={`res-suite-preview-${c.testCaseId}`}>
            <td className="mono">{c.testCaseId}</td><td className="mono">{c.revision ?? '—'}</td><td>{c.title ?? <span className="muted small">withheld</span>}</td>
            <td>{c.steps}</td><td>{c.complete ? <Badge tone="ok">yes</Badge> : <Badge tone="bad">no</Badge>}</td><td className="muted small">{c.notes.join(' · ')}</td>
          </tr>))}
        </tbody>
      </table>
      {preview.text !== null && <details className="resource-text" open data-testid="res-suite-preview-text"><summary className="small">Normalized text</summary><Text value={preview.text} /></details>}
    </div>
  );
}

type DocSource = 'upload' | 'ado-wiki';
interface DocState {
  source: DocSource; refresh: boolean;
  file: { name: string; dataBase64: string; bytes: number } | null; fileProblem: string | null;
  wiki: string; page: string; link: string; useLink: boolean;
  preview: DocumentPreviewView | null;
}
const docStateOf = (item: ResourceItem | null, view: ResourcesView): DocState => {
  const s = item?.content?.documentSource;
  const first = (view.documentSources ?? []).find((x) => x.available && (x.source === 'upload' || x.source === 'ado-wiki'))?.source as DocSource | undefined;
  return {
    source: s?.kind ?? first ?? 'upload', refresh: false, file: null, fileProblem: null,
    wiki: s?.kind === 'ado-wiki' ? s.wikiId : '', page: s?.kind === 'ado-wiki' ? String(s.pageId) : '', link: '', useLink: false, preview: null,
  };
};
/** The Wiki page reference as typed: a link (an identifier only, never fetched) or the wiki plus a page ID or path. */
const wikiRef = (s: DocState): Record<string, string> => {
  if (s.useLink) return { url: s.link.trim() };
  const page = s.page.trim();
  return page.startsWith('/') ? { wiki: s.wiki.trim(), path: page } : { wiki: s.wiki.trim(), pageId: page };
};
const toBase64 = (buf: ArrayBuffer): string => {
  const b = new Uint8Array(buf);
  let out = '';
  for (let i = 0; i < b.length; i += 0x8000) out += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(out);
};

/**
 * R.8B-B3: the external document workflow. 1 choose the source, 2 choose the file or identify the Wiki page,
 * 3 read or retrieve it (an explicit action; nothing is stored), 4 review the whole text, the reading notes and
 * any problem, 5 save it as a draft (the backend reads it again and refuses a difference), 6 an authorized reviewer
 * accepts that exact revision, 7 someone selects it, 8 new runs freeze it. The whole document is one resource:
 * there is no page, section or worksheet selection. An unavailable source is shown with its reason and cannot be chosen.
 */
function DocumentFields({ view, item, storyId, state, setState }: { view: ResourcesView; item: ResourceItem | null; storyId: number; state: DocState; setState: (s: DocState) => void }) {
  const act = useAction();
  const sources = view.documentSources ?? [{ source: 'upload' as const, label: 'Local file upload', available: true, reason: null }];
  const editingExisting = Boolean(item);
  const active = !editingExisting || state.refresh;
  const maxBytes = view.documentLimits?.maxUploadBytes ?? 1_048_576;
  const base = `${resourcesUrl(storyId)}/external-document`;
  const pick = async (f: File | undefined) => {
    if (!f) { setState({ ...state, file: null, fileProblem: null, preview: null }); return; }
    if (f.size > maxBytes) { setState({ ...state, file: null, fileProblem: `The file is ${f.size} bytes; at most ${maxBytes} bytes can be imported. Nothing was sent.`, preview: null }); return; }
    setState({ ...state, file: { name: f.name, dataBase64: toBase64(await f.arrayBuffer()), bytes: f.size }, fileProblem: null, preview: null });
  };
  const read = () => act.run(async () => {
    const preview = state.source === 'upload'
      ? await post<DocumentPreviewView>(`${base}/upload/preview`, { name: state.file!.name, dataBase64: state.file!.dataBase64 })
      : await post<DocumentPreviewView>(`${base}/wiki/retrieve`, editingExisting ? { wiki: state.wiki, pageId: state.page } : wikiRef(state));
    setState({ ...state, preview });
  });
  const wikiFilled = state.useLink ? Boolean(state.link.trim()) : Boolean(state.wiki.trim() && state.page.trim());
  const canRead = state.source === 'upload' ? Boolean(state.file) : wikiFilled;
  return (
    <div className="stack" data-testid="res-doc-form">
      <Notice tone="info">{DOCUMENT_ATTRIBUTION}</Notice>
      <span className="muted small">
        The whole document becomes one resource: TXT, Markdown, PDF (text only, no scanned pages), DOCX or XLSX. Nothing is selected, summarized or truncated; a
        document above the limits is refused. Images, embedded objects, macros, formulas and links are never run, evaluated or followed.
      </span>
      <fieldset className="stages" data-testid="res-doc-sources"><legend className="small">Source</legend>
        {sources.map((s) => {
          const usable = s.available && (s.source === 'upload' || s.source === 'ado-wiki');
          return (
            <label key={s.source} className="small" data-testid={`res-doc-source-${s.source}`}>
              <input type="radio" name="res-doc-source" checked={state.source === s.source} disabled={!usable || editingExisting}
                onChange={() => setState({ ...docStateOf(null, view), source: s.source as DocSource })} />
              {' '}{s.label}{!s.available && s.reason ? <span className="muted"> — {s.reason}</span> : null}
            </label>);
        })}
      </fieldset>
      {editingExisting && (
        <label className="small">
          <input type="checkbox" checked={state.refresh} data-testid="res-doc-refresh" onChange={(e) => setState({ ...docStateOf(item, view), refresh: e.target.checked })} />
          {' '}{state.source === 'upload' ? 'Replace the file (the new file becomes a new revision that needs review).' : 'Refresh the page from the Azure DevOps Wiki (read-only; changed content becomes a new revision that needs review).'} Otherwise only the title and stages change.
        </label>)}
      {active && state.source === 'upload' && <>
        <input type="file" accept=".txt,.md,.markdown,.pdf,.docx,.xlsx" aria-label="Document file" data-testid="res-doc-file" onChange={(e) => void pick(e.target.files?.[0])} />
        <span className="muted small">At most {maxBytes} bytes. The file type is checked from its content, not its name. Only the file name (no folder) is kept.</span>
        {state.fileProblem && <Notice tone="bad"><span data-testid="res-doc-file-problem">{state.fileProblem}</span></Notice>}
      </>}
      {active && state.source === 'ado-wiki' && <>
        <span className="muted small">One page of a Wiki in the configured Azure DevOps project. Child pages, linked pages, attachments and mentioned work items are never retrieved. A pasted link only identifies the page; it is never opened.</span>
        {!editingExisting && (
          <label className="small"><input type="checkbox" checked={state.useLink} data-testid="res-doc-use-link" onChange={(e) => setState({ ...state, useLink: e.target.checked, preview: null })} /> Identify the page by its link</label>)}
        {state.useLink
          ? <input value={state.link} onChange={(e) => setState({ ...state, link: e.target.value, preview: null })} placeholder="https://dev.azure.com/<organization>/<project>/_wiki/wikis/<wiki>/<page ID>/…" aria-label="Wiki page link" data-testid="res-doc-link" />
          : <div className="row">
              <input value={state.wiki} disabled={editingExisting} onChange={(e) => setState({ ...state, wiki: e.target.value, preview: null })} placeholder="Wiki name or ID" aria-label="Wiki name or ID" data-testid="res-doc-wiki" />
              <input value={state.page} disabled={editingExisting} onChange={(e) => setState({ ...state, page: e.target.value, preview: null })} placeholder="Page ID or path (/Guides/Setup)" aria-label="Wiki page ID or path" data-testid="res-doc-page" />
            </div>}
      </>}
      {active && <div className="row">
        <button className="secondary" onClick={() => void read()} disabled={act.busy || !canRead} data-testid="res-doc-read">{state.source === 'upload' ? 'Read document' : editingExisting ? 'Retrieve the page again' : 'Retrieve page'}</button>
      </div>}
      <ErrorBox error={act.error} onDismiss={act.clear} />
      {active && state.preview && <DocumentPreview preview={state.preview} limit={view.documentLimits?.maxResourceChars ?? null} />}
    </div>
  );
}

function DocumentPreview({ preview, limit }: { preview: DocumentPreviewView; limit: number | null }) {
  return (
    <div className="stack" data-testid="res-doc-preview">
      <strong>Review the whole document (this exact content is what is saved)</strong>
      <KV rows={[
        ['Document', `${preview.document.name} · ${FORMAT_LABEL[preview.document.format] ?? preview.document.format}`],
        ['Source', documentOrigin(preview.source)],
        ['Reader', <span key="r" className="mono">{preview.document.reader}</span>],
        ['Size', `${preview.chars}${limit ? ` of ${limit}` : ''} characters`],
        ['Content hash', <span key="h" className="mono" data-testid="res-doc-hash">{preview.previewSha256 ? short(preview.previewSha256) : '—'}</span>],
      ]} />
      {!preview.storable && <Notice tone="bad"><span data-testid="res-doc-unstorable">This document cannot be saved. Nothing was stored.</span></Notice>}
      {preview.problems.length > 0 && (
        <ul className="list" data-testid="res-doc-problems">{preview.problems.map((p, i) => <li key={i} className="small">{p.kind}: {p.message}</li>)}</ul>)}
      {preview.notes.length > 0 && (
        <ul className="list" data-testid="res-doc-notes">{preview.notes.map((n, i) => <li key={i} className="small">{n}</li>)}</ul>)}
      {preview.text !== null && <details className="resource-text" open data-testid="res-doc-preview-text"><summary className="small">Full normalized text</summary><Text value={preview.text} /></details>}
    </div>
  );
}

function frozenSource(e: FrozenResource): string {
  const s = e.source;
  if (s.kind === 'project-knowledge') return s.path;
  if (s.kind === 'external-document') return `external document ${s.name} (${FORMAT_LABEL[s.format] ?? s.format}) from ${documentOrigin(s.source)}; supplementary context, not authoritative requirements or coverage`;
  if (s.kind === 'ado-suite') return `existing ADO test suite ${s.suiteId} (${s.suitePath}), test cases ${s.cases.map((c) => `${c.testCaseId} rev ${c.revision}`).join(', ')}, retrieved ${new Date(s.retrievedAt).toLocaleString()}; not verified coverage`;
  return 'manual instruction';
}

function FrozenList({ items, testId }: { items: FrozenResource[]; testId: string }) {
  if (!items.length) return <span className="muted small" data-testid={`${testId}-none`}>None.</span>;
  return (
    <ul className="list" data-testid={testId}>{items.map((e) => (
      <li key={`${e.resourceId}-${e.revision}`} data-testid={`${testId}-${e.resourceId}`}>
        <span className="mono">{e.resourceId} r{e.revision}</span> {e.title} <span className="muted small">· {frozenSource(e)} ·{stagesText(e.stages)} · {e.chars} characters · accepted by {e.acceptedBy}</span>
      </li>))}
    </ul>
  );
}

/** The selected run's frozen snapshot: what that run actually used (never re-resolved against the collection). */
function RunSnapshot({ storyId, runId }: { storyId: number; runId: string }) {
  const r = useLoad(() => get<RunResourcesView>(`${runUrl(storyId, runId)}/resources`), [storyId, runId]);
  const d = r.data;
  return (
    <div className="stack" data-testid="res-snapshot">
      <h4>Frozen in run {runId}</h4>
      <ErrorBox error={r.error} />
      {d?.problem && <Notice tone="bad">{d.problem} The current collection is never substituted.</Notice>}
      {d && !d.recorded && <span className="muted small" data-testid="res-snapshot-none">This run used no supplementary resources (built-in knowledge only).</span>}
      {d?.snapshot && <>
        <KV rows={[['Frozen at', new Date(d.snapshot.createdAt).toLocaleString()], ['Stages run', stagesText(d.snapshot.stagesRun)], ['Digest', <span key="d" className="mono">{short(d.snapshot.digest)}</span>], ['Collection revision', d.snapshot.collectionRevision ?? '—']]} />
        <FrozenList items={d.snapshot.resources} testId="res-frozen" />
        {d.snapshot.excluded.length > 0 && <Notice tone="warn">Excluded when frozen: {d.snapshot.excluded.map((x) => `${x.resourceId} r${x.revision} (${x.reason})`).join('; ')}</Notice>}
      </>}
    </div>
  );
}

/** Execute tab: inherited (the run's frozen design evidence) vs additional planning resources, and a plan's frozen context. */
type PlanContextView = { plan: { executionId: string; resourceContext?: { digest: string; inherited: { resources: Array<{ resourceId: string; revision: number; title: string }> } | null; additional: { resources: Array<{ resourceId: string; revision: number; title: string }> } | null } } };
export function ExecutionResourceContext({ storyId, runId, planUrl }: { storyId: number; runId: string; planUrl: string | null }) {
  const { version } = useApp();
  const r = useLoad(() => get<RunResourcesView>(`${runUrl(storyId, runId)}/resources`), [storyId, runId, version]);
  const p = useLoad(planUrl ? () => get<PlanContextView>(planUrl) : null, [planUrl, version]);
  const d = r.data;
  const plan = planUrl ? p.data?.plan ?? null : null;
  const list = (xs: Array<{ resourceId: string; revision: number; title: string }>) => xs.length ? xs.map((x) => `${x.resourceId} r${x.revision} ${x.title}`).join('; ') : 'none';
  return (
    <Section title="Resource context" testId="exec-resources" defaultOpen={false}>
      <p className="muted small">Planning receives the resources frozen in the generation run (inherited) plus accepted planning resources (additional), frozen when the plan is created. Execution sessions never receive resources.</p>
      <ErrorBox error={r.error} />
      {d?.problem && <Notice tone="bad">{d.problem}</Notice>}
      {d?.planningProblem && <Notice tone="warn">{d.planningProblem}</Notice>}
      {d?.planning && <>
        <h4>A new plan would use</h4>
        <div className="small">Inherited from the run</div><FrozenList items={d.planning.inherited} testId="exec-res-inherited" />
        <div className="small">Additional planning resources</div><FrozenList items={d.planning.additional} testId="exec-res-additional" />
      </>}
      {plan && (
        <div data-testid="exec-res-plan" className="small">
          <strong>Plan {plan.executionId}:</strong>{' '}
          {plan.resourceContext
            ? <>frozen context <span className="mono">{short(plan.resourceContext.digest)}</span> · inherited: {list(plan.resourceContext.inherited?.resources ?? [])} · additional: {list(plan.resourceContext.additional?.resources ?? [])}. Approvals bind this context.</>
            : <span className="muted">no supplementary resources (planned with built-in knowledge only).</span>}
          {plan.resourceContext && d?.planning && d.planning.digest !== plan.resourceContext.digest && <Notice tone="info">The current resources differ from this plan's frozen context. The plan keeps its context; create a new plan to use the current resources.</Notice>}
        </div>)}
    </Section>
  );
}
