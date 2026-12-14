import { useState } from 'react';
import { Notice } from '../components';
import { useApp } from '../state';
import { Publish } from './Publish';
import { PublishStories } from './PublishStories';
import { useWorkspace } from './Review';

/**
 * Publish (GateKeeper V2): a separate step right after Review, before Execute. It hosts the existing publication screen unchanged: the
 * destination selection, the preview, the typed confirmations and the write gate (`ADO_ALLOW_WRITES`, authorized
 * reviewers, plan hash approval) are all the existing ones. Nothing here runs by itself: publishing is never started
 * by Review, by Execute or by an execution finishing, and this tab only reads until a person confirms an action.
 */
export function PublishTab() {
  const a = useApp();
  const ws = useWorkspace();
  // Without an open story, or when the person asks to change it, the stories with approved cases are listed. Choosing one opens it here.
  const [choosing, setChoosing] = useState(false);
  if (!a.resolved || !a.runId || choosing) return <PublishStories onPicked={() => setChoosing(false)} />;
  return (
    <div className="stack">
      <div className="panel"><h1>Publish <span className="muted small">Story #{a.resolved.storyId} · run {a.runId}</span> <button className="secondary small" onClick={() => setChoosing(true)}>Change story</button></h1>
        <p className="muted">Publish the approved test cases to Azure DevOps. Nothing is published until you approve and confirm each step here.</p></div>
      {ws.error && <Notice kind="bad">{ws.error}</Notice>}
      {ws.none && <Notice kind="warn">This run has not been opened for review yet, so there are no approved cases to publish. Approve cases in Review first. <button className="link" onClick={() => a.go('review')}>Go to Review</button></Notice>}
      {ws.view && <Publish ws={ws} />}
    </div>
  );
}
