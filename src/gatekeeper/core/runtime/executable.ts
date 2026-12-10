import { existsSync, statSync } from 'node:fs';
import path from 'node:path';

export class ExecutableNotFoundError extends Error {}

const isFile = (p: string): boolean => {
  try { return statSync(p).isFile(); } catch { return false; }
};

/**
 * Resolves the native Claude CLI binary without going through a shell. On Windows the npm shim
 * `claude.cmd` only forwards to `node_modules/@anthropic-ai/claude-code/bin/claude.exe`, so the
 * .exe is resolved and spawned directly; a .cmd/.ps1 file is never executed.
 */
export function resolveClaudeExecutable(
  override: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  if (override) {
    const resolved = path.resolve(override);
    if (!isFile(resolved)) throw new ExecutableNotFoundError(`SM1_CLAUDE_PATH does not point to a file: ${resolved}`);
    if (/\.(cmd|bat|ps1)$/i.test(resolved)) {
      throw new ExecutableNotFoundError('SM1_CLAUDE_PATH must point to the claude executable, not a shell shim.');
    }
    return resolved;
  }
  const dirs = (env.PATH ?? env.Path ?? '').split(path.delimiter).filter((d) => d.trim().length > 0);
  if (platform === 'win32') {
    for (const dir of dirs) {
      const exe = path.join(dir, 'claude.exe');
      if (isFile(exe)) return exe;
      const shim = path.join(dir, 'claude.cmd');
      if (isFile(shim)) {
        const target = path.join(dir, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
        if (isFile(target)) return target;
      }
    }
  } else {
    for (const dir of dirs) {
      const bin = path.join(dir, 'claude');
      if (existsSync(bin) && isFile(bin)) return bin;
    }
  }
  throw new ExecutableNotFoundError(
    'Claude CLI executable not found on PATH. Install the official Claude Code CLI or set SM1_CLAUDE_PATH.',
  );
}
