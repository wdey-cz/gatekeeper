# R.7B.3 Validation: Live Test Generation and Independent Review

**Product:** Gatekeeper v0.1.0 Engineering Preview
**Milestone:** R.7B.3
**Date:** 2026-12-09
**Technical result:** **passed.** Every completion criterion in brief section 24 was met.
**Design readiness:** **not ready for human approval as a whole.** Section 15 has the details.

Status vocabulary:
- **Implemented:** the code exists.
- **Mock-tested:** covered by synthetic tests.
- **Locally verified:** a local command or suite passed.
- **Historically live-verified:** verified live before R.1–R.6.
- **Newly live-verified:** verified live in this milestone.
- **Unverified:** not established.

## 1. Validation scope

Authorized and performed:
- the owner-authorized `System.WorkItemType` correction to the analysis skills, with a regression test;
- local preflight and regression runs;
- **one** live `generate` invocation for story 203219 (project `sm1`), including its normal fresh discovery and analysis, source-pack construction, design, bounded internal repair and independent review;
- read-only inspection of the artifacts and of Workspace GET responses;
- historical compatibility checks;
- documentation updates.

Not performed:
- ADO writes of any kind, including cases, suites, links, comments and story changes;
- applying any publication plan or approving any case;
- review-workspace initialization;
- relationship investigation or repair;
- browser discovery or execution;
- a second live invocation;
- Git operations, backups, or `.env` / `.env_old` access.

The development assistant generated nothing itself, did not build a source pack for the model, and edited no artifacts.

## 2. Actual command executed

```powershell
.\gatekeeper.cmd generate 203219 --project sm1
```

It ran from the repository root, 2026-12-09 02:27:13Z–02:31:59Z, and went through this path:
1. the canonical dispatcher;
2. `handlers.sm1(['generate', …])`;
3. `core/cli.ts`;
4. `core/pipeline.ts generateForStory`.

All configured values were the defaults; none were changed:

| Setting | Value |
|---|---|
| Model (every stage) | `opus` |
| Timeout | 900 s |
| Analysis budget | $5 |
| Generation budget | $5 |
| Review budget | $3 |
| Maximum test cases | 40 |
| Maximum repair attempts | 1 |
| Discovery limits | depth 2 / 100 items |
| Source-pack limits | 20,000 per field / 400,000 total |
| `GATEKEEPER_ALLOW_TICKET_VALUES` | default `false`, not overridden |

## 3. Analysis skill field correction

`System.WorkItemType` was added to the case `get_batch` field list in step 7 of both analysis skills. No other text changed.
- `.claude/skills/gatekeeper-analyze/SKILL.md`
- `.claude/skills/sm1-analyze/SKILL.md` (the legacy skill had the same omission)

No TypeScript or schema change was needed. The harvester already reads `fields['System.WorkItemType']`.

**Regression test**, in `src/gatekeeper/core/__tests__/harvest-validate.test.ts`: "asks for System.WorkItemType when fetching suite cases, and harvests it from a fields-only batch (R.7B.3)". It checks three things:
- both skills name the field;
- a fields-only batch that returns the field yields a `Test Case` with role `suite-case`;
- a batch without the field leaves the type `null`, never guessed.

**Live effect:** both case `get_batch` calls requested `System.WorkItemType`, and all 8 fetched cases are typed `Test Case`. In R.7B.2 they were `null`.

## 4. Fresh requirement discovery results (newly live-verified)

- **Tool calls:** 9 ADO calls, all successful and none spilled: `get` with `expand: All`, `list_comments`, `list_plans`, `list_suites`, 2 × `list_cases`, `search_workitem`, and 2 × `get_batch` (4 IDs each).
- **Root:** revision 5, User Story, Orion, functional area absent, 0 comments, 0 attachments.
- **Relations:** **none.** As instructed, they were not inferred from the local publication records.
- **Suite:** `Orion > Progress Notes` (203116) lists 10 cases. 8 were fetched (203326–203332 and 203382). The placeholders 203120 and 203132 were **not** fetched, because the agent judged them not relevant. Their steps are therefore unretrieved, which the pack limitations note records.
- **Completeness:** all six flags true. Analysis validation: 0 errors, 0 warnings.

## 5. Differences from the R.7B.2 analysis (`20261209T014804Z-e519f7`)

**Source: no change.**
- Same revision (5), and byte-identical description and AC.
- No comments and no relations.
- The same 10 suite cases in the same suite, with identical case revisions and identical steps.

**Model variance:**

| Item | R.7B.2 | R.7B.3 |
|---|---|---|
| Requirements / scenarios | 8 / 4 | 8 / 4 (scenarios identical) |
| Conflicts | 1 | **2**: reproduction step 6 vs Actual Outcome, plus the identifier being called both "patient chart" and "visit" |
| Assumptions / unknowns | 2 / 5 | 2 / 5 |
| REQ-007 | derived, scope *unclear*; also cited case 203332's steps | derived, scope *in*; cites only the root Expected Outcome |
| Case types | `null` | `Test Case` |
| Cases assessed | 10 | 8 (placeholders not fetched) |

One of the new assumptions is that "the fix also applies to documents already loaded". It is labelled as an assumption, and the matching unknown is kept. It is not presented as a fact.

## 6. Source-pack verification (locally verified)

The pack is not persisted; the manifest records its SHA-256. I rebuilt it read-only with the production `buildSourcePack` from the run's `discovery.json` and `analysis.json`. The result was **identical**: SHA-256 `82c2b51d29697a1ae4d62cbf988f8f1135944e8fd6b6b94433d8e0cac189a4f2`, 36,862 characters, pack schema 1.0. The same method also reproduces the historical run `20261204T110821Z-a538a1` exactly.

**Identity:** root 203219, revision 5, User Story, Orion.

**Content:**
- The description (2,165 characters) and AC (1,956 characters) are byte-identical to the dossier's normalized ADO text. Nothing was truncated.
- 4 explicit scenarios.
- 12 coverage targets. Every requirement's authority is the root AC or description; none cites an existing case.
- 8 existing cases are carried with their steps (3–4 each) as coverage evidence. All have `linkedToRoot: false`.
- The analysis summary is included as secondary context. The skill says to re-read the original text.

**Boundaries:**
- No author or identity keys and no e-mail addresses.
- Prompt-delimited data blocks, as before. Application knowledge comes from the SM1 `PROJECT_CONTEXT` (design and review purposes).

**Minor inaccuracy (not fixed):** `inferredCandidates` lists the 6 wider-search hits with the note "not fetched; do not cite". All 6 are suite cases whose steps *were* fetched. The builder filters only `alreadyLinked`, and suite cases are never "linked". The designer used them correctly anyway.

## 7. Generated case count

**9 cases** (`TC-001` to `TC-009`; IDs unique; schema `test-design 1.0`, valid).

| Group | Cases |
|---|---|
| Confirmed, without assumptions | 6 |
| Assumption-dependent exploratory candidates | 3 (TC-007, TC-008, TC-009) |
| Blocked | 5 (TC-002, TC-004, TC-006, TC-007, TC-008) |
| Confirmed and unblocked | 3 (TC-001, TC-003, TC-005) |

Categories: positive 3, regression 2, data-integrity 1, boundary 1, negative 1, integration 1. All 11 test-data items are placeholders.

## 8. Disposition counts

| Disposition | Count | Cases |
|---|---|---|
| Reuse | 7 | TC-001→203326, TC-002→203327, TC-003→203328, TC-004→203329, TC-005→203330, TC-006→203331, TC-007→203332 |
| Extend | 1 | TC-008→203382 |
| New | 1 | TC-009, which captures the pre-fix baseline |

No duplicate creation was proposed. The missing story links were not treated as missing coverage.

## 9. Requirement coverage assessment

| Target | Designer | Reviewer | Notes |
|---|---|---|---|
| REQ-001 | covered | covered | TC-001 |
| REQ-002 | partial | **blocked** | The only links are TC-002 (blocked) and TC-009 (assumption-dependent setup); see RV-02 |
| REQ-003 | covered | **partial** | TC-003 depends on knowing the former split point; see RV-01 |
| REQ-004 | partial | partial | TC-004 is blocked by the pre-fix capture |
| REQ-005 | covered | covered | TC-005 |
| REQ-006 | blocked | blocked | Needs a second page-break visit |
| REQ-007 | blocked | blocked | Derived; TC-007 is assumption-dependent and blocked |
| REQ-008 | blocked | blocked | After repair; TC-008 is assumption-dependent and blocked |

The designer's totals are covered 5, partial 4, blocked 3. The reviewer's verdicts are covered 4, partial 4, blocked 4. The Workspace and the reports show the disagreements as "disagrees".

**Validator observation:** the deterministic rule requires a confirmed case for **covered**, but accepts any unblocked case for **partial**, including an assumption-dependent one. REQ-002 and SCN-03 reach "partial" only through TC-009. The reviewer flagged this; the validator by design does not. Section 29 explains why it was not changed.

## 10. Acceptance criteria coverage

| Scenario | Status | How |
|---|---|---|
| SCN-01 | covered | TC-001 (reuse 203326), confirmed and unblocked |
| SCN-02 | partial | TC-003 checks the boundary; the completeness check (TC-002) is blocked by the unretrieved screenshot baseline |
| SCN-03 | partial | TC-004 is blocked by an unconfirmed pre-fix capture |
| SCN-04 | covered | TC-005 (reuse 203330) checks that the cause is documented |

Every explicit scenario is addressed. None is uncovered.

## 11. Handling of unresolved requirements

- **Note-display conflict** (reproduction step 6 vs Actual Outcome). It is recorded in the analysis and in the designer's notes. TC-009 follows the Actual Outcome and lists the conflict as an assumption. TC-002 is blocked for another reason and does not mention the conflict. The reviewer pointed this out (RV-07, info). No interpretation was silently adopted in a confirmed, unblocked case.
- **FHIR cause.** Not invented. TC-005 checks only that a cause and split point *are documented*.
- **Retroactive reprocessing.** Not assumed as fact. TC-008 depends on it as an assumption and is blocked on the unknown reload mechanism. It is also listed as a residual limitation.
  - Note: SCN-01 explicitly requires the repro visit to display one entry. TC-001 is grounded in that AC text, not in a reprocessing assumption.
- **Distinct notes.** REQ-007 is kept as *derived*. TC-007 is assumption-dependent and blocked. The reviewer flagged an overstated SCN-03 mapping (RV-04).
- **Missing screenshot and functional area.** Not invented. The baseline is a blocker, and the functional area is null with a note.
- **Existing-case citations.** Requirement authority comes only from the root story. Reused cases cite both the root AC and the existing case's steps, which is appropriate for a reuse.
- **Documenting vs correcting the cause.** The two are distinguished. SCN-04 and REQ-005 (documentation) are covered by TC-005. REQ-008 (correction) is **blocked**. The repair made that change after the validator rejected "partial". Reviewer RV-05 notes that TC-001 and TC-002, run after the fix, give indirect evidence of the correction.
- No clarification answers were supplied.

## 12. Existing case duplication assessment

- **Reuse decisions.** The reviewer compared each reuse against the retrieved steps and found all of them accurate (RV-06). No new case duplicates an existing one. TC-009 is new and is not a duplicate. The reviewer considers it a one-time setup task rather than permanent coverage (RV-03).
- **Placeholders.** Cases 203120 and 203132 were correctly neither reused nor extended, because their steps were not retrieved.
- **TC-008 (extend 203382).** The extension exists to replace a stale local reference, "TC-005", in step 1 of the published case 203382. However, the proposed precondition 2 reintroduces "(TC-005 / existing case 203330)". Neither the designer nor the reviewer noticed this.
- **Story links.** No existing case is claimed to be linked to the story. RV-06 states that publication would need separately approved links.
- **Records unchanged.** No existing case or registry entry was modified.

## 13. Independent review findings

A fresh tool-less session reviewed the design. Its output (`review.json`, review schema 1.0) is valid: 0 errors, 0 warnings, `independent: true`.

**7 findings: 0 major, 4 minor, 3 info.**

| ID | Severity | Finding |
|---|---|---|
| RV-01 | minor | TC-003 is missing a blocker for an unknown split point; REQ-003 should be partial |
| RV-02 | minor | REQ-002's partial status is inconsistent with the designer's own rule |
| RV-03 | minor | TC-009 is a pre-deployment setup task counted as coverage; its timing is critical |
| RV-04 | minor | TC-007 is mapped to SCN-03, which overstates its coverage |
| RV-05 | info | TC-008 overstates SCN-02 coverage; its reload expectation is unsupported, which is acceptable only as an assumption |
| RV-06 | info | All reuses are accurate; the links need separate approval |
| RV-07 | info | The chart-vs-visit and step-6 conflicts are not recorded in the repro cases' preconditions |

The reviewer also gave 12 coverage verdicts and 6 residual limitations: the screenshot, the UI labels, deployment timing, the existence of second-visit and distinct-note data, the reload mechanism, and the unretrieved placeholder steps.

The reviewer's checklist covered:
- traceability;
- unsupported expectations;
- missing and incorrect coverage claims;
- duplicates;
- contradictions;
- assumptions;
- reuse decisions;
- data handling;
- feasibility.

It received no coaching, and no finding was suppressed.

## 14. Repair attempts and outcomes (newly live-verified)

| Attempt | Result | Validator outcome |
|---|---|---|
| 1 (design) | schema-valid output, **invalid** | 1 error: `coverage[11] REQ-008`: "Claimed partial, but no unblocked case links to REQ-008." |
| 2 (repair 1 of 1 allowed) | **valid** | 0 errors, 0 warnings |

- The repair changed REQ-008 from partial to **blocked** and removed no cases, as the designer's own note states.
- Attempts stayed within `maxRepairAttempts = 1`, and there was no further loop.
- Repair is triggered **only by deterministic design-validation errors**. Review findings never trigger repair, so the review ran once on the repaired design. The 4 minor findings remain visible and unresolved.

## 15. Final review status and approval readiness

- **Review:** status complete, with 0 major findings, so the review raised no blocker under the current pipeline rules.
- **Approval readiness: not ready as a whole.**
  - Only TC-001, TC-003 and TC-005 are confirmed and unblocked, and RV-01 says TC-003 should also be blocked.
  - 5 cases are blocked by missing baselines or data.
  - 3 cases are assumption-dependent.
  - 2 requirement conflicts and 5 unknowns are open.
  - The 4 minor findings are unresolved, and the TC-008 local-reference issue is open.
  - Reused cases would need separately approved story links.
- Human review, and clarification from the story owner, are required before any approval. No case was approved, and no review workspace was initialized.

## 16. Final pipeline status and exit code

The pipeline finished **COMPLETE** with exit code **0**. `statusReasons` is empty, and stderr was empty.

This status means every stage completed and validated, and the review reported no major findings. It does **not** mean that coverage is complete or that the design is ready for approval. The report says so directly: "Passing these checks does not prove coverage is complete."

## 17. New run ID and artifact paths

The run is `20261209T022713Z-ff5c84`, in `artifacts/sm1/203219/20261209T022713Z-ff5c84/`. The accepted R.7B.2 run is unchanged.

| Artifact | File | SHA-256 (prefix) | Schema |
|---|---|---|---|
| Manifest | `manifest.json` | (not self-listed) | pipeline manifest 1.1, `gatekeeperProject: sm1` |
| Discovery | `discovery.json` | `f08b9e5f5c1a` | dossier |
| Analysis | `analysis.json`, `analysis.md` | `98702b324613`, `97986ad24e87` | analysis 1.0 |
| Test design | `test-cases.json`, `test-cases.md` | `944364092de5`, `8a298b8a29e3` | test design 1.0 (includes both attempts) |
| Coverage | `coverage.json` | `4ccbcf2f0a5a` | coverage matrix |
| Review | `review.json` | `74dc8cc0bc78` | review 1.0 |

- **Source pack:** not persisted. Its SHA-256, size and limitations are in `manifest.stages.generate.sourcePack`.
- **Repair:** recorded in `test-cases.json.attempts` and `manifest.stages.generate.attempts`.
- **Session metadata:** `manifest.stages.*.runtime`.

## 18. Session count and model per stage

There were **4** Claude sessions, all using `claude-opus-5-5` with CLI 2.1.335:
- analysis (`RequirementAnalysis`, `ado-read`);
- design (`TestGeneration`, `none`);
- repair (`TestRepair`, attempt 2, `none`);
- review (`TestReview`, `none`).

Doctor's preflight probes are not reasoning sessions.

## 19. Tool calls and exposed tools

| Stage | Exposed tools | MCP servers | Tool calls | Turns | Denials |
|---|---|---|---|---|---|
| Analysis | StructuredOutput, ToolSearch, `wit_work_item`, `search_workitem`, `testplan` | ADO `connected` (plus 10 claude.ai connectors at `needs-auth`; none of their tools exposed) | 11 (9 ADO) | 12 | 0 |
| Design | StructuredOutput only | none | 1 | 2 | 0 |
| Repair | StructuredOutput only | none | 1 | 2 | 0 |
| Review | StructuredOutput only | none | 1 | 2 | 0 |

`writeToolsExposed: []`. There were no ADO writes, no publication and no execution: `adoPublication.attempted` and `testExecution.attempted` are both false.

## 20. Runtime per stage

| Stage | Duration |
|---|---|
| Analysis | 91,433 ms |
| Design | 73,237 ms |
| Repair | 55,417 ms |
| Review | 65,217 ms |

## 21. Total duration

The manifest records 285,352 ms from start to finish; wall-clock time was about 4 min 46 s.

## 22. Estimated cost

| Stage | CLI estimate |
|---|---|
| Analysis | $0.98 |
| Design | $0.61 |
| Repair | $0.61 |
| Review | $0.62 |
| **Total** | **$2.83** |

These are the CLI's model-price estimates, all within their stage caps. They are **not** subscription charges, and how they map to the owner's plan usage is unverified.

## 23. Token usage

**Not available.** The manifests do not record token counts.

## 24. Artifact schema and manifest validation (locally verified)

- All 8 expected files are present.
- The 7 manifest-listed hashes and byte counts match the snapshot.
- The freshness fields are consistent: `reusedCachedDossier: false`, and the dossier, analysis and design all record root revision 5.
- Design validation 0/0, review validation 0/0.
- The Workspace reports no tampered files.
- **Sanitization:** 0 credential, cookie or token patterns and 0 e-mail addresses in any file.
- **Ticket value:** the ticket's visit identifier appears **0** times in the design (`test-cases.json`). It appears only in verbatim source material (the dossier, the scenario and coverage-target text, and the analysis conflicts) and once in reviewer finding RV-07. Test data uses placeholders only.

## 25. Workspace visibility (locally verified through the backend API)

A temporary instance ran on 127.0.0.1:5174 using `gatekeeper workspace`, with no other listener and no port change. It was stopped afterwards. All requests were GETs, authenticated through the one-time console link.

- **Access control:** a request without the cookie returned 401.
- **Project:** `sm1`.
- **Runs:** story 203219 lists **8 runs**, all historical runs plus the new one.
- **New run:**
  - status complete;
  - stage models shown;
  - cost **$2.8264**, through the R.7B.2 fallback;
  - duration 285,352 ms;
  - 0 blockers, no tampered files.
- **Design:** valid; 9 cases, 12 coverage entries, 7 findings (4 minor, 3 info).
- **Analysis and source views:** available.
- **Publications:** 13; 4c4fbd shows `approved`.
- **Review workspace:** the GET returned `workspace: null`. The UI creates one only by POST, which was not sent, so **nothing was created**.
- **Jobs:** 0.

**Outstanding:** the rendered React UI was not inspected visually.

## 26. Snapshot comparison

| | Before | After |
|---|---|---|
| Entries | 322 (84 dirs / 238 files) | 331 (85 dirs / 246 files) |
| Aggregate SHA-256 | `f5920435d80a852f214f54849753f3888517338d80831e868dd44d49e84b7633` | `dc94d31cb2358772e2729dff70fd393303fa19347cffb4e484f5f8fe9bd4a68b` |

The "before" snapshot was identical to the state at the end of R.7B.2.

- **Removed:** 0.
- **Added:** 9, the run directory and its 8 files.
- **Changed:** 1, the `203219` directory's modification time, because a child was created.
- **All 238 pre-existing files are byte-identical** in hash, size and modification time, including:
  - the 3 entries for 4c4fbd;
  - 18 execution entries;
  - 2 registries;
  - 145 publication entries;
  - 21 workspace entries;
  - the R.7B.2 run.

Temporary files were kept in the session scratchpad, outside the artifact tree.

## 27. Historical compatibility inspection

| Scope | Before | After |
|---|---|---|
| All stories | 1,675 checks; PASS 102 / INFO 31 / 0 / 0 | **1,712** checks; PASS 104 / INFO 31 / WARNING 0 / FAIL 0 |
| 203219 | 1,105; PASS 69 / INFO 25 | 1,142; PASS 71 / INFO 25 |
| 189489 | 212; PASS 15 / INFO 2 | unchanged |
| 203334 | 358; PASS 18 / INFO 3 | unchanged |

The only additions are the new run's 37 checks and 2 PASS findings (17 runs, 304 records). There were 0 external operations and 0 local writes. Overall: PASS.

## 28. Publication 4c4fbd

It is **approved and never applied**, as before. Its files are byte-identical, and it was not touched.

## 29. Bugs discovered and corrected

**Corrected (owner-authorized):** the `System.WorkItemType` omission in both analysis skills (section 3).

**Not corrected.** Each item would change model inputs, validation semantics or status semantics, which needs an owner decision and a live re-test.

1. **`inferredCandidates` mislabel** (section 6). This is a minor, confirmed construction inaccuracy: fetched suite cases are labelled "not fetched".
   - Suggested fix: filter candidates that are fetched dossier items.
2. **The partial-coverage rule accepts assumption-dependent cases** (section 9). This is a design choice, not a defect.
   - Possible tightening: require a confirmed case for partial, or issue a warning.
3. **Local case IDs inside case text.** The published case 203382 already contains "TC-005" in a step, and the TC-008 extension reintroduces it in a precondition. No deterministic check stops local `TC-nnn` references from reaching ADO.
   - Recommended before R.7B.4: a validator warning for them.
4. **Status semantics.** A COMPLETE status alongside blocked targets can be misread as readiness.
   - Possible fix: show the blocked, partial and assumption counts next to the status. Changing exit codes would be a frozen-contract decision.

**Agent variance (not a defect):** the placeholder cases were not fetched this time, because the skill asks for cases that "look relevant".

No runtime, connector, isolation, schema, persistence or compatibility defect was found.

## 30. Regression test results

| Suite | R.7B.2 end | R.7B.3 (after correction; no later source change) |
|---|---|---|
| typecheck | pass | pass |
| `gatekeeper:test` | 246/246 | 246/246 |
| `gatekeeper:core:test` (= `sm1:test`) | 220/220 | **221/221** (+1 skill/harvest test) |
| `ado:test` | 35/35 | 35/35 |
| `gatekeeper:ui:test` | 13/13 | 13/13 |
| Distinct total | 514 | **515** |

The baseline test still passes. It pins the policy fingerprints, the data policy, the tool sets and the profile root. No second live invocation is required for the correction: the authorized run exercised it.

## 31. Outstanding limitations

- **Coverage of the live validation.** One story with no hierarchy, so ancestor and depth-2 traversal are still not post-productization live-verified.
- **Story links.** The discrepancy is unresolved; it is deferred to R.7B.4.
- **Unretrieved material.** The placeholder cases' steps and all attachments (by design) were not retrieved.
- **Usage data.** Token usage is not recorded, and the mapping from cost estimates to the subscription is unverified.
- **Workspace.** The rendered UI was not visually verified.
- **Ambiguity.** The two conflicts, the five unknowns, the four minor findings and the TC-008 reference issue are all open.
- **Not post-productization live-verified:** publication, browser discovery, execution and QAstage.

## 32. Recommendation for R.7B.4

Proceed to R.7B.4 (relationship investigation) only on the owner's explicit authorization, and keep it read-only.
- Establish the live link state of story 203219 and cases 203326–203332 and 203382 from both sides.
- Explain the gap against the registry's case-side verification.

Before any later publication pilot:
- decide on the local-ID warning (item 29.3);
- have a person resolve or accept the minor findings and the conflicts;
- obtain explicit approval for every story link.

Run `20261209T022713Z-ff5c84` should be treated as **review input, not as approved coverage**.

This milestone stops here. R.7B.4 has not been started.
