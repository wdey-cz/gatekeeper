import { createHash } from 'node:crypto';
import { z } from 'zod';
import { EVIDENCE_NAME, MAX_EVIDENCE_FILES, MAX_EVIDENCE_FILE_BYTES, MAX_EVIDENCE_TOTAL_BYTES } from './playwrightExecutionSchema';
import { matchClose, splitArgs, type PlanCase } from './playwrightGenerate';
import { safeMessage } from './service';

/**
 * Results of one Playwright run of an execution story (V2 Playwright workflow, Stage 4): the schema of `playwright-results.json`, the reader of the
 * Playwright JSON report, and the pure builder that turns them into expected-result-level facts.
 *
 * What is derived here is only what happened, never a verdict about a case: an expected result is `passed` only when its `gk.verify` assertion ran
 * and succeeded AND a screenshot taken at that moment was harvested and stored; `failed` only when its assertion ran and failed; everything else
 * is `not-verified` with a reason. The case-level outcome and the reports are a later stage. Nothing here calls Claude, ADO or a browser.
 */

export const RESULTS_VERSION = 'gatekeeper-playwright-results/1.0';
export const REQUESTS_NOTE = 'Requests are recorded only. No request is blocked by method or by whether it references supplied data, and no runtime data isolation is claimed.';

const SHA = z.string().regex(/^[0-9a-f]{64}$/);
const ISO = z.string().datetime();
const CASE_ID = z.string().regex(/^TC-\d{3}$/);
const EXPECTED_ID = z.string().regex(/^TC-\d{3}\.S\d+$/);
const text = (max: number) => z.string().max(max);

export const REASONS = ['earlier-failure', 'not-reached', 'not-run', 'no-evidence', 'no-generated-test', 'data-not-supplied', 'cancelled'] as const;
export type Reason = typeof REASONS[number];
export const TEST_STATUSES = ['passed', 'failed', 'timedOut', 'skipped', 'interrupted', 'blocked', 'notRun'] as const;
export type RunTestStatus = typeof TEST_STATUSES[number];

/** The longest stored error of one test. A Playwright error can list the elements a locator matched; the Healer needs those, so it is longer than a title. Older files hold at most 400 and stay valid. */
export const ERROR_MAX = 1500;

export const EvidenceEntry = z.object({
  file: z.string().regex(EVIDENCE_NAME), sha256: SHA, bytes: z.number().int().min(1),
  kind: z.enum(['verify', 'final', 'failure']), testId: z.string().regex(/^T\d{3}$/), expectedResultId: EXPECTED_ID.nullable(),
}).strict();

export const PlaywrightResults = z.object({
  schemaVersion: z.literal(RESULTS_VERSION),
  project: z.string().min(1).max(64), storyId: z.number().int().min(1), runId: z.string().min(1).max(64), executionId: z.string().min(1).max(64),
  /** `cancelled` means the run was stopped; everything that did not complete is `not-verified`. */
  status: z.enum(['completed', 'cancelled']),
  planSha256: SHA, environment: text(40),
  startedAt: ISO, endedAt: ISO, durationMs: z.number().int().min(0),
  startedBy: text(200), acknowledgedName: text(200),
  runner: z.object({ exitCode: z.number().int().nullable(), timedOut: z.boolean(), durationMs: z.number().int().min(0) }).strict().nullable(),
  signIn: z.object({ outcome: text(40), required: z.boolean(), waitedMs: z.number().int().min(0) }).strict().nullable(),
  edgeVersion: text(60).nullable(),
  tests: z.array(z.object({
    testId: z.string().regex(/^T\d{3}$/), file: text(120), title: text(400), caseId: CASE_ID, adoTestCaseId: z.number().int().min(1).nullable(),
    status: z.enum(TEST_STATUSES), durationMs: z.number().int().min(0).nullable(), error: text(ERROR_MAX).nullable(), blockedReason: text(300).nullable(),
    selections: z.object({ matched: z.number().int().min(0), notMatched: z.number().int().min(0) }).strict(),
    blockedHosts: z.array(text(200)).max(20), externalPassiveHosts: z.array(text(200)).max(20),
  }).strict()).max(300),
  expectedResults: z.array(z.object({
    id: EXPECTED_ID, caseId: CASE_ID, testId: z.string().regex(/^T\d{3}$/).nullable(),
    status: z.enum(['passed', 'failed', 'not-verified']), reason: z.enum(REASONS).nullable(), message: text(300).nullable(), evidence: z.string().regex(EVIDENCE_NAME).nullable(), durationMs: z.number().int().min(0).nullable(),
  }).strict()).max(5000),
  /** Approved cases with no generated test (listed, never omitted). */
  casesWithoutTests: z.array(z.object({ caseId: CASE_ID, title: text(300), /** Why the generator left the case without a test; null when it did not say (unknown). */ reason: text(300).nullable().default(null) }).strict()).max(200),
  requests: z.object({
    note: z.literal(REQUESTS_NOTE),
    observed: z.number().int().min(0), referencingSuppliedData: z.number().int().min(0), notReferencing: z.number().int().min(0),
    items: z.array(z.object({ method: text(10), host: text(120), path: text(160) }).strict()).max(100),
  }).strict(),
  totals: z.object({
    tests: z.number().int().min(0), testsPassed: z.number().int().min(0), testsFailed: z.number().int().min(0), testsOther: z.number().int().min(0),
    expectedResults: z.number().int().min(0), passed: z.number().int().min(0), failed: z.number().int().min(0), notVerified: z.number().int().min(0),
  }).strict(),
  evidence: z.array(EvidenceEntry).max(MAX_EVIDENCE_FILES),
  notes: z.array(text(300)).max(40),
}).strict();
export type PlaywrightResults = z.infer<typeof PlaywrightResults>;

export function parseResults(raw: string): PlaywrightResults | null {
  try { const p = PlaywrightResults.safeParse(JSON.parse(raw)); return p.success ? p.data : null; } catch { return null; }
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// The records the gk runtime writes as Playwright annotations. Untrusted until parsed here.

export const GkVerifyRecord = z.object({ c: CASE_ID, e: EXPECTED_ID, s: z.enum(['passed', 'failed']), m: text(600).optional(), f: text(80).optional(), d: z.number().min(0).max(3_600_000).optional() }).strict();
export type GkVerifyRecord = z.infer<typeof GkVerifyRecord>;
export const GkSelectionRecord = z.object({ matched: z.boolean(), expectedLength: z.number().int().min(0), selectedLength: z.number().int().min(0) }).strict();
export const GkRequestsRecord = z.object({
  observed: z.number().int().min(0), supplied: z.number().int().min(0), notSupplied: z.number().int().min(0),
  items: z.array(z.object({ m: text(10), h: text(120), p: text(160) }).strict()).max(100),
}).strict();

export interface ReportTest {
  status: RunTestStatus; durationMs: number | null; error: string | null;
  annotations: Array<{ type: string; description: string }>;
  attachments: Array<{ name: string; path: string }>;
}

const REPORT_STATUS: Record<string, RunTestStatus> = { passed: 'passed', failed: 'failed', timedOut: 'timedOut', skipped: 'skipped', interrupted: 'interrupted' };
const Annotation = z.object({ type: z.string(), description: z.string().optional() }).passthrough();
const ReportTestSchema = z.object({
  annotations: z.array(Annotation).optional(),
  results: z.array(z.object({
    status: z.string(), duration: z.number().optional(),
    errors: z.array(z.object({ message: z.string().optional() }).passthrough()).optional(),
    annotations: z.array(Annotation).optional(),
    attachments: z.array(z.object({ name: z.string(), path: z.string().optional() }).passthrough()).optional(),
  }).passthrough()).optional(),
}).passthrough();
type RSuite = { specs?: Array<{ title: string; file: string; tests?: Array<z.infer<typeof ReportTestSchema>> }>; suites?: RSuite[] };
const RSuite: z.ZodType<RSuite> = z.lazy(() => z.object({
  specs: z.array(z.object({ title: z.string(), file: z.string(), tests: z.array(ReportTestSchema).optional() }).passthrough()).optional(),
  suites: z.array(RSuite).optional(),
}).passthrough());
const Report = z.object({ suites: z.array(RSuite).optional() }).passthrough();

/** Fixed reasons for tests the runtime stopped because the browser was signed out (never page text). */
export const AUTH_UNAVAILABLE_REASON = 'not signed in: the test browser was not authenticated, so the test was not run';
export const SESSION_EXPIRED_REASON = 'the session expired during this test (it ended on a sign-in page), so its outcome is not trusted';
export const authBlocked = (reason: string | null): boolean => reason === AUTH_UNAVAILABLE_REASON || reason === SESSION_EXPIRED_REASON;
function authReason(found: ReportTest | undefined): string | null {
  const types = new Set((found?.annotations ?? []).map((a) => a.type));
  return types.has('gk-session-expired') ? SESSION_EXPIRED_REASON : types.has('gk-auth-unavailable') ? AUTH_UNAVAILABLE_REASON : null;
}

/** The tests of a Playwright JSON report keyed by "<spec file>::<title>", with their annotations (from the test and its last attempt) and attachments. */
export function readReport(raw: unknown): Map<string, ReportTest> {
  const out = new Map<string, ReportTest>();
  const visit = (s: RSuite): void => {
    for (const spec of s.specs ?? []) {
      const t = spec.tests?.[0];
      const last = t?.results?.at(-1);
      if (!t || !last) continue;
      const seen = new Set<string>();
      const annotations: ReportTest['annotations'] = [];
      for (const a of [...(t.annotations ?? []), ...(last.annotations ?? [])]) {
        const description = String(a.description ?? '');
        const key = `${a.type}\u0000${description}`;
        if (seen.has(key)) continue;
        seen.add(key);
        annotations.push({ type: a.type, description });
      }
      out.set(`${spec.file.split('\\').join('/')}::${spec.title}`, {
        status: REPORT_STATUS[last.status] ?? 'interrupted', durationMs: typeof last.duration === 'number' ? Math.round(last.duration) : null,
        error: last.errors?.map((e) => e.message ?? '').find(Boolean) ?? null, annotations,
        attachments: (last.attachments ?? []).flatMap((a) => (a.path ? [{ name: a.name, path: a.path }] : [])),
      });
    }
    for (const c of s.suites ?? []) visit(c);
  };
  for (const s of Report.parse(raw).suites ?? []) visit(s);
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Reading the stored specs: which tests, which case, which expected results and which data variables, from their literal text.

export interface ScannedTest { title: string; caseId: string; adoText: string; verifies: Array<{ caseId: string; expectedId: string }>; dataEnv: string[] }

const PLAIN = /^(['"])((?:\\.|(?!\1)[^\\\n])*)\1$/;
const TITLE = /^(TC-\d{3}) \| ADO (\d+|not published) \| \S/;
const VERIFY = /(?<![\w$.])gk\s*\.\s*verify\s*\(\s*[^,()]+,\s*(['"])(TC-\d{3})\1\s*,\s*(['"])(TC-\d{3}\.S\d+)\3/g;

/** The tests of one spec file, in source order. A test call that cannot be read (not a literal title) is not listed; the caller then finds it missing. */
export function scanSpec(src: string): ScannedTest[] {
  const out: ScannedTest[] = [];
  for (const m of src.matchAll(/(?<![\w$.])test\s*\(/g)) {
    const open = (m.index ?? 0) + m[0].length - 1;
    const close = matchClose(src, open);
    if (close < 0) continue;
    const args = splitArgs(src.slice(open + 1, close));
    const lit = args?.[0] ? PLAIN.exec(args[0]) : null;
    if (!lit) continue;
    const title = lit[2].replace(/\\(.)/g, '$1');
    const t = TITLE.exec(title);
    if (!t) continue;
    const body = src.slice(open, close + 1);
    out.push({
      title, caseId: t[1], adoText: t[2],
      verifies: [...body.matchAll(VERIFY)].map((v) => ({ caseId: v[2], expectedId: v[4] })),
      dataEnv: [...new Set([...body.matchAll(/\bprocess\.env\.(GK_TESTDATA_\w+)/g)].map((v) => v[1]))],
    });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------

export interface BuildInput {
  meta: {
    project: string; storyId: number; runId: string; executionId: string; planSha256: string; environment: string; startedAt: string; endedAt: string;
    actor: string; typedName: string; status: 'completed' | 'cancelled';
    runner: PlaywrightResults['runner']; signIn: PlaywrightResults['signIn']; edgeVersion: string | null;
  };
  planCases: PlanCase[];
  approved: ReadonlyArray<{ localCaseId: string; title: string }>;
  /** The generator's stated reason per case left without a test. A case with no entry has an unknown reason. */
  omitted?: ReadonlyArray<{ caseId: string; reason: string }>;
  /** Spec files as stored, in file order. */
  specs: ReadonlyArray<{ file: string; tests: ScannedTest[] }>;
  /** The Playwright report by "<file>::<title>"; empty when there is none (a cancelled or crashed run). */
  report: ReadonlyMap<string, ReportTest>;
  /** "<file>::<title>" of tests that were not run, with the reason (names of unavailable data only). */
  blocked: ReadonlyMap<string, string>;
  /** The PNG bytes of an attachment path, or null when it is missing, not a PNG, outside the workspace or too large. */
  readEvidence: (attachmentPath: string) => Buffer | null;
  scrub: (s: string) => string;
}

const sha256 = (b: Buffer): string => createHash('sha256').update(b).digest('hex');
const clean = (s: string, max: number, scrub: (x: string) => string): string => safeMessage(scrub(s), max);
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
/** True for bytes that look like a PNG within the per-file limit. */
export const isPng = (b: Buffer): boolean => b.length >= 8 && b.length <= MAX_EVIDENCE_FILE_BYTES && b.subarray(0, 4).equals(PNG_MAGIC);

/** Builds the results and the evidence files to store. Pure apart from `readEvidence`. */
export function buildResults(input: BuildInput): { results: PlaywrightResults; evidence: Array<{ name: string; bytes: Buffer }> } {
  const { meta, scrub } = input;
  const notes: string[] = [];
  const evidence: Array<{ name: string; bytes: Buffer }> = [];
  const entries: PlaywrightResults['evidence'] = [];
  let totalBytes = 0;
  let capNoted = false;
  const store = (name: string, kind: 'verify' | 'final' | 'failure', testId: string, expectedResultId: string | null, attachmentPath: string | undefined): string | null => {
    if (!attachmentPath) return null;
    const bytes = input.readEvidence(attachmentPath);
    if (!bytes || !isPng(bytes)) return null;
    if (entries.length >= MAX_EVIDENCE_FILES || totalBytes + bytes.length > MAX_EVIDENCE_TOTAL_BYTES) {
      if (!capNoted) { notes.push('The evidence limit was reached; later screenshots were not stored and their expected results are not verified.'); capNoted = true; }
      return null;
    }
    if (!EVIDENCE_NAME.test(name) || entries.some((e) => e.file === name)) return null;
    totalBytes += bytes.length;
    evidence.push({ name, bytes });
    entries.push({ file: name, sha256: sha256(bytes), bytes: bytes.length, kind, testId, expectedResultId });
    return name;
  };

  const planOf = new Map(input.planCases.map((p) => [p.caseId, p]));
  const tests: PlaywrightResults['tests'] = [];
  type Rec = { testId: string; rec: GkVerifyRecord; evidence: string | null };
  const records: Rec[] = [];
  const failedIn = new Set<string>(); // testIds with a failed verify
  const requestItems: PlaywrightResults['requests']['items'] = [];
  let reqObserved = 0; let reqSupplied = 0; let reqNot = 0;
  const testIdOf = new Map<string, string>();
  const owners = new Map<string, string[]>(); // expected-result ID -> testIds that contain its verify
  const casesWithTests = new Set<string>();

  for (const spec of input.specs) {
    for (const t of spec.tests) {
      const testId = `T${String(tests.length + 1).padStart(3, '0')}`;
      const key = `${spec.file}::${t.title}`;
      testIdOf.set(key, testId);
      casesWithTests.add(t.caseId);
      for (const v of t.verifies) owners.set(v.expectedId, [...(owners.get(v.expectedId) ?? []), testId]);
      const found = input.report.get(key);
      const reason = input.blocked.get(key) ?? authReason(found);
      const status: RunTestStatus = reason ? 'blocked' : found?.status ?? 'notRun';
      let selMatched = 0; let selNot = 0;
      let seq = 0;
      if (found) {
        const attachment = (name: string | undefined): string | undefined => (name ? found.attachments.find((a) => a.name === name)?.path : undefined);
        for (const a of found.annotations) {
          if (a.type === 'gk-verify') {
            let parsed: ReturnType<typeof GkVerifyRecord.safeParse>;
            try { parsed = GkVerifyRecord.safeParse(JSON.parse(a.description)); } catch { continue; }
            if (!parsed.success) continue;
            seq += 1;
            const rec = parsed.data;
            const file = store(`${testId}-verify-${seq}-${rec.e}.png`, 'verify', testId, rec.e, attachment(rec.f));
            if (rec.s === 'failed') failedIn.add(testId);
            records.push({ testId, rec, evidence: file });
          } else if (a.type === 'gk-selection') {
            try { const p = GkSelectionRecord.safeParse(JSON.parse(a.description)); if (p.success) { if (p.data.matched) selMatched += 1; else selNot += 1; } } catch { /* ignore */ }
          } else if (a.type === 'gk-requests') {
            try {
              const p = GkRequestsRecord.safeParse(JSON.parse(a.description));
              if (p.success) {
                reqObserved += p.data.observed; reqSupplied += p.data.supplied; reqNot += p.data.notSupplied;
                for (const i of p.data.items) if (requestItems.length < 100) requestItems.push({ method: clean(i.m, 10, scrub), host: clean(i.h, 120, scrub), path: clean(i.p, 160, scrub) });
              }
            } catch { /* ignore */ }
          }
        }
        store(`${testId}-final.png`, 'final', testId, null, found.attachments.find((a) => a.name === 'gk-final')?.path);
        store(`${testId}-failure.png`, 'failure', testId, null, found.attachments.find((a) => a.name === 'gk-failure')?.path);
      }
      tests.push({
        testId, file: spec.file, title: clean(t.title, 400, scrub), caseId: t.caseId, adoTestCaseId: t.adoText === 'not published' ? null : Number(t.adoText),
        status, durationMs: found?.durationMs ?? null,
        error: status === 'passed' ? null : clean(found?.error ?? reason ?? (status === 'notRun' ? (meta.status === 'cancelled' ? 'The run was cancelled before this test finished.' : 'The test did not appear in the Playwright report.') : ''), ERROR_MAX, scrub) || null,
        blockedReason: reason ? clean(reason, 300, scrub) : null, selections: { matched: selMatched, notMatched: selNot },
        blockedHosts: (found?.annotations ?? []).filter((a) => a.type === 'gk-blocked-host').map((a) => clean(a.description, 200, scrub)).slice(0, 20),
        externalPassiveHosts: (found?.annotations ?? []).filter((a) => a.type === 'gk-passive-host').map((a) => clean(a.description, 200, scrub)).slice(0, 20),
      });
    }
  }

  // ---- expected results, in plan order: only what an executed assertion and its stored screenshot show is passed or failed
  const byTest = new Map(tests.map((t) => [t.testId, t]));
  const expectedResults: PlaywrightResults['expectedResults'] = [];
  const approvedIds = input.approved.map((a) => a.localCaseId);
  for (const caseId of approvedIds) {
    for (const id of planOf.get(caseId)?.expectedIds ?? []) {
      const own = records.filter((r) => r.rec.e === id && r.rec.c === caseId);
      const failed = own.find((r) => r.rec.s === 'failed');
      const passed = own.find((r) => r.rec.s === 'passed');
      const ownerIds = owners.get(id) ?? [];
      const base = { id, caseId, testId: (failed ?? passed)?.testId ?? ownerIds[0] ?? null };
      if (failed) { expectedResults.push({ ...base, status: 'failed', reason: null, message: clean(failed.rec.m ?? 'The assertion failed.', 300, scrub), evidence: failed.evidence, durationMs: failed.rec.d === undefined ? null : Math.round(failed.rec.d) }); continue; }
      if (passed && passed.evidence) { expectedResults.push({ ...base, status: 'passed', reason: null, message: null, evidence: passed.evidence, durationMs: passed.rec.d === undefined ? null : Math.round(passed.rec.d) }); continue; }
      if (passed) { expectedResults.push({ ...base, status: 'not-verified', reason: 'no-evidence', message: 'The assertion succeeded but no screenshot was stored for it.', evidence: null, durationMs: null }); continue; }
      let reason: Reason;
      if (!casesWithTests.has(caseId)) reason = 'no-generated-test';
      else if (ownerIds.some((o) => authBlocked(byTest.get(o)?.blockedReason ?? null))) reason = 'not-run';
      else if (ownerIds.length > 0 && ownerIds.every((o) => byTest.get(o)?.status === 'blocked')) reason = 'data-not-supplied';
      else if (ownerIds.some((o) => failedIn.has(o))) reason = 'earlier-failure';
      else if (meta.status === 'cancelled') reason = 'cancelled';
      else if (ownerIds.length > 0 && ownerIds.every((o) => byTest.get(o)?.status === 'notRun')) reason = 'not-run';
      else reason = 'not-reached';
      expectedResults.push({ ...base, status: 'not-verified', reason, message: null, evidence: null, durationMs: null });
    }
  }

  const count = (s: RunTestStatus[]): number => tests.filter((t) => s.includes(t.status)).length;
  const results: PlaywrightResults = {
    schemaVersion: RESULTS_VERSION, project: meta.project, storyId: meta.storyId, runId: meta.runId, executionId: meta.executionId, status: meta.status,
    planSha256: meta.planSha256, environment: meta.environment, startedAt: meta.startedAt, endedAt: meta.endedAt,
    durationMs: Math.max(0, Date.parse(meta.endedAt) - Date.parse(meta.startedAt)), startedBy: clean(meta.actor, 200, scrub), acknowledgedName: clean(meta.typedName, 200, scrub),
    runner: meta.runner, signIn: meta.signIn, edgeVersion: meta.edgeVersion, tests, expectedResults,
    casesWithoutTests: input.approved.filter((a) => !casesWithTests.has(a.localCaseId)).map((a) => { const why = (input.omitted ?? []).find((o) => o.caseId === a.localCaseId)?.reason; return { caseId: a.localCaseId, title: clean(a.title, 300, scrub), reason: why ? clean(why, 300, scrub) : null }; }),
    requests: { note: REQUESTS_NOTE, observed: reqObserved, referencingSuppliedData: reqSupplied, notReferencing: reqNot, items: requestItems },
    totals: {
      tests: tests.length, testsPassed: count(['passed']), testsFailed: count(['failed', 'timedOut']), testsOther: count(['skipped', 'interrupted', 'blocked', 'notRun']),
      expectedResults: expectedResults.length, passed: expectedResults.filter((e) => e.status === 'passed').length, failed: expectedResults.filter((e) => e.status === 'failed').length,
      notVerified: expectedResults.filter((e) => e.status === 'not-verified').length,
    },
    evidence: entries, notes,
  };
  return { results: PlaywrightResults.parse(results), evidence };
}

/** Whether any of the values appears in the serialized results (checked before anything is stored). */
export function containsValue(results: PlaywrightResults, values: readonly string[]): boolean {
  const s = JSON.stringify(results);
  return values.some((v) => v.length >= 4 && s.includes(v));
}
