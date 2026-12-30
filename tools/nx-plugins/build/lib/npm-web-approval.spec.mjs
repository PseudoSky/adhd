/**
 * guards: a publish that needs npm's web approval fails for lack of a terminal, is never answered, or hangs after a
 *   failed approval
 * tier: S (real child processes; npm and the auth CLI are fake scripts)
 * cites: backlog a44cc739
 * teeth: red: node --test tools/nx-plugins/build/lib/npm-web-approval.spec.mjs -> 1 or 2 failed each, with the terminal shim not preloaded, the link not answered, npm left polling after a failed
 *   approval, or CI not excluded
 *
 * Run: node --test tools/nx-plugins/build/lib/npm-web-approval.spec.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const { approvalCli, runNpmWithApproval } = createRequire(import.meta.url)(
  './npm-web-approval.js',
);

// Like npm: no link without a terminal; with one, print it and wait until it is approved.
const FAKE_NPM = `#!/usr/bin/env node
const { existsSync } = require('node:fs');
if (!process.stdin.isTTY || !process.stdout.isTTY) { console.error('npm error code EOTP'); process.exit(1); }
console.log('Authenticate your account at:\\nhttps://registry.example/approve/1');
setInterval(() => { if (existsSync(process.env.APPROVED)) process.exit(0); }, 20);
setTimeout(() => process.exit(3), 8000);
`;

// `old`: a CLI from before the check flags, which refuses them as the real one does.
async function publishWith(outcome, { old = false, extraEnv = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'npm-approval-'));
  try {
    writeFileSync(join(dir, 'npm'), FAKE_NPM);
    chmodSync(join(dir, 'npm'), 0o755);
    writeFileSync(
      join(dir, 'cli.js'),
      `
      const fs = require('node:fs');
      const argv = process.argv.slice(2);
      if (${old} && argv.includes('--check')) {
        console.error('HOST_FLAG_INVALID: --check: unknown flag for this operation');
        process.exit(77);
      }
      fs.writeFileSync(process.env.SEEN, JSON.stringify(argv));
      if ('${outcome}' === 'signed') fs.writeFileSync(process.env.APPROVED, '');
      console.log(JSON.stringify({ outcome: '${outcome}', hint: 'fake hint', finalUrl: 'x', lockWaitMs: 7 }));
    `,
    );
    const env = {
      ...process.env,
      PATH: dir + delimiter + process.env.PATH,
      APPROVED: join(dir, 'ok'),
      SEEN: join(dir, 'seen'),
      ...extraEnv,
    };
    const res = await runNpmWithApproval(['publish'], {
      cli: approvalCli(dir, { ADHD_NPM_APPROVE_CLI: join(dir, 'cli.js') }),
      env,
    });
    const { readFileSync } = await import('node:fs');
    return { res, args: JSON.parse(readFileSync(env.SEEN, 'utf8')) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test(
  'the link npm prints is answered and npm finishes',
  { timeout: 20000 },
  async () => {
    const { res, args } = await publishWith('signed');
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(args.slice(0, 2), [
      'auth',
      'https://registry.example/approve/1',
    ]);
  },
);

test(
  'a failed approval stops npm and says why',
  { timeout: 20000 },
  async () => {
    const { res } = await publishWith('needs_action');
    assert.notEqual(res.status, 0);
    // 3 is the fake giving up on its own: npm must have been stopped, not left polling.
    assert.notEqual(res.status, 3);
    assert.match(res.stderr, /approval failed: needs_action: fake hint/);
  },
);

const flag = (args, name) => args[args.indexOf(name) + 1];

test(
  'the CLI is asked to tick the cooldown checkbox, by selector and by label',
  { timeout: 20000 },
  async () => {
    const { args } = await publishWith('signed');
    assert.equal(flag(args, '--check'), '#cooldownOptin_didOptForCooldown');
    assert.equal(flag(args, '--check-label'), 'Do not challenge');
  },
);

test(
  'the checkbox selector and label can be overridden',
  { timeout: 20000 },
  async () => {
    const { args } = await publishWith('signed', {
      extraEnv: {
        ADHD_NPM_APPROVE_CHECK: '#other',
        ADHD_NPM_APPROVE_CHECK_LABEL: 'remember me',
      },
    });
    assert.equal(flag(args, '--check'), '#other');
    assert.equal(flag(args, '--check-label'), 'remember me');
  },
);

test(
  'a CLI that does not know the check flags is run again without them',
  { timeout: 20000 },
  async () => {
    const { res, args } = await publishWith('signed', { old: true });
    assert.equal(res.status, 0, res.stderr);
    assert.ok(!args.includes('--check') && !args.includes('--check-label'));
    assert.ok(args.includes('--click'));
  },
);

test(
  'says how long the approval took and how much of it was waiting its turn',
  { timeout: 20000 },
  async () => {
    const { res } = await publishWith('signed');
    assert.equal(res.approval.lockWaitMs, 7);
    assert.ok(res.approval.ms > 0);
    assert.doesNotMatch(JSON.stringify(res.approval), /https?:/);
  },
);

test('no CLI, or a CI run, means no approval', () => {
  assert.equal(approvalCli('/nonexistent', {}), null);
  const here = fileURLToPath(import.meta.url);
  assert.equal(approvalCli('/x', { ADHD_NPM_APPROVE_CLI: here }), here);
  assert.equal(
    approvalCli('/x', { ADHD_NPM_APPROVE_CLI: here, CI: 'true' }),
    null,
  );
});

test('the CLI snapshot follows the sources, not the build output a release keeps writing', () => {
  const root = mkdtempSync(join(tmpdir(), 'npm-approval-snapshot-'));
  try {
    const put = (path, text) => {
      mkdirSync(join(root, path, '..'), { recursive: true });
      writeFileSync(join(root, path), text);
    };
    const project = 'entrypoint/stealth-search';
    // Stands in for tsc: the compiled CLI carries the source as it is now, and counts the compiles.
    put(
      'node_modules/typescript/bin/tsc',
      `const fs = require('node:fs');
       const out = process.argv[process.argv.indexOf('--outDir') + 1];
       fs.mkdirSync(out + '/bin', { recursive: true });
       fs.copyFileSync('${project}/src/api.ts', out + '/bin/cli.js');
       fs.appendFileSync('compiles', '.');`,
    );
    put(`${project}/scripts/bake-operations.mjs`, '');
    put(`${project}/src/api.ts`, 'first');
    put(`${project}/dist/api.d.ts`, 'declarations');
    const compiles = () => readFileSync(join(root, 'compiles'), 'utf8').length;

    const first = approvalCli(root, {});
    assert.equal(readFileSync(first, 'utf8'), 'first');

    // What build-bin, the bake and dist-manifest write after the snapshot was taken.
    put(`${project}/dist/bin/cli.js`, 'bin');
    put(`${project}/dist/operations.baked.json`, '{}');
    put(`${project}/dist/package.json`, '{"version":"2"}');
    assert.equal(approvalCli(root, {}), first);
    assert.equal(compiles(), 1);

    put(`${project}/src/api.ts`, 'second');
    const second = approvalCli(root, {});
    assert.equal(readFileSync(second, 'utf8'), 'second');
    // A publish may still be running the earlier one.
    assert.equal(readFileSync(first, 'utf8'), 'first');

    // A release empties dist while it builds: the newest snapshot is what answers then.
    put(`${project}/src/api.ts`, 'third');
    rmSync(join(root, project, 'dist'), { recursive: true });
    assert.equal(approvalCli(root, {}), second);
    assert.equal(compiles(), 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
