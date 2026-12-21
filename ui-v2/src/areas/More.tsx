import { useEffect, useState } from 'react';
import { get, type RunSummary, type Settings } from '../api';
import { Badge, errorText, Notice } from '../components';
import { Library } from '../Library';
import { StoryResources } from '../StoryResources';
import { useApp } from '../state';

export function Resources() {
  const { resolved } = useApp();
  const [tab, setTab] = useState<'project' | 'story'>('project');
  return (
    <div className="stack">
      <div className="panel"><h1>References</h1><p className="muted">Background material that makes generated cases and plans more accurate: business rules, test data, conventions, linked pages and documents. A person approves each reference before anything can use it.</p></div>
      <nav className="subtabs" aria-label="Reference sections">
        <button className={`tab${tab === 'project' ? ' active' : ''}`} onClick={() => setTab('project')}>Product references</button>
        <button className={`tab${tab === 'story' ? ' active' : ''}`} onClick={() => setTab('story')}>Story references</button>
      </nav>
      {tab === 'project' ? <Library /> : <StoryResources storyId={resolved?.storyId ?? null} />}
    </div>
  );
}

export function History() {
  const a = useApp();
  const [rows, setRows] = useState<Array<{ storyId: number; runs: RunSummary[] }>>([]);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    (async () => {
      try {
        const out = [];
        for (const s of a.recent.slice(0, 30)) out.push({ storyId: s.storyId, runs: await get<RunSummary[]>(`/api/stories/${s.storyId}/runs`) });
        setRows(out);
      } catch (e) { setErr(errorText(e)); }
    })();
  }, [a.recent]);
  return (
    <div className="stack">
      <div className="panel"><h1>Run history</h1><p className="muted">Every earlier run stays available. Opening one never changes it.</p></div>
      {err && <Notice kind="bad">{err}</Notice>}
      {rows.length === 0 && <p className="muted">No runs yet.</p>}
      {rows.map((s) => (
        <div key={s.storyId} className="panel stack"><h3>Story #{s.storyId}</h3>
          <table className="grid"><thead><tr><th>Run</th><th>Started</th><th>Cases</th><th>Review</th><th /></tr></thead><tbody>
            {[...s.runs].reverse().map((r) => <tr key={r.runId}><td className="mono">{r.runId}</td><td>{r.startedAt ? new Date(r.startedAt).toLocaleString() : '–'}</td><td>{r.testCases}</td><td>{r.reviewStatus ?? (r.hasWorkspace ? 'in review' : 'not started')}</td>
              <td><button className="secondary small" onClick={() => void a.openRun(String(s.storyId), r.runId, 'review')}>Review</button> <button className="secondary small" onClick={() => void a.openRun(String(s.storyId), r.runId, 'execute')}>Execute</button></td></tr>)}
          </tbody></table></div>
      ))}
    </div>
  );
}

export function Diagnostics() {
  const { settings, resolved } = useApp();
  const c = settings?.configuration;
  return (
    <div className="stack">
      <div className="panel"><h1>Diagnostics</h1><p className="muted">What this installation is connected to. Values of secrets are never shown.</p></div>
      {settings?.adoError && <Notice kind={settings.multiProject && !resolved ? 'info' : 'bad'}>{settings.adoError}</Notice>}
      {(settings?.adoWarnings ?? []).map((w) => <Notice key={w} kind="warn">{w}</Notice>)}
      <div className="panel stack">
        <p>Azure DevOps: {settings?.ado ? <Badge kind="ok">configured</Badge> : <Badge kind="bad">not configured</Badge>} {settings?.ado && <span className="muted small">{settings.ado.organization} / {settings.ado.project} · access token {settings.ado.patConfigured ? 'present' : 'missing'}</span>}</p>
        <p>Writing to Azure DevOps: {settings?.ado?.writesEnabled ? <Badge kind="warn">switched on</Badge> : <Badge kind="ok">off (read-only)</Badge>}</p>
        {settings?.integrations && <ul>{Object.entries(settings.integrations).map(([k, v]) => <li key={k}>{k}: {String(v)}</li>)}</ul>}
      </div>
      {c && (
        <div className="panel stack"><h2>Configuration</h2>
          {c.conflicts.length > 0 && <Notice kind="bad">Conflicts: {c.conflicts.join('; ')}</Notice>}
          {c.unrecognized.length > 0 && <Notice kind="warn">Unrecognised settings: {c.unrecognized.join(', ')}</Notice>}
          <table className="grid"><thead><tr><th>Setting</th><th>Status</th><th>Source</th></tr></thead><tbody>{c.settings.map((s) => <tr key={s.name}><td>{s.name}</td><td>{s.status}</td><td>{s.source}</td></tr>)}</tbody></table>
        </div>
      )}
    </div>
  );
}

export function SettingsArea() {
  const { settings } = useApp();
  if (!settings) return null;
  return (
    <div className="stack">
      <div className="panel"><h1>Settings</h1><p className="muted">These are set outside the app, so nobody can switch on writing from here.</p></div>
      <div className="panel stack">
        <dl className="facts">
          <dt>Selected product</dt><dd data-testid="settings-product">{settings.project?.displayName}</dd>
          <dt>Signed in as</dt><dd>{settings.actor}</dd>
          <dt>Can approve changes to Azure DevOps</dt><dd>{settings.actorAuthorized ? 'Yes' : 'No'}</dd>
          <dt>Environments</dt><dd>{(settings.project?.environments ?? []).map((e) => e.displayName + (e.selectable ? '' : ' (not selectable)')).join(', ') || 'None set up yet'}</dd>
          {settings.project?.adoConfiguration && <><dt>Azure DevOps configuration</dt><dd data-testid="settings-ado-source">{settings.project.adoConfiguration.source === 'shared' ? 'Shared by every product' : 'This product\'s own'} ({settings.project.adoConfiguration.settings.join(', ')}){settings.ado ? ` · organization ${settings.ado.organization}` : settings.storyScope?.organization ? ` · organization ${settings.storyScope.organization}` : ''}</dd></>}
          {(settings.adoProjects?.length ?? 0) > 0 && <><dt>ADO projects</dt><dd data-testid="settings-ado-projects">{(settings.adoProjects ?? []).map((p, i) => `${p.project}${i === 0 && (settings.adoProjects?.length ?? 0) > 1 ? ' (default)' : ''}`).join(', ')}</dd></>}
          {settings.project?.onboarding && <><dt>Onboarding</dt><dd data-testid="settings-onboarding">{settings.project.onboarding.items.length ? <ul className="tight">{settings.project.onboarding.items.map((t) => <li key={t}>{t}</li>)}</ul> : 'Complete'}</dd></>}
        </dl>
        {settings.writeControls && <p className="muted small">{settings.writeControls}</p>}
      </div>
    </div>
  );
}
