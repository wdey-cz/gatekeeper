import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileSha256, readJsonFile } from '../core/publish/store';

/**
 * Read-only file access for the compatibility inspector (Milestone R.3). Nothing here writes, creates,
 * locks, renames or follows a link: symbolic links and junctions are reported, never entered or read,
 * and every path is checked to resolve inside the artifact root before it is read.
 */
export interface Entry { name: string; abs: string; kind: 'dir' | 'file' | 'link' | 'other' }

export class ReadOnlyTree {
  readonly realRoot: string;
  constructor(readonly root: string) {
    this.realRoot = existsSync(root) ? realpathSync.native(root) : path.resolve(root);
  }

  /** Relative location for reports (forward slashes); never an absolute path. */
  rel(abs: string): string {
    const r = path.relative(this.root, abs).split(path.sep).join('/');
    return r === '' ? '.' : r;
  }

  /** True when the path, after resolving links, is inside the artifact root. */
  contained(abs: string): boolean {
    try {
      const real = realpathSync.native(abs);
      const r = path.relative(this.realRoot, real);
      return r === '' || (!r.startsWith('..') && !path.isAbsolute(r));
    } catch {
      const r = path.relative(path.resolve(this.root), path.resolve(abs));
      return r === '' || (!r.startsWith('..') && !path.isAbsolute(r));
    }
  }

  /** Lexical containment for a relative reference found in a record (no file system access). */
  resolveReference(baseDir: string, reference: string): string | null {
    if (path.isAbsolute(reference) || /^[a-zA-Z]:/.test(reference) || reference.includes('\0')) return null;
    const target = path.resolve(baseDir, ...reference.split(/[\\/]+/));
    const r = path.relative(path.resolve(this.root), target);
    return r === '' || r.startsWith('..') || path.isAbsolute(r) ? null : target;
  }

  exists(abs: string): boolean { return existsSync(abs); }

  kind(abs: string): Entry['kind'] | 'missing' {
    try {
      const s = lstatSync(abs);
      return s.isSymbolicLink() ? 'link' : s.isDirectory() ? 'dir' : s.isFile() ? 'file' : 'other';
    } catch { return 'missing'; }
  }

  /** Directory entries sorted by name; links are reported as links (lstat), never followed. */
  list(dir: string): Entry[] {
    if (this.kind(dir) !== 'dir') return [];
    return readdirSync(dir).sort().map((name) => {
      const abs = path.join(dir, name);
      const k = this.kind(abs);
      return { name, abs, kind: k === 'missing' ? 'other' : k };
    });
  }

  /** Parses a JSON file through the store's reader (BOM tolerated), only if it is a contained regular file. */
  json(abs: string): { state: 'ok'; value: unknown } | { state: 'missing' | 'link' | 'outside' | 'unparsable' } {
    const k = this.kind(abs);
    if (k === 'missing') return { state: 'missing' };
    if (k === 'link') return { state: 'link' };
    if (k !== 'file' || !this.contained(abs)) return { state: 'outside' };
    try { return { state: 'ok', value: readJsonFile(abs) }; } catch { return { state: 'unparsable' }; }
  }

  /** SHA-256 of the raw bytes (binary files such as QA report PDFs), only for contained regular files. */
  bytesSha256(abs: string): string | null {
    return this.kind(abs) === 'file' && this.contained(abs) ? createHash('sha256').update(readFileSync(abs)).digest('hex') : null;
  }

  /** The store's file hash (the one manifests record), only for contained regular files. */
  sha256(abs: string): string | null {
    return this.kind(abs) === 'file' && this.contained(abs) ? fileSha256(abs) : null;
  }
}
