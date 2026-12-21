import { useCallback, useEffect, useRef, useState } from 'react';
import { del, get, post, type RunOnlyRow, type RunOnlyView, type SuiteDiscovery, type SuitePreview, type WikiPreview } from './api';
import { Badge, errorText, Notice } from './components';
import { useApp } from './state';

/**
 * The compact Test resources section of Generate & Plan (GateKeeper V2). A story's resources are of three kinds, each with its
 * own input and purpose: a Wiki page (application knowledge, retrieved read-only and previewed), an existing test suite
 * (test cases with steps, retrieved read-only and previewed) and a manual instruction. A resource is available as soon as it
 * is added (no separate review step, owner decision 2026-12-12); only intact, available resources can be selected, and only
 * selected ones are given to a run.
 * All checks, retrieval and storage happen in the backend; this component only calls the existing routes.
 */

type Kind = 'wiki' | 'suite' | 'instruction';
const MAX_CASES = 10;
const TYPE_LABEL: Record<string, string> = { wiki: 'Wiki', 'ado-suite': 'Existing suite', instruction: 'Instruction', link: 'Link', document: 'Document' };
const str = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');
const when = (v: unknown): string => { const s = str(v); const d = s ? new Date(s) : null; return d && !Number.isNaN(d.getTime()) ? d.toLocaleString() : s; };

/** Where the resource came from, in plain words. */
function sourceText(r: RunOnlyRow): string {
  const d = r.detail;
  if (r.type === 'wiki') return `Wiki ${str(d.wikiName)} · ${str(d.pagePath)}`;
  if (r.type === 'ado-suite') return `Plan ${str(d.planName)} (#${str(d.planId)}) · ${str(d.suitePath) || str(d.suiteName)} · ${Array.isArray(d.caseIds) ? d.caseIds.length : 0} test cases`;
  if (r.type === 'link') return str(d.url);
  if (r.type === 'document') return str(d.fileName);
  return `Written by ${r.submittedBy}`;
}
/** Whether the stored content is there and unchanged (retrieved kinds also say when they were retrieved). */
function retrievalText(r: RunOnlyRow): { kind: 'ok' | 'bad'; text: string } {
  if (r.integrity !== 'ok') return { kind: 'bad', text: r.integrity === 'missing' ? 'Content missing' : 'Content changed after review' };
  if (r.type === 'wiki' || r.type === 'ado-suite') return { kind: 'ok', text: `Retrieved ${when(r.detail.retrievedAt)}` };
  return { kind: 'ok', text: 'Saved' };
}
function previewBody(r: RunOnlyRow): string {
  const d = r.detail;
  if (r.type === 'wiki' || r.type === 'document') return str(d.text);
  if (r.type === 'ado-suite') return `Test cases: ${Array.isArray(d.caseIds) ? d.caseIds.join(', ') : ''}`;
  if (r.type === 'link') return `${str(d.key)}: ${str(d.url)} (listed as text only; never opened)`;
  return str(d.body);
}

export const usable = (r: RunOnlyRow): boolean => r.status === 'accepted' && r.integrity === 'ok';

function WikiForm({ base, busy, onSaved, onCancel }: { base: string; busy: boolean; onSaved: (v: RunOnlyView) => void; onCancel: () => void }) {
  const [url, setUrl] = useState('');
  const [preview, setPreview] = useState<WikiPreview | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const run = async (fn: () => Promise<void>) => { setErr(null); setWorking(true); try { await fn(); } catch (e) { setErr(errorText(e)); } finally { setWorking(false); } };
  const looksLikeWiki = /^https:\/\/dev\.azure\.com\/[^/]+\/[^/]+\/_wiki\/wikis\/[^/]+/i.test(url.trim());
  return (
    <div className="add-form" data-testid="add-wiki">
      <label>Wiki page link
        <input aria-label="Wiki page link" value={url} placeholder="https://dev.azure.com/…/_wiki/wikis/…/123/Page" onChange={(e) => { setUrl(e.target.value); setPreview(null); }} />
      </label>
      <p className="hint">Only Azure DevOps Wiki pages of the selected ADO project. Gatekeeper reads the page through Azure DevOps; the link itself is never opened.</p>
      {url.trim() && !looksLikeWiki && <p className="field-error">This is not an Azure DevOps Wiki page link.</p>}
      <div className="toolbar">
        <button type="button" className="secondary small" disabled={!looksLikeWiki || working || busy} onClick={() => void run(async () => setPreview(await post<WikiPreview>(`${base}/wiki/preview`, { url: url.trim() })))}>{working && !preview ? 'Retrieving…' : 'Retrieve page'}</button>
        <button type="button" className="link" onClick={onCancel}>Cancel</button>
      </div>
      {preview && (
        <div className="preview" data-testid="wiki-preview">
          <div><strong>{preview.document.name}</strong> <span className="muted small">{preview.source.wikiName} · {preview.source.pagePath} · {preview.chars.toLocaleString()} characters</span></div>
          {preview.problems.length > 0 && <Notice kind="warn">This page cannot be stored: {preview.problems.map((p) => p.message).join(' ')}</Notice>}
          {preview.notes.length > 0 && <p className="hint">{preview.notes.join(' ')}</p>}
          {preview.text && <pre className="text">{preview.text}</pre>}
          <div><button type="button" className="small" disabled={!preview.storable || !preview.previewSha256 || working || busy} onClick={() => void run(async () => onSaved(await post<RunOnlyView>(base, { type: 'wiki', url: url.trim(), expectedPreviewSha256: preview.previewSha256 })))}>Add resource</button></div>
        </div>
      )}
      {err && <Notice kind="bad">{err}</Notice>}
    </div>
  );
}

/**
 * Reads the test plan and suite IDs from an Azure DevOps Test Plans link of the configured organization and selected
 * project (for example https://dev.azure.com/<org>/<project>/_testPlans/define?planId=1&suiteId=2). The link is only
 * read as an identifier in the browser: it is never opened, fetched or sent to the server, only the two IDs are.
 */
export function parseSuiteLink(raw: string, organization: string | null, project: string | null): { planId: number; suiteId: number } | { error: string } {
  let u: URL;
  try { u = new URL(raw.trim()); } catch { return { error: 'This is not a link. Paste the address of the suite from Azure DevOps Test Plans.' }; }
  if (u.protocol !== 'https:' || u.hostname.toLowerCase() !== 'dev.azure.com' || u.username || u.password || u.port) return { error: 'Only Azure DevOps links on https://dev.azure.com are accepted.' };
  let seg: string[];
  try { seg = u.pathname.split('/').filter(Boolean).map((x) => decodeURIComponent(x)); } catch { return { error: 'The link is malformed.' }; }
  if (seg.length < 3 || !/^_test(Plans|Management)$/i.test(seg[2])) return { error: 'This is not an Azure DevOps Test Plans link (it should contain _testPlans and planId and suiteId).' };
  if (organization && seg[0].toLowerCase() !== organization.toLowerCase()) return { error: `The link names the organization ${seg[0]}, not the configured one.` };
  if (project && seg[1].toLowerCase() !== project.toLowerCase()) return { error: `The link names the project ${seg[1]}, but ${project} is selected.` };
  const id = (k: string): number | null => { const v = u.searchParams.get(k) ?? ''; return /^\d{1,10}$/.test(v) && Number(v) > 0 ? Number(v) : null; };
  const planId = id('planId');
  const suiteId = id('suiteId');
  if (!planId || !suiteId) return { error: 'The link must contain both planId and suiteId.' };
  return { planId, suiteId };
}

/** Consecutive groups of at most `size` cases (the backend's limit per suite resource). */
const groupsOf = <T,>(items: T[], size: number): T[][] => Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, i * size + size));

function SuiteForm({ base, busy, onSaved, onCancel }: { base: string; busy: boolean; onSaved: (v: RunOnlyView) => void; onCancel: () => void }) {
  const { settings, adoProject } = useApp();
  const [planId, setPlanId] = useState('');
  const [suiteId, setSuiteId] = useState('');
  const [link, setLink] = useState('');
  const [found, setFound] = useState<SuiteDiscovery | null>(null);
  const [usedRef, setUsedRef] = useState<{ planId: number; suite: number } | null>(null);
  const [picked, setPicked] = useState<number[]>([]);
  const [previews, setPreviews] = useState<Array<{ cases: number[]; p: SuitePreview }>>([]);
  const [err, setErr] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const run = async (fn: () => Promise<void>) => { setErr(null); setNote(null); setWorking(true); try { await fn(); } catch (e) { setErr(errorText(e)); } finally { setWorking(false); } };
  const idOk = (v: string) => /^\d{1,10}$/.test(v.trim()) && Number(v) > 0;
  const reset = () => { setFound(null); setUsedRef(null); setPicked([]); setPreviews([]); };

  // IDs win when both are given; otherwise the link is used.
  const idsGiven = idOk(planId) && idOk(suiteId);
  const parsed = !idsGiven && link.trim() ? parseSuiteLink(link, settings?.ado?.organization ?? null, adoProject) : null;
  const ref = idsGiven ? { planId: Number(planId), suite: Number(suiteId) } : parsed && !('error' in parsed) ? { planId: parsed.planId, suite: parsed.suiteId } : null;
  const eligible = found ? found.cases.filter((c) => c.eligible).map((c) => c.testCaseId) : [];
  const allPicked = eligible.length > 0 && eligible.every((id) => picked.includes(id));
  const groups = groupsOf(picked, MAX_CASES);
  const storable = previews.length > 0 && previews.length === groups.length && previews.every((x) => x.p.storable && x.p.retrievalSha256);

  const retrieve = () => run(async () => {
    const out: Array<{ cases: number[]; p: SuitePreview }> = [];
    for (const cases of groups) out.push({ cases, p: await post<SuitePreview>('/api/library/suites/retrieve', { ...usedRef!, caseIds: cases }) });
    setPreviews(out);
  });
  // One resource per group of at most 10 cases; a failure stops the rest and says which parts were saved.
  const save = () => run(async () => {
    const name = found!.source.suiteName || `Suite ${found!.source.suiteId}`;
    let last: RunOnlyView | null = null;
    for (let i = 0; i < previews.length; i += 1) {
      const title = previews.length > 1 ? `${name} (part ${i + 1} of ${previews.length})` : undefined;
      try {
        last = await post<RunOnlyView>(base, { type: 'ado-suite', ...usedRef!, caseIds: previews[i].cases, expectedRetrievalSha256: previews[i].p.retrievalSha256, ...(title ? { title } : {}) });
      } catch (e) {
        if (last) { onSaved(last); setNote(`Parts 1 to ${i} were added. Part ${i + 1} was not: ${errorText(e)}`); return; }
        throw e;
      }
    }
    if (last) onSaved(last);
  });

  return (
    <div className="add-form" data-testid="add-suite">
      <div className="row">
        <label>Test plan ID<input aria-label="Test plan ID" inputMode="numeric" value={planId} onChange={(e) => { setPlanId(e.target.value); reset(); }} /></label>
        <label>Suite ID<input aria-label="Suite ID" inputMode="numeric" value={suiteId} onChange={(e) => { setSuiteId(e.target.value); reset(); }} /></label>
      </div>
      <label className="suite-link">Or suite link
        <input aria-label="Suite link" value={link} placeholder="https://dev.azure.com/…/_testPlans/define?planId=…&suiteId=…" onChange={(e) => { setLink(e.target.value); reset(); }} />
      </label>
      {parsed && 'error' in parsed && <p className="field-error">{parsed.error}</p>}
      {parsed && !('error' in parsed) && <p className="field-ok">Plan {parsed.planId}, suite {parsed.suiteId} from the link.</p>}
      <div className="toolbar">
        <button type="button" className="secondary small" disabled={!ref || working || busy} onClick={() => void run(async () => { reset(); setFound(await post<SuiteDiscovery>('/api/library/suites/discover', ref!)); setUsedRef(ref); })}>Find test cases</button>
        <button type="button" className="link" onClick={onCancel}>Cancel</button>
      </div>
      <p className="hint">A static suite of a test plan in the selected Azure DevOps project, by plan and suite ID or by its Test Plans link (only the IDs are used; the link is never opened). Steps and expected results are retrieved read-only. More than {MAX_CASES} cases are saved as several resources of up to {MAX_CASES} cases each.</p>
      {found && (
        <div className="preview" data-testid="suite-cases">
          <div><strong>{found.source.suiteName || `Suite ${found.source.suiteId}`}</strong> <span className="muted small">{found.source.planName} · {found.source.suitePath} · {found.members} test case{found.members === 1 ? '' : 's'}</span></div>
          {found.incomplete && <Notice kind="warn">{found.incomplete}</Notice>}
          <label className="check select-all"><input type="checkbox" aria-label="Select all test cases" disabled={!eligible.length} checked={allPicked}
            onChange={(e) => { setPreviews([]); setPicked(e.target.checked ? eligible : []); }} />Select all ({eligible.length})</label>
          <ul className="case-picks">
            {found.cases.map((c) => (
              <li key={c.testCaseId}>
                <label className="check"><input type="checkbox" disabled={!c.eligible} checked={picked.includes(c.testCaseId)}
                  onChange={(e) => { setPreviews([]); setPicked((p) => (e.target.checked ? [...p, c.testCaseId] : p.filter((x) => x !== c.testCaseId))); }} />
                  <span className="mono">{c.testCaseId}</span> {c.title ?? c.titleWithheld ?? 'Untitled'}</label>
                {!c.eligible && c.reason && <span className="muted small"> {c.reason}</span>}
              </li>
            ))}
          </ul>
          <div className="toolbar">
            <button type="button" className="secondary small" disabled={!picked.length || working || busy} onClick={() => void retrieve()}>Retrieve selected ({picked.length})</button>
            {groups.length > 1 && <span className="muted small">Saved as {groups.length} resources of up to {MAX_CASES} cases.</span>}
          </div>
        </div>
      )}
      {previews.length > 0 && (
        <div className="preview" data-testid="suite-preview">
          {storable
            ? <Notice>Retrieved {picked.length} test case{picked.length === 1 ? '' : 's'} completely{previews.length > 1 ? ` in ${previews.length} parts` : ''}. Check them, then add the suite.</Notice>
            : <Notice kind="warn">The retrieval is incomplete and cannot be stored: {previews.flatMap((x, i) => x.p.problems.map((p) => `${previews.length > 1 ? `Part ${i + 1}: ` : ''}${p.testCaseId ? `Test case ${p.testCaseId}: ` : ''}${p.message}`)).join(' ')}</Notice>}
          {previews.flatMap((x) => x.p.cases).map((c) => (
            <details key={c.testCaseId}>
              <summary><span className="mono">{c.testCaseId}</span> {c.title ?? 'Untitled'} <span className="muted small">{c.steps} step{c.steps === 1 ? '' : 's'}</span> {c.complete ? <Badge kind="ok">complete</Badge> : <Badge kind="bad">incomplete</Badge>}</summary>
              {c.text ? <pre className="text">{c.text}</pre> : <p className="muted small">{c.notes.join(' ') || 'No readable steps.'}</p>}
            </details>
          ))}
          <div><button type="button" className="small" disabled={!storable || working || busy} onClick={() => void save()}>Add resource{previews.length > 1 ? `s (${previews.length})` : ''}</button></div>
        </div>
      )}
      {note && <Notice kind="warn">{note}</Notice>}
      {err && <Notice kind="bad">{err}</Notice>}
    </div>
  );
}

function InstructionForm({ base, busy, onSaved, onCancel }: { base: string; busy: boolean; onSaved: (v: RunOnlyView) => void; onCancel: () => void }) {
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const save = async () => { setErr(null); setWorking(true); try { onSaved(await post<RunOnlyView>(base, { type: 'instruction', title: title.trim(), body: body.trim() })); } catch (e) { setErr(errorText(e)); } finally { setWorking(false); } };
  return (
    <div className="add-form" data-testid="add-instruction">
      <label>Title<input aria-label="Instruction title" value={title} maxLength={400} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. Focus on duplicate identifiers" /></label>
      <label>Instruction<textarea aria-label="Instruction text" rows={3} value={body} onChange={(e) => setBody(e.target.value)} placeholder="e.g. Use only synthetic test data. Pay special attention to negative scenarios." /></label>
      <div className="toolbar">
        <button type="button" className="small" disabled={!title.trim() || !body.trim() || working || busy} onClick={() => void save()}>Add resource</button>
        <button type="button" className="link" onClick={onCancel}>Cancel</button>
      </div>
      {err && <Notice kind="bad">{err}</Notice>}
    </div>
  );
}

export function TestResources({ storyId, locked, selected, setSelected }: { storyId: number | null; locked: boolean; selected: string[]; setSelected: (ids: string[]) => void }) {
  const [view, setView] = useState<RunOnlyView | null>(null);
  const [kind, setKind] = useState<Kind | ''>('');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const base = storyId ? `/api/stories/${storyId}/run-only-resources` : null;
  const current = useRef(base);
  current.current = base;

  // A story's resources are never shown under another story; a late answer for an earlier story is dropped.
  useEffect(() => {
    let live = true;
    setView(null); setErr(null); setKind('');
    if (base) get<RunOnlyView>(base).then((v) => { if (live) setView(v); }).catch((e) => { if (live) setErr(errorText(e)); });
    return () => { live = false; };
  }, [base]);
  // A selection only ever holds resources that can be used now.
  useEffect(() => { if (view) { const ok = selected.filter((id) => view.resources.some((r) => r.id === id && usable(r))); if (ok.length !== selected.length) setSelected(ok); } }, [view, selected, setSelected]);

  const act = useCallback(async (fn: () => Promise<RunOnlyView>) => {
    if (!base) return;
    setErr(null); setBusy(true);
    try { const v = await fn(); if (current.current === base) setView(v); } catch (e) { setErr(errorText(e)); get<RunOnlyView>(base).then((v) => { if (current.current === base) setView(v); }).catch(() => undefined); } finally { setBusy(false); }
  }, [base]);
  const saved = (v: RunOnlyView) => { setView(v); setKind(''); };
  const rows = (view?.resources ?? []).filter((r) => r.status !== 'retired');
  const disabled = locked || busy;

  return (
    <div className="resources-box" data-testid="test-resources">
      {!base && <p className="hint">Enter a valid story first. Resources belong to one story.</p>}
      {base && rows.length > 0 && (
        <ul className="res-list">
          {rows.map((r) => {
            const ret = retrievalText(r);
            const canUse = usable(r);
            return (
              <li key={r.id} className="res-row" data-resource={r.id}>
                <label className="check res-use" title={canUse ? 'Use in this run' : 'This resource cannot be used'}>
                  <input type="checkbox" aria-label={`Use ${r.name} in this run`} disabled={!canUse || locked} checked={selected.includes(r.id)}
                    onChange={(e) => setSelected(e.target.checked ? [...selected, r.id] : selected.filter((x) => x !== r.id))} />
                </label>
                <span className={`res-type res-${r.type}`}>{TYPE_LABEL[r.type] ?? r.type}</span>
                <div className="res-main">
                  <div className="res-title">{r.name}</div>
                  <div className="res-meta">{sourceText(r)} · <span className={ret.kind === 'bad' ? 'bad-text' : ''}>{ret.text}</span></div>
                  {r.warnings.map((w) => <div key={w} className="res-meta">{w}</div>)}
                  <details className="res-detail"><summary>Preview</summary><pre className="text">{previewBody(r)}</pre></details>
                </div>
                <div className="res-status">
                  {!canUse && <><Badge kind="warn">Not available</Badge>
                      {r.integrity === 'ok' && <span className="muted small">{r.status === 'rejected' ? 'Rejected earlier' : 'Added under the earlier review step; remove it and add it again'}</span>}</>}
                </div>
                <div className="res-actions">
                  <button className="icon" aria-label={`Remove ${r.name}`} title={r.status === 'accepted' ? 'Remove (kept in history, no longer used)' : 'Delete'} disabled={disabled}
                    onClick={() => {
                      if (r.status === 'accepted') void act(() => post<RunOnlyView>(`${base}/${r.id}/retire`, {}));
                      else if (window.confirm(`Delete ${r.name}? Its stored content is removed.`)) void act(() => del<RunOnlyView>(`${base}/${r.id}`));
                    }}>×</button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {base && view && rows.length === 0 && !kind && <p className="hint">No resources for this story yet.</p>}
      {base && kind === 'wiki' && <WikiForm base={base} busy={disabled} onSaved={saved} onCancel={() => setKind('')} />}
      {base && kind === 'suite' && <SuiteForm base={base} busy={disabled} onSaved={saved} onCancel={() => setKind('')} />}
      {base && kind === 'instruction' && <InstructionForm base={base} busy={disabled} onSaved={saved} onCancel={() => setKind('')} />}
      <div className="res-add">
        <select aria-label="Add resource" className="add-select" value="" disabled={!base || locked} onChange={(e) => setKind(e.target.value as Kind)}>
          <option value="">+ Add resource</option>
          <option value="wiki">Wiki link</option>
          <option value="suite">Existing test suite</option>
          <option value="instruction">Manual instruction</option>
        </select>
        <span className="hint">Wiki pages, existing suites or plain instructions. Tick the ones to use in this run.</span>
      </div>
      {err && <Notice kind="bad">{err}</Notice>}
    </div>
  );
}
