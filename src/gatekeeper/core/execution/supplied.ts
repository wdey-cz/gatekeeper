import { createHash } from 'node:crypto';
import { locateUrl, type EnvironmentPolicy, type SyntheticEnvironment } from '../browser/environments';
import { scrubCredentials } from '../browser/gateway';
import { safeLocation } from '../browser/observe';
import { neverConfirmable } from './derive';
import type { PlanCaseEntry } from './schema';

/**
 * Test data values supplied by an authorized reviewer for one execution attempt. Plans keep only
 * <placeholder> values, so a value the case needs at run time (for example the review URL of a tester's
 * own synthetic chart copy) is entered when the attempt starts:
 *
 *   - only for confirmed-synthetic items (a person's recorded confirmation) of the cases in the attempt;
 *   - a URL must be https on the plan environment's approved application routes; anything else must be a
 *     plain identifier; credentials, tokens and e-mail addresses are refused;
 *   - the value is held in memory for the attempt. The attempt record keeps a masked form and its SHA-256;
 *     the plan, its approvals and their hashes are unchanged;
 *   - the execution session sees only the token <supplied:NAME>. The gateway substitutes the value in the
 *     calls of actions that list the item in dataRefs, and masks it in every response, event and evidence.
 */

export interface SuppliedInput { name: string; value: string }
export interface SuppliedValue { name: string; value: string; kind: 'url' | 'identifier'; masked: string; sha256: string; localCaseIds: string[] }

export const SUPPLIED_LIMITS = { items: 20, chars: 500 } as const;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:/#-]{0,199}$/;
const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

export class SuppliedDataError extends Error {
  constructor(message: string) { super(message); this.name = 'SuppliedDataError'; }
}

export const suppliedToken = (name: string): string => `<supplied:${name}>`;

/** Masked display: a URL's origin and path with identifiers masked, an identifier's first and last characters. */
export function maskValue(kind: SuppliedValue['kind'], value: string): string {
  if (kind === 'url') {
    const u = new URL(value);
    return `${safeLocation(value)}${u.search || u.hash ? '?…' : ''}`;
  }
  return value.length >= 8 ? `${value.slice(0, 2)}…${value.slice(-2)}` : '…';
}

/** Confirmed-synthetic items of these entries that may receive a supplied value, by name. */
export function suppliableData(entries: PlanCaseEntry[]): Array<{ name: string; purpose: string; localCaseIds: string[] }> {
  const out = new Map<string, { name: string; purpose: string; localCaseIds: string[] }>();
  for (const e of entries) for (const d of e.requiredData) {
    if (d.source !== 'confirmed-synthetic' || !d.confirmation || neverConfirmable(d) || /[<>]/.test(d.name)) continue;
    const x = out.get(d.name) ?? { name: d.name, purpose: d.purpose, localCaseIds: [] };
    x.localCaseIds.push(e.localCaseId);
    out.set(d.name, x);
  }
  return [...out.values()];
}

/**
 * Validates supplied values against the attempt's runnable entries and the plan environment. Throws
 * SuppliedDataError with a message that never repeats the value.
 */
export function resolveSupplied(input: SuppliedInput[] | undefined, runnable: PlanCaseEntry[], env: SyntheticEnvironment, policy: EnvironmentPolicy, literals: readonly string[] = []): SuppliedValue[] {
  const items = (input ?? []).filter((x) => x.value.trim() !== '');
  if (!items.length) return [];
  checkSuppliedNames(items, runnable);
  const allowed = new Map(suppliableData(runnable).map((x) => [x.name, x]));
  return items.map(({ name, value: raw }) => {
    const target = allowed.get(name)!;
    const value = raw.trim();
    if (value.length > SUPPLIED_LIMITS.chars) throw new SuppliedDataError(`The value for "${name}" is longer than ${SUPPLIED_LIMITS.chars} characters.`);
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f<>"'`\s]/.test(value)) throw new SuppliedDataError(`The value for "${name}" contains spaces, quotes, angle brackets or control characters.`);
    if (scrubCredentials(value, literals) !== value) throw new SuppliedDataError(`The value for "${name}" looks like a credential, token, e-mail address or sign-in parameter; such values are never used.`);
    let kind: SuppliedValue['kind'];
    if (SCHEME.test(value)) {
      let u: URL;
      try { u = new URL(value); } catch { throw new SuppliedDataError(`The value for "${name}" is not a valid URL.`); }
      if (u.protocol !== 'https:' || u.username || u.password) throw new SuppliedDataError(`The URL for "${name}" must use https and contain no user name or password.`);
      const loc = locateUrl(value, env, policy);
      if (loc.kind !== 'app' || loc.environment !== env.key) throw new SuppliedDataError(`The URL for "${name}" must be on an approved ${env.label} application route (found ${loc.kind}).`);
      kind = 'url';
    } else {
      if (!IDENTIFIER.test(value)) throw new SuppliedDataError(`The value for "${name}" must be an https URL on the approved application or a plain identifier (letters, digits and . _ : / # -, at most 200 characters).`);
      kind = 'identifier';
    }
    return { name, value, kind, masked: maskValue(kind, value), sha256: createHash('sha256').update(value, 'utf8').digest('hex'), localCaseIds: target.localCaseIds };
  });
}

/** Names only: each supplied item once, and only confirmed-synthetic items of the runnable entries. */
export function checkSuppliedNames(input: SuppliedInput[], runnable: PlanCaseEntry[]): void {
  const items = input.filter((x) => x.value.trim() !== '');
  if (items.length > SUPPLIED_LIMITS.items) throw new SuppliedDataError(`At most ${SUPPLIED_LIMITS.items} test data values can be supplied for one attempt.`);
  const allowed = new Set(suppliableData(runnable).map((x) => x.name));
  const seen = new Set<string>();
  for (const { name } of items) {
    if (seen.has(name)) throw new SuppliedDataError(`"${name}" was supplied more than once.`);
    seen.add(name);
    if (!allowed.has(name)) throw new SuppliedDataError(`"${name}" is not confirmed-synthetic test data of an approved case in this attempt. Confirm it as synthetic in the plan first; only confirmed items can receive a value.`);
  }
}

/** Replaces every supplied value in text with its token (longest values first). */
export function maskSupplied(text: string, supplied: ReadonlyArray<Pick<SuppliedValue, 'name' | 'value'>>): string {
  let s = text;
  for (const x of [...supplied].sort((a, b) => b.value.length - a.value.length)) if (x.value) s = s.split(x.value).join(suppliedToken(x.name));
  return s;
}
