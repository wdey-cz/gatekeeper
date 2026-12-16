# Pipeline run store and the Generate pipeline (GateKeeper V2, storage Stage B1)

Status: implemented and mock-tested (synthetic data and a scripted fake Claude only). Not live-verified. The UI (Stage B2) is
not part of this stage and was not changed.

## 1. Run layout

```
pipeline_artifacts/<project>/<story>/<run>/
  run.json                                   the one run-level record: status, request, timing, tokens, LLM calls
  stages/<stage>/output.json                 the validated output of a completed stage (envelope with upstream hashes)
  stages/<stage>/attempts/attempt-NNN/       write-once: error.json, logs.json, input.json (answers), archived output
```

Stages, in order: `fetch`, `plan`, `library_analysis`, `traceability`, `test_generation`. Run IDs stay timestamped
(`<yyyymmddThhmmssZ>-<6 hex>`).

| Stage | Kind | What it does |
|---|---|---|
| fetch | read-only Azure DevOps session (`gatekeeper-fetch`) | Reads the story. The dossier is built by the backend from the session's tool calls. Freezes the chosen resources and records the Azure DevOps project. |
| plan | tool-less session (`gatekeeper-plan`) | Analyses the saved dossier. May raise at most 8 plain-language questions. |
| library_analysis | deterministic | Attaches knowledge that shares wording with each question (a hint, never an answer). Stops the run as `needs_input` when questions exist. |
| traceability | deterministic | Lists the requirement targets (`traceability-2`). |
| test_generation | tool-less sessions | Design, bounded repair, independent review, coverage, and the map from requirements to cases. |

## 2. Rules that hold

- **A run is complete only when every stage completed.** Test generation completes only when the design **and** the independent review
  are valid. Open review findings are allowed (the run completes with reasons and stays reviewable); an invalid or failed review makes
  the stage, and the run, `failed`.
- **Review sees only complete runs.** `listRuns` returns completed runs; `loadRun` refuses any other run; `readRunView` withholds a stage
  output that fails verification. A failed or `needs_input` run is never offered as completed.
- **Retry resumes at the first stage that has not completed.** Completed stages are verified (hash, run, story, stage, attempt and
  upstream hashes) and reused. Fetch is never repeated once it completed, so a retry never reads Azure DevOps again.
- **Answers.** When the run is `needs_input`, a retry carries answers bound to the open questions by ID (every question needs an
  answer; bad answers are refused in plain words before anything starts). The plan stage is written again with the answers; further
  questions from that attempt are discarded and counted. Answers are recorded with the attempt that used them and given to the plan and
  to test design as a `CLARIFICATIONS` data block. A later plan retry reuses the last answers.
- **Concurrency.** One worker per run (an exclusive lease); a second one is refused with `busy` and starts nothing.
- **Accounting.** Time, LLM calls and tokens are derived only from attempts. A value a session did not report is `null`, never zero. A
  deterministic stage records zero model calls. Totals are recomputed from attempts, so retries are never double counted.
- **No derived files.** No Markdown or other derived file is persisted; views are rendered when needed (the old appendix files
  `fetch.json`, `plan.json`, `traceability.json` and the `appendix/` folder are gone).
- **Analysis-only CLI runs** (`analyze`) keep their legacy output and are not shown in the UI.

## 3. Readers

`run.json` and the stage outputs are the single source for Review (`publish/runs.ts`, `workspace.ts`), publication and the ADO target
(`publish/adoTarget.ts`, `adoTargets.ts`), resources (`resources/snapshot.ts` reads the snapshot from the fetch output), execution
planning, the QA report (`report/collect.ts`), `doctor --artifacts` (`compatibility/inspect.ts`, which verifies run stores with the store's
own checks and reports an incomplete run as INFO), the traceability view and the run summaries. The manifest the readers see is an
in-memory derivation (`derivedManifest`), not a file.

## 4. Backend API (compatible with the V2 UI)

- Existing: `POST /jobs/generate` (job `stage` strings and the result fields `status`, `statusReasons`, `testCases`, `traceability` are unchanged; `job.runId` is set as soon as the run exists).
  Job outcome: complete → `completed`; completed with reasons or waiting for answers → `incomplete`; failed or invalid → `failed`; cancelled → `cancelled`.
- New (read and queue only; same session, CSRF, Host and Origin checks):
  - `GET /stories/:id/pipeline-runs`
  - `GET /stories/:id/runs/:run/pipeline` (stage states, failure, open questions, answers, `canRetry`)
  - `POST /stories/:id/runs/:run/pipeline/retry` with optional `{ answers }` (queues a `generate` job, 202).

## 5. Tests

`generatePipeline.test.ts` (run creation and unique IDs, stage persistence, failure records, retry from the failing stage, fetch never
repeated, answers, strict completion, damaged upstream blocking a retry, concurrency, accounting, isolation). The older suites were
migrated to the new layout through `writeRun` in `fixtures/publishFakes.ts`, which writes a run exactly as the store does.

## 6. Not in this stage

The Generate screen of the V2 UI (questions, retry, stage list from the backend) is Stage B2 and needs the owner's approval of its own
file list. `AGENTS.md` records the stage as done for the backend and readers only.
