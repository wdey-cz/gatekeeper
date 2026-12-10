import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { extractScenarios, normalizeHtml } from '../ado/html';
import { parseTestSteps } from '../ado/steps';
import { InputError, parseStoryInput } from '../input';
import { ROOT_AC, STEPS_XML } from './fixtures/synthetic';
import { TEST_TARGET } from './fixtures/target';

describe('parseStoryInput', () => {
  it('accepts a positive integer and canonical URLs', () => {
    assert.deepEqual(parseStoryInput(['1001'], TEST_TARGET), { storyId: 1001, source: 'id', project: 'ExampleProject' });
    assert.equal(parseStoryInput(['https://dev.azure.com/ExampleOrg/ExampleProject/_workitems/edit/1001'], TEST_TARGET).storyId, 1001);
    assert.equal(parseStoryInput(['https://dev.azure.com/exampleorg/exampleproject/_workitems/edit/1001/'], TEST_TARGET).storyId, 1001);
    assert.equal(parseStoryInput(['https://dev.azure.com/ExampleOrg/ExampleProject/_workitems/edit/1001?src=x#y'], TEST_TARGET).storyId, 1001);
  });

  const rejects: Array<[string, string[]]> = [
    ['no argument', []],
    ['two arguments', ['1', '2']],
    ['zero', ['0']],
    ['negative', ['-5']],
    ['unsafe integer', ['99999999999999999999']],
    ['shell fragment', ['1001; rm -rf .']],
    ['command substitution', ['$(whoami)']],
    ['other host', ['https://evil.example.com/ExampleOrg/ExampleProject/_workitems/edit/1']],
    ['lookalike host', ['https://dev.azure.com.evil.com/ExampleOrg/ExampleProject/_workitems/edit/1']],
    ['http', ['http://dev.azure.com/ExampleOrg/ExampleProject/_workitems/edit/1']],
    ['credentials', ['https://user:pat@dev.azure.com/ExampleOrg/ExampleProject/_workitems/edit/1']],
    ['other org', ['https://dev.azure.com/Other/ExampleProject/_workitems/edit/1']],
    ['other project', ['https://dev.azure.com/ExampleOrg/Other/_workitems/edit/1']],
    ['wrong path', ['https://dev.azure.com/ExampleOrg/ExampleProject/_git/repo']],
    ['non-numeric id', ['https://dev.azure.com/ExampleOrg/ExampleProject/_workitems/edit/abc']],
    ['port', ['https://dev.azure.com:8443/ExampleOrg/ExampleProject/_workitems/edit/1']],
  ];
  for (const [name, args] of rejects) {
    it(`rejects ${name}`, () => assert.throws(() => parseStoryInput(args, TEST_TARGET), InputError));
  }
});

describe('normalizeHtml', () => {
  it('preserves nested ordered list structure and extracts scenarios', () => {
    const n = normalizeHtml(ROOT_AC);
    assert.equal(n.text, [
      'Acceptance Criteria:',
      '1. Scenario: Show widget as text',
      '  a. Given a user opens the widget',
      '  b. When it loads',
      '  c. Then text is shown',
      '2. Scenario: Keep other widgets unchanged',
      '  a. Given another widget',
      '  b. Then behavior is unchanged',
    ].join('\n'));
    const scenarios = extractScenarios(n.text);
    assert.equal(scenarios.length, 2);
    assert.equal(scenarios[0].title, 'Show widget as text');
    assert.deepEqual(scenarios[1].steps, ['Given another widget', 'Then behavior is unchanged']);
  });

  it('drops scripts, decodes entities, keeps link text only and records attachments and mentions', () => {
    const n = normalizeHtml('<p>A &amp; B &lt;tag&gt; &#8217;x&#x2019; &nbsp;C​</p><script>alert(1)</script><style>p{}</style>'
      + '<a href="https://dev.azure.com/ExampleOrg/ExampleProject/_workitems/edit/42/">#42</a>'
      + '<img src="https://dev.azure.com/V/x/_apis/wit/attachments/6dbdd755-4f20-4010-819d-c31e994b632c?fileName=image.png" alt=Image>');
    assert.match(n.text, /A & B <tag> ’x’ C/);
    assert.doesNotMatch(n.text, /alert/);
    assert.match(n.text, /#42/);
    assert.deepEqual(n.mentionedWorkItemIds, [42]);
    assert.deepEqual(n.attachments, [{ attachmentId: '6dbdd755-4f20-4010-819d-c31e994b632c', fileName: 'image.png' }]);
  });

  it('renders tables as rows and handles empty input', () => {
    assert.equal(normalizeHtml('<table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table>').text, '| A | B |\n| 1 | 2 |');
    assert.equal(normalizeHtml(null).text, '');
    assert.equal(normalizeHtml('<div><br></div>').text, '');
  });
});

describe('parseTestSteps', () => {
  it('parses action and expected result pairs from Steps XML', () => {
    const { steps, warnings } = parseTestSteps(STEPS_XML);
    assert.deepEqual(warnings, []);
    assert.deepEqual(steps, [
      { stepId: 2, type: 'ActionStep', action: 'Open the widget', expectedResult: '' },
      { stepId: 3, type: 'ValidateStep', action: 'Look at it', expectedResult: 'Text & markup shown' },
    ]);
  });

  it('reports shared steps and malformed XML instead of failing', () => {
    assert.match(parseTestSteps('<steps id="0" last="2"><compref id="2" ref="77"/></steps>').warnings[0], /shared-step/);
    assert.equal(parseTestSteps('<steps><step').steps.length, 0);
    assert.deepEqual(parseTestSteps(null), { steps: [], warnings: [] });
  });
});
