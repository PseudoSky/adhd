/**
 * The Chrome profile the host configured (`configureManagers({ userDataDir })`), used wherever a call names none, so
 * every operation addresses the same Chrome.
 */
let profileDir: string | undefined

export function setConfiguredProfileDir(dir: string | undefined): void {
  profileDir = dir
}

/** The configured profile, or undefined for the library default. */
export function configuredProfileDir(): string | undefined {
  return profileDir
}
