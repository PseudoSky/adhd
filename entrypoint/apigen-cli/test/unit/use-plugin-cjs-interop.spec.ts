/**
 * guards: --use of a CommonJS plugin package takes the exports wrapper for the plugin
 * tier: S
 * cites: apigen-cli CHANGELOG 0.2.16
 *
 * `--use <package>` of a built (CommonJS) plugin package. Node's import() of a
 * CommonJS module puts the whole `module.exports` object on `default`, so the
 * plugin sits one level down. Taking that wrapper as the plugin crashed every
 * run with "Cannot read properties of undefined (reading 'layer')".
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadUsePlugins } from '../../src/lib/commands/run';

let dir: string;

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apigen-use-cjs-'));
});

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const PLUGIN = `{ id: 'x', capabilities: { layer: { layer: (call, next) => next() } } }`;

function fixture(name: string, body: string): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, body);
  return file;
}

describe('loadUsePlugins with a CommonJS plugin module', () => {
  it.each([
    [
      'default and named exports, the shape of the built logger package',
      'both.cjs',
      `const p = ${PLUGIN}; class Logger {}\nexports.Logger = Logger;\nexports.default = p;\nexports.loggerPlugin = p;\n`,
    ],
    ['only a `plugin` export', 'named.cjs', `exports.plugin = ${PLUGIN};\n`],
    ['module.exports is the plugin', 'whole.cjs', `module.exports = ${PLUGIN};\n`],
  ])('finds the plugin: %s', async (_label, name, body) => {
    const [plugin] = await loadUsePlugins([fixture(name, body)]);
    expect(plugin?.id).toBe('x');
    expect(typeof plugin?.capabilities.layer?.layer).toBe('function');
  });

  it('rejects a module that exports no plugin, naming the specifier', async () => {
    const file = fixture('none.cjs', 'exports.default = { other: 1 };\n');
    await expect(loadUsePlugins([file])).rejects.toThrow(
      /module exported no plugin/
    );
  });
});
