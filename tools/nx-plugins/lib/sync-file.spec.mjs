import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';

const { writeFileIfChanged, syncCopy } = createRequire(import.meta.url)('./sync-file.js');

let dir;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'sync-file-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test('an unchanged file is not rewritten', () => {
  const to = join(dir, 'a');
  writeFileSync(to, 'same');
  const before = statSync(to).ino;
  assert.equal(writeFileIfChanged(to, 'same'), false);
  writeFileSync(join(dir, 'src'), 'same');
  syncCopy(join(dir, 'src'), to);
  assert.equal(statSync(to).ino, before);
});

test('a changed file is replaced by rename, so an open reader never sees it truncated', () => {
  const to = join(dir, 'a');
  writeFileSync(to, 'old');
  const before = statSync(to).ino;
  assert.equal(writeFileIfChanged(to, 'new'), true);
  assert.equal(readFileSync(to, 'utf8'), 'new');
  assert.notEqual(statSync(to).ino, before);
  assert.deepEqual(readdirSync(dir), ['a']);
});

test('syncCopy copies a directory tree and keeps the source mode', () => {
  mkdirSync(join(dir, 'src', 'nested'), { recursive: true });
  writeFileSync(join(dir, 'src', 'nested', 'bin'), 'x');
  chmodSync(join(dir, 'src', 'nested', 'bin'), 0o755);
  syncCopy(join(dir, 'src'), join(dir, 'out'));
  assert.equal(readFileSync(join(dir, 'out', 'nested', 'bin'), 'utf8'), 'x');
  assert.equal(statSync(join(dir, 'out', 'nested', 'bin')).mode & 0o777, 0o755);
});
