'use strict';
// #763 - what the owner lets the Duet bridge do with no Approve per request. Config `mc.withoutApprove`, a list, empty
// by default: with nothing in it every request is a card that waits, as before.
//
//   message       a message to a running session (lib/mc-message-request.js) is typed at once, or as soon as its session can take it
//   hot-restart   a hot restart of one server (lib/mc-restart-request.js): sessions keep running
//
// These two are the whole list. A start, a close and an Azure DevOps change always wait for Approve, whatever the config
// says, and so does everything any caller but the bridge asks for.
//
// A message sent this way is not the owner's word, and must not pass for it:
//   - it is typed under its own tag (lib/user-turn.js DUET_PROMPT_TAG), which says so to the agent that reads it;
//   - a session that waits on the OWNER (it reported `wait.on: you`, or holds a decision or a question for them: lib/session-brief.js
//     waitsForOwner) gets it only through Approve, because there any words read as the answer;
//   - the gated prompt's refusals all hold (lib/safe-prompt.js): never into a permission prompt, a question or a menu.
// What it cannot do is stop an agent from acting on the message with the powers that agent already has. That is what the
// owner accepts by putting `message` in the list. docs/mission-control.md "Without Approve".
//
// Pure: the server passes the config, the credential's name and the session's row.
const ALLOWED = Object.freeze(['message', 'hot-restart']);
/** Which request class each name lets through. */
const CLASS_OF = Object.freeze({ message: 'message', 'hot-restart': 'restart-request' });
/** Who a request that went without Approve was decided by, in the journal. */
const BY = 'without-approve';

/** The names config [mc] (`mc.withoutApprove`) lists, of [ALLOWED] only: any other value, or an unreadable one, allows nothing. */
function allowedBy(mc) {
  const list = mc && typeof mc === 'object' && Array.isArray(mc.withoutApprove) ? mc.withoutApprove : [];
  return ALLOWED.filter((name) => list.includes(name));
}

/** Whether a request of class [cls], filed by [asker] (lib/mc-start-request.js askerOf: `duet` is read off the credential,
 *  never off the caller's own word) with a [scoped] token, goes without Approve under config [mc]. */
function goesAlone(cls, { mc, asker, scoped }) {
  return Boolean(scoped && asker && asker.duet) && allowedBy(mc).some((name) => CLASS_OF[name] === cls);
}

/** Whether session [n] (its node in the last scan) waits on the owner: words typed there now would read as the answer. The node does
 *  not carry an unreported question; the session's own server refuses that one right before typing (lib/session-brief.js waitsForOwner). */
const waitsOnOwner = (n) => Boolean(n && ((n.wait && n.wait.on === 'you') || n.openAsks > 0));

/** Whether card [k] is under way with no Approve pressed on it. */
const isAlone = (k) => Boolean(k && k.sending && k.sendingBy === BY);

module.exports = { ALLOWED, BY, allowedBy, goesAlone, waitsOnOwner, isAlone };
