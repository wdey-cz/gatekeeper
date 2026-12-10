import type { Analysis, SourceRef, Statement } from '../schemas/analysis';
import type { Dossier, ItemRole, WorkItemSnapshot } from '../schemas/dossier';
import type { ValidationIssue } from '../validation/analysis';

export interface RunSummary {
  storyId: number;
  runId: string;
  status: string;
  model: string | null;
  durationMs: number | null;
  numTurns: number | null;
  costUsd: number | null;
  toolCallCount: number;
  permissionDenials: number;
  artifactDir: string | null;
}

/** Neutralizes untrusted text for Markdown/console output: no raw HTML, no table breaks, no control chars. */
export function safe(text: string | null | undefined, max = 0): string {
  let s = (text ?? '').replace(/[\u0000-\u0008\u000B-\u001F\u007F\u001B]/g, '').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  if (max > 0 && s.length > max) s = `${s.slice(0, max - 1)}…`;
  return s;
}

export const cell = (text: string | null | undefined, max = 0): string => safe(text, max).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');

export function refText(r: SourceRef): string {
  const field = r.field === 'Microsoft.VSTS.Common.AcceptanceCriteria' ? 'AC'
    : r.field === 'System.Description' ? 'Description'
      : r.field === 'Comment' ? `Comment ${r.commentId ?? '?'}` : r.field;
  return `#${r.workItemId} ${field}${r.section ? ` / ${r.section}` : ''}`;
}

const refs = (list: SourceRef[]): string => (list.length > 0 ? ` _(${list.map(refText).map((t) => safe(t)).join('; ')})_` : '');

function statements(list: Statement[]): string[] {
  if (list.length === 0) return ['- _None identified._'];
  return list.map((s) => `- **[${s.classification}]** ${safe(s.text)}${refs(s.sourceRefs)}`);
}

const ROLE_SECTIONS: Array<{ role: ItemRole; heading: string }> = [
  { role: 'root', heading: 'Root story' },
  { role: 'ancestor', heading: 'Ancestors (feature / epic)' },
  { role: 'child', heading: 'Children' },
  { role: 'direct-link', heading: 'Direct links' },
  { role: 'depth-2', heading: 'Depth 2 (links of linked items)' },
  { role: 'beyond-depth', heading: 'Beyond traversal depth (referenced only)' },
  { role: 'suite-case', heading: 'Cases fetched from candidate suites' },
  { role: 'unlinked', heading: 'Other fetched items' },
];

function inventoryTable(items: WorkItemSnapshot[]): string[] {
  const lines = ['| ID | Type | State | Title | Relationship path | Retrieval |', '|---|---|---|---|---|---|'];
  for (const i of items) {
    lines.push(`| ${i.id} | ${cell(i.type ?? '?')} | ${cell(i.state ?? '?')} | ${cell(i.title ?? '(not retrieved)', 80)} | ${cell(i.discoveryPath ?? '-')} | ${cell(i.retrievalStatus)}${i.notes.length ? ` (${cell(i.notes.join('; '), 80)})` : ''} |`);
  }
  return lines;
}

export function renderReport(dossier: Dossier, analysis: Analysis | null, issues: ValidationIssue[], run: RunSummary): string {
  const root = dossier.items.find((i) => i.id === dossier.rootId);
  const out: string[] = [];
  out.push(`# SM1 analysis: #${dossier.rootId} ${safe(root?.title ?? '(root not retrieved)')}`, '');
  out.push(`- Status: **${run.status}**`);
  out.push(`- Type / product / state: ${safe(root?.type ?? '?')} / ${safe(root?.product ?? '?')} / ${safe(root?.state ?? '?')} (revision ${dossier.rootRevision ?? '?'})`);
  out.push(`- Source: ${root?.sourceUrl ?? '-'}`);
  out.push(`- Run: ${run.runId}; model ${run.model ?? '?'}; ${run.durationMs !== null ? `${Math.round(run.durationMs / 1000)} s` : '?'}; ${run.numTurns ?? '?'} turns; ${run.toolCallCount} ADO tool calls; ${run.permissionDenials} permission denials`);
  if (run.costUsd !== null) out.push(`- CLI-reported cost estimate: $${run.costUsd.toFixed(2)} (reported by the CLI; how it maps to your plan's usage is not verified)`);
  out.push(`- Retrieved at: ${dossier.retrievedAt}`, '');

  out.push('## Connected ticket inventory', '');
  for (const section of ROLE_SECTIONS) {
    const list = dossier.items.filter((i) => i.role === section.role);
    if (list.length === 0) continue;
    out.push(`### ${section.heading} (${list.length})`, '', ...inventoryTable(list), '');
  }
  if (dossier.artifactLinks.length > 0) {
    out.push(`Artifact links (commits, pull requests, builds, releases; not work items): ${dossier.artifactLinks.length}`, '');
  }

  out.push('### Wider-search candidates (inferred, not explicit links)', '');
  if (dossier.searchCandidates.length === 0) out.push('_None retrieved._', '');
  else {
    out.push('| ID | Type | State | Title | Already linked |', '|---|---|---|---|---|');
    for (const c of dossier.searchCandidates) out.push(`| ${c.id} | ${cell(c.type ?? '?')} | ${cell(c.state ?? '?')} | ${cell(c.title ?? '?', 80)} | ${c.alreadyLinked ? 'yes' : 'no'} |`);
    out.push('');
  }

  out.push('## Existing test coverage', '');
  out.push(dossier.testPlan
    ? `Plan: ${safe(dossier.testPlan.name)} (planId ${dossier.testPlan.planId}, rootSuiteId ${dossier.testPlan.rootSuiteId ?? '?'})`
    : 'Plan: not found in this run.', '');
  if (dossier.existingCoverage.length === 0) out.push('_No existing test cases found._', '');
  else {
    out.push('| Test case | Title | State | Linked to story | Suites (test points) | Steps retrieved |', '|---|---|---|---|---|---|');
    for (const c of dossier.existingCoverage) {
      const suites = c.suites.map((s) => `${s.suiteId} (${s.testPointIds.join(', ') || '-'})`).join('; ') || '-';
      out.push(`| ${c.testCaseId} | ${cell(c.title ?? '?', 70)} | ${cell(c.state ?? '?')} | ${c.linkedToRoot ? `yes (${cell(c.linkTypes.join(', '))})` : 'no'} | ${cell(suites)} | ${c.stepsRetrieved ? 'yes' : 'no'} |`);
    }
    out.push('');
  }

  if (analysis) {
    out.push('### Candidate suites (agent assessment)', '');
    if (analysis.suiteCandidates.length === 0) out.push('_None proposed._');
    for (const s of analysis.suiteCandidates) {
      const path = dossier.suites.find((x) => x.suiteId === s.suiteId)?.path ?? '?';
      out.push(`- ${s.suiteId} ${safe(path)} — **${s.confidence}**: ${safe(s.rationale)}`);
    }
    out.push('', '### Coverage assessment (agent, from case steps)', '');
    if (analysis.existingCoverage.length === 0) out.push('_None._');
    for (const c of analysis.existingCoverage) {
      out.push(`- **${c.testCaseId}** ${safe(c.title)} (${safe(c.relationship)}) covers [${c.coversScenarioIds.join(', ') || 'none'}]: ${safe(c.assessment)}`);
    }
    out.push('');

    out.push('## Requirement analysis', '');
    out.push('### Business objective', '', ...statements([analysis.businessObjective]), '');
    out.push('### Current behavior', '', ...statements(analysis.currentBehavior), '');
    out.push('### Requested behavior', '', ...statements(analysis.requestedBehavior), '');
    out.push('### Explicit scenarios', '');
    for (const s of analysis.scenarios) {
      out.push(`**${s.scenarioId}: ${safe(s.title)}**${refs(s.sourceRefs)}`, '');
      for (const step of s.steps) out.push(`- ${step.keyword} ${safe(step.text)}`);
      out.push('');
    }
    out.push('### Requirements', '', '| ID | Class | Scope | Requirement | Scenarios | Sources |', '|---|---|---|---|---|---|');
    for (const r of analysis.requirements) {
      out.push(`| ${r.localId} | ${r.classification} | ${r.scope} | ${cell(r.text)} | ${r.scenarioIds.join(', ') || '-'} | ${cell(r.sourceRefs.map(refText).join('; ') || '-')} |`);
    }
    out.push('');
    out.push('### In scope', '', ...statements(analysis.inScope), '');
    out.push('### Out of scope', '', ...statements(analysis.outOfScope), '');
    out.push('### Dependencies', '', ...statements(analysis.dependencies), '');
    out.push('### Impacted areas', '', ...statements(analysis.impactedAreas), '');
    out.push('### Regression risks', '', ...statements(analysis.regressionRisks), '');
    out.push('### Conflicts', '');
    if (analysis.conflicts.length === 0) out.push('- _None identified._');
    for (const c of analysis.conflicts) out.push(`- ${safe(c.description)}${refs(c.sourceRefs)}${c.suggestedResolution ? ` Suggested: ${safe(c.suggestedResolution)}` : ''}`);
    out.push('', '### Assumptions', '', ...statements(analysis.assumptions), '');
    out.push('### Unknowns and open questions', '', ...statements(analysis.unknowns), '');
    out.push('### Related context', '');
    for (const r of analysis.relatedContext) out.push(`- #${r.workItemId} (${r.relevance}): ${safe(r.summary)}`);
    out.push('', '### Summary', '', safe(analysis.summary), '');
  } else {
    out.push('## Requirement analysis', '', '_No valid analysis was produced. See validation and runtime errors below._', '');
  }

  out.push('## Validation', '');
  out.push(`Root AC scenarios extracted deterministically: ${dossier.rootScenarios.length}${dossier.rootScenarios.length ? ` (${dossier.rootScenarios.map((s) => `"${safe(s.title)}"`).join('; ')})` : ''}`);
  const errors = issues.filter((i) => i.severity === 'error');
  const warns = issues.filter((i) => i.severity === 'warning');
  out.push(`Schema and reference checks: ${errors.length} error(s), ${warns.length} warning(s). Passing these checks does not prove the analysis is complete.`, '');
  for (const i of issues) out.push(`- ${i.severity.toUpperCase()} ${cell(i.path)}: ${safe(i.message)}`);
  if (issues.length) out.push('');

  out.push('## Retrieval limitations', '');
  const c = dossier.completeness;
  out.push(`- Root fetched with relations: ${c.rootFetched ? 'yes' : 'NO'}; root comments complete: ${c.rootCommentsComplete ? 'yes' : 'NO'}; direct links complete: ${c.directLinksComplete ? 'yes' : 'NO'}; ancestors complete: ${c.ancestorsComplete ? 'yes' : 'NO'}; test plan found: ${c.testPlanFound ? 'yes' : 'NO'}; suites listed: ${c.suitesListed ? 'yes' : 'NO'}`);
  out.push(`- Dossier complete: **${c.complete ? 'yes' : 'no'}**`);
  const attachments = dossier.items.reduce((n, i) => n + i.attachments.length, 0);
  if (attachments > 0) out.push(`- ${attachments} attachment(s)/embedded image(s) were not downloaded (not approved in this milestone).`);
  if (c.omittedIds.length > 0) out.push(`- Omitted work items: ${c.omittedIds.map((o) => `${o.id} (${safe(o.reason)})`).join('; ')}`);
  for (const w of dossier.retrievalWarnings) out.push(`- ${safe(w)}`);
  for (const n of analysis?.retrievalNotes ?? []) out.push(`- Agent note: ${safe(n)}`);
  const spilled = dossier.toolCalls.filter((t) => t.spilled);
  if (spilled.length) out.push(`- ${spilled.length} tool result(s) exceeded the MCP output limit and were spilled to file (${spilled.filter((t) => t.spillRead).length} read deterministically).`);
  if (run.artifactDir) out.push('', `Artifacts: ${run.artifactDir}`);
  return `${out.join('\n')}\n`;
}
