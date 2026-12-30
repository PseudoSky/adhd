/**
 * guards: the MCP host drops --cdp-port, so its operations use another port than the one it was started with
 * tier: S
 * teeth: red: npx vitest run test/unit/hosts/mcp-cdp-port.spec.ts -> 1 failed, with configureManagers given no port
 */
import { describe, expect, it } from 'vitest';
import { managerSettings, parseHostFlags } from '../../../src/host-flags.js';

const settings = (...argv: string[]) => parseHostFlags(argv, 'mcp').settings;

describe('what the MCP host tells the Chrome managers', () => {
  it('passes a chosen port and profile, and neither when left at the default', () => {
    expect(
      managerSettings(
        settings('--cdp-port', '9333', '--user-data-dir', '/p'),
      ),
    ).toMatchObject({ cdpPort: 9333, userDataDir: '/p' });
    const defaults = managerSettings(settings());
    expect(defaults).not.toHaveProperty('cdpPort');
    expect(defaults).not.toHaveProperty('userDataDir');
  });
});
