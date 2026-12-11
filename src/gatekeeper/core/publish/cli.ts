import { readFileSync } from 'node:fs';
import path from 'node:path';
import { AdoApiError, AdoClient } from '../../../utils/ado/adoClient';
import { TestManagementError, TestManagementService } from '../../../utils/ado/testManagement';
import { describeConfig, loadAdoConnection, MissingPatError, readEnvSources, requirePat, type TestManagementConfig } from '../../../utils/ado/testManagementConfig';
import { ConfigError } from '../../../utils/ado/testManagementConfig';
import { loadConfig, frameworkEnvSources, type GatekeeperConfig } from '../config';
import { AdoProjectError, resolveStoryForCommand } from '../adoTargets';
import { InputError, STORY_ENV, storyFromEnv } from '../input';
import { AdoTargetService } from './adoTarget';
import { PublicationExecutor, type PublicationResults } from './execute';
import { ClaudeMcpWriter, type McpWriter } from './mcpWriter';
import { PublicationError, PublicationPlanner, readStoredPlan, selectRun, type PublicationPlan } from './plan';
import { RegistryStore } from './registry';
import { listRuns } from './runs';
import { assertRunId, hashOf, StaleRevisionError, StoreError } from './store';
import {
  blockingGlobalFindings, caseBlockingFindings, defaultActor, ResolutionKind, WorkspaceError, WorkspaceService,
  type Workspace, type WorkspaceEvaluation,
} from './workspace';

/**
 * Console entry points for SM1 review workspaces (sm1:workspace) and publication (sm1:publish).
 * Publication previews by default and writes only with an approved plan, --apply and ADO_ALLOW_WRITES.
 * Nothing here reruns analysis or generation. The PAT stays in this process (Authorization header only).
 */

export const EXIT = { ok: 0, failure: 1, invalid: 2, selection: 3, auth: 4, writesDisabled: 5, partial: 6, stale: 7, blocked: 8, usage: 64 } as const;

export class UsageError extends Error {}

export interface Io { out: (text: string) => void; err: (text: string) => void }

export interface CliDeps {
  env?: NodeJS.ProcessEnv;
  repoRoot?: string;
  /** Milestone R.4: the selected project (default: the registry's default project, SM1). */
  project?: import('../../projects/context').ProjectContext;
  config?: GatekeeperConfig;
  tmConfig?: TestManagementConfig;
  client?: AdoClient;
  writer?: McpWriter;
  workspaces?: WorkspaceService;
  actor?: string;
  now?: () => Date;
}

interface Parsed { positionals: string[]; values: Record<string, string>; flags: Set<string> }

export const VALUE_OPTS: ReadonlySet<string> = new Set(['--run', '--case', '--file', '--reason', '--expected-revision', '--expected-case-revision', '--expected-hash', '--note', '--finding', '--kind', '--rationale', '--revision', '--suite', '--new-suite', '--parent', '--configurations', '--publication', '--plan-sha', '--approve-extend', '--approve-link', '--confirm-suite']);
const FLAG_OPTS = new Set(['--json', '--apply', '--approve-suite-creation']);

export function parse(argv: readonly string[]): Parsed {
  const positionals: string[] = [];
  const values: Record<string, string> = {};
  const flags = new Set<string>();
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (FLAG_OPTS.has(a)) { flags.add(a); continue; }
    if (VALUE_OPTS.has(a)) {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith('--')) throw new UsageError(`${a} needs a value.`);
      if (a in values) throw new UsageError(`${a} was given more than once.`);
      values[a] = v; i += 1; continue;
    }
    if (a.startsWith('--')) throw new UsageError(`Unknown option ${a}.`);
    positionals.push(a);
  }
  return { positionals, values, flags };
}

const int = (raw: string | undefined, name: string): number => {
  if (raw === undefined || !/^\d{1,10}$/.test(raw.trim()) || !Number.isSafeInteger(Number(raw)) || Number(raw) <= 0) throw new UsageError(`${name} must be a positive integer.`);
  return Number(raw);
};
const intOrZero = (raw: string | undefined, name: string): number => (raw !== undefined && raw.trim() === '0' ? 0 : int(raw, name));
const ids = (raw: string | undefined, name: string): number[] => (raw === undefined ? [] : raw.split(',').map((p) => p.trim()).filter(Boolean).map((p) => int(p, name)));
const need = (p: Parsed, name: string): string => { const v = p.values[name]; if (v === undefined) throw new UsageError(`${name} is required.`); return v; };
/** Story ID from the argument, or ADO_STORY when the argument is omitted. */
function storyArg(raw: string | undefined, deps: CliDeps, io: Io): number {
  if (raw !== undefined) return int(raw, 'Story ID');
  const fromEnv = storyFromEnv(gatekeeperConfig(deps).target, deps.repoRoot ?? process.cwd(), deps.env ?? process.env);
  if (!fromEnv) throw new UsageError(`Give a story ID or set ${STORY_ENV}.`);
  io.err(`Using story ${fromEnv.storyId} from ${STORY_ENV}.
`);
  return fromEnv.storyId;
}
/**
 * The story and the configuration to use for it. With several configured projects the project comes from the
 * story: a full URL, or a bare ID whose stored runs record the project. It is never guessed.
 */
function storyAndConfig(raw: string | undefined, deps: CliDeps, io: Io): { storyId: number; config: GatekeeperConfig } {
  const base = gatekeeperConfig(deps);
  if (base.targets.length > 1) {
    const r = resolveStoryForCommand(raw === undefined ? [] : [raw], base, 'existing', deps.repoRoot ?? process.cwd(), deps.env ?? process.env);
    if (r.input.source === 'env') io.err(`Using story ${r.input.storyId} from ${STORY_ENV}.\n`);
    return { storyId: r.input.storyId, config: r.config };
  }
  return { storyId: storyArg(raw, deps, io), config: base };
}
const caseRef = (raw: string): string => { if (!/^TC-\d{3,}$/.test(raw)) throw new UsageError('--case must be a local case ID such as TC-001.'); return raw; };
const readJsonArg = (file: string, repoRoot: string): unknown => {
  const full = path.resolve(repoRoot, file);
  try { return JSON.parse(readFileSync(full, 'utf8')) as unknown; } catch (error) { throw new UsageError(`${file} is not readable JSON: ${(error as Error).message}`); }
};

function gatekeeperConfig(deps: CliDeps): GatekeeperConfig {
  if (deps.config) return deps.config;
  const repoRoot = deps.repoRoot ?? process.cwd();
  // Only framework settings, ADO target keys and deprecated aliases are kept; the PAT is never placed here.
  return loadConfig(frameworkEnvSources(repoRoot, deps.env ?? process.env), repoRoot, deps.project);
}

function codeFor(error: unknown): number {
  if (error instanceof UsageError || error instanceof InputError || error instanceof AdoProjectError) return EXIT.usage;
  if (error instanceof MissingPatError) return EXIT.auth;
  if (error instanceof ConfigError) return EXIT.usage;
  if (error instanceof StaleRevisionError) return EXIT.stale;
  if (error instanceof WorkspaceError) return error.code === 'unauthorized' ? EXIT.auth : error.code === 'blocked' ? EXIT.blocked : EXIT.invalid;
  if (error instanceof PublicationError) {
    return ({ 'run-selection': EXIT.selection, 'not-found': EXIT.invalid, invalid: EXIT.invalid, blocked: EXIT.blocked, stale: EXIT.stale, unauthorized: EXIT.auth, 'writes-disabled': EXIT.writesDisabled } as const)[error.code];
  }
  if (error instanceof TestManagementError) return error.code === 'writes-disabled' ? EXIT.writesDisabled : EXIT.invalid;
  if (error instanceof AdoApiError) return error.kind === 'auth' ? EXIT.auth : EXIT.failure;
  if (error instanceof StoreError) return EXIT.invalid;
  return EXIT.failure;
}

// ---------------------------------------------------------------- rendering

function renderWorkspace(ws: Workspace, ev: WorkspaceEvaluation): string[] {
  const lines = [
    `Workspace for story ${ws.storyId}, run ${ws.runId} (workspace revision ${ws.revision}; run status ${ws.source.runStatus}; review ${ws.source.reviewStatus}; designed from story revision ${ws.source.rootRevision ?? 'unknown'}${ws.storyReassessment ? `, reassessed for ${ws.storyReassessment.toRevision}` : ''})`,
    `States: ${Object.entries(ev.counts).filter(([, n]) => n > 0).map(([s, n]) => `${s} ${n}`).join(', ')}`,
  ];
  if (ev.blockingGlobal.length) lines.push(`Blocking global findings: ${ev.blockingGlobal.join(', ')}`);
  for (const i of ev.globalIssues) lines.push(`  [${i.severity}] ${i.path}: ${i.message}`);
  for (const c of ws.cases) {
    const t = c.case;
    lines.push('', `${c.localCaseId}  ${t.title}`);
    lines.push(`  state ${c.state} | revision ${c.revision} | content ${c.contentHash.slice(0, 12)} | ${c.origin} | ${t.disposition}${t.existingTestCaseIds.length ? ` ${t.existingTestCaseIds.join(',')}` : ''} | priority ${t.priority} | ${t.category}${c.contentHash !== c.originalContentHash ? ' | edited' : ''}`);
    if (c.approval) lines.push(`  approved by ${c.approval.by} at ${c.approval.at} for revision ${c.approval.caseRevision}`);
    if (c.exclusion) lines.push(`  excluded: ${c.exclusion.reason}`);
    if (c.publication) lines.push(`  publication ${c.publication.publicationId}: ${c.publication.status}${c.publication.adoTestCaseId ? ` (ADO ${c.publication.adoTestCaseId})` : ''}`);
    lines.push(`  objective: ${t.objective}`);
    if (t.preconditions.length) lines.push(`  preconditions: ${t.preconditions.join(' | ')}`);
    t.steps.forEach((s, i) => lines.push(`  ${i + 1}. ${s.action}`, `     => ${s.expectedResult || '(no expected result)'}`));
    for (const f of caseBlockingFindings(ws, c.localCaseId)) lines.push(`  BLOCKED by ${f.findingId} (${f.severity}): ${f.description}`);
    for (const i of ev.caseIssues[c.localCaseId] ?? []) lines.push(`  [${i.severity}] ${i.message}`);
    const r = ev.readiness[c.localCaseId];
    if (r && !r.ready && ['Draft', 'NeedsReview'].includes(c.state)) lines.push(`  not ready: ${r.reasons.join('; ')}`);
  }
  lines.push('', 'Findings:');
  for (const f of ws.findings) {
    lines.push(`  ${f.findingId} [${f.severity}${f.global ? ', global' : ''}] ${f.testCaseIds.join(', ') || '-'}: ${f.description}`);
    if (f.correction) lines.push(`      suggested: ${f.correction}`);
    lines.push(`      ${f.resolution ? `${f.resolution.kind} by ${f.resolution.by} (${f.resolution.rationale})` : 'UNRESOLVED'}`);
  }
  const uncovered = ev.coverage.targets.filter((r) => r.generatedCaseIds.length === 0 && r.existingTestCaseIds.length === 0).map((r) => r.targetId);
  lines.push('', `Coverage (recomputed from the working copy): ${ev.coverage.targets.length} target(s); without any case: ${uncovered.join(', ') || 'none'}`);
  return lines;
}

function renderPlan(plan: PublicationPlan, sha: string): string[] {
  const d = plan.destination;
  const lines = [
    `Publication plan ${plan.publicationId} for story ${plan.storyId} "${plan.story.title ?? '?'}" (live revision ${plan.story.liveRevision ?? '?'}, designed from ${plan.story.analysedRevision ?? '?'})`,
    `Run ${plan.generationRunId} (${plan.runStatus}); workspace revision ${plan.workspaceRevision}`,
    `Destination: ${d.organization}/${d.project}, plan ${d.planId} "${d.planName}"; ${plan.adoTarget ? `selected parent suite ${plan.adoTarget.suiteId} ${plan.adoTarget.suitePath} (destination record revision ${plan.adoTarget.revision})` : `application suite ${d.parentSuite ? `${d.parentSuite.id} ${d.parentSuite.path}` : 'not derived'}`}`,
    d.mode === 'existing'
      ? `  Suite: reuse existing static suite ${d.suite ? `${d.suite.id} ${d.suite.path}` : '(unresolved)'} [${d.source}: ${d.rationale}]`
      : `  Suite: CREATE new static suite "${d.proposedSuite?.name}" under ${d.proposedSuite?.parentId} ${d.proposedSuite?.parentPath} [${d.source}: ${d.rationale}]`,
    `  Configurations: ${plan.configurations.ids.join(', ') || 'none'} (${plan.configurations.source})`,
    `  Conventions learned from ${plan.conventions.sampledCaseIds.length} case(s) [${plan.conventions.sampleSources.join('; ')}]; story relationship: ${plan.conventions.relationship.rel ?? 'UNKNOWN'}${plan.conventions.relationship.source === 'default' ? ' (default, SM1_DEFAULT_LINK_TYPE)' : ''} ${JSON.stringify(plan.conventions.relationship.counts)}`,
    '',
  ];
  for (const c of plan.cases) {
    lines.push(`${c.localCaseId} ${c.action.toUpperCase()}${c.adoTestCaseIds.length ? ` ADO ${c.adoTestCaseIds.join(',')}` : ''}: ${c.title}`);
    lines.push(`  revision ${c.caseRevision}, content ${c.contentHash.slice(0, 12)}, marker ${c.marker}; link ${c.relationship.status}${c.relationship.mcpLinkType ? ` (${c.relationship.mcpLinkType})` : ''}; suite ${c.suiteAssignment}`);
    if (c.create) {
      const fields = (c.create.input.fields as Array<{ name: string; value: unknown }>).filter((f) => !['Microsoft.VSTS.TCM.Steps', 'System.Description'].includes(f.name));
      lines.push(`  fields: ${fields.map((f) => `${f.name}=${String(f.value)}`).join('; ')}`);
    }
    if (c.extend) {
      lines.push(`  EXTEND existing ${c.extend.adoTestCaseId} "${c.extend.title}" at revision ${c.extend.adoRev}: steps before (${c.extend.before.length}) -> after (${c.extend.after.length})`);
      c.extend.before.forEach((s, i) => lines.push(`    - ${i + 1}. ${s.action} => ${s.expectedResult}`));
      c.extend.after.forEach((s, i) => lines.push(`    + ${i + 1}. ${s.action} => ${s.expectedResult}`));
    }
    for (const n of c.notes) lines.push(`  note: ${n}`);
  }
  if (plan.excluded.length) lines.push('', `Excluded: ${plan.excluded.map((e) => `${e.localCaseId} (${e.reason})`).join('; ')}`);
  if (plan.notIncluded.length) lines.push(`Not approved (not published): ${plan.notIncluded.map((e) => `${e.localCaseId} ${e.state}`).join(', ')}`);
  lines.push('', `Writes if applied: suite creation ${plan.writes.suiteCreation ? 'yes' : 'no'}, create ${plan.writes.createWorkItems}, extend ${plan.writes.extendWorkItems}, links ${plan.writes.links}, suite assignments ${plan.writes.suiteAssignments}; MCP tools: ${plan.writes.tools.join(', ') || 'none'}`);
  for (const w of plan.warnings) lines.push(`WARNING: ${w}`);
  for (const b of plan.blockers) lines.push(`BLOCKER [${b.code}]${b.localCaseId ? ` ${b.localCaseId}` : ''}: ${b.message}`);
  lines.push('', `Plan SHA-256: ${sha}`);
  if (plan.blockers.length === 0) {
    const ext = plan.cases.filter((c) => c.extend).map((c) => c.extend!.adoTestCaseId);
    const links = plan.cases.filter((c) => c.relationship.status === 'needs-approval').flatMap((c) => c.relationship.targets);
    lines.push(`Approve: sm1:publish -- approve ${plan.storyId} --publication ${plan.publicationId} --plan-sha ${sha}${plan.writes.suiteCreation ? ' --approve-suite-creation' : ''}${ext.length ? ` [--approve-extend ${ext.join(',')}]` : ''}${links.length ? ` [--approve-link ${links.join(',')}]` : ''}`);
    lines.push(`Then:    sm1:publish -- ${plan.storyId} --publication ${plan.publicationId} --apply${plan.adoTarget ? ` --confirm-suite ${plan.adoTarget.suiteId}` : ' --confirm-suite <selected suite ID>'}`);
  } else lines.push('The plan has blockers and cannot be approved.');
  return lines;
}

function renderResults(r: PublicationResults): string[] {
  const lines = [`Publication ${r.publicationId}: ${r.status.toUpperCase()} (suite ${r.suite.id ?? '-'} ${r.suite.path ?? ''}${r.suite.created ? ', created' : ''})`];
  for (const c of r.cases) {
    lines.push(`  ${c.localCaseId} ${c.action} -> ${c.outcome}${c.adoTestCaseIds.length ? ` ADO ${c.adoTestCaseIds.join(',')}` : ''}; points ${c.testPointIds.join(',') || '-'}; ${c.verification}`);
    for (const [k, o] of Object.entries(c.ops)) if (o) lines.push(`      ${k}: ${o.status}${o.verified ? ' (verified)' : ''} ${o.detail}`);
    for (const m of c.messages) lines.push(`      ${m}`);
  }
  for (const s of r.securityFindings) lines.push(`SECURITY: ${s}`);
  for (const e of r.errors) lines.push(`ERROR: ${e}`);
  return lines;
}

// ---------------------------------------------------------------- commands

export async function runWorkspaceCli(argv: readonly string[], io: Io, deps: CliDeps = {}): Promise<number> {
  let json = false;
  try {
    const p = parse(argv);
    json = p.flags.has('--json');
    const [command, storyRaw] = p.positionals;
    if (!command) throw new UsageError('Usage: sm1:workspace -- <list-runs|init|show|edit|add-case|exclude|restore|ready|approve|revoke|resolve|reassess|review|audit> <storyId> [--run <runId>] ...');
    const { storyId, config } = storyAndConfig(storyRaw, deps, io);
    const workspaces = deps.workspaces ?? new WorkspaceService(config, { now: deps.now });
    const actor = deps.actor ?? defaultActor();
    const out = (data: unknown, lines: string[]): number => { io.out(json ? `${JSON.stringify(data, null, 2)}\n` : `${lines.join('\n')}\n`); return EXIT.ok; };
    if (command === 'list-runs') {
      const runs = listRuns(config.artifactRoot, storyId);
      return out(runs, runs.map((r) => `${r.runId}  ${r.command ?? '?'}  ${r.status}  design ${r.hasDesign ? (r.designValid ? 'valid' : 'invalid') : '-'}  ${r.testCases} case(s)  review ${r.reviewStatus ?? '-'}  findings ${JSON.stringify(r.findings)}${r.hasWorkspace ? '  [workspace]' : ''}`));
    }
    const runId = p.values['--run'] ?? selectRun(config.artifactRoot, storyId, workspaces, undefined);
    assertRunId(runId);
    const ctx = () => ({ actor, expectedRevision: intOrZero(need(p, '--expected-revision'), '--expected-revision') });
    const showAfter = (data: unknown): number => {
      const ws = workspaces.require(storyId, runId);
      return out({ result: data, workspaceRevision: ws.revision }, [`Done. Workspace revision is now ${ws.revision}.`, JSON.stringify(data, null, 2)]);
    };
    switch (command) {
      case 'init': { const ws = await workspaces.init(storyId, runId, actor); return out(ws, renderWorkspace(ws, workspaces.evaluate(ws))); }
      case 'show': { const ws = workspaces.require(storyId, runId); const ev = workspaces.evaluate(ws); return out({ workspace: ws, evaluation: ev }, renderWorkspace(ws, ev)); }
      case 'audit': { const a = workspaces.audit(storyId, runId); return out(a, [`Audit chain ${a.chainValid ? 'valid' : 'BROKEN'}`, ...a.entries.map((e) => `${e.seq} ${e.at} ${e.actor} ${e.action} ${JSON.stringify(e.details)}`)]); }
      case 'edit': {
        const r = await workspaces.editCase(storyId, runId, { ...ctx(), localCaseId: caseRef(need(p, '--case')), expectedCaseRevision: int(need(p, '--expected-case-revision'), '--expected-case-revision'), content: readJsonArg(need(p, '--file'), config.repoRoot) });
        return showAfter({ localCaseId: r.case.localCaseId, revision: r.case.revision, contentHash: r.case.contentHash, state: r.case.state, issues: r.issues });
      }
      case 'add-case': {
        const r = await workspaces.addManualCase(storyId, runId, { ...ctx(), content: readJsonArg(need(p, '--file'), config.repoRoot) });
        return showAfter({ localCaseId: r.case.localCaseId, revision: r.case.revision, state: r.case.state, issues: r.issues });
      }
      case 'exclude': { const c = await workspaces.excludeCase(storyId, runId, { ...ctx(), localCaseId: caseRef(need(p, '--case')), reason: need(p, '--reason') }); return showAfter({ localCaseId: c.localCaseId, state: c.state }); }
      case 'restore': { const c = await workspaces.restoreCase(storyId, runId, { ...ctx(), localCaseId: caseRef(need(p, '--case')) }); return showAfter({ localCaseId: c.localCaseId, state: c.state }); }
      case 'ready': { const c = await workspaces.markReady(storyId, runId, { ...ctx(), localCaseId: caseRef(need(p, '--case')), expectedCaseRevision: int(need(p, '--expected-case-revision'), '--expected-case-revision') }); return showAfter({ localCaseId: c.localCaseId, state: c.state, revision: c.revision, contentHash: c.contentHash }); }
      case 'approve': {
        const c = await workspaces.approveCase(storyId, runId, { ...ctx(), localCaseId: caseRef(need(p, '--case')), expectedCaseRevision: int(need(p, '--expected-case-revision'), '--expected-case-revision'), expectedContentHash: need(p, '--expected-hash'), note: p.values['--note'] });
        return showAfter({ localCaseId: c.localCaseId, state: c.state, approval: c.approval });
      }
      case 'revoke': { const c = await workspaces.revokeApproval(storyId, runId, { ...ctx(), localCaseId: caseRef(need(p, '--case')), reason: need(p, '--reason') }); return showAfter({ localCaseId: c.localCaseId, state: c.state }); }
      case 'resolve': {
        const kind = ResolutionKind.safeParse(need(p, '--kind'));
        if (!kind.success) throw new UsageError(`--kind must be one of ${ResolutionKind.options.join(', ')}.`);
        const f = await workspaces.resolveFinding(storyId, runId, { ...ctx(), findingId: need(p, '--finding'), kind: kind.data, rationale: p.values['--rationale'] ?? '' });
        return showAfter({ findingId: f.findingId, resolution: f.resolution });
      }
      case 'reassess': { const ws = await workspaces.recordStoryReassessment(storyId, runId, { ...ctx(), toRevision: int(need(p, '--revision'), '--revision'), rationale: need(p, '--rationale') }); return showAfter(ws.storyReassessment); }
      case 'review': {
        const r = await workspaces.runAdditionalReview(storyId, runId, ctx());
        return showAfter({ reviewId: r.reviewId, status: r.status, findings: r.findings.map((f) => ({ findingId: f.findingId, severity: f.severity, testCaseIds: f.testCaseIds, description: f.description })) });
      }
      default: throw new UsageError(`Unknown workspace command ${command}.`);
    }
  } catch (error) {
    const code = codeFor(error);
    const message = error instanceof Error ? error.message : String(error);
    if (json) io.out(`${JSON.stringify({ ok: false, exitCode: code, error: message }, null, 2)}\n`); else io.err(`${message}\n`);
    return code;
  }
}

/**
 * The services of one run. The plan is never read from the environment: the connection (organization, project, PAT,
 * write switch) comes from the configuration, and the plan and suite come only from the run's selected destination,
 * which a person confirmed in the Workspace. A run without one cannot be published from the command line.
 */
function services(deps: CliDeps, config: GatekeeperConfig, storyId: number, runId: string) {
  // A configuration error (several projects, a missing key) surfaces before anything else.
  const connection = deps.tmConfig ?? loadAdoConnection(readEnvSources(config.repoRoot), config.multiProject ? config.target.project : undefined);
  const client = deps.client ?? new AdoClient({ organization: connection.organization, project: connection.project, pat: requirePat(connection) });
  const workspaces = deps.workspaces ?? new WorkspaceService(config, { now: deps.now });
  const registry = new RegistryStore(config.artifactRoot, deps.now, config.project);
  const adoTargets = new AdoTargetService(config, { client, authorize: (a, what, opts) => workspaces.authorize(a, what, opts), registry, now: deps.now });
  const tmConfig = adoTargets.bind(storyId, runId, connection);
  const tm = new TestManagementService(client, tmConfig);
  const planner = new PublicationPlanner({ config, tmConfig, adoTargets, client, tm, workspaces, registry, now: deps.now });
  const executor = new PublicationExecutor({ config, tmConfig, adoTargets, client, tm, workspaces, registry, planner, writer: deps.writer ?? new ClaudeMcpWriter(config), now: deps.now });
  return { tmConfig, client, tm, workspaces, registry, planner, executor, adoTargets };
}

export async function runPublishCli(argv: readonly string[], io: Io, deps: CliDeps = {}): Promise<number> {
  let json = false;
  let redact = (t: string): string => t;
  try {
    const p = parse(argv);
    json = p.flags.has('--json');
    const sub = ['preview', 'approve', 'apply', 'status'].includes(p.positionals[0] ?? '') ? p.positionals[0] : null;
    const { storyId, config } = storyAndConfig(sub ? p.positionals[1] : p.positionals[0], deps, io);
    const mode = sub ?? (p.flags.has('--apply') ? 'apply' : 'preview');
    // The run decides the destination: the run being previewed, or the run recorded in the stored plan.
    const runId = mode === 'preview'
      ? selectRun(config.artifactRoot, storyId, deps.workspaces ?? new WorkspaceService(config, { now: deps.now }), p.values['--run'])
      : readStoredPlan(config, storyId, need(p, '--publication')).plan.generationRunId;
    const s = services(deps, config, storyId, runId);
    redact = (t) => s.client.redact(t);
    const actor = deps.actor ?? defaultActor();
    const emit = (data: unknown, lines: string[], code: number = EXIT.ok): number => {
      io.out(redact(json ? `${JSON.stringify({ ok: code === EXIT.ok, exitCode: code, config: describeConfig(s.tmConfig), ...((data as object) ?? {}) }, null, 2)}\n` : `${lines.join('\n')}\n`));
      return code;
    };
    if (mode === 'preview') {
      if (p.values['--suite'] && p.values['--new-suite']) throw new UsageError('Use either --suite or --new-suite.');
      const suiteRef = (raw: string | undefined) => (raw === undefined ? undefined : /^\d+$/.test(raw) ? Number(raw) : raw);
      const plan = await s.planner.build({
        storyId, runId, actor,
        request: { suite: suiteRef(p.values['--suite']), newSuiteName: p.values['--new-suite'], parentSuite: suiteRef(p.values['--parent']), configurationIds: p.values['--configurations'] ? ids(p.values['--configurations'], '--configurations') : undefined },
      });
      const sha = hashOf(plan);
      return emit({ plan, planSha256: sha }, [`Preview only: nothing was written to Azure DevOps. Writes ${s.tmConfig.allowWrites ? 'are enabled' : 'are DISABLED (ADO_ALLOW_WRITES)'} for ${s.tmConfig.organization}/${s.tmConfig.project}.`, '', ...renderPlan(plan, sha)], plan.blockers.length ? EXIT.blocked : EXIT.ok);
    }
    const publicationId = need(p, '--publication');
    if (mode === 'approve') {
      const approval = s.planner.approve({
        storyId, publicationId, planSha256: need(p, '--plan-sha'), actor,
        extendIds: ids(p.values['--approve-extend'], '--approve-extend'), reuseLinkIds: ids(p.values['--approve-link'], '--approve-link'),
        suiteCreation: p.flags.has('--approve-suite-creation'), note: p.values['--note'],
      });
      return emit({ approval }, [`Publication ${publicationId} approved by ${approval.approvedBy} for plan ${approval.planSha256.slice(0, 12)}.`, `Extend approved: ${approval.approvedExtendIds.join(', ') || 'none'}; existing-case links approved: ${approval.approvedReuseLinkIds.join(', ') || 'none'}; suite creation ${approval.approvedSuiteCreation ? 'approved' : 'not approved'}.`, `Apply with: sm1:publish -- ${storyId} --publication ${publicationId} --apply`]);
    }
    if (mode === 'status') {
      const { plan, sha256 } = s.planner.readPlan(storyId, publicationId);
      const results = s.executor.readResults(storyId, publicationId);
      const approval = s.planner.readApproval(storyId, publicationId);
      return emit({ plan, planSha256: sha256, approval, results, registry: s.registry.read(storyId) }, [...renderPlan(plan, sha256), '', approval ? `Approved by ${approval.approvedBy} at ${approval.approvedAt}.` : 'Not approved.', ...(results ? renderResults(results) : ['Not applied yet.'])]);
    }
    // apply
    const results = await s.executor.apply({ storyId, publicationId, apply: p.flags.has('--apply'), actor, confirmSuiteId: int(need(p, '--confirm-suite'), '--confirm-suite') });
    return emit({ results }, renderResults(results), results.status === 'complete' ? EXIT.ok : results.status === 'partial' ? EXIT.partial : EXIT.failure);
  } catch (error) {
    const code = codeFor(error);
    const message = redact(error instanceof Error ? error.message : String(error));
    if (json) io.out(`${JSON.stringify({ ok: false, exitCode: code, error: message }, null, 2)}\n`); else io.err(`${message}\n`);
    return code;
  }
}

export { blockingGlobalFindings };

/**
 * Direct execution. Milestone R.5: the legacy entry point src/sm1/publish/cli.ts forwards here, so
 * `npm run sm1:workspace` and `npm run sm1:publish` behave exactly as before. Importing runs nothing.
 */
export function main(): void {
  const [entry, ...rest] = process.argv.slice(2);
  const io: Io = { out: (t) => process.stdout.write(t), err: (t) => process.stderr.write(t) };
  const run = entry === 'workspace' ? runWorkspaceCli(rest, io) : entry === 'publish' ? runPublishCli(rest, io) : Promise.resolve(EXIT.usage);
  run.then((code) => { process.exitCode = code; }, () => { process.stderr.write('Unexpected error.\n'); process.exitCode = EXIT.failure; });
}

if (require.main === module) main();
