import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildAdoExport, csvCell, EXPORT_COLUMNS, IMPORT_COLUMNS } from '../publish/adoExport';
import type { WorkingCase } from '../publish/workspace';
import { TestCase } from '../schemas/testDesign';
import { testCase } from './fixtures/design';

type Json = Record<string, any>;
const APPROVER = 'Reviewer Example';

function working(n: number, state: WorkingCase['state'], extra: Json = {}, wc: Partial<WorkingCase> = {}): WorkingCase {
  const approved = ['Approved', 'Published', 'PublicationFailed'].includes(state);
  return {
    localCaseId: `TC-${String(n).padStart(3, '0')}`, origin: 'generated', case: TestCase.parse(testCase(n, extra)), revision: 1, contentHash: 'h'.repeat(64), originalContentHash: null,
    state, approval: approved ? { by: APPROVER, at: '2026-01-01T00:00:00.000Z', caseRevision: 1, contentHash: 'h'.repeat(64), note: null } : null,
    exclusion: state === 'Excluded' ? { reason: 'Not relevant to the story.', by: APPROVER, at: '2026-01-01T00:00:00.000Z' } : null,
    publication: null, updatedAt: '2026-01-01T00:00:00.000Z', updatedBy: APPROVER, ...wc,
  };
}
const lines = (csv: string): string[] => csv.replace(/^﻿/, '').split('\r\n').filter((l) => l !== '');

describe('Stage 4 ADO CSV export', () => {
  it('exports approved new cases only: one row per step, case fields on the first row', () => {
    const r = buildAdoExport([working(1, 'Approved'), working(2, 'NeedsReview'), working(3, 'Excluded'), working(4, 'Draft'), working(5, 'ReadyForApproval')]);
    assert.deepEqual(r.included, ['TC-001']);
    assert.equal(r.notApproved, 4, 'not yet decided and rejected cases are never exported');
    assert.deepEqual(r.skipped, []);
    const l = lines(r.csv);
    assert.equal(l[0], EXPORT_COLUMNS.join(','));
    assert.equal(l[1], 'Test Case,Synthetic case 1,1,Open widget page variant 1,,1');
    assert.equal(l[2], ',,2,Look at the widget content,The widget shows plain readable text (variant 1) without markup tags.,');
    assert.equal(l.length, 3);
    assert.ok(r.csv.startsWith('﻿'), 'UTF-8 byte-order mark for spreadsheet applications');
    assert.ok(r.csv.endsWith('\r\n'));
    assert.ok(!r.csv.includes('Synthetic case 3'), 'a rejected case is absent');
  });

  it('reports approved cases it leaves out, with the reason', () => {
    const r = buildAdoExport([
      working(1, 'Approved'),
      working(2, 'Approved', { disposition: 'extend', existingTestCaseIds: [1004] }),
      working(3, 'Approved', { disposition: 'reuse', existingTestCaseIds: [1004], steps: [] }),
      working(4, 'Published'),
      working(5, 'PublicationFailed'),
      working(6, 'Approved', { title: 'See TC-009 for the background' }),
    ]);
    assert.deepEqual(r.included, ['TC-001']);
    const reason = (id: string) => r.skipped.find((s) => s.localCaseId === id)?.reason ?? '';
    assert.match(reason('TC-002'), /extend.*1004.*duplicate/);
    assert.match(reason('TC-003'), /reuse/);
    assert.match(reason('TC-004'), /Already published/);
    assert.match(reason('TC-005'), /Publication failed/);
    assert.match(reason('TC-006'), /local case references \(TC-009\)/);
    assert.equal(r.skipped.length, 5);
  });

  it('exports the edited working copy and a case without steps as a single row', () => {
    const edited = working(1, 'Approved', { title: 'Edited title', priority: 2, steps: [] });
    const r = buildAdoExport([edited]);
    assert.deepEqual(lines(r.csv).slice(1), ['Test Case,Edited title,,,,2']);
  });

  it('neutralizes spreadsheet formulas and quotes commas, quotes and line breaks', () => {
    assert.equal(csvCell('=HYPERLINK("x")'), '"\'=HYPERLINK(""x"")"');
    assert.equal(csvCell('+1'), "'+1");
    assert.equal(csvCell('-2'), "'-2");
    assert.equal(csvCell('@SUM(A1)'), "'@SUM(A1)");
    assert.equal(csvCell('plain'), 'plain');
    assert.equal(csvCell('a,b'), '"a,b"');
    assert.equal(csvCell('say "hi"'), '"say ""hi"""');
    assert.equal(csvCell('one\ntwo'), '"one\ntwo"');
    assert.equal(csvCell('one\r\ntwo'), '"one\ntwo"');
    const r = buildAdoExport([working(1, 'Approved', { title: '=cmd|"/c calc"!A1', steps: [{ action: '-open', expectedResult: 'Shows "x", then y' }] })]);
    const l = lines(r.csv);
    assert.ok(l[1].startsWith('Test Case,"\'=cmd|""/c calc""!A1",1,\'-open,"Shows ""x"", then y",1'), l[1]);
  });

  it('contains no reviewer identity, hash, local ID or other workspace metadata', () => {
    const r = buildAdoExport([working(1, 'Approved')]);
    for (const s of [APPROVER, 'h'.repeat(64), 'TC-001', '2026-01-01']) assert.ok(!r.csv.includes(s), `must not contain ${s}`);
  });

  it('exports nothing for an empty workspace', () => {
    const r = buildAdoExport([]);
    assert.deepEqual(r.included, []);
    assert.equal(lines(r.csv).length, 1);
  });
});

describe('Azure DevOps import profile (Review → Test cases)', () => {
  const profile = { importProfile: { areaPath: 'Example Project' } };
  it('leaves the original export byte for byte unchanged without the profile', () => {
    const cases = [working(1, 'Approved'), working(2, 'NeedsReview')];
    assert.equal(buildAdoExport(cases, {}).csv, buildAdoExport(cases).csv);
    assert.equal(lines(buildAdoExport(cases).csv)[0], EXPORT_COLUMNS.join(','));
  });

  it('writes the import columns, ordered steps with separate action and expected result, and the case fields once', () => {
    const r = buildAdoExport([working(1, 'Approved', { steps: [{ action: 'Open the page', expectedResult: 'The page opens.' }, { action: 'Click Save', expectedResult: 'A saved message shows.' }, { action: 'Close the page', expectedResult: '' }] })], profile);
    assert.deepEqual(r.included, ['TC-001']);
    const l = lines(r.csv);
    assert.equal(l[0], IMPORT_COLUMNS.join(','));
    assert.equal(l.length, 4);
    assert.ok(l[1].startsWith(',Test Case,Synthetic case 1,1,Open the page,The page opens.,Example Project,,Design,1,'), l[1]);
    assert.equal(l[2], ',,,2,Click Save,A saved message shows.,,,,,');
    assert.equal(l[3], ',,,3,Close the page,,,,,,');
    assert.ok(r.csv.startsWith('﻿') && r.csv.endsWith('\r\n'));
  });

  it('leaves ID and Assigned To blank, sets State to Design, and puts objective, preconditions and test data in the description as escaped HTML', () => {
    const r = buildAdoExport([working(1, 'Approved', { objective: 'Check <b>bold</b> & more', preconditions: ['A user exists', 'The "page" is open'], testData: [{ name: 'Patient ID', description: 'An existing patient', value: null, source: 'placeholder', sensitive: false }] })], profile);
    const row = lines(r.csv)[1];
    assert.ok(row.startsWith(',Test Case,'), 'ID is blank');
    assert.ok(row.includes(',Example Project,,Design,'), 'Area Path, blank Assigned To, State');
    assert.ok(row.includes('<p><b>Objective:</b> Check &lt;b&gt;bold&lt;/b&gt; &amp; more</p>'), row);
    assert.match(row, /<li>A user exists<\/li>/);
    assert.match(row, /&quot;page&quot; is open/);
    assert.match(row, /Patient ID: An existing patient \(to be prepared\)/);
    assert.ok(!row.includes('<b>bold</b>'), 'case text is escaped, never markup');
  });

  it('applies the same selection rules as the original export, and contains no reviewer, hash or local ID', () => {
    const r = buildAdoExport([working(1, 'Approved'), working(2, 'Approved', { disposition: 'extend', existingTestCaseIds: [1004] }), working(3, 'Published'), working(4, 'NeedsReview')], profile);
    assert.deepEqual(r.included, ['TC-001']);
    assert.equal(r.skipped.length, 2);
    assert.equal(r.notApproved, 1);
    for (const s of [APPROVER, 'h'.repeat(64), 'TC-001', '2026-01-01']) assert.ok(!r.csv.includes(s), `must not contain ${s}`);
  });

  it('writes a case without steps as one row', () => {
    const r = buildAdoExport([working(1, 'Approved', { steps: [] })], profile);
    assert.ok(lines(r.csv)[1].startsWith(',Test Case,Synthetic case 1,,,,Example Project,,Design,1,'));
    assert.equal(lines(r.csv).length, 2);
  });
});
