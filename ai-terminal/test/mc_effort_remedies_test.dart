// #588 - an effort's problem comes with its remedies. A lead-is-gone (R2) verdict now names its
// session and the actions that fix it (`actions: [{verb, label, consequence}]`, the server decides
// which apply); the app only renders them and runs the two it knows through the #558 routes:
//   take-over     PATCH /api/sessions/:id/parent {parentId: null}
//   hand-to-lead  the "Move under..." picker (the same flow, one session, any running parent)
// Also here: the effort page's order (problem strip -> waiting on you -> live sessions -> items ->
// closed, folded), the "lead closed <age> ago on <machine>" header, tappable item chips / "+N" /
// verdict line (the why sheet), and the one-button remedy on the home card.
// The server owns every rule, so these feed its answer and read what is on screen.
import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:ai_terminal/api/api_client.dart';
import 'package:ai_terminal/api/mc_models.dart';
import 'package:ai_terminal/api/models.dart';
import 'package:ai_terminal/screens/mission_control/home_view.dart';
import 'package:ai_terminal/screens/mission_control/running_view.dart';
import 'package:ai_terminal/services/mc_feed.dart';
import 'package:ai_terminal/services/mc_remedy.dart';
import 'package:ai_terminal/services/session_selection.dart';
import 'package:ai_terminal/theme/app_theme.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

const _a = ServerConfig(name: 'Alpha', baseUrl: 'http://alpha.test:7681', bearerToken: 'ta');
const _office = ServerConfig(name: 'Office', baseUrl: 'http://office.test:7681', bearerToken: 'to');

Map<String, dynamic> _now() => jsonDecode(File('test/fixtures/mc_now.json').readAsStringSync()) as Map<String, dynamic>;
Map<String, dynamic> _card() => (_now()['answerNow'] as List).first as Map<String, dynamic>;

const int _t0 = 1767223080000;
const int _hour = 3600000;

const _takeOver = {
  'verb': 'take-over',
  'label': 'Take over as lead',
  'consequence': 'This session becomes the top of its effort: it stops being an orphan.',
};
const _handTo = {'verb': 'hand-to-lead', 'label': 'Hand to a lead', 'consequence': 'Pick a running session; this one becomes its child.'};

Map<String, dynamic> _r2(String sessionId, {bool stuck = true, List<Map<String, dynamic>>? actions}) => {
  'kind': stuck ? 'suspect' : 'legit',
  'rule': 'R2',
  'text': stuck ? 'its lead is gone' : 'lead closed; runs on its own',
  'at': _t0 - 2 * _hour,
  'sessionId': sessionId,
  'server': 'Office',
  'actions': actions ?? (stuck ? [_takeOver, _handTo] : [_takeOver]),
};

Map<String, dynamic> _sess(
  String id,
  int depth, {
  String server = 'Office',
  String? name,
  String status = 'idle',
  bool closed = false,
  int? closedAt,
  String? parent,
  Map<String, dynamic>? wait,
  Map<String, dynamic>? verdict,
}) => {
  'server': server,
  'id': id,
  'name': name ?? 'Session $id',
  'status': status,
  'closed': closed,
  'closedAt': closed ? (closedAt ?? _t0 - _hour) : null,
  'parentId': parent,
  'depth': depth,
  'wait': wait,
  'verdict': verdict,
};

List<Map<String, dynamic>> _items(int n) => [
  for (var i = 1; i <= n; i++) {'key': 'acme/widgets#$i', 'ref': '#$i', 'title': 'Item $i', 'stage': 'planned'},
];

/// "Ai next gen": its root (on ShoshanaNew) and the orchestrator under it are closed two days ago; the
/// live part runs on Office - a sub-lead waiting on its own children, who work. Moving, not stuck.
Map<String, dynamic> _gone() {
  final v = _r2('sub', stuck: false);
  return {
    'id': 'e-gone',
    'name': 'Ai next gen',
    'server': 'ShoshanaNew',
    'machines': ['Office'],
    'lastActivity': _t0,
    'state': 'moving',
    'doing': 'Anonymizing the Migdal database',
    'verdict': v,
    'sessions': [
      _sess('root', 0, server: 'ShoshanaNew', name: 'Ai next gen', closed: true, closedAt: _t0 - 48 * _hour),
      _sess('orch', 1, server: 'ShoshanaNew', name: 'orchestrator 3', closed: true, parent: 'root', closedAt: _t0 - 40 * _hour),
      _sess('sub', 2, name: '25851 ship-it', parent: 'orch', wait: {'on': 'self', 'what': 'child sessions finishing'}, verdict: v),
      _sess('k1', 3, name: '25879 Migdal DB', parent: 'sub', status: 'working'),
      _sess('k2', 3, name: '25880 review', parent: 'sub', status: 'working'),
      _sess('k-old', 3, name: 'finished helper', parent: 'sub', closed: true),
    ],
    'items': _items(6),
    'needsYou': <Map<String, dynamic>>[],
  };
}

/// A true R2 orphan (waits on its gone lead) that also owes the person a card: every section of the page.
Map<String, dynamic> _full() {
  final v = _r2('orph');
  return {
    'id': 'e-full',
    'name': 'Migrate the store',
    'server': 'Office',
    'machines': ['Office'],
    'lastActivity': _t0,
    'state': 'needs-you',
    'doing': 'Waiting for the lead',
    'verdict': v,
    'sessions': [
      _sess('orph', 0, name: 'store migrator', wait: {'on': 'external', 'what': 'the lead'}, verdict: v),
      _sess('helper', 1, name: 'helper one', parent: 'orph', status: 'working'),
      _sess('gone-1', 1, name: 'closed helper', parent: 'orph', closed: true),
      _sess('gone-2', 1, name: 'closed helper two', parent: 'orph', closed: true),
    ],
    'items': _items(2),
    'needsYou': [_card()],
  };
}

/// An effort whose verdict is not about a lead: no remedies.
Map<String, dynamic> _plain() => {
  'id': 'e-plain',
  'name': 'Waits on a review',
  'server': 'Alpha',
  'machines': ['Alpha'],
  'lastActivity': _t0,
  'state': 'stuck',
  'verdict': {'kind': 'suspect', 'rule': 'R1', 'text': 'its wait was answered; nobody told it', 'at': _t0},
  'sessions': [
    _sess('p-1', 0, server: 'Alpha', wait: {'on': 'external', 'what': 'the review'}),
  ],
  'items': <Map<String, dynamic>>[],
  'needsYou': <Map<String, dynamic>>[],
};

Map<String, dynamic> _efforts({List<Map<String, dynamic>>? efforts}) => {
  'efforts': efforts ?? [_gone(), _full(), _plain()],
  'idle': <Object>[],
  'machines': <Object>[],
  'servers': [
    {'name': 'Alpha', 'ok': true},
  ],
  'complete': true,
  'generatedAt': _t0,
};

/// `GET /api/mc/home` over [missions], in one project.
Map<String, dynamic> _home(List<Map<String, dynamic>> missions) => {
  'projects': [
    {
      'id': 'web-terminal',
      'name': 'Web Terminal',
      'owed': 0,
      'running': missions.length,
      'missions': [
        for (final m in missions) {...m, 'project': 'web-terminal', 'owed': 0, 'cards': <Object>[], 'todo': <Object>[], 'items': <Object>[]},
      ],
      'cards': <Object>[],
      'todo': <Object>[],
      'notRunning': <Object>[],
    },
  ],
  'order': <Object>[],
  // #662 - Now's rows: each mission holds no live item, so it is one row of its own.
  'now': {
    'rows': [
      for (final m in missions)
        {'key': null, 'mission': {'id': m['id'], 'name': m['name'] ?? m['id'], 'project': 'web-terminal'}, 'pill': 'waiting'},
    ],
    'counts': {'owed': 0, 'rows': missions.length, 'stuck': 0},
    'rest': <String, Object>{},
  },
  'machines': <Object>[],
  'servers': [
    {'name': 'Alpha', 'ok': true},
  ],
  'complete': true,
  'generatedAt': _t0,
};

class _Server {
  Object? effortsBody;
  Object? homeBody;

  McFeed feed() => McFeed(
    servers: () => const [_a],
    client: (sv) => ApiClient(
      sv,
      httpClient: MockClient((req) async {
        if (req.url.path == '/api/mc/efforts') return http.Response(jsonEncode(effortsBody ?? _efforts()), 200);
        if (req.url.path == '/api/mc/home' && homeBody != null) return http.Response(jsonEncode(homeBody), 200);
        if (req.url.path == '/api/mc/now') return http.Response(jsonEncode(_now()), 200);
        return http.Response(jsonEncode({'error': 'Not found'}), 404);
      }),
    ),
  );
}

Future<void> _size(WidgetTester tester, Size s) async {
  tester.view.physicalSize = s;
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
}

/// A session the app lists, on [sv] (what the remedy runner looks the verdict's session up in).
Session _liveSession(String id, ServerConfig sv) => Session(
  id: id,
  name: 'store migrator',
  cwd: '/x',
  status: 'idle',
  claudeSessionId: null,
  lastActivity: 1000,
  notifyLevel: 'important',
  server: sv,
  autoCommand: '',
);

Finder _k(String key) => find.byKey(ValueKey(key));
double _top(WidgetTester tester, String key) => tester.getTopLeft(_k(key)).dy;

void main() {
  // #715: McFeed reads its cold-launch cache from the store before its first ask.
  setUp(() => SharedPreferences.setMockInitialValues({}));
  setUp(() {
    SharedPreferences.setMockInitialValues({});
    SessionSelection.instance.reset();
  });
  tearDown(() => SessionSelection.instance.reset());

  group('wire', () {
    test('a verdict reads its session, its server and its actions, in the order sent', () {
      final v = McVerdict.fromJson(_r2('orph'))!;
      expect(v.sessionId, 'orph');
      expect(v.server, 'Office');
      expect(v.actions.map((a) => a.verb), ['take-over', 'hand-to-lead']);
      expect(v.actions.first.label, 'Take over as lead');
      expect(v.actions.first.consequence, contains('stops being an orphan'));
      expect(v.topAction!.verb, 'take-over');
    });

    test('an older server (no session, no actions) still reads; junk actions are dropped, never thrown', () {
      final old = McVerdict.fromJson({'kind': 'suspect', 'rule': 'R1', 'text': 'x'})!;
      expect(old.sessionId, isNull);
      expect(old.actions, isEmpty);
      expect(old.topAction, isNull);
      final v = McVerdict.fromJson({
        'kind': 'suspect',
        'actions': [
          7,
          {'label': 'no verb'},
          {'verb': 'take-over'},
          {'verb': 'teleport', 'label': 'Teleport', 'consequence': 'x'},
        ],
      })!;
      expect(v.actions.map((a) => a.verb), ['take-over', 'teleport']);
      expect(v.actions.first.label, 'take-over', reason: 'no label: the verb is the words');
      expect(McVerdict.fromJson({'kind': 'suspect', 'actions': 'x'})!.actions, isEmpty);
    });

    test('only the verbs this app can run are offered; the top remedy is the first of them', () {
      final v = McVerdict.fromJson({
        'kind': 'suspect',
        'actions': [
          {'verb': 'teleport', 'label': 'Teleport'},
          _handTo,
          _takeOver,
        ],
      })!;
      expect(v.runnable.map((a) => a.verb), ['hand-to-lead', 'take-over'], reason: 'the server sets the order');
      expect(v.topAction!.verb, 'hand-to-lead');
    });

    test('the effort knows its root, and when the lead closed', () {
      final e = McEffort.fromJson(_gone())!;
      expect(e.root!.id, 'root');
      expect(e.root!.closed, isTrue);
      expect(McEffort.fromJson(_full())!.root!.closed, isFalse);
    });
  });

  group('the effort page', () {
    late _Server server;
    late McFeed feed;
    late List<String> subjects;
    late List<String> opened;
    late List<(String?, String)> remedies;

    Future<void> pump(WidgetTester tester, String id, {Size size = const Size(1000, 4000), bool withRemedy = true}) async {
      await _size(tester, size);
      subjects = [];
      opened = [];
      remedies = [];
      await tester.pumpWidget(
        MaterialApp(
          theme: AppTheme.dark,
          home: McEffortScreen(
            feed: feed,
            effortId: id,
            onAnswer: (_) {},
            onOpenSession: opened.add,
            onOpenSubject: subjects.add,
            onRemedy: withRemedy ? (v, a) => remedies.add((v.sessionId, a.verb)) : null,
            now: DateTime.fromMillisecondsSinceEpoch(_t0 + 60000),
          ),
        ),
      );
      await feed.refresh();
      await tester.pump();
    }

    setUp(() {
      server = _Server();
      feed = server.feed();
    });
    tearDown(() => feed.dispose());

    testWidgets('a true orphan reads Stuck with its remedies: the strip names the problem and offers both, in the server order', (tester) async {
      server.effortsBody = _efforts(
        efforts: [
          {..._full(), 'state': 'stuck', 'needsYou': <Object>[]},
        ],
      );
      await pump(tester, 'e-full');
      expect(find.text('Stuck'), findsOneWidget);
      expect(_k('mc-effort-strip'), findsOneWidget);
      expect(find.descendant(of: _k('mc-effort-strip'), matching: find.text('suspect: its lead is gone')), findsOneWidget);
      expect(_k('mc-remedy-take-over'), findsOneWidget);
      expect(_k('mc-remedy-hand-to-lead'), findsOneWidget);
      expect(tester.getTopLeft(_k('mc-remedy-take-over')).dx, lessThan(tester.getTopLeft(_k('mc-remedy-hand-to-lead')).dx));
      expect(find.text('Take over as lead'), findsOneWidget);
      expect(find.text('Hand to a lead'), findsOneWidget);
      // The page says the verdict once: the strip carries it, the header card does not repeat it.
      expect(_k('mc-effort-verdict-e-full'), findsNothing);
      await tester.tap(_k('mc-remedy-take-over'));
      await tester.tap(_k('mc-remedy-hand-to-lead'));
      expect(remedies, [('orph', 'take-over'), ('orph', 'hand-to-lead')]);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('the "Ai next gen" shape reads Working with a muted note and ONE button: Take over', (tester) async {
      await pump(tester, 'e-gone');
      expect(find.text('Working'), findsOneWidget);
      expect(find.text('Stuck'), findsNothing);
      expect(find.descendant(of: _k('mc-effort-strip'), matching: find.text('legit: lead closed; runs on its own')), findsOneWidget);
      expect(_k('mc-remedy-take-over'), findsOneWidget);
      expect(_k('mc-remedy-hand-to-lead'), findsNothing, reason: 'the server offers only take-over for an orphan that runs on its own');
      await tester.tap(_k('mc-remedy-take-over'));
      expect(remedies, [('sub', 'take-over')]);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('a verb this app cannot run is not offered; the rest still are', (tester) async {
      server.effortsBody = _efforts(
        efforts: [
          {
            ..._full(),
            'verdict': _r2(
              'orph',
              actions: [
                {'verb': 'teleport', 'label': 'Teleport it', 'consequence': 'x'},
                _takeOver,
              ],
            ),
          },
        ],
      );
      await pump(tester, 'e-full');
      expect(find.text('Teleport it'), findsNothing);
      expect(_k('mc-remedy-take-over'), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('a suspect verdict no action fixes still shows the strip, with no buttons', (tester) async {
      await pump(tester, 'e-plain');
      expect(_k('mc-effort-strip'), findsOneWidget, reason: 'a suspect verdict is a problem even when no action fixes it');
      expect(_k('mc-remedy-take-over'), findsNothing);
      expect(find.descendant(of: _k('mc-effort-strip'), matching: find.byType(FilledButton)), findsNothing);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('no handler wired: the strip says the problem, with no buttons that would do nothing', (tester) async {
      await pump(tester, 'e-full', withRemedy: false);
      expect(_k('mc-effort-strip'), findsOneWidget);
      expect(_k('mc-remedy-take-over'), findsNothing);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('the order: problem strip, waiting on you, live sessions, items, closed (folded)', (tester) async {
      await pump(tester, 'e-full');
      final strip = _top(tester, 'mc-effort-strip');
      final waits = _top(tester, 'mc-effort-waits-title');
      final live = _top(tester, 'mc-effort-live-title');
      final items = _top(tester, 'mc-effort-items-title');
      final closed = _top(tester, 'mc-effort-closed-toggle');
      expect(strip, lessThan(waits));
      expect(waits, lessThan(live));
      expect(live, lessThan(items));
      expect(items, lessThan(closed));
      expect(find.text('Live sessions (2)'), findsOneWidget);
      expect(find.text('Closed (2)'), findsOneWidget);
      // Folded: the two closed sessions are not listed until it is opened.
      expect(_k('mc-effort-session-gone-1'), findsNothing);
      expect(_k('mc-effort-session-orph'), findsOneWidget);
      expect(_k('mc-effort-session-helper'), findsOneWidget);
      await tester.tap(_k('mc-effort-closed-toggle'));
      await tester.pump();
      expect(_k('mc-effort-session-gone-1'), findsOneWidget);
      expect(_k('mc-effort-session-gone-2'), findsOneWidget);
      await tester.tap(_k('mc-effort-session-gone-1'));
      expect(opened, isEmpty, reason: 'a closed session has nothing to open');
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('a live session lists first: its status, its wait; it opens', (tester) async {
      await pump(tester, 'e-gone');
      expect(find.text('Live sessions (3)'), findsOneWidget);
      expect(find.text('Closed (3)'), findsOneWidget);
      expect(_k('mc-effort-session-root'), findsNothing, reason: 'the closed root is under Closed');
      expect(find.text('Office · idle · waits on self: child sessions finishing'), findsOneWidget);
      expect(_top(tester, 'mc-effort-session-sub'), lessThan(_top(tester, 'mc-effort-items-title')));
      // The live top is not indented by the closed lead that was above it.
      double edge(String id) => tester.getTopLeft(find.descendant(of: _k('mc-effort-session-$id'), matching: find.byType(Card))).dx;
      expect(edge('k1'), greaterThan(edge('sub')), reason: 'a child is indented under its lead');
      expect(edge('sub'), lessThan(edge('k1') - 8));
      await tester.tap(_k('mc-effort-session-k1'));
      expect(opened, ['k1']);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('the header says when the lead closed and on which machine, and names the live top', (tester) async {
      await pump(tester, 'e-gone');
      final note = tester.widget<Text>(_k('mc-effort-lead-closed')).data!;
      expect(note, contains('Lead closed 2 d ago on ShoshanaNew'));
      expect(note, contains('25851 ship-it'), reason: 'the live top');
      expect(note, contains('Office'));
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('a live lead has no "lead closed" header', (tester) async {
      await pump(tester, 'e-full');
      expect(_k('mc-effort-lead-closed'), findsNothing);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('an item chip opens the item page; +N opens the whole items list, each of which opens too', (tester) async {
      await pump(tester, 'e-gone');
      await tester.tap(_k('mc-effort-chip-e-gone-acme/widgets#2'));
      expect(subjects, ['acme/widgets#2']);
      expect(_k('mc-items-sheet'), findsNothing);
      await tester.tap(_k('mc-effort-more-e-gone'));
      await tester.pumpAndSettle();
      expect(_k('mc-items-sheet'), findsOneWidget);
      expect(find.text('Items (6)'), findsWidgets);
      for (var i = 1; i <= 6; i++) {
        expect(_k('mc-items-sheet-item-acme/widgets#$i'), findsOneWidget);
      }
      await tester.tap(_k('mc-items-sheet-item-acme/widgets#6'));
      await tester.pumpAndSettle();
      expect(subjects, ['acme/widgets#2', 'acme/widgets#6']);
      expect(_k('mc-items-sheet'), findsNothing, reason: 'it closes on the way to the item');
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('the verdict line opens the why sheet: the rule, since when, the session and what it waits on, each remedy with its consequence', (
      tester,
    ) async {
      await pump(tester, 'e-full');
      await tester.tap(_k('mc-effort-strip-verdict'));
      await tester.pumpAndSettle();
      expect(_k('mc-verdict-sheet'), findsOneWidget);
      expect(find.descendant(of: _k('mc-verdict-sheet'), matching: find.text('Rule R2')), findsOneWidget);
      expect(find.descendant(of: _k('mc-verdict-sheet'), matching: find.text('its lead is gone')), findsWidgets);
      expect(find.descendant(of: _k('mc-verdict-sheet'), matching: find.textContaining('since 2 h ago')), findsOneWidget);
      expect(find.descendant(of: _k('mc-verdict-sheet'), matching: find.textContaining('store migrator')), findsWidgets);
      expect(find.descendant(of: _k('mc-verdict-sheet'), matching: find.textContaining('waits on external: the lead')), findsOneWidget);
      expect(find.text(_takeOver['consequence']!), findsOneWidget);
      expect(find.text(_handTo['consequence']!), findsOneWidget);
      // A remedy from the sheet closes it and runs the same way as the strip's.
      await tester.tap(_k('mc-verdict-remedy-take-over'));
      await tester.pumpAndSettle();
      expect(remedies, [('orph', 'take-over')]);
      expect(_k('mc-verdict-sheet'), findsNothing);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('the why sheet opens its session; a verdict that is no orphan (R1) has no remedies and no session', (tester) async {
      await pump(tester, 'e-full');
      await tester.tap(_k('mc-effort-strip-verdict'));
      await tester.pumpAndSettle();
      await tester.tap(_k('mc-verdict-open'));
      await tester.pumpAndSettle();
      expect(opened, ['orph']);
      expect(_k('mc-verdict-sheet'), findsNothing);

      await pump(tester, 'e-plain');
      await tester.tap(_k('mc-effort-strip-verdict'));
      await tester.pumpAndSettle();
      expect(find.descendant(of: _k('mc-verdict-sheet'), matching: find.text('Rule R1')), findsOneWidget);
      expect(_k('mc-verdict-remedy-take-over'), findsNothing);
      expect(_k('mc-verdict-open'), findsNothing);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('on a phone the why sheet is a full-screen page', (tester) async {
      await pump(tester, 'e-full', size: const Size(420, 1800));
      await tester.tap(_k('mc-effort-strip-verdict'));
      await tester.pumpAndSettle();
      expect(_k('mc-verdict-sheet'), findsOneWidget);
      await tester.tap(_k('mc-verdict-close'));
      await tester.pumpAndSettle();
      expect(_k('mc-verdict-sheet'), findsNothing);
      await tester.pumpWidget(const SizedBox());
    });
  });

  group('the Running list card', () {
    late _Server server;
    late McFeed feed;
    late List<String> efforts;
    late List<String> subjects;
    late List<(String?, String)> remedies;

    Future<void> pump(WidgetTester tester) async {
      await _size(tester, const Size(1000, 5000));
      efforts = [];
      subjects = [];
      remedies = [];
      await tester.pumpWidget(
        MaterialApp(
          theme: AppTheme.dark,
          home: Scaffold(
            body: McRunningView(
              feed: feed,
              onAnswer: (_) {},
              onOpenSession: (_) {},
              onOpenEffort: (e) => efforts.add(e.id),
              onOpenLine: (_) {},
              onStartWork: (_, _) {},
              onOpenSubject: subjects.add,
              onRemedy: (v, a) => remedies.add((v.sessionId, a.verb)),
              now: DateTime.fromMillisecondsSinceEpoch(_t0 + 60000),
            ),
          ),
        ),
      );
      await feed.refresh();
      await tester.pump();
    }

    setUp(() {
      server = _Server();
      feed = server.feed();
    });
    tearDown(() => feed.dispose());

    testWidgets('a chip opens the item page and +N the items list - neither opens the effort', (tester) async {
      await pump(tester);
      await tester.tap(_k('mc-effort-chip-e-gone-acme/widgets#1'));
      expect(subjects, ['acme/widgets#1']);
      await tester.tap(_k('mc-effort-more-e-gone'));
      await tester.pumpAndSettle();
      expect(_k('mc-items-sheet'), findsOneWidget);
      expect(efforts, isEmpty);
      await tester.tapAt(const Offset(5, 5));
      await tester.pumpAndSettle();
      await tester.tap(_k('mc-effort-name-e-gone'));
      expect(efforts, ['e-gone'], reason: 'the card itself still opens the effort');
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('the verdict line opens the why sheet and not the effort', (tester) async {
      await pump(tester);
      await tester.tap(_k('mc-effort-verdict-e-full'));
      await tester.pumpAndSettle();
      expect(_k('mc-verdict-sheet'), findsOneWidget);
      expect(efforts, isEmpty);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('a stuck card shows its top remedy as one button; a legit orphan and a no-remedy verdict show none', (tester) async {
      await pump(tester);
      expect(_k('mc-effort-remedy-e-full'), findsOneWidget);
      expect(find.descendant(of: _k('mc-effort-remedy-e-full'), matching: find.text('Take over as lead')), findsOneWidget);
      expect(find.text('Hand to a lead'), findsNothing, reason: 'one button: the top remedy');
      expect(_k('mc-effort-remedy-e-gone'), findsNothing, reason: 'it moves: the page offers Take over, the card does not nag');
      expect(_k('mc-effort-remedy-e-plain'), findsNothing);
      await tester.tap(_k('mc-effort-remedy-e-full'));
      expect(remedies, [('orph', 'take-over')]);
      expect(efforts, isEmpty);
      await tester.pumpWidget(const SizedBox());
    });
  });

  group('the home card', () {
    late _Server server;
    late McFeed feed;
    late List<(String?, String)> remedies;

    Future<void> pump(WidgetTester tester, {bool withRemedy = true}) async {
      await _size(tester, const Size(1000, 4000));
      remedies = [];
      await tester.pumpWidget(
        MaterialApp(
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
              onRemedy: withRemedy ? (v, a) => remedies.add((v.sessionId, a.verb)) : null,
              now: DateTime.fromMillisecondsSinceEpoch(_t0 + 60000),
            ),
          ),
        ),
      );
      await feed.refresh();
      await tester.pump();
    }

    setUp(() {
      server = _Server()
        ..homeBody = _home([
          _gone(),
          {..._full(), 'needsYou': <Object>[]},
          _plain(),
        ]);
      feed = server.feed();
    });
    tearDown(() => feed.dispose());

    testWidgets('a stuck mission shows its top remedy as ONE button under its row; a legit orphan and a no-remedy mission show none', (tester) async {
      await pump(tester);
      expect(_k('mc-home-mission-remedy-e-full'), findsOneWidget);
      expect(find.descendant(of: _k('mc-home-mission-remedy-e-full'), matching: find.text('Take over as lead')), findsOneWidget);
      expect(find.text('Hand to a lead'), findsNothing);
      expect(find.descendant(of: _k('mc-home-row-mission:e-full'), matching: _k('mc-home-mission-remedy-e-full')), findsOneWidget);
      expect(_k('mc-home-mission-remedy-e-gone'), findsNothing);
      expect(_k('mc-home-mission-remedy-e-plain'), findsNothing);
      await tester.tap(_k('mc-home-mission-remedy-e-full'));
      expect(remedies, [('orph', 'take-over')]);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('no handler wired: no button', (tester) async {
      await pump(tester, withRemedy: false);
      expect(_k('mc-home-mission-remedy-e-full'), findsNothing);
      await tester.pumpWidget(const SizedBox());
    });
  });

  group('running a remedy', () {
    late List<http.Request> sent;
    late List<String> said;
    late int refreshed;
    late List<(String, String)> picked;

    Session session(String id, ServerConfig sv) => Session(
      id: id,
      name: 'store migrator',
      cwd: '/x',
      status: 'idle',
      claudeSessionId: null,
      lastActivity: 1000,
      notifyLevel: 'important',
      server: sv,
      autoCommand: '',
    );

    McRemedyRunner runner({required List<Session> sessions, int status = 200, bool pick = true}) {
      sent = [];
      said = [];
      picked = [];
      refreshed = 0;
      return McRemedyRunner(
        sessions: () => sessions,
        client: (sv) => ApiClient(
          sv,
          httpClient: MockClient((req) async {
            sent.add(req);
            return http.Response(
              jsonEncode(status == 200 ? {'id': 'orph', 'parentId': null} : {'error': 'the new parent is under this session'}),
              status,
            );
          }),
        ),
        say: said.add,
        refresh: () async => refreshed++,
        moveUnderPicked: (s, api) async {
          picked.add((s.id, s.server.name));
          return pick;
        },
      );
    }

    McVerdict verdict(Map<String, dynamic> action) => McVerdict.fromJson({
      ..._r2('orph'),
      'actions': [action],
    })!;
    McVerdictAction actionOf(McVerdict v) => v.actions.single;

    test('take-over: PATCH parentId null to the server that OWNS the session, then the efforts are read again', () async {
      final r = runner(sessions: [session('orph', _a), session('orph', _office)]);
      final v = verdict(_takeOver);
      await r.run(v, actionOf(v));
      expect(sent.single.method, 'PATCH');
      expect(
        sent.single.url.toString(),
        'http://office.test:7681/api/sessions/orph/parent',
        reason: 'the verdict names its server: Office, not Alpha',
      );
      expect(jsonDecode(sent.single.body), {'parentId': null});
      expect(refreshed, 1);
      expect(said.single, contains('store migrator'));
      expect(said.single, contains('lead'));
    });

    test('take-over refused (409): the server\'s reason is said, nothing is refreshed as if it worked', () async {
      final r = runner(sessions: [session('orph', _office)], status: 409);
      final v = verdict(_takeOver);
      await r.run(v, actionOf(v));
      expect(said.single, contains('the new parent is under this session'));
      expect(refreshed, 0);
    });

    test('a session this app does not list is said, and nothing is sent', () async {
      final r = runner(sessions: [session('someone-else', _office)]);
      final v = verdict(_takeOver);
      await r.run(v, actionOf(v));
      expect(sent, isEmpty);
      expect(said.single, contains('does not know'));
      expect(refreshed, 0);
    });

    test('a verdict that names no session has nothing to take over', () async {
      final r = runner(sessions: [session('orph', _office)]);
      final v = McVerdict.fromJson({
        'kind': 'suspect',
        'actions': [_takeOver],
      })!;
      await r.run(v, actionOf(v));
      expect(sent, isEmpty);
      expect(said, hasLength(1));
    });

    test('hand-to-lead: the picker runs for that session on its own server; a cancelled pick refreshes nothing', () async {
      var r = runner(sessions: [session('orph', _office)]);
      var v = verdict(_handTo);
      await r.run(v, actionOf(v));
      expect(picked, [('orph', 'Office')]);
      expect(sent, isEmpty, reason: 'the shared Move-under flow sends the move, not the runner');
      expect(refreshed, 1);

      r = runner(sessions: [session('orph', _office)], pick: false);
      v = verdict(_handTo);
      await r.run(v, actionOf(v));
      expect(picked, [('orph', 'Office')]);
      expect(refreshed, 0);
    });

    test('a verb this app cannot run is said, never guessed', () async {
      final r = runner(sessions: [session('orph', _office)]);
      final v = verdict({'verb': 'teleport', 'label': 'Teleport it'});
      await r.run(v, actionOf(v));
      expect(sent, isEmpty);
      expect(picked, isEmpty);
      expect(said.single, contains('Teleport it'));
    });
  });

  // An effort's id is its root session's id, so a remedy changes it: take-over makes the orphan the root of a
  // NEW effort, hand-to-lead merges it into another lead's. The page opened on the old id must follow the
  // session the remedy was run on, not say "not running any more" about the effort it just left.
  group('the effort page after a remedy', () {
    late _Server server;
    late McFeed feed;
    late McRemedyRunner runner;

    /// What the server answers once the remedy has run.
    late Map<String, dynamic> after;
    late int status;

    /// The effort after "sub" took over: it is the root of its own, with its live children; the old lead's
    /// tree keeps only what closed.
    Map<String, dynamic> tookOver() => {
      'id': 'sub',
      'name': '25851 ship-it',
      'server': 'Office',
      'machines': ['Office'],
      'lastActivity': _t0,
      'state': 'moving',
      'doing': 'Anonymizing the Migdal database',
      'verdict': null,
      'sessions': [
        _sess('sub', 0, name: '25851 ship-it', wait: {'on': 'self', 'what': 'child sessions finishing'}),
        _sess('k1', 1, name: '25879 Migdal DB', parent: 'sub', status: 'working'),
        _sess('k2', 1, name: '25880 review', parent: 'sub', status: 'working'),
      ],
      'items': _items(6),
      'needsYou': <Map<String, dynamic>>[],
    };

    Map<String, dynamic> leftBehind() => {
      ..._gone(),
      'state': 'waiting',
      'verdict': null,
      'sessions': [
        _sess('root', 0, server: 'ShoshanaNew', name: 'Ai next gen', closed: true, closedAt: _t0 - 48 * _hour),
        _sess('orch', 1, server: 'ShoshanaNew', name: 'orchestrator 3', closed: true, parent: 'root', closedAt: _t0 - 40 * _hour),
      ],
    };

    setUp(() {
      server = _Server();
      feed = server.feed();
      status = 200;
      after = _efforts();
      runner = McRemedyRunner(
        sessions: () => [for (final id in ['sub', 'orph']) _liveSession(id, _office)],
        client: (sv) => ApiClient(
          sv,
          httpClient: MockClient((req) async {
            if (status == 200) server.effortsBody = after;
            return http.Response(jsonEncode(status == 200 ? {'id': 'sub', 'parentId': null} : {'error': 'refused'}), status);
          }),
        ),
        say: (_) {},
        refresh: () => feed.refresh(show: true),
        moveUnderPicked: (s, api) async {
          server.effortsBody = after;
          return true;
        },
      );
    });
    tearDown(() => feed.dispose());

    /// The page, pushed over a host page (so a pop shows), opened on effort [id].
    Future<void> open(WidgetTester tester, String id) async {
      await _size(tester, const Size(1000, 4000));
      await tester.pumpWidget(
        MaterialApp(
          theme: AppTheme.dark,
          home: Builder(
            builder: (context) => Scaffold(
              body: TextButton(
                key: const ValueKey('host-open'),
                onPressed: () => Navigator.of(context).push(
                  MaterialPageRoute<void>(
                    builder: (_) => McEffortScreen(
                      feed: feed,
                      effortId: id,
                      onAnswer: (_) {},
                      onOpenSession: (_) {},
                      onOpenSubject: (_) {},
                      onRemedy: (v, a) => unawaited(runner.run(v, a)),
                      now: DateTime.fromMillisecondsSinceEpoch(_t0 + 60000),
                    ),
                  ),
                ),
                child: const Text('host'),
              ),
            ),
          ),
        ),
      );
      await feed.refresh();
      await tester.tap(_k('host-open'));
      await tester.pumpAndSettle();
    }

    Finder title(String text) => find.descendant(of: find.byType(AppBar), matching: find.text(text));

    Future<void> tapRemedy(WidgetTester tester, String verb) async {
      await tester.tap(_k('mc-remedy-$verb'));
      await tester.pumpAndSettle();
    }

    testWidgets('take-over: the orphan becomes the root of a NEW effort and the page shows that one, not "not running any more"', (tester) async {
      after = _efforts(efforts: [tookOver(), _full(), _plain()]);
      await open(tester, 'e-gone');
      expect(title('Ai next gen'), findsOneWidget);
      await tapRemedy(tester, 'take-over');
      expect(_k('mc-effort-gone'), findsNothing);
      expect(_k('mc-effort-page'), findsOneWidget);
      expect(title('25851 ship-it'), findsOneWidget);
      expect(_k('mc-effort-session-sub'), findsOneWidget);
      expect(_k('mc-effort-session-k1'), findsOneWidget);
    });

    testWidgets('take-over while the old effort still exists (its closed lead): the page still moves to the effort that holds the session', (tester) async {
      after = _efforts(efforts: [leftBehind(), tookOver(), _full(), _plain()]);
      await open(tester, 'e-gone');
      await tapRemedy(tester, 'take-over');
      expect(title('25851 ship-it'), findsOneWidget, reason: 'the old effort is still listed but no longer holds the session');
      expect(title('Ai next gen'), findsNothing);
      expect(_k('mc-effort-gone'), findsNothing);
    });

    testWidgets('hand-to-lead: the orphan is merged into another lead\'s effort; the page shows that one, on the session\'s own server', (tester) async {
      final lead = {
        ..._plain(),
        'id': 'lead-1',
        'name': 'The new lead',
        'server': 'Office',
        'verdict': null,
        'state': 'moving',
        'sessions': [
          _sess('lead-1', 0, name: 'the new lead'),
          _sess('orph', 1, name: 'store migrator', parent: 'lead-1'),
        ],
      };
      // The same id on another server is a different session: the page must not follow it.
      final decoy = {
        ..._plain(),
        'id': 'decoy',
        'name': 'Alpha look-alike',
        'verdict': null,
        'sessions': [_sess('orph', 0, server: 'Alpha', name: 'another orph')],
      };
      after = _efforts(efforts: [decoy, lead, _plain()]);
      await open(tester, 'e-full');
      expect(title('Migrate the store'), findsOneWidget);
      await tapRemedy(tester, 'hand-to-lead');
      expect(_k('mc-effort-gone'), findsNothing);
      expect(title('The new lead'), findsOneWidget);
      expect(title('Alpha look-alike'), findsNothing);
      expect(_k('mc-effort-session-orph'), findsOneWidget);
    });

    testWidgets('a remedy that changed nothing (refused) leaves the page on its effort', (tester) async {
      status = 409;
      await open(tester, 'e-gone');
      await tapRemedy(tester, 'take-over');
      expect(title('Ai next gen'), findsOneWidget);
      expect(_k('mc-effort-page'), findsOneWidget);
      expect(find.text('host'), findsNothing, reason: 'the page is still open');
    });

    testWidgets('no effort holds the session any more (every server answered): the page closes', (tester) async {
      after = _efforts(efforts: [_full(), _plain()]);
      await open(tester, 'e-gone');
      await tapRemedy(tester, 'take-over');
      expect(find.text('host'), findsOneWidget, reason: 'popped back to the page it was opened from');
      expect(_k('mc-effort-page'), findsNothing);
    });

    testWidgets('a server that did not answer may hold the session: the page stays, and follows it when the answer is whole', (tester) async {
      after = {..._efforts(efforts: [_full(), _plain()]), 'complete': false};
      await open(tester, 'e-gone');
      await tapRemedy(tester, 'take-over');
      expect(find.text('host'), findsNothing, reason: 'an incomplete answer is not proof the session is nowhere');
      expect(_k('mc-effort-gone'), findsOneWidget);
      server.effortsBody = _efforts(efforts: [tookOver(), _full(), _plain()]);
      await feed.refresh(show: true);
      await tester.pumpAndSettle();
      expect(_k('mc-effort-gone'), findsNothing);
      expect(title('25851 ship-it'), findsOneWidget);
    });

    testWidgets('no remedy run from the page: an effort that ended still says so and stays open', (tester) async {
      await open(tester, 'e-gone');
      server.effortsBody = _efforts(efforts: [tookOver(), _full(), _plain()]);
      await feed.refresh(show: true);
      await tester.pumpAndSettle();
      expect(_k('mc-effort-gone'), findsOneWidget);
      expect(find.text('host'), findsNothing);
    });
  });
}
