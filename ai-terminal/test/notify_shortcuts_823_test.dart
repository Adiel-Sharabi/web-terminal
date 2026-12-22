// #823 - more ways to the notify level: the phone notification's button (payload, routing,
// the wait for a cold start) and the long-press on a Now card and the session name.
import 'dart:convert';
import 'dart:io';

import 'package:ai_terminal/api/api_client.dart';
import 'package:ai_terminal/api/mc_models.dart';
import 'package:ai_terminal/api/models.dart';
import 'package:ai_terminal/screens/mission_control/mc_cards.dart';
import 'package:ai_terminal/services/notification_service.dart';
import 'package:ai_terminal/services/server_store.dart';
import 'package:ai_terminal/services/session_repository.dart';
import 'package:ai_terminal/widgets/notify_bell.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

const _office = ServerConfig(name: 'Office', baseUrl: 'http://office:7681', bearerToken: 't');

const _session = Session(
  id: 's1',
  name: 'session s1',
  cwd: '/w',
  status: 'idle',
  claudeSessionId: null,
  lastActivity: null,
  notifyLevel: 'important',
  ignoreQuietHours: false,
  server: _office,
);

Future<SessionRepository> _repo({String? serverLevel}) async {
  SharedPreferences.setMockInitialValues({
    ServerStore.storageKey: jsonEncode([
      {'name': _office.name, 'baseUrl': _office.baseUrl, 'bearerToken': 't'},
    ]),
  });
  final store = ServerStore.forTest();
  await store.init();
  return SessionRepository.forTest(
    store: store,
    clientFactory: (s) => ApiClient(s, httpClient: MockClient((req) async {
      if (serverLevel != null && req.url.path == '/api/sessions') {
        return http.Response(jsonEncode([{'id': 's1', 'name': 'session s1', 'cwd': '/w', 'status': 'idle', 'notifyLevel': serverLevel}]), 200);
      }
      return http.Response('{}', 404);
    })),
  );
}

void main() {
  test('the button is told apart from a tap on the notification', () {
    final p = NotificationService.payloadFor('idle', 's1', 'Office');
    expect(NotificationService.tapFromPayload(p)!.pickLevel, isFalse);
    expect(NotificationService.tapFromPayload(p, actionId: '')!.pickLevel, isFalse);
    expect(NotificationService.tapFromPayload(p, actionId: kNotifyLevelActionId)!.pickLevel, isTrue);
  });

  test('a single-session notification has the button and stays after it; a summary has none', () {
    final a = NotificationService.actionsFor().single;
    expect(a.id, kNotifyLevelActionId);
    expect(a.showsUserInterface, isTrue);
    expect(a.cancelNotification, isFalse);
    expect(NotificationService.actionsFor(count: 1), hasLength(1));
    expect(NotificationService.actionsFor(count: 3), isEmpty);
  });

  testWidgets('the button waits for the sessions of a cold start, and two arrivals show one sheet', (tester) async {
    final repo = await _repo();
    final nav = GlobalKey<NavigatorState>();
    await tester.pumpWidget(MaterialApp(navigatorKey: nav, home: const Scaffold()));
    openNotifyFromNotification(nav.currentState!, 's1', repository: repo);
    openNotifyFromNotification(nav.currentState!, 's1', repository: repo);
    await tester.pump();
    expect(find.text('Notify me on this session'), findsNothing);
    repo.debugSetSessions([_session]);
    await tester.pumpAndSettle();
    expect(find.text('Notify me on this session'), findsOneWidget);
    await tester.tapAt(const Offset(3, 3));
    await tester.pumpAndSettle();
    expect(find.text('Notify me on this session'), findsNothing);
  });

  testWidgets('the sheet shows the level its server has now, not the one held at the press', (tester) async {
    final repo = await _repo(serverLevel: 'off');
    repo.debugSetSessions([_session]); // holds 'important'
    final nav = GlobalKey<NavigatorState>();
    await tester.pumpWidget(MaterialApp(navigatorKey: nav, home: const Scaffold()));
    openNotifyFromNotification(nav.currentState!, 's1', repository: repo);
    await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 50)));
    await tester.pumpAndSettle();
    expect(find.text('Notify me on this session'), findsOneWidget);
    expect(tester.widget<RadioGroup<String>>(find.byType(RadioGroup<String>)).groupValue, 'off');
    await tester.tapAt(const Offset(3, 3));
    await tester.pumpAndSettle();
  });

  testWidgets('a session no server lists says so instead of doing nothing', (tester) async {
    final repo = await _repo();
    final nav = GlobalKey<NavigatorState>();
    await tester.pumpWidget(MaterialApp(navigatorKey: nav, home: const Scaffold()));
    openNotifyFromNotification(nav.currentState!, 'ghost', repository: repo, wait: const Duration(seconds: 1));
    await tester.pump(const Duration(seconds: 2));
    await tester.pump();
    expect(find.textContaining('was not found'), findsOneWidget);
    expect(find.text('Notify me on this session'), findsNothing);
  });

  testWidgets('a long press on either Now card opens its session\'s levels', (tester) async {
    SessionRepository.instance.debugSetSessions([_session]);
    addTearDown(() => SessionRepository.instance.debugSetSessions([]));
    final card = McCard.fromJson({
      'id': 'Office|s1|action:1',
      'kind': 'action',
      'server': 'Office',
      'sessionId': 's1',
      'what': 'Try the build',
      'why': {'text': ''},
    })!;
    final cards = <Widget>[
      McActionCard(card: card, onDone: () {}, onLater: (_) {}),
      McAnswerCard(card: card, onAnswer: () {}, onLater: (_) {}, onTodo: () {}),
    ];
    for (final w in cards) {
      await tester.pumpWidget(MaterialApp(home: Scaffold(body: SingleChildScrollView(child: w))));
      await tester.longPress(find.text('Try the build').first);
      await tester.pumpAndSettle();
      expect(find.text('Notify me on this session'), findsOneWidget, reason: '${w.runtimeType}');
      await tester.tapAt(const Offset(3, 3));
      await tester.pumpAndSettle();
    }
  });

  // SessionScreen is not pumped in tests (live sockets); this pins the name's wiring, and the
  // picker it calls is tested in #758.
  test('the session name is wired', () {
    final screen = File('lib/screens/session_screen.dart').readAsStringSync();
    expect(screen, contains('onLongPress: openLevel'));
  });
}
