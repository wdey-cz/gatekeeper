# Standalone Planner agent (GateKeeper V2, Playwright workflow, Stage 1)

Status: implemented and mock-tested only. **Not live-verified.** Off by default (`GATEKEEPER_PLANNER_AGENT`). A first live run needs the owner's explicit authorization. Approved by the project owner in staged development (architecture, file list, then the production switch).

## 1. What it is

One named Claude Code agent, `playwright-test-planner` (`.claude/agents/playwright-test-planner.md`), is launched by the Gatekeeper backend as a managed process (`claude -p --agent playwright-test-planner`). It explores the approved Devtest application through Playwright Test MCP (`mcp__playwright-test__*`) and writes one numbered `plan.md` for the selected story's approved test cases. The backend validates the file and stores it through the existing plan store.

- There is exactly one agent. No orchestrator agent, no Planner subagents, no Generator or Healer integration, no second agent that coordinates the Planner.
- Gatekeeper is the backend that launches and monitors the agent (timeout, cancel, tool allowlist, hook log). It is not an AI orchestrator.
- The Generator, the Run and the rest of the Execute workflow are unchanged. V1 is unchanged.
- It does **not** use the ExecutionGateway. This is an owner decision (security model below).

## 2. Setting

`GATEKEEPER_PLANNER_AGENT` (legacy alias `SM1_PLANNER_AGENT`), workspace scope, security-relevant, default `off`. `on` makes Save Plan launch the agent; unset, empty or `off` keeps the gateway-fronted planner (`PlaywrightPlanService.discover`); anything else stops startup. `resolvePlannerAgent` in `core/server/main.ts` reads it through the R.2 registry. The setting grants no permission; the controls below apply whenever the agent runs. There is **no automatic fallback**: if the agent fails, Save Plan fails. The setting is passed to `createApp` as `plannerAgent` (a `PlannerAgentRunner`); `createApp` never enables it by itself.

## 3. Flow

1. Save Plan job (`ExecutionPlaywrightPlanService.savePlan`) collects the approved cases, the execution story and the supplied test data, exactly as before.
2. `PlaywrightPlanService.withSignedInProfile` locks the environment's Edge profile, starts the pinned Playwright MCP server, signs in with the trusted checkpoint (automated sign-in is mandatory; no person is waited for) and stops the server. The profile lock stays held until the agent has finished.
3. `runPlannerAgent` (`core/execute/plannerAgent.ts`) builds a run workspace under `pipeline_artifacts/.planner-agent/<attempt>/` (inside the repository so the generated config resolves `@playwright/test`; removed afterwards, success or failure). It holds `input/` (story, approved cases, execution story, test data, `plan-skeleton.md`, the data guardrail), a copy of the agent definition (its SHA-256 is recorded), a generated `playwright.config.ts` and `tests/seed.spec.ts`, and an empty `specs/`.
4. One `claude` process runs with `--agent`, `--strict-mcp-config` and a config naming only `playwright-test` (`node <repo>/node_modules/@playwright/test/cli.js run-test-mcp-server -c <generated config>`, no shell). The hook guard decides every tool call.
5. The agent writes `specs/plan.md`. `checkAgentPlan` (`execute/playwrightPlan.ts`) normalizes and validates it; only then does `completePlan` store it with its hash.

## 4. Enforced by code versus enforced by the prompt

| Requirement | Technically enforced | Prompt only |
| --- | --- | --- |
| Navigation limited to the approved Devtest application and its identity provider | Generated seed: a context route aborts every top-level navigation to another host. Hook: `browser_navigate` only to https on an approved host (no credentials in the URL); `browser_tabs` only list and select. | Staying on the pages the cases need |
| Scope: the selected story and its approved cases | The agent receives only the run workspace. The MCP config has no ADO server and `--strict-mcp-config` removes claude.ai connectors. Read and Glob/Grep are confined to the workspace; Write and Edit only to `specs/plan.md`. | Not exploring unrelated modules |
| Supplied or approved data only | Hook: `browser_type` only if the text equals (by SHA-256) a supplied value; never into a credential or secret field; never with submit; only navigation keys are pressable (never Enter). The policy holds hashes, not values. | Not inventing steps, rules or expected results |
| Credentials and secrets protected | The agent never gets credentials: the trusted checkpoint signs in beforehand. Child environment is the `planner-agent` allowlist (deny by default; no ADO, SSO, API or reviewer variables). Guard policy is outside the workspace and unreadable to the agent. Logs record tool names and reasons, never arguments. | Not asking for secrets |
| Save and workflow actions only when a case requires them | Nothing technical. The guard allows Save-like clicks. | Save only when the approved case requires it, on the supplied record, and say so in the plan |
| No destructive or unrelated actions | Hook heuristic: clicks, selects and typing into controls whose description matches delete, remove, discard, archive, bulk, deactivate, configuration, settings, administration, permissions, roles, payment words are refused. Screenshots, console, network, scripting, uploads, drag, dialogs, close and form filling are never exposed. | The rest (the heuristic reads the control's name, not its effect; a differently named control is not caught) |
| Every case reported | The backend refuses a plan that lacks an approved case, repeats one, adds one, has no valid outcome, or gives no reason for a non-Planned case. | Choosing the outcome |
| Compatibility with the existing parser | The backend rewrites the status lines and parses the result with `parsePlanCases`; original expected-result IDs must be unchanged. | Writing from the skeleton |

**Honest limit.** The gateway's data-ownership rule (writes only on records whose own context shows an exact supplied identifier) does **not** apply here. Save and destructive-action control is the prompt plus a keyword heuristic. That is weaker than the gateway path, and it is the accepted trade-off of this design.

## 5. Plan format and outcomes

The agent starts from `input/plan-skeleton.md`, which carries the original text of every approved case. Each case has a `## Scenario N: TC-nnn <title>` section (the heading the Generator and Run read), a `- Scenario number: <group>.<n>` label (for example `1.1`), `- Outcome:` and `- Outcome reason:`.

Outcomes: **Planned**; **Skipped** (with a reason); **Unresolved** (with the missing information). The existing parser knows only planned and skipped, so for any non-Planned case the backend writes the exact line the parser reads (`- Status: Skipped — required test data unavailable`) and `- Skip reason: <Outcome>: <reason>`, so an Unresolved case is excluded from generation like a skipped one and its reason says Unresolved. The backend also sets the ADO test case ID itself, forces a case whose required test data is unavailable (a story item listed for the case without a supplied value) to Skipped even if the agent said Planned, and appends its own `## Case coverage` table. If no case is Planned, Save Plan fails with `no-executable-cases` and saves nothing.

## 6. Authentication and browser configuration

- Edge only (`channel: 'msedge'`; no fallback), the environment's dedicated persistent profile, headless as configured.
- The seed opens that profile with `launchPersistentContext` and the generated route filter. Nothing secret is in the seed: a profile path, host names and a start address.
- Credentials are typed only by the trusted checkpoint, as in the other Playwright workflow stages. MFA is never automated; a blocked or timed-out sign-in makes the attempt Blocked and the agent is never started.

## 7. Files

Created: `core/execute/plannerAgent.ts`, `plannerAgentSeed.ts`, `plannerAgentGuard.mjs` (the hook, a plain Node executable beside its module), `core/__tests__/plannerAgent.test.ts`, `plannerAgentGuard.test.ts`.
Modified: `core/runtime/claude.ts` (`planner-agent` tool profile, `--agent`), `core/runtime/childEnv.ts` (profile allowlist and guard handoff names `GK_PLANNER_GUARD_POLICY`, `GK_PLANNER_GUARD_SHA256`), `core/runtime/session.ts` (stage `PlannerAgent`), `core/execute/service.ts` (`withSignedInProfile`), `core/execute/playwrightPlan.ts` (`renderPlanSkeleton`, `checkAgentPlan`, the agent branch of `savePlan`), `core/server/app.ts` (the `plannerAgent` dependency), `core/server/main.ts`, `src/gatekeeper/env.ts`, `.env.example`, `.claude/agents/playwright-test-planner.md` (rewritten for this role), and the tests `__tests__/baseline.test.ts`, `runtime.test.ts`, `env.test.ts`.

## 8. Validation

All offline: fake Claude process results, no browser, no ADO, no network. `tsc` clean. `gatekeeper:core:test` 1335/1335, `ado:test` 75/75, `gatekeeper:test` 280 of 283. The three failures predate this work and are unrelated: the doctor "reports the selected project from the validated registry…", "the SM1 profile reproduces the historical policy records exactly", and "the generic skills carry no SM1 business text…". The guard is tested as a real subprocess. `baseline.test.ts` pins the tool set, the call budget and key guard decisions; a deliberate change must update it knowingly.

## 9. Not verified (needs a live run, which needs owner authorization)

- That `--agent` applies the agent file's `tools:` list and `model: haiku` together with `--tools`, `--allowedTools` and `--permission-mode dontAsk`. The backend passes `--model` as well; which one wins is unknown.
- That `planner_setup_page` drives a persistent Edge context from the generated seed fixture (it expects the seed test to pause), and that a context route set in the seed covers popups.
- That the signed-in session persists after the sign-in server stops and the profile is reopened by the seed.
- That Claude resolves the agent from the copy in the run workspace, and that the hook matcher sees the `mcp__playwright-test__*` names.
- That the Playwright test MCP server starts through the generated config on a clean machine.
- The hook's keyword heuristic against the real application's control names.

## 10. Rules and restrictions

- Never add a second agent, a subagent, an orchestrator, a Generator or Healer integration, or route this session through the gateway without a new owner decision.
- Never widen the hook, the tool list, the withheld tools, the navigation hosts, the typed-value rule, the file confinement or the `planner-agent` environment allowlist without an explicit owner decision.
- Never pass credentials, the PAT, SSO values or reviewer lists to the agent, in a prompt, file, argument or environment variable.
- Never enable `GATEKEEPER_PLANNER_AGENT` on a person's behalf, and never start a live run without the owner's explicit authorization.
- Agents must not run the planner against Devtest as a test of this record.

## 11. Proposals (not built, not approved)

- Remove the duplicated sign-in steps between `discover` and `withSignedInProfile`.
- A V2 line in the Execute screen showing "planned N, skipped or unresolved M" (it needs `Execute.tsx`).
- `docs/gatekeeper/EXECUTE_PLAYWRIGHT.md` has no mention of this path yet.
- A short, authorized, harmless live check of `--agent` before the first real Save Plan.
