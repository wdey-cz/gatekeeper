# Review test data in guided execution (2026-12-13)

Mock-tested only. No live browser execution was run for this stage.

## Problem

Test data a person saves in Review (`review/gaps.json`, encrypted, items `TD-nnn`) reached only the Playwright-tests workflow (`core/execute/run.ts`). The guided execution engine never read it, and the plan holds only `<placeholder>` values with no link to a Review item. A run therefore started without the Visit ID the person had already entered, and the agent could only search for a record.

## What changed

- **Mapping.** `planReviewData` (`core/execution/supplied.ts`) maps each planned data item of the cases about to run to the Review item with the same normalized name. A unique match is required. The Review service is the only reader of the saved values (`executeInputs`, `executionValues`); it is injected into the engine as `EngineDeps.reviewData` by `server/app.ts`. Nothing in Review is changed.
- **Applicability.** A value is used only for the cases it was saved for (`applyToAll` resolves to every case of the design, otherwise its case list). An explicit value given with the run takes precedence for the same name.
- **Supply.** Review values go through the existing supplied-value mechanism: held in memory for the attempt, masked token `<supplied:NAME>` for the agent, substituted by the gateway only for actions whose `dataRefs` list the item, masked in every response, event and evidence. The attempt keeps only the masked form and the SHA-256.
- **Validation.** A Review value is free text a person typed, for example `MRN: SEED-881841619 Visit ID: 975179093`. It may contain spaces and `. _ : / # , ( ) -`, up to 500 characters. Quotes, angle brackets, backticks, control characters and `@` are refused, and the credential, token, e-mail and sign-in-account detection still applies. A value starting with `http(s)://` is validated as an approved URL as before. Values that do not come from Review keep the stricter rules.
- **Authorization.** Using Review values needs a strict authorized reviewer (`SM1_AUTHORIZED_REVIEWERS`), like any supplied value.

## Reporting (nothing is silently ignored)

Each planned item of each case that will run gets one state, shown in Execute (Run the approved plan), written to the run's console output and events, and recorded in the `execution-started` audit entry (case, item name, Review item ID, state; never a value):

| State | Meaning | Effect |
|---|---|---|
| supplied | Review value found and usable | passed to the agent as a token |
| overridden | a value given with the run is used | Review not read for that item |
| environment-search | no Review item matches, and the plan allows finding a record in the environment | case runs; the agent searches. Distinguished from a Review value |
| not-supplied | Review lists the item with no saved value, or no item matches and the plan needs a value | case runs, flagged to the person |
| blocked | a Review value exists but cannot be used: secret kind, unreadable, saved for other cases, or an ambiguous name | the case is Blocked with the reason and starts no session |

An invalid value (for example a quote in it) refuses the run before it starts (HTTP 400), naming the item and never repeating the value. A Review that cannot be read refuses the run too.

## Not changed

Credential protections, the Review data and routes, the plan and its approvals and hashes, the gateway, the execution restrictions, the Delete policy, restoration, V1, `inspect.ts`, `results.ts` and authentication.

## Known limits

- A value helps only when an approved action lists the item in `dataRefs` and can type or navigate with it. If the plan has no such action, the agent proposes an amendment.
- The page may show parts of the value (for example the Visit ID) that the application displays itself. Only the whole saved value is masked.
- Review item `TD-001` ("VCC account" in story 177707) matches no planned item and is not used.
- An item the plan lists under a different name than Review (TC-003's "multi-sentence" review) is reported, not mapped. Matching is by name only.
