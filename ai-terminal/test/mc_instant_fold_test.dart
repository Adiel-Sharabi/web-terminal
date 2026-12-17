// A card folds the moment the person acts on it - Later, or an option picked (inside its Undo) - not
// when the server's next answer drops it: on the held home (#649) a dropped card used to stay whole and
// dimmed, and a picked option kept the whole card open for the Undo window and the send. It opens again
// when that does not hold (the Later refused, the pick taken back), or on a report, saying why (#718: the
// Later ended, the server still lists it). A tall card scrolled
// down to its options keeps its folded row in view as it folds. From SYNTHETIC rows.
import 'dart:async';
import 'dart:convert';

import 'package:ai_terminal/api/api_client.dart';
import 'package:ai_terminal/api/mc_models.dart';
import 'package:ai_terminal/api/models.dart';
import 'package:ai_terminal/screens/mission_control/card_decision.dart';
import 'package:ai_terminal/screens/mission_control/now_view.dart';
import 'package:ai_terminal/services/mc_card_life.dart';
import 'package:ai_terminal/services/mc_feed.dart';
import 'package:ai_terminal/theme/app_theme.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

const _sv = ServerConfig(name: 'Alpha', baseUrl: 'http://alpha.test:7681', bearerToken: 'ta');

Map<String, dynamic> _card(String id) => {
      'id': id,
      'kind': 'ask',
      'blocking': false,
      'server': 'Alpha',
      'sessionId': 's-$id',
      'sessionName': 'Lead',
      'ref': 'acme/web#7',
      'title': 'Fix login',
      'what': 'Which database?',
      'why': {'blocks': 0, 'blockedSessions': <dynamic>[], 'subjects': <dynamic>[], 'severity': null, 'ageMin': 12},
      'rank': 2,
      'askedAt': 1000,
      'askId': 'abcd1234',
      'replyPrefix': 'Answer to "Which database?" [ask:abcd1234]: ',
      'maybeAnswered': false,
      'decision': {
        'question': 'Which database?',
        'context': 'The migration runs tonight.',
        'options': [
          {'label': 'sqlite', 'consequence': 'one file, no server'},
          {'label': 'postgres', 'consequence': 'a server to run'},
        ],
        'recommended': 0,
      },
      'hasQuestion': false,
    };

/// A Mission Control server whose Now lists [listed] and whose Later answers when [laterGate] completes.
class _Server {
  Set<String> listed = {'c1'};
  Completer<http.Response>? laterGate;
  final List<String> posts = [];

  /// The feed's clock: tests move it on.
  DateTime time = DateTime(2026, 12, 16, 10);

  McFeed feed() => McFeed(
        servers: () => const [_sv],
        clock: () => time,
        client: (sv) => ApiClient(sv, httpClient: MockClient((req) async {
          if (req.method == 'POST') {
            posts.add(req.url.path);
            final gate = laterGate;
            if (req.url.path == '/api/mc/later' && gate != null) return gate.future;
            return http.Response(jsonEncode({'ok': true}), 200);
          }
          if (req.url.path != '/api/mc/now') return http.Response('{}', 404);
          return http.Response(jsonEncode({'answerNow': [for (final id in listed) _card(id)]}), 200);
        })),
      );
}

Finder _key(String k) => find.byKey(ValueKey(k));

void main() {
  // #715: McFeed reads its cold-launch cache from the store before its first ask.
  setUp(() => SharedPreferences.setMockInitialValues({}));
  group('Later folds the card at once', () {
    late _Server server;
    late McFeed feed;

    Future<void> pump(WidgetTester tester) async {
      await tester.pumpWidget(MaterialApp(
        theme: AppTheme.dark,
        home: Scaffold(
          body: ListenableBuilder(
            listenable: feed,
            builder: (context, _) => ListView(children: [
              for (final c in feed.now?.answerNow ?? const <McCard>[])
                mcWaitCard(context, feed, c, onAnswer: (_) {}, onOpenSession: (_) {}),
            ]),
          ),
        ),
      ));
      await feed.refresh();
      await tester.pump();
    }

    Future<void> later(WidgetTester tester, int hours) async {
      await tester.tap(_key('mc-card-later'));
      await tester.pumpAndSettle();
      await tester.tap(_key('mc-later-$hours'));
      // One frame for the menu to close, one for the fold: no answer from the server yet.
      await tester.pump();
      await tester.pump(kMcCollapse);
    }

    setUp(() {
      server = _Server();
      feed = server.feed();
    });
    tearDown(() => feed.dispose());

    testWidgets('folds before the server answers, and opens again when it refuses', (tester) async {
      server.laterGate = Completer();
      await pump(tester);
      expect(_key('mc-card-heading'), findsOneWidget);
      await later(tester, 4);
      expect(server.posts, ['/api/mc/later'], reason: 'asked, not answered yet');
      expect(_key('mc-card-put-off'), findsOneWidget, reason: 'folded at the tap, not at the next read');
      expect(find.textContaining('Later: hidden for 4 hours'), findsOneWidget);
      expect(_key('mc-card-heading'), findsNothing);
      server.laterGate!.complete(http.Response(jsonEncode({'error': 'no such card'}), 500));
      await tester.pumpAndSettle();
      expect(_key('mc-card-put-off'), findsNothing, reason: 'the Later did not hold: the card is back');
      expect(_key('mc-card-heading'), findsOneWidget);
      expect(find.textContaining('Could not do it'), findsOneWidget);
    });

    testWidgets('stays folded while the server drops it, and opens again saying so when it is listed again', (tester) async {
      server.laterGate = Completer();
      await pump(tester);
      await later(tester, 1);
      expect(find.textContaining('Later: hidden for an hour'), findsOneWidget);
      // The server takes the Later and hides the card.
      server.listed = {};
      server.laterGate!.complete(http.Response(jsonEncode({'ok': true}), 200));
      await tester.pumpAndSettle();
      await feed.refresh();
      expect(feed.lives.of('c1')?.state, McLife.later);
      expect(feed.lives.of('c1')?.dropped, isTrue);
      // Its hours are over and the session still asks: the server lists it again.
      server.listed = {'c1'};
      await feed.refresh();
      await tester.pumpAndSettle();
      expect(feed.lives.of('c1')?.returned, isTrue);
      expect(_key('mc-card-put-off'), findsNothing);
      expect(_key('mc-card-heading'), findsOneWidget);
      expect(find.text('Later ended: it still waits on you.'), findsOneWidget, reason: '#718: a returned card says why');
    });

    testWidgets('a read after the server took the Later that still lists it: the Later did not hold, and the card says so',
        (tester) async {
      await pump(tester);
      await later(tester, 2);
      // The Later's own follow-up read started after the server took it, and the server still lists it.
      await tester.pumpAndSettle();
      expect(feed.lives.of('c1')?.returned, isTrue);
      expect(_key('mc-card-put-off'), findsNothing);
      expect(_key('mc-card-heading'), findsOneWidget);
      expect(find.text('Still listed: the Later did not hold.'), findsOneWidget);
    });

    testWidgets('a read that races the Later on its way judges nothing, however late it is', (tester) async {
      server.laterGate = Completer();
      await pump(tester);
      await later(tester, 2);
      // A read in flight missed the card (a peer that missed it), and the clock ran on: no clock judges.
      server.listed = {};
      server.time = server.time.add(const Duration(minutes: 5));
      await feed.refresh();
      expect(feed.lives.of('c1')?.dropped, isFalse, reason: 'a Later still on its way is not judged');
      server.listed = {'c1'};
      await feed.refresh();
      expect(feed.lives.of('c1')?.state, McLife.later, reason: 'listed again is not "back" while the Later is on its way');
      // The server takes it and drops the card: the reads after it find it gone, and it stays folded.
      server.listed = {};
      server.laterGate!.complete(http.Response(jsonEncode({'ok': true}), 200));
      await tester.pumpAndSettle();
      await feed.refresh();
      await tester.pumpAndSettle();
      expect(feed.lives.of('c1')?.state, McLife.later);
    });
  });

  testWidgets('an action card put off folds into its row too', (tester) async {
    final card = McCard.fromJson({
      'id': 'a|s-3|action:1',
      'kind': 'action',
      'server': 'Alpha',
      'sessionId': 's-3',
      'what': 'try on-duty on 0.2.51',
      'action': {
        'steps': ['Install 0.2.51', 'Start a shift'],
        'where': 'phone'
      },
      'why': {'blocks': 2, 'text': 'blocks 2 sessions'},
      'rank': 1,
      'hasQuestion': false,
    })!;
    final lives = McCardLives();
    addTearDown(lives.dispose);
    await tester.pumpWidget(MaterialApp(
      theme: AppTheme.dark,
      home: Scaffold(body: ListView(children: [McActionCard(card: card, onDone: () {}, onLater: (_) {}, lives: lives)])),
    ));
    expect(_key('mc-action-done'), findsOneWidget);
    unawaited(lives.later(card, 2, () async => true));
    await tester.pumpAndSettle();
    expect(find.textContaining('Later: hidden for 2 hours'), findsOneWidget);
    expect(_key('mc-action-done'), findsNothing);
  });

  group('an option picked folds the card at once', () {
    testWidgets('into "Answering" with its Take it back, then "Answered"; taking it back opens it again', (tester) async {
      final sent = <String>[];
      final card = McCard.fromJson(_card('c1'))!;
      await tester.pumpWidget(MaterialApp(
        theme: AppTheme.dark,
        home: Scaffold(
          body: ListView(children: [
            McAnswerCard(
              card: card,
              onAnswer: () {},
              onLater: (_) {},
              onTodo: () {},
              onReply: (c, text) async {
                sent.add(text);
                return true;
              },
            ),
          ]),
        ),
      ));
      await tester.tap(_key('mc-card-option-1'));
      await tester.pump();
      await tester.pump(kMcCollapse);
      expect(find.textContaining('Answering: postgres'), findsOneWidget, reason: 'folded at the tap, inside the Undo window');
      expect(_key('mc-card-heading'), findsNothing);
      expect(sent, isEmpty);
      await tester.tap(_key('mc-card-undo'));
      await tester.pump();
      await tester.pump(kMcCollapse);
      expect(_key('mc-card-heading'), findsOneWidget, reason: 'taken back: the whole card again');
      await tester.pump(kMcUndoWindow + const Duration(seconds: 1));
      expect(sent, isEmpty);

      await tester.tap(_key('mc-card-option-0'));
      await tester.pump();
      await tester.pump(kMcCollapse);
      expect(find.textContaining('Answering: sqlite'), findsOneWidget);
      await tester.pump(kMcUndoWindow + const Duration(milliseconds: 100));
      await tester.pump();
      expect(sent, ['sqlite']);
      expect(_key('mc-card-answered'), findsOneWidget);
      expect(_key('mc-card-heading'), findsNothing);
      await tester.pumpWidget(const SizedBox());
    });
  });

  group('a card that folds keeps its row in view', () {
    Future<ValueNotifier<bool>> pump(WidgetTester tester, ScrollController scroll) async {
      final folded = ValueNotifier(false);
      addTearDown(folded.dispose);
      await tester.pumpWidget(MaterialApp(
        home: Scaffold(
          body: ListView(controller: scroll, children: [
            const SizedBox(height: 300),
            ValueListenableBuilder<bool>(
              valueListenable: folded,
              builder: (_, f, _) => McFold(
                folded: f,
                row: const SizedBox(key: ValueKey('row'), height: 40),
                face: const SizedBox(key: ValueKey('face'), height: 2000),
              ),
            ),
            const SizedBox(height: 3000),
          ]),
        ),
      ));
      return folded;
    }

    testWidgets('a tall card scrolled down to its options: the list follows it up', (tester) async {
      final scroll = ScrollController();
      addTearDown(scroll.dispose);
      final folded = await pump(tester, scroll);
      scroll.jumpTo(1500); // the card's top (300) is far above the view
      await tester.pump();
      folded.value = true;
      await tester.pumpAndSettle();
      final top = tester.getTopLeft(_key('row')).dy;
      expect(top, greaterThanOrEqualTo(0), reason: 'the folded row is in view, not 1200 px above it');
      expect(top, lessThan(tester.view.physicalSize.height / tester.view.devicePixelRatio));
      expect(scroll.offset, 300);
    });

    testWidgets('a card whose top is in view folds where it is: nothing scrolls', (tester) async {
      final scroll = ScrollController();
      addTearDown(scroll.dispose);
      final folded = await pump(tester, scroll);
      scroll.jumpTo(100);
      await tester.pump();
      folded.value = true;
      await tester.pumpAndSettle();
      expect(scroll.offset, 100);
    });
  });
}
