import type { GatekeeperConfig } from './config';
import type { StoryInput } from './input';
import { startGenerateRun, TRACEABILITY_STAGE_LABEL, type GenerateResult, type GenerateRunDeps, type PipelineCommand } from './pipeline/generatePipeline';

/**
 * Entry point of the Generate pipeline for one story (kept under its historical name and path for the console commands and the
 * Workspace). The five stages, their storage and retry rules are in pipeline/generatePipeline.ts and pipeline/runStore.ts.
 */
export type { GenerateResult, GenerateRunDeps, PipelineCommand };
export { TRACEABILITY_STAGE_LABEL };

export const PIPELINE_MANIFEST_SCHEMA_VERSION = '1.1';

export function generateForStory(input: StoryInput, config: GatekeeperConfig, command: PipelineCommand, deps: GenerateRunDeps = {}): Promise<GenerateResult> {
  return startGenerateRun(input, config, command, deps);
}
