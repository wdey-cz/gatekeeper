# Milestone 4B.2.1C: First Live Functional Execution Qualification

**Status:** Part 1 (sections 1–21) is the planning checkpoint (Checkpoint 1). Part 2 (sections E1–E21) is the owner-authorized execution phase 4B.2.1C-E: one attempt, `X001`, **completed with functional outcome Blocked**. Date: 2026-12-09 (UTC). Project `sm1`, story 203219, TC-001, Devtest, Microsoft Edge. Part 1 is kept as written at the checkpoint. No ADO write occurred in either part.

## 1. Executive summary

- One fresh live execution plan, **`E20261209T124915Z-2bc241`**, was created by a single tool-less planner session that the owner started in the Workspace Execute tab. It covers TC-001 only.
- **Planner:** `claude-opus-5-5`, StructuredOutput only, no MCP server; 5 turns, 203 s, CLI estimate $1.27; valid on the first and only attempt.
- **Chart binding:** the planner did not substitute the designated QA chart. It blocked the case until a person bound it. The owner then edited the entry twice through the existing JSON editor (revisions 2 and 3). The edits:
  - bound `3095351-e1119qa2` explicitly in the preconditions and action text, with identity and equivalence stop conditions;
  - reworded two read actions that had falsely triggered the write-hint check;
  - removed the free-text blockers, which the action-level approval mechanism already covers.
- **Chart opening (A04)** is classified **StateChange** (persistent, High risk, explicit approval). This was the planner's own classification, based on the owner-confirmed knowledge. The owner approved it separately (`XA-0001`), acknowledging the reviewer-assignment side effect.
- **Case approval:** the owner approved the case (`XA-0002`). Both approvals bind plan revision 3, entry revision 3 and entry hash `83a981fc…`.
- **Readiness:** `execute --list` reports **1 ready, 0 not ready, 0 attempts**.
- **Unchanged:** ADO writes stay disabled; the historical artifacts are preserved; the regression suites pass.

## 2. Authorized scope

- **Authorized:** planning only, for TC-001 of run `20261209T111111Z-d7d30f` (workspace revision 5; case revision 1, `e6b8227a…`; ADO 203326 at revision 2; publication `e35c23`; plan 203113, suite 203116, configuration 12, point 737641), Devtest, Edge, data policy 2. The designated synthetic QA chart is `3095351-e1119qa2`, and the reviewer-assignment side effect is permitted for it, subject to the explicit action approval.
- **Not authorized:** functional execution, browser-check, chart opening, ADO writes, regeneration, approvals by the agent, reassessment of historical plans, and new features. The feature freeze is active.

## 3. Starting baseline

- **Doctor:**
  - Gatekeeper 0.1.0, 0 errors;
  - project `sm1`; trusted policy `sm1` v1, data policy 2;
  - Devtest URLs match the approved hosts;
  - Edge 158.0.4370.61, `@playwright/mcp@0.0.86`, Claude CLI 2.1.335 signed in;
  - Devtest profile present and **unlocked**;
  - reviewer allowlist and execution environment configured (values not shown);
  - knowledge `playwright.md` `a8955ea899ad` (hash-verified).
- **Artifacts:** 391 entries, `261ae70ee3c0…f768`, identical to the 4B.2.1B-P end state, so **there were no intervening owner changes**. Inspection PASS, 1,998 checks (PASS 130, INFO 39, 0 WARNING, 0 FAIL).
- **Browser-check files:** 33.
- **Execution plans:** 3 historical.
- **Regression baseline:** 642 tests.

## 4. Write gate restoration verification

Doctor reported **"Writes: disabled (ADO_ALLOW_WRITES is not true)"** at the start, again before the readiness check, and at the end. A narrow GET reported `allowWrites` false. `.env` was not read.

## 5. Approved case and publication mapping

- **Workspace `d7d30f`** (revision 5): TC-001 is `Published`, case revision 1, content hash `e6b8227af262…`, approval intact, publication `P20261209T115408Z-e35c23` ("published and verified").
- **ADO (one GET, case 203326 only):** revision 2, Test Case, 4 steps, normalized step digest `447c46b2ebd6…`, equal to the approved steps.
- **The plan's ADO mapping:** test case 203326, point 737641, suite 203116, source `ado-registry (published, verified)`.
- **The four approved steps:**
  1. Open the chart for visit 3095351 in Orion on devtest. → The chart opens.
  2. Navigate to Research Mode and select the Documents tab. → The Documents tab loads and lists document entries.
  3. Locate the progress note entries with the repro note's provider and the date of service 7/7/2025. → Exactly one document entry displays for that note, not two.
  4. Check the provider and date of service shown on that entry. → The entry shows the same provider and the date of service 7/7/2025 of the original note.

## 6. Chart-binding assessment

**What the identifier is.** SR-0002 (owner-authored, accepted, frozen in the run snapshot) defines its test data as "your own copy of Epic visit 3095351". Its tester table lists `3095351-e1119qa2` for "QA tester 2 (Use this one, claude)". It adds: "The first person to open a new chart becomes its reviewer" and "Use the 7/7/2025 notes".

`3095351-e1119qa2` is therefore a **chart copy of visit 3095351**, not a different visit. TC-001 names the visit and no particular copy, so binding the QA copy keeps the case's meaning. The registered knowledge (section 5) records the same designation.

**How it can be represented.** The planner's and a person's `requiredData.value` may hold only a `<placeholder>`: `derive.ts` removes literal values even from human edits. A data value therefore cannot carry the binding. With ticket values allowed, the binding can be expressed in the entry's preconditions and action text, which the approvals bind. No new mechanism was used or added.

**What happened:**
- **Revision 1 (planner):** the planner did not substitute the copy. It added the blocker "A person must bind the chart instance … If binding the copy changes the case's meaning, a new case revision is needed", and a `repro-chart-binding` data item (`to-be-provided`, placeholder).
- **Revisions 2 and 3 (owner edits):**
  - **Precondition:** "Owner-designated execution target: synthetic QA chart 3095351-e1119qa2, a copy of Epic visit 3095351. Identify this exact copy before opening; stop if its identity is ambiguous."
  - **Equivalence:** "The designated copy must contain the relevant progress note dated July 7, 2025 (7/7/2025). Verify equivalence … after opening and before evaluating the note assertions; stop if equivalence cannot be established."
  - **Actions:** A02 to A05 name the copy, with stop conditions. A02 searches for the copy, falling back to the visit ID. A03 must identify a unique row. A04 opens only that row. A05 verifies the chart's identity.
- **The case and publication** are unchanged: revision 1, `e6b8227a…`, ADO 203326 revision 2.

**Prerequisite that cannot be checked before opening:** chart equivalence (visit 3095351 with the 7/7/2025 note). It is verified after A04, by A05 and V01, with a stop condition.

## 7. Fresh execution plan

| Item | Value |
|---|---|
| Execution ID | `E20261209T124915Z-2bc241` |
| Plan revision | **3** (1 created 12:49:15Z; 2 and 3 owner edits 13:02:40Z and 13:05:38Z) |
| Canonical plan digest (`hashOf`) | `3f188662e7df793e2d37c99280a410008cdb4b737a53cede386b8dbf23f6c686` (equal to the last audit entry) |
| Plan file SHA-256 | `c3f6a2743c098c7526d0251d0f4cf9032cd109bbae6e6c8e0e867fdc843e5783` (manifest matches) |
| Entry | TC-001, revision 3, origin `edited`, entry hash `83a981fcc11bc76f574843a60d38a5234cc4dc0d3bca392ec104f979b57808e3` |
| Case | test case revision 1, content `e6b8227af262…`, state Published |
| Environment / browser | devtest / msedge; data policy 2, assessed 12:49:15Z, environment live-validated |
| Scope | 1 case; TC-002 to TC-008 not included; 0 plan issues |
| Feasibility / risk | PartiallyAutomatable / High (one persistent StateChange) |
| Data write | `PersistentWrite` (kinds Navigation, TransientInput, Read, StateChange) |
| Planner inputs | source pack `f96ae141…`, approved cases `3774c084…`, ADO mappings `78aebafc…`, playwright doc `a8955ea8…`, automation inventory `ae739e14…`, skill `256c7ab6…`, supplementary resources `250b2996…` |

**Audit chain** (5 entries, intact):
1. execution-plan-created;
2. entry-edited (revision 2);
3. entry-edited (revision 3);
4. action-approved `XA-0001`;
5. case-approved `XA-0002`.

**Planner notes:**
- "Opening a chart is classified StateChange per owner-confirmed reviewer-assignment knowledge."
- SR-0002's shared-card statement "may conflict with derived REQ-007 and is reported, not followed. Its URL was ignored."
- "ADO mapping: test case 203326, point 737641; no ADO writes are planned."

## 8. Planner runtime and cost estimate

One session (`planner/session-001.json`): `claude-opus-5-5`, tool profile `none` (tools: StructuredOutput only; MCP servers: none), 5 turns, 203,355 ms, CLI estimate **$1.269961**. That figure is the CLI's own estimate, not a subscription charge. The output was valid on the first attempt, with 0 planner issues. There was no regeneration.

## 9. Resource context integrity

- **Inherited:** the run snapshot digest `b3219aac…691e689`, identical to the frozen generation snapshot, with SR-0001 r1, SR-0002 r2 and SR-0003 r1 (generation and review stages).
- **Added:** 0 planning resources.
- **Resource context:** digest `250b29963ba3711c204e61c72c19d6927b831866aaebf15dfcaab28e4f96250e`, which equals `supplementaryResourcesSha256` in the planner inputs and `resourceContextSha256` in both approval bindings.
- **Inspector:** "resource context" PASS (3 inherited, 0 additional, digest verified and bound).
- **Evidence of influence:**
  - The planner's revision-1 blocker cites SR-0002 and the project knowledge for the designated copy.
  - Its notes report SR-0002's REQ-007 conflict and say its URL was ignored.
  - A04's classification cites the owner-confirmed knowledge.
- **Effect on authorization:** none. No resource expanded hosts, data scope or authorization.

## 10. Registered knowledge integrity

`projects/sm1/knowledge/playwright.md` passed hash verification at load (`a8955ea899adbc4bca43d3558e579c593bd1997f5b31ab1cffa7541b15a7af96`, also recorded as `playwrightDocSha256`). Analysis knowledge `943298d547a6`. Neither changed in this milestone.

## 11. Action classifications

All the final actions are below. "Approval" names the record that covers each action.

| Action | Step | Kind | Write class | Risk | Explicit approval | Target | Data | Stop condition / observable |
|---|---|---|---|---|---|---|---|---|
| A01 | 1 | Navigation | none | Low | no (`XA-0002`) | Orion Clinical Work Queue (`/orion/queue`) | — | landing page loaded |
| A02 | 1 | TransientInput | transient | Low | no (`XA-0002`) | searchbox "Search by Visit ID or patient name" | repro-visit, repro-chart-binding | search for `3095351-e1119qa2` (fallback 3095351); open nothing |
| A03 | 1 | Read | none | Low | no (`XA-0002`) | "Work queue items" list | repro-visit, repro-chart-binding | stop unless a unique row for the copy is identified |
| **A04** | 1 | **StateChange** | **persistent** | **High** | **yes (`XA-0001`)** | row-scoped chart-open control of the bound chart (unobserved; possibly "Start Review") | repro-chart-binding | stop if the control is ambiguous or has effects beyond chart opening and the approved reviewer assignment |
| A05 | 1 | Read | none | Low | no (`XA-0002`) | chart view | repro-visit, repro-chart-binding | stop unless the copy's identity is established (V01) |
| A06 | 2 | Navigation | none | Low | no (`XA-0002`) | "Research Mode" (unobserved) | — | — |
| A07 | 2 | Navigation | none | Low | no (`XA-0002`) | "Documents" (unobserved) | — | — |
| A08 | 2 | Read | none | Low | no (`XA-0002`) | Documents panel | — | entries listed (V02) |
| A09 | 3 | Read | none | Low | no (`XA-0002`) | progress note entries | date, provider | stop rather than infer the provider oracle (V03) |
| A10 | 4 | Read | none | Low | no (`XA-0002`) | repro note entry | date, provider | compare with independently established values (V04) |

- **Flags and assessments:** no action needs assessment, none is denied by default, and no `assessAction` record exists.
- **Revision-1 flags:** A05 and A08 were flagged because their descriptions contained "Confirm"/"confirm". These were false positives of the write-hint check. The owner reworded them ("Inspect … verify", "observe"), and the re-derivation cleared the flags. They are reads.
- **Not authorized by the plan:**
  - saving, completing reviews, skipping patients, or changing status;
  - unassigning;
  - FHIR reload;
  - opening other charts;
  - deletion;
  - cleanup (the reviewer assignment "remains and must be recorded").
- **Locators:** the chart-open, Research Mode and Documents locators were never observed (a planner limitation). If an unobserved control is unclear, the gateway's local target inspection and the stop conditions apply.

## 12. Reviewer-assignment side effect

- **A04** has kind StateChange, `persistentWrite: true`, `requiresExplicitApproval: true`, risk High. Its side effect: "May assign the signed-in user as the chart's reviewer (owner-confirmed, first opener becomes reviewer)".
- **Case-level side effects:** "Possible reviewer assignment on the opened chart."
- **Cleanup:** none possible. The assignment remains and must be recorded.
- **`XA-0001`** (action scope, 13:05:50Z, active):
  - **Binds:** execution `2bc241`, plan revision 3, entry revision 3, entry hash `83a981fc…`, action hash `bb31af7efaab…`, intended action A04 (hash `2cfefb22a653…`), test case revision 1 / `e6b8227a…`, devtest/msedge, data-scope hash `bcd68e016380…`, data policy 2, project `sm1`, resource context `250b2996…`.
  - **Approved side effects:** exactly the A04 side effect.
  - **Does not authorize:** ADO result publication, ADO test run creation, ADO outcome updates, defects, test case changes or publication.
- **No general permission was treated as approval.** The owner made the action approval separately, through the existing control.

## 13. Data-protection assessment

- **Status:** `Cleared`, exposure `none`, no required controls. Devtest is owner-confirmed synthetic (data policy 2).
- **Data sources:**
  - `repro-visit` and `repro-date-of-service`: ticket references (source 3), allowed because `SM1_ALLOW_TICKET_VALUES` is true (owner-confirmed);
  - `repro-chart-binding`: to-be-provided, not identifying;
  - `repro-note-provider`: existing environment data (source 1), identifiability `possible`.
- **PHI exposure:** "likely" (work queue rows, chart view, Documents entries). This is acceptable under data policy 2. No employee data or credentials are planned, and sign-in remains a human checkpoint.
- **Values:** no literal record values appear in `requiredData`; all four values are placeholders.

## 14. Functional assertion mapping

| Assertion | Step | After | Method | Expected |
|---|---|---|---|---|
| V01 | 1 | A05 | accessible-text | the chart view of designated copy `3095351-e1119qa2` of visit 3095351, not an identity-provider or unauthorized page |
| V02 | 2 | A08 | accessible-text | the Documents tab with at least one entry |
| V03 | 3 | A09 | accessible-text | **exactly one** entry for the original repro note's provider and **July 7, 2025 (7/7/2025)**, not two; the provider is established independently, never inferred from the observed entry |
| V04 | 4 | A10 | **manual-observation** | the entry shows the independently established provider and **July 7, 2025 (7/7/2025)**; human confirmation required; "no unconditional PASS without that check" |

**Expected date:** consistent everywhere. The case, the preconditions, A09, A10, V03 and V04 all say 7/7/2025, the date the case and SR-0002 name.

**Provider handling:**
- The approved case leaves the provider unspecified. Its test data says "the tester reads it from the chart", because no pre-fix baseline exists.
- The plan is stricter than the case. It requires an independently established expected provider, and marks V04 manual-observation.
- The engine passes no human-supplied value to the session during a run, and `requiredData` can hold only placeholders.

**How outcomes are derived** (`deriveOutcome`):
- **Passed** needs all four assertions verified with evidence the gateway stored.
- **Failed** needs an evidenced contradiction, for example two 7/7/2025 entries.
- Otherwise the case is **Blocked**.

So unless the provider oracle is available to the session, the likely outcome of V03 and V04 is "not verified", and the case would be **Blocked** for missing oracle or test data, not Failed and not a defect. I am not certain how the execution session will report a manual-observation assertion. Navigation success alone never passes the case.

## 15. Required owner approvals

All of these were completed by the owner, through the Workspace:
- **`XA-0001`:** explicit action approval of A04, with its side effect acknowledged.
- **`XA-0002`:** case approval of TC-001, entry revision 3. It covers A01–A03 and A05–A10, binds all ten intended actions (hash `41f94801eaf3…`) and both side-effect statements.

The agent approved nothing and inserted no record. The inspector reports "approval records" PASS (2 active, 0 invalidated, 0 revoked) and "approval state" (1 approved, 0 pending).

**For execution:** a separate owner authorization of the exact plan (section 21). Any entry edit invalidates both approvals.

## 16. Remaining blockers

- **Plan blockers:** none (`blockers: []`). Readiness: 1 runnable, 0 skipped.
- **Execution-time prerequisites** (stop conditions, not plan blockers):
  1. Sign in to Orion, a human checkpoint if needed.
  2. Deployment of the fix: a person confirms it; it cannot be verified in the browser.
  3. Unique identification of `3095351-e1119qa2` before opening.
  4. Its equivalence (visit 3095351, note of 7/7/2025) after opening.
  5. The unobserved chart-open control must be unambiguous. If it is "Start Review" with effects beyond opening, stop.
  6. The independent provider oracle (section 14).

## 17. Historical snapshot comparison

**Snapshot:** 391 → 403 entries, aggregate `261ae70e…f768` → `29d2db6564fa…85ca6`. 0 changed, 0 removed.

**New entries (12):** `d7d30f/executions/` and `E20261209T124915Z-2bc241/` with:
- `audit.jsonl`, `execution-approvals.json`, `execution-plan.json`, `manifest.json`;
- `planner/session-001.json`;
- `revisions/execution-plan.r0001`–`r0003.json`.

All are the authorized plan and its supported planning evidence. There were **no unexpected changes**.

**Inspection:** PASS, 2,071 checks (PASS 137, INFO 41, 0 WARNING, 0 FAIL), 0 external operations, 0 local writes. For the new plan:
- PASS: recognized plan schema, resource context, revision snapshots, approval records, manifest integrity, planner session records, hash chain (5);
- INFO: "no results: it has not been executed".

**Preserved:**
- every generation run, resource revision and the frozen snapshot;
- workspace `d7d30f` (unchanged by planning);
- publication `e35c23` and its results;
- the registry;
- `4c4fbd` (approved, unapplied) and `a7655c`;
- the three historical execution plans (each still 0 ready);
- all 33 browser-check files, byte-identical, with none added.

No execution results, browser artifacts, runs or publications were created.

## 18. Regression results

| Suite | Result |
|---|---|
| typecheck | pass |
| UI build | pass |
| gatekeeper:test | 251/251 |
| gatekeeper:core:test | 334/334 |
| ado:test | 35/35 |
| gatekeeper:ui:test | 22/22 |
| **Total** | **642/642** |

No code change was made. The aliased suites were not counted twice, and the policy fingerprints (R.3 baseline) are unchanged.

## 19. Confirmed defects

**None.** Planning, classification, approval binding and readiness behaved as designed. These observations are recorded as usability limitations, not defects:
1. **Redundant textual blockers.** The planner wrote free-text blockers into the entry, including "The chart-open StateChange … needs explicit approval", which the action-level approval already enforces. A free-text blocker blocks readiness until a person removes it by editing the entry. That edit is a new entry revision, so it invalidates any earlier approvals.
2. **JSON editing experience.** Binding the chart and clearing blockers needed two edits to the whole entry in the raw JSON editor. There is no structured field for an execution test-data binding, and `requiredData.value` cannot carry a literal value even from a person. So the binding lives in free text (preconditions, action descriptions), and the only verification of it is the one written into those texts.
3. **Write-hint false positives.** The heuristic flagged read actions whose descriptions said "confirm". Rewording cleared the flags through re-derivation, without an `assessAction` record. This is the existing design (a human edit is audited, `entry-edited`). But a flag cleared by rewording leaves no explicit assessment rationale.

These are proposals for owner consideration. No change was made: the feature freeze is active.

## 20. Decisions and deviations

- **Plan creation:** done by the owner in the Workspace, not by the agent. There is no console planning command (`gatekeeper plan` is "planned"), and agents do not drive the Workspace. The brief said to "invoke the actual Claude planning runtime once": it was invoked once, by the owner's action.
- **Readiness:** evaluated with `gatekeeper execute 203219 --run … --execution … --list`, which evaluates readiness only and launches nothing.
- **ADO:** one narrow GET of case 203326 (revision, type, step digest), as §6 permits. No story or suite reads.
- **Code:** none changed; no test pin changed; the knowledge is unchanged.

## 21. Exact proposed next execution operation

This requires **separate owner authorization of this exact plan**. Recommended form:

```text
.\gatekeeper.cmd execute 203219 --run 20261209T111111Z-d7d30f --execution E20261209T124915Z-2bc241 --cases TC-001
```

Alternatively, use **Start Execution** in the Workspace Execute tab for this plan.

Before starting, the owner:
- confirms ADO writes are disabled;
- is present for a possible SSO checkpoint in the visible Edge window;
- decides whether to supply the expected provider oracle. Supplying it would require an entry edit, which invalidates `XA-0001` and `XA-0002` and needs re-approval. Without it, the likely outcome is Blocked (section 14).

Exit codes: 0 passed, 1 failure, 2 invalid, 3 incomplete, 4 failed.

---

# Part 2: Execution phase (4B.2.1C-E, first live functional execution)

**Summary.** One owner-authorized attempt, **`X001`**, was started by the development agent through the CLI and monitored to completion. Status `completed`, exit code 3 (incomplete).
- **Functional outcome: TC-001 Blocked.** V02 was verified. V01, V03 and V04 were not verified: the chart's identity could not be confirmed in the chart view, and the expected-provider oracle was unavailable (known, owner-accepted). No assertion was contradicted, so there is **no Failed result and no application defect**.
- **Infrastructure outcome:** the engine, profile lock, MCP lifecycle, sign-in pre-check, gateway (including enforcement of the one approved persistent write), PreToolUse guard (allow and deny paths), evidence capture, outcome derivation, result persistence and the Results read path all worked as designed in this attempt. One confirmed latent engine defect was found by code inspection (E18, D1). It was not triggered in X001.
- **Unchanged:** no ADO write, no retry, no amendment, no cleanup.

## E1. Exact approved execution identity

| Item | Value |
|---|---|
| Story / run | 203219 / `20261209T111111Z-d7d30f` |
| Execution plan | `E20261209T124915Z-2bc241`, revision **3**, canonical digest `3f188662e7df793e2d37c99280a410008cdb4b737a53cede386b8dbf23f6c686` |
| Entry | TC-001, revision 3, hash `83a981fc…` |
| Case | test case revision 1, content `e6b8227a…`; ADO 203326 revision 2; point 737641; suite 203116; configuration 12 |
| Publication | `P20261209T115408Z-e35c23` |
| Target | designated synthetic QA chart `3095351-e1119qa2` (copy of visit 3095351); expected date of service 7/7/2025 |
| Environment | devtest (live-validated), Microsoft Edge 158.0.4370.61, `@playwright/mcp` 0.0.86, data policy 2 |
| Approvals | `XA-0001` (action A04, StateChange, reviewer-assignment side effect), `XA-0002` (case) |
| Attempt | **`X001`**, `retryOf` null, Playwright run `20261209T131857Z-1541fa` |

## E2. Preflight and approval verification

Run immediately before the attempt (read-only):
- **Doctor:** 0 errors, 0 warnings.
  - project `sm1`, trusted policy v1, data policy 2;
  - Devtest URLs match the approved hosts; Edge 158.0.4370.61; MCP 0.0.86;
  - Claude CLI signed in; knowledge `playwright.md` `a8955ea899ad`;
  - **Writes: disabled**; Devtest profile lock: **not locked**.
- **Snapshot:** 403 entries, aggregate `29d2db65…85ca6`, identical to the end of the planning checkpoint. No intervening changes.
- **Readiness** (`execute 203219 --list`): plan `2bc241` r3 ready 1, not ready 0, attempts 0. The three historical plans show 0 ready.
- **Plan:** `hashOf` = `3f188662…` (approved digest); entry 3, case revision 1 `e6b8227a`, resource context `250b2996`, run snapshot `b3219aac`, data policy 2, ADO [203326] / [737641].
- **Approvals:** `XA-0001` (action A04) and `XA-0002` (case) are both `active`. Both bind entry revision 3 `83a981fc`, plan revision 3, case revision 1 `e6b8227a`, devtest/msedge, data policy 2 and resource context `250b2996`.

## E3. Execution invocation

- **Command:**
  ```text
  npm run --silent gatekeeper -- execute 203219 --run 20261209T111111Z-d7d30f --execution E20261209T124915Z-2bc241 --cases TC-001
  ```
  This is the same handler as `.\gatekeeper.cmd execute …`. The npm form was used because the agent's Bash tool must not call `.cmd` files.
- **Timing:** started 13:18:56Z (command), and the attempt ran from 13:18:57.404Z to 13:20:03.010Z.
- **Monitoring:** the console output was followed live, with e-mail addresses masked in the monitor.
- **Exit code 3:** "incomplete", which is correct for a Blocked case.
- **No intervention:** the agent did not touch the browser, the gateway, the plan, the guard or the policy during the run.

## E4. Actual browser authentication

The pre-check before the first case reported Orion **`authenticated`**:
- signInRequired false, manualStep false, ssoEmailEntered false;
- 2,548 ms.

The stored Devtest profile session was valid. No SSO checkpoint was shown, nothing was typed into an identity provider, and there was no interruption during the case (authInterruptions 0). Compass was not used.

## E5. Runtime and gateway operation

- **Session:** one Claude session, `claude-sonnet-5-5`, tool profile `browser`, strict MCP config with only the gateway.
  - 19 turns and 17 tool calls (15 through the gateway, plus ToolSearch and StructuredOutput);
  - report valid.
- **Bounds:**
  - case: $1.50, 600 s, 40 tool calls;
  - run: $5, 900 s.

  None was approached.
- **Usage:** the CLI estimates $0.3806; this is not a subscription charge. Elapsed 65.6 s, of which sign-in waits were 2.55 s and the case 54.5 s.
- **Gateway events:** 15, all `allow`. By effect classification:
  - 1 `transient` (A02, typing);
  - 1 `persistent` (A04, the approved StateChange);
  - 2 `navigational` (A06, A07).

  The other 11 were tabs, snapshot and wait calls. Event seq 13 (A08 snapshot) was "forwarded (tool error)" (see E12).

## E6. Action-by-action outcomes

| Action | Kind | Status | Write | Gateway | Evidence | Observation (sanitized) |
|---|---|---|---|---|---|---|
| A01 | Navigation | done | none | tabs, snapshot | EV-001-0001 | landing `/orion/queue` confirmed |
| A02 | TransientInput | done | none | snapshot, type (transient) | EV-001-0002, 0003 | typed the full designated ID into the work queue search and submitted |
| A03 | Read | done | none | snapshot | EV-001-0003 | exactly one row matched, carrying run label `run-e1119qa2-3095351` |
| **A04** | **StateChange** | done | **performed** | click (persistent, approved) | EV-001-0004 | clicked the row-scoped **"Start Review"** control; the chart opened; reviewer assignment not observed |
| A05 | Read | done | none | snapshot, wait, snapshot | EV-001-0004, 0005 | chart at `/orion/evidence-engine?reviewId=…`; header shows patient name, MRN and a visit date, **not** visit ID 3095351 |
| A06 | Navigation | done | none | click (navigational) | EV-001-0006 | "Research" link to `/orion/research-mode-v2` |
| A07 | Navigation | done | none | snapshot, click (navigational) | EV-001-0006, 0007 | Documents is a **collapsible section**, not a tab; expanded with "Expand Documents" |
| A08 | Read | done | none | 3 snapshots (1 tool error) | EV-001-0007, 0008 | Documents section shows a count of 23 and lists the entries |
| A09 | Read | done | none | — | EV-001-0008 | exactly one Progress Notes entry dated 7/7/2025; no provider comparison (oracle unavailable) |
| A10 | Read | done | none | — | EV-001-0008 | entry title read; provider could not be compared with an independent value |

A09 and A10 made no gateway calls of their own. They read the A08 snapshot (EV-001-0008), which the plan's read actions allow.

## E7. Chart identity verification

- **Before opening:**
  - The exact designated ID returned one row, with run label `run-e1119qa2-3095351` and the state text "ready for review" / "Review Created".
  - The fallback to the bare visit ID was not needed.
  - Uniqueness was established, so A03's stop condition was met.
- **After opening:** the chart header does not display the visit ID or the copy suffix. The session could not independently confirm the opened chart's identity in the chart view. It reported V01 as not verified rather than inferring identity, which is correct.
- **Post-hoc corroboration** (agent, read-only, not available to the session): the `reviewId` in the opened URL equals the `reviewId` in SR-0002's link for QA tester 2's chart `3095351-e1119qa2`. This strongly indicates that the correct chart copy was opened. The planner had deliberately ignored SR-0002's URL (Part 1, section 7), so the session never had this identifier. This corroboration does not change the recorded outcome.
- **Equivalence:** the chart contains a Progress Notes entry dated 7/7/2025, which is consistent with SR-0002 ("Use the 7/7/2025 notes"). The visit ID itself was not displayed.

## E8. Reviewer-assignment observations

- **Control:** A04's control was labelled **"Start Review"**. The plan had anticipated this ("possibly 'Start Review'"). The gateway inspected the real element, classified it `persistent`, and allowed it only because A04 is an explicitly approved StateChange (`XA-0001`). The write is recorded as `performed`.
- **Not observed:** the session reported "A reviewer assignment may have occurred but was not observed". The evidence does not show who the reviewer is after opening. **Reviewer assignment: unknown.**
- **Open question for the owner:** whether "Start Review" changes the review's state beyond the owner-confirmed reviewer assignment (for example, a status change from "Review Created") is **not known**. The evidence does not establish it, and the agent did not look further, because opening the chart again or inspecting other charts is not authorized.
- **Left as is:** no unassignment, release or cleanup was attempted, as instructed. The assignment, if any, remains on the designated QA chart only.

## E9. Assertion-by-assertion outcomes

| Assertion | Method | Derived status | Evidence | Actual (sanitized) | Reason |
|---|---|---|---|---|---|
| V01 | accessible-text | **not-verified** | EV-001-0003, 0005, 0006 | a chart view loaded for the single search result, not an identity-provider or unauthorized page | the chart view does not show the visit ID, so the designated copy's identity is only partly confirmed |
| V02 | accessible-text | **verified** | EV-001-0007, 0008 | Documents listed 23 entries (Progress Notes, Consults, Patient Instructions, Telephone Encounter …) | met; the UI uses a collapsible section, not a tab |
| V03 | accessible-text | **not-verified** | EV-001-0008 | exactly one Progress Notes entry dated 7/7/2025 | the count is consistent with the expectation, but the expected provider was not supplied independently, and the plan forbids inferring it |
| V04 | manual-observation | **not-verified** | EV-001-0008 | the entry shows a provider and 7/7/2025 | the plan requires human confirmation of the provider |

`reportedStatus` is null for all four, so the session's reported statuses equal the derived statuses. The engine did not need to downgrade any claim.

## E10. Functional case outcome

**TC-001: Blocked.** The derived reasons (`deriveOutcome`):
1. "Not verified: TC-001-V01, TC-001-V03, TC-001-V04."
2. "No suitable test data found for: repro-note-provider."

**Interpretation, limited to the evidence:**
- **Not Failed:** no assertion was contradicted. In particular, no duplicate 7/7/2025 Progress Notes entry was observed.
- **Not Passed:** the observation of exactly one entry is *consistent* with the fix, but it does not prove the fix. Without the provider oracle, the entry cannot be tied to the repro note.
- **Cause of the block:** a missing oracle and an identity limitation, not an application failure.
- **Fix deployment:** cannot be verified in the browser (a session limitation, as recorded in Part 1, section 16).

## E11. Evidence and result integrity

- **Evidence:** 8 sanitized text snapshots (`EV-001-0001`–`0008`, 19,584 bytes), each bound to X001, TC-001 and an action. No screenshots.
  - Redaction markers are present.
  - A scan for credential, token and e-mail patterns found none.
  - `evidence-index.json` was written before the results cite it.
- **Results:** `execution-results.json` holds 1 attempt, bound to plan revision 3 and `planSha256` `3f188662…`. Its relationships name story 203219, run `d7d30f`, execution `2bc241`, TC-001, ADO 203326 and point 737641.
- **Audit chain:** 7 entries and intact. The run added two:
  - seq 6: `execution-started` (X001, TC-001, devtest, `retryOf` null, plan digest `3f188662…`);
  - seq 7: `execution-finished` (completed, Blocked 1, cost recorded, error null).
- **Manifest:** updated with the new result, evidence, events, summary and audit hashes, and with the X001 attempt entry.
- **Inspector:** "results integrity", "manifest integrity" and "hash chain intact" all PASS.
- **Results tab read path:** verified read-only by calling the same service functions the route `GET /stories/:storyId/runs/:runId/executions/:executionId/results` uses (`ExecutionEngine.results`, `evidenceIndex`, `readiness`, and `ExecutionPlanService.amendments`).
  - They parse X001 without error: 1 attempt, 10 steps, 4 assertions, 8 evidence items, 0 amendments.
  - The Workspace UI itself was not driven, because agents do not drive it.
- **Summary file:** `execution-summary.md` matches the record and states that no ADO run, result, outcome or defect was created.

## E12. Runtime and guard observations

- **Guard log:** 18 entries, 17 `allow` and 1 **`deny`**.
  - The deny was a whole-page `browser_snapshot` above the execution depth limit: "a whole-page snapshot needs depth <= 6; use a target …".
  - The session did not retry it unchanged; it took targeted snapshots.
  - This exercised the guard's deny path naturally. No unauthorized operation was attempted deliberately.
- **Guard policy:** mode `execution`, maxCalls 40, snapshotMaxDepth 6, only the Devtest application host, and 10 action IDs, of which A02 and A04 are input actions.
- **Tools used:** ToolSearch, `browser_tabs`, `browser_snapshot`, `browser_type`, `browser_click`, `browser_wait_for`, StructuredOutput.
- **Tool error:** gateway seq 13 (A08 snapshot) was "forwarded (tool error)". The session reported "A stale ref error also occurred and I took a fresh snapshot". The raw MCP error text is not retained (the temporary folder was deleted by design).
- **Counters:** the session record shows `staleReferences: 0` and `denials: []`. Both counters cover the gateway only (see E18, observations O1 and O2).
- **Console errors:** the session noted "The page showed 2 console errors. I did not inspect them." Their content is unknown. `browser_console_messages` was available but not used, and no conclusion is drawn.

## E13. Amendments or blocked actions

- **Amendments:** none proposed, none needed (`amendments.json` absent; Results path shows 0).
- **Gateway denials:** none.
- **Guard denial:** one, a snapshot depth refusal, not an action.
- **Actions:** no action was blocked or skipped; all ten are `done`.
- **Writes:** no write beyond A04. No uncertain write.

## E14. Infrastructure qualification assessment

**Exercised live and behaving as designed** (one attempt, one case):
- **Engine and readiness:** attempt creation, bindings to the plan revision and digest, the per-case session, outcome derivation and exit code 3.
- **Profile and MCP:** profile lock acquired and released; the Playwright MCP 0.0.86 server on 127.0.0.1 started and stopped; the raw-output temporary folder deleted.
- **Authentication:** the trusted sign-in pre-check, in the "already signed in" path.
- **Gateway:**
  - real-element inspection and effect classification (transient, persistent, navigational);
  - enforcement that a persistent control needs an approved write action;
  - write recording (`performed`);
  - page location checks;
  - evidence storage and scrubbing.
- **PreToolUse guard:** the allow paths for seven tools, and one natural deny path (snapshot depth).
- **Persistence:** results, evidence index, events, summary, manifest and audit chain, plus the Playwright run manifest; the Results read path.
- **Data policy 2:** synthetic application data was read under the policy; nothing was exposed outside it.

**Not exercised in this attempt:**
- the manual SSO checkpoint and authentication interruption during a case;
- gateway denials, boundary handling (a non-application location), amendments, uncertain writes, cancellation and retry;
- the Passed, Failed and NotAutomatable outcomes;
- screenshots, Compass and QAstage.

**Assessment:** the execution infrastructure is **partially qualified live**, on the single-case path that ends in Blocked. It is not fully qualified.

## E15. Browser shutdown and profile lock status

After the attempt:
- **Lock and MCP:** doctor reports the Devtest profile lock **not locked**; the attempt's MCP temporary folder is removed; no Playwright MCP process remains.
- **Edge:** no Edge process uses the Devtest profile.
- **Port 5174:** a Gatekeeper node process is listening there, most likely the Workspace the owner started. It was left alone, and no unrelated Edge or MCP process was terminated.
- **Writes:** still disabled.

## E16. Artifact comparison

**Snapshot:** 403 → **422** entries, aggregate `29d2db65…85ca6` → `e3de9d6d7b023370a9b594b66aaaf1293094e6881e24a35d16712b3c0ecb4149`.

**Counts:**
- attempts 0 → 1;
- evidence 0 → 8;
- records 366 → 370.

All other counts are unchanged: 3 stories, 19 runs, 9 workspaces, 87 cases, 50 case approvals, 18 publications, 2 registries, 4 execution plans, 14 audit chains.

**New entries (19), all under `E20261209T124915Z-2bc241/`:**
- `evidence/`, `evidence/X001/` and `EV-001-0001`–`0008.txt`;
- `evidence-index.json`, `execution-events.jsonl`, `execution-results.json`, `execution-summary.md`;
- `logs/`, `logs/X001/`, `logs/X001/TC-001/`, `guard-log.jsonl`, `guard-policy.json`.

**Changed entries (3):** the execution folder (modification time), `audit.jsonl` (2 entries appended) and `manifest.json` (attempt and file hashes). These are the engine's documented lifecycle writes.

**Removed:** none.

**Unchanged:**
- `execution-plan.json` and `execution-approvals.json`: byte-identical; last written at the case approval, 13:08Z, before the run;
- the plan revisions and the planner session;
- every other story, run, workspace, publication (including `e35c23`, `4c4fbd` and `a7655c`), the registry, the resource records and the three historical execution plans.

**Browser artifacts:** the 33 historical browser files are byte-identical (SHA-256 verified). There is one new file, `artifacts/playwright/devtest/20261209T131857Z-1541fa/manifest.json`, the sanitized run record (screenshots none).

**Inspection:** PASS, 2,116 checks (PASS 138, INFO 40, 0 WARNING, 0 FAIL), 0 external operations, 0 local writes. Against Part 1, "no results" INFO is replaced by "results integrity" PASS; no other finding was added or removed.

**ADO (read-only, after the run):**
- case 203326: revision 2 (unchanged);
- story 203219: revision 5 (unchanged);
- point 737641: configuration 12, outcome `unspecified`, state `ready`, no last result, last updated 2026-12-04.

No ADO test run, result, outcome or defect exists from this attempt. Doctor reports writes disabled, and the session had no ADO tools.

## E17. Regression results

| Suite | Result |
|---|---|
| typecheck | pass |
| UI build | pass |
| gatekeeper:test | 251/251 |
| gatekeeper:core:test | 334/334 |
| ado:test | 35/35 |
| gatekeeper:ui:test | 22/22 |
| **Total** | **642/642** |

No code, knowledge, test or configuration file changed in this phase.

## E18. Confirmed defects

**Application defects:** none. No contradiction was observed.

**D1 (engine, assertion evaluation): `manual-observation` assertions are not enforced.** Confirmed by code inspection; *not triggered* in X001.
- **Observed:** `deriveOutcome` (`src/gatekeeper/core/execution/results.ts`, lines 236–295) treats a `manual-observation` assertion like any browser assertion. A session report of `verified` with gateway-stored evidence is accepted. `needsBackend` (lines 213–215) downgrades only backend-type assertions. The execution skill (`.claude/skills/gatekeeper-execute/SKILL.md`, step 4) does not mention the method, and no test covers it.
- **Expected:** an assertion whose method is `manual-observation`, such as V04 ("Human confirmation is required; no unconditional PASS without that check"), should never be verified by the session alone. The 4B.2 rule that outcomes are derived in TypeScript and not taken from the model implies this.
- **Evidence:** the code paths above. In X001 the session reported V04 `not-verified` on its own, so the derived outcome was right.
- **Root cause:** the 4B.2 outcome rules guard backend assertions and evidence-less claims, but not human-only verification methods.
- **Impact:** a future session could mark a human-only assertion verified, and a case could then pass without human confirmation. With the oracle supplied, TC-001 could reach Passed this way.
- **Minimum correction** (owner decision; permitted under the freeze as a confirmed-defect correction): in `deriveOutcome`, map a `manual-observation` assertion reported `verified` to `not-observable` (NotAutomatable at best) or to `not-verified`. Add a unit test for it. A human confirmation workflow would be a new feature, and is not proposed.
- **New live attempt needed:** no. A unit test demonstrates the fix.

**Observations: limitations and possible defects not confirmed** (no change was made):

| # | Class | Observed | Expected or impact | Source | Minimum correction | New attempt? |
|---|---|---|---|---|---|---|
| O1 | engine/guard observability | `session.denials` is `[]` while the guard denied one call | the session record counts only gateway denials (`engine.ts` 480–481 uses `gateway.state.denials`); guard denials appear only in `guard-log.jsonl` and the session's own error note | `ExecutionEngine.run` | record the guard deny count in the session record (owner decision) | no |
| O2 | gateway observability (possible defect, **not confirmed**) | `staleReferences: 0` although the session reported a stale-reference error, and seq 13 was a tool error | `ExecutionGateway.forward` (`gateway.ts` 413) counts a stale reference only when `!r.isError`, so an error response with stale text is not counted. Not confirmed, because the raw error text was not retained | `gateway.ts` `forward` | count stale text on error responses too, after a test reproduces it | no |
| O3 | engine relationships | `configurationIds: []` in the results and Playwright manifest, although point 737641 is on configuration 12 | the engine takes configurations only from the dossier's existing coverage (`engine.ts` 183), and discovery records suites without configuration IDs. No effect now; relevant to any future result publication (not implemented) | `ExecutionEngine.run` | none now; reconsider with result publication | no |
| O4 | knowledge / case text | Documents is a collapsible section in Research, not a tab | the case, the plan and the knowledge say "Documents tab"; V02 was still verified | `projects/sm1/knowledge/playwright.md`, case text | record the observation in the knowledge (this changes its hash and pins; owner approval needed) | no |
| O5 | test data / test design | the chart view does not show the visit ID, so V01 cannot be met there | identity rests on the unique search row; the `reviewId` from SR-0002 would bind it, but the planner ignored the URL | plan entry (V01, A05) | owner defines an acceptable identity criterion (for example the unique exact-ID row and run label) in the entry; this means an entry edit and re-approval | yes, to verify |
| O6 | test data (known, owner-accepted) | no independent expected provider | V03 and V04 cannot be verified | plan `requiredData` (`repro-note-provider`) | owner supplies the oracle through an entry edit and re-approval | yes, to verify |
| O7 | expected safety restriction / open question | "Start Review" was used; reviewer assignment not observed | whether review state changed beyond the assignment is unknown | A04 | owner checks the chart's review state manually, if wanted | no |
| O8 | application (unknown) | 2 console errors, not inspected | unknown; no conclusion | — | inspect `browser_console_messages` in a future authorized attempt, if relevant | optional |

**Defect classes with nothing found:** engine (apart from D1), gateway or guard enforcement, classification, locators, authentication, Claude reasoning (the session followed its stop rules and did not infer the oracle) and MCP infrastructure.

## E19. Decisions and deviations

- **Invocation:** the npm form of the CLI (E3), with the same handler and exit codes.
- **Results read path:** verified by calling the route's service functions read-only from a scratch script, not over HTTP, because agents do not drive the Workspace.
- **ADO reads:** two read-only REST reads after the run, through the existing `AdoClient`: a work item batch (203326 and 203219: revision and changed date) and the test points of 203116 for case 203326. There was no write, and the PAT was handled only inside the client.
- **No retry:** readiness still reports TC-001 as runnable (both approvals active, A04 write `performed`, not `uncertain`). No retry or second attempt was made.
- **Post-hoc identity check:** the `reviewId` comparison with SR-0002 (E7) is the agent's corroboration from existing local records. It does not change the derived outcome.
- **No changes:** no code, knowledge, plan, approval, case, publication or configuration was changed. D1 is documented, not fixed (no speculative fixes; the feature freeze is active).

## E20. Remaining limitations

- Only one case, one attempt and one outcome path (Blocked) are live-exercised. Passed, Failed and NotAutomatable, amendments, uncertain writes, the auth checkpoint during a case, cancellation, retry, screenshots, Compass and QAstage have not been.
- TC-001 cannot pass as planned until O5 and O6 are resolved, and D1 should be corrected before any case relies on a `manual-observation` assertion.
- The reviewer-assignment state after "Start Review" is unknown (O7).
- Fix deployment is not browser-verifiable.
- Content detection in evidence scrubbing is pattern-based and does not guarantee that all sensitive text is removed. The dashed-UUID `reviewId` is not scrubbed; it is a synthetic review identifier.
- Not implemented and not authorized: ADO result publication, defect creation and PDF reporting.

## E21. Capability status changes

- **Browser execution and result capture:** now **partially live-exercised** in 4B.2.1C-E: one attempt, one case, outcome Blocked. The gateway, guard, engine and local result persistence worked on that path. It is **not fully qualified**.
- **Unchanged:**
  - execution planning (live-verified for planning and approval in Part 1);
  - publication (4B.2.1B-P);
  - no ADO result publication capability exists.

**Recommended next milestone** (not started; needs owner authorization):
1. Correct D1 within the existing design, with a unit test.
2. The owner resolves O5 (identity criterion) and O6 (provider oracle) by editing the TC-001 entry and re-approving it. Then authorize one new attempt (X002) of the same plan.
3. Optionally the owner checks the QA chart's review state (O7), and decides on O1–O4.

4B.3 has not been started.

## E22. Addendum: owner-requested second attempt `X002`

**Owner action before the attempt** (Workspace, not the agent):
- The owner edited the TC-001 entry to revision 5 (plan revision 5, digest `a9a4c62838ffb1438948a768ab0d38bf5c445708a160b05d5f9025c0847d396d`), with an intermediate revision 4.
- The edit supplied the expected provider in a new precondition and in A09, V03 and V04, and changed V04's method from `manual-observation` to `accessible-text`. The earlier approvals XA-0001 to XA-0004 were invalidated.
- The owner approved A04 again (`XA-0005`) and the case (`XA-0006`), both bound to revision 5.
- The owner then instructed the agent to run the execution again.

**Preflight:**
- doctor 0 errors; writes disabled; profile not locked;
- readiness: revision 5, 1 ready.

**Invocation:**
```text
npm run --silent gatekeeper -- execute 203219 --run 20261209T111111Z-d7d30f --execution E20261209T124915Z-2bc241 --cases TC-001 --retry X001
```

**Result:**
- **`X002`**, `retryOf` X001, completed, **exit 0**; 13:55:48Z to 13:56:58Z (70 s, sign-in waits 2.5 s).
- Stored-session sign-in, no SSO step.
- 1 session (`claude-sonnet-5-5`, 19 turns, 16 gateway calls, CLI estimate $0.37).
- **TC-001 Passed:** "All 4 mandatory assertions verified with stored evidence."

**Actions and assertions:**
- 10/10 actions done; the A04 "Start Review" click was classified persistent and allowed under `XA-0005`, recorded `performed`.
- 10 sanitized evidence snapshots (19,962 bytes).
- 0 gateway denials; guard 18 allow, 0 deny.
- One tool error (a snapshot target matched no element), which the session retried with an element reference.
- **V01 verified:** the work-queue row showed "Visit ID: 3095351-e1119qa2", and the chart was opened from that unique row.
- **V02 verified:** 23 documents were listed.
- **V03 verified:** exactly one "Progress Notes … 7/7/2025" entry for the supplied provider.
- **V04 verified:** the heading shows the supplied provider and 7/7/2025.

**Qualifications of the Passed result:**
- **V01** rests on the same kind of basis that X001 rated not verified: the chart view still does not show the visit ID, and identity follows from the unique, exact-ID row. The `reviewId` opened in X002 is identical to X001's, and to the one in SR-0002's link for `3095351-e1119qa2`. The V01 text was not changed. The two sessions judged the same identity limitation differently, which is a Claude reasoning variance between attempts.
- **The provider oracle** is the value in the plan, which the owner states was supplied independently. Its text matches the entry observed in X001. The session noted that it could not check the independence itself.
- **V03 and V04** checked list headings only, not the document content.
- **Fix deployment** is not browser-verifiable.
- **D1** was not triggered: V04 no longer uses `manual-observation`.
- **A10's description** still contains the literal placeholder "PROVIDER_NAME". The session used the provider given in the precondition and the assertions.
- **Row status:** "In progress" and "Review Created" both appear in the row snapshots of both attempts, so no review-state change can be attributed to "Start Review" from this evidence (O7 remains open).

**Integrity:**
- **Snapshot:** 424 → 439 entries. 15 new (X002 evidence and logs); 9 changed (the execution folder, `evidence/`, `logs/`, `audit.jsonl`, `evidence-index.json`, `execution-events.jsonl`, `execution-results.json`, `execution-summary.md`, `manifest.json`); 0 removed. The plan and approvals are unchanged by the run. The counts went from 1 attempt and 8 evidence items to 2 attempts and 18 evidence items.
- **Inspection:** PASS, 2,182 checks (0 WARNING, 0 FAIL).
- **ADO, read-only after the run:** case 203326 r2, story r5, point 737641 outcome `unspecified`, no last result. No ADO run, result, outcome or defect was created.
- **Shutdown:** lock released; no Edge on the Devtest profile; no Playwright MCP process; temporary folder removed.

**Capability effect:**
- Functional execution now has one live Passed attempt and one live Blocked attempt, for one case. It is still **not fully qualified**: Failed, NotAutomatable, amendments, uncertain writes, the SSO checkpoint, cancellation, Compass and QAstage are not live-exercised.
- ADO result publication is not implemented. Point 737641 was not updated.
