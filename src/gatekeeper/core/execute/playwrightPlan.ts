import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { StoryStep } from '../browser/gateway';
import type { GatekeeperConfig } from '../config';
import { suppliedToken } from '../execution/supplied';
import { RegistryStore } from '../publish/registry';
import type { WorkingCase } from '../publish/workspace';
import { applicationKnowledge, promptProjectContext } from '../../projects/context';
import { storyStaleReason, type DataRequired, type ExecutionStoryService, type StoryView } from './executionStory';
import { executionKnowledge } from './projectKnowledge';
import { featureCaseFacts, featureFilesBlock } from './gherkin';
import { plainIdName, plainIdentifier, sharedValueGroups } from './executionStoryRun';
import { instructionValues, type PlannerAgentRunner } from './plannerAgent';
import { PlaywrightExecutionStore, processAlive } from './playwrightExecutionStore';
import { PlaywrightPlanOutput } from './schema';
import { Cancelled, PLAN_STEPS, StepFailure, safeMessage, stepStage, validateOutput, type PlanProgress, type PlaywrightPlanService } from './service';
import { ExecuteError } from './store';
import { DebugLog } from './debugLog';
import { parsePlanCases } from './playwrightGenerate';

/**
 * ExecutionPlaywrightPlanService (V2 Playwright workflow, Stage 2): "Save Plan" for one saved execution story.
 *
 * Everything the planner sees is assembled here from backend-owned sources: the saved execution story, the approved cases of the run (read
 * from the review workspace, never from a request) and the verified ADO IDs of the publication registry. Test data reaches the planner by
 * name, description and supplied status only; a supplied value never enters a prompt, `plan.md`, a log line or the state file (a value that
 * somehow appears in text is replaced by its data name). The guarded, read-only browser discovery is the run-level planner's own, shared through
 * `PlaywrightPlanService.discover`. The model's output is untrusted: it is validated against the approved cases, and the backend renders
 * `plan.md` itself, printing the original approved text verbatim. Only after that does the store write `plan.md` and the state, atomically.
 *
 * Only this service starts a planning operation, only through the store, so a second one for the same execution story is refused.
 */

export interface StoryIds { storyId: number; runId: string; executionId: string }

export interface ExecutionPlanDeps {
  now?: () => Date;
  /**
   * Which job of the story is queued or running (conservative: any run of the story): 'plan' (Save Plan), 'execute' (Execute) or false. A plain `true`
   * means a planning job. Save Plan and Execute exclude each other while either runs.
   */
  jobActive?: (storyId: number, runId: string) => boolean | 'plan' | 'execute';
  registry?: Pick<RegistryStore, 'read'>;
  /**
   * The backend's readiness for Execute (the orchestrator's check: story saved, plan verified, sign-in configured). Absent: Execute is not available.
   * It can only narrow what the store allows: Execute is never ready unless the plan verifies and nothing is running.
   */
  executeCheck?: (ids: StoryIds) => { ready: boolean; note: string | null };
  /**
   * The standalone Planner agent (Stage 1). When present, Save Plan launches that one agent instead of the gateway-fronted planner session; when
   * absent, behaviour is unchanged. The planner must offer `withSignedInProfile` (the trusted sign-in) for this path.
   */
  plannerAgent?: Pick<PlannerAgentRunner, 'run'>;
}

/** The refusal while a Save Plan or an Execute job of the story is queued or running: Save Plan and Execute exclude each other. */
export const activeJobMessage = (kind: 'plan' | 'execute'): string => (kind === 'execute' ? 'An Execute job for this story is still queued or running.' : 'A planning job for this story is still queued or running.');

export type RecoveryState = 'none' | 'will-recover' | 'blocked';

export interface ExecutionPlanView {
  status: string;
  revision: number;
  planSaved: boolean;
  /** SHA-256 and time of the saved plan; the text is `planMarkdown`, present only while it still matches its hash. */
  planSha256: string | null;
  planSavedAt: string | null;
  planMarkdown: string | null;
  testsGenerated: boolean;
  stale: boolean;
  busy: { operation: string; startedAt: string } | null;
  recovery: { state: RecoveryState; reason: string | null };
  canSavePlan: boolean;
  /** The plan exists, matches its hash and is not stale. */
  planVerified: boolean;
  /** Whether Execute may start, decided by the backend. The UI enables Execute only from this value. */
  executeReady: boolean;
  executeNote: string | null;
  lastError: { stage: string; message: string; at: string } | null;
  problems: string[];
  /** The explicit instructions the current plan was made with (the person's own words), or null. */
  instructions: string | null;
  /** Cases in the saved plan and how many it plans or skips (read back from plan.md by the plan parser), or null when no plan text is shown. */
  planCounts: { cases: number; planned: number; skipped: number } | null;
}

export interface SavePlanResult {
  status: 'succeeded' | 'failed' | 'cancelled';
  failure: { kind: string; message: string } | null;
  /** How many approved cases were planned and which were skipped (with the reason), on success. */
  planned?: number;
  skipped?: Array<{ caseId: string; reason: string }>;
}

const MIN_REDACT = 4;

/** Replaces every supplied value of four or more characters by its data name. Shorter values cannot be matched reliably and are not replaced. */
export function redactValues(text: string, values: ReadonlyArray<{ name: string; value: string }>): string {
  let out = text;
  for (const v of [...values].filter((x) => x.value.length >= MIN_REDACT).sort((a, b) => b.value.length - a.value.length)) out = out.split(v.value).join(`<${v.name}>`);
  return out;
}

function deepRedact<T>(value: T, values: ReadonlyArray<{ name: string; value: string }>): T {
  if (typeof value === 'string') return redactValues(value, values) as unknown as T;
  if (Array.isArray(value)) return value.map((v) => deepRedact(v, values)) as unknown as T;
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, deepRedact(v, values)])) as T;
  return value;
}

const oneLine = (s: string): string => s.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
/** The original text, unchanged apart from line endings; continuation lines are indented so they stay inside their list item. */
const verbatim = (s: string): string => s.replace(/\r\n?/g, '\n').replace(/\n/g, '\n   ');
const cell = (s: string, max = 160): string => oneLine(s).replace(/\|/g, '/').slice(0, max);

/** Stable ID of an original expected result: the local case and its 1-based step number. */
export const expectedResultId = (caseId: string, step: number): string => `${caseId}.S${step}`;

/** The one status line a case that cannot be planned carries in plan.md, read back by the generator. Never change its wording: stored plans contain it. */
export const SKIPPED_STATUS = 'Skipped — required test data unavailable';

/**
 * Cases that cannot be planned because the test data they need is unavailable, each with its reason (owner decision 2026-12-14: a missing or
 * ambiguous item skips that case, never the whole plan). A case is unavailable when a need it lists names no item of the execution story or names
 * more than one, or when the story itself lists the case under an item that has no supplied value (a withheld credential; a saved story has no
 * "missing" item). Data is required for a case only through the story's own mapping (`test_case_ids`), which the backend owns: a name the planner lists
 * that matches an item which does not list this case is not required for it, and the run still blocks any test that reads an item without a value (the
 * second line of defence). Nothing is guessed or filled in. Pure.
 */
export function unavailableData(o: PlaywrightPlanOutput, cases: readonly WorkingCase[], data: readonly DataRequired[]): Map<string, string> {
  const out = new Map<string, string>();
  const key = (s: string): string => s.trim().toLowerCase();
  for (const c of cases) {
    const reasons: string[] = [];
    const planned = o.cases.find((p) => p.localCaseId === c.localCaseId);
    for (const n of planned?.dataNeeds ?? []) {
      const hits = data.filter((d) => key(d.name) === key(n));
      if (hits.length === 0) reasons.push(`"${safeMessage(n, 60)}" is not test data of the execution story`);
      else if (hits.length > 1) reasons.push(`"${safeMessage(n, 60)}" matches more than one test data item`);
    }
    for (const d of data) if (d.test_case_ids.includes(c.localCaseId) && (d.status !== 'supplied' || !d.value)) reasons.push(`"${safeMessage(d.name, 60)}" has no supplied value`);
    if (reasons.length) out.set(c.localCaseId, `required test data unavailable: ${[...new Set(reasons)].slice(0, 5).join('; ')}`);
  }
  return out;
}

/** Checks beyond the run-level validation: every expected result of a planned case is referenced. Skipped cases are not checked. Pure. */
export function validateStoryPlan(o: PlaywrightPlanOutput, cases: readonly WorkingCase[]): string[] {
  const issues: string[] = [];
  for (const c of cases) {
    const planned = o.cases.find((p) => p.localCaseId === c.localCaseId);
    if (!planned) continue; // reported by the run-level validation
    const refs = new Set(planned.steps.map((s) => s.sourceStep).filter((n): n is number => n !== null));
    c.case.steps.forEach((step, i) => {
      if (step.expectedResult.trim() && !refs.has(i + 1)) issues.push(`${expectedResultId(c.localCaseId, i + 1)} has an expected result but no planned step references case step ${i + 1}`);
    });
  }
  return issues.slice(0, 20);
}

export interface RenderContext {
  storyId: number; runId: string; executionId: string; environment: string; project: string;
  cases: readonly WorkingCase[];
  adoIds: ReadonlyMap<string, number>;
  story: Pick<StoryView, 'execution_story'>;
  /** Cases that were not planned, with the reason. Printed with their original text and no automation steps. */
  skipped?: ReadonlyMap<string, string>;
}

/** The plan text, rendered by the backend. Deterministic. The original approved text is printed verbatim; the model contributes only its own sections. */
export function renderExecutionPlan(o: PlaywrightPlanOutput, c: RenderContext): string {
  const L: string[] = [];
  const list = (items: readonly string[]): void => { for (const i of items) L.push(`- ${oneLine(i)}`); };
  const skipped = c.skipped ?? new Map<string, string>();
  const ids = c.cases.map((x) => x.localCaseId).filter((id) => !skipped.has(id));
  L.push(
    `# Playwright test plan: story ${c.storyId}`, '',
    `- Project: ${oneLine(c.project)}`, `- Execution story: ${c.executionId}`, `- Generation run: ${c.runId}`, `- Environment: ${c.environment}`, `- Approved cases planned: ${ids.join(', ')}`, ...(skipped.size ? [`- Approved cases skipped: ${[...skipped].map(([id, why]) => `${id} (${oneLine(why)})`).join('; ')}`] : []), '',
    '## Planner summary', '', oneLine(o.summary), '',
    '## Traceability: execution story instructions and approved test cases', '', '| Instruction | Test cases | Requirements |', '| --- | --- | --- |',
  );
  for (const i of c.story.execution_story.instructions) L.push(`| ${i.order}. ${cell(i.instruction)} | ${i.test_case_ids.join(', ')} | ${i.requirement_ids.join(', ') || '-'} |`);
  L.push('', '## Case coverage', '', '| Test case | Status | Reason |', '| --- | --- | --- |');
  for (const wc of c.cases) L.push(`| ${wc.localCaseId} | ${skipped.has(wc.localCaseId) ? SKIPPED_STATUS : 'Planned'} | ${skipped.has(wc.localCaseId) ? cell(skipped.get(wc.localCaseId)!) : '-'} |`);
  L.push('');
  c.cases.forEach((wc, idx) => {
    const k = wc.case;
    const p = o.cases.find((x) => x.localCaseId === wc.localCaseId);
    const skip = skipped.get(wc.localCaseId);
    if (!p && skip === undefined) return;
    const ado = c.adoIds.get(wc.localCaseId);
    L.push(
      `## Scenario ${idx + 1}: ${wc.localCaseId} ${oneLine(k.title)}`, '',
      `- Local test case ID: ${wc.localCaseId}`, `- ADO test case ID: ${ado === undefined ? 'not published' : ado}`,
      ...(skip !== undefined ? [`- Status: ${SKIPPED_STATUS}`, `- Skip reason: ${oneLine(skip)}`] : [`- Application (planner): ${oneLine(p!.application)}`, `- Starting point (planner): ${oneLine(p!.startingPoint)}`]), '',
      '### Objective (original)', '', k.objective.replace(/\r\n?/g, '\n'), '',
      '### Preconditions (original)', '',
    );
    if (k.preconditions.length) for (const pre of k.preconditions) L.push(`- ${verbatim(pre)}`); else L.push('- None stated.');
    L.push('', '### Steps and expected results (original)', '');
    k.steps.forEach((s, i) => {
      L.push(`${i + 1}. ${verbatim(s.action)}`);
      if (s.expectedResult.trim()) L.push(`   - Expected [${expectedResultId(wc.localCaseId, i + 1)}]: ${verbatim(s.expectedResult)}`);
    });
    if (skip !== undefined) { L.push(''); return; }
    const pc = p!;
    L.push('', '### Planned automation steps (planner)', '');
    for (const s of pc.steps) {
      L.push(`${s.order}. ${oneLine(s.action)}${s.sourceStep !== null ? ` (case step ${s.sourceStep})` : ''}`);
      if (s.locatorHint) L.push(`   - Locator hint: ${oneLine(s.locatorHint)}`);
    }
    L.push('', '### Expected-result coverage', '', '| Expected result | Planned steps |', '| --- | --- |');
    k.steps.forEach((s, i) => {
      if (!s.expectedResult.trim()) return;
      const by = pc.steps.filter((x) => x.sourceStep === i + 1).map((x) => x.order);
      L.push(`| ${expectedResultId(wc.localCaseId, i + 1)} | ${by.join(', ') || '-'} |`);
    });
    L.push('', '### Test data (names only)', ''); if (pc.dataNeeds.length) list(pc.dataNeeds); else L.push('- None.'); L.push('');
    L.push('### Observed in the application (planner)', ''); if (pc.observations.length) list(pc.observations); else L.push('- Nothing specific recorded.'); L.push('');
    L.push('### DOM Observations', '');
    if (pc.domObservations.length === 0) L.push('- None recorded. Not enough DOM information was observed for this scenario; locators must not be inferred from this plan.');
    for (const d of pc.domObservations) {
      const attrs = d.attributes.map((a) => `${oneLine(a.name)}="${oneLine(a.value)}"`).join(', ');
      L.push(`- [${wc.localCaseId} | ADO ${ado === undefined ? 'not published' : ado} | ${d.step === null ? 'start' : `step ${d.step}`} | state: ${oneLine(d.uiState)}] ${d.kind === 'observed' ? 'Observed' : 'Assumption (not observed)'}: ${oneLine(d.role)}${d.name ? ` "${oneLine(d.name)}"` : ''}`);
      if (d.text) L.push(`  - Text: ${oneLine(d.text)}`);
      if (d.parent) L.push(`  - Parent: ${oneLine(d.parent)}`);
      if (d.children.length) L.push(`  - Children: ${d.children.map(oneLine).join('; ')}`);
      if (d.relationship) L.push(`  - Relationship: ${oneLine(d.relationship)}`);
      L.push(`  - Attributes: ${attrs || 'none visible in the snapshot'}`);
      if (d.locatorHint) L.push(`  - Locator hint: ${oneLine(d.locatorHint)}`);
    }
    L.push('');
    if (pc.risks.length) { L.push('### Risks (planner)', ''); list(pc.risks); L.push(''); }
    if (pc.limitations.length) { L.push('### Limitations (planner)', ''); list(pc.limitations); L.push(''); }
  });
  if (o.explorationNotes.length) { L.push('## Exploration notes (planner)', ''); list(o.explorationNotes); L.push(''); }
  return L.join('\n');
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// The standalone Planner agent (plannerAgent.ts) writes plan.md itself. Its file is untrusted: it is normalized and checked here, and only
// a plan that names every approved case exactly once, with an outcome and the original expected-result IDs, is stored. Pure functions.

export type AgentOutcomeName = 'Planned' | 'Skipped' | 'Unresolved';
export interface AgentOutcome { outcome: AgentOutcomeName; reason: string }

/**
 * The plan skeleton the agent receives as `input/plan-skeleton.md`: for every approved case, the heading, the ADO ID, an outcome placeholder
 * and the original sections printed verbatim (the same text and expected-result IDs the generator and the run read back). The agent fills in
 * the outcome and the planned automation steps; the backend still checks everything it returns.
 */
export function renderPlanSkeleton(c: Pick<RenderContext, 'storyId' | 'runId' | 'executionId' | 'environment' | 'project' | 'cases' | 'adoIds'>, part: { first?: boolean; last?: boolean; startIndex?: number } = {}): string {
  const first = part.first ?? true;
  const last = part.last ?? true;
  const start = part.startIndex ?? 0;
  const L: string[] = first ? [
    `# Playwright test plan: story ${c.storyId}`, '',
    `- Project: ${oneLine(c.project)}`, `- Execution story: ${c.executionId}`, `- Generation run: ${c.runId}`, `- Environment: ${c.environment}`, '',
    '## Overview', '', '<2-3 sentences: what the plan covers and what you observed>', '',
  ] : [];
  c.cases.forEach((wc, idx) => {
    const num = start + idx;
    const k = wc.case;
    const ado = c.adoIds.get(wc.localCaseId);
    L.push(
      `## Scenario ${num + 1}: ${wc.localCaseId} ${oneLine(k.title)}`, '',
      '- Scenario number: <group>.<n>', `- Local test case ID: ${wc.localCaseId}`, `- ADO test case ID: ${ado === undefined ? 'not published' : ado}`,
      '- Outcome: <Planned | Skipped | Unresolved>', '- Outcome reason: <required unless Planned: the reason, or the missing information>', '',
      '### Objective (original)', '', k.objective.replace(/\r\n?/g, '\n'), '', '### Preconditions (original)', '',
    );
    if (k.preconditions.length) for (const pre of k.preconditions) L.push(`- ${verbatim(pre)}`); else L.push('- None stated.');
    L.push('', '### Steps and expected results (original)', '');
    k.steps.forEach((s, i) => {
      L.push(`${i + 1}. ${verbatim(s.action)}`);
      if (s.expectedResult.trim()) L.push(`   - Expected [${expectedResultId(wc.localCaseId, i + 1)}]: ${verbatim(s.expectedResult)}`);
    });
    L.push('', '### Planned automation steps (planner)', '', '<numbered steps you observed in the application; none for a Skipped or Unresolved case>', '');
  });
  if (last) L.push('## Not covered (and why)', '', '## Open questions', '');
  return L.join('\n');
}

/** Approved cases are planned in batches of this many (owner decision): one agent session, one turn per batch. */
export const PLANNER_BATCH_SIZE = 3;

/**
 * The approved cases in the order of the execution story. A case's place is the first instruction that names only that case (its own steps), or, when
 * it has none, the first instruction that names it; cases with no instruction keep their approved order at the end. Equal places keep the approved
 * order. The plan, its batches and the generated tests follow this order, because the run executes in it.
 */
export function orderCasesByStory<T extends { localCaseId: string }>(cases: readonly T[], instructions: ReadonlyArray<{ order: number; test_case_ids: readonly string[] }>): T[] {
  const sorted = [...instructions].sort((a, b) => a.order - b.order);
  const place = (id: string): number => {
    const own = sorted.find((i) => i.test_case_ids.length === 1 && i.test_case_ids[0] === id);
    if (own) return own.order;
    const any = sorted.find((i) => i.test_case_ids.includes(id));
    return any ? any.order : Number.POSITIVE_INFINITY;
  };
  return cases.map((c, index) => ({ c, index, at: place(c.localCaseId) })).sort((x, y) => (x.at === y.at ? x.index - y.index : x.at - y.at)).map((x) => x.c);
}

const AGENT_OUTCOME = /^- Outcome:\s*(Planned|Skipped|Unresolved)\b/i;
const AGENT_REASON = /^- Outcome reason:\s*(.*)$/i;
const SCENARIO_HEADING = /^## Scenario \d+: (TC-\d{3})\b/;
const MAX_AGENT_PLAN_CHARS = 200_000;

/**
 * Checks and normalizes the plan the Planner agent wrote. Every approved case must appear exactly once with an outcome (Planned, Skipped with a
 * reason or Unresolved with the missing information) and with its original expected-result IDs. The backend then (1) sets the ADO test case ID
 * itself, (2) forces a case whose required test data is unavailable to Skipped, (3) writes the exact status lines the existing generator and run
 * read back for every case that is not Planned, so an Unresolved case is excluded like a skipped one, and (4) appends its own coverage table.
 * Returns issues instead of a plan when anything is wrong; it never guesses.
 */
export function checkAgentPlan(markdown: string, cases: readonly WorkingCase[], adoIds: ReadonlyMap<string, number>, data: readonly DataRequired[]): { markdown: string; outcomes: Map<string, AgentOutcome>; issues: string[] } {
  const issues: string[] = [];
  const outcomes = new Map<string, AgentOutcome>();
  if (typeof markdown !== 'string' || markdown.trim() === '') return { markdown: '', outcomes, issues: ['The plan is empty.'] };
  if (markdown.length > MAX_AGENT_PLAN_CHARS) return { markdown: '', outcomes, issues: ['The plan is longer than the allowed size.'] };
  const approved = new Set(cases.map((c) => c.localCaseId));
  const forced = unavailableData({ cases: [] } as unknown as PlaywrightPlanOutput, cases, data);
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  // Split into the preamble, scenario blocks and other level-2 sections.
  const blocks: Array<{ kind: 'pre' | 'scenario' | 'other'; id?: string; heading: string; body: string[] }> = [{ kind: 'pre', heading: '', body: [] }];
  for (const line of lines) {
    const sc = SCENARIO_HEADING.exec(line);
    if (sc) blocks.push({ kind: 'scenario', id: sc[1], heading: line, body: [] });
    else if (line.startsWith('## ')) blocks.push({ kind: 'other', heading: line, body: [] });
    else blocks[blocks.length - 1].body.push(line);
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const b of blocks) {
    if (b.kind === 'pre') { out.push(...b.body); continue; }
    if (b.kind === 'other') {
      if (/^## Case coverage/i.test(b.heading)) continue; // replaced by the backend's own table
      out.push(b.heading, ...b.body); continue;
    }
    const id = b.id as string;
    if (!approved.has(id)) { issues.push(`${id} is not an approved case of this run`); continue; }
    if (seen.has(id)) { issues.push(`${id} appears more than once`); continue; }
    seen.add(id);
    let outcome: AgentOutcomeName | null = null; let reason = '';
    const kept: string[] = [];
    for (const line of b.body) {
      const o = AGENT_OUTCOME.exec(line); if (o) { outcome = (o[1][0].toUpperCase() + o[1].slice(1).toLowerCase()) as AgentOutcomeName; kept.push(line); continue; }
      const r = AGENT_REASON.exec(line); if (r) { reason = r[1].trim(); kept.push(line); continue; }
      if (/^- ADO test case ID:/.test(line) || /^- Status: Skipped/.test(line) || /^- Skip reason:/.test(line)) continue; // the backend writes these
      kept.push(line);
    }
    if (outcome === null) { issues.push(`${id} has no valid "- Outcome:" line (Planned, Skipped or Unresolved)`); continue; }
    const why = forced.get(id);
    if (why !== undefined && outcome === 'Planned') { outcome = 'Skipped'; reason = why; }
    if (outcome !== 'Planned' && (reason === '' || /^</.test(reason) || reason.length < 5)) { issues.push(`${id} is ${outcome} without a reason or the missing information`); continue; }
    outcomes.set(id, { outcome, reason: outcome === 'Planned' ? '' : oneLine(reason).slice(0, 400) });
    const ado = adoIds.get(id);
    out.push(b.heading, '', `- ADO test case ID: ${ado === undefined ? 'not published' : ado}`);
    if (outcome !== 'Planned') out.push(`- Status: ${SKIPPED_STATUS}`, `- Skip reason: ${outcome}: ${oneLine(reason).slice(0, 400)}`);
    out.push(...kept);
  }
  for (const id of approved) if (!seen.has(id)) issues.push(`${id} is approved but not in the plan`);
  if (issues.length) return { markdown: '', outcomes, issues: issues.slice(0, 20) };
  out.push('', '## Case coverage', '', '| Test case | Outcome | Reason |', '| --- | --- | --- |');
  for (const wc of cases) { const o = outcomes.get(wc.localCaseId)!; out.push(`| ${wc.localCaseId} | ${o.outcome} | ${o.outcome === 'Planned' ? '-' : cell(o.reason)} |`); }
  out.push('');
  const final = out.join('\n');
  // The existing reader must see exactly the approved cases with their original expected-result IDs (the rule of the edited plan).
  const parsed = parsePlanCases(final);
  for (const wc of cases) {
    const p = parsed.find((x) => x.caseId === wc.localCaseId);
    const expected = wc.case.steps.flatMap((st, i) => (st.expectedResult.trim() ? [expectedResultId(wc.localCaseId, i + 1)] : []));
    if (!p || expected.length !== p.expectedIds.length || expected.some((e, i) => e !== p.expectedIds[i])) issues.push(`The expected results of ${wc.localCaseId} must stay as in the approved case (${expected.join(', ') || 'none'})`);
    else if ((outcomes.get(wc.localCaseId)!.outcome !== 'Planned') !== (p.skipped !== undefined)) issues.push(`${wc.localCaseId}: the outcome was not recorded in the form the generator reads`);
  }
  if (parsed.length !== cases.length) issues.push('The plan must describe exactly the approved cases');
  return issues.length ? { markdown: '', outcomes, issues: issues.slice(0, 20) } : { markdown: final, outcomes, issues: [] };
}

export class ExecutionPlaywrightPlanService {
  readonly store: PlaywrightExecutionStore;
  private readonly now: () => Date;
  private readonly registry: Pick<RegistryStore, 'read'>;

  constructor(
    private readonly config: GatekeeperConfig,
    private readonly stories: Pick<ExecutionStoryService, 'read' | 'approvedCases' | 'environment'> & Partial<Pick<ExecutionStoryService, 'referenceData'>>,
    private readonly planner: Pick<PlaywrightPlanService, 'discover'> & Partial<Pick<PlaywrightPlanService, 'withSignedInProfile'>>,
    private readonly deps: ExecutionPlanDeps = {},
  ) {
    this.now = deps.now ?? (() => new Date());
    this.store = new PlaywrightExecutionStore(config, { now: this.now });
    this.registry = deps.registry ?? new RegistryStore(config.artifactRoot, this.now, config.project);
  }

  private activeJob(ids: StoryIds): 'plan' | 'execute' | null {
    const r = this.deps.jobActive?.(ids.storyId, ids.runId) ?? false;
    return r === 'execute' ? 'execute' : r ? 'plan' : null;
  }
  private jobActive(ids: StoryIds): boolean { return this.activeJob(ids) !== null; }

  /** Whether a recorded operation is provably orphaned. Reads only. */
  private recovery(ids: StoryIds, busy: { pid: number } | null): { state: RecoveryState; reason: string | null } {
    if (!busy) return { state: 'none', reason: null };
    const active = this.activeJob(ids);
    if (active) return { state: 'blocked', reason: activeJobMessage(active) };
    if (busy.pid !== process.pid && processAlive(busy.pid)) return { state: 'blocked', reason: 'The operation belongs to another running process and is not abandoned from here.' };
    return { state: 'will-recover', reason: 'An earlier planning attempt was interrupted. Saving the plan again recovers it.' };
  }

  private executeReadiness(ids: StoryIds, v: ReturnType<PlaywrightExecutionStore['read']>, recovery: RecoveryState): { executeReady: boolean; executeNote: string | null } {
    if (!this.deps.executeCheck) return { executeReady: false, executeNote: 'Execute is not available in this Workspace.' };
    if (!v.planSaved) return { executeReady: false, executeNote: 'Save the plan first.' };
    if (v.stale) return { executeReady: false, executeNote: 'The execution story changed after the plan was saved; save a new plan.' };
    const active = this.activeJob(ids);
    if (active) return { executeReady: false, executeNote: activeJobMessage(active) };
    if (v.busy || v.interrupted || recovery !== 'none') return { executeReady: false, executeNote: 'An operation is running or was interrupted for this execution story.' };
    if (!v.canExecute) return { executeReady: false, executeNote: v.problems[0] ?? 'The saved plan is not valid; save a new plan.' };
    try { const c = this.deps.executeCheck(ids); return { executeReady: c.ready, executeNote: c.ready ? null : c.note ?? 'Execute is not available.' }; } catch { return { executeReady: false, executeNote: 'Whether Execute is available could not be checked.' }; }
  }

  /** The state the UI renders. The run must have been verified by the caller (the route does it first). Reads only. */
  view(ids: StoryIds): ExecutionPlanView {
    const v = this.store.read(ids);
    const recovery = this.recovery(ids, v.state?.busy ?? null);
    let planMarkdown: string | null = null;
    if (v.planSaved && v.problems.length === 0) { try { planMarkdown = this.store.readPlan(ids); } catch { planMarkdown = null; } }
    return {
      status: v.status, revision: v.revision, planSaved: v.planSaved, planSha256: v.state?.plan?.sha256 ?? null, planSavedAt: v.state?.plan?.savedAt ?? null, planMarkdown,
      testsGenerated: v.testsGenerated, stale: v.stale, busy: v.busy ? { operation: v.busy.operation, startedAt: v.busy.startedAt } : null, recovery,
      canSavePlan: (v.canSavePlan || (recovery.state === 'will-recover' && v.problems.length === 0)) && !this.jobActive(ids),
      planVerified: v.canExecute,
      ...this.executeReadiness(ids, v, recovery.state),
      lastError: v.state?.lastError ?? null, problems: v.problems, instructions: v.state?.instructions?.text ?? null,
      planCounts: (() => { if (planMarkdown === null) return null; try { const c = parsePlanCases(planMarkdown); const skipped = c.filter((x) => x.skipped !== undefined).length; return { cases: c.length, planned: c.length - skipped, skipped }; } catch { return null; } })(),
    };
  }

  /**
   * Everything that can be refused before a job starts, then the recovery of an orphaned operation. Writes only when it recovers one.
   * An operation is recovered only when it is provably orphaned; otherwise the reason is reported and nothing changes.
   */
  async prepare(ids: StoryIds): Promise<void> {
    const story = this.stories.read(ids.storyId, ids.runId, ids.executionId); // verifies the run and the saved story
    if (story.status !== 'complete') throw new ExecuteError('invalid-state', 'The execution story is not saved yet. Enter the missing test data first.');
    const staleStory = storyStaleReason(story);
    if (staleStory) throw new ExecuteError('invalid-state', staleStory);
    if (this.stories.approvedCases(ids.storyId, ids.runId).length === 0) throw new ExecuteError('invalid-state', 'There are no approved test cases in this run.');
    const active = this.activeJob(ids);
    if (active) throw new ExecuteError('invalid-state', activeJobMessage(active));
    const before = this.store.read(ids);
    if (before.busy || before.interrupted) {
      const r = this.recovery(ids, before.state?.busy ?? null);
      if (r.state === 'blocked') throw new ExecuteError('invalid-state', r.reason ?? 'The earlier operation cannot be recovered.');
      await this.store.abandonOrphaned(ids, before.revision, 'The earlier planning attempt was interrupted before it finished.', { jobActive: this.jobActive(ids) });
    }
    const v = this.store.read(ids);
    if (!v.canSavePlan) {
      throw new ExecuteError('invalid-state', v.busy ? `${v.busy.operation === 'plan' ? 'A planning' : 'An Execute'} operation is already running for this execution story.`
        : 'The execution story file is missing.');
    }
  }

  /**
   * Saves a plan.md that a person edited (owner decision 2026-12-14: plan.md is the authority). Nothing is generated or run. The text must still
   * name every approved case with its expected-result IDs, exactly as the generator and the run require, so a plan that lost a case or an
   * expected result is refused and nothing is written. The store writes the file atomically, records its hash and clears the generated tests.
   */
  async saveEditedPlan(input: StoryIds & { markdown: string; expectedRevision: number }): Promise<{ revision: number }> {
    const ids: StoryIds = { storyId: input.storyId, runId: input.runId, executionId: input.executionId };
    const story = this.stories.read(ids.storyId, ids.runId, ids.executionId);
    if (story.status !== 'complete') throw new ExecuteError('invalid-state', 'The execution story is not saved yet.');
    const active = this.activeJob(ids);
    if (active) throw new ExecuteError('invalid-state', activeJobMessage(active));
    const v = this.store.read(ids);
    if (v.busy || v.interrupted) throw new ExecuteError('invalid-state', 'Another operation is running or was interrupted for this execution story.');
    if (!v.planSaved) throw new ExecuteError('invalid-state', 'There is no saved plan to edit. Save a plan first.');
    if (v.revision !== input.expectedRevision) throw new ExecuteError('invalid-state', 'The plan changed since it was read; reload and try again.');
    const cases = this.stories.approvedCases(ids.storyId, ids.runId);
    if (cases.length === 0) throw new ExecuteError('invalid-state', 'There are no approved test cases in this run.');
    if (typeof input.markdown !== 'string' || input.markdown.trim() === '') throw new ExecuteError('invalid-input', 'The plan is empty.');
    const planCases = parsePlanCases(input.markdown);
    const missing = cases.filter((c) => !planCases.some((p) => p.caseId === c.localCaseId)).map((c) => c.localCaseId);
    const extra = planCases.filter((p) => !cases.some((c) => c.localCaseId === p.caseId)).map((p) => p.caseId);
    if (missing.length || extra.length || planCases.length !== cases.length) {
      throw new ExecuteError('invalid-input', `The plan must describe exactly the approved cases${missing.length ? `; missing: ${missing.slice(0, 6).join(', ')}` : ''}${extra.length ? `; not approved: ${extra.slice(0, 6).join(', ')}` : ''}.`);
    }
    for (const c of cases) {
      const expected = c.case.steps.flatMap((st, i) => (st.expectedResult.trim() ? [expectedResultId(c.localCaseId, i + 1)] : []));
      const p = planCases.find((x) => x.caseId === c.localCaseId);
      if (!p || expected.length !== p.expectedIds.length || expected.some((id, i) => id !== p.expectedIds[i])) {
        throw new ExecuteError('invalid-input', `The expected results of ${c.localCaseId} must stay as they are in the approved case (${expected.join(', ') || 'none'}).`);
      }
    }
    const { token } = await this.store.begin(ids, 'plan', v.revision);
    try {
      const next = await this.store.completePlan(ids, token, input.markdown);
      return { revision: next.revision };
    } catch (error) {
      try { await this.store.fail(ids, token, 'plan', 'Saving the edited plan', error instanceof Error ? error.message : 'failed'); } catch { /* the state already moved on */ }
      throw error;
    }
  }

  /** The Save Plan job body. Never throws for an operational failure: it records the failure in the state and returns it. */
  async savePlan(input: StoryIds & { actor: string; progress: PlanProgress; instructions?: string }): Promise<SavePlanResult> {
    const { progress } = input;
    const ids: StoryIds = { storyId: input.storyId, runId: input.runId, executionId: input.executionId };
    let values: Array<{ name: string; value: string }> = [];
    const dbg = new DebugLog(this.store.dir(ids), 'planner', (t) => redactValues(t, values));
    const say = (m: string, level: 'info' | 'warn' | 'error' = 'info'): void => { dbg.write('log', m, level); progress.log(redactValues(`[Planner] ${m}`, values), level); };
    const mcTrace = new DebugLog(this.store.dir(ids), 'planner_mc_debug', (t) => redactValues(t, values));
    const stage = (n: string): void => { dbg.write('stage', n); progress.stage(n); };
    let token: string | null = null;
    let lastStage = 'Preparing inputs';
    let sessionDir: string | null = null;
    const abortCheck = (): void => { if (progress.signal?.aborted) throw new Cancelled(); };
    try {
      say('Preparing execution inputs');
      stage('Playwright plan: preparing inputs');
      const began = await this.store.begin(ids, 'plan', this.store.read(ids).revision, { instructions: input.instructions ?? null });
      token = began.token;
      abortCheck();

      lastStage = 'Reading the execution story';
      say('Reading execution story');
      const story = this.stories.read(ids.storyId, ids.runId, ids.executionId);
      if (story.status !== 'complete') throw new StepFailure('story', 'The execution story is not saved yet.');
      const staleStory = storyStaleReason(story);
      if (staleStory) throw new StepFailure('stale', staleStory);
      values = story.test_data_required.filter((d) => d.status === 'supplied' && d.value).map((d) => ({ name: d.name, value: d.value as string }));
      const environment = story.execution_story.environment;
      if (environment !== this.stories.environment()) throw new StepFailure('environment', 'The execution story names an environment that cannot be planned against.');

      lastStage = 'Mapping approved test cases';
      say('Mapping approved test cases');
      stage('Playwright plan: mapping approved test cases');
      const cases = orderCasesByStory(this.stories.approvedCases(ids.storyId, ids.runId), story.execution_story.instructions);
      const approved = cases.map((c) => c.localCaseId);
      const covered = story.test_cases_covered.map((c) => c.test_case_id);
      const missing = approved.filter((id) => !covered.includes(id));
      const extra = covered.filter((id) => !approved.includes(id));
      if (cases.length === 0) throw new StepFailure('cases', 'There are no approved test cases in this run.');
      if (missing.length || extra.length) throw new StepFailure('cases', 'The approved test cases changed since the execution story was created; create the execution story again.', [...missing.map((m) => `${m} is approved but not covered by the story`), ...extra.map((m) => `${m} is covered by the story but not approved`)]);
      const adoIds = this.adoIds(ids, approved, say);
      say(`${cases.length} approved case(s), ${story.execution_story.instructions.length} instruction(s), ${adoIds.size} published ADO test case(s)`);
      abortCheck();

      const project = this.config.project;
      const caseIds = approved;
      const referenceData = this.stories.referenceData?.(ids.storyId, ids.runId, approved) ?? null;
      // Supplied identifiers reach the session only as gateway tokens. The values stay here and in the gateway; a credential is never offered.
      const items = story.test_data_required.filter((d) => d.kind === 'identifier' && d.status === 'supplied' && d.value);
      const plainOf = new Map<string, { label: string; id: string }>();
      for (const d of items) { const p = plainIdentifier(d.value as string, `${d.name} ${d.description}`); if (p) plainOf.set(d.name, p); }
      const individual = [...items.map((d) => ({ name: d.name, value: d.value as string })), ...[...plainOf].map(([name, p]) => ({ name: plainIdName(name), value: p.id }))];
      const shared = sharedValueGroups(individual);
      const gatewayValues = [...shared.map((g) => ({ name: g.token, value: g.value })), ...individual];
      const sharedFor = (name: string): Record<string, unknown> => {
        const canonical = shared.find((g) => g.names.includes(name));
        const plain = plainOf.has(name) ? shared.find((g) => g.names.includes(plainIdName(name))) : undefined;
        return { ...(canonical ? { sharedToken: suppliedToken(canonical.token), sameRecordAs: canonical.names.filter((n) => n !== name) } : {}), ...(plain ? { sharedPlainIdToken: suppliedToken(plain.token) } : {}) };
      };
      const explorationSteps: StoryStep[] = story.execution_story.instructions.map((i) => ({ order: i.order, dataRefs: [...i.data_refs, ...i.data_refs.filter((n) => plainOf.has(n)).map(plainIdName), ...shared.filter((g) => g.names.some((n) => i.data_refs.includes(n) || i.data_refs.filter((m) => plainOf.has(m)).map(plainIdName).includes(n))).map((g) => g.token)] }));
      const testData = story.test_data_required.map((d: DataRequired) => ({
        name: d.name, descriptions: [d.description], kind: d.kind, valueSupplied: d.status === 'supplied', neededByCases: d.test_case_ids.filter((id) => approved.includes(id)),
        // A token the session types into a field; the gateway substitutes the value. Null when no value is supplied: it must not be invented.
        token: d.kind === 'identifier' && d.status === 'supplied' && d.value ? suppliedToken(d.name) : null,
        ...(plainOf.has(d.name) ? { plainIdToken: suppliedToken(plainIdName(d.name)), plainIdLabel: plainOf.get(d.name)!.label } : {}), ...sharedFor(d.name),
      }));
      const approvedCases = cases.map((c) => {
        const k = c.case;
        return { localCaseId: c.localCaseId, title: k.title, objective: k.objective, product: k.product, functionalArea: k.functionalArea, priority: k.priority, category: k.category, preconditions: k.preconditions, steps: k.steps, requirementIds: k.requirementIds, scenarioIds: k.scenarioIds, executionFeasibility: k.executionFeasibility, feasibilityNotes: k.feasibilityNotes, blockers: k.blockers };
      });
      // The Gherkin features, rendered exactly as in the downloads; a supplied identifier appears only as its gateway token (never a value).
      const featureFiles = featureFilesBlock({ features: story.features, ...ids, cases: featureCaseFacts(cases), adoIds, data: story.test_data_required }, (d) => suppliedToken(d.name));
      if (featureFiles) say(`${featureFiles.filter((f) => f.kind === 'feature').length} Gherkin feature file(s) given to the planner`);
      const executionStory = {
        title: story.execution_story.title, summary: story.execution_story.summary,
        instructions: story.execution_story.instructions.map((i) => ({ order: i.order, instruction: i.instruction, expected_result: i.expected_result, test_case_ids: i.test_case_ids, requirement_ids: i.requirement_ids, data_refs: i.data_refs })),
        casesCovered: story.test_cases_covered,
      };

      if (this.deps.plannerAgent) {
        // The standalone Planner agent path: one named agent explores Devtest and writes plan.md; the backend only launches, monitors and validates.
        if (!this.planner.withSignedInProfile) throw new StepFailure('configuration', 'The planner agent needs the trusted sign-in step, which is not available.');
        const agent = this.deps.plannerAgent;
        const agentProgress: PlanProgress = { ...(progress.signal ? { signal: progress.signal } : {}), stage, log: (m, l) => say(m, l) };
        const agentMessages: Record<number, string> = { 2: 'Preparing the Devtest browser profile (guarded)', 3: 'Signing in (automated, trusted checkpoint)', 4: 'Starting the planner agent (Playwright Test MCP, guarded by hooks)' };
        // Only identifier values the person supplied reach the agent (by file); credentials and every other kind are never offered.
        const agentData = story.test_data_required.map((d: DataRequired) => ({
          name: d.name, description: d.description, kind: d.kind, valueSupplied: d.status === 'supplied' && !!d.value, neededByCases: d.test_case_ids.filter((id) => approved.includes(id)),
          ...(d.kind === 'identifier' && d.status === 'supplied' && d.value ? { value: d.value } : {}),
        }));
        const attemptDir = path.join(this.config.artifactRoot, '..', '.planner-agent', token);
        // Batches of PLANNER_BATCH_SIZE in approved order. A batch carries only its own cases and only the test data mapped to them.
        const batches = [] as Array<{ caseIds: string[]; inputs: Record<string, unknown>; skeleton: string }>;
        for (let at = 0; at < cases.length; at += PLANNER_BATCH_SIZE) {
          const group = cases.slice(at, at + PLANNER_BATCH_SIZE);
          const groupIds = group.map((c) => c.localCaseId);
          batches.push({
            caseIds: groupIds,
            inputs: {
              'approved-cases.json': approvedCases.filter((c) => groupIds.includes(c.localCaseId)),
              'test-data.json': agentData.map((d) => ({ ...d, neededByCases: d.neededByCases.filter((id) => groupIds.includes(id)) })).filter((d) => d.neededByCases.length > 0),
            },
            skeleton: renderPlanSkeleton({ storyId: ids.storyId, runId: ids.runId, executionId: ids.executionId, environment, project: project.displayName, cases: group, adoIds }, { first: at === 0, last: at + PLANNER_BATCH_SIZE >= cases.length, startIndex: at }),
          });
        }
        const result = await this.planner.withSignedInProfile({
          environment, cases, attemptKey: token, progress: agentProgress,
          hooks: { step: (n) => { abortCheck(); lastStage = agentMessages[n] ?? PLAN_STEPS[n - 1] ?? lastStage; say(lastStage); stage(stepStage(n, PLAN_STEPS[n - 1] ?? '')); } },
        }, ({ bcfg, startUrl, cdpEndpoint }) => agent.run({
          bcfg, startUrl, ...(cdpEndpoint ? { cdpEndpoint } : {}), attemptDir, storyId: ids.storyId, runId: ids.runId, executionId: ids.executionId, caseIds: approved,
          inputs: {
            'story.json': { storyId: ids.storyId, generationRunId: ids.runId, executionId: ids.executionId, environment, project: project.displayName, applications: project.applications.map((a) => a.id), applicationKnowledge: applicationKnowledge(project) },
            'execution-story.json': executionStory,
            // The person's own words, exactly as typed. Guidance only: it cannot widen a guard, a host, a tool or a scope.
            ...(input.instructions?.trim() ? { 'instructions.json': { text: input.instructions } } : {}),
          },
          batches, suppliedData: individual, suppliedValues: [...individual.map((v) => v.value), ...(input.instructions?.trim() ? instructionValues(input.instructions) : [])], ...(progress.signal ? { signal: progress.signal } : {}),
          onProgress: (e) => { if (e.kind !== 'tool') say(`Planner agent: ${e.detail}`); },
          trace: (e) => { if (e.kind === 'tool-call') mcTrace.write('tool-call', { seq: e.seq, name: e.name, input: e.input, result: e.resultText, isError: e.isError }, e.isError ? 'warn' : 'info'); else mcTrace.write('guard', { at: e.at, tool: e.tool, decision: e.decision, reason: e.reason }, e.decision === 'allow' ? 'info' : 'warn'); },
        }));
        abortCheck();
        say(`Planner agent finished (${result.batches.completed} of ${result.batches.total} batch(es); ${result.toolCalls} tool call(s); guard allowed ${result.guard.allowed}, refused ${result.guard.denied})`);
        for (const d of result.guard.denials) say(`Refused by the guard: ${safeMessage(d, 200)}`, 'warn');
        if (!result.ok) throw new StepFailure('agent', `The planner agent failed: ${safeMessage(`${result.failure?.kind ?? 'error'}: ${result.failure?.message ?? ''}`)}`);

        lastStage = 'Validating the plan';
        say('Validating the plan');
        stage('Playwright plan: validating the plan');
        const checked = checkAgentPlan(result.planMarkdown ?? '', cases, adoIds, story.test_data_required);
        if (checked.issues.length) throw new StepFailure('invalid-output', 'The planner agent output was refused, so no plan was saved.', checked.issues);
        const skippedByAgent = [...checked.outcomes].filter(([, o]) => o.outcome !== 'Planned');
        const plannedCount = cases.length - skippedByAgent.length;
        for (const [id, o] of skippedByAgent) say(`${id} ${o.outcome.toLowerCase()}: ${o.reason}`, 'warn');
        if (plannedCount === 0) throw new StepFailure('no-executable-cases', 'No executable cases are available: every approved case was skipped or unresolved, so no plan was saved.', skippedByAgent.map(([id, o]) => `${id}: ${o.outcome}: ${o.reason}`));
        lastStage = 'Saving the plan';
        say('Saving the plan');
        stage('Playwright plan: saving the plan');
        abortCheck();
        await this.store.completePlan(ids, token, redactValues(checked.markdown, values));
        say(`Cases: ${plannedCount} case(s) planned, ${skippedByAgent.length} skipped or unresolved`);
        say('Plan saved successfully');
        return { status: 'succeeded', failure: null, planned: plannedCount, skipped: skippedByAgent.map(([caseId, o]) => ({ caseId, reason: safeMessage(redactValues(`${o.outcome}: ${o.reason}`, values), 300) })) };
      }

      sessionDir = mkdtempSync(path.join(os.tmpdir(), 'gatekeeper-pwplan-session-'));
      const wrapped: PlanProgress = { ...(progress.signal ? { signal: progress.signal } : {}), stage, log: (m, l) => say(m, l) };
      const messages: Record<number, string> = { 2: 'Starting the browser for exploration (guarded)', 3: 'Signing in (automated)', 4: 'Exploring the application interactively (synthetic environment; supplied data by token; no destructive actions)' };
      const session = await this.planner.discover({
        storyId: ids.storyId, runId: ids.runId, environment, cases, caseIds, attemptKey: token, sessionDir, progress: wrapped,
        exploration: { supplied: gatewayValues, steps: explorationSteps },
        hooks: {
          step: (n) => { abortCheck(); lastStage = messages[n] ?? PLAN_STEPS[n - 1] ?? lastStage; say(lastStage); stage(stepStage(n, PLAN_STEPS[n - 1] ?? '')); },
        },
        blocks: (applications) => { const b = deepRedact({
          context: { storyId: ids.storyId, generationRunId: ids.runId, executionId: ids.executionId, environment, browser: project.browserChannel, exploration: 'interactive', applications },
          approvedCases, testData, project: promptProjectContext(project, 'planning'), applicationKnowledge: applicationKnowledge(project), executionStory, ...(featureFiles ? { featureFiles } : {}), clarifications: story.clarifications?.context ?? null, projectKnowledge: executionKnowledge(project), referenceData,
        }, values); dbg.write('prompt-blocks', b); return b; },
      });
      dbg.write('planner-output', session.structured);

      lastStage = 'Validating the plan';
      say('Validating the plan');
      stage('Playwright plan: validating the plan');
      abortCheck();
      const parsed = PlaywrightPlanOutput.safeParse(session.structured);
      if (!parsed.success) dbg.write('schema-issues', parsed.error.issues.slice(0, 50).map((i) => `${i.path.join('.') || 'output'}: ${i.message}`), 'error');
      if (!parsed.success) throw new StepFailure('invalid-output', 'The planner output does not match the plan schema, so no plan was saved.', parsed.error.issues.slice(0, 20).map((i) => safeMessage(`${i.path.join('.') || 'output'}: ${i.message}`, 160)));
      // A case whose test data is unavailable is skipped, never the whole plan; nothing is guessed. Its planner output is dropped and not validated.
      const skipped = unavailableData(parsed.data, cases, story.test_data_required);
      const toPlan = cases.filter((c) => !skipped.has(c.localCaseId));
      for (const [id, why] of skipped) say(`${id} skipped: ${why}`, 'warn');
      if (toPlan.length === 0) throw new StepFailure('no-executable-cases', 'No executable cases are available: every approved case needs test data that is unavailable, so no plan was saved.', [...skipped].map(([id, why]) => `${id}: ${why}`));
      const output = { ...parsed.data, cases: parsed.data.cases.filter((c) => !skipped.has(c.localCaseId)) };
      const issues = [
        ...validateOutput(output, { storyId: ids.storyId, runId: ids.runId, environment, caseIds: toPlan.map((c) => c.localCaseId), stepCounts: new Map(cases.map((x) => [x.localCaseId, x.case.steps.length])), applications: project.applications.map((a) => a.id) }),
        ...validateStoryPlan(output, toPlan),
      ];
      if (issues.length) dbg.write('validation-issues', issues, 'error');
      if (issues.length) throw new StepFailure('invalid-output', 'The planner output was refused, so no plan was saved.', issues.slice(0, 20));
      const markdown = redactValues(renderExecutionPlan(output, { storyId: ids.storyId, runId: ids.runId, executionId: ids.executionId, environment, project: project.displayName, cases, adoIds, story, skipped }), values);

      lastStage = 'Saving the plan';
      say('Saving the plan');
      stage('Playwright plan: saving the plan');
      abortCheck();
      await this.store.completePlan(ids, token, markdown);
      say(`Cases: ${toPlan.length} case(s) planned, ${skipped.size} skipped`);
      say('Plan saved successfully');
      return { status: 'succeeded', failure: null, planned: toPlan.length, skipped: [...skipped].map(([caseId, reason]) => ({ caseId, reason: safeMessage(redactValues(reason, values), 300) })) };
    } catch (error) {
      const cancelled = error instanceof Cancelled || progress.signal?.aborted === true;
      const failure = cancelled ? { kind: 'cancelled', message: 'cancelled' }
        : error instanceof StepFailure ? { kind: error.kind, message: [error.message, ...error.issues.slice(0, 3)].join(' | ') }
        : error instanceof ExecuteError ? { kind: error.code, message: error.message }
        : { kind: 'internal', message: error instanceof Error ? error.message : String(error) };
      const message = safeMessage(redactValues(failure.message, values));
      dbg.write('failure', { kind: failure.kind, message: failure.message, stage: lastStage }, cancelled ? 'warn' : 'error');
      say(cancelled ? 'Planning cancelled' : `Planning failed: ${message}`, cancelled ? 'warn' : 'error');
      if (token) { try { await this.store.fail(ids, token, 'plan', lastStage, message); } catch { /* the state already moved on; nothing else to record */ } }
      return { status: cancelled ? 'cancelled' : 'failed', failure: { kind: failure.kind, message } };
    } finally {
      if (sessionDir) { try { rmSync(sessionDir, { recursive: true, force: true }); } catch { /* ignore */ } }
    }
  }

  /**
   * Verified ADO test case IDs, from the publication registry of the story: a case counts only with exactly one entry of this generation run that
   * is published, verified and has an ADO ID (the rule of the result publication). Publication stays optional; anything else is "not published".
   */
  private adoIds(ids: StoryIds, approved: readonly string[], say: (m: string, level?: 'info' | 'warn' | 'error') => void): Map<string, number> {
    const out = new Map<string, number>();
    let entries: ReturnType<RegistryStore['read']>['entries'];
    try { entries = this.registry.read(ids.storyId).entries.filter((e) => e.generationRunId === ids.runId); } catch {
      say('The publication registry could not be read; cases are shown as not published.', 'warn');
      return out;
    }
    for (const id of approved) {
      const e = entries.filter((x) => x.localCaseId === id && x.adoTestCaseId !== null);
      if (e.length === 1 && e[0].status === 'published' && e[0].verification === 'verified') out.set(id, e[0].adoTestCaseId as number);
    }
    return out;
  }
}
