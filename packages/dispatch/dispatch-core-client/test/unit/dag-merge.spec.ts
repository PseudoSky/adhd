/**
 * dag-merge.spec.ts — 19e60859: `mergeDagChanges(base, working, fresh)`, the pure
 * three-way merge that lets a long-running writer (the orchestrator) persist
 * only its own delta onto a freshly re-read dag.json instead of overwriting the
 * whole document from a stale in-memory copy.
 *
 * qa-variance:
 *   failure mode guarded: the merge drops a peer's change, duplicates the writer's own entry,
 *   or mutates its inputs; tier S (pure function over plain JSON, no I/O, no clock).
 *   red: recorded in the 19e60859 return (the module does not exist before the fix).
 *
 * guards: the three-way merge drops a peer's change, duplicates the writer's own entry, or mutates its inputs
 * tier: S
 * cites: backlog 19e60859 (merge helper of AC2)
 */
import { describe, expect, it } from 'vitest';
import type {
  DagJson,
  DispatchLogEntry,
  MilestoneDag,
  OperationDag,
} from '@adhd/dispatch-base-spec';
import { mergeDagChanges } from '../../src/lib/dag-merge.js';

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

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

describe('19e60859 mergeDagChanges: three-way merge of a working copy onto a fresh document', () => {
  it("19e60859: applies only the working copy's own changes on top of the fresh document", () => {
    const base = makeDag();
    const working = clone(base);
    const fresh = clone(base);

    working.dispatch_log.push(logEntry('mine'));
    (working.operations as OperationDag[])[0].status = 'complete';
    working.milestones['alpha'].pending = null;
    working.milestones['injected'] = ms({ description: 'mine' });

    fresh.description = 'theirs';
    fresh.milestones['theirs-added'] = ms({ description: 'theirs' });
    fresh.dispatch_log.push(logEntry('theirs'));
    (fresh.operations as OperationDag[]).push(op('theirs.1', 'theirs-added'));

    const merged = mergeDagChanges(base, working, fresh);

    expect(merged.description).toBe('theirs');
    expect(Object.keys(merged.milestones).sort()).toEqual(
      ['alpha', 'beta', 'injected', 'theirs-added'].sort(),
    );
    expect(merged.milestones['alpha'].pending).toBeNull();
    expect(merged.dispatch_log.map((e) => e.id)).toEqual(['theirs', 'mine']);
    const ops = merged.operations as OperationDag[];
    expect(ops.map((o) => o.id)).toEqual(['alpha.1', 'beta.1', 'theirs.1']);
    expect(ops[0].status).toBe('complete');
  });

  it('19e60859: an unchanged working copy yields exactly the fresh document', () => {
    const base = makeDag();
    const fresh = clone(base);
    fresh.description = 'theirs';
    expect(mergeDagChanges(base, clone(base), fresh)).toEqual(fresh);
  });

  it('19e60859: a working-copy edit to a dispatch_log entry replaces that entry in place; an entry already present is not duplicated', () => {
    const base = makeDag();
    base.dispatch_log.push(logEntry('e1'));
    const working = clone(base);
    working.dispatch_log[0].notes.push({ level: 'info', text: 'annotated' });
    const fresh = clone(base);

    const merged = mergeDagChanges(base, working, fresh);
    expect(merged.dispatch_log).toHaveLength(1);
    expect(merged.dispatch_log[0].notes).toHaveLength(1);

    // Re-applying the same delta onto a document that already contains it is idempotent.
    expect(mergeDagChanges(base, working, merged).dispatch_log).toHaveLength(1);
  });

  it('19e60859: does not mutate its inputs', () => {
    const base = makeDag();
    const working = clone(base);
    working.dispatch_log.push(logEntry('mine'));
    const fresh = clone(base);
    const freshBefore = clone(fresh);
    const workingBefore = clone(working);
    mergeDagChanges(base, working, fresh);
    expect(fresh).toEqual(freshBefore);
    expect(working).toEqual(workingBefore);
  });
});
