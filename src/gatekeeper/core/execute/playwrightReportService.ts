import { createHash, randomBytes } from 'node:crypto';
import { closeSync, existsSync, openSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { GatekeeperConfig } from '../config';
import { productInfo, SOURCE_REPO_ROOT } from '../../identity';
import { withLock, within } from '../publish/store';
import { chromiumPdf, type PdfRenderer } from '../report/pdf';
import {
  buildReportModel, META_PDF, META_RESULTS, parsePlanDetails, renderPlaywrightReportHtml, reportHeaderFooter, REPORT_HTML, REPORT_PDF, type ReportModel,
} from './playwrightReport';
import { PlaywrightExecutionStore, processAlive, renameWithRetry } from './playwrightExecutionStore';
import { parseResults, type PlaywrightResults } from './playwrightResults';
import { ExecuteError } from './store';

/**
 * ExecutionPlaywrightReportService (V2 Playwright workflow, Stage 5): generates `playwright-report.html` and `playwright-report.pdf` next to the
 * results of one execution story. The only source is the verified `playwright-results.json` (hash, schema, plan and every screenshot are checked
 * through the store), the saved plan text (for the original wording) and the unmodified logo. No Claude, Azure DevOps or application browser is used;
 * the PDF is rendered by the existing offline Chromium renderer.
 *
 * The two files are derived and reproducible. They are written atomically (the PDF first, the HTML last), and the HTML records the results hash
 * and the hash of the PDF it belongs to, so a report is served only while it matches the current verified results and its own PDF. Nothing is
 * repaired. Generating again replaces the two files and never touches the results, the evidence or the state.
 */

type Ids = { storyId: number; runId: string; executionId: string };

export type ReportFileState = 'none' | 'fresh' | 'stale' | 'invalid';
export interface ReportStatus { state: ReportFileState; reason: string | null; resultsSha256: string | null }

export interface ReportDeps {
  render?: PdfRenderer;
  now?: () => Date;
  logoPath?: string;
  product?: ReportModel['product'];
  /** Test hook for the embedded screenshot cap. */
  maxEmbeddedBytes?: number;
}

const sha256 = (b: Buffer | string): string => createHash('sha256').update(b).digest('hex');
const MAX_REPORT_BYTES = 400 * 1024 * 1024;

interface Source { results: PlaywrightResults; resultsText: string; resultsSha256: string; planText: string; planSha256: string }

export class ExecutionPlaywrightReportService {
  readonly store: PlaywrightExecutionStore;
  private readonly render: PdfRenderer;
  private readonly now: () => Date;

  constructor(private readonly config: Pick<GatekeeperConfig, 'artifactRoot' | 'project'>, private readonly deps: ReportDeps = {}) {
    this.store = new PlaywrightExecutionStore(config, { now: deps.now });
    this.render = deps.render ?? chromiumPdf;
    this.now = deps.now ?? (() => new Date());
  }

  private htmlPath(ids: Ids): string { return within(this.store.dir(ids), REPORT_HTML); }
  private pdfPath(ids: Ids): string { return within(this.store.dir(ids), REPORT_PDF); }

  private logo(): string | null {
    const file = this.deps.logoPath ?? path.join(SOURCE_REPO_ROOT, 'ui', 'assets', 'GateKeeper.webp');
    try { return `data:image/webp;base64,${readFileSync(file).toString('base64')}`; } catch { return null; }
  }

  /** The verified results and plan, or an error that says why a report cannot be made. Reads only. */
  private source(ids: Ids): Source {
    const view = this.store.read(ids);
    const state = view.state;
    if (!state?.results) throw new ExecuteError('invalid-state', 'There are no recorded results for this execution story. Run the tests first.');
    if (view.busy && processAlive(view.busy.pid)) throw new ExecuteError('invalid-state', `A ${view.busy.operation} operation is running; a report is made from finished results only.`);
    const resultsText = this.store.readResults(ids);
    if (resultsText === null) throw new ExecuteError('invalid-state', view.problems.find((p) => p.startsWith('playwright-results') || p.startsWith('playwright-evidence/')) ?? 'The recorded results do not verify; no report is made from them.');
    const results = parseResults(resultsText);
    if (!results) throw new ExecuteError('invalid-state', 'The recorded results do not match their schema.');
    if (results.project !== this.config.project.id || results.storyId !== ids.storyId || results.runId !== ids.runId || results.executionId !== ids.executionId) {
      throw new ExecuteError('invalid-state', 'The recorded results belong to another project, story, run or execution story.');
    }
    if (!state.plan || results.planSha256 !== state.plan.sha256) throw new ExecuteError('invalid-state', 'The recorded results are for an earlier plan; run the tests again before making a report.');
    const planText = this.store.readPlan(ids);
    return { results, resultsText, resultsSha256: sha256(resultsText), planText, planSha256: state.plan.sha256 };
  }

  private readHead(file: string, n = 4096): string {
    const fd = openSync(file, 'r');
    try { const b = Buffer.alloc(n); const got = readSync(fd, b, 0, n, 0); return b.subarray(0, got).toString('utf8'); } finally { closeSync(fd); }
  }

  /** Whether the two files exist and match the current verified results and each other. Reads only; never repairs. */
  status(ids: Ids): ReportStatus {
    const html = this.htmlPath(ids); const pdf = this.pdfPath(ids);
    const h = existsSync(html); const p = existsSync(pdf);
    if (!h && !p) return { state: 'none', reason: null, resultsSha256: null };
    if (h !== p) return { state: 'invalid', reason: 'Only one of the two report files exists; generate the report again.', resultsSha256: null };
    let recorded: string | null = null; let pdfRecorded: string | null = null;
    try {
      if (statSync(html).size > MAX_REPORT_BYTES || statSync(pdf).size > MAX_REPORT_BYTES) return { state: 'invalid', reason: 'A report file is larger than the limit.', resultsSha256: null };
      const head = this.readHead(html);
      recorded = new RegExp(`<meta name="${META_RESULTS}" content="([0-9a-f]{64})">`).exec(head)?.[1] ?? null;
      pdfRecorded = new RegExp(`<meta name="${META_PDF}" content="([0-9a-f]{64})">`).exec(head)?.[1] ?? null;
    } catch { return { state: 'invalid', reason: 'A report file cannot be read.', resultsSha256: null }; }
    if (!recorded || !pdfRecorded) return { state: 'invalid', reason: 'The HTML report does not record its results and PDF hashes.', resultsSha256: recorded };
    const bytes = readFileSync(pdf);
    if (bytes.subarray(0, 5).toString('latin1') !== '%PDF-' || sha256(bytes) !== pdfRecorded) return { state: 'invalid', reason: 'The PDF does not match the HTML report it was made with.', resultsSha256: recorded };
    let current: string | null = null;
    try { current = this.source(ids).resultsSha256; } catch (error) {
      return { state: 'stale', reason: error instanceof Error ? error.message : 'The recorded results cannot be verified.', resultsSha256: recorded };
    }
    if (current !== recorded) return { state: 'stale', reason: 'The report was made from earlier results; generate it again.', resultsSha256: recorded };
    return { state: 'fresh', reason: null, resultsSha256: recorded };
  }

  /** The bytes of one report file, only while the pair is fresh. */
  file(ids: Ids, kind: 'html' | 'pdf'): Buffer {
    const s = this.status(ids);
    if (s.state === 'none') throw new ExecuteError('not-found', 'No report has been generated for this execution story.');
    if (s.state !== 'fresh') throw new ExecuteError('invalid-state', s.reason ?? 'The report is not current; it is not served.');
    return readFileSync(kind === 'html' ? this.htmlPath(ids) : this.pdfPath(ids));
  }

  /** Generates (or regenerates) the two report files from the verified results. Writes only the two report files, atomically, under the folder lock. */
  async generate(ids: Ids): Promise<ReportStatus> {
    const dir = this.store.dir(ids);
    if (!existsSync(dir)) throw new ExecuteError('not-found', 'No such execution story.');
    const src = this.source(ids);
    const planCases = parsePlanDetails(src.planText);
    if (planCases.length === 0) throw new ExecuteError('invalid-state', 'The saved plan lists no cases.');
    const evidenceDir = this.store.evidenceDir(ids);
    const listed = new Map(src.results.evidence.map((e) => [e.file, e.sha256]));
    const model = buildReportModel({
      product: this.deps.product ?? productInfo(), generatedAt: this.now().toISOString(), results: src.results, resultsSha256: src.resultsSha256, plan: planCases,
      maxEmbeddedBytes: this.deps.maxEmbeddedBytes,
      readEvidence: (file) => {
        try { const b = readFileSync(within(evidenceDir, file)); return listed.get(file) === sha256(b) ? b : null; } catch { return null; }
      },
    });
    const logo = this.logo();
    const { header, footer } = reportHeaderFooter(model);
    const pdf = await this.render({ html: renderPlaywrightReportHtml(model, { logoDataUri: logo }), header, footer });
    if (!pdf.length || pdf.subarray(0, 5).toString('latin1') !== '%PDF-') throw new ExecuteError('invalid-state', 'The PDF renderer returned no valid PDF; nothing was stored.');
    const html = renderPlaywrightReportHtml(model, { logoDataUri: logo, pdfSha256: sha256(pdf) });

    await withLock(dir, () => {
      const again = this.source(ids); // the results may have been replaced while the PDF was rendered
      if (again.resultsSha256 !== src.resultsSha256) throw new ExecuteError('invalid-state', 'The results changed while the report was being made; nothing was stored.');
      const written: string[] = [];
      try {
        for (const [file, data] of [[this.pdfPath(ids), pdf], [this.htmlPath(ids), Buffer.from(html, 'utf8')]] as const) {
          const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
          written.push(tmp);
          writeFileSync(tmp, data, { flag: 'wx' });
          renameWithRetry(tmp, file);
        }
      } finally {
        for (const t of written) if (existsSync(t)) rmSync(t, { force: true });
      }
    });
    return this.status(ids);
  }
}
