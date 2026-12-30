'use strict';
/**
 * release-waves.js — topological waves over the PENDING set only.
 *
 * Wave 0 holds pending projects with no pending runtime dependency; wave N holds projects whose pending
 * dependencies are all in earlier waves. A dependency that is NOT pending is ignored: it is already on the
 * registry at the version the dependent's range resolves to, so nothing has to be ordered against it.
 *
 * This replaces the ordering the removed `^version` / `^publish` closure edges gave for free, without pulling
 * unchanged dependencies into the task graph. A cycle among pending projects throws — never silently ordered.
 */

/**
 * @param {Array<{name:string, deps:Array<{depName:string}>}>} releaseSet discoverReleaseSet() output
 * @param {string[]} pendingNames npm package names that need release
 * @returns {string[][]} waves of npm package names, each sorted
 */
function computeWaves(releaseSet, pendingNames) {
  const pending = new Set(pendingNames);
  const need = new Map();
  for (const p of releaseSet) {
    if (!pending.has(p.name)) continue;
    need.set(
      p.name,
      new Set(
        p.deps
          .map((d) => d.depName)
          .filter((n) => pending.has(n) && n !== p.name),
      ),
    );
  }
  for (const n of pending)
    if (!need.has(n))
      throw new Error(
        `release-waves: pending project ${n} is not in the release set`,
      );
  const waves = [];
  const done = new Set();
  while (done.size < need.size) {
    const wave = [...need]
      .filter(([n, ds]) => !done.has(n) && [...ds].every((d) => done.has(d)))
      .map(([n]) => n)
      .sort();
    if (!wave.length) {
      const stuck = [...need.keys()].filter((n) => !done.has(n)).sort();
      throw new Error(
        `release-waves: dependency cycle among pending projects: ${stuck.join(', ')}`,
      );
    }
    for (const n of wave) done.add(n);
    waves.push(wave);
  }
  return waves;
}

/**
 * Start each project as soon as its own dependencies have succeeded, at most `concurrency` at once. A publish spends
 * minutes waiting for the registry, so holding it for the rest of a wave adds that wait to the release. After the
 * first failure nothing new starts; what is already running finishes.
 *
 * @param {{ deps: Record<string,string[]>, concurrency: number, start: (name:string) => Promise<number> }} opts
 *        `deps` lists, for every project, the other projects in `deps` it must wait for; `start` resolves to an exit code.
 * @returns {Promise<{exit:number, succeeded:string[], failed:string[], unstarted:string[]}>}
 */
function runDependencyOrder({ deps, concurrency, start }) {
  const waiting = new Set(Object.keys(deps).sort());
  const succeeded = [];
  const failed = [];
  const done = new Set();
  let running = 0;
  let exit = 0;
  return new Promise((resolve, reject) => {
    const settle = (name, code) => {
      running -= 1;
      if (code === 0) {
        done.add(name);
        succeeded.push(name);
      } else {
        failed.push(name);
        exit = exit || code;
      }
      launch();
    };
    const launch = () => {
      for (const name of waiting) {
        if (exit !== 0 || running >= concurrency) break;
        if (!deps[name].every((d) => done.has(d))) continue;
        waiting.delete(name);
        running += 1;
        Promise.resolve()
          .then(() => start(name))
          .then(
            (code) => settle(name, code),
            () => settle(name, 1),
          );
      }
      if (running > 0) return;
      const unstarted = [...waiting];
      if (exit === 0 && unstarted.length)
        reject(
          new Error(
            `release-waves: dependency cycle among: ${unstarted.join(', ')}`,
          ),
        );
      else resolve({ exit, succeeded, failed, unstarted });
    };
    launch();
  });
}

/** Package names whose published version differs between two published-state snapshots. */
function publishedSince(before, after) {
  return Object.keys(after)
    .filter((name) => before[name]?.version !== after[name].version)
    .sort();
}

module.exports = { computeWaves, runDependencyOrder, publishedSince };
