// #975 - a cloud session in the session list: the group's header and one row. A row is not a
// terminal session: it has no menu and no kill - a tap opens its conversation, where it is renamed.
// It can be starred into Favorites (#992).

import 'package:flutter/material.dart';

import '../api/cloud_models.dart';
import '../services/favorite_toggle.dart';
import '../theme/app_theme.dart';
import '../theme/status_colors.dart';
import 'status_dot.dart';

/// A session finished longer ago than this is kept in the closed "Finished" group (#1003).
const Duration kCloudFinishedRecent = Duration(hours: 24);

/// The time of a read, with its date once that is not today.
String cloudClock(int readAt, {DateTime? now}) {
  final t = DateTime.fromMillisecondsSinceEpoch(readAt);
  final today = now ?? DateTime.now();
  String pad(int n) => n.toString().padLeft(2, '0');
  final time = '${pad(t.hour)}:${pad(t.minute)}';
  return t.year == today.year && t.month == today.month && t.day == today.day
      ? time
      : '${t.year}-${pad(t.month)}-${pad(t.day)} $time';
}

/// When the state was read. A clock reading, not "2m ago": it stays true between polls.
String cloudAsOf(int? readAt, {DateTime? now}) =>
    readAt == null ? 'not read yet' : 'as of ${cloudClock(readAt, now: now)}';

/// A "Running" read longer ago than this is not stated as current (#991).
const Duration kCloudRunningStale = Duration(minutes: 10);

/// What is said of the state and of when it was read: the state then "as of", or for an old
/// "Running" only when it was last read.
List<String> cloudStateWords(CloudSession session, {DateTime? now}) {
  final at = session.readAt;
  final time = now ?? DateTime.now();
  if (cloudRunningIsStale(session, now: time)) return ['Last read ${cloudClock(at!, now: time)}'];
  return [session.stateLabel, cloudAsOf(at, now: time)];
}

/// A "Running" too old to be stated as current; never true without a read.
bool cloudRunningIsStale(CloudSession session, {DateTime? now}) {
  final at = session.readAt;
  return session.state == CloudState.running &&
      at != null &&
      (now ?? DateTime.now()).difference(DateTime.fromMillisecondsSinceEpoch(at)) > kCloudRunningStale;
}

/// The session's dot: a stale "Running" is muted, like a state not known.
Widget cloudSessionDot(CloudSession session, {DateTime? now}) =>
    cloudStateDot(cloudRunningIsStale(session, now: now) ? CloudState.unknown : session.state);

Widget cloudStateDot(CloudState state) => switch (state) {
      CloudState.starting || CloudState.running => const StatusDot(status: SessionStatus.working),
      CloudState.waiting => const StatusDot(status: SessionStatus.waiting),
      CloudState.finished => const StatusDot(status: SessionStatus.idle),
      CloudState.unknown => const StatusDot(status: SessionStatus.idle, color: AppColors.onSurfaceVariant),
      CloudState.failed => const StatusDot(status: SessionStatus.idle, color: StatusColor.apiError),
    };

class CloudGroupHeader extends StatelessWidget {
  const CloudGroupHeader({super.key, required this.count, required this.collapsed, required this.onToggle});

  final int count;
  final bool collapsed;
  final VoidCallback onToggle;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final muted = theme.colorScheme.onSurfaceVariant;
    final style = theme.textTheme.labelSmall?.copyWith(color: muted);
    return InkWell(
      onTap: onToggle,
      child: Padding(
        padding: const EdgeInsets.fromLTRB(AppSpacing.screenPadding, 12, AppSpacing.screenPadding, 4),
        child: Row(
          children: [
            Icon(Icons.cloud_outlined, size: 14, color: muted),
            const SizedBox(width: 8),
            Text('CLOUD', style: style?.copyWith(fontWeight: FontWeight.w700, letterSpacing: 0.08)),
            const Spacer(),
            Text('$count', style: style),
            Icon(collapsed ? Icons.chevron_right : Icons.expand_more, size: 18, color: muted),
          ],
        ),
      ),
    );
  }
}

/// The header of the finished sessions inside the Cloud group (#1003).
class CloudFinishedHeader extends StatelessWidget {
  const CloudFinishedHeader({super.key, required this.count, required this.collapsed, required this.onToggle});

  final int count;
  final bool collapsed;
  final VoidCallback onToggle;

  @override
  Widget build(BuildContext context) => _CloudLine(
        label: 'Finished',
        count: count,
        icon: collapsed ? Icons.chevron_right : Icons.expand_more,
        onTap: onToggle,
      );
}

/// Where the sessions archived at claude.ai are found (#1003).
class CloudArchivedLine extends StatelessWidget {
  const CloudArchivedLine({super.key, required this.count, required this.onTap});

  final int count;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) =>
      _CloudLine(label: 'Archived ($count)', icon: Icons.chevron_right, onTap: onTap);
}

class _CloudLine extends StatelessWidget {
  const _CloudLine({required this.label, required this.icon, required this.onTap, this.count});

  final String label;
  final int? count;
  final IconData icon;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final muted = theme.colorScheme.onSurfaceVariant;
    final style = theme.textTheme.labelMedium?.copyWith(color: muted);
    return InkWell(
      onTap: onTap,
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: AppSpacing.screenPadding, vertical: 8),
        child: Row(
          children: [
            Expanded(child: Text(label, style: style)),
            if (count != null) Text('$count', style: style),
            Icon(icon, size: 18, color: muted),
          ],
        ),
      ),
    );
  }
}

class CloudRow extends StatelessWidget {
  const CloudRow({
    super.key,
    required this.session,
    required this.onTap,
    this.serverName,
    this.onToggleFavorite,
    this.dragHandle,
  });

  /// Stars or unstars it (#992); null where no server can save that, and the star is not shown.
  final VoidCallback? onToggleFavorite;

  /// The grab target of a pinned row on touch. Outside the row's tap area (#169).
  final Widget? dragHandle;

  final CloudSession session;
  final VoidCallback onTap;

  /// The one server it can be opened through; null when that need not be said. It does not run there.
  final String? serverName;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final muted = theme.textTheme.bodySmall?.copyWith(color: theme.colorScheme.onSurfaceVariant);
    return Container(
      margin: const EdgeInsets.symmetric(horizontal: AppSpacing.screenPadding, vertical: 4),
      decoration: BoxDecoration(
        color: theme.colorScheme.surface,
        borderRadius: BorderRadius.circular(AppShape.medium),
        border: Border.all(color: AppColors.outlineVariant),
      ),
      clipBehavior: Clip.antiAlias,
      child: _withDragHandle(InkWell(
        onTap: onTap,
        child: Padding(
          padding: const EdgeInsets.symmetric(
            horizontal: AppSpacing.listRowHorizontal,
            vertical: AppSpacing.listRowVertical,
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Row(
                children: [
                  cloudSessionDot(session),
                  const SizedBox(width: 10),
                  Expanded(
                    child: Text(session.title,
                        maxLines: 1, overflow: TextOverflow.ellipsis, style: theme.textTheme.titleMedium),
                  ),
                  if (onToggleFavorite != null)
                    IconButton(
                      visualDensity: VisualDensity.compact,
                      padding: EdgeInsets.zero,
                      constraints: const BoxConstraints(minWidth: 32, minHeight: 32),
                      iconSize: 18,
                      tooltip: favoriteStarTooltip(session.favorite == true),
                      color: session.favorite == true ? AppColors.favorite : theme.colorScheme.onSurfaceVariant,
                      icon: Icon(favoriteStarIcon(session.favorite == true)),
                      onPressed: onToggleFavorite,
                    ),
                ],
              ),
              const SizedBox(height: 4),
              Padding(
                padding: const EdgeInsets.only(left: 20),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text('${session.project} · ${session.environment ?? 'Account default'}',
                        maxLines: 1, overflow: TextOverflow.ellipsis, style: muted),
                    Text(cloudStateWords(session).join(' · '), style: muted),
                    if (serverName != null)
                      Text('via $serverName', maxLines: 1, overflow: TextOverflow.ellipsis, style: muted),
                  ],
                ),
              ),
            ],
          ),
        ),
      )),
    );
  }

  Widget _withDragHandle(Widget row) => dragHandle == null
      ? row
      : Row(children: [
          Expanded(child: row),
          Padding(padding: const EdgeInsetsDirectional.only(end: 8), child: dragHandle),
        ]);
}
