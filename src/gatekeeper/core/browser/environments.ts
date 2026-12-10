/**
 * Exact host and route validation for owner-confirmed synthetic-data test environments (Milestone 4B.2).
 *
 * Milestone R.4: the SM1 environment record and data policy live in the trusted SM1 project policy
 * (src/projects/sm1/policy.ts). Milestone R.5: this module is generic Gatekeeper core and no longer
 * imports or defaults to them, so no SM1 value can leak into another project. Every function takes the
 * environment record of the selected project's policy explicitly; the rules themselves are unchanged.
 * The legacy path src/sm1/browser/environments.ts still re-exports the SM1 names.
 */
import type { PolicyEnvironment } from '../../../projects/types';
/** Environment and application identifiers are project-scoped strings since R.4 (SM1: devtest, qastage; orion, compass). */
export type EnvironmentKey = string;
export type AppKey = string;
export type SyntheticEnvironment = PolicyEnvironment;
export type EnvironmentPolicy = Readonly<Record<string, SyntheticEnvironment>>;

export class EnvironmentError extends Error {}

export interface ValidatedAppUrl { url: string; origin: string; host: string; pathPrefix: string }

/** Validates a configured application URL against the exact approved host and route of its environment. */
export function validateAppUrl(env: SyntheticEnvironment, app: AppKey, name: string, raw: string | undefined): ValidatedAppUrl {
  if (!raw?.trim()) throw new EnvironmentError(`${name} is not set. Add it to the git-ignored .env file.`);
  let u: URL;
  try { u = new URL(raw.trim()); } catch { throw new EnvironmentError(`${name} is not a valid URL.`); }
  if (u.protocol !== 'https:') throw new EnvironmentError(`${name} must be an https URL.`);
  if (u.username || u.password) throw new EnvironmentError(`${name} must not contain credentials.`);
  if (u.port) throw new EnvironmentError(`${name} must not name a port.`);
  // Milestone R.5: messages name the trusted-policy expectation, never the configured host or path:
  // doctor and the logs must not echo configured values back (the rules themselves are unchanged).
  const host = u.hostname.toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(env.appHosts, app)) throw new EnvironmentError(`${name}: "${app}" is not an application of the ${env.label} environment.`);
  if (host !== env.appHosts[app]) {
    throw new EnvironmentError(`${name} must point to the approved ${env.label} host ${env.appHosts[app]}; the configured value names a different host. Other hosts, QAstage for Devtest (or the reverse) and production are not allowed.`);
  }
  const prefix = env.appPrefixes[app];
  const p = u.pathname.toLowerCase();
  if (p !== prefix && !p.startsWith(`${prefix}/`)) throw new EnvironmentError(`${name} must be under the ${app} application route ${prefix}/; the configured value is outside that route.`);
  return { url: u.toString(), origin: u.origin, host, pathPrefix: prefix };
}

/** Sign-in routes inside an application (for example /orion/auth/login): handled by the trusted checkpoint. */
export const APP_LOGIN_ROUTE = /\/(auth|login|log-in|logout|signin|sign-in|signout|sso|saml|oauth2?|authorize|callback)(\/|$)/i;

export type UrlLocation =
  | { kind: 'app'; environment: EnvironmentKey; app: AppKey }
  | { kind: 'app-login'; environment: EnvironmentKey; app: AppKey }
  | { kind: 'app-host-other-route'; environment: EnvironmentKey }
  | { kind: 'other-environment'; environment: EnvironmentKey }
  | { kind: 'identity-provider' }
  | { kind: 'blank' }
  | { kind: 'browser-error' }
  | { kind: 'external' };

/** Where a URL is, relative to the approved environment (trusted, local). */
export function locateUrl(raw: string | null | undefined, current: SyntheticEnvironment, policy: EnvironmentPolicy): UrlLocation {
  if (!raw || raw === 'about:blank') return { kind: 'blank' };
  if (/^(chrome|edge)-error:|^about:neterror/i.test(raw)) return { kind: 'browser-error' };
  let u: URL;
  try { u = new URL(raw); } catch { return { kind: 'external' }; }
  if (u.protocol !== 'https:' || u.username || u.password) return { kind: 'external' };
  const host = u.hostname.toLowerCase();
  const p = u.pathname.toLowerCase();
  for (const app of Object.keys(current.appHosts)) {
    if (host === current.appHosts[app] && (p === current.appPrefixes[app] || p.startsWith(`${current.appPrefixes[app]}/`))) {
      return APP_LOGIN_ROUTE.test(p.slice(current.appPrefixes[app].length)) ? { kind: 'app-login', environment: current.key, app } : { kind: 'app', environment: current.key, app };
    }
  }
  if (Object.values(current.appHosts).includes(host)) return { kind: 'app-host-other-route', environment: current.key };
  for (const other of Object.values(policy)) if (other.key !== current.key && Object.values(other.appHosts).includes(host)) return { kind: 'other-environment', environment: other.key };
  if (current.identityProviderHosts.includes(host)) return { kind: 'identity-provider' };
  return { kind: 'external' };
}

/** True when the agent may navigate to this URL: an application route of the approved environment. */
export function navigationAllowed(raw: unknown, current: SyntheticEnvironment, policy: EnvironmentPolicy): boolean {
  return typeof raw === 'string' && locateUrl(raw, current, policy).kind === 'app';
}

/** Rules for environment names a project never supports (SM1: production). */
export interface UnsupportedEnvironments { names: readonly string[]; message: string }
/** The environment record for a key, from the given policy environments. Unknown keys throw. */
export function environmentOf(key: string, policy: EnvironmentPolicy, unsupported: UnsupportedEnvironments): SyntheticEnvironment {
  const k = key.trim().toLowerCase();
  if (unsupported.names.includes(k)) throw new EnvironmentError(unsupported.message);
  const env = Object.prototype.hasOwnProperty.call(policy, k) ? (policy as Record<string, SyntheticEnvironment | undefined>)[k] : undefined;
  if (!env) throw new EnvironmentError(`Environment "${key}" is not an approved synthetic-data test environment (${Object.keys(policy).join(' or ')}).`);
  return env;
}
