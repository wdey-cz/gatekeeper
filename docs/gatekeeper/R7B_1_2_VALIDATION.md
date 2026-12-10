# R.7B.1 and R.7B.2 Validation: Live Runtime, ADO Connectivity and Requirement Analysis

**Product:** Gatekeeper v0.1.0 Engineering Preview
**Milestone:** R.7B.1 (live runtime and read-only ADO connectivity) and R.7B.2 (requirement analysis)
**Date:** 2026-12-09
**Result:** **Passed.** All eleven completion criteria in section 21 of the brief were met. There is one open discrepancy in historical link state (section 21 below). It does not affect this milestone's criteria, but it must be resolved before R.7B.3 relies on the story's links.

Status vocabulary:
- **Implemented:** the code exists.
- **Mock-tested:** covered by synthetic tests.
- **Locally verified:** a local command or suite passed.
- **Historically live-verified:** live before R.1–R.6.
- **Newly live-verified:** live in this milestone, after productization.
- **Unverified:** not yet established.

## 1. Validation scope

The owner authorized the following:
- local Claude runtime diagnostics;
- read-only Azure DevOps MCP operations;
- requirement discovery and analysis for story 203219;
- bounded retrieval of related items and existing test cases;
- one fresh local analysis run.

Nothing else was performed:
- no ADO write, story change, comment, link, suite or test case;
- no generation, browser discovery, application browser or execution;
- no defect or result publication;
- no Git operation, backup, or `.env` / `.env_old` access.

Exactly **one** live analysis invocation was made, with no retry. The development assistant did not retrieve the story through its own ADO tools. It did not run any Claude reasoning session outside Gatekeeper, and it did not edit any model output.

**Deviation from the R.7B plan.** `R7B_VALIDATION_PLAN.md` (entry gate 6) suggests a separate validation artifact root. The brief for this milestone expects the new run in the existing SM1 artifact tree and defines the snapshot comparison accordingly (brief section 7), so the run was written to `artifacts/sm1/203219/`.

## 2. Target story and project

- **Project:** `sm1` (SM1; applications Orion and Compass), the registry default and the only real project.
- **Story:** 203219, the owner-designated validation story. 189489 was not used.
- **Live identity:** User Story, product Orion, state New, revision 5.

## 3. Preflight results (locally verified)

| Check | Result |
|---|---|
| Repository root / launcher | `C:\VS Code code\playwright-test-automation`, `gatekeeper.cmd` present |
| `--version`, `--help`, `project list` | exit 0; Gatekeeper 0.1.0; project `sm1 (default)` |
| `doctor` | exit 0; **0 errors, 0 warnings**, 1 not checked (ADO connectivity, by design) |
| Claude CLI | 2.1.335, resolved from PATH; authentication "signed in" (account not shown) |
| ADO configuration | complete; PAT configured (value not shown); writes **disabled** |
| Effective limits (all defaults) | model `opus`, timeout 900 000 ms, budget $5, MCP output 100 000 tokens, depth 2, 100 items, 30 search candidates, 10 comment items, 2 suites, 50 cases |
| `doctor --artifacts` | PASS; 1,655 checks; PASS 100 / INFO 31 / WARNING 0 / FAIL 0; 0 external operations; 0 local writes |
| `doctor --artifacts --snapshot --json` | format 1; 317 entries (83 dirs / 234 files); digest `2388a44d…7c78`, identical to R.7A |
| Local suites (pre-run) | typecheck pass; gatekeeper 246/246; core 219/219; ado 35/35; UI 13/13; **513** |

Doctor output proves only that the CLI is present and signed in. Remaining usage and connector availability were established by the live run (section 5), not by doctor.

**Story 203219 history, from local records only.** These records are not proof of the live ADO state.
- 6 runs: analyze `20261203T210548Z-9903b2` and `20261204T110423Z-57d23a`; generate `20261203T202858Z-adb9de`, `20261203T210852Z-f6627a`, `20261204T051016Z-b5c8f3` and `20261204T110821Z-a538a1`. All are untagged historical SM1 records.
- 4 review workspaces (35 cases, 24 case approvals).
- 13 publications: 8 plan-only previews, 4 applied and complete, and 4c4fbd, which is approved and unapplied.
- 2 execution plans. Both need data-policy reassessment, and neither was reassessed.
- 1 registry, with 15 entries (8 created, 7 reused) and SHA-256 `30c909610a85…`.

## 4. Actual command executed

```powershell
.\gatekeeper.cmd analyze 203219 --project sm1
```

It ran from the repository root and used the canonical dispatcher, in this order:
1. `src/gatekeeper/cli.ts`;
2. `handlers.sm1(['analyze', …])`, which calls `core/cli.ts runGatekeeperCli`;
3. `core/analyze.ts analyzeStory`, which runs one `runClaude` session.

The session used:
- the skill `.claude/skills/gatekeeper-analyze/SKILL.md`, with a `PROJECT_CONTEXT` block for SM1;
- tool profile `ado-read`;
- the session descriptor `{ stage: RequirementAnalysis, storyId 203219, runId, toolProfile ado-read }`.

## 5. Actual Claude runtime behaviour (newly live-verified)

- **Session start:** the authenticated CLI 2.1.335 started a headless session under the R.3 restricted environment. That environment is the `ado-read` allowlist: base OS, profile, temp, locale, Claude-config and proxy variables, plus `MCP_CONNECTION_NONBLOCKING` and `MAX_MCP_OUTPUT_TOKENS`. It contains no `ADO_*`, `SM1_*`, `GATEKEEPER_*`, `SSO_*` or guard variable.
- **Model:** `claude-opus-5-5`.
- **Permissions:** permission mode `dontAsk`, 0 permission denials.
- **Exposed tools:** exactly `StructuredOutput`, `ToolSearch`, `wit_work_item`, `search_workitem` and `testplan`. **No write tool was exposed** (`writeToolsExposed: []`), and `adoWrites.attempted: 0`.
- **Output:** the structured output was delivered through `StructuredOutput` and passed runtime schema validation.
- **Exit:** CLI exit 0, no timeout, `failure: null`.

## 6. ADO MCP connectivity (newly live-verified)

- **Connector:** `claude.ai Azure DevOps Standard` reported `connected`. Ten other claude.ai connectors loaded with status `needs-auth`, and none of their tools were exposed.
- **Calls:** 9 ADO tool calls, all successful and none spilled:
  - `get` of the root with `expand: All`;
  - `list_comments`;
  - `list_plans`;
  - `list_suites` (once, for the configured plan only);
  - 2 × `list_cases`;
  - 1 × `search_workitem` (top 30);
  - 2 × `get_batch` of the case fields.
- **Plan:** the configured plan was found, and both its ID and exact name matched `ADO_PLAN_ID` / `ADO_PLAN_NAME`. No other plan was used.
- **Missing capability:** none observed.

## 7. Actual retrieved requirement hierarchy

- **Root 203219.** Fully retrieved, with 0 comments (`System.CommentCount` 0) and 0 attachments. It returned **no relations**, so it has no parent feature or epic, no direct links and no depth-2 items. The deterministic harvester agrees: 0 edges and 0 omitted IDs.
- **Existing coverage.** The candidate static suite `Orion > Progress Notes` (high confidence) holds 10 cases: 203326–203332 and 203382, which are Gatekeeper-published cases for this story, and 203120 and 203132, which are unrelated placeholders. The parent `Orion` suite (medium confidence) holds no cases. All 10 have steps retrieved.
- **Wider search.** 6 candidates, all of them already-known suite cases.

## 8. Analysis quality assessment

The source used for this review is the retrieved description and AC in `discovery.json`.

**Accurate and grounded:**
- Story identity, product and revision are correct.
- All 4 AC scenarios are reproduced verbatim and in order, matching the deterministic extraction.
- 8 requirements are classified appropriately:
  - REQ-001 to REQ-006 and REQ-008 are explicit, each with root description or AC sources;
  - REQ-007 (do not merge distinct notes) is correctly marked **derived** with scope **unclear**.
- Confirmed and inferred information is kept distinct. There are 2 labelled assumptions and 5 unknowns:
  - the FHIR cause;
  - retroactive reprocessing;
  - a second example visit;
  - the unretrieved screenshot;
  - the missing functional area.
- One genuine ambiguity was found and flagged as a conflict: reproduction step 6 ("observe each full note") versus the Actual Outcome (the content is split between the entries).
- Existing coverage was judged from the case steps, not the titles. The placeholders were identified as unrelated.
- The missing story-to-case links were reported rather than guessed.
- No invented requirement or business rule was found.

**Minor quality notes** (preserved, not edited):
- REQ-007 also cites the steps of existing case 203332 as a source. An existing test case is coverage evidence, not a requirement source. The primary citation, the root Expected Outcome, is sound.
- REQ-008 ("correct the cause") is mapped to SCN-04, but SCN-04 only requires documenting the cause.
- "Access to Epic" is listed as explicitly out of scope. The source says that engineering cannot access Epic, which is a constraint rather than a scope statement.

**Data handling.** The AC quotes a concrete visit ID, which the agent copied verbatim as the skill requires. The agent noted that test design must follow `SM1_ALLOW_TICKET_VALUES`.

**Verdict:** the runtime integration succeeded and the analysis is good. It still needs human clarification on the conflict and the unknowns before test design.

## 9. New run ID and artifact paths

| Item | Value |
|---|---|
| Story / run | 203219 / `20261209T014804Z-e519f7` |
| Directory | `artifacts/sm1/203219/20261209T014804Z-e519f7/` |
| Manifest | `…/manifest.json` (`gatekeeperProject: sm1`, `stage: analyze`, `status: complete`) |
| Analysis | `…/analysis.json` (SHA-256 `e4c2a106…`), `…/analysis.md` (`65bf2204…`) |
| Requirement sources | `…/discovery.json` (`b38dee57…`): items, edges, tool-call summaries, completeness |
| Session metadata | `manifest.json` → `runtime` (CLI version, model, tools, MCP status, duration, turns, cost estimate, tool-call names, failure) |

## 10. Session count

There was **1** Claude reasoning session. Doctor additionally ran 3 non-reasoning CLI probes (`--version`, `auth status --help` and `auth status --json`) in the `diagnostics` environment.

## 11. Tool-call count

There were 11 tool calls: 9 ADO calls, 1 `ToolSearch` and 1 `StructuredOutput`. The session ran 12 turns.

## 12. Duration

The session took 90,385 ms. The whole command took about 91 s (2026-12-09 01:48:04Z to 01:49:34Z).

## 13. Token usage

**Not available.** The current manifest does not record token counts, and no figure is inferred here.

## 14. Estimated cost

The CLI reported an estimate of **$1.08**, against the $5 cap. This is the model-price estimate reported by the Claude CLI, **not** a subscription charge. How it maps to the owner's plan usage is unverified.

## 15. Exit code

**0** (Result: COMPLETE). stderr was empty.

## 16. Artifact schema and manifest validation (locally verified)

- Required files are present: `discovery.json`, `analysis.json`, `analysis.md` and `manifest.json`.
- Schema validation: 0 errors and 0 warnings. The `valid: true` result was checked against the dossier references.
- Manifest hashes and byte counts match the snapshot hashes.
- Run identity, project identity, the source revision map (11 items) and completeness (all six flags true) are correct.
- Logs and artifacts are sanitized. A scan for credential, authorization, cookie and token patterns found 0 matches, and no e-mail addresses appeared.
- The Workspace hash check reports no tampered files.

## 17. Workspace visibility (locally verified through the backend API)

No Workspace was running, so a temporary instance was started on 127.0.0.1:5174 using `gatekeeper workspace` and stopped afterwards. It made no other changes to the port or the configuration.

**Read-only checks** (authenticated through the one-time console link):
- **Access control:** a request without the cookie returned 401.
- **Project metadata:** `sm1` / `SM1`.
- **Stories:** 189489, 203219 and 203334 listed.
- **Runs:** story 203219 lists 7 runs: the 6 historical runs and the new one, which shows as complete.
- **New run detail:** 0 blockers, completeness true, no tampered files.
- **New run analysis:** valid, with 8 requirements, 4 scenarios, 5 unknowns, 1 conflict and 10 existing coverage items.
- **Source view:** available.
- **Historical runs:** a historical analysis still loads.
- **Publications:** 13 listed, and 4c4fbd shows `status: approved`.
- **Jobs:** 0. No analysis was started from the UI.

**Outstanding:** the rendered React UI was not inspected visually. Its display is covered only by the synthetic UI suite.

## 18. Before and after snapshot comparison

| | Before | After |
|---|---|---|
| Entries | 317 (83 dirs / 234 files) | 322 (84 dirs / 238 files) |
| Aggregate SHA-256 | `2388a44db8c5d615ea5eaf49990c4a282d0db5757a524521f1da33767c587c78` | `f5920435d80a852f214f54849753f3888517338d80831e868dd44d49e84b7633` |

- **Removed:** 0.
- **Added:** 5, all expected: the run directory and its 4 files.
- **Changed:** 1, expected: the `203219` directory's modification time, because a child directory was created.
- All **234 pre-existing files are byte-identical** in hash, size and modification time. That includes the registry, the 4c4fbd records and all 12 execution-plan files.

Temporary comparison files were kept outside the artifact tree.

## 19. Historical compatibility inspection after the run

| Scope | Checks | PASS / INFO / WARNING / FAIL | Overall |
|---|---|---|---|
| All stories | 1,675 (+20) | 102 / 31 / 0 / 0 | PASS |
| 203219 | 1,105 (+20) | 69 / 25 / 0 / 0 | PASS |
| 189489 | 212 | 15 / 2 / 0 / 0 | PASS (unchanged) |
| 203334 | 358 | 18 / 3 / 0 / 0 | PASS (unchanged) |

The only increases are the 20 checks and 2 PASS findings for the new run (16 runs and 303 records in total). There were 0 external operations and 0 local writes.

## 20. Publication 4c4fbd

It is **approved and never applied**, as before. Its files are byte-identical, and it was not applied, abandoned, invalidated or reconciled.

## 21. Bugs discovered

1. **Pre-existing display defect (confirmed, fixed).** The Workspace run summary (`core/publish/runs.ts`) reads only `cliReportedCostUsdTotal`, which only the generate pipeline writes. Analysis-only runs record `runtime.cliReportedCostUsd`, so every analysis-only run, historical or new, showed no cost.
2. **Gap in the skill's field list (confirmed, not fixed).** Step 7 of the `gatekeeper-analyze` skill lists the case fields to fetch, and the list omits `System.WorkItemType`. This run followed the list literally, so its 10 suite cases have type `null` (shown as `?`). The historical 2026-12-04 run added the field on the agent's own initiative.
   - Effect: display only. The source pack includes suite cases regardless of type, and the Workspace lists them by role.
   - Not changed, because a runtime prompt change needs an explicit owner decision.
3. **Open discrepancy (cause unconfirmed).** The local registry records `link: done` for the 8 created cases, with the detail "System.LinkTypes.Related, verified by reading relations", on 2026-12-04 06:11Z. Publication verification reads the **test case's** relations only. The live story, however, has returned no relations at revision 5:
   - in the historical run at 2026-12-04 11:04Z;
   - in this run.

   Earlier, at revision 4 (05:10Z), it had one Related link, to placeholder case 203132. The harvester code is unchanged and parsed that link correctly, so the live response contained no relations.

   Hypotheses, none confirmed:
   - (a) the links were removed in ADO after publication;
   - (b) the reverse link is not visible on the story;
   - (c) the case-side verification did not reflect the final state.

   Checking it needs an ADO read outside this milestone's scope. This run neither caused nor changed it.

No runtime, connector, environment-isolation, schema or persistence defect was found.

## 22. Corrections made

- `src/gatekeeper/core/publish/runs.ts`: when `cliReportedCostUsdTotal` is absent, `costUsd` falls back to `manifest.runtime.cliReportedCostUsd`. If neither exists it stays `null`, never 0.
- This is a read-only display change. No stored record is written, re-hashed or reinterpreted, and no security or compatibility contract changes.
- `src/gatekeeper/core/__tests__/publish.test.ts`: new regression test, "reports the CLI cost estimate for analysis-only runs as well as generation runs (R.7B.2)". It checks the generation total, the analysis fallback and that a missing value stays null.
- After the fix, the live Workspace shows `costUsd 1.08` for the new run.

No other source, skill, configuration or documentation file was changed, apart from this report.

## 23. Regression results

| Suite | Before | After |
|---|---|---|
| typecheck | pass | pass |
| `gatekeeper:test` | 246/246 | 246/246 |
| `gatekeeper:core:test` (= `sm1:test`) | 219/219 | **220/220** (+1 regression test) |
| `ado:test` | 35/35 | 35/35 |
| `gatekeeper:ui:test` | 13/13 | 13/13 |
| Distinct total | 513 | **514** |

The baseline test, which pins the policy fingerprints, the data policy, the tool sets and the profile root, still passes. **No further live invocation is required** for the correction: it was verified against the real new run through the local Workspace.

## 24. Remaining limitations

- The story-link discrepancy (section 21, item 3) is unresolved.
- Generation (R.7B.3) would see these 8 cases as unlinked existing coverage in the candidate suite.
- Token usage is not recorded, and how the cost estimate maps to subscription usage is unverified.
- The rendered Workspace UI was not visually inspected against the live run.
- The `ado-read` profile does not use `--strict-mcp-config`, so other claude.ai connectors load. Their tools would still be blocked by `--allowedTools` under `dontAsk` and by the stream collector's allowlist abort. In this run none were authenticated and none were exposed.
- Only one story was validated. The story has no hierarchy, so ancestor and depth-2 traversal were **not** exercised live after productization; they remain historically live-verified only.
- Attachments and inline images are never retrieved, by design.
- QAstage, browser discovery, execution, publication and the write pilots remain unverified after productization.
- `AGENTS.md` and `CAPABILITY_STATUS.md` still say that R.7B has not started. They were left unchanged pending the owner's review of this report.

## 25. Recommendation for R.7B.3

**Proceed to R.7B.3 (generation) once the owner has reviewed this report.** First:
- Resolve or accept the story-link discrepancy by checking the Links tab of story 203219 and case 203326 in ADO.
- Decide whether to add `System.WorkItemType` to the `gatekeeper-analyze` skill's case field list. This is a prompt change and needs an explicit decision.
- Answer, or accept as open, the reproduction-step-6 conflict and the FHIR unknowns.

R.7B.3 should consume the fresh run `20261209T014804Z-e519f7` explicitly, or refresh the analysis as the pipeline does by default. It should not reuse historical runs.

**Capability status after this milestone:**

| Capability | Status |
|---|---|
| Claude runtime under the restricted environment | **Newly live-verified** |
| Read-only ADO connector: root get, comments, plan, suites, cases, search, batch fields | **Newly live-verified** |
| Requirement analysis and artifact persistence | **Newly live-verified** |
| Workspace browsing of the new run | Locally verified (API); rendered UI unverified |
| Ancestor and depth-2 traversal | Historically live-verified only |
| Generation, publication, browser and execution | Unchanged from R.7A |

This milestone stops here. Generation, publication, browser discovery and functional execution were not started.
