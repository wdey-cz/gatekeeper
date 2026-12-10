/**
 * Milestone R.4: the trusted policy of the synthetic sandbox project. TEST ONLY: it is registered only by
 * the tests (sandboxRegistry below), never in src/projects/policies.ts, so the real registry and
 * `gatekeeper project list` never see it. Hosts use the reserved .test top-level domain.
 *
 * It differs from SM1 on purpose: other applications and environments, only one synthetic environment
 * (preview is NOT declared synthetic), Chromium instead of Edge, a shared sign-in, other ADO field names,
 * another default link type and the namespaced publication identity.
 */
import path from 'node:path';
import { ProjectRegistry } from '../../../projects/registry';
import { createPolicyRegistry } from '../../../../projects/policies';
import { SM1_POLICY } from '../../../../projects/sm1/policy';
import type { PolicyEnvironment, TrustedProjectPolicy } from '../../../../projects/types';
import type { ProjectContext } from '../../../projects/context';

const env = (key: string, label: string, liveValidated: boolean): PolicyEnvironment => ({
  key, label,
  appHosts: { catalog: `catalog.${key}.sandbox.test`, orders: `orders.${key}.sandbox.test` },
  appPrefixes: { catalog: '/catalog', orders: '/orders' },
  identityProviderHosts: [`login.${key}.sandbox.test`],
  liveValidated,
  liveValidationNote: 'Synthetic test fixture; never contacted.',
});

const RECORD = {
  version: '1',
  confirmation: 'Test fixture: the integration environment holds only synthetic catalog and order records.',
  syntheticEnvironments: ['integration'],
  production: 'unsupported',
} as const;

export const SANDBOX_POLICY: TrustedProjectPolicy = Object.freeze({
  id: 'sandbox',
  version: '1',
  governs: Object.freeze(['sandbox']),
  applications: Object.freeze(['catalog', 'orders']),
  environments: Object.freeze({ integration: env('integration', 'Integration', false), preview: env('preview', 'Preview', false) }),
  unsupportedEnvironments: Object.freeze(['production', 'prod']),
  unsupportedEnvironmentMessage: 'Production is not supported for the sandbox project.',
  environmentChoices: Object.freeze([
    { key: 'integration', label: 'Integration', liveValidated: false, selectable: true, note: 'Synthetic data (test fixture).' },
    { key: 'preview', label: 'Preview', liveValidated: false, selectable: true, note: 'Not declared synthetic: plans are Blocked by data protection.' },
    { key: 'production', label: 'Production', liveValidated: false, selectable: false, note: 'Unsupported.' },
  ]),
  dataPolicy: Object.freeze({
    version: RECORD.version,
    confirmation: RECORD.confirmation,
    syntheticEnvironments: RECORD.syntheticEnvironments,
    record: RECORD,
    sensitiveContext: /\b(customer|invoice|address|payment)\b/i,
    ticketValuesSetting: 'GATEKEEPER_ALLOW_TICKET_VALUES',
    syntheticRecordsNote: 'its catalog and order records are synthetic.',
    inspectionNote: 'Synthetic catalog and order records may be inspected when this approved case needs them; observations stay targeted.',
  }),
  browser: Object.freeze({ channels: Object.freeze(['chromium']), channelRequirement: 'Chromium is the only browser the sandbox policy permits', sharedSignInRequired: true }),
  publicationIdentity: 'namespaced-v1',
}) as TrustedProjectPolicy;

export const SANDBOX_DIR = __dirname;
export const SM1_PROFILE_DIR = path.resolve(__dirname, '..', '..', '..', '..', '..', 'projects', 'sm1');
export const TEST_POLICIES = createPolicyRegistry([SM1_POLICY, SANDBOX_POLICY]);

/** The real SM1 registration plus the sandbox, for tests only. */
export function sandboxRegistry(repoRoot = path.resolve(__dirname, '..', '..', '..', '..', '..')): ProjectRegistry {
  return new ProjectRegistry([{ id: 'sm1', profileDir: SM1_PROFILE_DIR, isDefault: true }, { id: 'sandbox', profileDir: SANDBOX_DIR }], TEST_POLICIES, repoRoot);
}

export const sandboxContext = (): ProjectContext => sandboxRegistry().resolve('sandbox');
