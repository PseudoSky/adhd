/**
 * The one way to get the managed local Chrome ready: every operation that needs a Chrome and may be given no port
 * goes through here, so they all end up on the same instance.
 */
import { selectLaunchPort, type ProcessProbe } from './cdp/browser.js'
import { configuredPort, configuredProfileDir } from './configured-profile.js'
import { managerFor } from './managers.js'

/** The port the refusal says the profile's Chrome is on, or null when `err` is not that refusal. */
function runningPortOf(err: unknown): number | null {
  const detail = (err as { detail?: { reason?: unknown; runningPort?: unknown } } | null)?.detail
  return detail?.reason === 'profile-in-use' && typeof detail.runningPort === 'number' ? detail.runningPort : null
}

async function ready(port: number, profileDir: string | undefined): Promise<{ port: number; launched: boolean }> {
  const manager = managerFor('127.0.0.1', port, profileDir)
  const alreadyReady = manager.isReady
  await manager.ready()
  return { port, launched: !alreadyReady && manager.ownsChrome }
}

/**
 * With no `port`, use the port the profile's Chrome runs on, or a free one; if another caller was still starting that
 * Chrome on a different port, join that one. A port given by the caller or configured by the host is used as it is. `launched` is true only
 * when this process started the Chrome during this call.
 */
export async function readyManagedChrome(
  opts: { port?: number; userDataDir?: string; probe?: ProcessProbe } = {},
): Promise<{ port: number; launched: boolean }> {
  const profileDir = opts.userDataDir ?? configuredProfileDir()
  const pinned = opts.port ?? configuredPort()
  if (pinned !== undefined) return ready(pinned, profileDir)
  const selected = await selectLaunchPort({
    ...(profileDir === undefined ? {} : { profileDir }),
    ...(opts.probe === undefined ? {} : { probe: opts.probe }),
  })
  try {
    return await ready(selected.port, profileDir)
  } catch (err) {
    const running = runningPortOf(err)
    if (running === null) throw err
    return ready(running, profileDir)
  }
}
