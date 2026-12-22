// Parts of the home ([McHomeView]): the machine chips, the chips for machines not heard from, and the work
// nobody runs.

import 'package:flutter/material.dart';

import '../../api/mc_models.dart';
import '../../services/mc_freshness.dart';
import '../../theme/app_theme.dart';
import '../../widgets/format_utils.dart';
import 'mc_cards.dart' show McTag, mcAge;

/// The words of a not-running class; one this app does not know is shown as sent.
String mcIdleClassLabel(String cls) => switch (cls) {
      'waits-test' => 'Waits for test',
      'not-started' => 'Not started',
      'stranded' => 'Stranded',
      'finished' => 'Finished',
      _ => cls,
    };

/// The header: one chip per machine, `Home 4/10` (live sessions out of its limit; the limit is left
/// out when it was not read). A machine that did not answer is greyed.
class McMachineChips extends StatelessWidget {
  const McMachineChips({super.key, required this.machines});
  final List<McMachineSlot> machines;

  @override
  Widget build(BuildContext context) {
    if (machines.isEmpty) return const SizedBox.shrink();
    final small = Theme.of(context).textTheme.labelMedium;
    return Wrap(
      key: const ValueKey('mc-machine-chips'),
      spacing: 6,
      runSpacing: 4,
      children: [
        for (final m in machines)
          Tooltip(
            message: m.ok ? '${m.working} working' : '${m.name} did not answer',
            child: Chip(
              key: ValueKey('mc-machine-chip-${m.name}'),
              visualDensity: VisualDensity.compact,
              avatar: Icon(Icons.circle, size: 10, color: m.ok ? AppColors.primary : AppColors.onSurfaceDisabled),
              // A machine that did not answer has no count to show: it was never read.
              label: Text(m.ok ? m.label : '${m.name} - no answer',
                  style: small?.copyWith(color: m.ok ? null : AppColors.onSurfaceDisabled)),
            ),
          ),
      ],
    );
  }
}

/// #708 - the words of one machine's chip: `Home unreachable - last heard 3 min ago`.
String mcFreshnessWords(McMachineFreshness f, {DateTime? now}) {
  final at = f.heardAt;
  final d = at == null ? null : (now ?? DateTime.now()).difference(at);
  final age = d == null ? null : (d.isNegative ? Duration.zero : d);
  if (age == null) return '${f.name} unreachable';
  final ago = mcAge(age);
  return '${f.name} unreachable - last heard ${ago == 'just now' ? ago : '$ago ago'}';
}

/// #708 - on Now: one chip per machine that did not answer, saying when it was last heard. Nothing when
/// every machine answered; an old read of the whole home is the stale banner's to say (#793, mc_freshness.dart).
/// Amber, like the stale banner (Fault Red is the status vocabulary's alone); the tooltip says its cards and
/// rows may be missing.
class McFreshnessChips extends StatelessWidget {
  const McFreshnessChips({super.key, required this.machines, this.now});
  final List<McMachineFreshness> machines;
  final DateTime? now;

  @override
  Widget build(BuildContext context) {
    if (machines.isEmpty) return const SizedBox.shrink();
    final small = Theme.of(context).textTheme.labelMedium;
    return Padding(
      padding: const EdgeInsets.only(bottom: 8),
      child: Wrap(
        key: const ValueKey('mc-freshness-chips'),
        spacing: 6,
        runSpacing: 4,
        children: [
          for (final m in machines)
            Tooltip(
              message: '${m.name} did not answer: its cards and work may be missing',
              child: Chip(
                key: ValueKey('mc-freshness-${m.name}'),
                visualDensity: VisualDensity.compact,
                avatar: const Icon(Icons.cloud_off, size: 14, color: AppColors.caution),
                label: Text(mcFreshnessWords(m, now: now), style: small),
              ),
            ),
        ],
      ),
    );
  }
}

/// "Not running (N)": the work nobody runs, folded, grouped by line, in the server's order. A line's
/// name opens its page; an item has Start work.
class McNotRunning extends StatefulWidget {
  const McNotRunning(
      {super.key, required this.groups, required this.onOpenLine, required this.onStartWork, this.now, this.forceOpen = false});
  final List<McIdleGroup> groups;

  /// #589 - shown open whatever the person folded (a search on the home that kept some of it).
  final bool forceOpen;
  final void Function(String lineId) onOpenLine;
  final void Function(McIdleItem item, String? projectId) onStartWork;
  final DateTime? now;

  @override
  State<McNotRunning> createState() => _McNotRunningState();
}

class _McNotRunningState extends State<McNotRunning> {
  bool _open = false;

  @override
  Widget build(BuildContext context) {
    final total = widget.groups.fold<int>(0, (n, g) => n + g.items.length);
    if (total == 0) return const SizedBox.shrink();
    final theme = Theme.of(context);
    final muted = theme.textTheme.bodySmall?.copyWith(color: AppColors.onSurfaceVariant);
    return Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
      Align(
        alignment: Alignment.centerLeft,
        child: TextButton.icon(
          key: const ValueKey('mc-idle-toggle'),
          onPressed: widget.forceOpen ? null : () => setState(() => _open = !_open),
          icon: Icon(_open || widget.forceOpen ? Icons.expand_less : Icons.expand_more),
          label: Text('Not running ($total)'),
        ),
      ),
      if (_open || widget.forceOpen)
        for (final g in widget.groups)
          Padding(
            key: ValueKey('mc-idle-group-${g.line?.id ?? 'none'}'),
            padding: const EdgeInsets.only(bottom: 10),
            child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
              InkWell(
                key: ValueKey('mc-idle-line-${g.line?.id ?? 'none'}'),
                onTap: g.line == null ? null : () => widget.onOpenLine(g.line!.id),
                child: Padding(
                  padding: const EdgeInsets.symmetric(vertical: 4),
                  child: Row(children: [
                    Expanded(
                      child: Text(g.line?.name ?? 'On no line',
                          style: theme.textTheme.titleSmall?.copyWith(fontWeight: FontWeight.w600), overflow: TextOverflow.ellipsis),
                    ),
                    if (g.line?.project != null) Text(g.line!.project!, style: muted),
                    if (g.line != null) const Icon(Icons.chevron_right, size: 18, color: AppColors.onSurfaceVariant),
                  ]),
                ),
              ),
              for (final i in g.items) _item(context, g, i),
            ]),
          ),
    ]);
  }

  Widget _item(BuildContext context, McIdleGroup g, McIdleItem i) {
    final theme = Theme.of(context);
    final muted = theme.textTheme.bodySmall?.copyWith(color: AppColors.onSurfaceVariant);
    final state = i.stateLabel;
    return Card(
      key: ValueKey('mc-idle-item-${i.key}'),
      margin: const EdgeInsets.only(bottom: 6),
      child: Padding(
        padding: const EdgeInsets.fromLTRB(12, 6, 4, 6),
        child: Row(children: [
          Expanded(
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Text('${i.refLabel}${i.title == null ? '' : '  ${i.title}'}', maxLines: 2, overflow: TextOverflow.ellipsis),
              const SizedBox(height: 2),
              Wrap(spacing: 6, runSpacing: 2, crossAxisAlignment: WrapCrossAlignment.center, children: [
                McTag(mcIdleClassLabel(i.cls), key: ValueKey('mc-idle-cls-${i.key}'), muted: true),
                if (state != null) Text(state, style: muted),
                if (i.updatedAt != null) Text(relativeTime(i.updatedAt!.millisecondsSinceEpoch, now: widget.now), style: muted),
              ]),
            ]),
          ),
          // A session-local item (`<key>@<session id>`, lib/mc-subjects.js subjectKeyOf) names nothing
          // the tracker knows: Start work has nothing to bind to.
          if (!i.key.contains('@'))
            TextButton(
              key: ValueKey('mc-idle-start-${i.key}'),
              onPressed: () => widget.onStartWork(i, g.line?.project),
              child: const Text('Start work'),
            ),
        ]),
      ),
    );
  }
}
