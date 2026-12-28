/**
 * `apigen serve` — one front mounting many sources across many languages.
 *
 * ```
 * apigen serve --source a.ts --source b.py --port 8080 [--mount <ns>=<plugin>] …
 * ```
 *
 * Design (a small distributed system, SPEC §13 / §13.1):
 *
 *   1. **Partition by language → plugin.** Each `--source` is routed by its
 *      extension via {@link resolveSourceReference}: `.ts → api-fastify`, `.py →
 *      py-flask`.  A `--mount <ns>=<plugin>` override pins a namespace to an
 *      explicit plugin.  Each source's namespace defaults to its filename stem.
 *      When `--mount <ns>=py-grpc` is used, the host's `transport` is `'grpc'`.
 *
 *   2. **Spawn + supervise, in-memory.** Every source is started as a child
 *      `apigen run --type <plugin> --source <file> --namespace <ns> --opt
 *      port=<free>` subprocess on a free loopback port.  The TS host is given
 *      `--use health` so it also mounts `GET /_meta/health`; the Python HTTP
 *      host serves that route natively; the gRPC host signals readiness via
 *      `{"ready":true}` on stdout (and is probed by a TCP connect instead of
 *      HTTP health).  Every child PID is tracked for teardown.
 *
 *   3. **Front = a single-port multi-protocol proxy.** HTTP/1.1 traffic
 *      (from TS and Python HTTP hosts) is proxied via `node:http`.  gRPC
 *      traffic (HTTP/2 with `content-type: application/grpc`) is identified
 *      at the TCP level by the HTTP/2 client-magic preface and proxied via
 *      `node:http2` h2c client connections to the gRPC child.  Both protocols
 *      are muxed on the single `--port` using a raw `net.Server` that peeks
 *      the first bytes of each connection.
 *
 *      **Client-facing contract (canonical-everywhere, path-preserving —
 *      BUG-APIGEN-CLI-SERVE-FRONT-PROXY-DOUBLE-SEGMENT-001):** the front does
 *      ZERO path rewriting.  A client addresses an operation at the exact
 *      same route its owning child actually serves — `project(op).http.route`
 *      from `@adhd/apigen-engine-naming` (TS: `api-fastify`) / the byte-identical
 *      `_route_for_op()` re-derivation in `apigen_python/flask_server.py`
 *      (Python: `py-flask`) — i.e. `/<ns>/<file-or-class-segment(s)>/<op>`,
 *      every segment independently kebab-cased.  This is deliberately NOT a
 *      flat `/<ns>/<op>` client shape: the file (and, for class-based
 *      exports, class) segment is *always* present in the canonical route,
 *      so a single-file host's route is `/<ns>/<file-stem>/<op>`, not
 *      `/<ns>/<op>` — consistent with every other canonical transport
 *      (openapi/mcp/grpc) rather than a serve-only special case.  The front's
 *      ONLY job is to read the URL's leading segment to pick which child to
 *      forward the (otherwise byte-identical) request to — see
 *      {@link httpNamespaceSegment} for why that lookup must itself be
 *      kebab-cased, not the host's raw namespace string.
 *
 *   4. **Merged health + partial availability.** `GET /_meta/health` (served
 *      over HTTP/1.1 on the same port) aggregates every child's `ready`/`down`
 *      status.  If a child dies, **only its `/<ns>/*` routes return errors** —
 *      HTTP hosts return 503 `unavailable`, gRPC hosts return gRPC status 14
 *      (UNAVAILABLE) — every other host keeps serving.
 *
 *   5. **Orphan-free teardown.** On `SIGINT`/`SIGTERM`, uncaught exceptions,
 *      unhandled rejections, or front shutdown, all children are killed
 *      (SIGTERM → SIGKILL escalation) and the process exits clean.  Children
 *      run in the same process group (`detached: false`) so terminal signals
 *      propagate to the entire group; crash handlers guarantee cleanup even
 *      when no signal is delivered.
 *
 * @module commands/serve
 */

import { Command } from 'commander';
import * as http from 'node:http';
import * as http2 from 'node:http2';
import * as net from 'node:net';
import * as path from 'node:path';
import * as readline from 'node:readline';
import { spawn, type ChildProcess } from 'node:child_process';
import {
  resolveSourceReference,
  tokenize,
  type PluginLanguage,
} from '@adhd/apigen-core-client';
import { ensurePythonEnv } from '@adhd/apigen-python-env';

/** Interpreter provisioned by a prior startServe in this process (vs a user's APIGEN_PYTHON). */
let _managedPython: string | undefined;

// ---------------------------------------------------------------------------
// Language → default plugin
// ---------------------------------------------------------------------------

/**
 * Default plugin id per host language.  A `--mount <ns>=<plugin>` override
 * takes precedence over this table.
 */
const DEFAULT_PLUGIN_FOR_LANGUAGE: Partial<Record<PluginLanguage, string>> = {
  ts: 'api-fastify',
  py: 'py-flask',
  java: 'java-javalin',
};

/** Plugin ids that use gRPC transport rather than HTTP. */
const GRPC_PLUGINS = new Set(['py-grpc']);

// ---------------------------------------------------------------------------
// Host model
// ---------------------------------------------------------------------------

/** A single mounted source: its namespace, language, plugin, file, and runtime. */
export interface Host {
  /** Namespace prefix this host serves under (`/<ns>/*`). */
  namespace: string;
  /** The host language (`ts` | `py` | …). */
  language: PluginLanguage;
  /** The plugin id driving the child (`api-fastify`, `py-flask`, `py-grpc`, …). */
  plugin: string;
  /** Absolute path to the source file. */
  source: string;
  /** Internal loopback port the child listens on. */
  port: number;
  /**
   * Transport protocol for this host.
   * - `'http'` — child is an HTTP/1.1 server (api-fastify, py-flask).
   * - `'grpc'` — child is a gRPC (HTTP/2) server (py-grpc).
   */
  transport: 'http' | 'grpc';
  /** The child process (set once spawned). */
  child?: ChildProcess;
  /** Liveness flag flipped to `false` when the child exits. */
  alive: boolean;
  /** Readiness flag flipped to `true` once the child is accepting connections. */
  ready: boolean;
}

/** Per-host status in the aggregate `_meta/health` (§13.1). */
export type HostHealthStatus = 'ready' | 'down';

// ---------------------------------------------------------------------------
// Parsing helpers (pure — unit-testable)
// ---------------------------------------------------------------------------

/**
 * Parse `--mount <ns>=<plugin>` pairs into a `{ ns → plugin }` record.
 *
 * @throws if a pair is missing the `=` separator or has an empty side.
 */
export function parseMounts(pairs: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const pair of pairs) {
    const i = pair.indexOf('=');
    if (i <= 0 || i === pair.length - 1) {
      throw new Error(`--mount expects <namespace>=<plugin> (got "${pair}")`);
    }
    out[pair.slice(0, i)] = pair.slice(i + 1);
  }
  return out;
}

/** Derive a source's default namespace: its filename stem. */
export function namespaceOfSource(file: string): string {
  return path.basename(file, path.extname(file));
}

/**
 * Computes the wire-level HTTP namespace route segment for a host: the
 * tokenized, kebab-cased rendering of its raw `namespace` string.
 *
 * This is the exact `toKebab(makeSeg(ns))` derivation `@adhd/apigen-engine-naming`'s
 * `project()` applies to `Operation.namespace` for every HTTP-emitting
 * plugin (`api-fastify`), mirrored byte-for-byte by
 * `apigen_python/flask_server.py`'s `_route_for_op()` for `py-flask` — so a
 * host whose raw namespace is `myUserAccounts` is actually addressed on the
 * wire at `/my-user-accounts/...`, never `/myUserAccounts/...`.
 *
 * Routing on the raw namespace string only ever "worked" for namespaces that
 * are already a single lowercase word (kebab-neutral, e.g. this file's own
 * test fixtures `a`/`b`) — for any realistic multi-word or differently-cased
 * namespace the front would 404 with "no host mounted", even though the
 * child is up and serving (BUG-APIGEN-CLI-SERVE-FRONT-PROXY-DOUBLE-SEGMENT-001,
 * reproduced live: `GET /my-user-accounts/my-user-accounts/list-all` 404s
 * against a `byNamespace` map keyed by raw `myUserAccounts`).
 *
 * NOT used for gRPC hosts: `apigen-plugin-py-grpc` uses the raw namespace
 * verbatim as its package name — its own, simpler convention, independent of
 * `@adhd/apigen-engine-naming` — see {@link handleH2Stream}.
 *
 * @example httpNamespaceSegment('a')              // → 'a'
 * @example httpNamespaceSegment('myUserAccounts')  // → 'my-user-accounts'
 */
export function httpNamespaceSegment(raw: string): string {
  return tokenize(raw).join('-');
}

/**
 * Resolve the {@link Host} descriptors (sans runtime fields) for the given
 * `--source` list, applying any `--mount` overrides.
 *
 * Resolution per source:
 *   1. `resolveSourceReference(source)` — unknown extension, executable or
 *      remote reference → error; `language` is the resolved translator.
 *   2. `namespace = stem(file)`.
 *   3. `plugin = mounts[namespace] ?? DEFAULT_PLUGIN_FOR_LANGUAGE[language]`.
 *   4. `transport = GRPC_PLUGINS.has(plugin) ? 'grpc' : 'http'`.
 *
 * @throws on an unknown extension, an unmappable language, or a duplicate
 *         namespace. Duplicates are detected on the CANONICAL (kebab, via
 *         {@link httpNamespaceSegment}) form, not the raw string — two
 *         differently-cased/spelled namespaces that kebab to the same wire
 *         segment (e.g. `myApi` and `my-api`) collide on the same
 *         `/<ns>/*` prefix just as much as an exact string match would, and
 *         would otherwise silently shadow one host with another.
 */
export function resolveHosts(
  sources: string[],
  mounts: Record<string, string>,
): Host[] {
  const hosts: Host[] = [];
  const seen = new Map<string, string>(); // canonical http segment -> raw namespace
  for (const src of sources) {
    const source = path.resolve(src);
    const resolved = resolveSourceReference(src);
    if (!resolved.ok) {
      throw new Error(
        resolved.error.code === 'invalid-reference' && !src.startsWith('bin:')
          ? `--source ${src}: unrecognised extension; expected one of ` +
            `.ts/.tsx/.mts/.cts (TypeScript), .py (Python), .rs, .go or .java. ` +
            resolved.error.message
          : `--source ${src}: ${resolved.error.message}`,
      );
    }
    if (resolved.value.asset === 'executable') {
      throw new Error(
        `--source ${src}: executable sources are served by adhd-policy run/serve`,
      );
    }
    const language = resolved.value.translator as PluginLanguage;
    const namespace = namespaceOfSource(source);
    const canonical = httpNamespaceSegment(namespace);
    const priorRaw = seen.get(canonical);
    if (priorRaw !== undefined) {
      const collidesOn =
        priorRaw === namespace
          ? ''
          : ` (collides with "${priorRaw}", both route to /${canonical}/*)`;
      throw new Error(
        `duplicate namespace "${namespace}"${collidesOn} — two sources resolve ` +
          `to the same /${canonical}/* prefix; rename one file or use --mount ` +
          `to disambiguate`,
      );
    }
    seen.set(canonical, namespace);
    const plugin = mounts[namespace] ?? DEFAULT_PLUGIN_FOR_LANGUAGE[language];
    if (!plugin) {
      throw new Error(
        `no default plugin for language "${language}" (source ${src}); ` +
          `pin one with --mount ${namespace}=<plugin>`,
      );
    }
    const transport: 'http' | 'grpc' = GRPC_PLUGINS.has(plugin)
      ? 'grpc'
      : 'http';
    hosts.push({
      namespace,
      language,
      plugin,
      source,
      port: 0,
      transport,
      alive: false,
      ready: false,
    });
  }
  return hosts;
}

/**
 * Extract the leading path segment of a request URL (the namespace).
 *
 * `/users/getUser?x=1` → `users`; `/_meta/health` → `_meta`; `/` → `''`.
 *
 * The URL is never rewritten by the front (see {@link handleHttp1Request}),
 * so for a canonical HTTP request this leading segment IS already the
 * wire-level namespace a real client sends — i.e. the kebab form
 * {@link httpNamespaceSegment} computes from a host's raw namespace, e.g.
 * `/user-accounts/user-accounts/list-all` → `'user-accounts'`. This function
 * itself does no casing work; it only slices the string apart.
 */
export function namespaceFromUrl(url: string): string {
  const pathOnly = url.split('?')[0] ?? '';
  const trimmed = pathOnly.startsWith('/') ? pathOnly.slice(1) : pathOnly;
  const slash = trimmed.indexOf('/');
  return slash === -1 ? trimmed : trimmed.slice(0, slash);
}

// ---------------------------------------------------------------------------
// Free-port allocation
// ---------------------------------------------------------------------------

/**
 * Ask the OS for a free loopback TCP port by binding port 0 and reading back
 * the assigned port, then releasing it.  There is an unavoidable TOCTOU window
 * between release and the child binding it; in practice the child binds within
 * milliseconds and the kernel does not immediately re-hand the same ephemeral
 * port, so collisions are vanishingly rare.  Each host gets its own port.
 */
export function findFreePort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (addr && typeof addr === 'object') {
        const { port } = addr;
        srv.close(() => resolve(port));
      } else {
        srv.close(() => reject(new Error('could not determine a free port')));
      }
    });
  });
}

// ---------------------------------------------------------------------------
// Readiness probes
// ---------------------------------------------------------------------------

/** Probe `GET http://127.0.0.1:<port>/_meta/health` once; resolve true on 2xx. */
function probeHealthOnce(port: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const req = http.get(
      { host: '127.0.0.1', port, path: '/_meta/health', timeout: 1000 },
      (res) => {
        const ok =
          (res.statusCode ?? 500) >= 200 && (res.statusCode ?? 500) < 300;
        res.resume(); // drain
        resolve(ok);
      },
    );
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}

/**
 * Probe a gRPC host's port by attempting a TCP connect.
 *
 * A successful TCP connect means the gRPC server is accepting connections —
 * the Python gRPC server binds before emitting `{"ready":true}`, so by the
 * time this is called (after stdout readiness), the port is always open.
 * We probe anyway as an extra guard against the TOCTOU window.
 */
function probeGrpcTcpOnce(port: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const sock = new net.Socket();
    sock.setTimeout(1000);
    sock.once('connect', () => {
      sock.destroy();
      resolve(true);
    });
    sock.once('error', () => resolve(false));
    sock.once('timeout', () => {
      sock.destroy();
      resolve(false);
    });
    sock.connect(port, '127.0.0.1');
  });
}

/**
 * Production default readiness budget (ms) for a single host to answer its
 * first health probe. Preserved verbatim as the fallback when neither an
 * explicit override nor `APIGEN_SERVE_READY_TIMEOUT_MS` is set — changing
 * this constant IS a production behavior change; the env var / opts override
 * below exist precisely so callers (e.g. tests under heavy parallel load)
 * never have to touch it.
 */
const DEFAULT_READY_TIMEOUT_MS = 15000;

/**
 * Resolve the per-host readiness timeout (ms) with precedence:
 *   1. `override` — an explicit value (e.g. `startServe({ readyTimeoutMs })`).
 *   2. `APIGEN_SERVE_READY_TIMEOUT_MS` env var (parsed as a positive integer).
 *   3. `DEFAULT_READY_TIMEOUT_MS` (15 s) — unchanged production default.
 *
 * `APIGEN_SERVE_READY_TIMEOUT_MS` exists so a caller that cannot thread an
 * explicit option through (or a test suite that wants one knob for every
 * `startServe()` call) can widen the budget without touching this file —
 * useful under CPU/port contention (e.g. a massively-parallel release run)
 * where the 15 s default is otherwise marginal.
 */
function resolveReadyTimeoutMs(override?: number): number {
  if (override !== undefined && Number.isFinite(override) && override > 0) {
    return override;
  }
  const raw = process.env['APIGEN_SERVE_READY_TIMEOUT_MS'];
  if (raw !== undefined) {
    const parsed = parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return DEFAULT_READY_TIMEOUT_MS;
}

/**
 * Poll an HTTP host's `_meta/health` until it answers 2xx or the deadline passes.
 *
 * Event-driven: it re-probes on a short interval, but each probe is a real HTTP
 * round-trip to the child — readiness is the child *actually answering*, never
 * a wall-clock sleep.  Aborts early (rejects) if the child exits first.
 *
 * @param host       - The host to probe.
 * @param timeoutMs  - Overall budget. Defaults to `resolveReadyTimeoutMs()`
 *                     (15 s, unless overridden by `APIGEN_SERVE_READY_TIMEOUT_MS`)
 *                     — Python cold-start + import can dominate this budget.
 * @param intervalMs - Delay between probes (default 100 ms).
 */
export async function waitForReady(
  host: Host,
  timeoutMs = resolveReadyTimeoutMs(),
  intervalMs = 100,
): Promise<void> {
  if (host.transport === 'grpc') {
    return waitForGrpcReady(host, timeoutMs, intervalMs);
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!host.alive) {
      throw new Error(
        `host "${host.namespace}" (${host.plugin}) exited before becoming ready`,
      );
    }
    if (await probeHealthOnce(host.port)) {
      host.ready = true;
      return;
    }
    await new Promise<void>((r) => setTimeout(r, intervalMs));
  }
  throw new Error(
    `host "${host.namespace}" (${host.plugin}) did not become ready within ` +
      `${timeoutMs}ms (port ${host.port})`,
  );
}

/**
 * Wait for a gRPC host's readiness by polling the TCP port until it accepts
 * a connection.
 *
 * Unlike HTTP hosts (which are probed via HTTP GET `/_meta/health`), gRPC
 * hosts speak HTTP/2 on the port — not HTTP/1.1 — so a plain TCP connect is
 * the lightest reliable readiness signal.  The Python gRPC server emits
 * `{"ready":true}` on its stdout as well, but that line is consumed by the
 * inner `apigen run` (py-grpc plugin) process and is not re-emitted to the
 * outer CLI's stdout — so we cannot rely on it here.  Instead we poll TCP.
 *
 * The `host.ready` flag is also flipped to `true` from the stdout listener in
 * `spawnGrpcHost` if the signal somehow reaches us; if not, the TCP probe
 * alone is sufficient.
 *
 * @param host       - The gRPC host (must have `transport === 'grpc'`).
 * @param timeoutMs  - Overall budget. Defaults to `resolveReadyTimeoutMs()`
 *                     (15 s, unless overridden by `APIGEN_SERVE_READY_TIMEOUT_MS`).
 * @param intervalMs - Interval between TCP probe attempts.
 */
async function waitForGrpcReady(
  host: Host,
  timeoutMs = resolveReadyTimeoutMs(),
  intervalMs = 100,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!host.alive) {
      throw new Error(
        `gRPC host "${host.namespace}" (${host.plugin}) exited before becoming ready`,
      );
    }
    // TCP connect to the gRPC port — if it accepts, the server is ready.
    if (await probeGrpcTcpOnce(host.port)) {
      host.ready = true;
      return;
    }
    await new Promise<void>((r) => setTimeout(r, intervalMs));
  }
  throw new Error(
    `gRPC host "${host.namespace}" (${host.plugin}) did not become ready within ` +
      `${timeoutMs}ms (port ${host.port})`,
  );
}

// ---------------------------------------------------------------------------
// Child supervision
// ---------------------------------------------------------------------------

/**
 * The path used to re-invoke this CLI for a child `run`.  When the CLI is the
 * bundled standalone (`dist/.../index.js`), `process.argv[1]` is that bundle;
 * spawning `node <bundle> run …` reuses the same inlined plugin graph.  Tests
 * override this to point at a stub.
 */
export function selfCliPath(): string {
  return process.argv[1] ?? '';
}

/**
 * Spawn one child `apigen run` for a HTTP host and wire its lifecycle.
 *
 * The child is started detached-free (same process group) so the front's
 * teardown can signal it directly.  `alive` flips to `false` on exit; if a
 * child dies, its `/<ns>/*` routes start returning 503 (partial availability).
 *
 * @param host       - The host to start (mutated: `child`, `alive`).
 * @param cliPath    - Path to the apigen CLI entry to spawn (see {@link selfCliPath}).
 * @param onExit     - Callback invoked when the child exits (for logging).
 * @param extraArgs  - Extra args appended to the child `run` invocation (tests).
 */
export function spawnHost(
  host: Host,
  cliPath: string,
  onExit?: (
    host: Host,
    code: number | null,
    signal: NodeJS.Signals | null,
  ) => void,
  extraArgs: string[] = [],
): ChildProcess {
  if (host.transport === 'grpc') {
    return spawnGrpcHost(host, cliPath, onExit, extraArgs);
  }

  const args = [
    cliPath,
    'run',
    '--type',
    host.plugin,
    '--source',
    host.source,
    '--namespace',
    host.namespace,
    '--opt',
    `port=${host.port}`,
    '--opt',
    'host=127.0.0.1',
  ];
  // The TS fastify/express host mounts `_meta/health` only when `--use health`
  // is active; the Python host serves it natively, so only add it for TS.
  if (host.language === 'ts') {
    args.push('--use', 'health');
  }
  args.push(...extraArgs);

  const child = spawn(process.execPath, args, {
    // stderr is piped, never inherited: inheriting makes this process's own
    // stderr pipe blocking, so a full one would hang `serve` on its next log.
    stdio: ['ignore', 'inherit', 'pipe'],
    env: process.env,
    detached: false,
  });
  forwardStderr(child);
  host.child = child;
  host.alive = true;
  child.on('exit', (code, signal) => {
    host.alive = false;
    host.ready = false;
    onExit?.(host, code, signal);
  });
  return child;
}

/** Cap on host stderr held while this process's stderr is not being read. */
const MAX_FORWARD_BUFFER = 16 * 1024 * 1024;

/** Copy a host's stderr to ours, dropping it while our reader lags. */
function forwardStderr(child: ChildProcess): void {
  child.stderr?.on('data', (chunk: Buffer) => {
    if (process.stderr.writableLength < MAX_FORWARD_BUFFER) {
      process.stderr.write(chunk);
    }
  });
}

/**
 * Spawn one child `apigen run` for a gRPC host.
 *
 * Unlike HTTP hosts, gRPC hosts signal readiness via `{"ready":true}` on
 * stdout.  We capture stdout with a readline interface and flip `host.ready`
 * when the signal arrives.
 *
 * @param host       - The gRPC host to start.
 * @param cliPath    - Path to the apigen CLI entry.
 * @param onExit     - Callback on child exit.
 * @param extraArgs  - Extra args appended to the child `run` invocation.
 */
function spawnGrpcHost(
  host: Host,
  cliPath: string,
  onExit?: (
    host: Host,
    code: number | null,
    signal: NodeJS.Signals | null,
  ) => void,
  extraArgs: string[] = [],
): ChildProcess {
  const args = [
    cliPath,
    'run',
    '--type',
    host.plugin,
    '--source',
    host.source,
    '--namespace',
    host.namespace,
    '--opt',
    `port=${host.port}`,
    '--opt',
    'host=127.0.0.1',
    ...extraArgs,
  ];

  const child = spawn(process.execPath, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: process.env,
    detached: false,
  });
  forwardStderr(child);
  host.child = child;
  host.alive = true;

  // Listen for {"ready":true} on stdout to flip host.ready.
  // The py-grpc plugin emits this line once the gRPC server is accepting connections.
  const stdout = child.stdout;
  if (!stdout) throw new Error('child process stdout is null');
  const rl = readline.createInterface({ input: stdout });
  rl.on('line', (line: string) => {
    try {
      const msg = JSON.parse(line.trim()) as Record<string, unknown>;
      if (msg['ready'] === true && !host.ready) {
        host.ready = true;
        rl.close();
      }
    } catch {
      // Non-JSON lines from the child — ignore.
    }
  });

  child.on('exit', (code, signal) => {
    host.alive = false;
    host.ready = false;
    rl.close();
    onExit?.(host, code, signal);
  });
  return child;
}

/**
 * Kill every child process and resolve once all have exited (or the deadline
 * passes, after which a hard `SIGKILL` is sent).  Idempotent.
 *
 * @param hosts      - The hosts whose children to terminate.
 * @param graceMs    - Grace period before escalating SIGTERM → SIGKILL.
 */
export async function killAll(hosts: Host[], graceMs = 3000): Promise<void> {
  const live = hosts.filter((h) => h.child && h.alive);
  if (live.length === 0) return;

  const exits = live.map(
    (h) =>
      new Promise<void>((resolve) => {
        if (h.child?.exitCode !== null || !h.alive) return resolve();
        h.child.once('exit', () => resolve());
      }),
  );

  for (const h of live) h.child?.kill('SIGTERM');

  const escalation = setTimeout(() => {
    for (const h of live) {
      if (h.alive) h.child?.kill('SIGKILL');
    }
  }, graceMs);
  escalation.unref?.();

  await Promise.all(exits);
  clearTimeout(escalation);
}

// ---------------------------------------------------------------------------
// gRPC proxy — HTTP/2 h2c client sessions to backend gRPC children
// ---------------------------------------------------------------------------

/**
 * HTTP/2 client sessions keyed by `host:port`.  Sessions are lazily created
 * and reused across requests; a dead session is evicted so the next request
 * creates a fresh one.
 */
const _grpcSessions = new Map<string, http2.ClientHttp2Session>();

/**
 * Return a reusable h2c ClientHttp2Session for `127.0.0.1:port`.
 *
 * Sessions are cached so we don't open a new TCP connection for every gRPC
 * frame.  A closed/destroyed session is evicted and a new one is created.
 */
function getGrpcSession(port: number): http2.ClientHttp2Session {
  const key = `127.0.0.1:${port}`;
  let session = _grpcSessions.get(key);
  if (!session || session.closed || session.destroyed) {
    session = http2.connect(`http://127.0.0.1:${port}`);
    session.once('close', () => _grpcSessions.delete(key));
    session.once('error', () => {
      _grpcSessions.delete(key);
      session?.destroy();
    });
    // Idle eviction: a backend that dies without a clean close/error (network
    // hiccup, SIGKILL) would otherwise leave a stale entry until the next
    // request touches it. setTimeout fires after 60s with no activity and
    // closes the session, which triggers the 'close' eviction above.
    session.setTimeout(60_000, () => session?.close());
    // A cached idle session must never hold the event loop open by itself.
    session.unref();
    _grpcSessions.set(key, session);
  }
  return session;
}

/** Close all cached h2c sessions (used during teardown). */
function destroyAllGrpcSessions(): void {
  for (const session of _grpcSessions.values()) {
    try {
      session.destroy();
    } catch {
      /* ignore */
    }
  }
  _grpcSessions.clear();
}

// ---------------------------------------------------------------------------
// HTTP/2 client magic preface (prior-knowledge h2c)
// ---------------------------------------------------------------------------

/**
 * The HTTP/2 client connection preface: every gRPC (h2c) connection begins
 * with exactly these 24 bytes before any frames are sent.
 *
 * RFC 7540 §3.5: `PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n`
 */
const H2_PREFACE = Buffer.from('PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n');

// ---------------------------------------------------------------------------
// Reverse proxy front — combined HTTP/1.1 + HTTP/2 (gRPC)
// ---------------------------------------------------------------------------

/** Headers that must not be forwarded verbatim (hop-by-hop, RFC 7230 §6.1). */
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
]);

/** JSON 503 body for a down/unknown HTTP host (§13.1 `unavailable`). */
function unavailableBody(host: string, reason: string): string {
  return JSON.stringify({
    code: 'internal',
    message: `host '${host}' unavailable: ${reason}`,
    details: { gatewayCode: 'unavailable', host, httpStatus: 503 },
  });
}

/**
 * Build the aggregate `_meta/health` payload (§13.1).
 *
 * ```json
 * { "status": "ok"|"degraded", "hosts": { "<ns>": "ready"|"down", … } }
 * ```
 *
 * `status` is `ok` only when every host is ready; any down host → `degraded`
 * (the front itself is still up — partial availability, never whole-surface
 * down).
 */
export function aggregateHealth(hosts: Host[]): {
  status: 'ok' | 'degraded';
  hosts: Record<string, HostHealthStatus>;
} {
  const out: Record<string, HostHealthStatus> = {};
  let allReady = true;
  for (const h of hosts) {
    const status: HostHealthStatus = h.alive && h.ready ? 'ready' : 'down';
    out[h.namespace] = status;
    if (status !== 'ready') allReady = false;
  }
  return { status: allReady ? 'ok' : 'degraded', hosts: out };
}

/**
 * Build a gRPC UNAVAILABLE (status 14) response for a dead gRPC host.
 *
 * A minimal gRPC response for a unary call that failed before reaching the
 * upstream:
 *   - HTTP/2 status 200 (gRPC always uses HTTP 200)
 *   - `content-type: application/grpc`
 *   - Empty DATA frame
 *   - Trailing HEADERS with `grpc-status: 14` + `grpc-message`
 *
 * Node.js http2 requires `waitForTrailers: true` in `stream.respond()` so that
 * `stream.sendTrailers()` may be called after the `'wantTrailers'` event fires.
 *
 * @param stream - The server-side http2.ServerHttp2Stream to respond on.
 * @param ns     - The namespace (for the error message).
 * @param reason - Human-readable reason string.
 */
function sendGrpcUnavailable(
  stream: http2.ServerHttp2Stream,
  ns: string,
  reason: string,
): void {
  if (stream.destroyed || stream.closed) return;
  try {
    stream.respond(
      { ':status': 200, 'content-type': 'application/grpc' },
      { waitForTrailers: true },
    );
    stream.once('wantTrailers', () => {
      try {
        stream.sendTrailers({
          'grpc-status': '14',
          'grpc-message': `host '${ns}' unavailable: ${reason}`,
        });
      } catch {
        /* ignore */
      }
    });
    stream.end();
  } catch {
    stream.destroy();
  }
}

/**
 * Grpc-relevant trailer header names that may appear in a response HEADERS frame.
 * When a gRPC backend sends trailers in the initial HEADERS frame (with END_STREAM
 * flag set, meaning empty body), these keys must be forwarded as HTTP/2 trailers
 * (not initial headers) to the downstream gRPC client.
 */
const GRPC_TRAILER_KEYS = new Set([
  'grpc-status',
  'grpc-message',
  'grpc-encoding',
]);

/**
 * Proxy a single HTTP/2 stream (a gRPC call) to the backend gRPC child.
 *
 * Protocol notes:
 * - gRPC always uses HTTP/2 status 200; the actual call status is in trailing
 *   headers (`grpc-status`, `grpc-message`).
 * - Node.js requires `waitForTrailers: true` in `stream.respond()` so that
 *   `stream.sendTrailers()` may be called after the `'wantTrailers'` event fires.
 * - When a backend sends trailing metadata in the initial HEADERS frame (i.e. the
 *   response flags include END_STREAM, meaning no body — this happens for error
 *   responses like UNIMPLEMENTED), we extract grpc-* trailer keys and forward them
 *   via `sendTrailers`, not via the initial response headers.
 *
 * @param stream    - The incoming server-side HTTP/2 stream from the client.
 * @param headers   - The request headers from the client.
 * @param backPort  - The loopback port of the gRPC child.
 * @param ns        - Namespace (for error messages).
 */
function proxyGrpcStream(
  stream: http2.ServerHttp2Stream,
  headers: http2.IncomingHttpHeaders,
  backPort: number,
  ns: string,
): void {
  let session: http2.ClientHttp2Session;
  try {
    session = getGrpcSession(backPort);
  } catch (err) {
    sendGrpcUnavailable(stream, ns, `session error: ${err}`);
    return;
  }

  // Forward only meaningful headers; drop pseudo-headers (handled by http2)
  // and hop-by-hop.
  //
  // gRPC-specific: `te: trailers` is a gRPC protocol requirement (see gRPC over
  // HTTP/2 spec §6).  Python grpcio strictly enforces it — it sends RST_STREAM
  // INTERNAL_ERROR (code 2) if the header is absent.  `te` is normally a
  // hop-by-hop header (RFC 7230) and is in HOP_BY_HOP, but for gRPC we MUST
  // forward it (or explicitly set it) so that the backend accepts our request.
  const fwdHeaders: http2.OutgoingHttpHeaders = {
    ':method': headers[':method'] ?? 'POST',
  };
  const pathVal = headers[':path'];
  if (pathVal !== undefined) fwdHeaders[':path'] = pathVal;
  fwdHeaders[':scheme'] = 'http';
  for (const [k, v] of Object.entries(headers)) {
    if (k.startsWith(':')) continue;
    if (HOP_BY_HOP.has(k.toLowerCase())) continue;
    if (v !== undefined) fwdHeaders[k] = v;
  }
  // Always include `te: trailers` for gRPC (required by protocol).
  fwdHeaders['te'] = 'trailers';

  let outStream: http2.ClientHttp2Stream;
  try {
    // endStream: false — the client will send request body (gRPC frames).
    outStream = session.request(fwdHeaders, { endStream: false });
  } catch (err) {
    sendGrpcUnavailable(stream, ns, `upstream request failed: ${err}`);
    return;
  }

  // Pipe request body (gRPC frames) from client → backend.
  // Use data/end rather than pipe so we can guard against destroyed streams.
  stream.on('data', (chunk: Buffer) => {
    if (!outStream.destroyed) outStream.write(chunk);
  });
  stream.on('end', () => {
    if (!outStream.destroyed) outStream.end();
  });

  // Pending trailers accumulated from the backend, sent once wantTrailers fires.
  let pendingTrailers: http2.OutgoingHttpHeaders | null = null;
  // Guard: tracks whether we've already closed the front stream (via the
  // endStreamInHeaders fast-path), so the outStream 'end' handler doesn't
  // call stream.end() a second time.
  let frontStreamEnded = false;

  // Pipe response back: headers + body + trailers → client.
  outStream.once(
    'response',
    (respHeaders: http2.IncomingHttpHeaders, flags: number) => {
      if (stream.destroyed || stream.closed) return;

      // flags & 0x1 = END_STREAM in the HEADERS frame.
      // For zero-body responses (e.g. gRPC UNIMPLEMENTED = status 12), the backend
      // sends grpc-status in the initial HEADERS with END_STREAM set.
      // We must forward those grpc-* fields as HTTP/2 trailers (not initial headers)
      // because gRPC clients (grpcurl) check the trailer block for grpc-status.
      const endStreamInHeaders = (flags & 0x1) !== 0;

      const clientHeaders: http2.OutgoingHttpHeaders = {};
      const trailersFromHeaders: http2.OutgoingHttpHeaders = {};
      for (const [k, v] of Object.entries(respHeaders)) {
        if (k === ':status') {
          clientHeaders[':status'] = v;
          continue;
        }
        if (k.startsWith(':')) continue;
        if (endStreamInHeaders && GRPC_TRAILER_KEYS.has(k)) {
          trailersFromHeaders[k] = v;
        } else {
          clientHeaders[k] = v;
        }
      }
      if (clientHeaders[':status'] === undefined)
        clientHeaders[':status'] = 200;

      if (endStreamInHeaders) {
        // No body: immediately close with trailers.
        // Set the guard BEFORE calling end() so the outStream 'end' handler
        // (which fires on the same or next tick) does not call stream.end() again.
        frontStreamEnded = true;
        pendingTrailers =
          Object.keys(trailersFromHeaders).length > 0
            ? trailersFromHeaders
            : { 'grpc-status': '0' };
        try {
          stream.respond(clientHeaders, { waitForTrailers: true });
          stream.once('wantTrailers', () => {
            try {
              stream.sendTrailers(pendingTrailers ?? {});
            } catch {
              /* ignore */
            }
          });
          stream.end();
        } catch {
          stream.destroy();
          outStream.destroy();
        }
        return;
      }

      // Normal response: initial headers, then data, then trailers via wantTrailers.
      try {
        stream.respond(clientHeaders, { waitForTrailers: true });
      } catch {
        stream.destroy();
        outStream.destroy();
        return;
      }

      // Pipe response DATA frames (backend → client), but don't end the stream yet
      // (we wait for wantTrailers).
      outStream.on('data', (chunk: Buffer) => {
        if (!stream.destroyed) stream.write(chunk);
      });
    },
  );

  // Accumulate backend trailing headers; they will be forwarded in wantTrailers.
  outStream.once('trailers', (trailerHeaders: http2.IncomingHttpHeaders) => {
    const fwdTrailers: http2.OutgoingHttpHeaders = {};
    for (const [k, v] of Object.entries(trailerHeaders)) {
      if (!k.startsWith(':') && v !== undefined) fwdTrailers[k] = v;
    }
    pendingTrailers = fwdTrailers;
  });

  // Backend done sending data → end the front stream (triggers wantTrailers).
  // Guard against double-close: skip if the endStreamInHeaders fast-path already
  // closed the stream (the 'response' handler set frontStreamEnded = true).
  outStream.once('end', () => {
    if (frontStreamEnded) return;
    if (!stream.destroyed && !stream.closed) {
      stream.once('wantTrailers', () => {
        try {
          stream.sendTrailers(pendingTrailers ?? {});
        } catch {
          /* ignore */
        }
      });
      try {
        stream.end();
      } catch {
        /* ignore */
      }
    }
  });

  outStream.once('error', (err: Error) => {
    if (!stream.destroyed)
      sendGrpcUnavailable(stream, ns, `upstream error: ${err}`);
  });

  stream.once('error', () => {
    if (!outStream.destroyed) outStream.destroy();
  });

  stream.once('close', () => {
    if (!outStream.destroyed) outStream.destroy();
  });
}

/**
 * Handle a complete HTTP/1.1 request object on the front, routing by namespace.
 *
 * This is extracted so it can be shared between the plain `http.Server` path
 * and the net.Server fallback path after determining the connection is HTTP/1.1.
 *
 * Forwarding is byte-identical path-preserving (`path: url` below, unchanged)
 * — the front never rewrites the request path. `ns`, the URL's leading
 * segment, is therefore already the CANONICAL kebab namespace segment a real
 * client sends (matching `project(op).http.route`'s first segment); `byNamespaceHttp`
 * MUST be keyed the same way ({@link httpNamespaceSegment}), not by a host's
 * raw namespace string, or this lookup silently misses for any non-kebab-neutral
 * namespace (BUG-APIGEN-CLI-SERVE-FRONT-PROXY-DOUBLE-SEGMENT-001).
 *
 * @param byNamespaceHttp - Hosts keyed by {@link httpNamespaceSegment} of their
 *   raw namespace (the HTTP wire-level convention; NOT the raw string).
 */
function handleHttp1Request(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  byNamespaceHttp: Map<string, Host>,
  allHosts: Host[],
): void {
  const url = req.url ?? '/';
  const ns = namespaceFromUrl(url);

  // Front-owned aggregate health.
  if (ns === '_meta') {
    const pathOnly = url.split('?')[0];
    if (pathOnly === '/_meta/health') {
      const body = JSON.stringify(aggregateHealth(allHosts));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(body);
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        code: 'not_found',
        message: `unknown meta route ${pathOnly}`,
      }),
    );
    return;
  }

  const host = byNamespaceHttp.get(ns);
  if (!host) {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        code: 'not_found',
        message: `no host mounted at /${ns}`,
      }),
    );
    return;
  }

  // gRPC host reached over HTTP/1.1 — indicate it's a gRPC-only endpoint.
  if (host.transport === 'grpc') {
    res.writeHead(426, {
      'content-type': 'application/json',
      upgrade: 'h2c',
    });
    res.end(
      JSON.stringify({
        code: 'invalid_argument',
        message: `host '${ns}' is a gRPC endpoint; use gRPC/HTTP-2 (content-type: application/grpc)`,
      }),
    );
    return;
  }

  // Partial availability (§13.1): a down host fails ONLY its own ops with 503.
  if (!host.alive) {
    res.writeHead(503, { 'content-type': 'application/json' });
    res.end(unavailableBody(ns, 'child process is not running'));
    return;
  }

  // Forward verbatim to the owning child (method, headers, body) and stream
  // the response back.  Strip hop-by-hop headers per RFC 7230.
  const headers: http.OutgoingHttpHeaders = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (!HOP_BY_HOP.has(k.toLowerCase()) && v !== undefined) headers[k] = v;
  }

  const proxyReq = http.request(
    {
      host: '127.0.0.1',
      port: host.port,
      method: req.method,
      path: url,
      headers,
    },
    (proxyRes) => {
      res.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers);
      proxyRes.pipe(res);
    },
  );

  proxyReq.on('error', () => {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    // The child died mid-flight (or refused the connection): 503 for this
    // host only — the rest of the front stays up.
    res.writeHead(503, { 'content-type': 'application/json' });
    res.end(unavailableBody(ns, 'child connection failed'));
  });

  req.pipe(proxyReq);
}

/**
 * Handle a gRPC (HTTP/2) stream on the front, routing by namespace derived
 * from the `:path` pseudo-header (e.g. `/<package>.<Service>/<Method>`,
 * where `package`/`service`/`method` are `@adhd/apigen-engine-naming`'s
 * `project(op).grpc` — apigen-serve-core py-grpc-serve-split; `grpc_server.py`
 * previously computed these inline via an unrelated, divergent scheme,
 * deleted by that split — see `grpc_server.py`'s module docstring).
 *
 * Special case: gRPC reflection requests (`/grpc.reflection.*`) are routed to
 * the first alive gRPC host.  grpcurl (and other tools) use reflection to look up
 * service descriptors before making calls; since our gRPC backends all run the
 * reflection service, routing reflection to the first alive gRPC host is correct.
 *
 * `project(op).grpc.package` always LEADS with the snake_cased namespace
 * segment (`grpcParts.slice(0, -1)`, where `grpcParts[0]` is always
 * `toSnake(op.namespace)` — see `naming.ts`), regardless of how many further
 * path segments follow it — so taking everything before the FIRST dot in the
 * gRPC path still recovers the namespace correctly, independent of the
 * naming reconciliation. Unlike {@link handleHttp1Request}'s HTTP hosts
 * (kebab-cased via {@link httpNamespaceSegment}), the gRPC package's leading
 * segment is snake_cased, not kebab-cased — so `byNamespaceRaw` here is
 * intentionally keyed by the host's raw namespace string, NOT
 * {@link httpNamespaceSegment} (snake_case and the raw namespace coincide
 * for the common single-word-namespace case, e.g. "pkg"/"b", but would
 * diverge for a multi-word namespace).
 *
 * @param byNamespaceRaw - Hosts keyed by their raw (un-kebabed) namespace.
 */
function handleH2Stream(
  stream: http2.ServerHttp2Stream,
  headers: http2.IncomingHttpHeaders,
  byNamespaceRaw: Map<string, Host>,
  allHosts: Host[],
): void {
  // Derive the namespace from the gRPC method path: /<package>.<Service>/<Method>
  // `package`'s leading dotted segment is always the snake_cased namespace
  // (see this function's docstring) — so the part before the first dot in
  // the full path is the namespace, regardless of how many further package
  // segments (file/module path) follow it.
  const grpcPath = (headers[':path'] as string | undefined) ?? '';
  // e.g. "/b.b.B/AddDecimal" → ns = "b" (package "b.b", service "B")
  // e.g. "/grpc.reflection.v1alpha.ServerReflection/ServerReflectionInfo" → ns = "grpc"
  const dotIdx = grpcPath.indexOf('.');
  let ns = '';
  if (dotIdx > 1) {
    // strip leading /
    ns = grpcPath.slice(1, dotIdx);
  } else {
    // Fallback: use first path segment (without the leading /).
    ns = namespaceFromUrl(grpcPath);
  }

  // gRPC reflection service: route to the first alive gRPC host.
  // grpcurl uses reflection to discover service descriptors before calling methods.
  if (ns === 'grpc') {
    const reflHost = allHosts.find((h) => h.transport === 'grpc' && h.alive);
    if (!reflHost) {
      sendGrpcUnavailable(
        stream,
        'grpc',
        'no gRPC host available for reflection',
      );
      return;
    }
    proxyGrpcStream(stream, headers, reflHost.port, 'grpc');
    return;
  }

  const host = byNamespaceRaw.get(ns);
  if (!host) {
    sendGrpcUnavailable(stream, ns, `no host mounted at namespace "${ns}"`);
    return;
  }

  if (!host.alive) {
    sendGrpcUnavailable(stream, ns, 'child process is not running');
    return;
  }

  if (host.transport !== 'grpc') {
    // HTTP host received a gRPC request — shouldn't happen with correct routing.
    sendGrpcUnavailable(stream, ns, `host '${ns}' is not a gRPC host`);
    return;
  }

  proxyGrpcStream(stream, headers, host.port, ns);
}

/**
 * Create the combined front server: HTTP/1.1 proxy + gRPC (HTTP/2) proxy,
 * both on the same TCP port, disambiguated by inspecting the first bytes of
 * each connection.
 *
 * @param hosts    - The resolved, spawned hosts (with live ports).
 * @param frontPort - The TCP port the front should listen on.
 */
export function createFrontServer(hosts: Host[]): http.Server {
  // Two lookup tables, one per wire-level namespace convention (see
  // {@link httpNamespaceSegment} / {@link handleH2Stream}'s docs for why a
  // single raw-keyed map is wrong for HTTP hosts):
  //   - HTTP hosts (api-fastify/py-flask) are addressed by the KEBAB-CASED,
  //     tokenized namespace — the same derivation `@adhd/apigen-engine-naming`'s
  //     `project()` / `_route_for_op()` apply.
  //   - gRPC hosts (py-grpc) are addressed by the RAW namespace verbatim.
  // A host is present in both; only the KEY differs, so this is safe even
  // when both host types are present on the same front.
  const byNamespaceHttp = new Map<string, Host>();
  const byNamespaceRaw = new Map<string, Host>();
  for (const h of hosts) {
    byNamespaceHttp.set(httpNamespaceSegment(h.namespace), h);
    byNamespaceRaw.set(h.namespace, h);
  }

  const hasGrpcHosts = hosts.some((h) => h.transport === 'grpc');

  if (!hasGrpcHosts) {
    // No gRPC hosts — use a plain HTTP/1.1 server (simpler, no peeking needed).
    const server = http.createServer((req, res) => {
      handleHttp1Request(req, res, byNamespaceHttp, hosts);
    });
    const origClose = server.close.bind(server);
    server.close = ((cb?: (err?: Error) => void) => {
      // BUG-APIGEN-CLI-SERVE-SIGKILL-001: Node's `Server.close()` callback
      // only fires once every open connection has ENDED — a single lingering
      // keep-alive client (a plain `fetch()`, a browser tab, our own
      // readiness-check probe) otherwise makes `close()` — and therefore
      // `shutdown()` in `startServe()` below — hang forever, which is why
      // Ctrl-C could never terminate `serve`. `closeAllConnections()` (Node
      // 18.2+) force-destroys every socket, active or idle, so `close()`
      // always resolves promptly.
      server.closeAllConnections();
      return origClose(cb);
    }) as typeof server.close;
    return server;
  }

  // Mixed HTTP/1.1 + gRPC setup: we need to peek the first bytes of each
  // connection to route it to the correct protocol handler.
  //
  // HTTP/2 prior-knowledge (h2c) connections always start with the 24-byte
  // client magic preface.  HTTP/1.1 connections start with a text method.
  // We use a raw net.Server, peek the first bytes, then either:
  //   (a) Hand off to the http2 server's socket (via server.emit('connection'))
  //   (b) Hand off to the http server's socket

  const httpServer = http.createServer((req, res) => {
    handleHttp1Request(req, res, byNamespaceHttp, hosts);
  });

  const h2Server = http2.createServer();
  h2Server.on(
    'stream',
    (stream: http2.ServerHttp2Stream, headers: http2.IncomingHttpHeaders) => {
      handleH2Stream(stream, headers, byNamespaceRaw, hosts);
    },
  );
  h2Server.on('error', () => {
    /* suppress internal http2 errors */
  });

  // BUG-APIGEN-CLI-SERVE-SIGKILL-001: `rawServer`/`h2Server` are a bare
  // `net.Server`/`http2.Server` — neither has http.Server's built-in
  // `closeAllConnections()`, and both close() methods only fire their
  // callback once every open connection/session ends on its own. A single
  // lingering client (a keep-alive HTTP/1.1 socket or a persistent h2c/gRPC
  // session — exactly what this front proxies) otherwise hangs `close()`
  // forever, which hangs `shutdown()` in `startServe()` below, which is why
  // Ctrl-C could never terminate `serve`. Track every accepted socket/session
  // so shutdown can force them closed instead of waiting on the client.
  const rawSockets = new Set<net.Socket>();
  const h2Sessions = new Set<http2.ServerHttp2Session>();
  h2Server.on('session', (session) => {
    h2Sessions.add(session);
    session.once('close', () => h2Sessions.delete(session));
  });

  // The "public" server is actually a raw TCP server that peeks and routes.
  // We return httpServer as the nominal handle (for .listen/.close/address()),
  // but we wire the actual TCP accept logic through the raw net.Server.
  // Strategy: override httpServer to use a custom net.Server that does the peek.
  const rawServer = net.createServer();

  rawServer.on('connection', (socket: net.Socket) => {
    rawSockets.add(socket);
    socket.once('close', () => rawSockets.delete(socket));
    socket.once('error', () => socket.destroy());

    // Peek the first 3 bytes to determine the protocol without consuming them.
    //
    // We use socket.once('readable') + socket.read(3) (paused-mode) rather than
    // socket.once('data') (flowing-mode).  In paused mode, socket.read(3) removes
    // 3 bytes from the JS Readable state buffer (populated by the socket's
    // libuv I/O handle) and socket.unshift(peeked) puts them back.  Both the
    // http2 native parser and the http1 parser re-read from that same JS buffer,
    // so the unshifted bytes are correctly replayed to whichever server takes the
    // socket.
    socket.once('readable', () => {
      const peeked = socket.read(3) as Buffer | null;
      if (!peeked) {
        // EOF or empty read before any data arrived.
        socket.destroy();
        return;
      }

      // HTTP/2 prior-knowledge (h2c) preface starts with `PRI`.
      // HTTP/1.1 method tokens (GET, POST, PUT, DELETE, …) never start with `PRI`.
      const isH2 =
        peeked.length >= 3 && peeked.slice(0, 3).equals(H2_PREFACE.slice(0, 3));

      // Put the peeked bytes back so the server that takes the socket sees a
      // complete, unmodified byte stream starting from byte 0.
      socket.unshift(peeked);

      if (isH2) {
        // HTTP/2 (gRPC) connection — tag the socket so h2Server accepts it as h2
        // (non-TLS sockets have alpnProtocol === undefined, not 'h2') and hand off.
        const s = socket as net.Socket & { alpnProtocol?: string };
        s.alpnProtocol = 'h2';
        h2Server.emit('connection', socket);
      } else {
        // HTTP/1.1 connection — hand off to the http server.
        httpServer.emit('connection', socket);
      }
    });
  });

  rawServer.on('error', (err) => httpServer.emit('error', err));

  // Monkey-patch the httpServer's listen/close/address to delegate to rawServer.
  // This preserves the existing caller interface (server.listen(port, host, cb)).
  const origListen = httpServer.listen.bind(httpServer);
  const origClose = httpServer.close.bind(httpServer);
  const origAddress = httpServer.address.bind(httpServer);

  (httpServer as http.Server & { _rawServer?: net.Server })._rawServer =
    rawServer;

  httpServer.listen = ((...args: Parameters<typeof rawServer.listen>) => {
    return rawServer.listen(...args);
  }) as typeof httpServer.listen;

  httpServer.close = ((cb?: (err?: Error) => void) => {
    h2Server.close();
    // Force-terminate every lingering h2 session and raw socket BEFORE
    // asking rawServer to close, so its callback fires promptly instead of
    // waiting on a client that never disconnects (see the tracking comment
    // above `rawSockets`/`h2Sessions`).
    for (const session of h2Sessions) {
      try {
        session.destroy();
      } catch {
        /* already closed */
      }
    }
    for (const socket of rawSockets) {
      socket.destroy();
    }
    return rawServer.close(cb);
  }) as typeof httpServer.close;

  httpServer.address = () => rawServer.address();

  // Suppress unused reference warnings.
  void origListen;
  void origClose;
  void origAddress;

  return httpServer;
}

// ---------------------------------------------------------------------------
// Command registration
// ---------------------------------------------------------------------------

/**
 * Start the full serve stack: spawn every host, await readiness, then start the
 * front.  Resolves to a teardown function and the listening front server.
 *
 * Exported (not just inlined in the action) so the behavioural test can drive
 * the real stack in-process with bounded waits.
 *
 * @param opts.sources - The `--source` files.
 * @param opts.port    - The front port.
 * @param opts.mounts  - `{ ns → plugin }` overrides.
 * @param opts.cliPath - The CLI entry to spawn children with (defaults to self).
 * @param opts.log     - Optional logger sink (defaults to console.error).
 */
export async function startServe(opts: {
  sources: string[];
  port: number;
  mounts?: Record<string, string>;
  cliPath?: string;
  log?: (msg: string) => void;
  // BUG-APIGEN-CLI-SERVE-SIGKILL-001: `startServe()` spawns host children
  // well before it resolves (python provisioning, per-host readiness waits,
  // front listen()). Without a way to see `hosts` before that point, a
  // caller can only install signal handlers AFTER `await startServe(...)`
  // returns — leaving a window where a signal arriving mid-startup hits
  // Node's default disposition (immediate termination, no handler yet
  // registered) and orphans whatever host children had already spawned.
  // Invoked as soon as the (mutable, in-place-updated) `hosts` array exists,
  // so a caller can register handlers that can kill in-flight hosts even
  // before `shutdown()` exists.
  onHostsCreated?: (hosts: Host[]) => void;
  // Override the per-host readiness budget (ms) passed to `waitForReady`/
  // `waitForGrpcReady` for every host in this `startServe()` call. Falls
  // back to `APIGEN_SERVE_READY_TIMEOUT_MS` and then the 15 s production
  // default (see `resolveReadyTimeoutMs`) when omitted — omitting this is a
  // no-op with respect to production behavior. Intended for callers (e.g.
  // LIVE tests under heavy parallel load) that need a wider bounded budget
  // without touching this file or process-wide env state.
  readyTimeoutMs?: number;
}): Promise<{
  hosts: Host[];
  front: http.Server;
  shutdown: () => Promise<void>;
}> {
  const log = opts.log ?? ((m: string) => process.stderr.write(`${m}\n`));
  const cliPath = opts.cliPath ?? selfCliPath();
  const hosts = resolveHosts(opts.sources, opts.mounts ?? {});
  opts.onHostsCreated?.(hosts);

  // Pre-provision the managed Python interpreter BEFORE spawning any Python
  // host: a first-time venv bootstrap (pip install of apigen-python[grpc])
  // takes longer than the per-host ready timeout, so doing it here keeps that
  // budget for actual server startup. Children are pinned to the provisioned
  // interpreter via APIGEN_PYTHON so they skip resolution entirely.
  //
  // APIGEN_PYTHON set by the USER is an override we respect verbatim. One set
  // by a PREVIOUS startServe in this process (tracked via _managedPython) must
  // NOT short-circuit provisioning — a later serve may need more extras (a
  // flask-only serve provisions none; a grpc serve then needs 'grpc'), and
  // ensurePythonEnv unions extras into the same interpreter path.
  const pyPlugins = new Set(['py-flask', 'py-grpc']);
  const pyOverride = process.env['APIGEN_PYTHON'];
  const userOverrode =
    pyOverride !== undefined && pyOverride !== _managedPython;
  if (hosts.some((h) => pyPlugins.has(h.plugin)) && !userOverrode) {
    const needsGrpc = hosts.some((h) => h.plugin === 'py-grpc');
    log(`[serve] provisioning python env${needsGrpc ? ' (grpc)' : ''}…`);
    delete process.env['APIGEN_PYTHON']; // let ensurePythonEnv manage the venv
    const pyenv = ensurePythonEnv({ extras: needsGrpc ? ['grpc'] : [] });
    _managedPython = pyenv.python;
    process.env['APIGEN_PYTHON'] = pyenv.python;
    log(`[serve] python: ${pyenv.python}`);
  }

  // Assign a free port to each host, then spawn.
  for (const h of hosts) {
    h.port = await findFreePort();
    spawnHost(h, cliPath, (host, code, signal) => {
      log(
        `[serve] host "${host.namespace}" (${host.plugin}) exited ` +
          `code=${code} signal=${signal} — /${host.namespace}/* now unavailable`,
      );
    });
    log(
      `[serve] spawned "${h.namespace}" (${h.plugin}/${h.transport}) → :${h.port}  [${h.source}]`,
    );
  }

  // Await readiness for every host in parallel. `readyTimeoutMs` resolves
  // opts.readyTimeoutMs → APIGEN_SERVE_READY_TIMEOUT_MS → the unchanged 15 s
  // production default (see `resolveReadyTimeoutMs`).
  const readyTimeoutMs = resolveReadyTimeoutMs(opts.readyTimeoutMs);
  await Promise.all(
    hosts.map((h) =>
      waitForReady(h, readyTimeoutMs).then(() =>
        log(
          `[serve] host "${h.namespace}" ready on :${h.port} (${h.transport})`,
        ),
      ),
    ),
  );

  const front = createFrontServer(hosts);
  await new Promise<void>((resolve, reject) => {
    front.once('error', reject);
    front.listen(opts.port, '127.0.0.1', resolve);
  });
  log(`[serve] front listening on :${opts.port}`);
  for (const h of hosts) {
    log(
      `[serve]   /${h.namespace}/* → :${h.port} (${h.plugin}/${h.transport})`,
    );
  }

  let torn = false;
  const shutdown = async (): Promise<void> => {
    if (torn) return;
    torn = true;
    log('[serve] shutting down — killing children…');
    destroyAllGrpcSessions();

    // BUG-APIGEN-CLI-SERVE-SIGKILL-001: `killAll(hosts)` used to run only
    // AFTER `front.close()` resolved. If closing the front ever hung (it
    // could, before the socket-tracking fix above — and a future regression
    // could reintroduce that), every host child stayed alive the whole time,
    // and if something eventually gave up and SIGKILLed this process, none
    // of them were ever told to die: pure orphans. Close the front and kill
    // every host CONCURRENTLY, and cap the whole thing with a hard deadline
    // so a stuck close can never again starve child cleanup — belt-and-
    // suspenders on top of the close() fix, not a substitute for it.
    const closeFront = new Promise<void>((resolve) =>
      front.close(() => resolve()),
    );
    let deadlineTimer: NodeJS.Timeout | undefined;
    const deadline = new Promise<void>((resolve) => {
      deadlineTimer = setTimeout(resolve, 5000);
      deadlineTimer.unref?.();
    });
    await Promise.race([Promise.all([closeFront, killAll(hosts)]), deadline]);
    if (deadlineTimer) clearTimeout(deadlineTimer);

    // Last-resort sweep: if the deadline won the race, force down anything
    // still alive so nothing outlives this process.
    for (const h of hosts) {
      if (h.alive) h.child?.kill('SIGKILL');
    }
    log('[serve] all children terminated');
  };

  return { hosts, front, shutdown };
}

/** Register the `serve` command on the program. */
export function registerServeCommand(program: Command): void {
  program
    .command('serve')
    .description('Mount many sources/languages behind one HTTP/gRPC front')
    .requiredOption(
      '--source <path>',
      'Source file to mount (repeatable; .ts → api-fastify, .py → py-flask, .java → java-javalin)',
      (val: string, prev: string[]) => [...prev, val],
      [] as string[],
    )
    .requiredOption('--port <port>', 'Front HTTP/gRPC port', (v) =>
      Number.parseInt(v, 10),
    )
    .option(
      '--mount <ns=plugin>',
      'Pin a namespace to an explicit plugin (repeatable; use py-grpc for gRPC)',
      (val: string, prev: string[]) => [...prev, val],
      [] as string[],
    )
    .action(
      async (opts: { source: string[]; port: number; mount: string[] }) => {
        // A closed stderr must not end `serve`: its log lines are dropped.
        process.stderr.on('error', () => undefined);

        const mounts = parseMounts(opts.mount);

        // BUG-APIGEN-CLI-SERVE-SIGKILL-001: register signal handlers BEFORE
        // `startServe()` resolves, not after. `startServe()` spawns host
        // children early (python provisioning, per-host readiness waits,
        // front listen() can all take real time) — a signal that arrived
        // during that window used to have NO handler registered yet, hit
        // Node's default disposition (immediate termination), and orphaned
        // whatever host children had already spawned. `hostsRef`/`frontRef`
        // are populated as soon as they exist (via `onHostsCreated` and the
        // resolved result respectively) so `onSignal` can always reach
        // whatever has been created so far, no matter when it fires.
        const state: {
          hosts: Host[];
          front?: http.Server;
          shutdown?: () => Promise<void>;
        } = { hosts: [] };
        let shuttingDown = false;

        const teardown = async (): Promise<void> => {
          if (state.shutdown) {
            await state.shutdown();
            return;
          }
          // Signal fired before `startServe()` finished — no `shutdown`
          // closure exists yet. Kill whatever has already spawned directly.
          if (state.front) {
            const front = state.front;
            await new Promise<void>((resolve) => front.close(() => resolve()));
          }
          await killAll(state.hosts);
        };

        const onSignal = (sig: string) => {
          if (shuttingDown) return;
          shuttingDown = true;
          process.stderr.write(`\n[serve] received ${sig}\n`);
          // Absolute last resort: `teardown()`/`shutdown()` already bound
          // themselves internally, but this catches any future regression
          // that makes the returned promise never settle — Ctrl-C (or a
          // closed terminal's SIGHUP) must never be able to hang this process.
          const forceExit = setTimeout(() => {
            process.stderr.write(
              '[serve] shutdown exceeded deadline — forcing exit\n',
            );
            process.exit(1);
          }, 8000);
          forceExit.unref?.();
          teardown()
            .then(() => process.exit(0))
            .catch((err) => {
              process.stderr.write(`[serve] shutdown error: ${err}\n`);
              process.exit(1);
            });
        };
        process.on('SIGINT', () => onSignal('SIGINT'));
        process.on('SIGTERM', () => onSignal('SIGTERM'));
        // A closed terminal sends SIGHUP to the foreground process group;
        // without a handler Node's default disposition terminates this
        // process immediately — before `shutdown()` ever runs — which is
        // exactly how host children were left orphaned (BUG-APIGEN-CLI-
        // SERVE-SIGKILL-001). Route it through the same graceful, bounded path.
        process.on('SIGHUP', () => onSignal('SIGHUP'));
        process.on('uncaughtException', (err) => {
          onSignal('SIGTERM');
          setImmediate(() => {
            throw err;
          });
        });
        process.on('unhandledRejection', (reason) => {
          onSignal('SIGTERM');
          setImmediate(() => {
            throw reason;
          });
        });

        const { hosts, front, shutdown } = await startServe({
          sources: opts.source,
          port: opts.port,
          mounts,
          onHostsCreated: (h) => {
            state.hosts = h;
          },
        });
        state.hosts = hosts;
        state.front = front;
        state.shutdown = shutdown;
        // If a signal already fired while we were still starting up, don't
        // leave the now-fully-started server running — tear it down now.
        if (shuttingDown) {
          await shutdown();
        }
        // Keep the process alive; the front server's open handle does this.
      },
    );
}
