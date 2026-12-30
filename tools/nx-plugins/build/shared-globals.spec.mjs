/**
 * guards: a test or a release-only script re-enters nx.json `sharedGlobals`, so editing it empties every project's cache;
 *   or a file the plugins and executors load falls out of it, so a cached result survives a change to what produced it
 * tier: S (reads nx.json and the tracked files; runs no nx)
 * cites: backlog 8b764d87
 * teeth: red: node --test tools/nx-plugins/build/shared-globals.spec.mjs -> fails with the `!` entries removed from
 *   nx.json, or with one added for a file an executor requires
 *
 * Run: node --test tools/nx-plugins/build/shared-globals.spec.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, matchesGlob, posix } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '../../..');
const { cleanGitEnv } = createRequire(import.meta.url)('../lib/git-env.js');
const read = (file) => readFileSync(join(root, file), 'utf8');

const tracked = execFileSync(
  'git',
  ['ls-files', 'tools/nx-plugins/build', 'tools/nx-plugins/lint'],
  { cwd: root, encoding: 'utf8', env: cleanGitEnv() },
)
  .split('\n')
  .filter(Boolean);

const patterns = JSON.parse(read('nx.json')).namedInputs.sharedGlobals.map(
  (p) => p.replace('{workspaceRoot}/', ''),
);
const hashed = (file) =>
  patterns.some((p) => !p.startsWith('!') && matchesGlob(file, p)) &&
  !patterns.some((p) => p.startsWith('!') && matchesGlob(file, p.slice(1)));

const B = 'tools/nx-plugins/build';
/** Run by `pnpm release` or by hand; nothing that writes a cached output loads them. */
const RELEASE_ONLY = [
  `${B}/executors/smoke-test/run-release.mjs`,
  `${B}/executors/smoke-test/task-report.mjs`,
  `${B}/executors/smoke-test/clean-room-smoke.mjs`,
  `${B}/executors/sync-global/sync-global.mjs`,
  `${B}/executors/sync-global/global-roots.mjs`,
  `${B}/executors/publish/release-commit.mjs`,
  `${B}/executors/publish/release-pending.mjs`,
  `${B}/executors/publish/release-publish.mjs`,
  `${B}/lib/release-pending.js`,
  `${B}/lib/release-plan.js`,
  `${B}/lib/release-waves.js`,
];

const withoutComments = (source) =>
  source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

/** The files a script names: relative require/import, `join(__dirname, …)`, and workspace paths to other scripts. */
function loadedBy(file) {
  const source = withoutComments(read(file));
  const here = posix.dirname(file);
  const relative = [
    ...source.matchAll(
      /(?:require\(|from\s+|import\(|join\(__dirname,\s*)['"]([^'"]+)['"]/g,
    ),
  ]
    .map((m) => m[1])
    .filter((spec) => /^\.|\.[cm]?js$/.test(spec))
    .map((spec) => posix.join(here, spec));
  const fromRoot = [
    ...source.matchAll(/tools\/nx-plugins\/(?:build|lint)\/[\w./-]+\.[cm]?js/g),
  ].map((m) => m[0]);
  return [...relative, ...fromRoot]
    .map((path) =>
      [path, `${path}.js`, `${path}.mjs`, `${path}/index.js`].find(
        (p) => /\.[cm]?js(on)?$/.test(p) && existsSync(join(root, p)),
      ),
    )
    .filter(Boolean);
}

/** Everything the plugins and executors reach: what can change a task's output. */
function producers() {
  const executors = JSON.parse(read(`${B}/executors.json`)).executors;
  const queue = [
    `${B}/plugin.js`,
    'tools/nx-plugins/lint/plugin.js',
    ...Object.values(executors).flatMap((e) => [
      posix.join(B, `${e.implementation}.js`),
      posix.join(B, e.schema),
    ]),
  ];
  const seen = new Set();
  while (queue.length) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    if (!file.endsWith('.json')) queue.push(...loadedBy(file));
  }
  return [...seen].filter((f) => tracked.includes(f));
}

test('everything a plugin or executor loads is hashed by every task', () => {
  const loaded = producers();
  // The walk reaches indirect loads: a require two levels down, and a script named by path.
  for (const known of [
    `${B}/lib/npm-force-tty.cjs`,
    `${B}/executors/verify/verify-dist-load.mjs`,
    `${B}/executors/version/compare-published.js`,
  ])
    assert.ok(loaded.includes(known), `walk missed ${known}`);
  assert.deepEqual(
    loaded.filter((f) => !hashed(f)),
    [],
  );
});

test('the typecheck ratchet and its baselines stay hashed', () => {
  assert.deepEqual(
    tracked
      .filter((f) => f.includes('/typecheck-spec/') && !/\.spec\./.test(f))
      .filter((f) => !hashed(f)),
    [],
  );
});

test('no spec or e2e file empties every cache', () => {
  const tests = tracked.filter((f) => /\.(spec|e2e)\.mjs$/.test(f));
  assert.ok(tests.length > 30);
  assert.deepEqual(tests.filter(hashed), []);
});

test('no release-only script or doc empties every cache', () => {
  const quiet = [...RELEASE_ONLY, `${B}/README.md`];
  for (const file of quiet) assert.ok(tracked.includes(file), `gone: ${file}`);
  assert.deepEqual(quiet.filter(hashed), []);
});

// Left out of every project's cache key, so the tests of the build tooling itself have to declare them.
test('the @adhd/nx-plugins test targets still hash what sharedGlobals leaves out', () => {
  const { targets } = JSON.parse(read('tools/nx-plugins/project.json'));
  const left = tracked.filter(
    (file) => /^tools\/nx-plugins\/(build|lint)\//.test(file) && !hashed(file),
  );
  assert.ok(left.includes(`${B}/executors/smoke-test/run-release.mjs`));
  for (const name of ['test', 'e2e']) {
    const globs = targets[name].inputs
      .filter((i) => typeof i === 'string' && i.includes('{workspaceRoot}/'))
      .map((i) => i.replace('{workspaceRoot}/', ''));
    const hashes = (file) =>
      globs.some((g) => !g.startsWith('!') && matchesGlob(file, g)) &&
      !globs.some((g) => g.startsWith('!') && matchesGlob(file, g.slice(1)));
    assert.deepEqual(
      left.filter((file) => !hashes(file)),
      [],
      `${name} would serve a stale result`,
    );
  }
});
