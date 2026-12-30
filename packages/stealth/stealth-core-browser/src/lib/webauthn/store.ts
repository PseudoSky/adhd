/**
 * @adhd/stealth-core-browser: src/lib/webauthn/store.ts
 *
 * The passkey store: one AES-256-GCM encrypted file, safe for concurrent processes, the same on every platform. The
 * 32-byte encryption key is an owner-only file, beside the data by default; keep it elsewhere (a mounted secret, another
 * volume) with `keyFile`, or supply a `KeyProvider` to take it from any other place.
 *
 * With the key beside the data, the encryption only keeps a copy of the data file alone from being usable. It does not
 * protect the keys from a program running as the same user.
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { StealthCoreBrowserError } from '../../errors.js';
import { withFileLock } from './lock.js';
import type { Passkey } from './types.js';

const STORE_LOCK_WAIT_MS = 15_000;

/** Returns the encryption key, creating it on first use. */
export type KeyProvider = () => Buffer;

export function defaultStoreDir(): string {
  return join(homedir(), '.adhd', 'stealth-browser', 'webauthn');
}

function storeError(message: string, cause?: unknown): StealthCoreBrowserError {
  return StealthCoreBrowserError.of(
    'PASSKEY_STORE_FAILED',
    message,
    cause === undefined ? {} : { cause },
  );
}

export function fileKeyProvider(file: string): KeyProvider {
  return () => {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    try {
      writeFileSync(file, randomBytes(32).toString('hex'), {
        flag: 'wx',
        mode: 0o600,
      });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST')
        throw storeError(`could not create ${file}`, e);
    }
    const key = Buffer.from(readFileSync(file, 'utf8').trim(), 'hex');
    if (key.length !== 32)
      throw storeError(`${file} does not hold a 32-byte hex key`);
    return key;
  };
}

export class PasskeyStore {
  private readonly file: string;
  private readonly key: KeyProvider;

  constructor(
    readonly dir: string,
    key: KeyProvider,
  ) {
    this.file = join(dir, 'passkeys.enc');
    this.key = key;
  }

  /**
   * Prove a passkey could be saved: the key loads, the file decrypts and the directory takes a write. Called before a
   * site is shown a registration, because a key that is registered there and not saved here is lost.
   */
  async prepare(): Promise<void> {
    try {
      await withFileLock(
        join(this.dir, 'store.lock'),
        STORE_LOCK_WAIT_MS,
        async () => this.write(this.list()),
      );
    } catch (e) {
      throw e instanceof StealthCoreBrowserError
        ? e
        : storeError(`could not write ${this.file}`, e);
    }
  }

  private write(keys: readonly Passkey[]): void {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key(), iv);
    const data = Buffer.concat([
      cipher.update(JSON.stringify(keys), 'utf8'),
      cipher.final(),
    ]);
    const tmp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(
      tmp,
      JSON.stringify({
        v: 1,
        iv: iv.toString('base64'),
        tag: cipher.getAuthTag().toString('base64'),
        data: data.toString('base64'),
      }),
      { mode: 0o600 },
    );
    renameSync(tmp, this.file);
  }

  list(): Passkey[] {
    let raw: string;
    try {
      raw = readFileSync(this.file, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw storeError(`could not read ${this.file}`, e);
    }
    try {
      const box = JSON.parse(raw) as { iv: string; tag: string; data: string };
      const decipher = createDecipheriv(
        'aes-256-gcm',
        this.key(),
        Buffer.from(box.iv, 'base64'),
      );
      decipher.setAuthTag(Buffer.from(box.tag, 'base64'));
      return JSON.parse(
        Buffer.concat([
          decipher.update(Buffer.from(box.data, 'base64')),
          decipher.final(),
        ]).toString('utf8'),
      ) as Passkey[];
    } catch (e) {
      // Fail closed: an unreadable store is never treated as empty, which would overwrite it on the next save.
      throw e instanceof StealthCoreBrowserError
        ? e
        : storeError(
            `could not decrypt ${this.file}; it was left untouched`,
            e,
          );
    }
  }

  /** Merge by credential id. The higher sign counter wins, so a late writer never rolls a counter back. */
  async upsert(
    incoming: readonly Passkey[],
  ): Promise<{ added: number; updated: number }> {
    if (incoming.length === 0) return { added: 0, updated: 0 };
    return withFileLock(
      join(this.dir, 'store.lock'),
      STORE_LOCK_WAIT_MS,
      async () => {
        const byId = new Map(this.list().map((k) => [k.credentialId, k]));
        let added = 0;
        let updated = 0;
        for (const next of incoming) {
          const prev = byId.get(next.credentialId);
          if (prev) updated++;
          else added++;
          byId.set(next.credentialId, {
            ...prev,
            ...next,
            signCount: Math.max(prev?.signCount ?? 0, next.signCount),
          });
        }
        this.write([...byId.values()]);
        return { added, updated };
      },
    );
  }
}

export function openPasskeyStore(
  options: { dir?: string; keyFile?: string } = {},
): PasskeyStore {
  const dir = options.dir ?? defaultStoreDir();
  return new PasskeyStore(
    dir,
    fileKeyProvider(options.keyFile ?? join(dir, 'store.key')),
  );
}
