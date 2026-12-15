#!/usr/bin/env node
'use strict';
// #686 - mint, list and revoke read-only tokens (lib/read-tokens.js).
//
//   node scripts/wt-read-token.js create --label <label> --out <file>   # token goes to <file>, never to the screen
//   node scripts/wt-read-token.js list                                  # labels and dates only
//   node scripts/wt-read-token.js revoke --label <label>
//
// The store is read-tokens.json beside server.js (override: WT_READ_TOKENS_FILE). The
// server re-reads it on every request, so a created or revoked token takes effect at once,
// with no restart. The plaintext token is written ONLY to --out (created exclusively, so
// an existing file is never overwritten) and is not recoverable afterwards: the store
// keeps its hash. Exit code: 0 ok, 1 refused, 2 usage.

const fs = require('fs');
const path = require('path');
const rt = require('../lib/read-tokens');

const file = process.env.WT_READ_TOKENS_FILE || path.join(__dirname, '..', 'read-tokens.json');
const [cmd, ...rest] = process.argv.slice(2);
const flag = (name) => { const i = rest.indexOf(`--${name}`); return i >= 0 ? rest[i + 1] : undefined; };
const store = rt.createStore(file);

function usage(msg) {
  if (msg) console.error(msg);
  console.error('usage: wt-read-token.js create --label <label> --out <file> | list | revoke --label <label>');
  process.exitCode = 2;
}

if (cmd === 'create') {
  const label = flag('label'); const out = flag('out');
  if (!label || !out) usage('create needs --label and --out');
  else {
    try {
      const tokens = store.load();
      const token = rt.mint(tokens, label);
      fs.writeFileSync(path.resolve(out), token, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      store.save(tokens);
      const e = rt.list(tokens).find((x) => x.label === label);
      console.log(`created read-only token "${label}", expires in ${e.daysLeft} days; plaintext written to ${path.resolve(out)} (shown nowhere else)`);
    } catch (e) { console.error(`refused: ${e.message}`); process.exitCode = 1; }
  }
} else if (cmd === 'list') {
  const rows = rt.list(store.load());
  if (!rows.length) console.log('no read-only tokens');
  for (const r of rows) console.log(`${r.label}\texpires in ${r.daysLeft} days`);
} else if (cmd === 'revoke') {
  const label = flag('label');
  if (!label) usage('revoke needs --label');
  else {
    const tokens = store.load();
    const n = rt.revoke(tokens, label);
    if (n) store.save(tokens);
    console.log(n ? `revoked ${n} token(s) labelled "${label}"` : `no token labelled "${label}"`);
    if (!n) process.exitCode = 1;
  }
} else usage();
