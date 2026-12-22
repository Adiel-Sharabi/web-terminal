'use strict';
// #686/#769 - scoped API tokens: a credential that can do what its named grants list
// (lib/wt-grants.js) and NOTHING else. Today: `read` (the cluster) and `bridge` (read, plus
// asking for a start or a message that waits for the owner's Approve).
//
// WHY A STORE OF ITS OWN, NEVER api-tokens.json. Every key of api-tokens.json is a
// full-power bearer, a signing key for direct-terminal tokens (`/ws/:id?dt=`, which
// bypasses the auth gate and types into a terminal) and a valid `?token=` for every
// WebSocket. A scoped token stored there with a flag would still be a forging key and a
// terminal login: one forgotten `verifyApiToken` call site away from full power. Here the
// token is in a separate file that exactly ONE reader (server.js's auth gate) opens; no
// other code path can accept it because no other code path can see it.
// tests/wt-scoped-token.spec.js proves the forgery and the WebSocket both fail, and greps
// the source so a second reader cannot appear unnoticed.
//
// The entry here is the ONE owner of what a token may do: a caller asks the server
// (GET /api/scoped-token/self).
//
// Only the SHA-256 of a token is stored, so a copy of the file is not a credential.
// A token is 32 random bytes, so a plain hash is enough (nothing to brute-force).
// A token's ID is the first 12 hex of that hash: derived, never stored twice, and harmless to
// show (it does not give the token back). A renewal is `mint` a new one (the same label is
// fine), then `revokeById` the old: each token is revoked alone.
//
// A token that RENEWS BY ITSELF (the owner's choice at the CLI; the `bridge` grant's default) gets its own life
// again when it is used with under 30 days left. Same token, same grants: nothing travels and nothing has to be
// saved by its holder. No route does it and none can ask for it: the auth gate does, after it let the token in, so an
// expired or revoked one never comes back. A holder with more than one server touches each (scripts/wt-mcp.js
// touchDoors), and the owner is told in time when a renewal did not happen (`notices`).
// Fails CLOSED: a missing, unreadable or corrupt file is an empty store.

const fs = require('fs');
const peerTokens = require('./peer-tokens');
const { GRANT_NAMES, TOKEN_PREFIX: PREFIX, TOKEN_SHAPE, isGrant, hashOf, idOf, newTokenString } = require('./wt-grants');

// Anything not of TOKEN_SHAPE is refused before it is hashed.
const LABEL_SHAPE = /^[A-Za-z0-9:._ -]{1,60}$/;
const ID_SHAPE = /^[0-9a-f]{12}$/;
const HASH_SHAPE = /^[0-9a-f]{64}$/;
const DAY_MS = peerTokens.DAY_MS;
/** A token lives as long as an API token (90 days) unless asked for less or more, up to MAX_DAYS. */
const DEFAULT_DAYS = peerTokens.TOKEN_LIFETIME_MS / DAY_MS;
const MAX_DAYS = 180;
const isLifetime = (days) => Number.isInteger(days) && days >= 1 && days <= MAX_DAYS;

const grantsOf = (e) => (e && Array.isArray(e.grants) ? e.grants.filter(isGrant) : []);

/// What is wrong with a request for a token, else null. ONE owner: `mint`, `register` and the CLI ask here.
function requestProblem(label, grants, days) {
  if (typeof label !== 'string' || !LABEL_SHAPE.test(label)) return 'label must be 1-60 chars of A-Z a-z 0-9 : . _ - and space';
  if (!Array.isArray(grants) || !grants.length || !grants.every(isGrant)) return `grants: name one or more of ${GRANT_NAMES.join(', ')}`;
  if (!isLifetime(days)) return `days: a whole number from 1 to ${MAX_DAYS}`;
  return null;
}

/// Put a token into `store` (mutated) by its HASH; the token itself is never needed (#846). -> `{ id, created, expires }`.
/// The same hash again with the same label and grants is `created: false` (a repeated set-up) and is NEVER extended.
/// Refused: that hash with another label or grants, or expired; and another entry with the same id (a revoke would drop both).
function register(store, hash, label, grants, now = Date.now(), days = DEFAULT_DAYS) {
  const bad = requestProblem(label, grants, days);
  if (bad) throw new Error(bad);
  if (typeof hash !== 'string' || !HASH_SHAPE.test(hash)) throw new Error('hash: 64 lowercase hex characters');
  const id = idOf(hash);
  const want = [...new Set(grants)];
  if (Object.prototype.hasOwnProperty.call(store, hash)) {
    const e = store[hash];
    const same = e && e.label === label && Array.isArray(e.grants) && e.grants.length === want.length && want.every((g) => e.grants.includes(g));
    if (!same) throw new Error(`token ${id} is already registered with another label or other grants`);
    if (typeof e.expires !== 'number' || now > e.expires) throw new Error(`token ${id} is already registered and has expired`);
    return { id, created: false, expires: e.expires };
  }
  if (Object.keys(store).some((h) => idOf(h) === id)) throw new Error(`another token already has the id ${id}`);
  const expires = now + days * DAY_MS;
  store[hash] = { label, grants: want, created: now, expires };
  return { id, created: true, expires };
}

/// Make a token and add it to `store` (mutated); returns the plaintext, which exists nowhere else.
/// `grants` must name at least one known grant: there is no default. `days` is 1..MAX_DAYS.
function mint(store, label, grants, now = Date.now(), days = DEFAULT_DAYS, gen = newTokenString) {
  const bad = requestProblem(label, grants, days);
  if (bad) throw new Error(bad);
  const token = gen();
  if (!TOKEN_SHAPE.test(token)) throw new Error('generated token has the wrong shape');
  register(store, hashOf(token), label, grants, now, days);
  return token;
}

/// The entry for a live token, else null. An entry with no numeric `expires` is NOT
/// immortal here (unlike api-tokens.json's legacy rule): it is treated as expired. An entry
/// with no grant list, or only unknown grants, comes back with none: it may do nothing.
function verify(store, token, now = Date.now()) {
  if (typeof token !== 'string' || !TOKEN_SHAPE.test(token) || !store || typeof store !== 'object') return null;
  const h = hashOf(token);
  const e = Object.prototype.hasOwnProperty.call(store, h) ? store[h] : null;
  if (!e || typeof e.expires !== 'number' || now > e.expires) return null;
  return { id: idOf(h), label: String(e.label || 'scoped'), grants: grantsOf(e), expires: e.expires };
}

/// Does entry [e] renew by itself? The `bridge` grant is for something that is always there (the Duet bridge), so
/// its token does unless the owner said no; any other token only when the owner said so. Set by the CLI alone.
const renewsItself = (e) => (e && typeof e.renews === 'boolean' ? e.renews : grantsOf(e).includes('bridge'));
/// The life entry [e] was minted with: a renewal gives that much again, never more.
const lifeOf = (e) => Math.min((typeof e.minted === 'number' ? e.minted : e.expires) - e.created, MAX_DAYS * DAY_MS);

/// The new end of live entry [e] at [now], or null when it is not due, does not renew, or has ENDED: an expired
/// token is never brought back. Due with under 30 days left (a third of a shorter life).
function renewedEnd(e, now) {
  if (!e || typeof e.expires !== 'number' || now > e.expires || !renewsItself(e)) return null;
  const life = lifeOf(e);
  if (!(life > 0) || e.expires - now >= Math.min(peerTokens.RENEW_BEFORE_MS, life / 3)) return null;
  return now + life;
}

/// What the owner is to be told about entry [e] at [now]: `soon` (under 14 days left), `last` (under 3), `ended`, or
/// null. Only of a token that should have renewed: with one it means nobody has used it, or the renewal could not be saved.
function noticeOf(e, now) {
  if (!e || typeof e.expires !== 'number' || !renewsItself(e)) return null;
  const left = e.expires - now; const life = lifeOf(e);
  if (left < 0) return -left < 30 * DAY_MS ? 'ended' : null;
  if (left < Math.min(3 * DAY_MS, life / 12)) return 'last';
  return left < Math.min(peerTokens.WARN_BEFORE_MS, life / 6) ? 'soon' : null;
}

/// Drop the ONE token with this id (12 hex). Returns how many went: 0 for no match or a malformed id.
function revokeById(store, id) {
  if (typeof id !== 'string' || !ID_SHAPE.test(id)) return 0;
  let n = 0;
  for (const h of Object.keys(store)) if (idOf(h) === id) { delete store[h]; n += 1; }
  return n;
}

/// Ids, labels, grants and dates only: neither the token nor its hash leaves this function.
function list(store, now = Date.now()) {
  return Object.entries(store).filter(([, e]) => e && typeof e === 'object').map(([h, e]) => ({
    id: idOf(h), label: String(e.label || ''), grants: grantsOf(e), created: e.created, expires: e.expires,
    renews: renewsItself(e), daysLeft: typeof e.expires === 'number' ? (e.expires < now ? -1 : Math.ceil((e.expires - now) / DAY_MS)) : null, // whole days, rounded up: a token minted for 90 days reads 90; -1 = past its end
  }));
}

/// A file-backed store. `load()` re-reads when the file's mtime or size changes, so a
/// token minted or revoked by the CLI takes effect on the next request with no restart.
///
/// The renewals are a file of their own beside it, written by the server only: `{hash: {from, expires, told}}`. The store
/// itself stays the CLI's, so a renewal can never write back a token the CLI is revoking at that moment. A renewal counts only
/// for the end it was given over (`from`) and only within the token's own life from now, so a hand-changed store, a wrong
/// value or a clock that ran ahead leaves the token its own end.
function createStore(file) {
  let cache = {}; let sig = '';
  const renewedFile = file.replace(/(\.json)?$/i, '.renewed.json');
  let renewed = {}; let renewedSig = ''; let failedAt = null;
  /// The renewals as they are on disk. Only an ABSENT file is empty: one that cannot be read keeps what was last read
  /// and says so ([strict] throws, so nothing is ever written over it, #264).
  const renewals = (strict = false) => {
    try {
      const st = fs.statSync(renewedFile); const s = `${st.mtimeMs}:${st.size}`;
      if (s !== renewedSig) {
        const p = JSON.parse(fs.readFileSync(renewedFile, 'utf8'));
        if (!p || typeof p !== 'object' || Array.isArray(p)) throw Object.assign(new Error('not an object'), { code: 'EBADRENEWALS' });
        renewed = p; renewedSig = s;
      }
    } catch (e) {
      if (e && e.code === 'ENOENT') { renewed = {}; renewedSig = ''; } else if (strict) throw e;
    }
    return renewed;
  };
  const saveRenewals = (next) => {
    const tmp = `${renewedFile}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(next, null, 2), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, renewedFile);
    } catch (e) { try { fs.unlinkSync(tmp); } catch { /* never written */ } throw e; }
    renewed = next; renewedSig = '';
  };
  const has = (o, h) => Object.prototype.hasOwnProperty.call(o, h);
  /// The store with each renewed token's later end. `minted` keeps the end it was made with.
  const withRenewals = (tokens, now) => {
    const out = { ...tokens };
    for (const [h, x] of Object.entries(renewals())) {
      const e = has(tokens, h) ? tokens[h] : null;
      if (e && x && x.from === e.expires && Number.isFinite(x.expires) && x.expires > e.expires && x.expires <= now + lifeOf(e) + DAY_MS) out[h] = { ...e, expires: x.expires, minted: e.expires };
    }
    return out;
  };
  /// What is kept of the renewals: those of tokens that still exist.
  const kept = (tokens) => Object.fromEntries(Object.entries(renewals(true)).filter(([h]) => has(tokens, h)));
  const told = new Map(); // hash -> the notice given, for when it cannot be saved
  return {
    file,
    load(now = Date.now()) {
      try {
        const st = fs.statSync(file);
        const s = `${st.mtimeMs}:${st.size}`;
        if (s !== sig) {
          const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
          cache = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
          sig = s;
        }
        return withRenewals(cache, now);
      } catch { cache = {}; sig = ''; return cache; }
    },
    /// [token] was just used: give it its own life again when it is due (renewedEnd). Returns the new end, or null. Throws
    /// when it cannot be saved: the token keeps the end it had, and it is tried again an hour later, not at every use.
    renew(token, now = Date.now()) {
      if (failedAt !== null && Math.abs(now - failedAt) < 60 * 60 * 1000) return null;
      const h = hashOf(token); const tokens = this.load(now); const e = has(tokens, h) ? tokens[h] : null;
      const end = renewedEnd(e, now);
      if (end === null) return null;
      try { saveRenewals({ ...kept(tokens), [h]: { from: e.minted === undefined ? e.expires : e.minted, expires: end } }); failedAt = null; } catch (err) { failedAt = now; throw err; }
      return end;
    },
    /// The tokens the owner is to be told about: `[{id, label, expires, stage, hash, key}]`. Each stage of each end is given
    /// until [told] says it reached the owner. Drops the renewals of tokens that are gone.
    notices(now = Date.now()) {
      const tokens = this.load(now); const all = renewals(); const out = [];
      try { const next = kept(tokens); if (sig && Object.keys(next).length < Object.keys(all).length) saveRenewals(next); } catch { /* the next run */ }
      for (const [h, e] of Object.entries(tokens)) {
        const stage = noticeOf(e, now); const key = `${e && e.expires}:${stage}`;
        if (stage && told.get(h) !== key && !(all[h] && all[h].told === key)) out.push({ id: idOf(h), label: String(e.label || ''), expires: e.expires, stage, hash: h, key });
      }
      return out;
    },
    /// Notice [n] of [notices] reached the owner.
    told(n) {
      told.set(n.hash, n.key);
      try { const next = kept(this.load()); if (has(this.load(), n.hash)) saveRenewals({ ...next, [n.hash]: { ...next[n.hash], told: n.key } }); } catch { /* held above, for this process */ }
    },
    /// For a WRITER (the CLI): tells an ABSENT store (`{ ok: true, tokens: {} }`, write it) from an UNREADABLE one
    /// (`{ ok: false, reason }`: corrupt JSON, not an object, empty, a read error - refuse, never write over it,
    /// #264). `load()` above stays the gate's fail-closed reading, where unreadable simply means no token passes.
    /// `reason` is a category only: a JSON parse message can quote the file, and nothing of it may reach a screen.
    read() {
      let text;
      try { text = fs.readFileSync(file, 'utf8'); } catch (e) {
        return e && e.code === 'ENOENT' ? { ok: true, tokens: {} } : { ok: false, reason: `a read error (${(e && e.code) || 'unknown'})` };
      }
      let parsed;
      try { parsed = JSON.parse(text); } catch { return { ok: false, reason: 'not valid JSON' }; }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false, reason: 'not a JSON object' };
      return { ok: true, tokens: parsed };
    },
    /// Atomic: write a sibling file, then rename over the store.
    save(store) {
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(store, null, 2), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, file);
      cache = store; sig = '';
    },
  };
}

module.exports = { PREFIX, TOKEN_SHAPE, LABEL_SHAPE, ID_SHAPE, HASH_SHAPE, DAY_MS, DEFAULT_DAYS, MAX_DAYS, isLifetime, hashOf, idOf, requestProblem, register, mint, verify, renewsItself, renewedEnd, noticeOf, revokeById, list, createStore };
