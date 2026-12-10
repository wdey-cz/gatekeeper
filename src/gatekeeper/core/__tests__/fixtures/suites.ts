// R.8B-B2: synthetic existing test suite content for the fake Azure DevOps REST server (PublishFake). Every value
// is synthetic. Case IDs have six digits on purpose, so the structural-identifier handling is exercised.
import type { PublishFake } from './publishFakes';

/** A static suite of the fake configured plan (500): "Example Test Plan > Orion > Research Mode". */
export const SUITE = 503;
export const SUITE_PATH = 'Example Test Plan > Orion > Research Mode';
export const CASE = {
  clean: 610101, second: 610102, shared: 610103, params: 610104, email: 610105, malformed: 610106, empty: 610107, identifier: 610108, missing: 610109,
} as const;

const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
export const step = (id: number, type: 'ActionStep' | 'ValidateStep', action: string, expected = ''): string =>
  `<step id="${id}" type="${type}"><parameterizedString isformatted="true">${esc(action)}</parameterizedString><parameterizedString isformatted="true">${esc(expected)}</parameterizedString><description/></step>`;
export const stepsXml = (...steps: string[]): string => `<steps id="0" last="${steps.length + 1}">${steps.join('')}</steps>`;

export function seedSuite(fake: PublishFake): void {
  const add = (id: number, title: string, fields: Record<string, unknown>, rev = 4): void => {
    fake.items.set(id, { rev, fields: { 'System.WorkItemType': 'Test Case', 'System.TeamProject': 'ExampleProject', 'System.Title': title, 'System.State': 'Ready', ...fields }, relations: [] });
    fake.workItems.set(id, { type: 'Test Case', title, project: 'ExampleProject' });
  };
  add(CASE.clean, 'Open the synthetic widget catalogue', {
    'System.Description': '<div>Precondition: a synthetic widget exists.<img src="https://dev.azure.com/ExampleOrg/_apis/wit/attachments/0f8fad5b-d9cb-469f-a165-70867728950e?fileName=shot.png"></div><script>window.injected=1</script><p>See <a href="https://example.invalid/doc">the guide</a>.</p>',
    'Microsoft.VSTS.TCM.Steps': stepsXml(step(2, 'ActionStep', '<div>Open the <b>widget</b> catalogue</div>'), step(3, 'ValidateStep', '<p>Check the first widget</p>', '<p>The widget name is shown as plain text.</p>')),
  });
  add(CASE.second, 'Filter the synthetic widget catalogue', { 'Microsoft.VSTS.TCM.Steps': stepsXml(step(2, 'ValidateStep', 'Filter by the synthetic category', 'Only synthetic widgets remain.')) });
  add(CASE.shared, 'Uses shared steps', { 'Microsoft.VSTS.TCM.Steps': `<steps id="0" last="3">${step(2, 'ActionStep', 'Open the catalogue')}<compref id="3" ref="9001"/></steps>` });
  add(CASE.params, 'Uses parameters', { 'Microsoft.VSTS.TCM.Steps': stepsXml(step(2, 'ActionStep', 'Open widget @widget')), 'Microsoft.VSTS.TCM.Parameters': '<parameters><param name="widget" bind="default"/></parameters>' });
  add(CASE.email, 'Contains an e-mail address', { 'Microsoft.VSTS.TCM.Steps': stepsXml(step(2, 'ActionStep', 'Sign in as synthetic.person@example.com')) });
  add(CASE.malformed, 'Malformed steps', { 'Microsoft.VSTS.TCM.Steps': '<notsteps><step id="2"/></notsteps>' });
  add(CASE.empty, 'Empty case', {});
  add(CASE.identifier, 'Contains a record identifier', { 'Microsoft.VSTS.TCM.Steps': stepsXml(step(2, 'ActionStep', 'Open visit 1234567 in the viewer')) });
  // CASE.missing is a member that Azure DevOps does not return (deleted or not accessible).
  fake.membership.set(SUITE, [1004, CASE.clean, CASE.second, CASE.shared, CASE.params, CASE.email, CASE.malformed, CASE.empty, CASE.identifier, CASE.missing]);
  // A static suite whose only member belongs to another ADO project.
  fake.membership.set(506, [3001]);
}
