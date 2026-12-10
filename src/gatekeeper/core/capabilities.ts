/**
 * Milestone R.5: the narrow capability contract. Some capabilities have no generic implementation and
 * are provided by one project: today only SM1's Milestone 4A browser capability check, whose discovery
 * sequence is specific to Orion and Compass (R.4 kept that deliberately, and R.5 did not generalize it).
 *
 * This module is generic Gatekeeper core: it declares the contract and resolves it, and it imports no
 * project. The implementations are registered in the composition root src/projects/implementations.ts,
 * which is the only place allowed to name a project's code.
 *
 * A capability is never an authorization. A project reaches an implementation only when its validated
 * profile declares the capability, and the implementation still applies the trusted policy itself.
 */
import type { ProjectContext } from '../projects/context';

export class CapabilityError extends Error {}

export interface BrowserCheckInput { repoRoot: string; env: NodeJS.ProcessEnv; project: ProjectContext }

/** Project-provided implementations. Each is loaded lazily so the CLI does not pull in a browser stack. */
export interface ProjectImplementations {
  /** The project's own read-only browser capability check (`gatekeeper browser-check`). */
  browserCheck?: (input: BrowserCheckInput) => Promise<number>;
}

export type CapabilityName = keyof ProjectImplementations;

/** The profile capability each implementation needs; a project without it never reaches the code. */
const REQUIRED_PROFILE_CAPABILITY: Readonly<Record<CapabilityName, string>> = { browserCheck: 'browser-check' };

export type ImplementationRegistry = Readonly<Record<string, ProjectImplementations>>;

/**
 * The implementation of one capability for one project, or a clear error. Both the profile capability
 * and a registered implementation are required: a profile alone never conjures code, and registered
 * code is never reachable for a project whose profile does not declare the capability.
 */
export function capabilityOf<N extends CapabilityName>(registry: ImplementationRegistry, project: ProjectContext, name: N): NonNullable<ProjectImplementations[N]> {
  const needed = REQUIRED_PROFILE_CAPABILITY[name];
  if (!project.capabilities.includes(needed)) throw new CapabilityError(`Project ${project.id} does not declare the "${needed}" capability.`);
  const impl = registry[project.id]?.[name];
  if (!impl) throw new CapabilityError(`Project ${project.id} has no "${needed}" implementation registered.`);
  return impl as NonNullable<ProjectImplementations[N]>;
}
