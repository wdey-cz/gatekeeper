# Copilot Instructions — Playwright + Cucumber Test Automation

> For the Gatekeeper framework (the multi-product QA agent, its Workspace and pipelines), read
> [AGENT_GUIDE.md](../AGENT_GUIDE.md) and [AGENTS.md](../AGENTS.md) first. This file covers the original Playwright + Cucumber suite.

This repository is a BDD test automation suite using Playwright, Cucumber.js,
and TypeScript for multiple applications:

- compass
- orion
- well365
- pegasus

Follow these instructions exactly when analyzing, creating, refactoring, or
maintaining test automation.

## Highest-priority engineering contract

The primary objective is to keep this codebase small, reusable, consistent,
and easy to maintain.

Reusing the existing framework is more important than generating new code.

All browser-based test-flow code MUST follow this dependency path:

Cucumber step definition
→ page-object method
→ existing Actions helper method
→ Playwright

The shared Actions class at:

`src/support/helpers/actions.ts`

is the only approved gateway for browser interactions used by test workflows.

If any other instruction conflicts with this contract, this section takes
precedence.

## Approved direct Playwright usage

Direct Playwright browser operations are permitted only in these locations:

1. `src/support/helpers/actions.ts`
   - Browser interactions
   - Navigation
   - Condition-based waits
   - UI-state retrieval
   - Locator-based assertions
   - Browser events needed by reusable actions

2. `src/support/hooks.ts`
   - Browser launch and close
   - Browser-context creation and close
   - Page creation and close
   - Failure screenshots, traces, videos, and other test evidence
   - Scenario-level lifecycle operations

3. `src/pages/**`
   - Locator construction and locator composition only
   - Passing locators to `this.actions`

Page-object files MUST NOT perform native Playwright browser operations.

Step-definition files MUST NOT perform native Playwright browser operations.

The Playwright MCP server may interact with the application during AI-assisted
test discovery. MCP interaction is not part of committed test execution.

## Repository architecture

```text
src/features/{app}/*.feature
  Gherkin feature files discovered and executed by Cucumber.

src/steps/**/*Steps.ts
  Cucumber step definitions grouped by application or business domain.

src/pages/{app}/{Name}Page.ts
  Page Object Model classes for screens or reusable UI components.

src/support/world.ts
  Custom Cucumber World: PlaywrightWorld.

src/support/hooks.ts
  Cucumber Before, After, BeforeAll, and AfterAll lifecycle hooks.

src/support/helpers/actions.ts
  The only shared wrapper around Playwright browser operations.

src/utils/
  Report generation, test-runner utilities, and integration utilities.

src/utils/ado/
  Azure DevOps Test Plan import utilities.
