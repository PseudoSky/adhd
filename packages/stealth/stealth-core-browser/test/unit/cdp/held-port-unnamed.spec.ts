/**
 * guards: where the process table cannot name a port's listener (no lsof and no fuser), a non-DevTools listener
 * that answers HTTP was read as a free port, so the launch spawned Chrome onto it (backlog 852812bf).
 * Tier: S. An in-process HTTP stub on an ephemeral port answers the real answersHttp and isChromeReachable (no mock of
 * either); the ProcessProbe is injected with no pid, which is the no-lsof case. child_process is spied: nothing spawns.
 * Gap statement: not applicable (tier S).
 * Cites: backlog 852812bf · "a non-DevTools listener on the CDP port is refused even when lsof and fuser are absent".
 * Red run: with the unnamedListener fallback removed from selectLaunchPort, the first test fails on
 * `expect(err).toMatchObject({ code: 'PORT_HELD_BY_OTHER_PROCESS' })` (the launch proceeds to spawn).
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ spawn: vi.fn(), execSync: vi.fn(() => '') }));

vi.mock('node:child_process', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  spawn: m.spawn,
  execSync: m.execSync,
}));

import {
  ensureChromeRunning,
  selectLaunchPort,
  type ProcessProbe,
} from '../../../src/lib/cdp/browser.js';

const PROFILE = '/fake/profile';

/** A probe that names no pid for any port: the process table is unreadable (no lsof, no fuser). */
const noPidProbe: ProcessProbe = {
  listeners: () => [],
  commandLine: () => null,
  groupOf: () => null,
};

let server: Server;
let port: number;

beforeEach(async () => {
  server = createServer((_req, res) => {
    res.statusCode = 404;
    res.end('Not Found');
  });
  await new Promise<void>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve()),
  );
  port = (server.address() as AddressInfo).port;
  m.spawn.mockClear();
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe('backlog 852812bf · a non-DevTools HTTP listener is a holder even when the process table cannot name it', () => {
  it('a pinned port answering HTTP 404 with no readable pid is refused with PORT_HELD_BY_OTHER_PROCESS and no spawn', async () => {
    const err = await ensureChromeRunning({
      port,
      chromePath: '/fake/chrome',
      profileDir: PROFILE,
      probe: noPidProbe,
    }).catch((e: unknown) => e);

    expect(err).toMatchObject({ code: 'PORT_HELD_BY_OTHER_PROCESS' });
    expect((err as { detail?: unknown }).detail).toMatchObject({
      port,
      holderPid: null,
      holderCommand: null,
    });
    expect(m.spawn).not.toHaveBeenCalled();
  });

  it('a pinned port that nothing listens on (connection refused) is free even with no readable pid', async () => {
    const closed = await new Promise<number>((resolve) => {
      const probe = createServer();
      probe.listen(0, '127.0.0.1', () => {
        const p = (probe.address() as AddressInfo).port;
        probe.close(() => resolve(p));
      });
    });

    await expect(
      selectLaunchPort({
        port: closed,
        profileDir: PROFILE,
        probe: noPidProbe,
      }),
    ).resolves.toEqual({ port: closed, reachable: false });
  });
});
