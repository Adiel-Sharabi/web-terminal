// #814 - the push that says the Claude logins need the owner: a renewal waits for their click,
// or a due one could not be started. It names no session, so it was dropped: the server recorded the day's notice as sent and nothing showed.
// Here: it is shown (foreground and background share showFromPush), its tap asks the server
// that pushed (POST .../relogin/link) and says in words what a phone can do.
import 'dart:convert';

import 'package:ai_terminal/api/api_client.dart';
import 'package:ai_terminal/api/models.dart';
import 'package:ai_terminal/main.dart';
import 'package:ai_terminal/screens/claude_logins_notice.dart';
import 'package:ai_terminal/services/mc_focus.dart';
import 'package:ai_terminal/services/notification_service.dart';
import 'package:ai_terminal/services/push_service.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_local_notifications/flutter_local_notifications.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

const _office = ServerConfig(name: 'Office', baseUrl: 'http://office:7681', bearerToken: 't');
const _home = ServerConfig(name: 'Home', baseUrl: 'http://home:7681', bearerToken: 't');

/// What FCM delivers (lib/fcm.js buildFcmMessage): no session.
const _push = {
  'kind': 'claude-relogin',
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

  group('the notification', () {
    test('is shown although the push names no session, on the "Waiting on you" channel', () async {
      final calls = _mockPlugin();
      await NotificationService.showFromPush(_push);

      final n = _shown(calls).single;
      expect(n['title'], 'Claude logins need your attention');
      expect(n['body'], 'Open Claude logins on your PC');
      final android = n['platformSpecifics'] as Map<Object?, Object?>;
      expect(android['channelId'], NotificationService.channelOwnerWait);
      expect(android['actions'] ?? const [], isEmpty, reason: 'there is no session to set a level on');
      expect(jsonEncode([n['title'], n['body']]), isNot(contains('Office')), reason: 'content-free: no machine name');
    });

    test('the next day\'s notice replaces it instead of stacking', () async {
      final calls = _mockPlugin();
      await NotificationService.showFromPush(_push);
      await NotificationService.showFromPush({..._push, 'ts': '2000'});
      expect(_shown(calls).map((n) => n['id']).toSet(), hasLength(1));
    });

    test('any other kind without a session is still dropped', () async {
      final calls = _mockPlugin();
      await NotificationService.showFromPush({..._push, 'kind': 'idle'});
      expect(_shown(calls), isEmpty);
    });

    test('its payload reads back as a tap that names the server that pushed', () async {
      final calls = _mockPlugin();
      await NotificationService.showFromPush(_push);
      final payload = _shown(calls).single['payload'] as String;
      expect(NotificationService.tapFromPayload(payload),
          const NotificationTap('', 'claude-relogin', serverName: 'Office'));
    });
  });

  group('foreground', () {
    test('it is shown too: no screen of the app would say it', () async {
      final calls = _mockPlugin();
      var refreshed = 0;
      await PushService.onForegroundData(_push, refresh: () => refreshed++);
      expect(_shown(calls), hasLength(1));
      expect(refreshed, 1);
    });

    test('a session alert still only refreshes the list', () async {
      final calls = _mockPlugin();
      var refreshed = 0;
      await PushService.onForegroundData({..._push, 'kind': 'idle', 'sessionId': 's1'}, refresh: () => refreshed++);
      expect(_shown(calls), isEmpty);
      expect(refreshed, 1);
    });
  });

  group('the tap', () {
    Future<GlobalKey<NavigatorState>> pump(WidgetTester tester) async {
      final nav = GlobalKey<NavigatorState>();
      await tester.pumpWidget(MaterialApp(navigatorKey: nav, home: const Scaffold()));
      return nav;
    }

    /// Opens the notice for [serverName] against a server that answers [status] + [body].
    Future<List<http.Request>> open(
      WidgetTester tester, {
      String? serverName = 'Office',
      int status = 200,
      Object? body,
      bool unreachable = false,
    }) async {
      final nav = await pump(tester);
      final asked = <http.Request>[];
      openClaudeLoginsNotice(
        nav.currentState!,
        serverName,
        servers: const [_home, _office],
        apiFor: (s) => ApiClient(s, httpClient: MockClient((req) async {
          asked.add(req);
          if (unreachable) throw http.ClientException('no route');
          return http.Response(body is String ? body : jsonEncode(body), status);
        })),
      );
      await tester.pumpAndSettle();
      return asked;
    }

    final until = DateTime(2026, 12, 22, 14, 30).millisecondsSinceEpoch;
    final waiting = {'token': 'abc.def', 'expiresAt': until, 'actor': 'Office', 'path': '/claude-logins'};

    testWidgets('asks the server that pushed, and says Authorize has to happen on the PC', (tester) async {
      final asked = await open(tester, body: waiting);
      expect(asked.single.method, 'POST');
      expect(asked.single.url.toString(), 'http://office:7681/api/claude-account/relogin/link');
      expect(find.text('Claude logins need your attention'), findsOneWidget);
      expect(find.textContaining('this phone cannot do it'), findsOneWidget);
      expect(find.textContaining('/claude-logins'), findsOneWidget);
      expect(find.textContaining('waits for your Authorize, at the latest until 2:30 PM'), findsOneWidget);
      expect(find.textContaining('abc.def'), findsNothing, reason: 'the token is never shown');
    });

    testWidgets('a server without the link says so in words', (tester) async {
      await open(tester, status: 404, body: '<pre>Cannot POST</pre>');
      expect(find.textContaining('Office cannot say what waits'), findsOneWidget);
      expect(find.textContaining('this phone cannot do it'), findsOneWidget, reason: 'the instruction stays');
    });

    testWidgets('a refusal shows the server\'s own reason', (tester) async {
      await open(tester, status: 409, body: {'error': 'no renewal waits for an approval, so there is no link'});
      expect(find.textContaining('no renewal waits for an approval'), findsOneWidget);
      // The notice is also sent when nothing could be started: no words may promise a click.
      expect(find.textContaining('has to be clicked'), findsNothing);
      expect(find.textContaining('need your click'), findsNothing);
      expect(find.textContaining('see what needs you'), findsOneWidget);
    });

    testWidgets('an unreachable server says so', (tester) async {
      await open(tester, unreachable: true);
      expect(find.textContaining('Could not reach Office'), findsOneWidget);
    });

    testWidgets('a server this phone does not have asks nobody and says so', (tester) async {
      final asked = await open(tester, serverName: 'Elsewhere', body: waiting);
      expect(asked, isEmpty);
      expect(find.textContaining('no server named Elsewhere'), findsOneWidget);
    });

    testWidgets('two arrivals of one tap show one dialog', (tester) async {
      final nav = await pump(tester);
      for (var i = 0; i < 2; i++) {
        openClaudeLoginsNotice(nav.currentState!, 'Office',
            servers: const [_office],
            apiFor: (s) => ApiClient(s, httpClient: MockClient((_) async => http.Response(jsonEncode(waiting), 200))));
      }
      await tester.pumpAndSettle();
      expect(find.byType(AlertDialog), findsOneWidget);
      await tester.tap(find.text('Close'));
      await tester.pumpAndSettle();
      expect(find.byType(AlertDialog), findsNothing);
    });

    testWidgets('the app routes the tap to the notice and asks Mission Control for nothing', (tester) async {
      final nav = await pump(tester);
      final focus = McFocus();
      handleNotificationTap(nav.currentState!, const NotificationTap('', 'claude-relogin', serverName: 'Nowhere'), focus: focus);
      await tester.pumpAndSettle();
      expect(find.text('Claude logins need your attention'), findsOneWidget);
      expect(focus.pending, isNull);
      await tester.tap(find.text('Close'));
      await tester.pumpAndSettle();
    });
  });
}
