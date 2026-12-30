/**
 * The Chrome profile the host configured (`configureManagers({ userDataDir })`), used wherever a call names none, so
 * every operation addresses the same Chrome.
 */
let profileDir: string | undefined

export function setConfiguredProfileDir(dir: string | undefined): void {
  profileDir = dir
}

let cdpPort: number | undefined

export function setConfiguredPort(port: number | undefined): void {
  cdpPort = port
}

/** The port the host was told to use, or undefined when the profile's own Chrome (or a free port) decides. */
export function configuredPort(): number | undefined {
  return cdpPort
}

/** The configured profile, or undefined for the library default. */
export function configuredProfileDir(): string | undefined {
  return profileDir
}
