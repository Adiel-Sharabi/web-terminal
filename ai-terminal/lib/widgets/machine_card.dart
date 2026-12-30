// #331, redesigned for #1034 - one machine: what its sessions do, and how much room it has.
// Colours follow the SERVER's `level` on each reading; this widget holds no thresholds. A bar in
// a warning colour always has its word beside it.
import 'package:flutter/material.dart';

import '../api/models.dart';
import '../theme/app_theme.dart';
import '../util/machine_sessions.dart';
import 'format_utils.dart' show formatBytesShort;
import 'ring_gauge.dart';
import 'server_badge.dart';

String machineSize(int? bytes) {
  if (bytes == null || bytes < 0) return '—';
  const gb = 1024 * 1024 * 1024;
  if (bytes >= 1024 * gb) return '${(bytes / (1024 * gb)).toStringAsFixed(1)} TB';
  return bytes >= 10 * gb ? '${(bytes / gb).round()} GB' : '${(bytes / gb).toStringAsFixed(1)} GB';
}

String machineUptime(int? sec) {
  if (sec == null || sec < 0) return '';
  final d = sec ~/ 86400, h = (sec % 86400) ~/ 3600;
  return d > 0 ? 'up ${d}d ${h}h' : 'up ${h}h ${(sec % 3600) ~/ 60}m';
}

/// The colour of a server `level` on a machine's reading; null for a normal one. Always beside its word.
Color? machineLevelColor(String? level) => switch (level) { 'hot' => AppColors.error, 'warn' => AppColors.caution, _ => null };

/// The word that goes with it: `low`, `very low`; null for a normal reading.
String? machineLevelWord(String? level, String word) => switch (level) { 'hot' => 'very $word', 'warn' => word, _ => null };

String machineFree(MachineFree? f) =>
    f == null ? '—' : '${machineSize(f.freeBytes)} free of ${machineSize(f.totalBytes)}';

/// How full it is, 0..1; null when unknown.
double? machineUsed(MachineFree? f) {
  final free = f?.freeBytes, total = f?.totalBytes;
  return free == null || total == null || total <= 0 ? null : (1 - free / total).clamp(0.0, 1.0);
}

String _drive(MachineFree d) => 'Disk ${(d.root ?? '').replaceAll(':', '')}';

/// Whether a machine can take work: its worst reading in words, or that it has room.
({IconData icon, Color? color, String word}) machineState(MachineCard m) {
  final p = m.profile;
  if (m.note != null || p == null) return (icon: Icons.cloud_off_outlined, color: null, word: m.note ?? 'reading…');
  final readings = [
    (p.memory?.level, 'Memory', 'low'),
    (p.sessions?.level, 'Sessions', 'full'),
    (p.cpuLevel, 'Processor', 'busy'),
    (p.commit?.level, 'Virtual memory', 'low'),
    for (final d in p.disks ?? const <MachineFree>[]) (d.level, _drive(d), 'low'),
  ];
  for (final level in const ['hot', 'warn']) {
    for (final (l, what, word) in readings) {
      if (l == level) {
        return (
          icon: level == 'hot' ? Icons.error_outline : Icons.warning_amber_rounded,
          color: machineLevelColor(level),
          word: '$what ${machineLevelWord(level, word)}'
        );
      }
    }
  }
  // A reading that is missing is not a good one.
  if (p.memory?.level == null || p.commit?.level == null || p.disks == null) {
    return (icon: Icons.help_outline, color: null, word: 'Not everything could be read');
  }
  return (icon: Icons.check_circle_outline, color: null, word: 'Has room');
}

class MachineCard extends StatelessWidget {
  const MachineCard({
    super.key,
    required this.name,
    this.color,
    this.note,
    this.profile,
    this.onAccount,
    this.sessions,
    this.account,
    this.version,
    this.outdated = false,
    this.sharePct,
  });

  final String name;
  final Color? color;

  /// Shown instead of readings (offline, too old, reading…), or null.
  final String? note;
  final MachineProfile? profile;

  /// Opens this machine's "Switch account" sheet (#389); null hides the button.
  final VoidCallback? onAccount;

  /// What its sessions do; null falls back to the server's own counts.
  final MachineSessions? sessions;

  /// The Claude account it is signed in to.
  final String? account;
  final String? version;

  /// Another machine runs a newer server.
  final bool outdated;

  /// Its part of the fleet's tokens in the last 7 days.
  final double? sharePct;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final small = theme.textTheme.bodySmall;
    final muted = small?.copyWith(color: AppColors.onSurfaceVariant);
    final p = profile;
    final dark = note != null || p == null;
    final up = machineUptime(p?.uptimeSec);
    final about = [?account, if (up.isNotEmpty) up];
    return Card(
      margin: EdgeInsets.zero,
      child: Padding(
        padding: const EdgeInsets.fromLTRB(12, 8, 12, 12),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            ConstrainedBox(
              constraints: const BoxConstraints(minHeight: 40),
              child: Row(children: [
                ServerSwatch(color: color, size: 10),
                Expanded(
                  child: Column(crossAxisAlignment: CrossAxisAlignment.start, mainAxisSize: MainAxisSize.min, children: [
                    Text(name, maxLines: 1, overflow: TextOverflow.ellipsis, style: theme.textTheme.titleMedium),
                    if (about.isNotEmpty)
                      Text(about.join(' · '), maxLines: 1, overflow: TextOverflow.ellipsis, style: muted),
                  ]),
                ),
                if (onAccount != null)
                  IconButton(
                    key: ValueKey('machine-account-$name'),
                    icon: const Icon(Icons.manage_accounts_outlined, size: 20),
                    tooltip: 'Claude account',
                    onPressed: onAccount,
                  ),
              ]),
            ),
            const SizedBox(height: 8),
            if (dark)
              Text(note ?? 'reading…', style: muted)
            else ...[
              SessionsBar(sessions: sessions, server: p.sessions, max: p.sessions?.max ?? 0),
              const SizedBox(height: 12),
              ..._gauges(context, p),
              ..._foot(muted),
            ],
          ],
        ),
      ),
    );
  }

  /// Four gauges a row, two with large text: rows of equal cells, never a LayoutBuilder (the cards of a row share one height).
  static List<Widget> _gauges(BuildContext context, MachineProfile p) {
    final cells = [
      _Gauge(label: 'Memory', used: machineUsed(p.memory), value: '${machineSize(p.memory?.freeBytes)} free', full: machineFree(p.memory), level: p.memory?.level),
      _Gauge(
          label: 'Processor',
          used: p.cpuPct == null ? null : p.cpuPct! / 100,
          value: p.cores == null ? '' : '${p.cores} cores',
          level: p.cpuLevel,
          word: 'busy'),
      _Gauge(label: 'Virtual', used: machineUsed(p.commit), value: '${machineSize(p.commit?.freeBytes)} free', full: 'Virtual memory: ${machineFree(p.commit)}', level: p.commit?.level),
      if (p.disks == null || p.disks!.isEmpty)
        const _Gauge(label: 'Disk', used: null, value: '')
      else
        for (final d in p.disks!)
          _Gauge(label: _drive(d), used: machineUsed(d), value: '${machineSize(d.freeBytes)} free', full: machineFree(d), level: d.level),
    ];
    final per = MediaQuery.textScalerOf(context).scale(10) > 12.5 ? 2 : 4;
    return [
      for (var i = 0; i < cells.length; i += per)
        Padding(
          padding: EdgeInsets.only(top: i > 0 ? 10 : 0),
          child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
            for (var j = i; j < i + per; j++) Expanded(child: j < cells.length ? cells[j] : const SizedBox.shrink()),
          ]),
        ),
    ];
  }

  List<Widget> _foot(TextStyle? muted) {
    final s = sessions;
    final held = s?.asleepBytes;
    final lines = [
      if (s != null && s.asleep > 0 && (held != null || s.longAsleep > 0))
        [
          if (held != null) 'Asleep sessions hold ${formatBytesShort(held)}',
          if (s.longAsleep > 0) '${s.longAsleep} asleep for over a day',
        ].join(' · '),
      [
        if (sharePct != null) '${sharePct!.round()}% of the week\'s tokens',
        if (version != null) 'server $version',
      ].join(' · '),
    ].where((l) => l.isNotEmpty);
    return [
      if (lines.isNotEmpty || outdated) const SizedBox(height: 6),
      for (final l in lines) Text(l, style: muted),
      if (outdated) Text('Older server than the other machines', style: muted?.copyWith(color: AppColors.caution)),
    ];
  }
}

/// Sessions as one bar against the soft limit, and the same in words.
class SessionsBar extends StatelessWidget {
  const SessionsBar({super.key, required this.sessions, this.server, this.max = 0, this.label = 'Sessions', this.height = 10, this.words = true});
  final MachineSessions? sessions;

  /// The server's own counts, for when [sessions] is null, and its level.
  final ({int count, int working, int waiting, int max, String? level})? server;

  /// The soft limit; 0 when there is none to show.
  final int max;
  final String label;
  final double height;

  /// Name the parts under the bar; without it only what needs the person is said, beside the count.
  final bool words;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final small = theme.textTheme.bodySmall;
    final sv = server;
    final s = sessions ??
        (sv == null
            ? null
            : MachineSessions(
                needsYou: sv.waiting, working: sv.working, asleep: (sv.count - sv.working - sv.waiting).clamp(0, 9999)));
    if (s == null) return Text('Sessions —', style: small);
    final parts = [
      (n: s.needsYou, color: AppColors.caution, word: s.needsYou == 1 ? 'needs you' : 'need you'),
      (n: s.working, color: AppColors.signalBlue, word: 'working'),
      (n: s.asleep, color: AppColors.onSurfaceVariant, word: 'asleep'),
    ];
    final free = (max - s.total).clamp(0, 9999);
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      Row(mainAxisAlignment: MainAxisAlignment.spaceBetween, children: [
        if (words) Flexible(child: Text(label, style: small?.copyWith(color: AppColors.onSurfaceVariant))),
        Flexible(
            child: Text('${s.total}${max > 0 ? ' of $max' : ''}${switch (sv?.level) { 'hot' => ', over the limit', 'warn' => ', at the limit', _ => '' }}'
                '${!words && s.needsYou > 0 ? ' · ${s.needsYou} ${parts.first.word}' : ''}',
            maxLines: 3, overflow: TextOverflow.ellipsis, style: small?.copyWith(color: machineLevelColor(sv?.level)))),
      ]),
      const SizedBox(height: 4),
      ExcludeSemantics(
        child: ClipRRect(
          borderRadius: BorderRadius.circular(4),
          child: SizedBox(
            height: height,
            child: Row(children: [
              for (final (i, part) in [
                for (final x in parts)
                  if (x.n > 0) (n: x.n, color: x.color),
                if (free > 0 || s.total == 0) (n: free > 0 ? free : 1, color: AppColors.outline),
              ].indexed) ...[
                if (i > 0) const SizedBox(width: 2),
                Expanded(flex: part.n, child: ColoredBox(color: part.color, child: const SizedBox.expand())),
              ],
            ]),
          ),
        ),
      ),
      if (words) const SizedBox(height: 4),
      if (words) Wrap(spacing: 12, runSpacing: 2, children: [
        for (final x in parts)
          if (x.n > 0)
            Text.rich(TextSpan(children: [
              WidgetSpan(
                alignment: PlaceholderAlignment.middle,
                child: Container(
                  width: 8,
                  height: 8,
                  margin: const EdgeInsets.only(right: 4),
                  decoration: BoxDecoration(color: x.color, shape: BoxShape.circle),
                ),
              ),
              TextSpan(text: '${x.n} ${x.word}'),
            ]), style: small),
        if (s.total == 0) Text('No sessions', style: small?.copyWith(color: AppColors.onSurfaceVariant)),
      ]),
    ]);
  }
}

/// One reading: how full it is, its name, and what is free.
class _Gauge extends StatelessWidget {
  const _Gauge({required this.label, required this.used, required this.value, this.full, this.level, this.word = 'low'});
  final String label;

  /// 0..1, or null when unknown.
  final double? used;
  final String value;

  /// The whole reading, on hover or a long press.
  final String? full;
  final String? level;

  /// What a warning level means here.
  final String word;

  @override
  Widget build(BuildContext context) {
    final small = Theme.of(context).textTheme.labelSmall;
    final tint = machineLevelColor(level);
    final body = Column(children: [
      RingGauge(value: used, color: tint),
      const SizedBox(height: 4),
      Text([label, ?machineLevelWord(level, word)].join(', '), textAlign: TextAlign.center, style: small?.copyWith(color: tint)),
      if (value.isNotEmpty)
        Text(value, textAlign: TextAlign.center, style: small?.copyWith(color: tint ?? AppColors.onSurfaceVariant)),
    ]);
    return full == null ? body : Tooltip(message: full!, child: body);
  }
}
