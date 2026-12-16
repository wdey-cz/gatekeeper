import { createHash } from 'node:crypto';
import { closeSync, constants, fsyncSync, mkdirSync, openSync, readFileSync, rmSync, writeSync } from 'node:fs';
import path from 'node:path';
import { DocumentSourceError, previewUpload, uploadForSave } from '../externalDocument';
import type { DocumentFormat } from '../schema';
import { DocumentNameError, documentFileName } from './paths';

/**
 * Original documents of the library. The bytes are stored exactly as uploaded, under their original file name,
 * in `documents/`. They are validated first with the same bounded readers the per-story documents use (format by
 * extension and signature, size and read limits, content checks), but the text those readers produce is not
 * stored here: it is re-extracted from the stored bytes when a later stage needs it.
 */

/** The library's file name rules; a refusal is a mapped, explained error (never an unexpected failure). */
function nameOf(raw: string): { name: string; format: DocumentFormat } {
  try { return documentFileName(raw); } catch (error) {
    if (error instanceof DocumentNameError) throw new DocumentSourceError('invalid', error.message);
    throw error;
  }
}

export const sha256Bytes = (b: Buffer): string => createHash('sha256').update(b).digest('hex');

export interface DocumentCheckOpts { allowTicketValues: boolean; now?: () => Date }

/** Validates an upload and returns the preview. Stores nothing. The file name must already be acceptable. */
export async function previewLibraryDocument(rawName: string, bytes: Buffer, opts: DocumentCheckOpts) {
  const { name } = nameOf(rawName);
  // storyId 0: no ticket number is exempt from the ticket-value protection at library level.
  return previewUpload(name, bytes, { storyId: 0, allowTicketValues: opts.allowTicketValues, allowLarge: true, now: opts.now });
}

/** The re-sent file must read to exactly the previewed content; otherwise nothing is stored. */
export async function verifyLibraryDocument(rawName: string, bytes: Buffer, expectedPreviewSha256: string, opts: DocumentCheckOpts): Promise<{ fileName: string; format: DocumentFormat; fileSha256: string; bytes: number }> {
  const r = await readLibraryUpload(rawName, bytes, expectedPreviewSha256, opts);
  return { fileName: r.fileName, format: r.format, fileSha256: r.fileSha256, bytes: r.bytes };
}

/** As verifyLibraryDocument, and also returns the extracted content (run-only resources keep the text, never the bytes). */
export async function readLibraryUpload(rawName: string, bytes: Buffer, expectedPreviewSha256: string, opts: DocumentCheckOpts) {
  const { name, format } = nameOf(rawName);
  const content = await uploadForSave(name, bytes, expectedPreviewSha256, { storyId: 0, allowTicketValues: opts.allowTicketValues, allowLarge: true, now: opts.now });
  return { fileName: name, format, fileSha256: sha256Bytes(bytes), bytes: bytes.length, content };
}

/**
 * Writes the original file with an exclusive create (never over an existing file) and confirms the stored bytes.
 * On a failed confirmation the file this call created is removed. The caller holds the library lock.
 */
export function storeOriginal(dir: string, name: string, bytes: Buffer): void {
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  const fd = openSync(file, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY);
  try { writeSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
  if (sha256Bytes(readFileSync(file)) !== sha256Bytes(bytes)) {
    rmSync(file, { force: true });
    throw new Error('The stored document does not match the uploaded bytes; it was removed.');
  }
}
