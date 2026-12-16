import { openRunStore } from '../pipeline/runStore';
import { FetchData } from '../pipeline/stageData';
import { listRuns, listStories, type RunSummary } from '../publish/runs';
import { decisionOf, type Workspace } from '../publish/workspace';
import type { ReviewService } from './service';

/**
 * The stories and runs Review can offer. Read-only, from stored records only (no Azure DevOps call): a story is eligible when it has
 * at least one completed run whose stage outputs verify. Runs that are failed, waiting for answers, running or damaged are never
 * listed, and a newer stopped run never hides an older completed one.
 */

export interface ReviewRunEntry {
  runId: string;
  createdAt: string | null;
  finishedAt: string | null;
  adoProject: string | null;
  testCases: number;
  /** Cases with a current approval in the run's review workspace; null when the run has no workspace yet or it cannot be read. */
  approvedCases: number | null;
  status: string | null;
}

export interface ReviewStoryEntry {
  storyId: number;
  title: string | null;
  /** Newest completed run first; the first one is the default selection. */
  runs: ReviewRunEntry[];
  latest: { runId: string; testCases: number; approvedCases: number | null; unresolvedGaps: number | null; finishedAt: string | null; status: string | null };
}

const usable = (r: RunSummary): boolean => r.runStatus === 'completed' && r.designValid && r.status !== 'invalid';

/** `readWorkspace` is optional and read-only; without it (or without a workspace) the approved count is null. */
export function listReviewStories(root: string, service: Pick<ReviewService, 'view'>, readWorkspace?: (storyId: number, runId: string) => Workspace | null): ReviewStoryEntry[] {
  const out: ReviewStoryEntry[] = [];
  for (const storyId of listStories(root)) {
    let completed: RunSummary[];
    try { completed = listRuns(root, storyId).filter(usable).reverse(); } catch { continue; }
    if (completed.length === 0) continue;
    const approvedOf = (runId: string): number | null => {
      try { const w = readWorkspace?.(storyId, runId) ?? null; return w ? w.cases.filter((c) => decisionOf(c) === 'approved').length : null; } catch { return null; }
    };
    const runs = completed.map((r): ReviewRunEntry => {
      let adoProject: string | null = null;
      try { adoProject = openRunStore(root, storyId, r.runId).record.adoProject; } catch { /* listed without a project */ }
      return { runId: r.runId, createdAt: r.startedAt, finishedAt: r.finishedAt, adoProject, testCases: r.testCases, approvedCases: approvedOf(r.runId), status: r.status };
    });
    const newest = completed[0];
    let title: string | null = null;
    try {
      const { store } = openRunStore(root, storyId, newest.runId);
      const fetched = FetchData.parse(store.readStageOutput(storyId, newest.runId, 'fetch').data);
      title = fetched.dossier.items.find((i) => i.id === storyId)?.title ?? null;
    } catch { /* the title is optional */ }
    let unresolved: number | null = null;
    try { unresolved = service.view(storyId, newest.runId).counts.unresolved; } catch { /* a run the Workspace cannot use is listed without a count */ }
    out.push({ storyId, title, runs, latest: { runId: newest.runId, testCases: newest.testCases, approvedCases: runs[0].approvedCases, unresolvedGaps: unresolved, finishedAt: newest.finishedAt, status: newest.status } });
  }
  return out;
}
