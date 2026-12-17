'use strict';
// #686 - scoped API tokens: a credential that can do what its named grants list
// (lib/wt-grants.js) and NOTHING else, for the public connector's gateway. Today the one
// grant is `read`.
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
// The entry here is the ONE owner of what a token may do: the gateway holds no grants of
// its own and asks the server (GET /api/scoped-token/self).
//
// Only the SHA-256 of a token is stored, so a copy of the file is not a credential.
// A token is 32 random bytes, so a plain hash is enough (nothing to brute-force).
// Fails CLOSED: a missing, unreadable or corrupt file is an empty store.

const crypto = require('crypto');
const fs = require('fs');
const peerTokens = require('./peer-tokens');
const { GRANT_NAMES, isGrant } = require('./wt-grants');

const PREFIX = 'wts_';
/// `wts_` + 43 base64url chars (32 bytes). Anything else is refused before it is hashed.
const TOKEN_SHAPE = /^wts_[A-Za-z0-9_-]{43}$/;
const LABEL_SHAPE = /^[A-Za-z0-9:._ -]{1,60}$/;
const LIFETIME_MS = peerTokens.TOKEN_LIFETIME_MS;

const hashOf = (token) => crypto.createHash('sha256').update(String(token), 'utf8').digest('hex');
const newTokenString = () => PREFIX + crypto.randomBytes(32).toString('base64url');
const grantsOf = (e) => (e && Array.isArray(e.grants) ? e.grants.filter(isGrant) : []);

/// Add a token to `store` (mutated); returns the plaintext, which exists nowhere else.
/// `grants` must name at least one known grant: there is no default.
function mint(store, label, grants, now = Date.now(), gen = newTokenString) {
  if (typeof label !== 'string' || !LABEL_SHAPE.test(label)) throw new Error('label must be 1-60 chars of A-Z a-z 0-9 : . _ - and space');
  if (!Array.isArray(grants) || !grants.length || !grants.every(isGrant)) throw new Error(`grants: name one or more of ${GRANT_NAMES.join(', ')}`);
  const token = gen();
  if (!TOKEN_SHAPE.test(token)) throw new Error('generated token has the wrong shape');
  store[hashOf(token)] = { label, grants: [...new Set(grants)], created: now, expires: now + LIFETIME_MS };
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
  return { label: String(e.label || 'scoped'), grants: grantsOf(e), expires: e.expires };
}

/// Drop every entry with this label. Returns how many.
function revoke(store, label) {
  let n = 0;
  for (const h of Object.keys(store)) if (store[h] && store[h].label === label) { delete store[h]; n += 1; }
  return n;
}

/// Labels, grants and dates only: neither the token nor its hash leaves this function.
function list(store, now = Date.now()) {
  return Object.values(store).filter((e) => e && typeof e === 'object').map((e) => ({
    label: String(e.label || ''), grants: grantsOf(e), created: e.created, expires: e.expires,
    daysLeft: typeof e.expires === 'number' ? Math.floor((e.expires - now) / peerTokens.DAY_MS) : null,
  }));
}

/// A file-backed store. `load()` re-reads when the file's mtime or size changes, so a
/// token minted or revoked by the CLI takes effect on the next request with no restart.
function createStore(file) {
  let cache = {}; let sig = '';
  return {
    file,
    load() {
      try {
        const st = fs.statSync(file);
        const s = `${st.mtimeMs}:${st.size}`;
        if (s !== sig) {
          const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
          cache = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
          sig = s;
        }
        return cache;
      } catch { cache = {}; sig = ''; return cache; }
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

module.exports = { PREFIX, TOKEN_SHAPE, LABEL_SHAPE, LIFETIME_MS, hashOf, mint, verify, revoke, list, createStore };
