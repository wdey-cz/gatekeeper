import type { AppTarget, SignInCredentials } from './config';
import type { McpHttpClient } from './mcpClient';
import { classify, firstTextboxRef, foundMatch, IDP_PATTERNS, originOf, parseTabs, safeLocation, type IdpFeature, type Location } from './observe';

/**
 * The trusted sign-in checkpoint (Milestone 4A, shared with Milestone 4B.2 execution). Only the backend
 * reads tab URLs and titles here; nothing is sent to Claude. It may enter the configured SSO email once
 * and never a password; the person completes the rest (password, MFA, device check) in the visible Edge
 * window. It never selects or switches accounts.
 *
 * Execution uses automated sign-in only: callers pass `autoSignIn` and `allowManual: false`, and a person is never waited for. Without `autoSignIn`
 * (the 4A browser check) the manual checkpoint below still applies.
 *
 * Automated sign-in (AGENTS.md, "Automated sign-in policy"): only when the caller passes the dedicated test account (`autoSignIn`, which
 * configuration builds only for a synthetic Devtest environment). Then, and only on a page of an approved identity-provider host, this
 * checkpoint types the login ID and the password with its own client; nothing is sent to Claude and no value is ever returned, logged or notified.
 * One attempt per call: a rejected password, MFA, an account picker, an unapproved host or any unexpected page stops it and the case is Blocked
 * (outcome `sign-in-required`); there is no retry and no manual fallback while it is on. MFA is never answered or bypassed.
 */

export interface AuthObservation {
  app: AppTarget['key'];
  outcome: 'authenticated' | 'sign-in-required' | 'timeout' | 'unreachable' | 'error';
  signInRequired: boolean;
  manualStep: boolean;
  /** Origins visited, in order (no paths, no query strings). */
  origins: string[];
  identityProviderOrigins: string[];
  locations: Location[];
  features: Record<IdpFeature, boolean>;
  ssoEmailEntered: boolean;
  /** `off`: not enabled for this call. `not-needed`: enabled, no sign-in was required. `succeeded` / `blocked`: it ran. */
  autoSignIn: 'off' | 'not-needed' | 'succeeded' | 'blocked';
  /** A fixed label (mfa, account-picker, unapproved-host, rejected, input-failed:<field>:<why>, no-field, app-login, timeout), never page text. */
  autoSignInReason: string | null;
  durationMs: number;
  landingTitle: string | null;
  landingPath: string | null;
}

export interface AuthWaitOptions {
  appHosts: string[];
  allowManual: boolean;
  waitMs: number;
  ssoEmail: string | null;
  prefillSsoEmail: boolean;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** Shared across calls of one run: the SSO email is entered at most once per run. */
  emailState?: { entered: boolean };
  notify: { error: (m: string) => void; info: (title: string, detail: string) => void; action: (m: string) => void };
  signal?: AbortSignal;
  /** The dedicated test account; absent or null means automated sign-in is off. */
  autoSignIn?: SignInCredentials | null;
  /** Identity-provider hosts the credentials may be typed on (the approved environment record), never derived from the page. */
  identityProviderHosts?: readonly string[];
}

type Seen = Partial<Record<IdpFeature, string | null>>; // feature seen on this page -> the first textbox reference of the match, if any
interface AutoState {
  emailTyped: boolean; passwordTyped: boolean;
  /** Looks at the current sign-in page that found nothing to type. Reset whenever the page changes or the e-mail was entered. */
  polls: number;
  /** A comparison key of the current page (address and title), kept in memory only: never stored, logged or shown. */
  pageKey: string;
  afterPassword: number; stayKeySent: boolean; appLoginPolls: number;
  /** The one click on the sign-in button after the e-mail was entered: null = not tried, else a fixed label (`clicked`, `no-button`, `click-failed`). */
  loginClick: string | null;
  /** The one refresh of the sign-in page (owner decision: at most one refresh and one retry per sign-in). */
  refreshed: boolean;
}

/**
 * Looks (2.5 s apart, about a minute) at one sign-in page with no field to type before the checkpoint gives up with `no-field`. A page that is still
 * loading or redirecting is given this time again each time it changes, so a slow identity provider is waited for; a page that stays as it is
 * and offers nothing to type is not. The overall wait (`waitMs`) is still the outer bound.
 */
export const NO_FIELD_POLLS = 24;
/** The pause between two sign-in steps that touch the page (before the sign-in click, and before the Enter that replaces a failed click). */
export const STEP_PAUSE_MS = 3000;
/** Looks (2.5 s apart, about 20 s) at an unchanged sign-in page after the e-mail was entered and the sign-in click or Enter was tried, before the page is refreshed once. */
export const REFRESH_AFTER_POLLS = 8;

export async function currentTab(c: McpHttpClient): Promise<{ url: string | null; title: string | null; tabs: number }> {
  const r = await c.callTool('browser_tabs', { action: 'list' });
  const tabs = parseTabs(r.text);
  const cur = tabs.find((t) => t.current) ?? tabs[0];
  return { url: cur?.url ?? null, title: cur?.title ?? null, tabs: tabs.length };
}

/** Polls an application login page may take to redirect to the identity provider before it is treated as a sign-in this checkpoint cannot perform. */
const APP_LOGIN_GRACE_POLLS = 3;

/** Waits for the authenticated application, optionally with a visible manual sign-in checkpoint. */
export async function waitForApplication(c: McpHttpClient, app: AppTarget, o: AuthWaitOptions): Promise<AuthObservation> {
  const t0 = o.now();
  const obs: AuthObservation = {
    app: app.key, outcome: 'error', signInRequired: false, manualStep: false, origins: [], identityProviderOrigins: [], locations: [],
    features: { emailField: false, passwordField: false, accountPicker: false, mfa: false, staySignedIn: false, error: false },
    ssoEmailEntered: false, autoSignIn: o.autoSignIn ? 'not-needed' : 'off', autoSignInReason: null, durationMs: 0, landingTitle: null, landingPath: null,
  };
  const auto: AutoState = { emailTyped: false, passwordTyped: false, polls: 0, pageKey: '', afterPassword: 0, stayKeySent: false, appLoginPolls: 0, loginClick: null, refreshed: false };
  const block = (reason: string): void => {
    obs.autoSignIn = 'blocked'; obs.autoSignInReason = reason; obs.manualStep = false; obs.outcome = 'sign-in-required';
    o.notify.error(`Automated sign-in stopped (${reason}); the case is Blocked. Nothing was retried and no value is shown.`);
  };
  let stable = 0;
  let announced = false;
  let errors = 0;
  const announcedFeatures = new Set<IdpFeature>();
  for (;;) {
    if (o.signal?.aborted) { obs.outcome = 'error'; break; }
    let st: { url: string | null; title: string | null };
    try { st = await currentTab(c); errors = 0; } catch (e) { if (++errors >= 3) { o.notify.error(`Browser state unavailable: ${(e as Error).message}`); obs.outcome = 'error'; break; } await o.sleep(2000); continue; }
    const origin = originOf(st.url);
    if (origin && obs.origins[obs.origins.length - 1] !== origin) obs.origins.push(origin);
    const loc = classify(st.url, st.title, app, o.appHosts);
    if (obs.locations[obs.locations.length - 1] !== loc) obs.locations.push(loc);
    if (loc === 'app') {
      if (++stable >= 2) { obs.outcome = 'authenticated'; if (o.autoSignIn && auto.passwordTyped) obs.autoSignIn = 'succeeded'; obs.landingTitle = st.title; obs.landingPath = safeLocation(st.url); break; }
    } else stable = 0;
    if (loc === 'identity-provider' || loc === 'app-login') {
      obs.signInRequired = true;
      if (loc === 'identity-provider' && origin && !obs.identityProviderOrigins.includes(origin)) obs.identityProviderOrigins.push(origin);
      // Feature detection on sign-in pages only, locally; the matched text is never stored or shown.
      const seen: Seen = {};
      for (const f of Object.keys(IDP_PATTERNS) as IdpFeature[]) {
        try {
          const r = await c.callTool('browser_find', { regex: IDP_PATTERNS[f], maxResults: 2 });
          if (foundMatch(r.text)) {
            obs.features[f] = true;
            seen[f] = firstTextboxRef(r.text);
            const alreadyEntered = o.emailState?.entered ?? obs.ssoEmailEntered;
            if (f === 'emailField' && !o.autoSignIn && o.prefillSsoEmail && o.ssoEmail && !alreadyEntered && o.allowManual) {
              const ref = firstTextboxRef(r.text);
              if (ref) {
                const typed = await c.callTool('browser_type', { element: 'sign-in email field', target: ref, text: o.ssoEmail });
                if (!typed.isError) {
                  obs.ssoEmailEntered = true;
                  if (o.emailState) o.emailState.entered = true;
                  o.notify.info('Configured SSO account entered on the sign-in page', 'SSO_EMAIL; no password is entered by the tool');
                }
              }
            }
          }
        } catch { /* detection is best effort */ }
      }
      if (o.autoSignIn) {
        // Hands-free: only the trusted checkpoint acts, only on an approved identity-provider host; no manual step is announced and a person is never waited for.
        if (loc === 'identity-provider') {
          // A different page (address or title) restarts the count of looks without a field: it is still loading or moving on.
          const pageKey = `${st.url ?? ''}\n${st.title ?? ''}`;
          if (pageKey !== auto.pageKey) { auto.pageKey = pageKey; auto.polls = 0; }
          const reason = await autoStep(c, o, o.autoSignIn, auto, origin, seen, obs, st.url);
          if (reason) {
            block(reason);
            if (reason.startsWith('no-field')) o.notify.info('Sign-in diagnostics', await signInDiagnostics(c, st.url));
            break;
          }
        } else if (++auto.appLoginPolls > APP_LOGIN_GRACE_POLLS) {
          // The application's own login page: a redirect to the identity provider is given a few polls; after that nothing here can sign in, so the case is Blocked.
          block('app-login'); break;
        }
      } else if (!o.allowManual) { obs.outcome = 'sign-in-required'; break;
      } else if (!announced) {
        announced = true;
        obs.manualStep = true;
        o.notify.action(`Complete the ${app.label} sign-in in the browser window (${origin ?? 'sign-in page'}). Use the configured SSO account; do not switch accounts. Waiting up to ${Math.round(o.waitMs / 60_000)} min.`);
      }
      if (!o.autoSignIn) for (const f of ['accountPicker', 'mfa', 'staySignedIn', 'error'] as IdpFeature[]) {
        if (obs.features[f] && !announcedFeatures.has(f)) {
          announcedFeatures.add(f);
          o.notify.info(`Sign-in page shows: ${{ accountPicker: 'account selection', mfa: 'a multi-factor or approval step', staySignedIn: 'a "stay signed in" prompt', error: 'an error message' }[f as 'accountPicker' | 'mfa' | 'staySignedIn' | 'error']}`, 'complete it in the browser');
        }
      }
    }
    if (loc === 'browser-error' && o.now() - t0 > 5000) { obs.outcome = 'unreachable'; break; }
    if (o.now() - t0 > o.waitMs) { obs.outcome = 'timeout'; if (o.autoSignIn && obs.signInRequired) { obs.autoSignIn = 'blocked'; obs.autoSignInReason = 'timeout'; } break; }
    await o.sleep(2500);
  }
  obs.durationMs = o.now() - t0;
  return obs;
}

/**
 * Why a typing call failed, as a fixed label only. The browser's error text is inspected here and discarded: it can quote page content or the
 * element description, so it is never stored, logged or shown. Labels stay short (the stored reason is limited to 40 characters).
 */
export function typeFailureLabel(error: unknown): string {
  const t = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  if (/timeout|timed out/i.test(t)) return 'timeout';
  if (/not found|no element|stale|detached|not attached|could not find|unknown ref|invalid ref/i.test(t)) return 'not-found';
  if (/not editable|readonly|read-only|not an input|not fillable|disabled/i.test(t)) return 'not-editable';
  if (/intercept|obscur|cover|not visible|hidden|not stable|outside of the viewport/i.test(t)) return 'not-usable';
  if (/invalid|required|expected|schema|argument|unrecognized|unknown (parameter|argument)/i.test(t)) return 'bad-arguments';
  if (/closed|disconnect|econn|socket|fetch failed|crash/i.test(t)) return 'browser-gone';
  return 'other';
}

/** Labels of the sign-in button that may be clicked, matched exactly (never "Continue with …", "Forgot password" or another provider's button). */
const LOGIN_BUTTON_LABEL = /^(log ?in|sign ?in|next|continue)$/i;
const LOGIN_BUTTON_FIND = '/button[^\\n]*(log ?in|sign ?in|next|continue)/i';

/** The reference of the first button in a browser_find result whose whole accessible name is one of the fixed labels, else null. */
export function loginButtonRef(findText: string): string | null { return loginButton(findText)?.ref ?? null; }

/** The same, with whether the page's own snapshot marks the button disabled (a disabled button can only time out when clicked). */
export function loginButton(findText: string): { ref: string; disabled: boolean } | null {
  for (const line of findText.split('\n')) {
    const m = /button\s+"([^"]*)"/i.exec(line);
    if (!m || !LOGIN_BUTTON_LABEL.test(m[1].trim())) continue;
    const ref = /\[ref=(e\d+)\]/.exec(line)?.[1];
    if (ref) return { ref, disabled: /\[disabled\]/i.test(line) };
  }
  return null;
}

/** Clicks the sign-in button once. Returns a fixed label only; the page text and the click error are never kept. */
async function clickLoginButton(c: McpHttpClient): Promise<string> {
  try {
    const r = await c.callTool('browser_find', { regex: LOGIN_BUTTON_FIND, maxResults: 6 });
    const b = foundMatch(r.text) ? loginButton(r.text) : null;
    if (!b) return 'no-button';
    if (b.disabled) return 'button-disabled'; // nothing is clicked: a disabled button only times out
    const k = await c.callTool('browser_click', { element: 'sign-in button', target: b.ref });
    return k.isError ? `click-failed:${typeFailureLabel(k.text)}` : 'clicked';
  } catch (e) { return `click-failed:${typeFailureLabel(e)}`; }
}

const DIAG_DIALOG = '/\\b(dialog|alertdialog)\\b/i';
const DIAG_OVERLAY = '/progressbar|overlay|backdrop|spinner|loading/i';
const DIAG_CHALLENGE = '/iframe[^\\n]*(challenge|captcha|turnstile|security|verify|human)/i';

/** The path of an address only: no origin, query or fragment; identifier-like segments are replaced and the length is capped. */
export function diagnosticPath(url: string | null): string {
  if (!url) return 'unknown';
  try {
    const p = new URL(url).pathname.split('/').filter(Boolean).slice(0, 5).map((seg) => (/^[A-Za-z][A-Za-z_-]{0,24}$/.test(seg) ? seg : '<id>'));
    return `/${p.join('/')}`.slice(0, 48);
  } catch { return 'unknown'; }
}

/**
 * Read-only diagnostics for a sign-in that stopped with `no-field`: fixed labels only, from the page's accessibility snapshot (`browser_find`; elements
 * that are hidden are not in it, so "present" means present and visible to it). Nothing is clicked or typed, no screenshot is taken, and no page text,
 * form value, cookie or query string is read into the result: each answer is yes, no, present, absent, n/a or unknown. A failed read gives `unknown`.
 * One line, `name=value; name=value; …`, for the console and the log.
 */
export async function signInDiagnostics(c: McpHttpClient, url: string | null): Promise<string> {
  const look = async (regex: string): Promise<string | null> => {
    try { const r = await c.callTool('browser_find', { regex, maxResults: 6 }); return r.isError ? null : (foundMatch(r.text) ? r.text : ''); } catch { return null; }
  };
  const yesNo = (t: string | null): string => (t === null ? 'unknown' : t !== '' ? 'yes' : 'no');
  const dialog = await look(DIAG_DIALOG), overlay = await look(DIAG_OVERLAY), challenge = await look(DIAG_CHALLENGE);
  const button = await look(LOGIN_BUTTON_FIND), email = await look(IDP_PATTERNS.emailField);
  const b = button ? loginButton(button) : null;
  const emailLine = email ? email.split('\n').find((l) => /textbox/i.test(l)) : undefined;
  return [
    `dialog=${yesNo(dialog)}`, `overlay=${yesNo(overlay)}`, `challengeFrame=${yesNo(challenge)}`,
    `loginButton=${button === null ? 'unknown' : b ? 'present' : 'absent'}`, `loginButtonEnabled=${button === null ? 'unknown' : b ? (b.disabled ? 'no' : 'yes') : 'n/a'}`,
    `emailField=${email === null ? 'unknown' : emailLine ? 'present' : 'absent'}`, `emailFieldEnabled=${email === null ? 'unknown' : emailLine ? (/\[disabled\]/i.test(emailLine) ? 'no' : 'yes') : 'n/a'}`,
    `path=${diagnosticPath(url)}`,
  ].join('; ');
}

/** Typing needs a reference to the real field; the value goes only into this one MCP call and is never read back, logged or notified. Returns null on success, otherwise a fixed failure label. */
async function typeInto(c: McpHttpClient, element: string, ref: string, text: string): Promise<string | null> {
  try {
    const r = await c.callTool('browser_type', { element, target: ref, text, submit: true });
    return r.isError ? typeFailureLabel(r.text) : null;
  } catch (e) { return typeFailureLabel(e); }
}

/**
 * One automated sign-in step on an identity-provider page. Returns a fixed reason label when the attempt must stop (the caller blocks the case),
 * or null to keep waiting. At most one password entry per call. If the e-mail was entered but the page did not move on after the sign-in click or Enter,
 * the page is refreshed ONCE (same tab, same Edge) and the e-mail is entered and the button clicked once more; nothing else is ever repeated.
 */
async function autoStep(c: McpHttpClient, o: AuthWaitOptions, creds: SignInCredentials, st: AutoState, origin: string | null, seen: Seen, obs: AuthObservation, url: string | null = null): Promise<string | null> {
  let host = '';
  try { host = new URL(origin ?? '').hostname.toLowerCase(); } catch { /* no host */ }
  if (!host || !(o.identityProviderHosts ?? []).some((h) => h.toLowerCase() === host)) return 'unapproved-host';
  if ('mfa' in seen) return 'mfa';
  if ('accountPicker' in seen) return 'account-picker';
  if (st.passwordTyped) {
    st.afterPassword += 1;
    if ('error' in seen) return 'rejected';
    if ('staySignedIn' in seen && !st.stayKeySent) {
      // The default choice of the "stay signed in" prompt; sent once.
      st.stayKeySent = true;
      try { await c.callTool('browser_press_key', { key: 'Enter' }); } catch { /* the wait continues */ }
      return null;
    }
    // The page still asks for the sign-in after the password was sent: it was not accepted. No second attempt.
    if (st.afterPassword >= 4 && ('passwordField' in seen || 'emailField' in seen)) return 'rejected';
    return null;
  }
  const passwordRef = seen.passwordField;
  if (typeof passwordRef === 'string') {
    { const why = await typeInto(c, 'sign-in password field', passwordRef, creds.reveal()); if (why) return `input-failed:password:${why}`; }
    st.passwordTyped = true;
    return null;
  }
  const emailRef = seen.emailField;
  if (typeof emailRef === 'string' && !st.emailTyped) {
    { const why = await typeInto(c, 'sign-in account field', emailRef, creds.loginId); if (why) return `input-failed:account:${why}`; }
    st.emailTyped = true;
    st.polls = 0; // the next page (the password) is given its own time to appear
    obs.ssoEmailEntered = true;
    return null;
  }
  // Nothing to type yet (the next page is loading). A page that stays the same with no usable field for too long is not a sign-in this checkpoint understands.
  st.polls += 1;
  // The e-mail went in but the page did not move on (Enter alone did not submit it): click the sign-in button, once.
  if (st.emailTyped && st.loginClick === null && st.polls >= 2) {
    await o.sleep(STEP_PAUSE_MS); // a few seconds before the click, so a page that re-renders after the e-mail has settled
    let label = await clickLoginButton(c);
    // The click did not work (it timed out or no button was found): press Enter in the e-mail field, once. A disabled button is left alone.
    if (label.startsWith('click-failed') || label === 'no-button') {
      await o.sleep(STEP_PAUSE_MS);
      try { await c.callTool('browser_press_key', { key: 'Enter' }); label += '+enter'; } catch { label += '+enter-failed'; }
    }
    st.loginClick = label;
    if (label === 'clicked' || label.endsWith('+enter')) st.polls = 0; // the next page gets its own time to appear
    return null;
  }
  // The e-mail went in and the click or Enter was tried, yet the page did not move on: refresh this page once and start the e-mail step again (same tab, same
  // Edge, ordinary interactions only). The address is the page's own, on an already approved identity-provider host.
  if (st.emailTyped && st.loginClick !== null && !st.refreshed && st.polls >= REFRESH_AFTER_POLLS && url !== null && /^https:\/\//i.test(url)) {
    st.refreshed = true;
    try { await c.callTool('browser_navigate', { url }); } catch { return `no-field:${st.loginClick}+refresh-failed`; }
    await o.sleep(STEP_PAUSE_MS);
    st.emailTyped = false; st.loginClick = null; st.polls = 0; st.pageKey = '';
    return null;
  }
  // A fixed diagnostic suffix says how far the sign-in got; it never contains page text.
  if (st.polls < NO_FIELD_POLLS) return null;
  if (!st.emailTyped) return st.refreshed ? 'no-field:refresh-no-field' : 'no-field';
  return `no-field:${st.loginClick ?? 'email-sent'}${st.refreshed ? '+refresh' : ''}`;
}
