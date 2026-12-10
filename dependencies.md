# Dependencies

This file lists what you need to run this repository: the Gatekeeper framework and the existing Playwright + Cucumber suite. It was compiled from `package.json`, the installed `node_modules` and the code, on Windows, on 2026-12-10. The versions are those installed when it was written. `package.json` and `package-lock.json` are the authoritative source, so check them if this file and they disagree.

## 1. System requirements

| Requirement | Version | Needed for | Notes |
|---|---|---|---|
| Operating system | Windows 10 or 11 | Everything | Development and qualification were done on Windows 11. Browser profiles live under `%LOCALAPPDATA%`, and the launcher is `gatekeeper.cmd`. Other platforms are not verified. |
| Node.js | **22.13 or later, or 24** (24.19.0 installed) | Everything | The strictest package requirements are `@cucumber/cucumber` (22, 24 or 26 and later), `pdfjs-dist` (22.13 and later, or 24) and `vite` (20.19 or 22.12 and later). |
| npm | Bundled with Node (11.17.0 installed) | Installing packages, running scripts | |
| Microsoft Edge (stable) | Current | `browser-check`, `execute` (Milestones 4A and 4B.2) | Edge is mandatory and has no fallback. A missing Edge is reported as BLOCKED. |
| Claude Code CLI | Official CLI, signed in (2.1.335 installed) | `analyze`, `generate`, `run`, AI review, publication, execution planning and execution | It must be on `PATH` (or set `GATEKEEPER_CLAUDE_PATH`). `claude auth status` must report a claude.ai login. No Anthropic API key is needed. `gatekeeper doctor` checks the version, but I did not find an enforced minimum version. |
| claude.ai **Azure DevOps Standard** connector | Connected | Requirement analysis and other Azure DevOps reads made by Claude | Check it with `claude mcp list`. If it shows "Needs authentication", authorize it in your claude.ai connector settings. |
| Azure DevOps personal access token | Configured in `.env` | `ado:*` commands, publication checks, result publication (Milestones 3A, 3B, 4B.4) | Used only by the REST utility. Writes also need `ADO_ALLOW_WRITES=true`, which only the owner sets. |
| Python | **Not required** | | The project uses no Python. |

## 2. npm packages (installed by `npm install`)

### Runtime dependencies

| Package | Version | Licence | Purpose |
|---|---|---|---|
| `dotenv` | 17.4.2 | BSD-2-Clause | Reads the repository `.env` file |
| `express` | 5.3.0 | MIT | Gatekeeper Workspace backend (local web server) |
| `fast-xml-parser` | 5.11.0 | MIT | DOCX and XLSX text extraction for supplementary resources (R.8B-B3). It has open advisories; upgrading is deferred by owner decision. |
| `pdfjs-dist` | 6.5.438 (exact pin) | Apache-2.0 | Reads the PDF text layer of supplementary resources; also used in report tests |
| `react` | 19.3.1 | MIT | Workspace frontend |
| `react-dom` | 19.3.1 | MIT | Workspace frontend |
| `zod` | 4.6.7 | MIT | Schema validation of all records and API bodies |

### Development dependencies

| Package | Version | Licence | Purpose |
|---|---|---|---|
| `@playwright/test` | 1.62.1 | Apache-2.0 | Browser automation, Workspace UI tests and the PDF renderer of the QA report (Milestone 5). It brings in `playwright-core` 1.62.1 (Apache-2.0). |
| `@cucumber/cucumber` | 13.2.1 | MIT | BDD test runner of the existing UI automation suite |
| `@cucumber/pretty-formatter` | 4.0.1 | MIT | Cucumber console output |
| `multiple-cucumber-html-reporter` | 3.10.0 | MIT | Cucumber HTML reports |
| `cross-env` | 10.1.0 | MIT | Cross-platform environment variables in scripts |
| `typescript` | 7.0.2 | Apache-2.0 | Type checking (`npm run typecheck`) |
| `tsx` | 4.23.12 | MIT | Runs TypeScript directly (CLI commands and tests) |
| `ts-node` | 10.9.2 | MIT | TypeScript execution for the Cucumber suite |
| `vite` | 8.4.1 | MIT | Builds the Workspace frontend |
| `@vitejs/plugin-react` | 6.3.1 | MIT | React support for Vite |
| `@types/node` | 26.2.0 | MIT | Type definitions |
| `@types/express` | 5.0.6 | MIT | Type definitions |
| `@types/react` | 19.3.3 | MIT | Type definitions |
| `@types/react-dom` | 19.3.0 | MIT | Type definitions |

The licences are those the installed packages declare in their `package.json`. If licensing matters for distribution, verify them against each package's own licence file.

## 3. Packages and browsers fetched separately

| Item | Version | How it is obtained | Needed for |
|---|---|---|---|
| Playwright browsers | Chromium and Chromium headless shell build 1234 (Firefox, WebKit and FFmpeg are also present locally) | `npm run playwright:install` (or `npx playwright install chromium` for Chromium only) | Workspace UI tests, the QA report PDF renderer and Cucumber runs that use Chromium |
| `@playwright/mcp` | 0.0.86 (exact pin; override with `GATEKEEPER_PLAYWRIGHT_MCP_VERSION`) | Fetched through `npx` from the npm registry on first use, then cached | `browser-check` and `execute` |

## 4. Configuration

Copy `.env.example` to `.env` and fill in the values. The main groups are:
- **Azure DevOps:** `ADO_ORG`, `ADO_PROJECT`, `ADO_PLAN_ID`, `ADO_PLAN_NAME`, `ADO_PAT`, `ADO_ALLOW_WRITES`, `ADO_STORY`;
- **Applications:** `DEVTEST_ORION`, `DEVTEST_COMPASS`, `QASTAGE_ORION`, `QASTAGE_COMPASS`;
- **Sign-in:** `SSO_EMAIL` (pre-filled only; passwords and MFA are always entered by a person);
- **Gatekeeper settings:** `GATEKEEPER_*` (legacy `SM1_*` names are accepted aliases), such as `GATEKEEPER_AUTHORIZED_REVIEWERS`, `GATEKEEPER_EXECUTION_ENV` and `GATEKEEPER_UI_PORT`.

`.env` is git-ignored and must never be committed. See `.env.example` and `docs/gatekeeper/R2_IMPLEMENTATION.md` for the full list of settings.

## 5. Setup and checks

```bash
npm install                  # npm packages
npm run playwright:install   # Playwright browsers
npm run gatekeeper -- doctor # checks runtime, dependencies, configuration, Claude CLI, Edge, Playwright MCP and ports
```

On Windows you can also use `gatekeeper.cmd doctor` (or `.\gatekeeper.cmd doctor` in CMD). The doctor never prints secret values and never contacts Azure DevOps, Claude or a browser.

### What each part needs

| Use | Node + npm packages | Playwright browsers | Edge | Claude CLI + connector | ADO PAT |
|---|---|---|---|---|---|
| Typecheck and unit tests (`typecheck`, `gatekeeper:test`, `gatekeeper:core:test`, `ado:test`) | Yes | For the report render test | | | |
| Workspace UI tests (`gatekeeper:ui:test`) | Yes | Yes | | | |
| QA report (`gatekeeper report`) | Yes | Yes (headless shell) | | | |
| Requirement analysis and test generation | Yes | | | Yes | |
| ADO test management and publication | Yes | | | Yes (publication) | Yes |
| Browser check and execution | Yes | | Yes | Yes | |
| Existing Cucumber suite (`npm test`) | Yes | Yes (per configured browser) | If configured | | |
