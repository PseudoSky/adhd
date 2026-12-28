/**
 * guards: a spawned MCP server inherits the host's stderr, which makes that pipe blocking and hangs the host when it fills
 * tier: S
 * cites: stderr and signal lifecycle audit, 2026-12
 */
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StdioMcpClient } from '../../src/clients/stdio-client';

const seen: Array<{ stderr?: string }> = [];
const stream = new PassThrough();

vi.mock('@modelcontextprotocol/sdk/client/stdio.js', () => ({
  StdioClientTransport: class {
    stderr = stream;
    constructor(options: { stderr?: string }) {
      seen.push(options);
    }
    async start(): Promise<void> {
      throw new Error('no child in this test');
    }
    async close(): Promise<void> {}
    async send(): Promise<void> {}
  },
}));

afterEach(() => vi.restoreAllMocks());

describe('StdioMcpClient child stderr', () => {
  it('is piped and forwarded to this process, never inherited', async () => {
    const written: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      written.push(String(chunk));
      return true;
    });
    const client = new StdioMcpClient('s', { command: 'x' } as never);
    await client.connect().catch(() => undefined);
    stream.write('child says');
    await new Promise((r) => setImmediate(r));
    expect(seen[0]?.stderr).toBe('pipe');
    expect(written).toContain('child says');
  });
});
