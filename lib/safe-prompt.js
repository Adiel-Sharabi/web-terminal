'use strict';
// --- #466 The gated prompt a peer may type (POST /api/sessions/:id/prompt) -------------
//
// The supervisor runs on ONE server (the lease authority) but its sessions live on every
// server, so it needs a way to type a prompt into a session on another machine. `typePrompt`
// in server.js is local only, and POST /api/sessions/:id/answer checks none of the gates a
// prompt typed on its own needs. This route types one tagged prompt, and only when every
// gate the check-in (#443) and the restart hold (#359) already apply says it is safe:
//
//   restart-hold    a restart hold types its own question
//   usage-freeze    this machine is frozen for unusual usage (lib/usage-freeze.js): nothing
//                   the server types may start spending again until it is resumed
//   handoff /       a hand-off in progress, or one that left a successor doing the work
//   handed-off        (lib/check-in.js handoffBlock)
//   busy            the check-in or hand-off scan is typing into a session right now
//   check-in        a check-in was typed and its delivery not yet seen (lib/check-in.js inFlight)
//   no-agent, not-ready, not-idle, blocked-prompt, menu, waiting, compacting
//                   lib/maintenance.js promptBlock: text typed into a selector or a menu
//                   ANSWERS it, a booting agent loses it, one behind a turn is queued
//   capped          the usage-limit auto-resume owns a capped session's next prompt
//   api-error       the worker's auto-continue owns a turn an API error just cut (#461,
//                   lib/check-in.js apiErrorOwned): its timer would type behind this prompt
//   typing          a person typed into it in the last typingQuietMin (lib/check-in.js); a prompt the
//                   OWNER pressed for (`owner: true`) keeps OWNER_QUIET_MIN alone
//   superseded      #882: the caller's prompt says an ACTION was done (`action: {at, what}`) and the session
//                   has reported something else since (another wait, or done). Judged last, once the session
//                   could take it: a report made in the middle of a turn is not its last word. No wait at all
//                   (a person's prompt ended it) does not refuse: the action was done, whatever the record says
//   draft           #479: a person's unsent text is in the composer (lib/composer-draft.js):
//                   the prompt's CR would submit it, and the tag would no longer lead
//   owner-wait      #763: the session waits for an answer from the OWNER, this prompt is not theirs (`tag: 'duet'`,
//                   lib/mc-no-approve.js), and it is too long for the tag that says so: any words there would read as the answer
//   stale           #467: the caller named the wait it is answering (`expectWaitAt`: its `at`
//                   or `since`, #661), and the session has reported a different wait since -
//                   the fact the prompt carries is about a wait that no longer stands
//
// The answer is `delivered` (typed) or `refused: <why>` - never a silent drop. The
// supervisor (#467) calls it for every session it wakes, on that session's own server.
//
// Pure: no I/O, no clock.

const { promptBlock } = require('./maintenance');
const { typedRecently, handoffBlock, inFlight, apiErrorOwned, checkInConfig } = require('./check-in');
const { successorFailed } = require('./handoff');
const { SUPERVISOR_PROMPT_TAG, DUET_PROMPT_TAG, DUET_ASK_PROMPT_TAG, DUET_ANSWER_PROMPT_TAG, HANDOFF_PROMPT_TAG } = require('./user-turn');
const { waitNamedBy, waitsForOwner, sameAction } = require('./session-brief');

/** The tags a caller may ask for, by name. Each is a SYSTEM turn in lib/user-turn.js. */
const TAGS = Object.freeze({ supervisor: SUPERVISOR_PROMPT_TAG, duet: DUET_PROMPT_TAG, 'duet-answer': DUET_ANSWER_PROMPT_TAG, 'hand-off': HANDOFF_PROMPT_TAG });
/** The whole prompt, tag included, stays under Claude's bracketAbove (512 bytes, #213),
 *  like every prompt the server types on its own. */
const PROMPT_BYTES_MAX = 511;
/** #763 - the quiet period behind a keystroke when the owner pressed for this very prompt (Approve on a card): long
 *  enough for what they just submitted to start its turn, and no more. The full typingQuietMin guards a person against
 *  prompts they did not ask for; it also counts from the server's start, so for ten minutes after any restart, or after
 *  the owner answered a question of that session, it refused the owner's own Approve ("the card keeps coming back"). */
const OWNER_QUIET_MIN = 0.25;
const REASONS = Object.freeze(['restart-hold', 'usage-freeze', 'handoff', 'handed-off', 'busy', 'check-in', 'no-agent', 'not-ready', 'not-idle',
  'blocked-prompt', 'menu', 'waiting', 'compacting', 'capped', 'api-error', 'typing', 'stale',
  // #479: an unsent draft in the composer.
  'draft',
  // #469: the close-out template only (lib/closeout.js askRefusal).
  'not-done', 'asked',
  // #470: the agent is gone from the PTY (lib/replacement.js): a prompt would go to the shell.
  'agent-gone',
  // #609: a gated prompt typed moments ago has not started its turn yet.
  'in-flight',
  // #763: a message with no Approve, too long to say in front of a waiting question that it is not the owner's answer.
  'owner-wait',
  // #882: an action's Done, for a session that reports something else now.
  'superseded']);

/// Validate the body: `{text, tag?, expectWaitAt?, owner?}` -> `{prompt, expectWaitAt}` (the exact
/// line to type, no CR; expectWaitAt only when given) or `{error}`. `owner: true` (#763): the owner
/// pressed for this prompt. A caller of this route may type into any session anyway, so it widens nothing.
/// Refused, never cleaned: a control character or a newline would change what is typed.
/// #469: `{template, ...}` in place of `text` names a text the RECEIVING server builds
/// ([templates]: name -> text), because only it knows what it holds (the close-out names this
/// server's own path to scripts/wt-closeout.js). The result then carries `template`.
function promptOf(body, templates = null) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: 'body must be a JSON object' };
  if (body.template !== undefined) {
    const t = templates && typeof body.template === 'string' && Object.prototype.hasOwnProperty.call(templates, body.template) ? templates[body.template] : null;
    if (typeof t !== 'string') return { error: `template must be one of: ${Object.keys(templates || {}).join(', ') || '(none)'}` };
    if (body.text !== undefined) return { error: 'send text or template, not both' };
    const p = promptOf({ ...body, template: undefined, text: t });
    return p.error ? p : { ...p, template: body.template };
  }
  const tagName = body.tag === undefined || body.tag === null ? 'supervisor' : body.tag;
  if (typeof tagName !== 'string' || !Object.prototype.hasOwnProperty.call(TAGS, tagName)) {
    return { error: `tag must be one of: ${Object.keys(TAGS).join(', ')}` };
  }
  if (typeof body.text !== 'string' || !body.text.trim()) return { error: 'text must be a non-empty string' };
  if (CONTROL_CHARS.test(body.text)) return { error: 'text must be one line with no control characters' };
  const prompt = `${TAGS[tagName]} ${body.text.trim()}`;
  if (Buffer.byteLength(prompt, 'utf8') > PROMPT_BYTES_MAX) {
    return { error: `the prompt (tag included) must be at most ${PROMPT_BYTES_MAX} bytes` };
  }
  const ew = body.expectWaitAt;
  if (ew !== undefined && ew !== null && !(Number.isInteger(ew) && ew > 0)) return { error: 'expectWaitAt must be the "at" or "since" of the wait it answers (epoch ms)' };
  // #522: `clearWait: true` - the prompt ENDS the wait it answers (Mission Control's Done: the
  // person did the thing). A tagged prompt is a system turn, so nothing else would clear it.
  // Only with expectWaitAt: it clears that wait, never one reported since (server.js gatedPrompt,
  // lib/session-brief.js clearWait).
  const cw = body.clearWait;
  if (cw !== undefined && cw !== null && cw !== false && cw !== true) return { error: 'clearWait must be true or absent' };
  if (cw === true && !Number.isInteger(ew)) return { error: 'clearWait needs expectWaitAt: it clears only the wait it answers' };
  if (body.owner !== undefined && typeof body.owner !== 'boolean') return { error: 'owner must be true or absent' };
  // #882 - the action this prompt says was done: it takes the place of the `stale` check (see `superseded`).
  const act = body.action;
  if (act !== undefined && act !== null && !(typeof act === 'object' && !Array.isArray(act) && typeof act.what === 'string' && act.what.length <= 200
    && (act.at === undefined || act.at === null || (Number.isInteger(act.at) && act.at > 0)))) return { error: 'action must be {at, what} of the action done' };
  // #763 - a message nobody approved. Into a session that waits for the owner's answer, or holds a question for them, it goes as
  // `askPrompt` (promptFor), under the tag that says it is not that answer; null when the text is too long for it.
  const ask = `${DUET_ASK_PROMPT_TAG} ${body.text.trim()}`;
  // `relayed`: the owner's own answer that Duet passed on. Nobody pressed for it, so it keeps the full quiet period (never `owner`).
  const said = { ...(body.owner === true ? { owner: true } : {}), ...(tagName === 'duet-answer' ? { relayed: true } : {}),
    ...(tagName === 'duet' ? { notOwner: true, askPrompt: Buffer.byteLength(ask, 'utf8') <= PROMPT_BYTES_MAX ? ask : null } : {}),
    ...(act ? { action: { at: act.at || null, what: act.what } } : {}) };
  return Number.isInteger(ew) ? { prompt, expectWaitAt: ew, ...(cw === true ? { clearWait: true } : {}), ...said } : { prompt, ...said };
}

/// #763 - why the Duet bridge's [text] is not taken: no room for the mark it needs, the longer one when the session [waits] for the owner,
/// the relayed answer's when it is their own [answer].
function tooLongToMark(text, waits, answer = false) {
  const room = PROMPT_BYTES_MAX - Buffer.byteLength(`${answer ? DUET_ANSWER_PROMPT_TAG : waits ? DUET_ASK_PROMPT_TAG : TAGS.duet} `, 'utf8');
  return `too long for ${answer ? 'an answer passed on with no Approve' : waits ? 'that session, which holds a question for the owner' : 'a message with no Approve'}: at most ${room} bytes of text (yours: ${Buffer.byteLength(text, 'utf8')}; a letter outside English takes 2 or more). Shorten it and send again`;
}

/// The line to type for [p] (promptOf's result) into the session of [brief], as it stands right before the typing.
function promptFor(p, brief) {
  return p.notOwner && waitsForOwner(brief) ? p.askPrompt : p.prompt;
}

/// Why the prompt may NOT be typed into [row] now, or null. [row] is the session row the
/// hand-off and check-in rules read (server.js handoffRowFor); the rest is what a row cannot
/// carry; [cfg] is the check-in config (lib/check-in.js checkInConfig) its shared gates read.
/// Order matters only for which reason is named: every one refuses.
/// #609 [inputAt] is a PERSON's last keystroke; [serverPromptAt] when this route last typed a
/// prompt into it. That one is not typing (it refused the caller's next prompt for 10 minutes,
/// 419 of 851 'typing' refusals): it holds only until its turn starts, `deliverMs` at most.
/// [turnOver] (#763): a message of the owner's or the bridge's, and the session's own turn has ended (lib/handoff.js turnEndedAt): a lead with
/// a subagent running stayed `working` for hours and took no message at all.
/// [unmarked] (#763): a message that is not the owner's word and has no room to say so (promptOf's `askPrompt` is null).
function promptRefusal(row, { brief, hold, freeze = false, busy, inputAt, serverPromptAt = null, startedAt, now, cfg, expectWaitAt = null, draft = false, ownFailure = false, owner = false, unmarked = false, turnOver = false, action = null } = {}) {
  if (hold) return 'restart-hold';
  if (freeze) return 'usage-freeze';
  // #470 - its agent exited or died: what is left is a shell, and a prompt there runs as a command.
  if (row && row.agentGone) return 'agent-gone';
  const standing = brief && brief.reported && brief.reported.wait;
  if (expectWaitAt !== null && !action) {
    const w = standing;
    if (!waitNamedBy(w, expectWaitAt)) return 'stale';
  }
  if (unmarked && waitsForOwner(brief)) return 'owner-wait';
  const hb = handoffBlock(brief);
  // #886 - the hand-off's own note that its successor never started is what may follow a failed run: the
  // wrap-up it would otherwise land on has posted its verdict, so it is not sitting in the composer.
  if (hb && !(ownFailure && hb === 'handed-off' && successorFailed(brief && brief.handoff))) return hb;
  if (busy) return 'busy';
  // A check-in typed and not yet delivered: this prompt would land in its turn.
  if (inFlight(brief && brief.checkIn, now, cfg)) return 'check-in';
  if (promptInFlight(serverPromptAt, brief, now, cfg)) return 'in-flight';
  // A session whose own turn is over sits at its composer, though the helpers it left running keep it `working`.
  const pb = promptBlock(turnOver && row && row.status === 'working' ? { ...row, status: 'idle' } : row);
  if (pb) return pb;
  if (row.capBlocked || row.autoResumeArmed || (row.usageLimit && row.usageLimit.waiting)) return 'capped';
  if (apiErrorOwned(row, now, cfg)) return 'api-error';
  const quietMin = (cfg || checkInConfig(null)).typingQuietMin;
  if (typedRecently(inputAt, startedAt, now, owner ? Math.min(OWNER_QUIET_MIN, quietMin) : quietMin)) return 'typing';
  if (draft) return 'draft';
  if (action && standing && !sameAction(standing, action)) return 'superseded';
  return null;
}

/// #609 - a prompt the server typed at [at] that has not started a turn (brief.turnAt) and is
/// at most `deliverMs` old: the session still reads idle, and a second prompt would land in its turn.
function promptInFlight(at, brief, now, cfg) {
  if (!Number.isFinite(at) || !Number.isFinite(now)) return false;
  const turnAt = brief && Number.isFinite(brief.turnAt) ? brief.turnAt : null;
  return (turnAt === null || turnAt < at) && now - at <= (cfg || checkInConfig(null)).deliverMs;
}

/** C0, DEL, C1 (U+0080-U+009F: U+009B is a one-byte CSI) and the Unicode line separators: what a
 *  one-line prompt typed into an agent must not hold. Shared with lib/first-prompt.js (#659). */
const CONTROL_CHARS = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/;

module.exports = { CONTROL_CHARS, TAGS, PROMPT_BYTES_MAX, OWNER_QUIET_MIN, REASONS, promptOf, promptFor, tooLongToMark, promptRefusal, promptInFlight };
