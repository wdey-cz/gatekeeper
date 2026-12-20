import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import type { PolicyRegistry } from '../../projects/policies';
import type { PolicyEnvironment, TrustedProjectPolicy } from '../../projects/types';
import { isForbiddenChildName } from '../core/runtime/childEnv';
import { PROJECT_ID, ProjectProfile } from './schema';

/**
 * Milestone R.4: the validated project context. It combines the registered identity, the descriptive
 * profile and the trusted policy that governs it, after checking that the profile stays below the policy
 * ceiling. It is deeply frozen and built only by trusted backend code (ProjectRegistry); services receive
 * it explicitly (through GatekeeperConfig.project), never from a global active-project variable, and Claude
 * sessions only ever see the narrow projection from promptProjectContext().
 */

export class ProjectError extends Error {}
/** A record that belongs to another project, or an untagged record outside the historical SM1 namespace. */
export class ProjectBindingError extends Error {}

export interface ProjectApplication {
  id: string;
  displayName: string;
  productAliases: readonly string[];
  /** Environment ID -> setting name of the application URL there. */
  urlSettings: Readonly<Record<string, string>>;
  landingPath: string;
  knowledge: {
    patientLevelContentOnLanding: boolean;
    sensitiveViews: readonly string[];
    unsafeControls: readonly string[];
    observations: readonly string[];
  };
}

export interface ProjectEnvironment {
  id: string;
  displayName: string;
  /** Whether the trusted policy declares this environment's application data synthetic. */
  synthetic: boolean;
  liveValidated: boolean;
}

export interface KnowledgeResource {
  /** Path relative to the profile folder (knowledge/<file>.md). */
  path: string;
  absolute: string;
  sha256: string;
  bytes: number;
}

export interface ProjectContext {
  readonly id: string;
  readonly displayName: string;
  readonly description: string;
  readonly profileDir: string;
  readonly profileSha256: string;
  readonly profile: ProjectProfile;
  readonly policy: TrustedProjectPolicy;
  readonly applications: readonly ProjectApplication[];
  readonly environments: readonly ProjectEnvironment[];
  /**
   * The environment records the browser layer may use: the policy's records restricted to the profile's
   * environments and applications. For SM1 this equals SYNTHETIC_ENVIRONMENTS (asserted by the tests).
   */
  readonly environmentPolicy: Readonly<Record<string, PolicyEnvironment>>;
  readonly browserChannel: string;
  readonly fields: { product: string; functionalArea: string; testCaseCategory: string };
  /**
   * Setting names of this product's own ADO organization and project(s) (`workItems.settings`, an optional override); null for the
   * historical SM1 project and for every product without an override, which use the shared ADO_ORG / ADO_PROJECT(S) (see `projectAdoEnv`).
   */
  readonly adoSettings: { organization: string; project?: string; projects?: string } | null;
  readonly defaultLinkType: 'related' | 'parent' | 'tests' | 'none';
  readonly knowledge: { analysis: readonly KnowledgeResource[]; execution: readonly KnowledgeResource[] };
  readonly automation: { pageObjectRoots: readonly string[]; stepDefinitionRoots: readonly string[] };
  readonly capabilities: readonly string[];
  /** True only for the historical SM1 namespace (untagged records, the SM1 artifact root, sm1-aification, sm1 markers). */
  readonly legacyNamespace: boolean;
}

const KNOWLEDGE_MAX_BYTES = 256 * 1024;
/** Credential-looking assignments; knowledge files are descriptive and must never carry secrets. */
export const SECRET_IN_TEXT = /\b(pat|password|passwd|secret|token|api[_ -]?key)\s*[:=]\s*["']?[A-Za-z0-9+/_\-]{8,}/i;
/** URL settings must be application URL names, never credentials, framework settings or other integrations. */
const RESERVED_SETTING = /^(ADO_|SSO_|GATEKEEPER_|SM1_|CLAUDE|ANTHROPIC|AZURE_|SYSTEM_|NODE_|NPM_|PLAYWRIGHT_)/;

const sha256 = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');

function deepFreeze<T>(o: T): T {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o as Record<string, unknown>)) deepFreeze(v);
  }
  return o;
}

/** A regular file strictly inside `root` (no symbolic link at the file, no escape through a linked folder). */
function containedFile(root: string, relative: string, what: string): { absolute: string; data: Buffer } {
  if (path.isAbsolute(relative) || relative.split(/[\\/]/).some((s) => s === '..' || s === '')) throw new ProjectError(`${what}: "${relative}" must be a relative path inside the project folder.`);
  const absolute = path.resolve(root, relative);
  let st;
  try { st = lstatSync(absolute); } catch { throw new ProjectError(`${what}: "${relative}" does not exist.`); }
  if (st.isSymbolicLink() || !st.isFile()) throw new ProjectError(`${what}: "${relative}" must be a regular file (links are not followed).`);
  const realRoot = realpathSync(root);
  const real = realpathSync(absolute);
  const rel = path.relative(realRoot, real);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) throw new ProjectError(`${what}: "${relative}" resolves outside the project folder.`);
  if (st.size > KNOWLEDGE_MAX_BYTES) throw new ProjectError(`${what}: "${relative}" is larger than ${KNOWLEDGE_MAX_BYTES} bytes.`);
  return { absolute, data: readFileSync(absolute) };
}

/**
 * Loads and validates one registered project. `profileDir` comes from a trusted registration, never from
 * user input. Every rule that keeps the profile below its policy is checked here; any violation throws.
 */
export function loadProjectContext(registration: { id: string; profileDir: string }, policies: PolicyRegistry, repoRoot: string): ProjectContext {
  const fail = (m: string): never => { throw new ProjectError(`Project "${registration.id}": ${m}`); };
  if (!PROJECT_ID.test(registration.id)) fail('invalid project ID.');
  const dir = path.resolve(registration.profileDir);
  let dirStat;
  try { dirStat = lstatSync(dir); } catch { return fail(`profile folder ${dir} does not exist.`); }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) fail('the profile folder must be a real folder, not a link.');
  const file = containedFile(dir, 'project.json', 'profile');
  let raw: unknown;
  try { raw = JSON.parse(file.data.toString('utf8').replace(/^﻿/, '')); } catch { return fail('project.json is not valid JSON.'); }
  const parsed = ProjectProfile.safeParse(raw);
  if (!parsed.success) {
    const v = (raw as { schemaVersion?: unknown } | null)?.schemaVersion;
    if (v !== undefined && v !== '1.0') fail(`unsupported profile schema version ${JSON.stringify(v)}.`);
    fail(`project.json is invalid: ${parsed.error.issues.slice(0, 5).map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')}`);
  }
  const p = parsed.data!;
  if (p.id !== registration.id) fail(`the profile declares ID "${p.id}"; the registration is "${registration.id}".`);

  // Trusted policy: it must exist and must name this project.
  const policy = policies.get(p.policy);
  if (!policy) fail(`unknown trusted policy "${p.policy}".`);
  if (!policy!.governs.includes(p.id)) fail(`policy "${p.policy}" does not govern project "${p.id}"; a project cannot borrow another project's policy.`);
  const pol = policy!;

  // Applications: unique, authorized by the policy, unambiguous aliases, landing inside the policy route.
  const appIds = p.applications.map((a) => a.id);
  if (new Set(appIds).size !== appIds.length) fail('duplicate application IDs.');
  for (const id of appIds) if (!pol.applications.includes(id)) fail(`application "${id}" is not authorized by policy "${pol.id}".`);
  const aliases = p.applications.flatMap((a) => a.productAliases.map((alias) => ({ app: a.id, alias: alias.toLowerCase() })));
  for (const x of aliases) {
    for (const y of aliases) {
      if (x === y) continue;
      if (x.alias === y.alias) fail(`product alias "${x.alias}" is declared more than once.`);
      if (x.app !== y.app && (x.alias.includes(y.alias) || y.alias.includes(x.alias))) fail(`product aliases "${x.alias}" (${x.app}) and "${y.alias}" (${y.app}) are ambiguous.`);
    }
  }

  // Environments: unique, defined by the policy, never an unsupported one.
  const envIds = p.environments.map((e) => e.id);
  if (new Set(envIds).size !== envIds.length) fail('duplicate environment IDs.');
  for (const id of envIds) {
    if (pol.unsupportedEnvironments.includes(id)) fail(`environment "${id}" is not supported by policy "${pol.id}".`);
    if (!Object.prototype.hasOwnProperty.call(pol.environments, id)) fail(`environment "${id}" is not defined by policy "${pol.id}".`);
  }
  for (const id of p.browserCheckEnvironments) if (!envIds.includes(id)) fail(`browser check environment "${id}" is not a project environment.`);

  // URL settings: every application in every environment, distinct, never credentials or other settings.
  const settings = new Set<string>();
  for (const a of p.applications) {
    for (const k of Object.keys(a.urlSettings)) if (!envIds.includes(k)) fail(`application "${a.id}" maps a URL for unknown environment "${k}".`);
    for (const e of envIds) {
      const name = a.urlSettings[e];
      if (!name) fail(`application "${a.id}" has no URL setting for environment "${e}".`);
      if (isForbiddenChildName(name) || RESERVED_SETTING.test(name)) fail(`"${name}" cannot hold an application URL.`);
      if (settings.has(name)) fail(`URL setting "${name}" is used more than once.`);
      settings.add(name);
    }
    for (const e of envIds) {
      const prefix = pol.environments[e].appPrefixes[a.id];
      if (a.landingPath !== prefix && !a.landingPath.startsWith(`${prefix}/`)) fail(`the landing path of "${a.id}" is outside its route ${prefix}/ in ${e}.`);
    }
  }

  // Browser channel: only a channel the policy permits.
  if (p.browserChannel !== undefined && !pol.browser.channels.includes(p.browserChannel)) fail(`browser channel "${p.browserChannel}" is not permitted by policy "${pol.id}".`);

  // ADO settings: the historical SM1 project keeps ADO_ORG / ADO_PROJECT(S); another project names its own, distinct, non-credential settings.
  const ado = p.workItems.settings;
  if (ado) {
    if (pol.legacy) fail('the historical SM1 project uses ADO_ORG and ADO_PROJECT(S); it declares no ADO setting names.');
    for (const name of [ado.organization, ado.project, ado.projects].filter((n): n is string => n !== undefined)) {
      if (isForbiddenChildName(name) || RESERVED_SETTING.test(name)) fail(`"${name}" cannot hold an ADO organization or project.`);
      if (settings.has(name)) fail(`setting "${name}" is used more than once.`);
      settings.add(name);
    }
  }

  // Namespaces: the historical SM1 namespace for the legacy policy, the project's own ID otherwise.
  if (pol.legacy) {
    if (p.publication.namespace !== 'sm1' || p.artifacts.namespace !== 'sm1') fail('the historical SM1 namespace is "sm1".');
  } else {
    if (p.publication.namespace !== p.id || p.artifacts.namespace !== p.id) fail('publication and artifact namespaces must equal the project ID.');
    if (p.id === 'sm1') fail('the ID "sm1" is reserved for the historical SM1 project.');
  }

  // Knowledge: contained, regular, bounded files without credential-like content.
  const knowledge = (list: readonly string[]): KnowledgeResource[] => list.map((rel) => {
    const f = containedFile(dir, rel, 'knowledge');
    if (SECRET_IN_TEXT.test(f.data.toString('utf8'))) fail(`knowledge file "${rel}" looks like it contains a credential.`);
    return { path: rel, absolute: f.absolute, sha256: sha256(f.data), bytes: f.data.length };
  });

  // Automation inventory roots: repository folders (or absent); never outside the repository.
  for (const r of [...p.automation.pageObjectRoots, ...p.automation.stepDefinitionRoots]) {
    const abs = path.resolve(repoRoot, r);
    const rel = path.relative(path.resolve(repoRoot), abs);
    if (rel.startsWith('..') || path.isAbsolute(rel)) fail(`automation root "${r}" is outside the repository.`);
    try { if (lstatSync(abs).isSymbolicLink()) fail(`automation root "${r}" must not be a link.`); } catch (error) { if (error instanceof ProjectError) throw error; }
  }

  const environmentPolicy: Record<string, PolicyEnvironment> = {};
  for (const e of envIds) {
    const r = pol.environments[e];
    environmentPolicy[e] = {
      key: r.key, label: r.label,
      appHosts: Object.fromEntries(appIds.map((a) => [a, r.appHosts[a]])),
      appPrefixes: Object.fromEntries(appIds.map((a) => [a, r.appPrefixes[a]])),
      identityProviderHosts: [...r.identityProviderHosts],
      liveValidated: r.liveValidated, liveValidationNote: r.liveValidationNote,
    };
  }

  return deepFreeze({
    id: p.id,
    displayName: p.displayName,
    description: p.description,
    profileDir: dir,
    profileSha256: sha256(file.data),
    profile: p,
    policy: pol,
    applications: p.applications.map((a) => ({ id: a.id, displayName: a.displayName, productAliases: a.productAliases, urlSettings: a.urlSettings, landingPath: a.landingPath, knowledge: a.knowledge })),
    environments: p.environments.map((e) => ({ id: e.id, displayName: e.displayName, synthetic: pol.dataPolicy.syntheticEnvironments.includes(e.id), liveValidated: pol.environments[e.id].liveValidated })),
    environmentPolicy,
    browserChannel: p.browserChannel ?? pol.browser.channels[0],
    fields: { product: p.workItems.fields.product, functionalArea: p.workItems.fields.functionalArea, testCaseCategory: p.testManagement.fields.testCaseCategory },
    adoSettings: ado ? { organization: ado.organization, ...(ado.project ? { project: ado.project } : {}), ...(ado.projects ? { projects: ado.projects } : {}) } : null,
    defaultLinkType: p.testManagement.defaultLinkType,
    knowledge: { analysis: knowledge(p.knowledge.analysis), execution: knowledge(p.knowledge.execution) },
    automation: { pageObjectRoots: p.automation.pageObjectRoots, stepDefinitionRoots: p.automation.stepDefinitionRoots },
    capabilities: p.capabilities,
    legacyNamespace: pol.legacy !== undefined,
  } satisfies ProjectContext);
}

// ---------------------------------------------------------------- helpers used by the services

/**
 * The application of a story or case from its product value: the first application (in profile order)
 * with an alias contained in the product, case-insensitively. No product is "unknown", an unmatched
 * product is "other"; neither can be executed. Preserves the historical SM1 rule (/orion/i, /compass/i).
 */
export function applicationOf(ctx: ProjectContext, product: string | null | undefined): string {
  if (!product) return 'unknown';
  const p = product.toLowerCase();
  for (const a of ctx.applications) if (a.productAliases.some((alias) => p.includes(alias.toLowerCase()))) return a.id;
  return 'other';
}

const BROWSER_NAMES: Readonly<Record<string, string>> = { msedge: 'Microsoft Edge', chrome: 'Google Chrome', chromium: 'Chromium', firefox: 'Firefox', webkit: 'WebKit' };
/** Display label of a browser channel, as prompts and results record it (SM1: "Microsoft Edge (msedge)"). */
export const browserLabel = (channel: string): string => `${BROWSER_NAMES[channel] ?? channel} (${channel})`;
/** Display name of a browser channel (SM1: "Microsoft Edge"). */
export const browserName = (channel: string): string => BROWSER_NAMES[channel] ?? channel;

/** The environment choices for the project: the policy's choices restricted to the profile's environments (unsupported ones stay listed). */
export function environmentChoices(ctx: ProjectContext): Array<{ key: string; label: string; liveValidated: boolean; selectable: boolean; note: string }> {
  return ctx.policy.environmentChoices.filter((c) => !c.selectable || ctx.environments.some((e) => e.id === c.key)).map((c) => ({ ...c }));
}

/** Parses an environment for this project: refuses unsupported ones (policy message) and any environment outside the profile. */
export function projectEnvironment(ctx: ProjectContext, raw: string): string {
  const id = raw.trim().toLowerCase();
  const env = ctx.environments.find((e) => e.id === raw);
  if (env) return env.id;
  const ids = ctx.environments.map((e) => e.id).join(' and ');
  const unsupported = ctx.policy.unsupportedEnvironments.includes(id);
  if (ctx.environments.every((e) => e.synthetic)) throw new ProjectError(`Environment "${raw}" is not available: only the owner-confirmed synthetic-data environments ${ids} are supported (production is not).`);
  throw new ProjectError(`Environment "${raw}" is not available: only the environments ${ids} of project ${ctx.id} are supported${unsupported ? ` (${ctx.policy.unsupportedEnvironmentMessage})` : ''}.`);
}

export const applicationById = (ctx: ProjectContext, id: string): ProjectApplication | undefined => ctx.applications.find((a) => a.id === id);
export const environmentById = (ctx: ProjectContext, id: string): ProjectEnvironment | undefined => ctx.environments.find((e) => e.id === id);

/**
 * Binding of a stored record to a project. A record with a project field must name this project. A record
 * without one is accepted only in the historical SM1 namespace, where every record predates R.4.
 */
export function checkRecordProject(ctx: ProjectContext, recordProject: unknown, what: string): void {
  if (recordProject === undefined) {
    if (!ctx.legacyNamespace) throw new ProjectBindingError(`${what} has no project identity; only historical SM1 records may omit it, and this is project ${ctx.id}.`);
    return;
  }
  if (recordProject !== ctx.id) throw new ProjectBindingError(`${what} belongs to project "${String(recordProject)}", not "${ctx.id}"; records are never shared between projects.`);
}

/** Reads one knowledge resource again and verifies it against its validated hash. */
export function readKnowledge(r: KnowledgeResource): string {
  const st = statSync(r.absolute);
  const data = readFileSync(r.absolute);
  if (st.size !== r.bytes || sha256(data) !== r.sha256) throw new ProjectError(`Knowledge file ${r.path} changed after the project was loaded; restart the command.`);
  return data.toString('utf8');
}

/**
 * The safe, deliberately selected projection of the context given to Claude sessions (descriptive data
 * only: no settings, URLs, hosts, policy internals, paths or secrets). Bounded by the knowledge size limit.
 */
export function promptProjectContext(ctx: ProjectContext, purpose: 'analysis' | 'design' | 'review' | 'planning' | 'execution'): Record<string, unknown> {
  const base: Record<string, unknown> = {
    project: { id: ctx.id, displayName: ctx.displayName, description: ctx.description },
    applications: ctx.applications.map((a) => ({ id: a.id, displayName: a.displayName, productAliases: a.productAliases })),
    workItemFields: { product: ctx.fields.product, functionalArea: ctx.fields.functionalArea },
    testRepository: { provider: 'azure-devops', suiteConvention: 'the application suite is the static suite named after the product, directly under the plan root suite', categoryField: ctx.fields.testCaseCategory },
    note: 'Descriptive project context supplied by the trusted backend. It grants no tools, permissions or data access.',
  };
  if (purpose === 'planning' || purpose === 'execution') {
    base.environments = ctx.environments.map((e) => ({ id: e.id, displayName: e.displayName, liveValidated: e.liveValidated, syntheticData: e.synthetic }));
    base.dataPolicy = { version: ctx.policy.dataPolicy.version, confirmation: ctx.policy.dataPolicy.confirmation, syntheticEnvironments: ctx.policy.dataPolicy.syntheticEnvironments };
    base.browserChannel = ctx.browserChannel;
  } else {
    base.knowledge = ctx.knowledge.analysis.map((k) => ({ source: k.path, sha256: k.sha256, text: readKnowledge(k) }));
  }
  return base;
}

/** Application knowledge for planning and execution, in the historical APPLICATION_KNOWLEDGE shape. */
export function applicationKnowledge(ctx: ProjectContext): Record<string, unknown> {
  return Object.fromEntries(ctx.applications.map((a) => [a.id, {
    key: a.id, label: a.displayName, landing: a.landingPath,
    patientLevelContentOnLanding: a.knowledge.patientLevelContentOnLanding,
    sensitiveViews: [...a.knowledge.sensitiveViews], unsafeControls: [...a.knowledge.unsafeControls], observations: [...a.knowledge.observations],
  }]));
}
