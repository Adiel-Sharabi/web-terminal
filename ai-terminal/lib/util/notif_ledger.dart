/// What this phone shows for each session, and the clears it has received (#748).
///
/// Android cannot read a posted notification's payload back (`getActiveNotifications`
/// returns no payload), so the app keeps its own record: the alert it last posted for a
/// session (kind, server time `ts`, summary count) and, per kind, the newest clear's `ts`.
/// A clear and an alert may arrive in either order (a clear that names a kind rides its own
/// FCM collapse key), so both are ordered by the server's `ts`:
///   - an alert older than a clear of its kind (or of every kind) is stale: not shown;
///   - a clear removes the shown alert only when it is that kind (or names none), is not
///     newer than the clear, and is not a summary (a count over 1 speaks for other sessions).
/// Pure: [NotificationService] loads and saves it.
library;

class NotifLedger {
  NotifLedger._(this._sessions);

  /// An empty ledger.
  factory NotifLedger.empty() => NotifLedger._({});

  /// A clear naming no kind is recorded under this key.
  static const String anyKind = '*';

  /// Clears older than this, relative to the newest one seen, are dropped: no alert lives
  /// longer (the server's longest FCM TTL is 2 h).
  static const int keepMs = 3 * 60 * 60 * 1000;

  final Map<String, _Session> _sessions;

  /// Reads [json] (as written by [toJson]); anything unreadable is an empty ledger.
  factory NotifLedger.fromJson(Object? json) {
    final out = <String, _Session>{};
    if (json is Map) {
      json.forEach((k, v) {
        final s = _Session.fromJson(v);
        if (s != null) out[k.toString()] = s;
      });
    }
    return NotifLedger._(out);
  }

  Map<String, Object?> toJson() =>
      {for (final e in _sessions.entries) e.key: e.value.toJson()};

  /// Whether an alert of [kind] for [sessionId] stamped [ts] is older than a clear that
  /// already covers it. A missing [ts] (an older server) is never stale.
  bool alertIsStale(String sessionId, String kind, int? ts) {
    final s = _sessions[sessionId];
    if (s == null || ts == null) return false;
    final c = [s.cleared[kind], s.cleared[anyKind]].whereType<int>();
    return c.any((t) => t >= ts);
  }

  /// Records that an alert of [kind] stamped [ts] is now shown for [sessionId].
  void shown(String sessionId, String kind, int? ts, {int? count}) {
    if (ts != null) _pruneAll(ts);
    final s = _sessions.putIfAbsent(sessionId, _Session.new);
    s.kind = kind;
    s.ts = ts;
    s.count = count;
  }

  /// Applies a clear for [sessionId] retracting [clears] ('' = every kind) stamped [ts].
  /// Returns whether the shown notification must be cancelled. With no record of what is
  /// shown (posted before this ledger existed), only a clear naming no kind cancels, as
  /// every clear did before #748.
  bool clear(String sessionId, String clears, int? ts) {
    if (ts != null) _pruneAll(ts); // before the lookup: it drops empty sessions
    final s = _sessions.putIfAbsent(sessionId, _Session.new);
    final key = clears.isEmpty ? anyKind : clears;
    if (ts != null) {
      final prev = s.cleared[key];
      if (prev == null || ts > prev) s.cleared[key] = ts;
    }
    final kind = s.kind;
    if (kind == null) return clears.isEmpty;
    final applies = (clears.isEmpty || kind == clears) &&
        !((s.count ?? 0) > 1) &&
        (ts == null || s.ts == null || s.ts! <= ts);
    if (applies) s.forgetShown();
    return applies;
  }

  /// The person opened the session (or its notification was cancelled locally): nothing
  /// is shown for it any more.
  void cancelled(String sessionId) => _sessions[sessionId]?.forgetShown();

  /// What is recorded as shown for [sessionId]: its kind, or null.
  String? shownKind(String sessionId) => _sessions[sessionId]?.kind;

  /// A shown record older than this is forgotten (the person swiped it away long ago).
  static const int keepShownMs = 7 * 24 * 60 * 60 * 1000;

  void _pruneAll(int now) {
    for (final s in _sessions.values) {
      s.cleared.removeWhere((_, t) => now - t > keepMs);
      if (s.ts != null && now - s.ts! > keepShownMs) s.forgetShown();
    }
    _sessions.removeWhere((_, s) => s.kind == null && s.cleared.isEmpty);
  }
}

class _Session {
  String? kind;
  int? ts;
  int? count;
  final Map<String, int> cleared = {};

  void forgetShown() {
    kind = null;
    ts = null;
    count = null;
  }

  static _Session? fromJson(Object? v) {
    if (v is! Map) return null;
    final s = _Session();
    if (v['k'] is String) s.kind = v['k'] as String;
    if (v['t'] is int) s.ts = v['t'] as int;
    if (v['n'] is int) s.count = v['n'] as int;
    final c = v['c'];
    if (c is Map) {
      c.forEach((k, t) {
        if (t is int) s.cleared[k.toString()] = t;
      });
    }
    return s;
  }

  Map<String, Object?> toJson() => {
        if (kind != null) 'k': kind,
        if (ts != null) 't': ts,
        if (count != null) 'n': count,
        if (cleared.isNotEmpty) 'c': cleared,
      };
}
