import zlib from 'node:zlib';
import { DOCUMENT_LIMITS } from '../schema';

/**
 * R.8B-B3: a minimal, bounded ZIP reader for DOCX and XLSX (Office Open XML packages), using only Node's
 * built-in zlib. It reads the central directory, then inflates named entries on request. Entry names are
 * lookup keys only: nothing is ever written to or read from the filesystem by name. It refuses rather than
 * guesses: encrypted entries, ZIP64, multi-disk archives, unknown compression methods, duplicate names,
 * oversized entries, excessive compression ratios and CRC mismatches. Nothing in an archive is executed.
 */

export class ZipError extends Error {
  constructor(readonly code: 'invalid' | 'encrypted' | 'limit', message: string) { super(message); this.name = 'ZipError'; }
}

interface Entry { name: string; method: number; crc: number; compressed: number; size: number; offset: number }

export interface ZipLimits { maxEntries: number; maxEntryBytes: number; maxTotalBytes: number; maxRatio: number }
export const DEFAULT_ZIP_LIMITS: ZipLimits = {
  maxEntries: DOCUMENT_LIMITS.maxArchiveEntries,
  maxEntryBytes: DOCUMENT_LIMITS.maxEntryBytes,
  maxTotalBytes: DOCUMENT_LIMITS.maxDecompressedBytes,
  maxRatio: DOCUMENT_LIMITS.maxCompressionRatio,
};

const EOCD = 0x06054b50;
const CDH = 0x02014b50;
const LFH = 0x04034b50;
/** The ratio check applies above this size; small XML parts legitimately compress very well. */
const RATIO_FLOOR = 1_048_576;

export class ZipArchive {
  private readonly entries = new Map<string, Entry>();
  private inflated = 0;

  constructor(private readonly buf: Buffer, private readonly limits: ZipLimits = DEFAULT_ZIP_LIMITS) {
    const min = Math.max(0, buf.length - 22 - 0xffff);
    let eocd = -1;
    for (let i = buf.length - 22; i >= min; i -= 1) if (buf.readUInt32LE(i) === EOCD) { eocd = i; break; }
    if (eocd < 0) throw new ZipError('invalid', 'The file is not a valid Office document (no ZIP directory).');
    const disk = buf.readUInt16LE(eocd + 4);
    const cdDisk = buf.readUInt16LE(eocd + 6);
    const onDisk = buf.readUInt16LE(eocd + 8);
    const total = buf.readUInt16LE(eocd + 10);
    const cdSize = buf.readUInt32LE(eocd + 12);
    const cdOffset = buf.readUInt32LE(eocd + 16);
    if (total === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) throw new ZipError('invalid', 'ZIP64 archives are not supported.');
    if (disk !== 0 || cdDisk !== 0 || onDisk !== total) throw new ZipError('invalid', 'Multi-part archives are not supported.');
    if (total > limits.maxEntries) throw new ZipError('limit', `The document has ${total} archive entries; at most ${limits.maxEntries} are read.`);
    if (cdOffset + cdSize > eocd) throw new ZipError('invalid', 'The archive directory is malformed.');
    let p = cdOffset;
    for (let n = 0; n < total; n += 1) {
      if (p + 46 > eocd || buf.readUInt32LE(p) !== CDH) throw new ZipError('invalid', 'The archive directory is malformed.');
      const flags = buf.readUInt16LE(p + 8);
      const method = buf.readUInt16LE(p + 10);
      const crc = buf.readUInt32LE(p + 16);
      const compressed = buf.readUInt32LE(p + 20);
      const size = buf.readUInt32LE(p + 24);
      const nameLen = buf.readUInt16LE(p + 28);
      const extraLen = buf.readUInt16LE(p + 30);
      const commentLen = buf.readUInt16LE(p + 32);
      const offset = buf.readUInt32LE(p + 42);
      const name = buf.subarray(p + 46, p + 46 + nameLen).toString((flags & 0x800) !== 0 ? 'utf8' : 'latin1');
      p += 46 + nameLen + extraLen + commentLen;
      if ((flags & 0x1) !== 0) throw new ZipError('encrypted', 'The document is encrypted or password-protected, which is not supported.');
      if (compressed === 0xffffffff || size === 0xffffffff || offset === 0xffffffff) throw new ZipError('invalid', 'ZIP64 archives are not supported.');
      if (method !== 0 && method !== 8) throw new ZipError('invalid', `An archive entry uses an unsupported compression method (${method}).`);
      if (this.entries.has(name)) throw new ZipError('invalid', 'The archive contains duplicate entry names.');
      if (size > limits.maxEntryBytes) throw new ZipError('limit', `An archive entry expands to ${size} bytes; at most ${limits.maxEntryBytes} are read per entry.`);
      if (size > RATIO_FLOOR && size / Math.max(1, compressed) > limits.maxRatio) throw new ZipError('limit', 'An archive entry has an excessive compression ratio and was not expanded.');
      this.entries.set(name, { name, method, crc, compressed, size, offset });
    }
  }

  names(): string[] { return [...this.entries.keys()]; }
  has(name: string): boolean { return this.entries.has(name); }

  /** Inflates one entry (bounded by its declared size and the archive budget) and verifies its CRC. */
  read(name: string): Buffer {
    const e = this.entries.get(name);
    if (!e) throw new ZipError('invalid', `The document has no ${name} part.`);
    const b = this.buf;
    if (e.offset + 30 > b.length || b.readUInt32LE(e.offset) !== LFH) throw new ZipError('invalid', 'An archive entry header is malformed.');
    const start = e.offset + 30 + b.readUInt16LE(e.offset + 26) + b.readUInt16LE(e.offset + 28);
    if (start + e.compressed > b.length) throw new ZipError('invalid', 'An archive entry is truncated.');
    if (this.inflated + e.size > this.limits.maxTotalBytes) throw new ZipError('limit', `The document expands beyond ${this.limits.maxTotalBytes} bytes; it is too large to read.`);
    const raw = b.subarray(start, start + e.compressed);
    let out: Buffer;
    try {
      out = e.method === 0 ? Buffer.from(raw) : zlib.inflateRawSync(raw, { maxOutputLength: Math.max(1, e.size) });
    } catch {
      throw new ZipError('invalid', 'An archive entry is corrupt or larger than declared.');
    }
    if (out.length !== e.size) throw new ZipError('invalid', 'An archive entry does not match its declared size.');
    if ((zlib.crc32(out) >>> 0) !== e.crc) throw new ZipError('invalid', 'An archive entry failed its integrity check.');
    this.inflated += out.length;
    return out;
  }

  /** Reads an XML part as UTF-8 text. OOXML never needs a DTD, so a part declaring one is refused (no entity expansion). */
  text(name: string): string {
    const s = this.read(name).toString('utf8').replace(/^﻿/, '');
    if (/<!DOCTYPE/i.test(s) || /<!ENTITY/i.test(s)) throw new ZipError('invalid', 'A document part declares a DTD or entities, which is not supported.');
    return s;
  }
}
