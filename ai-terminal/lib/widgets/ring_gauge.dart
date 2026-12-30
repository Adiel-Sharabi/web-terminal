// #1034 - how full one thing is, at a glance: a ring filled clockwise from the top, with the figure
// in the middle. Neutral unless the caller gives it a warning colour (which goes beside its word).
import 'dart:math' as math;

import 'package:flutter/material.dart';

import '../theme/app_theme.dart';

class RingGauge extends StatelessWidget {
  const RingGauge({super.key, required this.value, this.color, this.mark, this.size = 52, this.stroke = 6, this.style});

  /// 0..1; null when unknown: an empty ring and a dash.
  final double? value;
  final Color? color;

  /// A tick on the ring at 0..1, to compare [value] with.
  final double? mark;
  final double size;
  final double stroke;
  final TextStyle? style;

  @override
  Widget build(BuildContext context) => SizedBox(
        width: size,
        height: size,
        child: CustomPaint(
          painter: _RingPainter(value: value, color: color ?? AppColors.onSurface, mark: mark, stroke: stroke),
          child: Padding(
            padding: EdgeInsets.all(stroke + 3),
            child: Center(
              child: FittedBox(
                fit: BoxFit.scaleDown,
                child: Text(value == null ? '—' : '${(value! * 100).round()}%',
                    style: (style ?? Theme.of(context).textTheme.labelSmall)?.copyWith(color: AppColors.onSurface)),
              ),
            ),
          ),
        ),
      );
}

class _RingPainter extends CustomPainter {
  _RingPainter({required this.value, required this.color, required this.mark, required this.stroke});
  final double? value;
  final Color color;
  final double? mark;
  final double stroke;

  @override
  void paint(Canvas canvas, Size size) {
    final c = size.center(Offset.zero);
    final r = (size.shortestSide - stroke) / 2;
    final p = Paint()
      ..style = PaintingStyle.stroke
      ..strokeWidth = stroke
      ..color = AppColors.outline;
    canvas.drawCircle(c, r, p);
    final v = value?.clamp(0.0, 1.0) ?? 0;
    if (v > 0) canvas.drawArc(Rect.fromCircle(center: c, radius: r), -math.pi / 2, v * 2 * math.pi, false, p..color = color);
    final m = mark;
    if (m == null) return;
    final a = m.clamp(0.0, 1.0) * 2 * math.pi - math.pi / 2;
    final d = Offset(math.cos(a), math.sin(a));
    Offset at(double k) => c + d * (r + k);
    canvas.drawLine(at(-stroke), at(stroke), Paint()..strokeWidth = 6..color = AppColors.surface);
    canvas.drawLine(at(-stroke), at(stroke / 2), Paint()..strokeWidth = 2..color = AppColors.onSurfaceVariant);
  }

  @override
  bool shouldRepaint(_RingPainter o) => o.value != value || o.color != color || o.mark != mark || o.stroke != stroke;
}
