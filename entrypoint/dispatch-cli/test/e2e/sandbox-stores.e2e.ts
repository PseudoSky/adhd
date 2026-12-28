/**
 * sandbox-stores.e2e.ts — backlog 3b715df2 AC2 + AC4, spawned end to end.
 *
 * `agents import` is the shipped command that writes to the agent-mcp stores
 * today (the interactive `session` command is a later slice), so it carries the
 * proof: under a FAKE HOME (ADR-0009 D3) a real CLI process drives a real,
 * built agent-mcp child.
 *
 *  - AC2: the banner reaches stderr before the first write, labelled with the mode.
 *  - AC4: with `--sandbox`, the production agents.db, registry.db and backlog
 *    store under the fake HOME keep their mtime and size (absent stays absent)
 *    and a listener on the memory endpoint sees no connection. Negative control:
 *    the same script WITHOUT `--sandbox` trips the sentinel.
 *
 * guards: a --sandbox run writes to the production stores or connects to the memory endpoint, or writes before printing the store banner
 * tier: P
 * gap: This cannot be observed at tier S because the writes are made by a real CLI process and the agent-mcp child it spawns, each resolving its stores from its own environment.
 * cites: backlog 3b715df2 AC2, AC4
 */
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:net';
import { join, relative } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  AGENT_MCP_DIST,
  assertAgentMcpBuilt,
  buildChildEnv,
  cleanupScratch,
  FALLBACK_CLI_PATH,
  mkFakeHome,
  mkScratch,
  TSCONFIG_BASE,
} from '../helpers/agent-mcp-registry.js';

let memoryServer: Server;
let memoryPort = 0;
let memoryConnections = 0;

beforeAll(async () => {
  assertAgentMcpBuilt();
  memoryServer = createServer((socket) => {
    memoryConnections++;
    socket.destroy();
  });
  await new Promise<void>((resolveListening) =>
    memoryServer.listen(0, '127.0.0.1', resolveListening),
  );
  const addr = memoryServer.address();
  memoryPort = typeof addr === 'object' && addr ? addr.port : 0;
});
afterAll(async () => {
  await new Promise<void>((resolveClosed) =>
    memoryServer.close(() => resolveClosed()),
  );
  cleanupScratch();
});

interface Sentinel {
  [relPath: string]: string;
}

/** Telemetry directories agent-mcp writes under its production root whatever store it opened. */
const TELEMETRY_DIRS = new Set(['logs', 'temp']);

/**
 * Every STORE file under `<home>/.adhd` (agents.db, registry.db, the backlog
 * store, their -wal/-shm siblings) as `relpath -> size:mtimeMs`; an absent store
 * is simply not listed. Telemetry (`logs/`, `temp/`) is not a store and is skipped.
 */
function snapshotHome(home: string): Sentinel {
  const out: Sentinel = {};
  const walk = (dir: string): void => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!TELEMETRY_DIRS.has(entry.name)) walk(full);
      } else {
        const st = statSync(full);
        out[relative(home, full)] = `${st.size}:${st.mtimeMs}`;
      }
    }
  };
  walk(join(home, '.adhd'));
  return out;
}

interface Run {
  scratch: string;
  home: string;
  personaDir: string;
}

function setup(name: string): Run {
  const scratch = mkScratch(name);
  const home = mkFakeHome(scratch);
  const personaDir = join(scratch, 'personas');
  mkdirSync(personaDir, { recursive: true });
  writeFileSync(
    join(personaDir, 'sandbox-persona.md'),
    '---\nname: sandbox-persona\ndescription: "A persona"\n---\n\nYou are a sandbox persona.\n',
    'utf8',
  );
  return { scratch, home, personaDir };
}

function runImport(run: Run, extraArgs: string[]) {
  const env = buildChildEnv({
    HOME: run.home,
    ADHD_AGENT_SSE_ENABLED: 'false',
    ADHD_AGENT_TRANSPORT: 'stdio',
    ADHD_AGENT_MCP_COMMAND: process.execPath,
    ADHD_AGENT_MCP_ARGS: AGENT_MCP_DIST,
    ADHD_DISPATCH_MEMORY_MCP_URL: `http://127.0.0.1:${memoryPort}/sse`,
  });
  const res = spawnSync(
    'npx',
    [
      'tsx',
      '--tsconfig',
      TSCONFIG_BASE,
      FALLBACK_CLI_PATH,
      'agents',
      'import',
      run.personaDir,
      ...extraArgs,
    ],
    { cwd: run.scratch, env, encoding: 'utf8', timeout: 90_000 },
  );
  expect(res.error, String(res.error)).toBeUndefined();
  return res;
}

describe('3b715df2 AC4 the sentinel: --sandbox leaves the production stores and the memory endpoint alone', () => {
  it('3b715df2 AC4: with --sandbox nothing under the fake HOME changes and the memory endpoint receives no connection', () => {
    const run = setup('sandbox-on');
    const sandboxDir = join(run.scratch, 'sandbox');
    const before = snapshotHome(run.home);
    const connectionsBefore = memoryConnections;

    const res = runImport(run, ['--sandbox', sandboxDir]);
    expect(res.status, `stderr:\n${res.stderr}\nstdout:\n${res.stdout}`).toBe(
      0,
    );
    expect(JSON.parse(res.stdout.trim()).created).toEqual(['sandbox-persona']);

    expect(snapshotHome(run.home)).toEqual(before);
    expect(memoryConnections).toBe(connectionsBefore);
    // The sandbox, not the fake HOME, took the write.
    expect(existsSync(join(sandboxDir, 'agents.db'))).toBe(true);
  }, 120_000);

  it('3b715df2 AC4 negative control: the same script WITHOUT --sandbox trips the sentinel', () => {
    const run = setup('sandbox-off');
    const before = snapshotHome(run.home);

    const res = runImport(run, []);
    expect(res.status, `stderr:\n${res.stderr}\nstdout:\n${res.stdout}`).toBe(
      0,
    );

    const after = snapshotHome(run.home);
    expect(after).not.toEqual(before);
    expect(Object.keys(after).some((p) => p.endsWith('agents.db'))).toBe(true);
  }, 120_000);
});

describe('3b715df2 AC2 the banner reaches stderr before the first write', () => {
  it('3b715df2 AC2: --sandbox prints a sandbox banner naming the stores, namespace and (absent) memory endpoint', () => {
    const run = setup('banner-sandbox');
    const sandboxDir = join(run.scratch, 'sandbox');
    const res = runImport(run, ['--sandbox', sandboxDir]);
    expect(res.status, `stderr:\n${res.stderr}`).toBe(0);
    expect(res.stderr).toContain('dispatch-cli stores [sandbox]');
    expect(res.stderr).toContain(join(sandboxDir, 'agents.db'));
    expect(res.stderr).toContain(join(sandboxDir, 'registry.db'));
    expect(res.stderr).toContain('namespace sandbox');
    expect(res.stderr).toContain('mcp memory-server: none');
    expect(res.stdout).not.toContain('dispatch-cli stores');
  }, 120_000);

  it('3b715df2 AC2: with no flag the banner says production and names the production stores and memory endpoint', () => {
    const run = setup('banner-production');
    const res = runImport(run, []);
    expect(res.status, `stderr:\n${res.stderr}`).toBe(0);
    expect(res.stderr).toContain('dispatch-cli stores [production]');
    expect(res.stderr).toContain(
      join(run.home, '.adhd', 'agent-mcp', 'production', 'data', 'agents.db'),
    );
    expect(res.stderr).toContain('namespace production');
    expect(res.stderr).toContain(`http://127.0.0.1:${memoryPort}/sse`);
  }, 120_000);
});
