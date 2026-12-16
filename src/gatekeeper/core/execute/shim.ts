/**
 * The two generated files of an isolated Playwright workspace (Execute workflow, Stage E5), as text: `gk-test.ts`, which generated specs import
 * instead of `@playwright/test`, and `playwright.config.ts`.
 *
 * The shim changes only how the browser is provided: one persistent Microsoft Edge context on the environment's dedicated profile (the session a
 * person signed in to; no cookie or token is ever read or exported), a request guard, and screenshots. Nothing in it runs a test body, edits a
 * spec, retries or heals. It reads only control variables the trusted run service sets (profile folder, approved hosts, blocked tests, report
 * file) and contains no test data, URL or credential.
 *
 * Request guard: requests of an active kind (navigation, XHR, fetch, ping, beacon, other) to a host outside the environment's approved hosts are
 * aborted and the host is recorded; passive loads (images, fonts, styles, scripts, media) from other hosts are allowed and only the host is
 * recorded, so pages that load assets from a CDN keep working. WebSocket traffic is not routed by Playwright's request interception and is not
 * guarded.
 */
export const SHIM_FILE = 'gk-test.ts';
export const CONFIG_FILE = 'playwright.config.ts';

export const SHIM_SOURCE = `import { chromium, expect, test as base } from '@playwright/test';
import type { BrowserContext } from '@playwright/test';
import path from 'node:path';

export * from '@playwright/test';
export { expect };

const profileDir = process.env.GK_PROFILE_DIR ?? '';
const allowedHosts: string[] = JSON.parse(process.env.GK_ALLOWED_HOSTS ?? '[]');
const blockedTests = new Set<string>(JSON.parse(process.env.GK_BLOCKED_TESTS ?? '[]'));
const PASSIVE = new Set(['image', 'font', 'stylesheet', 'script', 'media', 'texttrack']);
const LOCAL = new Set(['about:', 'data:', 'blob:']);

let currentBlocked = new Set<string>();
let currentPassive = new Set<string>();

export const test = base.extend<{ gkGate: void }, { gkContext: BrowserContext }>({
  gkContext: [async ({}, use) => {
    const context = await chromium.launchPersistentContext(profileDir, { channel: 'msedge', headless: false, viewport: { width: 1280, height: 720 } });
    await context.route('**/*', async (route) => {
      const request = route.request();
      let url: URL;
      try { url = new URL(request.url()); } catch { await route.abort('blockedbyclient'); return; }
      if (LOCAL.has(url.protocol)) { await route.continue(); return; }
      const host = url.hostname.toLowerCase();
      if (url.protocol === 'https:' && allowedHosts.includes(host)) { await route.continue(); return; }
      if (url.protocol === 'https:' && PASSIVE.has(request.resourceType())) { currentPassive.add(host); await route.continue(); return; }
      currentBlocked.add(host || url.protocol);
      await route.abort('blockedbyclient');
    });
    await use(context);
    await context.close();
  }, { scope: 'worker', timeout: 90_000 }],
  context: async ({ gkContext }, use) => { await use(gkContext); },
  gkGate: [async ({}, use, testInfo) => {
    const key = path.relative(testInfo.project.testDir, testInfo.file).split(path.sep).join('/') + '::' + testInfo.title;
    if (blockedTests.has(key)) testInfo.skip(true, 'blocked by Gatekeeper before the run');
    currentBlocked = new Set(); currentPassive = new Set();
    await use();
  }, { auto: true }],
  page: async ({ gkContext }, use, testInfo) => {
    const page = await gkContext.newPage();
    await use(page);
    try {
      const final = testInfo.outputPath('final.png');
      await page.screenshot({ path: final });
      await testInfo.attach('gk-final', { path: final, contentType: 'image/png' });
      if (testInfo.status !== testInfo.expectedStatus) {
        const failure = testInfo.outputPath('failure.png');
        await page.screenshot({ path: failure, fullPage: true });
        await testInfo.attach('gk-failure', { path: failure, contentType: 'image/png' });
      }
    } catch { /* the page may already be closed or crashed; the test result stands */ }
    for (const h of currentBlocked) testInfo.annotations.push({ type: 'gk-blocked-host', description: h });
    for (const h of currentPassive) testInfo.annotations.push({ type: 'gk-passive-host', description: h });
    await page.close().catch(() => undefined);
  },
});
`;

export function configSource(o: { testTimeoutMs: number; globalTimeoutMs: number }): string {
  const n = (v: number): number => Math.max(1000, Math.floor(v));
  return `import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './specs',
  outputDir: './out',
  timeout: ${n(o.testTimeoutMs)},
  globalTimeout: ${n(o.globalTimeoutMs)},
  expect: { timeout: 10000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: false,
  reporter: [['json', { outputFile: process.env.GK_REPORT_FILE }], ['line']],
  use: { actionTimeout: 15000, navigationTimeout: 30000, channel: 'msedge' },
});
`;
}
