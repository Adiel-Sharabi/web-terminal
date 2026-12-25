/// Session screen — the native web-UI replacement (owner pivot): a real
/// terminal over WebSocket using `xterm`, plus the attention/reconnect
/// affordances from spec §2/§3 adapted to a single always-visible terminal
/// rather than a modal sheet.
///
/// INPUT MODEL (owner feedback: typing directly into the xterm view is
/// unusable — no IME/autocomplete/swipe): compose-first, mirroring
/// `composeMode` in `C:\dev\web-terminal-shadow\app.html`. A real `TextField`
/// (see [ComposeBar]) is the primary input; the terminal itself becomes a
/// read-only view (no on-screen keyboard on tap) unless the user flips to
/// "raw mode" for direct terminal typing (vim, TUIs, Claude's arrow menus).
library;

import 'dart:async';
import 'dart:convert';
import 'dart:io' show Platform;

import 'package:desktop_drop/desktop_drop.dart';
import 'package:file_selector/file_selector.dart' show XFile, openFiles;
import 'package:flutter/foundation.dart' show immutable, kIsWeb, listEquals;
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:image/image.dart' as img;
import 'package:image_picker/image_picker.dart';
import 'package:pasteboard/pasteboard.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:url_launcher/url_launcher.dart';
import 'package:xterm/xterm.dart';

import 'mission_control/question_panel.dart' show McQuestionScope;
import 'mission_control/session_cards_chip.dart';
import '../api/agent_catalog.dart';
import '../api/api_client.dart';
import '../api/models.dart';
import '../services/command_policy.dart';
import '../services/desktop_alert_service.dart';
import '../services/dictation_service.dart';
import '../services/detach_window_service.dart';
import '../services/notification_service.dart';
import '../services/question_draft_store.dart';
import '../services/favorite_toggle.dart';
import '../services/session_repository.dart';
import '../services/session_selection.dart';
import '../services/speech_service.dart';
import '../theme/app_theme.dart';
import '../util/terminal_write.dart';
import '../theme/status_colors.dart';
import '../util/agent_turn.dart';
import '../util/attach_overlap.dart';
import '../util/scrollback_window.dart';
import '../util/session_draft.dart';
import '../util/session_tree.dart';
import '../util/terminal_links.dart';
import '../util/terminal_tail.dart';
import '../widgets/attach_source_sheet.dart';
import '../widgets/compose_bar.dart';
import '../widgets/dictation_controls.dart';
import '../widgets/notify_bell.dart';
import '../widgets/conversation_view.dart';
import '../widgets/disconnect_hairline.dart';
import '../widgets/format_utils.dart';
import '../widgets/question_overlay.dart';
import '../widgets/session_meta_bar.dart';
import '../widgets/session_action_sheet.dart';
import '../widgets/status_dot.dart';
import '../widgets/submit_unconfirmed_banner.dart';
import '../widgets/terminal_tail_strip.dart';
import '../widgets/terminal_key_strip.dart';
import '../widgets/app_bottom_sheet.dart';
import '../widgets/session_family.dart' show FamilyStrip;
import '../services/ui_events.dart';

/// #194 Part 1 -- how often the chat lens's terminal-tail strip may recompute.
/// A ceiling on a hot path, not a delay anyone can perceive: the strip exists
/// for a terminal that has STOPPED, so only the last state matters.
const Duration _kTerminalTailThrottle = Duration(milliseconds: 250);

/// Max send-history entries kept per session (matches the web compose bar).
const int _kMaxHistory = 50;

/// Whether the app-bar overflow menu's "Fork session" item should be enabled
/// for [session] — only Claude sessions (a `claudeSessionId`) can be forked.
/// Pulled out as a pure function so the enable/disable rule is testable
/// without pumping the whole screen.
bool canForkFromMenu(Session session) => session.claudeSessionId != null;

/// How much scrollback to replay into the terminal on attach, in UTF-16 code
/// units — the unit `GET /api/sessions/:id/scrollback` slices in.
///
/// Sized against the terminal's own 5000-line buffer and the server's 512 KB
/// range cap. Live sessions measure ~110 bytes per line once an agent TUI's
/// escape sequences are counted, so this is roughly 2 400 lines: a real history
/// to scroll through, and still well inside both limits.
const int kScrollbackReplayBytes = 262144;

/// Pause between deepening steps, so this stays background work and never
/// competes with live output for the main isolate.
const Duration kScrollbackDeepenGap = Duration(milliseconds: 900);

/// Ceiling on the terminal's line buffer once deepened. Memory is not the
/// binding constraint here (latency is), but unbounded is not a design.
const int kScrollbackMaxLines = 100000;

/// Whether [session] runs an AI agent that keeps a transcript, and so can have a
/// Chat lens at all. Pure, for the same reason as [canForkFromMenu].
///
/// `agent` is the server's answer — `null` means a plain shell, which has no
/// conversation to show. `claudeSessionId` is the pre-`agent` fallback so a session
/// served by an OLDER server still gets its Chat lens.
///
/// Gating on `claudeSessionId` alone hid Chat for every Codex session: only Claude
/// records a conversation id, yet the transcript is fetched by `session.id` and never
/// needs one.
bool sessionKeepsTranscript(Session? session) =>
    session != null &&
    (session.agent != null || session.claudeSessionId != null);

/// Whether a transcript 404 means this session has NO transcript — or merely none
/// YET. Pure, for the same reason as [sessionKeepsTranscript].
///
/// A brand-new agent session 404s until its first turn writes a conversation, so
/// treating that first miss as final disqualifies the Chat lens for the whole life of
/// the screen — the same "no chat options on a new session" the create-response fix
/// addresses, arrived at one step later (#119).
///
/// Once the server has published a conversation id ([Session.agentSessionId]) the
/// conversation demonstrably exists on disk, so a 404 is a real resolution failure —
/// #117's agent-left-its-spawn-cwd — and falling back to Terminal is right: an empty
/// Chat lens over a live session is the worse of the two wrong answers.
bool noTranscriptIsFinal(Session? session) =>
    !sessionKeepsTranscript(session) || session!.agentSessionId != null;

/// The compose (text input) bar is ALWAYS shown. It sends straight to the PTY in
/// the Terminal lens and to Claude in the Chat lens, so it is the one input path
/// that works in every state — touch (where typing into the xterm view has no
/// IME/soft-keyboard) and desktop alike, with or without Chat, connected or not.
///
/// Earlier versions hid it in raw mode so the user could type directly into the
/// terminal, gated on lens/chat/platform. Every such rule left some real session
/// stranded with no usable input (compose gone AND the terminal line
/// read-only/unfocused) — reported repeatedly (#43). Raw mode now controls ONLY
/// whether the TERMINAL additionally accepts direct keystrokes
/// (readOnly/hardwareKeyboardOnly on the TerminalView), never whether an input
/// exists at all. Kept as a named predicate so the "always an input" invariant
/// has one enforceable home.
bool composeBarVisible() => true;

/// Whether the terminal view takes input directly — keys straight to the PTY and
/// a tap raises the keyboard — which is true exactly when the Terminal lens is
/// showing, on every platform. This mirrors the web client, whose xterm view is
/// never read-only and forwards every key to the socket (`app.html` term.onData
/// → sendInput → ws.send); only Alt+V / Ctrl+V / Ctrl+C are skimmed off.
///
/// Deliberately NOT tied to `_rawMode`: that flag defaulted OFF on phones, which
/// left the terminal `readOnly` there, so tapping it did nothing and Claude's TUI
/// selector could not be answered by typing. `_rawMode` now only decides whether
/// the terminal AUTO-grabs the keyboard. Gating on the lens also keeps the
/// offstage terminal from taking keys while Chat is showing. Pure + testable so
/// the "terminal lens is always live" invariant has one enforceable home.
bool terminalAcceptsInput(String activeLens) => activeLens == 'terminal';

/// The single answer to "which lens should be showing right now" (#130).
///
/// `_activeLens` used to have FOUR independent writers: the user's persisted
/// choice, a recomputation derived from availability, and two transient
/// overrides that pinned Terminal — a live '/' line (whose menu renders in the
/// terminal) and raw mode (direct terminal typing). The recomputation ran on
/// EVERY session update — every poll and every `/ws/notify` frame — and knew
/// nothing about the overrides, so it wrote them straight back out. Start a '/'
/// command in Chat and a few seconds later a routine refresh yanked the view
/// back to Chat mid-keystroke, which is exactly the reported cadence.
///
/// Same family as #111: a decision taken at T undone by a callback at T+Δ that
/// never learned about it. The fix is NOT another guard bolted onto the
/// recomputation — it is making the overrides INPUTS to one resolver instead of
/// competing writes, so there is nothing left to clobber and no write ordering
/// to get wrong.
///
/// Precedence, highest first:
///  1. Chat unavailable → Terminal. There is no other lens to show.
///  2. Either pin → Terminal.
///  3. The user's explicit past choice, else Chat.
///
/// Restoring is a CONSEQUENCE, not a step: when a pin clears, the resolver
/// simply stops answering Terminal and lands on the same lens the old
/// `_lensBeforeLive` snapshot held — without the staleness a snapshot carries.
/// That is why the snapshot field is gone rather than merely guarded.
///
/// The pins are deliberately separate from the state that raised them: an
/// explicit lens toggle CLEARS them (the user has spoken) while `_rawMode`
/// itself stays on, which is what keeps "tap Chat while raw mode is on" working
/// — a hard pin on `_rawMode` would strand the user in Terminal for the life of
/// the session. Pure so the rule has one enforceable, testable home.
String resolveActiveLens({
  required bool chatAvailable,
  required String? persistedLens,
  required bool liveSlashPin,
  required bool rawModePin,
}) {
  if (!chatAvailable) return 'terminal';
  if (liveSlashPin || rawModePin) return 'terminal';
  return persistedLens ?? 'chat';
}

/// How long a submitted prompt stays restorable (#179). The worker reports a
/// failure inside its `submitConfirm.timeoutMs` (8s, `lib/agents.js`) or never
/// reports at all, so a prompt still pending well past that window provably
/// LANDED — and holding it any longer only leaves something for a later,
/// unrelated event to restore by mistake. Silence is success.
const Duration kSubmitPendingGrace = Duration(seconds: 20);

/// The sentence to show for one dropped write (#208).
///
/// PURE, AND TOP-LEVEL, FOR THE REASON [resolveSubmitUnconfirmedReaction] IS. The
/// exhaustive `switch` over [InputDropReason] makes ADDING an origin a compile
/// error, which is a real gate — but it says nothing about whether each origin is
/// mapped to the RIGHT sentence. Swap the two arms and #208's defect returns exactly
/// inverted: an eviction reads "too large", a cap refusal reads "no room left", and
/// every test still passes. Buried in a State method that needed a pumped widget to
/// reach, nothing would have caught that. Out here it is three lines to assert.
///
/// The two SIZE origins share a sentence deliberately. Whether the server refused
/// the write (#193) or this client refused it first (#204) changes nothing the user
/// can act on, and inventing a distinction they cannot use is its own kind of noise.
///
/// **"characters" is approximate, and chosen as the least wrong option.**
/// [InputDrop.length] is `String.length`, i.e. UTF-16 code units, so a non-BMP glyph
/// (an emoji, a CJK extension character) counts two. "bytes" — which `app.html` still
/// says for the same event, and which the wire field is misnamed after — is not
/// approximate but flatly wrong, since these are not bytes in any encoding. Aligning
/// `app.html` is a SERVER-side change and is deliberately not smuggled into a
/// companion-only diff; the divergence is recorded here rather than left to be
/// discovered.
String inputDropMessage(InputDrop drop) => switch (drop.reason) {
      InputDropReason.tooLarge =>
        'Some input was too large to send (${drop.length} characters) and was '
            'dropped. Try sending it in smaller pieces.',
      InputDropReason.bufferFull =>
        'The connection was down and there was no room left to hold what you '
            'typed (${drop.length} characters), so it was dropped. Send it again.',
    };

/// The outcomes [resolveSubmitUnconfirmedReaction] can return.
enum SubmitUnconfirmedOutcome {
  /// No event newer than the last one this screen already handled — nothing
  /// to do. Guards a routine `sessions` re-emission (any poll, any other
  /// session's event) from replaying an event this instance already acted on.
  unchanged,

  /// A new event arrived, but not for a submit THIS client made — no local
  /// text to restore or announce. Covers a session opened on a second device
  /// or window that never itself submitted anything (#179's "this client is
  /// the one that submitted it" rule — the wire frame carries no client
  /// identity to test instead, so this is answered entirely from local state).
  notMine,

  /// A new event arrived for a submit this client made — [text]/[restore]
  /// say what to do with it.
  mine,
}

/// The result of [resolveSubmitUnconfirmedReaction].
@immutable
class SubmitUnconfirmedReaction {
  const SubmitUnconfirmedReaction._(this.outcome, {this.text, this.restore = false});
  const SubmitUnconfirmedReaction.unchanged() : this._(SubmitUnconfirmedOutcome.unchanged);
  const SubmitUnconfirmedReaction.notMine() : this._(SubmitUnconfirmedOutcome.notMine);
  const SubmitUnconfirmedReaction.mine({required String text, required bool restore})
      : this._(SubmitUnconfirmedOutcome.mine, text: text, restore: restore);

  final SubmitUnconfirmedOutcome outcome;

  /// This client's own copy of the prompt the event is reporting on — only
  /// set for [SubmitUnconfirmedOutcome.mine]. The wire frame itself carries
  /// no text (see `lib/submit-confirm.js`'s header on the server).
  final String? text;

  /// Whether [text] should actually be written into the compose bar — only
  /// meaningful for [SubmitUnconfirmedOutcome.mine]. `false` means a newer
  /// draft was already there and must not be clobbered (#179's
  /// non-destructive rule), NOT that there is nothing to restore.
  final bool restore;
}

/// #179's compose-bar recovery, as a pure decision — pulled out of
/// `_SessionScreenState._checkSubmitUnconfirmed` the same way #130 pulled
/// [resolveActiveLens] out of the lens recomputation, so the rule is testable
/// without a live `SessionScreen` (which needs a real ApiClient/WS stack —
/// see `session_screen_copy_shortcut_test.dart`'s note on why that is out of
/// scope for a unit test).
///
/// [eventAt] is `SessionRepository.submitUnconfirmedAt(id)` for THIS session;
/// `null`, or equal to [lastHandledAt], means nothing new happened.
/// [pendingText] is this client's own copy of what it last submitted here
/// (`null` if it never submitted, or already consumed an earlier event).
/// [composeIsEmpty] gates ONLY the restore, never the notice itself — a user
/// who already started retyping keeps their new draft untouched AND still
/// learns their old prompt did not land (see [SubmitUnconfirmedReaction.restore]).
SubmitUnconfirmedReaction resolveSubmitUnconfirmedReaction({
  required int? eventAt,
  required int? lastHandledAt,
  required String? pendingText,
  required bool composeIsEmpty,
  int? lastSubmitAt,
}) {
  if (eventAt == null || eventAt == lastHandledAt) {
    return const SubmitUnconfirmedReaction.unchanged();
  }
  if (pendingText == null) return const SubmitUnconfirmedReaction.notMine();
  // The event is stamped when the submit CR went out, so an `at` that PREDATES
  // this client's own last submit is reporting on something else entirely —
  // typically an entry the repository has been holding since before this screen
  // existed (it has no "confirmed" frame to clear itself on). Restoring on that
  // would put a prompt that landed perfectly back into the box seconds after a
  // successful send, and invite the user to run it twice. Found in review.
  if (lastSubmitAt != null && eventAt < lastSubmitAt) {
    return const SubmitUnconfirmedReaction.notMine();
  }
  return SubmitUnconfirmedReaction.mine(text: pendingText, restore: composeIsEmpty);
}

/// The result of [resolveStickyModifierInput]: what a compose-field text
/// change should do while a sticky Ctrl or Alt key is armed.
class StickyModifierReaction {
  const StickyModifierReaction.consumed({
    required this.controlByte,
    required this.restoredText,
    required this.restoredOffset,
  }) : consumed = true;

  const StickyModifierReaction.passthrough()
      : consumed = false,
        controlByte = null,
        restoredText = null,
        restoredOffset = null;

  /// `true` when exactly one new character was consumed as a control byte —
  /// the caller must send [controlByte] and put the field back to
  /// [restoredText] with the caret at [restoredOffset]. `false` means "do
  /// nothing here", i.e. leave the compose field exactly as the user changed it.
  final bool consumed;
  final String? controlByte;
  final String? restoredText;
  final int? restoredOffset;
}

/// Decides what a compose-field text change should do while sticky Ctrl or Alt
/// is armed (the key strip's on-screen modifier toggle: hold it, tap a letter,
/// get one control byte — the same job a physical keyboard chord does). Pulled
/// out of `_onComposeChanged` as a pure function for the same reason
/// [resolveSubmitUnconfirmedReaction] was: testable without a live
/// `SessionScreen`.
///
/// **Only ever consumes a SINGLE new character (#193).** The caller already
/// gates this on [text] being longer than [prevText]; for ordinary typing that
/// difference is exactly one character, and the old inline version assumed it
/// always was — it found the first differing character, read it as THE typed
/// key, and restored the field to [prevText]. But a PASTE (including the key
/// strip's own Paste button, which sets the compose value directly and fires
/// this same listener) inserts many characters in one change, and treating
/// only the first of them as a control code silently discarded the rest —
/// there was no sign anything had been lost. So a multi-character insertion
/// gets [StickyModifierReaction.passthrough]: nothing is sent as a control
/// byte, and the caller lets the whole insertion stand as ordinary compose
/// text. Sticky should still be disarmed either way — "the next keystroke"
/// has now happened one way or another, and leaving it armed would swallow a
/// later, unrelated character instead — but that decision belongs to the
/// caller, which owns the `setState`.
///
/// **A ONE-character paste is consumed as a control byte too — deliberately,
/// not an oversight.** A length-difference of exactly 1 is what this function
/// (and the caller's gate) uses to recognise "a keystroke" at all, and a
/// single pasted character produces the identical delta a real keypress
/// would — there is no signal anywhere in a [TextEditingValue] that
/// distinguishes "the user typed X" from "the user pasted the one-character
/// string X". Getting this wrong occasionally (a one-char paste while sticky
/// happens to be armed) is the accepted cost of getting the common case (a
/// real multi-character paste) right; there is no way to have both.
StickyModifierReaction resolveStickyModifierInput({
  required String prevText,
  required String text,
  required bool ctrlSticky,
}) {
  if (text.length != prevText.length + 1) {
    return const StickyModifierReaction.passthrough();
  }
  var i = 0;
  while (i < prevText.length && text.codeUnitAt(i) == prevText.codeUnitAt(i)) {
    i++;
  }
  // #200 Finding 5 — a length delta of +1 alone is not proof of a single
  // inserted character: selecting "cd" out of "abcd" and pasting "xyz" also
  // nets +1 (4 -> 5). Without this check the loop above reads the
  // replacement's first new character as THE typed key and restores the
  // field to "abcd", discarding "yz" along with the fact that two characters
  // were removed. A genuine single-character insertion at `i` leaves
  // everything after it unchanged; a replacement does not.
  if (text.substring(i + 1) != prevText.substring(i)) {
    return const StickyModifierReaction.passthrough();
  }
  final ch = text[i];
  return StickyModifierReaction.consumed(
    controlByte:
        ctrlSticky ? String.fromCharCode(ch.codeUnitAt(0) & 0x1f) : '\x1b$ch',
    restoredText: prevText,
    restoredOffset: i,
  );
}

/// True on desktop platforms (a real hardware keyboard). One definition so the
/// raw-mode default, the '/' live-stream gate (#28), and image-paste routing
/// all read the same rule.
bool isDesktopPlatform() =>
    !kIsWeb && (Platform.isWindows || Platform.isMacOS || Platform.isLinux);

/// Whether the live terminal should take raw hardware key events only (no IME
/// text-input connection). True unless the terminal is [live] on a non-[desktop]
/// (mobile) platform, which needs the IME path for its soft keyboard.
///
/// #46: xterm-4.0.0's IME path submits Enter only via `onAction(done)`, but its
/// text connection is configured `TextInputAction.newline`. On a desktop
/// hardware keyboard, Enter fires `performAction(newline)` — which xterm drops —
/// and the raw KeyEvent is swallowed by the connection, so it never reaches
/// `keyInput(TerminalKey.enter)`: the typed prompt parked until the key-strip
/// Enter (a lone `\r`) was tapped. Desktop has no soft keyboard, so hardware-only
/// routes Enter as a KeyEvent → `keyInput(enter)` → `\r` and it submits (tap
/// still focuses the view). Mobile keeps the IME path: a soft keyboard commits
/// Enter as inserted `'\n'` text, which [terminalOutputToPty] maps to `\r`.
bool terminalHardwareKeyboardOnly({
  required bool live,
  required bool desktop,
}) => !live || desktop;

/// Whether the terminal/PTY is the active input target — the state in which
/// hardware Tab and arrows should drive Claude's TUI (its `/status` tabs, menus,
/// and the multi-question phase) instead of moving focus between the app's
/// on-screen buttons. True in the Terminal lens ([lensLive]), and whenever the
/// interactive-question overlay is up ([questionUp] — Claude's question TUI is
/// live in the terminal beneath it). #50: the compose bar (the always-present
/// input that normally holds focus) forwards Tab/arrows to the PTY when this is
/// true, mirroring the web client where every key reaches the socket. Pure so
/// the rule has one enforceable, testable home.
bool terminalIsActiveTarget({
  required bool lensLive,
  required bool questionUp,
}) => lensLive || questionUp;

/// Whether a compose buffer that just became '/'-prefixed should switch to the
/// live slash-stream (mirroring Claude's own slash menu, which renders + narrows
/// in the terminal as you type). Enabled on EVERY platform: it's the real menu
/// (SSOT — no hardcoded command list), same as the web app and mobile. It was
/// once suppressed on desktop because flipping to the Terminal lens hid the
/// compose bar and stranded the user (#28); the compose bar is now always shown,
/// so that reason is gone and desktop gets the same live autocomplete — the caller
/// records the prior lens and restores it once the command is sent. Pure so the
/// gate is testable.
bool slashStartsLiveStream(String text) => text.startsWith('/');

/// Where an Alt+V clipboard-image paste should land: the chat compose field
/// (when the Chat lens is active — the terminal is offstage there — or the
/// compose field holds focus), else straight to the terminal PTY (raw typing).
/// Makes Alt+V work while composing in chat (#29) with no regression to the
/// terminal path. Pure so the routing is testable.
bool pasteImageIntoCompose({
  required String activeLens,
  required bool composeFocused,
}) => activeLens == 'chat' || composeFocused;

/// The exact bytes that submit a composed prompt to the PTY, INCLUDING the
/// trailing submit CR, as ONE atomic frame — matching the web client
/// (`app.html` composeSend). Single-line → `text\r`. Multi-line → bracketed
/// paste (`ESC[200~ … ESC[201~`) with interior newlines as CR and any existing
/// paste markers stripped (so user content can't close the wrapper early), then
/// the submit `\r` AFTER the close marker.
///
/// Sending the body and its `\r` together — not as a delayed second write — is
/// the #44 fix: the old split (`_submitToPty` wrote the body, then `\r` 90ms
/// later) could lose the `\r` when `_connection` was nulled on background or
/// replaced by a reconnect in that gap, leaving the text on the shared PTY input
/// line unsent (it then "vanished" from chat when the optimistic echo timed out).
///
/// A TRAILING newline is stripped first: the desktop compose field displays
/// multiple lines, and on Windows a maxLines>1 TextField inserts a newline on the
/// submitting Enter before the send fires, so a plain "hello" prompt reaches here
/// as "hello\n". Without stripping it, that single-line prompt goes out as a
/// bracketed paste whose submit CR Claude's TUI absorbs — the text parks in the
/// input line unsent. Interior newlines (a genuine multi-line prompt) are kept.
/// Pure so the payload is exhaustively testable.
/// [forcePaste] wraps a SINGLE-line body in bracketed paste too. Staged
/// attachments (#29/#90) need it: one lone file path has no interior newline,
/// but it must still arrive as a paste — that is what makes Claude treat it as
/// an attached file rather than as typed prose.
/// The inner content of a bracketed paste: paste markers removed so nothing in
/// the body can close the wrapper early, and newlines carried as CR.
///
/// **The strip LOOPS until stable, and that is not belt-and-braces.** One pass
/// is defeated by a body that spells a marker across another one: given
/// `a ESC[2 ESC[200~ 01~ b`, deleting the inner `ESC[200~` leaves `ESC[2` and
/// `01~` adjacent — reconstituting `ESC[201~`, which closes the wrapper early.
/// Everything after it is then typed at the prompt rather than pasted, and a
/// bare CR in that remainder SUBMITS. Same shape as a naive `../` strip being no
/// defence against `....//`.
String _pasteInner(String body) {
  final marker = RegExp('\x1b\\[2(?:00|01)~');
  var safe = body;
  String prev;
  do {
    prev = safe;
    safe = safe.replaceAll(marker, '');
  } while (safe != prev);
  return safe.replaceAll(RegExp(r'\r?\n'), '\r');
}

String buildComposeSubmission(String val, {bool forcePaste = false}) {
  val = val.replaceFirst(RegExp(r'[\r\n]+$'), '');
  if (forcePaste || val.contains('\n')) {
    return '\x1b[200~${_pasteInner(val)}\x1b[201~\r';
  }
  return '$val\r';
}

/// Several file paths delivered to the RAW terminal as ONE bracketed paste, and
/// deliberately with **no** submit CR (#90).
///
/// Two things make this its own function rather than a loop of per-file frames.
/// One frame, because consecutive pastes land in a single PTY read and the agent
/// TUI folds them — a multi-select pick used to deliver only its FIRST image for
/// exactly the reason a multi-file drop did. And no trailing CR, because this
/// destination is the user's own prompt line: they type behind the paths and
/// press Enter themselves, so submitting here would send a half-written message.
String buildPastedPaths(List<String> paths) {
  if (paths.isEmpty) return '';
  return '\x1b[200~${_pasteInner(paths.join('\n'))}\x1b[201~';
}

/// The exact bytes a compose submit puts on the wire, given the staged
/// attachment [paths] and the typed [text] (#90).
///
/// This is the SSOT for "how do an attachment and a prompt share a submit", and
/// it is a named function rather than three lines inside `_sendCompose` because
/// the bug it fixes was invisible to a test of [buildComposeSubmission] alone:
/// the old code sent one bracketed-paste frame PER attachment and then the
/// prompt, and both defects that produced live only in that composition.
///
/// Measured against a real Claude TUI with `scripts/rig/probe-paste-file.js`:
///   * consecutive bracketed pastes arrive in ONE PTY read and the TUI folds
///     them, so with two dropped files only the FIRST path survived ("Only one
///     of the two reached me in the message" — Claude, on the repro);
///   * nothing separated a paste from what followed, so the prompt fused onto
///     the last path: `…1785762257992-report.pdfName both files I attached.` — a
///     path naming no file, glued to a mangled prompt.
///
/// One paste with newline separators fixes both, keeps the single-frame
/// guarantee (#44), and needs no client-side timing — the worker still owns the
/// submit CR.
String buildAttachmentSubmission(List<String> paths, String text) =>
    buildComposeSubmission(attachmentSubmissionText(paths, text),
        forcePaste: paths.isNotEmpty);

/// #216 — THE SAME SUBMIT, AS TYPED TEXT: what the agent receives and what the
/// server republishes as a turn's `typedText`, without the bracketed-paste wrapper
/// or the submit CR.
///
/// It exists so the optimistic "Queued" echo (#31) and the bytes on the wire cannot
/// disagree about what was sent. They did: `_sendCompose` registered the echo with
/// the COMPOSE TEXT ALONE while this builder puts `paths + text` on the wire, so
/// `echoMatchesTurns` compared "Attach the official guide…" against
/// "…08UE230_JET_OSDP_Description_1.docx Attach the official guide…", never matched,
/// and left a muted `Queued` bubble beside the real turn — permanently, because #149
/// deliberately holds the echo timeout off while the agent is mid-turn, which is
/// exactly when a queued prompt is visible. Reported 2026-09-03: two `You` bubbles
/// for one send.
///
/// ONE OWNER, not a smarter matcher. A `startsWith`/suffix rule in
/// `echoMatchesTurns` would be a second copy of this composition rule living in
/// another file, and it would drift — which is #149's own lesson arriving one layer
/// further out. `normEcho` collapses whitespace runs, so the `\n` separators here
/// and in the agent's turn normalise to the same string.
///
/// The ORDER is the wire order and belongs to THIS shape only — paths first, then
/// the prompt. The live '/'-line's order is the other way round and has its own
/// function ([liveAttachmentSubmissionText]) for that reason, rather than a flag on
/// this one.
String attachmentSubmissionText(List<String> paths, String text) =>
    <String>[...paths, if (text.isNotEmpty) text].join('\n');

/// The exact bytes that commit a LIVE '/'-line carrying staged attachments (#110).
///
/// A '/'-line is the one submit whose text is ALREADY in the agent's prompt — it
/// streamed char by char as the user typed, so the menu could narrow. That is why
/// its commit is normally a bare `'\r'`, and it is exactly why attachments went
/// missing: the commit path returned at that `'\r'` and never reached the paste
/// that [buildAttachmentSubmission] does for every other submit, so the command
/// started a turn on its own and the images were cleared unsent.
///
/// So this sends the paths and NOT the text — re-sending the text would type the
/// command twice. Shape follows the measured #90 rule: ONE bracketed paste,
/// newline-separated, or a multi-file attach delivers only its first path. The
/// leading empty element puts a newline before the first path so it cannot fuse
/// onto the command text — the same fusion #90 measured when a prompt ran into a
/// path (`…report.pdfName both files I attached.`).
///
/// One frame including the CR, like every other compose submit (#44): the WORKER
/// owns the submit timing and splits that trailing CR off (#55), which is what
/// makes it land as Enter rather than as paste content.
String buildLiveAttachmentSubmission(List<String> paths) {
  if (paths.isEmpty) return '\r';
  return buildComposeSubmission(['', ...paths].join('\n'), forcePaste: true);
}

/// #216 — what a live '/'-line submit leaves in the agent's prompt, as typed text.
///
/// The mirror of [attachmentSubmissionText] for the one submit whose body is
/// already in the prompt: [command] streamed there character by character as the
/// user typed, and [buildLiveAttachmentSubmission] then appends the paths — so the
/// agent's turn reads `/cmd` THEN the paths, the opposite order to every other
/// compose submit. Registering the echo as the command alone left the same orphaned
/// `Queued` bubble whenever a '/'-line carried an attachment.
///
/// With no attachments this is just the command, which is what the echo has always
/// been — so the no-attachment case is byte-for-byte unchanged.
String liveAttachmentSubmissionText(String command, List<String> paths) =>
    <String>[command, ...paths].join('\n');

/// What a live '/'-line mirrors into the agent's TUI prompt (#55 §1).
///
/// A '/'-prefixed buffer streams to the PTY as you type so the agent's own slash menu
/// narrows. That prompt is ONE line, and the byte a newline would have to become there is
/// `\r` — the SUBMIT key. Mirroring it would fire the command, which is precisely what made
/// Enter submit a '/'-line on mobile (and Ctrl+Enter submit one on desktop) while both only
/// insert a newline in every other buffer. So newlines are dropped from the projection: the
/// menu still narrows, and nothing submits until Send (or a desktop Enter) says so.
/// Pure so it is testable on its own.
String composeLiveProjection(String val) => val.replaceAll('\n', '');

/// One chunk of the terminal's `onOutput`, translated to the bytes the PTY
/// should receive.
///
/// A soft keyboard commits Enter as literal text, not a key event: xterm's
/// `_onInsert` calls `charToTerminalKey('\n'.trim())`, i.e. `charToTerminalKey('')`,
/// which is null (length != 1), so it falls back to `terminal.textInput('\n')`
/// and a raw LF reaches the PTY. Claude's TUI inserts a newline in the prompt on
/// LF and submits only on CR, so the typed prompt just sat there until the
/// toolbar's Enter (`onKey('\r')`) was tapped. A hardware Enter never had this
/// problem — it routes through `keyInput(TerminalKey.enter)`, whose keytab entry
/// is `Enter-NewLine: "\r"` — and neither does the web client, whose xterm.js
/// `onData` yields `\r`.
///
/// Only a LONE LF is rewritten. `_pasteFromClipboard` routes `Terminal.paste`
/// through this same callback, where interior newlines are paste content and
/// must survive verbatim. Sticky Ctrl+J is intercepted before this runs.
String terminalOutputToPty(String data) => data == '\n' ? '\r' : data;

/// A terminal context-menu action (#49). Right-click on the terminal offers
/// these clipboard actions, matching the web client's long-press menu.
enum TerminalMenuAction { copy, paste, selectAll }

/// The context-menu actions to show for the terminal, given whether text is
/// currently selected. Copy needs a selection to act on; Paste and Select All
/// are always available (Paste's own no-op-on-empty-clipboard is handled by the
/// handler). Pure so the menu's contents are testable without a live terminal.
List<TerminalMenuAction> terminalContextMenuActions({
  required bool hasSelection,
}) => <TerminalMenuAction>[
  if (hasSelection) TerminalMenuAction.copy,
  TerminalMenuAction.paste,
  TerminalMenuAction.selectAll,
];

/// Selects the terminal's entire buffer (#49 — "Select All"), so the existing
/// copy path then yields the whole scrollback. Anchors span (0,0) → the last
/// cell of the last line; [TerminalController.setSelection] takes ownership of
/// the anchors. Factored out so the anchor math is unit-testable against a real
/// [Terminal] without any Flutter widgets.
void selectAllOnTerminal(Terminal terminal, TerminalController controller) {
  final buffer = terminal.buffer;
  final base = buffer.createAnchor(0, 0);
  final extent = buffer.createAnchor(terminal.viewWidth - 1, buffer.height - 1);
  controller.setSelection(base, extent);
}

/// Copies [controller]'s current selection out of [terminal] to the system
/// clipboard and clears it. The ONE clipboard-writing implementation for the
/// terminal (#49 menu Copy, the on-selection toolbar, and #52's Ctrl+C /
/// Ctrl+Shift+C shortcut all call this — no second `Clipboard.setData` path).
/// Returns the copied text, or `null` when nothing was selected (a no-op).
/// Takes the terminal + controller directly (no BuildContext) so it is
/// exercisable in a widget test against a real [Terminal]/[TerminalController].
String? copyTerminalSelection(Terminal terminal, TerminalController controller) {
  final selection = controller.selection;
  if (selection == null) return null;
  final text = terminal.buffer.getText(selection);
  Clipboard.setData(ClipboardData(text: text));
  controller.clearSelection();
  return text;
}

/// Whether a Ctrl+C (Cmd+C on macOS) key press on the terminal should copy the
/// selection instead of falling through to the terminal's normal handling of
/// that key — which sends SIGINT (`\x03`, #11) when nothing intercepts it.
///
/// Mirrors the web client's model (`app.html`: `(e.ctrlKey||e.metaKey) && isC
/// && term.hasSelection()`) — the Windows Terminal resolution of the same
/// physical key doing two jobs: **Ctrl+C copies when there IS a selection,
/// else it falls through to SIGINT.** Ctrl+Shift+C is an explicit, unambiguous
/// copy that never interrupts, selection or not — for the times a selection
/// exists but the plain combo feels ambiguous.
///
/// Desktop hardware-keyboard only (touch has #49's long-press menu instead).
/// Pure/testable without any widget — [desktop] and the modifier states are
/// passed in rather than read from `HardwareKeyboard`/`Platform` here.
bool terminalCopyShortcutTriggered({
  required bool desktop,
  required bool ctrlOrCmdPressed,
  required bool shiftPressed,
  required bool hasSelection,
}) {
  if (!desktop || !ctrlOrCmdPressed) return false;
  return shiftPressed || hasSelection;
}

/// #90 — whether a dropped file should be staged with an image thumbnail rather
/// than a named file chip.
///
/// Decided from the EXTENSION, not by decoding: this only chooses how the chip is
/// DRAWN, and a wrong guess costs a generic glyph, never a failed send — the file
/// is uploaded and its path delivered either way. Decoding every drop to find out
/// would make dropping a 2 GB archive expensive for a cosmetic answer.
///
/// Pure/testable, and deliberately separate from `_mimeFromName`, which answers a
/// different question (it assumes the input IS an image and only picks which
/// type), so it can never be used to decide this.
bool droppedFileIsImage(String name) {
  final lower = name.toLowerCase();
  for (final ext in const ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.heic', '.heif']) {
    if (lower.endsWith(ext)) return true;
  }
  return false;
}

/// What to tell the user after an attach batch (#90/#166), or null when every
/// file landed and there is nothing to say.
///
/// One line rather than a snackbar per category: two stacked snackbars mean the
/// first is unreadable, and a batch can fail both ways at once (a picked video
/// over the limit next to a file the upload lost).
///
/// A reroute is named first and is NOT a failure: the files are on the server,
/// they are simply waiting in the compose bar instead of in the prompt line.
///
/// Size is named separately from failure on purpose. "Could not attach
/// holiday.mp4" sends someone hunting for a fault; "holiday.mp4 is larger than
/// the 50 MB limit" tells them what to do instead.
String? attachBatchMessage({
  /// How many files were actually ATTEMPTED — the batch minus anything refused
  /// on size, which is reported separately. The two clauses partition the pick
  /// rather than overlapping it.
  required int total,
  required List<String> failures,
  required List<String> tooLarge,
  int rerouted = 0,
}) {
  final limitMb = ApiClient.uploadLimitBytes ~/ (1024 * 1024);
  final parts = <String>[
    if (rerouted == 1)
      'Reconnecting — 1 file staged in the compose bar'
    else if (rerouted > 1)
      'Reconnecting — $rerouted files staged in the compose bar',
    if (failures.length == 1)
      'Could not attach ${failures.first}'
    else if (failures.length > 1)
      'Could not attach ${failures.length} of $total files',
    if (tooLarge.length == 1)
      '${tooLarge.first} is larger than the $limitMb MB limit'
    else if (tooLarge.length > 1)
      '${tooLarge.length} files are larger than the $limitMb MB limit',
  ];
  return parts.isEmpty ? null : parts.join(' — ');
}

/// Adds [staged] to the attachments already persisted in [storedRaw], returning
/// the JSON to write back.
///
/// Existing entries keep their order and their names; an entry whose path is
/// already stored is not added twice (a re-entered screen may have restored it
/// already). Pure, so the arbitration a disposed screen depends on is testable
/// without a screen.
String mergeStagedAttachments(
  String? storedRaw,
  List<Map<String, String>> staged,
) {
  final out = <Map<String, String>>[...decodeStagedAttachments(storedRaw)];
  final seen = {for (final e in out) e['path']};
  for (final e in staged) {
    if (e['path'] == null || e['path']!.isEmpty) continue;
    if (seen.add(e['path'])) out.add(e);
  }
  return jsonEncode(out);
}

/// One file on its way to becoming an attachment, whichever gesture produced it
/// — a desktop drop (#90) or a mobile Files pick (#166).
///
/// It exists so those two gestures share ONE staging path ([_attachFiles]): the
/// upload, the thumbnail-vs-named-chip choice, the single-paste delivery and the
/// failure report are decided in one place, and a picked file is
/// indistinguishable from a dropped one everywhere downstream. Adding a third
/// gesture means adding a factory here, not another copy of that sequence.
///
/// [read] is a callback rather than the bytes themselves so the two gestures can
/// each keep their own way of producing them. It buys no memory on Android,
/// and the comment here used to claim it did: `file_selector_android` returns
/// `XFile.fromData(file.bytes, …)`, so the ENTIRE pick is already resident
/// before this class ever sees it, and `read()` is a re-read of memory. A
/// desktop drop is the lazy one.
class AttachCandidate {
  const AttachCandidate({
    required this.name,
    required this.read,
    required this.length,
  });

  /// A file from the OS document picker (#166). Deliberately reads BYTES and
  /// never touches `XFile.path`: on Android the pick is a `content://` URI with
  /// no filesystem path at all, and even a real one would name a file the agent
  /// cannot open when the session runs on another machine.
  factory AttachCandidate.fromXFile(XFile file) => AttachCandidate(
        name: file.name,
        read: file.readAsBytes,
        length: file.length,
      );

  /// A file dropped onto the session body (#90).
  factory AttachCandidate.fromDropItem(DropItem item) => AttachCandidate(
        name: item.name,
        read: item.readAsBytes,
        length: item.length,
      );

  /// The file's own name — what the chip shows, and what decides whether it is
  /// drawn as a thumbnail (see [droppedFileIsImage]).
  final String name;

  /// Reads the file's contents, on demand.
  final Future<Uint8List> Function() read;

  /// The file's size WITHOUT reading it — a stat on the drop path, a value the
  /// picker already knows on Android. Separate from [read] precisely so the
  /// size limit can be applied to a 10 GB file that must never be read.
  final Future<int> Function() length;
}

/// #83 — whether Ctrl+C (Cmd+C on macOS) should copy the CHAT lens's selection.
///
/// The chat lens had no copy path at all: `_handleTerminalCopyShortcut` is wired
/// to `TerminalView.onKeyEvent`, so it only ever sees keys while the TERMINAL has
/// focus. In the chat lens the compose field normally holds focus on desktop, so
/// a perfectly good selection could be dragged and then not copied — measured on
/// the real Windows build, where a mid-drag capture showed the highlight while
/// Ctrl+C left the clipboard untouched.
///
/// Narrow on purpose, because Ctrl+C is overloaded:
///  * only in the chat lens — in the terminal lens the key must still reach the
///    PTY as SIGINT (#11/#52), and stealing it would break interrupting;
///  * only with a chat selection — otherwise the key falls through unchanged;
///  * never while the compose field owns a real selection, so copying the text
///    you just highlighted in your own prompt keeps working.
///
/// Pure/testable: every input is passed in rather than read from
/// `HardwareKeyboard`/`Platform` here.
bool chatCopyShortcutTriggered({
  required bool chatLens,
  required bool ctrlOrCmdPressed,
  required bool hasChatSelection,
  required bool composeHasSelection,
}) {
  if (!chatLens || !ctrlOrCmdPressed) return false;
  return hasChatSelection && !composeHasSelection;
}

/// Rebuilds the staged attachments persisted across a session switch (#113),
/// as `{path, name}` pairs — the caller turns them into chips.
///
/// Thumbnail-less by construction: only the SERVER path is stored (see
/// `_saveAttachments`), because the path is what actually gets delivered and the
/// bytes are a preview the server already owns.
///
/// A blank name falls back to the path's basename. That matters rather than
/// being tidy-up: a clipboard paste is staged with NO name at all (only dropped
/// files carry one), so without this every restored paste would be an unlabelled
/// chip — visible, but naming nothing.
///
/// Anything unusable is dropped rather than restored as a broken chip: a chip
/// with no path would be sent to the agent as an empty reference. Pure, so the
/// round-trip and every malformed shape are unit-testable.
List<Map<String, String>> decodeStagedAttachments(String? raw) {
  if (raw == null || raw.isEmpty) return const [];
  try {
    final decoded = jsonDecode(raw);
    if (decoded is! List) return const [];
    final out = <Map<String, String>>[];
    for (final e in decoded) {
      if (e is! Map) continue;
      final path = (e['path'] ?? '').toString();
      if (path.isEmpty) continue;
      var name = (e['name'] ?? '').toString();
      if (name.isEmpty) name = path.split(RegExp(r'[\\/]')).last;
      out.add({'path': path, 'name': name});
    }
    return out;
  } catch (_) {
    return const []; // corrupt cache — the draft restore treats this the same way
  }
}

/// A staged compose-bar image attachment (#29): the thumbnail [bytes] shown in
/// the removable chip, and the server [path] delivered to Claude on submit.
/// A prompt put on the wire, as the user would need it back (#919).
class _SentPrompt {
  const _SentPrompt(this.text, this.attachments, this.echo, {this.liveChars = 0});

  final String text;
  final List<_ComposeAttachment> attachments;

  /// The optimistic Chat echo registered for it, if any.
  final String? echo;

  /// #921 - how much of it the session's line may already hold, typed live.
  final int liveChars;
}

/// #921 - a write that types or erases a live '/' line. If it never reaches a socket, the session's
/// line may still hold up to [chars] characters of it.
class _LiveWrite {
  const _LiveWrite(this.chars);

  final int chars;
}

class _ComposeAttachment {
  const _ComposeAttachment({required this.path, this.bytes, this.name = ''});

  /// Thumbnail bytes for an image; null for a dropped non-image (#90), which
  /// shows a named chip instead.
  final Uint8List? bytes;

  /// Display name for a non-image attachment (the dropped file's basename).
  final String name;

  /// The server-side path delivered to the agent on submit. Wrapping it for the
  /// PTY is NOT this class's job: every staged path and the prompt share ONE
  /// bracketed paste built by [buildComposeSubmission] (#90), so a per-attachment
  /// `reference` getter would be a second place that knows the escape sequence —
  /// and it was exactly one paste per attachment that lost the files.
  final String path;
}

/// Whether the interactive-question overlay (#19) should be visible. A question
/// shows unless it's the one the user already dealt with — [dismissedId] is set
/// both when they dismiss to answer in-terminal AND right after they answer via
/// the overlay. That second case matters: a just-answered question stays
/// "pending" server-side for seconds until Claude consumes the answer (writes a
/// tool_result), so the 4s poll keeps returning it; without this suppression the
/// overlay flashes back until Claude starts working. A genuinely NEW question
/// (different toolUseId) clears the dismissal upstream (_pollPendingQuestion) and
/// shows normally. Pure + one home so render and answer paths can't drift.
bool questionOverlayVisible(PendingQuestion? pending, String? dismissedKey) =>
    pending != null && questionSignature(pending) != dismissedKey;

/// #79 — a pending question whose overlay has been DISMISSED, so nothing else on
/// screen shows it. This is the complement of [questionOverlayVisible]: exactly
/// one of the two is true while a question is pending, neither when none is.
///
/// Why a status colour cannot do this job: an AskUserQuestion leaves the session
/// `working`, emits no output and no hooks while it waits, and so stale-corrects
/// to `idle` (GREEN) after 5 minutes with the answer still owed — the same
/// stale-correction family fixed for `waiting`. A green session that is in fact
/// blocked on the user is exactly what "looks like it just went quiet" is. So the
/// signal must come from the pending question itself, not the dot.
bool pendingQuestionChipVisible(PendingQuestion? pending, String? dismissedKey) =>
    pending != null && !questionOverlayVisible(pending, dismissedKey);

/// #194 Part 1 — whether the chat lens's terminal-tail strip is allowed to be
/// LIVE right now, given [status]. Pure + top-level for the same reason as
/// [terminalAcceptsInput]: a test can assert this directly instead of
/// mounting the whole SessionScreen.
///
/// The gate is `status != 'working'`, and nothing more.
///
/// Deliberately NOT `ConversationView._shouldLivePoll` (which ALSO counts
/// 'active' and mid-compaction as busy) and NOT `echoTimeoutRuns` (which
/// additionally counts 'waiting'). Both exist to protect something else — a
/// poll timer, an echo's lifetime — and borrowing either here would hide
/// exactly the case this strip exists for: a brand-new session parked on
/// Claude's folder-trust selector (#190) reports 'active', not 'working',
/// because no hook has fired yet, and `_shouldLivePoll` would read that as
/// busy and keep the strip dark on the one session that most needs it.
/// Compaction stays visible for the mirror-image reason: #129 measured Claude
/// reports 'idle' partway through a `/compact`, so 'working' cannot be
/// trusted to cover that window either — a possibly-stale tail is still
/// strictly more honest than showing nothing.
bool terminalTailGateOpen(String? status) => status != 'working';

/// What the compose bar says instead of "Starting the agent" when the server has
/// recognised a startup selector standing in front of this session (#190). Null for
/// an ordinary boot, for an older server, and for a shape nobody recognised.
///
/// PURE and top-level so the wording is testable without pumping a widget tree — the
/// same shape as `terminalTailGateOpen` above.
///
/// It quotes the dialog's OWN option labels rather than naming the dialog, which is
/// #190's "enough of the terminal's own text to say what is being asked". Naming it
/// would only work for members somebody has measured, and the recognition is
/// deliberately wider than that; the labels are on screen whatever the member is.
/// They are already readable text: the server rebuilt the columns the dialog draws
/// with CHA, because the raw stream has no spaces in it at all.
String? blockedPromptMessage(BlockedPrompt? b) {
  if (b == null) return null;
  final opts = b.options.where((o) => o.trim().isNotEmpty).toList(growable: false);
  if (opts.isEmpty) return 'Answer the prompt in the Terminal lens to continue';
  // Capped so a long-labelled dialog cannot push the hint out of a phone's bar. Two
  // is enough to convey the CHOICE, which is the thing a spinner fails to convey.
  final shown = opts.take(2).join(' / ');
  final more = opts.length > 2 ? ', ...' : '';
  return 'Answer in the Terminal lens: $shown$more';
}

/// A STABLE identity for a pending question, derived from its CONTENT (headers,
/// question text, multiSelect, option labels) instead of the volatile
/// `toolUseId`.
///
/// The server reports a synthetic `hook-<session>-<seq>` id while the question is
/// LIVE (captured from the PreToolUse hook), but the real `toolu_…` id once it
/// falls back to scanning the transcript — and that `seq` changes on every hook
/// event. Keying "already answered / dismissed" on the id therefore made the SAME
/// question look brand-new: the dismissal was cleared, the overlay re-appeared,
/// and the user answered a SECOND time. Claude had already closed the selector by
/// then, so that second frame set was typed as literal text onto the prompt line
/// — needing a manual Enter/clear. Content is stable across both id forms.
/// Pure so the identity rule is enforceable.
String questionSignature(PendingQuestion? q) {
  if (q == null) return '';
  final b = StringBuffer();
  for (final item in q.questions) {
    b
      ..write(item.header)
      ..write('\u0001')
      ..write(item.question)
      ..write('\u0001')
      ..write(item.multiSelect ? '1' : '0')
      ..write('\u0001');
    for (final o in item.options) {
      b
        ..write(o.label)
        ..write('\u0002');
    }
    b.write('\u0003');
  }
  return b.toString();
}

/// After verifying a submitted answer, whether the overlay must be re-shown: the
/// same prompt is [stillPending] (the answer never landed after every retry) AND
/// it's still the one we optimistically dismissed ([dismissedKey] == the answered
/// signature — the user hasn't since dismissed or moved to another prompt).
/// Prevents a dropped answer from leaving a hidden, silently-stuck question
/// (#19 follow-up). Pure so the recovery rule is enforceable.
bool shouldResurfaceAfterAnswer({
  required bool stillPending,
  required String answeredKey,
  required String? dismissedKey,
}) => stillPending && dismissedKey == answeredKey;

/// Whether the typed Other/note drafts ([draftKey] is the signature they were typed
/// for) must be dropped, given what the last poll [observed] (#383).
///
/// Keep them while the same question is pending; clear them only on a POSITIVE
/// observation that it is gone ([current] null) or different. [observed] is false
/// when no poll has succeeded: a failed poll says nothing about the question, and a
/// stalled link is exactly when a long dictated answer must not be thrown away.
/// Pure so both call sites (the 4 s poll, the post-answer verify) share one rule.
bool shouldClearQuestionDrafts({
  required String? draftKey,
  required bool observed,
  required PendingQuestion? current,
}) => draftKey != null && observed && questionSignature(current) != draftKey;

/// What the polls of one wait actually SAW, for [shouldClearQuestionDrafts] (#383).
/// Both call sites (the 4 s poll, the post-answer verify) record through [record],
/// so "was anything observed" and "what was last seen" are captured here once,
/// where a test can reach them, instead of in two hand-written closures.
class PendingQuestionObservation {
  bool observed = false;
  PendingQuestion? lastSeen;

  /// Runs [poll]. A poll that throws observes nothing (and rethrows); one that
  /// returns, even null, is a positive observation.
  Future<PendingQuestion?> record(
      Future<PendingQuestion?> Function() poll) async {
    final q = await poll();
    observed = true;
    lastSeen = q;
    return q;
  }

  /// Whether the drafts typed for [draftKey] must be dropped given what was seen.
  bool shouldClearDrafts(String? draftKey) => shouldClearQuestionDrafts(
        draftKey: draftKey,
        observed: observed,
        current: lastSeen,
      );
}

/// The verdict of waiting for an answered question to clear: [stillPending] is
/// [awaitAnswerLanded]'s result (non-null only when every retry still showed it),
/// [seen] what the polls actually observed.
class AnswerVerification {
  const AnswerVerification(this.stillPending, this.seen);
  final PendingQuestion? stillPending;
  final PendingQuestionObservation seen;
}

/// [awaitAnswerLanded] with every poll recorded through a
/// [PendingQuestionObservation], so the caller can tell a question that cleared
/// from a poll that merely failed. [poll] is injected so the decision is testable
/// without a live ApiClient (#383).
Future<AnswerVerification> verifyAnswerLanded({
  required String answeredKey,
  required bool resendEnter,
  required Future<PendingQuestion?> Function() poll,
  required void Function() resend,
  bool Function()? alive,
  int attempts = 8,
  Duration every = const Duration(milliseconds: 900),
}) async {
  final seen = PendingQuestionObservation();
  final stillPending = await awaitAnswerLanded(
    isSame: (q) => questionSignature(q) == answeredKey,
    resendEnter: resendEnter,
    poll: () => seen.record(poll),
    resend: resend,
    alive: alive,
    attempts: attempts,
    every: every,
  );
  return AnswerVerification(stillPending, seen);
}

/// What the screen does with its card once an answer has been verified (#383).
/// [apply] false: leave the card as it is. True: make [question] the card (null
/// unmounts it) and, if [undismiss], clear the optimistic dismissal so it shows.
class AnswerSettlement {
  const AnswerSettlement({
    this.apply = false,
    this.question,
    this.undismiss = false,
  });
  final bool apply;
  final PendingQuestion? question;
  final bool undismiss;
}

/// Everything the screen decides once an answer to the question signed
/// [answeredKey] has been verified ([verdict]), in one place so a test can reach it
/// (#383). Settles [drafts]: gone or replaced -> the typed words did their job, drop
/// them (and the not-landed flag, [QuestionDrafts.markSent], with them); anything
/// else -> leave them, flagged or not as they already were. The flag is NOT set
/// here: it was set when the answer went out, so a card mounted before this point
/// is covered, and a verify that observed nothing (a failed poll proves neither
/// way) still leaves the question flagged.
///
/// The card follows the same observation. A card reopened from the chip DURING the
/// verify is still mounted with the old question's Other text and no flag, and one
/// Enter on it would type that answer as a new prompt, or into a different question's
/// selector. So a positive gone-or-different observation of the ANSWERED question
/// returns that observation (null, or the new question) as the card, the way the 4 s
/// poll does; a question still pending after every retry is put back
/// ([shouldResurfaceAfterAnswer]); anything else leaves the card alone. The caller
/// only applies it, inside `setState`.
AnswerSettlement settleAfterAnswer({
  required QuestionDrafts drafts,
  required String answeredKey,
  required AnswerVerification verdict,
  required String? dismissedKey,
}) {
  if (verdict.seen.shouldClearDrafts(drafts.key)) drafts.clear();
  if (shouldResurfaceAfterAnswer(
    stillPending: verdict.stillPending != null,
    answeredKey: answeredKey,
    dismissedKey: dismissedKey,
  )) {
    return AnswerSettlement(
        apply: true, question: verdict.stillPending, undismiss: true);
  }
  final seen = verdict.seen;
  if (seen.observed && questionSignature(seen.lastSeen) != answeredKey) {
    final shown = seen.lastSeen;
    return AnswerSettlement(
      apply: true,
      question: shown,
      undismiss: shown != null && questionSignature(shown) != dismissedKey,
    );
  }
  return const AnswerSettlement();
}

/// How a [SessionScreen] LEAVES when the session it shows is gone from the list.
///
/// There are three shapes of this screen and only one of them sits on a route
/// of its own, which is the whole bug: the "session no longer active" branch
/// announced itself and called `Navigator.maybePop()` unconditionally, and on
/// the desktop split — where the screen is a CHILD of `AdaptiveHome`, not a
/// pushed route — `maybePop` on the root route is a silent no-op. Nothing left,
/// nothing was cleared, so the next sessions emission (a 30s poll, or any
/// `/ws/notify` frame) ran the same branch again: a snackbar that re-animated
/// itself forever over a dead pane.
///
/// Pure so the rule is enforceable — the three shapes are a fact about how the
/// screen was constructed, never a guess made at the call site.
enum SessionExit {
  /// Pushed as its own route (phone / narrow window) — pop it.
  popRoute,

  /// The detail pane of the wide split — clear [SessionSelection], the SSOT for
  /// what that pane shows (#76). The pane unmounts, which also cancels this
  /// screen's subscription, so a repeat is impossible by construction.
  clearSelection,

  /// A detached single-session window (#14) — it IS the app root. There is
  /// nothing to leave; the screen stays and reports.
  stay,
}

/// The route name a pushed [SessionScreen] carries, so the next open of the same
/// session finds that copy instead of stacking another: a notification tap (#45)
/// and a jump between relatives (#380).
String sessionRouteName(String sessionId) => 'session/$sessionId';

/// Models what a notification tap does to the navigation stack (issue #45):
/// opening a session from a notification must leave exactly one screen above
/// the list, so a single Back press returns to the list every time.
///
/// [stack] is the current route names, bottom→top (index 0 is the session
/// list). Returns the resulting stack: session screens stacked above the list
/// are collapsed — popped down to the list, or to an already-open copy of the
/// [target] (whose live state we keep rather than rebuild) — and [target] ends
/// up as the single screen on top. Re-tapping the same or another notification
/// never piles up duplicate screens (Back had to be pressed 3×). Pure mirror of
/// the `Navigator.popUntil` + dedup in [openSessionOnStack].
List<String> resolveNotificationStack(List<String> stack, String target) {
  if (stack.isEmpty) return [target];
  final result = List<String>.from(stack);
  // popUntil stops at the first route (from the top) that is the list or an
  // existing copy of the target.
  while (result.length > 1 && result.last != target) {
    result.removeLast();
  }
  if (result.last != target) result.add(target);
  return result;
}

/// The session a detached window (#14) was launched on. Its screen is the window's
/// root, not a named route, so a jump back to it is recognised by id.
String? _standaloneRootId;

/// Opens [sessionId] as the ONE session screen above the root: pops down to the
/// root or to an already-open copy of it, and pushes only when none was open
/// ([resolveNotificationStack] is the model). A notification tap (#45) and a jump
/// between relatives (#380) both come here, so neither can pile up live copies of
/// a session, each holding its own socket.
///
/// #792 - the screen is pushed above the opener's tree, so it carries the opener's Mission Control card
/// scope ([McQuestionScope.maybeOf] of [context], or [scope] when the caller sits above the scope it builds):
/// without it the session shows no cards of its own. EVERY session screen pushed from a list goes through
/// this or [pushSessionScreen]; test/session_scope_pushes_test.dart gates that no other place builds one.
void openSessionOnStack(BuildContext context, String sessionId, {Session? initialSession, McQuestionScope? scope}) {
  final nav = Navigator.of(context);
  scope ??= McQuestionScope.maybeOf(context);
  if (sessionId == _standaloneRootId) {
    nav.popUntil((route) => route.isFirst);
    return;
  }
  final name = sessionRouteName(sessionId);
  var alreadyOpen = false;
  nav.popUntil((route) {
    if (route.settings.name == name) alreadyOpen = true;
    return route.isFirst || route.settings.name == name;
  });
  if (alreadyOpen) return;
  // #347 - no touch reached the list, so its title filter may still hold focus;
  // let go before the push, or the Back from this session refocuses it and opens
  // the keyboard.
  FocusManager.instance.primaryFocus?.unfocus();
  nav.push(_sessionRoute(sessionId, initialSession, scope));
}

/// Pushes [sessionId]'s screen over [context] without closing the screens above the root (a fork, a list
/// row): the same route as [openSessionOnStack], so it carries the same card scope.
void pushSessionScreen(BuildContext context, String sessionId, {Session? initialSession, McQuestionScope? scope}) {
  Navigator.of(context).push(_sessionRoute(sessionId, initialSession, scope ?? McQuestionScope.maybeOf(context)));
}

Route<void> _sessionRoute(String sessionId, Session? initialSession, McQuestionScope? scope) => MaterialPageRoute<void>(
      settings: RouteSettings(name: sessionRouteName(sessionId)),
      builder: (_) {
        final screen = SessionScreen(sessionId: sessionId, initialSession: initialSession);
        return scope == null ? screen : scope.carry(screen);
      },
    );

SessionExit sessionExitFor({
  required bool embedded,
  required bool standalone,
}) => standalone
    ? SessionExit.stay
    : embedded
        ? SessionExit.clearSelection
        : SessionExit.popRoute;

class SessionScreen extends StatefulWidget {
  const SessionScreen({
    super.key,
    required this.sessionId,
    this.initialSession,
    this.embedded = false,
    this.standalone = false,
  });

  final String sessionId;

  /// Pre-fetched session, when navigated to from a list that already had it
  /// (avoids a loading flash). `null` when arriving from a notification tap /
  /// deep link that only carries the id — the session is then resolved from
  /// [SessionRepository.sessions] once it emits.
  final Session? initialSession;

  /// True when shown inline as the detail pane of the wide-screen split view
  /// (not pushed as its own route). Suppresses the AppBar back button.
  final bool embedded;

  /// True when this is a detached, single-session window (issue #14) — the app
  /// root, launched via `--session`. Hides the back button and the "open in new
  /// window" action (it's already its own window).
  final bool standalone;

  @override
  State<SessionScreen> createState() => _SessionScreenState();
}

class _SessionScreenState extends State<SessionScreen>
    with WidgetsBindingObserver {
  Session? _session;
  ApiClient? _api;
  TerminalConnection? _connection;

  /// The token the live [_connection] was opened with (#781).
  String? _attachedToken;
  /// Test-only: what this screen currently talks to its server with (#781).
  @visibleForTesting
  String? get debugApiToken => _api?.server.bearerToken;
  /// Test-only: a command's terminal output is holding the Terminal lens (#131).
  @visibleForTesting
  bool get debugCommandPinned => _lensPinLiveSlash;
  @visibleForTesting
  Object? get debugConnection => _connection;
  @visibleForTesting
  int debugTranscriptChecks = 0;
  StreamSubscription<String>? _outputSub;
  StreamSubscription<bool>? _connectedSub;
  StreamSubscription<void>? _reconnectedSub;
  StreamSubscription<InputDrop>? _inputDroppedSub; // #193, typed by #208

  /// The tail of what the HTTP replay put on screen, and the latch that arms the
  /// attach-time overlap cut for the socket's OPENING frame only (#176).
  ///
  /// The server replays up to `scrollbackReplayLimit` on every connect,
  /// unconditionally, so that frame re-renders the newest ~32 KB the HTTP replay
  /// just wrote. `cutAttachOverlap` finds the boundary by content; these two hold
  /// the only state it needs. Cleared on a reconnect, where the buffer is wiped
  /// first and there is therefore nothing to overlap.
  String _renderedTail = '';
  bool _cutNextFrame = false;
  StreamSubscription<List<Session>>? _repoSub;
  Timer? _notFoundTimer;
  Timer? _draftDebounce;
  Timer? _disconnectDebounce;
  final List<Timer> _scrollTimers = <Timer>[];
  bool _showDisconnectBanner = false; // debounced ~3s after connected==false
  bool _showRetakeNotice = false; // connection.sessionTaken — taken elsewhere
  DateTime? _lastConnectedAt;
  bool _ctrlSticky = false;
  bool _altSticky = false;
  int _lastCols = 0, _lastRows = 0; // last size the view reported (for re-send)
  double _termFontSize = 10; // adjustable terminal font (persisted globally)
  bool _notFound = false;
  bool _speaking = false; // #70: an utterance is playing (drives the stop icon)
  /// #74: ctx% derived from the transcript by the chat lens, lifted up so the
  /// meta bar can show it in either lens. Notifier, not setState, so publishing
  /// it never rebuilds the whole screen.
  final ValueNotifier<int?> _derivedCtx = ValueNotifier<int?>(null);

  /// #83 — the chat lens's current selected text ('' when nothing is selected),
  /// published upward by [ConversationView] so Ctrl+C can copy it from here.
  final ValueNotifier<String> _chatSelection = ValueNotifier<String>('');

  /// #90 — a file drag is hovering the session; drives the "Drop to attach"
  /// overlay so the gesture has a target the user can see before releasing.
  bool _dragOver = false;
  String? _apiErrorReason;

  // --- Interactive question overlay (#19) ----------------------------------
  PendingQuestion? _pendingQuestion;
  // Signature (see questionSignature) of a question the user already dealt with —
  // dismissed to answer in-terminal, or just answered via the overlay. Keyed on
  // CONTENT, not toolUseId: the server's id flips between a synthetic
  // `hook-<id>-<seq>` (live) and the real `toolu_…` (transcript), which used to
  // read as a brand-new question and re-show the overlay.
  String? _dismissedQuestionKey;
  // Other/note text typed into the overlay, kept per SESSION so a resurfaced overlay
  // (an answer that did not land) finds it again instead of starting empty, and so
  // another screen answering the same session sees the same words and flag (#383). Looked up, not owned. A question is only fetched once the server is
  // known, so the empty fallback is never the key while a card is shown.
  QuestionDrafts get _questionDrafts => QuestionDraftStore.instance.of(
      _api?.server.baseUrl ?? _session?.server.baseUrl ?? '', widget.sessionId);
  String?
  _questionContext; // Claude's preceding message, shown above the question
  String _questionContextLabel = kLeadUpLabel; // the heading it goes under
  Timer? _questionPoll;

  // --- Chat/Terminal lens ---------------------------------------------------
  String _activeLens = 'terminal'; // 'chat' | 'terminal'
  String? _persistedLens; // the user's explicit past choice, if any
  bool? _serverHasTranscript; // null = capability not yet checked
  bool _transcriptUnavailableForSession =
      false; // this session 404s despite the capability

  // #194 Part 1 — the chat lens's terminal-tail strip. The extraction rule is
  // pure (`util/terminal_tail.dart`); this screen only owns the subscription
  // lifecycle, because `_terminal` lives here and outlives the chat lens
  // (ConversationView, including any state of its own, is torn down on every
  // lens flip — session_screen.dart's own Offstage/`if` doc above says so).
  List<String> _terminalTail = const [];
  // Whether `_onTerminalTailChanged` is currently subscribed to `_terminal`.
  // `Terminal.write` calls `notifyListeners()` on EVERY PTY chunk, and any
  // per-frame work here is a FULL-WINDOW present every vsync — so this is only
  // true while the chat lens is showing AND `terminalTailGateOpen` is true;
  // see `_updateTerminalTailSubscription`.
  bool _listeningToTerminalTail = false;
  // Trailing throttle for the tail recompute -- see `_onTerminalTailChanged`.
  Timer? _terminalTailThrottle;

  // #127 — the background scrollback deepening. The walk itself (which range to
  // ask for next, and which part of the answer is genuinely older than what is
  // already on screen) is a pure rule in `util/scrollback_window.dart`; this
  // screen only turns it into requests and prepended lines. #167: it does NOT
  // carry an absolute byte offset from one request to the next, because the
  // server's buffer trims its head underneath the walk.
  final ScrollbackWindow _sbWindow = ScrollbackWindow();
  bool _deepening = false;
  Timer? _deepenTimer;

  final ScrollController _scrollController = ScrollController();
  late final Terminal _terminal = Terminal(maxLines: 5000);
  late final TerminalController _terminalController = TerminalController();
  final GlobalKey<TerminalViewState> _terminalViewKey =
      GlobalKey<TerminalViewState>();
  final FocusNode _terminalFocusNode = FocusNode();

  // --- Compose-first input state ------------------------------------------
  final TextEditingController _composeController = TextEditingController();
  final FocusNode _composeFocusNode = FocusNode();
  // Broadcasts prompts the user submits so the Chat lens can echo them
  // immediately (#31). Broadcast because ConversationView subscribes only while
  // the Chat lens is mounted.
  final StreamController<String> _submittedPrompts =
      StreamController<String>.broadcast();
  // #919: an echo whose prompt never left the device is taken back.
  final StreamController<String> _retractedPrompts =
      StreamController<String>.broadcast();
  // Image attachments staged in the compose bar (#29): pasted/added images shown
  // as removable thumbnail chips; their file paths are sent to the PTY on submit
  // (as pasted paths), not typed into the field as raw text.
  final List<_ComposeAttachment> _attachments = <_ComposeAttachment>[];
  // Whether the terminal AUTO-GRABS the keyboard (raw-first) rather than leaving
  // focus on the compose bar. It no longer gates typing: in the terminal lens the
  // view is always live, so a tap focuses it and keys flow to the PTY (web
  // parity). Defaults to `isDesktop` (see _loadPersisted), persisted per session.
  bool _rawMode = false;
  bool _composeLive = false; // true while a '/'-prefixed line is streaming live
  int _liveHigh = 0; // #921 - the longest the current live line has been in the session
  int _owedErase = 0; // #921 - DELs the next connection sends first: the session still holds that much
  String _composeLiveSent =
      ''; // chars already streamed to the terminal for the live line
  // The two transient pins that hold the Terminal lens (#130). Inputs to
  // resolveActiveLens — never written to _activeLens directly, or a later
  // recomputation clobbers them. Kept separate from _composeLive/_rawMode
  // because an explicit lens toggle clears the pin while the state itself
  // stays on.
  bool _lensPinLiveSlash = false;
  // #131 — the live '/' line as last streamed, so the policy can be asked what
  // THIS command will leave behind. Kept in a field because _clearComposeInput
  // empties the controller before the pin decision is made.
  String _liveCommandText = '';
  bool _lensPinRawMode = false;
  bool _liveTabbed =
      false; // Tab completed the live line — the terminal owns extra chars now
  bool _historyActive =
      false; // true while walking send-history (further ↑/↓ keep walking)
  int _historyIndex = 0;
  final List<String> _sendHistory = [];
  String _lastComposeText = '';
  bool _settingComposeProgrammatically = false;

  // --- #179: "your submit produced no agent activity" -----------------------
  // The server frame carries no text (see `lib/submit-confirm.js`'s header) —
  // this is the compose bar's OWN copy of the last real prompt it sent, kept
  // so the words can be handed back. Set only by the real-prompt branch of
  // `_sendCompose` (never by a live '/' line or a bare Enter, neither of
  // which the server ever watches); overwritten by the NEXT real submit, so
  // it always names "the last thing this client sent", matching the design
  // note's own phrasing. `null` doubles as "nothing of mine is outstanding" —
  // which is also how a session opened on a second device, that never
  // submitted anything here, correctly shows no notice for someone else's
  // unconfirmed submit (the frame carries no client identity to check
  // instead).
  String? _lastSubmittedPrompt;
  // When that prompt was submitted, so an event stamped EARLIER than it can be
  // recognised as reporting on somebody else's submit (see the rule above).
  int? _lastSubmitAt;
  // #179 — SILENCE IS SUCCESS, so a pending prompt expires. The worker reports a
  // failure inside `submitConfirm.timeoutMs` (8s) or never reports at all, so a
  // prompt still pending well past that window provably LANDED, and holding it
  // any longer only creates something for a later, unrelated event to restore by
  // mistake. Generous against a slow link; still far short of "forever".
  Timer? _lastSubmittedPromptExpiry;
  // The highest `SessionRepository.submitUnconfirmedAt` already reacted to,
  // so a later, unrelated `sessions` emission (any poll, any other session's
  // event) can't replay an event this screen already handled — the repo
  // itself never clears the entry on its own (see `clearSubmitUnconfirmed`'s
  // doc: there is no "confirmed" frame to clear it on).
  int? _handledSubmitUnconfirmedAt;
  bool _showSubmitUnconfirmedNotice = false;
  // Whether the restore actually happened (compose bar was empty) or was
  // skipped (a newer draft was already there) — decides the banner's wording;
  // see SubmitUnconfirmedBanner's doc for why it must never overclaim.
  bool _submitUnconfirmedRestored = false;

  @override
  void initState() {
    super.initState();
    _session = widget.initialSession;
    if (widget.standalone) _standaloneRootId = widget.sessionId;
    WidgetsBinding.instance.addObserver(this);
    _terminal.onOutput = _handleTerminalOutput;
    _terminal.onResize = (w, h, pw, ph) {
      _lastCols = w;
      _lastRows = h;
      _connection?.resize(w, h);
    };
    _terminalController.addListener(_onSelectionChanged);
    _composeController.addListener(_onComposeChanged);
    _composeFocusNode.addListener(_onComposeFocusForDictation);
    // Alt+V pastes a clipboard image in BOTH modes. A global handler is the
    // only way to catch it in raw mode, where the terminal (not the compose
    // bar) owns the keyboard.
    HardwareKeyboard.instance.addHandler(_globalKeyHandler);
    _repoSub = SessionRepository.instance.sessions.listen(_onSessionsUpdate);
    // Tell the desktop alert path we're showing this session so it won't toast
    // an event for the session already on screen (issue #16).
    if (DesktopAlertService.supported) {
      DesktopAlertService.instance.markVisible(widget.sessionId);
    }
    if (_session == null) {
      // Arrived from a notification/deep link with only an id — give the
      // repository a few seconds to resolve it before admitting defeat.
      _notFoundTimer = Timer(const Duration(seconds: 8), () {
        if (mounted && _session == null) setState(() => _notFound = true);
      });
    }
    _attach();
    _loadPersisted();
    _checkTranscriptCapability();
    _loadCommandPolicy();
    // Poll for Claude's interactive question unconditionally (#19/#20): the
    // endpoint returns null/404 on a server that doesn't support it, so this
    // can't be defeated by opening the session before the server was upgraded.
    _startQuestionPolling();
    // The sessions stream is broadcast (no replay), so this screen — often opened
    // from a notification tap — would otherwise receive nothing until the next
    // emission (up to the 30s poll), flashing "session not found" for a session
    // already in the repo (backing out re-emits and reveals it). Seed from the
    // current snapshot AFTER the first frame, so _onSessionsUpdate runs exactly
    // like a normal stream emission (view built, event loop ready — never a
    // synchronous attach mid-initState). Guarded so it no-ops if the live stream
    // already delivered the session.
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted && _session == null) {
        _onSessionsUpdate(SessionRepository.instance.current);
      }
    });
  }

  Future<void> _loadPersisted() async {
    final prefs = await SharedPreferences.getInstance();
    if (!mounted) return;
    final draft = prefs.getString(sessionDraftKey(widget.sessionId));
    final staged = decodeStagedAttachments(
      prefs.getString('wt_attach_${widget.sessionId}'),
    );
    // Desktop has a real keyboard, so default to raw/terminal mode — Esc,
    // arrows, Ctrl and command history are handled natively by the terminal
    // (Claude's TUI). Mobile defaults to compose-first. A per-session toggle
    // overrides either way.
    final isDesktop = isDesktopPlatform();
    final rawMode =
        prefs.getBool(sessionRawModeKey(widget.sessionId)) ?? isDesktop;
    final historyJson = prefs.getString('wt_history_${widget.sessionId}');
    final lens = prefs.getString('wt_lens_${widget.sessionId}');
    final fontSize = prefs.getDouble(
      'wt.termFontSize',
    ); // global, not per-session
    if (fontSize != null && fontSize >= 6 && fontSize <= 24) {
      _termFontSize = fontSize;
    }
    if (lens == 'chat' || lens == 'terminal') _persistedLens = lens;
    if (historyJson != null) {
      try {
        final decoded = jsonDecode(historyJson);
        if (decoded is List) {
          _sendHistory
            ..clear()
            ..addAll(decoded.map((e) => e.toString()));
        }
      } catch (_) {
        // corrupt cache — ignore
      }
    }
    if (draft != null && draft.isNotEmpty) {
      _settingComposeProgrammatically = true;
      _composeController.value = TextEditingValue(
        text: draft,
        selection: TextSelection.collapsed(offset: draft.length),
      );
    }
    // #113 — the chips come back with the draft. Restored only when nothing is
    // staged already: a paste can land between this async prefs read and here,
    // and clobbering it would lose the newer attachment to restore an older one.
    if (staged.isNotEmpty && _attachments.isEmpty) {
      _attachments.addAll([
        for (final s in staged)
          _ComposeAttachment(path: s['path']!, name: s['name']!),
      ]);
    }
    setState(() => _rawMode = rawMode);
    if (_rawMode) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        _terminalViewKey.currentState?.requestKeyboard();
      });
    }
    _recomputeActiveLens();
  }

  /// Loads the per-command lens policy once per app run (#131). Best-effort and
  /// deliberately un-awaited: the client's own fallback table already covers the
  /// built-ins, so a slow or old server delays nothing and breaks nothing.
  void _loadCommandPolicy() {
    final session = _session;
    if (session == null) return;
    // #188 — this fetch now decides whether the slash-command button EXISTS, not
    // just where a typed command lands. Left un-awaited with no setState, the
    // first session screen after launch built before the response arrived and the
    // button stayed absent until some unrelated rebuild happened to run.
    unawaited(
      CommandPolicy.instance.ensureLoaded(ApiClient(session.server)).then((
        changed,
      ) {
        if (changed && mounted) setState(() {});
      }),
    );
  }

  /// Checks once whether this session's server advertises the `transcript`
  /// capability, driving whether the Chat lens (and its app-bar toggle) is
  /// offered at all.
  Future<void> _checkTranscriptCapability() async {
    final session = _session;
    if (session == null) return;
    debugTranscriptChecks++;
    try {
      final info = await ApiClient(session.server).version();
      if (!mounted) return;
      setState(() => _serverHasTranscript = info.has('transcript'));
    } catch (_) {
      if (mounted) setState(() => _serverHasTranscript = false);
    }
    _recomputeActiveLens();
  }

  /// Polls for Claude's pending interactive question (#19) every 4s while the
  /// screen is open + foreground, so the native overlay appears as soon as
  /// Claude asks. Cheap (a 256KB transcript-tail read server-side); a server
  /// without the endpoint returns null/404, so polling is safe everywhere.
  void _startQuestionPolling() {
    _questionPoll?.cancel();
    _questionPoll = Timer.periodic(
      const Duration(seconds: 4),
      (_) => _pollPendingQuestion(),
    );
    _pollPendingQuestion();
  }

  Future<void> _pollPendingQuestion() async {
    final api = _api;
    if (api == null) return;
    final seen = PendingQuestionObservation();
    PendingQuestion? q;
    try {
      q = await seen.record(() => api.pendingQuestion(widget.sessionId));
    } catch (_) {
      return; // best-effort; keep whatever's on screen
    }
    if (!mounted) return;
    // Once a genuinely *different* question arrives, forget any prior dismissal.
    // Compared by CONTENT: the same question re-reported under a new toolUseId
    // (synthetic hook id → real transcript id, or a re-fired PreToolUse) must not
    // clear the dismissal and re-show the overlay.
    if (q != null && questionSignature(q) != _dismissedQuestionKey) {
      _dismissedQuestionKey = null;
    }
    // The typed Other/note drafts belong to the question they were typed for (#383):
    // a different one, or none, drops them.
    if (seen.shouldClearDrafts(_questionDrafts.key)) _questionDrafts.clear();
    if (q?.toolUseId != _pendingQuestion?.toolUseId) {
      setState(() {
        _pendingQuestion = q;
        _questionContext = null; // refilled below for a genuinely new question
      });
      // Pull Claude's lead-up message so the overlay can show the whole answer,
      // not just the question's tail.
      if (q != null) unawaited(_loadQuestionContext());
    }
  }

  /// Reads the agent's whole current turn ([loadAgentTurn]) and stashes it as the pending question's lead-up
  /// (shown above the question in the overlay).
  ///
  /// Kept only while the question it was read for is still the one shown: a read for
  /// an older question that lands after a newer one has arrived is dropped, or the
  /// newer question would sit under the older one's lead-up (#383).
  Future<void> _loadQuestionContext() async {
    final api = _api;
    final forId = _pendingQuestion?.toolUseId;
    if (api == null || forId == null) return;
    try {
      final turn = await loadAgentTurn(
          (before, limit) => api.transcript(widget.sessionId, before: before, limit: limit));
      if (!mounted || _pendingQuestion?.toolUseId != forId) return;
      setState(() {
        _questionContext = turn.leadUp;
        _questionContextLabel = turn.leadUpLabel;
      });
    } catch (_) {
      // Best-effort — the overlay just omits the context panel.
    }
  }

  /// Replays the answer into Claude's TUI as ABSOLUTE row digits (see
  /// [buildAnswerFrames]). Arrows were unreliable: arrow+Enter frames coalesce
  /// #79 — re-open a dismissed-but-still-pending question. Clearing the dismissal
  /// key makes questionOverlayVisible true again (the question is unchanged), so
  /// the native overlay comes back. Invoked from the "A question is waiting" chip.
  void _reopenQuestion() {
    if (_pendingQuestion == null) return;
    setState(() => _dismissedQuestionKey = null);
  }

  /// "Answer in terminal" on the question card. Normally it only hides the card
  /// (the terminal is already one tap away). After an answer with words did not
  /// land the terminal is where the user must FINISH it, so go there too (#383).
  void _dismissQuestionOverlay() {
    final partlyTyped =
        _questionDrafts.flaggedFor(questionSignature(_pendingQuestion));
    setState(() => _dismissedQuestionKey = questionSignature(_pendingQuestion));
    if (partlyTyped) _setLens('terminal');
  }

  /// into one PTY read and the TUI's batched update confirms the stale top row.
  /// Each frame carries its own settle delay so transition frames land in
  /// separate reads. Hides the overlay optimistically; the next poll confirms.
  Future<void> _answerQuestion(List<AnswerFrame> frames) async {
    final answeredKey = questionSignature(_pendingQuestion);
    // Mark this question dealt-with so the next 4s poll can't flash the overlay
    // back: it stays pending server-side until Claude consumes the answer (writes
    // a tool_result), which lags the keystrokes by seconds. A genuinely new
    // question clears the dismissal in _pollPendingQuestion and shows.
    setState(() {
      _pendingQuestion = null;
      _dismissedQuestionKey = answeredKey;
    });
    _finishTerminalComposing();
    // Flag BEFORE the keys go out (#383): the words may be in the terminal from the
    // first frame on, and a card reopened from the chip mid-verify, or after a verify
    // whose polls all failed, must not offer a blind replay. Only a positive
    // gone-or-different observation clears it ([settleAfterAnswer], the 4 s poll).
    _questionDrafts.markSent(answeredKey, frames);
    // The server types it (#271): an app pause mid-answer used to null this screen's
    // connection and lose the keys after it. Shared with the sessions board (#337).
    final api = _api;
    final sent = await deliverAnswer(
      frames,
      post: api == null ? null : (wire) => api.postAnswer(widget.sessionId, wire),
      send: (keys) => _connection?.sendInput(keys),
      alive: () => mounted,
    );
    // `sent` is false only when this screen unmounted mid-send; with no connection
    // the keys drop silently and the flag stays (the safe direction).
    if (!sent || !mounted) return;
    _scrollToBottom();
    // Verify the answer actually landed — and un-strand it if it didn't. We just
    // dismissed the overlay optimistically, so a dropped answer would otherwise
    // sit hidden-but-pending forever (the user only learns Claude never moved).
    // "Chat about this" (#423) rejects the question instead of answering it: never
    // verified or resent ([answerIsVerifiable]). The dismissal above covers the
    // second or so until the server sees the rejected tool_result and clears it.
    if (answeredKey.isNotEmpty && answerIsVerifiable(frames)) {
      await _verifyAnswerLanded(
        answeredKey,
        resendEnter: answerNeedsConfirm(frames),
      );
    }
  }

  /// How long to wait for the server to stop reporting the answered question
  /// before concluding the answer never landed. The server's LIVE question stash
  /// is cleared only by a later hook event (PostToolUse / Stop / the next
  /// PreToolUse) — never by the answer keystrokes themselves — so its latency is
  /// unbounded relative to us. The old budget (3 × 900ms ≈ 2.7s) routinely expired
  /// while the answer was in fact landing, which resurfaced the overlay, invited a
  /// SECOND answer, and typed that frame set as literal text into the prompt line
  /// of an already-closed selector. A longer budget makes the false "never landed"
  /// verdict rare; a genuinely dropped answer still recovers, just later.
  static const int _answerVerifyAttempts = 8; // × 900ms ≈ 7.2s

  /// Confirms the just-answered prompt cleared, and recovers if it didn't.
  ///
  /// Polls up to [_answerVerifyAttempts]× (~900ms apart), stopping the instant the
  /// prompt clears (or a genuinely different one replaces it — compared by
  /// CONTENT, see [questionSignature]) — the answer landed.
  ///
  /// When [resendEnter] (the answer ended in a confirming Enter, which cluster-
  /// path bunching can coalesce away — same failure family as #19) a lone Enter is
  /// re-sent ONCE, on the first round that still shows the prompt, arriving in its
  /// own stdin read. It is not repeated: if the selector has in fact closed, every
  /// extra `\r` submits whatever sits on Claude's prompt line. Answers that
  /// auto-submit on their last digit pass `resendEnter: false`, so no stray
  /// keystroke is sent at all.
  ///
  /// If the prompt is STILL pending after every retry, the answer never took —
  /// so we clear the optimistic dismissal and re-show the overlay. Without this
  /// the user is silently stranded: overlay gone, question unanswered, Claude
  /// waiting, and (pre-#19-dismissal) not even a re-bump to signal it.
  Future<void> _verifyAnswerLanded(
    String answeredKey, {
    required bool resendEnter,
  }) async {
    final api = _api;
    if (api == null) return;
    // The rule itself is shared with the sessions board (#337): [awaitAnswerLanded].
    // What the polls actually SAW: [awaitAnswerLanded] returns null for a cleared
    // question and also for a poll that threw, and only the first is evidence.
    final verdict = await verifyAnswerLanded(
      answeredKey: answeredKey,
      resendEnter: resendEnter,
      poll: () => api.pendingQuestion(widget.sessionId),
      resend: () {
        _finishTerminalComposing();
        // Through the server too (#271): the pause that lost the Enter would lose this.
        unawaited(deliverAnswer(
          const [AnswerFrame('\r', 0)],
          post: (wire) => api.postAnswer(widget.sessionId, wire),
          send: (keys) => _connection?.sendInput(keys),
        ));
      },
      alive: () => mounted,
      attempts: _answerVerifyAttempts,
    );
    if (!mounted) return;
    // Landed (or replaced): the typed answer did its job. Otherwise (still pending,
    // or a failed poll that proves neither) the drafts and the flag set at send time
    // stay (#383). Exhausted retries with the same prompt up -> surface it again
    // so the user can retry, instead of a silently stuck, hidden question. The
    // setState is what lets a card reopened mid-verify see the settled drafts.
    final settled = settleAfterAnswer(
      drafts: _questionDrafts,
      answeredKey: answeredKey,
      verdict: verdict,
      dismissedKey: _dismissedQuestionKey,
    );
    if (!settled.apply) return;
    final changed = settled.question?.toolUseId != _pendingQuestion?.toolUseId;
    setState(() {
      if (settled.undismiss) _dismissedQuestionKey = null;
      _pendingQuestion = settled.question;
      if (changed) _questionContext = null;
    });
    if (changed && settled.question != null) unawaited(_loadQuestionContext());
  }

  /// Whether the Chat lens is available for THIS session: the server advertises
  /// the transcript capability, the session runs a transcript-keeping agent
  /// ([sessionKeepsTranscript] — Claude Code, Codex, or any provider a newer server
  /// adds), and its transcript hasn't 404'd. SINGLE source of truth — drives the lens
  /// default (_recomputeActiveLens), the app-bar toggle's visibility, and the #43
  /// compose-bar guarantee (when Chat is unavailable the compose bar must never be
  /// hidden, or a raw-mode session is stranded with no usable input).
  bool get _chatAvailable =>
      _serverHasTranscript == true &&
      sessionKeepsTranscript(_session) &&
      !_transcriptUnavailableForSession;

  /// Chat is the default lens when eligible (agent session + capability +
  /// hasn't already 404d) and no explicit past choice says otherwise;
  /// Terminal-only (toggle hidden) when not eligible at all.
  /// The ONE place `_activeLens` is written (#130). Every state change that can
  /// affect the lens — availability, an explicit choice, a pin going up or down
  /// — mutates its own input and then calls this. Safe to call at any time,
  /// including from the per-update path, because the pins are inputs now.
  void _recomputeActiveLens() {
    final desired = resolveActiveLens(
      chatAvailable: _chatAvailable,
      persistedLens: _persistedLens,
      liveSlashPin: _lensPinLiveSlash,
      rawModePin: _lensPinRawMode,
    );
    if (desired != _activeLens && mounted) {
      setState(() => _activeLens = desired);
    }
    // #194 Part 1 — this is the one place both of the strip's gate inputs
    // (the lens, and — via `_onSessionsUpdate` calling this on every status
    // update — `_session?.status`) are guaranteed to have just changed, so a
    // single call site here keeps the subscription honest either way.
    _updateTerminalTailSubscription();
  }

  Future<void> _setLens(String value) async {
    if (value == _activeLens) return;
    // #179 — the notice says "check the terminal", so going there answers it.
    _dismissSubmitUnconfirmedNotice();
    setState(() {
      _persistedLens = value;
      // An explicit choice outranks both pins: the user is looking at the app
      // and asked for this lens. Clearing them (rather than letting the resolver
      // lose to a pin) is what keeps "tap Chat while raw mode is on" working.
      _lensPinLiveSlash = false;
      _lensPinRawMode = false;
    });
    // Through the resolver like every other lens change, so _recomputeActiveLens
    // stays the ONLY writer of _activeLens. With the pins cleared and the choice
    // persisted it answers `value` — the toggle is only offered when Chat is
    // available, which is the one input that could disagree.
    _recomputeActiveLens();
    // The Chat lens's only input is the compose bar (the terminal is offstage),
    // so put the caret there ready to type — even in raw mode. Returning to the
    // Terminal lens while raw hands the physical keyboard back to the terminal.
    if (value == 'chat') {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted) _focusCompose();
      });
    } else if (value == 'terminal' && _rawMode) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        _terminalViewKey.currentState?.requestKeyboard();
      });
    }
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString('wt_lens_${widget.sessionId}', value);
  }

  /// The Chat lens's own initial load 404d — this specific session has no
  /// transcript despite the server advertising the capability (e.g. a plain
  /// shell, or a Claude session from before the hook that stashes the
  /// transcript path existed). Fall back to Terminal silently.
  void _handleNoTranscript() {
    if (!mounted) return;
    // "Not yet" is not "never" — leave a young agent session on Chat with its empty
    // state, which its own refresh fills in as soon as the first turn lands.
    if (!noTranscriptIsFinal(_session)) return;
    setState(() => _transcriptUnavailableForSession = true);
    // Chat just became unavailable, which the resolver reads via _chatAvailable
    // — no direct write, so this cannot fight the per-update recomputation.
    _recomputeActiveLens();
  }

  // --- #70: read the agent's last answer aloud ------------------------------
  // The SERVER decides what is worth saying (GET /api/sessions/:id/speech strips
  // code blocks, tables, URLs and tool plumbing). This method only fetches that
  // utterance and hands it to the device's TTS — it must never substitute raw
  // transcript text, which is exactly what the filter exists to prevent.
  Future<void> _toggleSpeak(Session session) async {
    if (_speaking) {
      await SpeechService.stop();
      if (mounted) setState(() => _speaking = false);
      return;
    }
    String text;
    try {
      text = await ApiClient(session.server).speech(session.id);
    } on ApiException catch (e) {
      if (!mounted) return;
      // 404 is the ordinary "this session has no transcript" (a plain shell), or
      // a server older than 1.42.0 — not worth alarming language.
      _speakSnack(e.status == 404
          ? 'No transcript for this session'
          : 'Could not read the answer');
      return;
    } catch (_) {
      if (mounted) _speakSnack('Could not read the answer');
      return;
    }
    if (!mounted) return;
    if (text.isEmpty) {
      // Normal outcome: the last turns were tool calls or pure code.
      _speakSnack('Nothing to read aloud yet');
      return;
    }
    final ok = await SpeechService.speak(text);
    if (!mounted) return;
    if (!ok) {
      _speakSnack('Speech is not available on this device');
      return;
    }
    setState(() => _speaking = true);
    _pollSpeaking();
  }

  // Android's TextToSpeech gives no completion callback over this channel, so
  // the stop icon is driven by polling `isSpeaking`. Cheap (a ~700-char
  // utterance is under a minute) and it self-terminates.
  void _pollSpeaking() {
    Future.delayed(const Duration(milliseconds: 700), () async {
      if (!mounted || !_speaking) return;
      if (await SpeechService.speaking()) {
        _pollSpeaking();
      } else if (mounted) {
        setState(() => _speaking = false);
      }
    });
  }

  void _speakSnack(String msg) {
    ScaffoldMessenger.of(context).showSnackBar(SnackBar(
      content: Text(msg),
      duration: const Duration(seconds: 2),
    ));
  }

  void _onSessionsUpdate(List<Session> sessions) {
    Session? match;
    for (final s in sessions) {
      if (s.id == widget.sessionId) {
        match = s;
        break;
      }
    }
    if (match == null) {
      if (_session != null && mounted) _onSessionGone();
      return;
    }
    final previousStatus = _session?.status;
    final firstLoad = _session == null;
    _notFoundTimer?.cancel();
    setState(() {
      _session = match;
      _notFound = false;
    });
    // #781: the token was renewed or healed. A client holds the one it was built with for as
    // long as it lives, and that one dies, so it is replaced here and the socket below.
    if (_api != null && _api!.server.bearerToken != match.server.bearerToken) {
      _api = ApiClient(match.server);
      // Both were asked with the old token if it was already dead, and "no" stuck: no Chat
      // view until the screen was reopened. Only when missing, so one failed request after a
      // routine renewal cannot take a working Chat view away.
      if (_serverHasTranscript != true) _checkTranscriptCapability();
      _loadCommandPolicy();
    }
    // Not while there is no socket (backgrounded: resume attaches) and not one taken
    // elsewhere (re-attaching would take the session back; Retake uses the new client).
    if (!firstLoad &&
        _connection != null &&
        !_connection!.sessionTaken &&
        _attachedToken != match.server.bearerToken) {
      _attach();
    }
    if (firstLoad) {
      _attach();
      // Symmetric with _attach(), and required because _onSessionGone cancels
      // the poll: a session can come BACK (a server restart or worker-restore
      // window emits one list without it). Without this the terminal
      // reattaches and everything looks healthy while the AskUserQuestion
      // overlay never appears on this screen again.
      _startQuestionPolling();
      _checkTranscriptCapability();
      // Opening a session dismisses any pending OS notification for it on THIS
      // device immediately (#2) — cheap, local, covers every kind incl. an
      // 'idle'/finished push whose status isn't waiting/api_error.
      NotificationService.cancelForSession(match.id);
      // #24: when it actually needs attention, also clear it on every OTHER
      // device (server flips attention + fans out an FCM 'clear'). Gated so a
      // plain open isn't a needless round-trip.
      if (match.status == 'waiting' || match.status == 'api_error') {
        SessionRepository.instance.dismissAttention(match);
      }
    }
    if (match.status == 'api_error' && previousStatus != 'api_error') {
      _loadAttentionReason();
    } else if (match.status != 'api_error') {
      _apiErrorReason = null;
    }
    _checkSubmitUnconfirmed();
    _recomputeActiveLens();
  }

  /// Reacts to a NEW `submitUnconfirmed` event for this session (#179). The
  /// actual decision is [resolveSubmitUnconfirmedReaction] (pure, tested on
  /// its own); this method is just the glue that feeds it live state and
  /// acts on the answer.
  void _checkSubmitUnconfirmed() {
    final at = SessionRepository.instance.submitUnconfirmedAt(widget.sessionId);
    final reaction = resolveSubmitUnconfirmedReaction(
      eventAt: at,
      lastHandledAt: _handledSubmitUnconfirmedAt,
      pendingText: _lastSubmittedPrompt,
      composeIsEmpty: _composeController.text.isEmpty,
      lastSubmitAt: _lastSubmitAt,
    );
    if (reaction.outcome == SubmitUnconfirmedOutcome.unchanged) return;
    // Marked handled for BOTH remaining outcomes, so THIS instance never
    // re-examines the same `at` again on a later, unrelated emission.
    _handledSubmitUnconfirmedAt = at;
    if (reaction.outcome == SubmitUnconfirmedOutcome.notMine) return;
    // Deliberately NOT cleared for `notMine`, above: a session can be open in
    // more than one window at once (a detached window alongside the split
    // view), and both share this one `SessionRepository` — clearing the entry
    // from the instance that ISN'T the submitter would race the one that is,
    // possibly wiping it before that instance's own (same-microtask) reaction
    // runs. Only the instance that actually consumes it (this branch) clears it.
    SessionRepository.instance.clearSubmitUnconfirmed(widget.sessionId);
    _lastSubmittedPromptExpiry?.cancel();
    _lastSubmittedPrompt = null; // consumed once; a later report needs a fresh submit
    if (reaction.restore) _setComposeText(reaction.text!);
    if (!mounted) return;
    setState(() {
      _submitUnconfirmedRestored = reaction.restore;
      _showSubmitUnconfirmedNotice = true;
    });
  }

  /// Records (or clears) the prompt a later `submitUnconfirmed` could restore,
  /// and stamps when this client last wrote a submit to the PTY. Passing null is
  /// how a submit with nothing restorable behind it still moves the marker.
  void _rememberSubmittedPrompt(String? text) {
    _lastSubmittedPromptExpiry?.cancel();
    _lastSubmittedPrompt = text;
    _lastSubmitAt = DateTime.now().millisecondsSinceEpoch;
    if (text == null) return;
    _lastSubmittedPromptExpiry = Timer(kSubmitPendingGrace, () {
      _lastSubmittedPrompt = null;
    });
  }

  /// #179 — the notice names the terminal, so switching to it answers the notice.
  /// Leaving it up would sit an amber card above the thing it just told you to
  /// look at, with its own action button gone. Found in review.
  void _dismissSubmitUnconfirmedNotice() {
    if (!_showSubmitUnconfirmedNotice) return;
    setState(() => _showSubmitUnconfirmedNotice = false);
  }

  /// The session this screen shows has left the list. Announce it once and go.
  ///
  /// Dropping [_session] is what makes it ONCE: it is the guard the caller
  /// tests, so a poll/notify storm arriving before the exit takes effect can no
  /// longer re-announce anything — and it paints the "no longer active" state
  /// meanwhile, which is the only thing a detached window can do.
  void _onSessionGone() {
    // #194 Part 1 — this drops `_session`, which is one of the tail strip's
    // gate inputs, and it does NOT go through `_recomputeActiveLens`. Detach
    // here so the claim made there ("one call site covers both inputs") holds.
    scheduleMicrotask(_updateTerminalTailSubscription);
    // Whether this screen is the route on top. ONLY the pop consults it: a
    // pushed SessionScreen stays mounted under a fork, and popping there takes
    // away the route in front of the user.
    //
    // The announcement and the selection-clear deliberately do NOT, and that
    // is the whole reason this is a named local rather than a test inlined at
    // all three sites. `isCurrent` is false for ANY route above — including
    // this screen's own modals (Kill confirm, Rename, the Notify level picker, the
    // font-size dialog). Gating them on it meant a session dying while a
    // dialog was open produced no toast and never cleared the selection, and
    // because `_session` is already null by then nothing retried when the
    // dialog closed: a dead session left selected indefinitely. A persistent
    // wrong state is worse than a toast that arrives over a fork.
    final visible = ModalRoute.of(context)?.isCurrent ?? true;
    final exit = sessionExitFor(
      embedded: widget.embedded,
      standalone: widget.standalone,
    );
    // Only the shapes that STAY need the gone card. On the pushed-route path —
    // a phone killing the session it is looking at — painting it here swaps the
    // terminal for "That session is no longer active." for the whole pop
    // transition and then slides the route away: a flash on the commonest kill
    // flow. A pop that is SUPPRESSED below still needs the card, hence
    // `visible` rather than the shape alone.
    final willPop = exit == SessionExit.popRoute && visible;

    setState(() {
      _session = null;
      _notFound = !willPop;
    });

    // Stop the work this screen was doing FOR a session that no longer exists.
    // Not merely tidy: SessionExit.stay never unmounts, and popRoute now
    // deliberately stays mounted under a fork, so without this the 4s
    // pending-question poll keeps asking the server about a dead id for the
    // life of the window — invisibly, because _pollPendingQuestion swallows
    // its own errors.
    _questionPoll?.cancel();
    _questionPoll = null;
    _deepenTimer?.cancel();
    _deepenTimer = null;
    // Armed by a disconnect just before the session vanished; it would fire
    // setState(_showDisconnectBanner) 3s later on a stay-window that never
    // unmounts, over state built for a session that is gone.
    _disconnectDebounce?.cancel();
    _attachAttempt++; // #927: nor may one still downloading connect to it
    // The socket is attached to a session that no longer exists. Closed HERE
    // rather than left to dispose(), which is what SessionExit.stay needs: a
    // detached window never unmounts, so its connection would otherwise keep
    // reconnecting to a dead session for the lifetime of the window. close() is
    // idempotent, so the dispose() call behind this one is a no-op.
    _connection?.close();
    ScaffoldMessenger.of(context).showSnackBar(
      const SnackBar(content: Text('Session no longer active.')),
    );
    _leave(visible: visible);
  }

  /// Leaves this screen the way its shape allows — see [sessionExitFor].
  void _leave({bool visible = true}) {
    switch (sessionExitFor(
      embedded: widget.embedded,
      standalone: widget.standalone,
    )) {
      case SessionExit.popRoute:
        // A pushed SessionScreen stays mounted underneath anything pushed
        // over it — notably a fork, which pushes a child SessionScreen for the
        // forked session, and killing the parent is a common reason to have
        // forked. maybePop() pops the navigator's NEWEST route, not this one,
        // so unguarded it throws the user out of the fork they are actively
        // using. Staying costs nothing — _session is already null, so this
        // screen paints the gone state whenever they come back to it.
        if (visible) {
          Navigator.of(context).maybePop();
        }
      case SessionExit.clearSelection:
        // Only when the selection is still OURS — and NOT gated on
        // visibility, deliberately; see _onSessionGone. The rail sets
        // selectedId synchronously (adaptive_home.dart) while this pane is
        // disposed — and its subscription cancelled — a build later, so an
        // emission in that gap reaches a still-mounted dead pane; clearing
        // there wipes the row the user just clicked, and this session leaving
        // the list is exactly the moment they click another.
        //
        // Known cost, accepted: forking from the split pushes a route over it,
        // so a parent that dies while you are in the fork clears the pane
        // behind, and popping the fork lands on the board (#337). That is a
        // transient annoyance; gating it on isCurrent instead left a DEAD
        // session selected indefinitely whenever a dialog was open, which is
        // persistent. Do not "restore" that guard without reading this.
        if (SessionSelection.instance.selectedId == widget.sessionId) {
          SessionSelection.instance.clear();
        }
      case SessionExit.stay:
        break;
    }
  }

  Future<void> _loadAttentionReason() async {
    final session = _session;
    if (session == null) return;
    try {
      final info = await ApiClient(session.server).attention(session.id);
      if (mounted) setState(() => _apiErrorReason = info.reason);
    } catch (_) {
      // best effort — the banner just falls back to a generic message
    }
  }

  /// Numbers each [_attach]: only the newest one goes on past an `await` (#927).
  int _attachAttempt = 0;

  /// (Re)loads scrollback and opens a fresh terminal connection. Called on
  /// first attach and every time the app resumes from the background — the
  /// server owns replay, this just re-syncs the view (spec: "reopening
  /// resumes seamlessly").
  ///
  /// ## The tail used to render TWICE here — fixed by a content cut (#176)
  ///
  /// Below, the buffer is cleared, the 256 KB HTTP replay is written, and only
  /// THEN the socket is opened — and the server sends up to
  /// `scrollbackReplayLimit` (32768) of sanitised scrollback on connect,
  /// unconditionally. `_reconnectedSub` clears the buffer for exactly this
  /// reason, but `reconnected` fires only on RE-connects, never on the first
  /// one. Measured through the real vendored xterm at 52x38: **1129 duplicated
  /// lines per attach**, at the tail, on every attach — and on Windows
  /// `AppLifecycleState.resumed` fires on every window focus, so "every attach"
  /// meant every time the window was clicked.
  ///
  /// Neither of the two obvious fixes is safe. Suppressing the socket's opening
  /// replay loses whatever was emitted between the HTTP fetch and the connect —
  /// a silent HOLE, worse than a visible duplicate. Deriving the replay's byte
  /// range from `total` needs the two sanitiser passes to agree, and this doc
  /// used to refuse that as unmeasured. **It has now been measured** (see
  /// `util/attach_overlap.dart` for the numbers): they agree byte-for-byte over
  /// the replay's TAIL and diverge near its HEAD, because the socket's copy is
  /// truncated before it is sanitised and so mis-tracks alt-screen.
  ///
  /// So the cut anchors on the END of what this method just wrote, finds it
  /// inside the socket's opening frame, and writes only what follows —
  /// `_renderedTail` / `_cutNextFrame` below, applied in the `output` listener.
  /// When the anchor is not found it writes the whole frame, which is exactly
  /// the old behaviour: the fallback can duplicate, never delete.
  Future<void> _attach() async {
    final session = _session;
    if (session == null) return;
    final attempt = ++_attachAttempt;
    bool overtaken() => !mounted || attempt != _attachAttempt;
    final api = _api ?? ApiClient(session.server);
    _api = api;
    _attachedToken = api.server.bearerToken;

    // A reconnect replays from scratch, so any deepening still queued against
    // the OLD window would prepend history that no longer lines up with it.
    //
    // Cancelling the TIMER is not enough, and that gap fired on every app
    // resume — constantly, on a phone. A `_deepenOnce` already awaiting its
    // response cannot be cancelled: it came back and wrote its own offset over
    // the freshly-reset one, leaving a hole in history and restarting the walk
    // from the wrong place. `reset()` starts a new generation, and the stale
    // response is discarded when it names the old one (#167).
    _deepenTimer?.cancel();
    _sbWindow.reset();
    _terminal.buffer.clear();
    _terminal.buffer.setCursor(0, 0);
    try {
      // Ask for the NEWEST slice, not the first 5000 bytes.
      //
      // `limit` is BYTES and `offset` defaults to 0, so `limit: 5000` fetched the
      // OLDEST 5 KB — the very start of the session — and threw the rest away.
      // Measured against live sessions: 5 KB of a 1,950,432-byte scrollback is
      // 99.7% discarded, and because an agent TUI's bytes are mostly escape
      // sequences it amounted to ~45 NEWLINES. That is about one desktop
      // viewport, so `maxScrollExtent` was ~0 and the terminal could not be
      // scrolled up AT ALL (reported 2026-08-16). One cheap probe for `total`,
      // then the tail.
      final head = await api.scrollback(session.id, limit: 1);
      if (overtaken()) return;
      final replayFrom = scrollbackTailOffset(head.total, kScrollbackReplayBytes);
      final chunk = await api.scrollback(
        session.id,
        offset: replayFrom,
        limit: kScrollbackReplayBytes,
      );
      if (overtaken()) return;
      // #127 — remember where the loaded window starts, so the background
      // deepening below knows what "older" means. The text matters as much as
      // the offset: it is the anchor the next step cuts its slice at (#167).
      _sbWindow.noteReplay(data: chunk.data, offset: chunk.offset);
      if (chunk.data.isNotEmpty) {
        // #81: guarded — xterm 4.0.0 throws on a real Codex stream, and an
        // unguarded throw here kills the lens outright (blank terminal).
        safeTerminalWrite(_terminal, chunk.data);
        // #176 — the socket is about to replay its own tail over the top of this.
        // Keep the END of what was just written: it is the anchor the cut finds
        // inside that frame. Only the last kAttachAnchorBytes can ever be used, so
        // hold no more than that.
        _renderedTail = chunk.data.length <= kAttachAnchorBytes
            ? chunk.data
            : chunk.data.substring(chunk.data.length - kAttachAnchorBytes);
        _cutNextFrame = true;
        // Land on the newest line, not the top of the replayed scrollback.
        _jumpToBottomSoon();
      }
    } catch (_) {
      // best effort — live output still arrives once the socket connects
    }
    if (overtaken()) return;
    // #127 — from here the history deepens on its own, behind the live view.
    _scheduleDeepen();

    await _outputSub?.cancel();
    await _connectedSub?.cancel();
    await _reconnectedSub?.cancel();
    await _inputDroppedSub?.cancel();
    if (overtaken()) return;
    // #919: what is still queued goes out on the next socket, as it would have on a reconnect of
    // this one. Not after a takeover: that was handed back when it happened.
    final old = _connection;
    final unsent = old == null || old.sessionTaken ? const <BufferedWrite>[] : old.takeUnsent();
    old?.close();
    _disconnectDebounce?.cancel();

    // #59 — state our size IN THE HANDSHAKE. A PTY has ONE size, shared by every
    // viewer, so a connection that never states its own inherits whatever the last
    // viewer set: attaching a phone to a session a desktop is watching rendered
    // desktop-width output, torn, until some unrelated relayout (focusing the compose
    // field → the soft keyboard → a new body height) happened to fire onResize and
    // negotiate the size by accident. The view already knows its size here — the
    // layout that set _lastCols ran while we awaited the scrollback above — so hand
    // it to the connection instead of waiting to be asked.
    final connection = api.openTerminal(
      session.id,
      cols: _lastCols > 0 ? _lastCols : null,
      rows: _lastRows > 0 ? _lastRows : null,
    );
    _connection = connection;
    // Declared once — the connection remembers and replays this (and resize)
    // itself on every reconnect; no need to re-call it reactively.
    connection.setMode('active');
    if (_owedErase > 0 || unsent.isNotEmpty) _finishTerminalComposing(); // #283
    // #921 — first, so whatever follows lands on a line without the old copy.
    if (_owedErase > 0) {
      connection.sendInput(_dels(_owedErase), tag: _LiveWrite(_owedErase));
      _owedErase = 0;
    }
    for (final w in unsent) {
      connection.sendInput(w.data, tag: w.tag);
    }
    // #81: guarded. This is the LIVE path and the one that actually broke — a throw
    // inside a stream listener takes the widget subtree down, so a single bad frame
    // blanked the terminal for the rest of the session.
    _outputSub = connection.output.listen((data) {
      var out = data;
      if (_cutNextFrame) {
        // #176 — ONE frame only. The server's opening replay is a single send, and
        // everything after it is live output that overlaps nothing. Latch it down
        // BEFORE the cut, not after, so a throw could never leave it armed.
        _cutNextFrame = false;
        out = cutAttachOverlap(_renderedTail, out);
        _renderedTail = '';
        if (out.isEmpty) return;
      }
      safeTerminalWrite(_terminal, out);
    });
    // Fires on every successful RE-connect, before the server's scrollback
    // replay reaches `output` — clear here or history duplicates.
    _reconnectedSub = connection.reconnected.listen((_) {
      _terminal.buffer.clear();
      _terminal.buffer.setCursor(0, 0);
      // ...and abandon the backward walk with it (#167). The socket replay is
      // the server's own tail slice (`scrollbackReplayLimit`, 32 KB by default)
      // and it is much SHORTER than the 256 KB the HTTP attach replayed, so from
      // here the anchor describes text that is no longer on screen and
      // `earliest` names a position far above where the screen now starts.
      // Deepening from there prepends genuinely older text over a gap of
      // everything in between — a silent hole, and the one failure this module
      // refuses to produce anywhere else.
      //
      // Re-ANCHORING on the socket replay instead (which would keep deepening
      // alive) is deliberately not attempted: the replay's offset is not on the
      // wire, and deriving it from `total` would need the two sanitiser passes
      // — whole-buffer for HTTP, tail-slice for the socket — to agree byte for
      // byte across the tail cut, which is exactly the kind of unmeasured
      // assumption this repo has been burned by. Until it is measured against a
      // real reconnect, history stops deepening after a reconnect and resumes
      // on the next attach. Less history, never history that lies.
      _sbWindow.reset();
      // #176: disarm the attach-time overlap cut too. The buffer has just been
      // wiped, so the socket's replay overlaps NOTHING — cutting against a stale
      // anchor here would delete the tail instead of de-duplicating it, which is
      // the one outcome worse than the duplicate.
      _cutNextFrame = false;
      _renderedTail = '';
    });
    _connectedSub = connection.connected.listen(_onConnectedChanged);
    // #193 — a write that never reached the agent (the server's 64KB WS cap refusing
    // it, or the offline buffer's own hard ceiling giving up on it during a sustained
    // outage) used to vanish with nothing but a server-side log. Now visible: see
    // [_onInputDropped] and [TerminalConnection.inputDropped].
    _inputDroppedSub = connection.inputDropped.listen(_onInputDropped);
  }

  /// A SnackBar for the same reason `_copySelection`/`_forkFromMenu` already use one
  /// here: a one-shot fact the user just needs to see once, not a persistent banner
  /// (unlike #179's [SubmitUnconfirmedBanner], there is no saved text to offer back —
  /// [connection.inputDropped] carries a length and a reason, never the dropped
  /// content, whichever of its THREE origins fired it: the server's per-frame cap,
  /// this client's own offline-buffer eviction, and — since #204 — its local refusal
  /// of a write past that same cap).
  ///
  /// #208 — IT USED TO SAY THE SAME THING FOR ALL THREE, AND IT WAS WRONG FOR ONE.
  /// An offline-buffer eviction gives up a write of perfectly LEGAL size because the
  /// outage overflowed the buffer; "too large to send" is not what happened to it, and
  /// a 40-byte line reported that way is the confidently-wrong wording #204 fixed on
  /// the proxy path with a `reason` on the wire. The stream now carries one, so the
  /// sentence is chosen rather than assumed.
  ///
  /// The two size origins share a sentence deliberately: whether the server refused
  /// the write or this client refused it first changes nothing the user can act on,
  /// and inventing a distinction they cannot use is its own kind of noise.
  void _onInputDropped(InputDrop drop) {
    if (!mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(
        content: Text(inputDropMessage(drop)),
        duration: const Duration(seconds: 6),
      ),
    );
  }

  /// `connected` only emits `false` after a failed reconnect *attempt* (brief
  /// blips never flicker it), so the debounce here shows nothing for the
  /// first ~3s (covers the common case of a handful of quick retries
  /// succeeding). `sessionTaken` is precise (server said so, synchronously
  /// set before this `false` is emitted) — no need to guess from how long
  /// the failure has lasted, so a merely-bad network never gets mislabeled
  /// "opened elsewhere"; it just keeps showing the hairline + last-updated
  /// time for as long as it takes to recover.
  void _onConnectedChanged(bool isConnected) {
    if (!mounted) return;
    _disconnectDebounce?.cancel();
    if (isConnected) {
      setState(() {
        _showDisconnectBanner = false;
        _showRetakeNotice = false;
        _lastConnectedAt = DateTime.now();
      });
      // Always land on the newest line once connected — independent of the
      // size-jiggle below, which is skipped until the view has reported a size.
      _jumpToBottomSoon();
      // Force Claude to repaint its current frame now that the socket is up —
      // otherwise the replayed (desktop-width) scrollback sits mangled on
      // screen until the keyboard opens and changes the row count. Sending the
      // SAME size is a no-op (no SIGWINCH), so we "jiggle": one row shorter,
      // then back. That guarantees a SIGWINCH → Claude repaints its box clean
      // at phone width (the wide history just scrolls up), the same effect
      // typing used to trigger.
      if (_lastCols > 0 && _lastRows > 1) {
        final cols = _lastCols, rows = _lastRows;
        _connection?.resize(cols, rows - 1);
        Future.delayed(const Duration(milliseconds: 120), () {
          _connection?.resize(cols, rows);
          // Show the newest output straight away — no need to open the
          // keyboard first to see the current frame.
          WidgetsBinding.instance.addPostFrameCallback(
            (_) => _scrollToBottom(),
          );
        });
      }
      return;
    }
    if (_connection?.sessionTaken ?? false) {
      _handBack(_takeUnsentPrompts(_connection), 'This session was opened elsewhere');
      setState(() => _showRetakeNotice = true);
      return;
    }
    _disconnectDebounce = Timer(const Duration(seconds: 3), () {
      if (mounted) setState(() => _showDisconnectBanner = true);
    });
  }

  /// A live slider to set the terminal font size (6–24). Applied instantly as
  /// you drag (smaller = more columns = less wrapping); persisted globally so
  /// every session and future launch keeps it. A resize follows because the
  /// column count changes with the font.
  void _showFontSizeDialog() {
    showDialog<void>(
      context: context,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, setSheet) => AlertDialog(
          title: const Text('Terminal text size'),
          content: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Text(
                '${_termFontSize.round()} pt',
                style: Theme.of(ctx).textTheme.titleLarge,
              ),
              Slider(
                min: 6,
                max: 24,
                divisions: 18,
                value: _termFontSize,
                label: '${_termFontSize.round()}',
                onChanged: (v) {
                  setSheet(() {});
                  setState(() => _termFontSize = v);
                },
              ),
              const Text(
                'Smaller fits more columns — less line wrapping of wide output.',
                style: TextStyle(fontSize: 12),
                textAlign: TextAlign.center,
              ),
            ],
          ),
          actions: [
            TextButton(
              onPressed: () async {
                final prefs = await SharedPreferences.getInstance();
                await prefs.setDouble('wt.termFontSize', _termFontSize);
                if (ctx.mounted) Navigator.of(ctx).pop();
              },
              child: const Text('Done'),
            ),
          ],
        ),
      ),
    );
  }

  /// "Retake" action for the "Opened elsewhere" notice: exactly `close()` +
  /// `openTerminal()` again, via the same `_attach()` path used everywhere
  /// else a fresh connection is needed.
  void _retake() {
    setState(() {
      _showDisconnectBanner = false;
      _showRetakeNotice = false;
    });
    _attach();
  }

  /// The terminal's own `onOutput` — fires for direct keystrokes in raw mode
  /// and for anything routed through [Terminal.paste] (compose send/paste).
  void _handleTerminalOutput(String data) {
    if (_ctrlSticky && data.length == 1) {
      final code = data.codeUnitAt(0) & 0x1f;
      // #283: the PTY gets a control byte, not the letter the IME holds.
      _finishTerminalComposing();
      _connection?.sendInput(String.fromCharCode(code));
      setState(() => _ctrlSticky = false);
      return;
    }
    if (_altSticky && data.length == 1) {
      // Alt/Meta = ESC prefix before the character.
      _finishTerminalComposing();
      _connection?.sendInput('\x1b$data');
      setState(() => _altSticky = false);
      return;
    }
    _connection?.sendInput(terminalOutputToPty(data));
  }

  void _onSelectionChanged() {
    // Only the toolbar's visibility depends on this — a plain rebuild is
    // enough, no other state to sync.
    if (mounted) setState(() {});
  }

  /// #194 Part 1 — adds or removes `_onTerminalTailChanged` as a listener on
  /// `_terminal`, matching whether the strip is allowed to be live right now.
  ///
  /// Call this any time something the gate depends on changes. In practice
  /// that is `_recomputeActiveLens`, the ONE place `_activeLens` is written
  /// (#130) and also the method `_onSessionsUpdate` already calls after every
  /// status update — so a single call site there covers both a lens flip and
  /// a status change into or out of 'working', with no second wiring path to
  /// keep in sync.
  ///
  /// Idempotent: safe to call from anywhere, any number of times, since it
  /// only acts when the desired subscription state actually differs from
  /// [_listeningToTerminalTail].
  void _updateTerminalTailSubscription() {
    // `_session != null` is not redundant with the status gate: a GONE session
    // (`_onSessionGone` drops `_session` without routing through
    // `_recomputeActiveLens`) has a null status, and `terminalTailGateOpen`
    // deliberately reads null as OPEN — that is for a session whose first
    // status has not arrived yet, which is a live session, not a departed one.
    // Without this clause the listener would stay attached to a terminal that
    // will never speak again. Review found this as the one path where a gate
    // input changes without the updater running; this closes it rather than
    // leaving the comment below slightly untrue.
    final shouldListen = _session != null &&
        _activeLens == 'chat' &&
        terminalTailGateOpen(_session?.status);
    if (shouldListen == _listeningToTerminalTail) return;
    if (shouldListen) {
      _terminal.addListener(_onTerminalTailChanged);
      _listeningToTerminalTail = true;
      _recomputeTerminalTail(); // pick up whatever is already on screen, now
    } else {
      _terminal.removeListener(_onTerminalTailChanged);
      _listeningToTerminalTail = false;
      _terminalTailThrottle?.cancel();
      _terminalTailThrottle = null;
      if (_terminalTail.isNotEmpty && mounted) {
        setState(() => _terminalTail = const []);
      }
    }
  }

  /// Recomputes the strip's tail from the terminal's CURRENT SCREEN — never
  /// the whole scrollback, see `terminalTailLines`'s own doc — and rebuilds
  /// only when it actually changed. `_terminal.notifyListeners()` fires on
  /// every PTY chunk, and most chunks (a spinner frame, a cursor blink)
  /// change nothing about the last few non-blank rows; `listEquals` is the
  /// cost gate that keeps those from costing a frame.
  /// `Terminal.write` notifies on EVERY PTY chunk, so this is the hot path.
  /// It only schedules; [_recomputeTerminalTail] does the work, at most once
  /// per [_kTerminalTailThrottle].
  ///
  /// WHY A THROTTLE AND NOT JUST `listEquals`. `listEquals` dedups an
  /// UNCHANGED tail, which covers a quiet terminal — but not a streaming one,
  /// where the tail genuinely differs every chunk. And the status gate does
  /// not close during output as often as it looks: Codex can never report
  /// `working` at all (OSC 9 fires only on an approval and a turn end, so
  /// turn-start is unreachable by construction), `active` is every session's
  /// birth status and the steady state of any hook-less session, and
  /// compaction is deliberately left open because #129 measured Claude
  /// reporting *idle* partway through it. In all three, a whole turn streams
  /// with the gate open — and an unthrottled rebuild there is precisely PR
  /// #107's cost class: a full-window present every vsync, on a phone, for the
  /// length of the turn. The throttle also swallows the ~1s burst at the start
  /// of every Claude turn, while the status change is still in flight through
  /// the repository's debounce and refresh.
  ///
  /// Trailing, not leading: what this strip is FOR is a terminal that has
  /// stopped and is waiting, so the last state is the only one that matters
  /// and arriving a quarter second later costs nothing.
  void _onTerminalTailChanged() {
    if (_terminalTailThrottle?.isActive ?? false) return;
    _terminalTailThrottle = Timer(_kTerminalTailThrottle, () {
      _terminalTailThrottle = null;
      if (_listeningToTerminalTail) _recomputeTerminalTail();
    });
  }

  void _recomputeTerminalTail() {
    final buffer = _terminal.buffer;
    // ONE owner for the indexing rule (`util/terminal_tail.dart`) — the screen
    // and the tests call the same function, so a test cannot pass against an
    // indexing bug the screen has. It is also where the #81 clamp lives.
    final w = terminalTailWindow(
      lineCount: buffer.lines.length,
      viewHeight: buffer.viewHeight,
    );
    String rowText(int i) => buffer.lines[w.base + i].getText();
    // #210 — a screen that merely ENDS in the agent's composer has nothing this strip
    // can usefully say. Its last rows are the composer's own footer, identical on every
    // idle session, and what sits ABOVE the composer is transcript that the chat lens
    // behind this strip is already rendering. Staying empty here is what makes the strip
    // MEAN something on the occasions it does appear.
    //
    // The marker comes from the server's registry through AgentCatalog, never from a
    // constant here. A null marker falls through to the tail — the pre-#210 behaviour
    // exactly — which covers Codex, a plain shell, and an unreachable server.
    //
    // It also covers a NARROW STARTUP RACE, stated rather than engineered around:
    // the catalogue is fetched at launch (by DashboardScreen, or by HomeShell when the
    // app opens on Mission Control, #513), so by the time a session opens the
    // fetch has all but always landed. Open one inside that window and the strip shows
    // the footer until the NEXT recompute — and recomputes are driven by PTY output, so
    // on a truly silent session it would persist. In practice Claude's composer repaints
    // (a rotating placeholder, a ticking status line) within seconds. The cost of losing
    // that race is one stale strip, i.e. the behaviour this change replaces; the cost of
    // wiring a listener for it would be new cross-screen state to keep coherent.
    final next = terminalStripLines(
      rowCount: w.rows,
      rowText: rowText,
      composer: AgentCatalog.instance[_session?.agent]?.composerPattern,
    );
    if (listEquals(next, _terminalTail)) return;
    if (mounted) setState(() => _terminalTail = next);
  }

  /// Copies the current selection to the clipboard (owner priority: fix
  /// broken copy/paste) — invoked by the on-selection toolbar, #49's
  /// right-click/long-press menu, and #52's Ctrl+C / Ctrl+Shift+C shortcut.
  /// The actual clipboard write is [copyTerminalSelection] (the SSOT all
  /// three share); this just adds the "Copied" snackbar on top.
  void _copySelection() {
    final text = copyTerminalSelection(_terminal, _terminalController);
    if (text == null) return;
    ScaffoldMessenger.of(context).showSnackBar(
      const SnackBar(content: Text('Copied'), duration: Duration(seconds: 1)),
    );
  }

  /// The terminal's Ctrl+C / Ctrl+Shift+C handler (#52), wired as
  /// [TerminalView.onKeyEvent] — which `terminal_view.dart` calls BEFORE its
  /// own default shortcuts (Ctrl+Shift+C copy) and before `Terminal.keyInput`
  /// (bare Ctrl+C → SIGINT). Returning [KeyEventResult.handled] here pre-empts
  /// both, so copying never also leaks a `c` or `\x03` to the PTY; returning
  /// `ignored` for a bare Ctrl+C with no selection lets both run normally, so
  /// `\x03` still reaches the PTY exactly as before (#11 must not regress).
  KeyEventResult _handleTerminalCopyShortcut(FocusNode node, KeyEvent event) {
    if (event is! KeyDownEvent || event.logicalKey != LogicalKeyboardKey.keyC) {
      return KeyEventResult.ignored;
    }
    final hw = HardwareKeyboard.instance;
    final triggered = terminalCopyShortcutTriggered(
      desktop: isDesktopPlatform(),
      ctrlOrCmdPressed:
          Platform.isMacOS ? hw.isMetaPressed : hw.isControlPressed,
      shiftPressed: hw.isShiftPressed,
      hasSelection: _terminalController.selection != null,
    );
    if (!triggered) return KeyEventResult.ignored;
    _copySelection();
    return KeyEventResult.handled;
  }

  /// Pastes clipboard text into the terminal PTY (#49 context-menu Paste).
  /// Always targets the terminal (unlike [_pasteFromClipboard], which routes to
  /// the compose field outside raw mode) — the user explicitly asked the
  /// terminal to paste. Goes through [Terminal.paste] → `onOutput` →
  /// [terminalOutputToPty], so bracketed-paste markers and the LF→CR carve-out
  /// apply exactly as the toolbar Paste does.
  Future<void> _pasteIntoTerminal() async {
    final data = await Clipboard.getData(Clipboard.kTextPlain);
    final text = data?.text;
    if (text == null || text.isEmpty) return;
    _finishTerminalComposing();
    _terminal.paste(text);
    _scrollToBottom();
  }

  /// Selects the whole terminal buffer (#49 "Select All"), then rebuilds so the
  /// selection toolbar reflects it.
  void _selectAllTerminal() {
    selectAllOnTerminal(_terminal, _terminalController);
    if (mounted) setState(() {});
  }

  /// Shows the terminal right-click context menu (#49) at [globalPos] with the
  /// clipboard actions valid for the current selection state, then runs the
  /// chosen action. Desktop-only in practice: it is wired to a secondary
  /// (right-button) tap, which touch devices never emit, so touch keeps xterm's
  /// own long-press selection + the on-selection Copy toolbar unchanged.
  Future<void> _showTerminalContextMenu(Offset globalPos) async {
    final overlay =
        Overlay.of(context).context.findRenderObject() as RenderBox?;
    if (overlay == null) return;
    final actions = terminalContextMenuActions(
      hasSelection: _terminalController.selection != null,
    );
    final selected = await showMenu<TerminalMenuAction>(
      context: context,
      position: RelativeRect.fromRect(
        globalPos & const Size(40, 40),
        Offset.zero & overlay.size,
      ),
      items: [
        for (final a in actions)
          PopupMenuItem<TerminalMenuAction>(
            value: a,
            child: Row(
              children: [
                Icon(_terminalMenuIcon(a), size: 18),
                const SizedBox(width: 10),
                Text(_terminalMenuLabel(a)),
              ],
            ),
          ),
      ],
    );
    if (selected == null) return;
    switch (selected) {
      case TerminalMenuAction.copy:
        _copySelection();
      case TerminalMenuAction.paste:
        await _pasteIntoTerminal();
      case TerminalMenuAction.selectAll:
        _selectAllTerminal();
    }
  }

  static IconData _terminalMenuIcon(TerminalMenuAction a) => switch (a) {
    TerminalMenuAction.copy => Icons.copy,
    TerminalMenuAction.paste => Icons.paste,
    TerminalMenuAction.selectAll => Icons.select_all,
  };

  static String _terminalMenuLabel(TerminalMenuAction a) => switch (a) {
    TerminalMenuAction.copy => 'Copy',
    TerminalMenuAction.paste => 'Paste',
    TerminalMenuAction.selectAll => 'Select All',
  };

/// Forks [session] straight from the app-bar overflow menu, without going
  /// through the full actions sheet — mirrors `_SessionActionsSheet._fork`
  /// (same auto-command, same "(fork)" name suffix) so both entry points
  /// behave identically. Only called when `session.claudeSessionId != null`
  /// (the menu item is disabled otherwise).
  Future<void> _forkFromMenu(Session session) async {
    final api = _api ?? ApiClient(session.server);
    try {
      final forked = await createFork(api, session);
      SessionRepository.instance.noteCreated(forked);
      if (!mounted) return;
      pushSessionScreen(context, forked.id, initialSession: forked);
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(
          context,
        ).showSnackBar(SnackBar(content: Text('Fork failed: $e')));
      }
    }
  }

  /// #380 - opens a relative from the family strip or sheet the way this screen
  /// was opened: the split pane selects it ([SessionSelection] is what that pane
  /// shows); anywhere else it becomes the one session screen on the stack, never
  /// a second live copy of one already open.
  void _openRelated(Session s) {
    final exit = sessionExitFor(embedded: widget.embedded, standalone: widget.standalone);
    if (exit == SessionExit.clearSelection) {
      SessionSelection.instance.select(s.id);
      return;
    }
    openSessionOnStack(context, s.id, initialSession: s);
  }

  // --- Compose bar: text changes, live '/' streaming, history -------------

  /// Reacts to every change of [_composeController] — but a pure caret/
  /// selection move (no text change) is a no-op here, matching the web
  /// compose bar where only its `input` DOM event (not `setSelectionRange`)
  /// drives history-walk-reset and live-mode detection.
  void _onComposeChanged() {
    final text = _composeController.text;
    if (text == _lastComposeText) return;
    final prevComposeText = _lastComposeText;
    _lastComposeText = text;

    if (_settingComposeProgrammatically) {
      // Programmatic sets (history recall, draft restore, clear-on-send)
      // never reset history-walking or (re-)trigger live streaming — mirrors
      // the web bar, where only a real DOM `input` event does either.
      _settingComposeProgrammatically = false;
    } else if (_dictation?.isListeningTo(_composeController) ?? false) {
      // #291 — words from the mic are not keystrokes. Taking the typed branch
      // let an armed sticky Ctrl turn a dictated "I" into a control byte (Ctrl+C
      // interrupts the agent), and a dictated "slash …" enter live mode and
      // stream every revision to the PTY. The field is unfocused while
      // dictating, so no real keystroke can arrive in this state. The draft
      // save below still runs, which is wanted.
      _historyActive = false;
    } else {
      // Sticky Ctrl applies to the NEXT typed character no matter where it's
      // typed: with the compose field focused the char never reaches the PTY
      // via onOutput, so intercept it here — send the control code, restore
      // the field, disarm. (Ctrl+C while composing must interrupt Claude.)
      if ((_ctrlSticky || _altSticky) && text.length > prevComposeText.length) {
        final reaction = resolveStickyModifierInput(
          prevText: prevComposeText,
          text: text,
          ctrlSticky: _ctrlSticky,
        );
        if (reaction.consumed) {
          _finishTerminalComposing();
          _connection?.sendInput(reaction.controlByte!);
          _settingComposeProgrammatically = true;
          _composeController.value = TextEditingValue(
            text: reaction.restoredText!,
            selection: TextSelection.collapsed(offset: reaction.restoredOffset!),
          );
          _lastComposeText = reaction.restoredText!;
          setState(() {
            _ctrlSticky = false;
            _altSticky = false;
          });
          return;
        }
        // A multi-character insertion (a paste — including the key strip's own
        // Paste button, which sets the compose value directly) is not a single
        // keystroke; see resolveStickyModifierInput's doc for why the old
        // single-char behaviour silently dropped the rest of it (#193). Disarm
        // and fall through: the whole insertion stands as ordinary compose text.
        setState(() {
          _ctrlSticky = false;
          _altSticky = false;
        });
      }
      _historyActive = false;
      // A buffer starting with '/' goes live (every platform): stream it to the
      // terminal so Claude's own slash-command menu renders and narrows as you
      // type. The menu lives in the terminal, so switch there to show it —
      // remembering the prior lens so we can hop back once the command is sent.
      // #147 — do not ENTER live mode while the agent is still booting.
      //
      // The first cut of this gated `_streamComposeLive` instead, and that
      // reintroduced the exact loss #147 exists to prevent: live mode was still
      // entered, nothing was ever streamed to the PTY, and `_sendCompose`'s live
      // branch assumes the body already went — so pressing Send delivered a bare
      // CR and the command silently vanished. Caught in re-review of PR #150.
      //
      // Refusing entry keeps the text a NORMAL draft: submit stays blocked until
      // ready, and then Send delivers the whole line through
      // buildComposeSubmission. The only thing lost is the live slash MENU
      // during boot, and the next keystroke after ready re-enters live mode.
      if (!_composeLive &&
          (_session?.agentReady ?? true) &&
          slashStartsLiveStream(text)) {
        _composeLive = true;
        _composeLiveSent = '';
        _liveHigh = 0;
        _liveTabbed = false;
        _lensPinLiveSlash = true;
        _liveCommandText = text;
        _recomputeActiveLens();
      }
      if (_composeLive) {
        _streamComposeLive(text);
        // Deleted the whole typed line before sending — leave live mode and hop
        // back. Suppressed once Tab has completed the command: the terminal then
        // holds chars the field never had, and Backspace-on-empty (onBackspace)
        // forwards raw DELs to clear them, so the empty field is NOT the end.
        if (text.isEmpty && !_liveTabbed) {
          _composeLive = false;
          _composeLiveSent = '';
          _restoreLensAfterLive();
        }
      }
    }

    _draftDebounce?.cancel();
    _draftDebounce = Timer(const Duration(milliseconds: 400), _saveDraft);
    if (mounted) setState(() {});
  }

  /// Streams the prefix-diff between what's already been sent for the live
  /// line and the field's current value: backspaces erase removed chars,
  /// then the new suffix follows. Self-correcting against IME re-sends.
  ///
  /// It streams [composeLiveProjection] of the buffer, not the buffer: the agent's TUI
  /// prompt this mirrors is ONE line, and a newline streamed as `\r` would SUBMIT it. That
  /// is what made Enter fire a '/'-line on mobile (and Ctrl+Enter fire one on desktop)
  /// while both merely insert a newline everywhere else — the lens-dependent Enter that
  /// #55 §1 forbids. `_composeLiveSent` holds the same projection, so the diff stays honest.
  void _streamComposeLive(String val) {
    // #147 — this path writes bytes AS YOU TYPE, so a `/co` typed in the first
    // seconds would land on bash's command line and the worker would then type
    // `claude --resume ...` onto that same line, running `/coclaude --resume ...`
    // and starting no agent at all. It is guarded at the ONE place live mode is
    // entered (see onChanged), not here: a second gate in a second place is how
    // the two come to disagree, and gating here alone was measured to lose the
    // whole command on Send.
    val = composeLiveProjection(val);
    _liveCommandText = val; // #131 — '/st' becomes '/status' as it is typed
    final conn = _connection;
    // #921 — nowhere to type (a connection taken over never sends again): do not count it as typed
    if (conn == null || conn.sessionTaken) return;
    final diff = _liveDiff(val);
    _composeLiveSent = val;
    if (val.length > _liveHigh) _liveHigh = val.length;
    final out = diff.erase + diff.type;
    if (out.isNotEmpty) {
      _finishTerminalComposing();
      conn.sendInput(out, tag: _liveWrite());
      _scrollToBottom();
    }
  }

  /// What turns the line the session has into [val]: DELs for what to drop, then what to type.
  ({String erase, String type}) _liveDiff(String val) {
    var i = 0;
    final n = _composeLiveSent.length < val.length
        ? _composeLiveSent.length
        : val.length;
    while (i < n && _composeLiveSent[i] == val[i]) {
      i++;
    }
    return (erase: _dels(_composeLiveSent.length - i), type: val.substring(i));
  }

  static String _dels(int count) => String.fromCharCodes(List.filled(count, 0x7f));

  _LiveWrite _liveWrite() => _LiveWrite(_liveHigh + (_liveTabbed ? 64 : 0));

  /// #921 — a live '/' line is a second copy of the box, in the session's prompt. This takes it back
  /// and leaves live mode, so the box is the only copy. After a Tab the session's line is longer than
  /// what was typed, by how much is not knowable here, so up to a command name more is erased.
  void _eraseLiveLine() {
    if (!_composeLive) return;
    _finishTerminalComposing(); // #283
    final count = _composeLiveSent.length + (_liveTabbed ? 64 : 0);
    if (count > 0) _connection?.sendInput(_dels(count), tag: _liveWrite());
    _composeLive = false;
    _composeLiveSent = '';
    _liveTabbed = false;
  }

  /// Sends the composed buffer as ONE atomic PTY frame (body + submit `\r`
  /// together — see [buildComposeSubmission], the #44 fix). Any staged
  /// attachments (#29/#90) share that single frame: every path and then the
  /// prompt, one per line, inside ONE bracketed paste — see
  /// [buildAttachmentSubmission] for why a paste per attachment lost files.
  /// A live '/' line just needs a commit `'\r'`
  /// (its body already streamed char-by-char). An empty buffer with no
  /// attachments still sends a bare `'\r'` — e.g. to dismiss a prompt.
  ///
  /// Guards on a live connection first: if there's no PTY to submit to, the
  /// buffer is kept (not cleared into the void) so the user's text survives to
  /// retry — mirroring the web client's `if (WS not open) return`.
  // --- Dictation (#291): the mic in the compose bar --------------------------

  /// Android only; null hides the mic.
  DictationService? get _dictation =>
      DictationService.supported ? DictationService.instance : null;

  /// The mic. Starting closes the keyboard first - winning that screen space
  /// back is the whole feature - and dictates at the caret.
  void _toggleDictation() {
    final d = _dictation;
    if (d == null) return;
    toggleDictation(d, _composeController, _composeFocusNode);
  }

  /// Puts the caret in the compose field — unless the mic is listening there.
  /// Every programmatic focus (switching to Chat, staging an attachment, leaving
  /// raw mode) used to end dictation and raise the very keyboard it exists to
  /// keep closed; only the user tapping the field should do that.
  void _focusCompose() {
    if (_dictation?.isListeningTo(_composeController) ?? false) return;
    _composeFocusNode.requestFocus();
  }

  /// Tapping the field means "I want to type": the keyboard opens as it always
  /// has, and dictation ends rather than writing into text being edited.
  void _onComposeFocusForDictation() =>
      endDictationOnFocus(_dictation, _composeController, _composeFocusNode);

  void _sendCompose() {
    final conn = _connection;
    if (conn == null) return; // no PTY — keep the buffer, don't clear (#44)
    // #919: a connection taken over never sends again. Keep the box.
    if (conn.sessionTaken) {
      _sayNotSent('This session is open elsewhere');
      return;
    }
    // #291 — what is in the box is what gets sent. A word still being heard
    // must not land in the field after it was cleared for the next prompt.
    _dictation?.cancelFor(_composeController);
    _finishTerminalComposing(); // #283 - every branch below writes to the PTY
    final val = _composeController.text;
    // #179 — ANY submit answers "did the last one land": whatever was showing
    // is now stale, and a fresh watch (if this one gets one) will report on
    // THIS text, not that one.
    _dismissSubmitUnconfirmedNotice();
    if (_composeLive) {
      // #110 — the text is already in the prompt, but any staged attachments are
      // NOT: they only ever travelled in the paste this branch used to skip.
      final livePaths = [for (final a in _attachments) a.path];
      // #216 — the echo is registered with the SAME string this submit leaves in
      // the agent's prompt, not with the compose text alone. With attachments the
      // two differ, and the mismatch left a permanent orphaned `Queued` bubble.
      if (val.isNotEmpty) {
        _submittedPrompts.add(liveAttachmentSubmissionText(val, livePaths));
      }
      // #921 — type what the session has not had (nothing, unless dictation or a missing connection
      // left it behind) in the same frame as the submit. DELs go apart: the worker pastes a long
      // body, and a pasted DEL deletes nothing.
      final owed = _liveDiff(composeLiveProjection(val));
      if (owed.erase.isNotEmpty) conn.sendInput(owed.erase, tag: _liveWrite());
      conn.sendInput(
        owed.type + buildLiveAttachmentSubmission(livePaths),
        tag: val.isEmpty && livePaths.isEmpty
            ? null
            : _SentPrompt(val, List.of(_attachments),
                val.isEmpty ? null : liveAttachmentSubmissionText(val, livePaths),
                liveChars: _liveWrite().chars),
      );
      _pushComposeHistory(val);
      // #131 — sent, so a TUI-only command keeps the Terminal lens it needs.
      _clearComposeInput(sent: true);
      _scrollToBottom();
      return;
    }
    // Nothing to send (no text, no images) → a bare submit Enter.
    if (val.isEmpty && _attachments.isEmpty) {
      conn.sendInput('\r');
      _scrollToBottom();
      return;
    }
    // Optimistic Chat echo (#31): show the prompt immediately, before Claude's
    // transcript reflects it. Reconciled/deduped in ConversationView. Skipped for
    // an image-only send (empty text) — the echo path ignores empty strings.
    final paths = [for (final a in _attachments) a.path];
    if (val.isNotEmpty) {
      // #216 — registered with what the submit actually puts on the wire as typed
      // text, which with attachments is `paths + val`, not `val`. Registering `val`
      // meant the echo could never match the real turn and the muted `Queued`
      // bubble stayed beside it for good.
      _submittedPrompts.add(attachmentSubmissionText(paths, val));
      // #179 — this client's own copy of what it just sent, kept for a
      // possible restore; overwrites whatever was pending before, so it
      // always names the LAST real prompt this compose bar submitted.
      //
      // DELIBERATELY THE TYPED TEXT ONLY, unlike the echo above: this one is
      // restored INTO THE COMPOSE BOX if the submit goes unconfirmed, and the
      // attachments are staged separately. Handing back a box pre-filled with
      // file paths the user never typed would be a worse recovery than none.
      _rememberSubmittedPrompt(val);
    }
    // #29/#90: every staged path AND the prompt travel in ONE bracketed paste.
    // The byte rule lives in buildAttachmentSubmission — see its doc for the two
    // measured defects that one-frame-per-attachment produced.
    conn.sendInput(
      buildAttachmentSubmission(paths, val),
      tag: _SentPrompt(val, List.of(_attachments),
          val.isEmpty ? null : attachmentSubmissionText(paths, val)),
    );
    _pushComposeHistory(val);
    _clearComposeInput();
    // #131 — an ordinary prompt means the user is done reading whatever TUI
    // output held them in the terminal, and its reply belongs in Chat.
    _releaseCommandPin();
    if (slashStartsLiveStream(val)) _pinTerminalFor(val);
    _scrollToBottom();
  }

  /// #131 — a command whose whole result is terminal paint holds the Terminal lens.
  void _pinTerminalFor(String command) {
    if (!CommandPolicy.instance.pinsTerminal(command)) return;
    _lensPinLiveSlash = true;
    _liveCommandText = command;
    _recomputeActiveLens();
  }

  /// Submit an explicit prompt to the SESSION — the main agent's PTY — via the same
  /// path the compose bar uses (`buildComposeSubmission` → one frame, plus the #31
  /// optimistic echo). The chat subagent sheet calls this so you can type from the
  /// subagent view exactly as the terminal lens lets you while a subagent runs: there
  /// is no channel to a specific subagent, so this reaches the session and the main
  /// agent, like any prompt.
  void sendSessionPrompt(String text) {
    final conn = _connection;
    if (conn == null) return; // no PTY — nothing to submit to
    final val = text.replaceFirst(RegExp(r'[\r\n]+$'), '');
    if (val.trim().isEmpty) return;
    // #179 — a fresh submit to the SAME PTY makes any notice about an older one
    // stale. This path has its own text box (the subagent sheet), not the compose
    // bar, so there is nothing to restore INTO — but it IS a client write the
    // server watches, so it must still CLEAR the pending prompt. Leaving the
    // compose bar's older (and successful) prompt pending here would make the
    // next report restore the wrong words. Found in review.
    _dismissSubmitUnconfirmedNotice();
    _rememberSubmittedPrompt(null);
    final prompt = _SentPrompt(val, const [], val);
    if (conn.sessionTaken) {
      _handBack([prompt], 'This session is open elsewhere');
      return;
    }
    _submittedPrompts.add(val); // optimistic "Queued" echo (#31)
    _finishTerminalComposing();
    conn.sendInput(buildComposeSubmission(val), tag: prompt);
    _pushComposeHistory(val);
    _scrollToBottom();
  }

  /// Empties [conn]'s buffer: the prompts in it, for the caller to hand back. #921: a live line in
  /// it never arrived whole, so the session's line is owed an erase and the box is the only copy.
  List<_SentPrompt> _takeUnsentPrompts(TerminalConnection? conn) {
    final prompts = <_SentPrompt>[];
    var held = 0;
    for (final w in conn?.takeUnsent() ?? const <BufferedWrite>[]) {
      switch (w.tag) {
        case final _SentPrompt prompt:
          prompts.add(prompt);
          if (prompt.liveChars > held) held = prompt.liveChars;
        case final _LiveWrite live:
          if (live.chars > held) held = live.chars;
      }
    }
    if (held > 0) {
      if (held > _owedErase) _owedErase = held;
      _composeLive = false;
      _composeLiveSent = '';
      _liveTabbed = false;
    }
    return prompts;
  }

  /// The draft with the never-sent prompts ahead of it: nothing the user wrote is dropped.
  String _withUnsent(List<_SentPrompt> prompts) => [
        for (final p in prompts) p.text,
        _composeController.text,
      ].where((t) => t.isNotEmpty).join('\n');

  /// #919: these never left the device and nothing will send them, so they go back to the user.
  void _handBack(List<_SentPrompt> prompts, String why) {
    if (prompts.isEmpty || !mounted) return;
    // A live '/' line is mirrored into the PTY as it is edited, so leave that box alone.
    if (!_composeLive) _setComposeText(_withUnsent(prompts));
    setState(() {
      for (final a in prompts.expand((p) => p.attachments)) {
        if (!_attachments.any((held) => held.path == a.path)) _attachments.add(a);
      }
    });
    for (final p in prompts) {
      if (p.echo case final echo?) _retractedPrompts.add(echo);
    }
    unawaited(_saveDraft());
    unawaited(_saveAttachments());
    _sayNotSent(why);
  }

  void _sayNotSent(String why) {
    if (!mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(
        content: Text('$why. Not sent: your text is still in the box.'),
        duration: const Duration(seconds: 6),
      ),
    );
  }

  void _pushComposeHistory(String text) {
    final trimmed = text.replaceFirst(RegExp(r'[\r\n]+$'), '');
    if (trimmed.isEmpty) return;
    if (_sendHistory.isEmpty || _sendHistory.last != trimmed) {
      _sendHistory.add(trimmed);
    }
    if (_sendHistory.length > _kMaxHistory) {
      _sendHistory.removeRange(0, _sendHistory.length - _kMaxHistory);
    }
    _historyActive = false;
    unawaited(_persistHistory());
  }

  void _clearComposeInput({bool sent = false, bool keepAttachments = false}) {
    _settingComposeProgrammatically = true;
    _composeLive = false;
    _composeLiveSent = '';
    _liveTabbed = false;
    _historyActive = false;
    _composeController.clear();
    // #29: drop any staged image chips too (they were just sent). setState so the
    // chip strip disappears — the controller listener only rebuilds the field.
    if (!keepAttachments && _attachments.isNotEmpty) {
      _attachments.clear();
      if (mounted) setState(() {});
    }
    _restoreLensAfterLive(sent: sent);
    unawaited(_saveDraft());
    // Must follow the clear above, unconditionally: if the persisted copy
    // outlived the send, the next visit would re-stage images the agent has
    // already been given and quietly attach them twice (#113).
    unawaited(_saveAttachments());
  }

  /// Esc from the compose bar sends ESC to the terminal (interrupt / close a
  /// menu). While a live '/' line is up, it also cancels the line client-side —
  /// clearing the field and hopping back to the lens we came from — so the user
  /// can always bail out of the slash menu cleanly (incl. after a Tab completion
  /// left the field and terminal out of length-sync).
  void _composeEscape() {
    _sendRawToTerminal('\x1b');
    if (_composeLive) _clearComposeInput(keepAttachments: true); // #925 — nothing was sent
  }

  /// After a live '/' command ends (sent, deleted to empty, or Esc), drop the
  /// pin — so running /compact from Chat returns to Chat, not the terminal the
  /// menu rendered in. No-op for lines that never went live: the pin was never
  /// raised, and the resolver was already answering the un-pinned lens.
  ///
  /// #130: this used to restore a `_lensBeforeLive` SNAPSHOT taken when the line
  /// went live. Dropping the pin and recomputing is the same answer without the
  /// staleness — if the user toggled lenses during the command, the snapshot
  /// would have overwritten their newer choice with the older one.
  /// #131 — [sent] distinguishes a command that RAN from one that was cancelled,
  /// and only a command that ran can have a result worth staying for.
  ///
  /// A command whose entire result is TUI paint (`/status`, `/usage` — measured:
  /// their transcript record is a `local_command` line reading "Settings dialog
  /// dismissed", and nothing else) has nothing waiting in Chat, so hopping back
  /// would land the user on an invocation with no answer. That is the reported
  /// bug, and it is why the pin outlives the send for those. It is dropped by the
  /// next ordinary prompt or an explicit lens toggle — both of which mean "I am
  /// done reading this".
  ///
  /// Cancelling (delete-to-empty, Esc) always unpins: nothing ran, so there is
  /// nothing to read.
  /// #188 — the slash-command sheet. Its rows ARE the server's table: this
  /// screen chooses nothing about which commands appear, what they are called,
  /// their order, or which one asks first.
  Future<void> _showQuickCommands() async {
    final rows = CommandPolicy.instance.quickCommands;
    if (rows.isEmpty) return;
    final picked = await showAppBottomSheet<QuickCommand>(
      context: context,
      showDragHandle: true,
      builder: (sheetContext) {
        final theme = Theme.of(sheetContext);
        return Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            for (final c in rows)
              ListTile(
                leading: Icon(
                  c.isDestructive
                      ? Icons.delete_sweep_outlined
                      : Icons.bolt_outlined,
                  color: c.isDestructive ? theme.colorScheme.error : null,
                ),
                title: Text(
                  c.label,
                  style: c.isDestructive
                      ? TextStyle(color: theme.colorScheme.error)
                      : null,
                ),
                subtitle: Text(
                  c.text,
                  style: theme.textTheme.bodySmall?.copyWith(
                    fontFamily: 'monospace',
                    // 'monospace' is an Android/fontconfig alias that resolves
                    // to NOTHING on Windows, macOS and iOS (#145).
                    fontFamilyFallback: const [
                      'Consolas',
                      'Menlo',
                      'Courier New',
                    ],
                  ),
                ),
                onTap: () => Navigator.of(sheetContext).pop(c),
              ),
          ],
        );
      },
    );
    if (picked != null) await _runQuickCommand(picked);
  }

  /// Run one. Two rules, both inherited rather than reinvented:
  ///
  /// 1. It is an ORDINARY compose submission. Measured on a real Claude TUI
  ///    (`scripts/rig/probe-slash-submit.js`): an atomic `/cmd` + CR runs the
  ///    command exactly as a typed live-`/` line does, so this adds no byte rule
  ///    of its own and the worker still owns submit timing (#55).
  /// 2. It lands where a TYPED one would. The lens pin is the same field the
  ///    live-`/` path sets, so `/clear` and the TUI-paint panels hold the
  ///    Terminal lens while `/compact` stays in Chat with its indicator (#65) —
  ///    one notion of "where should the user stand", not a second one for buttons.
  Future<void> _runQuickCommand(QuickCommand c) async {
    // BEFORE the dialog, not after: `_showQuickCommands` awaited a bottom sheet to
    // get here, and the screen can be popped while that sheet is still settling.
    // Using `context` after that gap is `use_build_context_synchronously`.
    if (!mounted) return;
    if (c.isDestructive) {
      final ok = await showDialog<bool>(
        context: context,
        builder: (dialogContext) => AlertDialog(
          title: Text(c.label),
          content: Text(c.confirm!),
          actions: [
            TextButton(
              onPressed: () => Navigator.of(dialogContext).pop(false),
              child: const Text('Cancel'),
            ),
            FilledButton(
              onPressed: () => Navigator.of(dialogContext).pop(true),
              child: Text(c.label),
            ),
          ],
        ),
      );
      if (ok != true) return;
    }
    if (!mounted) return;
    // A half-typed live '/' line is ALREADY IN THE PTY — `_streamComposeLive`
    // writes it as you type (#55). Sending `/compact\r` on top of `/co` submits
    // `/co/compact` into Claude's OPEN FUZZY MENU: the wrong command runs, or
    // none does. Take it back through its own owner first.
    //
    // AFTER the confirm, never before: a cancelled `/clear` must not cost the
    // user the line they were typing.
    if (_composeLive) {
      _eraseLiveLine();
      _composeController.clear();
    }
    // Pin BEFORE sending, so a session update arriving between the send and the
    // pin cannot bounce the lens back mid-command — that is #130 exactly.
    _pinTerminalFor(c.text);
    sendSessionPrompt(c.text);
  }

  void _restoreLensAfterLive({bool sent = false}) {
    if (!_lensPinLiveSlash) return;
    if (sent && CommandPolicy.instance.pinsTerminal(_liveCommandText)) return;
    _lensPinLiveSlash = false;
    _liveCommandText = '';
    _recomputeActiveLens();
  }

  /// Tab has completed the command IN THE TERMINAL, so the terminal takes the
  /// line from here (#131).
  ///
  /// THE DIVERGENCE THIS ENDS. The live '/' stream is one-way — compose bar to
  /// terminal — so anything the TUI does to its own line is invisible to the
  /// field. Tab is the case that makes that unavoidable: Claude completes `/co`
  /// to `/compact` in the terminal while the field still holds `/co`. The old
  /// code knew ("the terminal then holds chars the field never had") and worked
  /// AROUND it, forwarding raw DELs on backspace and suppressing the
  /// delete-to-empty exit. Those workarounds exist because two inputs were
  /// showing two different lines.
  ///
  /// Handing the line over removes the second line instead of managing it. The
  /// client stops tracking a buffer it can no longer predict — so nothing can go
  /// stale — and the user types the rest where the true text already is. That is
  /// the acceptance bullet: after Tab, what you see in the input you are typing
  /// into IS what will be submitted.
  ///
  /// DESKTOP ONLY, and that is not a style choice. The terminal is only a usable
  /// typing surface where there is a hardware keyboard: on touch, xterm has no
  /// IME/soft-keyboard path, which is exactly why the compose bar exists and why
  /// #43 makes "there is always a usable input" an invariant. Handing the line to
  /// an unusable surface would strand a phone mid-command. Mobile therefore keeps
  /// the one-way mirroring and its workarounds. #55 draws this same line: the
  /// LAYOUT question is answered by available size, but the INPUT-SURFACE
  /// question is genuinely a platform one.
  ///
  /// The lens pin is raised again — the command is still being typed, in the
  /// terminal, and the user must stay there to finish it, even after a tap on
  /// Chat mid-line.
  void _handOverLineToTerminal() {
    if (!isDesktopPlatform() || !_composeLive) return;
    setState(() {
      _composeLive = false;
      _composeLiveSent = '';
      _liveTabbed = false;
      _lensPinLiveSlash = true;
    });
    _recomputeActiveLens();
    _settingComposeProgrammatically = true;
    _composeController.clear();
    _composeFocusNode.unfocus();
    // #923 — the focus node, not requestKeyboard(): that opens the IME connection, which a
    // hardwareKeyboardOnly (desktop) terminal does not have, so it did nothing.
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) _terminalFocusNode.requestFocus();
    });
    unawaited(_saveDraft());
  }

  /// The user submitted an ordinary prompt, so whatever TUI output they were kept
  /// in the terminal to read (#131) has been read. Releases a pin that outlived
  /// its command; a no-op otherwise.
  void _releaseCommandPin() {
    if (!_lensPinLiveSlash) return;
    _lensPinLiveSlash = false;
    _liveCommandText = '';
    _recomputeActiveLens();
  }

  /// Walks send history: first press (from empty, or continuing a walk)
  /// recalls the most recent entry, further presses step further back/
  /// forward. `dir` is -1 for older (↑), +1 for newer (↓).
  void _historyNav(int dir) {
    if (_sendHistory.isEmpty) return;
    if (!_historyActive) {
      _historyIndex = _sendHistory.length;
      _historyActive = true;
    }
    _historyIndex = (_historyIndex + dir).clamp(0, _sendHistory.length);
    final text = _historyIndex >= _sendHistory.length
        ? ''
        : _sendHistory[_historyIndex];
    _setComposeText(text);
  }

  void _setComposeText(String text) {
    _settingComposeProgrammatically = true;
    _composeController.value = TextEditingValue(
      text: text,
      selection: TextSelection.collapsed(offset: text.length),
    );
  }

  void _moveComposeCaret(int dir) {
    final text = _composeController.text;
    final current = _composeController.selection.start;
    final base = current < 0 ? text.length : current;
    final pos = (base + dir).clamp(0, text.length);
    _composeController.selection = TextSelection.collapsed(offset: pos);
  }

  // --- Key strip ------------------------------------------------------------

  /// In compose mode (not raw, not live, compose field focused): ↑/↓ walk
  /// send-history when the field is empty (or already mid-walk) — otherwise,
  /// and for every other key, the sequence goes straight to the terminal as
  /// before. ←/→ always move the compose caret in that same state (never sent
  /// to the terminal — there'd be nothing visible for them to navigate while
  /// composing). Composing a live '/' line exempts all of this: arrows pass
  /// straight through so they can navigate Claude's live slash menu.
  void _handleKeyStripKeyPress(String sequence) {
    final composeActive =
        composeBarVisible() && _composeFocusNode.hasFocus && !_composeLive;
    if (composeActive) {
      if (sequence == '\x1b[A' || sequence == '\x1b[B') {
        final dir = sequence == '\x1b[A' ? -1 : 1;
        if (_composeController.text.isEmpty || _historyActive) {
          _historyNav(dir);
          return;
        }
      } else if (sequence == '\x1b[D' || sequence == '\x1b[C') {
        _moveComposeCaret(sequence == '\x1b[D' ? -1 : 1);
        return;
      }
    }
    _sendRawToTerminal(sequence);
  }

  /// #283: the terminal view mirrors the soft keyboard's composing word to the
  /// PTY as it is typed, assuming the characters before the cursor are that
  /// word. Anything written around the keyboard (a key-strip key, a paste, a
  /// question answer, a compose-bar send) breaks that, so the word is finished
  /// first - otherwise a later autocorrect would backspace over text the word
  /// never typed. EVERY PTY write in this file calls it except the terminal's
  /// own output funnel; `terminal_ime_composing_test.dart` enforces that.
  void _finishTerminalComposing() =>
      _terminalViewKey.currentState?.finishComposing();

  void _sendRawToTerminal(String sequence) {
    _finishTerminalComposing();
    _handleTerminalOutput(sequence);
    _scrollToBottom();
  }

  /// #26: opens a printed http/https URL when its cell is tapped. The tapped
  /// [cell] carries an absolute buffer-line index; the line is rebuilt here,
  /// one character per CELL, so the tapped column maps to the right character.
  /// `getText()` cannot serve this even after #151 — it emits nothing for the
  /// second half of a wide glyph and stops at the last written column, both of
  /// which shift every index after them. A tap that ends a drag-selection is
  /// ignored, and only http/https ever launches (see [urlAtColumn]).
  Future<void> _onTerminalTapUp(TapUpDetails details, CellOffset cell) async {
    if (_terminalController.selection != null) return;
    final lines = _terminal.buffer.lines;
    final y = cell.y;
    if (y < 0 || y >= lines.length) return;
    final width = _terminal.viewWidth;
    final line = lines[y];
    final sb = StringBuffer();
    for (var i = 0; i < width; i++) {
      final cp = line.getCodePoint(i);
      sb.writeCharCode(cp == 0 ? 0x20 : cp);
    }
    final url = urlAtColumn(sb.toString(), cell.x);
    if (url == null) return;
    final uri = Uri.tryParse(url);
    if (uri == null) return;
    try {
      await launchUrl(uri, mode: LaunchMode.externalApplication);
    } catch (_) {
      // No handler / launch refused — best-effort, never crash the terminal.
    }
  }

  /// App-wide hardware-key hook (only Alt+V, to paste a clipboard image). Runs
  /// before focus dispatch, so it works while the terminal owns the keyboard in
  /// raw mode. Returns true to consume the key.
  /// The SINGLE owner of the Alt+V image-paste shortcut (#51). Registered on
  /// [HardwareKeyboard], it fires for the key regardless of which widget has
  /// focus, so it covers both the terminal and a focused compose field —
  /// ComposeBar deliberately does not also bind Alt+V (two handlers = two
  /// chips). [_pasteClipboardImage] then routes the image to the compose field
  /// or the terminal via [pasteImageIntoCompose].
  bool _globalKeyHandler(KeyEvent event) {
    if (event is KeyDownEvent &&
        event.logicalKey == LogicalKeyboardKey.keyV &&
        HardwareKeyboard.instance.isAltPressed) {
      _pasteClipboardImage();
      return true;
    }
    // #83: Ctrl+C copies the chat lens's selection. It lives HERE, with Alt+V,
    // rather than on a focus-scoped handler precisely because the compose field
    // normally holds focus in the chat lens — a focus-scoped shortcut is the
    // reason there was no copy path in the first place.
    if (event is KeyDownEvent &&
        event.logicalKey == LogicalKeyboardKey.keyC &&
        chatCopyShortcutTriggered(
          chatLens: _activeLens == 'chat',
          ctrlOrCmdPressed: HardwareKeyboard.instance.isControlPressed ||
              HardwareKeyboard.instance.isMetaPressed,
          hasChatSelection: _chatSelection.value.isNotEmpty,
          composeHasSelection: !_composeController.selection.isCollapsed,
        )) {
      Clipboard.setData(ClipboardData(text: _chatSelection.value));
      return true;
    }
    return false;
  }

  /// Pastes clipboard text into the compose field, or straight into the
  /// terminal (via [Terminal.paste], so bracketed-paste markers apply when the
  /// remote program wants them) in raw mode with the terminal on screen.
  Future<void> _pasteFromClipboard() async {
    final data = await Clipboard.getData(Clipboard.kTextPlain);
    final text = data?.text;
    if (text == null || text.isEmpty) return;
    // #923 — raw mode is on by default on desktop, so it alone would paste behind the Chat lens.
    if (_rawMode && terminalAcceptsInput(_activeLens)) {
      _finishTerminalComposing();
      _terminal.paste(text);
      _scrollToBottom();
    } else {
      _pasteIntoCompose(text);
    }
  }

  void _pasteIntoCompose(String text) {
    final controller = _composeController;
    final selection = controller.selection;
    final currentText = controller.text;
    final start = selection.isValid ? selection.start : currentText.length;
    final end = selection.isValid ? selection.end : currentText.length;
    final newText = currentText.replaceRange(start, end, text);
    controller.value = TextEditingValue(
      text: newText,
      selection: TextSelection.collapsed(offset: start + text.length),
    );
  }

  /// Stages an image as a compose-bar attachment chip (#29): [bytes] is the
  /// thumbnail preview, [path] the server file path delivered to Claude on send.
  void _addComposeAttachment(Uint8List bytes, String path) {
    final staged = _ComposeAttachment(bytes: bytes, path: path);
    _attachments.add(staged);
    if (!mounted) {
      // #166: staged anyway, and persisted by merge. This used to return here,
      // which threw away an image that was already uploaded whenever the screen
      // went away mid-pick — nothing rendered it, nothing saved it, and no
      // message said so.
      unawaited(_persistStagedAfterDispose([staged]));
      return;
    }
    setState(() {});
    unawaited(_saveAttachments()); // #113
    // Make sure the compose bar has focus so the new chip + send are right there.
    _focusCompose();
  }

  /// #90 — stage every dropped file as a compose attachment.
  ///
  /// A drop always stages, never types: the gesture lands on the session body,
  /// not on the agent's prompt line, so there is no destination to choose.
  Future<void> _attachDroppedFiles(List<DropItem> files) => _attachFiles(
        [for (final f in files) AttachCandidate.fromDropItem(f)],
        toCompose: true,
      );

  /// Puts a finished batch of uploaded paths where the user aimed them — the
  /// agent's prompt line — or stages them as chips when there is nothing live to
  /// deliver through. Returns how many were rerouted.
  ///
  /// Shared by every route behind the Attach button, because the failure it
  /// handles is not specific to one of them: the paths are on the server by the
  /// time we get here, so anything that just drops them is a silent loss of work
  /// the user already waited for.
  ///
  /// **`mounted`, not `_connection != null`.** The two come apart exactly where
  /// it matters: `dispose()` CLOSES the connection without nulling it (only the
  /// lifecycle-paused path nulls), and `sendInput` opens with `if (_closed)
  /// return`. A batch finishing just after the user backs out therefore found a
  /// non-null, dead connection and evaporated.
  int _deliverOrStagePaths(List<({String name, String path})> batch) {
    if (batch.isEmpty) return 0;
    final connection = mounted ? _connection : null;
    if (connection != null) {
      // ONE frame for the whole batch, not one per file: consecutive pastes land
      // in a single PTY read and the TUI folds them, so a multi-file pick would
      // deliver only its first path (#90). No submit CR — this is the user's own
      // prompt line and they press Enter themselves.
      _finishTerminalComposing();
      connection.sendInput(buildPastedPaths([for (final r in batch) r.path]));
      _scrollToBottom();
      return 0;
    }
    // NOT a failure, and reporting one would be a lie — every byte is on the
    // server. Two ways in, both ordinary: the SAF picker takes the activity to
    // `AppLifecycleState.paused`, which closes and nulls the socket while the
    // reattach on resume fetches scrollback over HTTP first, so a quick pick
    // outruns it; or the screen was disposed while the upload was in flight.
    // Stage the finished paths instead, where they sit one tap from being sent.
    //
    // Named chips even for an image: those bytes went out of scope with the loop
    // iteration that uploaded them, and holding a whole batch of full-size
    // photos in memory to draw a thumbnail on a reconnect path is the wrong
    // trade — the same decode cost the chip's cacheWidth avoids.
    final staged = [
      for (final r in batch) _ComposeAttachment(path: r.path, name: r.name),
    ];
    _attachments.addAll(staged);
    unawaited(mounted ? _saveAttachments() : _persistStagedAfterDispose(staged));
    if (mounted) {
      setState(() {});
      _focusCompose();
    }
    return batch.length;
  }

  /// Uploads a batch of files and stages them — the ONE path a dropped file
  /// (#90) and a picked file (#166) both take.
  ///
  /// Each file's BYTES are uploaded and the SERVER's path is what gets staged;
  /// the originating device's own path is never sent, because for a remote
  /// cluster session it names a file the agent cannot open — and would silently
  /// name the wrong file if a same-named one existed there. On submit every
  /// staged path and the prompt share ONE bracketed paste (see
  /// [buildAttachmentSubmission]), so there is no second submit path to keep in
  /// step (#51/#87) — and no run of consecutive pastes for the TUI to fold,
  /// which is what used to swallow all but the first dropped file.
  ///
  /// [toCompose] is the caller's decision, and it is made ONCE before anything
  /// is uploaded: the first staged chip steals compose focus, so re-reading the
  /// destination per file would split a single multi-file batch between the
  /// compose bar and the raw PTY — the same trap the image pick already hoists
  /// out of its loop.
  Future<void> _attachFiles(
    List<AttachCandidate> files, {
    required bool toCompose,
  }) async {
    final session = _session;
    if (session == null || files.isEmpty) return;
    final failures = <String>[];
    final tooLarge = <String>[];
    // Name AND path: the socket can vanish after the uploads succeed, and what
    // happens next has to name exactly the files it happened to — not the whole
    // batch, which would re-blame an already-counted failure and speak for one
    // that was refused on size and never attempted.
    final raw = <({String name, String path})>[];
    final stagedNow = <_ComposeAttachment>[];
    var rerouted = 0;
    for (final file in files) {
      try {
        // The SIZE first, from a stat rather than from the bytes. Reading first
        // and measuring after cannot guard the case that matters most: a 10 GB
        // ISO dropped on the desktop dies inside `read()` long before any check.
        // (On Android there is nothing left to save by then either way —
        // `file_selector_android` has already materialised the whole pick.)
        if (await file.length() > ApiClient.uploadLimitBytes) {
          // Named apart from a failure because "could not attach holiday.mp4"
          // sends someone hunting for a fault that is really a limit — and on a
          // phone the alternative is minutes of mobile data spent to earn a 413.
          tooLarge.add(file.name);
          continue;
        }
        final bytes = await file.read();
        if (bytes.isEmpty) {
          // A folder drop reads as empty rather than failing, and a pick can
          // name a genuinely empty file (a just-rotated log). Either way the
          // server rejects an empty body with 400, so report it here rather
          // than staging a chip that would deliver nothing.
          failures.add(file.name);
          continue;
        }
        final path = await ApiClient(
          session.server,
        ).uploadDroppedFile(bytes, filename: file.name);
        if (toCompose) {
          final staged = _ComposeAttachment(
            path: path,
            // Thumbnail only for an image; everything else gets a named chip.
            bytes: droppedFileIsImage(file.name) ? bytes : null,
            name: file.name,
          );
          // Unmounting mid-batch must not cost the files already uploaded, so
          // this neither returns nor skips: it stages either way and only the
          // repaint is conditional. `_saveAttachments` below needs no widget
          // (SharedPreferences keyed on the session id), so a batch that
          // finishes after the screen is gone still comes back with it (#113).
          stagedNow.add(staged);
          if (mounted) {
            setState(() => _attachments.add(staged));
          } else {
            _attachments.add(staged);
          }
        } else {
          raw.add((name: file.name, path: path));
        }
      } catch (_) {
        failures.add(file.name);
      }
    }
    if (toCompose) {
      // #113 — once, after the whole batch. MERGED when the screen is already
      // gone: re-entering the session mounts a new State that has restored its
      // own list, and a plain write from this dead one would overwrite it —
      // resurrecting chips removed over there, or dropping ones staged there.
      // Merging adds exactly the files this batch uploaded and arbitrates
      // nothing else.
      unawaited(mounted ? _saveAttachments() : _persistStagedAfterDispose(stagedNow));
      // Focus the compose bar once, after the loop — the chips and Send are there.
      if (mounted) _focusCompose();
    } else if (raw.isNotEmpty) {
      // `mounted`, not `_connection != null`. The two come apart exactly where
      // it matters: `dispose()` CLOSES the connection without nulling it (only
      // the lifecycle-paused path nulls), and `sendInput` opens with
      // `if (_closed) return`. So a batch finishing just after the user backs
      // out found a non-null, dead connection and evaporated — uploaded, never
      // pasted, never staged, no snackbar because the screen was gone. Reading
      // `mounted` sends the disposed case down the reroute branch below, which
      // stages and persists it instead.
      rerouted = _deliverOrStagePaths(raw);
    }
    if (!mounted) return;
    final message = attachBatchMessage(
      // Attempted, not picked: a file refused on size has its own clause, and
      // counting it here would make "2 of 4 files" read as though the other two
      // landed.
      total: files.length - tooLarge.length,
      failures: failures,
      tooLarge: tooLarge,
      rerouted: rerouted,
    );
    if (message != null) {
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(message)));
    }
  }

  /// #90 — wraps the session body so a file dropped anywhere on it attaches.
  ///
  /// Desktop only: drag-and-drop has no phone equivalent, and `DropTarget` would
  /// simply never fire there. The whole body is the target rather than the compose
  /// bar alone — on a tall window the bar is a thin strip at the bottom, and
  /// "aim at the 40px strip" is a worse gesture than the one it replaces.
  Widget _withFileDrop(Widget child) {
    if (!isDesktopPlatform()) return child;
    return DropTarget(
      onDragEntered: (_) => setState(() => _dragOver = true),
      onDragExited: (_) => setState(() => _dragOver = false),
      onDragDone: (detail) {
        setState(() => _dragOver = false);
        unawaited(_attachDroppedFiles(detail.files));
      },
      child: Stack(
        children: [
          child,
          if (_dragOver)
            Positioned.fill(
              child: IgnorePointer(
                child: Container(
                  color: AppColors.background.withValues(alpha: 0.72),
                  child: Center(
                    child: Container(
                      padding: const EdgeInsets.symmetric(
                        horizontal: 22,
                        vertical: 18,
                      ),
                      decoration: BoxDecoration(
                        color: Theme.of(context).colorScheme.surfaceContainerHigh,
                        borderRadius: BorderRadius.circular(AppShape.large),
                        border: Border.all(
                          color: Theme.of(context).colorScheme.primary,
                          width: 2,
                        ),
                      ),
                      child: Column(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          Icon(
                            Icons.file_download_outlined,
                            size: 30,
                            color: Theme.of(context).colorScheme.primary,
                          ),
                          const SizedBox(height: 8),
                          Text(
                            'Drop to attach',
                            key: const Key('drop-to-attach'),
                            style: Theme.of(context).textTheme.titleSmall,
                          ),
                        ],
                      ),
                    ),
                  ),
                ),
              ),
            ),
        ],
      ),
    );
  }

  void _removeComposeAttachment(int index) {
    if (index < 0 || index >= _attachments.length) return;
    setState(() => _attachments.removeAt(index));
    unawaited(_saveAttachments()); // #113 — a removed chip must stay removed
  }

  Future<AttachSource?> _chooseAttachSource() {
    return showAppBottomSheet<AttachSource>(
      context: context,
      showDragHandle: true,
      builder: (context) => AttachSourceSheet(
        sources: attachSourcesFor(desktop: isDesktopPlatform()),
      ),
    );
  }

  /// The attach button: pick a source, then take that source's route (#166).
  ///
  /// Camera and Gallery go to `image_picker` and the image upload; Files goes to
  /// the OS document picker and the SAME staging a desktop drop uses. The fork
  /// is here and nowhere else, so neither route can grow its own idea of what an
  /// attachment is.
  Future<void> _pickAndAttach() async {
    // Before the sheet, not after the picker: with no session there is nowhere
    // to put an attachment, and letting someone browse their files first and
    // then dropping the whole pick in silence is the worse of the two.
    if (_session == null) return;
    final source = await _chooseAttachSource();
    if (source == null || !mounted) return;
    if (source == AttachSource.files) return _pickAndAttachFiles();
    await _pickAndSendImage(
      source == AttachSource.camera ? ImageSource.camera : ImageSource.gallery,
    );
  }

  /// #166 — the Files source: the OS document picker, staged exactly like a
  /// dropped file.
  ///
  /// No file type is filtered: the point of the issue is the PDF, the log and
  /// the archive that `image_picker` cannot see. The picked bytes are what
  /// travels — never the picked path — because Android hands back a `content://`
  /// URI rather than a filesystem path, and even a real path would name a file
  /// the agent cannot open when the session lives on another machine.
  Future<void> _pickAndAttachFiles() async {
    List<XFile> picked;
    try {
      picked = await openFiles();
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text('Could not open picker: $e')),
        );
      }
      return;
    }
    if (picked.isEmpty || !mounted) return;
    await _attachFiles(
      [for (final f in picked) AttachCandidate.fromXFile(f)],
      // Decided ONCE, before the first upload — see [_attachFiles].
      toCompose: pasteImageIntoCompose(
        activeLens: _activeLens,
        composeFocused: _composeFocusNode.hasFocus,
      ),
    );
  }

  /// Picks an image and uploads it via `ApiClient.uploadClipboardImage`, which
  /// returns the exact (already bracketed-paste-wrapped) string the server
  /// expects fed straight into the PTY — sent directly, bypassing
  /// [Terminal.paste] to avoid double-wrapping it.
  Future<void> _pickAndSendImage(ImageSource source) async {
    final session = _session;
    if (session == null) return;
    // #68: the gallery can attach MANY images in one pick (pickMultiImage); the
    // camera stays a single capture. Each is uploaded + staged independently.
    List<XFile> files;
    try {
      if (source == ImageSource.gallery) {
        files = await ImagePicker().pickMultiImage(imageQuality: 90);
      } else {
        final one =
            await ImagePicker().pickImage(source: source, imageQuality: 90);
        files = one == null ? const <XFile>[] : <XFile>[one];
      }
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(
          context,
        ).showSnackBar(SnackBar(content: Text('Could not open picker: $e')));
      }
      return;
    }
    if (files.isEmpty) return;
    // Decide the destination ONCE, before the loop: the first
    // _addComposeAttachment steals compose focus, which would otherwise flip
    // pasteImageIntoCompose mid-loop and split a multi-pick across the compose
    // bar and the raw PTY. All images from one pick go to the same place.
    final toCompose = pasteImageIntoCompose(
      activeLens: _activeLens,
      composeFocused: _composeFocusNode.hasFocus,
    );
    // Names, not a count: `attachBatchMessage` speaks about files, and the same
    // message builder now serves every route behind the Attach button.
    final failures = <String>[];
    final rawPaths = <String>[];
    for (final file in files) {
      try {
        final bytes = await file.readAsBytes();
        final mime = file.mimeType ?? _mimeFromName(file.name);
        final reference = await ApiClient(
          session.server,
        ).uploadClipboardImage(session.id, bytes, mime: mime);
        final path = reference.replaceAll(RegExp('\x1b\\[2(?:00|01)~'), '');
        // #29: composing in chat → stage as a removable thumbnail chip like
        // Alt+V, not a raw PTY paste. Otherwise (raw terminal) collect the path
        // and deliver the whole pick as ONE paste below.
        if (toCompose) {
          _addComposeAttachment(bytes, path);
        } else {
          rawPaths.add(path);
        }
      } catch (_) {
        failures.add(file.name);
      }
    }
    // #90: one frame for the whole pick, NOT one per file. Sending a paste per
    // image here was the same defect the compose path had — consecutive pastes
    // arrive in one PTY read and the TUI folds them, so a multi-select pick
    // delivered only its FIRST image. No submit CR: this is the user's own
    // prompt line and they press Enter themselves.
    // #166: through the SAME deliver-or-stage rule the Files route uses. This
    // was `_connection?.sendInput(...)`, which lost a finished pick whenever the
    // screen had been disposed — the connection is closed but NOT nulled there,
    // so the send silently no-ops. Same button, same failure, one function away.
    final rerouted = _deliverOrStagePaths([
      for (final p in rawPaths) (name: p.split(RegExp(r'[\\/]')).last, path: p),
    ]);
    if (!mounted) return;
    // The reroute count was being DISCARDED here, so a pick that staged instead
    // of pasting said nothing at all — the one case where the user most needs
    // telling, because the images are not where they were aiming them.
    final message = attachBatchMessage(
      total: files.length,
      failures: failures,
      tooLarge: const [],
      rerouted: rerouted,
    );
    if (message != null) {
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(message)));
    }
  }

  /// Pastes an image straight from the OS clipboard (Alt+V, or the image
  /// button on desktop) and uploads it — no file picker. Falls back with a
  /// hint when the clipboard holds no image.
  Future<void> _pasteClipboardImage() async {
    final session = _session;
    if (session == null) return;
    Uint8List? bytes;
    try {
      bytes = await Pasteboard.image;
    } catch (_) {
      bytes = null;
    }
    if (bytes == null) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(content: Text('No image in the clipboard')),
        );
      }
      return;
    }
    // Windows hands us the clipboard image as BMP/DIB, not PNG — the server
    // (and Claude) reject a .png that is really BMP bytes. Normalize anything
    // that isn't already PNG/JPEG to PNG before uploading.
    final png = _toPng(bytes);
    if (png == null) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(
            content: Text('Clipboard image is not a readable image'),
          ),
        );
      }
      return;
    }
    try {
      final reference = await ApiClient(
        session.server,
      ).uploadClipboardImage(session.id, png.bytes, mime: png.mime);
      if (pasteImageIntoCompose(
        activeLens: _activeLens,
        composeFocused: _composeFocusNode.hasFocus,
      )) {
        // #29: composing in chat — stage the image as a removable thumbnail chip
        // (NOT the raw path text). The bare path (bracketed-paste wrapper
        // stripped) is kept for delivery; on send it's pasted to the PTY so
        // Claude reads the file. png.bytes drives the thumbnail preview.
        final path = reference.replaceAll(RegExp('\x1b\\[2(?:00|01)~'), '');
        _addComposeAttachment(png.bytes, path);
      } else {
        // #166: the same deliver-or-stage rule as every other upload. This was
        // `_connection?.sendInput(reference)` — the THIRD copy of the
        // closed-but-not-nulled silent loss, and the last one: no uploaded path
        // now reaches the PTY except through `_deliverOrStagePaths`.
        final path = reference.replaceAll(RegExp('\x1b\\[2(?:00|01)~'), '');
        _deliverOrStagePaths([
          (name: path.split(RegExp(r'[\\/]')).last, path: path),
        ]);
      }
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(
          context,
        ).showSnackBar(SnackBar(content: Text('Image upload failed: $e')));
      }
    }
  }

  /// Normalizes raw clipboard image bytes to something the server + Claude
  /// accept. PNG/JPEG pass through untouched; anything else (Windows BMP/DIB)
  /// is decoded and re-encoded as PNG. Returns null if it isn't a decodable
  /// image at all.
  static ({Uint8List bytes, String mime})? _toPng(Uint8List input) {
    if (input.length >= 4 &&
        input[0] == 0x89 &&
        input[1] == 0x50 &&
        input[2] == 0x4E &&
        input[3] == 0x47) {
      return (bytes: input, mime: 'image/png');
    }
    if (input.length >= 3 &&
        input[0] == 0xFF &&
        input[1] == 0xD8 &&
        input[2] == 0xFF) {
      return (bytes: input, mime: 'image/jpeg');
    }
    try {
      final decoded = img.decodeImage(input);
      if (decoded == null) return null;
      return (
        bytes: Uint8List.fromList(img.encodePng(decoded)),
        mime: 'image/png',
      );
    } catch (_) {
      return null;
    }
  }

  static String _mimeFromName(String name) {
    final lower = name.toLowerCase();
    if (lower.endsWith('.png')) return 'image/png';
    if (lower.endsWith('.webp')) return 'image/webp';
    if (lower.endsWith('.gif')) return 'image/gif';
    if (lower.endsWith('.heic') || lower.endsWith('.heif')) return 'image/heic';
    return 'image/jpeg';
  }

  void _scrollToBottom() {
    if (_scrollController.hasClients) {
      _scrollController.animateTo(
        _scrollController.position.maxScrollExtent,
        duration: const Duration(milliseconds: 200),
        curve: Curves.easeOut,
      );
    }
  }

  /// Queues the next background deepening step (#127).
  void _scheduleDeepen() {
    _deepenTimer?.cancel();
    if (_sbWindow.exhausted || !mounted) return;
    _deepenTimer = Timer(kScrollbackDeepenGap, _deepenOnce);
  }

  /// Pulls the PREVIOUS slice of scrollback and prepends it to the live buffer.
  ///
  /// The point of doing it this way — rather than fetching on scroll-to-top and
  /// rebuilding — is that nothing already on screen is re-parsed or re-rendered,
  /// so there is no flicker, no loading affordance and nothing to wait for. The
  /// reader is not moved: prepending only adds height ABOVE the viewport, so the
  /// correction is exactly the growth in `maxScrollExtent`, which needs no line
  /// height and no guesswork.
  ///
  /// The older text is parsed in a SCRATCH terminal at the same column width
  /// (different width would re-wrap it), and that scratch is then dropped on the
  /// floor: `prependAll` re-owns the lines, and a line reachable from two buffers
  /// is #81's defect exactly.
  ///
  /// WHICH bytes are older is decided by [ScrollbackWindow], not here — the
  /// server's buffer trims its head between requests, so the answer is a content
  /// question rather than an arithmetic one (#167). Everything below is
  /// plumbing.
  Future<void> _deepenOnce() async {
    final session = _session;
    final api = _api;
    if (!mounted || _deepening || session == null || api == null) {
      return;
    }
    if (_terminal.buffer.lines.length >= kScrollbackMaxLines) {
      _sbWindow.stop();
      return;
    }
    final request = _sbWindow.nextRequest();
    if (request == null) return;
    _deepening = true;
    try {
      final chunk = await api.scrollback(
        session.id,
        offset: request.offset,
        limit: request.limit,
      );
      if (!mounted) return;
      // Empty when this slice adds nothing — including when an attach re-armed
      // the walk while this request was in flight, in which case the response
      // belongs to a history that is no longer on screen. The walk stays where
      // it is until `commit` below: an early return here must cost a re-fetch,
      // never a hole (#167).
      final harvest = _sbWindow.consume(
        data: chunk.data,
        offset: chunk.offset,
        generation: request.generation,
      );
      if (harvest.text.isEmpty) {
        _sbWindow.commit(harvest);
        return;
      }

      final scratch = Terminal(maxLines: kScrollbackMaxLines);
      scratch.resize(_lastCols > 0 ? _lastCols : 80, _lastRows > 1 ? _lastRows : 24);
      safeTerminalWrite(scratch, harvest.text);

      // Everything except the trailing BLANK lines the scratch terminal's own
      // viewport contributes; they would show up as a gap between the older text
      // and what is already here. The viewport itself is KEPT — dropping it
      // deletes real history at every non-repainting seam, which is a far worse
      // trade than the repainted frame it would have saved. See
      // [olderLineLimit] for the measurement.
      final lines = scratch.buffer.lines;
      final keep = olderLineLimit(
          lines.length, (i) => lines[i].getText().trim().isEmpty);
      if (keep <= 0) {
        // Nothing but blanks: committing loses no history and lets the walk
        // step past it instead of asking for the same range forever.
        _sbWindow.commit(harvest);
        return;
      }
      final harvested = <BufferLine>[];
      for (var i = 0; i < keep; i++) {
        harvested.add(lines[i]);
      }
      _sbWindow.commit(harvest);

      final hadClients = _scrollController.hasClients;
      final beforeExtent =
          hadClients ? _scrollController.position.maxScrollExtent : 0.0;
      final beforePixels = hadClients ? _scrollController.position.pixels : 0.0;

      _terminal.buffer.lines.prependAll(harvested);
      _terminal.notifyListeners(); // raw buffer surgery does not notify on its own

      if (hadClients) {
        WidgetsBinding.instance.addPostFrameCallback((_) {
          if (!mounted || !_scrollController.hasClients) return;
          final grew =
              _scrollController.position.maxScrollExtent - beforeExtent;
          if (grew <= 0) return;
          _scrollController.jumpTo((beforePixels + grew)
              .clamp(0.0, _scrollController.position.maxScrollExtent));
        });
      }
    } catch (_) {
      // Best effort: a failed step just means the history stays as deep as it
      // already is. Stop rather than hammer a server that is refusing — but only
      // the walk this request belongs to: a failure arriving after an attach
      // re-armed the walk must not silently kill the new one.
      if (request.generation == _sbWindow.generation) _sbWindow.stop();
    } finally {
      _deepening = false;
      _scheduleDeepen();
    }
  }

  /// Jump straight to the newest line, retried across the next frames + a
  /// moment. On open/reconnect the scrollback height isn't final until the
  /// view lays out (and the controller may not be attached yet), so a single
  /// jump can land short of — or before — the real bottom. Used for the
  /// no-animation "show me the latest" cases (open, reconnect).
  void _jumpToBottomSoon() {
    void go() {
      if (!mounted || !_scrollController.hasClients) return;
      _scrollController.jumpTo(_scrollController.position.maxScrollExtent);
    }

    WidgetsBinding.instance.addPostFrameCallback((_) {
      go();
      WidgetsBinding.instance.addPostFrameCallback((_) => go());
    });
    _scrollTimers.add(Timer(const Duration(milliseconds: 150), go));
    _scrollTimers.add(Timer(const Duration(milliseconds: 400), go));
  }

  // --- Raw-mode toggle + persistence ---------------------------------------

  Future<void> _setRawMode(bool value) async {
    setState(() {
      _rawMode = value;
      // Raw mode is direct terminal typing — meaningless (and invisible)
      // while the Chat lens is showing. Pin Terminal so the user can see it.
      // A pin, not a write to _activeLens (#130): the write was undone by the
      // next poll's recomputation, which put raw typing back out of sight.
      // Not persisted as a lens preference, and an explicit toggle clears it.
      _lensPinRawMode = value;
    });
    _recomputeActiveLens();
    final prefs = await SharedPreferences.getInstance();
    await prefs.setBool(sessionRawModeKey(widget.sessionId), value);
    if (value) {
      _composeFocusNode.unfocus();
      WidgetsBinding.instance.addPostFrameCallback((_) {
        _terminalViewKey.currentState?.requestKeyboard();
      });
    } else {
      _terminalViewKey.currentState?.closeKeyboard();
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted) _focusCompose();
      });
    }
  }

  Future<void> _saveDraft() async {
    final prefs = await SharedPreferences.getInstance();
    final text = _composeController.text;
    if (text.isEmpty) {
      await prefs.remove(sessionDraftKey(widget.sessionId));
    } else {
      await prefs.setString(sessionDraftKey(widget.sessionId), text);
    }
  }

  /// Persists [staged] when this screen is already disposed, by MERGING into
  /// whatever is stored now rather than overwriting it.
  ///
  /// The disposed State's own `_attachments` is not the truth any more: the user
  /// may have re-entered the session, and that new screen has restored and
  /// possibly edited the same key. Only the paths this batch actually uploaded
  /// are added, so nothing removed over there comes back.
  ///
  /// It arbitrates WRITE order, not read order, and cannot do better without a
  /// change notification: a new screen that restored before this write lands
  /// does not see the merged paths, and its own next save drops them again.
  /// Narrow (back out mid-upload, re-enter within the upload window, then edit
  /// or send) and strictly better than the alternative, which loses the batch
  /// every time rather than in that one ordering.
  Future<void> _persistStagedAfterDispose(
    List<_ComposeAttachment> staged,
  ) async {
    if (staged.isEmpty) return;
    final prefs = await SharedPreferences.getInstance();
    final key = 'wt_attach_${widget.sessionId}';
    final merged = mergeStagedAttachments(
      prefs.getString(key),
      [for (final a in staged) {'path': a.path, 'name': a.name}],
    );
    await prefs.setString(key, merged);
  }

  /// Persists the STAGED ATTACHMENTS beside the draft text (#113).
  ///
  /// The draft survived a session switch and the chips did not, which is the
  /// worst of the two states: the prompt comes back looking complete while the
  /// images it refers to are silently gone.
  ///
  /// Only `path` and `name` are stored — never [_ComposeAttachment.bytes]. The
  /// bytes are a THUMBNAIL; the upload already happened and the server owns the
  /// file (#90 uploads precisely so a local and a peer session behave alike), so
  /// the path is the thing that must survive. Writing image bytes into
  /// SharedPreferences would duplicate what the server already holds and put
  /// megabytes into a store meant for settings.
  ///
  /// The cost is honest and bounded: a restored image has no thumbnail and shows
  /// as a NAMED chip — the same rendering a dropped non-image already uses (#90),
  /// so no new widget state exists for it. Nothing can be re-fetched instead: no
  /// endpoint serves `clipboard-images/` or `dropped-files/` back, and adding one
  /// would mean a server release and a new file-serving surface for a thumbnail.
  Future<void> _saveAttachments() async {
    final prefs = await SharedPreferences.getInstance();
    final key = 'wt_attach_${widget.sessionId}';
    if (_attachments.isEmpty) {
      await prefs.remove(key);
      return;
    }
    await prefs.setString(
      key,
      jsonEncode([
        for (final a in _attachments) {'path': a.path, 'name': a.name},
      ]),
    );
  }


  Future<void> _persistHistory() async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(
      'wt_history_${widget.sessionId}',
      jsonEncode(_sendHistory),
    );
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    switch (state) {
      case AppLifecycleState.resumed:
        SessionRepository.instance.refresh();
        _attach();
        // `_attach()` early-returns on a null _session; the poll does not, and
        // Windows emits `resumed` on every window focus — so without this,
        // clicking into a detached window whose session died restarts the 4s
        // poll against a dead id, undoing _onSessionGone's cancel.
        //
        // A still-RESOLVING screen (deep link, _session not loaded yet) is not
        // stranded by this: the refresh() above drives _onSessionsUpdate with
        // firstLoad == true, which starts the poll. That call site is what
        // makes this gate safe — the two go together.
        if (_session != null) _startQuestionPolling();
        if (_rawMode) {
          WidgetsBinding.instance.addPostFrameCallback((_) {
            _terminalViewKey.currentState?.requestKeyboard();
          });
        }
      case AppLifecycleState.paused:
      case AppLifecycleState.detached:
        _attachAttempt++; // #927: an attempt still downloading must not connect from the background
        _outputSub?.cancel();
        _connectedSub?.cancel();
        _reconnectedSub?.cancel();
        _inputDroppedSub?.cancel();
        // #919: saved as the draft now, since the OS may kill a backgrounded app. #921: so the live
        // line comes out of the session, or the restored draft would be typed on top of it.
        // Erase first: offline it only queues, and the take below turns it into a debt (_owedErase).
        _eraseLiveLine();
        final unsent = _takeUnsentPrompts(_connection);
        unawaited(_saveDraft());
        _handBack(unsent, 'The connection was down');
        _connection?.close();
        _connection = null;
        _disconnectDebounce?.cancel();
        _questionPoll?.cancel();
        // A deliberate close, not a failure — don't show disconnect/retake UI
        // while backgrounded; resuming re-attaches from scratch.
        if (mounted) {
          setState(() {
            _showDisconnectBanner = false;
            _showRetakeNotice = false;
          });
        }
      case AppLifecycleState.inactive:
      case AppLifecycleState.hidden:
        break;
    }
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _lastSubmittedPromptExpiry?.cancel(); // #179
    _derivedCtx.dispose();
    _chatSelection.dispose();
    // #70: leaving the screen must not leave a voice talking.
    if (_speaking) SpeechService.stop();
    if (DesktopAlertService.supported) {
      DesktopAlertService.instance.markHidden(widget.sessionId);
    }
    HardwareKeyboard.instance.removeHandler(_globalKeyHandler);
    _notFoundTimer?.cancel();
    final draftPending = _draftDebounce?.isActive ?? false;
    _draftDebounce?.cancel();
    _disconnectDebounce?.cancel();
    _questionPoll?.cancel();
    _submittedPrompts.close();
    _retractedPrompts.close();
    for (final t in _scrollTimers) {
      t.cancel();
    }
    _repoSub?.cancel();
    _outputSub?.cancel();
    _connectedSub?.cancel();
    _reconnectedSub?.cancel();
    _inputDroppedSub?.cancel();
    // #919: no screen is left to say so, so the draft keeps it for the next visit. It also gets what
    // was typed too late for the debounced save.
    final unsent = _takeUnsentPrompts(_connection);
    _eraseLiveLine(); // #921
    if (unsent.isNotEmpty || draftPending) {
      final draft = _withUnsent(unsent);
      final key = sessionDraftKey(widget.sessionId);
      unawaited(SharedPreferences.getInstance().then((prefs) =>
          draft.isEmpty ? prefs.remove(key) : prefs.setString(key, draft)));
      unawaited(_persistStagedAfterDispose([for (final p in unsent) ...p.attachments]));
    }
    _connection?.close();
    if (_listeningToTerminalTail) {
      _terminal.removeListener(_onTerminalTailChanged);
    }
    _terminalTailThrottle?.cancel();
    _terminalController.removeListener(_onSelectionChanged);
    _terminalController.dispose();
    _composeController.removeListener(_onComposeChanged);
    // #291 — nor after its screen is gone.
    _dictation?.cancelFor(_composeController);
    _composeFocusNode.removeListener(_onComposeFocusForDictation);
    _composeController.dispose();
    _composeFocusNode.dispose();
    _terminalFocusNode.dispose();
    _deepenTimer?.cancel();
    _scrollController.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => UiScreen(name: 'session-$_activeLens', child: _buildUiScreen(context));

  Widget _buildUiScreen(BuildContext context) {
    final session = _session;
    final theme = Theme.of(context);

    if (session == null) {
      return Scaffold(
        appBar: AppBar(
          automaticallyImplyLeading: !widget.embedded && !widget.standalone,
          title: const Text('Session'),
        ),
        body: Center(
          child: _notFound
              ? Column(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Icon(
                      Icons.search_off,
                      size: 48,
                      color: theme.colorScheme.onSurfaceVariant,
                    ),
                    const SizedBox(height: 12),
                    Text(
                      'That session is no longer active.',
                      style: theme.textTheme.bodyLarge,
                    ),
                    // Hidden in a detached window, where there is nowhere to
                    // go back TO — a button that does nothing reads as broken.
                    if (sessionExitFor(
                          embedded: widget.embedded,
                          standalone: widget.standalone,
                        ) !=
                        SessionExit.stay) ...[
                      const SizedBox(height: 16),
                      FilledButton(
                        onPressed: _leave,
                        child: const Text('Back to sessions'),
                      ),
                    ],
                  ],
                )
              : const CircularProgressIndicator(),
        ),
      );
    }

    final status = sessionStatusFromString(session.status);
    final displayName = session.displayName;

    return Scaffold(
      appBar: AppBar(
        automaticallyImplyLeading: !widget.embedded && !widget.standalone,
        // #74: the app bar carries the session's IDENTITY and nothing else. Every
        // session-level control moved to the meta bar below, because `actions`
        // are laid out at their intrinsic width first and the title takes the
        // leftover — so any control here silently steals from the name. The
        // title is Expanded, not Flexible-inside-a-min-Row, so it claims the
        // whole bar rather than only what a shrink-wrapped Row asked for.
        titleSpacing: 0,
        // #823 - long-press / right-click on the name opens the notify level, like the bell.
        title: Builder(
          builder: (anchor) {
            void openLevel() => openNotifyLevelAt(anchor, session, onChanged: SessionRepository.instance.refresh);
            return GestureDetector(
              key: const ValueKey('session-title'),
              behavior: HitTestBehavior.opaque,
              onLongPress: openLevel,
              onSecondaryTap: openLevel,
              child: Row(
                children: [
                  const SizedBox(width: 4),
                  StatusDot(status: status),
                  const SizedBox(width: 8),
                  Expanded(child: Text(displayName, overflow: TextOverflow.ellipsis)),
                ],
              ),
            );
          },
        ),
        actions: [
          // #758: the notification level is one tap from the header, not only in the overflow.
          NotifyBell(sessionId: session.id, serverName: session.server.name),
          PopupMenuButton<String>(
            onSelected: (value) {
              if (value == 'fork') {
                _forkFromMenu(session);
                return;
              }
              if (value == 'fontsize') {
                _showFontSizeDialog();
                return;
              }
              // #74: the folded-away header controls, driven from the menu.
              if (value == 'lens') {
                _setLens(_activeLens == 'chat' ? 'terminal' : 'chat');
                return;
              }
              if (value == 'speak') {
                _toggleSpeak(session);
                return;
              }
              // #424: each remaining entry goes STRAIGHT to its own dialog or
              // picker. They used to fall through to the dashboard's actions
              // sheet, which then asked again which of them was meant - menu,
              // sheet, confirm for a kill. The actions live in
              // session_action_sheet.dart and are shared with that sheet.
              final onChanged = SessionRepository.instance.refresh;
              switch (value) {
                case 'rename':
                  promptAndRenameSession(context, session, onChanged: onChanged);
                case 'kill':
                  confirmAndKillSession(context, session, onChanged: onChanged);
                case 'notify':
                  showNotifyLevelPicker(context, session, onChanged: onChanged);
                case 'clearwait':
                  clearSessionWait(context, session, onChanged: onChanged);
                case 'move':
                  promptAndMoveSession(context, session, onChanged: onChanged);
                case 'handover':
                  promptAndHandOverChildren(context, session, onChanged: onChanged);
              }
            },
            itemBuilder: (context) => [
              PopupMenuItem(
                value: 'fork',
                enabled: canForkFromMenu(session),
                child: ListTile(
                  contentPadding: EdgeInsets.zero,
                  leading: const Icon(Icons.call_split),
                  title: const Text('Fork session'),
                  subtitle: canForkFromMenu(session)
                      ? null
                      : const Text('Only Claude sessions can be forked'),
                ),
              ),
              const PopupMenuItem(
                value: 'fontsize',
                child: ListTile(
                  contentPadding: EdgeInsets.zero,
                  leading: Icon(Icons.format_size),
                  title: Text('Terminal text size'),
                ),
              ),
              const PopupMenuItem(value: 'rename', child: Text('Rename')),
              const PopupMenuItem(value: 'kill', child: Text('Kill')),
              const PopupMenuItem(value: 'notify', child: Text('Notify level')),
              // #558 - who this session is drawn under, and handing its children on.
              if (SessionRepository.instance.canMoveSession(session))
                const PopupMenuItem(value: 'move', child: Text('Move under...')),
              if (SessionRepository.instance.canMoveSession(session) &&
                  SessionTree(SessionRepository.instance.current).childrenOf(session).isNotEmpty)
                const PopupMenuItem(value: 'handover', child: Text('Hand sub-sessions to...')),
              // #327: the only way to this on the session screen was the sheet
              // the entries above no longer open. Last, so the entries above
              // keep their position whether or not it is offered.
              if (SessionRepository.instance.canClearWait(session))
                PopupMenuItem(
                  value: 'clearwait',
                  child: ListTile(
                    contentPadding: EdgeInsets.zero,
                    leading: const Icon(Icons.hourglass_disabled_outlined),
                    title: const Text('Not waiting'),
                    subtitle: (session.reason?.text ?? '').isEmpty
                        ? null
                        : Text(
                            'Agent says: ${session.reason!.text}',
                            maxLines: 2,
                            overflow: TextOverflow.ellipsis,
                          ),
                  ),
                ),
            ],
          ),
        ],
      ),
      // #90: the whole session body is a file drop target on desktop.
      //
      // #108 — the question overlay wraps the WHOLE body, not the lens.
      //
      // It used to be a child of the lens `Stack` below, so its Positioned.fill
      // filled only the lens: the meta bar above and the compose bar + key strip
      // below (~104px of permanent chrome) were outside its box the entire time
      // a question was up. Measured on a 412x915 phone at the real mount, that
      // left a 206px option viewport showing exactly ONE row with the second cut
      // through its description — the reported screenshot.
      //
      // Covering that chrome is not a side effect, it is the point: while a
      // question is up neither the compose bar nor the key strip is the way to
      // answer it — this card is — and dismissing restores both. The one thing
      // genuinely lost is the strip's tappable Esc, which now sits in the card's
      // own fallback row (see _footer).
      body: _withFileDrop(Stack(children: [
        Column(
        children: [
          // #380 - who opened this session and what it opened, on any machine;
          // nothing for a session with no relatives.
          FamilyStrip(sessionId: widget.sessionId, onOpen: _openRelated),
          // #74: the session's meta bar — cwd + usage badges on the flexible
          // side, session controls on the right. These controls used to sit in
          // the app bar, where they crowded the title out of existence; here the
          // thing that yields is the cwd, which can shrink harmlessly. It also
          // renders in BOTH lenses, so a terminal session finally shows its cwd
          // and ctx% (it never did while these lived inside the chat lens).
          ValueListenableBuilder<int?>(
            valueListenable: _derivedCtx,
            builder: (context, derived, _) => SessionMetaBar(
              session: session,
              derivedCtx: derived,
              controls: [
                if (_chatAvailable)
                  _LensToggle(value: _activeLens, onChanged: _setLens),
                // #70: read the agent's last answer aloud. Android-only — the
                // desktop build has no TTS handler, so the control is absent
                // rather than present-but-broken.
                if (SpeechService.supported)
                  IconButton(
                    visualDensity: VisualDensity.compact,
                    constraints: const BoxConstraints(minWidth: 36, minHeight: 32),
                    padding: EdgeInsets.zero,
                    icon: Icon(
                      _speaking ? Icons.stop_circle_outlined : Icons.volume_up,
                      size: 20,
                    ),
                    tooltip: _speaking
                        ? 'Stop reading'
                        : 'Read the last answer aloud',
                    onPressed: () => _toggleSpeak(session),
                  ),
                // #180 — pin THIS session without going back to the list to
                // find its row, which on a phone is a whole separate screen.
                //
                // It belongs on the meta bar, not the app bar: #74 moved every
                // session-level control down here precisely because `actions` are
                // laid out at their intrinsic width first and the title takes the
                // leftover, so a star up there would silently shorten the name at
                // exactly the width this control exists to serve. It also sits
                // among the other session-scoped controls (lens, speak, detach)
                // rather than the app-scoped ones, which is what it is.
                //
                // Hidden — not disabled — when the owning server can't take the
                // write (#60/#66): `canToggleFavorite` is the SAME gate the list
                // row uses, so the two can never disagree about whether a session
                // is pinnable. Reads `session.favorite` directly, which is the
                // server's answer arriving through the repository subscription, so
                // starring from the list lights this up with no second copy of the
                // state.
                if (canToggleFavorite(session))
                  IconButton(
                    visualDensity: VisualDensity.compact,
                    constraints: const BoxConstraints(minWidth: 36, minHeight: 32),
                    padding: EdgeInsets.zero,
                    icon: Icon(
                      favoriteStarIcon(session.favorite),
                      size: 20,
                      color: session.favorite ? AppColors.favorite : null,
                    ),
                    tooltip: favoriteStarTooltip(session.favorite),
                    onPressed: () => toggleSessionFavorite(context, session),
                  ),
                if (DetachWindow.supported && !widget.standalone)
                  IconButton(
                    visualDensity: VisualDensity.compact,
                    constraints: const BoxConstraints(minWidth: 36, minHeight: 32),
                    padding: EdgeInsets.zero,
                    icon: const Icon(Icons.open_in_new, size: 20),
                    tooltip: 'Open in new window',
                    onPressed: () =>
                        DetachWindow.open(session.server, session.id),
                  ),
                MetaServerBadge(name: session.server.name),
              ],
            ),
          ),
          // No modal — a thin static hairline (debounced ~3s so a blip that
          // self-heals never flashes anything; static because a disconnect is
          // unbounded and an animation here never stops — see
          // [DisconnectHairline]), optionally with a muted
          // "updated Ns ago" note. A separate, precise "Opened elsewhere"
          // notice (below) fires only when the server actually said so
          // (`connection.sessionTaken`), never from prolonged failure alone.
          if (_showDisconnectBanner) ...[
            const DisconnectHairline(),
            if (_lastConnectedAt != null)
              Padding(
                padding: const EdgeInsets.symmetric(vertical: 2),
                child: Text(
                  'Updated ${relativeTime(_lastConnectedAt!.millisecondsSinceEpoch)}',
                  textAlign: TextAlign.center,
                  style: theme.textTheme.bodySmall?.copyWith(
                    color: theme.colorScheme.onSurfaceVariant,
                  ),
                ),
              ),
          ],
          if (_showRetakeNotice)
            Container(
              width: double.infinity,
              color: theme.colorScheme.surfaceContainerHigh,
              padding: const EdgeInsets.symmetric(
                horizontal: AppSpacing.screenPadding,
                vertical: 8,
              ),
              child: Row(
                children: [
                  Icon(
                    Icons.link_off,
                    size: 16,
                    color: theme.colorScheme.onSurfaceVariant,
                  ),
                  const SizedBox(width: 8),
                  Expanded(
                    child: Text(
                      'Opened elsewhere',
                      style: theme.textTheme.bodySmall?.copyWith(
                        color: theme.colorScheme.onSurfaceVariant,
                      ),
                    ),
                  ),
                  TextButton(onPressed: _retake, child: const Text('Retake')),
                ],
              ),
            ),
          if (status == SessionStatus.waiting)
            _AttentionBanner(
              color: StatusColor.waiting,
              icon: Icons.priority_high,
              text: 'Claude needs your approval — respond below',
              onTap: _scrollToBottom,
            ),
          if (status == SessionStatus.apiError)
            _AttentionBanner(
              color: theme.colorScheme.error,
              icon: Icons.warning_amber_rounded,
              text: (_apiErrorReason?.isNotEmpty ?? false)
                  ? _apiErrorReason!
                  : 'API error — Claude stopped responding',
              onTap: _scrollToBottom,
            ),
          // #792: the Mission Control cards of THIS session (none outside Mission Control).
          McSessionCardsChip(
            sessionId: session.id,
            server: session.server,
            ownQuestion: _pendingQuestion != null,
            bannerBuilder: (text, onTap) => _AttentionBanner(
              color: StatusColor.waiting,
              icon: Icons.inbox_outlined,
              text: text,
              onTap: onTap,
            ),
          ),
          // #79: a question is pending but its overlay was dismissed. Without
          // this the session can sit idle/green with an unanswered question and
          // the chat lens shows nothing — the reported "looks like it went
          // quiet". Shown in both lenses (the question is pending regardless of
          // which one is up); tapping re-opens the native overlay. Driven off
          // the pending question, never the status colour — see
          // pendingQuestionChipVisible.
          if (pendingQuestionChipVisible(_pendingQuestion, _dismissedQuestionKey))
            _AttentionBanner(
              color: StatusColor.waiting,
              icon: Icons.help_outline,
              text: 'A question is waiting — tap to answer',
              onTap: _reopenQuestion,
            ),
          // #179 — shown above BOTH lenses, like the banners above: the
          // compose bar that submitted the words is shared by both, so the
          // notice is relevant regardless of which lens happens to be up.
          if (_showSubmitUnconfirmedNotice)
            SubmitUnconfirmedBanner(
              restored: _submitUnconfirmedRestored,
              onDismiss: _dismissSubmitUnconfirmedNotice,
              // Reuses the existing lens toggle (#130's one writer,
              // `_setLens`) rather than a second way to switch lenses.
              // `null` while Terminal is already showing — offering to
              // switch to the lens already on screen is a no-op button.
              onViewTerminal: _activeLens == 'terminal'
                  ? null
                  : () => _setLens('terminal'),
            ),
          Expanded(
            child: Stack(
              children: [
                // Always mounted (never torn down) so the underlying
                // connection/scroll/focus state is never disturbed by
                // switching lenses — only visually hidden while Chat is
                // showing. Terminal lens = existing xterm view, unchanged.
                Offstage(
                  offstage: _activeLens != 'terminal',
                  child: Stack(
                    children: [
                      // #49: right-click (desktop) opens a Copy/Paste/Select All
                      // context menu. Secondary-tap only, so it never fires on
                      // touch — xterm keeps its long-press selection there.
                      GestureDetector(
                        onSecondaryTapDown: (d) =>
                            _showTerminalContextMenu(d.globalPosition),
                        child: ColoredBox(
                          color: AppColors.background,
                          child: TerminalView(
                            key: _terminalViewKey,
                            _terminal,
                            focusNode: _terminalFocusNode,
                            controller: _terminalController,
                            scrollController: _scrollController,
                            theme: AppTheme.terminal,
                            // Small monospace so a phone fits ~75+ columns —
                            // near Claude's TUI width, avoiding catastrophic
                            // line-wrap of wide output. The view auto-derives
                            // cols from this and resizes the PTY via onResize.
                            textStyle: TerminalStyle(
                              fontSize: _termFontSize,
                              fontFamily: 'monospace',
                            ),
                            autofocus: false,
                            // The TERMINAL LENS is a live terminal — exactly like
                            // the web client, whose xterm view is never read-only
                            // and forwards every key straight to the PTY
                            // (app.html: term.onData -> sendInput -> ws.send).
                            // Tapping it focuses + raises the keyboard, and typing
                            // (digits, arrows, Enter, Esc) goes to the PTY, so
                            // Claude's TUI menus / question selector can be driven
                            // natively. Previously BOTH flags were bolted to
                            // `_rawMode`, which defaults OFF on phones — so the
                            // terminal was read-only there and a tap did nothing.
                            // Gated on the lens (not `_rawMode`) so the offstage
                            // terminal can never take keys while Chat is showing.
                            // `_rawMode` now only decides whether the terminal
                            // GRABS the keyboard automatically (see _setRawMode /
                            // _setLens); it no longer gates input at all.
                            // Desktop takes raw hardware keys (no IME), so a
                            // typed Enter submits instead of parking (#46); mobile
                            // keeps the IME path for its soft keyboard.
                            hardwareKeyboardOnly: terminalHardwareKeyboardOnly(
                              live: terminalAcceptsInput(_activeLens),
                              desktop: isDesktopPlatform(),
                            ),
                            readOnly: !terminalAcceptsInput(_activeLens),
                            // #26: tap a printed http/https URL to open it in the
                            // system browser (additive — focus/keyboard still run
                            // via the view's own tap-down handler).
                            onTapUp: _onTerminalTapUp,
                            // #52: Ctrl+C copies the selection (else falls through
                            // to the terminal's own SIGINT handling); Ctrl+Shift+C
                            // always copies. Runs before xterm's own shortcuts/key
                            // input — see `_handleTerminalCopyShortcut`.
                            onKeyEvent: _handleTerminalCopyShortcut,
                          ),
                        ),
                      ),
                      // Floats above the terminal instead of taking a Column
                      // slot so starting/ending a selection never resizes
                      // (and thus never re-scrolls) the terminal underneath.
                      if (_terminalController.selection != null)
                        Positioned(
                          top: 8,
                          left: 0,
                          right: 0,
                          child: Center(
                            child: _SelectionToolbar(
                              onCopy: _copySelection,
                              onCancel: _terminalController.clearSelection,
                            ),
                          ),
                        ),
                      // Jump-to-bottom: scroll the terminal to the newest line.
                      Positioned(
                        right: 12,
                        bottom: 12,
                        child: FloatingActionButton.small(
                          heroTag: 'term-jump-bottom',
                          backgroundColor:
                              theme.colorScheme.surfaceContainerHigh,
                          foregroundColor: theme.colorScheme.primary,
                          onPressed: _scrollToBottom,
                          child: const Icon(Icons.keyboard_double_arrow_down),
                        ),
                      ),
                    ],
                  ),
                ),
                if (_activeLens == 'chat')
                  ConversationView(
                    session: session,
                    onNoTranscript: _handleNoTranscript,
                    submittedPrompts: _submittedPrompts.stream,
                    retractedPrompts: _retractedPrompts.stream,
                    onSubmitToSession: sendSessionPrompt,
                    // #74: only this lens can derive ctx% from the transcript;
                    // the meta bar renders it for both lenses.
                    derivedCtxSink: _derivedCtx,
                    // #83: lets Ctrl+C above copy what is selected here.
                    selectionSink: _chatSelection,
                    // #194 Part 1 — the strip floats over this view's bottom
                    // edge, so tell it how much of that edge is covered. It
                    // pads its list by this much (otherwise the newest answer
                    // is unreachable, not merely shifted: pinned-to-bottom
                    // aligns the list END with the viewport bottom, so
                    // scrolling can never bring the covered text clear) and
                    // lifts its "New" pill and jump-to-bottom FAB above the
                    // band (otherwise the strip, a LATER sibling of this one
                    // in the ancestor Stack, hit-tests first and swallows the
                    // tap that was meant to jump to the new message).
                    bottomInset:
                        TerminalTailStrip.heightFor(_terminalTail.length),
                  ),
                // #194 Part 1 — floats above the chat lens rather than taking
                // a Column slot (same reasoning as the terminal's own
                // selection toolbar / jump-to-bottom FAB above): showing or
                // hiding it must never resize, and so never rescroll, the
                // conversation underneath. `_terminalTail` is already empty
                // whenever the gate is shut (see
                // `_updateTerminalTailSubscription`), so this condition is
                // never true in the Terminal lens or while `working`.
                if (_activeLens == 'chat' && _terminalTail.isNotEmpty)
                  Positioned(
                    left: 0,
                    right: 0,
                    bottom: 0,
                    child: TerminalTailStrip(
                      lines: _terminalTail,
                      onTap: () => _setLens('terminal'),
                    ),
                  ),
              ],
            ),
          ),
          if (composeBarVisible())
            ComposeBar(
              controller: _composeController,
              focusNode: _composeFocusNode,
              onSend: _sendCompose,
              isLive: _composeLive,
              // #147 — a session whose agent is still booting accepts typing but
              // refuses to SEND: the PTY is still at the shell, so a submit now
              // is handed to bash and the prompt is lost with no error. Read
              // straight off the server-published field; `?? true` covers the
              // moment before the session object has loaded, where refusing
              // would be a bar that never sends on a session that is fine.
              agentReady: _session?.agentReady ?? true,
              // #190 — and WHY, when the server recognised the screen. Null keeps
              // the #147 wording exactly as it was, which is what an ordinary boot
              // and an older server both get.
              blockedReason: blockedPromptMessage(_session?.blockedPrompt),
              // #188 — the slash-command button. Null (so the button is absent,
              // not disabled) for a plain shell, which has no slash commands, and
              // against a server too old to publish a button row.
              onCommand:
                  (_session?.agent != null &&
                      CommandPolicy.instance.quickCommands.isNotEmpty)
                  ? _showQuickCommands
                  : null,
              // #50: when the terminal is the active input target (Terminal lens
              // or a live question overlay), hardware Tab + arrows go straight to
              // the PTY so Claude's TUI (`/status` tabs, menus, questions) is
              // driveable, instead of traversing the app's on-screen buttons.
              terminalActive: terminalIsActiveTarget(
                lensLive: terminalAcceptsInput(_activeLens),
                questionUp: questionOverlayVisible(
                  _pendingQuestion,
                  _dismissedQuestionKey,
                ),
              ),
              // Alt+V image paste is owned solely by `_globalKeyHandler` (#51):
              // it's a HardwareKeyboard handler that fires regardless of focus,
              // so ComposeBar must NOT also bind Alt+V or one paste adds two
              // chips. Routing (compose vs terminal) is decided in
              // `_pasteClipboardImage` via `pasteImageIntoCompose`.
              // #29: staged image thumbnails (bytes) + remove (✕) callback.
              attachments: [
                for (final a in _attachments)
                  ComposeAttachment(name: a.name, bytes: a.bytes),
              ],
              onRemoveAttachment: _removeComposeAttachment,
              // Hardware Esc reaches the terminal; hardware arrows (while the
              // compose field is empty) go through the same routing as the
              // on-screen keys — ↑/↓ walk send-history, ←/→ move the caret.
              onEscape: _composeEscape,
              onArrow: _handleKeyStripKeyPress,
              // Tab autocompletes the highlighted slash command — only while a
              // live '/' line is streaming (ComposeBar gates it on isLive). Mark
              // the line Tab-completed so deleting to an empty field doesn't end
              // live mode while the terminal still holds the completed remainder.
              onTab: () {
                _sendRawToTerminal('\t');
                _liveTabbed = true;
                _handOverLineToTerminal();
              },
              // Backspace on an already-empty field during a live line clears
              // the leftover of a Tab-completed command (which the field never
              // tracked) straight from Claude's input line.
              onBackspace: () => _sendRawToTerminal('\x7f'),
              // #291 — the mic. Null on desktop, which hides it.
              dictation: _dictation,
              onDictate: _dictation == null ? null : _toggleDictation,
            ),
          // No viewInsets padding here: Scaffold's resizeToAvoidBottomInset
          // already shrinks the body for the keyboard — padding again doubles
          // the offset and crushes the terminal into a sliver. SafeArea only
          // guards the gesture bar when the keyboard is closed.
          SafeArea(
            top: false,
            child: TerminalKeyStrip(
              // #34: the on-screen key strip is a *terminal* control — its keys
              // (Esc, Tab, and the arrows) go straight to the PTY, matching the
              // web client's arrow buttons, so Claude's native arrow-driven TUI
              // (subagent switcher, menus) is navigable from the app. Only the
              // compose field's own hardware arrows stay compose-aware (caret /
              // history) via ComposeBar.onArrow below — that's the one place a
              // typed arrow is meant to edit text.
              onKey: _sendRawToTerminal,
              ctrlActive: _ctrlSticky,
              onToggleCtrl: () => setState(() => _ctrlSticky = !_ctrlSticky),
              altActive: _altSticky,
              onToggleAlt: () => setState(() => _altSticky = !_altSticky),
              onPaste: _pasteFromClipboard,
              onImage: _pickAndAttach,
              rawMode: _rawMode,
              onToggleRawMode: () => _setRawMode(!_rawMode),
              // #30/#11: hide the raw-keyboard toggle on desktop — there it
              // stranded the user (raw ON → Terminal lens, compose hidden) and
              // the on-screen keyboard is redundant with a physical one. Desktop
              // input follows the lens toggle instead.
              showRawToggle: !isDesktopPlatform(),
            ),
          ),
        ],
        ),
        // Native overlay for Claude's interactive question (#19), above the
        // whole body — see the note on `body:` for why it is mounted here and
        // not inside the lens Stack.
        if (questionOverlayVisible(_pendingQuestion, _dismissedQuestionKey))
          QuestionOverlay(
            question: _pendingQuestion!,
            contextText: _questionContext,
            contextLabel: _questionContextLabel,
            drafts: _questionDrafts,
            draftKey: questionSignature(_pendingQuestion),
            onSend: _answerQuestion,
            onKey: _sendRawToTerminal,
            onDismiss: _dismissQuestionOverlay,
          ),
      ])),
    );
  }
}

/// Small floating pill shown while the user has an active long-press
/// selection: Copy + a cancel (×) affordance.
/// Compact app-bar Chat/Terminal segmented toggle — icon-only to fit next to
/// the server badge and menu on a phone-width app bar.
class _LensToggle extends StatelessWidget {
  const _LensToggle({required this.value, required this.onChanged});

  final String value; // 'chat' | 'terminal'
  final ValueChanged<String> onChanged;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);

    Widget segment(String v, IconData icon, String tooltip) {
      final selected = value == v;
      return Tooltip(
        message: tooltip,
        child: InkWell(
          onTap: () => onChanged(v),
          borderRadius: BorderRadius.circular(AppShape.small),
          child: Container(
            padding: const EdgeInsets.all(6),
            decoration: BoxDecoration(
              color: selected
                  ? theme.colorScheme.primaryContainer
                  : Colors.transparent,
              borderRadius: BorderRadius.circular(AppShape.small),
            ),
            child: Icon(
              icon,
              size: 18,
              color: selected
                  ? theme.colorScheme.onPrimaryContainer
                  : theme.colorScheme.onSurfaceVariant,
            ),
          ),
        ),
      );
    }

    return Container(
      padding: const EdgeInsets.all(2),
      decoration: BoxDecoration(
        border: Border.all(color: theme.colorScheme.outlineVariant),
        borderRadius: BorderRadius.circular(AppShape.small),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          segment('chat', Icons.forum_outlined, 'Chat'),
          segment('terminal', Icons.terminal, 'Terminal'),
        ],
      ),
    );
  }
}

class _SelectionToolbar extends StatelessWidget {
  const _SelectionToolbar({required this.onCopy, required this.onCancel});

  final VoidCallback onCopy;
  final VoidCallback onCancel;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Material(
      color: theme.colorScheme.surfaceContainerHigh,
      elevation: 4,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(AppShape.large),
      ),
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 4, vertical: 4),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            TextButton.icon(
              onPressed: onCopy,
              icon: const Icon(Icons.copy, size: 16),
              label: const Text('Copy'),
            ),
            IconButton(
              onPressed: onCancel,
              icon: const Icon(Icons.close, size: 18),
              tooltip: 'Cancel selection',
              visualDensity: VisualDensity.compact,
            ),
          ],
        ),
      ),
    );
  }
}

class _AttentionBanner extends StatelessWidget {
  const _AttentionBanner({
    required this.color,
    required this.icon,
    required this.text,
    this.onTap,
  });

  final Color color;
  final IconData icon;
  final String text;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return InkWell(
      onTap: onTap,
      child: Container(
        width: double.infinity,
        color: color.withValues(alpha: 0.12),
        padding: const EdgeInsets.symmetric(
          horizontal: AppSpacing.screenPadding,
          vertical: 8,
        ),
        child: Row(
          children: [
            Icon(icon, size: 16, color: color),
            const SizedBox(width: 8),
            Expanded(
              child: Text(
                text,
                style: theme.textTheme.bodySmall?.copyWith(color: color),
              ),
            ),
          ],
        ),
      ),
    );
  }
}

