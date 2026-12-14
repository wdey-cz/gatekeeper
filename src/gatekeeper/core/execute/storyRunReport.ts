import { esc, fmtMs, fmtTime } from '../report/html';
import type { PdfRenderer } from '../report/pdf';
import { countOutcomes, STORY_OUTCOMES, type StoryOutcome, type StoryRunResults } from './storyRunResults';

/**
 * The two user-facing reports of one story run (Execute, Stage 3): `execution-report.html` and `execution-report.pdf`, built from the stored
 * results record (`execution-results.json`: outcomes derived by the backend from gateway evidence), never from the agent's claims alone. Both use the
 * same HTML. Every value is escaped and shown as literal text; there is no script, link or external resource. The Milestone 5 report is a different
 * document and is not used or changed here; only its escape and time helpers and the PDF renderer are reused.
 */

export const REPORT_HTML = 'execution-report.html';
export const REPORT_PDF = 'execution-report.pdf';

const LABEL: Record<StoryOutcome, string> = { Passed: 'Passed', Failed: 'Failed', Blocked: 'Blocked', NotVerified: 'Not verified', NotExecuted: 'Not executed' };
const CLS: Record<StoryOutcome, string> = { Passed: 'ok', Failed: 'bad', Blocked: 'warn', NotVerified: 'neutral', NotExecuted: 'neutral' };
const badge = (o: StoryOutcome) => `<span class="badge ${CLS[o]}">${esc(LABEL[o])}</span>`;
const num = (n: number | null) => (n === null ? '<span class="muted">not reported</span>' : esc(n.toLocaleString('en-US')));

export interface ChapterView { index: number; title: string; stepOrders: number[] }

/** Consecutive steps that serve the same test cases form a chapter (the same display-only grouping the Execute screen uses). */
export function chaptersOf(results: Pick<StoryRunResults, 'steps' | 'testCases'>): ChapterView[] {
  const key = (s: StoryRunResults['steps'][number]): string => [...s.testCaseIds].sort().join('|');
  const out: ChapterView[] = [];
  let prev: string | null = null;
  for (const s of results.steps) {
    const k = key(s);
    if (k !== prev || out.length === 0) {
      const ids = [...s.testCaseIds].sort();
      const one = ids.length === 1 ? results.testCases.find((c) => c.testCaseId === ids[0]) : null;
      out.push({ index: out.length + 1, title: ids.length === 1 ? `${ids[0]}${one ? ` · ${one.title}` : ''}` : `Shared steps · ${ids.length} test cases`, stepOrders: [] });
      prev = k;
    }
    out[out.length - 1].stepOrders.push(s.order);
  }
  return out;
}

const STYLE = `
  body { font-family: "Segoe UI", Arial, sans-serif; font-size: 9.5pt; color: #1f2937; margin: 0; padding: 14pt 18pt; line-height: 1.38; }
  h1 { font-size: 20pt; color: #3F6212; margin: 0 0 2pt; border-bottom: 2pt solid #73BE02; padding-bottom: 6pt; }
  h2 { font-size: 13pt; color: #3F6212; margin: 16pt 0 5pt; break-after: avoid; }
  h3 { font-size: 10.5pt; color: #4D7C0F; margin: 10pt 0 3pt; break-after: avoid; }
  table { width: 100%; border-collapse: collapse; margin: 4pt 0 10pt; table-layout: fixed; }
  thead { display: table-header-group; } tr { break-inside: avoid; page-break-inside: avoid; }
  th, td { border: 0.6pt solid #d4d9d1; padding: 3pt 4pt; vertical-align: top; text-align: left; overflow-wrap: anywhere; }
  thead th { background: #F3F9E8; color: #3F6212; font-size: 8.6pt; }
  table.kv th { width: 26%; background: #fafbf8; }
  .muted { color: #6b7280; } .mono { font-family: Consolas, "Courier New", monospace; font-size: 8.4pt; }
  .badge { display: inline-block; border-radius: 3pt; padding: 0 4pt; font-size: 8pt; font-weight: 600; border: 0.6pt solid; }
  .badge.ok { color: #3F6212; background: #eef6e0; border-color: #b9d98a; }
  .badge.bad { color: #9b1c1c; background: #fdecec; border-color: #f1b3b3; }
  .badge.warn { color: #8a4b08; background: #fff4e0; border-color: #f2cf8f; }
  .badge.neutral { color: #374151; background: #f3f4f6; border-color: #d1d5db; }
  .tiles { display: flex; gap: 6pt; margin: 4pt 0 8pt; flex-wrap: wrap; }
  .tile { border: 0.8pt solid #d4d9d1; border-top: 2.5pt solid #73BE02; padding: 4pt 8pt; min-width: 70pt; }
  .tile .v { font-size: 15pt; font-weight: 700; color: #3F6212; } .tile .l { font-size: 8.4pt; font-weight: 600; }
  .notice { border-left: 3pt solid #73BE02; background: #f8faf5; padding: 5pt 8pt; margin: 6pt 0 10pt; }
  .notice.bad { border-left-color: #c53030; background: #fdf3f3; }
  .agent { color: #4b5563; font-style: italic; }
  @page { size: A4; }
`;

export function renderStoryRunReport(r: StoryRunResults, storyTitle: string): string {
  const cases = countOutcomes(r.testCases);
  const steps = countOutcomes(r.steps);
  const tokenRows: Array<[string, number | null]> = [['Input tokens', r.tokens.input], ['Output tokens', r.tokens.output], ['Total tokens', r.tokens.total]];
  const stepOf = (n: number) => r.steps.find((s) => s.order === n)!;
  const evidenceById = new Map(r.evidence.map((e) => [e.evidenceId, e]));
  const chapters = chaptersOf(r);

  const summary = `
    <table class="kv"><tbody>
      <tr><th>Story ID</th><td>${esc(r.storyId)}${storyTitle ? ` · ${esc(storyTitle)}` : ''}</td></tr>
      <tr><th>Execution ID</th><td class="mono">${esc(r.executionId)}</td></tr>
      <tr><th>Generation run</th><td class="mono">${esc(r.runId)}</td></tr>
      <tr><th>Run result</th><td>${esc(r.status)}</td></tr>
      <tr><th>Execution started</th><td>${esc(fmtTime(r.startedAt))} <span class="muted mono">(${esc(r.startedAt)})</span></td></tr>
      <tr><th>Execution ended</th><td>${esc(fmtTime(r.endedAt))} <span class="muted mono">(${esc(r.endedAt)})</span></td></tr>
      <tr><th>Total duration</th><td>${esc(fmtMs(r.durationMs))}</td></tr>
      ${tokenRows.map(([k, v]) => `<tr><th>${esc(k)}</th><td>${num(v)}</td></tr>`).join('')}
    </tbody></table>
    <p class="muted">Token counts are the provider's own figures for this run; a count the provider did not report is shown as "not reported". Nothing is estimated.</p>`;

  const tiles = `<div class="tiles">${STORY_OUTCOMES.map((o) => `<div class="tile"><div class="v">${cases[o]}</div><div class="l">${esc(LABEL[o])}</div></div>`).join('')}</div>`;

  const caseRows = r.testCases.map((c) => `<tr><td class="mono">${esc(c.testCaseId)}</td><td>${esc(c.title)}</td><td>${badge(c.outcome)}</td><td>${c.reasons.length ? `<ul>${c.reasons.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : '<span class="muted">All of its steps are Passed.</span>'}</td></tr>`).join('');

  const chapterHtml = chapters.map((ch) => {
    const mine = ch.stepOrders.map(stepOf);
    const c = countOutcomes(mine);
    const line = STORY_OUTCOMES.filter((o) => c[o]).map((o) => `${c[o]} ${LABEL[o].toLowerCase()}`).join(' · ');
    const rows = mine.map((s) => {
      const ev = s.evidenceIds.map((id) => { const e = evidenceById.get(id); return e ? `<span class="mono">${esc(id)}</span> ${esc(e.type)}` : esc(id); });
      return `<tr>
        <td>${esc(s.order)}</td>
        <td>${esc(s.instruction)}<div class="muted">${esc(s.testCaseIds.join(', '))}</div></td>
        <td>${s.expectedResult ? esc(s.expectedResult) : '<span class="muted">none stated</span>'}</td>
        <td>${badge(s.outcome)}<div class="muted">${esc(s.basis)}</div></td>
        <td>${s.agentNote ? `<div class="agent">Reported by the agent (${esc(s.agentStatus)}): ${esc(s.agentNote)}</div>` : `<div class="muted">Reported by the agent: ${esc(s.agentStatus === 'not-reported' ? 'nothing' : s.agentStatus)}</div>`}
          <div>${ev.length ? `Gateway evidence: ${ev.join('; ')}` : '<span class="muted">No gateway evidence stored.</span>'}</div>
          ${s.refusals.length ? `<div>Refused by the gateway: ${esc(s.refusals.join(' | '))}</div>` : ''}</td>
      </tr>`;
    }).join('');
    return `<h3>Chapter ${ch.index}: ${esc(ch.title)}</h3><p class="muted">${esc(line)}</p>
      <table><colgroup><col style="width:5%"><col style="width:24%"><col style="width:20%"><col style="width:21%"><col style="width:30%"></colgroup>
      <thead><tr><th>Step</th><th>Instruction · test cases</th><th>Expected result</th><th>Result (backend)</th><th>Observed</th></tr></thead><tbody>${rows}</tbody></table>`;
  }).join('');

  const evRows = r.evidence.map((e) => `<tr><td class="mono">${esc(e.evidenceId)}</td><td>${e.stepOrder === null ? '—' : esc(`Step ${e.stepOrder}`)}</td><td>${esc(e.type)}</td><td>${esc(e.note)}</td><td class="mono">${esc(e.path)}</td><td class="mono">${esc(e.sha256.slice(0, 16))}…</td></tr>`).join('');

  const problems: string[] = [];
  if (r.failure) problems.push(`Run ${r.status}: ${r.failure.message}`);
  for (const s of r.steps) {
    if (s.refusals.length) problems.push(`Step ${s.order}: refused by the gateway: ${s.refusals.join(' | ')}`);
    if (s.outcome === 'Failed' || (s.outcome === 'Blocked' && !s.refusals.length)) problems.push(`Step ${s.order} is ${LABEL[s.outcome]}: ${s.basis}${s.agentNote ? ` Reported by the agent: ${s.agentNote}` : ''}`);
  }

  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><title>${esc(`Execution report ${r.executionId}`)}</title><style>${STYLE}</style></head><body>
  <h1>Execution report</h1>
  <p class="muted">Gatekeeper · Execute · Story ${esc(r.storyId)} · ${esc(r.executionId)}</p>
  <h2>Summary</h2>${summary}${tiles}
  <p class="muted">${esc(`${r.testCases.length} approved test case${r.testCases.length === 1 ? '' : 's'} covered by ${r.steps.length} step${r.steps.length === 1 ? '' : 's'}: ${STORY_OUTCOMES.filter((o) => steps[o]).map((o) => `${steps[o]} ${LABEL[o].toLowerCase()}`).join(', ') || 'no steps'}.`)}</p>
  <h2>Test case results</h2>
  <table><colgroup><col style="width:11%"><col style="width:27%"><col style="width:12%"><col style="width:50%"></colgroup><thead><tr><th>Test case</th><th>Title</th><th>Result</th><th>Why</th></tr></thead><tbody>${caseRows}</tbody></table>
  <h2>Chapters</h2>${chapterHtml}
  <h2>Browser evidence</h2>
  ${r.evidence.length ? `<table><colgroup><col style="width:9%"><col style="width:9%"><col style="width:11%"><col style="width:33%"><col style="width:28%"><col style="width:10%"></colgroup><thead><tr><th>ID</th><th>Step</th><th>Type</th><th>Note</th><th>File (in the execution folder)</th><th>SHA-256</th></tr></thead><tbody>${evRows}</tbody></table>` : '<p class="muted">The gateway stored no evidence in this run.</p>'}
  <h2>Failure reasons and execution errors</h2>
  ${problems.length ? `<div class="notice bad"><ul>${problems.map((p) => `<li>${esc(p)}</li>`).join('')}</ul></div>` : '<p class="muted">No failure, refusal or execution error was recorded.</p>'}
  ${r.agentSummary ? `<h2>Agent summary</h2><p class="agent">Reported by the agent, not verified: ${esc(r.agentSummary)}</p>` : ''}
  <h2>How to read this report</h2>
  <ul>
    <li>Results are derived by Gatekeeper from the evidence its gateway stored, not from the agent's statements. A step is Passed only when the agent reported it done, the gateway stored an observation for it and the gateway refused none of its calls. A test case is Passed only when every step that serves it is Passed; a shared step affects every case it serves.</li>
    <li>Stored evidence shows what the page displayed. It does not prove that an expected result was met; a person reads the evidence to confirm it. "Not verified" and "Not executed" are never Passed.</li>
    <li>Agent statements are labelled "Reported by the agent" and are not verified.</li>
    <li>Restoration is not implemented: records this execution created, changed or deleted may not be recoverable.</li>
  </ul></body></html>`;
}

export function reportHeaderFooter(r: Pick<StoryRunResults, 'storyId' | 'executionId' | 'endedAt'>): { header: string; footer: string } {
  const f = 'font-family: Segoe UI, Arial, sans-serif; font-size: 7.5pt; color: #4b5563; width: 100%; margin: 0 14mm; display: flex; justify-content: space-between;';
  return {
    header: `<div style="${f} border-bottom: 0.8pt solid #73BE02; padding-bottom: 2mm;"><span><strong style="color:#3F6212">Gatekeeper</strong> · Execution report</span><span>${esc(`Story ${r.storyId}`)}</span></div>`,
    footer: `<div style="${f} border-top: 0.6pt solid #d4d9d1; padding-top: 1.5mm;"><span>${esc(`${r.executionId} · generated ${fmtTime(r.endedAt)}`)}</span><span>Page <span class="pageNumber"></span> of <span class="totalPages"></span></span></div>`,
  };
}

/** The PDF of the same HTML, through the existing local renderer (offline, JavaScript disabled). */
export async function renderStoryRunPdf(render: PdfRenderer, html: string, r: StoryRunResults): Promise<Buffer> {
  const { header, footer } = reportHeaderFooter(r);
  return render({ html, header, footer });
}
