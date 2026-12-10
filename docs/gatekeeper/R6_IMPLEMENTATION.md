# Milestone R.6: one project-bound Workspace

## Outcome

The Workspace now runs against one validated `ProjectContext` for the process lifetime. The real registry remains SM1-only; the `sandbox` profile is used only by synthetic server and UI tests. No runtime registration, in-process switching, UI project switcher, or R.7 work was added.

## Binding and behavior

- The launcher resolves `--project` against the real project registry. Unknown IDs are usage errors and never fall back to SM1. The validated context is passed into Workspace startup and configuration; `createApp` rejects a project object that differs from the one in its loaded config.
- API clients may identify the project with `x-gatekeeper-project`; EventSource uses `?project=`. Omitting either identity remains compatible and uses the server context. A mismatch returns `409 project-mismatch`. This identity is not authentication; existing session, CSRF, Host, and Origin checks remain in force.
- A `JobManager` is created with the trusted project ID. Job metadata, listing, lookup, cancellation, and progress subscriptions remain scoped to that ID; request bodies and model output cannot select it.
- The settings response is a safe projection: registered identities, application labels, environment restrictions and live-validation status, browser requirements, capabilities, policy versions, and configuration-presence booleans. It does not expose application URL values, raw settings, the serialized context, credentials, reviewer data, or guard contents.
- Backend routes enforce the selected project's declared capabilities. The UI also disables unsupported capabilities and renders application, environment, browser, and project information from the response rather than SM1-specific display fields.
- Generic framework consumers use `GatekeeperConfig`, `GatekeeperCliDeps`, `runGatekeeperCli`, and `frameworkEnvSources`. Deprecated SM1-named exports remain compatibility aliases. Historical `src/sm1/` entry points and frozen identifiers remain unchanged.

## Tests and operational boundaries

The sandbox is not in the production registry. Server tests use synthetic profiles, fake integrations, and temporary artifact roots; UI tests use loopback and headless Chromium. Coverage includes project identity mismatch, capability denial, safe metadata, same story/run IDs under isolated project roots, and sandbox capability UI/API behavior.

Validation completed:

| Check | Result |
|---|---:|
| `npm.cmd run typecheck` | Pass |
| `npm.cmd run gatekeeper:test` | 242 passed, 0 failed |
| `npm.cmd run gatekeeper:core:test` | 219 passed, 0 failed |
| `npm.cmd run ado:test` | 35 passed, 0 failed |
| `npm.cmd run gatekeeper:ui:test` | 13 passed |
| `gatekeeper.cmd doctor --artifacts` | PASS; 1,655 checks, 100 PASS / 31 INFO / 0 WARNING / 0 FAIL; 0 external operations and 0 local writes |
| Workspace startup/shutdown smoke | Passed for SM1 on loopback; the shutdown handler closed the listener |

The launcher and project tests cover case-insensitive SM1 selection and unknown-project rejection without fallback. No live Claude, Azure DevOps, application browser, or external write was used. Port 5174 was already occupied, so the local smoke test used the next available port (5175) and did not interact with the existing listener.

One pre-existing sandbox browser-config test still asserted the old `orion` application key. It now asserts the synthetic project's `catalog` key, matching that fixture's application map.

## Artifact and policy comparison

The pre-R.6 handoff snapshot recorded 234 files, 82 child directories plus the artifact root (317 entries in that capture's convention), with digest `d2a765d84993861a0772f307f925b0e6c8b51a3302583f9fe4ec4929cf2f432a`. The final read-only inventory has 234 files, 82 child directories, and no links (316 entries excluding the root; 317 including it). A fresh post-change snapshot, hashing sorted relative paths, entry kinds, sizes, modification times, and file contents (root excluded), has digest `730438e7977f8e9edb06f0a583c1565018ffb696c0ef0cf821fad4bcc83eb946`; this matches the same snapshot taken before the full regression and startup checks, so those checks did not change the tree. The handoff digest used a different custom serialization and its per-entry capture is unavailable, so digest equality to that baseline is not claimed. The R.6 tests use isolated temporary roots, and the final artifact inspector reports no local writes. Historical artifact contents and lifecycle state were not intentionally changed.

The following values were recomputed after implementation using SHA-256 of `JSON.stringify(value)` (or raw profile bytes) and match the pre-R.6 fingerprints:

| Value | Before and after |
|---|---|
| `SYNTHETIC_ENVIRONMENTS` | `5b29a76b1941f30f0ef61c6ca2fffbd31c8a8cfdda03a185a99377220162d593` |
| `DATA_POLICY` | `a239b27f0f3a9e13e256a9d2d65a322174e9c0bd3ccac8f6202d03e9278df285` |
| `APPLICATIONS` | `17deb03f402fd63be634d6dc2959d9a19bf9401b2de9a593e7f53417966c76b3` |
| `SM1_POLICY` | `5d4fd3f6d905693018286138ac76b5358e2e710e88d43ffded6d21578425afdf` |
| `projects/sm1/project.json` | `bd2b75b92b6b065ba52674671a70a54f713979e060f5cb2b2d4d03d86f4d0b11` |

`DATA_POLICY_VERSION` remains `2`. The read-only artifact inspection still reports publication `4c4fbd` as approved but unapplied and the two historical execution plans as requiring data-policy reassessment. No publication, plan, approval, or historical provenance was repaired, reassessed, rewritten, or invalidated.

R.6 is complete. Stop here; R.7 and later remain unstarted.
