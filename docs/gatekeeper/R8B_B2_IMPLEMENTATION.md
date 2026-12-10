# Milestone R.8B-B2: Existing Azure DevOps test suites as supplementary resources

Date: 2026-12-09. Local milestone. There were no Git operations and no Azure DevOps calls. Nothing was sent to Claude, opened in an application browser, fetched externally, executed, approved or published. No resource record was created under the real artifact tree.

Everything below is **implemented and mock-tested**, using:
- a fake Azure DevOps REST layer behind the real `AdoClient`;
- fake Claude;
- synthetic artifact roots;
- a loopback fixture server.

**Nothing in R.8B-B2 is live-verified.** Ingestion of ADO suites has never run against a real Azure DevOps organization.

**Attribution.** The "Existing Test Suite" resource idea comes from **ssrivastava-cz**, in pull request #1 (assessed in [R8A_CONTRIBUTION_ASSESSMENT.md](./R8A_CONTRIBUTION_ASSESSMENT.md)). That PR offered a UI type with a URL field held in React state, with no retrieval, persistence or review behind it. The PR code was not merged or copied. R.8B-B2 implements the functional, read-only behaviour behind the idea. It uses the R.8B-B1 resource architecture ([R8B_B1_IMPLEMENTATION.md](./R8B_B1_IMPLEMENTATION.md)).

## 1. Baseline

These values were recorded before any change, and again after all tests:

| Measure | Before | After |
|---|---|---|
| `doctor --artifacts` | 1,823 checks; PASS 114, INFO 35, WARNING 0, FAIL 0 | identical |
| `doctor --artifacts --snapshot` | 346 entries, aggregate `51a4c37469e2…3ac4` | 346 entries, same aggregate, entries byte-identical |
| Browser-check files | 22 SHA-256 hashes recorded | 22/22 match |
| Resource records under the real artifact root | none (no `resources/`, no `resources-snapshot.json`) | none |
| Publication `4c4fbd` | approved, not applied | approved, not applied |
| Suites (gatekeeper / core / ado / ui) | 249 / 286 / 35 / 19 | 250 / 301 / 35 / 20 |

## 2. Architecture

| Layer | File | Change |
|---|---|---|
| Schemas | `core/resources/schema.ts` | Adds the `ado-suite` type, `SUITE_LIMITS`, and the `AdoSuiteSource`, `AdoSuiteStep`, `AdoSuiteCase` and `AdoSuiteContent` schemas. Adds an `ado-suite` variant of the snapshot source. Planned types are now only `external-document` (R.8B-B3). |
| Content checks | `core/resources/checks.ts` (new) | Holds `textProblems` and the credential forms, moved unchanged from `service.ts`, which re-exports them. |
| Suite provider | `core/resources/adoSuite.ts` (new) | Reference and selection parsing, the frozen renderer (format 1), content and identity checks, and `SuiteProvider` (discover, retrieve, retrieveForSave). Errors are sanitized. |
| Service | `core/resources/service.ts` | Validation and view for `ado-suite`. Edit and refresh keep the suite. `notEffective` adds the identity check. `resolve` renders the stored content. Adds `suiteSource`. |
| Prompts | `core/resources/snapshot.ts` | Adds the suite rules and the source description. Both appear only when a suite entry is present. |
| Server | `core/server/app.ts` | Adds two read-only provider routes and the `suite` parts of the add and edit bodies (section 17). |
| Inspector | `compatibility/inspect.ts` | Adds an INFO finding "suite resource provenance" (section 18). |
| UI | `ui/src/api.ts`, `ui/src/tabs/TestResources.tsx` | Adds the "Existing ADO test suite" type to the shared Test resources section. |

R.8B-B2 adds none of the following: a second ADO client, resource store, planner, approval model or reviewer list; a database; an environment variable; a tab.

## 3. Reused services

- **`AdoClient`** (`src/utils/ado/adoClient.ts`) provides `listSuiteTestCases` and `getWorkItemsBatch`. The batch call holds at most 200 IDs and uses the `omit` error policy. The client also supplies the existing timeout, read retries, pagination bound and PAT redaction.
- **`TestManagementService.getHierarchy`** verifies the configured plan and reads its suite hierarchy. The plan must match both its ID and its exact name. `resolveSuite` and `isStaticSuite` (case-insensitive) identify the suite.
- **Normalization** uses `core/ado/steps.ts` (`parseTestSteps`) and `core/ado/html.ts` (`normalizeHtml`), the same parsers the analysis uses.
- **The resource lifecycle** is unchanged from B1: `ResourceService` add, edit, accept, reject, select, deselect and retire, with locks, atomic and write-once revisions, the audit chain and expected revisions.
- **Reviewers and snapshots:** `WorkspaceService.authorize` and `SM1_AUTHORIZED_REVIEWERS` handle review. Run snapshots (`resources-snapshot.json`) and `plan.resourceContext` handle freezing.
- **The server's `ado()` helper** returns 503 when Azure DevOps or the PAT is not configured. The browser never receives the PAT.

## 4. Suite references and the URL limitation

- The only reference is a **numeric suite ID** (1–999,999,999), sent as a number or a decimal string.
- The repository documents no convention for Azure DevOps suite URLs: their host, path and query forms vary, and none appears in `docs/ADO_MCP_CAPABILITIES.md`. So **suite URLs are not supported**. Any value with a scheme, `/` or `@` is refused with "Suite URLs are not supported; enter the numeric suite ID … Nothing was fetched." A URL is never parsed for IDs and never fetched.
- Organization, project and plan never come from the client. The provider uses the server's configuration only (`config.target`, and the ADO configuration of the 3A utility). There is no override parameter.

## 5. Plan validation

Every provider operation (discover, retrieve, save, refresh) runs these checks in order:

1. **Destination.** The framework target (`ADO_ORG`, `ADO_PROJECT`, `ADO_PLAN_ID`, `ADO_PLAN_NAME`) and the 3A test management configuration must name the same organization, project, plan ID and plan name. Otherwise the operation is refused as "ambiguous" and nothing is requested.
2. **Plan.** `getHierarchy` verifies the plan ID and its exact name. A mismatch is `outside-plan` (422).
3. **Suite.** The suite must be in that plan's hierarchy. A suite of another plan, project or organization cannot be resolved there and is refused as `outside-plan`.
4. **Suite type.** Only static suites are allowed. Query-based and requirement-based suites are `unsupported-suite` (422).
5. **Members.** Only direct members count. Member records that name another suite or plan are ignored, and child suites are never traversed.
6. **Cases.** Each case must be a `Test Case` work item of the configured project. Other work item types, cases of another project and cases Azure DevOps does not return are listed as ineligible with a reason.

The service also checks a stored suite resource's provenance against the current configuration (`suiteIdentityProblem`):
- When adding, a mismatch is refused.
- When the configuration changes later, the resource stays intact but is **not effective**, with the reason "not the configured test plan". This is not corruption.

## 6. Selective retrieval

Retrieval has two explicit steps, each started by the user:

1. **Discover** (`POST …/resources/ado-suite/discover`). Returns:
   - the suite identity and path;
   - the number of direct members;
   - for at most 200 of them: ID, revision, title, state, eligibility and reason.

   It reads metadata fields only. A larger suite is reported as incomplete ("only the first 200 … are described"), never silently cut. A title that fails the content checks is withheld, and only a label is shown.
2. **Retrieve** (`POST …/resources/ado-suite/retrieve`). Retrieves the full content of 1–10 explicitly selected, unique cases. The backend first re-lists the suite. A selected ID that is no longer a direct member is refused with `membership` (409), and nothing is retrieved. The route strips the content object; the client receives the preview, problems, hash and rendered text.

**Saving** (`POST …/resources` with `type: "ado-suite"` and `suite: {suite, caseIds, expectedRetrievalSha256}`):
- The backend retrieves again and stores only content whose `suiteContentKey` equals the hash of the reviewed preview.
- A difference returns `changed` (409) and stores nothing.
- So the stored draft is exactly the reviewed content, and nothing is fetched at acceptance.
- The stored `retrievedAt` is the time of the save-time retrieval. Its content is identical to the preview by hash, because `suiteContentKey` excludes the timestamp.

Images, attachments, links, mentioned work items, shared-step definitions and external documents are never fetched.

## 7. Provenance

Each suite revision's content records:
- **Source:** provider `azure-devops`, organization, project, plan ID and name, suite ID, name, path and type (`static`).
- **Timing and format:** `retrievedAt` and `format: 1`.
- **Cases:** each case's ID and Azure DevOps revision.
- **Completeness:** `complete: true`. Only complete retrievals are stored (section 8).
- **Retrieval notes:** per case (section 8).

Credentials, request headers, URLs and server messages are never recorded.

- **Snapshots.** The snapshot source is `{kind: "ado-suite", organization, project, planId, suiteId, suitePath, retrievedAt, cases: [{testCaseId, revision}]}`.
- **Hashes.** The revision's `contentSha256` is `hashOf({title, content})`. Provenance is therefore part of the hash that review and every snapshot bind.

## 8. Normalization

- **Free text.** Descriptions go through `normalizeHtml`, which drops scripts, styles and markup and keeps the text of links, never their targets. Titles and states are reduced to one line.
- **Steps.** `parseTestSteps` reads the steps, classifying each as action, validate or unknown. Each keeps its action and expected result as normalized text.
- **Rendering.** `renderSuiteText` (format 1, frozen) renders the content deterministically:
  - the fixed attribution line;
  - one source line naming the static suite, plan and retrieval time, which states that other suite members were not included;
  - for each case: ID, revision, title, state, description, numbered steps with expected results, and notes.

  The rendered text is not stored, but it can be rebuilt byte for byte from the stored content.
- **Incomplete content** is never stored as complete. Retrieval reports it as a problem, which makes the retrieval unstorable. The user must deselect the case or fix it in Azure DevOps. These cases are:
  - **shared steps** (a `compref`): not expanded;
  - **parameters** (`<param>` or a local data source): not resolved;
  - **steps that cannot be read** (unparseable XML, or no `<steps>` root);
  - **cases that are missing or not accessible.**
- **Notes** are kept with an otherwise complete case:
  - no steps recorded;
  - neither description nor steps;
  - unknown step types;
  - embedded images or attachment references, which were not retrieved;
  - mentioned work items, which were not retrieved.

## 9. Data protection

- **Checks.** The B1 content checks (`textProblems`: credential forms, e-mail addresses, record identifiers unless `SM1_ALLOW_TICKET_VALUES` permits them) apply to **free text only**:
  - title, state, description, step actions and expected results;
  - the suite name and path.

  Structural Azure DevOps IDs (plan, suite, case, revision, step ID) are metadata and are not checked as record identifiers.
- **Failing cases.** A failing case makes the retrieval unstorable, and its title and text are withheld in the preview. Messages name the case ID and a label ("contains a possible e-mail address"), never the matched value.
- **Provider errors** map to fixed messages. No server text, URL or credential reaches the client:
  - 502: `denied`, `provider`;
  - 503: `rate-limited`, `unavailable`;
  - 504: `timeout`.
- **Detection is heuristic** and does not guarantee that sensitive content is found. The reviewer must read what they accept.
- **Sessions.** Suite content reaches Claude sessions only as accepted, frozen resource text, never through the environment. The child environment allowlist is unchanged.

## 10. Limits and their rationale

| Limit | Value | Rationale |
|---|---|---|
| Cases described per discovery | 200 | One work item batch request, the API maximum. Larger suites are reported as incomplete, never cut silently. |
| Cases per resource | 10 | A resource is a focused reference, not a suite import. Ten typical cases fit well within the character limits. |
| Characters per case (rendered) | 6,000 | Keeps one unusually long case from crowding out others. Refused, never truncated. |
| Characters per resource (rendered) | 24,000 | Half of the B1 per-stage budget (48,000), so a stage can still hold other resources. |
| Raw provider text per retrieval | 400,000 | Bounds parsing work on HTML and step XML before normalization. |
| Request timeout, read retries, pages | client defaults (30 s, 2 retries, 50 pages) | Reuses the bounded `AdoClient`. No second retry layer. A timeout returns `timeout` (504) and leaves no state. |
| Requests per operation | 1 hierarchy read (plan and suites, paged), 1 member list (paged), 1 batch | Each operation is bounded. Save repeats a retrieval once to verify it. Writes: none. |

The B1 limits apply unchanged: 25 resources per story, 8 selected per stage, 48,000 characters per stage, title 120 characters, note 1,000 characters, reason at least 10 characters. Every limit refuses content; none truncates it.

## 11. Acceptance bindings

- **Strict review.** Acceptance and rejection use the existing strict reviewer path. The binding covers project, story, resource, revision, content hash and stages, and the content hash covers the provenance (section 7).
- **Acceptance check.** The service re-validates the stored content at acceptance: schema, identity and content checks.
- **No automatic acceptance.** Nothing is accepted automatically, not even for a reviewer who authored the draft (it is marked self-reviewed). A draft or rejected suite resource never reaches a prompt.

## 12. Refresh

- **Explicit and read-only.** A refresh is started by the user. In the edit form the user checks "Refresh content from Azure DevOps", looks the suite up again, selects cases, retrieves and reviews, then saves. The suite ID cannot change, and the selection may.
- **Change detection.** The backend retrieves again and compares the reviewed hash.
  - Unchanged content (same `suiteContentKey`, same title) records nothing ("No change").
  - Changed content, such as a new case revision or another selection, becomes a **new revision** that needs a new review.
  - Membership changes are reported in discovery ("No longer in the suite") and refused at retrieval.
- **Immutability.** Accepted revisions are write-once and never change. Runs and plans keep their frozen copy.
- **Without refresh.** An edit without the refresh option changes only the title or stages, and keeps the stored suite content as recorded.

## 13. Analysis and generation

- **Prompt block.** Accepted, selected suite resources enter the existing `SUPPLEMENTARY_RESOURCES` data block, attributed as "existing Azure DevOps test suite *N* (test plan *P*), test cases … rev …, retrieved …; supplementary context, not verified coverage".
- **Fixed rules.** When a suite entry is present, the block adds three fixed rules (`SUITE_RESOURCE_RULES`):
  - suite cases were written for other work and are not evidence about this story;
  - they never become existing coverage, never justify reuse or extend, and never supply an expected result that the story evidence does not support;
  - they may inform workflows, prerequisites, procedures and test data descriptions, and may be named in notes as candidates for the existing-coverage check.
- **No suite resources.** Without one, prompts are byte-identical to B1. Source packs are unchanged.

## 14. Independent review and repair

- **Shared evidence.** Generation, every repair attempt and the independent review (including the additional AI review in the Workspace) receive the same frozen snapshot entries. The suite rules come with them.
- **Validation.** Validation still refuses reuse or extend IDs that are not in the backend-verified `dossier.existingCoverage`. A suite resource case cannot pass as coverage, and the repair prompt reports it as not found.

## 15. Coverage separation

- Suite resources never merge into `dossier.existingCoverage` or the discovery dossier, and never change the coverage matrix.
- Existing coverage remains what the analysis discovered and the backend verified.
- The Workspace states the separation each time it shows suite content: "Retrieved from an existing Azure DevOps test suite as supplementary context. Not independently verified as coverage of this story."

## 16. Execution planning

- **Freezing.** `ExecutionPlanService` freezes suite resources in `plan.resourceContext`, either inherited from the run or as additional planning resources, and records `supplementaryResourcesSha256`. Approvals bind `resourceContextSha256` as in B1.
- **Planning rule.** The planning block adds `SUITE_PLANNING_RULE`: suite steps are never approved execution actions. Every action comes from the approved case revision, and the backend classifies it.
- **Execution.** Execution sessions receive no resources.

## 17. Workspace

The "Existing ADO test suite" type is part of the shared Test resources section in Analyze and Generate. There is no new tab and no demo mode. The workflow follows the brief:

1. Enter a numeric suite ID.
2. **Look up suite** to request case metadata.
3. View the suite path and its cases, with their revision, title, state and eligibility. Ineligible cases cannot be selected, and withheld titles show a label only.
4. Select up to 10 cases. Changing the selection clears the preview.
5. **Retrieve selected cases** to retrieve their full content.
6. Review the per-case completeness, steps, notes, problems and the exact normalized text. **Add draft** is disabled until the preview is storable.
7. Save a draft revision.
8. Accept or reject it through the existing reviewer controls.
9. Choose its stages, and select or deselect it.

Each suite resource row shows:
- the suite ID and path, the number of cases and the retrieval time;
- an expandable panel with the attribution, provenance (source, suite, retrieval time, case IDs and revisions, size), retrieval notes and the full text.

Frozen lists (run snapshot, Execute inherited and additional) describe suite entries as "existing ADO test suite … not verified coverage". The planned list names only external documents.

**Routes:**
- `POST /api/stories/:storyId/resources/ado-suite/discover`
- `POST /api/stories/:storyId/resources/ado-suite/retrieve`
- the `suite` parts of the existing add and edit bodies

They use the existing Host, session, Origin, CSRF and project checks with strict Zod bodies. The provider operations also require the existing reviewer authorization (`workspaces.authorize`, non-strict, as for adding a resource). An unconfigured ADO connection or a missing PAT returns 503. The client cannot override organization, project, plan or URL.

## 18. Historical compatibility

- The schema version stays `1.0`. The new union variants are additive, so B1 records, snapshots and plan contexts parse and hash exactly as before. Nothing historical was rehashed.
- `doctor --artifacts` verifies suite resources locally like other resource records. It also reports an INFO finding, "suite resource provenance". That finding says their current Azure DevOps state is not inspected, and that a changed or removed suite is not artifact corruption. Tampering is FAIL, and nothing is repaired.
- All baseline measures are identical after implementation (section 1).
- Publication `4c4fbd` stays approved and unapplied. No execution plan was reassessed.

## 19. Automated test results

| Suite | Before | After |
|---|---|---|
| typecheck (backend and UI) | pass | pass |
| gatekeeper:ui:build | pass | pass |
| gatekeeper:test | 249/249 | 250/250 (+1 inspector test) |
| gatekeeper:core:test | 286/286 | 301/301 (+13 suite resource tests, +2 server route tests) |
| ado:test | 35/35 | 35/35 |
| gatekeeper:ui:test | 19/19 | 20/20 (+1) |

The total is 606; the aliased suites are not counted twice.

**New tests:**
- `src/gatekeeper/core/__tests__/resourcesSuite.test.ts`, using the fixture `fixtures/suites.ts`. It covers:
  - numeric references, and URL refusal without a request;
  - static suites of the configured plan only, direct members only, no writes;
  - bounded discovery with an incompleteness notice;
  - selective retrieval and deterministic normalization, fetching nothing the content references;
  - backend membership checks and selection bounds;
  - refusal of shared steps, parameters, unreadable steps and missing cases;
  - free-text-only content checks that withhold the case and never echo the value;
  - sanitized provider errors, a timeout and no leftover state;
  - storing exactly the reviewed retrieval, and strict acceptance;
  - refresh, both unchanged and changed;
  - refusal of other destinations, while manual and knowledge resources keep working;
  - stage delivery and shared evidence for generation, repair and review;
  - coverage separation;
  - planning context, and no imported actions.
- The R.8B-B2 block in `server.test.ts`: routes through the service, read-only and under the existing request checks; an unavailable provider (503); the reviewer allowlist.
- The R.8B-B2 inspector test in `src/gatekeeper/__tests__/resourcesCompat.test.ts`.
- One Workspace test in `ui/e2e/workspace.spec.ts`. It covers:
  - the type in Analyze and Generate;
  - a refused URL and an unknown suite;
  - discovery, with an ineligible missing member;
  - a sensitive case that is unstorable and its value never shown;
  - selection, retrieval and review;
  - a draft that is not accepted automatically;
  - accept and select;
  - a "No change" refresh, and a refresh that creates revision 2 needing review;
  - the run snapshot unchanged;
  - Execute's additional planning context;
  - external documents still planned.

**Changed B1 assertions.** Three B1 assertions were updated deliberately, keeping their intent:
- the B1 core file list, now including `adoSuite.ts` and `checks.ts`, with an added assertion that the engine has no provider access;
- the server's type and planned lists;
- the Workspace type options.

**Fixtures.** The e2e fixture server seeds the synthetic suite 503 into the fake, and aligns its configured target with the fake's plan 500. Only suite resources read the target's plan ID. The frozen policy fingerprints (`baseline.test.ts`) pass unchanged.

## 20. Remaining limitations

- **Nothing is live-verified.**
  - No real Azure DevOps suite has been discovered or retrieved.
  - No real Claude session has received a suite resource.
  - The behaviour of real ADO responses (field shapes, step XML variants, rate limits, permission errors) is assumed from the existing client tests and the observed capabilities, not confirmed.
- **Not supported:**
  - Suite URLs (section 4).
  - Shared steps and parameterized cases are refused, not expanded. Such cases cannot be added.
  - Child suites are not included. Each suite is a separate resource.
  - At most 200 members are described per discovery.
- **Sensitive-content detection is heuristic.**
- **No automatic refresh.** Nothing tracks whether the Azure DevOps state changed after retrieval. This is by design, because a refresh is explicit.
- **Influence on model output is not measurable.** The deterministic validation, coverage and classification rules remain the controls.

## 21. Proposed controlled live validation

This procedure is a recommendation only. It needs its own explicit owner authorization and has not been run.

1. The owner names one static suite in the configured plan, with a few non-sensitive cases. The suite must be under the sandbox plan approved for testing, not a shared regression plan, and the owner names its ID. Agents never pick a suite.
2. Before starting, record the doctor and snapshot baselines and confirm `ADO_ALLOW_WRITES` is unchanged. The procedure performs no writes.
3. Use the Workspace on a synthetic or owner-designated story. Run **Look up suite**, and compare the member count and titles with Azure DevOps Test Plans.
4. Retrieve one simple case and one case with an image or link, then compare the normalized text and notes with the case in Azure DevOps. If the suite has them, try a shared-step case and a parameterized case, and confirm both are refused.
5. Save, then have an authorized reviewer accept. Confirm the provenance and hash. Edit a case in Azure DevOps, only if the owner approves that change, then refresh and confirm that a new revision needs review.
6. Optionally, with separate authorization for a Claude session, run one generation. Confirm that the snapshot contains the suite entry, the prompt carries the suite rules, and `existingCoverage` is unchanged.
7. Rerun doctor and the snapshot. The only differences should be the new resource records. Record the results in a validation document, and only then update CAPABILITY_STATUS.

## 22. R.8B-B3 recommendations

- Start only after an owner decision on allowed document sources, and after company approval for sending their content to Claude.
- Prefer user-uploaded text, or registered files, over fetching. If fetching is approved, use a trusted backend fetch with an explicit host allowlist and no credentials. It should accept no redirects outside that allowlist and enforce size and type limits.
- Reuse the B2 pattern unchanged:
  - discover or preview, then save only the reviewed hash;
  - store the normalized content with provenance;
  - review strictly;
  - refresh explicitly as a new revision;
  - apply the same content checks, limits and untrusted-data rules;
  - add type-specific prompt rules only when that type is present.
- Do not add a second store, a planner or a fetch path that the client can direct.
- R.8B-B3 needs its own owner authorization. It is not started here.
