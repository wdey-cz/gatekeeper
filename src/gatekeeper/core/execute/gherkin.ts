import { createHash } from 'node:crypto';
import { z } from 'zod';
import { textProblems } from '../resources/checks';
import type { DataRequired } from './executionStory';

/**
 * Gherkin feature files of an execution story (Stage 1: representation, validation and deterministic rendering).
 *
 * `execution_plan.json` is the single source of truth. The `features` it may carry hold the structure only; the `.feature` text, the per-feature
 * test-data mapping and the ZIP are rendered from it on request, never stored, so a downloaded copy can never change the canonical story.
 * One scenario per approved test case; expected-result IDs travel with the `Then` lines; data is referenced by name only.
 * Nothing here contacts anything, reads a file or runs a model.
 */

export const FEATURE_VERSION = 'gatekeeper-feature-test-data/1.0';

const line = (max: number) => z.string().trim().min(1).max(max);
const CASE_ID = z.string().regex(/^TC-\d{3}$/);
const EXPECTED_ID = z.string().regex(/^TC-\d{3}\.S\d{1,3}$/);
/** A feature's file name without its extension. Part of a download name, so it is restricted. */
export const FEATURE_FILE = z.string().regex(/^[a-z0-9][a-z0-9-]{0,60}$/);

export const FeatureThen = z.object({
  text: line(500),
  /** The expected results of the approved case this line states. Each ID appears exactly once in the whole scenario. */
  expected_result_ids: z.array(EXPECTED_ID).max(30),
}).strict();

export const FeatureScenario = z.object({
  case_id: CASE_ID,
  title: line(200),
  /** `unresolved`: the case could not be expressed; it is reported with its reason and has no steps. */
  status: z.enum(['covered', 'unresolved']),
  reason: z.string().trim().max(500).nullable(),
  given: z.array(line(400)).max(20),
  when: z.array(line(400)).max(20),
  then: z.array(FeatureThen).max(30),
}).strict();

export const Feature = z.object({
  file: FEATURE_FILE,
  name: line(120),
  description: z.string().trim().max(500).nullable(),
  scenarios: z.array(FeatureScenario).min(1).max(60),
}).strict();
export type Feature = z.infer<typeof Feature>;

export const FeatureSet = z.array(Feature).min(1).max(30);
export type FeatureSet = z.infer<typeof FeatureSet>;

/** What validation and rendering need to know about an approved case. */
export interface FeatureCaseFacts { localCaseId: string; title: string; expectedResultIds: string[] }

/** The facts validation and rendering need from the approved cases. An expected result exists for each step that states one, with the stable ID `TC-nnn.S<step>`. */
export function featureCaseFacts(cases: ReadonlyArray<{ localCaseId: string; case: { title: string; steps: ReadonlyArray<{ expectedResult: string }> } }>): FeatureCaseFacts[] {
  return cases.map((c) => ({
    localCaseId: c.localCaseId, title: c.case.title,
    expectedResultIds: c.case.steps.flatMap((st, i) => (st.expectedResult.trim() ? [`${c.localCaseId}.S${i + 1}`] : [])),
  }));
}

const oneLine = (s: string): string => s.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
/** Step text must never start a Gherkin comment or tag, nor open a docstring. */
const stepText = (s: string): string => oneLine(s).replace(/^[#@]+\s*/, '').replace(/"""/g, '"');

// ---------------------------------------------------------------------------------------------------------------- validation

/**
 * Checks the features against the approved cases. Pure. Issues carry IDs and labels only, never the content that failed.
 * - every approved case is exactly one scenario (covered or explicitly unresolved with a reason);
 * - a covered scenario states each expected result of its case exactly once, and no other ID;
 * - file names are unique; no text looks like a credential, and no supplied value appears in the text (data is referenced by name).
 */
export function validateFeatures(features: FeatureSet, cases: readonly FeatureCaseFacts[], suppliedValues: readonly string[] = []): string[] {
  const issues: string[] = [];
  const approved = new Map(cases.map((c) => [c.localCaseId, c]));
  const files = new Set<string>();
  const placed = new Map<string, number>();
  const values = suppliedValues.map((v) => v.trim().toLowerCase()).filter((v) => v.length >= 4);
  const labels = new Set<string>();
  const scan = (t: string | null): void => {
    if (!t) return;
    for (const p of textProblems(t, 0, false)) labels.add(p);
  };
  for (const f of features) {
    if (files.has(f.file)) issues.push(`feature file "${f.file}" appears more than once`);
    files.add(f.file);
    scan(f.name); scan(f.description);
    for (const s of f.scenarios) {
      const c = approved.get(s.case_id);
      if (!c) { issues.push(`${s.case_id} is not an approved case`); continue; }
      placed.set(s.case_id, (placed.get(s.case_id) ?? 0) + 1);
      scan(s.title); scan(s.reason);
      const texts = [s.title, s.reason ?? '', ...s.given, ...s.when, ...s.then.map((t) => t.text)];
      scan(s.given.join(' ')); scan(s.when.join(' ')); s.then.forEach((t) => scan(t.text));
      if (values.length && texts.some((t) => values.some((v) => t.toLowerCase().includes(v)))) issues.push(`${s.case_id}: a supplied test data value appears in the text; refer to the data by its name`);
      if (s.status === 'unresolved') {
        if (!s.reason || s.reason.trim().length < 5) issues.push(`${s.case_id} is unresolved without a reason`);
        if (s.given.length || s.when.length || s.then.length) issues.push(`${s.case_id} is unresolved but has steps`);
        continue;
      }
      if (s.reason !== null) issues.push(`${s.case_id} is covered but has a reason`);
      if (s.when.length === 0) issues.push(`${s.case_id} has no When step`);
      const stated = s.then.flatMap((t) => t.expected_result_ids);
      const expected = new Set(c.expectedResultIds);
      const count = new Map<string, number>();
      for (const id of stated) count.set(id, (count.get(id) ?? 0) + 1);
      for (const id of count.keys()) if (!expected.has(id)) issues.push(`${s.case_id}: expected result ${id} is not an expected result of this case`);
      for (const [id, n] of count) if (n > 1 && expected.has(id)) issues.push(`${s.case_id}: expected result ${id} appears ${n} times`);
      for (const id of expected) if (!count.has(id)) issues.push(`${s.case_id}: expected result ${id} is not covered`);
      if (expected.size > 0 && s.then.length === 0) issues.push(`${s.case_id} has no Then step`);
    }
  }
  for (const c of cases) {
    const n = placed.get(c.localCaseId) ?? 0;
    if (n === 0) issues.push(`approved case ${c.localCaseId} is not in any feature`);
    if (n > 1) issues.push(`approved case ${c.localCaseId} is in ${n} scenarios`);
  }
  if (labels.size) issues.push(`the feature text appears to contain ${[...labels].join(', ')}`);
  return issues.slice(0, 30);
}

// ---------------------------------------------------------------------------------------------------------------- rendering

export interface RenderedFile { path: string; kind: 'feature' | 'test-data'; content: string; sha256: string }
const sha = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');

const adoText = (ado: number | undefined): string => (ado === undefined ? 'not published' : String(ado));

/** One `.feature` file. Deterministic: the same inputs give byte-identical text. LF line endings, a final newline. */
export function renderFeatureFile(f: Feature, cases: readonly FeatureCaseFacts[], adoIds: ReadonlyMap<string, number>): string {
  const byId = new Map(cases.map((c) => [c.localCaseId, c]));
  const L: string[] = [];
  const tagOf = (id: string): string[] => [`@${id}`, ...(adoIds.has(id) ? [`@ADO-${adoIds.get(id)}`] : [])];
  L.push([...new Set(f.scenarios.flatMap((s) => tagOf(s.case_id)))].join(' '));
  L.push(`Feature: ${stepText(f.name)}`);
  if (f.description) L.push(`  ${stepText(f.description)}`);
  for (const s of f.scenarios) {
    const c = byId.get(s.case_id);
    L.push('', `  ${[...tagOf(s.case_id), ...(s.status === 'unresolved' ? ['@unresolved'] : [])].join(' ')}`);
    L.push(`  Scenario: ${stepText(s.title)}`);
    L.push(`    # test case: ${s.case_id}; ADO test case ID: ${adoText(adoIds.get(s.case_id))}`);
    if (s.status === 'unresolved') {
      L.push(`    # unresolved: ${oneLine(s.reason ?? '')}`);
      if (c && c.expectedResultIds.length) L.push(`    # not covered: ${c.expectedResultIds.join(', ')}`);
      continue;
    }
    s.given.forEach((t, i) => L.push(`    ${i === 0 ? 'Given' : 'And'} ${stepText(t)}`));
    s.when.forEach((t, i) => L.push(`    ${i === 0 ? 'When' : 'And'} ${stepText(t)}`));
    s.then.forEach((t, i) => {
      if (t.expected_result_ids.length) L.push(`    # expected-result: ${t.expected_result_ids.join(', ')}`);
      L.push(`    ${i === 0 ? 'Then' : 'And'} ${stepText(t.text)}`);
    });
  }
  return `${L.join('\n')}\n`;
}

/**
 * The per-feature test-data mapping: feature → scenario → case → ADO test case → expected results → data items.
 * A data item appears under a scenario only when its own `test_case_ids` name that case (never another case's data). A credential's value is
 * never included. All items are required; `unavailable` lists those without a supplied value, and `ready` is false when there is any.
 */
export function renderFeatureTestData(
  f: Feature,
  ctx: { storyId: number; runId: string; executionId: string; cases: readonly FeatureCaseFacts[]; adoIds: ReadonlyMap<string, number>; data: readonly DataRequired[] },
): string {
  const byId = new Map(ctx.cases.map((c) => [c.localCaseId, c]));
  const scenarios = f.scenarios.map((s) => {
    const items = ctx.data.filter((d) => d.test_case_ids.includes(s.case_id)).map((d) => ({
      name: d.name,
      kind: d.kind,
      status: d.status,
      value: d.kind === 'credential' || d.status !== 'supplied' ? null : d.value,
    }));
    const unavailable = items.filter((i) => i.status !== 'supplied').map((i) => i.name);
    return {
      scenario: s.title,
      testCaseId: s.case_id,
      adoTestCaseId: ctx.adoIds.get(s.case_id) ?? null,
      expectedResultIds: byId.get(s.case_id)?.expectedResultIds ?? [],
      scenarioStatus: s.status,
      ready: s.status === 'covered' && unavailable.length === 0,
      unavailable,
      data: items,
    };
  });
  return `${JSON.stringify({
    schemaVersion: FEATURE_VERSION,
    storyId: ctx.storyId,
    generationRunId: ctx.runId,
    executionId: ctx.executionId,
    feature: { file: `${f.file}.feature`, name: f.name },
    scenarios,
  }, null, 2)}\n`;
}

/** Every file of the package, in a fixed order: `features/<name>.feature` and `features/test-data/<name>.json`. */
export function buildFeatureFiles(
  features: FeatureSet,
  ctx: { storyId: number; runId: string; executionId: string; cases: readonly FeatureCaseFacts[]; adoIds: ReadonlyMap<string, number>; data: readonly DataRequired[] },
): RenderedFile[] {
  const out: RenderedFile[] = [];
  for (const f of features) {
    const feature = renderFeatureFile(f, ctx.cases, ctx.adoIds);
    const data = renderFeatureTestData(f, ctx);
    out.push({ path: `features/${f.file}.feature`, kind: 'feature', content: feature, sha256: sha(feature) });
    out.push({ path: `features/test-data/${f.file}.json`, kind: 'test-data', content: data, sha256: sha(data) });
  }
  return out;
}

/**
 * The feature files as a session receives them (the planner now, the generator later): the same rendered text as the downloads, plus the
 * per-feature test-data mapping. `valueFor` decides what stands in for a supplied identifier's value (a gateway token for the planner); a
 * session never gets the value itself. Undefined when the story has no features, so a prompt without them stays unchanged.
 */
export function featureFilesBlock(
  c: { features: FeatureSet | undefined; storyId: number; runId: string; executionId: string; cases: readonly FeatureCaseFacts[]; adoIds: ReadonlyMap<string, number>; data: readonly DataRequired[] },
  valueFor: (d: DataRequired) => string | null,
): Array<{ path: string; kind: 'feature' | 'test-data'; sha256: string; content: string }> | undefined {
  if (!c.features || c.features.length === 0) return undefined;
  const data = c.data.map((d) => (d.kind === 'identifier' && d.status === 'supplied' && d.value ? { ...d, value: valueFor(d) } : d));
  return buildFeatureFiles(c.features, { storyId: c.storyId, runId: c.runId, executionId: c.executionId, cases: c.cases, adoIds: c.adoIds, data }).map((f) => ({ path: f.path, kind: f.kind, sha256: f.sha256, content: f.content }));
}

/** The published ADO test case of each approved case in this run: exactly one published and verified registry entry, else none. */
export function verifiedAdoIds(
  entries: ReadonlyArray<{ generationRunId: string; localCaseId: string; adoTestCaseId: number | null; status: string; verification: string }>,
  runId: string,
  caseIds: readonly string[],
): Map<string, number> {
  const out = new Map<string, number>();
  const mine = entries.filter((e) => e.generationRunId === runId);
  for (const id of caseIds) {
    const e = mine.filter((x) => x.localCaseId === id && x.adoTestCaseId !== null);
    if (e.length === 1 && e[0].status === 'published' && e[0].verification === 'verified') out.set(id, e[0].adoTestCaseId as number);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------- ZIP

const CRC_TABLE = ((): Uint32Array => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) { let c = n; for (let k = 0; k < 8; k += 1) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
const crc32 = (b: Buffer): number => { let c = 0xffffffff; for (const x of b) c = CRC_TABLE[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };

const ZIP_PATH = /^features\/(test-data\/)?[a-z0-9][a-z0-9-]{0,60}\.(feature|json)$/;
const ZIP_LIMIT_BYTES = 8_000_000;

/**
 * A minimal ZIP (stored, no compression, fixed timestamp, UTF-8 names) of the rendered files. Deterministic. Only the package's own path
 * shape is accepted, so a name can never escape the archive or carry a directory traversal.
 */
export function packageFeatureFiles(files: readonly RenderedFile[]): Buffer {
  if (files.length === 0 || files.length > 200) throw new Error('A feature package holds between 1 and 200 files.');
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  const DOS_TIME = 0; const DOS_DATE = (1 << 5) | 1; // 1980-01-01 00:00
  const names = new Set<string>();
  for (const f of files) {
    if (!ZIP_PATH.test(f.path)) throw new Error('A feature package file has an invalid name.');
    if (names.has(f.path)) throw new Error('A feature package file name appears twice.');
    names.add(f.path);
    const name = Buffer.from(f.path, 'utf8');
    const data = Buffer.from(f.content, 'utf8');
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x800, 6); local.writeUInt16LE(0, 8);
    local.writeUInt16LE(DOS_TIME, 10); local.writeUInt16LE(DOS_DATE, 12); local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(name.length, 26); local.writeUInt16LE(0, 28);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6); cd.writeUInt16LE(0x800, 8); cd.writeUInt16LE(0, 10);
    cd.writeUInt16LE(DOS_TIME, 12); cd.writeUInt16LE(DOS_DATE, 14); cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(data.length, 20); cd.writeUInt32LE(data.length, 24); cd.writeUInt16LE(name.length, 28);
    cd.writeUInt32LE(offset, 42);
    parts.push(local, name, data);
    central.push(cd, name);
    offset += local.length + name.length + data.length;
    if (offset > ZIP_LIMIT_BYTES) throw new Error('The feature package is too large.');
  }
  const cdBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cdBuf.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cdBuf, end]);
}
