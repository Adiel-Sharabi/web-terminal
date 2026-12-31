'use strict';
// --- Usage freeze: this machine stops spending, at once, and says so ---------------------
//
// 2026-12-07 on ShoshanaNew a detached pre-PR review script started ~189 `claude -p` Opus
// calls in 40 minutes; the usage monitor (then every 30 min) alerted after it was over. The
// owner's rule: "if usage starts to rise in an unusual way we need to pause and then take
// action" - act first, then tell.
//
// THE CONTRACT (owned by claude-memory docs/global-reference.md, "Usage freeze"):
//   %USERPROFILE%\.claude\usage-freeze.json PRESENT = this machine is frozen.
//   Fields: since (ISO), reason, by, windowM, top. Present but UNREADABLE = frozen.
//   Removed only by resume (usage-monitor.js resume, wt-freeze.js resume).
// The file is the ONE record: the usage monitor writes it (web-terminal may be down), this
// server and the worker read it, every script that spends (am8 pre-PR review, bug-hunter)
// honours it. So a freeze never clears at a restart - nothing but resume deletes the file.
//
// While frozen, web-terminal (server.js does the I/O; this file owns the rules and is pure
// except for the file read and write at the bottom):
//   - refuses new sessions (unless "force": a person taking action);
//   - types ONE short prompt into each agent session that existed when it saw the freeze -
//     into a working one too, where Claude queues it for the next step: that is the session
//     that spends, and "finish the current step" is what it is asked;
//   - types nothing that restarts spending: no check-in, no auto hand-off, no gated prompt
//     (server), no auto-resume `continue`, no API-error continue or compact replay (worker);
//   - starts no model run of its own (lib/model-cli.js: check-in pre-check, inbox summary,
//     Mission Control Analyst, weekly retrospective);
//   - on resume, tells the sessions it told that the freeze is lifted.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { USAGE_FREEZE_PROMPT_TAG: TAG } = require('./user-turn');
const { promptBlock } = require('./maintenance');
const { isService } = require('./service-session'); // #770
/** #1043 - `by` of the freeze a machine writes at a reserve account's stop point (lib/account-stop.js). */
const STOP_BY = 'account-stop';

/** Where the freeze file lives. `WT_USAGE_FREEZE_FILE` redirects it (the suite and the rig do). A test
 *  process that forgot to redirect never reaches the real one: a freeze there would freeze the machine. */
function freezeFile(env = process.env) {
  if (env.WT_USAGE_FREEZE_FILE) return env.WT_USAGE_FREEZE_FILE;
  if (env.WT_TEST) return path.join(os.tmpdir(), 'wt-test-unredirected-usage-freeze.json');
  return path.join(os.homedir(), '.claude', 'usage-freeze.json');
}

const CONTROLS = /[\u0000-\u001f\u007f-\u009f]/g;
const clip = (s, n) => {
  const t = typeof s === 'string' ? s.replace(CONTROLS, ' ').trim() : '';
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/// The freeze as read from the file's text: null when there is no file. Anything present
/// that does not parse into an object is FROZEN (`unreadable: true`): the contract fails
/// closed, since a half-written or hand-mangled file still means somebody froze this machine.
function parseFreeze(text) {
  let j = null;
  try { j = JSON.parse(text); } catch { j = null; }
  if (!j || typeof j !== 'object' || Array.isArray(j)) {
    return { since: null, reason: 'the freeze file could not be read', by: null, windowM: null, top: [], unreadable: true };
  }
  const top = (Array.isArray(j.top) ? j.top : []).slice(0, 5).map((t) => ({
    id: clip(t && t.id, 12) || null, M: num(t && t.M), cls: clip(t && t.cls, 20) || null,
  }));
  return {
    since: clip(j.since, 40) || null,
    reason: clip(j.reason, 200) || 'usage freeze',
    by: clip(j.by, 60) || null,
    windowM: num(j.windowM),
    top,
    unreadable: false,
  };
}

/// Read the freeze file: null = not frozen. ENOENT is the only "not frozen"; any other read
/// error (a lock, a permission) is frozen and unreadable.
function readFreeze(file = freezeFile()) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) {
    if (e && e.code === 'ENOENT') return null;
    return { since: null, reason: 'the freeze file could not be read', by: null, windowM: null, top: [], unreadable: true };
  }
  return parseFreeze(text);
}

const isFrozen = (file = freezeFile()) => readFreeze(file) !== null;

/// The record a freeze writes (the contract's fields).
function freezeRecord({ reason, by, windowM = null, top = [], now = Date.now() }) {
  return { since: new Date(now).toISOString(), reason: clip(reason, 200) || 'usage freeze', by: clip(by, 60) || 'web-terminal', windowM: num(windowM), top: Array.isArray(top) ? top.slice(0, 5) : [] };
}

/// Write the freeze file unless one is already there (a freeze is never overwritten: its
/// `since` is what the server keys its told-list on). Returns true when this call froze.
/// Atomic and exclusive: the whole record is written to a temp file and LINKED into place, so a reader
/// never sees a half-written freeze, and an existing one is never replaced.
function writeFreeze(record, file = freezeFile()) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(record, null, 2));
  try {
    fs.linkSync(tmp, file);
    return true;
  } catch (e) {
    if (e && e.code === 'EEXIST') return false;
    throw e;
  } finally { try { fs.unlinkSync(tmp); } catch { /* gone */ } }
}

/// Remove the freeze file (resume). Returns true when there was one.
function removeFreeze(file = freezeFile()) {
  try { fs.unlinkSync(file); return true; } catch (e) {
    if (e && e.code === 'ENOENT') return false;
    throw e;
  }
}

// ---- the prompts ------------------------------------------------------------------------
// Each stays far under Claude's 512-BYTE bracketing threshold (#213) and shell-inert (no backtick, no $:
// typed into a shell by mistake it must run nothing). No "restart" wording: the restart hold's prompt
// made sessions say "I agreed to the restart". The wording differs by what the session was doing: a
// WORKING one finishes its step; an IDLE one is told to start nothing (a "finish your step" there reads
// as "continue", the very write the worker's gate blocks). Lifting is never the agent's to do.
function freezePrompt({ working = false, script = 'wt-freeze.js', by = null } = {}) {
  const run = `node "${String(script).replace(/\\/g, '/')}"`;
  // #1043 - an account's stop point, not a burst: its own reason, and the one command that lifts this stop and no other.
  if (by === STOP_BY) {
    const step = working ? 'Finish only the step you are on, start no new subagents, sessions, reviews or claude -p runs, then stop and wait.' : 'Start no work: answer in one line and wait.';
    return `${TAG} The Claude account on this machine reached its stop point. ${step} Only if the owner tells you here to go on, run ${run} resume --stop-only`;
  }
  const head = `${TAG} Usage freeze on this machine: spending rose unusually and is paused. `;
  const tail = 'Lifting it is for the owner to decide; never lift it yourself.';
  if (working) return `${head}Finish only the step you are on, start no new subagents, sessions, reviews or claude -p runs, then stop and wait. ${tail}`;
  return `${head}Start no work now: answer in one line and wait. If something wakes you while it is on, run ${run} status before doing anything. ${tail}`;
}
/// Only to the sessions that were WORKING when told (an idle one has nothing to carry on with).
function liftedPrompt() {
  return `${TAG} The usage freeze on this machine is lifted. Carry on with the step you were stopped at.`;
}

// ---- who is told, and when --------------------------------------------------------------
const MAX_TRIES = 3;

/// May the freeze prompt be typed into [row] now? An agent that can take text: idle at its
/// composer, or WORKING (Claude queues it for its next step - the session that spends is
/// the one to reach). Never into a permission/question selector, a menu, a startup prompt
/// (the text would ANSWER it), a booting agent (#147) or a /compact (#129).
/// The restart hold's rule (lib/maintenance.js promptBlock) with ONE difference - a working agent may
/// be told - plus what a freeze must not wake: a capped session (the worker's auto-resume owns its next
/// prompt) and a turn an API error cut (any text there reads as "continue").
function tellBlock(row) {
  // #770: a running service session keeps running - the notice is never typed into it (the worker's own continue gate is untouched).
  if (isService(row)) return 'service';
  if (row && row.agentGone) return 'agent-gone'; // #470 - a shell is left: the text would run as a command
  if (row && (row.capBlocked || row.limitPromptAt)) return 'capped';
  if (row && row.apiError) return 'api-error';
  // Read a working row as idle: promptBlock stops at 'not-idle' before its other checks, and a
  // working agent in a menu, a startup prompt or a compact must stay untold like an idle one.
  return promptBlock(row && row.status === 'working' ? { ...row, status: 'idle' } : row);
}

/// The server's state for a freeze it saw: keyed by the file's `since`, the agent sessions
/// that existed then (a session made later with "force" is a person's own and is not told).
function startState(freeze, sessions, now) {
  const told = {};
  for (const s of Array.isArray(sessions) ? sessions : []) {
    if (s && typeof s.id === 'string' && s.agent && !isService(s)) told[s.id] = { toldAt: null, tries: 0 }; // #770: a service is not told
  }
  return { since: freeze ? freeze.since : null, seenAt: now, sessions: told };
}

/// Is [state] the state for [freeze]? An unreadable file has no `since`: whatever state the server
/// already holds stays (it never re-tells everyone because the file got mangled), and a state made
/// from such a read (since null) is the same freeze once the file reads whole.
function sameFreeze(state, freeze) {
  if (!state || !freeze) return false;
  return freeze.unreadable || state.since === null || state.since === freeze.since;
}

function shouldTell(entry, row, freeze = null) {
  // #1043 - telling an idle session costs a turn on the very account the stop protects: told only once it works.
  if (freeze && freeze.by === STOP_BY && !(row && row.status === 'working')) return false;
  return !!entry && !entry.toldAt && (entry.tries || 0) < MAX_TRIES && tellBlock(row) === null;
}

const withEntry = (state, id, patch) => ({ ...state, sessions: { ...state.sessions, [id]: { ...state.sessions[id], ...patch } } });

/// The notice was typed into a session that was [status] ('idle' | 'working').
function noteTold(state, id, now, status = null) {
  const e = state && state.sessions && state.sessions[id];
  return e ? withEntry(state, id, { toldAt: now, toldStatus: status, deliveredAt: null, tries: (e.tries || 0) + 1 }) : state;
}

/// The agent's own UserPromptSubmit carried the notice: it landed (a later unconfirmed submit is the
/// person's, never this one's). Subagent events (agent_id) are ignored.
function noteHook(state, id, event, body, now) {
  const e = state && state.sessions && state.sessions[id];
  if (!e || !e.toldAt || e.deliveredAt || event !== 'UserPromptSubmit' || (body && body.agent_id)) return state;
  const p = body && typeof body.prompt === 'string' ? body.prompt.trimStart() : '';
  return p.startsWith(TAG) ? withEntry(state, id, { deliveredAt: now }) : state;
}

/// The worker says a submit was not taken (#179): type the notice again (MAX_TRIES in all) - but only
/// when the report can be about it: not after it was delivered, and not for a submit older than it.
function noteUnconfirmed(state, id, at = null) {
  const e = state && state.sessions && state.sessions[id];
  if (!e || !e.toldAt || e.deliveredAt) return state;
  if (Number.isFinite(at) && at < e.toldAt) return state;
  return withEntry(state, id, { toldAt: null });
}

/// Sessions closed since the freeze leave the list (they would read as "still to tell" forever).
function dropGone(state, liveIds) {
  if (!state) return state;
  const live = new Set(liveIds);
  const gone = Object.keys(state.sessions).filter((id) => !live.has(id));
  if (!gone.length) return state;
  const sessions = { ...state.sessions };
  for (const id of gone) delete sessions[id];
  return { ...state, sessions };
}

/// Resume: the sessions that were told while WORKING get the "lifted" notice.
function liftedList(state, now) {
  const ids = Object.entries((state && state.sessions) || {}).filter(([, e]) => e.toldAt && e.toldStatus === 'working').map(([id]) => id);
  return ids.length ? { since: now, pending: ids } : null;
}

/// The refusal a creating route answers with while frozen, or null.
function refusal(freeze) {
  if (!freeze) return null;
  return {
    error: `Usage freeze on this machine (${freeze.reason}): new sessions are refused until it is resumed (wt-freeze.js resume). Pass "force": true to start one anyway.`,
    usageFreeze: { since: freeze.since, reason: freeze.reason },
  };
}

/// The wire shape (GET /api/usage-freeze, /api/version): null when not frozen.
function publicFreeze(freeze, state) {
  if (!freeze) return null;
  const entries = Object.values((state && state.sessions) || {});
  return {
    since: freeze.since, reason: freeze.reason, by: freeze.by, windowM: freeze.windowM, top: freeze.top,
    unreadable: freeze.unreadable === true,
    told: entries.filter((e) => e.toldAt).length,
    pending: entries.filter((e) => !e.toldAt && (e.tries || 0) < MAX_TRIES).length,
  };
}

module.exports = {
  MAX_TRIES, freezeFile, parseFreeze, readFreeze, isFrozen, freezeRecord, writeFreeze, removeFreeze,
  freezePrompt, liftedPrompt, tellBlock, startState, sameFreeze, shouldTell, noteTold, noteUnconfirmed,
  liftedList, refusal, publicFreeze, noteHook, dropGone, STOP_BY,
};
