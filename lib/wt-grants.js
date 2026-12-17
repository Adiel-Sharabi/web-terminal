'use strict';
// #686 - the ONE table of what a scoped token may do: grant name -> the server routes it may
// reach. Default deny: a token with no grant, or with a grant this table does not name,
// reaches nothing.
//
// Two readers, one table: server.js's auth gate refuses a scoped token (lib/scoped-tokens.js)
// on anything its grants do not list, and the MCP client (lib/wt-mcp-tools.js) refuses to send
// a path `read` does not list - so the client's allowlist and the server's door cannot drift.
//
// `read` is all GET and spends nothing (no /digest: it starts a model run on a GET). No grant
// may ever list auth, config, cluster registration or tokens, /api/exec, /api/restart, or
// anything that mints or changes a token: tests/wt-scoped-token.spec.js walks every server
// route under every grant. Grants are minted only by scripts/wt-scoped-token.js, never over
// HTTP or MCP.

const NO_QUERY = /^$/;
/** One GET rule. `peer`: also reachable as /cluster/<peer>/<path>. `query` includes the '?'. */
const get = (path, { query = NO_QUERY, peer = false } = {}) => Object.freeze({ method: 'GET', path, query, peer });
const SESSION = '/api/sessions/[0-9a-f-]{36}';

const GRANTS = Object.freeze({
  read: Object.freeze([
    get(/^\/api\/cluster\/sessions$/),
    get(/^\/api\/usage-freeze$/),
    get(/^\/api\/scoped-token\/self$/),
    get(/^\/api\/sessions$/, { peer: true }),
    get(new RegExp(`^${SESSION}/recap$`), { peer: true }),
    get(new RegExp(`^${SESSION}/transcript$`), { peer: true, query: /^(\?limit=\d+(&before=[A-Za-z0-9%._~-]+)?)?$/ }),
    get(new RegExp(`^${SESSION}/scrollback$`), { peer: true, query: /^\?offset=\d+&limit=\d+$/ }),
  ]),
});
const GRANT_NAMES = Object.freeze(Object.keys(GRANTS));
/** What a scoped token looks like: `wts_` + 43 base64url chars (32 bytes). */
const TOKEN_PREFIX = 'wts_';
const TOKEN_SHAPE = /^wts_[A-Za-z0-9_-]{43}$/;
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

/** `isAllowed` over [table]: the server's and the client's is the GRANTS one; a spec passes a
 *  wider rule to prove the path checks, which today's narrow rules never reach.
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

module.exports = { makeIsAllowed, GRANTS, GRANT_NAMES, PEER_URL, TOKEN_PREFIX, TOKEN_SHAPE, isGrant, isAllowed, withoutCredentials };
