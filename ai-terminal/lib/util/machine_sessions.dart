// #1034 - what the sessions of one machine are doing, for its card on the Resources tab. One
// rule, three groups that add up to every session: it needs the person, it works, or it sleeps.
import '../api/models.dart';
import 'needs_you.dart';

/// A sleeping session this long quiet is worth closing.
const Duration kLongAsleep = Duration(hours: 24);

class MachineSessions {
  const MachineSessions({this.needsYou = 0, this.working = 0, this.asleep = 0, this.longAsleep = 0, this.asleepBytes});

  final int needsYou;

  /// A turn is running, or work it started still is.
  final int working;
  final int asleep;

  /// Of [asleep], those quiet for [kLongAsleep] or more.
  final int longAsleep;

  /// Memory the sleeping sessions hold; null when it was not measured.
  final int? asleepBytes;

  int get total => needsYou + working + asleep;

  MachineSessions operator +(MachineSessions o) => MachineSessions(
      needsYou: needsYou + o.needsYou,
      working: working + o.working,
      asleep: asleep + o.asleep,
      longAsleep: longAsleep + o.longAsleep,
      asleepBytes: asleepBytes == null && o.asleepBytes == null ? null : (asleepBytes ?? 0) + (o.asleepBytes ?? 0));
}

MachineSessions countMachineSessions(Iterable<Session> sessions, {required DateTime now, ServerResources? resources}) {
  var needsYou = 0, working = 0, asleep = 0, longAsleep = 0;
  int? bytes;
  for (final s in sessions) {
    if (boardNeedsYou(s)) {
      needsYou++;
    } else if (s.status == 'working' || s.compacting || s.backgroundTasks.isNotEmpty) {
      working++;
    } else {
      asleep++;
      final at = s.lastActivity;
      if (at != null && now.millisecondsSinceEpoch - at >= kLongAsleep.inMilliseconds) longAsleep++;
      final held = resources != null && resources.samplingOk ? resources.forSession(s.id)?.rssBytes : null;
      if (held != null) bytes = (bytes ?? 0) + held;
    }
  }
  return MachineSessions(
      needsYou: needsYou, working: working, asleep: asleep, longAsleep: longAsleep, asleepBytes: bytes);
}
