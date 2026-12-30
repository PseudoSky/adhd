/**
 * guards: auth or importPasskeys becomes an MCP tool, the CLI stops taking their operand, or their typed failure is reported as a host boot failure
 * tier: S
 * cites: backlog a44cc739
 * teeth: red: npx vitest run test/unit/hosts/webauthn-commands.spec.ts -> 1 failed each, with no operation hidden from MCP, or no core code preserved
 */
import { StealthCoreBrowserError } from '@adhd/stealth-core-browser';
import { describe, expect, it, vi } from 'vitest';
import { runCli } from '../../../src/cli.js';
import { asHostError, hostExitCode } from '../../../src/host-errors.js';
import { withoutCliOnly } from '../../../src/server.js';
import {
  BUILD_TIMEOUT_MS,
  cliHarness,
  fakeVerbs,
  packageFor,
} from '../../helpers/hosts/host-harness.js';

describe('the WebAuthn commands', () => {
  it(
    'are left out of the package the MCP host serves',
    async () => {
      const built = withoutCliOnly(await packageFor(fakeVerbs(vi.fn)));
      const tools = built.surface.map((s) => s.mcpTool);
      expect(tools).toContain('stealth_search');
      expect(tools).not.toContain('stealth_auth');
      expect(tools).not.toContain('stealth_importPasskeys');
      expect(Object.keys(built.pkg.schemas)).not.toContain('auth');
      expect(Object.keys(built.pkg.fns ?? {})).not.toContain('auth');
    },
    BUILD_TIMEOUT_MS,
  );

  it(
    'take the url or the file as an operand on the command line',
    async () => {
      const verbs = fakeVerbs(vi.fn);
      expect(
        await runCli(['auth', 'https://example.com/a'], cliHarness(verbs).deps),
      ).toBe(0);
      expect(
        await runCli(['importPasskeys', 'export.json'], cliHarness(verbs).deps),
      ).toBe(0);
      expect(verbs['auth']).toHaveBeenCalledWith({
        url: 'https://example.com/a',
      });
      expect(verbs['importPasskeys']).toHaveBeenCalledWith({
        file: 'export.json',
      });
    },
    BUILD_TIMEOUT_MS,
  );

  it('keep the code and exit status of a refused URL', () => {
    const refused = StealthCoreBrowserError.of('WEBAUTHN_URL_REFUSED', 'no');
    expect(asHostError(refused).code).toBe('WEBAUTHN_URL_REFUSED');
    expect(hostExitCode(refused)).toBe(80);
  });
});
