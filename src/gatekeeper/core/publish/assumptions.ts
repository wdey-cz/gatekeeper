import type { GatekeeperConfig } from '../config';
import { assumptionNotes, type AssumptionGapRef, type AssumptionLinkRef, type AssumptionNote } from '../review/derive';
import { ReviewService } from '../review/service';
import { hashOf } from './store';
import type { WorkspaceService } from './workspace';

export interface AssumptionContext { gaps: AssumptionGapRef[]; links: AssumptionLinkRef[] }

/**
 * Assumption answers for the outbound text of a case (publication description, import export, QA report). The Review record is the only
 * source of the answers and of the links people made, and is read, never written. Resolution is the Review view's own rule (`assumptionNotes`).
 */
export function readAssumptionContext(config: GatekeeperConfig, workspaces: WorkspaceService, storyId: number, runId: string): AssumptionContext {
  const review = new ReviewService(config, { assertRunUsable: (s, r) => { workspaces.loadRun(s, r); }, readWorkspace: (s, r) => workspaces.read(s, r) });
  return review.assumptionContext(storyId, runId);
}

/** The notes of one case's dependencies, read lazily: the Review record is read once, and only when some case has a dependency. */
export function assumptionNotesReader(load: () => AssumptionContext): (localCaseId: string, dependencies: readonly string[]) => AssumptionNote[] {
  let ctx: AssumptionContext | null = null;
  return (localCaseId, dependencies) => {
    if (dependencies.length === 0) return [];
    ctx ??= load();
    return assumptionNotes(dependencies, ctx.gaps, ctx.links.filter((l) => l.localCaseId === localCaseId));
  };
}

/** What a publication preview binds for one case: its dependencies, the assumptions they resolve to and the answers, as published. */
export const assumptionNotesSha256 = (notes: readonly AssumptionNote[]): string => hashOf(notes);