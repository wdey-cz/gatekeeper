import { hashOf } from '../publish/store';
import type { WorkingCase, Workspace } from '../publish/workspace';
import { PLACEHOLDER, SENSITIVE_PATTERNS } from '../validation/testDesign';
import type { EnvironmentKey } from '../browser/environments';
import { applicationOf, type ProjectContext } from '../../projects/context';
import type { TrustedProjectPolicy } from '../../../projects/types';
import { AVAILABLE_CAPABILITIES, UNAVAILABLE_CAPABILITIES } from './knowledge';
import {
  READ_ONLY_KINDS, WRITE_KINDS,
  type ActionKind, type ActionStatus, type Application, type ApprovalBinding, type ApprovalRecord, type Capability, type CaseStatus,
  type DataProtection, type DataWriteClassification, type EntryDraft, type ExecutionApprovals, type ExecutionPlan, type ExecutionPlanIssue,
  type Feasibility, type Identifiability, type PlanCaseEntry, type PlannedAction, type PlannedAssertion, type PlannedData, type PlannerCase, type Risk, type WriteClass,
} from './schema';

/**
 * Deterministic, trusted post-processing of planner output and human edits, the data protection gate,
 * and the evaluation of approvals against the current plan, workspace and environment. Model claims
 * are inputs only: identifiers, write classes, explicit-approval requirements, risk floors, feasibility
 * limits and the data gate are decided here.
 */

const RISK_ORDER: Risk[] = ['Low', 'Medium', 'High', 'Critical'];
const maxRisk = (...r: Risk[]): Risk => RISK_ORDER[Math.max(0, ...r.map((x) => RISK_ORDER.indexOf(x)))];
const EXPOSURE_ORDER: Identifiability[] = ['none', 'possible', 'likely'];
const maxExposure = (a: Identifiability, b: Identifiability): Identifiability => {
  if (a === 'unknown' || b === 'unknown') return a === 'likely' || b === 'likely' ? 'likely' : 'unknown';
  return EXPOSURE_ORDER[Math.max(EXPOSURE_ORDER.indexOf(a), EXPOSURE_ORDER.indexOf(b))];
};

/** Risk floor per action kind (a model may raise, never lower it). */
export const KIND_RISK: Record<ActionKind, Risk> = {
  Navigation: 'Low', Read: 'Low', TransientInput: 'Low', Create: 'High', Update: 'High', StateChange: 'High', Delete: 'Critical', Unknown: 'High',
};
const WRITE_CLASS: Record<ActionKind, WriteClass> = {
  Navigation: 'none', Read: 'none', TransientInput: 'transient', Create: 'persistent', Update: 'persistent', StateChange: 'persistent', Delete: 'destructive', Unknown: 'unknown',
};

/**
 * Words in a read-only action that suggest it may save or change something. Conservative: a person must
 * assess the classification. Typing into a search box or a filter is not a write, and neither is every
 * HTTP POST (Compass loads its work list by POST); only the business effect counts.
 */
export const WRITE_HINT = /\b(save|submit|create|delete|remove|add|update|edit|modify|approve|reject|assign|complete|finali[sz]e|send|upload|archive|cancel|discard|publish|confirm|start review)\b/i;

const norm = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const pad = (n: number): string => String(n).padStart(2, '0');

/** The application of a case from its product, by the project's aliases (Milestone R.4; SM1: /orion/i, /compass/i). */
export function guessApplication(product: string | null | undefined, project: ProjectContext): Application {
  return applicationOf(project, product);
}

/** True when an application ID is one of the project's applications (never other, unknown or another project's). */
export const knownApplication = (project: ProjectContext, application: string): boolean => project.applications.some((a) => a.id === application);

/** Content hash of an entry: everything except approval mirrors and bookkeeping. */
export function entryHash(e: PlanCaseEntry): string {
  const { approval: _a, revision: _r, updatedAt: _u, updatedBy: _b, origin: _o, excluded: _x, ...rest } = e;
  return hashOf({ ...rest, actions: rest.actions.map(({ approval: _p, ...a }) => a) });
}
export function actionHash(a: PlannedAction): string {
  const { approval: _p, ...rest } = a;
  return hashOf(rest);
}
export const dataScopeOf = (e: PlanCaseEntry) => e.requiredData.map((d) => ({ name: d.name, source: d.source, identifiability: d.identifiability }));
const dataScopeHash = (e: PlanCaseEntry): string => hashOf(e.requiredData.map((d) => ({ name: d.name, source: d.source, identifiability: d.identifiability, value: d.value, confirmed: d.confirmation !== null })));
const intended = (actions: PlannedAction[]) => actions.map((a) => ({ actionId: a.actionId, kind: a.kind, description: a.description }));
const caseSideEffects = (e: PlanCaseEntry): string[] => [...new Set([...e.sideEffects, ...e.actions.flatMap((a) => a.sideEffects)])].sort();

/** The binding an approval of this case (or one of its actions) must match now. */
export function currentBinding(plan: ExecutionPlan, e: PlanCaseEntry, action: PlannedAction | null): ApprovalBinding {
  const actions = action ? [action] : e.actions;
  return {
    executionId: plan.executionId, planRevision: plan.revision, entryRevision: e.revision, entryHash: entryHash(e), actionHash: action ? actionHash(action) : null,
    testCaseRevision: e.testCase.revision, testCaseContentHash: e.testCase.contentHash, environment: plan.environment, browserChannel: plan.browserChannel,
    dataScopeHash: dataScopeHash(e), dataScope: dataScopeOf(e), intendedActions: intended(actions), intendedActionsHash: hashOf(intended(actions)),
    approvedSideEffects: action ? [...action.sideEffects].sort() : caseSideEffects(e),
    dataPolicyVersion: plan.dataPolicy?.version ?? null,
    // Milestone R.4: new plans bind their project; historical plans have none and keep their original binding.
    ...(plan.project !== undefined ? { project: plan.project } : {}),
    // R.8B-B1: plans with supplementary resources bind their frozen resource context; earlier plans have none.
    ...(plan.resourceContext !== undefined ? { resourceContextSha256: plan.resourceContext.digest } : {}),
  };
}

/** Why a recorded approval no longer matches (null = still valid). The plan revision itself is recorded, not compared. */
export function bindingMismatch(recorded: ApprovalBinding, now: ApprovalBinding): string | null {
  if (recorded.executionId !== now.executionId) return 'different execution plan';
  if ((recorded.project ?? null) !== (now.project ?? null)) return `project changed (${recorded.project ?? 'historical SM1'} -> ${now.project ?? 'historical SM1'})`;
  if ((recorded.resourceContextSha256 ?? null) !== (now.resourceContextSha256 ?? null)) return 'supplementary resource context changed';
  if ((recorded.dataPolicyVersion ?? null) !== (now.dataPolicyVersion ?? null)) return `data policy changed (${recorded.dataPolicyVersion ?? 'before version 2'} -> ${now.dataPolicyVersion ?? 'none'})`;
  if (recorded.environment !== now.environment) return `environment changed (${recorded.environment} -> ${now.environment})`;
  if (recorded.browserChannel !== now.browserChannel) return 'browser channel changed';
  if (recorded.testCaseRevision !== now.testCaseRevision || recorded.testCaseContentHash !== now.testCaseContentHash) return `test case revision changed (${recorded.testCaseRevision} -> ${now.testCaseRevision})`;
  if (recorded.dataScopeHash !== now.dataScopeHash) return 'authorized test data scope changed';
  if (recorded.intendedActionsHash !== now.intendedActionsHash) return 'intended business actions changed';
  if (JSON.stringify(recorded.approvedSideEffects) !== JSON.stringify(now.approvedSideEffects)) return 'approved side effects changed';
  if (recorded.actionHash !== now.actionHash) return 'the approved action changed';
  if (recorded.entryRevision !== now.entryRevision || recorded.entryHash !== now.entryHash) return `plan entry changed (entry revision ${recorded.entryRevision} -> ${now.entryRevision})`;
  return null;
}

// ------------------------------------------------------------------ data protection gate

/** Data a test must never use: credentials and authentication material. */
export const CREDENTIAL_DATA = /\b(password|passcode|passphrase|credentials?|secret|access tokens?|auth(entication)? tokens?|bearer|cookies?|session (id|storage|key)|api key|personal access token|mfa code|otp|one[- ]time (code|password)|verification code)\b/i;
/** Actual employee information (not synthetic application records). */
export const EMPLOYEE_DATA = /\b(employee|staff|colleague|my|user'?s?|reviewer'?s?|account)\s+(personal\s+)?(name|e-?mail|phone|address|date of birth|dob|details|information|profile)\b/i;

/**
 * Sources a person may confirm as synthetic: supplied or proposed data. Records found in the application
 * need no confirmation, and ticket values follow SM1_ALLOW_TICKET_VALUES; neither can be confirmed here.
 */
export const CONFIRMABLE_SOURCES: readonly string[] = ['to-be-provided', 'synthetic-unconfirmed', 'confirmed-synthetic', 'unknown'];
/** True when the project owner declared all data supplied or proposed in this environment synthetic (SM1: Devtest only). */
export const suppliedDataSynthetic = (project: Pick<ProjectContext, 'policy'>, environment: string): boolean =>
  (project.policy.dataPolicy.suppliedDataSyntheticEnvironments ?? []).includes(environment) && project.policy.dataPolicy.syntheticEnvironments.includes(environment);
/** True for test data that may never be confirmed as synthetic (credentials, actual employee information). */
export const neverConfirmable = (d: { name: string; purpose: string }): boolean => CREDENTIAL_DATA.test(`${d.name} ${d.purpose}`) || EMPLOYEE_DATA.test(`${d.name} ${d.purpose}`);

/**
 * Data-scope assessment under data policy version 2 (Milestone 4B.2). Devtest and QAstage are
 * owner-confirmed synthetic-data environments, so synthetic patient and clinical records found through
 * the approved application may be inspected for an approved case; Orion and Compass are no longer
 * blocked because they show patient-like records. The four data sources keep their own rules:
 *   1. records found in the application (existing-environment-data): synthetic by the owner confirmation;
 *   2. synthetic data supplied by a person (confirmed-synthetic): only with that person's statement;
 *      proposed values that could identify someone (synthetic-unconfirmed, to-be-provided) need it too;
 *   3. values from ADO tickets (ticket-reference): follow SM1_ALLOW_TICKET_VALUES;
 *   4. employee and authentication information: never used.
 */
export function assessDataProtection(
  e: Pick<PlanCaseEntry, 'application' | 'phiExposure' | 'requiredData' | 'actions' | 'functionalArea' | 'preconditions'>,
  productHint: string | null, environment: EnvironmentKey, allowTicketValues: boolean, project: ProjectContext,
): DataProtection {
  // Milestone R.4: the environment record and its synthetic-data declaration come from the project's trusted
  // policy; an environment of another project, or one its policy does not declare synthetic, is Blocked.
  const pol = project.policy;
  const synthetic = pol.dataPolicy.syntheticEnvironments;
  const env = Object.prototype.hasOwnProperty.call(project.environmentPolicy, environment) && synthetic.includes(environment) ? project.environmentPolicy[environment] : undefined;
  const reasons: string[] = [];
  const controls = new Set<string>();
  let exposure: Identifiability = 'none';
  if (!env) {
    const labels = project.environments.filter((x) => x.synthetic).map((x) => x.displayName);
    return { status: 'Blocked', exposure: 'unknown', reasons: [`Environment ${environment} is not an owner-confirmed synthetic-data environment.`], requiredControls: [`an approved synthetic-data environment (${labels.join(' or ') || 'none is declared for this project'})`] };
  }
  reasons.push(`${env.label} is an owner-confirmed synthetic-data environment (data policy ${pol.dataPolicy.version}): ${pol.dataPolicy.syntheticRecordsNote}`);
  const known = knownApplication(project, e.application);
  const contextText = [e.functionalArea ?? '', ...e.preconditions, ...e.phiExposure.areas, ...e.actions.flatMap((a) => [a.description, a.target.area ?? '', a.target.element ?? ''])].join('\n');
  if (known || knownApplication(project, guessApplication(productHint, project)) || pol.dataPolicy.sensitiveContext.test(contextText)) {
    reasons.push(pol.dataPolicy.inspectionNote);
  }
  if (!known) {
    exposure = 'unknown';
    reasons.push(e.application === 'unknown' || e.application === 'other'
      ? `The application is ${e.application}, so the browser cannot be held to an approved application route.`
      : `The application ${e.application} is not an application of project ${project.id}, so the browser cannot be held to an approved application route.`);
    controls.add(`a known application (${project.applications.map((a) => a.displayName).join(' or ')}) with an approved route`);
  }
  const authText = [...e.preconditions, ...e.actions.map((a) => a.description)].join('\n');
  if (/\b(enter|type|fill|use)\b[^.\n]{0,40}\b(password|credentials?|mfa|one[- ]time code|token)\b/i.test(authText)) {
    reasons.push('The plan handles credentials or sign-in secrets; sign-in is a human checkpoint and is never automated.');
    controls.add('no credential handling by the agent (sign-in stays a human checkpoint)');
  }
  const declared = suppliedDataSynthetic(project, environment);
  for (const d of e.requiredData) {
    const text = `${d.name} ${d.purpose}`;
    if (CREDENTIAL_DATA.test(text)) {
      exposure = maxExposure(exposure, 'likely');
      reasons.push(`Test data "${d.name}" is authentication material; credentials, tokens and cookies are never used.`);
      controls.add('no employee or authentication information in test data');
      continue;
    }
    if (EMPLOYEE_DATA.test(text)) {
      exposure = maxExposure(exposure, 'likely');
      reasons.push(`Test data "${d.name}" is actual employee information, which the synthetic-data confirmation does not cover.`);
      controls.add('no employee or authentication information in test data');
      continue;
    }
    switch (d.source) {
      case 'existing-environment-data':
        reasons.push(`"${d.name}": synthetic records located through the approved application (source 1).`);
        break;
      case 'confirmed-synthetic':
        if (declared) reasons.push(`"${d.name}": supplied or proposed data in ${env.label}, synthetic by the owner declaration (no per-item confirmation).`);
        else if (d.confirmation) reasons.push(`"${d.name}": synthetic test data confirmed by ${d.confirmation.by} (source 2).`);
        else { reasons.push(`"${d.name}" is marked confirmed synthetic without a confirmation statement.`); controls.add('a confirmation statement from the person supplying synthetic test data'); }
        break;
      case 'ticket-reference':
        reasons.push(allowTicketValues
          ? `"${d.name}": a value from an ADO ticket (source 3); SM1_ALLOW_TICKET_VALUES=true allows it as authorized test data.`
          : `"${d.name}": a value from an ADO ticket (source 3); SM1_ALLOW_TICKET_VALUES is not true, so the session never receives the ticket value and must locate equivalent synthetic data in the application.`);
        break;
      default:
        if (d.identifiability === 'none') { reasons.push(`"${d.name}": ${d.source}, not identifying.`); break; }
        if (declared) { reasons.push(`"${d.name}": supplied or proposed data in ${env.label}, synthetic by the owner declaration (no per-item confirmation).`); break; }
        exposure = maxExposure(exposure, d.identifiability);
        reasons.push(`"${d.name}" (${d.source}, identifiability ${d.identifiability}) is supplied or proposed data, not a record of the application; a person must confirm it is synthetic.`);
        controls.add('confirmed synthetic test data (a person confirms values that are supplied or proposed for the test)');
    }
  }
  return { status: controls.size ? 'Blocked' : 'Cleared', exposure, reasons, requiredControls: [...controls] };
}

/** True when a plan was assessed under the current data policy of its project's trusted policy (default: SM1). */
export const policyCurrent = (plan: ExecutionPlan, policy: TrustedProjectPolicy): boolean => plan.dataPolicy?.version === policy.dataPolicy.version;

// ------------------------------------------------------------------ building entries

export interface BuildContext {
  wc: WorkingCase;
  ado: PlanCaseEntry['ado'];
  prior: PlanCaseEntry | null;
  origin: PlanCaseEntry['origin'];
  actor: string;
  at: string;
  knownCaseIds: Set<string>;
  knownIds: Set<string>;
  allowTicketValues: boolean;
  /** Human edits may confirm synthetic data (with a statement); planner output never can. */
  human: boolean;
  /** The plan's environment (an owner-confirmed synthetic-data environment). */
  environment: EnvironmentKey;
  /** Milestone R.4: the project the plan belongs to (applications, environments, data policy). */
  project: ProjectContext;
}

type DraftAction = EntryDraft['actions'][number] | (PlannerCase['actions'][number] & { actionId?: string });
type DraftAssertion = EntryDraft['assertions'][number] | (PlannerCase['assertions'][number] & { assertionId?: string });

export function buildEntry(draft: PlannerCase | EntryDraft, ctx: BuildContext): { entry: PlanCaseEntry; issues: ExecutionPlanIssue[] } {
  const id = ctx.wc.localCaseId;
  const issues: ExecutionPlanIssue[] = [];
  const err = (path: string, message: string) => issues.push({ severity: 'error', localCaseId: id, path, message });
  const warn = (path: string, message: string) => issues.push({ severity: 'warning', localCaseId: id, path, message });
  const steps = ctx.wc.case.steps.length;
  const prior = ctx.prior;

  // Stable action identifiers: explicit IDs of existing actions are kept; on regeneration an action with the
  // same step, kind and description keeps its ID; everything else gets a new, never reused number.
  let nextA = prior?.nextActionNumber ?? 1;
  const priorById = new Map((prior?.actions ?? []).map((a) => [a.actionId, a]));
  const used = new Set<string>();
  const ids = (draft.actions as DraftAction[]).map((a) => {
    if (a.actionId && priorById.has(a.actionId) && !used.has(a.actionId)) { used.add(a.actionId); return a.actionId; }
    if (a.actionId) warn(`actions`, `Unknown action ID ${a.actionId}; a new ID was assigned.`);
    const match = (prior?.actions ?? []).find((p) => !used.has(p.actionId) && p.sourceStep === a.sourceStep && p.kind === a.kind && norm(p.description) === norm(a.description));
    if (match) { used.add(match.actionId); return match.actionId; }
    const nid = `${id}-A${pad(nextA++)}`;
    used.add(nid);
    return nid;
  });
  const ordinalToId = (n: number): string | undefined => ids[n - 1];

  const dataNames = new Set(draft.requiredData.map((d) => d.name));
  if (dataNames.size !== draft.requiredData.length) err('requiredData', 'Test data names must be unique.');
  const requiredData: PlannedData[] = draft.requiredData.map((d, j) => {
    let source = d.source;
    let value = d.value;
    let confirmation: PlannedData['confirmation'] = null;
    if (value !== null && !PLACEHOLDER.test(value.trim())) { warn(`requiredData[${j}]`, `"${d.name}" had a literal value; only a <placeholder> is kept in a plan, so it was removed.`); value = null; }
    if (source === 'confirmed-synthetic') {
      const previous = prior?.requiredData.find((p) => p.name === d.name && p.source === 'confirmed-synthetic' && p.confirmation && p.value === value);
      const statement = ctx.human ? (draft as EntryDraft).dataConfirmations?.[d.name]?.trim() : undefined;
      // An unchanged confirmation keeps its original author and time; a new statement is recorded for this person.
      if (previous && (!statement || statement === previous.confirmation!.statement)) confirmation = previous.confirmation;
      else if (statement) confirmation = { by: ctx.actor, at: ctx.at, statement };
      else {
        if (ctx.human) err(`requiredData[${j}]`, `Confirming "${d.name}" as synthetic needs a confirmation statement from you (who prepared it and how it is known to be synthetic).`);
        else warn(`requiredData[${j}]`, `The planner marked "${d.name}" confirmed synthetic; only a person can confirm that, so it is recorded as unconfirmed.`);
        source = 'synthetic-unconfirmed';
      }
    }
    return { ...d, source, value, confirmation };
  });

  const actions: PlannedAction[] = (draft.actions as DraftAction[]).map((a, i) => {
    const actionId = ids[i];
    const where = `actions[${i}] ${actionId}`;
    if (a.sourceStep !== null && (a.sourceStep < 1 || a.sourceStep > steps)) err(where, `sourceStep ${a.sourceStep} is not a step of ${id} (it has ${steps}).`);
    for (const ref of a.dataRefs) if (!dataNames.has(ref)) err(where, `Unknown test data "${ref}".`);
    const dependsOn = a.dependsOn.map((dep) => {
      const depId = typeof dep === 'number' ? ordinalToId(dep) : dep;
      const idx = depId ? ids.indexOf(depId) : -1;
      if (!depId || idx < 0) { err(where, `Unknown dependency ${dep}.`); return null; }
      if (idx >= i) { err(where, `Dependency ${depId} is not an earlier action.`); return null; }
      return depId;
    }).filter((x): x is string => x !== null);
    const reasons: string[] = [];
    if (a.kind === 'Unknown') reasons.push('The side effects of this action are unknown.');
    if (READ_ONLY_KINDS.includes(a.kind) && a.persistentWrite) reasons.push(`Classified ${a.kind}, but the planner says it saves or changes data.`);
    if (READ_ONLY_KINDS.includes(a.kind) && WRITE_HINT.test(a.description)) reasons.push(`Classified ${a.kind}, but the description ("${WRITE_HINT.exec(a.description)?.[0]}") suggests it may save or change something.`);
    if (a.kind === 'Delete' || WRITE_KINDS.includes(a.kind)) if (a.sideEffects.length === 0) err(where, `A ${a.kind} action must list its business side effects before it can be approved.`);
    const previous = priorById.get(actionId);
    // An assessment stays valid only while the assessed action is unchanged.
    const keep = previous?.assessment && previous.kind === a.kind && norm(previous.description) === norm(a.description) && previous.persistentWrite === a.persistentWrite ? previous.assessment : null;
    const explicit = WRITE_KINDS.includes(a.kind) || a.kind === 'Delete' || a.isCleanup;
    return {
      ...a, actionId, ordinal: i + 1, dependsOn, writeClass: WRITE_CLASS[a.kind], requiresExplicitApproval: explicit, deniedByDefault: a.kind === 'Delete',
      risk: KIND_RISK[a.kind], needsAssessment: reasons.length > 0 && keep === null, assessmentReasons: reasons, assessment: keep,
      approval: { status: 'Pending', approvalId: null, at: null },
    } as PlannedAction;
  });

  let nextV = prior?.nextAssertionNumber ?? 1;
  const priorAssertions = new Set((prior?.assertions ?? []).map((v) => v.assertionId));
  const assertions: PlannedAssertion[] = (draft.assertions as DraftAssertion[]).map((v, i) => {
    const where = `assertions[${i}]`;
    const after = typeof v.afterAction === 'number' ? ordinalToId(v.afterAction) : v.afterAction;
    if (!after || !ids.includes(after)) err(where, `Assertion refers to unknown action ${v.afterAction}.`);
    if (v.sourceStep !== null && (v.sourceStep < 1 || v.sourceStep > steps)) err(where, `sourceStep ${v.sourceStep} is not a step of ${id}.`);
    const assertionId = v.assertionId && priorAssertions.has(v.assertionId) ? v.assertionId : `${id}-V${pad(nextV++)}`;
    const { afterAction: _x, assertionId: _y, ...rest } = v as DraftAssertion & { assertionId?: string };
    return { ...rest, assertionId, afterActionId: after && ids.includes(after) ? after : null } as PlannedAssertion;
  });
  if (actions.length > 0 && assertions.length === 0) err('assertions', 'The plan has actions but no expected assertions.');
  const expectedSteps = ctx.wc.case.steps.map((s, i) => ({ i: i + 1, s })).filter((x) => x.s.expectedResult.trim() !== '');
  for (const x of expectedSteps) if (!assertions.some((v) => v.sourceStep === x.i)) warn('assertions', `Step ${x.i} has an expected result but no assertion refers to it.`);

  for (const dep of draft.dependsOnCases) if (dep === id || !ctx.knownCaseIds.has(dep)) err('dependsOnCases', `Unknown or self case dependency ${dep}.`);

  // Feasibility limits from the capabilities that exist (Milestone 4A).
  const required = [...new Set(actions.flatMap((a) => a.capabilities))].sort() as Capability[];
  const unavailable = required.filter((c) => !AVAILABLE_CAPABILITIES.includes(c));
  let feasibility: Feasibility = draft.feasibility;
  let explanation = draft.feasibilityExplanation.trim();
  const missing = unavailable.filter((c) => c !== 'manual-step');
  if (missing.length && feasibility === 'Automatable') {
    feasibility = 'PartiallyAutomatable';
    explanation = `${explanation ? `${explanation} ` : ''}Limited by available capabilities: ${missing.map((c) => `${c} (${UNAVAILABLE_CAPABILITIES[c]})`).join('; ')}.`;
  }
  if ((unavailable.includes('manual-step') || actions.some((a) => a.automation === 'RequiresManualIntervention')) && (feasibility === 'Automatable' || feasibility === 'PartiallyAutomatable')) {
    feasibility = 'RequiresManualIntervention';
    explanation = `${explanation ? `${explanation} ` : ''}At least one step needs a person.`;
  }
  if (feasibility === 'Automatable' && actions.some((a) => a.automation !== 'Automatable')) {
    feasibility = 'PartiallyAutomatable';
    explanation = `${explanation ? `${explanation} ` : ''}Not every action is automatable: ${actions.filter((a) => a.automation !== 'Automatable').map((a) => `${a.actionId} (${a.automation})`).join(', ')}.`;
  }
  if (actions.length === 0 && feasibility !== 'NotAutomatable') { err('actions', 'No browser actions were planned.'); feasibility = 'Unknown'; }
  if (feasibility !== 'Automatable' && explanation.length < 10) err('feasibilityExplanation', `Feasibility is ${feasibility}; a meaningful explanation is required.`);

  const kinds = [...new Set(actions.map((a) => a.kind))];
  const unassessedUnknown = actions.some((a) => a.kind === 'Unknown');
  const classification: DataWriteClassification = kinds.includes('Delete') ? 'Destructive' : unassessedUnknown ? 'Unknown'
    : kinds.some((k) => WRITE_KINDS.includes(k)) ? 'PersistentWrite' : kinds.includes('TransientInput') ? 'TransientOnly' : 'ReadOnly';
  const risk = maxRisk(draft.risk, ...actions.map((a) => a.risk));
  const writesWithEffects = actions.filter((a) => a.requiresExplicitApproval).flatMap((a) => a.sideEffects);
  const sideEffects = draft.sideEffects.length ? draft.sideEffects : [...new Set(writesWithEffects)];
  const guessed = guessApplication(ctx.wc.case.product, ctx.project);
  if (guessed !== 'other' && guessed !== 'unknown' && draft.application !== guessed) warn('application', `The plan targets ${draft.application}, but the test case product is "${ctx.wc.case.product}".`);
  if (draft.application !== 'other' && draft.application !== 'unknown' && !knownApplication(ctx.project, draft.application)) err('application', `"${draft.application}" is not an application of project ${ctx.project.id}; it can never be executed.`);

  const entry: PlanCaseEntry = {
    localCaseId: id, title: ctx.wc.case.title,
    testCase: { revision: ctx.wc.revision, contentHash: ctx.wc.contentHash, state: ctx.wc.state, approvedBy: ctx.wc.approval?.by ?? null, approvedAt: ctx.wc.approval?.at ?? null },
    ado: ctx.ado, application: draft.application, functionalArea: draft.functionalArea, preconditions: draft.preconditions, requiredData,
    feasibility, feasibilityExplanation: explanation, actions, assertions, dependsOnCases: draft.dependsOnCases, cleanupRequirements: draft.cleanupRequirements,
    dataWrite: { classification, kinds }, risk, riskRationale: draft.riskRationale, sideEffects,
    capabilities: { required, unavailable }, phiExposure: draft.phiExposure,
    dataProtection: { status: 'Blocked', exposure: 'unknown', reasons: [], requiredControls: [] },
    limitations: draft.limitations, blockers: draft.blockers,
    nextActionNumber: nextA, nextAssertionNumber: nextV, origin: ctx.origin, revision: (prior?.revision ?? 0) + 1, updatedAt: ctx.at, updatedBy: ctx.actor,
    excluded: prior?.excluded ?? null, approval: { status: 'Pending', approvalId: null, at: null },
  };
  entry.dataProtection = assessDataProtection(entry, ctx.wc.case.product, ctx.environment, ctx.allowTicketValues, ctx.project);
  issues.push(...scanSensitive(entry, ctx));
  return { entry, issues };
}

/** Placeholder entry for a selected case the planner did not return. */
export function placeholderEntry(ctx: BuildContext, reason: string): { entry: PlanCaseEntry; issues: ExecutionPlanIssue[] } {
  const draft: PlannerCase = {
    localCaseId: ctx.wc.localCaseId, application: guessApplication(ctx.wc.case.product, ctx.project), functionalArea: ctx.wc.case.functionalArea, preconditions: ctx.wc.case.preconditions,
    requiredData: [], feasibility: 'Unknown', feasibilityExplanation: reason, actions: [], assertions: [], dependsOnCases: [], cleanupRequirements: [],
    risk: 'Medium', riskRationale: 'Not planned.', sideEffects: [], phiExposure: { level: 'unknown', areas: [], rationale: 'Not planned.' }, limitations: [], blockers: [reason],
  };
  const r = buildEntry(draft, { ...ctx, origin: 'placeholder' });
  return { entry: r.entry, issues: r.issues.filter((i) => i.path !== 'actions') };
}

/**
 * The same sensitive-data rules as generated cases. Numbers are never refused for their length (owner decision
 * 2026-12-12): identifiers from the approved cases stay exactly as written in actions, assertions and preconditions.
 */
function scanSensitive(e: PlanCaseEntry, _ctx: Pick<BuildContext, 'knownIds' | 'allowTicketValues'>): ExecutionPlanIssue[] {
  const text = [
    e.functionalArea ?? '', ...e.preconditions, e.feasibilityExplanation, e.riskRationale, ...e.sideEffects, ...e.cleanupRequirements, ...e.limitations, ...e.blockers,
    e.phiExposure.rationale, ...e.phiExposure.areas,
    ...e.requiredData.flatMap((d) => [d.name, d.purpose, d.value ?? '']),
    ...e.actions.flatMap((a) => [a.description, a.target.area ?? '', a.target.element ?? '', a.locatorStrategy ?? '', a.automationNote, a.classificationRationale, ...a.sideEffects]),
    ...e.assertions.flatMap((v) => [v.description, v.expected, v.oracle]),
  ].join('\n');
  const out: ExecutionPlanIssue[] = [];
  for (const { re, label } of SENSITIVE_PATTERNS) if (re.test(text)) out.push({ severity: 'error', localCaseId: e.localCaseId, path: 'text', message: `Possible sensitive data (${label}) in the plan text; use a placeholder.` });
  return out;
}

// ------------------------------------------------------------------ evaluation

export interface ActionEvaluation { status: ActionStatus; reasons: string[]; approvalId: string | null; requiresExplicitApproval: boolean; deniedByDefault: boolean }
export interface CaseEvaluation {
  status: CaseStatus;
  reasons: string[];
  blockers: string[];
  stale: string | null;
  approvalId: string | null;
  invalidated: Array<{ approvalId: string; reason: string }>;
  actions: Record<string, ActionEvaluation>;
  /** Pending read-only case without blockers: may be approved in bulk. */
  eligibleForReadOnlyApproval: boolean;
  /** Write, cleanup or destructive actions that still need their own approval. */
  explicitPending: string[];
}
export interface PlanCounts {
  total: number; automatable: number; partiallyAutomatable: number; manualIntervention: number; notAutomatable: number; unknownFeasibility: number;
  requiringWrites: number; unknownWrites: number; approved: number; blocked: number; excluded: number; pending: number; invalidated: number;
}
export interface PlanEvaluation { cases: Record<string, CaseEvaluation>; counts: PlanCounts }

/** Why the planned test case revision is no longer the approved one in the workspace (null = current). */
export function staleReason(e: PlanCaseEntry, ws: Workspace | null): string | null {
  const c = ws?.cases.find((x) => x.localCaseId === e.localCaseId);
  if (!c) return `${e.localCaseId} is no longer in the review workspace.`;
  if (c.revision !== e.testCase.revision || c.contentHash !== e.testCase.contentHash) return `${e.localCaseId} changed in the workspace (revision ${e.testCase.revision} -> ${c.revision}); regenerate this entry from the approved revision.`;
  if (!['Approved', 'Published'].includes(c.state)) return `${e.localCaseId} is ${c.state} in the workspace, no longer an approved test case.`;
  if (!c.approval || c.approval.contentHash !== c.contentHash || c.approval.caseRevision !== c.revision) return `${e.localCaseId}'s test case approval no longer matches its content.`;
  return null;
}

const active = (approvals: ExecutionApprovals, localCaseId: string, actionId: string | null): ApprovalRecord | null =>
  [...approvals.records].reverse().find((r) => r.state === 'active' && r.localCaseId === localCaseId && r.actionId === actionId) ?? null;

/** The most recent record for a case or action when it was invalidated (not revoked) and nothing replaced it. */
const lastInvalidated = (approvals: ExecutionApprovals, localCaseId: string, actionId: string | null): ApprovalRecord | null => {
  const last = [...approvals.records].reverse().find((r) => r.localCaseId === localCaseId && r.actionId === actionId);
  return last && last.state === 'invalidated' ? last : null;
};

export function evaluatePlan(plan: ExecutionPlan, approvals: ExecutionApprovals, ws: Workspace | null, policy: TrustedProjectPolicy): PlanEvaluation {
  const cases: Record<string, CaseEvaluation> = {};
  for (const e of plan.cases) {
    const invalidated: CaseEvaluation['invalidated'] = [];
    const caseRecord = active(approvals, e.localCaseId, null);
    if (e.excluded) {
      cases[e.localCaseId] = {
        status: 'Excluded', reasons: [`Excluded: ${e.excluded.reason}`], blockers: [], stale: null, approvalId: null, invalidated, explicitPending: [], eligibleForReadOnlyApproval: false,
        actions: Object.fromEntries(e.actions.map((a) => [a.actionId, { status: 'Excluded' as const, reasons: [], approvalId: null, requiresExplicitApproval: a.requiresExplicitApproval, deniedByDefault: a.deniedByDefault }])),
      };
      continue;
    }
    const stale = staleReason(e, ws);
    const blockers: string[] = [...e.blockers];
    if (stale) blockers.push(stale);
    if (!policyCurrent(plan, policy)) blockers.push(`Data policy: this plan's data scope was assessed under an earlier policy (before the owner confirmed that ${policy.dataPolicy.syntheticEnvironments.map((x) => policy.environments[x]?.label ?? x).join(' and ')} data is synthetic). Reassess the data policy (a new plan revision); approvals given before are invalidated.`);
    for (const i of plan.issues) if (i.localCaseId === e.localCaseId && i.severity === 'error') blockers.push(`Plan validation: ${i.message}`);
    if (e.dataProtection.status === 'Blocked') blockers.push(`Data protection: ${[...e.dataProtection.reasons, ...e.dataProtection.requiredControls.map((c) => `requires ${c}`)].join(' ')}`);
    if (e.feasibility === 'NotAutomatable') blockers.push(`Not automatable: ${e.feasibilityExplanation}`);
    if (e.feasibility === 'Unknown') blockers.push('Automation feasibility is unknown; it needs assessment.');
    for (const a of e.actions) if (a.needsAssessment) blockers.push(`${a.actionId} needs a classification assessment: ${a.assessmentReasons.join(' ')}`);

    const actions: Record<string, ActionEvaluation> = {};
    const explicitPending: string[] = [];
    for (const a of e.actions) {
      const base = { requiresExplicitApproval: a.requiresExplicitApproval, deniedByDefault: a.deniedByDefault };
      if (a.needsAssessment) { actions[a.actionId] = { ...base, status: 'NeedsAssessment', reasons: a.assessmentReasons, approvalId: null }; continue; }
      if (!a.requiresExplicitApproval) { actions[a.actionId] = { ...base, status: blockers.length ? 'Blocked' : 'Pending', reasons: ['Covered by the case approval (no data change).'], approvalId: null }; continue; }
      const rec = active(approvals, e.localCaseId, a.actionId);
      const mismatch = rec ? (blockers.length ? `case is blocked: ${blockers[0]}` : bindingMismatch(rec.binding, currentBinding(plan, e, a))) : null;
      if (rec && !mismatch) { actions[a.actionId] = { ...base, status: 'Approved', reasons: [], approvalId: rec.approvalId }; continue; }
      if (rec && mismatch) invalidated.push({ approvalId: rec.approvalId, reason: mismatch });
      explicitPending.push(a.actionId);
      const ended = rec ? null : lastInvalidated(approvals, e.localCaseId, a.actionId);
      actions[a.actionId] = {
        ...base, approvalId: null,
        status: blockers.length ? 'Blocked' : rec || ended ? 'Invalidated' : a.deniedByDefault ? 'Denied' : 'Pending',
        reasons: rec ? [`Approval ${rec.approvalId} is no longer valid: ${mismatch}`]
          : ended ? [`Approval ${ended.approvalId} was invalidated: ${ended.ended?.reason ?? 'no reason recorded'}`]
          : a.deniedByDefault ? ['Destructive action: denied unless an authorized reviewer explicitly enables it.'] : ['Needs its own explicit approval (application data change or cleanup).'],
      };
    }

    let status: CaseStatus = 'Pending';
    const reasons: string[] = [];
    let approvalId: string | null = null;
    if (blockers.length) {
      status = 'Blocked';
      reasons.push(...blockers);
      if (caseRecord) invalidated.push({ approvalId: caseRecord.approvalId, reason: `case is blocked: ${blockers[0]}` });
    } else if (caseRecord) {
      const mismatch = bindingMismatch(caseRecord.binding, currentBinding(plan, e, null)) ?? (explicitPending.length ? `actions ${explicitPending.join(', ')} are no longer approved` : null);
      if (mismatch) { status = 'Invalidated'; invalidated.push({ approvalId: caseRecord.approvalId, reason: mismatch }); reasons.push(`Approval ${caseRecord.approvalId} is no longer valid: ${mismatch}`); }
      else { status = 'Approved'; approvalId = caseRecord.approvalId; }
    } else if (invalidated.length) status = 'Invalidated';
    else {
      const ended = lastInvalidated(approvals, e.localCaseId, null);
      if (ended) { status = 'Invalidated'; reasons.push(`Approval ${ended.approvalId} was invalidated: ${ended.ended?.reason ?? 'no reason recorded'}`); }
    }
    if (status === 'Approved') for (const a of e.actions) if (!a.requiresExplicitApproval && actions[a.actionId].status === 'Pending') actions[a.actionId] = { ...actions[a.actionId], status: 'Approved', approvalId, reasons: [] };
    if (status !== 'Blocked' && explicitPending.length) reasons.push(`Explicit approval needed first for ${explicitPending.join(', ')}.`);
    const readOnly = e.dataWrite.classification === 'ReadOnly' || e.dataWrite.classification === 'TransientOnly';
    cases[e.localCaseId] = {
      status, reasons, blockers, stale, approvalId, invalidated, actions, explicitPending,
      eligibleForReadOnlyApproval: (status === 'Pending' || status === 'Invalidated') && readOnly && !e.actions.some((a) => a.requiresExplicitApproval),
    };
  }
  const list = plan.cases;
  const ev = (id: string) => cases[id];
  const counts: PlanCounts = {
    total: list.length,
    automatable: list.filter((e) => e.feasibility === 'Automatable').length,
    partiallyAutomatable: list.filter((e) => e.feasibility === 'PartiallyAutomatable').length,
    manualIntervention: list.filter((e) => e.feasibility === 'RequiresManualIntervention').length,
    notAutomatable: list.filter((e) => e.feasibility === 'NotAutomatable').length,
    unknownFeasibility: list.filter((e) => e.feasibility === 'Unknown').length,
    requiringWrites: list.filter((e) => e.dataWrite.classification === 'PersistentWrite' || e.dataWrite.classification === 'Destructive').length,
    unknownWrites: list.filter((e) => e.dataWrite.classification === 'Unknown').length,
    approved: list.filter((e) => ev(e.localCaseId).status === 'Approved').length,
    blocked: list.filter((e) => ev(e.localCaseId).status === 'Blocked').length,
    excluded: list.filter((e) => ev(e.localCaseId).status === 'Excluded').length,
    pending: list.filter((e) => ev(e.localCaseId).status === 'Pending').length,
    invalidated: list.filter((e) => ev(e.localCaseId).status === 'Invalidated').length,
  };
  return { cases, counts };
}
