# Milestone 4B.2.1A: Final Live Browser Integration Qualification

**Date:** 2026-12-09
**Project:** `sm1`
**Environment:** Devtest only
**Browser:** Microsoft Edge only
**Run:** `20261209T100833Z-2e488f`

**Outcome: qualified, with two recorded exceptions.** One owner-authorized live `browser-check` produced PASS 25, FAIL 1, BLOCKED 0, SKIPPED 2 and INFO 12, with exit code 1. This run verified, for the first time after productization:
- Orion authentication and read-only discovery;
- Compass authentication (completed manually by the owner) and read-only discovery;
- all four session persistence checks;
- the MCP and guard boundaries;
- a clean shutdown.

The exceptions:
1. **The Compass discovery did not return to its landing view** (the one FAIL). Clicking Work Queue made the application open a high-urgency patient chart view by itself. Leaving it required "Yes" on a navigate-away confirmation, which the agent declined as possibly not harmless.
2. **The SSO e-mail prefill was skipped again.** The cause is unconfirmed.

The run was not repeated, and no code was changed. The feature freeze remains active. The execution gateway and functional execution are **not** live-verified by this milestone.

## 1. Starting baseline

All values were recorded before the live run.

| Measure | Value |
|---|---|
| `gatekeeper --version` | Gatekeeper 0.1.0, exit 0 |
| `gatekeeper doctor` | exit 0; 0 errors, 0 warnings, 1 not checked (ADO connectivity, by design) |
| `doctor --artifacts` | PASS; 1,823 checks; PASS 114, INFO 35, WARNING 0, FAIL 0; 0 external operations, 0 local writes |
| `doctor --artifacts --snapshot --json` | 346 entries, aggregate `51a4c374…3ac4`, identical to the R.8C end state |
| Browser-check files | 22, SHA-256 recorded per file (4 runs: `e73e7a`, `cab36e`, `69e1bf`, `556ba5`) |
| Regression | typecheck pass; UI build pass; 251 / 334 / 35 / 22 (642) |

**Preflight checks.** All were made with the existing diagnostics or the existing configuration loader. Only non-secret fields were printed, and `.env` was not read.

| Check | Result |
|---|---|
| Active project | `sm1` (the only real project); capability `browser-check` declared |
| Execution environment | `devtest`, from the existing `GATEKEEPER_EXECUTION_ENV` / `SM1_EXECUTION_ENV`, unchanged |
| Approved hosts | `devtest.cozeva.com` only; Orion `/orion`, Compass `/compass`; doctor: "URLs match the approved hosts" |
| Browser channel | `msedge`, the only accepted value; Edge 158.0.4370.61 |
| Playwright MCP | `@playwright/mcp@0.0.86`, the R.3 baseline pin |
| Claude CLI | 2.1.335, signed in (account details not shown) |
| Dedicated profile | `%LOCALAPPDATA%\sm1-aification\playwright-profiles\devtest-msedge` exists (contents not inspected); not locked |
| Processes | no Edge process on a `playwright-profiles` directory; no lock file |
| Unrelated process | one `@playwright/mcp@latest` node process (no Devtest profile), as in R.7B.5; not touched |
| Browser settings | headed, 60 s navigation timeout, 5 min sign-in wait, SSO e-mail configured (value not shown), prefill enabled, 40 tool calls and $1.50 per session, model `sonnet` |

## 2. Exact command

```
.\gatekeeper.cmd browser-check --project sm1
```

It was run once, from PowerShell, at 2026-12-09 10:08:33–10:11:46 UTC. Its output was captured to a local scratch file. No `--env` argument exists or was used, and there was no retry.

## 3. Project and environment

The project was SM1, and the environment Devtest only:
- Orion: `https://devtest.cozeva.com/orion`
- Compass: `https://devtest.cozeva.com/compass`

QAstage and production were not used. No configuration was changed.

## 4. Edge and MCP versions

| Item | 4B.2.1A | R.7B.5 |
|---|---|---|
| Microsoft Edge | 158.0.4370.61 | 158.0.4370.61 |
| `@playwright/mcp` | 0.0.86 | 0.0.86 |
| Server reports | Playwright 1.66.0-alpha | same |
| Tool inventory | 25 tools, all 7 required present | 25 |
| Claude CLI | 2.1.335 | 2.1.335 |
| Browser-session model | `claude-sonnet-5-5` (configured `sonnet`) | same |
| Node.js | v24.19.0 | v24.19.0 |

## 5. Authentication outcomes

| Application | Outcome | Detail |
|---|---|---|
| Orion | **PASS** | Already signed in from the stored profile; no prompt. Landing "Orion.Ai Evidence Engine" at `/orion/queue`, 3 s. |
| Compass, first probe | INFO | Requires its own first-time sign-in at `devtest-auth.cozeva.com`. Not a failure (`SHARED_SIGN_IN_REQUIRED = false`). |
| Compass, after the checkpoint | **PASS** | The ACTION checkpoint was shown, and the owner completed the sign-in in the visible Edge window. Route: `devtest-auth.cozeva.com` → `login.microsoftonline.com` → `devtest.cozeva.com`. Landing "Compass v2026.10.00" at `/compass/ui/main`, 23 s. |

The recorded sign-in page features were: email field detected; no password field, account picker, MFA or error was detected.

**SSO e-mail prefill (unconfirmed observation).** As in R.7B.5, the sign-in page's email field was detected (`emailField: true`), but the configured SSO e-mail was **not entered** (`ssoEmailEntered: false`). No "Configured SSO account entered" line was printed. In `auth.ts`, the prefill is skipped silently in two cases:
- `firstTextboxRef` finds no `[ref=eN]` in the `browser_find` result;
- `browser_type` returns an error.

Reading the cached 0.0.86 package locally confirmed that the tool schemas match the calls `auth.ts` makes (`browser_find` `regex`/`maxResults`, `browser_type` `target`/`text`). Refs in the `(f\d+)?e\d+` form are resolved with `page.getByRef`. Two consequences follow:
- a frame-prefixed ref such as `f1e5` would not be matched by `firstTextboxRef`;
- a ref could also fail to resolve.

Neither branch could be established, because raw MCP output is deleted by design and the sign-in page was not inspected. This is therefore **not a confirmed defect**, and no code was changed (section 17).

No password, MFA secret, cookie, token or authentication storage was read, entered or recorded. The owner's ordinary browser profile was not used.

## 6. Orion discovery

There was one Claude session, `orion-discovery`: ok, 19 tool calls, 21 turns, 62 s.
- **Landing:** "Orion.Ai Evidence Engine", `/orion/queue`: the Clinical Work Queue with Pending Reviews (25 per page), a Completed Reviews collapsible, and a banner stating the data is mock/non-production. Patient-level content is visible; it is synthetic under data policy 2, and its inspection was limited.
- **Navigation elements:** 12 recorded.

| # | Operation | Status | Observation |
|---|---|---|---|
| 1 | System Health link in the banner | PASS (navigation) | `/orion/system-health` → 307 → `/orion/unauthorized` (section 8); browser back to `/orion/queue` |
| 2 | Expand Completed Reviews | PASS | Path unchanged; a second list with its own pager; `GET /orion/api/work-queue/completed` 200 |
| 3 | Collapse Completed Reviews | PASS | Path unchanged; collapsed state not confirmed by a snapshot |
| 4 | Admin settings, Search, list items, pagination, the COMPASS label | SKIPPED | Possibly state-changing, typing not exposed, or patient-level; operation limit reached |

Other results:
- Returned to the landing page: **PASS**.
- Console: 2 errors, both from a missing analytics script (`/_vercel/insights/script.js` 404 and its MIME refusal).
- Network: 2xx and 3xx only, plus that one 4xx; no 5xx. The application's own background calls include `POST /orion/api/work-queue/compass-status`.
- Two clicks returned errors because of stale element refs after re-rendering. The agent re-snapshotted, and the operation results are as reported.

**Compared with the historical sequence:** this is the same as R.7B.5. The historical Admin Config and Groups path was not re-verified, because Admin settings was judged possibly state-changing and was not opened.

## 7. Compass discovery

There was one Claude session, `compass-discovery`: ok, 12 tool calls, 14 turns, 47 s.
- **Landing:** "Compass v2026.10.00", `/compass/ui/main`: a single-page app with a left icon rail and a Navigator view (filter panel, and a table of location rows with counts). No patient-level content.
- **Modules:** Navigator, Work Queue, Search, My Activity, Settings, User Menu.
- **Navigation elements:** 9 recorded. The rail items are clickable generic elements with no ARIA roles, so locators rely on text.

| # | Operation | Status | Observation |
|---|---|---|---|
| 1 | Work Queue in the left rail | PASS (navigation) | Path unchanged. **The application opened a high-urgency patient chart view directly** in the main area (a "Skip Patient" button was visible). The agent did not inspect it further. |
| 2 | Search in the left rail | PASS (navigation) | A modal confirmation appeared: a high-urgency chart is open; navigate away? Escape did not close it. A Navigator click timed out behind its backdrop. |
| 3 | "No" in the confirmation | PASS | The dialog closed, and the view stayed on the chart view. |
| 4 | "Yes", Navigator return, My Activity, Settings, Logout, User Menu, Apply, Reset | SKIPPED | "Yes" would discard an open chart; Logout is forbidden; Settings and Apply may change state; operation limit reached. |

Other results:
- **Returned to the landing page: FAIL.** The agent ended on the Work Queue chart view.
- Console: 0 errors.
- Network: 2xx only, including `POST /compass/rest/api/login`, a `worklist` POST and `navigator`.
- Route changes: none. Every view stays at `/compass/ui/main`.

**Compared with the historical sequence.** Historically, Work Queue opened with an informational dialog, followed by Search and Navigator. Now, Work Queue opens a patient chart view directly, and leaving it requires a navigate-away confirmation. Whether this is an application change or depends on the account's queue state was **not** established, and no application defect is assumed.

**Possible application state (needs owner confirmation).** The chart view was opened by the application in response to a navigation click that the guard allowed ("Work Queue" is not a risky element description). The agent opened no record deliberately, changed nothing, and declined "Yes". Afterwards, the orchestrator's persistence check navigated the tab to Orion with a full page navigation.

Whether opening a Work Queue item has a server-side effect could not be determined from the sanitized evidence. A claim or assignment, an in-progress status or the rail's TIMER widget are examples. The owner should check the Devtest account's Compass Work Queue state. No personal data from the chart was recorded.

## 8. System Health access outcome

The result is unchanged from R.7B.5. `/orion/system-health` returns 307 to `/orion/unauthorized`, an "Unauthorized" page. **This is an authenticated access denial, not an authentication failure:** Orion was signed in before and after it. No bypass was attempted and exploration was not broadened. Whether the account's permissions or the application changed was not established. The owner's confirmation, requested since R.7B.5, is still outstanding.

## 9. Session persistence results

| Check | Status | Detail |
|---|---|---|
| Orion ↔ Compass | **PASS** | Compass reached; back on Orion: signed in. This was BLOCKED in R.7B.5 (Compass not authenticated). |
| Close and reopen a tab | **PASS** | Original tab closed; the new tab was signed in without a prompt |
| Browser relaunch (same profile) | **PASS** | Stopped (`killed`) and relaunched; signed in without a prompt, 3 s |
| New Claude session (same profile) | **PASS** | The agent reports signed in ("Orion.Ai Evidence Engine", `/orion/queue`); the orchestrator check agrees |

The R.7B.5 classification is preserved:
- incomplete Compass authentication with Orion still signed in is BLOCKED;
- loss of the Orion session is FAIL.

Neither occurred. Both applications were authenticated, so the PASS is a fully verified result.

## 10. Guard and tool observations

**Tool profile.** All three sessions used the `browser` tool profile, with `--strict-mcp-config` and only the local Playwright server (status `connected`). The pre-check that aborts when ADO tools are exposed did not abort.
- **Exposed (10):** click, console_messages, hover, navigate, navigate_back, network_requests, press_key, snapshot, tabs, wait_for.
- **Withheld (15):** unchanged from R.7B.5. These include evaluate, run_code_unsafe, type, fill_form, file_upload, take_screenshot, find, handle_dialog and close.

**Guard policy, per session:** allowed host `devtest.cozeva.com` only, snapshot depth 4, and budgets of 40, 40 and 8 calls.

**Guard decisions:** 39 in total (20 + 13 + 6), including each session's ToolSearch and StructuredOutput. All were allow, with **0 denials**. No dangerous action was attempted to exercise deny paths; those remain established by tests only.

**MCP lifecycle:**

| Aspect | Observation |
|---|---|
| Start | Through `npx-cli.js`, with no shell |
| Binding | Observed during the run as a listener on **127.0.0.1:64165** only |
| Process flags | `--host 127.0.0.1` and `--snapshot-mode none` observed on the process |
| Readiness | Server ready at 00:02 |
| Relaunches | Two: the relaunch check and the new-session check |
| Shutdown | `killed`, the documented 0.0.86 behaviour |

**Profile lock:** taken at preflight ("no concurrent instance"), present during the run, and released afterwards.

## 11. Session and tool-call counts

| Session | Tool calls | Browser tool calls | Turns | Duration |
|---|---|---|---|---|
| `orion-discovery` | 19 | 18 | 21 | 62 s |
| `compass-discovery` | 12 | 11 | 14 | 47 s |
| `relaunch-check` | 5 | 4 | 7 | 15 s |
| **Total** | **36** | **33** | | |

There were 3 Claude CLI sessions. The tool-call counts include one ToolSearch per session. The orchestrator's own MCP calls are not Claude tool calls and are not counted: navigation, tab listing and sign-in detection.

## 12. Runtime and CLI cost estimates

**Runtime: 193 s in total.**
- Orion discovery: 62 s;
- Compass sign-in: 23 s (manual);
- Compass discovery: 47 s;
- relaunch session: 15 s.

**CLI cost estimates:**
- Orion: $0.31;
- Compass: $0.25;
- relaunch: $0.18;
- **about $0.74 in total**, against the configured $1.50 per-session limit.

These are the Claude CLI's model-price estimates (`total_cost_usd`), **not subscription charges**. Actual billing was not observed.

## 13. Browser shutdown and cleanup

Verified after the run:
- no Edge process on the dedicated profile, and no Gatekeeper Playwright MCP (0.0.86) process;
- the `devtest-msedge.lock` file removed;
- 10 raw MCP output files (console logs) deleted, and no `sm1-playwright-*` temporary folder left.

The owner's ordinary Edge (21 processes, the same count as before) and the unrelated `@playwright/mcp@latest` process were not touched. No profile was cleared or replaced.

## 14. Evidence paths

All evidence is under `artifacts/playwright/devtest/20261209T100833Z-2e488f/` (git-ignored, sanitized), 11 files:
- `console.log`
- `discovery.json`
- `observations.md`
- `tools.json`
- `manifest.json` (kind `sm1-browser-check`, environment `devtest`, exitCode 1)
- `sessions/{orion-discovery,compass-discovery,relaunch-check}/{guard-log.jsonl,guard-policy.json}`

**Sanitization scan of `console.log`, `discovery.json` and `observations.md`:**
- no e-mail-like strings;
- no full URLs with query strings;
- no credential, cookie or token values. The only matches were the `passwordField: false` flags and the sanitization notice.

The agent's network notes contain endpoint patterns with non-identifying parameter names (`type=…`, `scope=active`, `limit=25`). No screenshots or raw snapshots were stored.

## 15. Historical snapshot comparison

| Scope | Before | After |
|---|---|---|
| `doctor --artifacts` | 1,823 checks; PASS 114, INFO 35, 0 WARNING, 0 FAIL | identical, 0 differing output lines |
| Story artifact snapshot (`artifacts/sm1`) | 346 entries, `51a4c374…3ac4` | **identical**; same counts; no new or removed findings |
| Files under `artifacts/sm1` newer than the run start | — | 0 |
| Historical browser-check files | 22 | **byte-identical** (22) |
| New browser-check files | — | 11, all in the new run folder (33 in total) |

The snapshot comparison covers:
- source packs;
- review workspaces;
- publication records;
- all three execution plans.

Publication `4c4fbd` remains approved and unapplied. No resource, analysis, generation run or execution plan was created, and nothing was reassessed.

## 16. Regression results

| Suite | Before | After |
|---|---|---|
| typecheck | pass | pass |
| UI build | pass | pass |
| gatekeeper:test | 251 | 251 / 251 |
| gatekeeper:core:test (= `sm1:test`, counted once) | 334 | 334 / 334 |
| ado:test | 35 | 35 / 35 |
| gatekeeper:ui:test | 22 | 22 / 22 |
| **Total** | **642** | **642, 0 failures** |

No code or test was changed in this milestone. The policy fingerprints (`baseline.test.ts`) are unchanged.

## 17. Confirmed defects

**None.** Two observations were assessed and not classed as Gatekeeper defects.

**"Compass returned to landing page" FAIL.**
- The check reports the agent's own `returnedToLanding` result.
- The agent did attempt to return (the Navigator click), was stopped by the application's confirmation modal, and then correctly refused a possibly destructive "Yes".
- The FAIL accurately records that the step did not complete. Its cause is application behaviour, not a Gatekeeper fault.
- Reclassifying it would need a schema change or prose parsing, which is outside a narrow correction.

**SSO prefill skip.** The cause is unconfirmed (section 5). A future change could add a sanitized INFO line naming the skipped branch. That is an optional enhancement under the feature freeze and was not implemented.

## 18. Remaining limitations

- Compass discovery ended on a Work Queue chart view. Its Search content, Navigator return, My Activity and the historical Navigator sequence were not re-verified.
- Whether the Work Queue chart opening has a server-side effect is unknown, and needs owner confirmation (section 7).
- Orion System Health is access-denied for this account. Admin Config and Groups were not re-verified.
- The SSO prefill skip is unexplained.
- Guard deny paths, the execution gateway and functional execution are established by tests only.
- QAstage is not live-validated.
- The cost figures are CLI estimates. One run is a single observation, not a reliability measure.

## 19. Capability status changes

- **Browser discovery:** Orion and Compass authentication, read-only discovery of both, and all four persistence checks are now **post-productization live-verified**, for one run on Devtest. Before, this was partial (Orion only, R.7B.5). Exceptions: the Compass discovery did not return to its landing view, and System Health is access-denied.
- **Execution gateway and functional execution:** unchanged, **not live-verified**.
- **Execution planning:** unchanged, not live-verified.
- **QAstage:** unchanged, not live-verified.
- **Publication writes:** unchanged, not live-verified.

## 20. Recommendation

The next step is **live functional execution qualification** (R.8C roadmap item 4): live execution planning, approval, the execution gateway, and read-only cases first, on Devtest. It needs separate owner authorization. Before it:
1. The owner checks the Compass Work Queue state of the Devtest account, and confirms whether Work Queue is expected to open a chart directly.
2. The owner confirms whether the account is expected to lack System Health and Admin access.
3. Prefer an execution plan whose read-only cases do not start from Compass Work Queue, or one whose approved actions account for its navigate-away confirmation.
4. Historical plans are reassessed only on explicit owner instruction, or a new plan is created.

Nothing of this was started.
