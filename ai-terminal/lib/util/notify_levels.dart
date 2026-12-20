/// The per-session push levels (#699). The WIRE values (`off`, `important`, `finished`,
/// `all`) are the server's (`lib/notify-push.js` `LEVEL_KINDS`) and never change; the NAMES
/// are what the person reads: Off / Questions / Finished / Everything. This list is the one
/// place the app spells them, so the picker, the bell tooltip and the desktop gate cannot
/// drift; `tests/notify-levels-parity.spec.js` (server side) fails when it stops matching the
/// server's table.
library;

class NotifyLevel {
  const NotifyLevel(this.wire, this.name, this.blurb, this.kinds);

  final String wire;
  final String name;
  final String blurb;

  /// The push kinds this level lets through (`approval`, `apierror`, `autoresume`,
  /// `owner-wait`, `idle`).
  final List<String> kinds;
}

/// In the order the picker shows them.
const List<NotifyLevel> kNotifyLevels = [
  NotifyLevel('off', 'Off', 'No phone notifications', []),
  NotifyLevel('important', 'Questions',
      'Approvals, questions to you, API errors, auto-resume',
      ['approval', 'apierror', 'autoresume', 'owner-wait']),
  NotifyLevel('finished', 'Finished', 'Only when the task is done', ['idle']),
  NotifyLevel('all', 'Everything', 'Questions, and when the task is done',
      ['approval', 'apierror', 'autoresume', 'owner-wait', 'idle']),
];

/// The level for a wire [level]. An unknown value (a newer server) reads as the default,
/// Questions, as the server itself does.
NotifyLevel notifyLevelOf(String level) => kNotifyLevels
    .firstWhere((l) => l.wire == level, orElse: () => kNotifyLevels[1]);

/// The name for a wire [level].
String notifyLevelName(String level) => notifyLevelOf(level).name;

/// Whether a push or alert of [kind] passes [level] (the server's `shouldPush`).
bool notifyLevelPasses(String kind, String level) =>
    notifyLevelOf(level).kinds.contains(kind);
