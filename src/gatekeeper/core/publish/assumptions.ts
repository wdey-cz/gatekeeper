import type { GatekeeperConfig } from '../config';
import { assumptionNotes, type AssumptionGapRef, type AssumptionNote } from '../review/derive';
import { ReviewService } from '../review/service';
import { hashOf } from './store';
import type { WorkspaceService } from './workspace';

/**
 * Assumption answers for the outbound text of a case (publication description, import export, QA report). The Review record is the only
 * source of the answers and is read, never written. Matching is the Review view's own rule (`assumptionNotes`).
 */
export function readAssumptionGaps(config: GatekeeperConfig, workspaces: WorkspaceService, storyId: number, runId: string): AssumptionGapRef[] {
  const review = new ReviewService(config, { assertRunUsable: (s, r) => { workspaces.loadRun(s, r); }, readWorkspace: (s, r) => workspaces.read(s, r) });
  return review.assumptionGaps(storyId, runId);
}

/** The notes of one case's dependencies, read lazily: the Review record is read once, and only when some case has a dependency. */
export function assumptionNotesReader(load: () => AssumptionGapRef[]): (dependencies: readonly string[]) => AssumptionNote[] {
  let gaps: AssumptionGapRef[] | null = null;
  return (dependencies) => {
    if (dependencies.length === 0) return [];
    gaps ??= load();
    return assumptionNotes(dependencies, gaps);
  };
}

/** What a publication preview binds for one case: its dependencies, the assumptions they match and the answers, as published. */
export const assumptionNotesSha256 = (notes: readonly AssumptionNote[]): string => hashOf(notes);
