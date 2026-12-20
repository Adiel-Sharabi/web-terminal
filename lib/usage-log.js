'use strict';
// --- Usage logs (#425) --------------------------------------------------------
//
// Three small jsonl logs the server writes for ITS OWNER to read afterwards, none of
// them ever shown to an agent (so they cost no tokens):
//   handoff-skips.jsonl   - a hand-off candidate the automatic scan looked at and did NOT hand off, and why
//   session-cost.jsonl    - sampled statusLine `cost` + context size per session
//   device-views.jsonl    - a client attaching to / switching mode on / leaving a session
//   ui-events.jsonl       - companion screens, answer surfaces, `you` waits, pushes (#608, below)
// Only server.js requires this module (pty-worker.js and monitor.js do not), so a
// change here deploys by hot reload.
//
// WHAT IS RECORDED: ids, times, numbers, reasons. NEVER prompt text, never a token.
// The client address comes from lib/device-ops.js clientSource (#311) - one owner.

const fs = require('fs');
const path = require('path');

const MAX_BYTES = 20 * 1024 * 1024; // one generation kept as `<file>.1`

const _sizes = new Map();   // file -> bytes written so far (approximate after a restart: stat'd once)
const _errored = new Set(); // files whose first failure has been reported

function reportOnce(file, what) {
  if (_errored.has(file)) return;
  _errored.add(file);
  console.error(`[${new Date().toISOString()}] usage-log: ${path.basename(file)}: ${what}; further failures not logged`);
}

/// Append one record, best effort: asynchronous, never throws into the caller, one error
/// line per file and then quiet (the lib/device-ops.js pattern). Past [maxBytes] the file
/// becomes `<file>.1` (replacing the previous one), so a log is bounded at 2 x [maxBytes].
function appendRecord(file, rec, maxBytes = MAX_BYTES) {
  try {
    if (!file) return;
    if (!_sizes.has(file)) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      let size = 0;
      try { size = fs.statSync(file).size; } catch { /* none yet */ }
      _sizes.set(file, size);
    }
    const line = `${JSON.stringify(rec)}\n`;
    const bytes = Buffer.byteLength(line);
    if (_sizes.get(file) + bytes > maxBytes) {
      try {
        fs.renameSync(file, `${file}.1`);
        _sizes.set(file, 0);
      } catch (err) {
        if (err.code === 'ENOENT') _sizes.set(file, 0); // nothing there to roll
        else reportOnce(file, `cannot roll over (${err.code || err.message})`); // size stays: retried on the next record
      }
    }
    _sizes.set(file, _sizes.get(file) + bytes);
    fs.appendFile(file, line, (err) => {
      if (err && !_errored.has(file)) {
        _errored.add(file);
        console.error(`[${new Date().toISOString()}] usage-log: cannot append to ${path.basename(file)} (${err.code || err.message}); further failures not logged`);
      }
    });
  } catch (err) {
    if (!_errored.has(file)) {
      _errored.add(file);
      console.error(`[${new Date().toISOString()}] usage-log: ${err.message}; further failures not logged`);
    }
  }
}

// --- hand-off skips ------------------------------------------------------------

const SKIP_REPEAT_MS = 15 * 60e3;  // the same reason again: at most this often per session

/// Should a skip be logged? [prev] is the last LOGGED `{reason, at}` for the session: a
/// CHANGED reason is news and always logs (the scan itself runs only every autoEveryMs, so
/// a flapping status is bounded by that); the same reason again waits SKIP_REPEAT_MS.
/// Pure: the caller owns the map.
function shouldLogSkip(prev, reason, now) {
  if (!prev) return true;
  return prev.reason !== reason || now - prev.at >= SKIP_REPEAT_MS;
}

/// One skip line. [reason] is the gate the code itself named (lib/handoff.js
/// handoffCandidate `why`, autoBlock's answer, or the scan's own `not-idle`).
function skipRecord({ id, name, agent, reason, source, ctxTokens, status }, now) {
  return {
    at: new Date(now).toISOString(), event: 'skipped', id, name: name || null, agent: agent || null,
    reason, source, status: status || null,
    ctxTokens: Number.isFinite(ctxTokens) ? ctxTokens : null,
  };
}

// --- session cost --------------------------------------------------------------

const COST_EVERY_MS = 5 * 60e3;
const COST_STEP_USD = 0.25;

/// The statusLine payload's `cost` object as given: its primitive number/string/boolean
/// fields only (a nested object or array is not copied). null when it carries nothing.
function costFields(body) {
  const c = body && typeof body.cost === 'object' && body.cost ? body.cost : null;
  if (!c || Array.isArray(c)) return null;
  const out = {};
  for (const [k, v] of Object.entries(c)) {
    if (typeof v === 'number' ? Number.isFinite(v) : (typeof v === 'string' && v.length <= 64) || typeof v === 'boolean') out[k] = v;
  }
  return Object.keys(out).length ? out : null;
}

/// Sample a cost report? [prev] is the last LOGGED `{at, usd}` for the session: log the
/// first, then every COST_EVERY_MS, or sooner when the dollar total moved by a step.
function shouldLogCost(prev, cost, now) {
  if (!cost) return false;
  if (!prev) return true;
  if (now - prev.at >= COST_EVERY_MS) return true;
  const usd = cost.total_cost_usd;
  return typeof usd === 'number' && typeof prev.usd === 'number' && Math.abs(usd - prev.usd) >= COST_STEP_USD;
}

/// One cost line from the raw payload [body] and the parsed metrics [parsed]
/// (lib/metrics-claude.js owns what the context fields mean). [id] is the web-terminal
/// session when a hook has told us which one owns this agent session, else null.
function costRecord({ id, agentSessionId, cost, parsed, body }, now) {
  const model = body && body.model && typeof body.model === 'object' && typeof body.model.id === 'string' ? body.model.id.slice(0, 80) : null;
  return {
    t: new Date(now).toISOString(), id: id || null, agentSessionId, model, cost,
    ctxTokens: parsed && Number.isFinite(parsed.ctxTokens) ? parsed.ctxTokens : null,
    ctxWindow: parsed && Number.isFinite(parsed.ctxWindow) ? parsed.ctxWindow : null,
  };
}

// --- viewer time per device ----------------------------------------------------

/// One viewer line. [event] is attach | mode | detach; [src] is deviceOps.clientSource(req);
/// [ms] (detach only) is how long the socket was attached. No content.
function viewRecord(event, { id, mode, src, server, ms }, now) {
  const rec = { t: new Date(now).toISOString(), event, id, mode, src, server };
  if (Number.isFinite(ms)) rec.ms = ms;
  return rec;
}

// --- #608 which companion screen is used, which surface answered a wait ---------
//
// One file per server, `logs/ui-events.jsonl`, one record per line, `event` one of:
//   screen     a companion screen was on view for `ms` (sent by the companion, batched)
//   push-open  a notification was opened in the companion (`via`: push | toast)
//   answer     a wait was answered on THIS server's session: `route` (question, prompt,
//              done, tell, card, typed), the companion's `screen` and `card`, the device
//   wait       a reported `you` wait: `phase` start | answered | ended (ended = it went
//              away with no answer seen here), `ms` since it started
//   push       a push this server sent: `kind` and the transports
//   card       #718 - a Mission Control card folded or came back in the companion: the session id, the
//              card's `kind`, its lifecycle states `from` and `to`, and the `reason` slug (sent by the
//              companion, batched). Never the card id: it holds a session's name.
// NAMES ONLY: every string that reaches a record is a short slug, a version or an id this
// server issued, checked by the grammar below; a value that fails is dropped (null), never
// cut down or cleaned up. No prompt, answer, path or token ever reaches this file.
//
// The companion is the only client that says anything: one header, `X-WT-UI`, on every
// request (`screen=..&card=..&kind=..&platform=..&app=..`, URL-query syntax), and the batch
// route for screen visits. app.html sends neither: its answers log with nulls.

const UI_SLUG_RE = /^[a-z][a-z0-9-]{0,39}$/;
const UI_APP_RE = /^[0-9][0-9A-Za-z.+-]{0,31}$/;
const UI_KINDS = Object.freeze(['desktop', 'phone', 'tablet']);
const UI_PLATFORMS = Object.freeze(['windows', 'android', 'ios', 'macos', 'linux', 'web']);
const UI_ANSWER_ROUTES = Object.freeze(['question', 'prompt', 'done', 'tell', 'card', 'typed']);
const UI_PUSH_VIA = Object.freeze(['push', 'toast']);
const UI_SESSION_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UI_BATCH_MAX = 200;
const UI_VISIT_MAX_MS = 24 * 3600e3;          // one visit longer than a day is a clock fault
const UI_AT_SKEW_MS = 8 * 24 * 3600e3;         // a batch is at most this old (a phone offline a week)
const UI_HEADER = 'x-wt-ui';

const uiSlug = (v) => (typeof v === 'string' && UI_SLUG_RE.test(v) ? v : null);
const uiOneOf = (v, list) => (typeof v === 'string' && list.includes(v) ? v : null);
const uiApp = (v) => (typeof v === 'string' && UI_APP_RE.test(v) ? v : null);

/// The device as the companion names it, or null when it names nothing usable.
function uiDevice(o) {
  if (!o || typeof o !== 'object') return null;
  const d = { kind: uiOneOf(o.kind, UI_KINDS), platform: uiOneOf(o.platform, UI_PLATFORMS), app: uiApp(o.app) };
  return d.kind || d.platform || d.app ? d : null;
}

/// The `X-WT-UI` header's context: `{screen, card, route, device}`, each null when absent or
/// malformed. [value] is the raw header (a string; an array from a repeated header gives none).
function uiContextOf(value) {
  const none = { screen: null, card: null, route: null, device: null };
  if (typeof value !== 'string' || !value || value.length > 512) return none;
  const q = new URLSearchParams(value);
  return {
    screen: uiSlug(q.get('screen')),
    card: uiSlug(q.get('card')),
    route: uiOneOf(q.get('route'), UI_ANSWER_ROUTES),
    device: uiDevice({ kind: q.get('kind'), platform: q.get('platform'), app: q.get('app') }),
  };
}

/// The header that carries [ctx] on to the session's own server (Mission Control's Done and
/// Tell, the supervisor's cards forward a prompt there): only the fields that pass, so a
/// forward never says more than it was told. [route] names the route that forwards.
function uiHeaderOf(ctx, route) {
  const c = ctx || {};
  const d = c.device || {};
  const q = new URLSearchParams();
  for (const [k, v] of [['screen', uiSlug(c.screen)], ['card', uiSlug(c.card)], ['route', uiOneOf(route || c.route, UI_ANSWER_ROUTES)],
    ['kind', uiOneOf(d.kind, UI_KINDS)], ['platform', uiOneOf(d.platform, UI_PLATFORMS)], ['app', uiApp(d.app)]]) {
    if (v) q.set(k, v);
  }
  return q.toString();
}

/// The companion's batch `{device, events: [{type, at, ...}]}` as records, or `{error}`.
/// A screen event is `{type: 'screen', screen, at, ms}` (at = when the visit began, epoch ms);
/// a push open is `{type: 'push-open', kind, via, at}`; a card step (#718) is
/// `{type: 'card', at, session, kind, from, to, reason}` (session a session id; the rest slugs, reason
/// optional; from and to required). An event that fails its grammar is
/// skipped and counted (`dropped`), so one bad entry never costs the rest of the batch.
function uiBatchRecords(body, { src, server, now }) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: 'body must be an object' };
  if (!Array.isArray(body.events)) return { error: 'events must be an array' };
  if (body.events.length > UI_BATCH_MAX) return { error: `at most ${UI_BATCH_MAX} events in one batch` };
  const device = uiDevice(body.device);
  const records = [];
  let dropped = 0;
  for (const e of body.events) {
    const at = e && Number.isInteger(e.at) && Math.abs(now - e.at) <= UI_AT_SKEW_MS ? e.at : null;
    if (!at) { dropped++; continue; }
    const base = { t: new Date(at).toISOString(), device, src: src || null, server: server || null };
    if (e.type === 'screen') {
      const screen = uiSlug(e.screen);
      const ms = Number.isInteger(e.ms) && e.ms >= 0 && e.ms <= UI_VISIT_MAX_MS ? e.ms : null;
      if (!screen || ms === null) { dropped++; continue; }
      records.push({ ...base, event: 'screen', screen, ms });
    } else if (e.type === 'push-open') {
      records.push({ ...base, event: 'push-open', kind: uiSlug(e.kind), via: uiOneOf(e.via, UI_PUSH_VIA) });
    } else if (e.type === 'card') {
      const from = uiSlug(e.from);
      const to = uiSlug(e.to);
      if (!from || !to) { dropped++; continue; }
      const session = typeof e.session === 'string' && UI_SESSION_RE.test(e.session) ? e.session : null;
      records.push({ ...base, event: 'card', session, kind: uiSlug(e.kind), from, to, reason: uiSlug(e.reason) });
    } else dropped++;
  }
  return { records, dropped };
}

/// One answer line. [ctx] is uiContextOf's; [route] the route that took it. A forwarded
/// prompt's header names the route the person used (done, tell, card), which wins.
function answerRecord({ id, route, ctx, src, server }, now) {
  const c = ctx || {};
  return {
    t: new Date(now).toISOString(), event: 'answer', id,
    route: uiOneOf(c.route, UI_ANSWER_ROUTES) || uiOneOf(route, UI_ANSWER_ROUTES),
    screen: uiSlug(c.screen), card: uiSlug(c.card), device: c.device || null, src: src || null, server: server || null,
  };
}

/// One push line: [kind] the push's kind, [via] the transports it went out on.
function pushRecord({ id, kind, via, server }, now) {
  return {
    t: new Date(now).toISOString(), event: 'push', id: id || null, kind: uiSlug(kind),
    via: (via || []).filter((v) => typeof v === 'string' && UI_SLUG_RE.test(v)), server: server || null,
  };
}

// The `you` wait of one session, as a tiny state machine. [state] is null or
// `{startAt, waitAt, answered}`; each step returns the next state and at most one record.
// A wait the agent re-reports (it re-stamps `at`) before anyone answered is the SAME wait;
// a `you` wait reported after an answer is a new one. A wait that goes away (another wait,
// or none) unanswered logs `ended`; an answered one has already logged.

/// The session's reported wait is now [wait] (`{on, at}` or null).
function waitStep(state, wait, { id, server }, now) {
  const t = new Date(now).toISOString();
  if (wait && wait.on === 'you') {
    const waitAt = Number.isFinite(wait.at) ? wait.at : now;
    if (state && state.waitAt === waitAt) return { state, record: null };
    if (state && !state.answered) return { state: { ...state, waitAt }, record: null };
    // Stamped with the wait's own time: a restart that reads the same wait back writes the
    // same line again, which the report folds (same id and t).
    return { state: { startAt: waitAt, waitAt, answered: false }, record: { t: new Date(waitAt).toISOString(), event: 'wait', phase: 'start', id, server: server || null } };
  }
  if (!state || state.answered) return { state: null, record: null };
  return { state: null, record: { t, event: 'wait', phase: 'ended', id, ms: Math.max(0, now - state.startAt), server: server || null } };
}

/// The session was answered ([rec]: its answerRecord). Logs `answered` once per wait.
function answerStep(state, rec, now) {
  if (!state || state.answered) return { state, record: null };
  return {
    state: { ...state, answered: true },
    record: {
      t: new Date(now).toISOString(), event: 'wait', phase: 'answered', id: rec.id, ms: Math.max(0, now - state.startAt),
      route: rec.route, screen: rec.screen, card: rec.card, device: rec.device, src: rec.src, server: rec.server,
    },
  };
}

module.exports = {
  MAX_BYTES, SKIP_REPEAT_MS, COST_EVERY_MS, COST_STEP_USD,
  appendRecord, shouldLogSkip, skipRecord, costFields, shouldLogCost, costRecord, viewRecord,
  UI_KINDS, UI_PLATFORMS, UI_ANSWER_ROUTES, UI_BATCH_MAX, UI_HEADER,
  uiContextOf, uiHeaderOf, uiBatchRecords, answerRecord, pushRecord, waitStep, answerStep,
};
