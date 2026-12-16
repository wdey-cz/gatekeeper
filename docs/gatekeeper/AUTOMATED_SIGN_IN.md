# Automated sign-in (shared mechanism)

Implements the "Automated sign-in policy (owner decision 2026-12-13)" in AGENTS.md. **Mock-tested only, not live-verified.** No live sign-in has been run; one needs the owner's explicit authorization.

## What it does
The trusted sign-in checkpoint (`core/browser/auth.ts`, `waitForApplication`) can type the login ID and password of the dedicated automation test account on an identity-provider page. It is used by all three callers: the guided engine (`execution/engine.ts`), the Playwright planner (`execute/service.ts`) and the Playwright run (`execute/run.ts`). The SM1 browser check (4A) does not pass the options and stays manual.

## Execution has one authentication mode (owner decision 2026-12-14)
All three execution paths (guided engine, Playwright Planner, Playwright run) use only automated sign-in. They pass `allowManual: false`, and `requireAutoSignIn` (`core/browser/config.ts`) runs before any browser starts: if `SSO_AUTO_SIGNIN=true`, `SSO_EMAIL` or `SSO_PASSWORD` is missing, or the environment is not declared synthetic, the run is Blocked (engine) or fails with kind `configuration` (planner, run) with a message naming the settings, never a value. No manual sign-in message, wait or fallback remains in these paths. A still-valid persistent Edge session is reused and needs no sign-in. The application's own login page (`app-login`) gets 3 polls to redirect to the identity provider, then Blocked (`app-login`). The 4A browser check is unchanged and still uses the manual checkpoint.

## Switch and conditions
Enabled only when `SSO_AUTO_SIGNIN=true` and `SSO_EMAIL` (login ID) and `SSO_PASSWORD` are all set, and the environment is one the project's trusted policy declares synthetic for supplied data (reuses the existing declaration; no new policy field). Anything missing means off, never a prompt. A password longer than 256 characters or with control characters is a configuration error that never repeats the value.

## Behaviour
- Typing happens only on a page whose host is in the environment's approved identity-provider hosts; any other host stops with `unapproved-host`.
- Login ID once, password once per attempt, each in one `browser_type` call with submit. A "stay signed in" prompt gets one Enter key.
- MFA (`mfa`), an account picker (`account-picker`), a rejected password (`rejected`), a page without a usable field (`no-field`), failed typing (`input-failed`) and a timeout (`timeout`) stop the attempt: outcome `sign-in-required`, the case is Blocked. Nothing is retried and there is no manual fallback while it is on. MFA is never answered or bypassed.
- The engine allows one automated attempt per case.
- Observations and results record only `autoSignIn` (`off`, `not-needed`, `succeeded`, `blocked`) and a fixed reason label.

## Where the credentials travel
1. `.env` (git-ignored) -> the trusted configuration reader (`loadEnvironmentBrowserConfig`, via `browserEnvSources`). They are not copied into `process.env` or any child environment.
2. A frozen `SignInCredentials` object. The password is a private field; JSON, string and inspect output are redacted.
3. `reveal()` is called in two places: `autoStep` in `auth.ts` (to type it) and the engine (to register it as a literal for scrubbing).
4. One `browser_type` call from the orchestrator's own `McpHttpClient` to the local Playwright MCP server, then into the page. This is the one unavoidable exposure to Playwright (owner-accepted).
5. Not reached: Claude prompts, Claude or Playwright child environments (the allowlists are unchanged; tested), command lines, execution plans, results, evidence, audit, logs, notifications and API responses. The password is also a scrub literal in the engine.

## Known limits and assumptions (unverified)
- The password field is detected by the `textbox ... password` pattern in the page text; real identity-provider markup is not verified.
- "Stay signed in" handling by Enter and the rejection heuristic (page still asking after 4 polls) are assumptions.
- Edge password saving: `disablePasswordSaving` (`core/browser/mcpServer.ts`, called by `startBrowserServer` before launch) sets only `credentials_enable_service=false` and `profile.password_manager_enabled=false` in `<profile>/Default/Preferences` (created if missing; an unreadable file is left untouched and reported). Cookies and the session are not touched. **Whether the installed Edge honours these keys is not verified; it needs a live run, which is not authorized.** Chromium may also protect some preferences; I believe these two are not among them, but verify.

## Playwright MCP logging (checked in the installed 0.0.86 source, not live)
- The server logs full tool-call arguments (`serverDebug("callTool", request)`), but only through the `debug` library, i.e. when `DEBUG` includes `pw:mcp:server` (optionally to `DEBUG_FILE`). Neither is in the `playwright-mcp` child-environment allowlist, so they are never set (tested).
- Session logging (`--save-session`), tracing and video are not enabled by `playwrightMcpArgs` (tested).
- Remaining risk: someone starting the server by hand with DEBUG set. The server's stderr tail kept by Gatekeeper is not scrubbed; only the engine's literal scrub covers its own outputs.

## Tests
`core/__tests__/autoSignIn.test.ts` (25 tests): preferences handling, source-level checks (`reveal()` only in auth.ts and engine.ts; the stored record cannot hold a password), MCP logging pins, plus fake MCP client and fake sign-in pages only (success, one attempt, MFA, account picker, unapproved host, rejection, no field, input failure, timeout, off, not needed), configuration, redaction and child environments.
