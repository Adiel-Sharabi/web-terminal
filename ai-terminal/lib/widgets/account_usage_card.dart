// #1034 - one Claude account's week on the Resources tab: how much is used, when it resets, where
// the chosen pace leads, and the pace that would use exactly all of it. Every rule is the
// server's (lib/account-usage.js); this puts it in words.
import 'package:flutter/material.dart';

import '../api/resource_models.dart';
import '../theme/app_theme.dart';
import 'format_utils.dart';
import 'ring_gauge.dart';
import 'usage_week_chart.dart';

/// The paces a person can pick; 0 is the whole week so far.
const List<int> kPaceChoices = [1, 2, 3, 6, 24, 0];
const int kPaceDefault = 24;

String paceLabel(int hours) => hours == 0 ? 'Week so far' : '$hours h';
String paceWords(int hours) => hours == 0 ? 'this week so far' : hours == 1 ? 'the last hour' : 'the last $hours hours';

/// `0.6%`, `4%`: one decimal, dropped when it is zero.
String usagePct(double v) {
  final r = (v * 10).round() / 10;
  return r == r.roundToDouble() ? '${r.round()}%' : '$r%';
}

/// The pace over [hours], or the whole week's while the readings do not reach back that far.
UsagePace? paceShown(AccountUsage a, int hours) {
  final p = a.pace(hours);
  return p?.verdict != null ? p : a.pace(0) ?? p;
}

/// What a pace leads to, in one sentence.
String forecastWords(AccountUsage a, UsagePace? p, int now) {
  final used = a.used, reset = a.reset;
  if (used == null || reset == null) return 'No reading yet.';
  if (used >= 100) return 'All used. It resets in ${spanText(reset - now)}.';
  if (p == null || p.verdict == null || p.atReset == null) return 'Not enough readings yet for this pace.';
  return switch (p.verdict!) {
    PaceVerdict.out when p.emptyAt != null =>
      'Runs out ${dayTime(p.emptyAt!)}, ${spanText(reset - p.emptyAt!)} before the reset.',
    PaceVerdict.out => 'Runs out before the reset.',
    PaceVerdict.even => 'Lasts to the reset, with about ${(100 - p.atReset!).round()}% left.',
    PaceVerdict.spare =>
      'Reaches ${p.atReset!.round()}% by the reset: about ${(100 - p.atReset!).round()}% would go unused.',
  };
}

/// How to change the pace so the week is used exactly up.
String? paceAdvice(AccountUsage a, UsagePace? p, int now) {
  final need = a.needPerHour, pace = p?.perHour, reset = a.reset;
  if (need == null || reset == null || (a.used ?? 0) >= 100) return null;
  final left = (reset - now) / 3600000;
  if (left < 1) return null; // too late to steer
  final (per, unit) = left < 24 ? (1, 'an hour') : (24, 'a day');
  final exact = 'To use it all by the reset: ${usagePct(need * per)} $unit.';
  if (pace == null) return exact;
  if (pace <= 0) return '$exact Now: nothing used.';
  final ratio = pace / need;
  final how = ratio > 1.05
      ? '${ratio.toStringAsFixed(1)} times too fast'
      : ratio < 0.95
          ? 'room for ${(need / pace).toStringAsFixed(1)} times more'
          : 'just right';
  return '$exact Now: ${usagePct(pace * per)} $unit, $how.';
}

/// The card of an account that has a reading (its used and reset are known).
class AccountUsageCard extends StatefulWidget {
  const AccountUsageCard({
    super.key,
    required this.usage,
    required this.hours,
    required this.now,
    this.recommended = false,
    this.openPaces = false,
  });

  final AccountUsage usage;

  /// The chosen pace ([kPaceChoices]).
  final int hours;
  final int now;

  /// New work should go to this account.
  final bool recommended;

  /// The list of every pace starts open (there is room for it).
  final bool openPaces;

  @override
  State<AccountUsageCard> createState() => _AccountUsageCardState();
}

class _AccountUsageCardState extends State<AccountUsageCard> {
  bool? _open;

  @override
  Widget build(BuildContext context) {
    final a = widget.usage;
    final text = Theme.of(context).textTheme;
    final muted = text.bodySmall?.copyWith(color: AppColors.onSurfaceVariant);
    final p = paceShown(a, widget.hours);
    final fallback = p != null && p.verdict != null && p.week && widget.hours != 0;
    final out = (a.used ?? 0) >= 100 || p?.verdict == PaceVerdict.out;
    final advice = paceAdvice(a, p, widget.now);
    final open = _open ?? widget.openPaces;
    final gone = a.start == null ? 0.0 : ((widget.now - a.start!) / (a.reset! - a.start!)).clamp(0.0, 1.0);
    return Card(
      margin: EdgeInsets.zero,
      child: Padding(
        padding: const EdgeInsets.all(12),
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Row(children: [
            RingGauge(
                value: a.used! / 100,
                mark: gone,
                color: out ? AppColors.caution : null,
                size: 84,
                stroke: 10,
                style: text.headlineSmall),
            const SizedBox(width: 14),
            Expanded(
              child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                Text(a.account ?? 'An account no machine could name', maxLines: 1, overflow: TextOverflow.ellipsis, style: text.titleMedium),
                Text('${a.used!.round()}% used · ${(gone * 100).round()}% of the week gone (the mark)', style: text.bodySmall),
                Text('Resets in ${spanText(a.reset! - widget.now)}, ${dayTime(a.reset!)}', style: muted),
                Text(a.on.isEmpty ? 'In use on no machine' : 'On ${a.on.join(', ')}', style: muted),
              ]),
            ),
          ]),
          ...[
            const SizedBox(height: 8),
            Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Icon(out ? Icons.warning_amber_rounded : Icons.trending_up,
                  size: 18, color: out ? AppColors.caution : AppColors.onSurfaceVariant),
              const SizedBox(width: 6),
              Expanded(
                child: Text(forecastWords(a, p, widget.now),
                    key: ValueKey('usage-forecast-${a.key}'),
                    style: text.bodyMedium?.copyWith(fontWeight: FontWeight.w600)),
              ),
            ]),
            if (a.assumed)
              Text('Nothing has reported since its week began: these are assumed.', style: muted)
            else if (p != null && p.rough && p.gained != null)
              Text('A rough guess: only ${usagePct(p.gained!)} was used in ${paceWords(p.week ? 0 : p.hours)}.', style: muted),
            if (fallback)
              Text('No readings yet for ${paceWords(widget.hours)}: this is the pace of the week so far.', style: muted),
            if (advice != null) ...[
              const SizedBox(height: 2),
              Text(advice, style: muted),
            ],
            if (widget.recommended) ...[
              const SizedBox(height: 6),
              Row(children: [
                const Icon(Icons.star_rounded, size: 18, color: AppColors.favorite),
                const SizedBox(width: 6),
                Expanded(child: Text('Put new work on this account', style: text.bodyMedium)),
              ]),
            ],
            const SizedBox(height: 10),
            UsageWeekChart(usage: a, pace: p, now: widget.now),
            if (a.paces.isNotEmpty)
              TextButton.icon(
                key: ValueKey('usage-paces-${a.key}'),
                onPressed: () => setState(() => _open = !open),
                icon: Icon(open ? Icons.expand_less : Icons.expand_more),
                label: Text(open ? 'Hide the paces' : 'Compare every pace'),
              ),
            if (open && a.paces.isNotEmpty) _paces(a, text, muted),
            if (a.lastWeek != null || a.readAt != null)
              Padding(
                padding: const EdgeInsets.only(top: 4),
                child: Text(
                    [
                      if (a.lastWeek != null) 'Last week ended at ${a.lastWeek!.round()}%',
                      if (a.readAt != null)
                        'read ${relativeTime(a.readAt, now: DateTime.fromMillisecondsSinceEpoch(widget.now))}',
                    ].join(' · '),
                    style: muted),
              ),
          ],
        ]),
      ),
    );
  }

  Widget _paces(AccountUsage a, TextTheme text, TextStyle? muted) => Table(
        columnWidths: const {0: IntrinsicColumnWidth(), 1: IntrinsicColumnWidth(), 2: FlexColumnWidth()},
        children: [
          TableRow(children: [
            for (final h in const ['Pace of', 'Used', 'Then']) _cell(Text(h, style: muted)),
          ]),
          for (final h in kPaceChoices)
            if (a.pace(h) case final UsagePace p)
              TableRow(children: [
                _cell(Text(paceLabel(h), style: text.bodySmall)),
                _cell(Text(p.gained == null ? '—' : usagePct(p.gained!), style: text.bodySmall)),
                _cell(Text(
                    switch (p.verdict) {
                      null => 'not enough readings',
                      PaceVerdict.out => p.emptyAt == null ? 'runs out' : 'runs out ${dayTime(p.emptyAt!)}',
                      _ => '${p.atReset!.round()}% at the reset',
                    },
                    style: text.bodySmall?.copyWith(color: p.verdict == PaceVerdict.out ? AppColors.caution : null))),
              ]),
        ],
      );

  static Widget _cell(Widget child) => Padding(padding: const EdgeInsets.fromLTRB(0, 3, 16, 3), child: child);
}
