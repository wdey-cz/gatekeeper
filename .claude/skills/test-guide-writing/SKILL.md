---
name: test-guide-writing
description: Writing rules for test execution guides in knowledge/*.md. Use whenever writing or revising a test execution guide or appendix.
---

# Writing test execution guides

## Language
- Short sentences. One idea per sentence.
- Plain words a new tester understands. Explain any product term the first time.
- Say what to do, then why. Never put a source inside an instruction.

## References
- Never put a link, Wiki page name or section name inside a sentence.
- Mark each sourced sentence with a short number: [1], [2].
- End each paragraph or bullet group with one "Sources:" line:
  Sources: [1] ADO 203326 · [2] Wiki: Orion Test Data Seed guide, Step 4
- Full URLs go in a "References" section at the end of the document, once each.

## Example
Bad:
- [Wiki] Connect to the VPN before opening devtest. [Wiki: Orion Test Data Seed - QA and Product Guide](https://...), "Before you start"

Good:
- Connect to the lower-environments VPN before you open devtest. Without it, devtest only shows "Private access". [1]

  Sources: [1] Wiki: Orion Test Data Seed guide, "Before you start"

## Do not change
- `Step N:` and `Expected [ADO]:` lines stay word for word as in Azure DevOps.

When you finish, add the line `Writing rules: test-guide-writing loaded` to your final reply.