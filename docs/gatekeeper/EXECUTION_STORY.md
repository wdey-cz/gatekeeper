# Create Execution Story (V2 Execute)

Status: implemented, mock-tested only. No live Claude, Azure DevOps or browser run was made.

## What it is

The V2 Execute tab has one purpose: **Create Execution Story**. One tool-less Claude session consolidates every approved test case of the
selected run into one sequential, browser-understandable execution story and identifies the test data it needs. Nothing is run in a browser.

The old Execute workflow (approved-case list, test data, planner context, environment selector, execution plan, approval, run, report and the
Playwright tests panel) is no longer rendered. Their backend routes, services and historical records are unchanged and unmounted.

## Screen

1. Initial: story and run information, the number of approved cases, **Choose another story**, **Create Execution Story**, and the description
   "Create execution story of approved test cases". No case list and no environment selector. The environment is fixed (see below).
2. After the click: real backend progress (current step, elapsed time in minutes, the last log lines).
3. After generation: the story (title, summary, numbered instructions with expected results, the test case IDs and requirement IDs each
   instruction serves, tokens and time), then any missing test data with an input per item.

If the run already has a story, reopening Execute shows the newest one (a saved story, or a draft still waiting for data).

## Backend

- `core/execute/executionStory.ts` (`ExecutionStoryService`), skill `gatekeeper-execution-story`, session stage `ExecutionStory`, job kind
  `execution-story` (the existing single-runner queue: one Claude job at a time, cancellation and duplicate refusal apply).
- Routes (under `…/runs/:runId/execute/execution-stories`): `GET` (approved count and stories), `POST` (strict empty body; starts the job),
  `GET /:executionId`, `PUT /:executionId/data` (strict body of name/value pairs). No route accepts cases, a prompt, a path, an environment or a
  URL.
- The backend reads the approved cases itself (stored decisions). The session receives all of them with steps, expected results, preconditions,
  requirement and scenario IDs, and no unapproved case.
- **Environment.** The project's selectable environment whose supplied data its trusted policy declares synthetic (Devtest for SM1). No setting.
- **Validation (deterministic, never taken from the model).** Instruction numbers run 1..n; every approved case appears in at least one
  instruction; no other case ID appears; requirement IDs must trace to the instruction's cases; every `data_refs` name is a listed data item; text
  with credential-like content is refused. `test_cases_covered` is derived from the instructions. Incomplete coverage fails the job and writes
  nothing.

## The artifact

`<artifactRoot>/<story>/<run>/execute/<execution_id>/execution_plan.json`, the only file written. Execution IDs look like
`ES20261213T100000Z-abc123` and cannot collide with the Playwright workflow's `P###`, `G###` and `X###` names; its store ignores the folder.

Exactly five top-level fields:

| Field | Content |
|---|---|
| `tokens_used` | The provider-reported usage of the one session (`input_tokens`, `output_tokens`, `thinking_tokens`, `cache_creation_input_tokens`, `cache_read_input_tokens`; any value the provider did not report is `null`). `null` as a whole when the provider reported none. Never estimated. |
| `time_taken` | Measured wall-clock milliseconds of the generation session. |
| `execution_story` | `environment`, `title`, `summary`, `instructions[]` (`order`, `instruction`, `expected_result`, `test_case_ids`, `requirement_ids`, `data_refs`). |
| `test_cases_covered` | Per approved case: `test_case_id`, `title`, `requirement_ids`, `instruction_orders`. |
| `test_data_required` | Per item: `name`, `description`, `test_case_ids`, `kind` (`identifier` or `credential`), `status` (`supplied`, `missing`, `withheld`), `value`. |

It is written once, atomically, and never replaced. It is written only when coverage is complete and no non-credential item is missing a value. No
audit, manifest or other file is created. Until then the draft is held in memory (at most 20; lost when the Workspace restarts, in which case the
story is created again).

## Test data

- Collected in Execute and stored only in this file. Never written to Review, never a new Review entry. Review data is not read.
- A value is free text of letters, digits, spaces and `. _ : / # , ( ) -` up to 500 characters. Quotes, angle brackets, backticks, control
  characters, `@`, web addresses and anything credential-like are refused with a message that never repeats the value. Numeric identifiers of any
  length are allowed (owner decision 2026-12-12).
- Items of kind `credential` are never collected or stored. They are listed as `withheld` with a null value and do not block saving.
- The story refers to a data item by name (`<Visit ID>`); the model is told never to invent a value.

## Executing the saved story (Stage 2, owner decision 2026-12-14)

- **Button.** After a story is saved (complete) the Execute screen shows one **Execute** button, separate from the story. It posts an empty body to `…/execute/execution-stories/:executionId/execute`; the backend reads the saved story and takes the environment, browser, sign-in and data itself. No selector, plan, approval or case choice exists.
- **One session.** `ExecutionStoryRunService` (`core/execute/executionStoryRun.ts`) takes the environment's Edge profile lock, starts the pinned Playwright MCP server, signs in automatically (no manual sign-in; one attempt for the pre-check and one for an expiry during the run; MFA is never bypassed), serves the execution gateway in story mode and starts a single guarded browser session (skill `gatekeeper-execution-story-run`). The old Planner, spec generator, Playwright Test runner and the guided engine's approvals are not used. Permission comes from the data (AGENTS.md, "Story execution: data-ownership policy").
- **The log.** `execute/<execution_id>/execution.log` is the run's progress record (Stage 3 adds the evidence, the results record and the two reports below). One line per event, `YYYY-MM-DD HH:MM:SS | action` in UTC, written while the run proceeds. **Every run starts with a fresh, empty log that replaces the previous one (it is not kept, not appended to, even when the execution ID is reused).** The replacement happens only when a run actually starts, after the story is verified, so a run that never starts leaves the earlier log whole: execution start, sign-in, every gateway call (step label, tool, target role and name, status or refusal reason), the agent's own per-step report (labelled "reported by the agent"; it is not verified evidence), the statement that restoration is not implemented, and at the end the total tokens, the duration and the start and end timestamps. Tokens are the provider's own counts summed; when none were reported the line says "not reported by the provider", never zero or an estimate. A rerun appends to the same file; the screen shows the latest run.
- **Timing.** Each browser call line ends with numbers only: `[start +12.4 s; total 3.1 s = browser action 0.9 s + gateway checks 2.0 s (6 browser calls) + wait 0.5 s; agent 2.4 s before this call]`. *Browser action* is the one forwarded browser call (for a click or navigation it includes Playwright's own navigation wait); *gateway checks* are the gateway's own tabs, element and page-snapshot reads (the count includes the action); *wait* is the gateway's own pause (the review-binding poll); *agent* is the time since the previous call ended (or since the session started), which is the model round trip and the agent's own reasoning together. Refused calls are timed too. A closing `Timing:` line before the token total sums them and adds the session's model turns and duration when the provider reported them. It is for finding bottlenecks only; it never feeds outcomes, reports or evidence, and holds no value, credential or page content.
- **Never in the log.** Credentials, the sign-in account, tokens, e-mail addresses and supplied values (shown as `<supplied:NAME>`).
- **Reading.** `GET …/execution-stories/:executionId/log?from=N` returns the lines of the current run from line N (scrubbed, capped). The page polls it every 1.5 s while the job runs and once more after it ends; it stays visible.
- **Outcome.** `succeeded` only when the session reported every step as done; otherwise `failed`. Configuration, profile, Edge, server or sign-in problems are `blocked`. A cancelled job releases the browser and the lock and rolls nothing back.
- **Bounds.** The call budget is the larger of the configured per-case budget and twelve calls per step (at most 400); the session budget and time are the larger of the per-case and the run settings, as in the guided engine.
- **Evidence (Stage 3, owner-approved 2026-12-14).** What the gateway stores during the run is kept under `evidence/<run>/EV-nnnn.txt|png` (scrubbed text, or the located screenshot), each item with its step, type, file, SHA-256 and size. A rerun gets its own `<run>` folder; earlier evidence is kept.
- **Results record.** `execution-results.json` (canonical, rewritten per run, strict schema `StoryRunResults` in `storyRunResults.ts`) holds the status, timestamps, duration, provider-reported tokens (input, output, total; null when unreported), per-step and per-test-case outcomes, the evidence index and the agent's statements. Outcomes are derived by the backend: a step is **Passed** only when the agent reported it done, the gateway stored an observation for it (the before-state of an interaction does not count) and the gateway refused none of its calls; **Failed** needs the agent's failed report plus stored evidence; a refusal or a blocked report is **Blocked**; done or failed without evidence is **Not verified**; unreported or skipped is **Not executed**. A test case takes the worst outcome of its steps and is Passed only when all are Passed. Stored evidence shows what the page displayed; it does not prove the expected result, and the report says so.
- **The two reports.** After the run ends (also when it was blocked, failed or cancelled) the backend writes `execution-report.html` and `execution-report.pdf` beside the log, from the results record only: story and execution IDs, start, end and duration, tokens, chapters, covered test cases with Passed, Failed, Blocked, Not verified or Not executed, expected result against what was observed (agent statements labelled "Reported by the agent"), evidence references, and failures and refusals. The PDF is the same HTML through the existing local renderer (offline, JavaScript disabled). The Milestone 5 report is unchanged. A rerun removes the earlier reports first and replaces them. If the PDF cannot be rendered the HTML is kept and the log says so.
- **Downloads.** `GET …/execution-stories/:executionId/execution-report.html` and `….pdf`: validated story IDs only, attachments with nosniff, no-store and a sandbox CSP, refused when the results record does not match the story. The log response says which reports exist (only after the run has finished), and the Execute screen then shows Download HTML Report and Download PDF Report.
- **Not verified.** Mock-tested only. No live sign-in, no live browser run and no real ownership check on real pages has been done.

## Not done by the story creation stage (superseded for execution by the section above)

No browser execution, no Playwright planner, no restoration, no change to Review approval, to authentication or to the masked supplied-value
mechanism of the guided execution engine (still in the backend, unused by this screen), and no change to V1.

## Limitations

- URL values are refused in this stage (the application addresses come from the environment configuration, not from the story).
- A draft is memory-only by design.
- The fixture server's fake Claude has no execution-story answer, so the browser tests cover the refusal path against the real backend and the
  success path through route mocks; the backend success path is covered by `executionStory.test.ts` and `server.test.ts`.
