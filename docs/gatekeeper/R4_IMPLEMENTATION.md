# Milestone R.4: project profile architecture and SM1 extraction

**Date:** 2026-12-09. **Status:** implemented and validated locally. R.5 has not started.

Earlier records: [PRODUCTIZATION_AUDIT.md](PRODUCTIZATION_AUDIT.md) (R.0), [R1_IMPLEMENTATION.md](R1_IMPLEMENTATION.md), [R2_IMPLEMENTATION.md](R2_IMPLEMENTATION.md), [R3_IMPLEMENTATION.md](R3_IMPLEMENTATION.md). They are unchanged.

## 1. Executive summary

Before R.4, SM1's applications, environments, hosts, identity providers, synthetic-data declaration, ADO field names, knowledge and browser rules were all hard-coded into the framework. R.4 moves them into two parts:
- a **descriptive project profile** (`projects/<id>/project.json`) that holds what a project is;
- a **trusted project policy** (reviewed TypeScript in `src/projects/`) that holds what a project may do.

The framework code now reads both through one immutable, validated `ProjectContext`.

SM1 remains the default and the only registered project. Its behaviour, stored artifacts, approvals, publication identities, browser profiles, messages and fingerprinted policy values are unchanged. The inspector counts, the artifact snapshot and the policy fingerprints in sections 21 to 23 show this.

A synthetic second project, `sandbox`, exists only as a test fixture. It proves that the generic code works for a project that differs from SM1 in every dimension, and that the projects stay isolated. It is never registered outside the tests.

The owner's decisions were applied as given:
- SM1 is the default and the only real project.
- The second project is a test fixture only.
- Historical artifacts, legacy configuration names, npm commands, Edge profiles and SM1 ADO publication identities are preserved.
- Publication 4c4fbd is untouched.
- Guard-log hash-chaining and reviewer-policy snapshots are deferred.
- The Playwright MCP environment builder was consolidated without weakening it.
- No new QA lifecycle feature was added.
- There was no Git operation, backup, live ADO access, live Claude reasoning session, browser launch or live execution. `.env` and `.env_old` were not read or modified.

Arbitrary project registration is **not** implemented. A project is registered only in reviewed code (section 5).

## 2. Project profile architecture

| Layer | Location | Trust | Holds |
|---|---|---|---|
| Profile | `projects/<id>/project.json` and `projects/<id>/knowledge/*.md` | Descriptive, schema-checked | Names, applications, environments, ADO field names, knowledge files, automation roots, capabilities |
| Trusted policy | `src/projects/<id>/policy.ts`, registered in `src/projects/policies.ts` | Reviewed code, the authorization ceiling | Exact hosts and routes, identity providers, the synthetic-data declaration, browser channels, namespaces, publication identity |
| Registry | `src/gatekeeper/projects/registry.ts` | Reviewed code | The explicit list of registrations (ID, profile folder, default) |
| Context | `src/gatekeeper/projects/context.ts` | Derived, deep-frozen | The validated merge that framework code consumes |

The rule is that a profile can **select from and restrict below** its policy, never widen it. For example:
- A profile may list fewer environments than the policy, never more.
- A profile may narrow the browser channel to one the policy permits.
- A profile names the setting that holds an application URL. The URL itself is still validated against the policy's exact host and route.

## 3. Profile schema

Defined in [src/gatekeeper/projects/schema.ts](../../src/gatekeeper/projects/schema.ts), schema version `1.0`, strict Zod (unknown keys are refused at every level).

| Field | Rule |
|---|---|
| `schemaVersion` | literal `"1.0"` |
| `id` | `^[a-z][a-z0-9-]{1,30}[a-z0-9]$` |
| `displayName`, `description` | text, 60 and 400 characters |
| `policy` | ID of the trusted policy; it must govern this project |
| `applications[]` | 1 to 20 items: `id`, `displayName`, `productAliases`, `urlSettings` (environment → setting name), `landingPath`, `knowledge` (`patientLevelContentOnLanding`, `sensitiveViews`, `unsafeControls`, `observations`) |
| `environments[]` | 1 to 20 items: `id`, `displayName` |
| `browserCheckEnvironments` | environments the browser capability check may use |
| `browserChannel` | optional; must be permitted by the policy |
| `workItems` | `provider: "azure-devops"`, `fields.product`, `fields.functionalArea` |
| `testManagement` | `provider`, `fields.testCaseCategory`, `suiteConvention: "product-suite-under-root"` (the only implemented one), `defaultLinkType` (`related`, `parent`, `tests`, `none`) |
| `publication.namespace`, `artifacts.namespace` | project-ID format; unique across the registry |
| `knowledge.analysis[]`, `knowledge.execution[]` | `knowledge/<name>.md` paths inside the profile folder |
| `automation.pageObjectRoots[]`, `stepDefinitionRoots[]` | repository-relative folders |
| `capabilities[]` | subset of `analyze`, `generate`, `review`, `publish`, `execution-plan`, `execute`, `browser-check` |

A profile cannot express any of these: hosts, identity providers, the synthetic-data declaration, guard or approval switches, write enablement, tool permissions, or code references.

`loadProjectContext` adds cross-field checks. It refuses:
- a policy that does not govern the project;
- an application or environment the policy does not authorize;
- a landing path outside the policy's route prefix;
- duplicate or overlapping product aliases;
- URL setting names that look like credentials or reserved settings, and a setting used more than once;
- a browser channel the policy does not permit;
- namespaces other than `sm1` for the historical SM1 project, namespaces that differ from the project ID for any other project, and the ID `sm1` for anything but the historical project;
- knowledge paths that escape the profile folder, through `..`, absolute paths or symbolic links, oversized knowledge files, and knowledge that looks like it contains a credential. Knowledge files are hashed when they are loaded;
- automation roots outside the repository or that are links.

## 4. Trusted policy architecture

[src/projects/types.ts](../../src/projects/types.ts) defines `TrustedProjectPolicy`:
- `id`, `version`, `governs`;
- `applications`, `environments` (`PolicyEnvironment`: exact `appHosts`, `appPrefixes`, `identityProviderHosts`, `liveValidated`);
- `unsupportedEnvironments` and their message, and `environmentChoices` (the Execute tab list);
- `dataPolicy`: `version`, `confirmation`, `syntheticEnvironments`, the frozen `record`, `sensitiveContext`, `ticketValuesSetting`, and two plan-reason notes;
- `browser`: `channels`, `channelRequirement`, `sharedSignInRequired`;
- `publicationIdentity`: `sm1-legacy` or `namespaced-v1`;
- `legacy` (SM1 only): untagged records, the `artifacts/sm1` root and its override, and the `sm1-aification` profile root and its override.

[src/projects/sm1/policy.ts](../../src/projects/sm1/policy.ts) builds `SM1_POLICY` from the existing frozen values without copying them:
- `SYNTHETIC_ENVIRONMENTS` and `DATA_POLICY` (still exported from `src/sm1/browser/environments.ts`);
- the Edge channel;
- the Execute tab environment list, moved verbatim from `service.ts`.

[src/projects/policies.ts](../../src/projects/policies.ts) has `createPolicyRegistry` with `checkPolicy`. It requires:
- hosts and prefixes for every application in every environment;
- synthetic environments that exist in the policy;
- unsupported names that do not collide with environments;
- selectable environment choices that match policy environments exactly;
- a `legacy` block only on the policy governing `sm1`.

`TRUSTED_POLICIES` contains `SM1_POLICY` only.

## 5. Project registry

[src/gatekeeper/projects/registry.ts](../../src/gatekeeper/projects/registry.ts):
- `REAL_PROJECT_REGISTRATIONS` is a frozen, code-reviewed list containing only `sm1` (the default).
- Profile folders are never discovered by scanning. A requested project ID is only a lookup key, never a path.
- `ProjectRegistry` refuses an empty registry, anything other than exactly one default, duplicate IDs and namespaces shared between projects.
- `resolve(requested)` is case-insensitive. An unknown or malformed ID is an error with no fallback to the default.
- `realProjectRegistry()` loads once per process. `defaultProjectContext()` serves the legacy entry points that have no `--project` option.

CLI behaviour:
- `--project sm1` and `--project SM1` are accepted, and omitting the option is the same. Any other value exits with 64.
- `project add` and `project use` remain planned and exit with 64. Their messages say that registration happens only in reviewed code, and that there is no active-project state to switch.

**Future onboarding (concept only, not implemented).** Onboarding another project would mean:
1. Write a trusted policy in `src/projects/<id>/policy.ts`, reviewed like any security change.
2. Add a profile and its knowledge under `projects/<id>/`.
3. Add one registration line.
4. Run the tests and `gatekeeper doctor`.

No command, UI or configuration can do this at runtime.

## 6. Validated project context

`ProjectContext` ([context.ts](../../src/gatekeeper/projects/context.ts)) is deep-frozen and contains:
- `id`, `displayName`, `profile`, `policy`, `profileSha256`;
- `applications`: ID, name, aliases, URL settings, landing path, knowledge, and policy hosts and prefixes;
- `environments`: ID, name, `synthetic`, `liveValidated`;
- `environmentPolicy`, a view of the policy environments the profile selects;
- `browserChannel`;
- `artifactRoot`, `profileRoot`, `knowledge` (path and SHA-256 per file), `automation` and `capabilities`.

Helpers:
- `applicationOf`, `applicationById`, `environmentById`;
- `projectEnvironment` (environment parsing with the SM1 message unchanged), `environmentChoices`;
- `browserLabel`, `browserName`;
- `checkRecordProject` (record binding, section 12);
- `readKnowledge` (re-checks the hash);
- `promptProjectContext`, `applicationKnowledge`.

The context is threaded through these entry points as an optional dependency that defaults to SM1:
- the CLI handlers (`CommandContext.projectContext`);
- `Sm1CliDeps`, publish `CliDeps`, execution and browser CLI deps;
- the server `ServerDeps.project` and `WorkspaceOptions.project`;
- `loadConfig`, the plan, publication, workspace and registry services;
- the engine;
- doctor and the inspector.

## 7. Extracted SM1-specific components

| Previously hard-coded | Now |
|---|---|
| Orion and Compass application enum and product matching (`/orion/i`, `/compass/i`) | Profile `applications[].productAliases`, `applicationOf` |
| Devtest and QAstage enum, parsing and the production refusal | Policy environments and `unsupportedEnvironments`, `projectEnvironment` |
| Execute tab environment list (`ENVIRONMENTS` literal) | `SM1_POLICY.environmentChoices` (moved verbatim; `service.ts` re-exports it) |
| Synthetic-data checks and plan reason texts | `policy.dataPolicy` (`syntheticEnvironments`, `syntheticRecordsNote`, `inspectionNote`, `sensitiveContext`) |
| Edge-only channel and its error text | `policy.browser`, project browser channel |
| URL setting names `DEVTEST_ORION` and the others | Profile `urlSettings`, read by `browserEnvSources(repoRoot, env, project)` |
| Application knowledge (`APPLICATIONS`) for planning and execution | Profile `applications[].knowledge`, `applicationKnowledge(project)` (identical output for SM1) |
| `docs/playwright.md` as planner knowledge | `projects/sm1/knowledge/playwright.md` (byte-identical, hash-checked on load); `docs/playwright.md` is a pointer |
| Analysis guidance in the skills | `projects/sm1/knowledge/analysis.md` |
| ADO `Custom.Product`, `Custom.FunctionalArea`, `Custom.TestCaseCategory` | Profile `workItems.fields` and `testManagement.fields` |
| Page Object and step inventory roots | Profile `automation` |
| Artifact root and profile root | Policy `legacy` (SM1) or project namespace (others) |
| Publication key, marker and provenance | `src/sm1/publish/identity.ts` with the strategy from the policy |
| Prompts naming "SM1" as the assistant | Generic skills with a `PROJECT_CONTEXT` block (section 15) |

## 8. Remaining intentional SM1 dependencies

| Location | Reason |
|---|---|
| `src/sm1/` folder and `sm1:*` scripts | Frozen repository layout (relocation is R.5) |
| `src/sm1/browser/check.ts` (the Milestone 4A Orion and Compass discovery sequence) | The browser capability check is an SM1 capability. It requires the `browser-check` capability and the Orion and Compass applications. The sandbox does not declare it. |
| `config.ts` `orion` and `compass` fields of the browser-check configuration | Historical shape consumed by `check.ts` (`Sm1BrowserCheckConfig`) |
| `knowledge.ts` `APPLICATIONS` and `PATIENT_CONTEXT` | Kept as the source that the SM1 profile knowledge is checked against (the fingerprints match) |
| `server/app.ts` `orionHost` and `compassHost` | Existing display fields. The additive `applications` array is generic. |
| `publish/destination.ts` message naming `Custom.Product` | Historical text. For other projects it names the wrong field (section 24). |
| `execution/schema.ts` `locatorStrategy` description, and the service manifest context mentioning `docs/playwright.md` | Kept so SM1 planner inputs and manifests stay identical |
| `src/pages`, `src/steps`, `src/utils/ado/importTestCases.ts` and the Cucumber features | The existing automation framework, unchanged by instruction |
| Frozen identifiers (R.1 list) | Stored contracts |
| Comments | Historical context only |

## 9. Generic application and environment handling

- **Schemas.** `Application` and `Environment` in the execution schema are now ID-format strings instead of SM1 enums. The schema checks shape only. The service and the engine accept a value only if the selected project's policy contains it. Historical SM1 values (`orion`, `compass`, `devtest`, `qastage`) still parse.
- **Browser channels.** `BrowserChannel` and the results `attempt.browser.channel` widened from `'msedge'` to an enum of five channels. The policy still decides what is permitted: SM1 permits `msedge` only.
- **Environment parsing.** SM1's message is byte-identical. Other projects get a message that names the project's environments and its unsupported-environment text.
- **Data protection.** `assessDataProtection` blocks any environment that the project's policy does not declare synthetic. In the sandbox, `preview` is Blocked and `integration` is allowed.
- **Engine readiness.** Readiness adds a blocker for a plan of another project, and a project-aware browser blocker. The channel comes from the plan. The Edge presence check runs only for `msedge`. For non-legacy projects, the MCP server receives `permittedChannels`. Each execution CONTEXT now carries `project` and `syntheticData`, the policy's declaration for the plan's environment.
- **Browser configuration.** `loadEnvironmentBrowserConfig` builds `apps` from the project. Every configured URL must still be https and match the policy's exact host and route.

## 10. ADO convention extraction

- **Field names.** Product, functional area and test case category come from the profile. `conventionFields()` maps the historical SM1 `Custom.*` keys to the project's fields, so the convention learner and the create-field builder use them. For SM1 the field names and the resulting fields are unchanged.
- **Default link type.** The profile's `defaultLinkType` (SM1 `related`) is the default when no convention is observed. `GATEKEEPER_DEFAULT_LINK_TYPE` / `SM1_DEFAULT_LINK_TYPE` still override it, and clear live evidence still wins.
- **Suite convention.** `product-suite-under-root` is the only one implemented and the only one the schema accepts.
- **Organization, project and plan.** These still come only from `ADO_ORG`, `ADO_PROJECT`, `ADO_PLAN_ID` and `ADO_PLAN_NAME`. The project profile does not hold them.

## 11. Publication identity compatibility

[src/sm1/publish/identity.ts](../../src/sm1/publish/identity.ts) is pure and offers two strategies:

| Strategy | Key | Marker | Provenance author |
|---|---|---|---|
| `sm1-legacy` (SM1) | `sha256("<story>:<run>:<case>")` (unchanged) | `sm1-<story>-<12 hex>` (unchanged) | `SM1`: the text "Created by SM1" is unchanged |
| `namespaced-v1` (others) | `sha256("gatekeeper-publication-v1\|<project>\|<org lower>\|<adoProject lower>\|<planId>\|<story>\|<run>\|<case>")`; inputs containing `\|` are refused | `gk-<project>-<story>-<12 hex>` | `Gatekeeper (project <name>)`, HTML-escaped |

SM1 uses `sm1-legacy`, so every existing key, marker, registry entry and resume path is unchanged. `publicationMarker` in `adoFormat.ts` delegates to `legacyPublicationMarker`. The R.3 golden key and marker tests still pass. The namespaced form binds the organization, ADO project and plan, so the same story, run and case in two projects or two plans cannot collide. The sandbox publication test shows a `gk-sandbox-` marker and the sandbox author.

## 12. Historical schema compatibility

All additions are optional or additive. No stored file was rewritten, re-hashed or re-tagged.
- **Optional project fields.** `ExecutionPlan.project`, `ApprovalBinding.project`, `PublicationPlan.project`, `Registry.project` and `Workspace.project` are optional. New records are tagged with their project. Existing records keep their absence.
- **Manifests.** `gatekeeperProject` was added to new run manifests. `loadRun` checks it when it is present.
- **`checkRecordProject`.**
  - A tagged record must match the selected project.
  - An untagged record is accepted only for a project whose policy has `legacy.untaggedRecords`, which is SM1 and its `artifacts/sm1` namespace.
  - Any mismatch is a `ProjectBindingError`, mapped to each service's own error type: ExecutionError `invalid-state`, PublicationError `invalid`, WorkspaceError `invalid-state`, StoreError.
- **Inspector.** The inspector report version is `1.1`. It adds `project` (id, policy ID and version, data policy version, publication identity, historical namespace), `findingsEmitted` and `findingsByStatus`. It also adds `projectTag` checks for run manifests, workspaces, registries, publication plans and execution plans. Existing report fields are unchanged.

## 13. Approval compatibility

- **Execution approvals.**
  - The binding includes `project` only when the plan has one, so historical SM1 bindings and their hashes are unchanged.
  - A comparison treats "absent" as "historical SM1". A change between them is an invalidation reason: `project changed (...)`.
  - `policyCurrent(plan, policy)` and `evaluatePlan(..., policy)` use the project's data policy. For SM1 that is the same version-2 policy, so no SM1 approval became stale.
- **Publication and case approvals.** Their hashes are unchanged. They bind the same content, and the plan digest covers `project` only when it is present.
- **No approvals were granted, revoked, recomputed or reassessed in this milestone.**

## 14. Browser profile compatibility

| Project | Default profile | Override (`GATEKEEPER_BROWSER_PROFILE_DIR` / `SM1_BROWSER_PROFILE_DIR`) |
|---|---|---|
| SM1 | `%LOCALAPPDATA%\sm1-aification\playwright-profiles\<env>-msedge` (unchanged) | Allowed as before, but refused if it points into `%LOCALAPPDATA%\gatekeeper\projects` |
| Others | `%LOCALAPPDATA%\gatekeeper\projects\<id>\playwright-profiles\<env>-<channel>` | Refused |

Locks stay per profile folder. No profile was moved, opened, inspected or cleared. The R.3 baseline profile assertions pass unchanged.

## 15. Generic skills

New runtime skills read the project from a `PROJECT_CONTEXT` data block. The backend builds that block with `promptProjectContext`, and it is not trusted for authorization:
- `.claude/skills/gatekeeper-analyze/SKILL.md`
- `.claude/skills/gatekeeper-generate/SKILL.md`
- `.claude/skills/gatekeeper-review/SKILL.md`
- `.claude/skills/gatekeeper-execution-plan/SKILL.md`
- `.claude/skills/gatekeeper-execute/SKILL.md`, which reads the project and `syntheticData` from `CONTEXT`

`src/sm1/config.ts` points the runtime at these skills. Their system prompts name the project (for example "Gatekeeper execution planner for project SM1"), so SM1 knowledge arrives as project context and is no longer built into the instructions. This is a deliberate prompt change. `compat.test.ts` pins the new form and the absence of "You are the SM1".

Tool profiles, allowlists, guard policies, budgets and output schemas are unchanged. A test asserts that each generic skill declares exactly the same `allowed-tools` and `disable-model-invocation` lines as its legacy `sm1-*` counterpart, and carries no SM1 business text.

## 16. Legacy skill compatibility

The `sm1-analyze`, `sm1-generate`, `sm1-review`, `sm1-publish`, `sm1-execution-plan` and `sm1-execute` skills are unchanged. They remain usable as interactive `/sm1-*` commands, and `compat.test.ts` checks that each one exists. `sm1-publish` and `ado-test-management` have no generic counterpart, because publication and test management did not change in R.4. All `npm run sm1:*` and `ado:*` scripts are unchanged.

## 17. Project knowledge organization

```
projects/sm1/
  project.json             profile (sha256 prefix bd2b75b92b6b, shown by doctor)
  knowledge/README.md      what this folder is; knowledge is context, never authorization
  knowledge/analysis.md    requirement analysis guidance for SM1
  knowledge/playwright.md  the Milestone 4A report, byte-identical to the old docs/playwright.md (381241062928ed83a856...)
```

Knowledge files are listed in the profile, contained in the profile folder, hashed on load and re-checked on read. They are prompt context only. Hosts, routes, identity providers, the channel and the synthetic declaration never come from knowledge.

## 18. Subprocess environment handling

- **`playwright-mcp` profile.** `src/sm1/runtime/childEnv.ts` has a new `playwright-mcp` profile with `PLAYWRIGHT_MCP_VARIABLES`: the same 29 names as the old `INHERITED_ENV` list in `mcpServer.ts`. Like the old list, it has no proxy variables.
- **No handoff.** Its handoff list is empty, and setting variables is refused for it.
- **`browserServerEnv`.** It is now `buildChildEnv('playwright-mcp', source)`, so the forbidden-name checks and case-insensitive matching apply to it too. The result for a given environment is the same set of names as before.
- **Removed caller.** `browserClaudeBaseEnv` in `agent.ts` is no longer used by the agent. It is kept, marked deprecated, because `env.test.ts` imports it.
- **Unchanged allowlists.** No allowlist was widened. Project settings (URLs, fields) reach sessions only through backend-built prompt context, never through the environment.

## 19. Second-project fixture

The fixture is in `src/gatekeeper/__tests__/fixtures/sandbox/`:
- `project.json`:
  - applications `catalog` and `orders`, environments `integration` and `preview`;
  - channel `chromium`;
  - fields `Custom.Application`, `Custom.Module` and `Custom.Category`;
  - link type `tests`;
  - no `browser-check` capability.
- `knowledge/analysis.md` and `knowledge/browser.md`.
- `policy.ts`:
  - `SANDBOX_POLICY` on `.test` hosts, where only `integration` is synthetic, with `namespaced-v1` and a required shared sign-in;
  - `TEST_POLICIES`, `sandboxRegistry()` and `sandboxContext()`.

The fixture is never added to `TRUSTED_POLICIES` or `REAL_PROJECT_REGISTRATIONS`. `gatekeeper project list` shows only `sm1`, and `--project sandbox` exits with 64.

## 20. Cross-project isolation tests

`src/gatekeeper/__tests__/projects.test.ts` has 32 tests, all with synthetic data and fakes:
- **SM1 equivalence.** Applications, environments, policy values, knowledge output, field names and the browser configuration match the previous constants.
- **Registry.** Default resolution, case-insensitive IDs, unknown and malformed IDs, duplicate IDs, duplicate defaults and shared namespaces.
- **Sandbox loading.** The sandbox loads and its context is immutable.
- **Profile rejections.**
  - unknown keys, a foreign policy, an application or environment outside the policy;
  - a landing path outside the prefix, overlapping aliases, credential-like setting names;
  - attempts to add hosts, synthetic declarations or permissions.
- **Knowledge containment.** Traversal, absolute paths, symbolic-link escapes and credential-like knowledge are refused. Where Windows does not allow creating a symbolic link, the test writes a regular file with credential-like content instead, so the escape case itself is then not exercised.
- **Policy registry.** Validation rules and the `legacy` restriction.
- **Artifact roots, configuration and browser profiles.** Defaults, refused overrides, and SM1 overrides kept out of the other namespace.
- **Browser configuration.** Project URL keys, host and route validation, channel rules, MCP arguments and the MCP environment.
- **Identity.** Legacy and namespaced keys and markers, and the separator refusal.
- **Record binding and environments.** Record binding (tagged, untagged, foreign) and environment parsing messages.
- **Sandbox services.**
  - Planning tags the plan.
  - A `preview` plan is Blocked by data protection. A planner that names another project's application gets an error entry that can never execute.
  - Engine readiness accepts the sandbox's own browser and refuses a plan of another project.
  - SM1 services refuse sandbox records and the reverse.
  - Publication with `PublishFake` produces the namespaced marker, the namespaced author and the sandbox field names.
  - The inspector passes the sandbox tree when inspecting as sandbox, and fails it when inspecting as SM1.
- **Prompts and skills.** SM1 knowledge reaches SM1 prompts only, and projections carry no hosts, URLs or paths. Sandbox system prompts carry no SM1 assumptions. Generic skills keep the legacy tool lists. Project context in a prompt cannot grant tools or change a session environment.
- **CLI.** `--project` handling, `project add` and `project use`.

`doctor.test.ts` adds a test for the project section. It checks that a proxy value and the landing path `/orion/queue` are never printed. `engine.test.ts` now also checks that each execution CONTEXT carries `"project": "SM1"` and `"syntheticData": true`.

## 21. Actual regression results

Commands: `npm run typecheck`, `npm run sm1:test`, `npm run gatekeeper:test` and `npm run ado:test`.

| Suite | After R.3 (recorded in R3_IMPLEMENTATION.md) | After R.4 (run on 2026-12-09) |
|---|---|---|
| typecheck (backend and UI) | clean | **clean (exit 0)** |
| sm1:test | 216 | **216 pass, 0 fail** |
| gatekeeper:test | 195 | **228 pass, 0 fail** (+32 `projects.test.ts`, +1 doctor) |
| ado:test | 35 | **35 pass, 0 fail** |
| Total (Node suites) | 446 | **479** |
| sm1:ui:test (Playwright UI) | 12 | **not run in R.4**: it launches a browser, which this milestone excluded |

Some existing tests were updated deliberately. None was weakened:
- `compat.test.ts`:
  - parse loops for the widened Application and Environment types;
  - skill paths now `gatekeeper-*`, with every `sm1-*` skill still required to exist;
  - prompt pins for the generic form;
  - the provenance pin is now behavioural, through `buildDescriptionHtml` and `provenanceAuthor`.
- `execution.test.ts`: the planner prompt pin and the `PROJECT_CONTEXT` block.
- `generate.test.ts`: the SM1 design projection.
- `harvest-validate.test.ts` and `storyEnv.test.ts`: the project display name.
- `browser.test.ts`: `Sm1BrowserCheckConfig`.
- `cli.test.ts`: `projectContext` in the command context.

`baseline.test.ts` is unchanged and passes.

Launcher checks were run through the full path to `gatekeeper.cmd`, from the system temporary folder:

| Command | Exit | Note |
|---|---|---|
| `--version` | 0 | `Gatekeeper 0.1.0` |
| `project list`, `project list --json` | 0 | `sm1` only |
| `doctor`, `doctor --json` | 0 | 0 errors, 0 warnings, 1 not checked; Project section shown |
| `doctor --project sm1` | 0 | Identical to `doctor` |
| `doctor --artifacts` | 0 | Section 22 |
| `results --story 189489`, with `--project sm1` and with `--project SM1` | 0 | Identical output |
| `--project sandbox`, `--project nope` | 64 | Unknown project, no fallback |
| `project add`, `project use` | 64 | Planned, nothing changed |

## 22. Actual historical inspection results

The real `artifacts/sm1` tree was inspected read-only before and after the R.4 changes:

| Scope | Findings (before = after) | Checks before (report 1.0) | Checks after (report 1.1) | Overall |
|---|---|---|---|---|
| All stories | 131 | 1614 | 1655 | PASS, exit 0 |
| Story 189489 | 17 | 204 | 212 | PASS, exit 0 |
| Story 203219 | 92 | 1059 | 1085 | PASS, exit 0 |
| Story 203334 | 21 | 351 | 358 | PASS, exit 0 |

- **Unchanged findings.** The findings are identical in count and status. The additional checks are the new `projectTag` checks, which pass on the untagged historical SM1 records.
- **Publication 4c4fbd.** Still "approved, not applied". It is part of the identical findings and was not touched.
- **Artifact snapshot.** Path, kind, size, mtime and SHA-256 per entry. Before: 316 entries (234 files, 82 folders), digest `bdd736438fabbcdf`. After: identical, 0 differences. This also matches the R.3 snapshot.
- **What was printed.** Only names, identifiers, statuses and counts.

## 23. Actual policy fingerprint comparison

SHA-256 of `JSON.stringify` of each value, recomputed on 2026-12-09:

| Value | Fingerprint | Comparison |
|---|---|---|
| `SYNTHETIC_ENVIRONMENTS` | `5b29a76b1941f30f0ef61c6ca2fffbd31c8a8cfdda03a185a99377220162d593` | Equals the R.3 baseline pin; equals `context.environmentPolicy` for SM1 |
| `DATA_POLICY` | `a239b27f0f3a9e13e256a9d2d65a322174e9c0bd3ccac8f6202d03e9278df285` | Equals the R.3 baseline pin; equals `SM1_POLICY.dataPolicy.record` |
| `APPLICATIONS` (planning and execution knowledge) | `17deb03f402fd63be634d6dc2959d9a19bf9401b2de9a593e7f53417966c76b3` | Equals `applicationKnowledge(sm1)` built from the profile |
| Execute tab `ENVIRONMENTS` | `39284f138403e7c7acac8ae81d3f952fb21c2afa18f4d3a1636bce11cd2e6cdb` | The literal moved verbatim into `SM1_POLICY.environmentChoices` |

Also unchanged and pinned by `baseline.test.ts`:
- the Edge-only channel;
- Playwright MCP `0.0.86`;
- tool sets, snapshot depth and guard decisions;
- risk floors and the profile root.

No policy version changed (SM1 policy `1`, data policy `2`).

## 24. Remaining limitations

- **ADO field message.** The `destination.ts` blocker message names `Custom.Product` even for a project with another product field. The behaviour is correct; the text is not.
- **Doctor URL message.** The doctor URL validation message includes the configured host (`got <host>`). This predates R.4. It is not a secret, but it is a configured value.
- **Namespaced keys and the inspector.** The inspector checks only the format of a `namespaced-v1` key. It cannot recompute the key, because the organization, ADO project and plan are not stored with every record.
- **Browser check.** The browser capability check is still SM1-only. No generic browser discovery exists.
- **Live verification.** No live verification of any kind was done:
  - the UI e2e suite was not run;
  - no browser was launched;
  - no Claude reasoning session was started;
  - no ADO call was made.
- **Symlink test.** Where Windows refuses to create a symbolic link, the knowledge escape case is not exercised (section 20).
- **Display fields.** `orionHost` and `compassHost` remain in the Workspace environment response next to the generic `applications` array.
- **Deferred owner decisions.** Guard-log hash-chaining and reviewer-policy snapshots were deferred as decided. Reviewer standing is still evaluated against the current allowlist.
- **Read-only `git status`.** One read-only `git status` was run inadvertently during this milestone. It changed nothing, but it was outside the "no Git operations" instruction.

## 25. Recommendations for R.5

- **Directory restructuring.** Move generic code out of `src/sm1/` into `src/gatekeeper/` (for example `runtime/`, `execution/`, `publish/`, `browser/`, `server/`), leaving `src/sm1/` only for SM1-specific code (`browser/check.ts`, the Orion and Compass browser-check configuration, the historical constants). Keep re-export shims at the old paths so that legacy imports, scripts and tests keep working. Do not move `artifacts/sm1`, skills or profiles.
- **Order of moves.** Move the pure modules first (`identity.ts`, `childEnv.ts`, schemas). Then move the services, and the server last. Run `doctor --artifacts`, the snapshot and the fingerprints before and after each step.
- **Small fixes.** Generalize the `destination.ts` field message and drop the host from the doctor URL message. Both are small, user-visible text changes.
- **Workspace display.** Decide whether to replace `orionHost` and `compassHost` with the `applications` array in the UI, keeping the old fields until the UI no longer needs them.
- **Namespaced keys.** Record the organization, ADO project and plan with namespaced publications, so the inspector can recompute their keys.
- **Owner decisions still open.** Guard-log hash-chaining, reviewer-policy snapshots, and whether generic browser discovery is wanted.
