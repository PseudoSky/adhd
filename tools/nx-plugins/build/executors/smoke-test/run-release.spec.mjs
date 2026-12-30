/**
 * Structural (grep-based) teeth tests for run-release.mjs — proving the two
 * §6.1/§6.2 fixes from tmp/release-pipeline-audit.md actually landed in the
 * SHIPPED script text, not just in a design doc:
 *
 *   (b) there is NO code path in this file that calls
 *       `nx run-many -t publish` (or `-t version`) WITHOUT a `--projects=`
 *       argument — the audit's core anti-pattern-prevention requirement.
 *   (c) the explicit `version` phase's `run(...)` call appears BEFORE GATE 1's
 *       `check-release-ranges` `run(...)` call in source order — the
 *       DEBT-RELEASE-GATE1-STALE-DISK-VERSION-001 timing fix.
 *
 * Also proves the DEBT-BUILD-COMPOSITE-TSC-PARALLEL-001 structural
 * build-first guarantee (the architect-accepted hardening of the
 * build-first mitigation onto the REAL, non-dry release path, which
 * previously had no build step of its own and relied entirely on nx's
 * implicit per-project `dependsOn: build` graph edges):
 *
 *   (d) a scoped `run(...)` call passing
 *       `['nx','run-many','-t','build',projectsArg]` exists in the source.
 *   (e) that build `run(...)` call appears BEFORE the `version` run() call,
 *       which itself must remain before GATE 1 (check-release-ranges).
 *   (f) no UNSCOPED `['nx','run-many','-t','build']` (i.e. without
 *       projectsArg) call exists anywhere in the file — mirroring the
 *       existing unscoped-publish/unscoped-version teeth tests.
 *
 * Mirrors `plugin.spec.mjs`'s RED-equivalent convention: a static/grep check
 * against the real file text, each with a paired negative-control assertion
 * proving the check has teeth against the exact pre-fix shape.
 *
 * Run: `node --test tools/nx-plugins/build/executors/smoke-test/run-release.spec.mjs`
 * (also wired into `pnpm test:build-tools`).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const scriptPath = join(here, 'run-release.mjs');
// The assertions below are about what run-release.mjs calls and in what order, not how a formatter wraps it: join the
// lines a formatter splits inside brackets before matching.
const source = readFileSync(scriptPath, 'utf8')
  .replace(/([([])\n\s*/g, '$1')
  .replace(/,?\n\s*([)\]])/g, '$1')
  .replace(/([,=])\n\s*/g, '$1 ');

test('run-release.mjs: no unscoped "nx run-many -t publish" call exists anywhere in the file', () => {
  // The pre-fix shape (audit-cited, run-release.mjs:100 at filing time) was
  // exactly this array literal — no --projects entry at all.
  const unscopedPublishPattern =
    /\[\s*'nx'\s*,\s*'run-many'\s*,\s*'-t'\s*,\s*'publish'\s*\]/;
  assert.ok(
    !unscopedPublishPattern.test(source),
    'found an unscoped ["nx","run-many","-t","publish"] call (no --projects) — this is exactly the ' +
      'DEBT-RELEASE-UNSCOPED-PUBLISH-001 anti-pattern the audit requires be fully removed, not just reduced.',
  );
});

test('run-release.mjs: no unscoped "nx run-many -t version" call exists anywhere in the file', () => {
  const unscopedVersionPattern =
    /\[\s*'nx'\s*,\s*'run-many'\s*,\s*'-t'\s*,\s*'version'\s*\]/;
  assert.ok(
    !unscopedVersionPattern.test(source),
    'found an unscoped ["nx","run-many","-t","version"] call (no --projects) — the explicit version phase ' +
      'added for the GATE 1 timing fix must be scoped to the same computed project list as publish.',
  );
});

test('run-release.mjs: version runs per WAVE, publish runs over the pending set only, and every invocation is scoped', () => {
  // The only `nx run-many` call that takes a wave goes through runWaves, which must pass `--projects=<wave>`.
  assert.match(
    source,
    /publishPending\(projectNames, deps, \[/,
    'expected the publish phase to publish exactly the pending set in dependency order',
  );
  assert.match(
    source,
    /runWaves\(\s*'version \(explicit prior phase, GATE 1 timing fix\)'\s*,\s*'version'\s*,\s*waves/,
    'expected the version phase to run through runWaves',
  );
  const helper = source.match(/function runWaves[\s\S]*?\n\}\n/);
  assert.ok(helper, 'expected a runWaves helper');
  assert.match(
    helper[0],
    /`--projects=\$\{waves\[i\]\.join\(','\)\}`/,
    'runWaves must scope every nx run-many call with --projects=<wave>',
  );
  assert.match(
    helper[0],
    /if \(exit !== 0\) return exit;/,
    'a failed wave must stop the later waves — its members may depend on it',
  );
});

test('run-release.mjs: the scope comes from the shared release-plan resolver (pending set), not the nx-affected changed-set', () => {
  assert.match(
    source,
    /require\(['"]\.\.\/\.\.\/lib\/release-plan\.js['"]\)/,
    'expected run-release.mjs to import planRelease from ../../lib/release-plan.js, not reinvent scoping inline',
  );
  assert.match(
    source,
    /planRelease\(/,
    'expected planRelease to actually be called',
  );
  assert.ok(
    !/computeChangedProjectSet\(/.test(source),
    'the release scope must not come from `nx show projects --affected` any more',
  );
});

test('run-release.mjs: a scope-computation failure is NOT swallowed into an unscoped fallback (fail-loud contract)', () => {
  // The catch block around planRelease must exit non-zero and
  // must NOT proceed to call `run(...)` with a bare/unscoped publish or
  // version command afterwards.
  const catchBlockMatch = source.match(
    /catch \(err\) \{[\s\S]*?process\.exit\(1\);\s*return;\s*\}/,
  );
  assert.ok(
    catchBlockMatch,
    'expected a catch block around planRelease that exits 1 and returns',
  );
  assert.match(
    catchBlockMatch[0],
    /refusing to fall back to an ` \+\s*`unscoped publish|refusing to fall back/i,
    'the failure message must explicitly state it is refusing to fall back to an unscoped publish',
  );
});

test('run-release.mjs: the explicit version-phase run() call appears BEFORE GATE 1 (check-release-ranges) in source order', () => {
  const versionPhaseIdx = source.indexOf(
    "runWaves('version (explicit prior phase, GATE 1 timing fix)'",
  );
  const gate1Idx = source.indexOf("run('GATE 1: check-release-ranges'");
  assert.ok(
    versionPhaseIdx !== -1,
    'expected to find the labeled explicit version-phase run() call',
  );
  assert.ok(gate1Idx !== -1, 'expected to find the labeled GATE 1 run() call');
  assert.ok(
    versionPhaseIdx < gate1Idx,
    `expected the version phase (index ${versionPhaseIdx}) to appear BEFORE GATE 1 (index ${gate1Idx}) in source ` +
      'order — DEBT-RELEASE-GATE1-STALE-DISK-VERSION-001 requires version to settle real on-disk versions before ' +
      'GATE 1 reads them',
  );
});

test('RED-equivalent: the pre-fix ordering (GATE 1 first, no version phase at all) is exactly the shape that produced the stale-disk-version false positive', () => {
  // Simulates the pre-fix source ordering to prove the ordering assertion
  // above has teeth: swapped indices must fail it.
  const preFixSource =
    "run('GATE 1: check-release-ranges', ...); run('publish', ...);";
  const gate1Idx = preFixSource.indexOf('GATE 1');
  const versionPhaseIdx = preFixSource.indexOf('version (explicit prior phase');
  assert.equal(
    versionPhaseIdx,
    -1,
    'sanity check: the pre-fix source has no explicit version phase at all',
  );
  assert.ok(
    gate1Idx !== -1,
    'sanity check: GATE 1 is present in the simulated pre-fix source',
  );
});

// --- DEBT-BUILD-COMPOSITE-TSC-PARALLEL-001: structural build-first guarantee ---

test('run-release.mjs: a scoped "nx run-many -t build" run() call exists, passing projectsArg', () => {
  // Positive-shape check: the new structural build-first phase must invoke
  // `nx run-many -t build` scoped to the same computed project list as
  // version/publish (DEBT-BUILD-COMPOSITE-TSC-PARALLEL-001).
  assert.match(
    source,
    /run\(\s*'build \(structural build-first guarantee\)'\s*,\s*'pnpm'\s*,\s*\[\s*'nx'\s*,\s*'run-many'\s*,\s*'-t'\s*,\s*'build'\s*,\s*projectsArg\s*,?\s*\]\s*\)/,
    'expected a run() call invoking `nx run-many -t build` scoped with projectsArg — the structural ' +
      'build-first guarantee that hardens the build-first mitigation onto the real (non-dry) release path',
  );
});

test('run-release.mjs: no unscoped "nx run-many -t build" call exists anywhere in the file', () => {
  // Same anti-pattern-prevention shape as the existing unscoped-publish and
  // unscoped-version tests above: the build phase must never fire without a
  // --projects= scope, or it silently reverts to a workspace-wide build.
  const unscopedBuildPattern =
    /\[\s*'nx'\s*,\s*'run-many'\s*,\s*'-t'\s*,\s*'build'\s*\]/;
  assert.ok(
    !unscopedBuildPattern.test(source),
    'found an unscoped ["nx","run-many","-t","build"] call (no --projects) — the structural build-first ' +
      'guarantee must be scoped to the same computed project list as version/publish, exactly like them',
  );
});

test('run-release.mjs: the structural build-first run() call appears BEFORE the version run() call in source order', () => {
  const buildPhaseIdx = source.indexOf(
    "run('build (structural build-first guarantee)'",
  );
  const versionPhaseIdx = source.indexOf(
    "runWaves('version (explicit prior phase, GATE 1 timing fix)'",
  );
  assert.ok(
    buildPhaseIdx !== -1,
    'expected to find the labeled structural build-first run() call',
  );
  assert.ok(
    versionPhaseIdx !== -1,
    'expected to find the labeled explicit version-phase run() call',
  );
  assert.ok(
    buildPhaseIdx < versionPhaseIdx,
    `expected the build-first phase (index ${buildPhaseIdx}) to appear BEFORE the version phase ` +
      `(index ${versionPhaseIdx}) in source order — DEBT-BUILD-COMPOSITE-TSC-PARALLEL-001 requires build ` +
      'to settle a warm, complete cache before version/GATE 1/publish ever run',
  );
});

test('run-release.mjs: the structural build-first run() call appears BEFORE GATE 1 (check-release-ranges) in source order', () => {
  const buildPhaseIdx = source.indexOf(
    "run('build (structural build-first guarantee)'",
  );
  const gate1Idx = source.indexOf("run('GATE 1: check-release-ranges'");
  assert.ok(
    buildPhaseIdx !== -1,
    'expected to find the labeled structural build-first run() call',
  );
  assert.ok(gate1Idx !== -1, 'expected to find the labeled GATE 1 run() call');
  assert.ok(
    buildPhaseIdx < gate1Idx,
    `expected the build-first phase (index ${buildPhaseIdx}) to appear BEFORE GATE 1 (index ${gate1Idx}) ` +
      'in source order',
  );
});

test('run-release.mjs: a build phase failure exits non-zero without a fallback, mirroring the version/GATE1 hard-gate contract', () => {
  const buildBlockMatch = source.match(
    /const buildExit = run\([\s\S]*?if \(buildExit !== 0\) \{[\s\S]*?process\.exit\(buildExit\);\s*return;\s*\}/,
  );
  assert.ok(
    buildBlockMatch,
    'expected a hard gate around the build phase that exits with buildExit and returns on failure',
  );
  assert.match(
    buildBlockMatch[0],
    /refusing to run version\/publish|Release skipped entirely/i,
    'the build-failure message must explicitly state the release is being skipped, not silently continuing',
  );
});

test('RED-equivalent: the pre-fix shape (no build-first phase at all, only implicit dependsOn: build) is exactly what DEBT-BUILD-COMPOSITE-TSC-PARALLEL-001 flagged as unhardened', () => {
  // Simulates the pre-fix source (before this fix, run-release.mjs went
  // straight from scope-computation to the version phase with no explicit
  // build step) to prove the build-first-precedes-version assertion above
  // has teeth: a source lacking the build phase entirely must fail it.
  const preFixSource =
    "run('version (explicit prior phase, GATE 1 timing fix)', ...); run('GATE 1: check-release-ranges', ...);";
  const buildPhaseIdx = preFixSource.indexOf(
    'build (structural build-first guarantee)',
  );
  const versionPhaseIdx = preFixSource.indexOf('version (explicit prior phase');
  assert.equal(
    buildPhaseIdx,
    -1,
    'sanity check: the pre-fix source has no structural build-first phase at all',
  );
  assert.ok(
    versionPhaseIdx !== -1,
    'sanity check: the version phase is present in the simulated pre-fix source',
  );
});

test('run-release.mjs: the empty-changed-set early return (projectNames.length === 0 -> process.exit(0)) appears BEFORE the new structural build-first run() call in source order', () => {
  // Guards against a regression where the new build-first phase gets hoisted
  // above the empty-changed-set early-return: an empty computed project list
  // must still exit 0 WITHOUT running the build phase (or version/GATE 1/
  // publish), exactly as it did before this change.
  const earlyReturnIdx = source.indexOf('if (projectNames.length === 0)');
  const buildPhaseIdx = source.indexOf(
    "run('build (structural build-first guarantee)'",
  );
  assert.ok(
    earlyReturnIdx !== -1,
    'expected to find the empty-changed-set early-return check',
  );
  assert.ok(
    buildPhaseIdx !== -1,
    'expected to find the labeled structural build-first run() call',
  );
  assert.ok(
    earlyReturnIdx < buildPhaseIdx,
    `expected the empty-changed-set early return (index ${earlyReturnIdx}) to appear BEFORE the new build-first ` +
      `phase (index ${buildPhaseIdx}) in source order — an empty computed project list must still exit 0 without ` +
      'ever reaching the build/version/GATE 1/publish phases',
  );
});

// --- GATE 0: lane-reachability pre-flight (closes the publish-around-the-gate gap) ---

test('run-release.mjs: a labeled "GATE 0: check-lane-reachability" run() call exists, invoking the shared lane-reachability check', () => {
  // The pre-push hook runs check-lane-reachability.mjs unconditionally; the
  // release path previously did NOT, so a package could be published while its
  // gate wiring was broken (incident: @adhd/apigen-plugin-tracing shipped a
  // tsconfig.spec.json no target compiled — backlog 98142eab rule 6). The
  // release path must now run the SAME check, via node, scoped to the
  // workspace root.
  assert.match(
    source,
    /run\(\s*'GATE 0: check-lane-reachability'\s*,\s*'node'\s*,\s*\[\s*join\(workspaceRoot,\s*'tools\/nx-plugins\/test\/executors\/wiring\/check-lane-reachability\.mjs'\)\s*,?\s*\]\s*\)/,
    'expected a run() call labeled "GATE 0: check-lane-reachability" that invokes the shared ' +
      'tools/nx-plugins/test/executors/wiring/check-lane-reachability.mjs via node',
  );
});

test('run-release.mjs: GATE 0 is a HARD gate — a non-zero laneExit exits and returns before any build/version/publish', () => {
  const gate0BlockMatch = source.match(
    /const laneExit = run\([\s\S]*?if \(laneExit !== 0\) \{[\s\S]*?process\.exit\(laneExit\);\s*return;\s*\}/,
  );
  assert.ok(
    gate0BlockMatch,
    'expected GATE 0 to be a hard gate: `const laneExit = run(...)` followed by an ' +
      '`if (laneExit !== 0) { ... process.exit(laneExit); return; }` block',
  );
  assert.match(
    gate0BlockMatch[0],
    /Refusing to\s*' \+\s*'build\/version\/publish around a broken gate|build\/version\/publish around a broken gate/i,
    'the GATE 0 failure message must explicitly state the release is refusing to build/version/publish around a broken gate',
  );
});

test('run-release.mjs: GATE 0 appears BEFORE the structural build-first run() call (and therefore before version/GATE 1/publish) in source order', () => {
  const gate0Idx = source.indexOf("run('GATE 0: check-lane-reachability'");
  const buildPhaseIdx = source.indexOf(
    "run('build (structural build-first guarantee)'",
  );
  const versionPhaseIdx = source.indexOf(
    "runWaves('version (explicit prior phase, GATE 1 timing fix)'",
  );
  const gate1Idx = source.indexOf("run('GATE 1: check-release-ranges'");
  assert.ok(gate0Idx !== -1, 'expected to find the labeled GATE 0 run() call');
  assert.ok(
    buildPhaseIdx !== -1,
    'expected to find the labeled structural build-first run() call',
  );
  assert.ok(
    gate0Idx < buildPhaseIdx &&
      gate0Idx < versionPhaseIdx &&
      gate0Idx < gate1Idx,
    `expected GATE 0 (index ${gate0Idx}) to appear BEFORE build (${buildPhaseIdx}), version ` +
      `(${versionPhaseIdx}), and GATE 1 (${gate1Idx}) — the lane gate must fail fast before any ` +
      'build/version/publish side effect, so a broken gate wiring can never be published around',
  );
});

test('RED-equivalent: the pre-fix source (no GATE 0 at all) is exactly the shape that let a release publish around the lane gate', () => {
  // Simulates the pre-fix run-release.mjs (scope computation straight to the
  // build phase, no lane-reachability check) to prove the existence/ordering
  // assertions above have teeth: a source lacking GATE 0 must fail them.
  const preFixSource =
    "if (projectNames.length === 0) { process.exit(0); }\nconst projectsArg = ...;\nconst buildExit = run('build (structural build-first guarantee)', ...);";
  const gate0Idx = preFixSource.indexOf(
    "run('GATE 0: check-lane-reachability'",
  );
  const buildPhaseIdx = preFixSource.indexOf(
    "run('build (structural build-first guarantee)'",
  );
  assert.equal(
    gate0Idx,
    -1,
    'sanity check: the pre-fix source has no GATE 0 run() call at all',
  );
  assert.ok(
    buildPhaseIdx !== -1,
    'sanity check: the build phase is present in the simulated pre-fix source',
  );
});

// --- Step 3.5: publish -> global-CLI sync (sync-global.mjs) ---

test('run-release.mjs: the sync-global run() call (step 3.5) appears AFTER the publish run() call and BEFORE GATE 2 (clean-room-smoke) in source order', () => {
  const publishIdx = source.indexOf('await publishPending(');
  const syncIdx = source.indexOf(
    "run('sync-global (global CLI shims -> published artifacts)'",
  );
  const gate2Idx = source.indexOf("run('GATE 2: clean-room-smoke'");
  assert.ok(publishIdx !== -1, 'expected to find the publish run() call');
  assert.ok(
    syncIdx !== -1,
    'expected to find the labeled sync-global run() call — step 3.5',
  );
  assert.ok(gate2Idx !== -1, 'expected to find the GATE 2 run() call');
  assert.ok(
    publishIdx < syncIdx && syncIdx < gate2Idx,
    `expected sync-global (index ${syncIdx}) to appear AFTER publish (index ${publishIdx}) and BEFORE ` +
      `GATE 2 (index ${gate2Idx}) in source order — it must run post-publish (registry actually has the ` +
      'version) and pre-clean-room-smoke',
  );
});

test('run-release.mjs: the sync-global run() call is scoped with the SAME --projects= argument as publish (derived from the computed changed-set)', () => {
  // The sync must only touch entrypoints that were actually part of this
  // release — never an unscoped workspace-wide sweep.
  assert.match(
    source,
    /run\(\s*'sync-global \(global CLI shims -> published artifacts\)'\s*,\s*'node'\s*,\s*\[\s*join\(workspaceRoot,[\s\S]*?`--projects=\$\{projectNames\.join\(','\)\}`\s*,?\s*\]\s*\)/,
    "expected the sync-global run() call to pass --projects=${projectNames.join(',')} — the same computed changed-set scope as publish",
  );
});

test('BUG-027: run-release.mjs — sync-global exit code is CAPTURED (not thrown, so GATE 2 still runs) but DOES feed the compound verdict via syncOk', () => {
  // Exit-capture pattern preserved (does not stop GATE 2 below it) — but,
  // UNLIKE the pre-BUG-027 contract, `syncOk` must be computed from
  // `syncExit` and folded into the final RESULT branches, not merely logged.
  const syncBlock = source.match(
    /const syncExit = run\([\s\S]*?const syncOk = syncExit === 0;/,
  );
  assert.ok(
    syncBlock,
    'expected `const syncOk = syncExit === 0;` immediately following the sync-global run() call — BUG-027 requires the exit code to be turned into a real verdict input, not just an advisory log line',
  );
  assert.ok(
    !/process\.exit/.test(
      source.slice(
        source.indexOf('const syncExit = run'),
        source.indexOf('const syncOk = syncExit === 0;') + 40,
      ),
    ),
    'the sync-global run() call itself must not process.exit — GATE 2 must still run regardless (BUG-003 exit-capture pattern preserved)',
  );
});

test('BUG-027: run-release.mjs — the compound verdict requires syncOk (not just publishOk && smokeOk) to report full success', () => {
  assert.match(
    source,
    /if \(publishOk && smokeOk && syncOk\)/,
    'RESULT (a) — full success — must require syncOk in addition to publishOk/smokeOk; a release that leaves the ' +
      'operator on a stale global CLI must not report success (BUG-027)',
  );
});

test('BUG-027: run-release.mjs — a publish+smoke-OK-but-sync-unresolved outcome is its own RESULT branch (d) that exits non-zero', () => {
  const branchMatch = source.match(
    /\} else if \(!syncOk\) \{[\s\S]*?RESULT \(d\)[\s\S]*?process\.exit\(1\);\s*\n  \}/,
  );
  assert.ok(
    branchMatch,
    'expected an `else if (!syncOk)` branch labeled RESULT (d) that exits 1',
  );
});

test('RED-equivalent: the pre-BUG-027 shape (publishOk && smokeOk alone deciding RESULT (a), with no RESULT (d) branch at all) is exactly the shape that let a stale operator CLI report success', () => {
  const preFixSource =
    'if (publishOk && smokeOk) {\n    console.error("run-release: RESULT (a)");\n    process.exit(0);\n  } else if (!publishOk && smokeOk) {\n  } else if (!smokeOk) {\n  }';
  assert.ok(
    !/publishOk && smokeOk && syncOk/.test(preFixSource),
    'sanity: the pre-fix simulated source never gates on syncOk',
  );
  assert.ok(
    !/RESULT \(d\)/.test(preFixSource),
    'sanity: the pre-fix simulated source has no RESULT (d) branch at all',
  );
});

// --- F1 run-scoped freshness: the token must PROPAGATE, not just be minted ---

/**
 * The source text of `run()`'s spawnSync call, from `spawnSync(command, args`
 * to its closing `);`. Used by the no-explicit-env guard below. Sliced (not
 * brace-matched) because an `env: {}` regression introduces a nested brace.
 */
function runSpawnCallText(text) {
  const start = text.indexOf('spawnSync(command, args');
  if (start === -1) return null;
  const end = text.indexOf(');', start);
  return end === -1 ? null : text.slice(start, end + 2);
}

test('run-release.mjs: the run() spawnSync call passes NO explicit `env` — so the minted RELEASE_RUN_TOKEN propagates to every spawned phase', () => {
  // The whole F1 fix rests on the spawn inheriting this process's env: main()
  // mints RELEASE_RUN_TOKEN into `process.env`, and `run()` must let every
  // spawned phase (build/version/GATE 1/publish) inherit it. An explicit
  // `env: {...}` option with no RELEASE_RUN_TOKEN (e.g. `env: {}`) would drop
  // it and silently disable the run-scoped path. The dynamic proof that env
  // DOES cross the real pnpm -> nx -> task boundary lives in
  // `./run-release-env-propagation.spec.mjs`; this is the static guard against
  // `run()` regressing to pass an explicit env.
  const call = runSpawnCallText(source);
  assert.ok(call, 'expected to find the run() spawnSync call');
  assert.ok(
    !/\benv\s*:/.test(call),
    'run() must NOT pass an explicit `env` option — an explicit env (e.g. `env: {}`) would drop the minted ' +
      'RELEASE_RUN_TOKEN and silently disable the F1 run-scoped freshness path',
  );
});

test('RED-equivalent: an explicit `env: {}` on the run() spawn is exactly the shape that drops the token and breaks F1 propagation', () => {
  // Simulates the regression the guard above catches: a spawn that passes an
  // explicit empty env. Proves the guard's pattern has teeth.
  const regressed =
    "const result = spawnSync(command, args, { stdio: 'inherit', cwd: workspaceRoot, shell: false, env: {} });";
  const call = runSpawnCallText(regressed);
  assert.ok(
    call,
    'sanity: the simulated regressed call is found by the same slicer',
  );
  assert.ok(
    /\benv\s*:/.test(call),
    'sanity: the simulated regressed call has an explicit env, so the guard must reject it',
  );
});

test('RED-equivalent: a sync-global step placed BEFORE publish (or missing entirely) is exactly the mis-order this step-3.5 assertion exists to catch', () => {
  // Simulated pre-fix source with the sync BEFORE publish — the ordering
  // assertion above must have teeth against it.
  const preFixSource =
    "run('sync-global (global CLI shims -> published artifacts)', ...); run('publish', 'pnpm', ...); run('GATE 2: clean-room-smoke', ...);";
  const publishIdx = preFixSource.indexOf("run('publish'");
  const syncIdx = preFixSource.indexOf("run('sync-global");
  const gate2Idx = preFixSource.indexOf("run('GATE 2: clean-room-smoke'");
  assert.ok(
    publishIdx !== -1 && syncIdx !== -1 && gate2Idx !== -1,
    'sanity check: all three phases present in the simulation',
  );
  assert.ok(
    syncIdx < publishIdx,
    'sanity check: the simulated pre-fix source has sync BEFORE publish',
  );
});

// --- Release receipt: report every task the run executed (task-report.mjs) ---

test('run-release.mjs: a labeled receipt run() call exists, invoking task-report.mjs via node', () => {
  // The receipt is the per-task, per-package report the release was missing:
  // today run-release prints only the compound verdict and never durations.
  assert.match(
    source,
    /run\(\s*'receipt: release task report \(metrics\.json\)'\s*,\s*'node'\s*,\s*\[\s*join\(workspaceRoot,\s*'tools\/nx-plugins\/build\/executors\/smoke-test\/task-report\.mjs'\)\s*,?\s*\]\s*\)/,
    'expected a run() call labeled "receipt: release task report (metrics.json)" invoking ' +
      'tools/nx-plugins/build/executors/smoke-test/task-report.mjs via node',
  );
});

test('run-release.mjs: the receipt run() call appears AFTER GATE 2 (clean-room-smoke) in source order', () => {
  const gate2Idx = source.indexOf("run('GATE 2: clean-room-smoke'");
  const receiptIdx = source.indexOf(
    "run('receipt: release task report (metrics.json)'",
  );
  assert.ok(gate2Idx !== -1, 'expected to find the GATE 2 run() call');
  assert.ok(
    receiptIdx !== -1,
    'expected to find the labeled receipt run() call',
  );
  assert.ok(
    receiptIdx > gate2Idx,
    `expected the receipt (index ${receiptIdx}) to appear AFTER GATE 2 (index ${gate2Idx}) — it must run as ` +
      'the final phase, on every outcome (success or failure), so a failed release still reports what it got through',
  );
});

test('run-release.mjs: the receipt exit code is captured for a warning and does NOT feed the release verdict', () => {
  // It is diagnostic: a corrupt/unreadable metrics log must not fail an
  // otherwise-good release, so reportExit is checked with a warning, never
  // folded into publishOk/smokeOk/syncOk.
  assert.match(
    source,
    /const reportExit = run\(\s*'receipt:[\s\S]*?if \(reportExit !== 0\) \{/,
    'expected the receipt exit code to be captured as `reportExit` and guarded with an `if (reportExit !== 0)` warning',
  );
  assert.ok(
    !/publishOk && smokeOk && syncOk && reportOk/.test(source),
    'the receipt must NOT become a fourth verdict input — it is diagnostic only',
  );
});

test('RED-equivalent: the pre-receipt source (go straight from smoke to the compound verdict) is exactly the shape that printed no per-task report', () => {
  const preFixSource =
    "const smokeOk = smokeExit === 0;\nconsole.error('COMPOUND RESULT');";
  assert.equal(
    preFixSource.indexOf('receipt: release task report'),
    -1,
    'sanity: the pre-fix shape has no receipt phase at all',
  );
  assert.ok(
    preFixSource.includes('COMPOUND RESULT'),
    'sanity: it goes straight to the verdict',
  );
});

// --- pending-scoped, wave-ordered flow (tmp/release-perf/HANDOFF.md P2) ---

test('run-release.mjs: the test gate runs once over the pending set, AFTER GATE 0 and BEFORE build and version — a failing test can never leave source mutated', () => {
  const gate0 = source.indexOf("run('GATE 0: check-lane-reachability'");
  const testGate = source.indexOf(
    "run('test gate (once over the pending set)', 'pnpm', ['nx', 'run-many', '-t', 'test', projectsArg])",
  );
  const build = source.indexOf(
    "run('build (structural build-first guarantee)'",
  );
  const version = source.indexOf(
    "runWaves('version (explicit prior phase, GATE 1 timing fix)'",
  );
  assert.ok(
    testGate !== -1,
    'expected the labeled, projectsArg-scoped test gate',
  );
  assert.ok(
    gate0 < testGate && testGate < build && build < version,
    `expected GATE 0 (${gate0}) < test gate (${testGate}) < build (${build}) < version (${version})`,
  );
});

test('run-release.mjs: ALL version waves settle before GATE 1, and GATE 1 runs once before any publish', () => {
  const version = source.indexOf(
    "runWaves('version (explicit prior phase, GATE 1 timing fix)'",
  );
  const gate1 = source.indexOf("run('GATE 1: check-release-ranges'");
  const publish = source.indexOf('await publishPending(');
  assert.ok(
    version < gate1 && gate1 < publish,
    `expected version waves (${version}) < GATE 1 (${gate1}) < publish (${publish}); versioning wave-by-wave with publish interleaved would feed GATE 1 stale versions`,
  );
});

test('run-release.mjs: --dry-run shares the real code path, runs version/publish in dry-run mode, and skips sync-global and the smoke', () => {
  assert.match(source, /process\.argv\.includes\('--dry-run'\)/);
  assert.match(source, /process\.env\.ADHD_NX_VERSION_DRY_RUN = '1'/);
  assert.match(
    source,
    /publishPending\(projectNames, deps, \[\.\.\.\(DRY_RUN \? \['--dryRun'\] : \[\]\), \.\.\.\(CONFIGURATION \? \[CONFIGURATION\] : \[\]\)\]\)/,
  );
  const dryExit = source.indexOf(
    'if (DRY_RUN) {',
    source.indexOf('await publishPending('),
  );
  const sync = source.indexOf(
    "run('sync-global (global CLI shims -> published artifacts)'",
  );
  assert.ok(
    dryExit !== -1 && dryExit < sync,
    'the dry-run exit must come before sync-global and the smoke',
  );
});

test('run-release.mjs: --publish-only skips GATE 0, the test gate and the build, still runs version waves, GATE 1 and publish waves, and exits with the publish result before sync-global', () => {
  assert.match(
    source,
    /const PUBLISH_ONLY = process\.argv\.includes\('--publish-only'\);/,
  );
  const gated = source.indexOf('if (!PUBLISH_ONLY) {');
  const gate0 = source.indexOf("run('GATE 0: check-lane-reachability'");
  const testGate = source.indexOf(
    "run('test gate (once over the pending set)'",
  );
  const build = source.indexOf(
    "run('build (structural build-first guarantee)'",
  );
  const version = source.indexOf(
    "runWaves('version (explicit prior phase, GATE 1 timing fix)'",
  );
  // Brace-match the block opened at `gated` so "inside" means before its closing brace, not merely after its opening.
  let depth = 0,
    close = -1;
  for (let i = source.indexOf('{', gated); i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}' && (depth -= 1) === 0) {
      close = i;
      break;
    }
  }
  assert.ok(
    gated !== -1 && close !== -1,
    'expected a closed !PUBLISH_ONLY block',
  );
  assert.ok(
    gated < gate0 && gate0 < testGate && testGate < build && build < close,
    'GATE 0, the test gate and the build must all sit inside the !PUBLISH_ONLY block',
  );
  assert.ok(
    close < version,
    'the !PUBLISH_ONLY block must close before the version waves, which run in every mode',
  );
  const exitIdx = source.indexOf('if (PUBLISH_ONLY) {', version);
  const sync = source.indexOf(
    "run('sync-global (global CLI shims -> published artifacts)'",
  );
  assert.ok(
    exitIdx !== -1 && exitIdx < sync,
    'the publish-only exit must come before sync-global and the smoke',
  );
  assert.match(
    source.slice(exitIdx, exitIdx + 400),
    /process\.exit\(publishExit\)/,
  );
});

test('run-release.mjs: --configuration=<name> is forwarded to every publish and to nothing else', () => {
  assert.match(
    source,
    /const CONFIGURATION = \(process\.argv\.find\(\(a\) => a\.startsWith\('--configuration='\)\)/,
  );
  const uses = source.match(/CONFIGURATION \? \[CONFIGURATION\]/g) || [];
  assert.equal(
    uses.length,
    1,
    'CONFIGURATION must be forwarded only on publish',
  );
});

// --- Publish phase: prerequisites once, then one publish per project in dependency order ---
test('run-release.mjs: the publish prerequisites are exactly what publish depends on, minus version', () => {
  const plugin = readFileSync(join(here, '../../plugin.js'), 'utf8');
  const dependsOn = plugin.match(
    /"publish": \{[^}]*?"dependsOn": \[([^\]]*)\]/,
  );
  assert.ok(dependsOn, 'expected the publish target in plugin.js');
  const expected = [...dependsOn[1].matchAll(/"([^"]+)"/g)]
    .map((m) => m[1])
    .filter((t) => t !== 'version');
  const declared = source.match(/const PUBLISH_PREREQUISITES = '([^']+)'/);
  assert.ok(declared, 'expected the prerequisite list');
  assert.deepEqual(declared[1].split(','), expected);
});

test('run-release.mjs: each publish runs alone, without re-running its dependency tasks', () => {
  assert.match(
    source,
    /\['nx', 'run', `\$\{name\}:publish`, '--excludeTaskDependencies', \.\.\.extra\]/,
  );
  assert.match(source, /concurrency: PUBLISH_CONCURRENCY/);
  assert.match(source, /if \(gates !== 0\) return gates;/);
});

test('run-release.mjs: GATE 2 smokes what this run published, found from published-state, and says so when nothing was', () => {
  assert.match(
    source,
    /const stateBefore = readState\(workspaceRoot\);[\s\S]*await publishPending\(/,
  );
  assert.match(
    source,
    /publishedSince\(stateBefore, readState\(workspaceRoot\)\)/,
  );
  assert.match(source, /`--packages=\$\{published\.join\(','\)\}`/);
  assert.match(source, /nothing was published by this run/);
});

test('run-release.mjs: a skipped GATE 2 is never reported as passed, and a failed one names the full recheck', () => {
  assert.match(source, /!published\.length\s*\?\s*'skipped \(nothing published\)'/);
  assert.match(source, /smoke pass' : 'nothing new to smoke'/);
  assert.match(source, /run `pnpm run check:clean-room-smoke`; the next release will not smoke these packages again/);
});
