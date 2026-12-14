import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { get, post, setActiveAdoProject, setActiveProjectId, setActivePublishProject, type Job, type Overview, type RunSummary, type Settings, type StoryRow } from './api';
import { errorText } from './components';

export type Area = 'generate' | 'review' | 'execute' | 'failures' | 'publish' | 'resources' | 'history' | 'diagnostics' | 'settings';

/** A story ID, or a work item address that names one. Anything else is no story. */
export function storyIdOf(raw: string): number | null {
  const t = raw.trim();
  const m = /^\d{1,10}$/.test(t) ? t : /\/_workitems\/edit\/(\d{1,10})(?:[/?#].*)?$/.exec(t)?.[1];
  const n = m ? Number(m) : 0;
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

export interface Resolved { storyId: number; adoProject: string | null; input: string; title?: string | null }

/** The Azure DevOps project a work item URL names (null for a bare ID or anything else). */
export function urlProjectOf(raw: string): string | null {
  const m = /^https:\/\/dev\.azure\.com\/[^/]+\/([^/]+)\/_workitems\/edit\/\d{1,10}(?:[/?#].*)?$/i.exec(raw.trim());
  if (!m) return null;
  try { return decodeURIComponent(m[1]); } catch { return null; }
}

/**
 * What is sent to the server for a story. A URL is sent as typed. A bare ID is sent as typed when one Azure DevOps project is
 * configured; with several, it becomes the canonical work item address of the project the person selected, so the server
 * resolves it in that project (it still validates the organization and project).
 */
export function storyRequestInput(raw: string, organization: string | null, adoProject: string | null, multi: boolean): string {
  const t = raw.trim();
  if (!multi || !/^\d{1,10}$/.test(t) || !organization || !adoProject) return t;
  return `https://dev.azure.com/${encodeURIComponent(organization)}/${encodeURIComponent(adoProject)}/_workitems/edit/${t}`;
}

interface Ctx {
  settings: Settings | null; settingsError: string | null;
  area: Area; go: (a: Area) => void;
  storyInput: string; setStoryInput: (s: string) => void;
  /** The Azure DevOps project chosen in Generate (one of the configured projects). */
  adoProject: string | null; setAdoProject: (p: string) => void; adoProjects: string[];
  /** The project the story was generated under (source information only; never changed in Publish). Null when no run records it. */
  sourceProject: string | null;
  /** The project chosen in Publish as the publication destination. Separate from Generate's adoProject. */
  publishProject: string | null; setPublishProject: (p: string) => void;
  /** An execution to show when Execute opens (set when coming from Failures). */
  focusExecution: string | null; setFocusExecution: (id: string | null) => void;
  resolved: Resolved | null; resolveStory: (input?: string) => Promise<Resolved | null>; resolving: boolean; resolveError: string | null;
  runs: RunSummary[]; runId: string; setRunId: (id: string) => void; reloadRuns: () => Promise<void>;
  overview: Overview | null;
  recent: StoryRow[]; reloadRecent: () => void;
  job: Job | null; follow: (j: Job) => void; cancelJob: () => void; startJob: (kind: 'analyze' | 'generate', body: unknown) => Promise<void>; jobError: string | null;
  /** Continues a stopped run from the stage that stopped it, with answers when it is waiting for them. Fetch is never repeated by the backend. */
  retryRun: (runId: string, answers?: Array<{ questionId: string; answer: string }>) => Promise<void>;
  tick: number; bump: () => void;
  openRun: (storyInput: string, runId: string, area?: Area) => Promise<void>;
}
const C = createContext<Ctx | null>(null);
export const useApp = (): Ctx => { const c = useContext(C); if (!c) throw new Error('outside AppProvider'); return c; };

export function AppProvider({ children }: { children: ReactNode }) {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const [area, go] = useState<Area>('generate');
  const [storyInput, setStoryInput] = useState('');
  const [adoChoice, setAdoChoice] = useState<string | null>(null);
  const [focusExecution, setFocusExecution] = useState<string | null>(null);
  const adoProjects = useMemo(() => (settings?.adoProjects?.length ? settings.adoProjects.map((p) => p.project) : settings?.ado?.project ? [settings.ado.project] : []), [settings]);
  const adoProject = adoChoice && adoProjects.includes(adoChoice) ? adoChoice : adoProjects[0] ?? null;
  // With several Azure DevOps projects the first settings answer names no project, so it only says that one must be chosen. Once a
  // project is chosen (or a story of one is opened) the settings are read again for that project: its connection, write status
  // and any real configuration problem.
  const refreshSettings = useCallback(() => { get<Settings>('/api/settings').then(setSettings).catch(() => undefined); }, []);
  const setAdoProject = useCallback((p: string) => { setAdoChoice(p); setActiveAdoProject(p); refreshSettings(); }, [refreshSettings]);
  const [resolved, setResolved] = useState<Resolved | null>(null);
  // The publication destination is chosen per story in Publish; it starts as the story's own project and never changes Generate's choice.
  const [publishChoice, setPublishChoice] = useState<{ storyId: number; project: string } | null>(null);
  const sourceProject = resolved?.adoProject ? adoProjects.find((p) => p.toLowerCase() === resolved.adoProject!.toLowerCase()) ?? resolved.adoProject : null;
  const publishProject = publishChoice && resolved && publishChoice.storyId === resolved.storyId && adoProjects.includes(publishChoice.project) ? publishChoice.project : (sourceProject && adoProjects.includes(sourceProject) ? sourceProject : adoProject);
  const setPublishProject = useCallback((p: string) => { if (resolved) setPublishChoice({ storyId: resolved.storyId, project: p }); }, [resolved]);
  useEffect(() => { setActivePublishProject(publishProject); }, [publishProject]);
  const [resolving, setResolving] = useState(false);
  const [resolveError, setResolveError] = useState<string | null>(null);
  const [runs, setRuns] = useState<RunSummary[]>([]);
  const [runId, setRunId] = useState('');
  const [overview, setOverview] = useState<Overview | null>(null);
  const [recent, setRecent] = useState<StoryRow[]>([]);
  const [job, setJob] = useState<Job | null>(null);
  const [jobError, setJobError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const timer = useRef<number | null>(null);
  const bump = useCallback(() => setTick((t) => t + 1), []);

  useEffect(() => {
    get<Settings>('/api/settings').then((s) => { setActiveProjectId(s.project?.id ?? null); setSettings(s); }).catch((e) => setSettingsError(errorText(e)));
  }, []);
  const reloadRecent = useCallback(() => { get<StoryRow[]>('/api/stories').then(setRecent).catch(() => undefined); }, []);
  useEffect(reloadRecent, [reloadRecent]);

  const resolveStory = useCallback(async (input?: string): Promise<Resolved | null> => {
    const text = (input ?? storyInput).trim();
    setResolveError(null);
    if (!text) { setResolveError('Enter an Azure DevOps story URL or ID.'); return null; }
    setResolving(true);
    try {
      const multi = adoProjects.length > 1;
      const named = urlProjectOf(text);
      const wanted = named && adoProjects.some((p) => p.toLowerCase() === named.toLowerCase()) ? adoProjects.find((p) => p.toLowerCase() === named.toLowerCase())! : adoProject;
      if (multi && wanted) setActiveAdoProject(wanted);
      const r = await post<{ storyId: number; project: string | null; input: string }>('/api/story/resolve', { input: storyRequestInput(text, settings?.ado?.organization ?? settings?.storyScope?.organization ?? null, wanted, multi) });
      if (r.project && adoProjects.includes(r.project)) setAdoChoice(r.project);
      setActiveAdoProject(r.project ?? null);
      if (multi) refreshSettings();
      const next = { storyId: r.storyId, adoProject: r.project ?? null, input: r.input ?? text };
      setResolved(next);
      // Display aid only: a read-only title lookup. Any failure leaves the story without a title and is never an error.
      void post<{ title: string | null }>('/api/story/title', { input: next.input }).then((t) => {
        if (t?.title) setResolved((cur) => (cur && cur.storyId === next.storyId && cur.input === next.input ? { ...cur, title: t.title } : cur));
      }).catch(() => undefined);
      return next;
    } catch (e) { setResolved(null); setActiveAdoProject(null); setResolveError(errorText(e)); return null; }
    finally { setResolving(false); }
  }, [storyInput, adoProjects, adoProject, settings, refreshSettings]);

  const reloadRuns = useCallback(async () => {
    if (!resolved) { setRuns([]); setRunId(''); return; }
    const r = await get<RunSummary[]>(`/api/stories/${resolved.storyId}/runs`).catch(() => [] as RunSummary[]);
    setRuns(r);
    setRunId((cur) => (cur && r.some((x) => x.runId === cur) ? cur : r.at(-1)?.runId ?? ''));
  }, [resolved]);
  useEffect(() => { void reloadRuns(); }, [reloadRuns, tick]);

  useEffect(() => {
    setOverview(null);
    if (resolved && runId) get<Overview>(`/api/stories/${resolved.storyId}/runs/${encodeURIComponent(runId)}`).then(setOverview).catch(() => setOverview(null));
  }, [resolved, runId, tick]);

  const stop = () => { if (timer.current) { window.clearTimeout(timer.current); timer.current = null; } };
  const poll = useCallback((id: string) => {
    get<Job>(`/api/jobs/${id}`).then((j) => {
      setJob(j);
      if (j.state === 'queued' || j.state === 'running') { timer.current = window.setTimeout(() => poll(id), 800); return; }
      if (j.runId) setRunId(j.runId);
      bump(); reloadRecent();
    }).catch((e) => setJobError(errorText(e)));
  }, [bump, reloadRecent]);
  const follow = useCallback((j: Job) => { stop(); setJob(j); setJobError(null); poll(j.jobId); }, [poll]);
  useEffect(() => stop, []);
  const cancelJob = useCallback(() => { if (job) post(`/api/jobs/${job.jobId}/cancel`, {}).catch((e) => setJobError(errorText(e))); }, [job]);

  const startJob = useCallback(async (kind: 'analyze' | 'generate', body: unknown) => {
    setJobError(null);
    try { follow(await post<Job>(`/api/jobs/${kind}`, body)); } catch (e) { setJobError(errorText(e)); }
  }, [follow]);

  const retryRun = useCallback(async (rid: string, answers?: Array<{ questionId: string; answer: string }>) => {
    setJobError(null);
    if (!resolved) return;
    try { follow(await post<Job>(`/api/stories/${resolved.storyId}/runs/${encodeURIComponent(rid)}/pipeline/retry`, answers ? { answers } : {})); } catch (e) { setJobError(errorText(e)); }
  }, [follow, resolved]);

  const openRun = useCallback(async (input: string, rid: string, to: Area = 'review') => {
    setStoryInput(input);
    const r = await resolveStory(input);
    if (r) { setRunId(rid); go(to); }
  }, [resolveStory]);

  const value = useMemo<Ctx>(() => ({
    settings, settingsError, area, go, storyInput, setStoryInput, adoProject, setAdoProject, adoProjects, sourceProject, publishProject, setPublishProject, focusExecution, setFocusExecution, resolved, resolveStory, resolving, resolveError, runs, runId, setRunId, reloadRuns, overview,
    recent, reloadRecent, job, follow, cancelJob, startJob, jobError, retryRun, tick, bump, openRun,
  }), [settings, settingsError, area, storyInput, adoProject, setAdoProject, adoProjects, sourceProject, publishProject, setPublishProject, focusExecution, resolved, resolveStory, resolving, resolveError, runs, runId, reloadRuns, overview, recent, reloadRecent, job, follow, cancelJob, startJob, jobError, retryRun, tick, bump, openRun]);
  return <C.Provider value={value}>{children}</C.Provider>;
}
