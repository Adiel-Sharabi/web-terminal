// The writers behind a "needs you" card (#337, extracted for #383): answer a question,
// reply to a session that said it is waiting, send a lone Esc. The sessions board and
// Mission Control each own one, so the two can never come to write different bytes for the
// same card.
//
// None of it decides WHAT to write. A question's keys come from [buildAnswerFrames]
// (the caller builds them), a reply is [buildComposeSubmission], Esc is a lone `0x1b`;
// all of them travel through [SessionInputRunner], the session's own `/ws/:id` socket.
// This holds the state around those writes: one write per session at a time (from
// the press), the re-read before each one, the answered-and-landing questions, the
// replies awaiting #179's verdict, and the cached live questions behind the cards.

import 'dart:async';

import 'package:flutter/material.dart';

import '../api/api_client.dart';
import '../api/models.dart';
import '../screens/session_screen.dart'
    show
        AnswerVerification,
        SubmitUnconfirmedOutcome,
        buildComposeSubmission,
        kSubmitPendingGrace,
        questionSignature,
        resolveSubmitUnconfirmedReaction,
        shouldClearQuestionDrafts,
        verifyAnswerLanded;
import '../util/needs_you.dart' show sessionKey;
import '../widgets/question_answer_panel.dart' show quickAnswerable;
import '../widgets/question_overlay.dart' show AnswerFrame, answerIsVerifiable, answerNeedsConfirm, buildAnswerFrames, deliverAnswer;
import 'question_draft_store.dart';
import 'session_input.dart';
import 'ui_events.dart';
import 'session_repository.dart';

/// What the re-check just before an answer's first key says (#383).
enum PreWriteVerdict {
  /// The question shown is still the one being asked: write.
  proceed,

  /// Nothing is being asked any more: it was answered somewhere else.
  gone,

  /// A different question is being asked now: the answer was for the old one.
  changed,

  /// The check itself failed, so whether it is still asked is unknown.
  refused,
}

/// The pre-write re-check (#383). An answer is keys typed into a TUI selector, so one
/// typed after the question was answered elsewhere, or replaced, lands in a selector
/// that is not there: the digits go to the prompt line or answer a question nobody
/// read. So the question is read again just before the first key and compared, by
/// CONTENT ([questionSignature]: the id flips between a hook id and a transcript id
/// for the same question), with the one on screen ([shownSig]).
///
/// [fresh] is what that read returned (null: nothing pending). [pollFailed] means the
/// read did not answer at all, and that refuses: a stalled link is no evidence that the
/// question is still there, and nothing is ever written on no evidence.
PreWriteVerdict preWriteVerdict(String shownSig, PendingQuestion? fresh, bool pollFailed) {
  if (pollFailed) return PreWriteVerdict.refused;
  if (fresh == null) return PreWriteVerdict.gone;
  return questionSignature(fresh) == shownSig ? PreWriteVerdict.proceed : PreWriteVerdict.changed;
}

/// How an answer sent from a card ended, for [NeedsYouActions.answer]'s `onSettled`.
enum AnswerSettled {
  /// A poll SAW the question go (or be replaced).
  landed,

  /// Still up after every check, or no check answered.
  notLanded,

  /// "Chat about this" went out (#423): it rejects the question, so there is nothing
  /// to verify ([answerIsVerifiable]) and the conversation goes on in the session.
  chatSent,
}

/// #780 - why a write was refused with nothing sent: [slug] names the check that refused it for the card log
/// (letters, digits and dashes: the server drops any other reason), [words] is what the person was told.
typedef SendRefused = void Function(String slug, String words);

/// The board's writers and their state. [say] reports a refusal or a
/// failure to the person; the owner gives it a snackbar.
class NeedsYouActions extends ChangeNotifier {
  NeedsYouActions({
    required this.repository,
    required this.client,
    required this.input,
    required this.say,
    this.questionEvery = const Duration(seconds: 4),
    this.onNotTaken,
  });

  final SessionRepository repository;
  final ApiClient Function(ServerConfig server) client;
  final SessionInputRunner input;
  final void Function(String text) say;

  /// #718 - told when the worker reports a reply sent from here was not taken ([checkUnconfirmedReplies]):
  /// Mission Control returns the cards answered into that session ([McCardLives.notTakenBy]).
  final void Function(Session session)? onNotTaken;

  /// How long a session's live question is trusted before it is asked again.
  final Duration questionEvery;

  // #337 - the live question behind each question card, by [keyOf]: asked only for a
  // session that is waiting on one. null = asked, nothing pending.
  final Map<String, PendingQuestion?> _questions = {};
  final Map<String, DateTime> _questionAt = {};

  /// Sessions with a write in flight, from the PRESS until the write has ended: the
  /// re-read or re-check before it takes a round trip (up to the client's deadline
  /// when a peer is offline), and a second press inside it must not start a second
  /// write (#383).
  final Set<String> _busy = {};

  /// The signature of a question answered from here, by [keyOf]: its buttons stay
  /// down until the server stops reporting it, so it cannot be answered twice.
  final Map<String, String> _answered = {};

  /// The keys of [_answered] whose answer was "Chat about this" (#423).
  final Set<String> _chatSent = {};

  /// An answer whose keys went out but whose landing no poll saw (every check failed),
  /// by [keyOf], with when it settled. Its card says "landing" only until a read made
  /// after that moment sees the session again (#383): it cannot sit there for good.
  final Map<String, DateTime> _unverified = {};

  // #337 review - a reply is the person's words, so it follows the session screen's
  // rule (#179): kept until delivered, and put back if the agent never took it.
  /// Each reply box's text, by [keyOf]: owned here so a reply can be put back into it.
  final Map<String, TextEditingController> _replyBoxes = {};

  /// The last reply sent from here per session, and when, for a #179 restore.
  final Map<String, ({String text, int at})> _pendingReply = {};

  /// The `submitUnconfirmed` stamp already reacted to, per session.
  final Map<String, int?> _handledUnconfirmed = {};

  bool _disposed = false;

  /// One session, across servers: two servers can each have an `s1`.
  static String keyOf(Session s) => sessionKey(s);

  /// The live question behind [s]'s card, once it has been read.
  PendingQuestion? questionFor(Session s) => _questions[keyOf(s)];

  /// A write to [s] is in flight.
  bool isBusy(Session s) => _busy.contains(keyOf(s));

  /// [q] was just answered from here and is still landing.
  bool isAnswering(Session s, PendingQuestion q) => _answered[keyOf(s)] == questionSignature(q);

  /// What a card says in place of its controls while [isAnswering] (null otherwise):
  /// the one wording for every card. A "Chat about this" has no landing
  /// to wait for (#423).
  String? answeringNote(Session s, PendingQuestion q) {
    if (!isAnswering(s, q)) return null;
    return _chatSent.contains(keyOf(s))
        ? 'Sent "Chat about this" - the conversation goes on in the session'
        : 'Answer sent - waiting for it to land...';
  }

  /// The reply box of [s], created empty on first use.
  TextEditingController replyBox(Session s) => _replyBoxes.putIfAbsent(keyOf(s), TextEditingController.new);

  void _changed() {
    if (!_disposed) notifyListeners();
  }

  /// #337 - the question behind each question card of [waiting], from the same route
  /// the session screen's overlay reads (`GET /api/sessions/:id/pending-question`).
  /// Only [waiting] is asked; anything else's cache is dropped. Each session is asked
  /// at most once per [questionEvery].
  Future<void> refreshQuestions(Iterable<Session> waiting) async {
    final list = waiting.toList();
    final live = {for (final s in list) keyOf(s)};
    _questions.removeWhere((k, _) => !live.contains(k));
    _questionAt.removeWhere((k, _) => !live.contains(k));
    _answered.removeWhere((k, _) => !live.contains(k));
    _chatSent.removeWhere((k) => !_answered.containsKey(k));
    _unverified.removeWhere((k, _) => !live.contains(k));
    final now = DateTime.now();
    final due = list.where((s) {
      final at = _questionAt[keyOf(s)];
      return at == null || now.difference(at) > questionEvery;
    }).toList();
    if (due.isEmpty) return;
    for (final s in due) {
      _questionAt[keyOf(s)] = now;
    }
    await Future.wait(due.map((s) async {
      final PendingQuestion? fresh;
      try {
        fresh = await client(s.server).pendingQuestion(s.id);
      } catch (_) {
        return; // keep what is shown; the card still offers Open. A failed poll observes nothing.
      }
      _observe(s, fresh, now);
    }));
    _changed();
  }

  /// What one successful read of [s]'s question, asked at [askedAt], settles (#383).
  void _observe(Session s, PendingQuestion? fresh, DateTime askedAt) {
    final k = keyOf(s);
    _questions[k] = fresh;
    // The session's drafts outlive the session screen, whose 4 s poll used to be the
    // only thing that cleared them. So a not-landed flag is dropped here too, on the
    // same rule: a POSITIVE gone-or-different observation. Only a flagged draft: its
    // words were sent and are shown nowhere, while unsent words stay keyed to the
    // question they were typed for (no other question restores them).
    final d = QuestionDraftStore.instance.peek(s.server.baseUrl, s.id);
    if (d != null && d.notLanded && shouldClearQuestionDrafts(draftKey: d.key, observed: true, current: fresh)) {
      d.clear();
    }
    // An answer nobody saw land stops saying "landing" once a read made AFTER it
    // settled sees the session: still asked, it is back to the not-landed state (its
    // buttons, or the flag's notice); gone or replaced, the card follows the read.
    final since = _unverified[k];
    if (since != null && !askedAt.isBefore(since) && !_busy.contains(k)) {
      _unverified.remove(k);
      _answered.remove(k);
      _chatSent.remove(k);
    }
  }

  /// Runs [run] as THE write to [s], holding [s] busy from now (the press) until it
  /// ends, however it ends. Null, with nothing run, while another write to [s] is in
  /// flight.
  Future<T?> _exclusive<T>(Session s, Future<T> Function() run) async {
    final k = keyOf(s);
    if (_busy.contains(k)) return null;
    _busy.add(k);
    _changed();
    try {
      return await run();
    } finally {
      _busy.remove(k);
      _changed();
    }
  }

  /// Says a refusal, and names it to the write's own caller ([SendRefused]).
  void _refuse(SendRefused? onRefused, String slug, String words) {
    say(words);
    onRefused?.call(slug, words);
  }

  /// #780 - an answer pressed while another write to [s] is still going.
  void _refuseBusy(Session s, SendRefused? onRefused) =>
      _refuse(onRefused, 'busy', 'Another answer to "${s.name}" was still being sent - nothing was sent');

  /// Opens [s]'s socket and runs [body] once it is attached. False when it could not
  /// be reached, which is said out loud: nothing was sent.
  Future<bool> _send(Session s, Future<void> Function(void Function(String keys) send) body, {SendRefused? onRefused}) async {
    final ok = await input(s, body);
    if (!ok) _refuse(onRefused, 'unreachable', 'Could not reach "${s.name}" - nothing was sent');
    return ok;
  }

  /// [s]'s row read again just now, from its OWN server, when [still] holds for it;
  /// otherwise null, with the reason said. A card can be a poll old, and a reply or an
  /// Esc that reaches a session which has moved on is some other input (#383).
  ///
  /// A server that did not answer refuses, as a failed question poll refuses an answer
  /// ([preWriteVerdict]): its last-known row is the very row the card was drawn from,
  /// so it is no evidence of anything.
  Future<Session?> _stillThere(Session s, bool Function(Session fresh) still, String movedOn, {SendRefused? onRefused}) async {
    final answered = await repository.refreshServer(s.server.baseUrl);
    if (_disposed) return null;
    if (!answered) {
      _refuse(onRefused, 'refresh-failed', 'Could not check "${s.name}" - nothing was sent');
      return null;
    }
    final fresh = repository.current.where((x) => keyOf(x) == keyOf(s)).firstOrNull;
    if (fresh == null || !still(fresh)) {
      _refuse(onRefused, fresh == null ? 'session-gone' : 'moved-on', movedOn);
      return null;
    }
    return fresh;
  }

  /// Answers [shown], the question on [s]'s card, with [frames] (built by
  /// [buildAnswerFrames]), through the overlay's own pacing and confirm (#19).
  ///
  /// The question is read again first ([preWriteVerdict]), on the ATTACHED socket just
  /// before the first key, and anything but [PreWriteVerdict.proceed] writes nothing.
  /// A question still up after every check is put back, with a word that it did not
  /// take. The session's drafts ([QuestionDraftStore]) follow the session screen's
  /// rules: flagged as an answer carrying words goes out, cleared only when a poll
  /// positively saw the question go.
  ///
  /// [onSettled] hears once the keys have gone out and been checked: [AnswerSettled.landed]
  /// only when a poll SAW the question go (or be replaced), [AnswerSettled.notLanded] when
  /// it is still up or no check answered, [AnswerSettled.chatSent] for a "Chat about this",
  /// which is never checked (#423). It is not called when nothing was written.
  /// [onRefused] hears why nothing was written.
  Future<PreWriteVerdict> answer(Session s, PendingQuestion shown, List<AnswerFrame> frames,
      {void Function(AnswerSettled outcome)? onSettled, SendRefused? onRefused}) async {
    final k = keyOf(s);
    final sig = questionSignature(shown);
    var verdict = PreWriteVerdict.refused;
    var polled = false;
    var rejected = false;
    PendingQuestion? fresh;
    AnswerVerification? checked;
    final reached = await _exclusive(s, () {
      // Down from the press, so the card cannot offer a second answer meanwhile.
      _answered[k] = sig;
      _chatSent.remove(k);
      _unverified.remove(k);
      _changed();
      return _send(s, (send) async {
        // The re-check runs HERE, once the socket is attached and right before the
        // first key: the attach can take seconds, and a question answered elsewhere
        // inside them must not get a digit and a CR in its composer (#383).
        var pollFailed = false;
        try {
          fresh = await client(s.server).pendingQuestion(s.id);
          polled = true;
        } catch (_) {
          pollFailed = true;
        }
        if (_disposed) return; // the screen went: nothing more goes out
        verdict = preWriteVerdict(sig, fresh, pollFailed);
        if (verdict != PreWriteVerdict.proceed) return;
        final drafts = QuestionDraftStore.instance.of(s.server.baseUrl, s.id);
        // Flagged as the first key goes out (#383), as the session screen does.
        drafts.markSent(sig, frames);
        // The server types it (#271): this socket dies with the app on a pause.
        final api = client(s.server);
        Future<int?> post(List<Map<String, Object>> wire) => api.postAnswer(s.id, wire);
        await deliverAnswer(frames, post: post, send: send);
        // "Chat about this" (#423) rejects the question: nothing lands to verify, and a
        // resent Enter would go into the reply Claude is already writing.
        if (!answerIsVerifiable(frames)) {
          rejected = true;
          return;
        }
        checked = await verifyAnswerLanded(
          answeredKey: sig,
          resendEnter: answerNeedsConfirm(frames),
          poll: () => client(s.server).pendingQuestion(s.id),
          resend: () => unawaited(
              deliverAnswer(const [AnswerFrame('\r', 0)], post: post, send: send)),
        );
        if (checked!.seen.shouldClearDrafts(drafts.key)) drafts.clear();
      }, onRefused: onRefused);
    });
    if (reached == null) {
      _refuseBusy(s, onRefused);
      return PreWriteVerdict.refused;
    }
    if (_disposed) return verdict;
    if (rejected) {
      // Sent and not checked. `_answered[k]` stays down, so no card offers a second
      // answer, until the session leaves the waiting list: the server clears the
      // question once the rejected tool_result is in the transcript, about a second.
      // Settled as a Chat, so a caller moves on from it rather than leave it live.
      _chatSent.add(k);
      say('Sent "Chat about this" to "${s.name}" - open it to reply');
      onSettled?.call(AnswerSettled.chatSent);
      _changed();
      unawaited(repository.refresh());
      return verdict;
    }
    final v = checked;
    if (v == null) {
      // Nothing was written: not reached (said by [_send]), or the re-check refused.
      _answered.remove(k);
      _chatSent.remove(k);
      if (polled) _questions[k] = fresh;
      _changed();
      if (reached) {
        final (slug, words) = switch (verdict) {
          PreWriteVerdict.gone => ('question-gone', '"${s.name}" is no longer asking it - nothing was sent'),
          PreWriteVerdict.changed => ('question-changed', '"${s.name}" is asking something else now - nothing was sent'),
          _ => ('question-unread', 'Could not check "${s.name}" is still asking it, so nothing was sent'),
        };
        _refuse(onRefused, slug, words);
      }
      return reached ? verdict : PreWriteVerdict.refused;
    }
    final stuck = v.stillPending;
    // Landed only on a POSITIVE observation: [awaitAnswerLanded] also returns null
    // when its poll threw, and that proves nothing either way.
    final landed = v.seen.observed && questionSignature(v.seen.lastSeen) != sig;
    onSettled?.call(landed ? AnswerSettled.landed : AnswerSettled.notLanded);
    if (stuck != null) {
      _answered.remove(k);
      say('The answer did not take - open "${s.name}" to answer it there');
    } else if (!landed) {
      _unverified[k] = DateTime.now();
      _questionAt.remove(k); // so the next refresh reads it again at once
      say('Could not check that "${s.name}" took the answer');
    }
    _changed();
    unawaited(repository.refresh());
    return verdict;
  }

  /// A reply to a session that said it is waiting on you: the compose bar's submit,
  /// one frame (#44). Only while [still] holds for [s]'s row read again first
  /// ([_stillThere]); [movedOn] says why not. Refused while the agent is not at its
  /// composer (#147), as the compose bar refuses it.
  /// [card]: the kind of card that was answered, for the answer log (#608). [onRefused] hears why nothing was sent.
  Future<bool> reply(Session s, String text,
      {required bool Function(Session fresh) still, required String movedOn, String card = 'wait', SendRefused? onRefused}) async {
    final val = text.replaceFirst(RegExp(r'[\r\n]+$'), '');
    if (val.trim().isEmpty) return false;
    final sent = await _exclusive(s, () async {
      final fresh = await _stillThere(s, still, movedOn, onRefused: onRefused);
      if (fresh == null) return false;
      if (!fresh.agentReady) {
        _refuse(onRefused, 'not-ready', '"${s.name}" is still starting - nothing was sent');
        return false;
      }
      final sentAt = DateTime.now().millisecondsSinceEpoch;
      if (!await UiEvents.answering(card, () => _send(fresh, (send) async => send(buildComposeSubmission(val)), onRefused: onRefused))) {
        return false;
      }
      // Delivered to an ATTACHED session (see services/session_input.dart). Whether
      // the agent then took it is #179's verdict, watched in [checkUnconfirmedReplies].
      _pendingReply[keyOf(s)] = (text: val, at: sentAt);
      unawaited(repository.refresh());
      return true;
    });
    if (sent == null) _refuseBusy(s, onRefused);
    return sent ?? false;
  }

  /// #179 for the board: a reply the agent's TUI swallowed is reported by the server
  /// as `submitUnconfirmed`. The decision is the session screen's own
  /// ([resolveSubmitUnconfirmedReaction]: only a report stamped at or after this send,
  /// only inside [kSubmitPendingGrace], only into an empty box); this is the glue.
  void checkUnconfirmedReplies(Iterable<Session> sessions) {
    if (_pendingReply.isEmpty) return;
    final now = DateTime.now().millisecondsSinceEpoch;
    for (final s in sessions) {
      final k = keyOf(s);
      final pending = _pendingReply[k];
      if (pending == null) continue;
      final at = repository.submitUnconfirmedAt(s.id);
      final fresh = now - pending.at < kSubmitPendingGrace.inMilliseconds;
      final reaction = resolveSubmitUnconfirmedReaction(
        eventAt: at,
        lastHandledAt: _handledUnconfirmed[k],
        pendingText: fresh ? pending.text : null,
        composeIsEmpty: (_replyBoxes[k]?.text ?? '').isEmpty,
        lastSubmitAt: pending.at,
      );
      if (!fresh) _pendingReply.remove(k);
      if (reaction.outcome == SubmitUnconfirmedOutcome.unchanged) continue;
      _handledUnconfirmed[k] = at;
      if (reaction.outcome == SubmitUnconfirmedOutcome.notMine) continue;
      repository.clearSubmitUnconfirmed(s.id);
      _pendingReply.remove(k);
      if (reaction.restore) replyBox(s).text = reaction.text!;
      say('"${s.name}" did not take your reply'
          '${reaction.restore ? ' - it is back in the box' : ''}. Open it to see what is on its screen.');
      onNotTaken?.call(s);
    }
  }

  /// An answer from [s]'s session did not land and may be partly typed in its terminal
  /// (#383, [QuestionDrafts.flaggedFor]): a one-press answer is refused for [q] until
  /// that settles, wherever the press comes from. A digit typed now could land in the
  /// Other editor that still holds the earlier text. The full card shows why instead.
  bool quickAnswerBlocked(Session s, PendingQuestion q) =>
      QuestionDraftStore.instance.peek(s.server.baseUrl, s.id)?.flaggedFor(questionSignature(q)) ?? false;

  /// A one-press answer: option [index] of [q]'s only question. Refused, with nothing
  /// written, unless one press IS the whole answer ([quickAnswerable]); otherwise
  /// [quickAnswerSelections].
  Future<PreWriteVerdict> quickAnswer(Session s, PendingQuestion q, int index,
      {void Function(AnswerSettled outcome)? onSettled}) async {
    if (!quickAnswerable(q)) {
      say('"${s.name}" needs more than one press to answer - open it, nothing was sent');
      return PreWriteVerdict.refused;
    }
    return quickAnswerSelections(
        s,
        q,
        [
          {index},
        ],
        onSettled: onSettled);
  }

  /// A whole answer given without opening the question ([selections]: one set of option
  /// indices per question, as [buildAnswerFrames] takes them - a board button). Refused, with nothing written, while
  /// [quickAnswerBlocked] or when [selections] do not fit [q]; otherwise [answer] with
  /// the overlay's frames. The ONE place these guards live.
  Future<PreWriteVerdict> quickAnswerSelections(Session s, PendingQuestion q, List<Set<int>> selections,
      {void Function(AnswerSettled outcome)? onSettled}) async {
    final fits = selections.length == q.questions.length &&
        [
          for (final (i, sel) in selections.indexed)
            sel.isNotEmpty && sel.every((o) => o >= 0 && o < q.questions[i].options.length),
        ].every((ok) => ok);
    if (!fits) {
      say('"${s.name}" needs more than one press to answer - open it, nothing was sent');
      return PreWriteVerdict.refused;
    }
    if (quickAnswerBlocked(s, q)) {
      say('An answer to "${s.name}" did not land - open it to finish, nothing was sent');
      // The flag was set elsewhere (the session screen) since this card drew its
      // buttons: redraw it without them.
      _changed();
      return PreWriteVerdict.refused;
    }
    return answer(s, q, buildAnswerFrames(q.questions, selections), onSettled: onSettled);
  }

  /// A lone Esc: interrupts a working turn, closes a menu over the composer. Only while
  /// [still] holds for [s]'s row read again first ([_stillThere]); [movedOn] says why
  /// not.
  Future<void> esc(Session s, {required bool Function(Session fresh) still, required String movedOn}) async {
    await _exclusive(s, () async {
      final fresh = await _stillThere(s, still, movedOn);
      if (fresh == null) return;
      if (await _send(fresh, (send) async => send('\x1b'))) unawaited(repository.refresh());
    });
  }

  @override
  void dispose() {
    _disposed = true;
    for (final c in _replyBoxes.values) {
      c.dispose();
    }
    super.dispose();
  }
}
