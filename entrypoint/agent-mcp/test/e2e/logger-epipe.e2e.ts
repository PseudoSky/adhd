/**
 * guards: a pino flush on a closed pipe loops instead of throwing EPIPE
 * tier: P
 * cites: agent-mcp CHANGELOG 2.3.20
 * gap: This cannot be observed at tier S because only a real process has a real stderr pipe that can fill or close.
 *
 * A log destination whose reader has gone away must fail, not spin. sonic-boom 4.x retries EPIPE
 * forever inside `flushSync()`; the root `pnpm.overrides` entry holds it at 5.x. Drives the real
 * installed pino in a real child process over a real closed pipe.
 */
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';

const PKG_ROOT = resolve(__dirname, '../..');

const CHILD = `
const pino = require('pino');
const dest = pino.destination({ fd: 1, sync: false, minLength: 4096 });
dest.on('error', () => {});
const logger = pino(dest);
dest.once('ready', () => process.stderr.write('ready\\n'));
process.stdin.once('data', () => {
  logger.info('into a closed pipe');
  try {
    dest.flushSync();
    process.stderr.write('returned\\n');
  } catch (err) {
    process.stderr.write('threw ' + err.code + '\\n');
  }
  process.exit(0);
});
`;

describe('pino destination on a closed pipe', () => {
  it('flushSync throws EPIPE instead of looping', async () => {
    const child = spawn(process.execPath, ['-e', CHILD], { cwd: PKG_ROOT, env: { ...process.env, HOME: PKG_ROOT } });
    let stderr = '';
    const deadline = setTimeout(() => child.kill('SIGKILL'), 10_000);
    try {
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString();
        if (stderr === 'ready\n') {
          child.stdout.once('close', () => child.stdin.write('go'));
          child.stdout.destroy();
        }
      });
      const signal = await new Promise((done) => child.once('close', (_code, sig) => done(sig)));
      // The child ends by itself. pino's exit hook flushes the same dead pipe once more, so the
      // EPIPE also surfaces after the caught one; only the prefix is stable.
      expect(signal).toBeNull();
      expect(stderr).toMatch(/^ready\nthrew EPIPE\n/);
    } finally {
      clearTimeout(deadline);
      child.kill('SIGKILL');
    }
  });
});
