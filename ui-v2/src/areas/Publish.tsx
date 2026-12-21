import { useCallback, useEffect, useRef, useState } from 'react';
import { get, post, put, runUrl, type AdoTargetPreview, type SuiteTree, type AdoTargetView, type Job, type PubDetail, type PubSummary, type WorkspaceView } from '../api';
import { Badge, errorText, Notice } from '../components';
import { useApp } from '../state';
import { parseSuiteLink } from '../TestResources';
import type { useWorkspace } from './Review';
import { decisionOf } from './Review';

type WS = ReturnType<typeof useWorkspace>;

/** True only when the story has a known source project and the chosen destination project is another one. */
const destinationDiffers = (source: string | null, destination: string | null): boolean => !!source && !!destination && source.toLowerCase() !== destination.toLowerCase();

/**
 * The publication destination project (Publish) next to the story's source project (where it was generated). They are separate on
 * purpose. The chosen destination is sent as `x-gatekeeper-publish-project` on publishing requests; the server then looks up, previews,
 * approves and publishes in that project. Nothing is written until the person approves and confirms, as before.
 */
function ProjectChoice() {
  const a = useApp();
  const different = destinationDiffers(a.sourceProject, a.publishProject);
  return (
    <section className="panel stack" data-testid="publish-project">
      <div className="field">
        <span className="field-label" id="publish-project-label">Publish to ADO project</span>
        {a.adoProjects.length ? (
          <div className="segmented" role="radiogroup" aria-labelledby="publish-project-label">
            {a.adoProjects.map((p) => (
              <button key={p} type="button" role="radio" aria-checked={a.publishProject === p} className={a.publishProject === p ? 'on' : ''} onClick={() => a.setPublishProject(p)}>{p}</button>
            ))}
          </div>
        ) : <p className="field-error">No Azure DevOps project is configured.</p>}
      </div>
      <p className="muted small" data-testid="source-project">Source ADO project (where this story was generated): <strong>{a.sourceProject ?? 'not recorded'}</strong>. This is provenance and does not change.</p>
      {different && <Notice>The cases will be published into {a.publishProject}, not the story's source project ({a.sourceProject}). Look up the test plan and parent suite in {a.publishProject}; a destination chosen earlier in another project is not used.</Notice>}
    </section>
  );
}

/** The suite hierarchy from the plan's root suite down to a suite. Azure DevOps paths join the names with " > ". */
const SUITE_PATH_SEPARATOR = ' > ';
const crumbsOf = (path: string): string[] => path.split(SUITE_PATH_SEPARATOR).map((p) => p.trim()).filter(Boolean);
function Breadcrumb({ path, label }: { path: string; label: string }) {
  const parts = crumbsOf(path);
  return (
    <ol className="crumbs" aria-label={label} data-testid="suite-breadcrumb" style={{ display: 'flex', flexWrap: 'wrap', gap: 6, listStyle: 'none', padding: 0, margin: 0 }}>
      {parts.map((p, i) => <li key={`${i}-${p}`} aria-current={i === parts.length - 1 ? 'location' : undefined}>{i > 0 && <span aria-hidden="true" className="muted">› </span>}{i === parts.length - 1 ? <strong>{p}</strong> : p}</li>)}
    </ol>
  );
}

const SUITE_KIND: Record<string, string> = { dynamictestsuite: 'query-based suite', requirementtestsuite: 'requirement-based suite' };

/**
 * The plan's suites as an indented tree, with the chosen parent highlighted and the place of the new story-specific suite shown under it.
 * Static suites can be clicked to look that suite up as the parent instead; other suites are shown but cannot hold a new suite. Display
 * only: choosing a suite here is the same lookup as typing its ID, and nothing is stored until the destination is confirmed.
 */
function SuiteTreeView({ tree, selectedId, busy, onPick }: { tree: SuiteTree; selectedId: number; busy: boolean; onPick: (suiteId: number) => void }) {
  const ancestors = new Set<number>();
  const byId = new Map(tree.suites.map((s) => [s.id, s]));
  for (let p = byId.get(selectedId)?.parentId ?? null; p !== null && !ancestors.has(p); p = byId.get(p)?.parentId ?? null) ancestors.add(p);
  return (
    <div className="stack" data-testid="suite-tree">
      <span className="muted small">Suites of this plan. Click a static suite to use it as the parent instead.</span>
      <ul style={{ listStyle: 'none', margin: 0, padding: 0 }} aria-label="Suites of the plan">
        {tree.suites.map((s) => {
          const selected = s.id === selectedId;
          const kind = SUITE_KIND[(s.suiteType ?? '').toLowerCase()] ?? (s.canBeParent ? '' : (s.suiteType ?? 'unknown type'));
          return (
            <li key={s.id} style={{ paddingLeft: s.depth * 18 }} data-testid={`suite-node-${s.id}`} aria-current={selected ? 'true' : undefined}>
              {s.canBeParent
                ? <button type="button" className={selected ? 'secondary small on' : 'link'} aria-pressed={selected} disabled={busy || selected} onClick={() => onPick(s.id)}>{ancestors.has(s.id) ? s.name : selected ? <strong>{s.name}</strong> : s.name}</button>
                : <span className="muted" title="Only a static suite can hold a new suite">{s.name} <span className="small">({kind}; cannot be the parent)</span></span>}
              <span className="muted small"> ID {s.id}{selected ? ' · selected parent' : ancestors.has(s.id) ? ' · above the parent' : ''}</span>
              {selected && <div style={{ paddingLeft: 18 }} data-testid="new-suite-slot"><span className="muted">└ </span><em>new story-specific suite is created here</em></div>}
            </li>
          );
        })}
      </ul>
      {tree.truncated && <Notice kind="warn">This plan has {tree.total} suites; only the first {tree.suites.length} are listed. Enter a suite ID or link to use one that is not shown.</Notice>}
    </div>
  );
}

/**
 * For a new case whose description carries assumptions and their Review answers: the description exactly as the plan will write it, shown as
 * text (never as HTML). An answer changed in Review after this preview makes the plan stale; a new preview is needed.
 */
function PlannedDescription({ c }: { c: PubDetail['plan']['cases'][number] }) {
  if (!c.assumptionsSha256) return null;
  const html = String(c.create?.input.fields?.find((f) => f.name === 'System.Description')?.value ?? '');
  if (!html) return null;
  const text = html.replace(/<br\s*\/?>|<\/(p|li)>/g, '\n').replace(/<li>/g, '• ').replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/\n{2,}/g, '\n').trim();
  return (
    <details data-testid={`planned-description-${c.localCaseId}`}>
      <summary>Description as it will be written (includes assumption answers)</summary>
      <pre className="text">{text}</pre>
    </details>
  );
}

/** Step 1: where the cases go. The person names the plan and a parent suite; Azure DevOps supplies the real names. */
function Target({ ws, onChanged }: { ws: WS; onChanged: () => void }) {
  const { settings, resolved, runId, publishProject } = useApp();
  const base = `${runUrl(resolved!.storyId, runId)}/ado-target`;
  const [view, setView] = useState<AdoTargetView | null>(null);
  const [planText, setPlanText] = useState('');
  const [suiteText, setSuiteText] = useState('');
  const [preview, setPreview] = useState<AdoTargetPreview | null>(null);
  const [typed, setTyped] = useState('');
  const [changing, setChanging] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => { get<AdoTargetView>(base).then(setView).catch((e) => setErr(errorText(e))); }, [base]);
  useEffect(load, [load]);
  const asId = (t: string) => (/^[1-9]\d{0,9}$/.test(t.trim()) ? Number(t.trim()) : null);
  // The parent suite is a numeric ID (the test plan ID is then required) or a full Azure DevOps suite link, which carries both IDs. A link
  // is only read as text here, for the chosen destination project and the configured organization; it is never opened or sent.
  const suiteInput = suiteText.trim();
  const isLink = suiteInput !== '' && !/^\d+$/.test(suiteInput);
  const parsed = isLink ? parseSuiteLink(suiteInput, settings?.ado?.organization ?? settings?.storyScope?.organization ?? null, publishProject) : null;
  const linkError = parsed && 'error' in parsed ? parsed.error : null;
  const planId = parsed && !('error' in parsed) ? parsed.planId : asId(planText);
  const suiteId = parsed && !('error' in parsed) ? parsed.suiteId : isLink ? null : asId(suiteText);
  const sel = view?.selection ?? null;
  // A destination saved in another project than the one chosen now is not used: choosing again selects one in the chosen project.
  const foreign = !!sel && !!publishProject && sel.content.project.toLowerCase() !== publishProject.toLowerCase();
  const form = !sel || changing || foreign;
  const run = async (fn: () => Promise<void>) => { setBusy(true); setErr(null); try { await fn(); } catch (e) { setErr(errorText(e)); } finally { setBusy(false); } };
  const lookUp = (p: number, s: number) => run(async () => { setTyped(''); setPreview(await post<AdoTargetPreview>(`${base}/preview`, { planId: p, suiteId: s })); });
  /** A suite clicked in the tree: the same lookup as typing its ID, in the plan that was looked up. */
  const pickFromTree = (suiteId: number) => { if (!preview) return; setPlanText(String(preview.planId)); setSuiteText(String(suiteId)); void lookUp(preview.planId, suiteId); };
  const canChoose = !!preview && typed.trim() === preview.planName.trim() && !preview.unchanged && !!settings?.actorAuthorized && !!view?.adoAvailable;
  void ws;
  return (
    <section className="panel stack" data-testid="target">
      <div className="step"><span className="step-no">1</span><h2>Where should the cases go?</h2></div>
      {sel && <p>Test plan <strong data-testid="target-plan">{sel.content.planName}</strong> <span className="muted">(ID {sel.content.planId})</span> · parent suite <span className="muted">(ID {sel.content.suiteId})</span></p>}
      {sel && <Breadcrumb path={sel.content.suitePath} label="Saved parent suite hierarchy" />}
      {foreign && !view?.locked && <Notice kind="warn">The destination saved for this run is in project {sel!.content.project}, not {publishProject}. It is not used while {publishProject} is chosen.</Notice>}
      {view?.locked && <Notice>{view.lockedReason} The destination of this run can no longer change.</Notice>}
      {sel && !changing && !view?.locked && <div><button className="secondary small" onClick={() => setChanging(true)}>Change destination</button></div>}
      {!view?.adoAvailable && view && <Notice kind="warn">Azure DevOps is not available (no access token is configured), so a destination cannot be looked up.</Notice>}
      {form && !view?.locked && (
        <div className="stack">
          <p className="muted small">Name the parent suite by its numeric ID together with the test plan ID, or paste the full Azure DevOps suite link (it contains both). Any static suite can be the parent, at any depth. Gatekeeper reads it from Azure DevOps in {publishProject ?? 'the chosen project'} and shows its real names. The story-specific suite is created directly under that suite.</p>
          <div className="row">
            <label>Test plan ID<input value={parsed && !linkError ? String(planId) : planText} inputMode="numeric" disabled={!!parsed && !linkError} onChange={(e) => { setPlanText(e.target.value); setPreview(null); }} /></label>
            <label>Parent suite ID or link<input value={suiteText} placeholder="123, or https://dev.azure.com/…/_testPlans/…" onChange={(e) => { setSuiteText(e.target.value); setPreview(null); }} /></label>
            <button className="secondary" disabled={busy || planId === null || suiteId === null || !view?.adoAvailable} onClick={() => void lookUp(planId!, suiteId!)}>Look up in Azure DevOps</button>
          </div>
          {linkError && <p className="field-error" role="alert">{linkError}</p>}
          {!isLink && suiteId !== null && planId === null && <p className="muted small">Enter the test plan ID as well: a suite ID alone does not say which plan it belongs to.</p>}
          {preview && (
            <div className="stack" data-testid="target-preview">
              <p>Azure DevOps reports test plan <strong>{preview.planName}</strong> (ID {preview.planId}) and parent suite <strong>{preview.suite.name}</strong> (ID {preview.suite.id}) in project {preview.project}.</p>
              <Breadcrumb path={preview.suite.path} label="Parent suite hierarchy" />
              <p className="muted small" data-testid="suite-position">{preview.suite.isRoot ? 'This is the root suite of the plan.' : `Level ${Math.max(1, crumbsOf(preview.suite.path).length - 1)} below the plan's root suite.`} The story-specific suite will be created directly under <strong>{preview.suite.name}</strong>.</p>
              {preview.tree && preview.tree.suites.length > 0 && <SuiteTreeView tree={preview.tree} selectedId={preview.suite.id} busy={busy} onPick={pickFromTree} />}
              {preview.warnings.map((w) => <Notice key={w} kind="warn">{w}</Notice>)}
              {preview.unchanged && <Notice>This is already the chosen destination.</Notice>}
              <label>Type the plan name to confirm<input aria-label="Type the plan name to confirm" value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" /></label>
              {!settings?.actorAuthorized && <Notice kind="warn">Only an authorized reviewer can choose the destination.</Notice>}
              <div><button disabled={busy || !canChoose} onClick={() => void run(async () => {
                await put(base, { planId: preview.planId, suiteId: preview.suite.id, previewSha256: preview.previewSha256, typedPlanName: typed, expectedRevision: sel?.revision ?? 0 });
                setPreview(null); setTyped(''); setChanging(false); setPlanText(''); setSuiteText(''); load(); onChanged();
              })}>Use this destination</button></div>
            </div>
          )}
        </div>
      )}
      {err && <Notice kind="bad">{err}</Notice>}
    </section>
  );
}

/** What the person decided for the preview. Sent with every preview, so a changed answer is a new plan with a new hash. */
export interface PreviewOptions { fieldValues: Record<string, string>; replace: boolean; cross: boolean }
const NO_OPTIONS: PreviewOptions = { fieldValues: {}, replace: false, cross: false };

function Plan({ pubId, selection, opts, setOpts, onUpdate }: { pubId: string; selection: AdoTargetView['selection']; opts: PreviewOptions; setOpts: (o: PreviewOptions) => void; onUpdate: (o: PreviewOptions) => Promise<void> }) {
  const a = useApp();
  const { settings, resolved } = a;
  const [d, setD] = useState<PubDetail | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [extend, setExtend] = useState<number[]>([]);
  const [links, setLinks] = useState<number[]>([]);
  const [suiteCreation, setSuiteCreation] = useState(false);
  const [pubText, setPubText] = useState('');
  const [suiteText, setSuiteText] = useState('');
  const [busy, setBusy] = useState(false);
  const base = `/api/stories/${resolved!.storyId}/publications/${pubId}`;
  const load = useCallback(() => { get<PubDetail>(base).then(setD).catch((e) => setErr(errorText(e))); }, [base]);
  useEffect(load, [load, a.tick]);
  if (!d) return <section className="panel">{err ? <Notice kind="bad">{err}</Notice> : <p className="muted">Loading the publication plan…</p>}</section>;
  const { plan, approval, results } = d;
  const blocked = plan.blockers.length > 0;
  const fieldBlocked = plan.blockers.some((b) => b.code.startsWith('mandatory-field-'));
  const fields = plan.mandatoryFields ?? [];
  const cross = plan.decisions?.crossProjectLink;
  const needsCross = !!cross && cross.required && !cross.confirmed;
  const needsInput = fieldBlocked || needsCross;
  const unfilled = fields.filter((f) => f.cases.length > 0 && !(opts.fieldValues[f.referenceName] ?? '').trim());
  const empty = plan.cases.length === 0;
  const canApprove = !blocked && !needsCross && !empty;
  const approvedHere = !!approval && approval.planSha256 === d.planSha256;
  const extendC = plan.cases.filter((c) => c.action === 'extend' && c.extend).map((c) => c.extend!.adoTestCaseId);
  const linkC = plan.cases.filter((c) => c.relationship.status === 'needs-approval').flatMap((c) => c.adoTestCaseIds);
  const tog = (l: number[], set: (x: number[]) => void, id: number) => set(l.includes(id) ? l.filter((x) => x !== id) : [...l, id]);
  const writesEnabled = !!settings?.ado?.writesEnabled;
  const run = async (fn: () => Promise<void>) => { setBusy(true); setErr(null); try { await fn(); } catch (e) { setErr(errorText(e)); } finally { setBusy(false); } };
  const w = plan.writes;
  return (
    <section className="panel stack" data-testid="plan">
      <div className="step"><span className="step-no">3</span><h2>Check and approve the publication plan</h2></div>
      {blocked && <Notice kind="bad">Publication is blocked until this is resolved: {plan.blockers.map((b) => `${b.localCaseId ? `${b.localCaseId}: ` : ''}${b.message}`).join('; ')}</Notice>}
      {plan.warnings.length > 0 && (
        <details data-testid="plan-notes" className="muted small">
          <summary>Notes ({plan.warnings.length})</summary>
          <ul>{plan.warnings.map((x) => <li key={x}>{x}</li>)}</ul>
        </details>
      )}
      {needsInput && (
        <div className="stack" data-testid="plan-input">
          {fieldBlocked && (
            <div className="stack" data-testid="mandatory-fields">
              <p><strong>Required by the destination project.</strong> Enter one value for each field; it is applied to every new case that has none of its own.</p>
              {fields.filter((f) => f.cases.length > 0 || opts.fieldValues[f.referenceName]).map((f) => (
                <label key={f.referenceName} data-testid={`mandatory-${f.referenceName}`}>{f.name} <span className="muted small">({f.referenceName}) · needed by {f.cases.join(', ') || 'no case'}</span>
                  {f.allowedValues.length > 0
                    ? <select aria-label={f.name} value={opts.fieldValues[f.referenceName] ?? ''} onChange={(e) => setOpts({ ...opts, fieldValues: { ...opts.fieldValues, [f.referenceName]: e.target.value } })}><option value="">Choose a value</option>{f.allowedValues.map((v) => <option key={v} value={v}>{v}</option>)}</select>
                    : <input aria-label={f.name} value={opts.fieldValues[f.referenceName] ?? ''} onChange={(e) => setOpts({ ...opts, fieldValues: { ...opts.fieldValues, [f.referenceName]: e.target.value } })} autoComplete="off" />}
                </label>
              ))}
              <label className="check"><input type="checkbox" checked={opts.replace} onChange={(e) => setOpts({ ...opts, replace: e.target.checked })} />Also replace values the cases already have for these fields</label>
            </div>
          )}
          {needsCross && (
            <label className="check" data-testid="cross-project"><input type="checkbox" checked={opts.cross} onChange={(e) => setOpts({ ...opts, cross: e.target.checked })} />I confirm that the new cases may be linked to a story in another Azure DevOps project</label>
          )}
          <div><button disabled={busy || (fieldBlocked && unfilled.length > 0) || (needsCross && !opts.cross)} onClick={() => void run(() => onUpdate(opts))}>Update preview</button> <span className="muted small">This creates a new plan that must be approved again. Nothing is written.</span></div>
        </div>
      )}
      {selection && <p data-testid="plan-project">Destination ADO project <strong>{selection.content.project}</strong>{a.sourceProject && a.sourceProject.toLowerCase() !== selection.content.project.toLowerCase() ? <span className="muted"> · the story was generated under {a.sourceProject}</span> : null}. Nothing has been written: this is a preview.</p>}
      <p>Plan <strong>{plan.destination.planName}</strong>; suite <strong>{plan.destination.suite?.path ?? (plan.destination.proposedSuite ? `${plan.destination.proposedSuite.parentPath}/${plan.destination.proposedSuite.name} (new)` : 'not decided')}</strong>.
        {' '}Will create {w.createWorkItems}, update {w.extendWorkItems}, link {w.links}, add {w.suiteAssignments} to the suite{w.suiteCreation ? ', and create one suite' : ''}.</p>
      <table className="grid"><thead><tr><th>Case</th><th>Action</th><th>ADO case</th><th>Story link</th><th>Notes</th>{results && <th>Result</th>}</tr></thead><tbody>
        {plan.cases.map((c) => { const r = results?.cases.find((x) => x.localCaseId === c.localCaseId);
          return <tr key={c.localCaseId}><td>{c.localCaseId} {c.title}</td><td><Badge kind={c.action === 'extend' ? 'warn' : 'info'}>{c.action}</Badge></td><td>{(r?.adoTestCaseIds.length ? r.adoTestCaseIds : c.adoTestCaseIds).join(', ') || '–'}</td><td>{c.relationship.status === 'unknown' ? 'no link will be created' : c.relationship.status}</td><td className="small">{c.notes.join('; ')}<PlannedDescription c={c} /></td>{results && <td>{r ? `${r.outcome}, ${r.verification}` : 'pending'}</td>}</tr>; })}
      </tbody></table>
      {plan.notIncluded.length + plan.excluded.length > 0 && <p className="muted small">Not published: {[...plan.excluded, ...plan.notIncluded].map((x) => `${x.localCaseId} (${x.reason})`).join('; ')}</p>}
      {results && <Notice kind={results.status === 'complete' ? 'info' : 'warn'}>Publication {results.cancelled ? 'cancelled' : results.status}{results.suite.id ? `; suite ${results.suite.path} (ID ${results.suite.id})${results.suite.created ? ', created' : ''}` : ''}. {results.errors.join('; ')}</Notice>}
      {!canApprove && !blocked && <Notice kind={empty ? 'warn' : 'info'}>{empty ? 'No approved case is ready for publication, so there is nothing to approve.' : 'Confirm the cross-project link above to continue.'}</Notice>}
      {canApprove && (
        <>
          {approvedHere ? <Notice>Plan approved by {approval!.approvedBy}.</Notice> : (
            <div className="stack">
              {extendC.length > 0 && <div><strong>Allow changing these existing cases:</strong> {extendC.map((id) => <label key={id} className="check"><input type="checkbox" checked={extend.includes(id)} onChange={() => tog(extend, setExtend, id)} />{id}</label>)}</div>}
              {linkC.length > 0 && <div><strong>Allow linking these existing cases to the story:</strong> {linkC.map((id) => <label key={id} className="check"><input type="checkbox" checked={links.includes(id)} onChange={() => tog(links, setLinks, id)} />{id}</label>)}</div>}
              {w.suiteCreation && <label className="check"><input type="checkbox" checked={suiteCreation} onChange={(e) => setSuiteCreation(e.target.checked)} />Allow creating the new suite</label>}
              {!settings?.actorAuthorized && <Notice kind="warn">Only an authorized reviewer can approve a publication plan.</Notice>}
              <div><button disabled={busy || !settings?.actorAuthorized} onClick={() => void run(async () => { await post(`${base}/approve`, { planSha256: d.planSha256, extendIds: extend, reuseLinkIds: links, suiteCreation }); load(); a.bump(); })}>Approve this plan</button></div>
            </div>
          )}
          <div className="step"><span className="step-no">4</span><h2>Publish to Azure DevOps</h2></div>
          {!writesEnabled ? <Notice>Publishing is switched off on this machine (read-only mode). Everything above still works as a preview.</Notice>
            : !approvedHere ? <p className="muted">Approve the plan first.</p>
            : !selection ? <Notice kind="warn">Choose the destination in step 1.</Notice> : (
              <div className="confirm stack" data-testid="confirm">
                <p>This writes to Azure DevOps project <strong>{selection.content.organization}/{selection.content.project}</strong>, plan <strong>{selection.content.planName}</strong>, under suite <strong>{selection.content.suitePath}</strong>. It cannot be undone from here.</p>
                <label>Type the publication ID <code>{pubId}</code><input aria-label="Type the publication ID" value={pubText} onChange={(e) => setPubText(e.target.value)} autoComplete="off" /></label>
                <label>Type the parent suite ID <code>{selection.content.suiteId}</code><input aria-label="Type the parent suite ID" value={suiteText} inputMode="numeric" onChange={(e) => setSuiteText(e.target.value)} autoComplete="off" /></label>
                <div><button className="danger" disabled={busy || pubText !== pubId || suiteText.trim() !== String(selection.content.suiteId)} onClick={() => void run(async () => { a.follow(await post<Job>(`${base}/apply`, { planSha256: d.planSha256, confirm: true, confirmSuiteId: Number(suiteText.trim()) })); setPubText(''); setSuiteText(''); })}>{results && results.status !== 'complete' ? 'Retry publication' : 'Publish approved cases'}</button></div>
              </div>
            )}
        </>
      )}
      {err && <Notice kind="bad">{err}</Notice>}
    </section>
  );
}

export function Publish({ ws }: { ws: WS }) {
  const a = useApp();
  const { resolved, runId, settings } = a;
  const view = ws.view as WorkspaceView;
  const [target, setTarget] = useState<AdoTargetView | null>(null);
  const [pubs, setPubs] = useState<PubSummary[]>([]);
  const [pubId, setPubId] = useState('');
  const [name, setName] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [opts, setOpts] = useState<PreviewOptions>(NO_OPTIONS);
  const [targetTick, setTargetTick] = useState(0);
  const base = `${runUrl(resolved!.storyId, runId)}`;
  useEffect(() => { get<AdoTargetView>(`${base}/ado-target`).then(setTarget).catch(() => setTarget(null)); }, [base, targetTick]);
  const loadPubs = useCallback(() => get<PubSummary[]>(`/api/stories/${resolved!.storyId}/publications`).then((l) => { const mine = l.filter((p) => p.generationRunId === runId); setPubs(mine); setPubId((cur) => cur || mine.at(-1)?.publicationId || ''); }).catch(() => undefined), [resolved, runId]);
  useEffect(() => { void loadPubs(); }, [loadPubs, a.tick]);
  useEffect(() => { const d = view.workspace.publicationDestination as { newSuiteName?: string } | null; if (d?.newSuiteName) setName(d.newSuiteName); else setName((n) => n || (a.overview?.story?.title ? `${resolved!.storyId} - ${a.overview.story.title}`.slice(0, 120) : `Story ${resolved!.storyId}`)); }, [view.workspace.publicationDestination, a.overview, resolved]);

  // Only a destination saved in the project that is chosen now is used. A run's saved destination also names the project the person
  // chose for it, so the choice follows it once when the run is opened.
  const savedProject = target?.selection?.content.project ?? null;
  const selectionHere = target?.selection && a.publishProject && savedProject && savedProject.toLowerCase() === a.publishProject.toLowerCase() ? target.selection : null;
  const followed = useRef('');
  useEffect(() => {
    if (!savedProject || followed.current === base) return;
    followed.current = base;
    const p = a.adoProjects.find((x) => x.toLowerCase() === savedProject.toLowerCase());
    if (p && p !== a.publishProject) a.setPublishProject(p);
  }, [savedProject, base, a]);
  const approved = view.workspace.cases.filter((c) => decisionOf(c) === 'approved').length;
  const preview = async (o: PreviewOptions = opts) => {
    setBusy(true); setErr(null);
    try {
      const dest = view.workspace.publicationDestination as { newSuiteName?: string } | null;
      if (dest?.newSuiteName !== name.trim()) ws.setView(await put<WorkspaceView>(`${base}/workspace/destination`, { expectedRevision: view.workspace.revision, destination: { newSuiteName: name.trim() } }));
      const p = await post<{ plan: { publicationId: string } }>(`/api/stories/${resolved!.storyId}/publications/preview`, { runId, policy: 'simplified', ...(o.cross ? { crossProjectLink: true } : {}), ...(Object.values(o.fieldValues).some((v) => v.trim()) ? { fieldValues: Object.fromEntries(Object.entries(o.fieldValues).filter(([, v]) => v.trim()).map(([k, v]) => [k, v.trim()])) } : {}), ...(o.replace ? { replaceFieldValues: true } : {}) });
      setPubId(p.plan.publicationId); await loadPubs();
    } catch (e) { setErr(errorText(e)); } finally { setBusy(false); }
  };
  if (!settings?.ado) return <Notice kind="warn">{settings?.adoError ?? 'Azure DevOps is not configured.'}</Notice>;
  return (
    <div className="stack" data-testid="publish">
      <Notice>{approved} approved case{approved === 1 ? '' : 's'} will be published. Rejected cases and cases still waiting for a decision are not published. {!settings.ado.writesEnabled && 'Publishing is switched off on this machine, so you can preview but not write.'}</Notice>
      <ProjectChoice />
      <Target ws={ws} onChanged={() => setTargetTick((t) => t + 1)} />
      <section className="panel stack">
        <div className="step"><span className="step-no">2</span><h2>Suite for this story</h2></div>
        <label>New suite name<input aria-label="New suite name" value={name} onChange={(e) => setName(e.target.value)} maxLength={256} /></label>
        {selectionHere && <div className="stack" data-testid="suite-destination"><span className="muted small">This suite will be created directly under the selected parent suite, and the approved cases go into it:</span><Breadcrumb path={selectionHere.content.suitePath} label="Where the new suite is created" /></div>}
        <div className="toolbar">
          <button disabled={busy || !selectionHere || !name.trim() || approved === 0} onClick={() => { setOpts(NO_OPTIONS); void preview(NO_OPTIONS); }}>Preview publication</button>
          <span className="muted small">The preview reads Azure DevOps and writes nothing.</span>
          {pubs.length > 1 && <label>Earlier previews<select value={pubId} onChange={(e) => setPubId(e.target.value)}>{pubs.map((p) => <option key={p.publicationId} value={p.publicationId}>{p.publicationId} · {p.status}</option>)}</select></label>}
        </div>
        {!selectionHere && <p className="muted small">Choose the destination in step 1 first.</p>}
        {approved === 0 && <p className="muted small">Approve at least one test case first.</p>}
        {err && <Notice kind="bad">{err}</Notice>}
      </section>
      {pubId && <Plan key={`${pubId}-${targetTick}`} pubId={pubId} selection={selectionHere} opts={opts} setOpts={setOpts} onUpdate={async (o) => { await preview(o); }} />}
    </div>
  );
}
