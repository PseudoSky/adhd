/**
 * Per-file write lock for dag.json read-modify-write (19e60859 / 91f591cf).
 *
 * This is a WRITE-COORDINATION lock, not the run-exclusivity lock. The run lock
 * (`withDagLock` / `dispatchLockPath`, d794287f) is fail-fast and answers "is
 * another dispatch live on this DAG"; this one is held for milliseconds around a
 * single re-read + mutate + atomic write, and a contender WAITS (bounded) rather
 * than refusing. The two live at different paths, so a write made while a run
 * holds its lock is not blocked.
 *
 * Protocol: the lock is a file created exclusively (`wx`) holding
 * `{ pid, token }`. A contender that finds it polls until the file is gone, the
 * deadline passes ({@link WriteLockTimeoutError}), or the holder's pid is dead,
 * in which case the lock is reclaimed. `release()` only removes a lock whose
 * token is still the one it published, so it can never delete a lock another
 * owner has since taken.
 *
 * This module imports only `node:` built-ins and uses no TypeScript-only
 * runtime syntax (no parameter properties, no enums), so a plain Node process
 * can load it type-stripped; the cross-process spec relies on that.
 */
import * as fs from 'node:fs';
import { randomBytes } from 'node:crypto';

export interface WriteLockOptions {
  /** Longest a contender waits for the lock before failing. Default 10 000 ms. */
  timeoutMs?: number;
  /** Delay between attempts. Default 10 ms. */
  pollMs?: number;
  /** Liveness probe for the pid recorded in a held lock. Default {@link pidAlive}. */
  isAlive?: (pid: number) => boolean;
  /** Monotonic-enough millisecond clock for the deadline. Default `Date.now`. */
  now?: () => number;
  /** Awaited between attempts. Default a real `setTimeout`. */
  sleep?: (ms: number) => Promise<void>;
  /**
   * How long a lock file with no readable owner (created but not yet written)
   * is trusted before it is treated as abandoned. Default 5 000 ms.
   */
  unreadableStaleMs?: number;
}

export interface WriteLock {
  readonly path: string;
  /** Idempotent. Removes the lock only while its token is still this handle's. */
  release(): void;
}

export class WriteLockTimeoutError extends Error {
  readonly lockPath: string;
  readonly timeoutMs: number;
  readonly holderPid: number | null;
  constructor(lockPath: string, timeoutMs: number, holderPid: number | null) {
    super(
      `Timed out after ${timeoutMs}ms waiting for dag write lock ${lockPath}` +
        (holderPid === null ? '' : ` (held by pid ${holderPid})`)
    );
    this.name = 'WriteLockTimeoutError';
    this.lockPath = lockPath;
    this.timeoutMs = timeoutMs;
    this.holderPid = holderPid;
  }
}

export class WriteLockReentrancyError extends Error {
  constructor() {
    super(
      'update() was called from inside an update() mutator. A mutator runs inside the ' +
        'write-lock critical section and must not call update(); compute the change ' +
        'synchronously and return the new document.'
    );
    this.name = 'WriteLockReentrancyError';
  }
}

/** True when `pid` names a live process (signal-0 probe). EPERM means alive but not ours. */
export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

let inCriticalSection = false;

/** Throws {@link WriteLockReentrancyError} when called inside a mutator. */
export function assertNotInCriticalSection(): void {
  if (inCriticalSection) throw new WriteLockReentrancyError();
}

/**
 * Runs `fn` as the critical section. `fn` is synchronous by contract, so a plain
 * module-level flag is an exact reentrancy marker: nothing else in this process
 * can run between set and clear.
 */
export function runCriticalSection<T>(fn: () => T): T {
  inCriticalSection = true;
  try {
    return fn();
  } finally {
    inCriticalSection = false;
  }
}

interface LockBody {
  pid: number;
  token: string;
}

function readBody(lockPath: string): { body: LockBody | null; mtimeMs: number } | null {
  let raw: string;
  let mtimeMs: number;
  try {
    raw = fs.readFileSync(lockPath, 'utf-8');
    mtimeMs = fs.statSync(lockPath).mtimeMs;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<LockBody>;
    if (typeof parsed.pid === 'number' && typeof parsed.token === 'string') {
      return { body: { pid: parsed.pid, token: parsed.token }, mtimeMs };
    }
  } catch (err) {
    // An empty or half-written lock file (its owner is between create and write)
    // is not an error: it is reported as "no readable owner" and judged by age.
    if (!(err instanceof SyntaxError)) throw err;
  }
  return { body: null, mtimeMs };
}

/**
 * Removes a lock this process has judged abandoned, without ever deleting a
 * live competitor's lock: the file is first renamed to a private name, and only
 * if what was renamed still has the abandoned owner's token is it discarded.
 * If a live lock was grabbed by mistake (another reclaimer won the race and
 * published a new lock between our read and rename) it is put back.
 */
function reclaim(lockPath: string, observedToken: string | null): void {
  const aside = `${lockPath}.reclaim.${process.pid}.${randomBytes(4).toString('hex')}`;
  try {
    fs.renameSync(lockPath, aside);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return; // someone else reclaimed it
    throw err;
  }
  const moved = readBody(aside);
  const movedToken = moved?.body?.token ?? null;
  if (movedToken === observedToken) {
    fs.rmSync(aside, { force: true });
    return;
  }
  // We displaced a lock we did not judge. Restore it unless a newer lock exists.
  try {
    fs.linkSync(aside, lockPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
  } finally {
    fs.rmSync(aside, { force: true });
  }
}

/**
 * Acquires the write lock at `lockPath`, waiting up to `timeoutMs` for a live
 * holder to release it. A lock whose recorded pid is dead is reclaimed.
 */
export async function acquireWriteLock(
  lockPath: string,
  options: WriteLockOptions = {}
): Promise<WriteLock> {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const pollMs = options.pollMs ?? 10;
  const isAlive = options.isAlive ?? pidAlive;
  const now = options.now ?? Date.now;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const unreadableStaleMs = options.unreadableStaleMs ?? 5_000;
  const deadline = now() + timeoutMs;

  for (;;) {
    const token = randomBytes(8).toString('hex');
    try {
      fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token }), { flag: 'wx' });
      let released = false;
      return {
        path: lockPath,
        release(): void {
          if (released) return;
          released = true;
          const current = readBody(lockPath);
          if (current?.body?.token === token) fs.rmSync(lockPath, { force: true });
        },
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }

    const held = readBody(lockPath);
    if (held === null) continue; // released between our attempt and the read: retry at once
    if (held.body !== null) {
      if (!isAlive(held.body.pid)) {
        reclaim(lockPath, held.body.token);
        continue;
      }
    } else if (Date.now() - held.mtimeMs > unreadableStaleMs) {
      reclaim(lockPath, null);
      continue;
    }

    if (now() >= deadline) {
      throw new WriteLockTimeoutError(lockPath, timeoutMs, held.body?.pid ?? null);
    }
    await sleep(pollMs);
  }
}
