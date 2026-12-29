/**
 * guards: a policy server that wrote a diagnostic never exits while its stderr is unread, and crashes when it is closed
 * tier: P
 * cites: stderr and signal lifecycle audit, 2026-12
 * gap: This cannot be observed at tier S because queued writes and EPIPE need a real pipe held by a real process.
 */
import { execFileSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const ROOT = path.resolve(__dirname, '../../..');
let dir: string;

beforeAll(() => {
  // Under node_modules so the copy resolves this package's dependencies.
  dir = fs.mkdtempSync(path.join(ROOT, 'node_modules', '.stderr-e2e-'));
  fs.cpSync(path.join(ROOT, 'dist'), dir, { recursive: true });
  // A stale artifact makes start-up write a diagnostic to stderr.
  const ir = path.join(dir, 'api.ir.json');
  const baked = JSON.parse(fs.readFileSync(ir, 'utf8')) as Record<
    string,
    unknown
  >;
  fs.writeFileSync(ir, JSON.stringify({ ...baked, extractorVersion: 'stale' }));
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

/** A blocking write end of a pipe that is already full and is never read. */
function fullPipe(): { fd: number; close: () => void } {
  const fifo = path.join(dir, `fifo-${Math.random().toString(36).slice(2)}`);
  execFileSync('mkfifo', [fifo]);
  const hold = fs.openSync(fifo, fs.constants.O_RDWR | fs.constants.O_NONBLOCK);
  for (const size of [65536, 1]) {
    const chunk = Buffer.alloc(size, 'x');
    try {
      for (;;) fs.writeSync(hold, chunk);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EAGAIN') throw e;
    }
  }
  const fd = fs.openSync(fifo, 'w');
  return {
    fd,
    close: () => {
      fs.closeSync(fd);
      fs.closeSync(hold);
    },
  };
}

const request = (id: number, method: string) =>
  JSON.stringify({
    jsonrpc: '2.0',
    id,
    method,
    params: {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'p', version: '1' },
    },
  }) + '\n';

describe.each(['unread', 'closed'] as const)(
  'adhd-policy-mcp with stderr %s',
  (mode) => {
    it.each(['SIGTERM', 'eof'] as const)(
      'keeps serving, then exits 0 on %s',
      async (end) => {
        const pipe = mode === 'unread' ? fullPipe() : undefined;
        const child = spawn(process.execPath, [path.join(dir, 'mcp.js')], {
          cwd: dir,
          env: { PATH: process.env['PATH'], HOME: dir },
          stdio: ['pipe', 'pipe', pipe?.fd ?? 'pipe'],
        });
        if (mode === 'closed') child.stderr?.destroy();
        try {
          let out = '';
          child.stdout?.on('data', (c) => (out += String(c)));
          const exited = new Promise((done) =>
            child.once('exit', (code) => done(code)),
          );
          child.stdin?.write(request(1, 'initialize'));
          await expect.poll(() => out, { timeout: 30_000 }).toContain('"id":1');
          // Longer than the shutdown grace period: nothing may end a live server.
          await new Promise((r) => setTimeout(r, 4_000));
          child.stdin?.write(request(2, 'tools/list'));
          await expect.poll(() => out).toContain('"id":2');
          if (end === 'eof') child.stdin?.end();
          else child.kill(end);
          expect(
            await Promise.race([
              exited,
              new Promise((r) => setTimeout(() => r('hung'), 10_000)),
            ]),
          ).toBe(0);
        } finally {
          child.kill('SIGKILL');
          pipe?.close();
        }
      },
      60_000,
    );
  },
);
