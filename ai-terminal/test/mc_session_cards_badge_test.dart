// #805 - the count badge on a session's row. It reads the SAME filter as the session header's chip
// (mcCurrentCardsForSession through one reader), so each rule is the one #792 already pins; these tests
// pin that the BADGE keeps them. Each test names the gate that turns it red.
import 'dart:convert';
import 'dart:io';

import 'package:ai_terminal/api/api_client.dart';
import 'package:ai_terminal/api/models.dart';
import 'package:ai_terminal/screens/mission_control/question_panel.dart';
import 'package:ai_terminal/screens/mission_control/session_cards_chip.dart';
import 'package:ai_terminal/services/mc_analyst.dart';
import 'package:ai_terminal/services/mc_feed.dart';
import 'package:ai_terminal/services/mc_session_cards.dart';
import 'package:ai_terminal/theme/app_theme.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

const _office = ServerConfig(name: 'Office', baseUrl: 'http://alpha.test:7681', bearerToken: 'ta');
const _home = ServerConfig(name: 'Home', baseUrl: 'http://home.test:7681', bearerToken: 'th');

Map<String, dynamic> _card(String id,
        {String kind = 'wait', String session = 's-1', String url = 'http://alpha.test:7681', bool blocking = true}) =>
    {
      'id': id,
      'kind': kind,
      'blocking': blocking,
      'sessionId': session,
      'sessionName': 'Fix login',
      'server': 'Office',
      'serverUrl': url,
      'title': 'Title $id',
      'what': 'What $id',
      'saidAt': 1767223000000,
    };

class _Server {
  List<Map<String, dynamic>> answer = [];
  List<Map<String, dynamic>> actions = [];
  int status = 200;
  McFeed feed() => McFeed(
      servers: () => const [_office],
      client: (sv) => ApiClient(sv, httpClient: MockClient((req) async {
            if (req.url.path == '/api/mc/now') {
              if (status != 200) return http.Response(jsonEncode({'error': 'no'}), status);
              return http.Response(jsonEncode({'answerNow': answer, 'actions': actions}), 200);
            }
            return http.Response(jsonEncode({'error': 'Not found'}), 404);
          })));
}

final _badge = find.byKey(const ValueKey('mc-session-cards-badge'));
String _badgeText(WidgetTester tester) => tester.widget<Text>(find.descendant(of: _badge, matching: find.byType(Text))).data!;

void main() {
  setUp(() => SharedPreferences.setMockInitialValues({}));

  Future<McFeed> mount(WidgetTester tester, _Server s,
      {String session = 's-1', ServerConfig server = _office, bool scoped = true, bool withFeed = true, DateTime Function()? clock, bool chip = false}) async {
    final feed = s.feed();
    await tester.runAsync(feed.refresh);
    Widget row() => Column(children: [
          McSessionCardsBadge(sessionId: session, server: server, clock: clock ?? DateTime.now),
          if (chip)
            McSessionCardsChip(
              sessionId: session,
              server: server,
              ownQuestion: false,
              clock: clock ?? DateTime.now,
              bannerBuilder: (text, onTap) => InkWell(onTap: onTap, child: Text(text, key: const ValueKey('banner-text'))),
            ),
        ]);
    await tester.pumpWidget(MaterialApp(
      theme: AppTheme.dark,
      home: Scaffold(
        body: scoped
            ? McQuestionScope(
                analyst: McAnalyst(servers: () => const [], client: ApiClient.new),
                onSend: (c, t, sh) async => true,
                onAnswer: (c) => feed.answerWentOut(c, shown: 'Yes'),
                lives: feed.lives,
                feed: withFeed ? feed : null,
                child: row())
            : row(),
      ),
    ));
    await tester.pump();
    return feed;
  }

  testWidgets('the badge count is the header chip\'s count: one feed, one filter', (tester) async {
    final s = _Server()
      ..answer = [_card('b1'), _card('b2', kind: 'decision'), _card('a1', kind: 'ask', blocking: false)]
      ..actions = [_card('t1', kind: 'action')];
    final feed = await mount(tester, s, chip: true);
    final cards = mcCurrentCardsForSession(feed, sessionId: 's-1', server: _office)!;
    expect(cards.total, 4);
    expect(_badgeText(tester), '${cards.total}');
    // The chip says the same cards: its label is the badge's tooltip.
    expect(find.text(cards.label), findsOneWidget);
    expect(tester.widget<Semantics>(find.ancestor(of: _badge, matching: find.byType(Semantics)).first).properties.label, cards.label);
    feed.dispose();
  });

  testWidgets('the same id on another server, and another session\'s cards, are not on this row', (tester) async {
    final s = _Server()
      ..answer = [
        _card('mine'),
        _card('other-server', url: 'http://home.test:7681'),
        _card('other-session', session: 's-2'),
      ];
    var feed = await mount(tester, s);
    // Gate: dropping the server test of mcCardsForSession counts 'other-server' too (2).
    expect(_badgeText(tester), '1');
    feed.dispose();
    feed = await mount(tester, s, server: _home);
    expect(_badgeText(tester), '1');
    feed.dispose();
  });

  testWidgets('a child\'s cards are on the child\'s row, not its lead\'s', (tester) async {
    final s = _Server()..answer = [_card('lead'), _card('child', session: 's-child'), _card('child2', session: 's-child')];
    var feed = await mount(tester, s);
    expect(_badgeText(tester), '1');
    feed.dispose();
    feed = await mount(tester, s, session: 's-child');
    expect(_badgeText(tester), '2');
    feed.dispose();
  });

  testWidgets('a row with nothing waiting shows no badge', (tester) async {
    final feed = await mount(tester, _Server()..answer = [_card('x', session: 's-9')]);
    expect(_badge, findsNothing);
    feed.dispose();
  });

  testWidgets('a stale read, then a failed one, takes the badge away', (tester) async {
    final s = _Server()..answer = [_card('a')];
    var t = DateTime.now();
    final feed = await mount(tester, s, clock: () => t);
    expect(_badge, findsOneWidget);
    // Gate: without the age check in mcCurrentCardsForSession the count of an old read stays.
    t = t.add(kMcSessionCardsMaxAge + const Duration(seconds: 1));
    await tester.pump(kMcSessionCardsMaxAge + const Duration(seconds: 1));
    expect(_badge, findsNothing);
    feed.dispose();

    final s2 = _Server()..answer = [_card('a')];
    final feed2 = await mount(tester, s2);
    expect(_badge, findsOneWidget);
    s2.status = 500;
    await tester.runAsync(feed2.refresh);
    await tester.pump();
    // Gate: without the failed-read test the badge keeps counting the last good read.
    expect(_badge, findsNothing);
    feed2.dispose();
  });

  testWidgets('no scope, or a scope with no feed: no badge, nothing breaks', (tester) async {
    final s = _Server()..answer = [_card('a')];
    var feed = await mount(tester, s, scoped: false);
    expect(_badge, findsNothing);
    expect(tester.takeException(), isNull);
    feed.dispose();
    feed = await mount(tester, s, withFeed: false);
    expect(_badge, findsNothing);
    expect(tester.takeException(), isNull);
    feed.dispose();
  });

  testWidgets('blocking is amber, apart from asks and to-dos; a tap opens this session\'s sheet; an answered card drops the count at once', (tester) async {
    final s = _Server()..answer = [_card('b1'), _card('a1', kind: 'ask', blocking: false)];
    final feed = await mount(tester, s);
    BoxDecoration deco() => tester.widget<Container>(find.descendant(of: _badge, matching: find.byType(Container)).first).decoration! as BoxDecoration;
    // Gate: colouring by total instead of by blocking makes the ask-only case amber.
    expect((deco().border! as Border).top.color.toARGB32(), McSessionCardsBadge.blockingColor.withValues(alpha: 0.7).toARGB32());
    expect(_badgeText(tester), '2');

    await tester.tap(_badge);
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('mc-session-cards-list')), findsOneWidget);
    expect(find.textContaining('Title b1'), findsWidgets);
    await tester.tap(find.text('Answer').first);
    await tester.pumpAndSettle();
    // The sheet's own Answer leaves the card; the badge behind follows at once. Gate: counting folded cards.
    expect(_badgeText(tester), '1');
    feed.dispose();
  });

  testWidgets('only asks and to-dos: the badge is not amber', (tester) async {
    final s = _Server()
      ..answer = [_card('a1', kind: 'ask', blocking: false)]
      ..actions = [_card('t1', kind: 'action')];
    final feed = await mount(tester, s);
    final b = tester.widget<Container>(find.descendant(of: _badge, matching: find.byType(Container)).first).decoration! as BoxDecoration;
    expect((b.border! as Border).top.color.toARGB32(), isNot(McSessionCardsBadge.blockingColor.withValues(alpha: 0.7).toARGB32()));
    feed.dispose();
  });

  test('wiring: the session list rows carry the badge (phone Browse > Sessions and the wide rail share one card)', () {
    final dash = File('lib/screens/dashboard_screen.dart').readAsStringSync();
    final card = File('lib/widgets/session_card.dart').readAsStringSync();
    expect(dash, contains('cardsBadge: McSessionCardsBadge(sessionId: session.id, server: session.server)'));
    expect(card, contains('?cardsBadge,'));
  });
}
