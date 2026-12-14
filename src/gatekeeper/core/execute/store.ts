import { createHash, randomBytes } from 'node:crypto';
import path from 'node:path';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import type { GatekeeperConfig } from '../config';
import { appendAudit, assertRunId, assertStoryId, readAudit, readJsonIfExists, sha256, withLock, within, writeJsonAtomic, type AuditEntry } from '../publish/store';
import { ATTEMPT_ID, EVIDENCE_FILE, EXECUTE_DIR, ExecuteState, GENERATED_DIR, GENERATION_ID, GenerationManifest, MANIFEST_FILE, PLAN_REVISION_FILE, PlannerAttempt, RUN_ID, RUNS_DIR, RunRecord, RunResults } from './schema';

/**
 * ExecuteStore (Playwright Tests workflow): the only reader and writer of `<artifactRoot>/<story>/<run>/execute/`.
 *
 *   state.json                 the one mutable index (atomic writes, revision-checked, under the folder lock)
 *   revisions/plan-rNNNN.md    write-once plan history (exclusive create; never replaced)
 *   planner/PNNN.json          sanitized planner attempt records
 *   planner/PNNN-session/      the guard policy and guard log of that attempt's browser session
 *   audit.jsonl                hash-chained audit
 *
 * `plan.md` exists only while a plan revision is approved (Stage E3): it is written atomically on approval and removed when the approval is
 * revoked or invalidated by an edit. The revisions it was copied from are never changed.
 *   runs/X001/                one Playwright execution run (Stage E5): run.json (updated while it runs), results.json (write-once), evidence/
 *                             (screenshots), logs/ and the isolated workspace/. Never overwritten; a later run is X002.
 *   generated/G001/           one generation: the spec files and manifest.json (Stage E4). Built in a staging folder and renamed into place only
 *                             when complete, so a generation folder is never half-written; never overwritten, never removed here.
 *
 * Reads take no lock, write nothing and create no folder. A record that does not match its schema, or that belongs to another story, run
 * or project, is refused and never repaired. Writes happen only inside `mutate`, which holds the folder lock.
 */

export type ExecuteErrorCode = 'invalid-state' | 'invalid-input' | 'not-found';
export class ExecuteError extends Error {
  constructor(readonly code: ExecuteErrorCode, message: string) { super(message); this.name = 'ExecuteError'; }
}

const pad = (n: number, width: number): string => String(n).padStart(width, '0');

export class ExecuteStore {
  constructor(private readonly config: GatekeeperConfig) {}

  /** The run's execute folder, resolved like the other per-run stores: validated IDs, contained in the artifact root. */
  dir(storyId: number, runId: string): string {
    assertStoryId(storyId);
    assertRunId(runId);
    return within(this.config.artifactRoot, String(storyId), runId, EXECUTE_DIR);
  }

  statePath(storyId: number, runId: string): string { return within(this.dir(storyId, runId), 'state.json'); }
  auditPath(storyId: number, runId: string): string { return within(this.dir(storyId, runId), 'audit.jsonl'); }
  generatedDir(storyId: number, runId: string): string { return within(this.dir(storyId, runId), GENERATED_DIR); }
  generationDir(storyId: number, runId: string, generationId: string): string {
    if (!GENERATION_ID.test(generationId)) throw new ExecuteError('invalid-input', 'Invalid generation ID.');
    return within(this.generatedDir(storyId, runId), generationId);
  }
  runsDir(storyId: number, runId: string): string { return within(this.dir(storyId, runId), RUNS_DIR); }
  runDir(storyId: number, runId: string, xid: string): string {
    if (!RUN_ID.test(xid)) throw new ExecuteError('invalid-input', 'Invalid execution run ID.');
    return within(this.runsDir(storyId, runId), xid);
  }
  evidencePath(storyId: number, runId: string, xid: string, file: string): string {
    if (!EVIDENCE_FILE.test(file)) throw new ExecuteError('invalid-input', 'Invalid evidence file name.');
    return within(this.runDir(storyId, runId, xid), 'evidence', file);
  }
  planMdPath(storyId: number, runId: string): string { return within(this.dir(storyId, runId), 'plan.md'); }
  revisionPath(storyId: number, runId: string, revision: number): string { return within(this.dir(storyId, runId), 'revisions', `plan-r${pad(revision, 4)}.md`); }
  attemptPath(storyId: number, runId: string, attemptId: string): string {
    if (!ATTEMPT_ID.test(attemptId)) throw new ExecuteError('invalid-input', 'Invalid planner attempt ID.');
    return within(this.dir(storyId, runId), 'planner', `${attemptId}.json`);
  }
  /** Folder for the guard policy and log of one attempt's browser session. Created by the session runner. */
  sessionDir(storyId: number, runId: string, attemptId: string): string {
    if (!ATTEMPT_ID.test(attemptId)) throw new ExecuteError('invalid-input', 'Invalid planner attempt ID.');
    return within(this.dir(storyId, runId), 'planner', `${attemptId}-session`);
  }

  // ------------------------------------------------------------------------------------------------ reads

  /** The stored state, or null when no plan has been started for this run. */
  readState(storyId: number, runId: string): ExecuteState | null {
    let raw: unknown;
    try { raw = readJsonIfExists(this.statePath(storyId, runId)); } catch { throw new ExecuteError('invalid-state', 'The execute record state.json cannot be read; it is not changed or repaired.'); }
    if (raw === null) return null;
    const parsed = ExecuteState.safeParse(raw);
    if (!parsed.success) throw new ExecuteError('invalid-state', 'The execute record state.json does not match its schema; it is not changed or repaired.');
    const s = parsed.data;
    this.checkOwner(s, storyId, runId, 'state.json');
    return s;
  }

  readAttempt(storyId: number, runId: string, attemptId: string): PlannerAttempt | null {
    let raw: unknown;
    try { raw = readJsonIfExists(this.attemptPath(storyId, runId, attemptId)); } catch { throw new ExecuteError('invalid-state', `The planner record ${attemptId}.json cannot be read; it is not changed or repaired.`); }
    if (raw === null) return null;
    const parsed = PlannerAttempt.safeParse(raw);
    if (!parsed.success) throw new ExecuteError('invalid-state', `The planner record ${attemptId}.json does not match its schema; it is not changed or repaired.`);
    this.checkOwner(parsed.data, storyId, runId, `${attemptId}.json`);
    if (parsed.data.attemptId !== attemptId) throw new ExecuteError('invalid-state', `The planner record ${attemptId}.json names another attempt and is refused.`);
    return parsed.data;
  }

  /** Attempt IDs on disk, oldest first (names only; a damaged record is reported when it is read, never skipped silently). */
  attemptIds(storyId: number, runId: string): string[] {
    const dir = within(this.dir(storyId, runId), 'planner');
    if (!existsSync(dir)) return [];
    return readdirSync(dir).map((n) => /^(P\d{3})\.json$/.exec(n)?.[1]).filter((x): x is string => !!x).sort();
  }

  /** Plan revision numbers on disk, ascending. */
  revisionNumbers(storyId: number, runId: string): number[] {
    const dir = within(this.dir(storyId, runId), 'revisions');
    if (!existsSync(dir)) return [];
    return readdirSync(dir).map((n) => PLAN_REVISION_FILE.exec(n)?.[1]).filter((x): x is string => !!x).map(Number).sort((a, b) => a - b);
  }

  /** The stored plan text of one revision, or null. */
  readRevision(storyId: number, runId: string, revision: number): string | null {
    const file = this.revisionPath(storyId, runId, revision);
    return existsSync(file) ? readFileSync(file, 'utf8') : null;
  }

  /** The approved `plan.md` text, or null when there is none. */
  readPlanMd(storyId: number, runId: string): string | null {
    const file = this.planMdPath(storyId, runId);
    return existsSync(file) ? readFileSync(file, 'utf8') : null;
  }

  /** Generation IDs on disk, oldest first (names only; staging folders are not generations). */
  generationIds(storyId: number, runId: string): string[] {
    const dir = this.generatedDir(storyId, runId);
    if (!existsSync(dir)) return [];
    return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && GENERATION_ID.test(e.name)).map((e) => e.name).sort();
  }

  /**
   * One generation, verified: its manifest matches the schema and belongs to this story, run, project and generation, every listed file exists
   * with the recorded size and SHA-256, and no other file is present. A generation that fails any check is reported with `problem` and is
   * never repaired or used.
   */
  readGeneration(storyId: number, runId: string, generationId: string): { manifest: GenerationManifest | null; problem: string | null } {
    const dir = this.generationDir(storyId, runId, generationId);
    const bad = (problem: string) => ({ manifest: null, problem });
    let raw: unknown;
    try { raw = readJsonIfExists(within(dir, MANIFEST_FILE)); } catch { return bad('manifest.json cannot be read.'); }
    if (raw === null) return bad('manifest.json is missing.');
    const parsed = GenerationManifest.safeParse(raw);
    if (!parsed.success) return bad('manifest.json does not match its schema.');
    const m = parsed.data;
    if (m.storyId !== storyId || m.runId !== runId || m.generationId !== generationId || (m.project !== undefined && m.project !== this.config.project.id)) return bad('manifest.json belongs to another story, run, project or generation.');
    const expected = new Set<string>([MANIFEST_FILE]);
    for (const f of m.files) {
      expected.add(f.path);
      const file = within(dir, ...f.path.split('/'));
      if (!existsSync(file)) return bad(`${f.path} is missing.`);
      const content = readFileSync(file);
      if (content.length !== f.bytes || createHash('sha256').update(content).digest('hex') !== f.sha256) return bad(`${f.path} does not match its recorded hash.`);
    }
    const walk = (d: string, prefix: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(within(d, e.name), `${prefix}${e.name}/`) : [`${prefix}${e.name}`]));
    const extra = walk(dir, '').filter((p) => !expected.has(p));
    if (extra.length) return bad('The folder holds files the manifest does not list.');
    return { manifest: m, problem: null };
  }

  /** Execution run IDs on disk, oldest first. */
  runIds(storyId: number, runId: string): string[] {
    const dir = this.runsDir(storyId, runId);
    if (!existsSync(dir)) return [];
    return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && RUN_ID.test(e.name)).map((e) => e.name).sort();
  }

  /** The run record of one execution run, verified against its folder (story, run, project, ID). A damaged one is refused, never repaired. */
  readRunRecord(storyId: number, runId: string, xid: string): RunRecord | null {
    let raw: unknown;
    try { raw = readJsonIfExists(within(this.runDir(storyId, runId, xid), 'run.json')); } catch { throw new ExecuteError('invalid-state', `The execution record ${xid}/run.json cannot be read; it is not changed or repaired.`); }
    if (raw === null) return null;
    const parsed = RunRecord.safeParse(raw);
    if (!parsed.success) throw new ExecuteError('invalid-state', `The execution record ${xid}/run.json does not match its schema; it is not changed or repaired.`);
    this.checkOwner(parsed.data, storyId, runId, `${xid}/run.json`);
    if (parsed.data.executionRunId !== xid) throw new ExecuteError('invalid-state', `The execution record ${xid}/run.json names another run and is refused.`);
    return parsed.data;
  }

  /** The results of one execution run, verified against the hash its run record holds. Null when the run produced none. */
  readResults(storyId: number, runId: string, xid: string): { results: RunResults | null; problem: string | null } {
    const rec = this.readRunRecord(storyId, runId, xid);
    const file = within(this.runDir(storyId, runId, xid), 'results.json');
    if (!existsSync(file)) return { results: null, problem: rec?.resultsSha256 ? 'results.json is missing.' : null };
    const text = readFileSync(file, 'utf8');
    if (!rec?.resultsSha256 || sha256(text) !== rec.resultsSha256) return { results: null, problem: 'results.json does not match the hash in run.json.' };
    let raw: unknown;
    try { raw = JSON.parse(text); } catch { return { results: null, problem: 'results.json cannot be read.' }; }
    const parsed = RunResults.safeParse(raw);
    if (!parsed.success) return { results: null, problem: 'results.json does not match its schema.' };
    if (parsed.data.executionRunId !== xid || parsed.data.storyId !== storyId || parsed.data.runId !== runId) return { results: null, problem: 'results.json belongs to another run.' };
    return { results: parsed.data, problem: null };
  }

  /** Next free execution run ID, counting every folder. Call inside `mutate`. */
  nextRunId(storyId: number, runId: string): string {
    const last = this.runIds(storyId, runId).at(-1);
    const n = (last ? Number(last.slice(1)) : 0) + 1;
    if (n > 999) throw new ExecuteError('invalid-state', 'This run has reached the limit of 999 execution runs.');
    return `X${pad(n, 3)}`;
  }

  writeRunRecord(rec: RunRecord): void {
    RunRecord.parse(rec);
    writeJsonAtomic(within(this.runDir(rec.storyId, rec.runId, rec.executionRunId), 'run.json'), rec);
  }

  /** Exclusive create of results.json (never replaced). Returns the SHA-256 of the stored text. */
  writeResults(storyId: number, runId: string, xid: string, results: RunResults): string {
    RunResults.parse(results);
    const text = `${JSON.stringify(results, null, 2)}\n`;
    const file = within(this.runDir(storyId, runId, xid), 'results.json');
    mkdirSync(path.dirname(file), { recursive: true });
    try { writeFileSync(file, text, { encoding: 'utf8', flag: 'wx' }); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new ExecuteError('invalid-state', `Results for ${xid} already exist and are never replaced.`);
      throw error;
    }
    return sha256(text);
  }

  audit(storyId: number, runId: string): ReturnType<typeof readAudit> { return readAudit(this.auditPath(storyId, runId)); }

  // ------------------------------------------------------------------------------------------------ writes

  /** Runs `fn` while holding the folder lock (the lock helper creates the folder). Keep it short: a lock is stale after ten minutes. */
  mutate<T>(storyId: number, runId: string, fn: () => T | Promise<T>): Promise<T> { return withLock(this.dir(storyId, runId), fn); }

  /** Next free planner attempt ID, counting every record on disk. Call inside `mutate`. */
  nextAttemptId(storyId: number, runId: string): string {
    const last = this.attemptIds(storyId, runId).at(-1);
    const n = (last ? Number(last.slice(1)) : 0) + 1;
    if (n > 999) throw new ExecuteError('invalid-state', 'This run has reached the limit of 999 planner attempts.');
    return `P${pad(n, 3)}`;
  }

  /** Next free plan revision number, counting every revision file on disk (a revision written before a crash is never reused). */
  nextRevision(storyId: number, runId: string, state: ExecuteState | null): number {
    return Math.max(this.revisionNumbers(storyId, runId).at(-1) ?? 0, state?.planRevision ?? 0) + 1;
  }

  writeState(state: ExecuteState): void {
    ExecuteState.parse(state);
    writeJsonAtomic(this.statePath(state.storyId, state.runId), state);
  }

  writeAttempt(attempt: PlannerAttempt): void {
    PlannerAttempt.parse(attempt);
    writeJsonAtomic(this.attemptPath(attempt.storyId, attempt.runId, attempt.attemptId), attempt);
  }

  /** Exclusive create: an existing revision is never replaced. Returns the SHA-256 of the stored text. */
  writeRevision(storyId: number, runId: string, revision: number, markdown: string): string {
    const file = this.revisionPath(storyId, runId, revision);
    mkdirSync(within(this.dir(storyId, runId), 'revisions'), { recursive: true });
    const content = markdown.endsWith('\n') ? markdown : `${markdown}\n`;
    try { writeFileSync(file, content, { encoding: 'utf8', flag: 'wx' }); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new ExecuteError('invalid-state', `Plan revision ${revision} already exists and is never replaced.`);
      throw error;
    }
    return sha256(content);
  }

  /** Atomic create-or-replace of `plan.md` (temporary file, then rename). Returns the SHA-256 of the stored text. Call inside `mutate`. */
  writePlanMd(storyId: number, runId: string, markdown: string): string {
    const file = this.planMdPath(storyId, runId);
    mkdirSync(this.dir(storyId, runId), { recursive: true });
    const content = markdown.endsWith('\n') ? markdown : `${markdown}\n`;
    const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
    writeFileSync(tmp, content, { encoding: 'utf8', flag: 'wx' });
    for (let attempt = 0; ; attempt += 1) {
      try { renameSync(tmp, file); break; } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (attempt < 5 && (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY')) continue;
        rmSync(tmp, { force: true });
        throw error;
      }
    }
    return sha256(content);
  }

  /** Removes `plan.md` (an approval ended). Only that one file; revisions are never touched. Call inside `mutate`. */
  removePlanMd(storyId: number, runId: string): void { rmSync(this.planMdPath(storyId, runId), { force: true }); }

  /**
   * Writes one generation: every file (exclusive create) and then manifest.json into a staging folder, which is renamed to its final name as one
   * step. An existing generation is never replaced; on any error the staging folder is removed, so nothing partial is left. Call inside `mutate`.
   */
  commitGeneration(storyId: number, runId: string, generationId: string, files: ReadonlyArray<{ path: string; content: string }>, manifest: GenerationManifest): string {
    const finalDir = this.generationDir(storyId, runId, generationId);
    if (existsSync(finalDir)) throw new ExecuteError('invalid-state', `Generation ${generationId} already exists and is never replaced.`);
    const staging = within(this.generatedDir(storyId, runId), `.staging-${randomBytes(4).toString('hex')}`);
    try {
      mkdirSync(staging, { recursive: true });
      for (const f of files) {
        const file = within(staging, ...f.path.split('/'));
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, f.content, { encoding: 'utf8', flag: 'wx' });
      }
      GenerationManifest.parse(manifest);
      const text = `${JSON.stringify(manifest, null, 2)}\n`;
      writeFileSync(within(staging, MANIFEST_FILE), text, { encoding: 'utf8', flag: 'wx' });
      for (let attempt = 0; ; attempt += 1) {
        try { renameSync(staging, finalDir); break; } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (attempt < 5 && (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY')) continue;
          throw error;
        }
      }
      return sha256(text);
    } catch (error) {
      rmSync(staging, { recursive: true, force: true });
      throw error;
    }
  }

  /** Staging folders left by a process that stopped: removed (they hold no valid generation). Call inside `mutate`. */
  clearStaging(storyId: number, runId: string): void {
    const dir = this.generatedDir(storyId, runId);
    if (!existsSync(dir)) return;
    for (const e of readdirSync(dir, { withFileTypes: true })) if (e.isDirectory() && e.name.startsWith('.staging-') && statSync(within(dir, e.name)).isDirectory()) rmSync(within(dir, e.name), { recursive: true, force: true });
  }

  /** Next free generation ID: counts every generation folder, so an ID is never reused. Call inside `mutate`. */
  nextGenerationId(storyId: number, runId: string): string {
    const last = this.generationIds(storyId, runId).at(-1);
    const n = (last ? Number(last.slice(1)) : 0) + 1;
    if (n > 999) throw new ExecuteError('invalid-state', 'This run has reached the limit of 999 generations.');
    return `G${pad(n, 3)}`;
  }

  appendAudit(storyId: number, runId: string, entry: Omit<AuditEntry, 'seq' | 'prevHash' | 'hash'>): AuditEntry {
    return appendAudit(this.auditPath(storyId, runId), entry);
  }

  private checkOwner(r: { storyId: number; runId: string; project?: string | undefined }, storyId: number, runId: string, label: string): void {
    if (r.storyId !== storyId || r.runId !== runId || (r.project !== undefined && r.project !== this.config.project.id)) {
      throw new ExecuteError('invalid-state', `The execute record ${label} belongs to another story, run or project and is refused.`);
    }
  }
}
