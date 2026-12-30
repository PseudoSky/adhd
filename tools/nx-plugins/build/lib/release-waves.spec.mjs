/**
 * guards: a pending dependent is versioned or published before its pending dependency, or an unchanged dependency is pulled into the waves
 * tier: S
 * cites: release-perf handoff P2
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { computeWaves, runDependencyOrder, publishedSince } = createRequire(
  import.meta.url,
)('./release-waves.js');

const pkg = (name, ...deps) => ({
  name,
  deps: deps.map((depName) => ({ depName })),
});

test('a dependency lands in an earlier wave than its pending dependent', () => {
  const set = [pkg('c', 'b'), pkg('b', 'a'), pkg('a')];
  assert.deepEqual(computeWaves(set, ['a', 'b', 'c']), [['a'], ['b'], ['c']]);
});

test('independent pending projects share a wave and are sorted', () => {
  const set = [pkg('z'), pkg('y'), pkg('x', 'z')];
  assert.deepEqual(computeWaves(set, ['x', 'y', 'z']), [['y', 'z'], ['x']]);
});

test('a non-pending dependency is ignored: it neither appears nor delays its dependent', () => {
  const set = [pkg('b', 'a'), pkg('a')];
  assert.deepEqual(computeWaves(set, ['b']), [['b']]);
});

test('a transitive chain through a non-pending middle package keeps no edge to the far end', () => {
  const set = [pkg('c', 'b'), pkg('b', 'a'), pkg('a')];
  assert.deepEqual(computeWaves(set, ['a', 'c']), [['a', 'c']]);
});

test('an empty pending set yields no waves', () => {
  assert.deepEqual(computeWaves([pkg('a')], []), []);
});

test('a cycle among pending projects throws and names the members', () => {
  const set = [pkg('a', 'b'), pkg('b', 'a')];
  assert.throws(() => computeWaves(set, ['a', 'b']), /cycle.*a, b/);
});

test('a pending name outside the release set throws', () => {
  assert.throws(
    () => computeWaves([pkg('a')], ['ghost']),
    /ghost.*not in the release set/,
  );
});

/** Each start() stays open until the test settles it, so what is running at any moment is observable. */
const tick = () => new Promise((r) => setImmediate(r));

function manual() {
  const started = [];
  const open = new Map();
  const start = (name) =>
    new Promise((resolve) => {
      started.push(name);
      open.set(name, resolve);
    });
  const settle = async (name, exit = 0) => {
    open.get(name)(exit);
    open.delete(name);
    await tick();
  };
  return { start, started, settle };
}

test('runDependencyOrder: a project starts as soon as its own dependencies succeed, not when its wave does', async () => {
  const m = manual();
  const done = runDependencyOrder({
    deps: { slow: [], a: [], b: ['a'], c: ['slow', 'b'] },
    concurrency: 8,
    start: m.start,
  });
  await tick();
  assert.deepEqual(m.started, ['a', 'slow']);
  await m.settle('a');
  assert.deepEqual(m.started, ['a', 'slow', 'b'], 'b must not wait for slow');
  await m.settle('b');
  assert.deepEqual(m.started, ['a', 'slow', 'b'], 'c still waits for slow');
  await m.settle('slow');
  await m.settle('c');
  assert.deepEqual(await done, {
    exit: 0,
    succeeded: ['a', 'b', 'slow', 'c'],
    failed: [],
    unstarted: [],
  });
});

test('runDependencyOrder: never more than `concurrency` at once', async () => {
  const m = manual();
  const done = runDependencyOrder({
    deps: { a: [], b: [], c: [] },
    concurrency: 2,
    start: m.start,
  });
  await tick();
  assert.deepEqual(m.started, ['a', 'b']);
  await m.settle('a');
  assert.deepEqual(m.started, ['a', 'b', 'c']);
  await m.settle('b');
  await m.settle('c');
  assert.equal((await done).exit, 0);
});

test('runDependencyOrder: after a failure nothing new starts, what is running finishes, and the exit code is kept', async () => {
  const m = manual();
  const done = runDependencyOrder({
    deps: { a: [], b: [], c: ['b'], d: [] },
    concurrency: 2,
    start: m.start,
  });
  await tick();
  await m.settle('a', 3);
  assert.deepEqual(m.started, ['a', 'b']);
  await m.settle('b');
  assert.deepEqual(await done, {
    exit: 3,
    succeeded: ['b'],
    failed: ['a'],
    unstarted: ['c', 'd'],
  });
});

test('runDependencyOrder: a start() that rejects is a failure, not a hang', async () => {
  const res = await runDependencyOrder({
    deps: { a: [], b: ['a'] },
    concurrency: 1,
    start: async () => {
      throw new Error('spawn');
    },
  });
  assert.deepEqual(res, {
    exit: 1,
    succeeded: [],
    failed: ['a'],
    unstarted: ['b'],
  });
});

test('runDependencyOrder: a cycle throws instead of reporting success', async () => {
  await assert.rejects(
    runDependencyOrder({
      deps: { a: ['b'], b: ['a'] },
      concurrency: 2,
      start: async () => 0,
    }),
    /cycle.*a, b/,
  );
});

test('publishedSince: the packages whose published version changed, including first publishes', () => {
  const before = {
    '@adhd/a': { version: '1.0.0' },
    '@adhd/b': { version: '2.0.0' },
  };
  const after = {
    '@adhd/a': { version: '1.0.1' },
    '@adhd/b': { version: '2.0.0' },
    '@adhd/c': { version: '0.1.0' },
  };
  assert.deepEqual(publishedSince(before, after), ['@adhd/a', '@adhd/c']);
});
