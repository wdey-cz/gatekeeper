import { textProblems } from '../checks';
import { LIBRARY_LIMITS, LINK_KEY } from './schema';

/**
 * Link validation. A library link is an inert reference: Gatekeeper never fetches it. It must be a plain https URL
 * with no credentials, no secret-looking query values and no local or literal-IP host. This reduces what a stored
 * link can reveal or point at; it does not make the target trustworthy.
 */

export type LinkCheck = { ok: true; url: string; canonical: string } | { ok: false; reason: string };

const SECRET_QUERY_KEYS = new Set([
  'token', 'access_token', 'id_token', 'refresh_token', 'auth', 'authorization', 'sig', 'signature', 'sas', 'sv', 'se', 'sp', 'key', 'apikey', 'api_key',
  'password', 'passwd', 'pwd', 'secret', 'client_secret', 'code', 'session', 'sessionid', 'sid', 'jwt', 'bearer', 'pat',
]);

export function validateKey(key: string): string | null {
  return LINK_KEY.test(key) ? null : 'A link key has 2 to 60 characters: lowercase letters, digits and underscores, starting with a letter or digit.';
}

export function validateLinkUrl(raw: string): LinkCheck {
  const url = String(raw);
  if (url !== url.trim() || /[\s\u0000-\u001f\u007f]/.test(url)) return { ok: false, reason: 'The URL must be one line with no spaces.' };
  if (url.length > LIBRARY_LIMITS.maxUrlChars) return { ok: false, reason: `The URL has ${url.length} characters; at most ${LIBRARY_LIMITS.maxUrlChars} are allowed.` };
  let u: URL;
  try { u = new URL(url); } catch { return { ok: false, reason: 'The URL is not valid.' }; }
  if (u.protocol !== 'https:') return { ok: false, reason: 'Only https URLs are accepted.' };
  if (u.username || u.password) return { ok: false, reason: 'A URL must not contain credentials.' };
  const host = u.hostname.toLowerCase();
  if (!host || host.startsWith('[') || /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || /^[0-9.]+$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) return { ok: false, reason: 'A URL must use a host name, not an IP address.' };
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || !host.includes('.')) return { ok: false, reason: 'Local and single-label hosts (localhost, .local) are not accepted.' };
  for (const k of u.searchParams.keys()) {
    if (SECRET_QUERY_KEYS.has(k.toLowerCase())) return { ok: false, reason: `The URL has a "${k}" query value, which looks like a secret. Remove it.` };
  }
  // Credential and personal-data patterns. Identifier digit runs are structural in URLs (page and item IDs).
  const problems = textProblems(url, 0, true);
  if (problems.length) return { ok: false, reason: `The URL contains ${problems.join(', ')}.` };
  return { ok: true, url, canonical: u.href };
}
