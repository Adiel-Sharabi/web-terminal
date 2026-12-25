'use strict';
// --- What a `role:user` turn actually IS --------------------------------------
// A transcript is full of user-role turns the human never typed: another
// session's message, a task-notification, Stop-hook feedback, a post-compaction
// summary, and slash commands. Two features need to tell them apart — the recap
// ("what did I last ASK?") and the chat lens's optimistic echo ("has the prompt
// I just sent landed yet?", #149) — so the rule lives here, once.
//
// NO DEPENDENCY THAT CAN CYCLE, and that is not tidiness. The rule started in
// `lib/recap.js`, which requires `./speech`, which requires `./transcript` — so
// `transcript.js` cannot require `recap.js` without a cycle, and `transcript.js`
// is exactly where the echo field has to be published. Same idiom as
// `lib/submit-frames.js` and `lib/agent-ready.js`: the pure rule in its own file,
// imported by everyone who needs it. `recap.js` re-exports its half so its
// existing importers are untouched.
//
// The one import, `lib/ansi.js`, is a LEAF — it requires nothing at all, so it
// cannot reintroduce the cycle this file was split out to avoid.

/// The kinds of `role:user` turn. Only `human` is a prompt the user typed.
const USER_KINDS = Object.freeze({
  HUMAN: 'human',
  TEAMMATE: 'teammate', // another agent session messaged this one
  SYSTEM: 'system',     // harness injection: task-notification, hook, compaction,
                        // and a local command's OUTPUT (#192 — see the branch)
  COMMAND: 'command',   // a slash command the user TYPED. Not its output.
  META: 'meta',         // harness-injected with NO wrapper to sniff (#163)
});
const _KNOWN_KINDS = new Set(Object.values(USER_KINDS));

// --- injection signatures ----------------------------------------------------
// Kept as named constants so a new harness wrapper is one line, and so the tests
// can enumerate them.
const SYSTEM_REMINDER_RE = /<system-reminder>[\s\S]*?<\/system-reminder>/g;
// --- #250: a peer's message has THREE wrappers, not one ----------------------
// Measured over 1012 transcripts / 676 `queued_command` records: 35 carry
// `origin.kind: 'peer'`, and they do not all look alike —
//   * 29 open with `<agent-message from="NAME">`;
//   * 6 open with `<cross-session-message from="uds:\\.\pipe\LOCAL\cc-msg-…"
//     from-name="NAME" from-mode="bypass">`.
// The issue named only the first. The second matters because of WHERE the name
// lives: its `from` is an opaque named-pipe path and the readable name is
// `from-name`, so a `from="…"` read alone labels the bubble with an IPC path.
// Hence the priority order below — `from-name`, then `from`, then the original
// `teammate_id` — and hence ONE tag list rather than a second branch: all three
// wrappers mean the same thing, "another session said this".
const TEAMMATE_ID_RE = /teammate_id="([^"]*)"/;
// ATTRIBUTES ARE READ OFF THE OPENING TAG, never off the whole turn. A teammate
// message carries somebody else's prose, which can quote anything — #192's rule
// that a signature must be anchored, applied to the attribute rather than to the
// branch. Non-global on purpose: a `/g` regex reused with `.exec` is stateful and
// answers differently on alternate calls.
const TEAMMATE_OPEN_RE = /<(?:teammate-message|agent-message|cross-session-message)\b[^>]*>/;
const TEAMMATE_FROM_NAME_RE = /\sfrom-name="([^"]*)"/;
const TEAMMATE_FROM_RE = /\sfrom="([^"]*)"/;
const TEAMMATE_TAG_RE = /<\/?(?:teammate-message|agent-message|cross-session-message)\b[^>]*>/g;
const TASK_TAG_RE = /<\/?task-[a-z-]+>/g;
const TASK_AGENT_RE = /Agent "([^"]+)"/;
const COMMAND_NAME_RE = /<command-name>([^<]*)<\/command-name>/;
const COMMAND_TAG_RE = /<\/?(command-name|command-message|command-args|local-command-stdout|local-command-caveat)>/g;
// Terminal escapes. Command output is captured off a TERMINAL, so it arrives
// carrying rendering instructions — 47 of the 61 measured turns hold `ESC[2m`
// dim markers IN THE RAW JSONL. Stripped only where the text is known to be
// machine output: a human who pastes terminal output into a prompt typed those
// bytes, and editing their sentence is not this module's job.
//
// BELT-AND-BRACES ON THE PRODUCTION PATH, and worth being accurate about. Every
// caller that reads a transcript comes through `_capTurnText`, which strips
// before `classifyUserTurn` ever sees the text — so in production the escapes
// are already gone and this only fires for a caller handing over raw text (the
// unit tests, and anything future). It is imported rather than re-written for
// exactly that reason: a second copy that almost never runs is a second copy
// nobody notices drifting, and the first draft of it had already drifted — its
// CSI parameter class missed `:` `<` `=` `>`, so a colon-form `ESC[38:5:196m`
// survived a strip that claimed to remove it.
const { stripAnsi } = require('./ansi');

// Inner text of the first <tag>…</tag>, trimmed, or '' when absent. Non-greedy so
// a `<uint32_t>` in a code sample cannot swallow the closing tag.
function _innerTag(s, tag) {
  const m = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(s);
  return m ? m[1].trim() : '';
}

/// Classifies one `role:user` turn's [text] and returns
/// `{ kind, from, body }` — `body` being the readable text with the injection
/// wrapper (and any `<system-reminder>` blocks) removed.
///
/// A turn matching no signature is `human` with the reminders stripped. If
/// stripping leaves nothing, it was pure injection and is reported as `system`,
/// so it can never be mistaken for something the user typed.
///
/// [opts.isCompactSummary] is the record's own `isCompactSummary` flag (#333).
///
/// [opts.isMeta] is the transcript record's own `isMeta` flag — see the note on
/// [USER_KINDS.META] below. It is an OPTIONS BAG rather than a second positional
/// argument, and the function stays PURE (it is handed the flag, it never reads a
/// record): `classifyUserTurn(text)` is called from half a dozen places that have
/// only the text, and every one of them must keep behaving exactly as before.
///
/// This is the JS twin of `classifyUserTurn` in the companion's
/// conversation_view.dart, which does the same job for BUBBLE LABELLING. Two
/// copies of one rule is a drift risk and is tracked as such: the server copy is
/// the authority, and it recognises strictly more (slash commands,
/// system-reminders) because a recap is ruined by a false prompt in a way a
/// mislabelled bubble is not. Consolidating the Dart side onto a server-published
/// field is a separate, additive change.
/// The tag every prompt web-terminal types on its own starts with (#345). Owned here,
/// where it is recognised; lib/handoff.js builds its prompts from it.
const HANDOFF_PROMPT_TAG = '[web-terminal hand-off]';
/// #359 - the same, for the prompts a restart hold types (lib/maintenance.js).
const MAINTENANCE_PROMPT_TAG = '[web-terminal restart]';
/// #443 - the same, for the check-in typed into an idle session whose self-wait nothing
/// can keep (lib/check-in.js).
const CHECKIN_PROMPT_TAG = '[web-terminal check-in]';
/// #466 - the same, for a prompt typed through the gated POST /api/sessions/:id/prompt
/// (lib/safe-prompt.js), which the supervisor calls from the lease authority.
const SUPERVISOR_PROMPT_TAG = '[web-terminal supervisor]';
/// #763 - the same, for a message the Duet bridge sent with no Approve pressed on it (lib/mc-no-approve.js). The agent
/// reads the tag, so the tag itself says what the message is not.
const DUET_PROMPT_TAG = "[web-terminal Duet, not the owner's approval]";
/// The same, into a session that waits for the OWNER's answer: any words there read as the answer unless the tag says otherwise.
const DUET_ASK_PROMPT_TAG = "[web-terminal Duet, NOT the owner's answer: your question to them stays open]";
/// #763 - the owner's own answer, passed on by Duet with no Approve pressed on it (config `mc.withoutApprove` `answer`): it counts as their
/// word, and says who carried it. It OPENS with the supervisor's tag on purpose: a terminal worker or peer from before it still reads a
/// system turn, so no cold restart is needed for it.
const DUET_ANSWER_PROMPT_TAG = `${SUPERVISOR_PROMPT_TAG} (the owner's answer, relayed by Claude from Duet)`;
/// The same, for the prompts a usage freeze types (lib/usage-freeze.js): the freeze notice
/// and the "lifted" one.
const USAGE_FREEZE_PROMPT_TAG = '[web-terminal usage-freeze]';
/// #680 - what a harness task / agent notification, injected as a user turn, opens with. Owned here, where it is
/// recognised; the usage ledger names the wake-up one of them caused from it.
const TASK_NOTIFICATION_OPEN = '<task-notification';

// --- #296: a pasted block of a prompt -------------------------------------------------
// Claude Code (measured 2.1.316 to 2.1.358) records a paste, and hands it to its UserPromptSubmit
// hook, wrapped:
//     \n\n<pasted_content id="9c21">\nBODY\n</pasted_content id="9c21">\n
// and our worker sends every long body as a bracketed paste (#213), so a long prompt, a person's or
// one web-terminal typed, arrives like that. Only a tag pair with its own newlines and one id counts:
// a sentence that quotes the tag is left alone.
const PASTE_OPEN_RE = /<pasted_content id="([^"\s<>]+)">\n/g;
// Only a text this long can have been cut by the transcript's 64 KB turn-text cap.
const PASTE_CUT_FROM = 32768;
// Opening tags with no closing one that are read past (a person typed them), and no further.
const PASTE_UNCLOSED_MAX = 8;

/// { text, whole }: [text] with every paste wrapper removed and the pasted words kept (the input
/// itself when there is none); [whole] = the prompt is ONE paste and nothing typed around it, and
/// then [text] is exactly what was pasted. A closing tag cut off by the turn-text cap (the text ends
/// in the cap's ellipsis), wholly or in part, still counts.
function _readPastes(input) {
  const raw = typeof input === 'string' ? input : '';
  const cut = raw.length > PASTE_CUT_FROM && raw.endsWith('\u2026');
  let out = '';
  let done = 0;
  let scan = 0;
  let blocks = 0;
  let unclosed = 0;
  let typedAround = false;
  let body = '';
  for (;;) {
    PASTE_OPEN_RE.lastIndex = scan;
    const m = PASTE_OPEN_RE.exec(raw);
    if (!m) break;
    const from = m.index + m[0].length;
    const close = `\n</pasted_content id="${m[1]}">`;
    const end = raw.indexOf(close, from);
    let next;
    let words;
    if (end >= 0) {
      words = raw.slice(from, end);
      next = end + close.length;
    } else if (cut) {
      const stop = raw.length - 1; // before the ellipsis
      let n = close.length - 1;
      while (n > 0 && !raw.startsWith(close.slice(0, n), stop - n)) n -= 1;
      words = `${raw.slice(from, stop - n)}\u2026`;
      next = raw.length;
    } else {
      unclosed += 1;
      if (unclosed > PASTE_UNCLOSED_MAX) break;
      scan = from;
      continue;
    }
    const lead = raw.slice(done, m.index);
    if (lead.trim()) typedAround = true;
    body = words;
    out += lead + words;
    done = scan = next;
    blocks += 1;
  }
  if (!blocks) return { text: raw, whole: false };
  const rest = raw.slice(done);
  const whole = blocks === 1 && !typedAround && !rest.trim();
  return { text: whole ? body : out + rest, whole };
}

/// The words of a prompt without Claude Code's paste wrappers. For SHOWING or retyping them: judge who
/// wrote a prompt from the wrapped text ([classifyUserTurn], [readablePrompt]), never from this.
const unwrapPastes = (text) => _readPastes(text).text;

/// The prompt to hand a reader that will judge it again (the hook's readers, the usage ledger): without
/// the wrappers whenever that does not change who wrote it. Otherwise as it came: pasted words that open
/// like a harness wrapper or one of our tags are the person's only while the wrapper says so.
function readablePrompt(input) {
  if (typeof input !== 'string') return input;
  const words = unwrapPastes(input);
  if (words === input) return input;
  const same = classifyUserTurn(words).kind === classifyUserTurn(input).kind && typedTextOf(words) === typedTextOf(input);
  return same ? words : input;
}

/// The readable words of a PARSED turn. Its `text` is already without the wrapper, so reading it again
/// can take the person's pasted words for what they open like: then the parser's verdict wins.
function bodyOfTurn(turn) {
  const again = classifyUserTurn(turn.text);
  return again.kind === kindOfTurn(turn) ? again.body : String(turn.text || '').replace(SYSTEM_REMINDER_RE, '').trim();
}

/// The verdict for a prompt web-terminal typed itself, or null. [t] has no leading whitespace.
function _ownPrompt(t) {
  // #345 - the prompts web-terminal itself types into a session it hands off
  // (lib/handoff.js). Typed into the PTY, so they arrive exactly like a person's, but
  // nobody typed them: as `human` they moved the "last typed prompt" that lets a person
  // lift a Cancel, and read as a "You" bubble on the card.
  if (t.startsWith(HANDOFF_PROMPT_TAG)) {
    return { kind: USER_KINDS.SYSTEM, from: 'Hand-off', body: t.slice(HANDOFF_PROMPT_TAG.length).trim() };
  }
  if (t.startsWith(MAINTENANCE_PROMPT_TAG)) {
    return { kind: USER_KINDS.SYSTEM, from: 'Restart', body: t.slice(MAINTENANCE_PROMPT_TAG.length).trim() };
  }
  if (t.startsWith(CHECKIN_PROMPT_TAG)) {
    return { kind: USER_KINDS.SYSTEM, from: 'Check-in', body: t.slice(CHECKIN_PROMPT_TAG.length).trim() };
  }
  if (t.startsWith(USAGE_FREEZE_PROMPT_TAG)) {
    return { kind: USER_KINDS.SYSTEM, from: 'Usage freeze', body: t.slice(USAGE_FREEZE_PROMPT_TAG.length).trim() };
  }
  if (t.startsWith(DUET_ANSWER_PROMPT_TAG)) { // before the supervisor's: it opens with that one
    return { kind: USER_KINDS.SYSTEM, from: 'Your answer, relayed by Duet', body: t.slice(DUET_ANSWER_PROMPT_TAG.length).trim() };
  }
  if (t.startsWith(SUPERVISOR_PROMPT_TAG)) {
    return { kind: USER_KINDS.SYSTEM, from: 'Supervisor', body: t.slice(SUPERVISOR_PROMPT_TAG.length).trim() };
  }
  for (const tag of [DUET_PROMPT_TAG, DUET_ASK_PROMPT_TAG]) {
    if (t.startsWith(tag)) return { kind: USER_KINDS.SYSTEM, from: 'Claude from Duet', body: t.slice(tag.length).trim() };
  }
  return null;
}

function classifyUserTurn(text, opts = {}) {
  const raw = typeof text === 'string' ? text : '';
  const t = raw.trimStart();
  const isMeta = Boolean(opts && opts.isMeta);

  // --- #333: the compaction summary, by the record's OWN flag ----------------
  // The text branch below anchors on `This session is being continued`, and a
  // newer Claude Code sometimes writes a preamble line in front of it
  // (`<artifact-content-authored-by-others/>` and a sentence about artifact
  // content). Measured 2026-10-12 over 76 compaction summaries: every one carries
  // `isCompactSummary: true` on its record, 8 open with that preamble, and those
  // 8 read as HUMAN — a "You" bubble holding the whole summary. The flag is the
  // structural answer, the same shape as #163's `isMeta`, and it goes FIRST
  // because a summary restates the conversation and can open with anything a
  // signature below would claim. The text branch stays for a caller with only the
  // text.
  if (opts && opts.isCompactSummary) {
    return { kind: USER_KINDS.SYSTEM, from: 'Session continued', body: raw.replace(SYSTEM_REMINDER_RE, '').trim() };
  }

  // #296 - a turn that is one paste and nothing else was typed into the terminal, by a person or by
  // web-terminal: web-terminal's own tags are read inside it. The harness's wrappers below are never
  // pasted in, so pasted words that open like one stay the person's.
  const paste = _readPastes(raw.replace(SYSTEM_REMINDER_RE, ''));
  const pastedOwn = paste.whole ? _ownPrompt(paste.text.trimStart()) : null;
  if (pastedOwn) return pastedOwn;

  // Another agent session's message (multi-agent / workflow).
  //
  // #250 — `<agent-message>` and `<cross-session-message>` are the shapes a peer's
  // message takes when it is QUEUED mid-turn, and neither was recognised here. The
  // cost was not a mislabelled bubble but an absent one: `lib/transcript.js` had to
  // refuse to emit such a turn at all (its `origin.kind === 'human'` gate), because
  // the only alternative was letting another agent's words through as `human` — a
  // "You" bubble for something you never wrote, which is the teammate-bubble bug
  // this repo has already fixed once. With the signature here, that gate can widen
  // and the classifier decides the bubble, which is the one-owner arrangement every
  // other signature in this file already has.
  if (t.startsWith('Another Claude session sent a message') || t.startsWith('<teammate-message')
      || t.startsWith('<agent-message') || t.startsWith('<cross-session-message')) {
    const tag = (TEAMMATE_OPEN_RE.exec(t) || [''])[0];
    const id = (TEAMMATE_FROM_NAME_RE.exec(tag) || TEAMMATE_FROM_RE.exec(tag) ||
                TEAMMATE_ID_RE.exec(tag) || [])[1] || '';
    const body = t
      .replace('Another Claude session sent a message:', '')
      .replace(TEAMMATE_TAG_RE, '')
      .trim();
    return { kind: USER_KINDS.TEAMMATE, from: id.trim(), body };
  }

  // Harness task/agent notification injected as a user turn.
  if (t.startsWith(TASK_NOTIFICATION_OPEN)) {
    const result = _innerTag(t, 'result');
    const summary = _innerTag(t, 'summary');
    const agent = ((TASK_AGENT_RE.exec(summary) || [])[1] || '').trim();
    const body = result || summary ||
      t.replace(TASK_TAG_RE, ' ').replace(/\s+/g, ' ').trim();
    return { kind: USER_KINDS.SYSTEM, from: agent || 'Task update', body };
  }

  // Stop-hook feedback fires on the user's behalf — not typed by them.
  if (t.startsWith('Stop hook feedback')) {
    return { kind: USER_KINDS.SYSTEM, from: 'Hook', body: t.replace('Stop hook feedback:', '').trim() };
  }

  const own = _ownPrompt(t);
  if (own) return own;

  // Post-compaction summary, re-injected as a user turn on continue.
  if (t.startsWith('This session is being continued')) {
    return { kind: USER_KINDS.SYSTEM, from: 'Session continued', body: t };
  }

  // --- #192: a command's OUTPUT, which the user did not type -----------------
  // `/compact`'s own stdout (plus, on this fleet, our hook's JSON reply) lands as
  // a `role:user` turn and read as HUMAN — so the chat lens showed it in a "You"
  // bubble and the recap reported it as the user's last prompt, in a
  // just-compacted session, which is precisely when a recap is reached for.
  //
  // Measured 2026-08-31 over 1066 transcripts / 3902 `role:user` turns: 61 turns
  // LEAD with this tag, all 61 classified human, NONE carries `isMeta` (so
  // #163's structural backstop misses it) and NONE carries a `<command-name>`
  // (so the branch below misses it too). It sits in the gap between the two.
  //
  // ANCHORED, never a substring test. Exactly one turn in that corpus contains
  // the tag without leading on it, and it is a genuine prompt — one asking how
  // this very label is decided. An `includes` would have reclassified the
  // question as its own answer. That is #138's rule (our own text is a live
  // input) showing up in the corpus rather than in theory.
  //
  // SYSTEM RATHER THAN COMMAND, forced by the consumer. `conversation_view.dart`
  // maps the wire's `command` onto `UserTurnKind.human` on purpose — a slash
  // command IS the user's own turn, and #32's collapsed chip renders on that
  // branch — so publishing `command` here would leave the reported bubble
  // untouched. A NEW kind would be worse: `userTurnKindFromWire` yields null for
  // anything it does not recognise, the client falls back to its weaker Dart
  // twin, and the turn reads as human again — shipping the bug to every client
  // not yet rebuilt. `system` is the one verdict that already renders muted and
  // left-aligned on the CURRENT companion, so this fix needs no client release.
  if (t.startsWith('<local-command-stdout')) {
    const body = stripAnsi(t.replace(COMMAND_TAG_RE, ' '))
      .replace(/\s+/g, ' ')
      .trim();
    return { kind: USER_KINDS.SYSTEM, from: 'Command output', body };
  }

  // A slash command. THE trap this module exists to avoid: `/compact` and friends
  // land as ordinary user turns, and the newest user turn in a just-compacted
  // session is almost always one of them. Matched by the tag OR by the caveat
  // prose, because the caveat arrives without the tag when the command produced
  // stdout.
  if (t.startsWith('<local-command-caveat') || t.startsWith('<command-name>') ||
      t.startsWith('Caveat: The messages below were generated by the user while running local commands')) {
    const name = ((COMMAND_NAME_RE.exec(t) || [])[1] || '').trim();
    const body = t.replace(COMMAND_TAG_RE, ' ').replace(/\s+/g, ' ').trim();
    return { kind: USER_KINDS.COMMAND, from: name ? `/${name.replace(/^\//, '')}` : 'command', body };
  }

  // Looks human. Strip the reminder blocks that ride along with real prompts —
  // they are injected context, not part of the sentence the user wrote.
  const body = paste.text.trim();
  if (!body) {
    // The turn was nothing BUT injected context. Not a prompt.
    return { kind: USER_KINDS.SYSTEM, from: 'Context', body: '' };
  }
  // --- #163: the injection with NOTHING to sniff -----------------------------
  // A skill is expanded into a `role:user` turn carrying the WHOLE SKILL.md and
  // no wrapper at all, so every signature above misses it and it read as a
  // prompt: the chat lens labelled 142 KB of skill instructions "You" and the
  // recap reported it as the user's last sentence. Content-signature sniffing is
  // WHY it was missed — it is the one injection with no signature — so the
  // answer has to be structural. The transcript record carries the harness's own
  // `isMeta` flag, and the caller passes it down.
  //
  // Re-measured 2026-08-26 over 803 transcripts / 3153 `role:user` turns:
  // 648 `isMeta:true` (51 bare skill bodies, 222 reminder-only, 375 other
  // injections — `[Image: …]` notes, `## Context Usage`, effort-level notes,
  // `Continue from where you left off.`) and 2505 `isMeta:false`, of which 2363
  // are genuine prompts. **Not one genuine prompt carries the flag**, and not one
  // bare skill body lacks it. Two of the skill bodies do not open with
  // `Base directory for this skill:` at all, which is the argument for the flag
  // over a fourth signature.
  //
  // DELIBERATELY LAST. A content signature that matched already NAMED its source
  // ('Hook', the teammate's id, the command) and `meta` can only say "the harness
  // put this here" — never trade a name for a shrug. It is also why the flag
  // COMPLEMENTS the command branch instead of replacing it: all 142
  // `<command-name>` trios in that corpus are `isMeta:FALSE`, contrary to what
  // #163's own text assumed.
  if (isMeta) return { kind: USER_KINDS.META, from: 'Injected', body };
  return { kind: USER_KINDS.HUMAN, from: '', body };
}

/// The kind of an already-parsed turn object, preferring the verdict the parser
/// recorded on it (`turn.userKind`, which is the only thing that has seen the
/// record's `isMeta`) and falling back to classifying its text.
///
/// The fallback is not defensive padding: only the Claude adapter reads `isMeta`,
/// so a Codex rollout turn — and any page produced before this shipped — carries
/// no field at all and must behave exactly as it did before.
function kindOfTurn(turn) {
  if (!turn) return USER_KINDS.SYSTEM;
  if (typeof turn.userKind === 'string' && _KNOWN_KINDS.has(turn.userKind)) return turn.userKind;
  return classifyUserTurn(turn.text).kind;
}

/// The text the USER actually typed to produce this `role:user` turn, or `''`
/// when they typed nothing (a teammate message, a notification, hook feedback, a
/// compaction summary, a command's local output, or a turn that was pure
/// injected context).
///
/// This is what an optimistic "Queued" echo in the chat lens compares itself
/// against (#149). The raw turn text CANNOT serve: a real prompt arrives with
/// `<system-reminder>` blocks stapled on, and a typed slash command arrives as a
/// tag trio, so equality against the raw text never fires and the badge never
/// clears.
///
/// **It is not [classifyUserTurn]'s `body` either, and that is the trap.** `body`
/// means "readable text", so for a command it folds the `<command-message>` prose
/// in alongside the name: the real turn for `/compact` reads `"/compact compact"`,
/// and with args `"/compact compact focus on the parser"` for something the user
/// typed as `/compact focus on the parser`. Comparing against `body` fails just
/// as reliably as comparing against the raw text.
///
/// **Nor is it `from` + args.** Measured across every transcript on this machine,
/// the trio arrives in EITHER order — 59 turns lead with `<command-name>` (the
/// harness-generated `/compact`, `/clear`) and 29 lead with `<command-message>`
/// (the ones a human actually typed, which is where the args live).
/// `classifyUserTurn`'s command branch is anchored on `<command-name>` alone, so
/// the message-first shape never reaches it: it classifies as `human` with the
/// raw XML as its body, and `from` is `''`. Since the message-first shape is
/// precisely the user-typed `/name <text>` that gets queued, the extraction has
/// to accept both orders.
///
/// **But it accepts them ANCHORED, and bare presence was a bug.** Testing only
/// whether the text CONTAINS a `<command-name>` reports a slash command for any
/// turn that merely QUOTES one — and the turns that quote one are exactly the
/// ones nobody typed. Of the 97 turns on this machine carrying a `<command-name>`,
/// 88 open with `<command-name>` or `<command-message>` and all 88 are genuine;
/// the other 9 are teammate messages and post-compaction summaries quoting a
/// trio, and unanchored presence reported every one of them as a typed command.
/// That both loses the real sentence and hands the echo a key that can never
/// match, which is #149 again for that class of input.
///
/// `<local-command-caveat>` is deliberately NOT part of the anchor: 62 turns open
/// with it and ZERO of them carry a trio, so admitting them would only add turns
/// that find no name and fall through anyway.
///
/// Deliberately does NOT change how a turn is CLASSIFIED. Re-anchoring the
/// command branch would flip those 29 message-first turns from `human` to
/// `command`, and they are genuine prompts — the recap would stop reporting them.
///
/// [opts] is forwarded to [classifyUserTurn] — so a turn the harness marked
/// `isMeta` yields `''` here for free (#163). The slash-command branch below runs
/// FIRST and is deliberately not gated on the flag: a command the user typed is
/// still something they typed, whatever the record says about the turn. The
/// `isCompactSummary` flag (#333) is the exception and is checked before it — a
/// summary is never something anyone typed, and it can quote a command.
function typedTextOf(text, opts = {}) {
  const raw = typeof text === 'string' ? text : '';
  const t = raw.trimStart();

  // #333 — a compaction summary was typed by nobody, whatever it opens with. It
  // must be checked BEFORE the slash-command branch below: a summary restates the
  // conversation, so it can open with a command trio, and that branch would then
  // report the restated `/clear` as typed — a `system` turn carrying a typedText
  // that a Queued `/clear` echo would match.
  if (opts && opts.isCompactSummary) return '';

  // A slash command the user typed, in either tag order — but only when the trio
  // OPENS the turn. A trio anywhere else is one being quoted, not one being run.
  if (t.startsWith('<command-name>') || t.startsWith('<command-message>')) {
    const name = ((COMMAND_NAME_RE.exec(t) || [])[1] || '').trim();
    if (name) {
      const slash = `/${name.replace(/^\//, '')}`;
      const args = _innerTag(t, 'command-args');
      return args ? `${slash} ${args}` : slash;
    }
  }

  // Everything else: only a genuine human turn carries typed text, and it is the
  // body with the reminder blocks already stripped.
  const { kind, body } = classifyUserTurn(raw, opts);
  return kind === USER_KINDS.HUMAN ? body : '';
}

module.exports = {
  classifyUserTurn,
  unwrapPastes,
  readablePrompt,
  bodyOfTurn,
  kindOfTurn,
  typedTextOf,
  USER_KINDS,
  HANDOFF_PROMPT_TAG,
  MAINTENANCE_PROMPT_TAG,
  CHECKIN_PROMPT_TAG,
  SUPERVISOR_PROMPT_TAG,
  DUET_PROMPT_TAG,
  DUET_ASK_PROMPT_TAG,
  DUET_ANSWER_PROMPT_TAG,
  USAGE_FREEZE_PROMPT_TAG,
  TASK_NOTIFICATION_OPEN,
};
