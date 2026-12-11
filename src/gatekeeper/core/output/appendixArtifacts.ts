import { createHash } from 'node:crypto';
import path from 'node:path';
import type { Dossier } from '../schemas/dossier';
import type { ResourceSnapshot } from '../resources/schema';
import { SNAPSHOT_FILE } from '../resources/snapshot';
import { sessionStage, stageLabel, type SessionStage } from '../runtime/session';
import type { ClaudeRunOutcome, ClaudeRunRequest } from '../runtime/claude';
import { ArtifactRun, type ArtifactFile } from './artifacts';

/**
 * Stage 2 appendix records. Supporting, non-canonical files for one generate run, stored under
 * `<artifactRoot>/appendix/<story>/<run>/`, never in the run folder, so the run's manifest and hashes
 * are untouched.
 *
 * - `fetch.json` is a retrieval record: an index of what was collected, with pointers (hash and size)
 *   to the canonical files. It carries no ticket titles, descriptions, comments or URLs.
 * - `plan.json` is the ordered record of every Claude session of the run. It stores hashes of prompts,
 *   never the prompts, and no environment values or credentials.
 *
 * Both are written once. An existing appendix run is never overwritten or merged.
 */
export const APPENDIX_SCHEMA_VERSION = '1.0';
export const APPENDIX_DIR = 'appendix';
export const FETCH_FILE = 'fetch.json';
export const PLAN_FILE = 'plan.json';

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
const TOKENS_UNAVAILABLE = { availability: 'unavailable', reason: 'The runtime stream parser does not capture token counts.' } as const;

/** Names a thrown value without leaking absolute paths; long messages are truncated. */
export function describeAppendixError(error: unknown, max = 200): string {
  const e = error as { name?: unknown; code?: unknown; message?: unknown } | null;
  const label = typeof e?.code === 'string' ? e.code : typeof e?.name === 'string' ? e.name : 'Error';
  const raw = typeof e?.message === 'string' ? e.message : String(error);
  const clean = raw.replace(/[A-Za-z]:[\\/][^\s'"]*/g, '<path>').replace(/\/[^\s'"/]+(?:\/[^\s'"/]+)+/g, '<path>').replace(/[\r\n]+/g, ' ');
  return `${label}: ${clean.length > max ? `${clean.slice(0, max)}...` : clean}`;
}

export interface RecordedCall {
  sequence: number;
  callId: string;
  stage: SessionStage;
  label: string;
  attempt: number | null;
  startedAt: string;
  finishedAt: string;
  request: {
    requestedModel: string;
    toolProfile: string;
    timeoutMs: number;
    maxBudgetUsd: number;
    maxMcpOutputTokens: number;
    maxOutputTokens: number | null;
    jsonSchemaSha256: string;
    promptSha256: string;
    promptChars: number;
    systemPromptSha256: string;
    systemPromptChars: number;
  };
  outcome: ClaudeRunOutcome | null;
  thrown: string | null;
}

/** Records every Claude session request and outcome, in order, without altering either. */
export class SessionRecorder {
  readonly calls: RecordedCall[] = [];

  constructor(private readonly now: () => Date = () => new Date()) {}

  wrap<T extends (request: ClaudeRunRequest) => Promise<ClaudeRunOutcome>>(run: T): T {
    const wrapped = async (request: ClaudeRunRequest): Promise<ClaudeRunOutcome> => {
      const sequence = this.calls.length + 1;
      const stage = sessionStage(request.session);
      const attempt = request.session?.attempt;
      const record: RecordedCall = {
        sequence,
        callId: `C${String(sequence).padStart(3, '0')}`,
        stage,
        label: stageLabel(request.session),
        attempt: typeof attempt === 'number' ? attempt : null,
        startedAt: this.now().toISOString(),
        finishedAt: '',
        request: {
          requestedModel: request.model,
          toolProfile: request.toolProfile ?? 'ado-read',
          timeoutMs: request.timeoutMs,
          maxBudgetUsd: request.maxBudgetUsd,
          maxMcpOutputTokens: request.maxMcpOutputTokens,
          maxOutputTokens: request.maxOutputTokens ?? null,
          jsonSchemaSha256: sha256(JSON.stringify(request.jsonSchema)),
          promptSha256: sha256(request.prompt),
          promptChars: request.prompt.length,
          systemPromptSha256: sha256(request.appendSystemPrompt),
          systemPromptChars: request.appendSystemPrompt.length,
        },
        outcome: null,
        thrown: null,
      };
      this.calls.push(record);
      try {
        const outcome = await run(request);
        record.outcome = outcome;
        return outcome;
      } catch (error) {
        record.thrown = describeAppendixError(error);
        throw error;
      } finally {
        record.finishedAt = this.now().toISOString();
      }
    };
    return wrapped as T;
  }
}

const fileRef = (files: readonly ArtifactFile[], name: string): { file: string; sha256: string; bytes: number } | null => {
  const f = files.find((x) => x.name === name);
  return f ? { file: f.name, sha256: f.sha256, bytes: f.bytes } : null;
};

export interface AppendixContext {
  project: string;
  storyId: number;
  runId: string;
  recordedAt: string;
}

export function buildFetchRecord(ctx: AppendixContext, dossier: Dossier, snapshot: ResourceSnapshot | null, files: readonly ArtifactFile[]): Record<string, unknown> {
  const comments = (i: Dossier['items'][number]) => i.comments.map((c) => ({ id: c.id, createdDate: c.createdDate }));
  return {
    schemaVersion: APPENDIX_SCHEMA_VERSION,
    kind: 'retrieval-record',
    note: 'An index of what was retrieved. Requirement content is in the canonical discovery.json; this file carries no ticket text.',
    project: ctx.project,
    storyId: ctx.storyId,
    runId: ctx.runId,
    recordedAt: ctx.recordedAt,
    retrievedAt: dossier.retrievedAt,
    rootId: dossier.rootId,
    rootRevision: dossier.rootRevision,
    canonicalFiles: { discovery: fileRef(files, 'discovery.json'), resourcesSnapshot: fileRef(files, SNAPSHOT_FILE) },
    items: dossier.items.map((i) => ({
      id: i.id,
      type: i.type,
      rev: i.rev,
      state: i.state,
      role: i.role,
      depth: i.depth,
      retrievalStatus: i.retrievalStatus,
      parentId: i.parentId,
      commentCount: i.commentCount,
      commentsRetrieved: i.commentsRetrieved,
      comments: comments(i),
      hasDescription: i.description !== null,
      descriptionChars: i.description?.text.length ?? 0,
      hasAcceptanceCriteria: i.acceptanceCriteria !== null,
      acceptanceCriteriaChars: i.acceptanceCriteria?.text.length ?? 0,
      attachmentsNotRetrieved: i.attachments.length,
      stepCount: i.steps?.length ?? null,
    })),
    edges: dossier.edges.map((e) => ({ fromId: e.fromId, toId: e.toId, relationType: e.relationType, rel: e.rel })),
    artifactLinkCount: dossier.artifactLinks.length,
    existingTestCases: dossier.existingCoverage.map((c) => ({
      testCaseId: c.testCaseId, state: c.state, linkedToRoot: c.linkedToRoot, linkTypes: c.linkTypes, suites: c.suites, stepsRetrieved: c.stepsRetrieved,
    })),
    testPlan: dossier.testPlan,
    suites: dossier.suites.map((s) => ({ suiteId: s.suiteId, planId: s.planId, suiteType: s.suiteType, parentSuiteId: s.parentSuiteId, casesListed: s.casesListed })),
    searchCandidates: dossier.searchCandidates.map((c) => ({ id: c.id, type: c.type, alreadyLinked: c.alreadyLinked })),
    toolCalls: dossier.toolCalls.map((t) => ({ name: t.name, isError: t.isError, spilled: t.spilled, resultChars: t.resultChars })),
    completeness: dossier.completeness,
    retrievalWarnings: dossier.retrievalWarnings,
    supplementaryResources: snapshot
      ? {
        digest: snapshot.digest,
        collectionRevision: snapshot.collectionRevision,
        stagesRun: snapshot.stagesRun,
        entries: snapshot.resources.map((r) => ({ resourceId: r.resourceId, revision: r.revision, type: r.type, stages: r.stages, contentSha256: r.contentSha256, chars: r.chars })),
        excluded: snapshot.excluded.length,
      }
      : null,
  };
}

export interface PlanInput extends AppendixContext {
  command: string;
  runStatus: string;
  calls: readonly RecordedCall[];
  files: readonly ArtifactFile[];
  sourcePackSha256: string | null;
  snapshot: ResourceSnapshot | null;
}

export function buildPlanRecord(p: PlanInput): Record<string, unknown> {
  const generating = (c: RecordedCall) => c.stage === 'TestGeneration' || c.stage === 'TestRepair';
  const lastGeneration = [...p.calls].reverse().find(generating)?.sequence ?? null;
  let previousGeneration: number | null = null;
  const sessions = p.calls.map((c) => {
    const o = c.outcome;
    const structured = o?.result?.structuredOutput;
    const canonical = c.stage === 'RequirementAnalysis' || c.stage === 'RequirementDiscovery'
      ? 'analysis.json'
      : generating(c) && c.sequence === lastGeneration ? 'test-cases.json' : c.stage === 'TestReview' ? 'review.json' : null;
    const stored = canonical ? fileRef(p.files, canonical) : null;
    const repairOfSequence = c.stage === 'TestRepair' ? previousGeneration : null;
    if (generating(c)) previousGeneration = c.sequence;
    const status = c.thrown ? 'error' : o?.ok ? 'ok' : 'failed';
    return {
      sequence: c.sequence,
      callId: c.callId,
      purpose: { stage: c.stage, label: c.label },
      attempt: c.attempt,
      repair: c.stage === 'TestRepair',
      repairOfSequence,
      startedAt: c.startedAt,
      finishedAt: c.finishedAt,
      status,
      failure: o?.failure ? { kind: o.failure.kind, message: describeAppendixError({ message: o.failure.message }, 300).replace(/^Error: /, '') } : c.thrown ? { kind: 'exception', message: c.thrown } : null,
      model: { requested: c.request.requestedModel, reported: o?.init?.model ?? null },
      claudeCodeVersion: o?.init?.claudeCodeVersion ?? null,
      configuration: {
        toolProfile: c.request.toolProfile,
        timeoutMs: c.request.timeoutMs,
        maxBudgetUsd: c.request.maxBudgetUsd,
        maxMcpOutputTokens: c.request.maxMcpOutputTokens,
        maxOutputTokens: c.request.maxOutputTokens,
        jsonSchemaSha256: c.request.jsonSchemaSha256,
      },
      exposedTools: o?.init?.tools ?? [],
      input: {
        promptSha256: c.request.promptSha256,
        promptChars: c.request.promptChars,
        systemPromptSha256: c.request.systemPromptSha256,
        systemPromptChars: c.request.systemPromptChars,
        references: {
          sourcePackSha256: c.stage === 'TestGeneration' || c.stage === 'TestRepair' || c.stage === 'TestReview' ? p.sourcePackSha256 : null,
          supplementaryResourcesDigest: p.snapshot?.digest ?? null,
        },
      },
      output: {
        structuredOutputSha256: structured === undefined || structured === null ? null : sha256(JSON.stringify(structured)),
        storedIn: stored ? { file: stored.file, fileSha256: stored.sha256 } : null,
        note: canonical === null && generating(c) ? 'Superseded by a later attempt; its output is summarized in test-cases.json attempts only.' : null,
      },
      usage: {
        costUsd: o?.result?.totalCostUsd ?? null,
        turns: o?.result?.numTurns ?? null,
        durationMs: o?.result?.durationMs ?? o?.process.durationMs ?? null,
        tokenUsage: { availability: 'unavailable', inputTokens: null, outputTokens: null },
      },
    };
  });
  return {
    schemaVersion: APPENDIX_SCHEMA_VERSION,
    kind: 'generation-call-plan',
    note: 'Ordered record of every Claude session of this run. Prompt text is never stored, only hashes.',
    project: p.project,
    storyId: p.storyId,
    runId: p.runId,
    command: p.command,
    recordedAt: p.recordedAt,
    runStatus: p.runStatus,
    tokenUsage: TOKENS_UNAVAILABLE,
    totals: {
      sessions: sessions.length,
      costUsd: sessions.reduce((sum, s) => sum + (s.usage.costUsd ?? 0), 0),
      tokenUsage: { availability: 'unavailable', inputTokens: null, outputTokens: null },
    },
    sessions,
  };
}

/** Writes both records into a new appendix run folder. Throws if that folder already exists. */
export function writeAppendixRecords(artifactRoot: string, storyId: number, runId: string, records: { fetch: unknown; plan: unknown }): ArtifactFile[] {
  const appendix = new ArtifactRun(path.join(artifactRoot, APPENDIX_DIR), storyId, runId);
  appendix.create();
  appendix.writeJson(FETCH_FILE, records.fetch);
  appendix.writeJson(PLAN_FILE, records.plan);
  return appendix.files;
}
