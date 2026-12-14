import { useEffect, useMemo, useState, type ReactNode } from 'react';
import type { CaseIndicatorView, CoverageData, CoverageRowView, GapView, ReviewView } from '../api';
import { Badge, Notice } from '../components';
import { AssumptionAnswer, isCaseAssumption } from './AssumptionAnswer';

/**
 * Requirement coverage (Review redesign, Stages R5 and R7). Rows come from the stored requirement-to-case map and nothing is
 * recalculated here. Coverage means a requirement is mapped to a test case; it says nothing about whether the case can be executed.
 * Three states with different meanings and different follow-up: Covered (a reliable mapping exists), Not confirmed (a mapping exists but
 * needs confirming) and Uncovered (nothing is mapped). Not confirmed is never drawn or labelled as Uncovered.
 *
 * Assumptions (analysis assumptions GAP-A and case assumptions GAP-D, which the cases raised) can be answered here. An assumption is shown
 * under every requirement whose linked test cases depend on it, as the backend resolved each case's dependencies (a person's link, else the
 * same words): an inferred association through those cases, never a claim that the requirement raised the assumption. Analysis assumptions
 * that reach no row are listed below the table; a case assumption no case resolves to any more (every case was linked elsewhere) is not shown.
 * Answers and links never change the coverage status.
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

/** What the coverage view needs to answer assumptions; absent, the table is shown without them. */
export interface AssumptionContext {
  gaps: GapView[]; cases: CaseIndicatorView[]; revision: number; base: string;
  onView: (v: ReviewView) => void; onReload: () => Promise<void>;
  /** Set by "Answer under Requirement coverage" on a test case: the gap to bring into view. */
  focus: { gapId: string; nonce: number } | null;
}

/** The DOM id of one assumption control (one per row it appears under, or the unlinked list). */
export const assumptionAnchor = (where: string, gapId: string): string => `assumption-${where}-${gapId}`;

export function ReviewCoverage({ coverage, assumptions }: { coverage: CoverageData; assumptions?: AssumptionContext }) {
  const [filter, setFilter] = useState<Filter>('all');
  // The cases of each assumption gap, exactly as the backend resolved every case's dependencies (links first, then the same words).
  const casesOf = useMemo(() => {
    const m = new Map<string, Set<string>>();
    for (const c of assumptions?.cases ?? []) for (const a of c.assumptions) if (a.gapId) m.set(a.gapId, (m.get(a.gapId) ?? new Set()).add(c.localCaseId));
    return m;
  }, [assumptions?.cases]);
  // A case assumption that no case resolves to any more has been replaced by links; it is not offered for answering.
  const gaps = useMemo(() => (assumptions?.gaps ?? []).filter((g) => g.kind === 'assumption' && (!isCaseAssumption(g) || casesOf.has(g.gapId))), [assumptions?.gaps, casesOf]);
  // Links people made, per gap, so they can be removed where the assumption is shown.
  const linksOf = useMemo(() => {
    const m = new Map<string, Array<{ localCaseId: string; text: string; by: string }>>();
    for (const c of assumptions?.cases ?? []) for (const a of c.assumptions) if (a.linked) m.set(a.linked.gapId, [...(m.get(a.linked.gapId) ?? []), { localCaseId: c.localCaseId, text: a.text, by: a.linked.by }]);
    return m;
  }, [assumptions?.cases]);
  const underRow = (r: CoverageRowView): GapView[] => gaps.filter((g) => r.cases.some((c) => casesOf.get(g.gapId)?.has(c.localCaseId)));
  const unlinked = coverage.available ? gaps.filter((g) => !coverage.rows.some((r) => underRow(r).includes(g))) : gaps;
  // The first place a focused gap is shown: a row in table order, else the unlinked list.
  const focusRow = assumptions?.focus ? coverage.rows.find((r) => underRow(r).some((g) => g.gapId === assumptions.focus!.gapId)) ?? null : null;
  useEffect(() => { if (assumptions?.focus && focusRow && filter !== 'all' && !(focusRow.inScope && focusRow.status === filter)) setFilter('all'); }, [assumptions?.focus?.nonce]); // eslint-disable-line react-hooks/exhaustive-deps
  const control = (g: GapView, where: string, focused: boolean) => assumptions && (
    <AssumptionAnswer key={`${where}-${g.gapId}`} gap={g} base={assumptions.base} revision={assumptions.revision} onView={assumptions.onView} onReload={assumptions.onReload}
      anchor={assumptionAnchor(where, g.gapId)} focusNonce={focused ? assumptions.focus!.nonce : undefined} links={linksOf.get(g.gapId) ?? []} />
  );
  if (!coverage.available) {
    return (
      <div className="panel stack" data-testid="coverage"><h2>Requirement coverage</h2><Notice kind="warn">{coverage.reason}</Notice>
        {unlinked.length > 0 && <UnlinkedAssumptions>{unlinked.map((g) => control(g, 'unlinked', assumptions?.focus?.gapId === g.gapId))}</UnlinkedAssumptions>}
      </div>
    );
  }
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
          {rows.map((r) => {
            const here = underRow(r);
            return (
              <tr key={r.requirementId} data-target={r.requirementId} data-status={r.status}>
                <td><strong>{r.requirementId}</strong></td>
                <td>
                  {r.requirement ?? <span className="muted">Not available</span>}
                  {assumptions && here.length > 0 && (
                    <div className="assumption-list" data-testid={`row-assumptions-${r.requirementId}`}>
                      <div className="small muted">Assumptions affecting associated test cases</div>
                      {here.map((g) => control(g, r.requirementId, focusRow?.requirementId === r.requirementId && assumptions.focus?.gapId === g.gapId))}
                    </div>
                  )}
                </td>
                <td><Cases row={r} /></td>
                <td><Badge kind={STATUS[r.status].kind}>{STATUS[r.status].label}</Badge>{r.status === 'not-confirmed' && <div className="muted small">Mapped, needs confirming</div>}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {unlinked.length > 0 && <UnlinkedAssumptions>{unlinked.map((g) => control(g, 'unlinked', !focusRow && assumptions?.focus?.gapId === g.gapId))}</UnlinkedAssumptions>}
    </div>
  );
}

function UnlinkedAssumptions({ children }: { children: ReactNode }) {
  return (
    <section className="stack" data-testid="unlinked-assumptions" aria-label="Assumptions not linked to a requirement">
      <h3 className="small-h">Assumptions not linked to a requirement</h3>
      <p className="hint">No test case linked to a requirement above depends on these assumptions, so they appear under no requirement. They can still be answered. When a case relies on one of them in other words, link that case's dependency to it from the case (Test cases).</p>
      {children}
    </section>
  );
}
