'use strict';
// #756 - a message REQUEST: an agent that may not type into a session (the Duet bridge, which reads text other
// people wrote) asks, and only the owner's Approve types it, once. POST /api/mc/message-request files it as the
// supervisor's `message` card on the authority. The card hangs on the session it is FOR, and its text is the
// message, so Approve and "Edit, then send" are the paths every typing card takes (POST /api/supervisor/cards/:id
// -> the gated prompt, lib/safe-prompt.js). The allowance, the expiry and "the credential that asked never
// approves" are the start request's (lib/mc-start-request.js). docs/mission-control.md "Message requests".
//
// Pure: the server passes the rows and the clock.
const { promptOf } = require('./safe-prompt');
const { TTL_MS, SESSION_ID_RE, expired } = require('./mc-start-request');

const KEYS = Object.freeze(['session', 'text', 'from']);
/** What the owner reads must be what is typed. Refused: everything Unicode says to draw as nothing (zero-width and
 *  filler characters, variation selectors, tags, the bidi overrides and isolates), every format character, the line
 *  and paragraph separators, and the blank braille cell. */
const HIDDEN_RE = /[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Zl}\p{Zp}\u2800]/u;
/** An emoji keeps its own invisible parts, in their own place only: U+FE0F on a pictograph or a keycap, U+200D
 *  between two pictographs. Anywhere else they hide text. */
const EMOJI_RE = /[#*0-9]\uFE0F\u20E3|\p{Extended_Pictographic}\uFE0F?[\u{1F3FB}-\u{1F3FF}]?(?:\u200D\p{Extended_Pictographic}\uFE0F?[\u{1F3FB}-\u{1F3FF}]?)*/gu;
/** A left-to-right or right-to-left MARK (Hebrew text holds them) stays, one at a time: a run of them is invisible
 *  and can spell anything. */
const MARK_RE = /[\u200E\u200F]/g;
const MARK_RUN_RE = /[\u200E\u200F]{2}/;
/** Does [text] hold anything the owner would not see on the card? */
function hides(text) {
  return MARK_RUN_RE.test(text) || HIDDEN_RE.test(text.replace(EMOJI_RE, ' ').replace(MARK_RE, ''));
}

/** The request body: `{session, text, from}`, nothing else. [session] is the session to type into, [from] the one
 *  that asks: full ids. The text is checked as the gated prompt will check it, so what is filed can be typed.
 *  Returns `{value: {session, text, from}}` or `{error}`. */
function parseRequest(body) {
  const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const extra = Object.keys(b).filter((k) => !KEYS.includes(k));
  if (extra.length) return { error: `unknown field ${JSON.stringify(extra[0].slice(0, 30))}: a message request takes ${KEYS.join(', ')}` };
  for (const k of ['session', 'from']) {
    if (typeof b[k] !== 'string' || !SESSION_ID_RE.test(b[k])) return { error: `${k} is required: ${k === 'from' ? 'the id of the session that asks' : 'the id of the session to write to'}` };
  }
  const session = b.session.toLowerCase(), from = b.from.toLowerCase();
  if (session === from) return { error: 'a session cannot ask to write to itself' };
  const p = promptOf({ text: b.text });
  if (p.error) return { error: p.error };
  if (hides(b.text)) return { error: 'text must not hold hidden or direction-changing characters' };
  return { value: { session, text: b.text.trim(), from } };
}

/** The card's `why`: who asked. [asker] its row, [label] the credential that filed it ([asker] is the caller's own word). */
function whyOf(asker, label = null) {
  const name = String(asker.name || asker.id.slice(0, 8)).slice(0, 60);
  return `Asked by "${name}"${label ? ` (filed with credential "${String(label).slice(0, 40)}")` : ''}. Nothing is sent unless you approve.`;
}

/** What GET /api/mc/message-request/:id answers for message card [k] at [now]. [acting]: a decision is being carried
 *  out right now, so it is not expired whatever the clock says (it may be being sent). */
function statusOf(k, now, acting = false) {
  const base = { id: k.id, server: k.server || null, session: { sessionId: k.sessionId, name: k.name || null } };
  if (!k.decision) {
    if (!acting && expired(k, now)) return { ...base, status: 'expired' };
    return { ...base, status: 'pending', expiresAt: (k.at || 0) + TTL_MS, ...(k.laterUntil ? { laterUntil: k.laterUntil } : {}) };
  }
  // `send`: the owner sent words of their own instead. 'uncertain': it went out and no answer came, so it may have landed.
  if (k.decision === 'approve' || k.decision === 'send') {
    return { ...base, status: k.outcome === 'uncertain' ? 'uncertain' : 'sent', edited: k.decision === 'send' };
  }
  if (k.decision === 'retire') return { ...base, status: k.outcome === 'expired' ? 'expired' : 'withdrawn', reason: k.outcome || null };
  return { ...base, status: 'dismissed' };
}

module.exports = { parseRequest, whyOf, statusOf };
