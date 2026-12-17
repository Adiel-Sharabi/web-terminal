#!/usr/bin/env node
'use strict';
// web-terminal MCP server (stdio): lets a Claude Code session list, read and wait on the
// sessions of every machine in the cluster at the lowest token cost. docs/MCP.md.
//
//   claude mcp add --scope user wt -- node C:/dev/web-terminal/scripts/wt-mcp.js
//
// A thin client: every rule (auth, the cluster merge, the peer proxy, status and reason) stays
// with the server; the tools and answers are lib/wt-mcp-server.js, this file is only the stdio
// transport. It speaks newline-delimited JSON-RPC 2.0 by hand (initialize, ping, tools/list,
// tools/call, notifications/cancelled) instead of adding the MCP SDK as a 4th runtime
// dependency of a server whose cold restart is gated on check-deps.js. stdout carries the
// protocol only.
//
// It only ever sends GETs to the routes the `read` grant lists (lib/wt-grants.js), with this
// machine's bearer token (one labelled `client:wt-mcp` when there is one, else the newest);
// a remote session is read through this server's own /cluster/<peer>/api proxy.

const readline = require('readline');
const api = require('./wt-api');
const T = require('../lib/wt-mcp-tools');
const { createMcp, createGet } = require('../lib/wt-mcp-server');

const TOKEN_LABEL = 'client:wt-mcp';

function send(o) { process.stdout.write(JSON.stringify(o) + '\n'); }

function main() {
  const mcp = createMcp({
    get: createGet(() => api.target(undefined, { preferLabel: TOKEN_LABEL })),
    selfId: process.env.WT_SESSION_ID ? String(process.env.WT_SESSION_ID).toLowerCase() : null,
    pollMs: Math.max(10, Number(process.env.WT_MCP_POLL_MS) || T.POLL_MS_DEFAULT),
  });
  let pending = 0;
  let closing = false;
  // Once closing and idle, let the process END ON ITS OWN (no process.exit): on Windows (node 24)
  // process.exit() right after a fetch aborts with libuv "Assertion failed: !(handle->flags &
  // UV_HANDLE_CLOSING), src\win\async.c" (exit 0xC0000409, measured 3/3). Every wait is aborted,
  // readline is closed and the HTTP timeouts are unref'd, so nothing keeps the loop alive but
  // fetch's idle keep-alive sockets (a few seconds).
  const exitWhenIdle = () => { if (closing && pending === 0) process.stdout.end(); };

  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', (l) => {
    if (!l.trim()) return;
    let m;
    try { m = JSON.parse(l); } catch { return send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }); }
    if (Array.isArray(m)) return send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'batches are not supported' } });
    pending++;
    mcp.respond(m)
      .then((r) => { if (r) send(r); })
      .catch((e) => process.stderr.write(`wt-mcp: ${e && e.message}\n`))
      .finally(() => { pending--; exitWhenIdle(); });
  });
  // The client went away: stop every wait (nobody is left to want it), let a read already
  // running answer, then exit, so no orphan keeps polling.
  rl.on('close', () => {
    closing = true;
    mcp.abortWaits();
    exitWhenIdle();
  });
}

if (require.main === module) main();
