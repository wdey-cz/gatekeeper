# Review redesign (GateKeeper V2): Stage R1, backend

Status: Stage R1 only (storage and routes). The Review screens (R2–R5) and the integration check (R6) are separate stages, each needing the
owner's approval. Mock-tested only; not live-verified.

## What R1 adds

- `core/review/schema.ts`: `gaps.json` and `required-test-data.json` (strict schemas, revisioned, project-tagged).
- `core/review/derive.ts`: pure derivation of the gaps, the required test data and the per-case indicator.
- `core/review/service.ts`: `ReviewService` (view, answer, resolve, reopen, update test data, audit).
- `core/review/stories.ts`: read-only list of the stories and runs Review can offer.
- `core/server/reviewRoutes.ts` (mounted in `server/app.ts`): the routes below.

## Where things live

`<artifactRoot>/<story>/<run>/review/` holds `gaps.json`, `required-test-data.json` and a hash-chained `audit.jsonl`. The folder is created on
the first saved change, never by a read. The run store lists runs by `run.json` and `doctor --artifacts` inspects only the run folders it
knows, so an extra `review/` folder is tolerated (as `executions/`, `reports/` and `ado-target/` already are). `doctor --artifacts` does not
yet recognise `review/`; that is a later stage and needs the owner's approval. Generate stage outputs and `run.json` are never written
(a test hashes the run tree before and after).

**Approvals are not stored here.** Test case approval, rejection (the existing `Excluded` state), withdrawal and bulk approval stay in the
review workspace (`workspaces/<run>/`, `WorkspaceService`), which keeps the revision-and-hash binding, the reviewer allowlist, the readiness
rules and the audit chain that Execute and Publish already read. A second approval file would duplicate and could contradict it.

## Gaps

Gaps are derived on every read from the run's verified stage outputs and are never copied into the review files:

| Id | Source | Severity | Affected cases |
|---|---|---|---|
| `GAP-Q-nn` | plan: `analysis.questions` (with the answer given in Generate shown beside it) | not rated | not known |
| `GAP-U-nn` | plan: `analysis.unknowns` | not rated | not known |
| `GAP-C-nn` | plan: `analysis.conflicts` | not rated | not known |
| `GAP-A-nn` | plan: `analysis.assumptions` | not rated | only cases whose `assumptionDependencies` repeat the assumption word for word |
| `GAP-F-nn` | independent review finding `RV-nn` | major→high, minor→medium, info→low | the finding's `testCaseIds` |
| `GAP-W-nn` | `designWarnings` | not rated | case IDs named in the warning text |

No source says "critical", so nothing is derived as critical. A link a source does not state is reported as unknown (`linksKnown: false`),
never guessed. Original wording is shown unchanged; no AI call rewrites it.

Lifecycle: `open` → `answered` → `resolved` → `reopened`. An answer never resolves a gap. Resolving needs an answer. Reopening needs a reason
and a resolved gap. Changing the answer of a resolved gap reopens it. Every earlier answer and every status change is kept with who and when.
A review finding is resolved only through the existing workspace resolution (the gap shows that resolution); its answer is still recorded here.

Any signed-in user can answer, resolve and reopen (like clarifications today). Approval keeps its reviewer rule.

## Indicators

Per case: green when no gap or every gap is resolved; yellow for an unresolved medium, low or unrated gap; red for an unresolved high or critical
gap. The indicator is independent of approval. `approvalNeedsRenewal` is true when the case is approved in the workspace and an affecting gap
changed after that approval; the approval itself is not changed.

## Required test data

One requirement per distinct data name across the cases (`TD-nnn`, in order of first appearance), with the characteristics, related cases and
requirements, the source the cases suggest, and the gaps that affect those cases. The default status is `unknown`; nothing is inferred. A person
sets `unknown`, `source_needed`, `identified`, `available` or `blocked`, with the actual source and the gap whose answer it relies on. `identified`
and `available` need a source or a gap. Execution planning is not changed by this record.

## Routes (all under the existing session, CSRF, Host and Origin checks; strict bodies)

- `GET /api/review/stories`: eligible stories (a completed, valid run), newest run first, no ADO call.
- `GET /api/stories/:story/runs/:run/review`: gaps, case indicators, test data, counts, problems.
- `GET …/review/audit`.
- `POST …/review/gaps/:gapId/answer` `{expectedRevision, answer}`; `…/resolve` `{expectedRevision, note?}`; `…/reopen` `{expectedRevision, reason}`.
- `POST …/review/test-data/:dataId` `{expectedRevision, status, actualSource?, basisGapId?, note?}`.

Every change needs the expected revision of its file (0 when the file does not exist yet), is written atomically under the run's review lock, and
is audited. Text is cleaned, limited and checked with the existing content checks (credential-like and personal data are refused, by label only).
A damaged or foreign record is refused and left as found.

## Not in R1

The UI, `doctor --artifacts` coverage of `review/`, bulk withdraw and reject (they loop over the existing workspace calls, Stage R4), the
five-column coverage table (R5) and any change to Generate, Execute or Publish.

## Stage R2 (done): story and run selection

`ui-v2/src/areas/Review.tsx` now starts with the story list from `GET /api/review/stories` (story and title, test cases, unresolved gaps, latest
completed run time and status), selects the newest completed run, offers a selector for the other completed runs, names a newer failed or
unfinished run as not reviewable, and shows the run's counts from `GET …/review`. Tests: `ui-v2/e2e/review.spec.ts`. The gaps, test case,
coverage and test data sections follow in R3–R5.

## Stage R3 (done): Current gaps

`ui-v2/src/areas/ReviewGaps.tsx` and a new first tab in `Review.tsx` (the Test cases tab is still the one shown first, see the report). Answer, resolve and
reopen use the R1 routes with the revision check; a stale revision reloads the Review view. Tests: `ui-v2/e2e/review.spec.ts`.

## Stage R4 (done): test cases

Approvals stay in the review workspace (no `approval.json`). R4 adds, in the UI only: gap indicators and affecting gaps per case (`ReviewCaseExtras.tsx`), bulk Approve /
Withdraw / Reject that act on ticked cases only, and the per-case decision history from the workspace audit. The label "Needs decision" is kept for the pending state.
Tests: `ui-v2/e2e/review.spec.ts`, and the bulk test in `ui-v2/e2e/resources.spec.ts` (relabelled for "selected").

## Stage R5 (done): requirement coverage and required test data

Backend: the Review view now carries `coverage` (`deriveCoverage` in `core/review/derive.ts`): one row per target of the stored requirement-to-case map, with the plan's requirement
text or scenario title, the source references, the linked cases as the map records them, whether the pipeline marked the coverage uncertain, and the unresolved gaps that name the
requirement. If the map cannot be read, no rows are shown and the reason is given. UI: `ReviewCoverage.tsx`, `ReviewTestData.tsx`, and the tab order Current gaps, Test cases,
Requirement coverage, Required test data. R6 (integration and regression) is next and needs its own approval.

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
- **Agent use.** `ReviewService.agentContext()` is the one reader of Review answers for AI sessions (see "Review clarifications in AI workflows" below). Nothing rewrites a test case or a requirement.
- **Written once.** The classification is written when a run is first opened, not on every open. A new `CLASSIFIER_VERSION` triggers one re-analysis that only adds: it keeps IDs, links, answers and supplied values, never lowers a flag and never duplicates an entry. A run that already holds supplied values is seeded from the same derivation, so its IDs and values stay valid.
- **Migration.** Schema 1.0 and 1.1 files stay readable. The fields are optional; the file becomes 1.2 on its first classification. Audit action: `gaps-classified` by `gatekeeper`.
- **Limits.** The classification is a wording heuristic: it can miss a data need or link a gap to the wrong requirement, so a link is information, never a gate. Opening Review for the first time writes `gaps.json`.

## review/approved.json: the latest decision of every case

- **What it is.** `pipeline_artifacts/<project>/<story>/<run>/review/approved.json` lists every test case of the run with its latest status: `approved`, `rejected` or `pending`. Only the latest state is kept; there is no history.
- **Mapping.** `rejected` is an excluded case (the existing Reject action), `approved` is a case with a current approval that is still Approved, Published or PublicationFailed, and everything else is `pending`. Editing an approved case withdraws its approval, so it returns to `pending`.
- **A mirror, not an authority.** The workspace (`workspace.json`, its approvals and its audit chain) stays the only source of truth, and nothing reads this file. Approval, Execute and Publish are unchanged.
- **Updated.** `WorkspaceService.save()` (the one place every decision change goes through) rewrites it atomically after the workspace and its audit entry are saved. If that write fails, the decision is still saved; the next change, or the next Review open, repairs the file.
- **Initialised.** Opening a run's Review calls `syncDecisions()`, which derives the file from the existing approval records under the workspace lock and writes only when it differs. A run with no workspace yet lists every case as `pending` (written only if the file is missing).

## Requirement coverage: related gaps and what remains

- **Two independent statuses.** A gap is Open or Answered. A requirement is Covered, Not confirmed or Uncovered. Answering a gap never changes the coverage status; the status changes only when the stored traceability evidence does. Both are labelled in the UI ("Gap: Open", "Coverage status").
- **Related gaps.** For a requirement that is Not confirmed or Uncovered, the row lists its gaps. A gap is related when it names the requirement, affects a linked test case, or cites the same work item, field and section (or comment) as the requirement. Publication-only duplicate findings are left out. Each gap has a short explanation built from a template (relation and gap kind); a gap that test data resolves says it concerns running the cases, not how they map.
- **What remains.** The row lists the stored conditions that keep it from Covered: no case cites its own source section exactly (with what the cases cite instead), the pipeline's claim says uncovered, the independent review says uncovered, or a linked case depends on an unconfirmed assumption or is blocked. When a related gap has been answered, the row says "Answered — status unchanged because …" with those reasons.
- **Re-evaluation.** It is derived on every view from the stored map, the gap snapshot and the saved answers; nothing is persisted and the stored requirement map is never rewritten (it is hashed pipeline output; refreshing it means regenerating the run). The answer response already carries the re-evaluated coverage. Answers never edit a test case or a requirement.
- **Navigation.** Each GAP ID is a button that opens Required Test Data, opens Agent Context & Clarifications, scrolls to the gap's card and highlights it. A gap that test data resolves goes to its data item instead.

## Assumptions answered from Requirement coverage (owner-approved 2026-12-14)

Mock-tested only (synthetic runs, the e2e fixture server); no live Azure DevOps write was made.

- **Where.** Review → Requirement coverage. Each analysis assumption (`GAP-A-nn`) is shown under every requirement row whose linked test cases depend on it, in the Description cell under "Assumptions affecting associated test cases". The association is inferred through the cases: the cases the gap names (`affectedCaseIds`) plus the cases whose current content the backend matched to it (`cases[].assumptions[].gapId`). It never claims the requirement raised the assumption, and `relatedTargetIds` is not changed. Covered rows show their assumptions too.
- **Unlinked assumptions.** An assumption that reaches no row (no case depends on it, or its cases are linked to no requirement) is listed below the table under "Assumptions not linked to a requirement", with the same controls. The section is hidden when there are none.
- **Answer, edit, clear.** `AssumptionAnswer.tsx` shows the gap ID, the original assumption text, Answered or Unanswered, and the answer with its author and time. Unanswered: a textarea, a character count (1–1000; empty, whitespace-only and longer answers cannot be saved) and Save answer. Answered: Edit answer and Clear answer; clearing needs a second, explicit Confirm clear. Answers use the existing `POST …/review/gaps/:gapId/answer`. Clearing uses the new `DELETE …/review/gaps/:gapId/answer` with the strict body `{ expectedRevision }`: same session, CSRF, Origin, Host, story and run scope and revision check; the current answer moves to `answerHistory`, the gap becomes `open`, the status history notes "The answer was cleared." and the audit records `gap-answer-cleared` (never the answer text). A gap without an answer is refused (409). Replacing an answer is unchanged (the earlier answer is kept in the history).
- **One shared state.** Every instance of a gap reads the Review page's one `ReviewView`; a save, edit or clear replaces it with the view the route returns, so every row, the unlinked list and every case warning update at once without a page reload. A stale revision (409 `stale`) shows an error in the control, reloads the view and keeps the person's unsaved text; a newer answer is never overwritten unseen. The selected test case is kept when switching between Test cases and Requirement coverage.
- **Case warnings (display only).** `ReviewView.cases[].assumptions` (`{ text, gapId, answered }`, derived on every read from the case's current workspace content, or the generated case before a workspace exists, and the gap records; never stored) drives the Test cases warning. It lists only outstanding dependencies: unanswered matched ones (with "Answer under Requirement coverage", which opens the section, scrolls to the first row that shows the gap, or the unlinked list, and focuses its answer) and dependencies that match no analysis assumption ("No matching analysis assumption. Cannot be answered here."). With nothing outstanding the warning is hidden. Matching is the existing rule (lower-case, collapsed whitespace, exact) in one function, `sameAssumption`/`assumptionNotes` in `core/review/derive.ts`, after any link a person made (see "Case assumptions and links" below); nothing is fuzzy-matched or invented, and when two assumptions have the same words the first is used.
- **Unchanged.** `assumptionDependencies`, case content, revisions, content hashes, approvals, review state, requirement mappings and the coverage classification (`statusUnchangedBecause` behaves as before). There is no approval gate on unanswered assumptions. Answers never regenerate or repair a case by themselves; AI sessions receive them only as described in "Review clarifications in AI workflows" below.
- **Azure DevOps publication.** A new case's `System.Description` now ends its case sections with "Assumptions and clarifications": each of the case's own dependencies as written, then its answer, "Unanswered." or "No matching analysis assumption." (`assumptionsHtml`, `core/publish/adoFormat.ts`). Only that case's dependencies are written; a case without dependencies gets no such section and its description is byte-identical to before. Extend still replaces only the steps and reuse writes no content, so neither carries answers. An answer that contains a local `TC-nnn` reference is treated like such a reference in case text (`local-reference`): a blocker under the standard publication policy, a warning under the simplified (V2) policy (`core/publish/policy.ts`). The V2 Publish preview shows such a description as text ("Description as it will be written").
- **Preview staleness.** A plan records `assumptionsSha256` for each new case with dependencies (the dependencies, their matched assumptions and the answers it writes; absent on other cases and on older plans, which are therefore unchanged). Apply refuses the plan as `stale` when the current Review answers differ, under every publication policy (it is an integrity check of the approved payload, like the case revision check), so a person creates and approves a new preview; the stored plan and its approval are never rewritten. Test case approval and publication approval stay separate: an answer never withdraws a case approval.
- **Previously published cases.** Answering is a local Review change. Nothing is written to Azure DevOps, no registry entry or link changes, and nothing is republished; a published case changes only through a later, explicitly approved publication that writes its description.
- **Exports.** The import profile (`export.csv?profile=import`, V2 Test cases → Export) writes the same section in its Description column; its summary uses the same answers and leaves a case out (with the reason) when an answer contains a local case reference. The original export has no description column and is unchanged. The consolidated QA report lists each case's assumptions with "(Answer: …)" in its existing Assumptions section; if the Review record cannot be read, the report is still produced, lists the assumptions as written and names the problem. Historical exports and reports are never rewritten.
- **Reading answers.** `ReviewService.assumptionGaps()` (read only; writes nothing and decrypts no test data value) is the only reader for publication, export and the report (`core/publish/assumptions.ts`). If the Review record cannot be read, publication blocks the affected case (`assumption-answers`) rather than writing a description without its answers.
- **Limits.** Matching is by exact words or a person's link, so a reworded dependency becomes a case assumption until someone links it. V1 shows assumption dependencies as before (no answers). Tests: `review.test.ts`, `server.test.ts`, `publish.test.ts`, `report.test.ts` and `ui-v2/e2e/review.spec.ts` (run `20251231T000000Z-dddddd` of the e2e fixture).

### Case assumptions and links (2026-12-14)

- **Why assumptions looked standalone.** Review links a case to an analysis assumption only when the case's `assumptionDependencies` entry repeats the assumption's text (lower-case, collapsed whitespace, exact). Generation paraphrased them (story 177707, run `20261214T063411Z-130802`: none of the five case dependencies repeated one of the five analysis assumptions word for word), so every `GAP-A` had no affected case and appeared under "not linked to a requirement", and every case dependency was "No matching analysis assumption".
- **Case assumptions (`GAP-D-nn`).** Every distinct case dependency that repeats no analysis assumption is now an answerable assumption gap of its own (kind `assumption`, origin `test_generation`, classification `case-assumption`, affected cases = the cases with that wording). It is shown under its cases' requirements, labelled "Case assumption: raised by the test cases, not in the requirement analysis", and published, exported and reported like an analysis assumption. `CLASSIFIER_VERSION` is 2: an already classified run gets its case assumptions added the next time its Review is opened (the merge only adds; IDs, answers, links and supplied values are kept).
- **Links made by a person.** In Test cases, each outstanding dependency has "Link to an assumption" (analysis assumptions first). The link (`POST …/review/assumption-links` `{ expectedRevision, localCaseId, dependency, gapId }`) takes precedence over the words: the dependency is then answered, shown under the requirements and published with that assumption. "Remove link" (in the case warning, or on the assumption under Requirement coverage, which lists "TC-nnn relies on it as …") is `DELETE …/review/assumption-links` `{ expectedRevision, localCaseId, dependency }`. Links are stored in `review/gaps.json` (`assumptionLinks`, schema 1.3) with who and when, and audited (`assumption-linked`, `assumption-unlinked`). Only assumption gaps of the run and dependencies the case currently has can be linked. Nothing is matched automatically and no AI is used.
- **Coverage placement** follows each case's resolved dependencies (a link first, then the same words). A case assumption that no case resolves to any more (every case was linked elsewhere) is not shown; it stays in the record.
- **Publication staleness** covers links too: the hash binds each dependency's resolved assumption and answer, so a link added or removed after a preview makes it stale.
- **Generation.** `gatekeeper-generate` now asks for an analysis assumption's exact text when a case relies on it, and the design validator warns (`assumptionDependencies[i]`) when a dependency repeats no analysis assumption word for word. Runs generated before this keep their wording; link their dependencies in Review.

## Review clarifications in AI workflows (owner-approved 2026-12-15)

Mock-tested only (scripted Claude, synthetic runs, the e2e fixture server); no live session, Azure DevOps write or execution was made.

- **One reader.** `ReviewService.agentContext(story, run)` (`core/review/clarifications.ts`) returns every gap with a current answer: its original wording and the answer apart, its kind, where it was raised, `testData` (the answer text of a test data gap; a supplied value is never included), its requirement IDs and the cases it concerns, resolved exactly as Review shows them (a person's link first, then the same words; other gaps by the cases they name). A case assumption (`GAP-D`) that no case resolves to any more was superseded by a link and is left out, so it never competes with the linked answer. A gap with no case is `general`. No person, no time. The `digest` covers content only, so an answer changed back gives the same digest. Read only. V1 workspace clarifications (CL-nnn) are not included.
- **Projection.** `projectClarifications(ctx, caseIds)` keeps the items of those cases (with only those associations) and every general item; another case's answer never reaches a plan.
- **Generation (explicit, off by default).** V2 Generate offers "Review answers" when the story has completed runs: "Don't use earlier answers" (default) or one run. The choice is `clarificationsFrom` on `POST /api/jobs/generate` (validated before the job is queued: a completed, usable run of the same story) and is recorded in `run.json` (`request.clarificationsFrom`) and the pipeline view. The fetch stage reads the context once and freezes it in its output (`clarifications`); the plan, design, repair and independent review sessions receive it as `REVIEW_CLARIFICATIONS` (rules: data from a person, never evidence or coverage, case IDs belong to the earlier run, copy an answered assumption's original wording exactly, report contradictions). Retries never read it again. The source run is never changed. Without a choice, prompts and the fetch output are unchanged. `GET …/review/clarifications` gives the count and gaps for the selector.
- **Additional review.** "Run additional review" gives the session the run's current answers (read once at its start; case IDs are this run's) and records `reviewClarifications { digest, gapIds }` in `reviews/ARn.json`.
- **Execution story (V2 Execute).** Creating a story freezes the projection for its approved cases; the consolidation session receives it, and it is written once in `story_context.json` beside `execution_plan.json` (whose five fields are unchanged), together with the hashes of the project knowledge files the sessions receive (see `projects/sm1/knowledge/README.md`). The story run, Save Plan (planner) and Execute (generator) sessions receive that frozen copy. `read()` reports `clarifications.status` and `knowledge`; when Review answers that apply change (or apply to a story made without them), or a knowledge file changes, the story is stale: Save Plan, Execute and the story run are refused with the changed gap IDs or files, and Execute shows the reason. A damaged record is stale, never repaired. Create the story again.
- **Run-level Playwright plan (API only).** The planner receives the projection for the planned cases and the state binds `clarifications { digest, items[{gapId, sha256}] }` (never the text). Approval, generation and every run (through the generator preflight) are refused when it no longer matches; the generator receives the verified current context. `GET …/execute` reports the status. A state written before this has no binding and is stale only when an answered clarification applies.
- **Not included.** The V1 guided execution (planner and engine) is unchanged.
