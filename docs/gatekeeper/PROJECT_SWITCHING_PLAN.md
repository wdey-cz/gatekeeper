# Plan: multi-project Workspace and project switching

Status: **P.1 to P.6 complete** (multi-project infrastructure, the V2 product selector, the products Nova, Cozeva and UDP registered as
onboarding placeholders, launcher and configuration alignment, and the final local qualification; local and synthetic only). The real
registry holds SM1 (the default), Nova, Cozeva and UDP; the test fixture `sandbox` ("Test Product") is never registered outside the tests.
Section 12 describes the implemented behaviour; section 11 records the owner's answers, so they are not asked again.

**Terminology (owner clarification, P.3).** A Gatekeeper project in this plan is a company **product** (SM1, Nova, Cozeva, UDP). It decides
the product's knowledge, reference library, applications, URLs and environments, execution configuration, artifact namespace and local
story and run history. Products are **not** Azure DevOps projects: Portfolio and Sandbox are ADO projects that every product can read from
and publish to, chosen independently of the product. The UI says "Product" for the header selector and "ADO project" for the Generate and
Publish choices; internal names (`ProjectContext`, `x-gatekeeper-project`, `--project`) are unchanged.

The V2 header's fixed "SM1" label becomes a project selector. One Workspace serves the registered Gatekeeper projects **SM1, Nova,
Cozeva and UDP**; every operation stays bound to its own validated project context. This is an extension of Gatekeeper, not a redesign:
the pipelines, records, namespaces and SM1's configuration are unchanged.

## 1. Owner decisions (summary)

| # | Decision |
|---|---|
| D1 | Register `sm1`, `nova`, `cozeva`, `udp`. SM1 keeps everything. New projects: analysis, generation, review, publication now; functional execution enabled as a capability, configured later. No invented URLs or application knowledge. |
| D2 | SM1's environments unchanged. Execution environment qualification of the new projects is deferred to their onboarding. No new policy framework. |
| D3 | A: one Microsoft sign-in configuration and test account for all projects; browser profile folders stay separate per project. |
| D4 | **Superseded by the P.3 decision (section 11, "P.3").** Was: independent ADO configuration per Gatekeeper project. Now: one shared ADO configuration (`ADO_ORG`, `ADO_PROJECTS`, `ADO_PAT`, `ADO_ALLOW_WRITES`; Vatica; Portfolio, Sandbox; Portfolio the default) for every product, with an optional product-specific override. Unchanged: new products' product mappings are placeholders; publication behaviour unchanged; default story link "tests"; products and ADO projects stay separate concepts and routing layers. |
| D5 | B: minimal knowledge templates per project, same structure as SM1, no copied SM1 knowledge. Missing knowledge never blocks analysis or generation. |
| D6 | Large context and Unlock budget: one Workspace-wide setting each, using the existing mechanism. |
| D7 | Remember the last selected project; first start defaults to SM1; an explicit `--project` wins; an unknown remembered project falls back to the default. |
| D8 | Approved: the R.4/R.6 restriction is replaced (wording in section 9). No runtime registration, creation wizard, plugins, discovery or uploaded definitions. |
| D9 | One Workspace, project-specific routers and services, no restart on switch, reuse the existing registry, `ProjectContext`, config resolver and multi-ADO routing. |
| D10 | Switching allowed while a job runs; one shared queue; jobs keep their project context; the activity indicator shows the job's project. |
| D11 | B: remember the last story and run per project and restore them when still valid; the backend is authoritative; responses from before a switch are discarded. |

## 2. Revised architecture

```
browser ──(x-gatekeeper-project: <id>)──► Workspace process
                                          ├─ shared: session + CSRF + Host/Origin checks, one JobManager queue,
                                          │          WorkspaceSettings (Large context, Unlock budget, last project)
                                          └─ project dispatcher ──► project router (one per registered project, built lazily)
                                                                     ├─ its GatekeeperConfig (artifact root, knowledge, policy, URL and ADO settings)
                                                                     ├─ its services (workspaces, library, run-only store, registry, execution stores…)
                                                                     └─ its ADO dispatcher (the existing multi-ADO-project routing, unchanged)
```

1. **Two routing layers, kept separate (D4).** The outer layer picks the **Gatekeeper project** from `x-gatekeeper-project` (EventSource:
   `?project=`). The inner layer is today's ADO-project routing (`x-gatekeeper-ado-project`, story evidence), now built inside each
   project router from that project's own ADO configuration. Neither layer reads the other's header.
2. **Project routers (D9).** Today's `createApp` body that builds one project's services and routes (including its ADO routing) becomes a
   per-project builder. The dispatcher validates the header against the projects the Workspace serves: an unknown ID is refused (409
   `project-mismatch`, never a fallback); an absent header means the Workspace's startup project (backward compatible).
3. **Shared job queue (D10).** One `JobManager`; each job carries the project it was started in (from the router, never from a body,
   prompt or model output). List, get, cancel and the event stream are scoped to the request's project. Duplicate-job and story locks use
   project + story, because story IDs repeat across projects. The job's config, knowledge, destination and artifact root are fixed when it is
   queued, so switching projects cannot change them.
4. **Global settings (D6, D7; corrected by the owner for P.2).** The existing `WorkspaceSettings` becomes the Workspace-wide store in one
   fixed file, `pipeline_artifacts/workspace-settings.json`, independent of the startup and the selected project: Large context (applied to
   every project's shared `generation` object), Unlock budget (one source, as today) and the remembered project. If it does not exist, the
   earlier SM1 file (`<SM1 artifact root>/workspace-settings.json`) starts it; the earlier file is only read.
5. **Shared ADO configuration (P.3 decision, superseding D4 and Q1).** `ADO_ORG` with `ADO_PROJECTS` (the first listed ADO project is the
   default; the team setting is `Portfolio,Sandbox`), `ADO_PAT` and `ADO_ALLOW_WRITES` are the Workspace's shared Azure DevOps
   configuration, used on purpose by every product that declares no override; nobody configures ADO per product. A product may still declare
   an override (`workItems.settings`: `{ "organization": "X_ADO_ORG", "projects": "X_ADO_PROJECTS" }`, or `"project"`), kept from P.1; it
   then reads only those settings, and a missing override value is a configuration error, never a fallback to the shared settings.
   `ADO_STORY` and the ignored legacy plan settings stay SM1's only. Product-specific ADO field mappings stay in each profile.
6. **Projects without onboarded execution (D1, D2).** A project may declare the execution capabilities while its policy has **no
   environments yet**. Execution then refuses with "execution is not set up yet for <project>" (the code already refuses when no synthetic
   environment exists); every other workflow works. Onboarding later adds hosts, route prefixes, identity providers and the owner's
   synthetic-data statement to its policy, with no code change elsewhere.
7. **UI (D7, D11).** The header label becomes a selector. Every request carries the tab's project. Per-project UI memory (story input,
   story, run) is kept for the tab and restored after the backend confirms it still exists. Each request records the selection revision it
   was sent under; a response that returns after a switch is discarded centrally in `api.ts`.

## 3. Placeholders: one marker, one checklist, one report

Every value the owner has not supplied yet is a **placeholder**, and all placeholders are findable in three ways:

1. **One marker.** Every placeholder in Markdown, TypeScript, `.env.example` and the launcher carries the literal text
   `TODO(onboarding)`. Searching the repository for it (`rg "TODO\(onboarding\)"`) lists every open item. JSON cannot hold comments, so
   placeholder JSON values are **empty** (no applications URLs, empty product mappings) and are listed in the checklist below.
2. **One checklist per project.** `projects/<id>/ONBOARDING.md`: every open item with the exact file and field to fill, what is already
   known (for example Cozeva's `test.cozeva.com` and `stage.cozeva.com`), and who decides it. Ticking an item is editing that file.
3. **One report.** `gatekeeper doctor` has a "Product onboarding" section per product, derived from the real state (not from the
   checklist; `onboardingStatus`): no execution environment, no product mapping, knowledge files that still contain the marker, and the ADO
   configuration source. The Workspace Settings area shows the same summary read-only, and the selector marks a product whose execution is
   not set up yet ("(execution not set up)").

Placeholders by project:

| Item | Nova | Cozeva | UDP |
|---|---|---|---|
| Application(s) | one placeholder application (`nova-app`, "Nova") | `cozeva-web`, "Cozeva" | one placeholder application (`udp-app`, "UDP") |
| Devtest URL | placeholder (may be a localhost URL) | host `test.cozeva.com` known; route prefix and sign-in host to confirm | placeholder |
| QAstage URL | placeholder | host `stage.cozeva.com` known; route prefix to confirm | placeholder |
| Synthetic-data statement (needed to execute) | placeholder | placeholder | placeholder |
| ADO product mapping | placeholder (empty) | placeholder (empty) | placeholder (empty) |
| ADO organization / projects | shared: Vatica / Portfolio (default), Sandbox | same | same |
| Knowledge | `analysis.md`, `execution.md` templates | same | same |

Knowledge templates contain only headings and short `TODO(onboarding)` notes, worded so that they are harmless as prompt context. They use the
existing knowledge-loading mechanism unchanged (owner decision C: no global knowledge-processing change to remove placeholder comments).

## 4. Milestones

### P.1: Multi-project infrastructure (about 3 to 4 days) — implemented
1. Per-project builder extracted from `createApp`; project dispatcher on `x-gatekeeper-project` / `?project=`; the existing ADO routing moves
   inside each project router unchanged.
2. `JobManager`: one shared queue, per-job project, project-scoped list/get/cancel/subscribe, project + story duplicate keys.
3. `WorkspaceSettings`: Workspace-wide (Large context applied to every project config, Unlock budget, remembered project); `main.ts`
   resolves the active default from `--project`, then the remembered project (if still registered), then SM1. (The remembered project and
   the startup precedence were completed in P.2, because only the selector sets it.)
4. Per-project ADO setting names in the profile and resolver (SM1 unchanged).
5. Tests with SM1 and the existing synthetic `sandbox` project (test-only registration): routing by header, unknown project refused,
   independent artifact roots, knowledge, config and services, identical story IDs in both projects, shared queue, cancellation and
   event streams scoped by project. No Nova, Cozeva or UDP content is needed for P.1.

### P.2: Workspace project selector (about 2 to 3 days) — implemented
1. Header: the SM1 label becomes an accessible select listing the registered projects (safe metadata only), in the current V2 layout and
   Cozeva Green theme. Marking projects whose execution is not set up moves to P.3 (no such project is registered before then); an
   unavailable project is marked "(unavailable)".
2. `api.ts`: active project per request and central discarding of responses sent before a switch (also for job progress polling).
3. `state.tsx`: per-project memory of story input, story and run (per tab), restored only after the backend confirms them; settings,
   runs, overview and recent stories are refetched on every switch.
4. Areas render from the active project's settings (no area needed an SM1-specific change). The Settings onboarding summary moves to P.3,
   with the onboarding report it shows.
5. Activity indicator: "<job> in <project>".

### P.3: New product onboarding (about 1 to 1.5 days) — implemented
1. `projects/nova|cozeva|udp/project.json`, `knowledge/` templates (`analysis.md`, `execution.md`) and `ONBOARDING.md`.
2. `src/projects/nova|cozeva|udp/policy.ts` in the existing `TrustedProjectPolicy` shape, with no environments yet and the
   `namespaced-v1` publication identity; registered in `TRUSTED_POLICIES` and `REAL_PROJECT_REGISTRATIONS` (SM1 stays the default).
3. Two small validation changes (question Q2): a profile and policy may have **no environments** (then `browserCheckEnvironments` must be
   empty and execution refuses as "not set up"), and an application may have **no product aliases** (then work items are not mapped to it).
   Everything stays strict once values are present.
4. Capabilities per D1: `analyze`, `generate`, `review`, `publish`, `execution-plan`, `execute` (no `browser-check`, which is SM1's).
5. Doctor "Product onboarding" section (the knowledge loader stays unchanged, decision C).
6. P.3 clarification: shared ADO configuration (section 2, item 5); UI terminology "Product" / "ADO project"; the selector marks products
   whose execution is not set up and Settings shows the selected product, its ADO configuration source, the ADO projects and the
   onboarding summary; the test fixture is displayed as "Test Product"; the launcher's team value `ADO_PROJECTS` is `Portfolio,Sandbox`
   (Portfolio first, so the default; owner choice A: existing `.env` files are not changed by Update and keep their own order).

### P.4: Launcher and configuration (about half a day) — implemented (no new launcher features)
1. Team settings: no per-product ADO settings (the shared ones apply, P.3); `ADO_PROJECTS=Portfolio,Sandbox` is the team default.
   `.env.example` names no product URL settings yet: a commented `TODO(onboarding)` note says they are added there (and to the launcher's
   team settings) once each product's onboarding names them. The launcher asks for nothing product-specific.
2. Existing personal `.env` files keep working unchanged; Update adds only missing team settings (verified against the launcher's own
   `Sync-TeamSettings`: the original file is kept byte for byte, a backup is made, `ADO_PROJECTS=Sandbox,Portfolio` is kept and listed as
   different from the team default, no secret is printed). Existing users reorder `ADO_PROJECTS` themselves to make Portfolio the default
   (README, `.env.example` and a comment at the launcher's team settings say so).
3. CLI unchanged: `--project <id>` (after the command, for example `gatekeeper workspace --project nova`) selects the product for every
   command and, for the Workspace, the starting product. The launcher starts the Workspace without `--project`, so it starts with the
   remembered product or SM1.
4. Future onboarding uses only existing mechanisms: the product's trusted policy (environments, hosts, route prefixes, identity providers,
   synthetic-data statement), its profile (environments, URL setting names, product aliases, landing path), its knowledge files, and team
   URL settings in the launcher and `.env.example`. The test fixture proves a fully configured non-SM1 product through the same mechanisms.

### P.5: Regression and qualification — done (local and synthetic; 2026-12-20)
Every check of section 8 is covered by the server, gk and V1/V2 e2e suites (all green apart from the three failures below, which predate
P.1); the real SM1 artifact tree passes `gatekeeper doctor --artifacts` (0 FAIL, 0 local writes) and its snapshot digest is identical before
and after the full regression (`770da547…`). Live qualification of the new products is a separate authorization.

The three failing Gatekeeper tests (investigated in P.5, corrected in P.6 below):
1. **"the SM1 profile reproduces the historical policy records exactly"**: `projects/sm1/knowledge/playwright.md` is committed with LF
   line endings (sha256 `a8955ea8…`, as asserted), but this checkout uses `core.autocrlf=true` and has no `.gitattributes` rule for
   Markdown, so the working copy has CRLF endings and hashes to `ffe17cd0…`. The content is identical. Recommended: a `.gitattributes`
   rule `*.md text eol=lf` (at least for `projects/**/knowledge/*.md`) and a one-time renormalization, so every checkout hashes the same.
   Note: knowledge hashes are bound into execution plans and execution stories; any made on a CRLF checkout become stale after the
   change (plan again), so apply it when that is acceptable.
2. **"reports the selected project … (Milestone R.4)" (doctor)**: the same CRLF hash, plus an outdated expectation: commit `bc9fdcd`
   (2026-12-14) added `knowledge/orion-discovery.md` as SM1's third execution knowledge file, and the test still expects exactly two.
   Recommended: after (1), extend the expectation to the three files with their hashes.
3. **"the generic skills carry no SM1 business text …"**: commit `cd49634` (2026-12-14) wrote "Devtest" into the generic
   `.claude/skills/gatekeeper-execute/SKILL.md` (lines 16 and 22, the write and data rules). Recommended: word those rules by the
   `EXECUTION_DATA_GUARDRAIL` block (an environment whose supplied data the product's policy declares synthetic) instead of naming
   Devtest. Not covered by the test but of the same kind: `gatekeeper-execution-story-run` line 22 (an Orion search box example) and
   `gatekeeper-playwright-generate` lines 50 and 60 (`orion/…` file name examples); move such examples into SM1's knowledge and extend
   the test to every `gatekeeper-*` skill.

### P.6: Multi-product compatibility corrections — done (2026-12-20; local only)
1. **Knowledge line endings.** `.gitattributes`: `projects/*/knowledge/*.md text eol=lf`; the working copies were normalized to LF (the
   committed content is unchanged). SM1 `playwright.md` hashes to `a8955ea899adbc4b…` again, `analysis.md` to `2c763e4a8190401c…` and
   `orion-discovery.md` to `168b4c804ad6c911…` (were `ffe17cd0…`, `12f27f2c…`, `22566245…` on this CRLF checkout). No expected hash was
   changed. Existing bindings to the CRLF hashes: none in this repository; two execution stories in the installation at
   `C:\projects\Gatekeeper\gatekeeper` (story 199909: `ES20261217T083345Z-8b20b6` and `ES20261218T120456Z-6f1c5b`) become stale when that
   installation's knowledge files are checked out as LF. They are not regenerated or changed; a person creates them again when needed.
2. **Doctor test.** It now expects SM1's three registered knowledge files in profile order, with `orion-discovery.md` as execution knowledge
   (hash `168b4c804ad6`, computed from the committed file); the profile test also asserts the analysis and execution roles.
3. **Product-neutral generic skills.** `gatekeeper-execute` (the write and data rules defer to the `EXECUTION_DATA_GUARDRAIL` block
   instead of naming Devtest; a neutral list example), `gatekeeper-execution-story` (a neutral identifier example),
   `gatekeeper-execution-story-run` (the Orion search box comes from `APPLICATION_KNOWLEDGE` / `PROJECT_KNOWLEDGE`, where SM1's knowledge
   already records it) and `gatekeeper-playwright-generate` (file name examples use the case's application ID); also the same examples in
   the generator's `conventions.json` text and the execution-results schema description. The neutrality test now covers every
   `gatekeeper-*` skill.
**Total: about 8 to 11 working days**, plus the owner's review of the three policies.

## 5. Existing components reused (unchanged in behaviour)
- Project registry and `loadProjectContext`; `TrustedProjectPolicy`, `createPolicyRegistry`, `TRUSTED_POLICIES` (no new framework).
- `loadConfig(env, repoRoot, project)`, per-project artifact roots (`pipeline_artifacts/<id>`), Edge profile folders and publication
  identities (R.4 namespaced projects).
- `x-gatekeeper-project` header and the UI's `setActiveProjectId`; the multi-ADO-project router pattern; `JobManager`'s project-scoped
  `list` and `get`.
- `promptProjectContext`, `applicationKnowledge`, `projectKnowledge.ts` (knowledge follows the request's project).
- `WorkspaceSettings` and the header switch component; the launcher's team-settings sync.
- Generic skills (`.claude/skills/gatekeeper-*`); the pipelines, validation, publication, execution, results and reporting code.

## 6. Components modified
| Component | Change |
|---|---|
| `core/server/app.ts` | Per-project builder plus project dispatcher; shared session, queue and settings. |
| `core/server/jobs.ts` | Per-job project, scoped operations, project + story duplicate keys. |
| `core/server/main.ts`, `gatekeeper/cli.ts` | Workspace loads all registered projects; `--project` sets the starting project. |
| `core/server/workspaceSettings.ts` | Workspace-wide, remembered project, Large context applied to every project. |
| `gatekeeper/projects/schema.ts`, `context.ts`, `src/projects/policies.ts` | Optional environments and product aliases (Q2); per-project ADO setting names. |
| `core/config.ts` / `utils/ado/testManagementConfig.ts` | ADO organization and projects from the project's own setting names (SM1 unchanged). |
| `projects/registry.ts`, `src/projects/policies.ts` | Register Nova, Cozeva, UDP. |
| `core/execute/projectKnowledge.ts` (and the analysis knowledge path) | No change (decision C). |
| `gatekeeper/doctor.ts` | All projects, onboarding report. |
| `ui-v2/src/App.tsx`, `state.tsx`, `api.ts`, areas | Selector, per-project memory, stale-response guard, project in the activity indicator. |
| Launcher, `.env.example`, `README.md`, `AGENTS.md`, `R6_IMPLEMENTATION.md` | Multi-project settings and the D8 rule. |
| Tests asserting "the real registry is SM1-only" (`projects.test.ts`, R.4/R.6 tests, e2e fixture) | Assert four projects; SM1 frozen values unchanged. |

## 7. Components replaced
None. The only removal is behavioural: the server's 409 `project-mismatch` response for a *registered* project becomes routing to that
project (an unknown project is still refused). Justification: D8/D9 allow a Workspace to serve several projects; the same header and check
are reused as the dispatcher.

## 8. Verification (P.5)
Switching between all four projects; unknown project rejected; independent configuration and knowledge; identical story IDs in two
projects; independent runs, resources and reference libraries; project-specific publication settings and records; running and queued jobs
during switches; cancellation and event streams across project boundaries; rapid switching with requests in flight; remembered project and
story; Large context and Unlock budget consistent across projects; projects without execution configuration; SM1 workflows and historical
artifacts unchanged. Local and synthetic only: no live ADO writes, no functional execution.

## 9. Rule replacing the R.4/R.6 restriction (D8)
> The Gatekeeper Workspace may serve multiple registered projects simultaneously. Users may select their active project through the
> Workspace interface. Each operation must remain bound to its own validated project context. Projects remain registered through the
> existing code-based project registry. This does not authorize runtime project registration, a project creation wizard, a plugin
> architecture, automatic project discovery or project definitions uploaded through the Workspace.

## 10. Risks to working functionality
| Risk | Mitigation |
|---|---|
| Splitting `createApp` touches every route | Mechanical extraction first, full server suite green before any behaviour change; SM1-only behaviour identical when one project is registered. |
| Nesting the ADO routing inside project routers | Keep the ADO dispatcher code as is, only its configuration source changes; existing multi-ADO tests run per project. |
| Job locks and duplicate detection | Keys gain the project; existing job tests plus cross-project tests. |
| Global state (Unlock budget source, Large context) | One Workspace-wide settings instance; tests switch both with two projects registered. |
| UI state bleeding between projects | Central stale-response guard; per-project memory validated by the backend; e2e rapid-switch test. |
| SM1 frozen values, namespaces and fingerprints | Untouched files; R.3/R.4 baseline tests unchanged and green. |
| Schema relaxations (Q2) widening validation | Only "may be empty"; any present value is validated exactly as today; execution refuses without environments. |

## 11. Owner answers (2026-12-19; recorded so they are not asked again)

| # | Answer |
|---|---|
| Q1 | **ADO credentials: shared personal configuration.** One personal `ADO_PAT` and one `ADO_ALLOW_WRITES` for every Gatekeeper project. ~~Each project has its own ADO organization, available ADO projects, product-field mappings and publication destination configuration.~~ **Superseded by the P.3 decision below** for the organization and ADO projects (product-field mappings stay per product). Publication approvals and confirmations are unchanged. |
| Q2 | **Placeholder validation: approved.** A project may temporarily have no execution environments, and an application no product-field mapping (incomplete onboarding, not an invalid definition). Missing execution configuration never blocks analysis, generation, review or publication. Configured values stay strictly validated. |
| Q3 | **Cozeva:** application `cozeva-web`, "Cozeva", web application; Devtest host `test.cozeva.com`, QAstage host `stage.cozeva.com`. Route prefix and sign-in host: to be provided (onboarding placeholders). Multi-project work does not wait for them. |
| Q4 | **Functional execution: confirmed for all four projects.** New projects may stay unable to execute until their application configuration and knowledge are supplied; the existing execution prerequisites and readiness checks apply, with no new policy or approval framework. |
| Q5 | **Placeholder applications: approved.** `nova-app` "Nova", `udp-app` "UDP", `cozeva-web` "Cozeva"; replaced by the real definitions during onboarding. |
| A | Gatekeeper project selection and ADO project selection stay separate; neither is inferred from the other. An invalid Gatekeeper project is rejected; a missing header uses the startup project. A switch in one tab never changes another tab or a running job. |
| B | Stale responses are recognized by a selection revision, not by the project ID alone (SM1 → Nova → SM1); the same applies to job progress and asynchronous state updates. |
| C | `TODO(onboarding)` markers and onboarding checklists are approved, without a global knowledge-processing change to strip placeholder comments; SM1's knowledge, prompts and historical bindings stay unchanged. |
| D | Large context and Unlock budget stay Workspace-wide; every project router, also one built after a change, gets the current values. P.2 correction: the settings live in `pipeline_artifacts/workspace-settings.json`, whatever the startup or selected project. |
| E | The shared job queue keeps each job's immutable project context (inputs, ADO destination, knowledge, artifact destination, execution environment, cancellation and progress). The activity indicator shows only minimal cross-project information. |
| P.3 | **Products and ADO configuration (supersedes D4 and part of Q1).** The selector chooses a company **product** (SM1, Nova, Cozeva, UDP), never an ADO project; Portfolio and Sandbox appear only as ADO projects. All products use the shared `ADO_ORG` (Vatica), `ADO_PROJECTS` (Portfolio, Sandbox; Portfolio the default), `ADO_PAT` and `ADO_ALLOW_WRITES`, as an intentional configuration source; nobody duplicates them per product. An optional product override may coexist (kept from P.1). Every product × ADO project combination is supported, and the publication destination stays independently selectable. The default ADO project is the first listed one (owner choice A): the launcher's team value is `Portfolio,Sandbox`; existing `.env` files keep their own order until a person changes it. The test fixture is displayed as "Test Product". UI terms: "Product", "ADO project", "Selected product". |

## 12. Implemented behaviour (P.1–P.3)

- **Products.** The real registry holds SM1 (the default), Nova, Cozeva and UDP, listed in that order in the header's "Product" selector.
  Nova, Cozeva and UDP are onboarding placeholders: their policies have no environments and declare nothing synthetic, their applications
  have no product mapping, their knowledge files are `TODO(onboarding)` templates and `projects/<id>/ONBOARDING.md` lists every open item.
  Execution is refused by the existing checks; analysis, generation, review and publication work. The selector shows
  "(execution not set up)" for them; Settings shows the selected product, its ADO configuration source, the ADO projects and the onboarding
  summary; `gatekeeper doctor` reports every product's onboarding state.
- **Routing.** One process serves every registered project. A request's Gatekeeper project is its `x-gatekeeper-project` header; a GET
  the browser makes itself (download, evidence image, CSV export, event stream) names it as `?project=` (a write never does). No identity:
  the startup project for the life of the process. A project the Workspace does not serve: 409 `project-mismatch`. A served project whose
  own configuration cannot be loaded: 503 `project-unavailable` with the reason, cached until restart, never a fallback. Workspace-wide
  routes under `/api/workspace/` read no project header: `GET projects` (served projects, availability and reason, startup and remembered
  project), `PUT projects/selected` (remember a served project) and `GET activity` (project, kind and state of queued and running jobs).
- **Global and project settings.** Workspace-wide: Large context, Unlock budget and the remembered project, in
  `pipeline_artifacts/workspace-settings.json`, and the shared Azure DevOps configuration (`ADO_ORG`, `ADO_PROJECTS`, `ADO_PAT`,
  `ADO_ALLOW_WRITES`) unless a product declares an override. Per product: everything else (configuration, knowledge, reference library,
  applications and environments, artifact root, ADO field mappings; story defaults: `ADO_STORY` is SM1's only).
- **Compatibility.** When the global file does not exist, the earlier `<SM1 artifact root>/workspace-settings.json` (when the Workspace
  serves SM1) starts it with its Large context and Unlock budget values. The earlier file is never changed or deleted, and once the global
  file exists it is no longer read.
- **Remembered project and startup.** Selecting a project in the header remembers it. At start: an explicit `--project` (an invalid one is
  an error), else the remembered project if it is still registered and its configuration loads, else SM1. A remembered project that
  cannot be used is reported on the console and stays selectable in the header, which shows why it is unavailable.
- **Independent project UI state.** The selection is per browser tab (session storage; a reload keeps it, a new tab opens on the startup
  project). Each selection mounts a fresh project scope: settings, capabilities, stories, runs and jobs are read for that project; previews,
  approvals, execution choices and other workflow state never carry over. Each project remembers its story input, story and run for the
  tab; on return the story is resolved again and the run is kept only if it still exists, otherwise both are quietly discarded.
- **Request lifecycle.** Every request records the selection revision it started under; an answer for an earlier revision never settles,
  so it cannot change the page (verified for SM1 → Sandbox → SM1 with a delayed first answer). Job progress polling stops with its
  project scope and resumes, project-scoped, when the project is selected again; a queued or running job of the project is followed again.
- **Shared job activity.** One queue, one running job at a time. Switching is allowed while a job runs; the job keeps its project. The
  header shows the running job and its owning project ("Generating test cases in SM1", "+n waiting"); job records, progress and
  cancellation stay with the owning project's routes.
- **Unavailable projects.** Listed as "(unavailable)" and still selectable; the page shows the reason in the existing error notice and the
  selector stays usable, so every other project remains reachable. A product with an ADO override names its own settings in its errors.
- **V1** keeps its single-project behaviour (the startup project).
