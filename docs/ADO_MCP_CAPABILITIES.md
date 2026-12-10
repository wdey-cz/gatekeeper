# ADO MCP Capability Discovery: SM1 Aification

> **Historical record.** The organization, project, plan, suite, story and case IDs in this document are evidence from the dated discovery. They are not configuration, defaults, reference hints or authorization. The tools and runtime sessions take their target only from `ADO_ORG`, `ADO_PROJECT`, `ADO_PLAN_ID` and `ADO_PLAN_NAME` (see `.env.example`); do not reuse any ID from here.

- Scope: Azure DevOps Standard MCP server, organization `Vatica`, project `Portfolio`
- Date of discovery: 2026-12-03
- Method: MCP tools only. No az CLI and no direct REST. Everything below was read-only; nothing in Azure DevOps was created, updated or deleted.

## Legend

| Label | Meaning |
|---|---|
| **VERIFIED** | Called in this session and returned real data |
| **SCHEMA-ONLY** | Present in the loaded schema, but not called because it is a write and the exercise was read-only |
| **UNSUPPORTED** | No tool or action in the loaded schemas covers it |

Writes cannot be verified under the read-only constraint. Every write capability below is SCHEMA-ONLY. A first controlled write test is needed before relying on any of them (see "Next steps").

---

## 1. Tool inventory relevant to this project

Schemas loaded and inspected (17 tools). Prefix on every name: `mcp__claude_ai_Azure_DevOps_Standard__`.

| Tool | Actions (from schema) | Read/Write |
|---|---|---|
| `core_list_projects` | (none; paginated) | R |
| `wit_work_item` | `get`, `get_batch`, `list_comments`, `my`, `list_revisions`, `list_for_iteration`, `get_type` | R |
| `wit_work_item_write` | `create`, `update`, `update_batch`, `add_child` | W |
| `wit_work_item_link_write` | `link`, `unlink`, `link_to_pull_request`, `add_artifact_link` | W |
| `wit_work_item_comment_write` | `add`, `update` | W |
| `wit_work_item_attachment` | download by attachment GUID | R |
| `wit_work_item_attachment_upload` | upload base64 content (max 20 MB decoded) | W |
| `wit_work_item_attachment_link` | attach uploaded file to a work item | W |
| `wit_query` | `get`, `get_results`, `search`, `list`, `wiql` | R |
| `search_workitem` | text search with filters | R |
| `testplan` | `list_plans`, `list_suites`, `list_cases` | R only |
| `testplan_test_run` | `get_results` | R |
| `testplan_test_run_write` | `create_run`, `update_results`, `complete_run`, `update_test_point_outcome` | W |
| `testplan_show_test_results_from_build_id` | by build ID | R |
| `wit_backlog` / `wit_backlog_write` | list / reorder | R / W |
| `work` | iterations, team settings, capacity | R |

Present on the server but **schemas not loaded or inspected** (out of scope for the workflow): `core_list_project_teams`, `pipelines_*`, `repo_*`, `search_code`, `search_wiki`, `wiki*`.

Key observation: the `testplan` tool is **read-only**. There is no tool that creates a test plan or suite, or adds a test case to a suite.

---

## 2. Tool schemas: required arguments

| Tool / action | Required | Notable optional |
|---|---|---|
| `wit_work_item` / `get` | `action`, `id` | `project`, `expand` (All/Fields/Links/Relations/None; cannot combine with `fields`), `fields`, `asOf` |
| `wit_work_item` / `get_batch` | `action`, `ids` (int array) | `fields`, `expand` |
| `wit_work_item` / `list_comments` | `action`, `project`, `workItemId` | `top` |
| `wit_work_item` / `get_type` | `action`, `project`, `workItemType` | |
| `wit_work_item_write` / `create` | `action`, `project`, `workItemType`, `fields` (array of `{name, value, format?}`) | `format`: Markdown or Html for multiline fields |
| `wit_work_item_write` / `update` | `action`, `id`, `updates` (array of `{op, path, value}`) | `Test /rev` op for optimistic concurrency |
| `wit_work_item_write` / `update_batch` | `action`, `batchUpdates` | |
| `wit_work_item_write` / `add_child` | `action`, `project`, `parentId`, `items` | items carry only title, description, areaPath, iterationPath |
| `wit_work_item_link_write` / `link` | `action`, `id`, `linkToId` | `linkType` (default `related`), `comment`, `project` |
| `testplan` / `list_plans` | `action`, `project` | `filterActivePlans` (default true), `includePlanDetails`, `continuationToken` |
| `testplan` / `list_suites` | `action`, `project`, `planId` | `continuationToken` |
| `testplan` / `list_cases` | `action`, `project`, `planId`, `suiteId` | `continuationToken` |
| `testplan_test_run` / `get_results` | `action`, `project`, `runId` | `detailsToInclude` (None/Iterations/WorkItems/Point/SubResults), `outcomes`, `skip`, `top` |
| `testplan_test_run_write` / `create_run` | `action`, `project`, `name`, `planId`, `pointIds` (comma-separated string) | `comment` |
| `testplan_test_run_write` / `update_results` | `action`, `project`, `runId`, `results` (JSON string array) | each result: `id` and `outcome` required; `comment`, `state`, `failureType`, `stepResults` or `iterationDetails` |
| `testplan_test_run_write` / `complete_run` | `action`, `project`, `runId` | `name`, `comment` |
| `testplan_test_run_write` / `update_test_point_outcome` | `action`, `project`, `planId`, `suiteId`, `testPointIds` | `outcome` (Passed/Failed/Blocked/NotApplicable/Paused), `resetToActive` |
| `wit_work_item_attachment_upload` | `project`, `fileName`, `contentBase64` | 20 MB decoded limit |
| `wit_work_item_attachment_link` | `project`, `workItemId`, `attachmentUrl` | `comment` |

Schema quirks worth knowing:

- `wit_work_item_link_write` documents `linkType` as "defaults to `related` and supports `hyperlink`". It does not enumerate other work item link types. Whether `Tests` / `Tested By` can be passed is **not stated in the schema and is unverified**.
- `update_results` documents that **tests containing shared steps are not supported**.
- `update_results` result `id` is "typically 100000 for single-result runs". This is documented behavior, not verified.
- `complete_run` sets the state automatically: Completed if all results have outcomes, otherwise Aborted.

---

## 3. Workflow-to-tool mapping

| # | Workflow step | Tool / action | Status |
|---|---|---|---|
| 1 | Accept story ID or URL | None (client-side parsing of the ID) | n/a |
| 2 | Fetch complete user story | `wit_work_item` / `get` with `expand=All` | **VERIFIED** |
| 3a | Parent feature / epic | `get` or `get_batch` following `System.Parent` | **VERIFIED** (189489 -> Feature 188399 -> Epic 188009) |
| 3b | Related stories, bugs, spikes, children | `relations` array in `get` expand=All, then `get_batch` | **VERIFIED** |
| 3c | Comments | `wit_work_item` / `list_comments` | **VERIFIED** (returns HTML) |
| 3d | Acceptance criteria and scenarios | Field `Microsoft.VSTS.Common.AcceptanceCriteria` (HTML) | **VERIFIED** (no separate "scenarios" field; they are inside the AC HTML) |
| 3e | Attached images | `wit_work_item_attachment` by GUID | SCHEMA-ONLY (GUIDs seen in HTML, download not called) |
| 4 | Generate test cases | Client-side (LLM) | n/a |
| 5 | Create test cases | `wit_work_item_write` / `create`, type `Test Case`, `Microsoft.VSTS.TCM.Steps` as XML | **SCHEMA-ONLY** |
| 6 | Find plan "Combined Co Test Case Repository" | `testplan` / `list_plans` | **VERIFIED** |
| 7 | Discover suite hierarchy | `testplan` / `list_suites` | **VERIFIED** (flat list with parent references; client builds the tree) |
| 8a | Reuse existing suite | `list_suites` | **VERIFIED** |
| 8b | **Create new static suite** | None | **UNSUPPORTED** |
| 9 | **Add test cases to suite** | None | **UNSUPPORTED** |
| 10 | Link test case to story | `wit_work_item_link_write` / `link` | **SCHEMA-ONLY, partial** (see section 8) |
| 11a | Retrieve test case IDs | From the `create` response | SCHEMA-ONLY |
| 11b | Retrieve suite IDs | `list_suites` | **VERIFIED** for existing suites |
| 11c | Retrieve test point IDs | `list_cases` -> `pointAssignments[].id` | **VERIFIED** (only for cases already in a suite) |
| 12 | Create test runs | `testplan_test_run_write` / `create_run` | SCHEMA-ONLY |
| 13 | Publish outcomes (Passed/Failed/Blocked) | `update_results`, or `update_test_point_outcome` | SCHEMA-ONLY |
| 14a | Upload evidence | `wit_work_item_attachment_upload` + `wit_work_item_attachment_link` | SCHEMA-ONLY, **work item attachments only** |
| 14b | **Attach evidence to a test result or test run** | None | **UNSUPPORTED** |
| - | Read existing run results | `testplan_test_run` / `get_results` | Callable; no run data found (see section 5) |

---

## 4. Read-only validation results

### 4.1 User story 189489

| Field | Value |
|---|---|
| Type / State | User Story / Accepted |
| Title | Display XML Documents as Readable Text in Orion Research Mode |
| Area / Iteration | `Portfolio\Combined Platform` / `26-Q4 Sprint 5` |
| Story points | 3 |
| `Custom.Product` | **Orion** |
| `Custom.ProductOwner` | present |
| Comment count | 6 (all retrieved) |
| Description | Retrieved in full (HTML). Contains background, test environment (devtest), visit ID, EMR, in scope, out of scope, a note that it depends on Spike 189490, and an embedded image |
| Acceptance criteria | Retrieved in full (HTML). Three scenarios in Given/When/Then form (display XML as readable text; preserve content; maintain existing behavior for other content types), plus Definition of Done and Dependencies sections |

The acceptance criteria are stored as nested HTML lists (`<ol>`, `<li>`). Any consumer needs an HTML-to-text step to extract scenarios cleanly.

### 4.2 Hierarchy and relations

```
Epic 188009   2026 Q4 P2: Orion VCC UX/UI Efficiency
  Feature 188399   Research Mode Enhancements
    User Story 189489   Display XML Documents as Readable Text in Orion Research Mode
      Task 192934 Code Review, 192935 Development Work, 192936 Grooming,
           192937 QA Testing, 192938 Test Case Authoring, 199382 Code Review (closed)
      Test Case 202918   Verify application/Xml in readable text   (child link)
      Related: Spike 189490 (Closed; also a Predecessor link)
      Related: User Story 188810 (Closed, area "QA SM1")
```

- `relations` also included artifact links (commits, 2 pull requests, release environments). These come back as `ArtifactLink` entries.
- One related item (188810) is in a different area path (`Portfolio\QA SM1`), so related-item discovery should not filter by area.
- A test case (202918) is already attached to this story, so a "find existing coverage" step is needed before generating new cases.

### 4.3 Test plan and suites

- Plan: **Combined Co Test Case Repository**, plan ID **173585**, **root suite ID 173586**, state Active, area `Portfolio\Combined Platform`.
- A second plan named "Combined Co Regression" (ID not recorded here) also exists. Match by exact name.
- **ID trap:** `list_plans` returns `rootSuite.id` (173586) near the plan `id` (173585). Calling `list_suites` with 173586 returned "Test plan 173586 not found". The plan ID is the top-level `id` (173585).
- `list_suites` returned 62 suites in one page (no continuation token seen). Pagination was not exercised beyond that.
- Hierarchy is returned **flat**, with `parentSuite` references. The client must build the tree.
- Suite types seen: `StaticTestSuite`, `DynamicTestSuite`, `RequirementTestSuite`.
- The plan's default configuration is "Windows 10" (configuration ID 13).

Top levels of the hierarchy (IDs in parentheses):

```
Combined Co Test Case Repository (173586)
|- Compass (173589, static)
|   |- Clinical Chart Review (173592, dynamic)
|   |- Quality Improvement (174445, dynamic)
|   |- Login and Logout (174570, dynamic)
|   |- All Workflows (174919, dynamic)
|   |- Pegasus (178731), Backend testing (188111),
|      Clinical Review Trainee (196942), Eligibility (202372)   (static)
|- Interop (174303, static): 13 static child suites
|- Orion (178730, static)
|   |- Conditions and Supported Evidence (178732, dynamic)
|   |- Research tab (178982, dynamic)
|   |- Research Mode (187685, static)  <- natural home for story 189489
|   |- Clinical Work Queue (184460), Encounter-in-flight (charts) (187171),
|      ICD-10 codes (187203), Conditions (187624), DxCat (API) (192168),
|      Orion System Health page (192461), MEAT (192576),
|      Supporting Evidences (192627), Elsevier Medication-to-Condition (192772),
|      Medications (193759), Seeding Data in Orion (194123),
|      Orion's Header (196106), Labs (200363), Imaging (200372)   (static)
|- Cozeva (187158, static)
|- Pegasus (187200, static): 2 dynamic children
|- Nova (189048, static): Risk Gap, UserStory# suites, and 11 RequirementTestSuites
```

- **Orion** = suite 178730 and **Compass** = suite 173589. Both exist as static suites directly under the root.
- Only the first two levels were printed. I did not recurse beyond what the flat list showed.
- Dynamic suites (query-based) cannot have cases added manually. A suite-selection step must choose static suites only.

### 4.4 Existing test case structure

Test case 202918 ("Verify application/Xml in readable text") and the 18 cases in suite 187685 (Research Mode) were inspected. 202918 is the only one whose full field set was retrieved.

Fields observed on 202918:

| Field | Value / format |
|---|---|
| `System.WorkItemType` | `Test Case` |
| `System.State` | `Completed` (type states: Design, Ready, Completed; default Design) |
| `System.AreaPath` / `IterationPath` | `Portfolio\Combined Platform` / `Portfolio\Combined Platform` |
| `Microsoft.VSTS.Common.Priority` | 2 (default 2) |
| `Microsoft.VSTS.TCM.AutomationStatus` | `Not Automated` |
| `Custom.Product` | `Orion` |
| `Custom.FunctionalArea` | `Orion - Research` |
| `Custom.TestCaseCategory` | `Regression` |
| `Custom.ExternalAutomation` | `Not Automated` |
| `Custom.ReleaseTarget` | `Unassigned` (default) |
| `System.Parent` | 189489 (the story) |
| `Microsoft.VSTS.TCM.Steps` | XML in an HTML-flagged field |

Other custom fields on the Test Case type, not set on 202918: `Custom.Components`, `Custom.SubFeatureModuleList`, `Custom.TestCaseReviewStatus`. Also `Microsoft.VSTS.TCM.Parameters` (not set). None of these has `alwaysRequired` true except `System.State`. The metadata did not expose allowed-value lists for the custom fields (`allowedValues` was empty in the response), so valid picklist values for `Custom.Product`, `FunctionalArea` and the others **must be learned from existing cases**. I have not confirmed whether they are picklists.

**Steps representation** (`Microsoft.VSTS.TCM.Steps`, decoded):

```xml
<steps id="0" last="3">
  <step id="2" type="ActionStep">
    <parameterizedString isformatted="true">&lt;div&gt;...Precondition: ...&lt;/div&gt;</parameterizedString>
    <parameterizedString isformatted="true">&lt;div&gt;&lt;p&gt;&lt;br&gt;&lt;/p&gt;&lt;/div&gt;</parameterizedString>
    <description />
  </step>
  <step id="3" type="ValidateStep">
    <parameterizedString isformatted="true">&lt;div&gt;&lt;p&gt;Open a chart...&lt;/p&gt;&lt;/div&gt;</parameterizedString>
    <parameterizedString isformatted="true">&lt;p&gt;Able to see a clinical document...&lt;/p&gt;</parameterizedString>
    <description />
  </step>
</steps>
```

- Each `<step>` has two `parameterizedString` children: the **first is the action**, the **second is the expected result**.
- Content is HTML that is itself XML-escaped.
- `id` values are sequential from 2; `last` on the root equals the highest step ID.
- `ValidateStep` is the type of a step that has an expected result; `ActionStep` is a plain action.
- This existing case put its precondition in step 1 as free text. There is no dedicated precondition field visible.

Via `list_cases`, `workItemFields` came back as **empty arrays** for every field, including steps. So `list_cases` gives case IDs, names, order, and test points, but **not** field values. A separate `get` / `get_batch` is needed for steps.

### 4.5 Test points and run results

- **Test points: retrievable only indirectly.** `list_cases` returns `pointAssignments[]` per case with point `id`, `configurationName` / `configurationId`, and `tester`. Examples: case 202918 -> point 737581 in suite 187685 (configuration Windows 10, ID 13). No dedicated "list test points" action exists, and no current-outcome field was visible in the response.
- **Existing run results: not retrievable by discovery.** `get_results` needs a `runId`, and no tool lists runs. I called it once with `runId=1` and got `[]`. That does not tell me whether run 1 is empty or does not exist, and I did not probe further. The tool is **callable but unproven against real data**.
- `testplan_show_test_results_from_build_id` is for automated build results, and was not called.

---

## 5. Limitations (summary)

1. **Cannot create a suite** (workflow step 8). No tool or action.
2. **Cannot add a test case to a suite** (step 9). No tool or action. Without it, a created test case has no test point, so `create_run` (which needs `pointIds`) has nothing to run against.
3. **Cannot list test runs**, so existing results can only be read if the run ID is already known.
4. **No standalone test point query.** Points are visible only through `list_cases` for a given suite.
5. **Evidence attachments are work-item-only.** Nothing attaches to a test result or run. Workaround: attach to the test case work item or the story, or add a link in the result `comment`.
6. **`testplan` is read-only.** No plan/suite create, update, delete or clone.
7. **`list_cases` returns no field values.** Steps need a second call.
8. **Large responses.** `list_plans`, `list_suites` and `get_type` each exceeded the tool output limit (about 105k, 63k and 133k characters) and were spilled to a file. Programmatic consumers should expect to parse these, and `list_plans` should use `includePlanDetails=false` and `filterActivePlans=true`.
9. **Rich-text handling.** Description, AC, comments and steps are HTML (steps are HTML inside XML). Write operations accept `format: Markdown` on multiline fields, but whether Markdown works for the **Steps** field is **unverified**, and Steps is XML.
10. **Shared steps unsupported** in `update_results`.
11. **Link type for coverage is unverified.** See section 8.
12. **Mixed ID spaces.** Plan ID, suite ID, test case (work item) ID and test point ID are distinct numbers that sit close together. Persisting them with explicit names is essential.

---

## 6. Authentication and permissions

I could not inspect the permission model through the tools, so this section is partly inference. **Verify with your Azure DevOps administrator.**

- Authentication appears to be handled by the MCP connector as the signed-in user. All read calls above succeeded under that identity. I did not observe a separate service credential.
- Reads need access to the `Portfolio` project plus Test Plans read.
- Writes would likely require, at a minimum: **Edit work items in this node** on the target area path (create and link test cases); **Manage test suites** and **Manage test plans** in the Test Plans area (not needed if suites are created elsewhere, but needed by whatever fills the gap); **Create test runs** and **Edit test run results**; permission to add work item attachments.
- Area path matters. The story is in `Portfolio\Combined Platform`; a related story is in `Portfolio\QA SM1`. New test cases should use the same area path as existing cases for the target suite.
- **Test Plans access level.** Many test-plan write operations require a Basic + Test Plans (or equivalent) license. This is my understanding of Azure DevOps licensing and should be confirmed.
- Not tested: whether the connector's identity actually has any write permissions.

---

## 7. Operations needing an alternative integration

| Gap | Candidate alternative | Note |
|---|---|---|
| Create static suite under Orion/Compass | Azure DevOps Test Plan REST API (suite create) | The existing repo has `playwright-test-automation/src/utils/ado/adoClient.ts`. I did **not** open it; check whether it already wraps these calls |
| Add test cases to a suite | Azure DevOps Test Plan REST API (suite test case add) | Same |
| List test runs | Test Management REST API (runs query) | Needed only if you want history before writing |
| Attach evidence to a test result | Test run attachments REST API | Otherwise use work item attachments |
| Verified `Tested By` coverage link | Work item update with a typed relation | Possibly doable through `wit_work_item_write` / `update` (see section 8) |

These are from my knowledge of the Azure DevOps API surface. I did not exercise them, and exact endpoint names and versions should be checked against Microsoft's current documentation.

---

## 8. Open items and recommended first write tests

Because nothing was written, the following must be proven on a scratch item before building on it:

1. **Create a Test Case** with a Steps XML payload via `create`, then re-`get` it and compare to the format in section 4.4. Confirm Markdown vs. HTML handling of Steps.
2. **Which link type** relates a test case to the story. Existing convention in the repo of cases: 202918 is linked as a **Parent/Child**, not as `Tests` / `Tested By`. Decide which convention to follow. Tool schema only promises `related` and `hyperlink`; try passing the `Tests` type, and fall back to a `System.LinkTypes.Related` link or a relation added through `update` with `path: /relations/-`.
3. **`create_run`** with a real point ID, `update_results` with Passed, Failed and Blocked, then `complete_run`. Check what result `id` it returns.
4. **`update_test_point_outcome`** versus the run flow. They have different side effects (the first does not create a run).
5. **Attachments:** upload and link one small file.

---

## 9. Recommended architecture (based on verified capabilities)

```
Orchestrator (TypeScript, in playwright-test-automation)
|
|- Reader (MCP, verified)
|    get 189489 expand=All -> parse AC HTML into scenarios
|    get_batch(parent, grandparent, related, children)
|    list_comments
|    existing-coverage check: children of type Test Case, plus list_cases for the target suite
|
|- Generator (LLM) -> structured test case model (title, preconditions, steps[], expected[],
|                      priority, Custom.Product, FunctionalArea, category)
|
|- Resolver (MCP, verified)
|    list_plans (filterActivePlans, no details) -> plan 173585 (by exact name)
|    list_suites -> build tree client-side; pick by Custom.Product (Orion 178730 / Compass 173589),
|    then match the functional area suite (e.g. Research Mode 187685); static suites only
|
|- Writer
|    Test cases: MCP wit_work_item_write create (after write test #1)
|    Suite create / add case to suite: **REST adapter (gap)**
|    Story link: MCP link (after write test #2)
|
|- Executor / Reporter
|    create_run -> update_results -> complete_run (MCP, after write test #3)
|    evidence: work item attachments (MCP) or REST for result-level attachments
|
|- State store (JSON file per story)
     { storyId, planId, suiteIds[], testCaseIds[], pointIds[], runId, resultIds[] }
```

Design recommendations:

1. **Use MCP for everything it covers; isolate the two unsupported operations (create suite, add case to suite) behind a small adapter interface**, so the REST implementation can be swapped for an MCP tool if one appears.
2. **Persist IDs with explicit names** (`planId` vs `rootSuiteId` vs `testCaseId` vs `testPointId`). The 173585 / 173586 mix-up in section 4.3 happened in this very exercise.
3. **Idempotency:** before creating, check the story's existing Test Case children and the target suite's `list_cases`, because story 189489 already has coverage. Dedupe by title.
4. **Default to dry-run with human approval** before any write, since all writes touch shared data.
5. **Reuse the repo's field conventions** (`Custom.Product`, `FunctionalArea`, `TestCaseCategory`, `AutomationStatus`) by sampling cases in the target suite, because allowed values were not exposed by the schema.
6. **Handle large outputs** by never calling `list_plans` with details, and by paging and parsing results programmatically instead of through model context.

---

## 10. What was and was not verified

**Verified by call:** story fetch with full relations; comments; parent feature and epic; related and child items via batch fetch; plan lookup; full suite hierarchy (62 suites); Orion and Compass suites; `list_cases` with test point assignments; existing test case field structure and steps XML; Test Case type metadata; `get_results` callable.

**Not verified (read-only constraint or no data):** every write action; link types beyond `related` / `hyperlink`; attachment download; existing run results; pagination beyond the first page; behavior of `testplan_show_test_results_from_build_id`; actual write permissions of the connected identity.

**Not inspected:** `adoClient.ts` (open in your IDE but not read, to keep this exercise to the MCP server), and the repo, pipeline and wiki tool schemas.
