/**
 * Milestone R.5: the configuration of SM1's Milestone 4A browser capability check, owned by the SM1
 * project layer. It is the only configuration that requires the two historical SM1 applications and the
 * Devtest-only rule, so it does not belong in the generic browser core.
 *
 * Everything generic (settings sources, URL validation against the trusted policy, profile resolution,
 * budgets) stays in src/gatekeeper/core/browser/config.ts and is reused unchanged here. The validation
 * rules, messages and setting names are the same as before the move.
 */
import {
  BrowserConfigError, browserEnvSources, invalid, loadEnvironmentBrowserConfig,
  type AppTarget, type BrowserCheckConfig,
} from '../../../gatekeeper/core/browser/config';
import type { EnvironmentPolicy } from '../../../gatekeeper/core/browser/environments';
import type { ProjectContext } from '../../../gatekeeper/projects/context';
import { defaultProjectContext } from '../../../gatekeeper/projects/registry';

/** The SM1 Milestone 4A browser check needs both historical targets. */
export type Sm1BrowserCheckConfig = BrowserCheckConfig & { orion: AppTarget; compass: AppTarget };

/** Browser capability check (Milestone 4A): Devtest only, selected by SM1_EXECUTION_ENV=devtest. The discovery sequence is SM1's (Orion, then Compass). */
export function loadBrowserCheckConfig(source: Record<string, string | undefined> = browserEnvSources(), repoRoot = process.cwd(), policy?: EnvironmentPolicy, project: ProjectContext = defaultProjectContext()): Sm1BrowserCheckConfig {
  if (!project.capabilities.includes('browser-check') || !project.profile.browserCheckEnvironments.includes('devtest')) throw new BrowserConfigError(`The browser capability check is not available for project ${project.id}.`);
  const environment = (source.SM1_EXECUTION_ENV ?? '').trim().toLowerCase();
  if (environment !== 'devtest') throw invalid(source, 'SM1_EXECUTION_ENV', (name) => `${name} must be "devtest" for the browser check (got "${source.SM1_EXECUTION_ENV ?? ''}").`);
  const cfg = loadEnvironmentBrowserConfig('devtest', source, repoRoot, policy, project);
  const orion = cfg.apps.orion;
  const compass = cfg.apps.compass;
  if (!orion || !compass) throw new BrowserConfigError(`The Milestone 4A discovery sequence needs the Orion and Compass applications; project ${project.id} does not define them.`);
  return { ...cfg, orion, compass };
}
