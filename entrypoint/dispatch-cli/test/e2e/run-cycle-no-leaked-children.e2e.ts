/**
 * run-cycle-no-leaked-children.e2e.ts — backlog 432c9933 AC2.
 *
 * Three consecutive live cycles in ONE process (a long-lived caller of
 * `runCycleCore`) must leave no surviving agent-mcp child after each returns.
 * The child is a real spawned stdio MCP server (`fake-agent-mcp-server.mjs`)
 * reached through the production launch path (`ADHD_AGENT_MCP_COMMAND` /
 * `ADHD_AGENT_MCP_ARGS`); it records its pid, so the count is by pid.
 *
 * guards: a long-lived caller of runCycleCore leaks one agent-mcp child per live cycle
 * tier: P
 * gap: This cannot be observed at tier S because whether a child outlives the cycle is a property of a real spawned stdio server and its pid.
 * cites: backlog 432c9933 AC2
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { runCycleCore } from '../../src/lib/core.js';
import { makeFixtureDag } from '../helpers/fixtures.js';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..', '..');
const FAKE_SERVER = path.join(
  REPO_ROOT,
  'entrypoint',
  'dispatch-cli',
  'test',
  'fixtures',
  'fake-agent-mcp-server.mjs',
);
const TMP_ROOT = path.join(
  REPO_ROOT,
  'tmp',
  'dispatch-cli',
  'run-cycle-no-leaked-children-e2e',
);
const PID_FILE = path.join(TMP_ROOT, 'pids.txt');

const ENV_KEYS = [
  'ADHD_AGENT_MCP_COMMAND',
  'ADHD_AGENT_MCP_ARGS',
  'FAKE_AGENT_MCP_PID_FILE',
] as const;
const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> =
  {};

function readPids(): number[] {
  if (!fs.existsSync(PID_FILE)) return [];
  return fs
    .readFileSync(PID_FILE, 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map(Number);
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw err;
  }
}

/** True once `pid` is gone, polling up to `timeoutMs` for the OS to reap it. */
async function goneWithin(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return !isAlive(pid);
}

beforeAll(() => {
  if (!fs.existsSync(FAKE_SERVER))
    throw new Error(`fake agent-mcp fixture missing: ${FAKE_SERVER}`);
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  process.env['ADHD_AGENT_MCP_COMMAND'] = 'node';
  process.env['ADHD_AGENT_MCP_ARGS'] = FAKE_SERVER;
  process.env['FAKE_AGENT_MCP_PID_FILE'] = PID_FILE;
});

afterAll(() => {
  // A failing run leaves children behind: reap them so the red run is clean too.
  for (const pid of readPids()) {
    if (isAlive(pid)) process.kill(pid, 'SIGKILL');
  }
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

describe('432c9933 AC2 live cycles leave no agent-mcp child behind', () => {
  it('432c9933 AC2: three consecutive live cycles in one process each reap their child', async () => {
    for (let i = 0; i < 3; i++) {
      const dir = path.join(TMP_ROOT, `cycle-${i}`);
      fs.mkdirSync(dir, { recursive: true });
      const dagPath = path.join(dir, 'dag.json');
      fs.writeFileSync(
        dagPath,
        JSON.stringify(makeFixtureDag(), null, 2),
        'utf8',
      );

      await runCycleCore(dagPath, false);

      const pids = readPids();
      expect(pids, `cycle ${i}: one child spawned per live cycle`).toHaveLength(
        i + 1,
      );
      const mine = pids[i] as number;
      expect(
        await goneWithin(mine, 5000),
        `cycle ${i}: child pid ${mine} still alive after the cycle returned`,
      ).toBe(true);
    }
    expect(new Set(readPids()).size).toBe(3);
    expect(readPids().filter(isAlive)).toEqual([]);
  }, 60_000);
});
