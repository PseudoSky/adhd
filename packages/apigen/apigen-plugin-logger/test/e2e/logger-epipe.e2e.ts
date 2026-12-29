/**
 * guards: the logger plugin hangs or crashes a process whose stderr cannot be written
 * tier: P
 * cites: apigen-plugin-logger CHANGELOG 0.2.4
 * gap: This cannot be observed at tier S because only a real process has a real stderr pipe that can fill or close.
 *
 * A process that logs through the logger plugin must still terminate when its
 * stderr reader is gone, and logging must not throw when fd 2 cannot be written.
 *
 * Each case runs a real child node process that loads the real plugin.ts
 * (transpiled, pino unmodified) and is given a bounded deadline to exit.
 */
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import ts from 'typescript';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const ROOT = path.resolve(__dirname, '../../../../..');
const SCRATCH_PARENT = path.join(ROOT, 'tmp', 'apigen-plugin-logger');
const DEADLINE_MS = 8000;
const LINES = 2000;

let scratch: string;

beforeAll(() => {
  fs.mkdirSync(SCRATCH_PARENT, { recursive: true });
  scratch = fs.mkdtempSync(path.join(SCRATCH_PARENT, 'logger-epipe-'));
  const source = fs.readFileSync(
    path.resolve(__dirname, '../../src/lib/plugin.ts'),
    'utf8',
  );
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  });
  fs.writeFileSync(path.join(scratch, 'plugin.js'), outputText);
  fs.writeFileSync(
    path.join(scratch, 'child.js'),
    `// The only @adhd runtime import of plugin.ts; no workspace symlinks exist.
const Module = require('node:module');
const load = Module._load;
Module._load = function (request, ...rest) {
  if (request === '@adhd/apigen-base-errors') return { isApiError: () => false };
  return load.call(this, request, ...rest);
};
const { loggerPlugin, makeLoggerPlugin } = require('./plugin.js');
const [scenario, variant] = process.argv.slice(2);
const plugin =
  variant === 'factory' ? makeLoggerPlugin({ format: 'json' })
  : variant === 'pretty' ? makeLoggerPlugin({ format: 'pretty' })
  : loggerPlugin;
const layer = plugin.capabilities.layer.layer;
const log = (id) =>
  layer({ operation: { id }, ctx: new Map() }, () => Promise.resolve({}));
process.stdin.once('data', () => {
  process.stdin.destroy();
  if (scenario === 'burst') {
    for (let i = 0; i < ${LINES}; i++) log('x'.repeat(1024));
  } else {
    log('first');
    log('second');
  }
  if (scenario === 'throw') throw new Error('crash');
  process.exit(0);
});
process.stdout.write('ready');
`,
  );
});

afterAll(() => {
  if (!scratch?.startsWith(SCRATCH_PARENT + path.sep)) {
    throw new Error(`refusing to remove ${scratch}`);
  }
  fs.rmSync(scratch, { recursive: true, force: true });
});

type Variant = 'default' | 'factory' | 'pretty';
type Stderr = 'closed-by-reader' | 'never-read' | 'read-only-fd' | 'read';

function run(
  scenario: 'exit' | 'throw' | 'burst',
  stderr: Stderr,
  variant: Variant,
): Promise<{ code: number | null; hung: boolean; lines: number }> {
  let readOnly: number | undefined;
  if (stderr === 'read-only-fd') {
    const file = path.join(scratch, 'read-only');
    fs.writeFileSync(file, '');
    readOnly = fs.openSync(file, 'r');
  }
  const child = spawn(
    process.execPath,
    [path.join(scratch, 'child.js'), scenario, variant],
    { stdio: ['pipe', 'pipe', readOnly ?? 'pipe'] },
  );
  if (readOnly !== undefined) fs.closeSync(readOnly);

  return new Promise((resolve) => {
    let hung = false;
    let lines = 0;
    child.stdout?.once('data', () => {
      if (stderr === 'closed-by-reader') child.stderr?.destroy();
      else if (stderr === 'never-read') child.stderr?.pause();
      else {
        child.stderr?.on('data', (chunk: Buffer) => {
          for (const byte of chunk) if (byte === 10) lines++;
        });
      }
      child.stdin?.write('go');
    });
    const timer = setTimeout(() => {
      hung = true;
      child.kill('SIGKILL');
    }, DEADLINE_MS);
    // 'exit', not 'close': an unread stderr pipe never reaches 'close'.
    child.on(stderr === 'never-read' ? 'exit' : 'close', (code) => {
      clearTimeout(timer);
      resolve({ code, hung, lines });
    });
  });
}

describe.each<Variant>(['default', 'factory'])(
  '%s logger plugin on a stderr that cannot be written',
  (variant) => {
    it('process.exit() terminates after the stderr reader closed', async () => {
      expect(await run('exit', 'closed-by-reader', variant)).toMatchObject({
        hung: false,
        code: 0,
      });
    }, 20_000);

    it('an uncaught exception terminates after the stderr reader closed', async () => {
      expect(await run('throw', 'closed-by-reader', variant)).toMatchObject({
        hung: false,
        code: 1,
      });
    }, 20_000);

    it('logging does not throw or hang when the write fails with a non-EPIPE error', async () => {
      expect(await run('exit', 'read-only-fd', variant)).toMatchObject({
        hung: false,
        code: 0,
      });
    }, 20_000);

    it('process.exit() terminates when a live reader never reads stderr', async () => {
      expect(await run('burst', 'never-read', variant)).toMatchObject({
        hung: false,
        code: 0,
      });
    }, 20_000);

    it('delivers every line to a live reader when the process exits at once', async () => {
      expect(await run('burst', 'read', variant)).toMatchObject({
        hung: false,
        code: 0,
        lines: LINES,
      });
    }, 20_000);
  },
);

describe('pretty logger plugin on a stderr that cannot be written', () => {
  it.each(['closed-by-reader', 'never-read'] as const)(
    'process.exit() terminates when stderr is %s',
    async (stderr) => {
      expect(await run('burst', stderr, 'pretty')).toMatchObject({
        hung: false,
        code: 0,
      });
    },
    20_000,
  );
});
