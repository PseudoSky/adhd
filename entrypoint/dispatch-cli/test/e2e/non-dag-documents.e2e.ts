/**
 * non-dag-documents.e2e.ts — backlog 5ee17367 AC1/AC3, spawned against the BUILT
 * bin (`dist/bin/cli.js`, ADR-0009): `validate`, `eligible` and `status` on a
 * file that is not a dispatch DAG exit 1 with a readable message, never the raw
 * `Cannot convert undefined or null to object`.
 *
 * guards: validate, eligible or status on a non-DAG file crashes with a raw TypeError instead of exiting 1 with a readable message
 * tier: P
 * gap: This cannot be observed at tier S because the exit code and stderr under test are those of the built bin running as its own OS process.
 * cites: backlog 5ee17367 AC1, AC3
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..', '..');
const COMPILED_BIN_PATH = path.join(
  REPO_ROOT,
  'entrypoint',
  'dispatch-cli',
  'dist',
  'bin',
  'cli.js',
);
const TMP_ROOT = path.join(
  REPO_ROOT,
  'tmp',
  'dispatch-cli',
  'non-dag-documents-e2e',
);
const EMPTY_PATH = path.join(TMP_ROOT, 'empty.json');
// A real plan-state-machine plan (schema_version 2, nodes/phases) from the repo.
const PSM_PATH = path.join(
  REPO_ROOT,
  'docs',
  'plan',
  'dispatch-completion',
  'dag.json',
);

beforeAll(() => {
  if (!fs.existsSync(COMPILED_BIN_PATH)) {
    throw new Error(
      `compiled bin not found at ${COMPILED_BIN_PATH} — run \`npx nx run dispatch-cli:build-bin\``,
    );
  }
  if (!fs.existsSync(PSM_PATH))
    throw new Error(`plan-state-machine fixture missing: ${PSM_PATH}`);
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  fs.writeFileSync(EMPTY_PATH, '{}', 'utf8');
});

afterAll(() => {
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

function runBin(args: string[]): {
  status: number | null;
  stdout: string;
  stderr: string;
} {
  const res = spawnSync('node', [COMPILED_BIN_PATH, ...args], {
    encoding: 'utf8',
    timeout: 60_000,
  });
  if (res.error) throw new Error(`spawn failed: ${String(res.error)}`);
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

describe('5ee17367 AC1 validate on {}', () => {
  it('5ee17367 AC1: exits 1 and prints a ValidationResult with valid:false naming milestones and operations', () => {
    const res = runBin(['validate', '--dag-path', EMPTY_PATH]);
    expect(res.status, `stderr:\n${res.stderr}`).toBe(1);
    expect(res.stderr).not.toContain(
      'Cannot convert undefined or null to object',
    );
    const result = JSON.parse(res.stdout.trim()) as {
      valid: boolean;
      errors: Array<{ message: string }>;
    };
    expect(result.valid).toBe(false);
    const text = result.errors.map((e) => e.message).join('\n');
    expect(text).toContain('"milestones"');
    expect(text).toContain('"operations"');
  });
});

describe('5ee17367 AC2/AC3 plan-state-machine plan and eligible/status parity', () => {
  it('5ee17367 AC2: validate on docs/plan/dispatch-completion/dag.json says plan-state-machine plan and exits 1', () => {
    const res = runBin(['validate', '--dag-path', PSM_PATH]);
    expect(res.status, `stderr:\n${res.stderr}`).toBe(1);
    const result = JSON.parse(res.stdout.trim()) as {
      valid: boolean;
      errors: Array<{ message: string }>;
    };
    expect(result.valid).toBe(false);
    expect(result.errors[0]?.message).toMatch(/plan-state-machine plan/);
  });

  it.each(['eligible', 'status'])(
    '5ee17367 AC3: %s on {} exits 1 with the shape message, never a TypeError',
    (cmd) => {
      const res = runBin([cmd, '--dag-path', EMPTY_PATH]);
      expect(res.status, `stdout:\n${res.stdout}`).toBe(1);
      expect(res.stderr).not.toContain(
        'Cannot convert undefined or null to object',
      );
      expect(res.stderr).toContain('"milestones"');
      expect(res.stderr).toContain('"operations"');
    },
  );

  it.each(['eligible', 'status'])(
    '5ee17367 AC3: %s on a plan-state-machine plan exits 1 with the plan-state-machine message',
    (cmd) => {
      const res = runBin([cmd, '--dag-path', PSM_PATH]);
      expect(res.status, `stdout:\n${res.stdout}`).toBe(1);
      expect(res.stderr).toMatch(/plan-state-machine plan/);
    },
  );
});
