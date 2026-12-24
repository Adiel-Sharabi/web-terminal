'use strict';
// #763 - what the owner lets the Duet bridge do with no Approve per request. Config `mc.withoutApprove`, a list, empty
// by default: with nothing in it every request is a card that waits, as before.
//
//   message       a message to a running session (lib/mc-message-request.js) is typed at once, or as soon as its session can take it
//   hot-restart   a hot restart of one server (lib/mc-restart-request.js): sessions keep running
//   start         a new session (lib/mc-start-request.js) starts at once
//   close         a session that is finished (or handed its work over) is closed (lib/mc-close-request.js), after every check an Approve runs
//   answer        the owner's OWN answer (`answer: true`), which Duet passes on. The bridge cannot check that they said it: it trusts Duet.
//                 Turned on and off in the companion's Settings only ([ownerDevice], POST /api/mc/relay-answers)
//
// These five are the whole list, each its own switch. A cold restart cannot be asked for at all, and an Azure DevOps change always
// waits for Approve, whatever the config says; so does everything any caller but the bridge asks for.
//
// What went this way is not the owner's word, and must not pass for it (but for `answer`, which is typed as their word, under a tag that
// says Duet relayed it: lib/user-turn.js DUET_ANSWER_PROMPT_TAG):
//   - a message is typed under its own tag (lib/user-turn.js DUET_PROMPT_TAG), which says so to the agent that reads it. A session that
//     waits on the OWNER, or holds a question for them (lib/session-brief.js waitsForOwner), gets it under a tag that says it is not
//     their answer (DUET_ASK_PROMPT_TAG), and its question stays open;
//   - the gated prompt's refusals all hold (lib/safe-prompt.js): never into a permission prompt, a question on the screen or a menu;
//   - a new session is told that its task was not read by the owner (lib/mc-start.js);
//   - a close never waives what only the owner may: a favorite, a close they dismissed before, work a hand-off left behind.
// And it never turns into a question for the owner: one that cannot be done ENDS, and its asker reads why.
// What it cannot do is stop an agent from acting on the message or the task with the powers that agent already has. That is what the
// owner accepts by putting the word in the list. docs/mission-control.md "Without Approve".
//
// Pure: the server passes the config, the credential's name and the session's row.
const ALLOWED = Object.freeze(['message', 'hot-restart', 'start', 'close', 'answer']);
/** Which request class each name lets through. `answer` is no class of its own: a message card marked `answer` ([messageKind]). */
const CLASS_OF = Object.freeze({ message: 'message', 'hot-restart': 'restart-request', start: 'start', close: 'close-request', answer: 'answer' });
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

/** Whether the config still lets a request of class [cls] go alone: asked again for one that waits, since the owner may have taken it back. */
const stillAllowed = (cls, mc) => allowedBy(mc).some((name) => CLASS_OF[name] === cls);

/** What a message request or its card [k] is let through as: `message` never covers the owner's own answer, nor `answer` a message. */
const messageKind = (k) => (k && k.answer ? 'answer' : 'message');

/** The `mc` config with the owner's switch for relayed answers set to [on]; everything else in it is kept. */
function withAnswers(mc, on) {
  const base = mc && typeof mc === 'object' && !Array.isArray(mc) ? mc : {};
  const list = (Array.isArray(base.withoutApprove) ? base.withoutApprove : []).filter((name) => name !== 'answer');
  return { ...base, withoutApprove: on ? [...list, 'answer'] : list };
}

/** Whether [auth] (server.js req._wtAuth) is a device the owner signed in on: the login cookie, or the companion's own token. Every other
 *  credential is refused: the bridge's scoped token, an MCP client's or script's, another server's (so nothing comes in through a peer).
 *  What it cannot tell apart is a program on the server's own machine that takes the app's token or edits config.json itself. */
const ownerDevice = (auth) => Boolean(auth && (auth.mode === 'cookie' || (auth.mode === 'bearer' && /^(client:)?companion$/.test(auth.label || ''))));

/** Whether session [n] (its node in the last scan) waits on the owner, or holds a question for them. */
const waitsOnOwner = (n) => Boolean(n && ((n.wait && n.wait.on === 'you') || n.openAsks > 0 || n.possibleAsk));

/** Whether card [k] is under way with no Approve pressed on it. */
const isAlone = (k) => Boolean(k && ((k.sending && k.sendingBy === BY) || (k.closing && k.closingBy === BY) || (Number.isFinite(k.applying) && k.applyingBy === BY)));

module.exports = { ALLOWED, BY, allowedBy, goesAlone, stillAllowed, messageKind, withAnswers, ownerDevice, waitsOnOwner, isAlone };
