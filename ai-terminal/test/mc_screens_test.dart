// #507 - Mission Control's screens against a faked server answering the synthetic
// fixture: the cards, the to-do list and the project cards show what the server says
// (areas, a stage bar) and their buttons post the contract calls; the home has a
// side nav on desktop and a bottom bar on a phone; the shell runs both homes, opens the
// one the setting names, and keeps each one's state across a switch.
import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:ai_terminal/api/agent_catalog.dart';
import 'package:ai_terminal/api/api_client.dart';
import 'package:ai_terminal/api/mc_models.dart';
import 'package:ai_terminal/api/models.dart';
import 'package:ai_terminal/screens/adaptive_home.dart';
import 'package:ai_terminal/screens/dashboard_screen.dart';
import 'package:ai_terminal/screens/home_shell.dart';
import 'package:ai_terminal/screens/mission_control/machines_view.dart';
import 'package:ai_terminal/screens/mission_control/mc_cards.dart';
import 'package:ai_terminal/screens/mission_control/mc_home.dart';
import 'package:ai_terminal/screens/mission_control/mc_projects.dart';
import 'package:ai_terminal/screens/mission_control/question_panel.dart';
import 'package:ai_terminal/screens/settings_screen.dart';
import 'package:ai_terminal/screens/work_board_screen.dart';
import 'package:ai_terminal/services/launch_settings.dart';
import 'package:ai_terminal/services/mc_analyst.dart';
import 'package:ai_terminal/services/mc_card_life.dart';
import 'package:ai_terminal/services/mc_feed.dart';
import 'package:ai_terminal/services/server_store.dart';
import 'package:ai_terminal/services/session_repository.dart';
import 'package:ai_terminal/services/session_selection.dart';
import 'package:ai_terminal/theme/app_theme.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:ai_terminal/services/mc_focus.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'support/mc_cards_host.dart';

void _noOpen(Session _) {}

const _a = ServerConfig(name: 'Alpha', baseUrl: 'http://alpha.test:7681', bearerToken: 'ta');

Map<String, dynamic> _fixture() =>
    jsonDecode(File('test/fixtures/mc_now.json').readAsStringSync()) as Map<String, dynamic>;

Future<void> _size(WidgetTester tester, Size s) async {
  tester.view.physicalSize = s;
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
}

/// The home Now shows, holding the fixture's cards on one project.
Map<String, dynamic> _home() {
  final cards = (_fixture()['answerNow'] as List).cast<Map<String, dynamic>>();
  return {
    'projects': [
      {'id': 'web-terminal', 'name': 'Web Terminal', 'owed': cards.length, 'missions': <Object>[], 'cards': cards},
    ],
    'order': [for (final c in cards) c['id']],
    'servers': [
      {'name': 'Alpha', 'ok': true},
    ],
    'complete': true,
  };
}

class _Server {
  int nowStatus = 200;
  final List<http.Request> posts = [];

  /// Fields laid over the fixture's answer (#522: `actions`).
  Map<String, dynamic> extra = const {};

  /// The Done answer's `done` (#522).
  Map<String, dynamic> done = const {'delivered': true};

  /// While set, an action is answered only once it completes: the screen is seen before the server answered.
  Completer<void>? postGate;

  McFeed feed() => McFeed(
        servers: () => const [_a],
        client: (sv) => ApiClient(sv, httpClient: MockClient((req) async {
          if (req.method == 'POST') {
            posts.add(req);
            await postGate?.future;
            if (req.url.path == '/api/mc/todo') {
              return http.Response(jsonEncode({'todo': {'id': 't9'}, 'parked': {'delivered': true}}), 200);
            }
            if (req.url.path == '/api/mc/actions/done') {
              return http.Response(jsonEncode({'cardId': 'x', 'done': done}), 200);
            }
            return http.Response(jsonEncode({'ok': true}), 200);
          }
          if (nowStatus != 200) return http.Response(jsonEncode({'error': 'Not found'}), nowStatus);
          if (req.url.path == '/api/mc/home') return http.Response(jsonEncode(_home()), 200);
          return http.Response(jsonEncode({..._fixture(), ...extra}), 200);
        })),
      );
}

void main() {
  // #715: McFeed reads its cold-launch cache from the store before its first ask.
  setUp(() => SharedPreferences.setMockInitialValues({}));

  setUp(() {
    SharedPreferences.setMockInitialValues({});
    SessionSelection.instance.reset();
  });
  tearDown(() => SessionSelection.instance.reset());

  group('Cards and to-do', () {
    late _Server server;
    late McFeed feed;
    late List<String> answered;
    late List<String> opened;

    Future<void> pump(WidgetTester tester, {Size size = const Size(1400, 1600)}) async {
      await _size(tester, size);
      answered = [];
      opened = [];
      await tester.pumpWidget(MaterialApp(
        theme: AppTheme.dark,
        home: Scaffold(
          body: McCardsHost(feed: feed, onAnswer: (c) => answered.add(c.id), onOpenSession: opened.add),
        ),
      ));
      await feed.refresh();
      await tester.pump();
    }

    setUp(() {
      server = _Server();
      feed = server.feed();
    });
    tearDown(() => feed.dispose());

    testWidgets('shows the cards in the server order, with project, ref + title, why, age and options', (tester) async {
      await pump(tester);
      final first = find.byKey(const ValueKey('mc-card-alpha|s-1|you:pick'));
      final second = find.byKey(const ValueKey('mc-card-beta|s-9|you:look'));
      expect(first, findsOneWidget);
      expect(second, findsOneWidget);
      expect(tester.getTopLeft(first).dy, lessThan(tester.getTopLeft(second).dy), reason: "the server's order");
      Finder inFirst(Finder f) => find.descendant(of: first, matching: f);
      expect(inFirst(find.text('#41  Login loops after a token refresh')), findsOneWidget);
      expect(inFirst(find.text('blocks 3 sessions - waiting: Child: write the test, Child: check the docs')), findsOneWidget);
      expect(inFirst(find.text('42 min')), findsOneWidget);
      expect(inFirst(find.text('severity 1')), findsOneWidget);
      expect(inFirst(find.text('Retry once')), findsOneWidget);
      expect(inFirst(find.text('Refresh first')), findsOneWidget);
      expect(inFirst(find.byKey(const ValueKey('mc-card-answer'))), findsOneWidget);
      expect(find.descendant(of: second, matching: find.byKey(const ValueKey('mc-card-open'))), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('Answer opens the question; Open session opens the session', (tester) async {
      await pump(tester);
      await tester.tap(find.descendant(
          of: find.byKey(const ValueKey('mc-card-alpha|s-1|you:pick')), matching: find.byKey(const ValueKey('mc-card-answer'))));
      await tester.tap(find.descendant(
          of: find.byKey(const ValueKey('mc-card-beta|s-9|you:look')), matching: find.byKey(const ValueKey('mc-card-answer'))));
      await tester.tap(find.descendant(
          of: find.byKey(const ValueKey('mc-card-beta|s-9|you:look')), matching: find.byKey(const ValueKey('mc-card-open'))));
      expect(answered, ['alpha|s-1|you:pick', 'beta|s-9|you:look'], reason: 'a reported wait can be answered from its card too');
      expect(opened, ['s-9']);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('To my to-do and Later post the contract calls for that card', (tester) async {
      await pump(tester);
      final card = find.byKey(const ValueKey('mc-card-alpha|s-1|you:pick'));
      await tester.tap(find.descendant(of: card, matching: find.byKey(const ValueKey('mc-card-todo'))));
      await tester.pump();
      await tester.pump();
      expect(find.text('On your to-do list; the session was told to carry on'), findsOneWidget);
      await tester.tap(find.descendant(of: card, matching: find.byKey(const ValueKey('mc-card-later'))));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey('mc-later-4')));
      await tester.pumpAndSettle();
      expect(server.posts.map((r) => r.url.path), ['/api/mc/todo', '/api/mc/later']);
      expect(jsonDecode(server.posts[0].body), {'cardId': 'alpha|s-1|you:pick'});
      expect(jsonDecode(server.posts[1].body), {'cardId': 'alpha|s-1|you:pick', 'hours': 4});
      await tester.pumpWidget(const SizedBox());
      await tester.pump(const Duration(seconds: 5));
    });

    testWidgets('More context (#510): offered only under a question scope, and opens the question panel', (tester) async {
      await pump(tester);
      expect(find.byKey(const ValueKey('mc-card-context')), findsNothing, reason: 'no scope: nothing to open');
      await tester.pumpWidget(const SizedBox());
      await _size(tester, const Size(1400, 1600));
      final opened = <String>[];
      await tester.pumpWidget(MaterialApp(
        theme: AppTheme.dark,
        home: McQuestionScope(
          analyst: McAnalyst(servers: () => const [], client: ApiClient.new),
          onSend: (c, t, shown) async => false,
          onAnswer: (c) => opened.add(c.id),
          child: Scaffold(body: McCardsHost(feed: feed)),
        ),
      ));
      await feed.refresh();
      await tester.pump();
      await tester.tap(find.byKey(const ValueKey('mc-card-context')).first);
      await tester.pumpAndSettle();
      expect(find.byKey(const ValueKey('mcq-levels')), findsOneWidget);
      // No server to read it from: the panel says so instead of a blank.
      expect(find.byKey(const ValueKey('mcq-context-error')), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('My to-do: open ones listed, done ones folded; Done and Reopen post the action (#711: at the tap)', (tester) async {
      await pump(tester);
      expect(find.text('My to-do (1)'), findsOneWidget);
      expect(find.text('Try it on the tablet'), findsOneWidget);
      expect(find.text('Flash the board'), findsNothing, reason: 'done: folded');
      await tester.tap(find.byKey(const ValueKey('mc-todo-done-toggle')));
      await tester.pump();
      expect(find.text('Flash the board'), findsOneWidget);
      // #718: seen before the server answers - a read after its answer shows where the to-do stands.
      server.postGate = Completer();
      await tester.tap(find.byKey(const ValueKey('mc-todo-done-t-1')));
      await tester.pump();
      // #711: it moved under Done at the tap: no second Done, a Reopen in its place.
      expect(find.byKey(const ValueKey('mc-todo-done-t-1')), findsNothing);
      expect(find.byKey(const ValueKey('mc-todo-reopen-t-1')), findsOneWidget);
      await tester.tap(find.byKey(const ValueKey('mc-todo-reopen-t-2')));
      await tester.pump();
      expect(server.posts.map((r) => '${r.url.path} ${r.body}'), [
        '/api/mc/todo/t-1 {"action":"done"}',
        '/api/mc/todo/t-2 {"action":"reopen"}',
      ]);
      server.postGate!.complete();
      await tester.pump();
      await tester.pumpWidget(const SizedBox());
    });

    // #522 - a session waiting for the person to DO something: on My to-do with its steps
    // and where, ranked first, never in Answer now and never phrased as a question.
    const action = {
      'id': 'alpha|s-3|action:1',
      'kind': 'action',
      'server': 'alpha',
      'sessionId': 's-3',
      'sessionName': 'TacticalMap release',
      'project': 'web-terminal',
      'what': 'try on-duty on 0.2.51',
      'action': {
        'steps': ['Install 0.2.51', 'Start a shift', 'Check the map follows you'],
        'where': 'phone'
      },
      'why': {'blocks': 2, 'text': 'blocks 2 sessions and 1 work item'},
      'rank': 1,
      'hasQuestion': false,
      'done': null,
    };

    testWidgets('#522 an action is on My to-do with its steps and where, never in Answer now', (tester) async {
      server.extra = {
        'actions': [action]
      };
      await pump(tester);
      expect(find.text('My to-do (1)'), findsOneWidget, reason: 'the action is a card, not a to-do row');
      final card = find.byKey(const ValueKey('mc-action-alpha|s-3|action:1'));
      expect(card, findsOneWidget);
      expect(find.byKey(const ValueKey('mc-card-alpha|s-3|action:1')), findsNothing);
      Finder inCard(Finder f) => find.descendant(of: card, matching: f);
      expect(inCard(find.text('try on-duty on 0.2.51')), findsOneWidget);
      expect(inCard(find.text('phone')), findsOneWidget);
      expect(inCard(find.text('Install 0.2.51')), findsOneWidget);
      expect(inCard(find.text('3.')), findsOneWidget);
      expect(inCard(find.text('Check the map follows you')), findsOneWidget);
      expect(inCard(find.text('Done unblocks: 2 sessions and 1 work item')), findsOneWidget);
      // Never phrased or answered as a question.
      expect(inCard(find.byKey(const ValueKey('mc-card-answer'))), findsNothing);
      expect(inCard(find.textContaining('?')), findsNothing);
      expect(inCard(find.textContaining('nswer')), findsNothing);
      // Above the parked to-dos.
      expect(tester.getTopLeft(card).dy, lessThan(tester.getTopLeft(find.text('Try it on the tablet')).dy));
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('#522 Done tells the session through the server; Not now hides it for the hours picked', (tester) async {
      server.extra = {
        'actions': [action]
      };
      await pump(tester);
      await tester.tap(find.byKey(const ValueKey('mc-action-done')));
      await tester.pump();
      await tester.pump();
      expect(find.text('Done - the session was told to carry on'), findsOneWidget);
      await tester.tap(find.byKey(const ValueKey('mc-action-later')));
      await tester.pumpAndSettle();
      await tester.tap(find.text('In 2 hours'));
      await tester.pumpAndSettle();
      expect(server.posts.map((r) => '${r.url.path} ${r.body}'), [
        '/api/mc/actions/done {"cardId":"alpha|s-3|action:1"}',
        '/api/mc/later {"cardId":"alpha|s-3|action:1","hours":2}',
      ]);
      await tester.pumpWidget(const SizedBox());
      await tester.pump(const Duration(seconds: 5));
    });

    testWidgets('#522 a Done that was refused says why on the card and in the snack bar', (tester) async {
      server.extra = {
        'actions': [
          {
            ...action,
            'done': {'state': 'refused', 'refused': 'draft', 'reason': 'it has unsent text in its prompt box'}
          }
        ]
      };
      server.done = {'delivered': false, 'refused': 'draft', 'reason': 'it has unsent text in its prompt box'};
      await pump(tester);
      expect(tester.widget<Text>(find.byKey(const ValueKey('mc-action-not-told'))).data,
          'Its session was not told: it has unsent text in its prompt box');
      await tester.tap(find.byKey(const ValueKey('mc-action-done')));
      await tester.pump();
      await tester.pump();
      expect(find.text('Not told: it has unsent text in its prompt box'), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
      await tester.pump(const Duration(seconds: 5));
    });

    testWidgets('#882 a Done the server holds is done: it says when the session hears, and never to press again', (tester) async {
      server.extra = {
        'actions': [action]
      };
      // What the server answers for one its session cannot take yet (it reads delivered for an older app).
      server.done = {'delivered': true, 'held': true, 'waitsFor': 'its turn to end', 'whenTurnEnds': true};
      await pump(tester);
      await tester.tap(find.byKey(const ValueKey('mc-action-done')));
      // The server lists a held card no longer.
      server.extra = {'actions': <Object>[]};
      await tester.pump();
      await tester.pump(const Duration(seconds: 1));
      expect(find.text('Done: told when its turn ends'), findsOneWidget, reason: 'the snack bar');
      expect(find.byKey(const ValueKey('mc-action-done')), findsNothing);
      expect(find.textContaining('again'), findsNothing);
      await tester.pumpWidget(const SizedBox());
      await tester.pump(const Duration(seconds: 5));
    });

    testWidgets('#882 the folded row of a held Done says when the session is told', (tester) async {
      final lives = McCardLives(log: (_, _, _, _) {});
      addTearDown(lives.dispose);
      final card = McCard.fromJson(action)!;
      await _size(tester, const Size(1400, 1600));
      await tester.pumpWidget(MaterialApp(
        theme: AppTheme.dark,
        home: Scaffold(
          body: McActionCard(
            card: card,
            lives: lives,
            onLater: (_) {},
            onDone: () => lives.done(card, () async => const McTodoResult(delivered: true, held: true, heldWords: 'told when its turn ends')),
          ),
        ),
      ));
      await tester.tap(find.byKey(const ValueKey('mc-action-done')));
      await tester.pumpAndSettle();
      expect(find.byKey(const ValueKey('mc-card-done-pending')), findsOneWidget);
      expect(find.textContaining('Done: told when its turn ends'), findsOneWidget);
      expect(find.byKey(const ValueKey('mc-action-done')), findsNothing);
    });

    testWidgets('#882 a listed card whose Done is held says so and offers no Done', (tester) async {
      server.extra = {
        'actions': [
          {
            ...action,
            'done': {'state': 'delivered', 'held': true, 'waitsFor': 'the text in its prompt box to be sent or cleared'}
          }
        ]
      };
      await pump(tester);
      expect(tester.widget<Text>(find.byKey(const ValueKey('mc-action-held'))).data,
          'Done: told when it can take it: the text in its prompt box to be sent or cleared.');
      expect(find.byKey(const ValueKey('mc-action-done')), findsNothing);
      expect(find.byKey(const ValueKey('mc-action-told')), findsNothing);
      expect(find.byKey(const ValueKey('mc-action-not-told')), findsNothing);
      await tester.pumpWidget(const SizedBox());
      await tester.pump(const Duration(seconds: 5));
    });

    testWidgets('#522 a Done that may have reached its session stays shown, says so, and offers no Done', (tester) async {
      server.extra = {
        'answerNow': <Object>[],
        'actions': [
          {
            ...action,
            'done': {'state': 'uncertain'}
          }
        ]
      };
      await pump(tester);
      expect(find.byKey(const ValueKey('mc-action-alpha|s-3|action:1')), findsOneWidget);
      expect(find.byKey(const ValueKey('mc-action-maybe-told')), findsOneWidget);
      expect(find.byKey(const ValueKey('mc-action-done')), findsNothing);
      expect(find.byKey(const ValueKey('mc-action-not-told')), findsNothing);
      expect(server.posts, isEmpty);
      await tester.pumpWidget(const SizedBox());
      await tester.pump(const Duration(seconds: 5));
    });

    testWidgets('a to-do whose session was not told says why, and Tell asks the server again (#506)', (tester) async {
      await pump(tester);
      expect(find.byKey(const ValueKey('mc-todo-park-t-1')), findsOneWidget);
      expect(find.text('Its session was not told: it has unsent text in its prompt box'), findsOneWidget);
      // The done one says nothing about its message and offers no Tell.
      expect(find.byKey(const ValueKey('mc-todo-tell-t-2')), findsNothing);
      await tester.tap(find.byKey(const ValueKey('mc-todo-tell-t-1')));
      await tester.pump();
      expect(server.posts.map((r) => '${r.url.path} ${r.body}'), ['/api/mc/todo/t-1 {"action":"park"}']);
      await tester.pumpWidget(const SizedBox());
      await tester.pump(const Duration(seconds: 5));
    });

    testWidgets('#882 a to-do whose message is held says when it goes, with no Tell', (tester) async {
      final todo = Map<String, dynamic>.from((_fixture()['todo'] as List).first as Map);
      server.extra = {
        'todo': [
          {...todo, 'park': {'state': 'none', 'held': true, 'refused': 'held', 'reason': 'x', 'whenTurnEnds': true}}
        ]
      };
      await pump(tester);
      expect(find.text('Its session is told when its turn ends'), findsOneWidget);
      expect(find.byKey(const ValueKey('mc-todo-tell-t-1')), findsNothing);
      await tester.pumpWidget(const SizedBox());
      await tester.pump(const Duration(seconds: 5));
    });

    testWidgets('project cards with area labels and a stage bar in the server order', (tester) async {
      await _size(tester, const Size(1400, 1600));
      await tester.pumpWidget(MaterialApp(
        theme: AppTheme.dark,
        home: Scaffold(body: ListView(children: [McProjectsSection(projects: McNow.fromJson(_fixture()).projects)])),
      ));
      final web = find.byKey(const ValueKey('mc-project-web-terminal'));
      expect(find.descendant(of: web, matching: find.text('acme/widgets')), findsOneWidget);
      expect(find.descendant(of: web, matching: find.text('Companion · 3 · 1 need you')), findsOneWidget);
      expect(find.descendant(of: web, matching: find.text('Server · 2')), findsOneWidget);
      final bar = find.descendant(of: web, matching: find.byKey(const ValueKey('mc-stage-bar')));
      expect(bar, findsOneWidget);
      final segs = ['triage', 'fixing', 'pr-open']
          .map((s) => tester.getTopLeft(find.byKey(ValueKey('mc-stage-$s'))).dx)
          .toList();
      expect(segs, orderedEquals([...segs]..sort()), reason: 'left to right in the order sent');
      expect(find.byKey(const ValueKey('mc-stage-merged')), findsNothing, reason: 'an empty stage takes no room');
      expect(tester.getSize(find.byKey(const ValueKey('mc-stage-fixing'))).width,
          closeTo(2 * tester.getSize(find.byKey(const ValueKey('mc-stage-triage'))).width, 1));
      expect(find.descendant(of: web, matching: find.text('PR open 1')), findsOneWidget);
      final other = find.byKey(const ValueKey('mc-project-other'));
      expect(find.descendant(of: other, matching: find.byKey(const ValueKey('mc-stage-bar'))), findsNothing,
          reason: 'no stages sent: no bar');
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('phone width: nothing overflows', (tester) async {
      await pump(tester, size: const Size(360, 2400));
      expect(find.byKey(const ValueKey('mc-card-alpha|s-1|you:pick')), findsOneWidget);
      expect(find.text('My to-do (1)'), findsOneWidget);
      expect(tester.takeException(), isNull);
      await tester.pumpWidget(const SizedBox());
    });
  });

  group('MissionControlHome', () {
    late McFeed feed;
    setUp(() => feed = _Server().feed());

    // #513 - Browse's Sessions is replaced by a counter: state that must survive a switch.
    Future<void> pump(WidgetTester tester, Size size, {bool startOnSessions = false, McFocus? focus}) async {
      await _size(tester, size);
      _visibleSeen.clear();
      await tester.pumpWidget(MaterialApp(
        theme: AppTheme.dark,
        home: MissionControlHome(
          feed: feed,
          focus: focus,
          startOnSessions: startOnSessions,
          sessionsHomeBuilder: ({required bool visible, required bool phone}) {
            _visibleSeen.add(visible);
            return _CounterHome(label: 'sessions', onSwitch: () {});
          },
        ),
      ));
      await tester.pump();
      await tester.pump();
    }

    Future<void> nav(WidgetTester tester, String label, {bool wide = true}) async {
      await tester.tap(find.descendant(of: find.byKey(ValueKey(wide ? 'mc-rail' : 'mc-bottom-bar')), matching: find.text(label)));
      await tester.pump();
      await tester.pump();
    }

    testWidgets('#513 desktop: a side nav of Now, Browse, Machines - no Missions, Board, Sessions or Lines tab, no swap', (tester) async {
      await pump(tester, const Size(1400, 900));
      expect(find.byKey(const ValueKey('mc-rail')), findsOneWidget);
      expect(find.byKey(const ValueKey('mc-bottom-bar')), findsNothing);
      for (final l in ['Now', 'Browse', 'Machines']) {
        expect(find.descendant(of: find.byKey(const ValueKey('mc-rail')), matching: find.text(l)), findsOneWidget);
      }
      for (final l in ['Ask', 'Lines', 'Missions', 'Board', 'Sessions']) {
        expect(find.descendant(of: find.byKey(const ValueKey('mc-rail')), matching: find.text(l)), findsNothing);
      }
      expect(find.byKey(const ValueKey('mc-nav-projects')), findsNothing);
      expect(find.byKey(const ValueKey('mc-to-sessions-home')), findsNothing, reason: 'one home: nothing to swap to');
      expect(find.byKey(const ValueKey('mc-rail-to-sessions-home')), findsNothing);
      await nav(tester, 'Browse');
      expect(find.text('sessions 0'), findsOneWidget, reason: 'Browse opens on Sessions');
      expect(find.byKey(const ValueKey('mc-browse-switch')), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('#531 Answer opens the answer sheet inside Mission Control', (tester) async {
      await pump(tester, const Size(1400, 1000));
      await tester.tap(find.descendant(of: find.byKey(const ValueKey('mc-card-beta|s-9|you:look')), matching: find.byKey(const ValueKey('mc-card-answer'))));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 400));
      expect(find.byKey(const ValueKey('mc-answer-sheet')), findsOneWidget);
      expect(find.descendant(of: find.byKey(const ValueKey('mc-answer-sheet')), matching: find.textContaining('Tidy the readme')), findsOneWidget,
          reason: 'the sheet of the card that was tapped');
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('#513 phone: a bottom bar of Now, Browse, Machines; Browse holds Sessions and Board', (tester) async {
      await pump(tester, const Size(400, 860));
      expect(find.byKey(const ValueKey('mc-bottom-bar')), findsOneWidget);
      expect(find.byKey(const ValueKey('mc-rail')), findsNothing);
      for (final l in ['Now', 'Browse', 'Machines']) {
        expect(find.descendant(of: find.byKey(const ValueKey('mc-bottom-bar')), matching: find.text(l)), findsOneWidget);
      }
      for (final l in ['Lines', 'Ask', 'Missions', 'Board']) {
        expect(find.descendant(of: find.byKey(const ValueKey('mc-bottom-bar')), matching: find.text(l)), findsNothing);
      }
      await nav(tester, 'Browse', wide: false);
      expect(find.text('sessions 0'), findsOneWidget);
      expect(find.byKey(const ValueKey('mc-browse-sessions')), findsOneWidget);
      expect(find.byKey(const ValueKey('mc-browse-board')), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('#513 Sessions is built when first shown, then kept: its state survives a switch, and it is told when hidden', (tester) async {
      await pump(tester, const Size(1400, 900));
      expect(find.text('sessions 0', skipOffstage: false), findsNothing, reason: 'not built until shown');
      await nav(tester, 'Browse');
      await tester.tap(find.byKey(const ValueKey('bump-sessions')));
      await tester.pump();
      expect(find.text('sessions 1'), findsOneWidget);
      expect(_visibleSeen.last, isTrue);
      await nav(tester, 'Now');
      expect(find.text('sessions 1'), findsNothing, reason: 'hidden');
      expect(find.text('sessions 1', skipOffstage: false), findsOneWidget, reason: 'kept');
      expect(_visibleSeen.last, isFalse, reason: 'told it is hidden: its pane empties');
      await nav(tester, 'Browse');
      expect(find.text('sessions 1'), findsOneWidget, reason: 'the same State, not a new one');
      // Board and back: the same.
      await tester.tap(find.byKey(const ValueKey('mc-browse-board')));
      await tester.pump();
      expect(find.text('sessions 1'), findsNothing);
      await tester.tap(find.byKey(const ValueKey('mc-browse-sessions')).first);
      await tester.pump();
      expect(find.text('sessions 1'), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('#513 Sessions keeps its state across the breakpoint (a tablet turned)', (tester) async {
      await pump(tester, const Size(1400, 900));
      await nav(tester, 'Browse');
      await tester.tap(find.byKey(const ValueKey('bump-sessions')));
      await tester.pump();
      await _size(tester, const Size(600, 900));
      await tester.pump();
      expect(find.byKey(const ValueKey('mc-bottom-bar')), findsOneWidget);
      expect(find.text('sessions 1'), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('#513 the launch choice "Sessions" opens on Browse, Sessions', (tester) async {
      await pump(tester, const Size(1400, 900), startOnSessions: true);
      expect(find.text('sessions 0'), findsOneWidget);
      expect(tester.widget<NavigationRail>(find.byKey(const ValueKey('mc-rail'))).selectedIndex, McTab.tabs.indexOf(McTab.browse));
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('#702 a tap waiting at launch shows Now even when the launch choice is Sessions', (tester) async {
      final focus = McFocus()..request('s-1', kind: 'approval');
      await pump(tester, const Size(1400, 900), startOnSessions: true, focus: focus);
      await tester.pump(const Duration(milliseconds: 100));
      expect(tester.widget<NavigationRail>(find.byKey(const ValueKey('mc-rail'))).selectedIndex, McTab.tabs.indexOf(McTab.now));
      expect(find.text('sessions 0'), findsNothing);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('#513 a session asked for from outside brings Sessions forward, once it is built', (tester) async {
      await pump(tester, const Size(1400, 900));
      SessionSelection.instance.select('s-1');
      await tester.pump();
      expect(find.text('sessions 0', skipOffstage: false), findsNothing, reason: 'no split yet: nothing to bring forward');
      await nav(tester, 'Browse');
      await nav(tester, 'Machines');
      SessionSelection.instance.showBoard();
      await tester.pump();
      expect(find.text('sessions 0'), findsNothing, reason: 'the board is the pane at rest: nothing asked for');
      // The session the pane already holds, asked for again: it still comes forward.
      SessionSelection.instance.select('s-1');
      await tester.pump();
      expect(find.text('sessions 0'), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('a server without Mission Control: Now says so, never crashes', (tester) async {
      final server = _Server()..nowStatus = 404;
      feed = server.feed();
      await pump(tester, const Size(420, 900));
      await feed.refresh();
      await tester.pump();
      expect(find.byKey(const ValueKey('mc-state-unsupported')), findsOneWidget);
      expect(find.text('No Mission Control yet'), findsOneWidget);
      expect(find.textContaining('This server has no Mission Control yet'), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('#513 it polls Now from the start: it is the one home', (tester) async {
      await pump(tester, const Size(400, 860));
      expect(feed.active, isTrue);
      await tester.pumpWidget(const SizedBox());
    });
  });

  group('HomeShell', () {
    // [launch] null: no seam, so the stored setting decides.
    Widget shell(AppHome? launch, {List<ServerConfig> agentServers = const []}) => MaterialApp(
          theme: AppTheme.dark,
          home: HomeShell(
            launchHome: launch == null ? null : () async => launch,
            agentServers: () => agentServers,
            missionControlBuilder: ({required bool startOnSessions}) => Text('mc sessions=$startOnSessions'),
          ),
        );

    testWidgets('a device that never chose opens on Now (#513)', (tester) async {
      await tester.pumpWidget(shell(null));
      await tester.pump();
      await tester.pump();
      expect(find.text('mc sessions=false'), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('a device that chose the sessions home opens on Sessions, inside Mission Control (#513)', (tester) async {
      SharedPreferences.setMockInitialValues({'launch.home': 'sessions'});
      await tester.pumpWidget(shell(null));
      await tester.pump();
      await tester.pump();
      expect(find.text('mc sessions=true'), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
    });

    // Only the sessions list used to load it, and a session screen opened from Mission Control needs it
    // for the agent's name, tint and composer marker.
    testWidgets('a launch loads the agent catalogue itself (#513)', (tester) async {
      const alpha = ServerConfig(name: 'Alpha', baseUrl: 'http://alpha.test:7681', bearerToken: 't');
      AgentCatalog.instance.clear();
      addTearDown(AgentCatalog.instance.clear);
      final asked = <String>[];
      await http.runWithClient(() async {
        await tester.pumpWidget(shell(AppHome.missionControl, agentServers: const [alpha]));
        await tester.pump();
        await tester.pump();
      }, () => MockClient((req) async {
            asked.add(req.url.path);
            return http.Response('{"agents":[{"id":"claude","label":"Claude"}]}', 200);
          }));
      expect(asked, ['/api/agents']);
      expect(AgentCatalog.instance['claude']?.label, 'Claude');
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('hidden, the real sessions list keeps its rail but empties its detail pane', (tester) async {
      await _size(tester, const Size(1400, 900));
      Widget home(bool showPane) => MaterialApp(
            theme: AppTheme.dark,
            home: AdaptiveHome(
              showPane: showPane,
              boardBuilder: (open) => const WorkBoardScreen(onOpenSession: _noOpen, pollInterval: Duration(hours: 1)),
            ),
          );
      await tester.pumpWidget(home(true));
      await tester.pump();
      expect(find.byType(WorkBoardScreen), findsOneWidget);
      await tester.pumpWidget(home(false));
      await tester.pump();
      expect(find.byType(WorkBoardScreen), findsNothing, reason: 'no board poll behind another place');
      expect(find.byType(DashboardScreen), findsOneWidget, reason: 'the rail and its state stay');
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('#513 the real sessions list has no way "into Mission Control" (it is inside it); its New session clears Start work', (tester) async {
      await _size(tester, const Size(420, 900));
      await tester.pumpWidget(MaterialApp(theme: AppTheme.dark, home: const AdaptiveHome()));
      await tester.pump();
      expect(find.byKey(const ValueKey('open-mission-control')), findsNothing);
      final low = tester.getRect(find.byKey(const ValueKey('dashboard-new-session')));
      await tester.pumpWidget(MaterialApp(theme: AppTheme.dark, home: const AdaptiveHome(newSessionLift: 72)));
      await tester.pump();
      final lifted = tester.getRect(find.byKey(const ValueKey('dashboard-new-session')));
      expect(low.top - lifted.top, 72, reason: 'it sits above the corner Start work floats in');
      await tester.pumpWidget(const SizedBox());
    });
  });

  group('Machines', () {
    testWidgets('one machine card per configured server, cluster peers included', (tester) async {
      await _size(tester, const Size(420, 1600));
      const b = ServerConfig(name: 'Beta', baseUrl: 'http://beta.test:7681', bearerToken: 'tb', origin: ServerOrigin.cluster);
      SharedPreferences.setMockInitialValues({
        ServerStore.storageKey: jsonEncode([
          for (final sv in const [_a, b]) {'name': sv.name, 'baseUrl': sv.baseUrl, 'bearerToken': sv.bearerToken},
        ]),
      });
      final store = ServerStore.forTest();
      await store.init();
      final repo = SessionRepository.forTest(
          store: store, clientFactory: (sv) => ApiClient(sv, httpClient: MockClient((_) async => http.Response('{}', 404))));
      await tester.pumpWidget(MaterialApp(
        theme: AppTheme.dark,
        home: Scaffold(
          body: McMachinesView(
            servers: () => const [_a, b],
            client: (sv) => ApiClient(sv, httpClient: MockClient((_) async => http.Response('{}', 404))),
            repository: repo,
            onOpenSession: (_) {},
          ),
        ),
      ));
      await tester.pump();
      expect(find.byKey(const ValueKey('mc-machine-http://alpha.test:7681')), findsOneWidget);
      expect(find.byKey(const ValueKey('mc-machine-http://beta.test:7681')), findsOneWidget);
      expect(find.text('Alpha'), findsOneWidget);
      expect(find.text('Beta'), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
    });
  });

  group('Open on setting', () {
    test('persists under launch.home; anything unknown is the default, Now', () async {
      await LaunchSettings.instance.setHome(AppHome.sessions);
      expect((await SharedPreferences.getInstance()).getString('launch.home'), 'sessions');
      expect(await LaunchSettings.instance.restoreHome(), AppHome.sessions);
      SharedPreferences.setMockInitialValues({'launch.home': 'something-newer'});
      expect(await LaunchSettings.instance.restoreHome(), AppHome.missionControl);
    });

    test('never chosen is Now; a chosen Sessions stays (#513)', () async {
      SharedPreferences.setMockInitialValues({});
      expect(await LaunchSettings.instance.restoreHome(), AppHome.missionControl);
      SharedPreferences.setMockInitialValues({'launch.home': 'sessions'});
      expect(await LaunchSettings.instance.restoreHome(), AppHome.sessions);
    });

    testWidgets('the settings choice shows the default and persists a change, and fits a phone', (tester) async {
      // 412 px: at 360 the test font already overflows the font-size row above it (not this one).
      await _size(tester, const Size(412, 2400));
      final store = ServerStore.forTest();
      await store.init();
      await tester.pumpWidget(MaterialApp(theme: AppTheme.dark, home: SettingsScreen(store: store)));
      await tester.pump();
      await tester.pump();
      final seg = find.byKey(const ValueKey('settings-launch-home'));
      expect(tester.widget<SegmentedButton<AppHome>>(seg).selected, {AppHome.missionControl});
      expect(tester.getRect(seg).right, lessThanOrEqualTo(412), reason: 'under the title, inside the screen');
      expect(tester.getSize(find.text('Open on')).width, greaterThan(100), reason: 'the title is not a sliver');
      await tester.tap(find.descendant(of: seg, matching: find.text('Sessions')));
      await tester.pump();
      await tester.pump();
      expect(tester.widget<SegmentedButton<AppHome>>(seg).selected, {AppHome.sessions});
      expect((await SharedPreferences.getInstance()).getString('launch.home'), 'sessions');
    });
  });
}

/// Whether Browse's Sessions was told it is on screen, at each build.
final List<bool> _visibleSeen = [];

/// What Browse's Sessions is replaced by: a counter (state that must survive a switch)
/// and a switch it was handed.
class _CounterHome extends StatefulWidget {
  const _CounterHome({required this.label, required this.onSwitch});
  final String label;
  final VoidCallback onSwitch;

  @override
  State<_CounterHome> createState() => _CounterHomeState();
}

class _CounterHomeState extends State<_CounterHome> {
  int _n = 0;

  @override
  Widget build(BuildContext context) => Scaffold(
        body: Column(children: [
          Text('${widget.label} $_n'),
          TextButton(key: ValueKey('bump-${widget.label}'), onPressed: () => setState(() => _n++), child: const Text('bump')),
          TextButton(key: ValueKey('switch-${widget.label}'), onPressed: widget.onSwitch, child: const Text('switch')),
        ]),
      );
}
