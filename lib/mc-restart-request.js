'use strict';
// #763 - a hot-restart REQUEST: the Duet bridge asks for one server to be restarted (POST /api/restart on it: it takes the
// newest version and its supervisor starts it again; every session keeps running in the worker). POST /api/mc/restart-request
// files it as the supervisor's `restart-request` card on the authority, and the owner's Approve runs it, once. With `hot-restart`
// in config `mc.withoutApprove` (lib/mc-no-approve.js) the bridge's own request runs at once, and the card is its record.
//
// A COLD restart is never one of these: it ends the sessions, so it goes through the restart hold (lib/maintenance.js), and no
// field here can ask for it. docs/mission-control.md "Restart requests".
//
// Pure: the server passes the known servers, the card and the clock.
const { expired, expiresAt, parseFrom } = require('./mc-start-request');
const { safeText } = require('./mc-start');

const KEYS = Object.freeze(['server', 'from']);

/** The request body `{server, from?}`, nothing else. [servers]: the names this authority knows (itself and its peers).
 *  Returns `{value: {server, from}}` or `{error}`. */
function parseRequest(body, { scoped = false, servers = [] } = {}) {
  const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const extra = Object.keys(b).filter((k) => !KEYS.includes(k));
  if (extra.length) return { error: `unknown field ${JSON.stringify(extra[0].slice(0, 30))}: a restart request takes ${KEYS.join(', ')}` };
  const f = parseFrom(b, scoped);
  if (f.error) return { error: f.error };
  const server = servers.find((s) => typeof b.server === 'string' && s.toLowerCase() === b.server.trim().toLowerCase());
  if (!server) return { error: `server must be one of: ${servers.join(', ')}` };
  return { value: { server, from: f.from } };
}

/** The request already waiting for [server], or null: a second one would restart it twice. */
function pendingFor(cards, server, now) {
  return Object.values(cards || {}).find((k) => k && k.cls === 'restart-request' && k.server === server && !k.decision && !expired(k, now)) || null;
}

/** With no Approve one server restarts at most once in this long: it may still be coming up. The owner's own press is not held. */
const COOLDOWN_MS = 3 * 60 * 1000;
const justRestarted = (cards, server, now) => Object.values(cards || {}).some((k) => k && k.cls === 'restart-request' && k.server === server
  && k.decision === 'approve' && now - k.decidedAt < COOLDOWN_MS);

/** One line for the lists and the log. */
const cardText = (server) => `Hot restart of ${safeText(server, 60)}`;
/** What Approve does. */
const doesOf = (k) => `Approve restarts the web-terminal server on ${safeText(k.server, 60)} with its newest version. Its sessions keep running, and open screens reconnect by themselves.`;

/** What GET /api/mc/restart-request/:id answers for card [k] at [now] ([acting]: it is being carried out). `asked`: the server
 *  accepted the restart; that it is up again is for the caller to see (its version in the session list). */
function statusOf(k, now, acting = false) {
  const base = { id: k.id, server: k.server || null };
  if (!k.decision) return !acting && expired(k, now) ? { ...base, status: 'expired' } : { ...base, status: 'pending', expiresAt: expiresAt(k), ...(k.laterUntil ? { laterUntil: k.laterUntil } : {}) };
  if (k.decision === 'approve') return { ...base, status: k.outcome === 'uncertain' ? 'uncertain' : 'asked' };
  if (k.decision === 'retire') return { ...base, status: k.outcome === 'expired' ? 'expired' : 'withdrawn', reason: k.outcome || null };
  return { ...base, status: 'dismissed' };
}

module.exports = { parseRequest, pendingFor, justRestarted, cardText, doesOf, statusOf };
