// #383 / #1028 - what a person typed into a question card, kept by whoever OUTLIVES the card: the
// session screen ([QuestionDraftStore]) and Mission Control's per-card drafts ([McCardLives.draftOf]).
// Pure (no widgets): a service must not import one. `widgets/question_overlay.dart` re-exports what was
// declared there.

import '../api/models.dart';

/// One outbound frame: send [keys], then wait [delayMs] before the next frame.
class AnswerFrame {
  const AnswerFrame(this.keys, this.delayMs,
      {this.text = false, this.other = false, this.chat = false})
      : assert(!other || text, 'an Other frame carries text');

  /// The bytes to write to the PTY.
  final String keys;

  /// True for a frame carrying the user's own words (an Other answer or a note)
  /// rather than a key (#383). The session screen reads it to know that an
  /// answer which did not land may be partly typed into the terminal.
  final bool text;

  /// True for the Other free-text frame specifically, the one whose own committing
  /// `\r` follows it. [answerNeedsConfirm] reads it: see there (#383).
  final bool other;

  /// True for the frame that picks Claude's "Chat about this" row (#423). That
  /// choice REJECTS the question rather than answering it, so [answerIsVerifiable]
  /// reads it to say there is no landing to wait for: see there.
  final bool chat;

  /// How long to wait after sending, before the next frame. Frames that must
  /// land in *separate* stdin reads (question transitions, a confirming Enter)
  /// use a generous gap; absolute row-toggles that may safely coalesce use a
  /// short settle.
  final int delayMs;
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

/// Wraps an Other answer in a bracketed paste (#383), so it survives frames that
/// reach Claude bunched in one read. A text carrying ESC is returned bare, never
/// stripped or sanitised: it may hold its own paste markers, and deleting an inner
/// `ESC[200~` reconstitutes a close — the same refusal the worker's
/// `bracketLongBody` makes. Refusing costs nothing; that text has the unbracketed
/// shape that was already working when the gaps survive.
String bracketOtherText(String text) =>
    text.contains('\x1b') ? text : '\x1b[200~$text\x1b[201~';

/// The words inside a frame built by [bracketOtherText]: the inverse, so the words
/// a frame carried are read back from the FRAME rather than from whatever the card
/// holds now. A bare text (one that carried ESC) is returned as it is.
String unbracketOtherText(String keys) {
  const open = '\x1b[200~';
  const close = '\x1b[201~';
  return keys.length >= open.length + close.length &&
          keys.startsWith(open) &&
          keys.endsWith(close)
      ? keys.substring(open.length, keys.length - close.length)
      : keys;
}

/// The free-text drafts ("Other" answers and notes) typed into a question overlay,
/// kept by whoever OUTLIVES the overlay (#383).
///
/// An answer that did not land makes the overlay resurface as a NEW widget with
/// empty controllers, so a long dictated answer was gone and had to be retyped.
/// This holds one question's drafts, keyed by its content signature
/// (`questionSignature`): a different question starts empty, and the owner calls
/// [clear] once the question is answered.
///
/// Only WORDS are kept. Picks are never restored (one Enter on a stale pick would
/// type its digit into a selector that has already closed), and a note is shown
/// as text, never put back into the note field. That is the session screen's rule.
/// Mission Control (#1028) sets [keepPicks]: its card is the same card moved between
/// the list, the sheet and the pane, and its answer is re-checked against the
/// session's screen before anything is typed.
class QuestionDrafts {
  QuestionDrafts({this.keepPicks = false});

  /// Picks, the open tab and a picked tab's note are kept and put back too.
  final bool keepPicks;

  String? key;

  /// The picked options per tab; empty unless [keepPicks].
  List<Set<int>> picks = const [];

  /// The open tab; 0 unless [keepPicks].
  int tab = 0;

  /// Nothing typed or picked: there is nothing to carry to another place.
  bool get isBlank =>
      picks.every((p) => p.isEmpty) &&
      other.every((o) => (o ?? '').trim().isEmpty) &&
      note.every((n) => (n ?? '').trim().isEmpty);

  List<String?> other = const [];
  List<String?> note = const [];

  /// An answer carrying words was SENT for the question signed [key] and has not been
  /// seen to land. The terminal may already hold part of it (an editor with the text
  /// typed in, a highlight moved a row), so the overlay stops offering a blind Send
  /// for THAT question: a replay types `4` and the text into an editor that already
  /// holds them.
  ///
  /// Verified, never predicted: [markSent] sets it BEFORE the keys go out, so a card
  /// mounted at any point afterwards (the "A question is waiting" chip during the
  /// verify, a verify whose polls all failed) is already covered. Only [clear] drops
  /// it, and `clear()` runs only on a positive gone-or-different observation. Tied
  /// to the question's signature, not to a `toolUseId`: a hook-id -> transcript-id
  /// re-report of the SAME question is exactly when the selector may have closed,
  /// and a false notice costs one tap where a lost one types into a closed selector.
  bool notLanded = false;

  /// The words of the LAST answer sent for [key], as that answer carried them (read
  /// off its frames). It is what the notice's copy block shows, because it is what
  /// the terminal may hold, so it is NOT the live draft ([other], [note]). Every
  /// send, the deliberate "Send again anyway" included, replaces it with what was
  /// just sent.
  List<String> sentWords = const [];

  /// Whether the question signed [questionKey] is the one flagged by [markSent].
  bool flaggedFor(String questionKey) => notLanded && key == questionKey;

  /// The words the notice shows: [sentWords], untouched by whatever the card is
  /// edited or tapped into after the send.
  List<String> get words => sentWords;

  /// Called just before [frames], the answer to the question signed [answeredKey],
  /// is delivered. Flags it only if the answer carries words and these are the
  /// drafts held for that question: an answer of plain digits replays harmlessly.
  /// Each call re-takes the snapshot, so a second send shows the words it sent.
  void markSent(String answeredKey, List<AnswerFrame> frames) {
    if (key != answeredKey || !frames.any((f) => f.text)) return;
    notLanded = true;
    sentWords = [
      for (final f in frames)
        if (f.text && unbracketOtherText(f.keys).trim().isNotEmpty)
          unbracketOtherText(f.keys).trim(),
    ];
  }

  void clear() {
    key = null;
    picks = const [];
    tab = 0;
    other = const [];
    note = const [];
    notLanded = false;
    sentWords = const [];
  }
}
