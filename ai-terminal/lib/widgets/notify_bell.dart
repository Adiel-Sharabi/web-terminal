/// #758 - the per-session notification control, reachable from every row.
///
/// The level (#699) could be set only from the old dashboard card and the session screen's
/// overflow menu; Mission Control's rows had nothing. [NotifyBell] is the ONE widget for it:
///  - WIDE (the app's split breakpoint and up, so a landscape tablet counts): the bell with the
///    level's NAME beside it; a click opens a compact menu anchored at the bell with the four
///    levels, the current one ticked, and the "notify at night too" switch.
///  - NARROW (a phone): the bell alone, 48 dp; a tap opens the existing bottom sheet
///    ([showNotifyLevelPicker]).
/// A session this app does not know (a peer not merged yet, a closed one) shows NO bell: never a
/// guessed level. The level is read from the repository on every build, so a failed write leaves
/// the OLD one showing, and a good one shows after the refresh.
///
/// Names, blurbs and wire values come from `notify_levels.dart`; the write and its error path from
/// `session_action_sheet.dart`; the session lookup is [mcSessionById], the one Mission Control uses.
library;

import 'dart:async';

import 'package:flutter/material.dart';

import '../api/api_client.dart';
import '../api/models.dart';
import '../screens/adaptive_home.dart' show AdaptiveHome;
import '../services/mc_pick_sender.dart' show mcSessionById;
import '../services/session_repository.dart';
import '../util/notify_levels.dart';
import 'session_action_sheet.dart';

/// The bell icon reflecting the session's per-session push level, mirroring
/// the web's off / bell / loud `NOTIFY_BELL` set. The one copy (the old card uses it too).
IconData notifyBellIcon(String level) => switch (level) {
  'off' => Icons.notifications_off_outlined,
  'all' => Icons.notifications_active,
  'finished' => Icons.notifications_active_outlined,
  _ => Icons.notifications_outlined,
};

/// Whether [context]'s window is wide enough for the desktop form (the menu and the label).
bool notifyWide(BuildContext context) =>
    MediaQuery.sizeOf(context).width >= AdaptiveHome.splitBreakpoint;

/// The menu value for the "notify at night too" switch (no level's wire value is this).
const String kNotifyQuietValue = '_quiet';

/// Opens the compact level menu for [session] at [position]. A dismissal without a choice, or a
/// pick of the level already set, sends nothing. Returns when the menu closed and any write ended.
Future<void> showNotifyLevelMenu(
  BuildContext context,
  Session session, {
  required RelativeRect position,
  required VoidCallback onChanged,
  ApiClient? api,
}) async {
  final picked = await showMenu<String>(
    context: context,
    position: position,
    items: [
      for (final l in kNotifyLevels)
        CheckedPopupMenuItem<String>(
          key: ValueKey('notify-menu-${l.wire}'),
          value: l.wire,
          checked: l.wire == notifyLevelOf(session.notifyLevel).wire,
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(l.name),
              Text(l.blurb, style: Theme.of(context).textTheme.bodySmall),
            ],
          ),
        ),
      const PopupMenuDivider(),
      CheckedPopupMenuItem<String>(
        key: const ValueKey('notify-menu-quiet'),
        value: kNotifyQuietValue,
        checked: session.ignoreQuietHours,
        child: const Text('Notify at night too'),
      ),
    ],
  );
  if (picked == null || !context.mounted) return;
  if (picked == kNotifyQuietValue) {
    await setSessionIgnoreQuietHours(context, session, !session.ignoreQuietHours,
        onChanged: onChanged, api: api);
  } else if (picked != notifyLevelOf(session.notifyLevel).wire) {
    await setSessionNotifyLevel(context, session, picked, onChanged: onChanged, api: api);
  }
}

/// The menu position that sits under the widget [context] belongs to.
RelativeRect notifyMenuBelow(BuildContext context) {
  final box = context.findRenderObject()! as RenderBox;
  final overlay = Navigator.of(context).overlay!.context.findRenderObject()! as RenderBox;
  final topLeft = box.localToGlobal(Offset.zero, ancestor: overlay);
  return RelativeRect.fromRect(
    Rect.fromLTWH(topLeft.dx, topLeft.dy, box.size.width, box.size.height),
    Offset.zero & overlay.size,
  );
}

/// Opens the right control for the session [sessionId] on [serverName]: on a wide window with an
/// [at] pointer position (a right-click) the menu there, else the bottom sheet (a long-press, a
/// phone). Nothing when the session is not in the repository.
Future<void> openNotifyControl(
  BuildContext context, {
  required String? sessionId,
  String? serverName,
  Offset? at,
  SessionRepository? repository,
  ApiClient Function(ServerConfig)? apiFor,
}) async {
  final repo = repository ?? SessionRepository.instance;
  final session = mcSessionById(repo.current, sessionId, serverName);
  if (session == null) return;
  final api = apiFor?.call(session.server);
  if (at != null && notifyWide(context)) {
    final overlay = Navigator.of(context).overlay!.context.findRenderObject()! as RenderBox;
    // The navigator's context, not the row's: the menu outlives a card the feed removes, and
    // the pick must still be written.
    return showNotifyLevelMenu(
      Navigator.of(context).overlay!.context,
      session,
      position: RelativeRect.fromRect(Rect.fromLTWH(at.dx, at.dy, 0, 0), Offset.zero & overlay.size),
      onChanged: repo.refresh,
      api: api,
    );
  }
  return showNotifyLevelPicker(context, session, onChanged: repo.refresh, api: api);
}

/// Sessions whose picker a notification button is already opening or showing: one press can
/// arrive twice (the launch details and the tap stream), and must not stack two sheets.
final Set<String> _fromNotification = {};

/// #823 - the "Notify level" button of a notification: opens the picker for [sessionId] over
/// whatever is on screen. A cold start has no sessions yet, so it waits up to [wait] for the
/// servers, and says so when none of them lists the session.
Future<void> openNotifyFromNotification(
  NavigatorState nav,
  String sessionId, {
  SessionRepository? repository,
  ApiClient Function(ServerConfig)? apiFor,
  Duration wait = const Duration(seconds: 10),
}) async {
  if (!_fromNotification.add(sessionId)) return;
  try {
    final repo = repository ?? SessionRepository.instance;
    var session = mcSessionById(repo.current, sessionId, null);
    if (session == null) {
      final found = Completer<Session?>();
      final sub = repo.sessions.listen((list) {
        final s = mcSessionById(list, sessionId, null);
        if (s != null && !found.isCompleted) found.complete(s);
      });
      final timer = Timer(wait, () {
        if (!found.isCompleted) found.complete(null);
      });
      unawaited(repo.refresh());
      session = await found.future;
      timer.cancel();
      unawaited(sub.cancel());
    }
    if (session != null) {
      // The list held at a press is usually old (polling stops in the background, a cold start
      // reads the disk cache), and the sheet keeps what it opened with: read its server again.
      await repo
          .refreshServer(session.server.baseUrl)
          .timeout(const Duration(seconds: 2), onTimeout: () => false);
      session = mcSessionById(repo.current, sessionId, null) ?? session;
    }
    final context = nav.overlay?.context;
    if (context == null || !context.mounted) return;
    if (session == null) {
      ScaffoldMessenger.maybeOf(context)?.showSnackBar(const SnackBar(
          content: Text('That session was not found. Its server may be offline.')));
      return;
    }
    await showNotifyLevelPicker(context, session, onChanged: repo.refresh, api: apiFor?.call(session.server));
  } finally {
    _fromNotification.remove(sessionId);
  }
}

/// The ONE choice between the desktop menu and the phone sheet (#765): on a wide window the
/// anchored menu under [anchor], else the bottom sheet. Every bell and row goes through it.
Future<void> openNotifyLevelAt(
  BuildContext anchor,
  Session session, {
  required VoidCallback onChanged,
  ApiClient? api,
}) {
  if (notifyWide(anchor)) {
    return showNotifyLevelMenu(anchor, session,
        position: notifyMenuBelow(anchor), onChanged: onChanged, api: api);
  }
  return showNotifyLevelPicker(anchor, session, onChanged: onChanged, api: api);
}

class NotifyBell extends StatelessWidget {
  const NotifyBell({
    super.key,
    required this.sessionId,
    this.serverName,
    this.compact = false,
    this.repository,
    this.apiFor,
  });

  /// The session this bell sets.
  final String sessionId;

  /// The server's name as Mission Control and the cards carry it; null = any (one match only).
  final String? serverName;

  /// Icon only, even on a wide window (a card header, a tight row); a click still opens the
  /// desktop menu there, and the sheet on a phone (#765).
  final bool compact;

  /// Injectable for tests; production reads [SessionRepository.instance].
  final SessionRepository? repository;

  /// Injectable for tests: the client a write goes through.
  final ApiClient Function(ServerConfig)? apiFor;

  @override
  Widget build(BuildContext context) {
    final repo = repository ?? SessionRepository.instance;
    return StreamBuilder<List<Session>>(
      stream: repo.sessions,
      initialData: repo.current,
      builder: (context, snap) {
        final session = mcSessionById(snap.data ?? repo.current, sessionId, serverName);
        if (session == null) return const SizedBox.shrink();
        final level = notifyLevelOf(session.notifyLevel);
        final icon = Icon(notifyBellIcon(level.wire), size: 20);
        final tip = 'Notifications: ${level.name}';
        if (compact || !notifyWide(context)) {
          return Builder(
            builder: (anchor) => IconButton(
              key: ValueKey('notify-bell-$sessionId'),
              tooltip: tip,
              visualDensity: compact ? VisualDensity.compact : null,
              constraints: compact
                  ? const BoxConstraints(minWidth: 40, minHeight: 40)
                  : const BoxConstraints(minWidth: 48, minHeight: 48),
              icon: icon,
              onPressed: () => openNotifyLevelAt(anchor, session,
                  onChanged: repo.refresh, api: apiFor?.call(session.server)),
            ),
          );
        }
        return Builder(
          builder: (anchor) => Tooltip(
            message: tip,
            child: TextButton.icon(
              key: ValueKey('notify-bell-$sessionId'),
              style: TextButton.styleFrom(
                minimumSize: const Size(0, 36),
                padding: const EdgeInsets.symmetric(horizontal: 8),
                foregroundColor: Theme.of(context).colorScheme.onSurfaceVariant,
              ),
              icon: icon,
              label: Text(level.name, key: ValueKey('notify-bell-label-$sessionId')),
              onPressed: () => openNotifyLevelAt(anchor, session,
                  onChanged: repo.refresh, api: apiFor?.call(session.server)),
            ),
          ),
        );
      },
    );
  }
}

/// The card context sheet's row (#758): "Notifications: LEVEL", a tap opens the same control as
/// the bell. Nothing for a card whose session is not known.
class NotifyLevelRow extends StatelessWidget {
  const NotifyLevelRow({
    super.key,
    required this.sessionId,
    this.serverName,
    this.repository,
    this.apiFor,
  });

  final String? sessionId;
  final String? serverName;
  final SessionRepository? repository;
  final ApiClient Function(ServerConfig)? apiFor;

  @override
  Widget build(BuildContext context) {
    final repo = repository ?? SessionRepository.instance;
    return StreamBuilder<List<Session>>(
      stream: repo.sessions,
      initialData: repo.current,
      builder: (context, snap) {
        final session = mcSessionById(snap.data ?? repo.current, sessionId, serverName);
        if (session == null) return const SizedBox.shrink();
        final level = notifyLevelOf(session.notifyLevel);
        return Builder(
          builder: (anchor) => ListTile(
            key: const ValueKey('notify-level-row'),
            contentPadding: EdgeInsets.zero,
            leading: Icon(notifyBellIcon(level.wire)),
            title: Text('Notifications: ${level.name}'),
            subtitle: Text(level.blurb),
            trailing: const Icon(Icons.chevron_right),
            onTap: () {
              openNotifyLevelAt(anchor, session,
                  onChanged: repo.refresh, api: apiFor?.call(session.server));
            },
          ),
        );
      },
    );
  }
}
