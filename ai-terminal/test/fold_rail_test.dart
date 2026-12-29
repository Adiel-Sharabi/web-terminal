// #1025 - the rail on the open Fold: a width saved for a bigger screen is narrowed
// on screen and left as saved, a half-open crease takes the divider, and the
// desktop has neither the limit nor the button that closes the list.
import 'dart:ui';

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'package:ai_terminal/screens/adaptive_home.dart';
import 'package:ai_terminal/screens/dashboard_screen.dart';
import 'package:ai_terminal/services/session_selection.dart';
import 'package:ai_terminal/theme/app_theme.dart';

const _handle = Key('rail-resize-handle');

Future<void> _pump(WidgetTester tester, Size size, {List<DisplayFeature> features = const []}) async {
  tester.view.devicePixelRatio = 1.0;
  tester.view.physicalSize = size;
  tester.view.displayFeatures = features;
  addTearDown(tester.view.reset);
  await tester.pumpWidget(MaterialApp(theme: AppTheme.dark, home: const AdaptiveHome()));
  await tester.pump();
  await tester.pump();
}

double _rail(WidgetTester tester) => tester.getSize(find.byType(DashboardScreen)).width;

Future<void> _end(WidgetTester tester) async {
  await tester.pumpWidget(const SizedBox());
  await tester.pump(const Duration(seconds: 10));
}

void main() {
  setUp(() {
    SharedPreferences.setMockInitialValues({'wt_rail_width': 560.0});
    SessionSelection.instance.reset();
  });
  tearDown(SessionSelection.instance.reset);

  testWidgets('a wide saved rail is narrowed on screen, not in the store', (tester) async {
    await _pump(tester, const Size(752, 835));
    expect(_rail(tester), 384);
    final prefs = await SharedPreferences.getInstance();
    expect(prefs.getDouble('wt_rail_width'), 560.0);
    await _end(tester);
  });

  testWidgets('a drag starts from the width on screen', (tester) async {
    await _pump(tester, const Size(752, 835));
    await tester.drag(find.byKey(_handle), const Offset(-60, 0));
    await tester.pump();
    expect(_rail(tester), lessThan(384 - 20));
    await _end(tester);
  });

  testWidgets('half open: the divider sits on the crease, clear of the panes', (tester) async {
    await _pump(tester, const Size(752, 835), features: const [
      DisplayFeature(
        bounds: Rect.fromLTRB(376, 0, 376, 835),
        type: DisplayFeatureType.fold,
        state: DisplayFeatureState.postureHalfOpened,
      ),
    ]);
    expect(tester.getCenter(find.byKey(_handle)).dx, 376);
    await _end(tester);
  });

  testWidgets('the desktop keeps the saved width and has no list button', (tester) async {
    debugDefaultTargetPlatformOverride = TargetPlatform.windows;
    try {
      await _pump(tester, const Size(1000, 800));
      expect(_rail(tester), 560);
      SessionSelection.instance.select('s-1');
      await tester.pump();
      expect(find.byKey(const ValueKey('split-list-toggle')), findsNothing);
      await _pump(tester, const Size(800, 800));
      expect(find.byKey(_handle), findsNothing, reason: 'the desktop splits from 900');
      await _end(tester);
    } finally {
      debugDefaultTargetPlatformOverride = null;
    }
  });
}
