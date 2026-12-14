// Milestone 5: consolidated PDF reporting. Synthetic artifact roots only: the real collector, the HTML
// layout, the report service and (in the "PDF mechanism" block) the real local Chromium renderer, with the
// installed pdfjs-dist reading the result back. No Claude, no Azure DevOps, no application browser.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { FAKE_PAT } from '../../../utils/ado/__tests__/fakeAdo';
import { AdoClient } from '../../../utils/ado/adoClient';
import { TestManagementService } from '../../../utils/ado/testManagement';
import type { TestManagementConfig } from '../../../utils/ado/testManagementConfig';
import { inspectArtifacts } from '../../compatibility/inspect';
import { readDocument } from '../resources/documents/readers';
import { PublicationPlanner } from '../publish/plan';
import { RegistryStore } from '../publish/registry';
import { WorkspaceService } from '../publish/workspace';
import { collectReport, ReportError, scrubLocalPaths, type ReportScope } from '../report/collect';
import { headerFooter, renderReportHtml } from '../report/html';
import type { ReportModel } from '../report/model';
import { chromiumPdf } from '../report/pdf';
import { countPdfPages, REPORT_ID, ReportRecord, ReportService } from '../report/service';
import { attempt, caseResult, rpSetup, type RpEnv } from './fixtures/resultPublication';
import { fakeRenderer, reportSetup, writeRecordedCoverage, writeTwoAttempts } from './fixtures/report';
import { assumptionRunOptions } from './fixtures/design';
import { ReviewService } from '../review/service';
import { ACTOR, adoTargetsOf, newRepo, PublishFake, RUN_A, RUN_B, selectTarget, STORY, writeRun, type Json } from './fixtures/publishFakes';

const NOW = new Date('2026-12-09T20:30:00.000Z');
const PRODUCT = { name: 'Gatekeeper', description: 'Agentic Quality Assurance Framework', version: '0.1.0' };
const collect = (config: RpEnv['config'], scope: ReportScope): ReportModel => collectReport({ config, scope, reportId: 'Gatekeeper-1001-aaaaaa-20261209-203000', generatedAt: NOW.toISOString(), product: PRODUCT });
const metric = (m: ReportModel, label: string) => m.summary.metrics.find((x) => x.label === label);
const code = (c: string) => (e: unknown) => e instanceof ReportError && e.code === c;
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, ' ');
const scopeOf = (e: RpEnv, attemptId?: string): ReportScope => ({ storyId: STORY, runId: RUN_A, executionId: e.key.executionId, attemptId: attemptId ?? null });

/** Every file under a directory with its SHA-256 (to prove that sources are unchanged). */
function tree(dir: string, skip: (rel: string) => boolean = () => false): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      const f = path.join(d, n);
      const rel = path.relative(dir, f).split(path.sep).join('/');
      if (skip(rel)) continue;
      if (statSync(f).isDirectory()) walk(f);
      else out[rel] = createHash('sha256').update(readFileSync(f)).digest('hex');
    }
  };
  walk(dir);
  return out;
}

/** A generated design with one or two attempts of known outcomes. */
async function withAttempts(...sets: Array<{ id: string; outcomes: Array<[string, 'Passed' | 'Failed' | 'Blocked' | 'NotExecuted' | 'NotAutomatable']>; retryOf?: string }>): Promise<RpEnv> {
  const e = await rpSetup();
  writeRecordedCoverage(e);
  e.writeAttempts(sets.map((s) => ({ ...attempt(s.id, 'completed', s.outcomes.map(([c, o]) => caseResult(c, o))), retryOf: s.retryOf ?? null })));
  return e;
}

// ------------------------------------------------------------------ partial workflows (1–5)

describe('report: partial workflows', () => {
  it('1. a run that has not completed every stage (analysis only) has no report: reports need a completed generation run', () => {
    const { config } = newRepo();
    writeRun(config, RUN_A, { stage: 'analyze' });
    assert.throws(() => collect(config, { storyId: STORY, runId: RUN_A }), code('not-found'));
  });

  it('2. a generated design without a review workspace is reported as not reviewed', () => {
    const { config } = newRepo();
    writeRun(config, RUN_A);
    const m = collect(config, { storyId: STORY, runId: RUN_A });
    assert.equal(m.design.state, 'available');
    if (m.design.state !== 'available') return;
    assert.equal(m.design.value.workspace, null);
    assert.equal(metric(m, 'Approved test cases')!.value, null);
    assert.equal(metric(m, 'Approved test cases')!.note, 'Not reviewed');
    assert.equal(metric(m, 'Published test cases')!.value, 0);
    assert.ok(m.design.value.cases.every((c) => c.publication === 'not published'));
  });

  it('3. a reviewed design without publication shows approvals and no publication', async () => {
    const e = await rpSetup();
    e.writeRegistry([]);
    const m = collect(e.config, { storyId: STORY, runId: RUN_A });
    assert.equal(metric(m, 'Approved test cases')!.value, 5);
    assert.equal(metric(m, 'Published test cases')!.value, 0);
    assert.equal(m.publications.state, 'not-performed');
    assert.match(text(renderReportHtml(m)), /Not published|no publication record exists/);
  });

  it('4. published cases without execution: publication counts, execution not selected', async () => {
    const e = await rpSetup();
    const m = collect(e.config, { storyId: STORY, runId: RUN_A });
    assert.equal(metric(m, 'Published test cases')!.value, 3);
    assert.equal(m.execution.state, 'not-available');
    assert.match(m.execution.state === 'not-available' ? m.execution.note : '', /none was selected for this report/);
    for (const l of ['Passed', 'Failed', 'Blocked', 'Not executed']) assert.equal(metric(m, l)!.value, null, l);
  });

  it('5. a selected plan without attempts reports "no attempt has been executed"', async () => {
    const e = await rpSetup();
    const m = collect(e.config, { storyId: STORY, runId: RUN_A, executionId: e.key.executionId });
    assert.equal(m.execution.state, 'available');
    if (m.execution.state !== 'available') return;
    assert.equal(m.execution.value.history.length, 0);
    assert.equal(m.execution.value.selected, null);
    assert.ok(m.summary.assessment.some((s) => /no attempt has been executed/.test(s)));
    assert.equal(metric(m, 'Passed')!.note, 'No attempt selected');
  });
});

// ------------------------------------------------------------------ outcomes and history (6–12)

describe('report: execution outcomes and history', () => {
  for (const [n, outcome] of [[6, 'Passed'], [7, 'Failed'], [8, 'Blocked']] as const) {
    it(`${n}. a completed ${outcome} execution is counted from the selected attempt`, async () => {
      const e = await withAttempts({ id: 'X001', outcomes: [['TC-001', outcome], ['TC-002', outcome]] });
      const m = collect(e.config, scopeOf(e, 'X001'));
      assert.equal(metric(m, outcome)!.value, 2);
      for (const other of ['Passed', 'Failed', 'Blocked'].filter((o) => o !== outcome)) assert.equal(metric(m, other)!.value, 0, other);
      assert.match(text(renderReportHtml(m)), new RegExp(`2 ${outcome}`));
    });
  }

  it('9. mixed case outcomes are each shown with their own outcome', async () => {
    const e = await withAttempts({ id: 'X001', outcomes: [['TC-001', 'Passed'], ['TC-002', 'Failed'], ['TC-003', 'Blocked'], ['TC-004', 'NotExecuted'], ['TC-005', 'NotAutomatable']] });
    const m = collect(e.config, scopeOf(e, 'X001'));
    assert.deepEqual(['Passed', 'Failed', 'Blocked', 'Not executed', 'Not automatable'].map((l) => metric(m, l)!.value), [1, 1, 1, 1, 1]);
    assert.equal(m.execution.state === 'available' && m.execution.value.selected!.cases.map((c) => c.outcome).join(','), 'Passed,Failed,Blocked,NotExecuted,NotAutomatable');
  });

  it('10. multiple attempts keep their retry lineage', async () => {
    const e = await reportSetup();
    const m = collect(e.config, scopeOf(e, 'X002'));
    assert.equal(m.execution.state, 'available');
    if (m.execution.state !== 'available') return;
    assert.deepEqual(m.execution.value.history.map((h) => [h.attemptId, h.retryOf, h.selected]), [['X001', null, false], ['X002', 'X001', true]]);
    assert.match(text(renderReportHtml(m)), /X002 · retry of X001/);
    assert.ok(m.summary.assessment.some((s) => /X001 completed: 1 Failed, 1 Blocked, 1 Not executed; X002 completed, retry of X001: 2 Passed, 1 Failed/.test(s)));
  });

  it('11. the selected attempt determines the execution summary', async () => {
    const e = await reportSetup();
    const x1 = collect(e.config, scopeOf(e, 'X001'));
    const x2 = collect(e.config, scopeOf(e, 'X002'));
    assert.deepEqual(['Passed', 'Failed', 'Blocked', 'Not executed'].map((l) => metric(x1, l)!.value), [0, 1, 1, 1]);
    assert.deepEqual(['Passed', 'Failed', 'Blocked', 'Not executed'].map((l) => metric(x2, l)!.value), [2, 1, 0, 0]);
    assert.equal(x2.execution.state === 'available' && x2.execution.value.selected!.attemptId, 'X002');
  });

  it('12. historical attempts do not inflate the counts (two attempts of the same cases count once)', async () => {
    const e = await reportSetup();
    const m = collect(e.config, scopeOf(e, 'X002'));
    const counted = ['Passed', 'Failed', 'Blocked', 'Not executed'].reduce((n, l) => n + (metric(m, l)!.value ?? 0), 0);
    assert.equal(counted, 3, 'three cases in the selected attempt, not six across both attempts');
    assert.ok(m.summary.assessment.some((s) => /not added to the selected counts/.test(s)));
  });
});

// ------------------------------------------------------------------ publications (13–15)

function publicationHarness(env: RpEnv) {
  const fake = new PublishFake();
  const tmConfig: TestManagementConfig = { organization: 'ExampleOrg', project: 'ExampleProject', planId: 500, expectedPlanName: 'Example Test Plan', pat: FAKE_PAT, allowWrites: false };
  const client = new AdoClient({ organization: 'ExampleOrg', project: 'ExampleProject', pat: FAKE_PAT }, { fetch: fake.fetch as typeof fetch, sleep: async () => {} });
  const tm = new TestManagementService(client, tmConfig);
  const adoTargets = adoTargetsOf(env.config, client, env.ws, env.registry);
  return { planner: new PublicationPlanner({ config: env.config, tmConfig, adoTargets, client, tm, workspaces: env.ws, registry: env.registry }), adoTargets };
}

describe('report: publications', () => {
  it('13. result-publication records of the selected attempt are included with their recorded status', async () => {
    const e = await reportSetup();
    const s = e.svc();
    const p = await s.preview(e.key, 'X002');
    await s.apply(e.key, { attemptId: 'X002', actor: ACTOR, previewSha256: p.previewSha256 });
    const m = collect(e.config, scopeOf(e, 'X002'));
    assert.equal(m.resultPublications.state, 'available');
    if (m.resultPublications.state !== 'available') return;
    const items = m.resultPublications.value.flatMap((r) => r.items);
    assert.deepEqual(items.filter((i) => i.status === 'published-verified').map((i) => i.localCaseId).sort(), ['TC-001', 'TC-002', 'TC-003']);
    assert.equal(metric(m, 'ADO results published')!.value, 3);
    assert.match(text(renderReportHtml(m)), /recorded at the time of publication|not freshly verified|Not verified against current Azure DevOps/i);
    // Another attempt's report does not borrow X002's publication.
    const x1 = collect(e.config, scopeOf(e, 'X001'));
    assert.notEqual(x1.resultPublications.state, 'available');
  });

  it('14. a local Passed execution does not imply an ADO result publication', async () => {
    const e = await withAttempts({ id: 'X001', outcomes: [['TC-001', 'Passed']] });
    const m = collect(e.config, scopeOf(e, 'X001'));
    assert.equal(metric(m, 'Passed')!.value, 1);
    assert.equal(m.resultPublications.state, 'not-performed');
    assert.equal(metric(m, 'ADO results published')!.value, null);
    assert.equal(metric(m, 'ADO results published')!.note, 'Not published');
    assert.ok(m.summary.assessment.some((s) => /A local execution outcome is not an Azure DevOps result/.test(s)));
  });

  it('15. an unapplied publication plan is never shown as completed', async () => {
    const e = await rpSetup();
    e.writeRegistry([]);
    const { planner, adoTargets } = publicationHarness(e);
    await selectTarget(adoTargets, RUN_A);
    const plan = await planner.build({ storyId: STORY, runId: RUN_A, request: { suite: 503 }, actor: ACTOR });
    const m = collect(e.config, { storyId: STORY, runId: RUN_A });
    assert.equal(m.publications.state, 'available');
    if (m.publications.state !== 'available') return;
    assert.equal(m.publications.value.length, 1);
    assert.equal(m.publications.value[0].publicationId, plan.publicationId);
    assert.match(m.publications.value[0].status, /^preview \(not approved, not applied\)$/);
    assert.ok(m.publications.value[0].cases.every((c) => c.outcome === 'proposed (not applied)' && c.verification === 'not applied'));
    assert.equal(metric(m, 'Published test cases')!.value, 0);
    assert.doesNotMatch(text(renderReportHtml(m)), /applied: complete/);
  });
});

// ------------------------------------------------------------------ record validation (16–20)

describe('report: record validation and selection', () => {
  it('16. a failed review means no report; a missing evidence index is reported as not available', async () => {
    const { config } = newRepo();
    writeRun(config, RUN_A, { review: null });
    assert.throws(() => collect(config, { storyId: STORY, runId: RUN_A }), code('not-found'), 'a failed independent review means the run is not complete');
    const e = await rpSetup();
    e.writeAttempts([attempt('X001', 'completed', [caseResult('TC-001', 'Passed')])]);
    assert.equal(existsSync(path.join(e.dir, 'evidence-index.json')), false);
    const x = collect(e.config, scopeOf(e, 'X001'));
    assert.equal(x.execution.state === 'available' && x.execution.value.selected!.evidence.length, 0);
    assert.equal(x.coverage.state, 'available', 'coverage is recorded with the test generation output');
  });

  it('17. invalid required records are withheld or refused, never repaired', async () => {
    const { config } = newRepo();
    const dir = writeRun(config, RUN_A);
    const tc = path.join(dir, 'stages', 'test_generation', 'output.json');
    writeFileSync(tc, readFileSync(tc, 'utf8').replace('Synthetic case', 'Tampered case'));
    const before = readFileSync(tc, 'utf8');
    const m = collect(config, { storyId: STORY, runId: RUN_A });
    assert.equal(m.design.state, 'invalid');
    assert.ok(m.issues.length > 0, 'the tampered stage output is reported');
    assert.equal(readFileSync(tc, 'utf8'), before);
    const e = await reportSetup();
    writeFileSync(path.join(e.dir, 'execution-results.json'), '{"schemaVersion":"1.0"');
    assert.throws(() => collect(e.config, scopeOf(e, 'X002')), code('invalid-state'));
  });

  it('18. wrong-project artifacts are refused', () => {
    const { config } = newRepo();
    const dir = writeRun(config, RUN_A);
    const mf = path.join(dir, 'run.json');
    writeFileSync(mf, JSON.stringify({ ...JSON.parse(readFileSync(mf, 'utf8')), gatekeeperProject: 'sandbox' }));
    assert.throws(() => collect(config, { storyId: STORY, runId: RUN_A }), (e: unknown) => e instanceof ReportError && e.code === 'invalid-state' && /sandbox/.test(e.message));
  });

  it('19. a wrong run, plan or attempt is refused; a plan or results naming another run is refused', async () => {
    const e = await reportSetup();
    writeRun(e.config, RUN_B);
    assert.throws(() => collect(e.config, { storyId: STORY, runId: RUN_B, executionId: e.key.executionId }), code('not-found'));
    assert.throws(() => collect(e.config, scopeOf(e, 'X009')), code('not-found'));
    assert.throws(() => collect(e.config, { storyId: STORY, runId: '20260103T000000Z-cccccc' }), code('not-found'));
    assert.throws(() => collect(e.config, { storyId: STORY, runId: RUN_A, attemptId: 'X001' }), code('invalid-input'));
    const rf = path.join(e.dir, 'execution-results.json');
    writeFileSync(rf, readFileSync(rf, 'utf8').replace(`"generationRunId": "${RUN_A}"`, `"generationRunId": "${RUN_B}"`));
    assert.throws(() => collect(e.config, scopeOf(e, 'X002')), code('invalid-state'));
  });

  it('20. path traversal in any identifier is refused before anything is read or written', async () => {
    const e = await rpSetup();
    const svc = new ReportService({ config: e.config, render: fakeRenderer(), now: () => NOW });
    for (const scope of [
      { storyId: STORY, runId: '../../etc' },
      { storyId: STORY, runId: RUN_A, executionId: '../E20260101T000000Z-aaaaaa' },
      { storyId: STORY, runId: RUN_A, executionId: e.key.executionId, attemptId: '../X001' },
    ]) await assert.rejects(svc.generate(scope), code('invalid-input'), JSON.stringify(scope));
    await assert.rejects(svc.generate({ storyId: -1, runId: RUN_A }));
    assert.throws(() => svc.file(STORY, RUN_A, '../../manifest'), code('invalid-input'));
    assert.throws(() => svc.file(STORY, RUN_A, 'Gatekeeper-1001-aaaaaa-20261209-203000.pdf'), code('invalid-input'));
    assert.equal(existsSync(path.join(e.config.artifactRoot, String(STORY), RUN_A, 'reports')), false);
  });
});

// ------------------------------------------------------------------ sanitization (21)

describe('report: sanitization', () => {
  const SECRETISH = ['jane.doe@example.com', 'Bearer abcdefghijklmnopqrstuvwxyz012345', '0123456789abcdef0123456789abcdef01234567', 'C:\\Users\\jdoe\\secrets\\notes.txt', '\\\\fileserver\\share\\plan.docx', '/home/jdoe/notes.txt'];
  // The dossier root item of the synthetic run gets sensitive-looking text before the run is stored.
  const mutateRoot = (d: Json): void => {
    const root = d.items.find((i: Json) => i.id === STORY);
    root.title = `Widget for ${SECRETISH[0]}`;
    root.description = { raw: '<div>x</div>', text: `Contact ${SECRETISH[0]} with ${SECRETISH[1]}; token ${SECRETISH[2]}; files ${SECRETISH[3]} ${SECRETISH[4]} ${SECRETISH[5]}; see https://dev.azure.com/ExampleOrg/x` };
  };
  it('21. emails, tokens, local paths, test data values and reviewer identities never reach the report', async () => {
    const e = await rpSetup({}, { mutateDossier: (d) => mutateRoot(d) });
    const secretish = SECRETISH;
    writeTwoAttempts(e);

    const render = fakeRenderer();
    const r = await new ReportService({ config: e.config, render, now: () => NOW }).generate(scopeOf(e, 'X002'));
    const all = `${render.calls[0].html}\n${render.calls[0].header}\n${render.calls[0].footer}`;
    const plain = text(all);
    for (const s of secretish) assert.ok(!plain.includes(s), `leaked: ${s}`);
    assert.match(plain, /<email>/);
    assert.match(plain, /<local path>/);
    assert.match(plain, /https:\/\/dev\.azure\.com\/ExampleOrg\/x/, 'URLs are ticket content and stay');
    assert.ok(!plain.includes(ACTOR), 'reviewer and actor identities are omitted');
    assert.ok(!all.includes(e.root) && !all.includes(e.config.artifactRoot), 'no absolute artifact path');
    const rec = JSON.stringify(r.record);
    assert.ok(!rec.includes(e.root) && !rec.includes(ACTOR) && !rec.includes('@'), 'the provenance record holds relative paths and no identities');
    assert.ok(r.record.sources.every((s) => !path.isAbsolute(s.path) && !s.path.includes('..')));
  });

  it('scrubLocalPaths keeps URLs and replaces drive, UNC and profile paths', () => {
    assert.equal(scrubLocalPaths('see C:\\a\\b.txt and D:/x/y'), 'see <local path> and <local path>');
    assert.equal(scrubLocalPaths('\\\\srv\\share\\f.docx'), '<local path>');
    assert.equal(scrubLocalPaths('/Users/x/y and /home/z'), '<local path> and <local path>');
    assert.equal(scrubLocalPaths('https://dev.azure.com/o/p/_wiki/1 and http://h/home/x'), 'https://dev.azure.com/o/p/_wiki/1 and http://h/home/x');
  });
});

// ------------------------------------------------------------------ the PDF mechanism (22–25)

/** pdf.js text items with their page geometry (for wrapping and clipping checks). */
async function pdfItems(pdf: Buffer): Promise<Array<{ page: number; width: number; height: number; items: Array<{ str: string; x: number; y: number; w: number }> }>> {
  const lib = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const doc = await lib.getDocument({ data: new Uint8Array(pdf), disableFontFace: true, useSystemFonts: false, isOffscreenCanvasSupported: false, verbosity: 0 }).promise;
  const pages = [];
  for (let n = 1; n <= doc.numPages; n += 1) {
    const p = await doc.getPage(n);
    const v = p.getViewport({ scale: 1 });
    const c = await p.getTextContent();
    pages.push({ page: n, width: v.width, height: v.height, items: (c.items as Array<{ str?: string; transform: number[]; width: number }>).filter((i) => typeof i.str === 'string' && i.str.trim()).map((i) => ({ str: i.str!, x: i.transform[4], y: i.transform[5], w: i.width })) });
  }
  return pages;
}

describe('report: PDF mechanism (local headless Chromium)', () => {
  it('22–25. long text wraps inside the page, reports span several pages, the PDF is valid and its text is extractable', { timeout: 120_000 }, async () => {
    const e = await reportSetup();
    const base = collect(e.config, scopeOf(e, 'X002'));
    // Long, unbroken and many-row content to force wrapping and page breaks.
    const longWord = `LONGTOKEN${'x'.repeat(400)}END`;
    const m: ReportModel = JSON.parse(JSON.stringify(base));
    if (m.analysis.state !== 'available' || m.design.state !== 'available') throw new Error('fixture');
    m.analysis.value.requirements.push(...Array.from({ length: 80 }, (_, i) => ({ id: `REQ-${String(100 + i)}`, text: `Requirement ${i}: ${'The widget shows readable text in every supported layout and keeps the existing behaviour. '.repeat(3)}`, classification: 'explicit', scope: 'in', scenarioIds: [] })));
    m.analysis.value.requirements[0].text = `Unbroken value ${longWord}`;
    const html = renderReportHtml(m, null);
    const { header, footer } = headerFooter(m);
    const pdf = await chromiumPdf({ html, header, footer });

    // 24: nonempty and structurally a PDF.
    assert.ok(pdf.length > 10_000);
    assert.equal(pdf.subarray(0, 5).toString('latin1'), '%PDF-');
    assert.match(pdf.subarray(-1024).toString('latin1'), /%%EOF\s*$/);
    const pages = await pdfItems(pdf);
    // 23: several pages, counted the same way the service records them.
    assert.ok(pages.length >= 8, `pages: ${pages.length}`);
    assert.equal(countPdfPages(pdf), pages.length);
    // 22: nothing runs past the right page edge (text wraps; overflow-wrap breaks the unbroken token).
    for (const p of pages) for (const i of p.items) assert.ok(i.x >= 0 && i.x + i.w <= p.width + 0.5, `page ${p.page} item "${i.str.slice(0, 30)}" at ${i.x}+${i.w} > ${p.width}`);
    const joined = pages.map((p) => p.items.map((i) => i.str).join('')).join('');
    assert.ok(joined.includes('LONGTOKEN') && joined.includes('END'));
    // 25: expected text is extractable through the project's own PDF reader; page numbers are consistent.
    const reading = await readDocument(pdf, 'report.pdf');
    for (const s of ['QA Assessment Report', 'Agentic Quality Assurance Framework', 'Detailed execution results (X002)', 'Execution history', 'Appendix B. Report provenance', 'Synthetic case TC-001']) assert.ok(reading.text.includes(s), s);
    for (let n = 1; n <= pages.length; n += 1) assert.ok(reading.text.includes(`Page ${n} of ${pages.length}`), `footer page ${n}`);
    // No empty pages: every page carries body text besides the running header and footer.
    for (const p of pages) assert.ok(p.items.length > 6, `page ${p.page} looks empty`);
  });

  it('renders the service report with the logo once on the cover, offline, and records its real page count and hash', { timeout: 120_000 }, async () => {
    const e = await reportSetup();
    const r = await new ReportService({ config: e.config, now: () => NOW }).generate(scopeOf(e, 'X002'));
    const pdf = readFileSync(r.file);
    assert.equal(r.record.sha256, createHash('sha256').update(pdf).digest('hex'));
    assert.equal(r.record.pages, (await pdfItems(pdf)).length);
    // One embedded picture, the cover logo: Chromium stores its alpha channel as a second image (/SMask).
    const images = (pdf.toString('latin1').match(/\/Subtype\s*\/Image/g) ?? []).length;
    const masks = (pdf.toString('latin1').match(/\/SMask\s+\d+\s+0\s+R/g) ?? []).length;
    assert.equal(images - masks, 1, `images ${images}, masks ${masks}`);
    assert.ok(r.record.bytes < 2_000_000, `size ${r.record.bytes}`);
  });
});

// ------------------------------------------------------------------ isolation, preservation, no overwrite (26–29)

describe('report: isolation and storage', () => {
  it('26–27. generation needs no Claude session and makes no network request (no Azure DevOps)', async () => {
    const e = await reportSetup();
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const cp = require('node:child_process') as Record<string, unknown>;
    const saved = { spawn: cp.spawn, execFile: cp.execFile, fork: cp.fork, fetch: globalThis.fetch };
    const used: string[] = [];
    for (const k of ['spawn', 'execFile', 'fork'] as const) cp[k] = () => { used.push(k); throw new Error(`${k} must not be used`); };
    globalThis.fetch = (async () => { used.push('fetch'); throw new Error('fetch must not be used'); }) as typeof fetch;
    try {
      await new ReportService({ config: e.config, render: fakeRenderer(), now: () => NOW }).generate(scopeOf(e, 'X002'));
    } finally {
      Object.assign(cp, { spawn: saved.spawn, execFile: saved.execFile, fork: saved.fork });
      globalThis.fetch = saved.fetch;
    }
    assert.deepEqual(used, []);
    // Statically: the report modules import no Claude runtime, ADO client or MCP code.
    const dir = path.resolve(__dirname, '..', 'report');
    for (const f of readdirSync(dir)) {
      const src = readFileSync(path.join(dir, f), 'utf8');
      assert.doesNotMatch(src, /runtime\/claude|utils\/ado|mcpWriter|mcpClient|adoClient|testManagement/, f);
    }
  });

  it('28. source artifacts remain unchanged; only the reports folder is added', async () => {
    const e = await reportSetup();
    const story = path.join(e.config.artifactRoot, String(STORY));
    const before = tree(story);
    const r = await new ReportService({ config: e.config, render: fakeRenderer(), now: () => NOW }).generate(scopeOf(e, 'X002'));
    const after = tree(story);
    const added = Object.keys(after).filter((k) => !(k in before));
    assert.deepEqual(added.sort(), [`${RUN_A}/reports/${r.record.reportId}.json`, `${RUN_A}/reports/${r.record.reportId}.pdf`]);
    for (const [k, v] of Object.entries(before)) assert.equal(after[k], v, k);
    // The record's source hashes are the files as read.
    for (const s of r.record.sources) assert.equal(s.sha256, createHash('sha256').update(readFileSync(path.join(e.config.artifactRoot, ...s.path.split('/')), 'utf8'), 'utf8').digest('hex'), s.path);
    assert.ok(r.record.sources.some((s) => s.path.endsWith('execution-results.json')));
  });

  it('29. reports are never overwritten: the same second gets a suffix, and a stored report is write-once', async () => {
    const e = await reportSetup();
    const svc = new ReportService({ config: e.config, render: fakeRenderer(), now: () => NOW });
    const a = await svc.generate(scopeOf(e, 'X002'));
    const b = await svc.generate(scopeOf(e, 'X002'));
    const c = await svc.generate({ storyId: STORY, runId: RUN_A });
    assert.equal(a.record.reportId, 'Gatekeeper-1001-aaaaaa-X002-20261209-203000');
    assert.equal(b.record.reportId, 'Gatekeeper-1001-aaaaaa-X002-20261209-203000-2');
    assert.equal(c.record.reportId, 'Gatekeeper-1001-aaaaaa-20261209-203000');
    for (const r of [a, b, c]) { assert.match(r.record.reportId, REPORT_ID); assert.ok(ReportRecord.safeParse(JSON.parse(readFileSync(r.file.replace(/\.pdf$/, '.json'), 'utf8'))).success); }
    assert.equal(readFileSync(a.file).toString('latin1').includes('%PDF-'), true);
    const list = svc.list(STORY, RUN_A);
    assert.equal(list.length, 3);
    assert.ok(list.every((x) => x.valid));
    // A modified PDF is listed as invalid and never served; nothing is repaired.
    writeFileSync(a.file, Buffer.concat([readFileSync(a.file), Buffer.from('x')]));
    const bad = svc.list(STORY, RUN_A).find((x) => x.record.reportId === a.record.reportId)!;
    assert.equal(bad.valid, false);
    assert.throws(() => svc.file(STORY, RUN_A, a.record.reportId), code('invalid-state'));
    assert.equal(svc.file(STORY, RUN_A, b.record.reportId).record.reportId, b.record.reportId);
    // A renderer failure stores nothing.
    const failing = new ReportService({ config: e.config, render: async () => Buffer.from('not a pdf'), now: () => new Date('2026-12-09T21:00:00.000Z') });
    await assert.rejects(failing.generate(scopeOf(e, 'X002')), code('invalid-state'));
    assert.equal(readdirSync(path.dirname(a.file)).filter((f) => f.includes('210000')).length, 0);
  });

  it('the artifact inspector recognizes report records read-only and flags a modified PDF', async () => {
    const e = await reportSetup();
    const svc = new ReportService({ config: e.config, render: fakeRenderer(), now: () => NOW });
    const r = await svc.generate(scopeOf(e, 'X002'));
    const opts = { repoRoot: e.root, artifactRoot: e.config.artifactRoot, authorizedReviewers: [ACTOR], product: { name: PRODUCT.name, version: PRODUCT.version }, project: e.config.project };
    const ok = inspectArtifacts(opts);
    assert.ok(ok.findings.some((f) => f.artifactType === 'qa-report' && f.status === 'PASS'));
    assert.ok(!ok.findings.some((f) => f.artifactType === 'qa-report' && f.status === 'FAIL'));
    const before = tree(path.dirname(r.file));
    writeFileSync(r.file, Buffer.concat([readFileSync(r.file), Buffer.from('x')]));
    const changed = tree(path.dirname(r.file));
    const bad = inspectArtifacts(opts);
    assert.ok(bad.findings.some((f) => f.artifactType === 'qa-report' && f.status === 'FAIL' && /does not match its recorded SHA-256/.test(f.explanation)));
    assert.deepEqual(tree(path.dirname(r.file)), changed, 'the inspector wrote nothing');
    assert.notDeepEqual(before, changed);
  });
});

describe('report: assumption answers recorded in Review', () => {
  it('lists each case\'s assumptions with their answer state in the existing Assumptions section, and still reports when Review cannot be read', async () => {
    const { config } = newRepo();
    writeRun(config, RUN_A, assumptionRunOptions());
    const review = new ReviewService(config, { assertRunUsable: () => {}, readWorkspace: () => null });
    await review.answerGap(STORY, RUN_A, { actor: ACTOR, expectedRevision: 0, gapId: 'GAP-A-02', answer: 'Yes, from the main navigation.' });
    const before = tree(config.artifactRoot);
    const m = collect(config, { storyId: STORY, runId: RUN_A });
    assert.deepEqual(tree(config.artifactRoot), before, 'collecting writes nothing');
    assert.equal(m.design.state, 'available');
    if (m.design.state !== 'available') return;
    const of = (id: string) => m.design.state === 'available' ? m.design.value.cases.find((c) => c.localCaseId === id)!.assumptions : [];
    assert.deepEqual(of('TC-001'), ['The widget page is reachable for a signed-in user. (Answer: Yes, from the main navigation.)', 'widgets RENDER   within two seconds. (Answer: Unanswered.)']);
    assert.deepEqual(of('TC-005'), ['The size threshold for a large widget is not stated. (Answer: No matching analysis assumption.)']);
    assert.deepEqual(of('TC-002'), []);
    assert.match(text(renderReportHtml(m)), /reachable for a signed-in user\. \(Answer: Yes, from the main navigation\.\)/);
    // A damaged Review record: the report is still produced, the assumptions are listed as written and the problem is named.
    writeFileSync(path.join(config.artifactRoot, String(STORY), RUN_A, 'review', 'gaps.json'), '{"damaged":true}');
    const d = collect(config, { storyId: STORY, runId: RUN_A });
    assert.ok(d.design.state === 'available' && d.design.value.cases.find((c) => c.localCaseId === 'TC-001')!.assumptions[0] === 'The widget page is reachable for a signed-in user.');
    assert.ok(d.issues.some((i) => /assumption answers recorded in Review cannot be read/.test(i)), JSON.stringify(d.issues));
  });
});
