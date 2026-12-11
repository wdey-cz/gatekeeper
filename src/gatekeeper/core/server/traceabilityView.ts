import path from 'node:path';
import { ReadOnlyTree } from '../../compatibility/fsread';
import { APPENDIX_DIR } from '../output/appendixArtifacts';
import { buildTraceability, readCoverageFile, TRACEABILITY_FILE, TRACEABILITY_SCHEMA_VERSION } from '../output/traceability';
import { loadRun } from '../publish/runs';
import { within } from '../publish/store';

/**
 * Stage 4: read-only view of a run's requirement traceability.
 *
 * The stored `appendix/<story>/<run>/traceability.json` is served when it is present and consistent with
 * the run it names. Otherwise (a run that predates Stage 3, a missing, unreadable or mismatching file) the
 * same pure builder is run in memory and the result is labelled `computed`. Nothing is written, no model is
 * called, and the run is loaded through `loadRun`, which refuses artifacts that fail their manifest hashes.
 */
export interface TraceabilityView {
  source: 'stored' | 'computed';
  /** Why a computed record was used instead of a stored one; empty for a stored record. */
  notes: string[];
  record: Record<string, unknown>;
}

export function readTraceabilityView(artifactRoot: string, storyId: number, runId: string, now: () => Date = () => new Date()): TraceabilityView {
  const run = loadRun(artifactRoot, storyId, runId);
  const verified = new Map(run.integrity.map((i) => [i.name, i.actual]));
  const file = within(artifactRoot, APPENDIX_DIR, String(storyId), runId, TRACEABILITY_FILE);
  const tree = new ReadOnlyTree(artifactRoot);
  const notes: string[] = [];
  const stored = tree.json(file);
  if (stored.state === 'ok') {
    const rec = stored.value as Record<string, any> | null;
    const inputs = (rec?.inputs ?? {}) as Record<string, { sha256?: string } | null>;
    const consistent = rec !== null && typeof rec === 'object'
      && rec.kind === 'requirement-traceability' && rec.schemaVersion === TRACEABILITY_SCHEMA_VERSION
      && rec.storyId === storyId && rec.runId === runId
      && Array.isArray(rec.targets) && Array.isArray(rec.cases) && typeof rec.summary === 'object'
      && (['testCases', 'analysis'] as const).every((k) => inputs[k]?.sha256 === verified.get(k === 'testCases' ? 'test-cases.json' : 'analysis.json'));
    if (consistent) return { source: 'stored', notes, record: rec };
    notes.push('The stored traceability record does not match this run, so it was not used.');
  } else if (stored.state !== 'missing') {
    notes.push('The stored traceability record could not be read safely, so it was not used.');
  } else {
    notes.push('This run has no stored traceability record.');
  }
  const coverageName = 'coverage.json';
  const coverage = verified.has(coverageName) ? tree.json(path.join(run.dir, coverageName)) : { state: 'missing' as const };
  const ref = (name: string) => (verified.has(name) ? { file: name, sha256: verified.get(name)! } : null);
  const record = buildTraceability({
    project: typeof run.manifest.gatekeeperProject === 'string' ? run.manifest.gatekeeperProject : 'sm1',
    storyId, runId, recordedAt: now().toISOString(),
    analysis: run.analysis, design: run.design, review: run.review, manifest: run.manifest,
    coverage: coverage.state === 'ok' ? readCoverageFile(coverage.value) : null,
    inputs: { testCases: ref('test-cases.json'), analysis: ref('analysis.json'), coverage: ref(coverageName), review: ref('review.json'), discovery: ref('discovery.json'), appendixPlan: null, appendixFetch: null },
  });
  return { source: 'computed', notes, record };
}
