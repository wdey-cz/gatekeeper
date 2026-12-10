import { createHash } from 'node:crypto';
import { lstatSync, type Stats } from 'node:fs';
import path from 'node:path';
import { ReadOnlyTree } from './fsread';

export const ARTIFACT_SNAPSHOT_FORMAT = 'gatekeeper-artifact-snapshot';
export const ARTIFACT_SNAPSHOT_FORMAT_VERSION = 1;

export type SnapshotEntryKind = 'directory' | 'file' | 'link' | 'other';

export interface ArtifactSnapshotEntry {
  /** Relative to the artifact root, normalized to forward slashes; "." is the root entry. */
  path: string;
  kind: SnapshotEntryKind;
  /** Regular-file size only. Other entry kinds have no file size. */
  sizeBytes: number | null;
  /** Modification time in UTC, at millisecond precision. */
  modifiedAt: string;
  /** SHA-256 of regular-file contents only. Links and non-files are never read. */
  sha256: string | null;
}

export interface ArtifactSnapshot {
  format: typeof ARTIFACT_SNAPSHOT_FORMAT;
  formatVersion: typeof ARTIFACT_SNAPSHOT_FORMAT_VERSION;
  projectId: string;
  /** The artifact root is included as the "." directory entry and in the counts. */
  artifactRootIncluded: true;
  entryCount: number;
  counts: { directories: number; files: number; links: number; other: number };
  entries: ArtifactSnapshotEntry[];
  /** SHA-256 of JSON.stringify of the preceding fields, in their declared insertion order. */
  aggregateSha256: string;
}

export class ArtifactSnapshotError extends Error {}

function entryKind(stat: Stats): SnapshotEntryKind {
  if (stat.isSymbolicLink()) return 'link';
  if (stat.isDirectory()) return 'directory';
  if (stat.isFile()) return 'file';
  return 'other';
}

function relativePath(tree: ReadOnlyTree, abs: string): string {
  return tree.rel(abs).split(path.sep).join('/');
}

function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object' || !('code' in error)) return undefined;
  return typeof error.code === 'string' ? error.code : undefined;
}

/**
 * Takes a deterministic, read-only snapshot of one authorized artifact root.
 * The existing ReadOnlyTree enumerates entries with lstat and never enters links.
 */
export function snapshotArtifacts(root: string, projectId: string): ArtifactSnapshot {
  const absoluteRoot = path.resolve(root);
  let rootStat: Stats;
  try {
    rootStat = lstatSync(absoluteRoot);
  } catch (error) {
    const reason = errorCode(error) === 'ENOENT' ? 'does not exist' : 'could not be inspected';
    throw new ArtifactSnapshotError(`Artifact root ${reason}.`);
  }
  if (rootStat.isSymbolicLink()) throw new ArtifactSnapshotError('Artifact root is a symbolic link or junction; it was not followed.');
  if (!rootStat.isDirectory()) throw new ArtifactSnapshotError('Artifact root is not a directory.');

  const tree = new ReadOnlyTree(absoluteRoot);
  const entries: ArtifactSnapshotEntry[] = [];
  const counts = { directories: 0, files: 0, links: 0, other: 0 };

  const visit = (abs: string): void => {
    let stat: Stats;
    try {
      stat = lstatSync(abs);
    } catch (error) {
      const rel = relativePath(tree, abs);
      throw new ArtifactSnapshotError(`Artifact entry "${rel}" could not be inspected${errorCode(error) ? ` (${errorCode(error)})` : ''}.`);
    }

    const kind = entryKind(stat);
    const rel = relativePath(tree, abs);
    let hash: string | null = null;
    if (kind === 'file') {
      try {
        hash = tree.sha256(abs);
      } catch (error) {
        throw new ArtifactSnapshotError(`Artifact file "${rel}" could not be hashed${errorCode(error) ? ` (${errorCode(error)})` : ''}.`);
      }
    }
    if (kind === 'file' && hash === null) throw new ArtifactSnapshotError(`Artifact entry "${rel}" is not contained in the artifact root; it was not read.`);

    entries.push({
      path: rel,
      kind,
      sizeBytes: kind === 'file' ? stat.size : null,
      modifiedAt: stat.mtime.toISOString(),
      sha256: hash,
    });
    counts[kind === 'directory' ? 'directories' : kind === 'file' ? 'files' : kind === 'link' ? 'links' : 'other'] += 1;

    if (kind === 'directory') {
      let children: ReturnType<ReadOnlyTree['list']>;
      try {
        children = tree.list(abs);
      } catch (error) {
        throw new ArtifactSnapshotError(`Artifact directory "${rel}" could not be enumerated${errorCode(error) ? ` (${errorCode(error)})` : ''}.`);
      }
      for (const child of children) visit(child.abs);
    }
  };

  visit(absoluteRoot);
  entries.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

  const payload: Omit<ArtifactSnapshot, 'aggregateSha256'> = {
    format: ARTIFACT_SNAPSHOT_FORMAT,
    formatVersion: ARTIFACT_SNAPSHOT_FORMAT_VERSION,
    projectId,
    artifactRootIncluded: true as const,
    entryCount: entries.length,
    counts,
    entries,
  };
  const aggregateSha256 = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  return { ...payload, aggregateSha256 };
}

export function renderArtifactSnapshot(snapshot: ArtifactSnapshot): string {
  const c = snapshot.counts;
  return [
    `Artifact snapshot: format ${snapshot.formatVersion}, project ${snapshot.projectId}, artifact root included`,
    `Entries: ${snapshot.entryCount} (directories ${c.directories}, files ${c.files}, links ${c.links}, other ${c.other})`,
    `Aggregate SHA-256: ${snapshot.aggregateSha256}`,
    '',
  ].join('\n');
}
