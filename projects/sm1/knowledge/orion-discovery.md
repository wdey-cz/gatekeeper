# Orion discovery knowledge (living document)

Accumulated, evolving knowledge about Orion: navigation, data flow, upstream and downstream dependencies, data accessibility and testing mechanisms. Use it when analyzing, designing, planning or executing any Orion story, so established behavior is not investigated again and unknowns are recognized before test cases are proposed.

This file is descriptive context. It grants no tool, permission, environment or data access, and it does not override the trusted project policy, data policy, browser requirements, execution approval gates or any other safety control. Other knowledge: `analysis.md` (conventions), `playwright.md` (Milestone 4A/4B.2 browser observations; do not repeat them here), `../project.json` `applications[orion]` (landing route, sensitive views, unsafe controls, observations). Where those already record a fact, link to it instead of copying.

## 1. Knowledge status legend

Every entry carries exactly one status. Never upgrade a status without the evidence listed.

| Status | Meaning | Evidence needed to move up |
|---|---|---|
| **VERIFIED** | Observed or performed by QA/Gatekeeper; has environment, date and source | n/a |
| **DOCUMENTED** | A written procedure exists (owner, wiki, runbook) but QA has not reproduced it | Reproduce, then record as VERIFIED |
| **REQUIREMENT-DERIVED** | Stated or implied by a story or acceptance criteria; not independently observed | Observe it in the application or data |
| **ASSUMPTION** | Plausible but unsupported | Observe or obtain a written source |
| **BLOCKER** | A confirmed obstacle to a class of tests | Resolve and record how |
| **PENDING DISCOVERY** | An open question; the answer is unknown. Not a limitation | Answer it and move it to another status |

Rules for using the statuses:

- An unanswered question is PENDING DISCOVERY, never "unsupported" or "not possible".
- Do not write navigation paths, data structures or implementation details as VERIFIED until independently observed.
- Gatekeeper keeps its environment restrictions: only the environments the trusted policy approves (Devtest and QAstage, classified synthetic), Microsoft Edge, and the existing approval gates for writes. Discovery never widens them.

## 2. Maintenance rules

When a new navigation path, data retrieval mechanism, application behavior or reusable procedure is verified, update this file in the same change as the finding. Each entry should record:

- **Environment** (Devtest or QAstage) and **date verified**.
- **Reference**: user story ID or documentation.
- **Steps**: navigation steps or a reproducible procedure.
- **Prerequisites and permissions** required.
- **Limitations** known.
- **Mode**: read-only, or modifies application data (then name what changes and the approval it needed).

Never store credentials, tokens, session data or employee information. Devtest and QAstage application data is synthetic (trusted classification, data policy 3), so concrete synthetic record identifiers, demographics, FHIR/RP2/DP1 excerpts and payload fields may be recorded when they are needed to reproduce a procedure; label them synthetic and name the environment. Obey `SM1_ALLOW_TICKET_VALUES` for values copied from tickets. The project loader rejects knowledge files that look like they contain a credential.

Editing this file changes its hash. That is expected: it is hash-verified when loaded, so restart a running Workspace after an edit.

## 3. Using this file (stage guidance)

1. **Analysis**: record which items in sections 5-14 the story touches, and which are PENDING DISCOVERY.
2. **Test design**: tag each case as *UI validation* or *end-to-end data validation* (section 4). Do not write an expected result that depends on an unverified navigation path as if it were confirmed.
3. **Planning**: check test data prerequisites (section 11) and blockers (section 16) before proposing executable cases. A case that needs controlled upstream input is potentially blocked.
4. **Execution**: reuse VERIFIED procedures only; unverified paths are explored only within the approved plan and policy.
5. **After any discovery**: update this file (section 2).

## 4. UI validation versus end-to-end data validation

- **UI validation**: confirms what Orion displays for an existing synthetic chart. It does not prove the value was extracted correctly from upstream data unless the source is independently verified.
- **End-to-end data validation**: confirms that an upstream value (for example in an RP2 bundle) reaches the Orion record, the DP1 export and downstream processing. It needs controlled, inspectable input and access to the export.
- A case must say which kind it is. A UI observation alone must not be reported as proof of correct extraction.

## 5. Orion application navigation

| Item | Status | Source |
|---|---|---|
| Landing route `/orion/queue` lists pending reviews with synthetic patient-level fields | VERIFIED (Devtest, Milestone 4A) | `project.json`, `playwright.md` section 5 |
| Client-side routes `/orion/system-health` and `/orion/admin-config` | VERIFIED (4A); System Health redirected the discovery account to `/orion/unauthorized` in R.7B.5 | `project.json`, `AGENTS.md` R.7B.5 |
| Per-item buttons embed a person's name; use row-scoped locators | VERIFIED (4A) | `project.json` |
| Unsafe controls: Start Review, Review actions, Report Issue, Admin settings | VERIFIED (policy-level knowledge) | `project.json` |
| Orion main page (chart view) with a demographics banner | VERIFIED (Devtest, 2026-12-11, live): `/orion/evidence-engine?reviewId=<review id>` shows name, MRN, visit ID, DOB, age, gender, current/last visit date, **Race**, **Ethnicity**, plan, site, LOB and a conditions drawer | live qualification, section 19 |
| Queue to chart | VERIFIED (Devtest, 2026-12-11, live): **Start Review** on a queue row calls `POST /orion/api/reviews/<id>/start` (unless the review is read-only, from `GET …/context`) and then navigates to the chart route; a review whose `reviewMode` is `manual` opens `/orion/research-mode-v2?reviewId=<id>` instead. Opening a chart by URL does **not** call start, but it does `POST …/open` (204) in Research Mode. Start Review is a state change (reviewer assignment, `playwright.md` §5) | queue JS bundle, network capture |
| Routes | VERIFIED (client code and live): `/orion/queue`, `/orion/evidence-engine`, `/orion/research-mode-v2`, `/orion/system-health`, `/orion/measurement`, `/orion/feedback-review`, `/orion/admin-config`, `/orion/debug/reviews`, `/orion/debug/reviews/<review id>`. System Health still redirects the account to `/orion/unauthorized` | live |
| Main-page navigation | VERIFIED (partly): banner link **Research** (to the same review in Research Mode), buttons **Exit Review** and **Prep Complete** (both change state: never click as a read), a Conditions drawer (count button, "Unlock drawer"). Not explored: the conditions drawer content and SMART MEAT questions | live |

## 6. Chart search and identification

VERIFIED (Devtest, 2026-12-11, live):

- The queue search box ("Search by Visit ID or patient name") sends `GET /orion/api/work-queue?type=vcc&scope=active&limit=25&q=<text>` and the completed list `GET /orion/api/work-queue/completed?…&q=<text>`. **Visit ID matches are exact; patient name matches are partial and order-insensitive** (the page says so). Typing needs the **Search** button (Enter was not tried); the result list replaces the queue and a **Clear** button appears.
- A queue item identifies a chart by `review_id` (a UUID), `visit_id`, `patient_id`, `work queue id` and MRN. `GET /orion/api/reviews/<review id>/context` (read-only) returns `reviewStatus`, `readOnly`, `reviewMode` (`aiee` or `manual`), `ownerId` and `ownedByCurrentActor`.
- The designed QA identifier in tickets is the Visit ID plus the Review ID of the prepared chart.

## 7. Chart creation and lifecycle

- REQUIREMENT-DERIVED: an RP2 bundle submission is expected to lead to Orion chart creation.
- VERIFIED (Devtest, 2026-12-11, live): review states seen are `in_progress` (active queue) and `completed` (completed list); `reviewMode` is `aiee` or `manual`. **Seeded charts** (priority reason "Orion test data seed", MRN `SEED-<id>`, patient id `seed-patient-<id>`) are created from the Debug Reviews page (section 11) or the queue's Admin settings seed actions and have **no AIEE output prefix**, so no upstream bundle is attached to them. Charts created through normal RP2 intake could not be examined: none exists among the 25 completed reviews listed.
- PENDING DISCOVERY: how long creation takes; what a failed creation looks like; whether a chart can be re-created or reprocessed.

## 8. Patient demographics

VERIFIED (Devtest, 2026-12-11, live, on a seeded synthetic chart; values are synthetic):

| Area | Observation | Status |
|---|---|---|
| Orion main page demographics banner | Shows DOB, age, gender, current and last visit, **Race**, **Ethnicity**, plan, new and prior condition counts, site ID, LOB. Dates display as dd/mm/yyyy here (DOB `1999-05-12` in the API shows `12/5/1999`) while the queue uses "Dec 17, 2026" and Research Mode's header shows "Visit 12/18/26": three date formats in one application | VERIFIED |
| Research Mode, Demographics | Collapsed card "Demographics" with a count (10). **Expand Demographics** lists Gender, DOB, **Race**, MRN, Payer, Plan, Member ID, Phone, Email, Address. Race matches the banner | VERIFIED |
| Orion patient record | `GET /orion/api/patients/<patient id>?reviewId=<id>` and `…/details` return a **flat** JSON patient: `race` and `ethnicity` are plain strings (for example "Black or African American", "Not Hispanic or Latino"), not FHIR extensions and not a list. The queue list embeds the same patient object | VERIFIED |
| RP2 Patient resource | Source of the race value. The flat `race` string hides the US Core structure (`ombCategory` code and display, text-only entries, several races): a comma or semicolon list, `Asked but Unknown` and `Unknown` could not be examined because no RP2-created chart was available | REQUIREMENT-DERIVED |
| DP1 export | See section 13: the final DP1 (1.4.0) of a completed review is readable. A race field was **not** found in the DP1 JSON of the completed seeded reviews examined; per tickets #196189 and #196501 race affects which eGFR is selected (`labs.gfr`) | VERIFIED (absent in seeded data); race in DP1 for RP2-created charts PENDING DISCOVERY |
| Downstream Smart MEAT eGFR processing | Research Mode Labs shows series **eGFR**, **eGFR aa** and **eGFR non-aa** (labels follow #196189). `GET …/patients/<id>/labs` rows carry a `smartMeatDrop` object (`kind`, `resourceId`, `code`, `system`, `value`, `unit`, `date`) and `source.resourceType: Observation`. This is the data the Smart MEAT GFR pre-fill and drag-and-drop read | VERIFIED |

Open points: how a comma-separated or multi-race value is shown; whether the banner and Research Mode agree for multiple races; the persistence layer itself is not visible, so QA can read stored values only through the patient API.

## 9. Research Mode navigation

VERIFIED (Devtest, 2026-12-11, live):

- Entry: the banner link **Research** on the chart page (`/orion/research-mode-v2?reviewId=<id>`), or directly by URL; the queue opens it for reviews whose `reviewMode` is `manual`. Exit: the banner **Exit Review** (client code: `POST /orion/api/reviews/<id>/exit`, a state change; not clicked) or the **Back** button (not clicked). Direct navigation between the queue, chart and Research Mode URLs was used.
- Page loads call: feature flags, `GET …/context`, `GET …/research-item-opens`, `POST …/open` (204, a write), then the patient API family (`patients/<id>`, `details`, `conditions` with a FHIR profile filter, `medications`, `labs`, `imaging`, `procedures`, `devices`, `evidence-span-summary`, `observations`, `documents`).
- Layout: a patient-record search box, an Active and Resolved conditions column with **Add condition** (a write), and expandable cards **Demographics** (10 items), **Observations**, **Problem List**, **Labs** (Abnormal and All filters), **Medications** (Add Medication, a write) and **Documents**. **Expand** and **Compact** are display controls (read only).
- Permissions: the discovery account has roles `vcc`, `vccsupervisor`, `vcctrainee`, `vccclinicaltrainer`; no extra permission was needed. A review that is not owned by the current actor may be `readOnly`.
- PENDING DISCOVERY: the conditions drawer and evidence linking (drag and drop onto conditions), Documents with content, and the exact side effect of `POST …/open` (it appears to record that a research item was opened).

## 10. Upstream data dependencies and RP2 bundles

An Orion feature requires validation of patient race extraction from the Patient resource of the RP2 bundle. RP2 is therefore an upstream dependency of Orion testing.

The following were **PENDING DISCOVERY** at the start of the 2026-12-11 live session; status after it:

1. How RP2 bundles are generated. **Still pending** (upstream of Orion; ticket text says "normal RP2 intake").
2. Where RP2 bundles are stored. **Partly answered:** a review carries an "AIEE output prefix"; the debug API reports `sources.aiee` as `not_configured` for seeded charts. The storage location itself was not seen.
3. How to retrieve the RP2 bundle associated with an Orion chart. **Pending:** only for a chart that has an AIEE output prefix (`GET /orion/api/debug/reviews/<review id>` for a completed review, "Original AIEE state" in the change explorer). No such chart was available.
4. How the relationship between an RP2 bundle, a patient and a chart is identified. **Partly answered:** by review ID (and the AIEE output prefix on that review).
5. Whether QA can independently create synthetic RP2 bundles. **Pending.** QA can create synthetic *charts* without a bundle (section 11); the Debug Reviews Race selector does not prove RP2 parsing (ticket #204585).
6. Whether QA can modify existing synthetic RP2 bundles. **Pending.**
7. Whether QA can submit an RP2 bundle and trigger Orion chart creation. **Pending.** Tickets say a developer prepares the chart through normal RP2 intake with a named fixture file (`story-199909-qa-fixtures.json`).
8. Whether RP2 bundles can be reprocessed. **Pending.**
9. Whether an existing internal application, API or utility provides any of the above. **Answered in part:** the Debug Reviews page and its test-data API (section 11).
10. How QA can inspect the resulting DP1 export. **Answered** (section 13).
11. How QA can independently validate downstream Smart MEAT processing. **Partly answered** (section 14).

Consequences:

- Test cases that require **controlled RP2 input** (a chosen race value, absent race, multiple race entries, malformed extensions) are still **potentially blocked** until a developer-prepared RP2-intake chart or an RP2 submission path is available. UI validation on seeded charts works.
- Observing a value in Orion does not establish correct extraction from RP2 unless the source bundle is independently verified.
- When a case is proposed, state which of items 1-8 it depends on.

## 11. Test data creation and ingestion

| Question | Status |
|---|---|
| Existing synthetic charts available in Devtest/QAstage | VERIFIED (Devtest, 2026-12-11): 25 active and 25 completed reviews of seeded patients are listed by the queue API; all examined completed ones are seeded without an AIEE source. Seeded patients have race "Black or African American" or "White" |
| Charts with varied race values available | PENDING DISCOVERY (the Race selector below can create them; none was created) |
| Synthetic chart creation mechanism | **VERIFIED (read only; nothing was created):** `/orion/debug/reviews` ("Debug Reviews", reachable with the discovery account's roles `vcc`, `vccsupervisor`, `vcctrainee`, `vccclinicaltrainer`). It offers four ready profiles (Normal Review, Dx Category Level, two Cardiorenal suppression trees) and a **Custom scenario**: starting profile, visit date, how many, gender, **Race** (Black or African American 2054-5, White 2106-3, Asian 2028-9, American Indian or Alaska Native 1002-5, Native Hawaiian or Other Pacific Islander 2076-8, Other Race 2131-1, Unknown UNK), age or birth date, names, MRN, site, plan, LOB, Compass mode, treating provider, "Complete the review", conditions (DxCat search), **Labs** presets (eGFR / HbA1c coded, local code or no code, **eGFR AA / Non-AA pairs**, **eGFR race: pre-fill**, **eGFR race: drag-and-drop**) and free labs, vitals, an encounter note, "EHR shapes" (Epic and athena imaging, urinalysis, pathology, notes, multi-page documents), **Smart MEAT answers** (JSON list), an **Edit as JSON (every API field)** switch, and a **Create custom review** button. Its contract is `docs/development/test-data-api.md` in the Orion repository (not read). Creating a review is a data change and was not done |
| Bulk and training charts | VERIFIED (read only): "Load training charts" (chart files or pasted JSON, trainees, one visit date) and "Delete a batch" (a batch ID such as `training-20261203-…`). Not used |
| Seeding from the queue | VERIFIED in client code: the queue's **Admin settings** dialog has Seed Sample Data, Seed New Patient, Seed Conditions, Seed More Conditions Only and **Reset All Data** (`POST /orion/api/debug/seed` with `seed` or `seed_conditions`; `POST /orion/api/admin/seed` with `reset`). Reset All Data clears the database: never use it |
| Ingestion path for new synthetic charts through RP2 | PENDING DISCOVERY (see section 10) |
| Data preparation and cleanup procedures | PENDING DISCOVERY (the debug page has "Delete a batch" for training batches; cleanup of a custom review was not found) |

Test data stays synthetic: Devtest and QAstage records are synthetic by the trusted classification, and no plan confirmation is needed (data policy 3). Record identifiers and bundle excerpts may be noted here when they help reproduce a procedure; label them synthetic.

## 12. RP2 bundle accessibility and inspection

- VERIFIED: no Orion UI or patient API route exposes an RP2 bundle. The patient API returns a flattened patient, labs with FHIR-style source references (`Observation/<id>`), conditions, medications, documents, imaging, procedures, devices, observations and evidence spans (`/orion/api/patients/<patient id>/<resource>?reviewId=<id>`); none is the bundle.
- The only bundle-shaped access found is the **AIEE** original state in the review change explorer / debug JSON (section 13), available when the review has an AIEE output prefix. Not exercised with real data.
- PENDING DISCOVERY: any other storage or utility for RP2 bundles.

## 13. Downstream data exports (DP1)

VERIFIED (Devtest, 2026-12-11, live, read only):

- The Debug Reviews page has **Inspect a completed review**: enter a completed review ID, **Open change explorer** opens `/orion/debug/reviews/<review id>` with DP1 version (1.4.0), conditions (original AIEE state, final Orion / DP1 state, what changed), evidence records, a timeline of recorded events and a Raw JSON tab; **Download debug JSON** is `GET /orion/api/debug/reviews/<review id>?download=1`.
- The JSON (`schema_version review-debug/0.1.0`) has `review`, `sources` (`dp1` with `status` and `schema_version`, `aiee`), `dp1` (`schema_version`, `visit_id`, `member_id`, `lob`, `run_id`, `condition_list`, `evidence_list`, `reviews`, `normalized_clinical_context` with vitals, labs, medications, diagnostic tests, mental health and kidney damage markers, including `labs.gfr`), `conditions`, `evidence`, `revision_history` and `warnings`.
- Only **completed** reviews have DP1; the debug JSON of an in-progress review was not available. DP1 is rebuilt with the current code on the debug page, so a story that depends on the saved `dp1.json` needs a review completed after the deploy (ticket #196189 guide).
- Race presence in DP1 for charts created from RP2 is still REQUIREMENT-DERIVED: no race field appeared in the examined seeded reviews.

## 14. Smart MEAT processing

- VERIFIED: the chart's Labs section shows the race-specific eGFR series and their trend (alt text exposes the first and last values); the labs API rows carry `smartMeatDrop`. Smart MEAT questions per condition (for example "labs.gfr.performed", kidney damage markers) are part of the condition cards and the client code ("SMART MEAT" rules such as GFR 0-14 within 15 months for dialysis). The feature flag `smartMeatDataEntryEnabled` comes from `GET /orion/api/feature-flags`.
- PENDING DISCOVERY: the Smart MEAT form of a condition (the conditions drawer was not opened); the GFR pre-fill and drag-and-drop behavior (needs a chart with a race preset); the saved answers. The Debug page can pre-load Smart MEAT answers (JSON) on a new custom review.

## 15. Application logs and diagnostic accessibility

- VERIFIED: the Orion System Health route exists, but the discovery account was redirected to `/orion/unauthorized` (R.7B.5, and again 2026-12-11). Access is permission-dependent.
- VERIFIED: the Debug Reviews change explorer is a diagnostic view (event timeline, `revision_history`, warnings such as `AIEE_PREFIX_NOT_CONFIGURED`) available to this account.
- OBSERVED: the browser console reports 2 errors on every Orion page; one request that fails on every page is `/_vercel/insights/script.js` (404). The errors were not read, so their cause is unconfirmed.
- PENDING DISCOVERY: application logs for RP2 ingestion; whether the "Application logs exclude race values" test (#204596, dev only) can be checked by QA.

## 16. Known testing limitations and blockers

| Blocker | Applies to | Status |
|---|---|---|
| No established way to supply controlled RP2 input | Cases needing specific upstream values | **Potentially blocked** (PENDING DISCOVERY); the Debug Reviews Race selector creates charts **without** a bundle and does not prove RP2 parsing |
| DP1 and Smart MEAT inspection | End-to-end downstream validation | **Resolved for completed reviews** (section 13); Smart MEAT forms not yet explored |
| System Health redirects the discovery account to `/orion/unauthorized` | Health or diagnostic checks | BLOCKER for that account (R.7B.5) |
| Start Review, Review actions, Report Issue, Admin settings, Exit Review, Prep Complete, Reset owner, Seed and Reset actions on the debug and admin pages | Any case that would use them | Change application state: need explicit approval of the exact action (the execution gateway now classifies these names as persistent or destructive) |
| Opening a chart | Any case that opens a chart | State change (reviewer assignment through Start Review; `POST …/open` on Research Mode load); the owner permits it for the synthetic Devtest pilot with explicit approval |
| QAstage Orion not live-verified | QAstage execution | See `playwright.md` and `AGENTS.md` |

## 17. Verified testing procedures

### Find a seeded chart and read its demographics and race (read only apart from the chart-open side effect)
- Environment / date verified: Devtest, 2026-12-11 (live, Edge, Playwright MCP 0.0.86 through the Gatekeeper gateway; own seeded charts only).
- Reference: patient race story #199909 (UI validation, not RP2 parsing).
- Prerequisites and permissions: signed-in session (SSO by a person); roles `vcc` or higher; a seeded or developer-prepared chart.
- Steps:
  1. Open `/orion/queue`, type the Visit ID in the search box, activate **Search** (Visit ID is an exact match). Take a fresh snapshot afterwards: clicks return no page content.
  2. Read the row (name, MRN, Visit ID, age, plan, priority, status).
  3. To read without Start Review, `GET /orion/api/reviews/<review id>/context` first (`readOnly`, `reviewMode`, `ownedByCurrentActor`), then open `/orion/evidence-engine?reviewId=<id>` (or `/orion/research-mode-v2?reviewId=<id>` for `manual` reviews). Start Review is the product path and changes state.
  4. Read Race and Ethnicity in the banner; in Research Mode use **Expand Demographics**.
  5. Cross-check with the API: `GET /orion/api/patients/<patient id>?reviewId=<id>` (`race`, `ethnicity`, `dob`).
- Expected observation: banner, Research Mode and API show the same race text.
- Limitations: does not exercise RP2 parsing; a chart opened from the queue by Start Review may assign the reviewer.
- Mode: read-only except the chart-open effects above.

### Read the final DP1 of a completed review
- Environment / date verified: Devtest, 2026-12-11 (live).
- Prerequisites and permissions: a completed review ID (`GET /orion/api/work-queue/completed?type=vcc&scope=completed&limit=25`); Debug Reviews page access.
- Steps: open `/orion/debug/reviews`, type the Review ID under **Inspect a completed review**, use **Open change explorer** (or read `GET /orion/api/debug/reviews/<id>`), then read `sources.dp1`, `dp1.normalized_clinical_context.labs.gfr` and the Conditions, Evidence, Timeline and Raw JSON tabs.
- Expected observation: DP1 version 1.4.0 with the review's final state; `sources.aiee.status` tells whether an upstream AIEE state exists.
- Limitations: completed reviews only; rebuilt with current code.
- Mode: read-only.

## 18. Unresolved technical questions

Section 10 (RP2 items 1-8, the controlled-input path) and the PENDING DISCOVERY items in sections 7, 9, 11, 14 and 15. When one is answered, move it to the right section with its evidence and remove it here.

## 19. Discovery history

| Date | Environment | Reference | Change |
|---|---|---|---|
| 2026-12-11 | none (no live discovery) | Patient race extraction feature | File created. RP2 and demographics knowledge recorded as REQUIREMENT-DERIVED or PENDING DISCOVERY; no application observation made. |
| 2026-12-11 | none (policy change, no live discovery) | Data policy 3 (environment data classification) | Data handling wording aligned with the trusted `synthetic` classification of Devtest and QAstage; no finding changed status. |
| 2026-12-11 | Devtest (live, Edge, Playwright MCP 0.0.86 behind the Gatekeeper gateway, synthetic classification) | Owner-authorized live qualification and Orion discovery | Chart opening, search, banner and Research Mode demographics, race and ethnicity, patient and review APIs, labs with eGFR AA / non-AA and `smartMeatDrop`, Debug Reviews (creation mechanisms, change explorer, DP1 1.4.0), client routes, unsafe controls. Nothing was created, completed, reset or deleted. Own seeded charts only; the Compass status calls and the `POST …/open` of Research Mode are the only application writes observed, both triggered by page loads. See `playwright.md` §14. |
