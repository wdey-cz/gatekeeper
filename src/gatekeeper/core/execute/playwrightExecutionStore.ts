import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import type { GatekeeperConfig } from '../config';
import { assertRunId, assertStoryId, readJsonIfExists, withLock, within, writeJsonAtomic } from '../publish/store';
import { EXECUTION_ID, PLAN_FILE } from './executionStory';
import {
  ALLOWED_FROM, EVIDENCE_DIR, EVIDENCE_NAME, FAILED_STATUS, MAX_EVIDENCE_FILES, MAX_EVIDENCE_FILE_BYTES, MAX_EVIDENCE_TOTAL_BYTES, MAX_PLAN_BYTES, MAX_RESULTS_BYTES, RESULTS_FILE, ResultsIndex, MAX_TEST_FILES, MAX_TEST_FILE_BYTES, MAX_TEST_TOTAL_BYTES, PLAN_MD_FILE, PlaywrightState, RUNNING_STATUS, STATE_FILE,
  STATE_VERSION, TESTS_DIR, TEST_FILE_NAME, type Busy, type Operation, type Status, type PlaywrightView, type TestFileRecord,
} from './playwrightExecutionSchema';
import { EXECUTE_DIR } from './schema';
import { safeMessage } from './service';
import { ExecuteError } from './store';

/**
 * PlaywrightExecutionStore (V2 Playwright workflow, Stage 1): the only reader and writer of the Playwright files of one execution story,
 * `<artifactRoot>/<story>/<run>/execute/<execution_id>/`:
 *
 *   playwright-state.json   the one index: status, revision, the hashes of the story, the plan and every test file, the running operation
 *   plan.md                 the saved plan
 *   tests/                  the generated Playwright specs (one folder, no per-generation subfolders)
 *
 * `execution_plan.json` is only read (hashed), never written. Reads take no lock, write nothing and create no folder, and a record that does not
 * match its schema or belongs to another project, story, run or execution is refused. Findings (a missing, changed or unlisted file, a stale
 * plan) are reported, never repaired. Writes happen only under the folder lock and with the expected revision. There is deliberately no second
 * audit file: the application's own security auditing is unchanged.
 */

type Ids = { storyId: number; runId: string; executionId: string };

const sha256Bytes = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex');
export const processAlive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
};

const RETRYABLE = ['EPERM', 'EACCES', 'EBUSY'];
const RENAME_ATTEMPTS = 20;

/** Renames, retrying a bounded number of times on the transient Windows errors EPERM, EACCES and EBUSY (scanners and indexers hold new files briefly). */
export function renameWithRetry(from: string, to: string, rename: (a: string, b: string) => void = renameSync, wait: (ms: number) => void = (ms) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }): void {
  for (let attempt = 1; ; attempt += 1) {
    try { rename(from, to); return; } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (!RETRYABLE.includes(code) || attempt >= RENAME_ATTEMPTS) throw error;
      wait(25 * attempt);
    }
  }
}

function writeTextAtomic(file: string, text: string): void {
  mkdirSync(file.slice(0, Math.max(file.lastIndexOf('/'), file.lastIndexOf('\\'))), { recursive: true });
  const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmp, text, { encoding: 'utf8', flag: 'wx' });
  try { renameWithRetry(tmp, file); } catch (error) { rmSync(tmp, { force: true }); throw error; }
}

export interface GeneratedTestFile { name: string; content: string; caseIds?: string[] }

export class PlaywrightExecutionStore {
  private readonly now: () => Date;
  constructor(private readonly config: Pick<GatekeeperConfig, 'artifactRoot' | 'project'>, deps: { now?: () => Date } = {}) {
    this.now = deps.now ?? (() => new Date());
  }

  // ----- paths (validated IDs, contained in the artifact root) -----

  dir(ids: Ids): string {
    assertStoryId(ids.storyId);
    assertRunId(ids.runId);
    if (!EXECUTION_ID.test(ids.executionId)) throw new ExecuteError('invalid-input', 'Invalid execution story ID.');
    return within(this.config.artifactRoot, String(ids.storyId), ids.runId, EXECUTE_DIR, ids.executionId);
  }
  private statePath(ids: Ids): string { return within(this.dir(ids), STATE_FILE); }
  private storyPath(ids: Ids): string { return within(this.dir(ids), PLAN_FILE); }
  planPath(ids: Ids): string { return within(this.dir(ids), PLAN_MD_FILE); }
  testsDir(ids: Ids): string { return within(this.dir(ids), TESTS_DIR); }
  resultsPath(ids: Ids): string { return within(this.dir(ids), RESULTS_FILE); }
  evidenceDir(ids: Ids): string { return within(this.dir(ids), EVIDENCE_DIR); }
  testPath(ids: Ids, name: string): string {
    if (!TEST_FILE_NAME.test(name)) throw new ExecuteError('invalid-input', 'Invalid test file name.');
    return within(this.testsDir(ids), name);
  }

  // ----- reads -----

  /** The stored state, or null when none exists yet. Refused (never repaired) when it is damaged or belongs to something else. */
  readState(ids: Ids): PlaywrightState | null {
    const file = this.statePath(ids);
    let raw: unknown;
    try { raw = readJsonIfExists(file); } catch { throw new ExecuteError('invalid-state', 'playwright-state.json cannot be read; it is not repaired.'); }
    if (raw === null) return null;
    const parsed = PlaywrightState.safeParse(raw);
    if (!parsed.success) throw new ExecuteError('invalid-state', 'playwright-state.json does not match its schema; it is not repaired.');
    const s = parsed.data;
    if (s.project !== this.config.project.id || s.storyId !== ids.storyId || s.runId !== ids.runId || s.executionId !== ids.executionId) {
      throw new ExecuteError('invalid-state', 'playwright-state.json belongs to another project, story, run or execution story; it is not used.');
    }
    // plan.md is the authority (owner decision 2026-12-14): its hash is whatever the file holds now, so a hand edit is accepted. Tests and results
    // recorded for other text are no longer for the current plan; they are not reused and nothing is refused. Memory only: the state file is not rewritten here.
    const planFile = this.planPath(ids);
    if (s.plan && existsSync(planFile)) { try { s.plan = { ...s.plan, sha256: sha256Bytes(readFileSync(planFile)) }; } catch { /* reported by findings as a missing or unreadable plan */ } }
    return s;
  }

  private storySha(ids: Ids): string | null {
    const file = this.storyPath(ids);
    return existsSync(file) ? sha256Bytes(readFileSync(file)) : null;
  }

  /** Verifies every recorded artifact against its hash. Names and reasons only. */
  private findings(ids: Ids, s: PlaywrightState | null): string[] {
    const out: string[] = [];
    if (this.storySha(ids) === null) out.push('execution_plan.json is missing.');
    if (!s) return out;
    if (s.status === 'plan-saved' && s.tests) out.push('The state lists generated tests although the plan was saved again; they belong to an earlier plan.');
    if (['generated', 'completed'].includes(s.status) && !s.tests) out.push('The state is generated or completed but lists no tests.');
    if (s.plan) {
      const file = this.planPath(ids);
      if (!existsSync(file)) out.push('plan.md is missing.');

    } else if (existsSync(this.planPath(ids))) out.push('plan.md exists but the state records no saved plan.');
    if (s.tests) {
      if (!s.plan) out.push('Generated tests are recorded without a saved plan.');

      const dir = this.testsDir(ids);
      const listed = new Set(s.tests.files.map((f) => f.path));
      for (const f of s.tests.files) {
        const file = this.testPath(ids, f.path);
        if (!existsSync(file)) out.push(`tests/${f.path} is missing.`);
        else if (sha256Bytes(readFileSync(file)) !== f.sha256) out.push(`tests/${f.path} does not match its recorded hash.`);
      }
      if (existsSync(dir)) for (const n of readdirSync(dir)) if (!listed.has(n)) out.push(`tests/${n.slice(0, 90)} is not recorded in the state.`);
    }
    out.push(...this.resultsFindings(ids, s));
    return out;
  }

  /** The recorded results of the last run: the file, its hash and every listed screenshot. Reads only. */
  private resultsFindings(ids: Ids, s: PlaywrightState | null): string[] {
    const out: string[] = [];
    const file = this.resultsPath(ids);
    const dir = this.evidenceDir(ids);
    if (!s?.results) {
      if (existsSync(file)) out.push('playwright-results.json exists but the state records no results.');
      if (existsSync(dir)) out.push('playwright-evidence/ exists but the state records no results.');
      return out;
    }
    if (!existsSync(file)) return ['playwright-results.json is missing.'];
    const bytes = readFileSync(file);
    if (sha256Bytes(bytes) !== s.results.sha256) return ['playwright-results.json does not match its recorded hash.'];
    const index = this.resultsIndex(bytes);
    if (!index) return ['playwright-results.json does not match its schema.'];
    const listed = new Set(index.evidence.map((e) => e.file));
    for (const e of index.evidence) {
      const p = within(dir, e.file);
      if (!existsSync(p)) out.push(`playwright-evidence/${e.file} is missing.`);
      else if (sha256Bytes(readFileSync(p)) !== e.sha256) out.push(`playwright-evidence/${e.file} does not match its recorded hash.`);
    }
    if (existsSync(dir)) for (const n of readdirSync(dir)) if (!listed.has(n)) out.push(`playwright-evidence/${n.slice(0, 90)} is not listed in the results.`);
    return out;
  }

  private resultsIndex(bytes: Buffer): ResultsIndex | null {
    try { const p = ResultsIndex.safeParse(JSON.parse(bytes.toString('utf8'))); return p.success ? p.data : null; } catch { return null; }
  }

  /** The verified results text of the last run, or null when none is recorded or it does not verify. Never repaired. */
  readResults(ids: Ids): string | null {
    const s = this.readState(ids);
    if (!s?.results || this.resultsFindings(ids, s).length > 0) return null;
    return readFileSync(this.resultsPath(ids), 'utf8');
  }

  read(ids: Ids): PlaywrightView {
    const s = this.readState(ids);
    const problems = this.findings(ids, s);
    const busy = s?.busy ?? null;
    const interrupted = busy !== null && !processAlive(busy.pid);
    const current = this.storySha(ids);
    const planFileOk = !!s?.plan && !problems.some((p) => p.startsWith('plan.md'));
    const stale = !!s?.plan && s.storySha256 !== null && current !== null && current !== s.storySha256;
    const status = s?.status ?? 'story-ready';
    const idle = busy === null && !interrupted;
    const storyOk = current !== null;
    const planValid = planFileOk && !stale;
    // A new plan may replace a valid one: the only conditions are that nothing is running and the story file exists.
    const canSavePlan = idle && storyOk;
    const canExecute = idle && storyOk && planValid && problems.length === 0
      && ['plan-saved', 'generated', 'generation-failed', 'run-failed', 'completed'].includes(status);
    return {
      status, revision: s?.revision ?? 0, state: s, results: s?.results ? { ...s.results, forCurrentPlan: this.resultsForPlan(ids, s) } : null, planSaved: !!s?.plan, testsGenerated: !!s?.tests && !!s.plan && s.tests.planSha256 === s.plan.sha256, stale, busy, interrupted, canSavePlan, canExecute, problems,
    };
  }

  private resultsForPlan(ids: Ids, s: PlaywrightState): boolean {
    try { return !!s.plan && this.resultsIndex(readFileSync(this.resultsPath(ids)))?.planSha256 === s.plan.sha256; } catch { return false; }
  }

  /** The current plan.md text (the file is authoritative; see readState). */
  readPlan(ids: Ids): string {
    const s = this.readState(ids);
    if (!s?.plan) throw new ExecuteError('invalid-state', 'No plan has been saved for this execution story.');
    const file = this.planPath(ids);
    if (!existsSync(file)) throw new ExecuteError('invalid-state', 'plan.md is missing; it is not repaired.');
    const bytes = readFileSync(file);
    return bytes.toString('utf8');
  }

  /** The recorded tests of the saved plan when every file verifies, else null (an invalid set is never reused and never repaired). */
  reusableTests(ids: Ids): TestFileRecord[] | null {
    const v = this.read(ids);
    const s = v.state;
    if (!s?.plan || !s.tests || v.stale || v.problems.length > 0 || s.tests.planSha256 !== s.plan.sha256) return null;
    return s.tests.files;
  }

  // ----- writes (folder lock, expected revision, legal transitions) -----

  private async mutate<T>(ids: Ids, fn: (current: PlaywrightState | null) => T): Promise<T> {
    const dir = this.dir(ids);
    if (!existsSync(dir)) throw new ExecuteError('not-found', 'No such execution story.');
    return withLock(dir, () => fn(this.readState(ids)));
  }

  private save(ids: Ids, current: PlaywrightState | null, patch: Partial<PlaywrightState>): PlaywrightState {
    const next: PlaywrightState = PlaywrightState.parse({
      schemaVersion: STATE_VERSION, project: this.config.project.id, storyId: ids.storyId, runId: ids.runId, executionId: ids.executionId,
      storySha256: null, plan: null, tests: null, results: null, busy: null, lastError: null, status: 'planning',
      ...(current ?? {}), ...patch,
      revision: (current?.revision ?? 0) + 1, updatedAt: this.now().toISOString(),
    });
    writeJsonAtomic(this.statePath(ids), next);
    return next;
  }

  private holder(current: PlaywrightState | null, token: string, operation: Operation): PlaywrightState {
    if (!current?.busy || current.busy.token !== token || current.busy.operation !== operation) {
      throw new ExecuteError('invalid-state', 'This operation is no longer the one recorded as running.');
    }
    return current;
  }

  /** Starts one operation. A second operation for the same execution story is refused while one is recorded. */
  async begin(ids: Ids, operation: Operation, expectedRevision: number, extra: { instructions?: string | null } = {}): Promise<{ token: string; revision: number }> {
    return this.mutate(ids, (cur) => {
      if ((cur?.revision ?? 0) !== expectedRevision) throw new ExecuteError('invalid-state', 'The Playwright state changed since it was read; reload and try again.');
      if (cur?.busy) {
        throw new ExecuteError('invalid-state', processAlive(cur.busy.pid)
          ? `A ${cur.busy.operation} operation is already running for this execution story.`
          : `A ${cur.busy.operation} operation was interrupted; it must be abandoned explicitly before another can start.`);
      }
      const view = this.read(ids);
      if (this.storySha(ids) === null) throw new ExecuteError('invalid-state', 'The execution story file is missing.');
      const from = cur?.status ?? 'story-ready';
      if (!ALLOWED_FROM[operation].includes(from)) throw new ExecuteError('invalid-state', `A ${operation} operation cannot start while the status is ${from}.`);
      if (operation !== 'plan' && !view.canExecute) {
        throw new ExecuteError('invalid-state', view.stale ? 'The execution story changed after the plan was saved; save a new plan.' : view.problems[0] ?? `A ${operation} operation is not allowed now.`);
      }
      if (operation === 'run' && !view.state?.tests) throw new ExecuteError('invalid-state', 'There are no generated tests to run.');
      const token = randomBytes(8).toString('hex');
      const busy: Busy = { operation, token, startedAt: this.now().toISOString(), pid: process.pid };
      const next = this.save(ids, cur, {
        status: RUNNING_STATUS[operation], busy, lastError: null,
        ...(operation === 'generate' ? { tests: null } : {}),
        // A new plan request carries the person's current instructions (empty clears them); generation and runs keep what the plan used.
        ...(operation === 'plan' ? { instructions: extra.instructions && extra.instructions.trim() ? { text: extra.instructions, savedAt: this.now().toISOString() } : null } : {}),
      });
      return { token, revision: next.revision };
    });
  }

  /**
   * The status after a planning operation that did not end in a new plan. Without a valid earlier plan it is `plan-failed`. With one, the earlier
   * plan and its tests are still the ones on disk, so the status goes back to what they support: `generated` when its tests are recorded, else
   * `plan-saved`. Reads only.
   */
  private statusAfterFailedPlan(ids: Ids, s: PlaywrightState): Status {
    if (!s.plan) return FAILED_STATUS.plan;
    const file = this.planPath(ids);
    if (!existsSync(file)) return FAILED_STATUS.plan;
    return s.tests && s.tests.planSha256 === s.plan.sha256 ? 'generated' : 'plan-saved';
  }

  /**
   * Stores plan.md and its hash, records the story hash it was made from, and invalidates the generated tests of any earlier plan (their record and
   * the `tests/` folder: their locators may no longer match). The replacement is atomic: the earlier plan text and `tests/` are put aside first and
   * come back unchanged when anything fails. Results and evidence are never touched; they stay recorded for the plan they were made for.
   */
  async completePlan(ids: Ids, token: string, markdown: string): Promise<PlaywrightState> {
    return this.mutate(ids, (cur) => {
      const s = this.holder(cur, token, 'plan');
      if (typeof markdown !== 'string' || markdown.trim() === '') throw new ExecuteError('invalid-input', 'The plan is empty.');
      if (/\u0000/.test(markdown)) throw new ExecuteError('invalid-input', 'The plan contains a control character.');
      if (Buffer.byteLength(markdown, 'utf8') > MAX_PLAN_BYTES) throw new ExecuteError('invalid-input', 'The plan is larger than the limit.');
      const story = this.storySha(ids);
      if (story === null) throw new ExecuteError('invalid-state', 'The execution story file is missing.');
      const planFile = this.planPath(ids);
      const testsDir = this.testsDir(ids);
      const aside = within(this.dir(ids), `${TESTS_DIR}.replaced-${token}`);
      const earlierPlan = existsSync(planFile) ? readFileSync(planFile) : null;
      let movedTests = false;
      try {
        if (existsSync(testsDir)) { renameWithRetry(testsDir, aside); movedTests = true; }
        writeTextAtomic(planFile, markdown);
        const next = this.save(ids, s, {
          status: 'plan-saved', busy: null, lastError: null, storySha256: story, tests: null,
          plan: { sha256: sha256Bytes(Buffer.from(markdown, 'utf8')), savedAt: this.now().toISOString() },
        });
        if (movedTests) { try { rmSync(aside, { recursive: true, force: true }); } catch { /* the folder is not recorded and is never read */ } }
        return next;
      } catch (error) {
        try { if (earlierPlan) writeFileSync(planFile, earlierPlan); else rmSync(planFile, { force: true }); } catch { /* reported by the next read as a finding */ }
        try { if (movedTests && !existsSync(testsDir)) renameWithRetry(aside, testsDir); } catch { /* reported by the next read as a finding */ }
        throw error;
      }
    });
  }

  /** Replaces the whole `tests/` folder atomically from a staging folder and records every file's hash against the saved plan. */
  async completeGeneration(ids: Ids, token: string, files: readonly GeneratedTestFile[], omitted: ReadonlyArray<{ caseId: string; reason: string }> = []): Promise<PlaywrightState> {
    return this.mutate(ids, (cur) => {
      const s = this.holder(cur, token, 'generate');
      const view = this.read(ids);
      if (!s.plan || view.stale || view.problems.some((p) => p.startsWith('plan.md') || p.startsWith('execution_plan'))) {
        throw new ExecuteError('invalid-state', 'The saved plan is no longer valid; tests are not stored.');
      }
      if (files.length === 0) throw new ExecuteError('invalid-input', 'No test files were generated.');
      if (files.length > MAX_TEST_FILES) throw new ExecuteError('invalid-input', 'Too many test files.');
      const names = new Set<string>();
      let total = 0;
      const records: TestFileRecord[] = [];
      for (const f of files) {
        if (!TEST_FILE_NAME.test(f.name)) throw new ExecuteError('invalid-input', 'A test file name is not allowed.');
        if (names.has(f.name)) throw new ExecuteError('invalid-input', 'Two test files have the same name.');
        names.add(f.name);
        if (typeof f.content !== 'string' || f.content.trim() === '' || /\u0000/.test(f.content)) throw new ExecuteError('invalid-input', 'A test file is empty or contains a control character.');
        const bytes = Buffer.byteLength(f.content, 'utf8');
        if (bytes > MAX_TEST_FILE_BYTES) throw new ExecuteError('invalid-input', 'A test file is larger than the limit.');
        total += bytes;
        records.push({ path: f.name, bytes, sha256: sha256Bytes(Buffer.from(f.content, 'utf8')), caseIds: [...new Set(f.caseIds ?? [])].sort() });
      }
      if (total > MAX_TEST_TOTAL_BYTES) throw new ExecuteError('invalid-input', 'The test files are larger than the limit together.');
      const staging = within(this.dir(ids), `${TESTS_DIR}.partial-${token}`);
      try {
        mkdirSync(staging, { recursive: true });
        for (const f of files) writeFileSync(within(staging, f.name), f.content, { encoding: 'utf8', flag: 'wx' });
        const target = this.testsDir(ids);
        if (existsSync(target)) rmSync(target, { recursive: true, force: true });
        renameWithRetry(staging, target);
      } finally {
        if (existsSync(staging)) rmSync(staging, { recursive: true, force: true });
      }
      return this.save(ids, s, {
        status: 'generated', busy: null, lastError: null,
        tests: { planSha256: s.plan.sha256, createdAt: this.now().toISOString(), files: records.sort((a, b) => a.path.localeCompare(b.path)), omitted: omitted.map((o) => ({ caseId: o.caseId, reason: o.reason })) },
      });
    });
  }

  /**
   * Ends a started run. Without `out` it only marks the run completed. With `out` it also stores the results and the screenshots they list
   * (the whole `playwright-evidence/` folder is replaced from a staging folder, then the results file) and records the results hash and end time in the
   * state. A cancelled run stores its partial results and ends as `run-failed` with the message "cancelled". The results must be for the saved
   * plan and every listed screenshot must match its hash. Earlier results and the generated tests are untouched when anything is refused.
   */
  async completeRun(ids: Ids, token: string, out?: { results: string; evidence: ReadonlyArray<{ name: string; bytes: Buffer }>; cancelled?: boolean }): Promise<PlaywrightState> {
    return this.mutate(ids, (cur) => {
      const s = this.holder(cur, token, 'run');
      if (!out) return this.save(ids, s, { status: 'completed', busy: null, lastError: null });
      if (Buffer.byteLength(out.results, 'utf8') > MAX_RESULTS_BYTES) throw new ExecuteError('invalid-input', 'The results are larger than the limit.');
      const index = this.resultsIndex(Buffer.from(out.results, 'utf8'));
      if (!index) throw new ExecuteError('invalid-input', 'The results do not match their schema; nothing was stored.');
      if (!s.plan || index.planSha256 !== s.plan.sha256) throw new ExecuteError('invalid-state', 'The results are not for the saved plan; nothing was stored.');
      if (out.evidence.length > MAX_EVIDENCE_FILES) throw new ExecuteError('invalid-input', 'Too many evidence files.');
      const given = new Map<string, Buffer>();
      let total = 0;
      for (const e of out.evidence) {
        if (!EVIDENCE_NAME.test(e.name) || given.has(e.name)) throw new ExecuteError('invalid-input', 'An evidence file name is not allowed or is repeated.');
        if (e.bytes.length < 1 || e.bytes.length > MAX_EVIDENCE_FILE_BYTES) throw new ExecuteError('invalid-input', 'An evidence file is empty or larger than the limit.');
        total += e.bytes.length;
        given.set(e.name, e.bytes);
      }
      if (total > MAX_EVIDENCE_TOTAL_BYTES) throw new ExecuteError('invalid-input', 'The evidence files are larger than the limit together.');
      if (index.evidence.length !== given.size) throw new ExecuteError('invalid-input', 'The results list a different set of evidence files than was given.');
      for (const e of index.evidence) {
        const bytes = given.get(e.file);
        if (!bytes || sha256Bytes(bytes) !== e.sha256 || bytes.length !== e.bytes) throw new ExecuteError('invalid-input', 'An evidence file does not match the results; nothing was stored.');
      }
      const dir = this.evidenceDir(ids);
      const staging = within(this.dir(ids), `${EVIDENCE_DIR}.partial-${token}`);
      const old = within(this.dir(ids), `${EVIDENCE_DIR}.old-${token}`);
      let moved = false;
      try {
        mkdirSync(staging, { recursive: true });
        for (const [name, bytes] of given) writeFileSync(within(staging, name), bytes, { flag: 'wx' });
        if (existsSync(dir)) { renameWithRetry(dir, old); moved = true; }
        renameWithRetry(staging, dir);
        writeTextAtomic(this.resultsPath(ids), out.results);
      } catch (error) {
        // Put the earlier evidence back; the earlier results file was not replaced unless the last step succeeded.
        try { if (moved && !existsSync(dir)) renameWithRetry(old, dir); else if (moved && existsSync(dir)) { rmSync(dir, { recursive: true, force: true }); renameWithRetry(old, dir); } } catch { /* reported by the next read as a finding */ }
        throw error;
      } finally {
        if (existsSync(staging)) rmSync(staging, { recursive: true, force: true });
        if (existsSync(old)) rmSync(old, { recursive: true, force: true });
      }
      const results = { sha256: sha256Bytes(out.results), endedAt: index.endedAt };
      return this.save(ids, s, {
        status: out.cancelled ? 'run-failed' : 'completed', busy: null, results,
        lastError: out.cancelled ? { stage: 'run', message: 'cancelled', at: this.now().toISOString() } : null,
      });
    });
  }

  async fail(ids: Ids, token: string, operation: Operation, stage: string, message: string): Promise<PlaywrightState> {
    return this.mutate(ids, (cur) => this.save(ids, this.holder(cur, token, operation), {
      status: operation === 'plan' ? this.statusAfterFailedPlan(ids, cur as PlaywrightState) : FAILED_STATUS[operation], busy: null,
      lastError: { stage: safeMessage(stage, 60) || operation, message: safeMessage(message), at: this.now().toISOString() },
    }));
  }

  /** Clears an operation whose process no longer exists. Refused while the recorded process is alive, and never done automatically. */
  async abandonInterrupted(ids: Ids, expectedRevision: number, reason: string): Promise<PlaywrightState> {
    return this.mutate(ids, (cur) => {
      if (!cur || cur.revision !== expectedRevision) throw new ExecuteError('invalid-state', 'The Playwright state changed since it was read; reload and try again.');
      if (!cur.busy) throw new ExecuteError('invalid-state', 'No operation is recorded as running.');
      if (processAlive(cur.busy.pid)) throw new ExecuteError('invalid-state', 'The recorded operation is still running; it cannot be abandoned.');
      return this.save(ids, cur, {
        status: cur.busy.operation === 'plan' ? this.statusAfterFailedPlan(ids, cur) : FAILED_STATUS[cur.busy.operation], busy: null,
        lastError: { stage: 'interrupted', message: safeMessage(reason) || 'The operation was interrupted.', at: this.now().toISOString() },
      });
    });
  }

  /**
   * Clears an operation that is provably orphaned: its recorded process no longer exists, or it is this process and the caller states that no job
   * of that kind is queued or running (the job died without ending the operation). An operation of another live process, or one that a job still
   * owns, is refused. Never done automatically by a read.
   */
  async abandonOrphaned(ids: Ids, expectedRevision: number, reason: string, ctx: { jobActive: boolean }): Promise<PlaywrightState> {
    return this.mutate(ids, (cur) => {
      if (!cur || cur.revision !== expectedRevision) throw new ExecuteError('invalid-state', 'The Playwright state changed since it was read; reload and try again.');
      if (!cur.busy) throw new ExecuteError('invalid-state', 'No operation is recorded as running.');
      if (ctx.jobActive) throw new ExecuteError('invalid-state', 'A job for this execution story is still queued or running; the operation is not abandoned.');
      if (cur.busy.pid !== process.pid && processAlive(cur.busy.pid)) throw new ExecuteError('invalid-state', 'The operation belongs to another running process; it is never abandoned from here.');
      return this.save(ids, cur, {
        status: cur.busy.operation === 'plan' ? this.statusAfterFailedPlan(ids, cur) : FAILED_STATUS[cur.busy.operation], busy: null,
        lastError: { stage: 'interrupted', message: safeMessage(reason) || 'The operation was interrupted.', at: this.now().toISOString() },
      });
    });
  }
}
