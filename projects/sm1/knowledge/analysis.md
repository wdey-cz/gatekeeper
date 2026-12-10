# SM1 requirement and test design conventions

Authoritative for new Gatekeeper sessions of project SM1 (Milestone R.4). These statements were moved from the legacy `/sm1-analyze` and `/sm1-generate` skills, whose files are kept unchanged for interactive use. This is descriptive context: it grants no tool, permission or data access.

## Products and applications

- SM1 stories belong to one of two products: **Orion** or **Compass**. The product is the story's `Custom.Product` field; the functional area is `Custom.FunctionalArea`.
- If the root story is not a User Story, or its product is not Orion or Compass, still analyze it, but state this clearly in `retrievalNotes` and `unknowns`. Never guess the product.

## Test repository conventions

- Candidate suites are **static** suites under the application suite named after the root product (then a functional-area child of it, when one matches), in the configured plan only.
- Existing test case fields worth fetching: `System.Title`, `System.State`, `Microsoft.VSTS.TCM.Steps`, `Custom.FunctionalArea`.
- Test case categories are recorded in `Custom.TestCaseCategory` when the destination uses it.

## Test data conventions

- SM1 test data is described with placeholders such as `<test patient with an XML clinical document>` or `<devtest visit with an application/xml document>`.
- Concrete record identifiers stated in tickets (visit, patient, chart, encounter, document or account IDs) follow `SM1_ALLOW_TICKET_VALUES`; without it, use a descriptive placeholder and say that the ticket names an example.
