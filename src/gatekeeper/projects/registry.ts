import path from 'node:path';
import { TRUSTED_POLICIES, type PolicyRegistry } from '../../projects/policies';
import { loadProjectContext, ProjectError, type ProjectContext } from './context';
import { PROJECT_ID } from './schema';

/**
 * Milestone R.4: the project registry. Projects are registered explicitly (ID, trusted profile folder,
 * default flag); profile folders are never discovered by scanning, and a requested project ID is only a
 * lookup key, never a path. Unknown or malformed IDs are errors and never fall back to the default.
 */

export interface ProjectRegistration { id: string; profileDir: string; isDefault?: boolean }

/** The Gatekeeper installation (this file is src/gatekeeper/projects/registry.ts). */
const INSTALL_ROOT = path.resolve(__dirname, '..', '..', '..');

/**
 * The real registrations, in the order the Workspace lists them: SM1 (the default) and, since P.3, the company products Nova, Cozeva and
 * UDP. The synthetic test project is registered only by the tests.
 */
export const REAL_PROJECT_REGISTRATIONS: readonly ProjectRegistration[] = Object.freeze([
  Object.freeze({ id: 'sm1', profileDir: path.join(INSTALL_ROOT, 'projects', 'sm1'), isDefault: true }),
  Object.freeze({ id: 'nova', profileDir: path.join(INSTALL_ROOT, 'projects', 'nova') }),
  Object.freeze({ id: 'cozeva', profileDir: path.join(INSTALL_ROOT, 'projects', 'cozeva') }),
  Object.freeze({ id: 'udp', profileDir: path.join(INSTALL_ROOT, 'projects', 'udp') }),
]);

export class ProjectRegistry {
  private readonly contexts = new Map<string, ProjectContext>();
  private readonly defaultId: string;

  constructor(registrations: readonly ProjectRegistration[], policies: PolicyRegistry, repoRoot: string = INSTALL_ROOT) {
    if (!registrations.length) throw new ProjectError('No project is registered.');
    const defaults = registrations.filter((r) => r.isDefault);
    if (defaults.length !== 1) throw new ProjectError('Exactly one registered project must be the default.');
    const namespaces = new Map<string, string>();
    for (const r of registrations) {
      if (this.contexts.has(r.id)) throw new ProjectError(`Project "${r.id}" is registered twice.`);
      const ctx = loadProjectContext(r, policies, repoRoot);
      for (const ns of new Set([ctx.profile.publication.namespace, ctx.profile.artifacts.namespace])) {
        const owner = namespaces.get(ns);
        if (owner && owner !== ctx.id) throw new ProjectError(`Projects "${owner}" and "${ctx.id}" share the namespace "${ns}".`);
        namespaces.set(ns, ctx.id);
      }
      this.contexts.set(r.id, ctx);
    }
    this.defaultId = defaults[0].id;
  }

  ids(): string[] { return [...this.contexts.keys()]; }
  list(): ProjectContext[] { return [...this.contexts.values()]; }
  defaultContext(): ProjectContext { return this.contexts.get(this.defaultId)!; }
  isDefault(id: string): boolean { return id === this.defaultId; }

  /** The context for an optional --project value: case-insensitive, validated, never a fallback. */
  resolve(requested?: string): ProjectContext {
    if (requested === undefined) return this.defaultContext();
    const id = requested.trim().toLowerCase();
    const found = PROJECT_ID.test(id) ? this.contexts.get(id) : undefined;
    if (!found) throw new ProjectError(`Unknown project "${requested}". Supported: ${this.ids().join(', ')}.`);
    return found;
  }
}

let real: ProjectRegistry | undefined;

/** The real registry (SM1, Nova, Cozeva, UDP), loaded once per process from the installation's projects/ folder. */
export function realProjectRegistry(): ProjectRegistry {
  real ??= new ProjectRegistry(REAL_PROJECT_REGISTRATIONS, TRUSTED_POLICIES, INSTALL_ROOT);
  return real;
}

/** The default project's validated context (SM1), for the legacy entry points that have no --project option. */
export const defaultProjectContext = (): ProjectContext => realProjectRegistry().defaultContext();
