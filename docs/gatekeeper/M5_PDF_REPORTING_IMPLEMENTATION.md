# Milestone 5: consolidated PDF reporting

**Status:** implemented, mock-tested and locally qualified on real records (2026-12-09). One real report was generated for the owner's review. The owner's review of that PDF is pending, and the product is **not** declared production-ready by this milestone.

**Authorization.** The owner authorized this milestone's implementation and its local report generation, lifting the R.8C feature freeze for this capability only. The authorization covers no external write and no browser execution. Defect intelligence and Milestone 6 were not started.

## 1. Executive summary

Gatekeeper can now produce one consolidated QA report (PDF) for one story's explicitly selected generation run, and optionally for one execution plan and one attempt of that run.

- The report is deterministic. It is assembled only from stored records through the existing validated readers. Building it starts no Claude session, sends no Azure DevOps request and opens no application browser.
- A typed report model (`model.ts`) is built first (`collect.ts`), and the layout (`html.ts`) only renders it. The model has a SHA-256 (`modelSha256`) that is stable for the same records and selection.
- Rendering uses the Chromium headless shell that the existing `@playwright/test` dependency already installs, offline, with JavaScript disabled. No dependency was added.
- Partial workflows are supported. Each stage that was not performed, is not available, was not selected or is invalid is labelled as such, never shown as zero.
- The PDF and a write-once provenance record are written under the run's `reports/` folder. Nothing is overwritten.
- Entry points: the Workspace Results tab (**QA report (PDF)**, generate and download) and the `gatekeeper report` console command.

## 2. Rendering mechanism, dependencies and licences

| Component | Version | Licence | Use |
|---|---|---|---|
| `@playwright/test` (existing) | 1.62.1 | Apache-2.0 | `chromium.launch` of the bundled headless shell |
| `playwright-core` (existing, transitive) | 1.62.1 | Apache-2.0 | `page.setContent`, `page.pdf` |
| Chromium headless shell (existing browser download) | build `chromium_headless_shell-1234` | Chromium licences, as distributed by Playwright | PDF rendering |
| `pdfjs-dist` (existing, approved in R.8B-B3) | 6.5.438 | Apache-2.0 | tests and visual inspection only, never in report generation |

The licence and version information is what the installed packages declare. You should verify it against the package metadata if it matters for distribution.

`pdf.ts` (`chromiumPdf`):
- launches the headless shell with the `buildChildEnv('playwright-mcp')` environment (Milestone R.3 allowlist), never the Edge application profile;
- creates a context with `javaScriptEnabled: false` and `offline: true`, and aborts every network request;
- loads the generated HTML with `page.setContent` and prints A4 portrait with margins of 24 mm (top), 18 mm (bottom) and 14 mm (sides), `printBackground`, `tagged`, `outline` and `displayHeaderFooter`;
- reports failures as `PdfRenderError` with generic messages that contain no path. A failed launch says that nothing was stored.

No Python, external service, network font or CDN is used.

## 3. Scope and source selection

- **Scope:** one project (the startup-bound `ProjectContext`), one story and one explicitly named generation run. An execution plan (`executionId`) and an attempt (`attemptId`) are optional. An attempt requires a plan.
- **No implicit choice:** the most recent run, plan or attempt is never chosen. The console requires `--run` when the story has several runs, and reports the candidates. An unknown or mismatching selection is an error, never a fallback.
- **History:** other attempts of the selected plan are listed as history with their own recorded counts. They are never added to the selected attempt's counts and never replace it.
- **Readers (the only sources):** `readRunView`, `WorkspaceService`, `RegistryStore`, `listPublications` and `readPublicationRecord`, `readRunSnapshot`, `ExecutionPlanService`, `ExecutionEngine`, `ResultPublicationService.records` and `checkRecordProject`. There is no second parser and no second source of truth.
- **Provenance:** every file that contributed is listed in the record by its artifact-root-relative path and SHA-256.

## 4. Sections

The cover holds the logo, the identity block (project, story, run, plan, attempt, generation time) and the executive summary (metrics and deterministic assessment sentences). Then:

1. Story and requirement analysis
2. Requirement coverage and traceability
3. Supplementary resource provenance
4. Test design summary
5. Detailed test cases
6. Independent review
7. Test case publication
8. Functional execution (selected attempt, history)
9. Detailed execution results (selected attempt only)
10. Azure DevOps result publication
11. Blockers and limitations

Appendix A covers runtime and cost, and Appendix B covers report provenance.

There is no overall score and no release-readiness decision.

## 5. Count rules

- Requirements and scenarios come from the recorded analysis.
- Generated cases come from the selected run. Approved cases are those with review state Approved or Published in the review workspace. Published cases are those with a `published` and `verified` registry entry.
- Passed, Failed, Blocked, Not executed (and Not automatable when non-zero) come from the **selected attempt only**.
- ADO results published counts distinct case and point pairs whose recorded status is `published-verified` or `already-matching`. They are labelled "verified at publication time" and are not freshly verified.
- Coverage is shown as recorded, under its recorded rules version, and is never recalculated.
- A metric whose stage is unavailable shows its reason (Not performed, Not available, Not reviewed, No attempt selected, Not published, Invalid record) instead of a number.

## 6. Partial lifecycle

Each model part is either `available` or one of `not-performed`, `not-available` or `invalid`, with a fixed note. The record lists each section's state. Examples:

- **Analysis only:** design, review, publication and execution are not performed.
- **No review workspace:** approval counts are "Not reviewed".
- **Plan without an attempt, or no plan selected:** section 9 shows a notice and contains no results or evidence.
- **Publication previews and approved but unapplied publications** are listed as such and never shown as completed.
- **An invalid record** is reported as invalid with a sanitized issue. It never hides other records.

## 7. Evidence

For the selected attempt, section 9 lists each case's outcome, actions, assertions with their verification state, and the gateway evidence index entries (type, action, label). Evidence content (screenshots, snapshots, page text) is not embedded. Evidence notes that contain recorded application URLs are kept as recorded, after the cleaner.

## 8. Sanitization

All free text taken from records passes the report cleaner (`makeCleaner`, `scrubLocalPaths` in `collect.ts`). It removes:
- control characters;
- recorded test data values, except the story ID, which is exempt so that the report can name its own story;
- credential-like values, e-mail addresses and hexadecimal strings of 32 or more characters;
- local paths (drive, UNC and common home and temporary roots). URLs are kept.

Reviewer and actor identities, the PAT owner, ticket comments, evidence content and resource content are never included. No absolute path appears in a report, record, console output or response. HTML is escaped; no record text is rendered as markup. The checks are pattern-based and do not guarantee that every sensitive value is detected; a reviewer should read a report before it is shared.

## 9. Branding and layout

- The logo is the unmodified `ui/assets/GateKeeper.webp` (2172 × 724 pixels), embedded **once**, on the cover, at a height of 16 mm.
- The running header is text only: the product name and description, "QA Assessment Report" and the story, above a green rule. The footer has the product version, the story, run, plan and attempt identifiers, the generation time and "Page n of m".
- The colours are #73BE02 (rules and accents, never behind text), #4D7C0F and #3F6212 (headings and table headers).
- A4 portrait. Tables use fixed column widths, long tokens wrap, and status badges wrap inside their cells.

**Decision (logo on the cover only).** Placing the logo in Chromium's header template embeds the full-resolution image on every page: about 350 KB per page, or 4.4 MB for 12 pages. Re-encoding or resizing the asset is forbidden without owner approval, so the logo appears on the cover only. See proposal P1.

## 10. Workspace

The Results tab has a **QA report (PDF)** section (`ui/src/tabs/QaReport.tsx`):
- a scope summary (story, run, and the plan and attempt selected in the execution results view);
- an "Include execution plan …, attempt …" checkbox, which is off by default, so that a report never silently picks up the attempt shown on screen;
- **Generate report**, a notice with **Download PDF** after generation, and a list of the run's stored reports, each with its own download.

Routes (existing session, CSRF, Host and Origin checks; ADO writes need not be enabled):
- `GET /stories/:storyId/runs/:runId/reports`: the list, with validity (identity and PDF hash);
- `POST /stories/:storyId/runs/:runId/reports`: strict body `{ executionId?, attemptId? }`. It returns 201 `{ report, limitations }`, and 400 for an attempt without a plan;
- `GET /stories/:storyId/runs/:runId/reports/:reportId`: the PDF as an attachment with `no-store` and `nosniff`. An ID that fails `REPORT_ID` gives 400. An unknown report gives 404, and a report that no longer matches its record gives 409.

No route accepts a path or a file name.

## 11. Console

```
gatekeeper report <storyId> [--run <runId>] [--execution <executionId> [--attempt <attemptId>]] [--json]
```

`--execution` needs `--run`, and `--attempt` needs `--execution`. The exit codes are 0 for a stored report, 1 for a failure (for example a rendering failure), 2 for an unknown, mismatching or invalid selection or record, and 64 for usage errors, invalid input or an ambiguous selection. The output shows repository-relative paths only.

## 12. Output and provenance

- Folder: `<artifactRoot>/<story>/<run>/reports/`.
- Report ID: `Gatekeeper-<story>-<run hash6>[-<attempt>]-<yyyymmdd>-<hhmmss>[-N]`. A `-N` suffix keeps IDs unique within a second.
- Write path: under the directory lock, the PDF is checked for a `%PDF-` header, written to `.pdf.partial` with exclusive creation, and renamed. The record `<reportId>.json` is then written exclusively. Neither file is ever overwritten or repaired.
- Record (`ReportRecord`, schema 1.0, strict): kind `gatekeeper-qa-report`, the report ID, project, story, run, plan and attempt, generation time, status `complete`, file name, SHA-256 of the PDF bytes, size, pages, `modelSha256`, the sources (relative path and SHA-256), the section states and the generator (product, version, renderer).
- PDF bytes differ between generations of the same model, because Chromium writes a creation date. The `modelSha256` is the stable identity of the content.
- `doctor --artifacts` recognizes report records (`qa-report`). It checks the schema, identity, project tag and PDF hash, reports a leftover `.partial` as a WARNING and an unknown file as INFO.

## 13. Changed files

New:
- `src/gatekeeper/core/report/model.ts`, `collect.ts`, `html.ts`, `pdf.ts`, `service.ts`
- `src/gatekeeper/report.ts`
- `ui/src/tabs/QaReport.tsx`
- `src/gatekeeper/core/__tests__/report.test.ts`, `src/gatekeeper/core/__tests__/fixtures/report.ts`
- `src/gatekeeper/__tests__/report.test.ts`
- this record

Changed:
- `src/gatekeeper/core/server/app.ts` (routes, error mapping, injectable renderer)
- `src/gatekeeper/cli.ts` (`report` command; removed from the planned list)
- `src/gatekeeper/compatibility/report.ts`, `fsread.ts`, `inspect.ts` (`qa-report` inspection)
- `ui/src/api.ts`, `ui/src/tabs/FutureTabs.tsx` (Results tab integration)
- `src/gatekeeper/core/server/__tests__/server.test.ts`, `src/gatekeeper/__tests__/cli.test.ts`, `src/gatekeeper/__tests__/launcher.test.ts`, `ui/e2e/workspace.spec.ts`
- `README.md`, `AGENTS.md`, `docs/gatekeeper/CAPABILITY_STATUS.md`

## 14. Tests

All tests use synthetic fixtures and isolated temporary roots.
- **Core (`report.test.ts`, 28 tests):** the brief's test list items 1–29 (scope, no implicit selection, history isolation, partial states, count rules, as-recorded coverage, preview versus applied publication, sanitization, no absolute paths, unique IDs, no overwrite, atomic write, record validity, tampered PDF), plus `scrubLocalPaths`, a real Chromium render read back with pdfjs-dist (one embedded image plus its soft mask, under 2 MB) and inspector recognition.
- **Routes (`server.test.ts`, 3 tests):** list, generate and download; input validation; the not-found and invalid responses.
- **Console (`src/gatekeeper/__tests__/report.test.ts`, 3 tests)**, plus routing cases in `cli.test.ts`.
- **UI (`workspace.spec.ts`, 1 test):** generation and download in the Results tab with the real renderer on an isolated fixture server.

## 15. Synthetic layout qualification

A synthetic report was rendered with long requirement text, an unbroken long token, five cases with mixed outcomes, retry history, a review finding, an unapplied publication preview, a result publication and long error messages (20 pages). Each page was rendered to an image with pdfjs-dist inside headless Chromium and inspected visually. Fixes made from the inspection: wrapping badges, smaller monospace text in tables, and wider columns in the coverage, result publication, action and assertion tables.

## 16. Real report qualification

- **Selection:** project sm1, story 203219, run `20261209T111111Z-d7d30f`, plan `E20261209T124915Z-2bc241`, attempt X002. These are qualification records, not framework defaults, and nothing in the code refers to them.
- **Command:** `gatekeeper report 203219 --run 20261209T111111Z-d7d30f --execution E20261209T124915Z-2bc241 --attempt X002` (exit 0).
- **Output:** `artifacts/sm1/203219/20261209T111111Z-d7d30f/reports/Gatekeeper-203219-d7d30f-X002-20261209-154142.pdf` and its `.json` record. 29 pages, 1,071,587 bytes, SHA-256 `491b27320d0edb628a39e068b176e9865543fe659ed718e2d1064f4b18385373` (confirmed independently with `certutil`). 41 sources, and all 8 recorded sections are available. The record contains no e-mail address and no absolute path.
- **Cross-check against the records:** 8 requirements and 4 scenarios; 8 generated cases, 1 approved and published (TC-001); recorded coverage under rules 2; 6 review findings; one publication preview (not applied) and one applied publication; X001 completed with 1 Blocked; X002 a retry of X001 with 1 Passed, 4 verified assertions and 10 evidence items; result publication RP-0001 recorded as complete with TC-001 `published-verified` (recorded at publication time, not re-verified); recorded runtime cost $2.18.
- **Visual inspection:** the cover, the coverage, execution and results sections and the appendices were inspected as rendered images.
- **Known layout defect in the stored report:** it was generated before the final Kind column width fix in section 9. On page 23, two Kind values wrap mid-word ("Navigatio n", "Transientl nput"). A later dry render with the fix (scratch only, 30 pages) is correct. The stored report was not regenerated, because the authorization covered a single real report. See proposal P2.
- **Design-only report:** rendered for the same run without a plan in a temporary location only (25 pages). No record was written to the artifact tree.

**Workspace download procedure for the owner:** start `gatekeeper workspace` (or `npm run sm1:ui`) and open the console link. Select story 203219 and run `20261209T111111Z-d7d30f`, open the **Results** tab, and in **QA report (PDF)** use **Download** on report `Gatekeeper-203219-d7d30f-X002-20261209-154142`.

## 17. Artifact preservation

| | Before | After |
|---|---|---|
| Snapshot entries | 440 (`57ba0d6c…`) | 443 (`284db56d…`) |
| Added | | 3: `reports/`, the PDF and its record |
| Changed | | 1: the `d7d30f` run folder's modification time |
| Removed | | 0 |
| `doctor --artifacts` | 2,196 checks; PASS 139, INFO 40, 0 WARNING, 0 FAIL | 2,203 checks; PASS 140, INFO 40, 0 WARNING, 0 FAIL |

Every pre-existing file is byte-identical, and so are the 35 Playwright browser files. The new PASS is the QA report record check.

## 18. Regression

typecheck pass; UI build pass; `gatekeeper:test` 251 → 256; `gatekeeper:core:test` 372 → 403; `ado:test` 35 → 35; UI 24 → 25. That is 719 tests in total, not counting the `sm1:test` alias. All exit 0.

## 19. Decisions and deviations

- The logo is on the cover only (section 9).
- Recorded test data values are redacted from free text, and the story ID is exempt.
- The design-only report was rendered in a temporary location rather than stored under the real run, so that only the one authorized report was added.
- Evidence notes keep recorded application URLs.
- During implementation, one read-only `git status` was run inadvertently as part of a dependency check, contrary to the milestone's no-Git restriction. It changed nothing.

## 20. Limitations

- Sanitization is pattern-based (section 8).
- PDF bytes are not reproducible byte for byte; the model hash is.
- Result publication is shown as recorded at publication time. The current Azure DevOps state is not read.
- The stored real report has the page 23 wrapping defect (section 16).
- Text extraction and accessibility of the PDF depend on Chromium's tagged output and were not audited against an accessibility standard.
- Deferred observations D1 and the runtime counter observations remain out of scope.

## 21. Proposals (need owner approval)

- **P1, header logo:** a derived, downscaled copy of the logo (a new file; the original stays unmodified) would allow a logo in the running header at a small size.
- **P2, regenerate the real report:** generate one new report for the same selection so that the stored report includes the Kind column fix. The existing report would remain, because reports are never overwritten.
