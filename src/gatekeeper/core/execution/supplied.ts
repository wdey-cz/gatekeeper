import { createHash } from 'node:crypto';
import { locateUrl, type EnvironmentPolicy, type SyntheticEnvironment } from '../browser/environments';
import { scrubCredentials } from '../browser/gateway';
import { safeLocation } from '../browser/observe';
import { CONFIRMABLE_SOURCES, neverConfirmable } from './derive';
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

/** `review` marks a value that came from the Review test data (its item ID and the cases it was saved for); it is validated as a Review value. */
export interface SuppliedInput { name: string; value: string; review?: { dataId: string; appliesTo: string[] } }
export interface SuppliedValue { name: string; value: string; kind: 'url' | 'identifier'; masked: string; sha256: string; localCaseIds: string[]; reviewDataId?: string }

export const SUPPLIED_LIMITS = { items: 20, chars: 500 } as const;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:/#-]{0,199}$/;
const SCHEME = /^[a-z][a-z0-9+.-]*:/i;
/**
 * A value saved in Review is free text a person typed to locate a synthetic record, for example "MRN: SEED-881841619 Visit ID: 975179093".
 * It may contain spaces, but never quotes, angle brackets, backticks, control characters or an at sign. Credential and e-mail detection still applies.
 */
const REVIEW_TEXT = /^[A-Za-z0-9][A-Za-z0-9 ._:/#,()-]{0,499}$/;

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

/**
 * Confirmed-synthetic items of these entries that may receive a supplied value, by name. When the environment's owner declaration covers all
 * supplied or proposed data (`declared`), supplied or proposed items need no recorded confirmation; credentials and employee data never qualify.
 */
export function suppliableData(entries: PlanCaseEntry[], declared = false, reviewNames: ReadonlySet<string> = new Set()): Array<{ name: string; purpose: string; localCaseIds: string[] }> {
  const out = new Map<string, { name: string; purpose: string; localCaseIds: string[] }>();
  for (const e of entries) for (const d of e.requiredData) {
    const covered = reviewNames.has(d.name) || (declared ? CONFIRMABLE_SOURCES.includes(d.source) : d.source === 'confirmed-synthetic' && !!d.confirmation);
    if (!covered || neverConfirmable(d) || /[<>]/.test(d.name)) continue;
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
export function resolveSupplied(input: SuppliedInput[] | undefined, runnable: PlanCaseEntry[], env: SyntheticEnvironment, policy: EnvironmentPolicy, literals: readonly string[] = [], declared = false): SuppliedValue[] {
  const items = (input ?? []).filter((x) => x.value.trim() !== '');
  if (!items.length) return [];
  const reviewNames = new Set(items.filter((x) => x.review).map((x) => x.name));
  checkSuppliedNames(items, runnable, declared);
  const allowed = new Map(suppliableData(runnable, declared, reviewNames).map((x) => [x.name, x]));
  return items.map(({ name, value: raw, review }) => {
    const target = allowed.get(name)!;
    const value = raw.trim();
    if (value.length > SUPPLIED_LIMITS.chars) throw new SuppliedDataError(`The value for "${name}" is longer than ${SUPPLIED_LIMITS.chars} characters.`);
    // eslint-disable-next-line no-control-regex
    if (!review && /[\u0000-\u001f\u007f<>"'`\s]/.test(value)) throw new SuppliedDataError(`The value for "${name}" contains spaces, quotes, angle brackets or control characters.`);
    if (scrubCredentials(value, literals) !== value) throw new SuppliedDataError(`The value for "${name}" looks like a credential, token, e-mail address or sign-in parameter; such values are never used.`);
    let kind: SuppliedValue['kind'];
    // A Review value such as "MRN: SEED-1 Visit ID: 2" starts with a word and a colon; only an explicit http(s) address is treated as a URL.
    if (review ? /^https?:\/\//i.test(value) : SCHEME.test(value)) {
      let u: URL;
      try { u = new URL(value); } catch { throw new SuppliedDataError(`The value for "${name}" is not a valid URL.`); }
      if (u.protocol !== 'https:' || u.username || u.password) throw new SuppliedDataError(`The URL for "${name}" must use https and contain no user name or password.`);
      const loc = locateUrl(value, env, policy);
      if (loc.kind !== 'app' || loc.environment !== env.key) throw new SuppliedDataError(`The URL for "${name}" must be on an approved ${env.label} application route (found ${loc.kind}).`);
      kind = 'url';
    } else if (review) {
      // eslint-disable-next-line no-control-regex
      if (/[\u0000-\u001f\u007f<>"'`@]/.test(value) || !REVIEW_TEXT.test(value)) throw new SuppliedDataError(`The Review value for "${name}" (${review.dataId}) may contain only letters, digits, spaces and . _ : / # , ( ) - (at most 500 characters).`);
      kind = 'identifier';
    } else {
      if (!IDENTIFIER.test(value)) throw new SuppliedDataError(`The value for "${name}" must be an https URL on the approved application or a plain identifier (letters, digits and . _ : / # -, at most 200 characters).`);
      kind = 'identifier';
    }
    const cases = review ? target.localCaseIds.filter((id) => review.appliesTo.includes(id)) : target.localCaseIds;
    return { name, value, kind, masked: maskValue(kind, value), sha256: createHash('sha256').update(value, 'utf8').digest('hex'), localCaseIds: cases, ...(review ? { reviewDataId: review.dataId } : {}) };
  });
}

/** Names only: each supplied item once, and only confirmed-synthetic items of the runnable entries. */
export function checkSuppliedNames(input: SuppliedInput[], runnable: PlanCaseEntry[], declared = false): void {
  const reviewNames = new Set(input.filter((x) => x.review).map((x) => x.name));
  const items = input.filter((x) => x.value.trim() !== '');
  if (items.length > SUPPLIED_LIMITS.items) throw new SuppliedDataError(`At most ${SUPPLIED_LIMITS.items} test data values can be supplied for one attempt.`);
  const allowed = new Set(suppliableData(runnable, declared, reviewNames).map((x) => x.name));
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

// ------------------------------------------------------------------ Review test data for guided execution

/** The Review test data items (names and kinds, never values) as the Review service lists them. */
export interface ReviewItemMeta { dataId: string; name: string; kind: 'identifier' | 'secret' }
/** What the Review service returns for the items asked for (decrypted in memory for one consumer). */
export interface ReviewValues { items: Array<{ dataId: string; value: string; appliesTo: string[] }>; missing: string[]; unreadable: string[] }
export type ReviewDataState = 'supplied' | 'overridden' | 'environment-search' | 'not-supplied' | 'blocked';
/** One planned data item of one case, as reported to the person. It never holds a value. */
export interface ReviewDataRow { localCaseId: string; name: string; dataId: string | null; state: ReviewDataState; reason: string }
export interface ReviewDataPlan {
  rows: ReviewDataRow[];
  /** Values to supply, one per planned item name, with the cases that use them. */
  inputs: Array<SuppliedInput & { cases: string[] }>;
  /** Cases that cannot run because a Review value exists but cannot be used, with the reason. */
  blocked: Map<string, string>;
}

const keyOf = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/**
 * Maps the planned data of the runnable cases to Review test data items, by name (the rule the Playwright workflow uses), and reports each one:
 *   - a unique match with a usable value saved for the case is supplied (the value goes through the supplied-value mechanism);
 *   - a match whose value is a secret, unreadable, saved for other cases, or an ambiguous name blocks the case with a reason;
 *   - an item Review lists without a saved value, or no Review item at all, is reported as not supplied. An item the plan allows to be found in
 *     the environment is reported as "environment search", so it is never mistaken for a value supplied by Review;
 *   - a value given with the run request for the same name takes precedence ("overridden").
 * Values are fetched only for matched, non-secret items and are returned only inside `inputs`.
 */
export function planReviewData(runnable: PlanCaseEntry[], metas: readonly ReviewItemMeta[], fetchValues: (dataIds: string[]) => ReviewValues, explicitNames: ReadonlySet<string> = new Set()): ReviewDataPlan {
  const rows: ReviewDataRow[] = [];
  const blocked = new Map<string, string>();
  const matchOf = (name: string) => metas.filter((m) => keyOf(m.name) === keyOf(name));
  const wanted = new Set<string>();
  for (const e of runnable) for (const d of e.requiredData) {
    const m = matchOf(d.name);
    if (m.length === 1 && m[0].kind === 'identifier' && !explicitNames.has(d.name) && !neverConfirmable(d)) wanted.add(m[0].dataId);
  }
  const got = wanted.size ? fetchValues([...wanted]) : { items: [], missing: [], unreadable: [] };
  const valueOf = new Map(got.items.map((i) => [i.dataId, i]));
  const inputs = new Map<string, SuppliedInput & { cases: string[] }>();
  const block = (e: PlanCaseEntry, d: { name: string }, dataId: string | null, reason: string) => {
    rows.push({ localCaseId: e.localCaseId, name: d.name, dataId, state: 'blocked', reason });
    if (!blocked.has(e.localCaseId)) blocked.set(e.localCaseId, reason);
  };
  for (const e of runnable) for (const d of e.requiredData) {
    if (neverConfirmable(d) || /[<>]/.test(d.name)) continue;
    if (explicitNames.has(d.name)) { rows.push({ localCaseId: e.localCaseId, name: d.name, dataId: null, state: 'overridden', reason: 'A value given with this run is used instead of Review.' }); continue; }
    const m = matchOf(d.name);
    if (m.length > 1) { block(e, d, null, `More than one Review test data item is named "${d.name}" (${m.map((x) => x.dataId).join(', ')}); the value cannot be chosen.`); continue; }
    if (m.length === 0) {
      if (d.source === 'existing-environment-data') rows.push({ localCaseId: e.localCaseId, name: d.name, dataId: null, state: 'environment-search', reason: 'No Review value matches this item. The plan allows the agent to search the environment for a record; this is not a value supplied by Review.' });
      else if (CONFIRMABLE_SOURCES.includes(d.source)) rows.push({ localCaseId: e.localCaseId, name: d.name, dataId: null, state: 'not-supplied', reason: 'This item needs a value, but no Review test data item matches its name.' });
      continue;
    }
    const item = m[0];
    if (item.kind === 'secret') { block(e, d, item.dataId, `Review holds "${d.name}" (${item.dataId}) as a secret. Secrets are never given to the execution agent.`); continue; }
    if (got.unreadable.includes(item.dataId)) { block(e, d, item.dataId, `The saved Review value for "${d.name}" (${item.dataId}) cannot be read.`); continue; }
    const v = valueOf.get(item.dataId);
    if (!v) { rows.push({ localCaseId: e.localCaseId, name: d.name, dataId: item.dataId, state: 'not-supplied', reason: `Review lists "${d.name}" (${item.dataId}) but no value is saved.` }); continue; }
    if (!v.appliesTo.includes(e.localCaseId)) { block(e, d, item.dataId, `The Review value for "${d.name}" (${item.dataId}) is not saved for ${e.localCaseId}.`); continue; }
    rows.push({ localCaseId: e.localCaseId, name: d.name, dataId: item.dataId, state: 'supplied', reason: `Supplied from Review (${item.dataId}).` });
    const x = inputs.get(d.name) ?? { name: d.name, value: v.value, review: { dataId: item.dataId, appliesTo: v.appliesTo }, cases: [] };
    if (!x.cases.includes(e.localCaseId)) x.cases.push(e.localCaseId);
    inputs.set(d.name, x);
  }
  return { rows, inputs: [...inputs.values()], blocked };
}
