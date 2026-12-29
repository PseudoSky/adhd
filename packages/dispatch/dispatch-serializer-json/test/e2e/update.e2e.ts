/**
 * update.e2e.ts — 19e60859 / 91f591cf: the write lock across real OS processes.
 *
 * guards: writers in separate processes lose an update, or a lock left by a dead process is never reclaimed
 * tier: P
 * gap: This cannot be observed at tier S because mutual exclusion and dead-pid reclaim are decided by the OS between real processes with their own pids.
 * cites: backlog 91f591cf AC1, AC7
 *
 * Child processes run the real lock module, type-stripped, with no build step; each holds the lock
 * across an awaited gap that would lose increments without mutual exclusion.
 * red: recorded in the 19e60859 return (a no-op lock loses increments in the cross-process case).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import type { DagJson } from '@adhd/dispatch-base-spec';
import { createJsonFileSerializer } from '../../src/index';

const HERE = __dirname;
const TMP_DIR = path.resolve(
  HERE,
  '../../../../../tmp/dispatch-serializer-json-update-e2e',
);

function dag(description: string): DagJson {
  return {
    schema_version: 5,
    plan_kind: 'greenfield',
    description,
    problem: 'p',
    approach: 'a',
    executor: 'e',
    phases: [],
    terminal: 't',
    optimization: {
      sentinel_fanout: {
        enabled: false,
        write_multiplier: 1,
        read_multiplier: 1,
        hit_probability: 0,
      },
      b_per_tier: {},
      context_window_per_tier: {},
      context_window_override: null,
      b_override: null,
    },
    providers: {},
    effort_max_tokens: {},
    milestones: {},
    operations: [],
    dispatch_log: [],
  } as DagJson;
}

let dagPath: string;
let lockPath: string;

beforeEach(() => {
  fs.mkdirSync(TMP_DIR, { recursive: true });
  dagPath = path.join(
    TMP_DIR,
    `${Math.random().toString(36).slice(2)}.dag.json`,
  );
  lockPath = `${dagPath}.write.lock`;
});

afterEach(() => {
  fs.rmSync(TMP_DIR, { recursive: true, force: true });
});

const readOnDisk = (): DagJson =>
  JSON.parse(fs.readFileSync(dagPath, 'utf-8')) as DagJson;

describe('91f591cf write lock: dead-pid reclaim', () => {
  const heldBy = (pid: number): void =>
    fs.writeFileSync(lockPath, JSON.stringify({ pid, token: 'foreign' }));

  it('91f591cf AC7: a lock left by a dead pid is reclaimed and the write proceeds', async () => {
    const dead = spawn(process.execPath, ['-e', '0'], { stdio: 'ignore' });
    const deadPid = dead.pid as number;
    await new Promise<void>((res) => dead.once('exit', () => res()));
    heldBy(deadPid);
    fs.writeFileSync(dagPath, JSON.stringify(dag('v1')));
    const s = createJsonFileSerializer(dagPath, {
      writeLock: { timeoutMs: 2000 },
    });
    await expect(
      s.update((d) => ({ ...d, description: 'reclaimed' })),
    ).resolves.toBeDefined();
    expect(readOnDisk().description).toBe('reclaimed');
    expect(fs.existsSync(lockPath)).toBe(false);
  });
});

describe('91f591cf AC1: two-process read-modify-write', () => {
  it('91f591cf AC1: separate OS processes updating one file under the lock lose no update', async () => {
    const counterPath = path.join(TMP_DIR, 'counter.txt');
    const counterLock = path.join(TMP_DIR, 'counter.write.lock');
    fs.writeFileSync(counterPath, '0');
    const lockUrl = pathToFileURL(
      path.join(HERE, '../../src/write-lock.ts'),
    ).href;
    const PROCS = 4;
    const EACH = 12;
    const script = `
      import * as fs from 'node:fs';
      const { acquireWriteLock } = await import(${JSON.stringify(lockUrl)});
      for (let i = 0; i < ${EACH}; i++) {
        const lock = await acquireWriteLock(${JSON.stringify(counterLock)}, { timeoutMs: 60000, pollMs: 2 });
        try {
          const v = Number(fs.readFileSync(${JSON.stringify(counterPath)}, 'utf-8'));
          await new Promise((r) => setTimeout(r, 2)); // widen the read->write window
          fs.writeFileSync(${JSON.stringify(counterPath)}, String(v + 1));
        } finally {
          lock.release();
        }
      }
    `;
    const codes = await Promise.all(
      Array.from(
        { length: PROCS },
        () =>
          new Promise<number | null>((res) => {
            const child = spawn(
              process.execPath,
              [
                '--experimental-strip-types',
                '--no-warnings',
                '--input-type=module',
                '-e',
                script,
              ],
              { stdio: 'inherit' },
            );
            child.once('exit', res);
          }),
      ),
    );
    expect(codes).toEqual(Array(PROCS).fill(0));
    expect(Number(fs.readFileSync(counterPath, 'utf-8'))).toBe(PROCS * EACH);
  }, 60_000);
});
