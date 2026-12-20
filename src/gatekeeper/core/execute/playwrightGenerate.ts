import path from 'node:path';
import type { GatekeeperConfig } from '../config';
import { resolveClaudeExecutable } from '../runtime/executable';
import { runClaude, type ClaudeRunOutcome, type ClaudeRunRequest } from '../runtime/claude';
import { applicationKnowledge, promptProjectContext } from '../../projects/context';
import { storyStaleReason, type ExecutionStoryService } from './executionStory';
import { executionKnowledge } from './projectKnowledge';
import { featureCaseFacts, featureFilesBlock } from './gherkin';
import { dataEnvName, FIXED_ENV_NAMES, urlEnvName, validateGeneration, type GenerationContext } from './generate';
import { PlaywrightExecutionStore, type GeneratedTestFile } from './playwrightExecutionStore';
import { TEST_FILE_NAME, type TestFileRecord } from './playwrightExecutionSchema';
import { DebugLog } from './debugLog';
import { expectedResultId, redactValues, type StoryIds } from './playwrightPlan';
import { playwrightGeneratePrompt, playwrightGenerateSystemPrompt } from './prompt';
import { GENERATION_OUTPUT_VERSION, PlaywrightGenerationOutput, playwrightGenerationJsonSchema } from './schema';
import { safeMessage, type PlanProgress, type PlaywrightPlanService } from './service';
import type { GeneratorAgentRunner } from './generatorAgent';
import { instructionValues } from './plannerAgent';
import { ExecuteError } from './store';

/**
 * ExecutionPlaywrightGenerateService (V2 Playwright workflow, Stage 3): turns the saved `plan.md` of one execution story into Playwright test files.
 *
 * Generation is tool-less: one Claude session with no tools receives the saved plan text, the approved cases, test data NAMES (never values) and the
 * `gk` contract, and returns files plus a structured test-to-case mapping. The output is untrusted. `validateExecutionGeneration` checks it against
 * the approved cases and the deterministic plan (case IDs, ADO IDs, expected-result IDs) on top of the run-level `validateGeneration`; only a fully
 * valid set is stored, through the store, atomically. Nothing is executed here.
 *
 * Reuse: a valid recorded set for the same plan hash is returned without a Claude session and without any write. Only this service starts a
 * generation operation, through the store, so a second one for the same execution story is refused.
 */

/** The reserved module the generated specs import their runtime helpers from. It is provided by the Stage 4 runner, never resolved from disk. */
export const GK_MODULE = 'gatekeeper-gk';
export const GK_FUNCTIONS = ['verify', 'selectText', 'inspectSelection', 'adjustSelection'] as const;

/** What the deterministic plan.md states about one approved case. */
export interface PlanCase { caseId: string; adoId: number | null; expectedIds: string[]; /** The reason the plan skipped this case (its test data is unavailable); absent for a planned case. */ skipped?: string }

const SCENARIO = /^## Scenario \d+: (TC-\d{3})\b/;
const ADO_LINE = /^- ADO test case ID: (\d+|not published)\s*$/;
const SKIP_STATUS = /^- Status: Skipped — required test data unavailable\s*$/;
const SKIP_REASON = /^- Skip reason: (.+?)\s*$/;
const EXPECTED_LINE = /^ {3}- Expected \[(TC-\d{3}\.S\d+)\]:/;

/** Reads the case IDs, ADO IDs and expected-result IDs back from the plan.md the backend rendered. Anything unexpected is an error, not a guess. */
export function parsePlanCases(planMarkdown: string): PlanCase[] {
  const out: PlanCase[] = [];
  let cur: PlanCase | null = null;
  let inSteps = false;
  for (const line of planMarkdown.replace(/\r\n?/g, '\n').split('\n')) {
    const sc = SCENARIO.exec(line);
    if (sc) { cur = { caseId: sc[1], adoId: null, expectedIds: [] }; out.push(cur); inSteps = false; continue; }
    if (line.startsWith('## ')) { cur = null; inSteps = false; continue; }
    if (!cur) continue;
    const ado = ADO_LINE.exec(line);
    if (ado) { cur.adoId = ado[1] === 'not published' ? null : Number(ado[1]); continue; }
    if (SKIP_STATUS.test(line)) { cur.skipped = cur.skipped ?? 'required test data unavailable'; continue; }
    const why = SKIP_REASON.exec(line);
    if (why && cur.skipped !== undefined) { cur.skipped = why[1]; continue; }
    if (line.startsWith('### ')) { inSteps = line === '### Steps and expected results (original)'; continue; }
    if (inSteps) { const e = EXPECTED_LINE.exec(line); if (e) cur.expectedIds.push(e[1]); }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// A small, fail-closed reader for call arguments: it understands strings, template literals, comments and brackets, and nothing else.

/** Index of the bracket matching the one at `open`, or -1. Skips strings, template literals and comments; a regex literal that confuses it yields -1. */
export function matchClose(src: string, open: number): number {
  const pairs: Record<string, string> = { '(': ')', '[': ']', '{': '}' };
  const stack: string[] = [];
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    if (c === '/' && src[i + 1] === '/') { const n = src.indexOf('\n', i); if (n < 0) return -1; i = n; continue; }
    if (c === '/' && src[i + 1] === '*') { const n = src.indexOf('*/', i + 2); if (n < 0) return -1; i = n + 1; continue; }
    if (c === '"' || c === '\'' || c === '`') {
      let j = i + 1;
      while (j < src.length && src[j] !== c) { if (src[j] === '\\') j++; else if (c !== '`' && src[j] === '\n') return -1; j++; }
      if (j >= src.length) return -1;
      i = j; continue;
    }
    if (c in pairs) { stack.push(pairs[c]); continue; }
    if (c === ')' || c === ']' || c === '}') { if (stack.pop() !== c) return -1; if (stack.length === 0) return i; }
  }
  return -1;
}

/** Splits the text between a call's parentheses into its top-level arguments (trimmed). Null when it cannot be read. */
export function splitArgs(inner: string): string[] | null {
  const args: string[] = [];
  let start = 0;
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i];
    if (c === '/' && inner[i + 1] === '/') { const n = inner.indexOf('\n', i); if (n < 0) return null; i = n; continue; }
    if (c === '/' && inner[i + 1] === '*') { const n = inner.indexOf('*/', i + 2); if (n < 0) return null; i = n + 1; continue; }
    if (c === '"' || c === '\'' || c === '`') {
      let j = i + 1;
      while (j < inner.length && inner[j] !== c) { if (inner[j] === '\\') j++; j++; }
      if (j >= inner.length) return null;
      i = j; continue;
    }
    if (c === '(' || c === '[' || c === '{') { const rel = matchClose(inner, i); if (rel < 0) return null; i = rel; continue; }
    if (c === ',') { args.push(inner.slice(start, i).trim()); start = i + 1; }
  }
  const last = inner.slice(start).trim();
  if (last) args.push(last);
  return args;
}

/** The source with comments removed and the contents of string and template literals blanked, so words inside them never count. */
export function stripNoise(src: string): string {
  let out = '';
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === '/' && src[i + 1] === '/') { const n = src.indexOf('\n', i); if (n < 0) break; i = n - 1; continue; }
    if (c === '/' && src[i + 1] === '*') { const n = src.indexOf('*/', i + 2); if (n < 0) break; i = n + 1; out += ' '; continue; }
    if (c === '"' || c === '\'' || c === '`') {
      let j = i + 1;
      while (j < src.length && src[j] !== c) { if (src[j] === '\\') j++; j++; }
      out += c + c; i = j; continue;
    }
    out += c;
  }
  return out;
}

const PLAIN_STRING = /^(['"])((?:\\.|(?!\1)[^\\\n])*)\1$/;
const literalOf = (arg: string | undefined): string | null => {
  if (arg === undefined) return null;
  const m = PLAIN_STRING.exec(arg);
  return m ? m[2].replace(/\\(.)/g, '$1') : null;
};

export interface VerifyCall { caseId: string; expectedId: string; at: number }
export interface TestSpan { title: string; start: number; end: number }

/** A file name as shown in a refusal. A long name is shortened with an ellipsis, because the message cleaner would hide a 32-character token entirely. */
const shownName = (p: string): string => (p.length > 30 ? `${p.slice(0, 12)}…${p.slice(-14)}` : p);

const CALL = (name: string): RegExp => new RegExp(`(?<![\\w$.])${name}\\s*\\(`, 'g');
const FORBIDDEN: Array<[RegExp, string]> = [
  [/\.(?:evaluate|evaluateHandle|evaluateAll|\$eval|\$\$eval)\s*\(/, 'evaluate and $eval (page scripting)'],
  [/(?<!\bgk)\.selectText\s*\(/, 'locator.selectText (use gk.selectText)'],
  [/\bgetSelection\b|\bsetSelectionRange\b/, 'direct selection APIs'],
  [/\.dispatchEvent\s*\(/, 'dispatchEvent'],
  [/\baddInitScript\b|\bexposeFunction\b|\bexposeBinding\b/, 'page scripting hooks'],
];

/**
 * A double-click is allowed as an ordinary interaction (for example opening an entry): plain `.dblclick()` on a locator, with no options except
 * `timeout` (no position, delay, force or trial). What the locator is built from is not restricted (owner decision 2026-12-14). Text is still meant to be
 * selected only with gk.selectText, which checks the selection; `page.dblclick(selector)` is refused because it takes a selector argument.
 */
/** The refusals for every `.dblclick(` of one file (labels only). */
export function dblclickIssues(src: string): string[] {
  const out: string[] = [];
  for (const m of src.matchAll(/\.\s*dblclick\s*\(/g)) {
    const idx = m.index ?? 0;
    const open = idx + m[0].length - 1;
    const close = matchClose(src, open);
    const args = close < 0 ? null : splitArgs(src.slice(open + 1, close));
    const plain = args !== null && (args.length === 0 || (args.length === 1 && /^\{\s*timeout\s*:\s*\d+\s*,?\s*\}$/.test(args[0])));
    if (!plain) { out.push('dblclick may take no option except timeout'); continue; }
  }
  return [...new Set(out)];
}

/** Reads the test spans (call start to end) of one file. Null when a call cannot be read, which fails closed. */
function testSpans(src: string): TestSpan[] | null {
  const spans: TestSpan[] = [];
  for (const m of src.matchAll(CALL('test'))) {
    const open = (m.index ?? 0) + m[0].length - 1;
    const close = matchClose(src, open);
    if (close < 0) return null;
    const args = splitArgs(src.slice(open + 1, close));
    const title = literalOf(args?.[0]);
    if (title === null) continue; // not a test(...) with a literal title; reported by the run-level title rule
    spans.push({ title, start: open, end: close });
  }
  return spans;
}

export interface ExecutionValidationContext extends GenerationContext {
  /** What plan.md states, per approved case. */
  planCases: PlanCase[];
  /** Supplied test data values, used only to check that no value appears in a generated file. Never stored or logged. */
  values: ReadonlyArray<{ name: string; value: string }>;
}

export interface ExecutionValidated {
  files: GeneratedTestFile[];
  tests: Array<{ file: string; name: string; caseIds: string[] }>;
  unmappedCases: Array<{ localCaseId: string; title: string; reason: 'no-generated-test'; detail: string | null }>;
  notes: string[];
  /** The generator's stated reason per case it left without a test (only for unmapped approved cases). */
  omissions: Array<{ caseId: string; reason: string }>;
}

export const testTitle = (caseId: string, adoId: number | null, name: string): string => `${caseId} | ADO ${adoId === null ? 'not published' : adoId} | ${name}`;
const TITLE_PREFIX = /^(TC-\d{3}) \| ADO (\d+|not published) \| \S/;

/**
 * Validates the generator output for one execution story: the run-level rules of `validateGeneration` plus the `gk` contract, the title format and
 * the expected-result coverage. Pure. Returns identifiers and labels only, never file content.
 */
export function validateExecutionGeneration(output: PlaywrightGenerationOutput, ctx: ExecutionValidationContext): { issues: string[]; value: ExecutionValidated | null } {
  const issues: string[] = [];
  const base = validateGeneration(output, { ...ctx, allowedImports: [], allowedModules: [GK_MODULE] });
  if (!base.value) return { issues: base.issues, value: null };
  const planOf = new Map(ctx.planCases.map((p) => [p.caseId, p]));
  const approved = new Set(ctx.cases.map((c) => c.localCaseId));
  const envFixed = new Set(FIXED_ENV_NAMES);
  const seen = new Map<string, Set<string>>(); // case -> expected-result IDs covered by a verify
  const declaredBy = new Map<string, string[]>();
  for (const t of base.value.tests) declaredBy.set(`${t.file}\u0000${t.name}`, t.caseIds);

  for (const t of base.value.tests) {
    if (!t.declared || t.caseIds.length !== 1) issues.push(`${t.file}: test "${safeMessage(t.name, 60)}" must be declared and cover exactly one approved case`);
  }
  for (const f of base.value.files) {
    const where = (m: string): string => `${shownName(f.path)}: ${m}`;
    if (!TEST_FILE_NAME.test(f.path)) issues.push(where('the file name must be flat (no folders), lowercase and end in .spec.ts'));
    for (const v of ctx.values) if (v.value.length >= 4 && f.content.includes(v.value)) issues.push(where(`contains the supplied value of test data "${safeMessage(v.name, 60)}"`));
    for (const m of f.content.matchAll(/\bprocess\.env\.([A-Za-z_]\w*)/g)) if (envFixed.has(m[1])) issues.push(where(`environment variable ${m[1]} is not available to these tests`));
    for (const [re, label] of FORBIDDEN) if (re.test(f.content)) issues.push(where(`${label} is not allowed`));
    for (const label of dblclickIssues(f.content)) issues.push(where(label));

    // the gk module: exactly `import { gk } from 'gatekeeper-gk'`, and only its functions
    const imports = [...f.content.matchAll(/\bimport\s+([^'"`;]*?)\s+from\s+(['"])([^'"\n]+)\2/g)].filter((m) => m[3] === GK_MODULE);
    if (imports.length > 1 || imports.some((m) => !/^\{\s*gk\s*\}$/.test(m[1].trim()))) issues.push(where(`import from '${GK_MODULE}' must be exactly: import { gk } from '${GK_MODULE}'`));
    const used = [...f.content.matchAll(/(?<![\w$.])gk\s*\.\s*(\w+)/g)].map((m) => m[1]);
    for (const n of used) if (!(GK_FUNCTIONS as readonly string[]).includes(n)) issues.push(where(`gk.${safeMessage(n, 30)} does not exist; the contract has ${GK_FUNCTIONS.join(', ')}`));
    if (used.length > 0 && imports.length === 0) issues.push(where(`gk is used but not imported from '${GK_MODULE}'`));
    if (/(?<![\w$.])gk\s*(?![\w$\s.])/.test(f.content.replace(/\bimport\s+\{\s*gk\s*\}\s*from\s*['"][^'"]+['"]/g, ''))) issues.push(where('gk may only be used by calling its functions (gk.verify, gk.selectText, gk.inspectSelection, gk.adjustSelection)'));

    const spans = testSpans(f.content);
    if (!spans) { issues.push(where('a test or gk call could not be analysed; simplify its structure')); continue; }

    // gk.selectText: the text argument must be a plain literal
    for (const m of f.content.matchAll(CALL('gk\\s*\\.\\s*selectText'))) {
      const open = (m.index ?? 0) + m[0].length - 1;
      const close = matchClose(f.content, open);
      const args = close < 0 ? null : splitArgs(f.content.slice(open + 1, close));
      if (!args || args.length < 3 || literalOf(args[2]) === null) issues.push(where('gk.selectText needs the exact text as a plain string literal (page, locator, "text")'));
      else if (literalOf(args[2])!.length === 0) issues.push(where('gk.selectText needs a non-empty text'));
    }

    // gk.inspectSelection(page, highlight) and gk.adjustSelection(page, container, highlight, { edge, by, unit }): the option object is plain literals
    for (const m of f.content.matchAll(CALL('gk\\s*\\.\\s*inspectSelection'))) {
      const open = (m.index ?? 0) + m[0].length - 1;
      const close = matchClose(f.content, open);
      const args = close < 0 ? null : splitArgs(f.content.slice(open + 1, close));
      if (!args || args.length !== 2) issues.push(where('gk.inspectSelection needs exactly (page, highlightLocator)'));
    }
    for (const m of f.content.matchAll(CALL('gk\\s*\\.\\s*adjustSelection'))) {
      const open = (m.index ?? 0) + m[0].length - 1;
      const close = matchClose(f.content, open);
      const args = close < 0 ? null : splitArgs(f.content.slice(open + 1, close));
      if (!args || args.length !== 4) { issues.push(where('gk.adjustSelection needs exactly (page, container, highlightLocator, { edge, by, unit })')); continue; }
      const opt = /^\{\s*edge\s*:\s*(['"])(start|end)\1\s*,\s*by\s*:\s*(-?\d+)\s*,\s*unit\s*:\s*(['"])(characters|words)\4\s*,?\s*\}$/.exec(args[3].trim());
      if (!opt) { issues.push(where('gk.adjustSelection options must be exactly the literals { edge: "start" | "end", by: <whole number>, unit: "characters" | "words" }, in that order')); continue; }
      const by = Number(opt[3]);
      if (by === 0 || Math.abs(by) > (opt[5] === 'words' ? 200 : 2000)) issues.push(where('gk.adjustSelection needs a non-zero amount of at most 2000 characters or 200 words'));
    }

    // gk.verify: literal case and expected-result IDs that exist, inside a test of that case, with a real assertion
    const verifiesIn = new Map<string, VerifyCall[]>();
    for (const m of f.content.matchAll(CALL('gk\\s*\\.\\s*verify'))) {
      const at = m.index ?? 0;
      const open = at + m[0].length - 1;
      const close = matchClose(f.content, open);
      const args = close < 0 ? null : splitArgs(f.content.slice(open + 1, close));
      if (!args || args.length !== 4) { issues.push(where('gk.verify needs exactly (page, caseId, expectedResultId, assertion)')); continue; }
      const caseId = literalOf(args[1]);
      const expectedId = literalOf(args[2]);
      if (caseId === null || expectedId === null) { issues.push(where('gk.verify needs the case ID and the expected-result ID as plain string literals')); continue; }
      if (!approved.has(caseId)) { issues.push(where(`gk.verify names ${safeMessage(caseId, 20)}, which is not an approved case`)); continue; }
      if (!planOf.get(caseId)?.expectedIds.includes(expectedId)) { issues.push(where(`gk.verify names ${safeMessage(expectedId, 24)}, which is not an expected result of ${caseId} in the plan`)); continue; }
      const cb = args[3];
      if (!/^(?:async\s*)?(?:\([^)]*\)|\w+)\s*=>|^(?:async\s+)?function\b/.test(cb) || !/(?<![\w$.])expect\s*(?:\.\w+)?\s*\(/.test(stripNoise(cb))) { issues.push(where(`the assertion of gk.verify for ${expectedId} must be a function that calls expect(...)`)); continue; }
      const owner = spans.filter((s) => s.start < at && at < s.end).sort((a, b) => a.start - b.start).pop();
      if (!owner) { issues.push(where(`gk.verify for ${expectedId} is not inside a test`)); continue; }
      const key = owner.title;
      verifiesIn.set(key, [...(verifiesIn.get(key) ?? []), { caseId, expectedId, at }]);
    }

    // per test: title format, the declared case equals the title's case, every verify belongs to that case, and there is at least one verify
    for (const sp of spans) {
      const t = base.value.tests.find((x) => x.file === f.path && x.name === sp.title);
      if (!t) continue; // reported by the run-level mapping checks
      const p = TITLE_PREFIX.exec(sp.title);
      if (!p) { issues.push(where(`test "${safeMessage(sp.title, 60)}" must be titled "TC-001 | ADO <id or not published> | <name>"`)); continue; }
      const plan = planOf.get(p[1]);
      if (!plan) { issues.push(where(`test "${safeMessage(sp.title, 60)}" names ${p[1]}, which is not in the plan`)); continue; }
      const adoText = plan.adoId === null ? 'not published' : String(plan.adoId);
      if (p[2] !== adoText) issues.push(where(`test "${safeMessage(sp.title, 60)}" states ADO ${p[2]} but the plan states ${adoText} for ${p[1]}`));
      const declared = declaredBy.get(`${f.path}\u0000${sp.title}`) ?? [];
      if (declared.length !== 1 || declared[0] !== p[1]) issues.push(where(`test "${safeMessage(sp.title, 60)}" declares ${declared.join(', ') || 'no case'} but its title names ${p[1]}`));
      const vs = verifiesIn.get(sp.title) ?? [];
      if (vs.length === 0) issues.push(where(`test "${safeMessage(sp.title, 60)}" has no gk.verify, so it would produce no verified result`));
      for (const v of vs) {
        if (v.caseId !== p[1]) issues.push(where(`test "${safeMessage(sp.title, 60)}" verifies an expected result of ${v.caseId}, not of ${p[1]}`));
        else seen.set(p[1], (seen.get(p[1]) ?? new Set()).add(v.expectedId));
      }
    }
  }

  // a case that has tests must cover all of its expected results
  for (const [caseId, covered] of seen) {
    const missing = (planOf.get(caseId)?.expectedIds ?? []).filter((id) => !covered.has(id));
    if (missing.length) issues.push(`${caseId}: no gk.verify for ${missing.slice(0, 6).join(', ')}${missing.length > 6 ? ', ...' : ''}; a case with tests must verify every expected result (or declare the case not automatable and write no test for it)`);
  }
  const mapped = new Set(base.value.tests.flatMap((t) => t.caseIds));
  const omissions: Array<{ caseId: string; reason: string }> = [];
  for (const o of output.omissions ?? []) {
    if (!approved.has(o.caseId)) { issues.push(`omissions: ${safeMessage(o.caseId, 20)} is not an approved case`); continue; }
    if (mapped.has(o.caseId)) { issues.push(`omissions: ${o.caseId} has a generated test, so it cannot also be left out`); continue; }
    if (omissions.some((x) => x.caseId === o.caseId)) { issues.push(`omissions: ${o.caseId} is listed twice`); continue; }
    if (ctx.values.some((v) => v.value.length >= 4 && o.reason.includes(v.value))) { issues.push(`omissions: the reason for ${o.caseId} contains a supplied value`); continue; }
    omissions.push({ caseId: o.caseId, reason: o.reason });
  }
  if (issues.length) return { issues: issues.slice(0, 25), value: null };

  const tests = base.value.tests.map((t) => ({ file: t.file, name: t.name, caseIds: t.caseIds }));
  // The run executes the stored files in order, and each file's tests in source order. That sequence must be the plan's order, so the stored files are put
  // in plan order (by the first case of each file) and a sequence that still goes backwards is refused.
  const rank = new Map(ctx.planCases.map((p, i) => [p.caseId, i]));
  const firstRank = (file: string): number => { const r = tests.filter((t) => t.file === file).flatMap((t) => t.caseIds).map((id) => rank.get(id)).filter((n): n is number => n !== undefined); return r.length ? Math.min(...r) : Number.POSITIVE_INFINITY; };
  const ordered = base.value.files.map((f, i) => ({ f, i, r: firstRank(f.path) })).sort((a, b) => (a.r === b.r ? a.i - b.i : a.r - b.r)).map((x) => x.f);
  const sequence = ordered.flatMap((f) => tests.filter((t) => t.file === f.path)).flatMap((t) => t.caseIds);
  const backwards: string[] = [];
  for (let i = 1; i < sequence.length; i++) {
    const before = rank.get(sequence[i - 1]); const now = rank.get(sequence[i]);
    if (before !== undefined && now !== undefined && now < before) backwards.push(`${sequence[i]} comes before ${sequence[i - 1]} in the plan, but its test is written after it`);
  }
  if (backwards.length) return { issues: [`the tests are not in the order of the plan: ${[...new Set(backwards)].slice(0, 4).join('; ')}`], value: null };
  const files: GeneratedTestFile[] = ordered.map((f) => ({ name: f.path, content: f.content, caseIds: [...new Set(tests.filter((t) => t.file === f.path).flatMap((t) => t.caseIds))] }));
  const mappedIds = new Set(tests.flatMap((t) => t.caseIds));
  const why = new Map(omissions.map((o) => [o.caseId, o.reason]));
  return {
    issues: [],
    value: { files, tests, unmappedCases: ctx.cases.filter((c) => !mappedIds.has(c.localCaseId)).map((c) => ({ localCaseId: c.localCaseId, title: c.title, reason: 'no-generated-test' as const, detail: why.get(c.localCaseId) ?? null })), notes: base.value.notes, omissions },
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------

export interface ExecutionGenerateDeps {
  now?: () => Date;
  run?: (r: ClaudeRunRequest) => Promise<ClaudeRunOutcome>;
  executable?: string;
  /**
   * The standalone Generator agent (Playwright Test MCP, guarded by hooks, outside the ExecutionGateway). Used only when BOTH are given (the Workspace passes them
   * when GATEKEEPER_GENERATOR_AGENT is on). There is no fallback to the tool-less session: if the agent fails, Generate fails.
   */
  generatorAgent?: Pick<GeneratorAgentRunner, 'run'>;
  /** Signs the dedicated profile in (trusted checkpoint) and holds its lock while the agent runs. */
  signedIn?: Pick<PlaywrightPlanService, 'withSignedInProfile'>;
}

export interface ExecutionGenerateResult {
  status: 'succeeded' | 'reused' | 'failed' | 'cancelled';
  failure: { kind: string; message: string } | null;
  issues: string[];
  files: TestFileRecord[] | null;
  /** Approved cases without a generated test, with the reason. Never silently omitted. */
  unmappedCases: Array<{ localCaseId: string; title: string; reason: 'no-generated-test'; detail: string | null }>;
  notes: string[];
}

class Failure extends Error {
  constructor(readonly kind: string, message: string, readonly issues: string[] = []) { super(message); }
}
class Cancelled extends Error {}

export class ExecutionPlaywrightGenerateService {
  readonly store: PlaywrightExecutionStore;
  private readonly now: () => Date;

  constructor(
    private readonly config: GatekeeperConfig,
    private readonly stories: Pick<ExecutionStoryService, 'read' | 'approvedCases' | 'environment'> & Partial<Pick<ExecutionStoryService, 'referenceData'>>,
    private readonly deps: ExecutionGenerateDeps = {},
  ) {
    this.now = deps.now ?? (() => new Date());
    this.store = new PlaywrightExecutionStore(config, { now: this.now });
  }

  /** Approved cases of the run that have no recorded test file, from the state and the approved cases. Reads only. */
  unmappedCases(ids: StoryIds): Array<{ localCaseId: string; title: string; reason: 'no-generated-test'; detail: string | null }> {
    const tests = this.store.readState(ids)?.tests ?? null;
    const mapped = new Set((tests?.files ?? []).flatMap((f) => f.caseIds ?? []));
    const why = new Map((tests?.omitted ?? []).map((o) => [o.caseId, o.reason]));
    return this.stories.approvedCases(ids.storyId, ids.runId).filter((c) => !mapped.has(c.localCaseId)).map((c) => ({ localCaseId: c.localCaseId, title: c.case.title, reason: 'no-generated-test' as const, detail: why.get(c.localCaseId) ?? null }));
  }

  /** The Generate job body. Refuses (throws) only before anything starts; an operational failure is recorded in the state and returned. */
  async generate(input: StoryIds & { actor: string; progress: PlanProgress }): Promise<ExecutionGenerateResult> {
    const { progress } = input;
    const ids: StoryIds = { storyId: input.storyId, runId: input.runId, executionId: input.executionId };
    let values: Array<{ name: string; value: string }> = [];
    const dbg = new DebugLog(this.store.dir(ids), 'generator', (t) => redactValues(t, values));
    const say = (m: string, level: 'info' | 'warn' | 'error' = 'info'): void => { dbg.write('log', m, level); progress.log(redactValues(`[Generator] ${m}`, values), level); };
    const fail = (kind: string, message: string, issues: string[] = []): ExecutionGenerateResult => ({ status: 'failed', failure: { kind, message }, issues, files: null, unmappedCases: [], notes: [] });

    const view = this.store.read(ids);
    if (view.busy || view.interrupted) throw new ExecuteError('invalid-state', 'Another operation is running or was interrupted for this execution story.');
    if (!view.canExecute) throw new ExecuteError('invalid-state', view.stale ? 'The execution story changed after the plan was saved; save a new plan.' : view.problems[0] ?? 'There is no valid saved plan to generate tests from.');

    // Reuse comes first: begin() clears the recorded tests, so it must not run when a valid set exists for the same plan.
    const reusable = this.store.reusableTests(ids);
    if (reusable) {
      say('Reusing the generated tests of the unchanged plan; no new generation was needed');
      return { status: 'reused', failure: null, issues: [], files: reusable, unmappedCases: this.unmappedCases(ids), notes: [] };
    }

    let token: string | null = null;
    let lastStage = 'Preparing inputs';
    const stage = (n: string): void => progress.stage(n);
    const abortCheck = (): void => { if (progress.signal?.aborted) throw new Cancelled(); };
    try {
      stage('Playwright generation: preparing inputs');
      const began = await this.store.begin(ids, 'generate', view.revision);
      token = began.token;
      abortCheck();

      lastStage = 'Reading the saved plan';
      say('Reading the saved plan');
      const planText = this.store.readPlan(ids);
      const planSha = this.store.readState(ids)?.plan?.sha256 ?? '';
      const story = this.stories.read(ids.storyId, ids.runId, ids.executionId);
      if (story.status !== 'complete') throw new Failure('story', 'The execution story is not saved.');
      const staleStory = storyStaleReason(story);
      if (staleStory) throw new Failure('stale', staleStory);
      values = story.test_data_required.filter((d) => d.status === 'supplied' && d.value).map((d) => ({ name: d.name, value: d.value as string }));
      const environment = story.execution_story.environment;
      if (environment !== this.stories.environment()) throw new Failure('environment', 'The execution story names an environment that cannot be used.');
      const allCases = this.stories.approvedCases(ids.storyId, ids.runId);
      const allPlanCases = parsePlanCases(planText);
      const planned = allPlanCases.map((p) => p.caseId);
      if (allCases.length === 0 || allCases.length !== planned.length || allCases.some((c) => !planned.includes(c.localCaseId))) throw new Failure('plan-mismatch', 'The approved cases no longer match the saved plan; save a new plan.');
      // Cases the plan skipped (their test data is unavailable) get no test; they are recorded as omitted with the plan's reason.
      const skippedByPlan = allPlanCases.filter((p) => p.skipped !== undefined).map((p) => ({ caseId: p.caseId, reason: p.skipped as string }));
      // The generator works in the order of the saved plan, which is the order of the execution story: the run executes the tests in that order.
      const cases = allPlanCases.filter((p) => p.skipped === undefined).map((p) => allCases.find((c) => c.localCaseId === p.caseId)!);
      const caseIds = cases.map((c) => c.localCaseId);
      const planCases = allPlanCases.filter((p) => p.skipped === undefined);
      if (cases.length === 0) throw new Failure('no-executable-cases', 'No executable cases are available: the saved plan skips every approved case.');
      for (const c of cases) {
        const expected = c.case.steps.flatMap((s, i) => (s.expectedResult.trim() ? [expectedResultId(c.localCaseId, i + 1)] : []));
        const p = planCases.find((x) => x.caseId === c.localCaseId);
        if (!p || expected.length !== p.expectedIds.length || expected.some((id, i) => id !== p.expectedIds[i])) throw new Failure('plan-mismatch', `The expected results of ${c.localCaseId} no longer match the saved plan; save a new plan.`);
      }
      abortCheck();

      const project = this.config.project;
      const testData = story.test_data_required.map((d) => ({ name: d.name, descriptions: [d.description], kind: d.kind, valueSupplied: d.status === 'supplied', environmentVariable: dataEnvName(d.name), neededByCases: d.test_case_ids.filter((id) => caseIds.includes(id)) }));
      // The same rendered feature files the planner received. The ADO IDs are the plan's own, so the text is identical; a supplied identifier appears
      // only as the environment variable the test reads.
      const featureFiles = featureFilesBlock({ features: story.features, ...ids, cases: featureCaseFacts(allCases), adoIds: new Map(allPlanCases.filter((p) => p.adoId !== null).map((p) => [p.caseId, p.adoId as number])), data: story.test_data_required }, (d) => `process.env.${dataEnvName(d.name)}`);
      if (featureFiles) say(`${featureFiles.filter((f) => f.kind === 'feature').length} Gherkin feature file(s) given to the generator`);
      const urlVars = project.applications.map((a) => ({ application: a.id, environmentVariable: urlEnvName(a.id) }));
      const extraEnvNames = [...testData.map((d) => d.environmentVariable), ...urlVars.map((u) => u.environmentVariable)];
      const approvedCases = cases.map((c) => {
        const k = c.case;
        return { localCaseId: c.localCaseId, adoTestCaseId: planCases.find((p) => p.caseId === c.localCaseId)?.adoId ?? null, title: k.title, objective: k.objective, preconditions: k.preconditions, steps: k.steps, expectedResultIds: planCases.find((p) => p.caseId === c.localCaseId)?.expectedIds ?? [], executionFeasibility: k.executionFeasibility, feasibilityNotes: k.feasibilityNotes, blockers: k.blockers };
      });
      const conventions = {
        files: 'Return only flat .spec.ts files: a lowercase name with no folder, for example <application>-highlight.spec.ts with the application ID of the case. Nothing is written outside the tests folder.',
        imports: `Exactly two imports: { test, expect } from '@playwright/test' and { gk } from '${GK_MODULE}'. No Page Objects, no helpers, no other module.`,
        gk: {
          module: GK_MODULE,
          verify: 'await gk.verify(page, "TC-001", "TC-001.S2", async () => { await expect(...)... }) executes the real assertion and records it for that expected result. Both IDs are plain string literals taken from expectedResultIds; the callback must call expect(...). Write each gk.verify as its own statement in the test body: never compute an ID (no variable, template literal, array or object field, or condition) and never put gk.verify in a loop, .forEach, .map, helper function or if. When the same steps repeat for several records, repeat the code for each record. The backend reads the code without running it and refuses any other form.',
          selectText: 'await gk.selectText(page, locator, "exact text") selects text with a real pointer drag and checks that exactly that text is selected. The text is a plain string literal. Prefer it for selecting text, because it checks the selection. Never use locator.selectText, selection scripting or evaluate to select text. Other mouse and keyboard actions (clicks, drags, key presses such as Enter) are ordinary Playwright and allowed.',
          adjustSelection: 'To change an EXISTING highlight, use real-mouse helpers: const text = await gk.inspectSelection(page, highlightLocator) returns the exact text of the highlight element. await gk.adjustSelection(page, containerLocator, highlightLocator, { edge: "end", by: 5, unit: "words" }) moves one boundary (by > 0 extends, by < 0 shortens; edge "start" or "end"; unit "characters" or "words", plain literals only) with a mouse drag and fails unless exactly the resulting text is selected. gk.selectText replaces the selection with a literal span. Click Save only after one of these succeeded; if it throws, nothing is saved. Never set a selection any other way.',
          doubleClick: 'A plain double click is allowed on any locator, for example to open an entry: await page.getByRole("button", { name: "..." }).dblclick(). No option except timeout (no position, delay or force). It is not a way to select text; use gk.selectText for that.',
          overlays: 'Never assume that a modal, panel or overlay exposes role=dialog. Locate it from what the plan observed: its visible text (for example the title, a hint such as "Press ESC to close", a heading) or its Close button, and scope further locators to something observed inside it. Do not weaken an assertion to make a locator work.',
          omissions: 'For EVERY approved case you write no test for, add one entry to "omissions": { caseId, reason } with a short, specific, truthful reason (for example the plan says a step needs text selection, a save that changes data, or a control that was not observed). Never invent a reason. Use an empty list when every case has a test.',
          expectedResultCoverage: 'A case you write tests for must have a gk.verify for EVERY id in its expectedResultIds. If you cannot cover all of them, write no test for that case and explain in notes.',
        },
        titles: 'Each test title is a plain string literal "TC-001 | ADO <adoTestCaseId or not published> | <name>" using the local case ID and ADO ID of exactly one approved case, unique within its file. One test covers exactly one case. No only, skip, fixme or fail.',
        environmentVariables: { testData: testData.map((d) => d.environmentVariable), applicationAddresses: urlVars, rule: 'Read only by name (process.env.NAME), inside the test. No other variable, no URL literal, no credential, no data value. The session is already signed in.' },
        tests: 'List every test in "tests" with its file, exact title, its one caseId and the data names it reads.',
        limits: { files: 30, charactersPerFile: 60_000, tests: 300 },
      };
      const context = { storyId: ids.storyId, generationRunId: ids.runId, executionId: ids.executionId, environment, plan: { revision: 1, sha256: planSha }, project: { id: project.id }, applications: promptProjectContext(project, 'planning').applications, applicationKnowledge: applicationKnowledge(project), storage: 'The files are stored with the execution story and are not executed or copied into the repository in this step.' };
      const skillPath = path.resolve(path.dirname(this.config.execution.planSkillPath), '..', 'gatekeeper-playwright-generate', 'SKILL.md');

      lastStage = 'Generating tests';
      stage('Playwright generation: generating tests');
      let structured: unknown;
      const g = this.config.generation;
      const validationContext = {
        storyId: ids.storyId, runId: ids.runId, planRevision: 1, planSha256: planSha,
        cases: cases.map((c) => ({ localCaseId: c.localCaseId, title: c.case.title })), dataNames: story.test_data_required.map((d) => d.name), extraEnvNames,
        generationDir: this.config.repoRoot, allowedImports: [], planCases, values,
      };
      const agentOutput = (out: { files: unknown; tests: unknown; omissions: unknown }) => ({
        schemaVersion: GENERATION_OUTPUT_VERSION, storyId: ids.storyId, generationRunId: ids.runId, planRevision: 1, planSha256: planSha,
        files: out.files, tests: out.tests, notes: ['Written by the Generator agent; it did not run the tests.'], omissions: out.omissions,
      });
      /** The problems the final validation below would report for this output (none: it would be stored). */
      const problemsOf = (output: unknown): string[] => {
        const p = PlaywrightGenerationOutput.safeParse(output);
        if (!p.success) return p.error.issues.slice(0, 20).map((i) => safeMessage(`${i.path.join('.')}: ${i.message}`, 300));
        const v = validateExecutionGeneration(p.data, validationContext);
        return v.value ? [] : v.issues;
      };
      if (this.deps.generatorAgent && this.deps.signedIn) {
        say(`Generating tests for ${cases.length} approved case(s) with the Generator agent (Playwright Test MCP, guarded by hooks)`);
        const mcTrace = new DebugLog(this.store.dir(ids), 'generator_mc_debug', (t) => redactValues(t, values));
        const instructionText = this.store.readState(ids)?.instructions?.text ?? '';
        const textInputs: Record<string, string> = { 'plan.md': planText };
        for (const f of featureFiles ?? []) textInputs[`features/${path.basename(f.path)}`] = f.content;
        const attemptKey = token ?? 'generate';
        const agentProgress: PlanProgress = { ...(progress.signal ? { signal: progress.signal } : {}), stage, log: (m, l) => say(m, l) };
        const agent = await this.deps.signedIn.withSignedInProfile({
          environment, cases, attemptKey, progress: agentProgress,
          hooks: { step: (n) => { abortCheck(); stage(`Playwright generation: ${n === 2 ? 'starting the browser' : n === 3 ? 'checking sign-in' : 'writing tests with the Generator agent'}`); } },
        }, ({ bcfg, startUrl, cdpEndpoint }) => this.deps.generatorAgent!.run({
          bcfg, startUrl, ...(cdpEndpoint ? { cdpEndpoint } : {}), attemptDir: path.join(this.config.artifactRoot, '..', '.generator-agent', attemptKey), storyId: ids.storyId, runId: ids.runId, executionId: ids.executionId,
          caseIds, approvedCases, testData,
          inputs: { 'story.json': context, 'conventions.json': conventions, ...(instructionText ? { 'instructions.json': { text: instructionText } } : {}) },
          textInputs, suppliedData: values, suppliedValues: [...values.map((v) => v.value), ...(instructionText ? instructionValues(instructionText) : [])], ...(progress.signal ? { signal: progress.signal } : {}),
          onProgress: (e) => { if (e.kind !== 'tool') say(`Generator agent: ${e.detail}`); },
          trace: (e) => { if (e.kind === 'tool-call') mcTrace.write('tool-call', { seq: e.seq, name: e.name, input: e.input, result: e.resultText, isError: e.isError }, e.isError ? 'warn' : 'info'); else mcTrace.write('guard', { at: e.at, tool: e.tool, decision: e.decision, reason: e.reason }, e.decision === 'allow' ? 'info' : 'warn'); },
          // One repair turn in the same session when the finished files would be refused by the validation below.
          review: (out) => problemsOf(agentOutput(out)),
        }));
        abortCheck();
        say(`Generator agent finished (${agent.batches.completed} of ${agent.batches.total} batch(es); ${agent.toolCalls} tool call(s); guard allowed ${agent.guard.allowed}, refused ${agent.guard.denied})`);
        for (const d of agent.guard.denials) say(`Refused by the guard: ${safeMessage(d, 200)}`, 'warn');
        if (agent.repair) {
          dbg.write('repair', agent.repair, agent.repair.applied ? 'info' : 'warn');
          say(`Validation found ${agent.repair.issues.length} problem(s) in the agent's tests; it had one turn to fix them: ${agent.repair.applied ? 'its corrected files are validated now' : `its changes were not used (${safeMessage(agent.repair.problem ?? 'unknown reason', 200)})`}`, agent.repair.applied ? 'info' : 'warn');
        }
        dbg.write('agent-output', { ok: agent.ok, failure: agent.failure, files: agent.files, omissions: agent.omissions }, agent.ok ? 'info' : 'error');
        if (!agent.ok) throw new Failure('agent', `The generator agent failed: ${safeMessage(`${agent.failure?.kind ?? 'error'}: ${agent.failure?.message ?? ''}`)}`);
        structured = agentOutput(agent);
      } else {
      say(`Generating tests for ${cases.length} approved case(s) (tool-less session)`);
      const generatePrompt = playwrightGeneratePrompt(skillPath, ids.storyId, { context, plan: planText, ...(featureFiles ? { featureFiles } : {}), approvedCases, testData, automationInventory: { pageObjects: [], notes: ['No Page Objects are available in this workflow; use locators and the gk contract.'] }, conventions, project: promptProjectContext(project, 'planning'), clarifications: story.clarifications?.context ?? null, projectKnowledge: executionKnowledge(project), referenceData: this.stories.referenceData?.(ids.storyId, ids.runId, caseIds) ?? null });
      const generateSystem = playwrightGenerateSystemPrompt(ids.storyId, ids.runId, environment, caseIds, project.id, 1, planSha);
      dbg.write('prompt', { model: this.config.model, timeoutMs: this.config.timeoutMs, maxBudgetUsd: g.generateBudgetUsd, systemPrompt: generateSystem, prompt: generatePrompt });
      const outcome = await (this.deps.run ?? runClaude)({
        executable: this.deps.executable ?? resolveClaudeExecutable(this.config.claudePath),
        cwd: this.config.repoRoot,
        prompt: generatePrompt,
        appendSystemPrompt: generateSystem,
        jsonSchema: playwrightGenerationJsonSchema(),
        model: this.config.model,
        timeoutMs: this.config.timeoutMs,
        maxBudgetUsd: g.generateBudgetUsd,
        maxMcpOutputTokens: this.config.maxMcpOutputTokens,
        toolProfile: 'none',
        maxOutputTokens: g.maxOutputTokens,
        session: { stage: 'PlaywrightGeneration', storyId: ids.storyId, runId: ids.runId, toolProfile: 'none' },
        ...(progress.signal ? { signal: progress.signal } : {}),
        onProgress: (e) => { if (e.kind === 'tool') say(`tool call: ${e.detail ?? ''}`); },
      });
      dbg.write('model-output', { ok: outcome.ok, failure: outcome.failure ?? null, structuredOutput: outcome.result?.structuredOutput ?? null }, outcome.ok ? 'info' : 'error');
      if (progress.signal?.aborted || outcome.failure?.kind === 'cancelled') throw new Cancelled();
      if (!outcome.ok) throw new Failure('session', `The generator session failed: ${outcome.failure?.kind ?? 'unknown'}.`);
      structured = outcome.result?.structuredOutput;
      }

      lastStage = 'Validating the generated tests';
      stage('Playwright generation: validating tests');
      say('Validating the generated tests');
      const parsed = PlaywrightGenerationOutput.safeParse(structured);
      if (!parsed.success) dbg.write('schema-issues', parsed.error.issues.slice(0, 50).map((i) => `${i.path.join('.')}: ${i.message}`), 'error');
      if (!parsed.success) throw new Failure('invalid-output', 'The generator output does not match the required structure.', parsed.error.issues.slice(0, 10).map((i) => safeMessage(`${i.path.join('.')}: ${i.message}`, 300)));
      const valid = validateExecutionGeneration(parsed.data, validationContext);
      if (!valid.value) dbg.write('validation-issues', valid.issues, 'error');
      if (!valid.value) throw new Failure('invalid-output', 'The generated tests were refused by validation; nothing was stored.', valid.issues);
      abortCheck();

      lastStage = 'Saving the generated tests';
      stage('Playwright generation: saving tests');
      if (this.store.readState(ids)?.plan?.sha256 !== planSha) throw new Failure('stale', 'The plan changed while tests were being generated; nothing was stored.');
      const state = await this.store.completeGeneration(ids, token, valid.value.files, [...valid.value.omissions.map((o) => ({ caseId: o.caseId, reason: safeMessage(redactValues(o.reason, values), 300) })), ...skippedByPlan.map((s) => ({ caseId: s.caseId, reason: safeMessage(redactValues(`Skipped by the plan: ${s.reason}`, values), 300) }))]);
      say(`Generated ${valid.value.files.length} test file(s) covering ${valid.value.tests.length} test(s)`);
      if (valid.value.unmappedCases.length) say(`${valid.value.unmappedCases.length} approved case(s) have no generated test: ${valid.value.unmappedCases.map((c) => c.localCaseId).join(', ')}`, 'warn');
      return { status: 'succeeded', failure: null, issues: [], files: state.tests?.files ?? null, unmappedCases: valid.value.unmappedCases.map((c) => ({ ...c, detail: c.detail === null ? null : safeMessage(redactValues(c.detail, values), 300) })), notes: valid.value.notes.map((n) => safeMessage(redactValues(n, values), 400)) };
    } catch (error) {
      const cancelled = error instanceof Cancelled || progress.signal?.aborted === true;
      const failure = cancelled ? { kind: 'cancelled', message: 'cancelled' }
        : error instanceof Failure ? { kind: error.kind, message: error.message }
        : error instanceof ExecuteError ? { kind: error.code, message: error.message }
        : { kind: 'internal', message: error instanceof Error ? error.message : String(error) };
      const issues = error instanceof Failure ? error.issues.map((i) => safeMessage(redactValues(i, values), 300)) : [];
      const message = safeMessage(redactValues([failure.message, ...issues.slice(0, 3)].join(' | '), values), 400);
      say(cancelled ? 'Generation cancelled' : `Generation failed: ${message}`, cancelled ? 'warn' : 'error');
      if (token) { try { await this.store.fail(ids, token, 'generate', lastStage, message); } catch { /* the state already moved on */ } }
      return { ...fail(failure.kind, message, issues), status: cancelled ? 'cancelled' : 'failed' };
    }
  }
}
