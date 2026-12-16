// Synthetic test design and review for the synthetic dossier (story 1001, revision 7). No live data.
const ref = (workItemId: number, field: string, section: string | null = null, commentId: number | null = null) => ({ workItemId, field, section, commentId });
const AC = 'Microsoft.VSTS.Common.AcceptanceCriteria';

type Json = Record<string, unknown>;

export function testCase(n: number, extra: Json = {}): Json {
  return {
    localCaseId: `TC-${String(n).padStart(3, '0')}`,
    title: `Synthetic case ${n}`,
    objective: 'Prove the widget shows readable text.',
    product: 'Orion',
    functionalArea: 'Widgets',
    priority: 1,
    category: 'positive',
    preconditions: ['A user with access to the widget page is signed in.'],
    testData: [{ name: 'Widget record', description: 'A widget with markup content', value: '<widget with markup content>', source: 'placeholder', sensitive: false }],
    steps: [
      { action: `Open widget page variant ${n}`, expectedResult: '' },
      { action: 'Look at the widget content', expectedResult: `The widget shows plain readable text (variant ${n}) without markup tags.` },
    ],
    sourceRefs: [ref(1001, AC, 'Scenario 1')],
    requirementIds: ['REQ-001'],
    scenarioIds: ['SCN-01'],
    executionFeasibility: 'UI',
    feasibilityNotes: 'Needs a browser session and a prepared widget.',
    blockers: [],
    disposition: 'new',
    existingTestCaseIds: [],
    dispositionRationale: 'No existing case checks this variant.',
    assumptionDependencies: [],
    status: 'Not Executed',
    ...extra,
  };
}

export function validDesign(): Json {
  return {
    schemaVersion: '1.0',
    rootId: 1001,
    rootRevision: 7,
    testCases: [
      testCase(1),
      testCase(2, {
        title: 'Extend existing widget text case with markup check',
        disposition: 'extend',
        existingTestCaseIds: [1004],
        dispositionRationale: 'Case 1004 opens the widget but does not check markup is absent.',
      }),
      testCase(3, {
        title: 'Other widgets keep their behavior',
        category: 'regression',
        priority: 3,
        requirementIds: [],
        scenarioIds: ['SCN-02'],
        sourceRefs: [ref(1001, AC, 'Scenario 2')],
      }),
      testCase(4, {
        title: 'Non-text widgets are not converted',
        category: 'negative',
        priority: 2,
        requirementIds: ['REQ-002'],
        scenarioIds: [],
        sourceRefs: [ref(1001, 'Comment', null, 501)],
      }),
      testCase(5, {
        title: 'Large widget loads in normal time',
        category: 'boundary',
        priority: 3,
        requirementIds: ['REQ-003'],
        scenarioIds: [],
        sourceRefs: [],
        assumptionDependencies: ['The size threshold for a large widget is not stated.'],
      }),
    ],
    coverage: [
      { targetId: 'SCN-01', status: 'covered', reason: 'TC-001 and TC-002 verify the scenario.' },
      { targetId: 'SCN-02', status: 'covered', reason: 'TC-003.' },
      { targetId: 'REQ-001', status: 'covered', reason: 'TC-001.' },
      { targetId: 'REQ-002', status: 'covered', reason: 'TC-004.' },
      // Coverage rules 2 (R.7B.4): an assumption-dependent candidate alone leaves the target uncovered.
      { targetId: 'REQ-003', status: 'uncovered', reason: 'Only an assumption-dependent candidate exists.' },
    ],
    notes: [],
  };
}

export function validReview(extraFindings: Json[] = []): Json {
  return {
    schemaVersion: '1.0',
    rootId: 1001,
    findings: [
      {
        findingId: 'RV-01', kind: 'non-observable', severity: 'minor', testCaseIds: ['TC-003'], targetIds: ['SCN-02'], existingTestCaseIds: [],
        sourceRefs: [ref(1001, AC, 'Scenario 2')], description: 'TC-003 should name which widgets are checked.', correction: 'List the widget types.',
      },
      ...extraFindings,
    ],
    coverageVerdicts: ['SCN-01', 'SCN-02', 'REQ-001', 'REQ-002', 'REQ-003'].map((targetId) => ({
      targetId, status: targetId === 'REQ-003' ? 'uncovered' : 'covered', testCaseIds: [], comment: 'Checked.',
    })),
    residualLimitations: ['Widget attachment was not retrieved.'],
    summary: 'Reasonable design with minor gaps.',
  };
}

export const majorFinding: Json = {
  findingId: 'RV-02', kind: 'unsupported-expected-result', severity: 'major', testCaseIds: ['TC-004'], targetIds: ['REQ-002'], existingTestCaseIds: [],
  sourceRefs: [], description: 'TC-004 expected result is not supported by comment 501.', correction: null,
};

/**
 * Assumptions answered from Requirement coverage: the analysis states three assumptions (one no case depends on, one shared by TC-001 and
 * TC-004, one only TC-001 repeats with other spacing and case), and TC-005 keeps a dependency that matches none. Synthetic only.
 */
export const ASSUMPTION_REACHABLE = 'The widget page is reachable for a signed-in user.';
export const ASSUMPTION_RENDER = 'Widgets render within two seconds.';
export function assumptionRunOptions(base: Json = validDesign()): { design: Json; mutateAnalysis: (a: Json) => void } {
  const design = JSON.parse(JSON.stringify(base)) as { testCases: Array<Json & { localCaseId: string }> };
  const tc = (id: string) => design.testCases.find((c) => c.localCaseId === id)!;
  tc('TC-001').assumptionDependencies = [ASSUMPTION_REACHABLE, '  widgets RENDER   within two seconds. '];
  tc('TC-004').assumptionDependencies = [ASSUMPTION_REACHABLE];
  return {
    design: design as unknown as Json,
    mutateAnalysis: (a) => { (a.assumptions as unknown[]).push({ text: ASSUMPTION_REACHABLE, classification: 'assumed', sourceRefs: [] }, { text: ASSUMPTION_RENDER, classification: 'assumed', sourceRefs: [] }); },
  };
}
