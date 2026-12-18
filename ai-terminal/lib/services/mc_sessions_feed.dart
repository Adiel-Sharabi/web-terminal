// #603 - the sessions home's feed: `GET /api/mc/sessions` from the server that answered Mission Control's
// Now (the lease authority; [McFeed.servedBy]), read every [pollInterval] while something watches ([watch]: Now grouped by mission, a mission's page),
// and again when the person acts. The server owns every rule; this only fetches and keeps the last answer.
// Same shape as [McBoardFeed] (#567):
//
//  - A 404 (an authority older than the route) is "this server has no sessions home yet": THAT server is not
//    asked again for [kSessionsRetry].
//  - A failed read keeps the last answer on screen with a note saying why it is old; another server's answer
//    is never kept under this one's.
//  - [hurry] re-reads a few times soon after an answer went out: the card leaves the server's list within
//    seconds, well before the next poll.
//  - #649 [seenEpoch] changes when the person asks to see the latest (Refresh, a pull, the pill): the tab
//    holds what it shows until then ([McHold]).

import 'dart:async';

import 'package:flutter/foundation.dart';

import '../api/api_client.dart';
import '../api/mc_models.dart';
import '../api/models.dart' show ServerConfig;
import 'mc_feed.dart';

/// How long a server that answered 404 is left alone.
const Duration kSessionsRetry = Duration(minutes: 5);

enum McSessionsStatus {
  /// Nothing read yet.
  loading,

  /// [McSessionsFeed.home] is the answer (maybe old: see [McSessionsFeed.message]).
  ready,

  /// The authority has no `/api/mc/sessions`.
  unsupported,

  /// Never read, and the read failed ([McSessionsFeed.message] says why).
  failed,
}

class McSessionsFeed extends ChangeNotifier {
  McSessionsFeed({
    required this.feed,
    required this.client,
    this.pollInterval = const Duration(seconds: 20),
    this.isForeground,
    this.retryAfter = kSessionsRetry,
  }) {
    feed.addListener(_onFeed);
  }

  /// Mission Control's feed: names the authority server.
  final McFeed feed;
  final ApiClient Function(ServerConfig) client;
  final Duration pollInterval;
  final bool Function()? isForeground;
  final Duration retryAfter;

  McSessionsStatus _status = McSessionsStatus.loading;
  McSessionsHome? _home;
  String? _message;
  ServerConfig? _homeFrom;
  DateTime? _noHomeUntil;
  String? _noHomeServer;
  DateTime? _askedAt;
  bool _active = false;
  bool _asking = false;
  bool _again = false;
  bool _disposed = false;
  Timer? _timer;
  final List<Timer> _hurry = [];
  int _seenEpoch = 0;
  bool _showWanted = false;

  /// #649 - changes whenever the person asks to see what is there NOW ([refresh] with `show`, [showLatest]).
  int get seenEpoch => _seenEpoch;

  /// #649 - the person asks to see the latest answer already read: no network.
  void showLatest() {
    if (_disposed) return;
    _seenEpoch++;
    notifyListeners();
  }

  McSessionsStatus get status => _status;

  /// The last answer, kept through a failed read.
  McSessionsHome? get home => _home;

  /// Why [home] is old, or why there is none; null when all is well.
  String? get message => _message;

  /// Whether a read is out.
  bool get busy => _asking;

  /// The server the answer came from; actions on a row go through it.
  ServerConfig? get servedBy => _homeFrom ?? feed.servedBy;

  int _viewers = 0;

  /// #513 - a screen that shows the missions starts watching ([watch]) and stops when it goes ([unwatch]); the
  /// feed polls while any watches. Two can show at once (Now's rows under a mission's page), and either may go
  /// first: a count, never one flag each sets.
  void watch() {
    _viewers++;
    active = true;
  }

  void unwatch() {
    if (_viewers > 0) _viewers--;
    if (_viewers == 0) active = false;
  }

  /// Polls while true ([watch]).
  bool get active => _active;
  set active(bool on) {
    if (on == _active) return;
    _active = on;
    _timer?.cancel();
    _timer = null;
    if (!on) _stopHurry();
    if (on) {
      unawaited(refresh());
      _timer = Timer.periodic(pollInterval, (_) {
        if (isForeground?.call() ?? true) unawaited(refresh());
      });
    }
  }

  /// Mission Control found its server after this asked: read now - but never more often than a poll.
  void _onFeed() {
    if (!_active || _home != null || _asking || feed.servedBy == null) return;
    final at = _askedAt;
    if (at != null && DateTime.now().difference(at) < pollInterval) return;
    unawaited(refresh());
  }

  /// An answer (or any change) just went out: read again now and again after [after], so the card that
  /// was answered leaves the list in seconds, not at the next poll. A second call restarts the series.
  void hurry({List<Duration> after = const [Duration(seconds: 2), Duration(seconds: 5), Duration(seconds: 12)]}) {
    if (_disposed) return;
    _stopHurry();
    for (final d in after) {
      _hurry.add(Timer(d, () {
        if (_disposed || !_active) return;
        if (isForeground?.call() ?? true) unawaited(refresh());
      }));
    }
    unawaited(refresh());
  }

  void _stopHurry() {
    for (final t in _hurry) {
      t.cancel();
    }
    _hurry.clear();
  }

  /// Reads the sessions home. [force]: ask even a server that said 404 lately (a refresh button). One read at
  /// a time; one asked for while another is out runs after it. [show] (#649): the person asked to see the
  /// latest: once a read that started after this call is back, [seenEpoch] changes with it.
  Future<void> refresh({bool force = false, bool show = false}) async {
    if (_disposed) return;
    if (show) _showWanted = true;
    if (_asking) {
      _again = true;
      return;
    }
    final sv = feed.servedBy;
    if (sv == null) {
      // Mission Control has not found its server: its own screen says so.
      if (_home == null && _status != McSessionsStatus.failed) _set(McSessionsStatus.loading, null);
      return;
    }
    if (!force &&
        _status == McSessionsStatus.unsupported &&
        _noHomeServer == sv.baseUrl &&
        _noHomeUntil != null &&
        DateTime.now().isBefore(_noHomeUntil!)) {
      return;
    }
    _asking = true;
    _askedAt = DateTime.now();
    final showThis = _showWanted;
    _showWanted = false;
    notifyListeners();
    try {
      final home = await client(sv).mcSessions();
      if (_disposed) return;
      _home = home;
      _homeFrom = sv;
      _noHomeUntil = null;
      _noHomeServer = null;
      _set(McSessionsStatus.ready, null);
    } on McPeerException {
      _failed(sv, 'it is not the Mission Control server');
    } on ApiException catch (e) {
      if (e.status == 404) {
        _noHomeUntil = DateTime.now().add(retryAfter);
        _noHomeServer = sv.baseUrl;
        _home = null;
        _homeFrom = null;
        _set(McSessionsStatus.unsupported, null);
      } else {
        _failed(sv, e.message);
      }
    } catch (_) {
      _failed(sv, 'unreadable answer');
    } finally {
      _asking = false;
      if (showThis) _seenEpoch++;
      if (!_disposed) {
        if (_again) {
          _again = false;
          unawaited(refresh(force: force));
        } else {
          notifyListeners();
        }
      }
    }
  }

  void _failed(ServerConfig sv, String why) {
    // Another server's answer is never kept under this one.
    if (_homeFrom != null && _homeFrom!.baseUrl != sv.baseUrl) _home = null;
    if (_home == null) {
      _set(McSessionsStatus.failed, why);
    } else {
      _set(McSessionsStatus.ready, 'The sessions could not be read: $why');
    }
  }

  void _set(McSessionsStatus status, String? message) {
    _status = status;
    _message = message;
  }

  @override
  void dispose() {
    _disposed = true;
    _timer?.cancel();
    _stopHurry();
    feed.removeListener(_onFeed);
    super.dispose();
  }
}
