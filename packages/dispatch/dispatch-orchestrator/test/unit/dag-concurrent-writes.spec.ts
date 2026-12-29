/**
 * dag-concurrent-writes.spec.ts — 19e60859 AC1: an authoring edit landed by
 * another process while a dispatch cycle is in flight must still be present
 * when the cycle ends.
 *
 * Defect (19e60859): `orchestrateCycle` loaded dag.json once at cycle start,
 * mutated that in-memory copy across a dispatch that can run for minutes, and
 * then persisted the WHOLE document with `client.saveDag(dag)` — so every edit
 * another writer landed in the meantime was silently overwritten. Fix:
 * persistence applies the run's own delta to a freshly re-read document inside
 * the serializer's write-locked read-modify-write (sibling item 91f591cf,
 * `IDagSerializer.update(mutator)`).
 *
 * qa-variance:
 *   failure mode guarded: a concurrent writer's committed edit is lost by a run's save;
 *   tier S (real `createJsonFileSerializer` on a real dag.json, real `DagClient`, real
 *   optimizer; the dispatched unit is held open by a latch on the runner boundary, so there
 *   is no sleep and no wall-clock race). "Process B" is an independent client/serializer
 *   pair over the same file: the same lost-update window as a second OS process, since the
 *   defect is the stale in-memory copy, not the process boundary (the cross-OS-process lock
 *   protocol is proven in dispatch-serializer-json's write-lock spec).
 *   red: recorded in the 19e60859 return (both cases fail on the pre-fix code).
 *
 * guards: a concurrent writer's committed edit is lost when a dispatch cycle saves
 * tier: S
 * cites: backlog 19e60859 AC1
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

import type {
  DagJson,
  DispatchLogEntry,
  DispatchUnit,
  MilestoneDag,
  OperationDag,
  PartialBinding,
} from '@adhd/dispatch-base-spec';
import { createDagClient } from '@adhd/dispatch-core-client';
import { createJsonFileSerializer } from '@adhd/dispatch-serializer-json';
import { snapshot, optimize } from '@adhd/dispatch-core-optimizer';

import { MockAgentRunner } from '../../src/lib/mock-agent-runner.js';
import {
  orchestrateCycle,
  type OrchestratorDeps,
} from '../../src/lib/orchestrator.js';

const TMP_ROOT = path.join(
  process.cwd(),
  'tmp',
  'dispatch-orchestrator',
  'dag-concurrent-writes-spec',
);

beforeAll(() => {
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
  fs.mkdirSync(TMP_ROOT, { recursive: true });
});

afterAll(() => {
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

function binding(): PartialBinding {
  return {
    providerType: 'claudecli',
    modelRef: 'claude-sonnet-test',
    timeoutMs: 30000,
    retryConfig: { retries: 0, minTimeout: 0, maxTimeout: 0, factor: 1 },
  };
}

function milestone(overrides: Partial<MilestoneDag> = {}): MilestoneDag {
  return {
    description: 'test milestone',
    authored_by: 'test',
    pending: null,
    triggered_by: null,
    phase: 'test',
    depends_on: [],
    agent: 'workflow-researcher',
    model: 'Sonnet',
    effort: 'medium',
    two_stage: false,
    read_only: [],
    guard: 'exit 0',
    ...overrides,
  };
}

function operation(): OperationDag {
  return {
    id: 'a.1',
    milestone: 'a',
    depends_on: [],
    type: 'generative',
    action: 'create',
    file: null,
    symbol: null,
    provenance: 'manual',
    confidence: 'documented',
    audit_check: null,
    criteria: [],
    tool: null,
    args: null,
    guard: null,
    to_file: null,
    to_symbol: null,
    ki_estimate: 100,
    ki_source: 'estimate',
    authored_by: 'test',
    status: 'pending',
    shape: {
      kind: 'doc',
      description: 'do the thing',
      objective: 'the thing is done',
      required_sections: [],
    },
  };
}

function makeDag(): DagJson {
  return {
    schema_version: 5,
    plan_kind: 'greenfield',
    description: 'original description',
    problem: 'test',
    approach: 'test',
    executor: 'test',
    phases: ['test'],
    terminal: 'a',
    optimization: {
      sentinel_fanout: {
        enabled: false,
        write_multiplier: 1.25,
        read_multiplier: 0.1,
        hit_probability: 0.9,
      },
      b_per_tier: {},
      context_window_per_tier: {},
      context_window_override: null,
      b_override: null,
    },
    providers: { Sonnet: binding() },
    effort_max_tokens: { medium: 4096, high: 8192 },
    milestones: { a: milestone() },
    operations: [operation()],
    dispatch_log: [],
  };
}

/** A one-shot latch: `wait()` blocks until `open()` is called. */
function latch(): { wait: Promise<void>; open: () => void } {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

/**
 * Runner whose `fire()` signals that the unit is in flight and then blocks on a
 * latch — the deterministic stand-in for "the dispatched unit takes minutes".
 */
class HeldRunner extends MockAgentRunner {
  readonly inFlight = latch();
  readonly release = latch();
  constructor(
    debugDir: string,
    private readonly outcome: 'complete' | 'throw',
  ) {
    super({ debugDir });
  }
  override async fire(unit: DispatchUnit): Promise<{ taskId: string }> {
    this.inFlight.open();
    await this.release.wait;
    if (this.outcome === 'throw') {
      throw new Error('19e60859 injected fire() failure');
    }
    return super.fire(unit);
  }
}

async function scenario(
  name: string,
  outcome: 'complete' | 'throw',
): Promise<{ dagPath: string; deps: OrchestratorDeps; runner: HeldRunner }> {
  const dir = path.join(TMP_ROOT, name);
  fs.mkdirSync(dir, { recursive: true });
  const dagPath = path.join(dir, 'dag.json');
  await createDagClient(createJsonFileSerializer(dagPath)).saveDag(makeDag());
  const runner = new HeldRunner(path.join(dir, 'mock-debug'), outcome);
  let n = 0;
  const deps: OrchestratorDeps = {
    client: createDagClient(createJsonFileSerializer(dagPath)),
    optimizer: { snapshot, optimize },
    runner,
    clock: () => '2026-01-01T00:00:00Z',
    idFactory: () => `test-dispatch-${n++}`,
    sleep: async () => {
      /* zero-delay */
    },
    poll: { intervalMs: 0, timeoutMs: 0 },
    continueOnError: true,
  };
  return { dagPath, deps, runner };
}

/**
 * "Process B": an independent client over the same dag.json lands an authoring
 * edit (a new milestone and a changed top-level field) while the cycle's unit
 * is in flight. Uses only load()+saveDag() so the same test body is valid
 * against the pre-fix code, where the run's save is the lost-update victim.
 */
async function concurrentAuthoringEdit(dagPath: string): Promise<void> {
  const other = createDagClient(createJsonFileSerializer(dagPath));
  const dag = await other.load();
  dag.description = 'edited by process B';
  dag.milestones['added-by-b'] = milestone({
    description: 'authored by process B during the run',
    authored_by: 'process-b',
    agent: null,
    guard: null,
  });
  await other.saveDag(dag);
}

async function reload(dagPath: string): Promise<DagJson> {
  return createDagClient(createJsonFileSerializer(dagPath)).load();
}

describe("19e60859 AC1: orchestrateCycle does not lose a concurrent writer's edit", () => {
  it('19e60859 AC1: an authoring edit landed during the in-flight unit is still present after the cycle persists the run', async () => {
    const { dagPath, deps, runner } = await scenario(
      'edit-survives-run',
      'complete',
    );

    const cycle = orchestrateCycle(deps);
    await runner.inFlight.wait;
    await concurrentAuthoringEdit(dagPath);
    runner.release.open();
    const result = await cycle;
    expect(result.persisted).toBe(true);

    const after = await reload(dagPath);
    // B's edits survive the run's persistence.
    expect(after.description).toBe('edited by process B');
    expect(after.milestones['added-by-b']?.authored_by).toBe('process-b');
    // The run's own write landed too: its dispatch_log entry with the op result.
    expect(after.dispatch_log).toHaveLength(1);
    const entry = after.dispatch_log[0] as DispatchLogEntry;
    expect(entry.results.find((r) => r.op_id === 'a.1')?.status).toBe(
      'complete',
    );
  });

  it('19e60859 AC1: an authoring edit landed during a unit that then FAILS is still present after the failure entry is persisted', async () => {
    const { dagPath, deps, runner } = await scenario(
      'edit-survives-failure',
      'throw',
    );

    const cycle = orchestrateCycle(deps);
    await runner.inFlight.wait;
    await concurrentAuthoringEdit(dagPath);
    runner.release.open();
    await cycle;

    const after = await reload(dagPath);
    expect(after.description).toBe('edited by process B');
    expect(after.milestones['added-by-b']?.authored_by).toBe('process-b');
    expect(after.dispatch_log).toHaveLength(1);
    const entry = after.dispatch_log[0] as DispatchLogEntry;
    expect(
      entry.notes.some((n) =>
        n.text.includes('19e60859 injected fire() failure'),
      ),
    ).toBe(true);
  });
});
