// Execute with reuse cases: approvedCases() resolves a reuse case's steps from the dossier, in memory only. Synthetic data; no ADO, Claude or browser.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { loadConfig } from '../config';
import { ExecutionStoryService } from '../execute/executionStory';
import { featureCaseFacts } from '../execute/gherkin';
import { expectedResultId } from '../execute/playwrightPlan';
import { ExecuteError } from '../execute/store';
import { existingCasesOf, withReusedSteps } from '../publish/reusedSteps';
import type { WorkingCase } from '../publish/workspace';
import type { Dossier } from '../schemas/dossier';
import { TestCase } from '../schemas/testDesign';
import { testCase } from './fixtures/design';
import { TEST_TARGET_ENV } from './fixtures/target';

type Json = Record<string, any>;
const HASH = 'h'.repeat(64);
const RUN = '20261212T081624Z-7b1001';

function working(n: number, extra: Json = {}): WorkingCase {
  return {
    localCaseId: `TC-${String(n).padStart(3, '0')}`, origin: 'generated', case: TestCase.parse(testCase(n, extra)), revision: 3, contentHash: HASH, originalContentHash: null,
    state: 'Approved', approval: { by: 'Reviewer Example', at: '2026-01-01T00:00:00.000Z', caseRevision: 3, contentHash: HASH, note: null },
    exclusion: null, publication: null, updatedAt: '2026-01-01T00:00:00.000Z', updatedBy: 'Reviewer Example',
  };
}
const item = (id: number, steps: Array<[string, string]> | null, notes: string[] = []) => ({
  id, type: 'Test Case', title: `Existing ${id}`, notes, steps: steps === null ? null : steps.map(([action, expectedResult], i) => ({ stepId: i + 2, type: 'ActionStep', action, expectedResult })),
});
const EXISTING = existingCasesOf({ items: [
  item(1004, [['Open the page', 'The page opens.'], ['Click a row', ''], ['Look at the panel', 'The panel shows the record.']]),
  item(1005, [['Another action', 'Another result.']]),
  item(1006, null), item(1007, [['Visible step', 'Seen.']], ['Steps contain 1 shared-step reference(s) that were not expanded.']), item(1008, []),
] } as unknown as Dossier);
const reuse = (n: number, ids: number[], steps: Json[] = []) => working(n, { disposition: 'reuse', existingTestCaseIds: ids, steps });

function service(cases: WorkingCase[], existing: (() => typeof EXISTING) | undefined = () => EXISTING) {
  const calls = { existing: 0 };
  const config = { ...loadConfig(TEST_TARGET_ENV, process.cwd()), artifactRoot: mkdtempSync(path.join(os.tmpdir(), 'gk-reuse-')) };
  const svc = new ExecutionStoryService(config,
    { executeInputs: () => ({}) } as never, { read: () => ({ cases }) } as never,
    existing ? { existingCases: () => { calls.existing += 1; return existing(); } } : {});
  return { svc, calls };
}
const refusal = (fn: () => unknown): string => { try { fn(); } catch (e) { assert.ok(e instanceof ExecuteError); return (e as Error).message; } assert.fail('expected a refusal'); };

describe('Execute: a reuse case runs on the steps of its existing Azure DevOps case', () => {
  it('approvedCases returns the existing steps for a reuse case with no steps of its own', () => {
    const stored = reuse(1, [1004]);
    const { svc } = service([stored]);
    const [c] = svc.approvedCases(1, RUN);
    assert.deepEqual(c.case.steps.map((s) => [s.action, s.expectedResult]), [['Open the page', 'The page opens.'], ['Click a row', ''], ['Look at the panel', 'The panel shows the record.']]);
  });

  it('leaves the stored case, its hash, revision, approval and disposition untouched', () => {
    const stored = reuse(1, [1004]);
    const before = JSON.stringify(stored);
    const { svc } = service([stored]);
    const [c] = svc.approvedCases(1, RUN);
    assert.equal(JSON.stringify(stored), before, 'the stored object was not modified');
    assert.deepEqual(stored.case.steps, []);
    assert.equal(c.case.disposition, 'reuse');
    assert.deepEqual([c.revision, c.contentHash, c.approval], [stored.revision, HASH, stored.approval]);
    assert.notEqual(c, stored, 'an in-memory copy');
  });

  it('numbers the expected results from the resolved steps, the same way for every consumer', () => {
    const { svc } = service([reuse(7, [1004])]);
    const first = svc.approvedCases(1, RUN), second = svc.approvedCases(1, RUN);
    const ids = (cs: WorkingCase[]) => cs.flatMap((c) => c.case.steps.flatMap((st, i) => (st.expectedResult.trim() ? [expectedResultId(c.localCaseId, i + 1)] : [])));
    assert.deepEqual(ids(first), ['TC-007.S1', 'TC-007.S3'], 'the step without an expected result has none');
    assert.deepEqual(ids(first), ids(second));
    assert.deepEqual(featureCaseFacts(first)[0].expectedResultIds, ids(first), 'the feature files use the same IDs');
  });

  it('does not touch the dossier for runs without a reuse case, and leaves new, extend and a reuse case with its own steps unchanged', () => {
    const own = reuse(3, [1004], [{ action: 'Own action', expectedResult: 'Own result.' }]);
    const cases = [working(1), working(2, { disposition: 'extend', existingTestCaseIds: [1005] }), own];
    const { svc, calls } = service(cases);
    assert.deepEqual(svc.approvedCases(1, RUN).map((c) => c.case.steps), cases.map((c) => c.case.steps));
    assert.equal(calls.existing, 0, 'the dossier was not read');
  });

  it('reads the dossier once per call and only when a reuse case needs it', () => {
    const { svc, calls } = service([reuse(1, [1004]), reuse(2, [1005])]);
    svc.approvedCases(1, RUN);
    assert.equal(calls.existing, 1);
  });

  it('refuses, naming the case, when the steps cannot be resolved', () => {
    const msg = (c: WorkingCase, existing?: () => typeof EXISTING) => refusal(() => service([c], existing ?? (() => EXISTING)).svc.approvedCases(1, RUN));
    assert.match(msg(reuse(1, [2000])), /TC-001 \(existing case #2000 is not in the run's dossier/);
    assert.match(msg(reuse(2, [1006])), /TC-002 \(the steps of existing case #1006 were not retrieved/);
    assert.match(msg(reuse(3, [1008])), /TC-003 \(existing case #1008 has no steps/);
    assert.match(msg(reuse(4, [1007])), /TC-004 \(existing case #1007 contains shared steps that were not expanded/);
    assert.match(msg(reuse(5, [])), /TC-005 \(it names no existing Azure DevOps case/);
  });

  it('rejects a reuse case that names several existing cases, with the IDs', () => {
    assert.match(refusal(() => service([reuse(1, [1004, 1005])]).svc.approvedCases(1, RUN)), /TC-001 \(it reuses 2 existing cases \(#1004, #1005\); Execute needs exactly one\)/);
  });

  it('treats an unreadable dossier as unresolved, never as empty steps', () => {
    const throwing = (): typeof EXISTING => { throw new Error('no dossier'); };
    assert.match(refusal(() => service([reuse(1, [1004])], throwing).svc.approvedCases(1, RUN)), /not in the run's dossier/);
  });

  it('the count of approved cases (the Execute tab overview) still works when a reuse case cannot be resolved', () => {
    const { svc } = service([working(1), reuse(2, [1004, 1005])]);
    assert.equal((svc.overview as (s: number, r: string) => { approvedCases: number })(1, RUN).approvedCases, 2);
  });

  it('preflight refuses an unresolved reuse case before any job starts', () => {
    assert.match(refusal(() => service([reuse(1, [1006])]).svc.preflight(1, RUN)), /A reuse case cannot be executed: TC-001/);
    assert.deepEqual(service([reuse(1, [1004])]).svc.preflight(1, RUN), { approved: 1 });
  });
});

describe('withReusedSteps', () => {
  it('returns the unresolved cases with their reasons and leaves them as stored', () => {
    const cases = [reuse(1, [1004]), reuse(2, [1004, 1005]), reuse(3, [1007])];
    const r = withReusedSteps(cases, EXISTING);
    assert.deepEqual(r.unresolved.map((u) => u.localCaseId), ['TC-002', 'TC-003']);
    assert.equal(r.cases[0].case.steps.length, 3);
    assert.deepEqual(r.cases[1].case.steps, []);
  });
});

describe('every Execute consumer reads the cases through approvedCases()', () => {
  const dir = path.resolve(__dirname, '..', 'execute');
  const read = (f: string): string => readFileSync(path.join(dir, f), 'utf8');
  for (const f of ['playwrightPlan.ts', 'playwrightGenerate.ts', 'playwrightHeal.ts', 'playwrightRun.ts']) {
    it(`${f} gets its cases from approvedCases and never reads the workspace directly`, () => {
      const text = read(f);
      assert.match(text, /stories\.approvedCases\(/);
      assert.doesNotMatch(text, /workspaces\.read\(/);
    });
  }
});
