import type { AdoTarget } from '../../../utils/ado/testManagementConfig';
import { ADO_TOOL_PREFIX, type Limits } from '../config';
import { canonicalStoryUrl, type StoryScope } from '../input';
import { readSpill, unwrapContentBlocks } from '../runtime/spill';
import type { ToolCall } from '../runtime/stream';
import {
  DOSSIER_SCHEMA_VERSION,
  type ArtifactLink,
  type Comment,
  type Completeness,
  type Dossier,
  type ExistingCoverageItem,
  type ItemRole,
  type RelationEdge,
  type SearchCandidate,
  type SuiteCase,
  type SuiteRef,
  type ToolCallRecord,
  type WorkItemSnapshot,
} from '../schemas/dossier';
import { extractScenarios, normalizeHtml } from './html';
import { parseTestSteps } from './steps';

type Json = Record<string, unknown>;

const REL_LABELS: Record<string, string> = {
  'System.LinkTypes.Hierarchy-Reverse': 'Parent',
  'System.LinkTypes.Hierarchy-Forward': 'Child',
  'System.LinkTypes.Related': 'Related',
  'System.LinkTypes.Dependency-Reverse': 'Predecessor',
  'System.LinkTypes.Dependency-Forward': 'Successor',
  'System.LinkTypes.Duplicate-Forward': 'Duplicate',
  'System.LinkTypes.Duplicate-Reverse': 'Duplicate Of',
  'Microsoft.VSTS.Common.TestedBy-Forward': 'Tested By',
  'Microsoft.VSTS.Common.TestedBy-Reverse': 'Tests',
  'Microsoft.VSTS.Common.Affects-Forward': 'Affects',
  'Microsoft.VSTS.Common.Affects-Reverse': 'Affected By',
};

const INVERSE: Record<string, string> = {
  Parent: 'Child', Child: 'Parent', Predecessor: 'Successor', Successor: 'Predecessor', Related: 'Related',
  'Tested By': 'Tests', Tests: 'Tested By', Duplicate: 'Duplicate Of', 'Duplicate Of': 'Duplicate',
  Affects: 'Affected By', 'Affected By': 'Affects',
};

const ATTACHMENT_REASON = 'attachment download is not approved in this milestone';

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const int = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) ? v : typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : null);

function tryParseJson(text: string): unknown {
  try { return JSON.parse(text); } catch { return undefined; }
}

function workItemIdFromUrl(url: string): number | null {
  const match = /\/workItems\/(\d+)$/i.exec(url);
  return match ? Number(match[1]) : null;
}

interface ParsedCall { call: ToolCall; action: string | null; data: unknown; record: ToolCallRecord }

function parseCall(call: ToolCall, warnings: string[]): ParsedCall {
  const input = (call.input && typeof call.input === 'object' ? call.input : {}) as Json;
  const action = str(input.action);
  let text = call.resultText ?? '';
  // The stream collector normally resolved spills while the session was alive; fall back for old transcripts.
  let spill: { spilled: boolean; read: boolean; error: string | null };
  if (call.spill) spill = { spilled: true, read: call.spill.read, error: call.spill.error };
  else {
    const late = readSpill(text);
    spill = { spilled: late.spilled, read: late.content !== null, error: late.error };
    if (late.content !== null) text = late.content;
  }
  if (spill.spilled && !spill.read) {
    warnings.push(`Spilled output for ${call.name.replace(ADO_TOOL_PREFIX, '')}${action ? `/${action}` : ''} could not be read: ${spill.error}.`);
  }
  if (!(spill.spilled && !spill.read)) text = unwrapContentBlocks(text);
  const data = spill.spilled && !spill.read ? undefined : tryParseJson(text);
  const errorText = call.isError || (data === undefined && text.length > 0);
  if (call.name.startsWith(ADO_TOOL_PREFIX) && errorText && !(spill.spilled && !spill.read)) {
    warnings.push(`${call.name.replace(ADO_TOOL_PREFIX, '')}${action ? `/${action}` : ''} returned an error or non-JSON result: ${text.slice(0, 200)}`);
  }
  return {
    call,
    action,
    data,
    record: {
      toolUseId: call.toolUseId,
      name: call.name,
      input: call.input,
      isError: call.isError || data === undefined,
      spilled: spill.spilled,
      spillRead: spill.spilled && spill.read,
      resultChars: text.length,
      summary: call.resultText === null ? 'no result received' : spill.spilled ? `spilled (${spill.read ? 'read from file' : 'unreadable'})` : 'inline',
    },
  };
}

function emptySnapshot(id: number, scope: StoryScope): WorkItemSnapshot {
  return {
    id, rev: null, type: null, title: null, state: null, product: null, functionalArea: null, areaPath: null,
    iterationPath: null, parentId: null, tags: null, commentCount: null, description: null, acceptanceCriteria: null,
    steps: null, comments: [], commentsRetrieved: false, attachments: [], fieldsPresent: [], sourceUrl: canonicalStoryUrl(id, scope),
    retrievalStatus: 'referenced-not-fetched', role: 'unlinked', depth: null, discoveryPath: null, notes: [],
  };
}

const RANK: Record<string, number> = { error: 0, 'referenced-not-fetched': 1, 'fields-only': 2, full: 3 };

function snapshotFromWorkItem(raw: Json, hasRelations: boolean, scope: StoryScope, fieldNames: WorkItemFieldNames): { snapshot: WorkItemSnapshot; relations: Json[] } | null {
  const id = int(raw.id);
  if (id === null || id <= 0) return null;
  const fields = (raw.fields && typeof raw.fields === 'object' ? raw.fields : {}) as Json;
  // Related items may live in another project; link to the project the item reports, not the configured one.
  const teamProject = str(fields['System.TeamProject']);
  const snap = emptySnapshot(id, teamProject && /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/.test(teamProject) ? { ...scope, project: teamProject } : scope);
  snap.rev = int(raw.rev) ?? int(fields['System.Rev']);
  snap.type = str(fields['System.WorkItemType']);
  snap.title = str(fields['System.Title']);
  snap.state = str(fields['System.State']);
  snap.product = str(fields[fieldNames.product]);
  snap.functionalArea = str(fields[fieldNames.functionalArea]);
  snap.areaPath = str(fields['System.AreaPath']);
  snap.iterationPath = str(fields['System.IterationPath']);
  snap.parentId = int(fields['System.Parent']);
  snap.tags = str(fields['System.Tags']);
  snap.commentCount = int(fields['System.CommentCount']);
  snap.fieldsPresent = Object.keys(fields).filter((k) => !k.startsWith('WEF_')).sort();

  const attachments: WorkItemSnapshot['attachments'] = [];
  for (const [fieldName, key] of [['System.Description', 'description'], ['Microsoft.VSTS.Common.AcceptanceCriteria', 'acceptanceCriteria']] as const) {
    const html = str(fields[fieldName]);
    if (html === null) continue;
    const normalized = normalizeHtml(html);
    snap[key] = { raw: html, text: normalized.text };
    for (const a of normalized.attachments) attachments.push({ ...a, foundIn: fieldName, retrieved: false, reason: ATTACHMENT_REASON });
  }
  const stepsXml = str(fields['Microsoft.VSTS.TCM.Steps']);
  if (stepsXml !== null) {
    const parsed = parseTestSteps(stepsXml);
    snap.steps = parsed.steps;
    snap.notes.push(...parsed.warnings);
  }
  const relations = Array.isArray(raw.relations) ? (raw.relations.filter((r) => r && typeof r === 'object') as Json[]) : [];
  for (const rel of relations) {
    if (rel.rel === 'AttachedFile') {
      const url = str(rel.url) ?? '';
      const guid = /attachments\/([0-9a-fA-F-]{36})/.exec(url)?.[1]?.toLowerCase();
      const attrs = (rel.attributes ?? {}) as Json;
      if (guid) attachments.push({ attachmentId: guid, fileName: str(attrs.name), foundIn: 'Relations', retrieved: false, reason: ATTACHMENT_REASON });
    }
  }
  snap.attachments = dedupeAttachments(attachments);
  snap.retrievalStatus = hasRelations ? 'full' : 'fields-only';
  return { snapshot: snap, relations };
}

function dedupeAttachments(list: WorkItemSnapshot['attachments']): WorkItemSnapshot['attachments'] {
  const seen = new Map<string, WorkItemSnapshot['attachments'][number]>();
  for (const a of list) if (!seen.has(a.attachmentId)) seen.set(a.attachmentId, a);
  return [...seen.values()];
}

function mergeSnapshot(existing: WorkItemSnapshot | undefined, incoming: WorkItemSnapshot): WorkItemSnapshot {
  if (!existing) return incoming;
  const [rich, poor] = RANK[incoming.retrievalStatus] >= RANK[existing.retrievalStatus] ? [incoming, existing] : [existing, incoming];
  const merged: WorkItemSnapshot = { ...poor, ...Object.fromEntries(Object.entries(rich).filter(([, v]) => v !== null)) } as WorkItemSnapshot;
  merged.rev = Math.max(existing.rev ?? -1, incoming.rev ?? -1) >= 0 ? Math.max(existing.rev ?? -1, incoming.rev ?? -1) : null;
  merged.fieldsPresent = [...new Set([...existing.fieldsPresent, ...incoming.fieldsPresent])].sort();
  merged.attachments = dedupeAttachments([...existing.attachments, ...incoming.attachments]);
  merged.notes = [...new Set([...existing.notes, ...incoming.notes])];
  merged.comments = existing.comments.length >= incoming.comments.length ? existing.comments : incoming.comments;
  merged.commentsRetrieved = existing.commentsRetrieved || incoming.commentsRetrieved;
  return merged;
}

function commentsFrom(data: unknown, workItemId: number): Comment[] {
  const list = data && typeof data === 'object' && Array.isArray((data as Json).comments) ? ((data as Json).comments as Json[]) : [];
  return list
    .filter((c) => c && typeof c === 'object' && c.isDeleted !== true)
    .map((c) => ({
      id: int(c.id) ?? -1,
      workItemId: int(c.workItemId) ?? workItemId,
      // Display name only; e-mail addresses and identity descriptors are deliberately dropped.
      author: str((c.createdBy as Json | undefined)?.displayName),
      createdDate: str(c.createdDate),
      modifiedDate: str(c.modifiedDate),
      body: { raw: str(c.text) ?? '', text: normalizeHtml(str(c.text)).text },
    }))
    .filter((c) => c.id >= 0);
}

function itemsOf(data: unknown): Json[] {
  if (Array.isArray(data)) return data.filter((x) => x && typeof x === 'object') as Json[];
  if (data && typeof data === 'object') {
    for (const key of ['items', 'value', 'results']) {
      const v = (data as Json)[key];
      if (Array.isArray(v)) return v.filter((x) => x && typeof x === 'object') as Json[];
    }
  }
  return [];
}

export interface HarvestOptions {
  rootId: number;
  limits: Limits;
  /** Configured organization and project (ADO_ORG, ADO_PROJECT or ADO_PROJECTS). */
  target: AdoTarget;
  /**
   * A test plan whose suites and cases may count as existing coverage. Absent (the normal case: no plan is
   * configured) means plan-dependent coverage is not searched: listings are ignored and no plan is recorded.
   */
  plan?: { planId: number; planName: string };
  retrievedAt: string;
  /** Milestone R.4: the project's work item field names (SM1: Custom.Product, Custom.FunctionalArea, the default). */
  fields?: WorkItemFieldNames;
}

export interface WorkItemFieldNames { product: string; functionalArea: string }
const SM1_FIELDS: WorkItemFieldNames = { product: 'Custom.Product', functionalArea: 'Custom.FunctionalArea' };

/** Builds the dossier deterministically from raw MCP tool results captured in the transcript. */
export function harvestDossier(toolCalls: readonly ToolCall[], options: HarvestOptions): Dossier {
  const warnings: string[] = [];
  // Without a plan nothing matches below (-1 is never a plan ID), so every plan listing is dropped.
  const targetPlanId = options.plan?.planId ?? -1;
  const targetPlanName = options.plan?.planName ?? '';
  const scope: StoryScope = options.target;
  // Listings from any other plan are not existing coverage for this target; they are dropped and counted.
  const foreignPlans = new Map<number, number>();
  const foreign = (planId: number): boolean => {
    if (!options.plan) return true;
    if (planId === targetPlanId) return false;
    foreignPlans.set(planId, (foreignPlans.get(planId) ?? 0) + 1);
    return true;
  };
  const items = new Map<number, WorkItemSnapshot>();
  const rawEdges: Array<{ fromId: number; toId: number; relationType: string; rel: string }> = [];
  const artifactLinks: ArtifactLink[] = [];
  const commentsByItem = new Map<number, Comment[]>();
  const suites = new Map<number, Omit<SuiteRef, 'path'>>();
  const suiteCases: SuiteCase[] = [];
  const searchRaw: Json[] = [];
  let plan: Dossier['testPlan'] = null;
  // Plan identity confirmed by configured ID and exact name from suite/case listings, used when list_plans cannot confirm it.
  let planFromListings: { planId: number; source: string } | null = null;
  const planNameEvidence = (value: unknown, source: string): void => {
    if (planFromListings || !value || typeof value !== 'object') return;
    const id = int((value as Json).id);
    if (id === targetPlanId && str((value as Json).name) === targetPlanName) planFromListings = { planId: id, source };
  };
  const records: ToolCallRecord[] = [];

  for (const call of toolCalls) {
    if (!call.name.startsWith(ADO_TOOL_PREFIX)) continue;
    const parsed = parseCall(call, warnings);
    records.push(parsed.record);
    const tool = call.name.slice(ADO_TOOL_PREFIX.length);
    const input = (call.input && typeof call.input === 'object' ? call.input : {}) as Json;
    if (parsed.data === undefined) continue;

    if (tool === 'wit_work_item' && (parsed.action === 'get' || parsed.action === 'get_batch')) {
      const expand = str(input.expand)?.toLowerCase();
      const hasRelations = expand === 'all' || expand === 'relations';
      const list = Array.isArray(parsed.data) ? parsed.data : [parsed.data];
      for (const raw of list) {
        if (!raw || typeof raw !== 'object') continue;
        const built = snapshotFromWorkItem(raw as Json, hasRelations, scope, options.fields ?? SM1_FIELDS);
        if (!built) continue;
        items.set(built.snapshot.id, mergeSnapshot(items.get(built.snapshot.id), built.snapshot));
        for (const rel of built.relations) {
          const relName = str(rel.rel) ?? '';
          const url = str(rel.url) ?? '';
          const attrs = (rel.attributes ?? {}) as Json;
          if (relName === 'ArtifactLink' || url.startsWith('vstfs:')) {
            artifactLinks.push({ fromId: built.snapshot.id, name: str(attrs.name) ?? relName, uri: url });
            continue;
          }
          if (relName === 'AttachedFile' || relName === 'Hyperlink') continue;
          const toId = workItemIdFromUrl(url);
          if (toId === null) continue;
          rawEdges.push({ fromId: built.snapshot.id, toId, rel: relName, relationType: str(attrs.name) ?? REL_LABELS[relName] ?? relName });
        }
      }
    } else if (tool === 'wit_work_item' && parsed.action === 'list_comments') {
      const workItemId = int(input.workItemId);
      if (workItemId !== null) commentsByItem.set(workItemId, commentsFrom(parsed.data, workItemId));
    } else if (tool === 'testplan' && !options.plan) {
      // No plan is selected: plan listings are not evidence of existing coverage (counted once below).
      foreignPlans.set(-1, (foreignPlans.get(-1) ?? 0) + 1);
    } else if (tool === 'testplan' && parsed.action === 'list_plans') {
      const listed = itemsOf(parsed.data);
      const match = listed.find((p) => int(p.id) === targetPlanId);
      if (match && str(match.name) === targetPlanName) {
        plan = { planId: targetPlanId, rootSuiteId: int((match.rootSuite as Json | undefined)?.id), name: targetPlanName };
      } else if (match) {
        warnings.push(`Test plan ${targetPlanId} is named "${str(match.name) ?? ''}", not the configured "${targetPlanName}" (ADO_PLAN_NAME); it is not used.`);
      } else if (!plan) {
        const token = parsed.data && typeof parsed.data === 'object' ? str((parsed.data as Json).continuationToken) : null;
        const shape = Array.isArray(parsed.data) ? 'array' : parsed.data && typeof parsed.data === 'object' ? `object{${Object.keys(parsed.data).slice(0, 5).join(',')}}` : typeof parsed.data;
        warnings.push(`list_plans returned ${listed.length} plans (shape ${shape}) without plan ${targetPlanId} "${targetPlanName}"${token ? '; more pages exist (continuationToken present)' : ''}.`);
      }
    } else if (tool === 'testplan' && parsed.action === 'list_suites') {
      for (const s of itemsOf(parsed.data)) {
        const suiteId = int(s.id);
        if (suiteId === null) continue;
        planNameEvidence(s.plan, 'list_suites');
        const suitePlanId = int((s.plan as Json | undefined)?.id) ?? int(input.planId) ?? -1;
        if (foreign(suitePlanId)) continue;
        suites.set(suiteId, {
          suiteId,
          planId: suitePlanId,
          name: str(s.name) ?? `(suite ${suiteId})`,
          suiteType: str(s.suiteType),
          parentSuiteId: int((s.parentSuite as Json | undefined)?.id),
          casesListed: suites.get(suiteId)?.casesListed ?? false,
        });
      }
    } else if (tool === 'testplan' && parsed.action === 'list_cases') {
      const suiteId = int(input.suiteId);
      const planId = int(input.planId);
      if (suiteId === null || planId === null) continue;
      if (foreign(planId)) continue;
      const existingSuite = suites.get(suiteId);
      if (existingSuite) existingSuite.casesListed = true;
      for (const c of itemsOf(parsed.data)) {
        planNameEvidence(c.testPlan, 'list_cases');
        const wi = (c.workItem ?? {}) as Json;
        const testCaseId = int(wi.id);
        if (testCaseId === null) continue;
        const points = Array.isArray(c.pointAssignments) ? (c.pointAssignments as Json[]) : [];
        suiteCases.push({
          testCaseId,
          title: str(wi.name),
          suiteId,
          planId,
          testPointIds: points.map((p) => int(p.id)).filter((x): x is number => x !== null),
          configurationIds: points.map((p) => int(p.configurationId)).filter((x): x is number => x !== null),
        });
      }
    } else if (tool === 'search_workitem') {
      searchRaw.push(...itemsOf(parsed.data));
    }
  }

  if (!plan && planFromListings) {
    const evidence = planFromListings as { planId: number; source: string };
    const rootSuite = [...suites.values()].find((s) => s.planId === evidence.planId && s.parentSuiteId === null);
    plan = { planId: evidence.planId, rootSuiteId: rootSuite?.suiteId ?? null, name: targetPlanName };
    warnings.push(`Test plan ${evidence.planId} was confirmed by exact name from ${evidence.source}, not from list_plans.`);
  }
  if (!options.plan) {
    let ignored = 0;
    for (const count of foreignPlans.values()) ignored += count;
    warnings.push(`No test plan is selected, so plan-dependent existing coverage (suites and their cases) was not searched${ignored > 0 ? `; ${ignored} test plan tool call(s) in the session were ignored` : ''}. Test Case items linked to the story are still listed.`);
  } else {
    for (const [planId, count] of foreignPlans) {
      warnings.push(`Ignored ${count} suite or case listing(s) from test plan ${planId}; only the configured plan ${targetPlanId} counts as existing coverage.`);
    }
  }

  for (const [id, comments] of commentsByItem) {
    const snap = items.get(id) ?? emptySnapshot(id, scope);
    snap.comments = comments;
    snap.commentsRetrieved = true;
    items.set(id, snap);
  }

  // Deduplicate edges by (from, to, rel) while retaining every distinct relation.
  const edgeKeys = new Set<string>();
  const uniqueEdges = rawEdges.filter((e) => {
    const key = `${e.fromId}|${e.toId}|${e.rel}`;
    if (edgeKeys.has(key)) return false;
    edgeKeys.add(key);
    return true;
  });

  // Breadth-first discovery from the root over edges in both directions (visited set prevents cycles).
  const adjacency = new Map<number, Array<{ to: number; label: string }>>();
  const addAdj = (a: number, b: number, label: string): void => {
    if (!adjacency.has(a)) adjacency.set(a, []);
    adjacency.get(a)!.push({ to: b, label });
  };
  for (const e of uniqueEdges) {
    addAdj(e.fromId, e.toId, e.relationType);
    addAdj(e.toId, e.fromId, INVERSE[e.relationType] ?? `${e.relationType} (reverse)`);
  }
  const depth = new Map<number, number>([[options.rootId, 0]]);
  const pathTo = new Map<number, string>([[options.rootId, String(options.rootId)]]);
  const queue = [options.rootId];
  while (queue.length > 0) {
    const node = queue.shift() as number;
    for (const next of adjacency.get(node) ?? []) {
      if (depth.has(next.to)) continue;
      depth.set(next.to, (depth.get(node) as number) + 1);
      pathTo.set(next.to, `${pathTo.get(node)} -[${next.label}]-> ${next.to}`);
      queue.push(next.to);
    }
  }

  const edges: RelationEdge[] = uniqueEdges.map((e) => ({ ...e, discoveryPath: `${pathTo.get(e.fromId) ?? e.fromId} -[${e.relationType}]-> ${e.toId}` }));

  // Placeholders for every referenced but unfetched work item.
  for (const e of uniqueEdges) if (!items.has(e.toId)) items.set(e.toId, emptySnapshot(e.toId, scope));

  // Ancestor chain from the root via System.Parent (or Parent edges).
  const ancestors: number[] = [];
  const parentOf = (id: number): number | null => {
    const fromField = items.get(id)?.parentId ?? null;
    if (fromField !== null) return fromField;
    return uniqueEdges.find((e) => e.fromId === id && e.relationType === 'Parent')?.toId ?? null;
  };
  let cursor = parentOf(options.rootId);
  const seenAncestors = new Set<number>([options.rootId]);
  while (cursor !== null && !seenAncestors.has(cursor)) {
    seenAncestors.add(cursor);
    ancestors.push(cursor);
    if (!items.has(cursor)) items.set(cursor, emptySnapshot(cursor, scope));
    cursor = parentOf(cursor);
  }

  const suiteCaseIds = new Set(suiteCases.map((c) => c.testCaseId));
  const rootChildren = new Set(uniqueEdges.filter((e) => e.fromId === options.rootId && e.relationType === 'Child').map((e) => e.toId));

  const omitted: Completeness['omittedIds'] = [];
  for (const snap of items.values()) {
    const d = depth.get(snap.id) ?? null;
    snap.depth = d;
    snap.discoveryPath = pathTo.get(snap.id) ?? null;
    let role: ItemRole;
    if (snap.id === options.rootId) role = 'root';
    else if (ancestors.includes(snap.id)) role = 'ancestor';
    else if (rootChildren.has(snap.id) || snap.parentId === options.rootId) role = 'child';
    else if (d === 1) role = 'direct-link';
    else if (d !== null && d <= options.limits.maxDepth) role = 'depth-2';
    else if (d !== null) role = 'beyond-depth';
    else if (suiteCaseIds.has(snap.id)) role = 'suite-case';
    else role = 'unlinked';
    snap.role = role;
    if (snap.retrievalStatus === 'referenced-not-fetched') {
      const reason = d !== null && d > options.limits.maxDepth
        ? `beyond configured traversal depth ${options.limits.maxDepth}`
        : role === 'ancestor' ? 'ancestor not fetched by the agent'
          : 'linked but not fetched by the agent (limit or agent choice)';
      snap.notes.push(reason);
      omitted.push({ id: snap.id, reason });
    }
  }

  if (items.size > options.limits.maxWorkItems) {
    warnings.push(`Dossier holds ${items.size} work items, above the configured limit of ${options.limits.maxWorkItems}.`);
  }

  const suiteList: SuiteRef[] = [...suites.values()].map((s) => ({ ...s, path: suitePath(s.suiteId, suites) }));

  // Existing coverage: Test Case items linked to the root, plus cases listed in candidate suites.
  const coverage = new Map<number, ExistingCoverageItem>();
  const ensure = (id: number): ExistingCoverageItem => {
    if (!coverage.has(id)) {
      const snap = items.get(id);
      coverage.set(id, {
        testCaseId: id, title: snap?.title ?? suiteCases.find((c) => c.testCaseId === id)?.title ?? null,
        state: snap?.state ?? null, linkedToRoot: false, linkTypes: [], suites: [], stepsRetrieved: !!snap?.steps,
      });
    }
    return coverage.get(id)!;
  };
  for (const snap of items.values()) {
    if (snap.type !== 'Test Case' || snap.id === options.rootId) continue;
    const links = uniqueEdges.filter((e) => (e.fromId === options.rootId && e.toId === snap.id) || (e.toId === options.rootId && e.fromId === snap.id));
    if (links.length > 0 || snap.parentId === options.rootId) {
      const item = ensure(snap.id);
      item.linkedToRoot = true;
      item.linkTypes = [...new Set(links.map((e) => (e.fromId === options.rootId ? e.relationType : `${e.relationType} (from test case)`)))];
    }
  }
  for (const c of suiteCases) {
    const item = ensure(c.testCaseId);
    if (!item.suites.some((s) => s.suiteId === c.suiteId)) item.suites.push({ suiteId: c.suiteId, testPointIds: c.testPointIds });
  }

  const linkedIds = new Set([...depth.keys()]);
  const searchCandidates: SearchCandidate[] = [];
  const seenSearch = new Set<number>();
  for (const r of searchRaw) {
    const fields = (r.fields ?? {}) as Json;
    const id = int(fields['system.id']) ?? int(fields['System.Id']) ?? int(r.id) ?? int(r.workItemId);
    if (id === null || seenSearch.has(id) || id === options.rootId) continue;
    seenSearch.add(id);
    searchCandidates.push({
      id,
      title: str(fields['system.title']) ?? str(fields['System.Title']) ?? str(r.title),
      type: str(fields['system.workitemtype']) ?? str(fields['System.WorkItemType']) ?? str(r.workItemType),
      state: str(fields['system.state']) ?? str(fields['System.State']) ?? str(r.state),
      alreadyLinked: linkedIds.has(id),
    });
  }
  if (searchCandidates.length > options.limits.maxSearchCandidates) {
    warnings.push(`Wider search returned ${searchCandidates.length} candidates; only the first ${options.limits.maxSearchCandidates} are kept.`);
    searchCandidates.length = options.limits.maxSearchCandidates;
  }

  const root = items.get(options.rootId);
  const rootScenarios = extractScenarios(root?.acceptanceCriteria?.text ?? '');
  const rootEdgesTargets = uniqueEdges.filter((e) => e.fromId === options.rootId).map((e) => e.toId);
  const completeness: Completeness = {
    rootFetched: root?.retrievalStatus === 'full',
    rootCommentsComplete: !!root?.commentsRetrieved && (root.commentCount === null || root.comments.length >= root.commentCount),
    directLinksComplete: rootEdgesTargets.every((id) => (items.get(id)?.retrievalStatus ?? 'referenced-not-fetched') !== 'referenced-not-fetched'),
    ancestorsComplete: ancestors.every((id) => items.get(id)?.retrievalStatus !== 'referenced-not-fetched')
      && (ancestors.length === 0 ? root?.parentId === null : parentOf(ancestors[ancestors.length - 1]) === null),
    testPlanFound: plan !== null,
    suitesListed: suiteList.length > 0,
    omittedIds: omitted.sort((a, b) => a.id - b.id),
    complete: false,
  };
  // The plan and its suites count toward completeness only when a plan was asked for. Without one they are not
  // searched at all (testPlanFound and suitesListed stay false, as recorded), so their absence is not an incompleteness.
  completeness.complete = completeness.rootFetched && completeness.rootCommentsComplete && completeness.directLinksComplete
    && completeness.ancestorsComplete && (!options.plan || (completeness.testPlanFound && completeness.suitesListed));
  if (!root || root.retrievalStatus !== 'full') warnings.push('Root work item was not fetched with relations.');
  if (root && root.commentCount !== null && root.comments.length < root.commentCount) {
    warnings.push(`Root reports ${root.commentCount} comments but ${root.comments.length} were retrieved.`);
  }

  const order: Record<ItemRole, number> = { root: 0, ancestor: 1, child: 2, 'direct-link': 3, 'depth-2': 4, 'beyond-depth': 5, 'suite-case': 6, 'search-candidate': 7, unlinked: 8 };
  return {
    schemaVersion: DOSSIER_SCHEMA_VERSION,
    rootId: options.rootId,
    rootRevision: root?.rev ?? null,
    retrievedAt: options.retrievedAt,
    items: [...items.values()].sort((a, b) => order[a.role] - order[b.role] || (a.depth ?? 99) - (b.depth ?? 99) || a.id - b.id),
    edges,
    artifactLinks,
    rootScenarios,
    testPlan: plan,
    suites: suiteList,
    suiteCases,
    existingCoverage: [...coverage.values()].sort((a, b) => Number(b.linkedToRoot) - Number(a.linkedToRoot) || a.testCaseId - b.testCaseId),
    searchCandidates,
    toolCalls: records,
    retrievalWarnings: warnings,
    completeness,
  };
}

function suitePath(id: number, suites: Map<number, Omit<SuiteRef, 'path'>>): string {
  const names: string[] = [];
  const seen = new Set<number>();
  let cursor: number | null = id;
  while (cursor !== null && !seen.has(cursor)) {
    seen.add(cursor);
    const suite = suites.get(cursor);
    if (!suite) break;
    names.unshift(suite.name);
    cursor = suite.parentSuiteId;
  }
  return names.join(' > ');
}
