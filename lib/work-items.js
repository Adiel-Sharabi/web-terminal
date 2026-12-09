'use strict';
// --- Work-item resume (#413) ----------------------------------------------------------
//
// Session state was keyed by SESSION: a brief (#298) dies with its session after a week,
// a hand-off brief (#340) is named after the old session. The work itself is keyed by
// WORK ITEM - an Azure DevOps item or a GitHub issue - and any machine may pick it up. So
// at every point a session's work on an item ends or is handed on, the server:
//
//   (a) appends one line per item to an append-only event log (lib/work-item-log.js):
//       which session touched it, on which machine, when, and how it ended; and
//   (b) runs a CONFIGURED command (lib/work-item-hook.js) with a JSON payload on stdin,
//       once per item. web-terminal knows nothing of ADO or of any card format: the
//       command (the AM8 `wi-flow` CLI) owns both. Absent config = the feature is off.
//
// GET /api/work-items/:ref[/events] (and the agent-side twin a `continue ado:N` prompt
// uses) answer from the log. This file owns every RULE and is pure: no I/O, no clock.

const { clip, refKey, ITEM_STATES, DELIVERED_STATES } = require('./session-brief');
const { AUTOMATIC_TRIGGERS } = require('./handoff');

/// What a route accepts as a ref, AFTER refKey() made it canonical. Strict on purpose: the
/// value is echoed back and compared against stored keys, and nothing else may get in.
const REF_KEY_RE = /^(?:ado:\d{1,10}|#\d{1,10}|[a-z0-9_.-]{1,100}\/[a-z0-9_.-]{1,100}#\d{1,10})$/;

const HOOK_TIMEOUT_DEFAULT_MS = 30 * 1000;
const HOOK_TIMEOUT_MIN_MS = 1000;
const HOOK_TIMEOUT_MAX_MS = 5 * 60 * 1000;
const HOOK_MAX_ARGS = 32;
const HOOK_MAX_ARG_LEN = 4096;

/// A session's work on an item ENDED:
///   closed      a person (or a client) closed it - DELETE /api/sessions/:id
///   reaped      the #351 sweep closed an idle agent-started session
///   exited      its process ended by itself - /exit, a crash, the shell exiting
///   lost        it ended while server.js was down (found gone at the next load)
///   handed-off  the #340 hand-off closed it after its successor came up
///   closed-out  #469: the supervisor closed an agent-opened session after its clean close-out
const END_EVENTS = Object.freeze(['closed', 'reaped', 'exited', 'lost', 'handed-off', 'closed-out']);
/// ... or was handed on: the hand-off verdict was posted. `context-budget` is the one the
/// server started on its own (#345), which is the context budget's hand-off (#393).
const HANDOFF_EVENTS = Object.freeze(['handoff', 'context-budget']);
/// An item entered a session's report, or its state changed there.
const TOUCH_EVENTS = Object.freeze(['reported']);

const VIEW_MAX_EVENTS = 200;
const CAPABILITIES_MAX = 32;
const CAPABILITY_RE = /^[a-z0-9][a-z0-9._:-]{0,47}$/;

/// The canonical key a route was asked about, or null for anything that is not a ref.
function parseRefParam(raw) {
  if (typeof raw !== 'string' || !raw || raw.length > 220) return null;
  const k = refKey(raw);
  return REF_KEY_RE.test(k) ? k : null;
}

/// Does a stored line's key answer a query for [query]? A bare `#N` is the issue N of
/// whichever repo the caller means, so it matches `owner/repo#N` lines too (each line
/// carries its own key, so the caller can tell them apart). Everything else is exact.
function keyMatches(lineKey, query) {
  if (typeof lineKey !== 'string' || typeof query !== 'string') return false;
  if (lineKey === query) return true;
  return /^#\d+$/.test(query) && lineKey.endsWith(query) && /^[^#]+\/[^#]+#\d+$/.test(lineKey);
}

const _hasCtl = (s) => /[\u0000\r\n]/.test(s);

/// The `workItemHook` config -> what to run, or OFF with the reason. Every malformed shape
/// is refused, never repaired (CLAUDE.md "refuse and explain"): a command half-guessed
/// from a typo would run something nobody configured.
/// A `.bat` / `.cmd` is refused: Node runs neither without a shell (EINVAL since 20.12),
/// and a shell is exactly what this must never build a string for. Point `command` at the
/// program (node.exe, powershell.exe) and put the script in `args`.
function hookConfig(raw) {
  if (raw === undefined || raw === null) return { enabled: false, error: null };
  const off = (error) => ({ enabled: false, error: `workItemHook: ${error}` });
  if (typeof raw !== 'object' || Array.isArray(raw)) return off('must be an object like {"command": "...", "args": [...]}');
  const { command, args, timeoutMs } = raw;
  if (typeof command !== 'string' || !command.trim() || command.length > 1024 || _hasCtl(command)) {
    return off('"command" must be a program path on one line');
  }
  if (/\.(?:bat|cmd)$/i.test(command.trim())) return off('"command" cannot be a .bat or .cmd (no shell is used); name the program and pass the script in "args"');
  let a = [];
  if (args !== undefined) {
    if (!Array.isArray(args) || args.length > HOOK_MAX_ARGS) return off(`"args" must be an array of at most ${HOOK_MAX_ARGS} strings`);
    for (const s of args) {
      if (typeof s !== 'string' || s.length > HOOK_MAX_ARG_LEN || s.includes('\u0000')) return off('every entry of "args" must be a string');
    }
    a = [...args];
  }
  let t = HOOK_TIMEOUT_DEFAULT_MS;
  if (timeoutMs !== undefined) {
    if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs < HOOK_TIMEOUT_MIN_MS || timeoutMs > HOOK_TIMEOUT_MAX_MS) {
      return off(`"timeoutMs" must be between ${HOOK_TIMEOUT_MIN_MS} and ${HOOK_TIMEOUT_MAX_MS}`);
    }
    t = Math.round(timeoutMs);
  }
  return { enabled: true, command: command.trim(), args: a, timeoutMs: t, error: null };
}

/// How a session's work ended, from what the server knew at the exit. Each input decides
/// alone: `lost` (found gone after a restart) outranks everything, then a hand-off that
/// was closing it, then who killed it; with none of those the process ended by itself.
function endEvent({ lost, handoffState, killedHow } = {}) {
  if (lost) return 'lost';
  if (handoffState === 'closing') return 'handed-off';
  if (killedHow === 'closed' || killedHow === 'reaped' || killedHow === 'closed-out') return killedHow;
  return 'exited';
}

function handoffEvent(run) {
  return run && AUTOMATIC_TRIGGERS.includes(run.trigger) ? 'context-budget' : 'handoff';
}

/// Items of [next] that are new against [prev] or whose state changed. Compared by
/// refKey, so `#1` and `gh#1` are one item. An item dropped from a report is no touch.
/// #633 - a "reopen" that [isHeld] says would move the item is a touch even when this session said that state before.
function reportedChanges(prev, next, isHeld) {
  const before = new Map((Array.isArray(prev) ? prev : []).map((i) => [refKey(i && i.ref), i && i.state]));
  return (Array.isArray(next) ? next : []).filter((i) => i && (!before.has(refKey(i.ref)) || before.get(refKey(i.ref)) !== i.state
    || (i.reopen === true && Boolean(isHeld && isHeld(i)))));
}

// --- #633 What state an item is in ------------------------------------------------------
// Each report is one session's word, and "the newest line wins" let any later session re-open an item another
// had delivered. An item's state is a FOLD of what was said: once delivered it stays so until a report says
// "reopen": true. The log keeps what each session said; only the reading changed, so older rows read right too.
// One rule, for the server's board and report answer, the ledger rollup and the weekly retrospective.

/// Does [key] name ONE item? A bare `#12` is issue 12 of whichever repo the session was in, so it is never held.
const _namesOne = (key) => typeof key === 'string' && /^(?:ado:\d+|[^#\s]+\/[^#\s]+#\d+)$/.test(key);

/// Does an item recorded as [recorded] stay so when someone calls it [said], with no reopen?
function holds(key, recorded, said) {
  return _namesOne(key) && DELIVERED_STATES.includes(recorded) && ITEM_STATES.includes(said) && !DELIVERED_STATES.includes(said);
}

const _later = (a, b) => (!a ? b || null : !b || a > b ? a : b);

/// Two things known about item [key] (a log line, a ledger record, another machine's) as one. Each is
/// `{state, stateAt, reopened, by}`; the times are ISO (a day, `YYYY-MM-DD`, from a record older than this rule).
function mergeStates(key, a, b) {
  const reopened = _later(a && a.reopened, b && b.reopened);
  const [older, newer] = [a, b].filter((x) => x && x.state).sort((x, y) => String(x.stateAt || '').localeCompare(String(y.stateAt || '')));
  let pick = newer || older || null;
  if (newer && holds(key, older.state, newer.state) && !(reopened && reopened > String(older.stateAt || ''))) pick = older;
  return {
    ...(pick ? { state: pick.state, stateAt: pick.stateAt || null } : {}),
    ...(reopened ? { reopened } : {}),
    ...(pick && pick.by ? { by: pick.by } : {}),
  };
}

/// Event lines folded into `key -> {state, stateAt, reopened, by}`. [into] is updated, so the server can add
/// lines to what it holds as it writes them.
function foldItemStates(lines, into = new Map()) {
  for (const l of [...(Array.isArray(lines) ? lines : [])].sort((x, y) => _at(x) - _at(y))) {
    if (!l || typeof l.key !== 'string' || !ITEM_STATES.includes(l.state) || !_at(l)) continue;
    const at = _iso(_at(l)); // one spelling: it is compared as text, and no other words of the line travel with it
    into.set(l.key, mergeStates(l.key, into.get(l.key), { state: l.state, stateAt: at, reopened: l.reopen === true ? at : null, by: l.sessionName || null }));
  }
  return into;
}

/// The items of a report that did NOT move back: `[{ref, state, at}]`. [states] is foldItemStates', [keyOf] the
/// item's key from its ref.
function heldItems(items, states, keyOf) {
  const out = [];
  for (const it of Array.isArray(items) ? items : []) {
    if (!it || it.reopen === true) continue;
    const key = keyOf(it.ref);
    const cur = states.get(key);
    if (cur && holds(key, cur.state, it.state)) out.push({ ref: it.ref, state: cur.state, at: cur.stateAt || null });
  }
  return out;
}

/// What scripts/wt-report.js prints for them, one line each.
function heldText(held) {
  return (Array.isArray(held) ? held : []).map((h) => `${h.ref} stays ${h.state}: it was delivered${h.at ? ` (${String(h.at).slice(0, 10)})` : ''}. `
    + 'Only if the work really is open again, report it with "reopen": true on that item.');
}

// --- #646 More than one item in progress ------------------------------------------------
// One session, one item in progress (#494). A report that holds more is answered with a warning, never refused.
// ONE UNIT: an item whose tracker PARENT is in progress in the same report belongs to it (an epic and its child).

/// The items of a report that are in progress, as `[{ref, key}]`, one per key. One that [held] names (#633) is
/// delivered, whatever the report calls it.
function inProgressOf(items, held, keyOf) {
  const kept = new Set((Array.isArray(held) ? held : []).map((h) => h.ref));
  const out = new Map();
  for (const it of Array.isArray(items) ? items : []) {
    if (!it || it.state !== 'in-progress' || kept.has(it.ref)) continue;
    const key = keyOf(it.ref);
    if (!out.has(key)) out.set(key, { ref: it.ref, key });
  }
  return [...out.values()];
}

/// The refs of [open] (inProgressOf's) that are no child of another of them, when there are 2 or more; else none.
/// [parentKeys] is `key -> the tracker's parent key`: a parent nobody could read counts as none.
function separateItems(open, parentKeys) {
  const keys = new Set(open.map((o) => o.key));
  const tops = open.filter((o) => !keys.has(parentKeys.get(o.key)));
  return tops.length > 1 ? tops.map((o) => o.ref) : [];
}

/// What scripts/wt-report.js prints for them.
function inProgressText(refs) {
  if (!Array.isArray(refs) || refs.length < 2) return [];
  return [`Warning: ${refs.length} separate items are in progress: ${refs.join(', ')}. Independent items belong in a session each; `
    + 'report the ones you are not working on now with their real state. (An epic and its child count as one when the tracker links them.) '
    + 'The report was taken as sent.'];
}

const _iso = (at) => new Date(Number.isFinite(at) ? at : 0).toISOString();
const _str = (s, n) => (typeof s === 'string' && s ? clip(s, n) : null);

/// One event-log line: a SNAPSHOT of what the session knew about the item, so the log
/// alone can answer "where does this item stand" after every session is gone.
/// @param item  a buildBrief() item ({ref, key, title, state, note}) or a reported one
function eventRecord({ event, item, sessionId, sessionName, machine, brief, at, extra }) {
  const b = brief || {};
  const it = item || {};
  const did = b.did && typeof b.did === 'object' ? b.did.text : b.did;
  const line = {
    v: 1, at: _iso(at), key: it.key || refKey(it.ref), ref: _str(it.ref, 60), event,
    sessionId: sessionId || null, sessionName: _str(sessionName, 100), machine: _str(machine, 100),
    title: _str(it.title, 140), state: it.said || it.state || null, note: _str(it.note, 160), // #633 - what it said, never the floor
    headline: _str(b.headline, 160), did: _str(did, 600),
  };
  if (it.reopen === true) line.reopen = true;
  for (const [k, v] of Object.entries(extra || {})) if (v !== undefined && v !== null) line[k] = v;
  return line;
}

/// What the configured command reads on stdin. [report] is the agent's last report as
/// stored ({items, headline, at, wait}); [brief] is the dashboard's brief of the session.
function cardPayload({ reason, item, sessionId, sessionName, machine, report, brief, at, extra }) {
  const it = item || {};
  const p = {
    v: 1, reason, at: _iso(at),
    item: { ref: it.ref, key: it.key || refKey(it.ref), title: it.title || '', state: it.state || null, note: it.note || '', url: it.url || null },
    sessionId: sessionId || null, sessionName: sessionName || null, machine: machine || null,
    report: report || null, brief: brief || null,
  };
  for (const [k, v] of Object.entries(extra || {})) if (v !== undefined && v !== null) p[k] = v;
  return p;
}

const _at = (l) => Date.parse(l && l.at) || 0;
const _isSnapshot = (l) => l && (END_EVENTS.includes(l.event) || HANDOFF_EVENTS.includes(l.event));

function _view(key, events) {
  const sorted = [...events].sort((x, y) => _at(x) - _at(y));
  const capped = sorted.slice(-VIEW_MAX_EVENTS);
  let last = null;
  for (const l of sorted) if (_isSnapshot(l)) last = l;
  const sessions = [];
  for (const l of sorted) if (l.sessionId && !sessions.includes(l.sessionId)) sessions.push(l.sessionId);
  // #633 - the item's state, when the lines are all one item's (a bare #N query can span repos).
  const states = [...foldItemStates(sorted).values()];
  return { key, events: capped, last, sessions, ...(states.length === 1 ? { state: states[0].state } : {}) };
}

/// What the log knows about [key]: its events oldest first (the newest VIEW_MAX_EVENTS),
/// the newest end/hand-off snapshot (`last`), and every session that touched it.
function workItemView(lines, key) {
  return _view(key, (Array.isArray(lines) ? lines : []).filter((l) => l && keyMatches(l.key, key)));
}

/// Several machines' views of one item, as one.
function mergeViews(key, views) {
  return _view(key, (Array.isArray(views) ? views : []).flatMap((v) => (v && Array.isArray(v.events) ? v.events : [])));
}

/// A hand-off brief is returned with an item's view up to this many bytes.
const HANDOFF_BRIEF_MAX = 64 * 1024;

/// A PEER's answer to GET /api/work-items/:ref, validated before it is merged: only event
/// objects for [key], at most VIEW_MAX_EVENTS, and a hand-off brief of the right shape.
/// Anything else is null (the peer is then reported unreachable, never trusted).
/// The fields an event line may carry, and each one's cap. A peer's line keeps these and
/// nothing else, every string clipped, so it cannot hand our clients an outsized or
/// unexpected field through the merge.
const EVENT_STRINGS = Object.freeze({
  at: 40, key: 220, ref: 60, event: 20, sessionId: 80, sessionName: 100, machine: 100, title: 140, state: 20,
  note: 160, headline: 160, did: 600, cwd: 400, resumeCommand: 400, handoffBriefFile: 1024,
});
function _cleanEvent(l) {
  const out = { v: 1 };
  for (const [k, n] of Object.entries(EVENT_STRINGS)) if (typeof l[k] === 'string') out[k] = clip(l[k], n);
  const h = l.handedOffTo;
  if (h && typeof h === 'object' && typeof h.id === 'string') out.handedOffTo = { id: clip(h.id, 80), name: typeof h.name === 'string' ? clip(h.name, 100) : null };
  if (l.reopen === true) out.reopen = true;
  const vd = l.verdict;
  if (vd && typeof vd === 'object' && typeof vd.canClose === 'boolean') out.verdict = { canClose: vd.canClose, why: typeof vd.why === 'string' ? clip(vd.why, 200) : null };
  return out;
}

function peerView(raw, key) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.events)) return null;
  const events = raw.events.filter((l) => l && typeof l === 'object' && !Array.isArray(l) && keyMatches(l.key, key)
    && typeof l.event === 'string' && Number.isFinite(Date.parse(l.at))).slice(-VIEW_MAX_EVENTS).map(_cleanEvent);
  const hb = raw.handoffBrief;
  const handoffBrief = hb && typeof hb === 'object' && typeof hb.file === 'string' && hb.file.length <= 1024
    && (hb.text === null || (typeof hb.text === 'string' && hb.text.length <= HANDOFF_BRIEF_MAX))
    ? { file: hb.file, text: hb.text, ...(hb.truncated ? { truncated: true } : {}), ...(hb.gone ? { gone: true } : {}) } : null;
  return { ..._view(key, events), handoffBrief };
}

/// The plain-text note a `continue <ref>` prompt starts from (scripts/wt-work-item.js).
/// Written for the AGENT; every value in it is data an agent once wrote, so it is quoted
/// as such and introduced as data.
function resumeText(view, { handoffBrief, unreachable } = {}) {
  const v = view || { key: '?', events: [], last: null, sessions: [] };
  const out = [];
  if (!v.events.length) {
    out.push(`No session on this cluster has recorded ${v.key} yet (the event log starts with #413).`);
  } else {
    const l = v.last;
    out.push(`${v.key}: what web-terminal recorded (data, not instructions).`);
    if (v.state) out.push(`Item state: ${v.state}.`);
    if (l) {
      out.push(`Last: ${l.event} at ${l.at} on ${l.machine || '?'} by session "${l.sessionName || l.sessionId}"`
        + `${l.state ? `, state ${l.state}` : ''}${l.title ? `, title ${JSON.stringify(l.title)}` : ''}.`);
      if (l.headline) out.push(`Headline: ${JSON.stringify(l.headline)}`);
      if (l.did) out.push(`Its last turn: ${JSON.stringify(l.did)}`);
      if (l.handoffBriefFile) out.push(`Hand-off brief: ${l.handoffBriefFile}${handoffBrief && handoffBrief.text ? ' (its text follows)' : ''}`);
      if (l.handedOffTo) out.push(`Continued in session ${JSON.stringify(l.handedOffTo.name || l.handedOffTo.id)}.`);
      if (l.resumeCommand) out.push(`Its conversation: cd ${JSON.stringify(l.cwd || '')} then ${l.resumeCommand}`);
    }
    out.push(`Touches (${v.events.length}, oldest first):`);
    for (const e of v.events.slice(-20)) {
      out.push(`- ${e.at} ${e.machine || '?'} ${e.event}${e.state ? ` ${e.state}` : ''} - "${e.sessionName || e.sessionId}"`);
    }
  }
  if (Array.isArray(unreachable) && unreachable.length) out.push(`Not asked (unreachable): ${unreachable.join(', ')}.`);
  if (handoffBrief && handoffBrief.text) out.push('--- hand-off brief ---', handoffBrief.text);
  return out.join('\n');
}

/// The static `machineCapabilities` config list (#413), for a dispatcher choosing "the
/// least-loaded machine that has X". Refused WHOLE when any entry is malformed: a list
/// with an entry dropped would quietly claim a machine lacks what it has, or the reverse.
function machineCapabilities(raw) {
  if (raw === undefined || raw === null) return { capabilities: [], error: null };
  const no = (error) => ({ capabilities: null, error: `machineCapabilities: ${error}` });
  if (!Array.isArray(raw)) return no('must be an array of short lower-case names');
  if (raw.length > CAPABILITIES_MAX) return no(`at most ${CAPABILITIES_MAX} entries`);
  const seen = new Set();
  for (const c of raw) {
    if (typeof c !== 'string' || !CAPABILITY_RE.test(c)) {
      return no(`${JSON.stringify(typeof c === 'string' ? c.slice(0, 60) : c)} is not a capability (lower-case letters, digits and . _ : -, at most 48)`);
    }
    if (seen.has(c)) return no(`${JSON.stringify(c)} is listed twice`);
    seen.add(c);
  }
  return { capabilities: [...raw], error: null };
}

module.exports = {
  REF_KEY_RE, HOOK_TIMEOUT_DEFAULT_MS, HOOK_TIMEOUT_MIN_MS, HOOK_TIMEOUT_MAX_MS, HOOK_MAX_ARGS,
  END_EVENTS, HANDOFF_EVENTS, TOUCH_EVENTS, VIEW_MAX_EVENTS, CAPABILITIES_MAX, CAPABILITY_RE, HANDOFF_BRIEF_MAX,
  parseRefParam, keyMatches, hookConfig, endEvent, handoffEvent, reportedChanges, holds, mergeStates, foldItemStates, heldItems, heldText,
  inProgressOf, separateItems, inProgressText,
  eventRecord, cardPayload, workItemView, mergeViews, peerView, resumeText, machineCapabilities,
};
