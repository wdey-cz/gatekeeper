import { useEffect, useState } from 'react';
import { get, type WorkspaceAuditEntry } from '../api';
import { errorText } from '../components';

/** Per-case part of Review: the decision history of a case. */

const ACTION_TEXT: Record<string, string> = {
  'case-approved': 'Approved', 'approval-revoked': 'Approval withdrawn', 'case-excluded': 'Rejected', 'case-restored': 'Restored for review', 'case-ready': 'Marked ready for approval', 'case-edited': 'Edited', 'case-added': 'Added',
};
const when = (iso: string): string => new Date(iso).toLocaleString();

export function DecisionHistory({ base, caseId, revision }: { base: string; caseId: string; revision: number }) {
  const [entries, setEntries] = useState<WorkspaceAuditEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    get<{ entries: WorkspaceAuditEntry[] }>(`${base}/workspace/audit`)
      .then((r) => { if (live) setEntries(r.entries.filter((e) => e.details?.localCaseId === caseId && e.action in ACTION_TEXT)); })
      .catch((e) => { if (live) setError(errorText(e)); });
    return () => { live = false; };
  }, [base, caseId, revision]);
  return (
    <details data-testid="decision-history"><summary>Decision history{entries ? ` (${entries.length})` : ''}</summary>
      {error && <p className="small">{error}</p>}
      {entries && entries.length === 0 && <p className="small muted">No decision has been recorded for this case yet.</p>}
      {entries && entries.length > 0 && (
        <ul className="small">{[...entries].reverse().map((e) => (
          <li key={e.seq}>{ACTION_TEXT[e.action]} by {e.actor}, {when(e.at)}{typeof e.details.reason === 'string' && e.details.reason ? `: ${e.details.reason}` : ''}</li>
        ))}</ul>
      )}
    </details>
  );
}
