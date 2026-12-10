import { IDENTIFIER_RUN, SENSITIVE_PATTERNS } from '../validation/testDesign';
import { SECRET_IN_TEXT } from '../../projects/context';

/**
 * Content checks for supplementary resource text (R.8B-B1; moved here unchanged in R.8B-B2 so the suite
 * provider and the resource service share one implementation). Heuristic: they cannot find everything.
 */

/** Additional credential forms (bearer tokens, JWTs, private keys, long opaque tokens). */
const CREDENTIAL_FORMS: Array<{ re: RegExp; label: string }> = [
  { re: /\bbearer\s+[A-Za-z0-9._~+/-]{16,}/i, label: 'bearer token' },
  { re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\./, label: 'JSON web token' },
  { re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/, label: 'private key' },
  { re: /(?<![A-Za-z0-9])(?=[a-z0-9]*[0-9])(?=[a-z0-9]*[a-z])[a-z0-9]{52}(?![A-Za-z0-9])/, label: 'access-token-like string' },
  { re: /(?<![A-Za-z0-9+/])(?=[A-Za-z0-9+/]*[0-9])(?=[A-Za-z0-9+/]*[A-Za-z])[A-Za-z0-9+/]{40,}={0,2}(?![A-Za-z0-9+/=])/, label: 'long encoded secret-like string' },
];

/**
 * Content checks for human-written text (titles, manual instructions, and the free text of retrieved test
 * cases): credential-like content and the existing sensitive-data patterns are refused; with
 * SM1_ALLOW_TICKET_VALUES not true, record identifiers (long digit runs) are refused too, except the story's
 * own ID. Typed provider metadata (plan, suite and case IDs, revisions) is never passed through here.
 * Returns problems (labels only, never the matched value).
 */
export function textProblems(text: string, storyId: number, allowTicketValues: boolean): string[] {
  const out: string[] = [];
  if (SECRET_IN_TEXT.test(text)) out.push('a credential-like assignment');
  for (const { re, label } of [...SENSITIVE_PATTERNS, ...CREDENTIAL_FORMS]) if (re.test(text)) out.push(`a possible ${label}`);
  if (!allowTicketValues) {
    const ids = (text.match(IDENTIFIER_RUN) ?? []).filter((d) => d !== String(storyId));
    if (ids.length) out.push('a record identifier (a number of six or more digits); SM1_ALLOW_TICKET_VALUES is not true, so use a placeholder such as <visit id>');
  }
  return [...new Set(out)];
}
