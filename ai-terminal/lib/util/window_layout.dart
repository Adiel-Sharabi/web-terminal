// #1025 - the ONE owner of "does this window show the session list beside the
// session". A touch device (a phone, a foldable, a tablet) is judged by its
// WINDOW, so an unfolded Fold splits and a split-screen half does not; the
// keyboard takes height from the view insets, never from the window, so typing
// cannot flip the layout. The desktop keeps its older rule. Pure: every reader
// asks here.
import 'dart:math' as math;
import 'dart:ui' show DisplayFeature, DisplayFeatureState, DisplayFeatureType;

import 'package:flutter/foundation.dart' show TargetPlatform;
import 'package:flutter/painting.dart';

/// The desktop splits from this width of the space it is given.
const double kDesktopSplitWidth = 900;

/// A touch window splits from the medium width class up.
const double kMediumWidth = 600;

/// ... and only when it is this high: a phone on its side is wide, not roomy.
const double kMinSplitHeight = 480;

/// What a touch split leaves the session at the least.
const double kMinSessionWidth = 360;

/// The list rail: its width until the person drags it, and the drag bounds.
const double kRailDefaultWidth = 340;
const double kRailMinWidth = 240;
const double kRailMaxWidth = 560;

/// The divider between the rail and the session.
const double kRailHandleWidth = 8;

/// #1027 - the least width of a question card that stands two option previews side
/// by side: the medium class, which leaves each column about 270.
const double kCompareMinWidth = kMediumWidth;

/// Whether a question card [width] wide, in [window], shows two option previews
/// side by side. The height is the WINDOW's, so a soft keyboard never flips it.
bool comparesPreviews({required Size window, required double width}) =>
    width >= kCompareMinWidth && window.height >= kMinSplitHeight;

bool isTouchPlatform(TargetPlatform platform) =>
    platform == TargetPlatform.android || platform == TargetPlatform.iOS;

/// Whether the list and the session show side by side. [window] is the whole
/// window, [width] the space this place is given (a side rail may take some).
bool splitsListAndSession({required Size window, required double width, required TargetPlatform platform}) =>
    isTouchPlatform(platform)
        ? window.width >= kMediumWidth && window.height >= kMinSplitHeight && width >= kMediumWidth
        : width >= kDesktopSplitWidth;

/// #1028 - whether Mission Control's Now shows its card list beside the selected card: the touch split
/// only, so the desktop's Now is as it was.
bool splitsNow({required Size window, required double width, required TargetPlatform platform}) =>
    isTouchPlatform(platform) && splitsListAndSession(window: window, width: width, platform: platform);

/// The rail's width for a [wanted] one (saved, or dragged). On touch it leaves
/// the session [kMinSessionWidth]; a half-open [crease] (its x measured from the
/// rail's left edge) takes the divider. The caller shows this and keeps [wanted]:
/// a width narrowed by a small screen is not what the person chose.
double railWidthFor(double wanted, {required double width, required TargetPlatform platform, Rect? crease}) {
  final rail = wanted.clamp(kRailMinWidth, kRailMaxWidth).toDouble();
  if (!isTouchPlatform(platform)) return rail;
  if (crease != null) {
    return math.max(kRailMinWidth, crease.center.dx - kRailHandleWidth / 2);
  }
  return math.max(kRailMinWidth, math.min(rail, width - kRailHandleWidth - kMinSessionWidth));
}

/// The vertical fold or hinge of a HALF-OPEN device, in window coordinates; null
/// otherwise. A flat open screen has a crease too, and nothing moves for it.
Rect? halfOpenCrease(Iterable<DisplayFeature> features) {
  for (final f in features) {
    final folding = f.type == DisplayFeatureType.fold || f.type == DisplayFeatureType.hinge;
    if (folding && f.state == DisplayFeatureState.postureHalfOpened && f.bounds.height > f.bounds.width) {
      return f.bounds;
    }
  }
  return null;
}
