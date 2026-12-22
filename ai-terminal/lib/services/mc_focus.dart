// #702 - a notification tap opens Mission Control on its session's card.
//
// The tap arrives in main.dart, far from Mission Control's state, and may arrive before
// Mission Control was ever built (a cold start, or an app that opened on the sessions
// home). So the tap only ASKS, here: [McFocus.request] keeps the newest ask until
// Mission Control takes it ([McFocus.take]), and tells whoever listens. The home shell
// listens to bring Mission Control forward; Mission Control listens to act on it.
//
// What Mission Control does with it is [planMcFocus]: once a read of Now asked for AFTER
// the tap has come back, the session's card is shown if Now lists one; with no card, or
// with no fresh read (a server that does not answer), the session itself opens. A tap
// is never answered from an old list: the card it shows may be gone, and one that
// arrived with the push may be missing. A tap about no session (#763: a request that waits for the
// owner's Approve and hangs on none) shows that request's card, and with none there is only Now itself.

import 'package:flutter/foundation.dart';

import '../api/mc_models.dart';

/// One tap's ask: show [sessionId]'s card (empty: the tap is about no session, show Now).
@immutable
class McFocusRequest {
  const McFocusRequest(this.sessionId, {this.kind, this.toSession = false});
  final String sessionId;

  /// #830 - open the session itself at once, with no look for its card first: its screen shows
  /// its cards (#792).
  final bool toSession;

  /// The push kind the tap came from (`approval`, `owner-wait`, ...): the same for every
  /// kind today, kept for the record.
  final String? kind;

  @override
  bool operator ==(Object other) => other is McFocusRequest && other.sessionId == sessionId && other.kind == kind && other.toSession == toSession;

  @override
  int get hashCode => Object.hash(sessionId, kind, toSession);

  @override
  String toString() => 'McFocusRequest($sessionId, $kind${toSession ? ', toSession' : ''})';
}

/// The one place a tap asks Mission Control to show a card. Listeners are told of every
/// ask; the ask itself waits in [pending] until Mission Control [take]s it.
class McFocus extends ChangeNotifier {
  McFocus();

  static final McFocus instance = McFocus();

  McFocusRequest? _pending;

  /// The newest ask Mission Control has not taken yet.
  McFocusRequest? get pending => _pending;

  /// A tap asks for [sessionId]'s card, or ([toSession]) the session itself. A newer ask
  /// replaces one not taken yet.
  void request(String sessionId, {String? kind, bool toSession = false}) {
    _pending = McFocusRequest(sessionId, kind: kind, toSession: toSession);
    notifyListeners();
  }

  /// Takes the ask (null: none), so it is acted on once.
  McFocusRequest? take() {
    final r = _pending;
    _pending = null;
    return r;
  }

  @visibleForTesting
  void reset() => _pending = null;
}

/// Where a tap lands once Now was read: on [card] in Mission Control, or in its session.
sealed class McFocusOutcome {
  const McFocusOutcome();
}

/// Mission Control's Now, scrolled to [card].
class McFocusCard extends McFocusOutcome {
  const McFocusCard(this.card);
  final McCard card;
}

/// The session the tap is about (no card, or no fresh read to find one in).
class McFocusSession extends McFocusOutcome {
  const McFocusSession(this.sessionId);
  final String sessionId;
}

/// Now itself: the tap is about no session, so there is none to open, and its card is not (or no longer) there.
class McFocusNow extends McFocusOutcome {
  const McFocusNow();
}

/// #702 - the rule: a [fresh] read that lists a [card] for the session shows that card;
/// anything else opens the session, or Now itself when the tap names none (#763).
McFocusOutcome planMcFocus(String sessionId, {required bool fresh, required McCard? card}) =>
    fresh && card != null
        ? McFocusCard(card)
        : sessionId.isEmpty
        ? const McFocusNow()
        : McFocusSession(sessionId);
