import { z } from 'zod';
import type { ExecutionPlanFile } from './executionStory';

/**
 * Results of one run of a saved execution story (Execute, Stage 3), derived by BACKEND code from what the gateway stored, never from the
 * agent's claims alone.
 *
 * Rules (fail closed; the same inputs always give the same outcomes):
 *   - A step is Passed only when the agent reported it done AND the gateway stored at least one observation for that step (a snapshot, console,
 *     network or screenshot item, or the after-state of an interaction; the before-state of an interaction does not count) AND the gateway
 *     refused none of its calls. Evidence existing is the bar: it does not prove that the expected result was met, and the report says so.
 *   - A step is Failed only when the agent reported it failed and the gateway stored an observation for it.
 *   - A step is Blocked when the gateway refused one of its calls, the agent reported it blocked, or the run itself was blocked before the browser session.
 *   - A step that the agent reported done or failed without any stored observation is "Not verified". A step it did not report, or reported skipped,
 *     is "Not executed". Neither is ever Passed.
 *   - A test case takes the worst outcome of the steps that serve it (Failed, then Blocked, then Not verified, then Not executed); it is Passed only
 *     when every one of its steps is Passed. A shared step therefore affects every case it serves.
 */

export const STORY_RESULT_SCHEMA = '1.0';
export const STORY_OUTCOMES = ['Passed', 'Failed', 'Blocked', 'NotVerified', 'NotExecuted'] as const;
export type StoryOutcome = (typeof STORY_OUTCOMES)[number];
export const AGENT_STATUSES = ['done', 'failed', 'blocked', 'skipped', 'not-reported'] as const;

const Count = z.number().int().min(0).nullable();
export const StoryRunTokens = z.object({
  input: Count, output: Count, thinking: Count, cacheCreation: Count, cacheRead: Count,
  /** The sum of the counts the provider reported; null when it reported none. Never estimated. */
  total: Count,
}).strict();
export type StoryRunTokens = z.infer<typeof StoryRunTokens>;

export const StoryEvidenceItem = z.object({
  evidenceId: z.string().regex(/^EV-\d{4}$/),
  stepOrder: z.number().int().min(1).nullable(),
  type: z.enum(['snapshot', 'console', 'network', 'screenshot', 'page-state']),
  /** Relative to the execution folder, forward slashes. */
  path: z.string().min(1),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  bytes: z.number().int().min(0),
  at: z.string(),
  note: z.string(),
}).strict();
export type StoryEvidenceItem = z.infer<typeof StoryEvidenceItem>;

const Outcome = z.enum(STORY_OUTCOMES);
export const StoryRunResults = z.object({
  schemaVersion: z.literal(STORY_RESULT_SCHEMA),
  project: z.string().optional(),
  storyId: z.number().int().positive(),
  runId: z.string(),
  executionId: z.string(),
  /** Names this run's evidence folder (`evidence/<runKey>/`); a rerun gets a new one. */
  runKey: z.string(),
  status: z.enum(['succeeded', 'blocked', 'failed', 'cancelled']),
  startedAt: z.string(),
  endedAt: z.string(),
  durationMs: z.number().int().min(0),
  tokens: StoryRunTokens,
  failure: z.object({ kind: z.string(), message: z.string() }).strict().nullable(),
  steps: z.array(z.object({
    order: z.number().int().min(1),
    instruction: z.string(),
    expectedResult: z.string(),
    testCaseIds: z.array(z.string()),
    requirementIds: z.array(z.string()),
    outcome: Outcome,
    /** Why the backend chose this outcome. */
    basis: z.string(),
    agentStatus: z.enum(AGENT_STATUSES),
    /** The agent's own words, scrubbed. Never verified. */
    agentNote: z.string(),
    evidenceIds: z.array(z.string()),
    refusals: z.array(z.string()),
  }).strict()),
  testCases: z.array(z.object({
    testCaseId: z.string(),
    title: z.string(),
    outcome: Outcome,
    stepOrders: z.array(z.number().int().min(1)),
    reasons: z.array(z.string()),
  }).strict()),
  evidence: z.array(StoryEvidenceItem),
  agentSummary: z.string(),
  restoration: z.literal('not-implemented'),
}).strict();
export type StoryRunResults = z.infer<typeof StoryRunResults>;

export interface DeriveInput {
  story: Pick<ExecutionPlanFile, 'execution_story' | 'test_cases_covered'>;
  /** The agent's validated report, or null when there was none. */
  report: { steps: Array<{ step: number; status: 'done' | 'failed' | 'blocked' | 'skipped'; note: string }>; summary: string } | null;
  evidence: StoryEvidenceItem[];
  /** Calls the gateway refused, by the step label (`STEP-n`) the agent named. */
  denials: Array<{ actionId: string | null; reason: string }>;
  /** Set when the run stopped before or without a browser session result (sign-in, configuration, profile, cancellation, crash). */
  runStopped: string | null;
  scrub: (s: string) => string;
}

/** Evidence that shows a state the agent saw: everything except the before-state taken ahead of an interaction. */
export function isObservation(e: StoryEvidenceItem): boolean {
  return !(e.type === 'page-state' && /^before-state/.test(e.note));
}

const RANK: Record<StoryOutcome, number> = { Failed: 4, Blocked: 3, NotVerified: 2, NotExecuted: 1, Passed: 0 };
const worst = (xs: StoryOutcome[]): StoryOutcome => xs.reduce((a, b) => (RANK[b] > RANK[a] ? b : a), 'Passed' as StoryOutcome);

export function deriveStoryResults(input: DeriveInput): Pick<StoryRunResults, 'steps' | 'testCases' | 'agentSummary'> {
  const { story, report, evidence, denials, runStopped, scrub } = input;
  const byStep = new Map((report?.steps ?? []).map((s) => [s.step, s]));
  const steps: StoryRunResults['steps'] = story.execution_story.instructions.map((i) => {
    const label = `STEP-${i.order}`;
    const agent = byStep.get(i.order);
    const agentStatus: StoryRunResults['steps'][number]['agentStatus'] = agent ? agent.status : 'not-reported';
    const mine = evidence.filter((e) => e.stepOrder === i.order && isObservation(e));
    const refusals = denials.filter((d) => d.actionId === label).map((d) => scrub(d.reason).slice(0, 300));
    let outcome: StoryOutcome;
    let basis: string;
    if (refusals.length) { outcome = 'Blocked'; basis = 'The gateway refused a call for this step, so it cannot be Passed.'; }
    else if (!agent) {
      outcome = runStopped ? 'Blocked' : 'NotExecuted';
      basis = runStopped ? `The run stopped before this step: ${scrub(runStopped).slice(0, 200)}` : 'The agent did not report this step.';
    } else if (agent.status === 'blocked') { outcome = 'Blocked'; basis = 'The agent reported the step blocked.'; }
    else if (agent.status === 'skipped') { outcome = 'NotExecuted'; basis = 'The agent reported the step skipped.'; }
    else if (!mine.length) { outcome = 'NotVerified'; basis = `The agent reported the step ${agent.status}, but the gateway stored no observation for it.`; }
    else if (agent.status === 'done') { outcome = 'Passed'; basis = `The agent reported the step done and the gateway stored ${mine.length} observation${mine.length === 1 ? '' : 's'} for it.`; }
    else { outcome = 'Failed'; basis = `The agent reported the step failed and the gateway stored ${mine.length} observation${mine.length === 1 ? '' : 's'} for it.`; }
    return {
      order: i.order, instruction: scrub(i.instruction), expectedResult: scrub(i.expected_result), testCaseIds: i.test_case_ids, requirementIds: i.requirement_ids,
      outcome, basis, agentStatus, agentNote: agent ? scrub(agent.note).slice(0, 400) : '', evidenceIds: evidence.filter((e) => e.stepOrder === i.order).map((e) => e.evidenceId), refusals,
    };
  });
  const testCases: StoryRunResults['testCases'] = story.test_cases_covered.map((c) => {
    const mine = steps.filter((s) => s.testCaseIds.includes(c.test_case_id));
    const outcome = mine.length ? (mine.every((s) => s.outcome === 'NotExecuted') ? 'NotExecuted' : worst(mine.map((s) => s.outcome))) : 'NotExecuted';
    const reasons = mine.filter((s) => s.outcome !== 'Passed').map((s) => `Step ${s.order} is ${s.outcome}: ${s.basis}`);
    return { testCaseId: c.test_case_id, title: scrub(c.title), outcome, stepOrders: mine.map((s) => s.order), reasons };
  });
  return { steps, testCases, agentSummary: report ? scrub(report.summary).slice(0, 1200) : '' };
}

export const countOutcomes = (xs: Array<{ outcome: StoryOutcome }>): Record<StoryOutcome, number> => {
  const out: Record<StoryOutcome, number> = { Passed: 0, Failed: 0, Blocked: 0, NotVerified: 0, NotExecuted: 0 };
  for (const x of xs) out[x.outcome] += 1;
  return out;
};
