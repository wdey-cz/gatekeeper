# Plan and suite chosen at publication time

Owner-approved on 2026-12-11 and delivered in six stages. Mock-tested only: no live Azure DevOps request was made, `.env` was not read or changed, and `ADO_ALLOW_WRITES` was not touched. Not live-verified.

## Why

Test plan IDs and names used to be environment settings (`ADO_PLAN_ID`, `ADO_PLAN_NAME`, and per project `ADO_PLAN_IDS` / `ADO_PLAN_NAMES`). The owner decided that the plan and the parent suite belong to the person publishing a run, not to configuration. `ADO_PROJECTS` is now only the list of enabled projects.

## Behaviour

1. **Selection.** For a run, the person enters a Test Plan ID and a static Test Suite ID in the Publish tab (preview, then confirm). Gatekeeper reads the plan and the suite from Azure DevOps (read-only). The person types the real plan name back. The suite must be static and belong to that plan, organization and project. A strict authorized reviewer (`SM1_AUTHORIZED_REVIEWERS`) is required.
2. **Parent suite.** The selected suite is the parent. The story-specific suite is still created beneath it through the existing approval flow (suite creation, extend and linking approvals unchanged).
3. **No plan for analysis and generation.** Analysis, generation and validation need no plan. Plan-dependent existing-coverage search is skipped, `suiteCandidates` stays empty, and the analyze skills tell the session not to call any `testplan` action unless a plan is named.
4. **Typed confirmation.** The plan name is typed at selection. The selected suite ID is typed again at publication apply (`confirmSuiteId`; console `--confirm-suite`, required for `--apply`, otherwise exit 64).
5. **Everything downstream uses the run's selection**, with no silent fallback to environment plans.

## The `ado-target/` record

`<artifactRoot>/<story>/<run>/ado-target/` is a canonical, integrity-protected artifact owned by `core/publish/adoTarget.ts` (`AdoTargetService`, the only reader and writer):

- `revisions/R0001.json, …`: write-once content (organization, project, plan ID and name, suite ID, name, path and type, root suite), with its content hash, who selected it and when.
- `current.json`: pointer to the current revision, with the content hash and the SHA-256 of the revision file.
- `audit.jsonl`: hash-chained audit, one entry per revision.

Reading verifies the pointer, the revision (schema, identity, content hash, file hash, earlier revisions) and the audit chain. Anything inconsistent is refused, never repaired. Changing the selection is a new revision with an expected revision check.

**Lock.** The selection cannot change once the run has registry entries or a publication with results. A historical run published before this feature may select only the plan its own registry entries record.

## Consumers

| Area | Behaviour |
| --- | --- |
| Publication preview, approve, apply | The configuration is bound with `bindPlan` from the verified selection. The preview and apply re-verify it live (drift is refused). The plan embeds `adoTarget` (revision, hash, plan, suite, path); a plan whose embedded selection differs from the current one is `stale`. Every write must lie inside the selected suite; an explicit suite or parent outside it is a blocker. Historical plans without `adoTarget` remain applyable if their suite is inside the selected suite. |
| Existing-suite resources | The person names the plan ID. The backend reads it live and read-only, binds its real name, and refuses suites of other plans. A pasted URL is still refused before any request. Editing or refreshing uses the plan recorded in the resource. |
| Result publication | The plan comes from the run's selection and is re-verified live before any read or write. A run without a selection is blocked. Mapping, gate and records are unchanged. |
| Reports | Unchanged: they already use the destinations recorded at publication time. |
| `doctor --artifacts` | Recognizes `ado-target/` read-only (artifact type `ado-target`). Corruption is FAIL; a run without the folder is not flagged. |

## Configuration

- `ADO_ORG` with `ADO_PROJECT` (one project) or `ADO_PROJECTS` (comma-separated enabled projects). Setting both is an error.
- `ADO_PLAN_ID`, `ADO_PLAN_NAME`, `ADO_PLAN_IDS` and `ADO_PLAN_NAMES` are ignored with a warning by the Workspace and the `gatekeeper` commands (`gatekeeper doctor` lists their names, never their values). They are never a fallback.
- The standalone `ado:*` utility and `importTestCases.ts` still read the legacy plan settings, because they work inside one fixed plan.

## Unchanged

Hashes, approvals, audit chains, the registry, publication identity and markers, the write gate (`ADO_ALLOW_WRITES`, `--apply`, approvals, read-back verification), PAT handling, the child-environment allowlist, and every historical artifact (none was rewritten or re-tagged).

## Fixed on the way

- `descendants()` in `core/publish/destination.ts` popped its work list inside `find`, which could skip suites; fixed in Stage 4.
- Stage 2's run check read the wrong manifest key; it now reads `gatekeeperProject`.

## Limitations and proposals (not built)

- No console command selects a destination; the console only reads a selection made in the Workspace. A `select` command would be a proposal.
- A run published before this feature and whose registry entries span several plans cannot select a destination.
- Plan-dependent existing-coverage search is skipped, so analysis no longer proposes existing suites on its own.
- Nothing was verified against live Azure DevOps. The live check of selection, publication and result publication needs the owner's own authorization.
