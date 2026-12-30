'use strict';
// Preloaded (NODE_OPTIONS --require) into the npm process only. npm offers its web approval link just when stdin and
// stdout are terminals; under nx they are pipes, and npm then fails with EOTP without printing any link.
const { basename } = require('node:path');

if (/^npm(-cli\.js)?$/.test(basename(process.argv[1] || ''))) {
  process.stdin.isTTY = true;
  process.stdout.isTTY = true;
}
