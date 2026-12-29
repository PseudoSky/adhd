/**
 * guards: a package with an external @adhd/* dependency (never versioned in this workspace, so never in published-state.json) is refused only when the registry holds no version that satisfies its range
 * tier: S
 * cites: backlog cc87588f-b117-47c2-aa27-44f59cb5f787 (publish gate refuses external @adhd/* dependencies); related a0d62595-1f65-485e-a26a-0bd3cca2bd8d
 * failure mode: a cache miss is reported without asking the registry, so a range the registry satisfies blocks a publish; or a cache hit is overridden by a registry lookup
 * red run: with the registry lookup ignored on a cache miss (`if (typeof opts.registryVersions === 'function')` forced false), the first test fails with a non-empty result
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { unpublishedInternalDeps } = createRequire(import.meta.url)('./internal-deps-published.js');

const state = { '@adhd/workspace-a': { version: '1.2.0' } };

test('an external range the registry satisfies passes without a cache entry', () => {
  const registry = { '@adhd/external': ['0.5.0', '0.6.0', '0.6.1'] };
  const lookups = [];
  const missing = unpublishedInternalDeps({ dependencies: { '@adhd/external': '~0.6.0' } }, state, {
    registryVersions: (dep) => (lookups.push(dep), registry[dep] || []),
  });
  assert.deepEqual(missing, []);
  assert.deepEqual(lookups, ['@adhd/external']);
});

test('an external range no registry version satisfies is reported as unpublished', () => {
  const missing = unpublishedInternalDeps({ dependencies: { '@adhd/external': '^0.13.3' } }, state, {
    registryVersions: () => ['0.12.9'],
  });
  assert.deepEqual(missing, [{ field: 'dependencies', dep: '@adhd/external', range: '^0.13.3', published: null }]);
});

test('an external package the registry does not hold is reported (fail closed on an empty or unknown answer)', () => {
  const missing = unpublishedInternalDeps({ dependencies: { '@adhd/ghost': '^1.0.0' } }, state, {
    registryVersions: () => [],
  });
  assert.deepEqual(missing, [{ field: 'dependencies', dep: '@adhd/ghost', range: '^1.0.0', published: null }]);
});

test('a recorded workspace package is answered by the cache and the registry is never asked', () => {
  const lookups = [];
  const registryVersions = (dep) => (lookups.push(dep), ['9.9.9']);
  assert.deepEqual(unpublishedInternalDeps({ dependencies: { '@adhd/workspace-a': '^1.2.0' } }, state, { registryVersions }), []);
  assert.deepEqual(unpublishedInternalDeps({ dependencies: { '@adhd/workspace-a': '^1.3.0' } }, state, { registryVersions }), [
    { field: 'dependencies', dep: '@adhd/workspace-a', range: '^1.3.0', published: '1.2.0' },
  ]);
  assert.deepEqual(lookups, []);
});

test('without the registry option a cache miss is still reported, with no network read', () => {
  assert.deepEqual(unpublishedInternalDeps({ dependencies: { '@adhd/external': '~0.6.0' } }, state), [
    { field: 'dependencies', dep: '@adhd/external', range: '~0.6.0', published: null },
  ]);
});
