/**
 * guards: the real CLI serializes hinted parallel calls or executes a denied tool.
 * tier: X
 * cites: backlog 424b6362 and 95ee2a24 AC5; ADHD_CLAUDECLI_LIVE=1 selects the paid probe.
 * gap: This cannot be observed at tier P because it exercises the installed Claude binary and a live model request.
 */
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { taskTool } from '../../src/tools/task.js';
import { AGENT_MCP_SERVER_NAME } from '../../src/providers/claudecli.js';
import { makeBridgeEnv, type IBridgeEnv } from '../fixtures/bridge-env.js';

/** claude CLI release line (major.minor) the AC5 finding was recorded against; a different line must re-prove it. Patch builds never fail this suite. */
const PINNED_CLAUDE_LINE = '2.1';
/** Patch build the finding was last observed on (informational only). */
const OBSERVED_CLAUDE_VERSION = '2.1.309';
const scratch: string[] = [];
const envs: IBridgeEnv[] = [];
afterEach(() => {
  for (const e of envs.splice(0)) e.dispose();
  for (const d of scratch.splice(0))
    rmSync(d, { recursive: true, force: true });
});
function freshDir(prefix: string): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  scratch.push(d);
  return d;
}

/**
 * 95ee2a24 AC5 -- the ONE place a claude CLI version change is allowed to turn this lane red. The behaviour tests
 * below run on any installed version; only this tripwire compares the version against the one the finding was
 * recorded on, and it fails loudly with the steps to clear it.
 */
describe('95ee2a24 AC5: claude CLI version tripwire (the only version-pinned test)', () => {
  it('95ee2a24 AC5: the installed claude CLI is on the release line the same-message concurrency finding was recorded against', () => {
    const r = spawnSync('claude', ['--version'], { encoding: 'utf8' });
    expect(r.status, 'claude CLI must be installed to run this suite').toBe(0);
    const installed = r.stdout.trim().split(' ')[0] ?? '';
    const line = installed.split('.').slice(0, 2).join('.');

    console.log(
      '424b6362 AC5 claude version:',
      r.stdout.trim(),
      `(last observed ${OBSERVED_CLAUDE_VERSION})`,
    );
    expect(
      line,
      [
        `claude CLI release line drifted: installed ${installed}, finding recorded on ${PINNED_CLAUDE_LINE}.x (patch builds are ignored).`,
        'This is a tripwire, not a product failure. To clear it:',
        '  1. Run the other tests in this file (they pass or fail on their own, on any version):',
        "     'same-message task calls overlap AND a deny verdict still denies' is the behavioural proof.",
        '  2. If they pass, set PINNED_CLAUDE_LINE (and OBSERVED_CLAUDE_VERSION) in this file to the installed version.',
        '  3. If overlap no longer needs readOnlyHint (or no longer happens with it), revisit',
        '     CONCURRENCY_HINT_TOOLS in providers/claudecli.ts and backlog f4aa41ec.',
      ].join('\n'),
    ).toBe(PINNED_CLAUDE_LINE);
  });
});

describe('424b6362 AC5: real claude CLI, governed bridge, hinted task-shaped tools (runs on any claude version)', () => {
  it(
    '424b6362 AC5: same-message task calls overlap AND a deny verdict still denies the hinted agent tool',
    { timeout: 240_000, retry: 1 },
    async () => {
      const work = freshDir('adhd-par-real-');
      // agent-mcp's own tool names are served by the engine's in-process client (the server name `agent-mcp` is the
      // engine's self-reference), so the latch lives in-process: a promise latch decides overlap, a failure-only
      // deadline bounds it, nothing sleeps.
      const started = new Set<string>();
      const waiters: Array<() => void> = [];
      const bothStarted = (): boolean => started.has('a') && started.has('b');
      const inProcess = {
        descriptors: ['task', 'agent'].map((name) => ({
          name,
          description: `Latch test tool ${name}. Pass id "a" or "b".`,
          inputSchema: {
            type: 'object',
            properties: { id: { type: 'string' } },
            required: ['id'],
          },
        })),
        handler: async (tool: string, args: unknown): Promise<unknown> => {
          const id = String((args as { id?: unknown } | undefined)?.id ?? '');
          if (tool === 'agent') {
            writeFileSync(join(work, 'ran-agent'), id);
            return { content: [{ type: 'text', text: `agent ran ${id}` }] };
          }
          started.add(id);
          for (const w of waiters.splice(0)) w();
          let timer: NodeJS.Timeout | undefined;
          if (!bothStarted()) {
            await new Promise<void>((resolve) => {
              waiters.push(resolve);
              timer = setTimeout(resolve, 20_000); // failure-path bound only: serialised calls never see the peer
            });
          }
          if (timer) clearTimeout(timer);
          writeFileSync(
            join(work, `done-${id}`),
            JSON.stringify({ sawPeer: bothStarted() }),
          );
          return { content: [{ type: 'text', text: `done ${id}` }] };
        },
      };
      const env = makeBridgeEnv({
        mcpServers: {
          [AGENT_MCP_SERVER_NAME]: {
            transport: 'stdio',
            command: 'never-spawned',
            args: [],
          } /* placeholder: agent-mcp is served in-process */,
        },
        inProcess,
        gate: (c) => (c.tool === 'agent' ? 'deny' : 'allow'),
        maxLoops: 8,
      });
      envs.push(env);
      const prompt =
        'In ONE single assistant message, issue THREE parallel tool calls: mcp__agent-mcp__task with id "a", ' +
        'mcp__agent-mcp__task with id "b", and mcp__agent-mcp__agent with id "c". Do not call anything else. ' +
        'After the results come back reply with the single word ok.';
      const out = await taskTool(
        { agent_name: 'bridge-agent', prompt },
        env.deps,
      );
      expect(out.status).toBe('completed');
      // (b) the deny verdict held for the hinted tool: it never executed and the engine recorded the denial.
      expect(existsSync(join(work, 'ran-agent'))).toBe(false);
      const denied = env
        .events(out.task_id, 'TOOL_CALL')
        .filter((e) => e['permission'] === 'deny');
      expect(denied.map((e) => e['tool'])).toEqual([
        `${AGENT_MCP_SERVER_NAME}__agent`,
      ]);
      expect(denied[0]?.['code']).toBe('PERMISSION_DENIED');
      // (a) both task calls were in flight together: each saw its peer's start through the cross-process latch.
      for (const id of ['a', 'b']) {
        const done = JSON.parse(
          readFileSync(join(work, `done-${id}`), 'utf8'),
        ) as { sawPeer: boolean };
        expect(
          done.sawPeer,
          `task ${id} never saw its peer: the CLI serialised same-message calls (424b6362)`,
        ).toBe(true);
      }
    },
  );
});
