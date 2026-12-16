/**
 * The trusted SM1 project policy (Milestone R.4). Moved here unchanged from src/sm1/browser/environments.ts
 * (Milestone 4B.2), src/sm1/browser/config.ts and src/sm1/browser/check.ts: a structural relocation, so the
 * policy version is not incremented and the serialized records keep the exact form fingerprinted by the
 * R.3 baseline (src/gatekeeper/__tests__/baseline.test.ts).
 *
 * The project owner confirmed on 2026-12-07 that all patient and clinical application data in Devtest and
 * QAstage is synthetic, that neither environment contains actual patient data, and that the team has no
 * access to production. This record is code, not configuration: no setting or project profile can declare
 * another website synthetic. Configured URLs (DEVTEST_ORION, DEVTEST_COMPASS, QASTAGE_ORION,
 * QASTAGE_COMPASS) must match these exact hosts and application routes, over https.
 *
 * The confirmation covers application records only. It never covers employee credentials or personal
 * information, authentication tokens, cookies, session storage, the ADO PAT, passwords, or unrelated
 * internal application data; those are still withheld from Claude and from artifacts.
 */
import type { PolicyEnvironment, TrustedProjectPolicy } from '../types';

export type Sm1EnvironmentKey = 'devtest' | 'qastage';

export const DATA_POLICY_VERSION = '2';
export const DATA_POLICY_CONFIRMATION = 'Project owner confirmation (2026-12-07): all patient and clinical application data in Devtest and QAstage is synthetic; neither environment contains actual patient data; the team has no access to production servers.';

export const DATA_POLICY = {
  version: DATA_POLICY_VERSION,
  confirmation: DATA_POLICY_CONFIRMATION,
  syntheticEnvironments: ['devtest', 'qastage'] as Sm1EnvironmentKey[],
  production: 'unsupported',
  sources: {
    'environment-synthetic': 'Records found through the approved application in an owner-confirmed synthetic environment: may be inspected when an approved test case needs them.',
    'user-approved-synthetic': 'Synthetic test data supplied by a person: used only after that person confirms it in the plan (with a statement).',
    'ticket-values': 'Identifiers and values copied from ADO tickets: follow SM1_ALLOW_TICKET_VALUES (placeholders unless it is true).',
    'employee-and-authentication': 'Actual employee information, credentials, tokens, cookies, session storage and the PAT: never sent to Claude or stored in artifacts.',
  },
  neverExposed: ['employee credentials', 'actual employee personal information', 'authentication tokens', 'cookies', 'session storage secrets', 'Azure DevOps PAT values', 'passwords', 'unrelated internal application data'],
} as const;

export const SYNTHETIC_ENVIRONMENTS: Readonly<Record<Sm1EnvironmentKey, PolicyEnvironment>> = {
  devtest: {
    key: 'devtest', label: 'Devtest',
    appHosts: { orion: 'devtest.cozeva.com', compass: 'devtest.cozeva.com' },
    appPrefixes: { orion: '/orion', compass: '/compass' },
    // devtest-auth was observed in Milestone 4A; the Microsoft identity platform follows it (device check).
    identityProviderHosts: ['devtest-auth.cozeva.com', 'login.microsoftonline.com', 'login.microsoft.com', 'login.live.com'],
    liveValidated: true,
    liveValidationNote: 'Authentication, navigation and persistence verified live in Milestone 4A (Microsoft Edge).',
  },
  qastage: {
    key: 'qastage', label: 'QAstage',
    appHosts: { orion: 'qastage.cozeva.com', compass: 'qastage.cozeva.com' },
    appPrefixes: { orion: '/orion', compass: '/compass' },
    // Expected by analogy with Devtest; not observed yet.
    identityProviderHosts: ['qastage-auth.cozeva.com', 'login.microsoftonline.com', 'login.microsoft.com', 'login.live.com'],
    liveValidated: false,
    liveValidationNote: 'Not live-verified: QAstage authentication and connectivity have not been checked.',
  },
};

/** Words that suggest patient-level (synthetic) content in a planned area or action (moved from execution/knowledge.ts). */
export const PATIENT_CONTEXT = /\b(patient|member|visit|chart|dob|date of birth|mrn|medical record|appointment|clinical|diagnos\w*|encounter|review (record|item)|work ?queue|search results?)\b/i;

/** The only browser channel SM1 uses for discovery and execution (moved from browser/config.ts). */
export const SM1_BROWSER_CHANNEL = 'msedge';

/**
 * No documented requirement says Compass must accept the Orion session (moved from browser/check.ts):
 * a separate first-time Compass sign-in is INFO. Change only on such a requirement.
 */
export const SM1_SHARED_SIGN_IN_REQUIRED = false;

export const SM1_POLICY: TrustedProjectPolicy = Object.freeze({
  id: 'sm1',
  version: '1',
  governs: Object.freeze(['sm1']),
  applications: Object.freeze(['orion', 'compass']),
  environments: SYNTHETIC_ENVIRONMENTS,
  unsupportedEnvironments: Object.freeze(['production', 'prod']),
  unsupportedEnvironmentMessage: 'Production is not supported: SM1 has no access to production and never executes there.',
  // Moved unchanged from execution/service.ts (ENVIRONMENTS).
  environmentChoices: Object.freeze([
    { key: 'devtest', label: 'Devtest', liveValidated: true, selectable: true, note: 'Owner-confirmed synthetic data; validated live in Milestone 4A (Microsoft Edge).' },
    { key: 'qastage', label: 'QAstage', liveValidated: false, selectable: true, note: 'Owner-confirmed synthetic data; not live-verified yet (authentication and connectivity unchecked).' },
    { key: 'production', label: 'Production', liveValidated: false, selectable: false, note: 'Unsupported: SM1 has no production access and never executes there.' },
  ]),
  dataPolicy: Object.freeze({
    version: DATA_POLICY_VERSION,
    confirmation: DATA_POLICY_CONFIRMATION,
    syntheticEnvironments: DATA_POLICY.syntheticEnvironments,
    // Owner decision, 2026-12-13, SM1 Devtest only (not QAstage, production or another project). Kept outside DATA_POLICY so its fingerprint is unchanged.
    suppliedDataSyntheticEnvironments: Object.freeze(['devtest']),
    suppliedDataConfirmation: 'Project owner decision (2026-12-13): All data supplied or proposed for testing in the Devtest environment is synthetic. This includes patient, member, provider, account, visit and clinical data, including values supplied manually by users. Per-test-case or per-data-item synthetic-data confirmation is not required in Devtest.',
    record: DATA_POLICY,
    sensitiveContext: PATIENT_CONTEXT,
    ticketValuesSetting: 'SM1_ALLOW_TICKET_VALUES',
    syntheticRecordsNote: 'its patient and clinical records are synthetic.',
    inspectionNote: 'Synthetic patient, member, visit and clinical records may be inspected when this approved case needs them; observations stay targeted.',
  }),
  browser: Object.freeze({
    channels: Object.freeze([SM1_BROWSER_CHANNEL]),
    channelRequirement: 'Microsoft Edge is mandatory for SM1 browser discovery and execution',
    sharedSignInRequired: SM1_SHARED_SIGN_IN_REQUIRED,
  }),
  publicationIdentity: 'sm1-legacy',
  legacy: Object.freeze({
    untaggedRecords: true,
    // Since the Stage A storage change (owner-approved 2026-12-13) the run and story data of SM1 live in pipeline_artifacts/sm1.
    artifactRoot: 'pipeline_artifacts/sm1',
    artifactRootOverride: true,
    profileRoot: Object.freeze(['sm1-aification', 'playwright-profiles']),
    profileOverride: true,
  }),
}) as TrustedProjectPolicy;

/**
 * Legacy alias of the Execute tab environment list (historically execution/service.ts ENVIRONMENTS).
 * Milestone R.5: it lives with the project whose environments it lists, not in the generic core.
 */
export const ENVIRONMENTS = SM1_POLICY.environmentChoices;
