# dispatch-core-client

This library was generated with [Nx](https://nx.dev).

## Writing to an existing dag.json

Several processes may edit one dag.json while a dispatch run is in flight, so a writer
that holds an in-memory copy must never write that copy back wholesale.

- `client.update(mutator)` applies `mutator` to a freshly re-read document under the
  serializer's write lock and writes the result. The mutator must be synchronous and
  pure, and must not call `update()`. `updateOperationStatus`, `clearPending` and
  `appendDispatchLog` are all built on it.
- `mergeDagChanges(base, working, fresh)` is the pure three-way merge a long-lived
  writer (the orchestrator) uses inside `update()`: it applies only the writer's own
  changes (`working` vs `base`) to `fresh`, keeping every edit another writer landed.
- `saveDag(dag)` is a whole-document overwrite and is for creating a dag.json only.

## Building

Run `nx build dispatch-core-client` to build the library.

## Running unit tests

Run `nx test dispatch-core-client` to execute the unit tests via [Vitest](https://vitest.dev/).
