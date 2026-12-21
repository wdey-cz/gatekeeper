# Reference library (GateKeeper V2, Stages 1 and 2)

Status: Stages 1 and 2. Mock-tested. Not live-verified. Nothing in analysis, generation, review or execution reads this library yet.

## What it is

A project-level, permanent library of reference material, kept on disk in human-readable form:

```
references/<project>/          repository root; <project> is the validated project ID (sm1)
  links.txt                    key=url lines
  instructions.md              appended entries, never overwritten
  test_suites.md               existing ADO suite references
  documents/<name>             original uploaded files, byte for byte
  .library/                    index.json, revisions/, audit.jsonl, lock
```

`references/` is git-ignored. The per-story resource store (`<artifactRoot>/<story>/resources/`) is unchanged and independent.

## The key rule

A file in `references/<project>/` is not available to the AI. An entry becomes effective only after a person accepts that exact revision, and only while its files still match what was reviewed.

## Entries

| Type | ID | Mutable | Notes |
| --- | --- | --- | --- |
| Link | `LNK-0001` | no (retire, add new) | https only; stored as inert text; never fetched |
| Instruction | `INS-0001` | new revision | at most 8,000 characters; follows the test-guide-writing conventions |
| Document | `DOC-0001` | no (retire, add new) | TXT, Markdown, PDF, DOCX, XLSX, JSON, ZIP of JSON and text files; 1 MiB; original bytes kept |
| ADO suite | `SUITE-0001` | new revision (refresh) | numeric suite ID of a static suite; frozen retrieved content |

Limits: 100 entries that are not retired; 50 documents; 20 MiB of documents in total.

## Review

- Any authenticated Workspace user can submit, accept, reject and retire entries, including their own. There is no reviewer list and no self-approval rule for the library or for run-only resources. Authentication, session, CSRF, Host and Origin checks still apply.
- Recorded for every entry: submitted by, submission time, status (Pending, Accepted or Rejected), reviewed by and review time. The audit chain also records each action.
- An acceptance binds project, entry, revision, content hash and stages. A stale revision or hash is refused. Any change is a new revision and goes back to Pending.
- Nothing is accepted automatically: a person must act.

## Fail closed

- Each entry's files are compared with its recorded revision on every read.
- A difference makes the entry "changed outside Gatekeeper": not effective, never repaired.
- Content that the index does not know is listed as unregistered: not effective.
- A damaged or foreign index, or a library folder that is a link, is refused.

## Content rules

- Links: https, no credentials, no secret-looking query values, no IP literals, `localhost`, `.local` or single-label hosts.
- Instructions: no inline URLs, no `#` or `##` lines, no control characters. A `Sources:` line is parsed strictly. `ADO <id>` is allowed only inside a valid `Sources:` line. Everywhere else the ticket-value protection applies.
- Documents: bounded readers, signature checked with the extension, no OCR, no macros, no external references followed. Names are kept exactly or refused.
- Suites: read-only retrieval through the existing provider. Saving retrieves again and stores only content that matches the previewed hash (409 otherwise).

## Routes (permanent library only)

`GET /api/library`, `GET /api/library/audit`, `POST /api/library/links`, `POST /api/library/instructions`, `POST /api/library/documents/preview`, `POST /api/library/documents`, `POST /api/library/suites/discover`, `POST /api/library/suites/retrieve`, `POST /api/library/suites`, `PUT /api/library/:entryId`, `POST /api/library/:entryId/(accept|reject|retire)`.

The existing session, Host, Origin, CSRF and project checks apply. Bodies are strict. The client never names a path, organization, project or URL to fetch.

## Run-only resources (story-level, durable)

Reference material that belongs to one story rather than to the whole project. The name "run-only" is kept; since the Stage 3 completion these resources are **saved durably and are never consumed**.

- **Routes.** `GET|POST /api/stories/:storyId/run-only-resources`, `POST …/:id/(accept|reject|retire|revise)` and `DELETE …/:id`. Types: link, instruction, document, ADO suite, with the same content rules as the library. Previews reuse the library's preview routes. Run-bound routes no longer exist.
- **Storage.** `<artifactRoot>/<story>/run-only-resources/`: `collection.json` (current state, atomic writes), write-once `revisions/<id>.r<NNNN>.json`, `originals/<sha256>.<format>` (the uploaded file exactly as received) and a hash-chained `audit.jsonl` (no content). It is separate from `references/` and from the V1 per-story `resources/` store. It uses the existing lock, atomic-write and audit helpers.
- **Lifecycle.** A resource stays until a person retires or deletes it. There is no expiry, and nothing deletes or consumes it when a run starts, succeeds, fails or is cancelled. Every later run of the story can use the accepted resources. A restart changes nothing.
- **Review.** Pending, then Accepted or Rejected by any authenticated user, including the submitter. Any edit is a new revision (Pending again, new review needed; earlier revisions stay on disk). Accepting can bind the revision the reviewer saw (`expectedRevision`). Retire takes a resource out of use and keeps its content. Delete is explicit: it removes the revision files and original files and keeps a hash-only record and the audit entries; run snapshots that already froze the resource are untouched.
- **Integrity.** Only an Accepted entry whose revision file still matches its reviewed hash, and whose original file (documents) still matches its SHA-256, is effective. Anything else is excluded with a reason and is never repaired.
- **Binding and access.** The folder lies under the project's artifact root and the story folder; the record names project and story and a mismatch is refused. Any authenticated user can see the resources of a story; other stories are never visible. The existing session, CSRF, Host and Origin checks apply, and no route accepts a path or URL to fetch.
- **Limits.** 50 active (not retired or deleted) resources per story, 1 MiB per uploaded file, and the document and suite content limits of the library.
- **Encryption.** Not implemented. Files are stored as plain files on the local disk like every other artifact, protected only by the operating system's file permissions. Do not describe them as encrypted.

## Stage 3: use in analysis, generation, repair and independent review

Mock-tested only.

- **Explicit job option.** `POST /jobs/analyze` and `POST /jobs/generate` accept `resources: { library?: boolean, runOnly?: boolean }` (strict). Without it a run behaves exactly as before: prompts, manifests and artifacts are unchanged. The option never mixes with the per-story resources of the V1 store; when it is used, the library and staged resources replace them for that run.
- **Library.** `library: true` uses all accepted entries. `ReferenceLibraryService.resolveEffective` excludes pending, rejected, retired and changed-outside-Gatekeeper entries. Documents are re-read from their original bytes and re-hashed. Suites are re-retrieved from Azure DevOps read-only and compared by content key; a changed or unreachable suite is excluded with a reason. Links are listed as text only and never fetched.
- **Run-only resources.** `runOnly: true` uses all accepted run-only resources of the story. They are read, never claimed or consumed: the same resources are available to the next run. Pending, rejected, retired and deleted entries are never used.
- **Run snapshot.** Resources are frozen at run start in `resources-snapshot.json` (schema 1.1, manifest `supplementaryResources.scopes`, cross-checked by the reader and by `doctor --artifacts`). Every session of the run, including repairs, the independent review and the later additional AI review, uses that snapshot, which records the exact resource revision and its text. A later change, retirement or deletion of a resource never alters a recorded run. The original is never the snapshot's only copy: the run-only store and the library keep it.
- **Limits.** At most 25 entries and 48,000 characters per stage, and 24,000 characters per document (a longer document is refused whole). A larger set refuses the job with an explanation, creates no run and changes no resource. Nothing is truncated or silently omitted. There is no per-run entry selection, chunking or retrieval yet (see "Large documents").
- **Prompts.** Entries use the existing supplementary-resources block, attributed to "a Workspace user", with a `scope` field. Link rules are added only when a link entry is present.

## Large documents: chunking and retrieval

Owner-approved extension for **library and run-only documents only** (uploads). The V1 per-story store, Azure DevOps Wiki pages and suites keep their whole-resource limits. Mock-tested only.

- **Limits.** Upload 1 MiB. Reading limits are unchanged (300 PDF pages, 50,000 cells, archive bounds, 15 s). A document whose rendered text is at most 24,000 characters is used whole, exactly as before. A longer document is accepted up to **500,000 characters of document text** (`DOCUMENT_LIMITS.maxChunkedChars`; 300,000 before 2026-12-14) and is refused whole beyond that, with a message naming the limit. In large-context mode (below) such documents are given whole instead of chunked.
- **Large-context mode** (owner-approved 2026-12-14; needs a model with a 1M-token window, which the default `opus` alias already is: it resolves to Opus 4.7 or later, so `opus[1m]` / `sonnet[1m]` are not needed). Switched with **Large context** in the V2 Workspace header, which applies to runs and executions started afterwards, is refused while a job is running, and is stored in `pipeline_artifacts/workspace-settings.json` (one Workspace-wide file for every project since P.2; who changed it and when) so it survives a restart. Until it is first switched there, `GATEKEEPER_LARGE_CONTEXT=true` sets it; commands outside the Workspace always use that setting. Library and run-only documents are frozen and given to analysis, generation, repair and review **whole** up to 510,000 rendered characters, and the per-stage budget is 600,000 characters (`LARGE_CONTEXT_LIMITS`). Nothing else changes; without it the chunking below applies. Expect roughly one token per three characters of JSON, so 450,000 characters are about 150,000 input tokens per session.
- **Chunking** (`resources/documents/chunker.ts`, version `chunker-1`). Deterministic and lossless. Consecutive spans of about 3,000 characters (at most 4,000, at most 400 chunks) split at a heading, a paragraph break, a line, a space and only then mid-word; a heading stays with its paragraph. No character is trimmed, rewritten or dropped. The chunk map (index, character range, label, SHA-256) is verified against the text.
- **Freezing.** The run snapshot holds the **whole** document text (so the run is reproducible from its own record) and the chunk map. Such a snapshot is schema 1.2. The original upload stays in the run-only store (or the library) with its SHA-256, independent of the extraction and of every prompt.
- **What a session receives.** A header with attribution and provenance, the outline of **every** chunk (number, character range, label), the full text of the included chunks with their provenance (chunk number, range, hash prefix), and the list of **omitted chunks**, stated as omitted and not summarized.
  - **Analysis:** outline only. No question is known before the story is read, so no chunk text is given and the prompt says so.
  - **Generation, repair and independent review:** the same selection for all three. After analysis, the source pack of the run is the question. Chunks are ranked by BM25-style lexical scoring (`resources/documents/retrieve.ts`, `bm25-1`, local TypeScript, no embedding and no vector database). Each large document always gets its best-ranked chunk; further chunks are added by score while they fit the stage budget, and only chunks with a matching word are added.
  - **Later additional AI review and execution-planning context:** both read the recorded selection through `evidenceEntries`, so they see exactly what the run's sessions saw.
- **Budget.** The existing 48,000 characters per stage count what is actually rendered (outlines, attribution and included chunks) plus the other resources. The resolver refuses the run before it starts when the outlines and the best chunk of each large document cannot fit; selection also refuses (`ChunkBudgetError`) rather than trim. Nothing is truncated.
- **Record.** `resources-snapshot.json` gets a `retrieval` object (query hash, budget, selected and omitted chunk numbers per document). It is not part of the digest. The snapshot reader and `doctor --artifacts` verify the chunk map hashes, the coverage, and that every chunk is accounted for as selected or omitted.
- **Rules.** Fixed prompt rules (added only when a large document is present) say that omitted chunks may contain relevant content and that absence from the included text proves nothing.
- **Known limits.** Relevance is lexical: a question phrased with different words than the document can miss the right chunk, which is why the outline of every chunk and the omitted list are always shown. Ranking uses the whole source pack as the question. There is no per-run chunk choice by a person. Large documents still count against the 25-resource and 48,000-character stage limits through their rendered size.

## JSON and ZIP documents, and reference data for V2 Execute (owner-approved 2026-12-14)

Mock-tested, and checked read-only against the owner's two files for story 199909 (`sample_test_data_for_199909/`, git-ignored): the ZIP (266 files in 52 package folders; 585,743 characters, 390,119 minified, 408,563 rendered) and the JSON index (72,139 characters, 60,801 minified) both preview as storable in 53 ms and 4 ms.

- **JSON** (`.json`): checked to be well-formed, then **minified** by removing whitespace between tokens only (`minifyJson`); no value is parsed and written again, so numbers, key order and duplicate keys are exactly as written.
- **ZIP** (`.zip`): every `.json` (minified), `.txt`, `.md` and `.csv` file is read, in path order, each under a `## File: <path>` heading. Other files and nested archives are listed in the reading notes as not read; an archive with nothing to read, an invalid JSON file, encryption or broken integrity is refused. At most 1,000 files; the existing archive bounds apply. Nothing is extracted to disk.
- **Content checks** (owner decision): in document text, e-mail addresses are allowed (test data such as FHIR bundles carries them; names are still checked), and in JSON and ZIP documents a 40- or 64-character hex value of a field whose name contains commit, merge, sha, hash, digest or checksum is not a secret. All other checks are unchanged.
- **V2 Execute** (Create Execution Story, the story run, Save Plan, Execute, and the run-level Playwright planner and generator) receives `REFERENCE_DATA`: the parts of the run's **frozen** JSON and ZIP documents that its approved cases refer to (`core/execute/referenceData.ts`). Units are ZIP folders (root files are units of their own), elements of a JSON list, or the whole document. A unit is included when a case's title, objective, preconditions, steps or test data contain one of its distinctive identifiers exactly (at least five characters with a digit, held by at most a tenth of the units; never the story number) or its folder or file name. An aggregate unit that shares identifiers with more than a quarter of the units (an index or CSV of every record) is included only when a case names it. Units are given whole or not at all; a selection over 48,000 characters (510,000 in large-context mode, the same as one whole document) is refused before anything starts. The run snapshot is immutable, so this adds no staleness. Other document formats are not given to execution sessions.

## Stage 4: use in execution planning (and execution design)

There is no separate "execution design" phase or artifact. One tool-less planner session (`ExecutionPlanService`, the only planner) both interprets the approved cases (business rules, preconditions, dependencies, test data requirements, validation) and turns them into actions; the deterministic `derive.ts` then re-derives classification, risk, data protection and approval bindings. Supplying resources to that session serves both purposes.

- **Option.** `POST …/runs/:runId/executions` accepts an optional strict `resources: { library?, runOnly? }`, like the analyze and generate jobs. Without it, plans are exactly as before (no resource context unless the run itself froze resources).
- **Which entries.** Library entries whose stages include `execution-planning`, and all accepted run-only entries (a run-only entry is marked for planning only when planning is among the requested stages, so run snapshots are unchanged). They are resolved and re-checked when the plan is created (suites re-retrieved, documents re-read) and join the V1 per-story planning resources and the run's inherited evidence.
- **Frozen.** Everything is frozen in `plan.resourceContext` (`additional`, plus `libraryCollectionRevision`). The digest goes into `planner.inputs.supplementaryResourcesSha256` and into every new approval binding as `resourceContextSha256`. Regeneration reuses the frozen, verified context, never the live library or run-only store. Historical plans, bindings and hashes are unchanged.
- **Large documents.** Chosen against the text of the cases being planned with the same lexical ranking (`bm25-1`) and the existing 48,000-character stage budget (applied to the additional resources; the inherited evidence keeps its own view). The plan stores the planner's view (outline plus chosen chunks) and an `additional.retrieval` record (stage `execution-planning`), so the digest covers exactly what the planner saw. A set that cannot fit refuses the plan before any session starts.
- **Rules.** Fixed planner rules say resources inform design and planning and authorize nothing; they never confirm data (only a person does), and large-document limits are stated. The planner is told to write actions in its own words.
- **Browser engine.** Unchanged. Execution sessions, the engine and the gateway receive no resources: only the approved plan entry, the approved case revision, the environment, the data scope and application knowledge. A planner could still copy resource wording into free-text plan fields; a person reviews them at approval, and no automatic scrubbing was added.
- **Doctor.** `doctor --artifacts` verifies the plan context, including the retrieval record, read-only.
- **Tests.** `libraryIntegration.test.ts` (Stage 4 section) and the Stage 4 test in `server.test.ts`. There is no dedicated doctor test for the new fields; they are checked through `planContextProblem`.

## V2 story resource types (2026-12-12, owner-approved)
Run-only (story) resources now have a purpose per type. Mock-tested only; Wiki and suite retrieval are not live-verified.

- **Wiki link** (`type: 'wiki'`, new in the run-only store). Accepts an Azure DevOps Wiki page link of the configured organization and project only; the link is parsed as an identifier and never fetched as given (`parseWikiReference`). `POST /api/stories/:id/run-only-resources/wiki/preview` reads the page read-only through the existing `WikiProvider` and stores nothing. Saving (`{ type: 'wiki', url, expectedPreviewSha256 }`) reads it again and stores only content equal to the reviewed preview (409 `document-changed` otherwise). Stored: the whole page text, title, link (origin and path only), wiki, page ID and path, page version (ETag), retrieval time and content key.
- **Existing test suite** (`type: 'ado-suite'`, existing store path). Plan ID and static suite ID, discover, choose up to 10 cases, retrieve their steps and expected results, preview, save. Incomplete retrievals (shared steps, parameters, unreadable steps, missing cases) are named per case and cannot be stored.
- **Manual instruction** (unchanged).
- **Explicit selection.** `resources.runOnly` on analyze, generate and execution-plan jobs is `true` (every accepted resource, the earlier meaning) or a list of up to 50 `TMP-nnnn` IDs. With a list, only those resources are resolved; a selected resource that is not usable is recorded as excluded with its reason; unselected resources are not part of the run.
- **Integrity.** At run start a Wiki page is re-read by its recorded wiki and page ID and must hash to the accepted content key, exactly like suites. A changed or unverifiable page is excluded, never substituted. Snapshots, digests and the frozen-copy rules are unchanged.
- **Adjustments (2026-12-12, owner decision).** Story (run-only) resources added through the V2 routes are available as soon as they are added: there is no separate review step. The store records them as accepted by the person who added them at the time of adding, and the audit's `add` entry carries `availableOnAdd: true` with the content hash. Without the option, the store still starts resources pending. Story Wiki pages and manual instructions may contain numeric test identifiers of six or more digits (`RUN_ONLY_NUMERIC_IDS_ALLOWED`), so the record-identifier rule of `SM1_ALLOW_TICKET_VALUES` does not apply to them. The credential, secret, e-mail, SSN-like and phone checks still apply, and audits hold hashes and IDs only. The rule is unchanged for the project library, suites, uploaded documents, V1 resources and generated test cases.
- **Purpose in prompts.** Added only when such an entry is present, so prompts without them, V1 per-story resources and historical runs are unchanged: `V2_WIKI_RULES` (application knowledge: workflows, rules, preconditions, test data creation; never test cases or coverage), `V2_SUITE_RULES` (compare the suite with the story, identify reusable steps, scenarios already exercised and gaps, never copy unrelated or duplicate cases, name the suite cases used in notes; the suite itself is not changed) and `V2_INSTRUCTION_RULES` (QA guidance applied as a priority or constraint unless it conflicts with the story). The existing suite rules still apply: a suite case is never existing coverage and never justifies reuse or extend, and the backend's design validation refuses such a design (tested).

## Not yet

Configurable limits, the V2 frontend and `GATEKEEPER_UI` hosting.

Code: `src/gatekeeper/core/resources/library/`, `src/gatekeeper/core/server/libraryRoutes.ts`. Run-only code: `src/gatekeeper/core/resources/runonly/store.ts`, `server/runResourceRoutes.ts`. Tests: `libraryFiles`, `libraryStore`, `libraryDocuments`, `runOnlyResources`, `libraryIntegration`, `compatibilityResources` (doctor) and the run-only and job sections of `server.test.ts`. `doctor --artifacts` inspects the run-only store and 1.1 snapshots read-only; it does not inspect `references/` yet.

## Run layout note (storage Stage B1)

Generate runs are stored by the pipeline run store (`docs/gatekeeper/PIPELINE_RUN_STORE.md`). A run's frozen resource snapshot is part
of the fetch stage output (`stages/fetch/output.json`) and its large-document retrieval record is part of the library_analysis stage
output; both are verified by the store's hashes. The separate `resources-snapshot.json` file and the manifest `supplementaryResources`
summary are written only by the legacy analysis-only command; Review, planning and `doctor --artifacts` derive the same summary from the
stage outputs. The snapshot schemas (1.1, 1.2) and their rules are unchanged.
