# Milestone R.5: source restructuring and dependency ownership

**Date:** 2026-12-09. **Status:** implemented and validated locally. R.6 has not started.

Earlier records, unchanged: [PRODUCTIZATION_AUDIT.md](PRODUCTIZATION_AUDIT.md) (R.0), [R1_IMPLEMENTATION.md](R1_IMPLEMENTATION.md), [R2_IMPLEMENTATION.md](R2_IMPLEMENTATION.md), [R3_IMPLEMENTATION.md](R3_IMPLEMENTATION.md), [R4_IMPLEMENTATION.md](R4_IMPLEMENTATION.md). They describe the repository as it was when they were written, and they were not rewritten to pretend the current layout existed then.

## 1. Executive summary

R.4 gave Gatekeeper a project architecture but left almost all of the implementation under `src/sm1/`. R.5 moves it to where it belongs:

- **`src/gatekeeper/core/`** holds the reusable framework: configuration, requirement discovery and analysis, test design, review, validation, rendering, approval workspaces, publication, execution planning and execution, the browser infrastructure and both guards, the Claude runtime and the Workspace server.
- **`src/projects/sm1/`** holds genuine SM1 implementation: the trusted policy, the application knowledge and the Milestone 4A browser capability check with its own configuration and prompts.
- **`src/sm1/`** holds nothing but forwarding shims, including five entry wrappers so every npm script keeps working.

87 files were relocated by a scripted, reviewable move, plus six deliberate splits. The dependency direction is now enforced by tests: the generic core imports no project, nothing canonical imports a legacy shim, and only one composition root names SM1's code.

Everything observable stayed the same. All policy fingerprints, golden publication values, browser profile paths, child-environment allowlists, tool sets and artifact roots are byte-identical. The three per-story artifact inspection reports are byte-identical, the artifact tree is unchanged (316 entries, digest `bdd736438fabbcdf`), and publication 4c4fbd is untouched.

The R.4 gap was closed first: the UI regression suite now runs and passes (12/12), and it showed no R.4 regression.

The owner's decisions were applied as given. There was no Git operation of any kind, no backup, no change to `.env` or `.env_old`, no ADO call, no Claude reasoning session, no browser discovery and no live application execution.

## 2. Preliminary regression baseline

Run before any source change, on 2026-12-09:

| Suite | Result | Note |
|---|---|---|
| `npm run typecheck` | clean (exit 0) | backend and UI projects |
| `npm run gatekeeper:test` | 228 pass, 0 fail | |
| `npm run sm1:test` | 216 pass, 0 fail | |
| `npm run ado:test` | 35 pass, 0 fail | |
| `npm run sm1:ui:test` | **12 passed** | the R.4 omission, now corrected |
| Total | **491** | |

The UI suite runs headless Chromium against the synthetic fixture server (mocked Azure DevOps, fake Claude runtime, fake guarded writer). It is not a live application browser. **It passed at the last confirmed baseline of 12/12, so R.4 introduced no UI regression and no corrective change was needed.**

The historical baseline was recorded the same way (section 18): the artifact snapshot, the whole-tree and per-story inspections, the policy fingerprints, the golden publication identity values, the browser profile resolution and the child-environment allowlists. No baseline file was written into `artifacts/`; they are all outside the repository.

## 3. Source move inventory

The complete, machine-readable inventory is [r5-move-inventory.json](r5-move-inventory.json): for every file, its original path, target path, classification, migration stage, the shim left behind and the number of in-repository import consumers it had before the move.

| Classification | Files |
|---|---|
| Generic framework implementation | 50 |
| Shared runtime contract | 8 |
| Automated test | 10 |
| Test fixture | 9 |
| Legacy compatibility entry point | 5 |
| Genuine SM1 implementation | 3 |
| Security-sensitive executable or guard | 2 |
| **Total scripted moves** | **87** |

Six files were split rather than moved whole (reasons in the inventory): the execution knowledge, the browser configuration, the environment validators, the SM1 browser check, the browser test file and the Execute tab environment list.

**How the move was made.** A single relocation script resolved every relative import specifier in the repository (including `import type`, `export … from`, dynamic `import()` and `require()`), mapped each resolved target through the move map, and rewrote the specifier from the file's new location. It refuses to overwrite an existing target. Dynamic paths that no resolver can see — `__dirname` markers, the Playwright webServer command, the npm scripts and path strings inside tests — were found by inspection beforehand and handled explicitly (sections 10 and 13).

## 4. Final canonical source structure

```
src/
  gatekeeper/
    cli.ts  main.ts  identity.ts  env.ts  doctor.ts  results.ts  repoRoot.ts
    projects/        schema.ts, context.ts, registry.ts        (R.4 project architecture)
    compatibility/   report.ts, fsread.ts, inspect.ts, cli.ts  (R.3 artifact inspector)
    __tests__/       the framework suite (gatekeeper:test)
    core/            THE REUSABLE FRAMEWORK
      capabilities.ts  config.ts  input.ts  prompt.ts  analyze.ts  pipeline.ts  cli.ts
      ado/  generate/  schemas/  validation/  output/
      publish/        … and publish/guard/mcpWriteGuard.mjs
      execution/
      browser/        … and browser/guard/browserGuard.ts, browser/edge.ts
      runtime/        … and runtime/ids.ts
      server/         … and server/__tests__/ (fixture server and server tests)
      __tests__/      the core suite (gatekeeper:core:test, alias sm1:test)
  projects/
    types.ts  policies.ts  implementations.ts          (contracts, policy registry, composition root)
    sm1/
      policy.ts  knowledge.ts
      browser-check/  check.ts, config.ts, prompts.ts, cli.ts, __tests__/
  sm1/               COMPATIBILITY SHIMS ONLY (66 files, 5 of them entry wrappers)
  utils/ado/   pages/   steps/   support/              unchanged
projects/sm1/        project.json and knowledge/        unchanged (R.4 profile)
```

Counts: 67 canonical core modules, 19 core test and fixture files, 11 files under `src/projects`, 66 shims under `src/sm1`.

## 5. Generic framework ownership

Everything below is now generic, keeps its previous behaviour, and names no project:

- configuration (`core/config.ts`) and story input parsing;
- requirement discovery and the Azure DevOps harvest, HTML normalization and test-step formatting (`core/ado/`);
- analysis, test design, independent review, source-pack construction and coverage (`core/analyze.ts`, `core/pipeline.ts`, `core/prompt.ts`, `core/generate/`);
- schemas, validation and output rendering (`core/schemas/`, `core/validation/`, `core/output/`);
- approval workspaces, artifact storage, run loading, the publication plan, conventions, destination, the registry, the guarded writer and execution (`core/publish/`);
- execution planning, derivation, results and the execution engine (`core/execution/`);
- browser startup, the authentication checkpoint, profile locking, the MCP client and server, the tool inventory, observation collection, URL validation, Edge detection and both guards (`core/browser/`);
- the Claude runtime, session descriptors, child environments, process handling and run IDs (`core/runtime/`);
- the Workspace server, its security, job queue and views (`core/server/`).

Two helpers were rescued from SM1 ownership because the generic engine, server and doctor already depended on them: `edgeVersion` (now `core/browser/edge.ts`) and `newRunId` (now `core/runtime/ids.ts`). Both are unchanged, and `check.ts` re-exports them so its own surface is the same.

## 6. SM1-specific implementation ownership

`src/projects/sm1/` now owns:

| File | Contents |
|---|---|
| `policy.ts` | the trusted SM1 policy, the synthetic environment record, the data policy, the patient-context vocabulary, and the `ENVIRONMENTS` Execute-tab list |
| `knowledge.ts` | the Milestone 4A application knowledge (`APPLICATIONS`, `ApplicationKnowledge`) and the re-export of the patient-context vocabulary |
| `browser-check/check.ts` | the Milestone 4A discovery sequence (Orion, then Compass) |
| `browser-check/config.ts` | `Sm1BrowserCheckConfig` and `loadBrowserCheckConfig` (both SM1 applications, Devtest only) |
| `browser-check/prompts.ts`, `report.ts` | the discovery session prompts and the check's reporter |
| `browser-check/cli.ts` | the `sm1:browser-check` / `gatekeeper browser-check` implementation |
| `browser-check/__tests__/check.test.ts` | the orchestrator tests, moved with the code they cover |

**Inverted ownership, checked.** R.4 had already made `src/projects/sm1/policy.ts` the source of the SM1 environment and data-policy constants; it imports nothing from `src/sm1`, and that was verified rather than assumed. R.5 removed the remaining coupling in the other direction, where the *generic* modules reached into SM1:

- `locateUrl`, `navigationAllowed` and `environmentOf` no longer default their policy argument to `SYNTHETIC_ENVIRONMENTS`, and `environmentOf` no longer defaults to SM1's unsupported-environment rule. Every production caller already passed the selected project's policy; only one test relied on the defaults and now passes the SM1 policy explicitly.
- `policyCurrent` and `evaluatePlan` no longer default to `SM1_POLICY`. Every caller already passed `project.policy`.
- `PATIENT_CONTEXT` existed twice, in `execution/knowledge.ts` and in the trusted policy. The two regular expressions were compared and are identical; the copy was deleted and the trusted policy is the single source. No independent mutable copy of a policy constant remains.

## 7. Dependency direction

Allowed, and now enforced by `src/gatekeeper/__tests__/structure.test.ts`:

```
src/sm1 (shims)  ──►  canonical implementations          (never the reverse)
src/projects/sm1 ──►  src/gatekeeper/core, src/gatekeeper/projects, src/projects/types
src/gatekeeper/core ──► src/gatekeeper/{projects,env,identity}, src/projects/types, src/utils/ado
src/gatekeeper/cli.ts ──► src/gatekeeper/core, src/projects/implementations  (composition root only)
src/projects/implementations.ts ──► src/projects/sm1/**   (the one module that may name project code)
```

Four tests pin this:
- the generic core imports no project implementation and no legacy shim;
- no canonical module imports `src/sm1`;
- only `src/projects/implementations.ts` names `src/projects/sm1/**` (the dispatcher goes through the capability registry);
- every file under `src/sm1` is a shim whose forwarding target exists.

**Capability dispatch.** `core/capabilities.ts` declares the contract (`ProjectImplementations`, `capabilityOf`) and imports no project. `src/projects/implementations.ts` registers SM1's browser check behind a lazy `require`, so no other command loads the browser stack. `capabilityOf` requires *both* the profile capability and a registered implementation, so a profile alone never conjures code and registered code is unreachable for a project that does not declare the capability. The synthetic sandbox project declares no `browser-check` capability and is therefore rejected at the dispatcher as well as in `loadBrowserCheckConfig`.

**Circular dependencies.** The import graph was analysed before and after. Both have exactly the same 10 cycles: eight are React component/`App.tsx` type cycles in the UI and two are pre-existing type-only cycles (`runtime/claude.ts` ↔ `runtime/session.ts`, `gatekeeper/cli.ts` ↔ `compatibility/cli.ts`). **R.5 introduced no new cycle and removed none.**

## 8. Canonical symbol names

**No symbol was renamed in R.5.** This was a deliberate decision: the milestone already moves 87 files, and a simultaneous rename of `Sm1Config`, `loadSm1Config`, `Sm1CliDeps`, `sm1EnvSources` and similar would make the diff impossible to review against the frozen contracts, with no behavioural gain. The names are display-neutral internal identifiers; the user-visible product name is already Gatekeeper.

Names that must stay SM1-specific regardless, and did: `SM1_POLICY`, `SYNTHETIC_ENVIRONMENTS`, `DATA_POLICY`, `Sm1BrowserCheckConfig`, `loadBrowserCheckConfig`, the `sm1-legacy` publication identity, `sm1ActionId`, the `SM1_*` settings and guard handoff variables, the `sm1_session` cookie and the `x-sm1-csrf` header.

Renaming the genuinely generic symbols with deprecated compatibility exports is recommended for R.6 (section 22).

## 9. Legacy compatibility shims

66 files remain under `src/sm1`, all of them thin:

- **61 re-export shims**, each `export * from '<canonical>'` with a comment. Four of them also re-export the project-owned part of a split module: `browser/config.ts` (the SM1 browser-check configuration), `browser/environments.ts` (the SM1 data-policy constants), `execution/knowledge.ts` (the SM1 application knowledge) and `execution/service.ts` (`ENVIRONMENTS`).
- **5 entry wrappers** (`cli.ts`, `publish/cli.ts`, `browser/cli.ts`, `execution/cli.ts`, `server/main.ts`), which re-export the canonical module and call its exported `main()` only under `require.main === module`.

A shim holds no logic, no configuration, no state and no authorization decision, and importing one has no side effect. A test asserts all of this mechanically: at most five code lines per file, each matching a re-export, the entry import or the direct-execution guard, with no `process.env`, file read, spawn or constructor. Another test imports legacy and canonical paths side by side and asserts every export is the *same object*. A third imports a legacy entry wrapper (proving no side effect) and then runs it as a subprocess, which still exits 64 on a usage error.

There is exactly one canonical implementation per service: no original was left beside a copy.

**Intentionally supported legacy paths:** every module path under `src/sm1/` that existed before R.5, except the two guard executables (section 11).

## 10. Runtime executable path changes

| Resolution | Before | After |
|---|---|---|
| Browser guard (`GUARD_SCRIPT` in `browser/agent.ts`) | `__dirname/guard/browserGuard.ts` under `src/sm1/browser` | the same expression, now under `src/gatekeeper/core/browser` |
| Write guard (`GUARD_SCRIPT` in `publish/mcpWriter.ts`) | `__dirname/guard/mcpWriteGuard.mjs` under `src/sm1/publish` | the same expression, now under `src/gatekeeper/core/publish` |
| `WORKSPACE_REPO_ROOT` (`server/main.ts`) | `path.resolve(__dirname, '..','..','..')` — depth-dependent | `SOURCE_REPO_ROOT` from `gatekeeper/identity.ts` |
| e2e fixture server repository root | `path.resolve(__dirname, '..','..','..','..')` — depth-dependent | `SOURCE_REPO_ROOT` |
| Playwright `webServer` command | `npx tsx src/sm1/server/__tests__/e2eFixtureServer.ts` | `npx tsx src/gatekeeper/core/server/__tests__/e2eFixtureServer.ts` |
| Fake Claude fixture path in `gatekeeper/__tests__/runtime.test.ts` | `../../sm1/__tests__/fixtures/fake-claude.mjs` | `../core/__tests__/fixtures/fake-claude.mjs` |

Both guards keep their folder-relative expression, so they moved together with their owning module and no path string had to be re-derived. Skill paths, the artifact root, project profiles and configuration discovery all resolve from the repository root, not from a source depth, and were unaffected. `SOURCE_REPO_ROOT` and the registry's `INSTALL_ROOT` did not move and are unchanged.

The two depth markers were the only obsolete source-path markers, and both are gone. A test now asserts `WORKSPACE_REPO_ROOT === SOURCE_REPO_ROOT === <repository>` and that the repository has a `package.json`.

## 11. Guard relocation verification

Guards were treated as executables, not as modules:

- Each moved with its owning module, so `GUARD_SCRIPT` still resolves next to it. A test asserts the exact canonical path of both.
- **No shim was left at either old path, and the empty `src/sm1/publish/guard` and `src/sm1/browser/guard` folders were removed.** A stale guard file at an old path could be executed by an old configuration, so a test asserts neither folder exists.
- The existing subprocess tests still spawn the real guard with plain Node from the new path and pass unchanged: the browser guard's allow/deny/log/fail-closed test and the write guard's authorization tests.
- A new test runs the write guard as a subprocess with no authorization file configured and asserts it does not answer `allow`. It fails closed from its new location.
- Guard invocation arguments, policy validation, the hash pinning and the permission boundaries were not touched.

## 12. CLI compatibility

The launcher chain `gatekeeper.cmd` → `bin/gatekeeper.cjs` → `src/gatekeeper/main.ts` → `src/gatekeeper/cli.ts` is unchanged, and the launcher still resolves and verifies the repository from its own location without changing directory. Verified from the system temporary folder, through the full quoted path (the repository path contains spaces), in section 20.

## 13. Package script aliases

Every `sm1:*` and `ado:*` script still exists. Only one body changed.

| Script | Body | Note |
|---|---|---|
| `sm1`, `sm1:analyze`, `sm1:generate` | `tsx src/sm1/cli.ts …` | unchanged, runs the entry wrapper |
| `sm1:workspace`, `sm1:publish` | `tsx src/sm1/publish/cli.ts …` | unchanged |
| `sm1:ui`, `sm1:ui:dev` | `tsx src/sm1/server/main.ts` | unchanged |
| `sm1:browser-check` | `tsx src/sm1/browser/cli.ts` | unchanged |
| `sm1:execute` | `tsx src/sm1/execution/cli.ts` | unchanged |
| `sm1:ui:build`, `sm1:ui:test` | unchanged | |
| `ado:*` | unchanged | |
| **`sm1:test`** | **`npm run gatekeeper:core:test`** | **the only changed body**: the core tests moved with their code, so this name is now an alias that runs the same inventory |
| `gatekeeper:test` | `node --import tsx --test "src/gatekeeper/__tests__/**/*.test.ts"` | narrowed so it cannot also pick up the core suite |
| `gatekeeper:core:test` | `node --import tsx --test "src/gatekeeper/core/**/*.test.ts" "src/projects/**/*.test.ts"` | new canonical name |
| `gatekeeper:ui`, `gatekeeper:ui:dev`, `gatekeeper:ui:build`, `gatekeeper:ui:test` | `npm run sm1:ui…` | new canonical aliases |

Aliases are one level deep and never recursive; a test asserts each alias is exactly `npm run <target>`, that the target exists, and that the target does not call back into the alias. Exit codes are unchanged. No test runs twice because of an alias, and the suites are never summed as separate coverage.

The unified `gatekeeper` CLI remains the preferred interface, and no existing npm-based workflow has to change.

## 14. Test relocation and test discovery

Tests moved with the code they cover:

| From | To | Tests |
|---|---|---|
| `src/sm1/__tests__/*.test.ts` (9 files) | `src/gatekeeper/core/__tests__/` | core suite |
| `src/sm1/__tests__/fixtures/` (8 files) | `src/gatekeeper/core/__tests__/fixtures/` | fixtures, unchanged |
| `src/sm1/server/__tests__/` (2 files) | `src/gatekeeper/core/server/__tests__/` | server tests and the e2e fixture server |
| the "browser check orchestrator" block of `browser.test.ts` | `src/projects/sm1/browser-check/__tests__/check.test.ts` | 5 tests |

Counts, explained exactly:

| Suite | Before | After | Why |
|---|---|---|---|
| `gatekeeper:test` | 228 | **242** | +2 in `compat.test.ts` (alias equivalence, test-file discovery) and +12 in the new `structure.test.ts` |
| `gatekeeper:core:test` (= `sm1:test`) | 216 | **216** | unchanged: the same tests at new paths, including the 5 split out to the SM1 project |
| `ado:test` | 35 | **35** | untouched |
| `sm1:ui:test` (= `gatekeeper:ui:test`) | 12 | **12** | untouched |
| Total | 491 | **505** | +14 new R.5 tests |

No test was deleted, renamed away or weakened, and no fixture or golden value changed. A new test walks `src/` and asserts every `*.test.ts` matches exactly one suite's glob, so a file can be neither omitted nor executed twice.

## 15. Workspace build compatibility

The React and Vite architecture, the Express server, every API route, the session cookie `sm1_session`, the CSRF header `x-sm1-csrf`, the Host and Origin checks, the strict CSP, the port configuration and the Execute and Results behaviour are unchanged. `orionHost` and `compassHost` remain in the environment response as R.5 requires; replacing them with the generic `applications` array stays R.6 work, and no project switching or redesign was added.

The five frontend type imports in `ui/src/api.ts` now point at `src/gatekeeper/core/…`. Vite's root and asset resolution and both TypeScript project configurations needed no change (no path aliases are used). `npm run sm1:ui:build` and the UI suite were run after the server move, and the Workspace was started through the launcher (section 20).

## 16. Narrow text corrections

Both approved corrections are implemented with regression tests.

**Destination product field.** `resolveDestination` takes the product field of the selected project (`project.fields.product`) and names it in the "story has no product" warning. For SM1 that field is `Custom.Product`, so the message is byte-identical and no stored plan, hash or digest can change; a test pins the SM1 text exactly and checks that another project sees its own field and never SM1's. No publication artifact was rewritten.

**URL validation messages.** `validateAppUrl` no longer echoes the configured host or path. It names the setting and the host or route the *trusted policy* expects, and explains that the configured value does not match. The validation rules are unchanged: https only, no credentials, no port, exact host, exact route prefix. A test asserts the rejected value never appears in the message, that the setting name still does, and that the policy's expected host still does. No host or route check was relaxed, and no broader rebranding was done.

## 17. Remaining namespaced publication verification limitation

Unchanged from R.4 and deliberately not addressed here: the compatibility inspector can check only the *format* of a `namespaced-v1` publication key, because the Azure DevOps target metadata the key binds is not stored with every record. **Format-only verification does not prove the integrity of a namespaced key.** SM1's historical identity is unaffected and remains fully verifiable, because `sm1-legacy` keys are recomputable from the story, run and case alone.

Independent verification of a namespaced key would need all of: project ID, Azure DevOps organization, Azure DevOps project, test plan ID, story ID, generation run ID, local case ID and the publication identity strategy.

No publication schema, approval hash or identity strategy was changed in R.5. A backward-compatible schema addition recording that metadata is recommended **before a second real project is onboarded**, not as part of a structural move.

## 18. Historical compatibility results

The inspector was run after stages C, D and at the end; the artifact tree was snapshotted before and after the whole milestone.

| Scope | Checks | Findings | Status | Before vs after |
|---|---|---|---|---|
| All stories | 1655 | 131 (PASS 100, INFO 31, FAIL 0) | PASS, exit 0 | identical |
| Story 189489 | 212 | 17 (PASS 15, INFO 2) | PASS, exit 0 | **byte-identical report** |
| Story 203219 | 1085 | 92 (PASS 67, INFO 25) | PASS, exit 0 | **byte-identical report** |
| Story 203334 | 358 | 21 (PASS 18, INFO 3) | PASS, exit 0 | **byte-identical report** |

- **Artifact snapshot** (path, kind, size, modification time and SHA-256 per entry): before 316 entries (234 files, 82 folders, 0 links), digest `bdd736438fabbcdf`; after identical, 0 differences. Modification times and directory contents are unchanged.
- There were **no additive diagnostics** this time: the reports are the same bytes, not merely equivalent.
- **Publication 4c4fbd remains approved and unapplied**, untouched. Publication markers, plans and approvals are unchanged and still readable. The two historical execution plans keep their previous 4B.1 lifecycle state (INFO: reassessment needed before execution).
- Nothing was repaired, re-hashed, reassessed or invalidated, and no historical provenance field was rewritten. Where a stored manifest records a historical command literal such as `tsx src/sm1/cli.ts`, that is historical provenance and is left exactly as written; the current runtime resolves its own modules independently of it, and that legacy path still runs.

## 19. Policy fingerprint comparisons

SHA-256 of `JSON.stringify` of each value, recomputed through the new canonical paths and compared with the pre-R.5 capture. **Every line is identical.**

| Value | Fingerprint |
|---|---|
| `SYNTHETIC_ENVIRONMENTS` | `5b29a76b1941f30f0ef61c6ca2fffbd31c8a8cfdda03a185a99377220162d593` |
| `DATA_POLICY` | `a239b27f0f3a9e13e256a9d2d65a322174e9c0bd3ccac8f6202d03e9278df285` |
| project context `environmentPolicy` / `dataPolicy.record` | equal to the two above |
| `APPLICATIONS` and `applicationKnowledge(sm1)` | `17deb03f402fd63be634d6dc2959d9a19bf9401b2de9a593e7f53417966c76b3` |
| Execute tab `ENVIRONMENTS` | `39284f138403e7c7acac8ae81d3f952fb21c2afa18f4d3a1636bce11cd2e6cdb` |
| whole `SM1_POLICY` | `5d4fd3f6d905693018286138ac76b5358e2e710e88d43ffded6d21578425afdf` |
| SM1 profile `project.json` | `bd2b75b92b6b065ba52674671a70a54f713979e060f5cb2b2d4d03d86f4d0b11` |

Golden publication identity, from synthetic inputs (story 1001, run `20260101T000000Z-abcdef`, case `TC-001`):

| Value | Result |
|---|---|
| SM1 key | `532d5de219378ffb3d62093a840842be89e33e1b8734d3b0675949d7ad87acef` |
| SM1 marker (identity module and `adoFormat`) | `sm1-1001-532d5de21937` |
| SM1 provenance author | `SM1` |
| namespaced key / marker (synthetic sandbox) | `065ba659…eb74` / `gk-sandbox-1001-065ba6594496` |

Also identical: both SM1 browser profile paths (`…\sm1-aification\playwright-profiles\<env>-msedge`), all six child-environment allowlists (47 names for the five Claude profiles, 29 for `playwright-mcp`), `ALL_ADO_TOOLS`, `DISCOVERY_TOOLS`, `WITHHELD_TOOLS`, `EXECUTION_TOOL_NAMES`, `EXECUTION_WITHHELD_NAMES`, the Playwright MCP version `0.0.86`, the browser tool prefix, the artifact root, the five skill paths and the capability list. `baseline.test.ts` passes with its expectations unweakened.

## 20. Actual final test results

| Command | Result |
|---|---|
| `npm run typecheck` | clean (exit 0), backend and UI |
| `npm run gatekeeper:test` | **242 pass, 0 fail** |
| `npm run gatekeeper:core:test` | **216 pass, 0 fail** |
| `npm run sm1:test` (alias) | same 216 (not counted twice) |
| `npm run ado:test` | **35 pass, 0 fail** |
| `npm run sm1:ui:test` / `gatekeeper:ui:test` | **12 passed** (build + headless Chromium against the fixture server) |
| **Distinct total** | **505** |

Launcher and CLI, all run from the system temporary folder through the full quoted path:

| Command | Exit | Observed |
|---|---|---|
| `--version` | 0 | `Gatekeeper 0.1.0` |
| `--help` | 0 | product header, `Project: SM1 (applications Orion, Compass)` |
| `project list` | 0 | `sm1  SM1  applications: Orion, Compass  (default)` — the sandbox never appears |
| `doctor` | 0 | 90 lines, Project section present, `0 error(s), 0 warning(s), 1 not checked` |
| `doctor --json` | 0 | standalone JSON |
| `doctor --artifacts` | 0 | section 18 |
| `doctor --artifacts --json` | 0 | parsed: 1655 checks, 131 findings |
| `results --story 189489` | 0 | read-only summary |
| `results --story 189489 --project SM1` | 0 | byte-identical to the previous line |
| `--project nope doctor` | 64 | rejected, no fallback |
| `--project sandbox doctor` | 64 | the test fixture is not in the real registry |
| `gatekeeper workspace` | — | started on 127.0.0.1:5174 as project SM1; `/api/settings` without the session cookie → 401; a foreign `Host` header → 401; stopped cleanly |

No ADO call, Claude session, application browser or write of any kind occurred.

## 21. Remaining coupling

- **Deliberate SM1 ownership** (not coupling): the Milestone 4A browser-check sequence, its configuration and prompts. No generic browser discovery was implemented, as instructed.
- **Historical configuration shape:** `BrowserCheckConfig` still carries optional `orion` and `compass` fields, which `Sm1BrowserCheckConfig` narrows to required. Generalizing the shape to the project's `apps` map is R.6 work.
- **Workspace response fields:** `orionHost` and `compassHost` remain alongside the generic `applications` array, by instruction.
- **Internal symbol names:** `Sm1Config`, `loadSm1Config`, `Sm1CliDeps`, `sm1EnvSources` and similar generic symbols keep SM1 names (section 8).
- **Frozen identifiers:** `artifacts/sm1`, the `sm1-aification` profile root, `sm1ActionId`, `sm1_session`, `x-sm1-csrf`, the `SM1_*` settings and guard variables, the `sm1-<story>-<hash12>` marker, the "Created by SM1" provenance and the legacy npm script names. These are stored contracts and are not coupling to remove.
- **The legacy shim surface** itself: 66 files that exist only for compatibility. Retiring them needs an owner decision about when legacy import paths may stop working.
- **Cucumber automation** (`src/pages`, `src/steps`, `src/support`, `src/features`) and `src/utils/ado` were not reorganized, as instructed.

## 22. Recommendations for R.6

1. **Canonical symbol names.** Rename the generic SM1-named symbols (`Sm1Config` → `GatekeeperConfig`, `loadSm1Config` → `loadGatekeeperConfig`, `Sm1CliDeps` → `GatekeeperCliDeps`, `sm1EnvSources` → `frameworkEnvSources`) with deprecated compatibility exports, now that the file structure is stable and the diff would be readable on its own.
2. **Generalize the browser-check configuration shape.** Replace the optional `orion`/`compass` fields with the project `apps` map, keeping `Sm1BrowserCheckConfig` as the SM1 narrowing.
3. **Workspace response.** Move the UI to the generic `applications` array and then retire `orionHost` and `compassHost`.
4. **Namespaced publication metadata.** Add the backward-compatible fields listed in section 17 so the inspector can recompute namespaced keys — before any second real project.
5. **Shim retirement policy.** Decide whether the 66 legacy paths have a removal date, or stay indefinitely. If they stay, keep the structure tests that prove they remain thin.
6. **Deferred owner decisions, still open:** hash-chaining the publication guard logs, recording the reviewer allowlist in force at approval time, and whether a generic browser discovery capability is wanted at all.
