/**
 * Milestone R.4: publication identity per project. Pure functions; nothing here reads or writes.
 *
 * SM1 keeps its historical identity exactly (frozen contract): the publication key is
 * sha256("<storyId>:<runId>:<localCaseId>"), the ADO marker tag is "sm1-<storyId>-<first 12 hex of the key>"
 * and the description provenance starts "Created by SM1 from story #...". Existing registries, plans,
 * results and the work items already in Azure DevOps depend on these values, so they never change.
 *
 * Every other project uses the namespaced form: the key also binds the project, the Azure DevOps
 * organization, project and test plan, so two projects (or two plans) can never produce the same key or
 * marker for the same story, run and case; the marker is "gk-<projectId>-<storyId>-<first 12 hex>".
 */
import { sha256 } from './store';
import type { PublicationIdentityStrategy } from '../../../projects/types';

export interface PublicationIdentityInput {
  /** Gatekeeper project ID. */
  project: string;
  organization: string;
  adoProject: string;
  planId: number;
  storyId: number;
  runId: string;
  localCaseId: string;
}

export interface PublicationIdentity { key: string; marker: string }

/** The historical SM1 publication key (frozen). */
export const legacyPublicationKey = (storyId: number, runId: string, localCaseId: string): string => sha256(`${storyId}:${runId}:${localCaseId}`);
/** The historical SM1 marker tag (frozen). */
export const legacyPublicationMarker = (storyId: number, key: string): string => `sm1-${storyId}-${key.slice(0, 12)}`;

const NAMESPACED_PREFIX = 'gatekeeper-publication-v1';
const FIELD = /^[^|\r\n]+$/;

export function namespacedPublicationKey(i: PublicationIdentityInput): string {
  // A separator in any part could make two different inputs hash alike; such values are refused.
  for (const [name, v] of Object.entries({ project: i.project, organization: i.organization, adoProject: i.adoProject, runId: i.runId, localCaseId: i.localCaseId })) {
    if (!FIELD.test(v)) throw new Error(`Publication identity: ${name} contains a separator or line break.`);
  }
  if (!Number.isSafeInteger(i.planId) || !Number.isSafeInteger(i.storyId)) throw new Error('Publication identity: plan and story IDs must be integers.');
  return sha256([NAMESPACED_PREFIX, i.project, i.organization.toLowerCase(), i.adoProject.toLowerCase(), i.planId, i.storyId, i.runId, i.localCaseId].join('|'));
}

export const namespacedPublicationMarker = (project: string, storyId: number, key: string): string => `gk-${project}-${storyId}-${key.slice(0, 12)}`;

/** The key and marker of one local case under a project's strategy. */
export function publicationIdentity(strategy: PublicationIdentityStrategy, i: PublicationIdentityInput): PublicationIdentity {
  if (strategy === 'sm1-legacy') {
    const key = legacyPublicationKey(i.storyId, i.runId, i.localCaseId);
    return { key, marker: legacyPublicationMarker(i.storyId, key) };
  }
  const key = namespacedPublicationKey(i);
  return { key, marker: namespacedPublicationMarker(i.project, i.storyId, key) };
}

/** The product that created a work item, as its provenance text names it (SM1: "SM1", frozen). */
export const provenanceAuthor = (strategy: PublicationIdentityStrategy, projectDisplayName: string): string =>
  (strategy === 'sm1-legacy' ? 'SM1' : `Gatekeeper (project ${projectDisplayName})`);
