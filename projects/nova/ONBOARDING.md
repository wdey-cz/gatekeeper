# Nova onboarding checklist

Nova is registered (P.3, owner decisions D1, D2, Q2, Q4 and Q5 of 2026-12-19). Analysis, generation, review and publication work now;
functional execution stays refused until the items below are supplied. Every open item is also marked `TODO(onboarding)` where it lives
(search the repository for `TODO(onboarding)`); `gatekeeper doctor` and the Workspace Settings area show what is still missing.

| # | Item | Where | Status | Decides |
|---|---|---|---|---|
| 1 | Real application definition (ID, display name; replaces the placeholder `nova-app` "Nova") | `project.json` `applications`, `src/projects/nova/policy.ts` `applications` | TODO(onboarding) | Owner |
| 2 | Product mapping: the value(s) of the work item product field that identify the application | `project.json` `productAliases` (empty) | TODO(onboarding) | Owner |
| 3 | Confirm the ADO field reference names (`Custom.Product`, `Custom.FunctionalArea`, `Custom.TestCaseCategory`, taken from the shared Vatica process) | `project.json` `workItems.fields`, `testManagement.fields` | TODO(onboarding) | Owner |
| 4 | Execution environments (for example Devtest, QAstage): exact hosts and route prefixes per application, sign-in (identity provider) hosts | `src/projects/nova/policy.ts` `environments`, `environmentChoices`; `project.json` `environments`, `urlSettings`, `landingPath` | TODO(onboarding) | Owner, reviewed code |
| 5 | Owner's synthetic-data statement for each execution environment | `src/projects/nova/policy.ts` `dataPolicy` | TODO(onboarding) | Owner |
| 6 | Application URL setting names and their team values (for example `DEVTEST_NOVA`) | `project.json` `urlSettings`; launcher team settings (P.4) | TODO(onboarding) | Owner |
| 7 | Analysis knowledge | `knowledge/analysis.md` | TODO(onboarding) | QA |
| 8 | Execution knowledge | `knowledge/execution.md` | TODO(onboarding) | QA, after discovery |

Azure DevOps needs nothing here: Nova uses the shared `ADO_ORG` / `ADO_PROJECTS` (Vatica; Portfolio, Sandbox; Portfolio is the default)
and the personal `ADO_PAT` / `ADO_ALLOW_WRITES`. An override (`workItems.settings`) is possible but not needed.
