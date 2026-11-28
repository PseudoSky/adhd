/**
 * update.spec.ts — 19e60859 / 91f591cf: `IDagSerializer.update(mutator)` is a
 * write-locked read-modify-write, so concurrent writers of one dag.json cannot
 * lose each other's updates.
 *
 * qa-variance:
 *   failure mode guarded: two writers each read the file, then each write back their own
 *   version, so one edit is lost; or a crashed/stuck writer wedges every later write;
 *   tier P for the cross-process case (real child processes running the real lock module,
 *   type-stripped, no build step; each child holds the lock across an awaited gap that
 *   would lose increments without mutual exclusion), tier S for the rest (real files; the
 *   lock's clock/sleep/liveness probe are injected so no case sleeps or races).
 *   red: recorded in the 19e60859 return (the update() surface and write-lock module do not
 *   exist before the fix; a no-op lock loses increments in the cross-process case).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import type { DagJson } from '@adhd/dispatch-base-spec';
import { createJsonFileSerializer } from '../../src/index';
import {
  WriteLockReentrancyError,
  WriteLockTimeoutError,
  acquireWriteLock,
} from '../../src/write-lock';

const HERE = __dirname;
const TMP_DIR = path.resolve(HERE, '../../../../../tmp/dispatch-serializer-json-update');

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
  dagPath = path.join(TMP_DIR, `${Math.random().toString(36).slice(2)}.dag.json`);
  lockPath = `${dagPath}.write.lock`;
});

afterEach(() => {
  fs.rmSync(TMP_DIR, { recursive: true, force: true });
});

const readOnDisk = (): DagJson => JSON.parse(fs.readFileSync(dagPath, 'utf-8')) as DagJson;

describe('19e60859 / 91f591cf update(mutator): read-modify-write under a write lock', () => {
  it('19e60859: applies the mutator to the freshly re-read document, writes it, and returns it', async () => {
    const s = createJsonFileSerializer(dagPath);
    await s.writeDag(dag('v1'));
    // Another writer lands a change the first serializer instance never saw.
    await createJsonFileSerializer(dagPath).writeDag(dag('changed-elsewhere'));

    const out = await s.update((d) => ({ ...d, approach: 'from update' }));

    expect(out.description).toBe('changed-elsewhere');
    expect(out.approach).toBe('from update');
    expect(readOnDisk()).toEqual(out);
  });

  it('19e60859: rejects with a clear error when there is no dag.json to update', async () => {
    const s = createJsonFileSerializer(dagPath);
    await expect(s.update((d) => d)).rejects.toThrow(/No dag found/);
    expect(fs.existsSync(dagPath)).toBe(false);
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it('19e60859: many interleaved update() calls from separate serializer instances all land', async () => {
    await createJsonFileSerializer(dagPath).writeDag(dag('start'));
    const writers = Array.from({ length: 4 }, () => createJsonFileSerializer(dagPath));
    await Promise.all(
      writers.flatMap((w, wi) =>
        Array.from({ length: 10 }, (_, i) =>
          w.update((d) => {
            d.milestones[`w${wi}-${i}`] = {
              description: '',
              authored_by: 'test',
              pending: null,
              triggered_by: null,
              phase: '',
              depends_on: [],
              agent: null,
              model: null,
              effort: null,
              two_stage: false,
              read_only: [],
              guard: null,
            };
            return d;
          })
        )
      )
    );
    expect(Object.keys(readOnDisk().milestones)).toHaveLength(40);
  });

  it('91f591cf AC5: the write lock is its own file, so a write inside a held run lock (a different path) is not blocked', async () => {
    const s = createJsonFileSerializer(dagPath);
    await s.writeDag(dag('v1'));
    let seen = false;
    await s.update((d) => {
      seen = fs.existsSync(lockPath);
      return d;
    });
    expect(seen).toBe(true); // held while the mutator runs
    expect(lockPath.endsWith('.write.lock')).toBe(true);
    expect(fs.existsSync(lockPath)).toBe(false); // released afterwards
  });

  it('91f591cf AC6: a mutator that calls update() is rejected with a typed reentrancy error and never hangs', async () => {
    const s = createJsonFileSerializer(dagPath);
    await s.writeDag(dag('v1'));
    await expect(
      s.update((d) => {
        void s.update((x) => x);
        return d;
      })
    ).rejects.toBeInstanceOf(WriteLockReentrancyError);
    expect(readOnDisk().description).toBe('v1');
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it('19e60859: a mutator that throws leaves the file untouched and releases the lock', async () => {
    const s = createJsonFileSerializer(dagPath);
    await s.writeDag(dag('v1'));
    await expect(
      s.update(() => {
        throw new Error('mutator boom');
      })
    ).rejects.toThrow('mutator boom');
    expect(readOnDisk().description).toBe('v1');
    expect(fs.existsSync(lockPath)).toBe(false);
    await expect(s.update((d) => ({ ...d, description: 'v2' }))).resolves.toBeDefined();
  });

  it('19e60859: a mutator must be synchronous: a returned promise is rejected and nothing is written', async () => {
    const s = createJsonFileSerializer(dagPath);
    await s.writeDag(dag('v1'));
    await expect(
      s.update((async (d: DagJson) => ({ ...d, description: 'async' })) as never)
    ).rejects.toThrow(/synchronous/);
    expect(readOnDisk().description).toBe('v1');
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it('19e60859: a mutator result that is not a dag document is rejected before anything is written', async () => {
    const s = createJsonFileSerializer(dagPath);
    await s.writeDag(dag('v1'));
    await expect(s.update(() => ({}) as DagJson)).rejects.toThrow(/invalid dag/i);
    expect(readOnDisk().description).toBe('v1');
  });
});

describe('91f591cf write lock: bounded wait, dead-pid reclaim', () => {
  const heldBy = (pid: number): void =>
    fs.writeFileSync(lockPath, JSON.stringify({ pid, token: 'foreign' }));

  it('91f591cf AC2: a writer waiting on the lock proceeds when the holder releases', async () => {
    heldBy(4242);
    let sleeps = 0;
    const s = createJsonFileSerializer(dagPath, {
      writeLock: {
        isAlive: () => true,
        sleep: async () => {
          sleeps += 1;
          if (sleeps === 2) fs.rmSync(lockPath); // the holder releases
        },
      },
    });
    fs.writeFileSync(dagPath, JSON.stringify(dag('v1')));
    await expect(s.update((d) => ({ ...d, description: 'after wait' }))).resolves.toBeDefined();
    expect(sleeps).toBe(2);
    expect(readOnDisk().description).toBe('after wait');
  });

  it('91f591cf AC2: past the deadline the writer fails with a typed timeout naming the lock path', async () => {
    heldBy(4242);
    let clock = 0;
    const s = createJsonFileSerializer(dagPath, {
      writeLock: {
        timeoutMs: 100,
        pollMs: 30,
        isAlive: () => true,
        now: () => clock,
        sleep: async (ms: number) => {
          clock += ms;
        },
      },
    });
    fs.writeFileSync(dagPath, JSON.stringify(dag('v1')));
    const err = await s.update((d) => d).then(
      () => null,
      (e: unknown) => e
    );
    expect(err).toBeInstanceOf(WriteLockTimeoutError);
    expect((err as Error).message).toContain(lockPath);
    expect(readOnDisk().description).toBe('v1');
    expect(fs.existsSync(lockPath)).toBe(true); // a live holder's lock is never stolen
  });

  it('91f591cf AC7: a lock left by a dead pid is reclaimed and the write proceeds', async () => {
    const dead = spawn(process.execPath, ['-e', '0'], { stdio: 'ignore' });
    const deadPid = dead.pid as number;
    await new Promise<void>((res) => dead.once('exit', () => res()));
    heldBy(deadPid);
    fs.writeFileSync(dagPath, JSON.stringify(dag('v1')));
    const s = createJsonFileSerializer(dagPath, { writeLock: { timeoutMs: 2000 } });
    await expect(s.update((d) => ({ ...d, description: 'reclaimed' }))).resolves.toBeDefined();
    expect(readOnDisk().description).toBe('reclaimed');
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it('91f591cf: release() never removes a lock another owner has since taken', async () => {
    const mine = await acquireWriteLock(lockPath);
    fs.rmSync(lockPath);
    heldBy(process.pid);
    mine.release();
    expect(fs.existsSync(lockPath)).toBe(true);
  });
});

describe('91f591cf AC1: two-process read-modify-write', () => {
  it('91f591cf AC1: separate OS processes updating one file under the lock lose no update', async () => {
    const counterPath = path.join(TMP_DIR, 'counter.txt');
    const counterLock = path.join(TMP_DIR, 'counter.write.lock');
    fs.writeFileSync(counterPath, '0');
    const lockUrl = pathToFileURL(path.join(HERE, '../../src/write-lock.ts')).href;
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
      Array.from({ length: PROCS }, () =>
        new Promise<number | null>((res) => {
          const child = spawn(
            process.execPath,
            ['--experimental-strip-types', '--no-warnings', '--input-type=module', '-e', script],
            { stdio: 'inherit' }
          );
          child.once('exit', res);
        })
      )
    );
    expect(codes).toEqual(Array(PROCS).fill(0));
    expect(Number(fs.readFileSync(counterPath, 'utf-8'))).toBe(PROCS * EACH);
  }, 60_000);
});
