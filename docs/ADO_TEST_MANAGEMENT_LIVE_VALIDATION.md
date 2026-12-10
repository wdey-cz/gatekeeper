# ADO test management: controlled live validation plan (Milestone 3A)

> **Historical record.** The organization, project, plan, suite, story and case IDs in this document record what was validated on the dates given. They are not configuration, defaults or authorization for any future write. The tools take their target only from `ADO_ORG`, `ADO_PROJECT`, `ADO_PLAN_ID` and `ADO_PLAN_NAME` (see `.env.example`).

Status:
- **Live read-only phase: executed on 2026-12-03** (section 1a).
- **Live write phase: executed on 2026-12-03 against sandbox plan 203113 "Wdey_Test_Repository" only** (section 2a).
- No Portfolio resources were written.

This plan covers `src/utils/ado/testManagement.ts` through the `npm.cmd run ado:*` commands. Run it only as written, against resources a human has explicitly approved. Running this plan does **not** authorize any change to real regression cases, their outcomes or shared suites.

## 0. Approvals required before the write phase

Write down each item below with the approver's name and date. Leave a field blank and that step does not run.

| # | Item | Value (fill in) |
|---|---|---|
| A1 | Approval to write to plan 173585 "Combined Co Test Case Repository" for validation | |
| A2 | **Scratch parent**: an existing *static* suite under which a scratch child suite may be created (for example a dedicated "Sandbox" or "QA Tooling Validation" suite). Not a product regression suite | suite ID: |
| A3 | Scratch child suite name to create | `ZZ M3A validation <yyyy-mm-dd>` |
| A4 | **Scratch Test Cases**: two existing Test Case work items with no regression meaning, created manually by a human (the utility cannot create Test Cases) | IDs: , |
| A5 | Approval to change the outcome of the scratch cases' points **only inside the scratch child suite** | |
| A6 | Person responsible for manual cleanup (the utility cannot delete) | |

The PAT owner creates a PAT with **Test Management (Read & write)** and **Work Items (Read)**, with the shortest practical expiry, and writes it into the git-ignored `.env` file in an editor. It is never pasted into a terminal or chat. After validation, set `ADO_ALLOW_WRITES=false` again and revoke the PAT, or reduce it to read scopes.

## Proposed sandbox target (a proposal, not an approval)

The configured sandbox is project **Sandbox**, plan **203113 "Wdey_Test_Repository"**. It is used with `ADO_PROJECT=Sandbox`, `ADO_PLAN_ID=203113` and `ADO_PLAN_NAME=Wdey_Test_Repository`. The write phase could use:
- A2: scratch parent **203115** (Wdey_Test_Repository > Orion, static)
- A3: name **ZZ M3A validation 2026-12-03**
- A4: cases **203120** and **203132**, which are currently in 203116 Progress Notes (configuration 12) and would be added to the new scratch suite
- Outcome steps W8 to W11: run only against the point the new scratch suite gets for 203120

## 1. Live read-only phase (PAT with read scopes, `ADO_ALLOW_WRITES=false`)

| Step | Command | Expected |
|---|---|---|
| R1 | `npm.cmd run ado:list-suites` | Exit 0. The plan name is verified. 62 suites (count at 2026-12-03, may change). Root 173586. The types show as `StaticTestSuite` / `DynamicTestSuite` / `RequirementTestSuite` |
| R2 | `npm.cmd run ado:list-suites -- --path "Combined Co Test Case Repository > Orion" --json` | Exit 0. Subtree of Orion (178730), including Research Mode 187685 |
| R3 | `npm.cmd run ado:get-points -- --suite 187685 --case 202918` | Exit 0. One point (737581 at discovery time), configuration 13 "Windows 10", current outcome shown. **Read only. Do not update this case** |
| R4 | `npm.cmd run ado:add-cases -- --suite 187685 --cases 202918` (no `--apply`) | Exit 0, `already-present`, nothing written |
| R5 | `npm.cmd run ado:add-cases -- --suite <a dynamic suite ID from R1> --cases 202918` (no `--apply`) | Exit 2, `unsupported-suite-type` (query-based) |
| R6 | `npm.cmd run ado:create-suite -- --parent 178730 --name "Research Mode"` (no `--apply`) | Exit 0, `exists` (187685) |
| R7 | Temporarily set `ADO_PLAN_ID` to another plan ID visible to you, then run `ado:list-suites` | Exit 2, `plan-mismatch`. Restore `ADO_PLAN_ID=173585` |
| R8 | Temporarily blank `ADO_PAT`, then run `ado:list-suites` | Exit 4, `missing-pat`. Already verified on 2026-12-03 |

Check after every step: the output contains no PAT, `Authorization` value or e-mail address.

### 1a. Results (2026-12-03, REST with PAT, `ADO_ALLOW_WRITES=false`)

| Check | Result |
|---|---|
| R1 Portfolio `list-suites` | ✅ exit 0. Plan name verified. 62 suites (43 static, 8 dynamic, 11 requirement). Root 173586. No warnings |
| R1 Sandbox `list-suites` | ✅ exit 0. "Wdey_Test_Repository" verified. 5 static suites. Root 203114 (default configuration 12) |
| R7 plan guard | ✅ exit 2, `plan-mismatch`, when plan 203113 was used with the default expected name |
| R2 `--path` subtree (PowerShell `npm.cmd`, Git Bash `npm`) | ✅. ⚠️ Through Git Bash, `npm.cmd` broke the quoting and `cmd.exe` redirected `>` into a stray empty file. That file was removed, and the docs and skill now require `npm` in Git Bash |
| R3 `get-points` 187685/202918 | ✅ one point, 737581, configuration 13, `passed` / `completed`. Read only |
| R4 add 202918 to 187685 (dry run) | ✅ `already-present` |
| R5 add to dynamic 174919 / requirement 199223 (dry run) | ✅ exit 2, `unsupported-suite-type`, with reasons |
| R6 create "Research Mode" under 178730 (dry run) | ✅ `exists` → 187685 |
| Story 189489 as a case (dry run) | ✅ exit 2: "User Story, not a Test Case" |
| Case ID used as point ID | ✅ exit 2: "A test case ID is not a test point ID" |
| Sandbox `get-points` 203116/203120 | ✅ point 737633, configuration 12, `unspecified` |
| Sandbox dry runs: create under 203115, add 203120,203132 to 203135, outcome for 203120 | ✅ `would-create`, `would-add` ×2, `would-update` (unspecified → passed) |
| R8 missing PAT | ✅ exit 4, no request sent |
| Response shape | REST returns camelCase `staticTestSuite`, while the MCP connector showed `StaticTestSuite`. The utility accepts both |

### 1b. Sandbox rejection checks (2026-12-03, plan 203113 only, `ADO_ALLOW_WRITES=false`, approved by the plan owner)

| Check | Result |
|---|---|
| W0 `create-suite --apply`, `add-cases --apply`, `update-outcome --apply` | ✅ exit 5, `writes-disabled`, for all three |
| Suite from another plan (187685) and a nonexistent suite (999999) | ✅ exit 2: "does not belong to plan 203113" |
| Suite name containing `>` | ✅ exit 2, `invalid-input` |
| Existing name, different case ("progress notes" under 203115) | ✅ `exists` |
| User Story 189489 / missing ID 999999999 among the cases | ✅ exit 2, `invalid` with reasons; an apply would be rejected as a whole |
| Case already in the suite | ✅ `already-present` |
| Case ID as point ID; point of another case (737634) | ✅ exit 2: "A test case ID is not a test point ID" |
| Outcome `NotApplicable` | ✅ exit 2 |
| Unknown configuration 13; point 737633 together with configuration 13 | ✅ exit 2 |
| Point 737633 together with configuration 12 (consistent) | ✅ `would-update` |
| State afterwards | ✅ unchanged: 5 suites, points 737633/737634 `unspecified` with their original timestamps, 203135 empty |
| Bug found | `update-outcome --json` produced invalid JSON: the redactor treated the `"authorization": {` key as an HTTP header. Fixed, with regression tests that every command's `--json` output parses |

### 1c. Test case step edit (2026-12-03, Sandbox case 203120, requested by the plan owner)

This edit is outside the scope of the `ado:*` utility, which does not edit work items. It was done with the ADO MCP `wit_work_item_write update` tool:
- The update was guarded by `Test /rev = 1` (optimistic concurrency), and `Replace /fields/Microsoft.VSTS.TCM.Steps` appended step id 5 (`ValidateStep`) with `last="5"`.
- The revision went from 1 to 2. Steps 2 to 4 were preserved byte for byte.
- A read-back through `AdoClient.getTestCase` and `parseStepsXml` gave 4 steps, with the new step 4 "Check that the fridge door is fully closed" → "Door is sealed and the elephant is still inside". Case 203132 was untouched.
- Revert, if wanted: restore revision 1 from the work item history in the ADO UI, or remove the step there.

## 2. Live write phase (only after A1 to A6; `ADO_ALLOW_WRITES=true`)

Write `P` for the scratch parent (A2), `N` for the scratch name (A3), `C1`/`C2` for the scratch cases (A4) and `S` for the created scratch suite ID.

| Step | Command | Expected |
|---|---|---|
| W0 | With `ADO_ALLOW_WRITES=false`: `ado:create-suite -- --parent P --name "N" --apply` | Exit 5. No request is sent |
| W1 | `ado:create-suite -- --parent P --name "N"` | Exit 0, `would-create`, configurations inherited |
| W2 | `ado:create-suite -- --parent P --name "N" --apply --json` | Exit 0, `created`, verification name/parent/type/plan all match. Record `S` |
| W3 | Repeat W2 | Exit 0, `exists` (no duplicate). Confirm in the ADO UI that there is exactly one suite `N` under `P` |
| W4 | `ado:add-cases -- --suite S --cases C1,C2` | Exit 0, both `would-add`. Configuration source shown |
| W5 | `ado:add-cases -- --suite S --cases C1,C2 --apply --json` | Exit 0, `complete`, both `added`, with point assignments |
| W6 | Repeat W5 | Exit 0, `nothing-to-do`. Both `already-present`; no POST |
| W7 | `ado:get-points -- --suite S --case C1` | Exit 0. One point per configuration. Record point ID `T1` |
| W8 | `ado:update-outcome -- --suite S --case C1 --outcome Passed` | Exit 0, `would-update` (or exit 3 if C1 has several points; then add `--point T1`) |
| W9 | `ado:update-outcome -- --suite S --case C1 --outcome Passed --point T1 --note "M3A validation" --apply --json` | Exit 0, `updated`. The read-back outcome is `passed` |
| W10 | Repeat W9 | Exit 0, `unchanged`, no PATCH |
| W11 | `ado:update-outcome -- --suite S --case C1 --outcome Blocked --point T1 --apply` and then `--outcome Failed` | `updated` each time. Check the point history in the ADO UI (see open questions) |
| W12 | `ado:update-outcome -- --suite S --case C1 --outcome Passed --point <a point ID of C2>` | Exit 2: a test case ID is not a test point ID; no write |
| W13 | Set `ADO_ALLOW_WRITES=false` | Later `--apply` commands give exit 5 |

At each write step, compare the CLI result with the ADO web UI. Any `unverified` or `partial` result (exit 6) ends the validation. Investigate it in the UI and do not re-run the step.

### 2a. Results (2026-12-03, project Sandbox, plan 203113, `ADO_ALLOW_WRITES=true`, approved by the plan owner)

| Step | Result |
|---|---|
| W1 preview | ✅ `would-create` under 203115 (Wdey_Test_Repository > Orion), configurations inherited |
| W2 create | ✅ `created` suite **203215** "ZZ M3A validation 2026-12-03". Verification read: name, parent, type and plan all match |
| W3 repeat | ✅ `exists` (203215). The hierarchy shows exactly one suite with that name (6 suites in total) |
| W4 preview add 203120, 203132 | ✅ `would-add` ×2, configuration source `suite-default` [12] (inherited from root 203114) |
| W5 add | ✅ `complete`. 203120 → point **737635**, 203132 → point **737636** (configuration 12 "Windows 10") |
| W6 repeat | ✅ `nothing-to-do`, both `already-present` |
| W7 get-points | ✅ 737635, `unspecified` / `ready` |
| W8 preview Passed | ✅ `would-update` unspecified → passed |
| W9 Passed | ✅ `updated`, read back as `passed` |
| W10 repeat Passed | ✅ `unchanged`, no write |
| W11 Blocked, then Failed | ✅ `updated` each time, read back as `blocked` and then `failed` |
| W12 point of the other case (737636); case ID as point ID (203120) | ✅ exit 2, "A test case ID is not a test point ID"; no write |
| Final state | 737635 `failed` (state `notReady`, inactive). 737636 `unspecified`. The original Progress Notes points 737633/737634 are unchanged (`unspecified`, original timestamps) |
| Reconciliation | Not exercised live, because no write failed ambiguously. Mock-tested only |

**Open questions resolved:**
- **Point history:** the outcome PATCH creates a completed test run. Point 737635 shows `lastTestRunId 137020` and `lastResultId 100000`. Run 137020 has one result: Failed, Completed, duration 0, `runBy` the PAT owner. Each of the three outcome changes most likely created its own run.
- **Configuration defaults:** still open. The utility sent the suite default [12] explicitly, so the server's behaviour when `pointAssignments` is omitted was not observed.
- **Non-static parents:** still open, because the sandbox has static suites only.
- **Error mapping for an insufficient-scope PAT:** still open.

## 3. Cleanup (manual, by A6)

The utility has no delete or remove operation by design. In the ADO web UI:
- remove C1/C2 from suite S, or delete suite S
- leave or close the scratch Test Cases as the team prefers

Record what was removed.

## 4. Open questions this plan resolves

- **Configuration defaults.** What the server does when `pointAssignments` is omitted in the add-cases POST. The utility always sends explicit or suite-default configurations, so this matters only when a suite has no defaults at all.
- **Non-static parents.** Whether the server allows a static child under a non-static parent. The utility refuses this conservatively.
- **Error mapping.** The exact error status and body for an insufficient-scope PAT (expected 401/403, which maps to exit 4).

## Recorded read-only evidence (2026-12-03, via the ADO MCP connector, no PAT)

- `list_suites` for plan 173585 gave 62 suites. Every one parsed with `SuiteModel`. `buildHierarchy` produced no warnings:
  - Root: 173586, static, `inheritDefaultConfigurations=false`, defaults [13].
  - 178730 Orion and 173589 Compass are static, with parent 173586.
  - 187685 Research Mode is static, with parent 178730, depth 2, inheriting.
  - Types: 43 `StaticTestSuite`, 8 `DynamicTestSuite`, 11 `RequirementTestSuite`. This is PascalCase, which differs from the documented camelCase enum, and it led to the case-insensitive comparison fix.
- `list_cases` for suite 187685 gave 18 cases, each with `workItem {id, name}` and `pointAssignments [{id, configurationId 13, configurationName "Windows 10", tester}]`. This matches `SuiteTestCaseModel`. Case 202918 has point 737581.
- These were MCP connector responses. They are believed to be the REST payloads passed through, but the REST responses still need to be confirmed in R1 to R3.

## 5. SM1 publication (Milestone 3B), live checks on 2026-12-03

Configuration: `.env` targets Vatica / **Sandbox**, plan 203113 "Wdey_Test_Repository". This is the plan owner's approved scratch plan.

### 5a. Read-only publication preview, story 189489

- Run `20261203T121128Z-b9d428`. A local review workspace was created; nothing was approved.
- `sm1:publish -- 189489 --run 20261203T121128Z-b9d428` exited with code 8 (blocked) and made **no ADO writes**.
- A project-scoped REST client (project Sandbox) read the Portfolio story 189489 successfully: title, revision and relations.
- **The story has changed since generation: live revision 42, the cases were designed from revision 39.** The planner raised `story-changed`, which needs a human reassessment or a fresh analysis and generation.
- Destination:
  - The analysis suite candidates (187685, 178730) are Portfolio suites that are not in plan 203113, so the planner fell back to the functional area.
  - It proposed a new static suite "Research" under 203115 "Wdey_Test_Repository > Orion", with configuration 12 inherited from suite 203115. Creating it would need explicit approval.
- Conventions:
  - There are no test cases in the sandbox Orion suites, so no field value could be confirmed. The planner omits unobserved fields and warns about them.
  - The story-to-case relationship was learned from story 189489's link to 202918: `System.LinkTypes.Hierarchy-Reverse`.
- The planner also warned that the story (Portfolio) and the plan (Sandbox) are in different projects.

### 5b. Guarded MCP write session (sandbox case 203132 only)

Both probes carried `Test /rev = 999` against a case at revision 1, so Azure DevOps rejects them even when the guard allows them.

| Check | Result |
|---|---|
| Allow path: `ClaudeMcpWriter`, exact authorized `wit_work_item_write` update | The guard logged "allow" for the operation. The MCP tool returned `VS403351: Test Operation for path /rev failed, value 1 was not equal to test value 999.` This confirms that the MCP tool sends a numeric `Test /rev` operation. |
| Deny path: authorization for title A, model asked to send title B | The guard denied with "the arguments do not exactly match any authorized operation". The CLI recorded it in `permission_denials`. The model did not retry. |
| Hook command with a path containing spaces | It works: `node "C:/VS Code code/.../mcpWriteGuard.mjs"`. |
| State after both probes | 203132 is still at revision 1 with its title unchanged. |

Not yet validated live, and still needing explicit approval:
- A real sandbox publication: create Test Case, link, add to suite, read points.
- The MCP `linkType` value `parent`. Its mapping to `System.LinkTypes.Hierarchy-Reverse` is unverified. The executor verifies the link type by reading relations back and reports a mismatch as a failure.
- Linking a sandbox case to Portfolio story 189489 would also add a relation on the Portfolio story, which changes its revision. That is a Portfolio write and is not approved.
