'use strict';
// #739 - a start REQUEST: Start work (lib/mc-start.js, POST /api/mc/start) that waits for the
// owner. POST /api/mc/start-request files it as the supervisor's `start` card on the authority;
// only the owner's Approve on that card (POST /api/supervisor/cards/:id) runs Start work, once.
// The caller's own word that the owner agreed counts for nothing: the server starts on Approve
// only, and never on the credential that asked. docs/mission-control.md "Start requests".
//
// Pure: the server passes the cards, the clock and the caller's identity.
const crypto = require('crypto');
const { safeText } = require('./mc-start');
const { hides } = require('./visible-text');
const { isAlone } = require('./mc-no-approve');

/** A request the owner does not answer in this long can no longer be approved. WT_START_REQUEST_TTL_MS
 *  is the test rig's way to age one (never below a second). */
const TTL_MS = (() => { const t = Number(process.env.WT_START_REQUEST_TTL_MS); return Number.isFinite(t) && t >= 1000 ? t : 60 * 60 * 1000; })();
/** At most this many requests wait at once, and this many are filed in an hour. */
const PENDING_MAX = 3;
const PER_HOUR_MAX = 10;
/** The card classes that are a REQUEST of an agent to the owner: only the owner's Approve acts on one, never the
 *  credential that asked, and it expires (TTL_MS). ONE table, ONE gate (requestRefusal below), so a class added here
 *  gets both checks; tests/mc-request-gate.spec.js walks every entry. Per class:
 *    noun, pending, perHour   its own allowance (rateRefusal); perHourAlone: of those that go with no Approve (#763), counted apart
 *    word, key, nothing       how a refusal reads: "This <word> request expired, so <nothing>." under answer key <key>
 *    unless                   the end of the card's `why`
 *    ask                      the class in one word, for a phone push (lib/fcm.js) and the app
 *    decisions, refusal       what its card takes, and what a decision it does not take is answered (decisionRefusal)
 *  `message`: lib/mc-message-request.js (#756). `close-request`: lib/mc-close-request.js (#771). `ado-change`: lib/mc-ado-request.js (#777). `restart-request`: lib/mc-restart-request.js (#763); the supervisor's own R5
 *  card (cls `close`, #469) is NOT a request: it has no asker, and the owner's Approve on it never expires. */
const REQUEST_CLASSES = Object.freeze({
  start: Object.freeze({ ask: 'start', noun: 'start requests', pending: PENDING_MAX, perHour: PER_HOUR_MAX, perHourAlone: 20,
    word: 'start', key: 'started', nothing: 'nothing was started', unless: 'Nothing starts unless you approve.',
    decisions: Object.freeze(['approve', 'later', 'dismiss']),
    refusal: Object.freeze({ error: 'a start request is approved, put off or dismissed', reason: 'A start request can only be approved, put off or dismissed.' }) }),
  message: Object.freeze({ ask: 'message', noun: 'message requests', pending: 5, perHour: 30, perHourAlone: 90,
    word: 'message', key: 'delivered', nothing: 'nothing was sent', unless: 'Nothing is sent unless you approve.',
    decisions: Object.freeze(['approve', 'send', 'later', 'dismiss']),
    refusal: Object.freeze({ error: 'a message request is approved, edited, put off or dismissed', reason: 'A message request can be approved, sent in your own words, put off or dismissed.' }) }),
  'close-request': Object.freeze({ ask: 'close', noun: 'close requests', pending: 5, perHour: 20, perHourAlone: 40,
    word: 'close', key: 'closed', nothing: 'nothing was closed', unless: 'Nothing is closed unless you approve.',
    decisions: Object.freeze(['approve', 'later', 'dismiss']),
    refusal: Object.freeze({ error: 'a close request is approved, put off or dismissed', reason: 'A close request can only be approved, put off or dismissed.' }) }),
  'ado-change': Object.freeze({ ask: 'devops', noun: 'Azure DevOps requests', pending: 5, perHour: 20,
    word: 'Azure DevOps change', key: 'applied', nothing: 'nothing was changed in Azure DevOps', unless: 'Nothing changes in Azure DevOps unless you approve.',
    decisions: Object.freeze(['approve', 'later', 'dismiss']),
    refusal: Object.freeze({ error: 'an Azure DevOps request is approved, put off or dismissed', reason: 'An Azure DevOps request can only be approved, put off or dismissed.' }) }),
  'restart-request': Object.freeze({ ask: 'restart', noun: 'restart requests', pending: 6, perHour: 20, perHourAlone: 20,
    word: 'restart', key: 'restarted', nothing: 'nothing was restarted', unless: 'Nothing restarts unless you approve.',
    decisions: Object.freeze(['approve', 'later', 'dismiss']),
    refusal: Object.freeze({ error: 'a restart request is approved, put off or dismissed', reason: 'A restart request can only be approved, put off or dismissed.' }) }),
});
const isRequest = (k) => Boolean(k && Object.prototype.hasOwnProperty.call(REQUEST_CLASSES, k.cls));
const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The longest task. A short, plain one rides in the launch command; any other is typed by the server as the new
 *  session's first prompt (lib/first-prompt.js, 8000 characters with the words Start work puts before it). Bounded too
 *  by the route's 16 kB body: 5000 characters of any script fit it. */
const TASK_MAX = 5000;
/** How much of the task a line may quote (the push, the card's one-line text, a card already decided). */
const TASK_LINE = 200;
/** A task keeps its line breaks and tabs (the card shows them; typing makes each a space). Any other control character is refused. */
const TASK_CONTROL_RE = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/;
/** No `subjects`: a work item's tracker title would ride into the new session's first prompt, and the
 *  card could not show it (anyone can write a title on a public tracker). The task is the whole prompt. */
const KEYS = Object.freeze(['project', 'server', 'task', 'model', 'name', 'favorite', 'noItem', 'from']);

/** `from`, the session that asks, read off request body [b] for every request class: `{from}` (lowercased; null when a
 *  [scoped] credential left it out) or `{error}`. `from` is the caller's own word, so it is a name for the card and no
 *  proof of anything. A full bearer or a cookie must send it (#739, #756); a scoped credential (#769) may leave it out
 *  (#771: a bridge with no asking session), and then the card names the credential alone. */
function parseFrom(b, scoped = false) {
  if (scoped && b.from === undefined) return { from: null };
  if (typeof b.from !== 'string' || !SESSION_ID_RE.test(b.from)) {
    return { error: scoped ? 'from must be the id of the session that asks, or left out' : 'from is required: the id of the session that asks' };
  }
  return { from: b.from.toLowerCase() };
}

/** The request body: `{project, server, task, model, name, favorite, noItem, from}`, nothing else. `model` may be left out: Start work's own command then decides. `from` is the asking session (its
 *  card hangs on it; see parseFrom for when it may be left out). Returns `{value: {start, from}}` or `{error}`;
 *  `start` is the body POST /api/mc/start takes, which the server then checks as Start work does. */
function parseRequest(body, { scoped = false } = {}) {
  const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const extra = Object.keys(b).filter((k) => !KEYS.includes(k));
  if (extra.length) return { error: `unknown field ${JSON.stringify(extra[0].slice(0, 30))}: a start request takes ${KEYS.join(', ')}` };
  const f = parseFrom(b, scoped);
  if (f.error) return { error: f.error };
  if (typeof b.task !== 'string' || !b.task.trim()) return { error: 'task is required: what the new session should do, in words' };
  const task = b.task.replace(/\r\n?/g, '\n').trim();
  if (task.length > TASK_MAX) return { error: `task must be at most ${TASK_MAX} characters` };
  // What the owner reads is what runs: nothing in it may be invisible on the card.
  if (TASK_CONTROL_RE.test(task) || hides(task)) return { error: 'task must not hold control, hidden or direction-changing characters' };
  if (typeof b.name === 'string' && (/[\x00-\x1f\x7f-\x9f]/.test(b.name) || hides(b.name))) return { error: 'name must be one line, with no hidden characters' };
  const start = { project: b.project, server: b.server, brief: task, paste: false, typed: true };
  for (const k of ['model', 'name', 'favorite', 'noItem']) if (b[k] !== undefined) start[k] = b[k];
  return { value: { start, from: f.from } };
}

/** Why a new request of class [cls] is refused now ([cards] the supervisor's card store), or null. [alone] (#763): it goes with no Approve.
 *  Those are counted apart, both ways: they fill no screen of the owner's, and what waits for the owner must not stop them. */
function rateRefusal(cards, now, cls = 'start', alone = false) {
  const max = REQUEST_CLASSES[cls];
  const mine = Object.values(cards || {}).filter((k) => k && k.cls === cls && Boolean(k.withoutApprove || isAlone(k)) === alone);
  const pending = mine.filter((k) => !k.decision && !k.sending && !(alone && k.closing) && !expired(k, now)).length;
  if (pending >= max.pending) return alone ? `${pending} ${max.noun} are being carried out: wait for one to finish` : `${pending} ${max.noun} already wait for the owner: wait for an answer first`;
  // #777: a `recard` is the owner's own change shown again after the item moved, never the asker's new request.
  const lastHour = mine.filter((k) => !k.recard && Number.isFinite(k.at) && now - k.at < 60 * 60 * 1000).length;
  if (lastHour >= (alone ? max.perHourAlone : max.perHour)) return `${lastHour} ${max.noun} in the last hour: try again later`;
  return null;
}

/** Until when request card [k] can be approved: an hour from its filing, or from the moment an approved close came back
 *  with what is left (#763 `stopped`). Null while an approved close or message is under way (it was approved in time), or undated. */
function expiresAt(k) {
  const from = k && k.stopped && Number.isFinite(k.stopped.at) ? k.stopped.at : k && k.at;
  return k && !k.closing && !k.sending && Number.isFinite(from) ? from + TTL_MS : null;
}

/** Whether request card [k] can no longer be approved. */
function expired(k, now) {
  const until = isRequest(k) ? expiresAt(k) : null;
  return until !== null && now >= until;
}

/** Who asked, as stored on the card: a one-way key of the caller's identity (never the token). */
function askerKey(identity) {
  if (typeof identity !== 'string' || !identity) return null;
  return crypto.createHash('sha256').update(identity).digest('hex').slice(0, 16);
}

/** A request card's `why`: who asked, for request class [cls]. [asker] is the asking session's row, or null when a
 *  credential asked with no session (#771); [label] is the credential that filed it. `from` is the caller's own word,
 *  so the card also names the credential. The label is the owner's own, but cut and one-lined all the same. [alone] (#763): it
 *  goes with no Approve (lib/mc-no-approve.js), and the card says so in place of "unless you approve". */
function askedWhy(cls, asker, label = null, alone = false) {
  const unless = alone ? 'You let these go without your Approve.' : REQUEST_CLASSES[cls].unless;
  const cred = label ? safeText(label, 40) : '';
  if (!asker) return `Asked by ${cred ? `credential "${cred}"` : 'an unnamed credential'}. ${unless}`;
  return `Asked by "${safeText(asker.name || asker.id.slice(0, 8), 60)}"${cred ? ` (filed with credential "${cred}")` : ''}. ${unless}`;
}

/** Who asked, as the card shows it (#763): `{name, duet}`. [asker] and [label] as [askedWhy]. `duet` is read off the
 *  CREDENTIAL (the bridge's own token, lib/duet-bridge.js TOKEN_LABEL), never off `from`, which is the caller's own word. */
function askerOf(asker, label = null) {
  const cred = label ? safeText(label, 40) : '';
  return { name: (asker ? safeText(asker.name || asker.id.slice(0, 8), 60) : cred) || null, duet: /(^|:)duet-bridge$/.test(cred) };
}

/** Request card [k] as the owner reads it first (#763): who asks for what, on which machine and project, and until when.
 *  [does] is what Approve does, in full (lib/supervisor-cases.js cardDoes). Null for a card that is no request.
 *    title    one sentence; `facts` its details, whole; `note` what else Approve means
 *    decisions  what the card takes: the app offers nothing else
 *    state, said  a message: `sending` (approved, waiting for its session) or `unsent` (it came back, and [said] is why);
 *               a close: `closing` (approved, under way) or `stopped` (approved, and [said] is what is left);
 *               `anyway` is then what an Approve that closes all the same must name (the reason the owner read) */
function requestView(k, does) {
  if (!isRequest(k)) return null;
  const c = REQUEST_CLASSES[k.cls];
  const by = k.asker || {};
  const who = by.duet ? 'Claude from Duet' : by.name ? `"${by.name}"` : 'An agent';
  const target = safeText(k.name || String(k.sessionId || '').slice(0, 8), 60);
  const st = k.start || {};
  const said = {
    start: () => ({ title: 'to start a new session', facts: [['Machine', st.server], ['Project', st.projectName], ['Model', st.model], ['Name', st.name], ['Favorite', st.favorite && 'Yes'], ['Work item', st.noItem && 'It is not told to find or open one'], ['Task', st.task]],
      note: `It starts with ${st.command || 'the Start work command'}, with no approval per command.${/\n/.test(st.task || '') ? ' The task is given as one line: each line break becomes a space.' : ''}` }),
    message: () => ({ title: `to send a message to "${target}"`, facts: [['Machine', k.server], ['Message', messageWords(k)]], note: 'The session then acts on it.' }),
    'close-request': () => ({ title: `to close "${target}"`, facts: [['Machine', k.server]], note: does }),
    'ado-change': () => ({ title: 'to change Azure DevOps', facts: [], note: does }),
    'restart-request': () => ({ title: 'to restart a server, with its sessions kept running', facts: [['Machine', k.server]], note: does }),
  }[k.cls]();
  return {
    ask: c.ask, title: `${who} asks ${said.title}`, note: said.note, decisions: k.closing || k.sending ? ['dismiss'] : c.decisions,
    facts: said.facts.filter(([, v]) => v).map(([label, value]) => ({ label, value: String(value) })),
    expiresAt: expiresAt(k),
    later: LATER_MS / 60000, // #829: the minutes Later puts it off; a server that says none would hide it past its expiry
    ...(k.closing ? { state: 'closing', said: `${isAlone(k) ? 'No Approve needed, as you set it.' : 'Approved.'} ${closingText(k)}` } : {}),
    ...(k.sending ? { state: 'sending', said: sendingText(k) } : {}),
    // A message that came back reads `unsent`, never `stopped`: the words an app hangs on that one are a close's.
    ...(k.stopped ? { state: k.cls === 'message' ? 'unsent' : 'stopped', said: k.stopped.said, anyway: k.stopped.anyway ? k.stopped.at : null } : {}),
  };
}

/** What approved close card [k] still waits for. */
const closingText = (k) => (k.closingAnyway ? 'It closes by itself as soon as its machine can.' : 'It closes by itself once it confirms that nothing is left open.');

/** The words Approve on message card [k] types: the asker's, or the owner's own once they put them in their place. */
const messageWords = (k) => k.words || k.text;
/** What an approved message still waits for, by refusal code (lib/safe-prompt.js promptRefusal, or the last scan). */
const WAITS_FOR = Object.freeze({
  'not-idle': 'it is working', compacting: 'it is working', 'in-flight': 'it is working', 'check-in': 'it is working', busy: 'it is working',
  waiting: 'it has a question open for you: answer it first', 'blocked-prompt': 'its screen waits for an answer from you', menu: 'a menu is open on its screen',
  draft: 'there is unsent text in its box: send it or clear it', typing: 'someone is typing in it', 'not-ready': 'its agent is still starting',
  capped: 'it is stopped at its usage limit', 'api-error': 'it is recovering from an API error', 'usage-freeze': 'its machine is stopped for unusual usage',
  'restart-hold': 'a server restart is waiting on the sessions', handoff: 'it is handing off to a new session',
  unreachable: 'its machine does not answer', 'worker-unavailable': 'its machine does not answer', 'not-in-scan': 'its machine does not answer',
});
/** The state of approved message card [k] (`k.sending`), as its owner reads it. */
function sendingText(k) {
  const why = WAITS_FOR[(k.sending || {}).why];
  return `${isAlone(k) ? 'No Approve needed, as you set it.' : 'Approved.'} It is sent by itself as soon as the session can take it${why ? `. Now ${why}` : ''}.`;
}

/** [task] on one line, cut to [max] and saying so: for a line that points at the card, never for the card's own words. */
function taskLine(task, max = TASK_LINE) {
  const t = Array.from(String(task || '').replace(/\s+/g, ' ').trim());
  return t.length > max ? `${t.slice(0, max).join('').trimEnd()}... (${t.length} characters in all)` : t.join('');
}

/** The card's own fields for checked request [start] (`checked`: Start work's check answer, which
 *  names the project and the machine) asked by session [n] (null: none) with credential [label]: `{text, why, asker, start}`. */
function cardOf(start, checked, n, label = null, alone = false) {
  // The whole task: the brief Approve runs is this text, so the owner reads all of what will run (never a cut of it).
  // It is on the card once (`start.task`: requestView, cardDoes); `text`, which lists and logs repeat, is one line of it.
  const task = start.brief;
  const where = `${checked.server} in ${checked.projectName}`;
  return {
    text: `Start a session on ${where}: ${taskLine(task)}`,
    why: askedWhy('start', n, label, alone),
    asker: askerOf(n, label),
    start: { body: start, project: checked.project, projectName: checked.projectName, server: checked.server, task, ...Object.fromEntries(['model', 'name', 'favorite', 'noItem'].filter((k) => start[k]).map((k) => [k, start[k]])), command: checked.command },
  };
}

/** A peer was asked to ACT (start a session, type a prompt) and did not say it had: could it have, anyway?
 *  [err] is what clusterFetch threw, [status] what the peer answered. A connection that was refused never
 *  reached it, and a plain refusal (a 4xx, its restart hold 503) did nothing. A timeout or a cut connection,
 *  a server error, or a success that does not say it did may have: the caller then records `uncertain`
 *  (a second Approve must never act a second time). What cannot be read counts as "may have". */
const NOT_SENT_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH']);
function peerMayHaveActed({ err = null, status = null } = {}) {
  if (err) return !NOT_SENT_CODES.has(err.code);
  if (!Number.isInteger(status)) return true;
  if (status === 503) return false;
  return status < 300 || status >= 500;
}

/** Whether the caller with identity key [me] may approve a request that [askedBy] filed: both known, and not the same
 *  (the credential that asked never approves; an unknown one on either side is no proof it is the owner). */
function canApprove(askedBy, me) {
  return Boolean(askedBy && me && askedBy !== me);
}

/** THE request gate (#771): whether decision [decision] by the caller with identity key [me] on request card [card] is
 *  refused now, at [now]. Only an approve (or `send`: the owner's own words typed in its place) acts on a request, so
 *  only those are gated; every other decision, and a card that is no request, answers null. A refusal is
 *  `{status, json}` (the answer, keyed by the class's own `key`), with `retire` when the card can never apply again.
 *  Order: expired first (the clock is no one's opinion), then the asker (unknown on either side is no proof of the
 *  owner). The route calls this ONCE, before any class's own work: no class keeps a copy. */
function requestRefusal({ card, me, now, decision }) {
  if (!isRequest(card) || (decision !== 'approve' && decision !== 'send')) return null;
  const c = REQUEST_CLASSES[card.cls];
  if (expired(card, now)) {
    return { status: 409, retire: 'expired',
      json: { [c.key]: false, refused: 'expired', reason: `This ${c.word} request expired, so ${c.nothing}. Ask again.`, retired: true } };
  }
  if (!canApprove(card.askedBy, me)) {
    return { status: 403, json: { [c.key]: false, refused: 'asker', reason: `The caller that asked for this ${c.word} cannot approve it. Approve it in the app.` } };
  }
  return null;
}

/** A decision that request class of [card] does not take (`send` or `tell` where its table does not list it), as
 *  `{status: 400, json}`; null when the class takes it, or [card] is no request. Unknown decisions are the route's. */
function decisionRefusal(card, decision) {
  if (!isRequest(card) || (decision !== 'send' && decision !== 'tell')) return null;
  const c = REQUEST_CLASSES[card.cls];
  return c.decisions.includes(decision) ? null : { status: 400, json: { ...c.refusal } };
}

/** What GET /api/mc/start-request/:id answers for start card [k] at [now]. [acting]: an Approve is being carried
 *  out right now, so it is not expired whatever the clock says. */
function statusOf(k, now, acting = false) {
  const base = { id: k.id, server: k.start ? k.start.server : null, project: k.start ? k.start.project : null };
  if (!k.decision) {
    if (!acting && expired(k, now)) return { ...base, status: 'expired' };
    return { ...base, status: 'pending', expiresAt: expiresAt(k), ...(isAlone(k) ? { withoutApprove: true } : {}), ...(k.laterUntil ? { laterUntil: k.laterUntil } : {}) };
  }
  if (k.withoutApprove) base.withoutApprove = true; // #763 - no Approve was pressed on it
  // 'uncertain': Approve ran but the machine did not answer, so the session may exist (never "nothing started").
  if (k.decision === 'approve' && k.outcome === 'uncertain') return { ...base, status: 'uncertain' };
  // `untyped`: it started on a server too old to type its long task, so it sits there with none.
  if (k.decision === 'approve') return { ...base, status: 'started', session: k.started || null, ...(k.outcome === 'untyped' ? { untyped: true } : {}) };
  if (k.decision === 'retire') return { ...base, status: k.outcome === 'expired' ? 'expired' : 'withdrawn', reason: k.outcome || null, ...(k.note ? { said: k.note } : {}) };
  return { ...base, status: 'dismissed' };
}

/// #829 - Later on a request: how long, and how long before its expiry it must be back. A card hidden until after it
/// expires is a silent dismissal, and every other Later is at least an hour, the whole life of a request.
const LATER_MS = 15 * 60 * 1000;
const LATER_MARGIN_MS = 5 * 60 * 1000;
const LATER_MIN_MS = 60 * 1000;
/** When request [card] put off at [now] is back, or null: too close to its expiry to put off (or closing: no expiry). */
function laterUntil(card, now) {
  const end = expiresAt(card);
  if (end === null) return null;
  const until = Math.min(now + LATER_MS, end - LATER_MARGIN_MS);
  return until - now >= LATER_MIN_MS ? until : null;
}

/** #829 - what a phone alert about request [card] names (lib/fcm.js): ids and its class as one word, never its words. */
function pushData(card) {
  return { requestId: card.id, ask: REQUEST_CLASSES[card.cls].ask, expiresAt: expiresAt(card) };
}

module.exports = { messageWords, closingText, WAITS_FOR, sendingText, TTL_MS, taskLine, SESSION_ID_RE, REQUEST_CLASSES, isRequest, PENDING_MAX, PER_HOUR_MAX, TASK_MAX, parseFrom, parseRequest, rateRefusal, expired, expiresAt, askerKey, canApprove, requestRefusal, decisionRefusal, peerMayHaveActed, askedWhy, askerOf, requestView, cardOf, statusOf, laterUntil, pushData };
