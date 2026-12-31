#!/usr/bin/env node
'use strict';
// #1046 - put a routine's token where `wake` reads it (docs/WAKE.md). The token comes on stdin, never as an
// argument (a command line is visible to other processes and kept in shell history), and is never printed.
//
//   <paste the token> | node scripts/wake-token.js <name>

const { storeToken, tokenDir } = require('../lib/wake-post');

const name = process.argv[2];
if (!name || process.stdin.isTTY) {
  console.error('usage: <the token on stdin> | node scripts/wake-token.js <name>');
  process.exit(2);
}
let input = '';
process.stdin.on('data', (d) => { input += d; });
process.stdin.on('end', () => {
  try {
    storeToken(name, input);
    console.log(`saved as "${name}" in ${tokenDir()}`);
  } catch (e) { console.error(e.message); process.exit(1); }
});
