'use strict';
// #886 - a stand-in agent for a PTY: it draws Claude's composer (lib/agents.js readiness) and writes
// every byte typed into it to <dir>/<session id>. It never starts a turn.
const fs = require('fs');
const path = require('path');
const file = path.join(process.argv[2], process.env.WT_SESSION_ID || 'unknown');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.on('data', (d) => fs.appendFileSync(file, d));
process.stdout.write(`${String.fromCodePoint(0x276f, 0xa0)} ready\n${String.fromCodePoint(27)}[>0q`);
