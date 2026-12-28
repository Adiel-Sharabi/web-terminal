// #961 - slivers that change height without moving what is under them, so nothing slips under the
// person's finger. The scroll offset is corrected in the same layout ([SliverGeometry.scrollOffsetCorrection]),
// so no frame is ever painted with the list moved.

import 'dart:math' as math;

import 'package:flutter/rendering.dart';
import 'package:flutter/widgets.dart';

/// A box in a [CustomScrollView] whose change of height does not move the slivers below it.
///
/// Default: only while the box is wholly above the view (a card scrolled past that opens again); in view,
/// it grows and shrinks as any box does.
///
/// [SteadySliver.always]: in view too. What it grows by is scrolled away above; what it shrinks by is
/// scrolled back, and the part that cannot be (the list is at its top) stays blank until [resetOn] changes.
/// End the list with a [SteadySlackSliver], or a short list has no room to scroll what it grew by.
class SteadySliver extends SingleChildRenderObjectWidget {
  const SteadySliver({super.key, required Widget super.child})
      : always = false,
        resetOn = null;

  const SteadySliver.always({super.key, required this.resetOn, required Widget super.child}) : always = true;

  final bool always;

  /// A new value (the person asked for a change) drops the blank kept and what is scrolled away of it. A new
  /// width does too.
  final Object? resetOn;

  @override
  RenderSteadySliver createRenderObject(BuildContext context) => RenderSteadySliver(always: always, resetOn: resetOn);

  @override
  void updateRenderObject(BuildContext context, RenderSteadySliver renderObject) => renderObject
    ..always = always
    ..resetOn = resetOn;
}

class RenderSteadySliver extends RenderSliverSingleBoxAdapter {
  RenderSteadySliver({required this._always, this._resetOn});

  bool _always;
  set always(bool v) {
    if (v == _always) return;
    _always = v;
    markNeedsLayout();
  }

  Object? _resetOn;
  set resetOn(Object? v) {
    if (v == _resetOn) return;
    _resetOn = v;
    _reset = true;
    markNeedsLayout();
  }

  bool _reset = false;
  double? _width;

  /// The child's height at the last layout; null: none yet.
  double? _childExtent;

  /// The height taken in the list: the child's, and the blank it could not give back.
  double _extent = 0;

  /// The offset of the whole list, read from where this sliver sits in it.
  double get _listOffset {
    final c = constraints;
    if (c.scrollOffset > 0) return c.precedingScrollExtent + c.scrollOffset;
    return math.max(0, c.precedingScrollExtent - (c.viewportMainAxisExtent - c.remainingPaintExtent));
  }

  @override
  void performLayout() {
    final c = constraints;
    child!.layout(c.asBoxConstraints(), parentUsesSize: true);
    final now = child!.size.height;
    final was = _childExtent;
    final reset = _always && (_reset || _width != c.crossAxisExtent);
    _childExtent = now;
    _width = c.crossAxisExtent;
    _reset = false;
    if (was == null) {
      _extent = now;
    } else if (reset) {
      final by = math.max(math.min(0.0, now - _extent), -_listOffset);
      _extent = now;
      if (by != 0) {
        geometry = SliverGeometry(scrollOffsetCorrection: by);
        return;
      }
    } else if (now != was) {
      final above = c.scrollOffset > 0 && c.scrollOffset >= _extent;
      var by = now - _extent;
      if (_always && !above) by = math.max(by, -_listOffset);
      if (_always || above) {
        _extent += by;
        if (by != 0) {
          geometry = SliverGeometry(scrollOffsetCorrection: by);
          return;
        }
      } else {
        _extent = now;
      }
    }
    final painted = calculatePaintOffset(c, from: 0, to: _extent);
    geometry = SliverGeometry(
      scrollExtent: _extent,
      paintExtent: painted,
      cacheExtent: calculateCacheOffset(c, from: 0, to: _extent),
      maxPaintExtent: _extent,
      hitTestExtent: painted,
      hasVisualOverflow: _extent > c.remainingPaintExtent || c.scrollOffset > 0,
    );
    setChildParentData(child!, c, geometry!);
  }
}

/// The end of a list that holds [SteadySliver.always]: as much blank as keeps the current offset in range
/// (none while the list fills the view), so a correction is never clamped away. Scrolling up uses it up.
/// Half the content (or half a view of it) always stays in sight, and there is none at a new [resetOn] (what the list holds was replaced): a list
/// that became much shorter must not leave the person on an empty page.
/// Needs clamping physics: a bounce past the end would be taken for the offset to keep.
class SteadySlackSliver extends LeafRenderObjectWidget {
  const SteadySlackSliver({super.key, required this.resetOn});

  final Object? resetOn;

  @override
  RenderSteadySlackSliver createRenderObject(BuildContext context) => RenderSteadySlackSliver(resetOn);

  @override
  void updateRenderObject(BuildContext context, RenderSteadySlackSliver renderObject) => renderObject.resetOn = resetOn;
}

class RenderSteadySlackSliver extends RenderSliver {
  RenderSteadySlackSliver(this._resetOn);

  Object? _resetOn;
  bool _reset = false;
  set resetOn(Object? v) {
    if (v == _resetOn) return;
    _resetOn = v;
    _reset = true;
    markNeedsLayout();
  }

  @override
  void performLayout() {
    final c = constraints;
    final seen = math.min(c.viewportMainAxisExtent, c.precedingScrollExtent) / 2;
    final extent = _reset ? 0.0 : math.min(c.remainingPaintExtent, c.viewportMainAxisExtent - seen);
    _reset = false;
    geometry = SliverGeometry(scrollExtent: extent, paintExtent: extent, maxPaintExtent: extent);
  }
}
