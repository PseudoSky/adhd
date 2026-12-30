'use strict';
/**
 * Writers for files that another task may be reading (`dist/` during a release: assets and the manifest are
 * re-stamped by `version` while `publish-hygiene` packs). An unchanged file is left untouched; a changed one is
 * written beside the target and renamed over it, so a reader sees the old content or the new, never a partial one.
 */
const { copyFileSync, readFileSync, readdirSync, renameSync, mkdirSync, rmSync, statSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');

function sameContent(path, content) {
  try { return readFileSync(path).equals(content); } catch { return false; }
}

function replace(to, stage) {
  const tmp = `${to}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    stage(tmp);
    renameSync(tmp, to);
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** @returns {boolean} true when the file was (re)written */
function writeFileIfChanged(to, content) {
  if (sameContent(to, Buffer.from(content))) return false;
  replace(to, (tmp) => writeFileSync(tmp, content));
  return true;
}

/** Copy a file or a directory tree; mode bits follow the source. */
function syncCopy(from, to) {
  if (statSync(from).isDirectory()) {
    mkdirSync(to, { recursive: true });
    for (const entry of readdirSync(from)) syncCopy(join(from, entry), join(to, entry));
    return;
  }
  if (sameContent(to, readFileSync(from))) return;
  replace(to, (tmp) => copyFileSync(from, tmp));
}

module.exports = { writeFileIfChanged, syncCopy };
