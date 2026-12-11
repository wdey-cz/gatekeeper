import { useState } from 'react';
import { get, runUrl, type CoverageClass, type TraceabilityResponse, type TraceTarget, type WorkspaceView } from '../api';
import { useApp } from '../App';
import { Badge, ErrorBox, Notice, Section, Spinner, useLoad } from '../components';

/** The deterministic requirement traceability of the selected run (read-only; no model is called). */
export function useTraceability() {
  const { storyId, runId } = useApp();
  return useLoad(storyId && runId ? () => get<TraceabilityResponse>(`${runUrl(storyId, runId)}/workspace/traceability`) : null, [storyId, runId]);
}

export const CLASS_LABEL: Record<CoverageClass, string> = { full: 'Full', partial: 'Partial', uncovered: 'Uncovered', review: 'Needs review' };
const CLASS_TONE: Record<CoverageClass, 'ok' | 'info' | 'bad' | 'warn'> = { full: 'ok', partial: 'info', uncovered: 'bad', review: 'warn' };

/** Plain-language explanations of the reason codes recorded in traceability.json. */
export const REASON_TEXT: Record<string, string> = {
  'claim-without-linked-case': 'The generator claimed coverage, but no generated case is linked to this requirement.',
  'no-claim': 'The generator recorded no coverage claim for this requirement.',
  blocked: 'The requirement is marked blocked, or every linked case is blocked.',
  'assumption-only': 'Only cases that depend on assumptions are linked, so coverage cannot be confirmed.',
  'requirement-not-explicit': 'This requirement was inferred (assumed or unknown); the story does not state it.',
  'claim-contradicts-links': 'The generator said uncovered, yet confirmed cases are linked to it.',
  'review-unavailable': 'No valid independent review is available to confirm the claim.',
  'no-review-verdict': 'The independent review gave no verdict for this requirement.',
  'review-disagrees': "The independent review disagrees with the generator's claim.",
  'coverage-file-mismatch': 'The stored coverage record disagrees with the case links.',
  'review-finding': 'An independent review finding names this requirement or one of its cases.',
  'no-target-source-refs': 'The requirement has no source reference, so a case cannot be matched to it.',
  'source-refs-uncorroborated': 'The linked cases do not cite the same place in the story as the requirement does.',
  'no-expected-results': 'No linked, confirmed case has a step with an expected result.',
};
export const FLAG_TEXT: Record<string, string> = {
  blocked: 'blocked', 'assumption-dependent': 'depends on assumptions', 'no-steps': 'has no steps', 'no-expected-results': 'no step has an expected result',
  'disposition-reuse': 'reuses an existing case', 'disposition-extend': 'extends an existing case', 'unknown-target-id': 'names a requirement that does not exist',
  'only-out-of-scope-targets': 'covers only out-of-scope requirements',
};
export const reasonText = (code: string): string => REASON_TEXT[code] ?? code;

const refText = (r: { workItemId: number; field: string; section: string | null; commentId: number | null }): string =>
  `#${r.workItemId} ${r.field.replace('Microsoft.VSTS.Common.', '')}${r.section ? ` · ${r.section}` : ''}${r.commentId !== null ? ` · comment ${r.commentId}` : ''}`;
const pct = (n: number | null): string => (n === null ? '—' : `${n}%`);

/**
 * Requirement traceability: which requirements and scenarios have which test cases, how sure the mapping is,
 * and why a target needs a human look. It describes the cases as generated. Mapped is not passed: nothing here
 * says a test was executed or succeeded.
 */
export function TraceabilityPanel({ view }: { view: WorkspaceView }) {
  const trace = useTraceability();
  const [onlyAttention, setOnlyAttention] = useState(false);
  if (trace.loading && !trace.data) return <Spinner />;
  if (trace.error) return <ErrorBox error={trace.error} />;
  if (!trace.data) return null;
  const { record, source, notes } = trace.data;
  const { summary } = record;
  const rows: TraceTarget[] = record.targets.filter((t) => !onlyAttention || t.coverageClass !== 'full');
  const edited = view.workspace.cases.filter((c) => c.originalContentHash && c.contentHash !== c.originalContentHash).map((c) => c.localCaseId);
  const rejected = view.workspace.cases.filter((c) => c.state === 'Excluded').map((c) => c.localCaseId);
  const orphans = record.cases.filter((c) => c.orphan);
  const suggested = record.cases.filter((c) => c.suggestedTargets.length > 0);

  return (
    <Section title="Requirement traceability" count={`${summary.counts.full} full · ${summary.counts.partial} partial · ${summary.counts.uncovered} uncovered · ${summary.counts.review} need review`} testId="traceability">
      <div className="stack">
        <Notice tone="info">Traceability shows which test cases are mapped to which requirements. It does not show whether any test was run or passed.</Notice>
        {source === 'computed' && <Notice tone="info">Computed from this run's stored records when you opened the page ({notes.join(' ') || 'no stored record'}). Nothing was saved.</Notice>}
        {(edited.length > 0 || rejected.length > 0) && <Notice tone="warn">
          This view describes the cases as generated.
          {edited.length > 0 && <> Edited since generation: {edited.join(', ')}.</>}
          {rejected.length > 0 && <> Rejected (still shown as mapped here): {rejected.join(', ')}.</>}
          {' '}The table below, "Coverage per target", is recomputed from your working copy.
        </Notice>}
        <div className="row" data-testid="trace-summary">
          <Badge tone="ok">Full {summary.counts.full} ({pct(summary.percent.full)})</Badge>
          <Badge tone="info">Partial {summary.counts.partial}</Badge>
          <Badge tone="bad">Uncovered {summary.counts.uncovered} ({pct(summary.percent.uncovered)})</Badge>
          <Badge tone="warn">Needs review {summary.counts.review} ({pct(summary.percent.needsReview)})</Badge>
          <span className="muted small">of {summary.inDenominator} in-scope target(s){summary.outOfScopeExcluded > 0 ? `; ${summary.outOfScopeExcluded} out-of-scope not counted` : ''}. Full is a floor: anything uncertain is counted under "needs review", never as covered.</span>
        </div>
        <label className="check"><input type="checkbox" checked={onlyAttention} onChange={(e) => setOnlyAttention(e.target.checked)} />Only targets that are not full</label>
        <table className="table compact" data-testid="trace-table">
          <thead><tr><th>Target</th><th>Coverage</th><th>Linked cases</th><th>Why</th></tr></thead>
          <tbody>{rows.map((t) => (
            <tr key={t.targetId} data-testid={`trace-${t.targetId}`} className={t.coverageClass === 'full' ? undefined : 'gap'}>
              <td className="mono">{t.targetId}{!t.inDenominator && <div className="muted small">out of scope</div>}
                {t.sourceRefs.length > 0 && <div className="muted small">{t.sourceRefs.map(refText).join('; ')}</div>}</td>
              <td><Badge tone={CLASS_TONE[t.coverageClass]}>{CLASS_LABEL[t.coverageClass]}</Badge>{t.uncertain && <div className="muted small">uncertain</div>}</td>
              <td>{t.cases.length ? t.cases.map((c) => (
                <div key={c.localCaseId} className="small"><span className="mono">{c.localCaseId}</span>{' '}
                  {c.corroboration ? <span className="muted">cites the same place in the story{c.corroboration === 'field' ? ' (field only)' : ''}</span> : <span className="muted">declared by the generator only</span>}
                  {c.blocked && <> · <Badge tone="warn">blocked</Badge></>}{c.assumptionDependent && <> · <Badge tone="warn">assumption</Badge></>}
                </div>)) : <span className="muted">none</span>}
                {t.existingTestCaseIds.length > 0 && <div className="muted small">Existing ADO case(s) {t.existingTestCaseIds.join(', ')} listed for information; they do not count toward coverage.</div>}</td>
              <td className="small">{t.reasons.length ? <ul>{t.reasons.map((r) => <li key={r}>{reasonText(r)}</li>)}</ul> : <span className="muted">No concerns found. Still check that the cases really exercise it.</span>}
                {t.reviewFindingIds.length > 0 && <div className="muted">Review finding(s): {t.reviewFindingIds.join(', ')}</div>}</td>
            </tr>))}</tbody>
        </table>
        {orphans.length > 0 && <Notice tone="warn" >Cases not linked to any requirement: {orphans.map((c) => c.localCaseId).join(', ')}.</Notice>}
        {suggested.length > 0 && <div className="small" data-testid="trace-suggested">
          <strong>Possible links to check</strong> (the case cites the same place as the requirement but does not declare it; not counted as coverage):
          <ul>{suggested.map((c) => <li key={c.localCaseId}><span className="mono">{c.localCaseId}</span> → {c.suggestedTargets.join(', ')}</li>)}</ul>
        </div>}
        <p className="muted small">{record.basis.note}</p>
      </div>
    </Section>
  );
}
