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
// Fails CLOSED: a missing, unreadable or corrupt file is an empty store.

const crypto = require('crypto');
const fs = require('fs');
const peerTokens = require('./peer-tokens');
const { GRANT_NAMES, TOKEN_PREFIX: PREFIX, TOKEN_SHAPE, isGrant } = require('./wt-grants');

// Anything not of TOKEN_SHAPE is refused before it is hashed.
const LABEL_SHAPE = /^[A-Za-z0-9:._ -]{1,60}$/;
const ID_SHAPE = /^[0-9a-f]{12}$/;
const DAY_MS = peerTokens.DAY_MS;
/** A token lives as long as an API token (90 days) unless asked for less or more, up to MAX_DAYS. */
const DEFAULT_DAYS = peerTokens.TOKEN_LIFETIME_MS / DAY_MS;
const MAX_DAYS = 180;
const isLifetime = (days) => Number.isInteger(days) && days >= 1 && days <= MAX_DAYS;

const hashOf = (token) => crypto.createHash('sha256').update(String(token), 'utf8').digest('hex');
const idOf = (hash) => String(hash).slice(0, 12);
const newTokenString = () => PREFIX + crypto.randomBytes(32).toString('base64url');
const grantsOf = (e) => (e && Array.isArray(e.grants) ? e.grants.filter(isGrant) : []);

/// Add a token to `store` (mutated); returns the plaintext, which exists nowhere else.
/// `grants` must name at least one known grant: there is no default. `days` is 1..MAX_DAYS.
function mint(store, label, grants, now = Date.now(), days = DEFAULT_DAYS, gen = newTokenString) {
  if (typeof label !== 'string' || !LABEL_SHAPE.test(label)) throw new Error('label must be 1-60 chars of A-Z a-z 0-9 : . _ - and space');
  if (!Array.isArray(grants) || !grants.length || !grants.every(isGrant)) throw new Error(`grants: name one or more of ${GRANT_NAMES.join(', ')}`);
  if (!isLifetime(days)) throw new Error(`days: a whole number from 1 to ${MAX_DAYS}`);
  const token = gen();
  if (!TOKEN_SHAPE.test(token)) throw new Error('generated token has the wrong shape');
  store[hashOf(token)] = { label, grants: [...new Set(grants)], created: now, expires: now + days * DAY_MS };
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
    daysLeft: typeof e.expires === 'number' ? (e.expires < now ? -1 : Math.ceil((e.expires - now) / DAY_MS)) : null, // whole days, rounded up: a token minted for 90 days reads 90; -1 = past its end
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

module.exports = { PREFIX, TOKEN_SHAPE, LABEL_SHAPE, ID_SHAPE, DAY_MS, DEFAULT_DAYS, MAX_DAYS, isLifetime, hashOf, idOf, mint, verify, revokeById, list, createStore };
