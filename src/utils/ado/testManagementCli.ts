import { AdoApiError, AdoClient } from './adoClient';
import {
  serializeError, TestManagementError, TestManagementService,
  type AddCasesResult, type CreateSuiteResult, type OutcomeResult, type PointsResult, type SuiteHierarchy,
} from './testManagement';
import { ConfigError, describeConfig, loadTestManagementConfig, MissingPatError, readEnvSources, requirePat, type TestManagementConfig } from './testManagementConfig';

/**
 * Console entry point for the ado:* test management commands. Writes are dry runs unless --apply is
 * given AND ADO_ALLOW_WRITES=true. The PAT is read from the environment or the git-ignored .env file
 * into this process only; it is never printed, passed on a command line or placed in a URL.
 */

export const EXIT = {
  ok: 0,
  failure: 1,
  invalid: 2,
  selectionRequired: 3,
  auth: 4,
  writesDisabled: 5,
  notVerified: 6,
  usage: 64,
} as const;

type Command = 'list-suites' | 'create-suite' | 'add-cases' | 'get-points' | 'update-outcome';

const SPEC: Record<Command, { values: string[]; flags: string[]; required: string[]; usage: string }> = {
  'list-suites': { values: ['--path'], flags: ['--json'], required: [], usage: 'ado:list-suites [--path "<Root > Child>"] [--json]' },
  'create-suite': { values: ['--parent', '--name', '--configurations'], flags: ['--apply', '--json'], required: ['--parent', '--name'], usage: 'ado:create-suite --parent <suiteId|"Root > Path"> --name "<name>" [--configurations 1,2] [--apply] [--json]' },
  'add-cases': { values: ['--suite', '--cases', '--configurations'], flags: ['--apply', '--json'], required: ['--suite', '--cases'], usage: 'ado:add-cases --suite <suiteId|"Root > Path"> --cases <id,id,...> [--configurations 1,2] [--apply] [--json]' },
  'get-points': { values: ['--suite', '--case'], flags: ['--json'], required: ['--suite', '--case'], usage: 'ado:get-points --suite <suiteId|"Root > Path"> --case <testCaseId> [--json]' },
  'update-outcome': { values: ['--suite', '--case', '--outcome', '--point', '--configuration', '--note'], flags: ['--apply', '--json'], required: ['--suite', '--case', '--outcome'], usage: 'ado:update-outcome --suite <suiteId> --case <testCaseId> --outcome Passed|Failed|Blocked [--point <testPointId> | --configuration <configurationId>] [--note "<why>"] [--apply] [--json]' },
};

export class UsageError extends Error {}

export interface ParsedArgs {
  command: Command;
  values: Record<string, string>;
  flags: Set<string>;
}

export function parseArgs(argv: readonly string[]): ParsedArgs {
  const [command, ...rest] = argv;
  if (!command || !(command in SPEC)) throw new UsageError(`Unknown command "${command ?? ''}".`);
  const spec = SPEC[command as Command];
  const values: Record<string, string> = {};
  const flags = new Set<string>();
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (spec.flags.includes(arg)) { flags.add(arg); continue; }
    if (spec.values.includes(arg)) {
      const value = rest[i + 1];
      if (value === undefined || value.startsWith('--')) throw new UsageError(`${arg} needs a value.`);
      if (arg in values) throw new UsageError(`${arg} was given more than once.`);
      values[arg] = value;
      i += 1;
      continue;
    }
    throw new UsageError(`Unknown option "${arg}" for ${command}.`);
  }
  for (const r of spec.required) if (!(r in values)) throw new UsageError(`${r} is required.`);
  return { command: command as Command, values, flags };
}

const suiteRefArg = (raw: string): number | string => (/^\d+$/.test(raw.trim()) ? Number(raw.trim()) : raw);

function intArg(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined) return undefined;
  if (!/^\d{1,10}$/.test(raw.trim()) || Number(raw) <= 0 || !Number.isSafeInteger(Number(raw))) throw new UsageError(`${name} must be a positive integer.`);
  return Number(raw);
}

function idListArg(raw: string | undefined, name: string): number[] | undefined {
  if (raw === undefined) return undefined;
  const parts = raw.split(',').map((p) => p.trim()).filter((p) => p !== '');
  if (parts.length === 0) throw new UsageError(`${name} must list at least one ID.`);
  return parts.map((p) => intArg(p, name) as number);
}

// ------------------------------------------------------------------------------------------- output

const pad = (s: string, n: number): string => (s.length >= n ? s : s + ' '.repeat(n - s.length));

function header(config: TestManagementConfig, mode: string): string[] {
  return [`Azure DevOps ${config.organization}/${config.project} | plan ${config.planId} (verified name "${config.expectedPlanName}") | writes ${config.allowWrites ? 'ENABLED' : 'disabled'} | ${mode}`];
}

export function renderSuites(h: SuiteHierarchy, filter?: string): string[] {
  const lines = [`Plan ${h.plan.id} "${h.plan.name}" (${h.plan.state ?? 'state unknown'}), root suite ${h.plan.rootSuiteId ?? '?'}, ${h.suites.length} suites`, ''];
  const shown = filter ? h.suites.filter((s) => s.path.toLowerCase().startsWith(filter.toLowerCase())) : h.suites;
  lines.push(`${pad('ID', 9)}${pad('Type', 22)}${pad('Parent', 9)}Path`);
  for (const s of shown) lines.push(`${pad(String(s.id), 9)}${pad(s.suiteType ?? '?', 22)}${pad(s.parentId === null ? '-' : String(s.parentId), 9)}${s.path}`);
  for (const w of h.warnings) lines.push(`WARNING: ${w}`);
  return lines;
}

function renderCreate(r: CreateSuiteResult): string[] {
  const conf = r.configurations.source === 'inherit' ? 'inherit from parent' : r.configurations.configurations.map((c) => `${c.id} (${c.name})`).join(', ');
  const lines = [`Create static suite "${r.name}" under ${r.parent.id} (${r.parent.path}); configurations: ${conf}`];
  const status: Record<CreateSuiteResult['status'], string> = {
    'would-create': 'DRY RUN: would create the suite. Re-run with --apply (requires ADO_ALLOW_WRITES=true) to create it.',
    exists: `ALREADY EXISTS: suite ${r.suite?.id} (${r.suite?.path}). Nothing was created.`,
    created: `CREATED and verified: suite ${r.suite?.id} (${r.suite?.path})${r.reconciled ? ' (confirmed by reconciliation after an ambiguous error)' : ''}.`,
    failed: 'FAILED: the suite was not created.',
    unverified: `UNVERIFIED: the write may have happened but could not be confirmed${r.verification?.mismatches.length ? ` (${r.verification.mismatches.join('; ')})` : ''}.`,
  };
  lines.push(status[r.status]);
  if (r.error) lines.push(`Error: [${r.error.kind}] ${r.error.message}`);
  return lines;
}

function renderAdd(r: AddCasesResult): string[] {
  const lines = [`Add test cases to suite ${r.suite.id} (${r.suite.path}); configurations: ${r.configurationSource}${r.configurationIds.length ? ` [${r.configurationIds.join(', ')}]` : ''}`, ''];
  lines.push(`${pad('Case', 9)}${pad('Status', 17)}${pad('Points (config)', 30)}Title / reason`);
  for (const c of r.cases) {
    const pts = c.pointAssignments.map((p) => `${p.pointId} (${p.configurationName ?? p.configurationId})`).join(', ') || '-';
    lines.push(`${pad(String(c.id), 9)}${pad(c.status, 17)}${pad(pts, 30)}${c.title ?? ''}${c.reason ? ` | ${c.reason}` : ''}`);
  }
  lines.push('', `Summary: ${Object.entries(r.summary).filter(([, n]) => n > 0).map(([k, n]) => `${k} ${n}`).join(', ')}. Status: ${r.status}.`);
  if (r.status === 'preview') lines.push(r.cases.some((c) => c.status === 'invalid') ? 'Fix the invalid IDs first; an apply would be rejected.' : 'DRY RUN: nothing was written. Re-run with --apply (requires ADO_ALLOW_WRITES=true).');
  for (const n of r.notes) lines.push(`Note: ${n}`);
  if (r.error) lines.push(`Error: [${r.error.kind}] ${r.error.message}`);
  return lines;
}

function renderPoints(r: PointsResult): string[] {
  const lines = [`Test points for case ${r.testCaseId} in suite ${r.suite.id} (${r.suite.path})`, ''];
  lines.push(`${pad('Point', 9)}${pad('Configuration', 28)}${pad('Outcome', 14)}${pad('State', 12)}${pad('Active', 8)}Last updated`);
  for (const p of r.points) lines.push(`${pad(String(p.pointId), 9)}${pad(`${p.configurationId ?? '?'} ${p.configurationName ?? ''}`.trim(), 28)}${pad(p.outcome ?? '-', 14)}${pad(p.state ?? '-', 12)}${pad(p.isActive === null ? '?' : p.isActive ? 'yes' : 'no', 8)}${p.lastUpdatedDate ?? '-'}`);
  for (const n of r.notes) lines.push(`Note: ${n}`);
  return lines;
}

function renderOutcome(r: OutcomeResult): string[] {
  const lines = [`Point ${r.point.pointId} (case ${r.testCaseId}, configuration ${r.point.configurationId ?? '?'} ${r.point.configurationName ?? ''}) in suite ${r.suite.id}: ${r.previousOutcome ?? 'none'} -> ${r.requestedOutcome}`];
  const status: Record<OutcomeResult['status'], string> = {
    'would-update': 'DRY RUN: nothing was written. Re-run with --apply (requires ADO_ALLOW_WRITES=true).',
    unchanged: 'UNCHANGED: the point already has this outcome; nothing was written.',
    updated: `UPDATED and verified: outcome now reads "${r.observedOutcome}"${r.reconciled ? ' (confirmed by reconciliation after an ambiguous error)' : ''}.`,
    failed: 'FAILED: the outcome was not changed.',
    unverified: `UNVERIFIED: the outcome reads "${r.observedOutcome ?? 'unknown'}".`,
  };
  lines.push(status[r.status], `Outcome source: ${r.authorization.kind}${'note' in r.authorization && r.authorization.note ? ` (${r.authorization.note})` : ''}`);
  if (r.error) lines.push(`Error: [${r.error.kind}] ${r.error.message}`);
  return lines;
}

// ------------------------------------------------------------------------------------------- exit codes

export function exitForError(error: unknown): number {
  if (error instanceof UsageError) return EXIT.usage;
  if (error instanceof MissingPatError) return EXIT.auth;
  if (error instanceof ConfigError) return EXIT.usage;
  if (error instanceof TestManagementError) {
    if (error.code === 'writes-disabled') return EXIT.writesDisabled;
    if (error.code === 'selection-required') return EXIT.selectionRequired;
    return EXIT.invalid;
  }
  if (error instanceof AdoApiError) {
    if (error.kind === 'auth') return EXIT.auth;
    if (error.kind === 'not-found' || error.kind === 'bad-request' || error.kind === 'conflict') return EXIT.invalid;
    return EXIT.failure;
  }
  return EXIT.failure;
}

export function exitForResult(result: { status: string; error?: { kind: string } | null }): number {
  switch (result.status) {
    case 'failed': return result.error?.kind === 'auth' ? EXIT.auth : EXIT.failure;
    case 'unverified':
    case 'partial': return EXIT.notVerified;
    case 'rejected': return EXIT.invalid;
    default: return EXIT.ok;
  }
}

// ------------------------------------------------------------------------------------------- main

export interface CliIo {
  out: (text: string) => void;
  err: (text: string) => void;
}

export interface CliDeps {
  env?: Record<string, string | undefined>;
  /** Injected for tests. */
  createService?: (config: TestManagementConfig, pat: string) => TestManagementService;
}

export async function runCli(argv: readonly string[], io: CliIo, deps: CliDeps = {}): Promise<number> {
  const json = argv.includes('--json');
  const print = (lines: string[]): void => io.out(`${lines.join('\n')}\n`);
  let config: TestManagementConfig | null = null;
  let redact = (t: string): string => t;
  try {
    const args = parseArgs(argv);
    config = loadTestManagementConfig(deps.env ?? readEnvSources());
    const pat = requirePat(config);
    const service = deps.createService ? deps.createService(config, pat) : (() => {
      const client = new AdoClient({ organization: config!.organization, project: config!.project, pat });
      redact = client.redact;
      return new TestManagementService(client, config!);
    })();
    if (deps.createService) redact = (t) => t.split(pat).join('<redacted>');
    const apply = args.flags.has('--apply');
    const mode = apply ? 'APPLY' : 'dry run / read only';

    let result: unknown;
    let lines: string[];
    let code: number = EXIT.ok;
    switch (args.command) {
      case 'list-suites': {
        const h = await service.getHierarchy();
        result = h;
        lines = renderSuites(h, args.values['--path']);
        break;
      }
      case 'create-suite': {
        const r = await service.createStaticSuite({
          parent: suiteRefArg(args.values['--parent']),
          name: args.values['--name'],
          configurationIds: idListArg(args.values['--configurations'], '--configurations'),
        }, { apply });
        result = r; lines = renderCreate(r); code = exitForResult(r);
        break;
      }
      case 'add-cases': {
        const r = await service.addTestCases({
          suite: suiteRefArg(args.values['--suite']),
          caseIds: idListArg(args.values['--cases'], '--cases') ?? [],
          configurationIds: idListArg(args.values['--configurations'], '--configurations'),
        }, { apply });
        result = r; lines = renderAdd(r); code = r.status === 'preview' && r.summary.invalid > 0 ? EXIT.invalid : exitForResult(r);
        break;
      }
      case 'get-points': {
        const r = await service.getTestPoints({ suite: suiteRefArg(args.values['--suite']), caseId: intArg(args.values['--case'], '--case')! });
        result = r; lines = renderPoints(r);
        break;
      }
      case 'update-outcome': {
        const r = await service.updateOutcome({
          suite: suiteRefArg(args.values['--suite']),
          caseId: intArg(args.values['--case'], '--case')!,
          outcome: args.values['--outcome'],
          pointId: intArg(args.values['--point'], '--point'),
          configurationId: intArg(args.values['--configuration'], '--configuration'),
          authorization: { kind: 'explicit-user-instruction', note: args.values['--note'] },
        }, { apply });
        result = r; lines = renderOutcome(r); code = exitForResult(r);
        break;
      }
    }
    if (json) io.out(`${redact(JSON.stringify({ ok: code === EXIT.ok, exitCode: code, config: describeConfig(config), result }, null, 2))}\n`);
    else print([...header(config, mode), '', ...lines!].map(redact));
    return code;
  } catch (error) {
    const code = exitForError(error);
    const serialized = error instanceof MissingPatError ? { kind: 'missing-pat', message: error.message }
      : error instanceof ConfigError ? { kind: 'config', message: redact(error.message) }
        : error instanceof UsageError ? { kind: 'usage', message: redact(error.message) }
          : serializeError(error, redact);
    const details = error instanceof TestManagementError ? error.details : undefined;
    if (json) {
      io.out(`${redact(JSON.stringify({ ok: false, exitCode: code, config: config ? describeConfig(config) : null, error: { ...serialized, details } }, null, 2))}\n`);
    } else {
      io.err(`${redact(`Error [${serialized.kind}]: ${serialized.message}`)}\n`);
      if (details && 'points' in details) io.err(`${JSON.stringify(details.points, null, 2)}\n`);
      if (error instanceof UsageError) io.err(`Usage:\n${Object.values(SPEC).map((s) => `  npm.cmd run ${s.usage.replace(/^(\S+)/, '$1 --')}`).join('\n')}\n`);
    }
    return code;
  }
}

if (require.main === module) {
  runCli(process.argv.slice(2), { out: (t) => process.stdout.write(t), err: (t) => process.stderr.write(t) }).then(
    (code) => { process.exitCode = code; },
    () => { process.stderr.write('Unexpected error.\n'); process.exitCode = EXIT.failure; },
  );
}
