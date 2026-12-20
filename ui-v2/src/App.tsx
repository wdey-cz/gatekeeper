import logoUrl from '../../ui/assets/GateKeeper.webp';
import { useEffect, useState } from 'react';
import { errorText, Notice, PublishDialog } from './components';
import { put, type BudgetState, type LargeContextState } from './api';
import { AppProvider, useApp, useWorkspace, WorkspaceProvider, type Area } from './state';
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

/** One Workspace-wide on/off switch in the header (a checkbox styled as a switch). The backend refuses a change while a job is running. */
function HeaderSwitch({ label, on, busy, title, problem, onToggle }: { label: string; on: boolean; busy: boolean; title: string; problem: string | null; onToggle: (on: boolean) => Promise<void> }) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const toggle = async (next: boolean) => {
    setSaving(true); setError(null);
    try { await onToggle(next); } catch (e) { setError(errorText(e)); } finally { setSaving(false); }
  };
  return (
    <span className="lc-switch">
      <label className={`lc-toggle${on ? ' on' : ''}`} title={`${title}${busy ? '\nWait until the running job finishes to change it.' : ''}`}>
        <input type="checkbox" role="switch" aria-label={label} aria-checked={on} checked={on} disabled={busy || saving} onChange={(e) => void toggle(e.target.checked)} />
        <span className="lc-track" aria-hidden="true"><span className="lc-thumb" /></span>
        {label}
      </label>
      {(error ?? problem) && <span className="lc-error" role="alert">{error ?? problem}</span>}
    </span>
  );
}

const changedBy = (s: { updatedBy: string | null; updatedAt: string | null }) => s.updatedBy ? `Last changed by ${s.updatedBy}${s.updatedAt ? ` on ${new Date(s.updatedAt).toLocaleString()}` : ''}.` : '';

/**
 * Workspace-wide large-context switch. On: reference documents reach analysis, design and review whole (instead of an outline and
 * selected chunks) and execution may receive more reference data. It applies to runs and executions started afterwards.
 */
function LargeContextSwitch({ initial, busy }: { initial: LargeContextState; busy: boolean }) {
  const [state, setState] = useState(initial);
  useEffect(() => setState(initial), [initial]);
  const origin = state.source === 'workspace' ? changedBy(state) : 'Set by GATEKEEPER_LARGE_CONTEXT (default off).';
  const title = `Large context ${state.enabled ? 'on' : 'off'}. On: reference documents go to analysis, design and review whole, for 1M-token models; off: as an outline with selected parts. Applies to runs and executions started afterwards. ${origin}`;
  return <HeaderSwitch label="Large context" on={state.enabled} busy={busy} title={title} problem={state.problem}
    onToggle={async (enabled) => setState(await put<LargeContextState>('/api/settings/large-context', { enabled }))} />;
}

/** Unlock budget: hovering lists the budget cap of each kind of session; while on, every cap is ∞ (no cap). */
function BudgetSwitch({ initial, busy }: { initial: BudgetState; busy: boolean }) {
  const [state, setState] = useState(initial);
  useEffect(() => setState(initial), [initial]);
  const caps = state.caps.map((c) => `${c.label}: ${state.unlocked ? '∞' : c.usd === null ? 'unknown (invalid setting)' : `$${c.usd}`}${c.note && !state.unlocked ? ` (${c.note})` : ''}`).join('\n');
  const title = `Unlock budget ${state.unlocked ? 'on: sessions run without a budget cap' : 'off: each session stops at its budget cap'}.\n${caps}\nApplies to sessions started afterwards; timeouts and guards still apply. ${state.unlocked ? changedBy(state) : 'Caps are set in .env (GATEKEEPER_*_MAX_BUDGET_USD).'}`;
  return <HeaderSwitch label="Unlock budget" on={state.unlocked} busy={busy} title={title} problem={state.problem}
    onToggle={async (unlocked) => setState(await put<BudgetState>('/api/settings/budget', { unlocked }))} />;
}

/**
 * The product of this tab (P.2, terminology P.3): the registered Gatekeeper products by their display names. It decides knowledge, the
 * reference library, applications, environments and the local story and run history; it never decides an Azure DevOps project. Switching
 * changes only this tab (another tab keeps its own product) and is remembered for the Workspace's next start. An unavailable product can
 * still be selected; the page then shows why.
 */
function ProjectSelect() {
  const w = useWorkspace();
  const list = w.projects?.projects ?? [];
  const current = list.find((p) => p.id === w.projectId);
  return (
    <label className="project-select" title={`The product of this tab: its knowledge, reference library, applications and story history. Azure DevOps projects are chosen separately.${current && !current.available ? `\n${current.problem ?? 'Not available.'}` : current && current.executionReady === false ? '\nExecution is not set up yet for this product (onboarding).' : ''}`}>
      <select aria-label="Product" data-testid="project-select" value={w.projectId ?? ''} onChange={(e) => w.switchProject(e.target.value)}>
        {list.map((p) => <option key={p.id} value={p.id}>{p.displayName}{!p.available ? ' (unavailable)' : p.executionReady === false ? ' (execution not set up)' : ''}</option>)}
      </select>
    </label>
  );
}

/** What each kind of job is doing, for the Workspace-wide activity indicator ("Generating test cases in SM1"). */
const JOB_ACTIVITY: Record<string, string> = {
  analyze: 'Analyzing the story', generate: 'Generating test cases', review: 'Reviewing test cases', publish: 'Publishing to Azure DevOps',
  'execution-plan': 'Planning an execution', 'execution-run': 'Running an execution', 'execution-story': 'Preparing an execution story', 'execution-story-run': 'Running an execution story',
  'playwright-plan': 'Planning Playwright tests', 'execution-playwright-plan': 'Planning Playwright tests', 'playwright-generate': 'Generating Playwright tests',
  'playwright-run': 'Running Playwright tests', 'execution-playwright-execute': 'Running Playwright tests',
};

/** The shared job queue's running job, in whichever project owns it, and how many jobs are waiting. Only one job runs at a time. */
function ActivityChip() {
  const { activity } = useWorkspace();
  if (!activity.length) return null;
  const first = activity[0];
  const waiting = activity.filter((j) => j.state === 'queued').length - (first.state === 'queued' ? 1 : 0);
  const text = `${first.state === 'queued' ? 'Waiting: ' : ''}${JOB_ACTIVITY[first.kind] ?? first.kind} in ${first.projectName}${waiting > 0 ? ` (+${waiting} waiting)` : ''}`;
  return <span className="chip workspace-activity" role="status" data-testid="workspace-activity" title={activity.map((j) => `${j.state === 'running' ? 'Running' : 'Waiting'}: ${JOB_ACTIVITY[j.kind] ?? j.kind} in ${j.projectName}`).join('\n')}>{text}</span>;
}

function Shell() {
  const a = useApp();
  const w = useWorkspace();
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
            {settings?.project && !w.projects && <span className="project" title="The project this Workspace was started for">{settings.project.displayName}</span>}
            {w.projects && <ProjectSelect />}
          </div>
          <span className="header-actions">
            <ActivityChip />
            {a.resolved && <span className="chip" data-testid="current-story">Story #{a.resolved.storyId}{a.runId ? ` · run ${a.runId}` : ''}</span>}
            {settings?.largeContext && <LargeContextSwitch initial={settings.largeContext} busy={!!busy} />}
            {settings?.budget && <BudgetSwitch initial={settings.budget} busy={!!busy} />}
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

/** One project scope per selection: selecting a project (also the same one again) starts its state afresh from its own data. */
function ProjectScope() {
  const w = useWorkspace();
  return <AppProvider key={w.revision} projectId={w.projectId}><Shell /></AppProvider>;
}

export function App() { return <WorkspaceProvider><ProjectScope /></WorkspaceProvider>; }
