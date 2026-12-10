import type { AppTarget } from './config';

export interface TabState { index: number; current: boolean; title: string; url: string }

/** Parses the "- N: (current) [Title](url)" lines that browser_tabs returns (verified with MCP 0.0.86). */
export function parseTabs(text: string): TabState[] {
  const tabs: TabState[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^- (\d+): (\(current\) )?\[(.*)\]\((.*)\)\s*$/.exec(line.trim());
    if (m) tabs.push({ index: Number(m[1]), current: Boolean(m[2]), title: m[3], url: m[4] });
  }
  return tabs;
}

/** Parses "- Page URL:" / "- Page Title:" from a navigation or action response. */
export function parsePage(text: string): { url: string | null; title: string | null } {
  return {
    url: /^- Page URL: (.*)$/m.exec(text)?.[1]?.trim() ?? null,
    title: /^- Page Title: (.*)$/m.exec(text)?.[1]?.trim() ?? null,
  };
}

export type Location = 'app' | 'app-login' | 'app-other' | 'identity-provider' | 'blank' | 'browser-error' | 'unknown';

const LOGIN_PATH = /(^|\/)(login|log-in|signin|sign-in|sso|saml|oauth2?|authorize|callback|auth)(\/|$|\?)/i;
const LOGIN_TITLE = /\b(sign in|log in|login|sign-in|single sign-on)\b/i;

export function classify(url: string | null, title: string | null, app: AppTarget, appHosts: string[]): Location {
  if (!url || url === 'about:blank') return 'blank';
  if (/^chrome-error:|^about:neterror/i.test(url)) return 'browser-error';
  let u: URL;
  try { u = new URL(url); } catch { return 'unknown'; }
  const host = u.hostname.toLowerCase();
  if (appHosts.includes(host)) {
    if (LOGIN_PATH.test(u.pathname) || LOGIN_TITLE.test(title ?? '')) return 'app-login';
    return u.pathname.toLowerCase().startsWith(app.pathPrefix.toLowerCase()) ? 'app' : 'app-other';
  }
  return 'identity-provider';
}

/** Origin plus path with identifiers removed; query and fragment are dropped entirely. */
export function safeLocation(url: string | null): string {
  if (!url) return '(none)';
  try {
    const u = new URL(url);
    if (u.protocol === 'data:' || u.protocol === 'about:') return `${u.protocol}…`;
    return `${u.origin}${u.pathname.replace(/[0-9a-f]{8,}|\d{3,}/gi, '<id>')}`;
  } catch {
    return '(unparseable)';
  }
}

export const originOf = (url: string | null): string | null => {
  try { return url ? new URL(url).origin : null; } catch { return null; }
};

/** Removes personal data and credentials from text before it is printed or stored. */
export function sanitizeText(text: string, literals: readonly string[] = []): string {
  let s = text;
  for (const lit of literals) if (lit) s = s.replace(new RegExp(lit.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '<sso-account>');
  return s
    .replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '<token>')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '<email>')
    .replace(/(https?:\/\/[^\s?#)\]"']+)[?#][^\s)\]"']*/g, '$1?<redacted>')
    .replace(/\b[0-9a-f]{24,}\b/gi, '<token>')
    .replace(/\b\d{5,}\b/g, '<number>')
    .replace(/\b\d{1,2}\/\d{1,2}\/\d{2,4}\b/g, '<date>')
    .replace(/\b\d{4}-\d{2}-\d{2}\b(?!T\d)/g, '<date>');
}

export function sanitizeDeep<T>(value: T, literals: readonly string[] = []): T {
  if (typeof value === 'string') return sanitizeText(value, literals) as T;
  if (Array.isArray(value)) return value.map((v) => sanitizeDeep(v, literals)) as T;
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, sanitizeDeep(v, literals)])) as T;
  }
  return value;
}

/** Identity-provider page features, detected locally (never stored or sent to Claude). */
export const IDP_PATTERNS = {
  emailField: '/textbox[^\\n]*(e-?mail|user ?name|sign in|phone|account)/i',
  passwordField: '/textbox[^\\n]*password/i',
  accountPicker: '/pick an account|choose an account|select an account|use another account|signed in accounts/i',
  mfa: '/approve sign.?in|verification code|enter (the )?code|authenticator|verify your identity|multi-?factor|two-?step|one-?time|push notification|number (shown|displayed)|duo security/i',
  staySignedIn: '/stay signed in|keep me signed in|remember me/i',
  error: '/incorrect|couldn.?t sign|can.?t sign|not authorized|access denied|AADSTS\\d+|something went wrong|error code/i',
} as const;

export type IdpFeature = keyof typeof IDP_PATTERNS;

/** First textbox reference in a browser_find result, e.g. textbox "Email" [ref=e12]. */
export function firstTextboxRef(findText: string): string | null {
  return /textbox[^\n]*\[ref=(e\d+)\]/.exec(findText)?.[1] ?? null;
}

export const foundMatch = (findText: string): boolean => /Found \d+ match/i.test(findText);
