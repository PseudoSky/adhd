/** The launch lock a spec expects for `profileDir` under `tmp`: one lock per profile, whatever the port. */
import { createHash } from 'node:crypto';

export const launchLockFor = (tmp: string, profileDir: string): string =>
  `${tmp}/stealth-chrome-launch-${createHash('sha256').update(profileDir).digest('hex').slice(0, 16)}.lock`;
