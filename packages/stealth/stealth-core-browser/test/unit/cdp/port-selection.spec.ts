/**
 * guards: (1) an unpinned launch picks a port held by a non-DevTools listener, or gives up without saying who
 * holds it; (2) an idle shutdown stops a Chrome this process did not launch.
 * Tier: S. Reachability is scripted through a mocked targets module, listeners through an injected ProcessProbe;
 * child_process and fs are spies, so no Chrome runs and no process is signalled.
 * Gap statement: not applicable (tier S).
 * Cites: backlog c9bb7536 · "if the caller didn't pin a port, select the next free one" · "a test where shutdown runs
 * with owned: false never kills a process".
 * Red run: with selectLaunchPort's scan removed, the unpinned test fails on the expected port 9223; with the owned gate
 * removed from createPageTargetIdleShutdown, the owned: false test fails on `expect(stopChrome).not.toHaveBeenCalled()`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  spawn: vi.fn(),
  execSync: vi.fn(() => ''),
  existsSync: vi.fn(() => true),
  mkdirSync: vi.fn(),
  openSync: vi.fn(() => 7),
  closeSync: vi.fn(),
  unlinkSync: vi.fn(),
  statSync: vi.fn(),
  renameSync: vi.fn(),
  readFileSync: vi.fn(() => {
    throw new Error('ENOENT');
  }),
  homedir: vi.fn(() => '/fake/home'),
  platform: vi.fn(() => 'darwin'),
  tmpdir: vi.fn(() => '/fake/tmp'),
  isChromeReachable: vi.fn(),
}));

vi.mock('node:child_process', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  spawn: m.spawn,
  execSync: m.execSync,
}));
vi.mock('node:fs', () => ({
  existsSync: m.existsSync,
  mkdirSync: m.mkdirSync,
  openSync: m.openSync,
  closeSync: m.closeSync,
  unlinkSync: m.unlinkSync,
  statSync: m.statSync,
  renameSync: m.renameSync,
  readFileSync: m.readFileSync,
}));
vi.mock('node:os', () => ({
  homedir: m.homedir,
  platform: m.platform,
  tmpdir: m.tmpdir,
}));
vi.mock('../../../src/lib/cdp/targets.js', () => ({
  answersHttp: async () => false,
  isChromeReachable: m.isChromeReachable,
}));

import {
  launchChrome,
  type ProcessProbe,
} from '../../../src/lib/cdp/browser.js';
import { createPageTargetIdleShutdown } from '../../../src/lib/cdp/shutdown.js';

const CHROME = '/fake/bin/chrome';
const PROFILE = '/fake/profile';
const STRANGER = { pid: 4242, cmd: '/usr/bin/python3 -m http.server' };

/** Hosts that answer DevTools right now. A spawned Chrome joins this set when its port is requested. */
let up: Set<string>;

/** A probe over scripted listeners: `holders` maps a port to the one listener that holds it. */
function probeOf(
  holders: Record<number, { pid: number; cmd: string | null }>,
): ProcessProbe {
  return {
    listeners: (p) => (holders[p] ? [holders[p].pid] : []),
    commandLine: (pid) =>
      Object.values(holders).find((h) => h.pid === pid)?.cmd ?? null,
    groupOf: () => null,
  };
}

function fakeChild(pid: number) {
  return { pid, unref: vi.fn(), once: vi.fn() };
}

beforeEach(() => {
  vi.useFakeTimers();
  up = new Set();
  for (const fn of Object.values(m)) if ('mockReset' in fn) fn.mockReset();
  m.existsSync.mockReturnValue(true);
  m.openSync.mockReturnValue(7);
  m.homedir.mockReturnValue('/fake/home');
  m.platform.mockReturnValue('darwin');
  m.tmpdir.mockReturnValue('/fake/tmp');
  m.execSync.mockReturnValue('');
  m.readFileSync.mockImplementation(() => {
    throw new Error('ENOENT');
  });
  // A spawned Chrome answers DevTools on the port it was asked for.
  m.spawn.mockImplementation((_path: string, args: string[]) => {
    const port = args
      .find((a) => a.startsWith('--remote-debugging-port='))
      ?.split('=')[1];
    if (port) up.add(`127.0.0.1:${port}`);
    return fakeChild(5000);
  });
  m.isChromeReachable.mockImplementation(async (host: string) => up.has(host));
});

afterEach(() => {
  vi.useRealTimers();
});

describe('backlog c9bb7536 · an unpinned launch never lands on a port held by another process', () => {
  it('the default port held by a non-DevTools listener launches on the next free port, and reports that port', async () => {
    const probe = probeOf({ 9222: STRANGER });
    const p = launchChrome({
      chromePath: CHROME,
      profileDir: PROFILE,
      probe,
      quiet: true,
    });
    await vi.advanceTimersByTimeAsync(250);
    await expect(p).resolves.toEqual({
      pid: 5000,
      port: 9223,
      alreadyRunning: false,
      profileDir: PROFILE,
    });
    expect(m.spawn.mock.calls[0][1]).toContain('--remote-debugging-port=9223');
    expect(m.spawn.mock.calls.flatMap((c) => c[1] as string[])).not.toContain(
      '--remote-debugging-port=9222',
    );
  });

  it('an own Chrome answering DevTools on a later port is attached to with pid null, and nothing is spawned', async () => {
    up.add('127.0.0.1:9223');
    const probe = probeOf({
      9222: STRANGER,
      9223: { pid: 6001, cmd: `chrome --user-data-dir=${PROFILE}` },
    });
    await expect(
      launchChrome({
        chromePath: CHROME,
        profileDir: PROFILE,
        probe,
        quiet: true,
      }),
    ).resolves.toEqual({
      pid: null,
      port: 9223,
      alreadyRunning: true,
      profileDir: PROFILE,
    });
    expect(m.spawn).not.toHaveBeenCalled();
  });

  it('every port in the scan held by another process raises PORT_HELD_BY_OTHER_PROCESS naming the first holder, and spawns nothing', async () => {
    const holders: Record<number, { pid: number; cmd: string | null }> = {};
    for (let port = 9222; port < 9232; port++)
      holders[port] = { pid: 4000 + port, cmd: `server-${port}` };
    const err = await launchChrome({
      chromePath: CHROME,
      profileDir: PROFILE,
      probe: probeOf(holders),
      quiet: true,
    }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'PORT_HELD_BY_OTHER_PROCESS' });
    expect((err as Error).message).toContain('No free port in 9222-9231');
    expect((err as { detail?: unknown }).detail).toMatchObject({
      port: 9222,
      holderPid: 4000 + 9222,
      holderCommand: 'server-9222',
      scanned: 10,
    });
    expect(m.spawn).not.toHaveBeenCalled();
  });
});

describe('backlog c9bb7536 · an idle shutdown stops Chrome only when this process launched it', () => {
  it('with owned: false the page targets close and the Chrome-stop step never runs', async () => {
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
    try {
      const closeTargets = vi.fn(async () => undefined);
      const stopChrome = vi.fn(async () => {
        process.kill(-STRANGER.pid, 'SIGTERM');
      });
      const idle = createPageTargetIdleShutdown(closeTargets, {
        timeoutMs: 100,
        shutDownChrome: true,
        owned: false,
        onShutdown: stopChrome,
        logger: () => undefined,
      });
      await vi.advanceTimersByTimeAsync(150);
      expect(closeTargets).toHaveBeenCalledTimes(1);
      expect(stopChrome).not.toHaveBeenCalled();
      expect(killSpy).not.toHaveBeenCalled();
      idle.cancel();
    } finally {
      killSpy.mockRestore();
    }
  });

  it('positive control: with owned: true the Chrome-stop step runs', async () => {
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
    try {
      const stopChrome = vi.fn(async () => {
        process.kill(-STRANGER.pid, 'SIGTERM');
      });
      const idle = createPageTargetIdleShutdown(async () => undefined, {
        timeoutMs: 100,
        shutDownChrome: true,
        owned: true,
        onShutdown: stopChrome,
        logger: () => undefined,
      });
      await vi.advanceTimersByTimeAsync(150);
      expect(stopChrome).toHaveBeenCalledTimes(1);
      expect(killSpy).toHaveBeenCalledWith(-STRANGER.pid, 'SIGTERM');
      idle.cancel();
    } finally {
      killSpy.mockRestore();
    }
  });
});
