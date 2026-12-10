# SM1 project knowledge (Milestone R.4)

Descriptive knowledge that the Gatekeeper backend passes to SM1 sessions as data. It never grants tools, permissions or data access; the trusted policy (`src/projects/sm1/policy.ts`) and the runtime guards do that.

| Source | Authoritative for | Used by |
|---|---|---|
| `analysis.md` | SM1 products, field names, suite and test data conventions | analysis, test design and review sessions (`PROJECT_CONTEXT`) |
| `playwright.md` | Verified browser observations: Milestones 4A (Devtest discovery) and 4B.2 | execution planning (`PLAYWRIGHT_REFERENCE`) |
| `../project.json` `applications[].knowledge` | Structured application knowledge: landing route, views with synthetic person-level content, unsafe controls, observations | execution planning and execution (`APPLICATION_KNOWLEDGE`) |

- `playwright.md` is the Milestone 4A report moved here byte for byte (same SHA-256), so planning inputs are unchanged. `docs/playwright.md` is now only an entry point to it. Edit only this copy.
- Status of the observations: Devtest observations were verified live in Milestone 4A. QAstage is **not** live-verified. Statements marked as expectations or analogies in `playwright.md` remain hypotheses. For the 4B.2 section, rely on the verification statements in that section itself.
- Feature files are never read for knowledge: they can contain credentials.
