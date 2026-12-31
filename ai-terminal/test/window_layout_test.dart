// #1025 - the one size rule for the list-beside-session split, and the rail's width in it.
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:ai_terminal/util/window_layout.dart';

/// The Galaxy Z Fold8 Ultra, measured, in dp.
const foldClosed = Size(360, 840);
const foldOpen = Size(752, 835);
const foldOpenTurned = Size(835, 752);
const foldClosedTurned = Size(840, 360);
const tablet = Size(1280, 800);

bool split(Size window, TargetPlatform platform, {double? width}) =>
    splitsListAndSession(window: window, width: width ?? window.width, platform: platform);

void main() {
  group('a touch device splits by its WINDOW', () {
    for (final p in [TargetPlatform.android, TargetPlatform.iOS]) {
      test('$p: the open Fold and a tablet split, the closed Fold does not', () {
        expect(split(foldOpen, p), isTrue);
        expect(split(foldOpenTurned, p), isTrue);
        expect(split(tablet, p), isTrue);
        expect(split(foldClosed, p), isFalse);
        expect(split(foldClosedTurned, p), isFalse, reason: 'wide but too low: a phone on its side');
      });
    }

    test('a narrow split-screen window on the open Fold is a phone', () {
      expect(split(const Size(372, 835), TargetPlatform.android), isFalse);
      expect(split(const Size(599, 835), TargetPlatform.android), isFalse);
      expect(split(const Size(600, 835), TargetPlatform.android), isTrue);
    });

    test('a short pop-up window is a phone', () {
      expect(split(const Size(752, 479), TargetPlatform.android), isFalse);
      expect(split(const Size(752, 480), TargetPlatform.android), isTrue);
    });
  });

  group('the desktop keeps its own rule', () {
    for (final p in [TargetPlatform.windows, TargetPlatform.linux, TargetPlatform.macOS]) {
      test('$p: 900 of the space it has, whatever the height', () {
        expect(split(const Size(899, 835), p), isFalse);
        expect(split(const Size(900, 400), p), isTrue);
        expect(split(const Size(1000, 800), p, width: 899), isFalse);
      });
    }
  });

  group('the rail leaves the session a usable width', () {
    double rail(double wanted, double width, {TargetPlatform platform = TargetPlatform.android, Rect? crease}) =>
        railWidthFor(wanted, width: width, platform: platform, crease: crease);

    test('the default width fits the open Fold', () => expect(rail(kRailDefaultWidth, 752), 340));

    test('a width saved on a desktop is cut to what leaves the session its minimum', () {
      expect(rail(560, 752), 752 - kRailHandleWidth - kMinSessionWidth);
      expect(752 - kRailHandleWidth - rail(560, 752), kMinSessionWidth);
    });

    test('never under the rail minimum', () => expect(rail(560, 600), kRailMinWidth));

    test('the stored bounds still hold', () {
      expect(rail(10, 1280), kRailMinWidth);
      expect(rail(5000, 1280), kRailMaxWidth);
    });

    test('the desktop is as it was', () {
      expect(rail(560, 900, platform: TargetPlatform.windows), 560);
    });

    test('half open: the divider sits on the crease', () {
      final w = rail(kRailDefaultWidth, 752, crease: const Rect.fromLTRB(376, 0, 376, 835));
      expect(w + kRailHandleWidth / 2, 376);
    });
  });
}
