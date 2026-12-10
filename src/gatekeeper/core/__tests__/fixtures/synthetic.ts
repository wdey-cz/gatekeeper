/** Synthetic, non-sensitive fixtures shaped like observed ADO MCP results. IDs are fictional. */
import { ADO_TOOL_PREFIX } from '../../config';
import type { ToolCall } from '../../runtime/stream';

const wiUrl = (id: number): string => `https://dev.azure.com/Org/abc/_apis/wit/workItems/${id}`;
const rel = (r: string, id: number, name: string): Record<string, unknown> => ({ rel: r, url: wiUrl(id), attributes: { isLocked: false, name } });

let counter = 0;
export function call(tool: string, input: Record<string, unknown>, data: unknown, opts: { raw?: string; isError?: boolean } = {}): ToolCall {
  counter += 1;
  return {
    toolUseId: `toolu_${counter}`,
    name: tool === 'ToolSearch' ? tool : `${ADO_TOOL_PREFIX}${tool}`,
    input,
    resultText: opts.raw ?? JSON.stringify(data),
    isError: opts.isError ?? false,
  };
}

export const ROOT_AC = '<div><b>Acceptance Criteria:</b></div><div><ol>'
  + '<li><b>Scenario: Show widget as text</b></li><ol style="list-style:lower-alpha;"><li>Given a user opens the widget</li><li>When it loads</li><li>Then text is shown</li></ol>'
  + '<li><b>Scenario: Keep other widgets unchanged</b></li><ol style="list-style:lower-alpha;"><li>Given another widget</li><li>Then behavior is unchanged</li></ol>'
  + '</ol></div>';

export const STEPS_XML = '<steps id="0" last="3"><step id="2" type="ActionStep"><parameterizedString isformatted="true">&lt;div&gt;Open the widget&lt;/div&gt;</parameterizedString><parameterizedString isformatted="true">&lt;p&gt;&lt;br&gt;&lt;/p&gt;</parameterizedString><description /></step>'
  + '<step id="3" type="ValidateStep"><parameterizedString isformatted="true">&lt;p&gt;Look at it&lt;/p&gt;</parameterizedString><parameterizedString isformatted="true">&lt;p&gt;Text &amp;amp; markup shown&lt;/p&gt;</parameterizedString><description /></step></steps>';

export function rootItem(): Record<string, unknown> {
  return {
    id: 1001,
    rev: 7,
    fields: {
      'System.Id': 1001, 'System.WorkItemType': 'User Story', 'System.Title': 'Show widget as readable text',
      'System.State': 'Active', 'Custom.Product': 'Orion', 'System.AreaPath': 'Proj\\Team', 'System.Parent': 1000,
      'System.CommentCount': 2, 'System.AssignedTo': { displayName: 'Someone', uniqueName: 'someone@example.com' },
      'System.Description': '<div>Background: show text.</div><img src="https://dev.azure.com/Org/abc/_apis/wit/attachments/11111111-2222-3333-4444-555555555555?fileName=shot.png">',
      'Microsoft.VSTS.Common.AcceptanceCriteria': ROOT_AC,
    },
    relations: [
      rel('System.LinkTypes.Hierarchy-Reverse', 1000, 'Parent'),
      rel('System.LinkTypes.Hierarchy-Forward', 1003, 'Child'),
      rel('System.LinkTypes.Hierarchy-Forward', 1004, 'Child'),
      rel('System.LinkTypes.Related', 1002, 'Related'),
      rel('System.LinkTypes.Related', 1002, 'Related'),
      rel('System.LinkTypes.Dependency-Reverse', 1002, 'Predecessor'),
      { rel: 'ArtifactLink', url: 'vstfs:///Git/Commit/abc', attributes: { name: 'Fixed in Commit' } },
    ],
  };
}

const item = (id: number, type: string, title: string, extra: Record<string, unknown> = {}, relations?: unknown[]): Record<string, unknown> => ({
  id, rev: 3, fields: { 'System.Id': id, 'System.WorkItemType': type, 'System.Title': title, 'System.State': 'Closed', ...extra }, ...(relations ? { relations } : {}),
});

export function syntheticToolCalls(): ToolCall[] {
  return [
    call('ToolSearch', { query: 'select:x' }, [{ type: 'tool_reference' }]),
    call('wit_work_item', { action: 'get', id: 1001, project: 'ExampleProject', expand: 'All' }, rootItem()),
    call('wit_work_item', { action: 'list_comments', workItemId: 1001, project: 'ExampleProject' }, {
      totalCount: 2, count: 2, comments: [
        { workItemId: 1001, id: 501, text: '<div>Scope note: only text widgets.</div>', createdBy: { displayName: 'Product Owner', uniqueName: 'po@example.com' }, createdDate: '2026-01-01T00:00:00Z' },
        { workItemId: 1001, id: 502, text: '<div>Ready for test.</div>', createdBy: { displayName: 'Dev', uniqueName: 'dev@example.com' }, createdDate: '2026-01-02T00:00:00Z' },
      ],
    }),
    call('wit_work_item', { action: 'get_batch', ids: [1000, 1002, 1003, 1004], expand: 'Relations' }, [
      item(1000, 'Feature', 'Widget enhancements', { 'System.Parent': 999 }, [rel('System.LinkTypes.Hierarchy-Forward', 1001, 'Child'), rel('System.LinkTypes.Hierarchy-Reverse', 999, 'Parent')]),
      item(1002, 'Spike', 'Investigate widget format', {}, [rel('System.LinkTypes.Related', 1001, 'Related'), rel('System.LinkTypes.Related', 1005, 'Related'), rel('System.LinkTypes.Related', 1006, 'Related')]),
      item(1003, 'Task', 'QA Testing', { 'System.Parent': 1001 }, [rel('System.LinkTypes.Hierarchy-Reverse', 1001, 'Parent')]),
      item(1004, 'Test Case', 'Verify widget text', { 'System.Parent': 1001, 'Microsoft.VSTS.TCM.Steps': STEPS_XML }, [rel('System.LinkTypes.Hierarchy-Reverse', 1001, 'Parent')]),
    ]),
    call('wit_work_item', { action: 'get', id: 999, expand: 'Relations' }, item(999, 'Epic', 'Widget epic', {}, [rel('System.LinkTypes.Hierarchy-Forward', 1000, 'Child')])),
    call('wit_work_item', { action: 'get_batch', ids: [1005], expand: 'Relations' }, [item(1005, 'Bug', 'Widget renders black', {}, [rel('System.LinkTypes.Related', 1007, 'Related')])]),
    call('testplan', { action: 'list_plans', project: 'ExampleProject' }, { items: [{ id: 60, name: 'Other plan', rootSuite: { id: 61 } }, { id: 50, name: 'Example Test Plan', rootSuite: { id: 51 } }] }),
    call('testplan', { action: 'list_suites', project: 'ExampleProject', planId: 50 }, { items: [
      { id: 51, name: 'Example Test Plan', suiteType: 'StaticTestSuite', plan: { id: 50 } },
      { id: 52, name: 'Orion', suiteType: 'StaticTestSuite', plan: { id: 50 }, parentSuite: { id: 51 } },
      { id: 53, name: 'Research Mode', suiteType: 'StaticTestSuite', plan: { id: 50 }, parentSuite: { id: 52 } },
      { id: 54, name: 'Research tab', suiteType: 'DynamicTestSuite', plan: { id: 50 }, parentSuite: { id: 52 } },
    ] }),
    call('testplan', { action: 'list_cases', project: 'ExampleProject', planId: 50, suiteId: 53 }, { items: [
      { workItem: { id: 1004, name: 'Verify widget text' }, pointAssignments: [{ id: 9001, configurationId: 13 }] },
      { workItem: { id: 1010, name: 'Unrelated layout case' }, pointAssignments: [{ id: 9002, configurationId: 13 }] },
    ] }),
  ];
}

const ref = (workItemId: number, field: string, section: string | null = null, commentId: number | null = null) => ({ workItemId, field, section, commentId });

export function validAnalysis(): Record<string, unknown> {
  const s = (text: string, classification: string, refs: unknown[]) => ({ text, classification, sourceRefs: refs });
  return {
    schemaVersion: '1.0', rootId: 1001, rootRevision: 7, rootType: 'User Story', product: 'Orion',
    businessObjective: s('Users read widget content as text.', 'explicit', [ref(1001, 'System.Description')]),
    currentBehavior: [s('Widget shows markup.', 'derived', [ref(1002, 'System.Title')])],
    requestedBehavior: [s('Widget shows readable text.', 'explicit', [ref(1001, 'Microsoft.VSTS.Common.AcceptanceCriteria', 'Scenario 1')])],
    scenarios: [
      { scenarioId: 'SCN-01', title: 'Show widget as text', steps: [{ keyword: 'Given', text: 'a user opens the widget' }, { keyword: 'When', text: 'it loads' }, { keyword: 'Then', text: 'text is shown' }], sourceRefs: [ref(1001, 'Microsoft.VSTS.Common.AcceptanceCriteria', 'Scenario 1')] },
      { scenarioId: 'SCN-02', title: 'Keep other widgets unchanged', steps: [{ keyword: 'Given', text: 'another widget' }, { keyword: 'Then', text: 'behavior is unchanged' }], sourceRefs: [ref(1001, 'Microsoft.VSTS.Common.AcceptanceCriteria', 'Scenario 2')] },
    ],
    requirements: [
      { localId: 'REQ-001', classification: 'explicit', text: 'Display widget as text.', sourceRefs: [ref(1001, 'Microsoft.VSTS.Common.AcceptanceCriteria')], scope: 'in', scenarioIds: ['SCN-01'] },
      { localId: 'REQ-002', classification: 'explicit', text: 'Only text widgets are in scope.', sourceRefs: [ref(1001, 'Comment', null, 501)], scope: 'in', scenarioIds: [] },
      { localId: 'REQ-003', classification: 'assumed', text: 'Large widgets load within normal time.', sourceRefs: [], scope: 'unclear', scenarioIds: [] },
    ],
    inScope: [s('Text widgets.', 'explicit', [ref(1001, 'Comment', null, 501)])],
    outOfScope: [], dependencies: [s('Depends on spike findings.', 'explicit', [ref(1001, 'Relations')])],
    impactedAreas: [], regressionRisks: [s('Other widgets could regress.', 'derived', [ref(1001, 'Microsoft.VSTS.Common.AcceptanceCriteria', 'Scenario 2')])],
    conflicts: [], assumptions: [s('Test data exists.', 'assumed', [])], unknowns: [s('Exact empty-state wording.', 'unknown', [])],
    relatedContext: [{ workItemId: 1002, relevance: 'high', summary: 'Spike that identified the format.' }],
    existingCoverage: [{ testCaseId: 1004, title: 'Verify widget text', relationship: 'child-linked', coversScenarioIds: ['SCN-01'], assessment: 'Covers the happy path only.' }],
    suiteCandidates: [{ suiteId: 53, name: 'Research Mode', confidence: 'high', rationale: 'Static suite under Orion matching the area.' }],
    summary: 'Synthetic summary.', retrievalNotes: [],
  };
}
