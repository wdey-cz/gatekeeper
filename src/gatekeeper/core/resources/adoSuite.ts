import { AdoApiError, type AdoClient, type WorkItemModel } from '../../../utils/ado/adoClient';
import { isStaticSuite, resolveSuite, TestManagementError, type SuiteNode, type TestManagementService } from '../../../utils/ado/testManagement';
import type { AdoTarget, PlannedTarget } from '../../../utils/ado/testManagementConfig';
import { normalizeHtml } from '../ado/html';
import { parseTestSteps } from '../ado/steps';
import { hashOf } from '../publish/store';
import { textProblems } from './checks';
import { AdoSuiteContent, SUITE_LIMITS, type AdoSuiteCase, type AdoSuiteSource, type SnapshotEntry } from './schema';

/**
 * Milestone R.8B-B2: existing Azure DevOps test suites as supplementary resources.
 *
 * Read-only and explicitly user-initiated. The configured organization, project and test plan are
 * authoritative: a suite is accepted only when it is a static suite of the configured plan (verified by the
 * existing TestManagementService), and only its direct members can be selected. Retrieval has two steps:
 * discovery lists safe metadata of the members; retrieval fetches the explicitly selected cases (membership
 * re-verified by the backend) and normalizes them deterministically with the existing HTML and steps
 * normalizers. Nothing referenced in a case (images, attachments, links, shared steps, parameters) is
 * fetched or resolved. The result is a preview; a resource revision stores exactly what was previewed.
 *
 * Retrieved test cases are supplementary context only: never existing coverage, never reuse, never an
 * approved execution action, never authorization.
 */

export type SuiteErrorCode =
  | 'unavailable' | 'invalid-reference' | 'selection' | 'outside-plan' | 'unsupported-suite' | 'not-found' | 'membership'
  | 'incomplete' | 'data' | 'limit' | 'changed' | 'denied' | 'rate-limited' | 'timeout' | 'provider';

export interface SuiteProblem { testCaseId: number | null; kind: 'incomplete' | 'data' | 'limit' | 'invalid'; message: string }

export class SuiteSourceError extends Error {
  constructor(readonly code: SuiteErrorCode, message: string, readonly problems: SuiteProblem[] = []) { super(message); this.name = 'SuiteSourceError'; }
}

/** HTTP status for each error (used by the Workspace routes). */
export const SUITE_ERROR_STATUS: Record<SuiteErrorCode, number> = {
  unavailable: 503, 'invalid-reference': 400, selection: 400, 'outside-plan': 422, 'unsupported-suite': 422, 'not-found': 404, membership: 409,
  incomplete: 422, data: 422, limit: 422, changed: 409, denied: 502, 'rate-limited': 503, timeout: 504, provider: 502,
};

/** Fields read for a selected case. Attachments, relations, history and links are never requested. */
export const CASE_FIELDS = [
  'System.WorkItemType', 'System.TeamProject', 'System.Title', 'System.State', 'System.Description',
  'Microsoft.VSTS.TCM.Steps', 'Microsoft.VSTS.TCM.Parameters', 'Microsoft.VSTS.TCM.LocalDataSource',
] as const;
const META_FIELDS = ['System.WorkItemType', 'System.TeamProject', 'System.Title', 'System.State'] as const;

const ATTRIBUTION = 'Retrieved from an existing Azure DevOps test suite as supplementary context. Not independently verified as coverage of this story.';

// ---------------------------------------------------------------- references

/**
 * Parses a suite reference. Only numeric suite IDs are supported: no Test Plans URL format is recorded in
 * the repository's observed provider conventions, so a URL is refused (and never fetched or forwarded).
 */
export function parseSuiteReference(raw: unknown): number {
  const s = typeof raw === 'number' ? String(raw) : typeof raw === 'string' ? raw.trim() : '';
  if (/^\d{1,9}$/.test(s) && Number(s) > 0) return Number(s);
  if (/^[a-z][a-z0-9+.-]*:/i.test(s) || s.includes('/') || s.includes('@')) {
    throw new SuiteSourceError('invalid-reference', 'Suite URLs are not supported; enter the numeric suite ID (shown in Azure DevOps Test Plans). Nothing was fetched.');
  }
  throw new SuiteSourceError('invalid-reference', 'Enter a numeric suite ID of a static suite in the configured test plan.');
}

/** Selected case IDs: 1 to maxCasesPerResource unique positive integers, returned in ascending order. */
export function parseCaseSelection(raw: readonly number[]): number[] {
  if (!raw.length) throw new SuiteSourceError('selection', 'Select at least one test case of the suite.');
  if (raw.some((n) => !Number.isInteger(n) || n <= 0 || n > 999_999_999)) throw new SuiteSourceError('selection', 'Test case IDs must be positive integers.');
  const ids = [...new Set(raw)].sort((a, b) => a - b);
  if (ids.length !== raw.length) throw new SuiteSourceError('selection', 'Each test case can be selected once.');
  if (ids.length > SUITE_LIMITS.maxCasesPerResource) throw new SuiteSourceError('limit', `Select at most ${SUITE_LIMITS.maxCasesPerResource} test cases for one resource (${ids.length} selected). Nothing was retrieved.`);
  return ids;
}

// ---------------------------------------------------------------- rendering (format 1; frozen)

const one = (s: string): string => s.replace(/\s+/g, ' ').trim();

export function renderSuiteCase(c: AdoSuiteCase): string {
  const lines = [`## Test case ${c.testCaseId} (revision ${c.revision}): ${c.title}`, `State: ${c.state ?? 'not recorded'}`, 'Description:', c.description.trim() || '(none)', 'Steps:'];
  if (!c.steps.length) lines.push('(no steps recorded)');
  c.steps.forEach((s, i) => {
    const label = s.kind === 'validate' ? 'Validate' : s.kind === 'action' ? 'Action' : 'Step';
    lines.push(`${i + 1}. ${label}: ${s.action.trim() || '(empty)'}`, `   Expected result: ${s.expectedResult.trim() || '(none)'}`);
  });
  if (c.notes.length) lines.push(`Notes: ${c.notes.join(' ')}`);
  return lines.join('\n');
}

/** The exact text sessions receive for a suite resource (deterministic for hashing and reconstruction). */
export function renderSuiteText(content: AdoSuiteContent): string {
  const s = content.source;
  return [
    ATTRIBUTION,
    `Source: ${s.suiteType} suite ${s.suiteId} "${s.suitePath}" in test plan ${s.planId} "${s.planName}", retrieved ${content.retrievedAt}. ${content.cases.length} selected test case(s); other members of the suite were not included.`,
    ...content.cases.map(renderSuiteCase),
  ].join('\n\n');
}

/** Identity of the retrieved evidence, without the retrieval time (equal content compares equal). */
export const suiteContentKey = (c: Pick<AdoSuiteContent, 'source' | 'cases'>): string => hashOf({ source: c.source, cases: c.cases });

/** Content checks over the free text written by people (titles, descriptions, steps, suite names). Labels only. */
export function suiteContentProblems(content: Pick<AdoSuiteContent, 'source' | 'cases'>, storyId: number, allowTicketValues: boolean): SuiteProblem[] {
  const out: SuiteProblem[] = [];
  const path = textProblems(content.source.suitePath, storyId, allowTicketValues);
  if (path.length) out.push({ testCaseId: null, kind: 'data', message: `The suite path contains ${path.join(', ')}.` });
  for (const c of content.cases) {
    const p = textProblems([c.title, c.state ?? '', c.description, ...c.steps.flatMap((s) => [s.action, s.expectedResult])].join('\n'), storyId, allowTicketValues);
    if (p.length) out.push({ testCaseId: c.testCaseId, kind: 'data', message: `Test case ${c.testCaseId} contains ${p.join(', ')}.` });
  }
  return out;
}

/**
 * The recorded source must be in the configured organization and project; otherwise the resource is not used.
 * The test plan is not configured, so the plan the suite was retrieved from is provenance, not a condition.
 */
export function suiteIdentityProblem(source: AdoSuiteSource, target: AdoTarget): string | null {
  const same = source.organization.toLowerCase() === target.organization.toLowerCase() && source.project.toLowerCase() === target.project.toLowerCase();
  return same ? null : `It was retrieved from ${source.organization}/${source.project}, which is not the configured Azure DevOps project; it is not used.`;
}

export function suiteSnapshotSource(content: AdoSuiteContent): SnapshotEntry['source'] {
  const s = content.source;
  return { kind: 'ado-suite', organization: s.organization, project: s.project, planId: s.planId, suiteId: s.suiteId, suitePath: s.suitePath, retrievedAt: content.retrievedAt, cases: content.cases.map((c) => ({ testCaseId: c.testCaseId, revision: c.revision })) };
}

// ---------------------------------------------------------------- provider (read-only)

export interface SuiteProviderDeps {
  tm: TestManagementService;
  client: AdoClient;
  /** The Workspace's ADO settings (the configured destination). */
  configured: { organization: string; project: string; planId: number; expectedPlanName: string };
  /** The framework's configured target (GatekeeperConfig.target); it must name the same destination. */
  target: AdoTarget;
  now?: () => Date;
}

export interface SuiteDiscovery {
  source: AdoSuiteSource;
  members: number;
  described: number;
  /** Set when the suite has more members than one discovery describes (never silently cut). */
  incomplete: string | null;
  cases: Array<{ testCaseId: number; revision: number | null; title: string | null; titleWithheld: string | null; state: string | null; eligible: boolean; reason: string | null }>;
}

export interface PreviewCase { testCaseId: number; revision: number | null; title: string | null; state: string | null; steps: number; notes: string[]; complete: boolean; text: string | null; chars: number }
export interface SuiteRetrieval {
  storable: boolean;
  problems: SuiteProblem[];
  source: AdoSuiteSource;
  retrievedAt: string;
  /** suiteContentKey of the retrieved content: the save step must match it (what was reviewed is what is stored). */
  retrievalSha256: string | null;
  cases: PreviewCase[];
  text: string | null;
  chars: number;
  content: AdoSuiteContent | null;
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** Maps provider and plan errors to sanitized messages (no server text, no URLs, no credentials). */
async function guarded<T>(fn: () => Promise<T>): Promise<T> {
  try { return await fn(); } catch (error) {
    if (error instanceof SuiteSourceError) throw error;
    if (error instanceof TestManagementError) {
      if (error.code === 'plan-mismatch') throw new SuiteSourceError('outside-plan', `${error.message} Suite resources are read only from the configured test plan.`);
      if (error.code === 'not-found') throw new SuiteSourceError('not-found', error.message);
      throw new SuiteSourceError('provider', 'The configured test plan could not be verified.');
    }
    if (error instanceof AdoApiError) {
      const k = error.kind;
      if (k === 'auth') throw new SuiteSourceError('denied', 'Azure DevOps refused the request (authentication or permission). Nothing was retrieved.');
      if (k === 'rate-limited') throw new SuiteSourceError('rate-limited', 'Azure DevOps is rate limiting requests. Nothing was retrieved; try again later.');
      if (k === 'timeout') throw new SuiteSourceError('timeout', 'Azure DevOps did not respond in time. Nothing was retrieved.');
      if (k === 'not-found') throw new SuiteSourceError('not-found', 'Azure DevOps reported that the suite or a case was not found.');
      if (k === 'invalid-response' || k === 'pagination') throw new SuiteSourceError('provider', 'Azure DevOps returned an unexpected or incomplete response. Nothing was retrieved.');
      throw new SuiteSourceError('provider', 'The Azure DevOps request failed. Nothing was retrieved.');
    }
    throw error;
  }
}

export class SuiteProvider {
  private readonly now: () => Date;
  constructor(private readonly deps: SuiteProviderDeps) { this.now = deps.now ?? (() => new Date()); }

  /** The destination: the framework target's organization and project, which the plan-bound configuration must name identically. */
  private destination(): PlannedTarget {
    const c = this.deps.configured;
    const t = this.deps.target;
    if (c.organization.toLowerCase() !== t.organization.toLowerCase() || c.project.toLowerCase() !== t.project.toLowerCase()) {
      throw new SuiteSourceError('outside-plan', 'The configured Azure DevOps destination is ambiguous (the Workspace and framework settings differ). Nothing was retrieved.');
    }
    return { organization: t.organization, project: t.project, planId: c.planId, planName: c.expectedPlanName };
  }

  private async suite(suiteId: number): Promise<{ node: SuiteNode; source: AdoSuiteSource }> {
    const t = this.destination();
    const h = await guarded(() => this.deps.tm.getHierarchy());
    let node: SuiteNode;
    try { node = resolveSuite(h, suiteId); } catch {
      throw new SuiteSourceError('outside-plan', `Suite ${suiteId} is not a suite of the configured test plan ${h.plan.id} ("${h.plan.name}"). Only suites of the configured plan can be used.`);
    }
    if (!isStaticSuite(node.suiteType)) {
      throw new SuiteSourceError('unsupported-suite', `Suite ${suiteId} is a ${node.suiteType ?? 'suite of unknown type'}; only static suites are supported (query-based and requirement-based suites are not).`);
    }
    return {
      node,
      source: { provider: 'azure-devops', organization: t.organization, project: t.project, planId: h.plan.id, planName: h.plan.name, suiteId: node.id, suiteName: one(node.name), suitePath: one(node.path), suiteType: 'static' },
    };
  }

  /** Direct members of the suite (child suites are never included). */
  private async members(planId: number, suiteId: number): Promise<number[]> {
    const list = await guarded(() => this.deps.client.listSuiteTestCases(planId, suiteId));
    const ids: number[] = [];
    for (const m of list) {
      if ((m.testSuite?.id !== undefined && m.testSuite.id !== suiteId) || (m.testPlan?.id !== undefined && m.testPlan.id !== planId)) continue;
      if (!ids.includes(m.workItem.id)) ids.push(m.workItem.id);
    }
    return ids;
  }

  private eligibility(w: WorkItemModel | undefined): string | null {
    if (!w) return 'Not returned by Azure DevOps (missing, deleted or not accessible).';
    if (w.fields['System.WorkItemType'] !== 'Test Case') return 'Not a Test Case work item.';
    if (str(w.fields['System.TeamProject']).toLowerCase() !== this.destination().project.toLowerCase()) return 'Belongs to a different Azure DevOps project.';
    return null;
  }

  /** Step 1: the suite's identity and safe metadata of its direct members. */
  async discover(suiteId: number, opts: { storyId: number; allowTicketValues: boolean }): Promise<SuiteDiscovery> {
    const { source } = await this.suite(suiteId);
    const members = await this.members(source.planId, source.suiteId);
    const described = members.slice(0, SUITE_LIMITS.maxDescribedCases);
    const items = described.length ? await guarded(() => this.deps.client.getWorkItemsBatch(described, META_FIELDS)) : [];
    const byId = new Map(items.map((w) => [w.id, w]));
    return {
      source, members: members.length, described: described.length,
      incomplete: members.length > described.length ? `The suite has ${members.length} direct members; only the first ${described.length} (in suite order) are described. Use a smaller suite to select others.` : null,
      cases: described.map((id) => {
        const w = byId.get(id);
        const reason = this.eligibility(w);
        const title = w ? one(str(w.fields['System.Title'])) : null;
        const p = title ? textProblems(title, opts.storyId, opts.allowTicketValues) : [];
        return { testCaseId: id, revision: w?.rev ?? null, title: p.length ? null : title, titleWithheld: p.length ? `Title withheld: it contains ${p.join(', ')}.` : null, state: w ? str(w.fields['System.State']) || null : null, eligible: reason === null, reason };
      }),
    };
  }

  /** Step 2: retrieves and normalizes the explicitly selected cases. Nothing is stored here. */
  async retrieve(suiteId: number, selection: readonly number[], opts: { storyId: number; allowTicketValues: boolean }): Promise<SuiteRetrieval> {
    const ids = parseCaseSelection(selection);
    const { source } = await this.suite(suiteId);
    const members = new Set(await this.members(source.planId, source.suiteId));
    const outside = ids.filter((id) => !members.has(id));
    if (outside.length) {
      throw new SuiteSourceError('membership', `Test case(s) ${outside.join(', ')} are not direct members of suite ${source.suiteId} as Azure DevOps lists it now. Nothing was retrieved, and no case is taken from another suite; look up the suite again.`);
    }
    const items = await guarded(() => this.deps.client.getWorkItemsBatch(ids, CASE_FIELDS));
    const byId = new Map(items.map((w) => [w.id, w]));
    const retrievedAt = this.now().toISOString();
    const problems: SuiteProblem[] = [];
    const cases: AdoSuiteCase[] = [];
    const incomplete = new Set<number>();
    let raw = 0;
    for (const id of ids) {
      const w = byId.get(id);
      const reason = this.eligibility(w);
      if (reason || !w) { problems.push({ testCaseId: id, kind: 'incomplete', message: `Test case ${id}: ${reason}` }); incomplete.add(id); continue; }
      const description = str(w.fields['System.Description']);
      const stepsXml = str(w.fields['Microsoft.VSTS.TCM.Steps']);
      const params = str(w.fields['Microsoft.VSTS.TCM.Parameters']);
      const dataSource = str(w.fields['Microsoft.VSTS.TCM.LocalDataSource']);
      raw += description.length + stepsXml.length + params.length + dataSource.length + str(w.fields['System.Title']).length;
      const notes: string[] = [];
      const desc = normalizeHtml(description);
      const parsed = parseTestSteps(stepsXml);
      for (const warning of parsed.warnings) {
        problems.push({ testCaseId: id, kind: 'incomplete', message: `Test case ${id}: ${/shared-step/.test(warning) ? 'uses shared steps, which are not expanded' : 'its steps could not be read'}. Deselect it or fix the case in Azure DevOps.` });
        incomplete.add(id);
      }
      if (/<param\b/i.test(params) || dataSource.trim() !== '') {
        problems.push({ testCaseId: id, kind: 'incomplete', message: `Test case ${id}: uses test parameters, which are not resolved. Deselect it or remove the parameters in Azure DevOps.` });
        incomplete.add(id);
      }
      const steps = parsed.steps.map((s) => ({ stepId: s.stepId, kind: s.type === 'ActionStep' ? 'action' as const : s.type === 'ValidateStep' ? 'validate' as const : 'unknown' as const, action: s.action, expectedResult: s.expectedResult }));
      if (steps.some((s) => s.kind === 'unknown')) notes.push('Some steps have an unrecognized step type.');
      if (!steps.length && !incomplete.has(id)) notes.push('No steps are recorded for this case.');
      if (!steps.length && !desc.text.trim()) notes.push('The case has no description and no steps.');
      const images = desc.attachments.length + (stepsXml.match(/&lt;img\b|<img\b/gi) ?? []).length;
      if (images) notes.push(`${images} embedded image or attachment reference(s) were not retrieved.`);
      if (desc.mentionedWorkItemIds.length) notes.push(`Mentions ${desc.mentionedWorkItemIds.length} work item(s); they were not retrieved.`);
      cases.push({ testCaseId: id, revision: w.rev ?? 1, title: one(str(w.fields['System.Title'])), state: str(w.fields['System.State']) || null, description: desc.text, steps, notes });
    }
    if (raw > SUITE_LIMITS.maxRawChars) throw new SuiteSourceError('limit', `The selected cases hold ${raw} characters of provider text; at most ${SUITE_LIMITS.maxRawChars} are processed per retrieval. Select fewer cases. Nothing was stored.`);
    const data = suiteContentProblems({ source, cases }, opts.storyId, opts.allowTicketValues);
    problems.push(...data);
    const withheld = new Set(data.map((p) => p.testCaseId));
    const preview: PreviewCase[] = ids.map((id) => {
      const c = cases.find((x) => x.testCaseId === id);
      if (!c) return { testCaseId: id, revision: byId.get(id)?.rev ?? null, title: null, state: null, steps: 0, notes: [], complete: false, text: null, chars: 0 };
      const text = renderSuiteCase(c);
      if (text.length > SUITE_LIMITS.maxCaseChars) problems.push({ testCaseId: id, kind: 'limit', message: `Test case ${id} has ${text.length} characters after normalization; at most ${SUITE_LIMITS.maxCaseChars} are allowed per case. Deselect it; nothing is truncated.` });
      const hide = withheld.has(id) || withheld.has(null);
      return { testCaseId: id, revision: c.revision, title: hide ? null : c.title, state: c.state, steps: c.steps.length, notes: c.notes, complete: !incomplete.has(id), text: hide ? null : text, chars: text.length };
    });
    let content: AdoSuiteContent | null = null;
    let text: string | null = null;
    if (!problems.length) {
      content = AdoSuiteContent.parse({ type: 'ado-suite', format: 1, source, retrievedAt, cases, complete: true });
      text = renderSuiteText(content);
      if (text.length > SUITE_LIMITS.maxResourceChars) {
        problems.push({ testCaseId: null, kind: 'limit', message: `The selected cases render to ${text.length} characters; at most ${SUITE_LIMITS.maxResourceChars} are allowed for one suite resource. Select fewer cases; nothing is truncated.` });
        content = null; text = null;
      }
    }
    return {
      storable: problems.length === 0, problems, source, retrievedAt,
      retrievalSha256: problems.length === 0 ? suiteContentKey({ source, cases }) : null,
      cases: preview, text, chars: text?.length ?? preview.reduce((n, c) => n + c.chars, 0), content,
    };
  }

  /**
   * Retrieval for saving a draft: the result must be storable and identical to the preview the user
   * reviewed (same source and cases); otherwise nothing is stored.
   */
  async retrieveForSave(suiteId: number, selection: readonly number[], expectedRetrievalSha256: string, opts: { storyId: number; allowTicketValues: boolean }): Promise<AdoSuiteContent> {
    const r = await this.retrieve(suiteId, selection, opts);
    if (!r.storable || !r.content) {
      const kind = r.problems.some((p) => p.kind === 'data') ? 'data' : r.problems.some((p) => p.kind === 'limit') ? 'limit' : 'incomplete';
      throw new SuiteSourceError(kind, `The selected cases cannot be stored: ${r.problems.map((p) => p.message).join(' ')}`, r.problems);
    }
    if (r.retrievalSha256 !== expectedRetrievalSha256) {
      throw new SuiteSourceError('changed', 'The suite content changed in Azure DevOps since your preview. Nothing was stored; retrieve the cases again and review the new content.');
    }
    return r.content;
  }
}
