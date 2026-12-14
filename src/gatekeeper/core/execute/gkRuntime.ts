import { writeFileSync } from 'node:fs';
import { test } from '@playwright/test';
import type { BrowserContext, Locator, Page, Request } from '@playwright/test';

/**
 * The `gatekeeper-gk` runtime (V2 Playwright workflow, Stage 4). Generated specs import `{ gk }` from 'gatekeeper-gk'; the run service copies this
 * file, unchanged, into the temporary workspace and points that import at it. It imports nothing but Playwright and Node, so the copy is complete.
 *
 *   gk.verify(page, caseId, expectedResultId, assertion)   runs the real assertion, records its outcome for that expected result, and stores a
 *                                                          screenshot of the page at that moment (only on an approved application host)
 *   gk.selectText(page, locator, exactText, {occurrence?}) selects text with a real mouse drag and checks that exactly that text is selected
 *   gk.inspectSelection(page, highlight)                    reads the exact text of an existing highlight element (read only)
 *   gk.adjustSelection(page, container, highlight, {edge, by, unit})  moves one boundary of an existing highlight by characters or words with a
 *                                                          real mouse drag (the other boundary stays) and checks the exact resulting text
 *
 * Both write annotations (`gk-verify`, `gk-selection`) that Playwright puts in its JSON report; the backend reads them and decides what they mean.
 * Nothing here decides a verdict, reads a credential or contacts anything. There is deliberately no fallback selection method: when the drag does
 * not select exactly the text, the call fails.
 */

export interface GkSink {
  annotate(type: string, description: string): void;
  count(type: string): number;
  /** Stores a PNG and attaches it under `name`; returns the name when it was attached. */
  attach(name: string, png: Buffer): Promise<string | null>;
}

export class GkUsageError extends Error { constructor(message: string) { super(`gk: ${message}`); this.name = 'GkUsageError'; } }
export class GkSelectionError extends Error {
  constructor(readonly code: string, message: string) { super(`gk.selectText: ${code}: ${message}`); this.name = 'GkSelectionError'; }
}

const CASE_ID = /^TC-\d{3}$/;
const EXPECTED_ID = /^TC-\d{3}\.S\d+$/;
const MAX_TEXT = 2000;
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Hosts of the application addresses the backend gave this run (GK_URL_*). Evidence is taken only there, never on an identity provider. */
export function approvedAppHosts(env: NodeJS.ProcessEnv = process.env): Set<string> {
  const hosts = new Set<string>();
  for (const [k, v] of Object.entries(env)) {
    if (!/^GK_URL_[A-Z0-9_]+$/.test(k) || !v) continue;
    try { const u = new URL(v); if (u.protocol === 'https:') hosts.add(u.hostname.toLowerCase()); } catch { /* ignore */ }
  }
  return hosts;
}

/** Addresses the backend gave this run (GK_URL_*), https only, in a stable order. */
export function approvedAppUrls(env: NodeJS.ProcessEnv = process.env): string[] {
  const urls: string[] = [];
  for (const [k, v] of Object.entries(env).sort(([a], [b]) => a.localeCompare(b))) {
    if (!/^GK_URL_[A-Z0-9_]+$/.test(k) || !v) continue;
    try { if (new URL(v).protocol === 'https:') urls.push(v); } catch { /* ignore */ }
  }
  return urls;
}

const SIGN_IN_PATH = /(^|\/)(login|log-in|signin|sign-in|sso|saml|oauth2?|authorize|callback|auth)(\/|$|\?)/i;
const SIGN_IN_TITLE = /\b(sign in|log in|login|sign-in|single sign-on)\b/i;

/**
 * The tab the trusted sign-in left open: the first page whose address is an approved application page (not a sign-in page). A sign-in that an
 * application keeps per tab (session storage) is only valid in that tab, so the tests must use it rather than open another one. Address only.
 */
export function pickSignedInPage<T extends { url(): string }>(pages: readonly T[], appHosts: ReadonlySet<string>, allowedHosts: readonly string[]): T | null {
  return pages.find((p) => sessionState(p.url(), null, appHosts, allowedHosts) === 'app') ?? null;
}

/**
 * Where a page is, for the authentication precondition: `app` (an approved application page), `sign-in` (the application's own login page or an
 * identity-provider host the run may visit) or `other` (blank, an error page or anything that says nothing about the session). Only the URL and
 * title are read; no page content and no credential is ever involved.
 */
export function sessionState(url: string | null, title: string | null, appHosts: ReadonlySet<string>, allowedHosts: readonly string[]): 'app' | 'sign-in' | 'other' {
  if (!url) return 'other';
  let u: URL;
  try { u = new URL(url); } catch { return 'other'; }
  if (u.protocol !== 'https:') return 'other';
  const host = u.hostname.toLowerCase();
  if (appHosts.has(host)) return SIGN_IN_PATH.test(u.pathname) || SIGN_IN_TITLE.test(title ?? '') ? 'sign-in' : 'app';
  return allowedHosts.map((h) => h.toLowerCase()).includes(host) ? 'sign-in' : 'other';
}

function onApprovedHost(url: string, hosts: Set<string>): boolean {
  try { const u = new URL(url); return u.protocol === 'https:' && hosts.has(u.hostname.toLowerCase()); } catch { return false; }
}

/** A screenshot of the page, or null when it is not on an approved application host or cannot be taken. */
export async function captureEvidence(page: Page, env: NodeJS.ProcessEnv = process.env, fullPage = false): Promise<Buffer | null> {
  if (!onApprovedHost(page.url(), approvedAppHosts(env))) return null;
  try { return await page.screenshot({ type: 'png', fullPage }); } catch { return null; }
}

/** The sink of the running Playwright test. */
export function playwrightSink(): GkSink {
  const info = test.info();
  return {
    annotate: (type, description) => { info.annotations.push({ type, description }); },
    count: (type) => info.annotations.filter((a) => a.type === type).length,
    attach: async (name, png) => {
      const file = info.outputPath(`${name}.png`);
      writeFileSync(file, png);
      await info.attach(name, { path: file, contentType: 'image/png' });
      return name;
    },
  };
}

export type Assertion = () => Promise<unknown> | unknown;

export interface Gk {
  verify(page: Page, caseId: string, expectedResultId: string, assertion: Assertion): Promise<void>;
  selectText(page: Page, locator: Locator, exactText: string, options?: { occurrence?: number }): Promise<void>;
  /** The exact text of the existing highlight element, as the page shows it. Throws when there is none or the locator is ambiguous. */
  inspectSelection(page: Page, highlight: Locator): Promise<string>;
  /** Moves one boundary of the existing highlight: by > 0 extends it, by < 0 shortens it. Returns the text that is now selected. */
  adjustSelection(page: Page, container: Locator, highlight: Locator, options: AdjustOptions): Promise<string>;
}

export interface AdjustOptions { edge: 'start' | 'end'; by: number; unit: 'characters' | 'words' }
export const MAX_ADJUST = { characters: 2000, words: 200 } as const;

const squash = (s: string): string => s.replace(/\s+/g, ' ').trim();

/**
 * The two in-page snippets are strings on purpose: a function would be serialized with whatever helpers the TypeScript transform injects, which
 * are not defined in the page. Both only read the page; neither changes it. LOCATE_TEXT finds where the exact text is on screen (and refuses when
 * it is missing, ambiguous, not rendered, outside the viewport or covered); READ_SELECTION reports what the browser actually selected.
 */
const LOCATE_TEXT = `(el, a) => {
  const doc = el.ownerDocument;
  const win = doc.defaultView;
  const walker = doc.createTreeWalker(el, 4);
  const nodes = [];
  const starts = [];
  let full = '';
  for (let n = walker.nextNode(); n; n = walker.nextNode()) { nodes.push(n); starts.push(full.length); full += n.nodeValue; }
  const hits = [];
  for (let i = full.indexOf(a.text); i >= 0; i = full.indexOf(a.text, i + a.text.length)) hits.push(i);
  if (hits.length === 0) return { error: 'text-not-found' };
  if (a.occurrence === null && hits.length > 1) return { error: 'ambiguous', count: hits.length };
  const pick = a.occurrence === null ? 0 : a.occurrence;
  if (pick >= hits.length) return { error: 'occurrence-missing', count: hits.length };
  const from = hits[pick];
  const to = from + a.text.length;
  let a0 = null;
  let b0 = null;
  for (let k = 0; k < nodes.length; k++) {
    const s = starts[k];
    const len = nodes[k].nodeValue.length;
    if (!a0 && from >= s && from < s + len) a0 = { node: nodes[k], off: from - s };
    if (!b0 && to > s && to <= s + len) b0 = { node: nodes[k], off: to - s };
  }
  if (!a0 || !b0) return { error: 'text-not-found' };
  const range = doc.createRange();
  range.setStart(a0.node, a0.off);
  range.setEnd(b0.node, b0.off);
  const rects = Array.from(range.getClientRects()).filter((r) => r.width > 0 && r.height > 0);
  if (rects.length === 0) return { error: 'not-rendered' };
  const first = rects[0];
  const last = rects[rects.length - 1];
  const p1 = { x: first.left + 0.5, y: first.top + first.height / 2 };
  const p2 = { x: last.right - 0.5, y: last.top + last.height / 2 };
  const visible = (p) => p.x >= 0 && p.y >= 0 && p.x <= win.innerWidth && p.y <= win.innerHeight;
  if (!visible(p1) || !visible(p2)) return { error: 'not-visible' };
  const reachable = (p) => { const t = doc.elementFromPoint(p.x, p.y); return !!t && el.contains(t); };
  if (!reachable(p1) || !reachable(p2)) return { error: 'covered' };
  return { p1, p2 };
}`;

/**
 * Read only. Given the container that holds the text and the highlight element inside it, computes the new span (one boundary moved by characters or
 * words, the other kept) and where it is on screen. Nothing is selected or changed here.
 */
const ADJUST_TEXT = `(el, arg) => {
  const a = arg.a;
  const mark = arg.mark;
  const doc = el.ownerDocument;
  const win = doc.defaultView;
  if (!mark || !el.contains(mark)) return { error: 'highlight-outside' };
  const walker = doc.createTreeWalker(el, 4);
  const nodes = [];
  const starts = [];
  let full = '';
  for (let n = walker.nextNode(); n; n = walker.nextNode()) { nodes.push(n); starts.push(full.length); full += n.nodeValue; }
  let s = -1;
  let e = -1;
  for (let k = 0; k < nodes.length; k++) { if (mark.contains(nodes[k])) { if (s < 0) s = starts[k]; e = starts[k] + nodes[k].nodeValue.length; } }
  if (s < 0 || e <= s) return { error: 'no-highlight' };
  const space = (i) => /\\s/.test(full[i]);
  const len = full.length;
  let ns = s;
  let ne = e;
  const n = Math.abs(a.by);
  if (a.unit === 'characters') {
    if (a.edge === 'end') ne = e + a.by; else ns = s - a.by;
  } else if (a.edge === 'end') {
    let i = e;
    if (a.by > 0) { for (let c = 0; c < n; c++) { while (i < len && space(i)) i++; if (i >= len) return { error: 'out-of-range' }; while (i < len && !space(i)) i++; } ne = i; }
    else { for (let c = 0; c < n; c++) { while (i > 0 && space(i - 1)) i--; if (i <= 0) return { error: 'out-of-range' }; while (i > 0 && !space(i - 1)) i--; } while (i > 0 && space(i - 1)) i--; ne = i; }
  } else {
    let i = s;
    if (a.by > 0) { for (let c = 0; c < n; c++) { while (i > 0 && space(i - 1)) i--; if (i <= 0) return { error: 'out-of-range' }; while (i > 0 && !space(i - 1)) i--; } ns = i; }
    else { for (let c = 0; c < n; c++) { while (i < len && space(i)) i++; if (i >= len) return { error: 'out-of-range' }; while (i < len && !space(i)) i++; } while (i < len && space(i)) i++; ns = i; }
  }
  if (ns < 0 || ne > len) return { error: 'out-of-range' };
  if (ne <= ns || full.slice(ns, ne).trim() === '') return { error: 'empty' };
  let a0 = null;
  let b0 = null;
  for (let k = 0; k < nodes.length; k++) {
    const st = starts[k];
    const l = nodes[k].nodeValue.length;
    if (!a0 && ns >= st && ns < st + l) a0 = { node: nodes[k], off: ns - st };
    if (!b0 && ne > st && ne <= st + l) b0 = { node: nodes[k], off: ne - st };
  }
  if (!a0 || !b0) return { error: 'out-of-range' };
  const range = doc.createRange();
  range.setStart(a0.node, a0.off);
  range.setEnd(b0.node, b0.off);
  const rects = Array.from(range.getClientRects()).filter((r) => r.width > 0 && r.height > 0);
  if (rects.length === 0) return { error: 'not-rendered' };
  const first = rects[0];
  const last = rects[rects.length - 1];
  const p1 = { x: first.left + 0.5, y: first.top + first.height / 2 };
  const p2 = { x: last.right - 0.5, y: last.top + last.height / 2 };
  const visible = (p) => p.x >= 0 && p.y >= 0 && p.x <= win.innerWidth && p.y <= win.innerHeight;
  if (!visible(p1) || !visible(p2)) return { error: 'not-visible' };
  const reachable = (p) => { const t = doc.elementFromPoint(p.x, p.y); return !!t && el.contains(t); };
  if (!reachable(p1) || !reachable(p2)) return { error: 'covered' };
  return { p1, p2, text: full.slice(ns, ne) };
}`;

const READ_SELECTION = `(el) => {
  const sel = el.ownerDocument.defaultView.getSelection();
  if (!sel || sel.rangeCount === 0) return { text: '', inside: false };
  return { text: String(sel.toString()), inside: !!sel.anchorNode && !!sel.focusNode && el.contains(sel.anchorNode) && el.contains(sel.focusNode) };
}`;

const body = (src: string): string => src.slice(src.indexOf('{') + 1, src.lastIndexOf('}'));
// Built at run time, so no transform helper can be injected into the page function.
const locateText = new Function('el', 'a', body(LOCATE_TEXT)) as (el: unknown, a: unknown) => unknown;
const readSelection = new Function('el', body(READ_SELECTION)) as (el: unknown) => unknown;
const adjustText = new Function('el', 'arg', body(ADJUST_TEXT)) as (el: unknown, arg: unknown) => unknown;

export function createGk(getSink: () => GkSink = playwrightSink, env: NodeJS.ProcessEnv = process.env): Gk {
  return {
    async verify(page, caseId, expectedResultId, assertion) {
      if (!CASE_ID.test(String(caseId)) || !EXPECTED_ID.test(String(expectedResultId)) || !String(expectedResultId).startsWith(`${caseId}.`)) throw new GkUsageError('verify needs a case ID and one of its expected-result IDs');
      if (typeof assertion !== 'function') throw new GkUsageError('verify needs an assertion function');
      const sink = getSink();
      const started = Date.now();
      let failure: unknown;
      let failed = false;
      try { await assertion(); } catch (error) { failed = true; failure = error; }
      const duration = Date.now() - started;
      // The screenshot is taken in both cases: it is the evidence of what the page showed when the assertion finished.
      const png = await captureEvidence(page, env);
      const n = sink.count('gk-verify') + 1;
      const file = png ? await sink.attach(`gk-verify-${n}`, png).catch(() => null) : null;
      const message = failed ? String((failure as Error | undefined)?.message ?? failure).split('\n')[0].slice(0, 500) : undefined;
      sink.annotate('gk-verify', JSON.stringify({ c: caseId, e: expectedResultId, s: failed ? 'failed' : 'passed', ...(message ? { m: message } : {}), ...(file ? { f: file } : {}), d: duration }));
      if (failed) throw failure;
    },

    async inspectSelection(_page, highlight) {
      const text = squash((await highlight.textContent()) ?? '');
      if (text === '') throw new GkSelectionError('no-highlight', 'the highlight element has no text');
      return text;
    },

    async adjustSelection(page, container, highlight, options) {
      const kinds = ['characters', 'words'] as const;
      if (!options || (options.edge !== 'start' && options.edge !== 'end') || !(kinds as readonly string[]).includes(options.unit)
        || !Number.isInteger(options.by) || options.by === 0 || Math.abs(options.by) > MAX_ADJUST[options.unit]) {
        throw new GkUsageError(`adjustSelection needs { edge: 'start' | 'end', by: a non-zero whole number (at most ${MAX_ADJUST.characters} characters or ${MAX_ADJUST.words} words), unit: 'characters' | 'words' }`);
      }
      const sink = getSink();
      let expected = '';
      let selectedLength = 0;
      const record = (matched: boolean): void => sink.annotate('gk-selection', JSON.stringify({ matched, expectedLength: expected.length, selectedLength }));
      try {
        await container.scrollIntoViewIfNeeded();
        const mark = await highlight.elementHandle();
        if (!mark) throw new GkSelectionError('no-highlight', 'the highlight element was not found');
        // Read only: the new span and where it is on screen. The existing highlight is the start (or end) that stays.
        const where = await container.evaluate(adjustText, { a: { edge: options.edge, by: options.by, unit: options.unit }, mark }) as { error?: string; p1: { x: number; y: number }; p2: { x: number; y: number }; text: string };
        if (where.error) {
          const why: Record<string, string> = {
            'highlight-outside': 'the highlight is not inside the container', 'no-highlight': 'the highlight element has no text', 'out-of-range': 'the boundary cannot move that far inside the text',
            empty: 'the result would select no text', 'not-rendered': 'the new span has no visible box', 'not-visible': 'the new span is outside the visible page', covered: 'another element covers the new span',
          };
          throw new GkSelectionError(where.error, why[where.error] ?? 'the new span cannot be located');
        }
        expected = where.text;
        // The real drag: pointer events from the browser's input pipeline. No programmatic selection and no keyboard.
        await page.mouse.move(where.p1.x, where.p1.y);
        await page.mouse.down();
        await page.mouse.move(where.p2.x, where.p2.y, { steps: 12 });
        await page.mouse.up();
        const got = await container.evaluate(readSelection) as { text: string; inside: boolean };
        selectedLength = got.text.length;
        if (!got.inside || squash(got.text) !== squash(expected)) {
          throw new GkSelectionError('selection-mismatch', `the drag selected ${squash(got.text).length} characters inside the element: ${got.inside ? 'not exactly the expected text' : 'outside the element'}`);
        }
        record(true);
        return squash(got.text);
      } catch (error) {
        record(false);
        throw error;
      }
    },

    async selectText(page, locator, exactText, options = {}) {
      if (typeof exactText !== 'string' || exactText.length === 0 || exactText.length > MAX_TEXT) throw new GkUsageError('selectText needs the exact text (1 to 2000 characters)');
      if (options.occurrence !== undefined && (!Number.isInteger(options.occurrence) || options.occurrence < 0)) throw new GkUsageError('occurrence must be a non-negative integer');
      const sink = getSink();
      const record = (matched: boolean, selectedLength: number): void => sink.annotate('gk-selection', JSON.stringify({ matched, expectedLength: exactText.length, selectedLength }));
      let selectedLength = 0;
      try {
        await locator.scrollIntoViewIfNeeded();
        // Read only: where the exact text is on screen. Nothing is selected or changed by this lookup.
        const where = await locator.evaluate(locateText, { text: exactText, occurrence: options.occurrence ?? null }) as { error?: string; count?: number; p1: { x: number; y: number }; p2: { x: number; y: number } };
        if (where.error) {
          const why: Record<string, string> = {
            'text-not-found': 'the exact text is not in the element', ambiguous: `the text occurs ${where.count} times; pass { occurrence }`,
            'occurrence-missing': `there are only ${where.count} occurrence(s)`, 'not-rendered': 'the text has no visible box', 'not-visible': 'the text is outside the visible page', covered: 'another element covers the text',
          };
          throw new GkSelectionError(where.error, why[where.error] ?? 'the text cannot be located');
        }
        // The real drag: pointer events from the browser's input pipeline. No programmatic selection, no multi-click, no keyboard.
        await page.mouse.move(where.p1.x, where.p1.y);
        await page.mouse.down();
        await page.mouse.move(where.p2.x, where.p2.y, { steps: 12 });
        await page.mouse.up();
        const got = await locator.evaluate(readSelection) as { text: string; inside: boolean };
        selectedLength = got.text.length;
        if (!got.inside || squash(got.text) !== squash(exactText)) {
          throw new GkSelectionError('selection-mismatch', `the drag selected ${squash(got.text).length} characters inside the element: ${got.inside ? 'not exactly the expected text' : 'outside the element'}`);
        }
        record(true, selectedLength);
      } catch (error) {
        record(false, selectedLength);
        throw error;
      }
    },
  };
}

/** The runtime generated specs use. */
export const gk: Gk = createGk();

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Request recording (recording only: nothing is blocked by method or by data)

export interface RequestSummary { observed: number; supplied: number; notSupplied: number; items: Array<{ m: string; h: string; p: string }> }

/** Supplied test data values: only the GK_TESTDATA_* variables the backend set, four characters or more. Used to flag and mask, never stored. */
export function suppliedValues(env: NodeJS.ProcessEnv = process.env): string[] {
  return Object.entries(env).filter(([k, v]) => /^GK_TESTDATA_[A-Z0-9_]+$/.test(k) && typeof v === 'string' && v.length >= 4).map(([, v]) => v as string).sort((a, b) => b.length - a.length);
}

/** Starts recording the non-safe requests (not GET, HEAD or OPTIONS) of a context. Bodies are inspected for a supplied value but never stored. */
export function recordRequests(context: Pick<BrowserContext, 'on' | 'off'>, env: NodeJS.ProcessEnv = process.env): { stop(): RequestSummary } {
  const values = suppliedValues(env);
  const summary: RequestSummary = { observed: 0, supplied: 0, notSupplied: 0, items: [] };
  const mask = (s: string): string => { let out = s; for (const v of values) out = out.split(v).join('<data>'); return out; };
  const handler = (request: Request): void => {
    const method = request.method().toUpperCase();
    if (SAFE_METHODS.has(method)) return;
    let host = '';
    let pathname = '';
    try { const u = new URL(request.url()); host = u.hostname; pathname = u.pathname; } catch { /* keep empty */ }
    let body = '';
    try { body = request.postData() ?? ''; } catch { /* binary or unavailable */ }
    const hit = values.some((v) => request.url().includes(v) || body.includes(v));
    summary.observed += 1;
    if (hit) summary.supplied += 1; else summary.notSupplied += 1;
    if (summary.items.length < 100) summary.items.push({ m: method.slice(0, 10), h: host.slice(0, 120), p: mask(pathname).slice(0, 160) });
  };
  context.on('request', handler);
  return { stop: () => { context.off('request', handler); return summary; } };
}
