import { z } from 'zod';
import type { AdoClient } from '../../../utils/ado/adoClient';
import type { TestManagementService } from '../../../utils/ado/testManagement';
import type { TestManagementConfig } from '../../../utils/ado/testManagementConfig';
import { parseTestSteps } from '../ado/steps';
import { ADO_TOOL_PREFIX, type GatekeeperConfig } from '../config';
import { buildDescriptionHtml, buildStepsXml, INVERSE_REL, MCP_LINK_TYPE, workItemIdFromUrl } from './adoFormat';
import { assumptionNotesReader, assumptionNotesSha256, readAssumptionContext } from './assumptions';
import type { AssumptionNote } from '../review/derive';
import { checkRecordProject, ProjectBindingError } from '../../projects/context';
import { CONVENTION_FIELDS } from './conventions';
import { legacyPublicationKey, provenanceAuthor, publicationIdentity } from './identity';
import { learnConventions, mostCommon, observedSpelling, type FieldConventions } from './conventions';
import type { AdoTargetService } from './adoTarget';
import { resolveDestination, type Destination, type DestinationRequest } from './destination';
import { RegistryStore, type RegistryEntry } from './registry';
import { listRuns, type LoadedRun } from './runs';
import { assertPublicationId, hashOf, newPublicationId, readJsonIfExists, sha256, within, writeJsonExclusive } from './store';
import { blockingGlobalFindings, caseBlockingFindings, WorkspaceError, WorkspaceService, type WorkingCase, type Workspace } from './workspace';
import { localCaseReferences, localReferencesIn } from '../validation/testDesign';
import { isSkipUnder, isWarningUnder, NOTHING_TO_PUBLISH, pendingDecisions, type PublicationPolicy } from './policy';

export const PLAN_SCHEMA_VERSION = '1.0';
export const WRITE_TOOL = `${ADO_TOOL_PREFIX}wit_work_item_write`;
export const LINK_TOOL = `${ADO_TOOL_PREFIX}wit_work_item_link_write`;

const Step = z.object({ action: z.string(), expectedResult: z.string() });
const FieldValue = z.object({ name: z.string(), value: z.union([z.string(), z.number()]), format: z.enum(['Html', 'Markdown']).optional() });

export const PlanCase = z.object({
  localCaseId: z.string(),
  title: z.string(),
  origin: z.enum(['generated', 'manual']),
  caseRevision: z.number().int(),
  contentHash: z.string(),
  disposition: z.enum(['new', 'reuse', 'extend']),
  /** create = new work item; reuse/extend = existing; already-published / adopt = found via registry or marker. */
  action: z.enum(['create', 'reuse', 'extend', 'already-published', 'adopt']),
  publicationKey: z.string(),
  marker: z.string(),
  adoTestCaseIds: z.array(z.number().int()),
  create: z.object({ tool: z.literal(WRITE_TOOL), input: z.record(z.string(), z.unknown()) }).nullable(),
  extend: z.object({
    adoTestCaseId: z.number().int(), adoRev: z.number().int(), title: z.string(),
    before: z.array(Step), after: z.array(Step), tool: z.literal(WRITE_TOOL), input: z.record(z.string(), z.unknown()),
  }).nullable(),
  relationship: z.object({
    rel: z.string().nullable(),
    mcpLinkType: z.string().nullable(),
    storyId: z.number().int(),
    /** required: new item to link; present: already linked; needs-approval: existing human case without the link. */
    status: z.enum(['required', 'present', 'needs-approval', 'unknown']),
    targets: z.array(z.number().int()),
  }),
  suiteAssignment: z.enum(['add', 'already-present', 'after-suite-creation']),
  notes: z.array(z.string()),
  /**
   * A new case with assumption dependencies: the hash of its dependencies, the analysis assumptions they match and the Review answers its
   * description carries. Apply refuses the plan when the current answers differ (the preview is stale). Absent on other cases and older plans.
   */
  assumptionsSha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
});
export type PlanCase = z.infer<typeof PlanCase>;

export const Blocker = z.object({ code: z.string(), message: z.string(), localCaseId: z.string().nullable() });
export type Blocker = z.infer<typeof Blocker>;

export const PublicationPlan = z.object({
  schemaVersion: z.literal(PLAN_SCHEMA_VERSION),
  /** Milestone R.4: the Gatekeeper project of this plan (not the Azure DevOps project). Absent on historical SM1 plans. */
  project: z.string().regex(/^[a-z][a-z0-9-]{1,30}[a-z0-9]$/).optional(),
  publicationId: z.string(),
  createdAt: z.string(),
  createdBy: z.string(),
  storyId: z.number().int(),
  story: z.object({ title: z.string().nullable(), project: z.string().nullable(), analysedRevision: z.number().int().nullable(), liveRevision: z.number().int().nullable(), reassessedRevision: z.number().int().nullable() }),
  generationRunId: z.string(),
  runStatus: z.string(),
  workspaceRevision: z.number().int(),
  destination: z.custom<Destination>(),
  /**
   * The run's selected publishing destination (revision and hash of its `ado-target/` record) that this plan was
   * built against. Absent on historical plans, which predate destination selection.
   */
  adoTarget: z.object({ revision: z.number().int().positive(), contentSha256: z.string().regex(/^[0-9a-f]{64}$/), planId: z.number().int().positive(), suiteId: z.number().int().positive(), suitePath: z.string() }).strict().optional(),
  /**
   * The publication policy this plan was built under (see policy.ts). Absent means the standard policy, so historical
   * plans and their hashes are unchanged.
   */
  policy: z.literal('simplified').optional(),
  /** Explicit decisions of the person publishing (simplified policy only). Part of the plan and of its hash. */
  decisions: z.object({ crossProjectLink: z.object({ required: z.boolean(), confirmed: z.boolean() }).strict().optional() }).strict().optional(),
  /**
   * Mandatory fields of the destination project's Test Case type that the new cases need (simplified policy only). `cases`
   * lists the cases that had no value of their own; `value` is the single value the person supplied for all of them.
   */
  mandatoryFields: z.array(z.object({ referenceName: z.string(), name: z.string(), allowedValues: z.array(z.string()), cases: z.array(z.string()), value: z.string().nullable() }).strict()).optional(),
  configurations: z.object({ source: z.string(), ids: z.array(z.number().int()) }),
  conventions: z.object({ sampledCaseIds: z.array(z.number().int()), sampleSources: z.array(z.string()), relationship: z.object({ rel: z.string().nullable(), counts: z.record(z.string(), z.number()), source: z.enum(['observed', 'default']).nullable().optional() }), values: z.record(z.string(), z.array(z.object({ value: z.string(), count: z.number() }))) }),
  cases: z.array(PlanCase),
  excluded: z.array(z.object({ localCaseId: z.string(), reason: z.string() })),
  notIncluded: z.array(z.object({ localCaseId: z.string(), state: z.string(), reason: z.string() })),
  blockers: z.array(Blocker),
  warnings: z.array(z.string()),
  writes: z.object({ suiteCreation: z.boolean(), createWorkItems: z.number().int(), extendWorkItems: z.number().int(), links: z.number().int(), suiteAssignments: z.number().int(), tools: z.array(z.string()) }),
});
export type PublicationPlan = z.infer<typeof PublicationPlan>;

export const PublicationApproval = z.object({
  publicationId: z.string(),
  planSha256: z.string(),
  approvedBy: z.string(),
  approvedAt: z.string(),
  /** Existing ADO cases the approver separately allowed to be modified (Extend). */
  approvedExtendIds: z.array(z.number().int()),
  /** Existing ADO cases the approver allowed to be linked to the story (Reuse/Extend without the link). */
  approvedReuseLinkIds: z.array(z.number().int()),
  approvedSuiteCreation: z.boolean(),
  note: z.string().nullable(),
});
export type PublicationApproval = z.infer<typeof PublicationApproval>;

/**
 * Parses a stored plan and computes the SHA-256 its approval must name (the hash of the parsed plan).
 * Pure: shared by PublicationPlanner.readPlan and the read-only compatibility inspector (Milestone R.3).
 */
export function publicationPlanDigest(raw: unknown): { plan: PublicationPlan; sha256: string } {
  const plan = PublicationPlan.parse(raw);
  return { plan, sha256: hashOf(plan) };
}

/** The historical SM1 publication key (frozen; see identity.ts for the per-project identity). */
export const publicationKeyOf = (storyId: number, runId: string, localCaseId: string): string => legacyPublicationKey(storyId, runId, localCaseId);
const norm = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const wiqlString = (s: string): string => {
  if (!/^[A-Za-z0-9 ._-]+$/.test(s)) throw new Error(`Refusing to put "${s}" into a WIQL query.`);
  return `'${s}'`;
};

/**
 * Reads and validates a stored publication plan without any Azure DevOps access. Used to find the run of a
 * publication before its destination is bound. A plan of another project is never used.
 */
export function readStoredPlan(config: GatekeeperConfig, storyId: number, publicationId: string): { plan: PublicationPlan; sha256: string } {
  assertPublicationId(publicationId);
  const raw = readJsonIfExists(within(config.artifactRoot, String(storyId), 'publications', publicationId, 'publication-plan.json'));
  if (!raw) throw new PublicationError('not-found', `Publication ${publicationId} does not exist for story ${storyId}.`);
  const read = publicationPlanDigest(raw);
  // Milestone R.4: a plan of another project (or an untagged plan outside the SM1 namespace) is never used.
  try { checkRecordProject(config.project, read.plan.project, `Publication plan ${publicationId}`); } catch (error) { if (error instanceof ProjectBindingError) throw new PublicationError('invalid', error.message); throw error; }
  return read;
}

export interface PlannerDeps {
  config: GatekeeperConfig;
  /** Bound to the run's selected plan (never read from the environment). */
  tmConfig: TestManagementConfig;
  /** The run's selected destination: its record is verified against Azure DevOps before a plan is built. */
  adoTargets: AdoTargetService;
  client: AdoClient;
  tm: TestManagementService;
  workspaces: WorkspaceService;
  registry: RegistryStore;
  now?: () => Date;
}

export class PublicationError extends Error {
  constructor(readonly code: 'run-selection' | 'not-found' | 'invalid' | 'blocked' | 'stale' | 'unauthorized' | 'writes-disabled', message: string, readonly details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'PublicationError';
  }
}

/**
 * Chooses the generation run to publish. An explicit --run always wins. Otherwise the only run with
 * approved cases, or the only generation run. A newer run is never chosen over another automatically.
 */
export function selectRun(root: string, storyId: number, workspaces: WorkspaceService, requested?: string): string {
  const runs = listRuns(root, storyId).filter((r) => r.hasDesign);
  if (requested) {
    const r = runs.find((x) => x.runId === requested);
    if (!r) throw new PublicationError('not-found', `Run ${requested} is not a generation run of story ${storyId}.`);
    return r.runId;
  }
  const approved = runs.filter((r) => r.hasWorkspace && (workspaces.read(storyId, r.runId)?.cases.some((c) => c.state === 'Approved') ?? false));
  if (approved.length === 1) return approved[0].runId;
  const list = runs.map((r) => `${r.runId} (${r.status}, ${r.testCases} cases, design ${r.designValid ? 'valid' : 'invalid'}${r.hasWorkspace ? ', has workspace' : ''})`).join('; ');
  if (approved.length > 1) throw new PublicationError('run-selection', `Several runs have approved cases; choose one with --run: ${list}`, { runs });
  const valid = runs.filter((r) => r.designValid);
  if (valid.length === 1) return valid[0].runId;
  if (valid.length === 0) throw new PublicationError('run-selection', `Story ${storyId} has no generation run with a valid test design. Run sm1:generate first.`);
  throw new PublicationError('run-selection', `Story ${storyId} has ${valid.length} generation runs and none has approved cases; choose one with --run: ${list}`, { runs });
}

export class PublicationPlanner {
  private readonly now: () => Date;
  constructor(private readonly d: PlannerDeps) { this.now = d.now ?? (() => new Date()); }

  dir(storyId: number, publicationId: string): string {
    assertPublicationId(publicationId);
    return within(this.d.config.artifactRoot, String(storyId), 'publications', publicationId);
  }

  readPlan(storyId: number, publicationId: string): { plan: PublicationPlan; sha256: string } {
    return readStoredPlan(this.d.config, storyId, publicationId);
  }

  readApproval(storyId: number, publicationId: string): PublicationApproval | null {
    const raw = readJsonIfExists(within(this.dir(storyId, publicationId), 'publication-approval.json'));
    return raw ? PublicationApproval.parse(raw) : null;
  }

  /** Builds and stores a publication plan. Reads only; writes nothing to Azure DevOps. */
  async build(input: { storyId: number; runId?: string; request: DestinationRequest; actor: string; policy?: PublicationPolicy; crossProjectLink?: boolean; fieldValues?: Record<string, string>; replaceFieldValues?: boolean }): Promise<PublicationPlan> {
    const { config, tmConfig, client, tm, workspaces, registry } = this.d;
    const runId = selectRun(config.artifactRoot, input.storyId, workspaces, input.runId);
    const ws = workspaces.read(input.storyId, runId);
    if (!ws) throw new PublicationError('not-found', `Run ${runId} has no review workspace yet. Create it (sm1:workspace init) and approve cases before publishing.`);
    const run = workspaces.loadRun(input.storyId, runId);
    const blockers: Blocker[] = [];
    const warnings: string[] = [];
    const policy: PublicationPolicy = input.policy ?? 'standard';
    const simplified = policy === 'simplified';
    // Under the simplified policy some conditions are warnings (policy.ts); everything else still blocks.
    const block = (code: string, message: string, localCaseId: string | null = null): void => {
      if (isWarningUnder(policy, code)) warnings.push(isSkipUnder(policy, code) ? `${message} This case is left out of the plan.` : message); else blockers.push({ code, message, localCaseId });
    };

    // The run's selected destination: re-read from Azure DevOps (a changed plan name or suite path is refused), and the
    // bound configuration must be exactly that selection.
    const selection = await this.d.adoTargets.verifyLive(input.storyId, runId);
    if (selection.content.planId !== tmConfig.planId || selection.content.planName !== tmConfig.expectedPlanName || selection.content.project.toLowerCase() !== tmConfig.project.toLowerCase() || selection.content.organization.toLowerCase() !== tmConfig.organization.toLowerCase()) {
      throw new PublicationError('invalid', 'The Azure DevOps configuration is not the one bound to the run\'s selected destination.');
    }

    // Live verification: the selected plan, story revision, hierarchy.
    await tm.verifyPlan();
    const hierarchy = await tm.getHierarchy();
    warnings.push(...hierarchy.warnings);
    const storyLive = await client.getWorkItemWithRelations(input.storyId).catch((error: Error) => { block('story-unreadable', `Story ${input.storyId} could not be read live: ${client.redact(error.message)}${simplified ? ' The story relationship cannot be verified before publishing; the link is attempted and verified afterwards, and is never reported as created unless it is read back.' : ''}`); return null; });
    const liveRevision = storyLive?.rev ?? null;
    const analysedRevision = ws.source.rootRevision;
    const reassessed = ws.storyReassessment?.toRevision ?? null;
    if (storyLive && liveRevision !== analysedRevision && liveRevision !== reassessed) {
      block('story-changed', `Story ${input.storyId} is at revision ${liveRevision}, but the cases were designed from revision ${analysedRevision}${reassessed ? ` (reassessed for ${reassessed})` : ''}. Review the changes and record a reassessment (sm1:workspace reassess --revision ${liveRevision}), or run a fresh analysis and generation. Nothing is regenerated automatically.`);
    }
    const storyProject = storyLive ? String(storyLive.fields['System.TeamProject'] ?? '') || null : null;
    const crossProject = Boolean(storyProject && storyProject.toLowerCase() !== tmConfig.project.toLowerCase());
    if (crossProject) warnings.push(`The story is in project ${storyProject}; the destination plan is in project ${tmConfig.project}. Links will cross projects.${simplified && !input.crossProjectLink ? ' This needs your explicit confirmation before the plan can be approved.' : ''}`);

    // Destination.
    const application = run.dossier.items.find((i) => i.id === input.storyId)?.product ?? null;
    const destination = resolveDestination({ hierarchy, organization: tmConfig.organization, project: tmConfig.project, application, productField: config.project.fields.product, analysis: run.analysis, cases: ws.cases, request: input.request, selectedParent: { suiteId: selection.content.suiteId } });
    for (const b of destination.blockers) block('destination', b);
    warnings.push(...destination.warnings);
    if (destination.mode === 'new') warnings.push(`A new static suite "${destination.proposedSuite?.name}" would be created under ${destination.proposedSuite?.parentPath}; this needs explicit approval.`);

    // Configurations (inherit valid suite defaults unless explicit).
    let configurations = { source: 'unresolved', ids: [] as number[] };
    const configSuite = destination.suite?.id ?? destination.proposedSuite?.parentId ?? null;
    if (destination.configuration.mode === 'explicit') configurations = { source: 'explicit', ids: destination.configuration.ids };
    else if (configSuite !== null) {
      const r = await tm.resolveDefaultConfigurations(configSuite);
      configurations = { source: r.source === 'suite-default' ? `inherited from suite ${configSuite}` : 'server default', ids: r.configurationIds };
      if (r.configurationIds.length === 0) warnings.push('No default configuration was found on the suite or its ancestors; the server default will apply.');
    }

    // Conventions from existing cases in the destination (and its parent).
    const sampleSuites = [destination.suite?.id, destination.proposedSuite?.parentId, destination.parentSuite?.id].filter((x): x is number => typeof x === 'number');
    const noConventions = (why: string): FieldConventions => ({ sampledCaseIds: [], sampleSources: [], values: {}, relationship: { rel: null, counts: {}, evidence: [] }, warnings: [why] }) as FieldConventions;
    const learn = (): Promise<FieldConventions> => learnConventions(client, { planId: hierarchy.plan.id, suiteIds: [...new Set(sampleSuites)], storyId: input.storyId, sample: config.publish.sampleCases, fields: this.conventionFields() });
    // The conventions include the story's own links. When the story is unreadable (a warning under the simplified policy)
    // they cannot be learned, so none are assumed.
    const conventions = sampleSuites.length
      ? await (simplified && !storyLive ? learn().catch((): FieldConventions => noConventions('Conventions could not be learned because the story could not be read; none are assumed.')) : learn())
      : noConventions('No suite to learn conventions from.');
    warnings.push(...conventions.warnings);
    // Generated cases are always linked to the story: by the observed convention when it is clear, otherwise
    // by the configured default (SM1_DEFAULT_LINK_TYPE). The default never overrides clear evidence, and it
    // is used for tied evidence only when it is one of the tied relations.
    let rel = conventions.relationship.rel;
    let relSource: 'observed' | 'default' | null = rel ? 'observed' : null;
    const fallback = config.publish.defaultLinkRel;
    if (!rel && fallback) {
      const ranked = Object.entries(conventions.relationship.counts).sort((a, b) => b[1] - a[1]);
      const tied = ranked.filter(([, n]) => n === ranked[0]?.[1]).map(([r]) => r);
      if (tied.length === 0 || tied.includes(fallback)) {
        rel = fallback;
        relSource = 'default';
        warnings.push(`No clear story relationship convention was observed; generated cases will be linked with the default ${fallback} (SM1_DEFAULT_LINK_TYPE).`);
      } else {
        warnings.push(`The default link ${fallback} (SM1_DEFAULT_LINK_TYPE) is not among the tied observed relationships (${tied.join(', ')}); it is not used.`);
      }
    }
    const mcpLinkType = rel ? MCP_LINK_TYPE[rel] ?? null : null;
    if (rel && !mcpLinkType) warnings.push(`The relationship ${rel} has no known MCP link type; it cannot be created automatically.`);

    const suiteMembers = new Set(destination.suite ? (await client.listSuiteTestCases(hierarchy.plan.id, destination.suite.id)).map((c) => c.workItem.id) : []);
    const reg = registry.read(input.storyId);
    // A case counts as linked only by the planned relation (seen from the story, so inverted); a link of
    // another type does not satisfy it.
    const storySideRel = rel ? INVERSE_REL[rel] ?? null : null;
    const storyLinks = new Set((storyLive?.relations ?? []).filter((r) => storySideRel !== null && r.rel === storySideRel)
      .map((r) => workItemIdFromUrl(r.url)).filter((x): x is number => x !== null));

    // Global findings and readiness.
    for (const f of blockingGlobalFindings(ws)) block('global-finding', `Global finding ${f.findingId} (${f.severity}) is unresolved: ${f.description.slice(0, 200)}`);

    const approvedCases = ws.cases.filter((c) => c.state === 'Approved' || c.state === 'PublicationFailed' && c.approval);
    // Milestone R.4: the project's publication identity (SM1: the frozen legacy key and marker).
    const project = config.project;
    const strategy = project.policy.publicationIdentity;
    const identityOf = (localCaseId: string) => publicationIdentity(strategy, { project: project.id, organization: tmConfig.organization, adoProject: tmConfig.project, planId: tmConfig.planId, storyId: input.storyId, runId, localCaseId });
    const author = provenanceAuthor(strategy, project.displayName);
    const markers = new Map(approvedCases.map((c) => [c.localCaseId, identityOf(c.localCaseId).marker]));
    const markerHits = await this.findMarkers([...markers.values()]);

    const excluded = ws.cases.filter((c) => c.state === 'Excluded').map((c) => ({ localCaseId: c.localCaseId, reason: c.exclusion?.reason ?? 'excluded' }));
    const notIncluded = ws.cases.filter((c) => !['Approved', 'Excluded', 'Published', 'PublicationFailed'].includes(c.state) || (c.state === 'PublicationFailed' && !c.approval))
      .map((c) => ({ localCaseId: c.localCaseId, state: c.state, reason: c.state === 'ReadyForApproval' ? 'ready but not approved' : 'not approved' }));
    if (notIncluded.length) warnings.push(`${notIncluded.length} case(s) are not approved and will not be published: ${notIncluded.map((c) => `${c.localCaseId} (${c.state})`).join(', ')}.`);

    const cases: PlanCase[] = [];
    // R.7B.4: outbound case content must not refer to other generated cases by local ID. Nothing is
    // corrected automatically: a person edits the case, which invalidates its approval, and approves again.
    const blockLocalReferences = (localCaseId: string, refs: Array<{ field: string; reference: string }>, op: 'create' | 'extend'): void => {
      if (refs.length === 0) return;
      block('local-reference', `${localCaseId}: the ${op === 'create' ? 'new case' : 'step update'} would publish local case reference(s) ${refs.map((r) => `${r.reference} in ${r.field}`).join(', ')}, which do not exist in Azure DevOps. Edit the case to describe the dependency (this invalidates its approval) and approve it again.`, localCaseId);
    };
    const omittedFields = new Map<string, Set<string>>();
    const omit = (field: string, why: string): void => { omittedFields.set(field, (omittedFields.get(field) ?? new Set()).add(why)); };
    // The assumption answers recorded in Review, written into each new case's description. Read once, only when a new case depends on an assumption.
    const notesOf = assumptionNotesReader(() => readAssumptionContext(config, workspaces, input.storyId, runId));
    const caseNotes = new Map<string, AssumptionNote[]>();

    for (const wc of [...approvedCases, ...ws.cases.filter((c) => c.state === 'Published')]) {
      const { key, marker: ownMarker } = identityOf(wc.localCaseId);
      const marker = markers.get(wc.localCaseId) ?? ownMarker;
      const own = reg.entries.find((e) => e.publicationKey === key && e.adoTestCaseId !== null) ?? null;
      const notes: string[] = [];
      if (wc.state !== 'Published') {
        if (!wc.approval || wc.approval.contentHash !== wc.contentHash || wc.approval.caseRevision !== wc.revision) { block('approval-invalid', `${wc.localCaseId} approval does not match its current content.`, wc.localCaseId); continue; }
        for (const f of caseBlockingFindings(ws, wc.localCaseId)) block('case-finding', `${wc.localCaseId} has unresolved major finding ${f.findingId}.`, wc.localCaseId);
      }
      const c = wc.case;
      const base = {
        localCaseId: wc.localCaseId, title: c.title, origin: wc.origin, caseRevision: wc.revision, contentHash: wc.contentHash, disposition: c.disposition,
        publicationKey: key, marker, create: null, extend: null, notes,
      };
      const relFor = (ids: number[], isNew: boolean): PlanCase['relationship'] => {
        if (isNew) return { rel, mcpLinkType, storyId: input.storyId, status: rel && mcpLinkType ? 'required' : 'unknown', targets: [] };
        const present = ids.filter((id) => storyLinks.has(id));
        const missing = ids.filter((id) => !storyLinks.has(id));
        return { rel, mcpLinkType, storyId: input.storyId, status: missing.length === 0 ? 'present' : rel && mcpLinkType ? 'needs-approval' : 'unknown', targets: missing.length ? missing : present };
      };
      const assignment = (ids: number[]): PlanCase['suiteAssignment'] => (destination.mode === 'new' ? 'after-suite-creation' : ids.length && ids.every((id) => suiteMembers.has(id)) ? 'already-present' : 'add');

      // Already published (this run) or published with identical content from another run.
      const crossRun = reg.entries.find((e) => e.storyId === input.storyId && e.generationRunId !== runId && e.contentHash === wc.contentHash && e.adoTestCaseId !== null) ?? null;
      const known = own ?? crossRun;
      if (known && known.adoTestCaseId !== null) {
        if (crossRun && !own) notes.push(`Identical content was already published as ADO ${crossRun.adoTestCaseId} from run ${crossRun.generationRunId} (${crossRun.localCaseId}); it is reused, not created again.`);
        cases.push({ ...base, action: 'already-published', adoTestCaseIds: [known.adoTestCaseId], relationship: relFor([known.adoTestCaseId], false), suiteAssignment: assignment([known.adoTestCaseId]) });
        continue;
      }
      if (wc.state === 'Published') continue;
      const hit = markerHits.get(marker) ?? [];
      if (hit.length > 1) { block('marker-ambiguous', `${wc.localCaseId}: several work items carry marker ${marker} (${hit.join(', ')}); reconcile them manually.`, wc.localCaseId); continue; }
      if (hit.length === 1) {
        notes.push(`ADO ${hit[0]} already carries this case's marker (an earlier publication attempt created it); it will be verified and registered, not created again.`);
        cases.push({ ...base, action: 'adopt', adoTestCaseIds: hit, relationship: relFor(hit, false), suiteAssignment: assignment(hit) });
        continue;
      }

      if (c.disposition === 'new') {
        // Title similarity is only a warning; duplicates are prevented by keys, markers and content hashes.
        const similar = reg.entries.filter((e) => e.storyId === input.storyId && e.generationRunId !== runId && e.adoTestCaseId !== null);
        const sameTitle = similar.filter((e) => norm(c.title) === norm(this.titleOf(e)));
        if (sameTitle.length) warnings.push(`${wc.localCaseId}: a case with the same title was published from another run (ADO ${sameTitle.map((e) => e.adoTestCaseId).join(', ')}) with different content. Publishing creates a separate case; exclude this one if it is the same test.`);
        if (c.title.length > 255) block('field-invalid', `${wc.localCaseId}: the title exceeds 255 characters.`, wc.localCaseId);
        blockLocalReferences(wc.localCaseId, localCaseReferences(c, 'create'), 'create');
        let notes: AssumptionNote[];
        try { notes = notesOf(wc.localCaseId, c.assumptionDependencies); } catch (error) {
          block('assumption-answers', `${wc.localCaseId}: the assumption answers recorded in Review cannot be read, so its description cannot be built: ${(error as Error).message}`, wc.localCaseId);
          continue;
        }
        const answerRefs = [...new Set(notes.flatMap((n) => (n.answer ? localReferencesIn(n.answer) : [])))];
        if (answerRefs.length) block('local-reference', `${wc.localCaseId}: an assumption answer recorded in Review would publish local case reference(s) ${answerRefs.join(', ')}, which do not exist in Azure DevOps. Change the answer in Review (Requirement coverage), then create a new preview.`, wc.localCaseId);
        caseNotes.set(wc.localCaseId, notes);
        const fields = this.createFields(wc, run, conventions, marker, { author, storyId: input.storyId, generationRunId: runId, localCaseId: wc.localCaseId, caseRevision: wc.revision, contentHash: wc.contentHash, publicationId: 'PENDING' }, omit, notes);
        cases.push({ ...base, action: 'create', adoTestCaseIds: [], create: { tool: WRITE_TOOL, input: { action: 'create', project: tmConfig.project, workItemType: 'Test Case', fields } }, relationship: relFor([], true), suiteAssignment: destination.mode === 'new' ? 'after-suite-creation' : 'add', ...(notes.length ? { assumptionsSha256: assumptionNotesSha256(notes) } : {}) });
        if (!rel || !mcpLinkType) block('relationship-unknown', `${wc.localCaseId}: no story relationship convention was established from existing cases and no usable default is configured (SM1_DEFAULT_LINK_TYPE); ${simplified ? 'the new case will be published WITHOUT a link to the story, and no link will be created' : 'the new case could not be linked'}.`, wc.localCaseId);
        continue;
      }

      // Reuse / extend existing human-authored cases: verified live, never modified unless approved separately.
      const existing = await client.getWorkItemsBatch(c.existingTestCaseIds, ['System.WorkItemType', 'System.TeamProject', 'System.Title', 'Microsoft.VSTS.TCM.Steps']);
      const byId = new Map(existing.map((w) => [w.id, w]));
      let ok = true;
      for (const id of c.existingTestCaseIds) {
        const w = byId.get(id);
        if (!w) { block('existing-missing', `${wc.localCaseId}: existing test case ${id} was not found.`, wc.localCaseId); ok = false; continue; }
        if (w.fields['System.WorkItemType'] !== 'Test Case') { block('existing-invalid', `${wc.localCaseId}: work item ${id} is a ${String(w.fields['System.WorkItemType'])}, not a Test Case.`, wc.localCaseId); ok = false; }
        if (String(w.fields['System.TeamProject'] ?? '').toLowerCase() !== tmConfig.project.toLowerCase()) { block('existing-project', `${wc.localCaseId}: test case ${id} is in project ${String(w.fields['System.TeamProject'])}, not ${tmConfig.project}.`, wc.localCaseId); ok = false; }
      }
      if (!ok) continue;
      // Existing human-authored content is reported, never corrected here (R.7B.4).
      for (const id of c.existingTestCaseIds) {
        const w = byId.get(id)!;
        const liveSteps = parseTestSteps(String(w.fields['Microsoft.VSTS.TCM.Steps'] ?? '')).steps;
        const found = localReferencesIn([String(w.fields['System.Title'] ?? ''), ...liveSteps.flatMap((s) => [s.action, s.expectedResult])].join('\n'));
        if (found.length) warnings.push(`${wc.localCaseId}: existing test case ${id} already contains local-style case reference(s) ${found.join(', ')} in its title or steps. This plan does not change that content${c.disposition === 'extend' ? ' except by the approved step replacement' : ''}; correct it in Azure DevOps separately if it is wrong.`);
      }
      if (c.disposition === 'reuse') {
        // Reuse writes no case content (only suite assignment and, with separate approval, a link).
        const own = localCaseReferences(c, 'design');
        if (own.length) notes.push(`The generated reuse case text contains local reference(s) ${[...new Set(own.map((r) => r.reference))].join(', ')}; it is not published, because reuse does not write case content.`);
        notes.push('Reuse: the existing case is assigned to the destination suite only; its content is not modified.');
        cases.push({ ...base, action: 'reuse', adoTestCaseIds: c.existingTestCaseIds, relationship: relFor(c.existingTestCaseIds, false), suiteAssignment: assignment(c.existingTestCaseIds) });
        continue;
      }
      if (c.existingTestCaseIds.length !== 1) { block('extend-target', `${wc.localCaseId}: an extend case must name exactly one existing test case (found ${c.existingTestCaseIds.length}).`, wc.localCaseId); continue; }
      const target = byId.get(c.existingTestCaseIds[0])!;
      const before = parseTestSteps(String(target.fields['Microsoft.VSTS.TCM.Steps'] ?? '')).steps.map((s) => ({ action: s.action, expectedResult: s.expectedResult }));
      const after = c.steps.map((s) => ({ action: s.action, expectedResult: s.expectedResult }));
      if (target.rev === undefined) { block('extend-target', `${wc.localCaseId}: the revision of test case ${target.id} is unknown.`, wc.localCaseId); continue; }
      blockLocalReferences(wc.localCaseId, localCaseReferences(c, 'extend'), 'extend');
      const unpublished = localCaseReferences(c, 'design').filter((r) => !r.field.startsWith('steps['));
      if (unpublished.length) notes.push(`Local reference(s) in ${unpublished.map((r) => `${r.field} (${r.reference})`).join(', ')} are not published, because extend replaces only the steps.`);
      notes.push(`Extend: replaces the steps of existing case ${target.id} (revision ${target.rev}) after separate approval; title and other fields unchanged.`);
      cases.push({
        ...base, action: 'extend', adoTestCaseIds: [target.id],
        extend: {
          adoTestCaseId: target.id, adoRev: target.rev, title: String(target.fields['System.Title'] ?? ''), before, after, tool: WRITE_TOOL,
          input: { action: 'update', id: target.id, project: tmConfig.project, updates: [{ op: 'Test', path: '/rev', value: target.rev }, { op: 'Replace', path: '/fields/Microsoft.VSTS.TCM.Steps', value: buildStepsXml(c.steps) }] },
        },
        relationship: relFor([target.id], false), suiteAssignment: assignment([target.id]),
      });
    }
    for (const [field, whys] of omittedFields) warnings.push(`${field} is not set on new cases: ${[...whys].join('; ')}.`);
    if (cases.length === 0) block('nothing-to-publish', 'No approved case is ready for publication. Approve cases first (sm1:workspace approve).');

    // Mandatory fields of the destination project (simplified policy): the only policy blockers besides the destination.
    const mandatoryFields = simplified ? await this.mandatoryFields(cases, input, warnings, block) : undefined;

    const publicationId = newPublicationId(this.now());
    for (const pc of cases) if (pc.create) {
      // Provenance names the publication; rebuild the description now that the ID is known.
      const wc = ws.cases.find((x) => x.localCaseId === pc.localCaseId)!;
      const fields = (pc.create.input.fields as Array<z.infer<typeof FieldValue>>).map((f) => (f.name === 'System.Description'
        ? { ...f, value: buildDescriptionHtml(wc.case, { author, storyId: input.storyId, generationRunId: runId, localCaseId: pc.localCaseId, caseRevision: pc.caseRevision, contentHash: pc.contentHash, publicationId }, caseNotes.get(pc.localCaseId) ?? []) }
        : f));
      pc.create.input = { ...pc.create.input, fields };
    }
    const links = cases.filter((c) => c.relationship.status === 'required').length + cases.filter((c) => c.relationship.status === 'needs-approval').length;
    const plan: PublicationPlan = {
      schemaVersion: PLAN_SCHEMA_VERSION, project: project.id, publicationId, createdAt: this.now().toISOString(), createdBy: input.actor, storyId: input.storyId,
      story: { title: storyLive ? String(storyLive.fields['System.Title'] ?? '') : null, project: storyProject, analysedRevision, liveRevision, reassessedRevision: reassessed },
      generationRunId: runId, runStatus: run.status, workspaceRevision: ws.revision, destination,
      adoTarget: { revision: selection.revision, contentSha256: selection.contentSha256, planId: selection.content.planId, suiteId: selection.content.suiteId, suitePath: selection.content.suitePath },
      configurations,
      conventions: { sampledCaseIds: conventions.sampledCaseIds, sampleSources: conventions.sampleSources, relationship: { rel, counts: conventions.relationship.counts, source: relSource }, values: conventions.values },
      ...(simplified ? { policy: 'simplified' as const, ...(mandatoryFields ? { mandatoryFields } : {}), decisions: { crossProjectLink: { required: crossProject, confirmed: crossProject && input.crossProjectLink === true } } } : {}),
      cases, excluded, notIncluded, blockers, warnings,
      writes: {
        suiteCreation: destination.mode === 'new',
        createWorkItems: cases.filter((c) => c.action === 'create').length,
        extendWorkItems: cases.filter((c) => c.action === 'extend').length,
        links,
        suiteAssignments: cases.filter((c) => c.suiteAssignment !== 'already-present').length,
        tools: [...new Set([...(cases.some((c) => c.create || c.extend) ? [WRITE_TOOL] : []), ...(links ? [LINK_TOOL] : [])])],
      },
    };
    writeJsonExclusive(within(this.dir(input.storyId, publicationId), 'publication-plan.json'), PublicationPlan.parse(plan));
    return plan;
  }

  /**
   * Reads the destination project's required fields of the Test Case type and makes sure every new case has a value for
   * each (simplified policy). A value the person supplied once applies to every new case that has none of its own;
   * with `replaceFieldValues` it also replaces values the cases already carry. Fields the system manages (System.*) and
   * fields with a default are not asked for. Missing or invalid values are blockers; a failed read is a warning, because
   * Azure DevOps itself then decides when the cases are created.
   */
  private async mandatoryFields(cases: PlanCase[], input: { fieldValues?: Record<string, string>; replaceFieldValues?: boolean }, warnings: string[], block: (code: string, message: string, localCaseId?: string | null) => void): Promise<PublicationPlan['mandatoryFields']> {
    const creating = cases.filter((c) => c.create);
    if (creating.length === 0) return undefined;
    let defs: Awaited<ReturnType<AdoClient['getWorkItemTypeFields']>>;
    try { defs = await this.d.client.getWorkItemTypeFields('Test Case'); } catch (error) {
      warnings.push(`The mandatory fields of the Test Case type in project ${this.d.tmConfig.project} could not be read (${this.d.client.redact((error as Error).message)}); Azure DevOps will check them when the cases are created.`);
      return undefined;
    }
    const supplied = input.fieldValues ?? {};
    const required = defs.filter((f) => f.alwaysRequired && !f.referenceName.startsWith('System.') && (f.defaultValue === undefined || f.defaultValue === null || f.defaultValue === ''));
    const out: NonNullable<PublicationPlan['mandatoryFields']> = [];
    for (const f of required) {
      const name = f.name ?? f.referenceName;
      const allowed = (f.allowedValues ?? []).filter((v): v is string => typeof v === 'string');
      const value = supplied[f.referenceName] ?? null;
      const fieldsOf = (c: PlanCase) => c.create!.input.fields as Array<z.infer<typeof FieldValue>>;
      const lacking = creating.filter((c) => !fieldsOf(c).some((x) => x.name === f.referenceName));
      const entry = { referenceName: f.referenceName, name, allowedValues: allowed, cases: lacking.map((c) => c.localCaseId), value };
      if (value !== null && allowed.length && !allowed.includes(value)) {
        block('mandatory-field-invalid', `"${value}" is not an allowed value of the mandatory field ${name} (${f.referenceName}). Allowed: ${allowed.join(', ')}.`);
        out.push(entry);
        continue;
      }
      for (const c of creating) {
        const fields = fieldsOf(c);
        const at = fields.findIndex((x) => x.name === f.referenceName);
        if (value !== null && at < 0) fields.push({ name: f.referenceName, value });
        else if (value !== null && at >= 0 && input.replaceFieldValues) fields[at] = { name: f.referenceName, value };
      }
      if (lacking.length && value === null) block('mandatory-field-missing', `The mandatory field ${name} (${f.referenceName}) has no value for ${lacking.length} case(s): ${lacking.map((c) => c.localCaseId).join(', ')}. Provide one value; it is applied to all of them.`);
      if (lacking.length || (value !== null && input.replaceFieldValues)) out.push(entry);
    }
    const unused = Object.keys(supplied).filter((k) => !required.some((f) => f.referenceName === k));
    if (unused.length) warnings.push(`Value(s) supplied for ${unused.join(', ')} were ignored: not a mandatory field of the Test Case type.`);
    return out;
  }

  private titleOf(e: RegistryEntry): string {
    const ws = this.d.workspaces.read(e.storyId, e.generationRunId);
    return ws?.cases.find((c) => c.localCaseId === e.localCaseId)?.case.title ?? '';
  }

  /** Work items in the destination project that carry any of the given marker tags. */
  async findMarkers(markers: string[]): Promise<Map<string, number[]>> {
    const out = new Map<string, number[]>();
    if (markers.length === 0) return out;
    const { client, tmConfig } = this.d;
    for (let i = 0; i < markers.length; i += 40) {
      const chunk = markers.slice(i, i + 40);
      const wiql = `SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = ${wiqlString(tmConfig.project)} AND [System.WorkItemType] = 'Test Case' AND (${chunk.map((m) => `[System.Tags] CONTAINS ${wiqlString(m)}`).join(' OR ')})`;
      const ids = await client.queryWorkItemIds(wiql);
      const items = ids.length ? await client.getWorkItemsBatch(ids, ['System.Tags']) : [];
      for (const w of items) {
        const tags = String(w.fields['System.Tags'] ?? '').split(';').map((t) => t.trim().toLowerCase());
        for (const m of chunk) if (tags.includes(m.toLowerCase())) out.set(m, [...(out.get(m) ?? []), w.id]);
      }
    }
    return out;
  }

  /** Convention fields with the project's field names in place of the SM1 Custom.* names (SM1: unchanged). */
  private conventionFields(): string[] {
    const f = this.d.config.project.fields;
    const sm1: Record<string, string> = { 'Custom.Product': f.product, 'Custom.FunctionalArea': f.functionalArea, 'Custom.TestCaseCategory': f.testCaseCategory };
    return [...new Set(CONVENTION_FIELDS.map((x) => sm1[x] ?? x))];
  }

  private createFields(wc: WorkingCase, run: LoadedRun, conv: FieldConventions, marker: string, prov: Parameters<typeof buildDescriptionHtml>[1], omit: (field: string, why: string) => void, notes: readonly AssumptionNote[]): Array<z.infer<typeof FieldValue>> {
    const c = wc.case;
    const fields: Array<z.infer<typeof FieldValue>> = [
      { name: 'System.Title', value: c.title },
      { name: 'Microsoft.VSTS.TCM.Steps', value: buildStepsXml(c.steps) },
      { name: 'System.Description', value: buildDescriptionHtml(c, prov, notes), format: 'Html' },
      { name: 'Microsoft.VSTS.Common.Priority', value: c.priority },
    ];
    const area = mostCommon(conv, 'System.AreaPath');
    if (area) fields.push({ name: 'System.AreaPath', value: area }); else omit('System.AreaPath', 'no area path observed on existing cases (project default applies)');
    const iteration = mostCommon(conv, 'System.IterationPath');
    if (iteration) fields.push({ name: 'System.IterationPath', value: iteration }); else omit('System.IterationPath', 'no iteration observed (project default applies)');
    const product = run.dossier.items.find((i) => i.id === run.storyId)?.product ?? c.product;
    // Milestone R.4: the project's field names (SM1: Custom.Product, Custom.FunctionalArea, Custom.TestCaseCategory).
    const f = this.d.config.project.fields;
    const productValue = product ? observedSpelling(conv, f.product, product) : null;
    if (productValue) fields.push({ name: f.product, value: productValue }); else omit(f.product, `"${product ?? ''}" was not observed on existing cases`);
    const fa = c.functionalArea ? observedSpelling(conv, f.functionalArea, c.functionalArea) : null;
    if (fa) fields.push({ name: f.functionalArea, value: fa }); else omit(f.functionalArea, `"${c.functionalArea ?? ''}" was not observed on existing cases`);
    const category = observedSpelling(conv, f.testCaseCategory, c.category);
    if (category) fields.push({ name: f.testCaseCategory, value: category }); else omit(f.testCaseCategory, `category "${c.category}" was not observed as a value`);
    const automation = observedSpelling(conv, 'Microsoft.VSTS.TCM.AutomationStatus', 'Not Automated');
    if (automation) fields.push({ name: 'Microsoft.VSTS.TCM.AutomationStatus', value: automation });
    fields.push({ name: 'System.Tags', value: marker });
    return fields;
  }

  /**
   * Records a human approval bound to the exact plan file (SHA-256), with separate approvals for
   * modifying existing cases (Extend), linking existing cases and creating a suite.
   */
  approve(input: { storyId: number; publicationId: string; planSha256: string; actor: string; extendIds?: number[]; reuseLinkIds?: number[]; suiteCreation?: boolean; note?: string }): PublicationApproval {
    this.d.workspaces.authorize(input.actor, 'approve publications', { strict: true });
    const { plan, sha256: actual } = this.readPlan(input.storyId, input.publicationId);
    if (actual !== input.planSha256) throw new PublicationError('stale', `The plan hash does not match (expected ${input.planSha256.slice(0, 12)}, plan is ${actual.slice(0, 12)}). Review the current plan before approving.`);
    if (plan.blockers.length) throw new PublicationError('blocked', `The plan has ${plan.blockers.length} blocker(s) and cannot be approved: ${plan.blockers.map((b) => b.message).join(' | ')}`);
    const pending = pendingDecisions(plan);
    if (pending.length) throw new PublicationError('blocked', `The plan needs a decision before it can be approved: ${pending.join(' ')}`, { code: 'decision-required', decisions: pending });
    if (plan.policy === 'simplified' && plan.cases.length === 0) throw new PublicationError('blocked', NOTHING_TO_PUBLISH, { code: 'nothing-to-publish' });
    const extendTargets = plan.cases.filter((c) => c.action === 'extend').map((c) => c.extend!.adoTestCaseId);
    const linkTargets = plan.cases.filter((c) => c.relationship.status === 'needs-approval').flatMap((c) => c.relationship.targets);
    for (const id of input.extendIds ?? []) if (!extendTargets.includes(id)) throw new PublicationError('invalid', `ADO ${id} is not an extension target in this plan.`);
    for (const id of input.reuseLinkIds ?? []) if (!linkTargets.includes(id)) throw new PublicationError('invalid', `ADO ${id} is not a link target that needs approval in this plan.`);
    if (plan.writes.suiteCreation && !input.suiteCreation) throw new PublicationError('invalid', `The plan creates suite "${plan.destination.proposedSuite?.name}"; approve it explicitly (--approve-suite-creation) or choose an existing suite.`);
    const approval: PublicationApproval = {
      publicationId: plan.publicationId, planSha256: actual, approvedBy: input.actor, approvedAt: this.now().toISOString(),
      approvedExtendIds: [...new Set(input.extendIds ?? [])], approvedReuseLinkIds: [...new Set(input.reuseLinkIds ?? [])],
      approvedSuiteCreation: Boolean(input.suiteCreation), note: input.note?.trim() || null,
    };
    try {
      writeJsonExclusive(within(this.dir(input.storyId, input.publicationId), 'publication-approval.json'), approval);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new PublicationError('invalid', `Publication ${input.publicationId} is already approved; create a new preview to change the approval.`);
      throw error;
    }
    return approval;
  }
}

export function assertWorkspaceMatchesPlan(ws: Workspace, plan: PublicationPlan): string[] {
  const problems: string[] = [];
  for (const pc of plan.cases) {
    const c = ws.cases.find((x) => x.localCaseId === pc.localCaseId);
    if (!c) { problems.push(`${pc.localCaseId} no longer exists in the workspace.`); continue; }
    if (c.contentHash !== pc.contentHash || c.revision !== pc.caseRevision) problems.push(`${pc.localCaseId} changed after the plan was approved (revision ${pc.caseRevision} -> ${c.revision}).`);
    else if (!['Approved', 'Published', 'PublicationFailed'].includes(c.state)) problems.push(`${pc.localCaseId} is ${c.state}, no longer approved.`);
    else if (c.state !== 'Published' && (!c.approval || c.approval.contentHash !== pc.contentHash)) problems.push(`${pc.localCaseId} approval no longer matches the planned content.`);
  }
  return problems;
}

export { WorkspaceError };
