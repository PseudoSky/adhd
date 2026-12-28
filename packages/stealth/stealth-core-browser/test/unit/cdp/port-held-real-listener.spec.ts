/**
 * guards: a non-DevTools HTTP listener on the CDP port (HTTP 404 on every path) reads as "Chrome not running",
 * so ensureChromeRunning spawns Chrome onto the occupied port. The launch then fails with a misleading CDP error.
 * Tier: S. An in-process HTTP stub on an ephemeral port answers the real isChromeReachable (no mock of the
 * reachability check); child_process is spied so no process is spawned or signalled.
 * Gap statement: not applicable (tier S).
 * Cites: backlog c9bb7536 · acceptance "a test with a stub listener on the port that returns 404 yields
 * PORT_HELD_BY_OTHER_PROCESS, and no spawn happens" · "a test with a reachable own Chrome attaches with pid: null and
 * no shutdown" · "a test with a reachable foreign Chrome still refuses with foreign-profile".
 * Red run: with the holder check removed from selectLaunchPort the first test fails on `expect(m.spawn).not.toHaveBeenCalled()`.
 */
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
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
  type ProcessProbe,
} from '../../../src/lib/cdp/browser.js';
import { isChromeReachable } from '../../../src/lib/cdp/targets.js';

const PROFILE = '/fake/profile';
const HOLDER_PID = 4242;
const HOLDER_CMD = '/usr/bin/python3 -m http.server';

type Responder = (req: IncomingMessage, res: ServerResponse) => void;

let server: Server;
let port: number;
let respond: Responder;

/** A probe that reports one listener on the stub's port, with a readable command line. */
function probeFor(commandLine: string | null): ProcessProbe {
  return {
    listeners: (p) => (p === port ? [HOLDER_PID] : []),
    commandLine: (pid) => (pid === HOLDER_PID ? commandLine : null),
    groupOf: () => null,
  };
}

beforeEach(async () => {
  respond = (_req, res) => {
    res.statusCode = 404;
    res.end('Not Found');
  };
  server = createServer((req, res) => respond(req, res));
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

describe('backlog c9bb7536 · a pinned port held by a non-DevTools listener is never launched onto', () => {
  it('a stub listener that answers 404 on every path yields PORT_HELD_BY_OTHER_PROCESS with the holder, and no spawn happens', async () => {
    // Precondition: the stub really is a non-DevTools listener to the reachability check.
    await expect(isChromeReachable(`127.0.0.1:${port}`)).resolves.toBe(false);

    const err = await ensureChromeRunning({
      port,
      chromePath: '/fake/chrome',
      profileDir: PROFILE,
      probe: probeFor(HOLDER_CMD),
    }).catch((e: unknown) => e);

    expect(err).toMatchObject({ code: 'PORT_HELD_BY_OTHER_PROCESS' });
    expect((err as { detail?: unknown }).detail).toMatchObject({
      port,
      holderPid: HOLDER_PID,
      holderCommand: HOLDER_CMD,
    });
    expect(m.spawn).not.toHaveBeenCalled();
  });

  it('a reachable own Chrome (DevTools answers 200, profile matches) is attached with pid null and no shutdown', async () => {
    respond = (req, res) => {
      if (req.url !== '/json/version') {
        res.statusCode = 404;
        res.end('Not Found');
        return;
      }
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          Browser: 'Chrome/1',
          'Protocol-Version': '1.3',
          webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/x`,
        }),
      );
    };
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
    try {
      const own = probeFor(
        `/Applications/Google Chrome --remote-debugging-port=${port} --user-data-dir=${PROFILE}`,
      );
      await expect(
        ensureChromeRunning({
          port,
          chromePath: '/fake/chrome',
          profileDir: PROFILE,
          probe: own,
        }),
      ).resolves.toEqual({ pid: null, port, profileDir: PROFILE });
      expect(m.spawn).not.toHaveBeenCalled();
      expect(killSpy).not.toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
    }
  });

  it('a reachable foreign Chrome (DevTools answers, profile differs) still refuses with foreign-profile and spawns nothing', async () => {
    respond = (req, res) => {
      if (req.url !== '/json/version') {
        res.statusCode = 404;
        res.end('Not Found');
        return;
      }
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          Browser: 'Chrome/1',
          'Protocol-Version': '1.3',
          webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/x`,
        }),
      );
    };
    const foreign = probeFor(
      `/Applications/Google Chrome --remote-debugging-port=${port} --user-data-dir=/Users/someone/Default`,
    );
    const err = await ensureChromeRunning({
      port,
      chromePath: '/fake/chrome',
      profileDir: PROFILE,
      probe: foreign,
      quiet: true,
    }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'LAUNCH_FAILED' });
    expect((err as { detail?: unknown }).detail).toMatchObject({
      reason: 'foreign-profile',
      port,
    });
    expect(m.spawn).not.toHaveBeenCalled();
  });
});
