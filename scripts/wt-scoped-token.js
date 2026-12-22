#!/usr/bin/env node
'use strict';
// #686/#769 - mint, list and revoke scoped tokens (lib/scoped-tokens.js). The only way one is
// ever registered: no HTTP route mints, registers or changes a token or its grants.
//
//   node scripts/wt-scoped-token.js create --label <label> --grant read|bridge [--days 1..180] [--renew|--no-renew] --out <file>   # token goes to <file>, never to the screen
//   node scripts/wt-scoped-token.js list                       # id, label, grants, expiry, and whether it renews by itself
//   node scripts/wt-scoped-token.js renew --id <12 hex> on|off  # whether ONE token renews by itself
//   node scripts/wt-scoped-token.js revoke --id <12 hex>      # ONE token, by the id `create` and `list` print
//   node scripts/wt-scoped-token.js enroll --hash <64 hex> --label <label> --grant read|bridge [--days 1..180]
//
// `enroll` (#846) registers a token made SOMEWHERE ELSE by its SHA-256: the token itself never comes here.
// `duet-bridge.js install` runs it on an entry server through the cluster's /api/exec. It prints ONE JSON line,
// `{verb, ok, id, expires, created}` or `{verb, ok:false, reason}`; the same hash, label and grants again is
// `created:false` and extends nothing. A bad argument exits 2 with that line (never the usage text, which is
// how a caller knows a script too old to have this verb).
//
// A `bridge` token renews by itself when it is used with under 30 days left (--no-renew: it does not); any other only with
// --renew. Same token, same grants, the life it was made with. An ended or revoked token never comes back.
// Replacing one: `create` a new token (the same label is fine), switch the holder to it, then `revoke --id` the
// old one; both are valid in between. There is no revoke by label: it dropped the new token with the old.
// --grant may be repeated; lib/wt-grants.js names the grants. A token lives 90 days unless --days says
// otherwise (a whole number 1..180). The store is scoped-tokens.json beside server.js (override:
// WT_SCOPED_TOKENS_FILE). The server re-reads it on every request, so a created or revoked token takes
// effect at once, with no restart. The plaintext token is written ONLY to --out (created exclusively, so an
// existing file is never overwritten) and is not recoverable afterwards: the store keeps its hash.
// Exit code: 0 ok, 1 refused or nothing matched, 2 usage.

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
  console.error(`usage: wt-scoped-token.js create --label <label> --grant <${GRANT_NAMES.join('|')}> [--days 1-${st.MAX_DAYS}] [--renew|--no-renew] --out <file> | list | renew --id <${'x'.repeat(12)}> on|off | revoke --id <${'x'.repeat(12)}> | enroll --hash <64 hex> --label <label> --grant <grant> [--days N]`);
  process.exitCode = 2;
}
const expiry = (days) => (days < 0 ? 'expired' : `expires in ${days} days`);
/** The tokens, or null after refusing: an ABSENT store is empty, but one that exists and cannot be read is never
 *  read as empty (create would mint into `{}` and rename it over every other token; list and revoke would say
 *  "none"; #264). The file is not touched. */
function readOrRefuse(say = (why) => console.error(`refused: ${why}`)) {
  const r = store.read();
  if (r.ok) return r.tokens;
  say(`the scoped-token store is unreadable (${r.reason}); it was left untouched. Repair or remove ${file}, then run this again.`);
  process.exitCode = 1;
  return null;
}
const daysOf = (arg) => (arg === undefined ? st.DEFAULT_DAYS : (/^\d+$/.test(arg) ? Number(arg) : NaN));
/** `enroll`'s one answer: a JSON line a program reads. It never holds the hash it was given. */
const answer = (o, code = 0) => { console.log(JSON.stringify({ verb: 'enroll', ...o })); if (code) process.exitCode = code; };

if (cmd === 'create') {
  const label = flag('label'); const out = flag('out'); const grants = flags('grant');
  const days = daysOf(flag('days'));
  if (!label || !out || !grants.length) usage('create needs --label, --grant and --out');
  else if (!st.isLifetime(days)) usage(`--days must be a whole number from 1 to ${st.MAX_DAYS}`);
  else {
    const tokens = readOrRefuse();
    let wrote = false; // the --out file is ours only once `wx` created it
    if (tokens) try {
      const token = st.mint(tokens, label, grants, Date.now(), days);
      if (rest.includes('--renew') || rest.includes('--no-renew')) tokens[st.hashOf(token)].renews = !rest.includes('--no-renew');
      fs.writeFileSync(path.resolve(out), token, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      wrote = true;
      store.save(tokens);
      const e = st.verify(tokens, token);
      console.log(`created token ${e.id} "${label}" (grants: ${e.grants.join(', ')}), expires in ${days} days${st.renewsItself(tokens[st.hashOf(token)]) ? ' and renews by itself while it is used' : ''}; plaintext written to ${path.resolve(out)} (shown nowhere else)`);
    } catch (e) {
      let note = '';
      if (wrote) { // the store never took it: the plaintext of an unregistered token must not stay on disk (nor block a retry)
        try { fs.rmSync(path.resolve(out)); note = `; the --out file was removed`; } catch { note = `; the --out file could NOT be removed, delete it by hand`; }
      }
      console.error(`refused: ${e.message}${note}`);
      process.exitCode = 1;
    }
  }
} else if (cmd === 'enroll') {
  const hash = flag('hash'); const label = flag('label'); const grants = flags('grant'); const days = daysOf(flag('days'));
  const bad = !st.HASH_SHAPE.test(hash || '') ? 'hash: 64 lowercase hex characters' : st.requestProblem(label, grants, days);
  if (bad) answer({ ok: false, reason: bad }, 2);
  else {
    const tokens = readOrRefuse((why) => answer({ ok: false, reason: why }, 1));
    if (tokens) try {
      const e = st.register(tokens, hash, label, grants, Date.now(), days);
      try { if (e.created) store.save(tokens); } catch (err) { throw new Error(`the store could not be written (${err.code || 'error'})`); }
      answer({ ok: true, id: e.id, expires: e.expires, created: e.created });
    } catch (e) { answer({ ok: false, reason: e.message }, 1); }
  }
} else if (cmd === 'list') {
  const tokens = readOrRefuse();
  const rows = tokens ? st.list(store.load()) : [];
  if (tokens && !rows.length) console.log('no scoped tokens');
  for (const r of rows) console.log(`${r.id}\t${r.label}\t${r.grants.join(',') || '(no grants)'}\t${r.daysLeft === null ? 'no expiry date' : expiry(r.daysLeft)}${r.renews ? '\trenews by itself' : ''}`);
} else if (cmd === 'renew') {
  const id = flag('id'); const on = rest.includes('on');
  if (!st.ID_SHAPE.test(id || '') || on === rest.includes('off')) usage('renew needs --id <12 hex> and on or off (run `list` for the ids)');
  else {
    const tokens = readOrRefuse();
    if (tokens) {
      const h = Object.keys(tokens).find((k) => st.idOf(k) === id);
      if (h) { tokens[h].renews = on; store.save(tokens); }
      console.log(h ? `token ${id} ${on ? 'renews by itself while it is used' : 'no longer renews by itself'}` : `no token with id ${id}`);
      if (!h) process.exitCode = 1;
    }
  }
} else if (cmd === 'revoke') {
  if (rest.includes('--label')) usage('revoke takes --id, not --label: a label can hold several tokens (a renewal holds two). Run `list` for the ids.');
  else if (!flag('id')) usage('revoke needs --id <12 hex> (run `list` for the ids)');
  else {
    const id = flag('id');
    const tokens = readOrRefuse();
    if (tokens) {
      const n = st.revokeById(tokens, id);
      if (n) store.save(tokens);
      console.log(n ? `revoked token ${id}` : `no token with id ${id}`);
      if (!n) process.exitCode = 1;
    }
  }
} else usage();
