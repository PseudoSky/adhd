/**
 * sandbox-stores.spec.ts — backlog 3b715df2 AC1/AC3 (+ the unit halves of AC2/AC5).
 *
 * Production stores are the default and stay byte-for-byte what they were; the
 * opt-in `--sandbox [dir]` moves the agents and registry stores under a
 * directory, namespaces backlog as `sandbox`, and omits the memory server. All
 * assertions are on the RESOLVED LAUNCH CONFIG handed to `AgentMcpRunner`, so no
 * child is spawned.
 *
 * guards: the default store config changes, or --sandbox leaves a store pointing at production
 * tier: S
 * cites: backlog 3b715df2 AC1, AC3
 */
import { afterAll, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  defaultDispatchMcpServers,
  resolveProductionRunnerConfig,
} from '../../src/lib/core.js';
import {
  AGENT_REGISTRY_ENV,
  AGENT_STORE_ENV,
  formatStoreBanner,
  resolveStores,
  resolveStoresFromArgs,
  sandboxDirFromFlag,
} from '../../src/lib/stores.js';

const TMP_ROOT = path.join(
  process.cwd(),
  'tmp',
  'dispatch-cli',
  'sandbox-stores-spec',
);
fs.rmSync(TMP_ROOT, { recursive: true, force: true });
fs.mkdirSync(TMP_ROOT, { recursive: true });
afterAll(() => {
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

let caseN = 0;
const mkDir = (name: string): string => {
  const d = path.join(TMP_ROOT, `${name}-${caseN++}`);
  fs.mkdirSync(d, { recursive: true });
  return d;
};

// A resolvable backlog entry so `defaultDispatchMcpServers` never depends on a build.
const ENV: NodeJS.ProcessEnv = {
  ADHD_DISPATCH_BACKLOG_MCP_ENTRY: '/opt/backlog/dist/index.js',
};

describe('3b715df2 AC1 production stores are the default, unchanged', () => {
  it('3b715df2 AC1: with no sandbox the child env is EMPTY (process.env passes through) and the servers are the stock defaults', () => {
    const home = mkDir('home');
    const stores = resolveStores({ env: ENV, homeDir: home });
    expect(stores.mode).toBe('production');
    expect(stores.childEnv).toEqual({});
    expect(stores.mcpServers).toEqual(defaultDispatchMcpServers(ENV));
    expect(stores.backlogNamespace).toBe('production');
    expect(stores.calibrationPath).toBe(
      path.join(home, '.adhd', 'dispatch-calibration.json'),
    );
  });

  it('3b715df2 AC1: the production runner config sets no env and stores the stock servers, with or without resolved stores', () => {
    const stock = resolveProductionRunnerConfig(ENV);
    expect(stock.env).toBeUndefined();
    expect(stock.defaultMcpServers).toEqual(defaultDispatchMcpServers(ENV));
    const backlogArgs = (
      stock.defaultMcpServers?.['backlog'] as { args: string[] }
    ).args;
    expect(backlogArgs).not.toContain('--namespace');
    expect(Object.keys(stock.defaultMcpServers ?? {}).sort()).toEqual([
      'backlog',
      'memory-server',
    ]);

    const viaStores = resolveProductionRunnerConfig(ENV, {
      stores: resolveStores({ env: ENV, homeDir: mkDir('home') }),
    });
    expect(viaStores.env).toBeUndefined();
    expect(viaStores.defaultMcpServers).toEqual(stock.defaultMcpServers);
  });

  it('3b715df2 AC1: the memory endpoint still follows ADHD_DISPATCH_MEMORY_MCP_URL in production', () => {
    const env = {
      ...ENV,
      ADHD_DISPATCH_MEMORY_MCP_URL: 'http://127.0.0.1:4001/sse',
    };
    expect(
      resolveStores({ env, homeDir: mkDir('home') }).mcpServers[
        'memory-server'
      ],
    ).toEqual({
      transport: 'sse',
      url: 'http://127.0.0.1:4001/sse',
    });
  });
});

describe('3b715df2 AC3 --sandbox <dir> resolves the isolated launch config', () => {
  it('3b715df2 AC3: agents and registry stores move under the sandbox dir, as explicit child env', () => {
    const dir = mkDir('sandbox');
    const stores = resolveStores({
      env: ENV,
      homeDir: mkDir('home'),
      sandbox: { dir },
    });
    expect(stores.mode).toBe('sandbox');
    expect(stores.childEnv).toEqual({
      [AGENT_STORE_ENV]: path.join(dir, 'agents.db'),
      [AGENT_REGISTRY_ENV]: path.join(dir, 'registry.db'),
    });
    expect(stores.calibrationPath).toBe(
      path.join(dir, 'dispatch-calibration.json'),
    );
    expect(stores.backlogNamespace).toBe('sandbox');
  });

  it('3b715df2 AC3: backlog gains --namespace sandbox and the memory server is omitted', () => {
    const stores = resolveStores({
      env: ENV,
      homeDir: mkDir('home'),
      sandbox: { dir: mkDir('sandbox') },
    });
    expect(Object.keys(stores.mcpServers)).toEqual(['backlog']);
    const backlog = stores.mcpServers['backlog'] as { args: string[] };
    expect(backlog.args).toEqual([
      '/opt/backlog/dist/index.js',
      'serve',
      '--transport',
      'mcp',
      '--namespace',
      'sandbox',
    ]);
  });

  it('3b715df2 AC3: --memory <url> attaches exactly that memory endpoint', () => {
    const stores = resolveStores({
      env: ENV,
      homeDir: mkDir('home'),
      sandbox: {
        dir: mkDir('sandbox'),
        memoryUrl: 'http://127.0.0.1:4555/sse',
      },
    });
    expect(stores.mcpServers['memory-server']).toEqual({
      transport: 'sse',
      url: 'http://127.0.0.1:4555/sse',
    });
  });

  it('3b715df2 AC3: the runner config carries the sandbox env and servers; a caller env override still wins', () => {
    const stores = resolveStores({
      env: ENV,
      homeDir: mkDir('home'),
      sandbox: { dir: mkDir('sandbox') },
    });
    const config = resolveProductionRunnerConfig(ENV, { stores });
    expect(config.env).toEqual(stores.childEnv);
    expect(config.defaultMcpServers).toEqual(stores.mcpServers);

    const overridden = resolveProductionRunnerConfig(ENV, {
      stores,
      env: { [AGENT_STORE_ENV]: '/x/own.db' },
    });
    expect(overridden.env?.[AGENT_STORE_ENV]).toBe('/x/own.db');
    expect(overridden.env?.[AGENT_REGISTRY_ENV]).toBe(
      stores.childEnv[AGENT_REGISTRY_ENV],
    );
  });

  it('3b715df2 AC5: the sandbox never relocates HOME or any XDG dir (provider secrets live in ~/.adhd/.env)', () => {
    const stores = resolveStores({
      env: ENV,
      homeDir: mkDir('home'),
      sandbox: { dir: mkDir('sandbox') },
    });
    const keys = Object.keys(stores.childEnv);
    expect(keys.sort()).toEqual([AGENT_REGISTRY_ENV, AGENT_STORE_ENV].sort());
    expect(keys.filter((k) => k === 'HOME' || k.startsWith('XDG_'))).toEqual(
      [],
    );
  });

  it('3b715df2 AC3: resolveStoresFromArgs maps the api arguments, and refuses --memory without --sandbox', () => {
    const dir = mkDir('sandbox');
    expect(resolveStoresFromArgs(dir, undefined, { env: ENV }).mode).toBe(
      'sandbox',
    );
    expect(resolveStoresFromArgs(undefined, undefined, { env: ENV }).mode).toBe(
      'production',
    );
    expect(() =>
      resolveStoresFromArgs(undefined, 'http://x/sse', { env: ENV }),
    ).toThrow(/--memory only applies with --sandbox/);
  });

  it('3b715df2 AC3: a bare --sandbox mints a fresh temp dir; a value is resolved absolute; no flag is production', () => {
    const minted = sandboxDirFromFlag(true) as string;
    try {
      expect(path.isAbsolute(minted)).toBe(true);
      expect(
        minted.startsWith(os.tmpdir()) ||
          minted.startsWith(fs.realpathSync(os.tmpdir())),
      ).toBe(true);
    } finally {
      fs.rmdirSync(minted);
    }
    expect(sandboxDirFromFlag('rel/dir')).toBe(path.resolve('rel/dir'));
    expect(sandboxDirFromFlag(undefined)).toBeUndefined();
  });
});

describe('3b715df2 AC2 the store banner names every store', () => {
  it('3b715df2 AC2: a production banner is labelled production and names agents, registry, calibration, namespace and endpoints', () => {
    const home = mkDir('home');
    const text = formatStoreBanner(resolveStores({ env: ENV, homeDir: home }));
    expect(text).toContain('[production]');
    expect(text).toContain(
      path.join(home, '.adhd', 'agent-mcp', 'production', 'data', 'agents.db'),
    );
    expect(text).toContain(
      path.join(
        home,
        '.adhd',
        'agent-registry',
        'production',
        'data',
        'registry.db',
      ),
    );
    expect(text).toContain(
      path.join(home, '.adhd', 'dispatch-calibration.json'),
    );
    expect(text).toContain('namespace production');
    expect(text).toContain('http://localhost:3099/sse');
    expect(text).toContain('/opt/backlog/dist/index.js');
  });

  it('3b715df2 AC2: the banner reports an agent store that comes from ~/.adhd/.env, not the default', () => {
    const home = mkDir('home');
    fs.mkdirSync(path.join(home, '.adhd'), { recursive: true });
    fs.writeFileSync(
      path.join(home, '.adhd', '.env'),
      `# keys\nexport ${AGENT_STORE_ENV}="/data/custom/agents.db"\n`,
      'utf8',
    );
    const stores = resolveStores({ env: ENV, homeDir: home });
    expect(stores.agentStore.path).toBe('/data/custom/agents.db');
    expect(formatStoreBanner(stores)).toContain('/data/custom/agents.db');
  });

  it('3b715df2 AC2: a process-env agent store wins over ~/.adhd/.env and the default', () => {
    const home = mkDir('home');
    const stores = resolveStores({
      env: { ...ENV, [AGENT_STORE_ENV]: '/env/agents.db' },
      homeDir: home,
    });
    expect(stores.agentStore).toEqual({
      path: '/env/agents.db',
      source: `env ${AGENT_STORE_ENV}`,
    });
  });

  it('3b715df2 AC2: a sandbox banner is labelled sandbox, shows the sandbox paths and namespace, and says no memory server is attached', () => {
    const dir = mkDir('sandbox');
    const text = formatStoreBanner(
      resolveStores({ env: ENV, homeDir: mkDir('home'), sandbox: { dir } }),
    );
    expect(text).toContain('[sandbox]');
    expect(text).toContain(path.join(dir, 'agents.db'));
    expect(text).toContain(path.join(dir, 'registry.db'));
    expect(text).toContain('namespace sandbox');
    expect(text).toContain('mcp memory-server: none');
    expect(text).not.toContain('localhost:3099');
  });
});
