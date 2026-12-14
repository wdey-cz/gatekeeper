import { scrubCredentials } from '../browser/gateway';
import { esc, fmtMs, fmtTime } from '../report/html';
import { scrubLocalPaths } from '../report/collect';
import { isPng, REQUESTS_NOTE, type PlaywrightResults } from './playwrightResults';

/**
 * Playwright execution report (V2 Playwright workflow, Stage 5): the pure part. It reads the saved plan text (for the original approved wording)
 * and the verified `PlaywrightResults`, derives the case-level outcome in TypeScript and renders one self-contained HTML document (screenshots are
 * embedded as data: URIs). Nothing here reads a file, calls Claude, Azure DevOps or a browser; the service does the I/O and the PDF.
 *
 * Case outcomes (precedence, never taken from the model, no overall score):
 *   Failed        at least one expected result has a failed assertion (an executed assertion that contradicted the expectation, with its screenshot).
 *   Passed        the case has expected results, all of them passed and every one of its tests ended passed.
 *   Blocked       a test was blocked (data not supplied) or ended in an execution error or timeout with no failed assertion: no valid product verdict.
 *   Not Verified  everything else: no generated test, cancellation, a run that did not complete, a missing screenshot or no expected result.
 */

export const REPORT_HTML = 'playwright-report.html';
export const REPORT_PDF = 'playwright-report.pdf';
export const REPORT_MODEL_VERSION = 'gatekeeper-playwright-report/1.0';
/** Cap on the size of embedded screenshots, counted as the length of their data: URIs. */
export const MAX_EMBEDDED_BYTES = 60 * 1024 * 1024;
export const META_RESULTS = 'gk-results-sha256';
export const META_PLAN = 'gk-plan-sha256';
export const META_PDF = 'gk-pdf-sha256';
export const CONFIRMED_BY = 'Run confirmed by the person starting it.';

export type CaseOutcome = 'Passed' | 'Failed' | 'Blocked' | 'Not Verified';

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Original wording: read back from the saved plan.md, which the backend rendered with the approved text printed verbatim.

export interface PlanStep { n: number; action: string; expectedId: string | null; expected: string | null }
export interface PlanDetail { caseId: string; title: string; objective: string; adoId: number | null; steps: PlanStep[] }

const SCENARIO = /^## Scenario \d+: (TC-\d{3}) ?(.*)$/;
const STEP = /^(\d+)\. (.*)$/;
const EXPECTED = /^ {3}- Expected \[(TC-\d{3}\.S\d+)\]: ?(.*)$/;

export function parsePlanDetails(planMarkdown: string): PlanDetail[] {
  const out: PlanDetail[] = [];
  let cur: PlanDetail | null = null;
  let section: 'none' | 'objective' | 'steps' | 'other' = 'none';
  let objective: string[] = [];
  let target: 'action' | 'expected' = 'action';
  const finish = (): void => { if (cur) cur.objective = objective.join('\n').trim(); objective = []; };
  for (const line of planMarkdown.replace(/\r\n?/g, '\n').split('\n')) {
    const sc = SCENARIO.exec(line);
    if (sc) { finish(); cur = { caseId: sc[1], title: sc[2], objective: '', adoId: null, steps: [] }; out.push(cur); section = 'none'; continue; }
    if (line.startsWith('## ')) { finish(); cur = null; section = 'none'; continue; }
    if (!cur) continue;
    const ado = /^- ADO test case ID: (\d+|not published)\s*$/.exec(line);
    if (ado && section === 'none') { cur.adoId = ado[1] === 'not published' ? null : Number(ado[1]); continue; }
    if (line.startsWith('### ')) {
      section = line === '### Objective (original)' ? 'objective' : line === '### Steps and expected results (original)' ? 'steps' : 'other';
      continue;
    }
    if (section === 'objective') { objective.push(line); continue; }
    if (section !== 'steps') continue;
    const last = cur.steps[cur.steps.length - 1];
    const st = STEP.exec(line);
    if (st && Number(st[1]) === cur.steps.length + 1) { cur.steps.push({ n: Number(st[1]), action: st[2], expectedId: null, expected: null }); target = 'action'; continue; }
    const ex = last ? EXPECTED.exec(line) : null;
    if (ex && last && last.expectedId === null && ex[1] === `${cur.caseId}.S${last.n}`) { last.expectedId = ex[1]; last.expected = ex[2]; target = 'expected'; continue; }
    if (last && line.startsWith('   ')) {
      if (target === 'expected') last.expected = `${last.expected ?? ''}\n${line.slice(3)}`; else last.action = `${last.action}\n${line.slice(3)}`;
    }
  }
  finish();
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Outcomes.

export interface CaseOutcomeResult { outcome: CaseOutcome; reasons: string[] }

const REASON_TEXT: Record<string, string> = {
  'earlier-failure': 'an earlier assertion in the same test failed, so this one did not run',
  'not-reached': 'the test ended before reaching this assertion',
  'not-run': 'the test did not run',
  'no-evidence': 'no screenshot was stored for the assertion',
  'no-generated-test': 'no Playwright test was generated for this case',
  'data-not-supplied': 'required test data was not supplied',
  'cancelled': 'the run was cancelled before this was verified',
  'no-expected-results': 'the case has no expected result to verify',
};
const reasonText = (r: string): string => REASON_TEXT[r] ?? r;

/** The outcome of one case from the stored facts only. */
export function deriveCaseOutcome(results: PlaywrightResults, caseId: string): CaseOutcomeResult {
  const ers = results.expectedResults.filter((e) => e.caseId === caseId);
  const tests = results.tests.filter((t) => t.caseId === caseId);
  const reasons = new Set<string>();
  if (ers.some((e) => e.status === 'failed')) return { outcome: 'Failed', reasons: [] };
  if (ers.length > 0 && ers.every((e) => e.status === 'passed') && tests.length > 0 && tests.every((t) => t.status === 'passed')) return { outcome: 'Passed', reasons: [] };
  const blocked = tests.some((t) => t.status === 'blocked' || t.status === 'failed' || t.status === 'timedOut') || ers.some((e) => e.reason === 'data-not-supplied');
  for (const e of ers) if (e.status === 'not-verified' && e.reason) reasons.add(e.reason);
  if (blocked) {
    for (const t of tests) {
      if (t.status === 'blocked') reasons.add('data-not-supplied');
      else if (t.status === 'timedOut') reasons.add('timed-out');
      else if (t.status === 'failed') reasons.add('execution-error');
    }
    return { outcome: 'Blocked', reasons: [...reasons] };
  }
  if (tests.length === 0) reasons.add('no-generated-test');
  if (ers.length === 0) reasons.add('no-expected-results');
  if (results.status === 'cancelled') reasons.add('cancelled');
  for (const t of tests) if (t.status === 'notRun') reasons.add('not-run');
  if (reasons.size === 0) reasons.add('not-reached');
  return { outcome: 'Not Verified', reasons: [...reasons] };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Privacy.

/** Free text: control characters, credentials, e-mail addresses, local paths and long hexadecimal strings are removed. Structured values are not passed through here. */
export function makeReportCleaner(): (text: string | null | undefined) => string {
  return (text) => {
    if (!text) return '';
    const s = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').replace(/\r\n?/g, '\n');
    return scrubLocalPaths(scrubCredentials(s))
      .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '<e-mail removed>')
      .replace(/\b[0-9a-fA-F]{32,}\b/g, '<hex removed>');
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// The model.

export interface ErRow { id: string; step: number | null; action: string | null; expected: string | null; status: 'passed' | 'failed' | 'not-verified'; actual: string; evidence: string | null }
export interface TestRow { testId: string; status: string; durationMs: number | null; error: string | null }
export interface CaseRow {
  caseId: string; adoLabel: string; title: string; objective: string; outcome: CaseOutcome; reasons: string[];
  tests: TestRow[]; expectedResults: ErRow[]; failureImage: string | null; finalImage: string | null;
}
export interface ReportModel {
  version: typeof REPORT_MODEL_VERSION;
  product: { name: string; description: string; version: string };
  generatedAt: string;
  scope: { project: string; storyId: number; runId: string; executionId: string; environment: string };
  runStatus: 'completed' | 'cancelled';
  partial: boolean;
  partialReasons: string[];
  details: { startedAt: string; endedAt: string; durationMs: number; runner: PlaywrightResults['runner']; signIn: PlaywrightResults['signIn']; edgeVersion: string | null };
  planSha256: string; resultsSha256: string;
  counts: { cases: Record<CaseOutcome, number>; expectedResults: { passed: number; failed: number; notVerified: number }; tests: PlaywrightResults['totals'] };
  cases: CaseRow[];
  casesWithoutTests: Array<{ caseId: string; title: string; reason: string | null }>;
  requests: PlaywrightResults['requests'] & { items: Array<{ method: string; host: string; path: string }> };
  notes: string[];
  issues: string[];
  evidence: { embedded: number; embeddedBytes: number; capBytes: number; omitted: Array<{ file: string; reason: 'size-cap' | 'unreadable' }>; images: Map<string, string> };
}

export interface ModelInput {
  product: ReportModel['product'];
  generatedAt: string;
  results: PlaywrightResults;
  resultsSha256: string;
  plan: PlanDetail[];
  readEvidence: (file: string) => Buffer | null;
  maxEmbeddedBytes?: number;
}

export function buildReportModel(input: ModelInput): ReportModel {
  const { results, plan } = input;
  const clean = makeReportCleaner();
  const cap = input.maxEmbeddedBytes ?? MAX_EMBEDDED_BYTES;
  const issues: string[] = [];
  const planIds = new Set(plan.map((p) => p.caseId));
  for (const id of new Set([...results.tests.map((t) => t.caseId), ...results.expectedResults.map((e) => e.caseId)])) {
    if (!planIds.has(id)) issues.push(`The results mention ${id}, which is not in the saved plan.`);
  }
  const evidenceBy = new Map(results.evidence.map((e) => [e.file, e]));
  const testsOf = (id: string) => results.tests.filter((t) => t.caseId === id);

  const cases: CaseRow[] = plan.map((p) => {
    const o = deriveCaseOutcome(results, p.caseId);
    const resultOf = new Map(results.expectedResults.filter((e) => e.caseId === p.caseId).map((e) => [e.id, e]));
    const rows: ErRow[] = [];
    const seen = new Set<string>();
    for (const s of p.steps) {
      if (!s.expectedId) continue;
      seen.add(s.expectedId);
      const r = resultOf.get(s.expectedId);
      rows.push(erRow(s.expectedId, s, r, clean));
    }
    for (const [id, r] of resultOf) if (!seen.has(id)) { rows.push(erRow(id, null, r, clean)); issues.push(`${id} is in the results but has no expected result in the saved plan.`); }
    for (const s of p.steps) if (s.expectedId && !resultOf.has(s.expectedId)) issues.push(`${s.expectedId} is in the saved plan but has no recorded result.`);
    const tests = testsOf(p.caseId);
    const failure = results.evidence.find((e) => e.kind === 'failure' && tests.some((t) => t.testId === e.testId));
    const final = results.evidence.find((e) => e.kind === 'final' && tests.some((t) => t.testId === e.testId));
    return {
      caseId: p.caseId, adoLabel: p.adoId === null ? 'not published' : String(p.adoId), title: clean(p.title), objective: clean(p.objective),
      outcome: o.outcome, reasons: o.reasons.map((r) => (r === 'timed-out' ? 'a test timed out' : r === 'execution-error' ? 'a test ended in an execution error' : reasonText(r))),
      tests: tests.map((t) => ({ testId: t.testId, status: t.status, durationMs: t.durationMs, error: t.status === 'passed' ? null : t.error ? clean(t.error) : null })),
      expectedResults: rows, failureImage: failure?.file ?? null, finalImage: final?.file ?? null,
    };
  });

  // ---- screenshots: failed and blocked cases first (everything they have), then the verify screenshots of the other cases, within the cap
  const wanted: string[] = [];
  const add = (f: string | null): void => { if (f && evidenceBy.has(f) && !wanted.includes(f)) wanted.push(f); };
  for (const c of cases.filter((x) => x.outcome === 'Failed' || x.outcome === 'Blocked')) {
    add(c.failureImage);
    for (const e of c.expectedResults) add(e.evidence);
    add(c.finalImage);
  }
  for (const c of cases.filter((x) => x.outcome !== 'Failed' && x.outcome !== 'Blocked')) for (const e of c.expectedResults) add(e.evidence);
  const images = new Map<string, string>();
  const omitted: ReportModel['evidence']['omitted'] = [];
  let bytes = 0;
  for (const file of wanted) {
    const b = input.readEvidence(file);
    if (!b || !isPng(b)) { omitted.push({ file, reason: 'unreadable' }); continue; }
    const uri = `data:image/png;base64,${b.toString('base64')}`;
    if (bytes + uri.length > cap) { omitted.push({ file, reason: 'size-cap' }); continue; }
    bytes += uri.length;
    images.set(file, uri);
  }

  const partialReasons: string[] = [];
  if (results.status === 'cancelled') partialReasons.push('The run was cancelled.');
  if (results.runner?.timedOut) partialReasons.push('The Playwright runner timed out.');
  if (results.tests.some((t) => t.status === 'notRun' || t.status === 'interrupted')) partialReasons.push('Some tests did not finish.');

  const n = (o: CaseOutcome): number => cases.filter((c) => c.outcome === o).length;
  return {
    version: REPORT_MODEL_VERSION, product: input.product, generatedAt: input.generatedAt,
    scope: { project: results.project, storyId: results.storyId, runId: results.runId, executionId: results.executionId, environment: results.environment },
    runStatus: results.status, partial: partialReasons.length > 0, partialReasons,
    details: { startedAt: results.startedAt, endedAt: results.endedAt, durationMs: results.durationMs, runner: results.runner, signIn: results.signIn, edgeVersion: results.edgeVersion },
    planSha256: results.planSha256, resultsSha256: input.resultsSha256,
    counts: {
      cases: { Passed: n('Passed'), Failed: n('Failed'), Blocked: n('Blocked'), 'Not Verified': n('Not Verified') },
      expectedResults: { passed: results.totals.passed, failed: results.totals.failed, notVerified: results.totals.notVerified }, tests: results.totals,
    },
    cases,
    casesWithoutTests: results.casesWithoutTests.map((c) => ({ caseId: c.caseId, title: clean(c.title), reason: c.reason === null ? null : clean(c.reason) })),
    requests: { ...results.requests, items: results.requests.items.map((i) => ({ method: clean(i.method), host: clean(i.host), path: clean(i.path) })) },
    notes: results.notes.map((x) => clean(x)),
    issues,
    evidence: { embedded: images.size, embeddedBytes: bytes, capBytes: cap, omitted, images },
  };
}

function erRow(id: string, s: PlanStep | null, r: PlaywrightResults['expectedResults'][number] | undefined, clean: (t: string) => string): ErRow {
  const status = r?.status ?? 'not-verified';
  const actual = status === 'passed' ? 'The assertion was executed and succeeded.'
    : status === 'failed' ? `The assertion failed: ${clean(r?.message ?? 'no message recorded')}`
      : `Not verified: ${reasonText(r?.reason ?? 'not-reached')}.${r?.message ? ` ${clean(r.message)}` : ''}`;
  return { id, step: s?.n ?? null, action: s ? clean(s.action) : null, expected: s?.expected != null ? clean(s.expected) : null, status, actual, evidence: r?.evidence ?? null };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// HTML.

const G = { accent: '#73BE02', primary: '#4D7C0F', dark: '#3F6212', tint: '#F3F9E8' };
const badge = (text: string, cls: string): string => `<span class="badge ${cls}">${esc(text)}</span>`;
const OUTCOME_CLASS: Record<string, string> = { Passed: 'ok', Failed: 'bad', Blocked: 'warn', 'Not Verified': 'neutral', passed: 'ok', failed: 'bad', 'not-verified': 'neutral' };
const outcomeBadge = (o: string): string => badge(o === 'not-verified' ? 'Not Verified' : o[0].toUpperCase() + o.slice(1), OUTCOME_CLASS[o] ?? 'neutral');
const text = (s: string | null): string => (s ? `<div class="text">${esc(s)}</div>` : '<span class="muted">—</span>');
const kv = (rows: Array<[string, string]>): string => `<table class="kv"><tbody>${rows.map(([k, v]) => `<tr><th>${esc(k)}</th><td>${v}</td></tr>`).join('')}</tbody></table>`;

const CSS = `
  @page { size: A4; }
  * { box-sizing: border-box; }
  html { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  body { font-family: "Segoe UI", "Helvetica Neue", Arial, "Noto Sans", sans-serif; font-size: 9.5pt; line-height: 1.38; color: #1f2933; margin: 0; overflow-wrap: anywhere; word-break: break-word; }
  h2 { font-size: 15pt; color: ${G.dark}; border-bottom: 2px solid ${G.accent}; padding-bottom: 3pt; margin: 18pt 0 8pt; break-after: avoid; }
  h3 { font-size: 11pt; color: ${G.primary}; margin: 12pt 0 5pt; break-after: avoid; }
  p { margin: 3pt 0 6pt; } ul { margin: 2pt 0 6pt 14pt; padding: 0; } li { margin: 1pt 0; }
  .text { white-space: pre-wrap; } .muted { color: #6b7280; } .small { font-size: 8.3pt; }
  .mono { font-family: Consolas, "Cascadia Mono", "Courier New", monospace; font-size: 8.6pt; }
  table { width: 100%; border-collapse: collapse; margin: 4pt 0 10pt; table-layout: fixed; }
  thead { display: table-header-group; } tr { break-inside: avoid; }
  th, td { border: 0.6pt solid #d4d9d1; padding: 3pt 4pt; vertical-align: top; text-align: left; }
  thead th { background: ${G.tint}; color: ${G.dark}; font-weight: 600; font-size: 8.6pt; }
  table.kv th { width: 26%; background: #fafbf8; color: #374151; font-weight: 600; }
  .badge { display: inline-block; border-radius: 3pt; padding: 0 4pt; font-size: 8pt; font-weight: 600; border: 0.6pt solid; }
  .badge.ok { color: ${G.dark}; background: #eef6e0; border-color: #b9d98a; }
  .badge.bad { color: #9b1c1c; background: #fdecec; border-color: #f1b3b3; }
  .badge.warn { color: #8a4b08; background: #fff4e0; border-color: #f2cf8f; }
  .badge.neutral { color: #374151; background: #f3f4f6; border-color: #d1d5db; }
  .notice { border-left: 3pt solid ${G.accent}; background: #f8faf5; padding: 5pt 8pt; margin: 6pt 0 10pt; }
  .notice.bad { border-left-color: #c53030; background: #fdf3f3; }
  .notice.warn { border-left-color: #d97706; background: #fffaf0; }
  .case { border-top: 1pt solid #e5e7eb; padding-top: 4pt; margin-top: 12pt; }
  .brand { display: flex; align-items: center; gap: 10pt; padding-bottom: 8pt; border-bottom: 2pt solid ${G.accent}; margin-bottom: 10pt; }
  .brand .logo { height: 16mm; width: auto; } .brand .bdesc { font-size: 10pt; color: ${G.dark}; }
  .title { font-size: 24pt; font-weight: 700; color: ${G.dark}; margin: 6pt 0 2pt; } .subtitle { font-size: 12pt; color: ${G.primary}; margin-bottom: 10pt; }
  .tiles { display: grid; grid-template-columns: repeat(4, 1fr); gap: 5pt; margin: 4pt 0 8pt; }
  .tile { border: 0.8pt solid #d4d9d1; border-top: 2.5pt solid ${G.accent}; padding: 4pt 5pt; break-inside: avoid; }
  .tile .tv { font-size: 15pt; font-weight: 700; color: ${G.dark}; } .tile .tl { font-size: 8.4pt; font-weight: 600; }
  img.shot { max-width: 100%; max-height: 80mm; width: auto; height: auto; border: 0.6pt solid #d4d9d1; margin: 2pt 0; display: block; }
`;

const imageOf = (m: ReportModel, file: string | null, label: string): string => {
  if (!file) return '<span class="muted">none</span>';
  const uri = m.evidence.images.get(file);
  if (uri) return `<img class="shot" src="${uri}" alt="${esc(label)}"><div class="small muted mono">${esc(file)}</div>`;
  const o = m.evidence.omitted.find((x) => x.file === file);
  return `<span class="muted small">Screenshot <span class="mono">${esc(file)}</span> not shown (${o?.reason === 'size-cap' ? 'omitted: the report size limit was reached' : 'omitted: not readable'}). The file is kept.</span>`;
};

function caseHtml(m: ReportModel, c: CaseRow): string {
  const ers = c.expectedResults.length ? `<table><colgroup><col style="width:9%"><col style="width:22%"><col style="width:22%"><col style="width:19%"><col style="width:9%"><col style="width:19%"></colgroup><thead><tr><th>Expected result</th><th>Original step</th><th>Original expected result</th><th>Actual</th><th>Status</th><th>Evidence</th></tr></thead><tbody>${c.expectedResults.map((e) => `<tr><td><span class="mono">${esc(e.id)}</span></td><td>${text(e.action)}</td><td>${text(e.expected)}</td><td>${esc(e.actual)}</td><td>${outcomeBadge(e.status)}</td><td>${imageOf(m, e.evidence, `Evidence for ${e.id}`)}</td></tr>`).join('')}</tbody></table>` : '<p class="muted">The saved plan lists no expected result for this case.</p>';
  const tests = c.tests.length ? `<table><thead><tr><th style="width:10%">Test</th><th style="width:14%">Status</th><th style="width:14%">Duration</th><th>Error or reason</th></tr></thead><tbody>${c.tests.map((t) => `<tr><td class="mono">${esc(t.testId)}</td><td>${esc(t.status)}</td><td>${esc(fmtMs(t.durationMs))}</td><td>${t.error ? esc(t.error) : '<span class="muted">—</span>'}</td></tr>`).join('')}</tbody></table>` : '<p class="muted">No Playwright test was generated for this case.</p>';
  const extra = (c.failureImage ? `<h4>Failure screenshot</h4>${imageOf(m, c.failureImage, 'Failure screenshot')}` : '') + (c.finalImage && (c.outcome === 'Failed' || c.outcome === 'Blocked') ? `<h4>Final screenshot</h4>${imageOf(m, c.finalImage, 'Final screenshot')}` : '');
  return `<div class="case" id="${esc(c.caseId)}">
    <h3><span class="mono">${esc(c.caseId)}</span> ${esc(c.title)} ${outcomeBadge(c.outcome)}</h3>
    ${kv([['Local test case ID', `<span class="mono">${esc(c.caseId)}</span>`], ['ADO test case ID', esc(c.adoLabel)], ['Objective', text(c.objective)], ...(c.reasons.length ? [['Why this outcome', esc(c.reasons.join('; '))] as [string, string]] : [])])}
    <h4>Expected results</h4>${ers}<h4>Tests</h4>${tests}${extra}</div>`;
}

/** The complete print document. Hash meta tags are the freshness record; `pdfSha256` is added only to the final copy that is stored. */
export function renderPlaywrightReportHtml(m: ReportModel, opts: { logoDataUri?: string | null; pdfSha256?: string } = {}): string {
  const c = m.counts;
  const tile = (label: string, v: number): string => `<div class="tile"><div class="tv">${v}</div><div class="tl">${esc(label)}</div></div>`;
  const d = m.details;
  const metas = `<meta name="${META_RESULTS}" content="${esc(m.resultsSha256)}"><meta name="${META_PLAN}" content="${esc(m.planSha256)}">${opts.pdfSha256 ? `<meta name="${META_PDF}" content="${esc(opts.pdfSha256)}">` : ''}`;
  const omitted = m.evidence.omitted;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">${metas}<title>${esc(`${m.product.name} Playwright Execution Report, story ${m.scope.storyId}`)}</title><style>${CSS}</style></head><body>
  <section>
    <div class="brand">${opts.logoDataUri ? `<img class="logo" src="${opts.logoDataUri}" alt="${esc(m.product.name)}">` : ''}<div class="bdesc">${esc(m.product.name)} · ${esc(m.product.description)}</div></div>
    <div class="title">Playwright Execution Report</div>
    <div class="subtitle">Story ${esc(m.scope.storyId)}</div>
    ${m.runStatus === 'cancelled' ? `<div class="notice bad"><strong>Cancelled run.</strong> The run was stopped before it finished. These results are partial: every case or expected result that did not complete is Not Verified.</div>` : m.partial ? `<div class="notice warn"><strong>Partial run.</strong> ${esc(m.partialReasons.join(' '))} Cases that did not complete are Not Verified.</div>` : ''}
    ${m.issues.length ? `<div class="notice bad"><strong>Inconsistencies between the saved plan and the results:</strong><ul>${m.issues.map((i) => `<li>${esc(i)}</li>`).join('')}</ul></div>` : ''}
    <h3>Case outcomes</h3>
    <div class="tiles">${tile('Passed', c.cases.Passed)}${tile('Failed', c.cases.Failed)}${tile('Blocked', c.cases.Blocked)}${tile('Not Verified', c.cases['Not Verified'])}</div>
    <p class="small">${esc(m.cases.length)} approved case(s). Expected results: ${esc(c.expectedResults.passed)} passed, ${esc(c.expectedResults.failed)} failed, ${esc(c.expectedResults.notVerified)} not verified. Tests: ${esc(c.tests.testsPassed)} passed, ${esc(c.tests.testsFailed)} failed or timed out, ${esc(c.tests.testsOther)} blocked or not completed. No overall score is calculated.</p>
    <table><thead><tr><th style="width:10%">Case</th><th style="width:12%">ADO ID</th><th>Title</th><th style="width:14%">Outcome</th></tr></thead><tbody>${m.cases.map((x) => `<tr><td class="mono">${esc(x.caseId)}</td><td>${esc(x.adoLabel)}</td><td>${esc(x.title)}</td><td>${outcomeBadge(x.outcome)}</td></tr>`).join('')}</tbody></table>
    <h3>Run details</h3>
    ${kv([
      ['Project', esc(m.scope.project)], ['Environment', esc(m.scope.environment)], ['Generation run', `<span class="mono">${esc(m.scope.runId)}</span>`], ['Execution story', `<span class="mono">${esc(m.scope.executionId)}</span>`],
      ['Run status', esc(m.runStatus === 'cancelled' ? 'Cancelled (partial)' : m.partial ? 'Completed (partial)' : 'Completed')],
      ['Started', esc(fmtTime(d.startedAt))], ['Ended', esc(fmtTime(d.endedAt))], ['Duration', esc(fmtMs(d.durationMs))],
      ['Runner', d.runner ? esc(`exit code ${d.runner.exitCode ?? 'none'}${d.runner.timedOut ? ', timed out' : ''}, ${fmtMs(d.runner.durationMs)}`) : '<span class="muted">Not recorded</span>'],
      ['Sign-in', d.signIn ? esc(`${d.signIn.outcome}${d.signIn.required ? '' : ' (not required)'}`) : '<span class="muted">Not recorded</span>'],
      ['Edge version', d.edgeVersion ? esc(d.edgeVersion) : '<span class="muted">Not recorded</span>'],
      ['Confirmation', esc(CONFIRMED_BY)],
      ['Plan SHA-256', `<span class="mono">${esc(m.planSha256)}</span>`], ['Results SHA-256', `<span class="mono">${esc(m.resultsSha256)}</span>`], ['Report generated', esc(fmtTime(m.generatedAt))],
    ])}
  </section>
  <h2 id="cases-without-tests">Cases without generated tests</h2>
  ${m.casesWithoutTests.length ? `<p>These approved cases have no generated Playwright test. They are Not Verified.</p><table><thead><tr><th style="width:12%">Case</th><th>Title</th><th style="width:34%">Why there is no test</th></tr></thead><tbody>${m.casesWithoutTests.map((x) => `<tr><td class="mono">${esc(x.caseId)}</td><td>${esc(x.title)}</td><td>${x.reason === null ? '<span class="muted">Unknown (the generator did not record why)</span>' : esc(x.reason)}</td></tr>`).join('')}</tbody></table>` : '<p class="muted">None. Every approved case has at least one generated test.</p>'}
  <h2 id="cases">Cases and expected results</h2>
  ${omitted.length ? `<div class="notice warn"><strong>Screenshots not shown.</strong> ${esc(omitted.length)} screenshot(s) are not embedded in this report (${esc(omitted.filter((o) => o.reason === 'size-cap').length)} because the ${esc(Math.round(m.evidence.capBytes / 1024 / 1024))} MB report limit was reached, ${esc(omitted.filter((o) => o.reason === 'unreadable').length)} unreadable). Failed and blocked cases are included first. The evidence files themselves are kept unchanged.</div>` : ''}
  ${m.cases.map((x) => caseHtml(m, x)).join('')}
  <h2 id="requests">Recorded requests</h2>
  <p>${esc(REQUESTS_NOTE)}</p>
  ${kv([['Requests recorded', esc(m.requests.observed)], ['Referencing supplied data', esc(m.requests.referencingSuppliedData)], ['Not referencing supplied data', esc(m.requests.notReferencing)]])}
  ${m.requests.items.length ? `<table><thead><tr><th style="width:10%">Method</th><th style="width:30%">Host</th><th>Path</th></tr></thead><tbody>${m.requests.items.map((i) => `<tr><td>${esc(i.method)}</td><td>${esc(i.host)}</td><td>${esc(i.path)}</td></tr>`).join('')}</tbody></table>` : '<p class="muted">No data-changing request was recorded.</p>'}
  <h2 id="limitations">Limitations</h2>
  <ul>
    <li>Outcomes are derived by the backend from executed assertions and their stored screenshots. Passed means the recorded assertions succeeded; it is not a statement that the product has no defects.</li>
    <li>Blocked means no valid product verdict could be reached (missing data, an execution error or a timeout). It is not a failure of the product.</li>
    <li>Not Verified means the expected result was not checked by an executed assertion with stored evidence.</li>
    <li>Only the first line of an assertion error is recorded. The screenshot is the evidence of what was shown.</li>
    <li>Screenshots come from the synthetic environment of the run and are not scrubbed; they may show synthetic data.</li>
    <li>This report is built from stored records only. It does not publish anything to Azure DevOps, and no defect is searched for or created.</li>
    ${m.notes.map((n) => `<li>${esc(n)}</li>`).join('')}
  </ul>
  </body></html>`;
}

export function reportHeaderFooter(m: ReportModel): { header: string; footer: string } {
  const f = 'font-family: Segoe UI, Arial, sans-serif; font-size: 7.5pt; color: #4b5563; width: 100%; margin: 0 14mm; display: flex; align-items: center; justify-content: space-between;';
  const header = `<div style="${f} border-bottom: 0.8pt solid ${G.accent}; padding-bottom: 2mm;"><span><strong style="color:${G.dark}">${esc(m.product.name)}</strong> · ${esc(m.product.description)}</span><span><strong style="color:${G.dark}">Playwright Execution Report</strong> · Story ${esc(m.scope.storyId)}</span></div>`;
  const footer = `<div style="${f} border-top: 0.6pt solid #d4d9d1; padding-top: 1.5mm;"><span>${esc(`${m.product.name} ${m.product.version} · run ${m.scope.runId.slice(-6)} · results ${m.resultsSha256.slice(0, 12)}`)}</span><span>${esc(`Generated ${fmtTime(m.generatedAt)}`)} · Page <span class="pageNumber"></span> of <span class="totalPages"></span></span></div>`;
  return { header, footer };
}
