// V2 Playwright workflow, Stage 4: the gatekeeper-gk runtime against local fixture pages in headless Chromium. Offline: every page is served by a
// route handler from this file; no real application, Edge, sign-in, Azure DevOps or network.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { chromium, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { approvedAppHosts, approvedAppUrls, pickSignedInPage, sessionState, createGk, GkSelectionError, GkUsageError, recordRequests, suppliedValues, type GkSink } from '../execute/gkRuntime';

const HOST = 'https://gk-fixture.test';
const ENV = { GK_URL_FIXTURE: `${HOST}/` } as NodeJS.ProcessEnv;
const VALUE = 'VCC-4711-SECRETVALUE';

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><style>
  body { font: 16px monospace; margin: 20px; } #wrap { width: 130px; } .locked { user-select: none; -webkit-user-select: none; }
  #under { position: relative; } #cover { position: absolute; left: 0; top: 0; width: 100%; height: 100%; background: #fff; }
</style></head><body>
<article id="a"><p id="p1">Alpha beta gamma delta.</p><p id="p2">Repeat word. Repeat word.</p></article>
<div id="wrap">one two three four five six seven</div>
<p id="p3" class="locked">Locked text here</p>
<div id="under"><p id="p4">Hidden under cover</p><div id="cover"></div></div>
<div id="src">The quick brown fox <mark id="mk">jumps over</mark> the lazy dog and runs away fast.</div>
<div id="wsrc" style="width:130px">one two <mark id="wm">three four</mark> five six seven eight</div>
<div id="esrc">nothing <mark id="empty"></mark> here</div>
<p id="status">ready</p>
<script>
  window.__log = [];
  for (const t of ['mousedown', 'mousemove', 'mouseup']) document.addEventListener(t, () => window.__log.push(t), true);
  document.addEventListener('selectionchange', () => window.__log.push('selectionchange'));
</script></body></html>`;

let browser: Browser;
before(async () => { browser = await chromium.launch({ headless: true }); });
after(async () => { await browser?.close(); });

async function open(): Promise<{ context: BrowserContext; page: Page; api: Array<{ method: string; url: string; body: string | null }> }> {
  const context = await browser.newContext({ viewport: { width: 900, height: 700 } });
  const api: Array<{ method: string; url: string; body: string | null }> = [];
  await context.route('https://gk-fixture.test/**', async (route) => {
    const r = route.request();
    if (r.url().includes('/api/')) { api.push({ method: r.method(), url: r.url(), body: r.postData() }); await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }); return; }
    await route.fulfill({ status: 200, contentType: 'text/html', body: PAGE });
  });
  const page = await context.newPage();
  await page.goto(`${HOST}/`);
  return { context, page, api };
}

function sink() {
  const annotations: Array<{ type: string; description: string }> = [];
  const attachments: Array<{ name: string; png: Buffer }> = [];
  const s: GkSink = {
    annotate: (type, description) => { annotations.push({ type, description }); },
    count: (type) => annotations.filter((a) => a.type === type).length,
    attach: async (name, png) => { attachments.push({ name, png }); return name; },
  };
  return { s, annotations, attachments };
}
const parse = (a: { description: string }): Record<string, any> => JSON.parse(a.description);
const selected = (page: Page): Promise<string> => page.evaluate(() => String(window.getSelection()?.toString() ?? ''));
const log = (page: Page): Promise<string[]> => page.evaluate(() => (window as unknown as { __log: string[] }).__log);

describe('gk.selectText: a real mouse drag with exact verification', () => {
  it('selects exactly the text with mouse events, and the selection starts only after the button goes down', async () => {
    const { context, page } = await open();
    try {
      const k = sink();
      const gk = createGk(() => k.s, ENV);
      await gk.selectText(page, page.locator('#p1'), 'beta gamma');
      assert.equal(await selected(page), 'beta gamma');
      const events = await log(page);
      assert.equal(events.filter((e) => e === 'mousedown').length, 1);
      assert.equal(events.filter((e) => e === 'mouseup').length, 1);
      assert.ok(events.filter((e) => e === 'mousemove').length >= 2);
      const firstSel = events.indexOf('selectionchange');
      assert.ok(firstSel > events.indexOf('mousedown') && firstSel >= 0, `selection changes must follow the mouse: ${events.join(',')}`);
      assert.deepEqual(k.annotations.map((a) => [a.type, parse(a)]), [['gk-selection', { matched: true, expectedLength: 10, selectedLength: 10 }]]);
    } finally { await context.close(); }
  });

  it('selects a phrase that wraps over several lines', async () => {
    const { context, page } = await open();
    try {
      const k = sink();
      await createGk(() => k.s, ENV).selectText(page, page.locator('#wrap'), 'two three four five');
      assert.equal((await selected(page)).replace(/\s+/g, ' ').trim(), 'two three four five');
      assert.equal(await page.evaluate(() => document.getElementById('wrap')!.getClientRects().length > 0 && document.getElementById('wrap')!.getBoundingClientRect().height > 30), true, 'the fixture really wraps');
    } finally { await context.close(); }
  });

  it('needs the occurrence when the text repeats, and selects the one asked for', async () => {
    const { context, page } = await open();
    try {
      const k = sink();
      const gk = createGk(() => k.s, ENV);
      await assert.rejects(() => gk.selectText(page, page.locator('#p2'), 'Repeat'), (e: unknown) => e instanceof GkSelectionError && e.code === 'ambiguous');
      await gk.selectText(page, page.locator('#p2'), 'Repeat', { occurrence: 1 });
      assert.equal(await selected(page), 'Repeat');
      assert.equal(await page.evaluate(() => window.getSelection()!.anchorOffset), 'Repeat word. '.length, 'the second occurrence was selected');
      await assert.rejects(() => gk.selectText(page, page.locator('#p2'), 'Repeat', { occurrence: 2 }), (e: unknown) => e instanceof GkSelectionError && e.code === 'occurrence-missing');
    } finally { await context.close(); }
  });

  it('fails, with no fallback, when the text is missing, locked against selection, covered or when the arguments are wrong', async () => {
    const { context, page } = await open();
    try {
      const k = sink();
      const gk = createGk(() => k.s, ENV);
      await assert.rejects(() => gk.selectText(page, page.locator('#p1'), 'not on this page'), (e: unknown) => e instanceof GkSelectionError && e.code === 'text-not-found');
      await assert.rejects(() => gk.selectText(page, page.locator('#p3'), 'Locked text'), (e: unknown) => e instanceof GkSelectionError && e.code === 'selection-mismatch');
      assert.equal(await selected(page), '', 'nothing was selected programmatically after the drag failed');
      assert.ok(!(await log(page)).includes('selectionchange') || (await selected(page)) === '');
      await assert.rejects(() => gk.selectText(page, page.locator('#p4'), 'Hidden'), (e: unknown) => e instanceof GkSelectionError && e.code === 'covered');
      await assert.rejects(() => gk.selectText(page, page.locator('#p1'), ''), GkUsageError);
      await assert.rejects(() => gk.selectText(page, page.locator('#p1'), 'Alpha', { occurrence: -1 }), GkUsageError);
      await assert.rejects(() => gk.selectText(page, page.locator('p'), 'Alpha'), /strict mode|resolved to/i, 'a locator that matches several elements is refused');
      const failures = k.annotations.filter((a) => a.type === 'gk-selection').map(parse);
      assert.ok(failures.length >= 3 && failures.every((f) => f.matched === false));
    } finally { await context.close(); }
  });

  it('does not select when the exact text is only a part of a longer match of the wrong element', async () => {
    const { context, page } = await open();
    try {
      const k = sink();
      await assert.rejects(() => createGk(() => k.s, ENV).selectText(page, page.locator('#p1'), 'Alpha  beta'), (e: unknown) => e instanceof GkSelectionError && e.code === 'text-not-found');
    } finally { await context.close(); }
  });
});

describe('gk.inspectSelection and gk.adjustSelection: an existing highlight, real mouse drags, exact verification', () => {
  const adjust = async (page: Page, over: Record<string, unknown>, k = sink()) => createGk(() => k.s, ENV).adjustSelection(page, page.locator('#src'), page.locator('#mk'), { edge: 'end', by: 2, unit: 'words', ...over } as never);

  it('reads the exact text of the existing highlight and refuses an empty one', async () => {
    const { context, page } = await open();
    try {
      const gk = createGk(() => sink().s, ENV);
      assert.equal(await gk.inspectSelection(page, page.locator('#mk')), 'jumps over');
      await assert.rejects(() => gk.inspectSelection(page, page.locator('#empty')), (e: unknown) => e instanceof GkSelectionError && e.code === 'no-highlight');
    } finally { await context.close(); }
  });

  it('extends and shortens the end boundary by words and characters, with a mouse drag that ends in exactly that text', async () => {
    const { context, page } = await open();
    try {
      const cases: Array<[Record<string, unknown>, string]> = [
        [{ edge: 'end', by: 2, unit: 'words' }, 'jumps over the lazy'],
        [{ edge: 'end', by: 3, unit: 'characters' }, 'jumps over th'],
        [{ edge: 'end', by: -1, unit: 'words' }, 'jumps'],
        [{ edge: 'end', by: -5, unit: 'characters' }, 'jumps'],
      ];
      for (const [over, want] of cases) {
        const k = sink();
        await page.evaluate(() => { (window as unknown as { __log: string[] }).__log.length = 0; window.getSelection()?.removeAllRanges(); });
        assert.equal(await adjust(page, over, k), want, JSON.stringify(over));
        assert.equal(await selected(page), want);
        const events = await log(page);
        assert.ok(events.includes('mousedown') && events.includes('mouseup'), 'the selection came from real pointer events');
        assert.deepEqual(k.annotations.map((a) => [a.type, parse(a).matched]), [['gk-selection', true]]);
      }
    } finally { await context.close(); }
  });

  it('moves the start boundary the same way, keeping the end', async () => {
    const { context, page } = await open();
    try {
      for (const [over, want] of [[{ edge: 'start', by: 2, unit: 'words' }, 'brown fox jumps over'], [{ edge: 'start', by: -1, unit: 'words' }, 'over'], [{ edge: 'start', by: 4, unit: 'characters' }, 'fox jumps over']] as Array<[Record<string, unknown>, string]>) {
        await page.evaluate(() => window.getSelection()?.removeAllRanges());
        assert.equal(await adjust(page, over), want, JSON.stringify(over));
        assert.equal(await selected(page), want);
      }
    } finally { await context.close(); }
  });

  it('handles a highlight that wraps over several lines', async () => {
    const { context, page } = await open();
    try {
      const gk = createGk(() => sink().s, ENV);
      assert.equal(await gk.adjustSelection(page, page.locator('#wsrc'), page.locator('#wm'), { edge: 'end', by: 3, unit: 'words' }), 'three four five six seven');
      assert.equal(await selected(page), 'three four five six seven');
    } finally { await context.close(); }
  });

  it('fails, with no fallback and no selection, when the boundary cannot move that far, would leave nothing, or the arguments are wrong', async () => {
    const { context, page } = await open();
    try {
      for (const [over, code] of [[{ by: 99, unit: 'words' }, 'out-of-range'], [{ by: -2, unit: 'words' }, 'empty'], [{ by: -10, unit: 'characters' }, 'empty'], [{ by: 5000, unit: 'characters' }, 'usage']] as Array<[Record<string, unknown>, string]>) {
        const k = sink();
        await page.evaluate(() => { (window as unknown as { __log: string[] }).__log.length = 0; window.getSelection()?.removeAllRanges(); });
        await assert.rejects(() => adjust(page, over, k), (e: unknown) => (code === 'usage' ? e instanceof GkUsageError : e instanceof GkSelectionError && e.code === code), JSON.stringify(over));
        assert.equal(await selected(page), '', 'nothing was selected');
        assert.equal((await log(page)).includes('mousedown'), false, 'no mouse press was made');
        if (code !== 'usage') assert.deepEqual(k.annotations.map((a) => [a.type, parse(a).matched]), [['gk-selection', false]]);
      }
      for (const bad of [{ by: 0 }, { by: 1.5 }, { unit: 'sentences' }, { edge: 'middle' }]) await assert.rejects(() => adjust(page, bad), GkUsageError, JSON.stringify(bad));
      await assert.rejects(() => createGk(() => sink().s, ENV).adjustSelection(page, page.locator('#wsrc'), page.locator('#mk'), { edge: 'end', by: 1, unit: 'words' }), (e: unknown) => e instanceof GkSelectionError && e.code === 'highlight-outside');
    } finally { await context.close(); }
  });
});

describe('gk.verify: the real assertion, its record and its evidence', () => {
  it('runs the assertion, records passed with a screenshot, and stays quiet about the page content', async () => {
    const { context, page } = await open();
    try {
      const k = sink();
      const gk = createGk(() => k.s, ENV);
      let ran = 0;
      await gk.verify(page, 'TC-001', 'TC-001.S2', async () => { ran += 1; assert.equal(await page.locator('#status').textContent(), 'ready'); });
      assert.equal(ran, 1);
      const rec = parse(k.annotations[0]);
      assert.deepEqual([k.annotations[0].type, rec.c, rec.e, rec.s, rec.f], ['gk-verify', 'TC-001', 'TC-001.S2', 'passed', 'gk-verify-1']);
      assert.equal(k.attachments.length, 1);
      assert.deepEqual([...k.attachments[0].png.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
      assert.ok(rec.d >= 0 && !('m' in rec));
    } finally { await context.close(); }
  });

  it('records a failed assertion with its first message line and a screenshot, then rethrows the original error', async () => {
    const { context, page } = await open();
    try {
      const k = sink();
      const gk = createGk(() => k.s, ENV);
      const boom = new Error('expected ready\nsecond line with detail');
      await assert.rejects(() => gk.verify(page, 'TC-001', 'TC-001.S1', async () => { throw boom; }), (e: unknown) => e === boom);
      const rec = parse(k.annotations[0]);
      assert.deepEqual([rec.s, rec.m, rec.f], ['failed', 'expected ready', 'gk-verify-1']);
      assert.equal(k.attachments.length, 1);
    } finally { await context.close(); }
  });

  it('numbers its screenshots per test and records each verify separately', async () => {
    const { context, page } = await open();
    try {
      const k = sink();
      const gk = createGk(() => k.s, ENV);
      await gk.verify(page, 'TC-001', 'TC-001.S1', () => undefined);
      await gk.verify(page, 'TC-001', 'TC-001.S2', () => undefined);
      assert.deepEqual(k.annotations.map((a) => parse(a).f), ['gk-verify-1', 'gk-verify-2']);
    } finally { await context.close(); }
  });

  it('takes no screenshot when the page is not on an approved application host (for example an identity provider), but still records the assertion', async () => {
    const { context, page } = await open();
    try {
      await context.route('https://login.example.test/**', (r) => r.fulfill({ status: 200, contentType: 'text/html', body: '<p>sign in</p>' }));
      await page.goto('https://login.example.test/');
      const k = sink();
      await createGk(() => k.s, ENV).verify(page, 'TC-001', 'TC-001.S1', () => undefined);
      assert.equal(k.attachments.length, 0);
      const rec = parse(k.annotations[0]);
      assert.equal(rec.s, 'passed');
      assert.ok(!('f' in rec));
      assert.deepEqual([...approvedAppHosts(ENV)], ['gk-fixture.test']);
    } finally { await context.close(); }
  });

  it('refuses wrong IDs, an expected result of another case and a non-function, before running anything', async () => {
    const { context, page } = await open();
    try {
      const k = sink();
      const gk = createGk(() => k.s, ENV);
      let ran = false;
      const run = () => { ran = true; };
      await assert.rejects(() => gk.verify(page, 'TC-1', 'TC-001.S1', run), GkUsageError);
      await assert.rejects(() => gk.verify(page, 'TC-001', 'S1', run), GkUsageError);
      await assert.rejects(() => gk.verify(page, 'TC-002', 'TC-001.S1', run), GkUsageError);
      await assert.rejects(() => gk.verify(page, 'TC-001', 'TC-001.S1', 'not a function' as never), GkUsageError);
      assert.equal(ran, false);
      assert.equal(k.annotations.length, 0);
    } finally { await context.close(); }
  });
});

describe('the authentication precondition helpers (URL and title only)', () => {
  const apps = new Set(['app.example.com']);
  const allowed = ['app.example.com', 'idp.example.com'];
  it('tells an application page from a sign-in page, and says nothing about blank or error pages', () => {
    assert.equal(sessionState('https://app.example.com/orion/home', 'Home', apps, allowed), 'app');
    assert.equal(sessionState('https://idp.example.com/u/login/identifier', 'Sign in', apps, allowed), 'sign-in');
    assert.equal(sessionState('https://app.example.com/login', 'App', apps, allowed), 'sign-in', 'the application\'s own login page');
    assert.equal(sessionState('https://app.example.com/orion/home', 'Please sign in', apps, allowed), 'sign-in');
    assert.equal(sessionState('https://other.example.net/x', 'x', apps, allowed), 'other', 'a host the run may not visit is not a sign-in page');
    for (const u of [null, 'about:blank', 'chrome-error://chromewebdata/', 'http://app.example.com/', 'not a url']) assert.equal(sessionState(u, null, apps, allowed), 'other');
  });
  it('picks the tab the sign-in left on an application page, never a sign-in, blank or foreign tab', () => {
    const tab = (url: string) => ({ url: () => url });
    const blank = tab('about:blank'); const idp = tab('https://idp.example.com/u/login/identifier'); const login = tab('https://app.example.com/login'); const app = tab('https://app.example.com/orion/home'); const other = tab('https://app.example.com/orion/x');
    assert.equal(pickSignedInPage([blank, idp, login, app, other], apps, allowed), app, 'the first application page');
    assert.equal(pickSignedInPage([blank, idp, login], apps, allowed), null);
    assert.equal(pickSignedInPage([], apps, allowed), null);
  });
  it('lists only the https application addresses the backend gave, in a stable order', () => {
    assert.deepEqual(approvedAppUrls({ GK_URL_ORION: 'https://a.example.com/o', GK_URL_COMPASS: 'https://b.example.com/c', GK_URL_BAD: 'http://c.example.com/', GK_OTHER: 'https://d.example.com/', GK_URL_EMPTY: '' }), ['https://b.example.com/c', 'https://a.example.com/o']);
  });
});

describe('request recording (recording only)', () => {
  it('counts non-safe requests, flags those that carry a supplied value, masks it, never stores a body and blocks nothing', async () => {
    const { context, page, api } = await open();
    try {
      const env = { ...ENV, GK_TESTDATA_EXISTING_VCC_ID: VALUE } as NodeJS.ProcessEnv;
      assert.deepEqual(suppliedValues(env), [VALUE]);
      const rec = recordRequests(context, env);
      await page.evaluate(async (v) => {
        await fetch('/api/records', { method: 'POST', body: JSON.stringify({ id: v }) });
        await fetch(`/api/records/${v}`, { method: 'DELETE' });
        await fetch('/api/records/other', { method: 'DELETE' });
        await fetch('/api/search', { method: 'POST', body: '{"q":"x"}' });
        await fetch('/api/records', { method: 'GET' });
      }, VALUE);
      const summary = rec.stop();
      assert.equal(summary.observed, 4);
      assert.equal(summary.supplied, 2);
      assert.equal(summary.notSupplied, 2);
      assert.deepEqual(summary.items.map((i) => i.m), ['POST', 'DELETE', 'DELETE', 'POST']);
      assert.ok(!JSON.stringify(summary).includes(VALUE));
      assert.ok(summary.items.some((i) => i.p === '/api/records/<data>'));
      assert.equal(api.length, 5, 'every request, including the DELETEs, still reached the server: nothing was blocked');
      await page.evaluate(() => fetch('/api/after', { method: 'POST' }));
      assert.equal(summary.observed, 4, 'recording stopped');
    } finally { await context.close(); }
  });
});
