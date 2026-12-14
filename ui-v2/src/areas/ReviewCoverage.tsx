import { useState } from 'react';
import type { CoverageData, CoverageRowView } from '../api';
import { Badge, Notice } from '../components';

/**
 * Requirement coverage (Review redesign, Stages R5 and R7): read only. Rows come from the stored requirement-to-case map and nothing is
 * recalculated here. Coverage means a requirement is mapped to a test case; it says nothing about whether the case can be executed.
 * Three states with different meanings and different follow-up: Covered (a reliable mapping exists), Not confirmed (a mapping exists but
 * needs confirming) and Uncovered (nothing is mapped). Not confirmed is never drawn or labelled as Uncovered.
 */

type Filter = 'all' | 'uncovered' | 'not-confirmed';
const STATUS = {
  covered: { label: 'Covered', kind: 'ok' }, 'not-confirmed': { label: 'Not confirmed', kind: 'warn' }, uncovered: { label: 'Uncovered', kind: 'bad' }, 'out-of-scope': { label: 'Out of scope', kind: 'neutral' },
} as const;

function Cases({ row }: { row: CoverageRowView }) {
  if (row.cases.length === 0) return <span className="muted">None</span>;
  return (
    <>
      {row.cases.map((c, i) => (
        <span key={c.localCaseId}>{i > 0 ? ', ' : ''}{c.localCaseId}</span>
      ))}
    </>
  );
}

/** A small pie of the three states. The text beside it carries the same numbers, so colour is never the only signal. */
function Pie({ covered, notConfirmed, uncovered }: { covered: number; notConfirmed: number; uncovered: number }) {
  const total = covered + notConfirmed + uncovered;
  const r = 15.9155; // circumference 100
  const parts: Array<{ share: number; color: string }> = [
    { share: total ? (covered / total) * 100 : 0, color: 'var(--ok, #2e7d32)' },
    { share: total ? (notConfirmed / total) * 100 : 0, color: 'var(--warn, #b7791f)' },
    { share: total ? (uncovered / total) * 100 : 0, color: 'var(--bad, #c0392b)' },
  ];
  let offset = 25;
  return (
    <svg viewBox="0 0 42 42" width="64" height="64" role="img" aria-label={`${covered} covered, ${notConfirmed} not confirmed, ${uncovered} uncovered of ${total} requirements`} data-testid="coverage-pie">
      <circle cx="21" cy="21" r={r} fill="none" stroke="var(--line, #ddd)" strokeWidth="9" />
      {parts.map((p, i) => {
        const el = p.share > 0 ? <circle key={i} cx="21" cy="21" r={r} fill="none" stroke={p.color} strokeWidth="9" strokeDasharray={`${p.share} ${100 - p.share}`} strokeDashoffset={offset} /> : null;
        offset -= p.share;
        return el;
      })}
    </svg>
  );
}

export function ReviewCoverage({ coverage }: { coverage: CoverageData }) {
  const [filter, setFilter] = useState<Filter>('all');
  if (!coverage.available) return <div className="panel stack" data-testid="coverage"><h2>Requirement coverage</h2><Notice kind="warn">{coverage.reason}</Notice></div>;
  const { total, covered, notConfirmed, uncovered, percent } = coverage.summary;
  const rows = coverage.rows.filter((r) => filter === 'all' || (r.inScope && r.status === filter));
  return (
    <div className="panel stack" data-testid="coverage">
      <h2>Requirement coverage</h2>
      <div className="row" data-testid="coverage-summary">
        <Pie covered={covered} notConfirmed={notConfirmed} uncovered={uncovered} />
        <div>
          <strong data-testid="coverage-percent">{percent === null ? 'No requirements in scope' : `${percent}% covered`}</strong>
          <div className="small muted" data-testid="coverage-counts">{covered} covered · {notConfirmed} not confirmed · {uncovered} uncovered (of {total} in scope). Coverage means a requirement is mapped to a test case, not that the case is ready to run.</div>
        </div>
      </div>
      <div className="toolbar" role="tablist" aria-label="Filter requirements">
        {([['all', `All (${coverage.rows.length})`], ['uncovered', `Uncovered (${uncovered})`], ['not-confirmed', `Not confirmed (${notConfirmed})`]] as Array<[Filter, string]>).map(([f, l]) => (
          <button key={f} role="tab" aria-selected={filter === f} className={filter === f ? 'pill active' : 'pill'} onClick={() => setFilter(f)}>{l}</button>
        ))}
      </div>
      <table className="grid" aria-label="Requirement coverage">
        <thead><tr><th>Requirement ID</th><th>Description</th><th>Linked test cases</th><th>Coverage status</th></tr></thead>
        <tbody>
          {rows.length === 0 && <tr><td colSpan={4} className="muted">No requirements in this view.</td></tr>}
          {rows.map((r) => (
            <tr key={r.requirementId} data-target={r.requirementId} data-status={r.status}>
              <td><strong>{r.requirementId}</strong></td>
              <td>{r.requirement ?? <span className="muted">Not available</span>}</td>
              <td><Cases row={r} /></td>
              <td><Badge kind={STATUS[r.status].kind}>{STATUS[r.status].label}</Badge>{r.status === 'not-confirmed' && <div className="muted small">Mapped, needs confirming</div>}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
