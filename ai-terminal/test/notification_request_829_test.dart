// #829 - the phone alert of a request waiting for approval: it says what is asked (the push is
// content-free), has its own notification that no other push of the session replaces, is taken back by its
// own clear, and its tap opens the pop-up without leaving the screen the person is on.
import 'package:ai_terminal/main.dart' show handleNotificationTap;
import 'package:ai_terminal/services/mc_focus.dart';
import 'package:ai_terminal/services/notification_service.dart';
import 'package:ai_terminal/services/push_service.dart';
import 'package:ai_terminal/services/request_popup.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_local_notifications/flutter_local_notifications.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

const _channel = MethodChannel('dexterous.com/flutter/local_notifications');

Map<String, String> _push(String kind, {String id = 'ab12', String session = 's1', String ts = '100', String ask = 'start', Map<String, String> more = const {}}) =>
    {'kind': kind, 'sessionId': session, 'serverName': 'Home', 'ts': ts, 'origin': 'https://home.test', 'requestId': id, 'ask': ask, ...more};

class _Popup extends RequestPopup {
  final List<String> opened = [];
  @override
  void openFromTap(String requestId) => opened.add(requestId);
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  late List<MethodCall> calls;
  final realReader = NotificationService.readAttention;

  List<Map<Object?, Object?>> of(String method) =>
      [for (final c in calls.where((c) => c.method == method)) c.arguments as Map<Object?, Object?>];

  setUp(() {
    calls = [];
    AndroidFlutterLocalNotificationsPlugin.registerWith();
    SharedPreferences.setMockInitialValues({});
    NotificationService.readAttention = (o, id) async => fail('a request alert reads no words');
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger.setMockMethodCallHandler(_channel, (c) async {
      calls.add(c);
      return c.method == 'initialize' ? true : null;
    });
  });
  tearDown(() => NotificationService.readAttention = realReader);

  test('it says what is asked, in its own slot, with no button', () async {
    await NotificationService.showFromPush(_push('owner-wait'));
    final n = of('show').single;
    expect(n['title'], 'Home');
    expect(n['body'], 'Claude asks to start a new session. Approve or dismiss.');
    expect((n['platformSpecifics'] as Map)['tag'], 'wt-req-ab12');
    expect((n['platformSpecifics'] as Map)['actions'], isNull);
    expect(n['id'], NotificationService.notifKey('req-ab12').id);
    expect(n['id'], isNot(NotificationService.notifKey('s1').id));
    expect(NotificationService.tapFromPayload(n['payload'] as String), const NotificationTap('s1', 'owner-wait', requestId: 'ab12'));
  });

  test('a message or a close names the session it is about, never the one that asked', () async {
    await NotificationService.updateNameCache({
      NotificationService.nameCacheKey('asker-1'): 'Duet bridge',
      NotificationService.nameCacheKey('s1'): 'Build',
    });
    await NotificationService.showFromPush(_push('owner-wait', ask: 'close'));
    expect(of('show').single['body'], 'Claude asks to close Build. Approve or dismiss.');
  });

  test('a request about no session is shown all the same, and its tap is valid', () async {
    await NotificationService.showFromPush(_push('owner-wait', session: '', ask: 'devops'));
    final n = of('show').single;
    expect(n['body'], 'Claude asks to change Azure DevOps. Approve or dismiss.');
    expect(NotificationService.tapFromPayload(n['payload'] as String), const NotificationTap('', 'owner-wait', requestId: 'ab12'));
  });

  test('#784: a restart request, about no session, says what is asked', () async {
    await NotificationService.showFromPush(_push('owner-wait', session: '', ask: 'restart'));
    expect(of('show').single['body'], 'Claude asks to restart a server. Approve or dismiss.');
  });

  test("another push of the same session does not take the request's place, nor a session clear its alert", () async {
    NotificationService.readAttention = (o, id) async => null;
    await NotificationService.showFromPush(_push('owner-wait'));
    await NotificationService.showFromPush({'kind': 'idle', 'sessionId': 's1', 'serverName': 'Home', 'ts': '101'});
    await NotificationService.showFromPush({'kind': 'clear', 'sessionId': 's1', 'serverName': 'Home', 'ts': '102'});
    expect([for (final c in of('cancel')) c['tag']], isNot(contains('wt-req-ab12')));
    expect([for (final n in of('show')) (n['platformSpecifics'] as Map)['tag']], ['wt-req-ab12', 'wt-s1']);
  });

  test('its own clear takes it back; an alert older than that clear is not shown again', () async {
    await NotificationService.showFromPush(_push('owner-wait'));
    await NotificationService.showFromPush(_push('clear', session: '', ts: '200', more: {'clears': 'owner-wait'}));
    expect(of('cancel').single['tag'], 'wt-req-ab12');
    await NotificationService.showFromPush(_push('owner-wait', ts: '150'));
    expect(of('show'), hasLength(1));
    // Returned after its Later: a newer alert is news again.
    await NotificationService.showFromPush(_push('owner-wait', ts: '300'));
    expect(of('show'), hasLength(2));
  });

  testWidgets('its tap opens the pop-up where the person is: nothing is popped, no session asked for', (tester) async {
    await tester.pumpWidget(const MaterialApp(home: Scaffold(body: Text('root'))));
    final nav = tester.state<NavigatorState>(find.byType(Navigator));
    nav.push(MaterialPageRoute<void>(builder: (_) => const Scaffold(body: Text('deep'))));
    await tester.pumpAndSettle();
    final popup = _Popup();
    final focus = McFocus();
    handleNotificationTap(nav, const NotificationTap('s1', 'owner-wait', requestId: 'ab12'), focus: focus, popup: popup);
    await tester.pumpAndSettle();
    expect(popup.opened, ['ab12']);
    expect(focus.pending, isNull);
    expect(find.text('deep'), findsOneWidget);
  });

  test('in the foreground it reads the requests again, and posts nothing', () async {
    var checked = 0;
    await PushService.onForegroundData(_push('owner-wait'), refresh: () {}, checkRequests: () => checked++);
    expect(checked, 1);
    expect(of('show'), isEmpty);
    await PushService.onForegroundData({'kind': 'owner-wait', 'sessionId': 's1'}, refresh: () {}, checkRequests: () => checked++);
    expect(checked, 1);
  });
}
