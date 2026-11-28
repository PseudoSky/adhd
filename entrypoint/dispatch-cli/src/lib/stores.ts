/**
 * stores.ts — which stores a dispatch-cli command touches (backlog 3b715df2).
 *
 * Production stores are the default: a developer driving agent-mcp from a
 * session works against their real agents, backlog and memory, so nothing here
 * changes what an existing command does. What was missing is (a) an opt-in way
 * to keep every store untouched (`--sandbox [dir]`) and (b) a printed statement
 * of the stores a command is about to write to.
 *
 * There is deliberately NO environment variable for the mode: an exported
 * variable that silently flips every later command between production and
 * sandbox stores is a mode toggle (ADR-0001 D3), and a user could believe they
 * are on one set of stores while writing to the other. The banner is the
 * visible signal; the flag is typed and per command.
 *
 * Sandbox isolation is explicit env passed to the spawned agent-mcp child
 * (which overrides every `.env` layer there) plus a different MCP server list.
 * HOME is never relocated: agent-mcp loads provider secrets from
 * `~/.adhd/.env`, claudecli keeps OAuth under `~/.claude`, and npx uses
 * `~/.npm`. A fake HOME is a test-lane device only (ADR-0009 D3).
 */
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';

import { defaultDispatchMcpServers } from './core.js';

/** The env var agent-mcp reads for its operational (agents) store. */
export const AGENT_STORE_ENV = 'ADHD_AGENT_DATABASE_PATH';
/** The one working knob for the shared agent registry store (agent-core-env has no canonical field yet). */
export const AGENT_REGISTRY_ENV = 'ADHD_AGENT_REGISTRY_DB_PATH';
/** Legacy registry-path names agent-core-env still honours, in its precedence order. */
const AGENT_REGISTRY_LEGACY_ENVS = ['REGISTRY_DATABASE_PATH', 'DATABASE_PATH'] as const;

export type StoreMode = 'production' | 'sandbox';

/** Options of `--sandbox [dir]` (and `--memory <url>`). */
export interface SandboxOptions {
  /** Absolute directory holding every sandbox store. */
  dir: string;
  /** Memory MCP endpoint to attach. Absent ⇒ the memory server is omitted. */
  memoryUrl?: string;
}

/** A resolved store path and the layer that supplied it. */
export interface ResolvedStorePath {
  path: string;
  source: string;
}

/** Everything a command needs to launch agent-mcp against one set of stores. */
export interface ResolvedStores {
  mode: StoreMode;
  /**
   * Explicit env for the spawned agent-mcp child. EMPTY in production: the
   * child inherits process.env unchanged, exactly as before sandboxes existed.
   */
  childEnv: Record<string, string>;
  /** The `mcpServers` stored on every dispatch-created or imported agent. */
  mcpServers: Record<string, Record<string, unknown>>;
  /** Where `calibrate` writes its measurement. */
  calibrationPath: string;
  agentStore: ResolvedStorePath;
  registryStore: ResolvedStorePath;
  /** The backlog MCP server's namespace (`production` when no `--namespace` is passed). */
  backlogNamespace: string;
}

export interface ResolveStoresOptions {
  /** Opt-in sandbox. Absent ⇒ production stores, env passthrough unchanged. */
  sandbox?: SandboxOptions;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}

/**
 * Reads one `KEY=value` from a dotenv file. A missing file is `undefined`; any
 * other read failure is reported on stderr and read as absent, so the banner
 * still prints. Relative values anchor to the file's own directory, the way
 * agent-mcp's own loader does.
 */
function readDotenvValue(file: string, key: string): string | undefined {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      process.stderr.write(`dispatch-cli: could not read ${file} to resolve ${key}: ${(err as Error).message}\n`);
    }
    return undefined;
  }
  let found: string | undefined;
  for (const line of text.split('\n')) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (m?.[1] !== key) continue;
    found = (m[2] as string).replace(/^(['"])(.*)\1$/, '$2');
  }
  if (found === undefined || found === '') return undefined;
  return isAbsolute(found) ? found : resolve(dirname(file), found);
}

function resolveProductionAgentStore(env: NodeJS.ProcessEnv, home: string): ResolvedStorePath {
  const fromEnv = env[AGENT_STORE_ENV];
  if (fromEnv) return { path: fromEnv, source: `env ${AGENT_STORE_ENV}` };
  const homeEnvFile = join(home, '.adhd', '.env');
  const fromHomeFile = readDotenvValue(homeEnvFile, AGENT_STORE_ENV);
  if (fromHomeFile) return { path: fromHomeFile, source: `${homeEnvFile}` };
  return { path: join(home, '.adhd', 'agent-mcp', 'production', 'data', 'agents.db'), source: 'default' };
}

function resolveProductionRegistryStore(env: NodeJS.ProcessEnv, home: string): ResolvedStorePath {
  for (const name of [AGENT_REGISTRY_ENV, ...AGENT_REGISTRY_LEGACY_ENVS]) {
    const v = env[name];
    if (v) return { path: v, source: `env ${name}` };
  }
  return {
    path: join(home, '.adhd', 'agent-registry', 'production', 'data', 'registry.db'),
    source: 'default',
  };
}

/**
 * Resolves the stores one command launches against. No `sandbox` ⇒ production:
 * an EMPTY `childEnv` (process.env passes through untouched) and the stock
 * `defaultDispatchMcpServers`. With `sandbox` ⇒ the agents and registry stores
 * and the calibration file live under `sandbox.dir`, the backlog server gets
 * `--namespace sandbox`, and the memory server is omitted unless a URL is given.
 * Creates `sandbox.dir`.
 */
export function resolveStores(opts: ResolveStoresOptions = {}): ResolvedStores {
  const env = opts.env ?? process.env;
  const home = opts.homeDir ?? homedir();
  const baseServers = defaultDispatchMcpServers(env);

  if (!opts.sandbox) {
    return {
      mode: 'production',
      childEnv: {},
      mcpServers: baseServers,
      calibrationPath: join(home, '.adhd', 'dispatch-calibration.json'),
      agentStore: resolveProductionAgentStore(env, home),
      registryStore: resolveProductionRegistryStore(env, home),
      backlogNamespace: 'production',
    };
  }

  const { dir, memoryUrl } = opts.sandbox;
  mkdirSync(dir, { recursive: true });
  const agentsDb = join(dir, 'agents.db');
  const registryDb = join(dir, 'registry.db');
  const backlog = baseServers['backlog'] as { args?: string[] } & Record<string, unknown>;
  return {
    mode: 'sandbox',
    childEnv: { [AGENT_STORE_ENV]: agentsDb, [AGENT_REGISTRY_ENV]: registryDb },
    mcpServers: {
      ...(memoryUrl !== undefined ? { 'memory-server': { transport: 'sse', url: memoryUrl } } : {}),
      backlog: { ...backlog, args: [...(backlog.args ?? []), '--namespace', 'sandbox'] },
    },
    calibrationPath: join(dir, 'dispatch-calibration.json'),
    agentStore: { path: agentsDb, source: `--sandbox ${dir}` },
    registryStore: { path: registryDb, source: `--sandbox ${dir}` },
    backlogNamespace: 'sandbox',
  };
}

/** Compact one-line description of an MCP server entry for the banner. */
function describeServer(server: Record<string, unknown>): string {
  if (server['transport'] === 'sse' || typeof server['url'] === 'string') return String(server['url']);
  const args = Array.isArray(server['args']) ? (server['args'] as unknown[]).map(String) : [];
  return [String(server['command'] ?? ''), ...args].join(' ').trim();
}

/**
 * The text a command prints (to stderr) before its first write: every resolved
 * store path, the backlog namespace and every MCP endpoint, labelled
 * `production` or `sandbox`.
 */
export function formatStoreBanner(stores: ResolvedStores): string {
  const lines = [
    `dispatch-cli stores [${stores.mode}]`,
    `  agent store:     ${stores.agentStore.path} (${stores.agentStore.source})`,
    `  agent registry:  ${stores.registryStore.path} (${stores.registryStore.source})`,
    `  calibration:     ${stores.calibrationPath}`,
    `  backlog:         namespace ${stores.backlogNamespace}`,
  ];
  const entries = Object.entries(stores.mcpServers);
  for (const [name, server] of entries) {
    lines.push(`  mcp ${name}: ${describeServer(server)}`);
  }
  if (!('memory-server' in stores.mcpServers)) {
    lines.push('  mcp memory-server: none (sandbox; pass --memory <url> to attach one)');
  }
  lines.push('  (agent-mcp logs the store it actually opened, as store=<path>, on its own stderr)');
  return `${lines.join('\n')}\n`;
}

/** Writes {@link formatStoreBanner} to stderr (stdout carries the CLI's JSON payload). */
export function printStoreBanner(
  stores: ResolvedStores,
  write: (text: string) => void = (t) => void process.stderr.write(t)
): void {
  write(formatStoreBanner(stores));
}

/**
 * The directory of a parsed `--sandbox [dir]` flag: a bare `--sandbox` mints a
 * fresh temp directory (the banner names it), a value is taken as given
 * (resolved to absolute), and no flag is `undefined` — the production default.
 */
export function sandboxDirFromFlag(flag: string | boolean | undefined): string | undefined {
  if (flag === undefined || flag === false) return undefined;
  return flag === true ? mkdtempSync(join(tmpdir(), 'dispatch-cli-sandbox-')) : resolve(flag);
}

/**
 * The stores for an api call's `sandbox` / `memory` arguments. No `sandbox` ⇒
 * production. `memory` without `sandbox` is refused: production already has its
 * memory endpoint (`ADHD_DISPATCH_MEMORY_MCP_URL`), and silently ignoring the
 * argument would hide which endpoint is in use.
 */
export function resolveStoresFromArgs(
  sandbox?: string,
  memory?: string,
  base: Omit<ResolveStoresOptions, 'sandbox'> = {}
): ResolvedStores {
  if (sandbox === undefined || sandbox === '') {
    if (memory !== undefined) {
      throw new Error('--memory only applies with --sandbox: production stores use ADHD_DISPATCH_MEMORY_MCP_URL');
    }
    return resolveStores(base);
  }
  return resolveStores({
    ...base,
    sandbox: { dir: resolve(sandbox), ...(memory !== undefined ? { memoryUrl: memory } : {}) },
  });
}
