import { SENSITIVE_PATTERNS } from '../validation/testDesign';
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
 * Content checks for human-written and retrieved text (titles, manual instructions, Wiki pages, documents and the free
 * text of retrieved test cases): credential-like content and the existing sensitive-data patterns (e-mail addresses,
 * SSN-like and phone numbers, password assignments, tokens, keys) are refused. Returns problems (labels only, never the
 * matched value).
 *
 * Owner decision (2026-12-12): numbers are never refused for their length. Patient IDs, MRNs, appointment and work item
 * IDs and other test data identifiers are legitimate content and are kept unchanged. The two trailing parameters are
 * kept so every caller stays source-compatible; they no longer affect the result.
 */
export function textProblems(text: string, _storyId: number, _allowTicketValues: boolean, opts: { allowEmail?: boolean } = {}): string[] {
  const out: string[] = [];
  if (SECRET_IN_TEXT.test(text)) out.push('a credential-like assignment');
  for (const { re, label } of [...SENSITIVE_PATTERNS, ...CREDENTIAL_FORMS]) if (!(opts.allowEmail && label === 'e-mail address') && re.test(text)) out.push(`a possible ${label}`);
  return [...new Set(out)];
}

/**
 * Owner decision (2026-12-14), uploaded JSON and ZIP documents only: a 40- or 64-character hexadecimal value (a commit or content
 * hash) is not a secret when it is the value of a JSON field whose name says so (commit, merge, sha, hash, digest, checksum). Such
 * values are hidden from the checks only; the document text is unchanged.
 */
const HASH_FIELD = /"([A-Za-z0-9_-]*(?:commit|merge|sha|hash|digest|checksum)[A-Za-z0-9_-]*)":"(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})"/gi;
export const withoutHashFields = (minifiedJson: string): string => minifiedJson.replace(HASH_FIELD, '"$1":"<hash>"');
