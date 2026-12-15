// Reference data for execution sessions: the parts of a run's JSON and ZIP reference documents that approved cases refer to.
// Synthetic documents only.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { jsonArrayElements, referenceDataBlock, selectReferenceData } from '../execute/referenceData';
import type { SnapshotEntry } from '../resources/schema';

const folders = Array.from({ length: 12 }, (_, i) => {
  const n = String(i + 1).padStart(2, '0');
  // Every package shares the run date; half share a race code. Neither names a package.
  return { dir: `packages/pkg-${n}-coded`, visit: `9751000${n}`, json: `{"visitId":"9751000${n}","patientId":"qa-pt-${n}x","runDate":"2026-12-14","race":"${i % 2 ? '2106-3' : '1002-5'}"}` };
});
const zipText = [
  `## File: index.csv\nvisitId,folder\n${folders.map((f) => `${f.visit},${f.dir}`).join('\n')}`,
  ...folders.map((f) => `## File: ${f.dir}/create-request.json\n${f.json}`),
].join('\n\n');
const indexText = `[${folders.map((f) => `{"folder":"${f.dir}","visitId":"${f.visit}","story":199909}`).join(',')}]`;
const entry = (resourceId: string, format: string, body: string): SnapshotEntry => ({
  resourceId, revision: 1, type: 'external-document', title: `${resourceId}.${format}`, source: { kind: 'external-document', format } as never,
  text: `Imported from an external document.\nSource: synthetic.\n\n${body}`, chars: body.length,
} as unknown as SnapshotEntry);
const docs = [entry('TMP-0001', 'zip', zipText), entry('TMP-0002', 'json', indexText)];
const pick = (cases: Array<{ localCaseId: string; text: string }>) => selectReferenceData(docs, cases, 199909).documents.map((d) => [d.resourceId, d.parts.map((p) => `${p.unit}:${p.forCases.join('+')}`)]);

describe('Execution reference data', () => {
  it('selects the folder and the index entry of a record a case names by an exact identifier, and nothing for shared values', () => {
    assert.deepEqual(pick([{ localCaseId: 'TC-001', text: 'Open visit 975100003 and check the race.' }]), [
      ['TMP-0001', ['packages/pkg-03-coded:TC-001']],
      ['TMP-0002', ['[2]:TC-001']],
    ]);
    assert.deepEqual(pick([{ localCaseId: 'TC-002', text: 'Story 199909 on 2026-12-14, race code 2106-3.' }]), [], 'the story number, the run date and a code shared by many records name nothing');
    assert.deepEqual(pick([{ localCaseId: 'TC-003', text: 'Use packages/pkg-07-coded.' }]), [['TMP-0001', ['packages/pkg-07-coded:TC-003']], ['TMP-0002', ['[6]:TC-003']]], 'a folder named by its path');
  });

  it('includes an aggregate that lists many records only when a case names it', () => {
    assert.ok(!pick([{ localCaseId: 'TC-001', text: 'Visit 975100003.' }])[0][1].includes('index.csv:TC-001'), 'one matched record never pulls in the index');
    assert.deepEqual(pick([{ localCaseId: 'TC-004', text: 'Compare with index.csv.' }]), [['TMP-0001', ['index.csv:TC-004']]]);
  });

  it('keeps each part whole and exactly as written, and the prompt block is empty without a selection', () => {
    const s = selectReferenceData(docs, [{ localCaseId: 'TC-001', text: 'Visit 975100003.' }], 199909);
    assert.equal(s.documents[0].parts[0].text, `## File: packages/pkg-03-coded/create-request.json\n${folders[2].json}`);
    assert.equal(s.documents[1].parts[0].text, `{"folder":"packages/pkg-03-coded","visitId":"975100003","story":199909}`);
    assert.equal(s.chars, s.documents.flatMap((d) => d.parts).reduce((n, p) => n + p.text.length, 0));
    assert.match(referenceDataBlock(s).join('\n'), /REFERENCE_DATA/);
    assert.deepEqual(referenceDataBlock(null), []);
    assert.deepEqual(referenceDataBlock(selectReferenceData(docs, [{ localCaseId: 'TC-9', text: 'nothing here' }])), []);
  });

  it('splits only a top-level JSON list, from its original text', () => {
    assert.deepEqual(jsonArrayElements('[{"a":[1,2]},"x,y",3.0]'), ['{"a":[1,2]}', '"x,y"', '3.0']);
    assert.equal(jsonArrayElements('{"a":1}'), null);
    assert.equal(jsonArrayElements('[1,2] trailing'), null);
  });
});
