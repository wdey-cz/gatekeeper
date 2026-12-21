# Gatekeeper: Agentic Quality Assurance Framework.

**Gatekeeper** (version 0.1.0) is an agentic quality assurance framework. It analyzes an Azure DevOps story, designs and reviews test cases, publishes approved cases, and executes approved plans in Microsoft Edge with AI assistance. Its first and only project is **SM1** (applications Orion and Compass). Gatekeeper is built on the repository's existing Playwright + Cucumber UI automation framework, described in the sections after this one, which is unchanged.

The `SM1`/`sm1` names you still see in npm scripts, `SM1_*` settings, `artifacts/sm1/`, skills (`/sm1-*`), Azure DevOps markers and browser profiles are the SM1 project's namespace and stored contracts. They are deliberately unchanged (see [docs/gatekeeper/R1_IMPLEMENTATION.md](docs/gatekeeper/R1_IMPLEMENTATION.md)).

## Install on your own computer (Gatekeeper Launcher)

For colleagues on Windows: copy **`Gatekeeper Launcher.bat`** (in this folder) into an empty folder, double-click it and follow the menu. It needs no administrator rights apart from the installers Windows may ask you to approve.

| Option | What it does |
|---|---|
| 1. Install | Checks Git, Node.js 20+, Microsoft Edge and Claude Code, installs missing ones (winget; Claude Code with npm), clones the repository into a `gatekeeper` subfolder and installs its components (`npm ci`). Then creates shortcuts with the Gatekeeper icon (a `.bat` file cannot have its own icon): **Gatekeeper** on the Desktop and in the Start menu starts Gatekeeper directly (option 4 without the menu; pin it to the taskbar if you like), and **Gatekeeper Launcher** in the Start menu opens this menu. |
| 2. Update | Pulls the latest version (fast-forward only; refused when Gatekeeper's own files were changed locally), adds any new team settings to your `.env` (see below), refreshes the shortcuts, reinstalls the components and runs `gatekeeper doctor`. Settings, runs and references are kept. |
| 3. First-time setup | Signs you in to Claude with your Vatica account (`claude auth login`), checks the **Azure DevOps Standard** connector of the Vatica Claude account (connect it once in claude.ai, Settings, Connectors), and writes `.env` with the team settings (including automated sign-in, `SSO_AUTO_SIGNIN=true`, and the test account's `SSO_PASSWORD`) plus what you type: the e-mail of the Devtest test account and your Azure DevOps token for publishing (hidden). The file is readable only by your Windows user. If you already have one, you choose: **A** add only the new team settings (default), **R** create it again (backup kept), or **K** keep it. Then runs `gatekeeper doctor`. |
| 4. Launch Gatekeeper | Starts the Workspace in its own window and opens it in your browser. Marked **[Not installed]** or **[Setup needed]** until those steps are done. Stop it with Ctrl+C in its window. The **Gatekeeper** shortcut (or `"Gatekeeper Launcher.bat" launch`) does the same without showing the menu; it shows the menu only when Gatekeeper is not installed or set up yet. |

The team settings (repository, branch, Azure DevOps organization and projects, application URLs, model, agent switches) are in `$TeamSettings` at the top of the launcher. Run from inside a Gatekeeper folder, the launcher manages that folder instead of cloning a new one.

**Changing team settings.** Edit `$TeamSettings` in the repository's launcher and push it; nobody needs a new copy of the `.bat`:

- A copy outside the Gatekeeper folder only installs. Once Gatekeeper is there, it hands over to the folder's own launcher, which Update keeps current, and the shortcuts start that one.
- Update (and Setup option **A**) appends the team settings a person's `.env` does not have yet, under a dated comment, after a backup that only they can read. A setting counts as present under either name (`GATEKEEPER_X` or its legacy alias `SM1_X`), even when empty. Values already in `.env` are never changed: the ones that differ from the team default are listed, so a person who set an agent switch to `off` keeps `off`.
- Agent switches (`*_AGENT`, `*_VISION`) must be exactly `on` or `off`; with any other team value nothing is written.
- Settings Gatekeeper no longer reads go into `$RetiredSettings` with a reason. Update then tells people they can delete that line; it never deletes anything.

**Products and Azure DevOps projects (P.1–P.4).** One Workspace serves every registered product: SM1, Nova, Cozeva and UDP. You choose the product in the header's **Product** selector, so the launcher never asks for one. A product is not an Azure DevOps project:

- **Shared Azure DevOps settings.** Every product uses the same `ADO_ORG` (Vatica) and `ADO_PROJECTS` (Portfolio, Sandbox), plus your personal `ADO_PAT` and `ADO_ALLOW_WRITES`. Nothing is set per product.
- **Default ADO project.** The first project listed in `ADO_PROJECTS` is the default in Generate and Publish. The team default is `ADO_PROJECTS=Portfolio,Sandbox`.
- **Existing `.env` files.** Update never changes a value you already have. If your `.env` says `ADO_PROJECTS='Sandbox,Portfolio'`, Update lists it as different from the team default. To make Portfolio your default, reorder it yourself to `ADO_PROJECTS='Portfolio,Sandbox'` and restart Gatekeeper.
- **Products still being onboarded.** Nova, Cozeva and UDP are being onboarded. The launcher asks for no settings for them: their application URLs and execution settings do not exist yet. Analysis, generation, review and publication work; execution stays unavailable until onboarding is finished (see `projects/<id>/ONBOARDING.md`).
- **Doctor output.** `gatekeeper doctor` lists what each product still needs as warnings under "Product onboarding". These are not errors.

## Gatekeeper command line

The repository has its own launcher. Nothing is installed globally and PATH is not changed.

```powershell
# PowerShell, in the repository folder
.\gatekeeper.cmd --help
# from any other folder: the full path (quote it, the path has spaces)
& "C:\path\to\playwright-test-automation\gatekeeper.cmd" doctor
```

```bat
:: Command Prompt, in the repository folder
gatekeeper.cmd --version
:: from any other folder
"C:\path\to\playwright-test-automation\gatekeeper.cmd" project list
```

`npm run gatekeeper -- <command> ...` works too, from the repository folder.

The launcher (`gatekeeper.cmd` → `bin/gatekeeper.cjs`) finds the repository from its own location and verifies it. It then registers tsx with the repository's `tsconfig.json` and runs the command in-process. It never changes directory: settings come from the repository's `.env` (and the environment) wherever you run it, and paths you pass, such as `--file`, are relative to the folder you are in. Node.js must be on PATH. PowerShell's execution policy is not involved, because `.cmd` files are not scripts it restricts.

If a CMD window reports `'gatekeeper.cmd' is not recognized` in the repository folder, `NoDefaultCurrentDirectoryInExePath` is set there. Use `.\gatekeeper.cmd` or the full path.

To type just `gatekeeper` anywhere, you could later add the repository folder to your PATH or run `npm link` (the package has a `bin` entry). Neither is done or required. Ask your administrator first, and never change the execution policy for it.

| Command | What it does | Legacy equivalent (still works) |
|---|---|---|
| `gatekeeper analyze <story>` | Requirement analysis (read-only) | `npm run sm1:analyze -- <story>` |
| `gatekeeper generate <story>` | Fresh analysis, test design and independent review | `npm run sm1:generate -- <story>` |
| `gatekeeper run <story>` | All implemented pipeline stages (no execution or publication) | `npm run sm1 -- <story>` |
| `gatekeeper review <subcommand> <story> ...` | Console review workspace | `npm run sm1:workspace -- <subcommand> <story> ...` |
| `gatekeeper publish [subcommand] <story> ...` | Publication of approved cases (preview by default) | `npm run sm1:publish -- ...` |
| `gatekeeper execute <story> ...` | Executes an approved plan in Edge | `npm run sm1:execute -- <story> ...` |
| `gatekeeper results <story> [--run R] [--execution E [--attempt X001]] [--json]` | Read-only execution results | (new; the Workspace Results tab) |
| `gatekeeper report <story> [--run R] [--execution E [--attempt X001]] [--json]` | Consolidated QA report (PDF), generated locally from the stored records (Milestone 5) | (new; the Workspace Results tab) |
| `gatekeeper browser-check` | Read-only browser capability check on Devtest | `npm run sm1:browser-check` |
| `gatekeeper workspace [--dev]` | Starts the Gatekeeper Workspace | `npm run sm1:ui` / `sm1:ui:dev` |
| `gatekeeper ado <subcommand> ...` | ADO test management (dry run unless `--apply` and `ADO_ALLOW_WRITES=true`) | `npm run ado:<subcommand> -- ...` |
| `gatekeeper doctor [--json]` | Read-only diagnostics, including configuration provenance (presence only, never values) | (new) |
| `gatekeeper doctor --artifacts [--snapshot] [--json] [--story N [--run R]]` | Read-only compatibility check; optional deterministic artifact snapshot | (new) |
| `gatekeeper project list [--json]` | Lists the projects of the validated project registry (only `sm1`) | (new) |

- **Story:** positional, or `--story <id-or-url>`. For `review` and `publish` the positional story follows the subcommand. If both forms are given and they differ, that is a usage error. Accepted values are unchanged: a story ID, or a `https://dev.azure.com/<ADO_ORG>/<ADO_PROJECT>/_workitems/edit/<id>` URL. Without a story, `analyze`, `generate` and `run` use `ADO_STORY` as before.
- **Project:** `--project sm1` is the default and the only registered value (case-insensitive since R.4). Any other value is an error (exit 64), with no fallback. The Workspace uses this validated context at startup and stays bound to it for the process lifetime; there is no in-app project switch.
- **Not available yet:** `plan`, `defects`, `publish-results`, `project add` and `project use` say what is planned, change nothing and exit with 64. Plan execution runs from the Workspace Execute tab, and approvals are given there or with `gatekeeper review`. Execution results are published to ADO only from the Workspace Results tab (Milestone 4B.4); `publish-results` has no console form.
- **Approvals:** no Gatekeeper command approves anything on its own. Review and execution approvals come from a person. ADO writes need an approved plan, `--apply` and `ADO_ALLOW_WRITES=true`, exactly as with the legacy scripts.
- **Exit codes:** each command keeps its handler's exit codes (documented in the sections below). Gatekeeper itself uses `0` ok, `1` failure (for example an unverifiable repository folder) and `64` usage. `results`: `0` ok, `1` failure, `2` invalid or missing results, `64` usage or ambiguous selection. `doctor`: `1` if any check is ERROR, otherwise `0`.
- **`doctor`** reports OK, WARNING, ERROR or NOT CHECKED for: the runtime, dependencies, configuration, ADO settings, the Claude CLI and its sign-in state, Edge, the Playwright MCP version, the browser profiles and locks, the Workspace port and artifacts. It never prints the PAT, passwords, the SSO e-mail, tokens, cookies or account details. It never contacts ADO, starts a browser or AI session, clears locks or changes anything.
- Tests: `npm run gatekeeper:test`.

## Gatekeeper configuration

Settings come from the repository's own `.env` file (see [.env.example](.env.example)) and from the process environment. The process environment wins when the same variable is in both, even when it is set to an empty value. Gatekeeper never reads a `.env` from the folder you run it in.

- **Names:** every framework setting has a canonical `GATEKEEPER_*` name. Its legacy `SM1_*` name, with the same suffix (`SM1_MODEL` for `GATEKEEPER_MODEL`), keeps working with no removal date. An existing `.env` needs no changes.
- **Conflicts:** set one name per setting. If both names are set with different values, the command stops before it starts anything, with an error naming both variables and their sources (never the values). Equal values are accepted, and doctor reminds you to keep only one. An empty value counts as set. Values are compared exactly, and lists such as authorized reviewers are never merged.
- **Not renamed:** `ADO_*` (including `ADO_PAT` and `ADO_ALLOW_WRITES`), `DEVTEST_*`, `QASTAGE_*` (SM1 project settings: since Milestone R.4 the SM1 project profile names these settings, and their values stay in `.env`), `SSO_*`, Claude's own variables, operating system variables and the Cucumber settings.
- **Internal variables:** the guard handoff variables (`SM1_GUARD_AUTH_FILE`, `SM1_GUARD_AUTH_SHA256`, `SM1_BROWSER_GUARD_POLICY`, `SM1_BROWSER_GUARD_SHA256`) are set only by Gatekeeper for its own guard processes. They are not configuration: values found in the environment are dropped before any Claude session starts, and doctor warns about them.
- **Security-relevant settings:** `GATEKEEPER_AUTHORIZED_REVIEWERS`, `GATEKEEPER_ALLOW_TICKET_VALUES`, `GATEKEEPER_ARTIFACT_ROOT`, `GATEKEEPER_CLAUDE_PATH`, `GATEKEEPER_BROWSER_PROFILE_DIR`, `GATEKEEPER_EXECUTION_ENV`, `GATEKEEPER_BROWSER_CHANNEL`, `GATEKEEPER_BROWSER_MAX_TOOL_CALLS`, `GATEKEEPER_BROWSER_PREFILL_SSO_EMAIL`, `GATEKEEPER_PUBLISH_MAX_OPS_PER_SESSION` and `GATEKEEPER_DEFAULT_LINK_TYPE`. Their validation is unchanged: the artifact root stays inside the repository, the profile stays outside it, the browser check runs only on Devtest, and Edge is mandatory.
- **Provenance:** `gatekeeper doctor` lists every setting with its source (default, repository `.env` or process environment) and the name that supplied it, and flags legacy aliases, duplicates, conflicts (exit 1) and unknown `GATEKEEPER_*` names. Values are never shown. The Workspace Settings panel shows the same information under "Configuration sources".
- **Migrating:** rename each `SM1_X=` line in `.env` to `GATEKEEPER_X=` with the same value, then run `gatekeeper doctor`.

The complete mapping table (canonical name, legacy name, purpose, default, consumers, security relevance) is in [docs/gatekeeper/R2_IMPLEMENTATION.md](docs/gatekeeper/R2_IMPLEMENTATION.md). The sections below still use the legacy `SM1_*` names in places; both forms work.

## Artifact compatibility and runtime isolation (Milestones R.3 and R.7A)

### Checking stored artifacts

```powershell
.\gatekeeper.cmd doctor --artifacts                 # all stories, text report
.\gatekeeper.cmd doctor --artifacts --json          # the same report as standalone JSON
.\gatekeeper.cmd doctor --artifacts --snapshot     # compatibility report plus snapshot summary
.\gatekeeper.cmd doctor --artifacts --snapshot --json # compatibility report and versioned snapshot JSON
.\gatekeeper.cmd doctor --artifacts --story 1001    # one story
.\gatekeeper.cmd doctor --artifacts --story 1001 --run 20260101T000000Z-abcdef
```

The command checks the stored files with the same readers, schemas and hashes the workflows use:
- run manifests, review workspaces, case approvals and review records;
- publication plans, approvals, results, sessions and the ADO registry;
- execution plans (4B.1 and 4B.2), revisions, approvals, amendments, results and evidence;
- every audit chain.

`--snapshot` is an additional read-only diagnostic over the entire resolved artifact root, even if the compatibility report is restricted to one story or run. Snapshot format 1 includes the root as the `"."` directory entry, sorted forward-slash relative paths, entry kinds, UTC modification times, regular-file sizes and SHA-256 hashes, and an aggregate SHA-256 over deterministic JSON metadata. Links are recorded but never followed; file contents and absolute paths are not included. No snapshot file is written. Without `--snapshot`, the existing `--json` report shape is unchanged. With both `--snapshot` and `--json`, the output is `{ "compatibility": <existing report>, "snapshot": <format-1 snapshot> }`. `--snapshot` requires `--artifacts`.

Each finding has a status: PASS, WARNING, FAIL, INFO, NOT_APPLICABLE or NOT_CHECKED. Corruption (FAIL) is kept apart from ordinary incomplete work (INFO). An approved but unapplied publication, a partial publication, an analysis-only run and a 4B.1 plan that needs data-policy reassessment are all INFO. Only names, identifiers, statuses and counts are printed, never artifact content, patient-like records or reviewer identities.

It is strictly read-only and local:
- It never writes, creates folders, takes locks, repairs, re-hashes, reassesses or invalidates anything.
- It does not contact Azure DevOps, start Claude, start Edge or need a PAT.
- The report is printed, never stored.

Exit codes: `0` no integrity failure (warnings allowed), `1` an integrity failure or a configuration error (for example conflicting reviewer aliases), `64` invalid arguments (`--story` or `--run` without `--artifacts`, `--run` without `--story`, a malformed ID, or a run that does not exist). A story without artifacts is reported as NOT_APPLICABLE (exit 0).

### Claude subprocess environment

Claude sessions no longer inherit the whole process environment minus credentials. Each session receives only:
- an explicit allowlist of operating system, user profile, temporary folder, locale, proxy and certificate variables, and `CLAUDE_CONFIG_DIR`, matched without regard to case;
- the limits the orchestrator sets itself (`MCP_CONNECTION_NONBLOCKING`, `MAX_MCP_OUTPUT_TOKENS`, `CLAUDE_CODE_MAX_OUTPUT_TOKENS`);
- for the publication and browser sessions only, the guard handoff variables that the trusted parent created for that session.

Everything else is dropped: the PAT and every token, password or secret, `SSO_*`, application URLs, the reviewer list, every `GATEKEEPER_*` and `SM1_*` setting, and the variables of an outer Claude Code session. Nothing needs to change in `.env`. Settings are read by the backend, which passes what a session needs as arguments.

### Job stages

The Workspace job panel shows a stage that the backend sets explicitly for each Claude session (requirement analysis, test generation, repair, review, publication, browser discovery, execution planning, test execution). It no longer matches prompt text. The stage is a display label only and grants no permission.

## Project profiles (Milestone R.4)

Since Milestone R.4, what is specific to SM1 is no longer written into the framework code. It lives in two places:
- **The project profile** [projects/sm1/project.json](projects/sm1/project.json) describes the project: its applications (Orion, Compass), its environments (Devtest, QAstage), the names of the settings that hold the application URLs, its Azure DevOps field names and default link type, its knowledge files in [projects/sm1/knowledge/](projects/sm1/knowledge/), its Page Object and step folders, and its capabilities. It is checked against a strict schema.
- **The trusted policy** [src/projects/sm1/policy.ts](src/projects/sm1/policy.ts) is reviewed code. It decides what the project may do: the exact application hosts and routes, the identity providers, which environments hold only synthetic data, the permitted browser (Edge), the artifact and profile folders and the publication identity. A profile can only select from or narrow its policy, never widen it. No setting, profile or knowledge file can declare a site synthetic or add a host.

Nothing changes for SM1: the same commands, settings, artifacts (`artifacts/sm1`), Edge profiles, approvals, Azure DevOps markers (`sm1-<story>-<hash>`) and "Created by SM1" text. `gatekeeper doctor` has a new **Project** section that checks the profile, the policy, the applications and environments, the URL settings (presence only), the artifact and browser profile locations, the browser channel, the capabilities and the knowledge files.

- **Registered products.** SM1 is the default project. Since P.3 the real registry also holds the company products Nova, Cozeva and UDP (onboarding placeholders: analysis, generation, review and publication work; execution is not set up yet, see `projects/<id>/ONBOARDING.md`). `gatekeeper project list` shows the validated registry, and `--project` accepts `sm1`, `nova`, `cozeva` and `udp`. Workspace startup uses that selection (`gatekeeper workspace --project sm1`) as its starting product.
- **No runtime registration.** `project add` and `project use` stay unavailable (exit 64): a project can be registered only in reviewed code, together with its trusted policy. There is no active-project setting.
- **Onboarding, as a concept (not implemented).** Another project would need a reviewed trusted policy, a profile with its knowledge under `projects/<id>/`, and one registration line in code. It would get its own artifacts under `artifacts/projects/<id>/`, its own browser profiles under `%LOCALAPPDATA%\gatekeeper\projects\<id>\`, and namespaced Azure DevOps markers (`gk-<project>-<story>-<hash>`). It could never read SM1 records, nor SM1 read its records.
- **Test fixture.** The tests use a synthetic second project (`sandbox`) to prove this isolation. It is never registered outside the tests.
- **Workspace binding (R.6).** Project metadata is a safe projection: registered identities, applications, environment restrictions and data-validation status, browser requirements, capabilities, policy versions and configuration-presence booleans. It does not expose a serialized context, application URLs, raw settings, reviewer lists or guard contents. API clients may send `x-gatekeeper-project`; EventSource uses `?project=`. A mismatch receives 409 `project-mismatch`; omitting the identity remains backward-compatible and binds the request to the server's startup context. The identity header is not authentication: session, Host, Origin and CSRF checks still apply.
- **Capabilities and jobs (R.6).** Unsupported project capabilities are disabled/informed in the UI and rejected by the corresponding API routes. Each job receives its project ID from the trusted server context; lookup, cancellation and progress streaming stay project-scoped. Identical story/run IDs use separate project artifact roots.
- **Several projects in one Workspace (P.1–P.2).** The Workspace serves every registered project; the V2 header's project selector chooses the project of that browser tab only, and the choice is remembered for the next start (an explicit `--project` wins; a remembered project that cannot be used falls back to SM1). A served project whose configuration is incomplete is shown as unavailable with the reason; it never uses another project's configuration. Large context, Unlock budget and the remembered project are Workspace-wide, in `pipeline_artifacts/workspace-settings.json` (started once from the earlier SM1 file, which is left as it is). One job queue serves every project; the header shows which project's job is running. Details: [docs/gatekeeper/PROJECT_SWITCHING_PLAN.md](docs/gatekeeper/PROJECT_SWITCHING_PLAN.md).
- **Skills.** The runtime now uses generic skills (`.claude/skills/gatekeeper-*`) that receive the project as data. The `/sm1-*` skills still work unchanged for interactive use.
- **Knowledge.** The Milestone 4A browser report moved to [projects/sm1/knowledge/playwright.md](projects/sm1/knowledge/playwright.md), and [docs/playwright.md](docs/playwright.md) now points to it.

Details: [docs/gatekeeper/R4_IMPLEMENTATION.md](docs/gatekeeper/R4_IMPLEMENTATION.md) and [docs/gatekeeper/R6_IMPLEMENTATION.md](docs/gatekeeper/R6_IMPLEMENTATION.md).

## Source structure (Milestone R.5)

Since Milestone R.5 the code is organized by ownership rather than by history:

```
src/gatekeeper/          the framework
  cli.ts main.ts identity.ts env.ts doctor.ts results.ts
  projects/              project profiles, trusted-policy loading, the project registry (R.4)
  compatibility/         the read-only artifact inspector (R.3)
  core/                  the reusable engines: config, analysis, test design, review,
                         validation, output, publish/, execution/, browser/, runtime/, server/
src/projects/            project ownership
  types.ts policies.ts implementations.ts
  sm1/                   the trusted SM1 policy, SM1 application knowledge and
                         browser-check/ (the Milestone 4A discovery sequence)
src/sm1/                 compatibility shims only: every old import path still works
src/pages/ src/steps/ src/support/ src/utils/   the existing Playwright + Cucumber framework, unchanged
```

- **Nothing you run changed.** Every `npm run sm1:*` and `ado:*` command works exactly as before, with the same arguments and exit codes. The five historical entry points (`src/sm1/cli.ts`, `src/sm1/publish/cli.ts`, `src/sm1/browser/cli.ts`, `src/sm1/execution/cli.ts`, `src/sm1/server/main.ts`) are now small wrappers that forward to the implementation.
- **Old import paths still work.** Everything under `src/sm1/` re-exports the canonical module. A shim contains no logic and no configuration, and importing one has no side effect.
- **Stored artifacts are untouched.** `artifacts/sm1`, approvals, hashes, audit chains, Azure DevOps markers and browser profiles are unchanged. Moving a TypeScript file never changes what a stored record means.
- **The rules are tested.** The generic code in `src/gatekeeper/core` may not import a project, nothing canonical may import a shim, and only `src/projects/implementations.ts` may name a project's implementation. `src/gatekeeper/__tests__/structure.test.ts` enforces all of this.

### Test commands

| Command | Runs | Alias of |
|---|---|---|
| `npm run gatekeeper:test` | the framework suite (`src/gatekeeper/__tests__`) | — |
| `npm run gatekeeper:core:test` | the core and project suites | — |
| `npm run sm1:test` | the same core and project suites | `gatekeeper:core:test` |
| `npm run ado:test` | the Azure DevOps REST utility | — |
| `npm run gatekeeper:ui:test` | the Workspace UI tests (headless, synthetic fixture server) | `sm1:ui:test` |
| `npm run gatekeeper:ui`, `:dev`, `:build` | the Workspace | `sm1:ui`, `sm1:ui:dev`, `sm1:ui:build` |

### Workspace appearance (Milestone R.7B.6)

The Workspace uses the light **Cozeva Green** theme and the owner-supplied logo `ui/assets/GateKeeper.webp`. The logo is bundled by Vite into `ui/dist/assets`, so the built Workspace needs no external assets. The monochrome variant `ui/assets/GateKeeper_monochrome.webp` is kept for future use. Colours are CSS custom properties (`--gk-*`) in `ui/src/styles.css`, and status colours are kept distinct from the brand green. There is no theme setting. The palette, contrast checks and decisions are in [docs/gatekeeper/R7B_6_IMPLEMENTATION.md](docs/gatekeeper/R7B_6_IMPLEMENTATION.md).

### Supplementary test resources (Milestones R.8B-B1, R.8B-B2 and R.8B-B3)

A story can have reviewed, human-provided context for its AI stages. It is managed in the **Test resources** section of the Analyze and Generate tabs, as one shared collection per story that can be used before any run exists. There are four types:
- a manual instruction;
- a reference to a registered project knowledge file;
- since R.8B-B2, an **existing ADO test suite**;
- since R.8B-B3, an **external document**.

An existing ADO test suite resource is created like this:
1. Enter the numeric ID of a static suite in the configured test plan. Suite URLs are not supported.
2. Look up its cases.
3. Select up to 10 of them and retrieve their full content.
4. Review the normalized text, then save it as a draft.

Retrieval is read-only and bounded. The backend stores exactly the content you reviewed, with its provenance (plan, suite path, case IDs and revisions, retrieval time). It refuses incomplete content, such as shared steps, parameters or missing cases. Refreshing is explicit, and changed content becomes a new revision that needs review. Such a resource is shown as "Retrieved from an existing Azure DevOps test suite as supplementary context. Not independently verified as coverage of this story." It never becomes existing coverage, and its steps never become approved execution actions. Details: [docs/gatekeeper/R8B_B2_IMPLEMENTATION.md](docs/gatekeeper/R8B_B2_IMPLEMENTATION.md). It is mock-tested only, not live-verified.

An external document resource is one whole document. It comes from one of two sources:
- an uploaded TXT, Markdown, PDF, DOCX, XLSX or JSON file, or a ZIP of JSON and text files, of up to 1 MiB;
- one page of an Azure DevOps Wiki in the configured project, identified by the wiki and a page ID or path. A pasted Wiki link is used only as an identifier and is never opened.

You create one like this:
1. Choose the source.
2. Choose the file, or identify the page.
3. Read the document, or retrieve the page.
4. Review the whole normalized text, the reading notes and any problem.
5. Save it as a draft.

The whole document is used: nothing is selected, summarized or truncated, and a document over 24,000 rendered characters is refused. PDFs are read from their text layer only, with no OCR, and scanned, encrypted, macro-enabled and legacy files are refused. Formulas, macros, embedded objects and links are never run, evaluated or followed. The binary is not stored, only its normalized text, its SHA-256 and its provenance. Such a resource is shown as "Imported from an external document as supplementary context. Not verified as authoritative requirements or as coverage of this story." SharePoint and OneDrive are shown as unavailable: Gatekeeper has no approved Microsoft authentication. Details: [docs/gatekeeper/R8B_B3_IMPLEMENTATION.md](docs/gatekeeper/R8B_B3_IMPLEMENTATION.md). Upload and Wiki import are mock-tested only, not live-verified.

A resource reaches a Claude session only after an authorized reviewer (`SM1_AUTHORIZED_REVIEWERS`) accepts its exact revision and someone selects it. Any edit needs a new review. Each run freezes the resources it used in `resources-snapshot.json`, and later changes never alter that run. Execution planning receives the run's frozen resources plus accepted planning resources, frozen into the plan and bound into its approvals. Execution sessions never receive resources.

Resources are untrusted context. They never change the story, discovery, destinations, tools or coverage, and never authorize a write. Content over the fixed limits is refused, never truncated. The credential and personal-data checks are heuristic, so review what you accept. Without resources, `analyze`, `generate` and `run` behave exactly as before. Details: [docs/gatekeeper/R8B_B1_IMPLEMENTATION.md](docs/gatekeeper/R8B_B1_IMPLEMENTATION.md). The Test Resources concept, including the existing-suite and external-document ideas, comes from contributor ssrivastava-cz (PR #1).

### Qualification and feature freeze (Milestone R.8C)

R.8C qualified all contributor integrations together, locally. Gatekeeper is now under a **feature freeze**. Until the owner lifts it, work is limited to qualification, confirmed-defect corrections, regression and compatibility testing, and documentation.

Two corrections were made:
- A publication's detail view validates its records exactly as the publication list does. An inconsistent record is reported as invalid (422) and is never shown or repaired.
- Execution planning refuses a `playwright.md` that changed after the project was loaded. Restart the command to plan with the changed file.

Two items are deferred by owner decision:
- **SharePoint and OneDrive** are not implemented.
- **The `fast-xml-parser` advisories** remain open. They affect uploaded DOCX and XLSX files. Upload is not immune to denial of service, so do not process untrusted Office documents until the correction is made.

The remaining live validation and the product roadmap are in [docs/gatekeeper/R8C_QUALIFICATION.md](docs/gatekeeper/R8C_QUALIFICATION.md). Current capability status: [docs/gatekeeper/CAPABILITY_STATUS.md](docs/gatekeeper/CAPABILITY_STATUS.md).

Each test file belongs to exactly one suite; a test asserts that, so none is skipped or run twice. Do not add the suites together: `sm1:test` and `gatekeeper:core:test` are the same tests.

Details, including the full move inventory: [docs/gatekeeper/R5_IMPLEMENTATION.md](docs/gatekeeper/R5_IMPLEMENTATION.md) and [docs/gatekeeper/r5-move-inventory.json](docs/gatekeeper/r5-move-inventory.json).

## Playwright + Cucumber UI automation

UI test automation framework using **Playwright** with **TypeScript** and **Cucumber (BDD)**.

## Tech Stack

- [Playwright](https://playwright.dev/) – Browser automation
- [Cucumber.js](https://cucumber.io/docs/installation/javascript/) – BDD test runner
- TypeScript – Typed JavaScript
- multiple-cucumber-html-reporter – HTML report generation

## Project Structure

The existing Playwright + Cucumber automation framework. The Gatekeeper source layout is described in "Source structure (Milestone R.5)" above.

```
playwright-test-automation/
├── src/
│   ├── features/
│   │   ├── compass/       # Compass feature files
│   │   ├── orion/         # Orion feature files
│   │   ├── pegasus/       # Pegasus feature files
│   │   └── well365/       # Well365 feature files
│   ├── steps/             # Step definitions (TypeScript)
│   ├── pages/             # Page Object Model classes by project
│   ├── support/
│   │   ├── helpers/
│   │   │   └── actions.ts # Shared Playwright actions
│   │   ├── world.ts       # Custom World and parallel worker data
│   │   └── hooks.ts       # Browser lifecycle and scenario cleanup
│   └── utils/
│       ├── generate-report.js       # HTML report generator
│       └── run-tests-and-report.js  # Runs Cucumber and then creates the report
├── reports/               # Generated test reports (after running tests)
├── cucumber.js            # Cucumber configuration
├── playwright.config.ts   # Playwright configuration
└── tsconfig.json          # TypeScript configuration
```

## Setup

### 1. Install dependencies

```bash
npm install
```

### 2. Install Playwright browsers

```bash
npm run playwright:install
```

## Running Tests

| Command | Description |
|---|---|
| `npm test` | Run all Cucumber scenarios (headless) |
| `npm run test:headed` | Run with visible browser |
| `$env:PARALLEL='6'; npm test` | Run headless scenarios with six parallel workers |
| `$env:PARALLEL='6'; npm run test:headed` | Run headed scenarios with six parallel workers |
| `npm run test:tags -- "@smoke"` | Run scenarios tagged with `@smoke` |
| `npm run report` | Generate HTML report from last run |
| `npm run test:and:report` | Run tests and generate the report afterward |

The test runner generates the HTML report after Cucumber completes, including when scenarios fail. The Cucumber JSON output is written to `reports/cucumber-report.json`, and the HTML report is written to `reports/html-report/index.html`.

Each scenario creates a new browser context. Failed scenarios attach a screenshot to the Cucumber result, and the `After` hook waits 20 seconds before closing the page and context.

## Writing Tests

### 1. Create a feature file

Add `.feature` files under the appropriate project folder, for example `src/features/well365/`:

```gherkin
Feature: My Feature
  Scenario: My Scenario
    Given I navigate to the login page
    When I enter username "standard_user"
    And I enter password "secret_sauce"
    And I click the login button
    Then I should be redirected to the inventory page
```

### 2. Create step definitions

Add step definition files under `src/steps/`:

```typescript
import { Given, When, Then } from '@cucumber/cucumber';
import { PlaywrightWorld } from '../support/world';

Given('...', async function (this: PlaywrightWorld) {
  // use this.page for browser interactions
});
```

### 3. Create Page Objects

Add page classes under `src/pages/`:

```typescript
import { Page } from '@playwright/test';

export class MyPage {
  constructor(private readonly page: Page) {}

  async doSomething(): Promise<void> {
    await this.page.click('#selector');
  }
}
```

## Reports

After running tests, HTML reports are generated in `reports/html-report/index.html`.

Screenshots are automatically attached to the report on test failure.

## Importing Test Cases from Azure DevOps

Test Cases from an Azure DevOps Test Plan can be scaffolded into `.feature` files under `src/features/{app}/`.

### 1. Configure credentials

Copy `.env.example` to `.env` (git-ignored) and fill in `ADO_PAT` yourself in an editor. Do not paste it into a terminal command or a Claude chat. Also set `ADO_ORG`, `ADO_PROJECT`, `ADO_PLAN_ID` and `ADO_PLAN_NAME`: there are no built-in defaults, and every command refuses to start while one of them is missing.

Create the PAT at `https://dev.azure.com/{your-org}/_usersSettings/tokens` with **Test Management (Read)** and **Work Items (Read)** scopes. The test management commands below share the same `.env` file and need additional scopes for writes.

### 2. Run the import

```bash
npm run ado:import -- --app well365
```

This reads every suite in the configured Test Plan, pulls each Test Case's steps, and writes one `{suite-name}.ado-imported.feature` file per suite under `src/features/{app}/`. Generated scenarios are a starting point — review them, map the imported `Given/And/Then` text to real step definitions in `src/steps/`, and rename/tag scenarios per the project's [Gherkin conventions](.github/copilot-instructions.md).

## SM1 Aification: requirement analysis (Milestone 1)

`sm1:analyze` takes one Azure DevOps story and produces a read-only requirement analysis. It runs the authenticated Claude CLI headlessly. Claude reads Azure DevOps through the claude.ai **Azure DevOps Standard** connector, and TypeScript validates and renders the result. No Anthropic API key or ADO PAT is needed, and nothing is written to Azure DevOps. See [AGENTS.md](AGENTS.md) for the rules and [docs/ADO_MCP_CAPABILITIES.md](docs/ADO_MCP_CAPABILITIES.md) for the connector evidence.

### Prerequisites

1. The official Claude Code CLI is on `PATH`, and `claude auth status` reports `"loggedIn": true` with your organization's claude.ai login.
2. `claude mcp list` shows `claude.ai Azure DevOps Standard ... Connected`. If it shows "Needs authentication", authorize the connector in your claude.ai connector settings.
3. Your company has approved sending the story's requirement content to Claude and storing it locally (see AGENTS.md, "Artifacts and security").

### Run

```powershell
npm.cmd run sm1:analyze -- <storyId>
npm.cmd run sm1:analyze -- https://dev.azure.com/<ADO_ORG>/<ADO_PROJECT>/_workitems/edit/<storyId>
```

On macOS or Linux use `npm` instead of `npm.cmd`. Only a positive integer ID (in `ADO_PROJECT`) or a `https://dev.azure.com/<ADO_ORG>/<ADO_PROJECT>/_workitems/edit/<id>` URL for the configured organization and project is accepted. SM1 needs `ADO_ORG`, `ADO_PROJECT`, `ADO_PLAN_ID` and `ADO_PLAN_NAME` (environment or `.env`; it reads only those keys and `SM1_*` from the file) but never the PAT. The analysis session is told the organization, project, plan ID and exact plan name, and existing coverage comes only from that plan.

Exit codes: `0` complete, `3` analysis valid but retrieval incomplete, `2` analysis failed validation, `1` runtime failure, `64` bad input.

### Interactive fallback

In Claude Code (VS Code), run `/sm1-analyze <storyId>`. It uses the same skill file, [.claude/skills/sm1-analyze/SKILL.md](.claude/skills/sm1-analyze/SKILL.md), but skips the TypeScript validation and artifacts. Without the console command's session instructions the skill asks you for the organization, project, plan ID and exact plan name.

### How it works and permission scope

- The CLI spawns `claude.exe` directly with an argument array (never through a shell). It passes the skill body as the prompt, with the validated ID substituted.
- Session flags: `-p --output-format stream-json --setting-sources project --tools ToolSearch --permission-mode dontAsk --permission-prompts none --no-session-persistence --max-budget-usd <cap> --json-schema <analysis schema>`.
- **Allowed tools:** `ToolSearch`, plus the ADO `wit_work_item`, `testplan` and `search_workitem` read tools. Every write tool and every out-of-scope ADO tool is passed in `--disallowedTools`. The runner kills the session if a write-capable tool is offered, if the agent calls a tool outside the allowlist, or if the connector isn't connected at start.
- `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` are removed from the child environment, so the run can't silently switch to API billing.
- `MCP_CONNECTION_NONBLOCKING=0` is set for the child process only. Without it, claude.ai connectors load after the first headless turn has started.
- TypeScript builds the dossier from the **raw MCP tool results** in the transcript, not from the model's claims. It then validates the model's structured analysis against that dossier: every cited item, field and comment must have been retrieved, and every root acceptance-criteria scenario must be present.

### Configuration (optional, non-secret)

| Variable | Default | Meaning |
|---|---|---|
| `SM1_MODEL` | `opus` | Model alias passed to `--model` |
| `SM1_TIMEOUT_MS` | `900000` | Hard time limit; the process tree is killed on expiry |
| `SM1_MAX_BUDGET_USD` | `5` | `--max-budget-usd` cap for the session |
| `SM1_MAX_MCP_OUTPUT_TOKENS` | `100000` | Per-tool MCP output limit before results spill to a file |
| `SM1_MAX_DEPTH` / `SM1_MAX_WORK_ITEMS` / `SM1_MAX_SEARCH_CANDIDATES` | `2` / `100` / `30` | Traversal limits |
| `SM1_MAX_COMMENT_ITEMS` / `SM1_MAX_CANDIDATE_SUITES` / `SM1_MAX_EXISTING_CASES` | `10` / `2` / `50` | Retrieval limits |
| `SM1_ARTIFACT_ROOT` | `artifacts/sm1` | Must be inside the repository (git-ignored) |
| `SM1_CLAUDE_PATH` | resolved from `PATH` | Path to the `claude` executable (not a `.cmd` shim) |

### Artifacts

Each run writes to `artifacts/sm1/<storyId>/<runId>/`. The folder is git-ignored, and a run never overwrites an earlier one. Files are written atomically.

| File | Contents |
|---|---|
| `discovery.json` | Dossier: work item snapshots (raw and normalized description and AC, comments with display names only, test steps), relation edges with discovery paths, artifact links, plan and suites, existing coverage with test point IDs, tool-call log, warnings, completeness and omitted IDs |
| `analysis.json` | The agent's structured analysis, plus the validation result |
| `analysis.md` | The rendered report (the same one printed to the console) |
| `manifest.json` | Status, source revisions, runtime identity, exposed tools, denials, failure, completeness, file hashes |

## SM1 Aification: test case design (Milestone 2)

`sm1:generate` designs detailed test cases for one story, compares them with existing coverage and has them independently reviewed. It does **not** create anything in Azure DevOps and does **not** execute any test. Every case is a proposal with status `Not Executed`.

### Run

```powershell
npm.cmd run sm1:generate -- <storyId>   # fresh analysis, then test design and independent review
npm.cmd run sm1 -- <storyId>            # the same stages; also prints the full analysis report
```

Both commands accept the same story ID or URL as `sm1:analyze`. Today `sm1` runs every implemented stage (analysis, test design, review); later milestones will add stages to `sm1` only. `sm1:generate` prints a short analysis summary (the full one is in `analysis.md`), then every test case.

Exit codes: `0` complete, `3` incomplete (dossier incomplete, the review found major issues, or the review did not complete), `2` invalid (a design still failing validation after the repair attempts, or a stale analysis), `1` runtime failure, `64` bad input.

### Pipeline

1. **Fresh analysis.** This is the full `sm1:analyze` stage, with read-only ADO tools. Generation never reuses a dossier from an earlier run (`manifest.freshness.reusedCachedDossier` is always `false`). If the analysis failed or is invalid, or its root revision differs from the retrieved story revision (stale analysis), generation does not start.
2. **Source pack.** TypeScript builds it deterministically from the dossier. It holds the root story's original description, acceptance criteria and comments (with comment IDs; author names are left out), the deterministically extracted scenarios, every connected item's original text with its relationship path, existing test cases with their steps, the coverage targets (`SCN-nn`, `REQ-nnn`) and the validated analysis as secondary context. The analysis summary is not used as input. Oversized related-item bodies are dropped (most distant first) and declared; if the pack still does not fit, the run fails.
3. **Test design**, using [.claude/skills/sm1-generate/SKILL.md](.claude/skills/sm1-generate/SKILL.md). This runs in a headless session with **no tools and no MCP servers** (`--tools "" --strict-mcp-config`; the only tool is `StructuredOutput`). If the output fails validation, a bounded number of repair sessions (`SM1_MAX_REPAIR_ATTEMPTS`, default 1) receive the errors and the previous output. After that the run fails transparently and the invalid output is kept in `test-cases.json`. Runtime failures are never retried.
4. **Independent review**, using [.claude/skills/sm1-review/SKILL.md](.claude/skills/sm1-review/SKILL.md). This runs in a **fresh** tool-less session that receives the same source pack and the validated design. It looks for missing scenarios, unsupported expected results, duplicates, non-observable results, wrong dispositions and coverage, and gives an independent verdict per target. Findings are reported and are not applied automatically. Any `major` finding makes the run `incomplete` (human review required).

### What TypeScript validates

- **Identity.** The story ID and revision must match the dossier (stale input is rejected). Local IDs run `TC-001`…`TC-nnn` in order, up to `SM1_MAX_TEST_CASES`.
- **Traceability.** Every case links to existing `REQ`/`SCN` IDs. Every source reference names a retrieved work item, a field present on it, or a retrieved comment. Confirmed cases need at least one source.
- **Dispositions.**
  - `new` lists no existing IDs.
  - `reuse` and `extend` must name existing cases that were retrieved **with steps**, so the semantic comparison is possible.
  - `reuse` may omit steps; the existing steps are shown instead.
- **Coverage.** There is exactly one claim per target.
  - `covered` needs an unblocked, confirmed (not assumption-dependent) case.
  - Explicit scenarios may not be `uncovered`; they must be covered, partial or `blocked` with a reason.
  - An in-scope requirement left uncovered is reported as an explicit gap.
- **Quality.** Identical step lists are rejected as duplicates. Vague expected results ("works as expected") are flagged. E-mail addresses, SSN-like or phone numbers and credentials are rejected; sensitive test data must use a `<placeholder>`. Record identifiers copied from tickets are rejected unless `SM1_ALLOW_TICKET_VALUES=true`.
- **Review references.** Every case, target, existing case and source the reviewer cites must exist.

Passing validation does not prove that coverage is complete. That is why the independent review and a human review exist.

### Interactive fallback

Run `/sm1-analyze <storyId>` and then `/sm1-generate <storyId>` in the same Claude Code conversation. The generate skill re-checks the story revision before reusing the analysis. It finishes with a self-check that is labelled same-context, not independent. Nothing is validated by TypeScript in this mode.

### Configuration (optional, non-secret)

| Variable | Default | Meaning |
|---|---|---|
| `SM1_MAX_TEST_CASES` | `40` | Upper limit on generated cases |
| `SM1_MAX_REPAIR_ATTEMPTS` | `1` | Repair sessions after an invalid design (0 to 2) |
| `SM1_GENERATE_MAX_BUDGET_USD` / `SM1_REVIEW_MAX_BUDGET_USD` | `5` / `3` | `--max-budget-usd` per generation and review session |
| `SM1_MAX_OUTPUT_TOKENS` | `64000` | `CLAUDE_CODE_MAX_OUTPUT_TOKENS` for the tool-less sessions (the CLI caps it at the model's limit) |
| `SM1_MAX_SOURCE_FIELD_CHARS` / `SM1_MAX_SOURCE_PACK_CHARS` | `20000` / `400000` | Source-pack limits |
| `SM1_ALLOW_TICKET_VALUES` | `false` | Set to `true` only after approval. Allows record identifiers stated in tickets (visit, patient, chart IDs) to be copied into cases. When `false`, any 6+ digit number that is not a known work item, comment, plan, suite or test point ID is rejected, and a placeholder must be used |

`SM1_MODEL` and `SM1_TIMEOUT_MS` apply to every session.

### Artifacts

These are written to the same run folder, in addition to the analysis files:

| File | Contents |
|---|---|
| `test-cases.json` | Validated test design (or the last invalid output), every attempt with its issues |
| `test-cases.md` | Rendered cases (preconditions, data, numbered action and expected pairs, source links, feasibility, disposition), coverage matrix, review findings, validation and limitations. This is the same text printed to the console |
| `coverage.json` | One row per target: claimed status and reason, case links computed by TypeScript (confirmed, assumption, blocked), existing ADO cases, the reviewer's verdict and whether it agrees, and existing-case reuse |
| `review.json` | Independent review findings, verdicts, residual limitations and validation |
| `manifest.json` | `command`, status and reasons, freshness, per-stage runtime (every session), source-pack hash, total CLI-reported cost estimate, `adoWrites.attempted: 0`, `adoPublication`/`testExecution` `attempted: false`, file hashes |

### Tests

```powershell
npm.cmd run sm1:test     # unit tests with synthetic fixtures, a fake CLI process and an injected runtime
npm.cmd run typecheck
```

## Azure DevOps test management (Milestone 3A)

The commands below manage the test plan through the Azure DevOps REST API (version 7.1). The ADO MCP connector has no tool to create suites or add cases to suites. The commands can:

1. list the plan's suite hierarchy
2. create a static suite under an existing static suite
3. add existing Test Case work items to a static suite
4. list a case's test points
5. set **one** explicitly selected test point to Passed, Failed or Blocked

They are reusable TypeScript services ([src/utils/ado/testManagement.ts](src/utils/ado/testManagement.ts)) with a thin CLI ([src/utils/ado/testManagementCli.ts](src/utils/ado/testManagementCli.ts)) and an interactive Claude skill (`/ado-test-management`). They are independent of SM1: `sm1:*` commands never call them and never need a PAT.

### PAT and configuration

Put these in the git-ignored `.env` file. `.env.example` lists them with no credentials.

| Variable | Default | Meaning |
|---|---|---|
| `ADO_ORG` / `ADO_PROJECT` | none (required) | Organization and project. SM1 stories must be in this project |
| `ADO_PLAN_ID` | none (required) | Every command first checks that this plan's name exactly matches `ADO_PLAN_NAME` and refuses to continue otherwise |
| `ADO_PLAN_NAME` | none (required) | Exact expected plan name. Set it together with `ADO_PLAN_ID` |
| `ADO_PAT` | empty | Needed only for these commands. Read scopes: **Test Management (Read)** and **Work Items (Read)**. Writes also need **Test Management (Read & write)** |
| `ADO_ALLOW_WRITES` | `false` | Must be `true` (or `1`) before any `--apply` is accepted |

How the PAT is handled:
- It is read from `.env` into a private object. It is not copied into `process.env`, command lines, URLs, artifacts or logs.
- It is sent only in the `Authorization` header to `https://dev.azure.com`. Redirects are refused.
- Every error message and every CLI output (human or JSON) passes through a redactor.
- Claude child processes started by SM1 do not inherit `ADO_PAT`, `AZURE_DEVOPS_EXT_PAT`, `AZURE_DEVOPS_PAT`, `SYSTEM_ACCESSTOKEN` or any `*_PAT` variable. Since Milestone R.3 they receive only an explicit allowlist of operating system and Claude variables (see "Artifact compatibility and runtime isolation").
- `.claude/settings.json` denies Claude's `Read` tool on `.env` files.

### Commands

```powershell
npm.cmd run ado:list-suites  -- [--path "<root suite> > <child suite>"] [--json]
npm.cmd run ado:create-suite -- --parent <suiteId | "Full > Path"> --name "<name>" [--configurations 13,14] [--apply] [--json]
npm.cmd run ado:add-cases    -- --suite <suiteId | "Full > Path"> --cases <id,id> [--configurations 13] [--apply] [--json]
npm.cmd run ado:get-points   -- --suite <suiteId> --case <testCaseId> [--json]
npm.cmd run ado:update-outcome -- --suite <suiteId> --case <testCaseId> --outcome Passed|Failed|Blocked [--point <pointId> | --configuration <configId>] [--note "<reason>"] [--apply] [--json]
```

IDs in examples and documentation show the syntax only. They are not approval to change those resources.

> **Windows shells:** in PowerShell use `npm.cmd` as shown. In Git Bash use `npm run ...`, **not** `npm.cmd`. From Git Bash, `npm.cmd` goes through `cmd.exe`, which breaks quoted arguments with spaces and treats the `>` in a suite path as output redirection. Prefer numeric suite IDs over paths in scripts.

### Write controls

- **Dry run by default.** Without `--apply`, a command does every read and check, prints what it would change, and writes nothing.
- **A write needs both `ADO_ALLOW_WRITES=true` and `--apply`.** If either is missing, the command refuses before it sends any request (exit 5).
- **Writes are never retried.** Reads are retried only on network errors, timeouts, 429 and 5xx, with backoff. A write that fails ambiguously (network error, timeout, 5xx or an unreadable success body) is *reconciled*: the tool reads the current state to find out whether the write happened, and never re-sends it.
- **Every write is verified by reading it back.** Results are `created`, `added` or `updated` only when the read confirms them; otherwise they are `unverified` or `partial` (exit 6).
- **Suites:**
  - Creation needs an explicit parent, which must be a static suite in the plan.
  - If a static suite with the same name already exists under the parent, the result is `exists` and nothing is created. A same-named dynamic or requirement suite is reported as a conflict.
  - The new suite inherits the parent's configurations unless `--configurations` lists valid, active ones.
  - Plans are never created. Suites are never deleted, renamed, moved or converted.
- **Cases:**
  - Every ID must be a Test Case work item in this project. If any ID is invalid, the whole apply is rejected.
  - The target must be a static suite. Dynamic (query-based) and requirement suites are refused.
  - Cases that are already present are reported and not added again. Nothing is ever removed.
  - Configurations come from `--configurations`, otherwise from the suite's own or inherited defaults.
- **Outcomes:**
  - A Test Case ID is not a Test Point ID. If a case has more than one point in the suite, you must pass `--point` or `--configuration` (exit 3 otherwise).
  - Only one point is ever changed per command. A point that already has the requested outcome is reported as `unchanged`.
  - Outcomes must come from an explicit instruction by an authorized user or from verified execution evidence. They are never inferred.
  - Azure DevOps records each outcome change as an automatically created, completed test run with one result. The run has 0 duration and is attributed to the PAT owner, so it is visible in run history and reports (verified on 2026-12-03). This is not a substitute for a real execution run.

### Exit codes

| Code | Meaning |
|---|---|
| 0 | Success, including dry runs, `exists`, `nothing-to-do` and `unchanged` |
| 1 | Failure (network, server or unexpected error) |
| 2 | Invalid input, wrong plan, suite not found, unsupported suite type or invalid work item |
| 3 | Several test points match; select `--point` or `--configuration` |
| 4 | `ADO_PAT` missing, or authentication or authorization failed |
| 5 | Writes disabled (`ADO_ALLOW_WRITES` is not true) |
| 6 | Written but not verified (`unverified` or `partial`) |
| 64 | Usage error (unknown, missing or duplicate option) |

### Claude skill

Run `/ado-test-management <request>` in Claude Code (model invocation is disabled, so only you can start it). The skill ([.claude/skills/ado-test-management/SKILL.md](.claude/skills/ado-test-management/SKILL.md)) may only run the npm commands above:
- The read commands are pre-approved. Every write command prompts for your permission.
- It must preview a change, show it to you and get an explicit yes before it runs the same command with `--apply`.
- It reports only verified results and never re-runs a failed write.
- It never reads `.env` or the PAT, never changes `ADO_ALLOW_WRITES`, never sends REST requests itself and never infers outcomes.

### Tests

```powershell
npm.cmd run ado:test     # mocked REST: auth, missing PAT, disabled writes, plan/suite errors, pagination, duplicates,
                         # suite and work item types, configurations, ambiguous outcomes, timeouts, reconciliation, redaction
```

Live write validation must be done only with scratch resources that have been explicitly approved; see [docs/ADO_TEST_MANAGEMENT_LIVE_VALIDATION.md](docs/ADO_TEST_MANAGEMENT_LIVE_VALIDATION.md).

## SM1 Aification: review and publication (Milestone 3B)

After `sm1:generate`, a human reviews, corrects and approves the cases. Only then are the approved revisions published to Azure DevOps. Nothing in this flow reruns analysis or generation, executes cases or sets outcomes.

### Review workspace (`sm1:workspace`)

```powershell
npm.cmd run sm1:workspace -- list-runs <storyId>
npm.cmd run sm1:workspace -- init <storyId> --run <runId>
npm.cmd run sm1:workspace -- show <storyId> [--run <runId>] [--json]
npm.cmd run sm1:workspace -- ready <storyId> --case TC-001 --expected-case-revision 1 --expected-revision 3
npm.cmd run sm1:workspace -- approve <storyId> --case TC-001 --expected-case-revision 1 --expected-hash <contentHash> --expected-revision 4
```

Other commands: `edit --file <case.json>`, `add-case --file <case.json>`, `exclude --reason`, `restore`, `revoke --reason`, `resolve --finding <id> --kind <kind> --rationale`, `reassess --revision <liveRev> --rationale`, `review` (an additional AI review) and `audit`.

How the workspace behaves:
- **Separate copy.** The working copy lives in `artifacts/sm1/<story>/workspaces/<runId>/` (`workspace.json`, a hash-chained `audit.jsonl`, and `reviews/`). The original run artifacts are verified against their manifest hashes and are never modified.
- **Validated edits.** Every edit and manual case is validated with the Milestone 2 schema and reference rules. Coverage and duplicates are recomputed.
- **Concurrency.** Writes are atomic and locked. Each change needs the workspace revision (and the case revision) you last saw, so stale changes are rejected with exit 7.
- **States.** A case moves through `Draft`, `NeedsReview`, `ReadyForApproval`, `Approved`, `Excluded`, `Published` and `PublicationFailed`. An approval stores the case revision and content hash. Editing an approved case clears its approval.
- **Findings.**
  - An unresolved major finding blocks the cases it names.
  - A global finding blocks publication. This includes `WS-NO-REVIEW` when the review did not complete.
  - Resolutions are explicit. Each one records its kind, rationale, actor, workspace revision and case revisions. The kinds are `resolved-by-edit`, `dismissed`, `excluded-from-publication`, `pending-ai-review` (still blocking) and `accepted`. `accepted` is for global findings only and is open only to authorized reviewers.
  - `review` runs the isolated, tool-less reviewer on the stored dossier, without rediscovery. Its findings are added unresolved.

### Publication (`sm1:publish`)

```powershell
npm.cmd run sm1:publish -- <storyId> [--run <runId>] [--suite <id> | --new-suite "<name>" [--parent <id>]] [--configurations 1,2]   # preview (default)
npm.cmd run sm1:publish -- approve <storyId> --publication <id> --plan-sha <sha256> [--approve-suite-creation] [--approve-extend <adoIds>] [--approve-link <adoIds>]
npm.cmd run sm1:publish -- <storyId> --publication <id> --apply
npm.cmd run sm1:publish -- status <storyId> --publication <id>
```

1. **Preview (read only).** The preview writes `publications/<id>/publication-plan.json`. To build it, it:
   - verifies the configured plan, its live suite hierarchy and the live story revision;
   - resolves the destination: the application suite from the story's product, then a verified analysis suite candidate, a unique functional-area match, or a proposed new static suite;
   - inherits the suite's default configurations;
   - learns field values and the story relationship from existing cases (unobserved picklist values are never guessed). Every generated case is linked to the story: by the observed link type when it is clear, otherwise by `SM1_DEFAULT_LINK_TYPE` (`related` by default; also `parent`, `tests`, or `none` to block instead). The default never overrides clear evidence, and for tied evidence it is used only when it is one of the tied types;
   - decides an action for each approved case: create, reuse, extend (with a before and after step preview), already-published or adopt.

   Blockers make the plan unapprovable. They include a changed story without reassessment, unresolved findings, stale approvals, an invalid destination, an unknown link convention with `SM1_DEFAULT_LINK_TYPE=none` (or a default that conflicts with tied evidence), ambiguous markers, and nothing to publish.
2. **Approve.** The approval binds the plan file's SHA-256, and requires an authorized reviewer (`SM1_AUTHORIZED_REVIEWERS` must be set). Creating a suite, modifying existing cases (extend) and linking existing human-authored cases each need their own explicit approval.
3. **Apply.** Applying needs `ADO_ALLOW_WRITES=true`, `--apply` and a matching approval. It re-checks case revisions, findings, validation and the live story revision. Then it:
   - creates the suite only if needed (Milestone 3A service);
   - creates Test Cases and story links through the guarded MCP write session;
   - replaces the steps of approved extend targets only, guarded by `Test /rev`;
   - assigns cases to the suite and reads test points (Milestone 3A services);
   - verifies everything through REST (type, title, marker, step round-trip, relations).

   It writes `publication-results.json`, records every operation immediately in the story-level `ado-registry.json` and updates the workspace states. It never deletes anything.
4. **Resume.** After a partial failure, run a new preview. Completed cases are recognised through the registry (stable publication keys), through the `sm1-<story>-<hash>` marker tag on created cases, and through content hashes across runs. A case is never created twice, and titles alone are never trusted.

**Default story.** When the story argument is omitted, `sm1`, `sm1:analyze`, `sm1:generate`, `sm1:workspace` and `sm1:publish` use `ADO_STORY` from the environment or `.env`, and print which story that is. Only that variable is read from the file for this. A bare ID means `ADO_PROJECT`; a story URL must name `ADO_ORG` and `ADO_PROJECT`.

**Run selection.** An explicit `--run` always wins. Otherwise the tool uses the only run with approved cases, or the only valid generation run. It never picks the newest run on its own.

Exit codes: `0` ok, `1` failure, `2` invalid, `3` run selection required, `4` unauthorized or PAT/authentication problem, `5` writes disabled, `6` partially published, `7` stale, `8` blocked, `64` usage.

### Write enforcement at the operation boundary

MCP writes run in a dedicated headless Claude session, separate from the read-only and tool-less sessions. These controls apply:
- Only the needed write tools are exposed. Every other ADO tool is disallowed.
- The write tools are deliberately not pre-approved. Under `--permission-mode dontAsk` the CLI denies them unless the PreToolUse hook [src/gatekeeper/core/publish/guard/mcpWriteGuard.mjs](src/gatekeeper/core/publish/guard/mcpWriteGuard.mjs) returns `allow`. It does so only when the arguments exactly match an unused operation in an authorization file whose SHA-256 the parent process pins. The design fails closed: if the hook cannot run, the call is denied.
- Each operation can be used once. All decisions are logged to `guard-log.jsonl`.
- TypeScript compares the stream's tool calls with the approved operations, and verifies the effect of every write through REST. The model's own report is never trusted.
- The session never receives the PAT, and the hook environment carries only the authorization path and hash.

Settings: `SM1_AUTHORIZED_REVIEWERS` (comma-separated OS user names), `SM1_PUBLISH_MODEL` (`sonnet`), `SM1_PUBLISH_MAX_BUDGET_USD` (`2`), `SM1_PUBLISH_MAX_OPS_PER_SESSION` (`10`), `SM1_PUBLISH_SAMPLE_CASES` (`25`), `SM1_DEFAULT_LINK_TYPE` (`related`). The destination plan is the Milestone 3A configuration (`ADO_ORG`, `ADO_PROJECT`, `ADO_PLAN_ID`, `ADO_PLAN_NAME`).

The interactive skill is `/sm1-publish <storyId>` ([.claude/skills/sm1-publish/SKILL.md](.claude/skills/sm1-publish/SKILL.md)). Only its read commands are pre-approved, so every change and apply prompts for permission.

Tests: `npm.cmd run sm1:test` includes [src/gatekeeper/core/__tests__/publish.test.ts](src/gatekeeper/core/__tests__/publish.test.ts), which uses mocked REST, a fake MCP writer and the real guard script as a subprocess. Live checks are listed in [docs/ADO_TEST_MANAGEMENT_LIVE_VALIDATION.md](docs/ADO_TEST_MANAGEMENT_LIVE_VALIDATION.md), section 5.

## Gatekeeper Workspace (Milestone 3C)

Until Milestone R.1 this was called the SM1 QA Workspace. The header now shows **Gatekeeper Workspace** and, separately, **Project: SM1**.

A local web UI over the Milestone 1-3B services: open a story, review previous runs, run analysis and generation, edit and approve cases, resolve findings, check coverage, and preview and publish approved cases. The browser never sees a credential. Every rule (validation, approval, publication gating) stays in the existing TypeScript services; the UI only displays their results and calls them.

### Start and stop

```powershell
.\gatekeeper.cmd workspace      # or: npm.cmd run sm1:ui
```

- Builds the UI with Vite when `ui/` changed since the last build, then serves the UI and API from one process on `http://127.0.0.1:5174/`.
- The console prints a one-time sign-in link (`http://127.0.0.1:5174/auth?token=...`). Open it; it sets an HttpOnly session cookie. Other local pages and processes cannot use the server without it. Each start creates a new token.
- If the port is in use, the next ports are tried (up to 10). Set `GATEKEEPER_UI_PORT` (legacy: `SM1_UI_PORT`) to choose the port.
- Stop with **Ctrl+C**. Running Claude jobs are cancelled; a running publication stops before its next write phase, and confirmed ADO changes are kept and recorded. Press Ctrl+C again to force exit.
- `npm.cmd run sm1:ui:dev` serves the UI through Vite middleware with hot reload (development only; relaxed CSP). `npm.cmd run sm1:ui:build` only builds `ui/dist`.
- `--open` (`.\gatekeeper.cmd workspace --open`) also opens the sign-in link in the default browser (Windows); the link is printed either way.

The existing commands (`sm1:analyze`, `sm1:generate`, `sm1`, `sm1:workspace`, `sm1:publish`, `ado:*`) are unchanged and can be used alongside the UI; both use the same artifacts and locks.

### What the tabs do

| Tab | Purpose |
|---|---|
| Overview | Story information, application, functional area, state and revision, feature and epic; previous runs; progress, counts, CLI-reported usage and duration; errors and blockers. Opening a run never starts Claude. |
| Analyze | Source data (description, AC, scenarios, comments, feature, epic, related items, wider search, dependencies, existing cases; raw discovery JSON on request) beside the AI analysis (explicit, derived, assumed and unknown statements with source references). Retrieval limits, inaccessible items and unretrieved attachments. Clarifications. Start a new analysis. |
| Generate | Case table with search, filters, sorting and bulk selection; an editor for every field (steps can be added, deleted and reordered) with immediate server-side validation; manual cases; comparison with the original; exclude and restore; Save Draft, Approve, Revoke and Approve Selected Eligible. |
| Review & Approval | Global and case findings shown separately; resolve, dismiss, exclude or request an additional AI review, each with a recorded rationale. Approval status and history. |
| Coverage | Requirements and scenarios against generated, existing, approved and excluded cases; documented vs inferred basis; gaps. Recomputed after every change. |
| Publish | Destination (plan and application from configuration and story; existing static suite chosen from the live tree, or a proposed new suite; inherited or explicit configurations); a read-only preview with resolved IDs shown separately from names; plan approval; Publish Approved Cases with a typed confirmation; results with ADO IDs, points, verification, partial failures and retry. Read-only when `ADO_ALLOW_WRITES` is not `true`. |
| Execute | Execution planning and approval (Milestone 4B.1), and execution of approved plans in Microsoft Edge (Milestone 4B.2, below). |
| Results | Read-only execution outcomes, evidence, duration, usage, cleanup and blockers for the selected run, plus existing run and publication summaries. Outcomes are derived by the backend from stored evidence. The Azure DevOps result publication section (Milestone 4B.4, below) publishes the Passed and Failed outcomes of the selected attempt after a read-only preview and a typed confirmation. The QA report section (Milestone 5, below) generates and downloads the consolidated PDF of the selected run. No defect is created. |

Settings shows the startup-selected project, its registered-project list, applications, environment restrictions and synthetic/live-validation statuses, browser requirement, capability states, policy versions and configuration-presence booleans. Application URL values are never sent as project metadata. It also shows the organization, project, plan, integration status, whether writes are enabled, whether a PAT is configured (never its value), reviewer authorization, defaults and the artifact location. Credentials and security settings cannot be changed from the browser.

### Jobs

Analysis, generation, additional review and publication run as jobs with an ID, state (`queued`, `running`, `completed`, `incomplete`, `failed`, `cancelled`), stage, elapsed time and a sanitized log streamed with server-sent events. Only one job runs at a time; others wait in a queue, and a second job of the same kind for the same story is refused. Cancelling a Claude job terminates its session. An incomplete run (exit code 3) is a normal reviewable run.

### Security

- Binds to `127.0.0.1` only. Requests whose Host header is not the server's loopback address are refused (DNS-rebinding protection).
- HttpOnly, SameSite=Strict session cookie from the startup link; every state change also needs the same-origin `Origin` header and a CSRF header. No CORS.
- Strict Content-Security-Policy (`script-src 'self'`, no inline scripts), `nosniff`, frame denial, no referrer, `no-store`.
- No shell, filesystem, free-form Claude prompt or MCP endpoints. Every route validates its parameters (story, run, publication, case, finding and job IDs) and uses strict request schemas. Artifacts are reachable only through these routes; only the built UI is served statically.
- Ticket rich text is sent as normalized plain text and rendered as text; the UI never injects HTML. Raw discovery data is shown as JSON text.
- The PAT stays in the server process. Every JSON and event-stream response is scrubbed for the PAT and its encoded forms; job logs are sanitized. Claude child processes do not inherit it (since Milestone R.3 they receive an allowlisted environment only). Job stages come from a typed session descriptor set by the backend, never from prompt text.
- Writes keep every Milestone 3B control: authorized reviewer, plan approval by hash, separate approvals for extend, linking and suite creation, `ADO_ALLOW_WRITES=true` set by the user, and the guarded write session. `SM1_ALLOW_TICKET_VALUES` still governs ticket values in cases.

### Tests

- `npm.cmd run sm1:test` includes [src/gatekeeper/core/server/__tests__/server.test.ts](src/gatekeeper/core/server/__tests__/server.test.ts): API tests with an in-memory ADO fake, scripted fake Claude sessions and a fake writer.
- `npm.cmd run sm1:ui:test` runs the Playwright UI tests in [ui/e2e/](ui/e2e/) (config [playwright.ui.config.ts](playwright.ui.config.ts), Chromium) against [a synthetic fixture server](src/gatekeeper/core/server/__tests__/e2eFixtureServer.ts) with mocked ADO and Claude. They use no Claude subscription usage and perform no live ADO writes. The existing `playwright.config.ts` is unchanged.

## SM1 Aification: browser capability discovery (Milestone 4A)

`npm.cmd run sm1:browser-check` checks that the Claude CLI and Playwright MCP can open, authenticate, navigate and inspect Devtest Orion and Compass. It is a read-only check: it runs no ADO test cases and is not part of the `sm1` pipeline. The technical reference with the observed results is [projects/sm1/knowledge/playwright.md](projects/sm1/knowledge/playwright.md) (moved from `docs/playwright.md` in Milestone R.4).

- **Setup.** In `.env`, set `SM1_EXECUTION_ENV=devtest`, `DEVTEST_ORION`, `DEVTEST_COMPASS` and optionally `SSO_EMAIL`. The browser check ignores the QAstage keys; execution uses them (Milestone 4B.2). No new dependency is needed: it uses the cached `@playwright/mcp` version that `.vscode/mcp.json` already uses, pinned by `SM1_PLAYWRIGHT_MCP_VERSION` (default `0.0.86`).
- **Run.** A visible Microsoft Edge window opens with a dedicated profile under `%LOCALAPPDATA%\sm1-aification\playwright-profiles\`. When the console shows `ACTION`, complete the sign-in in that window. The configured SSO email is filled in; you enter the password and any MFA yourself. Do not close the window: the persistence checks restart it twice.
- **Phases.** Preflight, Playwright MCP, Connectivity, Orion (launch, authentication, a Claude discovery session), Compass (session reuse, authentication, a discovery session), session persistence, cleanup.
- **Statuses.** `PASS`, `FAIL`, `BLOCKED`, `SKIPPED`, `INFO`. The exit code is 0 when there are no FAIL or BLOCKED results, 1 when there are, 2 on an unexpected error and 3 on a configuration error. A separate first-time Compass sign-in after Orion is INFO, because no requirement says the apps must share a session. A sign-in that is not completed is BLOCKED.
- **Browser.** Always Microsoft Edge (`msedge`). There is no fallback to Chrome or Chromium: a missing Edge is BLOCKED, and `SM1_BROWSER_CHANNEL` set to anything other than `msedge` is a configuration error.
- **Artifacts.** `artifacts/playwright/devtest/<runId>/` holds `discovery.json`, `observations.md`, `console.log`, `tools.json`, `manifest.json`, and the guard logs under `sessions/`. All are sanitized; no snapshots, screenshots, cookies or personal data are kept.
- **Settings** (optional, non-secret):
  - `SM1_BROWSER_HEADLESS` (default `false`).
  - `SM1_BROWSER_TIMEOUT_MS` (default `60000`).
  - `SM1_BROWSER_AUTH_WAIT_MS` (default `300000`).
  - `SM1_BROWSER_PREFILL_SSO_EMAIL` (default `true`).
  - `SM1_BROWSER_MODEL` (default `sonnet`).
  - `SM1_BROWSER_MAX_BUDGET_USD`, per session (default `1.5`).
  - `SM1_BROWSER_MAX_TOOL_CALLS`, per session (default `40`).
  - `SM1_BROWSER_SESSION_TIMEOUT_MS`.
  - `SM1_BROWSER_PROFILE_DIR`, which must be outside the repository.
- **Tests.** [src/gatekeeper/core/__tests__/browser.test.ts](src/gatekeeper/core/__tests__/browser.test.ts), part of `sm1:test`, covers the configuration, guard, runtime profile, parsers, sanitizer and the orchestrator against a fake browser.

## SM1 Aification: execution planning and approval (Milestone 4B.1)

The Gatekeeper Workspace's **Execute** tab turns approved test case revisions into a reviewed execution plan. Milestone 4B.2 (below) executes approved plans. Planning and execution never create ADO test runs, change outcomes or create defects; publishing outcomes is a separate, confirmed step (Milestone 4B.4).

- **Generate Execution Plan** runs the `sm1-execution-plan` skill in an isolated, tool-less Claude CLI session (no browser, no ADO, no files). Its inputs are:
  - the approved revisions and their ADO test case and test point mappings;
  - the stored requirement dossier and the SM1 execution knowledge [projects/sm1/knowledge/playwright.md](projects/sm1/knowledge/playwright.md) (formerly `docs/playwright.md`);
  - the Page Object and step definition inventory, and the capability list.

  It does not rerun discovery or generation and never changes the test cases. It uses the analysis model, budget and timeout settings; there are no new settings.
- **Per case** the plan shows:
  - the application and area, preconditions, and required data with its source;
  - feasibility, with an explanation when not fully automatable;
  - actions with stable IDs and their kind (Navigation, Read, TransientInput, Create, Update, StateChange, Delete, Unknown), and assertions with their oracle;
  - write classification, risk, side effects, cleanup, data protection and approval status.

  The tab also shows counts for the whole plan.
- **Approvals.**
  - Everything starts Pending. Eligible read-only cases can be approved in bulk.
  - Write and cleanup actions need their own approval with their exact side effects, by an authorized reviewer. Delete actions are denied by default. A person must assess Unknown actions first.
  - An approval binds the entry, the test case revision, the environment, Microsoft Edge, the data policy version, the data scope, the actions and their side effects. Any change invalidates it.
  - Approvals can be revoked, and cases excluded or restored. Entries can be edited (as validated JSON) or regenerated.
- **Data protection.** Superseded by data policy 2 (Milestone 4B.2). Plans created under the 4B.1 rule are Blocked until you choose **Reassess data policy**.
- **Test data awaiting confirmation.** Supplied or proposed test data (for example a tester-owned URL with source `to-be-provided`) keeps its cases Blocked until a person confirms it is synthetic.
  - This section lists each such item with its cases. **Confirm as synthetic (N cases)** asks for your statement and confirms the item in every listed case in one plan revision.
  - Only authorized reviewers (`GATEKEEPER_AUTHORIZED_REVIEWERS`) can confirm data, here or in an entry edit.
  - Confirming invalidates those cases' approvals and approves nothing.
  - Credentials, employee information, ticket values and application records are never confirmed.
  - The planner's own blockers stay until you edit them out of the entry.
  - The plan still keeps only `<placeholders>`; give the real value when you start the attempt (Milestone 4B.2, below).
  - See [EXEC_DATA_CONFIRMATION_IMPLEMENTATION.md](docs/gatekeeper/EXEC_DATA_CONFIRMATION_IMPLEMENTATION.md).
- **Artifacts.** `artifacts/sm1/<story>/<run>/executions/<executionId>/` holds `execution-plan.json`, `execution-approvals.json`, `manifest.json`, `audit.jsonl`, `revisions/` and `planner/`. Earlier revisions and the approval history are kept.
- **Tests.**
  - [src/gatekeeper/core/__tests__/execution.test.ts](src/gatekeeper/core/__tests__/execution.test.ts)
  - the execution section of [server.test.ts](src/gatekeeper/core/server/__tests__/server.test.ts)
  - the Execute tab test in [ui/e2e/workspace.spec.ts](ui/e2e/workspace.spec.ts)

## SM1 Aification: AI-driven test execution (Milestone 4B.2)

Executes the approved cases of an approved execution plan in Microsoft Edge. Results are stored locally only; nothing is written to Azure DevOps.

- **Environments.**
  - Devtest is live-verified. QAstage is supported but not live-verified. Production is not supported.
  - Configured URLs (`DEVTEST_ORION`, `DEVTEST_COMPASS`, `QASTAGE_ORION`, `QASTAGE_COMPASS`) must be https with the exact approved host and application route.
  - Each environment has its own dedicated Edge profile, which is never cleared.
- **Data policy 2.**
  - The project owner confirmed that all patient and clinical data in Devtest and QAstage is synthetic, so Orion and Compass Search, Work Queue and My Activity are no longer blocked.
  - Employee credentials and personal information, tokens, cookies, passwords and the PAT are never sent to Claude or stored.
  - Ticket values still follow `SM1_ALLOW_TICKET_VALUES`.
  - Plans from Milestone 4B.1 must be reassessed, which invalidates their approvals. Approve again afterwards.
- **Start Execution** (Execute tab) is enabled only when the plan is valid, at least one case is approved and Edge is installed.
  - Cases run one at a time, each in a fresh browser-only Claude session behind the SM1 execution gateway. The gateway checks every browser operation against the approved actions.
  - If sign-in is needed, the run pauses. Complete SSO in the Edge window.
  - **Supplied test data.** When a runnable case has confirmed-synthetic data, an authorized reviewer can enter its value (an https URL on the environment's application, or a plain identifier) for that attempt only (enter it again for a retry).
    - The value is never stored in the plan.
    - The attempt, the Results tab and the PDF report show only a masked form; the attempt also records its SHA-256.
    - The session sees a `<supplied:NAME>` placeholder, which the gateway replaces.
    - Workspace only; `sm1:execute` does not accept values.
  - The tab shows live progress, sign-in messages, write indicators, assertions, evidence links and outcomes.
  - Runs can be cancelled (no rollback) and retried explicitly. Attempt history is kept.
- **Amendments.** If the agent needs an action outside the approved plan (an extra write, a different data scope, a destructive operation or an unexpected side effect), the case stays Blocked and an amendment is shown. Accept it (then approve the new action) or decline it.
- **Results tab** (read-only, apart from the result publication section described in Milestone 4B.4): outcome counts, steps, assertions, evidence, duration, usage, cleanup and blockers, with an outcome filter and case details. Outcomes are Passed, Failed, Blocked, NotAutomatable and NotExecuted. They are derived by the backend from stored evidence, not taken from the model. A Failed case records a failure observation; no defect is created.
- **CLI.** `npm.cmd run sm1:execute -- <storyId> [--run <runId>] [--execution <executionId>] [--cases TC-001,TC-002] [--retry X001] [--list]`. If several runs or plans are eligible, it lists them and asks you to choose.
  - Exit codes: 0 all executed cases passed; 1 infrastructure failure; 2 nothing valid to execute; 3 incomplete; 4 at least one case failed; 64 usage error or ambiguous selection.
  - Ctrl+C cancels safely; a second Ctrl+C stops the browser.
- **Writes.** Create, Update, StateChange and cleanup actions run only when an authorized reviewer approved them with their side effects. Delete stays denied by default. An uncertain write is never replayed and blocks dependent cases.
- **Budgets.** Each case uses the `SM1_BROWSER_*` budget, tool-call and timeout settings. The run is bounded by `SM1_MAX_BUDGET_USD` and `SM1_TIMEOUT_MS` (or the per-case values if larger). Sign-in waits do not count. There are no new settings.
- **Artifacts.** These are written next to the plan, under `executions/<executionId>/`:
  - `execution-results.json`, `evidence-index.json`, `evidence/`;
  - `execution-events.jsonl`, `execution-summary.md`, `logs/`;
  - `amendments.json`, `manifest.json` and `audit.jsonl`.

  Screenshots are also copied to `artifacts/playwright/<env>/<playwrightRunId>/`. All are git-ignored.
- **Tests.**
  - [src/gatekeeper/core/__tests__/engine.test.ts](src/gatekeeper/core/__tests__/engine.test.ts)
  - the execution sections of [execution.test.ts](src/gatekeeper/core/__tests__/execution.test.ts) and [server.test.ts](src/gatekeeper/core/server/__tests__/server.test.ts)
  - [ui/e2e/workspace.spec.ts](ui/e2e/workspace.spec.ts)

  All tests use fake Claude and a fake browser.

## Gatekeeper: Azure DevOps execution result publication (Milestone 4B.4)

The Results tab can publish one selected, **completed** attempt to the existing Azure DevOps test points of its cases. Mock-tested; the owner reports one live publication (RP-0001, attempt X002 of story 203219), recorded locally as complete and verified at publication time. Record: [docs/gatekeeper/4B_4_RESULT_PUBLICATION_IMPLEMENTATION.md](docs/gatekeeper/4B_4_RESULT_PUBLICATION_IMPLEMENTATION.md).

- **What is published:** Passed becomes Passed and Failed becomes Failed. Blocked, NotAutomatable and NotExecuted are skipped, and their points are not touched. Blocked is never published as Failed.
- **Mapping:** each result must map to exactly one ADO test case and one test point. The case must be recorded as published and verified in the publication registry for the configured plan. The suite, point and configuration are then confirmed by a live read. Anything missing or ambiguous is blocked, never guessed.
- **Preview:** **Preview ADO publication** reads ADO and writes nothing. It shows the current and proposed outcome of each point and is bound to a hash.
- **Publish:** needs an authorized reviewer (`SM1_AUTHORIZED_REVIEWERS`), `ADO_ALLOW_WRITES=true` (set by you; the UI cannot enable it), the unchanged preview and the attempt ID typed as confirmation. Each point is updated once through the Milestone 3A outcome update, never retried, and verified by reading it back. Azure DevOps creates a completed test run for each change, attributed to the PAT owner. That run is permanent.
- **Duplicates:** a verified operation is not repeated. An older attempt never overwrites the outcome a newer attempt already published, unless you tick the explicit override. The first failed or unverified write stops the remaining ones.
- **Records:** `executions/<executionId>/result-publications.json` (RP-0001, …), with audit entries and the manifest entry. `execution-results.json` is never changed. `gatekeeper doctor --artifacts` checks the records read-only.
- **Not included:** defect creation or search, evidence upload and a console command. The consolidated PDF report is Milestone 5 (below).
- **Tests:** [src/gatekeeper/core/__tests__/resultPublication.test.ts](src/gatekeeper/core/__tests__/resultPublication.test.ts), the 4B.4 section of [server.test.ts](src/gatekeeper/core/server/__tests__/server.test.ts) and the 4B.4 tests in [ui/e2e/workspace.spec.ts](ui/e2e/workspace.spec.ts). They use an in-memory ADO fake.

## Gatekeeper: consolidated QA report (PDF, Milestone 5)

One PDF per request, assembled deterministically from the stored records of **one** generation run, optionally with **one** execution plan and **one** selected attempt. No Claude session, Azure DevOps request or application browser is used, and nothing outside the run's `reports/` folder is written. Record: [docs/gatekeeper/M5_PDF_REPORTING_IMPLEMENTATION.md](docs/gatekeeper/M5_PDF_REPORTING_IMPLEMENTATION.md).

- **Workspace:** open the story and run, go to **Results**, and use **QA report (PDF)**. The scope starts as "generation run only". To include an execution, select the plan and attempt in **Execution results** above, then tick **Include execution plan …, attempt …**. **Generate QA report** stores the report and shows its filename and time. **Download PDF** downloads it, and every stored report of the run is listed with its own Download link.
- **Console:** `gatekeeper report <story> [--run R] [--execution E [--attempt X001]] [--json]`. `--run` is required when the story has several runs (the most recent is never chosen), `--execution` needs `--run`, and `--attempt` needs `--execution`. It prints the PDF and record paths relative to the repository, the page count and the SHA-256. Exit codes: 0 generated, 1 configuration or rendering failure, 2 missing or invalid selection, 64 usage or ambiguous selection.
- **Contents:** cover page with scope, summary counts and a deterministic assessment (no score); story and requirement analysis; recorded coverage (never recalculated); the frozen supplementary resource snapshot (references only); test design and every case; independent review findings with the human decisions; test case publications (preview, approved-unapplied and applied are distinguished); the selected attempt, its detailed results and evidence references, and the plan's attempt history (never added to the selected counts); ADO result publication as recorded at publication time; blockers and limitations; Claude CLI cost estimates; report provenance. Missing stages are labelled "Not performed", "Not available" or "Not selected", never shown as zero.
- **Privacy:** e-mail addresses, tokens, 32+ character hexadecimal strings, local paths and recorded test data values (except the story ID) are removed from all free text taken from records (structural hashes and IDs that Gatekeeper computes are shown as such), and reviewer and actor identities and ticket comments are omitted.
- **Output:** `<artifact root>/<story>/<run>/reports/Gatekeeper-<story>-<run6>[-<attempt>]-<yyyymmdd>-<hhmmss>.pdf` and its write-once provenance record `.json` (scope, source file hashes, PDF SHA-256, page count, section states). A second report in the same second gets a `-2` suffix; nothing is overwritten. A PDF that no longer matches its record is listed as invalid and never served. `gatekeeper doctor --artifacts` checks the records read-only.
- **Renderer:** the existing `@playwright/test` dependency's bundled Chromium headless shell (`page.pdf`, A4, offline, JavaScript disabled, all requests aborted); no new dependency. If the browser is missing, install it with `npx playwright install chromium`.
- **Tests:** [src/gatekeeper/core/__tests__/report.test.ts](src/gatekeeper/core/__tests__/report.test.ts), [src/gatekeeper/__tests__/report.test.ts](src/gatekeeper/__tests__/report.test.ts), the Milestone 5 section of [server.test.ts](src/gatekeeper/core/server/__tests__/server.test.ts) and the QA report test in [ui/e2e/workspace.spec.ts](ui/e2e/workspace.spec.ts).

