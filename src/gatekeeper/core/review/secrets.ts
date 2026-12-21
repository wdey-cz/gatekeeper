import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import type { CipherText } from './schema';

/**
 * Protection at rest for the values a person supplies as required test data (Review, Stage R7).
 *
 * Mechanism: AES-256-GCM from Node's built-in crypto, a fresh random 96-bit nonce per value, and authenticated data that binds each
 * ciphertext to its project, story, run and data item, so a ciphertext copied onto another item fails to decrypt.
 *
 * Key management: one random 256-bit key per machine and OS user, in `%LOCALAPPDATA%\gatekeeper\keys\review.key` (a user-owned
 * location outside the repository and outside the artifact folders). It is created on first use, restricted to the current user, and
 * never leaves this process: it is not in `.env`, in any artifact, in a log, in an API response or in a child environment.
 * Consequence: encrypted values do not travel with a copy of the artifact folder, and a lost key file cannot be recovered. In both
 * cases the values are unreadable and a person enters them again.
 */

export class SecretError extends Error {
  constructor(readonly code: 'unreadable' | 'key-unavailable', message: string) { super(message); }
}

const ALGORITHM = 'aes-256-gcm';

/**
 * Fixed labels for the step at which creating the key or restricting it to the current user failed. They exist only so a failure can be
 * diagnosed (for example on a CI runner); they never carry a path, a user name, tool output or key material.
 */
export type KeyStep = 'file-create' | 'user-unknown' | 'mode-set' | 'mode-unrestricted' | 'icacls-grant' | 'icacls-read' | 'acl-mismatch' | 'key-write';

class KeyStepError extends Error {
  /** `detail` is only ever fixed text built from counts, never a name, path or tool output. */
  constructor(readonly step: KeyStep, readonly detail: string = '') { super(`key step failed: ${step}`); }
}

export class SecretBox {
  private cached: Buffer | null = null;
  /** `keyFile` is resolved lazily, on first use, so constructing a box never touches the disk. */
  constructor(private readonly keyFile: () => string = defaultKeyFile) {}

  private key(): Buffer {
    if (this.cached) return this.cached;
    const file = this.keyFile();
    try {
      this.cached = this.read(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new SecretError('key-unavailable', 'The encryption key for review values cannot be read.');
      try { this.create(file); } catch (createError) {
        if ((createError as NodeJS.ErrnoException).code !== 'EEXIST') {
          const step: KeyStep = createError instanceof KeyStepError ? createError.step : 'file-create';
          const detail = createError instanceof KeyStepError && createError.detail ? `; ${createError.detail}` : '';
          throw new SecretError('key-unavailable', `The encryption key for review values cannot be created or its permissions cannot be restricted to the current user. (step: ${step}${detail})`);
        }
      }
      this.cached = this.read(file);
    }
    return this.cached;
  }

  /**
   * Fails closed: the file is created empty, restricted to the current user and the restriction is verified BEFORE any key material is
   * written. If the restriction cannot be applied or verified, the empty file is removed and no key exists.
   */
  private create(file: string): void {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
    try {
      restrictToCurrentUser(file);
      try { writeFileSync(file, randomBytes(32).toString('base64')); } catch { throw new KeyStepError('key-write'); }
    } catch (error) {
      try { unlinkSync(file); } catch { /* nothing more can be done; the file holds no key */ }
      throw error;
    }
  }

  private read(file: string): Buffer {
    const key = Buffer.from(readFileSync(file, 'utf8').trim(), 'base64');
    if (key.length !== 32) throw new SecretError('key-unavailable', 'The encryption key for review values is damaged and is not replaced.');
    return key;
  }

  /** Identifies the key without revealing it, so a value written with another key is recognised as unreadable. */
  keyId(): string { return createHash('sha256').update(this.key()).digest('hex').slice(0, 12); }

  encrypt(plain: string, aad: string): CipherText {
    const nonce = randomBytes(12);
    const cipher = createCipheriv(ALGORITHM, this.key(), nonce);
    cipher.setAAD(Buffer.from(aad, 'utf8'));
    const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    return { keyId: this.keyId(), nonce: nonce.toString('base64'), ct: ct.toString('base64'), tag: cipher.getAuthTag().toString('base64') };
  }

  /** Throws SecretError('unreadable') for a different key, tampering or a different binding; the message never names a value. */
  decrypt(c: CipherText, aad: string): string {
    try {
      if (c.keyId !== this.keyId()) throw new Error('key');
      const decipher = createDecipheriv(ALGORITHM, this.key(), Buffer.from(c.nonce, 'base64'));
      decipher.setAAD(Buffer.from(aad, 'utf8'));
      decipher.setAuthTag(Buffer.from(c.tag, 'base64'));
      return Buffer.concat([decipher.update(Buffer.from(c.ct, 'base64')), decipher.final()]).toString('utf8');
    } catch (error) {
      if (error instanceof SecretError) throw error;
      throw new SecretError('unreadable', 'A saved value cannot be read on this machine.');
    }
  }
}

function defaultKeyFile(): string {
  const base = process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local');
  return path.join(base, 'gatekeeper', 'keys', 'review.key');
}

/**
 * Restricts the file to the current user and verifies it; throws when that cannot be done.
 * Windows: inheritance is removed, only the current user is granted access, and the resulting ACL is read back and must name exactly that user.
 * Elsewhere: mode 0600, verified from the file's mode.
 */
export function restrictToCurrentUser(file: string): void {
  if (process.platform !== 'win32') {
    try { chmodSync(file, 0o600); } catch { throw new KeyStepError('mode-set'); }
    if ((statSync(file).mode & 0o077) !== 0) throw new KeyStepError('mode-unrestricted');
    return;
  }
  const user = process.env.USERNAME;
  if (!user) throw new KeyStepError('user-unknown');
  const principal = process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\\${user}` : user;
  const run = (args: string[]) => spawnSync('icacls', args, { windowsHide: true, shell: false, encoding: 'utf8' });
  const set = run([file, '/inheritance:r', '/grant:r', `${principal}:F`]);
  if (set.error || set.status !== 0) throw new KeyStepError('icacls-grant');
  const show = run([file]);
  if (show.error || show.status !== 0) throw new KeyStepError('icacls-read');
  const check = checkAclReadBack(String(show.stdout), file, user);
  if (!check.ok) throw new KeyStepError('acl-mismatch', `entries: ${check.entries}, labels ignored: ${check.labelsIgnored}`);
}

/**
 * Judges the `icacls <file>` read-back. Each access entry looks like "DOMAIN\user:(F)" (the file name precedes the first one).
 * An integrity label ("Mandatory Label\<level> Mandatory Level:(NW)") is printed in the same shape but is not an access entry: it
 * belongs to the SACL, grants nothing and can only restrict lower-integrity processes. Elevated creators can leave one on a new file.
 * Only those lines are set aside (and counted); every other matching line is an access entry. Exactly one access entry must remain
 * and it must be the current user's.
 */
export function checkAclReadBack(stdout: string, file: string, user: string): { ok: boolean; entries: number; labelsIgnored: number } {
  const matching = stdout.split(/\r?\n/).map((l) => l.trim()).filter((l) => /:\([A-Z,()]+\)/.test(l) || /:\(/.test(l)).map((l) => l.replace(file, '').trim());
  const isLabel = (l: string): boolean => l.startsWith('Mandatory Label\\');
  const aces = matching.filter((l) => !isLabel(l));
  return { ok: aces.length === 1 && aces[0].toLowerCase().includes(user.toLowerCase()), entries: aces.length, labelsIgnored: matching.length - aces.length };
}
