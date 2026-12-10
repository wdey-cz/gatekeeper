# Milestone R.8B-A: Contributor publication provenance integration

Date: 2026-12-09. Local, read-only milestone. No Git operation, Azure DevOps call, Claude session, application browser, execution plan, approval or publication was made.

## 1. Contributor attribution

The ideas integrated here come from **ssrivastava-cz**, pull request #1 in `wdey-cz/playwright-test-automation` (reviewed commit `0219aee6a7118ce7c46793b1c8b9a77d2ddae795`, assessed in [R8A_CONTRIBUTION_ASSESSMENT.md](./R8A_CONTRIBUTION_ASSESSMENT.md)):

- the **Execution Design** concept: showing, before execution, where a story's cases were published;
- the **publication provenance display**: suite ID, suite path and publication identity next to execution;
- the **supplementary Test Resources** concept (Knowledge and Existing Test Suite), which remains deferred (section 12).

**Original PR versus this adaptation.**
- **The original PR** added an Execution Design tab with its own story selector, a recursive scan of the story folder for `publication-results.json`, a "lexically newest file" selection, and Test Resources inputs held only in frontend state. It did **not** implement execution optimization, resource retrieval or resource ingestion.
- **The Gatekeeper adaptation** reimplements only the provenance display, inside the existing Execute tab, on the existing publication listing, scoped to the selected generation run. None of the PR's code was merged, cherry-picked or copied.

## 2. Accepted and rejected functionality

| Contributor element | Disposition in R.8B-A |
|---|---|
| Publication provenance display | **Accepted, adapted**: the "Recorded publication provenance" section of the Execute tab |
| Suite ID and path | **Accepted, adapted**: proposed and applied suites shown separately, for every publication of the selected run |
| "Several results exist" notice | **Accepted, adapted**: every publication is listed; differing plans or suites are warned about and never selected |
| Execution Design tab | **Rejected** (duplicate navigation); no new tab |
| Story/artifact selector and `GET /api/execution-design/artifacts` | **Rejected** (duplicate of the global selection and `GET /api/stories`) |
| Recursive `publication-results.json` scanner, lexical-newest selection, partial Zod schema | **Rejected** (wrong-run selection, silent truncation, second parser) |
| Test Resources inputs and styles | **Deferred** to R.8B-B; no placeholder UI |
| "Optimized execution plan" (PR description only) | Not implemented by the PR and not implemented here |

## 3. Canonical source changes

| File | Change |
|---|---|
| `src/gatekeeper/core/server/views.ts` | `listPublications` hardened (section 4). New exported types `PublicationListEntry`, `RecordedDestination` and `RecordedResults`. It now takes the bound `ProjectContext` |
| `src/gatekeeper/core/server/app.ts` | The existing `GET /api/stories/:storyId/publications` route passes `config.project`. No new route, and the capability check (`publish`) is unchanged |
| `ui/src/api.ts` | `PublicationSummary` gains the additive fields (`valid`, `issues`, `destination`, `results`) |
| `ui/src/tabs/ExecuteTab.tsx` | New `PublicationProvenance` section between "Execution context" and "Approved test cases" |
| `src/gatekeeper/core/__tests__/fixtures/publications.ts` | New synthetic builders for schema-valid plan, approval and results records |
| `src/gatekeeper/core/server/__tests__/publications.test.ts` | New: 10 listing tests (suite `gatekeeper:core:test`) |
| `src/gatekeeper/core/server/__tests__/server.test.ts` | The existing preview test also asserts the new fields, the malformed-record behavior and the project scope |
| `src/gatekeeper/core/server/__tests__/e2eFixtureServer.ts` | Seeds five synthetic publication records for run A |
| `ui/e2e/workspace.spec.ts` | 2 new UI tests |
| `AGENTS.md`, `docs/gatekeeper/CAPABILITY_STATUS.md`, this file | Documentation |

There are no new routes, dependencies, settings, capabilities, schemas, schema versions or record formats. No trusted policy, guard, gateway, approval or publication code changed. `R8A_CONTRIBUTION_ASSESSMENT.md` is unchanged as the historical assessment.

## 4. Publication listing hardening

**Before.** `listPublications` read the plan, approval and results JSON of every publication folder with `readJsonIfExists` and no validation.
- A file that was not valid JSON made the whole listing fail (mapped to a misleading 400 "Malformed JSON body").
- A file with the wrong shape passed through as if it were valid.
- `approved` meant "an approval file exists".

**After.** It reads only the known layout `<root>/<story>/publications/<PUBLICATION_ID>/`, through the read-only `ReadOnlyTree` of the R.3 compatibility inspector:
- Links and junctions are reported and never followed.
- Every file must resolve, by real path, inside the artifact root.
- Directory names must match `PUBLICATION_ID`.
- The story ID is asserted.
- If the story folder or its `publications` folder is itself a link or not a regular folder, the request is refused with a store error (no path in the message). It is never followed and never turned into an empty list.

**Validation, using the authoritative schemas and checks only:**

| Record | Check |
|---|---|
| Plan | `publicationPlanDigest` (plan schema 1.0, and the SHA-256 that an approval must name); `checkRecordProject` (untagged plans accepted only in the historical SM1 namespace; another project's plan refused); plan publication ID equals the folder name; plan story equals the requested story; `RUN_ID` format of the generation run |
| Approval (optional) | `PublicationApproval`; same publication ID; `planSha256` equals the plan's digest |
| Results (optional) | `PublicationResultsRecord`; same publication, story and run as the plan; same plan hash; an approval file must exist; every result case must be in the plan |

**The destination.** The plan's `destination` is typed with `z.custom` and has no runtime schema. Its fields (`planId`, `mode`, `suite`, `proposedSuite`) are therefore read defensively for display: wrong types become null, never coerced. No second destination schema was introduced.

**Response.** The response is additive: every previous field is kept, with these refinements:
- `approved` is true only for a valid approval bound to this plan;
- `status` is `preview`, `approved`, `complete`, `partial`, `failed` or, new, `invalid`;
- `suite` is reported only from valid results.

New fields:
- `valid` and `issues`: fixed sentences, never paths or exception text;
- `destination`: the proposed destination recorded in the plan;
- `results`: status, cancelled, attempt count, last attempt time, and published, failed and skipped case counts.

The order remains display-only (newest plan first, publication ID as tie-break); nothing is selected. Nothing is written, repaired, re-hashed or migrated.

## 5. Lifecycle states versus corruption

| Stored state | Listed as |
|---|---|
| Plan only | `preview`, valid; no applied suite |
| Plan + valid approval, no results | `approved`, valid; shown as "approved, not applied" in Execute |
| Plan + approval + valid results | `complete`, `partial` or `failed`, valid, with the recorded suite and counts |
| Missing approval or missing results | Not corruption; a lifecycle state |
| Plan missing, unparsable, schema-invalid, of another project, naming another publication or story, or with an invalid run | `invalid`, with `generationRunId: null` (**unassignable**): its run is never guessed |
| Valid plan, but a malformed or inconsistent approval or results file | `invalid`, still associated with the plan's run, so the warning appears on that run; no suite or results shown |
| Publication folder that is a link or junction | `invalid`, unassignable, not followed |

A malformed publication never hides the other publications.

## 6. Run-scoped provenance behavior

The section uses the global `AppContext` story and run, the project-scoped `get` helper (which sends `x-gatekeeper-project`) and the existing `GET /api/stories/:id/publications`.
- **Run scope.** It lists **all** publications whose plan names the selected run. Other runs' publications are only counted ("N publication record(s) of other runs … are not shown here"), and unassignable records are listed in a separate warning. Nothing is chosen by file name, directory order, timestamp or ID order.
- **Destination warnings.** It warns when valid publications of the run record different destination plans or suites. It also warns when a recorded plan differs from the configured plan in `/api/settings`. The configured destination stays authoritative for future operations.
- **Stale data.** The section is mounted with a `story:run` key, so changing the selection starts from an empty state, and `useLoad` already ignores stale responses. A previous run's rows can never appear under the new run.
- **Projects without publication.** A project that does not declare `publish` gets an explanation and no request (the route would refuse it).
- **Wording.** The section always states: "Recorded locally at publication time. Not verified against current Azure DevOps state. A registry or results verification flag is the verification recorded then, not proof of what exists now."
- **No live verification.** There is no live-verification control.

**Proposed versus applied.** "Proposed destination (plan)" comes from the plan. "Applied suite (recorded)" comes only from valid results, and otherwise reads "nothing applied". A preview with a destination suite therefore never appears as published, and an approved-but-unapplied publication shows the badge "not applied".

## 7. Execution behavior preserved

The section is informational. Nothing in the execution path reads it:
- eligibility, `ExecutionPlanService.context()` and `adoMapping()` (per-case registry mappings);
- planner inputs and their hashes;
- approvals, amendments, readiness, the gateway, browser authorization, publication authorization and data policy.

These are unchanged. Publication is still not a prerequisite for execution. The displayed suite does not replace the per-case mappings, and a publication record authorizes nothing.

## 8. Story 203219 (read-only verification)

**Method.** The hardened listing was run read-only against the real local records. The real Workspace was then rendered in headless Chromium on loopback (built mode), clicking only the run selector and the Execute tab. Every request to another host, to `/api/ado/` and every non-GET except `POST /api/story/resolve` was aborted; 52 GET requests were made and 0 aborted.

**Records.** All 14 historical publications validate with 0 issues. No record was changed.

| Run | Publications shown in Execute |
|---|---|
| `20261209T022713Z-ff5c84` | `P20261209T033201Z-42537e`: preview, not approved, nothing applied, 0 planned |
| `20261204T110821Z-a538a1` | `4c4fbd`: approved, **not applied**. `c2572d`, `d6c957`, `e49b2b`: complete, 8 published each, suite 203116 (existing). `6ebee3`: preview (new suite proposed) |
| `20261203T210852Z-f6627a` | `48919d`: complete, 7 published, suite 203116. `298123`, `5a7965`: previews |
| `20261204T051016Z-b5c8f3` | 2 previews (new suite proposed) |
| `20261203T202858Z-adb9de` | 3 previews |

**Findings.**
- Selecting run `ff5c84` does **not** display an applied publication of run `a538a1`.
- No plan or suite warning appeared. All recorded plans are 203113, which is consistent with the configured destination recorded in R.7B.5 (configuration values were not read).
- No unassignable record exists.
- The current history matches the R.8A observations.

## 9. Historical baseline and compatibility

**The pre-implementation baseline differs from the accepted R.7B.6 baseline.** That baseline (336 entries, aggregate `cb5d47c3…c3d1`) was captured at 04:39 UTC. The R.8B-A pre-implementation snapshot has 346 entries (aggregate `51a4c374…3ac4`). Nothing was removed, 10 entries were added and 4 changed:
- Between 04:46 and 04:47 UTC, two cases of the ff5c84 review workspace were approved (workspace revision 5: 2 approved, 7 need review; the audit log gained 4 events).
- At 05:06 UTC, execution plan `E20261209T050637Z-270cdb` was created for ff5c84: revision 1, devtest, data policy 2, 2 cases, both Blocked, 0 approval records, no execution results, and one planner session record (CLI cost estimate about $0.33).

These actions took place after R.7B.6 and outside this development session. They were recorded, not removed, repaired, reassessed or invalidated.

**Before and after R.8B-A.**
- `doctor --artifacts`: PASS both times; 1,823 checks; 114 PASS, 35 INFO, 0 WARNING, 0 FAIL; 0 external operations; 0 local writes.
- Snapshot: identical before and after (346 entries, same aggregate; 0 added, changed or removed).
- Browser-check artifacts: 22 files with identical SHA-256 (also identical to R.7B.6).
- Publication `4c4fbd`: still only its plan and approval, so approved and unapplied.
- Execution plans: none reassessed.
- Historical records: no record re-tagged or re-hashed. Historical untagged SM1 records remain accepted.

## 10. Automated regression results

| Suite | Baseline (re-established) | After |
|---|---|---|
| typecheck | pass | pass |
| gatekeeper:ui:build | pass (inside the UI test run) | pass |
| gatekeeper:test | 246 | 246 |
| gatekeeper:core:test | 261 | **271** (+10, `publications.test.ts`) |
| ado:test | 35 | 35 |
| gatekeeper:ui:test | 14 | **16** (+2) |
| **Total distinct** | **556** | **568** |

`sm1:test` is an alias of `gatekeeper:core:test` and is not counted twice. The extended server test is the existing preview test, so it does not change the count. No existing assertion was weakened. Two existing behaviors are intentionally stricter:
- `approved` now requires a valid, plan-bound approval;
- a malformed record is `invalid` instead of failing the listing.

**Backend coverage** (synthetic temp roots):
- valid preview, approved-unapplied, complete, partial (cancelled) and failed records;
- several publications per run, and other runs;
- proposed versus applied suites; different plans and suites;
- malformed and schema-invalid plans;
- inconsistent story, publication and run identities;
- approval and results mismatches (plan hash, publication, run, story, schema, results without approval, unknown cases);
- a malformed record beside valid ones;
- sanitized issues (no paths or exception text);
- historical untagged SM1 records and project isolation (SM1 and sandbox contexts);
- known-layout reading, including a stray `publication-results.json` elsewhere being ignored;
- junctions for a publication folder, the publications folder and the story folder;
- no writes (size, timestamp and hash fingerprint).

**UI coverage** (synthetic fixture server):
- no new tab (8 tabs, no "Execution Design");
- the section and its recorded wording;
- the selected run with no publications, with others counted and an unassignable record warned;
- switching to run A: preview, approved-but-unapplied, historical complete with a different plan and suite, and an invalid record (`alert-bad`), plus the plan, configured-plan and suite warnings (`alert-warn`);
- switching back leaves no stale rows;
- after the existing publish test, the selected run shows its applied publication as recorded;
- the existing Execute controls and the end-to-end execution test still pass.

## 11. Policy and authorization preservation

- **Routes and request checks.** API routes are unchanged. Session, CSRF, Host and Origin checks are unchanged. The project-mismatch check (409) still runs before the route, which the extended server test asserts.
- **Capabilities.** The `publish` capability still gates the publications route.
- **Untouched code.** No trusted policy, data policy, guard, gateway, tool profile, child environment, approval, publication or execution code changed.
- **No new file access.** No arbitrary file-reading endpoint was added.

## 12. Deferred: supplementary Test Resources (R.8B-B)

The contributor's Knowledge and Existing Test Suite inputs are **not** integrated, and no placeholder UI exists: they had no retrieval, persistence or planning behavior. Principles for a future, separately authorized milestone:
- explicitly selected, persisted and versioned resource drafts, with authorized review;
- trusted source restrictions and no unrestricted URL fetching;
- resource content treated as untrusted prompt content, with source attribution and hashes;
- the existing execution-plan revision and approval bindings.

None of this is implemented.

## 13. Decisions made without explicit guidance

1. **Reused inspector helper.** `ReadOnlyTree` from `src/gatekeeper/compatibility/fsread.ts` is reused in the core view rather than writing another safe reader. That module depends only on `core/publish/store`, so no project or shim is imported.
2. **Inspector unchanged.** Its identity conditions are similar to the listing's but not shared code.
3. **New parameter.** `listPublications` now requires the `ProjectContext`; its only caller is the existing route.
4. **Linked story folder.** A linked or non-folder story or `publications` folder is an error, not an empty list.
5. **Suite warning scope.** The suite warning considers both proposed existing suites and applied suites of the run's valid publications. Warning IDs are sorted numerically.
6. **Placement.** The section sits after "Execution context" and is open by default. A project without `publish` sees an explanation and no request is made.
7. **No size limit.** None existed for publication records, so none was introduced.
8. **Fixture seeding.** The UI fixture seeds five synthetic run-A publications with stamps older than any real preview, so existing tests keep their behavior.

## 14. Remaining limitations

- **Detail route.** The detail route `GET /api/stories/:id/publications/:publicationId` still returns `publication-results.json` without schema validation (unchanged; outside this milestone).
- **Reviewer identity.** The list still returns `approvedBy`, as before; the new section does not display it.
- **Recorded data only.** Recorded plans, suites and verification flags are not compared with live Azure DevOps. That needs a separately authorized read.
- **Containment.** It is checked by real path at read time. A concurrent change between check and read is not guarded against, as elsewhere in the readers.
- **Pre-existing overflow.** At 820 px, run `a538a1` shows a 3 px horizontal page overflow caused by the existing execution-plan case table (`exec-case-table`), not by the new section (its right edge is 806 px, with no internal overflow). I believe this predates R.8B-A because that table is unchanged, but the pre-change build was not rendered for that run at that width.
- **README.** It was not updated; AGENTS.md and the capability status describe the change.
