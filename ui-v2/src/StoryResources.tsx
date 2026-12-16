import { useCallback, useEffect, useRef, useState } from 'react';
import { AddResource, type NewResource } from './AddResource';
import { del, get, post, type RunOnlyRow, type RunOnlyView } from './api';
import { errorText, Notice, ResourceTable, type Row, type RowActions } from './components';
import { detailBody } from './Library';

const toRow = (r: RunOnlyRow): Row => ({
  key: r.id, type: r.type, title: r.name, status: r.status, revision: r.revision, submittedBy: r.submittedBy, submittedAt: r.submittedAt,
  reviewedBy: r.reviewedBy, reviewedAt: r.reviewedAt, changedOutside: r.integrity !== 'ok',
  problems: r.integrity === 'missing' ? ['The stored content is missing.'] : r.integrity === 'changed' ? ['The stored content changed after it was reviewed.'] : [],
  warnings: r.integrity === 'ok' ? r.warnings : [], effective: r.status === 'accepted' && r.integrity === 'ok', body: detailBody(r.detail),
});

/** Resources that belong to one story. They are saved durably, never consumed, and each run freezes its own copy. */
export function StoryResources({ storyId }: { storyId: number | null }) {
  const [view, setView] = useState<RunOnlyView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const base = storyId ? `/api/stories/${storyId}/run-only-resources` : null;
  const current = useRef(base);
  current.current = base;
  // Refreshes after an action. An answer that arrives after another story was opened is dropped.
  const load = useCallback(async () => { if (!base) return; const v = await get<RunOnlyView>(base); if (current.current === base) setView(v); }, [base]);
  // A story's list is never shown under another story: the view is cleared on a change, and a late answer for an earlier story is ignored.
  useEffect(() => {
    let live = true;
    setView(null); setError(null);
    if (base) get<RunOnlyView>(base).then((v) => { if (live) setView(v); }).catch((e) => { if (live) setError(errorText(e)); });
    return () => { live = false; };
  }, [base]);

  if (!storyId || !base) return <div className="panel"><h2>Story resources</h2><p className="muted">Enter a story ID above to see and manage its resources.</p></div>;
  const run = async (fn: () => Promise<unknown>): Promise<boolean> => { setError(null); setBusy(true); try { await fn(); await load(); return true; } catch (e) { setError(errorText(e)); await load().catch(() => undefined); return false; } finally { setBusy(false); } };
  const row = (r: Row) => view!.resources.find((x) => x.id === r.key)!;
  const actions: RowActions = {
    accept: (r) => void run(() => post(`${base}/${r.key}/accept`, { expectedRevision: row(r).revision })),
    reject: (r) => void run(() => post(`${base}/${r.key}/reject`, { expectedRevision: row(r).revision })),
    retire: (r) => void run(() => post(`${base}/${r.key}/retire`, {})),
    remove: (r) => void run(() => del(`${base}/${r.key}`)),
    noReason: true,
  };
  const add = (n: NewResource) => run(() => post(base, n.type === 'instruction' ? { type: 'instruction', title: n.title, body: n.body } : n.type === 'link' ? { type: 'link', key: n.key, url: n.url } : { type: 'document', name: n.name, dataBase64: n.dataBase64, expectedPreviewSha256: n.expectedPreviewSha256 }));

  return (
    <div className="stack">
      <div className="panel">
        <h2>Story resources for {storyId}</h2>
        <p className="muted">{view?.notice ?? 'Reference material for this story only.'}</p>
      </div>
      {error && <Notice kind="bad">{error}</Notice>}
      <AddResource withStages={false} busy={busy} onAdd={add} />
      <div className="panel">{view ? <ResourceTable rows={view.resources.map(toRow)} actions={actions} busy={busy} /> : <p className="muted">Loading…</p>}</div>
    </div>
  );
}
