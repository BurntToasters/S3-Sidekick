#!/usr/bin/env node
const red = "\x1b[31m";
const reset = "\x1b[0m";
const msg =
  "[NOTICE] Release cleanup fast-forwards this checkout to its upstream. A dirty tree is refused unless ALLOW_RELEASE_CLEANUP_STASH=1 is set; then local changes are stashed for recovery, not discarded.";
console.error(`\n${red}${msg}${reset}\n`);

const delay = process.stdout.isTTY ? 3000 : 0;
setTimeout(() => {
  process.exit(0);
}, delay);
