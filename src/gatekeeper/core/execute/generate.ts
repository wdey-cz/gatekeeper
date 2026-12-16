import path from 'node:path';
import { createHash } from 'node:crypto';
import type { GatekeeperConfig } from '../config';
import { automationInventory } from '../execution/knowledge';
import { fileSha256, sha256 } from '../publish/store';
import { decisionOf, type WorkingCase, type WorkspaceService } from '../publish/workspace';
import { textProblems } from '../resources/checks';
import type { ReviewService } from '../review/service';
import type { ClarificationContext } from '../review/clarifications';
import { resolveClaudeExecutable } from '../runtime/executable';
import { runClaude, type ClaudeRunOutcome, type ClaudeRunRequest } from '../runtime/claude';
import { applicationKnowledge, promptProjectContext } from '../../projects/context';
import { playwrightGeneratePrompt, playwrightGenerateSystemPrompt } from './prompt';
import { EXECUTE_SCHEMA_VERSION, PlaywrightGenerationOutput, playwrightGenerationJsonSchema, SPEC_PATH, type ExecuteState, type GenerationManifest } from './schema';
import { planClarifications, planKnowledge, type PlanProgress } from './service';
import { executionKnowledge } from './projectKnowledge';
import { referenceDataFor } from './referenceData';
import { ExecuteError, ExecuteStore } from './store';

/**
 * PlaywrightGenerateService (Playwright Tests workflow, Stage E4): turns the currently approved plan into Playwright specifications.
 *
 * Generation is tool-less: one Claude session with no tools receives only the approved plan text, the approved cases, test data names (never
 * values) and the existing Page Object inventory, and returns files and a structured test-to-case mapping. Nothing is executed or verified here,
 * and nothing is copied into the repository: the specifications are stored under `execute/generated/Gnnn/`.
 *
 * Before the session starts, the plan hash (plan.md and its revision against the approval) and every approved case revision and hash are
 * verified. The output is untrusted: every case ID is checked against the approved set, every path against the returned files, imports against
 * the existing Page Objects, environment variables against a fixed allowlist, and the mapping is never inferred from file or test names.
 * The generation is built in a staging folder and renamed into place only when complete; a failure leaves nothing. Earlier generations are
 * never touched.
 */

export const GENERATE_STEPS = [
  'Verifying the approved plan and cases',
  'Collecting the inputs',
  'Generating the Playwright specifications (tool-less session)',
  'Validating the files and the mapping',
  'Saving the generation',
] as const;
export const GENERATE_STEP_COUNT = GENERATE_STEPS.length;
/** The job stage text of step n: the Workspace reads the "n/5" from it. */
export const generateStage = (n: number, name: string): string => `Playwright generate ${n}/${GENERATE_STEP_COUNT}: ${name}`;

export interface PlaywrightGenerateDeps {
  now?: () => Date;
  /** Claude runner (the Workspace job's runner, or a fake in tests). */
  run?: (r: ClaudeRunRequest) => Promise<ClaudeRunOutcome>;
  executable?: string;
}

export interface GenerateOutcome {
  status: 'succeeded' | 'failed' | 'cancelled';
  generationId: string | null;
  failure: { kind: string; message: string } | null;
  issues: string[];
}

class Failure extends Error {
  constructor(readonly kind: string, message: string, readonly issues: string[] = []) { super(message); }
}
class Cancelled extends Error {}

/** Environment variables a generated spec may read, besides the data and application variables the backend names for the run. */
export const FIXED_ENV_NAMES: readonly string[] = ['ENV', 'PASSWORD', 'ORION_VALID_PASSWORD', 'SSO_EMAIL'];
const MAX_TOTAL_CHARS = 400_000;

/** The environment variable a spec reads for one test data item: GK_TESTDATA_ plus the upper-case name. */
export function dataEnvName(name: string): string {
  const base = name.normalize('NFKD').replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').toUpperCase().slice(0, 60);
  return `GK_TESTDATA_${base || 'ITEM'}`;
}
export const urlEnvName = (applicationId: string): string => `GK_URL_${applicationId.replace(/[^A-Za-z0-9]+/g, '_').toUpperCase()}`;

const oneLine = (s: string): string => s.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
function safeMessage(s: string, max: number): string {
  return oneLine(s).replace(/[A-Za-z]:\\[^\s'"`]*/g, '<path>').replace(/\/(?:Users|home)\/[^\s'"`]*/g, '<path>').replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, '<email>').replace(/[A-Za-z0-9_\-+/=]{32,}/g, '<token>').slice(0, max);
}

export interface GenerationContext {
  storyId: number;
  runId: string;
  planRevision: number;
  planSha256: string;
  /** Approved case IDs in plan order, with their titles (from the approved cases, never from the generator). */
  cases: Array<{ localCaseId: string; title: string }>;
  dataNames: string[];
  /** Environment variables the specs may read, in addition to the fixed ones. */
  extraEnvNames: string[];
  /** Absolute folder of the generation (only used to resolve imports; nothing is read from it). */
  generationDir: string;
  /** Absolute paths, without extension, of the modules a spec may import besides @playwright/test. */
  allowedImports: string[];
  /** Bare module specifiers a spec may import besides @playwright/test (for example a reserved runtime module). Absent: none. */
  allowedModules?: string[];
}

export interface ValidatedGeneration {
  files: Array<{ path: string; content: string; sha256: string; bytes: number }>;
  tests: GenerationManifest['tests'];
  mapping: GenerationManifest['mapping'];
  notes: string[];
}

const TITLE_CALL = /\btest\s*\(\s*(['"])((?:\\.|(?!\1)[^\\\n])*)\1/g;
const ANY_TEST_CALL = /(?<![\w.$])test\s*\(/g;
const unescapeTitle = (s: string): string => s.replace(/\\(.)/g, '$1');

/**
 * Validates the generator output against the approved cases and the files it returned. Returns the issues (identifiers and labels only, never
 * file content) or the validated generation. Pure: the same input gives the same result.
 */
export function validateGeneration(output: PlaywrightGenerationOutput, ctx: GenerationContext): { issues: string[]; value: ValidatedGeneration | null } {
  const issues: string[] = [];
  if (output.storyId !== ctx.storyId) issues.push(`storyId ${output.storyId} is not ${ctx.storyId}`);
  if (output.generationRunId !== ctx.runId) issues.push('generationRunId is not this run');
  if (output.planRevision !== ctx.planRevision) issues.push(`planRevision ${output.planRevision} is not the approved revision ${ctx.planRevision}`);
  if (output.planSha256 !== ctx.planSha256) issues.push('planSha256 is not the approved plan hash');

  const envAllowed = new Set<string>([...FIXED_ENV_NAMES, ...ctx.extraEnvNames]);
  const importAllowed = new Set(ctx.allowedImports.map((p) => path.resolve(p)));
  const modulesAllowed = new Set(ctx.allowedModules ?? []);
  const caseIds = new Set(ctx.cases.map((c) => c.localCaseId));
  const dataNames = new Set(ctx.dataNames);

  // ---- files
  const seenPaths = new Set<string>();
  let total = 0;
  const titlesOf = new Map<string, string[]>();
  for (const f of output.files) {
    if (!SPEC_PATH.test(f.path)) { issues.push(`file path "${safeMessage(f.path, 80)}" is not an allowed spec path (lowercase segments, at most four, ending in .spec.ts)`); continue; }
    const key = f.path.toLowerCase();
    if (seenPaths.has(key)) { issues.push(`file ${f.path} is returned more than once`); continue; }
    seenPaths.add(key);
    total += f.content.length;
    const where = (m: string) => `${f.path}: ${m}`;
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(f.content)) issues.push(where('contains control characters'));
    // imports: only @playwright/test and the existing Page Objects and helpers; no dynamic loading
    if (/\brequire\s*\(|\bimport\s*\(/.test(f.content)) issues.push(where('dynamic loading (require or import()) is not allowed'));
    for (const m of f.content.matchAll(/\bimport\s+(?:[^'"`;]*?\s+from\s+)?(['"])([^'"\n]+)\1/g)) {
      const spec = m[2];
      if (spec === '@playwright/test' || modulesAllowed.has(spec)) continue;
      if (!spec.startsWith('.')) { issues.push(where(`import of "${safeMessage(spec, 60)}" is not allowed; only @playwright/test and existing Page Objects may be imported`)); continue; }
      const resolved = path.resolve(ctx.generationDir, path.dirname(f.path), spec.replace(/\.(?:ts|js)$/, ''));
      if (!importAllowed.has(resolved)) issues.push(where(`import "${safeMessage(spec, 80)}" is not an existing Page Object or helper`));
    }
    if (/\bexport\s+\*?\s*from\b/.test(f.content)) issues.push(where('re-exports are not allowed'));
    if (/\beval\s*\(|new\s+Function\b|child_process|\bfs\b\s*\.|node:/.test(f.content)) issues.push(where('dynamic code, process or file access is not allowed'));
    // environment: only named variables, only from the allowlist
    if (/\bprocess\.(?!env\.[A-Za-z_]\w*)/.test(f.content)) issues.push(where('process may only be used to read a named environment variable (process.env.NAME)'));
    for (const m of f.content.matchAll(/\bprocess\.env\.([A-Za-z_]\w*)/g)) if (!envAllowed.has(m[1])) issues.push(where(`environment variable ${m[1]} is not allowed`));
    if (/\bprocess\.env\s*(?:\[|\)|,|;|=)/.test(f.content)) issues.push(where('process.env may only be read by name'));
    if (/https?:\/\//i.test(f.content)) issues.push(where('contains a URL; addresses come from the application environment variable'));
    if (/\bwaitForTimeout\s*\(|\bpage\.pause\s*\(/.test(f.content)) issues.push(where('fixed waits and pause are not allowed'));
    if (/\b(?:test|describe)\.(?:only|skip|fixme|fail)\b/.test(f.content) || /\.only\s*\(/.test(f.content)) issues.push(where('only, skip, fixme and fail are not allowed: a disabled test is not coverage'));
    // credential and personal-data labels on the code with allowed environment reads removed (those are references, not values)
    const labels = textProblems(f.content.replace(/\bprocess\.env\.[A-Za-z_]\w*/g, 'ENVVAR'), 0, false);
    if (labels.length) issues.push(where(`appears to contain ${labels.join(', ')}`));
    // test titles must be statically readable, so the declared tests can be checked against the file
    const calls = (f.content.match(ANY_TEST_CALL) ?? []).length;
    const titles = [...f.content.matchAll(TITLE_CALL)].map((m) => unescapeTitle(m[2]));
    if (calls !== titles.length) issues.push(where('every test title must be a plain string literal'));
    if (new Set(titles).size !== titles.length) issues.push(where('test titles must be unique within a file'));
    if (calls === 0) issues.push(where('contains no test'));
    titlesOf.set(f.path, titles);
  }
  if (total > MAX_TOTAL_CHARS) issues.push(`the files total more than ${MAX_TOTAL_CHARS} characters`);

  // ---- the declared tests and their mapping: validated, never inferred
  const declared = new Map<string, { caseIds: string[]; dataNames: string[] }>();
  for (const t of output.tests) {
    const key = `${t.file}\u0000${t.name}`;
    if (!titlesOf.has(t.file)) { issues.push(`test "${safeMessage(t.name, 60)}" names the file ${safeMessage(t.file, 80)}, which was not returned`); continue; }
    if (!titlesOf.get(t.file)!.includes(t.name)) issues.push(`test "${safeMessage(t.name, 60)}" is not a test title in ${t.file}`);
    if (declared.has(key)) issues.push(`test "${safeMessage(t.name, 60)}" in ${t.file} is declared more than once`);
    if (new Set(t.caseIds).size !== t.caseIds.length) issues.push(`test "${safeMessage(t.name, 60)}" lists a case more than once`);
    for (const id of t.caseIds) if (!caseIds.has(id)) issues.push(`test "${safeMessage(t.name, 60)}" maps to ${id}, which is not an approved case of this plan`);
    for (const n of t.dataNames) if (!dataNames.has(n)) issues.push(`test "${safeMessage(t.name, 60)}" reads test data "${safeMessage(n, 60)}", which is not a data item of the approved cases`);
    declared.set(key, { caseIds: [...t.caseIds], dataNames: [...t.dataNames] });
  }
  if (issues.length) return { issues: issues.slice(0, 20), value: null };

  // ---- the manifest tests in file order then source order; a test the generator did not declare is kept and is never mapped to a case
  const tests: GenerationManifest['tests'] = [];
  for (const f of output.files) {
    for (const name of titlesOf.get(f.path) ?? []) {
      const d = declared.get(`${f.path}\u0000${name}`);
      tests.push({ testId: `T${String(tests.length + 1).padStart(3, '0')}`, file: f.path, name: name.slice(0, 300), caseIds: d?.caseIds ?? [], dataNames: d?.dataNames ?? [], declared: !!d });
    }
  }
  if (tests.length > 300) return { issues: ['more than 300 tests were generated'], value: null };
  const mapped = ctx.cases.flatMap((c) => {
    const ids = tests.filter((t) => t.caseIds.includes(c.localCaseId)).map((t) => t.testId);
    return ids.length ? [{ localCaseId: c.localCaseId, title: c.title, testIds: ids }] : [];
  });
  if (mapped.length === 0) return { issues: ['no generated test covers an approved case'], value: null };
  const mappedIds = new Set(mapped.map((m) => m.localCaseId));
  const mapping: GenerationManifest['mapping'] = {
    mapped,
    unmappedCases: ctx.cases.filter((c) => !mappedIds.has(c.localCaseId)).map((c) => ({ localCaseId: c.localCaseId, title: c.title })),
    unmappedTests: tests.filter((t) => t.caseIds.length === 0).map((t) => t.testId),
  };
  const files = output.files.map((f) => {
    const content = f.content.endsWith('\n') ? f.content : `${f.content}\n`;
    return { path: f.path, content, sha256: createHash('sha256').update(content).digest('hex'), bytes: Buffer.byteLength(content) };
  });
  return { issues: [], value: { files, tests, mapping, notes: output.notes } };
}

export class PlaywrightGenerateService {
  private readonly store: ExecuteStore;
  private readonly now: () => Date;

  constructor(private readonly config: GatekeeperConfig, private readonly review: ReviewService, private readonly workspaces: Pick<WorkspaceService, 'read'>, private readonly deps: PlaywrightGenerateDeps = {}) {
    this.store = new ExecuteStore(config);
    this.now = deps.now ?? (() => new Date());
  }

  /**
   * Verifies everything that can be refused before a job starts, and returns what generation is built from. Reads only. The plan must be
   * approved; plan.md, the revision file and the approval must agree on one hash; and the approved cases must be exactly the revisions and
   * hashes the plan was made and approved for.
   */
  preflight(storyId: number, runId: string): { state: ExecuteState; planText: string; cases: WorkingCase[]; clarifications: ClarificationContext } {
    this.review.executeInputs(storyId, runId); // the run exists and is usable by this project
    const state = this.store.readState(storyId, runId);
    if (!state) throw new ExecuteError('not-found', 'No plan has been started for this run.');
    if (state.status !== 'approved' || !state.approved) throw new ExecuteError('invalid-state', 'Tests are generated only from an approved plan. Approve the plan first.');
    if (state.environment === null) throw new ExecuteError('invalid-state', 'The approved plan records no environment.');
    if (state.planRevision !== state.approved.planRevision) throw new ExecuteError('invalid-state', 'The newest plan revision is not the approved one. Approve the plan again.');
    const planText = this.store.readPlanMd(storyId, runId);
    if (planText === null) throw new ExecuteError('invalid-state', 'plan.md is missing for an approved plan; it is not repaired.');
    if (sha256(planText) !== state.approved.planSha256) throw new ExecuteError('invalid-state', 'plan.md does not match the approved plan hash. Revoke and approve the plan again.');
    const revisionText = this.store.readRevision(storyId, runId, state.approved.planRevision);
    if (revisionText === null || sha256(revisionText) !== state.approved.planSha256) throw new ExecuteError('invalid-state', 'The approved plan revision does not match its recorded hash.');
    const cases = (this.workspaces.read(storyId, runId)?.cases ?? []).filter((c) => decisionOf(c) === 'approved');
    const current = cases.map((c) => `${c.localCaseId}:${c.revision}:${c.contentHash}`).sort();
    const bound = state.cases.map((c) => `${c.localCaseId}:${c.revision}:${c.contentHash}`).sort();
    if (current.length === 0 || current.length !== bound.length || current.some((v, i) => v !== bound[i])) throw new ExecuteError('invalid-state', 'The approved test cases changed after the plan was approved. Plan and approve again.');
    const clarifications = planClarifications(this.review, state);
    if (clarifications.stale) throw new ExecuteError('invalid-state', clarifications.reason ?? 'Review answers changed after the plan was made. Plan and approve again.');
    const knowledge = planKnowledge(this.config.project, state);
    if (knowledge.stale) throw new ExecuteError('invalid-state', knowledge.reason ?? 'Project knowledge changed after the plan was made. Plan and approve again.');
    return { state, planText, cases, clarifications: clarifications.context };
  }

  async generate(input: { storyId: number; runId: string; actor: string; progress: PlanProgress }): Promise<GenerateOutcome> {
    const { storyId, runId, progress } = input;
    const started = this.now();
    const stepNo = { n: 0 };
    const step = (n: number): void => {
      if (progress.signal?.aborted) throw new Cancelled();
      stepNo.n = n;
      progress.stage(generateStage(n, GENERATE_STEPS[n - 1]));
    };
    let base: ExecuteState | null = null;
    try {
      step(1);
      const pre = this.preflight(storyId, runId);
      base = pre.state;
      await this.store.mutate(storyId, runId, () => {
        this.store.appendAudit(storyId, runId, { at: started.toISOString(), actor: input.actor, action: 'generation-requested', workspaceRevision: pre.state.revision, details: { planRevision: pre.state.approved!.planRevision, planSha256: pre.state.approved!.planSha256 } });
      });
      const approved = pre.state.approved!;
      const project = this.config.project;

      step(2);
      const planner = this.review.executeInputs(storyId, runId);
      const ids = pre.cases.map((c) => c.localCaseId);
      const testData = planner.testData.filter((d) => d.caseIds.some((id) => ids.includes(id)))
        .map((d) => ({ name: d.name, descriptions: d.descriptions, kind: d.kind, valueSupplied: d.status === 'supplied', neededByCases: d.caseIds.filter((id) => ids.includes(id)), environmentVariable: dataEnvName(d.name) }));
      const approvedCases = pre.cases.map((c) => {
        const k = c.case;
        return { localCaseId: c.localCaseId, title: k.title, objective: k.objective, product: k.product, functionalArea: k.functionalArea, priority: k.priority, category: k.category, preconditions: k.preconditions, steps: k.steps, requirementIds: k.requirementIds, scenarioIds: k.scenarioIds, executionFeasibility: k.executionFeasibility, feasibilityNotes: k.feasibilityNotes, blockers: k.blockers };
      });
      const inventory = automationInventory(this.config.repoRoot, { pageObjectRoots: ['src/pages'], stepDefinitionRoots: [] });
      const generationDir = this.store.generationDir(storyId, runId, 'G001'); // every generation folder has the same depth
      const toRepo = path.relative(generationDir, this.config.repoRoot).split(path.sep).join('/');
      const pageObjects = inventory.pageObjects.map((p) => ({ className: p.className, methods: p.methods, importFromGenerationRoot: `${toRepo}/${p.file.replace(/\.ts$/, '')}` }));
      const helper = 'src/support/helpers/actions';
      const allowedImports = [...inventory.pageObjects.map((p) => path.join(this.config.repoRoot, ...p.file.replace(/\.ts$/, '').split('/'))), path.join(this.config.repoRoot, ...helper.split('/'))];
      const urlVars = project.applications.map((a) => ({ application: a.id, environmentVariable: urlEnvName(a.id) }));
      const extraEnvNames = [...testData.map((d) => d.environmentVariable), ...urlVars.map((u) => u.environmentVariable)];
      const conventions = {
        files: 'Return only .spec.ts files. Paths are lowercase, relative, at most four segments, for example orion/registry.spec.ts. Nothing is written outside the generation folder.',
        imports: `Only '@playwright/test' and the existing modules in AUTOMATION_INVENTORY. A path is relative to the spec's own folder: for a file at the top of the generation folder use importFromGenerationRoot as given, and add one "../" for every folder the spec is nested in. The shared helper Actions is at ${toRepo}/${helper} (same rule).`,
        environmentVariables: { testData: testData.map((d) => d.environmentVariable), applicationAddresses: urlVars, authentication: FIXED_ENV_NAMES, rule: 'Read only by name (process.env.NAME). No other variable, no URL literal, no credential, no data value.' },
        tests: 'test(...) titles are plain string literals, begin with the plan scenario number, and are unique within a file. No only, skip, fixme or fail. List every test in "tests" with its file, exact title, the approved caseIds it covers and the data names it reads.',
        limits: { files: 30, charactersPerFile: 60_000, charactersInTotal: MAX_TOTAL_CHARS, tests: 300 },
      };
      const context = { storyId, generationRunId: runId, environment: pre.state.environment ?? '', plan: { revision: approved.planRevision, sha256: approved.planSha256 }, project: { id: project.id }, applications: promptProjectContext(project, 'planning').applications, applicationKnowledge: applicationKnowledge(project), storage: 'The files are stored under the run folder and are not executed or copied into the repository in this step.' };
      const skillPath = path.resolve(path.dirname(this.config.execution.planSkillPath), '..', 'gatekeeper-playwright-generate', 'SKILL.md');

      step(3);
      const g = this.config.generation;
      const outcome = await (this.deps.run ?? runClaude)({
        executable: this.deps.executable ?? resolveClaudeExecutable(this.config.claudePath),
        cwd: this.config.repoRoot,
        prompt: playwrightGeneratePrompt(skillPath, storyId, { context, plan: pre.planText, approvedCases, testData, automationInventory: { pageObjects, notes: ['Page Object hosts are not listed on purpose: addresses come from the environment variables.'] }, conventions, project: promptProjectContext(project, 'planning'), clarifications: pre.clarifications, projectKnowledge: executionKnowledge(project), referenceData: referenceDataFor(this.config, storyId, runId, pre.cases) }),
        appendSystemPrompt: playwrightGenerateSystemPrompt(storyId, runId, pre.state.environment ?? '', ids, project.id, approved.planRevision, approved.planSha256),
        jsonSchema: playwrightGenerationJsonSchema(),
        model: this.config.model,
        timeoutMs: this.config.timeoutMs,
        maxBudgetUsd: g.generateBudgetUsd,
        maxMcpOutputTokens: this.config.maxMcpOutputTokens,
        // Isolated: no tools, no MCP servers, no files; the only tool is StructuredOutput.
        toolProfile: 'none',
        maxOutputTokens: g.maxOutputTokens,
        session: { stage: 'PlaywrightGeneration', storyId, runId, toolProfile: 'none' },
        ...(progress.signal ? { signal: progress.signal } : {}),
        onProgress: (e) => { if (e.kind === 'tool') progress.log(`tool call: ${e.detail ?? ''}`); },
      });
      if (progress.signal?.aborted || outcome.failure?.kind === 'cancelled') throw new Cancelled();
      if (!outcome.ok) throw new Failure('session', `The generator session failed: ${outcome.failure?.kind ?? 'unknown'}.`);

      step(4);
      const parsed = PlaywrightGenerationOutput.safeParse(outcome.result?.structuredOutput);
      if (!parsed.success) throw new Failure('invalid-output', 'The generator output does not match the required structure.', parsed.error.issues.slice(0, 10).map((i) => `${i.path.join('.')}: ${i.message}`.slice(0, 300)));
      const valid = validateGeneration(parsed.data, {
        storyId, runId, planRevision: approved.planRevision, planSha256: approved.planSha256,
        cases: pre.cases.map((c) => ({ localCaseId: c.localCaseId, title: c.case.title })), dataNames: testData.map((d) => d.name), extraEnvNames, generationDir, allowedImports,
      });
      if (!valid.value) throw new Failure('invalid-output', 'The generated specifications were refused by validation; nothing was stored.', valid.issues);

      step(5);
      const ended = this.now();
      const generationId = await this.store.mutate(storyId, runId, () => {
        // The plan, its approval and the approved cases must still be exactly what the session was given.
        const now = this.store.readState(storyId, runId);
        if (!now || now.revision !== base!.revision || now.status !== 'approved' || now.approved?.planSha256 !== approved.planSha256) throw new Failure('stale', 'The plan changed while the tests were being generated; nothing was stored. Generate again.');
        this.store.clearStaging(storyId, runId);
        const id = this.store.nextGenerationId(storyId, runId);
        const manifest: GenerationManifest = {
          schemaVersion: EXECUTE_SCHEMA_VERSION, ...(project.id ? { project: project.id } : {}), storyId, runId, generationId: id, createdAt: ended.toISOString(), environment: now.environment!,
          plan: { revision: approved.planRevision, sha256: approved.planSha256 }, cases: now.cases,
          generator: { model: outcome.init?.model ?? null, costUsd: outcome.result?.totalCostUsd ?? null, turns: outcome.result?.numTurns ?? null, durationMs: Math.max(0, ended.getTime() - started.getTime()), skillSha256: fileSha256(skillPath) },
          files: valid.value!.files.map((f) => ({ path: f.path, sha256: f.sha256, bytes: f.bytes })), tests: valid.value!.tests, mapping: valid.value!.mapping, notes: valid.value!.notes.map((n) => safeMessage(n, 400)),
        };
        const manifestSha = this.store.commitGeneration(storyId, runId, id, valid.value!.files, manifest);
        const next: ExecuteState = { ...now, revision: now.revision + 1, latestGeneration: id, updatedAt: ended.toISOString() };
        this.store.writeState(next);
        this.store.appendAudit(storyId, runId, { at: ended.toISOString(), actor: input.actor, action: 'generation-saved', workspaceRevision: next.revision, details: { generationId: id, planRevision: approved.planRevision, planSha256: approved.planSha256, manifestSha256: manifestSha, files: manifest.files.length, tests: manifest.tests.length, mappedCases: manifest.mapping.mapped.length, unmappedCases: manifest.mapping.unmappedCases.length, unmappedTests: manifest.mapping.unmappedTests.length } });
        return id;
      });
      return { status: 'succeeded', generationId, failure: null, issues: [] };
    } catch (error) {
      const cancelled = error instanceof Cancelled;
      const failure = cancelled ? { kind: 'cancelled', message: 'Generation was cancelled; nothing was stored.' }
        : error instanceof Failure ? { kind: error.kind, message: safeMessage(error.message, 400) }
        : error instanceof ExecuteError ? { kind: error.code, message: safeMessage(error.message, 400) }
        : { kind: 'unexpected', message: `An unexpected error stopped generation at step ${stepNo.n || 1}; nothing was stored.` };
      const issues = error instanceof Failure ? error.issues.map((i) => safeMessage(i, 300)) : [];
      if (base) {
        try {
          await this.store.mutate(storyId, runId, () => {
            this.store.clearStaging(storyId, runId);
            this.store.appendAudit(storyId, runId, { at: this.now().toISOString(), actor: cancelled || !(error instanceof Failure) ? 'gatekeeper' : 'gatekeeper', action: cancelled ? 'generation-cancelled' : 'generation-failed', workspaceRevision: base!.revision, details: { kind: failure.kind, step: stepNo.n || 1, issues: issues.length } });
          });
        } catch { /* the failure itself is reported; the audit entry is best effort */ }
      }
      // A refusal before the session starts (nothing approved, hashes changed) is the caller's error, not a failed job.
      if (!base && error instanceof ExecuteError) throw error;
      return { status: cancelled ? 'cancelled' : 'failed', generationId: null, failure, issues };
    }
  }
}
