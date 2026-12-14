import type { ToolProfile } from './claude';

/**
 * Milestone R.3: explicit job-stage metadata for Claude sessions.
 *
 * The orchestrator that builds a session request also describes it. The Workspace used to infer the
 * stage by matching phrases in the system prompt (`/SM1 execution planner/`, `/SM1 test execution agent/`,
 * `/Review the proposed test cases/`), so prompt wording decided what the UI reported. The descriptor
 * replaces that. It is filled in by trusted TypeScript only, never by the model and never from ticket,
 * page or model text.
 *
 * It is reporting metadata, not an authorization mechanism: tool exposure, permissions, guards and the
 * child environment are decided by the tool profile and the session specs alone, never by this value.
 */
export const SESSION_STAGES = [
  'RequirementDiscovery', 'RequirementAnalysis', 'TestGeneration', 'TestReview', 'TestRepair',
  'TestPublication', 'BrowserDiscovery', 'ExecutionPlanning', 'ExecutionStory', 'ExecutionStoryRun', 'PlaywrightPlanning', 'PlannerAgent', 'PlaywrightGeneration', 'TestExecution', 'Unknown',
] as const;
export type SessionStage = (typeof SESSION_STAGES)[number];

export interface SessionDescriptor {
  stage: SessionStage;
  storyId?: number;
  runId?: string;
  publicationId?: string;
  executionId?: string;
  caseId?: string;
  project?: string;
  toolProfile?: ToolProfile;
  /** Generation or repair attempt number, or the execution attempt ID. */
  attempt?: number | string;
}

/**
 * Workspace job labels. The labels the Workspace showed before R.3 are kept word for word; repair
 * attempts keep the test design label they had. Stages that never ran as Workspace jobs get their own.
 */
export const STAGE_LABELS: Readonly<Record<SessionStage, string>> = {
  RequirementDiscovery: 'fetching the story (read-only ADO session)',
  RequirementAnalysis: 'requirement analysis (tool-less session)',
  TestGeneration: 'test design (tool-less session)',
  TestRepair: 'test design (tool-less session)',
  TestReview: 'independent review (tool-less session)',
  TestPublication: 'publication write session (guarded)',
  BrowserDiscovery: 'browser discovery (browser session)',
  ExecutionPlanning: 'execution planning (tool-less session)',
  ExecutionStory: 'execution story (tool-less session)',
  ExecutionStoryRun: 'execution story run (browser session behind the SM1 gateway)',
  PlaywrightPlanning: 'Playwright test planning (guarded read-only browser session)',
  PlannerAgent: 'Playwright planner agent (standalone session, Playwright Test MCP, guarded by hooks)',
  PlaywrightGeneration: 'Playwright test generation (tool-less session)',
  TestExecution: 'test execution (browser session behind the SM1 gateway)',
  Unknown: 'Claude session (stage not described)',
};

/** A descriptor value is trusted only if its stage is one of the known literals; anything else is Unknown. */
export function sessionStage(descriptor: SessionDescriptor | undefined): SessionStage {
  const s = descriptor?.stage;
  return typeof s === 'string' && (SESSION_STAGES as readonly string[]).includes(s) ? s : 'Unknown';
}

export const stageLabel = (descriptor: SessionDescriptor | undefined): string => STAGE_LABELS[sessionStage(descriptor)];
