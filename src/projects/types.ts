/**
 * Milestone R.4: the shape of a trusted project policy. A policy is reviewed TypeScript, registered
 * explicitly in src/projects/policies.ts (or, for the synthetic test project, only by the tests). It is
 * the authorization ceiling for its project: exact hosts and routes, identity providers, the synthetic
 * data declaration, browser channels, profile and artifact namespaces and the publication identity.
 * A descriptive project profile (projects/<id>/project.json) can select from and restrict below this
 * ceiling, never widen it. Nothing here is loaded from configuration.
 */

/** One environment as the trusted policy records it (exact hosts, route prefixes, identity providers). */
export interface PolicyEnvironment {
  key: string;
  label: string;
  /** Exact application hosts (lower case). A host that merely contains the environment name is not trusted. */
  appHosts: Record<string, string>;
  /** First path segment of each application; navigation outside it is not an application route. */
  appPrefixes: Record<string, string>;
  /**
   * Identity providers allowed only for the sign-in flow. The agent never interacts with them: while the
   * browser is on one, page content is withheld and the trusted orchestrator runs the sign-in checkpoint.
   */
  identityProviderHosts: string[];
  /** Authentication and connectivity actually checked live. */
  liveValidated: boolean;
  liveValidationNote: string;
}

/** The data-handling policy of a project: which environments hold only synthetic application data. */
export interface PolicyDataPolicy {
  version: string;
  confirmation: string;
  /** Environments whose application records are declared synthetic by the project owner. Others are Blocked. */
  syntheticEnvironments: readonly string[];
  /**
   * Environments (a subset of `syntheticEnvironments`) where the project owner declared that ALL data supplied or proposed for testing is
   * synthetic, so no per-case or per-item confirmation is required. Absent or empty: every supplied or proposed item needs a person's
   * confirmation. Credentials, tokens and employee information are never covered by it.
   */
  suppliedDataSyntheticEnvironments?: readonly string[];
  /** The owner's statement and date for `suppliedDataSyntheticEnvironments`. */
  suppliedDataConfirmation?: string;
  /** Serialized form (for SM1, the frozen DATA_POLICY record, fingerprinted by the R.3 baseline). */
  record: Readonly<Record<string, unknown>>;
  /** Words that suggest (synthetic) person-level content in a planned area or action. */
  sensitiveContext: RegExp;
  /** The setting that allows ticket values as test data (documented name, display only). */
  ticketValuesSetting: string;
  /** Plan reason for a synthetic environment (after "<label> is an owner-confirmed synthetic-data environment (data policy <v>): "). */
  syntheticRecordsNote: string;
  /** Plan reason when a case touches person-level content in a synthetic environment. */
  inspectionNote: string;
}

/** Historical namespace rules, present only for SM1: untagged records, artifact root, profile root, identity. */
export interface LegacyNamespace {
  /** Records without a project field are this project's, when read from this namespace. */
  untaggedRecords: true;
  /** Default artifact root, relative to the repository (pipeline_artifacts/sm1 since the Stage A storage change; it held artifacts/sm1 before). */
  artifactRoot: string;
  /** GATEKEEPER_ARTIFACT_ROOT / SM1_ARTIFACT_ROOT may relocate it (R.2 semantics). */
  artifactRootOverride: true;
  /** Profile root under %LOCALAPPDATA% (frozen: sm1-aification/playwright-profiles). */
  profileRoot: readonly string[];
  /** GATEKEEPER_BROWSER_PROFILE_DIR / SM1_BROWSER_PROFILE_DIR may relocate the profile (R.2 semantics). */
  profileOverride: true;
}

export type PublicationIdentityStrategy = 'sm1-legacy' | 'namespaced-v1';

export interface TrustedProjectPolicy {
  /** Stable policy ID. */
  id: string;
  /** Policy version: changes only when authorization changes, never for a structural move. */
  version: string;
  /** The project IDs this policy may govern. Referencing it from another project is refused. */
  governs: readonly string[];
  /** Application IDs this policy authorizes (each needs a host and route in every environment). */
  applications: readonly string[];
  environments: Readonly<Record<string, PolicyEnvironment>>;
  /** Environment names that are never supported (for example production), refused with an explicit message. */
  unsupportedEnvironments: readonly string[];
  unsupportedEnvironmentMessage: string;
  /** The environment choices the Execute tab lists, in order (unsupported ones are listed with selectable false). */
  environmentChoices: ReadonlyArray<{ key: string; label: string; liveValidated: boolean; selectable: boolean; note: string }>;
  dataPolicy: PolicyDataPolicy;
  browser: {
    /** Permitted channels. The first is used; a setting may only name a permitted one. */
    channels: readonly string[];
    /** Text of the error when a setting names another channel. */
    channelRequirement: string;
    /** Whether one application's sign-in must be accepted by the others (SM1: no). */
    sharedSignInRequired: boolean;
  };
  publicationIdentity: PublicationIdentityStrategy;
  /** Historical SM1 namespace; absent for every other project. */
  legacy?: LegacyNamespace;
}
