# Milestone R.3: historical compatibility, explicit job metadata and runtime hardening

**Date:** 2026-12-08. **Status:** implemented and validated locally. R.4 has not started.

R.3 adds three things. Each one changes nothing that is already stored.

1. **Compatibility inspector.** A read-only inspector checks every stored artifact with the readers, schemas, hashes and approval rules the workflows already use. It is exposed as `gatekeeper doctor --artifacts`.
2. **Explicit job metadata.** The orchestrator now sets a typed session descriptor for every Claude session, and the Workspace uses it instead of matching prompt text.
3. **Allowlisted environments.** Claude subprocesses get deny-by-default, per-profile environment allowlists in place of "everything except credentials".

The owner's decisions are applied as given:
- `GATEKEEPER_*` names stay, with `SM1_*` aliases. Legacy names are reported only in doctor and Workspace Settings, with no removal date.
- `GATEKEEPER_BROWSER_CHANNEL` stays, and Edge is still mandatory.
- Environment inheritance is tightened.
- Publication 4c4fbd is untouched.
- There was no live execution, no Git operation and no backup.

Earlier records: [PRODUCTIZATION_AUDIT.md](PRODUCTIZATION_AUDIT.md) (R.0), [R1_IMPLEMENTATION.md](R1_IMPLEMENTATION.md), [R2_IMPLEMENTATION.md](R2_IMPLEMENTATION.md).

## 1. Architecture

| Part | File | Role |
|---|---|---|
| Report model | [src/gatekeeper/compatibility/report.ts](../../src/gatekeeper/compatibility/report.ts) | Zod `CompatibilityReport` and `Finding`, status counting, overall status |
| Read-only file access | [src/gatekeeper/compatibility/fsread.ts](../../src/gatekeeper/compatibility/fsread.ts) | `ReadOnlyTree`: relative locations, realpath containment, `lstat` kinds (links are never followed), sorted listing, JSON states (ok, missing, link, outside, unparsable), file hashes |
| Inspector | [src/gatekeeper/compatibility/inspect.ts](../../src/gatekeeper/compatibility/inspect.ts) | `inspectArtifacts`: root, story, run, workspace, registry, publication and execution checks |
| Command | [src/gatekeeper/compatibility/cli.ts](../../src/gatekeeper/compatibility/cli.ts) | `runArtifactsDoctor`, text rendering, exit codes |
| Session descriptor | [src/sm1/runtime/session.ts](../../src/sm1/runtime/session.ts) | `SessionDescriptor`, `SESSION_STAGES`, `STAGE_LABELS`, `sessionStage`, `stageLabel` |
| Child environments | [src/sm1/runtime/childEnv.ts](../../src/sm1/runtime/childEnv.ts) | `buildChildEnv(profile, inherited, set, handoff)`, allowlists, `ChildEnvError` |

The inspector reuses existing code rather than parsing anything a second time. Some of it is newly exported, all without behaviour change:

| Area | Reused or exported code |
|---|---|
| Runs and workspaces | `readRunView` (runs), `Workspace` and `hashOf(TestCase)` |
| Publication | `publicationPlanDigest` (split out of `readPlan`, which now delegates to it), `PublicationResultsRecord` (a Zod mirror of `PublicationResults` with a compile-time equality check), `Registry`, `publicationKeyOf` and the marker formula |
| Audit and reviewers | `inspectAuditChain` (a non-throwing companion of `readAudit`), `reviewerStanding` (the same rule `authorize` applies), `resolveArtifactRoot` and `parseAuthorizedReviewers` (split out of `loadConfig`) |
| Execution | the execution Zod schemas, `evaluatePlan`, `bindingMismatch`, `currentBinding` and `countOutcomes` |

The doctor dispatch lives in [src/gatekeeper/cli.ts](../../src/gatekeeper/cli.ts). `doctor --artifacts` loads the compatibility module lazily. A plain `doctor` keeps its R.1 option shape (`{ json }`).

## 2. Schemas

The report has schema version `1.0` (`COMPATIBILITY_REPORT_VERSION`) and uses strict Zod objects:
- **Report fields:**
  - `reportVersion`, `product`, `projectId`, `generatedAt`;
  - `artifactRoot`, always relative to the repository;
  - `scope` `{ storyId, runId }`;
  - `counts` (stories, runs, workspaces, cases, caseApprovals, publications, registries, executionPlans, attempts, evidence, auditChains, records);
  - `checksPerformed`, `statusCounts` and `findings`;
  - `overallStatus` (`PASS`, `WARNING` or `FAIL`);
  - `externalOperations: 0` and `localWrites: 0` (both literals);
  - `limitations`.
- **Finding:**
  - `id` (`F-NNNN`), `storyId`, `runId`, `publicationId`, `executionId`, `artifactType`;
  - `location`, always relative;
  - `check`, `status` (`PASS`, `WARNING`, `FAIL`, `INFO`, `NOT_APPLICABLE`, `NOT_CHECKED`), `explanation` and `manualInvestigation`.

Every `--json` report is parsed with this schema before it is printed.

## 3. Frozen contracts

The R.1 frozen identifiers are unchanged and were not rewritten:
- `artifacts/sm1`;
- the manifest command literals and schema versions (`1.0` for analysis, `1.1` for generation);
- the `EXECUTION_ENGINE` literals;
- approval hashes and bindings;
- audit chains and publication keys;
- the `sm1-<story>-<hash12>` marker and the "Created by SM1" provenance text;
- the `sm1-aification` profile root and the `<env>-msedge` profile names and locks;
- `DATA_POLICY_VERSION` `'2'`, `sm1ActionId` and the guard handoff names;
- prompt delimiters, skills and scripts;
- the Workspace cookie and CSRF header.

The inspector tests pin these formulas with golden values computed outside the code under test (section 15). The baseline test pins the security policy (section 9). Prompts are not rebranded.

## 4. Verification rules

General rules:
- **Strictly read-only.** There is no `withLock`, which creates folders. The inspector writes nothing, initializes nothing, repairs nothing, re-hashes nothing, reassesses nothing and invalidates nothing.
- **Containment.** Every path is resolved through `realpath` containment. Symbolic links and junctions are reported as FAIL and never followed. References stored inside records (evidence files, review files) are resolved lexically and refused when absolute or escaping.
- **Corruption versus incomplete work.** Corruption is FAIL: a hash mismatch, an unparsable file in a complete record, a broken chain, a mismatched identity or an approval with a wrong hash. Incomplete but valid work is INFO, as is history: an analysis-only run, an open review item, a preview-only or approved-but-unapplied publication, a partial publication, a running attempt or a 4B.1 plan that needs reassessment. Inconsistencies that need a person but are not corruption are WARNING.

What is checked:

| Artifact | Checks |
|---|---|
| Root and story | Known entries; unknown entries are INFO and links are FAIL. The `_guard-validation` folder is INFO. A leftover `.registry` lock is reported. |
| Run manifest | Schema discriminator (analysis `1.0` or generation `1.1`) and identity (story and run). For each listed file: name pattern, no duplicates, present, SHA-256. Required files missing: FAIL for a complete run, INFO otherwise. |
| Workspace | Schema; identity; source run file hashes (`source.designSha256`); unique case IDs; each case content hash; case approvals (section 5); reviewer standing; review file references; audit chain head against the workspace revision. |
| Registry | Publication key and marker formulas; unique keys; publication references (WARNING). Two `new` (creation) entries with the same ADO ID: FAIL. Reuse of an existing ADO case: INFO. Pending or unverified operations: INFO. |
| Publication | Section 6. |
| Execution | Section 7. |
| Evidence | Index schema; containment; presence; SHA-256. Results citing missing evidence: FAIL. Evidence not cited: INFO. |
| Audit chains | `seq` continuity, `prevHash` linkage, each entry's `hash = hashOf(entry without hash)`. The first break is reported with its line and reason. Unparsable lines never abort the inspection. |

## 5. Approval semantics

Each case approval falls into one of four classes:

| Class | Meaning | Status |
|---|---|---|
| Current | The approval binds the case's current revision and content hash | PASS |
| Historical | The approval binds an earlier revision, and the case is no longer in an approved or published state | Counted as history (PASS) |
| Invalid | The approval revision is later than the case revision, or the revision is the same with a different hash | FAIL |
| Inconsistent | Only a historical approval exists, but the case state is `Approved` or `Published` | FAIL |

Reviewer standing uses the same rule as `authorize`. The comparison runs against the current reviewer allowlist, and identities are never printed:
- no allowlist configured: INFO (not checked);
- an approver outside the allowlist: WARNING;
- all approvers on the allowlist: PASS.

A conflict between `GATEKEEPER_AUTHORIZED_REVIEWERS` and `SM1_AUTHORIZED_REVIEWERS` stops the command with exit 1. The message names both variables, never the values.

## 6. Publication identity

For every publication:
1. **Plan.** `publicationPlanDigest` checks the plan schema, its identity and its generation run reference.
2. **Cases.** Each planned case gets its key (`sha256(storyId:runId:localCaseId)`), its marker (`sm1-<story>-<key[0:12]>`) and a uniqueness check.
3. **Approval.** Schema and identity. `planSha256` must equal `hashOf(parsed plan)`: a mismatch is FAIL. Reviewer standing is checked as well.
4. **Results.** `PublicationResultsRecord` validates the schema. The results must not predate the approval, and the identity, plan hash and case references must match. A partial publication is INFO, and a mismatch between results and the registry is WARNING.
5. **Sessions.** Authorizations and guard logs are parsed. Guard logs are not hash-chained, which is a limitation.
6. **Lifecycle.** The local lifecycle state is reported as INFO: plan only, approved but not applied, applied and complete, applied and partial, or applied and failed.

The inspector never contacts Azure DevOps. The tests verify marker discovery and resume against a mocked ADO (`PublishFake`): markers exist only for created cases, and resume keeps the keys.

## 7. Execution plans

Both plan generations are accepted:
- **4B.1** (`EXECUTION_ENGINE_4B1`, no `dataPolicy`): valid, and INFO "data policy not current; reassessment required".
- **4B.2** (`EXECUTION_ENGINE`, data policy 2).

What is checked:

| Area | Checks |
|---|---|
| Plan | Schema, identity, engine and data policy, unique case and action IDs |
| Revisions | Name pattern, schema, revision number matching its ID, no revision later than the plan, missing current snapshot (WARNING) |
| Approvals | Schema, unique IDs, binding identity, case references, an end record for every ended approval, destructive approvals (INFO), standing of write approvers |
| Amendments | An accepted amendment's action must exist in the plan; proposed amendments are INFO |
| Manifest | Mismatches for the plan, approvals, revisions or planner sessions are FAIL, because `persist` refreshes them together. Other listed files are WARNING, because amendments, audit and results can legitimately change between refreshes. |
| Results | Attempt IDs (`X001`, …), the plan reference, running attempts (INFO), case references, `countOutcomes` totals. Dangling evidence is FAIL, and so is a verified assertion without evidence. |
| Summary | Planner session records and the audit chain are checked, and an `evaluatePlan` summary is reported as INFO |

## 8. Browser profile compatibility

These rules are unchanged and are now pinned by `baseline.test.ts`:
- **Profile path:** the default profile is `%LOCALAPPDATA%\sm1-aification\playwright-profiles\<env>-msedge`, and its lock is `<profileDir>.lock` beside it. Locking never creates the profile itself.
- **Custom folder:** an explicit profile folder is the Devtest profile, and other environments get a `-<env>` suffix. It must be outside the repository.
- **Names:** `GATEKEEPER_BROWSER_PROFILE_DIR` and `SM1_BROWSER_PROFILE_DIR` resolve to identical paths for both environments. Different values are a conflict.
- **Channel:** `GATEKEEPER_BROWSER_CHANNEL` and `SM1_BROWSER_CHANNEL` accept only `msedge`, and the error names the variable that was set.

No Edge was launched, no profile was moved or created, and no lock was cleared. The lock test uses a temporary folder.

## 9. Security policy baseline

[src/gatekeeper/__tests__/baseline.test.ts](../../src/gatekeeper/__tests__/baseline.test.ts) pins the following:
- **Fingerprints.** `SYNTHETIC_ENVIRONMENTS` and `DATA_POLICY` are fingerprinted (plain `JSON.stringify` plus SHA-256, cross-checked once with `sha256sum`), together with `DATA_POLICY_VERSION = '2'`, Devtest live-validated and QAstage not.
- **URLs.** Only https, the exact host and the application route are accepted. Credentials, ports, other routes, look-alike hosts, the other environment and production are rejected. Identity providers are never navigable by the agent.
- **Browser.** Edge only (`msedge`), Playwright MCP pinned at `0.0.86` (never `latest`), and the server bound to `127.0.0.1` with snapshot mode `none` and image responses omitted.
- **Tool sets and limits.** The discovery, withheld, execution and execution-withheld tool lists are pinned, and the withheld tools are disjoint from the execution tools. Whole-page snapshots are limited to depth 4.
- **Guard decisions.** The guard enforces the call budget, the depth limit, host limits, risky-element denial, the ban on typing in discovery, expiry, the `sm1ActionId` requirement in execution, input only for approved input actions, and the ban on session controls.
- **Risk floors.** Writes are High, Delete is Critical and Unknown is High. Write approval and Delete denied by default are covered by the existing `execution.test.ts`, which remains unchanged and passing.

The ADO write isolation and reviewer checks are covered by the existing publication and execution suites. A deliberate policy change has to update these values knowingly.

## 10. Job metadata

Before R.3, `server/app.ts` matched `appendSystemPrompt` against `/SM1 execution planner/` and `/SM1 test execution agent/` to label a job's stage. That was removed.

- `ClaudeRunRequest.session?: SessionDescriptor` holds `stage`, with optional `storyId`, `runId`, `publicationId`, `executionId`, `caseId`, `project`, `toolProfile` and `attempt`.
- The stages are RequirementDiscovery, RequirementAnalysis, TestGeneration, TestReview, TestRepair, TestPublication, BrowserDiscovery, ExecutionPlanning, TestExecution and Unknown. A missing or unrecognized stage is Unknown.
- The display labels keep the pre-R.3 strings word for word (for example "test execution (browser session behind the SM1 gateway)").
- Each orchestrator sets its descriptor:

| Orchestrator | Stage |
|---|---|
| `analyze.ts` | RequirementAnalysis |
| `pipeline.ts` | TestGeneration (attempt 1), TestRepair (later attempts), TestReview |
| `workspace.ts` additional review | TestReview |
| `execution/service.ts` planner | ExecutionPlanning |
| `publish/mcpWriter.ts` | TestPublication |
| `browser/check.ts` | BrowserDiscovery |
| `execution/engine.ts` | TestExecution, with the case and attempt |

  `runBrowserSession` always sets `toolProfile: 'browser'` on the descriptor it forwards.
- `JobContext.session()` copies only the typed fields (stage, caseId, executionId, attempt) into `Job.session`.
- **The descriptor is not authorization.** Tools, permissions, environment and guard policy still come only from `toolProfile` and the guard specs. A test checks that every stage yields identical `buildClaudeArgs` and `buildClaudeEnv` output. Cancellation and log sanitization are unchanged and still covered by `server.test.ts`.

## 11. Environment profiles

`buildClaudeEnv(request)` calls `buildChildEnv(profile, request.baseEnv ?? process.env, set, handoff)`:
- **Inherited.** Only `BASE_CHILD_VARIABLES` are kept, matched without regard to case. The original spelling is kept and the first occurrence wins. There is no prefix forwarding. The list covers:
  - the operating system: `SYSTEMROOT`, `SYSTEMDRIVE`, `WINDIR`, `COMSPEC`, `PATH`, `PATHEXT`, `OS`, the processor variables, and the `PROGRAMFILES*`, `COMMONPROGRAMFILES*`, `PROGRAMDATA` and `ALLUSERSPROFILE` family;
  - the user profile: `USERPROFILE`, `HOMEDRIVE`, `HOMEPATH`, `HOME`, `APPDATA`, `LOCALAPPDATA`, `USERNAME`, `USER`, `LOGNAME`, `SHELL` and `XDG_*`;
  - temporary folders: `TEMP`, `TMP`, `TMPDIR`;
  - locale: `LANG`, `LC_ALL`, `LC_CTYPE`, `TZ`;
  - Claude: `CLAUDE_CONFIG_DIR`, `CLAUDE_CODE_GIT_BASH_PATH`;
  - network: `HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY`, `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `SSL_CERT_DIR`.
- **Set by the orchestrator only.** `MCP_CONNECTION_NONBLOCKING` (forced to `0`) and `MAX_MCP_OUTPUT_TOKENS` are set for the tool profiles, and `CLAUDE_CODE_MAX_OUTPUT_TOKENS` when requested. Inherited values of these are never used. Setting any other name throws.
- **Handoff.** `ado-publish` receives only `SM1_GUARD_AUTH_FILE` and `SM1_GUARD_AUTH_SHA256`, and `browser` only `SM1_BROWSER_GUARD_POLICY` and `SM1_BROWSER_GUARD_SHA256`. The values always come from the request's trusted guard spec and are never inherited. A credential-like name or another profile's name throws `ChildEnvError`, naming the variable, never its value. An `ado-read` request that carries a publication spec gets no guard variables.
- **Dropped.** Everything else: `ADO_PAT` (in any case), `*_PAT`, tokens, secrets, passwords, API keys, `SSO_*`, `DEVTEST_*` and `QASTAGE_*` URLs, the reviewer lists, every `GATEKEEPER_*` and `SM1_*` setting, inherited guard values, `NODE_OPTIONS`, and the outer Claude Code session variables (`CLAUDECODE`, `CLAUDE_CODE_SESSION_ID`, `CLAUDE_CODE_ENTRYPOINT` and others).
- **Diagnostics profile.** `gatekeeper doctor` (`probeEnv`) and the browser-check version probe use the same allowlist with no orchestrator variables.
- **Unchanged.** The Playwright MCP server keeps its own pre-existing OS allowlist (`browserServerEnv`).

Before R.3, a listing of variable *names* (never values) showed that the old denylist would have passed unrelated credential-like variables and the outer Claude Code session variables to child sessions. The allowlist closes that gap.

## 12. Runtime requirements

- Nothing new to install, and no new setting. `.env` needs no change.
- Claude sessions depend only on the allowlisted variables. If a corporate proxy or certificate store is needed, `HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY`, `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE` and `SSL_CERT_DIR` are forwarded. A different variable would have to be added to `BASE_CHILD_VARIABLES` deliberately.
- Windows itself adds a few names to every child process (for example `LOGONSERVER` and `USERDOMAIN`), even one given only `PATH`. This was observed locally. They carry no secret, and the end-to-end test measures and tolerates exactly those names.

## 13. Diagnostic usage

```powershell
& "C:\path\to\playwright-test-automation\gatekeeper.cmd" doctor --artifacts
& "C:\path\to\playwright-test-automation\gatekeeper.cmd" doctor --artifacts --json | ConvertFrom-Json
& "C:\path\to\playwright-test-automation\gatekeeper.cmd" doctor --artifacts --story <id> [--run <runId>]
```

- The text report has a header, the inventory, check and status counts, and then the FAIL, WARNING, INFO, NOT_CHECKED and NOT_APPLICABLE findings in that order. It ends with "Overall: X. External operations: 0. Local writes: 0." and the limitations.
- The JSON output stands alone on stdout, with nothing on stderr.
- Windows PowerShell 5.1 `>` redirection writes a byte-order mark into the file. Pipe the output into `ConvertFrom-Json`, or redirect from `cmd.exe`, to get the raw bytes.
- The report is never stored. The command does not need Claude sign-in, ADO, a PAT, Edge or the applications.

## 14. Exit codes

| Code | Meaning |
|---|---|
| 0 | No integrity failure (warnings and INFO allowed), including a story without artifacts (NOT_APPLICABLE) |
| 1 | An integrity failure (FAIL), or a configuration error such as conflicting aliases or an invalid artifact root |
| 64 | Invalid arguments: `--story` or `--run` without `--artifacts`, `--run` without `--story`, a non-numeric story, a malformed run ID, a run that does not exist, an unknown option |

## 15. Test results

Commands: `npm run typecheck`, `npm run gatekeeper:test`, `npm run sm1:test`, `npm run ado:test`, `npm run sm1:ui:test`.

| Suite | R.3 baseline | After R.3 |
|---|---|---|
| typecheck (backend and UI) | clean | clean |
| gatekeeper:test | 154 | **195 pass, 0 fail** |
| sm1:test | 216 | **216 pass, 0 fail** |
| ado:test | 35 | **35 pass, 0 fail** |
| sm1:ui:test (Playwright, fixture server) | 12 | **12 passed** |
| Total | 417 | **458** |

The 41 new tests:
- **`compatibility.test.ts` (23 tests).** They run on a synthetic tree built with the real services and mocked ADO (`fixtures/compatTree.ts`).
  - Golden key, marker, canonical hash, audit entry hash and provenance text, computed with `sha256sum` and not with the code under test.
  - The valid tree with predetermined counts, and before-and-after snapshots proving nothing is written.
  - 4B.1 and 4B.2 plans.
  - Corruption: manifest corruption and traversal, missing and incomplete files, unlisted files and corrupt JSON.
  - Current and historical case approvals, reviewer configuration (empty, other, legacy versus canonical, conflict) and publication approval hashes.
  - Execution invalidation history; marker discovery and resume; key, marker and duplicate-creation failures.
  - Results and evidence; plan hash and revision failures; amendments; audit edits, removals and garbage lines; junction and reference containment.
  - Scope selection, doctor exit codes 0, 1 and 64, and standalone JSON.
- **`runtime.test.ts` (10 tests).**
  - Environments: every profile keeps the required variables (in mixed case) and drops the fake credentials and settings.
  - Orchestrator and handoff rules, refusals without values, case-insensitive dedupe, the diagnostics profile, and a real child process through the fake CLI.
  - Stages: labels, misleading prompt text, no permission gain, `JobManager` recording, and descriptors from every orchestrator (analysis, generation with repair, review, additional review, planning, browser with and without a descriptor).
- **`baseline.test.ts` (8 tests).** Sections 8 and 9.

Existing tests were adapted to the new mechanism without weakening them:
- the fake CLI reads its scenario from an argument, because environment variables no longer pass;
- the e2e fixture server and the engine and publication tests route on `req.session.stage`;
- `env.test.ts` now expects `GATEKEEPER_MODEL` to be dropped from the child environment;
- `compat.test.ts` asserts that `app.ts` no longer tests prompts;
- `cli.test.ts` pins the `--artifacts` option shape.

## 16. Real inspection results

The real `artifacts/sm1` tree was inspected read-only from a folder outside the repository. A separate script recorded path, kind, size, mtime and SHA-256 for every entry, before and after three runs (text, `--json`, `--story 189489`):
- **Snapshot.** Before: 316 entries (234 files, 82 folders, 0 links), digest `bdd736438fabbcdf`. After: identical, 0 differences.
- **Inventory.** 3 stories, 15 runs, 7 workspaces (70 cases, 47 case approvals), 15 publications, 2 registries, 2 execution plans, 0 attempts, 0 evidence items, 9 audit chains, 302 records.
- **Statuses.** 1614 checks: PASS 100, WARNING 0, FAIL 0, INFO 31, NOT_APPLICABLE 0, NOT_CHECKED 0. Overall PASS, exit 0.
- **Publications (local state only).** Five are applied and complete. 4c4fbd is "approved, not applied" and was left untouched. The other nine are plan only.
- **Execution plans.** Both are 4B.1 plans (no data policy), so they are INFO: reassessment is required before execution. They have no results and evaluate as Blocked.
- **Registries.** Duplicate ADO IDs are each one creation followed by reuse (INFO), never a duplicate creation.
- **Story 189489.** 1 story, 6 runs, 1 workspace (12 cases, 0 approvals), 1 publication, 1 audit chain, 9 records. 204 checks: PASS 15, INFO 2. Overall PASS, exit 0.
- **What was printed.** Only names, identifiers, statuses and counts appear in this record. No artifact content, patient-like record or reviewer identity is shown.

An earlier run in this milestone used a different snapshot script, which produced a different digest format. Its entry counts were the same (316, 234, 82), and it also showed no difference before and after.

## 17. Local runtime results

All runs were made from the system temporary folder, outside the repository, through the full path to `gatekeeper.cmd`:

| Command | Exit | Note |
|---|---|---|
| `--version` | 0 | `Gatekeeper 0.1.0` |
| `doctor` | 0 | Presence only |
| `doctor --artifacts` | 0 | Section 16 |
| `doctor --artifacts --json` | 0 | Standalone JSON: no byte-order mark, nothing on stderr, parsed |
| `doctor --artifacts --story 189489` | 0 | Section 16 |
| `doctor --artifacts --story 999999999` | 0 | No artifacts: NOT_APPLICABLE |
| `project list` | 0 | `sm1` (Orion, Compass), default |
| `doctor --story 189489` | 64 | Needs `--artifacts` |
| `doctor --artifacts --story abc` | 64 | Invalid story |
| `doctor --artifacts --verbose` | 64 | Unknown option |
| `doctor --artifacts` with conflicting fake reviewer aliases | 1 | The message names both variables and their sources, never the values |

Exit 1 for an integrity failure is shown on the synthetic tree in `compatibility.test.ts`, by appending a byte to a listed run file (FAIL "manifest hash").

Restricted-environment Claude checks used `buildChildEnv('diagnostics', process.env)`: 27 names were kept and 97 dropped. Only names were counted, never values.
- `claude --version`: exit 0, `2.1.335 (Claude Code)`.
- `claude auth status --json`: exit 0, `loggedIn: true`. Only that field was read.

No prompt was sent, and no connector was used.

## 18. Limitations

- Live Azure DevOps state is not inspected: local records do not prove what exists in Azure DevOps.
- Publication guard logs are parsed but not hash-chained, so they cannot be proven unmodified.
- The execution manifest is refreshed only with the plan, approvals and attempts, so a mismatch for amendments, audit or results is a WARNING, not a FAIL.
- Reviewer standing is checked against the *current* allowlist, not the allowlist in force when the approval was given.
- Connector availability under the restricted environment (a headless ADO MCP read) was not verified. That is deferred to R.7. No live analysis, publication, browser or execution session was run in R.3, so the allowlist is verified with the local fake CLI and the two harmless commands only.
- Windows adds a few names (`LOGONSERVER`, `USERDOMAIN` and others) to every child process. The allowlist cannot remove them.
- The Playwright MCP server environment (`browserServerEnv`) was left as it was. It is a separate OS allowlist that also forwards `PLAYWRIGHT_BROWSERS_PATH`, `NPM_CONFIG_CACHE` and `DISPLAY`.
- QAstage is still not live-verified, and no Edge was launched in R.3.

## 19. R.4 prerequisites

- Project profile defaults (R.4) must keep the frozen identifiers and the baseline in sections 8 and 9. A profile that changes a fingerprinted value must update `baseline.test.ts` deliberately, with the owner's decision.
- Any project setting a Claude session needs must be passed explicitly by the backend. It must not be added to the child allowlist.
- New Claude sessions must set a `SessionDescriptor`. Prompt rebranding stays a separate, explicit decision.
- `gatekeeper doctor --artifacts` should be run before and after any R.4 migration. Equivalent configurations must still produce a PASS report with unchanged counts.
- Open decisions for the owner:
  - whether to hash-chain the publication guard logs;
  - whether to record the reviewer allowlist in force at approval time;
  - whether the Playwright MCP server should use `childEnv.ts` as well.
