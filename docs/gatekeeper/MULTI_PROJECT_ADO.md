# Several Azure DevOps projects in one Workspace

Owner-approved on 2026-12-11. Mock-tested only: no live Azure DevOps request was made and `.env` was not read or changed.

> **Superseded in part (2026-12-11).** Test plans are no longer configured: `ADO_PROJECTS` is now a plain comma-separated list of enabled projects, and the plan and parent suite are chosen per run at publication time (see `docs/gatekeeper/ADO_TARGET_SELECTION.md`). Where this record describes `ADO_PLAN_IDS`, `ADO_PLAN_NAMES`, per-project plan validation or the plan configuration, read it as history: those settings are ignored with a warning by the Workspace and the `gatekeeper` commands and are read only by the standalone `ado:*` utility. The rules about which project a story belongs to, isolation and the project boundaries still apply.

## What changed

Several projects are configured with `ADO_PROJECTS` and two JSON dictionaries (see Configuration). Each story is bound to exactly one of them, and every service that touches Azure DevOps works on that project's own plan. One configured project (the single-project keys) behaves exactly as before.

### Configuration

Dictionary form (one or several projects):

```
ADO_ORG=ExampleOrg
ADO_PROJECTS=ProjectA,ProjectB
ADO_PLAN_IDS={"ProjectA":"1111","ProjectB":"2222"}
ADO_PLAN_NAMES={"ProjectA":"Plan name A","ProjectB":"Plan name B"}
```

- `ADO_PLAN_IDS` and `ADO_PLAN_NAMES` are flat JSON objects keyed by project. Plan IDs may be strings or integers. Each project is paired with its plan by name, matched case-insensitively, never by position. Plan names may contain commas and colons.
- Refused with a message that names the variable and never echoes its value: invalid JSON, a value that is not an object, a non-integer plan ID, a non-string plan name, a project in `ADO_PROJECTS` without an entry in either object, an entry for a project that is not listed, a project listed twice (also with different capitalization, and as a repeated identical JSON key, which `JSON.parse` alone would silently collapse), an empty project name, and a missing variable.
- Single-project form: `ADO_PROJECT`, `ADO_PLAN_ID` and `ADO_PLAN_NAME` are read literally, exactly as before. Setting both forms is a configuration error (neither is chosen), and a comma in `ADO_PROJECT` is refused with a pointer to the dictionary form. The earlier `Project:Value` comma form of the first multi-project stage was replaced by the dictionaries and is no longer accepted.
- `ADO_PROJECTS` lists the **enabled** projects and only those. A project that is not listed (for example `Portfolio` when only `Sandbox` is listed) needs no plan mapping and is never asked for; its stories are refused with a message that says only enabled projects are accepted, and a mapping for it in either dictionary is refused. A single enabled project works alone: it is used directly, with no selection, like the single-project keys. Because the list is explicit, the dictionary form (even with one project) also enforces the project boundaries below: a run recorded for a project that is not enabled is refused when it is loaded, and an analysis whose root story reports another project is refused before anything is written. The single-project keys keep their previous, unenforced behavior.
- The organization, the PAT and `ADO_ALLOW_WRITES` are shared. Writes still need `ADO_ALLOW_WRITES=true`, `--apply` and the existing approvals.
- In `.env`, wrap a JSON value in single quotes if it contains a `#`. I believe Azure DevOps does not allow a comma or a colon in a project name; that is not verified here, and `ADO_PROJECTS` is split at commas.

### Which project a story belongs to

`core/adoTargets.ts` is the only resolver.

1. **Evidence:** the `inputProject` recorded in the story's stored run manifests (existing field, written by every analysis and generation run; no second field was added).
2. **Selection:** the project of a story URL, or the Workspace's `x-gatekeeper-ado-project` header (a selection, not authentication; session, CSRF, Host and Origin checks are unchanged).

| Evidence | Selection | Result |
| --- | --- | --- |
| one project | none | that project |
| one project | same | that project |
| one project | different | 409 `ado-project-mismatch` |
| none recorded | one project | that project (explicit selection) |
| none recorded | none | 409 `ado-project-required` |
| runs disagree | any | 409 `ado-project-ambiguous` |
| unconfigured project | any | 409 `ado-project-unconfigured` |

- A bare story ID never creates a run when several projects are configured; the full URL is required. A bare ID is accepted for commands on existing local runs only when the evidence settles the project.
- Historical runs are never assigned to the first configured project. A run whose manifest records no project needs an explicit selection. Nothing is re-tagged or rewritten.

### Isolation

- With several projects `GatekeeperConfig.target` is a non-enumerable property that throws when read, so no code path can silently use "the first project". A story's configuration comes from `configForStory` (CLI and services) or `configForTarget` (Workspace), which return a copy whose `target` and `targets` name only that project.
- The Workspace (`core/server/app.ts`) builds one set of routes per project, each with its own configuration, REST client, test management service, planner and review services, and one project-neutral set (session, settings, story resolution, story and job lists). A request is dispatched by the story it names. The job queue is the only shared service, so one Claude job at a time still holds.
- `/ado/hierarchy` and `/settings` take the selection header; with several projects, `/ado/hierarchy` without one is refused.

### Plan validation, boundaries and publication identity

- Each project's plan is verified by the existing check (plan ID resolves to exactly the configured name). It runs on every use, unchanged.
- **Analysis boundary:** a root story that reports a project other than the run's project stops the analysis before anything is written (`rootProjectProblem` in `core/analyze.ts`), so a mislabelled run cannot become false evidence. It relies on the `System.TeamProject` value that harvest already reads; a story that does not report it cannot be checked.
- **Run-loading boundary:** `WorkspaceService.loadRun` refuses a run recorded for another project. Both checks apply when ADO_PROJECTS is used (one project or several), not with the single-project keys.
- **Publication identity is unchanged.** The SM1 key and marker (`sm1-<story>-<hash12>`) do not contain the ADO project. They remain collision-free because Azure DevOps work item IDs are unique within an organization and every run is bound to one project. The marker reconciliation query already filters on the project. Namespaced identities of other Gatekeeper projects already contain the ADO project and plan.

### Not changed

Hashes, approvals, audit chains, registry, the publication and result-publication write gates, the PAT handling, the child-environment allowlist, the manifest schema and every historical artifact.

## Files

Created: `src/gatekeeper/core/adoTargets.ts`, `src/gatekeeper/core/__tests__/multiProject.test.ts`, `src/utils/ado/__tests__/multiProject.test.ts`, this record.

Modified: `src/utils/ado/testManagementConfig.ts`, `src/gatekeeper/core/config.ts`, `core/input.ts`, `core/server/app.ts`, `core/analyze.ts`, `core/publish/workspace.ts`, `core/cli.ts`, `core/publish/cli.ts`, `core/execution/cli.ts`, `src/gatekeeper/report.ts`, `results.ts`, `doctor.ts`, `ui/src/api.ts`, `ui/src/App.tsx`, `.env.example`, `AGENTS.md`, `core/server/__tests__/server.test.ts`, `ui/e2e/workspace.spec.ts`.

## Limitations

- The `ado:*` utility stays single-project and refuses several (a clear configuration error); it has no project flag.
- `importTestCases.ts` still reads the single-project variables directly and does not know the dictionary form.
- Story-input messages and the Settings label still say `ADO_PROJECT` when several projects are configured.
- The UI sends the selection header from the story that is open; the multi-project UI path is covered by server tests, not by a browser test (the fixture server is single-project).
- `ADO_STORY` must be a full URL when several projects are configured.
- Nothing here was verified against live Azure DevOps.
