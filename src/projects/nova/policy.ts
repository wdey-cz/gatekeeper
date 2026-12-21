/**
 * The trusted Nova product policy (P.3, owner decisions D1, D2, Q2, Q4 and Q5, 2026-12-19). Reviewed code, like every policy: it is the
 * authorization ceiling of the Nova product and nothing in a profile, setting or knowledge file can widen it.
 *
 * Onboarding placeholder. It authorizes no execution yet: no environment, host, route prefix or identity provider is known, and the owner has
 * not made a synthetic-data statement, so no environment is declared synthetic and the existing execution readiness checks refuse every
 * Nova execution. Analysis, generation, review and publication need none of it. See projects/nova/ONBOARDING.md.
 * TODO(onboarding): the real application ID, its environments (exact hosts, route prefixes, identity provider hosts), their environment
 * choices and the owner's synthetic-data statement.
 */
import type { TrustedProjectPolicy } from '../types';

const DATA_POLICY_RECORD = Object.freeze({
  version: '1',
  confirmation: 'No synthetic-data statement yet (onboarding): no Nova environment is declared synthetic.',
  syntheticEnvironments: Object.freeze([]) as readonly string[],
  production: 'unsupported',
});

export const NOVA_POLICY: TrustedProjectPolicy = Object.freeze({
  id: 'nova',
  version: '1',
  governs: Object.freeze(['nova']),
  applications: Object.freeze(['nova-app']),
  environments: Object.freeze({}),
  unsupportedEnvironments: Object.freeze(['production', 'prod']),
  unsupportedEnvironmentMessage: 'Production is not supported: Nova is never executed in production.',
  environmentChoices: Object.freeze([
    { key: 'production', label: 'Production', liveValidated: false, selectable: false, note: 'Unsupported: Nova is never executed in production.' },
  ]),
  dataPolicy: Object.freeze({
    version: DATA_POLICY_RECORD.version,
    confirmation: DATA_POLICY_RECORD.confirmation,
    syntheticEnvironments: DATA_POLICY_RECORD.syntheticEnvironments,
    record: DATA_POLICY_RECORD,
    sensitiveContext: /\b(patient|member|person|visit|chart|dob|date of birth|mrn|medical record|clinical|diagnos\w*|address|phone|e-?mail)\b/i,
    ticketValuesSetting: 'GATEKEEPER_ALLOW_TICKET_VALUES',
    syntheticRecordsNote: 'its application records are synthetic.',
    inspectionNote: 'Synthetic records may be inspected when this approved case needs them; observations stay targeted.',
  }),
  browser: Object.freeze({ channels: Object.freeze(['msedge']), channelRequirement: 'Microsoft Edge is the browser for Nova discovery and execution', sharedSignInRequired: false }),
  publicationIdentity: 'namespaced-v1',
}) as TrustedProjectPolicy;
