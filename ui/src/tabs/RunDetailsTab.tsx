import { useState } from 'react';
import { OverviewTab } from './OverviewTab';
import { AnalyzeTab } from './AnalyzeTab';

/**
 * Stage 1: the former Overview and Analyze tabs, kept whole behind one secondary tab so no run information,
 * log, raw fetched data, AI analysis or diagnostic is removed. The primary workflow is "Generate Test Cases".
 */
export function RunDetailsTab() {
  const [view, setView] = useState<'overview' | 'analysis'>('overview');
  return (
    <div className="stack" data-testid="details">
      <p className="muted small">Run diagnostics: previous runs, progress, usage, design readiness, the story as fetched, and the AI analysis. Nothing here is needed to generate or approve test cases.</p>
      <div className="toolbar" role="group" aria-label="Run details view">
        <button className={view === 'overview' ? undefined : 'secondary'} aria-pressed={view === 'overview'} onClick={() => setView('overview')} data-testid="details-overview">Runs and diagnostics</button>
        <button className={view === 'analysis' ? undefined : 'secondary'} aria-pressed={view === 'analysis'} onClick={() => setView('analysis')} data-testid="details-analysis">Story data and AI analysis</button>
      </div>
      {view === 'overview' ? <OverviewTab /> : <AnalyzeTab />}
    </div>
  );
}
