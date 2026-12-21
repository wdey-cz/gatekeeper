# Cozeva onboarding checklist

Cozeva is registered (P.3, owner decisions D1, D2, Q2, Q3, Q4 and Q5 of 2026-12-19). Analysis, generation, review and publication work
now; functional execution stays refused until the items below are supplied. Every open item is also marked `TODO(onboarding)` where it
lives (search the repository for `TODO(onboarding)`); `gatekeeper doctor` and the Workspace Settings area show what is still missing.

**Known (Q3):** application `cozeva-web`, "Cozeva", a web application; Devtest host `test.cozeva.com`; QAstage host `stage.cozeva.com`.
The hosts are recorded here and in `src/projects/cozeva/policy.ts`; they authorize nothing until the environments below are complete.

| # | Item | Where | Status | Decides |
|---|---|---|---|---|
| 1 | Route prefix (first path segment) of the application on both hosts, and its landing page | `src/projects/cozeva/policy.ts` `environments.*.appPrefixes`; `project.json` `landingPath` | TODO(onboarding) | Owner |
| 2 | Sign-in (identity provider) host(s) | `src/projects/cozeva/policy.ts` `environments.*.identityProviderHosts` | TODO(onboarding) | Owner |
| 3 | Owner's synthetic-data statement for Devtest and QAstage | `src/projects/cozeva/policy.ts` `dataPolicy` | TODO(onboarding) | Owner |
| 4 | Execution environments in the profile, once 1 to 3 are known (`devtest`, `qastage`) | `project.json` `environments`; policy `environments`, `environmentChoices` (selectable) | TODO(onboarding) | Reviewed code |
| 5 | Application URL setting names and team values (for example `DEVTEST_COZEVA`, `QASTAGE_COZEVA`) | `project.json` `urlSettings`; launcher team settings (P.4) | TODO(onboarding) | Owner |
| 6 | Product mapping: the value(s) of the work item product field that identify the application | `project.json` `productAliases` (empty) | TODO(onboarding) | Owner |
| 7 | Confirm the ADO field reference names (`Custom.Product`, `Custom.FunctionalArea`, `Custom.TestCaseCategory`, taken from the shared Vatica process) | `project.json` `workItems.fields`, `testManagement.fields` | TODO(onboarding) | Owner |
| 8 | Analysis knowledge | `knowledge/analysis.md` | TODO(onboarding) | QA |
| 9 | Execution knowledge | `knowledge/execution.md` | TODO(onboarding) | QA, after discovery |

Azure DevOps needs nothing here: Cozeva uses the shared `ADO_ORG` / `ADO_PROJECTS` (Vatica; Portfolio, Sandbox; Portfolio is the default)
and the personal `ADO_PAT` / `ADO_ALLOW_WRITES`. An override (`workItems.settings`) is possible but not needed.
