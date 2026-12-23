'use strict';
// #686/#769 - the ONE table of what a scoped token may do: grant name -> the server routes it may
// reach. Default deny: a token with no grant, or with a grant this table does not name,
// reaches nothing.
//
// One reader: server.js's auth gate refuses a scoped token (lib/scoped-tokens.js) on anything its
// grants do not list.
//
// Two grants. `read` is all GET and spends nothing (no /digest: it starts a model run on a GET).
// `bridge` is `read` plus the REQUEST routes (#739 start, #756 message, #771 close, #777 ado, #763 hot restart): a request is
// filed as a card, types and starts nothing, and only the owner's Approve acts on it, but for what the owner put in
// `mc.withoutApprove` (lib/mc-no-approve.js: a message, a hot restart, a start, a close; never an ado change). No grant may ever list
// auth, config, cluster registration or tokens, /api/exec, /api/restart, a direct start, a
// session create/delete/patch, a prompt or input, or anything that mints or changes a token:
// tests/wt-scoped-token.spec.js walks every server route under every grant. Grants are registered
// only by scripts/wt-scoped-token.js: no HTTP route mints or registers one (`duet-bridge.js
// install` may run its `enroll` on an entry server through /api/exec, with a token's HASH, #846).

const crypto = require('crypto');

const NO_QUERY = /^$/;
const rule = (method, path, { query = NO_QUERY, peer = false } = {}) => Object.freeze({ method, path, query, peer });
/** One GET rule. `peer`: also reachable as /cluster/<peer>/<path>. `query` includes the '?'. */
const get = (path, opts) => rule('GET', path, opts);
/** One POST rule: the door judges method, path and query only. The body is the route's to parse and refuse.
 *  A POST rule is `peer: false`: a request goes to the server that is the authority, never on to a peer
 *  (through a peer the card would name that server's own credential, not the caller's). */
const post = (path) => rule('POST', path, { peer: false });
const SESSION = '/api/sessions/[0-9a-f-]{36}';
/** A request card's id: 4 random bytes, hex (server.js supCard). */
const CARD_ID = '[0-9a-f]{8}';

/** In EVERY grant: the token learns its own id, label, grants and expiry from the server, so a future
 *  grant cannot lose it. */
const BASE = Object.freeze([
  get(/^\/api\/scoped-token\/self$/),
]);
/** Read the cluster. */
const READ = Object.freeze([
  get(/^\/api\/cluster\/sessions$/),
  get(/^\/api\/usage-freeze$/),
  get(/^\/api\/sessions$/, { peer: true }),
  get(new RegExp(`^${SESSION}/recap$`), { peer: true, query: /^(\?full=1)?$/ }),
  // #763 - the question open on its screen.
  get(new RegExp(`^${SESSION}/pending-question$`), { peer: true }),
  get(new RegExp(`^${SESSION}/transcript$`), { peer: true, query: /^(\?limit=\d+(&before=[A-Za-z0-9%._~-]+)?)?$/ }),
  get(new RegExp(`^${SESSION}/scrollback$`), { peer: true, query: /^\?offset=\d+&limit=\d+$/ }),
]);
/** File a request, and read its status. Answers only id/status/session, never the text. */
const REQUESTS = Object.freeze([
  post(/^\/api\/mc\/start-request$/),
  post(/^\/api\/mc\/message-request$/),
  post(/^\/api\/mc\/close-request$/),
  post(/^\/api\/mc\/ado-request$/),
  post(/^\/api\/mc\/restart-request$/),
  // No request: a cloud chat's own token totals, into the usage ledger (lib/usage-tokens.js). Numbers only.
  post(/^\/api\/usage\/external$/),
  get(new RegExp(`^/api/mc/(start|message|close|ado|restart)-request/${CARD_ID}$`)),
]);

const GRANTS = Object.freeze({
  read: Object.freeze([...BASE, ...READ]),
  bridge: Object.freeze([...BASE, ...READ, ...REQUESTS]),
});
const GRANT_NAMES = Object.freeze(Object.keys(GRANTS));
/** What a scoped token looks like: `wts_` + 43 base64url chars (32 bytes). */
const TOKEN_PREFIX = 'wts_';
const TOKEN_SHAPE = /^wts_[A-Za-z0-9_-]{43}$/;
/** The store keeps only this; a token's id is its first 12 hex (#846: known to whoever made the token before any store has it). */
const hashOf = (token) => crypto.createHash('sha256').update(String(token), 'utf8').digest('hex');
const idOf = (hash) => String(hash).slice(0, 12);
const newTokenString = () => TOKEN_PREFIX + crypto.randomBytes(32).toString('base64url');
const isGrant = (g) => typeof g === 'string' && GRANT_NAMES.includes(g);

/** Fields of a cluster-view row that ARE a credential: a direct-terminal token (#20) types into
 *  that session. A granted route's answer must hold none, so the server drops them for a
 *  scoped caller. A COPY: the server caches the view and serves it to full callers too. */
const CREDENTIAL_FIELDS = Object.freeze(['directToken', 'directUrl']);
function withoutCredentials(view) {
  if (!view || !Array.isArray(view.sessions)) return view;
  return { ...view, sessions: view.sessions.map((row) => {
    const copy = { ...row };
    for (const f of CREDENTIAL_FIELDS) delete copy[f];
    return copy;
  }) };
}

/** A cluster peer's url, as the proxy's one path segment decodes to it: scheme, host, port. */
const PEER_URL = /^https?:\/\/(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9._-]+)(:\d{1,5})?\/?$/;

function decode(s) { try { return decodeURIComponent(s); } catch { return null; } }

/** `isAllowed` over [table]: the server's is the GRANTS one; a spec passes a wider rule to prove
 *  the path checks, which today's narrow rules never reach.
 *  May a holder of [grants] send [method] [originalUrl] (path and query exactly as sent)?
 *  The path must match a rule BOTH as sent and percent-decoded, with no dot or empty segment:
 *  the proxy re-reads it, so `/api/sessions%2F..%2Fexec` has to be judged decoded. The peer
 *  segment is a whole url (`https%3A%2F%2Fhost`), so it is split off and judged on its own. */
function makeIsAllowed(table) {
  return (grants, method, originalUrl) => judge(table, grants, method, originalUrl);
}
function judge(table, grants, method, originalUrl) {
  if (!Array.isArray(grants) || typeof originalUrl !== 'string') return false;
  const q = originalUrl.indexOf('?');
  let path = q < 0 ? originalUrl : originalUrl.slice(0, q);
  const query = q < 0 ? '' : originalUrl.slice(q);
  let viaPeer = false;
  const m = /^\/cluster\/([^/]+)(\/.*)$/.exec(path);
  if (m) {
    const peer = decode(m[1]);
    if (peer === null || !PEER_URL.test(peer)) return false;
    viaPeer = true;
    path = m[2];
  }
  const decoded = decode(path);
  if (decoded === null || decoded.includes('\\')
    || decoded.split('/').some((seg, i) => i > 0 && (seg === '' || seg === '.' || seg === '..'))) return false;
  return grants.filter(isGrant).some((g) => (table[g] || []).some((r) => r.method === method
    && (!viaPeer || r.peer) && r.path.test(path) && r.path.test(decoded) && r.query.test(query)));
}

const isAllowed = makeIsAllowed(GRANTS);

module.exports = { makeIsAllowed, GRANTS, GRANT_NAMES, PEER_URL, TOKEN_PREFIX, TOKEN_SHAPE, hashOf, idOf, newTokenString, isGrant, isAllowed, withoutCredentials };
