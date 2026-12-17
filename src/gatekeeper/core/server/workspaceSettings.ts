import path from 'node:path';
import { z } from 'zod';
import type { GatekeeperConfig } from '../config';
import { readJsonIfExists, writeJsonAtomic } from '../publish/store';

/**
 * Workspace-wide settings a person switches in the V2 header. Stored beside the project's artifacts (the compatibility inspector
 * lists the file as "not a story folder"), so a choice survives a restart. Only large-context mode lives here today: its starting
 * value is GATEKEEPER_LARGE_CONTEXT, and a choice made in the Workspace replaces it from then on. Commands outside the Workspace
 * keep reading the setting from the configuration.
 */
export const WORKSPACE_SETTINGS_FILE = 'workspace-settings.json';

const Stored = z.object({ largeContext: z.boolean(), updatedBy: z.string().min(1).max(200), updatedAt: z.string().min(1) }).strict();
type Stored = z.infer<typeof Stored>;

export interface LargeContextState {
  enabled: boolean;
  /** `workspace`: switched in the Workspace; `configuration`: GATEKEEPER_LARGE_CONTEXT (or its default, off). */
  source: 'workspace' | 'configuration';
  updatedBy: string | null;
  updatedAt: string | null;
  /** Set when the stored file could not be read; the configuration value is used until the switch is used again. */
  problem: string | null;
}

export class WorkspaceSettings {
  private stored: Stored | null = null;
  private problem: string | null = null;
  private readonly file: string;

  /**
   * `generation` is the configuration object every service of the Workspace shares (the per-project and per-story copies are
   * shallow), so applying the stored choice to it reaches every stage that reads `largeContext`.
   */
  constructor(artifactRoot: string, private readonly generation: GatekeeperConfig['generation'], private readonly now: () => Date = () => new Date()) {
    this.file = path.join(artifactRoot, WORKSPACE_SETTINGS_FILE);
    let raw: unknown = null;
    try { raw = readJsonIfExists(this.file); } catch { this.problem = `${WORKSPACE_SETTINGS_FILE} could not be read; the configured value is used.`; }
    if (raw !== null) {
      const parsed = Stored.safeParse(raw);
      if (parsed.success) this.stored = parsed.data;
      else this.problem = `${WORKSPACE_SETTINGS_FILE} is not recognized; the configured value is used.`;
    }
    if (this.stored) this.generation.largeContext = this.stored.largeContext;
  }

  largeContext(): LargeContextState {
    return {
      enabled: this.generation.largeContext === true,
      source: this.stored ? 'workspace' : 'configuration',
      updatedBy: this.stored?.updatedBy ?? null,
      updatedAt: this.stored?.updatedAt ?? null,
      problem: this.stored ? null : this.problem,
    };
  }

  /** Stores the choice first, then applies it, so a failed write changes nothing. */
  setLargeContext(enabled: boolean, actor: string): LargeContextState {
    const next: Stored = { largeContext: enabled, updatedBy: actor, updatedAt: this.now().toISOString() };
    writeJsonAtomic(this.file, next);
    this.stored = next;
    this.problem = null;
    this.generation.largeContext = enabled;
    return this.largeContext();
  }
}
