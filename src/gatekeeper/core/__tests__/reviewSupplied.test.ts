// Review test data for guided execution: mapping, applicability, precedence, validation and reporting. Synthetic values only.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { planReviewData, resolveSupplied, suppliedToken, type ReviewItemMeta, type ReviewValues } from '../execution/supplied';
import type { PlanCaseEntry } from '../execution/schema';
import { TEST_ENVIRONMENTS } from './fixtures/environments';

const COMPOSITE = 'MRN: SEED-881841619 Visit ID: 975179093';
const NAME = 'Review with AIEE-highlighted evidence';
const entry = (id: string, data: Array<{ name: string; source?: string }>): PlanCaseEntry => ({
  localCaseId: id, application: 'orion', requiredData: data.map((d) => ({ name: d.name, purpose: 'x', source: d.source ?? 'existing-environment-data', identifiability: 'possible', value: null, confirmation: null })), actions: [],
} as unknown as PlanCaseEntry);
const meta = (o: Partial<ReviewItemMeta> = {}): ReviewItemMeta => ({ dataId: 'TD-002', name: NAME, kind: 'identifier', ...o });
const values = (o: Partial<ReviewValues['items'][number]> | null = {}, extra: Partial<ReviewValues> = {}): ((ids: string[]) => ReviewValues) => () => ({ items: o ? [{ dataId: 'TD-002', value: COMPOSITE, appliesTo: ['TC-001', 'TC-003'], ...o }] : [], missing: [], unreadable: [], ...extra });
const ENV = TEST_ENVIRONMENTS.devtest;

describe('Review test data for guided execution', () => {
  it('maps a planned item to the Review item with the same name and supplies its value for the cases it was saved for', () => {
    const plan = planReviewData([entry('TC-001', [{ name: NAME }]), entry('TC-003', [{ name: NAME }])], [meta()], values());
    assert.deepEqual(plan.rows.map((r) => [r.localCaseId, r.state, r.dataId]), [['TC-001', 'supplied', 'TD-002'], ['TC-003', 'supplied', 'TD-002']]);
    assert.equal(plan.inputs.length, 1);
    assert.deepEqual(plan.inputs[0].cases, ['TC-001', 'TC-003']);
    assert.equal(plan.blocked.size, 0);
    assert.ok(!JSON.stringify(plan.rows).includes('975179093'), 'rows never hold a value');
  });

  it('matches names ignoring case and punctuation, and never matches a different name', () => {
    const plan = planReviewData([entry('TC-001', [{ name: 'review with aiee highlighted evidence' }]), entry('TC-003', [{ name: 'Review with multi-sentence AIEE highlight' }])], [meta()], values());
    assert.equal(plan.rows.find((r) => r.localCaseId === 'TC-001')!.state, 'supplied');
    const other = plan.rows.find((r) => r.localCaseId === 'TC-003')!;
    assert.equal(other.state, 'environment-search', 'an unmatched item is reported, not hidden');
    assert.match(other.reason, /not a value supplied by Review/);
  });

  it('reports an unmatched item that needs a value as not supplied, and never as supplied', () => {
    const plan = planReviewData([entry('TC-003', [{ name: 'Multi-sentence review', source: 'to-be-provided' }])], [meta()], values());
    assert.deepEqual(plan.rows.map((r) => r.state), ['not-supplied']);
    assert.equal(plan.inputs.length, 0);
  });

  it('respects the cases a value was saved for, blocking the others with a reason', () => {
    const plan = planReviewData([entry('TC-001', [{ name: NAME }]), entry('TC-002', [{ name: NAME }])], [meta()], values({ appliesTo: ['TC-001'] }));
    assert.equal(plan.rows.find((r) => r.localCaseId === 'TC-001')!.state, 'supplied');
    assert.match(plan.blocked.get('TC-002') ?? '', /not saved for TC-002/);
    assert.deepEqual(plan.inputs[0].cases, ['TC-001']);
  });

  it('blocks a case whose Review item is a secret, is unreadable or has an ambiguous name, without fetching a secret', () => {
    let asked: string[] = [];
    const spy = (ids: string[]): ReviewValues => { asked = ids; return { items: [], missing: [], unreadable: [] }; };
    const secret = planReviewData([entry('TC-001', [{ name: NAME }])], [meta({ kind: 'secret' })], spy);
    assert.match(secret.blocked.get('TC-001') ?? '', /secret.*never given/);
    assert.deepEqual(asked, [], 'a secret value is never even fetched');
    const unreadable = planReviewData([entry('TC-001', [{ name: NAME }])], [meta()], values(null, { unreadable: ['TD-002'] }));
    assert.match(unreadable.blocked.get('TC-001') ?? '', /cannot be read/);
    const ambiguous = planReviewData([entry('TC-001', [{ name: NAME }])], [meta(), meta({ dataId: 'TD-009' })], values());
    assert.match(ambiguous.blocked.get('TC-001') ?? '', /More than one Review test data item.*TD-002, TD-009/);
  });

  it('reports a Review item with no saved value as not supplied', () => {
    const plan = planReviewData([entry('TC-001', [{ name: NAME }])], [meta()], values(null));
    assert.deepEqual(plan.rows.map((r) => [r.state, r.dataId]), [['not-supplied', 'TD-002']]);
    assert.equal(plan.blocked.size, 0);
  });

  it('lets an explicit value of the run take precedence and does not fetch the Review value', () => {
    let asked: string[] = ['untouched'];
    const plan = planReviewData([entry('TC-001', [{ name: NAME }])], [meta()], (ids) => { asked = ids; return { items: [], missing: [], unreadable: [] }; }, new Set([NAME]));
    assert.equal(plan.rows[0].state, 'overridden');
    assert.equal(plan.inputs.length, 0);
    assert.deepEqual(asked, ['untouched']);
  });

  it('never maps credential or employee data items', () => {
    const plan = planReviewData([entry('TC-001', [{ name: 'Reviewer password' }])], [meta({ name: 'Reviewer password' })], values());
    assert.equal(plan.rows.length, 0);
    assert.equal(plan.inputs.length, 0);
  });
});

describe('validation of Review values', () => {
  const runnable = [entry('TC-001', [{ name: NAME }])];
  const resolve = (value: string, appliesTo = ['TC-001']) => resolveSupplied([{ name: NAME, value, review: { dataId: 'TD-002', appliesTo } }], runnable, ENV, TEST_ENVIRONMENTS, ['qa.account@example.org'], true);

  it('accepts the composite MRN and Visit ID value, keeps it intact and masks it', () => {
    const [v] = resolve(COMPOSITE);
    assert.equal(v.value, COMPOSITE);
    assert.equal(v.kind, 'identifier');
    assert.equal(v.reviewDataId, 'TD-002');
    assert.deepEqual(v.localCaseIds, ['TC-001']);
    assert.ok(!v.masked.includes('881841619') && !v.masked.includes('975179093'), v.masked);
    assert.equal(suppliedToken(v.name), `<supplied:${NAME}>`);
  });

  it('still refuses quotes, brackets, control characters, e-mail addresses, tokens and the sign-in account', () => {
    for (const bad of ['MRN: "SEED-1"', 'MRN: <b>1</b>', 'MRN: 1\u0007', 'visit qa.account@example.org', 'visit someone@example.org', 'Bearer abcdefghijklmnopqrstuvwxyz0123456789', 'MRN: `1`']) {
      assert.throws(() => resolve(bad), (e: Error) => !e.message.includes(bad) && /may contain only|looks like a credential/.test(e.message), bad);
    }
  });

  it('keeps the strict rules for values that are not from Review', () => {
    const needsValue = [entry('TC-001', [{ name: NAME, source: 'to-be-provided' }])];
    assert.throws(() => resolveSupplied([{ name: NAME, value: COMPOSITE }], needsValue, ENV, TEST_ENVIRONMENTS, [], true), /spaces/);
    assert.throws(() => resolveSupplied([{ name: NAME, value: COMPOSITE }], runnable, ENV, TEST_ENVIRONMENTS, [], true), /not confirmed-synthetic/, 'an environment-search item takes only a Review value');
  });

  it('restricts a value to the cases Review saved it for', () => {
    const two = [entry('TC-001', [{ name: NAME }]), entry('TC-002', [{ name: NAME }])];
    const [v] = resolveSupplied([{ name: NAME, value: COMPOSITE, review: { dataId: 'TD-002', appliesTo: ['TC-002'] } }], two, ENV, TEST_ENVIRONMENTS, [], true);
    assert.deepEqual(v.localCaseIds, ['TC-002']);
  });
});
