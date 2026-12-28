#!/usr/bin/env node

// MUST stay the first import: answers --help/--version/unknown flags before
// any later import (db/client.js opens the DB at import time) is evaluated.
import "./cli-preflight.js";
import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { db, resolvedStore } from "./db/client.js";
import { formatStoreLine } from "./config-store-path.js";
import { runMigrations } from "./db/migrate.js";
import { logger } from "./logger.js";
import { initLogChannels, closeLogChannels } from "./wire/channels.js";
import { createHostHooks } from "./host-hooks.js";
import { logServerStart, logServerStop, dbPathOf } from "./ops-log.js";
import { env, operationalEnv, resolveInitialSsePort, setSseBoundPort } from "./config.js";
import { engineConfig } from "./wire/seams.js";
import { AgentStore } from "./store/agent-store.js";
import { loadDefaultPlugins } from "./plugins/load-defaults.js";

import { resolveRegistryDbPath, openRegistryDb } from "@adhd/agent-core-env";
import { SessionStore, TaskStore } from "@adhd/agent-store-runtime";
import { ComposedPromptStore } from "@adhd/agent-store-prompts";
// NOTE: @adhd/agent-engine-compiler is deliberately NOT statically imported
// here — it is lazy-loaded (`await import(...)`) in main() below so the
// server can still boot with flat system-prompts if the package is ever
// absent, and @nx/enforce-module-boundaries forbids mixing a static import
// of a lazy-loaded library in the same project. Its `compileAgent` and the
// centralized `migrateRegistry` (which runs all FIVE registry-family
// migration sets — no longer hand-inlined here, backlog 1ef6134d) are
// obtained from that same dynamic import and threaded through
// BuildPromptResolverOpts (see main()).

import { createProviderRegistry, seedProviderRegistry } from "@adhd/agent-engine-orchestrator";
import type { CompileAgentFn, PromptResolverDeps } from "@adhd/agent-engine-orchestrator";
import {
  BackgroundQueue,
  DagEngine,
  Orchestrator,
  PolicyEngine,
  UsagePlugin,
  enqueueExistingTask,
} from "@adhd/agent-engine-orchestrator";

import { PACKAGE_VERSION, startServer } from "./server.js";
import { createPricingService } from "./pricing/service.js";
import {
  allowedRootsFromResolvedConfig,
  buildNativeToolingContext,
  defaultExitShimRoot,
  nativeToolingFromResolvedConfig,
  withResolvedNativeTooling,
  withResolvedNativeToolingSession,
} from "./defaults.js";
import {
  provisionSrtPolicy,
  provisionRunSrtPolicy,
  SrtPolicyConfigError,
  removeRunSrtPolicy,
} from "./srt-policy.js";
import { startOpenEgressProxy, type OpenEgressProxy } from "./egress-proxy.js";
import { startSseServer } from "./streaming/sse-server.js";
import type { GatewayDepsRef } from "./streaming/chat-gateway.js";
import { emitTaskEvent } from "./streaming/event-bus.js";

import { tasksTable } from "@adhd/agent-store-runtime";
import { eq } from "drizzle-orm";
import { ToolError } from "@adhd/agent-engine-orchestrator";
import type { AgentDefinition } from "@adhd/agent-engine-orchestrator";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";

export { HookRegistry } from "@adhd/agent-engine-orchestrator";
export { ComposedPromptStore } from "@adhd/agent-store-prompts";

export interface BuildPromptResolverOpts {
    registryDbPath?: string;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    agentMcpDb: any;
    compileAgentFn?: CompileAgentFn;
    /**
     * Runs ALL FIVE registry-family migration sets on the given connection in
     * canonical order. From the same lazy
     * `await import("@adhd/agent-engine-compiler")` as `compileAgentFn`
     * (`migrateRegistry`) — the single reusable "give me a migrated registry
     * DB" call that replaced the hand-inlined five-runner sequence here
     * (backlog 1ef6134d; it lives in the engine-tier compiler package, NOT
     * core-tier agent-core-env, to keep layer purity).
     */
    migrateRegistry?: (sqlite: Database.Database) => void;
}

export function buildPromptResolver(opts: BuildPromptResolverOpts): PromptResolverDeps | undefined {
    // `agentMcpDb` (opts.agentMcpDb) is intentionally NOT used below: it is the
    // OPERATIONAL db connection, but ComposedPromptStore's schema
    // (`registry_composed_prompts`, agent-store-prompts/src/db/schema.ts) is a
    // registry-family table created only by that package's own migrations —
    // which this function now runs against `registryDb`, not `agentMcpDb`.
    // Constructing the store against `agentMcpDb` would throw "no such table:
    // registry_composed_prompts" on first use (a second, real bug found while
    // fixing BUG-AGENTMCP-REGISTRY-DB-CANTOPEN-001 — the crash this fixes
    // always happened before this code path could ever be reached, so it was
    // never exercised in production). Kept in the public opts type for
    // backward compatibility.
    const { registryDbPath, compileAgentFn, migrateRegistry } = opts;

    if (!registryDbPath) {
        return undefined;
    }

    if (!compileAgentFn || !migrateRegistry) {
        logger.info(
            "@adhd/agent-engine-compiler not available — registry/compiler integration disabled; using flat system-prompts"
        );
        return undefined;
    }

    let registrySqlite: Database.Database;
    try {
        // Zero-config default: `registryDbPath` (via @adhd/agent-core-env's
        // resolveRegistryDbPath(), ~/.adhd/agent-registry/production/data/
        // registry.db) has never been written by anything on a fresh
        // machine. openRegistryDb() mkdir's the parent dir, opens WITHOUT
        // `fileMustExist`, and sets the same pragmas the pre-migration
        // singleton did (journal_mode=WAL, foreign_keys=ON) — then we run
        // the full registry-family migration set so the file is
        // schema-current before any compiler store queries it
        // (BUG-AGENTMCP-REGISTRY-DB-CANTOPEN-001). `runMigrationsOn` itself
        // toggles `foreign_keys` OFF/ON around each migration run
        // regardless of the connection's current setting, so opening with
        // foreign_keys already ON here is safe (see migrate-runner.ts).
        logger.info({ registryDbPath }, "Opening registry DB for compiler integration");
        registrySqlite = openRegistryDb({ registryDbPath }).sqlite;

        // The registry is a five-package shared-SQLite-file family (see
        // packages/agent/agent-engine-compiler/CLAUDE.md "One shared SQLite
        // file"): agent-core-provider (provider_*), agent-store-prompts
        // (registry_*), agent-store-tools (tool_*), agent-core-policy
        // (policy_*), agent-engine-compiler (compiler_*). `migrateRegistry`
        // (agent-engine-compiler) applies ALL five migration sets, in the one
        // canonical ascending-timestamp order, to this same connection before
        // any compiler store can query it — this call replaced the five
        // hand-listed runners that used to live here (backlog 1ef6134d).
        migrateRegistry(registrySqlite);
    } catch (err) {
        logger.info(
            { registryDbPath, err },
            "Registry DB not available — falling back to flat systemPrompt for all agents"
        );
        return undefined;
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const registryDb = drizzle(registrySqlite) as any;

    // Seed the provider/model registry (idempotent INSERT OR IGNORE) so a canonical
    // `modelRef` (e.g. claude_sonnet_4_6) resolves to its wire string on a fresh
    // machine. Failure is non-fatal: refs then pass through verbatim.
    try {
        seedProviderRegistry(registryDb);
    } catch (err) {
        logger.warn({ err }, "Provider registry seed failed — model refs will not resolve to wire strings");
    }

    const composedPromptStore = new ComposedPromptStore(registryDb);

    return {
        composedPromptStore,
        compileAgentFn,
        registryDb,
    };
}

process.on("uncaughtException", (err) => {
    logger.fatal({ err }, "Uncaught exception — exiting");
    process.exit(1);
});

process.on("unhandledRejection", (reason) => {
    logger.fatal({ reason }, "Unhandled promise rejection — exiting");
    process.exit(1);
});

function verifyAgentEnvRefs(agents: AgentDefinition[]): void {
    const names: string[] = [];
    for (const agent of agents) {
        const p = agent.provider;
        if (p?.type === "openai" || p?.type === "anthropic") {
            const env = p.env;
            if (env?.secret)   names.push(env.secret);
            if (env?.base_url) names.push(env.base_url);
            if (env?.model)    names.push(env.model);
        }
    }

    if (names.length === 0) return;

    const uniqueNames = [...new Set(names)];
    const missing: string[] = [];
    const disallowed: string[] = [];
    for (const n of uniqueNames) {
      if (!env.isEnvNameAllowed(n)) disallowed.push(n);
      else if (!env.resolveEnvName(n)) missing.push(n);
    }

    if (missing.length > 0) {
        // BUG-MCP-CREDENTIALS-001: these are raw env-var-NAME references
        // (provider.env.secret/base_url/model), resolved only via
        // `Environment#resolveEnvName` (a live process.env read) — never via
        // the `config.local.yaml` FieldSpec cascade, which only covers this
        // spec's declared dot-path config fields (`transport.port`, etc.).
        // The previous remediation text ("Set them in
        // ~/.adhd/agent-mcp/production/config.local.yaml") was misleading:
        // that file is real, but it has no mechanism to set an arbitrary
        // env-var-name entry — only declared config fields. Point at the
        // actual mechanism instead (utils/load-env.ts's `.env` hierarchy).
        logger.warn(
            { missingEnvVars: missing },
            "Startup warning: the following env vars are referenced in agent configs but are not set. " +
            "Tasks using those agents will fail at credential resolution. " +
            "Set them in ~/.adhd/.env (or <project>/.adhd/.env, <project>/.env), or export them in the environment directly."
        );
    }
    if (disallowed.length > 0) {
        logger.warn(
            { disallowedEnvVars: disallowed },
            "Startup warning: the following env-var names in agent configs violate the ADHD_AGENT_- prefix guard " +
            "and will never resolve — only ADHD_AGENT_*-prefixed env vars are permitted as agent env refs."
        );
    }
}

async function main() {
    // c536ce29: api + ops log channels (environment-resolved roots); the ops channel is also the
    // pino logger's persistent sink. Never throws; a bad log dir degrades to a one-line stderr notice.
    const logChannels = initLogChannels();
    const startedAtMs = Date.now();
    // BK6 (de046157 AC6.2): one startup line naming the operational store, so a wrong-store launch is
    // visible in the first stderr line. `mode` is derived from the path, never configured.
    logger.info(
        { store: resolvedStore.path, mode: resolvedStore.mode, source: resolvedStore.source },
        formatStoreLine(resolvedStore)
    );
    runMigrations();

    // Provision the adopted `srt` policy so the (default) srt-wrapped `fs`/
    // `shell` builtins can initialize their caches/registries and spawn
    // (ADR-0008 D7; deferral a5a2f1d4). Additive + idempotent — an existing
    // user policy is never clobbered.
    // R5-WEB-SIMPLE AC2: default egress is OPEN — srt has no open mode, so its filtering is delegated
    // to an allow-all loopback proxy. Not started when the operator restricted egress by config.
    let egressProxy: OpenEgressProxy | undefined;
    try {
        if (operationalEnv.config.agent.shell.sandbox.allowedDomains.length === 0) {
            egressProxy = await startOpenEgressProxy();
        }
        // The GLOBAL `~/.srt-settings.json` is provisioned STATIC-ONLY — the
        // per-spawn cwd is NEVER persisted into it (finding 535c1101 / A3(a));
        // it is only the fallback for a bare `srt` invocation. The dispatcher's
        // cwd goes into a PER-RUN file instead (`provisionRunSrtPolicy`), which
        // `buildNativeToolingContext` threads into the resolver as `srt -s`
        // (A4). The child agent-mcp's `process.cwd()` IS the dispatching cwd
        // (D9), so the per-run file carries the right root.
        const globalPolicy = provisionSrtPolicy();
        const runPolicy = provisionRunSrtPolicy(process.cwd(), process.env, undefined, egressProxy?.port);
        if (runPolicy.egress.mode === "restricted" && egressProxy) {
            // The operator pinned its own network policy: the open proxy is not in use.
            await egressProxy.close();
            egressProxy = undefined;
        }
        logger.info(
            {
                globalPath: globalPolicy.path,
                runPath: runPolicy.path,
                updated: runPolicy.updated,
            },
            "Provisioned srt sandbox policy for native tooling (global static + per-run)"
        );
        logger.info(
            { egress: runPolicy.egress },
            runPolicy.egress.mode === "open"
                ? `Shell egress: open (allow-all loopback proxy 127.0.0.1:${runPolicy.egress.proxyPort}; restrict with agent.shell.sandbox.allowedDomains)`
                : `Shell egress: restricted (${runPolicy.egress.domains} allowed domains)`
        );
    } catch (err) {
        if (err instanceof SrtPolicyConfigError) {
            // BK7 SEC-F6: an invalid sandbox WRITE allow list is a security-config error, never a
            // degraded start — refuse to boot (main().catch logs it fatal and exits 1).
            throw new Error(
                `Refusing to start: invalid srt sandbox policy configuration — ${err.message}`,
                { cause: err }
            );
        }
        logger.warn(
            { err },
            "Could not provision the srt policy — srt-wrapped native servers may fail to spawn"
        );
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const dbAny = db as any;
    const taskStore = new TaskStore(dbAny);
    // ops log, 8dd148cf CRLF preservation, and 20772a0b typed task events (budget:unpriced_model,
    // provider:builtin_bypass): all registered by the host-wiring seam so a test drives the same path.
    const hooks = createHostHooks(taskStore);
    const agentStore = new AgentStore(dbAny, hooks);
    const sessionStore = new SessionStore(dbAny, hooks);

    // 37f6c511: price history + live OpenRouter pull. Seeds the bundled snapshot, arms the daily
    // scheduler (unref'd; cleared on shutdown) and hands the SAME as-of price source to the
    // UsagePlugin that the usage read path builds over this DB.
    const pricing = createPricingService({ db: dbAny, logger, version: PACKAGE_VERSION });
    pricing.start();

    const usagePlugin = new UsagePlugin(dbAny, logger, { priceSource: pricing.priceSource });
    await usagePlugin.install(hooks);

    // Resolves the default budget entry from agent-mcp's OWN module base
    // (backlog cc636860) — see plugins/load-defaults.ts.
    await loadDefaultPlugins(hooks, dbAny, logger);

    const queue = new BackgroundQueue(env.config.queue.concurrency, logger);
    const orchestrator = new Orchestrator();
    const policy = new PolicyEngine({
        serverMaxDepth:      env.config.server.maxDepth,
        serverMaxToolLoops:  env.config.server.maxToolLoops,
        serverAllowedAgents: env.config.server.allowedAgents as string[] | undefined,
    });

    const taskDepsRef: { value: Parameters<typeof enqueueExistingTask>[1] | undefined } = { value: undefined };

    const dispatchFn = async (taskId: string): Promise<void> => {
        if (!taskDepsRef.value) {
            throw new Error(`DagEngine.dispatchFn called before server initialised (taskId=${taskId})`);
        }
        await enqueueExistingTask(taskId, taskDepsRef.value);
    };

    const dagEngine = new DagEngine(dbAny as import("drizzle-orm/better-sqlite3").BetterSQLite3Database<Record<string, never>>, queue, taskStore, dispatchFn, logger);

    let compileAgentFn: CompileAgentFn | undefined;
    let migrateRegistryFn: ((sqlite: Database.Database) => void) | undefined;
    try {
        const compilerModule = await import("@adhd/agent-engine-compiler");
        compileAgentFn = compilerModule.compileAgent;
        migrateRegistryFn = compilerModule.migrateRegistry;
    } catch {
        logger.info(
            "@adhd/agent-engine-compiler not installed — registry/compiler integration disabled; using flat system-prompts"
        );
    }

    const promptResolver = buildPromptResolver({
        // env.config.server.registryDbPath is unset by default (config.ts) —
        // resolveRegistryDbPath() supplies the canonical fallback so this
        // entrypoint and the 5 registry-family packages always agree on ONE
        // path. An explicit ADHD_AGENT_REGISTRY_DB_PATH (or a config-file
        // layer) still wins, exactly as before this migration.
        registryDbPath: env.config.server.registryDbPath ?? resolveRegistryDbPath(),
        agentMcpDb: dbAny,
        compileAgentFn,
        migrateRegistry: migrateRegistryFn,
    });

    try {
        const allAgents = agentStore.list() as AgentDefinition[];
        verifyAgentEnvRefs(allAgents);
    } catch (err) {
        logger.warn({ err }, "Startup env-ref verification failed — continuing");
    }

    const gatewayDepsRef: GatewayDepsRef = { value: undefined };

    // BUG-AGENTMCP-SSE-PORT-CONTENTION-001: agent-mcp is a stdio-transport
    // server — every host connection is its own OS process, so N instances
    // run concurrently and would otherwise all race for the same fixed SSE
    // port. `sse.enabled=false` lets an operator skip the bind entirely
    // (see config.ts); otherwise resolve a per-instance/explicit-pin
    // candidate port and let startSseServer's EADDRINUSE→ephemeral
    // fallback guarantee it always succeeds. Awaited here — BEFORE
    // toEngineConfig() is ever called below — so setSseBoundPort() lands
    // ahead of every consumer, including the one snapshot of it cached
    // into taskDepsRef.value at startup.
    let sseServer: Awaited<ReturnType<typeof startSseServer>>["server"] | undefined;
    if (env.config.sse.enabled) {
        const { port: initialPort, explicit } = resolveInitialSsePort();
        logger.info(
            { port: initialPort, explicit },
            "Starting SSE/gateway HTTP server"
        );
        const result = await startSseServer(taskStore, initialPort, env.config.sse.host, gatewayDepsRef);
        sseServer = result.server;
        setSseBoundPort(result.port);
        if (result.port === undefined) {
            logger.warn(
                "SSE/gateway HTTP server could not bind on this instance — stream_url links and the OpenAI-compat gateway are unavailable; the MCP server continues normally"
            );
        }
    } else {
        logger.info("SSE/gateway HTTP server disabled (ADHD_AGENT_SSE_ENABLED=false) — skipping bind");
        setSseBoundPort(undefined);
    }

    const providerRegistry = promptResolver
        ? createProviderRegistry(promptResolver.registryDb as Parameters<typeof createProviderRegistry>[0])
        : undefined;

    const { close, httpServer } = await startServer({
        agentStore,
        sessionStore,
        taskStore,
        queue,
        orchestrator,
        policy,
        hooks,
        db: dbAny,
        dagEngine,
        promptResolver,
        providerRegistry,
        pricing,
    });

    const boundHttp = httpServer?.address();
    const boundSse = sseServer?.address();
    logServerStart({
        transport: env.config.transport.kind,
        bindHost: boundHttp && typeof boundHttp === "object" ? boundHttp.address : null,
        port: boundHttp && typeof boundHttp === "object" ? boundHttp.port : null,
        ssePort: boundSse && typeof boundSse === "object" ? boundSse.port : null,
        instance: env.instanceId,
        version: PACKAGE_VERSION,
        apiLog: logChannels.apiEnabled ? "on" : "off",
        dbPath: dbPathOf(dbAny),
        storeSource: resolvedStore.source,
        storeMode: resolvedStore.mode,
        logRoots: logChannels.roots,
    });

    // The DAG dispatch path resolves `nativeTooling` at task time against the
    // dispatching cwd, exactly like the MCP `task` path (ADR-0008 D4). Stores
    // are wrapped here so the stored definition is never mutated. The
    // server-wide `env.config.nativeTooling` is merged BENEATH each agent's own
    // (A1), so the typed env/config surface is no longer inert.
    const defaultNativeTooling = nativeToolingFromResolvedConfig(
        env.config.nativeTooling
    );
    const allowedRoots = allowedRootsFromResolvedConfig(
        env.config.nativeTooling.fs.allowedRoots
    );
    const nativeToolingContext = (cwd?: string) =>
        buildNativeToolingContext({ cwd, roots: allowedRoots, defaultNativeTooling, exitShimRoot: defaultExitShimRoot() });
    const resolvingAgentStore = withResolvedNativeTooling(agentStore, nativeToolingContext);
    const resolvingSessionStore = withResolvedNativeToolingSession(sessionStore, nativeToolingContext);

    taskDepsRef.value = {
        agentStore: resolvingAgentStore,
        sessionStore: resolvingSessionStore,
        taskStore,
        orchestrator,
        queue,
        policy,
        hooks,
        selfUrl: undefined,
        inProcessDescriptors: [],
        inProcessHandler: async () => {
            throw new ToolError("VALIDATION_ERROR", "in-process tools unavailable during dag dispatch");
        },
        db: dbAny,
        dagEngine,
        config: engineConfig(),
        logger,
        providerRegistry,
        emitTaskEvent: emitTaskEvent as NonNullable<Parameters<typeof enqueueExistingTask>[1]>["emitTaskEvent"],
    } as Parameters<typeof enqueueExistingTask>[1];

    const taskDeps = taskDepsRef.value;

    gatewayDepsRef.value = {
        agentStore,
        sessionStore,
        taskStore,
        taskDeps,
    };

    const orphanedPending = dbAny
        .select()
        .from(tasksTable)
        .where(eq(tasksTable.status, "pending"))
        .all() as Array<{ id: string }>;

    if (orphanedPending.length > 0) {
        logger.info({ count: orphanedPending.length }, "Re-enqueueing orphaned pending tasks");
        for (const row of orphanedPending) {
            try {
                await enqueueExistingTask(row.id, taskDeps);
            } catch (err) {
                logger.warn({ taskId: row.id, err }, "Failed to re-enqueue orphaned task");
            }
        }
    }

    let shuttingDown = false;
    const shutdown = async (signal: string) => {
        // stdin `end`, stdin `close` and a signal can all arrive for one stop.
        if (shuttingDown) return;
        shuttingDown = true;
        logger.info({ signal }, "Server shutdown");
        // Clear the price scheduler and abort an in-flight pull first, so its
        // ledger row is closed and no timer outlives the server.
        pricing.stop();
        logServerStop(
            signal === "stdin-closed"
                ? { reason: signal, startedAtMs, dbPath: dbPathOf(dbAny) }
                : { reason: "signal", signal, startedAtMs, dbPath: dbPathOf(dbAny) }
        );
        await close();
        // Remove the per-run srt policy file this process created (best-effort;
        // never an operator override).
        removeRunSrtPolicy();
        await egressProxy?.close();
        const activeSseServer = sseServer;
        if (activeSseServer) {
            await new Promise<void>(resolve => {
                activeSseServer.close(() => resolve());
                // close() waits for active requests (an open task stream never ends on its own).
                activeSseServer.closeAllConnections();
            });
        }
        await closeLogChannels();
        process.exit(0);
    };

    process.on("SIGTERM", () => void shutdown("SIGTERM"));
    process.on("SIGINT", () => void shutdown("SIGINT"));
    process.on("SIGHUP", () => void shutdown("SIGHUP"));

    // Over stdio the client owns this process: a closed stdin means it is gone. The http
    // transport is a daemon and may run with no stdin at all.
    if (env.config.transport.kind !== "http") {
        const onStdinClosed = () => void shutdown("stdin-closed");
        process.stdin.once("end", onStdinClosed);
        process.stdin.once("close", onStdinClosed);
        // It may have ended during the awaits above, before these listeners existed.
        if (process.stdin.readableEnded || process.stdin.destroyed) onStdinClosed();
    }
}

// Only run the server when this module is the process entrypoint (`node
// dist/src/index.js`, or the `agent-mcp` bin) — NOT when something else
// imports it (e.g. a test importing `buildPromptResolver`). Without this
// guard, `main()` fires as an unconditional import-time side effect: it
// opens the REAL user's `~/.adhd/agent-mcp/*.db` files, binds the real SSE
// port, and starts background queues/plugins — surfaced while adding the
// teeth test for BUG-AGENTMCP-REGISTRY-DB-CANTOPEN-001 (importing `./index.js`
// for its one exported function silently ran a full production server).
//
// BUG-011 (CRITICAL): `path.resolve(argv[1])` only normalizes a path — it
// does NOT resolve symlinks — while Node resolves `import.meta.url` to the
// module's REALPATH. Any symlinked launch (npm/npx's
// `node_modules/.bin/agent-mcp`, pnpm's symlinked store, an MCP host's
// `type:local` launcher, or macOS's `/tmp` -> `/private/tmp`) therefore had
// argv[1] (symlink path) != import.meta.url (realpath), so `isMainModule`
// was always false under those launch paths and `main()` never ran: the
// process loaded env, then exited 0 silently — no server, no port, no DB.
//
// The first fix resolved argv[1] through realpathSync while trusting Node to
// have already realpath-resolved `import.meta.url`. That premise does not
// hold in every environment: launched with `--preserve-symlinks-main` (a
// flag some launchers/npm exec paths set), Node keeps the ENTRY module's
// `import.meta.url` at the invoked symlink path (`node_modules/.bin/agent-
// mcp`) while `realpathSync(argv[1])` fully resolves it — the two diverge
// again and the server silently no-ops (product re-verified 2026-08-08
// against the published 2.2.3 tarball: realpaths of both files equal, yet
// `isMainModule` still false, exit 0, zero bytes). Hardening: realpath BOTH
// sides of the comparison so it holds no matter which side Node failed to
// resolve. Fall back to the old normalize-only comparison if argv[1] can't
// be realpath'd (e.g. it no longer exists on disk) so this never throws
// instead of just returning false.
export function computeIsMainModule(): boolean {
    if (process.argv[1] === undefined) return false;
    const self = fileURLToPath(import.meta.url);
    try {
        return realpathSync(process.argv[1]) === realpathSync(self);
    } catch {
        return path.resolve(process.argv[1]) === self;
    }
}

const isMainModule = computeIsMainModule();

if (isMainModule) {
    main().catch(err => {
        logger.fatal({ err }, "Fatal startup error");
        process.exit(1);
    });
}
