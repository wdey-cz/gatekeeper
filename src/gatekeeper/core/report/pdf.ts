import { buildChildEnv } from '../runtime/childEnv';

/**
 * Milestone 5: PDF rendering with the existing Playwright dependency (headless Chromium `page.pdf`). The
 * browser is Playwright's own bundled headless shell in a fresh, temporary context: never the dedicated
 * application browser profile, never Edge, no stored state. JavaScript is disabled, every network request
 * is aborted (the logo arrives as a data: URI), and the child process receives the Playwright allowlisted
 * environment only. Text stays selectable and searchable; fonts are embedded by Chromium.
 */
export type PdfRenderer = (input: { html: string; header: string; footer: string }) => Promise<Buffer>;

export class PdfRenderError extends Error {}

export const chromiumPdf: PdfRenderer = async ({ html, header, footer }) => {
  // Loaded on demand so the Workspace and CLI start without the browser library.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { chromium } = require('@playwright/test') as typeof import('@playwright/test');
  let browser;
  try {
    browser = await chromium.launch({ headless: true, env: buildChildEnv('playwright-mcp', process.env) as Record<string, string>, args: ['--disable-extensions', '--no-first-run'] });
  } catch {
    // The launcher's message names local installation paths; it is not passed on.
    throw new PdfRenderError('The local PDF renderer (Playwright Chromium headless shell) could not start. Check the Playwright browser installation ("npx playwright install chromium"). Nothing was stored.');
  }
  try {
    const context = await browser.newContext({ javaScriptEnabled: false, offline: true, acceptDownloads: false, serviceWorkers: 'block' });
    await context.route('**/*', (route) => route.abort());
    const page = await context.newPage();
    await page.setContent(html, { waitUntil: 'load', timeout: 30000 });
    const pdf = await page.pdf({
      format: 'A4', printBackground: true, displayHeaderFooter: true, headerTemplate: header, footerTemplate: footer,
      margin: { top: '24mm', bottom: '18mm', left: '14mm', right: '14mm' }, preferCSSPageSize: false, tagged: true, outline: true,
    });
    await context.close();
    return Buffer.from(pdf);
  } catch {
    throw new PdfRenderError('The local PDF renderer failed while rendering the report. Nothing was stored.');
  } finally {
    await browser.close();
  }
};
