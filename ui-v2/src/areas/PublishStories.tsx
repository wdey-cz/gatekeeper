import { useState } from 'react';
import { getFor, runUrl, type ReviewRunEntry, type ReviewStoryEntry, type WorkingCase, type WorkspaceView } from '../api';
import { errorText, Notice } from '../components';
import { decisionOf } from './Review';
import { when, useStoryList, useStoryPick } from './StoryPicker';

/**
 * Publish, first step: the stories that have approved test cases. Read only and local: it uses the stored stories and runs
 * (`GET /api/review/stories`, no Azure DevOps call). A story is listed only when a run of it has at least one case with a current
 * approval in its review workspace, which is the backend's own count. Expanding a story reads that run's review workspace and shows only
 * the cases whose decision is "approved" (the same rule Review uses); pending, rejected and draft cases are never shown here.
 * One story at a time is chosen for publication, and choosing it opens the existing publication steps. Nothing is published here.
 */

/** Runs of a story that have approved cases, newest first (the list is already newest first). */
const approvedRuns = (s: ReviewStoryEntry): ReviewRunEntry[] => s.runs.filter((r) => (r.approvedCases ?? 0) > 0);

function Cases({ cases }: { cases: WorkingCase[] }) {
  if (cases.length === 0) return <p className="muted small">This run has no approved test cases.</p>;
  return (
    <div className="stack" data-testid="approved-cases">
      {cases.map((c) => (
        <details key={c.localCaseId} data-testid={`approved-case-${c.localCaseId}`}>
          <summary><strong>{c.localCaseId}</strong> {c.case.title} <span className="muted small">· {c.case.steps.length} step{c.case.steps.length === 1 ? '' : 's'}</span></summary>
          {c.case.objective && <p className="muted small">{c.case.objective}</p>}
          {c.case.preconditions.length > 0 && <p className="small"><strong>Preconditions:</strong> {c.case.preconditions.join('; ')}</p>}
          <table className="grid" aria-label={`Steps of ${c.localCaseId}`}>
            <thead><tr><th>#</th><th>Action</th><th>Expected result</th></tr></thead>
            <tbody>{c.case.steps.map((s, i) => <tr key={i}><td>{i + 1}</td><td>{s.action}</td><td>{s.expectedResult}</td></tr>)}</tbody>
          </table>
        </details>
      ))}
    </div>
  );
}

function StoryGroup({ story, onPublish }: { story: ReviewStoryEntry; onPublish: (s: ReviewStoryEntry, runId: string) => Promise<void> }) {
  const runs = approvedRuns(story);
  const [runId, setRunId] = useState(runs[0].runId);
  const [loaded, setLoaded] = useState<Record<string, WorkingCase[] | string>>({});
  const run = runs.find((r) => r.runId === runId) ?? runs[0];
  const shown = loaded[run.runId];
  const load = (r: ReviewRunEntry) => {
    if (loaded[r.runId] !== undefined) return;
    // The story's own project is named for this one read, so stories of different projects can be opened side by side.
    getFor<WorkspaceView | { workspace: null }>(`${runUrl(story.storyId, r.runId)}/workspace`, r.adoProject)
      .then((v) => setLoaded((cur) => ({ ...cur, [r.runId]: v.workspace ? (v as WorkspaceView).workspace.cases.filter((c) => decisionOf(c) === 'approved') : 'This run has no review workspace yet.' })))
      .catch((e) => setLoaded((cur) => ({ ...cur, [r.runId]: errorText(e) })));
  };
  return (
    <details className="panel stack" data-testid={`publish-story-${story.storyId}`} onToggle={(e) => { if (e.currentTarget.open) load(run); }}>
      <summary>
        <strong>#{story.storyId}</strong>{story.title ? <> · {story.title}</> : null}{run.adoProject ? <span className="muted small"> ({run.adoProject})</span> : null}
        {' '}<span className="chip" data-testid={`approved-count-${story.storyId}`}>{run.approvedCases} approved case{run.approvedCases === 1 ? '' : 's'}</span>
      </summary>
      <div className="stack">
        <div className="toolbar">
          {runs.length > 1
            ? <label>Run<select value={run.runId} onChange={(e) => { setRunId(e.target.value); const r = runs.find((x) => x.runId === e.target.value); if (r) load(r); }}>{runs.map((r) => <option key={r.runId} value={r.runId}>{r.runId} · {when(r.finishedAt)} · {r.approvedCases} approved</option>)}</select></label>
            : <span className="muted small">Run {run.runId} · {when(run.finishedAt)}</span>}
          <button className="primary" onClick={() => void onPublish(story, run.runId)}>Publish this story</button>
        </div>
        {shown === undefined && <p className="hint">Loading the approved test cases…</p>}
        {typeof shown === 'string' && <Notice kind="warn">{shown}</Notice>}
        {Array.isArray(shown) && <Cases cases={shown} />}
      </div>
    </details>
  );
}

export function PublishStories({ onPicked }: { onPicked: () => void }) {
  const { stories, listError } = useStoryList();
  const [error, setError] = useState<string | null>(null);
  const pick = useStoryPick(onPicked);
  const eligible = (stories ?? []).filter((s) => approvedRuns(s).length > 0);
  const choose = async (s: ReviewStoryEntry, runId: string) => { setError(null); try { await pick(s, runId); } catch (e) { setError(errorText(e)); } };
  return (
    <div className="stack" data-testid="publish-stories">
      <div className="panel">
        <h1>Publish</h1>
        <p className="muted">These stories have approved test cases. Open a story to inspect its approved cases, then choose it to publish them to Azure DevOps. Cases that are pending, rejected or still in draft are not listed, and nothing is published until you approve and confirm each step.</p>
      </div>
      {(listError || error) && <Notice kind="bad">{listError ?? error}</Notice>}
      {!stories && !listError && <p className="hint">Loading…</p>}
      {stories && eligible.length === 0 && <Notice kind="info">No story has an approved test case yet. Approve cases in Review first.</Notice>}
      {eligible.map((s) => <StoryGroup key={s.storyId} story={s} onPublish={choose} />)}
    </div>
  );
}
