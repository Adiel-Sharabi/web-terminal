// #709 - "since you looked": what changed on Now while the person was away. ONE rule, read by the strip at
// the top of Now ([McSinceStrip]).
//
// The app remembers, on this device, what Now showed the last time the person was looking ([McLookSnapshot]:
// which cards were owed, each row's pill, how many items were finished). When the app is opened after a
// while ([kMcSinceGap]), the first live read of Now is compared with it ([mcSinceDelta]) and the difference
// is said once, in one dismissible strip. Nothing is asked of the server: the delta is the home the app
// already polls against the snapshot it kept. Pure parts first; [McSince] is the little state machine.

import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../api/mc_models.dart';

/// How long the person must have been away for Now to say what changed ("after a while").
const Duration kMcSinceGap = Duration(minutes: 30);

/// The newest snapshot is written at most this often while the person looks (and at once on leaving).
const Duration kMcSinceSaveEvery = Duration(minutes: 1);

/// SharedPreferences key of the snapshot (this device only).
const String kMcSinceKey = 'wt.mcSince';

/// A Now row's identity: its work item, else the mission that holds none.
String _rowId(McNowRow r) => r.key ?? 'mission:${r.mission?.id}';

/// What Now showed when the person last looked: the owed cards, each row's pill, the finished count.
@immutable
class McLookSnapshot {
  const McLookSnapshot({required this.at, this.owed = const {}, this.pills = const {}, this.finished = 0});

  final DateTime at;

  /// The ids of the cards that were a debt to the person (the server's `order`, plus the supervisor's).
  final Set<String> owed;

  /// Row id -> pill (`you`, `stuck`, `working`, a stage...).
  final Map<String, String> pills;
  final int finished;

  /// The snapshot of [home] as it is at [at]. Null when the server sent no `now` (nothing to compare).
  static McLookSnapshot? of(McHome home, DateTime at) {
    final now = home.now;
    if (now == null) return null;
    return McLookSnapshot(
      at: at,
      owed: _owedOf(home),
      pills: {for (final r in now.rows) _rowId(r): r.pill},
      finished: now.rest.finished,
    );
  }

  Map<String, dynamic> toJson() => {'at': at.millisecondsSinceEpoch, 'owed': owed.toList(), 'pills': pills, 'finished': finished};

  static McLookSnapshot? fromJson(dynamic json) {
    if (json is! Map) return null;
    final at = json['at'];
    if (at is! int) return null;
    final owed = json['owed'];
    final pills = json['pills'];
    final finished = json['finished'];
    return McLookSnapshot(
      at: DateTime.fromMillisecondsSinceEpoch(at),
      owed: owed is List ? {for (final v in owed) if (v is String) v} : const {},
      pills: pills is Map ? {for (final e in pills.entries) if (e.key is String && e.value is String) e.key as String: e.value as String} : const {},
      finished: finished is int && finished > 0 ? finished : 0,
    );
  }
}

Set<String> _owedOf(McHome home) {
  final ids = home.cardIds;
  return {for (final id in home.order) if (ids.contains(id)) id, for (final c in home.supervisor) c.id};
}

/// What changed between a snapshot and a home. Every count is a thing the person can open on Now.
@immutable
class McSinceDelta {
  const McSinceDelta({this.newQuestions = 0, this.cleared = 0, this.newlyStuck = 0, this.finished = 0, this.merged = 0});

  /// Cards that wait on the person now and did not before.
  final int newQuestions;

  /// Cards that waited on the person and no longer do (answered, or the session went on without it).
  final int cleared;

  /// Rows that are stuck now and were not (a new row that is stuck counts).
  final int newlyStuck;

  /// The net rise in the items the server lists as finished (an item that ages off its list is not counted back).
  final int finished;

  /// Rows that have reached the `merged` stage since.
  final int merged;

  bool get isEmpty => newQuestions + cleared + newlyStuck + finished + merged == 0;

  /// The parts of the sentence, most urgent first: what is on the person, then what is stuck, then what moved.
  List<String> get parts => [
        if (newQuestions > 0) '$newQuestions new ${newQuestions == 1 ? 'question' : 'questions'}',
        if (newlyStuck > 0) '$newlyStuck newly stuck',
        if (cleared > 0) '$cleared cleared',
        if (finished > 0) '$finished finished',
        if (merged > 0) '$merged merged',
      ];

  @override
  bool operator ==(Object other) =>
      other is McSinceDelta &&
      other.newQuestions == newQuestions &&
      other.cleared == cleared &&
      other.newlyStuck == newlyStuck &&
      other.finished == finished &&
      other.merged == merged;

  @override
  int get hashCode => Object.hash(newQuestions, cleared, newlyStuck, finished, merged);
}

/// The delta of [home] against [before]. A home without `now` has none.
McSinceDelta mcSinceDelta(McLookSnapshot before, McHome home) {
  final now = home.now;
  if (now == null) return const McSinceDelta();
  final owed = _owedOf(home);
  var stuck = 0;
  var merged = 0;
  for (final r in now.rows) {
    final was = before.pills[_rowId(r)];
    if (r.pill == 'stuck' && was != 'stuck') stuck++;
    if (r.pill == 'merged' && was != 'merged') merged++;
  }
  return McSinceDelta(
    newQuestions: owed.difference(before.owed).length,
    cleared: before.owed.difference(owed).length,
    newlyStuck: stuck,
    finished: now.rest.finished > before.finished ? now.rest.finished - before.finished : 0,
    merged: merged,
  );
}

/// Holds the snapshot, decides when the strip shows, and keeps the snapshot current while the person looks.
///
/// The rules: the first LIVE read after the app opened (or came back to the front) is compared with the
/// stored snapshot when the person was away at least [kMcSinceGap]; a non-empty delta is shown until it is
/// dismissed. While the strip shows, the stored snapshot is NOT moved, so closing the app unread keeps the
/// change for the next open. Otherwise the snapshot follows what the person sees.
class McSince extends ChangeNotifier {
  McSince({Future<SharedPreferences> Function()? prefs, DateTime Function()? clock})
      : _prefs = prefs ?? SharedPreferences.getInstance,
        _clock = clock ?? DateTime.now;

  final Future<SharedPreferences> Function() _prefs;
  final DateTime Function() _clock;

  McLookSnapshot? _stored;
  bool _loaded = false;
  bool _decided = false;
  late DateTime _arrivedAt = _clock();

  /// The app is not in front (minimised, backgrounded): reads are not looked at, so the snapshot stays
  /// what the person last saw. (Windows never reports `paused`, so the feed keeps polling while hidden.)
  bool _away = false;
  DateTime? _savedAt;
  McHome? _last;
  McSinceDelta? _delta;
  DateTime? _since;
  bool _disposed = false;

  /// What changed, while the strip shows; null otherwise.
  McSinceDelta? get delta => _delta;

  /// When the person last looked, while the strip shows.
  DateTime? get since => _since;

  /// Reads the stored snapshot. Best-effort: an unreadable one is no snapshot (the strip stays quiet).
  Future<void> load() async {
    try {
      final raw = (await _prefs()).getString(kMcSinceKey);
      if (raw != null) _stored = McLookSnapshot.fromJson(jsonDecode(raw));
    } catch (_) {/* no snapshot */}
    _loaded = true;
    final home = _last;
    if (home != null && _readAt != null) observe(home, _readAt!);
  }

  DateTime? _readAt;

  /// A LIVE read of Now ([readAt]: when the app got it). A read older than the app's arrival (the answer it
  /// saved at the last start, or one from before it came back to the front) says nothing about now.
  void observe(McHome home, DateTime readAt) {
    _last = home;
    _readAt = readAt;
    if (!_loaded || _disposed || _away || readAt.isBefore(_arrivedAt)) return;
    final stored = _stored;
    if (!_decided) {
      _decided = true;
      if (stored != null && readAt.difference(stored.at) >= kMcSinceGap) {
        final d = mcSinceDelta(stored, home);
        if (!d.isEmpty) {
          _delta = d;
          _since = stored.at;
          notifyListeners();
          return;
        }
      }
      if (_delta != null) {
        // Judged anew and nothing is left to say (it was answered elsewhere meanwhile).
        _delta = null;
        _since = null;
        notifyListeners();
      }
    }
    if (_delta == null) _save(home, throttle: true);
  }

  /// The person closed the strip: what they saw becomes the snapshot.
  void dismiss() {
    if (_delta == null) return;
    _delta = null;
    _since = null;
    final home = _last;
    if (home != null) _save(home, throttle: false);
    notifyListeners();
  }

  /// The app left the front: the snapshot is what was on screen now (unless the strip is still unread).
  void leave() {
    final home = _last;
    if (home != null && _delta == null && _loaded && !_away) _save(home, throttle: false);
    _away = true;
  }

  /// The app came back to the front: the next live read is judged anew.
  void arrive() {
    _arrivedAt = _clock();
    _away = false;
    _decided = false;
  }

  void _save(McHome home, {required bool throttle}) {
    final at = _clock();
    final last = _savedAt;
    if (throttle && last != null && at.difference(last) < kMcSinceSaveEvery) return;
    final snap = McLookSnapshot.of(home, at);
    if (snap == null) return;
    _savedAt = at;
    _stored = snap;
    unawaited(_write(snap));
  }

  Future<void> _write(McLookSnapshot snap) async {
    try {
      await (await _prefs()).setString(kMcSinceKey, jsonEncode(snap.toJson()));
    } catch (_) {/* best-effort: the next save tries again */}
  }

  @override
  void dispose() {
    _disposed = true;
    super.dispose();
  }
}
