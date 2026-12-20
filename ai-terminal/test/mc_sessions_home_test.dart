// #603 - Mission Control's Missions tab: the session list as the home, grouped by mission. The wire
// (tolerant), the feed (an older authority, a failed read), the home (the count, each card with its
// chain and item, owed first, rows with their counts, who asks, suggestions), one mission, the Missions
// tab gate, and what a tap DOES (answer, attach, move). From SYNTHETIC rows in the documented shape
// (`test/fixtures/mc_sessions.json`); the server owns every rule, so the tests feed its answer and read
// what is on screen and what went over the wire.
import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:ai_terminal/api/api_client.dart';
import 'package:ai_terminal/api/mc_models.dart';
import 'package:ai_terminal/api/models.dart';
import 'package:ai_terminal/screens/mission_control/answer_sheet.dart';
import 'package:ai_terminal/screens/mission_control/card_context_sheet.dart';
import 'package:ai_terminal/screens/mission_control/card_decision.dart' show kMcCollapse, kMcUndoWindow;
import 'package:ai_terminal/services/mc_card_context.dart' show McContextReply;
import 'package:ai_terminal/screens/mission_control/question_panel.dart';
import 'package:ai_terminal/screens/mission_control/sessions_home_view.dart';
import 'package:ai_terminal/screens/mission_control/sessions_parts.dart';
import 'package:ai_terminal/services/mc_analyst.dart';
import 'package:ai_terminal/services/mc_feed.dart';
import 'package:ai_terminal/services/mc_sessions_actions.dart';
import 'package:ai_terminal/services/mc_sessions_feed.dart';
import 'package:ai_terminal/services/session_repository.dart';
import 'package:ai_terminal/services/session_selection.dart';
import 'package:ai_terminal/theme/app_theme.dart';
import 'package:ai_terminal/util/launch_command.dart';
import 'package:ai_terminal/util/session_draft.dart';
import 'package:ai_terminal/widgets/new_session_sheet.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

const _office = ServerConfig(name: 'Office', baseUrl: 'http://alpha.test:7681', bearerToken: 'ta');
const _home = ServerConfig(name: 'Home', baseUrl: 'http://home.test:7681', bearerToken: 'th');

const int _t0 = 1767223080000;

Map<String, dynamic> _fixture() => jsonDecode(File('test/fixtures/mc_sessions.json').readAsStringSync()) as Map<String, dynamic>;
Map<String, dynamic> _now() => jsonDecode(File('test/fixtures/mc_now.json').readAsStringSync()) as Map<String, dynamic>;

/// A request the authority saw.
class _Call {
  _Call(this.method, this.path, this.body);
  final String method;
  final String path;
  final Map<String, dynamic>? body;
}

/// What the servers answer: Now (so Mission Control knows its server), the sessions home, and the writes.
class _Server {
  int sessionsStatus = 200;
  Object? sessionsBody;
  final List<_Call> calls = [];
  List<ServerConfig> servers = const [_office];

  ApiClient client(ServerConfig sv) => ApiClient(sv, httpClient: MockClient((req) async {
        Map<String, dynamic>? body;
        if (req.body.isNotEmpty) {
          final d = jsonDecode(req.body);
          if (d is Map<String, dynamic>) body = d;
        }
        calls.add(_Call(req.method, req.url.path, body));
        if (req.url.path == '/api/mc/sessions' && req.method == 'GET') {
          if (sessionsStatus != 200) return http.Response(jsonEncode({'error': 'no'}), sessionsStatus);
          return http.Response(jsonEncode(sessionsBody ?? _fixture()), 200);
        }
        if (req.url.path.endsWith('/attach')) return http.Response(jsonEncode({'id': 'x'}), 200);
        if (req.url.path.endsWith('/parent')) return http.Response('{}', 200);
        if (req.url.path.endsWith('/prompt')) return http.Response(jsonEncode({'delivered': true}), 200);
        if (req.url.path == '/api/mc/now') return http.Response(jsonEncode(_now()), 200);
        return http.Response(jsonEncode({'error': 'Not found'}), 404);
      }));

  McFeed feed() => McFeed(servers: () => servers, client: client);
  List<_Call> to(String method, String suffix) => [for (final c in calls) if (c.method == method && c.path.endsWith(suffix)) c];
}

Session _session(String id, String name, ServerConfig server) => Session(
      id: id,
      name: name,
      cwd: '/w',
      status: 'idle',
      claudeSessionId: null,
      lastActivity: null,
      notifyLevel: 'important',
      server: server,
    );

Future<void> _size(WidgetTester tester, Size s) async {
  tester.view.physicalSize = s;
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
}

Finder _k(String key) => find.byKey(ValueKey(key));

String _plain(WidgetTester tester, String key) {
  final t = tester.widget<Text>(_k(key));
  return t.data ?? t.textSpan!.toPlainText();
}

/// The words of the first Text under the keyed widget.
String _firstText(WidgetTester tester, String key) {
  final t = tester.widget<Text>(find.descendant(of: _k(key), matching: find.byType(Text)).first);
  return t.data ?? t.textSpan!.toPlainText();
}

double _top(WidgetTester tester, String key) => tester.getTopLeft(_k(key)).dy;
double _left(WidgetTester tester, String key) => tester.getTopLeft(_k(key)).dx;

Future<void> _settle(WidgetTester tester) async {
  for (var i = 0; i < 8; i++) {
    await tester.pump(const Duration(milliseconds: 50));
  }
}

void main() {
  // #715: McFeed reads its cold-launch cache from the store before its first ask.
  setUp(() => SharedPreferences.setMockInitialValues({}));
  setUp(() {
    SharedPreferences.setMockInitialValues({});
    SessionSelection.instance.reset();
  });
  tearDown(() {
    SessionSelection.instance.reset();
    SessionRepository.instance.debugSetMcSessionsSupported(_office.baseUrl, false);
  });

  group('wire', () {
    test('every field is read: cards with their chain and item, rows with their counts and kids', () {
      final h = McSessionsHome.fromJson(_fixture());
      expect(h.waitingCount, 2);
      expect(h.waiting.length, 3);
      final c = h.waiting[1];
      expect(c.card.id, 'Office|s-parser|decision:1');
      expect(c.card.decision!.options.length, 2);
      expect(c.mission.id, 'lead-widgets');
      expect(c.chain.map((s) => s.name), ['parser fixes', '9001 parser timeout']);
      expect(c.owed, isTrue);
      expect(c.item!.under!.count, 7);
      expect(c.item!.under!.type, 'Feature');
      expect(h.waiting.first.owed, isFalse);
      final r = h.rowById('lead-widgets')!;
      expect(r.open.map((o) => '${o.stage}:${o.count}'), ['in-review:4', 'fixing:2', 'to-start:1']);
      expect(r.finished.total, 48);
      expect(r.finished.merged, 39);
      expect(r.waitsYou!.depth, 2);
      expect(r.kids.map((k) => k.id), ['s-fix', 's-cache', 's-parser'], reason: 'the order the server sent, not the tree order');
      expect(r.kids[2].asksYou, isTrue);
      expect(r.closedCount, 3);
      expect(h.rowById('lead-clarity')!.suggest!.key, 'ado:26100');
      expect(h.rowById('lead-drone')!.item, isNull);
    });

    test('junk and absent fields are tolerated, never thrown', () {
      expect(McSessionsHome.fromJson(null).rows, isEmpty);
      expect(McSessionsHome.fromJson('junk').waiting, isEmpty);
      final h = McSessionsHome.fromJson({
        'waiting': [7, {'id': 'c1'}, {'id': 'c2', 'mission': {'id': 'm'}}],
        'rows': [3, {'id': 'r1'}, {'id': 'r2', 'open': 'x', 'kids': 5, 'finished': 4, 'waitsYou': 'x'}],
      });
      expect(h.waiting.map((w) => w.card.id), ['c2'], reason: 'a card with no mission is no card of this home');
      expect(h.waiting.single.owed, isTrue, reason: 'absent owed reads as owed: a debt is never hidden');
      expect(h.rows.map((r) => r.id), ['r1', 'r2']);
      expect(h.rows.last.open, isEmpty);
      expect(h.rows.last.kids, isEmpty);
      expect(h.rows.last.finished.total, 0);
      expect(h.rows.last.waitsYou, isNull);
      expect(h.waitingCount, 1);
      expect(h.complete, isTrue);
    });
  });

  group('the feed', () {
    late _Server server;
    late McFeed mc;
    late McSessionsFeed feed;

    setUp(() async {
      server = _Server();
      mc = server.feed();
      await mc.refresh();
      feed = McSessionsFeed(feed: mc, client: server.client);
    });
    tearDown(() {
      feed.dispose();
      mc.dispose();
    });

    test('reads the sessions from the server that answered Now', () async {
      await feed.refresh();
      expect(feed.status, McSessionsStatus.ready);
      expect(feed.home!.rows.length, 6);
      expect(feed.message, isNull);
    });

    test('an authority with no route (404): unsupported, and not asked again for a while', () async {
      server.sessionsStatus = 404;
      await feed.refresh();
      expect(feed.status, McSessionsStatus.unsupported);
      final asked = server.calls.where((c) => c.path == '/api/mc/sessions').length;
      await feed.refresh();
      expect(server.calls.where((c) => c.path == '/api/mc/sessions').length, asked);
      await feed.refresh(force: true);
      expect(server.calls.where((c) => c.path == '/api/mc/sessions').length, asked + 1, reason: 'the refresh button always asks');
    });

    test('a failed read keeps the last answer and says why it is old', () async {
      await feed.refresh();
      server.sessionsStatus = 500;
      await feed.refresh();
      expect(feed.home, isNotNull);
      expect(feed.status, McSessionsStatus.ready);
      expect(feed.message, startsWith('The sessions could not be read'));
    });

    test('#513 it polls while any screen watches it: two can, and either may leave first', () {
      feed.watch(); // Now's rows
      feed.watch(); // a mission's page over them
      feed.unwatch(); // the rows leave first
      expect(feed.active, isTrue, reason: 'the page still shows');
      feed.unwatch();
      expect(feed.active, isFalse, reason: 'nothing shows the missions: no poll');
      feed.unwatch();
      expect(feed.active, isFalse);
      feed.watch();
      expect(feed.active, isTrue, reason: 'an extra unwatch never leaves the count below zero');
      feed.unwatch();
    });

    test('an answer with no rows is no sessions home', () async {
      server.sessionsBody = {'waiting': <dynamic>[]};
      await feed.refresh();
      expect(feed.home, isNull);
      expect(feed.status, McSessionsStatus.failed);
    });
  });

  group('the words', () {
    test('who asks is worded by depth', () {
      expect(mcWaitsYouLine(const McWaitsYou(depth: 0)), 'The main session asks you');
      expect(mcWaitsYouLine(const McWaitsYou(depth: 1, sessionName: 'login QA')), 'A child asks you: login QA');
      expect(mcWaitsYouLine(const McWaitsYou(depth: 2, sessionName: 'parser')), 'A grandchild asks you: parser');
      expect(mcWaitsYouLine(const McWaitsYou(depth: 5, sessionName: 'deep')), 'A session below asks you: deep');
      expect(mcWaitsYouLine(const McWaitsYou(depth: 1)), 'A child asks you');
    });

    test('open work by stage, finished as one line', () {
      expect(mcOpenLine(const [McOpenCount(stage: 'in-review', count: 4), McOpenCount(stage: 'fixing', count: 2), McOpenCount(stage: 'to-start', count: 1)]),
          'Open: 4 in review · 2 fixing · 1 to start');
      expect(mcOpenLine(const []), 'No open work items');
      expect(mcFinishedLine(const McFinishedCount(total: 48, merged: 39, tested: 9)), '48 finished (39 merged, 9 tested)');
      expect(mcFinishedLine(const McFinishedCount(total: 3)), '3 finished');
      expect(mcFinishedLine(const McFinishedCount()), isNull);
      expect(mcClosedNote(1), '1 finished session not shown');
      expect(mcClosedNote(3), '3 finished sessions not shown');
    });
  });

  // #513 - Missions is a grouping inside Now: its rows ([McMissionRows]) and, a row tapped, the mission's page
  // ([McMissionPage]) with that mission's cards. [page] null: the rows; else the page of that main session.
  group('the missions', () {
    late _Server server;
    late McFeed mc;
    late McSessionsFeed feed;
    late List<String> opened;
    late List<(String, String)> answers;

    Future<void> pump(WidgetTester tester,
        {Size size = const Size(1200, 4200), List<Session>? sessions, bool wentOut = false, Future<bool>? sendGate, String? page, String query = ''}) async {
      await _size(tester, size);
      opened = [];
      answers = [];
      final actions = McSessionsActions(
        client: server.client,
        sessions: () => sessions ?? [_session('s-parser', 'parser timeout', _office), _session('lead-clarity', 'Docs clarity', _home), _session('lead-widgets', 'Widgets module', _office)],
        authority: () => mc.servedBy,
        canMove: (_) => true,
        changed: () {},
      );
      await tester.pumpWidget(MaterialApp(
        theme: AppTheme.dark,
        home: McQuestionScope(
          analyst: McAnalyst(servers: () => const [], client: ApiClient.new),
          onSend: (c, t, s) async => true,
          onAnswer: (_) {},
          answerPort: McAnswerPort(
            pendingQuestion: (_) async => null,
            answerQuestion: (_, _, _) async => true,
            send: (c, t) async {
              answers.add((c.id, t));
              if (wentOut) mc.answerWentOut(c, shown: t);
              return sendGate == null ? true : await sendGate;
            },
            openSession: (_) {},
          ),
          contextPort: McCardContextPort(
            reply: (_) async => const McContextReply(),
            items: (_) async => const [],
            openSubject: (_) {},
            answer: (_) {},
            openSession: (_) {},
          ),
          // #718 - the app's one card lifecycle, as Mission Control's home places it.
          lives: mc.lives,
          child: page != null
              ? McMissionPage(
                  feed: feed,
                  actions: actions,
                  leadId: page,
                  onOpenSession: opened.add,
                  now: DateTime.fromMillisecondsSinceEpoch(_t0 + 60000),
                )
              : Scaffold(
                  body: ListView(children: [
                    McMissionRows(
                      feed: feed,
                      actions: actions,
                      onOpenSession: opened.add,
                      query: query,
                      now: DateTime.fromMillisecondsSinceEpoch(_t0 + 60000),
                    ),
                  ]),
                ),
        ),
      ));
      await _settle(tester);
    }

    setUp(() async {
      server = _Server();
      mc = server.feed();
      await mc.refresh();
      feed = McSessionsFeed(feed: mc, client: server.client);
    });
    tearDown(() {
      feed.dispose();
      mc.dispose();
    });

    testWidgets('#649 on a mission page a poll never removes or moves a card; the pill or a pull shows the latest', (tester) async {
      await pump(tester, page: 'lead-ai');
      const ai = 'Office|lead-ai|decision:2';
      const maybe = 'Office|s-old|decision:9';
      const fresh = 'Office|s-limits|decision:5';
      final top = tester.getTopLeft(_k('mc-sess-card-$ai')).dy;
      final body = _fixture();
      final waiting = (body['waiting'] as List).cast<Map<String, dynamic>>();
      // Another session of the same mission asks; the maybe-answered card is gone from the server's list.
      final next = {...waiting.firstWhere((w) => w['id'] == ai), 'id': fresh, 'what': 'A new one'};
      body['waiting'] = [next, ...waiting.where((w) => w['id'] != maybe)];
      server.sessionsBody = body;
      await feed.refresh();
      await _settle(tester);
      expect(_k('mc-sess-card-$maybe'), findsOneWidget, reason: 'the card the server dropped stays');
      expect(tester.widget<Opacity>(_k('mc-sess-dim-$maybe')).opacity, 0.4, reason: 'dimmed, at the same height');
      expect(find.descendant(of: _k('mc-sess-card-$maybe'), matching: _k('mc-sess-gone-$maybe')), findsOneWidget, reason: '#661 it says why');
      expect(_k('mc-sess-card-$fresh'), findsNothing, reason: 'a new card waits behind the pill');
      expect(tester.getTopLeft(_k('mc-sess-card-$ai')).dy, top, reason: 'nothing on screen moved');
      expect(find.text('1 new · 1 done - show the latest'), findsOneWidget);
      await tester.tap(_k('mc-sessions-latest'));
      await _settle(tester);
      expect(_k('mc-sess-card-$maybe'), findsNothing);
      expect(_k('mc-sess-card-$fresh'), findsOneWidget);
      // A pull to refresh is the same ask: held until then.
      server.sessionsBody = _fixture();
      await feed.refresh();
      await _settle(tester);
      expect(_k('mc-sess-card-$maybe'), findsNothing);
      await feed.refresh(force: true, show: true);
      await _settle(tester);
      expect(_k('mc-sess-card-$maybe'), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('#661 a renamed card stays where it was and answers with the new id; a changed one shows both wordings', (tester) async {
      await pump(tester, page: 'lead-widgets');
      const parser = 'Office|s-parser|decision:1';
      final top = tester.getTopLeft(_k('mc-sess-card-$parser')).dy;
      Map<String, dynamic> renamed(String id, {String? question}) {
        final body = _fixture();
        final waiting = (body['waiting'] as List).cast<Map<String, dynamic>>();
        final i = waiting.indexWhere((w) => w['id'] == parser);
        final w = {...waiting[i], 'id': id};
        if (question != null) w['decision'] = {...w['decision'] as Map<String, dynamic>, 'question': question};
        waiting[i] = w;
        return body;
      }

      server.sessionsBody = renamed('Office|s-parser|decision:7');
      await feed.refresh();
      await _settle(tester);
      const next = 'Office|s-parser|decision:7';
      expect(_k('mc-sess-card-$next'), findsOneWidget);
      expect(_k('mc-sess-gone-$next'), findsNothing);
      expect(tester.getTopLeft(_k('mc-sess-card-$next')).dy, top);
      await tester.tap(_k('mc-sess-option-$next-0'));
      await tester.pump();
      await tester.pump(kMcUndoWindow + const Duration(milliseconds: 300));
      await _settle(tester);
      expect(answers.map((a) => a.$1), [next]);

      server.sessionsBody = renamed('Office|s-parser|decision:8', question: 'Give the parser a second worker?');
      await feed.refresh();
      await _settle(tester);
      const last = 'Office|s-parser|decision:8';
      expect(tester.widget<Text>(_k('mc-sess-question-$last')).data, 'Give the parser a second worker?');
      expect(tester.widget<Text>(_k('mc-sess-old-$last')).data, startsWith('Raise the cold-start timeout'));
      expect(tester.widget<Text>(_k('mc-sess-old-$last')).style!.decoration, TextDecoration.lineThrough);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('#661 a card answered here keeps its "Answered" line when its session asks the next question', (tester) async {
      await pump(tester, wentOut: true, page: 'lead-widgets');
      const id = 'Office|s-parser|decision:1';
      final top = tester.getTopLeft(_k('mc-sess-card-$id')).dy;
      await tester.tap(_k('mc-sess-option-$id-0'));
      await tester.pump();
      await tester.pump(kMcUndoWindow + const Duration(milliseconds: 300));
      await _settle(tester);
      final body = _fixture();
      final waiting = (body['waiting'] as List).cast<Map<String, dynamic>>();
      final i = waiting.indexWhere((w) => w['id'] == id);
      waiting[i] = {
        ...waiting[i],
        'id': 'Office|s-parser|decision:9',
        'what': 'And the queue?',
        'decision': {...waiting[i]['decision'] as Map<String, dynamic>, 'question': 'Which queue?'},
      };
      server.sessionsBody = body;
      await feed.refresh();
      await _settle(tester);
      expect(_plain(tester, 'mc-sess-status-$id'), startsWith('Answered:'));
      expect(_k('mc-sess-card-Office|s-parser|decision:9'), findsNothing, reason: 'the next question waits behind the pill');
      expect(tester.getTopLeft(_k('mc-sess-card-$id')).dy, top);
      expect(find.text('1 new · 1 done - show the latest'), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('#649 only the cards are held: the mission itself is always the latest answer', (tester) async {
      await pump(tester, page: 'lead-widgets');
      final body = _fixture();
      final rows = (body['rows'] as List).cast<Map<String, dynamic>>();
      rows[0]['doing'] = 'Doing something new now';
      (body['waiting'] as List).removeWhere((w) => (w as Map)['id'] == 'Office|s-parser|decision:1');
      server.sessionsBody = body;
      await feed.refresh();
      await _settle(tester);
      expect(_k('mc-sess-card-Office|s-parser|decision:1'), findsOneWidget, reason: 'the card is held');
      expect(find.textContaining('Doing something new now'), findsOneWidget, reason: 'the mission is live');
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('#649 a card answered here that the server then dropped was taken: never "Not taken"', (tester) async {
      await pump(tester, page: 'lead-widgets');
      const id = 'Office|s-parser|decision:1';
      await tester.tap(_k('mc-sess-option-$id-0'));
      await tester.pump();
      final body = _fixture();
      (body['waiting'] as List).removeWhere((w) => (w as Map)['id'] == id);
      server.sessionsBody = body;
      await tester.pump(kMcUndoWindow + const Duration(milliseconds: 300));
      await _settle(tester);
      expect(answers.map((a) => a.$1), [id]);
      await feed.refresh();
      await _settle(tester);
      expect(_k('mc-sess-card-$id'), findsOneWidget, reason: 'held');
      expect(find.textContaining('Not taken'), findsNothing);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('#719 a card the server stops asking inside its Undo window says so in its row; Take it back still works', (tester) async {
      await pump(tester, page: 'lead-widgets');
      const id = 'Office|s-parser|decision:1';
      await tester.tap(_k('mc-sess-option-$id-0'));
      await tester.pump();
      final body = _fixture();
      (body['waiting'] as List).removeWhere((w) => (w as Map)['id'] == id);
      server.sessionsBody = body;
      await feed.refresh();
      await _settle(tester);
      expect(_plain(tester, 'mc-sess-status-$id'), contains('(no longer asked)'));
      await tester.tap(_k('mc-sess-undo-$id'));
      await tester.pumpAndSettle();
      await tester.pump(kMcUndoWindow + const Duration(seconds: 1));
      expect(answers, isEmpty);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('#718 no re-read of the list, failed or not, says "Not taken"; the worker\'s report does, on the card', (tester) async {
      await pump(tester, page: 'lead-widgets');
      const id = 'Office|s-parser|decision:1';
      await tester.tap(_k('mc-sess-option-$id-0'));
      await tester.pump();
      server.sessionsStatus = 500;
      await tester.pump(kMcUndoWindow + const Duration(milliseconds: 300));
      await _settle(tester);
      expect(answers.map((a) => a.$1), [id]);
      await feed.refresh();
      await _settle(tester);
      expect(find.textContaining('Not taken'), findsNothing, reason: 'the list on screen is from before the answer');
      server.sessionsStatus = 200;
      await feed.refresh();
      await _settle(tester);
      expect(find.textContaining('Not taken'), findsNothing, reason: 'still listed is no proof: no report yet');
      // The worker reports the session did not take what was typed (submitUnconfirmed, #179).
      mc.lives.notTakenBy(null, 's-parser');
      await _settle(tester);
      expect(_plain(tester, 'mc-sess-status-$id'), startsWith('Not taken'));
      expect(_k('mc-sess-option-$id-0'), findsOneWidget, reason: 'the whole card is back, answering again');
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('a card shows where it comes from: mission > child > grandchild, then its age', (tester) async {
      await pump(tester, page: 'lead-widgets');
      expect(_firstText(tester, 'mc-sess-chain-Office|s-parser|decision:1'),
          'Widgets module › parser fixes (child) › 9001 parser timeout (grandchild) · 9 min');
      await pump(tester, page: 'lead-ai');
      expect(_firstText(tester, 'mc-sess-chain-Office|lead-ai|decision:2'), 'AI questions epic · 40 min',
          reason: 'the main session itself asks: no chain');
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('a card shows the item it is about and "1 of N items under <its parent>"', (tester) async {
      await pump(tester, page: 'lead-widgets');
      const id = 'Office|s-parser|decision:1';
      expect(find.descendant(of: _k('mc-sess-card-$id'), matching: find.text('PBI 9001')), findsOneWidget);
      expect(find.descendant(of: _k('mc-sess-card-$id'), matching: find.text('Parser read times out after 30 s on a cold start')), findsOneWidget);
      expect(_plain(tester, 'mc-sess-under-$id'), '· 1 of 7 items under Feature 100 Widget checks');
      await pump(tester, page: 'lead-ai');
      expect(_k('mc-sess-under-Office|lead-ai|decision:2'), findsNothing, reason: 'no item, no line');
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('the question is the biggest text, with its context and the options as buttons', (tester) async {
      await pump(tester, page: 'lead-widgets');
      const id = 'Office|s-parser|decision:1';
      final q = tester.widget<Text>(_k('mc-sess-question-$id'));
      expect(q.data, startsWith('Raise the cold-start timeout to 60 s'));
      expect(q.style!.fontSize, 20);
      expect(find.text('The parser needs up to 45 s on a cold start.'), findsOneWidget);
      expect(_k('mc-sess-option-$id-0'), findsOneWidget);
      expect(_k('mc-sess-option-$id-1'), findsOneWidget);
      expect(find.descendant(of: _k('mc-sess-option-$id-0'), matching: find.text('Retry 3 x 30 s')), findsOneWidget);
      expect(find.descendant(of: _k('mc-sess-option-$id-0'), matching: find.textContaining('Recommended')), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('a card that may already be answered is listed after the real ones, muted', (tester) async {
      await pump(tester, page: 'lead-ai');
      const real = 'Office|lead-ai|decision:2';
      const maybe = 'Office|s-old|decision:9';
      // The server's answer lists it FIRST; the app puts the debts before it.
      expect(_top(tester, 'mc-sess-card-$maybe'), greaterThan(_top(tester, 'mc-sess-card-$real')));
      expect(_plain(tester, 'mc-sess-maybe-$maybe'), 'It may already be answered');
      final fade = tester.widget<Opacity>(find.ancestor(of: _k('mc-sess-maybe-$maybe'), matching: find.byType(Opacity)).first);
      expect(fade.opacity, lessThan(1));
      expect(_k('mc-sess-maybe-$real'), findsNothing);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('an option answers through the answer port, after the Undo window; Undo stops it', (tester) async {
      await pump(tester, page: 'lead-widgets');
      const id = 'Office|s-parser|decision:1';
      await tester.tap(_k('mc-sess-option-$id-1'));
      await tester.pump();
      expect(_plain(tester, 'mc-sess-status-$id'), startsWith('Answering: Timeout 60 s'));
      expect(_k('mc-sess-option-$id-1'), findsNothing, reason: '#719 the card is folded into its row from the tap');
      expect(_k('mc-sess-undo-$id'), findsOneWidget);
      await tester.pump(const Duration(seconds: 2));
      expect(answers, isEmpty, reason: 'nothing is sent inside the Undo window');
      // Take it back, on the row itself.
      await tester.tap(_k('mc-sess-undo-$id'));
      await tester.pumpAndSettle();
      await tester.pump(const Duration(seconds: 6));
      expect(answers, isEmpty, reason: 'Take it back stopped it');
      expect(_k('mc-sess-status-$id'), findsNothing);
      expect(_k('mc-sess-option-$id-1'), findsOneWidget, reason: 'the whole card is back');

      await tester.tap(_k('mc-sess-option-$id-0'));
      await tester.pump();
      await tester.pump(kMcUndoWindow + const Duration(milliseconds: 200));
      await tester.pump();
      expect(answers, [(id, 'Retry 3 x 30 s')]);
      expect(_plain(tester, 'mc-sess-status-$id'), startsWith('Answered: Retry 3 x 30 s'));
      // The home reads again soon after an answer: the card leaves the server's list in seconds.
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('#719 the card folds at the tap into "Answering", then "Sending" until the session answers, and opens again if the send fails',
        (tester) async {
      final gate = Completer<bool>();
      await pump(tester, sendGate: gate.future, page: 'lead-widgets');
      const id = 'Office|s-parser|decision:1';
      final top = tester.getTopLeft(_k('mc-sess-card-$id')).dy;
      final tall = tester.getSize(_k('mc-sess-card-$id')).height;
      await tester.tap(_k('mc-sess-option-$id-0'));
      await tester.pump();
      await tester.pump(kMcCollapse);
      expect(_plain(tester, 'mc-sess-status-$id'), startsWith('Answering: Retry 3 x 30 s'));
      expect(tester.getSize(_k('mc-sess-card-$id')).height, lessThan(tall / 2), reason: 'a one-line row, not the whole card');
      expect(_k('mc-sess-question-$id'), findsNothing);
      await tester.pump(kMcUndoWindow + const Duration(milliseconds: 200));
      await tester.pump(kMcCollapse);
      expect(answers, [(id, 'Retry 3 x 30 s')], reason: 'asked, not answered yet');
      expect(_plain(tester, 'mc-sess-status-$id'), startsWith('Sending: Retry 3 x 30 s'));
      expect(_k('mc-sess-option-$id-0'), findsNothing);
      gate.complete(false);
      await tester.pumpAndSettle();
      expect(_k('mc-sess-status-$id'), findsNothing, reason: 'the send did not hold: the card is back');
      expect(_k('mc-sess-option-$id-0'), findsOneWidget);
      expect(tester.getTopLeft(_k('mc-sess-card-$id')).dy, top);
      expect(tester.getSize(_k('mc-sess-card-$id')).height, tall);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('Open opens the card\'s context sheet, the existing one', (tester) async {
      await pump(tester, page: 'lead-widgets');
      await tester.tap(_k('mc-sess-open-Office|s-parser|decision:1'));
      await _settle(tester);
      expect(find.byType(McCardContextSheet), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('a row: name, item and machine, what it is doing, who asks, open work by stage, finished as one muted line', (tester) async {
      await pump(tester);
      expect(find.text('Widgets module'), findsWidgets);
      expect(find.text('Feature 100 · Office'), findsOneWidget);
      expect(find.text('Fixing the last parser and cache checks; the screens are done.'), findsOneWidget);
      expect(_plain(tester, 'mc-sess-open-line-lead-widgets'), 'Open: 4 in review · 2 fixing · 1 to start');
      expect(_plain(tester, 'mc-sess-finished-lead-widgets'), '48 finished (39 merged, 9 tested)');
      expect(tester.widget<Text>(_k('mc-sess-finished-lead-widgets')).style!.color, AppColors.onSurfaceVariant, reason: 'muted');
      expect(find.text('single session · Home'), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('who asks is worded by depth', (tester) async {
      await pump(tester);
      expect(_plain(tester, 'mc-sess-waits-lead-ai'), 'The main session asks you');
      expect(_plain(tester, 'mc-sess-waits-lead-qa'), 'A child asks you: login screen QA');
      expect(_plain(tester, 'mc-sess-waits-lead-widgets'), 'A grandchild asks you: 9001 parser timeout');
      expect(_plain(tester, 'mc-sess-waits-lead-deep'), 'A session below asks you: third level');
      expect(_k('mc-sess-waits-lead-drone'), findsNothing);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('an arrow opens the live sessions inside it, indented by depth, with the finished ones counted', (tester) async {
      await pump(tester);
      expect(_k('mc-sess-kids-lead-widgets'), findsNothing);
      await tester.tap(_k('mc-sess-toggle-lead-widgets'));
      await _settle(tester);
      expect(_k('mc-sess-kids-lead-widgets'), findsOneWidget);
      // Tree order: a session after its parent, whatever the order it came in.
      expect(_top(tester, 'mc-sess-kid-s-fix'), lessThan(_top(tester, 'mc-sess-kid-s-parser')));
      expect(_top(tester, 'mc-sess-kid-s-parser'), lessThan(_top(tester, 'mc-sess-kid-s-cache')));
      expect(_left(tester, 'mc-sess-kid-s-parser') - _left(tester, 'mc-sess-kid-s-fix'), 22, reason: 'a grandchild is one step in from its parent');
      expect(_left(tester, 'mc-sess-kid-s-cache'), _left(tester, 'mc-sess-kid-s-fix'));
      expect(_plain(tester, 'mc-sess-closed-lead-widgets'), '3 finished sessions not shown');
      expect(find.text('grandchild · asks you'), findsOneWidget);
      // A row with no live session inside has no arrow.
      expect(_k('mc-sess-toggle-lead-clarity'), findsNothing);
      await tester.tap(_k('mc-sess-kid-s-parser'));
      expect(opened, ['s-parser']);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('a session that reported an item: "It reported ...", and Attach calls the attach route', (tester) async {
      await pump(tester);
      expect(_plain(tester, 'mc-sess-suggest-lead-clarity'), 'It reported PBI 26100.');
      await tester.tap(_k('mc-sess-attach-suggest-lead-clarity'));
      await _settle(tester);
      final posts = server.to('POST', '/api/mc/sessions/lead-clarity/attach');
      expect(posts.length, 1);
      expect(posts.single.body, {'ref': 'ado:26100'});
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('no item and nothing reported: "Attach a tracker item" asks for a ref in a small dialog', (tester) async {
      await pump(tester);
      expect(_k('mc-sess-attach-lead-widgets'), findsNothing, reason: 'it has an item');
      await tester.tap(_k('mc-sess-attach-lead-drone'));
      await _settle(tester);
      expect(_k('mc-attach-field'), findsOneWidget);
      await tester.enterText(_k('mc-attach-field'), 'acme/widgets#12');
      await tester.tap(_k('mc-attach-ok'));
      await _settle(tester);
      expect(server.to('POST', '/api/mc/sessions/lead-drone/attach').single.body, {'ref': 'acme/widgets#12'});
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('Move into a mission: a row picked becomes a child of that mission\'s main session', (tester) async {
      await pump(tester);
      await tester.tap(_k('mc-sess-menu-lead-clarity'));
      await _settle(tester);
      await tester.tap(_k('mc-menu-move'));
      await _settle(tester);
      expect(_k('mc-move-own'), findsNothing, reason: 'a top-level row has nothing to move out of');
      expect(_k('mc-move-pick-lead-clarity'), findsNothing, reason: 'not into itself');
      await tester.tap(_k('mc-move-pick-lead-widgets'));
      await _settle(tester);
      final moves = server.to('PATCH', '/api/sessions/lead-clarity/parent');
      expect(moves.length, 1);
      expect(moves.single.body, {'parentId': 'lead-widgets'});
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('a session inside a mission can go back to "Its own" (parentId null)', (tester) async {
      await pump(tester);
      await tester.tap(_k('mc-sess-toggle-lead-widgets'));
      await _settle(tester);
      await tester.tap(_k('mc-sess-kid-move-s-parser'));
      await _settle(tester);
      expect(_k('mc-move-pick-lead-widgets'), findsNothing, reason: 'it is already in that mission');
      await tester.tap(_k('mc-move-own'));
      await _settle(tester);
      expect(server.to('PATCH', '/api/sessions/s-parser/parent').single.body, {'parentId': null});
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('a session the app does not know is never moved on a guess', (tester) async {
      await pump(tester, sessions: const []);
      await tester.tap(_k('mc-sess-menu-lead-clarity'));
      await _settle(tester);
      await tester.tap(_k('mc-menu-move'));
      await _settle(tester);
      await tester.tap(_k('mc-move-pick-lead-widgets'));
      await _settle(tester);
      expect(server.to('PATCH', '/parent'), isEmpty);
      expect(find.textContaining('does not know Docs clarity on Home: nothing was moved'), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('#513 the rows list no card of their own: the cards are Now\'s', (tester) async {
      await pump(tester);
      expect(find.byKey(const ValueKey('mc-sess-card-Office|s-parser|decision:1')), findsNothing);
      expect(_k('mc-sessions-title'), findsNothing);
      expect(_k('mc-sess-row-lead-widgets'), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('#513 a row tapped opens its mission\'s page, carrying the scope its cards answer through', (tester) async {
      await pump(tester);
      await tester.tap(_k('mc-sess-row-lead-ai'));
      await tester.pumpAndSettle();
      expect(find.byType(McMissionPage), findsOneWidget);
      expect(_plain(tester, 'mc-mission-title'), 'AI questions epic');
      expect(McQuestionScope.maybeOf(tester.element(find.byType(McMissionPage)))?.answerPort, isNotNull);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('#513 Now\'s search cuts the rows: by name, what it does, its item or a session inside it', (tester) async {
      await pump(tester, query: 'parser timeout');
      expect(_k('mc-sess-row-lead-widgets'), findsOneWidget, reason: 'a session inside it matches');
      expect(_k('mc-sess-row-lead-ai'), findsNothing);
      await pump(tester, query: 'nothing like this');
      expect(_plain(tester, 'mc-sessions-empty'), 'No mission matches "nothing like this".');
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('phone: one column', (tester) async {
      await pump(tester, size: const Size(420, 5200));
      // The counts sit under the row, not beside it.
      expect(_top(tester, 'mc-sess-open-line-lead-widgets'), greaterThan(_top(tester, 'mc-sess-row-lead-widgets') + 20));
      expect(_left(tester, 'mc-sess-open-line-lead-widgets'), lessThan(200));
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('desktop: the counts sit beside the row', (tester) async {
      await pump(tester);
      expect(_left(tester, 'mc-sess-open-line-lead-widgets'), greaterThan(_left(tester, 'mc-sess-row-lead-widgets') + 400));
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('an authority too old for the route says so', (tester) async {
      server.sessionsStatus = 404;
      await pump(tester);
      expect(_k('mc-sessions-unsupported'), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
    });

    // #758 - the notification control on every row: a bell for a session the app knows, none for one it
    // does not, and a long-press that opens the picker without opening the mission.
    testWidgets('a row and a live session inside it carry the bell; a long-press opens the picker, a tap still opens the row', (tester) async {
      addTearDown(() => SessionRepository.instance.debugSetSessions(const []));
      SessionRepository.instance.debugSetSessions([_session('lead-widgets', 'Widgets module', _office), _session('s-fix', 'parser fixes', _office)]);
      await pump(tester);
      await tester.tap(_k('mc-sess-toggle-lead-widgets'));
      await _settle(tester);
      expect(_k('notify-bell-lead-widgets'), findsOneWidget);
      expect(_k('notify-bell-s-fix'), findsOneWidget);
      expect(_k('notify-bell-s-cache'), findsNothing, reason: 'not in the repository: no bell, no guess');
      expect(_k('notify-bell-lead-ai'), findsNothing);
      await tester.longPress(find.descendant(of: _k('mc-sess-kid-s-fix'), matching: find.text('parser fixes')));
      await tester.pumpAndSettle();
      expect(find.text('Notify me on this session'), findsOneWidget);
      expect(opened, isEmpty);
      await tester.tapAt(const Offset(3, 3));
      await tester.pumpAndSettle();
      await tester.tap(_k('notify-bell-s-fix'));
      await tester.pumpAndSettle();
      expect(opened, isEmpty, reason: 'the bell is not the row');
      await tester.tapAt(const Offset(3, 3));
      await tester.pumpAndSettle();
      await tester.tap(_k('mc-sess-kid-s-fix'));
      expect(opened, ['s-fix']);
    });
  });

  group('one mission', () {
    late _Server server;
    late McFeed mc;
    late McSessionsFeed feed;
    late List<String> opened;

    Future<void> pump(WidgetTester tester, {Size size = const Size(1400, 3000)}) async {
      await _size(tester, size);
      opened = [];
      final actions = McSessionsActions(
        client: server.client,
        sessions: () => [_session('lead-widgets', 'Widgets module', _office), _session('lead-clarity', 'Docs clarity', _home)],
        authority: () => mc.servedBy,
        canMove: (_) => true,
        changed: () {},
      );
      await tester.pumpWidget(MaterialApp(
        theme: AppTheme.dark,
        home: McQuestionScope(
          analyst: McAnalyst(servers: () => const [], client: ApiClient.new),
          onSend: (c, t, s) async => true,
          onAnswer: (_) {},
          answerPort: McAnswerPort(
            pendingQuestion: (_) async => null,
            answerQuestion: (_, _, _) async => true,
            send: (c, t) async => true,
            openSession: (_) {},
          ),
          // #513 - the page is pushed over the screen that opened it, carrying its scope.
          child: Scaffold(
            body: Builder(
              builder: (ctx) => TextButton(
                key: const ValueKey('open-mission-page'),
                onPressed: () => McMissionPage.open(ctx,
                    feed: feed,
                    actions: actions,
                    leadId: 'lead-widgets',
                    onOpenSession: opened.add,
                    now: DateTime.fromMillisecondsSinceEpoch(_t0 + 60000)),
                child: const Text('the screen under it'),
              ),
            ),
          ),
        ),
      ));
      await _settle(tester);
      await tester.tap(_k('open-mission-page'));
      await tester.pumpAndSettle();
      expect(McQuestionScope.maybeOf(tester.element(find.byType(McMissionPage)))?.answerPort, isNotNull,
          reason: 'its cards answer in place: the scope is carried onto the route');
    }

    setUp(() async {
      server = _Server();
      mc = server.feed();
      await mc.refresh();
      feed = McSessionsFeed(feed: mc, client: server.client);
    });
    tearDown(() {
      feed.dispose();
      mc.dispose();
    });

    // #758 - the mission page's session lines carry the bell too, none for a session the app does not know.
    testWidgets('the mission page lists a bell on each known session and opens the picker on a long-press', (tester) async {
      addTearDown(() => SessionRepository.instance.debugSetSessions(const []));
      SessionRepository.instance.debugSetSessions([_session('lead-widgets', 'Widgets module', _office), _session('s-fix', 'parser fixes', _office)]);
      await pump(tester);
      expect(_k('notify-bell-lead-widgets'), findsOneWidget);
      expect(_k('notify-bell-s-fix'), findsOneWidget);
      expect(_k('notify-bell-s-parser'), findsNothing);
      await tester.longPress(find.descendant(of: _k('mc-mission-session-s-fix'), matching: find.text('parser fixes')));
      await tester.pumpAndSettle();
      expect(find.text('Notify me on this session'), findsOneWidget, reason: 'wide window: a long-press still opens the sheet');
    });

    testWidgets('a row opens its page: item, machine, Now, what waits with its chain, progress, sessions by generation', (tester) async {
      await pump(tester);
      expect(_plain(tester, 'mc-mission-title'), 'Widgets module');
      expect(_firstText(tester, 'mc-mission-waits'), '1 waits on you');
      expect(_plain(tester, 'mc-mission-item'), 'Feature 100 Widget checks');
      expect(find.textContaining('main session on Office'), findsOneWidget);
      expect(_k('mc-mission-move-in'), findsOneWidget);
      expect(find.textContaining('Fixing the last parser and cache checks'), findsOneWidget);
      // Its waiting card with the chain; another mission's card is not here.
      expect(_firstText(tester, 'mc-sess-chain-Office|s-parser|decision:1'), startsWith('Widgets module › parser fixes (child)'));
      expect(_k('mc-sess-card-Office|lead-ai|decision:2'), findsNothing);
      // Open work by stage, finished as ONE closed line.
      expect(_k('mc-mission-stage-in-review'), findsOneWidget);
      expect(find.descendant(of: _k('mc-mission-stage-in-review'), matching: find.text('In review')), findsOneWidget);
      expect(find.descendant(of: _k('mc-mission-stage-in-review'), matching: find.text('4')), findsOneWidget);
      expect(find.descendant(of: _k('mc-mission-stage-to-start'), matching: find.text('To start')), findsOneWidget);
      expect(find.descendant(of: _k('mc-mission-finished'), matching: find.text('Finished · 48')), findsOneWidget);
      expect(find.descendant(of: _k('mc-mission-finished'), matching: find.text('39 merged, 9 tested')), findsOneWidget);
      // Live sessions by generation, the finished ones folded into a count.
      expect(_left(tester, 'mc-mission-session-s-parser'), greaterThan(_left(tester, 'mc-mission-session-s-fix')));
      expect(_left(tester, 'mc-mission-session-s-fix'), greaterThan(_left(tester, 'mc-mission-session-lead-widgets')));
      expect(_plain(tester, 'mc-mission-closed'), '3 finished sessions not shown');
      await tester.tap(_k('mc-mission-back'));
      await tester.pumpAndSettle();
      expect(find.text('the screen under it'), findsOneWidget, reason: 'Back returns to what opened it');
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('"Move a session in": a live session of another row becomes a child of this main session', (tester) async {
      await pump(tester);
      await tester.tap(_k('mc-mission-move-in'));
      await _settle(tester);
      expect(_k('mc-move-pick-lead-widgets'), findsNothing, reason: 'a session of THIS mission is not offered');
      expect(_k('mc-move-pick-s-fix'), findsNothing);
      expect(_k('mc-move-pick-s-limits'), findsOneWidget, reason: 'a session inside another row is offered');
      await tester.scrollUntilVisible(_k('mc-move-pick-lead-clarity'), 120, scrollable: find.descendant(of: find.byType(Dialog), matching: find.byType(Scrollable)).first);
      await tester.tap(_k('mc-move-pick-lead-clarity'));
      await _settle(tester);
      expect(server.to('PATCH', '/api/sessions/lead-clarity/parent').single.body, {'parentId': 'lead-widgets'});
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('change the tracker item: the attach dialog, then the attach route', (tester) async {
      await pump(tester);
      await tester.tap(_k('mc-mission-attach'));
      await _settle(tester);
      await tester.enterText(_k('mc-attach-field'), 'ado:101');
      await tester.tap(_k('mc-attach-ok'));
      await _settle(tester);
      expect(server.to('POST', '/api/mc/sessions/lead-widgets/attach').single.body, {'ref': 'ado:101'});
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('the box writes to the main session through the gated prompt', (tester) async {
      await pump(tester);
      await tester.enterText(_k('mc-mission-draft'), 'also open a child for the cache report');
      await tester.tap(_k('mc-mission-send'));
      await _settle(tester);
      final posts = server.to('POST', '/api/sessions/lead-widgets/prompt');
      expect(posts.single.body, {'text': 'also open a child for the cache report'});
      expect(_plain(tester, 'mc-mission-sent'), 'Sent to the main session.');
      await tester.pumpWidget(const SizedBox());
    });
  });

  group('New session', () {
    late List<_Call> posts;

    Future<void> open(WidgetTester tester, {List<NewSessionMission> missions = const []}) async {
      await _size(tester, const Size(800, 2600));
      posts = [];
      await tester.pumpWidget(MaterialApp(
        theme: AppTheme.dark,
        home: Scaffold(
          body: Builder(
            builder: (context) => ElevatedButton(
              onPressed: () => showNewSessionSheet(
                context,
                servers: const [_office],
                initialServer: _office,
                missions: missions,
                onCreated: (_) {},
                recordCreated: (_) {},
                clientBuilder: (server) => ApiClient(
                  server,
                  httpClient: MockClient((req) async {
                    if (req.method == 'POST' && req.url.path == '/api/sessions') {
                      posts.add(_Call('POST', req.url.path, jsonDecode(req.body) as Map<String, dynamic>));
                      return http.Response('{"id":"new-1","name":"x"}', 200);
                    }
                    return http.Response('{}', 200);
                  }),
                ),
              ),
              child: const Text('open'),
            ),
          ),
        ),
      ));
      await tester.tap(find.text('open'));
      await tester.pumpAndSettle();
    }

    const missions = [NewSessionMission(id: 'lead-widgets', name: 'Widgets module'), NewSessionMission(id: 'lead-ai', name: 'AI questions epic')];

    testWidgets('a description makes the command: Claude, the owner\'s mode, the text as ONE quoted argument', (tester) async {
      await open(tester);
      await tester.enterText(_k('new-session-description'), 'it\'s "q" \$HOME `id`\nline two');
      await tester.pump();
      const want = 'claude --dangerously-skip-permissions ' r"""'it'\''s "q" $HOME `id` line two'""";
      expect(_plain(tester, 'new-session-will-run'), 'Will run: $want');
      await tester.tap(find.widgetWithText(FilledButton, 'Create'));
      await tester.pumpAndSettle();
      expect(posts.length, 1);
      expect(posts.single.body!['autoCommand'], want);
      expect(posts.single.body!.containsKey('parentId'), isFalse, reason: 'its own: no parent');
    });

    testWidgets('no description: the command field is used as before', (tester) async {
      await open(tester);
      await tester.enterText(find.widgetWithText(TextField, 'Command (optional)'), 'bash');
      await tester.tap(find.widgetWithText(FilledButton, 'Create'));
      await tester.pumpAndSettle();
      expect(posts.single.body!['autoCommand'], 'bash');
    });

    testWidgets('Mission: "Its own" by default, "Part of <name>" sends the main session as parentId', (tester) async {
      await open(tester, missions: missions);
      expect(find.text('Its own'), findsOneWidget);
      await tester.tap(_k('new-session-mission'));
      await tester.pumpAndSettle();
      expect(find.text('Part of AI questions epic'), findsWidgets);
      await tester.tap(find.text('Part of Widgets module').last);
      await tester.pumpAndSettle();
      await tester.enterText(_k('new-session-description'), 'Write the cache report');
      await tester.tap(find.widgetWithText(FilledButton, 'Create'));
      await tester.pumpAndSettle();
      expect(posts.single.body!['parentId'], 'lead-widgets');
      expect(posts.single.body!['autoCommand'], r"claude --dangerously-skip-permissions 'Write the cache report'");
    });

    testWidgets('without missions the field is not offered, and nothing is sent', (tester) async {
      await open(tester);
      expect(_k('new-session-mission'), findsNothing);
      await tester.tap(find.widgetWithText(FilledButton, 'Create'));
      await tester.pumpAndSettle();
      expect(posts.single.body!.containsKey('parentId'), isFalse);
    });

    testWidgets('#650 a description too long for the command line starts Claude alone; it waits in the compose bar, never cut',
        (tester) async {
      SharedPreferences.setMockInitialValues({});
      await open(tester);
      final words = 'step one\nstep two ${'x' * 480}';
      await tester.enterText(_k('new-session-description'), words);
      await tester.pump();
      expect(find.textContaining('waits in the new session\'s compose bar'), findsOneWidget);
      await tester.tap(find.widgetWithText(FilledButton, 'Create'));
      await tester.pumpAndSettle();
      expect(posts.single.body!['autoCommand'], kClaudeLaunch);
      final prefs = await SharedPreferences.getInstance();
      const id = 'new-1';
      expect(prefs.getString(sessionDraftKey(id)), words, reason: 'written as the person wrote it, line break kept');
      expect(prefs.getBool(sessionRawModeKey(id)), isFalse, reason: 'opened in compose mode, so the prompt is in view');
    });

    testWidgets('"A plain shell instead" clears the description and gives the command field back', (tester) async {
      await open(tester);
      await tester.enterText(_k('new-session-description'), 'do the thing');
      await tester.pump();
      expect(tester.widget<TextField>(find.widgetWithText(TextField, 'Command (optional)')).enabled, isFalse);
      await tester.tap(_k('new-session-plain-shell'));
      await tester.pump();
      expect(tester.widget<TextField>(_k('new-session-description')).controller!.text, isEmpty);
      expect(tester.widget<TextField>(find.widgetWithText(TextField, 'Command (optional)')).enabled, isTrue);
      expect(_k('new-session-will-run'), findsNothing);
    });
  });

  group('the command line', () {
    test('plain single quotes: one line, a quote as \'\\\'\', controls as spaces, a leading - spaced', () {
      expect(bashArg('plain'), "'plain'");
      expect(bashArg("it's"), r"'it'\''s'");
      expect(bashArg(r'a\b'), r"'a\b'");
      expect(bashArg('a\nb'), "'a b'");
      expect(bashArg('a\r\nb\tc'), "'a  b c'");
      expect(bashArg('\x01x\x7f'), "'x'");
      expect(bashArg(r'$HOME `id` "q" !!'), r"""'$HOME `id` "q" !!'""");
      expect(bashArg('✓ עברית'), "'✓ עברית'");
      expect(bashArg('- a pasted bullet'), "' - a pasted bullet'", reason: 'Claude would read a leading - as an option');
      expect(bashArg('--resume abc'), "' --resume abc'");
      expect(bashArg('a\nb').contains('\n'), isFalse, reason: 'a raw newline typed at a prompt would submit the line half way');
      expect(bashArg(r'$HOME').startsWith(r"$'"), isFalse, reason: 'the server cannot strip an ANSI-C prompt on resume (#360)');
    });

    test('the exact commands tests/issue603-described-launch.spec.js proves the server strips on resume', () {
      const base = 'claude --dangerously-skip-permissions';
      expect(claudeCommandFor('fix the bug').command, "$base 'fix the bug'");
      expect(claudeCommandFor(r'''it's $HOME `id` "q" !! and $(id)''').command, '$base ' r"""'it'\''s $HOME `id` "q" !! and $(id)'""");
      expect(claudeCommandFor('- a pasted bullet').command, "$base ' - a pasted bullet'");
      expect(claudeCommandFor('--resume abc').command, "$base ' --resume abc'");
      expect(claudeCommandFor('two\nlines\tand a tab').command, "$base 'two lines and a tab'");
      expect(claudeCommandFor(r'back\slash').command, '$base ' r"'back\slash'");
    });

    test('an empty description makes no command; #650 a long one starts Claude alone and is pasted', () {
      expect(claudeCommandFor('  \n ').command, isNull);
      expect(claudeCommandFor('  \n ').paste, isNull);
      expect(claudeCommandFor('x' * 100).command, "claude --dangerously-skip-permissions '${'x' * 100}'");
      expect(claudeCommandFor('x' * 100).paste, isNull);
      final long = claudeCommandFor(' ${'x' * 500} ');
      expect(long.command, kClaudeLaunch);
      expect(long.paste, 'x' * 500);
      expect(claudeCommandFor('x' * (kAutoCommandMax - kClaudeLaunch.length - 3)).command!.length, kAutoCommandMax, reason: 'exactly at the limit fits');
      expect(claudeCommandFor('x' * (kAutoCommandMax - kClaudeLaunch.length - 2)).paste, isNotNull, reason: 'one over is pasted');
    });

    test('an INTERACTIVE bash with history expansion on keeps ! literal (what a session types into)', () async {
      final bash = _findBash();
      if (bash == null) {
        markTestSkipped('no bash on this machine');
        return;
      }
      const text = "history !! and !echo and it's";
      final p = await Process.start(bash, ['--norc', '--noprofile', '-i']);
      p.stdin.write('set -H\nprintf "[%s]" ${bashArg(text)}\nexit\n');
      await p.stdin.close();
      final out = await p.stdout.transform(utf8.decoder).join();
      await p.stderr.drain<void>();
      expect(await p.exitCode, 0);
      expect(out, contains('[$text]'));
    });

    test('bash reads it back as ONE argument: the prompt text exactly (the real shell)', () async {
      final bash = _findBash();
      if (bash == null) {
        markTestSkipped('no bash on this machine');
        return;
      }
      final texts = [
        "it's",
        '"double"',
        r'$HOME and ${PATH}',
        '`id` and \$(id)',
        'two\nlines\nand a third',
        r'back\slash \n literal',
        'tab\there',
        'carriage\rreturn',
        'history !! and !foo and ! alone',
        '✓ עברית 日本語',
        "all ' \" \$ ` \\ \n together",
        '--looks-like-a-flag',
      ];
      final dir = Directory.systemTemp.createTempSync('wt603_quote_');
      addTearDown(() => dir.deleteSync(recursive: true));
      for (var i = 0; i < texts.length; i++) {
        final script = File('${dir.path}/q$i.sh')..writeAsBytesSync(utf8.encode('printf %s ${bashArg(texts[i])}\n'));
        final r = await Process.run(bash, [script.path], stdoutEncoding: utf8);
        expect(r.exitCode, 0, reason: 'text $i: ${r.stderr}');
        expect(r.stdout, launchPromptText(texts[i]), reason: 'text $i read back as the prompt text');
      }
    });
  });
}

String? _findBash() {
  for (final p in const ['C:\\Program Files\\Git\\bin\\bash.exe', '/bin/bash', '/usr/bin/bash']) {
    if (File(p).existsSync()) return p;
  }
  return null;
}
