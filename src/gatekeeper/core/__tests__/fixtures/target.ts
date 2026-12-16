import type { PlannedTarget } from '../../../../utils/ado/testManagementConfig';

/**
 * Synthetic ADO target for tests. Real organizations, projects, plans and work items come only from
 * the user's .env at run time and never appear in tests.
 */
export const TEST_TARGET: PlannedTarget = { organization: 'ExampleOrg', project: 'ExampleProject', planId: 50, planName: 'Example Test Plan' };

/** The plan that tests hand to the analysis (no production caller does: the plan is not configured). */
export const TEST_PLAN = { planId: TEST_TARGET.planId, planName: TEST_TARGET.planName };

/**
 * The same target as environment keys (see .env.example). The plan keys are the legacy settings: the Workspace and the
 * gatekeeper commands ignore them (they report them as ignored); only the ado:* utilities read them.
 */
export const TEST_TARGET_ENV = {
  ADO_ORG: TEST_TARGET.organization,
  ADO_PROJECT: TEST_TARGET.project,
  ADO_PLAN_ID: String(TEST_TARGET.planId),
  ADO_PLAN_NAME: TEST_TARGET.planName,
};
