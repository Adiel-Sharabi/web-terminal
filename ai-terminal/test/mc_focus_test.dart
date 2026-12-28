// #702 - a notification tap opens Mission Control on its card. The rule (planMcFocus), the ask that
// completes only when a read asked for AFTER it is back (McFeed.refresh), the card lookup (cardForSession),
// and the screens: the card outlined, the session opened when there is no card or no fresh read, the home
// shell bringing Mission Control forward. Each assertion is one gate: mutate one and a test here fails.
import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:ai_terminal/api/api_client.dart';
import 'package:ai_terminal/api/mc_models.dart';
import 'package:ai_terminal/api/models.dart';
import 'package:ai_terminal/screens/mission_control/mc_home.dart';
import 'package:ai_terminal/services/mc_feed.dart';
import 'package:ai_terminal/services/mc_focus.dart';
import 'package:ai_terminal/services/session_selection.dart';
import 'package:ai_terminal/theme/app_theme.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

const _a = ServerConfig(name: 'Alpha', baseUrl: 'http://alpha.test:7681', bearerToken: 'ta');

Map<String, dynamic> _now() => jsonDecode(File('test/fixtures/mc_now.json').readAsStringSync()) as Map<String, dynamic>;

/// The Now fixture: answerNow holds a card for s-1 and one for s-9.
const _s1 = 's-1';
const _s9 = 's-9';

McCard _card(String id, String session) => McCard.fromJson({'id': id, 'kind': 'question', 'sessionId': session, 'server': 'Alpha'})!;

/// A Mission Control server over the Now fixture (no /api/mc/home: Now is the screen). [gate] holds an
/// answer back; [status] fails every read.
class _Server {
  int status = 200;
  int nowCalls = 0;
  Completer<void>? gate;
  Map<String, dynamic> Function() body = _now;

  McFeed feed() => McFeed(
        servers: () => const [_a],
        client: (sv) => ApiClient(sv, httpClient: MockClient((req) async {
          if (req.url.path == '/api/mc/now') {
            nowCalls++;
            final g = gate;
            if (g != null) await g.future;
            if (status != 200) return http.Response(jsonEncode({'error': 'no'}), status);
            return http.Response(jsonEncode(body()), 200);
          }
          // The home Now shows: Now's cards on one project, in the order Now lists them.
          if (req.url.path == '/api/mc/home' && status == 200) {
            final b = body();
            final cards = [...(b['answerNow'] as List? ?? const []), ...(b['actions'] as List? ?? const [])].cast<Map<String, dynamic>>();
            return http.Response(
                jsonEncode({
                  'projects': [
                    {'id': 'p', 'name': 'P', 'missions': <Object>[], 'cards': cards},
                  ],
                  'order': [for (final c in cards) c['id']],
                  'servers': [
                    {'name': _a.name, 'ok': true},
                  ],
                  'complete': true,
                }),
                200);
          }
          return http.Response(jsonEncode({'error': 'Not found'}), 404);
        })),
      );
}

class _Pushes extends NavigatorObserver {
  final List<Route<dynamic>> pushed = [];
  @override
  void didPush(Route<dynamic> route, Route<dynamic>? previous) => pushed.add(route);
}

void main() {
  // #715: McFeed reads its cold-launch cache from the store before its first ask.
  setUp(() => SharedPreferences.setMockInitialValues({}));
  setUp(() {
    SharedPreferences.setMockInitialValues({});
    SessionSelection.instance.reset();
  });

  group('planMcFocus', () {
    final card = _card('alpha|s-1|you:x', _s1);
    test('a fresh read with a card shows the card', () {
      final o = planMcFocus(_s1, fresh: true, card: card);
      expect(o, isA<McFocusCard>());
      expect((o as McFocusCard).card, same(card));
    });
    test('a fresh read with no card opens the session', () {
      final o = planMcFocus(_s1, fresh: true, card: null);
      expect(o, isA<McFocusSession>());
      expect((o as McFocusSession).sessionId, _s1);
    });
    test('no fresh read opens the session even with a card in hand', () {
      expect(planMcFocus(_s1, fresh: false, card: card), isA<McFocusSession>());
    });
    test('#763 a tap about no session shows its request, and with none Now itself: there is no session to open', () {
      expect((planMcFocus('', fresh: true, card: card) as McFocusCard).card, same(card));
      expect(planMcFocus('', fresh: true, card: null), isA<McFocusNow>());
      expect(planMcFocus('', fresh: false, card: card), isA<McFocusNow>());
    });
  });

  group('McFocus', () {
    test('a newer ask replaces one not taken; take hands it over once and tells listeners of every ask', () {
      final f = McFocus();
      var told = 0;
      f.addListener(() => told++);
      f.request('a', kind: 'approval');
      f.request('b', kind: 'idle');
      expect(told, 2);
      expect(f.pending, const McFocusRequest('b', kind: 'idle'));
      expect(f.take(), const McFocusRequest('b', kind: 'idle'));
      expect(f.take(), isNull);
    });
  });

  group('McFeed', () {
    late _Server server;
    late McFeed feed;
    setUp(() {
      server = _Server();
      feed = server.feed();
    });
    tearDown(() => feed.dispose());

    test('refresh called while an ask is out completes only after the ask it queued', () async {
      server.gate = Completer<void>();
      final first = feed.refresh();
      await Future<void>.delayed(Duration.zero);
      var secondDone = false;
      final second = feed.refresh().then((_) => secondDone = true);
      await Future<void>.delayed(const Duration(milliseconds: 10));
      expect(secondDone, isFalse, reason: 'the ask it queued is not back yet');
      server.gate!.complete();
      await first;
      await second;
      expect(secondDone, isTrue);
      expect(server.nowCalls, 2, reason: 'the second call ran its own ask, started after it was made');
    });

    test('readFresh is false when the servers do not answer, true when they do', () async {
      expect(await feed.readFresh(), isTrue);
      server.status = 500;
      expect(await feed.readFresh(), isFalse);
    });

    test('cardForSession finds the session\'s card on Now; none for another session', () async {
      await feed.refresh();
      final c = feed.cardForSession(_s1);
      expect(c, isNotNull);
      expect(c!.sessionId, _s1);
      expect(feed.cardForSession(_s9)?.sessionId, _s9);
      expect(feed.cardForSession('s-none'), isNull);
    });
  });

  group('Mission Control takes the tap', () {
    late _Server server;
    late McFeed feed;
    late McFocus focus;
    late _Pushes nav;

    // #1025 - a tap OPENS a session on a phone; on a split window it selects in the pane.
    const phone = Size(420, 2400);

    Future<void> pump(WidgetTester tester, {Size size = const Size(1400, 2400)}) async {
      tester.view.physicalSize = size;
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);
      await tester.pumpWidget(MaterialApp(
        theme: AppTheme.dark,
        navigatorObservers: [nav],
        home: MissionControlHome(feed: feed, focus: focus),
      ));
      await feed.refresh();
      await tester.pump();
      await tester.pump();
      nav.pushed.clear();
    }

    int outlined(WidgetTester tester) => tester
        .widgetList<DecoratedBox>(find.byKey(const ValueKey('mc-card-focus')))
        .where((d) => (d.decoration as BoxDecoration).border != null)
        .length;

    setUp(() {
      server = _Server();
      feed = server.feed();
      focus = McFocus();
      nav = _Pushes();
    });
    tearDown(() => feed.dispose());

    testWidgets('a tap for a session with a card outlines that card, and the outline fades after a few seconds', (tester) async {
      await pump(tester);

      expect(outlined(tester), 0);
      focus.request(_s9, kind: 'approval');
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 50));
      await tester.pump(const Duration(milliseconds: 400));
      expect(outlined(tester), 1);
      expect(nav.pushed, isEmpty, reason: 'the card is shown in place, no session opened');
      await tester.pump(kMcFocusOutline + const Duration(milliseconds: 100));
      expect(outlined(tester), 0);
    });

    testWidgets('a tap for a session with no card opens the session', (tester) async {
      await pump(tester, size: phone);
      focus.request('s-none', kind: 'idle');
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 100));
      expect(nav.pushed, isNotEmpty);
      expect(outlined(tester), 0);
    });

    testWidgets('#1025 on an unfolded screen that tap selects the session in the pane, and pushes nothing', (tester) async {
      SessionSelection.instance.reset();
      addTearDown(SessionSelection.instance.reset);
      await pump(tester, size: const Size(752, 835));
      focus.request('s-none', kind: 'idle');
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 100));
      expect(SessionSelection.instance.selectedId, 's-none');
      expect(nav.pushed, isEmpty);
      await tester.pumpWidget(const SizedBox());
      await tester.pump(const Duration(seconds: 10));
    });

    testWidgets('#763 a tap about no session shows Now, read again, and opens nothing', (tester) async {
      await pump(tester);
      final before = server.nowCalls;
      focus.request('', kind: 'owner-wait');
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 100));
      expect(server.nowCalls, greaterThan(before));
      expect(nav.pushed, isEmpty);
      expect(outlined(tester), 0);
    });

    testWidgets('#830 a tap about one session opens it at once, with no read of Now, even when it has a card', (tester) async {
      await pump(tester, size: phone);
      final before = server.nowCalls;
      server.gate = Completer<void>(); // Now would never answer
      focus.request(_s9, kind: 'owner-wait', toSession: true);
      await tester.pump();
      expect(nav.pushed, hasLength(1));
      expect(outlined(tester), 0);
      expect(server.nowCalls, before);
      server.gate!.complete();
      await tester.pump(const Duration(milliseconds: 500));
    });

    testWidgets('a tap while the servers do not answer opens the session, even for one that had a card', (tester) async {
      await pump(tester, size: phone);
      server.status = 500;
      focus.request(_s9, kind: 'approval');
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 100));
      expect(nav.pushed, isNotEmpty);
      expect(outlined(tester), 0);
    });

    testWidgets('a tap made before Mission Control was built is acted on once it is', (tester) async {
      focus.request(_s9, kind: 'approval');
      await pump(tester);
      await tester.pump(const Duration(milliseconds: 500));
      expect(focus.pending, isNull);
      expect(outlined(tester), 1);
      await tester.pump(kMcFocusOutline + const Duration(seconds: 1));
    });
  });
}
