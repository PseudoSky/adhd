/**
 * guards: `apigen serve` never becomes ready, or exits early, when its stderr is unread or closed
 * tier: P
 * cites: stderr and signal lifecycle audit, 2026-12
 * gap: This cannot be observed at tier S because the hang needs a real pipe shared with real child processes.
 */
import { spawn } from 'node:child_process';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const CLI = path.resolve(__dirname, '../../dist/index.js');
let dir: string;

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apigen-serve-stderr-'));
  fs.writeFileSync(
    path.join(dir, 'api.ts'),
    'export function add(a: number, b: number): number { return a + b; }\n',
  );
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

const freePort = () =>
  new Promise<number>((done) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => done(port));
    });
  });

const connects = (port: number) =>
  new Promise<boolean>((done) => {
    const s = net.connect(port, '127.0.0.1', () => {
      s.destroy();
      done(true);
    });
    s.on('error', () => done(false));
  });

describe('apigen serve on a stderr that cannot be written', () => {
  it.each(['unread', 'closed'] as const)(
    'becomes ready and exits 0 on SIGTERM with stderr %s',
    async (mode) => {
      const port = await freePort();
      const pipe = mode === 'unread' ? fullPipe() : undefined;
      const child = spawn(
        process.execPath,
        [
          CLI,
          'serve',
          '--source',
          path.join(dir, 'api.ts'),
          '--port',
          String(port),
        ],
        {
          cwd: dir,
          env: { ...process.env, HOME: dir },
          stdio: ['ignore', 'ignore', pipe?.fd ?? 'pipe'],
          detached: true,
        },
      );
      if (mode === 'closed') child.stderr?.destroy();
      try {
        const deadline = Date.now() + 30_000;
        let ready = false;
        while (!ready && child.exitCode === null && Date.now() < deadline) {
          ready = await connects(port);
          if (!ready) await new Promise((r) => setTimeout(r, 200));
        }
        expect(ready).toBe(true);
        const exited = new Promise((done) =>
          child.once('exit', (code) => done(code)),
        );
        child.kill('SIGTERM');
        expect(
          await Promise.race([
            exited,
            new Promise((r) => setTimeout(() => r('hung'), 10_000)),
          ]),
        ).toBe(0);
      } finally {
        // The host children share the group this test created.
        try {
          process.kill(-(child.pid as number), 'SIGKILL');
        } catch {
          /* already gone */
        }
        pipe?.close();
      }
    },
    60_000,
  );
});
