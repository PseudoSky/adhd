// guards: the built dispatch-orchestrator dist entries (dist/index.mjs and dist/index.js) fail to load, or drop a public export, when a real consumer node process imports them from an isolated cwd and a fake HOME
// tier: P
// cites: backlog 786005c1 (superseded; live item 8a00b338-3341-42c3-9c1f-9cca2177d6f9), AC1 (e2e target exists and collects this file), AC2 (the file is reachable from the e2e target per lane-reachability), AC3 (the file sits under test/e2e and passes check-test-layout), AC4 (lint of the project passes), AC5 (the unit lane runs no e2e file), AC6 (no file outside the write scope changes)
// gap: cannot be observed at tier S because the property under test is the built dist/ artifact (dist/index.mjs and dist/index.js) loading in a separate node process through its package entry points, and that artifact exists only after the build target runs.
// red run: before the e2e target and vitest.e2e.config.ts existed, `npx nx run dispatch-orchestrator:e2e` exited 1 with "NX Cannot find configuration for task dispatch-orchestrator:e2e" (recorded in the return to the dispatcher).
//
// Lane smoke for packages/dispatch/dispatch-orchestrator. It proves the e2e lane is reachable
// (E2E_FILE_INCLUDES matches this file under test/e2e/) and that the lane's dependsOn produced a
// dist/ that a consumer can load. It spawns a real `node` child; no in-process import of the
// TS source, no tsx or vitest transform in the loop.
//
// Failure mode it guards: a build that emits a dist entry which throws on load, or whose
// public surface silently shrinks, while every unit test (which resolves to source) stays green.
//
// Isolation: the child runs with cwd set to a per-run scratch dir under the repo's tmp/ root and
// with HOME pointed at a fake home inside that dir. The env is minimal (PATH and HOME only), so
// no ambient configuration leaks into the consumer. No network, no sleeps. Scratch is removed in
// afterAll, and the removal is guarded to stay inside SCRATCH_ROOT.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

const PKG_ROOT = path.resolve(__dirname, '..', '..');
const REPO_ROOT = path.resolve(PKG_ROOT, '..', '..', '..');
const SCRATCH_ROOT = path.join(REPO_ROOT, 'tmp', 'dispatch-orchestrator');

const DIST_ESM = path.join(PKG_ROOT, 'dist', 'index.mjs');
const DIST_CJS = path.join(PKG_ROOT, 'dist', 'index.js');

/** Public exports a consumer relies on (src/index.ts). A missing one fails the smoke. */
const PUBLIC_FUNCTIONS = [
  'AgentMcpRunner',
  'MockAgentRunner',
  'LivenessMonitor',
  'orchestrate',
  'orchestrateCycle',
  'pollUntilTerminal',
] as const;

/** Removes `target` only when it resolves strictly inside SCRATCH_ROOT; throws otherwise. */
function removeUnderScratch(target: string): void {
  const resolved = path.resolve(target);
  if (!resolved.startsWith(SCRATCH_ROOT + path.sep)) {
    throw new Error(`refusing to remove ${resolved}: outside scratch root ${SCRATCH_ROOT}`);
  }
  rmSync(resolved, { recursive: true, force: true });
}

/** Consumer script run as a child: imports one dist entry and prints its sorted export names as JSON. */
const CONSUMER_SOURCE = `
const entry = process.argv[2];
const mod = await import(entry);
const names = Object.keys(mod).sort();
const fns = {};
for (const n of names) fns[n] = typeof mod[n];
process.stdout.write(JSON.stringify({ names, fns }));
`;

describe('dispatch-orchestrator e2e lane smoke (786005c1 / 8a00b338)', () => {
  let runDir = '';

  beforeAll(() => {
    mkdirSync(SCRATCH_ROOT, { recursive: true });
    runDir = mkdtempSync(path.join(SCRATCH_ROOT, 'lane-smoke-'));
    mkdirSync(path.join(runDir, 'home'));
    mkdirSync(path.join(runDir, 'cwd'));
    writeFileSync(path.join(runDir, 'consumer.mjs'), CONSUMER_SOURCE);
  });

  afterAll(() => {
    if (runDir) removeUnderScratch(runDir);
  });

  /** Runs the consumer in a real node child against a dist entry; returns its parsed report. */
  function loadInChild(entryPath: string): { names: string[]; fns: Record<string, string> } {
    const out = execFileSync(
      process.execPath,
      [path.join(runDir, 'consumer.mjs'), pathToFileURL(entryPath).href],
      {
        cwd: path.join(runDir, 'cwd'),
        env: { PATH: process.env['PATH'] ?? '', HOME: path.join(runDir, 'home') },
        encoding: 'utf8',
        timeout: 60_000,
      },
    );
    return JSON.parse(out) as { names: string[]; fns: Record<string, string> };
  }

  it('dist/index.mjs exists and a consumer node process loads it with the public API', () => {
    if (!existsSync(DIST_ESM)) {
      throw new Error(`dist/index.mjs missing: run the build target first (${DIST_ESM})`);
    }
    const report = loadInChild(DIST_ESM);
    for (const fn of PUBLIC_FUNCTIONS) {
      expect(report.fns[fn], `export ${fn} from dist/index.mjs`).toBe('function');
    }
  });

  it('dist/index.js (CJS main entry) exists and a consumer node process loads it with the public API', () => {
    if (!existsSync(DIST_CJS)) {
      throw new Error(`dist/index.js missing: run the build target first (${DIST_CJS})`);
    }
    const report = loadInChild(DIST_CJS);
    for (const fn of PUBLIC_FUNCTIONS) {
      expect(report.fns[fn], `export ${fn} from dist/index.js`).toBe('function');
    }
  });
});
