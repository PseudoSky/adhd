#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runCli } from './index';

process.exitCode = runCli(process.argv.slice(2), {
  version: () =>
    JSON.parse(readFileSync(join(__dirname, '../package.json'), 'utf8'))
      .version,
  stdout: (message) => process.stdout.write(message),
  stderr: (message) => process.stderr.write(message),
});
