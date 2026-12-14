import path from 'node:path';
import { formatOfName, SUPPORTED_EXTENSIONS } from '../documents/readers';
import { DOCUMENT_LIMITS, type DocumentFormat } from '../schema';
import { within } from '../../publish/store';
import { LIBRARY_FOLDER } from './schema';

/**
 * Locations of the project reference library. The project directory name is always the validated project ID of
 * the loaded project context (never client input), and every path is resolved through the containment-checked
 * `within` helper.
 */

export function libraryRoot(repoRoot: string, projectId: string): string {
  if (!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(projectId)) throw new Error(`Invalid project ID for the reference library: ${JSON.stringify(projectId)}`);
  return within(within(path.resolve(repoRoot), LIBRARY_FOLDER), projectId);
}

/** Windows device names are reserved with or without an extension. */
const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const NAME_CHARS = /^[\p{L}\p{N}][\p{L}\p{N}._ ()-]*$/u;

export class DocumentNameError extends Error {}

/**
 * The stored file name of an uploaded document: exactly the name the person's file has (NFC-normalized), or a
 * refusal that says what to fix. It is never rewritten silently, so "preserve the original filename" holds.
 * Refused: separators, drive or stream syntax, control characters, leading or trailing dots and spaces, doubled
 * dots, reserved device names and unsupported extensions.
 */
export function documentFileName(raw: string): { name: string; format: DocumentFormat } {
  const name = String(raw).normalize('NFC');
  const fail = (why: string): never => { throw new DocumentNameError(`The file name ${why}. Rename the file and upload it again.`); };
  if (!name || name.trim() !== name) fail('must not be empty or start or end with a space');
  if (/[\\/:*?"<>|\u0000-\u001f\u007f]/.test(name)) fail('must not contain path separators, colons, wildcards, quotes, angle brackets, pipes or control characters');
  if (name.length > DOCUMENT_LIMITS.maxNameChars) fail(`has ${name.length} characters; at most ${DOCUMENT_LIMITS.maxNameChars} are allowed`);
  if (name.endsWith('.') || name.includes('..')) fail('must not end with a dot or contain two dots in a row');
  if (!NAME_CHARS.test(name)) fail('may contain only letters, digits, spaces and . _ ( ) -');
  if (RESERVED.test(name.split('.')[0].trim())) fail('is a reserved device name');
  const format = formatOfName(name);
  if (!format) fail(`needs one of the supported extensions (${SUPPORTED_EXTENSIONS.join(', ')})`);
  return { name, format: format as DocumentFormat };
}
