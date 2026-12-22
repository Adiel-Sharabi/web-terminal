'use strict';
// The one way a script in scripts/ reaches a web-terminal server: which url, which bearer
// token, one JSON call. Used by wt-maintenance.js (#359) and wt-lease.js (#412).
//
// target(want): `want` is a cluster peer's URL or its name in cluster-tokens.json (that
// peer's bearer token is used); without it, this machine's own server, with the newest
// unexpired token from its api-tokens.json.

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

/** cluster-tokens.json: `{ "<peer url>": { name, token } }`. */
const readPeers = () => readJson(process.env.WT_CLUSTER_TOKENS_FILE || path.join(ROOT, 'cluster-tokens.json')) || {};
/** The urls this machine holds a cluster token for. */
const peerUrls = () => Object.keys(readPeers());

/** { url, token } for [want] (a peer url or name), or for this machine. On this machine an
 *  unexpired token labelled [opts.preferLabel] wins over the newest one (wt-mcp.js: its own
 *  `client:wt-mcp` token, so it never rides another client's). With [opts.onlyLabel] ONLY an unexpired
 *  token of that label is used, and none = an error: a write the owner must be able to approve (wt_start,
 *  #739: the server refuses the owner's Approve when it comes from the credential that asked) never
 *  falls back to another client's token. */
function target(want, opts = {}) {
  if (want && want !== true) {
    const peers = readPeers();
    const norm = (u) => String(u).replace(/\/+$/, '').toLowerCase();
    const hit = Object.entries(peers).find(([u, v]) => norm(u) === norm(want) || (v && typeof v === 'object' && String(v.name || '').toLowerCase() === String(want).toLowerCase()));
    if (!hit) throw new Error(`no cluster peer "${want}" in cluster-tokens.json`);
    return { url: hit[0].replace(/\/+$/, ''), token: typeof hit[1] === 'string' ? hit[1] : hit[1].token };
  }
  const tokens = readJson(process.env.WT_API_TOKENS_FILE || path.join(ROOT, 'api-tokens.json')) || {};
  const now = Date.now();
  const live = Object.entries(tokens)
    .filter(([, v]) => v && (!v.expires || new Date(v.expires).getTime() > now))
    .sort((a, b) => new Date(b[1].expires || 0) - new Date(a[1].expires || 0));
  if (!live.length) throw new Error('no unexpired API token in api-tokens.json for the local server');
  if (opts.onlyLabel) {
    const only = live.find(([, v]) => v.label === opts.onlyLabel);
    if (!only) throw new Error(`no unexpired API token labelled "${opts.onlyLabel}" in api-tokens.json for the local server`);
    return { url: `http://127.0.0.1:${process.env.WT_SESSION_PORT || 7681}`, token: only[0] };
  }
  const own = opts.preferLabel ? live.find(([, v]) => v.label === opts.preferLabel) : null;
  return { url: `http://127.0.0.1:${process.env.WT_SESSION_PORT || 7681}`, token: (own || live[0])[0] };
}

/** One call. -> { status, json } (json is {} when the body was not JSON). [timeoutMs]: how long to wait (default 60 s; a remote
 *  `duet-bridge.js start` through /api/exec runs longer than that). [redirect]: `'manual'` answers a 3xx as it is instead of following it. */
async function call(t, method, route, body, timeoutMs = 60000, { redirect = 'follow' } = {}) {
  const r = await fetch(t.url + route, {
    redirect,
    method,
    headers: { Authorization: `Bearer ${t.token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, json: j };
}

module.exports = { ROOT, readJson, peerUrls, target, call };
