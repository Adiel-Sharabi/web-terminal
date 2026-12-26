// #829 - the state of the pop-up for requests waiting for the owner's approval: which request is on screen,
// and what became of it. The window is lib/widgets/request_popup_host.dart; this holds no widgets.
//
// The rules:
//  - one request at a time, the soonest to expire first, and the one on screen stays while it waits: a newer
//    one never takes its place under the person's finger;
//  - a request that stops waiting says so ([gone]) and waits for the person's OK, never a silent swap. Only a
//    successful read may say it: a failed one keeps the request and says it could not be read;
//  - an answer goes out through the one card lifecycle ([McFeed.lives]) and the one route
//    ([McFeed.decideSupervisorCard]), so the card on Now and the pop-up can never send it twice;
//  - Hide is no decision: the request stays on Now and does not pop again on this device (kept across
//    restarts, forgotten once it expired). A tap on its alert shows it anyway;
//  - "this request" on this device is its id AND the server's stamp ([requestKeyOf]): an approved close that
//    comes back keeps its id and is news again, but for one that came back under the person's own eyes: it says why
//    right there, and once hidden it stays quiet. An approved close under way never pops up by itself;
//  - nothing on it changes while a finger is on it (#966, [hold]): what is pressed is what was read.

import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../api/mc_models.dart';
import '../util/supervisor_cards.dart';
import 'mc_card_life.dart';
import 'mc_feed.dart';
import 'supervisor_answer.dart';

/// SharedPreferences key of the requests closed on this device: [requestKeyOf] -> when it expires (ms).
const String kRequestsClosedPrefKey = 'wt.requestsClosed';

/// The server's id of the request card [c].
String requestIdOf(McCard c) => c.id.startsWith(kSupervisorCardPrefix) ? c.id.substring(kSupervisorCardPrefix.length) : c.id;

/// Which request card this is, for what this device remembers of it: id and the authority's stamp.
String requestKeyOf(McCard c) => '${c.id}@${c.proposal?.at ?? ''}';

/// Everything of [c] the person reads or can press: a change of it disarms the buttons.
String requestStampOf(McCard c) {
  final r = c.proposal?.request;
  return [
    requestKeyOf(c),
    c.title,
    if (r != null) for (final f in r.factsOr(c.proposal!.text)) '${f.label}=${f.value}',
    r?.note,
    r?.state,
    r?.said,
    r?.decisions.join(','),
    r?.later,
    c.proposal?.why,
  ].join('|');
}

const String kRequestGoneWords = 'This request is no longer waiting.';
const String kRequestUnreadWords = 'This request could not be read. It may still be waiting.';

class RequestPopup extends ChangeNotifier {
  RequestPopup();

  static final RequestPopup instance = RequestPopup();

  McFeed? _feed;
  Map<String, int>? _closed;
  Future<void>? _loading;
  McCard? _card;
  String? _gone;
  bool _updated = false;
  final Map<String, SupervisorAnswer> _outcomes = {};

  /// The requests the server said are gone for good ([requestKeyOf]).
  final Set<String> _retired = {};

  /// The request a tapped alert asked for, until it is shown or a read says it is not there.
  String? _wanted;

  /// [McFeed.supervisorMark] of the read asked for by that tap; null until it is back.
  int? _wantedMark;

  /// #966 - the fingers on the pop-up: what it shows stands still until the last one lifts.
  int _fingers = 0;

  /// A tapped alert was looked for meanwhile: looked for again then.
  bool _lookAgain = false;

  /// The window's: its buttons are live. Android's Back is one of them.
  bool armed = false;

  final Set<String> _announced = {};
  bool _disposed = false;

  /// Told once of every request that starts waiting (the desktop's toast); of one whose alert is
  /// held (#868), only once the hold ends and it still waits.
  void Function(McCard card)? onArrived;

  // --- what is on screen ---------------------------------------------------

  /// Whether there is anything to show.
  bool get visible => _card != null || _gone != null;

  /// The request on screen; null with [gone] set for a tapped alert whose request is not there.
  McCard? get card => _card;

  /// Why there is nothing left to decide, or what became of an answer that needs saying; the person OKs it.
  String? get gone => _gone;

  /// The words on screen changed while it was shown.
  bool get updated => _updated;

  /// Why the last answer to the request on screen did not go through.
  String? get refusal {
    final o = _card == null ? null : _outcomes[_card!.id];
    return o == null || o.ok ? null : o.say;
  }

  /// The card's life while an answer is being taken back or sent; null: it waits on the person.
  McCardLife? get sending {
    final c = _card;
    return c == null || !_busy(c.id) ? null : _feed!.lives.of(c.id);
  }

  /// Why what is shown may be out of date (the last read failed), or null.
  String? get cannotReach {
    final feed = _feed;
    if (feed == null || _card == null || _gone != null) return null;
    return feed.message ?? feed.supervisorMessage ?? (feed.requestsKnown ? null : 'Requests cannot be read right now.');
  }

  /// How many requests wait, the one on screen included.
  int get waiting {
    final ids = {for (final c in _pending()) c.id, if (_card != null && _gone == null) _card!.id};
    return ids.length;
  }

  /// The time the pop-up reads expiry against: the feed's.
  DateTime get now => _feed?.clock() ?? DateTime.now();

  // --- the feed ------------------------------------------------------------

  /// Mission Control's own feed: there is no second one.
  void attach(McFeed feed) {
    if (identical(_feed, feed)) return;
    _feed?.removeListener(_sync);
    _feed = feed..addListener(_sync);
    _forget();
    // Deferred: this is called while the tree is being built.
    scheduleMicrotask(() {
      if (!identical(_feed, feed)) return;
      unawaited(_load());
      if (_wanted != null) unawaited(_lookFor());
      _sync();
    });
  }

  void detach(McFeed feed) {
    if (!identical(_feed, feed)) return;
    feed.removeListener(_sync);
    _feed = null;
    _fingers = 0;
    _lookAgain = false;
    _forget();
    scheduleMicrotask(_notify);
  }

  /// Reads the requests again now (a push, a resume).
  Future<void> checkRequests() => _feed?.checkRequests() ?? Future.value();

  /// #966 - [down]: a finger landed on the pop-up, or lifted. Looks again once the tap it may have been is handled,
  /// which is later in the same event.
  void hold(bool down) {
    if (down) {
      _fingers++;
      return;
    }
    scheduleMicrotask(() {
      if (_fingers > 0) _fingers--;
      if (_fingers == 0) _letGo();
    });
  }

  /// No finger is on it any more, whatever was heard of them (the app was away meanwhile).
  void release() {
    _fingers = 0;
    _letGo();
  }

  void _letGo() {
    _sync();
    if (!_lookAgain) return;
    _lookAgain = false;
    unawaited(_lookFor());
  }

  /// Looks again without a read: a request on screen may have expired.
  void recheck() => _sync();

  // --- the person's taps ---------------------------------------------------

  void approve() {
    // What this press waives is read now, not when the answer goes: it is what the person read.
    final r = _actionable?.proposal?.request;
    if (r != null) _decide('approve', r.approveShown, r.approveFailed, anyway: r.waive);
  }

  void dismiss() => _decide('dismiss', 'Dismissed', 'Not dismissed');

  Future<void> later() async {
    final feed = _feed;
    final c = _actionable;
    if (feed == null || c == null || c.proposal!.request!.later == null) return;
    _outcomes.remove(c.id);
    // No hours: how long a request is put off is the server's (it comes back before it expires).
    await _send(feed, c, 'Not put off', () => feed.lives.later(c, kMcRequestLater, () => feed.decideSupervisorCard(c, decision: 'later')));
    _sync();
  }

  /// Takes back an answer inside its window.
  void undo() {
    final c = _card;
    final life = c == null ? null : _feed?.lives.of(c.id);
    if (c != null && life != null) _feed!.lives.undo(c, life.pick);
  }

  /// Hide (no decision), or OK under [gone].
  void close() {
    final c = _card;
    if (c != null && _busy(c.id)) return;
    if (c == null) _wanted = null; // OK under a tapped request that is not there.
    if (c != null && _gone == null) {
      _closed?[requestKeyOf(c)] = (c.expiresAt ?? now.add(const Duration(hours: 1))).millisecondsSinceEpoch;
      unawaited(_persist());
    }
    _drop();
    _sync();
  }

  /// Android's Back: closes the pop-up; false when there was nothing to close. Not before the buttons are live:
  /// a Back already on its way was meant for the screen underneath, and would close a request unseen.
  bool closeForBack() {
    if (!visible || !armed || (_card != null && _busy(_card!.id))) return false;
    close();
    return true;
  }

  /// A tap on a request's alert: shown even when it was closed here before.
  void openFromTap(String requestId) {
    if (requestId.isEmpty) return;
    _wanted = '$kSupervisorCardPrefix$requestId';
    _wantedMark = null;
    unawaited(_lookFor());
  }

  // --- inside ----------------------------------------------------------------

  McCard? get _actionable {
    final c = _card;
    return c == null || _gone != null || _busy(c.id) || _spent(c) ? null : c;
  }

  /// An answer is being taken back or is on its way.
  bool _busy(String id) {
    final l = _feed?.lives.of(id);
    if (l == null) return false;
    return l.state == McLife.answering || l.state == McLife.sending || (l.state == McLife.later && l.pending);
  }

  /// The person decided it (here or on Now), or the server retired it: nothing left to ask.
  bool _spent(McCard c) {
    if (_retired.contains(requestKeyOf(c))) return true;
    final l = _feed?.lives.of(c.id);
    if (l == null) return false;
    return l.state == McLife.answered || (l.state == McLife.later && !l.pending);
  }

  List<McCard> _pending() {
    final feed = _feed, closed = _closed;
    if (feed == null || closed == null) return const [];
    return [
      for (final c in feed.requests)
        if (!closed.containsKey(requestKeyOf(c)) && !_spent(c)) c
    ];
  }

  void _decide(String decision, String shown, String failed, {int? anyway}) {
    final feed = _feed;
    final c = _actionable;
    if (feed == null || c == null) return;
    _outcomes.remove(c.id);
    feed.lives.pick(c, shown, () => _send(feed, c, failed, () => feed.decideSupervisorCard(c, decision: decision, anyway: anyway)));
  }

  Future<bool> _send(McFeed feed, McCard c, String failed, Future<Object?> Function() ask) async {
    final r = await sendSupervisorAnswer(feed, c.id, failed, ask);
    if (r.say != null) _outcomes[c.id] = r;
    if (r.retired) _retired.add(requestKeyOf(c));
    return r.ok;
  }

  Future<void> _lookFor() async {
    final feed = _feed;
    if (feed == null) return;
    await _load();
    final id = _wanted;
    if (id == null || !identical(_feed, feed)) return;
    final before = _closed!.length;
    _closed!.removeWhere((key, _) => key.startsWith('$id@'));
    if (_closed!.length != before) unawaited(_persist());
    if (_gone != null) _drop();
    _sync();
    if (_wanted != id) return;
    final read = feed.checkRequests();
    final mark = feed.supervisorMark;
    await read;
    if (!identical(_feed, feed) || _wanted != id) return;
    if (_fingers > 0) {
      _lookAgain = true;
      return;
    }
    _wantedMark = mark;
    _sync();
    // Not there and not read: said, never a tap that does nothing. A later read still shows it.
    if (_wanted == id && (_card == null || !_busy(_card!.id))) {
      _drop();
      final why = feed.message ?? feed.supervisorMessage ?? feed.homeMessage;
      _gone = why == null ? kRequestUnreadWords : '$kRequestUnreadWords $why';
      _notify();
    }
  }

  void _sync() {
    final feed = _feed;
    // Nothing shows before the closed ones are read: one of them must not flash up.
    if (feed == null || _closed == null || _disposed || _fingers > 0) return;
    final all = feed.allRequests;
    McCard? live(String id) => all.where((c) => c.id == id).firstOrNull;
    final known = feed.requestsKnown && feed.message == null && feed.supervisorMessage == null;

    final wanted = _wanted;
    if (wanted != null && (_card == null || !_busy(_card!.id))) {
      final c = live(wanted);
      if (c != null && (!c.isOpenRequest || !_spent(c))) {
        _wanted = null;
        if (_card?.id != wanted) _show(c);
      } else if (_wantedMark != null && known && feed.supervisorReadSince(_wantedMark!)) {
        _wanted = null;
        _drop();
        _gone = kRequestGoneWords;
      }
    }

    final card = _card;
    if (card != null) {
      final fresh = live(card.id);
      if (_busy(card.id)) {
        if (fresh != null) _take(fresh);
        _gone = null;
      } else if (fresh != null && !fresh.isOpenRequest) {
        // Approved (here or elsewhere) and carried out by itself: said, with nothing to decide.
        _take(fresh);
        _gone = fresh.proposal!.request!.said ?? (fresh.proposal!.request!.closing ? kRequestClosingWords : kRequestSendingWords);
      } else if (_spent(fresh ?? card)) {
        final o = _outcomes[card.id];
        if (o == null) {
          _drop();
        } else {
          _gone = o.say;
        }
      } else if (fresh != null) {
        _take(fresh);
        _gone = null;
      } else if (card.expiresAt != null && !card.expiresAt!.isAfter(now)) {
        _gone = card.proposal!.request!.expiredWords;
      } else if (known) {
        _gone ??= kRequestGoneWords;
      }
    }
    if (_card == null && _gone == null) {
      final next = _pending().firstOrNull;
      if (next != null) _show(next);
    }
    // One a good read no longer lists is forgotten: back from Later it is new again.
    if (known) {
      final listed = {for (final c in all) requestKeyOf(c)};
      _announced.removeWhere((key) => !listed.contains(key));
    }
    for (final c in _pending()) {
      // #868 - held: not marked announced, so it is told when the hold ends.
      if (c.proposal!.request!.quietHeld) continue;
      if (_announced.add(requestKeyOf(c))) onArrived?.call(c);
    }
    _notify();
  }

  void _show(McCard c) {
    _outcomes.remove(c.id);
    _card = c;
    _gone = null;
    _updated = false;
  }

  void _take(McCard fresh) {
    if (requestKeyOf(fresh) != requestKeyOf(_card!)) {
      // A request that came back: what became of an answer to the one before it is not about this one. It says why
      // itself, on screen: no "updated" line, and no second alert when it is this person's own press that failed
      // (#966). One that comes back later, or from another device, is alerted like any other.
      final failed = _outcomes.remove(fresh.id);
      final sending = _feed?.lives.of(fresh.id)?.state == McLife.sending;
      _updated = false;
      if (fresh.isOpenRequest && (sending || (failed != null && !failed.ok))) _announced.add(requestKeyOf(fresh));
    } else if (requestStampOf(fresh) != requestStampOf(_card!)) {
      _updated = true;
    }
    _card = fresh;
  }

  void _drop() {
    if (_card != null) _outcomes.remove(_card!.id);
    _card = null;
    _gone = null;
    _updated = false;
  }

  void _forget() {
    _card = null;
    _gone = null;
    _updated = false;
    _outcomes.clear();
  }

  Future<void> _load() => _loading ??= _read().then((m) {
        _closed = m;
        _sync();
      });

  /// Unreadable reads as "nothing closed": a request shown again is better than one never shown.
  static Future<Map<String, int>> _read() async {
    try {
      final prefs = await SharedPreferences.getInstance();
      final j = jsonDecode(prefs.getString(kRequestsClosedPrefKey) ?? '{}');
      if (j is! Map) return {};
      return {
        for (final e in j.entries)
          if (e.value is int) '${e.key}': e.value as int
      };
    } catch (_) {
      return {};
    }
  }

  Future<void> _persist() async {
    final closed = _closed;
    if (closed == null) return;
    final ms = now.millisecondsSinceEpoch;
    closed.removeWhere((_, expires) => expires <= ms);
    try {
      final prefs = await SharedPreferences.getInstance();
      await prefs.setString(kRequestsClosedPrefKey, jsonEncode(closed));
    } catch (_) {
      // Unsaved: it stays closed for this run.
    }
  }

  void _notify() {
    if (!_disposed) notifyListeners();
  }

  @override
  void dispose() {
    _disposed = true;
    _feed?.removeListener(_sync);
    super.dispose();
  }
}
