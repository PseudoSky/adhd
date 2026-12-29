/**
 * sandbox-api.spec.ts — backlog 3b715df2 AC2/AC3 at the api seam.
 *
 * `run` (live), `calibrate` and `importAgents` print the store banner to stderr
 * before their first write and, under `--sandbox`, launch the agent-mcp child
 * with the sandbox env, store the sandbox server list on imported agents, and
 * write calibration under the sandbox dir. The only doubles are the
 * `AgentMcpRunner` class (the process-spawning boundary) and the persona
 * importer's agent-mcp calls; the banner, the store resolution and the api
 * wiring are real.
 *
 * guards: a live run, calibrate or agent import skips the store banner, or ignores --sandbox when it launches the runner or writes calibration
 * tier: S
 * cites: backlog 3b715df2 AC2, AC3
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

const captured = vi.hoisted(() => ({
  configs: [] as Array<Record<string, unknown>>,
  importOptions: [] as Array<Record<string, unknown>>,
  calibrationPaths: [] as string[],
}));

vi.mock('@adhd/dispatch-orchestrator', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@adhd/dispatch-orchestrator')>();
  class CapturingAgentMcpRunner {
    constructor(config: Record<string, unknown>) {
      captured.configs.push(config);
    }
    async close(): Promise<void> {
      /* no child to reap */
    }
  }
  return { ...actual, AgentMcpRunner: CapturingAgentMcpRunner };
});

vi.mock('../../src/lib/import-agents.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../src/lib/import-agents.js')>();
  return {
    ...actual,
    importClaudeAgents: async (
      _dir: string,
      _runner: unknown,
      options: Record<string, unknown>,
    ) => {
      captured.importOptions.push(options);
      return {
        created: [],
        updated: [],
        skipped: [],
        errors: [],
        warnings: [],
      };
    },
  };
});

vi.mock('../../src/lib/core.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/core.js')>();
  return {
    ...actual,
    calibrateCore: async (
      _tier: string,
      runner: unknown,
      outputPath: string,
    ) => {
      captured.calibrationPaths.push(outputPath);
      (runner as () => unknown)();
      return {
        modelTier: 'Haiku',
        measuredB: 0,
        inputTokens: 0,
        outputTokens: 0,
        writtenTo: outputPath,
      };
    },
  };
});

import { calibrate, importAgents, run } from '../../src/api.js';
import { AGENT_REGISTRY_ENV, AGENT_STORE_ENV } from '../../src/lib/stores.js';
import { makeCompletionLogEntry, makeFixtureDag } from '../helpers/fixtures.js';

const TMP_ROOT = path.join(
  process.cwd(),
  'tmp',
  'dispatch-cli',
  'sandbox-api-spec',
);
fs.rmSync(TMP_ROOT, { recursive: true, force: true });
fs.mkdirSync(TMP_ROOT, { recursive: true });
afterAll(() => {
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

const ENTRY_ENV = 'ADHD_DISPATCH_BACKLOG_MCP_ENTRY';
const savedEntry = process.env[ENTRY_ENV];
process.env[ENTRY_ENV] = '/opt/backlog/dist/index.js';
afterAll(() => {
  if (savedEntry === undefined) delete process.env[ENTRY_ENV];
  else process.env[ENTRY_ENV] = savedEntry;
});

let stderrText = '';
beforeEach(() => {
  captured.configs.length = 0;
  captured.importOptions.length = 0;
  captured.calibrationPaths.length = 0;
  stderrText = '';
  vi.spyOn(process.stderr, 'write').mockImplementation(
    (chunk: string | Uint8Array) => {
      stderrText += String(chunk);
      return true;
    },
  );
  return () => vi.restoreAllMocks();
});

let caseN = 0;
function allCompleteDag(): string {
  const dir = path.join(TMP_ROOT, `case-${caseN++}`);
  fs.mkdirSync(dir, { recursive: true });
  const dag = makeFixtureDag();
  dag.dispatch_log.push(
    makeCompletionLogEntry('a', ['a.1']),
    makeCompletionLogEntry('b', ['b.1']),
    makeCompletionLogEntry('c', ['c.1']),
  );
  const dagPath = path.join(dir, 'dag.json');
  fs.writeFileSync(dagPath, JSON.stringify(dag, null, 2), 'utf8');
  return dagPath;
}

describe('3b715df2 api seam: importAgents', () => {
  it('3b715df2 AC3: --sandbox stores the sandbox servers on imported agents and launches the child with the sandbox env', async () => {
    const sandbox = path.join(TMP_ROOT, 'sb-import');
    await importAgents(TMP_ROOT, sandbox);
    const servers = captured.importOptions[0]?.['mcpServers'] as Record<
      string,
      { args?: string[] }
    >;
    expect(Object.keys(servers)).toEqual(['backlog']);
    expect(servers['backlog']?.args).toContain('sandbox');
    const env = captured.configs[0]?.['env'] as Record<string, string>;
    expect(env[AGENT_STORE_ENV]).toBe(path.join(sandbox, 'agents.db'));
    expect(env[AGENT_REGISTRY_ENV]).toBe(path.join(sandbox, 'registry.db'));
  });

  it('3b715df2 AC1: without --sandbox imported agents get the production servers and the child env is untouched', async () => {
    await importAgents(TMP_ROOT);
    const servers = captured.importOptions[0]?.['mcpServers'] as Record<
      string,
      unknown
    >;
    expect(Object.keys(servers).sort()).toEqual(['backlog', 'memory-server']);
    expect(captured.configs[0]?.['env']).toBeUndefined();
  });

  it('3b715df2 AC2: the banner reaches stderr, labelled with the mode, before the import runs', async () => {
    await importAgents(TMP_ROOT, path.join(TMP_ROOT, 'sb-banner'));
    expect(stderrText).toContain('dispatch-cli stores [sandbox]');
    stderrText = '';
    await importAgents(TMP_ROOT);
    expect(stderrText).toContain('dispatch-cli stores [production]');
  });
});

describe('3b715df2 api seam: calibrate', () => {
  it('3b715df2 AC3: --sandbox writes the calibration under the sandbox dir and prints the banner', async () => {
    const sandbox = path.join(TMP_ROOT, 'sb-calibrate');
    await calibrate('Haiku', sandbox);
    expect(captured.calibrationPaths).toEqual([
      path.join(sandbox, 'dispatch-calibration.json'),
    ]);
    expect(
      (captured.configs[0]?.['env'] as Record<string, string>)[AGENT_STORE_ENV],
    ).toBe(path.join(sandbox, 'agents.db'));
    expect(stderrText).toContain('dispatch-cli stores [sandbox]');
  });

  it('3b715df2 AC1: without --sandbox calibration still targets ~/.adhd/dispatch-calibration.json', async () => {
    await calibrate('Haiku');
    expect(captured.calibrationPaths[0]).toMatch(
      /\.adhd[\\/]dispatch-calibration\.json$/,
    );
    expect(captured.configs[0]?.['env']).toBeUndefined();
    expect(stderrText).toContain('dispatch-cli stores [production]');
  });

  it('3b715df2 AC3: --memory without --sandbox is refused before any runner is built', async () => {
    await expect(
      calibrate('Haiku', undefined, 'http://127.0.0.1:1/sse'),
    ).rejects.toThrow(/--memory only applies with --sandbox/);
    expect(captured.configs).toHaveLength(0);
  });
});

describe('3b715df2 api seam: run', () => {
  it('3b715df2 AC2/AC3: a live run under --sandbox prints the banner and launches the child with the sandbox env', async () => {
    const sandbox = path.join(TMP_ROOT, 'sb-run');
    await run(allCompleteDag(), false, [], undefined, sandbox);
    expect(stderrText).toContain('dispatch-cli stores [sandbox]');
    expect(
      (captured.configs[0]?.['env'] as Record<string, string>)[AGENT_STORE_ENV],
    ).toBe(path.join(sandbox, 'agents.db'));
  });

  it('3b715df2 AC1: a live run without --sandbox leaves the child env untouched and says production', async () => {
    await run(allCompleteDag(), false);
    expect(stderrText).toContain('dispatch-cli stores [production]');
    expect(captured.configs[0]?.['env']).toBeUndefined();
  });

  it('3b715df2 AC2: a dry run prints no banner and builds no production runner', async () => {
    await run(allCompleteDag(), true);
    expect(stderrText).not.toContain('dispatch-cli stores');
    expect(captured.configs).toHaveLength(0);
  });
});
