# Milestone R.2: Gatekeeper configuration architecture

**Date:** 2026-12-08. **Status:** implemented and validated locally. R.3 has not started.

R.2 adds canonical `GATEKEEPER_*` names for every user-configurable framework setting. It keeps every existing `SM1_*` name working under the same rules, and puts the mapping, source resolution, conflict detection and provenance into one module, [src/gatekeeper/env.ts](../../src/gatekeeper/env.ts).

It is a configuration migration only:
- No default, validation rule, artifact, approval, profile, guard protocol or ADO state changed.
- The owner's `.env` was neither read by the developer agent nor modified, and it keeps working without changes.

The records of the earlier milestones are [PRODUCTIZATION_AUDIT.md](PRODUCTIZATION_AUDIT.md) (R.0) and [R1_IMPLEMENTATION.md](R1_IMPLEMENTATION.md) (R.1).

## 1. Configuration inventory

The R.0 inventory (`migration-inventory.json`, `environmentVariables`) was checked against the code after R.1. The code reads 45 `SM1_*` names:

| Group | Count | Treatment |
|---|---|---|
| Framework, browser and Workspace settings (user-configurable) | 39 | Aliased: `GATEKEEPER_<same suffix>` (table in section 9) |
| Guard handoff: `SM1_GUARD_AUTH_FILE`, `SM1_GUARD_AUTH_SHA256`, `SM1_BROWSER_GUARD_POLICY`, `SM1_BROWSER_GUARD_SHA256` | 4 | **Internal runtime protocol.** Not aliased, not in `.env.example`, never inherited by a Claude session (section 6) |
| Test only: `SM1_E2E_PORT`, `SM1_E2E_WRITES` | 2 | Not aliased; unchanged |

Other `SM1_*` strings in the code (`SM1_SOURCE_PACK_BEGIN`, `SM1_TEST_DESIGN_BEGIN`, `SM1_END`, `SM1_AUTOMATION_INVENTORY_*`, `SM1_CURRENT_ENTRY_BEGIN`) are prompt delimiters, not variables. They are unchanged.

Variables that are not aliased, with their classification (`UNALIASED_VARIABLES` in `env.ts`):

| Classification | Variables |
|---|---|
| Integration | `ADO_ORG`, `ADO_PROJECT`, `ADO_PLAN_ID`, `ADO_PLAN_NAME`, `ADO_ALLOW_WRITES`, `ADO_STORY`; the Claude child variables `MAX_MCP_OUTPUT_TOKENS`, `CLAUDE_CODE_MAX_OUTPUT_TOKENS`, `MCP_CONNECTION_NONBLOCKING`, `CLAUDE_CONFIG_DIR` |
| Secret or authentication | `ADO_PAT`, `SSO_EMAIL`, `SSO_EMAIL_ALTERNATE` |
| Project-specific (SM1; moves to the project profile in R.4) | `DEVTEST_ORION`, `DEVTEST_COMPASS`, `QASTAGE_ORION`, `QASTAGE_COMPASS` |
| Internal runtime protocol | the four guard handoff variables |
| Test only | `SM1_E2E_PORT`, `SM1_E2E_WRITES` |
| Operating system | `LOCALAPPDATA`, `PROGRAMFILES`, `PATH`, `USERNAME` |
| Legacy automation (Cucumber) | `BROWSER`, `HEADLESS`, `ENV`, `PARALLEL`, `CUCUMBER_WORKER_ID` (and the legacy password variables, which were not touched) |

Three of the aliased settings are also classified as project-specific: `GATEKEEPER_EXECUTION_ENV`, `GATEKEEPER_BROWSER_PROFILE_DIR` and `GATEKEEPER_DEFAULT_LINK_TYPE`. The brief and R.0 list them as Gatekeeper settings, so they are aliased now. They are candidates for project-profile defaults in R.4.

`SM1_EXECUTION_ENV` becomes `GATEKEEPER_EXECUTION_ENV`, as the R.2 brief specifies. R.0 had suggested `GATEKEEPER_BROWSER_CHECK_ENV`; the brief's name was used.

## 2. Central resolver

[src/gatekeeper/env.ts](../../src/gatekeeper/env.ts) does not depend on ADO, Claude, Playwright or the Workspace. It provides:

- `CONFIGURATION_ALIASES`: the explicit registry. It is not a prefix replacement. Each entry has `canonical`, `legacy[]`, `category`, `group`, `scopes` (which loader reads it), `securityRelevant`, `deprecated`, `default` (documentation only) and `purpose`.
- `readConfigSources(repoRoot, env)`: parses the repository-local `.env` into a private object and pairs it with the given environment. The caller's folder is never consulted.
- `resolveSettings(sources, aliases)`: per setting, the status `default | canonical | legacy | both-equal | conflict`, the names that supplied a value and their sources, and whether a legacy alias was used. Values are kept in a separate map that the diagnostics never include.
- `applyResolution(view, resolution)`: writes the resolved strings into a loader's own view under the legacy names that loader already reads, and records the display names. It throws on any conflict in the loader's scope.
- `settingLabel(view, legacyName)`: the name to use in a validation message. This is the name the user actually set; when the setting is unset, it is `GATEKEEPER_X (or SM1_X)`.
- `ConfigurationConflictError`, `configurationSummary` (the safe display model), `unknownGatekeeperNames` and `presentInternalNames`.

The typed validation (ranges, booleans, models, paths, environments, Edge) stays in the existing loaders. They still read `SM1_*` keys from their view, and their rules and defaults are unchanged. Their messages now name the variable the user set, and their errors carry a `setting` tag for diagnostics.

There is no configuration singleton, and `process.env` is never written. A test checks that it is byte-for-byte identical after every loader runs.

## 3. Source precedence

Before R.2, the readers behaved as follows; R.2 preserves all of it.

| Reader | Sources (before and after R.2) | Same name in both sources |
|---|---|---|
| `sm1EnvSources` (framework) | `.env`, filtered to `SM1_*` and the four ADO target keys, overlaid by the whole process environment | the process environment wins, including an empty value |
| `browserEnvSources` (browser) | an allowlist of keys (`BROWSER_ENV_KEYS`); `env[k] ?? .env[k]` | the process environment wins, including an empty value |
| `readEnvSources` (ADO; before R.2 also the UI port) | all of `.env`, overlaid by the process environment | the process environment wins |
| `storyFromEnv` (`ADO_STORY`) | `env ?? .env` | the process environment wins |

R.2 resolves each name's effective value with that rule first, and only then compares the aliases. Some examples:

- `.env` `SM1_UI_PORT=5174` and process `SM1_UI_PORT=5180`: the effective value is 5180, exactly as before.
- `.env` `SM1_UI_PORT=5174` and process `GATEKEEPER_UI_PORT=5180`: a **conflict**.
- `.env` `SM1_UI_PORT=5174` and process `GATEKEEPER_UI_PORT=5174`: accepted, with a doctor warning that both names are set.

The ADO configuration (`readEnvSources`, `loadTestManagementConfig`) is unchanged. It has no aliases (there is no `GATEKEEPER_PAT` and no `GATEKEEPER_ALLOW_WRITES`), and a conflict in a framework or browser setting does not affect it.

## 4. Alias rules, conflicts and empty values

| Situation | Result |
|---|---|
| Neither name | The loader's existing default, or its existing required-setting error |
| Legacy name only | Accepted. Recorded as "legacy alias accepted" (doctor and Workspace Settings) |
| Canonical name only | Accepted. Recorded as canonical |
| Both names, equal effective values | Accepted. The canonical name is shown, and doctor warns to keep only one |
| Both names, different effective values | **Configuration error.** Both names and their sources are listed, never the values. Nothing is chosen or merged |

- **Equality** is exact string equality of the effective values. No normalization is applied, so `true` and `TRUE`, or `alice,bob` and `alice, bob`, are conflicts. This is deliberately strict: no normalization can widen a value's meaning.
- **Empty values:** an explicitly empty value counts as set.
  - Empty versus non-empty is a conflict. This matters for `GATEKEEPER_AUTHORIZED_REVIEWERS`, where empty and non-empty mean different authorization scopes.
  - An empty value on its own keeps the loader's existing meaning: an empty number or boolean means the default, and an empty artifact root is still rejected.
- **Unknown `GATEKEEPER_*` names** (typos, or names reserved for later milestones) are ignored and reported by name in doctor and the Workspace.
- **Consistency:** the same check runs in Gatekeeper commands and in the legacy npm scripts, because both use the same readers. Each reader checks only the settings it consumes. A browser conflict therefore stops `browser-check`, `execute` and the browser part of the Workspace, but not `analyze`.

Conflicts are raised before any external operation. Each command keeps its established error convention:

| Command | Exit code on a configuration conflict |
|---|---|
| `analyze`, `generate`, `run` (`sm1:*`) | 64 (the existing configuration and input convention) |
| `review` (`sm1:workspace`), `publish` (`sm1:publish`) | 1 |
| `execute` (`sm1:execute`), `results` | 1 |
| `browser-check` (`sm1:browser-check`) | 3 (configuration error; no browser is started) |
| `workspace` (`sm1:ui`) | 1: "Gatekeeper Workspace failed to start: Configuration conflict: ..." before the UI is built or the port is opened |
| `doctor` | 1 (ERROR) |

## 5. Provenance

`SettingProvenance` records:
- the canonical name and the legacy names;
- the names that supplied a value, each with its source (process environment or repository `.env`);
- the overall source (`default`, `process`, `dotenv` or `mixed`), and whether a legacy alias was used or several aliases were present;
- the status, category, group and the security and deprecation flags.

It never contains a value. Values exist only in `Resolution.values` and in the loaders' private views. Nothing is persisted: no manifest, plan, approval, audit record or report contains provenance or configuration values.

## 6. Security decisions

- **Guard handoff variables:** `buildClaudeEnv` now drops the four guard handoff variables from the inherited environment for every session. Only the trusted parent's own values, passed explicitly for the publication or browser session whose guard it configured, are set.
  - Before R.2, inherited values were already overwritten for those two session kinds.
  - They could pass into read-only and tool-less sessions, which register no guard hooks, so this was not exploitable. It is now closed anyway.
  - `.env` was never a source for them: `.env` values are not copied into `process.env`, and the guards read only their own process environment.
- **No widened permissions:** a conflict never selects the more permissive value. Reviewer lists are never merged, and the artifact root, browser profile, environment, Edge channel, tool and operation limits, link type and ticket-value permission are never switched silently. The URL, environment and Edge validation and the profile locks are unchanged.
- **Unchanged contracts:** there is no alias for `ADO_ALLOW_WRITES`, `ADO_PAT` or anything else in the ADO integration. The data policy version is unchanged.
- **No credential-like names:** no canonical name ends in `PAT`, `TOKEN`, `SECRET`, `PASSWORD` or `KEY`, so the existing credential stripping for Claude and probe processes stays complete. A test enforces this.
- **Same inheritance as before:** `GATEKEEPER_*` settings set in the process environment reach Claude sessions exactly as `SM1_*` settings did, since both are non-secret. The resolver never adds `.env` values to any child environment.
- **No values in output:** conflict messages and diagnostics never contain values. Doctor also hides the value quoted in a loader's validation message ("got <value not shown>").
- **Approvals:** equivalent canonical and legacy configurations produce identical loader results (tested over all 39 settings), so approval bindings, which are derived from those results, are unchanged. A material change in effective configuration still goes through the existing approval invalidation.

## 7. Diagnostics and the Workspace

- **`gatekeeper doctor`** has a new "Configuration resolution" section with one line per setting:
  - default (with the documented default);
  - canonical or legacy alias accepted (with the source; the value is never shown);
  - both names set (WARNING);
  - conflict or invalid value (ERROR, so exit code 1);
  - redundant setting (`GATEKEEPER_BROWSER_CHANNEL`);
  - unrecognized `GATEKEEPER_*` names and internal guard variables found in the environment or `.env` (WARNING, names only).

  The Port, Claude path and MCP version lines name the variable that supplied the value. `doctor --json` adds a `configuration` array with the same safe metadata.
- **Workspace:**
  - `/api/settings` has an additive `configuration` field (`settings`, `conflicts`, `unrecognized`) with names, sources and statuses only. The `product` and `project` fields from R.1 are preserved.
  - The Settings panel has a "Configuration sources" section. UI texts now use the canonical names `GATEKEEPER_AUTHORIZED_REVIEWERS`, `GATEKEEPER_ALLOW_TICKET_VALUES` and `GATEKEEPER_DEFAULT_LINK_TYPE`.
  - There is no editor and no new route. Routes, session, CSRF and the port setting are unchanged.

Backend messages that name `SM1_*` settings were deliberately left unchanged. Some of them are stored in publication plan warnings, which are hashed for approval, so rewording them would change plan hashes.

## 8. Migration for existing users

- Nothing is required: an existing `.env` with `SM1_*` names keeps working.
- To migrate, rename each `SM1_X=` line to `GATEKEEPER_X=` with the same value. Do not keep both names unless they are identical, and remember that an empty line counts as set. Then run `gatekeeper doctor`: every migrated setting should show "configured", with no WARNING or ERROR.
- `.env.example` now documents the canonical names in ten sections. Required secrets are empty, there is no e-mail address, and there are no internal variables.

## 9. Configuration mapping

Consumers:
- **framework** is `loadConfig` via `sm1EnvSources`, used by analyze, generate, run, review, publish, execute, results, the Workspace and doctor.
- **browser** is `loadEnvironmentBrowserConfig` via `browserEnvSources`, used by browser-check, execute, the Workspace Execute tab and doctor.
- **Workspace port** is `resolveUiPort`, used by workspace / `sm1:ui` and doctor.

None of these settings is required: each has a default. The required settings (`ADO_ORG`, `ADO_PROJECT`, `ADO_PLAN_ID`, `ADO_PLAN_NAME`) are not aliased.

| Canonical name | Legacy name | Purpose | Default | Required | Consumers | Security-relevant | Compatibility |
|---|---|---|---|---|---|---|---|
| `GATEKEEPER_MODEL` | `SM1_MODEL` | Model of the analysis and generation sessions | opus | no | framework | no | Legacy name accepted, no removal date |
| `GATEKEEPER_TIMEOUT_MS` | `SM1_TIMEOUT_MS` | Time limit of one Claude session | 900000 | no | framework | no | Legacy name accepted, no removal date |
| `GATEKEEPER_MAX_BUDGET_USD` | `SM1_MAX_BUDGET_USD` | Budget cap of one analysis session | 5 | no | framework | no | Legacy name accepted, no removal date |
| `GATEKEEPER_MAX_MCP_OUTPUT_TOKENS` | `SM1_MAX_MCP_OUTPUT_TOKENS` | Largest MCP tool response passed to a session | 100000 | no | framework | no | Legacy name accepted, no removal date |
| `GATEKEEPER_ARTIFACT_ROOT` | `SM1_ARTIFACT_ROOT` | Artifact folder; must be inside the repository | artifacts/sm1 | no | framework | **yes** | Legacy name accepted, no removal date |
| `GATEKEEPER_CLAUDE_PATH` | `SM1_CLAUDE_PATH` | Claude CLI executable | claude on PATH | no | framework; browser | **yes** | Legacy name accepted, no removal date |
| `GATEKEEPER_AUTHORIZED_REVIEWERS` | `SM1_AUTHORIZED_REVIEWERS` | OS user names allowed to approve | empty (strict approvals refused) | no | framework | **yes** | Legacy name accepted, no removal date |
| `GATEKEEPER_MAX_DEPTH` | `SM1_MAX_DEPTH` | Relationship traversal depth | 2 | no | framework | no | Legacy name accepted, no removal date |
| `GATEKEEPER_MAX_WORK_ITEMS` | `SM1_MAX_WORK_ITEMS` | Work items fetched per analysis | 100 | no | framework | no | Legacy name accepted, no removal date |
| `GATEKEEPER_MAX_SEARCH_CANDIDATES` | `SM1_MAX_SEARCH_CANDIDATES` | Wider-search candidates | 30 | no | framework | no | Legacy name accepted, no removal date |
| `GATEKEEPER_MAX_COMMENT_ITEMS` | `SM1_MAX_COMMENT_ITEMS` | Work items whose comments are read | 10 | no | framework | no | Legacy name accepted, no removal date |
| `GATEKEEPER_MAX_CANDIDATE_SUITES` | `SM1_MAX_CANDIDATE_SUITES` | Candidate suites for existing coverage | 2 | no | framework | no | Legacy name accepted, no removal date |
| `GATEKEEPER_MAX_EXISTING_CASES` | `SM1_MAX_EXISTING_CASES` | Existing cases compared for coverage | 50 | no | framework | no | Legacy name accepted, no removal date |
| `GATEKEEPER_MAX_TEST_CASES` | `SM1_MAX_TEST_CASES` | Generated cases per run | 40 | no | framework | no | Legacy name accepted, no removal date |
| `GATEKEEPER_MAX_REPAIR_ATTEMPTS` | `SM1_MAX_REPAIR_ATTEMPTS` | Repair attempts after invalid generation output | 1 | no | framework | no | Legacy name accepted, no removal date |
| `GATEKEEPER_GENERATE_MAX_BUDGET_USD` | `SM1_GENERATE_MAX_BUDGET_USD` | Budget cap of the generation session | 5 | no | framework | no | Legacy name accepted, no removal date |
| `GATEKEEPER_REVIEW_MAX_BUDGET_USD` | `SM1_REVIEW_MAX_BUDGET_USD` | Budget cap of the review session | 3 | no | framework | no | Legacy name accepted, no removal date |
| `GATEKEEPER_MAX_OUTPUT_TOKENS` | `SM1_MAX_OUTPUT_TOKENS` | Output token limit of generation sessions | 64000 | no | framework | no | Legacy name accepted, no removal date |
| `GATEKEEPER_MAX_SOURCE_FIELD_CHARS` | `SM1_MAX_SOURCE_FIELD_CHARS` | Characters kept per source field | 20000 | no | framework | no | Legacy name accepted, no removal date |
| `GATEKEEPER_MAX_SOURCE_PACK_CHARS` | `SM1_MAX_SOURCE_PACK_CHARS` | Characters of the whole source pack | 400000 | no | framework | no | Legacy name accepted, no removal date |
| `GATEKEEPER_ALLOW_TICKET_VALUES` | `SM1_ALLOW_TICKET_VALUES` | Whether ticket record identifiers may be copied into cases | false | no | framework | **yes** | Legacy name accepted, no removal date |
| `GATEKEEPER_PUBLISH_MODEL` | `SM1_PUBLISH_MODEL` | Model of the guarded publication session | sonnet | no | framework | no | Legacy name accepted, no removal date |
| `GATEKEEPER_PUBLISH_MAX_BUDGET_USD` | `SM1_PUBLISH_MAX_BUDGET_USD` | Budget cap of the publication session | 2 | no | framework | no | Legacy name accepted, no removal date |
| `GATEKEEPER_PUBLISH_MAX_OPS_PER_SESSION` | `SM1_PUBLISH_MAX_OPS_PER_SESSION` | MCP write operations per publication session | 10 | no | framework | **yes** | Legacy name accepted, no removal date |
| `GATEKEEPER_PUBLISH_SAMPLE_CASES` | `SM1_PUBLISH_SAMPLE_CASES` | Existing cases sampled for conventions | 25 | no | framework | no | Legacy name accepted, no removal date |
| `GATEKEEPER_DEFAULT_LINK_TYPE` | `SM1_DEFAULT_LINK_TYPE` | Story link when no convention is observed | related | no | framework | **yes** | Legacy name accepted, no removal date |
| `GATEKEEPER_EXECUTION_ENV` | `SM1_EXECUTION_ENV` | Environment of the standalone browser check (execution uses the plan) | unset (browser check requires devtest) | no | browser | **yes** | Legacy name accepted, no removal date |
| `GATEKEEPER_BROWSER_CHANNEL` | `SM1_BROWSER_CHANNEL` | Browser channel; Microsoft Edge is mandatory | msedge (the only accepted value) | no | browser | **yes** | Legacy name accepted. The setting is redundant: only `msedge` is accepted. |
| `GATEKEEPER_BROWSER_HEADLESS` | `SM1_BROWSER_HEADLESS` | Headless browser | false | no | browser | no | Legacy name accepted, no removal date |
| `GATEKEEPER_BROWSER_TIMEOUT_MS` | `SM1_BROWSER_TIMEOUT_MS` | Navigation and action timeout | 60000 | no | browser | no | Legacy name accepted, no removal date |
| `GATEKEEPER_BROWSER_AUTH_WAIT_MS` | `SM1_BROWSER_AUTH_WAIT_MS` | How long the sign-in checkpoint waits | 300000 | no | browser | no | Legacy name accepted, no removal date |
| `GATEKEEPER_BROWSER_PREFILL_SSO_EMAIL` | `SM1_BROWSER_PREFILL_SSO_EMAIL` | Whether SSO_EMAIL is pre-filled once on the sign-in page | true | no | browser | **yes** | Legacy name accepted, no removal date |
| `GATEKEEPER_BROWSER_MODEL` | `SM1_BROWSER_MODEL` | Model of browser sessions | sonnet | no | browser | no | Legacy name accepted, no removal date |
| `GATEKEEPER_BROWSER_MAX_BUDGET_USD` | `SM1_BROWSER_MAX_BUDGET_USD` | Budget cap of one browser session | 1.5 | no | browser | no | Legacy name accepted, no removal date |
| `GATEKEEPER_BROWSER_SESSION_TIMEOUT_MS` | `SM1_BROWSER_SESSION_TIMEOUT_MS` | Time limit of one browser session | 600000 | no | browser | no | Legacy name accepted, no removal date |
| `GATEKEEPER_BROWSER_MAX_TOOL_CALLS` | `SM1_BROWSER_MAX_TOOL_CALLS` | Tool calls per browser session | 40 | no | browser | **yes** | Legacy name accepted, no removal date |
| `GATEKEEPER_BROWSER_PROFILE_DIR` | `SM1_BROWSER_PROFILE_DIR` | Dedicated Edge profile (Devtest; other environments get a suffix) | %LOCALAPPDATA%\sm1-aification\playwright-profiles\<env>-msedge | no | browser | **yes** | Legacy name accepted, no removal date |
| `GATEKEEPER_PLAYWRIGHT_MCP_VERSION` | `SM1_PLAYWRIGHT_MCP_VERSION` | Pinned @playwright/mcp version (never "latest") | 0.0.86 | no | browser | no | Legacy name accepted, no removal date |
| `GATEKEEPER_UI_PORT` | `SM1_UI_PORT` | Local Workspace port (next ports tried when busy) | 5174 | no | Workspace port | no | Legacy name accepted, no removal date |

## 10. Validation

| Kind | What | Result |
|---|---|---|
| Typecheck | `npm run typecheck` (backend and UI) | pass |
| Mock-tested | `npm run gatekeeper:test`, including the new `env.test.ts` (39 tests: registry, resolution, sources, typed validation, security, loader views, CLI integration, historical compatibility) and 4 new doctor tests | 154/154 (111 before R.2) |
| Mock-tested | `npm run sm1:test`, including a new settings-provenance server test | 216/216 (215 before) |
| Mock-tested | `npm run ado:test` | 35/35 |
| Mock-tested | `npm run sm1:ui:test`, including a new Settings "Configuration sources" test | 12/12 (11 before) |
| Locally verified | `gatekeeper.cmd --version`, `--help`, `project list`, `doctor` and `doctor --json` from `%TEMP%` (PowerShell and `cmd.exe`) | exit 0; the real configuration resolves as 13 legacy aliases and 26 defaults, with 0 conflicts |
| Locally verified | Temporary per-process environments on the real repository: canonical only (`GATEKEEPER_MODEL`), equal duplicate (`GATEKEEPER_UI_PORT` equal to `.env`), conflict (`GATEKEEPER_UI_PORT` different) | OK / WARNING / ERROR with exit 1; the conflicting value never printed |
| Locally verified | Conflicts stop `gatekeeper workspace`, `npm run sm1:ui`, `gatekeeper results` and `npm run sm1:execute -- <story> --list` before anything starts | exit 1 each; no port opened |
| Locally verified | `gatekeeper results` with the default versus `GATEKEEPER_ARTIFACT_ROOT=artifacts/sm1` | identical output; existing runs visible |
| Locally verified | Workspace started through `gatekeeper.cmd workspace` from `%TEMP%` on port 5199, using a process-level `SM1_UI_PORT` override (same-name precedence), then stopped | `/api/settings` 200: 39 settings, 26 default and 13 legacy, 0 conflicts, no values; port released |
| Live-verified | none | No ADO call, no Claude analysis, no browser execution, no publication |

## 11. Limitations and observations

- **Pre-existing, not changed in R.2:**
  - Read-only and tool-less Claude sessions inherit the whole process environment minus credentials. So `SSO_EMAIL`, application URLs or the reviewer list *set in the process environment* (not in `.env`) reach those sessions. Browser sessions already strip `SSO_*`, `DEVTEST_*`, `QASTAGE_*` and `ADO_*`.
  - Loader validation messages printed by the commands quote the rejected value. These settings are non-secret, and doctor hides the value.
  - The legacy `npm run ado:import` and the Cucumber runner load all of `.env` into `process.env`.
- Doctor marks only the first invalid value per loader, because the loaders stop at the first error.
- On Windows, process environment names are case-insensitive, but `.env` names are case-sensitive, as before.
- The prompts, skills and backend messages still use the `SM1_*` names. Both forms work.

## 12. Owner decisions

- Should a legacy alias produce a console notice on every command? R.2 reports it only in doctor and the Workspace, to avoid printing up to 39 notices on each command for an unchanged `.env`.
- Should the legacy names get a removal date? R.0 decision D5 says no removal date until R.7.
- Should `GATEKEEPER_BROWSER_CHANNEL` be removed in a later milestone? It is redundant because Edge is mandatory.
- Should the pre-existing process-environment inheritance of `SSO_EMAIL` and the URLs by read-only Claude sessions be tightened (section 11)?

## 13. Recommendations for R.3

- Replace the prompt-text job stage detection (`/SM1 execution planner/`, `/SM1 test execution agent/`) with explicit stage metadata before any prompt rebranding.
- Add the read-only historical artifact verification mode (`doctor` or `results`) deferred from R.2.
- Consider tightening the environment inherited by read-only and tool-less Claude sessions to an allowlist, as browser sessions already do.
- When project profiles arrive (R.4), move the defaults of `GATEKEEPER_EXECUTION_ENV`, `GATEKEEPER_BROWSER_PROFILE_DIR`, `GATEKEEPER_DEFAULT_LINK_TYPE` and the application URLs into the SM1 profile, keeping these names as overrides.
