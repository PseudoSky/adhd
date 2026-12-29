import * as fs from 'fs';
import * as path from 'path';
import { randomBytes } from 'crypto';
import { upgradeDagToCurrent } from '@adhd/dispatch-base-spec';
import type { DagJson, DagSnapshot } from '@adhd/dispatch-base-spec';
import type { IDagSerializer } from '@adhd/dispatch-core-client';
import {
  acquireWriteLock,
  assertNotInCriticalSection,
  runCriticalSection,
  type WriteLockOptions,
} from './write-lock.js';

export {
  WriteLockReentrancyError,
  WriteLockTimeoutError,
  type WriteLockOptions,
} from './write-lock.js';

export interface JsonFileSerializerOptions {
  /** Tuning (and test seams) for the `update()` write lock: bounded wait, liveness probe. */
  writeLock?: WriteLockOptions;
}

/**
 * Rejects a mutator result that is not a dag document, so `update()` can never
 * replace a good dag.json with `{}` or `null` (a mutator bug must fail loudly
 * before the write, not corrupt the file).
 */
function assertDagShape(dag: unknown): asserts dag is DagJson {
  const d = dag as Partial<DagJson> | null;
  const ok =
    typeof d === 'object' &&
    d !== null &&
    typeof d.milestones === 'object' &&
    d.milestones !== null &&
    (Array.isArray(d.operations) || (typeof d.operations === 'object' && d.operations !== null)) &&
    Array.isArray(d.dispatch_log);
  if (!ok) {
    throw new Error(
      'update() mutator returned an invalid dag document: expected an object with ' +
        '`milestones`, `operations` and `dispatch_log`'
    );
  }
}

/**
 * Normalizes a DAG object, converting legacy object-based operations format to array format.
 * This ensures backward compatibility with older DAG files.
 */
export function normalizeDag(dag: DagJson): DagJson {
  if (Array.isArray(dag.operations)) return dag;
  // A document with no object `operations` is not ours to reshape: hand it back
  // unchanged so the validator (or the command's shape check) can say what is wrong.
  if (typeof dag.operations !== 'object' || dag.operations === null) return dag;
  return { ...dag, operations: Object.values(dag.operations) };
}

/**
 * Creates a JSON file-based DAG serializer with atomic writes and external change watching.
 * Uses temp-file + rename pattern for atomicity, ensuring no partial writes.
 */
export function createJsonFileSerializer(
  filePath: string,
  options: JsonFileSerializerOptions = {}
): IDagSerializer {
  const dagPath = filePath.endsWith('.json') ? filePath : `${filePath}.dag.json`;
  const snapshotPath = filePath.endsWith('.json')
    ? filePath.replace(/\.json$/, '.snapshot.json')
    : `${filePath}.snapshot.json`;
  // The write lock is its own file, never the run-exclusivity lock's path
  // (`dispatchLockPath`, d794287f): a write made while a run holds its lock must
  // not block on it.
  const writeLockPath = `${dagPath}.write.lock`;

  /**
   * Atomically writes data to a file using temp-file + rename pattern.
   *
   * The temp name carries the pid and a random suffix so two writers targeting
   * the same path never share a temp file. The temp file is removed in `finally`
   * so a failed write or rename leaves no `.tmp` behind (after a successful
   * rename the temp path no longer exists and the removal is a no-op).
   */
  function atomicWrite(targetPath: string, data: unknown): void {
    const dir = path.dirname(targetPath);
    const filename = path.basename(targetPath);
    const tempPath = path.join(dir, `.${filename}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);

    try {
      // Write to temp file
      fs.writeFileSync(tempPath, JSON.stringify(data, null, 2), 'utf-8');

      // Atomic rename
      fs.renameSync(tempPath, targetPath);
    } finally {
      // Cleanup must not mask the primary error: a throwing rmSync here would
      // replace the write/rename failure that is already propagating.
      try {
        fs.rmSync(tempPath, { force: true });
      } catch {
        /* best effort: the original error (if any) survives */
      }
    }
  }

  /**
   * Reads a JSON file, parsing it and applying normalization.
   */
  function readDagSync(): DagJson | null {
    try {
      const content = fs.readFileSync(dagPath, 'utf-8');
      const parsed = JSON.parse(content) as DagJson;
      // A JSON scalar or array is not a DAG either; the validator reports it.
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return parsed;
      // Older on-disk documents (e.g. v4 snake_case provider entries) are
      // upgraded to the current schema in place before anything reads them.
      upgradeDagToCurrent(parsed as unknown as Record<string, unknown>);
      return normalizeDag(parsed);
    } catch (err) {
      if (err instanceof Error && 'code' in err && err.code === 'ENOENT') {
        return null;
      }
      throw err;
    }
  }

  async function readDag(): Promise<DagJson | null> {
    return readDagSync();
  }

  /**
   * Writes a DAG atomically to the DAG file.
   */
  async function writeDag(dag: DagJson): Promise<void> {
    atomicWrite(dagPath, dag);
  }

  /**
   * Coordinated read-modify-write (19e60859 / 91f591cf). Takes the per-file
   * write lock (bounded wait, dead-holder reclaim), re-reads dag.json, applies
   * `mutator` to that fresh copy, validates the result and writes it atomically,
   * then releases the lock. Not an `async` function so a reentrant call from
   * inside a mutator throws synchronously and fails the outer update, instead
   * of becoming an unhandled rejection or a deadlock.
   */
  function update(mutator: (dag: DagJson) => DagJson): Promise<DagJson> {
    assertNotInCriticalSection();
    return (async () => {
      const lock = await acquireWriteLock(writeLockPath, options.writeLock);
      try {
        return runCriticalSection(() => {
          const current = readDagSync();
          if (!current) throw new Error('No dag found — call saveDag first');
          const next: unknown = mutator(current);
          if (typeof (next as PromiseLike<unknown> | null)?.then === 'function') {
            throw new TypeError(
              'update() mutator must be synchronous: it ran inside the write-lock critical section'
            );
          }
          assertDagShape(next);
          const normalized = normalizeDag(next);
          atomicWrite(dagPath, normalized);
          return normalized;
        });
      } finally {
        lock.release();
      }
    })();
  }

  /**
   * Reads a snapshot file, returning null if it doesn't exist.
   */
  async function readSnapshot(): Promise<DagSnapshot | null> {
    try {
      const content = fs.readFileSync(snapshotPath, 'utf-8');
      return JSON.parse(content) as DagSnapshot;
    } catch (err) {
      if (err instanceof Error && 'code' in err && err.code === 'ENOENT') {
        return null;
      }
      throw err;
    }
  }

  /**
   * Writes a snapshot atomically to the snapshot file.
   */
  async function writeSnapshot(snapshot: DagSnapshot): Promise<void> {
    atomicWrite(snapshotPath, snapshot);
  }

  return {
    readDag,
    writeDag,
    update,
    readSnapshot,
    writeSnapshot,
  };
}
