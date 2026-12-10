# Execution planning: reviewer-confirmed test data and supplied values

**Date:** 2026-12-10. **Scope:** local implementation, mock-tested only. **Authorization:** explicit owner request ("Do both A and B") for these two corrections to the Milestone 4B.1/4B.2 data-protection workflow, and for nothing else. This is not live-verified: no Claude session, ADO request or application browser was used, and no real artifact was changed.

## 1. Problem

Story 192866's execution plan (`E20261210T060630Z-62336e`, run `20261210T045743Z-71562a`) had 8 of 9 cases Blocked by data protection. These were the causes:

- **Identifiable test data with source `to-be-provided`.** The planner proposed "Tester-owned visit copy review URL" for eight cases (and "Pre-fix reference content" for TC-005). Data policy 2 keeps a case Blocked until a person confirms that such data is synthetic. Before this change, the only way to confirm it was to edit each entry's JSON with `source: "confirmed-synthetic"` and a `dataConfirmations` object. The edit had no reviewer check, and a wrong shape (for example an array) produced a schema error that was hard to read.
- **No literal values.** A plan keeps only `<placeholders>` (`buildEntry` removes literal values), so a URL or chart ID that a tester needed could not reach the session at all.
- **Planner blockers.** The planner's own `blockers` text keeps a case Blocked until a person edits it out. Confirming data does not remove these blockers; this change does not alter that.

## 2. What changed

### A. Reviewer-gated confirmation

- **Strict reviewer.** Confirming test data as synthetic is now a strict authorized-reviewer action (`SM1_AUTHORIZED_REVIEWERS` / `GATEKEEPER_AUTHORIZED_REVIEWERS`). With an empty allowlist it is refused. The rule applies to an entry edit that newly confirms data (`ExecutionPlanService.editEntry`) and to the new bulk route. Plain edits that confirm nothing are unchanged.
- **Bulk confirmation.** `ExecutionPlanService.confirmData` and `POST …/executions/:executionId/confirm-data` (`{expectedPlanRevision, name, statement, localCaseIds?}`, strict) confirm one item in every entry that has it, or only in the selected cases, in **one** plan revision (audit `data-confirmed`). The statement must be 10–500 characters. The result lists the confirmed cases and the skipped cases with their reasons. Cases are skipped when they are excluded, already confirmed, have a non-confirmable source (`ticket-reference`, `existing-environment-data`), contain employee or credential data, or are stale.
- **Never confirmable.** Credential and employee data (`neverConfirmable` in `derive.ts`) is refused in both paths. Ticket values still follow `SM1_ALLOW_TICKET_VALUES`.
- **Approvals.** No approval is granted. Each confirmed entry is re-derived (`buildEntry`, origin `edited`), so its approvals are invalidated through the existing `dataScopeHash` binding, and other cases' approvals are unchanged.
- **Clearer errors.** `dataConfirmations` given as an array or a string, or confirmation statements placed at the top level of the entry, now produce an explicit message with an example.
- **Workspace.** The Execute tab has a **Test data awaiting confirmation** section listing each unconfirmed item, its cases and a **Confirm as synthetic (N cases)** button. The button is disabled for non-reviewers.

### B. Values supplied at run time

- **Who and what.** When starting or retrying an attempt in the Workspace, an authorized reviewer (strict) may enter a value for each confirmed-synthetic item of a runnable case (`readiness.suppliable`). The limits are 20 items and 500 characters each.
- **Validation** (`core/execution/supplied.ts`, `resolveSupplied`):
  - No control characters, whitespace, quotes or `< >`. Nothing that the credential scrubber would change (tokens, e-mail addresses, sign-in parameters).
  - A value with a scheme must be an `https` URL with no user name or password, on an approved application route of the plan's environment (`locateUrl` kind `app`).
  - Anything else must be a conservative identifier: `^[A-Za-z0-9][A-Za-z0-9._:/#-]{0,199}$`.
  - Error messages never repeat the value. The run route checks all of this before a job is queued.
- **Storage.** The plan is unchanged: no value, no new revision, and the approval hashes stay the same (tested). The attempt records only `suppliedData[]`: `{name, kind, masked, sha256, localCaseIds, by, at}`. The `execution-started` audit entry records the same fields without the reviewer. A URL is masked as its safe location plus `?…`. An identifier is masked as its first two and last two characters (`…` if shorter than 8).
- **Session.** The execution session sees only the token `<supplied:NAME>` (in prompt data blocks it appears escaped as `<supplied:NAME>`), with a fixed usage note.
- **Gateway** (`ExecutionGateway`):
  - It substitutes the token in tool arguments only for an action whose `dataRefs` lists that item.
  - A token without a value, or used by an action that does not list the item, is denied.
  - Every response and error message is masked back to the token before credential scrubbing.
  - Engine logs, events and stored text pass the same mask.
- **Guard.** `browserGuard.ts` allows `browser_navigate` whose `url` is exactly a supplied token of the attempt (`Policy.suppliedTokens`). The gateway then validates and substitutes it; the real URL was already checked against the environment's application routes. All other guard decisions are unchanged.
- **Report.** The Milestone 5 report shows "Supplied test data (this attempt only, masked)" with the masked form only. The Results tab shows a **Supplied test data** row per attempt.

## 3. Files

- **Core:** `core/execution/derive.ts` (`CONFIRMABLE_SOURCES`, `neverConfirmable`), `service.ts` (`confirmData`, `editEntry` gate, `draftShapeProblem`), `supplied.ts` (new), `results.ts` (`SuppliedDataRecord`, `Attempt.suppliedData`), `engine.ts` (`checkSupplied`, resolution, masking, session entry).
- **Browser:** `core/browser/gateway.ts` (substitution, `dataRefs`, masking), `core/browser/guard/browserGuard.ts` (token exception).
- **Server:** `core/server/app.ts` (`confirm-data` route, `supplied` run body, `readiness.suppliable`, pre-queue check).
- **Report:** `core/report/model.ts`, `collect.ts`, `html.ts`.
- **UI:** `ui/src/api.ts`, `ui/src/tabs/ExecuteTab.tsx`, `ui/src/tabs/ExecutionResults.tsx`.

## 4. Tests

- `execution.test.ts`, "reviewer-confirmed test data" (3 tests):
  - bulk confirmation, selected cases, skips, unchanged approvals of other cases, the audit entry, a stale revision and a short statement;
  - authorization: non-reviewers refused in both paths, plain edits still allowed, employee data refused, an empty allowlist refused;
  - shape errors.
- `engine.test.ts`, "supplied test data values" (3 tests):
  - substitution and masking, including escaped tokens;
  - no value in any stored file;
  - plan hash unchanged;
  - masked records;
  - validation and authorization (`checkSupplied`);
  - the guard token exception.
- `server.test.ts`:
  - the empty-allowlist test now expects 403 for data confirmation (edit and bulk);
  - a new route test covers `confirm-data` (strict body 400, 200 with TC-002 Pending, 409 stale, 400 unknown name), `readiness.suppliable`, a strict `supplied` body and the 400 for an unconfirmed name before any attempt.
- The existing approval test "requires explicit approval of write and cleanup actions…" now expects the empty-allowlist data confirmation to be refused. It still checks that the write approval is refused.
- No new UI end-to-end test was added (see section 6).
- **Results (2026-12-10, local):**
  - typecheck pass; UI build pass;
  - `gatekeeper:test` 256, `gatekeeper:core:test` 410 (was 403: 7 new), `ado:test` 35, `sm1:ui:test` 25;
  - all passing.

## 5. Limitations

- Mock-tested only; not live-verified with a real planner, gateway or browser.
- The console `sm1:execute` / `gatekeeper execute` does not accept supplied values. They are Workspace-only.
- Planner blockers remain until the entry is edited.
- Masking replaces the exact value. If the application echoes a reformatted form (for example a percent-encoded or re-ordered URL), that form is not masked by value. The ordinary credential scrubbing still applies. Masking is best-effort.
- The supplied value is held in memory for the attempt only. A retry needs the value again.
- **Report hash.** The report model gained `selected.supplied`, so a report regenerated now has a different model hash than the existing Milestone 5 report, even for an attempt without supplied data. Existing reports and records are unchanged.
- The guard accepts a token for `browser_navigate` only. Typing a token goes through the existing typing rules for approved TransientInput or write actions.

## 6. Not done (proposals)

- A UI end-to-end test of the two new Workspace sections (the backend and route behaviour is covered).
- Supplied values in the console command.
