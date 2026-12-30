// #1034 - what the Resources tab shows of each Claude account: `GET /api/account-usage`. The
// server owns every rule (which account a reading belongs to, the paces, the forecast, the
// advice: lib/account-usage.js); this only reads it. A figure that is missing is null and is
// shown as unknown, never as 0.

int? _int(Object? v) => v is num && v.isFinite ? v.round() : null;
double? _double(Object? v) => v is num && v.isFinite ? v.toDouble() : null;
String? _text(Object? v) => v is String && v.isNotEmpty ? v : null;
List<String> _texts(Object? v) => v is List ? v.whereType<String>().toList(growable: false) : const [];
List<T> _list<T>(Object? v, T? Function(Map) read) =>
    v is List ? v.whereType<Map>().map(read).whereType<T>().toList(growable: false) : const [];

/// Where a pace leads by the reset.
enum PaceVerdict {
  /// All of it is spent before the reset.
  out,

  /// About all of it is used.
  even,

  /// A part goes unused.
  spare;

  static PaceVerdict? parse(Object? v) => switch (v) { 'out' => out, 'even' => even, 'spare' => spare, _ => null };
}

/// What was used in the last [hours], and where going on like that leads.
class UsagePace {
  const UsagePace({
    required this.hours,
    this.week = false,
    this.gained,
    this.perHour,
    this.atReset,
    this.emptyAt,
    this.verdict,
    this.rough = false,
  });

  final int hours;

  /// The whole week so far, not a fixed number of hours.
  final bool week;

  /// Points of the week used in that time; null when the readings do not reach back that far.
  final double? gained;
  final double? perHour;

  /// Percent used by the reset; over 100 when it runs out first.
  final double? atReset;
  final int? emptyAt;
  final PaceVerdict? verdict;

  /// Too few points were used to trust it: the percentage is a whole number.
  final bool rough;

  static UsagePace? fromJson(Map j) {
    final hours = _int(j['hours']);
    if (hours == null) return null;
    return UsagePace(
      hours: hours,
      week: j['week'] == true,
      gained: _double(j['gained']),
      perHour: _double(j['perHour']),
      atReset: _double(j['atReset']),
      emptyAt: _int(j['emptyAt']),
      verdict: PaceVerdict.parse(j['verdict']),
      rough: j['rough'] == true,
    );
  }
}

/// One account's week.
class AccountUsage {
  const AccountUsage({
    required this.key,
    this.account,
    this.on = const [],
    this.used,
    this.start,
    this.reset,
    this.readAt,
    this.assumed = false,
    this.series = const [],
    this.needPerHour,
    this.paces = const [],
    this.lastWeek,
  });

  final String key;

  /// Its email; null for readings no machine could name.
  final String? account;

  /// The machines signed in to it now.
  final List<String> on;
  final double? used;
  final int? start;
  final int? reset;
  final int? readAt;

  /// Its week turned over and nothing has reported since: [used] and [reset] are assumed.
  final bool assumed;

  /// Each rise seen, oldest first.
  final List<({int at, double pct})> series;

  /// Points an hour that would use exactly all of it by the reset.
  final double? needPerHour;
  final List<UsagePace> paces;

  /// How much of last week's allowance was used.
  final double? lastWeek;

  /// The pace over [hours], or the whole week's when [hours] is 0.
  UsagePace? pace(int hours) {
    for (final p in paces) {
      if (hours == 0 ? p.week : (!p.week && p.hours == hours)) return p;
    }
    return null;
  }

  static AccountUsage? fromJson(Map j) {
    final key = _text(j['key']);
    if (key == null) return null;
    final raw = j['series'];
    final last = j['last'];
    return AccountUsage(
      key: key,
      account: _text(j['account']),
      on: _texts(j['on']),
      used: _double(j['used']),
      start: _int(j['start']),
      reset: _int(j['reset']),
      readAt: _int(j['readAt']),
      assumed: j['assumed'] == true,
      series: raw is List
          ? [
              for (final p in raw)
                if (p is List && p.length == 2 && _int(p[0]) != null && _double(p[1]) != null)
                  (at: _int(p[0])!, pct: _double(p[1])!),
            ]
          : const [],
      needPerHour: _double(j['needPerHour']),
      paces: _list(j['paces'], UsagePace.fromJson),
      lastWeek: last is Map ? _double(last['used']) : null,
    );
  }
}

/// The whole answer: the accounts, the advice, and each machine's share of the last 7 days' tokens.
class AccountUsageView {
  const AccountUsageView({
    this.accounts = const [],
    this.use,
    this.ease = const [],
    this.spent = const [],
    this.accountOf = const {},
    this.unheard = const [],
    this.share = const {},
    this.generatedAt,
  });

  final List<AccountUsage> accounts;

  /// The account new work should go to; null when there is no choice to make.
  final String? use;

  /// Accounts that run out before their reset at the last day's pace.
  final List<String> ease;

  /// Accounts with hardly anything left.
  final List<String> spent;

  /// Machine name -> the account it is signed in to.
  final Map<String, String> accountOf;

  /// Machines whose readings are missing or old: switched off, or running an older server.
  final List<String> unheard;

  /// Machine name -> percent of the fleet's tokens in the last 7 days.
  final Map<String, double> share;
  final int? generatedAt;

  AccountUsage? account(String? key) {
    for (final a in accounts) {
      if (a.key == key) return a;
    }
    return null;
  }

  static AccountUsageView? fromJson(Object? json) {
    if (json is! Map || json['accounts'] is! List) return null;
    final advice = json['advice'] is Map ? json['advice'] as Map : const {};
    final machines = _list(json['machines'], (m) {
      final name = _text(m['name']);
      return name == null ? null : (name: name, ok: m['state'] == 'ok', account: _text(m['account']));
    });
    final share = _list(json['share'], (m) {
      final name = _text(m['machine']);
      final pct = _double(m['sharePct']);
      return name == null || pct == null ? null : MapEntry(name, pct);
    });
    return AccountUsageView(
      accounts: _list(json['accounts'], AccountUsage.fromJson),
      use: _text(advice['use']),
      ease: _texts(advice['ease']),
      spent: _texts(advice['spent']),
      accountOf: {for (final m in machines) if (m.account != null) m.name: m.account!},
      unheard: [for (final m in machines) if (!m.ok) m.name],
      share: Map.fromEntries(share),
      generatedAt: _int(json['generatedAt']),
    );
  }
}
