'use strict';
// #686 - the ONE list of server routes a read-only caller may GET.
//
// Two readers, one list: scripts/wt-mcp.js refuses to send a path that matches none of
// these (lib/wt-mcp-tools.js re-exports them), and server.js's auth gate refuses a
// read-only token (lib/read-tokens.js) on anything that does not match. Defined here and
// nowhere else, so the client's allowlist and the server's door cannot drift apart.
//
// All GET; nothing that spends (no /digest: it starts a model run on a GET). A pattern
// names the query string too, so a path with a query it does not list is refused.

const ALLOWED_GETS = Object.freeze([
  /^\/api\/cluster\/sessions$/,
  /^\/api\/usage-freeze$/,
  /^(\/cluster\/[A-Za-z0-9%._~-]+)?\/api\/sessions$/,
  /^(\/cluster\/[A-Za-z0-9%._~-]+)?\/api\/sessions\/[0-9a-f-]{36}\/recap$/,
  /^(\/cluster\/[A-Za-z0-9%._~-]+)?\/api\/sessions\/[0-9a-f-]{36}\/transcript(\?limit=\d+(&before=[A-Za-z0-9%._~-]+)?)?$/,
  /^(\/cluster\/[A-Za-z0-9%._~-]+)?\/api\/sessions\/[0-9a-f-]{36}\/scrollback\?offset=\d+&limit=\d+$/,
]);

const isAllowedGet = (p) => typeof p === 'string' && ALLOWED_GETS.some((re) => re.test(p));

/// The server's door for a read-only token: GET only, the URL exactly as sent (path and
/// query) matches the list, AND it still matches once percent-decoded with no dot segment.
/// The peer segment's character class admits `%` and `.`, so `/cluster/%2e%2e/...` and
/// `/cluster/a%2Fb/...` match the raw pattern; the decoded check is what refuses them.
function isReadAllowed(method, originalUrl) {
  if (method !== 'GET' || typeof originalUrl !== 'string' || !isAllowedGet(originalUrl)) return false;
  const q = originalUrl.indexOf('?');
  const rawPath = q < 0 ? originalUrl : originalUrl.slice(0, q);
  const query = q < 0 ? '' : originalUrl.slice(q);
  let decoded;
  try { decoded = decodeURIComponent(rawPath); } catch { return false; }
  if (decoded.includes('\\') || decoded.split('/').some((seg, i) => i > 0 && (seg === '' || seg === '.' || seg === '..'))) return false;
  return isAllowedGet(decoded + query);
}

module.exports = { ALLOWED_GETS, isAllowedGet, isReadAllowed };
