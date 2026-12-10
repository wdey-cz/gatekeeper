# Milestone 4B.4: Azure DevOps execution result publication

**Status:** implemented and mock-tested (2026-12-09). **Not live-verified.** No real Azure DevOps result was published, no real test run was created and test point 737641 was not changed. The live qualification is prepared in section 16 and stops at the live write checkpoint.

**Authorization.** The owner authorized this milestone's implementation, lifting the R.8C feature freeze for this capability only. Defect intelligence, defect creation, defect search and PDF reporting stay deferred and unimplemented. Milestone 5 was not started.

## 1. Executive summary

One explicitly selected, **completed** execution attempt can now publish its **Passed** and **Failed** case outcomes to the existing Azure DevOps test points of those cases.

- Every other outcome (Blocked, NotAutomatable, NotExecuted) is skipped, and its test point is not read or written. Blocked is never published as Failed.
- The mapping comes only from the persisted result and the verified publication registry, and it is confirmed by a live read. Nothing is guessed, and an ambiguous mapping is refused.
- A read-only, hash-bound live preview shows the current and proposed outcomes. Applying needs an authorized reviewer, `ADO_ALLOW_WRITES=true`, the unchanged preview hash and a typed confirmation of the attempt ID in the Workspace.
- Each point is written once through the existing Milestone 3A outcome update. The write is never retried, it is verified by reading it back, and it is recorded locally in `result-publications.json`. The execution results are never modified.
- Duplicate and conflict protection: a verified operation of the same attempt is not repeated, and an older attempt never silently overwrites the outcome that a newer attempt published.
- The Workspace control is a compact section of the existing Results tab. There is no new tab and no console command.

## 2. Mechanism and rationale

The write is `TestManagementService.updateOutcome(input, { apply: true })` (`src/utils/ado/testManagement.ts`, Milestone 3A). It is the existing, owner-approved mechanism for point outcomes, and it was live-validated in the configured sandbox plan on 2026-12-03 (`docs/ADO_TEST_MANAGEMENT_LIVE_VALIDATION.md`). No second ADO client, no MCP write tool and no direct REST path was added.

- It lists the points of the case in the suite, filters them by the explicit point ID and configuration ID, and refuses when exactly one point does not match. Several points are never updated implicitly.
- It returns `unchanged` when the point already shows the requested outcome, so no write is made.
- It PATCHes `testplan/Plans/{plan}/Suites/{suite}/TestPoint` with one `{ id, results: { outcome } }`. As observed live in Milestone 3A, Azure DevOps creates a completed test run for each such change, attributed to the PAT owner. That run becomes permanent history. No separate run lifecycle (create, add results, complete) is needed or implemented.
- It never retries a write. An ambiguous failure (network, timeout, 5xx) is reconciled by reading the point. The read-back gives `updated`, `unverified` or `failed`.
- Authorization kind: `execution-evidence`, with the evidence identifier `<executionId>/<attemptId>/<localCaseId>`.

**Rationale.** The existing mechanism already enforces the single-point, write-gated, never-retried and read-back-verified rules that the brief requires. A run-based mechanism (create run, add results, complete) would add a second, unvalidated write path with partial-run states. The test run ID and result ID that Azure DevOps creates are read back from the point (`results.lastTestRunId`, `results.lastResultId`) and recorded.

Code: `src/gatekeeper/core/execution/resultPublication.ts` (`ResultPublicationService`). It is deterministic and Claude-free: no Claude session is started for result publication.

## 3. Outcome mapping

| Execution outcome | Azure DevOps | Point touched |
|---|---|---|
| Passed | Passed | yes (unless it already shows Passed) |
| Failed | Failed | yes (unless it already shows Failed) |
| Blocked | — (skipped) | no |
| NotAutomatable | — (skipped) | no |
| NotExecuted | — (skipped) | no |

The mapping is the constant `PUBLISHABLE` in the service. A Blocked-only attempt (for example X001) has nothing to publish: its status says so, Preview is disabled in the Workspace, and the service refuses `apply` with `nothing-to-publish`, creating no record.

Only a `completed` attempt with an end time can be published; `running`, `cancelled`, `failed` and `blocked` attempts are refused. An attempt whose stored counts contradict its case outcomes, damaged results, or a results file of another execution are refused as `invalid-state`.

## 4. Test point and configuration handling

For each Passed or Failed result, the local checks run first. Each failure blocks that result only, with its reason, and writes nothing:

1. The result names exactly one ADO test case and exactly one test point (`CaseResult.ado`). None, or several, is blocked.
2. The publication registry (`ado-registry.json`) of the same story and generation run has exactly one entry for the local case with an ADO test case.
3. That entry is `published` and `verified`.
4. Its test case equals the result's test case, and its test point IDs include the result's point.
5. Its plan is the configured plan (`ADO_PLAN_ID`), and it records a suite.

Then the live checks (the preview and the apply both make them):

6. The Azure DevOps test management configuration equals the framework target (organization, project, plan ID and exact plan name). Otherwise the whole preview is refused.
7. The configured plan is read and its exact name verified (`getHierarchy`). The recorded suite must be in it.
8. The points of the case in that suite are read. The result's point must be one of them and must belong to the case.
9. The point must report a configuration. A missing configuration is blocked, never guessed. When the registry recorded exactly one configuration, the live configuration must equal it.
10. The live outcome is the "current outcome" of the preview. When it already equals the proposed outcome, the item is `already-matching` and is not written.

The registry, and not the result's own `configurationIds`, supplies the configuration: execution results record the configuration only when the plan entry had one (X001 and X002 record none), and the live read confirms it. A dossier-sourced mapping (an existing case never published through Gatekeeper) has no verified registry entry, so it is blocked. This is a deliberate decision (section 13).

The client never supplies a point, case, configuration, suite, plan or outcome: the routes accept only the attempt ID in the path, and for apply the preview hash and the override decision (strict bodies; any other field is 400).

## 5. Preview and authorization

- **Local status** (`GET …/attempts/:attemptId/result-publication`): eligibility, mappings and earlier publications from local records only, with no Azure DevOps request. It also returns `writesEnabled`, `adoAvailable` and `actorAuthorized`, which are display flags only.
- **Live preview** (`POST …/preview`, empty strict body): read-only. It makes the reads of section 4 and writes nothing, stores nothing and creates no audit entry. It returns the preview and `previewSha256 = sha256(canonical JSON of the preview)`. The preview includes the attempt's result hash (`sourceResultSha256`), the destination, every item with its current and proposed outcome, and the counts.
- **Apply** (`POST …/apply`, `{ previewSha256, overrideNewer? }`), in order:
  1. The actor must be an authorized reviewer (`SM1_AUTHORIZED_REVIEWERS`, strict: an empty list refuses).
  2. Azure DevOps must be configured, and `ADO_ALLOW_WRITES` must be true.
  3. The hash must be well-formed.
  4. Under the execution lock, the preview is recomputed from fresh live reads. If its hash differs from the confirmed one (the result, the mapping, an earlier publication or the current ADO outcome changed), it is refused as `stale` and nothing is written.
  5. When nothing is eligible or nothing needs writing, it is refused as `nothing-to-publish`.
- In the Workspace, the person must type the attempt ID before "Publish N result(s) to ADO" is enabled. Writes cannot be enabled from the UI.

HTTP errors: not-found 404, invalid-input 400, invalid-state 409, stale 409, nothing-to-publish 409, blocked 422, unauthorized 403, writes-disabled 403.

## 6. Verification

Every write is verified by the 3A read-back. The record item status is:

- `published-verified`: the read-back shows the proposed outcome. The run and result IDs are then read from the point and recorded. If that second read fails, the item stays verified with a note.
- `already-matching`: ADO already showed the outcome (no write).
- `unverified`: the write was sent but the read-back disagreed or failed.
- `failed`: the write was refused, or an ambiguous write was reconciled and the change is absent.

An unverified or failed item is never reported as published.

## 7. Duplicate and conflict protection

- **Operation identity:** `operationKey = sha256(executionId, attemptId, localCaseId, pointId, proposedOutcome)`.
- **Same attempt:** a point already published-verified or already-matching by this attempt is `already-published` in the next preview and is not repeated.
- **Older attempt:** the service collects the verified publications of all executions of the story. When a newer attempt (by `attemptEndedAt`) has already published the point, an older attempt's item is a `conflict`. It is written only with the explicit `overrideNewer` decision (a checkbox in the Workspace), which is recorded in the record. Without it, the item is `conflict-skipped`.
- **A newer attempt may publish over an older one** (normal progression).
- **Earlier failed, unverified or interrupted publication:** the item is offered again only after a new live preview and a new confirmation, with a note naming the earlier record. Nothing is resumed or retried automatically.

## 8. Partial failure

Points are written one at a time, in case order. The first `failed` or `unverified` item stops the publication: the remaining items become `not-attempted` and are never sent. The record is persisted after every item. Record status:

- `complete`: every item was verified, already matching, already published or conflict-skipped;
- `partial`: at least one item was verified and at least one was not;
- `failed`: nothing was verified;
- `in-progress`: interrupted (crash). The inspector reports it as INFO, and the next preview names it.

Nothing is rolled back: a confirmed outcome change stays, and its auto-created test run is permanent.

## 9. Artifact format

`artifacts/sm1/<story>/<run>/executions/<executionId>/result-publications.json` (schema `1.0`, Zod `ResultPublications`):

```text
{ schemaVersion, project, executionId, storyId, generationRunId,
  records: [ { publicationId (RP-0001, RP-0002, …), attemptId, attemptEndedAt, sourceResultSha256, previewSha256,
               actor, startedAt, endedAt, destination { organization, project, planId, planName }, overrideNewer,
               status (in-progress | complete | partial | failed),
               items: [ { operationKey, localCaseId, executionOutcome, adoTestCaseId, suiteId, testPointId, configurationId,
                          previousOutcome, proposedOutcome, observedOutcome, testRunId, testResultId,
                          status, reason, error } ] } ] }
```

- It is written atomically under the execution lock, and is created only by an apply that passes every check.
- The execution audit chain records `result-publication-started` and `result-publication-finished` (counts only).
- The execution manifest lists the file, and its note then says that outcomes of selected attempts were published only through owner-confirmed result publication. Without the file, the manifest is byte-for-byte as before.
- `execution-results.json` and the evidence are never modified.
- No credentials, PAT, headers, URLs or server response bodies are stored. Error texts pass through the client's redaction.
- `gatekeeper doctor --artifacts` recognizes the file (artifact type `result-publication`), read-only. It checks the schema, identity, project tag, record numbering, the attempt reference, the source result hash (a changed result is FAIL) and the outcome mapping (a proposed write for a non-Passed/Failed outcome is FAIL). It reports an interrupted record as INFO and never contacts Azure DevOps.

## 10. Workspace controls

The Results tab now has an **Azure DevOps result publication** section below the case results of the selected attempt.

- **Summary:** the destination (organization, project, plan ID and name), this attempt's counts, the number of mapped results, and the publication status (records of this attempt, or "not published").
- **Notices:** ADO not configured; writes off (the preview still works); actor not an authorized reviewer; or the reason the attempt cannot be published.
- **Local table:** each case with its outcome, ADO case, point, configuration, proposed outcome, status and reason.
- **Preview ADO publication:** the live table adds the current ADO outcome, and the counts show what would be updated, already matches, is already published, is blocked or conflicts.
- **Override:** a checkbox, shown only when there are conflicts.
- **Confirmation:** type the attempt ID; then "Publish N result(s) to ADO". After applying, a summary line shows the record ID, its status, the counts and the ADO test run IDs.
- **Recorded publications:** collapsed, with the fixed wording "Recorded locally at publication time. Not verified against the current Azure DevOps state."

Other text changes: the Results tab notice and the Execute tab's attempt summary say that results are published to ADO only through this section. The section renders React text nodes only.

## 11. CLI

There is no console command. `gatekeeper publish-results` still exits 64 and changes nothing. Its message now points to the Workspace Results tab. Decision: the Results tab is the supported interface, because it shows the live preview and requires the typed confirmation. A console command would be a second confirmation surface that the brief made optional.

## 12. Changed files

**New**
- `src/gatekeeper/core/execution/resultPublication.ts`: the service, schemas and errors.
- `ui/src/tabs/ResultPublication.tsx`: the Results tab section.
- `src/gatekeeper/core/__tests__/resultPublication.test.ts`: core tests.
- `src/gatekeeper/core/__tests__/fixtures/resultPublication.ts`: synthetic fixture.
- `docs/gatekeeper/4B_4_RESULT_PUBLICATION_IMPLEMENTATION.md`: this record.

**Changed**
- `src/gatekeeper/core/server/app.ts`: three routes, two strict bodies and the error mapping.
- `src/gatekeeper/core/execution/service.ts`: the manifest lists `result-publications.json`, with a conditional note.
- `src/gatekeeper/compatibility/report.ts`: the `result-publication` artifact type.
- `src/gatekeeper/compatibility/inspect.ts`: the inspection of result publications.
- `src/gatekeeper/cli.ts`: the `publish-results` message.
- `ui/src/api.ts`: display types.
- `ui/src/tabs/FutureTabs.tsx`: renders the section; notice text.
- `ui/src/tabs/ExecutionResults.tsx`: one attempt summary text.
- `src/utils/ado/__tests__/fakeAdo.ts`: PATCH outcome updates now set synthetic `lastTestRunId` and `lastResultId`. They are present only after an update, so existing tests are unaffected.
- `src/gatekeeper/core/server/__tests__/server.test.ts`: route tests.
- `src/gatekeeper/core/server/__tests__/e2eFixtureServer.ts`: two isolated result-publication fixture servers (port + 2 with writes enabled, port + 3 with writes disabled), so the main fixture's runs are unchanged.
- `ui/e2e/workspace.spec.ts`: two UI tests.
- `docs/gatekeeper/CAPABILITY_STATUS.md`, `README.md`, `AGENTS.md`: status and instructions.

No dependency, environment variable, setting, guard, skill, prompt or tab was added.

## 13. Decisions

1. **Mechanism:** the existing 3A point outcome update (section 2).
2. **Mapping source:** registry-verified publications only. A dossier-sourced existing case (never published through Gatekeeper) is blocked rather than trusted. Extending this needs an owner decision.
3. **Configuration:** from the registry's single recorded configuration, confirmed live. When the registry records several configurations, the live point's configuration is used (the point is explicit), and it must not be null.
4. **Conflict order:** by attempt end time, across all executions of the story.
5. **Stop on first failed or unverified write;** the rest are not attempted.
6. **Records per execution,** beside the results, with audit entries and a manifest refresh.
7. **Preview as POST** with an empty strict body (it makes live reads; it is not a cacheable GET).
8. **No CLI command** (section 11).
9. **Already-matching-only publications:** the backend accepts them (recording a verified match), but the Workspace offers Publish only when at least one write is needed.

## 14. Deviations and limitations

- **Not live-verified.** All tests use the in-memory ADO fake. The 3A write itself was live-validated in Milestone 3A, but not through this service.
- **Run IDs:** reading `lastTestRunId` and `lastResultId` from the point is assumed from the 3A live observation (W8–W11), not re-verified.
- **Attribution:** the auto-created test run is attributed to the PAT owner, not to the confirming reviewer. The reviewer is recorded locally only.
- **Evidence is not uploaded:** no attachment, comment or result field other than the outcome is written. No defect is created or searched.
- **One configured plan:** results mapped to another plan are blocked, never redirected.
- **Interrupted publications** are reported, not resumed or reconciled automatically.
- Unchanged, documented and not fixed (by the brief): D1 (`deriveOutcome` does not enforce `manual-observation` assertions), the runtime counters (O2: stale references counted only on non-error responses), raw-JSON-only entry editing, and the knowledge limitations.

## 15. Validation

All validation is local and synthetic:
- core tests use the real `AdoClient` and `TestManagementService` over the in-memory fake;
- HTTP route tests run over loopback;
- Playwright UI tests run against the isolated fixture servers (headless Chromium, loopback).

No Claude, application browser or live ADO was used, and no real result-publication record was created.

| Check | Before 4B.4 | After 4B.4 |
|---|---|---|
| Backend typecheck (`tsconfig.json`) | pass | pass |
| UI typecheck (`ui/tsconfig.json`) | pass | pass |
| UI build (`sm1:ui:build`) | pass | pass |
| `gatekeeper:test` | 251 | 251 pass, 0 fail |
| `gatekeeper:core:test` (alias `sm1:test`, counted once) | 334 | 372 pass, 0 fail (+33 core, +5 route) |
| `ado:test` | 35 | 35 pass, 0 fail |
| `gatekeeper:ui:test` (alias `sm1:ui:test`, counted once) | 22 | 24 pass, 0 fail (+2) |
| **Total** | **642** | **682** |

**Core tests** (`resultPublication.test.ts`, 33):
- outcome filtering: Passed and Failed mapped, others skipped and untouched; Blocked-only has nothing to publish;
- attempt identity: missing or malformed ID; running, cancelled, failed and blocked attempts; contradictory counts; damaged results; a record of another execution;
- mapping: no or several cases or points; a missing, duplicated, unverified or in-progress registry entry; case, point, plan or suite mismatches; a live point of another case; a missing or differing configuration; a configuration mismatch with the target; ADO not configured;
- authorization: preview and status read-only; writes disabled; unauthorized or no reviewer; malformed hash; stale outcome; stale mapping;
- apply: verified publication with run references, audit and manifest; already matching; provider failure stops without a retry; partial; unverified read-back; interrupted publication; ambiguous write reconciled without a second write;
- duplicates, conflicts and persistence: no repeat; older attempt refused unless overridden; newer over older; reload; inspector PASS and tampered-hash FAIL.

**Route tests** (`server.test.ts`, 5): the local status makes no ADO request; 400 and 404 on attempts; no client-supplied outcome, point, case or configuration (400); stale and nothing-to-publish (409); writes disabled and unauthorized (403); a publication writes exactly `[{ id: 8001, results: { outcome: "passed" } }]` and is listed afterwards, with no PAT in the response.

**UI tests** (2):
- writes disabled: the preview works and no confirmation or Publish control is shown;
- X001 Blocked-only: Preview disabled.
- X002: destination, counts and mappings; live current and proposed outcomes; Publish disabled until the typed attempt ID matches; RP-0001 complete; after a reload the record persists, the items are already published and nothing is offered.

**Artifact preservation** (real tree, read-only):
- `gatekeeper doctor`: exit 0.
- `doctor --artifacts`: PASS, 0 FAIL, external operations 0, local writes 0. Findings unchanged (PASS 138, INFO 40, 0 WARNING). Checks went from 2,182 to 2,186: the optional `result-publications.json` is looked up in each of the 4 execution directories.
- Snapshot: 439 entries before and after, identical; aggregate `d804a7e6…7c27` unchanged.
- Browser artifacts: 35 of 35 hashes unchanged, 35 files.
- No `result-publications.json` exists in the real tree.

## 16. Live qualification preparation (not run)

Stop here until the owner authorizes each step. Nothing below has been done.

**Facts read locally (read-only, 2026-12-09):**
- Execution `E20261209T124915Z-2bc241` of run `20261209T111111Z-d7d30f`, story 203219.
- X001: completed, TC-001 **Blocked**.
- X002: completed, TC-001 **Passed**. Mapping: case 203326, point 737641.
- Registry entry TC-001: `extend`, `published`, `verified`, plan 203113, suite 203116, configuration 12, point 737641.
- No `result-publications.json` exists.

These identifiers are qualification fixtures, not framework defaults. No code contains them.

**Negative case (X001), zero writes:**
1. The owner starts the Workspace (`npm run sm1:ui`), opens story 203219 and run `d7d30f`, opens the Results tab, selects execution `E20261209T124915Z-2bc241` and attempt X001.
2. Expect: "This attempt has no Passed or Failed results", TC-001 `skipped`, and Preview disabled.
3. No Azure DevOps request is made, and no record is created.

**Positive case (X002), one write, needs explicit owner authorization:**
1. Optional: read point 737641 beforehand with the existing read-only command, `npm run ado:get-points -- --suite 203116 --case 203326`, to see its outcome before publication.
2. Select attempt X002. The local table should show TC-001, Passed, case 203326, point 737641, eligible.
3. With writes still disabled, click **Preview ADO publication**. Expect a read-only preview: point 737641, configuration 12, the current outcome (expected `unspecified`, unless it was changed since 4B.2.1C-E), proposed Passed, `would-update`. The writes-off notice is shown, and no Publish button.
4. **Write checkpoint.** Only on explicit owner authorization for exactly point 737641: the owner sets `ADO_ALLOW_WRITES=true` and restarts the Workspace. Agents never change this setting.
5. Preview again, type `X002` and click **Publish 1 result to ADO**. Expect `RP-0001 complete: 1 published and verified`, with an ADO test run ID.
6. Verify independently, read-only:
   - point 737641 shows Passed, with `lastTestRunId` equal to the recorded run;
   - the execution results are byte-identical;
   - `doctor --artifacts --story 203219` passes, with the `result-publication` PASS;
   - a second preview shows `already-published`, and no Publish button.
7. The owner restores `ADO_ALLOW_WRITES` to disabled.

This write changes the point's outcome and creates a permanent completed test run in plan 203113, attributed to the PAT owner. It cannot be undone by Gatekeeper.
