// #1025 - the awkward folds: pages under and over the session, a notification
// tapped while the screen waits off stage, a closed list after its session
// ended, the half-open divider, and opening from Now on the open screen.
//
// One test per file: the session repository is a singleton bound to the first
// test's zone. Each phase of the walk is commented.
import 'dart:convert';
import 'dart:ui' show DisplayFeature, DisplayFeatureState, DisplayFeatureType;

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
import 'package:ai_terminal/screens/mission_control/home_view.dart';
import 'package:ai_terminal/screens/mission_control/resources_view.dart';
import 'package:ai_terminal/screens/session_screen.dart';
import 'package:ai_terminal/screens/work_board_screen.dart';
import 'package:ai_terminal/services/mc_feed.dart';
import 'package:ai_terminal/services/mc_focus.dart';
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

/// How long a server takes to answer: a real read leaves frames between a tap and its answer.
Duration _slow = Duration.zero;

ApiClient _client(ServerConfig sv) => ApiClient(sv, httpClient: MockClient((_) async {
      if (_slow > Duration.zero) await Future<void>.delayed(_slow);
      return http.Response('{}', 404);
    }));

void main() {
  testWidgets('pages, dialogs and taps around a fold keep one screen per session', (tester) async {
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
    final feed = McFeed(servers: () => const [_srv], client: _client);
    final focus = McFocus();
    await tester.pumpWidget(MaterialApp(
      theme: AppTheme.dark,
      home: MissionControlHome(
        startOnSessions: true,
        feed: feed,
        focus: focus,
        servers: () => const [_srv],
        clientFactory: _client,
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
    Finder row(String id) => find.descendant(of: list, matching: find.text(id));
    NavigatorState navigator() => tester.state<NavigatorState>(find.byType(Navigator).first);
    void page(String title) =>
        navigator().push(MaterialPageRoute<void>(builder: (_) => Scaffold(body: Text(title))));
    Future<void> pop() async {
      navigator().pop();
      await settle();
      await settle(); // the leaving route is disposed a frame after its transition
    }

    void dialog() => showDialog<void>(
        context: navigator().overlay!.context, builder: (_) => const AlertDialog(title: Text('a question')));
    // What a notification tap does (main.dart): back to the home, then Mission Control is asked.
    Future<void> tapNotification(String id, {bool toSession = true}) async {
      navigator().popUntil((r) => r.isFirst);
      focus.request(id, toSession: toSession);
      await settle();
      await settle();
    }

    dynamic state() => tester.state(screens);
    String shownId() => tester.widget<SessionScreen>(screens).sessionId;

    // A page UNDER the session: the unfold leaves the session where it is.
    page('under');
    await settle();
    pushSessionScreen(tester.element(find.text('under')), 'alpha-one', initialSession: _s('alpha-one'));
    await settle();
    final Object first = state() as Object;
    await shape(_open);
    expect(screens, findsOneWidget);
    expect(identical(state(), first), isTrue, reason: 'a page under the session must not cost it its State');
    await pop();
    expect(find.text('under'), findsOneWidget);
    await pop();
    expect(screens, findsNothing);
    await shape(_closed);

    // A page over the session and a dialog over the page: the unfold waits for both.
    await tester.tap(row('alpha-one'));
    await settle();
    final Object second = state() as Object;
    page('over');
    await settle();
    dialog();
    await settle();
    await shape(_open);
    expect(identical(state(), second), isTrue, reason: 'a dialog hides the page: still no teardown');
    await pop();
    await pop();
    expect(screens, findsOneWidget);
    expect(identical(state(), second), isTrue);
    expect(navigator().canPop(), isFalse, reason: 'and now it is in the pane');

    // Folded under a dialog, then its own notification: the held screen, not a second one.
    dialog();
    await settle();
    await shape(_closed);
    await tapNotification('alpha-one');
    expect(screens, findsOneWidget, reason: 'never two sockets on one session');
    expect(identical(state(), second), isTrue);
    await pop();
    expect(screens, findsNothing, reason: 'one Back reaches the list');
    expect(navigator().canPop(), isFalse);

    // The same with ANOTHER session's notification: the held one lets go.
    await shape(_open);
    await tester.tap(row('alpha-one'));
    await settle();
    dialog();
    await settle();
    await shape(_closed);
    await tapNotification('beta-two');
    expect(screens, findsOneWidget);
    expect(shownId(), 'beta-two');
    await pop();
    await settle();
    expect(screens, findsNothing, reason: 'the held session does not come back over the list');

    // A notification that reads Now first (no card here, so it opens its session) is no different.
    await shape(_open);
    await tester.tap(row('alpha-one'));
    await settle();
    dialog();
    await settle();
    await shape(_closed);
    _slow = const Duration(milliseconds: 300);
    await tapNotification('beta-two', toSession: false);
    _slow = Duration.zero;
    expect(screens, findsOneWidget);
    expect(shownId(), 'beta-two', reason: 'the held session must not cover the one tapped');
    await pop();
    expect(screens, findsNothing);
    await tester.tap(find.text('Browse').last);
    await settle();

    // A closed list belongs to its session: with that gone, the next one starts beside the list.
    await shape(_open);
    await tester.tap(row('alpha-one'));
    await settle();
    await tester.tap(toggle);
    await settle();
    expect(list, findsNothing);
    SessionSelection.instance.clear(); // the session ended
    await settle();
    await tester.tap(row('beta-two'));
    await settle();
    expect(list, findsOneWidget);

    // Half open: the divider is on the crease, and dragging it saves nothing.
    final before = (await SharedPreferences.getInstance()).getDouble('wt_rail_width');
    tester.view.displayFeatures = const [
      DisplayFeature(
        bounds: Rect.fromLTWH(376, 0, 0, 835),
        type: DisplayFeatureType.fold,
        state: DisplayFeatureState.postureHalfOpened,
      ),
    ];
    await settle();
    await tester.drag(find.byKey(const Key('rail-resize-handle')), const Offset(60, 0));
    await settle();
    expect((await SharedPreferences.getInstance()).getDouble('wt_rail_width'), before);
    tester.view.displayFeatures = const [];
    SessionSelection.instance.clear();
    await settle();

    // Opened from Now on the open screen: beside the list, not over it.
    await tester.tap(find.text('Now').last);
    await settle();
    tester.widget<McHomeView>(find.byType(McHomeView)).onOpenSession('alpha-one');
    await settle();
    expect(navigator().canPop(), isFalse);
    expect(SessionSelection.instance.selectedId, 'alpha-one');
    expect(screens, findsOneWidget);
    expect(list, findsOneWidget);

    // Back closes it and returns to Now, where it was opened from.
    await tester.binding.handlePopRoute();
    await settle();
    expect(screens, findsNothing);
    expect(find.byType(McHomeView), findsOneWidget);

    // From the machines page it goes over the page, so one Back is that page again.
    await tester.tap(find.text('Resources').last);
    await settle();
    tester.widget<McResourcesView>(find.byType(McResourcesView)).onOpenSession!(_s('alpha-one'));
    await settle();
    expect(navigator().canPop(), isTrue);
    await pop();
    expect(find.byType(McResourcesView), findsOneWidget);

    // A session picked from a sheet while the screen waits off stage takes that screen.
    await tester.tap(find.text('Browse').last);
    await settle();
    await tester.tap(row('alpha-one'));
    await settle();
    final Object fourth = state() as Object;
    dialog();
    await settle();
    await shape(_closed);
    pushSessionScreen(tester.element(find.text('a question')), 'alpha-one');
    await settle();
    expect(screens, findsOneWidget, reason: 'never two sockets on one session');
    expect(identical(state(), fourth), isTrue);
    expect(tester.takeException(), isNull);

    await tester.pumpWidget(const SizedBox()); // dispose -> cancel timers
    await tester.pump(const Duration(seconds: 10));
    feed.dispose();
  });
}
