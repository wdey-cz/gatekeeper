/**
 * Milestone R.4: the trusted policy registry. Policies are reviewed TypeScript modules registered here
 * explicitly; nothing is imported dynamically from configuration, and a profile can only reference a
 * policy by ID. A policy governs only the project IDs it names, so another project cannot acquire SM1's
 * hosts, identity providers or synthetic-data declaration by referencing the policy ID "sm1".
 */
import { COZEVA_POLICY } from './cozeva/policy';
import { NOVA_POLICY } from './nova/policy';
import { SM1_POLICY } from './sm1/policy';
import { UDP_POLICY } from './udp/policy';
import type { TrustedProjectPolicy } from './types';

export type { PolicyEnvironment, TrustedProjectPolicy } from './types';

export class PolicyError extends Error {}

const POLICY_ID = /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/;
const CHANNELS = new Set(['msedge', 'chrome', 'chromium', 'firefox', 'webkit']);

export interface PolicyRegistry {
  get(id: string): TrustedProjectPolicy | undefined;
  ids(): string[];
}

/** Structural checks of a policy definition (it is code, but a mistake must not widen anything silently). */
function checkPolicy(p: TrustedProjectPolicy): void {
  const fail = (m: string): never => { throw new PolicyError(`Policy "${p.id}": ${m}`); };
  if (!POLICY_ID.test(p.id)) fail('invalid policy ID.');
  if (!/^\d+(\.\d+)*$/.test(p.version)) fail('invalid version.');
  if (!p.governs.length) fail('it must govern at least one project.');
  if (!p.applications.length || new Set(p.applications).size !== p.applications.length) fail('applications must be unique and non-empty.');
  if (!p.browser.channels.length || p.browser.channels.some((c) => !CHANNELS.has(c))) fail('unknown browser channel.');
  if (p.legacy && p.publicationIdentity !== 'sm1-legacy') fail('a legacy namespace keeps the legacy publication identity.');
  if (!p.legacy && p.publicationIdentity === 'sm1-legacy') fail('the SM1 legacy publication identity is reserved for the historical SM1 namespace.');
  for (const [key, env] of Object.entries(p.environments)) {
    if (env.key !== key) fail(`environment ${key} has key ${env.key}.`);
    if (p.unsupportedEnvironments.includes(key)) fail(`environment ${key} is also listed as unsupported.`);
    for (const app of p.applications) {
      const host = env.appHosts[app];
      const prefix = env.appPrefixes[app];
      if (!host || host !== host.toLowerCase() || !/^[a-z0-9.-]+$/.test(host)) fail(`environment ${key} has no exact host for ${app}.`);
      if (!prefix || !/^\/[a-z0-9-]+$/.test(prefix)) fail(`environment ${key} has no route prefix for ${app}.`);
    }
    if (Object.keys(env.appHosts).some((a) => !p.applications.includes(a))) fail(`environment ${key} names an application outside the policy.`);
  }
  if (p.dataPolicy.syntheticEnvironments.some((e) => !(e in p.environments))) fail('a synthetic environment is not a policy environment.');
  if ((p.dataPolicy.suppliedDataSyntheticEnvironments ?? []).some((e) => !p.dataPolicy.syntheticEnvironments.includes(e))) fail('a supplied-data synthetic environment is not a synthetic environment.');
  if ((p.dataPolicy.suppliedDataSyntheticEnvironments ?? []).length > 0 && !p.dataPolicy.suppliedDataConfirmation) fail('the supplied-data synthetic declaration has no owner statement.');
  for (const c of p.environmentChoices) {
    if (c.selectable && !(c.key in p.environments)) fail(`environment choice ${c.key} is selectable but not a policy environment.`);
    if (!c.selectable && c.key in p.environments) fail(`environment choice ${c.key} is a policy environment but not selectable.`);
  }
}

/** Builds a registry from explicit registrations. Duplicate IDs are refused. */
export function createPolicyRegistry(policies: readonly TrustedProjectPolicy[]): PolicyRegistry {
  const map = new Map<string, TrustedProjectPolicy>();
  for (const p of policies) {
    checkPolicy(p);
    if (map.has(p.id)) throw new PolicyError(`Policy "${p.id}" is registered twice.`);
    map.set(p.id, p);
  }
  return { get: (id) => map.get(id), ids: () => [...map.keys()] };
}

/**
 * The real, reviewed policies: SM1 and, since P.3, the products Nova, Cozeva and UDP (onboarding placeholders that authorize no execution
 * yet). The synthetic test project's policy is never registered here.
 */
export const TRUSTED_POLICIES: PolicyRegistry = createPolicyRegistry([SM1_POLICY, NOVA_POLICY, COZEVA_POLICY, UDP_POLICY]);
