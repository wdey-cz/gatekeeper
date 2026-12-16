/**
 * Milestone R.5: SM1 application knowledge (what Milestone 4A actually observed), owned by the SM1
 * project layer instead of the generic execution core. The project profile projects/sm1/project.json
 * carries the same facts for the runtime; these constants stay as the reviewed reference the tests
 * compare the profile against (a fingerprint test pins them equal).
 *
 * Knowledge is context, never authorization: hosts, routes, identity providers, the browser channel and
 * the synthetic-data declaration come only from the trusted policy in ./policy.ts.
 */
import type { Application } from '../../gatekeeper/core/execution/schema';

/** The SM1 patient-context vocabulary. Single source: the trusted policy (it is that policy’s sensitiveContext). */
export { PATIENT_CONTEXT } from './policy';

export interface ApplicationKnowledge {
  key: Exclude<Application, 'other' | 'unknown'>;
  label: string;
  landing: string;
  /** Observed in Milestone 4A: patient-level (synthetic, owner-confirmed) content is visible on the landing page. */
  patientLevelContentOnLanding: boolean;
  /** Views where synthetic patient-level content is shown or searched for. */
  sensitiveViews: string[];
  unsafeControls: string[];
  observations: string[];
}

export const APPLICATIONS: Record<'orion' | 'compass', ApplicationKnowledge> = {
  orion: {
    key: 'orion', label: 'Orion', landing: '/orion/queue', patientLevelContentOnLanding: true,
    sensitiveViews: ['Clinical Work Queue', 'Completed Reviews', 'Start Review', 'Review actions'],
    unsafeControls: ['Start Review', 'Review actions', 'Report Issue', 'Admin settings', 'Exit Review', 'Prep Complete', 'Reset owner', 'Seed data and Reset All Data (Admin settings)', 'Create review (Debug Reviews)'],
    observations: [
      'The landing page /orion/queue lists pending reviews with synthetic patient-level fields (names, record numbers, visit IDs, ages); the owner confirmed Devtest and QAstage data is synthetic. Owner e-mail addresses may be employees: they are redacted.',
      'Client-side routes: /orion/system-health (redirects the discovery account to /orion/unauthorized), /orion/admin-config (Roles, Groups, Permissions as plain buttons), /orion/evidence-engine?reviewId=<id> (chart), /orion/research-mode-v2?reviewId=<id> (Research Mode), /orion/debug/reviews (synthetic review creation and the completed-review DP1 change explorer). "Back to App" is history-back.',
      'Per-item buttons embed a person\'s name; use row-scoped locators. The account button name is the user\'s email.',
      'Locating a visit (observed in the Devtest qualification 4B.2.1C): type the plain Visit ID into the work queue searchbox named "Search by Visit ID or patient name" and submit; check that exactly the expected row matched. A Visit ID is not a URL or route and never builds one.',
      'Opening a review (observed once): the row-scoped "Start Review" control opened the chart at /orion/evidence-engine?reviewId=... . The reviewId is assigned by the application and is not the Visit ID. Opening a chart can assign a reviewer (a data change). The chart header did not show the Visit ID. Condition cards, the supporting evidence modal and highlight editing have not been observed.',
      'Queue search: Visit ID matches are exact, patient name matches are partial. Start Review calls POST /orion/api/reviews/<id>/start and opens the chart; opening the chart or Research Mode by URL does not call start but Research Mode posts .../open. GET /orion/api/reviews/<id>/context is read-only (readOnly, reviewMode, ownedByCurrentActor).',
      'A chart shows Race and Ethnicity in the banner and in Research Mode (Expand Demographics); GET /orion/api/patients/<patient id> returns race as a flat string. Labs show eGFR, eGFR aa and eGFR non-aa series; completed reviews expose DP1 1.4.0 through the Debug Reviews change explorer (GET /orion/api/debug/reviews/<id>).',
    ],
  },
  compass: {
    key: 'compass', label: 'Compass', landing: '/compass/ui/main', patientLevelContentOnLanding: false,
    sensitiveViews: ['Search', 'Work Queue', 'My Activity', 'member', 'visit', 'appointment'],
    unsafeControls: ['Logout', 'Settings'],
    observations: [
      'Single-page app: the URL stays /compass/ui/main; views switch by state. Sidebar items have no ARIA role (getByText).',
      'The Navigator landing view shows a location summary table; no patient-level content was seen there.',
      'Search offers "Enter Name, DOB or Visit ID": results show synthetic member records (allowed for approved cases).',
      'Compass requires its own first-time sign-in on a fresh profile.',
    ],
  },
};
