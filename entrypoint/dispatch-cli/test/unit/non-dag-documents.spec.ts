/**
 * non-dag-documents.spec.ts — backlog 5ee17367: `validate`, `eligible` and
 * `status` used to die with a raw `Cannot convert undefined or null to object`
 * on any file without `operations` (`{}`, plan-state-machine plans). Every
 * command now judges the file's shape and says the same thing about it.
 *
 * guards: a file that is not a dispatch DAG makes a core command throw a raw TypeError instead of reporting its shape
 * tier: S
 * cites: backlog 5ee17367
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

import {
  eligibleCore,
  optimizeCore,
  snapshotCore,
  statusCore,
  validateCore,
} from '../../src/lib/core.js';

const TMP_ROOT = path.join(
  process.cwd(),
  'tmp',
  'dispatch-cli',
  'non-dag-documents-spec',
);
const EMPTY_PATH = path.join(TMP_ROOT, 'empty.json');
const PSM_PATH = path.join(TMP_ROOT, 'plan-state-machine.json');

const PLAN_STATE_MACHINE = {
  schema_version: 2,
  title: 'Dispatch Completion',
  plan_kind: 'brownfield',
  phases: ['triage', 'spec'],
  terminal: 'audit-final',
  nodes: {
    triage: { kind: 'audit', phase: 'triage', depends_on: [], guard: 'true' },
    'spec-foundations': {
      kind: 'work',
      phase: 'spec',
      depends_on: ['triage'],
      guard: 'true',
    },
  },
};

beforeAll(() => {
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  fs.writeFileSync(EMPTY_PATH, '{}', 'utf8');
  fs.writeFileSync(PSM_PATH, JSON.stringify(PLAN_STATE_MACHINE), 'utf8');
});

afterAll(() => {
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

describe('5ee17367 validateCore on documents that are not dispatch DAGs', () => {
  it('5ee17367 AC1: {} is a ValidationResult with valid:false naming top-level milestones and operations', async () => {
    const result = await validateCore(EMPTY_PATH);
    expect(result.valid).toBe(false);
    const text = result.errors.map((e) => e.message).join('\n');
    expect(text).toContain('"milestones"');
    expect(text).toContain('"operations"');
  });

  it('5ee17367 AC2: a plan-state-machine plan is reported as a plan-state-machine plan', async () => {
    const result = await validateCore(PSM_PATH);
    expect(result.valid).toBe(false);
    expect(result.errors[0]?.message).toMatch(/plan-state-machine plan/);
  });
});

describe("5ee17367 AC3 eligible/status/snapshot/optimize give the validator's message", () => {
  const commands = [
    ['eligibleCore', eligibleCore],
    ['statusCore', statusCore],
    ['snapshotCore', snapshotCore],
    ['optimizeCore', optimizeCore],
  ] as const;

  it.each(commands)(
    '5ee17367 AC3: %s on {} rejects with the shape message, not a TypeError',
    async (_name, fn) => {
      const validateMessage = (await validateCore(EMPTY_PATH)).errors.map(
        (e) => e.message,
      );
      const error = await fn(EMPTY_PATH).then(
        () => null,
        (e: unknown) => e as Error,
      );
      expect(error).toBeInstanceOf(Error);
      expect(error?.name).not.toBe('TypeError');
      expect(validateMessage).toContain(error?.message);
    },
  );

  it.each(commands)(
    '5ee17367 AC3: %s on a plan-state-machine plan rejects with the plan-state-machine message',
    async (_name, fn) => {
      const validateMessage = (await validateCore(PSM_PATH)).errors.map(
        (e) => e.message,
      );
      const error = await fn(PSM_PATH).then(
        () => null,
        (e: unknown) => e as Error,
      );
      expect(error).toBeInstanceOf(Error);
      expect(error?.message).toMatch(/plan-state-machine plan/);
      expect(validateMessage).toContain(error?.message);
    },
  );
});
