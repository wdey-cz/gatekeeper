import { useEffect, useRef, useState } from 'react';
import { ApiError, post, request, type GapView, type ReviewView } from '../api';
import { Badge, errorText, Notice } from '../components';

/** The most characters one answer can have (the Review answer route's own limit). */
export const MAX_ANSWER = 1000;

/**
 * One analysis assumption (a GAP-A gap) with its answer, answerable in place. Every instance of the same gap reads the one shared Review
 * view of the page, so an answer saved, replaced or cleared here shows everywhere at once. The answer is a reviewer clarification: it never
 * edits a test case, an approval or the requirement coverage. A stale revision is refused by the server; the view is then reloaded and the
 * person's unsaved text is kept, so a newer answer is never overwritten unseen.
 */
export function AssumptionAnswer({ gap, base, revision, onView, onReload, anchor, focusNonce }: {
  gap: GapView; base: string; revision: number; onView: (v: ReviewView) => void; onReload: () => Promise<void>; anchor: string; focusNonce?: number;
}) {
  const answered = gap.answer !== null;
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [confirmClear, setConfirmClear] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const open = !answered || editing;

  // Navigation from a test case: bring this control into view and put the cursor where the person acts next.
  useEffect(() => {
    if (!focusNonce) return;
    box.current?.scrollIntoView({ block: 'center' });
    if (input.current) input.current.focus(); else box.current?.focus();
  }, [focusNonce]);

  const failed = async (e: unknown): Promise<void> => {
    if (e instanceof ApiError && e.code === 'stale') {
      setErr('Someone changed the assumption answers since this page loaded. The latest answers are shown now; your text is kept. Check it and save again.');
      setEditing(true);
      await onReload();
    } else setErr(errorText(e));
  };
  const save = async (): Promise<void> => {
    setBusy(true); setErr(null);
    try {
      onView(await post<ReviewView>(`${base}/gaps/${gap.gapId}/answer`, { expectedRevision: revision, answer: draft.trim() }));
      setEditing(false); setDraft('');
    } catch (e) { await failed(e); } finally { setBusy(false); }
  };
  const clear = async (): Promise<void> => {
    setBusy(true); setErr(null);
    try {
      onView(await request<ReviewView>('DELETE', `${base}/gaps/${gap.gapId}/answer`, { expectedRevision: revision }));
      setConfirmClear(false); setEditing(false); setDraft('');
    } catch (e) { await failed(e); } finally { setBusy(false); }
  };
  const text = draft.trim();
  const tooLong = draft.length > MAX_ANSWER;

  return (
    <div ref={box} id={anchor} tabIndex={-1} className={`assumption ${answered ? 'answered' : 'unanswered'}`} data-testid={`assumption-${gap.gapId}`} data-gap={gap.gapId} data-answered={answered ? 'yes' : 'no'}>
      <div className="assumption-head">
        <span className="mono small">{gap.gapId}</span>
        <Badge kind={answered ? 'ok' : 'warn'}>{answered ? 'Answered' : 'Unanswered'}</Badge>
      </div>
      <div className="assumption-text"><span className="lbl">Assumption</span>{gap.text}</div>
      {answered && !editing && (
        <div className="assumption-answer" data-testid="assumption-answer">
          <div><span className="lbl">Answer</span>{gap.answer!.text}</div>
          <div className="muted small">Answered by {gap.answer!.by} · {new Date(gap.answer!.at).toLocaleString()}</div>
        </div>
      )}
      {open && (
        <div className="stack tight">
          <label className="small">{answered ? 'Replace the answer' : 'Your answer'}
            <textarea ref={input} rows={2} value={draft} aria-label={`Answer for ${gap.gapId}`} onChange={(e) => setDraft(e.target.value)} disabled={busy} />
          </label>
          <div className="toolbar">
            <span className={`small ${tooLong ? 'over' : 'muted'}`} data-testid="answer-count">{draft.length} / {MAX_ANSWER}</span>
            <button className="small" disabled={busy || text.length === 0 || tooLong} onClick={() => void save()}>Save answer</button>
            {editing && <button className="small secondary" disabled={busy} onClick={() => { setEditing(false); setDraft(''); setErr(null); }}>Cancel</button>}
          </div>
        </div>
      )}
      {answered && !editing && !confirmClear && (
        <div className="toolbar">
          <button className="small secondary" disabled={busy} onClick={() => { setEditing(true); setDraft(gap.answer!.text); setErr(null); }}>Edit answer</button>
          <button className="small secondary" disabled={busy} onClick={() => { setConfirmClear(true); setErr(null); }}>Clear answer</button>
        </div>
      )}
      {answered && confirmClear && (
        <div className="toolbar" data-testid="confirm-clear">
          <span className="small">Clear this answer? The assumption becomes unanswered again (the answer stays in its history).</span>
          <button className="small danger" disabled={busy} onClick={() => void clear()}>Confirm clear</button>
          <button className="small secondary" disabled={busy} onClick={() => setConfirmClear(false)}>Cancel</button>
        </div>
      )}
      {err && <Notice kind="bad">{err}</Notice>}
      <p className="hint">Answering this assumption does not change requirement coverage or test case content.</p>
    </div>
  );
}
