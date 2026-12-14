import { useCallback, useEffect, useState } from 'react';
import { get, type ReviewStoryEntry } from '../api';
import { errorText, Notice } from '../components';
import { storyRequestInput, useApp } from '../state';

/**
 * The story and run selection shared by Review and Execute. Stories come from stored records only (`GET /api/review/stories`): a story is
 * listed when it has at least one completed, valid run. Choosing one selects its newest completed run; another completed run can be chosen.
 * Nothing is written here.
 */
export const when = (iso: string | null): string => (iso ? new Date(iso).toLocaleString() : 'unknown time');

/** The stored stories, loaded again whenever the app ticks. */
export function useStoryList() {
  const a = useApp();
  const [stories, setStories] = useState<ReviewStoryEntry[] | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const loadStories = useCallback(() => {
    get<{ stories: ReviewStoryEntry[] }>('/api/review/stories').then((r) => { setStories(r.stories); setListError(null); }).catch((e) => setListError(errorText(e)));
  }, []);
  useEffect(loadStories, [loadStories, a.tick]);
  return { stories, listError, loadStories };
}

/** Selects a story (resolving it through the existing story resolution) and one of its completed runs. */
export function useStoryPick(onPicked: () => void) {
  const a = useApp();
  return async (entry: ReviewStoryEntry, runId?: string): Promise<void> => {
    const adoProject = entry.runs.find((r) => r.runId === (runId ?? entry.latest.runId))?.adoProject ?? entry.runs[0]?.adoProject ?? null;
    const organization = a.settings?.storyScope?.organization ?? a.settings?.ado?.organization ?? null;
    const input = storyRequestInput(String(entry.storyId), organization, adoProject, a.adoProjects.length > 1);
    a.setStoryInput(String(entry.storyId));
    const r = await a.resolveStory(input);
    if (r) { a.setRunId(runId ?? entry.latest.runId); onPicked(); }
  };
}

type Mode = 'review' | 'execute';
const COPY: Record<Mode, { testid: string; heading: string; aria: string; button: string; empty: string }> = {
  review: { testid: 'review-stories', heading: 'Choose a story to review', aria: 'Stories ready for review', button: 'Review', empty: 'No story has a completed test plan yet. Generate one first.' },
  execute: { testid: 'execute-stories', heading: 'Choose a story to execute', aria: 'Stories ready for execution', button: 'Execute', empty: 'No story has a completed test plan yet. Generate one first.' },
};

export function StoryPicker({ mode, stories, loading, error, onPick }: { mode: Mode; stories: ReviewStoryEntry[] | null; loading: boolean; error: string | null; onPick: (s: ReviewStoryEntry) => void }) {
  const c = COPY[mode];
  return (
    <div className="panel stack" data-testid={c.testid}>
      <h2 className="small-h">{c.heading}</h2>
      <p className="muted small">Only stories with a completed, valid generated test plan are listed.</p>
      {error && <Notice kind="bad">{error}</Notice>}
      {loading && !stories && <p className="hint">Loading…</p>}
      {stories && stories.length === 0 && <Notice kind="info">{c.empty}</Notice>}
      {stories && stories.length > 0 && (
        <table className="grid" aria-label={c.aria}>
          <thead>
            <tr>
              <th>Story</th><th>Test cases</th>
              {mode === 'review' ? <th>Required data missing</th> : <th>Approved test cases</th>}
              <th>Latest completed run</th><th>Run status</th><th />
            </tr>
          </thead>
          <tbody>
            {stories.map((s) => (
              <tr key={s.storyId} data-testid={`${mode}-story-${s.storyId}`}>
                <td><strong>#{s.storyId}</strong>{s.title ? <> · {s.title}</> : null}{s.runs[0]?.adoProject ? <span className="muted small"> ({s.runs[0].adoProject})</span> : null}</td>
                <td>{s.latest.testCases}</td>
                {mode === 'review'
                  ? <td>{s.latest.unresolvedGaps === null ? 'Not available' : s.latest.unresolvedGaps}</td>
                  : <td>{s.latest.approvedCases === null ? 'Not reviewed yet' : s.latest.approvedCases}</td>}
                <td>{when(s.latest.finishedAt)}</td>
                <td>{s.latest.status ?? 'unknown'}</td>
                <td><button className="primary small" onClick={() => onPick(s)}>{c.button}</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
