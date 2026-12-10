import { z } from 'zod';
import { assertStoryId, readJsonIfExists, StoreError, within, withLock, writeJsonAtomic } from './store';
import { checkRecordProject, ProjectBindingError, type ProjectContext } from '../../projects/context';

export const REGISTRY_SCHEMA_VERSION = '1.0';

export const OpStatus = z.enum(['pending', 'done', 'skipped', 'failed', 'unverified']);
export type OpStatus = z.infer<typeof OpStatus>;

export const OpState = z.object({
  status: OpStatus,
  at: z.string(),
  verified: z.boolean(),
  detail: z.string(),
  publicationId: z.string(),
});
export type OpState = z.infer<typeof OpState>;

export const RegistryEntry = z.object({
  /** sha256(storyId:generationRunId:localCaseId); stable across retries and resumptions. */
  publicationKey: z.string().regex(/^[0-9a-f]{64}$/),
  marker: z.string(),
  storyId: z.number().int().positive(),
  sourceRevision: z.number().int().nullable(),
  generationRunId: z.string(),
  localCaseId: z.string(),
  approvedRevision: z.number().int(),
  contentHash: z.string(),
  disposition: z.enum(['new', 'reuse', 'extend']),
  adoTestCaseId: z.number().int().nullable(),
  /** Last ADO revision of the test case read back by verification. */
  lastSyncedAdoRev: z.number().int().nullable(),
  lastSyncedAt: z.string().nullable(),
  planId: z.number().int(),
  rootSuiteId: z.number().int().nullable(),
  suiteId: z.number().int().nullable(),
  suitePath: z.string().nullable(),
  configurationIds: z.array(z.number().int()),
  testPointIds: z.array(z.number().int()),
  ops: z.object({
    create: OpState.optional(),
    extend: OpState.optional(),
    link: OpState.optional(),
    assign: OpState.optional(),
  }),
  status: z.enum(['in-progress', 'published', 'failed']),
  verification: z.enum(['pending', 'verified', 'unverified']),
  publicationIds: z.array(z.string()),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type RegistryEntry = z.infer<typeof RegistryEntry>;

export const RegistrySuite = z.object({
  publicationId: z.string(),
  name: z.string(),
  parentSuiteId: z.number().int(),
  suiteId: z.number().int().nullable(),
  path: z.string().nullable(),
  status: z.enum(['created', 'exists', 'failed', 'unverified']),
  at: z.string(),
});

export const Registry = z.object({
  schemaVersion: z.literal(REGISTRY_SCHEMA_VERSION),
  /** Milestone R.4: the Gatekeeper project of this registry. Absent on historical SM1 registries (left untagged). */
  project: z.string().regex(/^[a-z][a-z0-9-]{1,30}[a-z0-9]$/).optional(),
  storyId: z.number().int().positive(),
  entries: z.array(RegistryEntry),
  suites: z.array(RegistrySuite),
  updatedAt: z.string(),
});
export type Registry = z.infer<typeof Registry>;

/**
 * Story-level ado-registry.json: maps local cases of every generation run to ADO identifiers. Each
 * confirmed operation is written immediately (atomic write under a lock), so a crash never loses a
 * created work item and a resumed publication never creates a second one.
 */
export class RegistryStore {
  /** Milestone R.4: with a project, new registries are tagged with it and a registry of another project is refused. */
  constructor(private readonly artifactRoot: string, private readonly now: () => Date = () => new Date(), private readonly project?: ProjectContext) {}

  private dir(storyId: number): string { assertStoryId(storyId); return within(this.artifactRoot, String(storyId)); }
  file(storyId: number): string { return within(this.dir(storyId), 'ado-registry.json'); }

  read(storyId: number): Registry {
    const raw = readJsonIfExists(this.file(storyId));
    if (!raw) return { schemaVersion: REGISTRY_SCHEMA_VERSION, ...(this.project ? { project: this.project.id } : {}), storyId, entries: [], suites: [], updatedAt: this.now().toISOString() };
    const reg = Registry.parse(raw);
    if (this.project) {
      try { checkRecordProject(this.project, reg.project, `The ADO registry of story ${storyId}`); } catch (error) { if (error instanceof ProjectBindingError) throw new StoreError(error.message); throw error; }
    }
    return reg;
  }

  find(storyId: number, publicationKey: string): RegistryEntry | null {
    return this.read(storyId).entries.find((e) => e.publicationKey === publicationKey) ?? null;
  }

  /** Inserts or updates one entry and persists it immediately. */
  async upsert(storyId: number, publicationKey: string, create: () => RegistryEntry, update: (e: RegistryEntry) => void): Promise<RegistryEntry> {
    return withLock(within(this.dir(storyId), '.registry'), () => {
      const reg = this.read(storyId);
      let entry = reg.entries.find((e) => e.publicationKey === publicationKey);
      if (!entry) { entry = create(); reg.entries.push(entry); }
      update(entry);
      entry.updatedAt = this.now().toISOString();
      reg.updatedAt = entry.updatedAt;
      writeJsonAtomic(this.file(storyId), Registry.parse(reg));
      return entry;
    });
  }

  async recordSuite(storyId: number, suite: z.infer<typeof RegistrySuite>): Promise<void> {
    await withLock(within(this.dir(storyId), '.registry'), () => {
      const reg = this.read(storyId);
      const i = reg.suites.findIndex((s) => s.publicationId === suite.publicationId && s.name === suite.name && s.parentSuiteId === suite.parentSuiteId);
      if (i >= 0) reg.suites[i] = suite; else reg.suites.push(suite);
      reg.updatedAt = this.now().toISOString();
      writeJsonAtomic(this.file(storyId), Registry.parse(reg));
    });
  }
}
