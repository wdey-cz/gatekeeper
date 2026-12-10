import { mapWithConcurrency, type AdoClient } from '../../../utils/ado/adoClient';
import { INVERSE_REL, workItemIdFromUrl } from './adoFormat';

/** Fields whose values are learned from existing cases; a value is proposed only if it was observed. */
export const CONVENTION_FIELDS = [
  'System.AreaPath', 'System.IterationPath', 'System.State', 'Custom.Product', 'Custom.FunctionalArea', 'Custom.TestCaseCategory',
  'Custom.ExternalAutomation', 'Custom.ReleaseTarget', 'Microsoft.VSTS.TCM.AutomationStatus', 'Microsoft.VSTS.Common.Priority',
] as const;

const REQUIREMENT_TYPES = new Set(['User Story', 'Bug', 'Product Backlog Item', 'Requirement', 'Feature']);

export interface FieldConventions {
  sampledCaseIds: number[];
  sampleSources: string[];
  /** Observed values per field with counts, most frequent first. */
  values: Record<string, Array<{ value: string; count: number }>>;
  relationship: {
    /** Relation from the test case to its requirement, e.g. System.LinkTypes.Hierarchy-Reverse. */
    rel: string | null;
    counts: Record<string, number>;
    evidence: Array<{ testCaseId: number; rel: string; targetId: number; targetType: string; via: 'case' | 'story' }>;
  };
  warnings: string[];
}

export const observed = (c: FieldConventions, field: string, value: string): boolean =>
  (c.values[field] ?? []).some((v) => v.value.toLowerCase() === value.toLowerCase());
export const mostCommon = (c: FieldConventions, field: string): string | null => c.values[field]?.[0]?.value ?? null;
export const observedSpelling = (c: FieldConventions, field: string, value: string): string | null =>
  (c.values[field] ?? []).find((v) => v.value.toLowerCase() === value.toLowerCase())?.value ?? null;

/**
 * Learns field and relationship conventions from existing Test Cases in the destination (and its parent
 * when the destination is new or empty) and from the story's own test case links. Read only.
 */
export async function learnConventions(client: AdoClient, input: { planId: number; suiteIds: number[]; storyId: number; sample: number; fields?: readonly string[] }): Promise<FieldConventions> {
  // Milestone R.4: the project's field names replace the SM1 Custom.* fields (default: CONVENTION_FIELDS, SM1).
  const conventionFields = input.fields ?? CONVENTION_FIELDS;
  const warnings: string[] = [];
  const ids: number[] = [];
  const sources: string[] = [];
  for (const suiteId of input.suiteIds) {
    if (ids.length >= input.sample) break;
    const cases = await client.listSuiteTestCases(input.planId, suiteId);
    const fresh = cases.map((c) => c.workItem.id).filter((id) => !ids.includes(id));
    if (fresh.length) sources.push(`suite ${suiteId} (${fresh.length} case(s))`);
    ids.push(...fresh.slice(0, input.sample - ids.length));
  }
  const items = ids.length ? await client.getWorkItemsBatch(ids, ['System.WorkItemType', ...conventionFields]) : [];
  const testCases = items.filter((w) => w.fields['System.WorkItemType'] === 'Test Case');
  const values: FieldConventions['values'] = {};
  for (const field of conventionFields) {
    const counts = new Map<string, number>();
    for (const w of testCases) {
      const v = w.fields[field];
      if (v === undefined || v === null || v === '') continue;
      counts.set(String(v), (counts.get(String(v)) ?? 0) + 1);
    }
    values[field] = [...counts].map(([value, count]) => ({ value, count })).sort((a, b) => b.count - a.count || a.value.localeCompare(b.value));
  }
  if (testCases.length === 0) warnings.push('No existing test cases were found in the destination or its parent; no field value can be confirmed from conventions.');

  // Relationship convention: relations from sampled cases to requirement-type items, plus the story's links to test cases.
  const evidence: FieldConventions['relationship']['evidence'] = [];
  const relSample = testCases.slice(0, 10).map((w) => w.id);
  const withRelations = await mapWithConcurrency(relSample, 3, (id) => client.getWorkItemWithRelations(id));
  const story = await client.getWorkItemWithRelations(input.storyId);
  const targetIds = new Set<number>();
  for (const w of withRelations) for (const r of w.relations ?? []) { const t = workItemIdFromUrl(r.url); if (t) targetIds.add(t); }
  for (const r of story.relations ?? []) { const t = workItemIdFromUrl(r.url); if (t) targetIds.add(t); }
  const types = new Map((targetIds.size ? await client.getWorkItemsBatch([...targetIds], ['System.WorkItemType']) : []).map((w) => [w.id, String(w.fields['System.WorkItemType'] ?? '')]));
  for (const w of withRelations) {
    for (const r of w.relations ?? []) {
      const t = workItemIdFromUrl(r.url);
      if (t && REQUIREMENT_TYPES.has(types.get(t) ?? '')) evidence.push({ testCaseId: w.id, rel: r.rel, targetId: t, targetType: types.get(t)!, via: 'case' });
    }
  }
  for (const r of story.relations ?? []) {
    const t = workItemIdFromUrl(r.url);
    if (t && types.get(t) === 'Test Case' && INVERSE_REL[r.rel]) evidence.push({ testCaseId: t, rel: INVERSE_REL[r.rel], targetId: input.storyId, targetType: String(story.fields['System.WorkItemType'] ?? ''), via: 'story' });
  }
  const counts: Record<string, number> = {};
  const seen = new Set<string>();
  for (const e of evidence) {
    const key = `${e.testCaseId}:${e.rel}:${e.targetId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    counts[e.rel] = (counts[e.rel] ?? 0) + 1;
  }
  const ranked = Object.entries(counts).sort((a, b) => b[1] - a[1]);
  const rel = ranked.length && (ranked.length === 1 || ranked[0][1] > ranked[1][1]) ? ranked[0][0] : null;
  if (!ranked.length) warnings.push('No existing test case to requirement relationship was observed; the link convention is unknown.');
  else if (!rel) warnings.push(`Relationship evidence is tied (${ranked.map(([r, n]) => `${r}: ${n}`).join(', ')}); the link convention is ambiguous.`);
  return { sampledCaseIds: testCases.map((w) => w.id), sampleSources: sources, values, relationship: { rel, counts, evidence }, warnings };
}
