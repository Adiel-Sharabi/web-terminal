/// #1026 - a press on a notification's answer button, run in a background isolate with the app
/// possibly closed. The question is read again first and typed only if it is still the one the
/// buttons were made from; the server checks the same once more (`expect`). Every ending says
/// what happened and whether anything was sent, and nothing is ever sent a second time.
///
/// The rules (which questions, the buttons, the marks) are [util/notif_answer.dart]'s; what is
/// shown goes through [NotificationService].
library;

import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart' show visibleForTesting;
import 'package:flutter_local_notifications/flutter_local_notifications.dart' show NotificationResponse;
import 'package:shared_preferences/shared_preferences.dart';

import '../api/api_client.dart';
import '../api/models.dart';
import '../util/notif_answer.dart';
import '../widgets/question_overlay.dart' show buildAnswerFrames;
import 'notification_service.dart';
import 'server_store.dart';

/// Presses the answer and page buttons.
class NotificationAnswer {
  NotificationAnswer._();

  @visibleForTesting
  static ApiClient Function(ServerConfig server) client = ApiClient.new;

  /// The whole press, start to last word: the receiver keeps the process alive for 9 s.
  @visibleForTesting
  static Duration budget = const Duration(seconds: 8);

  @visibleForTesting
  static Duration pollEvery = const Duration(milliseconds: 700);

  static const Duration _readCap = Duration(seconds: 3);
  static const Duration _postCap = Duration(seconds: 4);

  /// How long "Answer sent" stays.
  static const int _doneMs = 60 * 1000;

  /// SharedPreferences key of the [AnswerMarks].
  static const String marksPrefKey = 'wt_answer_marks';

  /// The questions a press of this isolate is on.
  static final Set<String> _inFlight = {};

  /// Whether the question under [markKey] was already answered from here.
  static Future<bool> isTaken(String markKey) async {
    try {
      // Reads only: a write here could drop the mark a press in another isolate just stored.
      final (_, marks) = await _readMarks();
      return marks.taken(markKey, DateTime.now().millisecondsSinceEpoch);
    } catch (_) {
      return false; // the press checks again, and the server after it
    }
  }

  static Future<(SharedPreferences, AnswerMarks)> _readMarks() async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.reload(); // each isolate keeps its own copy
    AnswerMarks marks;
    try {
      marks = AnswerMarks.fromJson(jsonDecode(prefs.getString(marksPrefKey) ?? '{}'));
    } catch (_) {
      marks = AnswerMarks.empty();
    }
    return (prefs, marks);
  }

  static Future<T> _withMarks<T>(T Function(AnswerMarks marks, int now) fn) async {
    final (prefs, marks) = await _readMarks();
    final now = DateTime.now().millisecondsSinceEpoch;
    final out = fn(marks, now);
    await prefs.setString(marksPrefKey, jsonEncode(marks.toJson(now)));
    return out;
  }

  /// Acts on [response] when it is an answer or page button; any other is not this class's.
  static Future<void> press(NotificationResponse response) async {
    final raw = response.actionId ?? '';
    final locked = raw.startsWith(kLockedPressPrefix);
    final action = answerActionOf(locked ? raw.substring(kLockedPressPrefix.length) : raw);
    if (action.option == null && action.page == null) return;
    final _Press p;
    try {
      final j = jsonDecode(response.payload ?? '') as Map;
      final ref = AnswerRef.fromJson(j['answer']);
      final sessionId = j['sessionId'];
      if (ref == null || sessionId is! String || sessionId.isEmpty) return;
      p = _Press(ref, sessionId, (j['kind'] ?? 'approval').toString(), (j['serverName'] ?? '').toString());
    } catch (_) {
      return; // no payload of ours
    }
    try {
      if (locked) {
        // Nothing is claimed and the buttons stay, so the next press is a first one.
        await p.say('Not sent: the phone was locked. Unlock it and press again.');
      } else if (action.page != null) {
        await _turn(p, action.page!);
      } else {
        await _answer(p, action.option!);
      }
    } catch (_) {
      // Something broke around the send (storage, the plugin): say so rather than leave silence.
      try {
        await p.say('Something went wrong. Open the session to check whether your answer went in.');
      } catch (_) {/* nothing left to tell with */}
    }
  }

  static Future<void> _answer(_Press p, int option) async {
    final key = p.ref.markKey(p.sessionId);
    if (!_inFlight.add(key)) return;
    ApiClient? api;
    try {
      if (!await _withMarks((m, now) => m.claim(key, now))) return;
      final watch = Stopwatch()..start();
      Duration left(Duration cap) {
        final rest = budget - watch.elapsed;
        return rest.isNegative ? Duration.zero : (rest < cap ? rest : cap);
      }

      // Nothing was sent: free the question, so a later notification offers it again.
      Future<void> notSent(String words) async {
        await _withMarks((m, _) => m.release(key));
        await p.say(words);
      }

      // The buttons go at the press; what follows is said under its own id, never this slot.
      await NotificationService.cancelForSession(p.sessionId);
      await p.say('Sending your answer. If this stays, open the session to check.');

      final server = await ServerStore.storedServer(p.ref.origin);
      if (server == null) return notSent('Not sent: this server is no longer set up in the app.');
      api = client(server);

      final PendingQuestion? fresh;
      try {
        fresh = await api.pendingQuestion(p.sessionId).timeout(left(_readCap));
      } catch (e) {
        return notSent(e is ApiException && e.status != 0
            ? answerNotSentWords(e.status, e.message)
            : 'Not sent: the server could not be reached.');
      }
      if (fresh == null) return notSent('Not sent: this question is no longer being asked.');
      if (!p.ref.matches(fresh)) return notSent('Not sent: the question has changed. Open the session.');
      if (!answerableFromNotification(fresh) || option < 0 || option >= fresh.questions.single.options.length) {
        return notSent('Not sent: it cannot be answered from here now. Open the session.');
      }
      final wire = [
        for (final f in buildAnswerFrames(fresh.questions, [{option}])) <String, Object>{'keys': f.keys, 'delayMs': f.delayMs},
      ];

      // From here a silence is "maybe sent", and the mark stays.
      await _withMarks((m, now) => m.posted(key, now));
      const maybe = 'Your answer may not have been sent. Open the session to check.';
      final int? typingMs;
      try {
        typingMs = await api.postAnswer(p.sessionId, wire, expect: fresh.toolUseId).timeout(left(_postCap));
      } on ApiException catch (e) {
        if (kAnswerNotSentStatuses.contains(e.status)) return notSent(answerNotSentWords(e.status, e.message));
        return p.say(maybe);
      } catch (_) {
        return p.say(maybe);
      }
      if (typingMs == null) return notSent('Not sent: this server is too old to take an answer from here.');

      // Accepted: the server types it. "Sent" is said only once a read SAW the question go.
      // By its words, not its id: a transcript read names the same question differently.
      await Future<void>.delayed(left(Duration(milliseconds: typingMs)));
      while (watch.elapsed < budget) {
        try {
          final q = await api.pendingQuestion(p.sessionId).timeout(left(_readCap));
          if (q == null || !p.ref.sameWords(q)) {
            return p.say('Your answer (option ${option + 1}) was sent.', timeoutAfter: _doneMs);
          }
        } catch (_) {/* a failed read says nothing about the question */}
        await Future<void>.delayed(left(pollEvery));
      }
      await p.say('Sent, but the question still shows. Open the session to check.');
    } finally {
      _inFlight.remove(key);
      api?.close();
    }
  }

  /// "More" / "Back": the same question with the other two buttons, read again first so that a
  /// question that ended is never given buttons again.
  static Future<void> _turn(_Press p, int page) async {
    final server = await ServerStore.storedServer(p.ref.origin);
    if (server == null) return p.say('This server is no longer set up in the app.');
    final api = client(server);
    try {
      final PendingQuestion? fresh;
      try {
        fresh = await api.pendingQuestion(p.sessionId).timeout(_readCap);
      } catch (_) {
        return p.say('Could not reach the server. Open the session to answer.'); // the buttons stay
      }
      final still = fresh != null && p.ref.matches(fresh) && answerableFromNotification(fresh);
      final taken = still && await isTaken(p.ref.markKey(p.sessionId));
      final title = NotificationService.titleFor(await NotificationService.cachedName(p.sessionId), p.serverName);
      final offer = still && !taken ? fresh.questions.single : null;
      await NotificationService.showSession(
        kind: p.kind,
        sessionId: p.sessionId,
        serverName: p.serverName,
        title: title,
        body: offer != null
            ? answerBody(offer)
            : fresh == null
                ? 'This question is no longer being asked.'
                : taken
                    ? 'This question was already answered from this phone.'
                    : 'The question has changed. Open the session to answer.',
        silent: true,
        question: offer,
        answer: offer == null ? null : AnswerRef.of(p.ref.origin, fresh!, page: page),
      );
    } finally {
      api.close();
    }
  }
}

/// What one press is about.
class _Press {
  _Press(this.ref, this.sessionId, this.kind, this.serverName);

  final AnswerRef ref;
  final String sessionId;
  final String kind;
  final String serverName;

  Future<void> say(String body, {int? timeoutAfter}) => NotificationService.showAnswerNotice(
      kind: kind, sessionId: sessionId, serverName: serverName, body: body, timeoutAfter: timeoutAfter);
}
