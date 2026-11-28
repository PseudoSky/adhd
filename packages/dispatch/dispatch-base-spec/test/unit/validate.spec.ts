import { describe, it, expect } from 'vitest';
import { describeNonDispatchDag, isPlanStateMachineDag, validateDagJson, validateSnapshot } from '../../src/lib/validate.js';
import { migrateDag, upgradeDagToCurrent } from '../../src/lib/migrate.js';
import type { ValidationError } from '../../src/lib/types.js';

function miniDag(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    description: 'test',
    problem: 'test',
    approach: 'test',
    executor: 'test',
    schema_version: 5,
    plan_kind: 'greenfield',
    phases: ['test'],
    terminal: 'a',
    dispatch_log: [],
    optimization: {},
    providers: {},
    effort_max_tokens: {},
    milestones: {
      a: {
        description: 'a',
        depends_on: [],
        authored_by: 'test',
        phase: 'test',
        read_only: [],
      },
    },
    operations: [],
    ...overrides,
  };
}

describe('validateDagJson', () => {
  it('rejects non-object root', () => {
    expect(validateDagJson('not').valid).toBe(false);
  });
  it('rejects missing fields', () => {
    expect(validateDagJson({ schema_version: 5 }).valid).toBe(false);
  });
  it('rejects invalid plan_kind', () => {
    expect(validateDagJson(miniDag({ plan_kind: 'invalid' })).valid).toBe(
      false
    );
  });
  it('catches cycle', () => {
    const d = miniDag({
      milestones: {
        a: {
          description: 'a',
          depends_on: ['b'],
          authored_by: 't',
          phase: 't',
          read_only: [],
        },
        b: {
          description: 'b',
          depends_on: ['a'],
          authored_by: 't',
          phase: 't',
          read_only: [],
        },
      },
    });
    const r = validateDagJson(d);
    expect(r.valid).toBe(false);
    expect(
      r.errors.some((e: ValidationError) => e.message.includes('cycle'))
    ).toBe(true);
  });
  it('catches missing terminal ref', () => {
    expect(validateDagJson(miniDag({ terminal: 'nonexistent' })).valid).toBe(
      false
    );
  });
  it('catches orphan op', () => {
    const d = miniDag({
      operations: [
        {
          id: 'op.1',
          milestone: 'nonexistent',
          depends_on: [],
          type: 'generative',
          action: 'create',
          authored_by: 't',
          status: 'pending',
        },
      ],
    });
    expect(validateDagJson(d).valid).toBe(false);
  });
  it('catches invalid model tier', () => {
    const d = miniDag({
      milestones: {
        a: {
          description: 'a',
          depends_on: [],
          authored_by: 't',
          phase: 't',
          model: 'GPT5',
          read_only: [],
        },
      },
    });
    expect(validateDagJson(d).valid).toBe(false);
  });
  it('catches invalid shape kind', () => {
    const d = miniDag({
      operations: [
        {
          id: 'op.1',
          milestone: 'a',
          depends_on: [],
          type: 'generative',
          action: 'create',
          authored_by: 't',
          status: 'pending',
          shape: { kind: 'not-a-kind' },
        },
      ],
    });
    expect(validateDagJson(d).valid).toBe(false);
  });
  it('catches invalid op/kind combo', () => {
    const d = miniDag({
      operations: [
        {
          id: 'op.1',
          milestone: 'a',
          depends_on: [],
          type: 'generative',
          action: 'create',
          authored_by: 't',
          status: 'pending',
          shape: {
            kind: 'interface',
            ops: [{ op: 'add-column', target: 'x', to: 'string' }],
          },
        },
      ],
    });
    expect(validateDagJson(d).valid).toBe(false);
  });
  it('catches missing op dep', () => {
    const d = miniDag({
      operations: [
        {
          id: 'op.1',
          milestone: 'a',
          depends_on: ['op.999'],
          type: 'generative',
          action: 'create',
          authored_by: 't',
          status: 'pending',
        },
      ],
    });
    expect(validateDagJson(d).valid).toBe(false);
  });
  it('validates minimal correct dag', () => {
    expect(validateDagJson(miniDag()).valid).toBe(true);
  });

  describe('dispatch_log turns (DEBT-DISPATCH-008: Turn.model_calls)', () => {
    function dagWithTurns(turns: unknown[]): Record<string, unknown> {
      return miniDag({
        dispatch_log: [
          {
            id: 'd-1',
            kind: 'execution',
            provider: 'anthropic',
            model: 'claude-sonnet-5',
            agent: 'test-agent',
            effort: 'medium',
            started_at: '2026-01-01T00:00:00Z',
            completed_at: '2026-01-01T00:05:00Z',
            operations: ['a.guard'],
            turns,
            results: [],
            notes: [],
          },
        ],
      });
    }

    it('accepts a turn without model_calls (backward compatible with every pre-existing dag.json)', () => {
      const r = validateDagJson(
        dagWithTurns([
          { turn: 1, input_tokens: 100, output_tokens: 50, t: '2026-01-01T00:01:00Z' },
        ])
      );
      expect(r.valid).toBe(true);
    });

    it('accepts a turn with model_calls set', () => {
      const r = validateDagJson(
        dagWithTurns([
          {
            turn: 1,
            input_tokens: 100,
            output_tokens: 50,
            t: '2026-01-01T00:01:00Z',
            model_calls: 3,
          },
        ])
      );
      expect(r.valid).toBe(true);
    });

    it('accepts a turn with model_calls: null', () => {
      const r = validateDagJson(
        dagWithTurns([
          {
            turn: 1,
            input_tokens: 100,
            output_tokens: 50,
            t: '2026-01-01T00:01:00Z',
            model_calls: null,
          },
        ])
      );
      expect(r.valid).toBe(true);
    });

    it('rejects a non-numeric model_calls', () => {
      const r = validateDagJson(
        dagWithTurns([
          {
            turn: 1,
            input_tokens: 100,
            output_tokens: 50,
            t: '2026-01-01T00:01:00Z',
            model_calls: 'three',
          },
        ])
      );
      expect(r.valid).toBe(false);
      expect(r.errors.some((e) => e.path.includes('model_calls'))).toBe(true);
    });

    it('rejects a malformed turn (missing input_tokens) independent of model_calls', () => {
      const r = validateDagJson(
        dagWithTurns([{ turn: 1, output_tokens: 50, t: '2026-01-01T00:01:00Z' }])
      );
      expect(r.valid).toBe(false);
      expect(r.errors.some((e) => e.path.includes('input_tokens'))).toBe(true);
    });

    it('rejects a non-array turns field', () => {
      const d = miniDag({
        dispatch_log: [
          {
            id: 'd-1',
            kind: 'execution',
            provider: 'anthropic',
            model: 'claude-sonnet-5',
            agent: 'test-agent',
            effort: 'medium',
            started_at: '2026-01-01T00:00:00Z',
            completed_at: '2026-01-01T00:05:00Z',
            operations: ['a.guard'],
            turns: 'not-an-array',
            results: [],
            notes: [],
          },
        ],
      });
      const r = validateDagJson(d);
      expect(r.valid).toBe(false);
      expect(r.errors.some((e) => e.path.includes('.turns'))).toBe(true);
    });
  });

  describe('dispatch_log[].provider (DEBT-DISPATCH-019)', () => {
    function dagWithProvider(provider: unknown): Record<string, unknown> {
      return miniDag({
        dispatch_log: [
          {
            id: 'd-1',
            kind: 'execution',
            provider,
            model: 'claude-sonnet-5',
            agent: 'test-agent',
            effort: 'medium',
            started_at: '2026-01-01T00:00:00Z',
            completed_at: '2026-01-01T00:05:00Z',
            operations: ['a.guard'],
            turns: [],
            results: [],
            notes: [],
          },
        ],
      });
    }

    it('rejects an unrecognized provider value', () => {
      const r = validateDagJson(dagWithProvider('not-a-real-provider'));
      expect(r.valid).toBe(false);
      expect(
        r.errors.some((e) => e.path === 'dispatch_log[d-1].provider')
      ).toBe(true);
    });

    it('accepts provider: teammate (real production value)', () => {
      const r = validateDagJson(dagWithProvider('teammate'));
      expect(r.valid).toBe(true);
    });

    it('accepts provider: claudecli (real production value)', () => {
      const r = validateDagJson(dagWithProvider('claudecli'));
      expect(r.valid).toBe(true);
    });

    it('accepts every documented provider value', () => {
      for (const provider of [
        'anthropic',
        'openai',
        'deepseek',
        'google',
        'local',
        'claudecli',
        'teammate',
      ]) {
        const r = validateDagJson(dagWithProvider(provider));
        expect(r.valid, `provider=${provider} should be valid`).toBe(true);
      }
    });

    it('rejects a missing provider field', () => {
      const d = dagWithProvider('anthropic');
      const entry = (d['dispatch_log'] as Record<string, unknown>[])[0];
      delete entry['provider'];
      const r = validateDagJson(d);
      expect(r.valid).toBe(false);
      expect(
        r.errors.some((e) => e.path === 'dispatch_log[d-1].provider')
      ).toBe(true);
    });
  });
});

const baseSnap = {
  snapshot_at: '2026-01-01T00:00:00Z',
  snapshot_version: 1,
  plan: 'test',
  schema_version: 5,
  plan_kind: 'greenfield',
  description: 'test',
  problem: 'test',
  approach: 'test',
  executor: 'test',
  phases: ['test'],
  terminal: 'a',
  optimization: {
    sentinel_fanout: {
      enabled: true,
      write_multiplier: 1.25,
      read_multiplier: 0.1,
      hit_probability: 0.9,
    },
    b_per_tier: {},
    context_window_per_tier: {},
    b_eff_per_tier: {},
    context_window_override: null,
    b_override: null,
  },
  milestones: {
    a: {
      description: 'a',
      authored_by: 't',
      pending: null,
      triggered_by: null,
      phase: 't',
      depends_on: [],
      agent: null,
      model: null,
      effort: null,
      two_stage: false,
      read_only: [],
      guard: null,
      context: 'ctx/a.md',
      wave: 0,
      eligible: true,
      status: 'pending',
      started_at: null,
      completed_at: null,
      guard_result: null,
      guard_output: null,
      artifacts: [],
      si_bytes: 0,
      ki_estimate: 0,
      tokens_estimated: null,
      tokens_actual: null,
    },
  },
  operations: [],
  pairwise_overlap: {},
  open_questions: [],
};

describe('validateSnapshot', () => {
  it('validates correct snapshot', () => {
    expect(validateSnapshot(baseSnap).valid).toBe(true);
  });
  it('catches D-07 violation', () => {
    const b = JSON.parse(JSON.stringify(baseSnap));
    b.milestones.a.pending = 'q';
    expect(
      validateSnapshot(b).errors.some((e: ValidationError) =>
        e.message.includes('D-07')
      )
    ).toBe(true);
  });
  it('catches invalid status', () => {
    const b = JSON.parse(JSON.stringify(baseSnap));
    b.milestones.a.status = 'bad';
    expect(validateSnapshot(b).valid).toBe(false);
  });
  it('catches negative wave', () => {
    const b = JSON.parse(JSON.stringify(baseSnap));
    b.milestones.a.wave = -1;
    expect(validateSnapshot(b).valid).toBe(false);
  });
  it('rejects missing fields', () => {
    expect(validateSnapshot({}).valid).toBe(false);
  });
});

describe('migrateDag', () => {
  it('migrates v2 to v4', () => {
    const dag: Record<string, unknown> = {
      schema_version: 2,
      description: 'x',
      problem: 'x',
      approach: 'x',
      executor: 'x',
      plan_kind: 'greenfield',
      phases: ['x'],
      terminal: 'a',
      dispatch_log: [],
      nodes: {
        a: { description: 'a', depends_on: [], authored_by: 't', phase: 't' },
      },
      operations: {
        'op.1': {
          id: 'op.1',
          milestone: 'a',
          depends_on: [],
          action: 'create',
        },
      },
    };
    migrateDag(2, 4, dag);
    expect(dag['schema_version']).toBe(4);
    expect(dag['milestones']).toBeDefined();
    expect(dag['nodes']).toBeUndefined();
    expect(Array.isArray(dag['operations'])).toBe(true);
  });
  it('no-op on same version', () => {
    const dag = { schema_version: 4 };
    migrateDag(4, 4, dag);
    expect(dag['schema_version']).toBe(4);
  });
});

describe('5ee17367 validateDagJson names the dispatch DAG shape', () => {
  const planStateMachine = (): Record<string, unknown> => ({
    schema_version: 2,
    title: 'Dispatch Completion',
    plan_kind: 'brownfield',
    phases: ['triage', 'spec'],
    terminal: 'audit-final',
    nodes: {
      triage: { kind: 'audit', phase: 'triage', depends_on: [], guard: 'true' },
      'spec-foundations': { kind: 'work', phase: 'spec', depends_on: ['triage'], guard: 'true' },
    },
  });

  it('5ee17367 AC1: {} is invalid and the errors name top-level milestones and operations', () => {
    const result = validateDagJson({});
    expect(result.valid).toBe(false);
    const text = result.errors.map((e) => e.message).join('\n');
    expect(text).toContain('milestones');
    expect(text).toContain('operations');
  });

  it('5ee17367 AC2: a plan-state-machine plan (schema_version 2, nodes/phases) is reported as such', () => {
    const result = validateDagJson(planStateMachine());
    expect(result.valid).toBe(false);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]?.message).toMatch(/plan-state-machine plan/);
    expect(result.errors[0]?.message).toMatch(/not a dispatch DAG/);
  });

  it('5ee17367 AC2: a legacy v2 dispatch DAG (nodes AND operations) is not mistaken for a plan-state-machine plan', () => {
    const legacy = {
      schema_version: 2,
      phases: ['x'],
      nodes: { a: { description: 'a', depends_on: [], phase: 'x', guard: 'true' } },
      operations: [],
    };
    expect(isPlanStateMachineDag(legacy)).toBe(false);
    upgradeDagToCurrent(legacy);
    expect(legacy).toHaveProperty('milestones');
    expect(legacy).not.toHaveProperty('nodes');
  });

  it('5ee17367 AC3: describeNonDispatchDag gives one message for {} and another for a plan-state-machine plan', () => {
    expect(describeNonDispatchDag({})).toMatch(/milestones.*operations/);
    expect(describeNonDispatchDag(planStateMachine())).toMatch(/plan-state-machine plan/);
  });

  it('5ee17367 AC2: upgradeDagToCurrent leaves a plan-state-machine plan untouched', () => {
    const doc = planStateMachine();
    const before = JSON.stringify(doc);
    upgradeDagToCurrent(doc);
    expect(JSON.stringify(doc)).toBe(before);
  });
});
