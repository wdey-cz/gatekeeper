import { useState } from 'react';
import { post, type DocPreview } from './api';
import { errorText, Notice, STAGE_CHOICES } from './components';

/** What the caller turns into its own API request (the library and a story's resources use different routes). */
export type NewResource =
  | { type: 'instruction'; title: string; body: string; stages: string[] }
  | { type: 'link'; key: string; url: string; stages: string[] }
  | { type: 'document'; name: string; dataBase64: string; expectedPreviewSha256: string; stages: string[] };

const readBase64 = (file: File): Promise<string> => new Promise((resolve, reject) => {
  const r = new FileReader();
  r.onerror = () => reject(new Error('The file could not be read.'));
  r.onload = () => resolve(String(r.result).split(',')[1] ?? '');
  r.readAsDataURL(file);
});

/**
 * One form for the three kinds of resource a person can add. A document is previewed first (nothing is stored), and only the
 * previewed content can be saved. Stages apply to the project library only (story resources use their fixed stages).
 */
export function AddResource({ withStages, busy, onAdd }: { withStages: boolean; busy: boolean; onAdd: (r: NewResource) => Promise<boolean> }) {
  const [kind, setKind] = useState<'instruction' | 'link' | 'document'>('instruction');
  const [title, setTitle] = useState(''); const [body, setBody] = useState('');
  const [key, setKey] = useState(''); const [url, setUrl] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<{ p: DocPreview; b64: string } | null>(null);
  const [stageIds, setStageIds] = useState<string[]>(STAGE_CHOICES.map((s) => s.id));
  const [error, setError] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const stages = STAGE_CHOICES.filter((s) => stageIds.includes(s.id)).flatMap((s) => [...s.stages]);

  const run = async (fn: () => Promise<void>) => { setError(null); setWorking(true); try { await fn(); } catch (e) { setError(errorText(e)); } finally { setWorking(false); } };
  const reset = () => { setTitle(''); setBody(''); setKey(''); setUrl(''); setFile(null); setPreview(null); };
  const doPreview = () => run(async () => {
    if (!file) return;
    const b64 = await readBase64(file);
    setPreview({ p: await post<DocPreview>('/api/library/documents/preview', { name: file.name, dataBase64: b64 }), b64 });
  });
  const save = () => run(async () => {
    let ok = false;
    if (kind === 'instruction') ok = await onAdd({ type: 'instruction', title, body, stages });
    else if (kind === 'link') ok = await onAdd({ type: 'link', key, url, stages });
    else if (preview?.p.storable && preview.p.previewSha256 && file) ok = await onAdd({ type: 'document', name: file.name, dataBase64: preview.b64, expectedPreviewSha256: preview.p.previewSha256, stages });
    if (ok) reset(); // a refused addition keeps what was typed, so it can be corrected
  });
  const ready = kind === 'instruction' ? title.trim() && body.trim() : kind === 'link' ? key.trim() && url.trim() : Boolean(preview?.p.storable);

  return (
    <form className="panel stack" onSubmit={(e) => { e.preventDefault(); void save(); }} aria-label="Add a resource">
      <h3>Add a resource</h3>
      <div className="toolbar">
        {(['instruction', 'link', 'document'] as const).map((k) => (
          <label key={k} className="check"><input type="radio" name="kind" checked={kind === k} onChange={() => { setKind(k); setError(null); }} />{k === 'instruction' ? 'Instruction' : k === 'link' ? 'Reference link' : 'Document'}</label>
        ))}
      </div>
      {kind === 'instruction' && <>
        <label>Title<input value={title} maxLength={400} onChange={(e) => setTitle(e.target.value)} /></label>
        <label>Instruction<textarea rows={4} value={body} onChange={(e) => setBody(e.target.value)} /></label>
      </>}
      {kind === 'link' && <div className="row">
        <label>Name<input value={key} maxLength={80} onChange={(e) => setKey(e.target.value)} placeholder="style_guide" /></label>
        <label>Address (https)<input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://docs.example.com/page" /></label>
        <span className="muted small">Links are listed as text only. They are never opened or fetched.</span>
      </div>}
      {kind === 'document' && <div className="stack">
        <label>File (TXT, Markdown, PDF, DOCX, XLSX, JSON or ZIP of JSON and text files)<input type="file" accept=".txt,.md,.pdf,.docx,.xlsx,.json,.zip" onChange={(e) => { setFile(e.target.files?.[0] ?? null); setPreview(null); setError(null); }} /></label>
        <div><button type="button" className="secondary" disabled={!file || working || busy} onClick={() => void doPreview()}>Preview (stores nothing)</button></div>
        {preview && (preview.p.storable
          ? <Notice>Read {preview.p.chars.toLocaleString()} characters. Check the preview, then add it. Only exactly this content can be saved.</Notice>
          : <Notice kind="warn">This file cannot be stored: {preview.p.problems.map((x) => x.message).join(' ') || 'it could not be read.'}</Notice>)}
      </div>}
      {withStages && (
        <fieldset><legend>Used for</legend>
          <div className="toolbar">{STAGE_CHOICES.map((s) => (
            <label key={s.id} className="check"><input type="checkbox" checked={stageIds.includes(s.id)} onChange={(e) => setStageIds(e.target.checked ? [...stageIds, s.id] : stageIds.filter((x) => x !== s.id))} />{s.label}</label>
          ))}</div>
        </fieldset>
      )}
      {error && <Notice kind="bad">{error}</Notice>}
      {/* The project library keeps its review step; story resources are available as soon as they are added (V2, 2026-12-12). */}
      <div><button type="submit" disabled={!ready || working || busy || (withStages && !stages.length)}>{withStages ? 'Add for review' : 'Add resource'}</button> <span className="muted small">{withStages ? 'It starts as pending. Nothing is used until a person accepts it.' : 'Story resources are available as soon as they are added.'}</span></div>
    </form>
  );
}
