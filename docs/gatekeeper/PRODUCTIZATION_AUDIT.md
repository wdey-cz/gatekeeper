# Gatekeeper Productization Audit (Milestone R.0)

**Scope:** a repository audit and migration assessment only. No source, configuration, artifact, approval, profile or ADO state was changed. The only new files are this document and [migration-inventory.json](migration-inventory.json).

**Date:** 2026-12-08. **Inputs:** AGENTS.md, CLAUDE.md, README.md, package.json, tsconfig, the Playwright and Vite configurations, `.claude/` (settings and 7 skills), `.vscode/mcp.json`, `.env.example` (`.env` was not read), the docs, all of `src/sm1/`, `src/utils/ado/`, `ui/`, the legacy Page Objects and steps (feature files were not read), and read-only summaries of `artifacts/` (no artifact content is reproduced here).

Statements marked **(unverified)** are inferences that were not tested.

---

## 1. Executive summary

The migration is feasible without breaking existing behavior, provided four rules are kept:

1. **Freeze persisted identifiers.** A small set of SM1-named values is stored in artifacts, approvals or Azure DevOps and must never be renamed:
   - the ADO marker tag `sm1-<storyId>-<hash12>`;
   - the persisted `scope.executionEngine` enum literal, which contains `npm run sm1:execute`;
   - the `artifacts/sm1/` root;
   - the manifest command value `'sm1'`;
   - the persisted `Application` and `ExecutionEnvironment` enum values;
   - the `msedge` literal;
   - the Edge profile path under `%LOCALAPPDATA%\sm1-aification\`.

   Most of these can simply be reinterpreted as *project* identifiers ("sm1" is the project ID), so **no historical data migration is needed**.
2. **Add the new identity, don't replace the old.** The `gatekeeper` CLI, the `GATEKEEPER_*` variables and the Gatekeeper display name are added next to the legacy `sm1:*` scripts and `SM1_*` variables, through one dispatcher and one alias table.
3. **Keep security policy in reviewed code.** Allowed hosts, the synthetic-data declaration, the Edge requirement, the guard vocabularies and the approval rules must not move into freely editable JSON. A project profile may describe; only trusted code may authorize.
4. **Create a source checkpoint first.** Git metadata exists, but **only 29 legacy files are tracked**. All SM1 work (`src/sm1/`, `ui/`, `docs/`, `.claude/`, AGENTS.md, CLAUDE.md and others) is untracked, and 7 tracked files have uncommitted changes. Today there is no rollback point. This is the highest migration risk, and it is resolved by an owner action, not by code.

Inventory size:
- 149 text files scanned; 81 contain identifiers.
- 519 grouped entries with 838 occurrences:
  - CompatibilityIdentifier: 409 occurrences;
  - GenericFrameworkIdentifier: 330;
  - ProductIdentity: 84;
  - ProjectIdentity: 13;
  - IntegrationIdentifier: 2;
  - Unknown: 0.
- 3 stories and 234 files under `artifacts/sm1/` are historical.

**Recommended sequence (refined from the brief):**
- R.1 identity and unified CLI;
- R.2 configuration and environment aliases;
- R.3 historical-compatibility harness;
- R.4 project profile and SM1 extraction, including skills;
- R.5 optional namespace restructuring;
- R.6 project context in the Workspace;
- R.7 full validation.

The brief's R.3 (restructuring) and R.5 (compatibility) are swapped. Compatibility tests must exist before schemas change, and moving files before the SM1 extraction would move them twice (section 20).

---

## 2. Current architecture

A single local TypeScript repository (CommonJS, `tsx` at runtime, no build step for the backend). In outline:

```text
playwright-test-automation/
  src/sm1/                 SM1 Aification framework (about 13,200 lines excluding tests)
    cli.ts, input.ts, config.ts        analyze / generate / sm1 commands, story input, configuration
    ado/ (harvest, html, steps)        requirement discovery from Claude ADO MCP tool output
    analyze.ts, prompt.ts, schemas/    analysis session, prompts, Zod schemas
    generate/, pipeline.ts, validation/, output/   test design, independent review, rendering
    publish/                           review workspace, approvals, publication plan, guarded MCP writes, registry, CLI
    execution/                         execution planning (4B.1), engine, results, CLI (4B.2)
    browser/                           Playwright MCP server/client, environment policy, gateway, guard, sign-in, browser check
    runtime/                           Claude CLI runner, tool profiles, stream parsing, PAT stripping
    server/                            Express backend of the QA Workspace (routes, security, jobs, views)
  src/utils/ado/           REST client, test management services and CLI (ado:*), legacy importer
  src/pages, src/steps, src/support, src/features   legacy Playwright + Cucumber automation
  ui/                      React + Vite QA Workspace (e2e tests in ui/e2e)
  .claude/skills/          7 skills (ado-test-management, sm1-analyze, sm1-generate, sm1-review, sm1-publish, sm1-execution-plan, sm1-execute)
  docs/                    ADO capability record, live validation record, playwright.md (SM1 application observations)
  artifacts/               git-ignored: sm1/<story>/... and playwright/<env>/...
```

**Runtime isolation, which must be preserved:**

| Session | Tool profile | Tools |
|---|---|---|
| Analysis | `ado-read` | ToolSearch plus three read tools of the claude.ai ADO connector; every write tool and out-of-scope tool is disallowed |
| Generation, review, execution planning | `none` | Tool-less |
| Publication | `ado-publish` | The exact write tools, not pre-approved, gated by a hash-pinned PreToolUse guard (`publish/guard/mcpWriteGuard.mjs`) |
| Discovery and execution | `browser` | `--strict-mcp-config` with only the local Playwright server, or the SM1 execution gateway registered as `playwright`, plus the PreToolUse guard (`browser/guard/browserGuard.ts`) |

Every Claude child process has the PAT and token variables stripped (`runtime/claude.ts`, `STRIPPED_ENV` plus the pattern `(^|_)PAT$`).

**Entry points:** 12 npm scripts named `sm1*`, 7 named `ado:*`, and the legacy `test*` scripts. Each CLI module resolves the repository root from `process.cwd()`. The exception is `server/main.ts`, which uses `__dirname`.

---

## 3. Current implementation baseline

**Automated regression results (2026-12-08, this audit).** These commands are local and do not touch live systems. They were run through Git Bash with `npm run`, which is how AGENTS.md says agents must call them.

| Check | Result |
|---|---|
| `typecheck` (backend and UI) | passing (exit 0) |
| `sm1:test` | **214/214** passed |
| `ado:test` | **35/35** passed |
| `sm1:ui:test` | **10/10** passed (headless Chromium against the synthetic fixture server) |

**Capability status:**

| Capability | Status |
|---|---|
| ADO requirement discovery and analysis (M1) | Implemented, live-verified earlier |
| Test generation and independent review (M2) | Implemented, live-verified earlier |
| ADO test management utility (M3A) | Implemented; live writes verified against the sandbox plan only |
| Human review, approval and publication (M3B) | Implemented; live publication to the sandbox plan |
| QA Workspace (M3C) | Implemented |
| Playwright MCP capability discovery (M4A) | Implemented; live-verified on Devtest with Edge |
| Execution planning and approvals (M4B.1) | Implemented, mock-tested |
| Guarded AI execution, results and Results tab (M4B.2) | Implemented, mock-tested; **live execution not performed** (no approved case or plan) |
| Defect intelligence, ADO result publication, PDF report | **Not implemented** |

**Repository state:**
- **Git:** `.git` exists, on branch `master`, with 18 commits. The last commit is dated 2026-08-27.
- **Remote:** `origin` points to an Azure DevOps Git repository. The URL contains a user-info component, which was not printed (see section 17).
- **Tracked files:** 29.
- **Uncommitted changes:**
  - 7 tracked files modified: `.env.example`, `.gitignore`, `README.md`, `package.json`, `package-lock.json`, `NavigatorPage.ts` and `adoClient.ts`;
  - 12 untracked top-level entries, including `src/sm1/`, `ui/`, `docs/`, `.claude/`, AGENTS.md, CLAUDE.md, INITIAL_DEV_INSTRUCTIONS.md, `playwright.ui.config.ts` and `src/utils/ado/testManagement*.ts`.

---

## 4. Repository inventory

**Method.** A read-only TypeScript scan, kept in the session scratchpad and not added to the repository. It matched identifier-like tokens containing `sm1` or `aification` in any case.
- **Scanned:** `.ts`, `.tsx`, `.mts`, `.mjs`, `.js`, `.cjs`, `.json`, `.md`, `.html`, `.css`, `.yml`, `.gitignore` and `.env.example`.
- **Excluded:**
  - `node_modules`, `.git`, `reports`, `test-results`, `dist` and `package-lock.json`;
  - `.env` and other secret env files (never read), `*.feature` (they contain plaintext passwords; never read) and `.claude/settings.local.json`;
  - `artifacts/`, which is summarised separately as counts only.

Every entry in the JSON has a file, identifier, line numbers, classification, component, proposed action, compatibility requirement, risk and explanation.

| Area | Files with identifiers | Occurrences |
|---|---|---|
| `src/sm1/` source | 40 | 290 |
| `src/sm1/` tests | 12 | 173 |
| Root markdown (README, AGENTS, CLAUDE, INITIAL_DEV_INSTRUCTIONS) | 4 | 201 |
| Root configuration (`package.json`, `.env.example`, `.gitignore`, `playwright.ui.config.ts`) | 4 | 61 |
| `.claude/skills/` | 7 | 55 |
| `docs/` | 3 | 34 |
| `ui/` source | 8 | 16 |
| `ui/e2e` | 1 | 2 |
| Other `src/` (`utils/ado`) | 2 | 6 |

**Distinct identifier families:**

| Family | Examples | Where |
|---|---|---|
| npm scripts | `sm1`, `sm1:analyze`, `sm1:generate`, `sm1:workspace`, `sm1:publish`, `sm1:test`, `sm1:ui`, `sm1:ui:dev`, `sm1:ui:build`, `sm1:ui:test`, `sm1:browser-check`, `sm1:execute` | package.json, docs, skills (allowed-tools), CLI usage text |
| Environment variables | 45 `SM1_*` names (section 11) | `config.ts`, `browser/config.ts`, `server/main.ts`, guards, tests, `.env.example` |
| Skills | `sm1-analyze`, `sm1-generate`, `sm1-review`, `sm1-publish`, `sm1-execution-plan`, `sm1-execute`, plus `/sm1-analyze` and `/sm1-generate` slash commands | `.claude/skills/`, `config.ts` skill paths, docs |
| TypeScript API | `Sm1Config`, `loadSm1Config`, `sm1EnvSources`, `sm1Config` | about 40 files |
| Gateway protocol | `sm1ActionId` (51 occurrences), `[SM1 evidence EV-…]` marker | gateway, guard, execution prompt, skill, tests |
| Prompt delimiters | `<<<SM1_<LABEL>_BEGIN>>>` and `<<<SM1_<LABEL>_END>>>`, `<<<SM1_` | `prompt.ts`, `execution/prompt.ts`, `publish/mcpWriter.ts` |
| Server | cookie `sm1_session`, header `x-sm1-csrf`, "SM1 QA Workspace" | `server/security.ts`, `main.ts`, `ui/index.html`, `App.tsx` |
| Paths | `src/sm1/…` (UI imports schema types from `../../src/sm1/…`), `artifacts/sm1`, `reports/sm1-ui-html`, `test-results/sm1-ui`, temp prefixes `sm1-*-` | many |
| Persisted or external | ADO marker `sm1-<storyId>-<hash12>`, ADO description text "Created by SM1 from story …", `EXECUTION_ENGINE` literal, profile root `sm1-aification` | `publish/adoFormat.ts`, `execution/schema.ts`, `browser/config.ts` |

**Historical artifacts (counts only):**
- `artifacts/sm1/`: 3 stories and 234 files. They include:
  - run artifacts (analysis, discovery, test-cases, coverage, review, manifest);
  - 7 review workspaces with hash-chained `audit.jsonl`;
  - 15 publication plans with approvals and results, and 2 ADO registries;
  - 2 execution plans with revisions and approvals.

  Files containing "sm1": all `analysis.md`, `test-cases.md`, `publication-plan.json` and `workspace.json`, and some manifests and registries.
- `artifacts/playwright/`: 13 files from the 4A run.

**External state outside the repository** (paths only; no contents were inspected):
- `%LOCALAPPDATA%\sm1-aification\playwright-profiles\devtest-msedge`: the authenticated Devtest Edge profile.
- `devtest-chrome` with a stale `devtest-chrome.lock`: left over from 4A.
- No QAstage profile exists yet.

---

## 5. Identifier classification

| Classification | Entries / occurrences | What it covers | Rule |
|---|---|---|---|
| ProductIdentity | 55 / 84 | "SM1 Aification", "SM1 QA Workspace", agent role text ("You are the SM1 …"), runtime messages, headings and prose | Becomes Gatekeeper. Display only, with no persisted meaning. Some prose is ambiguous between framework and project and is flagged for manual review in the JSON. |
| ProjectIdentity | 13 / 13 | SM1 references next to Orion, Compass, Devtest, QAstage, Edge or the production ban (for example `environments.ts:137`, `service.ts:730`, `ExecuteTab.tsx:49`) | Stays SM1. |
| GenericFrameworkIdentifier | 196 / 330 | `src/sm1/` paths and imports, `Sm1Config`, skill directories, `sm1ActionId`, delimiters, guard handoff variables, cookie and CSRF names, temp prefixes, test fixture text | Candidates for internal migration. Many are wire-level, such as the guard variables, `sm1ActionId` and the delimiters, and need atomic changes. |
| IntegrationIdentifier | 2 / 2 | ADO marker tag `sm1-${storyId}-…` and the ADO description provenance text (both in `publish/adoFormat.ts`) | Stored in Azure DevOps. Never changed for SM1. |
| CompatibilityIdentifier | 253 / 409 | `sm1*` npm scripts (also in skill `allowed-tools`), `SM1_*` variables, slash commands, `artifacts/sm1`, `sm1-aification`, the `EXECUTION_ENGINE` literal, the `'sm1'` pipeline command | Keep working, behind aliases. |
| HistoricalIdentifier | the whole `artifacts/` tree (summarised, not itemized), plus the leftover Chrome profile | — | Never rewritten. |
| Unknown | 0 | — | After rule refinement every match had a rule. The rules are heuristics: about 40 prose lines classified ProductIdentity carry a "check manually" note. |

**Identifiers owned by external systems are out of scope for renaming:**
- the `mcp__claude_ai_Azure_DevOps_Standard__*` tool names;
- `ADO_*`, ADO field reference names (`System.*`, `Microsoft.VSTS.*`, `Custom.Product`, `Custom.FunctionalArea`, `Custom.TestCaseCategory`) and link types;
- `@playwright/mcp` and its `browser_*` tools;
- the `msedge` channel;
- Claude CLI flags and `CLAUDE_*` variables.

---

## 6. Reusable framework components

"Keep" means the component can stay as it is through R.1–R.3. "Extract" means a project-specific value must move to the SM1 profile or policy.

| Component | Responsibility | Dependencies | SM1-specific assumptions | Assessment | Regression risk |
|---|---|---|---|---|---|
| Requirement discovery (`ado/harvest.ts`) | Builds the dossier from ADO MCP tool output | ADO connector tool names, `AdoTarget` | Reads `Custom.Product` and `Custom.FunctionalArea` (organization process fields) | Keep. Extract a field map in R.4. No new interface. | Dossier schema and hashes. Tests: `harvest-validate.test.ts`. |
| Requirement analysis (`analyze.ts`, `prompt.ts`, `schemas/analysis.ts`, skill `sm1-analyze`) | Read-only analysis session | `runtime/claude.ts`, skill file | The skill names Orion/Compass product verification and the "application suite named after the product" convention | Keep code. Skill becomes generic plus injected project knowledge (R.4). | Prompt changes alter model behavior. Needs a live read-only smoke run (owner approved). |
| Test generation and review (`generate/`, `pipeline.ts`, `validation/`, skills `sm1-generate`, `sm1-review`) | Design, repair, independent review | Same | Product/module field values; `SM1_ALLOW_TICKET_VALUES` | Keep. Skills as above. | Schema validation tests (`generate.test.ts`). |
| ADO repository management (`src/utils/ado/`) | REST client, suites, membership, points, outcomes | `ADO_*`, PAT | None (target is environment-only) | Keep unchanged. Already generic. | `ado:test`. |
| Test case publication (`publish/plan`, `execute`, `mcpWriter`, `conventions`, `destination`, `registry`, `adoFormat`) | Read-only plan, guarded writes, verification, resume | 3A services, guard, registry | Marker prefix `sm1-`; description text "Created by SM1"; convention field list includes the `Custom.*` fields; default link type; destination resolves the application suite from the case product name | Keep. Freeze marker and description text for SM1. Field list into the profile (R.4). | **High.** A marker change causes duplicate publication. Tests: `publish.test.ts`. |
| Approval services (`publish/workspace.ts`, `store.ts`, `runs.ts`; `execution/derive.ts` bindings) | Revisions, content hashes, approvals, audit chain | `store.ts` canonical JSON hashing | None in hashes. Bindings contain story, run, revisions, hashes, environment, browser and data policy version, but no product or project name. | Keep. Add projectId only additively (section 14). | **High** if binding fields change. |
| Execution planning (`execution/schema`, `derive`, `service`, `knowledge`, `prompt`) | Tool-less planner, deterministic derivation, approvals, amendments | `browser/environments.ts`, `docs/playwright.md` (hashed into plan provenance), Page Object inventory | `Application` enum `orion/compass/other/unknown`; `ExecutionEnvironment` enum `devtest/qastage`; product→application regex; Orion/Compass knowledge; `PATIENT_CONTEXT` vocabulary; `src/pages` and `src/steps` inventory roots | Extract in R.4. Persisted enum values must remain parseable; the enums become "project-declared values", validated per project. | **High.** Strict Zod parsing of stored plans. |
| Browser discovery (`browser/check.ts`, `agent.ts`, `prompts.ts`, `report.ts`) | 4A capability check | MCP server and client, auth | Phases hard-wired as Orion then Compass; `SHARED_SIGN_IN_REQUIRED`; Devtest only | Keep as an SM1-shaped check. Parameterize by application list in R.4 if a second project needs it. | Live check needs Edge and the owner. |
| Browser gateway (`browser/gateway.ts`) | Operation-boundary enforcement, evidence | Environment policy, guard `SESSION_CONTROL` | `SyntheticEnvironment.appHosts` is a `Record<'orion' \| 'compass', …>`. Control vocabularies are generic but were tuned on SM1 apps. | Keep. Generalize the `AppKey` record to a map in R.4, without changing the checks. | **High.** Security boundary. Tests: `engine.test.ts`. |
| Browser guard (`browser/guard/browserGuard.ts`) | PreToolUse allow/deny, hash-pinned policy | `SM1_BROWSER_GUARD_POLICY`, `SM1_BROWSER_GUARD_SHA256` | Policy built from SM1 hosts | Keep. Generic. | **High.** |
| Execution engine (`execution/engine.ts`, `cli.ts`) | Readiness, attempts, sessions, artifacts | Gateway, MCP server, plan service | App targets are typed `bcfg.orion` and `bcfg.compass` | Keep. Map-based app targets in R.4. | Medium. Engine tests. |
| Result determination (`execution/results.ts`) | Trusted outcome derivation | Evidence index | None | Keep unchanged. | Low. |
| Evidence collection (gateway plus engine) | Sanitized evidence by ID | Scrubber | SSO account literal scrubbing | Keep unchanged. | Medium (leak prevention). |
| Artifact storage (`publish/store.ts`, `output/artifacts.ts`) | Atomic writes, locks, manifests, hash chains | Node fs | Default root `artifacts/sm1` (`SM1_ARTIFACT_ROOT`) | Keep. Root becomes `artifacts/<projectId>` with `sm1` unchanged. | High if paths change. |
| Server services (`server/*`) | Routes, security, jobs, views | All services | Branding; `browserInfo` returns `orionHost`/`compassHost`; job stage detected by regex on prompt text ("SM1 execution planner", "SM1 test execution agent") | Keep routes. Brand in R.1. Replace the prompt-text regex with an explicit stage label before any prompt rewording. Per-app host map in R.4/R.6. | Medium. `server.test.ts`. |
| UI components (`ui/src`) | Tabs: story, review, publish, execute, results, settings | `ui/src/api.ts` (imports types from `src/sm1`) | Brand; `SM1_*` variable names in help text; Orion/Compass host display in the Execute tab | Brand in R.1. Labels from the server in R.6. | Low–medium. `sm1:ui:test`. |
| Job management (`server/jobs.ts`) | Single-runner queue, cancellation, log sanitization | — | None | Keep unchanged. | Low. |
| Configuration (`config.ts`, `browser/config.ts`, `utils/ado/testManagementConfig.ts`, `server/main.ts`) | Three `.env` readers | dotenv | `sm1EnvSources` keeps keys by prefix `SM1_`, so a `GATEKEEPER_*` key would be dropped; `browserEnvSources` uses an explicit allowlist; `readEnvSources` reads everything (used for ADO, `SM1_UI_PORT` and `ADO_STORY`) | One alias resolver used by all three (R.2). | High (permission-relevant settings). |
| Application knowledge (`execution/knowledge.ts`, `docs/playwright.md`) | Planner and execution inputs | — | Entirely SM1 | Move to `projects/sm1/knowledge/` (R.4). The path is configured, and the hash is recorded per plan as provenance only. | Low for old plans; new plans record the new path. |
| Authentication handling (`browser/auth.ts`, `mcpServer.ts` profile lock) | Sign-in checkpoint, SSO email pre-fill, profile lock | Environment policy IdP hosts, `SSO_EMAIL` | IdP host list per environment; profile path naming | Keep. IdP hosts stay in trusted policy. | High (lost authentication). |
| Legacy Page Objects and Cucumber (`src/pages`, `src/steps`, `src/support`, `src/features`) | Existing automation | Playwright, Cucumber | `NavigatorPage` defaults to a QAstage URL; `actions.ts` uses `ENV`; feature files contain plaintext passwords (pre-existing) | **Leave unchanged.** It is SM1 project automation, not framework code. | Low if untouched. |

**Not worth abstracting:**
- the job queue, results derivation, the artifact store, the ADO REST utility and the Claude runtime are already project-neutral apart from their names;
- a multi-provider abstraction over Claude, ADO or Playwright solves no current dependency.

---

## 7. SM1-specific components and dependencies

The following are genuinely SM1, not framework:
- **Environment and data policy:** `src/sm1/browser/environments.ts`, with exact hosts `devtest.cozeva.com` and `qastage.cozeva.com`, the `/orion` and `/compass` route prefixes, identity-provider hosts, `liveValidated` flags, `DATA_POLICY` version 2 and the owner's synthetic-data confirmation.
- **Application knowledge:** `execution/knowledge.ts` (Orion and Compass observations, unsafe controls, sensitive views, `PATIENT_CONTEXT`) and `docs/playwright.md` (4A results; a hashed planning input).
- **Application URL variables:** `DEVTEST_ORION`, `DEVTEST_COMPASS`, `QASTAGE_ORION`, `QASTAGE_COMPASS`.
- **Edge requirement:** `BROWSER_CHANNEL = 'msedge'` and `BrowserChannel = z.literal('msedge')`, persisted in plans and bound into approvals.
- **ADO process fields:** `Custom.Product`, `Custom.FunctionalArea`, `Custom.TestCaseCategory`, and the suite convention "application suite named after the product".
- **Skill content:** product verification in `sm1-analyze`; the application enum and Compass POST behavior in `sm1-execution-plan`; Orion/Compass mentions in `sm1-generate` and `sm1-execute`.
- **Legacy automation:** the Orion, Compass and Well365 Page Objects, steps and features.
- **Browser check:** `browser/check.ts`, with Orion and Compass phases.

---

## 8. Hard-coded project configuration inventory

The JSON section `projectConfiguration` lists 24 locations with line numbers. They split into descriptive values and security policy.

**Descriptive values** (can live in a validated project profile):
- application keys, labels, landing routes and product-name aliases;
- `liveValidated` status;
- URL variable *names*;
- the ADO field map and suite conventions;
- the default link type (still overridable by the environment);
- Page Object and step inventory roots;
- application knowledge and observations;
- prompts' project paragraphs;
- test data conventions (placeholders unless `SM1_ALLOW_TICKET_VALUES`);
- the defect conventions, which don't exist yet.

**Security policy** (must stay in trusted, reviewed TypeScript):
- exact application hosts and route prefixes;
- identity-provider hosts;
- the synthetic-data declaration and data policy version;
- the production ban;
- the Edge requirement;
- guard rules (session controls, navigation keys, snapshot depth, call budgets);
- gateway control-effect vocabularies;
- write and delete approval requirements and the authorized-reviewer requirement;
- PAT stripping;
- withheld tools.

**Trusted validation mechanism (recommendation).**
- `projects/sm1/project.json` (descriptive, Zod-validated) names a policy ID such as `"policy": "sm1@2"`.
- Policies live in code, in a registry such as `src/projects/policies.ts` exporting `TRUSTED_POLICIES = { 'sm1@2': SM1_POLICY }`. Adding or changing one is a code change that is reviewed and tested.
- At load time the profile may only *reference* environments and applications that the policy defines. Hosts are taken from the policy, never from JSON. Configured URLs are still validated against the policy hosts, as `validateAppUrl` does today.
- A profile may *narrow* but never widen. It may add destructive or persistent control words, lower budgets or exclude environments. It may not add hosts, declare data synthetic, disable guards or relax approvals.
- The policy version stays part of every approval binding (it already is, as `dataPolicyVersion`). A policy change therefore invalidates approvals through the existing mechanism.
- Optionally, `projects/sm1/profile.lock.json` records the SHA-256 of the descriptive files. A mismatch is reported by `gatekeeper doctor` and shown in the Workspace. This is a detection aid, not an authorization mechanism.

---

## 9. Target architecture recommendation

This is the lowest-risk structure that still separates framework from project. It avoids churn that buys nothing.

```text
playwright-test-automation/              (folder and package name unchanged; see decision D3)
  bin/gatekeeper.cjs                     new: registers tsx, calls the dispatcher
  gatekeeper.cmd                         new: repository-local Windows wrapper
  src/
    gatekeeper/                          new, small: identity, dispatcher, env alias table, project loader, doctor
    sm1/                                 existing framework code stays here through R.4 (optional rename in R.5)
    projects/
      policies.ts                        new: trusted policy registry (code)
      sm1/policy.ts                      new: SM1 hosts, IdPs, synthetic declaration, Edge rule (moved from browser/environments.ts)
    utils/ado/                           unchanged
    pages/ steps/ support/ features/     unchanged (SM1 legacy automation)
  projects/
    sm1/
      project.json                       descriptive: id, name, applications, environments (keys, URL variable names), ADO field map, policy reference
      knowledge/                         Orion/Compass knowledge (from knowledge.ts) and playwright.md (from docs/)
  ui/                                    unchanged structure
  artifacts/sm1/                         unchanged; read as artifacts/<projectId>/ for projectId "sm1"
  .claude/skills/                        generic gatekeeper-* skills added in R.4; sm1-* kept until callers switch
  docs/gatekeeper/                       this audit and later migration records
```

**Valuable relocations:**
- the SM1 policy and knowledge, out of framework modules (real separation);
- the dispatcher and alias table (new code; nothing moves).

**Unnecessary or deferred:**
- splitting `src/sm1/` into `core/`, `cli/`, `integrations/` and `server/` packages. The internal layering (ado, runtime, browser, publish, execution, server) already exists. A full move touches every import, the UI type imports, the guard `__dirname` paths and every test, without removing any dependency.
- If a namespace rename is still wanted, R.5 renames only `src/sm1` to `src/gatekeeper/core`, mechanically, in one change.
- Moving `artifacts/` (not needed) and moving browser profiles (forbidden).

---

## 10. CLI implementation recommendation

**Findings:**

| Item | Finding |
|---|---|
| Existing handlers | `sm1/cli.ts` (analyze/generate/sm1; **auto-runs `main()` on import**); `publish/cli.ts` (`runWorkspaceCli`, `runPublishCli`, guarded by `require.main`); `browser/cli.ts` (**auto-runs on import**); `execution/cli.ts` (`executeCli`, guarded); `utils/ado/testManagementCli.ts` (guarded); `server/main.ts` (**auto-runs**); `importTestCases.ts` (**auto-runs**) |
| Argument parsing | Hand-written per CLI, with no shared parser. Story input is shared (`input.ts`, `ADO_STORY` fallback). |
| Exit codes | They differ per command and must be preserved:<br>- analyze/generate: 0, 1, 2, 3, 64<br>- workspace/publish: 0, 1, 2, 3 selection, 4 auth, 5 writes disabled, 6 partial, 7 stale, 8 blocked, 64<br>- browser-check: 0, 1, 2, 3, 130 on interrupt<br>- execute: 0, 1, 2, 3, 4, 64<br>- ado: its own map |
| Repository root | `process.cwd()` in every CLI except the server. Run from another folder, they would miss `.env`, the skills and the artifacts. |
| Commands named `gatekeeper` | None on PATH (`where gatekeeper` found nothing). No `gatekeeper.cmd` or `.ps1` shim. No binary was executed. |
| npm prefix | `%APPDATA%\npm` exists and is on PATH (it holds one other shim). Write access was **not tested**, because nothing was to be written. |
| PowerShell | `Get-ExecutionPolicy -List`: Undefined at every persistent scope; `Bypass` applies only to this tool's process. With every scope Undefined, I believe Windows client editions fall back to Restricted **(unverified; check in a normal PowerShell window)**. Under that policy an npm `.ps1` shim is blocked. In this environment PowerShell resolved `claude` to its `.ps1` shim (`ExternalScript`) rather than its `.cmd`, so a bare `gatekeeper` in a normal PowerShell would likely hit the blocked `.ps1`. |
| Build | None needed. The code uses TypeScript parameter properties, so Node's built-in type stripping can't run it unflagged; `tsx` (4.23.12, devDependency, which exports `./cjs/api`) is required. |

**Recommendation for R.1:**
1. **Refactor entry points without behavior change.** Each CLI exports a `run(argv, deps) => Promise<exitCode>`, and its auto-run moves under `if (require.main === module)`. The `sm1:*` npm scripts keep working unchanged.
2. **Add the dispatcher** `src/gatekeeper/cli.ts`. It is a static command table mapping each command to an existing handler. Commands that aren't implemented are listed under `--help` as "not available yet" and exit 64. No business logic lives in the dispatcher.

   | `gatekeeper` command | Handler | Status at R.1 |
   |---|---|---|
   | `analyze <story>` | `sm1/cli.ts` analyze | existing |
   | `generate <story>` | `sm1/cli.ts` generate | existing |
   | `run <story>` (optional name for today's `npm run sm1`) | `sm1/cli.ts` `'sm1'` | existing (decision D6) |
   | `review <story> <subcommand>` | `runWorkspaceCli` (show, edit, approve, resolve, review, …) | existing. There is no separate review stage; generate already includes the independent review. |
   | `publish <story> <subcommand>` | `runPublishCli` | existing |
   | `execute <story> [--run --execution --cases --retry --list]` | `executeCli` | existing |
   | `workspace` | `server/main.ts` start | existing |
   | `browser-check` | `browser/cli.ts` | existing |
   | `ado <list-suites\|create-suite\|…>` | `testManagementCli` | existing (optional) |
   | `plan <story>` | Execution plans are UI-only today | **not available**; read-only `list`/`show` over `ExecutionPlanService` is a candidate (D7) |
   | `results <story>` | Results are UI-only today | **not available**; read-only display over `ExecutionEngine.results()` is a candidate (D7) |
   | `doctor` | New, read-only diagnostics (section 16) | **new** (D7) |
   | `--help`, `--version` | Dispatcher | new; the version source needs decision D3 |

3. **Repository root.**
   - Resolve the root from the dispatcher's own location (`path.resolve(__dirname, '..', '..')`) and verify a marker, such as the package name plus `src/sm1/config.ts`.
   - Pass the root to the handlers explicitly. Do **not** `chdir`: workspace `--file` arguments must keep resolving against the user's current folder.
   - Handlers that read `process.cwd()` today get a `repoRoot` parameter. The default stays unchanged, so the npm scripts behave identically.
4. **Project selection.** `--project sm1` is accepted. Any other value exits 64 with "unknown project". The default is `sm1` and no other project exists.
5. **Registration.**
   - Add `"bin": { "gatekeeper": "bin/gatekeeper.cjs" }`. This is independent of the package name, which can stay `playwright-test-automation`.
   - `bin/gatekeeper.cjs` registers tsx (`require('tsx/cjs/api').register()`; confirm the exact API at R.1) and requires the dispatcher.
   - Add a repository-local `gatekeeper.cmd`: `@node "%~dp0bin\gatekeeper.cjs" %*`.
     - In CMD it works as `gatekeeper` from the repository root, because CMD searches the current folder.
     - In PowerShell it is called as `.\gatekeeper.cmd`, or as `gatekeeper.cmd` once on PATH.
   - Global registration (`npm link`, which writes shims to `%APPDATA%\npm`) happens only with owner approval (D4).
   - Never change the execution policy. Document `gatekeeper.cmd` for PowerShell users.
6. **Exit codes.** The dispatcher returns each handler's code unchanged and uses 64 only for its own usage errors. `--help` documents each command's map.
7. **Errors.** Reuse each handler's redaction. The dispatcher prints no environment values.

---

## 11. Environment variable migration strategy

All variables were found in the configuration loaders and runtime code, not only in `.env.example`. `.env.example` documents 24 keys. The code reads 45 `SM1_*` names, the ADO keys, the application URL keys, SSO keys and OS and legacy variables. The full machine-readable list, with consumers, is the JSON section `environmentVariables`.

| Group | Variables (default) | Scope | Proposed |
|---|---|---|---|
| Models, limits, budgets | `SM1_MODEL` (opus), `SM1_TIMEOUT_MS` (900000), `SM1_MAX_BUDGET_USD` (5), `SM1_MAX_MCP_OUTPUT_TOKENS` (100000), `SM1_MAX_TEST_CASES` (40), `SM1_MAX_REPAIR_ATTEMPTS` (1), `SM1_GENERATE_MAX_BUDGET_USD` (5), `SM1_REVIEW_MAX_BUDGET_USD` (3), `SM1_MAX_OUTPUT_TOKENS` (64000), `SM1_MAX_SOURCE_FIELD_CHARS` (20000), `SM1_MAX_SOURCE_PACK_CHARS` (400000), `SM1_MAX_DEPTH` (2), `SM1_MAX_WORK_ITEMS` (100), `SM1_MAX_SEARCH_CANDIDATES` (30), `SM1_MAX_COMMENT_ITEMS` (10), `SM1_MAX_CANDIDATE_SUITES` (2), `SM1_MAX_EXISTING_CASES` (50) | framework | `GATEKEEPER_<same suffix>` |
| Publication | `SM1_PUBLISH_MODEL` (sonnet), `SM1_PUBLISH_MAX_BUDGET_USD` (2), `SM1_PUBLISH_MAX_OPS_PER_SESSION` (10), `SM1_PUBLISH_SAMPLE_CASES` (25), `SM1_DEFAULT_LINK_TYPE` (related) | framework; the link type is a project default | `GATEKEEPER_PUBLISH_*`. Link type: SM1 profile default, overridable by `GATEKEEPER_DEFAULT_LINK_TYPE`. |
| Approval and data (security) | `SM1_AUTHORIZED_REVIEWERS` (empty), `SM1_ALLOW_TICKET_VALUES` (false), `SM1_ARTIFACT_ROOT` (artifacts/sm1, must be inside the repository), `SM1_CLAUDE_PATH` (PATH) | framework, security-relevant | `GATEKEEPER_*`. Conflicts are errors. |
| Browser | `SM1_EXECUTION_ENV` (must be devtest for the browser check), `SM1_BROWSER_HEADLESS` (false), `SM1_BROWSER_TIMEOUT_MS` (60000), `SM1_BROWSER_AUTH_WAIT_MS` (300000), `SM1_BROWSER_PREFILL_SSO_EMAIL` (true), `SM1_BROWSER_MODEL` (sonnet), `SM1_BROWSER_MAX_BUDGET_USD` (1.5), `SM1_BROWSER_SESSION_TIMEOUT_MS` (600000), `SM1_BROWSER_MAX_TOOL_CALLS` (40), `SM1_BROWSER_PROFILE_DIR` (default under `%LOCALAPPDATA%\sm1-aification`), `SM1_BROWSER_CHANNEL` (only `msedge` accepted), `SM1_PLAYWRIGHT_MCP_VERSION` (0.0.86) | framework; the environment and profile are project-scoped | `GATEKEEPER_BROWSER_*`. `SM1_EXECUTION_ENV` becomes `--env` plus a project default. `SM1_BROWSER_CHANNEL` is deprecated, because the SM1 policy fixes Edge. The profile default stays on the legacy path. |
| Server | `SM1_UI_PORT` (5174) | framework | `GATEKEEPER_UI_PORT` |
| Guard handoff (internal) | `SM1_GUARD_AUTH_FILE`, `SM1_GUARD_AUTH_SHA256`, `SM1_BROWSER_GUARD_POLICY`, `SM1_BROWSER_GUARD_SHA256` | internal, set by the parent for the guard child | Unchanged, or renamed atomically in parent and guard. No alias. |
| Tests | `SM1_E2E_PORT` (5310), `SM1_E2E_WRITES` | test | optional |
| ADO integration | `ADO_ORG`, `ADO_PROJECT`, `ADO_PLAN_ID`, `ADO_PLAN_NAME` (required, no defaults), `ADO_PAT` (secret; `ado:*` and the publication REST verification), `ADO_ALLOW_WRITES` (false), `ADO_STORY` (optional) | integration | **Unchanged** |
| Application URLs | `DEVTEST_ORION`, `DEVTEST_COMPASS`, `QASTAGE_ORION`, `QASTAGE_COMPASS` | SM1 project | Unchanged. The SM1 profile names them as `urlEnv`. |
| Authentication | `SSO_EMAIL` (used); `SSO_EMAIL_ALTERNATE` (documented, deliberately never used by code) | SM1 project / authentication | Unchanged |
| Claude child, set by the runtime | `MAX_MCP_OUTPUT_TOKENS`, `CLAUDE_CODE_MAX_OUTPUT_TOKENS`, `MCP_CONNECTION_NONBLOCKING`; reads `CLAUDE_CONFIG_DIR` | integration | Unchanged |
| OS | `LOCALAPPDATA`, `PROGRAMFILES`, `PATH` | OS | Unchanged |
| Legacy Cucumber | `BROWSER`, `HEADLESS`, `ENV`, `PARALLEL`, `CUCUMBER_WORKER_ID`, `ORION_VALID_PASSWORD`, `PASSWORD` | SM1 legacy automation | **Untouched** |

**Alias mechanism (R.2):**
- One table in `src/gatekeeper/env.ts` maps each `{ canonical, legacy[], security }`.
- All three loaders use it:
  - `sm1EnvSources`, whose prefix filter would otherwise drop `GATEKEEPER_*`;
  - `browserEnvSources`, whose allowlist must gain the new names;
  - `readEnvSources`.
- Resolution happens before validation, so the existing range checks apply unchanged.

**Conflicts.** If only one name is set, it is used. If both are set with equal values, the value is used and a deprecation notice is printed. If both are set with **different values, startup fails with a configuration error** naming both variables but no values. This applies to every setting, and must for security-relevant ones. The loader never picks the "more permissive" value.

Other rules:
- `GATEKEEPER_*` names must never end in `_PAT` or carry tokens. The existing child stripping pattern covers `*_PAT` regardless.
- `.env.example` documents the new names, with a one-line legacy note.

---

## 12. Skill migration strategy

| Skill | Responsibility | Runtime tools | Project-specific content | Proposed generic identity | Migration risks |
|---|---|---|---|---|---|
| `ado-test-management` | Interactive 3A operations | `allowed-tools: Bash(npm run ado:list-suites:*), Bash(npm run ado:get-points:*)`, `disable-model-invocation` | None | Keep the name (integration skill) | None |
| `sm1-analyze` | Read-only requirement analysis; also the interactive `/sm1-analyze` | ToolSearch plus 3 ADO read tools | Orion/Compass product check; suite convention | `gatekeeper-analyze`, plus `projects/sm1/knowledge/analysis.md` injected as data | Prompt drift changes analysis quality; interactive users know `/sm1-analyze` |
| `sm1-generate` | Test design; interactive `/sm1-generate` | ToolSearch plus 3 ADO read tools (interactive); headless sessions are tool-less | Orion/Compass mention; ticket-value policy | `gatekeeper-generate` | Same |
| `sm1-review` | Independent reviewer (headless, fresh session) | ToolSearch | Minimal | `gatekeeper-review` | Low |
| `sm1-publish` | Interactive review and publication through npm commands | `allowed-tools` match `npm run sm1:workspace -- list-runs/show/audit` and `npm run sm1:publish -- status` | None (process) | `gatekeeper-publish` | **High.** Changing the commands without updating `allowed-tools` removes pre-approval, and widening patterns would weaken the approval gate. Keep the exact read-only patterns; add `gatekeeper.cmd review … show` equivalents only after testing. |
| `sm1-execution-plan` | Tool-less planner | ToolSearch (headless sessions are tool-less) | Application enum, Compass POST behavior, 4A observations | `gatekeeper-execution-plan`, plus SM1 knowledge as data | Plan provenance records the skill path and SHA-256 (informational; not part of approval bindings) |
| `sm1-execute` | One case behind the gateway | ToolSearch; tools come from the gateway | Mentions Orion/Compass knowledge; `sm1ActionId` contract | `gatekeeper-execute` | **High.** `sm1ActionId`, the evidence marker and the output schema must stay in sync with the gateway and guard. |

**How skills receive project context.** The backend already reads each `SKILL.md` and embeds it in the prompt (`prompt.ts` `skillPrompt`), so headless skill paths are configuration (`config.ts`). The generic skill therefore states the process and refers to clearly delimited data blocks, such as `PROJECT_PROFILE` and `APPLICATION_KNOWLEDGE` (the latter already exists for planning and execution). The project-specific text lives in `projects/sm1/knowledge/` and is passed through the existing untrusted-data delimiters.

Interactive `/sm1-*` commands stay available until the owner retires them.

**Isolation is unchanged:**
- one skill per session type;
- tool profiles stay `ado-read`, `none`, `ado-publish` and `browser`;
- no single unrestricted agent;
- the guards keep their hash-pinned policies.

`.claude/settings.json` holds only the `.env` read denials (no hooks). Hooks are injected per session through `--settings`. A skill rename therefore needs no change to settings.

---

## 13. Artifact compatibility assessment

| Aspect | Finding | Effect of renaming |
|---|---|---|
| Artifact paths | `artifacts/sm1/<storyId>/<runId>/…`, `…/workspaces/<runId>/`, `…/publications/<publicationId>/`, `…/ado-registry.json`, `…/<runId>/executions/<executionId>/` | None, if `artifacts/sm1` is read as `artifacts/<projectId>`. Moving the tree is *technically* possible, because manifests store relative names. It is unnecessary, and absolute paths in `analysis.md`, `test-cases.md` and historical guard policies would then be stale (display only). |
| Run, story, publication and execution IDs | `YYYYMMDDTHHMMSSZ-xxxxxx`, `P…`, `E…`, `X001`, `EV-NNN-NNNN`. No product names. | None |
| Schema versions | Numeric (`1.0`, `1.1`). No product strings. | None |
| Persisted discriminators | `scope.executionEngine` is `z.enum([EXECUTION_ENGINE_4B1, EXECUTION_ENGINE])`, and the second literal contains "npm run sm1:execute". Also `Application`, `ExecutionEnvironment`, `BrowserChannel` and `approvalsAuthorize`. | **Editing a literal makes every stored plan fail strict parsing.** New values must be added, never substituted. |
| Manifests | Run manifests list `{ name, sha256 }` and record `command` (`analyze`, `generate`, `sm1`). `runs.ts` refuses runs whose files don't match. | Rewriting any artifact content, for example replacing "SM1", makes the run unusable (tamper detection). The `command` value must stay readable. |
| Test case revisions and content hashes | Canonical JSON of case content | None |
| Plan revisions and entry hashes | Canonical JSON of stored entries | None, unless code re-derives entries from changed knowledge. Today it doesn't, except in an explicit reassessment. |
| ADO registry and publication journals | Keyed by `publicationKey = sha256(story:run:localCaseId)` and marker `sm1-<story>-<hash12>`. The marker is written to `System.Tags` in ADO. | **Marker prefix change: resume, adoption and duplicate detection stop finding existing cases.** |
| Evidence references | Indexed IDs under `executions/<id>/evidence/<attempt>/` | None |
| Audit logs | Hash-chained (`prevHash`, `hash` over canonical body), with no paths in the chain | None, if never rewritten |
| Idempotency and resume | Registry plus marker plus content hash (never title) | As for the marker |
| Planner provenance | Records the skill path, skill SHA-256, `docs/playwright.md` SHA-256 and the inventory hash | Informational. Moving files changes the values recorded in *new* plans only. |

**Strategy:**
- No historical rewrite.
- Compatibility *readers*: the defaulting `projectId = "sm1"` applies only to records under `artifacts/sm1/`, derived from location, never as a global fallback.
- Frozen literals, with tests.
- Explicit, separately approved migrations only if one ever proves necessary. That would be a new copy with its own manifest; the original stays.

---

## 14. Approval compatibility assessment

**What bindings contain:**
- **Case approvals:** the case revision and content hash.
- **Publication approvals:** `planSha256` of the stored plan file, plus explicit extend, reuse-link and suite-creation lists.
- **Execution approvals** (`currentBinding`): execution ID, plan and entry revision, entry hash, action hash, test case revision and hash, environment, browser channel, data scope hash, intended actions hash, side effects, and the data policy version.

**None contains a product name, a project name, a skill name or a filesystem path.**

So:
- **A display-name change** (R.1) leaves every approval valid with its original meaning. Nothing is recalculated.
- **Adding `projectId`:**
  - New records may carry it.
  - The comparison must treat a *missing* `projectId` as `"sm1"` only for records loaded from `artifacts/sm1/`.
  - This keeps old approvals valid without reinterpretation, because the security scope (environment, hosts, data policy) is unchanged.
  - Owner decision D9.
- **Moving the SM1 policy** from `browser/environments.ts` into `src/projects/sm1/policy.ts`, with identical values, changes no binding. Changing any host, IdP, synthetic declaration or the Edge rule must bump the policy version. That invalidates execution approvals through `dataPolicyVersion`, the existing mechanism, and requires reapproval.
- **Skill or prompt changes** do not invalidate approvals, and should not. Execution approvals authorize *actions on data*, not prompt wording. New plan revisions are created only by explicit regeneration.
- **Original approval records** are never edited. Re-approval creates new records, as today.

**Publication d6c957 and related publications** (story 203219; read-only inspection of the plan, approval and results files):

| Publication | Created / applied | State on disk |
|---|---|---|
| `P20261204T115559Z-d6c957` | 2026-12-04; applied 2026-12-04 | `status: complete`, one apply attempt. All 8 cases already published. The plan proposed 8 "tests" links (`needs-approval`). The results show the link step satisfied by the Related links that publication `P20261204T112222Z-e49b2b` had created and verified. |
| `P20261204T121722Z-c2572d` | 2026-12-04 | `status: complete`. The 8 `TestedBy-Reverse` links are recorded as linked and verified. This appears to be the follow-up that the 4A/4B.1 reports listed as open for d6c957 **(my reading of the files; please confirm)**. |
| `P20261207T112402Z-4c4fbd` | 2026-12-07 | Plan and approval exist, **no results file**: approved but never applied. It proposes the same 8 "tests" links to story 203219. |

**Could the migration interfere?**
- Applying any stored plan re-reads the plan file and checks its SHA-256 against the approval. Resume finds cases by registry and marker.
- If the marker prefix, the artifact root, the publication schemas (strict parsing of stored plans) and the stored files all stay unchanged, these publications stay readable and reconcilable.
- A schema-tightening change before 4c4fbd is resolved could make its apply fail. It would fail closed, not by duplicating anything.
- Recommendation: before R.4, the owner either applies 4c4fbd (it writes links on story 203219 and needs explicit permission), or records it as abandoned. Either way, keep publication schemas backward-readable. Nothing was applied in this audit.

---

## 15. Browser profile compatibility assessment

- **Default profile path:** `path.join(%LOCALAPPDATA%, 'sm1-aification', 'playwright-profiles', '<env>-msedge')`.
  - If `SM1_BROWSER_PROFILE_DIR` is set, it is the Devtest profile, and other environments get a `-<env>` suffix.
  - The path must be outside the repository.
- **Lock:** `${profileDir}.lock` (pid-based takeover of stale locks).
- **Temporary directories:** `sm1-*` prefixes under `%TEMP%`. Cleanup of interrupted runs looks for these prefixes.
- **Existing profiles:** `devtest-msedge` (authenticated in 4A), a leftover `devtest-chrome` and a stale `devtest-chrome.lock`. Contents were not inspected.

**Dependencies:** the product name (`sm1-aification`), the environment key and the channel (`msedge`) are all in the path. Renaming any of them silently creates a *new, empty* profile. The user would have to sign in again, and the old authenticated profile would become orphaned.

**Strategy:**
- The SM1 project keeps the exact legacy default path permanently, or until the owner decides otherwise.
- A future `GATEKEEPER_BROWSER_PROFILE_DIR` alias behaves exactly like `SM1_BROWSER_PROFILE_DIR`, including conflict detection.
- New projects get their own root, for example `%LOCALAPPDATA%\gatekeeper\profiles\<project>\<env>-<channel>`. The SM1 profile is never moved, copied or inspected.
- Temp cleanup keeps recognising the `sm1-` prefixes if new prefixes are introduced.
- Authentication state is never exported, and no cookies or tokens are read.

**Policies preserved as SM1 policy, not Gatekeeper defaults:**
- Devtest and QAstage records are confirmed synthetic;
- production is unsupported;
- Edge is mandatory;
- application writes are approval-gated;
- employee credentials and authentication data are protected.

A future project starts with *no* synthetic declaration, *no* hosts and the framework's strictest defaults.

---

## 16. Workspace project-context assessment

**Current state:**
- **Branding:** "SM1 QA Workspace" in `ui/index.html`, `App.tsx`, `server/security.ts` (login page) and `server/main.ts` console output.
- **Story selection:** by ID or URL, validated against `ADO_ORG` and `ADO_PROJECT`.
- **Artifacts:** run selection and discovery read from the single artifact root.
- **Approvals, publication and execution:** they reuse the services.
- **Environment selector:** comes from server `ENVIRONMENTS` (devtest, qastage; production not selectable).
- **Settings:** show `SM1_*` names in help text.
- **Execute tab:** shows Orion and Compass hosts per environment (`orionHost`/`compassHost` fields in `api.ts`).
- **API routes:** none carries a product or project segment (`/api/stories/:storyId/runs/:runId/…`).
- **Session names:** cookie `sm1_session` and header `x-sm1-csrf` are transient.

**Recommendation:**
- **R.1:**
  - rename to "Gatekeeper Workspace";
  - show "Project: SM1" in the header, with values from a new read-only `/api/session` field `project: { id, name }`;
  - leave the cookie and header names unchanged, or rename them together; open tabs only need the new console link.
- **R.6:**
  - The server is started for one project (`gatekeeper workspace --project sm1`). Every service is constructed with that project's artifact root, ADO target and policy.
  - The project ID is shown and sent with every state-changing request. The server rejects a mismatch (409), so a stale tab can't act on another project.
  - Routes stay as they are for the single active project. A `/api/projects/:projectId/…` prefix is only worth adding when two projects can be served at once, which isn't needed now.
  - Labels such as the per-application host list come from the project profile, not hard-coded fields.
- **No** project creation or registration UI until the trusted policy model in section 8 exists.

Story IDs are unique within an ADO organization, so collisions are possible only across organizations. Artifact roots and ADO targets must therefore come from the *same* project record, so that a run can never be resolved against another project's plan.

**`gatekeeper doctor`** (candidate, read-only; decision D7). It would report:
- Node and npm versions, `claude --version` and `claude auth status`, and whether Edge is installed;
- which variables are set, by name only, with alias conflicts;
- project profile validation;
- profile lock state;
- Git checkpoint status (for example "SM1 sources are untracked").

It never prints values, never starts a browser and never calls ADO.

---

## 17. Security implications

1. **Trusted policy stays in code** (section 8). A JSON profile cannot authorize hosts, declare data synthetic, disable guards or bypass approvals.
2. **Alias conflicts fail closed** (section 11).
3. **Guard handoff** variables, `sm1ActionId`, the evidence marker and the prompt delimiters change only atomically. A partial change makes the guard or gateway deny everything, which is safe but breaks runs. A partial delimiter change can weaken the untrusted-data boundary.
4. **Skill `allowed-tools`** patterns must not be widened while commands are renamed.
5. **PAT isolation** is unchanged:
   - the dispatcher must not read `.env` beyond what each handler reads today;
   - the `gatekeeper.cmd` and `bin` wrappers must not echo arguments or the environment;
   - `ADO_PAT` still reaches only the 3A utility and the publication verification.
6. **Remote URL.** The `origin` URL contains a user-info component, which was not printed. If it embeds a PAT rather than a username, that credential is in `.git/config` in plain text. Owner action: verify and, if needed, replace it with a credential-manager-based remote. That is a remote change, which needs separate authorization.
7. **Plaintext passwords** in `src/features/compass/login.feature` (lines 8 and 13) and `src/features/well365/login.feature` (line 10). They are pre-existing and tracked in Git history. They were not read in this audit. Removal and rotation are owner actions.
8. **`.vscode/mcp.json`** runs `@playwright/mcp@latest` for the *development* MCP server. The runtime pins `0.0.86`, so execution is unaffected. Pinning the development configuration too is advisable.
9. **Synthetic-data declaration** is SM1-only and must not become a framework default.

---

## 18. Migration risks

| # | Risk | Severity | Components | Trigger | Mitigation | Required validation |
|---|---|---|---|---|---|---|
| 1 | No source checkpoint (SM1 work untracked) | **Critical** | Whole repository | Any migration edit | Owner creates a local commit or branch, or a source backup excluding `.env`, `artifacts/` and profiles, before R.1 | Confirm the checkpoint contains `src/sm1`, `ui`, `docs`, `.claude`, AGENTS.md and CLAUDE.md |
| 2 | Duplicate ADO publication | **High** | publish (marker, registry) | Changing the `sm1-` marker prefix or the publication key formula | Freeze both; test that `publicationMarker(203219, key)` keeps its exact format | `publish.test.ts` plus a new frozen-format test; read-only preview of an existing run shows "already-published" |
| 3 | Historical plans unreadable | **High** | execution schema | Editing an enum or literal (`EXECUTION_ENGINE`, `Application`, `ExecutionEnvironment`, `BrowserChannel`) | Additive enum values only; legacy fixtures | Parse a synthetic legacy-plan fixture; load real plans read-only in `doctor` |
| 4 | Invalid approvals | **High** | derive bindings, workspace, publication | Adding binding fields without legacy defaults; re-deriving entries | Location-derived `projectId` default; no binding changes in R.1–R.3 | Approvals in existing workspaces still show as valid (read-only check) |
| 5 | Lost authentication | **High** | browser config | Changing the profile path default or naming | Freeze the SM1 path; alias with conflict detection | Unit test of the resolved path; `browser-check` only with owner present |
| 6 | Weakened guards | **High** | gateway, guard, skills | Moving policy into JSON; partial renames; widened `allowed-tools` | Trusted policy registry; atomic renames; no pattern widening | `engine.test.ts`, `browser.test.ts`, publish guard tests; a diff review of `allowed-tools` |
| 7 | Configuration conflicts | High | three loaders | `SM1_*` and `GATEKEEPER_*` both set | Error on conflict; one resolver | New alias tests (both, either, conflict, prefix filter) |
| 8 | Credential leakage | High | dispatcher, wrappers, doctor | Printing the environment or arguments; reading `.env` broadly | Reuse existing redaction; doctor prints names only | Existing PAT-scrub tests plus doctor tests with a fake PAT |
| 9 | Incorrect project or artifact resolution | High | server, CLI, services | Adding project context with a global fallback | Single project record per process; request project check | Server tests: mismatch gives 409; all historical runs list under sm1 |
| 10 | Cross-environment navigation | High | environments, gateway | Policy extraction changes hosts or prefixes | Identical values, moved with a snapshot test | `locateUrl` and `validateAppUrl` tests unchanged and passing |
| 11 | Broken imports | Medium | all, UI type imports | R.5 namespace move; guard `__dirname` paths | One mechanical move; typecheck both projects | typecheck, all suites |
| 12 | Broken command registration | Medium | package.json, wrappers | Removing `sm1:*` scripts; `.ps1` shim under Restricted policy | Keep scripts; document `gatekeeper.cmd` | Run each `npm run sm1:*` and `gatekeeper --help` from CMD and PowerShell |
| 13 | Changed execution or analysis behavior | Medium | skills, prompts | Generic skills plus injected knowledge | Keep content equivalent; compare prompts in tests (fake Claude) | Prompt snapshot tests; owner-approved live read-only smoke run |
| 14 | Broken legacy automation | Medium | `src/pages`, `steps`, `support` | Touching them during extraction | Out of scope; leave untouched | `npm run test` (Cucumber) only with owner approval (it hits live apps) |
| 15 | Incorrect test fixtures | Low | tests | Renamed constants in fixtures | Update tests with each change; keep synthetic values | All suites |
| 16 | Broken UI API routes | Low | server, UI | Route prefix change | No route changes until multi-project serving | `server.test.ts`, `sm1:ui:test` |
| 17 | Job stage mislabelled | Low | `server/app.ts` | Rewording "SM1 execution planner" or "SM1 test execution agent" | Replace the regex with an explicit stage label first | `server.test.ts` |
| 18 | Unapplied approved publication 4c4fbd | Medium | publish | Schema change before it is resolved | Resolve or abandon before R.4; keep schemas readable | Read-only `publish status` shows it loadable |

---

## 19. Regression strategy

- **Every milestone:**
  - `npm run typecheck`, `npm run sm1:test`, `npm run ado:test` and `npm run sm1:ui:test`;
  - from PowerShell, use `npm.cmd`; agents in Git Bash use `npm run`.
  - Baseline: typecheck clean, 214/214, 35/35, 10/10.
- **New tests by milestone:**
  - **R.1:** dispatcher routing and exit-code pass-through; root resolution from another folder; `--project` validation.
  - **R.2:** the alias resolver (old, new, both-equal, conflict; security variables).
  - **R.3:** frozen-format tests for the marker, the enum literals, the artifact root, the profile path and the manifest command. Synthetic legacy fixtures mirroring historical schemas. **Real artifacts are never copied into tests.**
  - **R.4:** profile validation (unknown host refused, narrowing allowed, widening refused); policy snapshot equality.
- **Read-only checks against real artifacts** (R.3 onward): a `doctor --artifacts` mode that loads every run, workspace, publication and execution plan under `artifacts/sm1`, verifies manifests and audit chains, and reports parse failures. It writes nothing.
- **Live checks:** only with owner approval, and none in R.0. They would include `browser-check` on Devtest, one read-only analysis, and a publication *preview* (read-only) showing existing cases as already published.
- **Legacy Cucumber** (`npm run test`) runs against live applications, so only with owner approval.

---

## 20. Recommended migration sequence

The order differs from the brief: R.3 (compatibility) now comes before the profile extraction, and restructuring moves to R.5. The reasons:
- schema and binding changes in the extraction need frozen-compatibility tests in place first;
- source moves are cheaper and safer once the extraction has decided what is core and what is project.

| Milestone | Scope | Acceptance criteria | Regression | Rollback |
|---|---|---|---|---|
| **Prerequisite (owner)** | Source checkpoint | `src/sm1`, `ui`, `docs`, `.claude`, AGENTS.md and CLAUDE.md are captured. `.env`, `artifacts/` and profiles are excluded. | — | — |
| **R.1** Identity and unified CLI | Export handlers (`require.main` guards); dispatcher; `bin` plus `gatekeeper.cmd`; `--help` and `--version`; `--project sm1`; Workspace and console branding; docs | Every existing `npm run sm1:*` behaves identically. `gatekeeper.cmd <cmd>` reaches the same handler with the same exit codes from any folder. Unimplemented commands are shown as such. | All four suites plus dispatcher tests | Revert to checkpoint; no data touched |
| **R.2** Configuration and environment | Central alias resolver in all three loaders; `GATEKEEPER_*` names; conflict errors; `.env.example`; optional `doctor` (names only) | Existing `.env` files work unchanged. New names work. Conflicts fail. | All suites plus alias tests | Revert code; `.env` untouched |
| **R.3** Historical compatibility harness | Frozen-identifier tests; legacy fixtures; `doctor --artifacts` (read-only); explicit-stage job labels | All historical artifacts load read-only without errors (or with reported, understood exceptions) | All suites plus the read-only artifact report | Revert code |
| **R.4** Project profile and SM1 extraction | `projects/sm1/` descriptive profile; trusted `policies.ts`; SM1 policy and knowledge moved with identical values; map-based applications; generic `gatekeeper-*` skills with SM1 knowledge as data; `projectId` added to *new* records with a location-derived legacy default | Policy snapshot identical. Existing approvals valid. Prompt content equivalent. `sm1-*` skills still work. | All suites plus profile and policy tests; owner-approved live read-only smoke run | Revert code; old records were never rewritten |
| **R.5** (optional) Namespace restructuring | `src/sm1` renamed to `src/gatekeeper/core` mechanically; `Sm1Config` aliases | Typecheck clean; all suites green; no behavior change | All suites | Revert the move |
| **R.6** Project context in the Workspace | Project shown and enforced per request; profile-driven labels; one project per server | Mismatched project gives 409; SM1 runs, approvals and publications resolve unchanged | `server.test.ts`, `sm1:ui:test` plus new tests | Revert code |
| **R.7** Full validation | All suites; read-only artifact report; owner-approved live read-only checks; 4B.2 live validation resumes when the owner chooses | Same results as the baseline; no data or approval changes | Everything | — |

The suspended 4B.2 live pilot needs no migration work. The owner can resume it after any milestone (decision D10).

---

## 21. Rollback and recovery strategy

- **Today there is no rollback point for the SM1 code.** Options, all owner actions; I did not do any of them:
  1. Commit the current state to a new local branch, for example `gatekeeper-baseline`, in the existing repository. Check `.gitignore` first: it already excludes `.env`, `.env.*` (except `.env.example`), `artifacts/`, `reports/`, `test-results/` and `.claude/settings.local.json`. Profiles live outside the repository.
  2. Or make a local source archive outside the repository, excluding `.env*` (except `.env.example`), `artifacts/`, `node_modules/`, `reports/` and `test-results/`.
  3. Do not push or change the remote without separate authorization.
- **Per milestone:** one local branch or commit per milestone, plus the four-suite result recorded in the milestone report. Rollback means returning the code to the previous commit.
- **Data:** artifacts, approvals, ADO state and Edge profiles are never modified by R.1–R.7, so rolling back code restores behavior fully. The one exception is any approved live action the owner chooses to run, which stays recorded as it is today.
- **Recovery checks after a rollback:** all four suites; the `doctor --artifacts` read-only report (from R.3 onward); `npm run sm1:ui` loads existing runs.

---

## 22. Decisions requiring project-owner approval

| ID | Decision | Recommendation |
|---|---|---|
| D1 | Create the source checkpoint (local branch commit or archive), and by whom | Owner creates a local commit before R.1 |
| D2 | Accept the refined sequence (R.3 compatibility before R.4 extraction; restructuring as optional R.5) | Accept |
| D3 | Package name and version: keep `playwright-test-automation` 1.0.0, or rename and set a Gatekeeper version; folder name | Keep the package name and folder; the `bin` named `gatekeeper` is independent. Owner picks the version string. |
| D4 | Global registration (`npm link` into `%APPDATA%\npm`) versus a repository-local `gatekeeper.cmd` only | Local first; link later if wanted. Never change the execution policy. |
| D5 | Keep `sm1:*` npm scripts and `SM1_*` variables indefinitely or with a deprecation date | Keep, with no removal date until R.7 |
| D6 | CLI name for today's `npm run sm1` (all stages): `gatekeeper run`, `gatekeeper all`, or none | `gatekeeper run` |
| D7 | Whether R.1 adds read-only `plan list/show`, `results` and `doctor` (new code), or keeps them "not available" | Add `results` and `doctor` as read-only; plan generation and approval stay in the UI |
| D8 | Freeze the ADO marker prefix `sm1-` and the "Created by SM1" description text for SM1 permanently | Freeze both |
| D9 | Add `projectId` to new approval records, with a location-derived legacy default | Approve; never as a global fallback |
| D10 | When to resume the 4B.2 live pilot (case and plan approvals are needed first) | After R.1 or R.2, the owner's choice |
| D11 | Publication 4c4fbd (approved, not applied; writes 8 links on story 203219): apply or abandon before R.4 | Owner decides; it needs explicit permission to write to story 203219 |
| D12 | Rename the cookie and CSRF names, temp prefixes and the `sm1ActionId` protocol name, or keep them | Keep `sm1ActionId` and the guard variables; rename display-only names |
| D13 | Retire interactive `/sm1-analyze` and `/sm1-generate` after the generic skills exist | Keep both side by side until R.7 |
| D14 | Security follow-ups outside migration scope: the remote URL credential check, the plaintext passwords in feature files, pinning `.vscode/mcp.json`, removing the leftover Chrome profile and lock | Handle as separate owner-approved actions |

---

## Addendum (2026-12-08): owner decisions recorded at Milestone R.1

The sections above are the R.0 record and were not changed. The owner decided the items in section 22 as follows when commissioning R.1. Details are in [R1_IMPLEMENTATION.md](R1_IMPLEMENTATION.md).

| ID | Owner decision |
|---|---|
| D1 | Development happens on a backup copy, which is the rollback mechanism. No Git commits, branches, repository initialization, remote changes or additional backups. Untracked files do not block the work. Risk 1 in section 18 is covered by that backup. |
| D2 | The revised sequence is accepted. |
| D3 | Package `gatekeeper` 0.1.0, private. Product "Gatekeeper, Agentic Quality Assurance Framework". The repository folder is unchanged. |
| D4 | Repository-local launcher only (`gatekeeper.cmd`, `bin/gatekeeper.cjs`). No global install, `npm link` or PATH change. |
| D5 | Legacy npm scripts, environment variables and Claude skills (with their permissions) are preserved. |
| D6 | `gatekeeper run`. |
| D7 | `results` and `doctor` implemented read-only. Execution planning and approvals stay in the UI. |
| D8 | The `sm1-` marker and the provenance text, artifacts and approvals are preserved. |
| D9 | Deferred: no `projectId` is added to historical schemas in R.1. |
| D10 | Not decided at R.1. |
| D11 | Publication 4c4fbd is left untouched: not applied, abandoned, invalidated or reconciled live. |
| D12 | Cookie and CSRF names, routes, `sm1ActionId` and the guard variables are kept. Only display names changed. |
| D13 | Both interactive skills are kept. |
| D14 | Not addressed in R.1. |
| — | Project profile extraction and source relocation are deferred. |
