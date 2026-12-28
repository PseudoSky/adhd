/**
 * dag-client-concurrent-writes.spec.ts — 19e60859 AC2 (and its merge helper):
 * no DagClient write method writes from a cached copy; each applies a delta to
 * a freshly read document through `IDagSerializer.update(mutator)`.
 *
 * Defect (19e60859): `DagClient` cached `_dag` at `load()`, and
 * `updateOperationStatus` / `clearPending` / `appendDispatchLog` mutated that
 * cache and wrote the WHOLE document back, silently discarding any change a
 * concurrent writer made to the file after `load()`.
 *
 * qa-variance:
 *   failure mode guarded: a write method overwrites a change another writer landed after load();
 *   tier S (the serializer fake changes the stored document between load() and the write, then
 *   serves `update()` the way the real file serializer does: re-read, mutate, store);
 *   no network, no clock, no randomness.
 *   red: recorded in the 19e60859 return (the AC2 cases fail on the pre-fix code).
 *
 * guards: a DagClient write method overwrites a change another writer landed after load()
 * tier: S
 * cites: backlog 19e60859 AC2
 */
import { beforeEach, describe, expect, it } from 'vitest';
import type {
  DagJson,
  DagSnapshot,
  DispatchLogEntry,
  MilestoneDag,
  OperationDag,
} from '@adhd/dispatch-base-spec';
import { createDagClient, type IDagClient } from '../../src/lib/client.js';
import type { IDagSerializer } from '../../src/lib/serializer.js';

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

class FileLikeSerializer implements IDagSerializer {
  stored: DagJson | null = null;
  private snapshot: DagSnapshot | null = null;

  async readDag(): Promise<DagJson | null> {
    return this.stored ? clone(this.stored) : null;
  }
  async writeDag(dag: DagJson): Promise<void> {
    this.stored = clone(dag);
  }
  async update(mutator: (dag: DagJson) => DagJson): Promise<DagJson> {
    if (!this.stored) throw new Error('No dag found');
    const next = mutator(clone(this.stored));
    this.stored = clone(next);
    return clone(next);
  }
  async readSnapshot(): Promise<DagSnapshot | null> {
    return this.snapshot;
  }
  async writeSnapshot(snapshot: DagSnapshot): Promise<void> {
    this.snapshot = clone(snapshot);
  }
  /** A concurrent writer edits the file directly, bypassing this client. */
  concurrentlyEdit(fn: (dag: DagJson) => void): void {
    if (!this.stored) throw new Error('no dag');
    fn(this.stored);
  }
}

function ms(overrides: Partial<MilestoneDag> = {}): MilestoneDag {
  return {
    description: 'm',
    authored_by: 'test',
    pending: null,
    triggered_by: null,
    phase: 'p',
    depends_on: [],
    agent: null,
    model: null,
    effort: null,
    two_stage: false,
    read_only: [],
    guard: null,
    ...overrides,
  };
}

function op(
  id: string,
  milestone: string,
  overrides: Partial<OperationDag> = {},
): OperationDag {
  return {
    id,
    milestone,
    depends_on: [],
    type: 'generative',
    action: 'create',
    file: null,
    symbol: null,
    provenance: null,
    confidence: null,
    audit_check: null,
    criteria: [],
    tool: null,
    args: null,
    guard: null,
    to_file: null,
    to_symbol: null,
    ki_estimate: null,
    ki_source: null,
    authored_by: 'test',
    status: 'pending',
    shape: null,
    ...overrides,
  };
}

function makeDag(): DagJson {
  return {
    schema_version: 5,
    plan_kind: 'brownfield',
    description: 'plan',
    problem: 'p',
    approach: 'a',
    executor: 'e',
    phases: ['p'],
    terminal: 'alpha',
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
    milestones: { alpha: ms({ pending: 'waiting' }), beta: ms() },
    operations: [op('alpha.1', 'alpha'), op('beta.1', 'beta')],
    dispatch_log: [],
  };
}

function logEntry(id: string): DispatchLogEntry {
  return {
    id,
    kind: 'execution',
    provider: 'local',
    model: null,
    agent: 'a',
    effort: null,
    started_at: '2026-01-01T00:00:00Z',
    completed_at: '2026-01-01T00:00:01Z',
    operations: [],
    turns: [],
    results: [],
    notes: [],
  };
}

describe('19e60859 AC2: DagClient writes apply a delta to a freshly read document', () => {
  let serializer: FileLikeSerializer;
  let client: IDagClient;

  beforeEach(async () => {
    serializer = new FileLikeSerializer();
    client = createDagClient(serializer);
    await client.saveDag(makeDag());
    await client.load();
  });

  it('19e60859 AC2: appendDispatchLog keeps a milestone another writer added after load()', async () => {
    serializer.concurrentlyEdit((d) => {
      d.milestones['added-elsewhere'] = ms({
        description: 'from another writer',
      });
    });

    await client.appendDispatchLog(logEntry('log-1'));

    expect(serializer.stored?.milestones['added-elsewhere']?.description).toBe(
      'from another writer',
    );
    expect(serializer.stored?.dispatch_log.map((e) => e.id)).toEqual(['log-1']);
  });

  it('19e60859 AC2: updateOperationStatus keeps a change to another operation made after load()', async () => {
    serializer.concurrentlyEdit((d) => {
      const ops = d.operations as OperationDag[];
      const other = ops.find((o) => o.id === 'beta.1') as OperationDag;
      other.status = 'complete';
    });

    await client.updateOperationStatus('alpha.1', 'complete');

    const ops = serializer.stored?.operations as OperationDag[];
    expect(ops.find((o) => o.id === 'alpha.1')?.status).toBe('complete');
    expect(ops.find((o) => o.id === 'beta.1')?.status).toBe('complete');
  });

  it('19e60859 AC2: clearPending keeps a top-level edit made after load()', async () => {
    serializer.concurrentlyEdit((d) => {
      d.description = 'edited elsewhere';
    });

    await client.clearPending('alpha');

    expect(serializer.stored?.description).toBe('edited elsewhere');
    expect(serializer.stored?.milestones['alpha']?.pending).toBeNull();
  });

  it('19e60859 AC2: the cached copy the client serves after a write is the freshly merged document', async () => {
    serializer.concurrentlyEdit((d) => {
      d.milestones['added-elsewhere'] = ms();
    });
    await client.appendDispatchLog(logEntry('log-1'));
    expect(await client.getMilestone('added-elsewhere')).toBeDefined();
  });

  it('19e60859 AC2: update(mutator) re-reads before applying the mutator and returns the written document', async () => {
    serializer.concurrentlyEdit((d) => {
      d.description = 'edited elsewhere';
    });
    const written = await client.update((d) => ({
      ...d,
      approach: 'changed by update',
    }));
    expect(written.description).toBe('edited elsewhere');
    expect(serializer.stored?.approach).toBe('changed by update');
    expect(serializer.stored?.description).toBe('edited elsewhere');
  });
});
