import { useCallback, useEffect, useState } from 'react';
import { AddResource, type NewResource } from './AddResource';
import { get, post, type Detail, type LibraryEntry, type LibraryView } from './api';
import { errorText, Notice, ResourceTable, Text, type Row, type RowActions } from './components';

export const detailBody = (d: Detail | Record<string, unknown> | null) => {
  if (!d) return <span className="muted">No content.</span>;
  const x = d as Record<string, any>;
  if (x.link) return <Text>{`${x.link.key}: ${x.link.url}`}</Text>;
  if (x.key && x.url) return <Text>{`${x.key}: ${x.url}`}</Text>;
  const body = x.instruction?.body ?? x.body;
  if (typeof body === 'string') return <Text>{body}</Text>;
  if (x.document || x.fileName) { const doc = x.document ?? x; return <Text>{`${doc.fileName} (${doc.format}, ${doc.bytes} bytes)${typeof x.text === 'string' ? `\n\n${x.text.slice(0, 4000)}${x.text.length > 4000 ? '\n[shown shortened here; the stored text is complete]' : ''}` : ''}`}</Text>; }
  const s = x.suite ?? x;
  if (s.suiteName) return <Text>{`${s.planName} / ${s.suitePath} (suite ${s.suiteId ?? ''}), cases ${(s.caseIds ?? []).join(', ')}`}</Text>;
  return <span className="muted">No content.</span>;
};

const toRow = (e: LibraryEntry): Row => ({
  key: e.entryId, type: e.type, title: e.title, status: e.status, revision: e.currentRevision, stages: e.stages,
  submittedBy: e.submittedBy, submittedAt: e.submittedAt, reviewedBy: e.reviewedBy, reviewedAt: e.reviewedAt,
  changedOutside: !e.integrity.ok, problems: e.integrity.problems, warnings: e.warnings, effective: e.effective, body: detailBody(e.detail),
});

/** The permanent project library: accepted entries are available to runs only when a person selects them for a run. */
export function Library() {
  const [view, setView] = useState<LibraryView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => get<LibraryView>('/api/library').then(setView).catch((e) => setError(errorText(e))), []);
  useEffect(() => { void load(); }, [load]);

  const run = async (fn: () => Promise<unknown>): Promise<boolean> => { setError(null); setBusy(true); try { await fn(); await load(); return true; } catch (e) { setError(errorText(e)); await load(); return false; } finally { setBusy(false); } };
  const entry = (r: Row) => view!.entries.find((e) => e.entryId === r.key)!;
  const actions: RowActions = {
    accept: (r) => void run(() => { const e = entry(r); return post(`/api/library/${r.key}/accept`, { expectedRevision: view!.revision, expectedEntryRevision: e.currentRevision, expectedEntryHash: e.entryHash }); }),
    reject: (r, reason) => void run(() => post(`/api/library/${r.key}/reject`, { expectedRevision: view!.revision, expectedEntryRevision: entry(r).currentRevision, reason })),
    retire: (r, reason) => void run(() => post(`/api/library/${r.key}/retire`, { expectedRevision: view!.revision, reason })),
  };
  const add = (n: NewResource) => run(() => {
    const expectedRevision = view!.revision;
    if (n.type === 'instruction') return post('/api/library/instructions', { expectedRevision, title: n.title, body: n.body, stages: n.stages });
    if (n.type === 'link') return post('/api/library/links', { expectedRevision, key: n.key, url: n.url, stages: n.stages });
    return post('/api/library/documents', { expectedRevision, name: n.name, dataBase64: n.dataBase64, expectedPreviewSha256: n.expectedPreviewSha256, stages: n.stages });
  });
  const unregistered = view ? Object.values(view.unregistered).reduce((n, l) => n + l.length, 0) : 0;

  return (
    <div className="stack">
      <div className="panel">
        <h2>Project library</h2>
        <p className="muted">Reference material for the whole project. A resource is used by a run only after a person accepts it, and only when that run asks for the library.</p>
        {view && <p className="small muted">{view.counts.active} active, {view.counts.retired} retired. Stored in {view.folder}.</p>}
      </div>
      {error && <Notice kind="bad">{error}</Notice>}
      {unregistered > 0 && <Notice kind="warn">{unregistered} item(s) in the library folder are not registered. Unregistered content is never used.</Notice>}
      {view?.fileProblems.map((p) => <Notice key={p} kind="warn">{p}</Notice>)}
      <AddResource withStages busy={busy} onAdd={add} />
      <div className="panel">{view ? <ResourceTable rows={view.entries.map(toRow)} actions={actions} busy={busy} minReason={view.limits.minReasonChars} /> : <p className="muted">Loading…</p>}</div>
    </div>
  );
}
