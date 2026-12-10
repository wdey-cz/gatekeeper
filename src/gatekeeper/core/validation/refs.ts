import type { SourceRef } from '../schemas/analysis';
import type { Dossier } from '../schemas/dossier';

export interface ValidationIssue {
  severity: 'error' | 'warning';
  path: string;
  message: string;
}

/** Pseudo-fields that are valid on any retrieved item: comments (with commentId) and the relation list. */
const PSEUDO_FIELDS = new Set(['Comment', 'Relations']);

export const isFetched = (dossier: Dossier, id: number): boolean => {
  const status = dossier.items.find((i) => i.id === id)?.retrievalStatus;
  return status === 'full' || status === 'fields-only';
};

/**
 * Returns a checker that validates a source reference against the deterministically harvested dossier:
 * the work item must have been retrieved, the field must be present on it, and a comment reference must
 * name a retrieved comment.
 */
export function sourceRefChecker(dossier: Dossier, issues: ValidationIssue[]): (ref: SourceRef, where: string) => void {
  const items = new Map(dossier.items.map((i) => [i.id, i]));
  return (ref, where) => {
    const item = items.get(ref.workItemId);
    if (!item || !isFetched(dossier, ref.workItemId)) {
      issues.push({ severity: 'error', path: where, message: `Source work item ${ref.workItemId} was not retrieved in this run.` });
      return;
    }
    if (ref.field === 'Comment') {
      if (ref.commentId === null) {
        issues.push({ severity: 'warning', path: where, message: `Comment reference on ${ref.workItemId} has no commentId.` });
      } else if (!item.comments.some((c) => c.id === ref.commentId)) {
        issues.push({ severity: 'error', path: where, message: `Comment ${ref.commentId} was not retrieved for work item ${ref.workItemId}.` });
      }
      return;
    }
    if (!PSEUDO_FIELDS.has(ref.field) && !item.fieldsPresent.includes(ref.field)) {
      issues.push({ severity: 'error', path: where, message: `Field "${ref.field}" is not present on retrieved work item ${ref.workItemId}.` });
    }
  };
}

export const hasErrors = (issues: readonly ValidationIssue[]): boolean => issues.some((i) => i.severity === 'error');

/** Converts Zod issues to validation issues (bounded, so a wildly wrong output does not flood the report). */
export function zodIssues(error: { issues: ReadonlyArray<{ path: PropertyKey[]; message: string }> }): ValidationIssue[] {
  return error.issues.slice(0, 50).map((issue) => ({
    severity: 'error' as const,
    path: issue.path.map(String).join('.') || '(root)',
    message: issue.message,
  }));
}
