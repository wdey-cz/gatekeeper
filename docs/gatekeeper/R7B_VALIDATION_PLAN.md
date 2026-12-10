# R.7B Post-Productization Validation Plan

**Status:** plan only. No live operation is authorized by this document or by R.7A. Product label remains **Gatekeeper v0.1.0 Engineering Preview** until separately reviewed.

## Objective

Establish whether the productized architecture can safely complete owner-approved, narrowly scoped live checks without changing historical artifacts or causing unapproved external writes. Use the existing trusted SM1 project policy. Do not add a demo mode, runtime project registration, or in-process project switching.

## Entry gates

Before any live check:

1. The owner explicitly approves the target, environment, identity, data classification, action scope, and time window. A story ID alone is not authorization.
2. The owner confirms that the selected story and every reachable attachment/comment are approved for the connector and model. Stop if the data is sensitive, patient-like, or not confirmed synthetic/approved.
3. Use only the registered `sm1` project, its reviewed trusted policy, and the exact approved Devtest host/routes. Do not infer that QAstage is synthetic or approved.
4. Confirm the application owner, ADO organization/project/plan, reviewer authority, Edge profile, and rollback/contact procedure. The agent must not inspect `.env`, extract credentials, or print secret values.
5. Review the R.7A report, current policy fingerprints, local test results, and artifact compatibility report. Resolve unexplained warnings or drift before proceeding.
6. Preserve an owner-approved baseline of historical artifacts. Use a separate, explicitly approved validation artifact root for any new test records; do not reuse, repair, reassess, or overwrite historical plans/publications.

## Ordered validation phases

### 1. Local preflight

- Run typecheck, all five local test suites, `gatekeeper doctor --json`, and `gatekeeper doctor --artifacts --snapshot --json`.
- Confirm project `sm1`, expected policy/configuration presence, zero doctor errors, and a passing historical-artifact report.
- Record snapshot format version, entry counts, and digest. Do not treat different snapshot formats or serializations as comparable.
- Confirm no unexpected local artifact or configuration changes before continuing.

### 2. Read-only connector check

- Use only an owner-selected story approved for live retrieval.
- Validate the minimum required ADO reads and relationship handling. Do not download or expose unapproved attachment contents.
- Verify that the runtime receives only its declared tools and allowlisted environment; confirm no ADO write tools are available to a read-only session.
- Stop after any unexpected field, attachment, permission, scope, project, or tool result.

### 3. Read-only browser check

- Use only the trusted browser-check capability against the exact approved Devtest host and routes, with Microsoft Edge and the approved profile.
- Confirm the target is synthetic and approved immediately before navigation. Never broaden scope based on page content.
- No writes, destructive interactions, submissions, or execution-plan actions are allowed in this phase.
- Do not use QAstage unless its data policy and exact target are separately reviewed and approved.

### 4. Controlled workflow validation

- If separately approved, use an isolated artifact root and one explicitly approved synthetic story.
- Exercise analysis, generation, independent review, Workspace project binding, and local result inspection while keeping external writes disabled.
- Have a human review each generated plan and approval. The agent must not approve on a person's behalf.
- Compare the isolated artifact snapshot before/after and account for every expected change.

### 5. Optional write pilot — separate authorization required

This phase is **not implied** by approval for read-only checks. Require a second, explicit owner authorization naming each exact write target and operation.

- Use a designated sandbox plan only; never production plans or the historical approved-but-unapplied publication `4c4fbd`.
- Require a fresh dry-run, plan hash, authorized human approval, `--apply`, and the repository's write gate. Confirm the exact operation limit and rollback/compensation path.
- Do not publish execution outcomes to ADO; that capability is not implemented.
- Stop immediately on a mismatch, partial/unexpected write, or any result outside the approved plan. Preserve logs and report the incomplete state; do not retry or repair automatically.

### 6. Optional execution pilot — separate authorization required

- Require separate owner authorization for one reviewed and human-approved execution plan, exact synthetic environment, cases, browser scope, and time window.
- Use only the guarded Edge execution engine and approved synthetic data. Do not run generic discovery or expand scope through browser content.
- Keep all results local. No ADO outcome publication is implemented or authorized.
- Preserve evidence only in the approved local location and verify the snapshot delta.

## Stop conditions

Stop and report, without fallback or retry, on: missing approval or data-classification evidence; host, route, project, identity, browser, policy or fingerprint mismatch; unexpected external tool; any attempted unapproved write; integrity failure; unexplained warning; artifact changes outside the isolated target; loss of containment; partial operation; or any indication of non-synthetic/sensitive data.

## Completion evidence

The R.7B report should identify the exact authorized scope, environment and data classification; commands and versions; pre/post policy fingerprints and same-format snapshot digests; test and doctor results; every external operation and local write; human approvals; deviations and stop events; and remaining gaps. It must distinguish read-only validation from optional write/execution pilots. Do not claim production readiness solely from passing tests or a sandbox pilot.
