/**
 * env.ts — `@adhd/environment` wiring (DESIGN.md §6). Deliberately defaults to
 * `global` scope (NOT the generic Environment auto-detect default of
 * project-marker-found ⇒ `project`) — SPEC.md §3 requirement #3/#4: one shared
 * graph spanning every repo on the machine, by default.
 */
import { dirname, join, resolve, sep } from 'node:path';
import { Environment } from '@adhd/environment';
import type {
  EnvironmentOptions,
  EnvironmentSpec,
  Scope,
} from '@adhd/environment-base-spec';

export interface BacklogConfig {
  readonly db: {
    readonly path: string | undefined;
    readonly busyTimeoutMs: number;
  };
  readonly logging: { readonly level: string };
  /**
   * RAG-SPEC.md §1.6 — the opt-in embedding/vector stack. `enabled` defaults
   * to FALSE: an unconfigured build must behave exactly as it did before RAG
   * existed (every semantic input answers `RagNotConfiguredError`, §5a), so
   * a host opts IN deliberately and nothing is ever switched on implicitly.
   */
  readonly embedding: {
    readonly enabled: boolean;
    readonly provider: string;
    readonly model: string;
  };
}

export const backlogEnvironmentSpec: EnvironmentSpec<BacklogConfig> = {
  envPrefixOverride: 'ADHD_BACKLOG',
  // `'production'` MUST stay first — `@adhd/environment`'s own resolver
  // (`environment-builder/src/snapshot.ts`: `options.namespace ?? namespaces[0]`)
  // falls back to the FIRST declared namespace whenever a caller omits
  // `namespace` entirely, so every existing caller of `buildBacklogEnv` (every
  // production CLI/server invocation, none of which pass `namespace`) depends
  // on this ordering to keep resolving the real store.
  //
  // `'test'` is a deliberately-PERSISTED, non-ephemeral namespace — suited to
  // something like a shared CI/team store expected to accumulate state
  // across many invocations over time. `'sandbox'` (SPEC.md §5c, D4) is its
  // own THIRD declared namespace, not an alias for `'test'`: it layers
  // ephemeral-root-minting on top of namespace selection (cli.ts's
  // `--namespace sandbox` handling) — a fresh, throwaway-by-construction
  // store minted per invocation. The two lifecycles are deliberately kept
  // distinguishable by namespace name, never folded into one directory
  // segment. Neither `'test'` nor `'sandbox'` is ever selected by default —
  // both require an explicit `--namespace <value>` / `BuildBacklogEnvOptions.namespace`.
  namespaces: ['production', 'test', 'sandbox'],
  dirs: {
    data: { kind: 'data' },
    // BUG-CACHE-CWD-001: the apigen extract-stage IR-cache root. `kind:
    // 'cache'` resolves under the same `${HOME}/.adhd/backlog/...` scope
    // root `data` does (`DEFAULT_SHARE_BY_KIND['cache'] === 'shared'`) —
    // NEVER `process.cwd()`. Consumed only via `resolveIrCacheFile` below,
    // always forcing `scope: 'global'` regardless of the caller's own
    // `ADHD_BACKLOG_SCOPE`/`opts.scope` — the IR cache caches backlog's own
    // generated client, not per-repo data, so it must stay at one stable
    // machine-wide location no matter which scope a given invocation
    // resolved its backlog *data* to. See `extract-live.ts`'s `irCacheFile()`.
    cache: { kind: 'cache' },
  },
  files: {
    // Deliberately a DIFFERENT file/dir than agent-mcp's operational db or
    // memory-server's store (~/.memory/memory.db) — no shared database file
    // between unrelated servers, ever (DESIGN.md §12).
    db: { in: 'data', name: 'backlog.db' },
  },
  config: {
    'db.path': {
      type: 'string',
      env: 'ADHD_BACKLOG_DATABASE_PATH',
      description:
        'Backlog graph DB path. Unset ⇒ falls back to env.files.db under the resolved scope root.',
    },
    'db.busyTimeoutMs': {
      type: 'integer',
      env: 'ADHD_BACKLOG_DATABASE_BUSY_TIMEOUT_MS',
      default: 5000,
      description:
        "The store adapter's `busy_timeout` (ms) each write waits for a contended lock before retrying (DEBT-BACKLOG-CONCURRENCY-BUSY-RETRY-001). " +
        'Raise this when scaling toward more concurrent agents writing the same global-scope store.',
    },
    'logging.level': {
      type: 'string',
      env: 'ADHD_BACKLOG_LOG_LEVEL',
      default: 'info',
      enum: ['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent'],
    },
    'embedding.enabled': {
      type: 'boolean',
      env: 'ADHD_BACKLOG_EMBEDDING_ENABLED',
      default: false,
      description:
        'RAG-SPEC.md §1.6 — opt IN to the semantic/RAG stack. Default FALSE: semantic inputs (filter.semantic, filter.anchor, ' +
        'view:"similar", sort:"relevance", fields:["_vector"]) answer RagNotConfiguredError (§5a) until this is set. ' +
        'Requires the optionalDependencies @adhd/sox-embedding-provider + @adhd/sox-vector-store to be installed, and a ' +
        'store whose adapter reports capabilities.nativeVectors (turso). Enabling it with any of those missing logs a ' +
        'typed reason and leaves RAG unconfigured — it never crashes startup.',
    },
    'embedding.provider': {
      type: 'string',
      env: 'ADHD_BACKLOG_EMBEDDING_PROVIDER',
      default: 'fastembed',
      description:
        "Embedding provider type, forwarded verbatim to @adhd/sox-embedding-provider's createEmbeddingProvider ('fastembed' | 'remote').",
    },
    'embedding.model': {
      type: 'string',
      env: 'ADHD_BACKLOG_EMBEDDING_MODEL',
      default: 'bge-base-en-v1.5',
      description:
        'Embedding model id (768-dim bge-base-en-v1.5 by default). RAG-SPEC.md §2.5: the dimensional contract is STRUCTURAL — ' +
        'changing this after items are embedded orphans existing vectors under the old model id rather than silently truncating; ' +
        're-embed via admin(embedding_backfill).',
    },
    // D-A `service.*` — legitimate PROCESS config (ports, paths, timeouts),
    // not feature toggles. The cascade resolves these exactly like every
    // other field; `resolveServiceConfig` (service-config.ts) then validates
    // the resolved result (unknown key = hard error, path must be absolute).
    // `SERVICE_CONFIG_KEYS` is the frozen mirror of this list and a unit test
    // asserts the two cannot drift.
    'service.transport': {
      type: 'string',
      env: 'ADHD_BACKLOG_SERVICE_TRANSPORT',
      default: 'mcp',
      enum: ['mcp', 'http', 'both'],
      description: 'Transport(s) `serve` mounts: mcp | http | both.',
    },
    'service.port': {
      type: 'integer',
      env: 'ADHD_BACKLOG_SERVICE_PORT',
      default: 3300,
      description: 'HTTP listen port (ignored for mcp-only).',
    },
    'service.host': {
      type: 'string',
      env: 'ADHD_BACKLOG_SERVICE_HOST',
      default: '127.0.0.1',
      description: 'HTTP listen host (ignored for mcp-only).',
    },
    'service.serverCommand': {
      type: 'string',
      env: 'ADHD_BACKLOG_SERVICE_SERVER_COMMAND',
      default: '',
      description:
        'Absolute path (or PATH-resolvable bin) of the server artifact to ' +
        'verify at load time. Unset ⇒ no drift check (backlog serving itself).',
    },
    'service.connectGraceMs': {
      type: 'integer',
      env: 'ADHD_BACKLOG_SERVICE_CONNECT_GRACE_MS',
      default: 20000,
      description:
        'Pre-connect deadline extension applied to the FIRST attempt — the ' +
        'cold-start grace window (the fix for host-deadline < cold-start).',
    },
    'service.connectBudgetMs': {
      type: 'integer',
      env: 'ADHD_BACKLOG_SERVICE_CONNECT_BUDGET_MS',
      default: 60000,
      description:
        'Total wall-clock budget across all connect/handshake attempts (bounded).',
    },
    'service.readinessTimeoutMs': {
      type: 'integer',
      env: 'ADHD_BACKLOG_SERVICE_READINESS_TIMEOUT_MS',
      default: 30000,
      description: 'Timeout for ONE serving-path readiness probe.',
    },
  },
};

/**
 * Resolves scope per SPEC.md §3 (highest precedence first): explicit option →
 * `ADHD_BACKLOG_SCOPE` → generic `ADHD_ENV_SCOPE` → default `'global'`.
 */
export function resolveBacklogScope(explicit?: Scope): Scope {
  if (explicit) return explicit;
  const fromBacklogVar = process.env['ADHD_BACKLOG_SCOPE'] as Scope | undefined;
  if (fromBacklogVar) return fromBacklogVar;
  const fromGenericVar = process.env['ADHD_ENV_SCOPE'] as Scope | undefined;
  if (fromGenericVar) return fromGenericVar;
  return 'global';
}

/**
 * Options accepted by `buildBacklogEnv`, beyond scope — `adhdRoot`/`cwd`/
 * `instanceId` exist purely for test isolation (constructing an `Environment`
 * rooted at a temp directory instead of the real machine's `~/.adhd`), mirror
 * `EnvironmentOptions`'s own test-isolation fields.
 *
 * `namespace` is EXPLICIT-PARAMETER-FIRST, deliberately with no env-var
 * fallback (unlike `scope`'s `resolveBacklogScope` cascade above) — a
 * namespace selection must be threaded as a real function parameter (CLI
 * flag → this field → `EnvironmentOptions.namespace`), never resolved from
 * ambient `process.env`, so it can never be silently defeated by a shell
 * variable a caller forgot was set the way `ADHD_ROOT` previously defeated
 * `--sandbox` (`BUG-BACKLOG-SANDBOX-SILENT-BYPASS-001`, cli.ts). Omitted ⇒
 * `'production'` (the first-declared namespace — see `backlogEnvironmentSpec`
 * — every existing caller that never passes this keeps resolving there,
 * unchanged).
 */
export interface BuildBacklogEnvOptions {
  scope?: Scope;
  adhdRoot?: string;
  cwd?: string;
  instanceId?: string;
  namespace?: string;
}

export function buildBacklogEnv(
  options: BuildBacklogEnvOptions = {}
): Environment<BacklogConfig> {
  const envOptions: EnvironmentOptions = {
    namespace: options.namespace ?? 'production',
    scope: resolveBacklogScope(options.scope),
  };
  if (options.adhdRoot !== undefined) envOptions.adhdRoot = options.adhdRoot;
  if (options.cwd !== undefined) envOptions.cwd = options.cwd;
  if (options.instanceId !== undefined)
    envOptions.instanceId = options.instanceId;
  return new Environment<BacklogConfig>(
    'backlog',
    backlogEnvironmentSpec,
    envOptions
  );
}

/**
 * BUG-002: the effective backlog graph DB path. Every store-open site
 * (`cli.ts`'s `runBacklogCli`, `server.ts`'s `startBacklogServer`) must
 * resolve the path through THIS helper — never `env.files.db` directly —
 * or a consumer setting `ADHD_BACKLOG_DATABASE_PATH` silently hits the
 * scope-root file instead of the path they asked for (the env var was
 * declared on `db.path` in `backlogEnvironmentSpec` but nothing consumed
 * it, so a controlled scratch experiment redirected nowhere and opened the
 * production store). Resolution order, matching the FieldSpec cascade the
 * `@adhd/environment` builder implements (config-resolver.ts §2.2):
 *
 *   1. `ADHD_BACKLOG_DATABASE_PATH` (env var → `config.db.path`) — wins;
 *   2. `db.path` from a config file (system/global/project/local layers);
 *   3. fallback: `files.db` — the namespaced `backlog.db` under the resolved
 *      scope root (the declaration's own "Unset ⇒ falls back to env.files.db").
 *
 * Mirrors `agent-mcp`'s `db/client.ts` precedent
 * (`config.db.path ?? files['db']`), with one deliberate divergence: no
 * `path.resolve` wrap here, because `openGraphBacklogStore` treats the
 * literal `':memory:'` as a special in-memory path and `resolve()` would
 * corrupt it into `<cwd>/':memory:'`.
 */
export function resolveBacklogDbPath(env: Environment<BacklogConfig>): string {
  return env.config.db.path ?? env.files.db;
}

/**
 * 8c5a3ba5 (G1): a non-production namespace (`sandbox`, `test`) must never
 * alias another store through `ADHD_BACKLOG_DATABASE_PATH`. `resolveBacklogDbPath`
 * gives the env override precedence over the namespace's own `files.db`, so a
 * `--namespace sandbox` run with the production file exported printed an
 * isolated-looking root while every read and write landed in production.
 *
 * Returns the offending override when the namespace is not `production`, an
 * override is set, and that override does not resolve inside the namespace's
 * own data directory. Returns `undefined` for production (governed by
 * `isLiveProductionStore`), when no override is set, for the `:memory:`
 * sentinel (which cannot alias a file store), and for any override that stays
 * inside the namespace's data directory. The CLI turns a returned value into an
 * `invalid_argument` refusal before any store is opened.
 */
export function nonProductionDbOverrideEscape(
  env: Environment<BacklogConfig>
): string | undefined {
  if (env.namespace === 'production') return undefined;
  const override = env.config.db.path;
  if (override === undefined || override === ':memory:') return undefined;
  const dataDir = resolve(dirname(env.files.db));
  const target = resolve(override);
  if (target === dataDir || target.startsWith(dataDir + sep)) return undefined;
  return override;
}

/**
 * (S02 AC14) Whether an invocation resolves the LIVE machine-wide production
 * store — the store of record the production-write gate protects.
 *
 * Deliberately a CONJUNCTION of the exact signals that distinguish an isolated
 * run, never a path string match (a path is machine-specific and cannot be
 * asserted portably):
 *
 *  - namespace must be `production` (the first-declared default);
 *  - no explicit `adhdRoot` (the `--namespace sandbox`/test-isolation knob);
 *  - no ambient `ADHD_ROOT` (a caller's own redirect);
 *  - no `db.path` override (`ADHD_BACKLOG_DATABASE_PATH`, a direct store redirect);
 *  - scope must be `global` — the default scope production uses. Every isolated
 *    spawned suite pins `ADHD_BACKLOG_SCOPE=project`, so this alone classifies
 *    every test/lane spawn as NON-production even when it omits `adhdRoot`.
 *
 * Any one signal being absent from production makes this `false`, so the gate
 * can never fail open into a domain-write outage.
 */
export function isLiveProductionStore(args: {
  namespace?: string;
  scope?: Scope;
  adhdRoot?: string;
  /** `resolveBacklogDbPath(env)`'s effective value; a set `db.path` means a redirect. */
  dbPathOverride?: string | undefined;
}): boolean {
  if ((args.namespace ?? 'production') !== 'production') return false;
  if (args.adhdRoot !== undefined) return false;
  if (process.env['ADHD_ROOT'] !== undefined) return false;
  if (args.dbPathOverride !== undefined) return false;
  return resolveBacklogScope(args.scope) === 'global';
}

/**
 * DESIGN.md §4.4 — the recommended (not enforced) claimant identity shape:
 * `${agentName}:${instanceId}`. Exposed as a plain helper, never baked into
 * `claimItem` itself.
 */
export function suggestClaimantIdentity(
  agentName: string,
  instanceId: string
): string {
  return `${agentName}:${instanceId}`;
}

/**
 * BUG-CACHE-CWD-001: the effective apigen extract-stage IR-cache file path.
 * Prior to this fix, `server.ts`'s `irCacheFile()` defaulted to
 * `join(process.cwd(), 'tmp', 'apigen', 'ir-cache', 'backlog-client.ir.json')`
 * — a NEW cache (and a NEW `tmp/apigen/ir-cache/` directory) was created in
 * every distinct directory `backlog` was ever invoked from: every repo, every
 * git worktree, and — because `startBacklogServer`'s `opts.cwd` test-override
 * plumbing was sometimes used unintentionally as a live cwd — even
 * `~/.adhd/backlog/production/data/tmp/apigen/ir-cache/`, nested one level
 * inside the live store's own data directory. None of these scattered copies
 * ever saw a cache HIT from any other copy, so every distinct invocation
 * directory paid a full re-extraction — a correctness-neutral but pure
 * performance and disk-hygiene regression (FEAT-002's entire point, undone).
 *
 * Resolution order (highest precedence first), matching `resolveBacklogDbPath`'s
 * own precedence-comment convention:
 *
 *   1. `APIGEN_IR_CACHE_FILE` (explicit escape hatch — tests point this at a
 *      throwaway file; see `ir-cache.integration.spec.ts`) — wins outright.
 *   2. The `cache` dir's resolved path (`kind: 'cache'` → shared, scope
 *      forced to `'global'` — see the `dirs.cache` doc comment above) +
 *      `apigen/ir-cache/backlog-client.ir.json`. Absolute, `process.cwd()`-
 *      independent, and identical across every scope/repo/worktree on this
 *      machine — exactly the fast-path guarantee FEAT-002 designed for.
 *
 * `adhdRoot`/`instanceId` are accepted purely for test isolation (mirrors
 * `buildBacklogEnv`'s own test-isolation fields) — production callers never
 * pass them.
 */
export function resolveIrCacheFile(
  options: { adhdRoot?: string; instanceId?: string } = {}
): string {
  const fromEnv = process.env['APIGEN_IR_CACHE_FILE'];
  if (fromEnv) return fromEnv;
  const envOptions: EnvironmentOptions = {
    namespace: 'production',
    scope: 'global',
  };
  if (options.adhdRoot !== undefined) envOptions.adhdRoot = options.adhdRoot;
  if (options.instanceId !== undefined)
    envOptions.instanceId = options.instanceId;
  const env = new Environment<BacklogConfig>(
    'backlog',
    backlogEnvironmentSpec,
    envOptions
  );
  return join(
    env.paths['cache'] as string,
    'apigen',
    'ir-cache',
    'backlog-client.ir.json'
  );
}
