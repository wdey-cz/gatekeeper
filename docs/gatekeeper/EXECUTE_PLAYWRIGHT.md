# Playwright Tests workflow (GateKeeper V2, Execute)

Owner-approved staged development. This record covers **Stages E1 and E2**. E3 and E4 each need their own approval.

## Decisions (owner-approved)

1. The workflow is added beside the existing Execute steps (milestone 4B planning, run and report), which are unchanged.
2. The planner will use the existing guarded, read-only browser profile.
3. The AI receives test data names, descriptions and supplied status only. Never values or secrets.
4. The generator will be tool-less: it writes Playwright specs from the approved plan and does not run or verify them. It follows the repository's existing conventions and page objects.
5. `plan.md` exists only while a plan is approved. An edit invalidates the approval and removes it. Revisions are immutable history.
6. Environments are Devtest and QAstage only.

## Storage

Everything lives under `<artifactRoot>/<story>/<run>/execute/` (that is `pipeline_artifacts/<project>/<story_id>/<run_id>/execute/`). There is no other root, database or project-level folder. The run's own files, `review/`, `workspaces/` and `executions/` are never touched.

| Path | Purpose | Stage |
|---|---|---|
| `state.json` | the only mutable index (status, plan revision, approved revision and hash, bound case revisions, data digest, latest generation) | E2 writes |
| `revisions/plan-rNNNN.md` | write-once plan history | E2 |
| `plan.md` | copy of the approved revision; removed when approval is invalidated | E3 |
| `planner/P001.json` … | sanitized record of each planner attempt (stages, counts, timings; no prompts, page content or values) | E2 |
| `generated/G001/` | generator output and `manifest.json` | E4 |
| `audit.jsonl` | hash-chained audit | E2 |

## Stage E1 (read model and UI shell)

- `core/execute/schema.ts`: the `state.json` schema (strict, version 1.0). It holds no value, secret or prompt.
- `core/execute/store.ts`: `ExecuteStore`, a **read-only** reader. The directory is resolved like the other per-run stores (`within(artifactRoot, story, run, 'execute')` after `assertStoryId` and `assertRunId`). A damaged, foreign or unknown-field record is refused with 409 and never repaired.
- `ReviewService.executeInputs`: every case with its review decision (from the review workspace, the approval authority; `approved.json` is not read), and the required test data as name, descriptions, kind, status and cases. No value leaves it.
- `GET /api/stories/:storyId/runs/:runId/execute`: combines the two. It writes nothing, creates no folder and takes no lock.
- UI: a collapsible "Playwright tests" section at the end of Execute (Test cases, Test data) and a **disabled** "Plan Execution" button.

### Lock helper (verified, not used in E1)

`withLock(dir, fn)` creates `dir` if missing and takes the lock by creating a **directory** `<dir>/.lock`, removed afterwards. A lock older than ten minutes is treated as abandoned. It waits up to about 5 seconds. So the lock lives inside the folder it protects, and calling it creates that folder. Reads must therefore not call it. Later write stages will use `withLock` on the `execute/` folder, as Review does for `review/`.

### `doctor --artifacts`

Not modified. E1 writes nothing, so no `execute/` folder exists yet. Whether the inspector reports an `execute/` folder as unknown has not been checked against a real folder: that will be checked when E2 first writes one, and the inspector will not be changed without the owner's approval.

## Stage E2 (planner job with real progress)

**Flow** (`core/execute/service.ts`, `PlaywrightPlanService`; one Workspace job of kind `playwright-plan`, one Claude job at a time):

1. Collect the approved cases (review workspace decisions) and the test data **names, descriptions and supplied status**. A value, a secret or the cases' own test data values never reach the session: the cases are sent without their `testData`.
2. Lock the environment's Edge profile, start the pinned Playwright MCP server (the existing `lockProfile`, `startBrowserServer`, `McpHttpClient`).
3. Sign-in checkpoint (`waitForApplication`, unchanged). A person completes SSO in the visible window. Gatekeeper enters **nothing**: the SSO e-mail pre-fill is switched off for this workflow, and no password or MFA is ever automated. The wait is resumable: if it times out, only that attempt fails; running Plan Execution again reuses the profile's session. Reopening Execute while an attempt waits follows the same job.
4. One discovery session (`runBrowserSession`, browser tool profile): only the read-only discovery tools behind the browser guard (navigate, snapshot to depth 4, non-data-changing clicks, hover, wait, tabs, console and network overview). Typing, forms, selects, uploads, screenshots and scripts are withheld. Session stage `PlaywrightPlanning` (reporting only).
5. The structured output is validated (strict schema; exactly the approved cases, no extras or duplicates; step order; a known application; credential and personal-data labels refused) before anything is stored.
6. The backend renders the plan text itself, deterministically, and saves it as write-once `revisions/plan-rNNNN.md`. The session writes no file.

**Cleanup.** The client, the server, the profile lock and the temporary output are released in a `finally` on success, failure and cancellation.

**Records.** `planner/PNNN.json` is sanitized: real backend steps with times, sign-in result, session counts (tool names and counts, errors, guard refusals, cost), planned cases, revision and hash, a short failure, and validation issue texts. It holds no prompt, no page content, no value, no raw planner output and no absolute path; messages pass `safeMessage`. `planner/PNNN-session/` holds the guard policy and guard log of the browser session (the policy file contains the local log path, as in execution). `state.json` becomes `draft` on success; after a failed or cancelled attempt it returns to `draft` when a revision exists and to `failed` otherwise. A failed attempt never touches an earlier revision, and a revision number is never reused. An attempt left `running` by a stopped process is marked `interrupted` when the next attempt starts.

**Progress.** The job's stage text carries the step it reached ("Playwright plan n/6: …"). The UI shows the bar as the count of finished backend steps, the job's state, elapsed time, and the Claude session's real tool-call events (count, last tool, per-tool counts). The agent's own exploration has no percentage and none is shown.

**Routes.** `GET …/execute` (adds environments, attempts, revisions and the latest draft text) and `POST …/execute/plan` (strict body `{ environment }`; refused before queuing when no case is approved or the environment is not an allowed one). Both sit under the `execution-plan` capability.

**Not in E2.** No `plan.md`, no editing or approval of a plan (added in E3), no generator (E4), no test execution.

## Stage E3 (edit, approve, revoke; `plan.md`)

**Who.** Any authenticated Workspace user may edit, approve or revoke. There is no reviewer list and no `SM1_AUTHORIZED_REVIEWERS` check here. The identity recorded is the Workspace session's actor, never a value from the request (a request body with an `actor` or `approvedBy` field is refused). The person also types their name: it is an acknowledgement only, required (1–200 characters), and is stored beside the identity.

**Edit.** Saves the text as a new write-once revision (`revisions/plan-rNNNN.md`) and returns the plan to `draft`. Earlier revisions are never changed and numbers are never reused. The text must be non-empty, at most 200,000 characters, without control characters, must still name every planned case, and passes the same content checks as planner output (credential, e-mail and similar labels; nothing is echoed). Editing is refused while a planner attempt is running.

**Approve.** Binds the newest revision and its SHA-256, and only if the approved cases (revision and content hash) are still the ones the plan was made for. `plan.md` is written atomically (temporary file, then rename) as a copy of that revision, then `state.json` records `approved` (`planRevision`, `planSha256`, `approvedBy`, `acknowledgedName`, `approvedAt`). If the state cannot be written, `plan.md` is removed again.

**Revoke, and an edit of an approved plan.** Both remove `plan.md` (only that file) and return to `draft` with `approved: null`. Revisions stay. Planning again is refused while a plan is approved: revoke first.

**Concurrency.** Every call states the state `revision` it was based on; a change since then is a 409. Calls run under the folder lock.

**Audit.** `plan-edited` (with `approvalEnded`), `plan-approved` and `plan-approval-revoked`, each with actor, revision and hash, in the existing hash chain.

**Read view.** An approved plan whose `plan.md` is missing or differs from the approved hash, or a `plan.md` that exists for an unapproved plan, is reported in `problems` and never repaired.

**Routes.** `PUT …/execute/plan` `{ expectedRevision, markdown }`, `POST …/execute/approve` `{ expectedRevision, planRevision, typedName }`, `POST …/execute/revoke` `{ expectedRevision, typedName }`. Strict bodies, session, CSRF, Host and Origin checks as for every state-changing route.

**UI.** Edit plan, Save as new revision, Approve plan and Revoke approval, with an explicit confirmation that asks for the person's name.

**Not in E3.** No generator (E4), no test execution, no ADO writes, no change to `doctor --artifacts` (it does not inspect `execute/`), no change to the existing Execute workflow.

## Stage E4 (Generate Tests)

**What it does.** From the approved plan and the approved cases, one tool-less Claude session (skill `gatekeeper-playwright-generate`, session stage `PlaywrightGeneration`) writes Playwright TypeScript specifications as text and returns them with a structured test-to-case mapping. Specifications are stored under `pipeline_artifacts/<project>/<story>/<run>/execute/generated/G001/`. **Nothing is executed, verified or copied into the repository's Playwright `testDir`**, and nothing is written to Azure DevOps.

**Verified first.** Before any session: the plan is `approved`; `plan.md`, the approved revision file and the approval record agree on one SHA-256; and the approved cases (revision and content hash) are exactly those bound to the plan. A difference refuses the request (409) and starts no session.

**What the generator receives.** The approved plan text, the approved cases, test data names, descriptions and supplied status (never a value), the environment variable each test reads, the existing Page Object classes and methods (names only, no hosts), project context and application knowledge. No tools, no files, no ADO, no browser.

**What it returns (untrusted).** `files` (path, content), `tests` (file, exact title, `caseIds`, `dataNames`) and `notes`. A test may list zero, one or several case IDs, and a case may be covered by several tests.

**Validation before anything is stored** (`validateGeneration`, pure):
- Every case ID is an approved case of this plan; every test names a file that was returned and a title that is in that file; plan revision and hash match.
- Paths: lowercase, at most four segments, `.spec.ts`, unique, within 30 files, 60,000 characters each and 400,000 in total.
- Imports: only `@playwright/test` and the existing Page Objects and the `Actions` helper (resolved path must be in the inventory). No dynamic loading, no other module, no file or process access, no `eval`.
- Environment: only `process.env.NAME` for names on the allowlist: `ENV`, `PASSWORD`, `ORION_VALID_PASSWORD`, `SSO_EMAIL` (the repository's existing authentication convention), `GK_TESTDATA_<NAME>` for the run's data items and `GK_URL_<APPLICATION>` for application addresses. No URL literal. The content checks for credentials and personal data run on the code (environment reads removed first).
- Quality: test titles are plain string literals and unique per file; no `only`, `skip`, `fixme`, `fail`, `waitForTimeout` or `pause`.
- At least one test must cover an approved case.

**Mapping.** Only the structured `caseIds` are used: never a file name, title or order. Tests found in a file but not declared are kept with `declared: false` and no case. The manifest records `mapped` (case, title from the approved case, test IDs), `unmappedCases` (approved cases with no generated test: not covered) and `unmappedTests` (generated tests with no approved case).

**Atomic and never overwritten.** Files and `manifest.json` are written into a staging folder, which is renamed to `G001` as one step. A failure, cancellation or a plan changed while generating removes the staging folder and stores nothing; a failed attempt is recorded only as an audit entry. IDs count every generation folder, so a later generation is `G002` and earlier ones are never touched. A generation whose manifest or file hashes no longer match, or that holds unlisted files, is shown as invalid and is never repaired or used.

**Test data and secrets.** Generated code never contains a value, password, e-mail address or URL. Test data values stay in the Review store; specs read them from environment variables named by the backend when they are eventually run. How those variables are populated is not part of E4.

**Routes.** `POST …/execute/generate` (strict empty body; refused with 409 unless the plan is approved and verified) and `GET …/execute` (adds `generations` with files, tests and mapping, metadata only). A job of kind `playwright-generate` reports five real steps (`Playwright generate n/5`).

**UI.** Generate Tests (enabled for an approved plan), job progress, and per generation the files and a collapsible "Test Case ↔ Playwright Test Mapping" with one row per approved case (tests and spec paths), approved cases with no generated test, and generated tests with no approved case.

**Not in E4.** No execution, no healing, no copy into `src/features` or any Playwright `testDir`, no ADO writes, no change to `doctor --artifacts`, the existing execution engine or V1.

## Stage E5: Playwright execution

Runs one stored, validated generation and stores the results under the same run: `execute/runs/X001/` (`run.json`, `results.json`, `evidence/`, `logs/runner.log`, and the kept `workspace/`). Execution is separate from generation. **No healing**: specs run exactly as stored, and a failure is reported, never repaired.

**Start.** The person selects a generation, sees the data each test needs, and confirms: the environment is named, the tests may create or change synthetic data, and they type their name. The name is an acknowledgement; the actor comes from the Workspace session. The run records `startedBy`, the acknowledged name and the acknowledgement. `POST …/execute/run` has a strict body (`generationId`, `typedName`, `acknowledgeWrites: true`) and is refused with 409 unless the plan is still approved and the plan.md hash, the generation manifest, its file hashes and the approved case hashes all verify.

**Seven steps** (`Playwright run n/7`): verify; collect test data; prepare the workspace; sign-in check; run; collect results; save.

**Test data.** Values are decrypted in memory (`ReviewService.executionValues`, read-only) only for names a test declares, and only for items that apply to its cases. They go only into the runner's environment as `GK_TESTDATA_<NAME>`. A test whose data is missing, unreadable, ambiguous or not for its cases is Blocked and skipped; if no test can run there is no workspace, sign-in or runner. Values of four or more characters are scrubbed from errors and logs, and results are refused (`data-in-results`) if one still appears. Values never reach disk, prompts or results.

**Isolated workspace.** Specs are copied byte for byte except their imports (`@playwright/test` goes to the shim; relative imports go to copies of existing modules under `src/pages` and `src/support/helpers` only). Any other package or module refuses the whole preparation. Nothing is written to the repository or its Playwright `testDir`.

**Edge and sign-in.** Edge only, Devtest or QAstage only, with the environment's existing persistent profile and profile lock held for the whole run. Sign-in uses the existing checkpoint: a person completes SSO in the visible browser. The MCP server is stopped before the runner starts. No `storageState` is exported, and no credential is read.

**Network guard.** The shim aborts active requests (document, XHR, fetch, ping, other) to hosts outside the environment's approved hosts. Passive subresources from other hosts (images, fonts, styles, scripts, media) are allowed and recorded as hosts only; WebSocket is not guarded. This is narrower than "abort every request" so pages that load CDN assets keep working.

**Runner environment.** The `playwright-test` profile of `buildPlaywrightTestEnv` inherits only the operating-system allowlist and accepts only exact `GK_TESTDATA_*`, `GK_URL_*` and four control names. `PASSWORD`, `ORION_VALID_PASSWORD` and `SSO_EMAIL` are not passed.

**Results.** A case is Failed if any mapped test failed or timed out, Passed only if every mapped test passed, otherwise Blocked; an approved case with no generated test is `NoGeneratedTest`, never a pass. A missing report, a timeout or a runner error is a failed run with no `results.json`. A cancelled run also writes none. Screenshots (final, and on failure) are checked as PNG, bounded, and served only when the verified `results.json` lists them and their hash matches (`GET …/runs/:xid/evidence/:file`). A run left `running` is closed as `interrupted` at the next start. Runs are never overwritten (X001, X002, …).

**Not verified live.** Edge with a persistent Playwright context keeping SSO sessions, and the result of real Devtest runs. Tests use a fake runner; one test loads the real Playwright with `test --list` (no browser).

**Not in E5.** No healing, no ADO writes, no change to V1, the existing execution engine or `doctor --artifacts`.

## Not in E1

No planner, no AI call, no browser, no writes, no approval, no generator. The Plan Execution button does nothing.
