import { readFileSync } from 'node:fs';
import type { ProjectContext } from './context';

/** The marker of every value the owner has not supplied yet (P.3): search the repository for it to list every open onboarding item. */
export const ONBOARDING_MARKER = 'TODO(onboarding)';

export interface OnboardingStatus {
  /** At least one execution environment is set up and declared synthetic, so execution can be planned. */
  executionReady: boolean;
  /** What is still missing, in plain words (names and paths only, never values). Empty when onboarding is complete. */
  items: string[];
}

/**
 * P.3: what a product still lacks, derived from its validated context and its knowledge files (never from the onboarding checklist, so it
 * cannot go stale). Shown by `gatekeeper doctor`, the Workspace Settings area and the product selector. Reporting only: the execution
 * readiness checks that refuse execution are the existing ones.
 */
export function onboardingStatus(ctx: ProjectContext): OnboardingStatus {
  const items: string[] = [];
  const executionReady = ctx.environments.some((e) => e.synthetic);
  if (!ctx.environments.length) items.push('No execution environment is set up yet, so execution is refused.');
  else if (!executionReady) items.push('No execution environment is declared synthetic, so execution plans are blocked by data protection.');
  for (const a of ctx.applications) if (!a.productAliases.length) items.push(`Application ${a.displayName} has no product mapping yet, so work items are not matched to it.`);
  for (const k of [...ctx.knowledge.analysis, ...ctx.knowledge.execution]) {
    let text = '';
    try { text = readFileSync(k.absolute, 'utf8'); } catch { continue; }
    if (text.includes(ONBOARDING_MARKER)) items.push(`Knowledge file ${k.path} still has onboarding placeholders.`);
  }
  return { executionReady, items };
}
