/**
 * guards: a closed stderr turns a typed host failure into an EPIPE crash
 * tier: P
 * cites: stderr and signal lifecycle audit, 2026-12
 * gap: This cannot be observed at tier S because EPIPE comes from a real pipe whose reader is gone.
 */
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

const BIN = path.resolve(__dirname, '../../dist/bin');

function exitCode(
  bin: string,
  stderr: 'read' | 'closed',
): Promise<number | null> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'stealth-stderr-'));
  const child = spawn(
    process.execPath,
    [path.join(BIN, bin), '--no-such-flag'],
    {
      cwd: home,
      env: { ...process.env, HOME: home },
      stdio: ['ignore', 'ignore', 'pipe'],
    },
  );
  if (stderr === 'closed') child.stderr?.destroy();
  else child.stderr?.resume();
  return new Promise((done) =>
    child.once('exit', (code) => {
      fs.rmSync(home, { recursive: true, force: true });
      done(code);
    }),
  );
}

describe.each(['mcp.js', 'cli.js'])('%s with a closed stderr', (bin) => {
  it('exits with the same status as with a reader', async () => {
    const expected = await exitCode(bin, 'read');
    expect(expected).not.toBe(1);
    expect(await exitCode(bin, 'closed')).toBe(expected);
  }, 30_000);
});
