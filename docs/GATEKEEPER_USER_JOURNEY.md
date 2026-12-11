# Gatekeeper user journey (QA engineer)

A beginner-friendly view of how a QA engineer uses the Gatekeeper Workspace, from opening a story to downloading the QA report. It shows what **you** do, what **Gatekeeper** does automatically, and where **you must approve or reject**.

It was checked against the Workspace tabs in `ui/src/tabs/` and the rules in `README.md` and `AGENTS.md`. It describes the experience, not the internal architecture.

## Legend

| Shape / colour | Meaning |
|---|---|
| Blue rectangle | An action **you** take |
| Green rectangle | An **automatic** Gatekeeper action |
| Yellow diamond | A **decision point**: you approve, reject or choose |
| Red rectangle | A problem and what to do about it |

## The journey

```mermaid
flowchart TD
  classDef user fill:#dbeafe,stroke:#2563eb,color:#111
  classDef auto fill:#dcfce7,stroke:#16a34a,color:#111
  classDef decide fill:#fef9c3,stroke:#ca8a04,color:#111
  classDef problem fill:#fee2e2,stroke:#dc2626,color:#111

  S1["1. Start the Workspace and open the sign-in link"]:::user
  S2["2. Enter an ADO story ID or URL and click Open story"]:::user
  S2a["Optional: add Test resources such as notes, an existing ADO suite or a document"]:::user
  S3["3. Click Start new analysis"]:::user
  A3["Gatekeeper reads the story and its links, comments and existing test coverage from Azure DevOps. Read-only."]:::auto
  E3["Analysis failed. Common cause: the ADO connector needs sign-in. Fix it, then start a new analysis."]:::problem
  S4["4. Read the analysis in the Analyze tab and record clarifications"]:::user
  D4{"Is the analysis good enough?"}:::decide
  S5["5. Click Analyze and generate test cases"]:::user
  A5["Gatekeeper designs test cases, validates them, repairs once if needed, then runs an independent AI review"]:::auto
  E5["Run is incomplete or failed. The run can still be reviewed, or start a new run."]:::problem
  S6a["6a. Create a review workspace. Edit cases, resolve review findings and check Coverage"]:::user
  D6{"Approve each case?"}:::decide
  S6b["6b. Approve cases. Any later edit removes the approval."]:::user
  S7a["7a. In Publish choose the destination suite and click Preview publication"]:::user
  A7["Gatekeeper previews what it would create or link in Azure DevOps. Nothing is written."]:::auto
  D7{"Approve this publication plan? Needs an authorized reviewer."}:::decide
  S8["8. Type the publication ID to confirm and click Publish"]:::user
  A8["Gatekeeper creates the test cases, links them to the story, adds them to the suite and reads each change back to verify it"]:::auto
  E8["Publication was partial or failed. Click Retry publication. Confirmed steps are not repeated."]:::problem
  S9a["9a. In Execute click Generate Execution Plan"]:::user
  A9["Gatekeeper plans the browser steps for the approved cases and flags data or side effects"]:::auto
  D9{"Approve each case and each data-changing action? Confirm test data is synthetic."}:::decide
  S10a["10a. Click Start Execution"]:::user
  A10["Gatekeeper runs approved cases one at a time in a visible Edge window using Playwright"]:::auto
  P10["Sign-in is needed. Complete the sign-in in the Edge window."]:::problem
  D10{"An action outside the approved plan was proposed. Accept or decline?"}:::decide
  S11["11. Open Results. Review each outcome and its evidence"]:::user
  D11{"Did every case pass?"}:::decide
  R11["Click Retry cases that did not pass. A new attempt is recorded."]:::user
  D12{"Publish Passed and Failed outcomes to Azure DevOps?"}:::decide
  S12a["12a. Click Preview ADO publication"]:::user
  A12["Gatekeeper reads the matching ADO test points. Nothing is written."]:::auto
  S12b["12b. Type the attempt ID to confirm and click Publish"]:::user
  A12b["Gatekeeper updates each test point and verifies it. Other outcomes are skipped."]:::auto
  S13["13. Open the QA report section and click Generate QA report"]:::user
  A13["Gatekeeper assembles a PDF from the stored records only. No AI is used."]:::auto
  S13b["Download the PDF"]:::user
  END(["Done"])

  S1 --> S2 --> S2a --> S3 --> A3
  S2 --> S3
  A3 -->|failed| E3 --> S3
  A3 -->|completed| S4 --> D4
  D4 -->|No: add clarifications or re-run| S3
  D4 -->|Yes| S5 --> A5
  A5 -->|failed| E5 --> S5
  A5 --> S6a --> D6
  D6 -->|Reject or change| S6a
  D6 -->|Approve| S6b --> S7a --> A7 --> D7
  D7 -->|Reject| S7a
  D7 -->|Approve| S8 --> A8
  A8 -->|partial or failed| E8 --> S8
  A8 -->|verified| S9a --> A9 --> D9
  D9 -->|Reject or edit the plan| S9a
  D9 -->|Approve| S10a --> A10
  A10 -->|sign-in needed| P10 --> A10
  A10 -->|extra action proposed| D10
  D10 -->|Decline: case stays Blocked| S11
  D10 -->|Accept and approve| A10
  A10 -->|finished| S11 --> D11
  D11 -->|No| R11 --> A10
  D11 -->|Yes| D12
  D12 -->|No, skip| S13
  D12 -->|Yes| S12a --> A12 --> S12b --> A12b --> S13
  S13 --> A13 --> S13b --> END
```

## Step by step

| # | Step | Where | Notes |
|---|---|---|---|
| 1 | Open Gatekeeper | Terminal, then browser | Run `.\gatekeeper.cmd workspace`. Open the one-time sign-in link it prints. |
| 2 | Enter or select a story | Header bar | Type a story ID or URL, then **Open story**. A story in another ADO organization or project is refused. |
| 2a | Add supporting resources (optional) | Test resources section, Analyze and Generate tabs | Manual notes, an existing ADO test suite, or a document. A reviewer must accept each resource before it is used. |
| 3 | Analyze | Overview or Analyze tab | **Start new analysis**. It uses your Claude subscription and needs the Azure DevOps connector to be signed in. |
| 4 | Review the analysis | Analyze tab | Shows source data beside the AI analysis, with explicit, derived, assumed and unknown statements. You can record clarifications. |
| 5 | Generate test cases | Overview tab | **Analyze and generate test cases**. Includes validation, one bounded repair and an independent AI review. |
| 6 | Review, edit, approve | Generate, Review & Approval and Coverage tabs | Create a review workspace. Edit cases, resolve findings, check coverage, then approve. Approving needs an authorized reviewer. |
| 7 | Preview and approve publication | Publish tab | **Preview publication** is read-only. Then **Approve this plan**. |
| 8 | Publish | Publish tab | Needs `ADO_ALLOW_WRITES=true` set by you in `.env`, an authorized reviewer, and the typed publication ID. |
| 9 | Plan and approve execution | Execute tab | **Generate Execution Plan**. Approve read-only cases in bulk. Each data-changing action needs its own approval. Test data must be confirmed synthetic. |
| 10 | Execute | Execute tab | **Start Execution**. Microsoft Edge is required, and there is no fallback browser. Cases run one at a time. |
| 11 | Review results | Results tab | Outcomes are Passed, Failed, Blocked, NotAutomatable or NotExecuted. They come from stored evidence, never from the AI's claim. |
| 12 | Publish outcomes | Results tab | **Preview ADO publication**, then type the attempt ID to publish. Only Passed and Failed are published. |
| 13 | QA report | Results tab | **Generate QA report**, then **Download PDF**. |

## Things worth knowing

- **Read-only until you decide.** Analysis, generation, previews and execution planning never write to Azure DevOps. Writes happen only at steps 8 and 12, and only when writes are enabled and you confirm.
- **Step 4 is a judgement, not a system gate.** The Workspace does not require you to approve the analysis. The decision diamond shows where you decide whether to continue.
- **Publishing cases (step 8) is optional for running tests.** Execution works on approved cases. But publishing outcomes (step 12) needs each case to have been published and mapped to an ADO test point, so it is **not** available for cases that were never published.
- **Edits cancel approvals.** Editing a case or plan entry after approval invalidates that approval, and you approve again.
- **Retries are safe.** A partial publication resumes without repeating confirmed changes. Each execution retry is a new recorded attempt, and old attempts are kept.
- **Not live-verified.** Per `docs/gatekeeper/CAPABILITY_STATUS.md`, publishing outcomes to ADO (step 12) is mock-tested, and a full end-to-end live run has not been validated. Treat those steps as untried in production.
- **Not covered here.** Defect creation and search do not exist in Gatekeeper. Failed outcomes produce a failure observation, never a defect.
