# dispatch-serializer-json

This library was generated with [Nx](https://nx.dev).

## Coordinated writes

`createJsonFileSerializer(path).update(mutator)` is a write-locked read-modify-write:
it takes `<dag>.json.write.lock` (a different file from the per-DAG run lock, so a write
inside a held run lock is not blocked), re-reads the document, applies the synchronous
mutator, validates and atomically writes the result, and releases the lock. Contenders
wait up to `writeLock.timeoutMs` (default 10 s, then `WriteLockTimeoutError` naming the
lock path); a lock whose owner pid is dead is reclaimed; a mutator that calls `update()`
fails with `WriteLockReentrancyError`.

## Building

Run `nx build dispatch-serializer-json` to build the library.

## Running unit tests

Run `nx test dispatch-serializer-json` to execute the unit tests via [Vitest](https://vitest.dev/).
