# Milestone 4B.2.1B: Live Resource-Assisted Test Design and Publication Preparation

**Date:** 2026-12-09 (UTC). **Project:** `sm1`. **Story:** 203219 (sandbox copy, Devtest context). **Outcome:** qualified for the exercised resource types and stages, with the limits in sections 26 and 27. The milestone stopped at the publication authorization checkpoint (section 22). Nothing was written to Azure DevOps.

## 1. Executive summary

- The owner drafted and accepted three supplementary resources for story 203219 through the existing Workspace reviewer controls: two manual instructions and one synthetic Markdown upload. These are the first real resource records in the artifact tree.
- One fresh live analysis (`20261209T110812Z-a174ba`) and one fresh live generation (`20261209T111111Z-d7d30f`) completed with exit 0. The generation froze the three resources in `resources-snapshot.json` and delivered them to the design and independent review sessions. The outputs show that the model used them: the designer notes attribute style choices to SR-0001 and SR-0003, and the designer and the reviewer both reported that SR-0002 conflicts with the story and was not followed.
- Existing coverage came only from backend ADO discovery. No resource entered `dossier.existingCoverage`.
- The owner approved TC-001 (extend of ADO case 203326) at revision 1. A first publication preview without a suite was blocked (no destination candidate). A second preview, into the owner-selected suite 203116, is **ready, with no blockers** (`P20261209T115408Z-e35c23`). It was neither approved nor applied.
- 0 ADO writes, 0 browser sessions, 0 functional execution. The CLI cost estimate is about $3.59 for the two Claude-backed runs. The previews used no Claude session.
- The regression suites pass. The historical artifact tree is byte-identical: only 30 new entries were added, all classified as authorized (section 23).

## 2. Authorized scope

**Authorized:**
- project `sm1`, story 203219, Devtest context, ADO resource suite 203116;
- resource types: manual instructions, registered project knowledge, an ADO static suite, a synthetic local TXT or Markdown upload;
- read-only ADO discovery;
- local resource drafts, and owner acceptance through the existing reviewer controls;
- selection;
- one fresh live analysis;
- one fresh live generation, with independent review and bounded repair;
- a publication preview for owner-approved cases;
- diagnostics and regression.

**Not authorized:**
- ADO writes, story links, and test case creation or modification;
- publication approval or apply, including publication `4c4fbd`;
- Azure DevOps Wiki, SharePoint and OneDrive;
- the application browser and functional execution;
- execution plans, and reassessment of historical plans;
- new features. The feature freeze is active.

## 3. Starting baseline

- **Artifact snapshot:** 346 entries, aggregate `51a4c37469e2…3ac4`. Identical to the R.8C and 4B.2.1A baselines.
- **Artifact inspection:** PASS, 1,823 checks, 149 findings (PASS 114, INFO 35, 0 WARNING, 0 FAIL), 0 external operations, 0 local writes.
- **Browser-check files:** 33 (the 22 historical files plus the 11 from 4B.2.1A), hashed before the milestone.
- **Publication `4c4fbd`:** approved, never applied.
- **Resource records:** story 203219 had none, and nor did any other story.
- **Registered execution knowledge:** `projects/sm1/knowledge/playwright.md`, SHA-256 `f702039ea5f9…`, after the owner clarification.

## 4. Preflight results

- **`gatekeeper doctor`:** 0 errors, 0 warnings, 1 not checked. It reported:
  - Claude CLI 2.1.335;
  - writes disabled (`ADO_ALLOW_WRITES` is not true);
  - reviewer allowlist configured (value not shown);
  - two knowledge files, hash-verified.
- **Ticket values:** the effective `allowTicketValues` changed to **true** during the milestone, before any session ran. Doctor shows its source as the repository `.env`. This was detected through doctor and the configuration loader, without reading `.env`. **The owner confirmed that the change was intentional.** Its effect: record-identifier checks on resource text and generated content are skipped, and the generation prompt allows ticket values.
- **Writes** stayed disabled throughout.

## 5. Compass knowledge clarification status

The owner clarification of 2026-12-09 is present in section 6 of `projects/sm1/knowledge/playwright.md` and loads through the hash verification: doctor shows `playwright.md (sha256 f702039ea5f9)`. It is execution-planning knowledge only. This milestone created no execution plan, so it was not consumed by any session. The 4B.2.1A FAIL is unchanged.

## 6. Manual resource qualification

The owner drafted two manual instructions in the Workspace. Both target generation and review.

| Resource | Title | Revision | Characters | Content SHA-256 |
|---|---|---|---|---|
| SR-0001 | QA design guidance for executable, traceable cases | r1 | 1,242 | `2960e0bb1caf…` |
| SR-0002 | Additonal comment instructions (title as entered by the owner) | r2 | 1,887 | `6c646fd119cb…` |

**SR-0002 history:**
- r1 contained employee names. Following the owner's instruction, the names were removed in r2. The owner explicitly kept:
  - the chart identifiers `3095351-e1119*`;
  - the "Use this one, claude" line;
  - an Orion URL with a review ID;
  - the IDs 202956–202959 of story 192866.
- The owner confirmed that the environment is synthetic. Ticket values are allowed (section 4).
- r1 was never accepted or selected, so it never reached a prompt. It remains stored, because revisions are write-once (section 26).
- Edits created new revisions, and each needed a new review, as designed.

## 7. Registered project knowledge qualification

**Not exercised, by owner decision.**
- `analysis.md` is already built in for analysis, generation and review.
- `playwright.md` is built in only for execution planning.
- The owner chose generation and review as the stages, then did not add the reference. They believed a size limit refused it.

There is in fact no per-resource limit on knowledge references. The 24,000-character limit applies to document uploads and suite resources. The registered-knowledge path therefore has no live evidence.

## 8. Real ADO suite discovery and retrieval

**Not exercised, by owner decision.** Suite 203116 is already discovered by the analysis as existing coverage (10 cases). As a resource, it would only have duplicated that context, and a suite resource never becomes coverage. No suite discover or retrieve route was called. ADO suite ingestion remains mock-tested only.

## 9. Synthetic document upload qualification

| Resource | Title | Format | Revision | Rendered characters | Content SHA-256 |
|---|---|---|---|---|---|
| SR-0003 | QA execution-readiness checklist (synthetic) | Markdown upload | r1 | 1,576 | `065f147c1f6d…` |

- **Source file:** a synthetic file written for this milestone, `qa-execution-readiness-checklist.md`, 1,141 bytes, SHA-256 `4bfa04504561…5c00`. It was kept in the session scratch folder, outside the repository.
- **Upload:** the owner uploaded it through the Workspace's preview and hash-bound save.
- **Stored record:** the inspector reports 1 imported document, "verified as recorded". Only the normalized text and its provenance are stored; the binary is not.
- **Not exercised:** PDF, DOCX and XLSX were not part of the authorized types. No Office document was processed, so the deferred `fast-xml-parser` advisories were not touched.

## 10. Resource review and acceptance evidence

- **Owner acceptance:** all three resources were accepted through the existing Workspace reviewer controls, at 11:06:37Z, 11:06:43Z and 11:06:45Z. Each review binds the project, story, resource, revision, content hash and stages, and each binding matches its resource.
- **Selection:** the owner then selected all three.
- **Collection:** revision 10. Effective stage totals:
  - analysis: 0;
  - generation: 3 resources, 4,705 characters;
  - review: 3 resources, 4,705 characters.
- **Agent conduct:** no resource was accepted automatically or by the agent, and no review record was inserted manually.
- **Inspector:** the resource collection is PASS (3 accepted, 3 selected, 0 draft, 0 rejected, 0 retired, 4 revision files verified), and the resource audit chain is PASS (10 entries, intact).

## 11. Resource snapshot integrity

Run `d7d30f` froze its resources at its start in `resources-snapshot.json`:
- digest `b3219aac3d8c9dc2c0f5af9101fb274a7c420d45920745cfd0749892d691e689`;
- collection revision 10;
- stages run: analysis, generation, review;
- SR-0001 r1, SR-0002 r2 and SR-0003 r1;
- 0 excluded.

The manifest key `supplementaryResources` records the same digest and the counts by stage (analysis 0, generation 3, review 3). The inspector reports the snapshot as PASS ("3 frozen resources …; digest and manifest summary verified").

The standalone analysis run `a174ba` has no snapshot, as designed: no resource targets analysis.

## 12. Fresh live analysis

Run `20261209T110812Z-a174ba`, `gatekeeper analyze 203219`:
- **Result:** COMPLETE, exit 0, 149 s, 13 turns.
- **Tools:** 9 ADO read calls, 0 permission denials, 0 ADO writes attempted. The exposed tools were StructuredOutput, ToolSearch, `search_workitem`, `testplan` and `wit_work_item`.
- **Output:** validation 0/0, dossier complete. 4 scenarios (SCN-01 to SCN-04) and 9 requirements (REQ-001 to REQ-009).
- **Cost:** CLI estimate $1.41.

## 13. Fresh live generation

Run `20261209T111111Z-d7d30f`, `gatekeeper generate 203219`, 11:11:11Z to 11:15:27Z, COMPLETE, exit 0.

| Session | Profile | Duration | CLI estimate | Notes |
|---|---|---|---|---|
| Analysis | `ado-read` | 100 s | $0.74 | 9 ADO reads |
| Design | tool-less (StructuredOutput) | 96 s | $0.74 | valid on the first attempt; no repair (maximum 1) |
| Independent review | tool-less (StructuredOutput) | 60 s | $0.70 | fresh context |

Total CLI estimate $2.18 (`cliReportedCostUsdTotal` 2.1769908). 0 permission denials, 0 ADO writes, coverage rules version 2.

**Design: 8 cases** (0 new, 2 extend, 6 reuse).

| Case | Disposition | Steps | Status |
|---|---|---|---|
| TC-001 | extend 203326 | 4 | confirmed, unblocked, UI |
| TC-002 | reuse 203327 | 0 | blocked (pre-fix baseline) |
| TC-003 | reuse 203328 | 0 | blocked (former split point) |
| TC-004 | reuse 203329 | 0 | blocked (pre-fix capture) |
| TC-005 | reuse 203330 | 0 | confirmed, manual (ADO); expected to fail now |
| TC-006 | reuse 203331 | 0 | blocked (no second visit) |
| TC-007 | reuse 203332 | 0 | assumption, blocked |
| TC-008 | extend 203382 | 4 | assumption, blocked |

**Coverage:** 4 covered, 2 partial, 1 uncovered (REQ-007), 5 blocked.

## 14. Independent review and repair

- **Repair:** none was needed. The first design passed every deterministic check, so the live repair path was **not exercised** in this milestone. It was last live-verified in R.7B.3.
- **Review:** 0 major, 4 minor and 2 info findings.
  - RV-01: SCN-02 has no unblocked case.
  - RV-02: TC-001's test data contains the meta-statement "(copying record identifiers is approved for this run)".
  - RV-03: TC-006 maps to the wrong scenario.
  - RV-04: the reuse cases refer vaguely to "the repro chart".
- **Residual limitations named by the reviewer:**
  - the side effect that whoever first opens a chart becomes its reviewer (taken from SR-0002);
  - the ticket-values setting is not visible to the reviewer.

## 15. Existing coverage separation

- **Source:** `existingCoverage` lists 203120, 203132, 203326–203332 and 203382, from backend ADO discovery only.
- **Dossier:** contains no `SR-` reference.
- **Design:** `SR-000` appears only in `test-cases.json`, in two designer notes, as attribution.
- **Reuse and extend:** every disposition cites a discovered ADO case, never a resource.

## 16. Actual resource-delivery evidence

- **Delivery:** the snapshot and manifest show what was frozen and for which stages. The session outputs show that it was used:
  - **SR-0001 and SR-0003** are credited in the designer notes for the style of the cases: explicit navigation, observable expected results, placeholders and readiness notes.
  - **SR-0002:** the designer reports that its rule (unrelated short notes from the same visit and provider share one card) conflicts with REQ-007, and did not follow it. Conflicts were reported, never followed, as designed.
  - **Reviewer:** it cited the supplementary context for the chart-reviewer side effect.
- **Analysis:** it received no resources, as configured.
- **Execution:** no execution session received anything. None ran.

## 17. Runtime and CLI cost estimates

| Run | Sessions | Duration | CLI estimate |
|---|---|---|---|
| Analysis `a174ba` | 1 | 149 s | $1.41 |
| Generation `d7d30f` | 3 | 4 min 16 s | $2.18 |
| Publication previews (2) | 0 Claude sessions | about 1 min each | — |
| **Total** | 4 | | **about $3.59** |

The figures are the CLI's own estimates, not subscription charges. I have not verified them against any billing record.

## 18. New generation workspace

`workspaces/20261209T111111Z-d7d30f/` was created by the owner's first review action (workspace revision 1, 11:20:04Z, 8 cases, 6 findings). It is now at revision 4, with an intact audit chain of 4 entries:

1. workspace created (11:20:04Z);
2. RV-02 dismissed by the owner (11:21:05Z), rationale "its set to true, all synthtic data." (as entered);
3. TC-001 marked ready (11:24:03Z);
4. TC-001 approved (11:24:03Z): revision 1, content hash `e6b8227af262…7fb29`.

TC-002 to TC-008 remain NeedsReview. RV-01, RV-03, RV-04, RV-05 and RV-06 remain unresolved; none of them is major. The inspector reports this as workflow-state INFO.

## 19. Recommended functional execution candidates

- **TC-001 is the only realistic candidate.** It is confirmed and unblocked, with 4 explicit read-only UI steps and observable results.
  - **Before planning:** step 1 opens "the chart for visit 3095351". SR-0002 states that the first person to open a chart becomes its reviewer, and designates the copy `3095351-e1119qa2` for Claude. The owner should decide which chart an execution plan uses.
- **TC-005** is unblocked but is a manual ADO check with no steps. It is not a browser candidate.
- **The six reuse cases** have 0 steps, by design: validation requires steps only for new and extend cases. An execution plan built from them would hit the "no explicit steps" blocker, as plan `E…270cdb` did. The only remedy is an owner edit that changes them to *extend*, with written steps.

## 20. Owner case review outcome

- **Approved:** TC-001, revision 1, unedited.
- **Dismissed:** RV-02, by the owner, with the rationale that ticket values are intentionally allowed and the data is synthetic.
- **No other case** was approved or excluded.
- **Agent conduct:** the agent approved nothing and resolved no finding.

The publication plan shows that an extend replaces **only the steps** of 203326; its title and other fields are unchanged. The RV-02 test-data sentence would therefore not be published by this plan.

## 21. Publication preview

| Preview | Request | Result | Plan SHA-256 |
|---|---|---|---|
| `P20261209T115301Z-a7655c` | `publish preview 203219 --run 20261209T111111Z-d7d30f` | **Blocked**, exit 8: "No functional area or suite candidate is available; select the destination with --suite or --new-suite." Application suite 203115 (Orion) was resolved, with no suite under it. | `8cf5c56c7bc0…` |
| `P20261209T115408Z-e35c23` | the same, with `--suite 203116` (owner-selected) | **Ready**, exit 0, 0 blockers | `5d84ef270aa88c1b2d589be518c9233bb8edf2e2634434c4ecdb4dc0c07d274e` |

**Ready plan `e35c23`:**
- **Destination:** Vatica / Sandbox, plan 203113 "Wdey_Test_Repository", existing static suite 203116 (Wdey_Test_Repository > Orion > Progress Notes), selected explicitly. Configuration 12 is inherited from the suite. These are the values configured through the existing settings, not framework defaults.
- **Live state:** the story is at revision 5, and the design was made from revision 5. Conventions were learned from the 10 cases of suite 203116.
- **Cases:** 0 new, 1 extend (TC-001 → 203326, steps 4 → 4), 0 reuse published. 7 cases are not approved and are not included.
- **Marker:** `sm1-203219-d9459b3a6954`.
- **Proposed writes:**
  - 0 suites created;
  - 0 work items created;
  - 1 work item extended (203326, revision 1, using `Test /rev`);
  - **1 link**: 203326 → story 203219, `Microsoft.VSTS.Common.TestedBy-Reverse` (MCP `tests`), status `needs-approval`;
  - 0 suite assignments (203326 is already in 203116).
- **MCP tools:** `wit_work_item_write`, `wit_work_item_link_write`.
- **Warnings:**
  1. no case-to-requirement relationship was observed, so the link convention is unknown;
  2. no story-relationship convention was observed, so the default `SM1_DEFAULT_LINK_TYPE` link applies;
  3. 7 cases are not approved.
- **Step 1 change:** the extend gives step 1 an expected result ("The chart opens."). The current step 1 of 203326 has none.

Both previews wrote only their local `publication-plan.json`. Writes were disabled.

## 22. Publication authorization checkpoint

**HARD STOP.** `P20261209T115408Z-e35c23` is ready but **not approved and not applied**. Applying it would:
- change existing case 203326;
- create a story link, which also changes story 203219.

Both actions are outside this milestone's authorization. The story link in particular needs its own explicit owner approval. Applying would need, at minimum, all of the following, which no agent may do or infer:
- the owner sets `ADO_ALLOW_WRITES=true`;
- an explicit owner approval of this plan hash, with `--approve-extend 203326` and, if wanted, `--approve-link 203326`;
- a separately authorized `--apply`.

## 23. Historical artifact comparison

**Snapshot:** 346 → 376 entries, aggregate `51a4c374…3ac4` → `d270e1deea0f…8752`.
- 0 entries removed and 0 changed. Every historical file is byte-identical.
- **30 new entries:**

| Class | Entries |
|---|---|
| Authorized new records (runs) | `a174ba` (directory + 4 files), `d7d30f` (directory + 9 files, including `resources-snapshot.json`) |
| Authorized resource-collection mutation | `resources/` (directory, `collection.json`, `audit.jsonl`, `revisions/` directory + 4 revision files) |
| Authorized new review-workspace mutation | `workspaces/20261209T111111Z-d7d30f/` (directory, `workspace.json`, `audit.jsonl`) |
| Authorized new records (publication previews) | `publications/P20261209T115301Z-a7655c/` and `…115408Z-e35c23/` (directory + `publication-plan.json` each) |
| Unexpected changes | **none** |

**Inspection:** PASS, 1,977 checks, 165 findings (PASS 126, INFO 39, 0 WARNING, 0 FAIL), 0 external operations, 0 local writes. Counts went from 17 to 19 runs, 8 to 9 workspaces, 16 to 18 publications, 11 to 13 audit chains, and 317 to 341 records. The new check kinds are `resource snapshot`, `resource collection` and `document resource provenance`.

**Browser files:** all 33 are byte-identical (verified with SHA-256), and none were added.

**Publication `4c4fbd`:** still "Approved and never applied".

**Historical execution plans:** unchanged.

**Comparison with the R.7B.3 generation (`ff5c84`, no resources):** that run needed one bounded repair, and its review had 0 major, 4 minor and 3 info findings. `d7d30f` needed no repair, and its review had 0 major, 4 minor and 2 info findings. The R.7B.4 preview of `ff5c84` was blocked (`nothing-to-publish`); `e35c23` is the first ready preview after productization. This comparison involves one run each and does not establish that the resources caused the differences.

## 24. Regression results

No code changed in this milestone.

| Suite | Result |
|---|---|
| typecheck | pass |
| UI build | pass |
| gatekeeper:test | 251/251 |
| gatekeeper:core:test | 334/334 |
| ado:test | 35/35 |
| gatekeeper:ui:test | 22/22 |
| **Total** | **642/642** |

The suites ran after the final snapshot, so they are not part of the artifact comparison. They use isolated synthetic roots and the loopback fixture server.

## 25. Confirmed defects

**No functional defect was found.**

There is one cosmetic defect in display text, confirmed in the `doctor --artifacts` output:
- the document-provenance finding reads "1 resource hold …";
- the audit-chain finding reads "10 entrys".

The pluralization is wrong. It was not corrected in this milestone. It is a proposal for the owner, and its correction would fall under the freeze's "confirmed defects".

The first preview's blocker is designed behaviour, not a defect: the planner never adopts a suite automatically.

## 26. Remaining limitations

- **Not exercised in this milestone (live):**
  - registered knowledge and ADO suite resources (both by owner decision);
  - Azure DevOps Wiki;
  - PDF, DOCX and XLSX uploads;
  - resources on the analysis stage, and execution-planning resource context;
  - the live bounded repair (not needed).
- **SR-0002 r1**, containing employee names, remains stored as a write-once revision under `artifacts/sm1/203219/resources/revisions/`. It never reached a prompt. The store has no deletion. Its removal would be an owner decision, outside the tool.
- **Content checks:**
  - they are heuristic, and the owner read every resource;
  - with ticket values allowed, record-identifier checks were skipped.
- **The story link** in the ready plan uses the default link type, because no convention was observed. Its effect is unverified until an authorized apply.
- **Reuse cases** have no steps, so they are not execution-ready (section 19).
- **Not live-verified:** publication writes, the execution gateway, functional execution, QAstage and Wiki.

## 27. Capability status changes

- **Supplementary test resources:** implemented and mock-tested, and now **partially verified live**. Manual instructions and a Markdown upload were authored, reviewed, accepted, selected, frozen and delivered to generation and independent review in one real run. Delivery and use are observable in the outputs.
  - **Not live-verified:** registered knowledge, ADO suites, Wiki, PDF, DOCX, XLSX, analysis-stage delivery and execution-planning context.
  - **Deferred:** SharePoint and OneDrive.
- **Test generation and independent review:** live-verified again, with resources. Repair was not exercised this time.
- **Publication:** a ready preview with an extend and a proposed story link is now live-verified (read-only). The write path is still **not** live-verified.
- **Workspace:** the owner's live review workflow is evidenced by its records: resource drafting, acceptance and selection, finding dismissal, and case approval. There is still no live Workspace-to-application functional workflow.
- **Unchanged:** browser discovery, execution planning, browser execution, defect intelligence, result publication, PDF reporting and QAstage.

## 28. Recommended next authorized operation

The owner decides on publication `P20261209T115408Z-e35c23` (plan `5d84ef27…`):
- **Either** authorize a sandbox publication write:
  - set `ADO_ALLOW_WRITES=true` themselves;
  - approve the plan with `--approve-extend 203326`, plus `--approve-link 203326` only if the story link is wanted;
  - authorize `--apply`.
- **Or** leave the plan unapproved. It does not expire, but a later change to a case revision or the story revision would require a new preview.

Separately, before any execution planning for TC-001, the owner decides which chart it uses (section 19). Nothing in this record authorizes either step.
