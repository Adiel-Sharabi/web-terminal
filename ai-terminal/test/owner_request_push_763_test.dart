// #763 - a request that hangs on no session (the Duet bridge asks to start a session, or to change an
// Azure DevOps item) pushes `owner-wait` with an empty session (server.js ownerPush). It was dropped, so
// the owner was never told that a card waits on Now. Here: it is shown, and its tap asks for Now itself.
import 'package:ai_terminal/main.dart';
import 'package:ai_terminal/services/mc_focus.dart';
import 'package:ai_terminal/services/notification_service.dart';
import 'package:ai_terminal/services/push_service.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_local_notifications/flutter_local_notifications.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

/// What FCM delivers (lib/fcm.js buildFcmMessage) for a card with no session.
const _push = {
  'kind': 'owner-wait',
  'serverName': 'Office',
  'sessionId': '',
  'ts': '1000',
  'deepLink': '',
};

const _channel = MethodChannel('dexterous.com/flutter/local_notifications');

/// The calls the notification plugin makes to Android.
List<MethodCall> _mockPlugin() {
  final calls = <MethodCall>[];
  AndroidFlutterLocalNotificationsPlugin.registerWith();
  SharedPreferences.setMockInitialValues({});
  TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger.setMockMethodCallHandler(_channel, (c) async {
    calls.add(c);
    return c.method == 'initialize' ? true : null;
  });
  return calls;
}

Iterable<Map<Object?, Object?>> _shown(List<MethodCall> calls) =>
    calls.where((c) => c.method == 'show').map((c) => c.arguments as Map<Object?, Object?>);

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  test('it is shown although the push names no session, on the "Waiting on you" channel', () async {
    final calls = _mockPlugin();
    await NotificationService.showFromPush(_push);
    final n = _shown(calls).single;
    expect(n['title'], 'Office');
    expect(n['body'], 'A request waits for your Approve');
    final android = n['platformSpecifics'] as Map<Object?, Object?>;
    expect(android['channelId'], NotificationService.channelOwnerWait);
    expect(android['actions'] ?? const [], isEmpty, reason: 'there is no session to set a level on');
  });

  test('it says what is asked when the push names it, also for a request about a session', () async {
    final calls = _mockPlugin();
    for (final ask in ['start', 'devops', 'nonsense']) {
      await NotificationService.showFromPush({..._push, 'ask': ask});
    }
    await NotificationService.showFromPush({..._push, 'sessionId': 's1', 'ask': 'close'});
    await NotificationService.showFromPush({..._push, 'sessionId': 's2'});
    expect([for (final n in _shown(calls)) n['body']], [
      'Claude asks to start a new session. Approve or dismiss.',
      'Claude asks to change Azure DevOps. Approve or dismiss.',
      'A request waits for your Approve',
      'Claude asks to close a session. Approve or dismiss.',
      'A session waits on you',
    ]);
  });

  test('a second request replaces the first, and never a session\'s own notification', () async {
    final calls = _mockPlugin();
    await NotificationService.showFromPush(_push);
    await NotificationService.showFromPush({..._push, 'ts': '2000'});
    await NotificationService.showFromPush({..._push, 'sessionId': 's1'});
    final ids = [for (final n in _shown(calls)) n['id']];
    expect(ids, hasLength(3));
    expect(ids[1], ids[0]);
    expect(ids[2], isNot(ids[0]));
  });

  test('the other kinds without a session are still dropped', () async {
    final calls = _mockPlugin();
    for (final kind in ['idle', 'approval', 'apierror', 'clear']) {
      await NotificationService.showFromPush({..._push, 'kind': kind});
    }
    expect(_shown(calls), isEmpty);
  });

  test('in the foreground it only refreshes: Now shows the card itself', () async {
    final calls = _mockPlugin();
    var refreshed = 0;
    await PushService.onForegroundData(_push, refresh: () => refreshed++);
    expect(_shown(calls), isEmpty);
    expect(refreshed, 1);
  });

  // The payload is read outside the widget test: a plugin call awaited inside its fake clock never returns.
  test('its payload is a tap about no session', () async {
    final calls = _mockPlugin();
    await NotificationService.showFromPush(_push);
    expect(NotificationService.tapFromPayload(_shown(calls).single['payload'] as String), const NotificationTap('', 'owner-wait'));
  });

  // #830 sends a tap about one session into it; a request's card is on Now, so its tap goes there.
  test('a request about a session taps to its card on Now, any other wait to the session', () async {
    final calls = _mockPlugin();
    await NotificationService.showFromPush({..._push, 'sessionId': 's1', 'ask': 'close'});
    await NotificationService.showFromPush({..._push, 'sessionId': 's2'});
    expect([for (final n in _shown(calls)) NotificationService.tapFromPayload(n['payload'] as String)],
        const [NotificationTap('s1', 'owner-wait', summary: true), NotificationTap('s2', 'owner-wait')]);
  });

  testWidgets('that tap goes to Mission Control and names no session', (tester) async {
    final nav = GlobalKey<NavigatorState>();
    await tester.pumpWidget(MaterialApp(navigatorKey: nav, home: const Scaffold()));
    final focus = McFocus();
    handleNotificationTap(nav.currentState!, const NotificationTap('', 'owner-wait'), focus: focus);
    expect(focus.pending, const McFocusRequest('', kind: 'owner-wait'));
  });
}
