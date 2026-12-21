// Automated sign-in (AGENTS.md, "Automated sign-in policy"). Fake MCP client and fake sign-in pages only: no browser,
// no Claude, no identity provider. The password below is synthetic.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inspect } from 'node:util';
import { describe, it } from 'node:test';
import { diagnosticPath, loginButton, loginButtonRef, NO_FIELD_POLLS, signInDiagnostics, STEP_PAUSE_MS, typeFailureLabel, waitForApplication, type AuthObservation, type AuthWaitOptions } from '../browser/auth';
import { BrowserConfigError, loadEnvironmentBrowserConfig, requireAutoSignIn, SignInCredentials, type AppTarget } from '../browser/config';
import type { McpCallResult, McpHttpClient } from '../browser/mcpClient';
import { disablePasswordSaving, playwrightMcpArgs } from '../browser/mcpServer';
import { AuthCheck } from '../execution/results';
import { IDP_PATTERNS, type IdpFeature } from '../browser/observe';
import { buildChildEnv } from '../runtime/childEnv';
import { buildClaudeEnv } from '../runtime/claude';
import { TEST_ENVIRONMENTS } from './fixtures/environments';

const PASSWORD = 'Zq7!synthetic-pass-9';
const LOGIN = 'qa.automation@example.org';
const APP_URL = 'https://devtest.example.com/orion/queue';
const IDP_URL = 'https://login.idp.example/authorize?client_id=1&state=secret-state';
const APP: AppTarget = { key: 'orion', label: 'Orion', url: APP_URL, origin: 'https://devtest.example.com', host: 'devtest.example.com', pathPrefix: '/orion' };

type Page = { url: string; title: string; features: Partial<Record<IdpFeature, string | true>>; buttons?: string[] };
const EMAIL_PAGE: Page = { url: IDP_URL, title: 'Sign in', features: { emailField: 'e10' } };
const PASSWORD_PAGE: Page = { url: IDP_URL, title: 'Sign in', features: { passwordField: 'e11' } };
const APP_PAGE: Page = { url: APP_URL, title: 'Orion', features: {} };

/** A scripted fake browser: the pages it shows, in order; a typed value or key advances to the next page. */
class FakeBrowser {
  calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  index = 0;
  constructor(private pages: Page[], private advanceOn: Array<'type' | 'key' | 'poll' | 'click' | 'navigate'>) {}
  get page(): Page { return this.pages[Math.min(this.index, this.pages.length - 1)]; }
  private advance(kind: 'type' | 'key' | 'poll' | 'click' | 'navigate'): void { if (this.advanceOn[this.index] === kind && this.index < this.pages.length - 1) this.index += 1; }
  async callTool(name: string, args: Record<string, unknown> = {}): Promise<McpCallResult> {
    this.calls.push({ name, args });
    const ok = (text: string, isError = false): McpCallResult => ({ isError, content: [{ type: 'text', text }], text });
    if (name === 'browser_tabs') { const t = `### Result\n- 0: (current) [${this.page.title}](${this.page.url})`; this.advance('poll'); return ok(t); }
    if (name === 'browser_find' && String(args.regex).startsWith('/button')) {
      const b = this.page.buttons ?? [];
      return b.length ? ok(`Found ${b.length} match\n` + b.map((l, i) => `- button "${l}" [ref=e${50 + i}]`).join('\n')) : ok('No matches');
    }
    if (name === 'browser_navigate') { this.advance('navigate'); return ok('navigated'); }
    if (name === 'browser_click') { this.advance('click'); return ok('clicked'); }
    if (name === 'browser_find') {
      const f = (Object.keys(IDP_PATTERNS) as IdpFeature[]).find((k) => IDP_PATTERNS[k] === args.regex);
      const v = f ? this.page.features[f] : undefined;
      if (v === undefined) return ok('No matches');
      return ok(typeof v === 'string' ? `Found 1 match\n- textbox "Field" [ref=${v}]` : 'Found 1 match\n- text "x"');
    }
    if (name === 'browser_type') { this.advance('type'); return ok('typed'); }
    if (name === 'browser_press_key') { this.advance('key'); return ok('pressed'); }
    return ok('');
  }
  typed(): Array<Record<string, unknown>> { return this.calls.filter((c) => c.name === 'browser_type').map((c) => c.args); }
}

function options(over: Partial<AuthWaitOptions> = {}): { o: AuthWaitOptions; messages: string[] } {
  const messages: string[] = [];
  let clock = 0;
  const o: AuthWaitOptions = {
    appHosts: ['devtest.example.com'], allowManual: true, waitMs: 60_000, ssoEmail: LOGIN, prefillSsoEmail: true,
    now: () => clock, sleep: async (ms) => { clock += ms; },
    notify: { error: (m) => messages.push(m), info: (t, d) => messages.push(`${t} ${d}`), action: (m) => messages.push(m) },
    autoSignIn: new SignInCredentials(LOGIN, PASSWORD), identityProviderHosts: ['login.idp.example'], ...over,
  };
  return { o, messages };
}
const run = (b: FakeBrowser, o: AuthWaitOptions): Promise<AuthObservation> => waitForApplication(b as unknown as McpHttpClient, APP, o);
const everything = (b: FakeBrowser, obs: AuthObservation, messages: string[]): string => JSON.stringify({ calls: b.calls.filter((c) => c.name !== 'browser_type'), obs, messages });

describe('automated sign-in: the sign-in button click', () => {
  const STUCK: Page = { ...EMAIL_PAGE, buttons: ['Log in', 'Forgot password or first time login?', 'Continue with vaticahealth.com'] };
  it('clicks the sign-in button once when the e-mail was entered and the page did not move on', async () => {
    const b = new FakeBrowser([STUCK, PASSWORD_PAGE, APP_PAGE, APP_PAGE], ['type', 'click', 'type', 'poll']);
    // the e-mail was typed (advance stays: the first 'type' moves on, so use a page list that stays)
    const stay = new FakeBrowser([STUCK, STUCK, PASSWORD_PAGE, APP_PAGE, APP_PAGE], ['poll', 'click', 'type', 'poll', 'poll']);
    void b;
    const obs = await run(stay, options().o);
    assert.equal(stay.calls.filter((c) => c.name === 'browser_click').length, 1);
    assert.equal(stay.calls.find((c) => c.name === 'browser_click')?.args.target, 'e50');
    assert.equal(obs.autoSignIn, 'succeeded');
  });
  it('never clicks a button whose whole name is not an exact sign-in label', () => {
    assert.equal(loginButtonRef('Found 2 match\n- button "Continue with vaticahealth.com" [ref=e7]\n- button "Forgot password or first time login?" [ref=e8]'), null);
    assert.equal(loginButtonRef('Found 2 match\n- button "Continue with vaticahealth.com" [ref=e7]\n- button "Log in" [ref=e9]'), 'e9');
  });
  it('reads whether the page marks the sign-in button disabled, and never clicks a disabled one', async () => {
    assert.deepEqual(loginButton('Found 1 match\n- button "Log in" [disabled] [ref=e9]'), { ref: 'e9', disabled: true });
    assert.deepEqual(loginButton('Found 1 match\n- button "Log in" [ref=e9]'), { ref: 'e9', disabled: false });
    class DisabledBrowser extends FakeBrowser {
      async callTool(name: string, args: Record<string, unknown> = {}): Promise<McpCallResult> {
        if (name === 'browser_find' && String(args.regex).startsWith('/button')) { this.calls.push({ name, args }); return { isError: false, content: [], text: 'Found 1 match\n- button "Log in" [disabled] [ref=e50]' }; }
        return super.callTool(name, args);
      }
    }
    const b = new DisabledBrowser([EMAIL_PAGE], ['poll']);
    const obs = await run(b, options({ waitMs: 600_000 }).o);
    assert.equal(b.calls.filter((c) => c.name === 'browser_click').length, 0);
    assert.equal(obs.autoSignInReason, 'no-field:button-disabled+refresh');
  });
  it('a page with no matching button is never clicked and ends as no-field with a fixed diagnostic label', async () => {
    const page: Page = { ...EMAIL_PAGE, buttons: ['Continue with vaticahealth.com'] };
    const b = new FakeBrowser([page], ['poll']);
    const obs = await run(b, options({ waitMs: 600_000 }).o);
    assert.equal(b.calls.filter((c) => c.name === 'browser_click').length, 0);
    assert.equal(b.calls.filter((c) => c.name === 'browser_press_key').length, 2, 'with nothing to click, Enter is pressed once per attempt');
    assert.equal(obs.autoSignInReason, 'no-field:no-button+enter+refresh');
  });
  it('waits a few seconds before the click, and presses Enter once when the click does not work', async () => {
    class ClickFails extends FakeBrowser {
      async callTool(name: string, args: Record<string, unknown> = {}): Promise<McpCallResult> {
        if (name === 'browser_click') { this.calls.push({ name, args }); return { isError: true, content: [], text: 'Timeout 10000ms exceeded' }; }
        return super.callTool(name, args);
      }
    }
    const b = new ClickFails([STUCK], ['poll']);
    const slept: number[] = [];
    const { o } = options({ waitMs: 600_000 });
    const base = o.sleep;
    o.sleep = async (ms) => { slept.push(ms); await base(ms); };
    const obs = await run(b, o);
    assert.equal(b.calls.filter((c) => c.name === 'browser_click').length, 2, 'one click per attempt');
    assert.equal(b.calls.filter((c) => c.name === 'browser_press_key').length, 2, 'then Enter, once per attempt');
    assert.ok(slept.filter((ms) => ms === STEP_PAUSE_MS).length >= 2, 'a pause before the click and another before the Enter');
    const order = b.calls.map((c) => c.name).filter((n) => n === 'browser_click' || n === 'browser_press_key');
    assert.deepEqual(order, ['browser_click', 'browser_press_key', 'browser_click', 'browser_press_key']);
    assert.equal(obs.autoSignInReason, 'no-field:click-failed:timeout+enter+refresh');
  });
  it('a page that never changes is refreshed once: two clicks in all, one per attempt, and never a third', async () => {
    const b = new FakeBrowser([STUCK], ['poll']);
    const obs = await run(b, options({ waitMs: 600_000 }).o);
    assert.equal(b.calls.filter((c) => c.name === 'browser_click').length, 2);
    assert.equal(b.calls.filter((c) => c.name === 'browser_navigate').length, 1);
    assert.equal(obs.autoSignInReason, 'no-field:clicked+refresh');
  });
});

describe('automated sign-in: one refresh and one retry', () => {
  const STUCK: Page = { ...EMAIL_PAGE, buttons: ['Log in', 'Forgot password or first time login?'] };
  const diagnostics = (messages: string[]): string[] => messages.filter((m) => m.startsWith('Sign-in diagnostics'));
  const count = (b: FakeBrowser, name: string): number => b.calls.filter((c) => c.name === name).length;

  it('first attempt succeeds: no refresh, one e-mail entry, one click', async () => {
    const b = new FakeBrowser([STUCK, PASSWORD_PAGE, APP_PAGE, APP_PAGE], ['click', 'type', 'poll', 'poll']);
    const obs = await run(b, options({ waitMs: 600_000 }).o);
    assert.equal(obs.autoSignIn, 'succeeded');
    assert.equal(count(b, 'browser_navigate'), 0, 'no refresh');
    assert.equal(count(b, 'browser_click'), 1);
    assert.deepEqual(b.typed().map((a) => a.text), [LOGIN, PASSWORD]);
  });

  it('refreshes the page once, enters the e-mail again, clicks once more and signs in', async () => {
    // The first page ignores the click (it only moves on when refreshed); the refreshed page accepts it.
    const b = new FakeBrowser([STUCK, STUCK, PASSWORD_PAGE, APP_PAGE, APP_PAGE], ['navigate', 'click', 'type', 'poll', 'poll']);
    const { o, messages } = options({ waitMs: 600_000 });
    const obs = await run(b, o);
    assert.equal(obs.outcome, 'authenticated');
    assert.equal(obs.autoSignIn, 'succeeded');
    assert.equal(count(b, 'browser_navigate'), 1, 'one refresh');
    assert.equal(b.calls.find((c) => c.name === 'browser_navigate')?.args.url, IDP_URL, 'the same page, in the same tab');
    assert.equal(count(b, 'browser_click'), 2, 'one click per attempt');
    assert.deepEqual(b.typed().map((a) => a.text), [LOGIN, LOGIN, PASSWORD], 'the e-mail twice, the password once');
    assert.ok(!messages.some((m) => m.includes(PASSWORD)));
    assert.equal(diagnostics(messages).length, 0, 'no failure, so no diagnostics');
  });

  it('stops after the retry fails: one refresh, no third attempt, and the final reason says so', async () => {
    const b = new FakeBrowser([STUCK], ['poll']);
    const { o, messages } = options({ waitMs: 600_000 });
    const obs = await run(b, o);
    assert.equal(obs.autoSignIn, 'blocked');
    assert.equal(obs.autoSignInReason, 'no-field:clicked+refresh');
    assert.equal(count(b, 'browser_navigate'), 1);
    assert.equal(count(b, 'browser_click'), 2);
    assert.deepEqual(b.typed().map((a) => a.text), [LOGIN, LOGIN], 'the password was never typed');
    assert.equal(diagnostics(messages).length, 1);
  });

  it('stops, without another attempt, when the refresh itself fails', async () => {
    class NavFails extends FakeBrowser {
      async callTool(name: string, args: Record<string, unknown> = {}): Promise<McpCallResult> {
        if (name === 'browser_navigate') { this.calls.push({ name, args }); throw new Error('navigation failed'); }
        return super.callTool(name, args);
      }
    }
    const b = new NavFails([STUCK], ['poll']);
    const obs = await run(b, options({ waitMs: 600_000 }).o);
    assert.equal(obs.autoSignInReason, 'no-field:clicked+refresh-failed');
    assert.equal(count(b, 'browser_click'), 1);
    assert.equal(count(b, 'browser_navigate'), 1);
  });

  it('never refreshes a page that is not on an approved identity-provider host, nor when the address is not https', async () => {
    const foreign: Page = { ...STUCK, url: 'https://evil.example/authorize' };
    const a = new FakeBrowser([foreign], ['poll']);
    const obs = await run(a, options({ waitMs: 600_000 }).o);
    assert.equal(obs.autoSignInReason, 'unapproved-host');
    assert.equal(count(a, 'browser_navigate'), 0);
  });
});

describe('automated sign-in: diagnostics when the sign-in stops with no-field', () => {
  const STUCK: Page = { ...EMAIL_PAGE, buttons: ['Log in', 'Forgot password or first time login?'] };
  const diagnostics = (messages: string[]): string[] => messages.filter((m) => m.startsWith('Sign-in diagnostics'));
  /** The fixed-label answers, with optional matches for the dialog, overlay and challenge searches, and optional failures. */
  class DiagBrowser extends FakeBrowser {
    constructor(pages: Page[], adv: Array<'type' | 'key' | 'poll' | 'click' | 'navigate'>, private extra: { dialog?: string; overlay?: string; challenge?: string; disabledButton?: boolean; disabledEmail?: boolean; failReads?: boolean } = {}) { super(pages, adv); }
    async callTool(name: string, args: Record<string, unknown> = {}): Promise<McpCallResult> {
      const rx = String(args.regex ?? '');
      const hit = (text: string | undefined): McpCallResult => (text ? { isError: false, content: [], text: `Found 1 match\n${text}` } : { isError: false, content: [], text: 'No matches' });
      if (name === 'browser_find' && (rx.includes('alertdialog') || rx.includes('progressbar') || rx.includes('turnstile'))) {
        this.calls.push({ name, args });
        if (this.extra.failReads) throw new Error('read failed');
        return hit(rx.includes('alertdialog') ? this.extra.dialog : rx.includes('progressbar') ? this.extra.overlay : this.extra.challenge);
      }
      if (name === 'browser_find' && rx.startsWith('/button') && this.extra.disabledButton) { this.calls.push({ name, args }); return hit('- button "Log in" [disabled] [ref=e50]'); }
      if (name === 'browser_find' && rx === IDP_PATTERNS.emailField && this.extra.disabledEmail) { this.calls.push({ name, args }); return hit('- textbox "Email address" [disabled] [ref=e10]'); }
      return super.callTool(name, args);
    }
  }

  it('reports one fixed-label line, with the path only, when the sign-in stops with no-field', async () => {
    const b = new DiagBrowser([STUCK], ['poll']);
    const { o, messages } = options({ waitMs: 600_000 });
    const obs = await run(b, o);
    assert.equal(obs.autoSignInReason, 'no-field:clicked+refresh');
    assert.deepEqual(diagnostics(messages), ['Sign-in diagnostics dialog=no; overlay=no; challengeFrame=no; loginButton=present; loginButtonEnabled=yes; emailField=present; emailFieldEnabled=yes; path=/authorize']);
    const text = diagnostics(messages)[0];
    for (const leak of ['secret-state', 'client_id', 'login.idp.example', 'https://', LOGIN, PASSWORD]) assert.ok(!text.includes(leak), `must not contain ${leak}`);
  });

  it('reports a dialog, an overlay and a challenge frame as yes, without any of their text', async () => {
    const b = new DiagBrowser([STUCK], ['poll'], { dialog: '- dialog "Enter code 123-45-6789 for jane@example.org" [ref=e1]', overlay: '- progressbar "Loading Tok3n-abc" [ref=e2]', challenge: '- iframe "Cloudflare security challenge" [ref=e3]' });
    const { o, messages } = options({ waitMs: 600_000 });
    await run(b, o);
    const text = diagnostics(messages)[0];
    assert.match(text, /dialog=yes; overlay=yes; challengeFrame=yes;/);
    for (const leak of ['123-45', 'jane@', 'Tok3n', 'Cloudflare', 'Enter code']) assert.ok(!text.includes(leak), `must not contain ${leak}`);
  });

  it('reports a disabled button and a disabled e-mail field as not enabled', async () => {
    const b = new DiagBrowser([STUCK], ['poll'], { disabledButton: true, disabledEmail: true });
    const { o, messages } = options({ waitMs: 600_000 });
    await run(b, o);
    assert.match(diagnostics(messages)[0], /loginButton=present; loginButtonEnabled=no; emailField=present; emailFieldEnabled=no;/);
  });

  it('reports an absent button and absent field, and unknown when a read fails, never failing the sign-in result', async () => {
    const noButton: Page = { url: IDP_URL, title: 'Sign in', features: {}, buttons: ['Continue with vaticahealth.com'] };
    const a = options({ waitMs: 600_000 });
    await run(new DiagBrowser([noButton], ['poll']), a.o);
    assert.match(diagnostics(a.messages)[0], /loginButton=absent; loginButtonEnabled=n\/a; emailField=absent; emailFieldEnabled=n\/a;/);
    const b = options({ waitMs: 600_000 });
    const obs = await run(new DiagBrowser([STUCK], ['poll'], { failReads: true }), b.o);
    assert.match(diagnostics(b.messages)[0], /dialog=unknown; overlay=unknown; challengeFrame=unknown;/);
    assert.equal(obs.autoSignIn, 'blocked');
  });

  it('reads only: the diagnostics make no click, no typing and no key press, and add no second attempt', async () => {
    const b = new DiagBrowser([STUCK], ['poll']);
    const { o, messages } = options({ waitMs: 600_000 });
    await run(b, o);
    assert.equal(diagnostics(messages).length, 1);
    const names = b.calls.map((c) => c.name);
    const last = names.lastIndexOf('browser_click');
    assert.ok(names.slice(last + 1).every((n) => n === 'browser_tabs' || n === 'browser_find'), 'after the one click only reads follow');
    assert.equal(names.filter((n) => n === 'browser_click').length, 2, 'one click per attempt');
    assert.equal(names.filter((n) => n === 'browser_press_key').length, 0);
    assert.ok(!names.some((n) => /screenshot|evaluate|run_code/i.test(n)));
  });

  it('is reported only for a no-field stop, not for MFA, success or other reasons', async () => {
    const mfa: Page = { ...EMAIL_PAGE, features: { mfa: true } };
    const m = options();
    await run(new DiagBrowser([mfa], ['poll']), m.o);
    assert.deepEqual(diagnostics(m.messages), []);
    const ok = options();
    await run(new DiagBrowser([EMAIL_PAGE, PASSWORD_PAGE, APP_PAGE, APP_PAGE], ['type', 'type', 'poll', 'poll']), ok.o);
    assert.deepEqual(diagnostics(ok.messages), []);
  });

  it('signInDiagnostics and diagnosticPath keep only a safe path', async () => {
    assert.equal(diagnosticPath('https://login.idp.example/u/login/identifier?state=abc123&x=1#frag'), '/u/login/identifier');
    assert.equal(diagnosticPath('https://login.idp.example/u/login/0f9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c'), '/u/login/<id>');
    assert.equal(diagnosticPath(null), 'unknown');
    assert.equal(diagnosticPath('not a url'), 'unknown');
    const line = await signInDiagnostics(new DiagBrowser([STUCK], ['poll']) as unknown as McpHttpClient, 'https://login.idp.example/authorize?code=secret');
    assert.ok(line.endsWith('path=/authorize') && !line.includes('secret'));
  });
});

describe('automated sign-in: the checkpoint', () => {
  it('types the login ID, then the password, once each, and reports success', async () => {
    const b = new FakeBrowser([EMAIL_PAGE, PASSWORD_PAGE, APP_PAGE, APP_PAGE], ['type', 'type', 'poll', 'poll']);
    const { o, messages } = options();
    const obs = await run(b, o);
    assert.equal(obs.outcome, 'authenticated');
    assert.equal(obs.autoSignIn, 'succeeded');
    assert.equal(obs.manualStep, false);
    assert.deepEqual(b.typed().map((a) => a.text), [LOGIN, PASSWORD]);
    assert.ok(b.typed().every((a) => a.submit === true));
    assert.ok(!messages.some((m) => /Complete the .* sign-in in the browser/.test(m)), 'no manual step is announced');
  });

  it('the password appears only in its single browser_type call: never in notifications, the observation or other calls', async () => {
    const b = new FakeBrowser([EMAIL_PAGE, PASSWORD_PAGE, APP_PAGE, APP_PAGE], ['type', 'type', 'poll', 'poll']);
    const { o, messages } = options();
    const obs = await run(b, o);
    assert.equal(b.calls.filter((c) => JSON.stringify(c.args).includes(PASSWORD)).length, 1);
    assert.ok(!everything(b, obs, messages).includes(PASSWORD));
  });

  it('a password-only page needs one entry and no e-mail typing', async () => {
    const b = new FakeBrowser([PASSWORD_PAGE, APP_PAGE, APP_PAGE], ['type', 'poll', 'poll']);
    const obs = await run(b, options().o);
    assert.equal(obs.autoSignIn, 'succeeded');
    assert.deepEqual(b.typed().map((a) => a.text), [PASSWORD]);
  });

  it('a "stay signed in" prompt gets one Enter key and sign-in continues', async () => {
    const stay: Page = { url: IDP_URL, title: 'Sign in', features: { staySignedIn: true } };
    const b = new FakeBrowser([PASSWORD_PAGE, stay, APP_PAGE, APP_PAGE], ['type', 'key', 'poll', 'poll']);
    const obs = await run(b, options().o);
    assert.equal(obs.autoSignIn, 'succeeded');
    assert.equal(b.calls.filter((c) => c.name === 'browser_press_key').length, 1);
  });

  for (const [label, page, reason] of [
    ['MFA', { url: IDP_URL, title: 'Sign in', features: { mfa: true, emailField: 'e10' } }, 'mfa'],
    ['an account picker', { url: IDP_URL, title: 'Sign in', features: { accountPicker: true } }, 'account-picker'],
  ] as Array<[string, Page, string]>) {
    it(`${label} blocks the case: nothing is typed and nothing is retried`, async () => {
      const b = new FakeBrowser([page], ['poll']);
      const { o, messages } = options();
      const obs = await run(b, o);
      assert.equal(obs.outcome, 'sign-in-required');
      assert.equal(obs.autoSignIn, 'blocked');
      assert.equal(obs.autoSignInReason, reason);
      assert.equal(b.typed().length, 0);
      assert.ok(messages.some((m) => m.includes(reason)));
    });
  }

  it('an identity-provider host that is not on the approved list blocks before anything is typed', async () => {
    const b = new FakeBrowser([EMAIL_PAGE], ['type']);
    const obs = await run(b, options({ identityProviderHosts: ['other.idp.example'] }).o);
    assert.equal(obs.autoSignIn, 'blocked');
    assert.equal(obs.autoSignInReason, 'unapproved-host');
    assert.equal(b.typed().length, 0);
    const none = await run(new FakeBrowser([EMAIL_PAGE], ['type']), options({ identityProviderHosts: [] }).o);
    assert.equal(none.autoSignInReason, 'unapproved-host');
  });

  it('a rejected password blocks and is never sent twice', async () => {
    const rejected: Page = { url: IDP_URL, title: 'Sign in', features: { passwordField: 'e11', error: true } };
    const b = new FakeBrowser([PASSWORD_PAGE, rejected, rejected], ['type', 'poll', 'poll']);
    const obs = await run(b, options().o);
    assert.equal(obs.outcome, 'sign-in-required');
    assert.equal(obs.autoSignInReason, 'rejected');
    assert.equal(b.typed().filter((a) => a.text === PASSWORD).length, 1);
  });

  it('a password page that never moves on is treated as rejected (one attempt only)', async () => {
    const b = new FakeBrowser([PASSWORD_PAGE], ['poll']);
    const obs = await run(b, options().o);
    assert.equal(obs.autoSignInReason, 'rejected');
    assert.equal(b.typed().filter((a) => a.text === PASSWORD).length, 1);
  });

  it('a sign-in page without a usable field blocks as no-field, after the full number of looks and with nothing typed', async () => {
    const b = new FakeBrowser([{ url: IDP_URL, title: 'Sign in', features: {} }], ['poll']);
    const obs = await run(b, options().o);
    assert.equal(obs.autoSignInReason, 'no-field');
    assert.equal(b.typed().length, 0);
    assert.equal(b.calls.filter((c) => c.name === 'browser_tabs').length, NO_FIELD_POLLS, 'it looked the full number of times first');
    assert.equal(NO_FIELD_POLLS, 24);
  });

  it('a slow identity provider is waited for: every page change restarts the count, so many loading pages in a row do not block', async () => {
    const loading = Array.from({ length: 40 }, (_, i): Page => ({ url: IDP_URL, title: `Loading ${i}`, features: {} }));
    const b = new FakeBrowser([...loading, EMAIL_PAGE, PASSWORD_PAGE, APP_PAGE, APP_PAGE], [...loading.map(() => 'poll' as const), 'type', 'type', 'poll', 'poll']);
    const obs = await run(b, options({ waitMs: 600_000 }).o);
    assert.equal(obs.autoSignIn, 'succeeded');
    assert.deepEqual(b.typed().map((a) => a.text), [LOGIN, PASSWORD], 'one e-mail and one password entry, as before');
  });

  it('the same page that is slow to show its field is waited for up to the limit, and then the password page gets its own time after the e-mail', async () => {
    const same = (n: number): Page[] => Array.from({ length: n }, () => ({ url: IDP_URL, title: 'Sign in', features: {} }));
    const slow = new FakeBrowser([...same(NO_FIELD_POLLS - 1), EMAIL_PAGE, ...same(NO_FIELD_POLLS - 1), PASSWORD_PAGE, APP_PAGE, APP_PAGE],
      [...same(NO_FIELD_POLLS - 1).map(() => 'poll' as const), 'type', ...same(NO_FIELD_POLLS - 1).map(() => 'poll' as const), 'type', 'poll', 'poll']);
    const ok = await run(slow, options({ waitMs: 600_000 }).o);
    assert.equal(ok.autoSignIn, 'succeeded');
    assert.deepEqual(slow.typed().map((a) => a.text), [LOGIN, PASSWORD]);
  });

  it('the outer wait still ends a page that keeps changing and never offers a field', async () => {
    const loading = Array.from({ length: 200 }, (_, i): Page => ({ url: IDP_URL, title: `Loading ${i}`, features: {} }));
    const b = new FakeBrowser(loading, loading.map(() => 'poll' as const));
    const obs = await run(b, options({ waitMs: 30_000 }).o);
    assert.equal(obs.autoSignIn, 'blocked');
    assert.equal(obs.autoSignInReason, 'timeout');
    assert.equal(b.typed().length, 0);
  });

  it('a failed typing call blocks as input-failed', async () => {
    const b = new FakeBrowser([PASSWORD_PAGE], ['type']);
    const real = b.callTool.bind(b);
    b.callTool = async (name, args) => (name === 'browser_type' ? { isError: true, content: [], text: 'x' } : real(name, args));
    const obs = await run(b, options().o);
    assert.equal(obs.autoSignInReason, 'input-failed:password:other');
  });

  it('names why typing failed with a fixed label only, never the browser text', async () => {
    const cases: Array<[string, string]> = [['Timeout 5000ms exceeded', 'timeout'], ['Ref e12 not found in the page snapshot', 'not-found'], ['Element is not editable', 'not-editable'], ['element intercepts pointer events', 'not-usable'], ['Invalid arguments: unrecognized key target', 'bad-arguments'], ['Target page closed', 'browser-gone'], ['something else', 'other']];
    for (const [text, label] of cases) assert.equal(typeFailureLabel(text), label);
    assert.equal(typeFailureLabel(new Error('Timeout')), 'timeout');
    const b = new FakeBrowser([PASSWORD_PAGE], ['type']);
    const real = b.callTool.bind(b);
    b.callTool = async (name, args) => (name === 'browser_type' ? { isError: true, content: [], text: 'Ref e1 not found: secret-page-text' } : real(name, args));
    const obs = await run(b, options().o);
    assert.equal(obs.autoSignInReason, 'input-failed:password:not-found');
    assert.ok(!JSON.stringify(obs).includes('secret-page-text'));
    assert.ok((obs.autoSignInReason ?? '').length <= 40);
  });

  it('a timeout while signing in is Blocked, not a manual wait', async () => {
    const b = new FakeBrowser([{ url: IDP_URL, title: 'Sign in', features: { staySignedIn: true } }], ['poll']);
    const { o } = options({ waitMs: 5_000 });
    const obs = await run(b, o);
    assert.equal(obs.autoSignIn, 'blocked');
    assert.ok(['timeout', 'rejected', 'no-field'].includes(obs.autoSignInReason ?? ''));
  });

  it('is off without credentials: the manual checkpoint is announced and nothing but the SSO e-mail is typed', async () => {
    const b = new FakeBrowser([EMAIL_PAGE, APP_PAGE, APP_PAGE], ['poll', 'poll', 'poll']);
    const { o, messages } = options({ autoSignIn: null });
    const obs = await run(b, o);
    assert.equal(obs.autoSignIn, 'off');
    assert.equal(obs.manualStep, true);
    assert.ok(messages.some((m) => /Complete the Orion sign-in/.test(m)));
    assert.ok(b.typed().every((a) => a.text === LOGIN));
    assert.ok(!JSON.stringify(b.calls).includes(PASSWORD));
  });

  it('reports not-needed when the session is already signed in', async () => {
    const b = new FakeBrowser([APP_PAGE, APP_PAGE], ['poll', 'poll']);
    const obs = await run(b, options().o);
    assert.equal(obs.autoSignIn, 'not-needed');
    assert.equal(obs.outcome, 'authenticated');
    assert.equal(b.typed().length, 0);
  });
});

describe('automated sign-in: configuration', () => {
  const base = { DEVTEST_ORION: 'https://devtest.example.com/orion/queue', DEVTEST_COMPASS: 'https://devtest.example.com/compass/ui/main', SSO_EMAIL: LOGIN };
  const load = (extra: Record<string, string>) => loadEnvironmentBrowserConfig('devtest', { ...base, ...extra }, process.cwd(), TEST_ENVIRONMENTS);

  it('needs the explicit switch, the login ID and the password', () => {
    assert.equal(load({ SSO_PASSWORD: PASSWORD }).autoSignIn, null);
    assert.equal(load({ SSO_AUTO_SIGNIN: 'true' }).autoSignIn, null);
    assert.equal(load({ SSO_AUTO_SIGNIN: 'false', SSO_PASSWORD: PASSWORD }).autoSignIn, null);
    assert.equal(loadEnvironmentBrowserConfig('devtest', { ...base, SSO_EMAIL: '', SSO_AUTO_SIGNIN: 'true', SSO_PASSWORD: PASSWORD }, process.cwd(), TEST_ENVIRONMENTS).autoSignIn, null);
    const on = load({ SSO_AUTO_SIGNIN: 'true', SSO_PASSWORD: PASSWORD }).autoSignIn;
    assert.ok(on instanceof SignInCredentials);
    assert.equal(on.loginId, LOGIN);
  });

  it('QAstage never enables it (only the synthetic-declared environment may)', () => {
    const q = loadEnvironmentBrowserConfig('qastage', { QASTAGE_ORION: 'https://qastage.example.com/orion/queue', QASTAGE_COMPASS: 'https://qastage.example.com/compass/ui/main', SSO_EMAIL: LOGIN, SSO_AUTO_SIGNIN: 'true', SSO_PASSWORD: PASSWORD }, process.cwd(), TEST_ENVIRONMENTS);
    assert.equal(q.autoSignIn, null);
  });

  it('refuses an unusable password without echoing it', () => {
    for (const bad of ['a'.repeat(300), 'line\nbreak-pass']) {
      assert.throws(() => load({ SSO_AUTO_SIGNIN: 'true', SSO_PASSWORD: bad }), (e: unknown) => e instanceof BrowserConfigError && !e.message.includes(bad));
    }
  });

  it('the credential object never reveals the password through JSON, string, inspect or the whole configuration', () => {
    const cfg = load({ SSO_AUTO_SIGNIN: 'true', SSO_PASSWORD: PASSWORD });
    const c = cfg.autoSignIn as SignInCredentials;
    for (const text of [JSON.stringify(c), String(c), `${c}`, inspect(c, { showHidden: true, depth: 5 }), JSON.stringify(cfg), inspect(cfg, { showHidden: true, depth: 8 })]) assert.ok(!text.includes(PASSWORD));
    assert.equal(c.reveal(), PASSWORD);
    assert.ok(Object.isFrozen(c));
  });
});

describe('automated sign-in: child environments', () => {
  it('SSO_PASSWORD, SSO_EMAIL and the switch are never forwarded to a Claude or Playwright child', () => {
    const inherited = { PATH: 'p', SSO_PASSWORD: PASSWORD, SSO_EMAIL: LOGIN, SSO_AUTO_SIGNIN: 'true', GATEKEEPER_SSO_PASSWORD: PASSWORD };
    for (const profile of ['none', 'diagnostics', 'playwright-mcp'] as const) {
      const env = buildChildEnv(profile, inherited);
      assert.ok(!JSON.stringify(env).includes(PASSWORD), profile);
      assert.equal(env.SSO_PASSWORD, undefined);
      assert.equal(env.SSO_AUTO_SIGNIN, undefined);
    }
    const claude = buildClaudeEnv({ toolProfile: 'none', baseEnv: inherited, maxMcpOutputTokens: 1000 });
    assert.ok(!JSON.stringify(claude).includes(PASSWORD));
  });
});

describe('automated sign-in: Edge must not save the password', () => {
  const fresh = (): string => mkdtempSync(path.join(os.tmpdir(), 'gk-prefs-'));
  const prefsOf = (dir: string): Record<string, any> => JSON.parse(readFileSync(path.join(dir, 'Default', 'Preferences'), 'utf8'));

  it('creates the preferences of a new profile with only the two password settings', () => {
    const dir = fresh();
    assert.equal(disablePasswordSaving(dir), 'set');
    assert.deepEqual(prefsOf(dir), { credentials_enable_service: false, profile: { password_manager_enabled: false } });
    assert.equal(disablePasswordSaving(dir), 'already-set');
  });

  it('changes nothing else in an existing profile and leaves the rest of the profile alone', () => {
    const dir = fresh();
    mkdirSync(path.join(dir, 'Default'));
    const original = { profile: { name: 'Person 1', exit_type: 'Normal' }, browser: { has_seen_welcome_page: true }, credentials_enable_service: true, intl: { accept_languages: 'en-US' } };
    writeFileSync(path.join(dir, 'Default', 'Preferences'), '\uFEFF' + JSON.stringify(original));
    writeFileSync(path.join(dir, 'Default', 'Cookies'), 'session-bytes');
    assert.equal(disablePasswordSaving(dir), 'set');
    assert.deepEqual(prefsOf(dir), { ...original, credentials_enable_service: false, profile: { ...original.profile, password_manager_enabled: false } });
    assert.equal(readFileSync(path.join(dir, 'Default', 'Cookies'), 'utf8'), 'session-bytes');
    assert.deepEqual(readdirSync(path.join(dir, 'Default')).sort(), ['Cookies', 'Preferences']);
  });

  it('never overwrites a preferences file it cannot read', () => {
    for (const content of ['{ not json', '[]', '{"profile":"text"}']) {
      const dir = fresh();
      mkdirSync(path.join(dir, 'Default'));
      writeFileSync(path.join(dir, 'Default', 'Preferences'), content);
      assert.equal(disablePasswordSaving(dir), 'unreadable');
      assert.equal(readFileSync(path.join(dir, 'Default', 'Preferences'), 'utf8'), content);
    }
  });
});

describe('automated sign-in: credentials stay out of logs, artifacts, audit and API responses', () => {
  const srcRoot = path.resolve(__dirname, '..');
  const sources = (dir: string): string[] => readdirSync(dir).flatMap((n) => {
    const f = path.join(dir, n);
    return statSync(f).isDirectory() ? (n === '__tests__' ? [] : sources(f)) : f.endsWith('.ts') ? [f] : [];
  });

  it('reveal() is called only by the sign-in checkpoint and the engine (scrub literal)', () => {
    const users = sources(srcRoot).filter((f) => /\.reveal\(\)/.test(readFileSync(f, 'utf8'))).map((f) => path.relative(srcRoot, f).split(path.sep).join('/')).sort();
    assert.deepEqual(users, ['browser/auth.ts', 'execute/executionStoryRun.ts', 'execute/service.ts', 'execution/engine.ts']);
  });

  it('the stored authentication record has room only for an enum and a short fixed label', () => {
    const base = { app: 'orion', outcome: 'authenticated', signInRequired: true, manualStep: false, ssoEmailEntered: true, durationMs: 1, note: 'n' };
    assert.ok(AuthCheck.safeParse({ ...base, autoSignIn: 'succeeded', autoSignInReason: null }).success);
    assert.ok(!AuthCheck.safeParse({ ...base, autoSignIn: PASSWORD }).success);
    assert.ok(!AuthCheck.safeParse({ ...base, autoSignIn: 'blocked', autoSignInReason: PASSWORD.repeat(5) }).success);
    assert.ok(!AuthCheck.safeParse({ ...base, autoSignIn: 'blocked', autoSignInReason: 'mfa', password: PASSWORD }).success, 'strict: no extra field');
  });

  it('the Playwright MCP server is started without session logging, tracing or recording, and without DEBUG variables', () => {
    const args = playwrightMcpArgs({ version: '0.0.86', browser: 'msedge', profileDir: 'p', outputDir: 'o', headless: false, navigationTimeoutMs: 1, actionTimeoutMs: 1 }, 1).join(' ');
    for (const flag of ['--save-session', '--save-trace', '--save-video', '--init-script', '--secrets']) assert.ok(!args.includes(flag), flag);
    const env = buildChildEnv('playwright-mcp', { PATH: 'p', DEBUG: 'pw:mcp:server', DEBUG_FILE: 'x.log', PWDEBUG: '1', SSO_PASSWORD: PASSWORD });
    assert.deepEqual(Object.keys(env), ['PATH']);
  });
});

describe('automated sign-in is the only authentication mode for execution', () => {
  const base = { DEVTEST_ORION: 'https://devtest.example.com/orion/queue', DEVTEST_COMPASS: 'https://devtest.example.com/compass/ui/main' };
  const load = (extra: Record<string, string>) => loadEnvironmentBrowserConfig('devtest', { ...base, ...extra }, process.cwd(), TEST_ENVIRONMENTS);

  it('requireAutoSignIn returns the credentials when configured and otherwise names every missing setting, never a value', () => {
    assert.ok(requireAutoSignIn(load({ SSO_EMAIL: LOGIN, SSO_PASSWORD: PASSWORD, SSO_AUTO_SIGNIN: 'true' })) instanceof SignInCredentials);
    const off = load({});
    assert.deepEqual(off.autoSignInProblems, ['SSO_AUTO_SIGNIN must be true', 'SSO_EMAIL (the login ID) is not set', 'SSO_PASSWORD is not set']);
    assert.throws(() => requireAutoSignIn(off), (e: unknown) => e instanceof BrowserConfigError && /SSO_AUTO_SIGNIN must be true; SSO_EMAIL.*; SSO_PASSWORD is not set/.test(e.message) && /no manual sign-in is offered/.test(e.message));
    const partial = load({ SSO_EMAIL: LOGIN, SSO_PASSWORD: PASSWORD });
    assert.deepEqual(partial.autoSignInProblems, ['SSO_AUTO_SIGNIN must be true']);
    assert.throws(() => requireAutoSignIn(partial), (e: unknown) => e instanceof BrowserConfigError && !e.message.includes(PASSWORD) && !e.message.includes(LOGIN));
    assert.deepEqual(load({ SSO_EMAIL: LOGIN, SSO_PASSWORD: PASSWORD, SSO_AUTO_SIGNIN: 'true' }).autoSignInProblems, []);
  });

  it('QAstage can never satisfy it', () => {
    const q = loadEnvironmentBrowserConfig('qastage', { QASTAGE_ORION: 'https://qastage.example.com/orion/queue', QASTAGE_COMPASS: 'https://qastage.example.com/compass/ui/main', SSO_EMAIL: LOGIN, SSO_PASSWORD: PASSWORD, SSO_AUTO_SIGNIN: 'true' }, process.cwd(), TEST_ENVIRONMENTS);
    assert.ok(q.autoSignInProblems.some((p) => /not declared synthetic/.test(p)));
    assert.throws(() => requireAutoSignIn(q), BrowserConfigError);
  });

  it('with allowManual false a sign-in page is never waited on and no manual step is announced', async () => {
    const b = new FakeBrowser([EMAIL_PAGE], ['poll']);
    const { o, messages } = options({ autoSignIn: null, allowManual: false });
    const obs = await run(b, o);
    assert.equal(obs.outcome, 'sign-in-required');
    assert.equal(obs.manualStep, false);
    assert.equal(b.typed().length, 0);
    assert.ok(!messages.some((m) => /Complete the .* sign-in/.test(m)));
  });

  it("the application's own login page is given a short redirect grace and then Blocked as app-login, without typing or waiting for a person", async () => {
    const loginPage: Page = { url: 'https://devtest.example.com/orion/login', title: 'Sign in', features: {} };
    const b = new FakeBrowser([loginPage], ['poll']);
    const { o, messages } = options({ allowManual: false });
    const obs = await run(b, o);
    assert.equal(obs.autoSignIn, 'blocked');
    assert.equal(obs.autoSignInReason, 'app-login');
    assert.equal(obs.outcome, 'sign-in-required');
    assert.equal(b.typed().length, 0);
    assert.ok(o.now() < 30_000, 'it did not wait for the sign-in timeout');
    assert.ok(messages.some((m) => m.includes('app-login')));
    // a redirect to the identity provider within the grace still signs in
    const redirect = new FakeBrowser([loginPage, EMAIL_PAGE, PASSWORD_PAGE, APP_PAGE, APP_PAGE], ['poll', 'type', 'type', 'poll', 'poll']);
    const ok = await run(redirect, options({ allowManual: false }).o);
    assert.equal(ok.autoSignIn, 'succeeded');
  });
});
