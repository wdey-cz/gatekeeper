import { useEffect, useRef, useState } from 'react';
import { featureUrls, get, getText, linkUrl, type ExecutionStoryView, type FeatureTestData, type StoryFeature } from '../api';
import { Badge, errorText } from '../components';

/**
 * The Gherkin feature files of a saved execution story (read-only), one collapsible row per feature. Everything shown is what the backend sends:
 * the Gherkin text and the per-feature test-data mapping (which also carries the ADO test case IDs) are fetched from the existing read-only
 * routes, never built here, and the download links point at the same routes. Counts are read off the stored scenarios. A downloaded copy is
 * never read back, so editing it cannot change the story. A supplied test data value is not shown.
 */

type Mapping = { state: 'loading' } | { state: 'ready'; data: FeatureTestData } | { state: 'error'; message: string };

function FeatureText({ url }: { url: string }) {
  const [text, setText] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const load = (open: boolean) => { if (open && text === null && !err) getText(url).then(setText).catch((e) => setErr(errorText(e))); };
  return (
    <details onToggle={(e) => load(e.currentTarget.open)}>
      <summary>Gherkin</summary>
      {err ? <p className="muted small">{err}</p> : text === null ? <p className="muted small">Loading…</p> : <pre className="mono small" style={{ whiteSpace: 'pre-wrap', overflowX: 'auto', margin: '4px 0' }}>{text}</pre>}
    </details>
  );
}

function FeatureData({ mapping }: { mapping: Mapping | undefined }) {
  return (
    <details>
      <summary>Test data mapping</summary>
      {!mapping || mapping.state === 'loading' ? <p className="muted small">Loading…</p> : mapping.state === 'error' ? <p className="muted small">{mapping.message}</p> : (
        <table className="small">
          <thead><tr><th>Scenario</th><th>Test case</th><th>ADO</th><th>Expected results</th><th>Data item</th><th>Status</th></tr></thead>
          <tbody>
            {mapping.data.scenarios.flatMap((s) => (s.data.length === 0
              ? [<tr key={s.testCaseId}><td>{s.scenario}</td><td className="mono">{s.testCaseId}</td><td>{s.adoTestCaseId ?? 'not published'}</td><td className="mono">{s.expectedResultIds.join(', ') || '-'}</td><td className="muted">no data</td><td>{s.scenarioStatus === 'unresolved' ? <Badge kind="warn">unresolved</Badge> : <Badge kind="ok">ready</Badge>}</td></tr>]
              : s.data.map((d, i) => (
                <tr key={`${s.testCaseId}-${d.name}`}>
                  <td>{i === 0 ? s.scenario : ''}</td><td className="mono">{i === 0 ? s.testCaseId : ''}</td><td>{i === 0 ? (s.adoTestCaseId ?? 'not published') : ''}</td><td className="mono">{i === 0 ? s.expectedResultIds.join(', ') || '-' : ''}</td>
                  <td>{d.name}{d.kind === 'credential' ? ' (credential)' : ''}</td>
                  <td><Badge kind={d.status === 'supplied' ? 'ok' : d.status === 'missing' ? 'warn' : 'neutral'}>{d.status}</Badge></td>
                </tr>
              ))))}
          </tbody>
        </table>
      )}
    </details>
  );
}

const adoOf = (m: Mapping | undefined, caseId: string): string => {
  if (!m || m.state === 'loading') return '…';
  if (m.state === 'error') return 'not available';
  const s = m.data.scenarios.find((x) => x.testCaseId === caseId);
  return s ? (s.adoTestCaseId === null ? 'not published' : String(s.adoTestCaseId)) : 'not available';
};

function Detail({ url, executionId, f, mapping }: { url: string; executionId: string; f: StoryFeature; mapping: Mapping | undefined }) {
  const u = featureUrls(url, executionId, f.file);
  return (
    <div className="stack" style={{ gap: 6 }} data-testid={`feature-${f.file}`}>
      {f.description && <p className="muted small" style={{ margin: 0 }}>{f.description}</p>}
      {mapping?.state === 'error' && <p className="muted small" style={{ margin: 0 }}>The ADO test case IDs could not be loaded: {mapping.message}</p>}
      <ul className="tight small" style={{ margin: 0 }}>
        {f.scenarios.map((s) => (
          <li key={s.case_id} data-testid={`feature-scenario-${s.case_id}`}>
            <span className="mono">{s.case_id}</span> · ADO <span className="mono">{adoOf(mapping, s.case_id)}</span> · {s.title}{' '}
            {s.status === 'unresolved' ? <Badge kind="warn">unresolved</Badge> : <Badge kind="ok">covered</Badge>}
            {s.reason && <span className="muted"> {s.reason}</span>}
            {s.status === 'covered' && <span className="muted"> · expected results <span className="mono">{s.then.flatMap((t) => t.expected_result_ids).join(', ') || 'none'}</span></span>}
          </li>
        ))}
      </ul>
      <FeatureText url={u.feature} />
      <FeatureData mapping={mapping} />
      <div className="row small" style={{ gap: 12 }}>
        <a href={linkUrl(u.feature)} download={`${f.file}.feature`} data-testid={`feature-download-${f.file}`}>Download .feature</a>
        <a href={linkUrl(u.data)} download={`${f.file}.json`} data-testid={`feature-data-download-${f.file}`}>Download test data</a>
      </div>
    </div>
  );
}

export function StoryFeatures({ url, view }: { url: string; view: ExecutionStoryView }) {
  const features = view.features ?? [];
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [mappings, setMappings] = useState<Record<string, Mapping>>({});
  const requested = useRef<Set<string>>(new Set());
  useEffect(() => { setOpen(new Set()); setMappings({}); requested.current = new Set(); }, [view.executionId]);
  // The mapping (it carries the ADO IDs) is fetched once per feature, the first time its row is opened.
  useEffect(() => {
    for (const f of features) {
      if (!open.has(f.file) || requested.current.has(f.file)) continue;
      requested.current.add(f.file);
      setMappings((m) => ({ ...m, [f.file]: { state: 'loading' } }));
      get<FeatureTestData>(featureUrls(url, view.executionId, f.file).data)
        .then((data) => setMappings((m) => ({ ...m, [f.file]: { state: 'ready', data } })))
        .catch((e) => setMappings((m) => ({ ...m, [f.file]: { state: 'error', message: errorText(e) } })));
    }
  }, [open, features, url, view.executionId]);

  if (features.length === 0) {
    return <p className="muted small" data-testid="feature-files-none">This execution story has no Gherkin feature files (it was made before they existed, or none were returned).</p>;
  }
  const scenarios = features.reduce((n, f) => n + f.scenarios.length, 0);
  const toggle = (file: string) => setOpen((prev) => { const next = new Set(prev); if (next.has(file)) next.delete(file); else next.add(file); return next; });
  return (
    <div className="stack" style={{ gap: 6 }} data-testid="feature-files">
      <div className="feature-head">
        <div>
          <h3>Feature files (Gherkin)</h3>
          <p className="muted small" style={{ margin: 0 }}>{features.length} feature{features.length === 1 ? '' : 's'} · {scenarios} scenario{scenarios === 1 ? '' : 's'}, one per approved test case. Read-only: rendered from the saved execution story.</p>
        </div>
        <div className="feature-actions">
          <button type="button" className="link small" data-testid="feature-expand-all" onClick={() => setOpen(new Set(features.map((f) => f.file)))}>Expand all</button>
          <button type="button" className="link small" data-testid="feature-collapse-all" onClick={() => setOpen(new Set())}>Collapse all</button>
          <a className="btn-outline" href={linkUrl(featureUrls(url, view.executionId, features[0].file).zip)} download data-testid="feature-zip" title="A downloaded copy is not read back and cannot change the story.">⤓ Download all (ZIP)</a>
        </div>
      </div>
      <table className="small feature-table" data-testid="feature-table">
        <thead><tr><th style={{ width: 32 }} aria-label="Expand or collapse" /><th>Feature</th><th>File</th><th className="num">Scenarios</th><th className="num">Test cases</th><th>Coverage</th></tr></thead>
        {features.map((f) => {
          const isOpen = open.has(f.file);
          const covered = f.scenarios.filter((s) => s.status === 'covered').length;
          const unresolved = f.scenarios.length - covered;
          const cases = new Set(f.scenarios.map((s) => s.case_id)).size;
          return (
            <tbody key={f.file}>
              <tr data-testid={`feature-row-${f.file}`}>
                <td><button type="button" className="small chevron" aria-expanded={isOpen} aria-controls={`feature-detail-${f.file}`} aria-label={`${isOpen ? 'Collapse' : 'Expand'} ${f.name}`} data-testid={`feature-toggle-${f.file}`} onClick={() => toggle(f.file)}>{isOpen ? '⌄' : '›'}</button></td>
                <td><strong>{f.name}</strong></td>
                <td className="mono">{f.file}.feature</td>
                <td className="num">{f.scenarios.length}</td>
                <td className="num">{cases}</td>
                <td>{covered > 0 && <Badge kind="ok">{covered} covered</Badge>}{' '}{unresolved > 0 && <Badge kind="warn">{unresolved} unresolved</Badge>}</td>
              </tr>
              {isOpen && <tr id={`feature-detail-${f.file}`}><td /><td colSpan={5}><Detail url={url} executionId={view.executionId} f={f} mapping={mappings[f.file]} /></td></tr>}
            </tbody>
          );
        })}
      </table>
    </div>
  );
}
