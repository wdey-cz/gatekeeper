import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export class ArtifactPathError extends Error {}

export interface ArtifactFile {
  name: string;
  sha256: string;
  bytes: number;
}

export function newRunId(now: Date = new Date()): string {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  return `${stamp}-${randomBytes(3).toString('hex')}`;
}

function assertInside(child: string, parent: string): void {
  const rel = path.relative(parent, child);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new ArtifactPathError(`Refusing to write outside the artifact root: ${child}`);
  }
}

/** Writes artifacts for one run into `<root>/<storyId>/<runId>/`. Never overwrites an earlier run. */
export class ArtifactRun {
  readonly dir: string;
  readonly files: ArtifactFile[] = [];

  constructor(readonly root: string, readonly storyId: number, readonly runId: string) {
    if (!Number.isSafeInteger(storyId) || storyId <= 0) throw new ArtifactPathError('Invalid story ID for artifact path.');
    if (!/^[0-9TZ]+-[0-9a-f]{6}$/.test(runId)) throw new ArtifactPathError(`Invalid run ID: ${runId}`);
    this.dir = path.resolve(root, String(storyId), runId);
    assertInside(this.dir, path.resolve(root));
  }

  create(): void {
    mkdirSync(path.dirname(this.dir), { recursive: true });
    // Non-recursive: throws EEXIST rather than reusing an existing run directory.
    mkdirSync(this.dir);
  }

  write(name: string, content: string): ArtifactFile {
    if (!/^[a-z0-9][a-z0-9._-]*$/i.test(name)) throw new ArtifactPathError(`Invalid artifact name: ${name}`);
    const target = path.resolve(this.dir, name);
    assertInside(target, this.dir);
    const tmp = `${target}.${randomBytes(4).toString('hex')}.tmp`;
    writeFileSync(tmp, content, { encoding: 'utf8', flag: 'wx' });
    renameSync(tmp, target);
    const file = { name, sha256: createHash('sha256').update(content, 'utf8').digest('hex'), bytes: Buffer.byteLength(content) };
    this.files.push(file);
    return file;
  }

  writeJson(name: string, value: unknown): ArtifactFile {
    return this.write(name, `${JSON.stringify(value, null, 2)}\n`);
  }
}
