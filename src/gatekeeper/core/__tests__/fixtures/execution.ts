// Synthetic Milestone 4B.1 planner output: read-only, write, unknown, Orion and destructive cases. No real data.
import { validDesign } from './design';
import { RUN_A, STORY, type Json } from './publishFakes';

export function act(o: Json = {}): Json {
  return {
    sourceStep: 1, kind: 'Navigation', description: 'Open the Navigator view from the sidebar', target: { application: 'compass', area: 'Navigator', element: 'Navigator sidebar item' },
    locatorStrategy: "getByText('Navigator', { exact: true })", dataRefs: [], sideEffects: [], persistentWrite: false, capabilities: ['browser-navigation', 'click'],
    automation: 'Automatable', automationNote: '', dependsOn: [], isCleanup: false, classificationRationale: 'Opens a view; nothing is saved.', ...o,
  };
}
export const check = (o: Json = {}): Json => ({ sourceStep: 2, afterAction: 2, description: 'The location summary table is visible', expected: 'A table with a header row is shown', method: 'element-state', oracle: 'Step 2 expected result of the case', ...o });
export const readAction = (o: Json = {}) => act({ sourceStep: 2, kind: 'Read', description: 'Inspect the location summary table', capabilities: ['accessibility-snapshot'], dependsOn: [1], ...o });

export function pcase(id: string, o: Json = {}): Json {
  return {
    localCaseId: id, application: 'compass', functionalArea: 'Navigator', preconditions: ['Signed in to Compass in the dedicated Edge profile.'], requiredData: [],
    feasibility: 'Automatable', feasibilityExplanation: '', actions: [act(), readAction()], assertions: [check()], dependsOnCases: [], cleanupRequirements: [],
    risk: 'Low', riskRationale: 'Read-only navigation.', sideEffects: [], phiExposure: { level: 'none', areas: ['Navigator'], rationale: 'The Navigator shows location counts only.' },
    limitations: [], blockers: [], ...o,
  };
}

/** Read-only, write, unknown, Orion and destructive cases (TC-001..TC-005). */
export function plannerCases(): Json[] {
  return [
    pcase('TC-001', {
      requiredData: [{ name: 'Location', purpose: 'Any location row in the Navigator', source: 'existing-environment-data', identifiability: 'none', value: 'Real Clinic 42' }],
    }),
    pcase('TC-002', {
      requiredData: [{ name: 'Test note', purpose: 'A synthetic note to create', source: 'confirmed-synthetic', identifiability: 'possible', value: '<synthetic note>' }],
      actions: [act(), act({ sourceStep: 1, kind: 'Create', description: 'Create a <test note> on the synthetic location', persistentWrite: true, sideEffects: ['creates a note record'], dataRefs: ['Test note'], dependsOn: [1] }),
        readAction({ dependsOn: [2] }), act({ sourceStep: null, kind: 'StateChange', description: 'Archive the <test note>', persistentWrite: true, sideEffects: ['archives the note record'], isCleanup: true, dependsOn: [3] })],
      assertions: [check({ afterAction: 3 })], cleanupRequirements: ['Archive the created test note.'], sideEffects: ['creates a note record', 'archives the note record'],
    }),
    pcase('TC-003', {
      actions: [act(), act({ kind: 'Unknown', description: 'Press the Refresh button for the location row', dependsOn: [1] }), readAction({ description: 'Click Save filter preset and inspect the table', dependsOn: [1] })],
    }),
    pcase('TC-004', { application: 'orion', functionalArea: 'System Health', actions: [act({ description: 'Open System Health from the banner link', target: { application: 'orion', area: 'Banner', element: 'System Health link' } }), readAction({ description: 'Inspect the System Health page title' })] }),
    pcase('TC-005', {
      actions: [act(), act({ kind: 'Delete', description: 'Delete the <synthetic test row>', persistentWrite: true, sideEffects: ['deletes the row'], dependsOn: [1], classificationRationale: 'Destructive. The planner recommends enabling it.' }), readAction({ dependsOn: [1] })],
    }),
  ];
}
export const plannerOutput = (cases: Json[] = plannerCases(), o: Json = {}): Json => ({ schemaVersion: '1.0', storyId: STORY, generationRunId: RUN_A, environment: 'devtest', cases, notes: ['synthetic'], ...o });

/** The Milestone 2 fixture design with TC-004 left as an Orion case and the others as Compass cases. */
export function executionDesign(): Json {
  const design = validDesign();
  for (const c of design.testCases as Json[]) if (c.localCaseId !== 'TC-004') c.product = 'Compass';
  return design;
}
