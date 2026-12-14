import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { productInfo, SOURCE_REPO_ROOT } from '../../identity';
import type { GatekeeperConfig } from '../config';
import { RESULT_PUBLICATION_FILE } from '../execution/resultPublication';
import { assertRunId, assertStoryId, fileSha256, hashOf, PUBLICATION_ID, readJsonIfExists, within, withLock, writeJsonExclusive } from '../publish/store';
import { PIPELINE_STAGES } from '../pipeline/stages';
import { SNAPSHOT_FILE } from '../resources/snapshot';
import { collectReport, ReportError, type ReportScope } from './collect';
import { headerFooter, renderReportHtml } from './html';
import type { ReportModel } from './model';
import { chromiumPdf, type PdfRenderer } from './pdf';

/**
 * Milestone 5: report generation and the local report records. Reports of one run live in
 *   <artifactRoot>/<story>/<run>/reports/<reportId>.pdf   the report (written to a .partial file, then renamed)
 *   <artifactRoot>/<story>/<run>/reports/<reportId>.json  its provenance record (write-once, written last)
 * A report without a valid record, or whose PDF no longer matches the recorded SHA-256, is never listed or served.
 * Nothing outside reports/ is written; source artifacts are only read.
 */

export const REPORT_SCHEMA_VERSION = '1.0';
export const REPORT_ID = /^Gatekeeper-\d+-[0-9a-f]{6}(-X\d{3})?-\d{8}-\d{6}(-\d{1,3})?$/;
export const REPORT_FOLDER = 'reports';

export const ReportRecord = z.object({
  schemaVersion: z.literal(REPORT_SCHEMA_VERSION),
  kind: z.literal('gatekeeper-qa-report'),
  reportId: z.string().regex(REPORT_ID),
  project: z.string(),
  storyId: z.number().int().positive(),
  generationRunId: z.string(),
  executionId: z.string().nullable(),
  attemptId: z.string().nullable(),
  generatedAt: z.string(),
  status: z.literal('complete'),
  file: z.string(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  bytes: z.number().int().positive(),
  pages: z.number().int().positive().nullable(),
  /** hashOf(report model): the exact data the PDF was rendered from. */
  modelSha256: z.string().regex(/^[0-9a-f]{64}$/),
  /** The source records read, relative to the artifact root, with their SHA-256 at generation time. */
  sources: z.array(z.object({ path: z.string(), sha256: z.string() }).strict()),
  sections: z.array(z.object({ section: z.string(), state: z.string() }).strict()),
  generator: z.object({ product: z.string(), version: z.string(), renderer: z.string() }).strict(),
}).strict();
export type ReportRecord = z.infer<typeof ReportRecord>;

export interface ReportListEntry { record: ReportRecord; valid: boolean; issue: string | null }

export interface ReportServiceDeps {
  config: GatekeeperConfig;
  render?: PdfRenderer;
  now?: () => Date;
  /** Logo file (default: the Workspace logo ui/assets/GateKeeper.webp of the installation). */
  logoPath?: string;
}

const bufferSha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const stamp = (d: Date) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, '').replace('T', '-');

export function countPdfPages(pdf: Buffer): number | null {
  const n = (pdf.toString('latin1').match(/\/Type\s*\/Page(?![s\w])/g) ?? []).length;
  return n > 0 ? n : null;
}

export class ReportService {
  private readonly now: () => Date;
  private readonly render: PdfRenderer;
  constructor(private readonly deps: ReportServiceDeps) {
    this.now = deps.now ?? (() => new Date());
    this.render = deps.render ?? chromiumPdf;
  }

  private dir(storyId: number, runId: string): string {
    assertStoryId(storyId);
    try { assertRunId(runId); } catch { throw new ReportError('invalid-input', `Invalid run ID ${runId}.`); }
    return within(this.deps.config.artifactRoot, String(storyId), runId, REPORT_FOLDER);
  }

  private logo(): string | null {
    const file = this.deps.logoPath ?? path.join(SOURCE_REPO_ROOT, 'ui', 'assets', 'GateKeeper.webp');
    try { return `data:image/webp;base64,${readFileSync(file).toString('base64')}`; } catch { return null; }
  }

  /** Source records the report read (those that exist), relative to the artifact root. */
  private sources(scope: ReportScope): Array<{ path: string; sha256: string }> {
    const root = this.deps.config.artifactRoot;
    const story = String(scope.storyId);
    const rel: string[] = [
      ...['run.json', ...PIPELINE_STAGES.map((st) => `stages/${st}/output.json`)].map((f) => path.posix.join(story, scope.runId, f)),
      path.posix.join(story, 'ado-registry.json'), path.posix.join(story, 'workspaces', scope.runId, 'workspace.json'),
    ];
    const pubDir = within(root, story, 'publications');
    if (existsSync(pubDir)) for (const p of readdirSync(pubDir).filter((x) => PUBLICATION_ID.test(x)).sort()) for (const f of ['publication-plan.json', 'publication-approval.json', 'publication-results.json']) rel.push(path.posix.join(story, 'publications', p, f));
    if (scope.executionId) for (const f of ['execution-plan.json', 'execution-approvals.json', 'execution-results.json', 'evidence-index.json', 'amendments.json', RESULT_PUBLICATION_FILE]) rel.push(path.posix.join(story, scope.runId, 'executions', scope.executionId, f));
    return rel.filter((r) => { const f = within(root, ...r.split('/')); return existsSync(f) && statSync(f).isFile(); }).map((r) => ({ path: r, sha256: fileSha256(within(root, ...r.split('/'))) }));
  }

  /** Collects, renders and stores one report. Never overwrites: a second report in the same second gets a suffix. */
  async generate(scope: ReportScope): Promise<{ record: ReportRecord; model: ReportModel; file: string }> {
    const at = this.now();
    const dir = this.dir(scope.storyId, scope.runId);
    const base = `Gatekeeper-${scope.storyId}-${scope.runId.slice(-6)}${scope.attemptId ? `-${scope.attemptId}` : ''}-${stamp(at)}`;
    const product = productInfo();
    // The scope is validated before anything is created on disk.
    const probe = collectReport({ config: this.deps.config, scope, reportId: base, generatedAt: at.toISOString(), product });
    mkdirSync(dir, { recursive: true });
    return withLock(dir, async () => {
      let reportId = base;
      for (let i = 2; existsSync(within(dir, `${reportId}.pdf`)) || existsSync(within(dir, `${reportId}.json`)) || existsSync(within(dir, `${reportId}.pdf.partial`)); i += 1) {
        if (i > 999) throw new ReportError('invalid-state', 'Too many reports in the same second.');
        reportId = `${base}-${i}`;
      }
      const model = reportId === base ? probe : { ...probe, reportId };
      const sources = this.sources(scope);
      const html = renderReportHtml(model, this.logo());
      const { header, footer } = headerFooter(model);
      const pdf = await this.render({ html, header, footer });
      if (!pdf.length || pdf.subarray(0, 5).toString('latin1') !== '%PDF-') throw new ReportError('invalid-state', 'The PDF renderer returned no valid PDF; nothing was stored.');
      const partial = within(dir, `${reportId}.pdf.partial`);
      const file = within(dir, `${reportId}.pdf`);
      try {
        writeFileSync(partial, pdf, { flag: 'wx' });
        renameSync(partial, file);
        const record: ReportRecord = ReportRecord.parse({
          schemaVersion: REPORT_SCHEMA_VERSION, kind: 'gatekeeper-qa-report', reportId, project: this.deps.config.project.id, storyId: scope.storyId, generationRunId: scope.runId,
          executionId: scope.executionId ?? null, attemptId: scope.attemptId ?? null, generatedAt: model.generatedAt, status: 'complete', file: `${reportId}.pdf`,
          sha256: bufferSha(pdf), bytes: pdf.length, pages: countPdfPages(pdf), modelSha256: hashOf(model), sources,
          sections: (['story', 'analysis', 'coverage', 'design', 'review', 'publications', 'execution', 'resultPublications'] as const).map((s) => ({ section: s, state: model[s].state })),
          generator: { product: product.name, version: product.version, renderer: 'Playwright Chromium page.pdf (local, offline)' },
        });
        writeJsonExclusive(within(dir, `${reportId}.json`), record);
        return { record, model, file };
      } catch (e) {
        for (const f of [partial]) rmSync(f, { force: true });
        if (!existsSync(within(dir, `${reportId}.json`))) rmSync(file, { force: true });
        throw e;
      }
    });
  }

  /** The stored reports of one run, newest first. Invalid records are listed as invalid, never repaired. */
  list(storyId: number, runId: string): ReportListEntry[] {
    const dir = this.dir(storyId, runId);
    if (!existsSync(dir)) return [];
    const out: ReportListEntry[] = [];
    for (const name of readdirSync(dir).filter((f) => f.endsWith('.json')).sort()) {
      const r = ReportRecord.safeParse(readJsonIfExists(within(dir, name)));
      if (!r.success || `${r.data.reportId}.json` !== name) continue;
      out.push({ record: r.data, ...this.check(dir, r.data, storyId, runId) });
    }
    return out.sort((a, b) => b.record.generatedAt.localeCompare(a.record.generatedAt) || b.record.reportId.localeCompare(a.record.reportId));
  }

  private check(dir: string, r: ReportRecord, storyId: number, runId: string): { valid: boolean; issue: string | null } {
    if (r.project !== this.deps.config.project.id || r.storyId !== storyId || r.generationRunId !== runId || r.file !== `${r.reportId}.pdf`) return { valid: false, issue: 'The report record names a different project, story, run or file.' };
    const f = within(dir, r.file);
    if (!existsSync(f)) return { valid: false, issue: 'The report PDF is missing.' };
    if (bufferSha(readFileSync(f)) !== r.sha256) return { valid: false, issue: 'The report PDF does not match its recorded SHA-256.' };
    return { valid: true, issue: null };
  }

  /** One valid report's PDF, by its ID only (no client path is ever used). */
  file(storyId: number, runId: string, reportId: string): { record: ReportRecord; file: string } {
    if (!REPORT_ID.test(reportId)) throw new ReportError('invalid-input', 'Invalid report ID.');
    const e = this.list(storyId, runId).find((x) => x.record.reportId === reportId);
    if (!e) throw new ReportError('not-found', `Report ${reportId} does not exist for run ${runId}.`);
    if (!e.valid) throw new ReportError('invalid-state', `Report ${reportId} cannot be served: ${e.issue}`);
    return { record: e.record, file: within(this.dir(storyId, runId), e.record.file) };
  }
}
