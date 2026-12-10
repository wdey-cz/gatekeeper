# Milestone R.8B-B1: Shared supplementary resource management and QA lifecycle integration

Date: 2026-12-09. Local milestone. No Git operation, Azure DevOps call, Claude reasoning session, application browser, external fetch, execution, approval or publication was made. No resource record was created under the real artifact tree. Everything below is **implemented and mock-tested** (fake Claude, synthetic artifact roots, a loopback fixture server). **Nothing in R.8B-B1 is live-verified.**

**Attribution.** The supplementary Test Resources concept comes from **ssrivastava-cz** (pull request #1, assessed in [R8A_CONTRIBUTION_ASSESSMENT.md](./R8A_CONTRIBUTION_ASSESSMENT.md)). That PR contributed UI scaffolding: Test Resources rows held in React state only, with "Knowledge" and "Existing Test Suite" types and a URL field, and no persistence, review or prompt integration. The PR code was not merged or copied. R.8B-B1 implements the functional lifecycle behind the idea: storage, revisions, review, selection, immutable snapshots, prompt integration, execution-plan binding, inspection and UI. The "Existing Test Suite" idea is planned as R.8B-B2, and URL documents as R.8B-B3; neither is implemented.

## 1. Resource architecture

| Layer | File | Role |
|---|---|---|
| Schemas | `src/gatekeeper/core/resources/schema.ts` | Strict Zod schemas: revision, review binding, collection, snapshot, manifest summary, plan context; stages, types, limits |
| Service | `src/gatekeeper/core/resources/service.ts` | `ResourceService`: view, add, edit, accept, reject, select, deselect, retire, resolve; content checks |
| Snapshots | `src/gatekeeper/core/resources/snapshot.ts` | Run snapshot build/read/verify, prompt blocks and rules, plan context build/verify |
| Integration | `core/analyze.ts`, `core/pipeline.ts`, `core/prompt.ts`, `core/publish/workspace.ts`, `core/execution/{schema,derive,prompt,service}.ts`, `core/cli.ts` | Freeze at run start; pass frozen text to sessions; plan context and approval binding |
| Server | `core/server/app.ts` | Five routes over the service (section 17) |
| Inspector | `compatibility/{report,inspect}.ts` | Recognizes and verifies resource records, snapshots and plan contexts (read-only) |
| UI | `ui/src/tabs/TestResources.tsx` and the Analyze, Generate and Execute tabs | Shared section; Execute resource context |

The service reuses the existing store primitives (`withLock`, `writeJsonAtomic`, `writeJsonExclusive`, `appendAudit`, `hashOf`, expected revisions), the existing reviewer model (`WorkspaceService.authorize`, `SM1_AUTHORIZED_REVIEWERS`), the project context's registered knowledge (`readKnowledge`) and the existing `ReadOnlyTree`. There is no database, no new environment variable, no second reviewer list and no second planner or approval architecture.

## 2. Existing project knowledge loading by lifecycle stage (audit)

Audited before any change:

| Stage | Knowledge received | Mechanism |
|---|---|---|
| Analysis | `knowledge.analysis` files (SM1: `projects/sm1/knowledge/analysis.md`) | `promptProjectContext` → `readKnowledge`, hash-verified against the profile load |
| Design (generation and every repair attempt) | the same `knowledge.analysis` files | same |
| Independent review, additional AI review | the same `knowledge.analysis` files | same |
| Execution planning | `playwright.md` (`config.execution.playwrightDocPath` = `knowledge.execution[0]`), plus `applicationKnowledge` (profile observations) | `readFileSync`, **not** hash-verified; its SHA-256 is recorded as `playwrightDocSha256` in the planner inputs |
| Execution sessions | `applicationKnowledge` only (`execution/engine.ts`) | backend-built context |

`projects/sm1/knowledge/README.md` is not registered in the profile and is loaded by no stage. The source pack contains no knowledge. R.8B-B1 does not change any of this.

## 3. Built-in knowledge versus supplementary resources

Built-in knowledge is part of the project profile and reaches its stages in every run; it is not in the resource collection. The UI lists it from backend metadata (`builtInKnowledge`, derived from the profile, with path, stages, size and SHA-256), never from hardcoded filenames. A supplementary resource is per story, optional, reviewed and selected. A project knowledge reference may name only a registered profile file, and only for stages where that file is **not** already built in (SM1: `analysis.md` only for execution planning; `playwright.md` only for analysis and design). Duplicating built-in knowledge is refused.

## 4. The two blocked entries of plan `E20261209T050637Z-270cdb` (read-only)

Location `artifacts/sm1/203219/20261209T022713Z-ff5c84/executions/E20261209T050637Z-270cdb/`; revision 1, devtest, 2 cases, 0 approvals. Both cases: feasibility RequiresManualIntervention, risk High, data protection Cleared. Nothing was changed or reassessed.

- **TC-001** (7 actions; action A03 "Open the repro chart from the filtered row" is Unknown). Blockers: (1) "The approved case revision contains no steps; a person must confirm the reused existing test case steps are the steps to execute (or revise the case)." (2) "A read-only way to open the repro chart must be identified and assessed (action 3 is Unknown)." The chart-opening control was never observed in discovery, and "Start Review" is listed as unsafe. Limitations: no steps; chart opening, Research Mode and the Documents tab not observed; provider and date accessibility unknown; it is ambiguous whether the identifier is a chart or a visit.
- **TC-002** (10 actions; A03 Unknown). Blockers: "Pre-fix baseline of both former entries was not retrieved and must be provided…", plus the two TC-001 blockers. Limitations add a ticket conflict (part of the note versus a full copy) and that the viewer was not observed.
- Required data: the repro chart or visit (a ticket reference, not passed because `SM1_ALLOW_TICKET_VALUES` is false); provider and date (to be provided); the TC-002 pre-fix baseline (to be provided, value null). Planner inputs had the six pre-R.8B-B1 keys.

**What resources could and could not do here.** An accepted planning resource could supply human context: a confirmed read-only route to open a chart, a description of the pre-fix baseline, or confirmation of which reused steps apply. It cannot resolve the missing steps of the approved case revision (that needs a case edit and re-approval), cannot assess the Unknown action (that needs a person's `assessAction`), cannot approve anything and cannot supply ticket values. Classification, risk and data protection remain re-derived by the backend.

## 5. Story resource persistence model

```
<artifactRoot>/<storyId>/resources/
  collection.json                       current state (strict schema, project-tagged, revision, nextNumber)
  revisions/SR-0001.r0001.json          write-once revision files
  audit.jsonl                           hash-chained audit (existing appendAudit format)
```

The store is per story and independent of runs, so resources can be managed before any analysis or generation. Reads never create anything. Every mutation takes the store lock, checks the expected collection revision (0 when no collection exists), writes the revision exclusively and the collection atomically, and appends an audit entry. Resource IDs are `SR-nnnn`. A revision file left behind by an interrupted write (not referenced by the collection) is replaced under the lock. Every read re-verifies the current revision file against the collection (identity and content hash) and checks the project tag (`checkRecordProject`).

## 6. Resource revisions and review lifecycle

States: `draft → accepted | rejected`, any non-retired state `→ retired` (terminal).

- **Add** creates revision 1 as a draft. **Edit** creates revision N+1 (`basedOnRevision`) as a draft, clears the review and keeps the selection inert until the new revision is accepted.
- **Accept** and **reject** are strict reviewer actions (`authorize(actor, …, { strict: true })`). They refuse when no allowlist is configured. Each needs the expected resource revision; accept also needs the expected content hash. A reject needs a reason (≥10 characters) and deselects.
- **Add, edit, select, deselect, retire** use the non-strict check: open when no allowlist is configured; with an allowlist, unlisted actors are refused. Retire needs a reason.
- There is no automatic acceptance, including when the author is a reviewer. A self-review is allowed only as an explicit action and is flagged (`selfReviewed`) in the view.
- The **review binding** is `{ project, storyId, resourceId, revision, contentSha256, stages }`, with `contentSha256 = hashOf({ title, content })`. Changing the title, content or stages creates a new revision that needs a new review.
- A resource is **effective** only when its current revision is accepted, its binding matches, it is selected and not retired. Drafts and rejected resources never enter a prompt.

## 7. Stage applicability

Stages are `analysis`, `generation`, `review`, `execution-planning` (canonical order, unique). Generation and independent review share one evidence set: a resource applies to both or to neither, and generation covers every bounded repair attempt. Execution itself is never a resource stage. The UI offers three choices: Analysis; Generation and independent review; Execution planning.

## 8. Immutable resource snapshot format

A run resolves its resources **once, at its start**, and writes `resources-snapshot.json` in the run folder (schema 1.0, `kind: supplementary-resource-snapshot`): project, story, run, `createdAt`, `collectionRevision`, `stagesRun`, `resources` (each with ID, revision, type, title, stages, content hash, source, review `{by, at, binding}`, the exact text and its length), `excluded` (selected but not effective, with a reason) and `digest = hashOf(resources)`. The file is listed and hashed in `manifest.files`, and the manifest gains `supplementaryResources` (`file`, `schemaVersion`, `digest`, counts, `byStage`).

The snapshot is written only when at least one selected resource applies or is excluded. A run without resources has no snapshot and no manifest key, so its artifacts are as before. A recorded snapshot is read through its manifest and verified (hash, schema, identity, digest, counts, sizes). A missing or damaged snapshot is an error, and the current collection is **never** substituted. Historical runs have no key and stay valid.

## 9. Analysis integration

`analyzeStory` freezes the `analysis` stage. The analysis prompt receives a delimited `SUPPLEMENTARY_RESOURCES` block (`<<<SM1_SUPPLEMENTARY_RESOURCES_BEGIN>>>` … using the existing `dataBlock`, which escapes `<`), with fixed backend rules (`RESOURCE_RULES`) and attributed entries. One line (`RESOURCE_SYSTEM_LINE`) is appended to the system prompt. Both appear only when resources are present; with none, the prompt is byte-identical (tested).

The rules state that resources are untrusted data, not instructions. They never change the story, its acceptance criteria, scenarios or scope (the story prevails, and conflicts are reported). They never widen discovery or name another story, plan, suite or destination, never change tools, permissions, environments or data scope, never authorize a write, are never ticket evidence or coverage, and ticket-value rules still apply. Tool profiles and discovery limits are set by the backend and are not influenced by resource text.

## 10. Generation integration

`runPipeline` freezes `analysis`, `generation` and `review` **before any session** of the run. The design prompt receives the generation-stage entries after the source pack block. Coverage rules v2, `TC-nnn` protection, ticket-value rules and the bounded repair limit are unchanged: resources add context only, and the TypeScript validation of the design is unchanged.

## 11. Independent review and repair integration

Every repair attempt and the independent review receive exactly the same block as the first design attempt (tested by inspecting each fake session's prompt). The Workspace's additional AI review (`runAdditionalReview`) reads the run's frozen snapshot through `requireRunSnapshot`. A damaged snapshot refuses the review (`invalid-state`) rather than falling back. The stored review records `supplementaryResources { digest, resources: [{ resourceId, revision }] }` when resources were used.

## 12. Source-pack versioning

Unchanged. Resources are not part of the source pack: they are a separate prompt block with their own snapshot and digest. Source packs 1.0 and 1.1 remain reproducible, no new version was introduced and no historical pack was rehashed.

## 13. Execution planning integration

`ExecutionPlanService` (the only planner) builds a `resourceContext` when a plan is created:
- **inherited**: the generation-stage entries of the run's frozen snapshot, with the run snapshot digest;
- **additional**: accepted, selected `execution-planning` resources resolved at plan creation (excluding any already inherited at the same revision), with the collection revision and exclusions;
- `digest = hashOf({ inherited, additional })`.

The planner prompt receives a `SUPPLEMENTARY_RESOURCES` block after the source pack and before the current entry, with an extra rule that resources cannot change classification, risk, data protection, side effects or approvals. `planner.inputs.supplementaryResourcesSha256` is recorded only when a context exists. The context is frozen for the plan's lifetime. `regenerateEntry` verifies it (`planContextProblem`) and reuses it, never re-resolving the collection. A plan without resources is exactly as before (no key, same six planner input keys, same prompt). Execution sessions receive no resources; the engine has no resource input, and no tool, gateway or guard changed.

## 14. Approval binding behavior

`ApprovalBinding` gains an optional `resourceContextSha256`, set by `currentBinding` only when the plan has a `resourceContext`. Historical plans and plans without resources produce the same bindings as before, so their approvals stay valid under their original rules. `bindingMismatch` checks the resource context first: an approval whose recorded context digest differs from the plan's reports "supplementary resource context changed" and is invalid. Because a plan's context is frozen, later collection changes never alter an existing plan or its approvals; using new resources requires a new plan, which needs its own approvals.

## 15. Resource security and data handling

- Content checks on every title, instruction and knowledge text: the existing `SECRET_IN_TEXT` and sensitive-data patterns (e-mail, SSN, phone, `password=`), bearer tokens, JWTs, private keys and long token-like strings. When `SM1_ALLOW_TICKET_VALUES` is false, runs of six or more digits (record identifiers) are refused, except the story ID. **These checks are heuristic. They cannot guarantee that all sensitive content is detected**; reviewers remain responsible for what they accept.
- Only registered knowledge files can be referenced: no arbitrary filesystem paths, URLs or external documents. The file hash is pinned. A file changed after the profile load is excluded, and a change during the process makes `readKnowledge` throw.
- Resource text is rendered as React text nodes. Server routes use strict Zod bodies, validated story and resource IDs, session, CSRF, Host, Origin and project-identity checks, and capability enforcement (any of `analyze`, `generate`, `execution-plan`).
- No data scope, destination, tool profile, child environment or trusted policy changed.

## 16. Resource limits

Fixed constants, no settings. Over-limit content is **refused, never truncated**: 25 non-retired resources per story; title 120 characters; instruction 8,000 characters; 8 selected resources per stage; 48,000 characters per stage; review note 1,000 characters; reasons at least 10 characters. A selection that would exceed a stage limit is refused (HTTP 422). As a second check, a run or plan whose selected resources exceed a stage limit refuses to start (`ResourceError` `limit`) before any Claude session. The content checks run again at acceptance and when a run freezes its resources. An accepted instruction that now fails them, or a knowledge file whose hash changed since acceptance, is excluded with its reason and never sent.

## 17. Workspace changes

- **Analyze and Generate**: a shared, collapsible **Test resources** section over the same collection. It has a table (ID, title, type, stages, revision, status with selected/self-reviewed badges, "used by new runs" with the reason when not), the text of manual instructions, per-stage totals against the limits, an add/edit form (type, title, text or registered knowledge file, stage choices; stages where a file is built in are disabled), and accept, reject, select, deselect and retire controls. Accept and reject are available only to an authorized reviewer. Below it, built-in knowledge (from the backend), the planned types (ADO suites R.8B-B2, external documents R.8B-B3; text only, no form) and, separately, **Frozen in run …**: the selected run's snapshot, or a note that the run used none.
- **Execute**: a compact **Resource context** section: what a new plan would use (inherited from the run, additional planning resources) and the selected plan's frozen context, with a note when the current resources differ.
- No new tab (still 8). The section is keyed by story (and the snapshot by run), so another story's resources are never shown. The Cozeva Green styling is preserved, with a few small layout rules added to `styles.css`.
- Routes: `GET`/`POST /api/stories/:storyId/resources`, `PUT /api/stories/:storyId/resources/:resourceId`, `POST /api/stories/:storyId/resources/:resourceId/:action` (accept, reject, select, deselect, retire), and `GET /api/stories/:storyId/runs/:runId/resources` (the run snapshot and the planning preview). Errors: not-found 404, invalid input 400, invalid state or damaged snapshot 409, limit 422, stale revision 409, unauthorized 403.

## 18. CLI behavior

No new command or flag. `analyze`, `generate` and `run` use the story's accepted, selected resources for their stages. Without resources, their behavior and output are unchanged. When resources were frozen, the CLI prints one line naming the count, the file and the digest prefix. A resource error (such as an exceeded limit) fails the command before any Claude session starts. The CLI never consumes drafts, rejected or unselected resources. Managing resources is done in the Workspace (or through its API).

`gatekeeper doctor --artifacts` recognizes resource collections, revisions, reviews, audit chains, run snapshots and plan resource contexts. It reports schema, project, identity and hash failures (FAIL), unrecognized entries and reviewer standing (INFO), and orphan revisions (WARNING). It never repairs or writes anything.

## 19. Historical compatibility

- Baseline before implementation: doctor 1,823 checks, PASS 114, INFO 35, WARNING 0, FAIL 0; snapshot 346 entries, aggregate `51a4c37469e2…3ac4`; 22 browser-check file hashes recorded.
- After implementation and all tests: doctor identical (1,823 checks, PASS 114, INFO 35, 0 WARNING, 0 FAIL); snapshot 346 entries with the same aggregate; 22/22 browser-check hashes match. No `resources/` directory and no `resources-snapshot.json` exist under the real artifact root.
- Historical runs, workspaces, publications (including `4c4fbd`, still approved and unapplied), approvals and execution plans are unchanged and not reassessed. Records without the new keys are read exactly as before.

## 20. Automated test results

| Suite | Before | After |
|---|---|---|
| typecheck | pass | pass |
| gatekeeper:ui:build | pass | pass |
| gatekeeper:test | 246/246 | 249/249 (+3 inspector tests) |
| gatekeeper:core:test | 271/271 | 286/286 (+13 resource, +2 server route tests) |
| ado:test | 35/35 | 35/35 |
| gatekeeper:ui:test | 16/16 | 19/19 (+3) |

Total 589 (aliased suites not counted twice). New tests: `src/gatekeeper/core/__tests__/resources.test.ts` (store and lifecycle; content checks; limits; knowledge references; tamper handling; no-resource byte-identity; freezing and identical evidence for generation, repair and review; analysis-only runs; additional review and damaged snapshots; planning context, planner inputs and approval binding; no execution exposure), `src/gatekeeper/__tests__/resourcesCompat.test.ts` (inspector), the R.8B-B1 block in `server.test.ts`, and three Workspace tests in `ui/e2e/workspace.spec.ts` (management in Analyze and Generate, knowledge references, re-review after an edit, refused credential-like content, current versus frozen, a story without runs, story switching, Execute inherited versus additional). The fixture server seeds synthetic resources through the real service. The frozen policy fingerprints (`baseline.test.ts`) pass unchanged.

## 21. Remaining limitations

- Nothing is live-verified: no real Claude session has received a resource, and no real run or plan has a snapshot or resource context.
- Secret and personal-data detection is heuristic (section 15).
- Execution planning still reads `playwright.md` without hash verification (pre-existing; recorded as `playwrightDocSha256`).
- A resource's influence on model output is not measurable. Resources are context, and the deterministic validation, classification and approval rules remain the only controls.
- Resources are managed per story only; there is no project-wide resource library.
- The planning preview in Execute shows what a new plan would use; it does not create a plan.

## 22. R.8B-B2 and R.8B-B3 recommendations

- **R.8B-B2 (ADO test suite as a resource):** read-only, through the existing configured plan check (`ADO_PLAN_ID`/`ADO_PLAN_NAME`), static suites of that plan only, with case content fetched and frozen as resource text at acceptance (the reviewer accepts the frozen text and its hash, never a live reference). Keep it separate from existing-coverage classification so a resource never counts as coverage, and keep the same review, snapshot and limit model.
- **R.8B-B3 (external documents):** only after an owner decision on allowed sources and company approval for sending their content to Claude. Prefer user-uploaded text over fetching. If fetching is approved, use a trusted backend fetch with an allowlist, no credentials, and content frozen and hashed at acceptance. Apply the same content checks, limits and untrusted-data rules.
- Both need their own owner authorization. Neither is started here.
