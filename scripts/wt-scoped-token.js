#!/usr/bin/env node
'use strict';
// #686 - mint, list and revoke scoped tokens (lib/scoped-tokens.js). The only way one is
// ever made: no HTTP route and no MCP tool mints or changes a token or its grants.
//
//   node scripts/wt-scoped-token.js create --label <label> --grant read --out <file>   # token goes to <file>, never to the screen
//   node scripts/wt-scoped-token.js list                                              # labels, grants and dates only
//   node scripts/wt-scoped-token.js revoke --label <label>
//
// --grant may be repeated; lib/wt-grants.js names the grants. The store is
// scoped-tokens.json beside server.js (override: WT_SCOPED_TOKENS_FILE). The server
// re-reads it on every request, so a created or revoked token takes effect at once, with no
// restart. The plaintext token is written ONLY to --out (created exclusively, so an
// existing file is never overwritten) and is not recoverable afterwards: the store keeps
// its hash. Exit code: 0 ok, 1 refused, 2 usage.

const fs = require('fs');
const path = require('path');
const st = require('../lib/scoped-tokens');
const { GRANT_NAMES } = require('../lib/wt-grants');

const file = process.env.WT_SCOPED_TOKENS_FILE || path.join(__dirname, '..', 'scoped-tokens.json');
const [cmd, ...rest] = process.argv.slice(2);
const flags = (name) => rest.flatMap((a, i) => (a === `--${name}` && rest[i + 1] !== undefined ? [rest[i + 1]] : []));
const flag = (name) => flags(name)[0];
const store = st.createStore(file);

function usage(msg) {
  if (msg) console.error(msg);
  console.error(`usage: wt-scoped-token.js create --label <label> --grant <${GRANT_NAMES.join('|')}> --out <file> | list | revoke --label <label>`);
  process.exitCode = 2;
}

if (cmd === 'create') {
  const label = flag('label'); const out = flag('out'); const grants = flags('grant');
  if (!label || !out || !grants.length) usage('create needs --label, --grant and --out');
  else {
    try {
      const tokens = store.load();
      const token = st.mint(tokens, label, grants);
      fs.writeFileSync(path.resolve(out), token, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      store.save(tokens);
      const e = st.verify(tokens, token);
      console.log(`created token "${label}" (grants: ${e.grants.join(', ')}), expires in ${Math.floor((e.expires - Date.now()) / 86400000)} days; plaintext written to ${path.resolve(out)} (shown nowhere else)`);
    } catch (e) { console.error(`refused: ${e.message}`); process.exitCode = 1; }
  }
} else if (cmd === 'list') {
  const rows = st.list(store.load());
  if (!rows.length) console.log('no scoped tokens');
  for (const r of rows) console.log(`${r.label}\t${r.grants.join(',') || '(no grants)'}\texpires in ${r.daysLeft} days`);
} else if (cmd === 'revoke') {
  const label = flag('label');
  if (!label) usage('revoke needs --label');
  else {
    const tokens = store.load();
    const n = st.revoke(tokens, label);
    if (n) store.save(tokens);
    console.log(n ? `revoked ${n} token(s) labelled "${label}"` : `no token labelled "${label}"`);
    if (!n) process.exitCode = 1;
  }
} else usage();
