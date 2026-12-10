import type { AdoTarget } from '../../../../utils/ado/testManagementConfig';

/**
 * Synthetic ADO target for tests. Real organizations, projects, plans and work items come only from
 * the user's .env at run time and never appear in tests.
 */
export const TEST_TARGET: AdoTarget = { organization: 'ExampleOrg', project: 'ExampleProject', planId: 50, planName: 'Example Test Plan' };

/** The same target as environment keys (see .env.example). */
export const TEST_TARGET_ENV = {
  ADO_ORG: TEST_TARGET.organization,
  ADO_PROJECT: TEST_TARGET.project,
  ADO_PLAN_ID: String(TEST_TARGET.planId),
  ADO_PLAN_NAME: TEST_TARGET.planName,
};
