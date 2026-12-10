import type {
  AssertionPart, DesignCasePart, ExecutedCasePart, ExecutionPart, FindingPart, ReportModel, ResourceEntryPart, Section, Unavailable,
} from './model';

/**
 * Milestone 5: print layout of the report model (A4 portrait, Cozeva Green identity). Every value is
 * HTML-escaped and rendered as literal text: no artifact markup, script, link or external resource is ever
 * emitted. The page runs with JavaScript disabled and every network request blocked (pdf.ts).
 */

// Workspace identity (ui/src/styles.css): accent #73BE02 (rules and borders only, never behind text),
// primary green #4D7C0F and dark green text #3F6212.
const GREEN = { accent: '#73BE02', primary: '#4D7C0F', dark: '#3F6212', tint: '#F3F9E8' };

export const esc = (v: unknown): string => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const t = (v: unknown, empty = '—') => (v === null || v === undefined || v === '' ? `<span class="muted">${empty}</span>` : esc(v));
const list = (xs: readonly unknown[], empty = '—') => (xs.length ? xs.map(esc).join(', ') : `<span class="muted">${empty}</span>`);
/** Multi-line text with paragraph and list structure preserved (as normalized by the dossier). */
const para = (s: string | null | undefined, empty = 'Not recorded.') => (s && s.trim() ? `<div class="text">${esc(s.trim())}</div>` : `<p class="muted">${esc(empty)}</p>`);
const bullets = (xs: readonly string[], empty = 'None recorded.') => (xs.length ? `<ul>${xs.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : `<p class="muted">${esc(empty)}</p>`);

export const fmtTime = (iso: string | null | undefined): string => {
  if (!iso) return '—';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : `${d.toISOString().slice(0, 10)} ${d.toISOString().slice(11, 16)} UTC`;
};
export const fmtMs = (ms: number | null | undefined): string => {
  if (ms === null || ms === undefined) return '—';
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.floor(s / 60)} min ${s % 60} s`;
  return `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`;
};
const fmtUsd = (n: number | null | undefined) => (n === null || n === undefined ? '—' : `$${n.toFixed(2)}`);

const OUTCOME_CLASS: Record<string, string> = { Passed: 'ok', Failed: 'bad', Blocked: 'warn', NotAutomatable: 'neutral', NotExecuted: 'neutral' };
const badge = (text: string, cls = 'neutral') => `<span class="badge ${cls}">${esc(text)}</span>`;
const outcome = (o: string | null | undefined) => (o ? badge(o, OUTCOME_CLASS[o] ?? 'neutral') : '<span class="muted">—</span>');
const statusClass = (s: string): string => (/^(published-verified|already-matching|complete|verified|covered|applied: complete|published \(verified\)|published$|Approved|Published|done)/.test(s) ? 'ok'
  : /(failed|invalid|contradicted|uncovered|unverified|major)/.test(s) ? 'bad' : /(blocked|partial|pending|not-attempted|conflict|preview|not applied|minor|uncertain)/.test(s) ? 'warn' : 'neutral');

function table(head: string[], rows: string[][], opts: { widths?: string[]; cls?: string } = {}): string {
  if (!rows.length) return '<p class="muted">None.</p>';
  const cols = opts.widths ? `<colgroup>${opts.widths.map((w) => `<col style="width:${w}">`).join('')}</colgroup>` : '';
  return `<table class="${opts.cls ?? ''}">${cols}<thead><tr>${head.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
}
const kv = (rows: Array<[string, string]>) => `<table class="kv"><tbody>${rows.map(([k, v]) => `<tr><th>${esc(k)}</th><td>${v}</td></tr>`).join('')}</tbody></table>`;
const notice = (s: Unavailable) => `<div class="notice ${s.state === 'invalid' ? 'bad' : ''}"><strong>${esc(s.state === 'not-performed' ? 'Not performed.' : s.state === 'invalid' ? 'Invalid record.' : 'Not available.')}</strong> ${esc(s.note.replace(/^(Not performed|Not available|Not executed|Not published|Not selected)[:.]\s*/i, ''))}</div>`;
const section = <T>(s: Section<T>, body: (v: T) => string) => (s.state === 'available' ? body(s as unknown as T) : notice(s as Unavailable));
const h2 = (id: string, title: string, opts: { page?: boolean } = {}) => `<h2 id="${id}"${opts.page ? ' class="page"' : ''}>${esc(title)}</h2>`;

// ------------------------------------------------------------------ sections

function cover(m: ReportModel, logoDataUri: string | null): string {
  const s = m.story.state === 'available' ? m.story.value : null;
  const scope: Array<[string, string]> = [
    ['Story', `${esc(m.scope.storyId)}${s?.title ? ` · ${esc(s.title)}` : ''}`],
    ['Project', esc(`${m.project.name} (${m.project.id})`)],
    ['Application', t(m.scope.application, 'Not established')],
    ['Generation run', `<span class="mono">${esc(m.scope.runId)}</span>`],
    ['Execution plan', m.scope.executionId ? `<span class="mono">${esc(m.scope.executionId)}</span>` : '<span class="muted">Not selected</span>'],
    ['Selected attempt', m.scope.attemptId ? `<span class="mono">${esc(m.scope.attemptId)}</span>` : '<span class="muted">Not selected</span>'],
    ['Execution environment', t(m.scope.environment, 'Not applicable')],
    ['Report generated', esc(fmtTime(m.generatedAt))],
    ['Report ID', `<span class="mono">${esc(m.reportId)}</span>`],
  ];
  const tiles = m.summary.metrics.map((x) => `<div class="tile"><div class="tv">${x.value === null ? '<span class="na">n/a</span>' : esc(x.value)}</div><div class="tl">${esc(x.label)}</div><div class="tn">${esc(x.value === null ? x.note : x.note)}</div></div>`).join('');
  return `
  <section class="cover">
    <div class="brand">${logoDataUri ? `<img class="logo" src="${logoDataUri}" alt="${esc(m.product.name)}">` : ''}<div class="bdesc">${esc(m.product.name)} · ${esc(m.product.description)}</div></div>
    <div class="title">QA Assessment Report</div>
    <div class="subtitle">Story ${esc(m.scope.storyId)}${s?.title ? ` · ${esc(s.title)}` : ''}</div>
    ${kv(scope)}
    <h3>Summary</h3>
    <div class="tiles">${tiles}</div>
    <h3>Overall QA assessment</h3>
    <ul class="assessment">${m.summary.assessment.map((a) => `<li>${esc(a)}</li>`).join('')}</ul>
    <h3>Workflow stages in this report</h3>
    ${table(['Stage', 'Status', 'Detail'], m.stages.map((x) => [esc(x.stage), badge(x.status, statusClass(x.status)), esc(x.detail)]), { widths: ['24%', '24%', '52%'] })}
    ${m.issues.length ? `<div class="notice bad"><strong>Validation problems in the selected records:</strong>${bullets(m.issues)}</div>` : ''}
  </section>`;
}

function storySection(m: ReportModel): string {
  const story = section(m.story, ({ value: s }) => `
    ${kv([['Title', t(s.title)], ['Type', t(s.type)], ['State', t(s.state)], ['Revision', t(s.revision)], ['Product', t(s.product)], ['Functional area', t(s.functionalArea)]])}
    <h3>Description</h3>${para(s.description)}
    <h3>Acceptance criteria</h3>${para(s.acceptanceCriteria)}
    <h3>Related work items captured by discovery</h3>
    ${s.related.length ? table(['ID', 'Type', 'Title', 'Relationship'], s.related.map((r) => [esc(r.id), t(r.type), t(r.title), esc(r.relationship)]), { widths: ['12%', '14%', '44%', '30%'] }) : '<p class="muted">No related work items were captured.</p>'}`);
  const analysis = section(m.analysis, ({ value: a }) => `
    <h3>Analysis summary</h3>${para(a.summary)}
    <h3>Business objective</h3>${para(a.businessObjective)}
    <h3>Requirements</h3>
    ${table(['ID', 'Requirement', 'Classification', 'Scope', 'Scenarios'], a.requirements.map((r) => [`<span class="mono">${esc(r.id)}</span>`, esc(r.text), esc(r.classification), esc(r.scope), list(r.scenarioIds)]), { widths: ['10%', '52%', '14%', '10%', '14%'] })}
    <h3>Scenarios</h3>
    ${a.scenarios.length ? a.scenarios.map((s) => `<div class="keep"><p><span class="mono">${esc(s.id)}</span> <strong>${esc(s.title)}</strong></p>${bullets(s.steps, 'No steps recorded.')}</div>`).join('') : '<p class="muted">No explicit scenarios were recorded.</p>'}
    <h3>Assumptions</h3>${bullets(a.assumptions)}
    <h3>Open questions and missing information</h3>${bullets(a.unknowns)}
    ${a.conflicts.length ? `<h3>Conflicts</h3>${bullets(a.conflicts)}` : ''}
    ${a.outOfScope.length ? `<h3>Out of scope</h3>${bullets(a.outOfScope)}` : ''}
    <h3>Existing coverage assessed by the analysis</h3>
    ${a.existingCoverage.length ? table(['ADO case', 'Title', 'Relationship', 'Assessment'], a.existingCoverage.map((c) => [esc(c.testCaseId), esc(c.title), esc(c.relationship), esc(c.assessment)]), { widths: ['11%', '27%', '20%', '42%'] }) : '<p class="muted">No existing coverage was assessed.</p>'}`);
  return `${h2('story', '1. Story and requirement analysis', { page: true })}${story}${analysis}`;
}

function coverageSection(m: ReportModel): string {
  return `${h2('coverage', '2. Requirement coverage and traceability')}${section(m.coverage, ({ value: c }) => {
    const totals = Object.entries(c.totals).map(([k, v]) => `${esc(v)} ${esc(k)}`).join(' · ');
    return `<p>Recorded coverage, rules version ${esc(c.rulesVersion)}: ${totals}. Classifications are shown as recorded at generation; they are not recalculated, and supplementary resources never count as coverage.</p>
      ${table(['Target', 'Description', 'Status', 'Linked cases', 'Existing ADO cases', 'Reason / review'], c.rows.map((r) => [
        `<span class="mono">${esc(r.targetId)}</span><div class="muted small">${esc(r.kind)}</div>`, esc(r.text), badge(r.status ?? 'unassessed', statusClass(r.status ?? 'unassessed')),
        `${list(r.generatedCaseIds)}${r.confirmedCaseIds.length ? `<div class="small">confirmed: ${list(r.confirmedCaseIds)}</div>` : ''}${r.assumptionCaseIds.length ? `<div class="small">assumption: ${list(r.assumptionCaseIds)}</div>` : ''}${r.blockedCaseIds.length ? `<div class="small">blocked: ${list(r.blockedCaseIds)}</div>` : ''}`,
        list(r.existingTestCaseIds), `${t(r.reason, '')}${r.reviewStatus ? `<div class="small">Independent review: ${esc(r.reviewStatus)}${r.reviewComment ? ` — ${esc(r.reviewComment)}` : ''}</div>` : ''}`,
      ]), { widths: ['13%', '28%', '11%', '15%', '10%', '23%'] })}
      ${c.note ? `<p class="small muted">${esc(c.note)}</p>` : ''}`;
  })}`;
}

const resourceRows = (xs: ResourceEntryPart[]) => xs.map((r) => [`<span class="mono">${esc(r.resourceId)}</span> r${esc(r.revision)}`, esc(r.type), esc(r.title), list(r.stages), esc(r.source)]);
function resourcesSection(m: ReportModel): string {
  const r = m.resources;
  const head = ['Resource', 'Type', 'Title', 'Stages', 'Source and provenance'];
  const widths = ['14%', '13%', '25%', '16%', '32%'];
  return `${h2('resources', '3. Supplementary resource provenance')}
    <p class="small">Supplementary resources are reviewed human context, never evidence of coverage. Their content is not reproduced in this report; only accepted, frozen revisions are listed.</p>
    <h3>Generation run snapshot</h3>
    ${r.run ? `<p class="small">Digest <span class="mono">${esc(r.run.digest)}</span>. ${esc(r.runNote)}</p>${table(head, resourceRows(r.run.entries), { widths })}${r.run.excluded.length ? `<p class="small">Excluded: ${r.run.excluded.map((x) => `${esc(x.resourceId)} r${esc(x.revision)} (${esc(x.reason)})`).join('; ')}</p>` : ''}` : `<p class="muted">${esc(r.runNote)}</p>`}
    <h3>Execution plan resource context</h3>
    ${r.plan ? `<p class="small">Digest <span class="mono">${esc(r.plan.digest)}</span>.</p><p><strong>Inherited from the run snapshot</strong></p>${table(head, resourceRows(r.plan.inherited), { widths })}<p><strong>Additional execution-planning resources</strong></p>${table(head, resourceRows(r.plan.additional), { widths })}` : `<p class="muted">${m.scope.executionId ? 'The selected execution plan recorded no resource context.' : 'No execution plan selected.'}</p>`}
    <h3>Registered project knowledge and recorded inputs</h3>
    ${r.knowledge.length ? table(['Input', 'Reference'], r.knowledge.map((k) => [esc(k.label), `<span class="mono">${esc(k.reference)}</span>`]), { widths: ['40%', '60%'] }) : '<p class="muted">None recorded for the selected scope.</p>'}`;
}

function designSection(m: ReportModel): string {
  return `${h2('design', '4. Test design summary', { page: true })}${section(m.design, ({ value: d }) => `
    <p class="small">${esc(d.workspaceNote)} Review state, approval and publication are the current recorded states; the execution column shows the selected attempt only.</p>
    ${table(['Case', 'Title', 'Disposition', 'Requirements', 'Review state', 'Approved rev.', 'Publication', 'ADO case', 'Selected attempt'], d.cases.map((c) => [
      `<span class="mono">${esc(c.localCaseId)}</span>`, esc(c.title), esc(c.disposition), list([...c.requirementIds, ...c.scenarioIds]), badge(c.reviewState, statusClass(c.reviewState)),
      t(c.approvedRevision), badge(c.publication, statusClass(c.publication)), t(c.adoTestCaseId), c.executionOutcome ? outcome(c.executionOutcome) : '<span class="muted">not in attempt</span>',
    ]), { widths: ['8%', '22%', '9%', '13%', '11%', '7%', '12%', '8%', '10%'] })}
    ${d.notes.length ? `<h3>Design notes</h3>${bullets(d.notes)}` : ''}`)}`;
}

function caseDetail(c: DesignCasePart): string {
  const steps = c.steps.length
    ? table(['#', 'Action', 'Expected result'], c.steps.map((s, i) => [esc(i + 1), esc(s.action), t(s.expected, '(setup step)')]), { widths: ['6%', '47%', '47%'] })
    : `<p class="muted">${c.disposition === 'reuse' ? 'Existing ADO steps are referenced; they were not materialized in the recorded local design.' : 'No steps recorded.'}</p>`;
  return `<div class="case">
    <h3><span class="mono">${esc(c.localCaseId)}</span> ${esc(c.title)}</h3>
    <p class="small muted">Presented: ${esc(c.presented)}. Priority ${esc(c.priority)} · ${esc(c.disposition)}${c.existingTestCaseIds.length ? ` (existing ${list(c.existingTestCaseIds)})` : ''}.</p>
    ${kv([['Objective', esc(c.objective)], ['Requirements and scenarios', list([...c.requirementIds, ...c.scenarioIds])], ['Preconditions', c.preconditions.length ? bullets(c.preconditions) : '<span class="muted">None</span>'],
      ['Test data', c.testData.length ? c.testData.map((d) => `<div><strong>${esc(d.name)}</strong> (${esc(d.source)}): ${esc(d.description)}${d.value ? ` — ${esc(d.value)}` : ' — value recorded, not exported'}</div>`).join('') : '<span class="muted">None</span>'],
      ['Assumptions', c.assumptions.length ? bullets(c.assumptions) : '<span class="muted">None</span>'], ['Blockers', c.blockers.length ? bullets(c.blockers) : '<span class="muted">None</span>'],
      ...(c.feasibilityNotes ? [['Feasibility', esc(c.feasibilityNotes)] as [string, string]] : [])])}
    ${steps}
  </div>`;
}

function detailedCases(m: ReportModel): string {
  return `${h2('cases', '5. Detailed test cases', { page: true })}${section(m.design, ({ value: d }) => d.cases.map(caseDetail).join(''))}`;
}

const findingRows = (fs: FindingPart[]) => fs.map((f) => [`<span class="mono">${esc(f.id)}</span>`, badge(f.severity, statusClass(f.severity)), esc(f.kind), list([...f.cases, ...f.targets]), `${esc(f.description)}${f.correction ? `<div class="small">Proposed correction: ${esc(f.correction)}</div>` : ''}`, esc(f.decision)]);
function reviewSection(m: ReportModel): string {
  return `${h2('review', '6. Independent review', { page: true })}${section(m.review, ({ value: r }) => {
    const n = (s: string) => r.findings.filter((f) => f.severity === s).length;
    return `<p>Recorded review status: ${esc(r.status)} · ${n('major')} major, ${n('minor')} minor, ${n('info')} informational findings. The independent review findings are shown as originally recorded; the last column is the subsequent human decision.</p>
      ${para(r.summary)}
      ${table(['Finding', 'Severity', 'Kind', 'Affects', 'Description', 'Human decision'], findingRows(r.findings), { widths: ['9%', '9%', '13%', '13%', '36%', '20%'] })}
      ${r.workspaceFindings.length ? `<h3>Findings recorded later in the review workspace</h3>${table(['Finding', 'Severity', 'Kind', 'Affects', 'Description', 'Human decision'], findingRows(r.workspaceFindings), { widths: ['11%', '9%', '13%', '13%', '34%', '20%'] })}` : ''}
      <h3>Residual limitations stated by the review</h3>${bullets(r.residualLimitations)}`;
  })}`;
}

function publicationSection(m: ReportModel): string {
  return `${h2('publication', '7. Test case publication')}${section(m.publications, ({ value: ps }) => `
    <p class="small">Each publication record is listed separately. Proposed writes of a preview or an unapplied approval are not completed writes.</p>
    ${ps.map((p) => `<div class="keep">
      <h3><span class="mono">${esc(p.publicationId)}</span> ${badge(p.status, statusClass(p.status))}</h3>
      ${kv([['Created', esc(fmtTime(p.createdAt))], ['Destination', esc(p.destination)], ['Suite', esc(p.suite)], ['Configurations', list(p.configurations)], ...(p.issues.length ? [['Issues', bullets(p.issues)] as [string, string]] : [])])}
      ${table(['Case', 'Action', 'Disposition', 'ADO case', 'Outcome', 'Verification', 'Test points', 'Story link'], p.cases.map((c) => [`<span class="mono">${esc(c.localCaseId)}</span>`, esc(c.action), esc(c.disposition), list(c.adoTestCaseIds), badge(c.outcome, statusClass(c.outcome)), esc(c.verification), list(c.testPointIds), esc(c.link)]), { widths: ['9%', '10%', '11%', '11%', '17%', '12%', '12%', '18%'] })}
    </div>`).join('')}`)}`;
}

function historyTable(e: ExecutionPart): string {
  return table(['Attempt', 'Retry of', 'Status', 'Started', 'Duration', 'Plan rev.', 'Cases', 'Outcomes'], e.history.map((h) => [
    `<span class="mono">${esc(h.attemptId)}</span>${h.selected ? ' <span class="badge sel">selected</span>' : ''}`, t(h.retryOf), esc(h.status), esc(fmtTime(h.startedAt)), esc(fmtMs(h.durationMs)), esc(h.planRevision), esc(h.cases),
    h.outcomes.map((o) => `${esc(o.localCaseId)} ${outcome(o.outcome)}`).join('<br>'),
  ]), { widths: ['13%', '9%', '11%', '19%', '10%', '8%', '7%', '23%'], cls: 'history' });
}

function executionSection(m: ReportModel): string {
  return `${h2('execution', '8. Functional execution', { page: true })}${section(m.execution, ({ value: e }) => {
    const s = e.selected;
    const summary = s ? `${kv([
      ['Execution plan', `<span class="mono">${esc(e.executionId)}</span> (current revision ${esc(e.planRevision)}, ${esc(e.plannedCases)} planned case(s))`],
      ['Attempt', `<span class="mono">${esc(s.attemptId)}</span>${s.retryOf ? ` · retry of ${esc(s.retryOf)}` : ''} · ${esc(s.status)}`],
      ['Plan revision used', `${esc(s.planRevision)}. ${esc(s.planRevisionNote)}`],
      ['Application and environment', `${list(e.applications)} · ${esc(s.environment)} · ${esc(s.browser)}`],
      ['Started / ended', `${esc(fmtTime(s.startedAt))} – ${esc(fmtTime(s.endedAt))} (${esc(fmtMs(s.durationMs))})`],
      ['Outcome counts (this attempt only)', ['Passed', 'Failed', 'Blocked', 'NotAutomatable', 'NotExecuted'].map((o) => `${esc(s.counts[o] ?? 0)} ${esc(o)}`).join(' · ')],
      ...(s.supplied.length ? [['Supplied test data (this attempt only, masked)', bullets(s.supplied.map((x) => `${x.name}: ${x.kind} ${x.masked} (${x.localCaseIds.join(', ')})`))] as [string, string]] : []),
      ...(s.blockers.length ? [['Attempt blockers', bullets(s.blockers)] as [string, string]] : []), ...(s.error ? [['Error', esc(s.error)] as [string, string]] : []),
    ])}
      ${table(['Case', 'Title', 'Outcome', 'ADO case', 'Test point', 'Duration'], s.cases.map((c) => [`<span class="mono">${esc(c.localCaseId)}</span>`, esc(c.title), outcome(c.outcome), list(c.adoTestCaseIds), list(c.testPointIds), esc(fmtMs(c.durationMs))]), { widths: ['10%', '42%', '13%', '12%', '12%', '11%'] })}`
      : '<div class="notice"><strong>No attempt selected.</strong> Execution outcomes are not summarized; the attempt history of the plan is listed below.</div>';
    return `${summary}
      <h3>Execution history of plan ${esc(e.executionId)}</h3>
      <p class="small">Each row is a separate attempt. A retry repeats cases of an earlier attempt: they are not additional distinct cases, and earlier attempts never change the selected attempt's counts.</p>
      ${e.history.length ? historyTable(e) : '<p class="muted">Not executed: the plan has no attempts.</p>'}
      ${e.amendments.length ? `<h3>Amendments</h3>${table(['Amendment', 'Case', 'Status', 'Proposal'], e.amendments.map((a) => [`<span class="mono">${esc(a.amendmentId)}</span>`, esc(a.localCaseId), esc(a.status), esc(a.summary)]), { widths: ['14%', '10%', '24%', '52%'] })}` : ''}
      ${e.otherPlans.length ? `<p class="small muted">Other execution plans of this run, not included: ${e.otherPlans.map((p) => `${esc(p.executionId)} (revision ${esc(p.revision ?? '?')}, ${esc(p.environment ?? '?')}, ${esc(p.cases)} case(s))`).join('; ')}.</p>` : ''}`;
  })}`;
}

const assertionRows = (xs: AssertionPart[]) => xs.map((a) => [`<span class="mono">${esc(a.assertionId)}</span>`, `${esc(a.description)}<div class="small">Expected: ${esc(a.expected)}</div><div class="small muted">Method: ${esc(a.method)}</div>`, `${badge(a.status, statusClass(a.status))}${a.reportedStatus ? `<div class="small">session reported ${esc(a.reportedStatus)}</div>` : ''}`, `${t(a.actual, 'Not recorded')}${a.note ? `<div class="small muted">${esc(a.note)}</div>` : ''}`, list(a.evidenceIds)]);
function executedCase(c: ExecutedCasePart): string {
  return `<div class="case">
    <h3><span class="mono">${esc(c.localCaseId)}</span> ${esc(c.title)} ${outcome(c.outcome)}</h3>
    ${kv([
      ['ADO mapping', `case ${list(c.adoTestCaseIds)} · test point ${list(c.testPointIds)} · configuration ${list(c.configurationIds, 'not recorded in the result')}`],
      ['Executed revisions', `test case revision ${esc(c.testCaseRevision)} · plan entry revision ${esc(c.entryRevision)}`],
      ['Timing', `${esc(fmtTime(c.startedAt))} – ${esc(fmtTime(c.endedAt))} (${esc(fmtMs(c.durationMs))})`],
      ['Outcome reasons', c.reasons.length ? bullets(c.reasons) : '<span class="muted">None recorded</span>'],
      ['Recorded side effects', c.sideEffects.length ? `${bullets(c.sideEffects)}<div class="small muted">from ${esc(c.sideEffectsSource)}</div>` : `<span class="muted">None (${esc(c.sideEffectsSource)})</span>`],
      ['Data-changing interactions', c.writes.length ? c.writes.map((w) => `${esc(w.actionId)}: ${esc(w.state)}`).join(', ') : '<span class="muted">None recorded by the gateway</span>'],
      ['Test data', c.testData.length ? c.testData.map((d) => `${esc(d.name)} (${d.found ? 'found' : 'not found'})`).join('; ') : '<span class="muted">None</span>'],
      ...(c.amendmentIds.length ? [['Amendments', list(c.amendmentIds)] as [string, string]] : []),
      ...(c.session ? [['Session', `${t(c.session.model)} · ${esc(c.session.turns ?? '—')} turns · ${esc(c.session.gatewayCalls)} gateway calls · ${esc(c.session.denials)} denials · ${esc(fmtUsd(c.session.costUsd))} (Claude CLI estimate)`] as [string, string]] : []),
    ])}
    <h4>Actions</h4>
    ${table(['Action', 'Kind', 'Description', 'Status', 'Write', 'Note', 'Evidence'], c.steps.map((s) => [`<span class="mono">${esc(s.actionId)}</span>`, esc(s.kind), esc(s.description), badge(s.status, statusClass(s.status)), esc(s.write), t(s.note, ''), list(s.evidenceIds)]), { widths: ['12%', '14%', '25%', '11%', '8%', '16%', '14%'] })}
    <h4>Assertions</h4>
    ${table(['Assertion', 'Expected behaviour', 'Status', 'Recorded observation', 'Evidence'], assertionRows(c.assertions), { widths: ['12%', '32%', '14%', '28%', '14%'] })}
    ${c.failure ? `<div class="notice bad"><strong>Failure observation (${esc(c.failure.assertionId)}).</strong> Expected: ${esc(c.failure.expected)}. Observed: ${esc(c.failure.actual)}. No defect is created by Gatekeeper.</div>` : ''}
    ${c.limitations.length ? `<h4>Limitations</h4>${bullets(c.limitations)}` : ''}
    ${c.errors.length ? `<h4>Errors</h4>${bullets(c.errors)}` : ''}
  </div>`;
}

function detailedExecution(m: ReportModel): string {
  if (m.execution.state !== 'available' || !m.execution.value.selected) {
    return `${h2('results', '9. Detailed execution results')}${notice({ state: m.execution.state === 'not-performed' ? 'not-performed' : 'not-available', note: m.execution.state === 'not-performed' ? 'Not performed: no functional execution is possible for this run.' : 'No execution attempt was selected for this report, so no case results or evidence are included.' })}`;
  }
  const s = m.execution.value.selected;
  return `${h2('results', `9. Detailed execution results (${s.attemptId})`, { page: true })}
    <p class="small">Taken from the recorded results of attempt ${esc(s.attemptId)}. Outcomes are the persisted final outcomes; evidence is not reinterpreted.</p>
    ${s.cases.map(executedCase).join('')}
    <h3>Execution evidence (${esc(s.attemptId)})</h3>
    <p class="small">Evidence is referenced, not reproduced: sanitized snapshots stay in the local evidence store and are not embedded.</p>
    ${table(['Evidence', 'Type', 'Action', 'Assertions', 'Note'], s.evidence.map((e) => [`<span class="mono">${esc(e.evidenceId)}</span>`, esc(e.type), t(e.actionId), list(e.assertionIds), t(e.note, '')]), { widths: ['16%', '12%', '15%', '17%', '40%'] })}`;
}

function resultPublicationSection(m: ReportModel): string {
  return `${h2('ado-results', '10. Azure DevOps result publication')}${section(m.resultPublications, ({ value, note }) => `
    <p class="small">${esc(note)} Only items recorded as published-verified or already-matching are verified ADO outcomes.</p>
    ${value.map((r) => `<div class="keep">
      <h3><span class="mono">${esc(r.publicationId)}</span> ${badge(r.status, statusClass(r.status))}</h3>
      ${kv([['Attempt', esc(r.attemptId)], ['Destination', esc(r.destination)], ['Published', `${esc(fmtTime(r.startedAt))} – ${esc(fmtTime(r.endedAt))}`], ['Override of a newer attempt', r.overrideNewer ? 'yes (recorded decision)' : 'no']])}
      ${table(['Case', 'Local outcome', 'ADO case', 'Test point', 'Config', 'Before', 'Proposed', 'Verified', 'Test run / result', 'Status'], r.items.map((i) => [
        `<span class="mono">${esc(i.localCaseId)}</span>`, outcome(i.executionOutcome), t(i.adoTestCaseId), t(i.testPointId), t(i.configurationId), t(i.previousOutcome), t(i.proposedOutcome, 'no write'), t(i.observedOutcome),
        i.testRunId ? `${esc(i.testRunId)}${i.testResultId ? ` / ${esc(i.testResultId)}` : ''}` : '<span class="muted">—</span>', `${badge(i.status, statusClass(i.status))}${i.reason ? `<div class="small">${esc(i.reason)}</div>` : ''}`,
      ]), { widths: ['8%', '10%', '8%', '8%', '7%', '11%', '9%', '8%', '11%', '20%'] })}
    </div>`).join('')}`)}`;
}

function limitationsSection(m: ReportModel): string {
  return `${h2('limitations', '11. Blockers and limitations', { page: true })}
    <p class="small">Recorded observations only. No failure classification is made, no defect is searched for or created, and no Azure DevOps bug is implied.</p>
    ${m.limitations.length ? m.limitations.map((l) => `<h3>${esc(l.category)}</h3>${bullets(l.items)}`).join('') : '<p class="muted">None recorded.</p>'}`;
}

function appendix(m: ReportModel): string {
  const rows = m.runtime.rows.map((r) => [esc(r.stage), t(r.model), esc(fmtMs(r.durationMs)), t(r.sessions), esc(fmtUsd(r.costUsd)), esc(r.source)]);
  return `${h2('appendix', 'Appendix A. Runtime and cost')}
    <p class="small">Recorded values only; missing values are not estimated. Costs are Claude CLI estimates, not verified subscription charges.</p>
    ${table(['Stage', 'Model', 'Duration', 'Sessions', 'CLI estimate', 'Source'], rows, { widths: ['30%', '18%', '12%', '9%', '12%', '19%'] })}
    ${m.runtime.recordedRunTotalUsd !== null ? `<p class="small">Recorded generation-run total (analysis, generation and review sessions above; not added again): ${esc(fmtUsd(m.runtime.recordedRunTotalUsd))}.</p>` : ''}
    <h2 id="provenance">Appendix B. Report provenance</h2>
    ${kv([['Report ID', `<span class="mono">${esc(m.reportId)}</span>`], ['Generated', esc(fmtTime(m.generatedAt))], ['Product', esc(`${m.product.name} ${m.product.version}`)], ['Report model', esc(m.modelVersion)],
      ['Method', 'Deterministic assembly from validated local records; no Claude session, Azure DevOps request or application browser was used.']])}`;
}

const CSS = `
  @page { size: A4; }
  * { box-sizing: border-box; }
  html { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  body { font-family: "Segoe UI", "Helvetica Neue", Arial, "Noto Sans", sans-serif; font-size: 9.5pt; line-height: 1.38; color: #1f2933; margin: 0; overflow-wrap: anywhere; word-break: break-word; }
  h2 { font-size: 15pt; color: ${GREEN.dark}; border-bottom: 2px solid ${GREEN.accent}; padding-bottom: 3pt; margin: 18pt 0 8pt; break-after: avoid; page-break-after: avoid; }
  h2.page { break-before: page; page-break-before: always; margin-top: 0; }
  h3 { font-size: 11pt; color: ${GREEN.primary}; margin: 12pt 0 5pt; break-after: avoid; page-break-after: avoid; }
  h4 { font-size: 9.5pt; color: ${GREEN.dark}; margin: 8pt 0 4pt; break-after: avoid; }
  p { margin: 3pt 0 6pt; }
  ul { margin: 2pt 0 6pt 14pt; padding: 0; } li { margin: 1pt 0; }
  .text { white-space: pre-wrap; margin: 2pt 0 8pt; }
  .muted { color: #6b7280; } .small { font-size: 8.3pt; }
  .mono { font-family: Consolas, "Cascadia Mono", "Courier New", monospace; font-size: 8.6pt; }
  td .mono { font-size: 7.8pt; }
  table { width: 100%; border-collapse: collapse; margin: 4pt 0 10pt; table-layout: fixed; }
  thead { display: table-header-group; } tr { break-inside: avoid; page-break-inside: avoid; }
  th, td { border: 0.6pt solid #d4d9d1; padding: 3pt 4pt; vertical-align: top; text-align: left; }
  thead th { background: ${GREEN.tint}; color: ${GREEN.dark}; font-weight: 600; font-size: 8.6pt; }
  table.kv th { width: 26%; background: #fafbf8; color: #374151; font-weight: 600; }
  table.history tr:has(.sel) td { background: #fbfdf6; }
  .badge { display: inline-block; border-radius: 3pt; padding: 0 4pt; font-size: 8pt; font-weight: 600; border: 0.6pt solid; white-space: normal; max-width: 100%; overflow-wrap: normal; word-break: normal; }
  .badge.ok { color: ${GREEN.dark}; background: #eef6e0; border-color: #b9d98a; }
  .badge.bad { color: #9b1c1c; background: #fdecec; border-color: #f1b3b3; }
  .badge.warn { color: #8a4b08; background: #fff4e0; border-color: #f2cf8f; }
  .badge.neutral { color: #374151; background: #f3f4f6; border-color: #d1d5db; }
  .badge.sel { color: #ffffff; background: ${GREEN.primary}; border-color: ${GREEN.primary}; }
  .notice { border-left: 3pt solid ${GREEN.accent}; background: #f8faf5; padding: 5pt 8pt; margin: 6pt 0 10pt; }
  .notice.bad { border-left-color: #c53030; background: #fdf3f3; }
  .keep { break-inside: avoid-page; }
  .case { border-top: 1pt solid #e5e7eb; padding-top: 4pt; margin-top: 10pt; }
  .cover .brand { display: flex; align-items: center; gap: 10pt; padding-bottom: 8pt; border-bottom: 2pt solid ${GREEN.accent}; margin-bottom: 10pt; }
  .cover .brand .logo { height: 16mm; width: auto; }
  .cover .brand .bdesc { font-size: 10pt; color: ${GREEN.dark}; }
  .cover .title { font-size: 24pt; font-weight: 700; color: ${GREEN.dark}; margin: 6pt 0 2pt; }
  .cover .subtitle { font-size: 12pt; color: ${GREEN.primary}; margin-bottom: 10pt; }
  .tiles { display: grid; grid-template-columns: repeat(5, 1fr); gap: 5pt; margin: 4pt 0 8pt; }
  .tile { border: 0.8pt solid #d4d9d1; border-top: 2.5pt solid ${GREEN.accent}; padding: 4pt 5pt; break-inside: avoid; }
  .tile .tv { font-size: 15pt; font-weight: 700; color: ${GREEN.dark}; } .tile .tv .na { font-size: 10pt; color: #6b7280; font-weight: 600; }
  .tile .tl { font-size: 8.4pt; font-weight: 600; } .tile .tn { font-size: 7.4pt; color: #6b7280; }
  .assessment li { margin: 2pt 0; }
`;

/**
 * The complete print document (body only; header and footer are printed by the renderer on every page).
 * The logo (a data: URI of the unmodified Workspace asset) is embedded once, on the cover.
 */
export function renderReportHtml(m: ReportModel, logoDataUri: string | null = null): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'"><title>${esc(`${m.product.name} QA Assessment Report ${m.reportId}`)}</title><style>${CSS}</style></head><body>
    ${cover(m, logoDataUri)}${storySection(m)}${coverageSection(m)}${resourcesSection(m)}${designSection(m)}${detailedCases(m)}${reviewSection(m)}${publicationSection(m)}${executionSection(m)}${detailedExecution(m)}${resultPublicationSection(m)}${limitationsSection(m)}${appendix(m)}
  </body></html>`;
}

/**
 * Page header and footer (Chromium print templates, inline styles only). The running header carries no image:
 * Chromium embeds a template image again on every page, and the Workspace logo (2172 x 724 pixels) then adds
 * about 350 KB per page. A smaller derived copy would re-encode the asset, which R.7B.6 forbids without approval.
 */
export function headerFooter(m: ReportModel): { header: string; footer: string } {
  const f = 'font-family: Segoe UI, Arial, sans-serif; font-size: 7.5pt; color: #4b5563; width: 100%; margin: 0 14mm; display: flex; align-items: center; justify-content: space-between;';
  const id = `Story ${m.scope.storyId} · run ${m.scope.runId.slice(-6)}${m.scope.attemptId ? ` · ${m.scope.executionId?.slice(-6)} ${m.scope.attemptId}` : ''}`;
  const header = `<div style="${f} border-bottom: 0.8pt solid ${GREEN.accent}; padding-bottom: 2mm;">
    <div style="display:flex; align-items:center; gap: 2.5mm;"><span style="display:inline-block; width: 1.6mm; height: 4.5mm; background: ${GREEN.accent};"></span><span><strong style="color:${GREEN.dark}">${esc(m.product.name)}</strong> · ${esc(m.product.description)}</span></div>
    <div style="text-align:right;"><strong style="color:${GREEN.dark}">QA Assessment Report</strong><br>${esc(`Story ${m.scope.storyId}`)}</div></div>`;
  const footer = `<div style="${f} border-top: 0.6pt solid #d4d9d1; padding-top: 1.5mm;">
    <span>${esc(`${m.product.name} ${m.product.version} · ${id}`)}</span>
    <span>${esc(`Generated ${fmtTime(m.generatedAt)}`)} · Page <span class="pageNumber"></span> of <span class="totalPages"></span></span></div>`;
  return { header, footer };
}
