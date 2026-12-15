import { createHash } from 'node:crypto';

/**
 * Sign-in for the standalone Planner, Generator and Healer agents (owner decision 2026-12-15, option A).
 *
 * The profile is normally signed in by the trusted checkpoint before an agent starts. When the application still shows the identity provider's
 * sign-in page, the agent may sign in with the dedicated automation test account itself. To make that possible and still bounded:
 *   - the backend writes the account's login ID and password into `input/signin.json` of the agent's temporary workspace, which is deleted at the end;
 *   - the guard receives only their hashes and lets the agent type exactly those two values, the login ID only into an account or e-mail field and
 *     the password only into a password field (the guard cannot see the page's host; the seed aborts navigation to any other host);
 *   - everything the agent produces (progress text, trace, plan, spec files, omissions, report) is scrubbed or refused if it contains either value;
 *   - MFA, a device check or an account picker are never automated: the agent is told to stop and report.
 * The password still enters the model's context, because the agent has to read it to type it. That is the accepted trade-off of this option.
 * The values are never put in an environment variable, on a command line, in a log or in an artifact.
 */

export interface AgentSignIn { loginId: string; password: string }

const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');

/** The configured automated sign-in account of a browser configuration, or null when none is configured. Never throws. */
export function agentSignIn(bcfg: unknown): AgentSignIn | null {
  const c = (bcfg as { autoSignIn?: { loginId?: unknown; reveal?: unknown } | null } | null | undefined)?.autoSignIn;
  if (!c || typeof c.loginId !== 'string' || typeof c.reveal !== 'function') return null;
  const loginId = c.loginId.trim();
  const password = String((c.reveal as () => unknown)()).trim();
  return loginId && password ? { loginId, password } : null;
}

/** The guard policy fields (hashes only). Empty when no account is configured, so the policy is unchanged. */
export function signInPolicy(s: AgentSignIn | null): Record<string, string> {
  return s ? { signInLoginSha256: sha256(s.loginId), signInPasswordSha256: sha256(s.password) } : {};
}

/** The content of `input/signin.json`. */
export function signInInput(s: AgentSignIn): unknown {
  return { note: 'Use these two values only on the identity provider\'s sign-in page, once each. Never write them anywhere else.', loginId: s.loginId, password: s.password };
}

/** The sentence added to the agent's first prompt. Empty when no account is configured. */
export function signInPrompt(s: AgentSignIn | null): string {
  return s
    ? 'The profile is normally already signed in. Only if the browser shows the identity provider\'s sign-in page, read input/signin.json and sign in: type the loginId into the account or e-mail field, then the password into the password field, submitting each once. If the sign-in is not accepted, or asks for MFA, a device check, an account picker or anything else you cannot complete with those two values, stop and report it. Never type them anywhere else and never write them into any file, plan, test or reply.'
    : '';
}

const MASK = '<sign-in>';

/** Replaces both values in a text. */
export function scrubSignIn(text: string, s: AgentSignIn | null): string {
  if (!s) return text;
  let out = text;
  for (const v of [s.password, s.loginId]) if (v) out = out.split(v).join(MASK);
  return out;
}

/** Scrubs every string in a JSON-like value (new value; the input is not changed). */
export function scrubDeep<T>(value: T, s: AgentSignIn | null): T {
  if (!s) return value;
  const walk = (v: unknown, depth: number): unknown => {
    if (typeof v === 'string') return scrubSignIn(v, s);
    if (depth > 8 || v === null || typeof v !== 'object') return v;
    if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1));
    return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, walk(x, depth + 1)]));
  };
  return walk(value, 0) as T;
}

/** Whether any text contains either value. */
export function leaksSignIn(s: AgentSignIn | null, ...texts: ReadonlyArray<string | null | undefined>): boolean {
  if (!s) return false;
  return texts.some((t) => typeof t === 'string' && (t.includes(s.password) || t.includes(s.loginId)));
}
