#!/usr/bin/env node
'use strict';
// The web-terminal MCP tools over HTTP, for a server OUTSIDE the cluster (docs/MCP.md "The gateway"): a small server
// beside the owner's Teams connector, which shares that one's address and sign-in. The connector forwards a call here
// over their private network, with the caller's own Microsoft sign-in token; this one asks Microsoft whose it is, on its own, and answers the
// owner only. It then reads the cluster exactly as wt-mcp's remote mode does (WT_MCP_CONFIG: one or two entry servers, each
// with its own scoped token, read failover), over whatever network the container has.
//
// READ-ONLY by what it lists: only tools marked readOnlyHint are offered or callable, whatever the scoped tokens may do.
// Mint them with the `read` grant anyway (scripts/wt-scoped-token.js), so the servers refuse the rest as well.
//
//   node scripts/wt-gateway.js
//
//   WT_MCP_CONFIG         the remote-mode config file (required)
//   WT_GATEWAY_OWNER_ID   the owner's Microsoft Entra object id (required)
//   WT_GATEWAY_APP_ID     the application id the sign-in must have been made for (required)
//   WT_GATEWAY_PORT       7690
//   WT_GATEWAY_HOST       127.0.0.1, or 0.0.0.0 where only the connector can reach it (a container with internal ingress).
//                         Never an address the internet reaches: the public side is the connector's job
//
// It needs no npm module and writes one line per tool call: time, tool, outcome, duration. Never content, never a token.

const http = require('http');
const crypto = require('crypto');
const T = require('../lib/wt-mcp-tools');
const { respond } = require('./wt-mcp');

const MCP_PATH = '/wt/mcp';
/** claude.ai cuts a tool call at 240 s: a wait ends well under that, with room for two sleeping servers to wake first. */
const WAIT_CAP_SEC = 150;
const BODY_MAX = 64 * 1024;
const GRAPH = 'https://graph.microsoft.com';
const GRAPH_TIMEOUT_MS = 15000;
/** How long Microsoft's answer about one token is reused. */
const CONFIRMED_MS = 5 * 60 * 1000;
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The tools offered: the read-only ones, wt_wait with this transport's own ceiling. */
const TOOLS = Object.freeze(T.TOOLS.filter((t) => t.annotations.readOnlyHint === true).map((t) => (t.name !== 'wt_wait' ? t : {
  ...t,
  inputSchema: { ...t.inputSchema, properties: { ...t.inputSchema.properties,
    timeoutSec: { ...t.inputSchema.properties.timeoutSec, maximum: WAIT_CAP_SEC, description: `Default and most ${WAIT_CAP_SEC}.` } } },
})));

/** [m] with a wt_wait held to [cap] seconds (a longer one is shortened, as wt-mcp shortens one over its own maximum). */
function capWait(m, cap) {
  const p = m.params;
  if (m.method !== 'tools/call' || !p || p.name !== 'wt_wait') return m;
  const args = p.arguments && typeof p.arguments === 'object' ? p.arguments : {};
  const asked = args.timeoutSec === undefined || args.timeoutSec === null ? cap : args.timeoutSec;
  return { ...m, params: { ...p, arguments: { ...args, timeoutSec: Number(asked) > cap ? cap : asked } } };
}

/** The application a Microsoft token was made for; null when it does not say. Read only AFTER Microsoft accepted the
 *  token: until then what is written inside it is anyone's word. */
function appOf(token) {
  try { return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')).appid || null; } catch { return null; }
}

/** `(token) -> true | false`, asking Microsoft whose [token] is; throws when Microsoft gave no answer. Both must match: the
 *  owner's id, and the application, so a sign-in the owner made for some other app opens nothing here. */
function ownerCheck({ ownerId, appId, graph = GRAPH, now = Date.now }) {
  for (const [name, v] of [['WT_GATEWAY_OWNER_ID', ownerId], ['WT_GATEWAY_APP_ID', appId]]) {
    if (!GUID.test(v || '')) throw new Error(`${name}: give the id (8-4-4-4-12 hex)`);
  }
  let confirmed = { hash: null, until: 0 };
  return async (token) => {
    const hash = crypto.createHash('sha256').update(token).digest('hex');
    if (confirmed.hash === hash && now() < confirmed.until) return true;
    const r = await fetch(`${graph}/v1.0/me?$select=id`, {
      headers: { Authorization: `Bearer ${token}` }, redirect: 'error', signal: AbortSignal.timeout(GRAPH_TIMEOUT_MS),
    });
    if (r.status === 401 || r.status === 403) { await r.arrayBuffer(); return false; }
    if (!r.ok) { await r.arrayBuffer(); throw new Error(`Microsoft answered ${r.status}`); }
    const { id } = await r.json();
    if (String(id).toLowerCase() !== ownerId.toLowerCase() || String(appOf(token)).toLowerCase() !== appId.toLowerCase()) return false;
    confirmed = { hash, until: now() + CONFIRMED_MS };
    return true;
  };
}

/** The body as text, or null once it passes BODY_MAX. */
function readBody(req) {
  return new Promise((resolve, reject) => {
    if (Number(req.headers['content-length']) > BODY_MAX) return resolve(null);
    // A request already torn down emits nothing more: without this the promise never settles.
    if (req.destroyed) return reject(new Error('aborted'));
    const chunks = [];
    let size = 0;
    req.on('data', (c) => { size += c.length; if (size > BODY_MAX) { req.pause(); resolve(null); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('close', () => reject(new Error('aborted')));   // after 'end' this changes nothing
    req.on('error', reject);
  });
}

function end(res, status, headers = {}, body) {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, { 'Cache-Control': 'no-store', ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers });
  res.end(body ? JSON.stringify(body) : undefined);
}
const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

/** The HTTP server. [isOwner]: an [ownerCheck]. [log]: one line per tool call or refusal. */
function createGateway({ isOwner, log = () => {}, waitCapSec = WAIT_CAP_SEC, now = Date.now }) {
  const audit = (...fields) => log([new Date(now()).toISOString(), ...fields].join('\t'));

  // Everything that can be refused is refused before the body is read; the connection goes with the unread body.
  async function handle(req, res) {
    const close = { Connection: 'close' };
    if (String(req.url || '').split('?')[0] !== MCP_PATH) return end(res, 404, close);
    // Only the server beside this one calls here. A browser always says where it came from: none is let in.
    if (req.headers.origin !== undefined) { audit('-', 'refused: a browser'); return end(res, 403, close); }
    if (req.method !== 'POST') return end(res, 405, { Allow: 'POST', ...close });
    const bearer = /^Bearer (\S{1,8192})$/.exec(req.headers.authorization || '');
    if (!bearer) { audit('-', 'refused: no sign-in'); return end(res, 401, { 'WWW-Authenticate': 'Bearer', ...close }); }
    let owner;
    try { owner = await isOwner(bearer[1]); } catch { audit('-', 'no answer from Microsoft'); return end(res, 503, { 'Retry-After': '10', ...close }); }
    if (!owner) { audit('-', 'refused: not the owner'); return end(res, 403, close); }

    const body = await readBody(req);
    if (body === null) return end(res, 413, close);
    let m;
    try { m = JSON.parse(body); } catch { return end(res, 400, {}, rpcError(null, -32700, 'parse error')); }
    if (!m || typeof m !== 'object' || Array.isArray(m) || typeof m.method !== 'string') return end(res, 400, {}, rpcError(null, -32600, 'send one JSON-RPC message; batches are not supported'));
    if (m.id === undefined || m.id === null) return end(res, 202);   // a notification: nothing to answer, nothing to run

    // Nothing resumes a lost answer, so a caller that hung up cancels its call.
    const ctl = new AbortController();
    res.on('close', () => { if (!res.writableEnded) ctl.abort(); });
    const t0 = now();
    const answer = await respond(capWait(m, waitCapSec), ctl, TOOLS);
    if (m.method === 'tools/call') {
      const name = m.params && TOOLS.some((t) => t.name === m.params.name) ? m.params.name : 'unknown';
      audit(name, !answer ? 'cancelled' : answer.error ? 'refused' : answer.result.isError ? 'error' : 'ok', `${now() - t0}ms`);
    }
    return answer ? end(res, 200, {}, answer) : end(res, 499);
  }

  const server = http.createServer((req, res) => { handle(req, res).catch(() => end(res, 500, { Connection: 'close' })); });
  server.requestTimeout = 30000;   // to receive a request; a wait's answer is not limited by it
  server.maxConnections = 50;
  return server;
}

function main() {
  const log = (l) => process.stdout.write(l + '\n');
  // Never this machine's own server (wt-mcp's local mode): without a config there is nothing to answer from.
  if (!process.env.WT_MCP_CONFIG) throw new Error('WT_MCP_CONFIG: name the remote-mode config file');
  const isOwner = ownerCheck({ ownerId: process.env.WT_GATEWAY_OWNER_ID, appId: process.env.WT_GATEWAY_APP_ID });
  const port = Number(process.env.WT_GATEWAY_PORT) || 7690;
  const host = process.env.WT_GATEWAY_HOST || '127.0.0.1';
  if (host !== '127.0.0.1' && host !== '0.0.0.0') throw new Error('WT_GATEWAY_HOST: 127.0.0.1 or 0.0.0.0');
  createGateway({ isOwner, log }).listen(port, host, () => log(`${new Date().toISOString()}\tlistening on ${host}:${port}`));
}

if (require.main === module) {
  try { main(); } catch (e) { process.stderr.write(`wt-gateway: ${e.message}\n`); process.exitCode = 1; }
}

module.exports = { createGateway, ownerCheck, capWait, TOOLS, MCP_PATH, WAIT_CAP_SEC, BODY_MAX };
