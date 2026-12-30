/**
 * guards: a second Chrome is started (or handed off to and timed out) while the profile already has one running
 * tier: S
 * The manager is a stand-in whose `ready()` is the real `ensureChromeRunning`, so the managed entry point is exercised
 * over the real port selection and launch lock.
 * teeth: red: npx vitest run test/unit/cdp/single-instance.spec.ts -> 4 failed, with port selection ignoring the
 *        profile's running Chrome and the launch lock keyed by port
 */
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const machine = vi.hoisted(() => ({
  spawn: (_args: string[]): unknown => undefined,
  ready: async (_port: number, _profile: string | undefined) =>
    ({ pid: null }) as { pid: number | null },
}));
vi.mock('../../../src/lib/chrome-manager.js', () => ({
  ChromeManager: class {
    ownsChrome = false;
    isReady = false;
    constructor(
      private readonly o: { cdpHost: string; userDataDir?: string },
    ) {}
    async ready() {
      const port = Number(this.o.cdpHost.split(':')[1]);
      const { pid } = await machine.ready(port, this.o.userDataDir);
      this.ownsChrome ||= pid !== null;
      this.isReady = true;
    }
  },
}));
vi.mock('node:child_process', async (orig) => {
  const real = await orig<typeof import('node:child_process')>();
  return {
    ...real,
    spawn: (_c: string, args: string[]) => machine.spawn(args),
    execSync: () => '',
  };
});

// The unnamed-listener check dials a real socket; a developer's own Chrome must not decide this spec.
vi.mock('../../../src/lib/cdp/targets.js', async (orig) => ({
  ...(await orig<typeof import('../../../src/lib/cdp/targets.js')>()),
  answersHttp: async () => false,
}));

import {
  ensureChromeRunning,
  type ProcessProbe,
} from '../../../src/lib/cdp/browser.js';
import { configureManagers } from '../../../src/lib/managers.js';
import { readyManagedChrome } from '../../../src/lib/ready-chrome.js';

/** Chromes by port; each entry is what `ps` would show for its main process. */
const chromes = new Map<number, { pid: number; command: string }>();
let spawned: string[][] = [];
/** Ports whose Chrome has a process but does not answer DevTools yet. */
const booting = new Set<number>();
let bootMs = 0;
let dir: string;
let profileDir: string;
let chromePath: string;
const savedFetch = globalThis.fetch;

const singleton = (profile: string, pid: number): void => {
  // rmSync(force) follows a dangling link and leaves it in place.
  try {
    unlinkSync(join(profile, 'SingletonLock'));
  } catch {
    // no lock yet
  }
  symlinkSync(`host.local-${pid}`, join(profile, 'SingletonLock'));
};

const run = (port: number, pid: number, profile = profileDir): void => {
  chromes.set(port, {
    pid,
    command: `/chrome --remote-debugging-port=${port} --user-data-dir=${profile} --no-first-run`,
  });
};

const probe: ProcessProbe = {
  listeners: (port) => {
    const c = chromes.get(port);
    return c ? [c.pid] : [];
  },
  commandLine: (pid) =>
    [...chromes.values()].find((c) => c.pid === pid)?.command ?? null,
  groupOf: (pid) => pid,
};

beforeEach(() => {
  chromes.clear();
  spawned = [];
  dir = mkdtempSync(join(tmpdir(), 'stealth-single-'));
  profileDir = join(dir, 'profile');
  mkdirSync(profileDir, { recursive: true });
  chromePath = join(dir, 'chrome-stand-in');
  writeFileSync(chromePath, '');
  booting.clear();
  bootMs = 0;
  configureManagers({ userDataDir: profileDir });
  machine.ready = (port, profile) =>
    ensureChromeRunning({
      port,
      profileDir: profile ?? join(dir, 'default-profile'),
      chromePath,
      probe,
      quiet: true,
    });
  globalThis.fetch = (async (input: string | URL) => {
    const port = Number(new URL(String(input)).port);
    if (!chromes.has(port) || booting.has(port)) throw new TypeError('fetch failed');
    return Response.json({
      webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/B`,
      Browser: 'Chrome/150',
    });
  }) as typeof fetch;
  machine.spawn = (args) => {
    spawned.push(args);
    const port = Number(
      /--remote-debugging-port=(\d+)/.exec(args.join(' '))?.[1],
    );
    const pid = 7000 + spawned.length;
    const profile = /--user-data-dir=(.+?)(?= --|$)/.exec(args.join(' '))?.[1];
    run(port, pid, profile ?? profileDir);
    if (bootMs > 0) {
      booting.add(port);
      setTimeout(() => booting.delete(port), bootMs);
    }
    // Chrome takes the profile singleton as it starts.
    singleton(profile ?? profileDir, pid);
    return { pid, unref: () => undefined, once: () => undefined };
  };
});

afterEach(() => {
  globalThis.fetch = savedFetch;
  rmSync(dir, { recursive: true, force: true });
});

const ensure = (port?: number) =>
  ensureChromeRunning({
    ...(port === undefined ? {} : { port }),
    profileDir,
    chromePath,
    probe,
    quiet: true,
  });

describe('one Chrome per profile', () => {
  it('attaches to the running Chrome on a later port although an earlier port is free', async () => {
    run(9223, 501);
    await expect(ensure()).resolves.toMatchObject({ port: 9223, pid: null });
    expect(spawned).toHaveLength(0);
  });

  it('finds it outside the port scan through the profile SingletonLock', async () => {
    run(9555, 502);
    symlinkSync('host.local-502', join(profileDir, 'SingletonLock'));
    await expect(ensure()).resolves.toMatchObject({ port: 9555, pid: null });
    expect(spawned).toHaveLength(0);
  });

  it('does not attach to a SingletonLock owner that runs another profile', async () => {
    run(9555, 503, `${profileDir} Backup`);
    symlinkSync('host.local-503', join(profileDir, 'SingletonLock'));
    await expect(ensure()).resolves.toMatchObject({ port: 9222 });
    expect(spawned).toHaveLength(1);
  });

  it('refuses a pinned free port while the profile runs on another, instead of spawning a hand-off', async () => {
    run(9223, 504);
    symlinkSync('host.local-504', join(profileDir, 'SingletonLock'));
    await expect(ensure(9222)).rejects.toMatchObject({
      code: 'LAUNCH_FAILED',
      detail: { reason: 'profile-in-use', runningPort: 9223 },
    });
    expect(spawned).toHaveLength(0);
  });

  it('spawns once for parallel unpinned callers', async () => {
    const [a, b, c] = await Promise.all([ensure(), ensure(), ensure()]);
    expect(spawned).toHaveLength(1);
    expect([a.port, b.port, c.port]).toEqual([9222, 9222, 9222]);
  });

  it('spawns once when parallel callers pin different ports', async () => {
    const out = await Promise.allSettled([ensure(9222), ensure(9230)]);
    expect(spawned).toHaveLength(1);
    expect(out.map((o) => o.status).sort()).toEqual(['fulfilled', 'rejected']);
  });
});

describe('the managed Chrome with no port given', () => {
  it('joins a Chrome another caller is still starting on another port', async () => {
    bootMs = 700;
    const winner = ensure(9333);
    await vi.waitFor(() => expect(spawned).toHaveLength(1));
    const loser = await readyManagedChrome({ probe });
    await winner;
    expect(loser).toMatchObject({ port: 9333, launched: false });
    expect(spawned).toHaveLength(1);
  }, 30_000);

  it('uses the configured profile, on the port its Chrome already has', async () => {
    run(9223, 601);
    await expect(readyManagedChrome({ probe })).resolves.toMatchObject({
      port: 9223,
      launched: false,
    });
    expect(spawned).toHaveLength(0);
  });

  it('launches once and says so', async () => {
    await expect(readyManagedChrome({ probe })).resolves.toMatchObject({
      port: 9222,
      launched: true,
    });
    expect(spawned).toHaveLength(1);
  });

  it('uses the port the host configured when the call gives none', async () => {
    configureManagers({ userDataDir: profileDir, cdpPort: 9333 });
    await expect(readyManagedChrome({ probe })).resolves.toMatchObject({
      port: 9333,
      launched: true,
    });
  });
});
