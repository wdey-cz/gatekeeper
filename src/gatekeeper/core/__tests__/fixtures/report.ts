// Milestone 5: synthetic fixtures for the consolidated PDF report. Builds on the 4B.4 fixture (a synthetic
// generated run, an approved workspace, one execution plan, registry entries) and adds a recorded coverage
// matrix, two attempts of the same plan (X002 retries X001) with steps, assertions and evidence references,
// and a fake PDF renderer. No live ADO, no Claude, no browser, no real identifiers.
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { buildCoverageMatrix } from '../../generate/coverage';
import type { Attempt, CaseResult } from '../../execution/results';
import type { PdfRenderer } from '../../report/pdf';
import { attempt, caseResult, rpSetup, type RpEnv } from './resultPublication';
import { sha, STORY, RUN_A } from './publishFakes';

export { STORY, RUN_A };

/** Rewrites coverage.json with a real CoverageMatrix of the synthetic run and re-pins its manifest hash. */
export function writeRecordedCoverage(env: RpEnv): void {
  const dir = path.join(env.config.artifactRoot, String(STORY), RUN_A);
  const read = (f: string) => JSON.parse(readFileSync(path.join(dir, f), 'utf8'));
  const matrix = buildCoverageMatrix(read('discovery.json'), read('analysis.json').analysis, read('test-cases.json').testDesign, read('review.json').review);
  // A real run records analysis.json as { valid, analysis, issues }; the shared fixture omits `valid`.
  const texts: Record<string, string> = { 'coverage.json': JSON.stringify(matrix, null, 2), 'analysis.json': JSON.stringify({ valid: true, issues: [], ...read('analysis.json') }, null, 2) };
  for (const [name, text] of Object.entries(texts)) writeFileSync(path.join(dir, name), text);
  const manifest = read('manifest.json');
  manifest.files = manifest.files.map((f: { name: string; sha256: string }) => (texts[f.name] ? { ...f, sha256: sha(texts[f.name]) } : f));
  writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
}

function detailed(c: CaseResult, n: number, attemptId: string): CaseResult {
  const ev = `EV-${attemptId.slice(1)}-${String(n).padStart(4, '0')}`;
  const passed = c.outcome === 'Passed';
  return {
    ...c,
    steps: [
      { actionId: `${c.localCaseId}-A01`, ordinal: 1, kind: 'Navigate', description: 'Open the synthetic widget page', status: 'done', write: 'none', note: '', evidenceIds: [ev] },
      { actionId: `${c.localCaseId}-A02`, ordinal: 2, kind: 'Read', description: 'Inspect the widget text', status: passed ? 'done' : 'not-done', write: 'none', note: passed ? '' : 'The widget did not render.', evidenceIds: [] },
    ],
    assertions: [{ assertionId: `${c.localCaseId}-AS1`, description: 'The widget shows plain text', expected: 'Plain text is shown', method: 'ui', status: passed ? 'verified' : c.outcome === 'Failed' ? 'contradicted' : 'not-verified', reportedStatus: null, actual: passed ? 'Plain text is shown' : 'Formatted markup is shown', evidenceIds: passed || c.outcome === 'Failed' ? [ev] : [], note: '' }],
    evidenceIds: [ev],
  };
}

const evidenceItem = (executionId: string, attemptId: string, c: CaseResult) => ({
  evidenceId: c.evidenceIds[0], executionId, attemptId, localCaseId: c.localCaseId, actionId: `${c.localCaseId}-A01`, assertionIds: c.assertions.filter((a) => a.evidenceIds.length).map((a) => a.assertionId),
  at: '2026-01-01T10:00:30.000Z', type: 'snapshot' as const, path: `evidence/${attemptId}/${c.evidenceIds[0]}.json`, sha256: sha(c.evidenceIds[0]), bytes: 120, sanitization: 'gateway-scrubbed', note: 'Targeted page snapshot',
});

/** X001 (Blocked, Failed, Not executed) and its retry X002 (Passed, Failed, Passed), with an evidence index. */
export function writeTwoAttempts(env: RpEnv): Attempt[] {
  const a1 = attempt('X001', 'completed', [caseResult('TC-001', 'Blocked'), caseResult('TC-002', 'Failed'), caseResult('TC-003', 'NotExecuted')].map((c, i) => detailed(c, i + 1, 'X001')));
  const a2: Attempt = { ...attempt('X002', 'completed', [caseResult('TC-001', 'Passed'), caseResult('TC-002', 'Failed'), caseResult('TC-003', 'Passed')].map((c, i) => detailed(c, i + 1, 'X002'))), retryOf: 'X001' };
  env.writeAttempts([a1, a2]);
  const items = [a1, a2].flatMap((a) => a.cases.map((c) => evidenceItem(env.key.executionId, a.attemptId, c)));
  writeFileSync(path.join(env.dir, 'evidence-index.json'), JSON.stringify({ schemaVersion: '1.0', executionId: env.key.executionId, items }, null, 2));
  return [a1, a2];
}

/** A complete synthetic workflow: design, review, plan and two attempts. */
export async function reportSetup(): Promise<RpEnv> {
  const env = await rpSetup();
  writeRecordedCoverage(env);
  writeTwoAttempts(env);
  return env;
}

/** A renderer that records its inputs and returns a minimal valid PDF (no browser). */
export function fakeRenderer(): PdfRenderer & { calls: Array<{ html: string; header: string; footer: string }> } {
  const calls: Array<{ html: string; header: string; footer: string }> = [];
  const r = (async (input: { html: string; header: string; footer: string }) => {
    calls.push(input);
    return Buffer.from(`%PDF-1.4\n% synthetic ${sha(input.html)}\n1 0 obj << /Type /Page >> endobj\n%%EOF\n`, 'latin1');
  }) as PdfRenderer & { calls: typeof calls };
  r.calls = calls;
  return r;
}
