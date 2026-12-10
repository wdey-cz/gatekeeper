# Milestone R.8A: Contributor Execution Design integration assessment

Date: 2026-12-09. Analysis only: no source, UI, skill, dependency, artifact or Git state was changed. The contributor's code was not executed.

Contributor: **ssrivastava-cz** (GitHub), pull request #1 "Added Execution Design module" in `wdey-cz/playwright-test-automation`. This document refers to the contribution as "the PR".

## 1. Executive summary

The PR adds a read-only **Execution Design** Workspace tab to an older copy of the codebase (Milestone 3C, before execution planning existed). The tab has three parts:

- its own story selector;
- a backend lookup that scans the selected story folder for `publication-results.json` and shows the suite ID, suite path and publication ID of the lexically newest file;
- a list of **Test Resources** rows (type "Knowledge" or "Existing Test Suite" plus a URL) that exist only in React state.

The diff contains no execution optimization, planning, resource retrieval, persistence or ingestion. The PR description ("Creates optimized execution plan to run for playwright") is not supported by the code.

**Main findings:**

1. **Most of the implemented behavior already exists in current Gatekeeper, in a stronger form.**
   - Story selection: `GET /api/stories` and the global story/run context.
   - Publication listing with run, status and suite: `listPublications` and `GET /api/stories/:id/publications`, shown in the Publish and Results tabs.
   - Per-case ADO identity for the selected generation run: `ExecutionPlanService.context()` and `adoMapping()`, from the registry. The Execute tab already shows the test case, test points and suite for every approved case.
2. **The suite-selection algorithm is unsafe to adopt.** It is not scoped to the generation run. It ignores publication status, schema, story identity and destination plan. It treats "lexically greatest path" as "newest".
   - For story 203219 it would always show publication `P20261204T121722Z-c2572d` (run `a538a1`), including when the Workspace has run `ff5c84` selected. Run `ff5c84` has no applied publication.
3. **The PR cannot be merged or cherry-picked onto the current tree.**
   - It adds logic under `src/sm1/`, which is now shims only (R.5).
   - Its test file would belong to no test suite, so `compat.test.ts` would fail.
   - Its `App.tsx` and `app.ts` hunks target code that has since been replaced.
4. **The Test Resources idea is valuable but unbuilt.** It needs a lifecycle and security design first. Arbitrary URLs must not become network access, and resource content must never be able to relax execution safeguards.

**Recommendation.** Keep the contribution's intent and reimplement only a small part of it:

- **R.8B-A** adds a read-only "recorded publication provenance" section to the existing **Execute** tab. It is scoped to the globally selected story and run, built on the existing publication readers and schema, and labelled as recorded rather than live-verified. There is no new tab, no new scanner and no second planner.
- **R.8B-B** (resource ingestion) is a separate decision for the owner (see sections 11, 16 and 17).

## 2. Verified PR metadata

I retrieved this read-only from the public GitHub REST API on 2026-12-09 (see section 18).

| Field | Instruction | Verified |
|---|---|---|
| Number | 1 | 1 |
| Title | Added Execution Design module | "Added Execution Design module " (trailing space) |
| Contributor | ssrivastava-cz | ssrivastava-cz (association: COLLABORATOR) |
| Base branch | main | main |
| Head branch | feature/executor-integration | feature/executor-integration (same repository, not a fork) |
| Commit | 0219aee | 0219aee6a7118ce7c46793b1c8b9a77d2ddae795 |
| Commit message | Added UI support | "Added UI support" |
| Changed files | 6 | 6 (+285 / −2) |

Other observations:

- **State:** open, not draft, not merged, `mergeable_state: clean` against its own base.
- **Dates:** created 2026-12-08T16:25:02Z; updated at the same time.
- **Activity:** one commit, 0 comments, 0 review comments.
- **Description:** "Creates optimized execution plan to run for playwright ".
- **Signature:** the commit is authored by ssrivastava-cz on 2026-12-08T08:35:26Z and is unsigned (`verified: false`).

The PR had not changed from what the instruction describes at the time of retrieval.

## 3. Full commit SHA and base identity

| Item | Value |
|---|---|
| Head commit | `0219aee6a7118ce7c46793b1c8b9a77d2ddae795` |
| Base commit (PR base and merge base) | `970d0798c855e38d5912b026dd95cdc606214413`, "Initial commit - Playwright test automation", 2026-12-07T09:16:34Z |
| `main` head at retrieval | `970d0798…` (unchanged since the PR was opened) |
| Compare `main...feature/executor-integration` | ahead 1, behind 0, 6 files |

**Base milestone, inferred from content.** The local working folder is not a Git repository, so the base could not be compared against local history. I inferred its milestone from content instead:

- The base `package.json` (package `playwright-test-automation` 1.0.0) has only the `sm1`, `sm1:analyze`, `sm1:generate`, `sm1:workspace`, `sm1:publish`, `sm1:test`, `sm1:ui*` scripts. There is no `sm1:browser-check`, `sm1:execute` or `gatekeeper`.
- The base `src/sm1/server/app.ts` (493 lines) has publication routes but no execution routes.
- The base `App.tsx` imports `ExecuteTab` from `./tabs/FutureTabs` (a placeholder).

So the base is the **Milestone 3C** codebase (publication plus Workspace), before 4A, 4B.1, 4B.2 and R.0–R.7B.6. This is consistent with "approximately the completion of the publication milestone". Differences between that base and current Gatekeeper are ordinary history and are **not** attributed to the contributor; only the six-file diff is.

## 4. Actual changed-file inventory

| File | Status | +/− | Content |
|---|---|---|---|
| `src/sm1/server/executionDesign.ts` | added | +102 | `RESULTS_FILE`, limits, Zod `Results` schema, `SuiteLookup` type, `isInside`, `findResultFiles`, `lookupSuite`, `executionDesignRouter` |
| `src/sm1/server/app.ts` | modified | +3 | imports the router; `api.use('/execution-design', executionDesignRouter(config.artifactRoot))` before the API 404 |
| `src/sm1/server/__tests__/executionDesign.test.ts` | added | +81 | 5 `node:test` tests of `lookupSuite` |
| `ui/src/App.tsx` | modified | +4/−2 | adds the tab between Publish and Execute; exempts it from the "open a story first" hint |
| `ui/src/styles.css` | modified | +9 | `.resources*` layout rules using `--line` and `--ink` |
| `ui/src/tabs/ExecutionDesignTab.tsx` | added | +86 | the tab: story selector, suite result, Test Resources rows |

No dependency, skill, schema, policy, configuration or documentation file is changed. There are no UI (Playwright) tests.

## 5. Contributor feature inventory

### F1. Execution Design tab
- **Behavior.** A new tab, "Execution Design", is available even when no story is open.
- **Implementation.** `App.tsx` `TABS` entry and render switch; `ExecutionDesignTab()`.
- **Dependencies.** Frontend: `get`, `useLoad`, `Section`, `KV`, `Notice`, `Empty`, `ErrorBox`, `Spinner` (all still exist). Backend: F2 and F3.
- **Persistence.** None.
- **Limitations.** It ignores the global story and run selection.

### F2. Artifact (story) folder selection
- **Behavior.** A `<select>` lists numeric story folders under the artifact root. Changing it resets the resources.
- **Implementation.** `GET /api/execution-design/artifacts`, which returns `listStories(artifactRoot).map(storyId => ({ storyId }))`.
- **Data flow.** Artifact root directory listing → JSON → select options.
- **Security.** Read-only. It inherits the session guard and, in current Gatekeeper, would inherit the project-mismatch check if mounted on `api`. No capability check.
- **Limitations.** A duplicate of `GET /api/stories`, which also returns run counts and the latest run.

### F3. Publication-result suite lookup
- **Behavior.** It shows "Test Suite ID", "Suite path", "Publication", "Source file", and a notice when more than one results file exists ("the newest is shown").
- **Implementation.** `GET /api/execution-design/artifacts/:storyId/suite` → `lookupSuite(artifactRoot, storyId)`:
  1. checks the story ID with the regex `^\d{1,10}$` and `assertStoryId`;
  2. resolves the folder with `within(root, storyId)`, then `realpathSync` of the root and folder plus `isInside`;
  3. walks the whole story folder recursively (depth ≤ 6, ≤ 5000 entries, skipping `Dirent.isSymbolicLink()`) for files named `publication-results.json`;
  4. sorts the relative paths in descending `localeCompare` order and takes the first;
  5. refuses files over 1 MiB, parses the JSON and validates only `suite.id` (a positive integer), optional `suite.path` and optional `publicationId`;
  6. returns `found`, `not-found` or `invalid`.
- **Persistence.** None.
- **Security.** See section 12.
- **Limitations.** See section 10.

### F4. Test Resources rows
- **Behavior.** These appear only when F3 returns `found`. Each row has a type select ("Knowledge" with placeholder "Enter document URL", or "Existing Test Suite" with "Enter test suite URL"), an `<input type="url" maxLength=2000>`, and a +/× button.
- **Implementation.** `useState<Resource[]>` and `useRef` keys.
- **Data flow.** None: the code comment says "nothing is sent to the backend or fetched yet".
- **Persistence.** None; the rows are lost when the selection changes or the page reloads.
- **Classification.** UI scaffolding only.

### F5. Styles
Nine `.resources*` rules. They use the existing short tokens, so they would follow the Cozeva Green mapping.

### F6. Tests
Five unit tests of `lookupSuite` (see section 13).

## 6. Implemented versus proposed functionality

| Category | Items |
|---|---|
| Implemented (works end to end) | Story folder list (F2); latest-results suite lookup and display (F3); tab navigation (F1) |
| UI scaffolding (no behavior behind it) | Test Resources rows (F4); their styles (F5) |
| Intended future functionality (stated or implied, absent from the code) | Fetching and parsing resources ("Not fetched or parsed yet"); an "optimized execution plan" (PR description); using resources in Playwright execution |
| Already existing in Gatekeeper | Story listing; publication listing with run, status and suite; per-case ADO mapping for the selected run; the execution planner and its knowledge inputs (section 7) |

The preliminary assessment in the instruction is **confirmed**, with one correction. The two endpoints are not merely "read-only lookups": the suite lookup returns a suite from **any** generation run of the story, and it does not show that run, because the response has no `generationRunId`.

## 7. Existing Gatekeeper overlap

| Contributor element | Current equivalent (canonical) |
|---|---|
| Story selector + `GET /artifacts` | `GET /api/stories` (`core/server/app.ts`) and `listStories`/`listRuns` (`core/publish/runs.ts`), plus the global story and run selection in `AppContext` (`storyId`, `runId`, `selectRun`) |
| Scan for `publication-results.json` | Known layout `<root>/<story>/publications/<PUBLICATION_ID>/` (`core/publish/store.ts`). `listPublications` (`core/server/views.ts`) lists it with `generationRunId`, `status`, `approved` and `suite`. `PublicationExecutor.readResults` and the route `GET /stories/:id/publications/:pid` return a single publication's full results |
| Results Zod schema | `PublicationResultsRecord` (`core/publish/execute.ts`), the full strict schema already used by `doctor --artifacts`. R.3 rule: "Do not add a second parser" |
| Suite ID and path | `RegistryEntry.suiteId` and `suitePath` per case (`core/publish/registry.ts`), and `ExecutionPlanService.adoMapping()` (`core/execution/service.ts`), scoped to `generationRunId` and `localCaseId` with source `ado-registry (status, verification)` |
| Suite display | Execute tab "Approved test cases" (ADO test case, Test points, Suite columns); Publish tab "Publications" table (Run, Status, Suite); Results tab "Publication summaries" |
| Knowledge resources | Project knowledge files (`projects/<id>/knowledge/`, listed in the profile, hashed, contained, credential-scanned; R.4 §17). `applicationKnowledge(project)` and `projects/sm1/knowledge/playwright.md` are already planner inputs |
| Existing Test Suite resources | Milestone 1 existing-coverage discovery (`dossier.existingCoverage`, inside the configured plan only). `adoMapping()` falls back to dossier coverage for reuse and extend cases. The Publish tab's live suite tree (`GET /api/ado/hierarchy`) |
| "Optimized execution plan" | `ExecutionPlanService.generate` (tool-less planner session; TypeScript re-derives classification, risk and data protection) and the approval model. There must not be a second one |

## 8. Old-to-current source mapping

| Contributor file or function | Canonical destination | Reuse instead |
|---|---|---|
| `src/sm1/server/executionDesign.ts` (whole module) | **No new module.** `src/sm1/` holds shims only (R.5; `structure.test.ts`) | — |
| `executionDesignRouter` `GET /artifacts` | none; remove | `GET /api/stories` |
| `executionDesignRouter` `GET /artifacts/:storyId/suite` | none if R.8B-A is frontend-only. If a route is needed: `src/gatekeeper/core/server/app.ts`, under `/stories/:storyId/runs/:runId/…` with `storyParam`/`runParam` and `requireCapability('execution-plan')` | existing routes |
| `lookupSuite`, `findResultFiles`, `isInside` | `src/gatekeeper/core/server/views.ts` (display shaping), as an optional hardening of `listPublications` | `within`, `PUBLICATION_ID`, `PublicationResultsRecord`, `RegistryStore.read` |
| Zod `Results` | none | `PublicationResultsRecord` |
| `src/sm1/server/app.ts` mount | none (the file is now a five-line re-export shim) | — |
| `src/sm1/server/__tests__/executionDesign.test.ts` | `src/gatekeeper/core/server/__tests__/server.test.ts` (suite `gatekeeper:core:test`). A file under `src/sm1/**` matches no suite glob, so `compat.test.ts` ("every test file belongs to exactly one suite") would fail | fixture helpers there |
| `ui/src/tabs/ExecutionDesignTab.tsx` | a section inside `ui/src/tabs/ExecuteTab.tsx` (or a small component file it imports) | `useApp()` story and run, `get` (adds `x-gatekeeper-project`), `PublicationSummary` in `ui/src/api.ts`, `Section`, `KV`, `Status`, `Notice` |
| `App.tsx` tab entry | none | existing `TABS` |
| `styles.css` `.resources*` | deferred with resources; if used, `ui/src/styles.css` with `--gk-*` tokens | existing `.row`, `.stack` and form styles |

Everything proposed stays project-independent:
- it uses `config.artifactRoot` from the bound `ProjectContext`;
- the configured ADO destination comes only from configuration;
- no SM1, Orion, Compass, sandbox or `Wdey_Test_Repository` literal is needed.

## 9. Execution workflow integration assessment

**Current lifecycle (verified in code).**
1. Review and approve cases (Workspace).
2. Optionally publish (separate approval, `ado-registry.json`).
3. Execute tab → `ExecutionPlanService.context()` lists approved cases with their ADO mapping.
4. `generate` starts a tool-less planner session. Its inputs are the source pack, the approved cases, the ADO mappings, `playwright.md`, the automation inventory, the capabilities, the application knowledge and the project prompt context. Each input is hashed into `plan.planner.inputs`.
5. TypeScript re-derives risk, write classification and data protection.
6. Per-case and per-action approvals bind entry hash, case revision, environment, browser, data scope, actions, side effects and data policy version.
7. The engine executes approved cases through the gateway.

**Assessment.**
- **Is Execution Design a distinct lifecycle stage?** Not in what the PR implements. F2 and F3 are context display: which suite the cases were published to. That is a pre-planning concern of the Execute tab, which already has an "Execution context" section. F4 would be planner input selection, which is also pre-planning. A distinct stage would only be justified if resources become persisted, reviewed drafts with their own approval (section 11). Even then they are inputs to the existing planner, not a separate design artifact.
- **Separate tab or Execute section?** Recommend a **section of the Execute tab**. A separate tab would add a second story selector that can disagree with the global one, and would split one decision across two tabs.
- **Separate artifact selector?** It duplicates the global story and run selection. Reject.
- **Separate suite lookup service?** It duplicates `listPublications`, `PublicationResultsRecord`, the registry and `adoMapping()`. Reject the implementation and keep the display intent.
- **Resource inputs and the planner?** They could be added later as one more hashed planner input block, marked untrusted (section 11). That uses the existing planner, revisions and approval invalidation, with no second engine or approval mechanism.

**Smallest coherent integration (R.8B-A).** Add a read-only "Recorded publication provenance" section to the Execute tab, for the selected story and **run**. It lists that run's publications with:
- ID, status (preview / approved / complete / partial / failed);
- suite ID, suite path and suite status (`existing` or `created`);
- last attempt time and published-case count.

It carries a visible "recorded locally, not verified against live Azure DevOps" label. It never selects one publication silently.

## 10. Publication and suite-selection assessment

**The PR's selection algorithm.**
- It collects every `publication-results.json` anywhere under the story folder.
- It sorts by relative path, descending, using `localeCompare`.
- It takes the first file and validates only `suite.id`.

Its "newest" assumption is that publication IDs begin with a UTC timestamp. That is true for `P<timestamp>-<hex>`, with these caveats:
- the timestamp is the **preview creation** time, not the application time;
- two IDs in the same second are ordered by their random suffix;
- `localeCompare` is locale-sensitive, not ordinal;
- a results file at any other path (for example under `workspaces/`, which sorts after `publications/`) would win.

**Behavior per scenario.** "Current" means the existing services, used as recommended in R.8B-A.

| Scenario | PR behavior | Current or recommended behavior |
|---|---|---|
| Story with several generation runs | Not run-aware: shows the newest results of **any** run | Filter by `generationRunId === selected runId` (already in `listPublications` output and registry entries) |
| Several publication results | Shows one; notice "the newest is shown" | List all for the run; warn when they name different suites |
| Newer publication failed or partial | Returned as `found` if `suite.id` is set (status ignored); if `suite.id` is null, returns `invalid` and hides older valid results | Show each with its status; a failed result does not hide others |
| Result belongs to another run | Shown as if relevant | Excluded from the run's section (optionally listed as "other runs") |
| Different historical ADO destination | Not detected (results have no plan ID; the plan file is not read) | Compare `publication-plan.json` `destination.planId` with the configured plan; flag a mismatch, never hide it |
| Approved but never applied (no results file) | Invisible | Shown as "approved, not applied" from the approval file (`listPublications.status`) |
| Stale records | Not detected | Label as recorded; live verification is a separate, explicitly authorized read |
| No publication | `not-found` warning | "No publication of this run" (and for reuse/extend cases the dossier mapping still applies) |
| Latest result malformed | `invalid`; does not fall back, hides older valid ones | Validate each with `PublicationResultsRecord`; report the malformed one without hiding others |
| Several valid suites | Picks one silently | Show all; no automatic choice |
| Selected story changes | Resets the lookup and resources (correct) | Global selection change resets the section (the Execute tab already resets its own state on story and run change) |

**Read-only comparison: story 203219.** Local records only; nothing was changed.

- **Generation runs with executions:** `a538a1` (plans `E20261207T111648Z-17e25f`, `E20261207T112743Z-88cea1`) and `ff5c84` (plan `E20261209T050637Z-270cdb`). The story folder has 8 run folders in total.
- **Publications:** 14 folders.
  - 4 have results, all `complete`, all into existing suite 203116 of plan 203113:

    | Publication | Run |
    |---|---|
    | `P20261204T053218Z-48919d` | `f6627a` |
    | `P20261204T112222Z-e49b2b` | `a538a1` |
    | `P20261204T115559Z-d6c957` | `a538a1` |
    | `P20261204T121722Z-c2572d` | `a538a1` |

  - `P20261207T112402Z-4c4fbd` (run `a538a1`) is approved with no results: approved and unapplied, as recorded since R.7B.4.
  - `P20261209T033201Z-42537e` (run `ff5c84`) is an unapproved preview with 1 blocker.
  - The remaining 8 are unapproved previews.
- **Registry:** 15 entries (7 for `f6627a`, 8 for `a538a1`), all `published` and `verified`, and 0 suite records. Historical SM1 registry, untagged.
- **What the PR would select:** replaying its rule with my own read-only script (not contributor code) gives 4 matching files, and the selected one is `publications/P20261204T121722Z-c2572d/publication-results.json`. That is the selection for every run choice, including `ff5c84`, whose only publication is a blocked preview.

  In this history all four results name the same suite, so the wrong-suite case does not show here. It would show as soon as a newer publication of another run targeted a different suite.
- **Recorded versus live:** R.7B.4 found that the 23 story links the registry records as `done` (and the case entries as `verified`) do not exist live; the owner removed them manually. This shows why a recorded suite or relationship must be labelled as recorded at the time of publication, not as current ADO state.

**Do the existing services provide sufficient validated metadata?** Mostly yes.
- `listPublications` already gives `publicationId`, `generationRunId`, `createdAt`, `approved`, `status` and `suite` per publication, sorted by `createdAt`.
- Its one gap is that it reads the plan, approval and results files with `readJsonIfExists` and **no schema validation**. A file that is not valid JSON makes the whole list fail: the `SyntaxError` is mapped by `mapError` to a misleading 400 "Malformed JSON body". A file that is valid JSON with the wrong shape passes through unvalidated. Both conclusions come from reading the code; I did not run them.
- A small, additive hardening in `views.ts` would close the gap. It would validate results with `PublicationResultsRecord`, report `resultsValid` and a short issue instead of throwing, and expose `destination.planId`. Historical files would only be read.
- No recursive scanner is needed, because the layout is fixed and `PUBLICATION_ID` already validates folder names.

## 11. Test Resources assessment

**Intended lifecycle.** The code says only "Not fetched or parsed yet" and gives no lifecycle. Because the rows appear only after a suite is found, the intent appears to be extra context for planning execution of the published suite. I can't confirm the contributor's intent from the code.

**Value to the planner.**

| Resource | Potential value | Existing coverage of the need |
|---|---|---|
| Knowledge: application documentation, navigation guidance, prerequisites, specifications | Better navigation steps, preconditions and setup; fewer `RequiresManualIntervention` and `Unknown` entries | Project knowledge files and `applicationKnowledge` (owner-maintained, reviewed, hashed). The story dossier is the authoritative requirement source |
| Existing Test Suite: manual steps, reusable setup, known workflows, coverage | Reuse of proven setup and navigation; avoid re-planning known flows | Dossier `existingCoverage` (configured plan only) and reuse/extend dispositions; publication suite membership |

**Recommended lifecycle (for owner decision).** Use **explicitly selected, persisted and reviewed supplementary planning context**, not temporary frontend inputs.
- **Temporary frontend inputs.** They have no effect and no audit, and would be misleading if shown in the product. Not recommended for merging as-is.
- **Persisted drafts.** Necessary, so a plan can cite what it used.
- **Explicit selection and approval.** Required, because content enters a Claude prompt and may change a plan. The person who adds a resource is not automatically approving its content.
- **Authority.** Resources supplement and never override the story, its acceptance criteria or explicit scenarios. Conflicts with the story are reported, not resolved in favour of the resource.

Nothing was implemented in R.8A.

## 12. Security assessment

### The PR as written

| Area | Finding |
|---|---|
| Filesystem traversal | Route parameter limited to `^\d{1,10}$`, then `assertStoryId` and `within`. No traversal through the route. |
| Symbolic links and junctions | Entries reported by `Dirent.isSymbolicLink()` are skipped. I believe Node reports Windows junctions as symbolic links there, but **I did not verify this**: contributor code was not executed and the junction test skips itself where links are not permitted. The story folder itself being a link to *another story inside the root* passes the `realpath` containment check (which only checks the root), so a cross-story read is possible after local filesystem tampering. Low risk; untested. |
| Artifact-root containment | Lexical `within` plus `realpath` root check. Adequate for the root; see the previous row for story containment. |
| Cross-story access | The content is not checked: a file whose `storyId` names a different story is accepted. |
| Cross-project access | It uses `config.artifactRoot`, which is project-bound in current Gatekeeper. If mounted on `api`, it would inherit the project-mismatch check. No capability gating (current routes use `requireCapability`). |
| Schema validation | Partial: only `suite.id` and `suite.path`. It ignores `schemaVersion`, `status`, `storyId`, `generationRunId`, `planSha256` and suite status. It is a second parser alongside `PublicationResultsRecord` (R.3: "Do not add a second parser"). |
| Excessive scanning | It walks the whole story folder (204 entries for 203219 today; it grows with execution evidence). The 5000-entry cap truncates **silently**, which could yield `not-found` or an older result without warning. The 1 MiB file cap is good. |
| Incorrect publication selection | Yes (section 10). This is the main defect. |
| Credential exposure | None. Responses contain IDs, a suite path and a relative file path; the existing JSON scrubber still applies. |
| Direct external operations | None. No ADO, Claude or browser access. Resource URLs are never fetched or sent. |
| Approval bypass | None. Nothing is written or approved. |
| Runtime isolation | Unchanged. |
| New dependencies | None (express and zod at the same versions as current). |
| Presentation | "Test Suite ID" is shown without any "recorded" qualifier, which invites reading it as current ADO state. |
| Architecture rules | Logic in a shim folder (R.5 violation) and a test outside every suite (`compat.test.ts` failure). The route reads files directly rather than through a service (3C: "routes validate input, call a service and shape the result"). |

### Future resource retrieval (requirements before any implementation)

- **No unrestricted URL fetcher and no unrestricted external MCP profile.** A typed URL never authorizes network access by itself.
- **Supported sources only**, each resolved to a typed reference rather than a URL:
  - project knowledge files already listed in the profile (no network);
  - Azure DevOps suites **inside the configured plan**, as a numeric suite ID, read through the existing read-only REST client (`adoClient.ts`) or the existing read connector, with the plan name verified as today.

  Any other provider (wiki, SharePoint, external docs) needs its own owner decision and its own trusted-policy entry, not a profile field (R.4).
- **Validation** of URLs that users paste, if accepted at all: https only; parse with `URL`; exact organization, project and plan match (the same rules as story input); reject credentials in URLs, IP literals, localhost, private and link-local ranges, and non-default ports; no redirects (or re-validate every hop); finite size and time limits.
- **Credential forwarding.** The PAT stays inside `adoClient` and only goes to the configured organization host. It never reaches a resource fetch to another host, a prompt, the browser or an artifact.
- **Untrusted content.**
  - Delimit it as a data block in the planner prompt, the same way as ticket content.
  - Never use it as instructions, policy, hosts, permissions or data-policy input.
  - The planner's output is already re-derived in TypeScript (`derive.ts`), so a resource cannot lower risk, change write classification or widen data scope.
  - Resources cannot touch guard policy, the gateway, the environments or `DATA_POLICY`.
- **Attribution and revision.** Record the source type, stable ID, retrieved revision (ADO `rev` per suite or case), retrieval time, content SHA-256 and selecting person. Show staleness before planning.
- **Sensitive data.** Apply the existing ticket-value rule (`SM1_ALLOW_TICKET_VALUES`) and the credential and sensitive-data scan to resource text before it reaches a prompt.
- **Revision binding.** Hash the selected resources into `plan.planner.inputs` (for example `supplementaryResourcesSha256`). Changed resources reach a plan only through regenerate or edit, which creates a new plan revision. The existing entry-hash bindings then invalidate affected approvals, with a reason. Historical plans without the key mean "no supplementary resources".

## 13. Existing test coverage

| PR test | Establishes | Gaps |
|---|---|---|
| "returns suite.id from the newest publication" | Lexical-newest selection and `matches` | Pins the behavior this assessment recommends rejecting; no run scoping |
| "reports not-found…" | Empty and missing folders | — |
| "reports invalid JSON and a missing or null suite ID…" | Malformed file and missing suite messages | A malformed newest file hiding an older valid one is not tested |
| "rejects invalid story IDs and never reads outside the selected folder" | `assertStoryId` rejects 0 and −1 | The sibling check uses an **empty** folder, so it cannot demonstrate containment |
| "does not follow symlinks out of the selected folder" | A junction from one story's folder into another is skipped | Skips itself where links are not permitted; does not test the story folder itself being a link, or an escape outside the root |

Not covered at all:
- route tests (parameter regex, 400 mapping, session, project mismatch, capability);
- UI tests;
- failed or partial results;
- a different run;
- a different destination.

The test file would not run under any current suite. I did not run these tests, as contributor code was not to be executed.

## 14. Recommended feature dispositions

| Contributor capability | Existing Gatekeeper equivalent | Disposition | Canonical destination | Required changes | Security considerations | Required tests |
|---|---|---|---|---|---|---|
| Execution Design tab | Execute tab ("Execution context", approved cases with ADO columns) | **Accept with adaptation**: a section of the Execute tab, not a new tab (owner decision 1) | `ui/src/tabs/ExecuteTab.tsx` | Read-only section driven by `useApp()` story and run | No new route needed; display text only | UI e2e: section renders for a synthetic run; resets on run change |
| Story/artifact selector | Global story and run selection; `GET /api/stories` | **Already implemented** (reject the duplicate) | — | — | — | — |
| `GET /api/execution-design/artifacts` | `GET /api/stories` | **Already implemented** (reject) | — | — | — | — |
| Recursive `publication-results.json` scan and lexical-newest selection | `listPublications`, `PublicationResultsRecord`, registry | **Reject** (implementation) | — | — | Avoids silent wrong-suite selection, silent truncation and a second parser | — |
| Suite ID and path display | Per-case suite in the Execute tab; per-publication suite in the Publish and Results tabs | **Accept with adaptation**: run-scoped, every publication listed, status shown, "recorded, not live-verified" label | `ExecuteTab.tsx` + `ui/src/api.ts` types | Filter the existing `/publications` response by `generationRunId` | No live ADO call; no automatic choice | e2e: multiple publications, failed, partial, approved-unapplied, other-run exclusion, different-suite warning |
| Publication provenance (publication ID, source file) | `listPublications` fields | **Accept with adaptation**: publication ID, run, status, attempt time; no file paths | as above | — | — | as above |
| Results validation | None (`listPublications` reads raw JSON) | **Partially useful**: add validation to the existing view (owner decision 2) | `src/gatekeeper/core/server/views.ts` | Validate with `PublicationResultsRecord`; additive `resultsValid` and `issue`; expose `destination.planId`; never throw on one bad file | Read-only; historical files untouched | Core server tests: malformed, wrong story, wrong run, failed, partial, oversized |
| Multiple-results notice | — | **Accept with adaptation**: list all, warn on conflicting suites | Execute tab section | — | — | covered above |
| Test Resources rows (UI) | None | **Defer pending the resource lifecycle feature** (owner decision 3) | — | Do not ship inert inputs | Inert inputs imply a capability that does not exist | — |
| Knowledge URL resource | Project knowledge files, `applicationKnowledge` | **Requires owner decision** (4, 5) | Future: `core/execution/` resource service plus a trusted-policy source list | See section 12 | No URL fetcher; untrusted content; hashing | Future |
| Existing Test Suite URL resource | Dossier `existingCoverage`; reuse/extend; suite tree | **Requires owner decision**; partially already covered | Future: reuse `adoClient`/`testManagement` reads, configured plan only | Reduce to a suite ID in the configured plan | PAT stays in `adoClient`; plan-name check | Future |
| `.resources` styles | — | **Defer** with the resources | `ui/src/styles.css` | Use `--gk-*` tokens when built | — | — |
| `lookupSuite` unit tests | `server.test.ts` fixtures | **Partially useful**: adapt the not-found, malformed and missing-suite scenarios to the hardened view; drop the lexical-newest test | `src/gatekeeper/core/server/__tests__/server.test.ts` | — | — | — |
| "Optimized execution plan" (description only) | `ExecutionPlanService` | **Requires owner decision**; not implemented in the PR | Existing planner only | — | No second planner or approval path | — |

Contributor attribution: the R.8B implementation record should credit ssrivastava-cz for the Execution Design concept, the publication provenance display and the Test Resources design. If the owner wants it, a `Co-authored-by` line in the eventual commit is also possible.

## 15. Proposed R.8B implementation sequence

**R.8B-A: migrate what the PR actually implements** (frontend-led, small).
1. *(Optional, owner decision 2)* Harden `listPublications` in `core/server/views.ts`:
   - validate results with `PublicationResultsRecord`;
   - add `resultsValid`, a short `issue` and `destinationPlanId`;
   - never throw for one malformed folder.

   The change is additive to the existing response, with no new route, no change to the publication routes, and no write.
2. Add a "Recorded publication provenance" section to `ExecuteTab.tsx`, using the existing `GET /api/stories/:id/publications`, filtered to the selected run. Show:
   - status per publication, including approved-but-unapplied;
   - suite ID, path and status;
   - attempt time and published-case count;
   - a warning when publications of the run name different suites or a plan other than the configured one;
   - the label "Recorded locally at publication time; not verified against live Azure DevOps".

   It makes no automatic selection.
3. Tests:
   - core server tests for step 1 (synthetic temp roots);
   - one Playwright UI test on the synthetic fixture server;
   - no pixel assertions;
   - the existing suites unchanged.
4. Documentation: `R8B_IMPLEMENTATION.md`, AGENTS.md and CAPABILITY_STATUS.md, with contributor credit.

Expected size: one view function change, one UI section, and tests. No new dependency, schema, setting, capability or route.

**R.8B-B: resource lifecycle** (separate milestone, only after owner decisions 3–5). See section 16. It depends on R.8B-A only for its placement in the Execute tab. It has a much larger security surface and must not be combined with R.8B-A without approval.

## 16. Potential future enhancements (not in the PR)

These are suggested by the contributor's design but **not implemented** in the PR.

1. **Supplementary planning resources store.** A persisted record per story and generation run, outside the immutable run files. For example `<root>/<story>/execution-resources/<runId>/resources.json`, with an `audit.jsonl`:
   - `schemaVersion: '1.0'`, an optional `project` (tagged for new records), `storyId`, `generationRunId`, `revision`;
   - `resources[]`, each with `resourceId`, `kind` (`project-knowledge` | `ado-test-suite`), a typed `reference` (knowledge file name or numeric suite ID), `addedBy`/`addedAt`, `retrievedRevision`, `contentSha256`, `status` (`proposed` | `accepted` | `rejected`) and `reviewedBy`/`reviewedAt`.

   Expected-revision edits, as elsewhere. `doctor --artifacts` must learn the folder (INFO when absent or incomplete, FAIL on corruption). No historical record changes.
2. **Planner input.** Accepted resources become one untrusted, delimited prompt block, hashed into `plan.planner.inputs`. `ExecutionPlan` already allows extra string keys, so the plan schema version does not change and the approval bindings are unchanged. Approvals are invalidated through the existing entry-hash mechanism when a regenerated entry changes.
3. **Existing suite reuse.** Read the manual steps of cases in a selected configured-plan suite through the existing read-only services. Offer them as setup and navigation hints, never as expected results for the story.
4. **Execution ordering or grouping ("optimization").** If the owner wants it, define it as deterministic ordering or shared-setup grouping inside the existing plan (for example a planner-proposed order that TypeScript validates). It must keep sequential execution, per-case approvals and the guard, and must never be a second planner.
5. **Live provenance check.** An explicitly triggered, read-only "verify suite still exists" action, using the existing hierarchy read. It must be labelled separately from recorded data and requires the usual ADO authorization for live reads.

## 17. Decisions required from the owner

1. **Placement.** Execute tab section (recommended) or a separate tab?
2. **Hardening.** Should R.8B-A add schema validation to `listPublications`? This is an additive change to an existing response.
3. **Test Resources UI.** Leave it out of R.8B-A (recommended) until the lifecycle exists?
4. **Resource lifecycle.** Persisted, explicitly selected, reviewed supplementary planning context (recommended), or another model? Who may accept a resource (any user, or `SM1_AUTHORIZED_REVIEWERS`)?
5. **Allowed resource sources.** Project knowledge files and configured-plan suite IDs only (recommended), or additional providers? Any additional provider needs its own trusted-policy entry.
6. **"Optimization".** Is execution ordering or grouping a goal, and what does it mean?
7. **Contributor communication.** Any response to, closure of, or comment on PR #1 is outward-facing. I have done none of these.
8. **Attribution form.** A documentation credit, a co-author line, or both?

## 18. Access limitations

- GitHub CLI (`gh`) is **not installed** in this environment. Instead I used the **public GitHub REST API** read-only through `curl`, unauthenticated, with no personal headers. Requests:
  - pull request, files, commits and diff (`application/vnd.github.diff`);
  - the base commit;
  - `compare main...feature/executor-integration`;
  - `branches/main`;
  - two base files at the base SHA from `raw.githubusercontent.com` (`src/sm1/server/app.ts`, `package.json`).
- The responses were saved only to the session scratch folder as untrusted data. There was no clone, fetch, checkout or remote change, and nothing was pushed.
- For the modified files, only the diff hunks and the two base files above were read. I did not read the head versions of `App.tsx` or `styles.css` in full. The three added files are complete in the diff.
- The local folder is not a Git repository (per the environment), so the base milestone was inferred from file content (section 3).
- No contributor code or tests were executed. Junction behavior on Windows is therefore unverified (section 12).
- No user-entered resource URL exists or was fetched. Azure DevOps, Claude and the application browsers were not contacted. Story 203219 records were only read (file names, IDs, statuses and counts).

## 19. Unexpected findings

1. **The PR description overstates the change.** It says "Creates optimized execution plan"; the diff contains no planning or optimization.
2. **The repository is publicly readable.** The base repository and PR were readable without authentication, so the older codebase appears to be public. I did not inspect it for sensitive content, which is out of scope. The owner may want to confirm that public visibility is intended.
3. **The PR conflicts structurally with the current tree.** `src/sm1/server/app.ts` is now a re-export shim, and `App.tsx` no longer imports `ExecuteTab` from `FutureTabs`. The PR can only be reimplemented, not merged.
4. **`listPublications` does no schema validation.** It reads plan, approval and results JSON without validation, a pre-existing gap unrelated to the PR. It is the natural place for the PR's validation intent.
5. **For story 203219, the PR would show the suite of publication `c2572d` (run `a538a1`)** even with run `ff5c84` selected. That run's only publication is an unapproved preview with a blocker.
6. **Registry entries marked `verified` do not match live ADO.** The 15 entries are marked `published`/`verified`, while R.7B.4 found that the corresponding story links do not exist live. A recorded verification is a historical fact, not current state.

Stop after R.8A: nothing was implemented, and R.8B was not started.
