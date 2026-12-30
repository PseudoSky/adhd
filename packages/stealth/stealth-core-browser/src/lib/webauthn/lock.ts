/**
 * @adhd/stealth-core-browser: src/lib/webauthn/lock.ts
 *
 * A cross-process exclusive lock: an O_EXCL file holding the owner's pid. A lock whose owner is gone is reclaimed by
 * renaming it away, so only one of several reclaimers wins.
 */
import {
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { StealthCoreBrowserError } from '../../errors.js';

function ownerAlive(file: string): boolean {
  try {
    const pid = parseInt(readFileSync(file, 'utf8'), 10);
    // An empty file is a lock being written right now.
    if (!Number.isInteger(pid) || pid <= 0) return true;
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** `fn` is told how long the lock took to get. */
export async function withFileLock<T>(
  file: string,
  waitMs: number,
  fn: (waitedMs: number) => Promise<T>,
): Promise<T> {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const asked = Date.now();
  const deadline = asked + waitMs;
  for (;;) {
    try {
      writeFileSync(file, String(process.pid), { flag: 'wx', mode: 0o600 });
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
    if (!ownerAlive(file)) {
      const stale = `${file}.stale-${process.pid}`;
      try {
        renameSync(file, stale);
        unlinkSync(stale);
      } catch {
        // another process reclaimed it first
      }
      continue;
    }
    if (Date.now() >= deadline)
      throw StealthCoreBrowserError.of(
        'WEBAUTHN_BUSY',
        `another process still holds ${file}`,
        { detail: { lock: file } },
      );
    await new Promise((r) => setTimeout(r, 100));
  }
  try {
    return await fn(Date.now() - asked);
  } finally {
    try {
      unlinkSync(file);
    } catch {
      // already gone
    }
  }
}
