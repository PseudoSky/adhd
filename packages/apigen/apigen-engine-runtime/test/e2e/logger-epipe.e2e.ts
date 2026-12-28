/**
 * guards: createLogger() hangs or crashes a process whose stderr cannot be written
 * tier: P
 * cites: apigen-engine-runtime CHANGELOG 0.3.7
 * gap: This cannot be observed at tier S because only a real process has a real stderr pipe that can fill or close.
 *
 * A process that logs through createLogger() must still terminate when its
 * stderr reader is gone, and logging must not throw when fd 2 cannot be written.
 *
 * Each case runs a real child node process that loads the real logger.ts
 * (transpiled, pino unmodified) and is given a bounded deadline to exit.
 */
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import ts from 'typescript';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const ROOT = path.resolve(__dirname, '../../../../..');
const SCRATCH_PARENT = path.join(ROOT, 'tmp', 'apigen-engine-runtime');
const DEADLINE_MS = 8000;
const LINES = 2000;

let scratch: string;

beforeAll(() => {
  fs.mkdirSync(SCRATCH_PARENT, { recursive: true });
  scratch = fs.mkdtempSync(path.join(SCRATCH_PARENT, 'logger-epipe-'));
  const source = fs.readFileSync(
    path.resolve(__dirname, '../../src/lib/logger.ts'),
    'utf8',
  );
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  });
  fs.writeFileSync(path.join(scratch, 'logger.js'), outputText);
  fs.writeFileSync(
    path.join(scratch, 'child.js'),
    `const { createLogger } = require('./logger.js');
const logger = createLogger({ format: process.argv[3] || 'json' });
const scenario = process.argv[2];
process.stdin.once('data', () => {
  process.stdin.destroy();
  if (scenario === 'burst') {
    for (let i = 0; i < ${LINES}; i++) logger.info('x'.repeat(1024));
  } else {
    logger.info('first');
    logger.info('second');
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

type Stderr = 'closed-by-reader' | 'never-read' | 'read-only-fd' | 'read';

function run(
  scenario: 'exit' | 'throw' | 'burst',
  stderr: Stderr,
  format: 'json' | 'pretty' = 'json',
): Promise<{ code: number | null; hung: boolean; lines: number }> {
  let readOnly: number | undefined;
  if (stderr === 'read-only-fd') {
    const file = path.join(scratch, 'read-only');
    fs.writeFileSync(file, '');
    readOnly = fs.openSync(file, 'r');
  }
  const child = spawn(
    process.execPath,
    [path.join(scratch, 'child.js'), scenario, format],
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

describe('createLogger on a stderr that cannot be written', () => {
  it('process.exit() terminates after the stderr reader closed', async () => {
    expect(await run('exit', 'closed-by-reader')).toMatchObject({
      hung: false,
      code: 0,
    });
  }, 20_000);

  it('an uncaught exception terminates after the stderr reader closed', async () => {
    expect(await run('throw', 'closed-by-reader')).toMatchObject({
      hung: false,
      code: 1,
    });
  }, 20_000);

  it('logging does not throw or hang when the write fails with a non-EPIPE error', async () => {
    expect(await run('exit', 'read-only-fd')).toMatchObject({
      hung: false,
      code: 0,
    });
  }, 20_000);

  it('process.exit() terminates when a live reader never reads stderr', async () => {
    expect(await run('burst', 'never-read')).toMatchObject({
      hung: false,
      code: 0,
    });
  }, 20_000);

  it('delivers every line to a live reader when the process exits at once', async () => {
    expect(await run('burst', 'read')).toMatchObject({
      hung: false,
      code: 0,
      lines: LINES,
    });
  }, 20_000);
});

describe('createLogger pretty format on a stderr that cannot be written', () => {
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

  it('delivers every line to a live reader when the process exits at once', async () => {
    const result = await run('burst', 'read', 'pretty');
    expect(result).toMatchObject({ hung: false, code: 0 });
    expect(result.lines).toBeGreaterThanOrEqual(LINES);
  }, 20_000);
});
