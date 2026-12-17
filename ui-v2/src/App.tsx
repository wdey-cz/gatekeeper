import logoUrl from '../../ui/assets/GateKeeper.webp';
import { useEffect, useState } from 'react';
import { errorText, Notice, PublishDialog } from './components';
import { put, type LargeContextState } from './api';
import { AppProvider, useApp, type Area } from './state';
import { Execute } from './areas/Execute';
import { Results } from './areas/Results';
import { PublishTab } from './areas/PublishTab';
import { Generate } from './areas/Generate';
import { Diagnostics, History, Resources, SettingsArea } from './areas/More';
import { Review } from './areas/Review';

export { storyIdOf } from './state';

const PRIMARY: Array<{ id: Area; label: string }> = [
  { id: 'generate', label: 'Generate' }, { id: 'review', label: 'Review' }, { id: 'publish', label: 'Publish' }, { id: 'execute', label: 'Execute' }, { id: 'results', label: 'Results' },
];
const SECONDARY: Array<{ id: Area; label: string }> = [{ id: 'resources', label: 'References' }, { id: 'history', label: 'History' }, { id: 'diagnostics', label: 'Diagnostics' }, { id: 'settings', label: 'Settings' }];

/** Up to two initials of the signed-in operating system account (display only). */
const initials = (actor: string): string => {
  const parts = actor.split(/[\s._@-]+/).filter(Boolean);
  return ((parts[0]?.[0] ?? '') + (parts[1]?.[0] ?? parts[0]?.[1] ?? '')).toUpperCase() || '?';
};

/**
 * Workspace-wide large-context switch. On: reference documents reach analysis, design and review whole (instead of an outline and
 * selected chunks) and execution may receive more reference data. It applies to runs and executions started afterwards; the
 * backend refuses a change while a job is running.
 */
function LargeContextSwitch({ initial, busy }: { initial: LargeContextState; busy: boolean }) {
  const [state, setState] = useState(initial);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => setState(initial), [initial]);
  const toggle = async (enabled: boolean) => {
    setSaving(true); setError(null);
    try { setState(await put<LargeContextState>('/api/settings/large-context', { enabled })); } catch (e) { setError(errorText(e)); } finally { setSaving(false); }
  };
  const origin = state.source === 'workspace' && state.updatedBy ? `Last changed by ${state.updatedBy}${state.updatedAt ? ` on ${new Date(state.updatedAt).toLocaleString()}` : ''}.` : 'Set by GATEKEEPER_LARGE_CONTEXT (default off).';
  const title = `Large context ${state.enabled ? 'on' : 'off'}. On: reference documents go to analysis, design and review whole, for 1M-token models; off: as an outline with selected parts. Applies to runs and executions started afterwards. ${origin}${busy ? ' Wait until the running job finishes to change it.' : ''}`;
  return (
    <span className="lc-switch">
      <label className={`lc-toggle${state.enabled ? ' on' : ''}`} title={title}>
        <input type="checkbox" role="switch" aria-label="Large context" aria-checked={state.enabled} checked={state.enabled} disabled={busy || saving} onChange={(e) => void toggle(e.target.checked)} />
        <span className="lc-track" aria-hidden="true"><span className="lc-thumb" /></span>
        Large context
      </label>
      {(error ?? state.problem) && <span className="lc-error" role="alert">{error ?? state.problem}</span>}
    </span>
  );
}

function Shell() {
  const a = useApp();
  const { settings } = a;
  const busy = a.job && (a.job.state === 'queued' || a.job.state === 'running');
  // The publication dialog stays until Close is pressed for that job.
  const [closedJob, setClosedJob] = useState('');
  const showPublish = !!a.job && a.job.kind === 'publish' && a.job.jobId !== closedJob;
  return (
    <>
      <header className="header">
        <div className="header-inner">
          <div className="brand">
            <span className="brand-logo"><img src={logoUrl} alt="Gatekeeper" /></span>
            <span className="version-chip">V2</span>
            {settings?.project && <span className="project" title="The project this Workspace was started for">{settings.project.displayName}</span>}
          </div>
          <span className="header-actions">
            {a.resolved && <span className="chip" data-testid="current-story">Story #{a.resolved.storyId}{a.runId ? ` · run ${a.runId}` : ''}</span>}
            {settings?.largeContext && <LargeContextSwitch initial={settings.largeContext} busy={!!busy} />}
            {SECONDARY.map((s) => <button key={s.id} className={`toplink${a.area === s.id ? ' current' : ''}`} aria-current={a.area === s.id ? 'page' : undefined} onClick={() => a.go(s.id)}>{s.label}</button>)}
            {settings && <span className="avatar" title={settings.actor} aria-label={`Signed in as ${settings.actor}`}>{initials(settings.actor)}</span>}
          </span>
        </div>
        <nav className="tabs" aria-label="Workflow">
          {PRIMARY.map((t) => <button key={t.id} className={`tab${a.area === t.id ? ' active' : ''}`} aria-current={a.area === t.id ? 'page' : undefined} onClick={() => a.go(t.id)}>{t.label}</button>)}
        </nav>
      </header>
      {showPublish && <PublishDialog job={a.job!} onCancel={a.cancelJob} onClose={() => setClosedJob(a.job!.jobId)} />}
      {busy && a.area !== 'generate' && !showPublish && <div className="activity" role="status">{a.job!.kind} is {a.job!.state}{a.job!.stage ? ` · ${a.job!.stage}` : ''} <button className="link" onClick={a.cancelJob}>Cancel</button></div>}
      <main className="main">
        {a.settingsError && <Notice kind="bad">{a.settingsError}</Notice>}
        {settings && a.area === 'generate' && <Generate />}
        {settings && a.area === 'review' && <Review />}
        {settings && a.area === 'execute' && <Execute />}
        {settings && a.area === 'results' && <Results />}
        {settings && a.area === 'publish' && <PublishTab />}
        {settings && a.area === 'resources' && <Resources />}
        {settings && a.area === 'history' && <History />}
        {settings && a.area === 'diagnostics' && <Diagnostics />}
        {settings && a.area === 'settings' && <SettingsArea />}
      </main>
    </>
  );
}

export function App() { return <AppProvider><Shell /></AppProvider>; }
