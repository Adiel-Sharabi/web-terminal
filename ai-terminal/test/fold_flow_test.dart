// #1025 - fold and unfold with a session open, on the real app home (Mission
// Control -> Browse -> Sessions -> the split). The session's screen MOVES: the
// same State, the same socket, the same draft. Sizes are the Galaxy Z Fold8
// Ultra's, measured: closed 360x840, open 752x835.
//
// One test per file: the session repository is a singleton bound to the first
// test's zone. Each phase of the walk is commented.
import 'dart:convert';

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

const _srv = ServerConfig(name: 'Home', baseUrl: 'http://127.0.0.1:1', bearerToken: 't');
const _closed = Size(360, 840);
const _open = Size(752, 835);

Session _s(String id) => Session(
      id: id,
      name: id,
      cwd: '/x',
      status: 'idle',
      claudeSessionId: null,
      lastActivity: 1000,
      notifyLevel: 'important',
      server: _srv,
      autoCommand: '',
    );

void main() {
  testWidgets('a fold and an unfold move the open session, and lose nothing', (tester) async {
    SessionSelection.instance.reset();
    addTearDown(SessionSelection.instance.reset);
    SharedPreferences.setMockInitialValues({
      ServerStore.storageKey: jsonEncode([
        {'name': _srv.name, 'baseUrl': _srv.baseUrl, 'bearerToken': _srv.bearerToken},
      ]),
      'wt.lastSessions': SessionRepository.encodeSessionCache([_s('alpha-one'), _s('beta-two')]),
    });
    tester.view.devicePixelRatio = 1.0;
    tester.view.physicalSize = _closed;
    addTearDown(tester.view.reset);
    await ServerStore.instance.init();

    final boardRepo = SessionRepository.forTest(store: ServerStore.forTest());
    final feed = McFeed(
        servers: () => const [_srv],
        client: (sv) => ApiClient(sv, httpClient: MockClient((_) async => http.Response('{}', 404))));
    await tester.pumpWidget(MaterialApp(
      theme: AppTheme.dark,
      home: MissionControlHome(
        startOnSessions: true,
        feed: feed,
        servers: () => const [_srv],
        clientFactory: (sv) => ApiClient(sv, httpClient: MockClient((_) async => http.Response('{}', 404))),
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

    Future<void> settle() async {
      for (var i = 0; i < 5; i++) {
        await tester.pump(const Duration(milliseconds: 100));
        await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 10)));
      }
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
    final toggle = find.byKey(const ValueKey('split-list-toggle'));
    final draftField = find.descendant(of: find.byType(SessionScreen), matching: find.byType(TextField));
    Finder row(String id) => find.descendant(of: list, matching: find.text(id));
    NavigatorState navigator() => tester.state<NavigatorState>(find.byType(Navigator).first);

    // Closed: a row opens the session over the list.
    await tester.tap(row('alpha-one'));
    await settle();
    expect(navigator().canPop(), isTrue);
    final dynamic state = tester.state(screens);
    final Object? socket = state.debugConnection as Object?;
    expect(socket, isNotNull);
    await tester.enterText(draftField, 'half a thought');
    await tester.pump();

    void expectSameScreen(String when) {
      expect(screens, findsOneWidget, reason: '$when: one screen, never two sockets');
      expect(identical(tester.state(screens), state), isTrue, reason: '$when: the same State');
      expect(identical(state.debugConnection, socket), isTrue, reason: '$when: the same socket');
      expect(tester.widget<TextField>(draftField).controller!.text, 'half a thought', reason: when);
      expect(tester.takeException(), isNull, reason: when);
    }

    // Unfold: it is the pane's session now, with the list beside it.
    await shape(_open);
    expectSameScreen('unfolded');
    expect(navigator().canPop(), isFalse, reason: 'no screen left over the split');
    expect(SessionSelection.instance.selectedId, 'alpha-one');
    expect(list, findsOneWidget);

    // The list closes to give the session the whole width, and opens again.
    await tester.tap(toggle);
    await settle();
    expect(list, findsNothing);
    expect(tester.getSize(find.byType(SessionScreen)).width, _open.width);
    expectSameScreen('list closed');
    await tester.tap(toggle);
    await settle();
    expect(list, findsOneWidget);

    // The keyboard takes height only: still split, the list still closed.
    await tester.tap(toggle);
    tester.view.viewInsets = const FakeViewPadding(bottom: 500);
    await settle();
    expect(list, findsNothing);
    expectSameScreen('keyboard open');
    tester.view.viewInsets = FakeViewPadding.zero;
    await settle();

    // Android Back: the closed list opens first.
    await tester.binding.handlePopRoute();
    await settle();
    expect(list, findsOneWidget);
    expectSameScreen('Back opened the list');

    // Fold: the session is in front on the small screen.
    await shape(_closed);
    expect(navigator().canPop(), isTrue);
    expect(find.byType(SessionScreen), findsOneWidget);
    expect(toggle, findsNothing);
    expectSameScreen('folded');

    // Several quick shape changes, keyboard open.
    tester.view.viewInsets = const FakeViewPadding(bottom: 300);
    for (var i = 0; i < 3; i++) {
      tester.view.physicalSize = _open;
      await tester.pump();
      tester.view.physicalSize = _closed;
      await tester.pump();
    }
    await settle();
    tester.view.viewInsets = FakeViewPadding.zero;
    expectSameScreen('after quick folds');
    await shape(_open);
    expectSameScreen('unfolded again');
    expect(list, findsOneWidget, reason: 'every unfold starts with the list open');

    // A dialog over the split at fold time closes first; then the session comes to the front.
    showDialog<void>(context: tester.element(list), builder: (_) => const AlertDialog(title: Text('a question')));
    await settle();
    await shape(_closed);
    expect(find.text('a question'), findsOneWidget);
    navigator().pop();
    await settle();
    expectSameScreen('after the dialog closed');
    expect(find.byType(SessionScreen), findsOneWidget);
    expect(navigator().canPop(), isTrue);

    // A page over the session (Settings) holds the unfold back until it closes.
    navigator().push(MaterialPageRoute<void>(builder: (_) => const Scaffold(body: Text('a page'))));
    await settle();
    await shape(_open);
    expect(find.text('a page'), findsOneWidget);
    navigator().pop();
    await settle();
    expectSameScreen('after the page closed');
    expect(navigator().canPop(), isFalse);
    expect(SessionSelection.instance.selectedId, 'alpha-one');

    // Large text on the open screen: nothing overflows.
    tester.platformDispatcher.textScaleFactorTestValue = 2.0;
    await settle();
    expect(tester.takeException(), isNull);
    tester.platformDispatcher.clearTextScaleFactorTestValue();
    await settle();

    // Back with the list open closes the session, not the app.
    await tester.binding.handlePopRoute();
    await settle();
    expect(screens, findsNothing);
    expect(SessionSelection.instance.boardShown, isTrue);
    expect(list, findsOneWidget);

    // Fold with no session: the list, and nothing over it.
    await shape(_closed);
    expect(screens, findsNothing);
    expect(navigator().canPop(), isFalse);

    // Back from a folded session goes to the list, and the next unfold shows the board.
    await shape(_open);
    await tester.tap(row('beta-two'));
    await settle();
    await shape(_closed);
    expect(find.byType(SessionScreen), findsOneWidget);
    await tester.binding.handlePopRoute();
    await settle();
    await settle();
    expect(screens, findsNothing);
    await shape(_open);
    expect(screens, findsNothing);
    expect(SessionSelection.instance.boardShown, isTrue);

    await tester.pumpWidget(const SizedBox()); // dispose -> cancel timers
    await tester.pump(const Duration(seconds: 10));
    feed.dispose();
  });
}
