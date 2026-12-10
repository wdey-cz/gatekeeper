# R.7A Implementation and Qualification Report

**Product:** Gatekeeper v0.1.0 Engineering Preview  
**Milestone:** R.7A local qualification only  
**Date:** 2026-12-08  
**Decision:** local checks passed; no production-readiness or post-productization live-validation claim.

## Scope and boundaries

R.7A was limited to local qualification and one deterministic, read-only artifact snapshot diagnostic. No demo infrastructure or live workflow feature was added. No `.env` contents were inspected or changed; no Git operations, backups, live Claude reasoning sessions, Azure DevOps connections/writes, application browser sessions, publication changes, approval changes, or historical artifact repairs/reassessments were performed. Automated UI tests use their existing local synthetic fixtures only.

## Implementation

Added `gatekeeper doctor --artifacts --snapshot [--json]`:

- The snapshot utility checks the resolved artifact root with `lstat` before constructing `ReadOnlyTree`; a linked root is rejected.
- Format 1 records the trusted project ID, root-included flag, sorted forward-slash relative paths (`.` is the root), entry kinds, UTC modification times, regular-file sizes and SHA-256 hashes, counts, and an aggregate SHA-256 over deterministic JSON metadata.
- Symlinks and junctions are recorded and never traversed. File contents and absolute paths are not emitted. Snapshot data is printed only; no file is written.
- Snapshot scope is the full resolved artifact root, including when compatibility inspection is restricted to a story or run.
- `doctor --artifacts --json` without `--snapshot` retains its existing standalone report shape. With both flags, JSON is `{ "compatibility": ..., "snapshot": ... }`. `--snapshot` without `--artifacts` is a usage error.
- Focused tests cover deterministic output/hash, root inclusion, file-content non-disclosure, outside-targeting links, linked-root rejection, missing-root errors, CLI validation, response shape, and no artifact-tree mutation.

## Baseline and qualification evidence

Pre-edit baseline:

| Check | Result |
|---|---:|
| `npm.cmd run typecheck` | Pass |
| `npm.cmd run gatekeeper:test` | 242 passed, 0 failed |
| `npm.cmd run gatekeeper:core:test` | 219 passed, 0 failed |
| `npm.cmd run ado:test` | 35 passed, 0 failed |
| `npm.cmd run gatekeeper:ui:test` | 13 passed |
| `gatekeeper doctor --artifacts` | PASS; 1,655 checks, 100 PASS / 31 INFO / 0 WARNING / 0 FAIL; 0 external operations; 0 local writes |

The format-1 baseline was captured before the qualification sweep. The whole-tree report and every story-scoped report passed:

| Scope | Status | Checks | External operations | Local writes |
|---|---:|---:|---:|---:|
| All stories | PASS | 1,655 | 0 | 0 |
| Story 189489 | PASS | 212 | 0 | 0 |
| Story 203219 | PASS | 1,085 | 0 | 0 |
| Story 203334 | PASS | 358 | 0 | 0 |

Whole-tree historical inventory: 3 stories, 15 runs, 7 workspaces (70 cases, 47 case approvals), 15 publications, 2 registries, 2 execution plans, 0 attempts, 0 evidence items, 9 audit chains and 302 records. The status distribution remains 100 PASS, 31 INFO, 0 WARNING and 0 FAIL.

Canonical snapshot baseline:

| Format | Entries | Counts (directories / files / links / other) | Aggregate SHA-256 |
|---|---:|---:|---|
| 1 | 317 | 83 / 234 / 0 / 0 | `2388a44db8c5d615ea5eaf49990c4a282d0db5757a524521f1da33767c587c78` |

The root is included in the directory and entry counts. This digest uses the new format-1 serialization; it is not compared with the differently serialized R.6 digest.

## Architecture, security, configuration and compatibility

- R.4–R.6 architecture remains in place: SM1 is the only real project, `sandbox` is test-only, and Workspace processes remain bound to the validated startup project context.
- The security baseline, source ownership/legacy-shim rules, fake-runtime environment isolation, trusted policy/data policy, Edge-only browser restrictions, risk floors, and fail-closed guard subprocess tests remain covered by their existing suites.
- The configuration registry contains 39 canonical/legacy aliases. Existing tests verify alias coverage and loader compatibility, source/conflict behavior, provenance, redaction and security-relevant settings. No configuration values were reproduced.
- Legacy and unified CLI routes remain covered. Snapshot-related changes are opt-in and preserve the old artifact-doctor JSON shape.
- Existing security-policy fingerprints are exercised by the passing baseline tests and remain at the recorded R.6 values: `SYNTHETIC_ENVIRONMENTS` `5b29a76b1941f30f0ef61c6ca2fffbd31c8a8cfdda03a185a99377220162d593`; `DATA_POLICY` `a239b27f0f3a9e13e256a9d2d65a322174e9c0bd3ccac8f6202d03e9278df285`; `APPLICATIONS` `17deb03f402fd63be634d6dc2959d9a19bf9401b2de9a593e7f53417966c76b3`; `SM1_POLICY` `5d4fd3f6d905693018286138ac76b5358e2e710e88d43ffded6d21578425afdf`; and `projects/sm1/project.json` `bd2b75b92b6b065ba52674671a70a54f713979e060f5cb2b2d4d03d86f4d0b11`.

## Preserved historical state and limitations

The approved-but-unapplied publication `4c4fbd` remains unchanged. The two historical execution plans still require explicit data-policy reassessment; neither was reassessed. Publication guard logs are not hash-chained, namespaced publication keys receive format-only checks, and historical reviewer standing reflects the current allowlist. These are known limitations, not R.7A fixes.

Generic browser discovery, arbitrary project registration, in-process project switching, QAstage live validation, post-productization live connector checks, live functional execution, defect intelligence, ADO result publication, consolidated PDF reporting, and complete live workflow integration remain excluded, unverified, or unimplemented as detailed in [CAPABILITY_STATUS.md](./CAPABILITY_STATUS.md).

## Final validation

Final post-change results:

| Check | Result |
|---|---|
| `npm.cmd run typecheck` | Pass |
| `npm.cmd run gatekeeper:test` | 246 passed, 0 failed |
| `npm.cmd run gatekeeper:core:test` | 219 passed, 0 failed |
| `npm.cmd run ado:test` | 35 passed, 0 failed |
| `npm.cmd run gatekeeper:ui:test` | 13 passed |
| Post-qualification snapshot comparison | PASS; same 317 entries and aggregate SHA-256 as baseline |

Final whole-tree inspection remained PASS with 1,655 checks, 100 PASS / 31 INFO / 0 WARNING / 0 FAIL, 0 external operations and 0 local writes. The post-qualification snapshot digest was `2388a44db8c5d615ea5eaf49990c4a282d0db5757a524521f1da33767c587c78`, exactly matching the captured format-1 baseline.

R.7A stops here. R.7B remains a plan only; see [R7B_VALIDATION_PLAN.md](./R7B_VALIDATION_PLAN.md). No live integration, write pilot or functional execution is authorized by this report.
