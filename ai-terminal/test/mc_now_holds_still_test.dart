// #961 - Now never moves a card under the person's finger: not when the first read after opening comes back,
// not when a notice above the cards comes or goes, not when a card scrolled past changes its height.
import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:ai_terminal/api/api_client.dart';
import 'package:ai_terminal/api/models.dart';
import 'package:ai_terminal/screens/mission_control/home_view.dart';
import 'package:ai_terminal/services/mc_feed.dart';
import 'package:ai_terminal/theme/app_theme.dart';
import 'package:ai_terminal/widgets/steady_sliver.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

const _a = ServerConfig(name: 'Alpha', baseUrl: 'http://alpha.test:7681', bearerToken: 'ta');

Map<String, dynamic> _ask(String n, {String? what}) => {
      'id': 'Home|s$n|ask:$n',
      'kind': 'ask',
      'server': 'Home',
      'sessionId': 's$n',
      'sessionName': 'Lead $n',
      'ref': 'acme/web#$n',
      'title': 'Fix $n',
      'what': what ?? 'Which database for $n?',
      'decision': {
        'question': what ?? 'Which database for $n?',
        'options': [
          {'label': 'sqlite'},
          {'label': 'postgres'},
        ],
      },
    };

Map<String, dynamic> _homeOf(List<Map<String, dynamic>> cards, {bool betaOk = true}) => {
      'projects': [
        {'id': 'p', 'name': 'P', 'missions': <Object>[], 'cards': cards},
      ],
      'order': [for (final c in cards) c['id']],
      'servers': [
        {'name': 'Alpha', 'ok': true},
        {'name': 'Beta', 'ok': betaOk},
      ],
      'complete': true,
    };

Map<String, dynamic> _now() {
  final now = jsonDecode(File('test/fixtures/mc_now.json').readAsStringSync()) as Map<String, dynamic>;
  return {...now, 'answerNow': <Object>[], 'todo': <Object>[]};
}

void main() {
  late Map<String, dynamic> home;
  late McFeed feed;

  /// When set, the server answers only once it completes (a read still out).
  Completer<void>? gate;
  Finder key(String k) => find.byKey(ValueKey(k));
  // A card scrolled out of view is still there.
  Finder box(String n) => find.byKey(ValueKey('mc-home-cardbox-Home|s$n|ask:$n'), skipOffstage: false);
  double top(WidgetTester t, String n) => t.getTopLeft(box(n)).dy;
  double offset(WidgetTester t) => t.state<ScrollableState>(find.descendant(of: key('mc-home-list'), matching: find.byType(Scrollable)).first).position.pixels;

  setUp(() {
    SharedPreferences.setMockInitialValues({});
    gate = null;
    feed = McFeed(
      servers: () => const [_a],
      client: (sv) => ApiClient(sv, httpClient: MockClient((req) async {
            await gate?.future;
            return switch (req.url.path) {
              '/api/mc/home' => http.Response(jsonEncode(home), 200),
              '/api/mc/now' => http.Response(jsonEncode(_now()), 200),
              _ => http.Response('{"error":"Not found"}', 404),
            };
          })),
    );
  });
  tearDown(() => feed.dispose());

  Future<void> pump(WidgetTester tester, {Size size = const Size(420, 800)}) async {
    tester.view.physicalSize = size;
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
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
          phone: true,
        ),
      ),
    ));
  }

  Future<void> read(WidgetTester tester) async {
    await feed.refresh();
    await tester.pump();
  }

  testWidgets('opening: the first live read moves no card of the saved list; what it changes waits behind the pill', (tester) async {
    SharedPreferences.setMockInitialValues({
      kMcCacheKey: jsonEncode({
        'server': _a.baseUrl,
        'at': DateTime.now().subtract(const Duration(minutes: 5)).toIso8601String(),
        'now': _now(),
        'efforts': null,
        'home': _homeOf([_ask('1'), _ask('2')]),
      }),
    });
    home = _homeOf([_ask('3'), _ask('2')]);
    gate = Completer<void>();
    await pump(tester);
    // What Mission Control does when it opens.
    feed.active = true;
    await tester.pumpAndSettle();
    expect(find.textContaining('Saved 5m ago, reading the latest'), findsOneWidget, reason: 'the saved list says how old it is');
    final before = [top(tester, '1'), top(tester, '2')];
    gate!.complete();
    await tester.pumpAndSettle();
    expect(feed.message, isNull, reason: 'the live read is in');
    expect(box('3'), findsNothing, reason: 'the new card waits');
    expect([top(tester, '1'), top(tester, '2')], before);
    expect(find.text('1 new · 1 done - show the latest'), findsOneWidget);
    await tester.tap(key('mc-home-latest'));
    await tester.pump();
    expect(box('3'), findsOneWidget);
    expect(box('1'), findsNothing);
    feed.active = false;
    await tester.pumpWidget(const SizedBox());
  });

  for (final n in [1, 6]) {
    testWidgets('a notice above the cards comes and goes: no card moves ($n on screen)', (tester) async {
      final cards = [for (var i = 1; i <= n; i++) _ask('$i')];
      home = _homeOf(cards);
      await pump(tester);
      await read(tester);
      final at = top(tester, '1');
      home = _homeOf(cards, betaOk: false);
      await read(tester);
      expect(key('mc-freshness-Beta'), findsOneWidget);
      expect(tester.getTopLeft(key('mc-freshness-Beta')).dy, greaterThanOrEqualTo(0), reason: 'the notice is seen');
      expect(top(tester, '1'), at);
      home = _homeOf(cards);
      await read(tester);
      expect(key('mc-freshness-Beta'), findsNothing);
      expect(top(tester, '1'), at);
      expect(offset(tester), 0, reason: 'the header is back');
      await tester.pumpWidget(const SizedBox());
    });
  }

  testWidgets('a notice that goes with the list at its top leaves its place blank until the latest is asked for', (tester) async {
    home = _homeOf([_ask('1'), _ask('2')], betaOk: false);
    await pump(tester);
    await read(tester);
    final at = top(tester, '1');
    home = _homeOf([_ask('1'), _ask('2')]);
    await read(tester);
    expect(key('mc-freshness-Beta'), findsNothing);
    expect(top(tester, '1'), at);
    feed.showLatest();
    await tester.pump();
    expect(top(tester, '1'), lessThan(at));
    await tester.pumpWidget(const SizedBox());
  });

  testWidgets('a card scrolled past that grows does not push the cards in view', (tester) async {
    final cards = [for (var i = 1; i <= 6; i++) _ask('$i')];
    home = _homeOf(cards);
    await pump(tester);
    await read(tester);
    await tester.drag(key('mc-home-list'), const Offset(0, -500));
    await tester.pumpAndSettle();
    final at = top(tester, '4');
    final height = tester.getSize(box('1')).height;
    expect(tester.getBottomLeft(box('1')).dy, lessThan(0), reason: 'the first card is out of view');
    // Its question changed: the old words are struck out above the new, longer ones.
    home = _homeOf([
      {..._ask('1', what: 'A much longer question ${'that takes more lines ' * 6}?'), 'id': 'Home|s1|ask:9'},
      ...cards.skip(1),
    ]);
    await read(tester);
    await tester.pumpAndSettle();
    expect(tester.getSize(box('1')).height, greaterThan(height));
    expect(top(tester, '4'), moreOrLessEquals(at, epsilon: 0.01));
    await tester.pumpWidget(const SizedBox());
  });

  testWidgets('the slack at the end is no room to scroll into, and scrolling up uses it up', (tester) async {
    var notice = 0.0;
    var reset = 0;
    late StateSetter set;
    await tester.pumpWidget(MaterialApp(
      home: StatefulBuilder(builder: (context, s) {
        set = s;
        return CustomScrollView(
          key: const ValueKey('list'),
          physics: const AlwaysScrollableScrollPhysics(parent: ClampingScrollPhysics()),
          slivers: [
            const SliverToBoxAdapter(child: SizedBox(height: 60)),
            SteadySliver.always(resetOn: reset, child: SizedBox(height: notice)),
            const SliverToBoxAdapter(child: SizedBox(key: ValueKey('card'), height: 100)),
            SteadySlackSliver(resetOn: reset),
          ],
        );
      }),
    ));
    final pos = tester.state<ScrollableState>(find.byType(Scrollable)).position;
    double card() => tester.getTopLeft(key('card')).dy;
    expect(card(), 60);
    set(() => notice = 40);
    await tester.pump();
    expect((card(), pos.pixels), (60, 40));
    await tester.drag(key('list'), const Offset(0, -300));
    await tester.pumpAndSettle();
    expect(pos.pixels, 40, reason: 'nothing below to scroll to');
    await tester.drag(key('list'), const Offset(0, 300));
    await tester.pumpAndSettle();
    expect((card(), pos.pixels), (100, 0));
    // At the top the notice goes: its place stays.
    set(() => notice = 0);
    await tester.pump();
    expect((card(), pos.pixels), (100, 0));
    // A new, smaller one fits in the place kept.
    set(() => notice = 30);
    await tester.pump();
    expect((card(), pos.pixels), (100, 0));
    // The person closes it: the place goes too.
    set(() {
      notice = 0;
      reset++;
    });
    await tester.pump();
    expect((card(), pos.pixels), (60, 0));
    // Closed while it had scrolled the header away: the header is back and nothing moved.
    set(() => notice = 40);
    await tester.pump();
    expect((card(), pos.pixels), (60, 40));
    set(() {
      notice = 0;
      reset++;
    });
    await tester.pump();
    expect((card(), pos.pixels), (60, 0));
  });

  testWidgets('the latest asked for while scrolled down: a much shorter list is never an empty page', (tester) async {
    home = _homeOf([for (var i = 1; i <= 12; i++) _ask('$i')]);
    await pump(tester);
    await read(tester);
    await tester.drag(key('mc-home-list'), const Offset(0, -1500));
    await tester.pumpAndSettle();
    expect(offset(tester), greaterThan(1000));
    home = _homeOf([_ask('20')]);
    await read(tester);
    await tester.tap(key('mc-home-latest'));
    await tester.pumpAndSettle();
    final pos = tester.state<ScrollableState>(find.descendant(of: key('mc-home-list'), matching: find.byType(Scrollable)).first).position;
    final end = tester.getBottomLeft(find.byKey(const ValueKey('mc-home-rest'), skipOffstage: false)).dy;
    expect(end, greaterThan(pos.pixels == 0 ? 0 : 700), reason: 'the end of the list is at the end of the view');
    await tester.pumpWidget(const SizedBox());
  });

  testWidgets('a warning that comes: the pill carries it, and one pull refreshes', (tester) async {
    final cards = [for (var i = 1; i <= 6; i++) _ask('$i')];
    home = _homeOf(cards);
    await pump(tester);
    await read(tester);
    home = _homeOf([...cards.skip(1), _ask('9')], betaOk: false);
    await read(tester);
    expect(offset(tester), greaterThan(0));
    expect(key('mc-home-latest-warned'), findsOneWidget);
    final epoch = feed.seenEpoch;
    await tester.drag(key('mc-home-list'), const Offset(0, 500));
    await tester.pumpAndSettle();
    expect(feed.seenEpoch, epoch + 1);
    await tester.pumpWidget(const SizedBox());
  });

  testWidgets('a tag a poll adds to a card in view moves no card below', (tester) async {
    Map<String, dynamic> long(String n) => {..._ask(n), 'title': 'A heading that fills the whole line of a phone'};
    home = _homeOf([long('1'), long('2')]);
    await pump(tester);
    await read(tester);
    final at = top(tester, '2');
    home = _homeOf([
      {...long('1'), 'maybeAnswered': true, 'answeredIn': {'sessionId': 'x', 'name': 'another session'}},
      long('2'),
    ]);
    await read(tester);
    expect(key('mc-card-maybe-answered'), findsOneWidget);
    expect(top(tester, '2'), at);
    await tester.pumpWidget(const SizedBox());
  });
}
