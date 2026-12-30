'use strict';
/**
 * Runs an npm command and, when npm asks for the account to be approved on the web, answers the link with a stored
 * passkey through `stealth-search auth`. Without that CLI there is nothing to answer with, and callers run npm as usual.
 */
const { spawn, spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const {
  cpSync,
  existsSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} = require('node:fs');
const { join } = require('node:path');

const SHIM = join(__dirname, 'npm-force-tty.cjs');
// npm's security-key page needs this button pressed before it asks for the key. Override if npm redesigns the page.
const DEFAULT_CLICK =
  '#main > div:nth-of-type(2) > section:nth-of-type(1) > div:nth-of-type(1) > button:nth-of-type(1)';
// The page also offers to stop asking for a few minutes ("Do not challenge … for the next 5 minutes"). Ticking it lets
// the other publishes of a release through without a ceremony each. No box, no change in behaviour.
const DEFAULT_CHECK = '#cooldownOptin_didOptForCooldown';
const DEFAULT_CHECK_LABEL = 'Do not challenge';
// A CLI built before the check flags refuses them before it opens anything.
const CHECK_UNKNOWN = /HOST_FLAG_INVALID: --check/;
const LINK = /Authenticate your account at:\s+(https?:\/\/\S+)/;
const APPROVE_TIMEOUT_MS = 120000;

const PROJECT = 'entrypoint/stealth-search';
// A private copy of the CLI: the project's own `build` empties its dist, which a release runs just before publishing.
const SNAPSHOT = `${PROJECT}/tmp/approval-cli`;

const inCi = (env) => Boolean(env.CI) && env.CI !== 'false';

// What the compile reads from the project. Not package.json or dist: a release rewrites both while it publishes.
const SOURCES = [
  'src',
  'bin',
  'scripts/bake-operations.mjs',
  'tsconfig.json',
  'tsconfig.lib.json',
  'tsconfig.build-bin.json',
];

/** Names the snapshot of the sources as they are now; null if they cannot be read. */
function sourceKey(workspaceRoot) {
  const hash = createHash('sha256');
  const add = (path, name) => {
    if (!existsSync(path)) return;
    if (!statSync(path).isDirectory()) {
      hash.update(name).update(readFileSync(path));
      return;
    }
    for (const entry of readdirSync(path).sort())
      add(join(path, entry), `${name}/${entry}`);
  };
  try {
    for (const source of SOURCES)
      add(join(workspaceRoot, PROJECT, source), source);
  } catch {
    return null;
  }
  return hash.digest('hex').slice(0, 16);
}

const snapshotCli = (workspaceRoot, key) =>
  join(workspaceRoot, SNAPSHOT, key, 'bin/cli.js');

/** The most recently built snapshot's CLI, or null. */
function newestSnapshot(workspaceRoot) {
  const root = join(workspaceRoot, SNAPSHOT);
  if (!existsSync(root)) return null;
  const built = readdirSync(root)
    .filter((name) => !name.startsWith('.'))
    .map((name) => snapshotCli(workspaceRoot, name))
    .filter((cli) => existsSync(cli))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  return built[0] ?? null;
}

/**
 * Compile the CLI into the snapshot of the current sources. The project and its dependencies must already be built: the
 * CLI reads the declarations and package.json that `build` leaves in dist, so the snapshot starts as a copy of it. Each
 * set of sources has its own directory, filled aside and renamed, and never deleted: a publish running in parallel may be
 * using it. @returns {boolean}
 */
function buildApprovalCli(workspaceRoot, env = process.env) {
  const dist = join(workspaceRoot, PROJECT, 'dist');
  if (inCi(env) || !existsSync(join(dist, 'api.d.ts'))) return false;
  const key = sourceKey(workspaceRoot);
  if (key === null) return false;
  if (existsSync(snapshotCli(workspaceRoot, key))) return true;
  const final = join(workspaceRoot, SNAPSHOT, key);
  const next = join(workspaceRoot, SNAPSHOT, `.next-${process.pid}`);
  const run = (args) =>
    spawnSync(process.execPath, args, {
      cwd: workspaceRoot,
      stdio: ['ignore', 'inherit', 'inherit'],
    }).status === 0;
  let built = false;
  try {
    rmSync(next, { recursive: true, force: true });
    cpSync(dist, next, { recursive: true });
    built =
      run([
        'node_modules/typescript/bin/tsc',
        '-p',
        `${PROJECT}/tsconfig.build-bin.json`,
        '--outDir',
        next,
        '--rootDir',
        PROJECT,
        '--baseUrl',
        PROJECT,
        '--composite',
        'false',
        '--noEmitOnError',
      ]) && run([`${PROJECT}/scripts/bake-operations.mjs`, next]);
    if (built) renameSync(next, final);
  } catch {
    // dist changed under the copy, or another publish put its snapshot there first.
  }
  rmSync(next, { recursive: true, force: true });
  return existsSync(snapshotCli(workspaceRoot, key));
}

/** The CLI that answers approval links, built for the current sources; null when there is none. Local releases only. */
function approvalCli(workspaceRoot, env = process.env) {
  if (inCi(env)) return null;
  if (env.ADHD_NPM_APPROVE_CLI)
    return existsSync(env.ADHD_NPM_APPROVE_CLI)
      ? env.ADHD_NPM_APPROVE_CLI
      : null;
  // A build that fails leaves an earlier snapshot, which still answers.
  return buildApprovalCli(workspaceRoot, env)
    ? snapshotCli(workspaceRoot, sourceKey(workspaceRoot))
    : newestSnapshot(workspaceRoot);
}

function answer(cli, url, env, { check = true } = {}) {
  const args = [
    cli,
    'auth',
    url,
    '--click',
    env.ADHD_NPM_APPROVE_CLICK || DEFAULT_CLICK,
    ...(check
      ? [
          '--check',
          env.ADHD_NPM_APPROVE_CHECK || DEFAULT_CHECK,
          '--check-label',
          env.ADHD_NPM_APPROVE_CHECK_LABEL || DEFAULT_CHECK_LABEL,
        ]
      : []),
    '--timeout-ms',
    String(APPROVE_TIMEOUT_MS),
  ];
  return new Promise((resolve) => {
    let out = '';
    let err = '';
    const child = spawn(process.execPath, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env,
    });
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => resolve({ ok: false, detail: e.message }));
    child.on('close', () => {
      let result;
      try {
        result = JSON.parse(out);
      } catch {
        if (check && CHECK_UNKNOWN.test(err))
          return resolve(answer(cli, url, env, { check: false }));
        return resolve({
          ok: false,
          detail: err.trim().slice(-600) || 'auth printed no result',
        });
      }
      // Says whether the default selector still matches npm's page.
      if (result.checkbox)
        console.error(
          `publish: approval cooldown checkbox: ${result.checkbox}`,
        );
      const { lockWaitMs } = result;
      if (result.outcome === 'signed') return resolve({ ok: true, lockWaitMs });
      // The page's buttons and their selectors are what ADHD_NPM_APPROVE_CLICK needs if npm's page differs.
      const controls = ((result.page && result.page.controls) || [])
        .map((c) => `\n  ${c.text}: ${c.selector}`)
        .join('');
      resolve({
        ok: false,
        lockWaitMs,
        detail: `${result.outcome}: ${result.hint || ''} (page: ${(result.page && result.page.title) || result.finalUrl})${controls}`,
      });
    });
  });
}

/**
 * @returns {Promise<{status: number, stderr: string, approval?: {ms: number, lockWaitMs?: number}}>} the shape of the
 *   spawnSync result the executor reads, plus how long an approval took and, if the CLI says, how much of it was spent
 *   waiting its turn. Durations only: never the link.
 */
function runNpmWithApproval(args, { cli, env = process.env }) {
  const npmEnv = {
    ...env,
    npm_config_browser: 'false',
    npm_config_color: 'false',
    npm_config_progress: 'false',
    NODE_OPTIONS: `${env.NODE_OPTIONS || ''} --require "${SHIM}"`.trim(),
  };
  return new Promise((resolve) => {
    const npm = spawn('npm', args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: npmEnv,
    });
    let stdout = '';
    let stderr = '';
    let approval = null;
    let timing;
    npm.stdout.on('data', (d) => {
      process.stdout.write(d);
      stdout += d;
      const link = !approval && LINK.exec(stdout);
      if (!link) return;
      console.error(
        'publish: npm asked for approval; answering it with the stored passkey',
      );
      // auth runs with the caller's environment, not npm's.
      const asked = Date.now();
      approval = answer(cli, link[1], env).then((r) => {
        timing = {
          ms: Date.now() - asked,
          ...(Number.isFinite(r.lockWaitMs)
            ? { lockWaitMs: r.lockWaitMs }
            : {}),
        };
        // npm polls its link for as long as it is allowed to; an unanswered one would hang the release.
        if (!r.ok) npm.kill();
        return r;
      });
    });
    npm.stderr.on('data', (d) => (stderr += d));
    npm.on('error', (e) => resolve({ status: 1, stderr: e.message }));
    npm.on('close', async (code) => {
      const r = approval ? await approval : null;
      if (r && !r.ok)
        stderr += `\npublish: the passkey approval failed: ${r.detail}\n`;
      resolve({
        status: code === null ? 1 : code,
        stderr,
        ...(timing ? { approval: timing } : {}),
      });
    });
  });
}

module.exports = {
  approvalCli,
  buildApprovalCli,
  runNpmWithApproval,
  DEFAULT_CLICK,
  DEFAULT_CHECK,
  DEFAULT_CHECK_LABEL,
};
