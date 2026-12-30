/**
 * env.spec.ts — SPEC.md §7 DoD clause 4: cross-repo scope isolation. Two real
 * `Environment` instances at `project` scope rooted at two different temp
 * directories (each with its own `.git`) confirm items created in one are
 * invisible via `get` from the other; a third instance at `global`
 * scope (rooted at a temp `adhdRoot`, standing in for `HOME`) confirms items
 * created via EITHER project instance are still not visible there — project
 * and global are separate stores, by construction (SPEC.md §3).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildBacklogEnv,
  isLiveProductionStore,
  nonProductionDbOverrideEscape,
  resolveBacklogDbPath,
  resolveIrCacheFile,
} from '../../src/env.js';
import { osTmpDir } from '../helpers/tmp-store.js';
import { seedProject } from '../helpers/open-test-issue-store.js';
import { create, get, type BacklogCtx } from '../../src/api.js';
import {
  openGraphBacklogStore,
  closeGraphBacklogStore,
  type GraphBacklogStore,
} from '../../src/store/graph-backlog-store.js';

function makeProjectDir(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), `${name}-`));
  mkdirSync(join(dir, '.git'), { recursive: true });
  return dir;
}

function buildCtx(
  store: GraphBacklogStore,
  env: ReturnType<typeof buildBacklogEnv>,
): BacklogCtx {
  return { store, env };
}

describe('scope isolation — real Environment instances, real temp filesystem roots', () => {
  let projectDirA: string;
  let projectDirB: string;
  let globalHomeDir: string;
  let stores: GraphBacklogStore[];

  beforeEach(() => {
    projectDirA = makeProjectDir('backlog-env-project-a');
    projectDirB = makeProjectDir('backlog-env-project-b');
    globalHomeDir = mkdtempSync(join(tmpdir(), 'backlog-env-global-'));
    stores = [];
  });

  afterEach(async () => {
    for (const store of stores) await closeGraphBacklogStore(store);
    for (const dir of [projectDirA, projectDirB, globalHomeDir])
      rmSync(dir, { recursive: true, force: true });
  });

  async function openProjectCtx(projectDir: string): Promise<BacklogCtx> {
    const env = buildBacklogEnv({
      scope: 'project',
      cwd: projectDir,
      adhdRoot: projectDir,
    });
    env.ensureDirs();
    const store = await openGraphBacklogStore(env.files.db);
    stores.push(store);
    return buildCtx(store, env);
  }

  async function openGlobalCtx(adhdRoot: string): Promise<BacklogCtx> {
    const env = buildBacklogEnv({ scope: 'global', adhdRoot });
    env.ensureDirs();
    const store = await openGraphBacklogStore(env.files.db);
    stores.push(store);
    return buildCtx(store, env);
  }

  it("two project-scoped stores rooted at different directories never see each other's items", async () => {
    const ctxA = await openProjectCtx(projectDirA);
    const ctxB = await openProjectCtx(projectDirB);
    expect(ctxA.env.files.db).not.toBe(ctxB.env.files.db);

    const { projectUid } = await seedProject(ctxA.store, 'proj-isolate-a');
    const created = await create(ctxA, {
      project: projectUid,
      title: 'only in A',
      body: 'x',
      by: 'filer',
    });
    if (!created.ok)
      throw new Error(`expected create to succeed: ${created.error.message}`);
    const uid = created.data.uid;
    if (uid === undefined)
      throw new Error('expected created.data.uid to be set');

    const fromA = await get(ctxA, { uid });
    const fromB = await get(ctxB, { uid });

    expect(fromA.ok).toBe(true);
    expect(fromB.ok).toBe(false);
    if (!fromB.ok) expect(fromB.error.code).toBe('item_not_found');
  });

  it('a global-scoped store cannot see items created via either project-scoped instance', async () => {
    const ctxA = await openProjectCtx(projectDirA);
    const ctxB = await openProjectCtx(projectDirB);
    const ctxGlobal = await openGlobalCtx(globalHomeDir);

    expect(ctxGlobal.env.files.db).not.toBe(ctxA.env.files.db);
    expect(ctxGlobal.env.files.db).not.toBe(ctxB.env.files.db);

    const { projectUid: projectUidA } = await seedProject(
      ctxA.store,
      'proj-isolate-g-a',
    );
    const { projectUid: projectUidB } = await seedProject(
      ctxB.store,
      'proj-isolate-g-b',
    );

    const createdA = await create(ctxA, {
      project: projectUidA,
      title: 'from A',
      body: 'x',
      by: 'filer',
    });
    const createdB = await create(ctxB, {
      project: projectUidB,
      title: 'from B',
      body: 'x',
      by: 'filer',
    });
    if (!createdA.ok)
      throw new Error(
        `expected create A to succeed: ${createdA.error.message}`,
      );
    if (!createdB.ok)
      throw new Error(
        `expected create B to succeed: ${createdB.error.message}`,
      );
    const uidA = createdA.data.uid;
    const uidB = createdB.data.uid;
    if (uidA === undefined || uidB === undefined)
      throw new Error('expected created.data.uid to be set on both');

    const seenFromGlobalA = await get(ctxGlobal, { uid: uidA });
    const seenFromGlobalB = await get(ctxGlobal, { uid: uidB });
    expect(seenFromGlobalA.ok).toBe(false);
    expect(seenFromGlobalB.ok).toBe(false);
    if (!seenFromGlobalA.ok)
      expect(seenFromGlobalA.error.code).toBe('item_not_found');
    if (!seenFromGlobalB.ok)
      expect(seenFromGlobalB.error.code).toBe('item_not_found');
  });

  it('resolveBacklogScope precedence: explicit option wins over ADHD_BACKLOG_SCOPE wins over ADHD_ENV_SCOPE wins over default global', async () => {
    const { resolveBacklogScope } = await import('../../src/env.js');
    const prevBacklog = process.env['ADHD_BACKLOG_SCOPE'];
    const prevGeneric = process.env['ADHD_ENV_SCOPE'];
    try {
      delete process.env['ADHD_BACKLOG_SCOPE'];
      delete process.env['ADHD_ENV_SCOPE'];
      expect(resolveBacklogScope()).toBe('global');

      process.env['ADHD_ENV_SCOPE'] = 'system';
      expect(resolveBacklogScope()).toBe('system');

      process.env['ADHD_BACKLOG_SCOPE'] = 'project';
      expect(resolveBacklogScope()).toBe('project');

      expect(resolveBacklogScope('global')).toBe('global');
    } finally {
      if (prevBacklog === undefined) delete process.env['ADHD_BACKLOG_SCOPE'];
      else process.env['ADHD_BACKLOG_SCOPE'] = prevBacklog;
      if (prevGeneric === undefined) delete process.env['ADHD_ENV_SCOPE'];
      else process.env['ADHD_ENV_SCOPE'] = prevGeneric;
    }
  });

  // BUG-BACKLOG-SANDBOX-SILENT-BYPASS-001's fix class: `namespace` must be
  // EXPLICIT-PARAMETER-FIRST, never resolved from ambient `process.env`, so a
  // stray/leaked env var (the exact class of problem that caused real
  // confusion this session — a persisted `ADHD_ROOT`/scope var a caller
  // forgot was set) can never silently override an explicit selection.
  // `ADHD_ROOT` and `ADHD_BACKLOG_SCOPE` are the deliberately-chosen ambient
  // vars here: they compose with `namespace` (root/scope pick the base,
  // namespace picks the trailing path segment), so the resulting `dbPath`
  // string is a clean, unambiguous discriminator between "explicit namespace
  // won" and "explicit namespace lost" — unlike `ADHD_BACKLOG_DATABASE_PATH`,
  // which short-circuits `resolveBacklogDbPath` entirely and would make this
  // test pass or fail for a reason unrelated to namespace selection.
  it('buildBacklogEnv namespace precedence: explicit param wins over an ambient leaked ADHD_ROOT/ADHD_BACKLOG_SCOPE, landing under backlog/test/… not backlog/production/…', () => {
    const prevRoot = process.env['ADHD_ROOT'];
    const prevScope = process.env['ADHD_BACKLOG_SCOPE'];
    // A direct `db.path` redirect wins over every namespace, so an inherited one
    // would make this test report the caller's store instead of the namespace's.
    const prevDbPath = process.env['ADHD_BACKLOG_DATABASE_PATH'];
    let strayRoot: string | undefined;
    try {
      delete process.env['ADHD_BACKLOG_DATABASE_PATH'];
      // Simulate exactly the kind of leaked ambient state this task's own
      // brief describes: a stray ADHD_ROOT + scope var already set in the
      // process's own env, NOT passed as an explicit function parameter.
      strayRoot = mkdtempSync(join(tmpdir(), 'backlog-env-stray-ambient-'));
      process.env['ADHD_ROOT'] = strayRoot;
      process.env['ADHD_BACKLOG_SCOPE'] = 'global';

      // Positive: an EXPLICIT `namespace: 'test'` parameter, passed
      // alongside the SAME ambient env (adhdRoot is still explicit here too,
      // matching how a real caller always supplies both — `resolveBacklogScope`
      // itself already resolves `scope` from the ambient var, on purpose,
      // since scope precedence is a separate, already-proven contract).
      const explicitTest = buildBacklogEnv({
        adhdRoot: strayRoot,
        namespace: 'test',
      });
      const testDbPath = resolveBacklogDbPath(explicitTest);
      expect(testDbPath).toContain(`${join('backlog', 'test')}`);
      expect(testDbPath).not.toContain(`${join('backlog', 'production')}`);

      // Negative control: the SAME ambient env, but withOUT an explicit
      // `namespace` — proving the assertion above has teeth (it isn't
      // trivially true regardless of what's passed). Falls through to the
      // documented default, 'production' — a genuinely different path.
      const implicitDefault = buildBacklogEnv({ adhdRoot: strayRoot });
      const defaultDbPath = resolveBacklogDbPath(implicitDefault);
      expect(defaultDbPath).toContain(`${join('backlog', 'production')}`);
      expect(defaultDbPath).not.toBe(testDbPath);
    } finally {
      if (prevRoot === undefined) delete process.env['ADHD_ROOT'];
      else process.env['ADHD_ROOT'] = prevRoot;
      if (prevScope === undefined) delete process.env['ADHD_BACKLOG_SCOPE'];
      else process.env['ADHD_BACKLOG_SCOPE'] = prevScope;
      if (prevDbPath === undefined)
        delete process.env['ADHD_BACKLOG_DATABASE_PATH'];
      else process.env['ADHD_BACKLOG_DATABASE_PATH'] = prevDbPath;
      if (strayRoot) rmSync(strayRoot, { recursive: true, force: true });
    }
  });

  it('db.busyTimeoutMs defaults to 5000 and is overridable via ADHD_BACKLOG_DATABASE_BUSY_TIMEOUT_MS (DEBT-BACKLOG-CONCURRENCY-BUSY-RETRY-001)', async () => {
    const prev = process.env['ADHD_BACKLOG_DATABASE_BUSY_TIMEOUT_MS'];
    try {
      delete process.env['ADHD_BACKLOG_DATABASE_BUSY_TIMEOUT_MS'];
      const defaultEnv = buildBacklogEnv({
        scope: 'project',
        adhdRoot: projectDirA,
      });
      expect(defaultEnv.config.db.busyTimeoutMs).toBe(5000);

      process.env['ADHD_BACKLOG_DATABASE_BUSY_TIMEOUT_MS'] = '12345';
      const overriddenEnv = buildBacklogEnv({
        scope: 'project',
        adhdRoot: projectDirB,
      });
      expect(overriddenEnv.config.db.busyTimeoutMs).toBe(12345);
    } finally {
      if (prev === undefined)
        delete process.env['ADHD_BACKLOG_DATABASE_BUSY_TIMEOUT_MS'];
      else process.env['ADHD_BACKLOG_DATABASE_BUSY_TIMEOUT_MS'] = prev;
    }
  });

  it('BUG-002: ADHD_BACKLOG_DATABASE_PATH wins over the scope-root fallback in resolveBacklogDbPath — and unset still falls back to files.db', async () => {
    const prev = process.env['ADHD_BACKLOG_DATABASE_PATH'];
    try {
      const scratchDir = mkdtempSync(join(tmpdir(), 'backlog-env-dbpath-'));
      const scratchDb = join(scratchDir, 'scratch.db');

      process.env['ADHD_BACKLOG_DATABASE_PATH'] = scratchDb;
      const redirected = buildBacklogEnv({
        scope: 'global',
        adhdRoot: globalHomeDir,
      });
      // The Environment surfaces the env var as config.db.path (proving the
      // declared env→config binding works)…
      expect(redirected.config.db.path).toBe(scratchDb);
      // …and resolveBacklogDbPath returns it over the scope-root file.
      expect(resolveBacklogDbPath(redirected)).toBe(scratchDb);

      // Unset ⇒ falls back to files.db under the resolved scope root — the
      // exact behavior the FieldSpec description promises ("Unset ⇒ falls
      // back to env.files.db under the resolved scope root").
      delete process.env['ADHD_BACKLOG_DATABASE_PATH'];
      const fallback = buildBacklogEnv({
        scope: 'global',
        adhdRoot: globalHomeDir,
      });
      expect(fallback.config.db.path).toBeUndefined();
      expect(resolveBacklogDbPath(fallback)).toBe(fallback.files.db);

      rmSync(scratchDir, { recursive: true, force: true });
    } finally {
      if (prev === undefined) delete process.env['ADHD_BACKLOG_DATABASE_PATH'];
      else process.env['ADHD_BACKLOG_DATABASE_PATH'] = prev;
    }
  });

  describe('8c5a3ba5 — nonProductionDbOverrideEscape: a non-production namespace never aliases another store', () => {
    let work: string;
    let prevDbPath: string | undefined;

    beforeEach(() => {
      work = mkdtempSync(join(tmpdir(), 'backlog-env-escape-'));
      prevDbPath = process.env['ADHD_BACKLOG_DATABASE_PATH'];
    });

    afterEach(() => {
      if (prevDbPath === undefined)
        delete process.env['ADHD_BACKLOG_DATABASE_PATH'];
      else process.env['ADHD_BACKLOG_DATABASE_PATH'] = prevDbPath;
      rmSync(work, { recursive: true, force: true });
    });

    it('returns the override when the sandbox namespace points at a path outside its own data directory', () => {
      const adhdRoot = join(work, 'sandbox-root');
      const outside = join(work, 'elsewhere', 'backlog-v2.db');
      process.env['ADHD_BACKLOG_DATABASE_PATH'] = outside;
      const env = buildBacklogEnv({ adhdRoot, namespace: 'sandbox' });
      expect(nonProductionDbOverrideEscape(env)).toBe(outside);
    });

    it('returns the override for the test namespace too', () => {
      const adhdRoot = join(work, 'test-root');
      const outside = join(work, 'elsewhere', 'backlog-v2.db');
      process.env['ADHD_BACKLOG_DATABASE_PATH'] = outside;
      const env = buildBacklogEnv({ adhdRoot, namespace: 'test' });
      expect(nonProductionDbOverrideEscape(env)).toBe(outside);
    });

    it('accepts an override inside the namespace data directory', () => {
      const adhdRoot = join(work, 'sandbox-root-ok');
      const dataDir = buildBacklogEnv({ adhdRoot, namespace: 'sandbox' }).paths[
        'data'
      ] as string;
      const inside = join(dataDir, 'nested', 'backlog-v2.db');
      process.env['ADHD_BACKLOG_DATABASE_PATH'] = inside;
      const env = buildBacklogEnv({ adhdRoot, namespace: 'sandbox' });
      expect(nonProductionDbOverrideEscape(env)).toBeUndefined();
    });

    it('accepts the in-memory sentinel, which cannot alias a file store', () => {
      const adhdRoot = join(work, 'sandbox-root-mem');
      process.env['ADHD_BACKLOG_DATABASE_PATH'] = ':memory:';
      const env = buildBacklogEnv({ adhdRoot, namespace: 'sandbox' });
      expect(nonProductionDbOverrideEscape(env)).toBeUndefined();
    });

    it('never fires for the production namespace, even with an override set (production is the redirect the gate already governs)', () => {
      const adhdRoot = join(work, 'prod-root');
      process.env['ADHD_BACKLOG_DATABASE_PATH'] = join(
        work,
        'scratch',
        'backlog-v2.db',
      );
      const env = buildBacklogEnv({ adhdRoot, namespace: 'production' });
      expect(nonProductionDbOverrideEscape(env)).toBeUndefined();
    });

    it('is undefined when no override is set', () => {
      const adhdRoot = join(work, 'sandbox-root-none');
      delete process.env['ADHD_BACKLOG_DATABASE_PATH'];
      const env = buildBacklogEnv({ adhdRoot, namespace: 'sandbox' });
      expect(nonProductionDbOverrideEscape(env)).toBeUndefined();
    });
  });

  describe('BUG-CACHE-CWD-001 — resolveIrCacheFile is process.cwd()-independent', () => {
    let prevCwd: string;
    let prevEnvFile: string | undefined;

    beforeEach(() => {
      prevCwd = process.cwd();
      prevEnvFile = process.env['APIGEN_IR_CACHE_FILE'];
      delete process.env['APIGEN_IR_CACHE_FILE'];
    });

    afterEach(() => {
      process.chdir(prevCwd);
      if (prevEnvFile === undefined) delete process.env['APIGEN_IR_CACHE_FILE'];
      else process.env['APIGEN_IR_CACHE_FILE'] = prevEnvFile;
    });

    it("resolves to the SAME absolute path from two different cwds under the same adhdRoot (regression: the old default was `join(process.cwd(), 'tmp', 'apigen', 'ir-cache', ...)`, a fresh cache — and directory — per invocation cwd)", () => {
      const adhdRoot = globalHomeDir;
      const cwdA = osTmpDir('backlog-ir-cache-cwd-a');
      const cwdB = osTmpDir('backlog-ir-cache-cwd-b');

      process.chdir(cwdA);
      const pathFromA = resolveIrCacheFile({ adhdRoot });

      process.chdir(cwdB);
      const pathFromB = resolveIrCacheFile({ adhdRoot });

      expect(pathFromA).toBe(pathFromB);
      expect(pathFromA.startsWith(cwdA)).toBe(false);
      expect(pathFromA.startsWith(cwdB)).toBe(false);
      expect(pathFromA.startsWith(adhdRoot)).toBe(true);
      expect(
        pathFromA.endsWith(
          join('apigen', 'ir-cache', 'backlog-client.ir.json'),
        ),
      ).toBe(true);

      rmSync(cwdA, { recursive: true, force: true });
      rmSync(cwdB, { recursive: true, force: true });
    });

    it('is also independent of the caller-requested scope (project vs global) — the IR cache stays one machine-wide location regardless of ADHD_BACKLOG_SCOPE', () => {
      const adhdRoot = globalHomeDir;
      const prevScope = process.env['ADHD_BACKLOG_SCOPE'];
      try {
        process.env['ADHD_BACKLOG_SCOPE'] = 'project';
        const withProjectScopeEnvVar = resolveIrCacheFile({ adhdRoot });

        delete process.env['ADHD_BACKLOG_SCOPE'];
        const withNoScopeOverride = resolveIrCacheFile({ adhdRoot });

        expect(withProjectScopeEnvVar).toBe(withNoScopeOverride);
      } finally {
        if (prevScope === undefined) delete process.env['ADHD_BACKLOG_SCOPE'];
        else process.env['ADHD_BACKLOG_SCOPE'] = prevScope;
      }
    });

    it('APIGEN_IR_CACHE_FILE still wins outright over the resolved default (test-isolation escape hatch preserved)', () => {
      const override = join(
        osTmpDir('backlog-ir-cache-override'),
        'custom.ir.json',
      );
      process.env['APIGEN_IR_CACHE_FILE'] = override;
      expect(resolveIrCacheFile({ adhdRoot: globalHomeDir })).toBe(override);
    });
  });

  // S02 AC14 — the five-signal conjunction `isLiveProductionStore` uses to
  // classify the LIVE production store (the one the write gate protects).
  // Each signal is exercised INDEPENDENTLY, holding the other four at their
  // production values, so a single dropped signal is caught; each negative is
  // paired with the all-production positive control so the assertion has teeth.
  describe('isLiveProductionStore — the five-signal production classification', () => {
    let prevRoot: string | undefined;
    let prevScope: string | undefined;
    let prevGeneric: string | undefined;

    beforeEach(() => {
      prevRoot = process.env['ADHD_ROOT'];
      prevScope = process.env['ADHD_BACKLOG_SCOPE'];
      prevGeneric = process.env['ADHD_ENV_SCOPE'];
      delete process.env['ADHD_ROOT'];
      delete process.env['ADHD_BACKLOG_SCOPE'];
      delete process.env['ADHD_ENV_SCOPE'];
    });
    afterEach(() => {
      if (prevRoot === undefined) delete process.env['ADHD_ROOT'];
      else process.env['ADHD_ROOT'] = prevRoot;
      if (prevScope === undefined) delete process.env['ADHD_BACKLOG_SCOPE'];
      else process.env['ADHD_BACKLOG_SCOPE'] = prevScope;
      if (prevGeneric === undefined) delete process.env['ADHD_ENV_SCOPE'];
      else process.env['ADHD_ENV_SCOPE'] = prevGeneric;
    });

    /** The all-production baseline: namespace production, scope global, no overrides. */
    const PRODUCTION = {
      namespace: 'production',
      scope: 'global' as const,
      adhdRoot: undefined,
      dbPathOverride: undefined,
    };

    it('classifies the all-production baseline as the LIVE production store', () => {
      expect(isLiveProductionStore(PRODUCTION)).toBe(true);
    });

    it('signal 1 — namespace: a non-production namespace is NOT production', () => {
      expect(
        isLiveProductionStore({ ...PRODUCTION, namespace: 'sandbox' }),
      ).toBe(false);
      expect(isLiveProductionStore({ ...PRODUCTION, namespace: 'test' })).toBe(
        false,
      );
      // An omitted namespace defaults to production (first-declared namespace).
      expect(
        isLiveProductionStore({ ...PRODUCTION, namespace: undefined }),
      ).toBe(true);
    });

    it('signal 2 — an explicit adhdRoot override is NOT production', () => {
      expect(
        isLiveProductionStore({ ...PRODUCTION, adhdRoot: '/tmp/whatever' }),
      ).toBe(false);
    });

    it('signal 3 — an ambient ADHD_ROOT is NOT production', () => {
      expect(isLiveProductionStore(PRODUCTION)).toBe(true); // control
      process.env['ADHD_ROOT'] = '/tmp/ambient-root';
      expect(isLiveProductionStore(PRODUCTION)).toBe(false);
    });

    it('signal 4 — a db.path override (ADHD_BACKLOG_DATABASE_PATH) is NOT production', () => {
      expect(
        isLiveProductionStore({
          ...PRODUCTION,
          dbPathOverride: '/tmp/redirect.db',
        }),
      ).toBe(false);
    });

    it('signal 5 — a non-global scope is NOT production', () => {
      expect(isLiveProductionStore({ ...PRODUCTION, scope: 'project' })).toBe(
        false,
      );
      // Scope resolved from an ambient ADHD_BACKLOG_SCOPE is honoured too.
      process.env['ADHD_BACKLOG_SCOPE'] = 'project';
      expect(isLiveProductionStore({ ...PRODUCTION, scope: undefined })).toBe(
        false,
      );
    });
  });
});
