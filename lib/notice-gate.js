'use strict';
// --- #1021 step 1: a notice that needs nothing never wakes a model -------------------------
//
// Three kinds of notice woke a long-lived session for nothing (measured 2026-12-30, one machine, 7 days):
//
//   waiting   Claude Code's own note `Agent "X" is waiting on its own background work`: 187 notes, 182 followed by
//             another one from the same agent (median 12 min). Its UserPromptSubmit hook reaches this server BEFORE the
//             model is called, and a `block` answer ends it there (probed on 2.1.358: no model call is made).
//   relays    a message typed again word for word, and one that only says who now leads and that nothing changes
//   cases     a supervisor case about a session whose own question already stands before the owner (193 of 206 ended
//             with nothing sent), a repeat of a case just closed, and a wait past its time whose work still runs
//
// THE RULE ERRS TOWARD DELIVERING. A notice is held only when its words are plainly one of these; a failure, a question,
// a result, an order, a long text or anything this file cannot read goes through. What a rule holds is always logged with
// its words (server.js, GET /api/notices/held), and none of it can be lost silently:
//   - a held relay rides along with the session's next turn (`riders`);
//   - an agent whose waiting note was held and that then stays silent for SILENT_MS is told after all (`silentAgents`);
//   - a held case is judged again at every scan, so it opens the moment its reason to be held is gone.
//
// Off switches, read live from config.json: `noticeGate: false`, or `noticeGate: {waiting, relays, cases}` each false.
//
// Pure: no I/O, no clock.

const { TASK_NOTIFICATION_OPEN, USER_KINDS, classifyUserTurn } = require('./user-turn');

const MIN = 60 * 1000;
const _isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** What is on. Absent = on; only an explicit `false` turns one off. */
function gateConfig(raw) {
  const c = _isObj(raw) ? raw : {};
  const on = raw !== false && c.enabled !== false;
  return { waiting: on && c.waiting !== false, relays: on && c.relays !== false, cases: on && c.cases !== false };
}

// Words that make a text more than a status line. One of them anywhere, and it is delivered.
const TROUBLE = /\?|\b(fail\w*|errors?|exceptions?|brok\w+|break\w*|crash\w*|stuck|hang\w*|hung|dead\w*|block(ed|er|ing)|reject\w*|refus\w*|wrong|missing|cannot|can't|could not|couldn't|unable|denied|time[sd]? out|timeout|conflicts?|unexpected\w*|regress\w*|problems?|warnings?|lost|delet\w*|stop(ped|s)?|abort\w*|kill\w*|cancel\w*|urgent|owner|approv\w*|permission|decid\w*|decision|question|need(s|ed)? (you|your|a|an|the)|went red|is red|are red|turned red|gone|down|never|instead|however)\b/i;
// A result, or a claim that something is finished: new, even when more is still running.
const RESULT = /\b(pass(es|ed)?|green|verdict|verified|confirmed|reproduced?|found|clean|match(es|ed)?|as expected|finished|completed?|done|fixed|merged|pushed|committed|published|released|results? (is|are|match\w*|show\w*)|\d+ (of|\/) \d+|\d+\/\d+)\b/i;
const FUTURE = /\b(when|until|as soon as)\b[^.;!]*/gi; // "I will report when it finished" claims nothing
// The rule ALLOWS, it does not search for bad words alone: every sentence must itself be one of these, whole from its start. A finding, a
// number of red tests or a request beside "still waiting" is a sentence of another kind, and the note is delivered.
const _THING = "(?:the|my|both|all|its|this|that|a|an|one|two|three|four|another)\\b[^,.;:]{0,90}?\\b";
const WAIT_SENTENCE = new RegExp(`^(?:(?:so|now|ok|and|meanwhile),? )?(?:(?:(?:i am|i'm|we are) )?(?:still |now |just |only )*(?:waiting|queued|running)\\b|${_THING}(?:is|are) (?:still |now |both |all )*(?:running|queued|waiting|going|in progress|building|in the queue)\\b|(?:i will|i'll|will) (?:continue|report|resume|carry on|wait|be notified|check back)\\b|(?:i will|i'll) [^,;:]{1,120}? (?:when|once|as soon as|until) |(?:then )?i (?:continue|report|resume) (?:when|once)\\b|it (?:resumes|continues|will continue|will resume)\\b|(?:nothing|no (?:result|news|output|change)s?) (?:new |more |else )?(?:to report|yet|so far)\\b)`, 'i');
// What may follow a comma beside one: when it reports, or a few words of a list. Anything longer may be a finding.
const SIDE_CLAUSE = /^(?:(?:and|then|so|but) )*(?:(?:when|once|as soon as|until) [^,]{1,90}|(?:the |then |my )?(?!it |i |this |that )(?![^,]*\b(?:is|are|was|were|has|have|had|off|no|not|\w+ed)\b)(?:[\w-]+ ?){1,3}[.;]?)$/i;
const ADDRESSED = /\b(you|your|yours|user|he|she|them|answer\w*|log ?in|sign|choos\w*|pick\w*|space|quota|lease expired)\b|\b\d+\s*(red|ok|failing|left over)\b|\b[45]\d\d\b(?! (tests|specs))/i;
const WAITING_MAX = 400;
const _sentences = (t) => t.split(/(?<=[.!;])\s+/).map((s) => s.trim()).filter(Boolean);

const _inner = (s, tag) => { const m = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(s); return m ? m[1].trim() : ''; };

/** Claude's note that a subagent stopped with work of its own still running, as `{taskId, agent, text}`; null for anything
 *  else, and for a prompt that carries more than that one note. */
function waitingNote(prompt) {
  const t = typeof prompt === 'string' ? prompt.trim() : '';
  if (!t.startsWith(TASK_NOTIFICATION_OPEN) || !t.endsWith('</task-notification>') || t.split(TASK_NOTIFICATION_OPEN).length !== 2) return null;
  const m = /^Agent "([\s\S]+)" is waiting on its own background work$/.exec(_inner(t, 'summary'));
  const taskId = _inner(t, 'task-id');
  return m && taskId ? { taskId, agent: m[1].slice(0, 120), text: _inner(t, 'result') } : null;
}

/** Any task notification's task id: the agent spoke again. */
function taskIdOf(prompt) {
  const t = typeof prompt === 'string' ? prompt.trim() : '';
  return t.startsWith(TASK_NOTIFICATION_OPEN) ? _inner(t, 'task-id') || null : null;
}

/** Is [text] nothing but "still waiting"? */
function onlyWaiting(text) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  if (!t || t.length > WAITING_MAX || TROUBLE.test(t) || ADDRESSED.test(t) || RESULT.test(t.replace(FUTURE, ' '))) return false;
  return _sentences(t).every((s) => s.split(/, /).every((c, i) => WAIT_SENTENCE.test(c) || (i > 0 && SIDE_CLAUSE.test(c))));
}

// --- messages from another session ---------------------------------------------------------
const NO_CHANGE = /\b(nothing (else )?changes|nothing (else )?(has )?changed|no change|(standing )?orders?( stay| are)? unchanged|(your )?standing orders and holds stay)\b/i;
const NEW_LEAD = /\b(new (\w+ )?lead|lead (has )?changed|(is|am) now (the|your|my)?\s*(\w+ )?(lead|manager)|lead handed (over|off)|took over from|hand-?off)\b/i;
// An order, or news beside the change of lead: it is delivered.
const ORDER = /\b(start(?! nothing| no )|resume|begin|go on|goes on|may go|carry on|continue|again|lift(ed|s)?|do not|don't|must|please|push|merge|land|fix|build|run|check|answer|confirm|resend|close|reply|update|point|tell|ask|first|wait|skip|pause|hold|use|leave|work on|switch|take|move|drop|keep|finish|review|test|deploy|restart|publish\w*|today|tomorrow|deadline|by \d)\b/i;
const SEND_TO_ME = /^(send|address)( me)?( your| all| the| any)?( reports?| questions?| results?)( only)?( to (me|it|that session|session \w+))?\.?$/i;
const RELAY_MAX = 400;
const SENTENCE_MAX = 120;
const TAIL_MAX = 30; // what may follow "nothing changes" in its own sentence: more than this is news of its own
/** A message that only says who leads now, and that nothing changes by it: every sentence is one of those two, or where reports go. */
function plainRelay(text) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  if (t.length > RELAY_MAX || !NO_CHANGE.test(t) || !NEW_LEAD.test(t) || TROUBLE.test(t) || ORDER.test(t)) return false;
  return _sentences(t).every((s) => {
    const m = NO_CHANGE.exec(s);
    if (m) return s.length - m.index - m[0].length <= TAIL_MAX && (m.index === 0 || m.index <= TAIL_MAX || NEW_LEAD.test(s.slice(0, m.index)));
    return s.length <= SENTENCE_MAX && (NEW_LEAD.test(s) || SEND_TO_ME.test(s));
  });
}

const sameWords = (text) => String(text || '').replace(/\s+/g, ' ').trim();
const REPEAT_MS = 30 * MIN;
const REPEAT_MIN_CHARS = 40; // "Tests green." twice can be about two things
/** Is [text] the very message this session last got from [from], minutes ago, which it has read (a turn began after it)? An order, a
 *  question, trouble and a few bare words are never a repeat: they are said again on purpose. [last]: `{words, from, at}`; any other
 *  prompt in between, and a cleared or compacted conversation, forgets it. */
function repeated(text, from, last, { turnAt, now }) {
  const words = sameWords(text);
  return Boolean(last && last.words === words && last.from === from && words.length >= REPEAT_MIN_CHARS && !ORDER.test(words) && !TROUBLE.test(words)
    && Number.isFinite(turnAt) && turnAt >= last.at && now - last.at >= 0 && now - last.at <= REPEAT_MS);
}

/** Why a message to a session is held, or null. */
function relayHeld(text, from, last, at) {
  if (repeated(text, from, last, at)) return 'repeat';
  return plainRelay(text) ? 'no-change' : null;
}

/** The message another session sent with Claude's own SendMessage, as `{from, text}`, else null. */
function peerMessage(prompt) {
  const c = classifyUserTurn(typeof prompt === 'string' ? prompt : '');
  return c.kind === USER_KINDS.TEAMMATE && c.body ? { from: c.from || 'another session', text: c.body } : null;
}

// --- supervisor cases ------------------------------------------------------------------------
const CASE_REPEAT_MS = 24 * 60 * MIN;
const OVERDUE_MS = 2 * 60 * MIN; // work still running this long past its own time is looked at all the same
const _words = (s) => new Set(String(s || '').toLowerCase().match(/[\p{L}\p{N}#]+/gu) || []);
const CLIPPED = 80; // lib/supervisor.js cuts a wait's words here: what follows is not known, so it may differ
/** The same matter in other words: the same numbers, and four words in five shared. */
function sameMatter(a, b) {
  const x = _words(a), y = _words(b);
  if (!x.size || !y.size || String(a).length >= CLIPPED || String(b).length >= CLIPPED) return false;
  const nums = (s) => [...s].filter((w) => /\d/.test(w)).sort().join(' ');
  if (nums(x) !== nums(y)) return false;
  const both = [...x].filter((w) => y.has(w)).length;
  return both / (x.size + y.size - both) >= 0.8;
}

/** Does the session itself show the owner what it asks? A wait with its options, or with the steps to do. */
function asksOnItsOwn(wait) {
  return Boolean(wait && wait.on === 'you' && ((_isObj(wait.ask) && Array.isArray(wait.ask.options) && wait.ask.options.filter(Boolean).length > 1) || wait.steps > 0));
}

/**
 * Why case candidate [k] (lib/supervisor-cases.js caseCandidates) is not opened now, or null. [node] is its session, [closed]
 * the cases the dispatcher closed with nothing sent `[{rule, sessionId, what, resolvedAt}]`. Only R3 and R4 are ever held: a session whose lead or agent is gone,
 * a hung turn and a failure that keeps coming back are always looked at.
 */
function caseHeld(k, node, { now, closed = [], minuteMs = MIN } = {}) {
  const w = node && node.wait;
  if (!k || !w) return null;
  if (k.rule === 'R4') {
    if (asksOnItsOwn(w)) return 'own-question';
    const again = closed.some((c) => c.rule === 'R4' && c.sessionId === k.id && now - c.resolvedAt <= CASE_REPEAT_MS && sameMatter(c.what, w.what));
    return again ? 'repeat' : null;
  }
  // Only a wait past its own time: R3's other case (one check-in answer over and over) is about no progress, and is never held.
  if (k.rule === 'R3' && node.liveWork && Number.isInteger(w.checkBy) && now > w.at + w.checkBy * minuteMs) {
    const due = w.at + w.checkBy * minuteMs;
    return now - due <= OVERDUE_MS * (minuteMs / MIN) ? 'work-runs' : null;
  }
  return null;
}

// --- what was held, until it is told or moot ---------------------------------------------------
const SILENT_MS = 2 * 60 * MIN; // 9 in 10 agents spoke again within 87 min
const KEEP_MS = 3 * 24 * 60 * MIN;
const RIDERS_MAX = 5;
const RIDER_CHARS = 400;
const LOG_CHARS = 600;

/** The stored state, re-read field by field. */
function cleanState(raw) {
  const s = _isObj(raw) ? raw : {};
  const list = (v, ok) => (Array.isArray(v) ? v.filter((x) => _isObj(x) && typeof x.id === 'string' && Number.isFinite(x.at) && ok(x)) : []);
  const last = {};
  const cases = Object.fromEntries(Object.entries(_isObj(s.cases) ? s.cases : {}).filter(([, at]) => Number.isFinite(at)));
  for (const [id, l] of Object.entries(_isObj(s.last) ? s.last : {})) if (_isObj(l) && typeof l.words === 'string' && Number.isFinite(l.at)) last[id] = { words: l.words, from: String(l.from || ''), at: l.at };
  return { riders: list(s.riders, (x) => typeof x.text === 'string'), waiting: list(s.waiting, (x) => typeof x.taskId === 'string'), last, cases };
}
const pruned = (s, now) => ({
  riders: s.riders.filter((r) => now - r.at < KEEP_MS), waiting: s.waiting.filter((w) => now - w.at < KEEP_MS),
  last: Object.fromEntries(Object.entries(s.last).filter(([, l]) => now - l.at < REPEAT_MS)),
  cases: Object.fromEntries(Object.entries(s.cases).filter(([, at]) => now - at < KEEP_MS)),
});

/** The riders of a session known by any of [ids] (its own, and those it replaced), as one note for its next turn. */
function takeRiders(state, ids) {
  const mine = state.riders.filter((r) => ids.includes(r.id));
  if (!mine.length) return { note: null, state };
  const now = mine.slice(0, RIDERS_MAX);
  const note = ['[web-terminal: kept for this turn because it asked nothing of you]', ...now.map((r) => `- from ${r.from}: ${r.text}`)].join('\n');
  return { note, state: { ...state, riders: state.riders.filter((r) => !now.includes(r)) } };
}

/** The agents whose waiting note was held and that have said nothing for SILENT_MS. */
const silentAgents = (state, now, ms = SILENT_MS) => state.waiting.filter((w) => now - w.at >= ms);
/** What the session is then told. */
const _typable = (s, bytes) => {
  let out = '';
  for (const ch of String(s || '').replace(/[\p{C}\s]+/gu, ' ').replace(/[`$"\\]/g, '').trim()) { if (Buffer.byteLength(out + ch) > bytes) break; out += ch; }
  return out;
};
const silentText = (w, now) => `A notice was held back: subagent "${_typable(w.agent, 80)}" said ${Math.round((now - w.at) / MIN)} min ago that it waits on its own background work${w.text ? ` ("${_typable(w.text, 160)}")` : ''}, and has not reported since. Look whether it still runs.`;

module.exports = {
  gateConfig, waitingNote, taskIdOf, onlyWaiting, plainRelay, repeated, relayHeld, peerMessage, sameWords, sameMatter, asksOnItsOwn, caseHeld,
  cleanState, pruned, takeRiders, silentAgents, silentText, SILENT_MS, OVERDUE_MS, REPEAT_MS, RIDER_CHARS, LOG_CHARS,
};
