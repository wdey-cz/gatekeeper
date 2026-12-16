# SM1 project knowledge (Milestone R.4)

Descriptive knowledge that the Gatekeeper backend passes to SM1 sessions as data. It never grants tools, permissions or data access; the trusted policy (`src/projects/sm1/policy.ts`) and the runtime guards do that.

| Source | Authoritative for | Used by |
|---|---|---|
| `analysis.md` | SM1 products, field names, suite and test data conventions | analysis, test design and review sessions (`PROJECT_CONTEXT`); V2 Execute sessions (`PROJECT_KNOWLEDGE`) |
| `playwright.md` | Verified browser observations: Milestones 4A (Devtest discovery) and 4B.2 | V1 guided execution planning (`PLAYWRIGHT_REFERENCE`); V2 Execute sessions (`PROJECT_KNOWLEDGE`) |
| `orion-discovery.md` | Living Orion knowledge: navigation, data flow, upstream and downstream dependencies, testing mechanisms, each entry with a verification status | V2 Execute sessions (`PROJECT_KNOWLEDGE`) |
| `../project.json` `applications[].knowledge` | Structured application knowledge: landing route, views with synthetic person-level content, unsafe controls, observations | execution planning and execution (`APPLICATION_KNOWLEDGE`) |

- V2 Execute sessions are: Create Execution Story, the story run, Save Plan (planner), Execute (Playwright generator), and the run-level Playwright planner and generator. They receive every `knowledge.execution` file, then every `knowledge.analysis` file (`src/gatekeeper/core/execute/projectKnowledge.ts`), each verified against the hash recorded when the Workspace loaded the project. An execution story (`story_context.json`) or run-level plan (`state.json`) records those hashes; after a file changes (and the Workspace restarts), it is stale and is made again. Stories and plans made before this have no record and are not stale for knowledge.
- V1 guided execution planning reads only the first `knowledge.execution` file (`playwright.md`).
- `playwright.md` is the Milestone 4A report moved here byte for byte (same SHA-256), so V1 planning inputs are unchanged. `docs/playwright.md` is now only an entry point to it. Edit only this copy.
- `orion-discovery.md` was recorded in the owner-authorized Orion discovery of 2026-12-11 (copied unchanged from `wdey-preserve`). Some of its wording refers to data policy 3, which is not on this branch; the gateway rules of this branch apply. Update its status labels and discovery history in the same change as a finding.
- Status of the observations: Devtest observations were verified live in Milestone 4A. QAstage is **not** live-verified. Statements marked as expectations or analogies in `playwright.md` remain hypotheses. For the 4B.2 section, rely on the verification statements in that section itself.
- Feature files are never read for knowledge: they can contain credentials.
