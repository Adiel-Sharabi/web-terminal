// #589 - Mission Control's one home: project > mission > item, every waiting card placed once where the
// server put it, the "Waiting on you" bar over the server's `order`, the search filter, Open and Message
// on a mission's live sessions, closed sessions and the work nobody runs folded - and the fallback (an
// authority without `/api/mc/home` keeps the Running view). The server owns the placement, so the tests
// feed its answer and read what is on screen.
import 'dart:convert';
import 'dart:io';

import 'package:ai_terminal/api/api_client.dart';
import 'package:ai_terminal/api/mc_models.dart';
import 'package:ai_terminal/api/models.dart';
import 'package:ai_terminal/screens/mission_control/home_view.dart';
import 'package:ai_terminal/screens/mission_control/mc_home.dart';
import 'package:ai_terminal/services/mc_feed.dart';
import 'package:ai_terminal/services/session_selection.dart';
import 'package:ai_terminal/services/ui_events.dart';
import 'package:ai_terminal/theme/app_theme.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

const _a = ServerConfig(name: 'Alpha', baseUrl: 'http://alpha.test:7681', bearerToken: 'ta');

Map<String, dynamic> _now() => jsonDecode(File('test/fixtures/mc_now.json').readAsStringSync()) as Map<String, dynamic>;

/// The Now fixture's two cards: a decision about #41 (session "Fix the login loop") and a wait on Docs.
Map<String, dynamic> _card(int i) => (_now()['answerNow'] as List)[i] as Map<String, dynamic>;

const int _t0 = 1767223080000;
const _pick = 'alpha|s-1|you:pick';
const _look = 'beta|s-9|you:look';

Map<String, dynamic> _session(String id, int depth, {String? parent, String status = 'idle', bool closed = false, Map<String, dynamic>? wait}) => {
      'server': 'Alpha',
      'id': id,
      'name': 'Session $id',
      'status': status,
      'closed': closed,
      'parentId': parent,
      'depth': depth,
      'wait': wait,
    };

/// What the server sends: Web Terminal (two missions; the decision card on the #41 item of the first),
/// Docs (no mission; its wait card is loose on the project), Tactical Map (nothing running, one item).
Map<String, dynamic> _home() => {
      'projects': [
        {
          'id': 'web-terminal',
          'name': 'Web Terminal',
          'owed': 1,
          'running': 2,
          'missions': [
            {
              'id': 'e-ask',
              'name': 'Fix the login loop',
              'server': 'Alpha',
              'machines': ['Alpha', 'Beta'],
              'lastActivity': _t0,
              'state': 'needs-you',
              'doing': 'Waiting for the fix choice',
              'verdict': {'kind': 'legit', 'rule': 'R1', 'text': 'waiting on you: Which fix should ship?'},
              'project': 'web-terminal',
              'owed': 1,
              'sessions': [
                _session('s-1', 0, wait: {'on': 'you', 'what': 'Which fix should ship?'}),
                _session('s-2', 1, parent: 's-1', status: 'working'),
                _session('s-x', 1, parent: 's-1', closed: true),
              ],
              'cards': <Map<String, dynamic>>[],
              'todo': <Map<String, dynamic>>[],
              'items': [
                {'key': 'acme/widgets#41', 'ref': '#41', 'title': 'Login loops after a token refresh', 'stage': 'fixing', 'waitsOn': 'you', 'cards': [_card(0)], 'todo': <Map<String, dynamic>>[]},
                {'key': 'ado:25678', 'ref': 'ado:25678', 'title': 'Parked item', 'station': 'Parked', 'cards': <Map<String, dynamic>>[], 'todo': <Map<String, dynamic>>[]},
              ],
            },
            {
              'id': 'e-move',
              'name': 'Write the tests',
              'server': 'Alpha',
              'machines': ['Alpha'],
              'lastActivity': _t0 - 60000,
              'state': 'moving',
              'doing': 'Running the suite',
              'project': 'web-terminal',
              'owed': 0,
              'sessions': [_session('s-6', 0, status: 'working')],
              'cards': <Map<String, dynamic>>[],
              'todo': <Map<String, dynamic>>[],
              'items': <Map<String, dynamic>>[],
            },
          ],
          'cards': <Map<String, dynamic>>[],
          'todo': <Map<String, dynamic>>[],
          'notRunning': [
            {
              'line': {'id': 'l-auth', 'name': 'Auth', 'project': 'web-terminal', 'kind': 'rules'},
              'items': [
                {'key': '#50', 'ref': '#50', 'title': 'Rate limit the login', 'cls': 'not-started'},
              ],
            },
          ],
        },
        {
          'id': 'docs',
          'name': 'Docs',
          'owed': 1,
          'running': 0,
          'missions': <Map<String, dynamic>>[],
          'cards': [_card(1)],
          'todo': <Map<String, dynamic>>[],
          'notRunning': <Map<String, dynamic>>[],
        },
        {
          'id': 'tactical',
          'name': 'Tactical Map',
          'owed': 0,
          'running': 0,
          'missions': <Map<String, dynamic>>[],
          'cards': <Map<String, dynamic>>[],
          'todo': <Map<String, dynamic>>[],
          'notRunning': [
            {
              'line': null,
              'items': [
                {'key': '#7', 'ref': '#7', 'title': 'Draw the grid', 'cls': 'not-started'},
              ],
            },
          ],
        },
      ],
      'order': [_pick, _look],
      'machines': [
        {'name': 'Alpha', 'live': 4, 'working': 2, 'slots': 10, 'ok': true},
      ],
      'servers': [
        {'name': 'Alpha', 'ok': true},
      ],
      'complete': true,
      'generatedAt': _t0,
    };

class _Server {
  int homeStatus = 200;
  Object? homeBody;
  int homeCalls = 0;

  McFeed feed() => McFeed(
        servers: () => const [_a],
        client: (sv) => ApiClient(sv, httpClient: MockClient((req) async {
          if (req.url.path == '/api/mc/home') {
            homeCalls++;
            if (homeStatus != 200) return http.Response(jsonEncode({'error': 'no'}), homeStatus);
            return http.Response(jsonEncode(homeBody ?? _home()), 200);
          }
          if (req.url.path == '/api/mc/efforts') {
            // The effort page reads the efforts: the first mission is served there too.
            final e = {'id': 'e-ask', 'name': 'Fix the login loop', 'state': 'needs-you', 'sessions': [_session('s-1', 0)]};
            return http.Response(jsonEncode({'efforts': [e], 'idle': []}), 200);
          }
          if (req.url.path == '/api/mc/now') return http.Response(jsonEncode(_now()), 200);
          return http.Response(jsonEncode({'error': 'Not found'}), 404);
        })),
      );
}

Future<void> _size(WidgetTester tester, Size s) async {
  tester.view.physicalSize = s;
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
}

double _top(WidgetTester tester, String key) => tester.getTopLeft(find.byKey(ValueKey(key))).dy;

/// Whether the Waiting bar outlines card [id] (the box keeps its key; only its border colour moves).
bool _focused(WidgetTester tester, String id) {
  final box = tester.widget<DecoratedBox>(find.byKey(ValueKey('mc-home-cardbox-$id')));
  return (box.decoration as BoxDecoration).border!.top.color != Colors.transparent;
}
Finder _k(String key) => find.byKey(ValueKey(key));

void main() {
  setUp(() {
    SharedPreferences.setMockInitialValues({});
    SessionSelection.instance.reset();
  });
  tearDown(() => SessionSelection.instance.reset());

  group('wire', () {
    test('projects, missions, items and the cards placed on each are read; order keeps the server order', () {
      final h = McHome.fromJson(_home());
      expect(h.projects.map((p) => p.id), ['web-terminal', 'docs', 'tactical']);
      final wt = h.projects.first;
      expect(wt.owed, 1);
      expect(wt.running, 2);
      expect(wt.notRunningCount, 1);
      final m = wt.missions.first;
      expect(m.id, 'e-ask');
      expect(m.effort.state, 'needs-you');
      expect(m.project, 'web-terminal');
      expect(m.owed, 1);
      expect(m.cards, isEmpty);
      expect(m.items.first.cards.single.id, _pick);
      expect(m.allCards.map((c) => c.id), [_pick]);
      expect(h.projects[1].cards.single.id, _look);
      expect(h.order, [_pick, _look]);
    });

    test('junk is tolerated: no id is no project or mission; a repeated order id is kept once', () {
      expect(McHome.fromJson(null).projects, isEmpty);
      final h = McHome.fromJson({
        'projects': [
          5,
          {'name': 'no id'},
          {
            'id': 'p',
            'missions': [
              {'name': 'no id'},
              {'id': 'm', 'items': [3, {'key': 'k', 'cards': 'x'}]},
            ],
          },
        ],
        'order': ['a', 'a', 7, ''],
      });
      expect(h.projects.single.name, 'p');
      expect(h.projects.single.running, 1, reason: 'absent: the missions it sent');
      expect(h.projects.single.missions.single.items.single.cards, isEmpty);
      expect(h.order, ['a']);
    });

    test('the search cut: a match keeps its project and mission; the order keeps only what is still shown', () {
      final h = McHome.fromJson(_home());
      expect(identical(h.filtered('  '), h), isTrue, reason: 'a blank query is the home as sent');

      // A mission's name: that mission, whole, under its project.
      var f = h.filtered('tests');
      expect(f.projects.map((p) => p.id), ['web-terminal']);
      expect(f.projects.single.missions.map((m) => m.id), ['e-move']);
      expect(f.projects.single.notRunning, isEmpty);
      expect(f.order, isEmpty);

      // A session's name finds its mission.
      f = h.filtered('session s-2');
      expect(f.projects.single.missions.single.id, 'e-ask');

      // An item's title: the item and its card, under its mission and project; the other item is cut.
      f = h.filtered('token refresh');
      final m = f.projects.single.missions.single;
      expect(m.id, 'e-ask');
      expect(m.items.map((i) => i.item.key), ['acme/widgets#41']);
      expect(f.order, [_pick]);

      // A question's words: the loose card on Docs.
      f = h.filtered('new wording');
      expect(f.projects.map((p) => p.id), ['docs']);
      expect(f.order, [_look]);

      // The words of a project and its thing together.
      f = h.filtered('web parked');
      expect(f.projects.single.missions.single.items.single.item.key, 'ado:25678');

      // A project's name keeps it whole.
      f = h.filtered('tactical');
      expect(f.projects.single.notRunning.single.items.single.key, '#7');

      // Work nobody runs is found by its title.
      f = h.filtered('rate limit');
      expect(f.projects.single.notRunning.single.items.single.key, '#50');

      expect(h.filtered('nothing like this').projects, isEmpty);
    });
  });

  group('the home', () {
    late _Server server;
    late McFeed feed;
    late List<String> answered;
    late List<String> opened;
    late List<String> efforts;
    late List<String> subjects;
    late List<String> messaged;
    late List<String> missionStarts;

    Future<void> pump(WidgetTester tester, {Size size = const Size(1000, 5000)}) async {
      await _size(tester, size);
      answered = [];
      opened = [];
      efforts = [];
      subjects = [];
      messaged = [];
      missionStarts = [];
      await tester.pumpWidget(MaterialApp(
        theme: AppTheme.dark,
        home: Scaffold(
          body: McHomeView(
            feed: feed,
            onAnswer: (c) => answered.add(c.id),
            onOpenSession: opened.add,
            onOpenEffort: efforts.add,
            onOpenSubject: subjects.add,
            onOpenLine: (_) {},
            onStartWork: (_, _) {},
            onStartMission: (m) => missionStarts.add(m.id),
            onMessage: (s) => messaged.add(s.id),
            now: DateTime.fromMillisecondsSinceEpoch(_t0 + 60000),
          ),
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

    testWidgets('projects in the server order; each mission under its project, each card once where it was placed', (tester) async {
      await pump(tester);
      final ys = [for (final id in ['web-terminal', 'docs', 'tactical']) _top(tester, 'mc-home-project-$id')];
      expect(ys[1], greaterThan(ys[0]));
      expect(ys[2], greaterThan(ys[1]));
      expect(_k('mc-home-project-owed-web-terminal'), findsOneWidget);
      expect(_k('mc-home-project-owed-tactical'), findsNothing);
      // The decision card sits under the #41 item of its mission, after the item row, before the next item.
      expect(_k('mc-card-$_pick'), findsOneWidget);
      expect(_top(tester, 'mc-card-$_pick'), greaterThan(_top(tester, 'mc-home-item-acme/widgets#41')));
      expect(_top(tester, 'mc-card-$_pick'), lessThan(_top(tester, 'mc-home-item-ado:25678')));
      // The Docs wait is loose on its project, said so.
      expect(_k('mc-card-$_look'), findsOneWidget);
      expect(_k('mc-home-loose-docs'), findsOneWidget);
      expect(_top(tester, 'mc-card-$_look'), greaterThan(_top(tester, 'mc-home-project-docs')));
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('a card the server placed twice is still drawn once', (tester) async {
      final h = _home();
      ((h['projects'] as List)[1] as Map<String, dynamic>)['cards'] = [_card(1), _card(0)];
      server.homeBody = h;
      await pump(tester);
      expect(_k('mc-card-$_pick'), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('a mission says its state, machines, sessions, what it does, its verdict and Needs you (n)', (tester) async {
      await pump(tester);
      expect(find.descendant(of: _k('mc-home-mission-state-e-ask'), matching: find.text('Needs you')), findsOneWidget);
      expect(find.text('Fix the login loop'), findsWidgets);
      expect(find.descendant(of: _k('mc-home-mission-where-e-ask'), matching: find.textContaining('Alpha · Beta · 2 sessions'), matchRoot: true),
          findsOneWidget);
      expect(find.text('Waiting for the fix choice'), findsOneWidget);
      expect(find.text('legit: waiting on you: Which fix should ship?'), findsOneWidget);
      expect(find.descendant(of: _k('mc-home-mission-owed-e-ask'), matching: find.text('Needs you (1)')), findsOneWidget);
      expect(_k('mc-home-mission-owed-e-move'), findsNothing);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('a mission holding a card is open; one without is folded and opens on a tap', (tester) async {
      await pump(tester);
      expect(_k('mc-home-session-s-1'), findsOneWidget);
      expect(_k('mc-home-session-s-6'), findsNothing, reason: 'nothing waits there: folded');
      await tester.tap(_k('mc-home-mission-name-e-move'));
      await tester.pump();
      expect(_k('mc-home-session-s-6'), findsOneWidget);
      await tester.tap(_k('mc-home-mission-name-e-ask'));
      await tester.pump();
      expect(_k('mc-card-$_pick'), findsNothing, reason: 'folded by the person');
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('a project folds and opens', (tester) async {
      await pump(tester);
      expect(_k('mc-home-mission-e-ask'), findsOneWidget);
      await tester.tap(_k('mc-home-project-name-web-terminal'));
      await tester.pump();
      expect(_k('mc-home-mission-e-ask'), findsNothing);
      await tester.tap(_k('mc-home-project-name-web-terminal'));
      await tester.pump();
      expect(_k('mc-home-mission-e-ask'), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('live sessions have Open and Message; closed ones are folded and have neither', (tester) async {
      await pump(tester);
      await tester.tap(_k('mc-home-session-open-s-2'));
      await tester.tap(_k('mc-home-session-message-s-1'));
      expect(opened, ['s-2']);
      expect(messaged, ['s-1']);
      expect(_k('mc-home-session-s-x'), findsNothing);
      await tester.tap(_k('mc-home-closed-toggle-e-ask'));
      await tester.pump();
      expect(_k('mc-home-session-s-x'), findsOneWidget);
      expect(_k('mc-home-session-open-s-x'), findsNothing);
      expect(_k('mc-home-session-message-s-x'), findsNothing);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('#593 a mission has a + that starts a session in it', (tester) async {
      await pump(tester);
      await tester.tap(_k('mc-home-mission-start-e-ask'));
      expect(missionStarts, ['e-ask']);
      expect(efforts, isEmpty); // the + is not the page
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('a mission opens its page; an item opens its page; the card answers in place', (tester) async {
      await pump(tester);
      await tester.tap(_k('mc-home-mission-open-e-ask'));
      await tester.tap(_k('mc-home-item-ado:25678'));
      expect(efforts, ['e-ask']);
      expect(subjects, ['ado:25678']);
      await tester.tap(find.descendant(of: _k('mc-card-$_look'), matching: _k('mc-card-answer')));
      expect(answered, [_look]);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('the work nobody runs is folded per project', (tester) async {
      await pump(tester);
      expect(_k('mc-home-idle-web-terminal'), findsOneWidget);
      expect(_k('mc-idle-item-#50'), findsNothing);
      await tester.tap(find.descendant(of: _k('mc-home-idle-web-terminal'), matching: _k('mc-idle-toggle')));
      await tester.pump();
      expect(_k('mc-idle-item-#50'), findsOneWidget);
      expect(_k('mc-idle-item-#7'), findsNothing, reason: "another project's stays folded");
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('Waiting on you (N) walks the order: it opens what holds the card and outlines it', (tester) async {
      await pump(tester, size: const Size(1000, 900));
      expect(find.text('Waiting on you (2)'), findsOneWidget);
      // Fold the mission that holds the first card: the bar opens it again.
      await tester.tap(_k('mc-home-mission-name-e-ask'));
      await tester.pump();
      expect(_k('mc-card-$_pick'), findsNothing);
      await tester.tap(_k('mc-home-waiting-next'));
      await tester.pumpAndSettle();
      expect(find.text('Waiting on you (1 of 2)'), findsOneWidget);
      expect(_k('mc-card-$_pick'), findsOneWidget);
      expect(_focused(tester, _pick), isTrue);
      expect(_focused(tester, _look), isFalse);
      final cardState = tester.state(_k('mc-card-$_pick'));
      await tester.tap(_k('mc-home-waiting-next'));
      await tester.pumpAndSettle();
      expect(find.text('Waiting on you (2 of 2)'), findsOneWidget);
      expect(_focused(tester, _look), isTrue);
      expect(_focused(tester, _pick), isFalse);
      expect(identical(tester.state(_k('mc-card-$_pick')), cardState), isTrue,
          reason: 'moving the focus keeps the card it left (a reply being typed, an Undo)');
      final y = _top(tester, 'mc-card-$_look');
      expect(y, inInclusiveRange(0, 900), reason: 'scrolled into view');
      await tester.tap(_k('mc-home-waiting-next'));
      await tester.pumpAndSettle();
      expect(find.text('Waiting on you (1 of 2)'), findsOneWidget, reason: 'it wraps around');
      await tester.tap(_k('mc-home-waiting-prev'));
      await tester.pumpAndSettle();
      expect(find.text('Waiting on you (2 of 2)'), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('nothing owed: no Waiting bar', (tester) async {
      final h = _home();
      h['order'] = <String>[];
      server.homeBody = h;
      await pump(tester);
      expect(_k('mc-home-waiting'), findsNothing);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('the search bar cuts the home live, opens what it keeps, and counts only what is shown', (tester) async {
      await pump(tester);
      await tester.enterText(_k('mc-home-search'), 'tests');
      await tester.pump();
      expect(_k('mc-home-mission-e-move'), findsOneWidget);
      expect(_k('mc-home-session-s-6'), findsOneWidget, reason: 'a match is shown open');
      expect(_k('mc-home-mission-e-ask'), findsNothing);
      expect(_k('mc-home-project-docs'), findsNothing);
      expect(_k('mc-home-waiting'), findsNothing, reason: 'no card matches');
      await tester.enterText(_k('mc-home-search'), 'wording');
      await tester.pump();
      expect(find.text('Waiting on you (1)'), findsOneWidget);
      expect(_k('mc-card-$_look'), findsOneWidget);
      await tester.enterText(_k('mc-home-search'), 'rate limit');
      await tester.pump();
      expect(_k('mc-idle-item-#50'), findsOneWidget, reason: 'a match in the work nobody runs is shown, not folded');
      await tester.enterText(_k('mc-home-search'), 'zzz');
      await tester.pump();
      expect(find.text('Nothing matches "zzz".'), findsOneWidget);
      await tester.tap(_k('mc-home-search-clear'));
      await tester.pump();
      expect(_k('mc-home-project-tactical'), findsOneWidget);
      expect(find.text('Waiting on you (2)'), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
    });

    // #649 - the home holds what it shows while a card is on screen.
    Map<String, dynamic> project(Map<String, dynamic> h, String id) =>
        (h['projects'] as List).cast<Map<String, dynamic>>().firstWhere((p) => p['id'] == id);

    testWidgets('#649 a poll never removes or moves a card on screen: a dropped one stays, dimmed, a new one waits behind the pill',
        (tester) async {
      await pump(tester);
      final top = _top(tester, 'mc-home-cardbox-$_look');
      expect(_k('mc-home-latest'), findsNothing);
      // The server answers: the pick card is gone (answered), and a new card came up before the look card.
      final h = _home();
      final web = project(h, 'web-terminal');
      ((((web['missions'] as List)[0] as Map)['items'] as List)[0] as Map)['cards'] = <Map<String, dynamic>>[];
      (project(h, 'docs')['cards'] as List).insert(0, {..._card(1), 'id': 'beta|s-9|you:new', 'title': 'A new question'});
      server.homeBody = h;
      await feed.refresh();
      await tester.pump();
      expect(_k('mc-home-cardbox-$_pick'), findsOneWidget, reason: 'the card answered stays where it was');
      expect(find.descendant(of: _k('mc-home-cardbox-$_pick'), matching: _k('mc-card-dim')).evaluate().map((e) => (e.widget as Opacity).opacity),
          [0.5], reason: 'dimmed, at the same height');
      expect(find.descendant(of: _k('mc-home-cardbox-$_pick'), matching: _k('mc-card-gone')), findsOneWidget, reason: '#661 it says why');
      expect(
          tester.widget<ButtonStyleButton>(find.descendant(of: _k('mc-home-cardbox-$_pick'), matching: _k('mc-card-answer'))).onPressed, isNull);
      expect(tester.widget<Opacity>(find.descendant(of: _k('mc-home-cardbox-$_look'), matching: _k('mc-card-dim'))).opacity, 1);
      expect(_k('mc-home-cardbox-beta|s-9|you:new'), findsNothing, reason: 'a new card waits behind the pill');
      expect(find.text('1 new · 1 done - show the latest'), findsOneWidget);
      expect(_top(tester, 'mc-home-cardbox-$_look'), top, reason: 'nothing on screen moved');
      // The pill shows the server's list.
      await tester.tap(_k('mc-home-latest'));
      await tester.pump();
      expect(_k('mc-home-cardbox-$_pick'), findsNothing);
      expect(_k('mc-home-cardbox-beta|s-9|you:new'), findsOneWidget);
      expect(_k('mc-home-latest'), findsNothing);
      await tester.pumpWidget(const SizedBox());
    });

    // #661 - an older server renames a card at every report; a question can change under the person.
    testWidgets('#661 a renamed card stays in its place and answers with the NEW id; a changed one shows both wordings', (tester) async {
      await pump(tester);
      final top = _top(tester, 'mc-home-cardbox-$_look');
      final h = _home();
      (project(h, 'docs')['cards'] as List)[0] = {..._card(1), 'id': 'beta|s-9|you:look2'};
      server.homeBody = h;
      await feed.refresh();
      await tester.pump();
      final box = _k('mc-home-cardbox-$_look');
      expect(box, findsOneWidget, reason: 'the place is the held card');
      expect(find.descendant(of: box, matching: _k('mc-card-gone')), findsNothing);
      expect(find.descendant(of: box, matching: _k('mc-card-changed')), findsNothing);
      expect(_top(tester, 'mc-home-cardbox-$_look'), top);
      await tester.tap(find.descendant(of: box, matching: _k('mc-card-answer')));
      expect(answered, ['beta|s-9|you:look2']);
      // Now the question itself changes.
      final h2 = _home();
      (project(h2, 'docs')['cards'] as List)[0] = {..._card(1), 'id': 'beta|s-9|you:look3', 'what': 'Which wording: short or long?'};
      server.homeBody = h2;
      await feed.refresh();
      await tester.pump();
      expect(find.descendant(of: box, matching: _k('mc-card-changed')), findsOneWidget);
      expect(tester.widget<Text>(find.descendant(of: box, matching: _k('mc-card-old'))).data, 'Check the new wording');
      expect(find.descendant(of: box, matching: find.text('Which wording: short or long?')), findsOneWidget);
      expect(find.descendant(of: box, matching: find.text('Check the new wording')), findsOneWidget, reason: 'only the struck-out line');
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('#649 Refresh (a read asked to show) takes the latest; a home with no card on screen follows the server at once',
        (tester) async {
      server.homeBody = {..._home(), 'projects': <Map<String, dynamic>>[], 'order': <String>[]};
      await pump(tester);
      expect(_k('mc-home-cardbox-$_pick'), findsNothing);
      server.homeBody = null; // the fixture: two cards
      await feed.refresh();
      await tester.pump();
      expect(_k('mc-home-cardbox-$_pick'), findsOneWidget, reason: 'no card was on screen: nothing to hold');
      server.homeBody = {..._home(), 'projects': <Map<String, dynamic>>[], 'order': <String>[]};
      await feed.refresh();
      await tester.pump();
      expect(_k('mc-home-cardbox-$_pick'), findsOneWidget, reason: 'held');
      await feed.refresh(show: true);
      await tester.pump();
      expect(_k('mc-home-cardbox-$_pick'), findsNothing, reason: 'Refresh shows the latest');
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('a failed read keeps the last home on screen and says why it is old', (tester) async {
      await pump(tester);
      server.homeStatus = 500;
      await feed.refresh();
      await tester.pump();
      expect(feed.home, isNotNull);
      expect(feed.homeMessage, startsWith('The home could not be read'));
      expect(_k('mc-stale'), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
    });
  });

  group('Mission Control picks the home, else the Running view', () {
    late _Server server;
    late McFeed feed;

    Future<void> pump(WidgetTester tester) async {
      await _size(tester, const Size(1400, 2400));
      await tester.pumpWidget(MaterialApp(
        theme: AppTheme.dark,
        home: MissionControlHome(feed: feed, onShowSessionsHome: () {}),
      ));
      await feed.refresh();
      await tester.pump();
      await tester.pump();
    }

    setUp(() {
      server = _Server();
      feed = server.feed();
    });
    tearDown(() => feed.dispose());

    testWidgets('an authority that sends the home: the home', (tester) async {
      await pump(tester);
      expect(_k('mc-home-list'), findsOneWidget);
      expect(_k('mc-running-list'), findsNothing);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('an older authority (404): the Running view, not asked again every poll', (tester) async {
      server.homeStatus = 404;
      await pump(tester);
      expect(feed.home, isNull);
      expect(_k('mc-running-list'), findsOneWidget);
      expect(_k('mc-home-list'), findsNothing);
      final before = server.homeCalls;
      await feed.refresh();
      expect(server.homeCalls, before, reason: 'a 404 is left alone for a while');
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('an answer without an order list is no home (Now has projects too): the Running view', (tester) async {
      server.homeBody = _now(); // Now has a projects list too: without an order it is no home
      await pump(tester);
      expect(feed.home, isNull);
      expect(_k('mc-running-list'), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('a mission opens its effort page over the home; Back returns to the home', (tester) async {
      await pump(tester);
      await tester.tap(_k('mc-home-mission-open-e-ask'));
      await tester.pumpAndSettle();
      expect(_k('mc-effort-page'), findsOneWidget);
      // #593 - the page has the mission's +: it opens Start work for this mission.
      await tester.tap(_k('mc-effort-start'));
      await tester.pumpAndSettle();
      expect(_k('mc-start-sheet'), findsOneWidget);
      expect(find.textContaining('In mission '), findsOneWidget);
      Navigator.of(tester.element(_k('mc-start-sheet'))).pop();
      await tester.pumpAndSettle();
      await tester.tap(find.byType(BackButton));
      await tester.pumpAndSettle();
      expect(_k('mc-home-list'), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('#608 crossing the wide/narrow breakpoint keeps the open sub-page as the screen', (tester) async {
      await pump(tester);
      await tester.tap(_k('mc-home-mission-open-e-ask'));
      await tester.pumpAndSettle();
      expect(UiEvents.instance.current, 'mc-effort');
      for (final width in [600.0, 1400.0]) {
        tester.view.physicalSize = Size(width, 2400);
        await tester.pumpAndSettle();
        expect(_k(width < 900 ? 'mc-home-narrow' : 'mc-home-wide'), findsOneWidget);
        expect(_k('mc-effort-page'), findsOneWidget);
        expect(UiEvents.instance.current, 'mc-effort', reason: 'at $width px');
      }
      await tester.pumpWidget(const SizedBox());
    });
  });
}
