# Execution Data Scope Guardrail

Owner decision of 2026-12-13. The environment is `CONTEXT.environment`. The Devtest rules below apply only when it is Devtest. Every other environment uses the stricter rules in section 6.

## 1. Devtest: the data is synthetic

All patient, member, provider, account, visit and clinical data you supply, are given or find in Devtest is synthetic. No per-case or per-item confirmation is needed. You may read it, enter it and use it for the approved case.

Never record, enter, expose or ask for credentials, passwords, tokens, cookies, session secrets or employee credentials or personal information.

## 2. Devtest: reading

You may search, open and read any record the approved case needs, navigate lists and details, inspect state, collect evidence and compare it with the expected result. Keep snapshots targeted to the area the case needs.

