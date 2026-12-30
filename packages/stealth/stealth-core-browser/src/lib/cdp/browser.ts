/**
 * @adhd/stealth-core-browser — src/lib/cdp/browser.ts
 *
 * Chrome process lifecycle: detect, launch, and kill a Chrome instance
 * with CDP remote debugging enabled.
 *
 * Follows the same pattern as cdp-capture/launch-chrome.sh:
 *   - No --enable-automation flag (avoids bot detection)
 *   - Dedicated user data directory (doesn't disturb everyday browsing)
 *   - Idempotent: no-ops if already running on the target port
 *   - Background process via nohup
 */

import { execSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import * as nodeFs from 'node:fs'
import { existsSync, mkdirSync, openSync, closeSync, unlinkSync, statSync, renameSync } from 'node:fs'
import { platform, tmpdir } from 'node:os'
import { join } from 'node:path'
import { lifecycleError, type LifecycleError } from '../lifecycle/errors.js'
import { googleSupportDir } from '../helpers.js'
import { answersHttp, isChromeReachable } from './targets.js'
import { StealthCoreBrowserError } from '../../errors.js'

// ─── Defaults ─────────────────────────────────────────────────────────────────

/** The CDP port used when no `port` option is given. Override per call with `port`. */
export const DEFAULT_CDP_PORT = 9222
/** Directory name of the dedicated CDP profile under the per-platform Google application-data directory (see `googleSupportDir`). */
export const DEFAULT_PROFILE_NAME = 'Chrome-CDP'

// ─── Types ─────────────────────────────────────────────────────────────────────

/**
 * How the attach and kill paths look at the processes on a port. Injected in
 * unit specs; the default reads the machine through lsof / fuser / ps.
 * Every method answers "unknown" (empty / null) instead of throwing.
 */
export interface ProcessProbe {
  /** Pids listening on the TCP port. */
  listeners(port: number): number[]
  /** The full command line of a pid, or null when it cannot be read. */
  commandLine(pid: number): string | null
  /** The process group id of a pid, or null when it cannot be read. */
  groupOf(pid: number): number | null
}

export interface LaunchChromeOptions {
  /** CDP port. Default: DEFAULT_CDP_PORT (9222). */
  port?: number
  /** Chrome user data directory. Default: <googleSupportDir()>/Chrome-CDP (DEFAULT_PROFILE_NAME) */
  profileDir?: string
  /** Process probe used to prove a reachable Chrome is this tool's own. Default: lsof / fuser / ps. */
  probe?: ProcessProbe
  /** Sink for the "skipped" / diagnostic lines of the identity checks. Default: console.error. */
  logger?: (msg: string) => void
  /** Path to Chrome binary. Auto-detected per platform if unset. */
  chromePath?: string
  /** Extra args to pass to Chrome. */
  extraArgs?: string[]
  /** If true, suppress console.error diagnostics. Default: false. */
  quiet?: boolean
}

// ─── Platform helpers ──────────────────────────────────────────────────────────

function defaultChromePath(): string {
  switch (platform()) {
    case 'darwin':
      return '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
    case 'linux':
      try { return execSync('which google-chrome 2>/dev/null || which chromium 2>/dev/null || which chromium-browser 2>/dev/null', { encoding: 'utf8' }).trim() } catch { return '' }
    case 'win32':
      return 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
    default:
      return ''
  }
}

function defaultProfileDir(): string {
  const base = googleSupportDir()
  mkdirSync(base, { recursive: true })
  return join(base, DEFAULT_PROFILE_NAME)
}

/** The profile directory an identity check compares against: the RESOLVED one, with no filesystem side effect. */
function resolvedProfileDir(opts: { profileDir?: string }): string {
  return opts.profileDir ?? join(googleSupportDir(), DEFAULT_PROFILE_NAME)
}

// ─── Profile identity (backlog 7f881aa7, [core-seam.6]) ───────────────────────

function execText(cmd: string, timeout: number): string {
  try {
    const out = execSync(cmd, { encoding: 'utf8', timeout }) as unknown
    return typeof out === 'string' ? out.trim() : ''
  } catch {
    return ''
  }
}

/** The machine probe: lsof (macOS, Linux), fuser as the fallback, ps for the command line and group. */
export const systemProcessProbe: ProcessProbe = {
  listeners(port) {
    // Same commands as the original port discovery, so a host with only fuser still resolves listeners.
    let pidStr = execText(`lsof -ti tcp:${port} -sTCP:LISTEN 2>/dev/null`, 3000)
    if (!pidStr) pidStr = execText(`fuser ${port}/tcp 2>/dev/null`, 3000)
    return pidStr
      .split(/\s+/)
      .filter((t) => /^\d+$/.test(t))
      .map((t) => parseInt(t, 10))
  },
  commandLine(pid) {
    const out = execText(`ps -o command= -p ${pid} 2>/dev/null`, 2000)
    return out || null
  },
  groupOf(pid) {
    const n = parseInt(execText(`ps -o pgid= -p ${pid} 2>/dev/null`, 2000), 10)
    return isNaN(n) ? null : n
  },
}

const trimSlash = (p: string): string => (p.length > 1 ? p.replace(/[\\/]+$/, '') : p)

/**
 * True when a Chrome command line carries exactly `--user-data-dir=<profileDir>`.
 * The value ends at the end of the line or where the next `--flag` starts (a
 * profile path may contain spaces; `/a/b` must not match `/a/b2` or `/a/b Backup`).
 */
export function commandLineCarriesProfile(commandLine: string, profileDir: string): boolean {
  const want = `--user-data-dir=${trimSlash(profileDir)}`
  let from = 0
  for (;;) {
    const at = commandLine.indexOf(want, from)
    if (at === -1) return false
    const before = at === 0 ? ' ' : commandLine.charAt(at - 1)
    const rest = commandLine.slice(at + want.length).replace(/^[\\/]+(?=\s|$)/, '')
    if (/\s/.test(before) && (rest === '' || rest.startsWith(' --'))) return true
    from = at + 1
  }
}

/** The port a profile's DevToolsActivePort file names (its first line), or null. */
function devToolsActivePort(profileDir: string): number | null {
  try {
    const first = String(nodeFs.readFileSync(join(profileDir, 'DevToolsActivePort'), 'utf8')).split('\n')[0]?.trim() ?? ''
    const n = parseInt(first, 10)
    return isNaN(n) ? null : n
  } catch {
    return null
  }
}

/** Verdict of the identity check: own, or foreign with the reason it is not attached to. */
type Identity = { own: true } | { own: false; why: string }

/**
 * Is the Chrome answering on `port` this tool's own (its `--user-data-dir` is
 * the resolved profile)? Positive evidence from a readable command line wins;
 * the profile's DevToolsActivePort naming the port is accepted only when no
 * listener command line can be read at all. Anything unproven is foreign.
 */
function identifyListener(port: number, profileDir: string, probe: ProcessProbe): Identity {
  const lines = probe
    .listeners(port)
    .map((pid) => probe.commandLine(pid))
    .filter((c): c is string => c !== null)
  if (lines.some((c) => commandLineCarriesProfile(c, profileDir))) return { own: true }
  if (lines.length > 0) return { own: false, why: `the Chrome on port ${port} does not run with --user-data-dir=${profileDir}` }
  if (devToolsActivePort(profileDir) === port) return { own: true }
  return { own: false, why: `no listener on port ${port} could be tied to --user-data-dir=${profileDir}` }
}

// ─── The profile's running Chrome (one instance per profile) ─────────────────

/** The pid holding the profile's Chrome singleton (macOS and Linux: `SingletonLock` links to `<host>-<pid>`), or null. */
function singletonPid(profileDir: string): number | null {
  try {
    const match = /-(\d+)$/.exec(String(nodeFs.readlinkSync(join(profileDir, 'SingletonLock'))))
    return match ? Number(match[1]) : null
  } catch {
    return null
  }
}

/** The CDP port of the Chrome holding the profile's singleton, or null when there is none or it does not answer. */
async function singletonPort(profileDir: string, probe: ProcessProbe): Promise<number | null> {
  const pid = singletonPid(profileDir)
  const command = pid === null ? null : probe.commandLine(pid)
  if (command === null || !commandLineCarriesProfile(command, profileDir)) return null
  const flag = /\s--remote-debugging-port=(\d+)(?=\s|$)/.exec(command)
  if (!flag) return null
  return (await isChromeReachable(`127.0.0.1:${flag[1]}`)) ? Number(flag[1]) : null
}

/**
 * The CDP port on which this profile's Chrome answers right now, or null. Chrome runs one process per profile: a second
 * launch hands its window to the first and exits, so a running one is always attached to, on whatever port it has.
 * The singleton owner is read first (any port), then the launch scan range (a platform without `SingletonLock`).
 */
export async function findProfileChrome(opts: { profileDir?: string; probe?: ProcessProbe } = {}): Promise<number | null> {
  const profileDir = resolvedProfileDir(opts)
  const probe = opts.probe ?? systemProcessProbe
  const owner = await singletonPort(profileDir, probe)
  if (owner !== null) return owner
  for (let port = DEFAULT_CDP_PORT; port < DEFAULT_CDP_PORT + PORT_SCAN_LIMIT; port++) {
    if ((await isChromeReachable(`127.0.0.1:${port}`)) && identifyListener(port, profileDir, probe).own) return port
  }
  return null
}

/** The typed refusal to attach to somebody else's Chrome (no new lifecycle code: LAUNCH_FAILED with reason `foreign-profile`). */
function foreignProfileError(port: number, profileDir: string, why: string): LifecycleError {
  return lifecycleError(
    'LAUNCH_FAILED',
    `Chrome on port ${port} is not this tool's own Chrome (${why}); it was not attached to. Close it or choose another port or userDataDir.`,
    { detail: { port, path: profileDir, reason: 'foreign-profile' } },
  )
}

/** A reachable Chrome is attached to only when it is ours; otherwise LAUNCH_FAILED `foreign-profile`. */
function assertOwnChrome(port: number, profileDir: string, opts: LaunchChromeOptions): void {
  const id = identifyListener(port, profileDir, opts.probe ?? systemProcessProbe)
  if (id.own) return
  if (!opts.quiet) (opts.logger ?? ((m: string) => console.error(m)))(`[cdp] refusing to attach: ${id.why}`)
  throw foreignProfileError(port, profileDir, id.why)
}

// ─── Port selection (a port held by something that is not DevTools is never launched onto) ───

/** How many consecutive ports, from the requested (or default) one, an unpinned launch may try before it gives up. */
export const PORT_SCAN_LIMIT = 10

/** The listener that holds a port without serving DevTools: its pid, and its command line when it can be read. */
export interface PortHolder {
  /** The listener's pid, or null when the process table cannot name it (no lsof or fuser). */
  pid: number | null
  command: string | null
}

/**
 * The first listener on `port` that is not this tool's own Chrome starting up, or null when the port has none.
 * A listener whose command line cannot be read is treated as a holder: an unknown process is not launched beside.
 * Synchronous on purpose: it adds no awaited I/O to the launch path. The probe calls are blocking process reads.
 */
function portHolder(port: number, profileDir: string, probe: ProcessProbe): PortHolder | null {
  for (const pid of probe.listeners(port)) {
    const command = probe.commandLine(pid)
    if (command !== null && commandLineCarriesProfile(command, profileDir)) continue
    return { pid, command }
  }
  return null
}

/**
 * A listener the process table cannot name: no pid was readable on the port, yet something accepts HTTP there. A port
 * that nothing listens on (connection refused) is free. Only consulted when the probe found no pid, so a host with lsof
 * or fuser never pays for it.
 */
async function unnamedListener(port: number, probe: ProcessProbe): Promise<PortHolder | null> {
  if (probe.listeners(port).length > 0) return null
  return (await answersHttp(`127.0.0.1:${port}`)) ? { pid: null, command: null } : null
}

/** Who holds the port, for the refusal message. */
function describeHolder(holder: PortHolder): string {
  if (holder.pid === null) return 'an unidentified listener'
  return holder.command === null ? `pid ${holder.pid}` : `pid ${holder.pid} (${holder.command})`
}

/** The typed refusal to launch onto a port that another process holds without serving DevTools. */
function portHeldError(port: number, holder: PortHolder, scanned: number): StealthCoreBrowserError {
  const who = describeHolder(holder)
  const range = scanned > 1 ? ` No free port in ${port}-${port + scanned - 1}.` : ''
  return StealthCoreBrowserError.of(
    'PORT_HELD_BY_OTHER_PROCESS',
    `Port ${port} is held by ${who}, which is not serving Chrome DevTools; Chrome was not launched on it.${range}`,
    { detail: { port, holderPid: holder.pid, holderCommand: holder.command, scanned } },
  )
}

/**
 * The port a launch may use, decided before anything is spawned.
 *
 * The port this profile's Chrome already answers on wins when the caller did not pin one. A pinned port that is free
 * while the profile runs on another is refused (`profile-in-use`): the launch would only hand over to that Chrome.
 *
 * A port that answers DevTools is returned with `reachable: true`: the caller's identity check decides attach or
 * refuse (`foreign-profile`). A port that is not reachable and held by a listener that is not this tool's Chrome is
 * refused with PORT_HELD_BY_OTHER_PROCESS when the caller pinned it; when the caller did not pin a port, the next
 * port with no such holder is chosen, within PORT_SCAN_LIMIT ports. A free port is returned with `reachable: false`.
 */
export async function selectLaunchPort(opts: { port?: number; profileDir?: string; probe?: ProcessProbe } = {}): Promise<{ port: number; reachable: boolean }> {
  const pinned = opts.port !== undefined
  const base = opts.port ?? DEFAULT_CDP_PORT
  const profileDir = resolvedProfileDir({ ...(opts.profileDir === undefined ? {} : { profileDir: opts.profileDir }) })
  const probe = opts.probe ?? systemProcessProbe
  const scanned = pinned ? 1 : PORT_SCAN_LIMIT
  if (!pinned) {
    const own = await findProfileChrome({ profileDir, probe })
    if (own !== null) return { port: own, reachable: true }
  }
  let firstHeld: { port: number; holder: PortHolder } | null = null
  for (let i = 0; i < scanned; i++) {
    const port = base + i
    if (await isChromeReachable(`127.0.0.1:${port}`)) return { port, reachable: true }
    const holder = portHolder(port, profileDir, probe) ?? (await unnamedListener(port, probe))
    if (holder === null) {
      const elsewhere = pinned ? await singletonPort(profileDir, probe) : null
      if (elsewhere !== null && elsewhere !== port) {
        throw lifecycleError(
          'LAUNCH_FAILED',
          `The profile ${profileDir} already has a Chrome on port ${elsewhere}; Chrome was not launched on port ${port}. Use port ${elsewhere}, or close that Chrome.`,
          { detail: { port, path: profileDir, reason: 'profile-in-use', runningPort: elsewhere } },
        )
      }
      return { port, reachable: false }
    }
    if (pinned) throw portHeldError(port, holder, 1)
    firstHeld ??= { port, holder }
  }
  // Every scanned port is held: report the first one, so the refusal names a real holder.
  if (firstHeld === null) throw new Error('unreachable: a scan of at least one port records a holder before it gives up')
  throw portHeldError(firstHeld.port, firstHeld.holder, scanned)
}

// ─── Process tracking ─────────────────────────────────────────────────────────

/** The pid of the Chrome this process launched, per CDP port: one port's launch never decides another port's kill. */
const launchedPids = new Map<number, number>()

// ─── Launch ───────────────────────────────────────────────────────────────────

/**
 * Launch Chrome with --remote-debugging-port.
 *
 * Idempotent: if Chrome is already reachable on the target port, returns
 * immediately without launching a new process.
 *
 * Uses nohup + spawn so the process outlives the parent.
 * No --enable-automation flag — Chrome appears as a normal browser.
 */
export async function launchChrome(opts: LaunchChromeOptions = {}): Promise<{
  pid: number | null
  port: number
  alreadyRunning: boolean
  profileDir: string
}> {
  const profileDir = opts.profileDir ?? defaultProfileDir()
  const chromePath = opts.chromePath ?? defaultChromePath()

  // The port is chosen before anything is spawned: a port held by a non-DevTools listener is never launched onto.
  const selected = await selectLaunchPort({
    ...(opts.port === undefined ? {} : { port: opts.port }),
    profileDir,
    ...(opts.probe === undefined ? {} : { probe: opts.probe }),
  })
  const port = selected.port
  const cdpHost = `127.0.0.1:${port}`

  // Already running: attach only to this tool's own Chrome, never to the operator's.
  if (selected.reachable) {
    assertOwnChrome(port, profileDir, opts)
    return { pid: null, port, alreadyRunning: true, profileDir }
  }

  if (!chromePath || !existsSync(chromePath)) {
    throw StealthCoreBrowserError.of(
      'CHROME_NOT_FOUND',
      `Chrome binary not found at "${chromePath}". ` +
      `Install Chrome in its standard location (the library reads no environment variable; library callers may pass chromePath).`,
      { detail: { path: chromePath, port } },
    )
  }

  // Ensure profile directory exists
  mkdirSync(profileDir, { recursive: true })

  return new Promise((resolve, reject) => {
    const args = [
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profileDir}`,
      '--no-first-run',
      '--start-minimized',
      // ⚠️  Detection risk: --disable-backgrounding-occluded-windows prevents Chrome
      // from throttling JS timers in minimized/background windows. This is necessary
      // so Cloudflare managed challenges auto-clear in minimized windows (the timer
      // throttling would prevent them). However, the flag is observable — real users
      // never set this flag, so it contributes to the automation fingerprint. If
      // providers start detecting and blocking this, remove the flag and accept that
      // minimized windows won't clear challenges (fall back to off-screen positioning
      // with the macOS sliver). See B-024.
      '--disable-backgrounding-occluded-windows',
      '--no-default-browser-check',
      ...(opts.extraArgs ?? []),
    ]

    const child = spawn(chromePath, args, {
      stdio: 'ignore',
      detached: true,
    })

    child.unref()
    const spawnedPid = child.pid ?? null
    if (spawnedPid !== null) {
      launchedPids.set(port, spawnedPid)
      // The child handle is the only authority on whether the pid still belongs to this launch: forget the pid the
      // moment it exits, before the OS can recycle it for an unrelated process.
      if (typeof child.once === 'function') {
        child.once('exit', () => {
          if (launchedPids.get(port) === spawnedPid) launchedPids.delete(port)
        })
      }
    }

    // Wait up to 10s for CDP endpoint
    const deadline = Date.now() + 10_000
    const poll = setInterval(async () => {
      if (await isChromeReachable(cdpHost)) {
        clearInterval(poll)
        resolve({ pid: spawnedPid, port, alreadyRunning: false, profileDir })
      } else if (Date.now() > deadline) {
        clearInterval(poll)
        // The spawned Chrome never answered: take its whole process group down and forget the pid, so a timed-out
        // launch leaves no orphan and no stale tracked pid for a later kill to signal.
        if (spawnedPid !== null) {
          launchedPids.delete(port)
          killGroup(spawnedPid, 'SIGKILL')
        }
        reject(StealthCoreBrowserError.of('CHROME_START_TIMEOUT', `Chrome did not start CDP on port ${port} within 10s`, { detail: { port } }))
      }
    }, 200)

    // A spawn that fails after it returned (ENOENT, EADDRINUSE, EACCES) arrives as an 'error' event:
    // reject with the classified typed error instead of an unhandled event that crashes the process.
    if (typeof child.once === 'function') {
      child.once('error', (cause: Error) => {
        clearInterval(poll)
        const code = StealthCoreBrowserError.classifyLaunchFailure(cause)
        reject(
          code === 'CHROME_NOT_FOUND' || code === 'PORT_IN_USE'
            ? StealthCoreBrowserError.of(code, `Chrome could not be spawned from "${chromePath}": ${cause.message}`, { cause, detail: { path: chromePath, port } })
            : lifecycleError('LAUNCH_FAILED', `Chrome could not be spawned from "${chromePath}": ${cause.message}`, { cause, detail: { path: chromePath, port } }),
        )
      })
    }
  })
}

/** Per-profile exclusive launch lock — see ensureChromeRunning. */
export function launchLockPath(profileDir: string): string {
  const id = createHash('sha256').update(trimSlash(profileDir)).digest('hex').slice(0, 16)
  return join(tmpdir(), `stealth-chrome-launch-${id}.lock`)
}
/** A launch lock older than this is stale (its holder died mid-launch). */
const LAUNCH_LOCK_STALE_MS = 15_000

/**
 * Ensure Chrome is running with CDP enabled.
 * Launches if missing, no-ops if already running.
 * This is the main entry point for consumers who just need Chrome available.
 */
export async function ensureChromeRunning(opts: LaunchChromeOptions = {}): Promise<{
  pid: number | null
  port: number
  profileDir: string
}> {
  const resolvedProfile = opts.profileDir ?? defaultProfileDir()
  // The port is chosen before the lock: a port held by a non-DevTools listener is never launched onto.
  const select = (): Promise<{ port: number; reachable: boolean }> =>
    selectLaunchPort({
      ...(opts.port === undefined ? {} : { port: opts.port }),
      profileDir: resolvedProfile,
      ...(opts.probe === undefined ? {} : { probe: opts.probe }),
    })
  const attach = (port: number): { pid: null; port: number; profileDir: string } => {
    assertOwnChrome(port, resolvedProfile, opts)
    return { pid: null, port, profileDir: resolvedProfile }
  }
  const selected = await select()
  if (selected.reachable) return attach(selected.port)

  // Serialise the check-then-spawn window across processes. Without this, two
  // consumers starting at once both pass the reachability check and both spawn
  // Chrome on the same profile. An exclusive (O_EXCL) lock file per profile
  // means only one launcher proceeds; the loser waits, bounded, for the
  // winner's Chrome to appear, and reclaims a stale lock.
  const lock = launchLockPath(resolvedProfile)
  const fd = await acquireLaunchLock(lock, selected.port, async () => {
    if (await isChromeReachable(`127.0.0.1:${selected.port}`)) return selected.port
    // A pinned caller takes no other port: it waits for the lock and is then told where the profile runs.
    if (opts.port !== undefined) return null
    return findProfileChrome({ profileDir: resolvedProfile, ...(opts.probe === undefined ? {} : { probe: opts.probe }) })
  })
  if (typeof fd !== 'number') return attach(fd.runningPort)

  try {
    // Choose again while holding the lock — the winner may have just started it.
    const current = await select()
    if (current.reachable) return attach(current.port)
    if (!opts.quiet) console.error(`[cdp] Chrome not found on port ${current.port} — launching...`)
    return await launchChrome({ ...opts, port: current.port })
  } finally {
    try { closeSync(fd) } catch { /* ignore */ }
    try { unlinkSync(lock) } catch { /* ignore */ }
  }
}

/** How long a loser waits for the winner's Chrome before giving up with LAUNCH_LOCK_TIMEOUT. */
const LAUNCH_LOCK_WAIT_MS = 30_000

function tryOpenLock(lock: string): number | null {
  try { return openSync(lock, 'wx') } catch { return null }
}

/**
 * Take the per-profile launch lock. A loser polls `chromeUp` (a port means the winner's Chrome appeared: returns it as
 * `runningPort`). A lock whose mtime is older than LAUNCH_LOCK_STALE_MS is reclaimed atomically: it is renamed
 * away (only one reclaimer's rename succeeds) and the exclusive open is retried, so two losers can never both
 * hold the lock. After LAUNCH_LOCK_WAIT_MS without the lock or a Chrome, LAUNCH_LOCK_TIMEOUT is raised: a launch
 * never proceeds without the lock.
 */
async function acquireLaunchLock(lock: string, port: number, chromeUp: () => Promise<number | null>): Promise<number | { runningPort: number }> {
  const first = tryOpenLock(lock)
  if (first !== null) return first
  const deadline = Date.now() + LAUNCH_LOCK_WAIT_MS
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 250))
    const runningPort = await chromeUp()
    if (runningPort !== null) return { runningPort }
    let ageMs: number | null = null
    try { ageMs = Date.now() - statSync(lock).mtimeMs } catch { /* lock vanished */ }
    if (ageMs !== null && ageMs > LAUNCH_LOCK_STALE_MS) {
      const graveyard = `${lock}.stale-${process.pid}-${Date.now()}`
      try { renameSync(lock, graveyard) } catch { /* another reclaimer won the rename */ }
      try { unlinkSync(graveyard) } catch { /* ignore */ }
    }
    const fd = tryOpenLock(lock)
    if (fd !== null) return fd
  }
  throw lifecycleError('LAUNCH_LOCK_TIMEOUT', `The launch lock for port ${port} was not released within ${LAUNCH_LOCK_WAIT_MS / 1000}s`, {
    detail: { port, lock },
  })
}

/**
 * Check if Chrome is currently reachable via CDP.
 * Lightweight — just a single HTTP GET to /json/version.
 */
export { isChromeReachable as isChromeRunning }

// ─── Kill ─────────────────────────────────────────────────────────────────────

/**
 * Kill the Chrome process associated with the given CDP port.
 *
 * If this session spawned Chrome (via `launchChrome`), kills the tracked
 * child process. Otherwise, finds the process listening on the target
 * port via `lsof -ti:<port>` and kills it. This ensures `--idle-shutdown`
 * actually terminates Chrome regardless of who started it.
 */
/**
 * Kill a pid's whole process GROUP (negative pid). Chrome is launched detached,
 * so its renderer/GPU/utility Helpers share the main process's group — killing
 * only the main pid can ORPHAN those helpers (observed: two renderers left with
 * ppid=1 after the main exited). Falls back to a single-pid kill when the group
 * signal isn't deliverable. Returns true if either signal was delivered.
 */
function killGroup(pid: number, signal: NodeJS.Signals): boolean {
  try { process.kill(-pid, signal); return true } catch { /* not a group leader */ }
  try { process.kill(pid, signal); return true } catch { return false }
}

/**
 * The tracked-launch kill of one Chrome process tree: SIGTERM the whole group
 * (single-pid fallback), wait up to 5 s (polling every 200 ms) for the main
 * pid to exit, then SIGKILL the group UNCONDITIONALLY — the main may be gone
 * while its orphaned Helpers linger, and the group stays addressable as long
 * as any member lives. Exported so the out-of-process reaper, which holds a
 * verified owner record instead of the tracked pid, takes the same branch.
 */
export async function killProcessGroup(pid: number): Promise<void> {
  killGroup(pid, 'SIGTERM')
  // Wait for the main process to exit.
  await new Promise<void>((resolve) => {
    // Whichever of the exit probe and the 5 s cap fires first settles the wait AND cancels the other, so the cap
    // timer never keeps the event loop alive for its remaining time after the main pid exited.
    const finish = (): void => { clearInterval(check); clearTimeout(cap); resolve() }
    const check = setInterval(() => {
      try { process.kill(pid, 0) } catch { finish() }
    }, 200)
    const cap = setTimeout(finish, 5000)
  })
  // The main may be gone while its Helpers linger (they were orphaned) — the
  // group is still addressable as long as any member lives, so SIGKILL it too.
  try { process.kill(-pid, 'SIGKILL') } catch { /* no group left */ }
}

export interface KillChromeOptions {
  /** The profile whose Chrome may be signalled. Default: the dedicated CDP profile. */
  profileDir?: string
  /** Process probe. Default: lsof / fuser / ps. */
  probe?: ProcessProbe
  /** Sink for the logged reason of every skipped pid. Default: console.error. */
  logger?: (msg: string) => void
}

/**
 * Kill this tool's Chrome on `port`. A tracked launch of this process is its
 * own by construction. Otherwise only a listener whose command line carries
 * the resolved `--user-data-dir` is signalled; any other occupant (the
 * operator's real Chrome, an unrelated server) is skipped with a logged reason.
 */
export async function killChrome(port = DEFAULT_CDP_PORT, opts: KillChromeOptions = {}): Promise<void> {
  const probe = opts.probe ?? systemProcessProbe
  const log = opts.logger ?? ((m: string) => console.error(`[cdp] ${m}`))
  // Only the Chrome this process launched on THIS port is tracked, and the record is dropped the moment the
  // child exits (see launchChrome), so a recycled pid is never signalled and another port's Chrome is never hit.
  const tracked = launchedPids.get(port)
  if (tracked !== undefined) {
    launchedPids.delete(port)
    await killProcessGroup(tracked)
    return
  }

  const profileDir = resolvedProfileDir(opts)
  const pids: number[] = []
  for (const pid of probe.listeners(port)) {
    const line = probe.commandLine(pid)
    if (line !== null && commandLineCarriesProfile(line, profileDir)) pids.push(pid)
    else
      log(
        line === null
          ? `killChrome: skipped pid ${pid} on port ${port}: its command line is unreadable, so --user-data-dir=${profileDir} cannot be confirmed`
          : `killChrome: skipped pid ${pid} on port ${port}: its command line does not carry --user-data-dir=${profileDir}`,
      )
  }
  const [firstPid] = pids
  if (firstPid === undefined) return
  // The group each listener belongs to (its own pid when the probe cannot tell). The SAME id is used for SIGTERM and
  // for the final SIGKILL, so the escalation can never address a different group than the one asked to stop.
  const groupOfPid = (pid: number): number => probe.groupOf(pid) ?? pid
  for (const group of new Set(pids.map(groupOfPid))) {
    // Kill the listener's process GROUP so Chrome's detached Helpers go too.
    killGroup(group, 'SIGTERM')
  }
  // Wait for the first PID to die, then SIGKILL its group for lingering Helpers. A listener that never exits is
  // left alone: it is not ours to force-kill once it ignored SIGTERM.
  for (let i = 0; i < 25; i++) {
    try {
      process.kill(firstPid, 0)
      await new Promise((r) => setTimeout(r, 200))
    } catch {
      try { process.kill(-groupOfPid(firstPid), 'SIGKILL') } catch { /* no group left */ }
      return
    }
  }
}
