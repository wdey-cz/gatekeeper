# Milestone R.8C: Final Contributor Integration Qualification and Feature Freeze

Date: 2026-12-09. Local milestone, implemented with Claude Code in VS Code, the established development agent. There were no Git operations and no live Azure DevOps, SharePoint, OneDrive or document-provider calls. The actual Claude runtime was not invoked, no application browser was opened, and Orion and Compass were not launched. Nothing was executed, approved, applied or published. No historical artifact, execution plan or knowledge file was changed. The external pull request was not touched.

## 1. Executive summary

R.8C closes the contributor-integration phase (R.8B-A to R.8B-B3) and declares a **feature freeze**.

- **Two confirmed defects were corrected, within the existing design:**
  - The single-publication detail route now applies the listing's validation.
  - Execution planning now reads `playwright.md` only as hash-verified project knowledge.
- **Narrow viewport:** the 3 px overflow at 820 px was **not reproduced** with the fixture, so the layout is unchanged.
- **New tests close coverage gaps:**
  - 4 cross-resource integration tests (all nine source kinds together);
  - 7 focused correction tests;
  - 1 Workspace qualification sweep.
- **Regression:** all suites pass (251 / 334 / 35 / 22, 642 tests). The artifact snapshot and the artifact inspection are identical to the starting baseline.
- **Deferred by owner decision:** SharePoint and OneDrive. The `fast-xml-parser` correction is also deferred, and its risk stays open and documented.

Nothing in R.8C adds live evidence. Every live capability keeps the status it had at R.8B-B3.

## 2. Starting baseline

Recorded before any change.

| Measure | Starting value |
|---|---|
| Typecheck and UI build | pass |
| Suites (`gatekeeper:test` / `gatekeeper:core:test` / `ado:test` / `gatekeeper:ui:test`) | 251 / 323 / 35 / 21 (630) |
| `doctor --artifacts` | 1,823 checks; PASS 114, INFO 35, WARNING 0, FAIL 0; 0 external operations, 0 local writes |
| `doctor --artifacts --snapshot` | 346 entries, aggregate `51a4c374…3ac4` |
| Browser-check artifacts | 22 files, byte-identical to the R.8B-B3 end state |
| Resource records under the real artifact tree | none |

**Owner-created artifacts since R.8B-B3: none.** The snapshot equals the R.8B-B3 end state, and its counts are unchanged: 3 stories, 17 runs, 8 workspaces, 16 publications and 3 execution plans. The artifacts recorded in earlier milestones were not modified. These are:
- the ff5c84 workspace approvals;
- execution plan `E20261209T050637Z-270cdb`;
- publication `4c4fbd`.

## 3. Feature-freeze declaration

From R.8C until the owner lifts it, Gatekeeper is under a feature freeze. Only the following are authorized:
- integration qualification;
- correction of confirmed defects within the existing design;
- previously identified hardening;
- regression testing;
- compatibility verification;
- documentation.

New capabilities, providers, formats, settings, workflows, tabs and optimizations are not authorized. This includes defect intelligence, ADO result publication and PDF reporting. A useful idea is recorded as a proposal and needs owner approval first. The freeze is recorded in `AGENTS.md` ("Feature freeze (since R.8C)") and in `CAPABILITY_STATUS.md`.

## 4. Confirmed corrections

| # | Defect (confirmed) | Class | Correction |
|---|---|---|---|
| 1 | The detail route `GET /stories/:storyId/publications/:publicationId` parsed the plan, but did not check the publication, story or run identity, project ownership, plan hash, approval binding, results binding or result case membership. A malformed approval surfaced as a raw schema error (400), and results were returned unvalidated. | Safety correction | The route uses the listing's own validation (section 5). |
| 2 | `ExecutionPlanService.planSession` read `playwright.md` with a plain file read. A file changed after the project was loaded was used silently, unlike every other knowledge file. | Safety correction | It reads through the existing `readKnowledge` hash check (section 6). |

There are no other corrections. One test fixture was adjusted (section 6).

## 5. Publication detail validation

**Code.**
- `core/server/views.ts`: the body of the listing's per-record validation moved unchanged into `readPublication`. `listPublications` and the new `readPublicationRecord` both call it, so there is one validation path and no new parser, schema or scanner. `readPublicationRecord` keeps the listing's other guarantees:
  - it reads only the known layout through `ReadOnlyTree`;
  - it never follows links or junctions;
  - it checks the story ID and the `PUBLICATION_ID` pattern.
- `core/server/app.ts`: the existing detail route uses it.

**Behaviour.**
- **Valid records keep the same response shape**, `{ plan, planSha256, approval, results }`. This covers legitimate incomplete states:
  - preview only;
  - approved but unapplied (as `4c4fbd` is);
  - partial, complete and failed results.
- **Invalid records** return **422 `publication-invalid`** with the listing's fixed, sanitized issues and "The stored records were not changed." No record content is returned. Invalid records include:
  - identity mismatches;
  - foreign projects;
  - a plan-hash or binding mismatch;
  - results naming cases outside the plan;
  - unparsable files.
- **A missing publication** stays 404 and **a bad ID** stays 400.
- **Records are never written, repaired or re-hashed.**

**Tests.**
- `publications.test.ts` ("R.8C: one publication read …", 3 tests):
  - every lifecycle state agrees with its listing entry;
  - 8 invalid cases withhold all records, and their issues contain no path;
  - a junction is not followed, and nothing is written.
- `server.test.ts` ("R.8C publication detail validation"):
  - the 200, 422, 404 and 400 paths;
  - the files are unchanged, and the listing agrees with the route;
  - no fake ADO request is made.

**Historical check.** All 16 real publications were read in-process, read-only, through the new reader. All are valid, and `4c4fbd` is approved with no results.

## 6. Execution knowledge integrity

**Code.** In `core/execution/service.ts`, the planner input `playwrightDocPath` must be one of the loaded project context's registered execution knowledge files. It is then read with `readKnowledge`, which verifies the hash recorded at load time.
- An unregistered path is refused.
- A changed file is refused with "… changed after the project was loaded; restart the command. Execution planning was not started." No planner session starts.

The following are unchanged:
- the planner inputs (the same six keys, including `playwrightDocSha256`);
- the prompt;
- no-resource behaviour;
- historical bindings.

In production, `playwrightDocPath` is always derived from `project.knowledge.execution[0]` (`core/config.ts`), so real configurations are unaffected. No plan was reassessed, and no knowledge file was changed.

**Tests.** `execution.test.ts` ("R.8C execution knowledge integrity", 3 tests):
- valid knowledge: the input hash equals the registered hash;
- a changed copy is refused, no planner request is made, and the earlier plan keeps its binding;
- an unregistered path is refused.

**Fixture adjustment.** Two existing tests in `resources.test.ts` failed against the correction. They combined a synthetic project with the repository's real `playwright.md`, which that project does not register. That is exactly the inconsistency the correction refuses. The fixture now points the planner at the synthetic profile's own `execution[0]`, which the resource service already treats as built-in execution-planning knowledge. No assertion was changed or weakened.

## 7. Narrow viewport result

R.8B-A observed a 3 px horizontal page overflow at 820 px for historical run `a538a1`, attributed to the execution-plan case table (`exec-case-table`).

R.8C attempt:
- **Method:** a temporary Playwright spec against the existing loopback fixture server (headless Chromium), run after the full UI suite so that approved cases existed.
- **Widths:** 760, 800, 820, 860 and 900 px.
- **States:** Execute tab with no plan, with a generated plan and case table, and with a case detail open.
- **Measure:** document `scrollWidth − clientWidth`.

**Result: not reproduced.** The overflow was 0 px in all 15 measurements. At 820 px the case table's right edge was 806 px. The probe spec and its `test-results` folder were deleted afterwards.

**Decision:** the layout is unchanged. The original overflow is probably content-dependent, from long values in the real plan. Confirming it would mean opening the Workspace on real historical artifacts, which R.8C did not do (see section 20). It can be re-checked during live browser qualification.

## 8. Cross-resource qualification

The per-type lifecycle was already covered for every type by `resources.test.ts`, `resourcesSuite.test.ts` and `resourcesDocument.test.ts`:
- create, preview, save, review, select, snapshot, refresh, retire;
- refusal paths.

The demonstrated gap was mixed-type behaviour. The new `resourcesIntegration.test.ts` (4 tests) covers it, using the real `AdoClient`, `SuiteProvider` and `WikiProvider` behind fake ADO REST.

| Qualification item | Evidence |
|---|---|
| All nine sources coexist (manual, knowledge, ADO suite, TXT, MD, PDF, DOCX, XLSX, Wiki) | One story collection with all nine accepted and selected, plus excluded draft, rejected and unselected resources. |
| Stage applicability | Per-stage totals 4 / 6 / 6 / 2 (analysis, generation, review, planning). |
| Attribution | Every entry has its fixed per-type source attribution and "an authorized reviewer". |
| Ordering and hashing | Entries are ordered by `resourceId` in every stage, and the snapshot digest is deterministic. |
| Type rules | Suite and document rules appear only when such an entry is present. |
| Limits | The existing 8-per-stage limit refuses the ninth selection for mixed types; nothing is truncated. |
| Built-in deduplication | A knowledge reference duplicating built-in knowledge is refused, and planning excludes resources already inherited from the run. |
| Exclusions | Drafts, rejected and unselected resources never reach a prompt. |
| Shared design evidence | Generation, the bounded repair and the independent review receive identical resource evidence. |
| Tool profiles | Unchanged: `ado-read` for analysis, `none` for design, repair and review. |
| Frozen snapshots and later changes | After the run starts, an edit and a retirement change neither the snapshot nor its revision files. |
| Provider metadata changes | A changed Wiki ETag creates draft revision 2, which is not effective until reviewed. |

## 9. Resource approval and snapshot integrity

- **Review strictness:** an edit needs a new review, and nothing is accepted automatically (B1–B3 tests). In the mixed collection, only accepted and selected revisions are effective.
- **Planning:** the inherited context is the run's design entries, and the only additional resource is XLSX. The suite is deduplicated as inherited, which is correct product behaviour.
  - Both planning rules are present.
  - The approval binding contains `resourceContextSha256`.
  - A later resource edit changes neither the plan nor its binding.
  - Resources never become actions.
- **Execution sessions** receive no resources. This is covered by the existing engine isolation test.
- **Historical bindings** without a resource context are unchanged. This is covered by the existing no-resource planning test, which now passes with the corrected fixture.

## 10. Workspace qualification

The new last test in `ui/e2e/workspace.spec.ts` runs on the loopback fixture server with fake ADO and fake Claude. It checks:
- **Tabs:** each of Overview, Analyze, Generate, Review, Coverage, Publish, Execute and Results renders its content or its legitimate empty state, with no error alert.
- **Settings:** the drawer opens.
- **Shared resources:** Analyze and Generate show identical shared Test resources rows, and the run's frozen snapshot is shown apart from the current resources.
- **Unavailable providers:** SharePoint and OneDrive show "Not available"; they are not presented as functional.
- **Execute tab:** it shows run-scoped publication provenance and the resource context.
- **Identity:** the logo is visible. The Cozeva Green theme is unchanged, and the existing R.7B.6 theme and logo test passes.

No tab was added. No authenticated application browser was used. Approval restrictions and execution behaviour remain covered by the existing UI tests in the same suite, which all pass (22/22).

## 11. Deferred Microsoft providers

SharePoint and OneDrive are an **approved future capability**. They are **not implemented** and are **deferred by owner decision**. Nothing was implemented for them in R.8C. They remain shown as unavailable, with no schema variant or route. They need approved Microsoft authentication and are not configuration-blocked only: the owner has deferred the work. The prerequisites are in section 11 of `R8B_B3_IMPLEMENTATION.md`.

## 12. Deferred XML parser risk

`npm audit` reports a moderate finding for `fast-xml-parser` (installed version 5.11.0; the finding covers versions up to and including 5.12.0). It covers two advisories:
- GHSA-474x-hrwr-fgx4;
- GHSA-7cfw-w2rf-f3jc.

Both are quadratic-time denial-of-service issues, as recorded in `R8B_B3_IMPLEMENTATION.md`, section 13. By owner decision:
- the parser was **not** upgraded or replaced;
- `npm audit fix` was **not** run.

**The vulnerability is not resolved, and document upload is not immune to denial of service.** The existing bounds limit the input, but they do not remove the issue. These bounds are:
- the 1 MiB upload limit;
- the archive decompression limits;
- the 15 s reading limit, checked between parts.

A crafted DOCX or XLSX part could still keep one request busy. The correction is deferred during controlled local development. It **should be reconsidered before any broader deployment, and before processing untrusted Office documents.**

`@napi-rs/canvas` (an optional dependency of `pdfjs-dist`) remains installed but unused.

## 13. Regression results

All commands were run after the last change.

| Suite | Before | After |
|---|---|---|
| Typecheck (backend and UI) | pass | pass |
| UI build | pass | pass |
| `gatekeeper:test` | 251 | 251 / 251 |
| `gatekeeper:core:test` (alias `sm1:test`, not added) | 323 | 334 / 334 (+3 publications, +1 server, +3 execution, +4 integration) |
| `ado:test` | 35 | 35 / 35 |
| `gatekeeper:ui:test` | 21 | 22 / 22 (+1 qualification sweep) |
| **Total** | **630** | **642, 0 failures** |

Policy fingerprints (the `baseline.test.ts` pins) are unchanged, and no assertion was weakened.

## 14. Historical artifact comparison

| Measure | Start | End |
|---|---|---|
| `doctor --artifacts` | 1,823 checks; PASS 114, INFO 35, WARNING 0, FAIL 0 | identical; the full text output has 0 differing lines |
| Snapshot | 346 entries, aggregate `51a4c374…3ac4` | 346 entries, aggregate `51a4c374…3ac4`; all entries identical, no new or removed findings |
| Browser-check files | 22 | 22, byte-identical |
| Publication `4c4fbd` | approved, unapplied | approved, unapplied |
| Execution plans | 3, unreassessed | 3, unchanged |

## 15. Contributor integration summary

Contributor **ssrivastava-cz** (pull request #1, assessed in `R8A_CONTRIBUTION_ASSESSMENT.md`) supplied the concepts integrated as follows. The PR code was never merged or copied, and the PR was not modified.

| Milestone | Contributor concept | Integrated as |
|---|---|---|
| R.8B-A | Publication provenance | The hardened single publication listing, and the read-only Recorded publication provenance in Execute (now also guarding the detail route, R.8C). |
| R.8B-B1 | Test Resources | Shared, reviewed, revisioned supplementary resources (manual instructions and knowledge references) with per-run snapshots and plan binding. |
| R.8B-B2 | Existing test suite | `ado-suite` resources: read-only discovery and bounded retrieval from the configured plan. |
| R.8B-B3 | External documents | `external-document` resources: five upload formats and ADO Wiki pages. SharePoint and OneDrive are deferred. |

R.8C qualifies all of these together (sections 8–10). The integration phase is complete.

## 16. Consolidated capability status

Status terms:
- **I:** implemented;
- **M:** mock-tested;
- **L:** locally verified;
- **H:** historically live-verified (before R.6);
- **P:** post-productization live-verified;
- **Partial:** partially live-verified;
- **D:** deferred;
- **N:** not implemented.

| Capability | Status |
|---|---|
| Architecture, policy, configuration, CLI, artifact inspection and snapshot | I, M, L |
| Workspace (local, synthetic) | I, M, L |
| Claude runtime (restricted environment) | I, M, P (R.7B.1–R.7B.3) |
| Requirement analysis and ADO reads | I, M, H, P for one story; ancestor traversal H only |
| Generation, bounded repair, independent review | I, M, P (R.7B.3) |
| Publication preview | I, M, P (read-only, R.7B.4) |
| Publication writes and link verification | I, M, H; not P |
| Browser discovery | I, M, H; Partial (Orion only, R.7B.5); Compass not P |
| Execution planning and approval | I, M; not P |
| Execution gateway and functional execution | I, M; not live-verified |
| Supplementary resources: manual, knowledge | I, M |
| ADO suite resources | I, M; not live-verified |
| Uploaded documents (TXT, MD, PDF, DOCX, XLSX) | I, M; no real document imported |
| ADO Wiki resources | I, M; not live-verified (endpoints assumed from documentation) |
| SharePoint, OneDrive | D (owner decision); N |
| `fast-xml-parser` correction | D (owner decision); risk open |
| Defect intelligence, ADO execution-result publication, PDF reporting | N |
| Full live workflow, QAstage | Not live-verified |

## 17. Remaining live validation requirements

Each item needs its own explicit owner authorization. None is authorized by this record.

| Capability | Remaining live qualification |
|---|---|
| Supplementary resources | One accepted resource reaching a real Claude session, and a real run snapshot. |
| ADO suite retrieval | Discovery and retrieval of an owner-named static suite of the configured sandbox plan. |
| ADO Wiki retrieval | One owner-named page; confirms the assumed endpoints and ETag behaviour. |
| Resource-assisted analysis and generation | One new run on an owner-designated story, not a historical story's record. |
| Publication writes | A new approved publication in the sandbox plan (`Wdey_Test_Repository`), with writes enabled by the owner, separate approval of story linking, and the both-end link verification. `4c4fbd` stays untouched. |
| Compass authentication and discovery | A completed Compass sign-in and discovery, plus a re-check of Orion System Health access. |
| Execution planning and approval | A live planner session for an approved case set. The historical plans would need reassessment first, or a new plan is created. |
| Execution gateway | First live gateway session on a read-only case. |
| Functional execution | Approved read-only cases first, then any approved write action. |

## 18. Remaining product completion roadmap

Nothing below is started. Items 5–7 are new features: they need the feature freeze lifted and an owner-approved design.

| # | Step | Depends on | Can be combined with |
|---|---|---|---|
| 1 | Live browser qualification (Compass sign-in and discovery, Orion re-check) | Owner present for SSO | 4 (the same Devtest session) |
| 2 | Controlled resource qualification (suite, Wiki, one synthetic document, resource-assisted analysis and generation) | Owner-named suite, page and story | Suite, Wiki and document ingestion in one session; generation feeds 3 |
| 3 | Publication-write qualification (sandbox plan only) | 2, or another fresh run with human-approved cases; owner-enabled writes | Its cases can feed 4 |
| 4 | Live functional execution (planning, approval, gateway, read-only cases first) | 1; an approved plan under data policy 2 | Planner and gateway qualification in one milestone |
| 5 | Failure and defect intelligence | 4 (real failure observations) | — |
| 6 | ADO execution-result publication | 3 (published cases and points) and 4 (verified results) | — |
| 7 | PDF reporting | 4 (results), optionally 5 and 6 | 6 |
| 8 | End-to-end qualification (including QAstage) | 1–7 | — |

## 19. Outstanding limitations

- No live evidence exists for any R.8B capability. The R.8C results are local and synthetic only.
- The `fast-xml-parser` advisories remain open (section 12).
- `@napi-rs/canvas` is installed but unused.
- The 820 px overflow was not reproduced with fixture data; it was not checked with real historical content.
- Content checks on resources are heuristic, and reviewers must read everything.
- The ADO Wiki endpoints are assumed from documentation.
- The 23 historically recorded story links do not exist live, and will not be repaired (owner decision).
- The two historical a538a1 execution plans and plan `E20261209T050637Z-270cdb` remain unreassessed and unapproved.

## 20. Decisions and deviations

**Decisions made without explicit guidance:**
- Invalid publication records return **HTTP 422** with code `publication-invalid`. Previously a malformed approval gave a 400 schema error and bad results gave 200. This status distinguishes a stored-record problem from bad client input (400) and from absence (404).
- The detail route keeps its existing requirement for configured ADO (503 when it is unconfigured), unchanged.
- Execution planning refuses a `playwrightDocPath` that is not a registered execution knowledge file. This is stricter than detecting changes only, and it has no effect on real configurations.
- The `resources.test.ts` fixture was made consistent instead of exempting the check (section 6).
- The viewport was checked only against the fixture server, the "existing local Workspace testing mechanism". The real `a538a1` plan was not opened in a Workspace.

**Deviations:** none from the brief's restrictions. A temporary probe spec was created and deleted (section 7). No proposals for new features arose.

**Recommended next milestone:** live browser qualification (roadmap item 1), with the owner present for Compass sign-in. It unblocks functional execution, and it can be combined with first live execution planning and gateway qualification on read-only cases (item 4).
