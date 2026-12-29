import type { DagJson, DagSnapshot } from '@adhd/dispatch-base-spec';

export interface IDagSerializer {
  readDag(): Promise<DagJson | null>;
  /**
   * Whole-document overwrite. Only for creating a dag.json; a writer that
   * already holds a copy of an existing document must use {@link update}, or it
   * silently discards whatever another writer landed since it read (19e60859).
   */
  writeDag(dag: DagJson): Promise<void>;
  /**
   * Coordinated read-modify-write (19e60859 / 91f591cf): takes the file's write
   * lock, re-reads the document, applies `mutator` to that fresh copy, validates
   * and atomically writes the result, releases the lock, and resolves with the
   * written document. Concurrent `update()` calls on one file — from this or any
   * other process — serialize, so no caller's change is lost.
   *
   * `mutator` runs inside the critical section: it must be synchronous and pure
   * (no I/O, never awaits, never calls `update()`), and it returns the document
   * to write. Rejects when there is no document to update.
   */
  update(mutator: (dag: DagJson) => DagJson): Promise<DagJson>;
  readSnapshot(): Promise<DagSnapshot | null>;
  writeSnapshot(snapshot: DagSnapshot): Promise<void>;
}
