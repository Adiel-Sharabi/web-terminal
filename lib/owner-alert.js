'use strict';
// --- #958 The owner-alert gate: one door for every alert that is not a session's own push -----
// Senders outside this server (the usage monitor, housekeeping, the bridge keeper, scripts of other repos) used to
// post to ntfy themselves, so quiet hours never saw them, and the same event was told once per machine. They now post to
// `/ntfy-gate` on their own machine (it speaks ntfy's publish protocol, so a sender only changes its address), and
// server.js hands every alert to ONE server of the cluster (the lease/supervisor authority), which decides here.
//
// An alert is plain data: {key, topic, title, message, priority, tags, click, server, routine, dedupeMs, sameText, expiresAt}.
//   key       the event: two machines, or a retry, with one key inside [dedupeMs] are one alert
//   sameText  the key names only the subject (a relayed alert): it is a repeat only when the words are the same too
//   good      it is over: takes the alert held under its key with it
//   routine   tells, asks nothing ("cleanup done", "recovered"): dropped in quiet time, never told later
//   expiresAt the moment it stops being true by itself: not told after it
// Pure: no I/O, every function takes `now`.

const HOUR_MS = 60 * 60 * 1000;
const RELAY_DEDUPE_MS = HOUR_MS;
const MAX_SEEN = 200;
const MAX_RECENT = 50;
const TOPIC_RE = /^[-_A-Za-z0-9]{1,64}$/;
const LIMIT = Object.freeze({ title: 250, message: 4000, key: 300, tag: 40, tags: 8, click: 1000, server: 64 });
const GOOD_NEWS_TAGS = new Set(['white_check_mark', 'heavy_check_mark', 'broom', 'tada']);
const GOOD_NEWS_RE = /\b(recovered|resolved|back to normal|working again|all clear)\b/i;
const DENIED_RE = /\b(not|no|never|cannot|failed|un\w+)\b|n't\b/i;

const _str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
/** Node reads a header as latin1; ntfy clients write UTF-8 into it. */
function headerText(v) {
  if (typeof v !== 'string') return '';
  const s = Buffer.from(v, 'latin1').toString('utf8');
  return s.includes(String.fromCodePoint(0xFFFD)) ? v : s;
}
function _priority(v) {
  const named = { min: 1, low: 2, default: 3, high: 4, max: 5, urgent: 5 };
  const n = typeof v === 'string' && named[v.trim().toLowerCase()] ? named[v.trim().toLowerCase()] : Number(v);
  return Number.isInteger(n) && n >= 1 && n <= 5 ? n : 3;
}
const _tags = (v) => (Array.isArray(v) ? v : String(v || '').split(',')).filter((t) => typeof t === 'string').map((t) => t.trim().slice(0, LIMIT.tag)).filter(Boolean).slice(0, LIMIT.tags);

/** It is over: what it was about needs nobody any more. A title that denies it ("not resolved") is no good news. */
const isGoodNews = ({ title, tags }) => tags.some((t) => GOOD_NEWS_TAGS.has(t)) || (GOOD_NEWS_RE.test(title) && !DENIED_RE.test(title));
/** Routine = nothing to do about it: good news, or not above ntfy's default priority. */
const isRoutine = (m) => m.priority <= 3 || isGoodNews(m);

/**
 * An ntfy publish request read as an alert. Both forms ntfy takes: `POST /<topic>` with the words as the body and the rest
 * in headers, and `POST /` with one JSON object. `X-Needs-Owner: <words>` is ours: a low-priority report that still holds
 * something for the owner says so, and what. -> { ok, alert } or { ok: false, error }.
 */
function fromNtfy({ topic, headers = {}, body = '' }, server) {
  let m;
  if (topic) {
    const h = (...names) => { for (const n of names) if (headers[n] !== undefined) return headerText(headers[n]); return ''; };
    m = { topic, title: h('title', 'x-title', 't'), message: String(body), priority: h('priority', 'x-priority', 'p') || undefined, tags: h('tags', 'x-tags', 'ta'), click: h('click', 'x-click') };
  } else {
    try { m = JSON.parse(String(body)); } catch { return { ok: false, error: 'the body is not JSON and the address names no topic' }; }
    if (!m || typeof m !== 'object' || Array.isArray(m)) return { ok: false, error: 'the body must be a JSON object' };
  }
  if (typeof m.topic !== 'string' || !TOPIC_RE.test(m.topic)) return { ok: false, error: 'no valid topic' };
  const title = _str(m.title, LIMIT.title) || 'Alert';
  const priority = m.priority === undefined ? 3 : _priority(m.priority);
  const tags = _tags(m.tags);
  const needs = headerText(headers['x-needs-owner']).slice(0, 200);
  return { ok: true, alert: {
    // The subject is the title up to its colon: "X: needs a look" and "X: working again" are about one thing, so the
    // later word replaces the earlier one while both wait.
    key: `relay|${server}|${title.split(':')[0].trim()}`, sameText: true, dedupeMs: RELAY_DEDUPE_MS,
    topic: m.topic, title, message: _str(m.message, LIMIT.message), priority, tags, click: _str(m.click, LIMIT.click), server,
    routine: needs ? false : isRoutine({ title, priority, tags }), good: !needs && isGoodNews({ title, tags }), ...(needs ? { needs } : {}),
  } };
}

/** An alert another server of the cluster handed over: its shape is checked, never trusted. null = not an alert. */
function clean(a) {
  if (!a || typeof a !== 'object' || typeof a.key !== 'string' || !a.key || typeof a.title !== 'string' || !a.title) return null;
  if (typeof a.topic !== 'string' || !TOPIC_RE.test(a.topic)) return null;
  const num = (v) => (Number.isFinite(v) ? v : null);
  return {
    ...(typeof a.kind === 'string' && /^[a-z-]{1,40}$/.test(a.kind) ? { kind: a.kind } : {}), key: a.key.slice(0, LIMIT.key), topic: a.topic, title: _str(a.title, LIMIT.title), message: _str(a.message, LIMIT.message),
    priority: _priority(a.priority), tags: _tags(a.tags), click: _str(a.click, LIMIT.click), server: _str(a.server, LIMIT.server),
    routine: a.routine === true, good: a.good === true, sameText: a.sameText === true, dedupeMs: Math.min(Math.max(num(a.dedupeMs) || 0, 0), 7 * 24 * HOUR_MS),
    ...(num(a.expiresAt) !== null ? { expiresAt: a.expiresAt } : {}), ...(typeof a.needs === 'string' && a.needs ? { needs: a.needs.slice(0, 200) } : {}),
  };
}

const _words = (a) => `${a.title}\n${a.message}`;
/**
 * What to do with [a] now. [seen] `{ key: {at, words} }`. -> { state, seen }: `duplicate` (already told or held), `dropped`
 * (routine, in quiet time), `held` or `sent`. The returned `seen` holds the event, so the next machine's copy is a duplicate.
 */
function decide(a, { seen = {}, quiet, now }) {
  const last = Object.prototype.hasOwnProperty.call(seen, a.key) ? seen[a.key] : null;
  const age = last ? now - last.at : Infinity;
  if (last && age >= 0 && age < a.dedupeMs && (!a.sameText || last.words === _words(a))) return { state: 'duplicate', seen };
  const next = Object.fromEntries(Object.entries({ ...seen, [a.key]: { at: now, ...(a.sameText ? { words: _words(a) } : {}) } })
    .sort((x, y) => y[1].at - x[1].at).slice(0, MAX_SEEN));
  return { state: quiet ? (a.routine ? 'dropped' : 'held') : 'sent', seen: next };
}

/** What one held alert says in the summary after quiet time, or null when it stopped being true. */
function summaryLine(a, now) {
  if (Number.isFinite(a.expiresAt) && a.expiresAt <= now) return null;
  return { name: a.title, what: a.needs || a.message.split('\n').map((l) => l.trim()).filter(Boolean)[0] || '' };
}

/** The gate's own address, as a config `ntfy.server` value. This server must never post to itself. */
const isGateUrl = (server) => /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/ntfy-gate\/?$/i.test(String(server || ''));

module.exports = { RELAY_DEDUPE_MS, MAX_RECENT, TOPIC_RE, headerText, isRoutine, fromNtfy, clean, decide, summaryLine, isGateUrl };
