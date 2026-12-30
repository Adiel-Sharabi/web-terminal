// #1034 - every machine in one panel, a row each: can it take work, what its sessions do, how full
// its memory is, and its part of the week's tokens. The cards below say the rest.
import 'package:flutter/material.dart';

import '../theme/app_theme.dart';
import '../util/machine_sessions.dart';
import 'format_utils.dart' show formatBytesShort;
import 'machine_card.dart';
import 'ring_gauge.dart';
import 'server_badge.dart';

/// One machine, as its card has it.
typedef GlanceRow = MachineCard;

class FleetGlance extends StatelessWidget {
  const FleetGlance({super.key, required this.machines});
  final List<GlanceRow> machines;

  @override
  Widget build(BuildContext context) {
    final text = Theme.of(context).textTheme;
    final muted = text.bodySmall?.copyWith(color: AppColors.onSurfaceVariant);
    final all = machines.map((m) => m.sessions ?? const MachineSessions()).fold(const MachineSessions(), (a, b) => a + b);
    // A limit only when every machine whose sessions are counted gave one.
    final limits = [for (final m in machines) if ((m.sessions?.total ?? 0) > 0 || m.profile != null) m.profile?.sessions?.max ?? 0];
    final max = limits.contains(0) ? 0 : limits.fold(0, (a, b) => a + b);
    final on = machines.where((m) => m.note == null).length;
    final top = machines.fold(0.0, (n, m) => (m.sharePct ?? 0) > n ? m.sharePct! : n);
    return Card(
      margin: EdgeInsets.zero,
      child: Padding(
        padding: const EdgeInsets.all(12),
        child: LayoutBuilder(builder: (context, box) {
          final wide = box.maxWidth >= 560;
          return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            SessionsBar(sessions: all, max: max, label: 'Sessions on all machines', height: 14),
            const SizedBox(height: 4),
            Text(
                [
                  '$on of ${machines.length} machines on',
                  if (all.asleepBytes != null) 'asleep sessions hold ${formatBytesShort(all.asleepBytes)}',
                ].join(' · '),
                style: muted),
            const Divider(height: 20),
            _head(wide, muted),
            for (final m in machines) _row(m, wide, top, text, muted),
          ]);
        }),
      ),
    );
  }

  /// The columns' names, over the same widths as [_row].
  static Widget _head(bool wide, TextStyle? muted) => ExcludeSemantics(
        child: Row(children: [
          const SizedBox(width: 32),
          Expanded(flex: 4, child: Text('Machine', style: muted)),
          const SizedBox(width: 10),
          Expanded(flex: 4, child: Text('Sessions', style: muted)),
          const SizedBox(width: 12),
          SizedBox(width: 44, child: FittedBox(fit: BoxFit.scaleDown, child: Text('Memory', style: muted))),
          if (wide) ...[const SizedBox(width: 16), const Expanded(flex: 3, child: SizedBox.shrink())],
        ]),
      );

  Widget _row(GlanceRow m, bool wide, double top, TextTheme text, TextStyle? muted) {
    final off = m.note != null || m.profile == null;
    final memory = m.profile?.memory;
    final state = machineState(m);
    return Semantics(
      container: true,
      child: ConstrainedBox(
        key: ValueKey('glance-${m.name}'),
        constraints: const BoxConstraints(minHeight: 52),
        child: Row(children: [
          Icon(state.icon, size: 22, color: state.color ?? AppColors.onSurfaceVariant),
          const SizedBox(width: 10),
          Expanded(
            flex: 4,
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, mainAxisSize: MainAxisSize.min, children: [
              Row(children: [
                ServerSwatch(color: m.color, size: 8),
                Flexible(child: Text(m.name, maxLines: 1, overflow: TextOverflow.ellipsis, style: text.titleSmall)),
              ]),
              Text(state.word, maxLines: 3, overflow: TextOverflow.ellipsis, style: muted?.copyWith(color: state.color)),
            ]),
          ),
          const SizedBox(width: 10),
          Expanded(
            flex: 4,
            child: off
                ? const SizedBox.shrink()
                : SessionsBar(
                    sessions: m.sessions, server: m.profile!.sessions, max: m.profile!.sessions?.max ?? 0, height: 10, words: false),
          ),
          const SizedBox(width: 12),
          if (off)
            const SizedBox(width: 44)
          else
            Tooltip(
              message: 'Memory: ${machineFree(memory)}',
              child: RingGauge(value: machineUsed(memory), color: machineLevelColor(memory?.level), size: 44, stroke: 5),
            ),
          if (wide) ...[
            const SizedBox(width: 16),
            Expanded(
              flex: 3,
              child: m.sharePct == null
                  ? const SizedBox.shrink()
                  : Column(crossAxisAlignment: CrossAxisAlignment.start, mainAxisSize: MainAxisSize.min, children: [
                      Text('${m.sharePct!.round()}% of the week\'s tokens', maxLines: 1, overflow: TextOverflow.ellipsis, style: muted),
                      const SizedBox(height: 4),
                      ExcludeSemantics(
                        child: FractionallySizedBox(
                          widthFactor: top > 0 ? (m.sharePct! / top).clamp(0.01, 1.0) : 0.01,
                          child: Container(
                            height: 10,
                            decoration: const BoxDecoration(
                                color: AppColors.onSurfaceVariant, borderRadius: BorderRadius.horizontal(right: Radius.circular(4))),
                          ),
                        ),
                      ),
                    ]),
            ),
          ],
        ]),
      ),
    );
  }
}
