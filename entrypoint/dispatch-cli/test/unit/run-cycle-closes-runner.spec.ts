/**
 * run-cycle-closes-runner.spec.ts — backlog 432c9933 AC1.
 *
 * `runCycleCore` builds the production `AgentMcpRunner` for a live cycle. A
 * one-shot CLI process leaves reaping that runner's agent-mcp child to process
 * exit; any long-lived caller leaked one child per live run. The runner it
 * built must be closed on return and on throw; a runner it was GIVEN
 * (`runnerOverride`) belongs to the caller and must stay open.
 *
 * The only double is the `AgentMcpRunner` class itself (the process-spawning
 * boundary), replaced by a counting stand-in; every other export of
 * `@adhd/dispatch-orchestrator` (`orchestrateCycle`, the lock, the mock runner)
 * is the real one.
 *
 * guards: runCycleCore leaves the runner it built open on return or throw, or closes a runner it was given
 * tier: S
 * cites: backlog 432c9933 AC1
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

const counters = vi.hoisted(() => ({
  built: 0,
  closed: 0,
  closeError: null as Error | null,
}));

vi.mock('@adhd/dispatch-orchestrator', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@adhd/dispatch-orchestrator')>();
  class CountingAgentMcpRunner {
    constructor() {
      counters.built++;
    }
    async close(): Promise<void> {
      counters.closed++;
      if (counters.closeError) throw counters.closeError;
    }
  }
  return { ...actual, AgentMcpRunner: CountingAgentMcpRunner };
});

import {
  DuplicateDispatchError,
  MockAgentRunner,
} from '@adhd/dispatch-orchestrator';

import {
  calibrateCore,
  runCycleCore,
  withDagLock,
} from '../../src/lib/core.js';
import { makeCompletionLogEntry, makeFixtureDag } from '../helpers/fixtures.js';

const TMP_ROOT = path.join(
  process.cwd(),
  'tmp',
  'dispatch-cli',
  'run-cycle-closes-runner-spec',
);

beforeAll(() => {
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
  fs.mkdirSync(TMP_ROOT, { recursive: true });
});
afterAll(() => {
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});
beforeEach(() => {
  counters.built = 0;
  counters.closed = 0;
  counters.closeError = null;
});

let caseN = 0;
/** An all-complete dag: `optimize()` finds no unit, so a cycle returns before any `fire()`. */
function writeAllCompleteDag(): string {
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

describe('432c9933 AC1 runCycleCore closes the runner it built', () => {
  it('432c9933 AC1: a live cycle that returns closes the production runner it built exactly once', async () => {
    const dagPath = writeAllCompleteDag();
    await runCycleCore(dagPath, false);
    expect(counters.built).toBe(1);
    expect(counters.closed).toBe(1);
  });

  it('432c9933 AC1: a live cycle that throws closes the production runner it built exactly once', async () => {
    const dagPath = writeAllCompleteDag();
    // Another holder of the dag lock makes the cycle throw DuplicateDispatchError
    // AFTER the runner was built.
    await withDagLock(dagPath, async () => {
      await expect(runCycleCore(dagPath, false)).rejects.toBeInstanceOf(
        DuplicateDispatchError,
      );
    });
    expect(counters.built).toBe(1);
    expect(counters.closed).toBe(1);
  });

  it('432c9933 AC1: a close() that fails is logged and neither masks the cycle result nor throws', async () => {
    const dagPath = writeAllCompleteDag();
    counters.closeError = new Error('child already gone');
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    try {
      await expect(runCycleCore(dagPath, false)).resolves.toBeDefined();
      expect(counters.closed).toBe(1);
      const logged = stderr.mock.calls.map((c) => String(c[0])).join('');
      expect(logged).toContain('child already gone');
    } finally {
      stderr.mockRestore();
    }
  });

  it('432c9933 AC1: a close() that fails does not replace the error the cycle threw', async () => {
    const dagPath = writeAllCompleteDag();
    counters.closeError = new Error('child already gone');
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    try {
      await withDagLock(dagPath, async () => {
        await expect(runCycleCore(dagPath, false)).rejects.toBeInstanceOf(
          DuplicateDispatchError,
        );
      });
      expect(counters.closed).toBe(1);
    } finally {
      stderr.mockRestore();
    }
  });

  it('432c9933 AC1: a runnerOverride is left open — the caller owns its lifetime', async () => {
    const dagPath = writeAllCompleteDag();
    const override = new MockAgentRunner({
      debugDir: path.join(TMP_ROOT, 'mock-debug'),
    });
    const close = vi.fn(async () => undefined);
    (override as unknown as { close: () => Promise<void> }).close = close;
    await runCycleCore(dagPath, false, override);
    expect(counters.built).toBe(0);
    expect(counters.closed).toBe(0);
    expect(close).not.toHaveBeenCalled();
  });

  it('432c9933 AC1: a dry run builds no production runner and closes nothing', async () => {
    const dagPath = writeAllCompleteDag();
    await runCycleCore(dagPath, true);
    expect(counters.built).toBe(0);
    expect(counters.closed).toBe(0);
  });
});

describe('432c9933 AC1 calibrateCore closes a runner it built from a factory', () => {
  /** A runner that completes the null task at once and counts closes. */
  function makeFakeRunner(opts: { failFire?: boolean } = {}) {
    const state = { closed: 0 };
    const runner = {
      ensureAgent: async () => undefined,
      fire: async () => {
        if (opts.failFire) throw new Error('fire failed');
        return { taskId: 't-1' };
      },
      poll: async () => ({
        status: 'completed' as const,
        usage: { direct: { inputTokens: 3, outputTokens: 2 } },
      }),
      cancel: async () => undefined,
      queryTurns: async () => [],
      close: async () => {
        state.closed++;
      },
    };
    return { runner, state };
  }
  const poll = { poll: { intervalMs: 1, timeoutMs: 1000 } };
  const out = () => path.join(TMP_ROOT, `calibration-${caseN++}.json`);

  it('432c9933 AC1: a factory-built runner is closed once after a successful calibration', async () => {
    const { runner, state } = makeFakeRunner();
    await calibrateCore('Haiku', () => runner as never, out(), poll);
    expect(state.closed).toBe(1);
  });

  it('432c9933 AC1: a factory-built runner is closed once when the calibration throws', async () => {
    const { runner, state } = makeFakeRunner({ failFire: true });
    await expect(
      calibrateCore('Haiku', () => runner as never, out(), poll),
    ).rejects.toThrow('fire failed');
    expect(state.closed).toBe(1);
  });

  it('432c9933 AC1: a runner instance the caller passed in is left open', async () => {
    const { runner, state } = makeFakeRunner();
    await calibrateCore('Haiku', runner as never, out(), poll);
    expect(state.closed).toBe(0);
  });
});
