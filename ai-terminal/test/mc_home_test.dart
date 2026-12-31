// #589 / #662 - Mission Control's one home, "Now": the counts, every waiting card flat in the server's
// `order`, one row per live work item (`now.rows`) with its doing line, session, pill and menu, the rest
// folded into one line, the search - and what shows with no home (why there is none). The server owns the order, the rows and the pills, so the tests feed its answer and read
// what is on screen.
import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:ai_terminal/api/api_client.dart';
import 'package:ai_terminal/api/mc_models.dart';
import 'package:ai_terminal/api/models.dart';
import 'package:ai_terminal/screens/mission_control/home_view.dart';
import 'package:ai_terminal/screens/mission_control/mc_home.dart';
import 'package:ai_terminal/screens/mission_control/mc_cards.dart';
import 'package:ai_terminal/screens/mission_control/question_panel.dart';
import 'package:ai_terminal/screens/mission_control/sessions_home_view.dart';
import 'package:ai_terminal/services/mc_feed.dart';
import 'package:ai_terminal/services/mc_freshness.dart';
import 'package:ai_terminal/services/session_repository.dart';
import 'package:ai_terminal/services/mc_since.dart';
import 'package:ai_terminal/screens/mission_control/home_parts.dart' show mcFreshnessWords;
import 'package:ai_terminal/services/session_selection.dart';
import 'package:ai_terminal/services/ui_events.dart';
import 'package:ai_terminal/theme/app_theme.dart';
import 'package:flutter/foundation.dart';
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
      'now': {
        'rows': [
          {
            'key': 'acme/widgets#41',
            'ref': '#41',
            'title': 'Login loops after a token refresh',
            'doing': 'Waiting for the fix choice',
            'stage': 'fixing',
            'session': {'id': 's-1', 'name': 'Session s-1', 'server': 'Alpha', 'status': 'idle', 'waitOn': 'you'},
            'mission': {'id': 'e-ask', 'name': 'Fix the login loop', 'project': 'web-terminal'},
            'pill': 'you',
          },
          {
            'key': null,
            'doing': 'Running the suite',
            'session': {'id': 's-6', 'name': 'Session s-6', 'server': 'Alpha', 'status': 'working'},
            'mission': {'id': 'e-move', 'name': 'Write the tests', 'project': 'web-terminal'},
            'pill': 'working',
          },
          {'key': 'ado:9', 'ref': 'ado:9', 'title': 'In review', 'mission': {'id': 'e-ask', 'name': 'Fix the login loop'}, 'pill': 'in-review'},
          {'key': 'ado:10', 'ref': 'ado:10', 'title': 'Newer', 'mission': {'id': 'e-ask', 'name': 'Fix the login loop'}, 'pill': 'new-pill'},
        ],
        'counts': {'owed': 2, 'rows': 4, 'stuck': 0},
        'rest': {'finished': 0, 'waitsTest': 0, 'notStarted': 2, 'stranded': 0, 'closedSessions': 1},
      },
      'machines': [
        {'name': 'Alpha', 'live': 4, 'working': 2, 'slots': 10, 'ok': true},
      ],
      'servers': [
        {'name': 'Alpha', 'ok': true},
      ],
      'complete': true,
      'generatedAt': _t0,
    };

/// A repository that says the app is in the foreground - a feed polls only then - without starting any timer of its own.
class _ForegroundRepo extends SessionRepository {
  _ForegroundRepo() : super.forTest();

  @override
  bool get isForeground => true;
}

class _Server {
  int homeStatus = 200;
  Object? homeBody;
  int homeCalls = 0;

  /// #793 - when set, `GET /api/mc/now` answers only once it completes (a read still out).
  Completer<void>? nowGate;

  /// The cards the app put off with Later: what the server was asked.
  final laters = <String>[];

  /// What the server does with a Later (the real one drops the card from the home at once).
  void Function(String id)? onLater;

  /// #513 - what `GET /api/mc/sessions` answers (the missions); read only when Now groups by mission.
  int sessionsCalls = 0;

  McFeed feed({DateTime Function()? clock}) => McFeed(servers: () => const [_a], clock: clock ?? DateTime.now, client: client);

  ApiClient client(ServerConfig sv) => ApiClient(sv, httpClient: MockClient((req) async {
          if (req.url.path == '/api/mc/sessions') {
            sessionsCalls++;
            return http.Response(File('test/fixtures/mc_sessions.json').readAsStringSync(), 200);
          }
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
          if (req.url.path == '/api/mc/later') {
            final id = (jsonDecode(req.body) as Map<String, dynamic>)['cardId'] as String;
            laters.add(id);
            onLater?.call(id);
            return http.Response(jsonEncode({'ok': true}), 200);
          }
          if (req.url.path == '/api/mc/now') {
            await nowGate?.future;
            // A card put off leaves every list the server sends (#718: one still listed did not hold).
            final now = _now();
            (now['answerNow'] as List).removeWhere((c) => laters.contains((c as Map)['id']));
            return http.Response(jsonEncode(now), 200);
          }
          return http.Response(jsonEncode({'error': 'Not found'}), 404);
        }));
}

Future<void> _size(WidgetTester tester, Size s) async {
  tester.view.physicalSize = s;
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
}

double _top(WidgetTester tester, String key) => tester.getTopLeft(find.byKey(ValueKey(key))).dy;

Finder _k(String key) => find.byKey(ValueKey(key));

void main() {
  // #715: McFeed reads its cold-launch cache from the store before its first ask.
  setUp(() => SharedPreferences.setMockInitialValues({}));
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

    test('#662 now: rows, counts and the rest are read; junk rows are dropped; an older server sends none', () {
      final n = McHome.fromJson(_home()).now!;
      expect(n.rows.map((r) => r.key), ['acme/widgets#41', null, 'ado:9', 'ado:10']);
      final r = n.rows.first;
      expect(r.heading, '#41  Login loops after a token refresh');
      expect(r.doing, 'Waiting for the fix choice');
      expect(r.stage, 'fixing');
      expect(r.session!.id, 's-1');
      expect(r.session!.waitOn, 'you');
      expect(r.mission!.id, 'e-ask');
      expect(r.pill, 'you');
      expect(n.rows[1].heading, 'Write the tests', reason: 'a mission row is titled by its mission');
      expect(n.counts.owed, 2);
      expect(n.counts.rows, 4);
      expect(n.rest.notStarted, 2);
      expect(n.rest.closedSessions, 1);
      expect(McHome.fromJson({}).now, isNull);
      final j = McHomeNow.fromJson({
        'rows': [5, {'key': null}, {'key': 'k'}, {'mission': {'id': 'm'}}],
        'counts': 'x',
      })!;
      expect(j.rows.map((r) => r.key ?? r.mission!.id), ['k', 'm']);
      expect(j.rows.first.pill, 'waiting');
      expect(j.counts.owed, 0);
      // The search cuts the rows by their words.
      expect(McHome.fromJson(_home()).filtered('tests').now!.rows.map((r) => r.mission!.id), ['e-move']);
      expect(mcNowPillLabel('in-review'), 'In review');
      expect(mcNowPillLabel('you'), 'Needs you');
      expect(mcNowPillLabel('later-kind'), 'later-kind');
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

    Future<void> pump(WidgetTester tester, {Size size = const Size(599, 5000)}) async {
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

    testWidgets('Now: the counts, then every card flat in the order, then one row per live work item', (tester) async {
      await pump(tester);
      expect(find.descendant(of: _k('mc-home-counts'), matching: find.text('2 waiting on you · 4 in progress'), matchRoot: true), findsOneWidget);
      expect(_k('mc-card-$_pick'), findsOneWidget);
      expect(_k('mc-card-$_look'), findsOneWidget);
      expect(_top(tester, 'mc-home-needs-title'), lessThan(_top(tester, 'mc-card-$_pick')));
      expect(_top(tester, 'mc-card-$_pick'), lessThan(_top(tester, 'mc-card-$_look')), reason: 'the server order');
      expect(_top(tester, 'mc-card-$_look'), lessThan(_top(tester, 'mc-home-progress-title')));
      expect(_top(tester, 'mc-home-row-acme/widgets#41'), lessThan(_top(tester, 'mc-home-row-mission:e-move')));
      // No project > mission tree, no Waiting bar.
      expect(_k('mc-home-mission-e-ask'), findsNothing);
      expect(_k('mc-home-waiting'), findsNothing);
      await tester.pumpWidget(const SizedBox());
    });

    // #709: the strip sits at the top of Now, once, and only after a while away.
    testWidgets('since you looked: the strip heads Now when the person was away and cards came since', (tester) async {
      SharedPreferences.setMockInitialValues({
        kMcSinceKey: jsonEncode({'at': DateTime.now().subtract(const Duration(hours: 3)).millisecondsSinceEpoch, 'owed': <String>[], 'pills': <String, String>{}, 'finished': 0}),
      });
      await pump(tester);
      // The strip mounts with the first answer, so it judges the next live read (the poll).
      await feed.refresh();
      await tester.pump();
      expect(_k('mc-since-strip'), findsOneWidget);
      expect(tester.widget<Text>(_k('mc-since-text')).textSpan!.toPlainText(), contains('2 new questions'));
      expect(_top(tester, 'mc-since-strip'), lessThan(_top(tester, 'mc-home-needs-title')));
      await tester.tap(_k('mc-since-dismiss'));
      await tester.pump();
      expect(_k('mc-since-strip'), findsNothing);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('since you looked: nothing on a first open', (tester) async {
      SharedPreferences.setMockInitialValues({});
      await pump(tester);
      await tester.pump();
      expect(_k('mc-since-strip'), findsNothing);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('the order first, then the cards it does not list, each once', (tester) async {
      final h = _home();
      h['order'] = [_look];
      ((h['projects'] as List)[1] as Map<String, dynamic>)['cards'] = [_card(1), _card(0)];
      server.homeBody = h;
      await pump(tester);
      expect(_k('mc-card-$_pick'), findsOneWidget);
      expect(_top(tester, 'mc-card-$_look'), lessThan(_top(tester, 'mc-card-$_pick')));
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('nothing owed: the header says so and Needs you is gone', (tester) async {
      final h = _home();
      h['order'] = <String>[];
      for (final p in (h['projects'] as List).cast<Map<String, dynamic>>()) {
        p['cards'] = <Object>[];
        for (final m in (p['missions'] as List).cast<Map<String, dynamic>>()) {
          for (final i in (m['items'] as List).cast<Map<String, dynamic>>()) {
            i['cards'] = <Object>[];
          }
        }
      }
      final now = h['now'] as Map<String, dynamic>;
      h['now'] = {...now, 'rows': <Object>[], 'counts': {...(now['counts'] as Map<String, dynamic>), 'owed': 0, 'rows': 0}};
      server.homeBody = h;
      await pump(tester);
      expect(find.descendant(of: _k('mc-home-counts'), matching: find.text('Nothing waits on you'), matchRoot: true), findsOneWidget);
      expect(_k('mc-card-$_pick'), findsNothing);
      expect(_k('mc-card-$_look'), findsNothing);
      expect(_k('mc-home-now-empty'), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('a row: its item, what it does, its session and the pill the server chose', (tester) async {
      await pump(tester);
      const r = 'acme/widgets#41';
      expect(tester.widget<Text>(_k('mc-home-row-title-$r')).data, '#41  Login loops after a token refresh');
      expect(tester.widget<Text>(_k('mc-home-row-doing-$r')).data, 'Waiting for the fix choice');
      expect(tester.widget<Text>(_k('mc-home-row-where-$r')).data, 'Session s-1 · Alpha');
      expect(find.descendant(of: _k('mc-home-row-pill-$r'), matching: find.text('Needs you')), findsOneWidget);
      // A live mission that holds no live item: its own row, titled by the mission.
      expect(tester.widget<Text>(_k('mc-home-row-title-mission:e-move')).data, 'Write the tests');
      expect(find.descendant(of: _k('mc-home-row-pill-mission:e-move'), matching: find.text('Working')), findsOneWidget);
      expect(find.descendant(of: _k('mc-home-row-pill-ado:9'), matching: find.text('In review')), findsOneWidget);
      expect(find.descendant(of: _k('mc-home-row-pill-ado:10'), matching: find.text('new-pill')), findsOneWidget, reason: 'an unknown pill as sent');
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('a tap opens the item, or the mission when it holds none; the menu opens, messages and starts', (tester) async {
      await pump(tester);
      await tester.tap(_k('mc-home-row-tap-acme/widgets#41'));
      await tester.tap(_k('mc-home-row-tap-mission:e-move'));
      expect(subjects, ['acme/widgets#41']);
      expect(efforts, ['e-move']);
      Future<void> pick(String row, String what) async {
        await tester.tap(_k('mc-home-row-menu-$row'));
        await tester.pumpAndSettle();
        await tester.tap(_k('mc-home-row-$what-$row'));
        await tester.pumpAndSettle();
      }

      await pick('acme/widgets#41', 'open');
      await pick('acme/widgets#41', 'mission');
      await pick('acme/widgets#41', 'message');
      await pick('mission:e-move', 'start');
      expect(opened, ['s-1']);
      expect(efforts, ['e-move', 'e-ask']);
      expect(messaged, ['s-1']);
      expect(missionStarts, ['e-move']);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('the card answers in place: options and context show without a tap; the rest of its tools are under More',
        (tester) async {
      await pump(tester);
      final pick = _k('mc-card-$_pick');
      expect(tester.widget<Text>(find.descendant(of: pick, matching: _k('mc-card-heading'))).data, 'Which fix should ship?');
      expect(find.descendant(of: pick, matching: _k('mc-card-opt-1')), findsOneWidget);
      expect(find.descendant(of: pick, matching: _k('mc-card-opt-consequence-0')), findsOneWidget);
      expect(find.descendant(of: pick, matching: _k('mc-card-decision-context')), findsOneWidget);
      expect(find.descendant(of: pick, matching: _k('mc-card-expand')), findsNothing);
      expect(find.descendant(of: pick, matching: _k('mc-card-todo')), findsNothing, reason: 'under More');
      await tester.tap(find.descendant(of: pick, matching: _k('mc-card-more')));
      await tester.pumpAndSettle();
      expect(_k('mc-card-todo'), findsOneWidget);
      await tester.tapAt(Offset.zero);
      await tester.pumpAndSettle();
      // A wait answers nowhere on its face: Answer is a button of its own.
      await tester.tap(find.descendant(of: _k('mc-card-$_look'), matching: _k('mc-card-answer')));
      expect(answered, [_look]);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('everything else is one folded line; Show opens the machines, the work nobody runs and the closed sessions',
        (tester) async {
      await pump(tester);
      expect(tester.widget<Text>(_k('mc-home-rest-line')).data, '2 not started · 1 closed sessions');
      expect(_k('mc-home-idle-web-terminal'), findsNothing);
      expect(_k('mc-machine-chips'), findsNothing);
      await tester.tap(_k('mc-home-rest-toggle'));
      await tester.pump();
      expect(_k('mc-machine-chips'), findsOneWidget);
      expect(_k('mc-home-idle-web-terminal'), findsOneWidget);
      expect(_k('mc-home-idle-tactical'), findsOneWidget);
      expect(_k('mc-home-closed-s-x'), findsOneWidget);
      await tester.tap(find.descendant(of: _k('mc-home-idle-web-terminal'), matching: _k('mc-idle-toggle')));
      await tester.pump();
      expect(_k('mc-idle-item-#50'), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('an older server sends no rows: it says so', (tester) async {
      server.homeBody = {..._home()}..remove('now');
      await pump(tester);
      expect(_k('mc-home-now-old'), findsOneWidget);
      expect(_k('mc-card-$_pick'), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('the search opens from the header and cuts cards, rows and the rest live; closing it clears it', (tester) async {
      await pump(tester);
      expect(_k('mc-home-search'), findsNothing);
      await tester.tap(_k('mc-home-search-toggle'));
      await tester.pump();
      await tester.enterText(_k('mc-home-search'), 'tests');
      await tester.pump();
      expect(_k('mc-home-row-mission:e-move'), findsOneWidget);
      expect(_k('mc-home-row-acme/widgets#41'), findsNothing);
      expect(_k('mc-card-$_pick'), findsNothing);
      expect(_k('mc-card-$_look'), findsNothing);
      await tester.enterText(_k('mc-home-search'), 'wording');
      await tester.pump();
      expect(_k('mc-card-$_look'), findsOneWidget);
      expect(_k('mc-card-$_pick'), findsNothing);
      await tester.enterText(_k('mc-home-search'), 'rate limit');
      await tester.pump();
      expect(_k('mc-idle-item-#50'), findsOneWidget, reason: 'a match in the work nobody runs is shown, not folded');
      await tester.enterText(_k('mc-home-search'), 'zzz');
      await tester.pump();
      expect(find.text('Nothing in progress matches "zzz".'), findsOneWidget);
      await tester.tap(_k('mc-home-search-toggle'));
      await tester.pump();
      expect(_k('mc-home-search'), findsNothing);
      expect(_k('mc-card-$_pick'), findsOneWidget);
      expect(_k('mc-home-row-acme/widgets#41'), findsOneWidget);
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

    testWidgets('#719 a card put off with Later keeps its slot on the held home as its folded row; the pill shows the server\'s list',
        (tester) async {
      await pump(tester);
      final top = _top(tester, 'mc-home-cardbox-$_look');
      final pickBox = _k('mc-home-cardbox-$_pick');
      // The server hides the card the moment it takes the Later, and its session asks the next question:
      // that one has the same session, so without the put-off gate it would take the slot of the row.
      server.onLater = (id) {
        final h = _home();
        ((((project(h, 'web-terminal')['missions'] as List)[0] as Map)['items'] as List)[0] as Map)['cards'] = [
          {
            ..._card(0),
            'id': 'alpha|s-1|you:next',
            'what': 'And the queue?',
            'decision': {..._card(0)['decision'] as Map<String, dynamic>, 'question': 'Which queue?'},
          },
        ];
        server.homeBody = h;
      };
      await tester.tap(find.descendant(of: pickBox, matching: _k('mc-card-later')));
      await tester.pumpAndSettle();
      await tester.tap(_k('mc-later-2'));
      await tester.pumpAndSettle();
      expect(server.laters, [_pick]);
      expect(_k('mc-home-cardbox-$_pick'), findsOneWidget, reason: 'the card put off keeps its slot: nothing below it jumps');
      expect(find.descendant(of: _k('mc-home-cardbox-$_pick'), matching: _k('mc-card-put-off')), findsOneWidget);
      expect(find.textContaining('Later: hidden for 2 hours'), findsOneWidget);
      expect(_k('mc-card-gone'), findsNothing, reason: 'it was put off, not dropped under the person: no "gone" tag');
      expect(_top(tester, 'mc-home-cardbox-$_look'), lessThan(top), reason: 'the card folded to a row: what is below moves up, once');
      expect(_top(tester, 'mc-home-cardbox-$_look'), greaterThan(_top(tester, 'mc-home-cardbox-$_pick')));
      expect(_k('mc-home-cardbox-alpha|s-1|you:next'), findsNothing, reason: 'the next question waits behind the pill');
      expect(find.text('1 new · 1 done - show the latest'), findsOneWidget);
      await tester.tap(_k('mc-home-latest'));
      await tester.pump();
      expect(_k('mc-home-cardbox-$_pick'), findsNothing);
      expect(_k('mc-home-latest'), findsNothing);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('a poll that changes no card shows no pill, however old the screen; the rows are the latest',
        (tester) async {
      await pump(tester);
      final top = _top(tester, 'mc-home-cardbox-$_look');
      // Two minutes later the same cards, but a running item moved on and the counts changed.
      final h = _home();
      final rows = ((h['now'] as Map)['rows'] as List).cast<Map<String, dynamic>>();
      rows[1]['doing'] = 'Reading the results';
      rows.removeLast();
      ((h['now'] as Map)['counts'] as Map)['rows'] = 3;
      h['generatedAt'] = _t0 + 120000;
      server.homeBody = h;
      await feed.refresh();
      await tester.pump();
      expect(_k('mc-home-latest'), findsNothing, reason: 'no card is new or done: an arrow would promise news that is not there');
      expect(find.text('Reading the results'), findsOneWidget, reason: 'the rows below the cards are drawn live');
      expect(_k('mc-home-row-ado:10'), findsNothing);
      expect(find.textContaining('3 in progress'), findsOneWidget);
      expect(_top(tester, 'mc-home-cardbox-$_look'), top, reason: 'the cards above did not move');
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

  // #708 - which machine's data on Now is old or unreachable, one chip each.
  group('per-machine freshness', () {
    // The screen's clock is _t0 + 1 min; the feed's is 2 min earlier, so a machine heard at its first read
    // was heard 3 min ago.
    final heardAt = DateTime.fromMillisecondsSinceEpoch(_t0 - 120000);
    var clockNow = heardAt;
    Map<String, dynamic> homeWith(List<(String, bool)> servers) =>
        {..._home(), 'servers': [for (final (n, ok) in servers) {'name': n, 'ok': ok}]};
    late _Server server;
    late McFeed feed;
    setUp(() {
      server = _Server();
      clockNow = heardAt;
      feed = server.feed(clock: () => clockNow);
    });
    tearDown(() => feed.dispose());

    Future<void> pump(WidgetTester tester) async {
      await _size(tester, const Size(1000, 5000));
      await tester.pumpWidget(MaterialApp(
        theme: AppTheme.dark,
        home: Scaffold(
          body: McHomeView(
            feed: feed,
            onAnswer: (_) {},
            onOpenSession: (_) {},
            onOpenEffort: (_) {},
            onOpenSubject: (_) {},
            onOpenLine: (_) {},
            onStartWork: (_, _) {},
            onStartMission: (_) {},
            onMessage: (_) {},
            now: DateTime.fromMillisecondsSinceEpoch(_t0 + 60000),
          ),
        ),
      ));
      await feed.refresh();
      await tester.pump();
    }

    testWidgets('every machine read fresh: no chip', (tester) async {
      server.homeBody = homeWith([('Alpha', true), ('Beta', true)]);
      await pump(tester);
      expect(_k('mc-freshness-chips'), findsNothing);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('a machine that never answered is unreachable; the one that did has no chip', (tester) async {
      server.homeBody = homeWith([('Alpha', true), ('Beta', false)]);
      await pump(tester);
      expect(find.text('Beta unreachable'), findsOneWidget);
      expect(_k('mc-freshness-Alpha'), findsNothing);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('a machine that stops answering says when it was last heard', (tester) async {
      server.homeBody = homeWith([('Alpha', true), ('Beta', true)]);
      await pump(tester);
      expect(_k('mc-freshness-chips'), findsNothing);
      // A later read (the screen's clock is 3 min after the first) that Beta does not answer: it is the FIRST
      // read that heard it, not this one.
      clockNow = heardAt.add(const Duration(minutes: 1));
      server.homeBody = homeWith([('Alpha', true), ('Beta', false)]);
      await feed.refresh();
      await tester.pump();
      expect(find.text('Beta unreachable - last heard 3 min ago'), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
    });

    // #793 - an old read of the whole home is the banner's to say: no "<machine> 3 min old" chip per machine
    // (six identical chips read as six machines cut off). A machine that did not answer keeps its chip.
    testWidgets('a home read that failed shows the banner, and no per-machine chip for the machines that answered', (tester) async {
      server.homeBody = homeWith([('Alpha', true), ('Beta', false)]);
      await pump(tester);
      server.homeStatus = 500;
      await feed.refresh();
      await tester.pump();
      expect(feed.homeMessage, isNotNull);
      expect(find.byType(McStaleBanner), findsWidgets);
      // The banner's age is the home's own read, not the Now read that just succeeded (review of #793).
      expect(feed.homeReceivedAt, heardAt);
      expect(feed.receivedAt!.isAfter(heardAt), isTrue);
      final banner = tester.widget<McStaleBanner>(
          find.byWidgetPredicate((w) => w is McStaleBanner && w.message == feed.homeMessage));
      expect(banner.at, heardAt);
      expect(_k('mc-freshness-Alpha'), findsNothing);
      expect(find.textContaining('min old'), findsNothing);
      expect(_k('mc-freshness-Beta'), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
    });

    test('the rule and the words', () {
      final t = DateTime(2026, 12, 18, 12);
      final servers = [const McServerState('A', true), const McServerState('B', false)];
      final out = mcFreshness(servers: servers, heard: {'B': t});
      expect([for (final f in out) f.name], ['B']);
      expect(out.single.heardAt, t);
      expect(mcFreshnessWords(mcFreshness(servers: servers, heard: const {}).single, now: t), 'B unreachable');
      expect(mcFreshnessWords(McMachineFreshness('B', t), now: t), 'B unreachable - last heard just now');
      expect(mcFreshnessWords(McMachineFreshness('B', t), now: t.add(const Duration(hours: 2))), 'B unreachable - last heard 2 h ago');
    });
  });

  // #793 - the Refresh button used to fire and say nothing: a press could not be told from no press.
  group('the Refresh button', () {
    late _Server server;
    late McFeed feed;
    setUp(() {
      server = _Server();
      feed = server.feed();
    });
    tearDown(() => feed.dispose());

    Future<void> pump(WidgetTester tester) => tester.pumpWidget(MaterialApp(
          theme: AppTheme.dark,
          home: Scaffold(appBar: AppBar(actions: [McRefreshButton(feed: feed)])),
        ));

    testWidgets('a spinner while the read is out, then it says the list is up to date', (tester) async {
      final gate = server.nowGate = Completer<void>();
      await pump(tester);
      await tester.tap(_k('mc-refresh'));
      await tester.pump();
      expect(_k('mc-refresh-busy'), findsOneWidget);
      // A second press while it is out asks nothing more.
      await tester.tap(_k('mc-refresh'));
      await tester.pump();
      gate.complete();
      await tester.pump();
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 300));
      expect(_k('mc-refresh-busy'), findsNothing);
      expect(find.text('Up to date'), findsOneWidget);
      expect(server.homeCalls, 1);
      await tester.pumpWidget(const SizedBox());
      await tester.pump(const Duration(seconds: 3));
    });

    testWidgets('a read that failed says why, in the banner\'s words', (tester) async {
      // A home read failing is "old" only once one was read: the first read succeeds, the Refresh one does not.
      await pump(tester);
      await feed.refresh();
      server.homeStatus = 500;
      await tester.tap(_k('mc-refresh'));
      await tester.pump();
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 300));
      expect(feed.homeMessage, isNotNull);
      expect(find.text('Not refreshed: ${feed.homeMessage}'), findsOneWidget);
      expect(find.text('Up to date'), findsNothing);
      await tester.pumpWidget(const SizedBox());
      await tester.pump(const Duration(seconds: 3));
    });
  });

  // #662 - the home's card, roomy: answered without a tap.
  group('the roomy card', () {
    var todos = 0;
    Future<List<(String, String)>> pump(WidgetTester tester, {required bool roomy}) async {
      await _size(tester, const Size(900, 1400));
      final sent = <(String, String)>[];
      todos = 0;
      await tester.pumpWidget(MaterialApp(
        theme: AppTheme.dark,
        home: Scaffold(
          body: SingleChildScrollView(
            child: McAnswerCard(
              card: McCard.fromJson({..._card(0), 'decision': {..._card(0)['decision'] as Map<String, dynamic>, 'context': 'L1\nL2\nL3\nL4\nL5'}})!,
              roomy: roomy,
              onAnswer: () {},
              onOpenSession: () {},
              onLater: (_) {},
              onTodo: () => todos++,
              onReply: (c, text) async {
                sent.add((c.id, text));
                return true;
              },
            ),
          ),
        ),
      ));
      await tester.pump();
      return sent;
    }

    testWidgets('options with consequences, three lines of context and the reply box show without a tap; the footer holds the rest',
        (tester) async {
      final sent = await pump(tester, roomy: true);
      expect(_k('mc-card-opt-0'), findsOneWidget);
      expect(_k('mc-card-opt-consequence-1'), findsOneWidget);
      expect(_k('mc-card-reply-field'), findsOneWidget);
      expect(tester.widget<Text>(_k('mc-card-decision-context')).maxLines, 3);
      expect(tester.widget<Text>(_k('mc-card-heading')).data, 'Which fix should ship?');
      expect(tester.widget<Text>(_k('mc-card-ref')).data, '#41  Login loops after a token refresh');
      expect(tester.widget<Text>(_k('mc-card-session')).data, 'Fix the login loop · alpha');
      expect(_k('mc-card-open'), findsOneWidget);
      expect(_k('mc-card-later'), findsOneWidget);
      expect(_k('mc-card-answer'), findsNothing, reason: 'the face answers: Answer is under More');
      await tester.tap(_k('mc-card-more'));
      await tester.pumpAndSettle();
      expect(_k('mc-card-answer'), findsOneWidget);
      await tester.tap(_k('mc-card-todo'));
      await tester.pumpAndSettle();
      expect(todos, 1, reason: 'a More item runs its action');
      await tester.enterText(_k('mc-card-reply-field'), 'Do both');
      await tester.pump();
      await tester.tap(_k('mc-card-reply-send'));
      await tester.pump();
      expect(sent, [('alpha|s-1|you:pick', 'Do both')]);
      await tester.pumpAndSettle(const Duration(seconds: 30));
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('a roomy card whose options arrive on a later poll opens then', (tester) async {
      await _size(tester, const Size(900, 1400));
      Widget app(McCard card) => MaterialApp(
            theme: AppTheme.dark,
            home: Scaffold(
              body: SingleChildScrollView(
                child: McAnswerCard(card: card, roomy: true, onAnswer: () {}, onOpenSession: () {}, onLater: (_) {}, onTodo: () {}),
              ),
            ),
          );
      final bare = McCard.fromJson({..._card(0)}..remove('decision'))!;
      await tester.pumpWidget(app(bare));
      await tester.pump();
      expect(_k('mc-card-opt-0'), findsNothing, reason: 'nothing to open yet');
      await tester.pumpWidget(app(McCard.fromJson(_card(0))!));
      await tester.pump();
      expect(_k('mc-card-opt-0'), findsOneWidget, reason: 'its options came: it opens without a tap');
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('not roomy: the card is as it was (folded, its tools in a row)', (tester) async {
      await pump(tester, roomy: false);
      expect(_k('mc-card-reply-field'), findsNothing);
      expect(_k('mc-card-expand'), findsOneWidget);
      expect(_k('mc-card-todo'), findsOneWidget);
      expect(_k('mc-card-more'), findsNothing);
      await tester.pumpWidget(const SizedBox());
    });
  });

  group('Mission Control shows the home, else says why there is none', () {
    late _Server server;
    late McFeed feed;

    Future<void> pump(WidgetTester tester) async {
      await _size(tester, const Size(1400, 2400));
      await tester.pumpWidget(MaterialApp(
        theme: AppTheme.dark,
        home: MissionControlHome(feed: feed),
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

    testWidgets('an older authority (404): Now says why, and it is not asked again every poll', (tester) async {
      server.homeStatus = 404;
      await pump(tester);
      expect(feed.home, isNull);
      expect(_k('mc-state-noHome'), findsOneWidget);
      expect(find.textContaining('arrives with a server update'), findsOneWidget);
      expect(find.byType(CircularProgressIndicator), findsNothing, reason: 'no endless spinner');
      expect(_k('mc-retry'), findsNothing, reason: 'a 404 is not asked again yet: nothing to retry');
      expect(_k('mc-home-list'), findsNothing);
      // A card only Now lists is on no screen, so a notification tap must not be sent looking for it.
      final listed = _card(0)['sessionId'] as String;
      expect(feed.now!.answerNow.map((c) => c.sessionId), contains(listed));
      expect(feed.cardForSession(listed), isNull);
      final before = server.homeCalls;
      await feed.refresh();
      expect(server.homeCalls, before, reason: 'a 404 is left alone for a while');
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('a first home read that fails: Now says why and offers to try again', (tester) async {
      server.homeStatus = 500;
      await pump(tester);
      expect(feed.home, isNull);
      expect(_k('mc-state-noHome'), findsOneWidget);
      expect(find.textContaining('The home could not be read'), findsOneWidget);
      server.homeStatus = 200;
      await tester.tap(_k('mc-retry'));
      await tester.pumpAndSettle();
      expect(_k('mc-home-list'), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('an answer without an order list is no home (Now has projects too): Now says so', (tester) async {
      server.homeBody = _now(); // Now has a projects list too: without an order it is no home
      await pump(tester);
      expect(feed.home, isNull);
      expect(_k('mc-state-noHome'), findsOneWidget);
      expect(find.textContaining('the answer has no home'), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('a mission opens its effort page over the home; Back returns to the home', (tester) async {
      await pump(tester);
      await tester.tap(_k('mc-home-row-menu-acme/widgets#41'));
      await tester.pumpAndSettle();
      await tester.tap(_k('mc-home-row-mission-acme/widgets#41'));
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

    testWidgets('#662 narrow: Now\'s card shows its phone face (folded, Show all); widened, the roomy card opens', (tester) async {
      await _size(tester, const Size(412, 2400));
      await tester.pumpWidget(MaterialApp(theme: AppTheme.dark, home: MissionControlHome(feed: feed)));
      await feed.refresh();
      await tester.pump();
      await tester.pump();
      final pick = _k('mc-card-$_pick');
      expect(pick, findsOneWidget);
      expect(find.descendant(of: pick, matching: find.text('Show all')), findsOneWidget);
      expect(find.descendant(of: pick, matching: _k('mc-card-opt-1')), findsNothing, reason: 'folded on the phone');
      tester.view.physicalSize = const Size(1400, 2400);
      await tester.pumpAndSettle();
      expect(find.descendant(of: pick, matching: _k('mc-card-opt-1')), findsOneWidget, reason: 'the wide roomy card answers in place');
      expect(find.descendant(of: pick, matching: _k('mc-card-expand')), findsNothing);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('#608 crossing the wide/narrow breakpoint keeps the open sub-page as the screen', (tester) async {
      await pump(tester);
      await tester.tap(_k('mc-home-row-menu-acme/widgets#41'));
      await tester.pumpAndSettle();
      await tester.tap(_k('mc-home-row-mission-acme/widgets#41'));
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

  group('#513 Missions is a grouping of Now\'s In progress', () {
    late _Server server;
    late McFeed feed;

    Future<void> pump(WidgetTester tester, {Size size = const Size(1400, 2400), SessionRepository? repository}) async {
      await _size(tester, size);
      await tester.pumpWidget(MaterialApp(
        theme: AppTheme.dark,
        home: MissionControlHome(feed: feed, servers: () => const [_a], clientFactory: server.client, repository: repository),
      ));
      await feed.refresh();
      for (var i = 0; i < 6; i++) {
        await tester.pump(const Duration(milliseconds: 50));
      }
    }

    setUp(() {
      server = _Server();
      feed = server.feed();
    });
    tearDown(() {
      feed.dispose();
      SessionRepository.instance.debugSetMcSessionsSupported(_a.baseUrl, false);
    });

    testWidgets('an authority without the missions route: In progress by work item only, no switch', (tester) async {
      await pump(tester);
      expect(_k('mc-home-progress-title'), findsOneWidget);
      expect(_k('mc-home-group'), findsNothing);
      expect(server.sessionsCalls, 0);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('#970 the + offers "Part of" a mission only while the missions are on screen, never an old list', (tester) async {
      SessionRepository.instance.debugSetMcSessionsSupported(_a.baseUrl, true);
      await pump(tester);
      Future<void> settle() async {
        for (var i = 0; i < 10; i++) {
          await tester.pump(const Duration(milliseconds: 50));
        }
      }

      Future<void> expectPartOf(Matcher m) async {
        await tester.tap(_k('mc-new-session'));
        await settle();
        final sheet = find.byType(DropdownButtonFormField<ServerConfig>);
        expect(sheet, findsOneWidget);
        expect(_k('new-session-mission'), m);
        Navigator.of(tester.element(sheet)).pop();
        await settle();
      }

      await tester.tap(_k('mc-home-group-missions'));
      await settle();
      await expectPartOf(findsOneWidget);
      await tester.tap(_k('mc-home-group-items'));
      await settle();
      await expectPartOf(findsNothing);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('by work item first; Missions shows the missions under the cards, and the choice is kept', (tester) async {
      SessionRepository.instance.debugSetMcSessionsSupported(_a.baseUrl, true);
      await pump(tester);
      expect(_k('mc-home-group'), findsOneWidget);
      expect(_k('mc-home-row-acme/widgets#41'), findsOneWidget, reason: 'by work item, the default');
      expect(server.sessionsCalls, 0, reason: 'the missions are not read until they are shown');
      await tester.tap(_k('mc-home-group-missions'));
      for (var i = 0; i < 6; i++) {
        await tester.pump(const Duration(milliseconds: 50));
      }
      expect(_k('mc-sess-row-lead-widgets'), findsOneWidget);
      expect(_k('mc-home-row-acme/widgets#41'), findsNothing);
      expect(_top(tester, 'mc-home-needs-title'), lessThan(_top(tester, 'mc-sessions-home')), reason: 'what waits on the person stays first');
      expect(_k('mc-sessions-new'), findsOneWidget, reason: 'New session, with "Part of" a mission');
      expect((await SharedPreferences.getInstance()).getString(kMcNowGroupPrefsKey), 'missions');
      // A new Mission Control (the next launch) opens grouped as it was left.
      await tester.pumpWidget(const SizedBox());
      await pump(tester);
      expect(_k('mc-sess-row-lead-widgets'), findsOneWidget);
      await tester.tap(_k('mc-home-group-items'));
      await tester.pump();
      expect(_k('mc-home-row-acme/widgets#41'), findsOneWidget);
      expect((await SharedPreferences.getInstance()).getString(kMcNowGroupPrefsKey), 'items');
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('a mission tapped opens its page over Now, its cards under Mission Control\'s scope; Back returns to Now', (tester) async {
      final repo = _ForegroundRepo()..debugSetMcSessionsSupported(_a.baseUrl, true);
      SharedPreferences.setMockInitialValues({kMcNowGroupPrefsKey: 'missions'});
      await pump(tester, repository: repo);
      await tester.tap(_k('mc-sess-row-lead-widgets'));
      await tester.pumpAndSettle();
      expect(find.byType(McMissionPage), findsOneWidget);
      expect(McQuestionScope.maybeOf(tester.element(find.byType(McMissionPage)))?.answerPort, isNotNull);
      expect(_k('mc-sess-card-Office|s-parser|decision:1'), findsOneWidget, reason: 'the mission\'s own card');
      await tester.tap(_k('mc-mission-back'));
      await tester.pumpAndSettle();
      expect(find.byType(McMissionPage), findsNothing);
      expect(_k('mc-home-list'), findsOneWidget);
      expect(_k('mc-sess-row-lead-widgets'), findsOneWidget);
      // The mission page's own watch ended with it; Now's still holds, so the missions go on being read.
      final before = server.sessionsCalls;
      await tester.pump(const Duration(seconds: 21));
      await tester.pump();
      expect(server.sessionsCalls, greaterThan(before), reason: 'still polled after the page closed: Now shows the rows');
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('a pull on Now reads the missions again too, as Refresh does, when they are shown', (tester) async {
      SessionRepository.instance.debugSetMcSessionsSupported(_a.baseUrl, true);
      SharedPreferences.setMockInitialValues({kMcNowGroupPrefsKey: 'missions'});
      // A pull needs a quarter of the list's height: a short window.
      await pump(tester, size: const Size(1000, 700));
      final before = server.sessionsCalls;
      await tester.fling(_k('mc-home-list'), const Offset(0, 500), 1500);
      await tester.pump();
      await tester.pump(const Duration(seconds: 1));
      await tester.pumpAndSettle();
      expect(server.sessionsCalls, greaterThan(before), reason: 'the pull read the missions');
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('phone: the switch sits under the title with full-size targets; a wide window keeps it beside the title, compact', (tester) async {
      SessionRepository.instance.debugSetMcSessionsSupported(_a.baseUrl, true);
      await pump(tester, size: const Size(400, 2400));
      final title = tester.getRect(_k('mc-home-progress-title'));
      final phone = tester.getRect(_k('mc-home-group'));
      expect(phone.right, lessThanOrEqualTo(400));
      expect(phone.top, greaterThanOrEqualTo(title.bottom), reason: 'a phone has no room for both on one line');
      expect(tester.takeException(), isNull);
      await tester.pumpWidget(const SizedBox());
      // The desktop's Now is one column (#1028): a wide touch window is two.
      debugDefaultTargetPlatformOverride = TargetPlatform.windows;
      await pump(tester);
      final wideTitle = tester.getRect(_k('mc-home-progress-title'));
      final wide = tester.getRect(_k('mc-home-group'));
      expect(wide.top, lessThan(wideTitle.bottom), reason: 'beside the title on a wide window');
      expect(wide.height, lessThan(phone.height), reason: 'a desktop pointer gets the compact density, a phone keeps its targets');
      await tester.pumpWidget(const SizedBox());
      debugDefaultTargetPlatformOverride = null;
    });
  });
}
