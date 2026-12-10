import { existsSync, readdirSync } from 'node:fs';
import { Analysis } from '../schemas/analysis';
import { Dossier } from '../schemas/dossier';
import { Review } from '../schemas/review';
import { TestDesign } from '../schemas/testDesign';
import { assertRunId, assertStoryId, fileSha256, readJsonFile, readJsonIfExists, RUN_ID, StoreError, within } from './store';

export interface RunSummary {
  storyId: number;
  runId: string;
  command: string | null;
  status: string | null;
  statusReasons: string[];
  startedAt: string | null;
  finishedAt: string | null;
  /** Cost estimate reported by the Claude CLI for all sessions of the run (not a bill). */
  costUsd: number | null;
  durationMs: number | null;
  rootRevision: number | null;
  hasDesign: boolean;
  designValid: boolean;
  testCases: number;
  reviewStatus: string | null;
  findings: { major: number; minor: number; info: number } | null;
  hasWorkspace: boolean;
}

export interface LoadedRun {
  storyId: number;
  runId: string;
  dir: string;
  manifest: Record<string, unknown>;
  status: string;
  statusReasons: string[];
  dossier: Dossier;
  analysis: Analysis;
  design: TestDesign;
  /** Validated independent review, or null when the review stage failed or was invalid. */
  review: Review | null;
  reviewStatus: string;
  /** SHA-256 of each original artifact as recorded in the manifest and as found on disk. */
  integrity: Array<{ name: string; recorded: string | null; actual: string; ok: boolean }>;
}

export class RunLoadError extends StoreError {}

export function listStories(root: string): number[] {
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory() && /^\d+$/.test(d.name))
    .map((d) => Number(d.name))
    .filter((n) => Number.isSafeInteger(n) && n > 0)
    .sort((a, b) => a - b);
}

export function listRuns(root: string, storyId: number): RunSummary[] {
  assertStoryId(storyId);
  const storyDir = within(root, String(storyId));
  if (!existsSync(storyDir)) return [];
  return readdirSync(storyDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && RUN_ID.test(d.name))
    .map((d) => summarize(root, storyId, d.name))
    .sort((a, b) => a.runId.localeCompare(b.runId));
}

function summarize(root: string, storyId: number, runId: string): RunSummary {
  const dir = within(root, String(storyId), runId);
  const manifest = readJsonIfExists<Record<string, any>>(within(dir, 'manifest.json')) ?? {};
  const tc = readJsonIfExists<Record<string, any>>(within(dir, 'test-cases.json'));
  const review = manifest.stages?.review;
  return {
    storyId,
    runId,
    command: manifest.command ?? null,
    status: manifest.status ?? null,
    statusReasons: Array.isArray(manifest.statusReasons) ? manifest.statusReasons : [],
    startedAt: manifest.startedAt ?? null,
    finishedAt: manifest.finishedAt ?? null,
    // Generation runs record the total across sessions; analysis-only runs record their one session's
    // estimate in runtime.cliReportedCostUsd (R.7B.2: without this fallback they showed no cost).
    costUsd: typeof manifest.cliReportedCostUsdTotal === 'number' ? manifest.cliReportedCostUsdTotal
      : typeof manifest.runtime?.cliReportedCostUsd === 'number' ? manifest.runtime.cliReportedCostUsd : null,
    durationMs: manifest.startedAt && manifest.finishedAt ? Math.max(0, Date.parse(manifest.finishedAt) - Date.parse(manifest.startedAt)) : null,
    rootRevision: tc?.rootRevision ?? manifest.freshness?.dossierRootRevision ?? null,
    hasDesign: tc !== null,
    designValid: tc?.valid === true,
    testCases: Array.isArray(tc?.testDesign?.testCases) ? tc!.testDesign.testCases.length : 0,
    reviewStatus: review?.status ?? null,
    findings: review?.findings ?? null,
    hasWorkspace: existsSync(within(root, String(storyId), 'workspaces', runId, 'workspace.json')),
  };
}

/**
 * Loads one generation run for review and publication. Requires a valid test design (Milestone 2
 * runs that ended INCOMPLETE because of review findings are accepted). Original files are only read.
 */
export function loadRun(root: string, storyId: number, runId: string): LoadedRun {
  assertStoryId(storyId);
  assertRunId(runId);
  const dir = within(root, String(storyId), runId);
  if (!existsSync(dir)) throw new RunLoadError(`Run ${runId} does not exist for story ${storyId}.`);
  const file = (name: string): string => within(dir, name);
  for (const name of ['manifest.json', 'discovery.json', 'analysis.json', 'test-cases.json']) {
    if (!existsSync(file(name))) throw new RunLoadError(`Run ${runId} has no ${name}; it is not a generation run (run sm1:generate first).`);
  }
  const manifest = readJsonFile<Record<string, any>>(file('manifest.json'));
  if (manifest.stage !== 'generate') throw new RunLoadError(`Run ${runId} is an analysis-only run; it has no test design.`);

  const recorded = new Map<string, string>((Array.isArray(manifest.files) ? manifest.files : []).map((f: { name: string; sha256: string }) => [f.name, f.sha256]));
  const integrity = ['discovery.json', 'analysis.json', 'test-cases.json', 'review.json', 'coverage.json']
    .filter((name) => existsSync(file(name)))
    .map((name) => {
      const actual = fileSha256(file(name));
      const rec = recorded.get(name) ?? null;
      return { name, recorded: rec, actual, ok: rec === actual };
    });
  const tampered = integrity.filter((i) => !i.ok);
  if (tampered.length > 0) {
    throw new RunLoadError(`Original artifacts of run ${runId} do not match their manifest hashes (${tampered.map((t) => t.name).join(', ')}); refusing to use them.`);
  }

  const dossier = Dossier.parse(readJsonFile(file('discovery.json')));
  const analysisFile = readJsonFile<Record<string, unknown>>(file('analysis.json'));
  const analysis = Analysis.parse(analysisFile.analysis);
  const tc = readJsonFile<Record<string, any>>(file('test-cases.json'));
  if (tc.valid !== true) throw new RunLoadError(`The test design of run ${runId} failed validation (status ${tc.status}); it cannot be reviewed for publication.`);
  const design = TestDesign.parse(tc.testDesign);
  if (design.rootId !== storyId) throw new RunLoadError(`Run ${runId} is for story ${design.rootId}, not ${storyId}.`);

  const reviewFile = readJsonIfExists<Record<string, any>>(file('review.json'));
  const reviewParsed = reviewFile?.valid === true ? Review.safeParse(reviewFile.review) : null;
  return {
    storyId,
    runId,
    dir,
    manifest,
    status: String(manifest.status ?? 'unknown'),
    statusReasons: Array.isArray(manifest.statusReasons) ? manifest.statusReasons : [],
    dossier,
    analysis,
    design,
    review: reviewParsed?.success ? reviewParsed.data : null,
    reviewStatus: String(reviewFile?.status ?? 'not-run'),
    integrity,
  };
}

export interface RunView {
  summary: RunSummary;
  manifest: Record<string, unknown>;
  dossier: Dossier | null;
  analysis: Analysis | null;
  analysisValid: boolean;
  analysisIssues: unknown[];
  design: TestDesign | null;
  designValid: boolean;
  designIssues: unknown[];
  review: Review | null;
  reviewStatus: string | null;
  coverage: unknown;
  integrity: Array<{ name: string; ok: boolean }>;
  /** Files that failed hash verification; their content is withheld. */
  tampered: string[];
  problems: string[];
}

/**
 * Read-only view of any run (analysis-only, incomplete or complete). Every file is checked against the
 * manifest hash; a mismatching file is withheld, never shown. Original artifacts are never modified.
 */
export function readRunView(root: string, storyId: number, runId: string): RunView {
  assertStoryId(storyId);
  assertRunId(runId);
  const dir = within(root, String(storyId), runId);
  if (!existsSync(dir)) throw new RunLoadError(`Run ${runId} does not exist for story ${storyId}.`);
  const file = (name: string): string => within(dir, name);
  const manifest = readJsonIfExists<Record<string, any>>(file('manifest.json')) ?? {};
  const recorded = new Map<string, string>((Array.isArray(manifest.files) ? manifest.files : []).map((f: { name: string; sha256: string }) => [f.name, f.sha256]));
  const names = ['discovery.json', 'analysis.json', 'test-cases.json', 'review.json', 'coverage.json'].filter((n) => existsSync(file(n)));
  const integrity = names.map((name) => ({ name, ok: recorded.get(name) === fileSha256(file(name)) }));
  const tampered = integrity.filter((i) => !i.ok).map((i) => i.name);
  const problems: string[] = tampered.length ? [`Withheld because they do not match the manifest hashes: ${tampered.join(', ')}`] : [];
  const load = <T>(name: string): T | null => (names.includes(name) && !tampered.includes(name) ? readJsonFile<T>(file(name)) : null);
  const parse = <T>(schema: { safeParse: (v: unknown) => { success: true; data: T } | { success: false } }, value: unknown, what: string): T | null => {
    if (value === null || value === undefined) return null;
    const r = schema.safeParse(value);
    if (r.success) return r.data;
    problems.push(`${what} does not match its schema.`);
    return null;
  };
  const dossier = parse(Dossier, load('discovery.json'), 'discovery.json');
  const a = load<Record<string, any>>('analysis.json');
  const analysis = parse(Analysis, a?.analysis ?? null, 'analysis.json');
  const tc = load<Record<string, any>>('test-cases.json');
  const design = parse(TestDesign, tc?.testDesign ?? null, 'test-cases.json');
  const rv = load<Record<string, any>>('review.json');
  const review = rv?.valid === true ? parse(Review, rv.review, 'review.json') : null;
  return {
    summary: summarize(root, storyId, runId), manifest, dossier, analysis, analysisValid: a?.valid === true && analysis !== null,
    analysisIssues: Array.isArray(a?.issues) ? a.issues : [], design, designValid: tc?.valid === true && design !== null,
    designIssues: Array.isArray(tc?.issues) ? tc.issues : Array.isArray(tc?.attempts?.at?.(-1)?.issues) ? tc.attempts.at(-1).issues : [],
    review, reviewStatus: rv?.status ?? null, coverage: load('coverage.json'), integrity, tampered, problems,
  };
}
