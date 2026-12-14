import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { chromium, test as base } from '@playwright/test';
import type { BrowserContext, Page } from '@playwright/test';
import { approvedAppHosts, approvedAppUrls, captureEvidence, pickSignedInPage, recordRequests, sessionState } from './gkRuntime';

/**
 * The replacement for `@playwright/test` that generated specs get in a run workspace (V2 Playwright workflow, Stage 4). It changes only how the
 * browser is provided; it never runs, edits, retries or heals a test body:
 *
 *  - one persistent Microsoft Edge context on the environment's dedicated profile (the session the trusted checkpoint signed in; no cookie or token
 *    is read or exported), launched by `launchEdge`;
 *  - a request guard: active requests to a host outside the approved hosts are aborted and the host is recorded; passive loads from other hosts are
 *    allowed and only recorded;
 *  - a final screenshot per test and a failure screenshot per failed test, taken only on an approved application host, and a `gk-requests`
 *    annotation (recording only; nothing is blocked by method or by data).
 *
 * It reads only control variables the trusted run service sets (profile folder, approved hosts, blocked tests) and contains no test data, URL or
 * credential. This file is copied unchanged into the workspace; it imports only Playwright, Node and `gkRuntime`.
 */

export interface GkTestOptions {
  /** Opens the browser context for the profile folder. Edge by default; tests of the runtime itself pass a headless one. */
  launch?: (profileDir: string) => Promise<BrowserContext>;
  /** Attaches to the run's own browser by its debugging address (Edge by default; tests of the runtime itself pass a headless one). */
  attach?: (endpoint: string) => Promise<BrowserContext>;
  /** Runs after the guard is installed (tests of the runtime itself use it to serve a local fixture). */
  setup?: (context: BrowserContext) => Promise<void>;
}

export const launchEdge = (profileDir: string): Promise<BrowserContext> => chromium.launchPersistentContext(profileDir, { channel: 'msedge', headless: false, viewport: { width: 1280, height: 720 } });

/** The run's own, already signed-in browser: its existing context is used and never closed (the browser belongs to the run service). */
export const attachEdge = async (endpoint: string): Promise<BrowserContext> => {
  const browser = await chromium.connectOverCDP(endpoint);
  const context = browser.contexts()[0];
  if (!context) { await browser.close().catch(() => undefined); throw new Error('The run browser has no context to use.'); }
  return context;
};

export const AUTH_UNAVAILABLE = 'gk-auth-unavailable';
export const SESSION_EXPIRED = 'gk-session-expired';
const NOT_SIGNED_IN = 'The test browser is not signed in: the application opened a sign-in page.';
const TAB_LOST = 'The signed-in browser tab was closed during the run, so the remaining tests were not run.';
const EXPIRED_EARLIER = 'The session expired earlier in this run: a test ended on a sign-in page.';

const PASSIVE = new Set(['image', 'font', 'stylesheet', 'script', 'media', 'texttrack']);
const LOCAL = new Set(['about:', 'data:', 'blob:']);

/**
 * The authentication precondition, checked once per runner: the tab the trusted sign-in left open for this test is checked in place; it must be on an
 * application page and stay there. Without such a tab (it was closed, or the sign-in did not happen) each approved application address is opened in a
 * new tab, which is not signed in, so the tests do not run. Nothing is typed here and no credential is known to this code.
 */
async function checkSignedIn(context: BrowserContext, appHosts: ReadonlySet<string>, allowedHosts: readonly string[], tab: Page | null, settleMs = 20_000): Promise<string | null> {
  const urls = approvedAppUrls();
  if (urls.length === 0) return null;
  if (tab) {
    const end = Date.now() + settleMs;
    let good = 0;
    while (Date.now() < end && good < 3) {
      good = sessionState(tab.url(), await tab.title().catch(() => null), appHosts, allowedHosts) === 'app' ? good + 1 : 0;
      if (good < 3) await tab.waitForTimeout(500);
    }
    return good >= 3 ? null : NOT_SIGNED_IN;
  }
  const page = await context.newPage();
  try {
    for (const url of urls) {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000 }).catch(() => undefined);
      const end = Date.now() + settleMs;
      let good = 0;
      while (Date.now() < end && good < 3) {
        good = sessionState(page.url(), await page.title().catch(() => null), appHosts, allowedHosts) === 'app' ? good + 1 : 0;
        if (good < 3) await page.waitForTimeout(500);
      }
      if (good < 3) return NOT_SIGNED_IN;
    }
    return null;
  } finally { await page.close().catch(() => undefined); }
}

export function createGkTest(options: GkTestOptions = {}) {
  const allowedHosts: string[] = JSON.parse(process.env.GK_ALLOWED_HOSTS ?? '[]');
  const blockedTests = new Set<string>(JSON.parse(process.env.GK_BLOCKED_TESTS ?? '[]'));
  let currentBlocked = new Set<string>();
  let currentPassive = new Set<string>();
  const appHosts = approvedAppHosts();
  // Set once when the browser is found signed out (before the first test) or a test ends on a sign-in page; every later test is then skipped, never run.
  let authProblem: string | null = null;
  // The tab the trusted sign-in left open in this test's own context. The runner uses it and never closes it (the context belongs to the sign-in client).
  let sharedTab: Page | null = null;

  // The browser is created lazily by the first test that needs it, so the precondition is applied where it becomes known: before any test body runs.
  const stopIfSignedOut = (testInfo: { annotations: Array<{ type: string; description?: string }>; skip: (c: boolean, d: string) => void }): void => {
    if (!authProblem) return;
    testInfo.annotations.push({ type: AUTH_UNAVAILABLE, description: authProblem });
    testInfo.skip(true, authProblem);
  };

  return base.extend<{ gkGate: void }, { gkContext: BrowserContext }>({
    gkContext: [async ({}, use) => {
      const endpoint = process.env.GK_CDP_ENDPOINT;
      const context = endpoint ? await (options.attach ?? attachEdge)(endpoint) : await (options.launch ?? launchEdge)(process.env.GK_PROFILE_DIR ?? '');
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
      await options.setup?.(context);
      sharedTab = endpoint ? pickSignedInPage(context.pages(), appHosts, allowedHosts) : null;
      authProblem = await checkSignedIn(context, appHosts, allowedHosts, sharedTab);
      await use(context);
      if (endpoint) await context.browser()?.close().catch(() => undefined);
      else await context.close();
    }, { scope: 'worker', timeout: 90_000 }],
    context: async ({ gkContext }, use, testInfo) => { stopIfSignedOut(testInfo); await use(gkContext); },
    gkGate: [async ({}, use, testInfo) => {
      const key = path.relative(testInfo.project.testDir, testInfo.file).split(path.sep).join('/') + '::' + testInfo.title;
      if (blockedTests.has(key)) testInfo.skip(true, 'blocked by Gatekeeper before the run');
      currentBlocked = new Set(); currentPassive = new Set();
      await use();
    }, { auto: true }],
    page: async ({ gkContext }, use, testInfo) => {
      stopIfSignedOut(testInfo);
      // A closed signed-in tab cannot be replaced by a new one (it would not be signed in): the remaining tests are skipped, never run on a login page.
      if (sharedTab?.isClosed() && !authProblem) { authProblem = TAB_LOST; stopIfSignedOut(testInfo); }
      const page = sharedTab && !sharedTab.isClosed() ? sharedTab : await gkContext.newPage();
      if (process.env.GK_CDP_ENDPOINT) await page.setViewportSize({ width: 1280, height: 720 }).catch(() => undefined);
      const requests = recordRequests(gkContext);
      await use(page);
      // A test that ends on a sign-in page lost its session: say so, and stop the remaining tests from running against a login page.
      if (!authProblem && sessionState(page.url(), await page.title().catch(() => null), appHosts, allowedHosts) === 'sign-in') {
        authProblem = EXPIRED_EARLIER;
        testInfo.annotations.push({ type: SESSION_EXPIRED, description: 'The session expired during this test: the page ended on a sign-in page.' });
      }
      const attach = async (name: string, png: Buffer | null): Promise<void> => {
        if (!png) return;
        try {
          const file = testInfo.outputPath(`${name}.png`);
          writeFileSync(file, png);
          await testInfo.attach(name, { path: file, contentType: 'image/png' });
        } catch { /* the test result stands without it */ }
      };
      try {
        await attach('gk-final', await captureEvidence(page));
        if (testInfo.status !== testInfo.expectedStatus) await attach('gk-failure', await captureEvidence(page, process.env, true));
      } catch { /* the page may already be closed or crashed */ }
      testInfo.annotations.push({ type: 'gk-requests', description: JSON.stringify(requests.stop()) });
      for (const h of currentBlocked) testInfo.annotations.push({ type: 'gk-blocked-host', description: h });
      for (const h of currentPassive) testInfo.annotations.push({ type: 'gk-passive-host', description: h });
      if (page !== sharedTab) await page.close().catch(() => undefined);
    },
  });
}
