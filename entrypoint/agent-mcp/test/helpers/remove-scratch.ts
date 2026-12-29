/**
 * remove-scratch.ts - guarded teardown for an e2e scratch directory that held a spawned agent-mcp's HOME.
 *
 * agent-mcp writes a READ-ONLY tree under `<HOME>/.adhd/agent-mcp/production/temp/exit-shim/<hash>` (mode
 * 0555, thousands of entries). A plain `rmSync(..., { recursive: true })` cannot unlink inside a read-only
 * directory and fails with ENOTEMPTY, which leaves the scratch behind and fails the suite at teardown. This
 * helper restores write permission on every directory below the target first, then removes it.
 *
 * Guard: it throws when `target` does not resolve strictly inside `root`, so a bad variable can never delete
 * outside the repository's `tmp/<package>/` scratch root (AGENTS.md: fs removals in tests).
 *
 * Not a test file, so vitest does not collect it.
 */
import fs from 'node:fs';
import path from 'node:path';

function makeTreeWritable(dir: string): void {
  fs.chmodSync(dir, 0o755);
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) makeTreeWritable(path.join(dir, entry.name));
  }
}

/** Removes `target` (a directory strictly inside `root`), first making every directory below it writable. */
export function removeScratch(target: string, root: string): void {
  const resolved = path.resolve(target);
  const resolvedRoot = path.resolve(root);
  if (!resolved.startsWith(resolvedRoot + path.sep)) {
    throw new Error(`remove-scratch: refusing to remove ${resolved}: outside scratch root ${resolvedRoot}`);
  }
  if (!fs.existsSync(resolved)) return;
  makeTreeWritable(resolved);
  fs.rmSync(resolved, { recursive: true, force: true });
}
