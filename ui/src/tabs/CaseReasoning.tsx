import { get, runUrl, type WorkingCase, type WorkspaceView } from '../api';
import { useApp } from '../App';
import { Badge, useLoad } from '../components';
import { CLASS_LABEL, FLAG_TEXT, reasonText, useTraceability } from './TraceabilityPanel';

type ClaimRecord = { targetId: string; status: string; reason: string };
const refText = (r: { workItemId: number; field: string; section: string | null; commentId: number | null }): string =>
  `#${r.workItemId} ${r.field.replace('Microsoft.VSTS.Common.', '')}${r.section ? ` · ${r.section}` : ''}${r.commentId !== null ? ` · comment ${r.commentId}` : ''}`;

/**
 * "Why this case exists", for a reviewer who does not need to know how the cases were generated. Everything
 * shown is already recorded: the case itself, the generator's reason for each target it covers, the independent
 * review and the deterministic traceability. It is read-only and collapsed by default so it never crowds the
 * case content.
 */
export function CaseReasoning({ view, wc }: { view: WorkspaceView; wc: WorkingCase }) {
  const { storyId, runId } = useApp();
  const design = useLoad(storyId && runId ? () => get<{ design: { coverage?: ClaimRecord[] } | null }>(`${runUrl(storyId, runId)}/design`) : null, [storyId, runId]);
  const trace = useTraceability();
  const c = wc.case;
  const targetIds = [...c.requirementIds, ...c.scenarioIds];
  const claims = new Map((design.data?.design?.coverage ?? []).map((x) => [x.targetId, x]));
  const rows = new Map(view.coverage.map((r) => [r.targetId, r]));
  const traced = new Map((trace.data?.record.targets ?? []).map((t) => [t.targetId, t]));
  const tcase = trace.data?.record.cases.find((x) => x.localCaseId === wc.localCaseId);
  const findings = view.workspace.findings.filter((f) => f.testCaseIds.includes(wc.localCaseId));
  const edited = wc.originalContentHash !== null && wc.contentHash !== wc.originalContentHash;

  return (
    <details className="section" data-testid="case-reasoning">
      <summary>Why this case exists</summary>
      <div className="section-body stack">
        <div><strong>Purpose.</strong> {c.objective || <span className="muted">No objective recorded.</span>} <Badge>{c.category}</Badge></div>
        {edited && <div className="muted small">Edited since generation. The reasoning below describes the original generation; compare with the original to see what changed.</div>}

        <div>
          <strong>What it covers</strong>
          {targetIds.length === 0 && <div className="muted small">Not linked to any requirement or scenario.</div>}
          <ul className="small">{targetIds.map((id) => {
            const row = rows.get(id);
            const claim = claims.get(id);
            const t = traced.get(id);
            const link = t?.cases.find((x) => x.localCaseId === wc.localCaseId);
            return (
              <li key={id} data-testid={`reasoning-${id}`}>
                <span className="mono">{id}</span>{row ? ` — ${row.text}` : ''}
                {t && <> <Badge tone={t.coverageClass === 'full' ? 'ok' : t.coverageClass === 'uncovered' ? 'bad' : t.coverageClass === 'partial' ? 'info' : 'warn'}>{CLASS_LABEL[t.coverageClass]}</Badge></>}
                {link && <div className="muted">{link.corroboration ? 'This case cites the same place in the story as the requirement.' : 'The link is declared by the generator; nothing in the case independently confirms it.'}</div>}
                {claim && <div className="muted">Generator: {claim.reason}</div>}
                {row?.reviewComment && <div className="muted">Independent review ({row.reviewStatus}): {row.reviewComment}</div>}
                {t && t.reasons.length > 0 && <div className="muted">Why the target needs a human look: {t.reasons.map(reasonText).join(' ')}</div>}
              </li>);
          })}</ul>
          {tcase && tcase.suggestedTargets.length > 0 && <div className="small">It also cites the same place as {tcase.suggestedTargets.join(', ')} without declaring a link; worth checking.</div>}
          {tcase && tcase.flags.length > 0 && <div className="muted small">Notes: {tcase.flags.map((f) => FLAG_TEXT[f] ?? f).join('; ')}.</div>}
        </div>

        <div>
          <strong>Source references</strong>
          {c.sourceRefs.length ? <ul className="small">{c.sourceRefs.map((r, i) => <li key={i}>{refText(r)}</li>)}</ul> : <div className="muted small">None recorded.</div>}
        </div>

        <div>
          <strong>New, reused or extended.</strong> <Badge>{c.disposition}</Badge>{c.existingTestCaseIds.length > 0 && <> existing ADO case(s) {c.existingTestCaseIds.join(', ')}</>}
          <div className="small">{c.dispositionRationale}</div>
        </div>

        <div>
          <strong>Assumptions, blockers and uncertainty</strong>
          {c.assumptionDependencies.length + c.blockers.length === 0 && !c.feasibilityNotes ? <div className="muted small">None recorded.</div> : (
            <ul className="small">
              {c.assumptionDependencies.map((a, i) => <li key={`a${i}`}>Depends on an assumption: {a}</li>)}
              {c.blockers.map((b, i) => <li key={`b${i}`}>Blocked: {b}</li>)}
              {c.feasibilityNotes && <li>Feasibility ({c.executionFeasibility}): {c.feasibilityNotes}</li>}
            </ul>)}
        </div>

        {findings.length > 0 && <div>
          <strong>Independent review findings</strong>
          <ul className="small">{findings.map((f) => <li key={f.findingId}><Badge tone={f.severity === 'major' ? 'bad' : f.severity === 'minor' ? 'warn' : 'info'}>{f.severity}</Badge> <span className="mono">{f.findingId}</span> {f.description}{f.resolution ? <span className="muted"> (resolved: {f.resolution.kind})</span> : <span className="muted"> (open)</span>}</li>)}</ul>
        </div>}
      </div>
    </details>
  );
}
