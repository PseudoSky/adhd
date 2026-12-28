/**
 * guards: `serve` dies on SIGHUP without closing its store and transport
 * tier: P
 * cites: stderr and signal lifecycle audit, 2026-12
 * gap: This cannot be observed at tier S because only a real process has a default SIGHUP disposition to override.
 */
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { DIST_INDEX } from '../helpers/spawn-mcp-host.js';

const REPO_ROOT = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  '..',
);
const TMP = join(REPO_ROOT, 'tmp', 'backlog');

describe('backlog serve --transport mcp', () => {
  it('exits 0 on SIGHUP', async () => {
    mkdirSync(TMP, { recursive: true });
    const root = mkdtempSync(join(TMP, 'sighup-'));
    const child = spawn(
      process.execPath,
      [DIST_INDEX, 'serve', '--transport', 'mcp'],
      {
        cwd: root,
        env: {
          PATH: process.env['PATH'],
          HOME: root,
          ADHD_BACKLOG_DATABASE_PATH: join(root, 'sighup.db'),
        },
        stdio: ['pipe', 'pipe', 'ignore'],
      },
    );
    try {
      const exited = new Promise((done) =>
        child.once('exit', (code, signal) => done({ code, signal })),
      );
      const ready = new Promise((done) => child.stdout?.once('data', done));
      child.stdin?.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'hup', version: '0' },
          },
        }) + '\n',
      );
      await ready;
      child.kill('SIGHUP');
      expect(await exited).toEqual({ code: 0, signal: null });
    } finally {
      child.kill('SIGKILL');
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);
});
