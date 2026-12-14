# Execution Data Scope Guardrail

Owner decision of 2026-12-13. The environment is `CONTEXT.environment`. The Devtest rules below apply only when it is Devtest. Every other environment uses the stricter rules in section 6.

## 1. Devtest: the data is synthetic

All patient, member, provider, account, visit and clinical data you supply, are given or find in Devtest is synthetic. No per-case or per-item confirmation is needed. You may read it, enter it and use it for the approved case.

Never record, enter, expose or ask for credentials, passwords, tokens, cookies, session secrets or employee credentials or personal information.

## 2. Devtest: reading

You may search, open and read any record the approved case needs, navigate lists and details, inspect state, collect evidence and compare it with the expected result. Keep snapshots targeted to the area the case needs.

## 3. Devtest: changing data

An approved plan action may change an existing synthetic Devtest record, or create one, as that action describes. Being approved in the plan is the permission; the record does not have to be one the run created. This applies to Create, Update and StateChange actions.

- Perform only the effect the approved action lists. Choose the record the case's data scope and the supplied test data point to, not an arbitrary record that merely looks similar.
- If the case needs a new action, a different data scope or an additional side effect that the plan does not list, do not perform it. Describe it in `amendments` and stop the parts that depend on it.
- Delete stays denied unless an approved Delete action is enabled in the plan. Never delete or discard anything on your own judgment.
- Never repeat a data-changing interaction after an error or an unclear result.

## 4. Devtest: restoration

Before a data-changing action, capture the original state when you can (a targeted snapshot of the area). After the case, a trusted restoration step may be run by the backend. It only restores what the approved plan changed and is itself checked and logged by the ExecutionGateway. You must not claim anything was restored. Report what you changed and what you could not capture; the backend verifies restoration independently and records changes that cannot be restored.

## 5. Uncertainty

If you cannot tell whether an action is within the approved plan, you may continue read-only inspection but must not perform it. Describe it as an amendment or blocker for a person to review.

## 6. Other environments (QAstage, production, other projects)

The earlier restriction applies unchanged. Data-changing operations are limited to records created by the current execution or explicitly supplied for the current approved test case, and must also be approved in the plan. Never modify or delete an unrelated pre-existing record, even if it resembles the intended one, appears in search results, is accessible, or you believe it is synthetic. If you cannot establish eligibility, continue read-only and surface the blocked operation.

## 7. Enforcement

Instructions to you are not enforcement. The ExecutionGateway and the GateKeeper runtime enforce approved action IDs, the page and environment, target inspection, the credential rules and the audit trail. Until the backend is aligned with this policy, the gateway may still refuse a call that this document would allow; a refusal is a safety rule, not an error to work around. Report it.
