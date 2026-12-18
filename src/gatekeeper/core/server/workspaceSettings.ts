import path from 'node:path';
import { z } from 'zod';
import type { GatekeeperConfig } from '../config';
import { readJsonIfExists, writeJsonAtomic } from '../publish/store';

/**
 * Workspace-wide settings a person switches in the V2 header. Stored beside the project's artifacts (the compatibility inspector
 * lists the file as "not a story folder"), so a choice survives a restart.
 * - Large-context mode: its starting value is GATEKEEPER_LARGE_CONTEXT, and a choice made in the Workspace replaces it from then on.
 * - Unlock budget: off unless switched on here; while on, Claude sessions start without a budget cap (runtime/claude.ts).
 * Commands outside the Workspace keep reading the configuration and always keep their budget caps.
 */
export const WORKSPACE_SETTINGS_FILE = 'workspace-settings.json';

const Change = { updatedBy: z.string().min(1).max(200), updatedAt: z.string().min(1) };
// The large-context fields stay at the top level, as first written; the budget switch is its own section.
const Stored = z.object({
  largeContext: z.boolean().optional(),
  updatedBy: Change.updatedBy.optional(),
  updatedAt: Change.updatedAt.optional(),
  budget: z.object({ unlocked: z.boolean(), ...Change }).strict().optional(),
}).strict();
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

export interface BudgetState {
  /** True: sessions run without a budget cap. */
  unlocked: boolean;
  updatedBy: string | null;
  updatedAt: string | null;
  problem: string | null;
}

export class WorkspaceSettings {
  private stored: Stored = {};
  private problem: string | null = null;
  private readonly file: string;

  /**
   * `generation` is the configuration object every service of the Workspace shares (the per-project and per-story copies are
   * shallow), so applying the stored choice to it reaches every stage that reads `largeContext`.
   */
  constructor(artifactRoot: string, private readonly generation: GatekeeperConfig['generation'], private readonly now: () => Date = () => new Date()) {
    this.file = path.join(artifactRoot, WORKSPACE_SETTINGS_FILE);
    let raw: unknown = null;
    try { raw = readJsonIfExists(this.file); } catch { this.problem = `${WORKSPACE_SETTINGS_FILE} could not be read; the configured values are used.`; }
    if (raw !== null) {
      const parsed = Stored.safeParse(raw);
      if (parsed.success) this.stored = parsed.data;
      else this.problem = `${WORKSPACE_SETTINGS_FILE} is not recognized; the configured values are used.`;
    }
    if (this.stored.largeContext !== undefined) this.generation.largeContext = this.stored.largeContext;
  }

  largeContext(): LargeContextState {
    const set = this.stored.largeContext !== undefined;
    return {
      enabled: this.generation.largeContext === true,
      source: set ? 'workspace' : 'configuration',
      updatedBy: set ? this.stored.updatedBy ?? null : null,
      updatedAt: set ? this.stored.updatedAt ?? null : null,
      problem: set ? null : this.problem,
    };
  }

  budget(): BudgetState {
    const b = this.stored.budget;
    return { unlocked: b?.unlocked === true, updatedBy: b?.updatedBy ?? null, updatedAt: b?.updatedAt ?? null, problem: b ? null : this.problem };
  }

  /** Stores the choice first, then applies it, so a failed write changes nothing. */
  setLargeContext(enabled: boolean, actor: string): LargeContextState {
    this.save({ ...this.stored, largeContext: enabled, updatedBy: actor, updatedAt: this.now().toISOString() });
    this.generation.largeContext = enabled;
    return this.largeContext();
  }

  setBudgetUnlocked(unlocked: boolean, actor: string): BudgetState {
    this.save({ ...this.stored, budget: { unlocked, updatedBy: actor, updatedAt: this.now().toISOString() } });
    return this.budget();
  }

  private save(next: Stored): void {
    writeJsonAtomic(this.file, Stored.parse(next));
    this.stored = next;
    this.problem = null;
  }
}
