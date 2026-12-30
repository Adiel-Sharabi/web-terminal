// #1034 - one account's week as a picture: what was used up to now, the forecast at the chosen pace
// dashed after it, and how it ends, written on the graph - an amber line where it runs out and the
// time without it shaded, or the part that goes unused. A hairline of even use to compare with.
// Touch or hover reads any moment.
import 'dart:math' as math;

import 'package:flutter/material.dart';

import '../api/resource_models.dart';
import '../theme/app_theme.dart';
import 'format_utils.dart';

const double _right = 8;

TextPainter _label(String s, TextStyle style, TextScaler scaler) =>
    TextPainter(text: TextSpan(text: s, style: style), textDirection: TextDirection.ltr, textScaler: scaler)..layout();

/// Room for the labels, as big as the person's text.
({double left, double top, double bottom}) _gutters(TextStyle style, TextScaler scaler) {
  final widest = _label('100%', style, scaler);
  return (left: widest.width + 6, top: widest.height + 6, bottom: widest.height + 6);
}

/// Percent used at [t]: read off the line up to [now], off the forecast after it. Null where
/// nothing is known.
double? usageAt(AccountUsage a, UsagePace? pace, int now, int t) {
  final used = a.used, start = a.start, reset = a.reset;
  if (used == null || start == null || reset == null || t < start || t > reset) return null;
  if (t >= now) {
    final perHour = pace?.perHour;
    if (perHour == null) return t == now ? used : null;
    return math.min(100, used + perHour * (t - now) / 3600000);
  }
  final pts = usageLine(a, now);
  for (var i = 1; i < pts.length; i++) {
    if (t <= pts[i].at && t >= pts[i - 1].at) {
      final p = pts[i - 1], q = pts[i];
      return q.at == p.at ? q.pct : p.pct + (q.pct - p.pct) * (t - p.at) / (q.at - p.at);
    }
  }
  return null;
}

/// The line drawn: from the week's start when its beginning was seen, through each rise, to now.
List<({int at, double pct})> usageLine(AccountUsage a, int now) => [
      if (a.start != null && (a.series.isEmpty || a.series.first.pct <= 1)) (at: a.start!, pct: 0),
      ...a.series,
      if (a.used != null) (at: math.max(now, a.series.isEmpty ? now : a.series.last.at), pct: a.used!),
    ];

class UsageWeekChart extends StatefulWidget {
  const UsageWeekChart({super.key, required this.usage, required this.pace, required this.now, this.height = 230});

  final AccountUsage usage;
  final UsagePace? pace;
  final int now;
  final double height;

  @override
  State<UsageWeekChart> createState() => _UsageWeekChartState();
}

class _UsageWeekChartState extends State<UsageWeekChart> {
  final _box = GlobalKey();
  int? _at;

  TextStyle get _style => Theme.of(context).textTheme.labelSmall!.copyWith(color: AppColors.onSurfaceVariant);

  void _read(Offset local) {
    final width = (_box.currentContext?.findRenderObject() as RenderBox?)?.size.width;
    final start = widget.usage.start, reset = widget.usage.reset;
    if (width == null || start == null || reset == null) return;
    final left = _gutters(_style, MediaQuery.textScalerOf(context)).left;
    final f = ((local.dx - left) / (width - left - _right)).clamp(0.0, 1.0);
    setState(() => _at = start + ((reset - start) * f).round());
  }

  void _clear() => setState(() => _at = null);

  @override
  Widget build(BuildContext context) {
    final u = widget.usage;
    final style = _style;
    final at = _at;
    final pct = at == null ? null : usageAt(u, widget.pace, widget.now, at);
    final read = at == null
        ? 'Used this week. Touch the graph to read a moment.'
        : '${dayTime(at)}: ${pct == null ? 'not known' : '${pct.round()}%'}${pct != null && at > widget.now ? ' forecast' : ''}';
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      Text(read, key: const ValueKey('usage-chart-read'), maxLines: 1, overflow: TextOverflow.ellipsis, style: style),
      const SizedBox(height: 4),
      MouseRegion(
        onHover: (e) => _read(e.localPosition),
        onExit: (_) => _clear(),
        child: GestureDetector(
          behavior: HitTestBehavior.opaque,
          onTapDown: (d) => _read(d.localPosition),
          onHorizontalDragStart: (d) => _read(d.localPosition),
          onHorizontalDragUpdate: (d) => _read(d.localPosition),
          child: Semantics(
            label: 'Graph of the week: ${u.used?.round() ?? 0}% used so far',
            child: SizedBox(
              key: _box,
              height: widget.height,
              width: double.infinity,
              child: CustomPaint(
                painter: _WeekPainter(
                    usage: u, pace: widget.pace, now: widget.now, at: at, label: style, scaler: MediaQuery.textScalerOf(context)),
              ),
            ),
          ),
        ),
      ),
    ]);
  }
}

class _WeekPainter extends CustomPainter {
  _WeekPainter({required this.usage, required this.pace, required this.now, required this.at, required this.label, required this.scaler});
  final AccountUsage usage;
  final UsagePace? pace;
  final int now;
  final int? at;
  final TextStyle label;
  final TextScaler scaler;

  TextPainter _text(String s) => _label(s, label, scaler);

  /// Words on the graph, on a plate of the card's colour so no line runs through them.
  void _say(Canvas canvas, Rect plot, String s, Offset topRight, {Color? color}) {
    final t = _label(s, label.copyWith(color: color ?? AppColors.onSurface, fontWeight: FontWeight.w600), scaler);
    final double left = (topRight.dx - t.width).clamp(plot.left + 2, math.max(plot.left + 2, plot.right - t.width - 2));
    final at = Offset(left, topRight.dy.clamp(plot.top, math.max(plot.top, plot.bottom - t.height)));
    canvas.drawRRect(RRect.fromRectAndRadius((at & t.size).inflate(2), const Radius.circular(3)), Paint()..color = AppColors.surface.withValues(alpha: .85));
    t.paint(canvas, at);
  }

  @override
  void paint(Canvas canvas, Size size) {
    final start = usage.start, reset = usage.reset, used = usage.used;
    if (start == null || reset == null || used == null) return;
    final room = _gutters(label, scaler);
    final plot = Rect.fromLTRB(room.left, room.top, size.width - _right, size.height - room.bottom);
    double x(int t) => plot.left + plot.width * ((t - start) / (reset - start)).clamp(0.0, 1.0);
    double y(double pct) => plot.bottom - plot.height * (pct / 100).clamp(0.0, 1.0);
    final hair = Paint()
      ..color = AppColors.outline
      ..strokeWidth = 1;

    for (final p in const [0.0, 50.0, 100.0]) {
      canvas.drawLine(Offset(plot.left, y(p)), Offset(plot.right, y(p)), hair);
      final t = _text('${p.round()}%');
      t.paint(canvas, Offset(plot.left - 4 - t.width, y(p) - t.height / 2));
    }
    _days(canvas, plot, start, reset, x, hair);
    canvas.drawLine(plot.topRight, plot.bottomRight, Paint()..color = AppColors.onSurfaceVariant);
    final end = _text('Reset ${dayTime(reset)}');
    end.paint(canvas, Offset(plot.right - end.width, 0));

    // Even use: where the line would be if the week were spread evenly to the reset.
    canvas.drawLine(Offset(plot.left, plot.bottom), Offset(plot.right, plot.top), hair..color = AppColors.onSurfaceDisabled);
    final even = _text('even use');
    canvas.save();
    canvas.translate(plot.left + plot.width * .62, plot.bottom - plot.height * .62);
    canvas.rotate(-math.atan2(plot.height, plot.width));
    // On the side the forecast does not run along.
    final above = (usageAt(usage, pace, now, start + ((reset - start) * .7).round()) ?? 0) <= 70;
    even.paint(canvas, Offset(0, above ? -even.height - 1 : 2));
    canvas.restore();

    // What was used.
    final pts = [for (final p in usageLine(usage, now)) Offset(x(p.at), y(p.pct))];
    final line = Path()..moveTo(pts.first.dx, pts.first.dy);
    for (final o in pts.skip(1)) {
      line.lineTo(o.dx, o.dy);
    }
    final area = Path.from(line)
      ..lineTo(pts.last.dx, plot.bottom)
      ..lineTo(pts.first.dx, plot.bottom)
      ..close();
    canvas.drawPath(area, Paint()..color = AppColors.onSurface.withValues(alpha: .1));
    canvas.drawPath(
        line,
        Paint()
          ..color = AppColors.onSurface
          ..style = PaintingStyle.stroke
          ..strokeWidth = 2
          ..strokeCap = StrokeCap.round
          ..strokeJoin = StrokeJoin.round);

    // Where the pace leads.
    final here = Offset(x(now), y(used));
    final p = pace;
    final line2 = label.fontSize == null ? 16.0 : scaler.scale(label.fontSize!) * 1.45;
    // Over the dot, or under it when there is no room above.
    final over = here.dy - line2 - 12;
    final nowY = over < plot.top ? here.dy + 12 : over;
    if (p?.atReset != null) {
      final out = p!.verdict == PaceVerdict.out;
      final color = out ? AppColors.caution : AppColors.onSurfaceVariant;
      final end = p.emptyAt != null ? Offset(x(p.emptyAt!), y(100)) : Offset(x(reset), y(p.atReset!));
      _dashed(canvas, here, end, Paint()
        ..color = color
        ..strokeWidth = 2
        ..strokeCap = StrokeCap.round);
      if (out && p.emptyAt != null && used < 100) {
        canvas.drawRect(Rect.fromLTRB(end.dx, plot.top, plot.right, plot.bottom), Paint()..color = AppColors.caution.withValues(alpha: .14));
        _dashed(canvas, Offset(end.dx, plot.top), Offset(end.dx, plot.bottom), Paint()
          ..color = color
          ..strokeWidth = 2);
        // Low in the empty corner under the forecast, or above the "Now" label where the two would meet.
        final left = end.dx - 8 - _text(dayTime(p.emptyAt!)).width * 1.1;
        final low = plot.bottom - line2 * 3 - 8;
        final y0 = left < here.dx + 10 && here.dy + 8 > low ? here.dy - line2 * 4 - 18 : low;
        _say(canvas, plot, 'Runs out', Offset(end.dx - 8, y0), color: color);
        _say(canvas, plot, dayTime(p.emptyAt!), Offset(end.dx - 8, y0 + line2), color: color);
        _say(canvas, plot, '${spanText(reset - p.emptyAt!)} without it', Offset(end.dx - 8, y0 + line2 * 2), color: color);
      } else if (!out) {
        // What would be lost at the reset: from where the forecast lands up to all of it.
        canvas.drawLine(end, Offset(plot.right, plot.top), Paint()
          ..color = AppColors.onSurfaceVariant
          ..strokeWidth = 6);
        // Said under the forecast, clear of where it runs above the words; over it when it runs along the bottom.
        final words = '${p.atReset!.round()}% at the reset';
        final far = math.max(here.dx, plot.right - 16 - _text(words).width * 1.1);
        final under = end.dx - here.dx < 1 ? end.dy : end.dy + (here.dy - end.dy) * (end.dx - far) / (end.dx - here.dx);
        var y0 = under + 8;
        if (y0 + line2 * 2 > plot.bottom) y0 = end.dy - line2 * 2 - 12;
        final meets = far < here.dx + 12 && y0 < nowY + line2 && nowY < y0 + line2 * 2;
        if (meets) y0 = nowY + line2 + 6;
        _say(canvas, plot, words, Offset(plot.right - 10, y0));
        final lost = (100 - p.atReset!).round();
        if (lost > 0) _say(canvas, plot, '$lost% unused', Offset(plot.right - 10, y0 + line2));
      }
      _dot(canvas, end, color);
    }
    _dot(canvas, here, AppColors.onSurface);
    _say(canvas, plot, 'Now ${used.round()}%', Offset(here.dx + 6, nowY));

    final t = at;
    if (t != null) {
      final cx = x(t);
      canvas.drawLine(Offset(cx, plot.top), Offset(cx, plot.bottom), hair..color = AppColors.onSurfaceVariant);
      final pct = usageAt(usage, pace, now, t);
      if (pct != null) _dot(canvas, Offset(cx, y(pct)), AppColors.onSurface);
    }
  }

  /// A tick at each local midnight, its weekday under the day it starts, as many as fit.
  void _days(Canvas canvas, Rect plot, int start, int reset, double Function(int) x, Paint hair) {
    const names = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
    final s = DateTime.fromMillisecondsSinceEpoch(start);
    var clear = plot.left;
    for (var i = 1; i <= 8; i++) {
      final d = DateTime(s.year, s.month, s.day + i);
      final ms = d.millisecondsSinceEpoch;
      if (ms >= reset) break;
      canvas.drawLine(Offset(x(ms), plot.bottom), Offset(x(ms), plot.bottom + 4), hair);
      final t = _text(names[d.weekday - 1]);
      final left = x(ms) + 2;
      if (left < clear || left + t.width > plot.right) continue;
      t.paint(canvas, Offset(left, plot.bottom + 4));
      clear = left + t.width + 6;
    }
  }

  void _dot(Canvas canvas, Offset o, Color color) {
    canvas.drawCircle(o, 6, Paint()..color = AppColors.surface);
    canvas.drawCircle(o, 4, Paint()..color = color);
  }

  void _dashed(Canvas canvas, Offset a, Offset b, Paint paint) {
    final d = b - a;
    final n = d.distance;
    if (n <= 0) return;
    final u = d / n;
    for (var i = 0.0; i < n; i += 10) {
      canvas.drawLine(a + u * i, a + u * math.min(i + 6, n), paint);
    }
  }

  @override
  bool shouldRepaint(_WeekPainter o) =>
      o.usage != usage || o.pace != pace || o.now != now || o.at != at || o.label != label || o.scaler != scaler;
}
