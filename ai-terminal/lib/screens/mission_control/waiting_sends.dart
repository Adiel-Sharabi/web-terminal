// #1023 - the messages that only wait for their session (it is working, somebody is typing in it): nothing for
// the person to answer, so they are no card, no alert and no count. One small line on Now, closed until tapped.
//
// While it is open its rows keep their places: one that stopped waiting stays, saying so, so that no button
// moves under a finger (#966).

import 'dart:async';

import 'package:flutter/material.dart';

import '../../api/mc_models.dart';
import '../../services/mc_feed.dart';
import '../../services/supervisor_answer.dart';
import '../../theme/app_theme.dart';
import '../../widgets/directional_text.dart';

class McWaitingSends extends StatefulWidget {
  const McWaitingSends({super.key, required this.feed});
  final McFeed feed;

  @override
  State<McWaitingSends> createState() => _McWaitingSendsState();
}

class _McWaitingSendsState extends State<McWaitingSends> {
  bool _open = false;

  /// The rows since it was opened, in the order they came.
  final Map<String, McCard> _rows = {};

  @override
  Widget build(BuildContext context) => ListenableBuilder(listenable: widget.feed, builder: (context, _) => _line(context));

  Widget _line(BuildContext context) {
    final waiting = {for (final c in widget.feed.waitingSends) c.id: c};
    if (waiting.isEmpty && !_open) return const SizedBox.shrink();
    if (_open) _rows.addAll(waiting);
    final theme = Theme.of(context);
    final muted = theme.textTheme.bodySmall?.copyWith(color: AppColors.onSurfaceVariant);
    final n = waiting.length;
    final title = n == 0 ? 'No message is waiting any more' : '$n message${n == 1 ? '' : 's'} waiting to be delivered';
    return Padding(
      key: const ValueKey('mc-sends'),
      padding: const EdgeInsets.only(bottom: 8),
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        InkWell(
          key: const ValueKey('mc-sends-line'),
          borderRadius: BorderRadius.circular(8),
          onTap: () => setState(() {
            _open = !_open;
            if (!_open) _rows.clear();
          }),
          child: ConstrainedBox(
            constraints: const BoxConstraints(minHeight: 40),
            child: Row(children: [
              Icon(_open ? Icons.expand_less : Icons.expand_more, size: 18, color: AppColors.onSurfaceVariant),
              const SizedBox(width: 6),
              Expanded(child: Text(title, key: const ValueKey('mc-sends-title'), style: muted)),
            ]),
          ),
        ),
        if (_open)
          for (final c in _rows.values) _row(context, c.id, waiting[c.id] ?? c, gone: !waiting.containsKey(c.id)),
      ]),
    );
  }

  Widget _row(BuildContext context, String id, McCard card, {required bool gone}) {
    final theme = Theme.of(context);
    final muted = theme.textTheme.bodySmall?.copyWith(color: AppColors.onSurfaceVariant);
    final r = card.proposal!.request!;
    final busy = widget.feed.supervisorTakingBack.contains(id);
    final refused = widget.feed.supervisorRefused[id];
    final message = r.facts.where((f) => f.label == 'Message').firstOrNull?.value ?? card.proposal!.text;
    final target = [?card.sessionName, ?card.server].join(' · ');
    return Container(
      key: ValueKey('mc-sends-row-$id'),
      margin: const EdgeInsets.only(top: 6),
      padding: const EdgeInsets.fromLTRB(10, 8, 4, 4),
      decoration: BoxDecoration(color: AppColors.surfaceContainer, borderRadius: BorderRadius.circular(8)),
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        DirectionalText('To $target', key: ValueKey('mc-sends-to-$id'), style: theme.textTheme.labelLarge),
        DirectionalText(message, key: ValueKey('mc-sends-text-$id'), style: theme.textTheme.bodyMedium),
        // Room for two lines: why it waits changes while the row is open, and the rows below should stay put.
        ConstrainedBox(
          constraints: BoxConstraints(minHeight: MediaQuery.textScalerOf(context).scale(muted?.fontSize ?? 12) * (muted?.height ?? 1.33) * 2),
          child: DirectionalText(r.said ?? '', key: ValueKey('mc-sends-why-$id'), style: muted),
        ),
        if (refused != null)
          DirectionalText(refused,
              key: ValueKey('mc-sends-refused-$id'), style: theme.textTheme.bodySmall?.copyWith(color: AppColors.caution)),
        Align(
          alignment: Alignment.centerRight,
          // A row that left keeps every line it had and says so on its shut button, so the rows below stay put.
          child: TextButton(
            key: ValueKey('mc-sends-cancel-$id'),
            onPressed: gone || busy ? null : () => unawaited(takeBackSupervisorRequest(widget.feed, card)),
            child: Text(gone ? 'No longer waiting' : busy ? 'Cancelling…' : r.dismissLabel),
          ),
        ),
      ]),
    );
  }
}
