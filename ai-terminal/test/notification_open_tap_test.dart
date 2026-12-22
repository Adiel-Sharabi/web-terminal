// #702, #830 - the wiring of a notification tap in main.dart: EVERY kind pops whatever was pushed
// over the home and has Mission Control open the tap's session at once; a summary of several asks
// for its top session's card on Now instead (mc_focus_test.dart).
import 'package:ai_terminal/main.dart' show handleNotificationTap;
import 'package:ai_terminal/services/mc_focus.dart';
import 'package:ai_terminal/services/notification_service.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  Future<NavigatorState> mount(WidgetTester tester) async {
    await tester.pumpWidget(const MaterialApp(home: Scaffold(body: Text('root'))));
    final nav = tester.state<NavigatorState>(find.byType(Navigator));
    for (final n in ['one', 'two']) {
      nav.push(MaterialPageRoute<void>(builder: (_) => Scaffold(body: Text(n))));
      await tester.pumpAndSettle();
    }
    return nav;
  }

  for (final kind in ['approval', 'idle', 'apierror', 'autoresume', 'owner-wait', null]) {
    testWidgets('a $kind tap pops to the first route, then has Mission Control open its session', (tester) async {
      final nav = await mount(tester);
      final focus = McFocus();
      var canPopWhenAsked = true;
      focus.addListener(() => canPopWhenAsked = nav.canPop());
      handleNotificationTap(nav, NotificationTap('s1', kind), focus: focus);
      await tester.pumpAndSettle();
      expect(focus.pending, McFocusRequest('s1', kind: kind, toSession: true));
      expect(canPopWhenAsked, isFalse, reason: 'everything above the first route was popped first');
      expect(find.text('root'), findsOneWidget);
      expect(find.text('two'), findsNothing);
    });
  }

  testWidgets('a summary tap asks for Now, not for one session', (tester) async {
    final nav = await mount(tester);
    final focus = McFocus();
    handleNotificationTap(nav, const NotificationTap('s1', 'owner-wait', summary: true), focus: focus);
    await tester.pumpAndSettle();
    expect(focus.pending, const McFocusRequest('s1', kind: 'owner-wait'));
  });

  test('a newer tap replaces one Mission Control has not taken; take hands it over once', () {
    final focus = McFocus();
    focus.request('s1', kind: 'idle');
    focus.request('s2', kind: 'approval');
    expect(focus.take(), const McFocusRequest('s2', kind: 'approval'));
    expect(focus.take(), isNull);
  });
}
