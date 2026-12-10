# Playwright MCP capability discovery (Milestone 4A)

Technical reference for the AI-driven test execution milestone (Milestone 4). Everything below comes from observed results:

- the live Devtest run `20261207T095101Z-69e1bf` (2026-12-07, Microsoft Edge);
- two interrupted Chrome attempts the same day;
- local probes of the Playwright MCP server made while building `npm.cmd run sm1:browser-check`.

Anything that was not observed is marked as such. The run's sanitized artifacts are in `artifacts/playwright/devtest/20261207T095101Z-69e1bf/` (git-ignored).

The following changed after this run (Milestone 4B.1). The results below are reported as they were recorded.

- Microsoft Edge is now mandatory, with no fallback to Chrome or Chromium. A missing Edge is BLOCKED.
- A separate first-time Compass sign-in is now recorded as INFO instead of FAIL, because no documented requirement says Orion and Compass must share a session. Result C27 below would now be INFO, and the run would exit 0.
- A sign-in that is not completed stays BLOCKED.

The following changed in Milestone 4B.2:

- Data policy 2: the project owner confirmed that all patient and clinical data in Devtest and QAstage is synthetic. The patient-level content concern in §12 is resolved for those exact hosts (see §13).
- Execution sessions use the SM1 execution gateway, which allows data-entry tools only for approved actions.

Scope was Devtest only: `DEVTEST_ORION` and `DEVTEST_COMPASS`. QAstage and production were not contacted. No patient chart or record was opened, nothing was typed into an application form, and no application data was changed.

---

## 1. Executive Summary

| Area | Result |
|---|---|
| Playwright MCP through the authenticated Claude CLI | **Works.** Three separate Claude CLI sessions drove a local Playwright MCP server with 10 exposed browser tools and no ADO tools. They made 37 tool calls in total, at a cost of $0.48. |
| Authentication | **Works, with one manual sign-in per application on a fresh profile.** Orion took 19 s and Compass 35 s. A sign-in that has been made once persists. |
| Chrome | **Blocked by the environment.** The Devtest SSO's device check needs the *Windows 10 Accounts* extension, and Playwright-launched Chrome does not load it. Microsoft Edge passes the same check without any installation, so Edge is the default. |
| Orion navigation | **Works.** 4 of 4 navigation operations passed. Other controls were deliberately skipped (see section 5). |
| Compass navigation | **Works.** 3 of 3 navigation operations passed. |
| Orion to Compass single sign-on | **Not shared** (recorded as FAIL). Compass requested its own sign-in after Orion was signed in. |
| Session persistence | **All four PASS:** switching between apps, closing a tab and opening a new one, a browser relaunch, and a new Claude CLI session. |
| Run totals | 27 PASS, 1 FAIL (session sharing), 0 BLOCKED, 1 SKIPPED, 13 INFO. Elapsed time 228 s. Exit code 1 because of the FAIL. |

**Readiness:** browser control, authentication reuse and basic navigation are proven on Devtest with Edge. Milestone 4 can start building guarded, supervised execution on top of this. Section 12 lists the open items: per-app first sign-in, the exposure of patient-level content to the model, and locator gaps.

## 2. Runtime and Configuration

| Item | Observed value |
|---|---|
| Playwright MCP | `@playwright/mcp` **0.0.86**, pinned through `SM1_PLAYWRIGHT_MCP_VERSION` and never `latest`. The server reports Playwright `1.66.0-alpha-<date>`. It was already in the npx cache because of `.vscode/mcp.json`. |
| Browser | **Microsoft Edge 158.0.4370.61** (`msedge` channel), headed. Chrome 158.0.8127.108 is installed but blocked (section 10). |
| Claude runtime | Claude CLI **2.1.335**, authenticated with the user's own login (no Anthropic API key). The session model was `claude-sonnet-5-5` (`SM1_BROWSER_MODEL=sonnet`). |
| Node | v24.19.0. The guard hook runs as plain `node --no-warnings` with Node's built-in type stripping. |
| Platform | Windows 11 (win32). |

**How the MCP server is launched:** the Node process (`src/sm1/browser/mcpServer.ts`) starts it directly, without a shell: `node <npm>/bin/npx-cli.js --yes @playwright/mcp@0.0.86` with:

- `--port <free> --host 127.0.0.1` for the HTTP transport. `localhost` resolved to IPv6 and the server never answered.
- `--shared-browser-context --user-data-dir <dedicated profile> --browser msedge`
- `--snapshot-mode none --image-responses omit --codegen none --console-level error --no-webmcp`
- `--block-service-workers --redact-url-params <list> --timeout-navigation/--timeout-action <SM1_BROWSER_TIMEOUT_MS> --viewport-size 1366x768`
- `--output-dir <temp>`. It holds raw console logs and is deleted at the end of the run.

The server's environment is an allowlist of OS variables only. Nothing from `.env` is passed to it and the PAT is never present.

**How the Claude CLI connects:** each session runs with the `browser` tool profile:

- `--strict-mcp-config --mcp-config` with exactly one server, `playwright`, at the local HTTP URL.
- `--tools ToolSearch` and `--allowedTools ToolSearch`.
- `--disallowedTools` covering all ADO tools and every withheld browser tool.
- `--settings` with a PreToolUse guard hook and a per-session, hash-pinned policy.
- Permission mode `dontAsk`.

The runtime refuses a session if:

- the `playwright` server is not connected; or
- any `mcp__claude_ai_*` connector tool is visible.

The session's environment drops every `ADO_`, `DEVTEST_`, `QASTAGE_` and `SSO_` variable.

`.vscode/mcp.json` (`@playwright/mcp@latest` over stdio) is the VS Code development configuration. The runtime does not use it.

**Environment variables:** these are read from `.env`, and only these keys are taken. The PAT and every other key are dropped.

| Key | Use |
|---|---|
| `SM1_EXECUTION_ENV` | Must be `devtest`, otherwise the check exits with code 3. |
| `DEVTEST_ORION`, `DEVTEST_COMPASS` | Must be https, must not contain credentials, the host must start with `devtest`, and the URL must have an application path. |
| `SSO_EMAIL` | Typed once into the sign-in page's email field. It is never printed. No password is ever stored or typed. |
| `SM1_BROWSER_HEADLESS` (false), `SM1_BROWSER_TIMEOUT_MS` (60000) | |
| `SM1_BROWSER_AUTH_WAIT_MS` (300000), `SM1_PLAYWRIGHT_MCP_VERSION` (0.0.86) | The browser is always `msedge`. `SM1_BROWSER_CHANNEL` (used in this run) is now a fixed value, and any other value is refused. |
| Optional: `SM1_BROWSER_PROFILE_DIR`, `SM1_BROWSER_PREFILL_SSO_EMAIL`, `SM1_BROWSER_MODEL`, `SM1_BROWSER_MAX_BUDGET_USD` (1.5), `SM1_BROWSER_MAX_TOOL_CALLS` (40), `SM1_BROWSER_SESSION_TIMEOUT_MS`, `SM1_CLAUDE_PATH` | |

**Browser profile strategy:** the dedicated persistent profile is `%LOCALAPPDATA%\sm1-aification\playwright-profiles\devtest-<channel>`. It is always outside the repository; config refuses a path inside it. It is never the user's personal Chrome or Edge profile. An exclusive lock file (`<profile>.lock`, with stale-PID takeover) prevents concurrent instances. The profile is never cleared by the tool.

**Windows considerations:**

- Run commands with `npm.cmd`.
- The server is spawned without `shell: true` through `npx-cli.js`, which avoids `.cmd` quoting.
- Closing stdin does not stop the MCP server, so it is killed after a 3 s grace period. Persistent cookies survived the kill (section 9).
- The Devtest SSO enforces a Windows device check (section 4).

## 3. Playwright MCP Tool Inventory

The server's `tools/list` returned 25 tools; the schema is saved in the run's `tools.json`. The verification column uses these terms:

- **Verified (Devtest):** called during the live run.
- **Verified (local):** called by a local probe against a local page.
- **Exposed, unused:** available to the discovery sessions, but no session called it.
- **Schema only:** never called.

| Tool | Purpose | Required args | Observed behavior | Limitations | Verification |
|---|---|---|---|---|---|
| `browser_navigate` | Open a URL in the current tab | `url` | Returns `- Page URL:` and `- Page Title:` lines. Followed the SSO redirects to `devtest-auth.cozeva.com`. | The guard allows only https URLs on the app hosts. | Verified (Devtest) |
| `browser_tabs` | List, create, close or select tabs | `action` | `list` returns `- N: (current) [Title](url)`. `new` and `close` were used by the orchestrator in the tab-persistence check. | The guard denies `close` to Claude. `new` is limited to app hosts. | Verified (Devtest) |
| `browser_snapshot` | Accessibility snapshot | none (`depth`, `target` optional) | YAML tree with `[ref=eN]`. `depth: 4` collapsed most containers. Targeted snapshots gave the detail. | Refs go stale after navigation or re-render (one Orion and one Compass error). The guard requires depth ≤ 4 for whole-page snapshots, which caused 1 deny. | Verified (Devtest) |
| `browser_click` | Click an element | `target` | Client-side route changes and panel switches worked, and a dialog was dismissed. | Stale refs fail; re-snapshot first. The guard allows plain left clicks only and denies risky element descriptions. | Verified (Devtest) |
| `browser_console_messages` | Console messages | `level` | Returned Orion's two analytics-script errors, and Compass's 0 errors and 1 warning. | The guard allows `error` and `warning` only. `filename` is denied. | Verified (Devtest) |
| `browser_network_requests` | Request list | `static` | Gave method, path and status for non-static requests (about 16 in Orion and about 45 in Compass). | The guard requires `static: false`. Bodies and headers are not available through this tool. | Verified (Devtest) |
| `browser_wait_for` | Wait for text or time | none (`time`, `text`, `textGone`) | Used by the relaunch-check session. | Neither discovery session needed it. | Verified (Devtest) |
| `browser_find` | Search the snapshot for text or regex | none | `Found N match` with refs. The orchestrator used it to detect sign-in prompts (email field). | Withheld from Claude: results could include page text with personal data. | Verified (Devtest, orchestrator only) |
| `browser_type` | Type into an element | `target`, `text` | The orchestrator typed `SSO_EMAIL` once into the Orion sign-in field. | Withheld from Claude, so it cannot type into application forms. | Verified (Devtest, orchestrator only) |
| `browser_close` | Close the browser | none | Refused in `--shared-browser-context` mode ("cannot be closed"). | A relaunch therefore means stopping the server. | Verified (local): refused |
| `browser_hover` | Hover | `target` | | Same guard rules as click. | Exposed, unused |
| `browser_press_key` | Press a key | `key` | | The guard allows a safe key set only. | Exposed, unused |
| `browser_navigate_back` | History back | none | | | Exposed, unused |
| `browser_take_screenshot` | Screenshot | `scale` | | Withheld: screenshots could contain patient data. | Schema only |
| `browser_evaluate`, `browser_run_code_unsafe` | Arbitrary JavaScript or Playwright code | `function` / none | | Withheld: unrestricted scripting. | Schema only |
| `browser_fill_form`, `browser_select_option`, `browser_file_upload`, `browser_drop`, `browser_drag` | Data entry and changes | various | | Withheld: they can modify data. | Schema only |
| `browser_network_request` | Full headers and body of one request | `index` | | Withheld: payloads may contain tokens and personal data. | Schema only |
| `browser_handle_dialog`, `browser_resize`, `browser_emulate_media` | Dialogs, viewport, media | various | | Withheld: not needed for discovery. | Schema only |

The discovery sessions were exposed to 10 tools: `navigate`, `navigate_back`, `snapshot`, `click`, `hover`, `press_key`, `wait_for`, `tabs`, `console_messages` and `network_requests`. The guard denies any `filename` argument, because it would write files outside the artifact controls.

## 4. Authentication Workflow

**Initial flow, observed on a fresh profile:**

1. The orchestrator navigates to `DEVTEST_ORION`. Connectivity showed: `/orion/queue` 307 → `/orion/auth/login` 307 → `devtest-auth.cozeva.com/authorize` 302 → `/u/login/identifier` (Auth0-style identifier page).
2. An email field was detected, and `SSO_EMAIL` was typed once. No password is ever handled by the tool.
3. The console printed an `ACTION` message. The user completed the remaining steps in the headed Edge window. The tool did not record or bypass those steps, including MFA.
4. The orchestrator polled every 2.5 s until the application state was stable on two consecutive polls: Orion landing "Orion.Ai Evidence Engine" at `/orion/queue`, after 19 s.

**Manual intervention:** required once per application on a fresh profile (Orion 19 s, Compass 35 s). Not required after that, including after a browser relaunch.

**SSO and device check:** the identity flow passes from `devtest-auth.cozeva.com` to a Microsoft identity platform with a device-based condition:

- With Chrome, the user was shown: "Since you're using Chrome, you need to install this extension (Windows 10 Accounts)… Alternatively, you can use Microsoft Edge…"
- Allowing the extension in incognito for the user's normal Chrome did not help, because Playwright-launched Chrome runs with extensions disabled.
- Edge passed without any change.

**Account selection:** the tool never selects or switches accounts. The ACTION message tells the user to use the configured account. No account picker was recorded by the orchestrator in the Edge run.

**Orion and Compass session sharing:** **not shared.** After Orion was signed in, Compass redirected to `devtest-auth.cozeva.com` and needed its own manual completion (FAIL C27). `SSO_EMAIL` is typed only once per run, so it was not typed for Compass. Compass made a `POST /orion/api/auth/claim-session` call after its sign-in, which suggests the two apps link sessions in some way. The mechanism was not investigated.

**Persistence:** see section 9. All four checks passed.

**Failure handling, as implemented and exercised by tests:**

- If the sign-in wait (`SM1_BROWSER_AUTH_WAIT_MS`) expires, the app is marked BLOCKED and its discovery is skipped.
- An identity-provider page after a relaunch counts as non-persistent (FAIL).
- The tool never retries with another account.

**Recommended approach for execution:**

- Use the same dedicated Edge profile. Run one sign-in pre-check per application before any test.
- If a sign-in prompt appears, stop and ask for the user, never the model.
- Treat an identity-provider URL during a test as an authentication failure, not an application failure.

## 5. Orion Application Discovery

- **Landing page:** "Orion.Ai Evidence Engine" at `/orion/queue`, the Clinical Work Queue. It is a searchable, sortable, paged list of pending reviews with per-item actions and a Completed Reviews section. **It shows patient-level content** (names, record numbers, visit IDs, ages, owner emails) as soon as it loads. A footer banner says it is prototype/mock data; this was not independently verified.
- **Navigation structure:**
  - The banner has Home (`/orion`), System Health, Help, Report Issue and the account button.
  - The main header has Admin settings.
  - An "Admin navigation" landmark links to Admin Config.
  - A "Notifications (F8)" region and an unnamed `role=alert` route announcer are present.
- **Modules:**
  - Clinical Work Queue (`/orion/queue`)
  - Completed Reviews (a section; not opened)
  - System Health (`/orion/system-health`, title "System Health · Orion.AI")
  - Admin Config (`/orion/admin-config`: Roles, Groups and Permissions)
  - Help center and Report Issue (buttons; not opened)
- **Validated navigation operations (all PASS):**
  1. System Health from the banner link: a client-side route change.
  2. Admin Config from the Admin navigation landmark.
  3. Admin Config section switched to Groups: the path is unchanged and the panel is replaced.
  4. "Back to App": this is **history-back** (it returned to System Health, not the queue).

  It returned to the landing page by direct navigation, because no in-app control leads to the queue.
- **Skipped (SKIPPED C24):** Help, Report Issue, Admin settings, Start Review, Review actions, Completed Reviews, sort and pager. They might open panels or act on work items.
- **Stable locators:**
  - `getByRole('link', { name: 'System Health' })`
  - `getByRole('navigation', { name: 'Admin navigation' }).getByRole('link', { name: 'Admin Config' })`
  - `getByRole('button', { name: 'Back to App' | 'Groups' | 'Configuration' })`
  - `getByRole('searchbox', { name: 'Search by Visit ID or patient name' })`
  - `getByRole('button', { name: 'Previous page of active reviews' | 'Next page of active reviews' })`
  - Rows: `getByRole('list', { name: 'Work queue items' }).getByRole('listitem').nth(n)`
- **Unstable or unsafe locators:**
  - Per-item buttons include a person's name ("Review actions for <name>"), and "Start Review" has the same name on every row. Use row-scoped locators.
  - The account button's accessible name is the user's email address. Use a banner-scoped or test-id locator.
  - Roles, Groups and Permissions are plain buttons with no tab roles and no `aria-selected` or `aria-pressed`, so the active section cannot be asserted from accessibility state.
- **Loading indicators:** none seen. The queue was already populated at the first snapshot.
- **Technical observations:**
  - A Next.js app, with `_rsc` prefetches of `/orion`, `/orion/system-health` and `/orion/admin-config`.
  - APIs: `GET /orion/api/work-queue?type=vcc&scope=active&limit=25` (25 per page), `GET /orion/api/me` (repeated), `POST /orion/api/work-queue/compass-status` (called by the page on its own), and `GET /orion/health/ready` (polled on System Health).
  - No 5xx responses.
  - Console: 2 errors, both from `/_vercel/insights/script.js` (a 404, then a MIME-type refusal).
- **Known limitations:**
  - Whole-page snapshots at depth 4 collapse the banner and main containers into unnamed divs.
  - System Health content, Roles and Permissions were not inspected.
  - Effects of the skipped controls are unknown.
- **Chart opening and reviewer assignment (owner-confirmed, December 9, 2026):**
  - **Side effect.** Opening a chart can automatically assign its reviewer: the first person to open a chart can become its reviewer. The owner did not limit this to one application, so treat opening a chart in Orion or Compass as possibly assigning it.
  - **Classification.** Opening a chart is therefore **not a read-only action**. An execution plan must identify this reviewer-assignment side effect and classify it through the existing action assessment, so that it is approved explicitly like any other side effect.
  - **Permitted scope.** The owner permits this side effect for the synthetic Devtest execution pilot, subject to the existing action assessment and execution approval controls. This does not authorize modifying unrelated charts, assignments, patient status or application records.
  - **Designated QA chart.** For the Devtest execution pilot of story 203219 (TC-001, visit 3095351), the designated QA copy is the chart `3095351-e1119qa2`. Use it only where it is consistent with the approved case. If a plan cannot bind it as execution test data without changing the approved case's meaning, resolve that through a new case revision and approval, never by substitution.

  This is knowledge, not authorization. The guards, the execution gateway and plan approvals decide what may be clicked.

## 6. Compass Application Discovery

- **Landing page:** "Compass v2026.10.00" at `/compass/ui/main`. It has a left icon sidebar and a Navigator view with filter buttons (Reset disabled, Apply, Cancel). It also shows a location summary table with count columns (critical urgency, visits due today) and a refresh column. No patient-level content was visible on the landing page.
- **Navigation structure:**
  - The left sidebar has User Menu, Navigator, Work Queue, Search, My Activity, Settings, Logout and a Timer label.
  - The sidebar is **not** a navigation landmark, and the accessibility tree has no banner or tab list.
- **Modules:** Navigator, Work Queue, Search, My Activity, Settings, User Menu, Logout.
- **Validated navigation operations (all PASS):**
  1. Work Queue: an informational "Work Queue Empty" dialog appeared and was dismissed with OK. Navigator returned.
  2. Search: a view with a single textbox, "Enter Name, DOB or Visit ID". Nothing was typed.
  3. Navigator: the original view returned.
- **Not opened:** My Activity, Settings, User Menu and Logout (Logout and Settings are unsafe).
- **Stable locators:**
  - `getByRole('button', { name: 'Apply' | 'Cancel' | 'Reset' })`
  - `getByRole('dialog').getByRole('button', { name: 'OK' })`
  - `getByRole('textbox', { name: 'Enter Name, DOB or Visit ID' })`
  - The Navigator results are a real table: use `getByRole('table')` and `getByRole('row')`.
- **Weak locators:**
  - Sidebar items are clickable generic elements with no role or name. Only `getByText('Work Queue', { exact: true })` and similar work.
  - Icons are Material ligature text in `aria-hidden` elements (for example "explore").
  - Refs change after each re-render; one click failed on a stale ref.
- **Loading indicators:** none seen. After Work Queue was clicked, the Navigator content briefly collapsed and then refilled in the snapshot.
- **Technical observations:**
  - A single-page app: the path stayed `/compass/ui/main` for every module switch.
  - REST calls under `/compass/rest/api/`: `login` (POST), `userconfig`, `insights/filters`, `navigator` (GET with `workQueueDefinitionId` and `urgencyLevel`), `worklist` (POST) and `logclientmessage` (POST). All returned 200.
  - Also `GET /compass/ui/assets/config.json`, `POST /orion/api/auth/claim-session`, and repeated Orion API calls (`/orion/api/me`, `/orion/api/work-queue`, `compass-status`).
  - The only non-2xx response was `/_vercel/insights/script.js` 404 (twice). Console: 0 errors and 1 warning (not read).
- **Known limitations:**
  - The filter controls and a lower group panel were collapsed at depth 4.
  - The Work Queue is empty under the current filters in Devtest.
- **High-urgency chart navigation (owner-confirmed, December 9, 2026):**
  - **Observed** in the browser check `20261209T100833Z-2e488f` (Milestone 4B.2.1A). Clicking Work Queue opened a high-urgency chart view. Clicking Search then showed a confirmation dialog (No / Yes) asking whether to navigate away. The discovery agent chose No and treated Yes as possibly destructive. That run's recorded results are unchanged.
  - **Owner clarification:**
    - When a high-urgency chart is open, Compass may show this confirmation when the user tries to navigate to another module.
    - The high-urgency warning exists to encourage users to complete their work on time.
    - Navigating away from a high-urgency chart is permitted. Confirming the navigate-away dialog does not itself discard the chart; the chart remains available.
    - This confirmation is therefore not a destructive action merely because a high-urgency chart is open.
  - **Scope.** This applies only to the Compass high-urgency chart navigate-away confirmation. It does not authorize:
    - skipping patients;
    - completing reviews;
    - saving changes;
    - discarding unsaved edits;
    - changing chart status;
    - claiming or releasing assignments;
    - confirming unrelated dialogs;
    - bypassing any execution approval requirement.

    This is knowledge, not authorization. The guards, the execution gateway and plan approvals decide what may be clicked.
  - **Unverified:** whether entering Work Queue automatically claims a chart or changes server-side state.

## 7. Application Navigation Conventions

Only the observations made in this run are listed.

- **Menus and navigation controls:**
  - Orion uses named links and buttons in a banner, plus a named navigation landmark.
  - Compass uses role-less clickable text in a sidebar.
- **Tables and pagination:**
  - Orion's queue is a named `list`, not a table. It has a pager showing "Showing 1–25" (Previous is disabled on page 1) and two sort buttons. The API uses `limit=25`.
  - Compass's Navigator uses a real `table` with a header row. No pager was seen.
- **Modal dialogs:**
  - Compass has an informational `role=dialog` with an OK button; it was dismissed with OK.
  - No dialogs opened in Orion during the executed operations.
  - No native browser dialogs occurred.
- **Loading indicators:** no spinners, progress bars or skeletons were seen in either app. Pages had settled by the first snapshot, and no explicit wait was needed during discovery.
- **Error messages:** no application error messages were seen. The only console errors were from the missing Vercel analytics script.
- **Browser tabs:**
  - No operation opened a new tab.
  - Tab list, new and close all worked for the orchestrator.
  - Closing a tab is denied to Claude.
- **Route changes:**
  - Orion uses client-side routes (the URL changes), and "Back to App" is history-back.
  - Compass keeps one URL and switches views by state, so assertions must use view content, not the URL.
- **Accessibility structure:**
  - Depth-limited whole-page snapshots hide most structure in both apps. Targeted snapshots on landmarks or refs are needed.
  - Orion has a route announcer (`role=alert`) and a "Notifications (F8)" region that can be used for toasts.
- **Locator stability:**
  - Refs are ephemeral: they went stale after navigation (Orion) and after re-render (Compass). Re-snapshot before reusing a ref, and prefer role and name locators.
  - Accessible names can embed personal data: person names in Orion rows and the account email.

## 8. Capability Validation Matrix

From run `20261207T095101Z-69e1bf`. INFO rows that record only settings are omitted.

| ID | Check | Status | Observation |
|---|---|---|---|
| C04 | Microsoft Edge installed | PASS | 158.0.4370.61 |
| C05 | Claude CLI available | PASS | 2.1.335 |
| C06 | Dedicated profile lock | PASS | Exclusive lock; no concurrent instance |
| C07 | Playwright MCP server started | PASS | 0.0.86, local HTTP, shared context |
| C08 | Tool inventory | PASS | 25 tools |
| C09 | Orion reachable over HTTPS | PASS | Redirect chain to `devtest-auth.cozeva.com` |
| C10 | Compass reachable over HTTPS | PASS | 200 |
| C11 | Browser launched and navigated to Orion | PASS | Headed Edge; first page was the identifier page |
| C13 | Orion authentication | PASS | Manual step; 19 s |
| C15 | Claude CLI drove Playwright MCP (Orion) | PASS | 18 calls, 20 turns, 59 s, $0.26; 1 guard deny (snapshot without depth) |
| C17 | Orion reached by the agent | PASS | `/orion/queue` |
| C20–C23 | Orion navigation 1–4 | PASS | System Health, Admin Config, Groups section, Back to App |
| C24 | Orion navigation 5 (help, report, review actions, sort, pager) | SKIPPED | Not confirmed harmless |
| C25 | Orion returned to landing page | PASS | |
| C27 | Compass accepted the Orion session | **FAIL** | Separate sign-in requested |
| C28 | Compass authentication | PASS | Manual step; 35 s |
| C29 | Claude CLI drove Playwright MCP (Compass) | PASS | 14 calls, 16 turns, 40 s, $0.14 |
| C30 | Compass reached by the agent | PASS | `/compass/ui/main` |
| C32–C34 | Compass navigation 1–3 | PASS | Work Queue (dialog), Search, Navigator |
| C35 | Compass returned to landing page | PASS | |
| C37 | Session across Orion and Compass | PASS | |
| C38 | Session across closing and reopening a tab | PASS | |
| C39 | Session across browser relaunch | PASS | Signed in without a prompt in 3 s |
| C40 | Session in a new Claude CLI session | PASS | Agent and orchestrator both report signed in; 5 calls, $0.08 |

Interrupted earlier attempts on the same day: `20261207T094434Z-e73e7a` and `20261207T094850Z-cab36e`. Both used Chrome and were stopped at the SSO device check. Each holds only `tools.json`. No Chrome result is claimed.

## 9. Session Persistence Assessment

| Scenario | Result | Evidence |
|---|---|---|
| Between applications | PASS | After both sign-ins, Orion to Compass to Orion stayed signed in. |
| Closing and reopening a tab | PASS | A new tab opened, the original tab was closed, and the new tab was signed in without a prompt. |
| Browser relaunch (same profile) | PASS | The MCP server and browser were stopped (killed after the 3 s grace period) and relaunched. The browser was signed in without a prompt within 3 s. |
| New Claude CLI session | PASS | A fresh `relaunch-check` session (5 calls) reported "Orion.Ai Evidence Engine" with no login form, and the orchestrator confirmed it independently. |

The authentication state lives in the dedicated Edge profile's persistent storage. The tool never read or exported cookies or storage. How long the state remains valid (expiry) was not measured.

## 10. Errors and Blockers

| Issue | Type | Cause | Status and next step |
|---|---|---|---|
| Chrome sign-in blocked by the device check | Environment | **Confirmed** by the SSO page's message: it needs the Windows 10 Accounts extension, and Playwright-launched Chrome runs without extensions. | Resolved by using Edge (the default). No extension was installed. Chrome stays unsupported for Devtest SSO. |
| Compass does not accept the Orion session | Application/configuration | Observed only; the mechanism is not known. | Plan one sign-in per application on a fresh profile. Now recorded as INFO (Milestone 4B.1). |
| Stale refs (2 Orion and 1 Compass tool errors, including 1 guard deny) | Tooling behavior | Refs change after navigation or re-render. | Re-snapshot before acting, and prefer role and name locators. |
| Depth-limited snapshots hide structure | Tooling and guard trade-off | The guard caps whole-page snapshots at depth 4. | Use targeted snapshots. Ask for `data-testid` attributes on key regions. |
| `/_vercel/insights/script.js` 404 and MIME error in both apps | Application (Devtest) | The analytics script is not deployed. | Treat it as known noise in console checks. |
| Orion discovery ran 4 navigation operations; the cap is 3 | Prompt compliance | The prompt allowed it implicitly. | All 4 were non-destructive. The prompt now says "stop after the third", and the schema caps operations at 4 entries (3 plus one SKIPPED summary). |
| Patient-level content reached the model's context through snapshots | Data-handling risk | The Orion landing page is the work queue. | It was not stored: the artifacts are sanitized and raw MCP logs are deleted. Milestone 4 needs a decision on acceptable exposure (section 12). |
| `browser_close` refused | Tooling behavior | Shared-context mode. | A relaunch means stopping the server. |
| MCP server ignores stdin close | Tooling behavior | Observed. | Killed after a 3 s grace period. Persistent sign-in survived the kill. |
| An unauthenticated Node fetch of Orion ended at `403 /compass/` after the identifier page | Observation | Unknown. It is a cookie-less request, unlike the browser flow. | Informational only. The browser flow worked. |

## 11. Recommended Execution Architecture

Based only on the verified results above:

- **Browser lifecycle:**
  - One local Playwright MCP server per run: pinned version, HTTP on 127.0.0.1, shared context, the dedicated Edge profile, and the profile lock.
  - Start and stop it from the trusted Node process, never from Claude.
  - Relaunch means stopping and restarting the server.
- **Authentication:**
  - The orchestrator runs a pre-check per application.
  - On an identity-provider page, show the ACTION checkpoint and wait for the user.
  - Never let the model type credentials or choose accounts.
  - Pre-fill only `SSO_EMAIL`.
- **Session reuse:**
  - Reuse the persisted profile across runs and Claude sessions (verified).
  - Start a new Claude session per test case or small batch, for bounded context and cost (about $0.08 to $0.26 per session was observed).
- **Locators:**
  - Use role and accessible name first, scoped by landmark, list or row.
  - Avoid names that contain personal data.
  - Use `getByText(..., { exact: true })` only for Compass sidebar items until roles or test IDs exist.
  - Never reuse refs across navigation.
- **Navigation:**
  - Orion: URL plus title assertions, with direct navigation allowed to known `/orion/*` routes.
  - Compass: assert view content, because the URL never changes.
  - Treat "Back to App" as history-back.
- **Evidence:**
  - Keep the sanitized step results: tool, status, path, title, console error counts, and API status codes for non-static requests.
  - No screenshots, raw snapshots or payloads unless a PHI-safe policy is approved. (Since 4B.2, data policy 2 allows gateway-stored, sanitized evidence in synthetic environments; see §13.)
- **Error classification:**
  - AUTH: identity-provider URL or sign-in prompt.
  - ENVIRONMENT: browser launch, device check or MCP server failures.
  - TOOLING: stale ref or timeout.
  - APPLICATION: assertion failure, 5xx or an unexpected dialog.
  - GUARD: denied action.
  - Only APPLICATION should become a test failure. The others should be BLOCKED.
- **Timeouts:**
  - Navigation and action: `SM1_BROWSER_TIMEOUT_MS` (60 s).
  - Sign-in wait: 5 min by default.
  - Session wall clock and tool-call budget: enforced by the runtime and the guard.
- **Human checkpoints:**
  - First sign-in per application.
  - Any MFA or account prompt.
  - Any action outside the approved step list. Destructive controls (Logout, Settings, review actions) stay denied unless a case explicitly approves them.
- **SM1 integration:**
  - Keep execution a separate command until it is stable.
  - Take steps from published or approved SM1 cases.
  - Reuse the `browser` runtime profile and guard pattern.
  - Write results only to local artifacts.
  - Any ADO outcome update must go through the existing approval-gated publication path, never from the browser session.

## 12. Milestone 4 Readiness

**Ready to build on (verified):**

- Claude CLI controlling Playwright MCP with a restricted tool set, a guard hook, no ADO tools and no secrets in the session.
- Headed Edge with a dedicated persistent profile and a lock.
- Manual SSO checkpoint and SSO-state detection.
- Persistence of authentication across apps, tabs, relaunches and new Claude sessions.
- Read-only navigation in Orion (client-side routes, admin sections) and in Compass (sidebar view switching and dialog dismissal).
- Console and network observation with sanitized, non-payload output.

**Needs additional work before autonomous execution:**

- **Patient-level content in model context:** Orion's landing page exposes patient-level data to the model through snapshots. A decision is needed: confirm the data really is mock data, or approve exposure, or add scoped snapshots or a different landing route.
- **Data-entry tools:** `type`, `fill_form` and `select_option` are withheld. Test steps that enter data need a step-level allowlist and an approval design.
- **Unexplored controls:** effects of the skipped Orion controls and the unopened Compass modules are unknown.
- **Weak locators:** Compass sidebar and Orion section state need roles or test IDs, or test-specific fallbacks.
- **Compass sign-in on fresh profiles:** a fresh profile needs a separate Compass sign-in. Execution must check each app before starting.
- **Chrome:** not supported for the Devtest SSO; Edge only.
- **Untested:** session expiry and re-authentication in the middle of a run.

Authentication and basic navigation are resolved for Devtest with Edge, so guarded, supervised execution can proceed. Fully autonomous execution should wait for the PHI-exposure decision and for a step-level policy for data-entry tools.

Both open items above were addressed in Milestone 4B.2: data policy 2 for patient-level content, and approved action IDs enforced by the gateway for data-entry tools. The unexplored controls, weak locators and mid-run session expiry remain open (see §13).

## 13. Milestone 4B.2 Execution (implemented)

- **Environments** (`src/sm1/browser/environments.ts`):
  - Devtest: `devtest.cozeva.com` under `/orion` and `/compass`; identity providers `devtest-auth.cozeva.com` and the Microsoft sign-in hosts. Live-verified in 4A.
  - QAstage: `qastage.cozeva.com`, with identity providers expected by analogy. Not live-verified.
  - URLs must be https with the exact host and route. Production is refused.
- **Data policy 2.**
  - Application records in these environments may be inspected when an approved case needs them.
  - Identity-provider pages, other environments and external sites are withheld from the agent.
  - Credentials, e-mail addresses, the SSO account and tokens are scrubbed from every response and from evidence.
  - Plans from 4B.1 must be reassessed.
- **Gateway** (`src/sm1/browser/gateway.ts`). It is a local MCP endpoint between the Claude session and the Playwright MCP client, registered as `playwright`, so tool names stay `mcp__playwright__browser_*`. Each call:
  - must name an approved `sm1ActionId`;
  - has the page checked before and after it;
  - has its target element inspected locally;
  - has its control effect classified as navigational, transient, persistent, destructive, session or unclear, then allowed only when the action's kind covers that effect;
  - is counted against the call budget.

  Exposed tools: navigate, navigate_back, snapshot, click, hover, press_key, wait_for, tabs, console_messages, network_requests, type, fill_form, select_option and take_screenshot. Withheld: evaluate, run_code_unsafe, file_upload, drop, drag, network_request, find, handle_dialog, close, resize and emulate_media.

  The PreToolUse guard still runs, with the hash-pinned policy in execution mode.
- **Evidence.** Snapshots, console and network metadata (no payloads) and screenshots are stored by the gateway under `EV-<attempt>-<n>` IDs, and indexed before any result cites them. Screenshots stay local and are never returned to Claude. They may show the signed-in user's display name.
- **Authentication.** The run reuses the 4A checkpoint for each application before the run, and again when a page leaves for an identity provider mid-case. Sign-in waits are excluded from the run's time bound.
- **Command.** `npm.cmd run sm1:execute -- <storyId>` (README, Milestone 4B.2), or Start Execution in the QA Workspace.
- **Open limitations:**
  - Not observed live: QAstage, mid-case session expiry, and how Claude CLI MCP call timeouts interact with a long sign-in pause.
  - The control-effect classification is lexical (role and accessible name). Unknown controls are refused rather than guessed.
  - Live persistent writes have not been run.

