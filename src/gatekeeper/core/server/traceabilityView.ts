import { openRunStore } from '../pipeline/runStore';
import { TestGenerationData } from '../pipeline/stageData';
import { loadRun } from '../publish/runs';

/**
 * Read-only view of a run's requirement traceability: the case-to-requirement map stored with the test cases (stage test_generation).
 * The run is loaded through `loadRun`, which refuses a run that is not complete or whose stage outputs do not verify. Nothing is
 * written and no model is called.
 */
export interface TraceabilityView {
  source: 'stored' | 'computed';
  /** Why a record is not the stored one; empty for a stored record. */
  notes: string[];
  record: Record<string, unknown>;
}

export function readTraceabilityView(artifactRoot: string, storyId: number, runId: string, _now: () => Date = () => new Date()): TraceabilityView {
  loadRun(artifactRoot, storyId, runId);
  const { store } = openRunStore(artifactRoot, storyId, runId);
  const generated = TestGenerationData.parse(store.readStageOutput(storyId, runId, 'test_generation').data);
  return { source: 'stored', notes: [], record: generated.requirementMap };
}
