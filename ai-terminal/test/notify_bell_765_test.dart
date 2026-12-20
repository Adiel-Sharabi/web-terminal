// #765 - the notification bell where the owner looks: on the Mission Control cards that belong to a
// session (Now's answer and to-do cards, the sessions page's wait card) and on the session list's
// card; a click on a wide window opens the anchored menu, on a phone the bottom sheet, from ONE
// choice ([openNotifyLevelAt]). A bell tap must never also fire the card's own tap.
import 'dart:convert';

import 'package:ai_terminal/api/api_client.dart';
import 'package:ai_terminal/api/mc_models.dart';
import 'package:ai_terminal/api/models.dart';
import 'package:ai_terminal/screens/mission_control/answer_sheet.dart';
import 'package:ai_terminal/screens/mission_control/card_context_sheet.dart';
import 'package:ai_terminal/screens/mission_control/now_view.dart';
import 'package:ai_terminal/screens/mission_control/question_panel.dart';
import 'package:ai_terminal/screens/mission_control/sessions_parts.dart';
import 'package:ai_terminal/services/mc_analyst.dart';
import 'package:ai_terminal/services/mc_card_context.dart';
import 'package:ai_terminal/services/server_store.dart';
import 'package:ai_terminal/services/session_repository.dart';
import 'package:ai_terminal/theme/app_theme.dart';
import 'package:ai_terminal/widgets/notify_bell.dart';
import 'package:ai_terminal/widgets/session_card.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

const _office = ServerConfig(name: 'Office', baseUrl: 'http://office:7681', bearerToken: 't');

Session _s(String id, String level) => Session(
      id: id,
      name: 'session $id',
      cwd: '/w',
      status: 'waiting',
      claudeSessionId: null,
      lastActivity: null,
      notifyLevel: level,
      server: _office,
    );

class _Backend {
  final List<String> writes = [];
  ApiClient client(ServerConfig s) => ApiClient(s, httpClient: MockClient((req) async {
        if (req.method == 'PATCH') {
          writes.add('${req.url.path} ${req.body}');
          return http.Response('{}', 200);
        }
        if (req.url.path == '/api/version') return http.Response(jsonEncode({'version': '1.0.0', 'capabilities': <String>[]}), 200);
        if (req.url.path == '/api/sessions') return http.Response('[]', 200);
        return http.Response('{}', 404);
      }));
}

Future<SessionRepository> _repo(_Backend b) async {
  SharedPreferences.setMockInitialValues({
    ServerStore.storageKey: jsonEncode([
      {'name': _office.name, 'baseUrl': _office.baseUrl, 'bearerToken': _office.bearerToken},
    ]),
  });
  final store = ServerStore.forTest();
  await store.init();
  return SessionRepository.forTest(store: store, clientFactory: b.client);
}

void _size(WidgetTester tester, double w) {
  tester.view.physicalSize = Size(w, 1200);
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
}

Map<String, dynamic> _cardJson({String kind = 'decision', String? sessionId = 's1'}) => {
      'id': 'Office|s1|$kind:5',
      'kind': kind,
      'server': 'Office',
      'sessionId': ?sessionId,
      'sessionName': 'bh orchestrator',
      'project': 'am8',
      'ref': 'ado:22946',
      'title': 'Pushback drafts',
      'what': 'Waiting on a close-out',
      'why': {'blocks': 2, 'blockedSessions': <dynamic>[], 'subjects': <dynamic>[], 'severity': 2, 'ageMin': 12, 'text': 'blocks 2 sessions'},
      'rank': 1,
      'askedAt': 1000,
      if (kind == 'decision')
        'decision': {
          'question': 'Close it now?',
          'options': [
            {'label': 'Close it'},
            {'label': 'Keep it open'},
          ],
        },
      if (kind == 'action') 'action': {'steps': ['Do the thing'], 'where': 'the office'},
      'hasQuestion': false,
    };

McCard _card({String kind = 'decision', String? sessionId = 's1'}) => McCard.fromJson(_cardJson(kind: kind, sessionId: sessionId))!;

class _Opened {
  final List<String> ids = [];
  McCardContextPort get port => McCardContextPort(
        reply: (_) async => const McContextReply(text: 'reply', whole: true),
        items: (_) async => const [],
        openSubject: (_) {},
        answer: (c) => ids.add('answer ${c.id}'),
        openSession: (c) => ids.add('open ${c.id}'),
      );
}

Widget _scope(_Opened o, Widget child) => MaterialApp(
      theme: AppTheme.dark,
      home: McQuestionScope(
        analyst: McAnalyst(servers: () => const [], client: ApiClient.new),
        onSend: (c, t, s) async => true,
        onAnswer: (_) {},
        answerPort: McAnswerPort(
          pendingQuestion: (_) async => null,
          answerQuestion: (_, _, _) async => true,
          send: (_, _) async => true,
          openSession: (_) {},
        ),
        contextPort: o.port,
        child: Scaffold(body: SingleChildScrollView(child: child)),
      ),
    );

Finder _k(String key) => find.byKey(ValueKey(key));

Future<void> _io(WidgetTester tester) async {
  await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 30)));
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 400));
}

void main() {
  late _Backend b;
  late SessionRepository repo;
  setUp(() async {
    b = _Backend();
    repo = await _repo(b);
  });

  // The cards read SessionRepository.instance; the bell takes the repository only in the test
  // harness, so the cards' tests seed the singleton's list.
  Future<void> seed(String level) async {
    SessionRepository.instance.debugSetSessions([_s('s1', level)]);
  }

  for (final kind in ['decision', 'action']) {
    final wide = {for (final w in [1200.0, 400.0]) w: w == 1200.0};
    for (final w in wide.keys) {
      testWidgets('a $kind card on Now at ${w.toInt()}: the bell opens the ${wide[w]! ? 'menu' : 'sheet'}, never the card\'s own sheet', (tester) async {
        _size(tester, w);
        await seed('important');
        final o = _Opened();
        final card = _card(kind: kind);
        await tester.pumpWidget(_scope(
            o,
            kind == 'action'
                ? McActionCard(card: card, onDone: () {}, onLater: (_) {})
                : McAnswerCard(card: card, onAnswer: () {}, onLater: (_) {}, onTodo: () {})));
        expect(_k('notify-bell-s1'), findsOneWidget);
        expect(_k('notify-bell-label-s1'), findsNothing, reason: 'compact: the icon alone, even wide');
        expect(find.text('Questions'), findsNothing);
        await tester.tap(_k('notify-bell-s1'));
        await tester.pumpAndSettle();
        expect(_k('mc-ctx-sheet'), findsNothing, reason: 'the card\'s own tap did not fire');
        if (wide[w]!) {
          expect(_k('notify-menu-all'), findsOneWidget);
          expect(find.text('Notify me on this session'), findsNothing);
        } else {
          expect(find.text('Notify me on this session'), findsOneWidget);
          expect(_k('notify-menu-all'), findsNothing);
        }
        expect(tester.takeException(), isNull);
      });
    }
  }

  testWidgets('a card with no session id, or a session the repository does not know: no bell, no crash', (tester) async {
    _size(tester, 1200);
    await seed('important');
    final o = _Opened();
    await tester.pumpWidget(_scope(o, McAnswerCard(card: _card(sessionId: null), onAnswer: () {}, onLater: (_) {}, onTodo: () {})));
    expect(find.byIcon(Icons.notifications_outlined), findsNothing);
    SessionRepository.instance.debugSetSessions([]);
    await tester.pumpWidget(_scope(o, McAnswerCard(card: _card(), onAnswer: () {}, onLater: (_) {}, onTodo: () {})));
    await tester.pumpWidget(_scope(o, McActionCard(card: _card(kind: 'action'), onDone: () {}, onLater: (_) {})));
    expect(_k('notify-bell-s1'), findsNothing);
    expect(tester.takeException(), isNull);
  });

  testWidgets('compact on a wide window: no level label, and a click opens the menu; picking the current level or dismissing sends nothing', (tester) async {
    _size(tester, 1200);
    repo.debugSetSessions([_s('s1', 'important')]);
    await tester.pumpWidget(MaterialApp(
      home: Scaffold(body: Center(child: NotifyBell(compact: true, sessionId: 's1', repository: repo, apiFor: b.client))),
    ));
    expect(_k('notify-bell-label-s1'), findsNothing);
    expect(find.text('Questions'), findsNothing);
    await tester.tap(_k('notify-bell-s1'));
    await tester.pumpAndSettle();
    expect(_k('notify-menu-all'), findsOneWidget);
    await tester.tapAt(const Offset(3, 3)); // dismiss
    await _io(tester);
    await tester.tap(_k('notify-bell-s1'));
    await tester.pumpAndSettle();
    await tester.tap(_k('notify-menu-important')); // the level already set
    await _io(tester);
    expect(b.writes, isEmpty);
    await tester.tap(_k('notify-bell-s1'));
    await tester.pumpAndSettle();
    await tester.tap(_k('notify-menu-all'));
    await _io(tester);
    expect(b.writes, ['/api/sessions/s1/notify-level {"level":"all"}']);
  });

  for (final w in [1200.0, 400.0]) {
    testWidgets('the session list card at ${w.toInt()}: the bell opens the ${w >= 1000 ? 'menu' : 'sheet'}, not the card', (tester) async {
      _size(tester, w);
      final s = _s('s1', 'important');
      repo.debugSetSessions([s]);
      var cardTaps = 0;
      await tester.pumpWidget(MaterialApp(
        theme: AppTheme.dark,
        home: Scaffold(
          body: ListView(children: [
            SessionCard(
              session: s,
              onTap: () => cardTaps++,
              onBellTap: (anchor) => openNotifyLevelAt(anchor, s, onChanged: repo.refresh, api: b.client(_office)),
            ),
          ]),
        ),
      ));
      await tester.tap(find.byIcon(Icons.notifications_outlined));
      await tester.pumpAndSettle();
      expect(cardTaps, 0);
      if (w >= 1000) {
        expect(_k('notify-menu-all'), findsOneWidget);
        expect(find.text('Notify me on this session'), findsNothing, reason: 'no bottom sheet on a wide window');
        await tester.tap(_k('notify-menu-important'));
        await _io(tester);
        expect(b.writes, isEmpty, reason: 'the level already set sends nothing');
      } else {
        expect(find.text('Notify me on this session'), findsOneWidget);
        expect(_k('notify-menu-all'), findsNothing);
      }
    });
  }

  testWidgets('a session card without onBellTap shows no bell', (tester) async {
    _size(tester, 1200);
    await tester.pumpWidget(MaterialApp(home: Scaffold(body: ListView(children: [SessionCard(session: _s('s1', 'important'), onTap: () {})]))));
    expect(find.byIcon(Icons.notifications_outlined), findsNothing);
  });

  testWidgets('the sessions page wait card carries the bell too, and its breadcrumb does not open the mission on a bell tap', (tester) async {
    _size(tester, 1200);
    await seed('important');
    final entry = McSessionsCard.fromJson({
      ..._cardJson(),
      'mission': {'id': 'lead-1', 'name': 'm'},
      'chain': <dynamic>[],
      'owed': true,
    })!;
    var opened = 0;
    await tester.pumpWidget(MaterialApp(
      theme: AppTheme.dark,
      home: Scaffold(body: SingleChildScrollView(child: McSessionsWaitCard(entry: entry, onOpenMission: (_) => opened++, onSent: () {}))),
    ));
    expect(_k('notify-bell-s1'), findsOneWidget);
    await tester.tap(_k('notify-bell-s1'));
    await tester.pumpAndSettle();
    expect(opened, 0);
    expect(_k('notify-menu-all'), findsOneWidget);
  });
}
