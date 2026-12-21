/**
 * The trusted Cozeva product policy (P.3, owner decisions D1, D2, Q2, Q3, Q4 and Q5, 2026-12-19). Reviewed code, like every policy: it is
 * the authorization ceiling of the Cozeva product and nothing in a profile, setting or knowledge file can widen it.
 *
 * Onboarding placeholder. Known (Q3): the web application `cozeva-web`; the Devtest host test.cozeva.com and the QAstage host
 * stage.cozeva.com. They are not policy environments yet, because an environment needs the application's route prefix and its identity
 * provider hosts, and execution needs the owner's synthetic-data statement; until then the two environments are listed as not set up and
 * the existing execution readiness checks refuse every Cozeva execution. Analysis, generation, review and publication need none of it.
 * See projects/cozeva/ONBOARDING.md.
 * TODO(onboarding): the route prefix and identity provider hosts of test.cozeva.com and stage.cozeva.com, then the `devtest` and `qastage`
 * environments (selectable environment choices) and the owner's synthetic-data statement.
 */
import type { TrustedProjectPolicy } from '../types';

const DATA_POLICY_RECORD = Object.freeze({
  version: '1',
  confirmation: 'No synthetic-data statement yet (onboarding): no Cozeva environment is declared synthetic.',
  syntheticEnvironments: Object.freeze([]) as readonly string[],
  production: 'unsupported',
});

export const COZEVA_POLICY: TrustedProjectPolicy = Object.freeze({
  id: 'cozeva',
  version: '1',
  governs: Object.freeze(['cozeva']),
  applications: Object.freeze(['cozeva-web']),
  environments: Object.freeze({}),
  unsupportedEnvironments: Object.freeze(['production', 'prod']),
  unsupportedEnvironmentMessage: 'Production is not supported: Cozeva is never executed in production.',
  environmentChoices: Object.freeze([
    { key: 'devtest', label: 'Devtest', liveValidated: false, selectable: false, note: 'Not set up yet (onboarding): host test.cozeva.com is known; its route prefix, sign-in host and synthetic-data statement are not.' },
    { key: 'qastage', label: 'QAstage', liveValidated: false, selectable: false, note: 'Not set up yet (onboarding): host stage.cozeva.com is known; its route prefix, sign-in host and synthetic-data statement are not.' },
    { key: 'production', label: 'Production', liveValidated: false, selectable: false, note: 'Unsupported: Cozeva is never executed in production.' },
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
  browser: Object.freeze({ channels: Object.freeze(['msedge']), channelRequirement: 'Microsoft Edge is the browser for Cozeva discovery and execution', sharedSignInRequired: false }),
  publicationIdentity: 'namespaced-v1',
}) as TrustedProjectPolicy;
