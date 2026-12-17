import type { WorkingCase } from './workspace';
import { assumptionsHtml } from './adoFormat';
import type { AssumptionNote } from '../review/derive';
import { localCaseReferences, localReferencesIn } from '../validation/testDesign';
import { resolveExistingSteps, type ExistingCases } from './reusedSteps';

/**
 * Stage 4: CSV of the approved test cases in the layout used to import test cases into Azure DevOps
 * (Work Item Type, Title, Test Step, Step Action, Step Expected, Priority; one row per step, the case
 * fields on its first row). Built deterministically from the review workspace's working copy, so it
 * reflects the reviewer's edits, never the originally generated design.
 *
 * This is a convenience export. It writes no file, contacts nothing and records nothing; it is not
 * publication and does not touch the publication registry. A case imported by hand from this file is
 * outside Gatekeeper's publication controls, which the UI says. The column layout is the documented
 * import shape as understood by the developers and has not been verified against a live Azure DevOps
 * import (the UI labels it unverified).
 */
export const EXPORT_COLUMNS = ['Work Item Type', 'Title', 'Test Step', 'Step Action', 'Step Expected', 'Priority'] as const;

/**
 * The import profile (Review → Test cases, V2): the layout of Microsoft's "Bulk import or export test cases" CSV (ID, Work Item Type, Title,
 * Test Step, Step Action, Step Expected, Area Path, Assigned To, State) plus Priority and Description. ID and Assigned To are left blank, State is
 * Design and Area Path is the Azure DevOps project name. Not verified against a live import (Priority and Description are not in Microsoft's
 * documented header list); without this profile the output is exactly the original export.
 */
export const IMPORT_COLUMNS = ['ID', 'Work Item Type', 'Title', 'Test Step', 'Step Action', 'Step Expected', 'Area Path', 'Assigned To', 'State', 'Priority', 'Description'] as const;
/**
 * `assumptions` gives a case's assumption dependencies with their Review answers (assumptions.ts); only the import profile writes them, in its
 * Description. Without it the Description is the historical one. The original export has no description column and is unchanged.
 */
export interface ExportOptions {
  importProfile?: { areaPath: string };
  assumptions?: (localCaseId: string, dependencies: readonly string[]) => AssumptionNote[];
  /**
   * The existing Azure DevOps cases' steps from the run's dossier (reusedSteps.ts), read-only. The import profile needs them to export `reuse` and
   * `extend` cases; without them those cases are reported as left out, never exported empty.
   */
  existing?: ExistingCases;
}

const escapeHtml = (v: string): string => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/**
 * Objective, preconditions, test data and, with `notes`, the assumptions with their Review answers, as simple HTML (the same sections
 * publication writes; no provenance, nothing is published here).
 */
export function importDescriptionHtml(c: WorkingCase['case'], notes: readonly AssumptionNote[] = []): string {
  const list = (items: string[]): string => (items.length ? `<ul>${items.map((i) => `<li>${escapeHtml(i)}</li>`).join('')}</ul>` : '<p>None.</p>');
  return `<div><p><b>Objective:</b> ${escapeHtml(c.objective)}</p><p><b>Preconditions:</b></p>${list(c.preconditions)}<p><b>Test data:</b></p>${list(c.testData.map((d) => `${d.name}: ${d.description}${d.value !== null ? ` (value: ${d.value})` : ' (to be prepared)'}`))}${assumptionsHtml(notes)}</div>`;
}

export interface ExportSkip { localCaseId: string; reason: string }
/** An exported row group that carries the ID of an existing Azure DevOps case: importing it UPDATES that case (Microsoft: a matching ID replaces all of its steps). */
export interface ExistingCaseUpdate { localCaseId: string; adoTestCaseId: number; kind: 'reuse' | 'extend' }
export interface AdoExport {
  /** Cases written to the file, in workspace order. */
  included: string[];
  /** Approved cases that were left out, with the reason. Cases without an approval are not listed. */
  skipped: ExportSkip[];
  /** Number of cases without an approval (not yet decided or rejected); they are never exported. */
  notApproved: number;
  /** The included cases that carry an existing case's ID (the import profile only). Empty for `new` cases. */
  existingUpdates: ExistingCaseUpdate[];
  csv: string;
}

/** Spreadsheet applications run cells starting with these characters as formulas; the cell gets a leading apostrophe. */
const FORMULA_START = /^[=+\-@\t\r]/;
export function csvCell(value: string | number): string {
  let text = String(value).replace(/\r\n?/g, '\n');
  if (FORMULA_START.test(text)) text = `'${text}`;
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** The same "approved" notion as the review UI: the case carries an approval record. */
const isApproved = (c: WorkingCase): boolean => c.approval !== null && ['Approved', 'Published', 'PublicationFailed'].includes(c.state);

export function buildAdoExport(cases: readonly WorkingCase[], options: ExportOptions = {}): AdoExport {
  const profile = options.importProfile ?? null;
  const included: string[] = [];
  const skipped: ExportSkip[] = [];
  const existingUpdates: ExistingCaseUpdate[] = [];
  const claimed = new Map<number, string>(); // existing case ID -> the local case whose rows carry it
  const rows: string[][] = [];
  let notApproved = 0;
  for (const wc of cases) {
    if (!isApproved(wc)) { notApproved += 1; continue; }
    const c = wc.case;
    if (wc.state !== 'Approved') {
      skipped.push({ localCaseId: wc.localCaseId, reason: wc.state === 'Published' ? 'Already published to Azure DevOps; importing it again would create a duplicate.' : 'Publication failed; resolve it through publication, not through an import.' });
      continue;
    }
    if (c.disposition !== 'new') {
      const ids = c.existingTestCaseIds.join(', ') || 'unknown';
      if (!profile) {
        // The original layout has no ID column, so a row cannot name the existing case and an import would create a duplicate of it.
        skipped.push({ localCaseId: wc.localCaseId, reason: `Disposition is "${c.disposition}" (existing Azure DevOps case ${ids}); the original export layout has no ID column, so importing it would create a duplicate. Use the Azure DevOps import file, which carries the existing case's ID.` });
        continue;
      }
      // Import profile: the row carries the existing case's ID, so Azure DevOps updates that case instead of creating a new one. The title is the
      // existing case's own (never the generated one), and Area Path, State, Priority and Description are left blank so the file does not set them.
      const resolved = resolveExistingSteps(c, options.existing);
      const problems = resolved.filter((r) => r.problem !== null || r.title === null).map((r) => r.problem ?? `the title of existing case #${r.id} is not in the dossier`);
      if (c.disposition === 'extend' && c.existingTestCaseIds.length !== 1) problems.push(`an extend case must name exactly one existing case (found ${c.existingTestCaseIds.length})`);
      if (c.disposition === 'extend' && c.steps.length === 0) problems.push('the extended step list is empty');
      if (c.disposition === 'extend') { const refs = localCaseReferences(c, 'extend'); if (refs.length > 0) problems.push(`it contains local case references (${[...new Set(refs.map((r) => r.reference))].join(', ')}), which mean nothing in Azure DevOps`); }
      if (resolved.length === 0) problems.push('it names no existing case');
      for (const r of resolved) { const by = claimed.get(r.id); if (by) problems.push(`existing case #${r.id} is already in the file for ${by}; one import must not update the same case twice`); }
      if (problems.length > 0) {
        skipped.push({ localCaseId: wc.localCaseId, reason: `Disposition is "${c.disposition}" (existing Azure DevOps case ${ids}) and it was left out of the file: ${problems.join('; ')}. Exporting it anyway would replace the steps of the existing case with an incomplete list.` });
        continue;
      }
      included.push(wc.localCaseId);
      for (const r of resolved) {
        claimed.set(r.id, wc.localCaseId);
        const steps = c.disposition === 'extend' ? c.steps : r.steps;
        existingUpdates.push({ localCaseId: wc.localCaseId, adoTestCaseId: r.id, kind: c.disposition });
        steps.forEach((st, i) => rows.push(i === 0 ? [String(r.id), 'Test Case', r.title as string, '1', st.action, st.expectedResult, '', '', '', '', ''] : ['', '', '', String(i + 1), st.action, st.expectedResult, '', '', '', '', '']));
      }
      continue;
    }
    const refs = localCaseReferences(c, 'create');
    if (refs.length > 0) {
      skipped.push({ localCaseId: wc.localCaseId, reason: `Contains local case references (${[...new Set(refs.map((r) => r.reference))].join(', ')}); publication blocks these because they mean nothing in Azure DevOps. Edit the case first.` });
      continue;
    }
    const notes = options.assumptions?.(wc.localCaseId, c.assumptionDependencies) ?? [];
    const answerRefs = [...new Set(notes.flatMap((n) => (n.answer ? localReferencesIn(n.answer) : [])))];
    if (answerRefs.length > 0) {
      skipped.push({ localCaseId: wc.localCaseId, reason: `An assumption answer recorded in Review contains local case references (${answerRefs.join(', ')}); publication blocks these because they mean nothing in Azure DevOps. Change the answer first.` });
      continue;
    }
    included.push(wc.localCaseId);
    if (profile) {
      const head = ['', 'Test Case', c.title];
      const meta = [profile.areaPath, '', 'Design', String(c.priority), importDescriptionHtml(c, notes)];
      if (c.steps.length === 0) { rows.push([...head, '', '', '', ...meta]); continue; }
      c.steps.forEach((s, i) => rows.push(i === 0 ? [...head, String(i + 1), s.action, s.expectedResult, ...meta] : ['', '', '', String(i + 1), s.action, s.expectedResult, '', '', '', '', '']));
      continue;
    }
    if (c.steps.length === 0) { rows.push(['Test Case', c.title, '', '', '', String(c.priority)]); continue; }
    c.steps.forEach((s, i) => {
      rows.push(i === 0
        ? ['Test Case', c.title, String(i + 1), s.action, s.expectedResult, String(c.priority)]
        : ['', '', String(i + 1), s.action, s.expectedResult, '']);
    });
  }
  // UTF-8 byte-order mark so spreadsheet applications read non-ASCII text correctly; CRLF line endings.
  const csv = `﻿${[(profile ? IMPORT_COLUMNS : EXPORT_COLUMNS) as readonly string[], ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n')}\r\n`;
  return { included, skipped, notApproved, existingUpdates, csv };
}
