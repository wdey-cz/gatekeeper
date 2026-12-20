import { z } from 'zod';

/**
 * Milestone R.4: the descriptive project profile (projects/<id>/project.json). Strict: unknown keys are
 * refused, so a profile cannot carry hosts, identity providers, synthetic-data declarations, guard or
 * approval switches, write enablement, tool permissions or code references. Those exist only in the
 * trusted policy (src/projects/). Cross-field rules (policy agreement, aliases, paths) are in context.ts.
 */

export const PROJECT_PROFILE_SCHEMA_VERSION = '1.0';

/** Project, application and environment IDs: lower case, 3 to 32 characters, letters, digits and hyphens. */
export const PROJECT_ID = /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/;
export const LOCAL_ID = /^[a-z][a-z0-9-]{0,30}[a-z0-9]$/;
/** Names of the variables that hold application URLs (never credentials; checked again in context.ts). */
const SETTING_NAME = /^[A-Z][A-Z0-9_]{2,63}$/;
/** Azure DevOps field reference names, for example Custom.Product. */
const FIELD_REF = /^[A-Za-z][A-Za-z0-9]*(\.[A-Za-z][A-Za-z0-9]*)+$/;
/** Relative knowledge file paths inside the profile folder (checked for containment again on load). */
export const KNOWLEDGE_PATH = /^knowledge\/[a-z0-9][a-z0-9._-]{0,62}\.md$/;
/** Repository-relative source folders for the automation inventory. */
const REPO_DIR = /^[A-Za-z0-9_-]+(\/[A-Za-z0-9_-]+)*$/;

export const PROJECT_CAPABILITIES = ['analyze', 'generate', 'review', 'publish', 'execution-plan', 'execute', 'browser-check'] as const;
export const LINK_TYPES = ['related', 'parent', 'tests', 'none'] as const;

const Text = (max: number) => z.string().min(1).max(max);

export const ApplicationKnowledgeSpec = z.object({
  patientLevelContentOnLanding: z.boolean(),
  sensitiveViews: z.array(Text(120)).max(40),
  unsafeControls: z.array(Text(120)).max(40),
  observations: z.array(Text(600)).max(40),
}).strict();

export const ApplicationSpec = z.object({
  id: z.string().regex(LOCAL_ID),
  displayName: Text(60),
  /**
   * Case-insensitive substrings of the work item product field that identify this application. Empty while a product is being onboarded
   * (owner decision Q2): work items are then not matched to the application. Any alias that is given is validated as before.
   */
  productAliases: z.array(z.string().min(2).max(60).regex(/^[A-Za-z0-9 ._-]+$/)).max(10),
  /** Environment ID -> name of the setting that holds this application's URL there. */
  urlSettings: z.record(z.string().regex(LOCAL_ID), z.string().regex(SETTING_NAME)),
  /** Landing route; must lie inside the policy's route prefix for this application. */
  landingPath: z.string().regex(/^\/[A-Za-z0-9/_.-]{0,200}$/),
  knowledge: ApplicationKnowledgeSpec,
}).strict();

export const EnvironmentSpec = z.object({
  id: z.string().regex(LOCAL_ID),
  displayName: Text(60),
}).strict();

export const ProjectProfile = z.object({
  schemaVersion: z.literal(PROJECT_PROFILE_SCHEMA_VERSION),
  id: z.string().regex(PROJECT_ID),
  displayName: Text(60),
  description: Text(400),
  /** ID of the trusted policy that governs this project (it must name this project). */
  policy: z.string().regex(PROJECT_ID),
  applications: z.array(ApplicationSpec).min(1).max(20),
  /**
   * The execution environments. Empty while a product's execution is not onboarded yet (owner decision Q2): execution is then not set up
   * and refused by the existing readiness checks; analysis, generation, review and publication work as usual.
   */
  environments: z.array(EnvironmentSpec).max(20),
  /** Environments the standalone browser capability check may use (it still needs an explicit selection). */
  browserCheckEnvironments: z.array(z.string().regex(LOCAL_ID)).max(20),
  /** Optional restriction to one of the policy's browser channels. */
  browserChannel: z.string().regex(/^[a-z]+$/).optional(),
  workItems: z.object({
    provider: z.literal('azure-devops'),
    fields: z.object({ product: z.string().regex(FIELD_REF), functionalArea: z.string().regex(FIELD_REF) }).strict(),
    /**
     * Optional override: names (never values) of settings that hold this product's own Azure DevOps organization and enabled ADO project(s),
     * in the same forms as ADO_ORG with ADO_PROJECT (one project) or ADO_PROJECTS (a list). Without it a product uses the shared ADO_ORG /
     * ADO_PROJECTS on purpose (owner decision, P.3). The historical SM1 project declares none. A declared override that is not set makes the
     * product's ADO configuration missing; it never falls back to the shared settings.
     */
    settings: z.object({
      organization: z.string().regex(SETTING_NAME),
      project: z.string().regex(SETTING_NAME).optional(),
      projects: z.string().regex(SETTING_NAME).optional(),
    }).strict().refine((s) => (s.project === undefined) !== (s.projects === undefined), 'name exactly one of project (one ADO project) or projects (a list)').optional(),
  }).strict(),
  testManagement: z.object({
    provider: z.literal('azure-devops'),
    fields: z.object({ testCaseCategory: z.string().regex(FIELD_REF) }).strict(),
    /** The only implemented convention: the application suite is the static suite named after the product, directly under the root. */
    suiteConvention: z.literal('product-suite-under-root'),
    /** Default story link when no convention is observed (GATEKEEPER_DEFAULT_LINK_TYPE still overrides it). */
    defaultLinkType: z.enum(LINK_TYPES),
  }).strict(),
  publication: z.object({ namespace: z.string().regex(PROJECT_ID) }).strict(),
  artifacts: z.object({ namespace: z.string().regex(PROJECT_ID) }).strict(),
  knowledge: z.object({
    analysis: z.array(z.string().regex(KNOWLEDGE_PATH)).max(10),
    execution: z.array(z.string().regex(KNOWLEDGE_PATH)).max(10),
  }).strict(),
  automation: z.object({
    pageObjectRoots: z.array(z.string().regex(REPO_DIR)).max(10),
    stepDefinitionRoots: z.array(z.string().regex(REPO_DIR)).max(10),
  }).strict(),
  capabilities: z.array(z.enum(PROJECT_CAPABILITIES)).min(1),
}).strict();
export type ProjectProfile = z.infer<typeof ProjectProfile>;
