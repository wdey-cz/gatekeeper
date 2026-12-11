import { isStaticSuite, resolveSuite, TestManagementError, validateSuiteName, type SuiteHierarchy, type SuiteNode } from '../../../utils/ado/testManagement';
import type { Analysis } from '../schemas/analysis';
import type { WorkingCase } from './workspace';

export interface DestinationRequest {
  /** Existing static suite (ID or full path) chosen by the user. */
  suite?: number | string;
  /** Proposed new static suite name; created under `parentSuite` (default: the application suite). */
  newSuiteName?: string;
  parentSuite?: number | string;
  /** Explicit configuration IDs; default is to inherit valid suite defaults. */
  configurationIds?: number[];
}

export interface Destination {
  organization: string;
  project: string;
  planId: number;
  planName: string;
  rootSuiteId: number | null;
  application: string | null;
  parentSuite: { id: number; path: string } | null;
  mode: 'existing' | 'new';
  suite: { id: number; path: string } | null;
  proposedSuite: { name: string; parentId: number; parentPath: string } | null;
  source: 'override' | 'analysis-candidate' | 'functional-area' | 'proposed-from-functional-area' | 'unresolved';
  rationale: string;
  configuration: { mode: 'inherit' | 'explicit'; ids: number[] };
  blockers: string[];
  warnings: string[];
}

const lc = (s: string | null | undefined): string => (s ?? '').trim().toLowerCase();

function descendants(h: SuiteHierarchy, id: number): SuiteNode[] {
  const out: SuiteNode[] = [];
  const stack = [id];
  while (stack.length) {
    // Pop once per iteration. (Popping inside the `find` callback discarded the stack after the first comparison, so
    // only a suite at the start of the list had any descendants.)
    const next = stack.pop();
    const cur = h.suites.find((s) => s.id === next);
    if (!cur) continue;
    for (const child of cur.childIds) { const c = h.suites.find((s) => s.id === child); if (c) { out.push(c); stack.push(c.id); } }
  }
  return out;
}

/** "Orion - Research" -> "Research"; null when absent. */
export function functionalTerm(functionalArea: string | null, application: string | null): string | null {
  if (!functionalArea) return null;
  const fa = functionalArea.trim();
  const prefix = application ? new RegExp(`^${application.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*[-:>]\\s*`, 'i') : null;
  const term = prefix ? fa.replace(prefix, '') : fa;
  return term.trim() || null;
}

function mostCommonFunctionalArea(cases: readonly WorkingCase[]): string | null {
  const counts = new Map<string, number>();
  for (const c of cases) if (c.case.functionalArea) counts.set(c.case.functionalArea, (counts.get(c.case.functionalArea) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
}

/**
 * Resolves the publication destination against the live hierarchy: application suite from the story's
 * product, suggested suite from the analysis candidates or functional area, or a proposed new static
 * suite. Nothing is hard-coded; overrides must stay inside the configured plan.
 */
export function resolveDestination(input: {
  hierarchy: SuiteHierarchy;
  organization: string;
  project: string;
  application: string | null;
  /**
   * Milestone R.5: the work item field that carries the product, from the selected project profile
   * (SM1: Custom.Product, so its message is unchanged). Only the message text uses it.
   */
  productField: string;
  analysis: Analysis;
  cases: readonly WorkingCase[];
  request: DestinationRequest;
  /**
   * The run's selected static parent suite (the destination the person confirmed). When given it replaces the
   * application-suite derivation: it is the parent of any new suite, and an explicitly chosen suite or parent must
   * be that suite or one of its descendants.
   */
  selectedParent?: { suiteId: number };
}): Destination {
  const h = input.hierarchy;
  const blockers: string[] = [];
  const warnings: string[] = [];
  const root = h.suites.find((s) => s.id === h.plan.rootSuiteId) ?? h.suites.find((s) => s.parentId === null) ?? null;
  const base = {
    organization: input.organization, project: input.project, planId: h.plan.id, planName: h.plan.name, rootSuiteId: root?.id ?? null,
    application: input.application,
    configuration: { mode: input.request.configurationIds?.length ? 'explicit' as const : 'inherit' as const, ids: input.request.configurationIds ?? [] },
  };
  const selectedNode = input.selectedParent ? h.suites.find((s) => s.id === input.selectedParent!.suiteId) ?? null : null;
  if (input.selectedParent) {
    if (!selectedNode) blockers.push(`The selected parent suite ${input.selectedParent.suiteId} does not exist in the plan.`);
    else if (!isStaticSuite(selectedNode.suiteType)) blockers.push(`The selected parent suite ${selectedNode.id} (${selectedNode.path}) is a ${selectedNode.suiteType}; only a static suite can be the parent.`);
  }
  const appSuite = input.selectedParent
    ? (selectedNode && isStaticSuite(selectedNode.suiteType) ? selectedNode : null)
    : root && input.application
      ? h.suites.find((s) => s.parentId === root.id && isStaticSuite(s.suiteType) && lc(s.name) === lc(input.application)) ?? null
      : null;
  if (!input.selectedParent) {
    if (!input.application) warnings.push(`The story has no product (${input.productField}); the application suite cannot be derived.`);
    else if (!appSuite) warnings.push(`No static suite named "${input.application}" directly under the root suite; the application suite could not be derived.`);
  }
  const parentSuite = appSuite ? { id: appSuite.id, path: appSuite.path } : null;
  const inScope = (s: SuiteNode): boolean => !input.selectedParent || (appSuite !== null && (s.id === appSuite.id || descendants(h, appSuite.id).some((d) => d.id === s.id)));
  const result = (d: Omit<Destination, keyof typeof base | 'parentSuite' | 'blockers' | 'warnings'>): Destination => ({ ...base, parentSuite, ...d, blockers, warnings });
  const resolve = (ref: number | string, what: string): SuiteNode | null => {
    try { return resolveSuite(h, ref); } catch (error) {
      if (error instanceof TestManagementError) { blockers.push(`${what}: ${error.message}`); return null; }
      throw error;
    }
  };

  // Manual overrides (validated, never trusted).
  if (input.request.suite !== undefined && input.request.newSuiteName !== undefined) {
    blockers.push('Choose either an existing suite or a new suite name, not both.');
    return result({ mode: 'existing', suite: null, proposedSuite: null, source: 'override', rationale: 'conflicting overrides' });
  }
  if (input.request.suite !== undefined) {
    const s = resolve(input.request.suite, 'Destination suite');
    if (s && !isStaticSuite(s.suiteType)) blockers.push(`Suite ${s.id} (${s.path}) is a ${s.suiteType}; cases can only be published to a static suite.`);
    if (s && !inScope(s)) blockers.push(`Suite ${s.id} (${s.path}) is outside the selected parent suite ${parentSuite?.id ?? input.selectedParent?.suiteId}; choose the selected suite or one of its child suites.`);
    if (s && parentSuite && !s.path.startsWith(`${parentSuite.path}`)) warnings.push(`Suite ${s.path} is outside the application suite ${parentSuite.path}.`);
    return result({ mode: 'existing', suite: s ? { id: s.id, path: s.path } : null, proposedSuite: null, source: 'override', rationale: 'suite selected explicitly' });
  }
  if (input.request.newSuiteName !== undefined) {
    let name = '';
    try { name = validateSuiteName(input.request.newSuiteName); } catch (error) { blockers.push((error as Error).message); }
    const parent = input.request.parentSuite !== undefined ? resolve(input.request.parentSuite, 'Parent suite') : (appSuite ?? null);
    if (!parent) { if (input.request.parentSuite === undefined) blockers.push('No parent suite: give --parent, because the application suite could not be derived.'); }
    else if (!isStaticSuite(parent.suiteType)) blockers.push(`Parent suite ${parent.id} (${parent.path}) is a ${parent.suiteType}; a static suite can only be created under a static suite.`);
    else if (!inScope(parent)) blockers.push(`Parent suite ${parent.id} (${parent.path}) is outside the selected parent suite ${parentSuite?.id ?? input.selectedParent?.suiteId}; a new suite is created only under the selected suite or one of its child suites.`);
    const existing = parent ? h.suites.find((s) => s.parentId === parent.id && lc(s.name) === lc(name)) : undefined;
    if (existing) {
      if (!isStaticSuite(existing.suiteType)) blockers.push(`A ${existing.suiteType} named "${existing.name}" already exists under ${parent!.path}.`);
      warnings.push(`A suite named "${existing.name}" already exists under ${parent!.path} (id ${existing.id}); it will be reused instead of creating a duplicate.`);
      return result({ mode: 'existing', suite: { id: existing.id, path: existing.path }, proposedSuite: null, source: 'override', rationale: 'requested new suite already exists' });
    }
    return result({ mode: 'new', suite: null, proposedSuite: parent ? { name, parentId: parent.id, parentPath: parent.path } : null, source: 'override', rationale: 'new static suite requested explicitly' });
  }

  // Default: reuse an existing static suite derived from the analysis or the functional area.
  if (!appSuite) {
    blockers.push('The destination could not be derived; select one with --suite <id> or --new-suite "<name>" --parent <id>.');
    return result({ mode: 'existing', suite: null, proposedSuite: null, source: 'unresolved', rationale: 'no application suite' });
  }
  const inApp = descendants(h, appSuite.id).filter((s) => isStaticSuite(s.suiteType));
  const ranked = [...input.analysis.suiteCandidates].sort((a, b) => ['high', 'medium', 'low'].indexOf(a.confidence) - ['high', 'medium', 'low'].indexOf(b.confidence));
  for (const cand of ranked) {
    const s = inApp.find((x) => x.id === cand.suiteId);
    if (s) return result({ mode: 'existing', suite: { id: s.id, path: s.path }, proposedSuite: null, source: 'analysis-candidate', rationale: `analysis candidate (${cand.confidence} confidence), verified live as a static suite under ${appSuite.path}` });
  }
  const term = functionalTerm(mostCommonFunctionalArea(input.cases), input.application);
  if (term) {
    const matches = inApp.filter((s) => lc(s.name) === lc(term) || lc(s.name).startsWith(`${lc(term)} `) || lc(s.name).startsWith(lc(term)));
    if (matches.length === 1) return result({ mode: 'existing', suite: { id: matches[0].id, path: matches[0].path }, proposedSuite: null, source: 'functional-area', rationale: `the only static suite under ${appSuite.path} matching functional area "${term}"` });
    if (matches.length > 1) warnings.push(`Several suites match functional area "${term}": ${matches.map((m) => `${m.id} ${m.path}`).join('; ')}. Select one with --suite.`);
    if (matches.length > 1) {
      blockers.push('The destination suite is ambiguous.');
      return result({ mode: 'existing', suite: null, proposedSuite: null, source: 'unresolved', rationale: 'ambiguous functional area match' });
    }
    return result({ mode: 'new', suite: null, proposedSuite: { name: term, parentId: appSuite.id, parentPath: appSuite.path }, source: 'proposed-from-functional-area', rationale: `no static suite under ${appSuite.path} matches functional area "${term}"` });
  }
  blockers.push('No functional area or suite candidate is available; select the destination with --suite or --new-suite.');
  return result({ mode: 'existing', suite: null, proposedSuite: null, source: 'unresolved', rationale: 'no candidate' });
}
