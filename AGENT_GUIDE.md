# Gatekeeper: orientation guide for external agents

Read this before changing anything. It explains what Gatekeeper is, how the repository is organized and where to make a change.
The binding rules are in [AGENTS.md](AGENTS.md) (authoritative and detailed) and [CLAUDE.md](CLAUDE.md); when they disagree with this
guide, they win.

## 1. What Gatekeeper is

An agentic QA framework for company **products** (SM1, Nova, Cozeva, UDP). For one Azure DevOps (ADO) user story it:

1. **Analyzes** the story and its related work items (read-only, through Claude Code and the ADO connector).
2. **Generates** test cases, then has them **independently reviewed** by a second AI session.
3. Lets a person **review and approve** the cases in a local web Workspace.
4. **Publishes** approved cases to ADO Test Plans (only with explicit approval and confirmation).
5. **Plans and executes** approved cases in Microsoft Edge (AI browser agents through Playwright MCP, or generated Playwright tests),
   and **reports** results (PDF) and, on approval, publishes Passed/Failed outcomes to ADO.

Everything runs locally on a person's Windows computer. There is no database and no hosted service.

## 2. Tech stack

- TypeScript 7 on Node.js 20+ (run with `tsx`); no Python.
- Backend: Express 5, one local process on `127.0.0.1` serving the API and the built UI.
- Frontend: React 19 + Vite 8 (`ui/` = V1, `ui-v2/` = V2, the current UI).
- Validation: Zod 4 for configuration, product profiles, AI outputs and every stored record.
- AI: Claude Code CLI in headless sessions, driven by skills in `.claude/skills/`, with allowlisted environments, tool profiles and budgets.
- ADO: the Claude "Azure DevOps Standard" MCP connector (reads) and the ADO REST API with a personal access token (publishing).
- Browser: Playwright 1.62 + Microsoft Edge; Playwright MCP (`@playwright/mcp` 0.0.86) for AI browser agents.
- Documents: `pdfjs-dist` (PDF), `fast-xml-parser` + a built-in ZIP reader (DOCX, XLSX); headless Chromium renders PDF reports.
- Storage: JSON files under `pipeline_artifacts/<product>/`, written atomically, with SHA-256 integrity and audit chains.
- Tests: Node test runner (backend), Playwright Test (UI end-to-end against synthetic fixture servers), Cucumber (legacy framework).

## 3. Repository map

| Path | What it is |
|---|---|
| `src/gatekeeper/` | The framework: `cli.ts` (the `gatekeeper` command), `doctor.ts`, `env.ts` (settings registry), `identity.ts`, `projects/` (product registry, profiles, onboarding status), `compatibility/` (read-only artifact inspector). |
| `src/gatekeeper/core/` | Every reusable engine: `config.ts`, `analyze.ts`, `pipeline/` (Generate pipeline and run store), `generate/`, `review/`, `publish/`, `execution/` (AI execution engine), `execute/` (Execute workflow: plans, execution stories, Playwright generation and runs, planner/generator/healer agents), `browser/` (browser config, MCP gateway and guard), `runtime/` (Claude CLI runner, child environments), `resources/` (reference library, documents), `report/` (PDF), `ado/`, `server/` (Express app, routes, jobs, Workspace settings), `schemas/`, `validation/`. |
| `src/projects/` | Trusted product **policies** (reviewed code): `sm1/`, `nova/`, `cozeva/`, `udp/`, plus `policies.ts` (registry) and `implementations.ts` (the only place that names a product's implementation). |
| `projects/<id>/` | Product **profiles** (`project.json`), product knowledge (`knowledge/*.md`, prompt context only) and, for products being onboarded, `ONBOARDING.md`. |
| `src/sm1/` | Compatibility shims only (re-exports and legacy entry points). Never put logic here. |
| `src/utils/ado/` | ADO REST client, test management service and the standalone `ado:*` utilities. |
| `src/features`, `src/steps`, `src/pages`, `src/support` | The original Cucumber + Playwright automation framework (SM1). |
| `ui/`, `ui-v2/` | The two Workspace frontends; `ui-v2/e2e/` and `ui/e2e/` hold their Playwright tests and synthetic fixture servers. |
| `.claude/skills/` | `gatekeeper-*`: generic, product-neutral skills used by the runtime. `sm1-*`: interactive SM1 skills. Others: utilities. |
| `.claude/agents/` | The Playwright planner, generator and healer agent definitions. |
| `docs/gatekeeper/` | Milestone records, decisions and plans (for example `PROJECT_SWITCHING_PLAN.md`, `CAPABILITY_STATUS.md`). |
| `bin/gatekeeper.cjs`, `gatekeeper.cmd` | CLI launchers. `Gatekeeper Launcher.bat` is the Windows installer/updater for colleagues. |
| `pipeline_artifacts/` | Runtime data (git-ignored): one folder per product, plus `workspace-settings.json`. Historical records: never rewrite. |
| `.env`, `.env_old` | Personal settings with secrets (git-ignored). Never read, print or edit them; see `.env.example` for every setting. |

## 4. Architecture in one page

- **Products vs ADO projects.** A *product* (internally a "project": `ProjectContext`, header `x-gatekeeper-project`, CLI `--project`)
  decides knowledge, reference library, applications, environments, execution policy and the artifact folder. An *ADO project*
  (Portfolio, Sandbox) is only where stories are read from or published to. They are chosen independently; never infer one from the other.
- **Profile vs policy.** `projects/<id>/project.json` *describes* a product; `src/projects/<id>/policy.ts` *authorizes* it (exact hosts,
  route prefixes, identity providers, synthetic-data declaration, browser channel, namespaces). A profile can only narrow its policy.
- **Registry.** Products are registered only in code (`src/gatekeeper/projects/registry.ts`, `src/projects/policies.ts`). SM1 is the
  default. The `sandbox` product ("Test Product") is a test fixture and must never be registered outside the tests.
- **Workspace.** One Express process serves every product. `src/gatekeeper/core/server/app.ts` builds one router per product
  (`buildProject`) behind a dispatcher; Workspace-wide routes live under `/api/workspace/`. One shared `JobManager` runs one AI job at a
  time; each job keeps the product it was started in.
- **Generate pipeline.** Stages `fetch → plan → library_analysis → traceability → test_generation`, stored as
  `pipeline_artifacts/<product>/<story>/<run>/run.json` and `stages/<stage>/output.json`. Review workspaces, publications and execution
  records live beside the run.
- **AI sessions.** The backend builds the prompt (skill + data blocks such as `PROJECT_CONTEXT`, `PROJECT_KNOWLEDGE`,
  `EXECUTION_DATA_GUARDRAIL`), runs Claude Code with a fixed tool profile, and validates the structured output with Zod before storing it.
  Writes to ADO and browser actions go through guards; the model never decides authorization.
- **Configuration.** `.env` plus the process environment, resolved through `src/gatekeeper/env.ts` (`GATEKEEPER_*`, with legacy `SM1_*`
  aliases). ADO settings (`ADO_ORG`, `ADO_PROJECTS`, `ADO_PAT`, `ADO_ALLOW_WRITES`) are shared by every product; the first listed ADO
  project is the default.

## 5. Where to make a change

| You want to… | Change |
|---|---|
| Add or change an API route | the router built in `core/server/app.ts` (or `executeRoutes.ts`, `pipelineRoutes.ts`, `libraryRoutes.ts`, `reviewRoutes.ts`) |
| Change the V2 UI | `ui-v2/src/` (`api.ts` for requests, `state.tsx` for shared state, `areas/` for screens) and `ui-v2/e2e/` for tests |
| Change what the AI is told | the skill in `.claude/skills/gatekeeper-*/SKILL.md` (keep it product-neutral) and the prompt builder in `core/` |
| Add product knowledge | `projects/<id>/knowledge/*.md` and its entry in `project.json` (LF line endings; hashes are bound into plans) |
| Onboard a product | follow `projects/<id>/ONBOARDING.md`: policy in `src/projects/<id>/policy.ts`, profile, knowledge, team URL settings |
| Add a setting | `src/gatekeeper/env.ts`, the reader in `core/config.ts` (or its module), and `.env.example` |
| Change stored data | the Zod schema and its store; existing records must stay readable unchanged |

## 6. Rules you must follow (summary; details in AGENTS.md)

- Never read, print or commit secrets (`.env`, PAT, passwords, tokens, cookies). Tests use synthetic values only.
- Never hard-code an organization, ADO project, plan, suite, story or case ID, URL or host in code, prompts or skills.
- Never perform live ADO writes, live browser execution or other external writes without explicit owner authorization.
- Never rewrite, re-tag or re-hash historical records under `pipeline_artifacts/`, and keep the SM1 frozen identifiers
  (`sm1_session`, `x-sm1-csrf`, `sm1-<story>-<hash12>` markers, "Created by SM1", evidence markers).
- Generic code in `src/gatekeeper/core` must not import a product (`src/projects/<id>`) or a shim; take product facts from the validated
  `ProjectContext`. Generic skills contain no product names, environments or product-specific examples (tested).
- Validate every AI output with a schema; refuse malformed or partial output; never retry unbounded agent calls.
- Make minimal, surgical changes; keep existing behaviour and tests; record pre-existing test failures separately.
- Do not commit, push or merge unless the owner asks.

## 7. Build, test and run (Windows, PowerShell)

Use `npm.cmd` / `npx.cmd`. Run from the repository folder.

```powershell
npm.cmd run typecheck                                            # all three tsconfigs
npm.cmd run gatekeeper:test                                      # framework tests (src/gatekeeper/__tests__)
npm.cmd run gatekeeper:core:test                                 # core and product tests
npm.cmd run ado:test                                             # ADO utility tests
node --import tsx --test "src/gatekeeper/core/server/__tests__/*.test.ts"   # server tests only
npm.cmd run sm1:ui:build; npm.cmd run sm1:ui2:build              # build both UIs
npx.cmd playwright test --config playwright.ui.config.ts         # V1 UI tests (synthetic fixture server)
npx.cmd playwright test --config playwright.ui2.config.ts        # V2 UI tests (synthetic fixture server)
.\gatekeeper.cmd doctor                                          # read-only diagnostics
.\gatekeeper.cmd doctor --artifacts --snapshot                   # read-only artifact compatibility check and digest
.\gatekeeper.cmd workspace                                       # start the Workspace (local web UI)
```

Notes: CLI options go after the command (`gatekeeper workspace --project nova`). PowerShell drops a `--` passed to npm, so call `npx.cmd`
directly for Playwright arguments. All tests are offline and synthetic: no live Claude, ADO or application browser.

## 8. Further reading

- [AGENTS.md](AGENTS.md): every rule and milestone decision (start with the milestone sections relevant to your change).
- [README.md](README.md): installing with the launcher, configuration and commands.
- [docs/gatekeeper/PROJECT_SWITCHING_PLAN.md](docs/gatekeeper/PROJECT_SWITCHING_PLAN.md): the multi-product architecture and decisions.
- [docs/gatekeeper/CAPABILITY_STATUS.md](docs/gatekeeper/CAPABILITY_STATUS.md): what is implemented, mock-tested or live-verified.
- `projects/<id>/ONBOARDING.md`: what each product still needs.
