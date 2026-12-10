# R.7B.4 Validation: Publication Compatibility, Relationship Investigation and Targeted Quality Corrections

**Product:** Gatekeeper v0.1.0 Engineering Preview
**Milestone:** R.7B.4
**Date:** 2026-12-09
**Targets:** project `sm1`, story 203219, generation run `20261209T022713Z-ff5c84`, previous analysis run `20261209T014804Z-e519f7`
**Technical result:** **passed.** Corrections A–D are in place, with tests. One confirmed relationship-verification weakness was corrected. The preview was blocked by missing approvals, which is the expected outcome.
**Relationship result:** **the recorded story links do not exist live.** Section 13 has the evidence. The links were not repaired.
**Write path:** **not live-verified.** No ADO write was made.

Status vocabulary:
- **Implemented:** the code exists.
- **Mock-tested:** covered by synthetic tests.
- **Locally verified:** a local command or suite passed.
- **Historically live-verified:** verified live before R.1–R.6.
- **Newly live-verified:** verified live in this milestone.
- **Unverified:** not established.

## 1. Validation scope

Performed:
- preflight, the regression baseline and a snapshot captured before any change;
- Corrections A (source-pack candidate classification), B (versioned coverage rules), C (local `TC-nnn` references) and D (design readiness), each with tests;
- the relationship investigation, using deterministic GET-only REST reads through the repository's own client;
- the smallest correction for the confirmed verification weakness, with synthetic tests;
- destination verification with the existing `gatekeeper ado list-suites` command;
- initialization of a review workspace for run ff5c84 only, then one publication preview;
- the guard qualification, by synthetic tests;
- Workspace inspection through the backend API, and a rendered inspection in headless Chromium on loopback;
- post-run snapshot and inspector comparisons;
- the five suites;
- documentation.

Not performed:
- any Azure DevOps write, including creating or updating cases, creating suites, adding or removing links and updating comments;
- applying any publication plan, including 4c4fbd;
- approving any case, finding, plan, extension or link;
- repairing relationships;
- rewriting historical artifacts or recalculating approvals;
- reassessing execution plans;
- fresh analysis, generation or review sessions (no Claude session was started);
- browser discovery against an application, or application execution;
- defect, result-publication or PDF work;
- Git operations, `.env` access, settings or permission changes.

## 2. Preflight and regression baseline (locally verified)

| Check | Result |
|---|---|
| `gatekeeper doctor` | exit 0: 0 errors, 0 warnings, 1 not checked |
| `doctor --artifacts` | PASS: 1,712 checks, 104 PASS, 31 INFO, 0 WARNING, 0 FAIL |
| `doctor --artifacts --story 203219` | PASS: 1,142 checks, 71 PASS, 25 INFO |
| Snapshot before | 331 entries (85 directories, 246 files), aggregate `dc94d31cb2358772e2729dff70fd393303fa19347cffb4e484f5f8fe9bd4a68b`. This is identical to the R.7B.3 closing snapshot. |
| Baseline suites | typecheck pass; 246 / 221 / 35 / 13 (515 distinct), all passing |

## 3. Target run integrity (locally verified)

Run ff5c84 is complete, at stage `generate`. All 7 manifest file hashes match the files on disk.

The registry `ado-registry.json` holds 15 entries and 0 suites. It was last written on 2026-12-04 at 12:18:38Z, and its SHA-256 prefix is `30c909610a85`.

Publication 4c4fbd is approved and unapplied.

## 4. Correction A: source-pack candidate classification (mock-tested)

**Defect, confirmed on the target run.** Schema 1.0 put every unlinked wider-search match into `inferredCandidates` and labelled it "not fetched; do not cite". All 6 such entries in ff5c84 were suite cases fetched with their steps. They also appeared in `existingTestCases` and `relatedItems`. The pack therefore represented them twice, with contradictory retrieval claims.

**Correction.** `buildSourcePack` is now version-aware. Version `1.1` is the default for new packs. Version `1.0` is kept byte-for-byte for historical reconstruction. In 1.1:
- **A retrieved match appears once.** A wider-search match that was retrieved or listed appears only in its existing entry, flagged `widerSearchMatch: true`.
- **`existingTestCases`** state `retrieval` (`steps-retrieved`, `metadata-only` or `listed-only`) and `suiteMember`.
- **`relatedItems`** state `retrievalStatus` (`full` or `fields-only`; relations unknown for `fields-only`).
- **`inferredCandidates`** keep only matches that were not retrieved, each with its `retrieval` (`not-fetched` or `retrieval-error`).
- **Linkage** is only `linkedToRoot`, taken from the root's relations. Suite membership never implies a link.
- **A limitation line** states how many matches are represented elsewhere.

The change is additive: no field was removed or renamed, and manifests are unchanged. A new run records `sourcePack.schemaVersion: "1.1"`. The generic and legacy generate skills describe the new fields.

Tests (8): build version and an unknown version; a fetched suite case found by search; a fetched but unlinked hit; metadata-only, steps-retrieved and listed-only cases, with suite membership never treated as linkage; unretrieved and errored hits; a linked case; no duplicate representation; and historical 1.0 reconstruction, including a SHA pin of the fixture's 1.0 pack.

For ff5c84, a 1.1 pack would have 0 inferred candidates instead of 6. All 8 suite cases would be shown as `steps-retrieved`, suite members, not linked, and 6 of them flagged `widerSearchMatch`.

## 5. Historical source-pack reconstruction (locally verified)

Every historical run that records a source pack was rebuilt with the builder of its **recorded** version:

| Run | Recorded version | SHA-256 prefix | Characters | Rebuilt match |
|---|---|---|---|---|
| 20261203T202858Z-adb9de | 1.0 | `44bbbde8bfbd` | 26,066 | yes |
| 20261203T210852Z-f6627a | 1.0 | `3f4504d08793` | 30,211 | yes |
| 20261204T051016Z-b5c8f3 | 1.0 | `a418167da825` | 25,678 | yes |
| 20261204T110821Z-a538a1 | 1.0 | `58bff98cf5fd` | 37,308 | yes |
| 20261209T022713Z-ff5c84 | 1.0 | `82c2b51d2969` | 36,862 | yes |

Runs 9903b2, 57d23a and e519f7 record no source pack. No manifest was changed.

## 6. Correction B: coverage rules version 2 (mock-tested)

The rules for coverage claims are now versioned (`COVERAGE_RULES_VERSIONS = [1, 2]`):

| Rule | Version 1 (before R.7B.4) | Version 2 (new runs) |
|---|---|---|
| `covered` | needs ≥1 confirmed, unblocked case | unchanged |
| `partial` | needs ≥1 unblocked case of any kind | needs ≥1 **confirmed** (not assumption-dependent), unblocked case |
| Only assumption-dependent cases | could be claimed `partial` | the target is `uncovered`, or `blocked` for an explicit scenario; the cases stay candidates |
| Only blocked cases | cannot be `covered` or `partial` | unchanged; the target is `blocked` |
| No cases | `uncovered` (error for an explicit scenario) | unchanged |
| `uncovered` with candidates linked | warning | no warning (linking a candidate is not a contradiction); a warning only if confirmed cases link |

**Where the version comes from.**
- New runs record `manifest.stages.generate.coverageRules: 2`.
- A run without the marker was generated under version 1. `coverageRulesOf(manifest)` returns 1 for it, and only the number 2 counts as version 2.
- Workspace evaluation uses the run's recorded version, so historical workspaces behave as before.
- Stored validity is the recorded `valid` field. It is never recomputed.

`coverageConcerns(design, analysis, designRules)` reports which claims would fail the current rules, as review concerns rather than validity errors. It is empty when the design already used the current rules.

The synthetic fixture `validDesign` was adjusted to version 2: REQ-003, supported only by the assumption-dependent TC-005, is now `uncovered`. This is a test-fixture change only.

Tests (8): version recording and the version-1 default; a confirmed partial claim; a candidate-only partial claim rejected while the candidate is kept; historical validity under version 1, with the concern reported separately; a blocked-only target; mixed support; an explicit scenario supported only by candidates (must be `blocked`); an uncovered target with no cases.

## 7. Historical designs under the original and current rules (locally verified)

| Run | Recorded valid | Rules | Re-validated under its own rules | Under current rules | Current-rule concerns |
|---|---|---|---|---|---|
| adb9de | true | 1 | valid, 0 errors | valid | none |
| f6627a | true | 1 | valid, 0 errors | valid | none |
| b5c8f3 | true | 1 | valid, 0 errors | valid | none |
| a538a1 | true | 1 | valid, 0 errors | valid | none |
| ff5c84 | true | 1 | valid, 0 errors | **invalid** | SCN-03, REQ-002, REQ-004 (each `partial` with only assumption-dependent unblocked cases) |

No historical design is reclassified as corrupt. ff5c84 stays a valid version-1 design. The Workspace presents its three concerns (sections 11 and 26).

## 8. Skill updates

**Generate skills** (`gatekeeper-generate`, `sm1-generate`):
- the version-1.1 pack fields;
- the version-2 meaning of `covered` and `partial`;
- assumption-dependent candidates confirm no coverage;
- never refer to another generated case by its local ID in published text;
- matching checklist lines.

**Review skills** (`gatekeeper-review`, `sm1-review`):
- check 7: coverage claims under the same rule;
- check 8: local case references;
- coverage verdicts follow check 7.

These are prompt changes that the brief authorized. They take effect for future sessions only. No historical prompt or record changes.

## 9. Correction C: local references in generation validation (mock-tested)

`validateTestDesign` now warns about every whole `TC-nnn` token in these fields:
- the title and the objective;
- the preconditions;
- the test-data descriptions;
- step actions and expected results.

Each warning names the field and the reference, for example `Local case reference TC-005 in preconditions[1]`.

The design stays valid, and nothing is rewritten. These are never scanned: `localCaseId` and other structured IDs, coverage reasons, findings, `dispositionRationale`, `feasibilityNotes`, assumptions and provenance. Lookalikes such as `TC-1234` and `ATC-0012` are not flagged.

Historical counts:

| Run | Cases with local references |
|---|---|
| adb9de | TC-002, TC-003 |
| f6627a | TC-002, TC-003, TC-007 |
| b5c8f3 | TC-001, TC-002, TC-003, TC-004, TC-006 |
| a538a1 | TC-003, TC-008 |
| ff5c84 | TC-002, TC-003, TC-008 (including precondition 2), TC-009 |

Case 203382 was not rewritten, locally or in ADO.

## 10. Correction C: publication blocking and reused content (mock-tested)

The planner checks exactly the text each operation would send:

| Operation | Text checked | Result of a local reference |
|---|---|---|
| **create** | title, objective, preconditions, test-data name, description and value, steps, blockers and assumptions (the description publishes the last two) | blocker `local-reference` |
| **extend** | the steps only | blocker `local-reference`; references in other fields get a note saying they are not published |
| **reuse**, **link-only**, **already-published**, **adopt** | none; no case content is written | no blocker; the generated reuse case's own references are reported as an unpublished note |

For reused and extended cases, local-style references already present in the live title or steps of the existing ADO case are reported as a separate warning. They are never corrected.

A blocked plan cannot be approved. Correcting the case is an edit, which invalidates its approval, and only a new approval puts it back into the plan. Both tests cover that sequence, and both assert zero writes and no automatic correction.

## 11. Correction D: design readiness presentation (mock-tested, locally verified)

`core/publish/readiness.ts` (`designReadiness`) derives a display-only view from the stored records: manifest, design, review, workspace, evaluation and registry. The run overview API (`GET /stories/:id/runs/:runId`) returns it as `readiness`, and the Overview tab shows it in a "Design readiness" section.

It covers:
- pipeline completion (the recorded status and reasons, unchanged);
- structural validity and the coverage-rule version;
- coverage claims and current-rule concerns;
- open findings, from the workspace if it exists, otherwise from the review;
- blocked cases, assumption-dependent candidates and cases with local references;
- human approval: no workspace, none, partial or all;
- publication readiness: not ready (with reasons), approved cases available, or published;
- a headline.

It persists nothing, adds no approval state and reinterprets no status. Exit codes are unchanged.

Tests (7) cover the five required scenarios and two more:
1. complete with blocked cases (and nothing written);
2. complete with unresolved findings;
3. incomplete pipeline;
4. valid design awaiting approval;
5. individually approved cases inside an unresolved design;
6. a historical concern under version 1;
7. an approved case whose create content the preview would block.

The server test and the UI e2e test assert that readiness appears beside the pipeline status.

## 12. Relationship investigation method

I preferred a deterministic read over a Claude session. A scratch harness (outside the repository) used:
- the repository's own `AdoClient`;
- the configuration loader (`loadTestManagementConfig(readEnvSources(repoRoot))`).

Safeguards:
- the PAT stayed inside that process, in the Authorization header only;
- a GET-only `fetch` wrapper refused any other method before a request left the process;
- read retries were disabled;
- output was limited to IDs, revisions, relation names, directions and membership.

It made 10 GET requests: the story with relations, the Progress Notes suite listing, and the 8 cases with relations. Destination data came from the existing `gatekeeper ado list-suites --json` command.

Not used: Copilot's own ADO connector, my own MCP connector, organization-wide search, a new CLI feature or broader permissions.

## 13. Relationship investigation results (newly live-verified, read-only)

The story 203219 (User Story) is at **revision 5** with **0 relations**. Suite 203116 has 10 members: 203120, 203132, 203326–203332 and 203382.

| Source | Target | Expected relation (case → story) | Live on the case | Reciprocal on the story | Case revision | In suite 203116 | Registry | Matches registry |
|---|---|---|---|---|---|---|---|---|
| 203326 | 203219 | Related (f6627a), TestedBy-Reverse (a538a1) | none (0 relations) | none | 1 | yes | link `done` ×2 | **no** |
| 203327 | 203219 | as above | none | none | 1 | yes | `done` ×2 | **no** |
| 203328 | 203219 | as above | none | none | 1 | yes | `done` ×2 | **no** |
| 203329 | 203219 | as above | none | none | 1 | yes | `done` ×2 | **no** |
| 203330 | 203219 | as above | none | none | 1 | yes | `done` ×2 | **no** |
| 203331 | 203219 | as above | none | none | 1 | yes | `done` ×2 | **no** |
| 203332 | 203219 | as above | none | none | 1 | yes | `done` ×2 | **no** |
| 203382 | 203219 | TestedBy-Reverse (a538a1) | none | none | 1 | yes | `done` | **no** |

Direction: in the registry and the plans, every link is case → story. The reciprocals would be Related and TestedBy-Forward on the story.

## 14. Registry versus live state

Four publications recorded these links. The plans' story-side reads never saw the links that the previous publication had recorded as done.

| Publication | Generation run | Planned relation | Story revision (analysed / live) | Plan relationship status | Recorded link result |
|---|---|---|---|---|---|
| 48919d (06:11Z) | f6627a | Related (learned from the story's then-existing link to 203132) | 4 / 4 | `required` ×7 (create) | `done` ×7 |
| e49b2b (11:28Z) | a538a1 | Related (default) | 5 / 5 | `needs-approval` ×7, `required` ×1 | `done` ×8 |
| d6c957 (11:59Z) | a538a1 | TestedBy-Reverse (default) | 5 / 5 | `needs-approval` ×8 | `done` ×8, carried over from e49b2b with no write session |
| c2572d (12:18Z) | a538a1 | TestedBy-Reverse (default) | 5 / 5 | `needs-approval` ×8 | `done` ×8 |

Three things contradict the registry:
- **The story's revision never moved.** It stayed at 5 from before 11:04Z until now, across 16 recorded link writes after the first batch. As I understand Azure DevOps, adding a link creates a new revision on both work items, so the story should be far past revision 5. You should confirm this behaviour, because the conclusion relies on it.
- **The cases are still at revision 1,** the revision of their creation, with no relations.
- **The live state matches what the planners saw** (no links), not what the executor recorded.

The registry was **not** rewritten. The difference is reported here only.

## 15. Write-session evidence (locally verified, from stored session records)

The stored `session-result.json` records of the three link sessions (48919d, e49b2b and c2572d) show the same pattern for every one of the 23 recorded link calls:
- `called: true` and `toolError: false`;
- a returned work item with the expected ID, **`rev: 1`** and exactly one relation, to 203219, of the requested type.

The relations never accumulated. At 12:18Z the response showed only TestedBy-Reverse, not Related plus TestedBy-Reverse.

A persisted link would have returned revision 2 or higher. The write responses are therefore not evidence of a persisted link. The cause inside the connector is not established (section 18).

## 16. Verification code assessment

| Question | Before R.7B.4 |
|---|---|
| Is the write response treated as sufficient? | No. The executor read the link back through REST and never relied on the tool's response. |
| Which side is read? | The **executor** read the **case side only** (`hasRelation`), while the **planner** read the **story side only**. Their disagreement was never treated as a contradiction: a later plan simply proposed the link again. |
| Reciprocal names | `INVERSE_REL` is correct: Related is symmetric, and Hierarchy and TestedBy are inverted. |
| Related versus Tests/Tested By | Exact relation names; another type never satisfied the check. |
| Exact IDs | Exact `workItemIdFromUrl` comparison; a wrong story was never accepted. |
| Ambiguous reads | A failed read-back threw out of `apply`. It was not recorded as complete, but it was not recorded as unresolved either. |
| Recorded success reused | A `present` preview status (story side only) was recorded as `skipped`, verified true, without a live check. |
| Duplicate risk | If one end shows the link and the other does not, writing again could create a duplicate. |

**Confirmed weakness.** A link was recorded as verified from a single read of one end. Live evidence shows that this produced 23 "verified" records for links that do not exist. The R.7B.4 evidence cannot show whether those case-side reads really saw the relation (section 18).

## 17. Verification correction (mock-tested)

`PublicationExecutor.linkState(caseId, storyId, rel)` replaces `hasRelation`:
- **verified:** the case shows `rel` to exactly this story, **and** the story shows the reciprocal to exactly this case;
- **missing:** neither end shows it;
- **unresolved:** only one end shows it, the reciprocal is unknown, or a read failed (the error is redacted).

How each outcome is recorded:
- **Verified:** `done`. A link that already existed is `skipped` with verified true; the detail names both ends.
- **Missing:** the link is written, if it is authorized, and then read back from both ends.
- **Unresolved:** `unverified`. It is never written over blindly and never recorded as linked. The case's verification becomes `unverified` and its outcome `failed`.

A planner `present` status is no longer a shortcut, and an earlier recorded success is replaced by the live state. The planner itself is unchanged: it still reads the story side, and the executor decides.

Tests (11):
- correct reciprocal;
- case-side only (the live pattern);
- story-side only;
- wrong direction;
- wrong type;
- wrong story;
- ambiguous read (no PAT in the output, no retry);
- an existing valid link (no write);
- a link present on the story at preview but no longer on the case;
- link-only authorization (not linked without a link approval; linked and verified with one; no content change);
- a prior success that no longer matches the live state.

## 18. Revision history (limitation)

The REST client has no revision-history method, so no revision history was read. The connector's `list_revisions` would need a Claude session, or my own connector; I did not use the connector in this milestone.

Three things therefore remain unestablished:
- whether any case-side relation ever existed;
- who removed the story's revision-4 link to 203132, and when;
- why the link tool returned unsaved-looking responses.

Reading the revisions of story 203219 and one case (for example 203326) in one bounded read-only session would settle this. That needs your authorization.

## 19. Destination verification (newly live-verified, read-only)

| Item | Configured value | Live response |
|---|---|---|
| Organization / project | `Vatica` / `Sandbox` | matched (reads succeeded) |
| Plan | ID 203113, expected name `Wdey_Test_Repository` | 203113 `Wdey_Test_Repository`; the name matches exactly |
| Root suite | — | 203114 `Wdey_Test_Repository` (static) |
| Orion suite | — | 203115 `Wdey_Test_Repository > Orion` (static) |
| Progress Notes suite | 203116 | 203116 `Wdey_Test_Repository > Orion > Progress Notes` (static), 10 members, inherited configuration 12 |
| Writes | — | `ADO_ALLOW_WRITES` is false; the PAT is reported as `configured` only |

The plan has 7 suites. No suite was created.

## 20. Plan-name discrepancy

The brief expects the repository to be **"Combined Co Test Case Repository"**. The configured and live plan is **`Wdey_Test_Repository`** (203113), which matches `ADO_PLAN_NAME` exactly.

I did not change the configuration or `.env`. Before any write milestone, you need to confirm which plan is intended. If it is "Combined Co Test Case Repository", that is a shared plan, and writes to it need explicit approval (AGENTS.md, Milestone 3A).

## 21. Publication preview (newly live-verified, read-only)

The review workspace was required, because the planner refuses a run without one. It was initialized for ff5c84 only:
- **Command:** `gatekeeper review init 203219 --run 20261209T022713Z-ff5c84`
- **Result:** workspace revision 1, 9 cases in `NeedsReview`, 7 findings, project `sm1`.

Preview command: `gatekeeper publish preview 203219 --run 20261209T022713Z-ff5c84 --suite 203116 --json`.

| Item | Result |
|---|---|
| Exit code | 8 (`blocked`) |
| Publication ID | `P20261209T033201Z-42537e`, plan SHA-256 prefix `6f0c27fc5c66` |
| Story revision (analysed / live) | 5 / 5, so no reassessment is needed |
| Destination | existing suite 203116; configuration 12, inherited |
| Link convention | none observed: all 10 sampled suite cases have no relations. The configured default TestedBy-Reverse (`SM1_DEFAULT_LINK_TYPE`) would apply. |
| Cases | 0 planned; 9 not included because they are unapproved |
| Blocker | `nothing-to-publish` |
| Warnings | 3: link convention unknown; default link type used; 9 cases not approved |

A preview blocked by missing approvals is the expected outcome. Nothing was approved.

## 22. Proposed versus authorized operations

| | Proposed by the preview | Authorized |
|---|---|---|
| Work item creates | 0 | none |
| Extends | 0 | none |
| Links | 0 | none |
| Suite assignments | 0 | none |
| Suite creation | no | none |
| MCP write tools | none | none |

Only the local plan file was written.

## 23. Idempotency assessment

From the code and tests (no approval was given, so the preview planned no cases):
- **No duplicates for reuse and extend.** The 7 reuse cases (TC-001 to TC-007 → 203326–203332) and the extend case (TC-008 → 203382) name existing IDs. Reuse writes no content, and extend needs its own approval.
- **Only TC-009 would be created.** It is the only `new` case. Its publication key and marker belong to ff5c84, so no registry entry or marker hit applies. A cross-run content-hash match would have turned it into `already-published`.
- **The relationship would surface as `needs-approval`.** The links to the existing cases are absent on the story. Under the corrected executor, any future link is verified from both ends.
- **Keys, markers, provenance and the registry were preserved.** 4c4fbd is unchanged.
- **The registry versus live differences** are reported in sections 13–14 and were not rewritten.

## 24. Guard qualification (mock-tested)

| Property | Evidence (tests) |
|---|---|
| A preview writes nothing | "is blocked when nothing is approved and writes nothing"; "reuses an existing static suite … (preview is read-only)"; CLI "previews by default, reports blockers and never writes"; the live preview (section 22) |
| Missing approvals block | "is blocked when nothing is approved…"; "refuses to write when writes are disabled, without --apply or without approval" |
| Stale revisions invalidate | "invalidates an approval when an approved case is edited"; "rejects stale workspace and case revisions"; "refuses stale case revisions after approval"; "does not overwrite an existing case that changed after the preview"; "refuses when the story changed after the preview" |
| Local references block | the two R.7B.4 local-reference publication tests |
| Reuse creates no duplicates | "prevents cross-run duplicates by content hash"; "adopts a marked work item…"; "reconciles a work item created before a crash by its marker"; "records partial failures and resumes without creating duplicates"; the R.7B.4 reuse test |
| Link-only operations are separately authorized | the new R.7B.4 link-only authorization test |
| `ADO_ALLOW_WRITES` is enforced | "refuses to write when writes are disabled…"; `ado:test` "refuses writes when ADO_ALLOW_WRITES is false, before any request"; the live config reports writes disabled |
| The guard fails closed | "denies changed arguments, other tools, broad ToolSearch, tampering, expiry and missing configuration"; "exposes write tools without pre-approving them and disallows every other ADO tool" |
| A project mismatch is rejected | server "rejects mismatched project claims before route work…"; projects "records never cross projects…" |
| No blind retry | `ado:test` "retries safe reads … but never writes"; R.7B.4 "no blind retry" assertions in the link tests |

## 25. Resources used

- Claude sessions: **0**, so no analysis, generation or review sessions and no cost.
- Live ADO operations, all reads:
  - `ado list-suites`: the plan and its suites;
  - 10 GETs from the relationship harness;
  - the preview's reads: plan, hierarchy, story, convention sampling, suite membership and configurations.
- ADO writes: 0.

## 26. Workspace display (locally verified through the backend API)

Through loopback, with the console link (cookie HttpOnly and SameSite=Strict, 401 without it), `GET /runs/ff5c84` returned:
- `run.status: complete`, unchanged;
- 0 tampered files and 0 blockers;
- cost estimate $2.83 over 285,352 ms;
- `readiness` with:
  - pipeline complete;
  - structure valid under rules 1, with 0 recorded errors and warnings;
  - claims: 5 covered, 4 partial, 3 blocked;
  - 3 concerns: SCN-03, REQ-002 and REQ-004;
  - 7 open findings in the workspace (0 major, 4 minor, 3 info);
  - 5 blocked cases (TC-002, 004, 006, 007, 008);
  - 3 assumption-dependent cases (TC-007, 008, 009);
  - 4 cases with local references (TC-002, 003, 008, 009);
  - approval 0 of 9;
  - publication not ready.

The headline reads: "Pipeline complete; design awaiting human approval, with 5 items needing attention. Not ready for publication."

Also confirmed: 4c4fbd is `approved` with 14 publications listed, and there were 0 jobs.

## 27. Rendered UI inspection (locally verified)

I opened the Workspace in headless Chromium, the UI-test engine and not an application browser:
- all 10 requests were confined to 127.0.0.1, with 0 off-host requests;
- sign-in used the console link;
- I opened story 203219 and selected run ff5c84.

What the rendered "Design readiness" section showed:
- the headline and the five attention items above;
- the KV rows, with pipeline status `complete`;
- the publication reason "No case is approved.";
- the display-only note;
- no `img` or `script` elements.

One slip: my text locator for the "Progress" section matched the Story section, so the story title was printed to the local scratch output. No other content was printed, and the title is not repeated here.

## 28. Snapshot comparison (locally verified)

| | Before | After |
|---|---|---|
| Entries | 331 | 336 (87 directories, 249 files) |
| Aggregate SHA-256 | `dc94d31c…` | `cb5d47c3f7228bf0aa9f71127cff12569209e6610e7c33a03dc86db750e3c3d1` |

The 246 pre-existing files are unchanged, and 0 were removed. The changes are fully explained:

**Added (5):**
- `workspaces/20261209T022713Z-ff5c84/` with `workspace.json` (36,566 bytes) and `audit.jsonl` (263 bytes), both 03:31:44Z;
- `publications/P20261209T033201Z-42537e/` with `publication-plan.json` (4,485 bytes), 03:32:01Z.

**Modified:** only the `modifiedAt` of the `workspaces` and `publications` directories, because of those additions.

## 29. Historical compatibility inspection (locally verified)

| Inspection | Before | After |
|---|---|---|
| Whole tree | PASS: 1,712 checks, 104 PASS / 31 INFO | PASS: 1,761 checks, 107 PASS / 33 INFO |
| Story 203219 | PASS: 1,142 checks, 71 PASS / 25 INFO | PASS: 1,191 checks, 74 PASS / 27 INFO |

Both before and after: 0 WARNING, 0 FAIL, 0 external operations and 0 local writes. The new findings are the new workspace and plan ("plan only (preview, not approved)"). `doctor` is unchanged: 0 errors and 0 warnings.

## 30. Publication 4c4fbd, execution plans and registry

All three are unchanged, compared by file hash before and after:
- **4c4fbd:** `publication-plan.json` `c7c4c9da4e61…` and `publication-approval.json` `a5e20ea28a59…`. It is still approved and unapplied.
- **The two historical execution plans** (E…17e25f and E…88cea1, plans and approvals): not reassessed.
- **`ado-registry.json`:** `30c909610a85…`.

## 31. Files changed

**Code:**
- `src/gatekeeper/core/generate/sourcePack.ts` (A)
- `src/gatekeeper/core/validation/testDesign.ts` (B, C)
- `src/gatekeeper/core/pipeline.ts` (records rules 2)
- `src/gatekeeper/core/publish/workspace.ts` (uses the recorded rules)
- `src/gatekeeper/core/publish/plan.ts` (C)
- `src/gatekeeper/core/publish/execute.ts` (both-end link verification)
- new `src/gatekeeper/core/publish/readiness.ts` (D)
- `src/gatekeeper/core/server/views.ts` (D)
- `ui/src/api.ts` and `ui/src/tabs/OverviewTab.tsx` (D)

**Skills:** `.claude/skills/{gatekeeper,sm1}-generate/SKILL.md` and `.claude/skills/{gatekeeper,sm1}-review/SKILL.md`.

**Tests:**
- `src/gatekeeper/core/__tests__/generate.test.ts` (+18)
- `src/gatekeeper/core/__tests__/publish.test.ts` (+20)
- `src/gatekeeper/core/__tests__/fixtures/design.ts` (fixture moved to rules 2)
- `src/gatekeeper/core/server/__tests__/server.test.ts` (assertions added)
- `ui/e2e/workspace.spec.ts` (assertions added)

**Docs:** this file, `CAPABILITY_STATUS.md` and the `AGENTS.md` scope line.

## 32. Regression test results

| Suite | R.7B.3 | R.7B.4 |
|---|---|---|
| typecheck (backend and UI) | pass | pass |
| `gatekeeper:test` | 246/246 | 246/246 |
| `gatekeeper:core:test` (= `sm1:test`) | 221/221 | **259/259** (+38) |
| `ado:test` | 35/35 | 35/35 |
| `gatekeeper:ui:test` | 13/13 | 13/13 (readiness assertions added) |
| Distinct total | 515 | **553** |

The alias `sm1:test` is not counted twice. The R.3 baseline test still passes; no policy fingerprint changed.

## 33. Outstanding limitations and owner decisions

1. **The story links recorded as `done` do not exist live** (sections 13–15). Repairing them is a write to story 203219. It needs your explicit approval and was not done.
2. **The root cause inside the link tool is not established.** Its responses showed success without a new revision. A bounded read-only revision-history read needs authorization (section 18).
3. **The plan name differs from the brief** (section 20). Confirm the intended plan before any write milestone.
4. **The write path is not live-verified.** The corrected both-end verification is mock-tested only.
5. **ff5c84 still needs human review.** Its 3 coverage concerns, 7 open findings, 5 blocked cases, 3 candidates and 4 cases with local references need human decisions. The requirement ambiguity is still unresolved, and nothing was approved.
6. **Run ff5c84 used the version-1.0 pack and rules version 1.** Version 1.1 packs and rules version 2 are exercised only by tests until a new generation runs.
7. **No revision history and no live write** were exercised. QAstage remains unvalidated.

## 34. Recommendation for R.7B.5

R.7B.5 was **not started**. Before any live publication step:
- decide the destination plan (section 20);
- decide whether to authorize one bounded read-only revision-history read (section 18);
- decide whether and how the missing story links should be created, with explicit approval for writes to story 203219.

A live write pilot should verify one link from both ends on an approved sandbox case before any batch.
