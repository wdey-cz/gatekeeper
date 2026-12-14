import logoUrl from '../../ui/assets/GateKeeper.webp';
import { useState } from 'react';
import { Notice, PublishDialog } from './components';
import { AppProvider, useApp, type Area } from './state';
import { Execute } from './areas/Execute';
import { Failures } from './areas/Failures';
import { PublishTab } from './areas/PublishTab';
import { Generate } from './areas/Generate';
import { Diagnostics, History, Resources, SettingsArea } from './areas/More';
import { Review } from './areas/Review';

export { storyIdOf } from './state';

const PRIMARY: Array<{ id: Area; label: string }> = [
  { id: 'generate', label: 'Generate' }, { id: 'review', label: 'Review' }, { id: 'publish', label: 'Publish' }, { id: 'execute', label: 'Execute' }, { id: 'failures', label: 'Failures' },
];
const SECONDARY: Array<{ id: Area; label: string }> = [{ id: 'resources', label: 'References' }, { id: 'history', label: 'History' }, { id: 'diagnostics', label: 'Diagnostics' }, { id: 'settings', label: 'Settings' }];

/** Up to two initials of the signed-in operating system account (display only). */
const initials = (actor: string): string => {
  const parts = actor.split(/[\s._@-]+/).filter(Boolean);
  return ((parts[0]?.[0] ?? '') + (parts[1]?.[0] ?? parts[0]?.[1] ?? '')).toUpperCase() || '?';
};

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
        {settings && a.area === 'failures' && <Failures />}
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
