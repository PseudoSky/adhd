/**
 * guards: a spawned MCP server inherits the host's stderr, which makes that pipe blocking and hangs the host when it fills
 * tier: P
 * cites: stderr and signal lifecycle audit, 2026-12
 * gap: This cannot be observed at tier S because whether a child inherits the pipe is decided by a real spawn.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StdioMcpClient } from '../../src/clients/stdio-client';

afterEach(() => vi.restoreAllMocks());

describe('StdioMcpClient child stderr', () => {
  it('is piped and forwarded through this process, never inherited', async () => {
    const written: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      written.push(String(chunk));
      return true;
    });
    const client = new StdioMcpClient('s', {
      command: process.execPath,
      args: ['-e', "process.stderr.write('child says')"],
    } as never);
    // The child is not an MCP server, so the connect fails once it exits.
    await client.connect().catch(() => undefined);
    await vi.waitFor(() => expect(written.join('')).toContain('child says'));
  }, 30_000);
});
