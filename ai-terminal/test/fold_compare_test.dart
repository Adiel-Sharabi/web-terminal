// #1027 - the real split screen: a previewed question picked on the folded phone,
// compared once unfolded (the list closed only when asked), and sent once with the
// keys that pick it. One test per file: the session repository is a singleton bound
// to the first test's zone.
import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'package:ai_terminal/api/api_client.dart';
import 'package:ai_terminal/api/models.dart';
import 'package:ai_terminal/screens/adaptive_home.dart';
import 'package:ai_terminal/screens/dashboard_screen.dart';
import 'package:ai_terminal/screens/mission_control/mc_home.dart';
import 'package:ai_terminal/screens/session_screen.dart';
import 'package:ai_terminal/screens/work_board_screen.dart';
import 'package:ai_terminal/services/mc_feed.dart';
import 'package:ai_terminal/services/server_store.dart';
import 'package:ai_terminal/services/session_repository.dart';
import 'package:ai_terminal/services/session_selection.dart';
import 'package:ai_terminal/theme/app_theme.dart';

const _closed = Size(360, 840);
const _open = Size(752, 835);

/// What the app sends a server, as the server saw it.
class _Fake {
  late HttpServer server;

  /// Session sockets ever opened, oldest first; [live] are those still open.
  final sockets = <WebSocket>[];
  final live = <WebSocket>{};

  /// Every frame received on a session socket, in order.
  final frames = <String>[];

  int answerPosts = 0;
  String posted = '';
  bool questionPending = false;
  Completer<void>? answerGate;

  Future<void> start() async {
    server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    server.listen(_serve);
  }

  Future<void> _serve(HttpRequest req) async {
    final path = req.uri.path;
    if (WebSocketTransformer.isUpgradeRequest(req)) {
      final ws = await WebSocketTransformer.upgrade(req);
      if (path != '/ws/alpha-one') return;
      sockets.add(ws);
      live.add(ws);
      ws.listen((d) => frames.add('$d'), onDone: () => live.remove(ws), onError: (_) => live.remove(ws));
      return;
    }
    Object? body;
    if (path == '/api/version') {
      body = {'version': '9.9.9', 'serverName': 'Home', 'capabilities': ['transcript']};
    } else if (path == '/api/sessions/alpha-one/transcript') {
      body = {'messages': <Object>[], 'hasMore': false};
    } else if (path == '/api/sessions/alpha-one/pending-question' && questionPending) {
      body = {
        'pending': true,
        'question': {
          'toolUseId': 'tu-1',
          'questions': [
            {
              'header': 'Pick',
              'question': 'Which one?',
              'multiSelect': false,
              'hasPreview': true,
              'options': [
                {'label': 'First', 'preview': 'plan one'},
                {'label': 'Second', 'preview': 'plan two'},
              ],
            },
          ],
        },
      };
    } else if (path == '/api/sessions/alpha-one/answer' && req.method == 'POST') {
      posted = await utf8.decoder.bind(req).join();
      answerPosts++;
      await answerGate?.future;
      questionPending = false;
      body = {'ms': 0};
    }
    if (req.method != 'POST') await req.drain<void>();
    req.response.statusCode = body == null ? 404 : 200;
    if (body != null) {
      req.response.headers.contentType = ContentType.json;
      req.response.write(jsonEncode(body));
    }
    await req.response.close();
  }

  /// The frames that are input, not the JSON control messages.
  List<String> get input => [for (final f in frames) if (!f.startsWith('{')) f];
  int get resizes => frames.where((f) => f.startsWith('{"resize"')).length;
}

void main() {
  testWidgets('a question compared on the open Fold: chosen folded, compared unfolded, sent once', (tester) async {
    final real = HttpOverrides.current;
    HttpOverrides.global = null;
    addTearDown(() => HttpOverrides.global = real);
    final fake = _Fake();
    await tester.runAsync(fake.start);
    final srv = ServerConfig(name: 'Home', baseUrl: 'http://127.0.0.1:${fake.server.port}', bearerToken: 't');
    Session session(String id) => Session(
          id: id,
          name: id,
          cwd: '/x',
          status: 'idle',
          claudeSessionId: 'c-$id',
          lastActivity: 1000,
          notifyLevel: 'important',
          server: srv,
          autoCommand: '',
        );

    SessionSelection.instance.reset();
    addTearDown(SessionSelection.instance.reset);
    SharedPreferences.setMockInitialValues({
      ServerStore.storageKey: jsonEncode([
        {'name': srv.name, 'baseUrl': srv.baseUrl, 'bearerToken': srv.bearerToken},
      ]),
      'wt.lastSessions': SessionRepository.encodeSessionCache([session('alpha-one'), session('beta-two')]),
    });
    tester.view.devicePixelRatio = 1.0;
    tester.view.physicalSize = _closed;
    addTearDown(tester.view.reset);
    await ServerStore.instance.init();

    final boardRepo = SessionRepository.forTest(store: ServerStore.forTest());
    final feed = McFeed(
        servers: () => const [],
        client: (sv) => ApiClient(sv, httpClient: MockClient((_) async => http.Response('{}', 404))));
    await tester.pumpWidget(MaterialApp(
      theme: AppTheme.dark,
      home: MissionControlHome(
        startOnSessions: true,
        feed: feed,
        servers: () => const [],
        sessionsHomeBuilder: ({required bool visible}) => AdaptiveHome(
          showPane: visible,
          boardBuilder: (open) => WorkBoardScreen(
            embedded: true,
            onOpenSession: open,
            repository: boardRepo,
            servers: () => const [],
            pollInterval: const Duration(hours: 1),
          ),
        ),
      ),
    ));

    Future<void> settle([int turns = 6]) async {
      for (var i = 0; i < turns; i++) {
        await tester.pump(const Duration(milliseconds: 100));
        await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 15)));
      }
    }

    Future<void> until(bool Function() done, String what) async {
      for (var i = 0; i < 100 && !done(); i++) {
        await settle(1);
      }
      expect(done(), isTrue, reason: what);
    }

    Future<void> shape(Size size) async {
      tester.view.physicalSize = size;
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 10));
      await settle();
    }

    await tester.pump();
    await SessionRepository.instance.primeFromCache();
    await settle();

    final screens = find.byType(SessionScreen, skipOffstage: false);
    final list = find.byType(DashboardScreen);

    await tester.tap(find.descendant(of: list, matching: find.text('alpha-one')));
    await until(() => fake.live.length == 1, 'the session socket opens');
    final dynamic state = tester.state(screens);

    void expectOneScreen(String when) {
      expect(screens, findsOneWidget, reason: when);
      expect(identical(tester.state(screens), state), isTrue, reason: '$when: the same State');
      expect(tester.takeException(), isNull, reason: when);
    }

    fake.questionPending = true;
    await tester.pump(const Duration(seconds: 5)); // the screen asks every 4 s
    await until(() => find.text('Second').evaluate().isNotEmpty, 'the question shows');
    final view = find.byKey(const ValueKey('option-compare'));
    final widen = find.byKey(const ValueKey('compare-widen'));
    final chosen = find.descendant(of: find.byKey(const ValueKey('compare-choose-1')), matching: find.text('Chosen'));
    expect(view, findsNothing, reason: 'folded');
    expect(widen, findsNothing, reason: 'no list to close when folded');
    await tester.tap(find.text('Second'));
    await settle(2);

    // Unfolded, the session sits beside the list: too narrow, and nothing moves by itself.
    await shape(_open);
    expect(view, findsNothing, reason: 'the pane is narrow');
    expect(list, findsOneWidget);
    await tester.tap(widen);
    await settle();
    expect(view, findsOneWidget);
    expect(list, findsNothing, reason: 'the list is closed');
    expect(chosen, findsOneWidget, reason: 'the pick made folded');
    expectOneScreen('comparing');

    await shape(_closed);
    expect(view, findsNothing);
    expect(find.text('plan two'), findsOneWidget);
    await shape(_open);
    expect(fake.answerPosts, 0, reason: 'folding never sends');
    expect(fake.input, isEmpty);
    if (view.evaluate().isEmpty) {
      await tester.tap(widen);
      await settle();
    }
    expect(chosen, findsOneWidget);
    await tester.tap(find.text('Send answer'));
    await until(() => fake.answerPosts == 1, 'the answer is posted');
    expect([for (final f in (jsonDecode(fake.posted) as Map)['frames'] as List) (f as Map)['keys']], ['2', '\r']);
    expectOneScreen('sent');

    await tester.pumpWidget(const SizedBox()); // dispose -> cancel timers
    await tester.pump(const Duration(seconds: 30));
    await tester.runAsync(() => fake.server.close(force: true));
    feed.dispose();
  });
}
