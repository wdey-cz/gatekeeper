# Milestone 4B.2.1B-P: Controlled Live Publication Application

**Date:** 2026-12-09 (UTC). **Project:** `sm1`. **Publication:** `P20261209T115408Z-e35c23`. **Outcome:** **qualified** for an existing-case extension and a new case-to-story relationship. Both authorized operations were applied once through the Gatekeeper executor and **independently verified**. Write-gate restoration: see section 16.

## 1. Executive summary

- The owner authorized one ready publication plan. It was approved through the supported CLI and applied **once** through the existing executor, in one attempt, with result `complete` and exit 0.
- **Exactly two Azure DevOps writes** were made, each through the guarded `ado-publish` session and each allowed by the guard for its exact authorized operation:
  1. **Extend** of test case 203326: its four steps were replaced by the approved TC-001 steps, guarded by `Test /rev` = 1.
  2. **Link** from case 203326 to story 203219, `Microsoft.VSTS.Common.TestedBy-Reverse`.
- **Independent verification** (fresh REST GETs, separate from the executor):
  - The case's normalized steps match the approved content exactly.
  - Only the steps field and `System.ChangedDate` changed; the title and every other field are unchanged.
  - The relation is visible exactly once on the case, and its inverse `TestedBy-Forward` exactly once on the story.
  - Suite membership and the test point are unchanged.
- No case or suite was created and no membership was added. No other plan was touched: `4c4fbd` is still approved and unapplied, and `a7655c` is unchanged.
- The owner's two execution facts (the designated QA chart and the reviewer-assignment side effect) were recorded in the registered execution knowledge (section 21).

## 2. Exact owner authorization

- **Publication and plan:** `P20261209T115408Z-e35c23`, plan SHA-256 `5d84ef270aa88c1b2d589be518c9233bb8edf2e2634434c4ecdb4dc0c07d274e`, run `20261209T111111Z-d7d30f`, workspace revision 4, TC-001 revision 1 (content `e6b8227a…`).
- **Destination:** Vatica / Sandbox, plan 203113 "Wdey_Test_Repository", static suite 203116 "Progress Notes", configuration 12.
- **Writes:** replace the four steps of 203326, and create the 203326 → 203219 `Microsoft.VSTS.Common.TestedBy-Reverse` relationship.
- **Other operations:** approval through the existing mechanism, one apply, and read-only verification.
- **Not authorized:** anything else.

## 3. Starting baseline

- **Artifact snapshot:** 376 entries, aggregate `d270e1deea0f…8752`. Identical to the accepted 4B.2.1B state, so **the owner made no changes after 4B.2.1B**.
- **Artifact inspection:** PASS, 1,977 checks (PASS 126, INFO 39, 0 WARNING, 0 FAIL), 0 external operations, 0 local writes.
- **Browser-check files:** 33, hash-verified.
- **Doctor:** `gatekeeper --version` reports 0.1.0, and doctor shows 0 errors.
  - Project `sm1`.
  - Trusted policy `sm1` version 1, data policy 2, publication identity `sm1-legacy`.
  - Reviewer allowlist configured (value not shown).
  - `GATEKEEPER_DEFAULT_LINK_TYPE` configured (value not shown).
- **Writes at the start:** disabled. **The owner then enabled `ADO_ALLOW_WRITES`**. Doctor confirmed it ("ADO_ALLOW_WRITES is enabled; every write still needs an approved plan and --apply"). `.env` was never read.

## 4. Active destination

The test-management configuration loader resolved organization Vatica, project Sandbox and plan 203113. A live `verifyPlan` returned plan 203113 with the exact name "Wdey_Test_Repository". The hierarchy showed suite 203116 "Wdey_Test_Repository > Orion > Progress Notes" as a static suite. Every value matched the authorization.

## 5. Publication plan integrity

The plan was loaded with the canonical `publicationPlanDigest` (the schema parse plus `hashOf`). The SHA-256 is `5d84ef27…d274e`, **identical** to the authorized hash. The plan was not edited, regenerated or rehashed.

**Identities:**
- publication `e35c23`, project `sm1`, story 203219 (analysed and live revision 5), run `d7d30f`, workspace revision 4;
- destination: existing suite 203116, configuration `[12]` (inherited);
- relationship convention `TestedBy-Reverse`, source `default`.

**Contents:**
- 1 case, TC-001: `extend`, case revision 1, content hash `e6b8227af262…`, target 203326 at revision 1;
- extend operations: exactly `Test /rev` and `Replace /fields/Microsoft.VSTS.TCM.Steps`;
- relationship: `needs-approval`, target 203326;
- suite: `already-present`;
- writes: 0 suite creations, 0 creates, 1 extend, 1 link, 0 suite assignments, 0 blockers;
- TC-002 to TC-008 are listed as not included.

**Bindings:**
- `assertWorkspaceMatchesPlan` found 0 problems; TC-001 was the only Approved case.
- The `d7d30f` resource snapshot entry is unchanged, and the inspector's resource-snapshot check is PASS.

## 6. Before-state verification

Captured at 12:24:59Z with fresh GET requests through the repository's `AdoClient`. Only IDs, revisions, relation types and SHA-256 digests were recorded; no field values or identities were persisted. The capture was repeated at the final pre-apply check, with identical results.

| Item | Before |
|---|---|
| Case 203326 | revision 1, Test Case, project Sandbox, 4 steps, normalized step digest `806d859a0dee…`, 22 fields (each digested), **0 relations** |
| Story 203219 | revision 5, User Story, project Sandbox, **0 relations** |
| Suite 203116 | static, 10 members (203120, 203132, 203326–203332, 203382) |
| 203326 point | point 737641, configuration 12 |

The planned relationship did not exist, so creating it would not be a duplicate.

## 7. Approval mechanism and binding

The approval used the supported `publish approve` command, which runs `PublicationPlanner.approve`. That method:
- checks the reviewer allowlist strictly;
- recomputes the plan hash;
- refuses plans with blockers;
- accepts only extend and link IDs that the plan contains;
- writes the record exclusively, once.

The first invocation through `gatekeeper.cmd` included an optional `--note` with spaces. `cmd.exe` broke the argument before Gatekeeper started, so **nothing was recorded** and no approval file was created. The approval was then run once through `npm run gatekeeper --`, without the note.

The record `publication-approval.json` (11:25:37Z):
- `planSha256` `5d84ef27…d274e`;
- `approvedExtendIds` `[203326]`, `approvedReuseLinkIds` `[203326]`;
- `approvedSuiteCreation` false, `note` null;
- the approver is on the allowlist (inspector: "approval hash" PASS, "approver authorization" PASS).

The approver identity is not reproduced here.

## 8. Exact commands used

```text
npm run --silent gatekeeper -- publish approve 203219 --publication P20261209T115408Z-e35c23 --plan-sha 5d84ef270aa88c1b2d589be518c9233bb8edf2e2634434c4ecdb4dc0c07d274e --approve-extend 203326 --approve-link 203326
.\gatekeeper.cmd publish 203219 --publication P20261209T115408Z-e35c23 --apply
```

The apply ran once, from 12:25:59Z to 12:26:40Z, with exit 0.

## 9. Application outcome

```text
Publication P20261209T115408Z-e35c23: COMPLETE (suite 203116 Wdey_Test_Repository > Orion > Progress Notes)
  TC-001 extend -> published ADO 203326; points 737641; verified
      extend: done (verified) steps replaced (revision 2)
      link: done (verified) linked (Microsoft.VSTS.Common.TestedBy-Reverse, verified on the case and on the story)
      assign: done (verified) 203326: already-present
```

**Executor sequence:** preflight (approval, allowlist, blockers, destination, workspace, story revision 5) → plan and hierarchy verification → live revision check of 203326 (1 = 1) → extend session → steps read-back → link pre-check (missing) → link session → both-end link read-back → suite assignment check (already present; `nothing-to-do`, no write) → test points → final read-back → results, registry and workspace persisted.

## 10. Actual Azure DevOps write operations

| # | Operation | Session | Guard decision | Provider | Independently verified |
|---|---|---|---|---|---|
| 1 | `wit_work_item_write` update of 203326: `Test /rev 1`, `Replace Steps` | `001-extend` (18 s) | allow: "authorized operation extend-TC-001"; one-time marker consumed | acknowledged (no tool error, reported ID 203326) | **yes**: revision 2, steps match (section 11) |
| 2 | `wit_work_item_link_write` link 203326 → 203219, type `tests` | `002-link` (15 s) | allow: "authorized operation link-TC-001-203326"; one-time marker consumed | acknowledged (no tool error) | **yes**: both ends (section 12) |

- **Other calls:** each session made only one other call, `ToolSearch`, to load the schema, and reported through `StructuredOutput`. There were 0 unexpected calls, 0 guard denials and 0 security findings. The model was `claude-sonnet-5-5`.
- **Suite assignment:** it made no write. `addTestCases` found 203326 already present and returned `nothing-to-do`.
- **Totals:** no other write of any kind. Attempted 2, provider-acknowledged 2, independently verified 2, failed 0.

## 11. Test case extension verification

Fresh read at 12:27Z:
- **Identity:** 203326, still a Test Case in Sandbox. Revision 1 → **2**.
- **Steps:** 4 → 4. The normalized ordered (action, expected result) digest changed from `806d859a0dee…` to `447c46b2ebd6…`, which is **identical** to the digest of the plan's approved `after` steps. Step order and both texts of each step match.
- **Fields:** of the 22 fields, only `Microsoft.VSTS.TCM.Steps` and `System.ChangedDate` (Azure DevOps system metadata) changed. The title digest is unchanged.
- **Suite:** membership is unchanged (10 members, same IDs). No case was created.

The executor's own read-back (revision > 1, and `stepsEqual` against the approved steps) agrees. This verification is independent of it.

## 12. Both-end relationship verification

- **Fresh reads:** `getWorkItemWithRelations` (`expand: All`) of each end.
  - **Case 203326:** exactly one relation, `Microsoft.VSTS.Common.TestedBy-Reverse` → 203219.
  - **Story 203219:** exactly one relation, `Microsoft.VSTS.Common.TestedBy-Forward` → 203326, the inverse.
  - **Duplicates:** none. Both ends are observable in project Sandbox.
- **Executor:** its `linkState` reported the link `missing` before the write and `verified` after it, on both the case and the story. That satisfies the R.7B.4 bilateral criterion, so the results and the registry record `verified: true`.
- **Observation:** the story's revision stayed at **5** after the relation was added. The case's revision is 2, which came from the extend, and did not increase further for the link. I expected adding a relation to create a new revision on both items, but I am not certain how this organization reports that. I did not investigate further, and no root cause is claimed. Both ends are present, so verification does not depend on revisions. The 23 historical relationships were not investigated.

## 13. Publication results and registry integrity

- **`publication-results.json`:**
  - status `complete`; one attempt (12:26:40Z, `complete`); bound to plan `5d84ef27…`; run `d7d30f`;
  - suite 203116 (`existing`, not created);
  - TC-001: `published`, `verified`, extend `done` and `verified`, link `done` and `verified`, assign `done` (already present), test points `[737641]`;
  - 0 errors, 0 security findings, not cancelled.
- **`ado-registry.json`:** 15 → 16 entries. One new entry, key `d9459b3a6954…`, marker `sm1-203219-d9459b3a6954`:
  - TC-001 approved revision 1, content `e6b8227a…`, disposition `extend`;
  - `adoTestCaseId` 203326, `lastSyncedAdoRev` 2;
  - plan 203113, root suite 203114, suite 203116, configuration `[12]`, points `[737641]`;
  - ops extend, link and assign all done and verified; status `published`, verification `verified`.

  The 15 other entries were last updated on 2026-12-04, so they are untouched. The inspector reports "registry integrity" PASS (16 entries).
- **Workspace `d7d30f`:** revision 4 → 5, through the executor's `recordPublication`. TC-001 is now `Published` (ADO 203326, "published and verified"), its approval is retained, and the audit chain gained entry 5, `publication-recorded`, linked to entry 4's hash.
- **Hardened readers:**
  - `readPublicationRecord` (the single-publication detail reader) accepts `e35c23` as valid with 0 issues: results complete, 1 published, 0 failed.
  - `listPublications` shows `e35c23` `complete`, `a7655c` `preview` and `4c4fbd` `approved`, all valid.

  The Execute tab's recorded-provenance section uses the same reader. No UI was changed.

## 14. Test point and suite mapping observations

Suite 203116 holds 203326, with test point **737641** on configuration **12**, both before and after. The executor read the same point and recorded it. No point was created or changed, and no outcome was set.

## 15. Partial failure

None. Every stage completed. One non-ADO incident: the first approval invocation was broken by `cmd.exe` quoting before Gatekeeper ran, and it created nothing (section 7).

## 16. Write gate restoration status

- **Before application:** enabled by the owner, and confirmed by doctor.
- **After application:** the owner was asked to restore `ADO_ALLOW_WRITES=false`.
- **At the last check:** doctor still reported writes **enabled**. **Restoration is an outstanding operational safety checkpoint** until doctor shows "Writes: disabled".

## 17. Historical artifact comparison

**Snapshot:** 376 → 391 entries, aggregate `d270e1de…8752` → `261ae70ee3c0…f768`. 0 removed.

| Change | Entries | Class |
|---|---|---|
| New | `publications/P20261209T115408Z-e35c23/publication-approval.json` | authorized approval record |
| New | `…/publication-results.json` | authorized results record |
| New | `…/sessions/` with `001-extend/` and `002-link/` (each: `authorization.json`, `guard-log.jsonl`, `session-result.json`, `consumed/<op>.used`), 12 entries | authorized guarded-session evidence |
| Changed | `203219/ado-registry.json` | authorized registry update (1 new entry only) |
| Changed | `workspaces/20261209T111111Z-d7d30f/workspace.json`, `audit.jsonl` | authorized executor `recordPublication` (revision 5, audit entry 5) |
| Unexpected | — | **none** |

**Inspection:** PASS, 1,998 checks (PASS 130, INFO 39, 0 WARNING, 0 FAIL), 0 external operations, 0 local writes.
- New PASS checks for `e35c23`: approval hash, approver authorization, results integrity and session records.
- Its lifecycle INFO reads "applied, complete" (local records only).

**Preserved:**
- all generation runs and source packs, every resource revision, and the `d7d30f` resource snapshot;
- `a7655c` (preview);
- `4c4fbd`: still "Approved and never applied";
- the three historical execution plans;
- all 33 browser-check files, byte-identical.

**Not created:** no run, execution plan or browser artifact.

## 18. Regression results

These ran after the knowledge update and the two pin updates.

| Suite | Result |
|---|---|
| typecheck | pass |
| UI build | pass |
| gatekeeper:test | 251/251 |
| gatekeeper:core:test | 334/334 |
| ado:test | 35/35 |
| gatekeeper:ui:test | 22/22 |
| **Total** | **642/642** |

The aliased suites were not counted twice. The policy fingerprints (R.3 baseline test) are unchanged. The artifact snapshot was identical after the regression run (391 entries, `261ae70e…`).

## 19. Confirmed defects

**None in the publication path.** These were observed, but are not defects:
- the `cmd.exe` quoting of an argument with spaces through `gatekeeper.cmd` under Git Bash. This is the documented launcher behaviour; AGENTS.md prescribes `npm run` for the Bash tool;
- the revision observation in section 12.

The cosmetic pluralization defect noted in 4B.2.1B ("16 entrys") persists and is still a proposal.

## 20. Remaining limitations

- **Qualified here:** one existing-case step extension and one new case-to-story relationship, with both-end verification, in one run.
- **Not qualified:**
  - new-case creation and marker reconciliation;
  - suite creation, and suite assignment of a new member;
  - linking under an observed (non-default) convention;
  - resume after a partial failure, cancellation, and stale-revision refusal;
  - the other recovery paths;
  - QAstage.
- **Link type:** the default (`SM1_DEFAULT_LINK_TYPE`), because no convention was observed. It is now the only `TestedBy` relation on this story.
- **ADO history:** case 203326's history now contains the extend revision. Nothing was rolled back, by design.
- **Execution:** no functional execution, execution plan or ADO result publication.

## 21. Owner-confirmed chart selection and assignment behavior

Recorded in the registered execution knowledge, `projects/sm1/knowledge/playwright.md`, section 5, "Chart opening and reviewer assignment (owner-confirmed, December 9, 2026)":

- **Side effect:**
  - opening a chart can automatically assign its reviewer;
  - the owner did not limit this to one application;
  - chart opening is **not read-only**.
- **Planning:** an execution plan must identify the side effect and classify it through the existing action assessment, so it is approved explicitly.
- **Permitted scope:**
  - the side effect is permitted for the synthetic Devtest pilot only, under the existing assessment and approval controls;
  - it does not authorize changing unrelated charts, assignments, patient status or records.
- **Designated QA chart:** `3095351-e1119qa2`, for the TC-001 pilot. It may be used only where consistent with the approved case. Otherwise the discrepancy is resolved through a new case revision and approval, never by substitution. The published TC-001 / 203326 step 1 still reads "Open the chart for visit 3095351"; nothing in the case or the plan was changed.
- **Knowledge hash:** `f702039ea5f9baba…` → `a8955ea899adbc4bca43d3558e579c593bd1997f5b31ab1cffa7541b15a7af96` (38,791 bytes). It loads through the hash verification; doctor shows `playwright.md (sha256 a8955ea899ad)`.
- **Test pins:** the two knowledge-hash pins were updated knowingly (`doctor.test.ts`, `projects.test.ts`), and the pointer in `docs/playwright.md` was updated.

No trusted policy, guard, fingerprint or historical plan changed. Historical execution plans keep their recorded hash.

## 22. Capability status changes

- **Publication:** the existing-case **extend** and **story-link** write path is now **post-productization live-verified** (one publication, both-end link verification, independent step and field verification).
  - **Still not live-verified:** new-case creation, suite creation and assignment, observed-convention linking, and resume or recovery paths.
- **Unchanged:** ADO reads, generation, resources, browser discovery, execution planning and execution.

## 23. Recommendation for 4B.2.1C

1. **Confirm the write gate.** The owner restores `ADO_ALLOW_WRITES=false`, and doctor confirms "Writes: disabled" before anything else.
2. **Resolve the chart.** In a separately authorized 4B.2.1C, plan TC-001 for Devtest. Then resolve the chart binding:
   - either the planner binds `3095351-e1119qa2` as execution test data consistent with the approved case;
   - or the owner revises and re-approves TC-001 through the workspace. A revision would make the published 203326 differ from the workspace until a new authorized publication.
3. **Approve the side effect.** The plan must surface the reviewer-assignment side effect for explicit approval.
4. **No ADO result publication.** That capability remains not implemented.
