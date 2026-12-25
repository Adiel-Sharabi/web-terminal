'use strict';
// Pure helpers for per-session push notifications (ntfy) + the companion
// "attention" record they feed. No I/O here except `sendNtfy`, the ONE HTTPS POST of a
// push (#774) - server.js owns storage, debounce timers and the live transcript read.
// Kept pure so the
// gating matrix, message shape, attention-record shape, and the G3 clear-decision
// matrix are all unit-testable without a network, timers, or a server.
//
// Per-session levels (default = "important"). LEVEL_KINDS is THE matrix: which push kinds
// each level lets through. Nothing else spells it - server.js and lib/supervisor.js ask
// shouldPush, and the companion's copy (ai-terminal/lib/util/notify_levels.dart, which
// cannot import this) is held equal by tests/notify-levels-parity.spec.js.
//   off       — never push
//   important — a question to the owner: Claude needs approval, a stuck API error, an
//               auto-resume after a 5h usage-limit reset (issue #69: the worker acted on
//               the user's behalf while they weren't watching), and (#699) the
//               supervisor's "Waiting on you" (owner-wait) (default)
//   finished  — ONLY the task-done push (idle, after it settles) (#699)
//   all       — every kind above
// The app names them Off / Questions / Finished / Everything (LEVEL_NAMES); the wire values
// never change, so a client that only knows off/important/all keeps working.

const http = require('http');
const https = require('https');

const LEVELS = ['off', 'important', 'finished', 'all'];
const LEVEL_NAMES = Object.freeze({ off: 'Off', important: 'Questions', finished: 'Finished', all: 'Everything' });
const _QUESTIONS = ['approval', 'apierror', 'autoresume', 'owner-wait'];
const LEVEL_KINDS = Object.freeze({
  off: Object.freeze([]),
  important: Object.freeze(_QUESTIONS.slice()),
  finished: Object.freeze(['idle']),
  all: Object.freeze([..._QUESTIONS, 'idle']),
});
const DEFAULT_LEVEL = 'important';

function normalizeLevel(v) {
  return LEVELS.includes(v) ? v : DEFAULT_LEVEL;
}

// kind: 'approval' | 'apierror' | 'autoresume' | 'owner-wait' | 'idle' | 'clear'
function shouldPush(kind, level) {
  // 'clear' is a resolution/auto-dismiss, not an alert — it bypasses the level
  // gate entirely so a delivered notification can be dismissed even when the
  // session is set to 'off'.
  if (kind === 'clear') return true;
  return LEVEL_KINDS[normalizeLevel(level)].includes(kind);
}

/**
 * May an ntfy message carry content? [cfg] is the config block it goes to. Only an absent or `true` `includeContent`
 * says yes: ntfy is a relay outside the private network, so "false" written as a string, 0 or null is a no (#848).
 */
function includesContent(cfg) {
  const v = cfg && typeof cfg === 'object' ? cfg.includeContent : undefined;
  return v === undefined || v === true;
}

// #848 - everything a message says with includeContent off: fixed words, by kind, plus a count and a request's class
// (lib/mc-start-request.js `ask`, the same one word FCM carries). No name, message, question, command or item.
const PLAIN_WORDS = Object.freeze({
  approval: 'A session needs your approval', apierror: 'A session hit an API error',
  autoresume: 'A session resumed after the usage limit reset', 'owner-wait': 'A session waits on you',
  idle: 'A session is done, waiting for input', clear: 'Resolved',
  'access-key': 'An access key needs your attention', 'claude-relogin': 'A Claude login needs your attention',
});
const PLAIN_ASKS = Object.freeze({
  start: 'A start request waits for your Approve', message: 'A message request waits for your Approve',
  close: 'A close request waits for your Approve', devops: 'An Azure DevOps request waits for your Approve',
  restart: 'A restart request waits for your Approve',
});
const PLAIN_DEFAULT = 'Something waits for you in web-terminal';

function plainWords(kind, { count, ask } = {}) {
  if (typeof ask === 'string' && Object.prototype.hasOwnProperty.call(PLAIN_ASKS, ask)) return PLAIN_ASKS[ask];
  if (Number.isInteger(count) && count > 1) return kind === 'owner-wait' ? `${count} things wait on you` : `${count} sessions want your attention`;
  return Object.prototype.hasOwnProperty.call(PLAIN_WORDS, kind) ? PLAIN_WORDS[kind] : PLAIN_DEFAULT;
}

// Build the ntfy publish object (JSON publishing form — handles UTF-8 titles/
// bodies cleanly, unlike ASCII-only headers). Pure: returns { topic-less } fields
// that server.js merges with the configured topic before POSTing.
// [silent] (#830): an owner-wait push that rides with another one - ntfy priority 2 makes no sound.
// [contentFree] (#848, includeContent off): [sessionName], [reason] and [detail] are NOT READ - the title is the server's
// name and the words are plainWords. A caller cannot leak by forgetting something: there is nothing for it to pass.
function buildNtfyMessage(kind, opts = {}) {
  const { serverName, click, silent, contentFree = false, count, ask } = opts;
  const sessionName = contentFree ? '' : opts.sessionName;
  const reason = contentFree ? plainWords(kind, { count, ask }) : opts.reason;
  const detail = contentFree ? '' : opts.detail;
  const name = sessionName || 'session';
  const where = contentFree ? (serverName || 'web-terminal') : serverName ? `${serverName}: ${name}` : name; // "Office: DroneLocator"
  const base = { title: where, click: click || undefined };
  // Optionally append Claude's last message as a second block so the phone
  // shows *what* Claude said/asked, not just that it wants attention.
  const withDetail = (msg) => (detail ? `${msg}\n\n${detail}` : msg);
  if (kind === 'approval') {
    return { ...base, message: withDetail(reason || 'Claude needs your approval'), priority: 5, tags: ['warning'] };
  }
  if (kind === 'apierror') {
    return { ...base, message: withDetail(reason || 'API error'), priority: 4, tags: ['rotating_light'] };
  }
  if (kind === 'autoresume') {
    // #69 — the worker sent 'continue' on its own after the account's 5h usage-limit
    // window reset. Informational, not urgent: priority 3 (same as the default "done"
    // push), not apierror's 4.
    return { ...base, message: withDetail(reason || 'Auto-resumed after usage-limit reset'), priority: 3, tags: ['arrows_counterclockwise'] };
  }
  if (kind === 'owner-wait') {
    // #467 - a session reported it waits on the owner; sent only by the supervisor, repeated
    // by day, held in quiet hours. Between approval (5) and done (3) in importance.
    return { ...base, message: withDetail(reason || 'Waiting on you'), priority: silent ? 2 : 4, tags: ['bell'] };
  }
  if (kind === 'clear') {
    // A silent dismissal marker. The ntfy transport can't recall a delivered
    // push (server.js treats 'clear' as a no-op there), but the shape is defined
    // here so a future transport (FCM) can render/collapse it. Min priority so
    // it never buzzes the phone.
    return { ...base, message: withDetail(reason || 'Resolved'), priority: 1, tags: ['white_check_mark'] };
  }
  // #763 - about this server's own keys and logins, never a session: not "done", and not to be missed.
  if (kind === 'access-key' || kind === 'claude-relogin') {
    return { ...base, message: withDetail(reason || plainWords(kind)), priority: 4, tags: ['key'] };
  }
  return { ...base, message: withDetail(reason || 'Claude is done, waiting for input'), priority: 3, tags: ['white_check_mark'] };
}

// #830 - what an owner-wait push says: the question, its options, the recommended one marked.
// [ask] is lib/supervisor.js nodeOf's `{question, options, recommended}`; without one, [what].
function ownerWaitText({ what, ask } = {}) {
  if (!ask) return what ? `Waiting on you: ${what}` : 'Waiting on you';
  const opts = (ask.options || []).map((o, i) => (o ? `- ${o}${i === ask.recommended ? ' (recommended)' : ''}` : null)).filter(Boolean);
  return [`Waiting on you: ${ask.question}`, ...opts].join('\n');
}
// #830 - what an approval push is about, read by the phone: the live question (the first, with its options,
// and how many more), else the tool the PermissionRequest hook named ([tool], in describeTool's words).
function approvalText(pendingQuestion, tool) {
  const qs = pendingQuestion && Array.isArray(pendingQuestion.questions) ? pendingQuestion.questions : [];
  if (!qs.length) return tool ? `Wants to run: ${tool}` : '';
  const opts = (Array.isArray(qs[0].options) ? qs[0].options : []).map((o) => (o && o.label ? `- ${o.label}` : null)).filter(Boolean);
  return [qs[0].question, ...opts, ...(qs.length > 1 ? [`and ${qs.length - 1} more question${qs.length > 2 ? 's' : ''}`] : [])].join('\n');
}
// #830 - the summary's text: [head], then one line per thing that waits.
function ownerSummaryText(head, items, count) {
  const list = (Array.isArray(items) ? items : []).map((x) => `- ${x.name || 'session'}${x.what ? `: ${x.what}` : ''}`);
  if (list.length && count > list.length) list.push(`- and ${count - list.length} more`);
  return [head, ...list].join('\n');
}

// Split the worker's notifyMsg (`"<name>" — <reason>`) into name + reason so the
// push can lead with a clean session name.
function splitNotifyMsg(msg) {
  const m = /^"(.*?)"\s*[—-]\s*([\s\S]*)$/.exec(msg || '');
  if (m) return { name: m[1], reason: m[2].trim() };
  return { name: '', reason: (msg || '').trim() };
}

// --- Attention record (the companion "what needs my attention" state) --------
// The record server.js stashes per session and serves from GET
// /api/sessions/:id/attention. Kept here (pure) alongside the push gating so the
// record shape + the G3 clear-decision matrix are unit-testable without a server.

// Build a fresh attention record. cleared:false — it flips true only once the
// state resolves (see statusEndsAttention / apiRecoveryClearsError). `at`
// defaults to now but is injectable so tests can pin it.
function makeAttention(kind, { reason, name, at } = {}) {
  return { kind, reason: reason || '', name: name || '', at: at ?? Date.now(), cleared: false };
}

// Shape the GET /api/sessions/:id/attention response body. The caller reads the
// live transcript (I/O) and passes lastMessage in. A null/absent record yields
// all-null event fields so the companion can tell "nothing needs attention"
// apart from a real event that happens to carry empty strings.
function buildAttentionResponse({ id, serverName, lastAttention, lastMessage, summary, asked } = {}) {
  const att = lastAttention || null;
  return {
    id: id ?? null,
    serverName: serverName ?? null,
    kind: att ? att.kind : null,
    reason: att ? att.reason : null,
    name: att ? att.name : null,
    at: att ? att.at : null,
    cleared: att ? !!att.cleared : null,
    lastMessage: lastMessage || '',
    // #830 - that message's own TL;DR, what a "finished" notification shows; '' when it has none.
    summary: summary || '',
    // #830 - approvalText, while an approval stands.
    asked: (att && att.kind === 'approval' && !att.cleared && asked) || '',
  };
}

// G3 (a), #748: which status ENDS which alert. An alert reports a state; once the session
// has left that state the phone's notification is stale and is cleared, seen or not.
//   approval   - the prompt was answered: any status but 'waiting' (G3a)
//   idle       - "finished": the session runs again ('working', or 'waiting' on a new prompt)
//   autoresume - "resumed by itself": the resumed turn ended ('idle')
// apierror ends on its own recovery event (apiRecoveryClearsError, G3b); owner-wait when the
// supervisor's ladder drops it (lib/supervisor.js ownerPlan `ended`).
const STATUS_ENDS = Object.freeze({
  approval: (s) => s !== 'waiting',
  idle: (s) => s === 'working' || s === 'waiting',
  autoresume: (s) => s === 'idle',
});
function statusEndsAttention(status, lastAttention) {
  if (!status || !lastAttention || lastAttention.cleared) return false;
  const ends = STATUS_ENDS[lastAttention.kind];
  return !!(ends && ends(status));
}

// G3 (b): a recovered API error (the apiError event with cleared:true) resolves
// an uncleared 'apierror'. The caller only invokes this on that event, so this
// just checks the recorded attention still warrants a clear.
function apiRecoveryClearsError(lastAttention) {
  return !!(lastAttention && lastAttention.kind === 'apierror' && !lastAttention.cleared);
}

// --- #467 Quiet hours: what is held, and the one push that replaces it -----------------------
// The kinds a server holds while quiet hours last (lib/quiet-hours.js). 'clear' is never
// held (it dismisses, it does not buzz), and the manual test push is forced through.
const QUIET_HOLDABLE = Object.freeze(['approval', 'apierror', 'autoresume', 'idle']);
const _RANK = { approval: 0, apierror: 1, autoresume: 2, idle: 3 };

/// Is this push HELD for quiet hours (#467)? Only the holdable kinds, only while it is quiet,
/// never the forced test push, and (#699) never for a session set to ignore quiet hours.
function heldByQuiet(kind, { quiet, muted, force, ignore } = {}) {
  return !force && alertHeld({ quiet, muted }, ignore) && QUIET_HOLDABLE.includes(kind);
}

/// #868 - the one rule for "may an alert sound now": quiet hours hold it unless its session ignores them
/// ([ignore], #699); a one-off mute holds it either way.
function alertHeld({ quiet, muted } = {}, ignore = false) {
  return !!quiet && (!!muted || !ignore);
}

/// The ONE push sent when quiet hours end, for the held pushes still unresolved
/// ([items]: `[{id, kind, name, reason, at}]`, one per session). One item goes out as it was;
/// several collapse into one, of the most important kind among them, naming how many.
/// Null when nothing is left.
function heldSummary(items) {
  const list = (Array.isArray(items) ? items : []).filter((h) => h && h.id && QUIET_HOLDABLE.includes(h.kind));
  if (!list.length) return null;
  const sorted = list.slice().sort((a, b) => (_RANK[a.kind] - _RANK[b.kind]) || ((b.at || 0) - (a.at || 0)));
  const top = sorted[0];
  if (sorted.length === 1) return { kind: top.kind, id: top.id, name: top.name || '', reason: top.reason || '' };
  const count = (k) => sorted.filter((h) => h.kind === k).length;
  const parts = [['approval', 'need approval'], ['apierror', 'hit an API error'], ['autoresume', 'auto-resumed'], ['idle', 'finished']]
    .filter(([k]) => count(k)).map(([k, what]) => `${count(k)} ${what}`);
  return { kind: top.kind, id: top.id, name: top.name || '', count: sorted.length,
    reason: `${sorted.length} sessions while it was quiet: ${parts.join(', ')}` };
}

/**
 * Where an ntfy config block sends: `{ server, topic }`, or null when it names no topic or
 * is switched off. The ONE reading of that shape - the session-event pushes (the `ntfy`
 * key) and the account-switch notice (#483, its own block) both go through it.
 */
function ntfyTarget(c) {
  if (!c || typeof c !== 'object' || c.enabled === false || !c.topic) return null;
  return { server: String(c.server || 'https://ntfy.sh').replace(/\/+$/, ''), topic: String(c.topic) };
}

/** #861 - how long ONE address of the relay may take to connect. Node's default is 250 ms, and ntfy.sh takes 0.4-0.6 s
 *  from some machines: every address was given up before it answered ("fetch failed"). Set per request, not for the process
 *  (net.setDefaultAutoSelectFamilyAttemptTimeout): there it would also slow how fast a dead cluster peer is given up. */
const CONNECT_ATTEMPT_MS = 3000;
const MAX_REDIRECTS = 5;

/** The part of `fetch` a push needs, over http(s).request (global fetch takes no connect option): resolves `{ ok, status }`,
 *  rejects on a network error. 'follow' re-sends the POST to a 307/308's address; any other redirect is an answer, not a delivery. */
function postRequest(url, { method, headers, body, redirect, signal } = {}, hops = 0) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = (u.protocol === 'https:' ? https : http).request(u, {
      method, headers: { ...headers, 'Content-Length': Buffer.byteLength(body) }, signal, autoSelectFamilyAttemptTimeout: CONNECT_ATTEMPT_MS,
    }, (res) => {
      res.on('error', () => {}); // the status is the answer; a body cut off after it changes nothing
      res.resume();
      const status = res.statusCode;
      if (redirect === 'follow' && (status === 307 || status === 308) && res.headers.location && hops < MAX_REDIRECTS) {
        let next;
        try { next = new URL(res.headers.location, u).href; } catch (e) { reject(e); return; }
        postRequest(next, { method, headers, body, redirect, signal }, hops + 1).then(resolve, reject);
        return;
      }
      resolve({ ok: status >= 200 && status < 300, status });
    });
    // The code alone: the message names the relay's host, and a caller logs this. An abort hides the timeout in `cause`.
    req.on('error', (e) => reject(signal && signal.aborted ? signal.reason : new Error(e.code || 'connect failed')));
    req.end(body);
  });
}

/**
 * The ONE ntfy HTTP POST (#774): server.js's `postNtfy` (test sink, logging) and the Duet bridge keeper both send through
 * here, so the body shape and the timeout live once. [target] is `ntfyTarget`'s `{ server, topic }`; [msg] `{ title, message,
 * priority, tags, click }`. [opts.timeoutMs] aborts a relay that never answers (0 = no timeout, the server's old behaviour);
 * [opts.redirect] is fetch's `redirect` mode ('follow' by default, the server's old behaviour; the keeper passes 'manual' so a relay that answers
 * with a redirect is reported, never followed with the topic in the body). [opts.fetchImpl] is for tests. Never throws; resolves `{ ok, status, error }` and puts neither the topic nor the URL in
 * `error` (a caller may log it).
 */
async function sendNtfy(target, msg, { fetchImpl = postRequest, timeoutMs = 0, redirect = 'follow' } = {}) {
  if (!target) return { ok: false, status: null, error: 'no target' };
  try {
    const r = await fetchImpl(target.server, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, redirect,
      body: JSON.stringify({ topic: target.topic, title: msg.title, message: msg.message, priority: msg.priority, tags: msg.tags, click: msg.click }),
      ...(timeoutMs > 0 ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
    });
    return { ok: Boolean(r.ok), status: r.status, error: null };
  } catch (e) {
    return { ok: false, status: null, error: e && e.name === 'TimeoutError' ? 'timed out' : String((e && e.message) || e).slice(0, 120) };
  }
}

module.exports = {
  plainWords,
  QUIET_HOLDABLE, heldByQuiet, alertHeld, heldSummary, ntfyTarget, sendNtfy,
  LEVELS, LEVEL_NAMES, LEVEL_KINDS, DEFAULT_LEVEL, normalizeLevel, shouldPush, includesContent, buildNtfyMessage, ownerWaitText, ownerSummaryText, approvalText, splitNotifyMsg,
  makeAttention, buildAttentionResponse, statusEndsAttention, apiRecoveryClearsError,
};
