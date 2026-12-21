import path from 'node:path';
import { z } from 'zod';
import { PIPELINE_ARTIFACTS_FOLDER, type GatekeeperConfig } from '../config';
import { readJsonIfExists, writeJsonAtomic } from '../publish/store';

/**
 * Workspace-wide settings, the same for every Gatekeeper project the Workspace serves (P.2), stored in one fixed file,
 * `pipeline_artifacts/workspace-settings.json`, whatever project the Workspace was started for or a person has selected:
 * - Large-context mode: its starting value is GATEKEEPER_LARGE_CONTEXT, and a choice made in the Workspace replaces it from then on.
 * - Unlock budget: off unless switched on here; while on, Claude sessions start without a budget cap (runtime/claude.ts).
 * - The remembered project: the project last selected in the header, used when the Workspace next starts without `--project`.
 * Commands outside the Workspace keep reading the configuration and always keep their budget caps.
 * Before P.2 the file was kept in SM1's artifact root; while the global file does not exist, that earlier file is read once and its
 * values start the global file. The earlier file is never changed or deleted.
 */
export const WORKSPACE_SETTINGS_FILE = 'workspace-settings.json';

/** The one Workspace-wide settings file. */
export const workspaceSettingsFile = (repoRoot: string): string => path.join(repoRoot, PIPELINE_ARTIFACTS_FOLDER, WORKSPACE_SETTINGS_FILE);

const Change = { updatedBy: z.string().min(1).max(200), updatedAt: z.string().min(1) };
// The large-context fields stay at the top level, as first written; the budget switch and the remembered project are their own sections.
const Stored = z.object({
  largeContext: z.boolean().optional(),
  updatedBy: Change.updatedBy.optional(),
  updatedAt: Change.updatedAt.optional(),
  budget: z.object({ unlocked: z.boolean(), ...Change }).strict().optional(),
  project: z.object({ id: z.string().min(1).max(64), ...Change }).strict().optional(),
}).strict();
type Stored = z.infer<typeof Stored>;

/** The project remembered in the global settings file, or null (no file, no remembered project, or a file that cannot be read). */
export function readRememberedProject(repoRoot: string): string | null {
  try {
    const parsed = Stored.safeParse(readJsonIfExists(workspaceSettingsFile(repoRoot)));
    return parsed.success ? parsed.data.project?.id ?? null : null;
  } catch { return null; }
}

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
  /** Every project configuration the Workspace serves; the first is the starting project's (it decides the effective value). */
  private readonly generations: Array<GatekeeperConfig['generation']> = [];

  /**
   * `generation` is the starting project's configuration object, shared by all of that project's services (the per-ADO-project and per-story
   * copies are shallow), so applying the stored choice to it reaches every stage that reads `largeContext`. Other projects join with `attach`.
   */
  constructor(files: { file: string; legacyFile?: string | null }, private readonly generation: GatekeeperConfig['generation'], private readonly now: () => Date = () => new Date()) {
    this.file = files.file;
    let raw: unknown = null;
    try { raw = readJsonIfExists(this.file); } catch { this.problem = `${WORKSPACE_SETTINGS_FILE} could not be read; the configured values are used.`; }
    if (raw === null && !this.problem && files.legacyFile) this.importLegacy(files.legacyFile);
    else if (raw !== null) {
      const parsed = Stored.safeParse(raw);
      if (parsed.success) this.stored = parsed.data;
      else this.problem = `${WORKSPACE_SETTINGS_FILE} is not recognized; the configured values are used.`;
    }
    this.attach(generation);
  }

  /**
   * Backward compatibility: the global file does not exist yet, so the Workspace-wide values of the earlier SM1 file (Large context and Unlock
   * budget, with who changed them and when) start it. The earlier file is only read. If the global file cannot be written now, the values are
   * still used and the file is written at the next change.
   */
  private importLegacy(legacyFile: string): void {
    let raw: unknown = null;
    try { raw = readJsonIfExists(legacyFile); } catch { this.problem = `The earlier ${WORKSPACE_SETTINGS_FILE} could not be read; the configured values are used.`; return; }
    if (raw === null) return;
    const parsed = Stored.safeParse(raw);
    if (!parsed.success) { this.problem = `The earlier ${WORKSPACE_SETTINGS_FILE} is not recognized; the configured values are used.`; return; }
    const { largeContext, updatedBy, updatedAt, budget } = parsed.data;
    const initial: Stored = { ...(largeContext !== undefined ? { largeContext, updatedBy, updatedAt } : {}), ...(budget ? { budget } : {}) };
    this.stored = initial;
    try { writeJsonAtomic(this.file, Stored.parse(initial)); } catch { /* used from memory; written at the next change */ }
  }

  /**
   * Joins another Gatekeeper project's configuration: Large context is Workspace-wide (owner decision D6), so the project gets the current
   * value now and every later change. Attaching the same object twice is harmless.
   */
  attach(generation: GatekeeperConfig['generation']): void {
    if (!this.generations.includes(generation)) this.generations.push(generation);
    if (this.stored.largeContext !== undefined) generation.largeContext = this.stored.largeContext;
    else if (generation !== this.generation) generation.largeContext = this.generation.largeContext;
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
    for (const g of this.generations) g.largeContext = enabled;
    return this.largeContext();
  }

  setBudgetUnlocked(unlocked: boolean, actor: string): BudgetState {
    this.save({ ...this.stored, budget: { unlocked, updatedBy: actor, updatedAt: this.now().toISOString() } });
    return this.budget();
  }

  /** The project last selected in the Workspace header (used at the next start without `--project`). */
  rememberedProject(): string | null { return this.stored.project?.id ?? null; }

  setRememberedProject(id: string, actor: string): void {
    if (this.stored.project?.id === id) return;
    this.save({ ...this.stored, project: { id, updatedBy: actor, updatedAt: this.now().toISOString() } });
  }

  private save(next: Stored): void {
    writeJsonAtomic(this.file, Stored.parse(next));
    this.stored = next;
    this.problem = null;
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
