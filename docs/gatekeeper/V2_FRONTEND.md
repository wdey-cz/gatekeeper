# GateKeeper V2 frontend (workflow redesign)

Status: implemented and mock-tested only (Playwright against a synthetic fixture server). The first V2 stage (2026-12-12) covered resource management only. The owner then declared that screen unacceptable for a QA engineer and authorized a complete redesign, including per-screen decisions, in one pass. The redesign brief reached the developer agent **truncated** after "Follow meaningful execution states", so everything after that point (results, reports, diagnostics, constraints) is the developer's inference from the rest of the brief and should be checked by the owner.

## Visual design and resource handling (2026-12-12, owner-approved)
The owner supplied a screenshot of the target design and authorized its implementation, then authorized meaningful test resource handling (three resource types, explicit selection) and a read-only Failures tab. Mock-tested only.

- **Shell.** White header with the unmodified logo, a V2 chip and the startup project's name; References, History, Diagnostics, Settings and the user's initials at the right. Primary tabs: **Generate**, **Review**, **Execute**, **Failures**, **Publish**, with a thin green underline on the active one. Content width 1120 px on the light background. Cozeva Green tokens only (no new colours).
- **No Project dropdown.** The design showed SM1 and Cozeva; only SM1 is registered and R.6 forbids switching projects in the UI, so by owner decision the field is omitted and the project name is shown in the header. **Superseded by P.2 (2026-12-19):** the header now has a project selector (see "Project selector (P.2)" at the end).
- **ADO project.** A segmented control lists the configured `ADO_PROJECT` or `ADO_PROJECTS` (never hard-coded). A pasted work item link selects its own project; with several projects a bare ID is sent as the canonical work item address of the selected project. The server validates both as before.
- **Story input.** Validated in the browser (an ID, or a work item link of a configured project) and checked with `POST /api/story/resolve` on Enter or blur. Generate is enabled only for a valid story.
- **Test resources** (compact, per story): "+ Add resource" offers Wiki link, Existing test suite and Manual instruction, each with its own input and preview (see REFERENCE_LIBRARY.md, section "V2 story resource types"). Each row shows type, title, source, retrieval status, approval status and whether it is selected. Only accepted, intact resources can be ticked, and only ticked ones are sent (`resources.runOnly: [ids]`). Approved project references stay a separate opt-in checkbox.
- **Pipeline panel.** Five rows, driven only by the job state the backend reports (no percentages or times): *Fetching ADO resources* (requirement analysis), *Generating plan* and *Referring to existing resources in references* (done when test design begins: the analysis is recorded and references were frozen at run start), *Generating test cases* (test design plus the independent review) and *Mapping requirements to test cases*. The last is a real, deterministic step (no AI) that the generate job announces as its own stage (`AnalyzeDeps.onStage`, label `mapping requirements to test cases`) after the review; it is done only when the job result says `traceability: 'written'`, a warning when it is `'failed'` (Review builds the map from the stored run), and stays pending when it did not run (no valid test design). Generating stops at test cases: the execution plan is made later in Execute. A failed or cancelled job is placed on the row that was active, read from the last `Stage:` entry of the job log because the server overwrites the stage with the final state.
- **Generate & Plan adjustments (2026-12-12).** "Generate test plan" is the only action (no "Analyze only") and the footer has no message. Story resources are added with "Add resource" and can be selected at once; the screen has no review buttons or pending messages. Resources added before this change that are still pending are shown as not available, to be removed and added again.
- **Workflow reorganization (2026-12-12): Generate, Review, Execute, Failures, Publish.** The tabs follow the QA activities, not the AI stages.
  - **Generate** produces test cases for Review and stops there. It runs the existing generate job (requirement analysis, test design, independent review), makes no execution plan and starts no browser. Its pipeline panel therefore has four rows; the old "Generating execution plan" row is gone.
  - **Review** is unchanged apart from its name and has no publishing action.
  - **Execute** shows six numbered steps: 1. the approved cases of Review (only approved case revisions can be planned; the backend refuses planning otherwise), 2. test data (the data the approved cases name, plus the same Test resources section as Generate to add or tick Wiki pages, suites or instructions that describe the data, sent as `resources.runOnly: [ids]` with the plan request), 3. create the execution plan (one planner session, only after approval of cases), 4. review and approve the plan (the existing approvals), 5. run it (existing engine, one browser sub-agent per approved case, Edge only; the button stays disabled until cases are approved), 6. the execution report (results per attempt, a link to Failures, evidence and logs of the latest attempt, the QA PDF). Confirming test data as synthetic and supplying values stay in the classic workspace.
  - **Failures** is unchanged. **Publish** hosts the existing publication screen (destination, preview, typed confirmations, write gate). Nothing publishes by itself: not Review, not Execute, not a finished execution.
- **Review workflow refinement (2026-12-12).**
  - **Navigation.** "Review & Publish" is now **Review**, with two sub-tabs (Test cases, Coverage & findings). The Publish sub-tab is gone; **Publish** is a separate tab after Failures (see the reorganization above).
  - **Bulk review.** A bar above the case list has **Select all** (ticks every case in the current list), **Approve all (n)** and **Reject all (n)** (which needs the same 10+ character reason as a single rejection). They act on the ticked cases, or on the whole list when none is ticked, and only on cases that still need a decision: approved and rejected cases keep their decision and are reported as "left unchanged". Approve all uses the existing `approve-selected` route (not-ready cases are skipped with their reason); Reject all uses the existing per-case rejection route. Per-case selection, approval and rejection are unchanged, and so are the audit records and approval checks.
  - **Coverage and findings.** The screen shows the recorded traceability (`GET …/workspace/traceability`) as it is. When the run's independent review is missing or invalid (`reviewAvailable: false`), it says so, shows Fully and Partly covered as "–" (not 0), counts the requirements as **Not confirmed**, hides the percentages and lists the test design's own claims as "recorded, not verified". With a review it shows the four counts, the percentage and the reasons in plain words. Nothing is recalculated in the browser. Cause of the earlier "0 of 12" screen: the stored record was right (12 of 12 not confirmed because the review was invalid), and the screen printed `counts.full ?? 0` and a 0% figure instead of the not-confirmed count.
- **Failures.** Read-only. For the selected execution and attempt (latest by default) it lists Failed and Blocked cases with reasons, the failure observation (check, expected, observed, reproduction), error messages, unpassed checks, incomplete steps and evidence links (the existing evidence route), plus "Open in Execution & Report". Empty states: "No execution results available yet." and "No failures in this execution." No AI analysis, no defect creation, no new route.

## Selecting it
`GATEKEEPER_UI` (legacy alias `SM1_UI`, R.2 registry, workspace scope): unset, empty or `v1` serves `ui/dist`; `v2` serves `ui-v2/dist`; anything else stops startup with `GATEKEEPER_UI must be v1 or v2`. Same server, API, session, CSRF, Host, Origin and CSP. Only one frontend is served at a time. `npm run sm1:ui2:build`, `npm run sm1:ui2:test`.

## Information architecture
Primary areas, in this order: **Generate** (the landing screen), **Review**, **Execute**, **Failures**, **Publish**. Secondary (header): References, History, Diagnostics, Settings. Resource management is not the landing screen.

- **Generate Test Plan.** Story (URL or ID, "Check story" calls `POST /api/story/resolve`; the story card shows what the latest run recorded) → References (project references and story references are used only when ticked and approved; story references can be added inline) → one primary action, "Analyze story and generate test plan" (`/api/jobs/generate`), with "Analyze only". Staged progress, cancel, a result summary and "Review test cases". Recent work is secondary.
- **Review & Publish.** "Start review" creates the editable workspace. Test cases (filters, bulk approve, bulk reject with a reason, per-case approve, reject with a reason of 10+ characters, restore, withdraw, edit of steps and expected results), Coverage & findings (recorded traceability, gaps, findings with a 10+ character rationale), Publish in four steps: destination (plan ID and parent suite ID, read from Azure DevOps, plan name typed back), suite name, preview and approve the plan (extend, link and suite-creation approvals), apply (publication ID and suite ID typed).
- **Execute & Results.** Create a plan (environment, optional references for planning), review it, approve read-only cases in bulk, approve single cases and data-changing actions (side effects acknowledged), start execution, see attempts and outcomes, generate and download the QA report.
- **References, History, Diagnostics, Settings.** The earlier project-library and story-resource screens live under References. History opens any earlier run. Diagnostics and Settings show configuration state without values of secrets.

## Boundaries
- Same API and routes only; no backend route, lifecycle, approval rule, security check or artifact format changed. All guards are server-side and unchanged: expected revisions and content hashes, authorized reviewers, `ADO_ALLOW_WRITES`, typed confirmations and the destination re-verification. The UI never approves anything by itself; every approval is a button the person presses.
- `ui/` is unchanged. V2 imports no V1 component; the logo is the unchanged `ui/assets/GateKeeper.webp`. Light Cozeva Green theme only. React text nodes only.

## Not available in V2 yet
These are V2 limitations. V2 does not send anyone to another interface for them, and the screen says where one applies. They are implemented in V2 only with a separate owner approval:
- confirming test data as synthetic, and supplying values;
- planner reassessment and data-policy reassessment;
- accepting or declining amendments;
- approving delete actions (denied by default);
- publishing outcomes to Azure DevOps test points;
- the additional AI review.

Now available in V2 (Execute, 2026-12-13): assessing an action that needs a classification assessment. The person chooses the action kind and gives a reason of at least 10 characters; the existing backend route and rules apply. An assessment never approves the action, which still needs its own approval.

## Tests
`ui-v2/e2e/generate.spec.ts` (4 tests: layout and validation; the three resource types with review and explicit selection; pipeline states; Failures. The Wiki, suite and execution-result routes are answered in the browser with synthetic data, because the offline fixture has no Azure DevOps connection or execution engine) and `ui-v2/e2e/resources.spec.ts` (6 tests, fixture `ui-v2/e2e/fixtureServer.ts`): access control and landing, project references, a file edited outside Gatekeeper, story references from the Generate step, the guided flow (generate, review, reject, restore, edit, coverage, publish explains missing configuration), and execution planning with read-only approval. **Not covered by a test:** case and bulk approval, the Azure DevOps destination and publication steps (the fixture has no Azure DevOps connection), per-action approval, starting a real execution and report generation. They use the same routes as V1, whose tests cover them, but the V2 screens themselves have not been exercised for those steps.

## Backend change under the frontend (storage Stage B1)

The Generate job now runs on the pipeline run store. The job `stage` strings, the result fields (`status`, `statusReasons`, `testCases`,
`traceability`) and `job.runId` are unchanged, so this frontend needed no change. A run waiting for answers or failed is not listed for
Review. New read and retry routes exist (`…/pipeline`, `…/pipeline/retry`); the UI for questions and retry is Stage B2 and is not built.
See `docs/gatekeeper/PIPELINE_RUN_STORE.md`.

## Generate: questions, failed runs and retry (storage Stage B2)

The Generate area now shows a stopped run of the selected story, using only the Stage B1 routes (`…/pipeline-runs`, `…/runs/:run/pipeline`,
`…/runs/:run/pipeline/retry`). No route, tab or AI control was added, and the backend is unchanged.

- **Stages.** The five pipeline rows come from the backend stage states of the run (`fetch`, `plan`, `library_analysis`, `traceability`,
  `test_generation`). The chip reads "Needs your answers" or "Failed" for a stopped run, and a failure is explained in plain words.
- **Questions.** A run waiting for input lists its open questions with a text field each (1,000 characters). "Continue with these answers"
  is enabled only when every question is answered, and sends the answers bound to the question IDs. Retry resumes at the first stage that
  has not completed and never fetches the story again.
- **Failed runs.** A failed run shows its failed stage and a Retry button. It is not offered to Review, because only completed runs are
  listed there; "Review test cases →" is shown only for a completed run.
- **Tests.** Two new tests in `ui-v2/e2e/generate.spec.ts` (a failed run against the fixture backend; a run waiting for answers through
  route mocks). The fixture server has one extra failed run.

## Story title lookup (read-only)

After a story is checked, Generate shows its Azure DevOps title. The new route `POST /api/story/title` takes the same strict `{ input }`
body as `/story/resolve` and resolves it the same way (nothing else is accepted from the client). It reads only the title and type of
that one work item through the existing `AdoClient` of the story's own project, and returns `{ title, type }`, both null when ADO is not
configured, the story cannot be read or it belongs to another project. It writes nothing, starts no Claude session and is never an error
for the page. With several projects, the organization for the story address comes from the server's `storyScope.organization`
(`ADO_ORG`) and the project from the selector.

## Review: story and run selection (Review redesign, Stage R2)

Review opens on a list of the stories that have a completed, valid generated test plan (`GET /api/review/stories`; stored records only, no Azure
DevOps call). Choosing one resolves the story as in Generate and selects its newest completed run. When a story has several completed runs, a run
selector lists them with their completion time. The page names the reviewed run and says whether it is the newest completed run. A newer run of
the story that failed, waits for answers or is still running is named as not reviewable; it never replaces the completed run. The header shows the
run's gap and test case counts, read from `GET …/runs/:run/review` (nothing is written). The Test cases and Coverage & findings tabs below are
unchanged until Stages R3–R5. No new route, no AI control and no change to Generate, Execute or Publish.

## Review: Current gaps (Review redesign, Stage R3)

Review has a **Current gaps** tab (`ui-v2/src/areas/ReviewGaps.tsx`). Each gap shows its ID, severity and status as readable labels, its original wording,
why it matters where the pipeline says so, the test cases it is known to affect with their green/yellow/red indicator (or "Not confirmed"), the
related requirements (or "Not confirmed"), the answer given when the plan was made, and expandable previous answers and source details. A person
saves an answer (kept with author and time; earlier answers are kept), then marks it resolved; a resolved gap is reopened with a reason, and changing
the answer of a resolved gap reopens it. A review finding is resolved with the test cases, so it has no resolve button here. An approved case whose
gap changed after its approval is flagged for renewed review; the approval is not changed. The tab uses only the Stage R1 routes. Test cases, approvals
and the Coverage & findings tab are unchanged (Stages R4 and R5).

## Review: test cases (Review redesign, Stage R4)

The Test cases tab keeps the existing decisions (Needs decision, Approved, Rejected; approval, withdrawal and rejection with a reason are the review
workspace's own, with its reviewer rule and audit) and adds:

- **Gap indicator** on every case and in its detail (green: no open gap; yellow: an open medium, low or unrated gap; red: an open high-severity gap), with a
  readable label. It is separate from the decision: green is not approved, red is not rejected, and it never changes or blocks an approval.
- **Gaps that affect the case**, with their severity and status, and a notice when a gap changed after the case was approved (the approval itself is unchanged).
- **Bulk actions act only on ticked cases**: Approve selected, Withdraw selected and Reject selected (a reason of at least 10 characters). With nothing ticked they are
  disabled; cases that are already decided keep their decision. Withdraw uses the existing per-case revoke route.
- **Decision history** per case (who approved, withdrew, rejected or restored it, when, and why), from the review workspace's audit.
- A loaded review is tied to its run: switching runs never shows or acts on the previous run's cases while the new run loads.

## Review: requirement coverage and required test data (Review redesign, Stage R5)

The coverage tab is now **Requirement coverage**: one table with exactly five columns (Requirement ID, Requirement, Source, Covered By Test Cases, Pending Gaps), one row per
requirement or scenario, from the stored requirement-to-case map. Nothing is recalculated. A link the map does not confirm, a blocked or assumption-dependent case, and a
requirement the pipeline marked uncertain are labelled; a requirement with no linked case says "Not covered"; unresolved gaps that name no requirement are counted under the
table. The review findings panel (where findings are resolved) stays on this tab below the table. The old tiles and design-claim/independent-review columns are gone.

**Required test data** (`ReviewTestData.tsx`) lists each data requirement with its characteristics, related cases, requirements and gaps, and the source the cases suggest. A person
records the readiness (unknown, source needed, identified, available, blocked), where an actual record can be obtained and the gap whose answer it relies on; identified and available
need a source or a gap, and credential-like text is refused.

## Stage R6 (done): integration and regression

Tests only; no production code changed.
- **Execute handoff** (`server.test.ts`): gap answers, resolution, reopening and test-data status never change `context.eligible` of the run's executions; only an approval does, and a later reopened gap does not withdraw it. The browser flow checks that the cases eligible for Execute are exactly the cases Review shows as Approved.
- **Write scope:** reads write nothing; Review actions add files only under `<run>/review/` and change no existing Generate output.
- **Security:** odd story, run, gap and data identifiers are refused (400/404); credential-like or personal text is refused and is neither echoed nor stored; runs and stories are isolated (`review.test.ts`, `server.test.ts`).
- **`doctor --artifacts`:** a run folder containing `review/` produces no FAIL and the check writes nothing (`compatibility.test.ts`).
- **Browser:** `review.spec.ts` full flow: story, run, answer and resolve a gap, record test-data readiness, approve a case, coverage, Execute eligibility.

### Not done (each needs its own owner approval)
- Review's required test data is not wired into Execute planning; the planner keeps its own data-confirmation step.
- `doctor --artifacts` tolerates `review/` but does not inspect it.
- No AGENTS.md paragraph describes the Review redesign.
- "Current gaps" is not the default Review tab; "Needs decision" was not renamed "Pending".

## Stage R7 (done): Required Test Data

The Review workspace now has exactly three sections: **Required Test Data**, **Test cases** and **Requirement coverage**. The Current gaps tab and the separate Required test data tab were replaced by one form; `ReviewGaps.tsx` was removed.

- **What counts as execution-blocking (`deriveTestData`, deterministic, no AI).** A data item of a case qualifies only when its value is still to be supplied (null or a `<placeholder>`), its source is not `synthetic`, the case has no blockers of its own, it is not described as created by the test itself, and its purpose is checked: it is credential-type or sensitive, or the case's preconditions or steps name it, or its description says an existing or supplied record is needed. Every item shows why. Plan questions, unknowns, assumptions, review findings, design warnings, duplicate and publication observations are never test data, and a high severity label alone never qualifies anything. The heuristic can miss an item (wording the cases never use); the person can still see every case's own test data in Test cases.
- **Storage.** Everything lives in `pipeline_artifacts/<project>/<story>/<run>/review/gaps.json` (schema 1.1 once data is supplied; a 1.0 file stays valid): per item the kind, whether it applies to all cases, the cases that receive it, the encrypted value and the history. `required-test-data.json` is no longer read or written; existing files of that name are left on disk untouched and ignored.
- **Shared and selected cases.** "Apply this test data to all test cases" is off by default. On: the value goes to every case that needs that item. Off: only the ticked cases receive it, and only cases that need the item can be ticked. The cases are shown before saving; unticked cases keep what they have. Case readiness (none needed, missing, ready) is shown in the list and the case; supplying data never approves a case.
- **Credentials.** Values are accepted as given. Passwords and tokens (by name or the sensitive flag) are masked write-only inputs, never returned; identifiers (a login ID, a record ID) are shown back to the person. Replacing a secret needs no knowledge of the old one. Values never appear in responses (secrets), audit entries, logs or errors.
- **Encryption.** AES-256-GCM (Node crypto), a fresh nonce per value, authenticated data bound to project, story, run and item. One random 256-bit key per machine and OS user in `%LOCALAPPDATA%\gatekeeper\keys\review.key`, outside the repository and artifacts, created on first use and restricted to the user (`icacls` on Windows). A copy of the artifacts on another machine shows the values as "enter again"; a lost key cannot be recovered. Code: `core/review/secrets.ts`.
- **No AI, no Execute.** Nothing in this stage calls Claude or reads these values for a prompt, the planner, Generate or Execute. Execute's existing supplied-values workflow is the only way a value reaches an execution session.
- **Findings.** Only open **major** findings are shown (above the case list, where they can be resolved with the existing mechanism, because they block approval). Minor and informational findings are not shown. Publication, duplicate detection and Publish are unchanged.
- **Coverage.** Read only: a covered/not covered pie, the percentage of in-scope requirements, All and Uncovered filters, and the columns Requirement ID, Description, Linked test cases and Coverage status. A requirement counts as covered only when the stored map links a confirmed, unblocked, non-assumption case and does not mark the coverage uncertain; otherwise it is "Not confirmed" or "Uncovered".
- **Compatibility notes.** The gap routes and gap records remain in the backend and in `gaps.json` (hidden from the UI). The story list's "unresolved" count now means required test data still missing (`counts.unresolved`; the field names `unresolvedGaps` and `counts.unresolved` are kept so `stories.ts` is unchanged).
- **Tests.** `review.test.ts`, `server.test.ts` (Review routes), `ui-v2/e2e/review.spec.ts`, `resources.spec.ts`; the e2e fixture server uses a temporary key location and a design with blocking data.

## Stage R7 corrections (done): coverage, publication findings and existing records

- **Coverage means mapped, not ready.** A requirement is **Covered** when at least one linked case is corroborated by the requirement's own source references (`corroboration` in the stored map) and neither the pipeline's claim nor the independent review says uncovered. **Not confirmed**: cases are linked but none is corroborated, or the pipeline and review say uncovered. **Uncovered**: nothing is linked. Approval, blockers, test data, assumptions and the review-finding flag (`uncertain`) never change it. The pie and the counts show the three states apart, and the filters are All, Uncovered and Not confirmed. The percentage is covered over in-scope requirements; Not confirmed and Uncovered are both "not covered" but reported separately.
- **Publication-only findings.** Findings of kind `duplicate` (the comparison with existing Azure DevOps cases) are not shown in Review and no longer stop a case from being marked ready or approved (`isPublicationOnlyFinding`, used only in `evaluateWorkspace`). `caseBlockingFindings` and `blockingGlobalFindings` are unchanged, so the publication plan and execution still refuse them until a person resolves them through the existing mechanisms, and the records stay in the workspace data. Every other major finding still blocks approval.
- **Existing-record prerequisites.** An item qualifies as a blocker when its value is still a placeholder, it is not synthetic, and a precondition of the case says such a record exists (wording such as "exists", "is available", "has been saved", "is linked") and shares at least two meaningful words with the item. Such items are grouped by the kind of record ("Review with an edited highlight" and "Review with highlighted evidence" are one *review*), so one ID covers all the cases that need one, and each case's own wording is kept under the group (`caseNeeds`). Kinds are not merged when a single case lists two different records of that kind. The input is labelled from the case wording, for example "Review with AIEE-highlighted evidence \u2013 existing record ID".
- **Context hint.** Identifier labels the ticket text mentions ("Visit ID: 3095351" gives "Visit ID") are shown as "Story context mentions 'Visit ID'", labelled as guidance from the ticket and not an identifier requirement stated by the test cases. Only the short label is used, never the value after it.
- **Not done on purpose.** No password item is created: none of the cases lists one, sign-in is SSO completed by a person, and Execute never automates passwords. No AI call, no pipeline stage, no new store.
- **Limits.** The existing-record rule is heuristic: a case whose preconditions never use existence wording, or that lists no record item, is not asked for one. Whether two cases really need different records is detected only when one case lists both. Data IDs are numbered in first-seen order, so a change in these rules could renumber items of a run that already has saved values.


## R8: every gap is preserved and classified

- **Preserved.** The first time a run's Review is opened, every gap (question, unknown, conflict, assumption, review finding, design warning) is stored in `review/gaps.json` (schema 1.2, `derivedGaps`) with its original wording, origin, severity, source references and linked cases. Nothing is dropped, and an original text is never edited. A person's answer is kept beside it in `gaps`, with its history.
- **Classified, deterministically, with no AI.** `"test-data": 1` means supplying test data resolves the gap; `testDataIds` names the requirement(s). A gap is 1 only when its wording carries a data cue (an ID, account, login, credential, record, "supplied"), names the requirement, and, where it says which cases it affects, at least one of them needs the requirement. Duplicate-comparison findings are never data. Everything else is 0.
- **Priority 1: Required Test Data.** Unchanged, plus "Raised by GAP-…" under each item. The consolidated requirements (`dataRequirements`) keep fixed `TD-nnn` IDs, and each keeps its many cases and per-case needs. A value still applies to all or selected cases. Encryption, masking and write-only behaviour are unchanged.
- **Priority 2: Agent Context & Clarifications.** A collapsed section under Required Test Data lists every gap with `test-data: 0` (publication-only duplicate findings stay hidden but stored). Each shows its ID, text, source and explanation, and takes an answer through the existing answer route.
- **Agent use.** `ReviewService.agentContext()` returns the answered priority 2 items (original and answer apart, no names, marked untrusted). No workflow calls it yet; passing it into a prompt is a later stage that needs its own approval. Nothing rewrites a test case or a requirement.
- **Written once.** The classification is written when a run is first opened, not on every open. A new `CLASSIFIER_VERSION` triggers one re-analysis that only adds: it keeps IDs, links, answers and supplied values, never lowers a flag and never duplicates an entry. A run that already holds supplied values is seeded from the same derivation, so its IDs and values stay valid.
- **Migration.** Schema 1.0 and 1.1 files stay readable. The fields are optional; the file becomes 1.2 on its first classification. Audit action: `gaps-classified` by `gatekeeper`.
- **Limits.** The classification is a wording heuristic: it can miss a data need or link a gap to the wrong requirement, so a link is information, never a gate. Opening Review for the first time writes `gaps.json`.

## Review → Test cases: Azure DevOps import export

- **Icon.** The Test cases section has an Export button (download icon) with the exportable count. It downloads `GET …/workspace/export.csv?profile=import`. It changes no approval and publishes nothing; a case imported by hand is outside Gatekeeper's publication controls.
- **Which cases.** The existing rule is unchanged: approved cases with disposition `new` only. Published, failed, reuse/extend and cases with local `TC-nnn` references are left out, and the panel lists each with its reason. Rejected and undecided cases are never exported.
- **Layout.** CSV (UTF-8 with byte-order mark): `ID, Work Item Type, Title, Test Step, Step Action, Step Expected, Area Path, Assigned To, State, Priority, Description`. One row per step in order, with the case fields on the first row. `ID` and `Assigned To` are blank, `State` is `Design`, `Area Path` is the story's Azure DevOps project name, and `Description` is the objective, preconditions and test data as escaped HTML.
- **Unchanged.** Without `profile=import` the file is exactly the original export (`Work Item Type, Title, Test Step, Step Action, Step Expected, Priority`), which V1 uses. An unknown profile is refused (400).
- **Not verified.** The header list follows Microsoft's "Bulk import or export test cases" article as found by a web search. `Priority` and `Description` are not in its documented headers, and no import into a real project has been tried. Try one file in a sandbox project before relying on it.

## Playwright tests section in Execute (Stage E1)

See `docs/gatekeeper/EXECUTE_PLAYWRIGHT.md`. Execute gets a read-only "Playwright tests" section after the existing steps: the run's test cases with their review decision, and the required test data as names, descriptions and supplied status (never values). Plan Execution (Stage E2) starts a guarded, read-only planner attempt as a job with real step and tool progress, and shows the saved draft plan (not approved). Routes: `GET …/runs/:runId/execute`, `POST …/runs/:runId/execute/plan`. The existing Execute steps are unchanged.

## Project selector (P.2, 2026-12-19)

Owner-authorized (decisions D7, D8, D10, D11; see `PROJECT_SWITCHING_PLAN.md`). Mock-tested with SM1 and the test-only sandbox project (`ui-v2/e2e/projects.spec.ts`).

- **Selector.** The fixed project label is now a select in the same place, listing the projects the Workspace serves by display name (`GET /api/workspace/projects`). An unavailable project is listed as "(unavailable)" and can still be selected: the page then shows the reason as an error notice, and the selector stays usable. The layout, tabs and open area do not change on a switch.
- **Per tab.** The selection belongs to the browser tab (kept in session storage, so a reload keeps it); a new tab opens on the Workspace's starting project. Selecting also remembers the project for the next Workspace start (`PUT /api/workspace/projects/selected`), without changing what other tabs show.
- **Request lifecycle.** `selectProject` in `api.ts` sets the project header of every later request and increments a selection revision. An answer to a request started under an earlier revision never settles, so it cannot change the page; this also holds for SM1 → Sandbox → SM1. URLs the browser opens itself (downloads, evidence images, the CSV export) carry `?project=` through `linkUrl`.
- **Project state.** Each selection mounts a fresh project scope (`AppProvider` keyed by the revision): settings, capabilities, stories and runs are read again for that project, and previews, approvals, execution choices and other workflow state are never carried over. Each project remembers its story input, story and run for the tab; on return the story is resolved again and the run kept only if it still exists, otherwise they are discarded quietly. A queued or running job of the project is followed again.
- **Activity.** The header shows the shared queue's running job in whichever project owns it ("Generating test cases in SM1", "+n waiting"), read every two seconds from `GET /api/workspace/activity` (project, kind and state only). Job progress polling is project-scoped and stops when its project is left.
- **V1** is unchanged and keeps its single-project behaviour (the starting project).
- **P.3 (2026-12-19): products.** The selector is labelled **Product** and lists the company products SM1, Nova, Cozeva and UDP (the test fixture is "Test Product" and exists only in the tests); a product whose execution is not set up is shown as "(execution not set up)". The Generate and Publish choices are **ADO projects** (Portfolio, Sandbox; the first configured one is the default), chosen independently of the product. Settings shows "Selected product", the product's Azure DevOps configuration source (shared or its own), the ADO projects and the onboarding summary. The reference library is the product library ("Product references").
