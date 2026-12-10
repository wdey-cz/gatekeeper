// Synthetic environment policy for tests: example hosts only (the real owner-confirmed record is in
// src/sm1/browser/environments.ts). Never a real host.
import type { EnvironmentPolicy } from '../../browser/environments';

export const TEST_ENVIRONMENTS: EnvironmentPolicy = {
  devtest: {
    key: 'devtest', label: 'Devtest', appHosts: { orion: 'devtest.example.com', compass: 'devtest.example.com' }, appPrefixes: { orion: '/orion', compass: '/compass' },
    identityProviderHosts: ['login.idp.example'], liveValidated: true, liveValidationNote: 'synthetic test record',
  },
  qastage: {
    key: 'qastage', label: 'QAstage', appHosts: { orion: 'qastage.example.com', compass: 'qastage.example.com' }, appPrefixes: { orion: '/orion', compass: '/compass' },
    identityProviderHosts: ['login.idp.example'], liveValidated: false, liveValidationNote: 'synthetic test record (not live-verified)',
  },
};
