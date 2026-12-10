import type { AppTarget } from './config';
import type { McpHttpClient } from './mcpClient';
import { classify, firstTextboxRef, foundMatch, IDP_PATTERNS, originOf, parseTabs, safeLocation, type IdpFeature, type Location } from './observe';

/**
 * The trusted sign-in checkpoint (Milestone 4A, shared with Milestone 4B.2 execution). Only the backend
 * reads tab URLs and titles here; nothing is sent to Claude. It may enter the configured SSO email once
 * and never a password; the person completes the rest (password, MFA, device check) in the visible Edge
 * window. It never selects or switches accounts.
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
}

export async function currentTab(c: McpHttpClient): Promise<{ url: string | null; title: string | null; tabs: number }> {
  const r = await c.callTool('browser_tabs', { action: 'list' });
  const tabs = parseTabs(r.text);
  const cur = tabs.find((t) => t.current) ?? tabs[0];
  return { url: cur?.url ?? null, title: cur?.title ?? null, tabs: tabs.length };
}

/** Waits for the authenticated application, optionally with a visible manual sign-in checkpoint. */
export async function waitForApplication(c: McpHttpClient, app: AppTarget, o: AuthWaitOptions): Promise<AuthObservation> {
  const t0 = o.now();
  const obs: AuthObservation = {
    app: app.key, outcome: 'error', signInRequired: false, manualStep: false, origins: [], identityProviderOrigins: [], locations: [],
    features: { emailField: false, passwordField: false, accountPicker: false, mfa: false, staySignedIn: false, error: false },
    ssoEmailEntered: false, durationMs: 0, landingTitle: null, landingPath: null,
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
      if (++stable >= 2) { obs.outcome = 'authenticated'; obs.landingTitle = st.title; obs.landingPath = safeLocation(st.url); break; }
    } else stable = 0;
    if (loc === 'identity-provider' || loc === 'app-login') {
      obs.signInRequired = true;
      if (loc === 'identity-provider' && origin && !obs.identityProviderOrigins.includes(origin)) obs.identityProviderOrigins.push(origin);
      // Feature detection on sign-in pages only, locally; the matched text is never stored or shown.
      for (const f of Object.keys(IDP_PATTERNS) as IdpFeature[]) {
        try {
          const r = await c.callTool('browser_find', { regex: IDP_PATTERNS[f], maxResults: 2 });
          if (foundMatch(r.text)) {
            obs.features[f] = true;
            const alreadyEntered = o.emailState?.entered ?? obs.ssoEmailEntered;
            if (f === 'emailField' && o.prefillSsoEmail && o.ssoEmail && !alreadyEntered && o.allowManual) {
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
      if (!o.allowManual) { obs.outcome = 'sign-in-required'; break; }
      if (!announced) {
        announced = true;
        obs.manualStep = true;
        o.notify.action(`Complete the ${app.label} sign-in in the browser window (${origin ?? 'sign-in page'}). Use the configured SSO account; do not switch accounts. Waiting up to ${Math.round(o.waitMs / 60_000)} min.`);
      }
      for (const f of ['accountPicker', 'mfa', 'staySignedIn', 'error'] as IdpFeature[]) {
        if (obs.features[f] && !announcedFeatures.has(f)) {
          announcedFeatures.add(f);
          o.notify.info(`Sign-in page shows: ${{ accountPicker: 'account selection', mfa: 'a multi-factor or approval step', staySignedIn: 'a "stay signed in" prompt', error: 'an error message' }[f as 'accountPicker' | 'mfa' | 'staySignedIn' | 'error']}`, 'complete it in the browser');
        }
      }
    }
    if (loc === 'browser-error' && o.now() - t0 > 5000) { obs.outcome = 'unreachable'; break; }
    if (o.now() - t0 > o.waitMs) { obs.outcome = 'timeout'; break; }
    await o.sleep(2500);
  }
  obs.durationMs = o.now() - t0;
  return obs;
}
