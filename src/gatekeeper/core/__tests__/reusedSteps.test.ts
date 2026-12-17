// Reused Azure DevOps steps (display) and the complete import-profile CSV (new, reuse and extend). Synthetic data only; nothing is fetched.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildAdoExport, IMPORT_COLUMNS } from '../publish/adoExport';
import { existingCasesOf, resolveExistingSteps, reuseLabel } from '../publish/reusedSteps';
import type { WorkingCase } from '../publish/workspace';
import type { Dossier } from '../schemas/dossier';
import { TestCase } from '../schemas/testDesign';
import { testCase } from './fixtures/design';

type Json = Record<string, any>;
const NOTE_SHARED = 'Steps contain 1 shared-step reference(s) that were not expanded.';

function working(n: number, extra: Json = {}): WorkingCase {
  return {
    localCaseId: `TC-${String(n).padStart(3, '0')}`, origin: 'generated', case: TestCase.parse(testCase(n, extra)), revision: 1, contentHash: 'h'.repeat(64), originalContentHash: null,
    state: 'Approved', approval: { by: 'Reviewer Example', at: '2026-01-01T00:00:00.000Z', caseRevision: 1, contentHash: 'h'.repeat(64), note: null },
    exclusion: null, publication: null, updatedAt: '2026-01-01T00:00:00.000Z', updatedBy: 'Reviewer Example', ...{},
  };
}
const item = (id: number, title: string, steps: Array<[string, string]> | null, notes: string[] = [], type = 'Test Case') => ({
  id, type, title, notes, steps: steps === null ? null : steps.map(([action, expectedResult], i) => ({ stepId: i + 2, type: 'ActionStep', action, expectedResult })),
});
const dossier = (items: Json[]): Dossier => ({ items } as unknown as Dossier);
const lines = (csv: string): string[] => csv.replace(/^﻿/, '').split('\r\n').filter((l) => l !== '');
const PROFILE = { areaPath: 'Example Project' };
const EXISTING = existingCasesOf(dossier([
  item(1004, 'Existing sign-in check', [['Open the sign-in page', 'The page opens.'], ['Enter valid data', 'The home page shows.']]),
  item(1005, 'Existing list check', [['Open the list', 'Rows show.']]),
  item(1006, 'Not retrieved', null),
  item(1007, 'Shared steps', [['Only the visible step', 'Seen.']], [NOTE_SHARED]),
  item(1008, 'Empty', []),
  item(1099, 'A story', [['x', 'y']], [], 'User Story'),
]));
const reuse = (n: number, ids: number[]) => working(n, { disposition: 'reuse', existingTestCaseIds: ids, steps: [] });
const extend = (n: number, ids: number[], steps: Array<{ action: string; expectedResult: string }>) => working(n, { disposition: 'extend', existingTestCaseIds: ids, steps });

describe('reused steps: display resolution', () => {
  it('resolves the existing case steps from the dossier, with the reuse label naming the ADO case ID', () => {
    const r = resolveExistingSteps(reuse(1, [1004]).case, EXISTING);
    assert.equal(r.length, 1);
    assert.deepEqual(r[0].steps, [{ action: 'Open the sign-in page', expectedResult: 'The page opens.' }, { action: 'Enter valid data', expectedResult: 'The home page shows.' }]);
    assert.equal(r[0].problem, null);
    assert.equal(r[0].title, 'Existing sign-in check');
    assert.equal(reuseLabel(1004), 'Reused — Reuses #1004');
    assert.equal(reuseLabel(r[0].id), 'Reused — Reuses #1004');
  });
  it('resolves every referenced case, in order', () => {
    assert.deepEqual(resolveExistingSteps(reuse(1, [1005, 1004]).case, EXISTING).map((r) => r.id), [1005, 1004]);
  });
  it('leaves the stored case, the design and the dossier unchanged', () => {
    const wc = reuse(1, [1004]);
    const dos = dossier([item(1004, 'Existing sign-in check', [['a', 'b']])]);
    const before = JSON.stringify({ wc, dos });
    const existing = existingCasesOf(dos);
    resolveExistingSteps(wc.case, existing);
    buildAdoExport([wc], { importProfile: PROFILE, existing });
    assert.equal(JSON.stringify({ wc, dos }), before, 'nothing was written into the case or the dossier');
    assert.deepEqual(wc.case.steps, [], 'the reuse case still has no steps of its own');
    assert.equal(wc.contentHash, 'h'.repeat(64));
  });
  it('reports why steps cannot be relied on instead of returning an empty list silently', () => {
    const problem = (id: number) => resolveExistingSteps(reuse(1, [id]).case, EXISTING)[0].problem ?? '';
    assert.match(problem(2000), /not in the run's dossier/);
    assert.match(problem(1006), /were not retrieved/);
    assert.match(problem(1007), /shared steps that were not expanded/);
    assert.match(problem(1008), /has no steps/);
    assert.equal(resolveExistingSteps(reuse(1, [1004]).case, undefined)[0].problem !== null, true, 'no dossier at all');
  });
});

describe('import-profile CSV: new, reuse and extend', () => {
  const full = () => buildAdoExport([
    working(1),
    reuse(2, [1004]),
    extend(3, [1005], [{ action: 'Open the list', expectedResult: 'Rows show.' }, { action: 'Sort the list', expectedResult: 'Rows are sorted.' }]),
  ], { importProfile: PROFILE, existing: EXISTING });

  it('includes new, reuse and extend cases and leaves none out', () => {
    const r = full();
    assert.deepEqual(r.included, ['TC-001', 'TC-002', 'TC-003']);
    assert.deepEqual(r.skipped, []);
    assert.deepEqual(r.existingUpdates, [{ localCaseId: 'TC-002', adoTestCaseId: 1004, kind: 'reuse' }, { localCaseId: 'TC-003', adoTestCaseId: 1005, kind: 'extend' }]);
  });
  it('writes the resolved existing steps for a reuse case, under the existing case ID and title', () => {
    const l = lines(full().csv);
    assert.equal(l[0], IMPORT_COLUMNS.join(','));
    const i = l.findIndex((x) => x.startsWith('1004,'));
    assert.equal(l[i], '1004,Test Case,Existing sign-in check,1,Open the sign-in page,The page opens.,,,,,');
    assert.equal(l[i + 1], ',,,2,Enter valid data,The home page shows.,,,,,');
    assert.ok(!l[i].includes('Example Project'), 'Area Path, State, Priority and Description are not set for an existing case');
  });
  it('writes the extended step list under the existing case ID and title', () => {
    const l = lines(full().csv);
    const i = l.findIndex((x) => x.startsWith('1005,'));
    assert.equal(l[i], '1005,Test Case,Existing list check,1,Open the list,Rows show.,,,,,');
    assert.equal(l[i + 1], ',,,2,Sort the list,Rows are sorted.,,,,,');
  });
  it('keeps the rows of a new case exactly as before', () => {
    const only = buildAdoExport([working(1)], { importProfile: PROFILE });
    const mixed = lines(full().csv);
    const newRows = lines(only.csv).slice(1);
    assert.deepEqual(mixed.slice(1, 1 + newRows.length), newRows);
    assert.ok(newRows[0].startsWith(',Test Case,Synthetic case 1,1,'), 'a new case has a blank ID');
  });
  it('is unchanged for new cases when no existing steps are supplied', () => {
    const cases = [working(1), working(2)];
    assert.equal(buildAdoExport(cases, { importProfile: PROFILE }).csv, buildAdoExport(cases, { importProfile: PROFILE, existing: EXISTING }).csv);
  });
  it('explains and leaves out a reuse or extend case whose existing steps are missing, never exporting it empty', () => {
    const r = buildAdoExport([reuse(1, [2000]), reuse(2, [1006]), reuse(3, [1007]), reuse(4, [1008]), extend(5, [1007], [{ action: 'a', expectedResult: 'b' }]), extend(6, [1004, 1005], [{ action: 'a', expectedResult: 'b' }])],
      { importProfile: PROFILE, existing: EXISTING });
    assert.deepEqual(r.included, []);
    assert.equal(r.skipped.length, 6);
    const why = (id: string) => r.skipped.find((s) => s.localCaseId === id)?.reason ?? '';
    assert.match(why('TC-001'), /not in the run's dossier/);
    assert.match(why('TC-002'), /were not retrieved/);
    assert.match(why('TC-003'), /shared steps that were not expanded/);
    assert.match(why('TC-004'), /has no steps/);
    assert.match(why('TC-005'), /shared steps that were not expanded/);
    assert.match(why('TC-006'), /exactly one existing case/);
    assert.deepEqual(lines(r.csv), [IMPORT_COLUMNS.join(',')], 'no row at all for a left-out case');
    assert.deepEqual(r.existingUpdates, []);
  });
  it('does not export a reuse case when no existing steps were supplied at all', () => {
    const r = buildAdoExport([reuse(1, [1004])], { importProfile: PROFILE });
    assert.deepEqual(r.included, []);
    assert.match(r.skipped[0].reason, /left out of the file/);
  });
  it('never updates the same existing case twice in one file', () => {
    const r = buildAdoExport([reuse(1, [1004]), reuse(2, [1004])], { importProfile: PROFILE, existing: EXISTING });
    assert.deepEqual(r.included, ['TC-001']);
    assert.match(r.skipped[0].reason, /already in the file for TC-001/);
  });
  it('blocks an extend case that carries a local case reference', () => {
    const r = buildAdoExport([extend(1, [1005], [{ action: 'Repeat the steps of TC-002', expectedResult: 'Rows show.' }])], { importProfile: PROFILE, existing: EXISTING });
    assert.deepEqual(r.included, []);
    assert.match(r.skipped[0].reason, /local case references \(TC-002\)/);
  });
  it('the original layout has no ID column, so reuse and extend are reported as left out with that reason', () => {
    const r = buildAdoExport([working(1), reuse(2, [1004]), extend(3, [1005], [{ action: 'a', expectedResult: 'b' }])], { existing: EXISTING });
    assert.deepEqual(r.included, ['TC-001']);
    assert.equal(r.skipped.length, 2);
    assert.ok(r.skipped.every((s) => /no ID column/.test(s.reason)));
  });
});
