import type { CaseStep, TestCase } from '../schemas/testDesign';
import { assumptionAnswerText, type AssumptionNote } from '../review/derive';
import { legacyPublicationMarker } from './identity';

const escapeHtml = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const escapeXml = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
const para = (text: string): string => (text.trim() === '' ? '' : `<p>${escapeHtml(text).replace(/\r?\n/g, '<br>')}</p>`);

/**
 * Microsoft.VSTS.TCM.Steps XML as observed on existing cases: <steps id="0" last="N">, step IDs from 2,
 * ValidateStep when an expected result exists (ActionStep otherwise), and two parameterizedString
 * children whose content is XML-escaped HTML.
 */
export function buildStepsXml(steps: readonly CaseStep[]): string {
  if (steps.length === 0) return '<steps id="0" last="1" />';
  const body = steps.map((s, i) => {
    const type = s.expectedResult.trim() === '' ? 'ActionStep' : 'ValidateStep';
    return `<step id="${i + 2}" type="${type}"><parameterizedString isformatted="true">${escapeXml(para(s.action))}</parameterizedString>`
      + `<parameterizedString isformatted="true">${escapeXml(para(s.expectedResult))}</parameterizedString><description /></step>`;
  }).join('');
  return `<steps id="0" last="${steps.length + 1}">${body}</steps>`;
}

export interface Provenance {
  /** Milestone R.4: the creator named in the provenance text (default and SM1: "SM1", frozen). */
  author?: string;
  storyId: number;
  generationRunId: string;
  localCaseId: string;
  caseRevision: number;
  contentHash: string;
  publicationId: string;
}

/**
 * The case's assumptions and their answers as description HTML: each dependency as written, then its recorded answer, "Unanswered." or
 * "No matching analysis assumption.". Shared by publication and the import export. Empty when the case has no dependency.
 */
export function assumptionsHtml(notes: readonly AssumptionNote[]): string {
  if (notes.length === 0) return '';
  const lines = (s: string): string => escapeHtml(s).replace(/\r?\n/g, '<br>');
  return `<p><b>Assumptions and clarifications:</b></p><ul>${notes.map((n) => `<li><b>Assumption:</b> ${lines(n.text)}<br><b>Answer:</b> ${lines(assumptionAnswerText(n))}</li>`).join('')}</ul>`;
}

/**
 * HTML description: objective, preconditions, test data, blockers, assumptions and provenance. With `notes` (the case's assumption
 * dependencies and their Review answers) the assumptions are written with their answers; without, as the historical plain list.
 */
export function buildDescriptionHtml(c: TestCase, p: Provenance, notes?: readonly AssumptionNote[]): string {
  const list = (items: string[]): string => (items.length ? `<ul>${items.map((i) => `<li>${escapeHtml(i)}</li>`).join('')}</ul>` : '<p>None.</p>');
  const parts = [
    `<p><b>Objective:</b> ${escapeHtml(c.objective)}</p>`,
    '<p><b>Preconditions:</b></p>', list(c.preconditions),
    '<p><b>Test data:</b></p>', list(c.testData.map((d) => `${d.name}: ${d.description}${d.value !== null ? ` (value: ${d.value})` : ' (to be prepared)'}`)),
  ];
  if (c.blockers.length) parts.push('<p><b>Blockers:</b></p>', list(c.blockers));
  if (notes) parts.push(assumptionsHtml(notes));
  else if (c.assumptionDependencies.length) parts.push('<p><b>Depends on assumptions:</b></p>', list(c.assumptionDependencies));
  parts.push(`<p><i>Created by ${escapeHtml(p.author ?? 'SM1')} from story #${p.storyId} (generation run ${escapeHtml(p.generationRunId)}, ${escapeHtml(p.localCaseId)} revision ${p.caseRevision}, content ${p.contentHash.slice(0, 12)}; publication ${escapeHtml(p.publicationId)}). Approved by a human reviewer before publication.</i></p>`);
  return `<div>${parts.join('')}</div>`;
}

/** Stable reconciliation tag for one local case of one generation run (no title matching needed). */
export function publicationMarker(storyId: number, publicationKeyHash: string): string {
  return legacyPublicationMarker(storyId, publicationKeyHash);
}

/** Case-perspective relation name -> link type argument of the MCP link tool (verified by reading back). */
export const MCP_LINK_TYPE: Record<string, string> = {
  'System.LinkTypes.Hierarchy-Reverse': 'parent',
  'System.LinkTypes.Hierarchy-Forward': 'child',
  'Microsoft.VSTS.Common.TestedBy-Reverse': 'tests',
  'Microsoft.VSTS.Common.TestedBy-Forward': 'tested by',
  'System.LinkTypes.Related': 'related',
};

/** The same relation seen from the other work item. */
export const INVERSE_REL: Record<string, string> = {
  'System.LinkTypes.Hierarchy-Reverse': 'System.LinkTypes.Hierarchy-Forward',
  'System.LinkTypes.Hierarchy-Forward': 'System.LinkTypes.Hierarchy-Reverse',
  'Microsoft.VSTS.Common.TestedBy-Reverse': 'Microsoft.VSTS.Common.TestedBy-Forward',
  'Microsoft.VSTS.Common.TestedBy-Forward': 'Microsoft.VSTS.Common.TestedBy-Reverse',
  'System.LinkTypes.Related': 'System.LinkTypes.Related',
};

export const workItemIdFromUrl = (url: string): number | null => {
  const m = /\/workItems\/(\d+)$/i.exec(url);
  return m ? Number(m[1]) : null;
};
