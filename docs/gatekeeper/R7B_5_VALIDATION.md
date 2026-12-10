# R.7B.5 — Live Browser Integration Qualification

**Date:** 2026-12-09 · **Project:** `sm1` · **Environment:** Devtest only · **Browser:** Microsoft Edge only · **Run:** `20261209T035757Z-556ba5`

**Outcome:** **partial validation.** The Gatekeeper dispatcher, the SM1 browser-check capability, the Playwright MCP lifecycle, the dedicated Edge profile and its lock, Orion authentication, an Orion discovery session and all three same-profile persistence checks worked live. **Compass authentication was BLOCKED**: its separate sign-in was not completed within the configured 5 minutes. Compass discovery therefore did not run. Orion discovery did not reproduce the historical System Health → Admin Config → Groups path: System Health now redirects this account to `/orion/unauthorized`. One result-classification defect was found and corrected (section 31). The single authorized invocation was not repeated.

## 1. Scope

Authorized: one controlled live `browser-check` invocation (SM1, Devtest, Edge, existing dedicated profile), read-only Orion and Compass discovery, the existing manual sign-in flow, local preflight, regression suites, expected local artifacts, narrow correction of confirmed defects, compatibility checks and documentation.

Not done (not authorized): QAstage, production, functional execution, record opening, application data changes, ADO reads or writes, publication apply, execution planning or approvals, historical execution-plan reassessment, fresh analysis or generation, defects, result publication, Git operations, `.env` changes, profile changes, R.7B.6 implementation.

## 2. Owner clarification regarding R.7B.4

The project owner clarified after R.7B.4 that **they removed the story-to-test-case relationships manually**, repeatedly, during earlier sandbox testing. This explains why the 23 story links that the local registry records as `done` do not exist live (R7B_4_VALIDATION.md, sections 13–15).

- [R7B_4_VALIDATION.md](./R7B_4_VALIDATION.md) is **not rewritten**. Its findings remain as originally observed; this section is the addendum.
- **No connector root cause is claimed.** Why the connector responses showed unchanged revisions was not established, and was not investigated further.
- Per the owner: no further revision-history investigation, no recreation of the relationships, no registry repair. The bilateral (case and story) link verification from R.7B.4 stays. Publication `4c4fbd` stays approved and unapplied.

## 3. Configuration-driven destinations

Gatekeeper always uses the destination configured through the existing environment settings (`ADO_ORG`, `ADO_PROJECT`, `ADO_PLAN_ID`, `ADO_PLAN_NAME`). Suites are resolved from the live hierarchy, and the link type is learned from live evidence. The owner confirmed that the current configured destination is:

| Item | Current configured value |
|---|---|
| Organization / project | Vatica / Sandbox |
| Plan | Wdey_Test_Repository (203113) |
| Root suite | 203114 |
| Orion suite | 203115 |
| Progress Notes suite | 203116 |
| Inherited test configuration | 12 |

These are **current configured values, not framework defaults**. A source search found none of these IDs or plan names in `src/`, `ui/src/`, `bin/`, `projects/` or `.claude/`. The "Combined Co Test Case Repository" named in the R.7B.4 brief is **not** a mandatory validation destination. The environment configuration was not changed. No ADO call was made in R.7B.5.

## 4. Actual command

```
.\gatekeeper.cmd browser-check --project sm1
```

It was run once, from Git Bash as `./gatekeeper.cmd browser-check --project sm1`: the same launcher, `bin/gatekeeper.cjs` and dispatcher. The chain is `case 'browser-check'` → `capabilityOf(PROJECT_IMPLEMENTATIONS, sm1, 'browserCheck')` → `src/projects/sm1/browser-check/cli.ts`. `browser-check` has no story argument and no `--env` flag. Devtest comes from the configured `GATEKEEPER_EXECUTION_ENV` / `SM1_EXECUTION_ENV`, which was not changed. Exit code **1** (FAIL or BLOCKED present). There was no retry.

## 5. Preflight

| Check | Result |
|---|---|
| `gatekeeper --version` | Gatekeeper 0.1.0, exit 0 |
| `gatekeeper --help` | lists `browser-check` ("Read-only Playwright MCP discovery against Devtest (opens Edge)") |
| `gatekeeper doctor` | exit 0; **0 errors, 0 warnings, 1 not checked** (ADO connectivity, by design) |
| Real projects | `sm1` only; capability `browser-check` declared |
| Claude | CLI 2.1.335, signed in (account details not shown) |
| Edge | 158.0.4370.61 |
| Playwright MCP | `@playwright/mcp@0.0.86` (configured; matches the R.3 baseline pin) |
| Configuration | no alias conflicts; Devtest Orion and Compass URLs match the approved hosts; channel `msedge` (the only accepted value) |
| Devtest profile | `%LOCALAPPDATA%\sm1-aification\playwright-profiles\devtest-msedge` exists (contents not inspected); not locked |
| Process check | no Edge process was using a `playwright-profiles` directory; no lock file |
| `doctor --artifacts` | PASS; 1,761 checks; 107 PASS, 33 INFO, 0 WARNING, 0 FAIL; 0 external operations, 0 local writes |
| `doctor --artifacts --snapshot --json` | 336 entries (249 files, 87 directories), aggregate `cb5d47c3…c3d1` |
| Regression baseline | typecheck pass; gatekeeper:test 246/246, gatekeeper:core:test 259/259, ado:test 35/35, gatekeeper:ui:test 13/13 (553) |

No configuration was changed, no authentication storage was inspected and no credential was printed.

## 6. Project and environment

The run used project SM1 and environment Devtest only, with Orion at `https://devtest.cozeva.com/orion` and Compass at `https://devtest.cozeva.com/compass`. The browser was headed (visible), with a 60 s navigation timeout, a 5 min sign-in wait, prefill of `SSO_EMAIL` enabled and the value never shown. The trusted URL validation in `loadBrowserCheckConfig` / `loadEnvironmentBrowserConfig` accepted the configured URLs. QAstage and production were not used.

## 7. Edge and MCP versions

| Item | R.7B.5 | Historical `20261207T095101Z-69e1bf` |
|---|---|---|
| Microsoft Edge | 158.0.4370.61 | Edge (same channel) |
| `@playwright/mcp` | 0.0.86 | 0.0.86 |
| Server reported | Playwright 1.66.0-alpha | — |
| Tool inventory | 25 tools, names identical to historical | 25 |
| Claude CLI | 2.1.335 | — |
| Browser-session model | `sonnet` → `claude-sonnet-5-5` (configured default; not changed) | sonnet |
| Node.js | v24.19.0 | — |

The Playwright MCP version was preserved.

## 8. Run ID

`20261209T035757Z-556ba5`. Started 2026-12-09T03:57:57Z, finished 04:04:44Z.

## 9. MCP lifecycle

| Step | Observation |
|---|---|
| Start | `npx-cli.js --yes @playwright/mcp@0.0.86`, no shell, `playwright-mcp` child-environment allowlist |
| Binding | observed during the run as a listener on **127.0.0.1:53532** only (free port chosen at start) |
| Flags (observed on the process) | `--host 127.0.0.1`, `--browser msedge`, `--snapshot-mode none`; the code also sets `--image-responses omit`, `--redact-url-params`, `--codegen none`, `--block-service-workers`, `--no-webmcp`, the dedicated `--user-data-dir` and a temporary `--output-dir` |
| Readiness | PASS at 00:02 (TCP readiness, then MCP `initialize`) |
| Tool discovery | PASS, 25 tools; all 7 required tools present |
| Relaunches | the server was stopped and restarted twice (relaunch and new-session persistence checks), on the same profile |
| Shutdown | `killed` (the documented 0.0.86 behavior: closing stdin is ignored in HTTP mode, so the process tree is terminated after the grace period) |
| After the run | no Edge process on the dedicated profile; no Gatekeeper Playwright MCP process; the lock file was removed; 8 raw MCP output files (console logs) deleted, the temporary folder was absent |

Another `@playwright/mcp@latest` node process was running on the machine. It started about two hours before the run, has no `--port` and no Devtest profile, and is unrelated to Gatekeeper; it was not touched. The owner's ordinary Edge (15 processes) was also not touched.

## 10. Profile reuse

The existing dedicated profile `devtest-msedge` was reused. No replacement profile was created, the owner's ordinary Edge profile was not used, and no profile was cleared. Orion was **already signed in** from the stored profile (no prompt, 3 s). The session also survived a tab close and reopen and two browser relaunches.

## 11. Profile locking

`lockProfile` took the exclusive `devtest-msedge.lock` (PASS, "no concurrent instance"). It was verified **during the run** (lock present; its PID was a running `node.exe`; one Edge process on the dedicated profile) and **after the run** (lock removed). No profile-in-use conflict occurred. No other process's lock was removed.

## 12. Orion authentication

**PASS**: already signed in through the stored profile, landing "Orion.Ai Evidence Engine" at `/orion/queue`, 3 s, origins `https://devtest.cozeva.com` only. No sign-in prompt and no manual step.

## 13. Compass authentication

| Step | Result |
|---|---|
| First probe (no manual step, 20 s) | INFO: Compass requires its own first-time sign-in at `https://devtest-auth.cozeva.com`. Not a failure (`SHARED_SIGN_IN_REQUIRED = false`). |
| Manual checkpoint | ACTION printed; the orchestrator waited the configured 5 min |
| Outcome | **BLOCKED**: sign-in not completed within 5 min (`timeout`, 302 s) |

The sign-in page showed an email field. Prefill is enabled, but **the SSO e-mail was not entered** (`ssoEmailEntered: false`) and no message said why. In `auth.ts` the prefill is skipped silently when no textbox reference is found or when `browser_type` fails. Which one happened could not be established: raw MCP output is deleted by design, and the sign-in page was not inspected. This is recorded as an **unconfirmed observation**, not a defect; see section 33. No password, MFA, cookie, storage or token was inspected, entered or recorded. Per the brief, a sign-in that is not completed is an authentication limitation, not an application defect.

## 14. Orion discovery

One Claude CLI discovery session (`orion-discovery`): ok, 15 tool calls, 17 turns, 39 s. Results: application reached (PASS) and returned to landing (PASS). The landing shows patient-level content, which is synthetic under data policy 2, and its inspection was limited. There were 2 console errors (a missing analytics script, 404). 7 navigation elements were recorded.

| # | Operation (as reported by the agent) | Status | Observation |
|---|---|---|---|
| 1 | System Health banner link | PASS (navigation) | `/orion/system-health` → 307 → **`/orion/unauthorized`**, an "Unauthorized" page: the account is authenticated but has no access |
| 2 | Back to the landing page | PASS | `/orion/queue`, the queue reloaded |
| 3 | Completed Reviews button | PASS | path unchanged; `GET /orion/api/work-queue/completed` 200 |
| 4 | Admin settings, COMPASS indicator, search | SKIPPED | the agent judged Admin settings possibly state-changing; search requires typing (not exposed); the three-operation limit was reached |

**Changes from the historical sequence:**
- System Health was reached historically (`/orion/system-health`, "System Health · Orion.AI"). It now redirects this account to `/orion/unauthorized`.
- Historically Admin Config was opened from an "Admin" navigation landmark, then its Groups section, then "Back to App". In this run only an "Admin settings" button in the main region was seen, and it was not opened. Groups was not reached.
- "Completed Reviews" was exercised for the first time. It is a view toggle on the same path.

Whether the account's permissions or the application changed was **not** established. Operation 1 is a successful navigation to an access-denied page, **not** a verified System Health page. The historical Admin Config / Groups path is therefore **not re-verified** by this run. No patient record was opened and no mutation control was used.

## 15. Compass discovery

**BLOCKED**: Compass is not authenticated, so no session ran. The historical Work Queue (with its informational dialog), Search and Navigator sequence was **not** re-verified. It remains historically live-verified only.

## 16. Results

As recorded by the live run (`discovery.json`, `console.log`):

| PASS | FAIL | BLOCKED | SKIPPED | INFO |
|---|---|---|---|---|
| 18 | 1 | 2 | 1 | 10 |

The warnings and errors counts were both 0, and the exit code was 1.

- **BLOCKED (2):** Compass authentication (sign-in not completed); Compass discovery session (not authenticated).
- **FAIL (1):** "Session survives navigation between Orion and Compass" (Compass not reached; back on Orion: signed in). **This is a misclassification:** the check could not be verified because Compass sign-in was incomplete. Under the corrected code it is BLOCKED (section 31). The stored artifact keeps the original FAIL. With that correction the run reads PASS 18, FAIL 0, BLOCKED 3, SKIPPED 1, INFO 10, and the exit code is still 1.
- **SKIPPED (1):** Orion navigation 4 (controls deliberately not used).
- **PASS (18):** Edge installed, Claude CLI available, dedicated profile available, MCP server started, tool inventory, Orion and Compass hosts reachable, browser launched to Orion, Orion authentication, Claude drove Playwright MCP (Orion), Orion reached, Orion navigation 1–3, returned to landing, tab persistence, relaunch persistence, new Claude session on the same profile.

Historical comparison (`20261207T095101Z-69e1bf`, which is not current evidence): 27 PASS, 1 FAIL (the shared Compass sign-in, since reclassified as INFO), 0 BLOCKED, 1 SKIPPED, 13 INFO. The connectivity redirect chains are identical to the historical run.

## 17. Tool profiles and tools

Both sessions used the `browser` tool profile with `--strict-mcp-config` and only the local Playwright server. Each session's pre-check aborts when the Playwright server is missing or ADO tools are exposed; neither aborted.

- **Exposed (10):** navigate, navigate_back, snapshot, click, hover, press_key, wait_for, tabs, console_messages, network_requests.
- **Withheld (15):** evaluate, run_code_unsafe, type, fill_form, select_option, file_upload, drop, drag, take_screenshot, network_request, find, handle_dialog, close, resize, emulate_media.
- **Used:** Orion session: ToolSearch 1, browser_snapshot 8, browser_click 3, browser_navigate_back 1, browser_console_messages 1, browser_network_requests 1. Relaunch session: ToolSearch 1, browser_navigate 1, browser_wait_for 1, browser_tabs 1, browser_snapshot 1.
- **Guard:** allowed host `devtest.cozeva.com` only, snapshot depth 4, budgets 40 and 8. Every decision was "allow", with **0 denials**.

## 18. Session count

There were 2 Claude CLI sessions, `orion-discovery` and `relaunch-check`. `compass-discovery` did not run (BLOCKED).

## 19. Tool-call count

There were 20 Claude tool calls: 15 and 5, including one ToolSearch each, so 18 browser tool calls. The guard logged 22 decisions, which include each session's StructuredOutput. The orchestrator's own MCP calls (tab listing, navigation, sign-in detection) are not Claude tool calls and are not counted here.

## 20. Runtime

406 s in total. Orion discovery took 39 s, the relaunch session 16 s, and the Compass sign-in wait 302 s.

## 21. Estimated cost

The Claude CLI reported estimates of **$0.24** (Orion) and **$0.15** (relaunch), about **$0.39** in total, against the configured $1.50 per-session limit. These are the CLI's model-price estimates (`total_cost_usd`), **not** subscription charges; actual billing was not observed.

## 22. Manual authentication requirements

- Orion: none (stored session).
- Compass: a separate first-time sign-in at `devtest-auth.cozeva.com` is required for this profile. The checkpoint ran for its full 5 minutes and the sign-in was not completed.
- A future Compass verification needs the owner present at the visible Edge window during the Compass checkpoint.

## 23. Evidence paths

All under `artifacts/playwright/devtest/20261209T035757Z-556ba5/` (git-ignored, sanitized):
- `console.log`
- `discovery.json`
- `observations.md`
- `tools.json`
- `manifest.json` (kind `sm1-browser-check`, environment `devtest`, exitCode 1)
- `sessions/orion-discovery/{guard-log.jsonl,guard-policy.json}`
- `sessions/relaunch-check/{guard-log.jsonl,guard-policy.json}`

A scan of `console.log`, `discovery.json` and `observations.md` found no e-mail-like strings and no URL query strings. No screenshots were taken (the tool is withheld). No credential screens or raw snapshots were stored.

## 24. Security checks exercised live

- Edge-only channel, and trusted URL validation for the configured Devtest URLs.
- MCP server bound to 127.0.0.1 only, with `--snapshot-mode none` observed on the process.
- Exclusive profile lock taken and released; dedicated profile outside the repository.
- `browser` tool profile: strict MCP config, 10 exposed tools, withheld set enforced; the pre-check that aborts on exposed ADO tools ran and did not abort.
- Guard policy written per session (host `devtest.cozeva.com`, depth 4, budget 40/8); every call went through the guard (22 allow decisions).
- Orchestrator-only sign-in handling: no password entered. The SSO e-mail was also not entered (section 13).
- Artifact sanitization (no e-mail addresses or query strings), and deletion of raw MCP console logs.
- Allowlisted child environments (the `diagnostics` profile for the probes, `playwright-mcp` for the server).

## 25. Security checks established by tests only

These checks were **not** exercised live: the guard made no denials, and no unauthorized action was attempted.

- Guard **deny** paths: non-Devtest navigation and tabs, depth over 4, risky element descriptions, non-navigation keys, files, budget exhaustion, policy expiry, and fail-closed on a changed policy (spawned as a real subprocess). Tests: `browser.test.ts` "browser guard", `baseline.test.ts`.
- The browser session aborting without the Playwright server or with ADO tools exposed: `browser.test.ts` "browser runtime profile".
- No secrets or Devtest settings passed to the MCP server; non-local MCP servers refused: `browser.test.ts` "Playwright MCP transport and server settings".
- **Execution gateway** (approved `sm1ActionId` on every call, local element inspection, typing only for approved input, Delete denied, withheld tools, response scrubbing): `engine.test.ts` "execution gateway and guard (execution mode)". **The execution gateway is not live-validated.**
- Publication write guard: `publish.test.ts`, which is unaffected by this milestone.

## 26. Browser shutdown

The final stop was `killed`, after the stdin-close grace period, per the documented 0.0.86 behavior. After the run, no Edge process used the dedicated profile, no Gatekeeper MCP process remained, the lock was released and the raw output folder was deleted. Unrelated browsers and processes were not touched.

## 27. Snapshot comparison

| Scope | Before | After |
|---|---|---|
| Story artifact snapshot (`artifacts/sm1`) | 336 entries (249 files, 87 dirs), `cb5d47c3…c3d1` | **identical**: 0 added, 0 changed, 0 removed |
| Historical browser artifacts (`artifacts/playwright`, 13 files, 3 runs) | SHA-256 per file | **byte-identical** |
| New browser artifacts | — | 9 files, all under the new run directory (outside the story snapshot scope) |
| `doctor --artifacts` after | — | PASS; 1,761 checks; 107 PASS, 33 INFO, 0 FAIL; 0 external operations, 0 local writes |

No file under `artifacts/sm1` is newer than the run start.

## 28. Artifact compatibility

All story artifacts, review workspaces, publication plans, the registry and both execution plans are unchanged. The historical browser-check runs still load: `69e1bf` has its full report, and `e73e7a` and `cab36e` hold only `tools.json`, as before. The new run uses the same artifact layout and manifest kind.

## 29. Publication 4c4fbd

Unchanged: approved and never applied (inspector finding F-0097, INFO), and byte-identical in the snapshot.

## 30. Regression totals

| Suite | Before | After |
|---|---|---|
| typecheck | pass | pass |
| gatekeeper:test | 246/246 | 246/246 |
| gatekeeper:core:test (= `sm1:test`, counted once) | 259/259 | 261/261 |
| ado:test | 35/35 | 35/35 |
| gatekeeper:ui:test | 13/13 | 13/13 |
| **Total** | **553** | **555** |

The two added tests are in `src/projects/sm1/browser-check/__tests__/check.test.ts`. The first post-fix typecheck failed on a typing error in my new test: the fake client factory takes no argument. I corrected it, and typecheck and gatekeeper:core:test then passed again. The R.3 baseline fingerprints (policy, data policy, tool sets, snapshot depth, guard decisions, MCP version, profile root) are unchanged and their tests pass.

## 31. Bugs discovered and corrected

**Cross-application persistence misclassified as FAIL.** Evidence is the live run, check "Session survives navigation between Orion and Compass".
- **Cause.** `check.ts` recorded FAIL whenever Compass was not reached, even when Orion was still signed in and Compass was simply not authenticated. A check that could not be verified is BLOCKED by the tool's own status legend, and `check.ts` already treats incomplete authentication as BLOCKED, "not an application failure".
- **Fix.** If Orion is still signed in on return and Compass authentication was not completed, the check is BLOCKED, with a detail that says why. Losing the Orion session on the way back is still FAIL, and a full success is still PASS. The exit code is unaffected.
- **Tests.** "reports the Orion-Compass session check as BLOCKED, not FAIL, when the Compass sign-in is not completed (R.7B.5)" fails against the old code (6/7) and passes with the fix. "still reports a lost Orion session on the way back from Compass as FAIL" pins the remaining FAIL path.
- **Not changed.** The stored live artifact was not rewritten, and the browser check was not repeated.

No other code was changed.

## 32. Deviations

- The command was run from Git Bash as `./gatekeeper.cmd`, not PowerShell `.\gatekeeper.cmd`. It is the same launcher and dispatcher.
- My first in-run listener query used a filter that missed the server. A broader read-only query then observed it on 127.0.0.1:53532. No process was changed.
- The brief's §12 and §13 sequences were not fully executed, because of the access change (System Health), the agent's own safety judgment (Admin settings), and the incomplete Compass sign-in. Coverage was not expanded to compensate, and no retry was made.

## 33. Limitations

- Compass authentication and discovery were not verified live after productization.
- Orion's historical System Health, Admin Config and Groups path was not re-verified, and the reason for the access change was not established.
- The silent SSO e-mail prefill skip on the Compass sign-in page is unexplained. A future milestone could add a sanitized INFO line when the prefill cannot be performed; this was not implemented, because no defect was confirmed.
- Guard deny paths and the execution gateway are established by tests only.
- The cost figures are CLI estimates.
- One run is a single observation, not a reliability measure.

## 34. Recommendation

- **R.7B.6 (Visual Identity and Workspace Styling)** is the next owner-requested milestone: integrate the `assets/gatekeeper.png` logo and a light **Cozeva Green** Workspace theme. It is display-only and can proceed independently of this result. It was **not** implemented here.
- **Before functional execution validation:**
  1. Repeat a browser-check only with the owner present for the Compass sign-in, as a separately authorized run, to obtain live Compass evidence.
  2. Have the owner confirm whether the Devtest account is expected to lack System Health and Admin access.
  3. Reassess the two historical execution plans under data policy 2, only on explicit owner instruction.
  4. Validate the execution gateway live only under a separately approved, read-only execution plan.

  Functional execution, QAstage and the publication write path remain **not** live-verified.
