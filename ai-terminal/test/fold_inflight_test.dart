// #1025 - a fold or unfold while something is in flight, against a real loopback
// server so the sockets and requests can be COUNTED: a typed message is sent once,
// also when the socket is reconnecting; a question answer is posted once; no second
// session socket stays open; closing and opening the list resizes the terminal once
// each; Enter stays a newline on the open Fold; the chat lens and the list's
// collapsed group and server filter survive both ways.
//
// One test per file: the session repository is a singleton bound to the first
// test's zone.
import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:xterm/xterm.dart' show TerminalView;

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
import 'package:ai_terminal/services/ui_events.dart';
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
              'options': [
                {'label': 'First'},
                {'label': 'Second'},
              ],
            },
          ],
        },
      };
    } else if (path == '/api/sessions/alpha-one/answer' && req.method == 'POST') {
      answerPosts++;
      await answerGate?.future;
      questionPending = false;
      body = {'ms': 0};
    }
    await req.drain<void>();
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
  testWidgets('nothing in flight is doubled or lost across a fold', (tester) async {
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
    final field = find.descendant(of: find.byType(SessionScreen), matching: find.byType(TextField));
    final send = find.descendant(of: find.byType(SessionScreen), matching: find.byIcon(Icons.send));

    await tester.tap(find.descendant(of: list, matching: find.text('alpha-one')));
    await until(() => fake.live.length == 1, 'the session socket opens');
    final dynamic state = tester.state(screens);

    void expectOneScreen(String when) {
      expect(screens, findsOneWidget, reason: when);
      expect(identical(tester.state(screens), state), isTrue, reason: '$when: the same State');
      expect(tester.takeException(), isNull, reason: when);
    }

    // A message typed and sent as the window unfolds: it arrives once.
    await tester.enterText(field, 'first message');
    await tester.pump();
    await tester.tap(send);
    await shape(_open);
    await until(() => fake.input.any((f) => f.contains('first message')), 'the message arrives');
    await settle();
    expect(fake.input.where((f) => f.contains('first message')).length, 1);
    expect(fake.sockets.length, 1, reason: 'the fold opens no second socket');
    expectOneScreen('unfolded after a send');

    // Closing and opening the list: one terminal resize each, not one per frame.
    final toggle = find.byKey(const ValueKey('split-list-toggle'));
    var before = fake.resizes;
    await tester.tap(toggle);
    await settle();
    expect(fake.resizes - before, 1, reason: 'closing the list');
    before = fake.resizes;
    await tester.tap(toggle);
    await settle();
    expect(fake.resizes - before, 1, reason: 'opening the list');

    // Enter on the open Fold is a newline, as on any phone: nothing is sent.
    expect(tester.widget<TextField>(field).textInputAction, TextInputAction.newline);
    await tester.tap(field);
    await tester.enterText(field, 'line one');
    final sentBefore = fake.input.length;
    await tester.sendKeyEvent(LogicalKeyboardKey.enter);
    await settle();
    expect(fake.input.length, sentBefore, reason: 'Enter does not send');
    await tester.enterText(field, '');

    // The server drops the socket; a message typed while it reconnects, then a fold:
    // it is delivered once, and one socket is left open.
    await tester.runAsync(() => fake.sockets.last.close());
    await until(() => fake.live.isEmpty, 'the socket is gone');
    await tester.pump(const Duration(milliseconds: 20));
    await tester.enterText(field, 'typed offline');
    await tester.pump();
    await tester.tap(send);
    await shape(_closed);
    await until(() => fake.live.length == 1, 'it reconnects');
    await until(() => fake.input.any((f) => f.contains('typed offline')), 'the message arrives');
    await settle();
    expect(fake.input.where((f) => f.contains('typed offline')).length, 1);
    expectOneScreen('folded while reconnecting');
    expect(fake.live.length, 1);

    // A question answered, then the window unfolds before the server has replied.
    fake.questionPending = true;
    fake.answerGate = Completer<void>();
    await tester.pump(const Duration(seconds: 5)); // the screen asks every 4 s
    await until(() => find.text('First').evaluate().isNotEmpty, 'the question shows');
    await tester.tap(find.text('First'));
    await tester.pump();
    final sendAnswer = find.text('Send answer');
    if (sendAnswer.evaluate().isNotEmpty) await tester.tap(sendAnswer);
    await until(() => fake.answerPosts == 1, 'the answer is posted');
    await shape(_open);
    await shape(_closed);
    await shape(_open);
    await tester.runAsync(() async => fake.answerGate!.complete());
    await settle();
    await tester.pump(const Duration(seconds: 10));
    await settle();
    expect(fake.answerPosts, 1, reason: 'posted once, whatever the window did');
    expectOneScreen('unfolded with an answer in flight');
    expect(fake.live.length, 1);

    // The lens, the terminal scroll position and the list title filter survive both ways.
    String lens() => tester
        .widget<UiScreen>(find.descendant(of: find.byType(SessionScreen), matching: find.byType(UiScreen)).first)
        .name;
    expect(lens(), 'session-chat', reason: 'the default with a transcript');
    await tester.tap(find.byTooltip('Terminal'));
    await settle();
    await tester.runAsync(() async => fake.sockets.last.add([for (var i = 0; i < 300; i++) 'row $i\r\n'].join()));
    await settle();
    ScrollController scroll() => tester.widget<TerminalView>(find.byType(TerminalView)).scrollController!;
    scroll().jumpTo(0);
    await settle(2);
    final filter = find.byKey(const ValueKey('session-title-filter'));
    await tester.enterText(filter, 'alpha');
    await settle(2);
    await shape(_closed);
    expect(lens(), 'session-terminal', reason: 'folded');
    expect(scroll().offset, lessThan(scroll().position.maxScrollExtent / 2), reason: 'still scrolled back, folded');
    await shape(_open);
    expect(lens(), 'session-terminal', reason: 'unfolded');
    expect(scroll().offset, lessThan(scroll().position.maxScrollExtent / 2), reason: 'still scrolled back, unfolded');
    expect(tester.widget<TextField>(filter).controller!.text, 'alpha');
    expect(find.descendant(of: list, matching: find.text('beta-two')), findsNothing, reason: 'still filtered');
    expectOneScreen('lens, scroll and filter');
    expect(fake.sockets.length, 2, reason: 'only the dropped socket was ever replaced');

    await tester.pumpWidget(const SizedBox()); // dispose -> cancel timers
    await tester.pump(const Duration(seconds: 30));
    await tester.runAsync(() => fake.server.close(force: true));
    feed.dispose();
  });
}
