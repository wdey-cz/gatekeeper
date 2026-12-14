import { AdoApiError, mapWithConcurrency, type AdoClient, type SuiteModel, type TestPointModel } from './adoClient';
import type { AdoConnectionConfig, TestManagementConfig } from './testManagementConfig';

/**
 * Reusable Azure DevOps test management operations (suite creation, case assignment, test point
 * outcomes). The CLI and any future UI call these functions; nothing here prints or reads input.
 *
 * Safety model:
 * - Every write first runs the same reads and checks as a dry run. `apply: false` never writes.
 * - `apply: true` additionally requires ADO_ALLOW_WRITES=true.
 * - Writes are never retried. An ambiguous failure (network, timeout, 5xx) is reconciled by reading.
 * - Every write is verified by a subsequent read; anything not confirmed is reported as unverified.
 */

export type ErrorCode =
  | 'plan-mismatch'
  | 'not-found'
  | 'invalid-input'
  | 'unsupported-suite-type'
  | 'invalid-work-item'
  | 'selection-required'
  | 'writes-disabled'
  | 'conflict';

export class TestManagementError extends Error {
  constructor(readonly code: ErrorCode, message: string, readonly details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'TestManagementError';
  }
}

export const PATH_SEPARATOR = ' > ';
/** Value sent when creating a suite (documented enum spelling). */
export const STATIC_SUITE = 'staticTestSuite';
/**
 * Suite types are compared case-insensitively: the documented enum is camelCase (staticTestSuite), but
 * the live plan returned PascalCase (StaticTestSuite, DynamicTestSuite, RequirementTestSuite) on 2026-12-03.
 */
export const isStaticSuite = (suiteType: string | null | undefined): boolean => (suiteType ?? '').trim().toLowerCase() === 'statictestsuite';
export const MAX_CASES_PER_REQUEST = 100;
const ADD_CHUNK = 50;
const SUITE_NAME_MAX = 256;

export interface WriteMode {
  /** false = dry run (reads and validation only). true = perform the write (needs ADO_ALLOW_WRITES). */
  apply: boolean;
}

export interface PlanInfo {
  id: number;
  name: string;
  state: string | null;
  rootSuiteId: number | null;
}

export interface SuiteNode {
  id: number;
  name: string;
  suiteType: string | null;
  parentId: number | null;
  path: string;
  depth: number;
  childIds: number[];
  inheritDefaultConfigurations: boolean | null;
  defaultConfigurations: Array<{ id: number; name: string | null }>;
}

export interface SuiteHierarchy {
  plan: PlanInfo;
  suites: SuiteNode[];
  warnings: string[];
}

export interface SerializedError {
  kind: string;
  message: string;
  status?: number | null;
  ambiguous?: boolean;
  activityId?: string | null;
}

export type ConfigurationSelection =
  | { source: 'inherit' }
  | { source: 'explicit'; configurations: Array<{ id: number; name: string }> };

export interface CreateSuiteResult {
  operation: 'create-suite';
  mode: 'dry-run' | 'apply';
  status: 'would-create' | 'exists' | 'created' | 'failed' | 'unverified';
  plan: PlanInfo;
  parent: Pick<SuiteNode, 'id' | 'name' | 'path' | 'suiteType'>;
  name: string;
  configurations: ConfigurationSelection;
  suite: { id: number; name: string; path: string; suiteType: string | null } | null;
  reconciled: boolean;
  verification: { verified: boolean; mismatches: string[] } | null;
  error: SerializedError | null;
}

export type CaseStatus = 'would-add' | 'already-present' | 'invalid' | 'added' | 'failed' | 'unverified';

export interface PointAssignment {
  pointId: number;
  configurationId: number;
  configurationName: string | null;
}

export interface AddCasesResult {
  operation: 'add-cases';
  mode: 'dry-run' | 'apply';
  status: 'preview' | 'rejected' | 'complete' | 'nothing-to-do' | 'partial';
  plan: PlanInfo;
  suite: Pick<SuiteNode, 'id' | 'name' | 'path' | 'suiteType'>;
  configurationSource: 'explicit' | 'suite-default' | 'server-default';
  configurationIds: number[];
  cases: Array<{
    id: number;
    title: string | null;
    workItemType: string | null;
    status: CaseStatus;
    reason: string | null;
    pointAssignments: PointAssignment[];
    reconciled: boolean;
  }>;
  summary: Record<CaseStatus, number>;
  notes: string[];
  error: SerializedError | null;
}

export interface PointInfo {
  pointId: number;
  testCaseId: number | null;
  testCaseTitle: string | null;
  configurationId: number | null;
  configurationName: string | null;
  outcome: string | null;
  state: string | null;
  isActive: boolean | null;
  lastUpdatedDate: string | null;
  tester: string | null;
}

export interface PointsResult {
  operation: 'get-points';
  plan: PlanInfo;
  suite: Pick<SuiteNode, 'id' | 'name' | 'path' | 'suiteType'>;
  testCaseId: number;
  points: PointInfo[];
  notes: string[];
}

export type Outcome = 'passed' | 'failed' | 'blocked';

/**
 * Who or what authorized an outcome change. Outcomes are never inferred: they come from an explicit
 * user instruction or from verified execution evidence (a later milestone).
 */
export type OutcomeAuthorization =
  | { kind: 'explicit-user-instruction'; note?: string }
  | { kind: 'execution-evidence'; evidence: string };

export interface OutcomeResult {
  operation: 'update-outcome';
  mode: 'dry-run' | 'apply';
  status: 'would-update' | 'unchanged' | 'updated' | 'failed' | 'unverified';
  plan: PlanInfo;
  suite: Pick<SuiteNode, 'id' | 'name' | 'path' | 'suiteType'>;
  testCaseId: number;
  point: PointInfo;
  previousOutcome: string | null;
  requestedOutcome: Outcome;
  observedOutcome: string | null;
  authorization: OutcomeAuthorization;
  reconciled: boolean;
  error: SerializedError | null;
}

const lc = (s: string | null | undefined): string => (s ?? '').trim().toLowerCase();
const suiteRef = (s: SuiteNode): Pick<SuiteNode, 'id' | 'name' | 'path' | 'suiteType'> => ({ id: s.id, name: s.name, path: s.path, suiteType: s.suiteType });

export function serializeError(error: unknown, redact: (t: string) => string = (t) => t): SerializedError {
  if (error instanceof AdoApiError) {
    return { kind: error.kind, message: redact(error.message), status: error.details.status, ambiguous: error.details.ambiguous, activityId: error.details.activityId };
  }
  if (error instanceof TestManagementError) return { kind: error.code, message: redact(error.message) };
  return { kind: 'unexpected', message: redact((error as Error)?.message ?? String(error)) };
}

function positiveIds(values: readonly number[], what: string): number[] {
  for (const v of values) {
    if (!Number.isSafeInteger(v) || v <= 0) throw new TestManagementError('invalid-input', `${what} must be positive integers; got ${String(v)}.`);
  }
  return [...new Set(values)];
}

export function parseOutcome(raw: string): Outcome {
  const v = lc(raw);
  if (v === 'passed' || v === 'failed' || v === 'blocked') return v;
  throw new TestManagementError('invalid-input', `Outcome must be Passed, Failed or Blocked; got "${raw}".`);
}

export function validateSuiteName(raw: string): string {
  const name = raw.trim();
  if (name.length === 0) throw new TestManagementError('invalid-input', 'Suite name must not be empty.');
  if (name.length > SUITE_NAME_MAX) throw new TestManagementError('invalid-input', `Suite name must be at most ${SUITE_NAME_MAX} characters.`);
  if (/[\u0000-\u001f\u007f]/.test(name)) throw new TestManagementError('invalid-input', 'Suite name must not contain control characters.');
  if (name.includes(PATH_SEPARATOR.trim())) throw new TestManagementError('invalid-input', `Suite name must not contain "${PATH_SEPARATOR.trim()}" (used as the path separator).`);
  return name;
}

function pointInfo(p: TestPointModel): PointInfo {
  return {
    pointId: p.id,
    testCaseId: p.testCaseReference?.id ?? null,
    testCaseTitle: p.testCaseReference?.name ?? null,
    configurationId: p.configuration?.id ?? null,
    configurationName: p.configuration?.name ?? null,
    outcome: p.results?.outcome ?? null,
    state: p.results?.state ?? null,
    isActive: p.isActive ?? null,
    lastUpdatedDate: p.lastUpdatedDate ?? null,
    tester: p.tester?.displayName ?? null,
  };
}

/** Builds the hierarchy (parent, type, full path) from the flat suite list of one plan. */
export function buildHierarchy(plan: PlanInfo, models: readonly SuiteModel[]): SuiteHierarchy {
  const warnings: string[] = [];
  const byId = new Map<number, SuiteModel>();
  for (const s of models) {
    if (s.plan?.id !== undefined && s.plan.id !== plan.id) {
      warnings.push(`Suite ${s.id} reports plan ${s.plan.id}, not ${plan.id}; it was ignored.`);
      continue;
    }
    byId.set(s.id, s);
  }
  const pathOf = (id: number): { path: string; depth: number } => {
    const names: string[] = [];
    const seen = new Set<number>();
    let current: SuiteModel | undefined = byId.get(id);
    while (current) {
      if (seen.has(current.id)) { warnings.push(`Suite hierarchy cycle detected at suite ${current.id}.`); break; }
      seen.add(current.id);
      names.unshift(current.name);
      const parentId: number | undefined = current.parentSuite?.id;
      if (parentId === undefined) break;
      const parent = byId.get(parentId);
      if (!parent) { names.unshift(`<suite ${parentId} not listed>`); break; }
      current = parent;
    }
    return { path: names.join(PATH_SEPARATOR), depth: names.length - 1 };
  };
  const suites: SuiteNode[] = [...byId.values()].map((s) => {
    const { path, depth } = pathOf(s.id);
    return {
      id: s.id,
      name: s.name,
      suiteType: s.suiteType ?? null,
      parentId: s.parentSuite?.id ?? null,
      path,
      depth,
      childIds: [],
      inheritDefaultConfigurations: s.inheritDefaultConfigurations ?? null,
      defaultConfigurations: (s.defaultConfigurations ?? []).map((c) => ({ id: c.id, name: c.name ?? null })),
    };
  });
  const nodes = new Map(suites.map((s) => [s.id, s]));
  for (const s of suites) if (s.parentId !== null) nodes.get(s.parentId)?.childIds.push(s.id);
  if (plan.rootSuiteId !== null && !nodes.has(plan.rootSuiteId)) warnings.push(`Root suite ${plan.rootSuiteId} was not in the suite list.`);
  suites.sort((a, b) => a.path.localeCompare(b.path));
  return { plan, suites, warnings };
}

/** Resolves a suite by numeric ID or by its complete path from the root ("Root > Child > Leaf"). */
export function resolveSuite(h: SuiteHierarchy, ref: number | string): SuiteNode {
  if (typeof ref === 'number') {
    const s = h.suites.find((x) => x.id === ref);
    if (!s) throw new TestManagementError('not-found', `Suite ${ref} does not belong to plan ${h.plan.id} (${h.plan.name}).`);
    return s;
  }
  const wanted = ref.split(PATH_SEPARATOR.trim()).map((p) => lc(p)).filter((p) => p.length > 0).join(PATH_SEPARATOR);
  const matches = h.suites.filter((s) => lc(s.path) === wanted);
  if (matches.length === 0) throw new TestManagementError('not-found', `No suite in plan ${h.plan.id} has the path "${ref}". Use the complete path from the root suite, separated by "${PATH_SEPARATOR.trim()}".`);
  if (matches.length > 1) throw new TestManagementError('invalid-input', `Path "${ref}" is ambiguous: suites ${matches.map((m) => m.id).join(', ')}. Use a suite ID.`);
  return matches[0];
}

/** What Azure DevOps reports for a plan and, optionally, one suite of it (read-only; nothing is stored). */
export interface PlanSuiteInspection {
  organization: string;
  project: string;
  plan: PlanInfo;
  /** The requested suite, or null when only the plan was inspected. */
  suite: { id: number; name: string; path: string; suiteType: string | null; parentId: number | null; isRoot: boolean } | null;
  /**
   * Every suite of the plan, in hierarchy order, when a suite was requested (the hierarchy was read to resolve it). Empty when only the
   * plan was inspected, which reads no suites. Display only; nothing is derived from it.
   */
  suites: Array<{ id: number; name: string; parentId: number | null; suiteType: string | null; depth: number }>;
  warnings: string[];
}

/**
 * Reads a test plan and, when asked, one suite, from the connection's own project, and nothing else.
 *
 * - The plan is read through the project-scoped client, so a plan of another project is "not found".
 * - The suite must be listed in that plan's own hierarchy (it is never fetched by ID alone) and must be static.
 * - The plan name is whatever Azure DevOps reports; there is no expected name here. Showing it to a person for
 *   confirmation is the caller's job.
 * Strictly read-only: no write is possible through this function.
 */
export async function inspectPlanAndSuite(
  client: Pick<AdoClient, 'getPlan' | 'listPlanSuites'>,
  connection: Pick<AdoConnectionConfig, 'organization' | 'project'>,
  planId: number,
  suiteId?: number,
): Promise<PlanSuiteInspection> {
  if (!Number.isSafeInteger(planId) || planId <= 0) throw new TestManagementError('invalid-input', 'The test plan ID must be a positive integer.');
  if (suiteId !== undefined && (!Number.isSafeInteger(suiteId) || suiteId <= 0)) throw new TestManagementError('invalid-input', 'The test suite ID must be a positive integer.');
  let model;
  try {
    model = await client.getPlan(planId);
  } catch (error) {
    if (error instanceof AdoApiError && error.kind === 'not-found') {
      throw new TestManagementError('not-found', `Test plan ${planId} was not found in ${connection.organization}/${connection.project}.`);
    }
    throw error;
  }
  if (model.id !== planId) throw new TestManagementError('plan-mismatch', `Azure DevOps returned plan ${model.id} for the requested plan ${planId}. Refusing to continue.`);
  const plan: PlanInfo = { id: model.id, name: model.name, state: model.state ?? null, rootSuiteId: model.rootSuite?.id ?? null };
  if (suiteId === undefined) return { organization: connection.organization, project: connection.project, plan, suite: null, suites: [], warnings: [] };
  const hierarchy = buildHierarchy(plan, await client.listPlanSuites(plan.id));
  const node = resolveSuite(hierarchy, suiteId);
  if (!isStaticSuite(node.suiteType)) {
    throw new TestManagementError('unsupported-suite-type', `Suite ${node.id} is a ${node.suiteType ?? 'unknown'} suite; only a static suite can be a publishing destination.`);
  }
  return {
    organization: connection.organization,
    project: connection.project,
    plan,
    suite: { id: node.id, name: node.name, path: node.path, suiteType: node.suiteType, parentId: node.parentId, isRoot: node.id === plan.rootSuiteId },
    suites: hierarchy.suites.map((s) => ({ id: s.id, name: s.name, parentId: s.parentId, suiteType: s.suiteType, depth: s.depth })),
    warnings: hierarchy.warnings,
  };
}

export class TestManagementService {
  private planCache: PlanInfo | null = null;

  constructor(private readonly client: AdoClient, private readonly config: TestManagementConfig) {}

  private gate(write: WriteMode): void {
    if (write.apply && !this.config.allowWrites) {
      throw new TestManagementError('writes-disabled', 'Writes are disabled. Set ADO_ALLOW_WRITES=true (after approval) and pass --apply to perform this change. Run without --apply for a dry-run preview.');
    }
  }

  /** Retrieves the configured plan and verifies its exact name. */
  async verifyPlan(): Promise<PlanInfo> {
    if (this.planCache) return this.planCache;
    let plan;
    try {
      plan = await this.client.getPlan(this.config.planId);
    } catch (error) {
      if (error instanceof AdoApiError && error.kind === 'not-found') {
        throw new TestManagementError('not-found', `Test plan ${this.config.planId} was not found in ${this.config.organization}/${this.config.project}.`);
      }
      throw error;
    }
    if (plan.id !== this.config.planId || plan.name !== this.config.expectedPlanName) {
      throw new TestManagementError('plan-mismatch', `ADO_PLAN_ID ${this.config.planId} resolves to "${plan.name}" (id ${plan.id}), not "${this.config.expectedPlanName}". Refusing to continue.`);
    }
    this.planCache = { id: plan.id, name: plan.name, state: plan.state ?? null, rootSuiteId: plan.rootSuite?.id ?? null };
    return this.planCache;
  }

  /** The complete suite hierarchy of the configured plan (all pages). */
  async getHierarchy(): Promise<SuiteHierarchy> {
    const plan = await this.verifyPlan();
    return buildHierarchy(plan, await this.client.listPlanSuites(plan.id));
  }

  private async validateConfigurations(ids: readonly number[]): Promise<Array<{ id: number; name: string }>> {
    const unique = positiveIds(ids, 'Configuration IDs');
    if (unique.length === 0) return [];
    const all = await this.client.listConfigurations();
    return unique.map((id) => {
      const c = all.find((x) => x.id === id);
      if (!c) throw new TestManagementError('invalid-input', `Test configuration ${id} does not exist in project ${this.config.project}.`);
      if (lc(c.state) === 'inactive') throw new TestManagementError('invalid-input', `Test configuration ${id} (${c.name}) is inactive.`);
      return { id: c.id, name: c.name };
    });
  }

  // ---------------------------------------------------------------- Capability 1: static suites

  async createStaticSuite(input: { parent: number | string; name: string; configurationIds?: number[] }, write: WriteMode): Promise<CreateSuiteResult> {
    this.gate(write);
    const name = validateSuiteName(input.name);
    const explicit = await this.validateConfigurations(input.configurationIds ?? []);
    const h = await this.getHierarchy();
    const parent = resolveSuite(h, input.parent);
    if (!isStaticSuite(parent.suiteType)) {
      throw new TestManagementError('unsupported-suite-type', `Parent suite ${parent.id} (${parent.path}) is a ${parent.suiteType ?? 'suite of unknown type'}; static suites can only be created under a static suite.`);
    }
    const base: Omit<CreateSuiteResult, 'status' | 'suite' | 'verification' | 'error'> = {
      operation: 'create-suite',
      mode: write.apply ? 'apply' : 'dry-run',
      plan: h.plan,
      parent: suiteRef(parent),
      name,
      configurations: explicit.length > 0 ? { source: 'explicit', configurations: explicit } : { source: 'inherit' },
      reconciled: false,
    };
    const findChild = (hier: SuiteHierarchy): SuiteNode[] => hier.suites.filter((s) => s.parentId === parent.id && lc(s.name) === lc(name));

    const existing = findChild(h);
    const existingStatic = existing.find((s) => isStaticSuite(s.suiteType));
    if (existingStatic) {
      return { ...base, status: 'exists', suite: { id: existingStatic.id, name: existingStatic.name, path: existingStatic.path, suiteType: existingStatic.suiteType }, verification: null, error: null };
    }
    if (existing.length > 0) {
      throw new TestManagementError('conflict', `A ${existing[0].suiteType ?? 'non-static'} suite named "${existing[0].name}" (id ${existing[0].id}) already exists under ${parent.path}; refusing to create a same-named static suite.`);
    }
    if (!write.apply) return { ...base, status: 'would-create', suite: null, verification: null, error: null };

    let createdId: number | null = null;
    let reconciled = false;
    try {
      createdId = (await this.client.createStaticSuite(h.plan.id, { name, parentSuiteId: parent.id, defaultConfigurationIds: explicit.map((c) => c.id) })).id;
    } catch (error) {
      if (!(error instanceof AdoApiError) || !error.details.ambiguous) {
        return { ...base, status: 'failed', suite: null, verification: null, error: serializeError(error, this.client.redact) };
      }
      // The POST may or may not have been applied. Reconcile by reading; never re-send the POST.
      try {
        const found = findChild(await this.getHierarchy()).filter((s) => isStaticSuite(s.suiteType));
        if (found.length === 1) { createdId = found[0].id; reconciled = true; }
        else return { ...base, status: 'failed', suite: null, verification: null, reconciled: true, error: { ...serializeError(error, this.client.redact), message: `${serializeError(error, this.client.redact).message} Reconciliation read found ${found.length} matching suites; the request was not retried.` } };
      } catch (readError) {
        return { ...base, status: 'unverified', suite: null, verification: { verified: false, mismatches: ['ambiguous write and the reconciliation read failed'] }, reconciled: true, error: serializeError(readError, this.client.redact) };
      }
    }

    // Verify through a subsequent read.
    try {
      const s = await this.client.getSuite(h.plan.id, createdId);
      const mismatches: string[] = [];
      if (s.name !== name) mismatches.push(`name is "${s.name}", expected "${name}"`);
      if (s.parentSuite?.id !== parent.id) mismatches.push(`parent is ${s.parentSuite?.id ?? 'none'}, expected ${parent.id}`);
      if (!isStaticSuite(s.suiteType)) mismatches.push(`type is ${s.suiteType ?? 'unknown'}, expected ${STATIC_SUITE}`);
      if (s.plan?.id !== undefined && s.plan.id !== h.plan.id) mismatches.push(`plan is ${s.plan.id}, expected ${h.plan.id}`);
      return {
        ...base,
        reconciled,
        status: mismatches.length === 0 ? 'created' : 'unverified',
        suite: { id: s.id, name: s.name, path: `${parent.path}${PATH_SEPARATOR}${s.name}`, suiteType: s.suiteType ?? null },
        verification: { verified: mismatches.length === 0, mismatches },
        error: null,
      };
    } catch (error) {
      return { ...base, reconciled, status: 'unverified', suite: { id: createdId, name, path: `${parent.path}${PATH_SEPARATOR}${name}`, suiteType: null }, verification: { verified: false, mismatches: ['verification read failed'] }, error: serializeError(error, this.client.redact) };
    }
  }

  // ---------------------------------------------------------------- Capability 2: case assignment

  /** Effective default configurations of a suite: the nearest suite in the chain that does not inherit. */
  /**
   * Default test configurations a static suite would apply to newly added cases: its own defaults, or
   * the nearest ancestor's when it inherits. Read only. Used for publication previews.
   */
  async resolveDefaultConfigurations(suiteRef: number | string): Promise<{ suiteId: number; configurationIds: number[]; source: 'suite-default' | 'server-default' }> {
    const h = await this.getHierarchy();
    const suite = resolveSuite(h, suiteRef);
    const configurationIds = await this.suiteDefaultConfigurations(h, suite);
    return { suiteId: suite.id, configurationIds, source: configurationIds.length > 0 ? 'suite-default' : 'server-default' };
  }

  private async suiteDefaultConfigurations(h: SuiteHierarchy, suite: SuiteNode): Promise<number[]> {
    let current: SuiteNode | undefined = suite;
    for (let guard = 0; current && guard < 20; guard += 1) {
      const full = await this.client.getSuite(h.plan.id, current.id);
      const defaults = (full.defaultConfigurations ?? []).map((c) => c.id);
      if (full.inheritDefaultConfigurations === false && defaults.length > 0) return defaults;
      if (full.inheritDefaultConfigurations === undefined && defaults.length > 0) return defaults;
      current = current.parentId !== null ? h.suites.find((s) => s.id === current!.parentId) : undefined;
    }
    return [];
  }

  async addTestCases(input: { suite: number | string; caseIds: number[]; configurationIds?: number[] }, write: WriteMode): Promise<AddCasesResult> {
    this.gate(write);
    if (input.caseIds.length === 0) throw new TestManagementError('invalid-input', 'At least one test case ID is required.');
    const notes: string[] = [];
    const ids = positiveIds(input.caseIds, 'Test case IDs');
    if (ids.length < input.caseIds.length) notes.push('Duplicate IDs in the request were ignored.');
    if (ids.length > MAX_CASES_PER_REQUEST) throw new TestManagementError('invalid-input', `At most ${MAX_CASES_PER_REQUEST} test cases per request.`);
    const explicit = await this.validateConfigurations(input.configurationIds ?? []);

    const h = await this.getHierarchy();
    const suite = resolveSuite(h, input.suite);
    if (!isStaticSuite(suite.suiteType)) {
      const why = lc(suite.suiteType) === 'dynamictestsuite' ? 'it is query-based, so membership comes from its query'
        : lc(suite.suiteType) === 'requirementtestsuite' ? 'adding cases to a requirement-based suite also links them to the requirement, which this utility does not do'
          : 'its type does not support explicit case assignment';
      throw new TestManagementError('unsupported-suite-type', `Suite ${suite.id} (${suite.path}) is a ${suite.suiteType ?? 'suite of unknown type'}; ${why}. Use a static suite.`);
    }

    const items = await this.client.getWorkItemsBatch(ids, ['System.Id', 'System.WorkItemType', 'System.Title', 'System.TeamProject', 'System.State']);
    const byId = new Map(items.map((w) => [w.id, w]));
    const membership = await this.client.listSuiteTestCases(h.plan.id, suite.id);
    const assignmentsOf = (list: typeof membership, id: number): PointAssignment[] => (list.find((m) => m.workItem.id === id)?.pointAssignments ?? [])
      .map((p) => ({ pointId: p.id, configurationId: p.configurationId, configurationName: p.configurationName ?? null }));
    const present = new Set(membership.map((m) => m.workItem.id));

    const cases: AddCasesResult['cases'] = ids.map((id) => {
      const w = byId.get(id);
      const type = typeof w?.fields['System.WorkItemType'] === 'string' ? (w.fields['System.WorkItemType'] as string) : null;
      const title = typeof w?.fields['System.Title'] === 'string' ? (w.fields['System.Title'] as string) : null;
      const project = typeof w?.fields['System.TeamProject'] === 'string' ? (w.fields['System.TeamProject'] as string) : null;
      const row = { id, title, workItemType: type, pointAssignments: [] as PointAssignment[], reconciled: false };
      if (!w) return { ...row, status: 'invalid' as const, reason: 'Work item not found or not accessible with this PAT.' };
      if (type !== 'Test Case') return { ...row, status: 'invalid' as const, reason: `Work item is a ${type ?? 'item of unknown type'}, not a Test Case.` };
      if (project !== null && lc(project) !== lc(this.config.project)) return { ...row, status: 'invalid' as const, reason: `Work item belongs to project ${project}, not ${this.config.project}.` };
      if (present.has(id)) return { ...row, status: 'already-present' as const, reason: null, pointAssignments: assignmentsOf(membership, id) };
      return { ...row, status: 'would-add' as const, reason: null };
    });

    let configurationSource: AddCasesResult['configurationSource'] = 'explicit';
    let configurationIds = explicit.map((c) => c.id);
    if (configurationIds.length === 0) {
      configurationIds = await this.suiteDefaultConfigurations(h, suite);
      configurationSource = configurationIds.length > 0 ? 'suite-default' : 'server-default';
      if (configurationSource === 'server-default') notes.push('No default configurations could be resolved from the suite chain; Azure DevOps will apply its own defaults. The resulting point assignments are shown after verification.');
    }

    const summarize = (list: AddCasesResult['cases']): AddCasesResult['summary'] => {
      const s: AddCasesResult['summary'] = { 'would-add': 0, 'already-present': 0, invalid: 0, added: 0, failed: 0, unverified: 0 };
      for (const c of list) s[c.status] += 1;
      return s;
    };
    const base = { operation: 'add-cases' as const, mode: write.apply ? 'apply' as const : 'dry-run' as const, plan: h.plan, suite: suiteRef(suite), configurationSource, configurationIds, notes };

    if (cases.some((c) => c.status === 'invalid')) {
      // Fail closed: never write a partially valid request.
      return { ...base, status: write.apply ? 'rejected' : 'preview', cases, summary: summarize(cases), error: write.apply ? { kind: 'invalid-work-item', message: 'One or more IDs are not valid Test Cases in this project; nothing was written.' } : null };
    }
    const toAdd = cases.filter((c) => c.status === 'would-add');
    if (!write.apply) return { ...base, status: 'preview', cases, summary: summarize(cases), error: null };
    if (toAdd.length === 0) return { ...base, status: 'nothing-to-do', cases, summary: summarize(cases), error: null };

    // Write in bounded chunks; never retry a chunk.
    const chunkState = new Map<number, 'ok' | 'ambiguous' | 'failed'>();
    let lastError: SerializedError | null = null;
    for (let i = 0; i < toAdd.length; i += ADD_CHUNK) {
      const chunk = toAdd.slice(i, i + ADD_CHUNK);
      try {
        await this.client.addTestCasesToSuite(h.plan.id, suite.id, chunk.map((c) => ({ workItemId: c.id, configurationIds: configurationSource === 'server-default' ? undefined : configurationIds })));
        for (const c of chunk) chunkState.set(c.id, 'ok');
      } catch (error) {
        lastError = serializeError(error, this.client.redact);
        const ambiguous = error instanceof AdoApiError && error.details.ambiguous;
        for (const c of chunk) chunkState.set(c.id, ambiguous ? 'ambiguous' : 'failed');
      }
    }

    // Verify (and reconcile ambiguous chunks) with a fresh membership read.
    let after: typeof membership | null = null;
    try {
      after = await this.client.listSuiteTestCases(h.plan.id, suite.id);
    } catch (error) {
      lastError = serializeError(error, this.client.redact);
    }
    const afterIds = new Set((after ?? []).map((m) => m.workItem.id));
    for (const c of toAdd) {
      const state = chunkState.get(c.id);
      if (!after) {
        c.status = state === 'failed' ? 'failed' : 'unverified';
        c.reason = state === 'failed' ? 'The add request was rejected.' : 'Verification read failed; membership is unknown.';
        continue;
      }
      if (afterIds.has(c.id)) {
        c.status = 'added';
        c.pointAssignments = assignmentsOf(after, c.id);
        c.reconciled = state === 'ambiguous';
        c.reason = state === 'ambiguous' ? 'Request outcome was ambiguous; confirmed present by a reconciliation read.' : null;
      } else if (state === 'ok') {
        c.status = 'unverified';
        c.reason = 'The add request succeeded but the case is not visible in the suite on re-read.';
      } else {
        c.status = 'failed';
        c.reason = state === 'ambiguous' ? 'Request outcome was ambiguous and the case is not in the suite; it was not retried.' : 'The add request was rejected.';
      }
    }
    if (after) {
      for (const c of cases.filter((x) => x.status === 'already-present')) {
        if (!afterIds.has(c.id)) notes.push(`Case ${c.id} was present before the write but is not listed afterwards; investigate.`);
      }
    }
    const summary = summarize(cases);
    return { ...base, status: summary.failed + summary.unverified > 0 ? 'partial' : 'complete', cases, summary, error: lastError };
  }

  // ---------------------------------------------------------------- Capability 3: test points

  async getTestPoints(input: { suite: number | string; caseId: number }): Promise<PointsResult> {
    const [caseId] = positiveIds([input.caseId], 'Test case ID');
    const h = await this.getHierarchy();
    const suite = resolveSuite(h, input.suite);
    const points = (await this.client.listTestPoints(h.plan.id, suite.id, { testCaseId: caseId }))
      .filter((p) => p.testCaseReference?.id === undefined || p.testCaseReference.id === caseId)
      .map(pointInfo)
      .sort((a, b) => a.pointId - b.pointId);
    const notes = points.length === 0 ? [`No test points for case ${caseId} in suite ${suite.id}: the case is not in this suite or has no configurations assigned.`] : [];
    return { operation: 'get-points', plan: h.plan, suite: suiteRef(suite), testCaseId: caseId, points, notes };
  }

  async updateOutcome(
    input: { suite: number | string; caseId: number; outcome: string; pointId?: number; configurationId?: number; authorization: OutcomeAuthorization },
    write: WriteMode,
  ): Promise<OutcomeResult> {
    this.gate(write);
    const requested = parseOutcome(input.outcome);
    const auth = input.authorization;
    if (!auth || (auth.kind !== 'explicit-user-instruction' && auth.kind !== 'execution-evidence')) {
      throw new TestManagementError('invalid-input', 'An outcome change needs an explicit authorization (user instruction or execution evidence).');
    }
    if (auth.kind === 'execution-evidence' && !auth.evidence?.trim()) throw new TestManagementError('invalid-input', 'Execution evidence must be identified.');

    const listing = await this.getTestPoints({ suite: input.suite, caseId: input.caseId });
    if (listing.points.length === 0) throw new TestManagementError('not-found', listing.notes[0]);
    let candidates = listing.points;
    if (input.pointId !== undefined) {
      candidates = candidates.filter((p) => p.pointId === input.pointId);
      if (candidates.length === 0) {
        throw new TestManagementError('invalid-input', `Test point ${input.pointId} does not belong to case ${listing.testCaseId} in suite ${listing.suite.id}. A test case ID is not a test point ID. Points: ${listing.points.map((p) => p.pointId).join(', ')}.`);
      }
    }
    if (input.configurationId !== undefined) {
      candidates = candidates.filter((p) => p.configurationId === input.configurationId);
      if (candidates.length === 0) throw new TestManagementError('invalid-input', `Case ${listing.testCaseId} has no test point with configuration ${input.configurationId} in suite ${listing.suite.id}${input.pointId !== undefined ? ` matching point ${input.pointId}` : ''}.`);
    }
    if (candidates.length > 1) {
      throw new TestManagementError('selection-required', `Case ${listing.testCaseId} has ${candidates.length} test points in suite ${listing.suite.id}. Select exactly one with --point or --configuration; all points are never updated implicitly.`, {
        points: candidates.map((p) => ({ pointId: p.pointId, configurationId: p.configurationId, configurationName: p.configurationName, outcome: p.outcome })),
      });
    }
    const point = candidates[0];
    const base = {
      operation: 'update-outcome' as const,
      mode: write.apply ? 'apply' as const : 'dry-run' as const,
      plan: listing.plan,
      suite: listing.suite,
      testCaseId: listing.testCaseId,
      point,
      previousOutcome: point.outcome,
      requestedOutcome: requested,
      authorization: auth,
    };
    if (lc(point.outcome) === requested) return { ...base, status: 'unchanged', observedOutcome: point.outcome, reconciled: false, error: null };
    if (!write.apply) return { ...base, status: 'would-update', observedOutcome: point.outcome, reconciled: false, error: null };

    const readPoint = async (): Promise<PointInfo | null> => {
      const list = await this.client.listTestPoints(listing.plan.id, listing.suite.id, { testPointIds: [point.pointId] });
      const p = list.find((x) => x.id === point.pointId);
      return p ? pointInfo(p) : null;
    };

    let reconciled = false;
    let error: SerializedError | null = null;
    try {
      const updated = await this.client.updateTestPointOutcomes(listing.plan.id, listing.suite.id, [{ pointId: point.pointId, outcome: requested }]);
      const unexpected = updated.filter((u) => u.id !== point.pointId).map((u) => u.id);
      if (unexpected.length > 0) error = { kind: 'unexpected', message: `The service reported changes to other points: ${unexpected.join(', ')}.` };
    } catch (e) {
      error = serializeError(e, this.client.redact);
      if (!(e instanceof AdoApiError) || !e.details.ambiguous) return { ...base, status: 'failed', observedOutcome: point.outcome, reconciled: false, error };
      reconciled = true; // fall through to the verification read, which doubles as reconciliation
    }

    try {
      const after = await readPoint();
      const observed = after?.outcome ?? null;
      if (after && lc(observed) === requested) return { ...base, point: after, status: 'updated', observedOutcome: observed, reconciled, error: reconciled ? null : error };
      return {
        ...base,
        status: reconciled ? 'failed' : 'unverified',
        observedOutcome: observed,
        reconciled,
        error: error ?? { kind: 'verification', message: `Point ${point.pointId} reads back outcome "${observed ?? 'none'}" instead of "${requested}".` },
      };
    } catch (readError) {
      return { ...base, status: 'unverified', observedOutcome: null, reconciled, error: serializeError(readError, this.client.redact) };
    }
  }
}

/** Bounded-concurrency helper re-exported for UI callers that batch service calls. */
export { mapWithConcurrency };
